/**
 * What this build does with a file written by a newer one.
 *
 * The desktop app and the MCP servers routinely run different builds of core
 * against one vault, so a field added in one build will be on disk before every
 * reader knows it. Until TV-3, item and project frontmatter was strict, and an
 * older build dropped such a file from every view and refused every write to
 * it. Now a top-level field this build does not know is kept: the file loads,
 * the field rides along on every write, and `load().notices` names it for
 * `vault doctor`. Since TV-11 the same holds for a field nested inside a link,
 * attachment, comment or sync block, including through the write path that
 * rebuilds that block. A key named
 * `description` is the exception and is still rejected, because the body is
 * the description and a save would drop the key's text.
 *
 * "A newer build" is simulated by writing an item with this build and then
 * adding a field to its frontmatter by hand, which is byte for byte what a
 * newer build's serializer would have produced for that field.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FRONTMATTER_ORDER } from "../src/constants.js";
import { parseFrontmatter, serializeFrontmatter } from "../src/markdown.js";
import { unknownFrontmatterKeys } from "../src/schema.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);

async function tmpVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-unknown-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

/** Insert `line` into a file's frontmatter, on the line after the one matching `after`. */
async function addFrontmatterLine(file: string, after: RegExp, line: string): Promise<string> {
  const raw = await fs.readFile(file, "utf8");
  assert.match(raw, after, "the anchor line must be there to insert after");
  const next = raw.replace(after, (m) => `${m}\n${line}`);
  await fs.writeFile(file, next, "utf8");
  return next;
}

/** The parsed frontmatter of a file on disk, as the next reader will see it. */
async function frontmatterOf(file: string): Promise<Record<string, unknown>> {
  return parseFrontmatter(await fs.readFile(file, "utf8")).data;
}

/** A field the exported types deliberately do not know, read off a loaded object. */
function extra(obj: object, field: string): unknown {
  return (obj as Record<string, unknown>)[field];
}

/** An item written by "a newer build": ACME-1 with `claimedBy`, ACME-2 untouched. */
async function vaultWithNewerItem() {
  const vault = await tmpVault();
  const newer = await vault.createItem({ project: "ACME", summary: "Written by a newer build" });
  const plain = await vault.createItem({ project: "ACME", summary: "Nothing new here" });
  const file = vault.itemPath(newer.key);
  await addFrontmatterLine(file, /^key: ACME-1$/m, "claimedBy: core-worker@x");
  return { vault, newer, plain, file };
}

test("an item with an unknown top-level field loads, and the field is kept on it", async () => {
  const { vault, newer, plain } = await vaultWithNewerItem();

  const result = await vault.load();
  assert.deepEqual(result.errors, []);
  assert.equal(result.items, 2);
  assert.equal(extra(vault.getItem(newer.key), "claimedBy"), "core-worker@x");

  // A fresh open is what a newly started MCP server does.
  const reopened = await Vault.open(vault.root);
  assert.equal(reopened.hasItem(newer.key), true);
  assert.equal(reopened.hasItem(plain.key), true);
});

test("the item is listed and searchable like any other", async () => {
  const { vault, newer, plain } = await vaultWithNewerItem();
  await vault.load();

  assert.deepEqual(
    vault
      .listItems({ project: "ACME" })
      .items.map((i) => i.key)
      .sort(),
    [newer.key, plain.key],
  );
  assert.deepEqual(
    vault.listItems({ text: "newer build" }).items.map((i) => i.key),
    [newer.key],
  );
  assert.equal(vault.getItem(newer.key).summary, "Written by a newer build");
});

test("every kind of save writes the unknown field back", async () => {
  const { vault, newer, file } = await vaultWithNewerItem();
  await vault.load();

  await vault.updateItem(newer.key, { summary: "Edited by an older build", dueDate: "2026-12-01" });
  await vault.transition(newer.key, "in_progress");
  await vault.addComment(newer.key, "hello", "tester");
  await vault.addLink(newer.key, { type: "url", target: "https://example.com" });
  await vault.updateItems([newer.key], { priority: "high" });
  await vault.updateItem(newer.key, { dueDate: null });

  const front = await frontmatterOf(file);
  assert.equal(front.claimedBy, "core-worker@x");
  assert.equal(front.summary, "Edited by an older build");
  assert.equal(front.status, "in_progress");
  assert.equal(front.priority, "high");
  assert.equal(front.dueDate, undefined, "clearing a known field leaves the unknown one alone");

  // Known fields keep their order; the unknown one is written after them.
  const keys = Object.keys(front);
  assert.equal(keys.at(-1), "claimedBy");

  // And the next reader still sees it.
  await vault.load();
  assert.equal(extra(vault.getItem(newer.key), "claimedBy"), "core-worker@x");
});

