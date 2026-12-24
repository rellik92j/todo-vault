// TV-105: load() reads again only the files whose stat has changed. These tests
// count file reads rather than time, and most of the rest is about the ways a
// stat can be wrong: a missed change would show an item as it no longer is.

import assert from "node:assert/strict";
import { promises as fs, type BigIntStats } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { listEveryItem } from "../src/every-item.js";
import { itemDependencies } from "../src/item-dependencies.js";
import { isNetworkPath, RECENT_MS, stampOf } from "../src/load-cache.js";
import { sessionStart } from "../src/session-start.js";
import { Vault } from "../src/vault.js";

const HOUR = 3_600_000;

/** Items ACME-1 to ACME-<n>, and a Vault that has loaded them. */
async function vaultOf(n: number): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-load-cache-"));
  const seed = await Vault.init(dir);
  await seed.createProject({ key: "ACME", name: "Acme" });
  for (let i = 1; i <= n; i++) await seed.createItem({ project: "ACME", summary: `Item ${i}` });
  return Vault.open(dir);
}

/**
 * Move this process's clock on, so that files just written count as settled.
 * Their ctime cannot be set back, so the clock has to be what moves.
 */
function later(t: TestContext, byMs = HOUR): void {
  const real = Date.now.bind(Date);
  const now = mock.method(Date, "now", () => real() + byMs);
  t.after(() => now.mock.restore());
}

/** The names of the item files (or those in `dir`) read since the last call. */
function countReads(t: TestContext, vault: Vault, dir = vault.itemsDir): () => string[] {
  let names: string[] = [];
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const read = mock.method(fs, "readFile", async (...args: unknown[]) => {
    const file = String(args[0]);
    if (path.dirname(file) === dir) names.push(path.basename(file));
    return real(...args);
  });
  t.after(() => read.mock.restore());
  return () => {
    const seen = names.sort();
    names = [];
    return seen;
  };
}

/** Make every stat of one file answer with what it is now, whatever happens to the file. */
async function freezeStat(t: TestContext, file: string): Promise<void> {
  const frozen = await fs.stat(file, { bigint: true });
  replaceStat(t, file, () => frozen);
}

function replaceStat(t: TestContext, file: string, change: (stat: BigIntStats) => BigIntStats): void {
  const real = fs.stat.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const stat = mock.method(fs, "stat", async (...args: unknown[]) => {
    const answer = await real(...args);
    return String(args[0]) === file ? change(answer as BigIntStats) : answer;
  });
  t.after(() => stat.mock.restore());
}

function statWith(stat: BigIntStats, over: Partial<BigIntStats>): BigIntStats {
  return Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as BigIntStats, stat, over);
}

async function rewrite(file: string, from: string, to: string): Promise<void> {
  const text = await fs.readFile(file, "utf8");
  assert.ok(text.includes(from), `${file} has ${from}`);
  await fs.writeFile(file, text.replace(from, to));
}

test("a load reads only the files that changed since the last one", async (t) => {
  const vault = await vaultOf(5);
  later(t);
  await vault.load();
  const reads = countReads(t, vault);

  await vault.load();
  assert.deepEqual(reads(), [], "nothing changed, so nothing is read");

  const other = await Vault.open(vault.root);
  reads();
  await other.updateItem("ACME-3", { summary: "Changed" });
  await other.createItem({ project: "ACME", summary: "Item 6" });
  await other.deleteItem("ACME-1");
  reads();

  const found = await vault.load();
  assert.deepEqual(reads(), ["ACME-3.md", "ACME-6.md"]);
  assert.equal(vault.getItem("ACME-3").summary, "Changed");
  assert.equal(vault.getItem("ACME-6").summary, "Item 6");
  assert.equal(vault.hasItem("ACME-1"), false, "a deleted item leaves the index");
  assert.equal(found.items, 5);
  assert.deepEqual(vault.lastLoad, found);
});

