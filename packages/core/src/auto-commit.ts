import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { pathExists, toPosixPath } from "./util.js";

const execFileAsync = promisify(execFile);

/**
 * How long one commit keeps trying while another git process holds a lock file
 * (`index.lock`, usually). Most commits run under the vault's write lock, so
 * this is time every other writer waits too. It is well under both limits that
 * waiting runs into: a writer gives up on the write lock after 30 seconds
 * (`WRITE_LOCK_WAIT_MS`), and the desktop app gives a write 5 to finish when
 * it quits (`QUIT_CLOSE_MS`).
 */
export const GIT_LOCK_WAIT_MS = 3_000;

/** The subject of a commit for files that an earlier commit in this process could not take. */
export const CATCH_UP_SUBJECT = "Commit files left by an earlier write";

/**
 * The auto-commit: commits the files a write touched and nothing else (TV-95).
 *
 * It was `git add -A`, which took in everything uncommitted in the repository:
 * hand edits, what the user had staged, half-merged files and, for a vault
 * inside another repository, that repository's own changes. That was also a
 * safety net, since a file whose commit failed went into the next one. Here
 * such files are remembered instead, and get a commit of their own once one
 * succeeds. The memory is this process's: files left by a process that was
 * killed, or that ran with git off, stay uncommitted until they are written
 * again. Git cannot tell those from a hand edit, so nothing here can either.
 *
 * Never throws. `lastError` is why the last commit did not land.
 */
export class AutoCommit {
  lastError?: string;
  /** Absolute paths whose commit failed, or was put off. */
  private left = new Set<string>();
  /**
   * How long the next commit waits for a git lock. Zero once a whole wait has
   * run out, until a commit succeeds. A lock file left by a git that died never
   * clears, and waiting for it in every write would keep the queue of writers
   * behind the vault's lock long enough for them to give up.
   */
  private lockWaitMs = GIT_LOCK_WAIT_MS;
  /** Commits in one process take turns, rather than fight each other for `index.lock`. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly root: string) {}

  /** Commit what is changed among `touched`. A folder stands for everything in it. */
  commit(message: string, touched: Iterable<string>): Promise<void> {
    const files = [...touched];
    this.queue = this.queue.then(() => this.commitNow(message, files));
    return this.queue;
  }

  /** Leave `files` for the commit after the next one that succeeds. */
  putOff(files: Iterable<string>): void {
    for (const file of files) this.left.add(file);
  }

  /** Everything in the vault has just been committed some other way. */
  caughtUp(): void {
    this.left.clear();
    this.succeeded();
  }

  private succeeded(): void {
    this.lastError = undefined;
    this.lockWaitMs = GIT_LOCK_WAIT_MS;
  }

  private async commitNow(message: string, files: string[]): Promise<void> {
    try {
      await commitFiles(this.root, message, files, this.lockWaitMs);
      this.succeeded();
    } catch (err) {
      if (isLockHeld(err)) this.lockWaitMs = 0;
      this.putOff(files);
      this.lastError = gitReason(err);
      return;
    }
    if (!this.left.size) return;
    const left = [...this.left];
    this.left.clear();
    try {
      // One try: the write in hand is committed, and these can wait for the next.
      await commitFiles(this.root, CATCH_UP_SUBJECT, left, 0);
    } catch (err) {
      this.putOff(left);
      this.lastError = gitReason(err);
    }
  }
}

/**
 * Throw if git would refuse to commit some files and not others, which it does
 * while a merge or a cherry-pick is unfinished. Asked before anything is
 * staged, because a new file staged now would end up in the merge.
 * Returns the vault's path within its repository, "" or ending in "/".
 */
