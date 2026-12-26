import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

/**
 * TV-115 over a real stdio session: the expected statuses are flat arguments
 * here, and core's rules for them are tested in expected-status.test.ts.
 */

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

/** A server on a vault with three `todo` items, and another process's Vault on it. */
async function session(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-expected-"));
  const other = await Vault.init(root);
  await other.createProject({ key: "ACME", name: "Acme rollout" });
  for (const summary of ["One", "Two", "Three"]) await other.createItem({ project: "ACME", summary });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      createRequire(import.meta.url).resolve("tsx/cli"),
      fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url)),
    ],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "expected-status-test", version: "0" });
  t.after(() => client.close());
  await client.connect(transport);

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = (key: string) => fs.readFile(other.itemPath(key), "utf8");
  return { other, call, text };
}

test("vault_transition_item refuses a status that is not the one expected", async (t) => {
  const { other, call, text } = await session(t);
  const args = { key: "ACME-1", status: "in_progress", expectedStatus: "todo" };

  await other.transition("ACME-1", "blocked");
  const before = await text("ACME-1");
  const lost = await call("vault_transition_item", args);
  assert.equal(lost.isError, true);
  assert.equal(lost.content[0].text, "Error: ACME-1 is blocked, not todo as expected. Nothing was changed.");
  assert.equal(await text("ACME-1"), before);

  const won = await call("vault_transition_item", { ...args, expectedStatus: "blocked" });
  assert.equal(won.isError, undefined, won.content[0].text);
  assert.equal(won.structuredContent.updated.status, "in_progress");

  const wrong = await call("vault_transition_item", { ...args, expectedStatus: "doing" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /expectedStatus/);
});

test("vault_move_item checks the item and each named neighbour", async (t) => {
  const { other, call, text } = await session(t);
  const args = {
    key: "ACME-3", after: "ACME-1", before: "ACME-2",
    expectedStatus: "todo", expectedAfterStatus: "todo", expectedBeforeStatus: "todo",
  };

  await other.transition("ACME-2", "blocked");
  const before = await text("ACME-3");
  const lost = await call("vault_move_item", args);
  assert.equal(lost.isError, true);
  assert.equal(
    lost.content[0].text,
    "Error: ACME-2 is blocked, not todo as expected, so ACME-3 was not moved. Nothing was changed.",
  );
  assert.equal(await text("ACME-3"), before);

  const unnamed = await call("vault_move_item", { key: "ACME-3", after: "ACME-1", expectedBeforeStatus: "todo" });
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.content[0].text, /expectedBeforeStatus was given without before/);

  const wrong = await call("vault_move_item", { ...args, expectedAfterStatus: "doing" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /expectedAfterStatus/);
  assert.equal(await text("ACME-3"), before);

  const won = await call("vault_move_item", { ...args, expectedBeforeStatus: "blocked" });
  assert.equal(won.isError, undefined, won.content[0].text);
  assert.equal(typeof won.structuredContent.rank, "number");
});
