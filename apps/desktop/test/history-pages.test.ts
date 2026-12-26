import assert from "node:assert/strict";
import { test } from "node:test";

import type { HistoryEntry } from "todo-vault";
import { NO_PAGES, pageToRead, withPage, type LogPages } from "../src/renderer/src/history-pages.js";

/** Entries named by one letter each. A commit's short hash is its first seven. */
const page = (letters: string, hasMore = true) => ({
  entries: [...letters].map((letter) => ({ hash: letter.repeat(40) }) as HistoryEntry),
  hasMore,
});
const head = (letter: string): string => letter.repeat(7);
const shown = (log: LogPages): string => log.pages.map((p) => p.map((e) => e.hash[0]).join("")).join("|");
const more = (log: LogPages): LogPages => ({ ...log, wanted: log.pages.length + 1 });

/** Two pages read while `c` was the newest commit the window knew of. */
const twoPages = (first = "cb"): LogPages => {
  const one = withPage(NO_PAGES, 1, page(first), head("c"));
  return withPage(more(one), 2, page("a", false), head("c"));
};

test("the first page is read, and another only when it is asked for", () => {
  assert.equal(pageToRead(NO_PAGES, head("c")), 1);
  assert.equal(pageToRead(NO_PAGES, undefined), 1);
  const one = withPage(NO_PAGES, 1, page("cb"), head("c"));
  assert.equal(pageToRead(one, head("c")), null);
  assert.equal(pageToRead(more(one), head("c")), 2);
  const two = twoPages();
  assert.equal(shown(two), "cb|a");
  assert.equal(two.hasMore, false);
  assert.equal(pageToRead(two, head("c")), null);
});

test("a commit the list starts with already reads nothing and drops no page under way", () => {
  // The snapshot said b when the view was opened, and the log had c.
  const one = withPage(NO_PAGES, 1, page("cb"), head("b"));
  assert.equal(pageToRead(one, head("b")), null);
  assert.equal(pageToRead(one, head("c")), null);
  assert.equal(pageToRead(more(one), head("b")), 2);
  assert.equal(pageToRead(more(one), head("c")), 2, "still the same read");
});

test("a commit the filter leaves out reads the first page again, once, and keeps the rest", () => {
  const two = twoPages();
  assert.equal(pageToRead(two, head("x")), 1);
  const again = withPage(two, 1, page("cb"), head("x"));
  assert.equal(shown(again), "cb|a");
  assert.equal(again.hasMore, false, "what the last page said, not the first");
  assert.equal(pageToRead(again, head("x")), null);
});

test("a page asked for during that read comes after it", () => {
  const one = more(withPage(NO_PAGES, 1, page("cb"), head("c")));
  assert.equal(pageToRead(one, head("x")), 1);
  assert.equal(pageToRead(withPage(one, 1, page("cb"), head("x")), head("x")), 2);
});

test("a new commit in the list voids the pages, once the first has been read again", () => {
  const two = twoPages();
  assert.equal(pageToRead(two, head("d")), 1);
  assert.equal(shown(two), "cb|a", "still there meanwhile");
  const fresh = withPage(two, 1, page("dc"), head("d"));
  assert.equal(shown(fresh), "dc");
  assert.equal(fresh.hasMore, true);
  assert.equal(pageToRead(fresh, head("d")), null, "and the second is not read by itself");
});

test("an empty list is read again for a new commit, and not for ever", () => {
  const empty = withPage(NO_PAGES, 1, page("", false), head("c"));
  assert.equal(pageToRead(empty, head("c")), null);
  assert.equal(pageToRead(empty, head("d")), 1);
  assert.equal(pageToRead(withPage(empty, 1, page("", false), head("d")), head("d")), null);
  assert.equal(shown(withPage(empty, 1, page("d", false), head("d"))), "d");
});

test("a status with no commit in it reads again, since the log may say why", () => {
  const two = twoPages();
  assert.equal(pageToRead(two, undefined), 1);
  assert.equal(pageToRead(withPage(two, 1, page("cb"), undefined), undefined), null);
});
