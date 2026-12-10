import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { labelChanged, relabelLinkArgs, removeLinkArgs } from "../src/link-rows.js";
import { Vault, VaultError } from "../src/vault.js";

// Moved from apps/desktop/test/remove-link.test.ts and relabel-link.test.ts
// (TV-55), assertions unchanged. Not relabel-link.test.ts: that name is taken
// by the tests of Vault.relabelLink itself.

const URL = "https://example.com/spec";

async function vaultWithLinks(
  links: Array<{ type: string; target: string; label?: string }>,
): Promise<{ vault: Vault; key: string; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "link-rows-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme" });
  // ACME-1 exists so that an item link has something to point at.
  await vault.createItem({ project: "ACME", summary: "Linked to" });
  const item = await vault.createItem({ project: "ACME", summary: "Has links" });
  for (const link of links) await vault.addLink(item.key, link);
  return { vault, key: item.key, dir };
}

/** The rows, as "type:label" with "-" for no label, in order. */
function rows(links: Array<{ type: string; label?: string }>): string[] {
  return links.map((l) => `${l.type}:${l.label ?? "-"}`);
}

test("removeLinkArgs names the clicked row, spelling no label as the empty string", () => {
  assert.deepEqual(removeLinkArgs({ type: "url", target: URL, label: "Spec" }), [URL, "url", "Spec"]);
  assert.deepEqual(removeLinkArgs({ type: "url", target: URL }), [URL, "url", ""]);
});

test("the ✕ on one of two labelled links to one target leaves the other", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([
    { type: "url", target: URL, label: "Spec" },
    { type: "url", target: URL, label: "Design" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const clicked = vault.getItem(key).links[1];
  const left = await vault.removeLink(key, ...removeLinkArgs(clicked));
  assert.deepEqual(rows(left.links), ["url:Spec"]);
});

test("the ✕ on the unlabelled row leaves the labelled one beside it, and back", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([
    { type: "url", target: URL },
    { type: "url", target: URL, label: "Spec" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const [bare, labelled] = vault.getItem(key).links;
  assert.deepEqual(rows((await vault.removeLink(key, ...removeLinkArgs(bare))).links), ["url:Spec"]);
  assert.deepEqual(rows((await vault.removeLink(key, ...removeLinkArgs(labelled))).links), []);
});

test("the ✕ on one type leaves another type pointing at the same target", async (t) => {
  // An item link and a note can both carry the text "ACME-1"; they are
  // different rows on screen and one ✕ must not take both.
  const { vault, key, dir } = await vaultWithLinks([
    { type: "note", target: "ACME-1" },
    { type: "item", target: "ACME-1", label: "blocked-by" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const note = vault.getItem(key).links[0];
  const left = await vault.removeLink(key, ...removeLinkArgs(note));
  assert.deepEqual(rows(left.links), ["item:blocked-by"]);
});

test("relabelLinkArgs names the row by its current label and trims the new one", () => {
  assert.deepEqual(relabelLinkArgs({ type: "url", target: URL, label: "Spec" }, "  Design "), {
    type: "url",
    target: URL,
    label: "Spec",
    newLabel: "Design",
  });
  // No label is spelled "", so the unlabelled row is named rather than "any".
  assert.deepEqual(relabelLinkArgs({ type: "url", target: URL }, "Spec").label, "");
  // A blank new label is "", which core reads as "remove the label".
  assert.equal(relabelLinkArgs({ type: "url", target: URL, label: "Spec" }, "   ").newLabel, "");
});

test("labelChanged ignores surrounding space and treats no label as blank", () => {
  assert.equal(labelChanged({ type: "url", target: URL, label: "Spec" }, " Spec "), false);
  assert.equal(labelChanged({ type: "url", target: URL }, "  "), false);
  assert.equal(labelChanged({ type: "url", target: URL }, "Spec"), true);
  assert.equal(labelChanged({ type: "url", target: URL, label: "Spec" }, ""), true);
});

test("relabelling the middle of three rows keeps its place and its date", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([
    { type: "url", target: "https://example.com/a", label: "A" },
    { type: "url", target: URL, label: "Spec" },
    { type: "url", target: "https://example.com/c", label: "C" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const clicked = vault.getItem(key).links[1];
  const { item, changed } = await vault.relabelLink(key, relabelLinkArgs(clicked, "Design"));
  assert.equal(changed, true);
  assert.deepEqual(rows(item.links), ["url:A", "url:Design", "url:C"]);
  assert.equal(item.links[1].addedAt, clicked.addedAt);
});

test("of two labelled rows on one target, only the clicked one is relabelled", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([
    { type: "url", target: URL, label: "Spec" },
    { type: "url", target: URL, label: "Design" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const clicked = vault.getItem(key).links[1];
  const { item } = await vault.relabelLink(key, relabelLinkArgs(clicked, "Mockups"));
  assert.deepEqual(rows(item.links), ["url:Spec", "url:Mockups"]);
});

test("a label another link to the same target carries is refused and changes nothing", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([
    { type: "url", target: URL, label: "Spec" },
    { type: "url", target: URL, label: "Design" },
  ]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const clicked = vault.getItem(key).links[1];
  await assert.rejects(
    vault.relabelLink(key, relabelLinkArgs(clicked, "Spec")),
    (err: unknown) => err instanceof VaultError && /already has a "Spec" url link/.test(err.message),
  );
  await vault.load();
  assert.deepEqual(rows(vault.getItem(key).links), ["url:Spec", "url:Design"]);
});

test("a blank label removes the label, and the unlabelled row can be given one", async (t) => {
  const { vault, key, dir } = await vaultWithLinks([{ type: "url", target: URL, label: "Spec" }]);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const labelled = vault.getItem(key).links[0];
  const cleared = (await vault.relabelLink(key, relabelLinkArgs(labelled, " "))).item;
  assert.deepEqual(rows(cleared.links), ["url:-"]);
  assert.equal("label" in cleared.links[0], false);

  const relabelled = (await vault.relabelLink(key, relabelLinkArgs(cleared.links[0], "Spec v2"))).item;
  assert.deepEqual(rows(relabelled.links), ["url:Spec v2"]);
});
