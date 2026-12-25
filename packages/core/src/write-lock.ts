import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * The vault's write lock: an empty directory at the vault root, held while a
 * write re-reads an item, changes it and writes it back (TV-79).
 *
 * A directory rather than a file because `mkdir` is the one create that fails
 * with `EEXIST` atomically on every filesystem Node runs on, and because git
 * does not track an empty directory. That second part matters: `git add -A`
 * from a build of core that knows nothing of this lock would otherwise commit
 * whatever a lock file held. Nothing is put inside it for the same reason.
 *
 * Every reader of the vault (`load()`, the desktop watcher on items/,
 * projects/ and scratch/) ignores it.
 */
export const WRITE_LOCK_DIR = ".write-lock";

/**
 * A lock whose mtime is older than this is taken to belong to a process that
 * died holding it, and is broken. A live holder never looks this old, however
 * long it holds the lock, because it touches the mtime every
 * `WRITE_LOCK_HEARTBEAT_MS` (the heartbeat). Most writes hold the lock for one
 * item's read, write and git commit, well under a second; `moveItem` re-reads
 * a whole project and may have to rank many of its items, which on a large
 * vault can take seconds. Fifteen seconds is how long every writer waits after a
 * crash, and leaves room for a heartbeat delayed by a busy event loop.
 */
export const WRITE_LOCK_STALE_MS = 15_000;

/** How often a holder refreshes the lock's mtime: a third of the stale age. */
export const WRITE_LOCK_HEARTBEAT_MS = 5_000;

/**
 * How long to wait for the lock before giving up. Longer than the stale age,
 * so a lock left by a crash is always broken before a waiter gives up on it.
 * A live holder that keeps the lock longer than this makes the waiter give up.
 */
export const WRITE_LOCK_WAIT_MS = 30_000;

export class WriteLockTimeoutError extends Error {
  constructor(
    readonly lockPath: string,
    waitMs: number = WRITE_LOCK_WAIT_MS,
  ) {
    super(
      `Another process has been writing to this vault for over ${Math.round(waitMs / 1000)}s, ` +
        `so this write was not made. If nothing is writing, remove ${lockPath} and try again.`,
    );
    this.name = "WriteLockTimeoutError";
  }
}

/**
 * The lock could not be created: the vault's folder refuses it. Keeps the
 * `code` of the error it was refused with, which callers tell the failure by.
 */
export class WriteLockDeniedError extends Error {
  readonly code: string;

  constructor(lockPath: string, cause: NodeJS.ErrnoException, lockSeen: boolean) {
    const folder = path.dirname(lockPath);
    super(
      `This write was not made, because its lock, ${lockPath}, could not be created (${cause.code}). ` +
        (lockSeen
          ? `Either the vault folder ${folder} cannot be written to, or another program is keeping the last lock from being removed.`
          : `The vault folder ${folder} cannot be written to: check its permissions.`),
      { cause },
    );
    this.name = "WriteLockDeniedError";
    this.code = cause.code ?? "";
  }
}

export interface WriteLockOptions {
  staleMs?: number;
  waitMs?: number;
  heartbeatMs?: number;
}

/**
 * `mkdir` errors other than EEXIST mean the lock cannot be made at all: a
 * read-only or permission-broken vault root, or a root that is gone. Those
 * are thrown. The one exception is Windows, which reports EPERM or EACCES for
 * a directory that is marked for deletion and whose deleting handle is not
 * closed yet; so a few quick retries are allowed before the error is believed.
 */
const MKDIR_ERROR_RETRIES = 3;

/**
 * How long permission errors in a row are waited out when there is a lock for
 * them to be about: this waiter has seen one, or one is there now. A removal
 * is usually over in milliseconds, but takes as long as the remover needs to
 * be scheduled again, which on a loaded machine can be far longer than the
 * quick retries (TV-142). Bounded well below `WRITE_LOCK_WAIT_MS`, since a
 * folder that lost its write permission meanwhile gives the same error.
 *
 * The same time is allowed for a stale lock that may not be renamed aside: in
 * a folder that cannot be written to, `mkdir` says only that the lock is
 * there, and the refused rename is what tells.
 */
const LOCK_REMOVAL_WAIT_MS = 5_000;

