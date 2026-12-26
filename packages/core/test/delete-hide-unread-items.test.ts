// TV-122: an item file that could not be read is not in the index, so trashing
// an item left an unreadable child behind, and a project could be hidden while
// it held open work in one, both without a word.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

const BROKEN = "---\nthis: [is not valid\n---\n";
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const source = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));

/** ACME-1, an epic with the task ACME-2 under it, then the epic ACME-3 on its own, and OPS-1. */
async function twoProjects(): Promise<Vault> {
  const vault = await Vault.init(await fs.mkdtemp(path.join(os.tmpdir(), "vault-delete-unread-")));
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  await vault.createItem({ project: "ACME", summary: "Child", parent: "ACME-1" });
  await vault.createItem({ project: "ACME", type: "epic", summary: "Other epic" });
  await vault.createItem({ project: "OPS", summary: "Outside" });
  return vault;
}

const itemFile = (vault: Vault, name: string) => path.join(vault.root, "items", name);

async function edit(vault: Vault, name: string, from: string | RegExp, to: string): Promise<void> {
  const text = await fs.readFile(itemFile(vault, name), "utf8");
  const next = text.replace(from, to);
  assert.notEqual(next, text);
  await fs.writeFile(itemFile(vault, name), next);
}

/** Every file in the vault, by path, with its text. */
async function filesOf(vault: Vault): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(vault.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(vault.root, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

/** Fail reads of `name` with EACCES, the first `times` times. */
function deny(t: TestContext, vault: Vault, name: string, times = Infinity): () => void {
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let left = times;
  const mocked = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === itemFile(vault, name) && left-- > 0) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return stop;
}

async function refuses(vault: Vault, op: () => Promise<unknown>, ...expected: RegExp[]): Promise<void> {
  const before = await filesOf(vault);
  await assert.rejects(op(), (err: Error) => {
    assert.match(err.message, /and nothing was changed/);
    // The desktop app offers a cascade for this phrase, which would be refused too.
    assert.doesNotMatch(err.message, /beneath it/);
    for (const pattern of expected) assert.match(err.message, pattern);
    return true;
  });
  assert.deepEqual(await filesOf(vault), before);
}

const names = (files: string[] | undefined) => files?.map((line) => line.split(":")[0]).sort();

// -------------------------------------------------------- trashing an item

test("trashing an item refuses while a child cannot be read, with cascade or without", async (t) => {
  const vault = await twoProjects();
  // A second, readable child, so that the refusal is seen to come before the one for children.
  await vault.createItem({ project: "ACME", summary: "Healthy child", parent: "ACME-1" });
  const good = await fs.readFile(itemFile(vault, "ACME-2.md"), "utf8");
  for (const text of [good.replace("status: todo", "status: nonsense"), BROKEN, "", undefined]) {
    if (text !== undefined) await fs.writeFile(itemFile(vault, "ACME-2.md"), text);
    for (const cascade of [false, true]) {
      if (text !== undefined) {
        await refuses(vault, () => vault.deleteItem("ACME-1", { cascade }), /^ACME-1 was not trashed/, /^items\/ACME-2\.md: ./m);
        continue;
      }
      const stop = deny(t, vault, "ACME-2.md");
      await assert.rejects(vault.deleteItem("ACME-1", { cascade }), /^items\/ACME-2\.md: EACCES/m);
      stop();
    }
  }

  await fs.writeFile(itemFile(vault, "ACME-2.md"), good);
  const trashed = await vault.deleteItem("ACME-1", { cascade: true });
  assert.deepEqual(trashed.map((r) => r.key).sort(), ["ACME-1", "ACME-2", "ACME-4"]);
});

test("a cascade refuses for an unreadable child of an item further down", async () => {
  const vault = await twoProjects();
  await vault.createItem({ project: "ACME", type: "subtask", summary: "Step", parent: "ACME-2" });
  await edit(vault, "ACME-4.md", "status: todo", "status: nonsense");
  await refuses(vault, () => vault.deleteItem("ACME-1", { cascade: true }), /^items\/ACME-4\.md: status: /m);
});

test("a child that could not be opened only for a moment says to try again", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  deny(t, vault, "ACME-2.md", 1);
  await assert.rejects(vault.deleteItem("ACME-1"), /^items\/ACME-2\.md: .*so try again$/m);
  assert.deepEqual(await filesOf(vault), before);
  await assert.rejects(vault.deleteItem("ACME-1"), /beneath it: ACME-2/);
});

test("an unreadable file that shows another parent, or none, does not stop a delete", async () => {
  const vault = await twoProjects();
  await edit(vault, "ACME-2.md", "status: todo", "status: nonsense");
  let files: string[] | undefined;
  const onPassedOver = (f: string[]) => (files = f);
  await vault.deleteItem("ACME-3", { onPassedOver });
  await edit(vault, "ACME-2.md", "parent: ACME-1\n", "");
  await vault.deleteItem("ACME-1", { onPassedOver });
  assert.equal(files, undefined);
});

test("a subtask is trashed past any broken file, since nothing can be under it", async () => {
  const vault = await twoProjects();
  await vault.createItem({ project: "ACME", type: "subtask", summary: "Step", parent: "ACME-2" });
  await fs.writeFile(itemFile(vault, "ACME-3.md"), BROKEN);
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);
  await vault.deleteItem("ACME-4", { onPassedOver: () => assert.fail("nothing to name") });
});

