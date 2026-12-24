import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { Vault, VaultError } from "todo-vault";

import { VaultService, type VaultSnapshot } from "../src/index.js";
import { sleep, stopWatchingFully, until } from "./helpers.js";

/**
 * Opening another vault while work for the last one is queued (TV-128). `open()`
 * does not wait for the queue, so each of these holds the queue at a gate, opens
 * the next vault, and only then lets the queued work run.
 */

interface Seeded {
  dir: string;
  /** The seeded scratch note's id. */
  note: string;
}

/** Items SW-1 to SW-3 (SW-1 daily), an empty project IDLE and one note. The same keys in every vault. */
async function seeded(name: string): Promise<Seeded> {
  const dir = path.resolve(await fs.mkdtemp(path.join(os.tmpdir(), `tv-host-switch-${name}-`)));
  const seed = await Vault.init(dir);
  await seed.createProject({ key: "SW", name });
  await seed.createProject({ key: "IDLE", name: "Nothing in it" });
  for (const n of [1, 2, 3]) {
    await seed.createItem({ project: "SW", summary: `${name} ${n}`, ...(n === 1 ? { cadence: "daily" } : {}) });
  }
  await seed.ensureScratchDir();
  const note = await seed.addScratch(`${name}'s note`);
  return { dir, note: note.id };
}

