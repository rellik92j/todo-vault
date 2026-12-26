// TV-79: a write from one process reverted another process's write to the same
// item made moments before. Each process holds its own Vault, loaded at some
// earlier moment, and a write merged its change into that copy and wrote the
// whole item back. Two Vault instances on one folder stand in for two
// processes here: they share nothing but the files, exactly as two MCP servers
// do. The last test uses real separate processes through the CLI.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Vault } from "../src/vault.js";
import {
  acquireWriteLock,
  WRITE_LOCK_DIR,
  WRITE_LOCK_STALE_MS,
  WriteLockTimeoutError,
} from "../src/write-lock.js";

const execFileAsync = promisify(execFile);
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function twoWriters(git = false): Promise<{ dir: string; a: Vault; b: Vault; key: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-concurrent-test-"));
  if (git) {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  }
  const setup = await Vault.init(dir, { git });
  await setup.createProject({ key: "SA", name: "SessionsAI" });
  const { key } = await setup.createItem({ project: "SA", summary: "Edit a vault item from its panel" });
  // Both loaded now, before either writes, as two long-running servers are.
  const a = await Vault.open(dir, { git });
  const b = await Vault.open(dir, { git });
  return { dir, a, b, key };
}

async function onDisk(dir: string, key: string) {
  return (await Vault.open(dir)).getItem(key);
}

test("a comment from one process keeps the claim another process wrote just before (SA-436)", async () => {
  const { dir, a, b, key } = await twoWriters(true);

  await a.claim(key, "ext-worker@edit-vault-item-from-panel");
  await b.addComment(key, "From the TV orchestrator", "orchestrator");

  const item = await onDisk(dir, key);
  assert.equal(item.status, "in_progress", "the claim's status survives the comment");
  assert.equal(item.assignee, "ext-worker@edit-vault-item-from-panel");
  assert.ok(item.startDate, "the claim's startDate survives");
  assert.deepEqual(
    item.comments.map((c) => c.body),
    ["From the TV orchestrator"],
  );
});

test("an update to one field keeps another process's earlier update to a different field", async () => {
  const { dir, a, b, key } = await twoWriters();

  await a.updateItem(key, { priority: "high" });
  await b.updateItem(key, { addLabels: ["plan-first"] });
  await a.addLink(key, { type: "url", target: "https://example.com/pr/1", label: "PR #1" });
  await b.transition(key, "in_progress");

  const item = await onDisk(dir, key);
  assert.equal(item.priority, "high");
  assert.deepEqual(item.labels, ["plan-first"]);
  assert.deepEqual(item.links.map((l) => l.label), ["PR #1"]);
  assert.equal(item.status, "in_progress");
});

test("a claim refuses an item another process claimed since this one loaded", async () => {
  const { a, b, key } = await twoWriters();

  await a.claim(key, "core-worker@one");
  await assert.rejects(b.claim(key, "core-worker@two"), /already claimed by core-worker@one/);
});

test("a write to an item another process has since deleted is refused, not resurrected", async () => {
  const { dir, a, b, key } = await twoWriters();

  await a.deleteItem(key);
  await assert.rejects(b.addComment(key, "too late", "orchestrator"), /No item with key/);
  await assert.rejects(fs.access(path.join(dir, "items", `${key}.md`)));
});

test("interleaved writes from two processes to one item all land", async () => {
  const { dir, a, b, key } = await twoWriters(true);
  const rounds = 8;

  // Started together and never awaited one by one, so each instance's reads
  // and writes interleave with the other's. Without a cross-process guard, a
  // read in one lands between the other's read and write, and one is lost.
  await Promise.all([
    ...Array.from({ length: rounds }, (_, i) => a.addComment(key, `comment ${i}`, "a")),
    ...Array.from({ length: rounds }, (_, i) => b.updateItem(key, { addLabels: [`label-${i}`] })),
  ]);

  const item = await onDisk(dir, key);
  assert.equal(item.comments.length, rounds, "every comment landed");
  assert.equal(item.labels.length, rounds, "every label landed");
  await assert.rejects(fs.access(path.join(dir, ".write-lock")), "the lock is released");
});

