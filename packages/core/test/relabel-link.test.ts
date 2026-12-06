/**
 * Vault.relabelLink (TV-12): a link's label changes where the link stands, so
 * its addedAt, its position in the list and any field a newer build put on it
 * all survive. A remove and an add would lose all three.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseFrontmatter } from "../src/markdown.js";
import { Vault, VaultError } from "../src/vault.js";

const execFileAsync = promisify(execFile);

async function tmpVault(git = false): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-relabel-"));
  if (git) {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  }
  const vault = await Vault.init(dir, git ? { git: true } : {});
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

async function commitCount(dir: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", "HEAD"], { cwd: dir });
  return Number.parseInt(stdout.trim(), 10);
}

const pr = "https://github.com/acme/app/pull/7";
const docs = "https://example.com/docs";
const spec = "https://example.com/spec";

/** ACME-1 with three url links, the middle one carrying a nested field written by "a newer build". */
async function itemWithThreeLinks(git = false) {
  const vault = await tmpVault(git);
  const item = await vault.createItem({ project: "ACME", summary: "Carries links" });
  await vault.addLinks(item.key, [
    { type: "url", target: docs, label: "docs" },
    { type: "url", target: pr, label: "PR #6" },
    { type: "url", target: spec },
  ]);
  const file = vault.itemPath(item.key);
  const raw = await fs.readFile(file, "utf8");
  const anchor = /^(\s*)target: https:\/\/github\.com\/acme\/app\/pull\/7$/m;
  assert.match(raw, anchor, "the anchor line must be there to insert after");
  await fs.writeFile(file, raw.replace(anchor, (m, indent) => `${m}\n${indent}reviewedBy: core-worker@x`), "utf8");
  await vault.load();
  return { vault, key: item.key, file };
}

test("relabel keeps addedAt, position and an unknown nested field", async () => {
  const { vault, key, file } = await itemWithThreeLinks();
  const before = vault.getItem(key).links;
  assert.equal((before[1] as Record<string, unknown>).reviewedBy, "core-worker@x");

  const { item, changed } = await vault.relabelLink(key, { type: "url", target: pr, newLabel: "PR #7" });
  assert.equal(changed, true);
  assert.deepEqual(
    item.links.map((l) => [l.target, l.label]),
    [
      [docs, "docs"],
      [pr, "PR #7"],
      [spec, undefined],
    ],
    "same order, only the middle label changed",
  );
  assert.equal(item.links[1].addedAt, before[1].addedAt);

  await vault.load();
  const onDisk = parseFrontmatter(await fs.readFile(file, "utf8")).data as { links: Array<Record<string, unknown>> };
  assert.equal(onDisk.links[1].label, "PR #7");
  assert.equal(onDisk.links[1].reviewedBy, "core-worker@x", "the newer build's field is still on disk");
  assert.equal(onDisk.links[1].addedAt, before[1].addedAt);
});

test("the label keeps its place among the entry's keys, and an unlabelled link gets one after target", async () => {
  const { vault, key, file } = await itemWithThreeLinks();
  const keysOf = async (i: number) =>
    Object.keys((parseFrontmatter(await fs.readFile(file, "utf8")).data as { links: object[] }).links[i]);
  // Loading puts the known keys in schema order with unknown ones after, and the
  // relabelled entry is written in that same order, as any other write would.
  await vault.relabelLink(key, { type: "url", target: pr, newLabel: "PR #7" });
  assert.deepEqual(await keysOf(1), ["type", "target", "label", "addedAt", "reviewedBy"]);

  await vault.relabelLink(key, { type: "url", target: spec, newLabel: "spec" });
  assert.deepEqual(await keysOf(2), ["type", "target", "label", "addedAt"]);
});

test("newLabel \"\" removes the label key rather than storing an empty string", async () => {
  const { vault, key, file } = await itemWithThreeLinks();
  const { item } = await vault.relabelLink(key, { type: "url", target: docs, newLabel: "" });
  assert.equal("label" in item.links[0], false);
  const onDisk = parseFrontmatter(await fs.readFile(file, "utf8")).data as { links: object[] };
  assert.equal("label" in onDisk.links[0], false);
});

