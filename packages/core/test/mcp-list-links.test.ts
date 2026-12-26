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

const url = (n: number) => `https://github.com/acme/app/pull/${n}`;

/** Items in PRs 7, 12 and 120, the last one done, each PR linked under two labels. */
async function threePrs(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-list-links-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const keys: Record<number, string> = {};
  for (const n of [7, 12, 120]) {
    const item = await setup.createItem({
      project: "ACME",
      summary: `Shipped in #${n}`,
      status: n === 120 ? "done" : "todo",
    });
    await setup.addLink(item.key, { type: "url", target: url(n), label: `PR #${n}` });
    await setup.addLink(item.key, { type: "url", target: url(n), label: "reviewed-in" });
    keys[n] = item.key;
  }
  await setup.createItem({ project: "ACME", summary: "Not in any PR" });
  const client = await connect(root);
  t.after(() => client.close());
  const list = async (args: Record<string, unknown>) => {
    const result = await call(client, "vault_list_items", args);
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return result;
  };
  /** Each row's key and the links it says matched. */
  const rows = (r: ToolResult): Record<string, string[]> =>
    Object.fromEntries(
      r.structuredContent.items.map((i: { key: string; matchedTargets: string[] }) => [i.key, i.matchedTargets]),
    );
  return { setup, client, keys, list, rows };
}

test("linkTargets finds the items behind several PRs, and each row names its own", async (t) => {
  const { keys, list, rows } = await threePrs(t);

  const two = await list({ linkTargets: [url(7), url(12)], linkMatch: "exact" });
  assert.equal(two.structuredContent.total, 2, "PR 120 is not PR 12");
  assert.deepEqual(rows(two), { [keys[7]]: [url(7)], [keys[12]]: [url(12)] });
  assert.deepEqual(two.structuredContent.unmatchedTargets, []);

  // The default is substring for a list too.
  assert.deepEqual(rows(await list({ linkTargets: [url(12)] })), { [keys[12]]: [url(12)], [keys[120]]: [url(120)] });

  const missing = await list({ linkTargets: [url(7), url(99)], linkMatch: "exact" });
  assert.deepEqual(missing.structuredContent.unmatchedTargets, [url(99)]);
});

test("unmatchedTargets covers every page, and includes what another filter left out", async (t) => {
  const { keys, list } = await threePrs(t);
  const args = { linkTargets: [url(7), url(12), url(99)], linkMatch: "exact", limit: 1 };

  const first = await list(args);
  assert.equal(first.structuredContent.count, 1);
  assert.equal(first.structuredContent.total, 2);
  assert.equal(first.structuredContent.has_more, true);
  const second = await list({ ...args, offset: 1 });
  assert.equal(second.structuredContent.has_more, false);
  assert.deepEqual(
    [first, second].flatMap((r) => r.structuredContent.items.map((i: { key: string }) => i.key)).sort(),
    [keys[7], keys[12]].sort(),
  );
  for (const page of [first, second]) assert.deepEqual(page.structuredContent.unmatchedTargets, [url(99)]);

  // PR 120's item exists but is done, so `open` leaves it out and its URL is
  // reported. The description has to say so, or an agent files it again.
  const open = await list({ linkTargets: [url(7), url(120)], linkMatch: "exact", open: true });
  assert.deepEqual(
    open.structuredContent.items.map((i: { key: string }) => i.key),
    [keys[7]],
  );
  assert.deepEqual(open.structuredContent.unmatchedTargets, [url(120)]);
});

test("a list of links that cannot mean anything is refused, not read as no filter", async (t) => {
  const { client } = await threePrs(t);
  const refused = async (args: Record<string, unknown>, message: RegExp) => {
    const result = await call(client, "vault_list_items", args);
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 80));
    assert.match(result.content[0].text, message);
  };
  await refused({ linkTargets: [url(7), "  "] }, /linkTargets: entry 2 of 2 is blank/);
  await refused({ linkTargets: [] }, /linkTargets/);
  await refused({ linkTargets: Array.from({ length: 501 }, (_, n) => url(n)) }, /linkTargets/);
  await refused({ linkTarget: url(7), linkTargets: [url(12)] }, /linkTarget for one target or linkTargets for several/);
  // A list sent as one JSON string would be a valid linkTarget that finds nothing.
  await refused({ linkTargets: JSON.stringify([url(7)]) }, /linkTargets/);
});

test("without linkTargets the reply has the same fields as before", async (t) => {
  const { list } = await threePrs(t);
  for (const args of [{}, { linkTarget: url(7) }, { linkLabel: "PR #7" }]) {
    const { structuredContent } = await list(args);
    assert.deepEqual(Object.keys(structuredContent), ["total", "count", "offset", "sort", "items", "has_more"]);
    assert.deepEqual(Object.keys(structuredContent.items[0]), ["key", "type", "summary", "status", "priority"]);
  }
});

test("a reply cut for length still shows what matched nothing", async (t) => {
  const { setup, list } = await threePrs(t);
  // Long enough that the indented text passes the server's 24,000 characters.
  for (let n = 200; n < 320; n++) {
    const item = await setup.createItem({ project: "ACME", summary: `Shipped in #${n} ${"x".repeat(100)}` });
    await setup.addLink(item.key, { type: "url", target: url(n) });
  }
  const linkTargets = [...Array.from({ length: 120 }, (_, i) => url(200 + i)), url(9999)];
  const result = await list({ linkTargets, linkMatch: "exact", limit: 500 });
  assert.equal(result.structuredContent.count, 120);
  const text = result.content[0].text;
  assert.match(text, /\.\.\. truncated/);
  assert.ok(text.includes(url(9999)), "the unmatched entry comes before the rows");
});