test("re-keying, trashing and restoring carry the unknown field along", async () => {
  const { vault } = await vaultWithNewerItem();
  await vault.createProject({ key: "OPS", name: "Operations" });
  await vault.load();

  // deleteProject now counts the item, instead of orphaning it.
  await assert.rejects(vault.deleteProject("ACME"), /still holds 2 item\(s\)/);

  await vault.renameProject("ACME", "ACMX");
  assert.equal(vault.hasItem("ACME-1"), false);
  assert.equal(extra(vault.getItem("ACMX-1"), "claimedBy"), "core-worker@x");
  assert.equal((await frontmatterOf(vault.itemPath("ACMX-1"))).claimedBy, "core-worker@x");

  const moved = await vault.moveItemsToProject("ACMX-1", "OPS");
  const opsKey = moved.rekeyed[0].to;
  assert.equal((await frontmatterOf(vault.itemPath(opsKey))).claimedBy, "core-worker@x");

  const [trashed] = await vault.deleteItem(opsKey);
  const restored = await vault.restoreItem(path.basename(trashed.trashedTo));
  assert.equal(extra(restored, "claimedBy"), "core-worker@x");
});

test("an unknown field does not make a pushed item read as drifted", async () => {
  // pushableFields is an allowlist, so Jira never sees the field and its hash
  // never moves because of it.
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Pushed" });
  await vault.markPushed(item.key, "ENG-1");
  await addFrontmatterLine(vault.itemPath(item.key), /^key: ACME-1$/m, "claimedBy: someone");
  await vault.load();

  assert.equal(vault.getItem(item.key).sync.state, "pushed");
  const reranked = await vault.updateItem(item.key, { rank: 5000 });
  assert.equal(reranked.sync.state, "pushed");
  assert.equal(extra(reranked, "claimedBy"), "someone");
});

test("a project with an unknown field loads, is listed, and keeps the field on save", async () => {
  const vault = await tmpVault();
  await vault.createItem({ project: "ACME", summary: "Lives in ACME" });
  const file = vault.projectPath("ACME");
  await addFrontmatterLine(file, /^key: ACME$/m, "owner: someone");

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.deepEqual(
    vault.listProjects().map((p) => p.key),
    ["ACME"],
  );
  assert.equal(extra(vault.getProject("ACME"), "owner"), "someone");

  await vault.updateProject("ACME", { name: "Acme renamed", lead: "Dana" });
  assert.equal((await frontmatterOf(file)).owner, "someone");
  assert.equal((await frontmatterOf(file)).name, "Acme renamed");

  await vault.renameProject("ACME", "ACMX");
  assert.equal((await frontmatterOf(vault.projectPath("ACMX"))).owner, "someone");
  await vault.load();
  assert.equal(extra(vault.getProject("ACMX"), "owner"), "someone");
});

test("load() names unknown keys as notices, so doctor can show a misspelled field", async () => {
  const vault = await tmpVault();
  const clean = await vault.load();
  assert.deepEqual(clean.notices, [], "a vault this build wrote has nothing to report");

  const item = await vault.createItem({ project: "ACME", summary: "Hand-edited" });
  await addFrontmatterLine(vault.itemPath(item.key), /^key: ACME-1$/m, "dueDtae: 2026-12-01");
  await addFrontmatterLine(vault.projectPath("ACME"), /^key: ACME$/m, "owner: someone");

  const { errors, notices } = await vault.load();
  assert.deepEqual(errors, [], "notices are not errors");
  assert.equal(notices.length, 2);
  assert.ok(notices.some((n) => /ACME\.md: .*does not know: owner$/.test(n)));
  assert.ok(notices.some((n) => /ACME-1\.md: .*does not know: dueDtae$/.test(n)));
  assert.equal(vault.getItem(item.key).dueDate, undefined, "the typo is not read as the field");
});

