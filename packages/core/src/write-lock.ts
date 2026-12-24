import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";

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

export interface WriteLockOptions {
  staleMs?: number;
  waitMs?: number;
  heartbeatMs?: number;
}

/**
 * `mkdir` errors other than EEXIST mean the lock cannot be made at all: a
 * read-only or permission-broken vault root, or a root that is gone. Those
 * are thrown. The one exception is Windows, which reports EPERM or EACCES for
 * a directory another process is removing at that moment; so a few quick
 * retries are allowed before the error is believed.
 */
const MKDIR_ERROR_RETRIES = 3;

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
  let mkdirErrors = 0;

  for (let attempt = 0; ; attempt++) {
    try {
      await fs.mkdir(lockPath);
      const ino = await inodeOf(lockPath);
      return holdWithHeartbeat(lockPath, ino, heartbeatMs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        const busy = isPermissionError(err) && mkdirErrors < MKDIR_ERROR_RETRIES;
        if (!busy) throw err;
        mkdirErrors += 1;
        await sleep(10 * 2 ** mkdirErrors);
        continue;
      }
      // Only consecutive permission errors count against the retries. Under
      // long contention a waiter can see one each time a holder releases, and
      // those must not add up to a failure while it is still waiting its turn.
      mkdirErrors = 0;
    }

    const outcome = await breakIfStale(lockPath, staleMs);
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

/** What Windows reports, for a moment, on a directory another process has open or is removing. */
function isPermissionError(err: unknown): boolean {
  return hasCode(err, "EPERM") || hasCode(err, "EACCES");
}

async function breakIfStale(lockPath: string, staleMs: number): Promise<"broken" | "held"> {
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
  } catch {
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
