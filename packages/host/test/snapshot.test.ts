import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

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
