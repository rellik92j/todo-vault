import assert from "node:assert/strict";
import test from "node:test";

import { movesToList, pressesFocused } from "../src/renderer/src/shortcuts.js";

/** Stands in for an Element that matches just this one simple selector. */
function element(own: string): { matches(selector: string): boolean } {
  return { matches: (selector) => selector.split(", ").includes(own) };
}

test("Enter and Space press a focused button, summary or role=button", () => {
  for (const own of ["button", "summary", "[role=button]"]) {
    assert.equal(pressesFocused("Enter", element(own)), true, `Enter on ${own}`);
    assert.equal(pressesFocused(" ", element(own)), true, `Space on ${own}`);
  }
});

test("Enter follows a focused link, and Space on one stays a shortcut", () => {
  assert.equal(pressesFocused("Enter", element("a[href]")), true);
  assert.equal(pressesFocused(" ", element("a[href]")), false);
});

test("with no control focused, both keys are shortcuts", () => {
  for (const focused of [null, element("body")]) {
    assert.equal(pressesFocused("Enter", focused), false);
    assert.equal(pressesFocused(" ", focused), false);
  }
});

test("no other key is left to a focused button", () => {
  for (const key of ["j", "x", "n", "ArrowDown", "Escape"]) {
    assert.equal(pressesFocused(key, element("button")), false, key);
  }
});

test("moving the highlight or changing view lets go of the control", () => {
  for (const key of ["j", "k", "ArrowDown", "ArrowUp", "1", "6"]) {
    assert.equal(movesToList(key, "board"), true, key);
  }
  assert.equal(movesToList("J", "backlog"), true);
  // Shift+J does nothing outside the backlog, so it must not drop the focus.
  assert.equal(movesToList("J", "board"), false);
  for (const key of ["Enter", " ", "Tab", "x", "["]) {
    assert.equal(movesToList(key, "backlog"), false, key);
  }
});
