import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { Vault } from "todo-vault";
import { backlogOrder, boardColumns } from "todo-vault/ordering";

import { VaultService, type VaultSnapshot } from "../src/index.js";
import { finish, sleep, stopWatchingFully, until } from "./helpers.js";

/**
 * What opening a vault and editing it read, and that nothing changed while the
 * watcher starts is lost (TV-105).
 */

/** The private parts these tests hold still, so that nothing depends on how fast the watcher starts. */
interface Internals {
  watcher: unknown;
  startWatching: (...args: unknown[]) => void;
  checkOnceWatching: (...args: unknown[]) => Promise<void>;
  emitSnapshot: () => Promise<void>;
}

function internals(svc: VaultService): Internals {
  return svc as unknown as Internals;
}

/** A vault with items ACME-1 to ACME-<n>, not opened by any service. */
async function seeded(n: number): Promise<{ dir: string; outside: Vault }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-open-"));
  const outside = await Vault.init(dir);
  await outside.createProject({ key: "ACME", name: "Acme" });
  for (let i = 1; i <= n; i++) await outside.createItem({ project: "ACME", summary: `Item ${i}` });
  await outside.ensureScratchDir();
  return { dir, outside };
}

/** Run `svc`'s check on "ready" as usual, and return a promise for the end of it. */
function checkDone(svc: VaultService): Promise<void> {
  const inner = internals(svc);
  const real = inner.checkOnceWatching.bind(svc);
  return new Promise((resolve) => {
    inner.checkOnceWatching = async (...args) => {
      await real(...args);
      resolve();
    };
  });
}

/** Keep the watcher from starting until the function this returns is called. */
function holdWatcher(svc: VaultService): () => void {
  const inner = internals(svc);
  const real = inner.startWatching.bind(svc);
  let start: (() => void) | undefined;
  inner.startWatching = (...args) => {
    start = () => real(...args);
  };
  return () => {
    assert.ok(start, "the service has asked for a watcher");
    start();
  };
}

/** Move the clock on, so that the files just written count as settled (core's load-cache.ts). */
function later(t: TestContext): void {
  const real = Date.now.bind(Date);
  const now = mock.method(Date, "now", () => real() + 3_600_000);
  t.after(() => now.mock.restore());
}

function countReads(t: TestContext, dir: string): () => string[] {
  let names: string[] = [];
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const read = mock.method(fs, "readFile", async (...args: unknown[]) => {
    const file = String(args[0]);
    if (path.dirname(file) === path.join(dir, "items")) names.push(path.basename(file));
    return real(...args);
  });
  t.after(() => read.mock.restore());
  return () => {
    const seen = names.sort();
    names = [];
    return seen;
  };
}

test("opening a vault reads each item file once, and an unchanged one sends no event", { timeout: 60_000 }, async (t) => {
  const { dir } = await seeded(4);
  const svc = new VaultService();
  try {
    later(t);
    const reads = countReads(t, dir);
    const checked = checkDone(svc);
    let events = 0;
    svc.onChanged(() => events++);

    const snap = await svc.open(dir);
    assert.equal(snap.items.length, 4);
    await checked;
    assert.deepEqual(reads(), ["ACME-1.md", "ACME-2.md", "ACME-3.md", "ACME-4.md"]);
    assert.equal(events, 0);
  } finally {
    await finish({ svc, dir });
  }
});

test("a change made after the opening load and before the watcher starts is reported", async () => {
  const { dir, outside } = await seeded(2);
  const svc = new VaultService();
  try {
    const startWatcher = holdWatcher(svc);
    const seen: VaultSnapshot[] = [];
    svc.onChanged((snap) => seen.push(snap));

    const opened = await svc.open(dir);
    await outside.updateItem("ACME-2", { summary: "Changed while opening" });
    const note = await outside.addScratch("jotted while opening");
    assert.ok(!opened.items.some((i) => i.summary === "Changed while opening"));

    // What is there when the watcher starts is, to it, how things always were.
    startWatcher();
    await until(() => seen.length > 0, "an event for the change");
    assert.ok(seen[0].items.some((i) => i.summary === "Changed while opening"));
    assert.ok(seen[0].scratch.some((n) => n.id === note.id));
    await sleep(600);
    assert.equal(seen.length, 1, "the change was reported once");
  } finally {
    await finish({ svc, dir });
  }
});