test("a lock left by a process that died is broken once stale, and the write goes ahead", async () => {
  const { dir, a, key } = await twoWriters();
  const lock = path.join(dir, WRITE_LOCK_DIR);
  await fs.mkdir(lock);
  const past = new Date(Date.now() - WRITE_LOCK_STALE_MS - 1000);
  await fs.utimes(lock, past, past);

  await a.addComment(key, "after the crash", "a");
  assert.equal((await onDisk(dir, key)).comments.length, 1);
  await assert.rejects(fs.access(lock), "the stale lock is gone, and so is this write's");
});

test("a live lock makes a writer wait, and gives up with a message naming the lock", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-test-"));
  const lock = path.join(dir, WRITE_LOCK_DIR);
  const release = await acquireWriteLock(lock);

  await assert.rejects(acquireWriteLock(lock, { waitMs: 150 }), (err: unknown) => {
    assert.ok(err instanceof WriteLockTimeoutError);
    assert.match(err.message, /write-lock/);
    return true;
  });

  // Released while a second writer waits: the waiter gets it.
  const waiting = acquireWriteLock(lock, { waitMs: 5000 });
  setTimeout(() => void release(), 100);
  const second = await waiting;
  await second();
  await assert.rejects(fs.access(lock));
});

test("a live holder's heartbeat keeps its lock from being broken, however long it holds it", async () => {
  // The real thresholds are 15 s stale and a 5 s beat. Scaled down here so the
  // waiter waits out three stale ages in three seconds. The stale age
  // is twenty beats, not the real three: with an 80 ms beat against 300 ms,
  // one beat delayed by a loaded machine let the waiter break a live lock
  // (TV-86). Here a beat has to be late by most of a second for that.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-test-"));
  const staleMs = 1000;
  const waitMs = 3000;
  const lock = path.join(dir, WRITE_LOCK_DIR);
  const release = await acquireWriteLock(lock, { staleMs, heartbeatMs: 50 });

  // The control: the same hold with no beat inside the wait is broken, so the
  // margins above leave the heartbeat something to prove.
  const silentLock = path.join(dir, `${WRITE_LOCK_DIR}-silent`);
  const silentRelease = await acquireWriteLock(silentLock, { staleMs, heartbeatMs: 60_000 });

  const [held, broken] = await Promise.allSettled([
    acquireWriteLock(lock, { staleMs, waitMs }),
    acquireWriteLock(silentLock, { staleMs, waitMs }),
  ]);
  if (held.status === "fulfilled") {
    await held.value();
    assert.fail("the waiter broke a lock whose holder is alive, instead of giving up");
  }
  assert.ok(held.reason instanceof WriteLockTimeoutError, String(held.reason));
  if (broken.status === "rejected") {
    assert.fail(`a lock whose holder stopped beating was not broken once stale: ${String(broken.reason)}`);
  }
  await broken.value();
  await silentRelease(); // its lock was broken, so this finds nothing of its own to remove

  await fs.access(lock); // still there, still the holder's
  await release();
  await assert.rejects(fs.access(lock), "the release stops the beat and removes the lock");
});

