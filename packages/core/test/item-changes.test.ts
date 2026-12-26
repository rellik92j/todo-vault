// TV-97: the reply of vault_get_history has to stay small enough for a model
// without losing a text that is nowhere else. These are the rules for that, on
// pages made by hand. mcp-history.test.ts has the tool over real sessions.

import assert from "node:assert/strict";
import test from "node:test";

import type { FileChange, HistoryEntry, HistoryPage } from "../src/history.js";
import { ADDED_COMMENT_CHARS, PAGE_CHARS, changesPage } from "../src/item-changes.js";
import { diffLines } from "../src/text-diff.js";

function entry(n: number, file: Partial<FileChange> = {}): HistoryEntry {
  return {
    hash: String(n).padStart(40, "0"),
    shortHash: String(n).padStart(8, "0"),
    author: "The machine's git user",
    at: "2026-12-25T18:19:18-07:00",
    subject: "Update SA-1",
    files: [{ kind: "modified", path: "items/SA-1.md", subject: "item", fields: [], bodyChanged: false, ...file }],
  };
}

const page = (entries: HistoryEntry[], hasMore = false): HistoryPage => ({ entries, hasMore });

const one = (file: Partial<FileChange>) => changesPage("SA-1", 0, page([entry(1, file)])).changes[0]!;

const edit = (before: string, after: string): Partial<FileChange> => ({
  bodyChanged: true,
  body: diffLines(before, after),
});

test("a change has the commit, its time in UTC, and no author", () => {
  const reply = changesPage("SA-1", 0, page([entry(1, { fields: [{ field: "status", before: "todo", after: "done" }] })]));
  assert.deepEqual(reply, {
    key: "SA-1",
    offset: 0,
    count: 1,
    changes: [
      {
        commit: "00000001",
        at: "2026-12-26T01:19:18.000Z",
        subject: "Update SA-1",
        kind: "modified",
        fields: [{ field: "status", before: "todo", after: "done" }],
      },
    ],
    has_more: false,
  });
});

test("a list gives its entries and not the whole list beside them", () => {
  const change = one({
    fields: [
      {
        field: "completions",
        before: "2026-12-23, 2026-12-24",
        after: "2026-12-23, 2026-12-24, 2026-12-25",
        items: [{ op: "added", after: "2026-12-25" }],
      },
      { field: "labels", before: "a, b", after: "b, a" },
    ],
  });
  assert.deepEqual(change.fields, [
    { field: "completions", items: [{ op: "added", after: "2026-12-25" }] },
    // Only the order differs, so there are no entries to give instead.
    { field: "labels", before: "a, b", after: "b, a" },
  ]);
});

test("the text of a comment is cut only when it was added, and says how long it is", () => {
  const long = "x".repeat(ADDED_COMMENT_CHARS + 1);
  const exact = "y".repeat(ADDED_COMMENT_CHARS);
  const emoji = `${"z".repeat(ADDED_COMMENT_CHARS - 1)}🎉 and on`;
  const change = one({
    fields: [
      {
        field: "comments",
        before: "2",
        after: "5",
        items: [
          { op: "removed", before: long },
          { op: "changed", before: long, after: `${long}!` },
          { op: "added", after: long },
          { op: "added", after: exact },
          { op: "added", after: emoji },
        ],
      },
      { field: "links", after: "1", items: [{ op: "added", after: long }] },
    ],
  });
  assert.deepEqual(change.fields, [
    {
      field: "comments",
      items: [
        { op: "removed", before: long },
        { op: "changed", before: long, after: `${long}!` },
        { op: "added", after: `${"x".repeat(ADDED_COMMENT_CHARS)}…`, length: long.length },
        { op: "added", after: exact },
        { op: "added", after: `${"z".repeat(ADDED_COMMENT_CHARS - 1)}…`, length: emoji.length },
      ],
    },
    { field: "links", items: [{ op: "added", after: long }] },
  ]);
});

test("a description edit reads the same way when it was too large to diff", () => {
  assert.deepEqual(one(edit("Keep\nOld\n", "Keep\nNew\n\n")).description, {
    added: 2,
    removed: 1,
    diff: "- Old\n+ New\n+ ",
  });

  const lines = (word: string) => Array.from({ length: 300 }, (_, i) => `${word} ${i}`);
  const rewrite = edit(`Keep\n${lines("old").join("\n")}`, `Keep\n${lines("new").join("\n")}`);
  assert.equal(rewrite.body!.truncated, true);
  assert.deepEqual(one(rewrite).description, {
    added: 300,
    removed: 300,
    diff: [...lines("old").map((l) => `- ${l}`), ...lines("new").map((l) => `+ ${l}`)].join("\n"),
  });
});

test("a move says from where to where, and a change that was not read says so", () => {
  const moved = one({ kind: "trashed", fromPath: "items/SA-1.md", path: ".trash/items/SA-1-x.md" });
  assert.equal(moved.kind, "trashed");
  assert.equal(moved.from, "items/SA-1.md");
  assert.equal(moved.to, ".trash/items/SA-1-x.md");

  const unread = one({ bodyChanged: true, unparsed: "partial" });
  assert.equal(unread.unparsed, "partial");
  assert.equal(unread.description, undefined);

  // Where git did not pair the two ends of a move, the one the item is at now.
  const apart = entry(1, { kind: "deleted", path: "items/SA-1.md" });
  apart.files.push({ ...apart.files[0]!, kind: "added", path: "items/OPS-1.md" });
  assert.equal(changesPage("SA-1", 0, page([apart])).changes[0]!.kind, "added");
});

test("a page stops once it is large, and next_offset goes on without a gap", () => {
  const entries = Array.from({ length: 30 }, (_, n) => entry(n, edit("", `${n} ${"x".repeat(2000)}`)));
  const commits: string[] = [];
  let pages = 0;
  for (let offset: number | undefined = 0; offset !== undefined; pages++) {
    const reply = changesPage("SA-1", offset, page(entries.slice(offset, offset + 20), offset + 20 < entries.length));
    assert.equal(reply.count, reply.changes.length);
    assert.ok(reply.count > 0 && reply.count < 20, `${reply.count} changes`);
    // As the server prints it, which is cut at 24,000.
    assert.ok(JSON.stringify(reply, null, 2).length < PAGE_CHARS + 1000);
    assert.equal(reply.has_more, reply.next_offset !== undefined);
    commits.push(...reply.changes.map((c) => c.commit));
    offset = reply.next_offset;
  }
  assert.ok(pages > 1);
  assert.deepEqual(commits, entries.map((e) => e.shortHash));
});

test("one change larger than a page is given whole, on a page of its own", () => {
  const huge = "x".repeat(PAGE_CHARS * 2);
  const entries = [entry(1), entry(2, edit("", huge)), entry(3)];
  assert.deepEqual(changesPage("SA-1", 0, page(entries)).next_offset, 1);

  const alone = changesPage("SA-1", 1, page(entries.slice(1)));
  assert.equal(alone.count, 1);
  assert.equal(alone.next_offset, 2);
  assert.ok(alone.changes[0]!.description!.diff.endsWith(huge));

  const last = changesPage("SA-1", 1, page([entries[1]!]));
  assert.equal(last.has_more, false);
  assert.equal("next_offset" in last, false);
});
