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
 * vault_create_item driven through a real stdio MCP session, the way a Claude
 * client calls it. The tool's input schema is separate from CreateItemInput,
 * so a field core accepts is still unreachable until the tool lists it too.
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
  const client = new Client({ name: "create-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

test("vault_create_item can start an item in any status, in one call", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-create-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });

  const client = await connect(root);
  t.after(() => client.close());

  // No status still means todo.
  const plain = await call(client, "vault_create_item", { project: "ACME", summary: "Plain" });
  assert.equal(plain.isError, undefined, plain.content[0]?.text);
  assert.equal(plain.structuredContent.created.status, "todo");

  // A release record: in_review is not one step from todo, but it is a legal
  // place to start, and the point is not to walk it there in three calls.
  const review = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Release 0.9.1",
    status: "in_review",
    assignee: "release-manager",
  });
  assert.equal(review.isError, undefined, review.content[0]?.text);
  assert.equal(review.structuredContent.created.status, "in_review");
  assert.equal(review.structuredContent.created.startDate, undefined, "only in_progress stamps a start");

  const done = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Already shipped",
    status: "done",
  });
  assert.equal(done.structuredContent.created.status, "done");
  assert.equal(done.structuredContent.created.startDate, undefined);

  // Born in_progress is dated like a transition into it, and an explicit
  // date still wins.
  const started = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Picked up at once",
    status: "in_progress",
  });
  assert.equal(started.structuredContent.created.startDate, todayIso());
  const planned = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Started when I said",
    status: "in_progress",
    startDate: "2026-01-05",
  });
  assert.equal(planned.structuredContent.created.startDate, "2026-01-05");

  // Not a status: refused, and nothing is written.
  const bad = await call(client, "vault_create_item", {
    project: "ACME",
    summary: "Nope",
    status: "shipped",
  });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /status/);

  // What is on disk is what came back, for any build that reads it.
  const reopened = await Vault.open(root);
  assert.equal(reopened.getItem(review.structuredContent.created.key).status, "in_review");
  assert.equal(reopened.getItem(done.structuredContent.created.key).status, "done");
  assert.equal(reopened.listItems({ project: "ACME" }).total, 5);

  // A promote takes every create argument, so it takes this one too.
  const note = await call(client, "vault_scratch_add", { text: "Hotfix went out last night" });
  const promoted = await call(client, "vault_scratch_promote", {
    id: note.structuredContent.added.id,
    project: "ACME",
    summary: "Ship the hotfix",
    status: "done",
  });
  assert.equal(promoted.isError, undefined, promoted.content[0]?.text);
  assert.equal(promoted.structuredContent.created.status, "done");
});
