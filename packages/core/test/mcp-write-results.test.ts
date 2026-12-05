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
 * Write tools answer with a compact record, not the whole item. The caller
 * already has what it sent, and an item with a long PLAN comment made every
 * vault_update_item cost several KB of context. Driven through a real stdio
 * MCP session, because the response shape is the MCP layer's, not core's.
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
  const client = new Client({ name: "write-results-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result;
}

const LONG_DESCRIPTION = `Long description marker. ${"lorem ipsum ".repeat(400)}`.trimEnd();
const LONG_COMMENT = `PLAN marker. ${"dolor sit amet ".repeat(400)}`.trimEnd();

test("vault_update_item answers with key, status, assignee, labels and the changed field names", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-write-results-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const item = await setup.createItem({
    project: "ACME",
    summary: "Heavy item",
    description: LONG_DESCRIPTION,
    labels: ["plan-first"],
  });
  await setup.addComment(item.key, LONG_COMMENT, "planner");
  await setup.addLink(item.key, { type: "url", target: "https://example.com/pr/1", label: "PR #1" });

  const client = await connect(root);
  t.after(() => client.close());

  const priority = await call(client, "vault_update_item", { key: item.key, priority: "high" });
  const updated = priority.structuredContent.updated;
  assert.deepEqual(Object.keys(updated).sort(), ["assignee", "changed", "key", "labels", "status"]);
  assert.deepEqual(updated, {
    key: item.key,
    status: "todo",
    assignee: null,
    labels: ["plan-first"],
    changed: ["priority"],
  });
  for (const part of priority.content) {
    assert.doesNotMatch(part.text, /Long description marker|PLAN marker|example\.com/);
  }
  assert.ok(priority.content[0].text.length < 400, `response was ${priority.content[0].text.length} chars`);
  assert.match(priority.content[0].text, /^Updated ACME-1: priority\./);

  // Moving to in_progress stamps a startDate the caller never passed, and that
  // is reported too. The claim can be checked from the response.
  const claimed = await call(client, "vault_update_item", {
    key: item.key,
    assignee: "core-worker@x",
    status: "in_progress",
  });
  assert.deepEqual(claimed.structuredContent.updated.changed, ["status", "assignee", "startDate"]);
  assert.equal(claimed.structuredContent.updated.assignee, "core-worker@x");
  assert.equal(claimed.structuredContent.updated.status, "in_progress");

  // The same patch again changes nothing, and says so.
  const again = await call(client, "vault_update_item", { key: item.key, priority: "high" });
  assert.deepEqual(again.structuredContent.updated.changed, []);
  assert.match(again.content[0].text, /nothing changed/);

  // A label already there is not a change; a new one is.
  const sameLabel = await call(client, "vault_update_item", { key: item.key, addLabels: ["plan-first"] });
  assert.deepEqual(sameLabel.structuredContent.updated.changed, []);
  const newLabel = await call(client, "vault_update_item", { key: item.key, addLabels: ["core"] });
  assert.deepEqual(newLabel.structuredContent.updated.changed, ["labels"]);
  assert.deepEqual(newLabel.structuredContent.updated.labels, ["plan-first", "core"]);

  // Clearing a field counts, and the write really happened.
  const cleared = await call(client, "vault_update_item", { key: item.key, assignee: null });
  assert.deepEqual(cleared.structuredContent.updated.changed, ["assignee"]);
  assert.equal(cleared.structuredContent.updated.assignee, null);

  const full = await call(client, "vault_get_item", { key: item.key });
  assert.equal(full.structuredContent.item.priority, "high");
  assert.equal(full.structuredContent.item.description, LONG_DESCRIPTION);
});

test("create, promote and restore answer compactly too", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-write-results-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });

  const client = await connect(root);
  t.after(() => client.close());

  const created = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Started straight away",
    description: LONG_DESCRIPTION,
    status: "in_progress",
    assignee: "core-worker@x",
    labels: ["core"],
    priority: "high",
  });
  assert.deepEqual(created.structuredContent.created, {
    key: "ACME-1",
    type: "task",
    status: "in_progress",
    assignee: "core-worker@x",
    labels: ["core"],
    startDate: todayIso(),
  });
  assert.doesNotMatch(created.content[0].text, /Long description marker/);

  const plain = await call(client, "vault_create_item", { project: "ACME", summary: "Plain" });
  assert.deepEqual(plain.structuredContent.created, {
    key: "ACME-2",
    type: "task",
    status: "todo",
    assignee: null,
    labels: [],
  });

  const note = await call(client, "vault_scratch_add", { text: "an idea" });
  const promoted = await call(client, "vault_scratch_promote", {
    id: note.structuredContent.added.id,
    project: "ACME",
    type: "bug",
    summary: "Promoted",
    description: LONG_DESCRIPTION,
  });
  assert.deepEqual(promoted.structuredContent.created, {
    key: "ACME-3",
    type: "bug",
    status: "todo",
    assignee: null,
    labels: [],
  });

  await call(client, "vault_add_comment", { key: "ACME-1", body: LONG_COMMENT, author: "planner" });
  await call(client, "vault_delete_item", { key: "ACME-1" });
  const trash = await call(client, "vault_list_trash");
  const entry = trash.structuredContent.entries.find((e: { key: string }) => e.key === "ACME-1");
  const restored = await call(client, "vault_restore_item", { file: entry.file });
  assert.deepEqual(restored.structuredContent.restored, {
    key: "ACME-1",
    summary: "Started straight away",
    status: "in_progress",
    assignee: "core-worker@x",
    labels: ["core"],
  });
  assert.doesNotMatch(restored.content[0].text, /Long description marker|PLAN marker/);
});