test("a change shown by a snapshot and undone before the watcher is ready is reported", async (t) => {
  for (const how of ["snapshot", "reload", "changed event"] as const) {
    await t.test(how, async () => {
      const { dir, outside } = await seeded(2);
      const svc = new VaultService();
      try {
        const startWatcher = holdWatcher(svc);
        const seen: VaultSnapshot[] = [];
        svc.onChanged((snap) => seen.push(snap));
        await svc.open(dir);

        const file = path.join(dir, "items", "ACME-2.md");
        const before = await fs.readFile(file, "utf8");
        await outside.updateItem("ACME-2", { summary: "Soon undone" });
        const shown =
          how === "snapshot" ? await svc.snapshot()
          : how === "reload" ? await svc.reload()
          : (await internals(svc).emitSnapshot(), seen[0]);
        assert.ok(shown.items.some((i) => i.summary === "Soon undone"));
        seen.length = 0;
        await fs.writeFile(file, before);

        // The disk is now as open() found it, but not as the host last saw it.
        startWatcher();
        await until(() => seen.length > 0, "an event for the undone change", 30_000);
        assert.ok(!seen[0].items.some((i) => i.summary === "Soon undone"));
      } finally {
        await finish({ svc, dir });
      }
    });
  }
});

test("a change that only one caller was shown is still sent to every listener", { timeout: 60_000 }, async () => {
  const { dir, outside } = await seeded(2);
  const svc = new VaultService();
  try {
    const startWatcher = holdWatcher(svc);
    const checked = checkDone(svc);
    const seen: VaultSnapshot[] = [];
    svc.onChanged((snap) => seen.push(snap));
    await svc.open(dir);
    await outside.updateItem("ACME-2", { summary: "Changed while opening" });
    // A view fed by open() and by events has not heard of what this returned.
    await svc.snapshot();
    startWatcher();
    await checked;
    assert.equal(seen.length, 1);
    assert.ok(seen[0].items.some((i) => i.summary === "Changed while opening"));
  } finally {
    await finish({ svc, dir });
  }
});

test("a change already sent as an event is not sent again when the watcher is ready", { timeout: 60_000 }, async () => {
  const { dir, outside } = await seeded(2);
  const svc = new VaultService();
  try {
    const startWatcher = holdWatcher(svc);
    const checked = checkDone(svc);
    let events = 0;
    svc.onChanged(() => events++);
    await svc.open(dir);
    await outside.updateItem("ACME-2", { summary: "Changed while opening" });
    await internals(svc).emitSnapshot();
    assert.equal(events, 1);
    startWatcher();
    await checked;
    assert.equal(events, 1);
  } finally {
    await finish({ svc, dir });
  }
});

/** Make the next listing of the scratch pad fail, as a folder another program holds does. */
function failScratchOnce(t: TestContext): void {
  const real = Vault.prototype.listScratch;
  let failed = false;
  const list = mock.method(Vault.prototype, "listScratch", async function (this: Vault, ...args: Parameters<typeof real>) {
    if (failed) return real.apply(this, args);
    failed = true;
    throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
  });
  t.after(() => list.mock.restore());
}

test("a vault whose opening snapshot fails is still watched", async (t) => {
  const { dir, outside } = await seeded(2);
  const svc = new VaultService();
  try {
    failScratchOnce(t);
    let ready = false;
    void checkDone(svc).then(() => (ready = true));
    const seen: VaultSnapshot[] = [];
    svc.onChanged((snap) => seen.push(snap));
    await assert.rejects(svc.open(dir), /EBUSY/);

    // What the desktop app does next: the vault is open, so its page asks for it.
    assert.equal(svc.isOpen, true);
    assert.equal((await svc.snapshot()).items.length, 2);
    await until(() => ready, "the watcher to be ready", 30_000);
    assert.equal(seen.length, 0, "the snapshot since then was current");
    await outside.updateItem("ACME-2", { summary: "Changed later" });
    await until(() => seen.length > 0, "an event for the change", 30_000);
    assert.ok(seen[0].items.some((i) => i.summary === "Changed later"));
  } finally {
    await finish({ svc, dir });
  }
});