test("unknownFrontmatterKeys checks raw frontmatter against this build's field list", () => {
  assert.deepEqual(unknownFrontmatterKeys("item", { key: "ACME-1", summary: "x", b: 1, a: 2 }), [
    "b",
    "a",
  ]);
  assert.deepEqual(unknownFrontmatterKeys("project", { key: "ACME", name: "x" }), []);
  // `name` is a project field, not an item one.
  assert.deepEqual(unknownFrontmatterKeys("item", { name: "x" }), ["name"]);
  // An Object.prototype name is not mistaken for a known field.
  assert.deepEqual(unknownFrontmatterKeys("item", { toString: "x" }), ["toString"]);
  // `description` is an error in frontmatter, never a notice.
  assert.deepEqual(unknownFrontmatterKeys("item", { description: "x", b: 1 }), ["b"]);
  assert.deepEqual(unknownFrontmatterKeys("project", { description: "x" }), []);
});

/**
 * A `description:` key in frontmatter is the one unknown key that is rejected.
 * The body is the description, so loading the file would overwrite the key and
 * the next save would drop its text. Rejecting it keeps the file out of the
 * index, so no build ever rewrites it, and puts it in front of a human.
 */
test("an item with a description key in its frontmatter is rejected, and its file is never rewritten", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Hand-edited", description: "The body" });
  const file = vault.itemPath(item.key);
  const before = await addFrontmatterLine(file, /^key: ACME-1$/m, "description: Copied from a Hugo page");

  const { errors, notices } = await vault.load();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ACME-1\.md: .*description is the body, not a frontmatter field/);
  assert.deepEqual(notices, [], "an error, not a notice");
  assert.equal(vault.hasItem(item.key), false);
  assert.throws(() => vault.getItem(item.key), /No item with key ACME-1/);
  assert.deepEqual(vault.listItems({ project: "ACME" }).items, []);

  await assert.rejects(vault.updateItem(item.key, { summary: "Overwrite" }), /ACME-1 was not changed, .*items\/ACME-1\.md: description/);
  assert.equal(await fs.readFile(file, "utf8"), before, "the file is byte for byte as it was");

  // A fresh open, as an MCP server starting up, rejects it the same way.
  const reopened = await Vault.open(vault.root);
  assert.equal(reopened.hasItem(item.key), false);
  assert.equal(await fs.readFile(file, "utf8"), before);
});

test("a project with a description key in its frontmatter is rejected, and its file is never rewritten", async () => {
  const vault = await tmpVault();
  const file = vault.projectPath("ACME");
  const before = await addFrontmatterLine(file, /^key: ACME$/m, "description: Copied from a Jekyll page");

  const { errors, notices } = await vault.load();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ACME\.md: .*description is the body, not a frontmatter field/);
  assert.deepEqual(notices, []);
  assert.deepEqual(vault.listProjects(), []);
  assert.throws(() => vault.getProject("ACME"));

  await assert.rejects(vault.updateProject("ACME", { name: "Overwrite" }));
  await assert.rejects(vault.createItem({ project: "ACME", summary: "Into a project that did not load" }));
  assert.equal(await fs.readFile(file, "utf8"), before, "the file is byte for byte as it was");
});

test("the write paths still accept an item and a project, whose description is the body", async () => {
  // writeAndIndex strips `description` before it parses, so the rejection only
  // ever fires on a file read from disk.
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Body", description: "First" });
  await vault.updateItem(item.key, { description: "Second" });
  await vault.updateProject("ACME", { description: "Project body" });
  await vault.renameProject("ACME", "ACMX");

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.equal(vault.getItem("ACMX-1").description, "Second");
  assert.equal(vault.getProject("ACMX").description, "Project body");
  assert.equal((await frontmatterOf(vault.itemPath("ACMX-1"))).description, undefined);
  assert.equal((await frontmatterOf(vault.projectPath("ACMX"))).description, undefined);
});

/** `vault doctor`, run from source the way a user runs the built CLI. */
async function doctor(root: string): Promise<{ code: number; stdout: string }> {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  try {
    const { stdout } = await execFileAsync(process.execPath, [tsx, cli, "doctor", "--vault", root]);
    return { code: 0, stdout };
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    if (typeof e.code !== "number") throw err;
    return { code: e.code, stdout: e.stdout ?? "" };
  }
}

test("vault doctor lists unknown keys as notices, exits 0, and lists a description key as a problem", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Hand-edited" });
  await addFrontmatterLine(vault.itemPath(item.key), /^key: ACME-1$/m, "dueDtae: 2026-12-01");

  const notices = await doctor(vault.root);
  assert.equal(notices.code, 0, "notices leave the exit code alone");
  assert.match(notices.stdout, /No problems found\./);
  assert.match(notices.stdout, /1 notice\(s\)/);
  assert.match(notices.stdout, /ACME-1\.md: field\(s\) this build does not know: dueDtae/);

  const other = await vault.createItem({ project: "ACME", summary: "Also hand-edited" });
  await addFrontmatterLine(vault.itemPath(other.key), /^key: ACME-2$/m, "description: lost text");

  const problems = await doctor(vault.root);
  assert.equal(problems.code, 1);
  assert.match(problems.stdout, /1 problem\(s\):\n {2}- .*ACME-2\.md: .*description is the body/);
  assert.doesNotMatch(problems.stdout.split("notice(s)")[1] ?? "", /description/);
});

