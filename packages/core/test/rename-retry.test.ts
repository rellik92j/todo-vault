// TV-86: a child CLI in "separate processes writing one item at once all land"
// failed with EPERM renaming its temp file onto the item, once the machine was
// loaded enough that a reader in another process held the item open past the
// rename's retries. The retry budget was raised. A real EPERM cannot be staged
// on demand, so it is injected into `fs.rename`, which util.ts looks up on the
// shared `fs.promises` object at each call.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { RENAME_RETRY_DELAYS_MS, writeFileAtomic } from "../src/util.js";

function eperm(target: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`EPERM: operation not permitted, rename '${target}'`);
  err.code = "EPERM";
  err.syscall = "rename";
  err.path = target;
  return err;
}

async function target(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rename-retry-test-"));
  const file = path.join(dir, "SA-1.md");
  await fs.writeFile(file, "before", "utf8");
  return file;
}

async function tempFilesBeside(file: string): Promise<string[]> {
  return (await fs.readdir(path.dirname(file))).filter((f) => f.includes(".tmp-"));
}

test("an EPERM that outlasts the old three-attempt budget is ridden out", async (t) => {
  const file = await target();
  const realRename = fs.rename.bind(fs);
  // The old budget was three attempts, 10 ms then 40 ms apart. Fail one more
  // time than that, as a reader held open for ~100 ms on a loaded machine does.
  const failures = 4;
  let calls = 0;
  const rename = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    calls += 1;
    if (calls <= failures) throw eperm(String(args[1]));
    return realRename(...args);
  });
  t.after(() => rename.mock.restore());

  await writeFileAtomic(file, "after");
  assert.equal(rename.mock.callCount(), failures + 1, "landed on the first attempt after the injected errors");
  assert.equal(await fs.readFile(file, "utf8"), "after");
  assert.deepEqual(await tempFilesBeside(file), []);
});

test("an EPERM that never clears is still thrown in under a second, and the temp file is removed", async (t) => {
  const file = await target();
  const rename = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    throw eperm(String(args[1]));
  });
  t.after(() => rename.mock.restore());

  const started = Date.now();
  await assert.rejects(writeFileAtomic(file, "after"), (err: unknown) => (err as NodeJS.ErrnoException).code === "EPERM");
  const took = Date.now() - started;
  assert.equal(rename.mock.callCount(), RENAME_RETRY_DELAYS_MS.length + 1, "the first attempt and one per delay");
  // The delays sum to 750 ms. Two seconds leaves room for a loaded machine
  // while still telling a bounded retry from one that waits indefinitely.
  assert.ok(took < 2000, `gave up after ${took} ms`);
  assert.equal(await fs.readFile(file, "utf8"), "before", "the target is untouched");
  assert.deepEqual(await tempFilesBeside(file), []);
});

test("an error that is not transient is thrown at once, without a retry", async (t) => {
  const file = await target();
  const rename = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, rename '${String(args[0])}'`);
    err.code = "ENOENT";
    throw err;
  });
  t.after(() => rename.mock.restore());

  await assert.rejects(writeFileAtomic(file, "after"), (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT");
  assert.equal(rename.mock.callCount(), 1);
});
