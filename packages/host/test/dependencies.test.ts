import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Vault, VaultError } from "todo-vault";

import { VaultService, type ItemDependencies } from "../src/index.js";

/**
 * VaultService.getDependencies (TV-78): the `dependencies` and `dependents`
 * of vault_get_item's reply, from the host service, so SessionsAI need not
 * call `read()` on the inner Vault for them. Both are built by core's
 * `itemDependencies`; the parity test below holds them to the same answer.
 */

/** Core's built MCP server: the one the embed ships and an agent's session runs. */
const SERVER = fileURLToPath(new URL("../../core/dist/mcp-server.js", import.meta.url));

async function connect(root: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "host-dependencies-test", version: "0" });
  await client.connect(transport);
  return client;
}

interface Fixture {
  root: string;
  svc: VaultService;
  keys: { met: string; open: string; waits: string; low: string; high: string };
}

/**
 * Met (done) and Open (todo); Waits depends on Open, Met and a key that
 * names nothing; Low and High depend on Waits, so its dependents have a
 * work order to keep.
 */
async function dependencyVault(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-deps-"));
  const v = await Vault.init(root);
  await v.createProject({ key: "ACME", name: "Acme" });
  const met = await v.createItem({ project: "ACME", summary: "Met", status: "done" });
  const open = await v.createItem({ project: "ACME", summary: "Still open" });
  const waits = await v.createItem({ project: "ACME", summary: "Waits", dependsOn: [open.key, met.key] });
  const low = await v.createItem({ project: "ACME", summary: "Low", priority: "low", dependsOn: [waits.key] });
  const high = await v.createItem({ project: "ACME", summary: "High", priority: "high", dependsOn: [waits.key] });
  // An older build's re-key leaves a dependsOn key that names no item.
  const file = v.itemPath(waits.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^dependsOn:$/m, "dependsOn:\n  - ACME-99"), "utf8");

  const svc = new VaultService();
  await svc.open(root);
  return { root, svc, keys: { met: met.key, open: open.key, waits: waits.key, low: low.key, high: high.key } };
}

async function cleanUp(f: Fixture): Promise<void> {
  await f.svc.stopWatching();
  await fs.rm(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> };

test("getDependencies gives the same dependencies and dependents as vault_get_item, missing key included", async (t) => {
  const f = await dependencyVault();
  const client = await connect(f.root);
  t.after(async () => {
    await client.close();
    await cleanUp(f);
  });

  for (const key of Object.values(f.keys)) {
    const result = (await client.callTool({ name: "vault_get_item", arguments: { key } })) as ToolResult;
    assert.equal(result.isError, undefined, result.content[0]?.text);
    const { dependencies, dependents } = result.structuredContent as unknown as ItemDependencies;
    assert.deepEqual(f.svc.getDependencies(key), { dependencies, dependents }, key);
  }

  // The fixture really does exercise every row shape and the order.
  assert.deepEqual(f.svc.getDependencies(f.keys.waits), {
    dependencies: [
      { key: "ACME-99", missing: true },
      { key: f.keys.open, status: "todo", summary: "Still open" },
      { key: f.keys.met, status: "done", summary: "Met" },
    ],
    dependents: [f.keys.high, f.keys.low],
  });
});

test("an unknown key throws VaultError, where vault_get_item returns an error", async (t) => {
  const f = await dependencyVault();
  const client = await connect(f.root);
  t.after(async () => {
    await client.close();
    await cleanUp(f);
  });

  const result = (await client.callTool({ name: "vault_get_item", arguments: { key: "ACME-404" } })) as ToolResult;
  assert.equal(result.isError, true);
  let thrown: unknown;
  try {
    f.svc.getDependencies("ACME-404");
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof VaultError, String(thrown));
  assert.equal(result.content[0]?.text, `Error: ${thrown.message}`);
});

test("after an awaited snapshot, getDependencies shows a status another process just wrote", async (t) => {
  const f = await dependencyVault();
  t.after(() => cleanUp(f));
  const outside = await Vault.open(f.root);
  await outside.transition(f.keys.open, "done");

  await f.svc.snapshot();
  const row = f.svc.getDependencies(f.keys.waits).dependencies.find((d) => d.key === f.keys.open);
  assert.deepEqual(row, { key: f.keys.open, status: "done", summary: "Still open" });
});

test("getDependencies writes nothing and emits no changed event", async (t) => {
  const f = await dependencyVault();
  t.after(() => cleanUp(f));
  const file = path.join(f.root, "items");
  const before = await fs.readdir(file).then((names) =>
    Promise.all(names.map(async (n) => `${n} ${(await fs.stat(path.join(file, n))).mtimeMs}`)),
  );
  let changed = 0;
  f.svc.onChanged(() => (changed += 1));

  for (const key of Object.values(f.keys)) f.svc.getDependencies(key);

  const after = await fs.readdir(file).then((names) =>
    Promise.all(names.map(async (n) => `${n} ${(await fs.stat(path.join(file, n))).mtimeMs}`)),
  );
  assert.deepEqual(after, before);
  assert.equal(changed, 0);
});