test("a vault whose opening snapshot fails is sent once the watcher is ready, if nobody has asked for it", async (t) => {
  const { dir } = await seeded(2);
  const svc = new VaultService();
  try {
    failScratchOnce(t);
    const seen: VaultSnapshot[] = [];
    svc.onChanged((snap) => seen.push(snap));
    await assert.rejects(svc.open(dir), /EBUSY/);
    await until(() => seen.length > 0, "the vault", 30_000);
    assert.equal(seen[0].items.length, 2);
  } finally {
    await finish({ svc, dir });
  }
});

test("closing while the opening snapshot is failing starts no watcher", async (t) => {
  const { dir } = await seeded(1);
  const svc = new VaultService();
  try {
    const start = mock.method(internals(svc), "startWatching");
    let closing: Promise<void> | undefined;
    const list = mock.method(Vault.prototype, "listScratch", async () => {
      closing = svc.close();
      throw new Error("EBUSY: resource busy");
    });
    t.after(() => list.mock.restore());
    await assert.rejects(svc.open(dir), /EBUSY/);
    await closing;
    assert.equal(start.mock.callCount(), 0);
    assert.equal(internals(svc).watcher, undefined);
  } finally {
    await finish({ svc, dir });
  }
});

test("open() reports a file that will not parse, from the one load it makes", async () => {
  const { dir } = await seeded(1);
  const svc = new VaultService();
  try {
    await fs.writeFile(path.join(dir, "items", "ACME-9.md"), "---\nthis: [is not valid\n---\n");
    const snap = await svc.open(dir);
    assert.equal(snap.errors.length, 1);
    assert.match(snap.errors[0], /ACME-9\.md/);
  } finally {
    await finish({ svc, dir });
  }
});

test("closing before the watcher is ready sends nothing and leaves no watcher", async () => {
  const { dir, outside } = await seeded(1);
  const svc = new VaultService();
  try {
    const startWatcher = holdWatcher(svc);
    let events = 0;
    svc.onChanged(() => events++);
    await svc.open(dir);
    await outside.updateItem("ACME-1", { summary: "Changed while opening" });
    startWatcher();
    await svc.close();
    assert.equal(internals(svc).watcher, undefined);
    await sleep(600);
    assert.equal(events, 0);
    // On Windows a handle left in the folder makes this fail. No retries, so it would show.
    await fs.rm(dir, { recursive: true, force: true });
  } finally {
    await finish({ svc, dir });
  }
});

test("closing while the check at ready is running waits for it, and sends nothing", { timeout: 60_000 }, async () => {
  const { dir, outside } = await seeded(1);
  const svc = new VaultService();
  try {
    const startWatcher = holdWatcher(svc);
    let events = 0;
    svc.onChanged(() => events++);
    await svc.open(dir);
    await outside.updateItem("ACME-1", { summary: "Changed while opening" });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    svc.read((v) => {
      const real = v.gitStatus.bind(v);
      v.gitStatus = async () => {
        reached = true;
        await gate;
        return real();
      };
    });
    startWatcher();
    await until(() => reached, "the check to be reading", 30_000);
    const closing = svc.close();
    release();
    await closing;
    assert.equal(events, 0, "the check found a change, but the service was closed by then");
  } finally {
    await finish({ svc, dir });
  }
});