/** Delays between attempts to remove the lock on release. */
const RELEASE_RETRY_DELAYS_MS = [10, 40, 100];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take the lock at `lockPath`, waiting for it if another holder has it.
 * Resolves to the release function, which never throws.
 *
 * While held, the lock's mtime is refreshed every `heartbeatMs`, so that a
 * lock older than `staleMs` can only be one whose holder died.
 *
 * Breaking a stale lock renames it aside first, so two waiters that both find
 * the same stale lock cannot both remove it: one rename wins. A waiter that
 * checked a stale lock and then renamed a fresh one that replaced it in the
 * meantime puts it back. If that fails too, both holders write at once, which
 * is the behaviour before this lock existed, and only after a crash.
 */
export async function acquireWriteLock(
  lockPath: string,
  opts: WriteLockOptions = {},
): Promise<() => Promise<void>> {
  const staleMs = opts.staleMs ?? WRITE_LOCK_STALE_MS;
  const waitMs = opts.waitMs ?? WRITE_LOCK_WAIT_MS;
  const heartbeatMs = opts.heartbeatMs ?? Math.min(WRITE_LOCK_HEARTBEAT_MS, Math.floor(staleMs / 3));
  const deadline = Date.now() + waitMs;
  // Permission errors in a row, when the first of them came, and whether this
  // waiter has seen a lock at all.
  let mkdirErrors = 0;
  let firstErrorAt = 0;
  let lockSeen = false;
  // The same for refusals in a row to break a stale lock.
  let breakRefusals = 0;
  let firstRefusalAt = 0;

  for (let attempt = 0; ; attempt++) {
    try {
      await fs.mkdir(lockPath);
      const ino = await inodeOf(lockPath);
      return holdWithHeartbeat(lockPath, ino, heartbeatMs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        if (hasCode(err, "EROFS")) throw new WriteLockDeniedError(lockPath, err as NodeJS.ErrnoException, false);
        if (!isPermissionError(err)) throw err;
        breakRefusals = 0;
        if (mkdirErrors === 0) firstErrorAt = Date.now();
        mkdirErrors += 1;
        lockSeen ||= await lockIsThere(lockPath);
        if (mkdirErrors > MKDIR_ERROR_RETRIES) {
          if (!lockSeen || Date.now() - firstErrorAt >= LOCK_REMOVAL_WAIT_MS) {
            throw new WriteLockDeniedError(lockPath, err as NodeJS.ErrnoException, lockSeen);
          }
          if (Date.now() >= deadline) throw new WriteLockTimeoutError(lockPath, waitMs);
        }
        await sleep(Math.min(100, 10 * 2 ** mkdirErrors));
        continue;
      }
      // Only consecutive permission errors count against the retries. Under
      // long contention a waiter can see one each time a holder releases, and
      // those must not add up to a failure while it is still waiting its turn.
      mkdirErrors = 0;
      lockSeen = true;
    }

    const outcome = await breakIfStale(lockPath, staleMs);
    if (typeof outcome === "object") {
      if (breakRefusals === 0) firstRefusalAt = Date.now();
      breakRefusals += 1;
      if (breakRefusals > MKDIR_ERROR_RETRIES && Date.now() - firstRefusalAt >= LOCK_REMOVAL_WAIT_MS) {
        throw new WriteLockDeniedError(lockPath, outcome.refused, true);
      }
    } else {
      breakRefusals = 0;
    }
    if (Date.now() >= deadline) throw new WriteLockTimeoutError(lockPath, waitMs);
    if (outcome === "broken") {
      // Gone or just broken: try again almost at once, but never in a tight loop.
      await sleep(1 + Math.random() * 4);
      continue;
    }
    // Backs off from 5 ms to at most 100 ms, jittered so that waiters do not
    // retry in lockstep.
    await sleep(5 + Math.random() * Math.min(100, 5 * 2 ** Math.min(attempt, 5)));
  }
}

/**
 * Whether a lock is there after `mkdir` was refused with a permission error.
 * One that Windows is still removing usually answers `stat` as if nothing had
 * happened, or refuses it as it refused the `mkdir`. Only a clean "not there"
 * says that the error is not about a lock.
 */
async function lockIsThere(lockPath: string): Promise<boolean> {
  try {
    await fs.stat(lockPath);
    return true;
  } catch (err) {
    return isPermissionError(err);
  }
}

