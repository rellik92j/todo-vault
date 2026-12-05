import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { todayIso } from "../src/recurrence.js";
import { Vault } from "../src/vault.js";

/**
 * vault_claim takes an item and confirms the claim in one call, where it took
 * three (update assignee, transition, get_item to check). Driven through a
 * real stdio MCP session, because the response shape and the reload before
 * the check are the MCP layer's.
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
  const client = new Client({ name: "claim-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

async function setup(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-claim-"));
  const vault = await Vault.init(root);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  await vault.createItem({ project: "ACME", summary: "Ready", labels: ["core"] });
  await vault.createItem({ project: "ACME", summary: "Also ready" });
  return root;
}

test("vault_claim answers with key, status, assignee, labels, startDate and alreadyHeld", async (t) => {
  const root = await setup();
  const client = await connect(root);
  t.after(() => client.close());

  const first = await call(client, "vault_claim", { key: "ACME-1", agent: "core-worker@a" });
  assert.equal(first.isError, undefined, first.content[0]?.text);
  assert.deepEqual(first.structuredContent.claimed, {
    key: "ACME-1",
    status: "in_progress",
    assignee: "core-worker@a",
    labels: ["core"],
    startDate: todayIso(),
    alreadyHeld: false,
  });
  assert.match(first.content[0].text, /^ACME-1 claimed by core-worker@a; now in_progress\./);

  // The same agent again: a success with nothing written.
  const again = await call(client, "vault_claim", { key: "ACME-1", agent: "core-worker@a" });
  assert.equal(again.isError, undefined, again.content[0]?.text);
  assert.equal(again.structuredContent.claimed.alreadyHeld, true);
  assert.match(again.content[0].text, /already held by core-worker@a/);

  // Another agent: refused, and told who holds it.
  const lost = await call(client, "vault_claim", { key: "ACME-1", agent: "core-worker@b" });
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /ACME-1 is already claimed by core-worker@a \(status in_progress\)/);
});

test("vault_claim reloads first, so a claim made by another process is seen", async (t) => {
  const root = await setup();
  const client = await connect(root);
  t.after(() => client.close());

  // Let the server load the vault before the file changes behind its back.
  await call(client, "vault_get_item", { key: "ACME-2" });
  const other = await Vault.open(root);
  await other.claim("ACME-2", "desktop-user");

  const lost = await call(client, "vault_claim", { key: "ACME-2", agent: "core-worker@a" });
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /already claimed by desktop-user/);
});

test("vault_claim refuses an item that is not todo", async (t) => {
  const root = await setup();
  const client = await connect(root);
  t.after(() => client.close());

  await call(client, "vault_transition_item", { key: "ACME-2", status: "blocked" });
  const refused = await call(client, "vault_claim", { key: "ACME-2", agent: "core-worker@a" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /ACME-2 is blocked, not todo, so it cannot be claimed/);
});

test("vault_transition_item's response carries assignee, null when unset", async (t) => {
  const root = await setup();
  const client = await connect(root);
  t.after(() => client.close());

  const unassigned = await call(client, "vault_transition_item", { key: "ACME-2", status: "in_progress" });
  assert.equal(unassigned.isError, undefined, unassigned.content[0]?.text);
  assert.equal(unassigned.structuredContent.updated.assignee, null);
  assert.ok("assignee" in unassigned.structuredContent.updated);

  await call(client, "vault_update_item", { key: "ACME-1", assignee: "core-worker@a" });
  const assigned = await call(client, "vault_transition_item", { key: "ACME-1", status: "in_progress" });
  assert.equal(assigned.structuredContent.updated.assignee, "core-worker@a");
  assert.equal(assigned.structuredContent.updated.status, "in_progress");
  assert.equal(assigned.structuredContent.updated.startDate, todayIso());
});
