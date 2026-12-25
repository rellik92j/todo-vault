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

import { acquireWriteLock, WRITE_LOCK_DIR, WriteLockTimeoutError } from "../src/write-lock.js";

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

// TV-142: a removal that Windows is slow to finish. mkdir gets EPERM for as long
// as the old lock is marked for deletion, which on a loaded machine outlasted
// the three quick retries, and a write failed with nothing wrong.

test("a permission error that lasts seconds is waited out when the lock was seen first", async (t) => {
  const lock = await lockPath();
  const realMkdir = fs.mkdir.bind(fs);
  let refuseUntil = 0;
  let refused = 0;
  let removals = 0;
  // Another holder's lock, its removal, that holder's next lock, and its
  // removal. Each removal takes 1.5 s, with nothing left for stat to find.
  const mkdir = mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    if (Date.now() < refuseUntil) {
      refused += 1;
      throw errnoError("EPERM", "mkdir", lock);
    }
    if (removals < 2) {
      removals += 1;
      refuseUntil = Date.now() + 1500;
      throw errnoError("EEXIST", "mkdir", lock);
    }
    return realMkdir(...args);
  });
  t.after(() => mkdir.mock.restore());

  const release = await acquireWriteLock(lock);
  assert.ok(refused > 8, `more than the quick retries, twice over: ${refused}`);
  await fs.access(lock);
  await release();
  await assert.rejects(fs.access(lock));
});

test("a waiter that arrives while the lock is being removed waits that out too", async (t) => {
  const lock = await lockPath();
  await fs.mkdir(lock); // as Windows shows it: still there to stat
  const realMkdir = fs.mkdir.bind(fs);
  const until = Date.now() + 1500;
  let removed = false;
  const mkdir = mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    if (Date.now() < until) throw errnoError("EPERM", "mkdir", lock);
    if (!removed) {
      removed = true;
      await fs.rmdir(lock);
    }
    return realMkdir(...args);
  });
  t.after(() => mkdir.mock.restore());

  const release = await acquireWriteLock(lock);
  await fs.access(lock);
  await release();
  await assert.rejects(fs.access(lock));
});

test("a folder that stops being writable during a wait is refused in seconds, naming the folder", async (t) => {
  const lock = await lockPath();
  let calls = 0;
  const mkdir = mock.method(fs, "mkdir", async () => {
    throw errnoError(calls++ === 0 ? "EEXIST" : "EPERM", "mkdir", lock);
  });
  t.after(() => mkdir.mock.restore());

  const started = Date.now();
  await assert.rejects(acquireWriteLock(lock), (err: unknown) => {
    assert.equal((err as NodeJS.ErrnoException).code, "EPERM");
    assert.ok((err as Error).message.includes(`the vault folder ${path.dirname(lock)} cannot be written to`));
    return true;
  });
  const took = Date.now() - started;
  assert.ok(took >= 4900 && took < 15_000, `about 5 s, not the 30 s lock wait: ${took} ms`);
});

test("a wait shorter than the removal still ends when it said it would", async (t) => {
  const lock = await lockPath();
  let calls = 0;
  const mkdir = mock.method(fs, "mkdir", async () => {
    throw errnoError(calls++ === 0 ? "EEXIST" : "EPERM", "mkdir", lock);
  });
  t.after(() => mkdir.mock.restore());

  const started = Date.now();
  await assert.rejects(acquireWriteLock(lock, { waitMs: 500 }), WriteLockTimeoutError);
  assert.ok(Date.now() - started < 4000);
});

// In a folder that cannot be written to but has a lock in it, mkdir says only
// EEXIST. What is refused is breaking the lock, once it is stale.

async function staleLock(): Promise<string> {
  const lock = await lockPath();
  await fs.mkdir(lock);
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  return lock;
}

test("a stale lock that may not be broken is refused in seconds, naming the folder", async (t) => {
  const lock = await staleLock();
  const rename = mock.method(fs, "rename", async () => {
    throw errnoError("EPERM", "rename", lock);
  });
  t.after(() => rename.mock.restore());

  const started = Date.now();
  await assert.rejects(acquireWriteLock(lock), (err: unknown) => {
    assert.equal((err as NodeJS.ErrnoException).code, "EPERM", String(err));
    assert.ok((err as Error).message.includes(`the vault folder ${path.dirname(lock)} cannot be written to`));
    return true;
  });
  const took = Date.now() - started;
  assert.ok(took >= 4900 && took < 15_000, `about 5 s, not the 30 s lock wait: ${took} ms`);
  await fs.access(lock); // left as it was

  await assert.rejects(acquireWriteLock(lock, { waitMs: 300 }), WriteLockTimeoutError, "a shorter wait ends first");
});

test("a stale lock that may not be broken for a moment is broken once it may", async (t) => {
  const lock = await staleLock();
  const realRename = fs.rename.bind(fs);
  const until = Date.now() + 1500;
  let refused = 0;
  const rename = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (Date.now() < until) {
      refused += 1;
      throw errnoError("EPERM", "rename", lock);
    }
    return realRename(...args);
  });
  t.after(() => rename.mock.restore());

  const release = await acquireWriteLock(lock);
  assert.ok(refused > 3, `refused ${refused} times first`);
  await release();
  assert.deepEqual(await fs.readdir(path.dirname(lock)), [], "neither the lock nor the one set aside is left");
});