test("an unknown field nested inside a link loads, and the item is listed (TV-11)", async () => {
  // Until TV-11 this was the recorded gap: the nested schemas were strict, so
  // a field a newer build added to one link made this build reject the whole
  // item. Same file, same hand edit, now kept.
  const vault = await tmpVault();
  const item = await vault.createItem({
    project: "ACME",
    summary: "Has a link",
    links: [{ type: "url", target: "https://example.com", label: "spec" }],
  });
  await addFrontmatterLine(vault.itemPath(item.key), /^ {4}label: spec$/m, "    pinned: true");

  const { errors, notices } = await vault.load();
  assert.deepEqual(errors, []);
  assert.equal(vault.hasItem(item.key), true);
  assert.equal(extra(vault.getItem(item.key).links[0], "pinned"), true);
  assert.deepEqual(notices, [
    `${path.join("items", "ACME-1.md")}: field(s) this build does not know: links.0.pinned`,
  ]);
});

/**
 * ACME-1 written by "a newer build" that added a field inside each of its
 * nested blocks: a url link and an item link (to ACME-2), a copied attachment,
 * a comment, and a pushed sync block. Rewritten through the serializer rather
 * than by line edits, which is what a newer build's own save would produce.
 */
async function vaultWithNewerNestedFields() {
  const vault = await tmpVault();
  const other = await vault.createItem({ project: "ACME", summary: "Link target" });
  // Created second so the first `links` entry is the url link either way.
  const item = await vault.createItem({
    project: "ACME",
    summary: "Nested fields from a newer build",
    links: [
      { type: "url", target: "https://example.com/spec", label: "spec" },
      { type: "item", target: other.key, label: "relates" },
    ],
  });
  const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-unknown-src-"));
  const source = path.join(srcDir, "notes.txt");
  await fs.writeFile(source, "first", "utf8");
  await vault.addAttachment(item.key, source);
  await vault.addComment(item.key, "First comment", "tester");
  await vault.markPushed(item.key, "ENG-1", "10001");

  const file = vault.itemPath(item.key);
  const { data, body } = parseFrontmatter(await fs.readFile(file, "utf8"));
  const links = data.links as Array<Record<string, unknown>>;
  links[0].pinned = true;
  links[1].role = "blocks";
  (data.attachments as Array<Record<string, unknown>>)[0].checksum = "abc123";
  (data.comments as Array<Record<string, unknown>>)[0].editedAt = "2026-11-24T10:00:00.000Z";
  (data.sync as Record<string, unknown>).jiraUrl = "https://jira.example.com/browse/ENG-1";
  await fs.writeFile(file, serializeFrontmatter(data, body, FRONTMATTER_ORDER), "utf8");

  return { vault, item, other, file, source };
}

/** The four nested extras as they stand in the file on disk. */
async function nestedExtrasOn(file: string) {
  const front = await frontmatterOf(file);
  const links = front.links as Array<Record<string, unknown>>;
  return {
    pinned: links.find((l) => l.type === "url")?.pinned,
    role: links.find((l) => l.type === "item")?.role,
    checksum: (front.attachments as Array<Record<string, unknown>>)[0].checksum,
    editedAt: (front.comments as Array<Record<string, unknown>>)[0].editedAt,
    jiraUrl: (front.sync as Record<string, unknown>).jiraUrl,
  };
}

const ALL_NESTED_EXTRAS = {
  pinned: true,
  role: "blocks",
  checksum: "abc123",
  editedAt: "2026-11-24T10:00:00.000Z",
  jiraUrl: "https://jira.example.com/browse/ENG-1",
};

