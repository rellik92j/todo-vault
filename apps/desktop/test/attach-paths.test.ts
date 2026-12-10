import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "todo-vault";

import { VaultService } from "../src/main/vault-service.js";

/** A service over a fresh vault with one item, and the dir to clean up. */
async function service(): Promise<{ svc: VaultService; key: string; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme" });
  const key = (await vault.createItem({ project: "ACME", summary: "Takes drops" })).key;
  const svc = new VaultService();
  await svc.open(dir);
  return { svc, key, dir };
}

async function finish(svc: VaultService, dir: string): Promise<void> {
  await svc.stopWatching();
  await fs.rm(dir, { recursive: true, force: true });
}

test("attachPaths writes nothing for blank and whitespace-only paths, and reports them", async () => {
  const { svc, key, dir } = await service();
  try {
    const result = await svc.attachPaths(key, ["", "   "], true, true);
    assert.equal(result.skippedNoPath, 2);
    assert.deepEqual(result.linkedInstead, []);
    assert.deepEqual(result.item.links, []);
    assert.deepEqual(result.item.attachments, []);
  } finally {
    await finish(svc, dir);
  }
});

test("attachPaths attaches the real path in a mixed drop and reports the blank one", async () => {
  const { svc, key, dir } = await service();
  try {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-folder-"));
    try {
      const result = await svc.attachPaths(key, ["", folder], true, true);
      assert.equal(result.skippedNoPath, 1);
      assert.equal(result.item.links.length, 1);
      assert.equal(result.item.links[0]?.type, "folder");
      assert.equal(path.resolve(result.item.links[0]?.target ?? ""), path.resolve(folder));
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  } finally {
    await finish(svc, dir);
  }
});
