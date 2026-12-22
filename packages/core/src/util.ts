import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export { randomUUID };

/**
 * Calendar arithmetic lives in recurrence.ts, which imports nothing, so the
 * desktop renderer can share it. Re-exported here because this is where every
 * existing caller looks for it.
 */
export {
  addDays,
  cadencePeriod,
  endOfMonth,
  endOfQuarter,
  isSettledForWindow,
  isTickedFor,
  startOfMonth,
  startOfQuarter,
  startOfWeek,
  todayIso,
} from "./recurrence.js";

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Vault-relative paths are stored POSIX-style regardless of the OS that wrote
 * them, so a vault written on Windows still reads correctly on macOS and still
 * looks right to the external tools this design is built around.
 */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Turn a stored vault-relative path back into a native one. */
export function fromPosixPath(p: string): string {
  return p.split("/").join(path.sep);
}

/**
 * Manual ordering uses sparse integers rather than fractional string keys.
 * A drag rewrites exactly one file, gaps only close after repeated insertions in
 * the same spot, and when one does close `Vault.moveItem` renumbers the project
 * — a few hundred instant writes. The string-key schemes exist for issue
 * trackers with millions of rows; the integers stay hand-editable.
 */
export const RANK_GAP = 1000;

/**
 * Midpoint between two ranks, or undefined when no integer is left between them
 * and the caller needs to renumber first.
 *
 * Named for rank space, not list order: the item *above* in a list has the
 * *lower* rank. Mixing those up is the classic reordering bug.
 */
export function rankBetween(lower?: number, upper?: number): number | undefined {
  if (lower === undefined && upper === undefined) return RANK_GAP;
  if (lower === undefined) return upper! > 0 ? Math.floor(upper! / 2) : undefined;
  if (upper === undefined) return lower + RANK_GAP;
  if (upper - lower < 2) return undefined;
  return lower + Math.floor((upper - lower) / 2);
}

/**
 * Stable content hash used to spot local edits made after a Jira push.
 * Only fields that would be pushed are included — changing a local-only field
 * like `cadence` should not mark an item as drifted.
 */
export function contentHash(input: Record<string, unknown>): string {
  const canonical = JSON.stringify(input, Object.keys(input).sort());
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * True for the three codes a transient, Windows-style file lock produces:
 * `EPERM`, `EACCES`, `EBUSY`. `EPERM` is the awkward one — a scanner or search
 * indexer holding the target open reports the exact same code as a genuine
 * permissions failure, and nothing in the error tells them apart. This
 * predicate does not try; instead the retry it guards is kept short and always
 * rethrows on its last attempt, so a real permissions problem still comes back
 * as a failure, just a few milliseconds later rather than instantly.
 */
export function isTransientRenameError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Exported for the fault-injection tests, which count attempts against it. */
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 40, 100, 200, 400];

/**
 * Six attempts, the last one about 750 ms after the first. The holder is not
 * only a scanner or the indexer. Any other process reading the target, such
 * as another MCP server's `load()` or the desktop watcher reading a changed
 * item, holds it open without taking the write lock, and on Windows a rename
 * onto an open file fails with `EPERM`. A reader's hold is normally a
 * millisecond or two, but on a loaded machine a reader can be descheduled with
 * the file open for far longer. The first budget, ~50 ms over three attempts,
 * ran out that way (TV-86).
 *
 * The budget is still capped well under a second, not left to grow: `EPERM`
 * also covers a genuine permissions failure (see `isTransientRenameError`), and
 * a real one should still surface quickly instead of reading as a hang while
 * it is retried away.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  await retryTransient(() => fs.rename(from, to));
}

/** Run `op`, retrying a transient file lock on the budget described above. */
export async function retryTransient(op: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await op();
      return;
    } catch (err) {
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !isTransientRenameError(err)) throw err;
      await delay(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * Write via a temp file in the same directory, then rename. Rename is atomic on
 * POSIX, so an external Claude reading the vault mid-write sees either the old
 * file or the new one, never a half-written one.
 *
 * The rename alone is wrapped in a short retry: on Windows an antivirus
 * scanner or search indexer can briefly hold the target file open, which fails
 * `fs.rename` with a transient error, and the desktop app's file watcher now
 * keeps a handle open on these files almost continuously, which makes that
 * window real rather than theoretical. `fs.writeFile` above is left alone —
 * it has no equivalent failure mode, and retrying it too could write the temp
 * file's contents twice for no benefit.
 */
export async function writeFileAtomic(filePath: string, contents: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = tempPathFor(filePath);
  try {
    await fs.writeFile(tmp, contents, "utf8");
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * A temp name beside `filePath` that no other write will pick.
 *
 * It was `pid` plus `Date.now()`, which is unique across processes but not
 * within one. Two writes to the same file in the same millisecond, such as two
 * `createItem` calls racing to update `.counters.json`, shared a temp file, and
 * the second rename failed with ENOENT because the first had already moved it.
 * The `.tmp-` marker is kept, since the desktop watcher ignores on it.
 */
function tempPathFor(filePath: string): string {
  return `${filePath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

/**
 * Create a file that must not already exist, atomically. Rejects with the
 * `EEXIST` code if something is already there, and then leaves it untouched.
 *
 * `writeFileAtomic` cannot do this, because a rename replaces its target. That
 * is how two processes handed the same key both "succeeded": the second rename
 * silently replaced the first item. A hard link from a temp file keeps both
 * properties at once. Readers see the whole file or no file, and `link` refuses
 * an existing target in a single system call, so the check and the create
 * cannot be split by another process.
 *
 * Some filesystems (FAT, exFAT, certain network shares) have no hard links.
 * There it falls back to an exclusive `wx` write, which gives up only
 * whole-or-nothing visibility to readers, and only for the milliseconds the
 * write takes.
 */
export async function createFileExclusive(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = tempPathFor(filePath);
  try {
    await fs.writeFile(tmp, contents, "utf8");
    try {
      await fs.link(tmp, filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || !NO_HARD_LINKS.has(code ?? "")) throw err;
      await fs.writeFile(filePath, contents, { encoding: "utf8", flag: "wx" });
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

/** What `link` fails with where the filesystem has no hard links to make. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL"]);

/** Whether `err` is a filesystem error with this code. */
export function hasErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === code;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Turns a zod error into something a human or an agent can act on. */
export function formatZodError(err: unknown): string {
  if (typeof err === "object" && err !== null && "issues" in err) {
    const issues = (err as { issues: Array<{ path: (string | number)[]; message: string }> })
      .issues;
    return issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}
