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
 * vault_list_items' linkTarget and linkLabel, driven through a real stdio MCP
 * session. The tool's input schema is separate from ItemFilter, so core
 * accepting the filter proves nothing until the tool lists it as well — an
 * unlisted argument is stripped and the call silently returns everything.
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
  const client = new Client({ name: "list-links-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

test("vault_list_items finds the items behind a PR in one call", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-links-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const pr = "https://github.com/acme/app/pull/7";
  const behind = await setup.createItem({ project: "ACME", summary: "Shipped in #7" });
  await setup.addLink(behind.key, { type: "url", target: pr, label: "PR #7" });
  await setup.addLink(behind.key, { type: "url", target: pr, label: "reviewed-in" });
  await setup.createItem({ project: "ACME", summary: "Not in any PR" });

  const client = await connect(root);
  t.after(() => client.close());

  const byTarget = await call(client, "vault_list_items", { linkTarget: pr });
  assert.equal(byTarget.isError, undefined, byTarget.content[0]?.text);
  assert.equal(byTarget.structuredContent.total, 1, "two links to one PR still make one match");
  assert.deepEqual(
    byTarget.structuredContent.items.map((i: { key: string }) => i.key),
    [behind.key],
  );

  const byLabel = await call(client, "vault_list_items", { linkLabel: "pr #7" });
  assert.deepEqual(
    byLabel.structuredContent.items.map((i: { key: string }) => i.key),
    [behind.key],
  );
});

test("vault_list_items matches a PR label exactly and refuses a blank one", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-links-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const one = await setup.createItem({ project: "ACME", summary: "Shipped in #1" });
  const twelve = await setup.createItem({ project: "ACME", summary: "Shipped in #12" });
  await setup.addLink(one.key, { type: "url", target: "https://github.com/acme/app/pull/1", label: "PR #1" });
  await setup.addLink(twelve.key, { type: "url", target: "https://github.com/acme/app/pull/12", label: "PR #12" });

  const client = await connect(root);
  t.after(() => client.close());

  const keys = (r: ToolResult) => r.structuredContent.items.map((i: { key: string }) => i.key).sort();

  const substring = await call(client, "vault_list_items", { linkLabel: "PR #1" });
  assert.deepEqual(keys(substring), [one.key, twelve.key].sort(), "the default is still substring");

  // An unlisted argument would be stripped by the tool's schema and this would
  // come back with both items.
  const exact = await call(client, "vault_list_items", { linkLabel: "PR #1", linkMatch: "exact" });
  assert.equal(exact.isError, undefined, exact.content[0]?.text);
  assert.deepEqual(keys(exact), [one.key]);

  const blank = await call(client, "vault_list_items", { linkLabel: "  " });
  assert.equal(blank.isError, true, "a blank label must not list the whole vault");
  assert.match(blank.content[0].text, /linkLabel is blank/);
});
