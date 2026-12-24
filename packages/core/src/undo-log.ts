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
   * Said after "X could not be put back (EPERM)" or the like. A function is
   * given the paths already left, for advice that depends on them.
   */
  stuck?: string | ((left: ReadonlySet<string>) => string);
  /** If this change cannot be undone, undo none of the ones before it either. */
  stop?: boolean;
}

interface Step extends Leftover {
  /** The path that stays changed if this step is not undone. */
  path: string;
  failure: string;
  undo: () => Promise<void>;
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
 */
export class UndoLog {
  private readonly steps: Step[] = [];

  constructor(private readonly root: string) {}

  /** `filePath` did not exist and now does. */
  created(filePath: string, leftover: Leftover = {}): void {
    this.steps.push({
      ...leftover,
      path: filePath,
      failure: "could not be removed",
      undo: () => retryTransient(() => fs.rm(filePath, { force: true })),
    });
  }

  /**
   * Run `change`, which replaces or removes `filePath`, keeping the bytes it
   * had. A file that cannot be read is an error before anything is changed,
   * since it could not be put back. `check` is given those bytes, and throws to
   * stop the change if they are not what the caller started from.
   */
  async change(
    filePath: string,
    change: () => Promise<void>,
    { check, ...leftover }: Leftover & { check?: (before: Buffer) => void } = {},
  ): Promise<void> {
    let before: Buffer | undefined;
    try {
      before = await fs.readFile(filePath);
    } catch (err) {
      if (!hasErrorCode(err, "ENOENT")) throw err;
    }
    if (before) check?.(before);
    await change();
    if (before === undefined) {
      this.created(filePath);
      return;
    }
    const bytes = before;
    this.steps.push({
      ...leftover,
      path: filePath,
      failure: "could not be put back",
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
    const report: string[] = [];
    for (const step of this.steps.splice(0).reverse()) {
      if (step.keepIfLeft?.some((p) => left.has(p))) {
        left.add(step.path);
        report.push(`${this.relative(step.path)} was kept${step.kept ? `, ${step.kept}` : ""}`);
        continue;
      }
      try {
        await step.undo();
      } catch (err) {
        left.add(step.path);
        const why = (err as NodeJS.ErrnoException).code ?? String(err);
        const stuck = typeof step.stuck === "function" ? step.stuck(left) : step.stuck;
        report.push(`${this.relative(step.path)} ${step.failure} (${why})${stuck ? `, ${stuck}` : ""}`);
        if (step.stop) break;
      }
    }
    return report;
  }

  private relative(p: string): string {
    return path.relative(this.root, p).split(path.sep).join("/");
  }
}
