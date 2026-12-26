import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import { STATUSES } from "todo-vault/constants";

import { VaultService } from "../src/index.js";
import { finish, fixture } from "./helpers.js";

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
