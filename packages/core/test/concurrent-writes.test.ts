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
import test from "node:test";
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
  // test holds for over three stale ages in about a second.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-lock-test-"));
  const lock = path.join(dir, WRITE_LOCK_DIR);
  const staleMs = 300;
  const release = await acquireWriteLock(lock, { staleMs, heartbeatMs: 80 });

  await assert.rejects(
    acquireWriteLock(lock, { staleMs, waitMs: 1000 }),
    WriteLockTimeoutError,
    "the waiter gives up rather than breaking a lock whose holder is alive",
  );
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

test("moveItem's respace keeps another process's write to an item it re-ranks, and ranks one created since", async () => {
  const { dir, a, b, key } = await twoWriters();
  // A second unranked item, so A's move must respace the whole project.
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
