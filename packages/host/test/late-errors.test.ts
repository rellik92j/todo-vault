import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

/**
 * An error chokidar meets after its watcher has closed (TV-140).
 *
 * chokidar keeps the `stat` it adds files with from the moment it is imported,
 * so the stand-in goes in first and the service is imported after it. That is
 * also why this is not in close.test.ts. The `stat` of one file waits for
 * `fail()` and then fails with EPERM; every other one is real. The file is not
 * markdown, so only chokidar ever looks at it.
 */
const LATE = "late.txt";
const realStat = fs.stat;
let held: { fail(): void } | undefined;
fs.stat = (async (...args: Parameters<typeof realStat>) => {
  const target = String(args[0]);
  if (path.basename(target) !== LATE) return realStat(...args);
  await new Promise<void>((resolve) => {
    held = { fail: resolve };
  });
  throw Object.assign(new Error(`EPERM: operation not permitted, stat '${target}'`), { code: "EPERM" });
}) as typeof realStat;
syncBuiltinESMExports();

const { finish, fixture, sleep, until, watcherSettles } = await import("./helpers.js");

const codes = (errs: unknown[]): unknown[] => errs.map((err) => (err as NodeJS.ErrnoException).code);

for (const how of ["close", "stopWatching", undefined] as const) {
  const name = how
    ? `a permission error that arrives after ${how}() is dropped, not left unhandled`
    : "a permission error that arrives while watching is logged";
  test(name, async () => {
    held = undefined;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => void unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const logged: unknown[] = [];
      const f = await fixture({ log: (_message, err) => logged.push(err) });
      try {
        await watcherSettles();
        await fs.writeFile(path.join(f.dir, "items", LATE), "");
        await until(() => held !== undefined, "chokidar to stat the new file");

        if (how) await f.svc[how]();
        held!.fail();
        await sleep(200);

        assert.deepEqual(codes(unhandled), [], "the error became an unhandled rejection");
        assert.deepEqual(codes(logged), how ? [] : ["EPERM"]);
      } finally {
        await finish(f);
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
}