test("a first load, and a full one, read every file once", async (t) => {
  const vault = await vaultOf(4);
  later(t);
  const reads = countReads(t, vault);
  const all = ["ACME-1.md", "ACME-2.md", "ACME-3.md", "ACME-4.md"];
  await Vault.open(vault.root);
  assert.deepEqual(reads(), all);
  await vault.load({ full: true });
  assert.deepEqual(reads(), all);
  await vault.load();
  assert.deepEqual(reads(), [], "a full load keeps what it read for the next one");
});

/** A whole second, since utimes() cannot put back the fraction a real mtime has. */
const SET_MTIME = new Date("2026-01-01T00:00:00Z");

// "Item 1" to "Item X" leaves the size alone in each of these.
const SAME_SIZE: Array<[string, (file: string) => Promise<void>]> = [
  ["in place", (file) => rewrite(file, "Item 1", "Item X")],
  [
    "in place, with the mtime put back",
    async (file) => {
      await rewrite(file, "Item 1", "Item X");
      await fs.utimes(file, SET_MTIME, SET_MTIME);
    },
  ],
  [
    "by a rename over it, with the mtime put back",
    async (file) => {
      await fs.copyFile(file, `${file}.new`);
      await rewrite(`${file}.new`, "Item 1", "Item X");
      await fs.utimes(`${file}.new`, SET_MTIME, SET_MTIME);
      await fs.rename(`${file}.new`, file);
    },
  ],
];

for (const [how, change] of SAME_SIZE) {
  test(`a file changed without its size changing is read again: ${how}`, async (t) => {
    const vault = await vaultOf(2);
    later(t);
    const file = vault.itemPath("ACME-1");
    await fs.utimes(file, SET_MTIME, SET_MTIME);
    await vault.load();
    const before = await fs.stat(file, { bigint: true });
    await change(file);
    const after = await fs.stat(file, { bigint: true });
    assert.equal(after.size, before.size);
    if (how.includes("put back")) assert.equal(after.mtimeNs, before.mtimeNs, "only the inode or ctime can tell");

    await vault.load();
    assert.equal(vault.getItem("ACME-1").summary, "Item X");
  });
}

test("a file changed a moment ago is read even when its stat is exactly as it was", async (t) => {
  // No later(): the file is recent. Two writes in one tick of the file
  // system's clock leave the same stat, which freezeStat makes certain.
  const vault = await vaultOf(1);
  const file = vault.itemPath("ACME-1");
  await freezeStat(t, file);
  await vault.load();
  await rewrite(file, "Item 1", "Item X");
  await vault.load();
  assert.equal(vault.getItem("ACME-1").summary, "Item X");
});

test("a file written while a load is reading it is read again by the next one", async (t) => {
  const vault = await vaultOf(1);
  later(t);
  const file = vault.itemPath("ACME-1");
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let written = false;
  const read = mock.method(fs, "readFile", async (...args: unknown[]) => {
    const text = await real(...args);
    if (String(args[0]) === file && !written) {
      written = true;
      await fs.writeFile(file, String(text).replace("Item 1", "Item X"));
    }
    return text;
  });
  t.after(() => read.mock.restore());

  await vault.load({ full: true });
  assert.equal(vault.getItem("ACME-1").summary, "Item 1", "this load read it before the write");
  await vault.load();
  assert.equal(vault.getItem("ACME-1").summary, "Item X");
});

test("a file dated in the future is read every time", async (t) => {
  const vault = await vaultOf(2);
  later(t);
  const ahead = new Date(Date.now() + HOUR);
  await fs.utimes(vault.itemPath("ACME-2"), ahead, ahead);
  await vault.load();
  const reads = countReads(t, vault);
  await vault.load();
  await vault.load();
  assert.deepEqual(reads(), ["ACME-2.md", "ACME-2.md"]);
});

// 1601 is where Windows counts from, so a time it does not have can come out as that.
const YEAR_1601_NS = -11_644_473_600_000_000_000n;
for (const missing of [{ ino: 0n }, { ctimeNs: 0n }, { ctimeNs: YEAR_1601_NS }]) {
  const [field, value] = Object.entries(missing)[0];
  test(`a file whose stat has no ${field} (${value}) is read every time`, async (t) => {
    const vault = await vaultOf(2);
    later(t);
    replaceStat(t, vault.itemPath("ACME-1"), (stat) => statWith(stat, missing));
    await vault.load();
    const reads = countReads(t, vault);
    await vault.load();
    assert.deepEqual(reads(), ["ACME-1.md"]);
  });
}

