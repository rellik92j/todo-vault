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
 * Every tool refuses an argument it does not declare, through a real stdio MCP
 * session. Before this the SDK stripped unknown keys, so a server built from an
 * older checkout accepted a newer argument, did less, and reported success.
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
  const client = new Client({ name: "strict-args-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

/** Every file under root except git's own, with its bytes, so a write shows up. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.set(path.relative(root, full), (await fs.readFile(full)).toString("base64"));
    }
  }
  await walk(root);
  return files;
}

async function setUp(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-strict-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const item = await setup.createItem({ project: "ACME", summary: "Original", labels: ["core"] });
  const client = await connect(root);
  t.after(() => client.close());
  return { root, setup, item, client };
}

test("every listed tool refuses an unknown argument before its handler runs", async (t) => {
  const { root, client } = await setUp(t);
  const before = await snapshot(root);

  const { tools } = await client.listTools();
  // So the walk cannot pass by finding nothing to walk.
  assert.ok(tools.length >= 32, `expected at least 32 tools, listed ${tools.length}`);

  const probe = "__unknown_argument_probe__";
  const loose: string[] = [];
  for (const tool of tools) {
    const result = await call(client, tool.name, { [probe]: 1 });
    const text = result.content[0]?.text ?? "";
    if (result.isError !== true || !text.includes(`"${probe}"`) || !text.includes("older than")) {
      loose.push(`${tool.name}: ${result.isError ? text : "succeeded"}`);
    }
  }
  assert.deepEqual(loose, [], "these tools do not refuse unknown arguments; wrap their inputSchema in strictArgs");

  assert.deepEqual(await snapshot(root), before, "a refused call wrote to the vault");
});

test("a read tool names the unknown argument, and works without it", async (t) => {
  const { item, client } = await setUp(t);

  const refused = await call(client, "vault_get_item", { key: item.key, bogus: true });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown argument "bogus"\./);
  assert.match(refused.content[0].text, /rebuild core \(npm run build -w packages\/core/);

  const fine = await call(client, "vault_get_item", { key: item.key });
  assert.equal(fine.isError, undefined, fine.content[0]?.text);
  assert.equal(fine.structuredContent.item.summary, "Original");
});

test("a write tool with one unknown argument changes nothing at all", async (t) => {
  const { root, item, client } = await setUp(t);
  const before = await snapshot(root);

  const refused = await call(client, "vault_update_item", {
    key: item.key,
    summary: "Changed",
    addLabelz: ["needs-user"],
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown argument "addLabelz"/);
  assert.deepEqual(await snapshot(root), before, "the known summary was applied anyway");

  const fine = await call(client, "vault_update_item", { key: item.key, summary: "Changed", addLabels: ["needs-user"] });
  assert.equal(fine.isError, undefined, fine.content[0]?.text);
  assert.deepEqual(fine.structuredContent.updated.labels, ["core", "needs-user"]);
});

test("several unknown arguments are named together", async (t) => {
  const { item, client } = await setUp(t);
  const refused = await call(client, "vault_add_comment", { key: item.key, body: "hi", by: "x", when: "now" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown arguments "by", "when"\. .* does not accept them/);
});

test("an unknown key inside a targets entry is refused too", async (t) => {
  const { item, client } = await setUp(t);
  const refused = await call(client, "vault_link_item", {
    key: item.key,
    targets: [{ type: "note", target: "a note", bogus: 1 }],
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown argument "bogus"/);
  assert.match(refused.content[0].text, /at targets\[0\]/);
});

test("a tool with no arguments still runs with none and refuses one", async (t) => {
  const { client } = await setUp(t);
  const fine = await call(client, "vault_list_projects", {});
  assert.equal(fine.isError, undefined, fine.content[0]?.text);

  const refused = await call(client, "vault_list_projects", { x: 1 });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown argument "x"/);
});

test("a missing known argument still reads as it did", async (t) => {
  const { client } = await setUp(t);
  const refused = await call(client, "vault_get_item", {});
  assert.equal(refused.isError, true);
  assert.doesNotMatch(refused.content[0].text, /Unknown argument/);
  assert.match(refused.content[0].text, /key/);
});
