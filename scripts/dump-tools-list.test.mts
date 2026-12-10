/**
 * The diff's normalization rules hide notation only (TV-70). These hold the
 * edge of `added-format-pattern`: a new format and its pattern are hidden; a
 * new pattern on its own is a tightening and is printed.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { diffDumps, type RuleName, type ToolDump } from "./dump-tools-list.mjs";

const tool = (properties: Record<string, unknown>): ToolDump[] => [
  { name: "t", description: "", inputSchema: { type: "object", properties } as ToolDump["inputSchema"] },
];
const count = (counts: Map<RuleName, number>, rule: RuleName) => counts.get(rule) ?? 0;

test("a new format, and the pattern zod writes beside it, are hidden", () => {
  const { lines, counts } = diffDumps(
    tool({ at: { type: "string" } }),
    tool({ at: { type: "string", format: "date-time", pattern: "^\\d{4}-.*$" } }),
  );
  assert.deepEqual(lines, []);
  assert.equal(count(counts, "added-format-pattern"), 2);
});

test("a new pattern with no new format is printed", () => {
  const { lines, counts } = diffDumps(
    tool({ key: { type: "string" } }),
    tool({ key: { type: "string", pattern: "^[A-Z]+-\\d+$" } }),
  );
  assert.deepEqual(lines, ['t/properties/key/pattern: (absent) -> "^[A-Z]+-\\\\d+$"']);
  assert.equal(count(counts, "added-format-pattern"), 0);
});

test("a new pattern beside a format that was already there is printed", () => {
  const { lines } = diffDumps(
    tool({ at: { type: "string", format: "email" } }),
    tool({ at: { type: "string", format: "email", pattern: "^.+@.+$" } }),
  );
  assert.deepEqual(lines, ['t/properties/at/pattern: (absent) -> "^.+@.+$"']);
});

test("a changed pattern is printed even when a format is added", () => {
  const { lines } = diffDumps(
    tool({ at: { type: "string", pattern: "^a$" } }),
    tool({ at: { type: "string", format: "date-time", pattern: "^b$" } }),
  );
  assert.deepEqual(lines, ['t/properties/at/pattern: "^a$" -> "^b$"']);
});