test("a stamp needs both times to be older than the recent window", async () => {
  const vault = await vaultOf(1);
  const stat = await fs.stat(vault.itemPath("ACME-1"), { bigint: true });
  const now = 1_800_000_000_000;
  const at = (ms: number): bigint => BigInt(ms) * 1_000_000n;
  const old = at(now - RECENT_MS);
  const recent = old + 1n;
  assert.ok(stampOf(statWith(stat, { mtimeNs: old, ctimeNs: old }), now));
  assert.equal(stampOf(statWith(stat, { mtimeNs: recent, ctimeNs: old }), now), undefined);
  assert.equal(stampOf(statWith(stat, { mtimeNs: old, ctimeNs: recent }), now), undefined);
});

test("a network path is known in each way Windows writes one", () => {
  for (const real of ["\\\\server\\share\\vault", "\\\\?\\UNC\\server\\share", "\\\\.\\unc\\server\\share"]) {
    assert.equal(isNetworkPath(real), true, real);
  }
  for (const real of ["C:\\Users\\me\\vault", "\\\\?\\C:\\Users\\me\\vault", "/home/me/vault"]) {
    assert.equal(isNetworkPath(real), false, real);
  }
});

test("a vault on a network path reads every file on every load", async (t) => {
  const { root } = await vaultOf(2);
  later(t);
  const realpath = mock.method(fs, "realpath", async () => "\\\\server\\share\\vault");
  t.after(() => realpath.mock.restore());
  const vault = await Vault.open(root);
  const reads = countReads(t, vault);
  await vault.load();
  assert.deepEqual(reads(), ["ACME-1.md", "ACME-2.md"]);
});

for (const folder of ["items", "projects"] as const) {
  test(`a ${folder}/ that is a link to a network path is read in full on every load`, async (t) => {
    const vault = await vaultOf(2);
    later(t);
    await vault.load();
    const linked = folder === "items" ? vault.itemsDir : vault.projectsDir;
    const real = fs.realpath.bind(fs) as (...args: unknown[]) => Promise<string>;
    const realpath = mock.method(fs, "realpath", async (...args: unknown[]) =>
      String(args[0]) === linked ? `\\\\server\\share\\${folder}` : real(...args),
    );
    t.after(() => realpath.mock.restore());
    const itemReads = countReads(t, vault);
    const projectReads = countReads(t, vault, vault.projectsDir);
    await vault.load();
    // The other folder is on this machine, so its files still go by their stat.
    assert.deepEqual(itemReads(), folder === "items" ? ["ACME-1.md", "ACME-2.md"] : []);
    assert.deepEqual(projectReads(), folder === "projects" ? ["ACME.md"] : []);
  });
}

test("a folder that was missing at the first load does not leave every later one reading everything", async (t) => {
  const { root, projectsDir } = await vaultOf(2);
  const aside = `${projectsDir}-aside`;
  await fs.rename(projectsDir, aside);
  later(t);
  const vault = await Vault.open(root);
  assert.deepEqual([vault.lastLoad.items, vault.lastLoad.projects, vault.lastLoad.errors], [2, 0, []]);
  await fs.rename(aside, projectsDir);
  const itemReads = countReads(t, vault);
  const projectReads = countReads(t, vault, projectsDir);
  await vault.load();
  assert.deepEqual([itemReads(), projectReads()], [[], ["ACME.md"]]);
  await vault.load();
  assert.deepEqual([itemReads(), projectReads()], [[], []]);
});