async function cleanUp(svc: VaultService, ...dirs: string[]): Promise<void> {
  await svc.close();
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

interface Gate {
  wait: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/**
 * Hold the next `open()` at two points: with the vault loaded but not yet the
 * open one, and once it has taken over but has no opening snapshot. Between the
 * two, what `read()` sees is the vault as that `open()` left it.
 */
function holdOpening(t: TestContext): { vault: () => Vault | undefined; loaded: Gate; snapshot: Gate; release: () => void } {
  const loaded = gate();
  const snapshot = gate();
  let vault: Vault | undefined;
  const real = Vault.open.bind(Vault);
  const opened = mock.method(Vault, "open", async (...args: Parameters<typeof real>) => {
    vault = await real(...args);
    vault.ensureScratchDir = async () => snapshot.wait;
    await loaded.wait;
    return vault;
  });
  t.after(() => opened.mock.restore());
  const release = (): void => {
    loaded.open();
    snapshot.open();
  };
  return { vault: () => vault, loaded, snapshot, release };
}

function commentsSeen(svc: VaultService): string[] {
  return svc.read((v) => v.getItem("SW-1").comments.map((c) => c.body));
}

/** Hold the queue at a snapshot of the open vault, until the function this returns is called. */
function holdQueue(svc: VaultService): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  svc.read((v) => {
    const real = v.gitStatus.bind(v);
    v.gitStatus = async () => {
      await gate;
      return real();
    };
  });
  void svc.snapshot().catch(() => undefined);
  return release;
}

/** Every file in a folder with its content, so "nothing changed" can be asserted. */
async function contents(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

async function comments(dir: string, key: string): Promise<string[]> {
  return (await Vault.open(dir)).getItem(key).comments.map((c) => c.body);
}

test("writes queued for one vault land in it when another is opened first", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const b = await seeded("b");
  const svc = new VaultService();
  try {
    await svc.open(a.dir);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const writes = [1, 2, 3, 4, 5].map((n) => svc.addComment("SW-1", `for a, ${n}`));
    const opening = svc.open(b.dir);
    await until(() => svc.root === b.dir, "the second vault to take over");
    release();

    const items = await Promise.all(writes);
    assert.equal(items[4].summary, "a 1", "each caller gets the item it wrote to");
    assert.equal((await opening).root, b.dir);
    assert.deepEqual(await comments(a.dir, "SW-1"), [1, 2, 3, 4, 5].map((n) => `for a, ${n}`));
    assert.deepEqual(await comments(b.dir, "SW-1"), []);

    await svc.addComment("SW-1", "for b");
    assert.deepEqual(await comments(b.dir, "SW-1"), ["for b"], "a write made after the switch goes to the new vault");
    assert.equal((await comments(a.dir, "SW-1")).length, 5);
  } finally {
    await cleanUp(svc, a.dir, b.dir);
  }
});

test("no kind of write queued for one vault touches the next", { timeout: 120_000 }, async () => {
  const a = await seeded("a");
  const b = await seeded("b");
  const svc = new VaultService();
  try {
    await svc.open(a.dir);
    const [trashed] = await svc.deleteItem("SW-3", false);
    const spare = await svc.addScratch("trashed before the switch");
    const removed = await svc.removeScratch(spare.id);
    await stopWatchingFully(svc);
    const before = await contents(b.dir);
    const release = holdQueue(svc);
    const url = { type: "url" as const, target: "https://example.com/", label: "one" };
    const calls: Array<[string, Promise<unknown>]> = [
      ["restoreItem", svc.restoreItem(path.basename(trashed.trashedTo))],
      ["restoreScratch", svc.restoreScratch(removed.file)],
      ["createItem", svc.createItem({ project: "SW", summary: "Made in a" })],
      ["updateItem", svc.updateItem("SW-1", { priority: "high" })],
      ["updateItems", svc.updateItems(["SW-1", "SW-2"], { priority: "low" })],
      ["transition", svc.transition("SW-2", "in_progress")],
      ["tick", svc.tick("SW-1", undefined, false)],
      ["moveItem", svc.moveItem("SW-1", { after: "SW-3" })],
      ["addComment", svc.addComment("SW-1", "hello")],
      ["addLink", svc.addLink("SW-1", url)],
      ["relabelLink", svc.relabelLink("SW-1", url, "two")],
      ["removeLink", svc.removeLink("SW-1", { ...url, label: "two" })],
      ["attachPaths", svc.attachPaths("SW-1", [path.join(a.dir, "items", "SW-1.md")], true)],
      ["markPushed", svc.markPushed("SW-1", "ENG-1", "10001")],
      ["deleteItem", svc.deleteItem("SW-2", false)],
      ["createProject", svc.createProject({ key: "NEW", name: "New" })],
      ["updateProject", svc.updateProject("SW", { name: "Renamed" })],
      ["moveProject", svc.moveProject("SW", { after: "IDLE" })],
      ["hideProject", svc.hideProject("IDLE")],
      ["unhideProject", svc.unhideProject("IDLE")],
      ["addScratch", svc.addScratch("jotted")],
      ["updateScratch", svc.updateScratch(a.note, "edited")],
      ["promoteScratch", svc.promoteScratch(a.note, { project: "SW", type: "task", summary: "Promoted", description: "" }, true)],
      ["removeScratch", svc.removeScratch(a.note)],
      ["saveJiraMap", svc.saveJiraMap(() => [{ path: ["jiraProjectKey"], value: "ENG" }])],
      ["turnOnHistory", svc.turnOnHistory({})],
    ];
    const opening = svc.open(b.dir);
    await until(() => svc.root === b.dir, "the second vault to take over");
    release();

    const settled = await Promise.allSettled(calls.map(([, call]) => call));
    const failed = settled.flatMap((r, i) => (r.status === "rejected" ? [`${calls[i][0]}: ${r.reason}`] : []));
    assert.deepEqual(failed, [], "every write found what it needed in the first vault");
    await opening;
    assert.deepEqual(await contents(b.dir), before);
    assert.match((await contents(a.dir))["jira-map.yaml"], /ENG/);
  } finally {
    await cleanUp(svc, a.dir, b.dir);
  }
});

test("queued reads for a caller are of the vault it asked about", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const b = await seeded("b");
  const svc = new VaultService();
  try {
    await svc.open(a.dir);
    await svc.removeScratch(a.note);
    await svc.addScratch("still on a's pad");
    await svc.deleteItem("SW-3", false);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const pad = svc.listScratch();
    const trashedNotes = svc.listTrashedScratch();
    const trash = svc.listTrash();
    const start = svc.prime({ project: "SW", agent: "someone" });
    // These three are of whichever vault is open when their turn comes.
    const snapshot = svc.snapshot();
    const reload = svc.reload();
    const refresh = svc.refresh();
    const opening = svc.open(b.dir);
    await until(() => svc.root === b.dir, "the second vault to take over");
    release();

    assert.deepEqual((await pad).notes.map((n) => n.text), ["still on a's pad"]);
    assert.equal((await trashedNotes).length, 1);
    assert.deepEqual((await trash).map((t) => t.key), ["SW-3"]);
    assert.deepEqual((await start).ready.items.map((i) => i.summary), ["a 2"]);
    assert.equal((await snapshot).root, b.dir);
    assert.equal((await reload).root, b.dir);
    assert.equal((await refresh).items, 3);
    await opening;
  } finally {
    await cleanUp(svc, a.dir, b.dir);
  }
});

test("opening the same vault again shows a write queued before it", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const svc = new VaultService();
  try {
    const first = await svc.open(a.dir);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const last = svc.read((v) => v);
    const write = svc.addComment("SW-1", "queued before the reopen");
    const reopening = svc.open(a.dir);
    await until(() => svc.read((v) => v) !== last, "the second opening to take over");
    release();

    await write;
    const again = await reopening;
    assert.deepEqual(
      again.items.find((i) => i.key === "SW-1")?.comments.map((c) => c.body),
      ["queued before the reopen"],
    );
    assert.equal(first.opening, 1);
    assert.equal(again.opening, 2, "the same folder opened again is another opening");
    assert.equal(svc.read((v) => v.getItem("SW-1").comments.length), 1);

    await svc.addComment("SW-1", "and one after it");
    assert.deepEqual(await comments(a.dir, "SW-1"), ["queued before the reopen", "and one after it"]);
  } finally {
    await cleanUp(svc, a.dir);
  }
});

