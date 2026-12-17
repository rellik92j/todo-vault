import assert from "node:assert/strict";
import test from "node:test";

import { openThrough, type OpenEvent } from "../src/renderer/src/open-through.js";

function fakeEvent(button: number): OpenEvent & { prevented: number; stopped: number } {
  const event = {
    button,
    prevented: 0,
    stopped: 0,
    preventDefault() {
      event.prevented += 1;
    },
    stopPropagation() {
      event.stopped += 1;
    },
  };
  return event;
}

test("a click opens once, cancels the default, and stops bubbling", () => {
  let opened = 0;
  const handlers = openThrough(() => (opened += 1));
  const event = fakeEvent(0);
  handlers.onClick(event);
  assert.equal(opened, 1);
  assert.equal(event.prevented, 1);
  assert.equal(event.stopped, 1);
});

test("a middle-click opens the same way", () => {
  let opened = 0;
  const handlers = openThrough(() => (opened += 1));
  const event = fakeEvent(1);
  handlers.onAuxClick(event);
  assert.equal(opened, 1);
  assert.equal(event.prevented, 1);
  assert.equal(event.stopped, 1);
});

test("other auxiliary buttons are left to the browser", () => {
  let opened = 0;
  const handlers = openThrough(() => (opened += 1));
  for (const button of [2, 3, 4]) {
    const event = fakeEvent(button);
    handlers.onAuxClick(event);
    assert.equal(event.prevented, 0, `button ${button} default`);
    assert.equal(event.stopped, 0, `button ${button} propagation`);
  }
  assert.equal(opened, 0);
});
