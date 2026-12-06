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
 * vault_prime (TV-6) over a real stdio session: the shape of the reply, that
 * held rows carry only the handoff and never the rest of the item, and that
 * the call writes nothing.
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
  const client = new Client({ name: "prime-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

/** Every file under root with its bytes, to prove a call wrote nothing. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.set(path.relative(root, full), await fs.readFile(full, "base64"));
    }
  };
  await walk(root);
  return out;
}

test("vault_prime returns held, ready, needsUser and friction in one read", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-prime-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "TV", name: "Todo vault" });
  const mine = await setup.createItem({
    project: "TV",
    summary: "Mine",
    description: "A long description that must not come back.",
    assignee: "core-worker@a",
    status: "in_progress",
    category: "core",
  });
  await setup.addComment(mine.key, "HANDOFF\nState: halfway", "core-worker@a");
  await setup.addComment(mine.key, "PLAN: approved", "orchestrator");
  const theirs = await setup.createItem({ project: "TV", summary: "Theirs", assignee: "core-worker@b", status: "in_progress" });
  // Trailing spaces after the word still make it a handoff.
  await setup.addComment(theirs.key, "HANDOFF   \nState: their private notes", "core-worker@b");
  const quiet = await setup.createItem({ project: "TV", summary: "Quiet", assignee: "core-worker@c", status: "in_progress" });
  const ready = await setup.createItem({ project: "TV", summary: "Ready", category: "mcp" });
  await setup.createItem({ project: "TV", summary: "Desktop", category: "desktop" });
  const ask = await setup.createItem({ project: "TV", summary: "Ask", labels: ["needs-user"], status: "blocked", assignee: "orchestrator" });
  await setup.addScratch("friction: something was awkward");

  const client = await connect(root);
  t.after(() => client.close());

  const before = await snapshot(root);
  const result = (await client.callTool({
    name: "vault_prime",
    arguments: { project: "TV", agent: "core-worker@a", category: ["core", "mcp", "tooling"] },
  })) as ToolResult;
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.deepEqual(await snapshot(root), before, "vault_prime writes nothing");

  const body = result.structuredContent;
  assert.deepEqual(Object.keys(body).sort(), ["agent", "friction", "held", "needsUser", "project", "ready", "today"]);
  assert.equal(body.project, "TV");
  assert.match(body.today, /^\d{4}-\d{2}-\d{2}$/);

  assert.equal(body.held.length, 1);
  const held = body.held[0];
  assert.equal(held.key, mine.key);
  assert.equal(held.assignee, "core-worker@a");
  assert.equal(held.match, "exact");
  assert.equal(held.handoff.body, "HANDOFF\nState: halfway");
  assert.equal(held.handoff.author, "core-worker@a");
  assert.equal(held.commentsAfterHandoff, 1);
  assert.equal(held.description, undefined);
  assert.equal(held.comments, undefined);
  assert.equal(held.links, undefined);
  assert.doesNotMatch(result.content[0].text, /long description|PLAN: approved/);

  assert.deepEqual(body.ready, { total: 1, items: [body.ready.items[0]] });
  assert.equal(body.ready.items[0].key, ready.key);
  assert.deepEqual(body.needsUser.map((i: { key: string; assignee: string }) => [i.key, i.assignee]), [
    [ask.key, "orchestrator"],
  ]);
  assert.deepEqual(body.friction, { open: 1 });
  assert.match(result.content[0].text, new RegExp(`^You hold ${mine.key} \\(in_progress\\)\\. 1 ready, first ${ready.key}\\.`));

  // A bare role lists other copies' items, flagged and named as not yours.
  const role = (await client.callTool({
    name: "vault_prime",
    arguments: { project: "TV", agent: "core-worker", category: "core" },
  })) as ToolResult;
  assert.equal(role.isError, undefined, role.content[0]?.text);
  assert.deepEqual(
    role.structuredContent.held.map((h: { key: string; match: string }) => [h.key, h.match]).sort(),
    [[mine.key, "role"], [theirs.key, "role"], [quiet.key, "role"]].sort(),
  );
  // Role rows are never yours to resume, so their handoff carries who and
  // when but no body. An item with no handoff still reads null.
  type RoleRow = { key: string; handoff: { author: string; at: string; body?: string } | null };
  const roleRows = new Map<string, RoleRow>(
    role.structuredContent.held.map((h: RoleRow) => [h.key, h]),
  );
  assert.deepEqual(Object.keys(roleRows.get(mine.key)!.handoff!).sort(), ["at", "author"]);
  assert.equal(roleRows.get(mine.key)!.handoff!.author, "core-worker@a");
  assert.deepEqual(Object.keys(roleRows.get(theirs.key)!.handoff!).sort(), ["at", "author"]);
  assert.equal(roleRows.get(theirs.key)!.handoff!.author, "core-worker@b");
  assert.match(roleRows.get(theirs.key)!.handoff!.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(roleRows.get(quiet.key)!.handoff, null);
  assert.doesNotMatch(role.content[0].text, /State: halfway|their private notes/);
  assert.match(role.content[0].text, /^You hold nothing\. Other copies of your role hold .* \(not yours to resume\)\. Nothing ready\./);

  const missing = (await client.callTool({ name: "vault_prime", arguments: { project: "NOPE", agent: "a" } })) as ToolResult;
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No project with key NOPE/);
});
