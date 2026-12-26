// TV-97: vault_get_history over real stdio sessions, on real git repositories.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import type { ItemChanges } from "../src/item-changes.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout;

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-history-"));

async function initRepo(dir: string): Promise<void> {
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "The Machine");
  await git(dir, "config", "core.autocrlf", "false");
}

/** A vault in its own repository, with projects SA and OPS. */
async function gitVault(): Promise<Vault> {
  const dir = await tmp();
  await initRepo(dir);
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "SA", name: "Sessions" });
  await vault.createProject({ key: "OPS", name: "Operations" });
  return vault;
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };

async function connect(t: test.TestContext, root: string) {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsx, server],
    env: { ...process.env, VAULT_DIR: root, VAULT_GIT: "1" } as Record<string, string>,
    stderr: "pipe",
  });
  let log = "";
  transport.stderr!.on("data", (chunk) => (log += chunk));
  const client = new Client({ name: "history-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());

  const call = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "vault_get_history", arguments: args })) as ToolResult;
  return {
    client,
    /** The server's log once `text` is in it: stderr is not in step with stdout. */
    logWith: async (text: string): Promise<string> => {
      const deadline = Date.now() + 20_000;
      while (!log.includes(text) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      return log;
    },
    /** The error's text. */
    refused: async (args: Record<string, unknown>): Promise<string> => {
      const result = await call(args);
      assert.equal(result.isError, true, JSON.stringify(result));
      return result.content[0]!.text;
    },
    /** The reply, having checked that a client that reads the text gets the same. */
    history: async (args: Record<string, unknown>): Promise<ItemChanges> => {
      const result = await call(args);
      assert.equal(result.isError, undefined, result.content[0]?.text);
      assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent);
      return result.structuredContent;
    },
  };
}

test("vault_get_history gives each change with its time, commit, and old and new text", async (t) => {
  const vault = await gitVault();
  const started = Math.floor(Date.now() / 1000) * 1000;
  await vault.createItem({ project: "SA", summary: "one", description: "Done when:\n- It works\n- It is fast" });
  await vault.updateItem("SA-1", { description: "Done when:\n- It works\n- It is tested" });
  await vault.updateItem("SA-1", { priority: "high", dueDate: "2026-12-31" });
  await vault.addLink("SA-1", { type: "url", target: "https://a.example", label: "A" });
  await vault.addComment("SA-1", `Reviewed. ${"x".repeat(500)}`, "reviewer");
  const { client, history } = await connect(t, vault.root);

  const reply = await history({ key: "SA-1" });
  const log = (await git(vault.root, "log", "--format=%H %s", "--", "items/SA-1.md")).trim().split("\n");
  assert.equal(log.length, 5);
  assert.deepEqual(reply.changes.map((c) => c.subject), log.map((line) => line.slice(41)));
  reply.changes.forEach((c, i) => assert.ok(log[i]!.startsWith(c.commit) && c.commit.length >= 7));
  for (const { at } of reply.changes) {
    assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(Date.parse(at) >= started && Date.parse(at) <= Date.now(), at);
  }

  assert.deepEqual({ ...reply, changes: [] }, { key: "SA-1", offset: 0, count: 5, changes: [], has_more: false });
  const [comment, link, fields, description, created] = reply.changes.map(({ kind, fields, description }) => ({
    kind,
    fields,
    ...(description ? { description } : {}),
  }));
  const cut = `Reviewed. ${"x".repeat(190)}…`;
  assert.deepEqual(comment, {
    kind: "modified",
    fields: [{ field: "comments", items: [{ op: "added", after: cut, length: 510 }] }],
  });
  assert.deepEqual(link, {
    kind: "modified",
    fields: [{ field: "links", items: [{ op: "added", after: "A — https://a.example" }] }],
  });
  assert.deepEqual(fields, {
    kind: "modified",
    fields: [
      { field: "priority", before: "medium", after: "high" },
      { field: "dueDate", after: "2026-12-31" },
    ],
  });
  assert.deepEqual(description, {
    kind: "modified",
    fields: [],
    description: { added: 1, removed: 1, diff: "- - It is fast\n+ - It is tested" },
  });
  assert.deepEqual(created, { kind: "added", fields: [] });
  assert.doesNotMatch(JSON.stringify(reply), /The Machine/);

  const { tools } = await client.listTools();
  const tool = tools.find((candidate) => candidate.name === "vault_get_history");
  assert.equal(tool?.annotations?.readOnlyHint, true);
});

test("limit and next_offset go through a history, each change once", async (t) => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one" });
  await vault.createItem({ project: "SA", summary: "another" });
  for (let i = 1; i <= 22; i++) await vault.updateItem("SA-1", { summary: `one v${i}` });
  const { history, refused } = await connect(t, vault.root);

  const whole = await history({ key: "SA-1", limit: 100 });
  assert.equal(whole.count, 23);
  assert.equal(whole.has_more, false);

  const byDefault = await history({ key: "SA-1" });
  assert.deepEqual(byDefault.changes, whole.changes.slice(0, 20));
  assert.equal(byDefault.next_offset, 20);

  const paged: ItemChanges["changes"] = [];
  for (let offset: number | undefined = 0; offset !== undefined; ) {
    const page: ItemChanges = await history({ key: "SA-1", limit: 9, offset });
    assert.equal(page.offset, offset);
    paged.push(...page.changes);
    offset = page.next_offset;
  }
  assert.deepEqual(paged, whole.changes);

  const past = await history({ key: "SA-1", offset: 23 });
  assert.deepEqual(past.changes, []);
  assert.match(past.message!, /SA-1 has no changes from offset 23 on/);

  assert.match(await refused({ key: "SA-1", limit: 101 }), /limit/);
});