test("an item with an unknown field in each nested block loads, is listed, and keeps the fields", async () => {
  const { vault, item } = await vaultWithNewerNestedFields();

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.ok(vault.listItems({ project: "ACME" }).items.some((i) => i.key === item.key));
  assert.deepEqual(
    vault.listItems({ text: "newer build" }).items.map((i) => i.key),
    [item.key],
  );

  const loaded = vault.getItem(item.key);
  assert.equal(extra(loaded.links[0], "pinned"), true);
  assert.equal(extra(loaded.links[1], "role"), "blocks");
  assert.equal(extra(loaded.attachments[0], "checksum"), "abc123");
  assert.equal(extra(loaded.comments[0], "editedAt"), "2026-11-24T10:00:00.000Z");
  assert.equal(extra(loaded.sync, "jiraUrl"), "https://jira.example.com/browse/ENG-1");

  // A fresh open is what a newly started MCP server does.
  const reopened = await Vault.open(vault.root);
  assert.equal(reopened.hasItem(item.key), true);
});

test("an update and a transition write every nested unknown field back", async () => {
  const { vault, item, file } = await vaultWithNewerNestedFields();
  await vault.load();

  await vault.updateItem(item.key, { summary: "Edited by an older build", dueDate: "2026-12-01" });
  await vault.transition(item.key, "in_progress");
  await vault.updateItems([item.key], { priority: "high" });

  assert.deepEqual(await nestedExtrasOn(file), ALL_NESTED_EXTRAS);
  // The summary edit drifted the pushed item, which rewrites sync by spreading it.
  assert.equal(vault.getItem(item.key).sync.state, "drifted");
});

test("a link's unknown field survives adding, re-adding and removing other links, and a re-key", async () => {
  const { vault, item, other, file } = await vaultWithNewerNestedFields();
  await vault.load();

  await vault.addLink(item.key, { type: "url", target: "https://example.com/other" });
  // A duplicate (same type and target) is a no-op, so it cannot rebuild the entry.
  await vault.addLink(item.key, { type: "url", target: "https://example.com/spec", label: "new" });
  await vault.removeLink(item.key, "https://example.com/other", "url");
  assert.deepEqual(await nestedExtrasOn(file), ALL_NESTED_EXTRAS);

  // Renaming the project rewrites the item link's target and the attachment's
  // path, by spreading each entry.
  await vault.renameProject("ACME", "ACMX");
  const moved = vault.itemPath(item.key.replace("ACME", "ACMX"));
  const front = await frontmatterOf(moved);
  const itemLink = (front.links as Array<Record<string, unknown>>).find((l) => l.type === "item");
  assert.equal(itemLink?.target, other.key.replace("ACME", "ACMX"));
  assert.equal(itemLink?.role, "blocks");
  const attachment = (front.attachments as Array<Record<string, unknown>>)[0];
  assert.match(attachment.path as string, /^attachments\/ACMX-2\//);
  assert.equal(attachment.checksum, "abc123");
  assert.deepEqual(await nestedExtrasOn(moved), ALL_NESTED_EXTRAS);
});

test("addLink stores only the known fields when the caller's link carries an extra key", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Linked by a loose caller" });
  const file = vault.itemPath(item.key);

  // The desktop IPC handler passes the renderer's object through unchecked, so
  // nothing upstream of core stops an extra key from arriving here.
  const loose = { type: "url", target: "https://example.com/spec", label: "Spec", pinned: true };
  const linked = await vault.addLink(item.key, loose);
  assert.deepEqual(Object.keys(linked.links[0]).sort(), ["addedAt", "label", "target", "type"]);

  const unlabelled = { type: "url", target: "https://example.com/other", pinned: true };
  await vault.addLink(item.key, unlabelled);

  const links = (await frontmatterOf(file)).links as Array<Record<string, unknown>>;
  assert.deepEqual(Object.keys(links[0]).sort(), ["addedAt", "label", "target", "type"]);
  assert.deepEqual(Object.keys(links[1]).sort(), ["addedAt", "target", "type"]);
  assert.equal(links[0].label, "Spec");

  // And a fresh reader finds nothing it would report as a newer build's field.
  const { errors, notices } = await vault.load();
  assert.deepEqual(errors, []);
  assert.deepEqual(notices, []);
});

test("re-attaching a file of the same name keeps the old entry's unknown field", async () => {
  const { vault, item, file, source } = await vaultWithNewerNestedFields();
  await vault.load();

  await fs.writeFile(source, "second, longer", "utf8");
  const reattached = await vault.addAttachment(item.key, source, { title: "Notes v2" });
  assert.equal(reattached.attachments.length, 1);
  assert.equal(reattached.attachments[0].title, "Notes v2");
  assert.equal(reattached.attachments[0].bytes, "second, longer".length, "known fields are fresh");
  assert.deepEqual(await nestedExtrasOn(file), ALL_NESTED_EXTRAS);
});