test("a file that will not parse is reported by every load, and never shown as it was before", async (t) => {
  const vault = await vaultOf(2);
  later(t);
  await vault.load();
  const file = vault.itemPath("ACME-1");
  const good = await fs.readFile(file, "utf8");
  await fs.writeFile(file, "---\nthis: [is not valid\n---\n");

  for (let n = 1; n <= 3; n++) {
    const { errors } = await vault.load();
    assert.equal(errors.length, 1, `load ${n}`);
    assert.match(errors[0], /^items[\\/]ACME-1\.md: /);
    assert.equal(vault.hasItem("ACME-1"), false);
  }
  await fs.writeFile(file, good);
  assert.deepEqual((await vault.load()).errors, []);
  assert.equal(vault.getItem("ACME-1").summary, "Item 1");
});

test("a file that could not be opened is tried again by the next load", async (t) => {
  const vault = await vaultOf(2);
  later(t);
  const file = vault.itemPath("ACME-1");
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const read = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === file) throw Object.assign(new Error("EBUSY: busy"), { code: "EBUSY" });
    return real(...args);
  });
  t.after(() => read.mock.restore());
  assert.match((await vault.load({ full: true })).errors[0], /ACME-1\.md: EBUSY/);
  read.mock.restore();
  assert.deepEqual((await vault.load()).errors, []);
  assert.equal(vault.getItem("ACME-1").summary, "Item 1");
});

test("a notice about a field this build does not know is repeated by a load that reads nothing", async (t) => {
  const vault = await vaultOf(1);
  await rewrite(vault.itemPath("ACME-1"), "summary: Item 1", "summary: Item 1\nfutureField: yes");
  later(t);
  const first = await vault.load();
  const reads = countReads(t, vault);
  const second = await vault.load();
  assert.deepEqual(reads(), []);
  assert.match(first.notices[0], /ACME-1\.md: field\(s\) this build does not know: futureField/);
  assert.deepEqual(second.notices, first.notices);
});

test("of two files declaring one key, the later in the folder wins whichever was read", async (t) => {
  const vault = await vaultOf(2);
  const copy = path.join(vault.itemsDir, "ACME-1-copy.md");
  await fs.copyFile(vault.itemPath("ACME-1"), copy);
  await rewrite(copy, "Item 1", "The copy");
  const names = (await fs.readdir(vault.itemsDir)).filter((n) => n.startsWith("ACME-1"));
  const winner = names.at(-1) === "ACME-1.md" ? "Item 1" : "The copy";
  later(t);
  await vault.load();
  assert.equal(vault.getItem("ACME-1").summary, winner);

  // Now only the losing file is read. It must still lose.
  const loser = path.join(vault.itemsDir, names[0]);
  await fs.writeFile(loser, await fs.readFile(loser, "utf8"));
  await vault.load();
  assert.equal(vault.getItem("ACME-1").summary, winner);
});

// The rule that matters most: what a stat says never reaches a write.
test("a write keeps another process's change that load() was made to miss", async (t) => {
  const vault = await vaultOf(3);
  await vault.createProject({ key: "OPS", name: "Operations" });
  later(t);
  await vault.load();
  const other = await Vault.open(vault.root);
  for (const key of ["ACME-1", "ACME-2", "ACME-3"]) await freezeStat(t, vault.itemPath(key));
  await freezeStat(t, vault.projectPath("ACME"));

  await other.addComment("ACME-1", "Theirs");
  await other.addComment("ACME-2", "Theirs");
  await other.addLink("ACME-3", { type: "item", target: "ACME-2" });
  await other.updateProject("ACME", { lead: "Theirs" });
  await vault.load();
  assert.equal(vault.getItem("ACME-1").comments.length, 0, "the load did miss it, so the writes below prove something");

  assert.equal((await vault.updateItem("ACME-1", { priority: "high" })).comments[0].body, "Theirs");
  assert.equal((await vault.updateProject("ACME", { name: "Acme Ltd" })).lead, "Theirs");
  const { rekeyed } = await vault.moveItemsToProject("ACME-2", "OPS");
  assert.equal(vault.getItem(rekeyed[0].to).comments[0].body, "Theirs");
  assert.equal(vault.getItem("ACME-3").links[0].target, rekeyed[0].to, "a link the load missed was rewritten");
});

