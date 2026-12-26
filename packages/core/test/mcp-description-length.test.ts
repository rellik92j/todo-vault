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
 * Where Claude Code cuts the description of a tool it loads upfront. The end
 * is dropped, and neither the model nor the server is told. It was 2,048
 * before v2.1.296, and is 16,384 for a tool loaded through tool search.
 */
const DESCRIPTION_LIMIT = 4096;

test("no tool description is long enough for Claude Code to cut (TV-155)", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-description-length-"));
  await Vault.init(root);
  // Read over tools/list, not from the source: the descriptions are templates,
  // so only what a client receives has its final length.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      createRequire(import.meta.url).resolve("tsx/cli"),
      fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url)),
    ],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "description-length-test", version: "0" });
  t.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "vault_list_items"), "the tools were listed");
  const tooLong = tools
    .map(({ name, description = "" }) => ({ name, length: description.length }))
    .filter(({ length }) => length > DESCRIPTION_LIMIT)
    .map(({ name, length }) => `${name}: ${length} characters`);
  assert.deepEqual(tooLong, [], `Claude Code cuts a tool description at ${DESCRIPTION_LIMIT} characters; shorten these`);
});
