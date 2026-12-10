import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { boardColumns } from "../src/ordering.js";
import { Vault } from "../src/vault.js";

/**
 * vault_list_items' sort argument, over a real stdio session. Core already
 * sorted by rank; the tool's input schema is what decides whether an MCP
 * caller can ask for it, so this has to go through the server.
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
  const client = new Client({ name: "list-sort-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

test("vault_list_items returns the order vault_move_item set under sort: 'rank'", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-sort-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  await setup.createProject({ key: "OPS", name: "Ops" });
  for (const summary of ["First", "Second", "Third"]) {
    await setup.createItem({ project: "ACME", summary });
  }
  for (const summary of ["Ops one", "Ops two"]) {
    await setup.createItem({ project: "OPS", summary });
  }

  const client = await connect(root);
  t.after(() => client.close());

  const list = async (args: Record<string, unknown>) => {
    const result = await call(client, "vault_list_items", args);
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return {
      sort: result.structuredContent.sort as string,
      keys: (result.structuredContent.items as Array<{ key: string }>).map((i) => i.key),
    };
  };

  const moved = await call(client, "vault_move_item", { key: "ACME-3", before: "ACME-1" });
  assert.equal(moved.isError, undefined, moved.content[0]?.text);

  assert.deepEqual(await list({ project: "ACME", sort: "rank" }), {
    sort: "rank",
    keys: ["ACME-3", "ACME-1", "ACME-2"],
  });
  // The default and an explicit 'work' are still key order here, and say so.
  assert.deepEqual(await list({ project: "ACME" }), { sort: "work", keys: ["ACME-1", "ACME-2", "ACME-3"] });
  assert.deepEqual(await list({ project: "ACME", sort: "work" }), {
    sort: "work",
    keys: ["ACME-1", "ACME-2", "ACME-3"],
  });

  // A done item sinks to the end of the column; one created after the ranking
  // has no rank and lands after every ranked item.
  await setup.transition("ACME-3", "done");
  await setup.createItem({ project: "ACME", summary: "Fourth" });
  assert.deepEqual((await list({ project: "ACME", sort: "rank" })).keys, ["ACME-1", "ACME-2", "ACME-4", "ACME-3"]);

  // Rank OPS too: its numbers overlap ACME's, and still the columns stay apart.
  const opsMoved = await call(client, "vault_move_item", { key: "OPS-1" });
  assert.equal(opsMoved.isError, undefined, opsMoved.content[0]?.text);
  assert.deepEqual((await list({ sort: "rank" })).keys, ["ACME-1", "ACME-2", "ACME-4", "ACME-3", "OPS-2", "OPS-1"]);

  const bogus = await call(client, "vault_list_items", { sort: "manual" });
  assert.equal(bogus.isError, true, "an unknown sort is refused, not ignored");
});

test("sort: 'rank' over MCP returns a status column exactly as boardColumns draws it (TV-59)", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-sort-board-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const first = await setup.createItem({ project: "ACME", summary: "Ranked A" });
  await setup.createItem({ project: "ACME", summary: "Ranked B" });
  await setup.moveItem(first.key, {});
  // Created after the drag, so unranked, and urgent in reverse key order: work
  // order would put them the other way round.
  await setup.createItem({ project: "ACME", summary: "Later", priority: "lowest" });
  await setup.createItem({ project: "ACME", summary: "Latest", priority: "highest", dueDate: "2026-01-01" });

  const client = await connect(root);
  t.after(() => client.close());

  const result = await call(client, "vault_list_items", { project: "ACME", status: ["todo"], sort: "rank" });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const listed = (result.structuredContent.items as Array<{ key: string }>).map((i) => i.key);

  const column = boardColumns(setup.listItems({ project: "ACME" }).items, ["ACME"]).find((c) => c.status === "todo")!;
  assert.deepEqual(listed, column.items.map((i) => i.key));
  assert.deepEqual(listed, ["ACME-2", "ACME-1", "ACME-3", "ACME-4"]);
});

test("vault_list_items says never-ranked items come back by key", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-sort-desc-rank-"));
  await Vault.init(root);
  const client = await connect(root);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  const description = tools.find((tool) => tool.name === "vault_list_items")?.description ?? "";
  assert.match(description, /never-ranked items by key number/);
  assert.doesNotMatch(description, /never-ranked items in work order/);
});

test("vault_move_item and vault_ready name the listing that shows manual order", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-sort-desc-"));
  await Vault.init(root);
  const client = await connect(root);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  const describe = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";
  assert.match(describe("vault_move_item"), /vault_list_items with sort: 'rank'/);
  assert.match(describe("vault_ready"), /vault_list_items with sort: 'rank'/);
  const listSchema = tools.find((tool) => tool.name === "vault_list_items")?.inputSchema as {
    properties: Record<string, { enum?: string[] }>;
  };
  assert.deepEqual(listSchema.properties.sort.enum, ["work", "rank"]);
});
