import assert from "node:assert/strict";
import test from "node:test";

import { closeWithin } from "../src/main/close-within.js";

test("resolves closed once close() finishes within the bound", async () => {
  let finished = false;
  const outcome = await closeWithin(async () => {
    await new Promise((r) => setTimeout(r, 10));
    finished = true;
  }, 1000);
  assert.equal(outcome, "closed");
  assert.equal(finished, true);
});

test("gives up with timed-out when close() hangs", async () => {
  const started = Date.now();
  const outcome = await closeWithin(() => new Promise<void>(() => {}), 30);
  assert.equal(outcome, "timed-out");
  assert.ok(Date.now() - started < 1000);
});

test("quits anyway when close() rejects or throws", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(await closeWithin(() => Promise.reject(new Error("boom")), 1000), "closed");
    assert.equal(
      await closeWithin(() => {
        throw new Error("sync boom");
      }, 1000),
      "closed",
    );
  } finally {
    console.error = quiet;
  }
});
