/**
 * A refused tool call still names the argument it refused (TV-70).
 *
 * zod writes the text of an argument error, and zod 4 reworded nearly all of
 * it ("Required" became "Invalid input: expected string, received
 * undefined"). The wording is zod's to change; what an agent needs, and what
 * these tests hold, is the field the error is about. The unknown-argument
 * message is this server's own, so that one is held to the letter.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { VERSION } from "../src/version.js";
import { Vault } from "../src/vault.js";

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };

async function setUp(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-arg-errors-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const item = await setup.createItem({ project: "ACME", summary: "Original" });
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsx, server],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "arg-errors-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as ToolResult;
    assert.equal(result.isError, true, `${name} should have refused ${JSON.stringify(args)}`);
    return result.content[0]?.text ?? "";
  };
  return { item, call, client };
}

test("offset above 2^53 returns an empty page, as it did before zod 4, and is published without a maximum", async (t) => {
  // zod 4's .int() caps at Number.MAX_SAFE_INTEGER; zod 3's did not, so
  // these calls succeeded on main and must still (TV-70 review).
  const { client } = await setUp(t);
  for (const name of ["vault_list_items", "vault_ready"]) {
    const result = (await client.callTool({ name, arguments: { offset: 2 ** 60 } })) as ToolResult & {
      structuredContent?: { items: unknown[] };
    };
    assert.equal(result.isError, undefined, `${name}: ${result.content[0]?.text}`);
    assert.deepEqual(result.structuredContent?.items, [], name);
  }
  const { tools } = await client.listTools();
  for (const name of ["vault_list_items", "vault_ready"]) {
    const offset = (tools.find((tool) => tool.name === name)!.inputSchema.properties as Record<string, unknown>).offset;
    assert.deepEqual(offset, { default: 0, type: "integer", minimum: 0 }, name);
  }
});

test("offset still refuses a fraction and a negative", async (t) => {
  const { call } = await setUp(t);
  assert.match(await call("vault_list_items", { offset: 1.5 }), /Invalid input: expected int, received number at offset$/);
  assert.match(await call("vault_ready", { offset: -1 }), /Too small: expected number to be >=0 at offset$/);
});

test("the unknown-argument message is unchanged, word for word", async (t) => {
  const { item, call } = await setUp(t);
  const text = await call("vault_get_item", { key: item.key, bogus: 1 });
  assert.equal(
    text,
    "MCP error -32602: Input validation error: Invalid arguments for tool vault_get_item: " +
      `Unknown argument "bogus". This server (todo-vault ${VERSION}) does not accept it, so nothing was done. ` +
      "If the argument is in the tool's current Args, this server is older than the caller expects: " +
      "rebuild core (npm run build -w packages/core in the checkout the server runs from) and restart the session. " +
      "Otherwise check the spelling against this tool's Args.",
  );
});

test("a missing required argument is named", async (t) => {
  const { call } = await setUp(t);
  assert.match(await call("vault_get_item", {}), /Invalid arguments for tool vault_get_item: .* at key$/);
});

test("a wrongly typed argument is named", async (t) => {
  const { call } = await setUp(t);
  assert.match(await call("vault_get_item", { key: 5 }), /Invalid arguments for tool vault_get_item: .*string.* at key$/);
});

test("a value outside an enum is named, with the allowed values", async (t) => {
  const { item, call } = await setUp(t);
  const text = await call("vault_transition_item", { key: item.key, status: "finished" });
  assert.match(text, / at status$/);
  assert.match(text, /"in_progress"/, "the allowed values are still listed");
});

test("a bad field inside a nested argument is named by its path", async (t) => {
  const { item, call } = await setUp(t);
  const text = await call("vault_link_item", { key: item.key, targets: [{ type: "nope", target: "x" }] });
  assert.match(text, / at targets\[0\]\.type$/);
});

test("a schema's own message still reaches the caller, with its field", async (t) => {
  const { item, call } = await setUp(t);
  // A regex with a message of ours: zod's wording does not enter into it.
  assert.match(await call("vault_get_item", { key: "acme-1" }), /Item keys look like ACME-42 at key$/);
  // A superRefine across two fields, reported through formatZodError.
  assert.equal(
    await call("vault_update_item", { key: item.key, startDate: "2026-12-10", dueDate: "2026-12-01" }),
    "Error: dueDate: Due date 2026-12-01 falls before start date 2026-12-10",
  );
});
