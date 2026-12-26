import type { GitStatus, HistoryEntry } from "todo-vault";

/**
 * What a history on screen needs because another process writes its files first
 * and commits them afterwards (TV-126).
 *
 * The app reloads on the files, and can read the log before the commit is in it.
 * Nothing watches `.git`, so nothing would ask again. So while a history is on
 * screen, the window looks twice for a newer commit after each change.
 *
 * Kept free of React, so that `apps/desktop/test` can run it.
 */

/**
 * How long after the last change to look. Most late commits are a fraction of a
 * second late, hence the first. Core gives up on a held `index.lock` about 3 s
 * after it wrote the files, hence the last.
 */
export const LOOK_AFTER_MS = [1_000, 4_000];

/**
 * Whether `newest`, the newest entry in the log, is a commit that the snapshot
 * on screen does not have yet.
 *
 * Another hash is not enough. The newest commit can be one that touches nothing
 * the log lists: another folder of a larger repository, say. The newest entry is
 * then an older commit than `lastCommit`. Git keeps whole seconds, so within one
 * second the two cannot be told apart, and that counts as late.
 */
export function isLateCommit(
  newest: Pick<HistoryEntry, "hash" | "at"> | undefined,
  lastCommit: GitStatus["lastCommit"],
): boolean {
  if (!newest) return false;
  if (!lastCommit) return true;
  // `lastCommit` has the short hash, and each time has its committer's own offset.
  if (newest.hash.startsWith(lastCommit.hash)) return false;
  return Date.parse(newest.at) >= Date.parse(lastCommit.at);
}

/** Two git statuses that say the same. Both come from `gitStatus()`, so in the same order. */
export function sameGit(a: GitStatus, b: GitStatus): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface Timer {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const realTimer: Timer = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface CommitLooks {
  /** A history came on screen. Returns what to call when it goes. */
  follow: () => () => void;
  /** Something changed on disk: look again from now, in place of the looks before. */
  changed: () => void;
  cancel: () => void;
}

/**
 * When to look: `LOOK_AFTER_MS` after the last change, with a history on screen,
 * and then not at all until the next change.
 *
 * Every look runs, also after one that found a commit. Creating an item, adding
 * a note and copying an attachment do not take the vault's write lock, so two of
 * those can both commit late.
 *
 * `worthIt` is asked when the looks would start: without a repository no commit
 * can come.
 */
export function commitLooks(look: () => void, worthIt: () => boolean, timer: Timer = realTimer): CommitLooks {
  let followers = 0;
  let waiting: unknown[] = [];

  const cancel = (): void => {
    for (const handle of waiting) timer.clear(handle);
    waiting = [];
  };
  const changed = (): void => {
    cancel();
    if (followers === 0 || !worthIt()) return;
    waiting = LOOK_AFTER_MS.map((ms) => timer.set(look, ms));
  };
  const follow = (): (() => void) => {
    followers += 1;
    // It may have been opened between a change and its commit.
    if (followers === 1) changed();
    let gone = false;
    return () => {
      if (gone) return;
      gone = true;
      followers -= 1;
      if (followers === 0) cancel();
    };
  };
  return { follow, changed, cancel };
}

/** What the item panel's history was last read for. */
export interface ItemRead {
  updated: string;
  rank: number | undefined;
  /** `lastCommit.hash` as of the last snapshot that had one. */
  head: string | undefined;
  /** Whether the next new commit is still worth a read. */
  oneMore: boolean;
}

/**
 * Whether the open item's history has to be read, now that the panel shows
 * `now`. `before` is what this gave last time, or null for a section just opened
 * or another item.
 *
 * A change to the item is read at once, and once more at the next new commit.
 * That commit is the change's own if it was late. It can also be anybody's: when
 * the change and a new commit arrive together, the commit may still be an earlier
 * one's, and nothing cheap tells which.
 *
 * One is enough for two quick changes to the item. Those take turns under the
 * vault's write lock, commit included, so the first one's commit has landed
 * before the second change can be seen. And after that one, no commit to other
 * items costs a read, since an item's history is the dearest thing the app reads.
 */
export function readForItem(
  before: ItemRead | null,
  now: Omit<ItemRead, "oneMore">,
): { read: boolean; next: ItemRead } {
  // A status that could not be read has no commit in it, which is not a new one.
  const head = now.head ?? before?.head;
  if (!before || before.updated !== now.updated || before.rank !== now.rank) {
    return { read: true, next: { ...now, head, oneMore: true } };
  }
  const read = before.oneMore && head !== before.head;
  return { read, next: { ...now, head, oneMore: before.oneMore && !read } };
}