function holdWithHeartbeat(
  lockPath: string,
  ino: bigint | undefined,
  heartbeatMs: number,
): () => Promise<void> {
  // Settles once every touch started so far has.
  let touches: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    const now = new Date();
    // A failed touch is retried on the next beat. If the lock is gone or was
    // taken over, touching it does no harm: it belongs to a live holder.
    touches = Promise.all([touches, fs.utimes(lockPath, now, now).catch(() => {})]);
  }, heartbeatMs);
  // The heartbeat alone never keeps a process alive.
  timer.unref();
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    // So no touch outlives the hold: a write, and VaultService.close(), leaves
    // nothing running in the vault folder once it resolves (TV-90).
    await touches;
    await release(lockPath, ino);
  };
}

/**
 * The inode of the lock this holder just made, which release compares against
 * to tell its own lock from one that replaced it. A permission error is
 * retried, as in release, since on Windows a scanner or the indexer can hold
 * the new directory for a moment (TV-85). `undefined` means it could not be
 * learned, and release then leaves the lock alone; `0n` is a filesystem that
 * has no inode numbers, where the check cannot be made at all.
 */
async function inodeOf(target: string): Promise<bigint | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await fs.stat(target, { bigint: true })).ino;
    } catch (err) {
      if (!isPermissionError(err) || attempt >= RELEASE_RETRY_DELAYS_MS.length) return undefined;
      await sleep(RELEASE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * Removes the lock only if it is still the one this holder made: a lock that
 * was broken as stale and retaken by someone else is theirs now. A failed
 * removal is retried a few times, since on Windows an antivirus scanner or
 * the indexer can hold the directory for a moment, and a lock left behind
 * would stall every writer until it goes stale. That includes the check
 * before the removal: only ENOENT there means the lock is gone, and a
 * permission error is one more thing to retry.
 *
 * A holder that never learned its lock's inode cannot make that check, so it
 * leaves the lock to go stale rather than risk removing someone else's
 * (TV-85). Writers wait out the stale age once, which is the cost of a lock
 * left by a crash, against two holders writing at once. Its mtime is no
 * substitute for the inode: this holder's heartbeat may have touched the
 * other holder's lock after it was retaken.
 */
async function release(lockPath: string, ino: bigint | undefined): Promise<void> {
  if (ino === undefined) return;
  for (let attempt = 0; ; attempt++) {
    try {
      const current = (await fs.stat(lockPath, { bigint: true })).ino;
      if (ino !== 0n && current !== ino) return;
      await fs.rmdir(lockPath);
      return;
    } catch (err) {
      if (hasCode(err, "ENOENT")) return;
      // Left behind; the next writer breaks it once it is stale.
      if (attempt >= RELEASE_RETRY_DELAYS_MS.length) return;
      await sleep(RELEASE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

function hasCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

/** What Windows reports on a directory that is being removed, or that a scanner holds for a moment. */
function isPermissionError(err: unknown): boolean {
  return hasCode(err, "EPERM") || hasCode(err, "EACCES");
}

/**
 * `refused` is a stale lock that the folder's permissions, or a read-only file
 * system, kept from being renamed. Any other failed rename means someone else
 * dealt with the lock first.
 */
async function breakIfStale(
  lockPath: string,
  staleMs: number,
): Promise<"broken" | "held" | { refused: NodeJS.ErrnoException }> {
  let stat;
  try {
    stat = await fs.stat(lockPath, { bigint: true });
  } catch {
    return "broken"; // released between our mkdir and this stat: try again now
  }
  if (Date.now() - Number(stat.mtimeMs) < staleMs) return "held";

  const aside = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(lockPath, aside);
  } catch (err) {
    if (isPermissionError(err) || hasCode(err, "EROFS")) return { refused: err as NodeJS.ErrnoException };
    return "held"; // another waiter broke it first, or it was released
  }
  const moved = await fs.stat(aside, { bigint: true }).catch(() => undefined);
  if (moved && moved.ino !== 0n && moved.ino !== stat.ino) {
    // Not the stale lock we looked at: a fresh one replaced it in between.
    await fs.rename(aside, lockPath).catch(() => {});
    return "held";
  }
  await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
  return "broken";
}
