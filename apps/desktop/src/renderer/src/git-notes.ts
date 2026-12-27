import type { GitStatus } from "todo-vault";

/**
 * What the window says about the vault's git status in more than one place, so
 * that the places cannot disagree. Free of React, so that `apps/desktop/test`
 * can run it.
 *
 * A `fault` comes first everywhere: git cannot read the repository, so what the
 * rest of the status says may only be what git could not find out (TV-166).
 */

/** The lead-in to a fault. The banner sets the reason after it apart as code. */
export const CANNOT_READ = "Git cannot read this vault's history:";

/** The sidebar's label. It reads off the status as `gitTitle` does, in its order. */
export function gitLabel(git: GitStatus): string {
  if (git.healthy) return "history on";
  if (git.fault !== undefined) return "history unreadable";
  return "history off";
}

/** The sidebar's tooltip. */
export function gitTitle(git: GitStatus): string {
  if (git.healthy) return `Every write is committed to ${git.repoRoot}`;
  if (git.fault !== undefined) return `${CANNOT_READ} ${git.fault}`;
  return git.lastError ?? "Auto-commit is not active for this vault";
}

/**
 * What the History view says in place of the log when git is not recording.
 *
 * Null with a fault, which does not mean that there is no log: git can often
 * still read it, as with `core.bare` set in the vault's own repository.
 *
 * None of these offers to set git up: turning history on is a separate,
 * already-designed entry, and a read-only log is the wrong place to grow a
 * write-side git action.
 */
export function notRecording(git: GitStatus): string | null {
  if (git.fault !== undefined) return null;
  if (!git.gitAvailable) return "Git is not installed, so nothing is being recorded.";
  if (!git.isRepo) {
    return "This vault folder is not a git repository, so no history is being kept. Deletes still go to .trash and stay recoverable.";
  }
  if (git.ignored) {
    return "The repository this vault sits in ignores it, so nothing here is being committed.";
  }
  if (!git.lastCommit) return "No commits yet.";
  return null;
}

/** What the History view says when the log was read and had nothing in it. */
export function emptyLog(git: GitStatus): string {
  return git.fault === undefined ? "Nothing recorded here." : `${CANNOT_READ} ${git.fault}`;
}
