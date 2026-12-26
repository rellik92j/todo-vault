import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";

import { STATUSES } from "todo-vault/constants";

import { VaultService } from "../src/index.js";
import { finish, fixture, stopWatchingFully } from "./helpers.js";

test("projects carry open and total counts, and hidden for an archived one", async () => {
  const f = await fixture();
  try {
    const second = await f.svc.createItem({ project: "ACME", summary: "Finished" });
    await f.svc.transition(second.key, "done");
    await f.svc.createProject({ key: "OLD", name: "Old" });
    await f.svc.hideProject("OLD");

    const snap = await f.svc.snapshot();
    const acme = snap.projects.find((p) => p.key === "ACME");
    const old = snap.projects.find((p) => p.key === "OLD");
    assert.equal(acme?.openItems, 1);
    assert.equal(acme?.totalItems, 2);
    assert.equal(acme?.hidden, false);
    assert.equal(old?.hidden, true);
    assert.equal(snap.root, f.dir);
    assert.ok(snap.git, "git status is on the snapshot");
    assert.ok(!Number.isNaN(Date.parse(snap.loadedAt)));
  } finally {
    await finish(f);
  }
});

test("each project's counts are the totals listItems gives, whatever is in it (TV-104)", async () => {
  const f = await fixture();
  try {
    await f.svc.stopWatching();
    // ACME gets one item in every status, OPS only closed ones, NONE nothing.
    for (const status of STATUSES) await f.outside.createItem({ project: "ACME", summary: status, status });
    await f.outside.createProject({ key: "OPS", name: "Operations" });
    await f.outside.createItem({ project: "OPS", summary: "Finished", status: "done" });
    await f.outside.createItem({ project: "OPS", summary: "Dropped", status: "disregard" });
    await f.outside.createProject({ key: "NONE", name: "Empty" });
    await f.outside.hideProject("OPS");

    const snap = await f.svc.snapshot();
    const counts = Object.fromEntries(snap.projects.map((p) => [p.key, [p.openItems, p.totalItems]]));
    // The fixture's seed item is open too. Two of the six statuses are closed.
    assert.deepEqual(counts, { ACME: [5, 7], NONE: [0, 0], OPS: [0, 2] });
    for (const { key, openItems, totalItems } of snap.projects) {
      assert.equal(openItems, f.svc.listItems({ project: key, open: true }).total, `${key} open`);
      assert.equal(totalItems, f.svc.listItems({ project: key }).total, `${key} total`);
    }
  } finally {
    await finish(f);
  }
});

test("a snapshot holds every item once, in work order, past listItems' page size (TV-102)", async () => {
  const f = await fixture();
  try {
    await f.svc.stopWatching();
    // Copies of the seed item's file, since 1,000 createItem calls would each
    // take the write lock. Priorities and closed statuses are mixed in so work
    // order differs from key order across all three pages.
    const seed = await fs.readFile(path.join(f.dir, "items", `${f.key}.md`), "utf8");
    const priorities = ["highest", "high", "medium", "low", "lowest"];
    const total = 1203;
    for (let n = 2; n <= total; n += 1) {
      const text = seed
        .replace(/^key: .*$/m, `key: ACME-${n}`)
        .replace(/^id: .*$/m, `id: ${randomUUID()}`)
        .replace(/^summary: .*$/m, `summary: Item ${n}`)
        .replace(/^priority: .*$/m, `priority: ${priorities[n % 5]}`)
        .replace(/^status: .*$/m, `status: ${n % 2 ? "done" : "todo"}`);
      await fs.writeFile(path.join(f.dir, "items", `ACME-${n}.md`), text);
    }

    const snap = await f.svc.snapshot();
    assert.equal(snap.errors[0], undefined);
    assert.equal(snap.items.length, total);
    assert.equal(new Set(snap.items.map((i) => i.key)).size, total, "no item appears twice");
    assert.equal(snap.projects.find((p) => p.key === "ACME")?.totalItems, total);

    // The order is listItems' own: page by page, the same rows.
    for (let offset = 0; offset < total; offset += 500) {
      assert.deepEqual(
        snap.items.slice(offset, offset + 500).map((i) => i.key),
        f.svc.listItems({ limit: 500, offset }).items.map((i) => i.key),
      );
    }
  } finally {
    await finish(f);
  }
});

