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
 * vault_link_item's `added` flag and vault_unlink_item's `label` argument,
 * driven through a real stdio MCP session. Core's behaviour is tested
 * directly; these check that the tool schemas pass the arguments through and
 * that the result and the refusal reach the caller intact.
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
  const client = new Client({ name: "link-unlink-test", version: "0" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

async function session(t: test.TestContext): Promise<{ client: Client; key: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-link-unlink-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const item = await setup.createItem({ project: "ACME", summary: "Carries links" });
  const client = await connect(root);
  t.after(() => client.close());
  return { client, key: item.key };
}

const pr = "https://github.com/acme/app/pull/7";

test("vault_link_item reports added true, then false for an exact repeat", async (t) => {
  const { client, key } = await session(t);
  const args = { key, type: "url", target: pr, label: "PR #7" };

  const first = await call(client, "vault_link_item", args);
  assert.equal(first.isError, undefined, first.content[0]?.text);
  assert.equal(first.structuredContent.added, true);
  assert.equal(first.structuredContent.links.length, 1);

  const second = await call(client, "vault_link_item", args);
  assert.equal(second.isError, undefined, second.content[0]?.text);
  assert.equal(second.structuredContent.added, false);
  assert.equal(second.structuredContent.links.length, 1, "the repeat stored nothing");

  const otherLabel = await call(client, "vault_link_item", { ...args, label: "reviewed-in" });
  assert.equal(otherLabel.structuredContent.added, true, "a new label is a new link");
  assert.equal(otherLabel.structuredContent.links.length, 2);
});

test("vault_unlink_item with a label removes only that one of two", async (t) => {
  const { client, key } = await session(t);
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #7" });
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "reviewed-in" });

  const result = await call(client, "vault_unlink_item", { key, type: "url", target: pr, label: "PR #7" });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.deepEqual(
    result.structuredContent.links.map((l: { label?: string }) => l.label),
    ["reviewed-in"],
  );

  const got = await call(client, "vault_get_item", { key });
  assert.deepEqual(
    got.structuredContent.item.links.map((l: { label?: string }) => l.label),
    ["reviewed-in"],
    "the removal was persisted, not just reported",
  );
});

test("vault_unlink_item refuses an ambiguous call and names the labels", async (t) => {
  const { client, key } = await session(t);
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #7" });
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "reviewed-in" });

  const refused = await call(client, "vault_unlink_item", { key, type: "url", target: pr });
  assert.equal(refused.isError, true);
  const text = refused.content[0]?.text ?? "";
  assert.match(text, /"PR #7"/);
  assert.match(text, /"reviewed-in"/);

  const got = await call(client, "vault_get_item", { key });
  assert.equal(got.structuredContent.item.links.length, 2, "nothing was removed");
});
