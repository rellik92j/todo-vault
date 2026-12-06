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
 * vault_link_item's counted result and targets[] form, vault_unlink_item's
 * `label` argument and counted result, and vault_add_comment's keys[] form,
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

test("vault_link_item counts added 1, then 0 for an exact repeat", async (t) => {
  const { client, key } = await session(t);
  const args = { key, type: "url", target: pr, label: "PR #7" };

  const first = await call(client, "vault_link_item", args);
  assert.equal(first.isError, undefined, first.content[0]?.text);
  assert.equal(first.structuredContent.added, 1);
  assert.equal(first.structuredContent.skipped, 0);
  assert.equal(first.structuredContent.results[0].added, true);
  assert.equal(first.structuredContent.linkCount, 1);
  assert.equal(first.structuredContent.links, undefined, "the whole links list is no longer echoed");

  const second = await call(client, "vault_link_item", args);
  assert.equal(second.isError, undefined, second.content[0]?.text);
  assert.equal(second.structuredContent.added, 0);
  assert.equal(second.structuredContent.skipped, 1);
  assert.equal(second.structuredContent.results[0].added, false);
  assert.equal(second.structuredContent.linkCount, 1, "the repeat stored nothing");

  const otherLabel = await call(client, "vault_link_item", { ...args, label: "reviewed-in" });
  assert.equal(otherLabel.structuredContent.added, 1, "a new label is a new link");
  assert.equal(otherLabel.structuredContent.linkCount, 2);
});

test("vault_unlink_item with a label removes only that one of two", async (t) => {
  const { client, key } = await session(t);
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #7" });
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "reviewed-in" });

  const result = await call(client, "vault_unlink_item", { key, type: "url", target: pr, label: "PR #7" });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(result.structuredContent.removed, 1);
  assert.equal(result.structuredContent.linkCount, 1);
  assert.equal(result.structuredContent.links, undefined);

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

test("vault_relabel_link changes the label in place and keeps the date", async (t) => {
  const { client, key } = await session(t);
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #6" });
  await call(client, "vault_link_item", { key, type: "url", target: "https://example.com/docs" });
  const before = (await call(client, "vault_get_item", { key })).structuredContent.item.links;

  const result = await call(client, "vault_relabel_link", { key, type: "url", target: pr, newLabel: "PR #7" });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.deepEqual(result.structuredContent, {
    key,
    changed: true,
    link: { type: "url", target: pr, label: "PR #7" },
  });
  assert.match(result.content[0].text, /now labelled "PR #7"/);

  const after = (await call(client, "vault_get_item", { key })).structuredContent.item.links;
  assert.deepEqual(
    after.map((l: { label?: string }) => l.label),
    ["PR #7", undefined],
    "still first, the other link untouched",
  );
  assert.equal(after[0].addedAt, before[0].addedAt);

  const again = await call(client, "vault_relabel_link", { key, type: "url", target: pr, newLabel: "PR #7" });
  assert.equal(again.isError, undefined, again.content[0]?.text);
  assert.equal(again.structuredContent.changed, false);
  assert.match(again.content[0].text, /nothing was changed/);

  const cleared = await call(client, "vault_relabel_link", { key, type: "url", target: pr, newLabel: "" });
  assert.deepEqual(cleared.structuredContent.link, { type: "url", target: pr });
  assert.match(cleared.content[0].text, /now without a label/);
});

test("vault_relabel_link refuses an ambiguous call and names the labels", async (t) => {
  const { client, key } = await session(t);
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #7" });
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "reviewed-in" });

  const refused = await call(client, "vault_relabel_link", { key, type: "url", target: pr, newLabel: "x" });
  assert.equal(refused.isError, true);
  const text = refused.content[0]?.text ?? "";
  assert.match(text, /"PR #7"/);
  assert.match(text, /"reviewed-in"/);

  const picked = await call(client, "vault_relabel_link", {
    key,
    type: "url",
    target: pr,
    label: "reviewed-in",
    newLabel: "reviewed-on",
  });
  assert.equal(picked.isError, undefined, picked.content[0]?.text);
  const got = await call(client, "vault_get_item", { key });
  assert.deepEqual(
    got.structuredContent.item.links.map((l: { label?: string }) => l.label),
    ["PR #7", "reviewed-on"],
  );
});

