// TV-81: two ways a momentary Windows permission error in the write lock's fs
// calls turned into a failure. Neither reproduces on demand, since they need
// an antivirus scanner or the indexer to hold the lock directory at the wrong
// moment, so the errors are injected into the fs calls instead. write-lock.ts
// looks each call up on the shared `fs.promises` object as it makes it, so
// replacing a method there reaches it.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { acquireWriteLock, WRITE_LOCK_DIR } from "../src/write-lock.js";

function errnoError(code: string, syscall: string, target: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: operation not permitted, ${syscall} '${target}'`);
  err.code = code;
  err.syscall = syscall;
  err.path = target;
  return err;
}

async function lockPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-fault-test-"));
  return path.join(dir, WRITE_LOCK_DIR);
}

test("a waiter that sees a permission error now and then, over a long wait, keeps waiting", async (t) => {
  const lock = await lockPath();
  const realMkdir = fs.mkdir.bind(fs);
  let calls = 0;
  // Ten rounds of a permission error followed by the lock being held, as a
  // waiter on Windows sees when holders keep releasing and retaking it, and
  // then the lock comes free. Never more than one permission error in a row,
  // so each one is the transient kind the retries are for.
  const mkdir = mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    calls += 1;
    if (calls <= 20) {
      throw errnoError(calls % 2 === 1 ? "EPERM" : "EEXIST", "mkdir", lock);
    }
    return realMkdir(...args);
  });
  t.after(() => mkdir.mock.restore());

  const release = await acquireWriteLock(lock, { waitMs: 10_000 });
  assert.equal(calls, 21, "acquired on the first attempt after the injected errors");
  await fs.access(lock);
  await release();
  await assert.rejects(fs.access(lock));
});

test("a permission error that persists is still thrown, not waited on until the timeout", async (t) => {
  const lock = await lockPath();
  const mkdir = mock.method(fs, "mkdir", async () => {
    throw errnoError("EACCES", "mkdir", lock);
  });
  t.after(() => mkdir.mock.restore());

  const started = Date.now();
  await assert.rejects(acquireWriteLock(lock), (err: unknown) => (err as NodeJS.ErrnoException).code === "EACCES");
  assert.equal(mkdir.mock.callCount(), 4, "the first attempt and three retries");
  assert.ok(Date.now() - started < 2000, "thrown, not retried until the 30 s timeout");
});

test("a permission error while release checks the lock is retried, not read as the lock being gone", async (t) => {
  const lock = await lockPath();
  const release = await acquireWriteLock(lock);

  const realStat = fs.stat.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let failed = 0;
  const stat = mock.method(fs, "stat", async (...args: unknown[]) => {
    if (failed < 2) {
      failed += 1;
      throw errnoError("EPERM", "stat", lock);
    }
    return realStat(...args);
  });
  t.after(() => stat.mock.restore());

  await release();
  stat.mock.restore();
  assert.equal(failed, 2);
  await assert.rejects(fs.access(lock), "removed, rather than left to stall every writer until stale");
});
