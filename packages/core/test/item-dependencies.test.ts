/**
 * TV-78: `itemDependencies`, the `dependencies` and `dependents` of
 * vault_get_item's reply, which VaultService.getDependencies shares.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { itemDependencies } from "../src/item-dependencies.js";
import { Vault, VaultError } from "../src/vault.js";

async function tmpVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-item-deps-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

test("dependencies resolve in list order, a missing key says so, and dependents come in work order", async () => {
  const vault = await tmpVault();
  const met = await vault.createItem({ project: "ACME", summary: "Met", status: "done" });
  const open = await vault.createItem({ project: "ACME", summary: "Still open" });
  const item = await vault.createItem({ project: "ACME", summary: "Waits", dependsOn: [open.key, met.key] });
  // An older build's re-key leaves a key naming nothing, as in ready.test.ts.
  const file = vault.itemPath(item.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^dependsOn:$/m, "dependsOn:\n  - ACME-99"), "utf8");
  const low = await vault.createItem({ project: "ACME", summary: "Low", priority: "low", dependsOn: [item.key] });
  const high = await vault.createItem({ project: "ACME", summary: "High", priority: "high", dependsOn: [item.key] });
  await vault.load();

  assert.deepEqual(itemDependencies(vault, item.key), {
    dependencies: [
      { key: "ACME-99", missing: true },
      { key: open.key, status: "todo", summary: "Still open" },
      { key: met.key, status: "done", summary: "Met" },
    ],
    dependents: [high.key, low.key],
  });
});

test("an item with neither has two empty lists", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Alone" });
  assert.deepEqual(itemDependencies(vault, item.key), { dependencies: [], dependents: [] });
});

test("an unknown key throws VaultError, as vault_get_item does", async () => {
  const vault = await tmpVault();
  assert.throws(() => itemDependencies(vault, "ACME-404"), VaultError);
});