test("an item and a scratch note that do not parse are both reported in errors", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.dir, "items", "ACME-99.md"), "---\nkey: [unclosed\n---\n");
    await fs.writeFile(path.join(f.dir, "scratch", "broken.md"), "---\ncreated: [unclosed\n---\n");

    const snap = await f.svc.snapshot();
    assert.ok(snap.errors.some((e) => e.includes("ACME-99")), `item error in ${JSON.stringify(snap.errors)}`);
    assert.ok(snap.errors.some((e) => e.includes("broken")), `scratch error in ${JSON.stringify(snap.errors)}`);
    assert.ok(snap.items.some((i) => i.key === f.key), "the good item still loads");
  } finally {
    await finish(f);
  }
});

test("scratch is newest first, and trashCount counts trashed items and notes", async () => {
  const f = await fixture();
  try {
    const first = await f.svc.addScratch("older note");
    const second = await f.svc.addScratch("newer note");
    let snap = await f.svc.snapshot();
    assert.deepEqual(
      snap.scratch.map((n) => n.id),
      [second.id, first.id],
    );
    assert.equal(snap.trashCount, 0);

    await f.svc.removeScratch(first.id);
    await f.svc.deleteItem(f.key, false);
    snap = await f.svc.snapshot();
    assert.equal(snap.trashCount, 2);
    assert.deepEqual(
      snap.scratch.map((n) => n.id),
      [second.id],
    );
  } finally {
    await finish(f);
  }
});

test("trashCount opens no trashed file, and is what the two lists come to (TV-170)", async () => {
  const f = await fixture();
  try {
    await stopWatchingFully(f.svc);
    const note = await f.svc.addScratch("a note");
    await f.svc.removeScratch(note.id);
    await f.svc.deleteItem(f.key, false);

    const items = path.join(f.dir, ".trash", "items");
    const scratch = path.join(f.dir, ".trash", "scratch");
    const stamp = "2026-10-01T14-02-11-123Z";
    const broken = "---\nkey: [unclosed\n---\n";
    // Listed, though unlabelled: files that do not parse, and folders named
    // like files, which cannot be read at all.
    await fs.writeFile(path.join(items, `ACME-7-${stamp}.md`), broken);
    await fs.mkdir(path.join(items, `ACME-8-${stamp}.md`));
    await fs.writeFile(path.join(scratch, `${randomUUID()}-${stamp}.md`), broken);
    await fs.mkdir(path.join(scratch, `${randomUUID()}-${stamp}.md`));
    // Not listed: an attachments folder, and names that are no trashed file's.
    await fs.mkdir(path.join(items, `ACME-7-${stamp}-attachments`));
    await fs.writeFile(path.join(items, "ACME-9.md"), "no stamp");
    await fs.writeFile(path.join(items, "notes.md"), "no key");
    await fs.writeFile(path.join(items, `ACME-9-${stamp}.md.tmp`), "not .md");
    await fs.writeFile(path.join(scratch, `${randomUUID()}.md`), "no stamp");
    await fs.writeFile(path.join(scratch, `ACME-9-${stamp}.md`), "no note id");

    const listedItems = await f.svc.listTrash();
    const listedNotes = await f.svc.listTrashedScratch();
    assert.equal(listedItems.length, 3);
    assert.equal(listedNotes.length, 3);
    assert.equal(listedItems.filter((e) => e.summary === undefined).length, 2);
    assert.equal(listedNotes.filter((e) => e.preview === undefined).length, 2);

    // Core reads files with these. The lists come last, to show that
    // the watch would have seen a trashed file opened.
    const opened: string[] = [];
    const inTrash = (p: unknown): boolean => String(p).includes(`${path.sep}.trash${path.sep}`);
    const real = { readFile: fs.readFile, open: fs.open };
    const mocks = (["readFile", "open"] as const).map((name) =>
      mock.method(fs, name, (...args: unknown[]) => {
        if (inTrash(args[0])) opened.push(String(args[0]));
        return Reflect.apply(real[name], fs, args);
      }),
    );
    try {
      assert.equal((await f.svc.snapshot()).trashCount, 6);
      assert.equal((await f.svc.reload()).trashCount, 6);
      assert.deepEqual(opened, []);
      await f.svc.listTrash();
      await f.svc.listTrashedScratch();
      assert.equal(opened.length, 6);
    } finally {
      for (const m of mocks) m.mock.restore();
    }
  } finally {
    await finish(f);
  }
});

test("looksLikeVault and isEmptyish tell a vault, an empty folder and neither apart", async () => {
  const f = await fixture();
  try {
    assert.equal(await VaultService.looksLikeVault(f.dir), true);
    assert.equal(await VaultService.isEmptyish(f.dir), false);
    const empty = path.join(f.dir, "attachments", "nothing-here");
    await fs.mkdir(empty, { recursive: true });
    assert.equal(await VaultService.looksLikeVault(empty), false);
    assert.equal(await VaultService.isEmptyish(empty), true);
  } finally {
    await finish(f);
  }
});