test("a lock that cannot be made at all fails at once instead of waiting", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-test-"));
  const lock = path.join(dir, "no-such-folder", WRITE_LOCK_DIR);
  const started = Date.now();
  await assert.rejects(acquireWriteLock(lock), (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT");
  assert.ok(Date.now() - started < 2000, "thrown, not retried until the 30 s timeout");
});

test("moveItem keeps another process's write to an item it ranks, and ranks one created since", async () => {
  const { dir, a, b, key } = await twoWriters();
  // A second unranked item, so A's move below it must rank it too.
  const other = await b.createItem({ project: "SA", summary: "Created after A loaded" });
  await b.addComment(key, "written after A loaded", "b");
  await b.updateItem(other.key, { priority: "high" });

  await a.moveItem(key, { after: other.key });

  const moved = await onDisk(dir, key);
  assert.deepEqual(moved.comments.map((c) => c.body), ["written after A loaded"]);
  const neighbour = await onDisk(dir, other.key);
  assert.equal(neighbour.priority, "high");
  assert.ok(neighbour.rank !== undefined && moved.rank !== undefined);
  assert.ok(moved.rank > neighbour.rank, "placed after the item A never loaded");
});

test("moveItem ranks above an item another process ranked since, and leaves one created below the drop", async () => {
  const { dir, a, b, key } = await twoWriters();
  const ranked = await b.createItem({ project: "SA", summary: "Created and ranked after A loaded" });
  const { rank } = await b.moveItem(ranked.key, { before: key });
  const target = await b.createItem({ project: "SA", summary: "Dropped on" });
  const below = await b.createItem({ project: "SA", summary: "Below the drop" });

  await a.moveItem(key, { after: target.key });

  const fresh = await Vault.open(dir);
  assert.deepEqual(
    fresh.listItems({ project: "SA", sort: "rank" }).items.map((i) => i.key),
    [ranked.key, target.key, key, below.key],
  );
  assert.equal(fresh.getItem(below.key).rank, undefined);
  assert.equal(fresh.getItem(ranked.key).rank, rank);
});

test("releasing a lock that was broken and retaken leaves the new holder's lock alone", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-test-"));
  const lock = path.join(dir, WRITE_LOCK_DIR);
  const first = await acquireWriteLock(lock);
  const past = new Date(Date.now() - WRITE_LOCK_STALE_MS - 1000);
  await fs.utimes(lock, past, past);

  const second = await acquireWriteLock(lock, { waitMs: 5000 });
  await first(); // the slow first holder finally finishes
  await fs.access(lock); // still the second holder's
  await second();
  await assert.rejects(fs.access(lock));
});

// TV-80: the writes that read more than a known list of items, or none.

test("a project edit keeps another process's earlier edit to the same project", async () => {
  const { dir, a, b } = await twoWriters();

  await b.updateProject("SA", { description: "Written by B after A loaded" });
  await a.updateProject("SA", { name: "SessionsAI (renamed by A)" });
  await b.createProject({ key: "OPS", name: "Operations" });
  await a.moveProject("SA", { after: "OPS" });

  const fresh = await Vault.open(dir);
  const project = fresh.getProject("SA");
  assert.equal(project.name, "SessionsAI (renamed by A)");
  assert.equal(project.description, "Written by B after A loaded");
  assert.deepEqual(
    fresh.listProjects().map((p) => p.key),
    ["OPS", "SA"],
    "A ranked SA after a project it never loaded",
  );
});

test("creating a project another process created since this one loaded is refused, and theirs is kept (TV-83)", async () => {
  const { dir, a, b } = await twoWriters(true);

  await b.createProject({ key: "OPS", name: "Operations", lead: "B", description: "B's project" });
  const file = path.join(dir, "projects", "OPS.md");
  const before = await fs.readFile(file, "utf8");

  await assert.rejects(a.createProject({ key: "OPS", name: "Other ops", lead: "A" }), /Project OPS already exists/);
  assert.equal(await fs.readFile(file, "utf8"), before, "B's file is byte for byte as B wrote it");
  const project = (await Vault.open(dir)).getProject("OPS");
  assert.equal(project.name, "Operations");
  assert.equal(project.lead, "B");
  assert.equal(project.description, "B's project");
  assert.ok(a.listProjects().some((p) => p.key === "OPS"), "A's index now knows B's project");
});

test("of two creates of one project key at once, exactly one lands", async () => {
  const { dir, a, b } = await twoWriters();

  const results = await Promise.allSettled([
    a.createProject({ key: "OPS", name: "From A" }),
    b.createProject({ key: "OPS", name: "From B" }),
  ]);
  const won = results.filter((r) => r.status === "fulfilled");
  const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.match(String(lost[0].reason), /Project OPS already exists/);
  const winner = (won[0] as PromiseFulfilledResult<{ name: string }>).value.name;
  assert.equal((await Vault.open(dir)).getProject("OPS").name, winner);
});

