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
 * vault_update_item's addLabels/removeLabels driven through a real stdio MCP
 * session. The tool's input schema is separate from what core accepts, so the
 * fields are only reachable once the tool lists them too.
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
  const client = new Client({ name: "update-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

test("vault_update_item adds and removes labels without dropping the rest", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-update-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const item = await setup.createItem({ project: "ACME", summary: "Labelled", labels: ["plan-first"] });

  const client = await connect(root);
  t.after(() => client.close());

  // Prime the server's in-memory copy, then change the file behind its back,
  // as the desktop app or another MCP server would.
  await call(client, "vault_get_item", { key: item.key });
  await setup.updateItem(item.key, { addLabels: ["core"] });

  const added = await call(client, "vault_update_item", { key: item.key, addLabels: ["needs-user"] });
  assert.equal(added.isError, undefined, added.content[0]?.text);
  assert.deepEqual(added.structuredContent.updated.labels, ["plan-first", "core", "needs-user"]);

  const removed = await call(client, "vault_update_item", {
    key: item.key,
    removeLabels: ["needs-user", "not-there"],
  });
  assert.equal(removed.isError, undefined, removed.content[0]?.text);
  assert.deepEqual(removed.structuredContent.updated.labels, ["plan-first", "core"]);

  const both = await call(client, "vault_update_item", { key: item.key, labels: ["x"], addLabels: ["y"] });
  assert.equal(both.isError, true);
  assert.match(both.content[0].text, /not both/);

  const replaced = await call(client, "vault_update_item", { key: item.key, labels: ["x"] });
  assert.deepEqual(replaced.structuredContent.updated.labels, ["x"], "labels alone still replaces");
});