test("only refusals in a row to break a stale lock count, not ones with a live lock between", async (t) => {
  const lock = await staleLock();
  const realRename = fs.rename.bind(fs);
  const started = Date.now();
  let revived = false;
  // Refused for 6 s in all, but at 3 s the lock is briefly a live holder's.
  const rename = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    const elapsed = Date.now() - started;
    if (elapsed >= 6000) return realRename(...args);
    if (elapsed >= 3000 && !revived) {
      revived = true;
      const now = new Date();
      await fs.utimes(lock, now, now);
    }
    throw errnoError("EPERM", "rename", lock);
  });
  t.after(() => rename.mock.restore());

  const release = await acquireWriteLock(lock, { staleMs: 500 });
  assert.ok(revived);
  await release();
});

for (const code of ["EPERM", "EACCES", "EROFS"]) {
  test(`a folder that cannot be written to (${code}) is refused at once, naming the folder`, async (t) => {
    const lock = await lockPath();
    const mkdir = mock.method(fs, "mkdir", async () => {
      throw errnoError(code, "mkdir", lock);
    });
    t.after(() => mkdir.mock.restore());

    await assert.rejects(acquireWriteLock(lock), (err: unknown) => {
      assert.equal((err as NodeJS.ErrnoException).code, code);
      assert.ok((err as Error).message.includes(`(${code}). The vault folder ${path.dirname(lock)} cannot be written to`));
      return true;
    });
    assert.ok(mkdir.mock.callCount() <= 4);
  });
}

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

// TV-90: a heartbeat's touch was started and not awaited, so one could still be
// running in the vault folder after the write, and VaultService.close(), had
// resolved. Here the first touch is held open until the release has had time
// to finish without it.
test("release waits for a heartbeat touch still in flight", async (t) => {
  const lock = await lockPath();
  let touched!: () => void;
  const touchStarted = new Promise<void>((r) => (touched = r));
  let finishTouch!: () => void;
  const gate = new Promise<void>((r) => (finishTouch = r));
  let pending = 0;
  const utimes = mock.method(fs, "utimes", async () => {
    pending += 1;
    touched();
    await gate;
    pending -= 1;
  });
  t.after(() => utimes.mock.restore());

  const release = await acquireWriteLock(lock, { heartbeatMs: 10 });
  // The beat's timer is unref'd, so something else must keep the test alive.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  await touchStarted;
  let released = false;
  const releasing = release().then(() => (released = true));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(released, false, "the hold has not ended while a touch is pending");

  finishTouch();
  await releasing;
  assert.equal(pending, 0, "no touch is pending once the hold has ended");
  await assert.rejects(fs.access(lock), "the lock is removed");
});

// TV-85: the stat right after mkdir is how a holder learns its lock's inode,
// which release checks so as not to remove a lock that was broken as stale and
// retaken by someone else. The retake is done the way breakIfStale does it,
// renaming the old lock aside, and the aside copy is kept so that the new lock
// cannot be given the old one's inode number.

async function breakAndRetake(lock: string): Promise<() => Promise<void>> {
  await fs.rename(lock, `${lock}.stale-test`);
  return acquireWriteLock(lock);
}

function failStatAfterMkdir(t: test.TestContext, lock: string, failures: number) {
  const realStat = fs.stat.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let failed = 0;
  const stat = mock.method(fs, "stat", async (...args: unknown[]) => {
    if (failed < failures) {
      failed += 1;
      throw errnoError("EPERM", "stat", lock);
    }
    return realStat(...args);
  });
  t.after(() => stat.mock.restore());
  return { stat, failed: () => failed };
}

test("a permission error on the stat after mkdir is retried, so release still knows its own lock", async (t) => {
  const lock = await lockPath();
  const injected = failStatAfterMkdir(t, lock, 2);
  const first = await acquireWriteLock(lock);
  injected.stat.mock.restore();
  assert.equal(injected.failed(), 2);

  const second = await breakAndRetake(lock);
  await first();
  await fs.access(lock); // still there: it is the second holder's
  await second();
  await assert.rejects(fs.access(lock), "the second holder's own release removes it");
});

test("a holder that never learns its lock's inode does not remove a lock retaken by another", async (t) => {
  const lock = await lockPath();
  const injected = failStatAfterMkdir(t, lock, Number.POSITIVE_INFINITY);
  const first = await acquireWriteLock(lock);
  injected.stat.mock.restore();
  assert.equal(injected.failed(), 4, "the first stat and three retries");

  const second = await breakAndRetake(lock);
  await first();
  await fs.access(lock); // still there: it is the second holder's
  await second();
  await assert.rejects(fs.access(lock), "the second holder's own release removes it");
});

test("a holder that never learns its lock's inode leaves it to go stale", async (t) => {
  const lock = await lockPath();
  const injected = failStatAfterMkdir(t, lock, Number.POSITIVE_INFINITY);
  const first = await acquireWriteLock(lock);
  injected.stat.mock.restore();

  await first();
  await fs.access(lock); // left behind, not removed
  const next = await acquireWriteLock(lock, { staleMs: 0 });
  await next();
  await assert.rejects(fs.access(lock), "broken as stale by the next writer and released");
});