test("a project file the index could not read is refused rather than written over", async () => {
  const { dir, a } = await twoWriters();
  // Not a valid project, so no read of the index ever holds OPS. Only the
  // exclusive create stands between this file and a replacing write, as it
  // does against a writer on a build that takes no lock.
  const file = path.join(dir, "projects", "OPS.md");
  const broken = "---\nkey: OPS\nname: [unclosed\n---\nHand edit in progress\n";
  await fs.writeFile(file, broken, "utf8");

  // TV-87: a project no view shows is not named as if it were there to find.
  await assert.rejects(
    a.createProject({ key: "OPS", name: "Operations" }),
    /^VaultError: projects\/OPS\.md already exists but could not be read, so project OPS appears in no view\. Fix or remove that file first \(vault doctor reports what is wrong with it\)\.$/,
  );
  assert.equal(await fs.readFile(file, "utf8"), broken);
});

test("renaming onto a key whose project file the index could not read is refused, and nothing moves (TV-87)", async () => {
  const { dir, a, key } = await twoWriters();
  const file = path.join(dir, "projects", "OPS.md");
  const broken = "---\nkey: OPS\nname: [unclosed\n---\nHand edit in progress\n";
  await fs.writeFile(file, broken, "utf8");
  const oldProject = await fs.readFile(path.join(dir, "projects", "SA.md"), "utf8");
  const oldItem = await fs.readFile(path.join(dir, "items", `${key}.md`), "utf8");

  await assert.rejects(
    a.renameProject("SA", "OPS"),
    /projects\/OPS\.md already exists but could not be read, so project OPS appears in no view/,
  );
  assert.equal(await fs.readFile(file, "utf8"), broken, "the unreadable file is byte for byte as it was");
  assert.equal(await fs.readFile(path.join(dir, "projects", "SA.md"), "utf8"), oldProject);
  assert.equal(await fs.readFile(path.join(dir, "items", `${key}.md`), "utf8"), oldItem);
  assert.deepEqual(
    (await fs.readdir(path.join(dir, "items"))).sort(),
    [`${key}.md`],
    "no item was re-keyed under OPS",
  );
  const fresh = await Vault.open(dir);
  assert.equal(fresh.getProject("SA").name, "SessionsAI");
  assert.equal(fresh.getItem(key).project, "SA");
  assert.equal(a.getItem(key).project, "SA", "the renaming process's index still has the item under SA");
});

test("a rename refused while re-keying items removes the project file it claimed (TV-87)", async () => {
  const { dir, a, key } = await twoWriters();
  // An item file at the new key that does not parse: the index never holds it,
  // so only rekeyItems' exclusive claim finds it, after the project file is
  // claimed.
  const number = key.split("-")[1];
  const stray = path.join(dir, "items", `OPS-${number}.md`);
  await fs.writeFile(stray, `---\nkey: OPS-${number}\nsummary: [unclosed\n---\n`, "utf8");

  await assert.rejects(a.renameProject("SA", "OPS"), /already has a file on disk/);
  await assert.rejects(fs.stat(path.join(dir, "projects", "OPS.md")), { code: "ENOENT" });
  const fresh = await Vault.open(dir);
  assert.equal(fresh.getProject("SA").name, "SessionsAI");
  assert.equal(fresh.getItem(key).project, "SA");
  assert.ok(!fresh.listProjects().some((p) => p.key === "OPS"));
});

test("hiding a project reads its work as it is now, not as this process loaded it", async () => {
  const { dir, a, b, key } = await twoWriters();

  await a.transition(key, "disregard");
  // B still holds the item as todo, which would refuse the hide.
  await b.hideProject("SA");
  assert.equal((await Vault.open(dir)).getProject("SA").status, "archived");

  await a.unhideProject("SA");
  await a.createItem({ project: "SA", summary: "Open work A added" });
  await assert.rejects(b.hideProject("SA"), /still has 1 item/);
});

