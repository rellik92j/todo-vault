import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { VaultError } from "todo-vault";

import { finish, fixture } from "./helpers.js";

/** A history read that fails (TV-114). What counts as one is core's to say, and tested there. */

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await promisify(execFile)("git", args, { cwd })).stdout.trim();

test("getHistory rejects when the log cannot be read, and the service goes on and closes", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.svc.getHistory({})).noHistory, "not-a-repo");

    await git(f.dir, "init", "-q");
    await git(f.dir, "add", "-A");
    await git(f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "All of it");
    const ref = path.join(f.dir, ".git", await git(f.dir, "symbolic-ref", "HEAD"));
    const good = await fs.readFile(ref);

    await fs.writeFile(ref, "garbage\n");
    const failure = (err: unknown): boolean =>
      err instanceof VaultError && /^This vault's history could not be read: fatal: /.test(err.message);
    await assert.rejects(f.svc.getHistory({}), failure);
    await assert.rejects(f.svc.getHistory({ key: f.key }), failure);

    await fs.writeFile(ref, good);
    assert.equal((await f.svc.getHistory({ key: f.key })).entries.length, 1);
    assert.equal((await f.svc.snapshot()).items.length, 1);

    await fs.writeFile(ref, "garbage\n");
    const reading = assert.rejects(f.svc.getHistory({}), failure);
    await f.svc.close();
    await reading;
  } finally {
    await finish(f);
  }
});
