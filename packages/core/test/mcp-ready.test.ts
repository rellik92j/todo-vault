import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

/**
 * vault_ready, the dependsOn arguments on create and update, and the
 * dependencies/dependents vault_get_item reports, over a real stdio session.
 * The tools' input schemas are separate from what core accepts, so a field
 * core knows is still dropped unless the tool lists it too.
 */
async function connect(root: string): Promise<Client> {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsx, server],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "ready-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  return result;
}

test("vault_ready, dependsOn on create and update, and get_item's dependencies", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-ready-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  await setup.createProject({ key: "OPS", name: "Ops" });
  const first = await setup.createItem({ project: "ACME", summary: "First", category: "core" });
  await setup.createItem({ project: "OPS", summary: "Elsewhere", category: "core" });

  const client = await connect(root);
  t.after(() => client.close());

  const created = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Second",
    category: "core",
    dependsOn: [first.key],
  });
  assert.equal(created.isError, undefined, created.content[0]?.text);
  assert.deepEqual(created.structuredContent.created.dependsOn, [first.key]);
  const second = created.structuredContent.created.key as string;

  const ready = async (args: Record<string, unknown> = {}) => {
    const result = await call(client, "vault_ready", args);
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return (result.structuredContent.items as Array<{ key: string }>).map((i) => i.key);
  };
  assert.deepEqual(await ready({ project: "ACME" }), [first.key]);
  assert.deepEqual(await ready({ category: "core" }), [first.key, "OPS-1"]);

  // Claimed behind the server's back: the next call reloads and sees it.
  await setup.updateItem(first.key, { assignee: "core-worker@x" });
  assert.deepEqual(await ready({ project: "ACME" }), []);

  const got = await call(client, "vault_get_item", { key: second });
  assert.deepEqual(got.structuredContent.dependencies, [
    { key: first.key, status: "todo", summary: "First" },
  ]);
  const firstGot = await call(client, "vault_get_item", { key: first.key });
  assert.deepEqual(firstGot.structuredContent.dependents, [second]);
  assert.ok(firstGot.structuredContent.backlinks.some((b: { key: string }) => b.key === second));

  const added = await call(client, "vault_update_item", { key: second, addDependsOn: ["OPS-1"] });
  assert.equal(added.isError, undefined, added.content[0]?.text);
  assert.deepEqual(added.structuredContent.updated.dependsOn, [first.key, "OPS-1"]);
  assert.deepEqual(added.structuredContent.updated.changed, ["dependsOn"]);

  // A no-op still echoes the list, so its presence proves the server knew the field.
  const noop = await call(client, "vault_update_item", { key: second, addDependsOn: ["OPS-1"] });
  assert.deepEqual(noop.structuredContent.updated.dependsOn, [first.key, "OPS-1"]);
  assert.deepEqual(noop.structuredContent.updated.changed, []);

  // An update that does not touch dependencies stays brief.
  const plain = await call(client, "vault_update_item", { key: second, priority: "high" });
  assert.equal(plain.structuredContent.updated.dependsOn, undefined);

  const loop = await call(client, "vault_update_item", { key: first.key, addDependsOn: [second] });
  assert.equal(loop.isError, true);
  assert.match(loop.content[0].text, /cycle, ACME-1 -> ACME-2 -> ACME-1/);

  const listed = await call(client, "vault_list_items", { project: "ACME" });
  const row = listed.structuredContent.items.find((i: { key: string }) => i.key === second);
  assert.deepEqual(row.dependsOn, [first.key, "OPS-1"], "list rows carry dependsOn");

  const removed = await call(client, "vault_update_item", { key: second, removeDependsOn: [first.key, "OPS-1"] });
  assert.deepEqual(removed.structuredContent.updated.dependsOn, []);
  assert.deepEqual(await ready({ project: "ACME" }), [second]);

  // TV-32: a malformed key left on disk by hand does not block an add, and
  // the tool's schema lets it be removed by its exact text.
  const file = setup.itemPath(second);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - acme-1"), "utf8");
  const addPast = await call(client, "vault_update_item", { key: second, addDependsOn: ["OPS-1"] });
  assert.equal(addPast.isError, undefined, addPast.content[0]?.text);
  assert.deepEqual(addPast.structuredContent.updated.dependsOn, ["acme-1", "OPS-1"]);
  const removeBad = await call(client, "vault_update_item", { key: second, removeDependsOn: ["acme-1"] });
  assert.equal(removeBad.isError, undefined, removeBad.content[0]?.text);
  assert.deepEqual(removeBad.structuredContent.updated.dependsOn, ["OPS-1"]);
  const addBad = await call(client, "vault_update_item", { key: second, addDependsOn: ["acme-1"] });
  assert.equal(addBad.isError, true, "an added key must still look like a key");
});
