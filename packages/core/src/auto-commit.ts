import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { itemIdOf, parseBlobBatch, splitItemPath } from "./history.js";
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
 * again. Git cannot tell those from a hand edit, so nothing here can either,
 * but for one kind: the other half of an item's move (`otherHalves`).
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
 * Throw if a commit of some files and not others would be refused or do harm.
 * Git refuses one while a merge or a cherry-pick is unfinished. During a revert
 * it makes the commit and then forgets the revert, which can't be continued
 * after that. Asked before anything is staged, because a new file staged now
 * would end up in the merge.
 * Returns the vault's path within its repository, "" or ending in "/".
 */
export async function assertCanCommitPart(root: string): Promise<string> {
  const heads = { MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert" };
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

/** A file git sees a change in, by its path from the vault folder in git's own spelling. */
interface Change {
  file: string;
  /** Git has never committed it, whether or not it is staged. */
  isNew: boolean;
  /** Nothing of it is staged yet. */
  untracked: boolean;
  /** Its content in the last commit, when the file is gone. */
  goneBlob?: string;
}

/** What to `git add` and what to name to `git commit`. */
async function changesAmong(root: string, touched: string[]): Promise<{ add: string[]; commit: string[] }> {
  // The status takes no lock, which it otherwise would to save what it learned
  // about the files, and so get in the way of another process's commit.
  const both = [
    assertCanCommitPart(root),
    git(root, [
      "--no-optional-locks",
      ...["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames", "--", "."],
    ]),
  ];
  // Both are over before either failure is passed on. A git still running once
  // the write is done keeps Windows from removing the folder, and a closed
  // `VaultService` promises there is none.
  await Promise.allSettled(both);
  const [prefix, status] = await Promise.all(both);
  const wanted = new Set(touched.map((file) => fold(toPosixPath(path.relative(root, file)))));

  const add = new Set<string>();
  const chosen: Change[] = [];
  const others: Change[] = [];
  let firstCommit = false;
  for (const entry of status.split("\0")) {
    if (entry === "# branch.oid (initial)") firstCommit = true;
    const { state, headBlob, name } = parseStatusEntry(entry);
    const file = name.slice(prefix.length);
    if (!file) continue;
    const isWanted = isWithin(fold(file), wanted);
    if (state === "AD") {
      // Staged as new and gone since. There is nothing to commit, and `add` drops it from the index.
      if (isWanted) add.add(file);
      continue;
    }
    (isWanted ? chosen : others).push({
      file,
      isNew: state === "?" || state.includes("A"),
      untracked: state === "?",
      goneBlob: state.includes("D") ? headBlob : undefined,
    });
  }
  if (firstCommit) return chosen.length ? { add: ["."], commit: ["."] } : { add: [...add], commit: [] };

  chosen.push(...(await otherHalves(root, chosen, others)));
  for (const { file, untracked } of chosen) if (untracked) add.add(file);
  return { add: [...add], commit: [...new Set(chosen.map((c) => c.file))] };
}

/**
 * One entry of `git status --porcelain=v2 -z`: its two letters, the file's blob
 * in HEAD, and its path from the top of the repository. No path for a header.
 */
function parseStatusEntry(entry: string): { state: string; headBlob?: string; name: string } {
  if (entry.startsWith("? ")) return { state: "?", name: entry.slice(2) };
  // "1 XY sub mH mI mW hH hI path", and for an unmerged file "u XY sub m1 m2 m3 mW h1 h2 h3 path".
  const fields = entry.split(" ");
  if (fields[0] === "1") return { state: fields[1], headBlob: fields[6], name: fields.slice(8).join(" ") };
  if (fields[0] === "u") return { state: "U", name: fields.slice(10).join(" ") };
  return { state: "", name: "" };
}

/**
 * The item files among `others` that are the other half of a move `chosen` has
 * one half of: the old file, gone, where `chosen` has the new one, or the
 * reverse.
 *
 * A move can be left uncommitted, by a commit that failed or a write with git
 * off, and a later write then touches only one of its two files. An item's
 * history is followed through a move by finding both in one commit
 * (`Vault.itemCommits`), so committing one without the other would cut it off
 * from everything before the move for good. The `id` in the two files decides,
 * as it does there.
 *
 * Two items can have one `id`, when a file was copied by hand. So a half with no
 * partner in `chosen` brings every uncommitted half with its `id`, on both
 * sides. Which belongs with which is for the reader to say: it goes by key and
 * number, and can only do that if it finds all of them in the commit.
 *
 * Reads nothing unless there is a half on each side, which an ordinary write
 * does not have.
 */
async function otherHalves(root: string, chosen: Change[], others: Change[]): Promise<Change[]> {
  // A path that is staged as gone and there again untracked is not a move.
  const twice = new Set<string>();
  const seen = new Set<string>();
  for (const { file } of [...chosen, ...others]) (seen.has(file) ? twice : seen).add(file);
  const isHalf = (c: Change) =>
    (c.isNew || c.goneBlob !== undefined) && splitItemPath(c.file)?.folder === "" && !twice.has(c.file);
  const mine = chosen.filter(isHalf);
  const loose = others.filter(isHalf);
  const pairs = (a: Change, b: Change) => a.isNew !== b.isNew;
  if (!mine.some((c) => loose.some((o) => pairs(c, o)))) return [];

  const ids = await itemIds(root, [...mine, ...loose]);
  const isOtherHalf = (c: Change) => (o: Change) => pairs(c, o) && ids.get(o) === ids.get(c);
  const incomplete = new Set<string>();
  for (const c of mine) {
    const id = ids.get(c);
    if (id && !mine.some(isOtherHalf(c)) && loose.some(isOtherHalf(c))) incomplete.add(id);
  }
  return loose.filter((o) => incomplete.has(ids.get(o) ?? ""));
}

/**
 * The `id` in each item file: as it is on disk, or as it was committed for one
 * that is gone. Undefined for one that can't be read, which then has no match
 * and stays uncommitted. It never stops the commit that was asked for.
 */
async function itemIds(root: string, files: Change[]): Promise<Map<Change, string | undefined>> {
  const ids = new Map<Change, string | undefined>();
  const gone = files.filter((c) => c.goneBlob !== undefined);
  if (gone.length) {
    const contents = await readBlobs(root, [...new Set(gone.map((c) => c.goneBlob as string))]);
    for (const c of gone) {
      const bytes = contents.get(c.goneBlob as string);
      try {
        ids.set(c, bytes && itemIdOf(new TextDecoder().decode(bytes)));
      } catch {
        // Longer than a string can be, say.
      }
    }
  }
  for (const c of files) {
    if (c.goneBlob !== undefined) continue;
    const text = await fs.readFile(path.join(root, c.file), "utf8").catch(() => undefined);
    ids.set(c, text === undefined ? undefined : itemIdOf(text));
  }
  return ids;
}

/**
 * The contents of these blobs, without those git cannot read. It stops at a
 * damaged one, so what it was given is then split until that one is on its own.
 *
 * Only 128, git's own code for a fatal error, says that about a blob. A git that
 * did not start or was killed says nothing, and taking it for a damaged blob
 * would commit half of a move. So that fails the commit, and a later one has both
 * halves. On Windows, one ended by another process has exit code 1 and no signal.
 */
async function readBlobs(root: string, blobs: string[]): Promise<Map<string, Uint8Array>> {
  try {
    return parseBlobBatch(await gitBytes(root, ["cat-file", "--batch"], `${blobs.join("\n")}\n`));
  } catch (err) {
    if ((err as { code?: unknown }).code !== 128) throw err;
    if (blobs.length === 1) return new Map();
    const half = blobs.length >> 1;
    return new Map([...(await readBlobs(root, blobs.slice(0, half))), ...(await readBlobs(root, blobs.slice(half)))]);
  }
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
  return (await gitBytes(root, args, paths?.join("\0"))).toString("utf8");
}

async function gitBytes(root: string, args: string[], input?: string): Promise<Buffer> {
  const running = execFileAsync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    // What it says is read below, and git translates it on some systems.
    env: { ...process.env, LC_ALL: "C" },
    encoding: "buffer",
    maxBuffer: Number.POSITIVE_INFINITY,
    windowsHide: true,
  });
  if (input !== undefined) {
    // A git that fails to start or exits early closes the pipe. The exit is
    // what gets reported; without a listener this would crash the process.
    running.child.stdin?.on("error", () => undefined);
    running.child.stdin?.end(input);
  }
  return (await running).stdout;
}

/** Whether git failed on a lock file: "Unable to create '/vault/.git/index.lock': File exists". */
function isLockHeld(err: unknown): boolean {
  return /\.lock'/.test(gitSaid(err));
}

function gitSaid(err: unknown): string {
  return String((err as { stderr?: Buffer | string } | undefined)?.stderr ?? "").trim();
}

/** One line on why git failed: what it called fatal, rather than a warning printed before that. */
function gitReason(err: unknown): string {
  const said = gitSaid(err).split(/\r?\n/);
  const reason = said.find((line) => /^(fatal|error):/.test(line)) || said[0];
  return reason || (err instanceof Error ? err.message : String(err)).split("\n")[0];
}