/** Queue a write, open `again` (another path to the same folder), and check that the opening has it. */
async function reopenedUnder(again: string, dir: string): Promise<void> {
  const svc = new VaultService();
  try {
    await svc.open(dir);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const write = svc.addComment("SW-1", "queued before the reopen");
    const reopening = svc.open(again);
    await until(() => svc.root === again, "the second opening to take over");
    release();
    await write;
    const snap = await reopening;
    assert.deepEqual(
      snap.items.find((i) => i.key === "SW-1")?.comments.map((c) => c.body),
      ["queued before the reopen"],
    );
    assert.deepEqual(commentsSeen(svc), ["queued before the reopen"]);
  } finally {
    await svc.close();
  }
}

test("so does opening it again in another letter case", { timeout: 60_000 }, async (t) => {
  const a = await seeded("a");
  try {
    const again = path.join(path.dirname(a.dir), path.basename(a.dir).toUpperCase());
    if (!(await VaultService.looksLikeVault(again))) return t.skip("this file system is case-sensitive");
    await reopenedUnder(again, a.dir);
  } finally {
    await cleanUp(new VaultService(), a.dir);
  }
});

test("so does opening it again through a link to the folder", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const link = `${a.dir}-link`;
  try {
    // A junction needs no rights on Windows. Elsewhere the type is ignored.
    await fs.symlink(a.dir, link, "junction");
    await reopenedUnder(link, a.dir);
  } finally {
    await fs.rm(link, { force: true });
    await cleanUp(new VaultService(), a.dir);
  }
});

test("once a write has resolved, read() has it while the same vault is being opened again", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const svc = new VaultService();
  try {
    await svc.open(a.dir);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const last = svc.read((v) => v);
    const writes = [1, 2, 3].map((n) => svc.addComment("SW-1", `${n}`));
    const reopening = svc.open(a.dir);
    await until(() => svc.read((v) => v) !== last, "the second opening to take over");
    release();
    await Promise.all(writes);
    assert.deepEqual(commentsSeen(svc), ["1", "2", "3"]);
    await reopening;
  } finally {
    await cleanUp(svc, a.dir);
  }
});

test("read() has a write that finished while the opening was still loading", { timeout: 60_000 }, async (t) => {
  const a = await seeded("a");
  const svc = new VaultService();
  await svc.open(a.dir);
  await stopWatchingFully(svc);
  const held = holdOpening(t);
  try {
    const last = svc.read((v) => v);
    const reopening = svc.open(a.dir);
    await until(() => held.vault() !== undefined, "the second opening to have read the folder");
    await svc.addComment("SW-1", "after that read");
    held.loaded.open();
    await until(() => svc.read((v) => v) !== last, "the second opening to take over");
    assert.deepEqual(commentsSeen(svc), ["after that read"], "before there is an opening snapshot");
    held.snapshot.open();
    await reopening;
  } finally {
    held.release();
    await cleanUp(svc, a.dir);
  }
});

test("read() has a write that finished between the opening's load and its taking over", { timeout: 60_000 }, async (t) => {
  const a = await seeded("a");
  const svc = new VaultService();
  await svc.open(a.dir);
  await stopWatchingFully(svc);
  const held = holdOpening(t);
  try {
    held.loaded.open();
    // The last thing before the new vault takes over is stopping the old one's watcher.
    const stopping = gate();
    let reached = false;
    const stop = mock.method(svc, "stopWatching", async () => {
      reached = true;
      await stopping.wait;
    });
    const last = svc.read((v) => v);
    const reopening = svc.open(a.dir);
    await until(() => reached, "the second opening to be about to take over");
    await svc.addComment("SW-1", "just before");
    assert.equal(svc.read((v) => v), last, "the case under test: not taken over yet");
    stopping.open();
    await until(() => svc.read((v) => v) !== last, "the second opening to take over");
    assert.deepEqual(commentsSeen(svc), ["just before"], "before there is an opening snapshot");
    stop.mock.restore();
    held.snapshot.open();
    await reopening;
  } finally {
    held.release();
    await cleanUp(svc, a.dir);
  }
});