test("a scratch edit and a removal of the same note never bring the note back", async () => {
  const { dir, a, b } = await twoWriters();
  await a.ensureScratchDir();
  const notes = await Promise.all(Array.from({ length: 6 }, (_, i) => a.addScratch(`note ${i}`)));

  // Started together: without the lock, an edit reads the note, the removal
  // moves it to the trash, and the edit's write puts it back on the pad.
  const results = await Promise.allSettled(
    notes.flatMap((n) => [a.updateScratch(n.id, `${n.text}, edited`), b.removeScratch(n.id)]),
  );
  for (const r of results) {
    if (r.status === "rejected") assert.match(String(r.reason), /No scratch note/);
  }
  assert.deepEqual((await (await Vault.open(dir)).listScratch()).notes, [], "every removed note stays removed");
  await assert.rejects(fs.access(path.join(dir, WRITE_LOCK_DIR)), "the lock is released");
});

test("a re-key keeps another process's earlier writes and rewrites links it never loaded", async () => {
  const { dir, a, b, key } = await twoWriters();

  await b.createProject({ key: "OPS", name: "Operations" });
  await b.addComment(key, "written after A loaded", "b");
  const linker = await b.createItem({ project: "SA", summary: "Links to the moved item" });
  await b.addLink(linker.key, { type: "item", target: key, label: "relates" });

  const { rekeyed } = await a.moveItemsToProject(key, "OPS");
  const moved = rekeyed[0].to;
  let fresh = await Vault.open(dir);
  assert.deepEqual(fresh.getItem(moved).comments.map((c) => c.body), ["written after A loaded"]);
  assert.deepEqual(fresh.getItem(linker.key).links.map((l) => l.target), [moved]);

  await b.addComment(linker.key, "written before the rename", "b");
  await a.renameProject("SA", "SB");
  fresh = await Vault.open(dir);
  const renamed = `SB-${linker.key.split("-")[1]}`;
  assert.deepEqual(fresh.getItem(renamed).comments.map((c) => c.body), ["written before the rename"]);
  assert.deepEqual(fresh.getItem(renamed).links.map((l) => l.target), [moved]);
});

// TV-84: a load() in the same process whose read began before a write's
// re-read, and which finished while the write was still running, swapped its
// older index in under the write. moveItemsToProject awaits allocateKey
// before rekeyItems walks the index, so it walked the stale one and missed a
// link another process had added. The load is held open, and the write paused
// at allocateKey, by patching the two on this one instance.
test("a load that read before a write began does not swap its older index in while the write runs", async () => {
  const { dir, a, b, key } = await twoWriters();
  await b.createProject({ key: "OPS", name: "Operations" });

  type Patchable = {
    readIndex: (...args: unknown[]) => Promise<unknown>;
    allocateKey: (...args: unknown[]) => Promise<string>;
  };
  const patched = a as unknown as Patchable;
  const readIndex = patched.readIndex.bind(a);
  const allocateKey = patched.allocateKey.bind(a);

  let loadRead!: () => void;
  const loadHasRead = new Promise<void>((r) => (loadRead = r));
  let openGate!: () => void;
  const gate = new Promise<void>((r) => (openGate = r));
  let readCalls = 0;
  patched.readIndex = async (...args) => {
    const read = await readIndex(...args);
    if (++readCalls === 1) {
      loadRead();
      await gate;
    }
    return read;
  };
  let paused = false;
  patched.allocateKey = async (...args) => {
    if (!paused) {
      paused = true;
      openGate();
      // Long enough for a load released by the gate to reach its swap.
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    }
    return allocateKey(...args);
  };

  const loading = a.load();
  await loadHasRead;
  // Written after the load read the vault, so only the write's re-read has it.
  const linker = await b.createItem({ project: "SA", summary: "Links to the moved item" });
  await b.addLink(linker.key, { type: "item", target: key, label: "relates" });

  const { rekeyed } = await a.moveItemsToProject(key, "OPS");
  await loading;
  const moved = rekeyed[0].to;

  const fresh = await Vault.open(dir);
  assert.deepEqual(
    fresh.getItem(linker.key).links.map((l) => l.target),
    [moved],
    "the re-key rewrote the link the stale load never saw",
  );
  assert.deepEqual(
    a.getItem(linker.key).links.map((l) => l.target),
    [moved],
    "the index the load left is no older than the write's",
  );
  assert.throws(() => a.getItem(key), /No item/, "the old key is gone from the index");
});

