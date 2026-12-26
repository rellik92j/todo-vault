import assert from "node:assert/strict";
import test from "node:test";

import {
  DraftStore,
  EMPTY_DRAFTS,
  keepDescription,
  leavingDescription,
  noteChangedSince,
  putBack,
} from "../src/renderer/src/drafts.js";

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
  store.set(A, "description", "id-1", [{ text: "refused", base: "" }], "SW-1");
  store.set(A, "comment", "id-2", "two", "SW-2");
  store.discardItem(A, "id-1");
  assert.equal(store.get(A, "comment", "id-1"), "");
  assert.equal(store.get(A, "link", "id-1"), EMPTY_DRAFTS.link);
  assert.equal(store.get(A, "description", "id-1")[0]?.text, "refused");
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
  store.set(A, "description", "id-1", [{ text: "text", base: "" }], "SW-1");
  assert.equal(
    store.keptElsewhere(B),
    "Your unsent comment on SW-1, note on the Scratch page and 2 more texts are kept with Home until you close the app.",
  );
});

test("an empty box or an untouched form is nothing to mention", () => {
  const store = new DraftStore();
  store.set(A, "comment", "id-1", "  \n", "SW-1");
  store.set(A, "link", "id-1", { open: true, type: "url", target: "", label: "" }, "SW-1");
  store.set(A, "description", "id-1", [], "SW-1");
  assert.equal(store.keptElsewhere(B), null);
  store.set(A, "comment", "id-1", "text", "SW-1");
  store.set(A, "comment", "id-1", "", "SW-1");
  assert.equal(store.keptElsewhere(B), null);
});

test("a note has changed when it holds neither what the edit began from nor what it saved", () => {
  assert.equal(noteChangedSince({ base: "one" }, "one"), false);
  assert.equal(noteChangedSince({ base: "one" }, "two"), true);
  assert.equal(noteChangedSince({ base: "one", sent: "mine" }, "mine"), false, "this edit's own save");
  assert.equal(noteChangedSince({ base: "one", sent: "mine" }, "two"), true);
  assert.equal(noteChangedSince({ base: "one", sent: "a\nb  \n" }, "a\r\nb"), false, "trimmed as it was saved");
});

test("closing a description editor saves only typed text, and only over what it opened with", () => {
  const leave = (text: string, base: string, now: string) => leavingDescription({ text, base, now });
  assert.equal(leave("one", "one", "one"), "nothing");
  assert.equal(leave("one", "one", "two"), "nothing", "nothing typed, whatever changed meanwhile");
  assert.equal(leave("mine", "one", "one"), "save");
  assert.equal(leave("mine", "one", "two"), "hold");
  assert.equal(leave("mine", "one", "mine"), "nothing", "somebody wrote the same");
  assert.equal(leave("", "one", "one"), "save", "emptied");
  assert.equal(leave("", "one", "two"), "hold", "emptied");
  assert.equal(leave("a\nb ", "a\r\nb", "two"), "nothing", "line endings and the ends do not count");
  assert.equal(leave("mine", "a\r\nb", "a\nb\n"), "save");
});

test("a held description keeps its place beside others, and a refused one takes the last refused one's", () => {
  const held = { text: "held", base: "a", held: true } as const;
  const refused = { text: "refused", base: "a" };
  const all = keepDescription(keepDescription([], refused), held);
  assert.deepEqual(all, [refused, held]);
  assert.deepEqual(keepDescription(all, { ...held, text: "second", base: "b" }).map((k) => k.text), [
    "refused",
    "held",
    "second",
  ]);
  assert.deepEqual(keepDescription(all, { text: "again", base: "b" }).map((k) => k.text), ["held", "again"]);
  // Sent when its owner chose it, and refused: still held, on the newer base.
  assert.deepEqual(keepDescription(all, { text: "held", base: "b" }), [refused, { ...held, base: "b" }]);
});

test("a refused comment goes back in front of what was typed after it", () => {
  assert.equal(putBack("first", ""), "first");
  assert.equal(putBack("first", " \n"), "first");
  assert.equal(putBack("first", "second"), "first\n\nsecond");
});