test("a same-label call writes nothing and makes no commit", async () => {
  const { vault, key } = await itemWithThreeLinks(true);
  const commits = await commitCount(vault.root);
  const updated = vault.getItem(key).updated;

  const same = await vault.relabelLink(key, { type: "url", target: pr, newLabel: "PR #6" });
  assert.equal(same.changed, false);
  const unlabelled = await vault.relabelLink(key, { type: "url", target: spec, newLabel: "" });
  assert.equal(unlabelled.changed, false, "a missing label and \"\" are the same label");
  assert.equal(vault.getItem(key).updated, updated);
  assert.equal(await commitCount(vault.root), commits);

  await vault.relabelLink(key, { type: "url", target: pr, newLabel: "PR #7" });
  assert.equal(await commitCount(vault.root), commits + 1, "a real relabel is one commit");
});

test("with several labels on one target, the label picks one, and leaving it out refuses", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "Source" });
  const b = await vault.createItem({ project: "ACME", summary: "Target" });
  await vault.addLinks(a.key, [
    { type: "item", target: b.key, label: "discovered-from" },
    { type: "item", target: b.key, label: "blocked-by" },
  ]);

  await assert.rejects(
    vault.relabelLink(a.key, { type: "item", target: b.key, newLabel: "related" }),
    (err: unknown) => {
      assert.ok(err instanceof VaultError);
      // The whole message is pinned: it is the text MCP agents receive.
      assert.equal(
        err.message,
        `${a.key} has 2 item links to ${b.key}, labelled "discovered-from", "blocked-by". ` +
          `Name the label of the one to relabel.`,
      );
      return true;
    },
  );

  const { item } = await vault.relabelLink(a.key, {
    type: "item",
    target: b.key,
    label: "blocked-by",
    newLabel: "related",
  });
  assert.deepEqual(
    item.links.map((l) => l.label),
    ["discovered-from", "related"],
  );
  // The other item's backlink is computed from the source's links, so it reads the new label.
  assert.deepEqual(vault.backlinks(b.key).map((i) => i.key), [a.key]);
  const fromA = vault.getItem(a.key).links.filter((l) => l.target === b.key).map((l) => l.label);
  assert.deepEqual(fromA, ["discovered-from", "related"]);
});

test("a newLabel another link to the same target carries is refused", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "Source" });
  const b = await vault.createItem({ project: "ACME", summary: "Target" });
  await vault.addLinks(a.key, [
    { type: "item", target: b.key, label: "discovered-from" },
    { type: "item", target: b.key },
  ]);
  await assert.rejects(
    vault.relabelLink(a.key, { type: "item", target: b.key, label: "", newLabel: "discovered-from" }),
    /already has a "discovered-from" item link to ACME-2/,
  );
  await assert.rejects(
    vault.relabelLink(a.key, { type: "item", target: b.key, label: "discovered-from", newLabel: "" }),
    /already has an unlabelled item link to ACME-2/,
  );
  assert.deepEqual(
    vault.getItem(a.key).links.map((l) => l.label),
    ["discovered-from", undefined],
    "nothing changed",
  );
});

test("no matching link is refused, naming what was asked for", async () => {
  const { vault, key } = await itemWithThreeLinks();
  await assert.rejects(
    vault.relabelLink(key, { type: "file", target: pr, newLabel: "x" }),
    /ACME-1 has no file link to https:\/\/github\.com\/acme\/app\/pull\/7$/,
  );
  await assert.rejects(
    vault.relabelLink(key, { type: "url", target: pr, label: "PR #5", newLabel: "x" }),
    /has no url link to .* labelled "PR #5"/,
  );
  await assert.rejects(
    vault.relabelLink(key, { type: "url", target: pr, label: "", newLabel: "x" }),
    /has no url link to .* without a label/,
  );
});

test("relabelling a link on a pushed item drifts it and leaves the pushed hash alone", async () => {
  const { vault, key } = await itemWithThreeLinks();
  const pushed = await vault.markPushed(key, "ENG-7", "10070");
  assert.equal(pushed.sync.state, "pushed");
  const hash = pushed.sync.contentHash;

  const { item } = await vault.relabelLink(key, { type: "url", target: pr, newLabel: "PR #7" });
  assert.equal(item.sync.state, "drifted");
  assert.equal(item.sync.contentHash, hash);
});
