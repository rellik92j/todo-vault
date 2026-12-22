import { promises as fs } from "node:fs";
import path from "node:path";

import { hasErrorCode, renameWithRetry, retryTransient, writeFileAtomic } from "./util.js";

interface Step {
  /** The path that stays wrong if this step cannot be undone. */
  path: string;
  /** What to tell the user in that case, after the path. */
  failure: string;
  /** Leave this step alone if any of these paths could not be put back. */
  keepIfLeft: readonly string[];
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
 * fails does not stop the rest, so as much as possible is put back. What is
 * left is returned for the caller to name. The one thing that is not undone on
 * purpose is a new file whose old copy could not be put back (`keepIfLeft`),
 * since that would delete the only copy.
 */
export class UndoLog {
  private readonly steps: Step[] = [];

  constructor(private readonly root: string) {}

  /** `filePath` did not exist and now does. */
  created(filePath: string, keepIfLeft: readonly string[] = []): void {
    this.steps.push({
      path: filePath,
      failure: "could not be removed",
      keepIfLeft,
      undo: () => retryTransient(() => fs.rm(filePath, { force: true })),
    });
  }

  /**
   * Run `change`, which replaces or removes `filePath`, keeping the bytes it
   * had. A file that cannot be read is an error before anything is changed,
   * since it could not be put back.
   */
  async change(filePath: string, change: () => Promise<void>): Promise<void> {
    let before: Buffer | undefined;
    try {
      before = await fs.readFile(filePath);
    } catch (err) {
      if (!hasErrorCode(err, "ENOENT")) throw err;
    }
    await change();
    if (before === undefined) {
      this.created(filePath);
      return;
    }
    const bytes = before;
    this.steps.push({
      path: filePath,
      failure: "could not be put back",
      keepIfLeft: [],
      undo: () => writeFileAtomic(filePath, bytes),
    });
  }

  /** `from` was renamed to `to`. */
  moved(from: string, to: string): void {
    this.steps.push({
      path: to,
      failure: `could not be moved back to ${this.relative(from)}`,
      keepIfLeft: [],
      undo: () => renameWithRetry(to, from),
    });
  }

  /** Undo everything, newest first. Returns a line for each path left changed, or none. */
  async unwind(): Promise<string[]> {
    const left = new Set<string>();
    const report: string[] = [];
    for (const step of this.steps.splice(0).reverse()) {
      const because = step.keepIfLeft.find((p) => left.has(p));
      if (because) {
        left.add(step.path);
        report.push(`${this.relative(step.path)} was kept because of ${this.relative(because)}`);
        continue;
      }
      try {
        await step.undo();
      } catch (err) {
        left.add(step.path);
        const why = (err as NodeJS.ErrnoException).code ?? String(err);
        report.push(`${this.relative(step.path)} ${step.failure} (${why})`);
      }
    }
    return report;
  }

  private relative(p: string): string {
    return path.relative(this.root, p).split(path.sep).join("/");
  }
}
