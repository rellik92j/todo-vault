import assert from "node:assert/strict";
import test from "node:test";

import { DraftStore, EMPTY_DRAFTS } from "../src/renderer/src/drafts.js";

const A = "C:\\Vaults\\Home";
const B = "C:\\Vaults\\Work";

test("a draft belongs to its item and its vault", () => {
  const store = new DraftStore();
  store.set(A, "comment", "id-1", "for the first", "SW-1");
  assert.equal(store.get(A, "comment", "id-1"), "for the first");
  assert.equal(store.get(A, "comment", "id-2"), "");
  assert.equal(store.get(B, "comment", "id-1"), "");
});

test("on Windows a vault opened with other letter case is the same one", () => {
  const store = new DraftStore();
  store.set(A, "pageNote", "", "half a thought");
  assert.equal(store.get(A.toLowerCase(), "pageNote", ""), "half a thought");
  assert.equal(store.keptElsewhere(A.toLowerCase()), null);
  store.set("/vaults/Home", "pageNote", "", "posix");
  assert.equal(store.get("/vaults/home", "pageNote", ""), "");
});

test("closing a panel drops its comment and link, and nothing else", () => {
  const store = new DraftStore();
  store.set(A, "comment", "id-1", "one", "SW-1");
  store.set(A, "link", "id-1", { open: true, type: "url", target: "x", label: "" }, "SW-1");
  store.set(A, "description", "id-1", "refused", "SW-1");
  store.set(A, "comment", "id-2", "two", "SW-2");
  store.discardItem(A, "id-1");
  assert.equal(store.get(A, "comment", "id-1"), "");
  assert.equal(store.get(A, "link", "id-1"), EMPTY_DRAFTS.link);
  assert.equal(store.get(A, "description", "id-1"), "refused");
  assert.equal(store.get(A, "comment", "id-2"), "two");
});

test("listeners hear each change until they leave", () => {
  const store = new DraftStore();
  let heard = 0;
  const leave = store.subscribe(() => (heard += 1));
  store.set(A, "pageNote", "", "x");
  leave();
  store.set(A, "pageNote", "", "y");
  assert.equal(heard, 1);
});

test("the notice names the text, the item and the vault, and only for another vault", () => {
  const store = new DraftStore();
  store.set(A, "comment", "id-1", "one", "SW-1");
  assert.equal(store.keptElsewhere(A), null);
  assert.equal(
    store.keptElsewhere(B),
    "Your unsent comment on SW-1 is kept with Home until you close the app.",
  );
  store.set(A, "pageNote", "", "jot");
  assert.equal(
    store.keptElsewhere(B),
    "Your unsent comment on SW-1 and note on the Scratch page are kept with Home until you close the app.",
  );
  store.set(A, "sidebarNote", "", "jot");
  store.set(A, "description", "id-1", "text", "SW-1");
  assert.equal(
    store.keptElsewhere(B),
    "Your unsent comment on SW-1, note on the Scratch page and 2 more texts are kept with Home until you close the app.",
  );
});

test("an empty box or an untouched form is nothing to mention", () => {
  const store = new DraftStore();
  store.set(A, "comment", "id-1", "  \n", "SW-1");
  store.set(A, "link", "id-1", { open: true, type: "url", target: "", label: "" }, "SW-1");
  assert.equal(store.keptElsewhere(B), null);
  store.set(A, "comment", "id-1", "text", "SW-1");
  store.set(A, "comment", "id-1", "", "SW-1");
  assert.equal(store.keptElsewhere(B), null);
});