// ------------------------------------------------ folders that cannot be listed

function denyListing(t: TestContext, dir: string): () => void {
  const real = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const readdir = mock.method(fs, "readdir", async (...args: unknown[]) => {
    if (String(args[0]) === dir) throw Object.assign(new Error(`EACCES: permission denied, '${dir}'`), { code: "EACCES" });
    return real(...args);
  });
  const stop = (): void => readdir.mock.restore();
  t.after(stop);
  return stop;
}

for (const folder of ["items", "projects"] as const) {
  test(`${folder}/ that cannot be listed is an error, and what was loaded stays`, async (t) => {
    const vault = await vaultOf(2);
    later(t);
    await vault.load();
    const stop = denyListing(t, folder === "items" ? vault.itemsDir : vault.projectsDir);

    const found = await vault.load();
    assert.equal(found.errors.length, 1);
    assert.match(found.errors[0], new RegExp(`^${folder}: the folder could not be listed.*still stands.*EACCES`));
    assert.deepEqual([found.items, found.projects], [2, 1]);
    assert.equal(vault.getItem("ACME-1").summary, "Item 1");
    assert.equal(vault.getProject("ACME").name, "Acme");

    // Writes that need the whole vault refuse rather than go by the old index.
    await assert.rejects(vault.deleteItem("ACME-1"), new RegExp(`Nothing was changed: the ${folder} folder could not be listed`));
    stop();
    assert.deepEqual((await vault.load()).errors, []);
    await vault.deleteItem("ACME-1");
  });
}

test("a vault opened while items/ cannot be listed says so, rather than looking empty", async (t) => {
  const { root, itemsDir } = await vaultOf(2);
  const stop = denyListing(t, itemsDir);
  const vault = await Vault.open(root);
  assert.match(vault.lastLoad.errors[0], /^items: the folder could not be listed.*EACCES/);
  assert.doesNotMatch(vault.lastLoad.errors[0], /still stands/, "nothing was loaded before");
  assert.doesNotMatch((await vault.load()).errors[0], /still stands/, "nor by the load that failed");
  stop();
  await vault.load();
  assert.equal(vault.lastLoad.items, 2);
});

test("a folder that does not exist is an empty one, as before", async () => {
  const vault = await vaultOf(2);
  await fs.rm(vault.itemsDir, { recursive: true });
  const found = await vault.load();
  assert.deepEqual([found.items, found.projects, found.errors], [0, 1, []]);
});

// ----------------------------------------------------------- shared objects

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/**
 * Freeze every item and project the vault reads, by whichever path, so that
 * changing one in place throws. An unchanged item is one object from load to
 * load, so such a change would stay until the file next changed.
 */
async function freezeWhatIsRead(vault: Vault): Promise<void> {
  type Patchable = {
    readIndex: (...args: unknown[]) => Promise<{ items: Map<string, unknown>; projects: Map<string, unknown> }>;
    readItemFiles: (...args: unknown[]) => Promise<Map<string, unknown>>;
  };
  const patched = vault as unknown as Patchable;
  const readIndex = patched.readIndex.bind(vault);
  const readItemFiles = patched.readItemFiles.bind(vault);
  patched.readIndex = async (...args) => {
    const read = await readIndex(...args);
    for (const value of [...read.items.values(), ...read.projects.values()]) deepFreeze(value);
    return read;
  };
  patched.readItemFiles = async (...args) => {
    const read = await readItemFiles(...args);
    for (const value of read.values()) deepFreeze(value);
    return read;
  };
  await vault.load();
}