// TV-84's review: a load that a write in this process overlapped on every
// read gave up and kept the old index, which those writes had refreshed only
// for their own items. A change another process had made to any other item
// was lost, where a plain swap would have picked it up. Here each of the
// load's reads has a write of this instance run inside it, so the load never
// gets a clean read.
test("a load that writes keep overlapping still picks up another process's change to an item they never touched", async () => {
  const { a, b, key } = await twoWriters();
  const other = await b.createItem({ project: "SA", summary: "Changed elsewhere: old" });
  await a.load();
  await b.updateItem(other.key, { summary: "Changed elsewhere: new" });

  const patched = a as unknown as { readIndex: (...args: unknown[]) => Promise<unknown> };
  const readIndex = patched.readIndex.bind(a);
  let writes = 0;
  patched.readIndex = async (...args) => {
    const read = await readIndex(...args);
    // A write of this instance that starts and ends during the read, as one
    // from a parallel MCP call would.
    await a.updateItem(key, { summary: `Written during read ${++writes}` });
    return read;
  };

  await a.load();
  patched.readIndex = readIndex;

  assert.ok(writes >= 3, `every read was overlapped (${writes} writes)`);
  assert.equal(a.getItem(other.key).summary, "Changed elsewhere: new", "the other process's change is in the index");
  assert.equal(
    a.getItem(key).summary,
    `Written during read ${writes}`,
    "this process's last write is not undone by the read it overlapped",
  );
});

// TV-84's second review: on its last attempt, load() kept a write's copy of
// any entry the write replaced while the read ran. But another process can
// write the same item after the write ends and before the read reaches its
// file, and then the read's copy is the newer one. Here every read has, in
// turn, a write of this instance and then one of another process to the same
// item run inside it. The index must end with the other process's version,
// which is what is on disk.
test("a load that writes keep overlapping keeps another process's later change to an item a write touched", async () => {
  const { dir, a, b, key } = await twoWriters();
  await a.load();

  const patched = a as unknown as { readIndex: (...args: unknown[]) => Promise<unknown> };
  const readIndex = patched.readIndex.bind(a);
  let reads = 0;
  patched.readIndex = async (...args) => {
    reads++;
    await a.updateItem(key, { summary: `A write ${reads}` });
    await b.updateItem(key, { summary: `B after A ${reads}` });
    return readIndex(...args);
  };

  await a.load();
  patched.readIndex = readIndex;

  const onDisk = (await Vault.open(dir)).getItem(key).summary;
  assert.equal(onDisk, `B after A ${reads}`);
  assert.ok(reads >= 3, `every read was overlapped (${reads} reads)`);
  assert.equal(a.getItem(key).summary, onDisk, "the index holds what is on disk, not this process's older write");
});

