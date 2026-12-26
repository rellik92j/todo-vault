import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
 * vault_plan_jira_push over a real stdio session, on a vault bigger than one
 * listItems page. The page size was the tool's own, not buildPushPlan's, so
 * only a call through the server shows it (TV-102).
 */
test("vault_plan_jira_push plans every matching item, past listItems' page size", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-jira-plan-"));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const first = await setup.createItem({ project: "ACME", summary: "Item 1" });
  await fs.writeFile(path.join(root, "jira-map.yaml"), "jiraProjectKey: ENG\nissueTypes: {}\n");

  // Copies of the first item's file, since hundreds of createItem calls would
  // each take the write lock. 560 are open and 60 closed.
  const seed = await fs.readFile(setup.itemPath(first.key), "utf8");
  const total = 620;
  const open = 560;
  for (let n = 2; n <= total; n += 1) {
    const text = seed
      .replace(/^key: .*$/m, `key: ACME-${n}`)
      .replace(/^id: .*$/m, `id: ${randomUUID()}`)
      .replace(/^summary: .*$/m, `summary: Item ${n}`)
      .replace(/^status: .*$/m, `status: ${n <= open ? "todo" : "done"}`);
    await fs.writeFile(path.join(root, "items", `ACME-${n}.md`), text);
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      createRequire(import.meta.url).resolve("tsx/cli"),
      fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url)),
    ],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "jira-plan-test", version: "0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const planned = async (args: Record<string, unknown>) => {
    // The client gives up after 60 s by default. This takes about 9 s alone, but
    // the files of a full run compete for the machine and it has gone past 60
    // (TV-104).
    const result = (await client.callTool({ name: "vault_plan_jira_push", arguments: args }, undefined, {
      timeout: 300_000,
    })) as {
      isError?: boolean;
      structuredContent?: any;
      content: Array<{ text: string }>;
    };
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return new Set((result.structuredContent.drafts as Array<{ localKey: string }>).map((d) => d.localKey));
  };

  assert.equal((await planned({ project: "ACME" })).size, open);
  const everything = await planned({ includeDone: true });
  assert.equal(everything.size, total);
  assert.ok(everything.has(`ACME-${total}`));
});
