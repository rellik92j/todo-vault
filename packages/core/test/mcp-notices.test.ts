import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

/**
 * load()'s notices reach the MCP server's stderr, once each while they stand,
 * and never a tool result (TV-100), over a real stdio session.
 */
async function connect(t: TestContext, root: string, preload?: string) {
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const imports = ["tsx", ...(preload ? [new URL(preload, import.meta.url).href] : [])];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...imports.flatMap((i) => ["--import", i]), server],
    cwd: path.dirname(server),
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "pipe",
  });
  let log = "";
  transport.stderr!.on("data", (chunk) => (log += chunk));
  const client = new Client({ name: "notices-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());

  const noticeLines = () => log.split("\n").filter((l) => l.startsWith("  notice: "));
  return {
    /** Closes our end of the server's stderr, as a client that wants no log may. */
    closeLog: () => (transport as unknown as { _process: ChildProcess })._process.stderr!.destroy(),
    /** A list call's result, whole, to compare one with another. */
    list: async () => {
      const result = await client.callTool({ name: "vault_list_items", arguments: {} });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result;
    },
    /** The log's notice lines once there are `count`: stderr is not in step with stdout. */
    notices: async (count: number) => {
      const deadline = Date.now() + 20_000;
      while (noticeLines().length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return noticeLines();
    },
  };
}

async function vaultWithAnItem() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-notices-"));
  const vault = await Vault.init(root);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  const { key } = await vault.createItem({ project: "ACME", summary: "First" });
  return { root, file: vault.itemPath(key) };
}

test("a notice is logged when a tool call's load first gives it, and again only once it has gone and come back", async (t) => {
  const { root, file } = await vaultWithAnItem();
  const clean = await fs.readFile(file, "utf8");
  const misspelled = clean.replace("---\n", "---\ndueDtae: 2026-12-31\n");
  assert.notEqual(misspelled, clean);
  const { list, notices } = await connect(t, root);
  const before = await list();
  assert.deepEqual(await notices(0), []);

  await fs.writeFile(file, misspelled);
  for (let i = 0; i < 3; i++) assert.deepEqual(await list(), before, "the tool result is as it was");

  await fs.writeFile(file, clean);
  await list();
  await fs.writeFile(file, misspelled);
  await list();
  const logged = await notices(2);
  assert.equal(logged.length, 2, `one line each time it appeared, not one per call: ${logged.join("\n")}`);
  for (const line of logged) assert.match(line, /ACME-1\.md: field\(s\) this build does not know: dueDtae$/);
});

test("a notice that stands when the server starts is logged once", async (t) => {
  const { root, file } = await vaultWithAnItem();
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("---\n", "---\ndueDtae: 2026-12-31\n"));
  const { list, notices } = await connect(t, root);
  await list();
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("dueDtae", "dueDaet"));
  await list();
  const logged = await notices(2);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /dueDtae$/);
  assert.match(logged[1], /dueDaet$/, "a new notice is still logged");
});

test("a notice does not end a server whose client has closed its stderr", async (t) => {
  const { root, file } = await vaultWithAnItem();
  const { list, closeLog } = await connect(t, root);
  const before = await list();
  closeLog();
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("---\n", "---\ndueDtae: 2026-12-31\n"));
  for (let i = 0; i < 3; i++) assert.deepEqual(await list(), before);
});

test("a tool call whose load could not take the write lock says so in the log, not in its result", async (t) => {
  const { root } = await vaultWithAnItem();
  const { list, notices } = await connect(t, root, "./overlapped-load-preload.ts");
  await list();
  await fs.writeFile(path.join(root, "overlap-next-load"), "");
  const result = await list();
  const logged = await notices(1);
  assert.equal(logged.length, 1);
  assert.match(
    logged[0],
    /notice: \.write-lock: could not take the write lock \(it could not be created: EPERM\), so 1 item\(s\)/,
  );
  assert.doesNotMatch(JSON.stringify(result), /notice|write lock/);
  await list();
  assert.equal((await notices(1)).length, 1, "the next load has none to log");
});