test("a vault without a history says why, and that is not an error", async (t) => {
  const bare = await Vault.init(await tmp());
  const { history } = await connect(t, bare.root);
  assert.deepEqual(await history({ key: "SA-1" }), {
    key: "SA-1",
    noHistory: "not-a-repo",
    message: "This vault is not in a git repository, so it keeps no history of changes.",
  });

  // The same server, once the folder is a repository, but an empty one.
  await initRepo(bare.root);
  assert.deepEqual(await history({ key: "SA-1" }), {
    key: "SA-1",
    noHistory: "no-commits",
    message: "Nothing has been committed in this vault's git repository yet, so there is no history of changes.",
  });
});

test("an item is found after the trash and under a new key", async (t) => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "trashed" });
  await vault.deleteItem("SA-1");
  await vault.createItem({ project: "SA", summary: "moved" });
  await vault.moveItemsToProject("SA-2", "OPS");
  await vault.updateItem("OPS-1", { priority: "low" });
  const { history } = await connect(t, vault.root);

  const [trashed, created] = (await history({ key: "SA-1" })).changes;
  assert.equal(trashed!.kind, "trashed");
  assert.equal(trashed!.from, "items/SA-1.md");
  assert.match(trashed!.to!, /^\.trash\/items\/SA-1-.*\.md$/);
  assert.equal(created!.kind, "added");

  const moved = (await history({ key: "OPS-1" })).changes;
  assert.deepEqual(moved.map((c) => c.kind), ["modified", "renamed", "added"]);
  assert.equal(moved[1]!.from, "items/SA-2.md");
  assert.equal(moved[1]!.to, "items/OPS-1.md");
  assert.deepEqual(moved[1]!.fields[0], { field: "key", before: "SA-2", after: "OPS-1" });

  // The key it had before knows the item up to when it lost that key.
  assert.deepEqual((await history({ key: "SA-2" })).changes, moved.slice(1));
});

test("an item no commit has, one that is ignored, and a key that names nothing are told apart", async (t) => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one" });
  const { history, refused, logWith } = await connect(t, vault.root);

  // Written after the server started, by something that does not commit.
  const uncommitted = await Vault.open(vault.root);
  await uncommitted.load();
  await uncommitted.createItem({ project: "SA", summary: "two" });
  const file = uncommitted.itemPath("SA-2");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("---\n", "---\ndueDtae: 2026-12-31\n"));
  const reply = await history({ key: "SA-2" });
  assert.deepEqual(reply.changes, []);
  assert.equal(reply.has_more, false);
  assert.match(reply.message!, /SA-2 is in the vault, but no commit has its file yet/);
  // Its load goes through the server's own, which logs what the load noticed.
  assert.match(await logWith("dueDtae"), /notice: .*SA-2\.md: field\(s\) this build does not know: dueDtae/);

  assert.match(await refused({ key: "SA-99" }), /No item with key SA-99/);

  const top = await tmp();
  await initRepo(top);
  await fs.writeFile(path.join(top, ".gitignore"), "/vault/\n");
  await git(top, "add", "-A");
  await git(top, "commit", "-qm", "Ignore the vault");
  const ignored = await Vault.init(path.join(top, "vault"));
  await ignored.createProject({ key: "SA", name: "Sessions" });
  await ignored.createItem({ project: "SA", summary: "one" });
  const inside = await connect(t, ignored.root);
  assert.match((await inside.history({ key: "SA-1" })).message!, /repository this vault is in ignores it/);
});

test("a history that cannot be read is an error with git's reason", async (t) => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one" });
  const { history, refused } = await connect(t, vault.root);
  assert.equal((await history({ key: "SA-1" })).count, 1);

  const ref = (await git(vault.root, "symbolic-ref", "HEAD")).trim();
  await fs.writeFile(path.join(vault.root, ".git", ref), `${"12".repeat(20)}\n`);
  assert.match(await refused({ key: "SA-1" }), /This vault's history could not be read: fatal: bad object HEAD/);
});

test("a file deleted and added again by hand is where a line can be lost unseen, and the tool says so", async (t) => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one", description: "Kept\nLost" });
  const file = vault.itemPath("SA-1");
  const text = await fs.readFile(file, "utf8");
  await fs.rm(file);
  await git(vault.root, "commit", "-qam", "Remove it");
  await fs.writeFile(file, text.replace("Lost", "Other"));
  await git(vault.root, "add", "-A");
  await git(vault.root, "commit", "-qm", "Put it back");
  const { client, history } = await connect(t, vault.root);

  const reply = await history({ key: "SA-1" });
  assert.deepEqual(reply.changes.map((c) => c.kind), ["added", "deleted", "added"]);
  assert.doesNotMatch(JSON.stringify(reply), /Lost|unparsed/);

  const { tools } = await client.listTools();
  const description = tools.find((tool) => tool.name === "vault_get_history")!.description!;
  assert.match(description, /more than one 'added' change/);
  assert.match(description, /in the trash or gone/);
});
