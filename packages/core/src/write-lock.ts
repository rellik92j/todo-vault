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
 * A lock older than this is taken to belong to a process that died holding it,
 * and is broken. A write holds it for one item's read and write plus a git
 * commit, which is well under a second; fifteen leaves room for a slow commit
 * on a large repo, and is how long every writer waits after a crash.
 */
export const WRITE_LOCK_STALE_MS = 15_000;

/**
 * How long to wait for the lock before giving up. Longer than the stale age,
 * so a lock left by a crash is always broken before a waiter gives up on it.
 */
export const WRITE_LOCK_WAIT_MS = 30_000;

export class WriteLockTimeoutError extends Error {
  constructor(readonly lockPath: string) {
    super(
      `Another process has been writing to this vault for over ${WRITE_LOCK_WAIT_MS / 1000}s, ` +
        `so this write was not made. If nothing is writing, remove ${lockPath} and try again.`,
    );
    this.name = "WriteLockTimeoutError";
  }
}

/**
 * Take the lock at `lockPath`, waiting for it if another holder has it.
 * Resolves to the release function, which never throws.
 *
 * Breaking a stale lock renames it aside first, so two waiters that both find
 * the same stale lock cannot both remove it: one rename wins. A waiter that
 * checked a stale lock and then renamed a fresh one that replaced it in the
 * meantime puts it back. If that fails too, both holders write at once, which
 * is the behaviour before this lock existed, and only after a crash.
 */
export async function acquireWriteLock(
  lockPath: string,
  opts: { staleMs?: number; waitMs?: number } = {},
): Promise<() => Promise<void>> {
  const staleMs = opts.staleMs ?? WRITE_LOCK_STALE_MS;
  const deadline = Date.now() + (opts.waitMs ?? WRITE_LOCK_WAIT_MS);

  for (let attempt = 0; ; attempt++) {
    try {
      await fs.mkdir(lockPath);
      const ino = await inodeOf(lockPath);
      return () => release(lockPath, ino);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // EPERM and EACCES are what Windows reports while a directory is being
      // removed or renamed by another process, so they mean "busy" here too.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw err;
    }

    const outcome = await breakIfStale(lockPath, staleMs);
    if (Date.now() >= deadline) throw new WriteLockTimeoutError(lockPath);
    if (outcome === "broken") continue;
    // Jittered so that waiters do not retry in lockstep.
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * Math.min(50, 5 * (attempt + 1))));
  }
}

async function inodeOf(target: string): Promise<bigint | undefined> {
  try {
    return (await fs.stat(target, { bigint: true })).ino;
  } catch {
    return undefined;
  }
}

/**
 * Removes the lock only if it is still the one this holder made: a lock that
 * was broken as stale and retaken by someone else is theirs now.
 */
async function release(lockPath: string, ino: bigint | undefined): Promise<void> {
  try {
    if (ino !== undefined && ino !== 0n && (await inodeOf(lockPath)) !== ino) return;
    await fs.rmdir(lockPath);
  } catch {
    // Already gone, or held by a scanner for a moment. A lock left behind is
    // broken as stale by the next writer, so there is nothing to do here.
  }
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
