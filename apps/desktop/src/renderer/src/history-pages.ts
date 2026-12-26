import type { HistoryEntry, HistoryPage } from "todo-vault";

/**
 * Which pages the History view has, which it needs next, and when a new commit
 * voids them. Free of React, so that `apps/desktop/test` can run it.
 */
export interface LogPages {
  pages: HistoryEntry[][];
  /** How many pages were asked for. One more than there are, while one is read. */
  wanted: number;
  hasMore: boolean;
  /** `lastCommit.hash` when the first page was last read. */
  head: string | undefined;
}

export const NO_PAGES: LogPages = { pages: [], wanted: 1, hasMore: false, head: undefined };

/**
 * The page to read now, counted from 1, or null when the list has all it needs.
 *
 * A new `head` need not be new to the list. The snapshot can have been behind
 * when the view was opened, while the log was read with that commit in it
 * (TV-126). If the first entry is that commit, nothing has to be read. If not,
 * the commit can still be one the list does not show: of another project than
 * the filter's, or one that touches nothing the log lists. Only reading the first
 * page again tells.
 */
export function pageToRead(log: LogPages, head: string | undefined): number | null {
  if (!log.pages.length) return 1;
  const newest = log.pages[0][0];
  const known = head === log.head || (head !== undefined && newest?.hash.startsWith(head) === true);
  if (!known) return 1;
  return log.pages.length < log.wanted ? log.pages.length + 1 : null;
}

/**
 * The list once `page` has been read, asked for when `head` was the newest commit.
 *
 * A new commit shifts every offset below it, so a first page that starts with
 * another entry than before voids the pages after it. One that starts the same
 * leaves them all.
 */
export function withPage(
  log: LogPages,
  page: number,
  answer: Pick<HistoryPage, "entries" | "hasMore">,
  head: string | undefined,
): LogPages {
  const { entries, hasMore } = answer;
  if (page > 1) return { ...log, pages: [...log.pages.slice(0, page - 1), entries], hasMore };
  if (log.pages.length && log.pages[0][0]?.hash === entries[0]?.hash) return { ...log, head };
  return { pages: [entries], wanted: 1, hasMore, head };
}