test("opening a second vault while the first is opening watches only the second", async () => {
  const first = await seeded(1);
  const second = await seeded(2);
  const svc = new VaultService();
  try {
    const started: string[] = [];
    const inner = internals(svc);
    const real = inner.startWatching.bind(svc);
    inner.startWatching = (...args) => {
      started.push(String(args[0]));
      if (args[0] === path.resolve(second.dir)) real(...args);
    };
    // Held at the first vault's snapshot until the second has been opened.
    let secondOpen: Promise<VaultSnapshot> | undefined;
    const gitStatus = Vault.prototype.gitStatus;
    const patched = mock.method(Vault.prototype, "gitStatus", async function (this: Vault) {
      if (this.root === path.resolve(first.dir)) {
        secondOpen ??= svc.open(second.dir);
        await until(() => svc.root === path.resolve(second.dir), "the second vault to take over");
      }
      return gitStatus.call(this);
    });
    try {
      const snap = await svc.open(first.dir);
      assert.equal(snap.root, path.resolve(first.dir), "each caller gets the vault it asked for");
      assert.equal((await secondOpen)?.root, path.resolve(second.dir));
    } finally {
      patched.mock.restore();
    }
    // A watcher nothing holds any more would keep this process from ending.
    assert.deepEqual(started, [path.resolve(second.dir)]);
  } finally {
    await finish({ svc, dir: second.dir });
    await fs.rm(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("an edit, the snapshot after it and the watcher's reload read only the edited file", async (t) => {
  const { dir } = await seeded(5);
  const svc = new VaultService();
  try {
    await svc.open(dir);
    await stopWatchingFully(svc);
    later(t);
    await svc.snapshot();
    const reads = countReads(t, dir);

    await svc.updateItem("ACME-3", { priority: "high" });
    assert.deepEqual(reads(), ["ACME-3.md"], "the write: once, under the lock");
    assert.equal((await svc.snapshot()).items.find((i) => i.key === "ACME-3")?.priority, "high");
    assert.deepEqual(reads(), ["ACME-3.md"], "the snapshot: the file the write replaced");
    await internals(svc).emitSnapshot();
    assert.deepEqual(reads(), [], "the reload: nothing has changed since");
    await svc.refresh();
    assert.deepEqual(reads(), []);

    await svc.reload();
    assert.equal(reads().length, 5, "a manual refresh reads every file");
  } finally {
    await finish({ svc, dir });
  }
});

test("a snapshot taken while items/ cannot be listed keeps the items and says why", async (t) => {
  const { dir } = await seeded(3);
  const svc = new VaultService();
  try {
    await svc.open(dir);
    await stopWatchingFully(svc);
    const real = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    const readdir = mock.method(fs, "readdir", async (...args: unknown[]) => {
      if (String(args[0]) === path.join(dir, "items")) throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
      return real(...args);
    });
    t.after(() => readdir.mock.restore());

    const found = await svc.refresh();
    assert.equal(found.items, 3);
    assert.match(found.errors[0], /^items: the folder could not be listed/);
    assert.equal(svc.read((v) => v.hasItem("ACME-1")), true, "a check before a write must not take it for deleted");
    const snap = await svc.snapshot();
    assert.equal(snap.items.length, 3);
    assert.match(snap.errors[0], /^items: the folder could not be listed/);
    readdir.mock.restore();
  } finally {
    await finish({ svc, dir });
  }
});

test("no read a host makes changes an item in place", async (t) => {
  const { dir, outside } = await seeded(5);
  await outside.updateItem("ACME-1", { labels: ["b", "a"], dueDate: "2026-12-01", addDependsOn: ["ACME-2"] });
  await outside.updateItem("ACME-2", { assignee: "worker@x", cadence: "daily" });
  await outside.updateItem("ACME-4", { labels: ["needs-user"] });
  await outside.addComment("ACME-2", "HANDOFF\nState: x");
  await outside.addLink("ACME-3", { type: "item", target: "ACME-1" });
  const svc = new VaultService();
  try {
    await svc.open(dir);
    await stopWatchingFully(svc);
    later(t);
    const first = await svc.snapshot();
    const freeze = (value: unknown): void => {
      if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
      Object.freeze(value);
      Object.values(value).forEach(freeze);
    };
    freeze(first.items);

    const second = await svc.snapshot();
    const again = new Map(second.items.map((i) => [i.key, i]));
    for (const item of first.items) assert.equal(again.get(item.key), item, `${item.key} is the same object`);

    svc.listItems({ sort: "rank" });
    for (const scope of ["today", "week", "month"] as const) svc.getAgenda(scope);
    for (const { key } of second.items) {
      svc.getRelated(key);
      svc.getDependencies(key);
    }
    await svc.prime({ project: "ACME", agent: "worker" });
    // The rules an embedder draws its views with.
    boardColumns(second.items, second.projects.map((p) => p.key));
    backlogOrder([...second.items]);
  } finally {
    await finish({ svc, dir });
  }
});
