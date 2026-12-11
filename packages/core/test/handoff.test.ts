import assert from "node:assert/strict";
import test from "node:test";

import { isHandoff } from "../src/handoff.js";
import type { Comment } from "../src/schema.js";
import { isHandoff as sessionStartIsHandoff } from "../src/session-start.js";

/**
 * The HANDOFF rule, pinned (TV-77). SessionsAI runs this same function from
 * the embed's rules.cjs, so a change to any row here changes what its views
 * count as a handoff as well as what vault_prime does.
 */
const CASES: Array<[body: string, expected: boolean, why: string]> = [
  ["HANDOFF", true, "the word alone"],
  ["HANDOFF\nState: x", true, "the word on its own first line"],
  ["HANDOFF   \nState: x", true, "trailing spaces after the word"],
  ["HANDOFF\t\r\nState: x", true, "a trailing tab, then CRLF"],
  ["  HANDOFF  \r\nState: x", true, "spaces on both sides, CRLF"],
  ["\n\nHANDOFF\nState: x", true, "leading blank lines are trimmed"],
  ["HANDOFF\r\n", true, "a trailing CRLF"],
  ["HANDOFF notes are written at the end", false, "prose that starts with the word"],
  ["HANDOFF  notes\nState: x", false, "more words on the first line"],
  ["HANDOFF:\nState: x", false, "punctuation after the word"],
  ["handoff\nState: x", false, "lowercase"],
  ["Handoff\nState: x", false, "mixed case"],
  ["PLAN\nHANDOFF\n", false, "the word not on the first line"],
  ["", false, "an empty body"],
  ["   \n  ", false, "a whitespace-only body"],
  ["HANDOFF\rState: x", false, "a lone CR does not end the first line"],
];

for (const [body, expected, why] of CASES) {
  test(`isHandoff: ${why} -> ${expected}`, () => {
    assert.equal(isHandoff({ body }), expected, JSON.stringify(body));
  });
}

test("isHandoff answers the same for a full Comment as for a bare { body }", () => {
  for (const [body, expected] of CASES) {
    const comment: Comment = { author: "core-worker@x", at: "2026-12-10T00:00:00.000Z", body };
    assert.equal(isHandoff(comment), expected, JSON.stringify(body));
  }
});

test("session-start uses the leaf's isHandoff, not a copy", () => {
  assert.equal(sessionStartIsHandoff, isHandoff);
});