test("a broken file elsewhere stops a delete only if it names the item as its parent", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "OPS-7.md"), "---\nkey: OPS-7\nparent: ACME-3\nthis: [is not valid\n---\n");
  await refuses(vault, () => vault.deleteItem("ACME-3"), /^items\/OPS-7\.md: ./m);

  // Whose child each of these is cannot be told, except the last, which says that it has no parent.
  await fs.writeFile(itemFile(vault, "OPS-7.md"), "---\nkey: OPS-7\nparent: the epic\nthis: [is not valid\n---\n");
  await fs.writeFile(itemFile(vault, "OPS-8.md"), "");
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);
  await fs.writeFile(itemFile(vault, "OPS-9.md"), "---\nkey: OPS-9\nthis: [is not valid\n---\n");
  let files: string[] | undefined;
  await vault.deleteItem("ACME-3", { onPassedOver: (f) => (files = f) });
  assert.deepEqual(names(files), ["items/OPS-7.md", "items/OPS-8.md", "items/my note.md"]);
});

test("a parent given as a list is not clear, so it stops a delete and a move in its project", async () => {
  for (const list of ["parent: [ACME-1]", "parent:\n  - ACME-1"]) {
    const vault = await twoProjects();
    await edit(vault, "ACME-2.md", "parent: ACME-1", list);
    for (const cascade of [false, true]) {
      await refuses(vault, () => vault.deleteItem("ACME-1", { cascade }), /^items\/ACME-2\.md: parent: /m);
    }
    await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), /^items\/ACME-2\.md: parent: /m);
  }
});

test("a delete names a broken file elsewhere whose parent line is not recognised", async () => {
  const shapes: Array<[string, boolean]> = [
    ["parent: [ACME-3]\nstatus: todo", true],
    ["  parent: ACME-3\nthis: [is not valid", true],
    ['"parent": ACME-3\nthis: [is not valid', true],
    ["parent:\n  ACME-3\nthis: [is not valid", true],
    // Another item, though its key starts the same.
    ["  parent: ACME-33\nthis: [is not valid", false],
    // Readable enough to show that it is only a dependency.
    ["dependsOn: [ACME-3]\nstatus: todo", false],
  ];
  for (const [lines, named] of shapes) {
    const vault = await twoProjects();
    await fs.writeFile(itemFile(vault, "OPS-9.md"), `---\nkey: OPS-9\n${lines}\n---\n`);
    let files: string[] | undefined;
    await vault.deleteItem("ACME-3", { onPassedOver: (f) => (files = f) });
    assert.deepEqual(names(files), named ? ["items/OPS-9.md"] : undefined, lines);
  }
});

// -------------------------------------------------------- hiding a project

test("hiding a project refuses while it has an unreadable item that may be open", async (t) => {
  const vault = await twoProjects();
  const good = await fs.readFile(itemFile(vault, "OPS-1.md"), "utf8");
  for (const text of [
    good.replace("type: task", "type: nonsense"),
    good.replace("status: todo", "status: nonsense"),
    BROKEN,
    "",
  ]) {
    await fs.writeFile(itemFile(vault, "OPS-1.md"), text);
    await refuses(vault, () => vault.hideProject("OPS"), /^Project OPS was not hidden/, /^items\/OPS-1\.md: ./m);
  }
  await fs.writeFile(itemFile(vault, "OPS-1.md"), good.replace("status: todo", "status: done"));
  const stop = deny(t, vault, "OPS-1.md");
  await assert.rejects(vault.hideProject("OPS"), /^items\/OPS-1\.md: EACCES/m);
  stop();
  assert.equal((await vault.hideProject("OPS")).status, "archived");
});

test("an unreadable item that still says it is closed does not stop a hide", async () => {
  for (const status of ["done", "disregard"]) {
    const vault = await twoProjects();
    await edit(vault, "OPS-1.md", "status: todo", `status: ${status}\nestimate: lots`);
    await fs.writeFile(itemFile(vault, "ACME-2.md"), BROKEN);
    const hidden = await vault.hideProject("OPS", { onPassedOver: () => assert.fail("nothing to name") });
    assert.equal(hidden.status, "archived");
  }
});

test("a hide names the unreadable files that show no project", async () => {
  const vault = await twoProjects();
  await vault.deleteItem("OPS-1");
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);
  let files: string[] | undefined;
  await vault.hideProject("OPS", { onPassedOver: (f) => (files = f) });
  assert.deepEqual(names(files), ["items/my note.md"]);
});

// ------------------------------------------------------------- MCP and CLI

test("the MCP tools and the CLI pass on what was passed over", async (t) => {
  const vault = await twoProjects();
  await vault.createItem({ project: "ACME", summary: "Another" });
  await vault.createProject({ key: "OLD", name: "Old" });
  await vault.createProject({ key: "OLDER", name: "Older" });
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);

  const client = new Client({ name: "passed-over-test", version: "0" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [tsx, source("mcp-server.ts")],
      env: { ...process.env, VAULT_DIR: vault.root } as Record<string, string>,
      stderr: "ignore",
    }),
  );
  for (const [name, args] of [
    ["vault_delete_item", { key: "OPS-1" }],
    ["vault_hide_project", { key: "OLD" }],
  ] as const) {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: { passedOver?: string[] };
      content: Array<{ text: string }>;
    };
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.match(result.structuredContent?.passedOver?.[0] ?? "", /^items\/my note\.md: ./, name);
  }

  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [tsx, source("cli.ts"), ...args, "--vault", vault.root]);
  assert.match((await cli("project", "hide", "OLDER")).stdout, /may be open work in this project:\n {2}items\/my note\.md: /);
  assert.match((await cli("delete", "ACME-4")).stdout, /may be a child of what was trashed:\n {2}items\/my note\.md: /);
  // Beside the JSON, not in it.
  const { stdout, stderr } = await cli("delete", "ACME-3", "--json");
  assert.equal(JSON.parse(stdout)[0].key, "ACME-3");
  assert.match(stderr, /items\/my note\.md: /);
});