// TV-84's review: load() waits for this process's writes to finish before it
// reads. A load started while a write holds the lock and is still running
// would otherwise read, and swap in, the vault as the write has half left
// it. moveItemsToProject is paused at allocateKey, after its re-read, and the
// load must not read until it is done.
test("a load started while a write in this process runs waits for the write before it reads", async () => {
  const { a, b, key } = await twoWriters();
  await b.createProject({ key: "OPS", name: "Operations" });

  type Patchable = {
    readIndex: (...args: unknown[]) => Promise<unknown>;
    allocateKey: (...args: unknown[]) => Promise<string>;
  };
  const patched = a as unknown as Patchable;
  const readIndex = patched.readIndex.bind(a);
  const allocateKey = patched.allocateKey.bind(a);

  let loadReads = 0;
  let reachAllocate!: () => void;
  const atAllocate = new Promise<void>((r) => (reachAllocate = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  patched.allocateKey = async (...args) => {
    reachAllocate();
    await released;
    return allocateKey(...args);
  };

  const moving = a.moveItemsToProject(key, "OPS");
  await atAllocate;
  // Only the load's reads from here on: the move's own re-read is behind it.
  patched.readIndex = async (...args) => {
    loadReads++;
    return readIndex(...args);
  };
  const loading = a.load();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(loadReads, 0, "the load has not read while the write is paused");

  release();
  const { rekeyed } = await moving;
  await loading;
  assert.ok(loadReads > 0, "the load read once the write was done");
  assert.equal(a.getItem(rekeyed[0].to).summary, "Edit a vault item from its panel");
  assert.throws(() => a.getItem(key), /No item/, "the old key is gone from the index");
});

// TV-90: load()'s last attempt waits for the writes in flight before it swaps
// its read in. The first two reads are each overlapped by a whole write, and
// the third by a re-key paused at allocateKey, after its own re-read and
// before it walks the index. Swapping then would put an index without B's link
// under the re-key, which would leave the link pointing at the old key.
test("a load on its last attempt does not swap its index in under a write still running", async () => {
  const { dir, a, b, key } = await twoWriters();
  await b.createProject({ key: "OPS", name: "Operations" });
  const linker = await b.createItem({ project: "SA", summary: "Links to the moved item" });

  type Patchable = {
    readIndex: (...args: unknown[]) => Promise<unknown>;
    allocateKey: (...args: unknown[]) => Promise<string>;
  };
  const patched = a as unknown as Patchable;
  const readIndex = patched.readIndex.bind(a);
  const allocateKey = patched.allocateKey.bind(a);

  let reachAllocate!: () => void;
  const atAllocate = new Promise<void>((r) => (reachAllocate = r));
  let paused = false;
  patched.allocateKey = async (...args) => {
    if (!paused) {
      paused = true;
      reachAllocate();
      // Long enough for the load, whose read this lets go, to reach its swap.
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    }
    return allocateKey(...args);
  };

  let moving: ReturnType<Vault["moveItemsToProject"]> | undefined;
  let reads = 0;
  patched.readIndex = async (...args) => {
    const attempt = ++reads;
    const read = await readIndex(...args);
    if (attempt <= 2) {
      await a.updateItem(key, { summary: `Written during read ${attempt}` });
    } else if (attempt === 3) {
      // After the load's last read, so only the re-key's own re-read has it.
      await b.addLink(linker.key, { type: "item", target: key, label: "relates" });
      moving = a.moveItemsToProject(key, "OPS");
      await atAllocate;
    }
    return read;
  };

  await a.load();
  assert.ok(moving, "the load reached its last attempt");
  const moved = (await moving).rekeyed[0].to;

  assert.deepEqual(
    (await onDisk(dir, linker.key)).links.map((l) => l.target),
    [moved],
    "the re-key rewrote the link the load never read",
  );
  assert.deepEqual(a.getItem(linker.key).links.map((l) => l.target), [moved]);
  assert.throws(() => a.getItem(key), /No item/, "the old key is gone from the index");
});

/**
 * load() on `vault` with a write of its own inside each of its three reads, so
 * that it ends by re-reading `key` under the lock. `beforeReread` runs after
 * the last of those writes, to break that re-read.
 */
async function loadThatRereads(vault: Vault, key: string, beforeReread: () => Promise<void> | void) {
  const patched = vault as unknown as { readIndex: (...args: unknown[]) => Promise<unknown> };
  const readIndex = patched.readIndex.bind(vault);
  let reads = 0;
  patched.readIndex = async (...args) => {
    const read = await readIndex(...args);
    await vault.updateItem(key, { summary: `Written during read ${++reads}` });
    if (reads === 3) await beforeReread();
    return read;
  };
  try {
    return await vault.load();
  } finally {
    patched.readIndex = readIndex;
  }
}

test("a load whose re-read under the lock works gives no notice", async () => {
  const { a, key } = await twoWriters();
  assert.deepEqual((await loadThatRereads(a, key, () => {})).notices, []);
});

test("a load whose re-read fails for a reason other than the lock rejects with it (TV-90)", async () => {
  const { dir, a, key } = await twoWriters();
  const patched = a as unknown as { readItemFiles: (...args: unknown[]) => Promise<unknown> };
  const readItemFiles = patched.readItemFiles;

  const bug = new TypeError("a programming error in the re-read");
  await assert.rejects(
    loadThatRereads(a, key, () => {
      patched.readItemFiles = async () => {
        throw bug;
      };
    }),
    (err: unknown) => err === bug,
  );
  patched.readItemFiles = readItemFiles;
  await assert.rejects(fs.access(path.join(dir, WRITE_LOCK_DIR)), "the lock is released");
});

test("a load that times out waiting for the lock keeps its read and says so in a notice (TV-90)", async (t) => {
  const { dir, a, key } = await twoWriters();
  const lock = path.join(dir, WRITE_LOCK_DIR);
  const realNow = Date.now.bind(Date);

  const { notices, errors } = await loadThatRereads(a, key, async () => {
    // Another process's lock, dated ahead so that it never looks stale, and a
    // clock that gains ten seconds each time it is read, so that the real 30 s
    // wait runs out in a few attempts.
    await fs.mkdir(lock);
    const ahead = new Date(realNow() + 3_600_000);
    await fs.utimes(lock, ahead, ahead);
    let calls = 0;
    const now = mock.method(Date, "now", () => realNow() + 10_000 * calls++);
    t.after(() => now.mock.restore());
  });

  assert.deepEqual(errors, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^\.write-lock: could not take the write lock \(the wait for it ran out\), so 1 item\(s\)/);
  assert.equal(a.getItem(key).summary, "Written during read 2", "the read stands as it was swapped in");
  await fs.access(lock); // the other process's lock is left alone
});

for (const code of ["EPERM", "EACCES", "EROFS"]) {
  test(`a load that cannot create the lock (${code}) keeps its read and says so in a notice (TV-90)`, async (t) => {
    const { dir, a, key } = await twoWriters();
    const lock = path.join(dir, WRITE_LOCK_DIR);
    const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;

    const { notices } = await loadThatRereads(a, key, () => {
      const mkdir = mock.method(fs, "mkdir", async (...args: unknown[]) => {
        if (args[0] === lock) throw Object.assign(new Error(`${code}: mkdir '${lock}'`), { code });
        return realMkdir(...args);
      });
      t.after(() => mkdir.mock.restore());
    });

    assert.equal(notices.length, 1);
    assert.match(notices[0], new RegExp(`could not be created: ${code}`));
    assert.equal(a.getItem(key).summary, "Written during read 2", "the read stands as it was swapped in");
  });
}

test("a delete sees children another process added since, and refuses to orphan them", async () => {
  const { dir, a, b, key } = await twoWriters();

  const child = await b.createItem({ project: "SA", type: "subtask", parent: key, summary: "Added by B" });
  await assert.rejects(a.deleteItem(key), new RegExp(`beneath it: ${child.key}`));
  await a.deleteItem(key, { cascade: true });
  const fresh = await Vault.open(dir);
  assert.equal(fresh.listItems({}).total, 0,"the cascade took the child A never loaded");
});

test("separate processes writing one item at once all land", async () => {
  const { dir, key } = await twoWriters(true);
  const env = { ...process.env };
  delete env.VAULT_GIT;
  const run = (args: string[]) =>
    execFileAsync(process.execPath, [tsx, cli, ...args, "--vault", dir, "--git"], { env });

  await Promise.all([
    run(["claim", key, "--agent", "ext-worker@panel"]),
    ...[1, 2, 3].map((i) => run(["comment", key, `note ${i}`])),
    ...[1, 2].map((i) => run(["set", key, "--add-labels", `l${i}`])),
  ]);

  const item = await onDisk(dir, key);
  assert.equal(item.assignee, "ext-worker@panel");
  assert.equal(item.status, "in_progress");
  assert.equal(item.comments.length, 3);
  assert.deepEqual([...item.labels].sort(), ["l1", "l2"]);
});
