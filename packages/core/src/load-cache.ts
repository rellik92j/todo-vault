import type { BigIntStats } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";

import { hasErrorCode } from "./util.js";

/**
 * Reading a folder of markdown files again without reading the ones that have
 * not changed (TV-105). `Vault.load()` is the only user. Nothing here is
 * written to disk, and a write never relies on it: what a write starts from is
 * read from the files under the write lock.
 */

/**
 * A file whose mtime or ctime is less than this old is read every time.
 *
 * Two writes inside one tick of the file system's clock leave the same stat.
 * On NTFS, rewriting a file at the same size straight after a stat left the
 * inode, size, mtime and ctime all identical in 1,583 of 2,000 tries. So a
 * matching stat only proves a file unchanged once its times are old enough that
 * a later write must have moved them. The tick was about 2 ms there, and is 2 s
 * on FAT, which this has to outlast. Git has the same rule for its index, where
 * such an entry is called racily clean.
 */
export const RECENT_MS = 3_000;

/** How many files are read or checked at once. */
const PARALLEL = 32;

/** What a file parsed to, and the stat it had just before it was read. */
export interface Kept<T> {
  stamp: string;
  parsed: T;
}

export type FolderFile<T> = { name: string; parsed: T } | { name: string; error: unknown };

export interface FolderRead<T> {
  /** Every `.md` file, in the order the folder lists them, whatever order they were read in. */
  files: FolderFile<T>[];
  /** What the next read may reuse, by filename. Empty when nothing was asked to be kept. */
  kept: Map<string, Kept<T>>;
  /** Why the folder could not be listed. Not set for a folder that does not exist, which has no files. */
  unlisted?: unknown;
}

/**
 * A text that changes whenever the file does, or `undefined` for a file whose
 * stat cannot promise that, which then has to be read.
 *
 * Every doubt ends in reading. A file system that gives no inode or no ctime
 * is not trusted; Windows counts from 1601, so a ctime it does not have may
 * come out as a time before 1970 rather than as 0. Nor is a file dated in the
 * future, whether by a wrong clock, a sync client or a hand: `nowMs` minus its
 * time is negative, so it counts as recent until the clock passes it.
 *
 * ctime is what catches a tool that puts the mtime back after changing a file,
 * and the inode what catches a file replaced by a rename, as every write by the
 * vault is.
 */
export function stampOf(stat: BigIntStats, nowMs: number): string | undefined {
  if (stat.ino === 0n || stat.ctimeNs <= 0n) return undefined;
  const settledBefore = BigInt(nowMs - RECENT_MS) * 1_000_000n;
  if (stat.mtimeNs > settledBefore || stat.ctimeNs > settledBefore) return undefined;
  return `${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
}

/**
 * Read and parse every `.md` file in `dir`.
 *
 * With `reuse`, a file whose stat still matches what is kept for it is not
 * read, and `kept` in the result says what the next call may reuse. Pass an
 * empty map to read everything and start keeping. Without it every file is
 * read and none is even stat'ed.
 *
 * The stat is taken before the read. A file written between the two is then
 * kept with the older stat, which will not match next time, so it is read
 * again. The other way round, the old text would be kept as the new file's.
 *
 * Only a file that was read and parsed is kept. One that fails is tried again,
 * and reported again, on every call.
 */
export async function readFolder<T>(
  dir: string,
  parse: (raw: string) => T,
  reuse?: ReadonlyMap<string, Kept<T>>,
): Promise<FolderRead<T>> {
  const kept = new Map<string, Kept<T>>();
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((name) => name.endsWith(".md"));
  } catch (err) {
    return { files: [], kept, ...(hasErrorCode(err, "ENOENT") ? {} : { unlisted: err }) };
  }

  const files = new Array<FolderFile<T>>(names.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const at = next++;
      const name = names[at];
      const file = path.join(dir, name);
      try {
        let stamp: string | undefined;
        if (reuse) {
          const now = Date.now();
          // A stat that fails leaves the read below to say what is wrong.
          const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
          stamp = stat && stampOf(stat, now);
          const before = reuse.get(name);
          if (stamp !== undefined && before?.stamp === stamp) {
            kept.set(name, before);
            files[at] = { name, parsed: before.parsed };
            continue;
          }
        }
        const parsed = parse(await fs.readFile(file, "utf8"));
        if (stamp !== undefined) kept.set(name, { stamp, parsed });
        files[at] = { name, parsed };
      } catch (error) {
        files[at] = { name, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, names.length) }, worker));
  return { files, kept };
}

/**
 * Whether the files in `dir` can be told unchanged by their stat at all.
 *
 * Not on a Windows network path. The client answers a stat there from its own
 * cache for some seconds, so another machine's change could look like none.
 * `realpath` also turns a mapped drive letter into its `\\server\share` path.
 * Asked of `items/` and `projects/` rather than of the vault, since either may
 * itself be a link to somewhere else, and asked on every load, since either may
 * be missing now and there later. A folder that cannot be resolved is not
 * trusted for that load.
 *
 * A network mount on macOS or Linux is not recognised. `load({ full: true })`
 * reads everything there, as everywhere.
 */
export async function statsAreTrusted(dir: string): Promise<boolean> {
  try {
    return !isNetworkPath(await fs.realpath(dir));
  } catch {
    return false;
  }
}

/** `\\server\share`, or `\\?\UNC\server\share`. `\\?\C:\...` is a local path written long. */
export function isNetworkPath(real: string): boolean {
  if (/^\\\\[?.]\\/.test(real)) return /^\\\\[?.]\\UNC\\/i.test(real);
  return real.startsWith("\\\\");
}
