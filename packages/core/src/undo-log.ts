import { promises as fs } from "node:fs";
import path from "node:path";

import { hasErrorCode, renameWithRetry, retryTransient, writeFileAtomic } from "./util.js";

/** What to do, and tell the user, when a change cannot be undone. */
export interface Leftover {
  /** Do not undo this change if any of these paths could not be put back. */
  keepIfLeft?: readonly string[];
  /** Said after "X was kept", in that case. */
  kept?: string;
  /**
   * Said after "X could not be put back (EPERM)" or the like, and after "X was
   * edited meanwhile and left as it is". A function is given the paths already
   * left, and whether it is the second, for advice that depends on them.
   */
  stuck?: string | ((left: ReadonlySet<string>, edited: boolean) => string | undefined);
  /**
   * If this change cannot be undone, undo none of the ones before it either.
   * Not if the file was edited: there is one then, so the rest can go back.
   */
  stop?: boolean;
  /**
   * For a removed file that is there again: whether what it holds now can stand
   * in for what it held, so that what depends on it can be undone (TV-125).
   * Without this it counts as left.
   */
  standsIn?: (now: Buffer) => boolean;
}

interface Step extends Leftover {
  /** The path that stays changed if this step is not undone. */
  path: string;
  failure: string;
  /** What the change left there, or `undefined` for no file. Not set for a folder. */
  wrote?: { text: string | undefined };
  undo: () => Promise<void>;
  /** The bytes it held before. Not set for a file that is new, or for a folder. */
  before?: Buffer;
}

/**
 * The file changes one multi-file write has made so far, so that a failure
 * partway can take them back (TV-92).
 *
 * Each change is logged only once it has succeeded, and `unwind` takes them
 * back newest first. It lives in memory, so it covers an operation that fails,
 * not a process that is killed: that is left to the order the caller works in.
 *
 * Undoing can fail too, usually because another program holds a file open on
 * Windows. Each undo is retried as an ordinary write is, and one that still
 * fails does not stop the rest, so as much as possible is put back, with two
 * exceptions the caller asks for. A change can depend on others being undone
 * (`keepIfLeft`): removing a new file whose old copy could not be put back
 * would delete the only copy. And a change can be one the rest is no use
 * without (`stop`). What is left is returned for the caller to name.
 *
 * A file that no longer holds what the change left there was edited by someone
 * since, and is left alone too: undoing would lose that edit. One that was
 * removed and is there again counts as put back only if the caller says that
 * its new text will do (`standsIn`). An empty or broken file would not, and the
 * new file it was replaced by may then be the only copy.
 */
export class UndoLog {
  private readonly steps: Step[] = [];

  constructor(private readonly root: string) {}

  /** `filePath` did not exist and now holds `text`. */
  created(filePath: string, text: string, leftover: Leftover = {}): void {
    this.steps.push({
      ...leftover,
      path: filePath,
      failure: "could not be removed",
      wrote: { text },
      undo: () => retryTransient(() => fs.rm(filePath, { force: true })),
    });
  }

  /**
   * Run `change`, which replaces `filePath` and returns the new text, or
   * removes it and returns nothing, keeping the bytes it had. A file that cannot be read is an error before anything is changed,
   * since it could not be put back. `check` is given those bytes, and throws to
   * stop the change if they are not what the caller started from.
   */
  async change(
    filePath: string,
    change: () => Promise<string | void>,
    { check, ...leftover }: Leftover & { check?: (before: Buffer) => void } = {},
  ): Promise<void> {
    let before: Buffer | undefined;
    try {
      before = await fs.readFile(filePath);
    } catch (err) {
      if (!hasErrorCode(err, "ENOENT")) throw err;
    }
    if (before) check?.(before);
    const text = (await change()) ?? undefined;
    if (before === undefined) {
      if (text !== undefined) this.created(filePath, text, leftover);
      return;
    }
    const bytes = before;
    this.steps.push({
      ...leftover,
      path: filePath,
      failure: "could not be put back",
      wrote: { text },
      before: bytes,
      undo: () => writeFileAtomic(filePath, bytes),
    });
  }

  /** `from` was renamed to `to`. */
  moved(from: string, to: string, leftover: Leftover = {}): void {
    this.steps.push({
      ...leftover,
      path: to,
      failure: `could not be moved back to ${this.relative(from)}`,
      undo: () => renameWithRetry(to, from),
    });
  }

  /** Undo everything, newest first. Returns a line for each path left changed, or none. */
  async unwind(): Promise<string[]> {
    const left = new Set<string>();
    /** Removed files that someone saved again, with another text that will do. */
    const savedAgain = new Set<string>();
    const report: string[] = [];
    for (const step of this.steps.splice(0).reverse()) {
      if (step.keepIfLeft?.some((p) => left.has(p))) {
        left.add(step.path);
        report.push(`${this.relative(step.path)} was kept${step.kept ? `, ${step.kept}` : ""}`);
        continue;
      }
      const stuck = (edited: boolean) => {
        const said = typeof step.stuck === "function" ? step.stuck(left, edited) : step.stuck;
        return said ? `, ${said}` : "";
      };
      try {
        const edit = step.wrote && (await editSince(step.path, step.wrote.text));
        if (edit) {
          // Removed, and there again just as it was: nothing is left to undo.
          if (step.wrote?.text === undefined && step.before?.equals(edit)) continue;
          if (step.wrote?.text === undefined && step.standsIn?.(edit)) savedAgain.add(step.path);
          else left.add(step.path);
          report.push(`${this.relative(step.path)} was edited meanwhile and left as it is${stuck(true)}`);
          continue;
        }
        await step.undo();
        const old = step.keepIfLeft?.find((p) => savedAgain.has(p));
        if (old && step.wrote && !step.before) {
          report.push(`${this.relative(step.path)}, the new copy of what ${this.relative(old)} held before, was removed`);
        }
      } catch (err) {
        left.add(step.path);
        const why = (err as NodeJS.ErrnoException).code ?? String(err);
        report.push(`${this.relative(step.path)} ${step.failure} (${why})${stuck(false)}`);
        if (step.stop) break;
      }
    }
    return report;
  }

  private relative(p: string): string {
    return path.relative(this.root, p).split(path.sep).join("/");
  }
}

/** What `filePath` holds, if that is not `text`. A file that is gone holds no edit to lose. */
async function editSince(filePath: string, text: string | undefined): Promise<Buffer | undefined> {
  try {
    const now = await retryTransient(() => fs.readFile(filePath));
    return text !== undefined && now.equals(Buffer.from(text, "utf8")) ? undefined : now;
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) return undefined;
    throw err;
  }
}