test("a slow read of the folder does not put back what a later write changed", { timeout: 60_000 }, async (t) => {
  const a = await seeded("a");
  const svc = new VaultService();
  await svc.open(a.dir);
  await stopWatchingFully(svc);
  const held = holdOpening(t);
  const found = gate();
  try {
    const last = svc.read((v) => v);
    const reopening = svc.open(a.dir);
    await until(() => held.vault() !== undefined, "the second opening to have read the folder");
    await svc.addComment("SW-1", "one");
    // It now has to read the folder again. Hold what that read found.
    let holding = false;
    const inner = held.vault() as unknown as { readIndex: (...args: unknown[]) => Promise<unknown> };
    const real = inner.readIndex.bind(inner);
    inner.readIndex = async (...args) => {
      const index = await real(...args);
      if (!holding) {
        holding = true;
        await found.wait;
      }
      return index;
    };
    held.loaded.open();
    await until(() => holding, "the second read");
    let resolved = false;
    const write = svc.addComment("SW-1", "two").then(() => (resolved = true));
    // Long enough for the write to be on disk, and for a second read to have overtaken the first.
    while ((await comments(a.dir, "SW-1")).length < 2) await sleep(25);
    await sleep(300);
    assert.equal(resolved, false, "the write waits until the arriving vault has it");
    found.open();
    await write;
    await until(() => svc.read((v) => v) !== last, "the second opening to take over");
    assert.deepEqual(commentsSeen(svc), ["one", "two"]);
    held.snapshot.open();
    await reopening;
  } finally {
    held.release();
    found.open();
    await cleanUp(svc, a.dir);
  }
});

test("close() still lets writes queued for each vault land in their own", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const b = await seeded("b");
  const svc = new VaultService();
  try {
    await svc.open(a.dir);
    await stopWatchingFully(svc);
    const release = holdQueue(svc);
    const forA = svc.addComment("SW-1", "for a");
    const opening = svc.open(b.dir);
    await until(() => svc.root === b.dir, "the second vault to take over");
    const forB = svc.addComment("SW-1", "for b");
    const closing = svc.close();
    const late = svc.addComment("SW-1", "too late");
    const refusedOpen = assert.rejects(opening, /closed/);
    const refusedLate = assert.rejects(late, (err) => err instanceof VaultError && /closed/.test(err.message));
    release();
    await closing;

    assert.deepEqual(await comments(a.dir, "SW-1"), ["for a"]);
    assert.deepEqual(await comments(b.dir, "SW-1"), ["for b"]);
    await Promise.all([forA, forB, refusedOpen, refusedLate]);
  } finally {
    await cleanUp(svc, a.dir, b.dir);
  }
});

test("with no vault open, queued calls reject rather than throw, even if one opens next", async () => {
  const a = await seeded("a");
  const svc = new VaultService();
  try {
    // Building the array would throw here if any of them threw.
    const calls = [
      svc.addComment("SW-1", "for nothing"),
      svc.createItem({ project: "SW", summary: "For nothing" }),
      svc.listTrash(),
      svc.listScratch(),
      svc.listTrashedScratch(),
      svc.prime({ project: "SW", agent: "someone" }),
      svc.snapshot(),
      svc.reload(),
      svc.refresh(),
    ];
    const refused = Promise.all(calls.map((call) => assert.rejects(call, /No vault is open/)));
    await svc.open(a.dir);
    await refused;
    assert.deepEqual(await comments(a.dir, "SW-1"), []);
  } finally {
    await cleanUp(svc, a.dir);
  }
});

test("every snapshot says which opening it is of, a late event from the last vault included", { timeout: 60_000 }, async () => {
  const a = await seeded("a");
  const b = await seeded("b");
  const svc = new VaultService();
  try {
    const opened = await svc.open(a.dir);
    await stopWatchingFully(svc);
    assert.deepEqual(
      [opened, await svc.snapshot(), await svc.reload()].map((s) => s.opening),
      [1, 1, 1],
    );

    const seen: VaultSnapshot[] = [];
    svc.onChanged((snap) => seen.push(snap));
    // A reload after a file change, caught with the first vault already read.
    let reading = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    svc.read((v) => {
      const real = v.gitStatus.bind(v);
      v.gitStatus = async () => {
        reading = true;
        await gate;
        return real();
      };
    });
    const event = (svc as unknown as { emitSnapshot(): Promise<void> }).emitSnapshot();
    await until(() => reading, "the reload to be reading the first vault");
    const opening = svc.open(b.dir);
    await until(() => svc.root === b.dir, "the second vault to take over");
    release();
    await event;

    assert.deepEqual(seen.map((s) => [s.root, s.opening]), [[a.dir, 1]], "sent after the switch, and marked as the old one");
    const second = await opening;
    assert.deepEqual([second.root, second.opening], [b.dir, 2]);
    assert.equal((await svc.snapshot()).opening, 2);
  } finally {
    await cleanUp(svc, a.dir, b.dir);
  }
});