test("no write changes a loaded item or project in place", async (t) => {
  const vault = await vaultOf(6);
  later(t);
  await freezeWhatIsRead(vault);
  // Reloaded before each, as the MCP server and the host do.
  const write = async <T>(fn: () => Promise<T>): Promise<T> => {
    await vault.load();
    return fn();
  };
  const file = path.join(vault.root, "note.txt");
  await fs.writeFile(file, "text");

  assert.throws(() => (vault.getItem("ACME-1").labels as string[]).push("x"), TypeError, "the freeze works");
  await write(() => vault.createProject({ key: "OPS", name: "Operations" }));
  await write(() => vault.updateItem("ACME-1", { addLabels: ["b", "a"], category: "core", addDependsOn: ["ACME-2"] }));
  await write(() => vault.updateItem("ACME-1", { removeLabels: ["b"], removeDependsOn: ["ACME-2"], cadence: "daily" }));
  await write(() => vault.updateItems(["ACME-2", "ACME-3"], { priority: "high" }));
  await write(() => vault.addDependencies([{ key: "ACME-3", add: ["ACME-2"] }], "Import"));
  await write(() => vault.claim("ACME-2", "agent"));
  await write(() => vault.transition("ACME-2", "in_review"));
  await write(() => vault.tickItem("ACME-1", "2026-12-01"));
  await write(() => vault.untickItem("ACME-1", "2026-12-01"));
  await write(() => vault.addComment("ACME-1", "One"));
  await write(() => vault.addComments(["ACME-1", "ACME-2"], "Two"));
  await write(() => vault.addLink("ACME-1", { type: "item", target: "ACME-4" }));
  await write(() => vault.addLinks("ACME-1", [{ type: "url", target: "https://example.invalid", label: "a" }]));
  await write(() => vault.relabelLink("ACME-1", { type: "url", target: "https://example.invalid", newLabel: "b" }));
  await write(() => vault.removeLink("ACME-1", "https://example.invalid", "url"));
  await write(() => vault.addAttachment("ACME-1", file, { copy: true }));
  await write(() => vault.markPushed("ACME-1", "JIRA-1"));
  await write(() => vault.moveItem("ACME-5", { before: "ACME-1" }));
  await write(() => vault.moveProject("OPS", { before: "ACME" }));
  await write(() => vault.updateProject("OPS", { description: "Text" }));
  await write(() => vault.moveItemsToProject("ACME-4", "OPS"));
  await write(() => vault.renameProject("OPS", "NEW"));
  const [gone] = await write(() => vault.deleteItem("ACME-6"));
  await write(() => vault.restoreItem(path.basename(gone.trashedTo)));
  await write(() => vault.updateItem("NEW-1", { status: "done" }));
  await write(() => vault.hideProject("NEW"));
  await write(() => vault.unhideProject("NEW"));
  const trashed = await write(() => vault.deleteProject("NEW", { cascade: true }));
  await write(() => vault.restoreProject(path.basename(trashed.trashedTo)));
  assert.deepEqual((await vault.load()).errors, []);
});

test("no read changes a loaded item or project in place", async (t) => {
  const vault = await vaultOf(5);
  await vault.createProject({ key: "OPS", name: "Operations" });
  await vault.updateItem("ACME-1", { labels: ["b", "a", "needs-user"], dueDate: "2026-12-01", addDependsOn: ["ACME-2"] });
  await vault.updateItem("ACME-2", { assignee: "worker@x", labels: ["review-by:OPS"], cadence: "daily" });
  await vault.addComment("ACME-2", "HANDOFF\nState: x");
  await vault.addLink("ACME-3", { type: "item", target: "ACME-1" });
  later(t);
  await freezeWhatIsRead(vault);

  listEveryItem(vault);
  for (const filter of [{ sort: "rank" }, { ready: true }, { text: "item" }, { open: true, project: "ACME" }] as const) {
    vault.listItems(filter);
  }
  vault.listProjects();
  for (const scope of ["today", "week", "month"] as const) vault.agenda(scope, "2026-12-23");
  for (const { key } of listEveryItem(vault)) {
    vault.children(key);
    vault.backlinks(key);
    vault.isReady(vault.getItem(key));
    itemDependencies(vault, key);
  }
  vault.dependencyCycles();
  vault.dependenciesOnAncestors();
  await sessionStart(vault, { project: "ACME", agent: "worker", readyLimit: 10 });
  await sessionStart(vault, { project: "OPS", agent: "worker@x", readyLimit: 10 });
});
