import assert from "node:assert/strict";
import test from "node:test";

import { adoptSnapshot } from "../src/renderer/src/adopt-snapshot.js";
import type { VaultSnapshot } from "../src/shared/api.js";

const snap = (root: string, opening?: number): VaultSnapshot => ({ root, opening }) as VaultSnapshot;

test("the first snapshot is shown", () => {
  const a = snap("a", 1);
  assert.equal(adoptSnapshot(null, a), a);
});

test("a later opening replaces an earlier one, and never the other way round", () => {
  const a = snap("a", 1);
  const b = snap("b", 2);
  assert.equal(adoptSnapshot(a, b), b);
  assert.equal(adoptSnapshot(b, a), b);
  assert.equal(adoptSnapshot(b, a, { switchReply: true }), b);
});

test("a vault come back to is the later opening, whatever its path", () => {
  const first = snap("a", 1);
  const b = snap("b", 2);
  const again = snap("a", 3);
  assert.equal(adoptSnapshot(b, again), again);
  assert.equal(adoptSnapshot(again, first), again);
});

test("within one opening the new one wins, except over the reply to the switch", () => {
  const pushed = snap("b", 2);
  const later = snap("b", 2);
  assert.equal(adoptSnapshot(pushed, later), later);
  assert.equal(adoptSnapshot(pushed, later, { switchReply: true }), pushed);
});

test("without a number on either side the last one wins, as it used to", () => {
  const a = snap("a");
  const b = snap("b", 2);
  assert.equal(adoptSnapshot(a, b), b);
  assert.equal(adoptSnapshot(b, a), a);
});