test("adding a comment keeps an earlier comment's unknown field", async () => {
  const { vault, item, file } = await vaultWithNewerNestedFields();
  await vault.load();

  const commented = await vault.addComment(item.key, "Second comment", "tester");
  assert.equal(commented.comments.length, 2);
  assert.deepEqual(await nestedExtrasOn(file), ALL_NESTED_EXTRAS);
});

test("markPushed keeps sync's unknown field, and still drops a jiraId it is not given", async () => {
  const { vault, item, file } = await vaultWithNewerNestedFields();
  await vault.load();

  const repushed = await vault.markPushed(item.key, "ENG-2");
  assert.equal(repushed.sync.jiraKey, "ENG-2");
  assert.equal(repushed.sync.state, "pushed");
  assert.equal(repushed.sync.jiraId, undefined, "the known fields behave as before");
  assert.deepEqual(await nestedExtrasOn(file), ALL_NESTED_EXTRAS);

  // pushableFields flattens links to type, target and label, so an unknown
  // field inside one never moves the hash.
  await vault.updateItem(item.key, { rank: 5000 });
  assert.equal(vault.getItem(item.key).sync.state, "pushed");
});

test("load() names nested unknown keys by path", async () => {
  const { vault } = await vaultWithNewerNestedFields();
  const { notices } = await vault.load();
  assert.deepEqual(notices, [
    `${path.join("items", "ACME-2.md")}: field(s) this build does not know: ` +
      "links.0.pinned, links.1.role, attachments.0.checksum, comments.0.editedAt, sync.jiraUrl",
  ]);
});

test("unknownFrontmatterKeys checks nested blocks of an item, and only of an item", () => {
  assert.deepEqual(
    unknownFrontmatterKeys("item", {
      zeta: 1,
      links: [{ type: "url", target: "x" }, { type: "url", target: "y", lable: "typo" }],
      attachments: [{ path: "a", toString: "x" }],
      comments: [{ author: "me", at: "t", body: "b" }],
      sync: { state: "never", jiraUrl: "u" },
    }),
    ["zeta", "links.1.lable", "attachments.0.toString", "sync.jiraUrl"],
  );
  // Shapes this build would reject are left to the schema, not reported here.
  assert.deepEqual(unknownFrontmatterKeys("item", { links: "nope", sync: [1] }), []);
  // A project has no nested blocks; a `links` key there is itself the unknown key.
  assert.deepEqual(unknownFrontmatterKeys("project", { links: [{ x: 1 }] }), ["links"]);
});

test("a link passed to createItem is still checked strictly", async () => {
  // Input from a caller is not a file from a newer build, so an unknown key
  // there is a mistake and is rejected, as before TV-11.
  const vault = await tmpVault();
  await assert.rejects(
    vault.createItem({
      project: "ACME",
      summary: "x",
      links: [{ type: "url", target: "https://example.com", pinned: true }],
    }),
    // The field and where it sits, not zod's sentence around them, which
    // changed between zod 3 and zod 4 (TV-70).
    (err: Error) => /"unrecognized_keys"/.test(err.message) && /"pinned"/.test(err.message) && /"links",\s*0/.test(err.message),
  );
});

test("dependsOn survives a save by a build whose field list predates it (TV-4)", async () => {
  // An older build's serializer is this one with dependsOn missing from the
  // order list, and its schema keeps the key through passthrough. Checked by
  // hand against the fdc3afd build as well: update, transition, comment, link
  // and label edits all wrote dependsOn back unchanged.
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  const { data, body } = parseFrontmatter(await fs.readFile(vault.itemPath(b.key), "utf8"));
  const olderOrder = FRONTMATTER_ORDER.filter((k) => k !== "dependsOn");
  const resaved = serializeFrontmatter({ ...data, priority: "high" }, body, olderOrder);
  await fs.writeFile(vault.itemPath(b.key), resaved, "utf8");

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.deepEqual(vault.getItem(b.key).dependsOn, [a.key]);
  assert.equal(vault.getItem(b.key).priority, "high");
  assert.equal(vault.isReady(vault.getItem(b.key)), false);
});

test("the item serializer keeps fields it does not know, after the known ones", () => {
  const text = serializeFrontmatter(
    { key: "ACME-1", summary: "x", claimedBy: "core-worker@x" },
    "body",
    FRONTMATTER_ORDER,
  );
  assert.equal(parseFrontmatter(text).data.claimedBy, "core-worker@x");
  assert.ok(text.indexOf("claimedBy") > text.indexOf("summary"), "unknown keys go last");
});