export async function assertCanCommitPart(root: string): Promise<string> {
  const heads = { MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick" };
  const args = Object.keys(heads).flatMap((head) => ["--git-path", head]);
  const [prefix, ...paths] = (await git(root, ["rev-parse", "--show-prefix", ...args])).split("\n");
  for (const [i, what] of Object.values(heads).entries()) {
    if (await pathExists(path.resolve(root, paths[i]))) {
      throw new Error(`Git is in the middle of a ${what} here, so nothing is committed until it is finished or aborted`);
    }
  }
  return prefix;
}

/**
 * Commit those of `touched` that git sees a change in, whatever else is changed
 * or staged. Does nothing if there are none, or if git ignores them.
 *
 * In a repository with no commits the first one takes the whole vault folder,
 * since whoever ran `git init` by hand has nothing else that would ever commit
 * the items written before.
 */
async function commitFiles(root: string, message: string, touched: string[], lockWaitMs: number): Promise<void> {
  if (!touched.length) return;
  let heldSince: number | undefined;
  let checkedAgain = false;
  for (let attempt = 1; ; attempt++) {
    const { add, commit } = await changesAmong(root, touched);
    try {
      if (add.length) await git(root, ["add", ...PATHS_ON_STDIN], add);
      if (commit.length) {
        await git(root, ["commit", "--only", "-q", "--no-verify", "-m", message, ...PATHS_ON_STDIN], commit);
      }
      return;
    } catch (err) {
      if (isLockHeld(err)) {
        heldSince ??= Date.now();
        // Jittered, so that several processes do not come back in lockstep.
        const pause = 20 + Math.random() * Math.min(200, 40 * attempt);
        if (Date.now() + pause - heldSince > lockWaitMs) throw err;
        await new Promise((resolve) => setTimeout(resolve, pause));
        continue;
      }
      // Something else may have committed or moved these files since they were
      // listed: an older build's `git add -A`, say. Listing them again tells.
      if (checkedAgain) throw err;
      checkedAgain = true;
    }
  }
}

/** Paths from stdin, so that no number of them is too long for a command line. Git 2.25 or later. */
const PATHS_ON_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

/** What to `git add` and what to name to `git commit`, as paths from the vault folder in git's own spelling. */
async function changesAmong(root: string, touched: string[]): Promise<{ add: string[]; commit: string[] }> {
  // The status takes no lock, which it otherwise would to save what it learned
  // about the files, and so get in the way of another process's commit.
  const both = [
    assertCanCommitPart(root),
    git(root, [
      "--no-optional-locks",
      ...["status", "--porcelain", "-z", "--branch", "--untracked-files=all", "--no-renames", "--", "."],
    ]),
  ];
  // Both are over before either failure is passed on. A git still running once
  // the write is done keeps Windows from removing the folder, and a closed
  // `VaultService` promises there is none.
  await Promise.allSettled(both);
  const [prefix, status] = await Promise.all(both);
  const wanted = new Set(touched.map((file) => fold(toPosixPath(path.relative(root, file)))));
  const [branch, ...entries] = status.split("\0");
  const add = new Set<string>();
  const commit = new Set<string>();
  for (const entry of entries) {
    // "XY path", with the path from the top of the repository.
    const state = entry.slice(0, 2);
    const file = entry.slice(3 + prefix.length);
    if (!file || !isWithin(fold(file), wanted)) continue;
    // Staged as new and gone since. There is nothing to commit, and `add` drops it from the index.
    const neverWas = state === "AD";
    if (state === "??" || neverWas) add.add(file);
    if (!neverWas) commit.add(file);
  }
  if (commit.size && branch.startsWith("## No commits yet")) return { add: ["."], commit: ["."] };
  return { add: [...add], commit: [...commit] };
}

/** Whether `file` or a folder it is in is one of `wanted`. */
function isWithin(file: string, wanted: ReadonlySet<string>): boolean {
  for (let p = file; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
    if (wanted.has(p)) return true;
  }
  return false;
}

/**
 * A path as it is compared. Git can have `items/a-2.md` where the vault wrote
 * `items/A-2.md`, one file on Windows and macOS, and macOS can hand back an
 * accented name in another form than it was given.
 */
function fold(p: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? p.normalize("NFC").toLowerCase() : p;
}

/** Run git in the vault folder with `paths` on its stdin, each taken as written: `[x].pdf` is one file, not a pattern. */
async function git(root: string, args: string[], paths?: string[]): Promise<string> {
  const running = execFileAsync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    // What it says is read below, and git translates it on some systems.
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: Number.POSITIVE_INFINITY,
    windowsHide: true,
  });
  if (paths) {
    // A git that fails to start or exits early closes the pipe. The exit is
    // what gets reported; without a listener this would crash the process.
    running.child.stdin?.on("error", () => undefined);
    running.child.stdin?.end(paths.join("\0"));
  }
  return (await running).stdout;
}

/** Whether git failed on a lock file: "Unable to create '/vault/.git/index.lock': File exists". */
function isLockHeld(err: unknown): boolean {
  return /\.lock'/.test(gitSaid(err));
}

function gitSaid(err: unknown): string {
  return String((err as { stderr?: string } | undefined)?.stderr ?? "").trim();
}

/** One line on why git failed: what it called fatal, rather than a warning printed before that. */
function gitReason(err: unknown): string {
  const said = gitSaid(err).split(/\r?\n/);
  const reason = said.find((line) => /^(fatal|error):/.test(line)) || said[0];
  return reason || (err instanceof Error ? err.message : String(err)).split("\n")[0];
}
