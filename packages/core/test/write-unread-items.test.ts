// TV-127: a write re-reads its item under the lock, and a file that could not
// be read then was passed over. The write went on from the older copy in
// memory, replaced the file with it, and reported success.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { Vault } from "../src/vault.js";

/** A hand edit whose YAML does not parse, with text nobody wants to lose. */
const BROKEN = "---\nkey: ACME-1\nsummary: [half an edit\n---\n\nTyped by hand.\n";

/** ACME-1 to ACME-4, unranked, and OPS-1. */
async function vaultOf(): Promise<Vault> {
  const vault = await Vault.init(await fs.mkdtemp(path.join(os.tmpdir(), "vault-write-unread-")));
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  for (const summary of ["One", "Two", "Three", "Four"]) await vault.createItem({ project: "ACME", summary });
  await vault.createItem({ project: "OPS", summary: "Outside" });
  await vault.updateItem("ACME-1", { cadence: "daily" });
  await vault.addLink("ACME-1", { type: "url", target: "https://example.com", label: "old" });
  await vault.tickItem("ACME-1", "2026-12-01");
  return vault;
}

const itemFile = (vault: Vault, name: string) => path.join(vault.root, "items", name);

/** Every file in the vault, by path, with its text. */
async function filesOf(vault: Vault): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(vault.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(vault.root, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

const failure = (code: string) => Object.assign(new Error(`${code}: no access`), { code });

/** Fail reads of `name`, the first `times` times. Returns what turns that off. */
function deny(t: TestContext, vault: Vault, name: string, times = Infinity, code = "EACCES"): () => void {
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let left = times;
  const mocked = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === itemFile(vault, name) && left-- > 0) throw failure(code);
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return stop;
}

/** Fail to list `items/`. */
function denyListing(t: TestContext, vault: Vault): () => void {
  const real = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const mocked = mock.method(fs, "readdir", async (...args: unknown[]) => {
    if (String(args[0]) === vault.itemsDir) throw failure("EACCES");
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return stop;
}

/** Every write of one existing item, on ACME-1. */
function singleWrites(vault: Vault, source: string): Record<string, () => Promise<unknown>> {
  return {
    updateItem: () => vault.updateItem("ACME-1", { summary: "New" }),
    "updateItem addLabels": () => vault.updateItem("ACME-1", { addLabels: ["x"] }),
    "updateItem addDependsOn": () => vault.updateItem("ACME-1", { addDependsOn: ["ACME-2"] }),
    transition: () => vault.transition("ACME-1", "in_progress"),
    claim: () => vault.claim("ACME-1", "agent"),
    tickItem: () => vault.tickItem("ACME-1", "2026-12-02"),
    "tickItem, already ticked": () => vault.tickItem("ACME-1", "2026-12-01"),
    untickItem: () => vault.untickItem("ACME-1", "2026-12-01"),
    addComment: () => vault.addComment("ACME-1", "Hello"),
    addLink: () => vault.addLink("ACME-1", { type: "item", target: "ACME-2" }),
    removeLink: () => vault.removeLink("ACME-1", "https://example.com"),
    relabelLink: () => vault.relabelLink("ACME-1", { type: "url", target: "https://example.com", newLabel: "new" }),
    addAttachment: () => vault.addAttachment("ACME-1", source),
    "addAttachment, linked": () => vault.addAttachment("ACME-1", source, { copy: false }),
    markPushed: () => vault.markPushed("ACME-1", "ENG-1"),
    moveItem: () => vault.moveItem("ACME-1", { after: "ACME-2" }),
  };
}

async function sourceFile(): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-write-unread-src-")), "notes.txt");
  await fs.writeFile(file, "new text");
  return file;
}

// -------------------------------------------------------- one item's writes

test("no write of one item replaces a file broken by hand after the last load", async () => {
  const vault = await vaultOf();
  const source = await sourceFile();
  // A refused attachment must not replace the bytes of an earlier one either.
  await fs.mkdir(vault.attachmentDir("ACME-1"), { recursive: true });
  await fs.writeFile(path.join(vault.attachmentDir("ACME-1"), "notes.txt"), "old text");
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const before = await filesOf(vault);
  for (const [name, write] of Object.entries(singleWrites(vault, source))) {
    await assert.rejects(
      write(),
      /^VaultError: ACME-1 was not changed, because its file cannot be read\. .*: items\/ACME-1\.md: Frontmatter is not valid YAML/,
      name,
    );
    assert.deepEqual(await filesOf(vault), before, name);
  }
});

test("nor one that cannot be opened, with items/ listed or not", async (t) => {
  for (const listed of [true, false]) {
    const vault = await vaultOf();
    const source = await sourceFile();
    const before = await filesOf(vault);
    const undo = [deny(t, vault, "ACME-1.md")];
    if (!listed) {
      undo.push(denyListing(t, vault));
      // What was loaded stays, so the older copy is there to be written.
      assert.equal((await vault.load()).items, 5);
    }
    // Each waits out the retries, so only one of every kind that differs in how it asks.
    const all = singleWrites(vault, source);
    const names = ["updateItem", "claim", "addComment", "addAttachment", "moveItem"];
    const writes = names.map((name) => [name, all[name]] as const);
    const results = await Promise.allSettled(writes.map(([, write]) => write()));
    for (const stop of undo.reverse()) stop();
    results.forEach((result, i) => {
      assert.equal(result.status, "rejected", writes[i][0]);
      assert.match(
        String((result as PromiseRejectedResult).reason),
        /ACME-1 was not changed, .*: items\/ACME-1\.md: EACCES: no access$/,
        writes[i][0],
      );
    });
    assert.deepEqual(await filesOf(vault), before);
  }
});

test("nor one that fails the schema, or declares another key", async () => {
  const vault = await vaultOf();
  const good = await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8");
  for (const [text, reason] of [
    [good.replace("status: todo", "status: nonsense"), /items\/ACME-1\.md: status: /],
    [good.replace("key: ACME-1", "key: ACME-9"), /items\/ACME-1\.md: it declares key: ACME-9$/],
    ["", /items\/ACME-1\.md: /],
  ] as const) {
    assert.notEqual(text, good);
    await fs.writeFile(itemFile(vault, "ACME-1.md"), text);
    await assert.rejects(vault.addComment("ACME-1", "Hello"), reason);
    assert.equal(await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8"), text);
  }
  // Once it is fixed the write goes through, on top of the edit.
  await fs.writeFile(itemFile(vault, "ACME-1.md"), good.replace("summary: One", "summary: By hand"));
  assert.equal((await vault.addComment("ACME-1", "Hello")).summary, "By hand");
});

test("a file that is busy for a moment is read again rather than refused", async (t) => {
  const vault = await vaultOf();
  const file = itemFile(vault, "ACME-1.md");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("summary: One", "summary: By hand"));
  deny(t, vault, "ACME-1.md", 2, "EBUSY");
  const item = await vault.addComment("ACME-1", "Hello");
  assert.equal(item.summary, "By hand");
  assert.equal(item.comments.length, 1);
});

test("an item the last load could not read is refused by name, not as a key nobody has", async () => {
  const vault = await vaultOf();
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  await vault.load();
  await assert.rejects(vault.updateItem("ACME-1", { summary: "New" }), /ACME-1 was not changed, .*items\/ACME-1\.md: Front/);
  await assert.rejects(vault.deleteItem("ACME-1"), /because its file could not be read: items\/ACME-1\.md: Front/);
  assert.throws(() => vault.getItem("ACME-1"), /because its file could not be read: items\/ACME-1\.md: Front/);
  assert.equal(await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8"), BROKEN);
});

// ------------------------------------------------------------- many at once

test("a bulk update skips the item, says why, and writes the rest", async () => {
  const vault = await vaultOf();
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const { updated, skipped } = await vault.updateItems(["ACME-1", "ACME-2"], {
    priority: "high",
    labels: { mode: "add", values: ["x"] },
  });
  assert.deepEqual(updated.map((i) => i.key), ["ACME-2"]);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].key, "ACME-1");
  assert.match(skipped[0].reason, /^ACME-1 was not changed, .*: items\/ACME-1\.md: Front/);
  assert.equal(await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8"), BROKEN);
});

test("so does adding dependencies, even where there would be nothing to add", async () => {
  const vault = await vaultOf();
  await vault.updateItem("ACME-1", { addDependsOn: ["ACME-3"] });
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const { updated, skipped } = await vault.addDependencies(
    [{ key: "ACME-1", add: ["ACME-3"] }, { key: "ACME-2", add: ["ACME-3"] }],
    "Import",
  );
  assert.deepEqual([updated.map((i) => i.key), skipped.map((s) => s.key)], [["ACME-2"], ["ACME-1"]]);
  assert.equal(await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8"), BROKEN);
});

test("one comment on many items is still all or nothing", async () => {
  const vault = await vaultOf();
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const before = await filesOf(vault);
  await assert.rejects(
    vault.addComments(["ACME-2", "ACME-1"], "Hello"),
    /No comment was added, and nothing was changed\. 1 item file\(s\)[^\n]*\nitems\/ACME-1\.md: Front/,
  );
  assert.deepEqual(await filesOf(vault), before);
});

// ------------------------------------------------------ files only read

test("a link can still be made to a loaded item whose file is broken now", async () => {
  const vault = await vaultOf();
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  await vault.addLink("ACME-2", { type: "item", target: "ACME-1" });
  assert.equal(await fs.readFile(itemFile(vault, "ACME-1.md"), "utf8"), BROKEN);

  await vault.load();
  await assert.rejects(
    vault.addLink("ACME-3", { type: "item", target: "ACME-1" }),
    /No link was added\. .*ACME-1, whose file could not be read \(items\/ACME-1\.md: Front/,
  );
});

test("a move past a broken file goes through, and one that has to rank it writes nothing", async () => {
  const vault = await vaultOf();
  await fs.writeFile(itemFile(vault, "ACME-3.md"), BROKEN);
  await vault.moveItem("ACME-4", { before: "ACME-1" });
  assert.equal(await fs.readFile(itemFile(vault, "ACME-3.md"), "utf8"), BROKEN);

  // Below ACME-3, which has no rank, ACME-1 to ACME-3 would all need one.
  const before = await filesOf(vault);
  await assert.rejects(
    vault.moveItem("ACME-4", { after: "ACME-3" }),
    /^VaultError: ACME-4 was not moved, and nothing was changed\. [^\n]*1 other item\(s\)[^\n]*\nitems\/ACME-3\.md: Front/,
  );
  assert.deepEqual(await filesOf(vault), before);
});

// --------------------------------------------------------- trash and restore

test("a restore does not replace a live file that cannot be read", async () => {
  const vault = await vaultOf();
  const [{ trashedTo }] = await vault.deleteItem("ACME-1");
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const before = await filesOf(vault);
  await assert.rejects(
    vault.restoreItem(path.basename(trashedTo)),
    /was not restored, and nothing was changed\. .*items\/ACME-1\.md: Front/,
  );
  assert.deepEqual(await filesOf(vault), before);

  await fs.rm(itemFile(vault, "ACME-1.md"));
  assert.equal((await vault.restoreItem(path.basename(trashedTo))).summary, "One");
});

test("restoring a project does not replace a file in its place", async () => {
  const vault = await vaultOf();
  const { trashedTo } = await vault.deleteProject("OPS", { cascade: true });
  const trashed = path.basename(trashedTo);
  const live = path.join(vault.root, "projects", "OPS.md");
  const cases: Array<[string, RegExp]> = [
    [
      "---\nkey: OPS\nname: [half an edit\n---\n\nTyped by hand.\n",
      /was not restored, and nothing was changed\. projects\/OPS\.md already exists but could not be read/,
    ],
    [
      (await fs.readFile(path.join(vault.root, "projects", "ACME.md"), "utf8")).replace("key: ACME", "key: OTHER"),
      /was not restored, and nothing was changed\. projects\/OPS\.md already exists but declares key: OTHER/,
    ],
  ];
  for (const [text, says] of cases) {
    await fs.writeFile(live, text);
    const before = await filesOf(vault);
    await assert.rejects(vault.restoreProject(trashed), says);
    assert.deepEqual(await filesOf(vault), before);
    assert.throws(() => vault.getProject("OPS"));
  }

  await fs.rm(live);
  assert.equal((await vault.restoreProject(trashed)).name, "Ops");
  assert.equal(vault.getProject("OPS").name, "Ops");
});

test("a restore under a parent whose file is broken names that file", async () => {
  const vault = await vaultOf();
  await vault.createItem({ project: "ACME", type: "subtask", summary: "Step", parent: "ACME-2" });
  const [{ trashedTo }] = await vault.deleteItem("ACME-5");
  await fs.writeFile(itemFile(vault, "ACME-2.md"), BROKEN);
  await assert.rejects(vault.restoreItem(path.basename(trashedTo)), /hangs off ACME-2, whose file .*items\/ACME-2\.md: Front/);
});

test("deleting an item loaded from a copy does not trash the broken file it stands in for", async () => {
  const vault = await vaultOf();
  await fs.copyFile(itemFile(vault, "ACME-1.md"), itemFile(vault, "Copy of ACME-1.md"));
  await fs.writeFile(itemFile(vault, "ACME-1.md"), BROKEN);
  const before = await filesOf(vault);
  await assert.rejects(vault.deleteItem("ACME-1"), /ACME-1 was not changed, .*items\/ACME-1\.md: Front/);
  assert.deepEqual(await filesOf(vault), before);
});
