import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "todo-vault";

import { removeLinkArgs } from "../src/shared/links.js";

const URL = "https://example.com/spec";

async function vaultWithLinks(
  links: Array<{ type: string; target: string; label?: string }>,
): Promise<{ vault: Vault; key: string; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "remove-link-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme" });
  // ACME-1 exists so that an item link has something to point at.
  await vault.createItem({ project: "ACME", summary: "Linked to" });
  const item = await vault.createItem({ project: "ACME", summary: "Has links" });
  for (const link of links) await vault.addLink(item.key, link);
  return { vault, key: item.key, dir };
}

/** The rows left, as "type:label" with "-" for no label, in order. */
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