test("vault_link_item takes several targets, each with its own type and label", async (t) => {
  const { client, key } = await session(t);
  const other = await call(client, "vault_create_item", { project: "ACME", summary: "Blocker" });
  const otherKey = other.structuredContent.created.key;
  await call(client, "vault_link_item", { key, type: "url", target: pr, label: "PR #7" });

  const result = await call(client, "vault_link_item", {
    key,
    targets: [
      { type: "url", target: pr, label: "PR #7" },
      { type: "item", target: otherKey, label: "blocked-by" },
      { type: "file", target: "C:/shots/one.png" },
      { type: "item", target: otherKey, label: "blocked-by" },
    ],
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(result.structuredContent.added, 2);
  assert.equal(result.structuredContent.skipped, 2);
  assert.equal(result.structuredContent.linkCount, 3);
  assert.deepEqual(
    result.structuredContent.results.map((r: { added: boolean }) => r.added),
    [false, true, true, false],
    "one already on the item, one repeated within the call",
  );
  assert.equal(result.structuredContent.links, undefined);
  assert.match(result.content[0].text, /Linked 2 of 4/);

  const got = await call(client, "vault_get_item", { key });
  assert.deepEqual(
    got.structuredContent.item.links.map((l: { type: string; label?: string }) => [l.type, l.label]),
    [
      ["url", "PR #7"],
      ["item", "blocked-by"],
      ["file", undefined],
    ],
  );
});

test("vault_link_item with a missing item target adds none of the batch", async (t) => {
  const { client, key } = await session(t);
  const refused = await call(client, "vault_link_item", {
    key,
    targets: [
      { type: "url", target: pr },
      { type: "item", target: "ACME-99" },
    ],
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]?.text ?? "", /ACME-99/);
  const got = await call(client, "vault_get_item", { key });
  assert.equal(got.structuredContent.item.links.length, 0);
});

test("vault_link_item refuses both forms at once, and neither", async (t) => {
  const { client, key } = await session(t);
  const both = await call(client, "vault_link_item", {
    key,
    type: "url",
    target: pr,
    targets: [{ type: "url", target: "https://example.com" }],
  });
  assert.equal(both.isError, true);
  assert.match(both.content[0]?.text ?? "", /not both/);

  const neither = await call(client, "vault_link_item", { key });
  assert.equal(neither.isError, true);

  const half = await call(client, "vault_link_item", { key, type: "url" });
  assert.equal(half.isError, true);
  assert.match(half.content[0]?.text ?? "", /both type and target/);

  const got = await call(client, "vault_get_item", { key });
  assert.equal(got.structuredContent.item.links.length, 0);
});

test("vault_add_comment with keys comments once on each item", async (t) => {
  const { client, key } = await session(t);
  const other = await call(client, "vault_create_item", { project: "ACME", summary: "Second" });
  const otherKey = other.structuredContent.created.key;

  const result = await call(client, "vault_add_comment", {
    keys: [key, otherKey, key],
    body: "Shipped in v1.2",
    author: "tester",
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(result.structuredContent.commented, 2, "a repeated key is commented on once");
  assert.deepEqual(result.structuredContent.items, [
    { key, commentCount: 1 },
    { key: otherKey, commentCount: 1 },
  ]);

  const single = await call(client, "vault_add_comment", { key, body: "Again" });
  assert.deepEqual(single.structuredContent, { key, commentCount: 2 }, "the single form is unchanged");
});

test("vault_add_comment refuses key and keys together, and an unknown key in keys", async (t) => {
  const { client, key } = await session(t);
  const both = await call(client, "vault_add_comment", { key, keys: [key], body: "x" });
  assert.equal(both.isError, true);
  assert.match(both.content[0]?.text ?? "", /not both/);

  const neither = await call(client, "vault_add_comment", { body: "x" });
  assert.equal(neither.isError, true);

  const unknown = await call(client, "vault_add_comment", { keys: [key, "ACME-99"], body: "x" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0]?.text ?? "", /ACME-99/);

  const got = await call(client, "vault_get_item", { key });
  assert.equal(got.structuredContent.item.comments.length, 0, "no item was commented on");
});
