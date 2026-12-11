import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Vault } from "todo-vault";

import { finish, fixture } from "./helpers.js";

/**
 * VaultService.addComment signs with the caller's name (TV-75). An embedder
 * passes its agent name; the desktop app passes nothing and keeps core's "me".
 */

/** Every file outside .git with its bytes, to prove a refused call wrote nothing. */
async function files(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.set(path.relative(root, full), await fs.readFile(full, "base64"));
    }
  };
  await walk(root);
  return out;
}

test("addComment stores the author it is given, as read back from disk", async () => {
  const f = await fixture();
  try {
    const item = await f.svc.addComment(f.key, "Picked this up", "core-worker@x");
    assert.equal(item.comments.at(-1)?.author, "core-worker@x");

    const fresh = await Vault.open(f.dir);
    const comment = fresh.getItem(f.key).comments.at(-1);
    assert.equal(comment?.author, "core-worker@x");
    assert.equal(comment?.body, "Picked this up");
  } finally {
    await finish(f);
  }
});

test("addComment trims the author before storing it", async () => {
  const f = await fixture();
  try {
    await f.svc.addComment(f.key, "Trimmed", "  orchestrator \n");
    const fresh = await Vault.open(f.dir);
    assert.equal(fresh.getItem(f.key).comments.at(-1)?.author, "orchestrator");
  } finally {
    await finish(f);
  }
});

test("addComment with no author signs \"me\", as it did before", async () => {
  const f = await fixture();
  try {
    await f.svc.addComment(f.key, "From the app");
    const fresh = await Vault.open(f.dir);
    assert.equal(fresh.getItem(f.key).comments.at(-1)?.author, "me");
  } finally {
    await finish(f);
  }
});

test("addComment refuses a blank, whitespace-only or over-120-character author, and writes nothing", async () => {
  const f = await fixture();
  try {
    const before = await files(f.dir);
    let changed = 0;
    f.svc.onChanged(() => (changed += 1));

    await assert.rejects(f.svc.addComment(f.key, "Body", ""), /cannot be blank/);
    await assert.rejects(f.svc.addComment(f.key, "Body", " \t\n "), /cannot be blank/);
    await assert.rejects(f.svc.addComment(f.key, "Body", "a".repeat(121)), /at most 120 characters/);

    assert.deepEqual(await files(f.dir), before);
    assert.equal(changed, 0);
    const fresh = await Vault.open(f.dir);
    assert.equal(fresh.getItem(f.key).comments.length, 0);

    // 120 characters is the limit, not past it.
    const longest = "b".repeat(120);
    await f.svc.addComment(f.key, "At the limit", longest);
    assert.equal((await Vault.open(f.dir)).getItem(f.key).comments.at(-1)?.author, longest);
  } finally {
    await finish(f);
  }
});
