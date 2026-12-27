// TV-92: a re-key that failed partway left the vault with two projects holding
// copies of the same items. Each test makes one file operation fail with EPERM,
// as Windows does when another program has the file open, by injecting it into
// the shared `fs.promises` object the vault calls. Only the named operation
// fails: everything else, the undoing included, runs for real.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";
import { promisify } from "node:util";

import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);

/**
 * ACME-1, with ACME-2 under it and ACME-3 depending on it, the first two with
 * attachments, and OPS-1 linking to ACME-1 from a project that stays put.
 */
async function vaultToRekey(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-rekey-rollback-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  const story = await vault.createItem({ project: "ACME", type: "story", summary: "Story" });
  const sub = await vault.createItem({
    project: "ACME",
    type: "subtask",
    summary: "Subtask",
    parent: story.key,
  });
  await vault.createItem({ project: "ACME", summary: "Waits", dependsOn: [story.key] });
  const outside = await vault.createItem({ project: "OPS", summary: "Outside" });
  await vault.addLink(outside.key, { type: "item", target: story.key });

  const source = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-rekey-src-")), "note.txt");
  await fs.writeFile(source, "attached\n");
  await vault.addAttachment(story.key, source);
  await vault.addAttachment(sub.key, source);

  // A hand edit the serializer would not write back the same way, so that a
  // restore which re-serialized the item instead of keeping its bytes shows.
  const file = path.join(dir, "items", "OPS-1.md");
  await fs.writeFile(file, `${await fs.readFile(file, "utf8")}\r\nhand edit   \r\n\r\n`);
  await execFileAsync("git", ["add", "-A"], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "Hand edit"], { cwd: dir });
  await vault.load();
  return vault;
}

/** Every path under the vault but `.git`, with each file's bytes. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (rel === ".git" || rel.startsWith(".git/")) continue;
    out[rel] = entry.isDirectory() ? "<dir>" : (await fs.readFile(full)).toString("base64");
  }
  return out;
}

const head = async (root: string) =>
  (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

const indexed = (vault: Vault) => ({
  projects: vault.listProjects().map((p) => p.key),
  items: vault
    .listItems({ limit: 500 })
    .items.map((i) => [i.key, i.project, i.parent, i.dependsOn, i.links.map((l) => l.target)])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
});

/** Every attachment an item records is a file on disk. */
async function assertAttachmentsExist(vault: Vault): Promise<void> {
  const paths = vault.listItems({ limit: 500 }).items.flatMap((i) => i.attachments.map((a) => a.path));
  assert.equal(paths.length, 2);
  for (const p of paths) await fs.access(path.join(vault.root, p));
}

/**
 * Fail `fs[op]` with EPERM on the vault path `rel`: the destination of a
 * rename, or the target of an rm. Returns the item and project files that were
 * on disk at each failure, so a test can show it did not fail before anything
 * was written, and a way to stop failing.
 */
function failOn(
  t: TestContext,
  root: string,
  op: "rename" | "rm",
  rel: string,
): { onDisk: string[][]; stop: () => void } {
  const target = path.join(root, rel);
  const real = fs[op].bind(fs) as (...args: unknown[]) => Promise<void>;
  const onDisk: string[][] = [];
  const mocked = mock.method(fs, op, async (...args: unknown[]) => {
    if (String(op === "rename" ? args[1] : args[0]) === target) {
      onDisk.push([
        ...(await fs.readdir(path.join(root, "items"))),
        ...(await fs.readdir(path.join(root, "projects"))),
      ]);
      const err: NodeJS.ErrnoException = new Error(`EPERM: operation not permitted, ${op} '${target}'`);
      err.code = "EPERM";
      throw err;
    }
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return { onDisk, stop };
}

const renameFailures: Array<[string, "rename" | "rm", string]> = [
  ["replacing an item that links to a re-keyed one", "rename", "items/OPS-1.md"],
  ["renaming the second attachment folder", "rename", "attachments/NEW-2"],
  ["removing the last old item file", "rm", "items/ACME-3.md"],
  ["removing the old project file", "rm", "projects/ACME.md"],
  ["writing the key counters", "rename", ".counters.json"],
];

for (const [what, op, rel] of renameFailures) {
  test(`renameProject that fails ${what} leaves the vault as it was`, async (t) => {
    const vault = await vaultToRekey();
    const before = await snapshot(vault.root);
    const index = indexed(vault);
    const commit = await head(vault.root);

    const { onDisk, stop } = failOn(t, vault.root, op, rel);
    await assert.rejects(vault.renameProject("ACME", "NEW"), { code: "EPERM" });
    assert.ok(onDisk.length > 0, "the injected failure was reached");
    for (const file of ["NEW-1.md", "NEW-2.md", "NEW-3.md", "NEW.md"]) {
      assert.ok(onDisk[0].includes(file), `${file} was on disk when it failed`);
    }

    assert.deepEqual(await snapshot(vault.root), before, "byte for byte as before");
    assert.deepEqual(indexed(vault), index, "the index too");
    assert.deepEqual(indexed(await Vault.open(vault.root)), index);
    assert.equal(await head(vault.root), commit, "nothing was committed");

    stop();
    await vault.renameProject("ACME", "NEW");
    assert.equal(vault.getItem("NEW-2").parent, "NEW-1", "and the same rename works afterwards");
    assert.deepEqual(vault.getItem("OPS-1").links.map((l) => l.target), ["NEW-1"]);
  });
}

test("moveItemsToProject that fails partway leaves everything but the counter as it was", async (t) => {
  const vault = await vaultToRekey();
  const { ".counters.json": _, ...before } = await snapshot(vault.root);
  const index = indexed(vault);
  const commit = await head(vault.root);

  const { onDisk } = failOn(t, vault.root, "rename", "attachments/OPS-3");
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), { code: "EPERM" });
  assert.ok(onDisk[0].includes("OPS-3.md"), "a new item file was on disk when it failed");

  // The keys it was handed stay used, as any allocated key does.
  const { ".counters.json": counters, ...after } = await snapshot(vault.root);
  assert.deepEqual(after, before);
  assert.equal(JSON.parse(Buffer.from(counters, "base64").toString()).OPS, 3);
  assert.deepEqual(indexed(vault), index);
  assert.equal(await head(vault.root), commit);
});

test("a new item file that cannot be removed again is named, and keeps its project", async (t) => {
  const vault = await vaultToRekey();
  failOn(t, vault.root, "rename", "attachments/NEW-2");
  failOn(t, vault.root, "rm", "items/NEW-1.md");

  await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
    assert.equal(err.name, "VaultError");
    assert.match(err.message, /attachments.NEW-2/, "the first failure is still there");
    assert.match(
      err.message,
      /check these by hand: items\/NEW-1\.md could not be removed \(EPERM\), so it is a second copy of ACME-1 that may name keys that do not exist: delete this copy; projects\/NEW\.md was kept, as the project of what is still in it\. Renaming to NEW is refused until it is deleted, so once it is empty, delete it\.$/,
    );
    return true;
  });

  const keys = ["ACME-1", "ACME-2", "ACME-3", "NEW-1", "OPS-1"];
  assert.deepEqual(indexed(vault).items.map((i) => i[0]), keys, "the index shows what is on disk");
  assert.deepEqual(indexed(await Vault.open(vault.root)), indexed(vault));
  assert.deepEqual(indexed(vault).projects.sort(), ["ACME", "NEW", "OPS"]);
});

test("an old item file that cannot be put back leaves the new one, with its attachments", async (t) => {
  const vault = await vaultToRekey();
  failOn(t, vault.root, "rm", "items/ACME-3.md");
  failOn(t, vault.root, "rename", "items/ACME-1.md");

  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /by hand: items\/ACME-1\.md could not be put back \(EPERM\); attachments\/NEW-1 was kept, with the attachments of NEW-1; items\/NEW-1\.md was kept, as the only copy of ACME-1: references between it and other items may name keys that no longer exist; projects\/NEW\.md was kept, as the project of what is still in it\. Renaming to NEW is refused until it is deleted, so once it is empty, delete it\.$/,
  );
  const fresh = await Vault.open(vault.root);
  assert.deepEqual(indexed(fresh).items.map((i) => i[0]), ["ACME-2", "ACME-3", "NEW-1", "OPS-1"]);
  assert.equal(fresh.getItem("NEW-1").summary, "Story");
  assert.deepEqual(fresh.listProjects().map((p) => p.key).sort(), ["ACME", "NEW", "OPS"]);
  await assertAttachmentsExist(fresh);
});

test("an old project file that cannot be put back leaves the new project whole", async (t) => {
  const vault = await vaultToRekey();
  failOn(t, vault.root, "rename", ".counters.json");
  failOn(t, vault.root, "rename", "projects/ACME.md");

  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /by hand: projects\/ACME\.md could not be put back \(EPERM\), so nothing else was undone: project NEW holds every item, reference and attachment, and only \.counters\.json still counts under ACME, so numbers of items deleted earlier can be handed out again under NEW\.$/,
  );

  const fresh = await Vault.open(vault.root);
  assert.deepEqual(indexed(vault), indexed(fresh), "the index shows what is on disk");
  assert.deepEqual(indexed(fresh), {
    projects: ["NEW", "OPS"],
    items: [
      ["NEW-1", "NEW", undefined, [], []],
      ["NEW-2", "NEW", "NEW-1", [], []],
      ["NEW-3", "NEW", undefined, ["NEW-1"], []],
      ["OPS-1", "OPS", undefined, [], ["NEW-1"]],
    ],
  });
  await assertAttachmentsExist(fresh);
  const counters = JSON.parse(await fs.readFile(path.join(vault.root, ".counters.json"), "utf8"));
  assert.deepEqual([counters.ACME, counters.NEW], [3, undefined], "the counter is what the error says it is");
});

test("an attachment folder that cannot be moved back is named, with the item that wants it", async (t) => {
  const vault = await vaultToRekey();
  failOn(t, vault.root, "rename", "attachments/NEW-2");
  failOn(t, vault.root, "rename", "attachments/ACME-1");

  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /by hand: attachments\/NEW-1 could not be moved back to attachments\/ACME-1 \(EPERM\), where ACME-1 looks for its attachments\.$/,
  );
  assert.deepEqual(indexed(vault).items.map((i) => i[0]), ["ACME-1", "ACME-2", "ACME-3", "OPS-1"]);
  assert.deepEqual(indexed(vault).projects, ["ACME", "OPS"]);
  assert.ok((await fs.readdir(path.join(vault.root, "attachments", "NEW-1"))).includes("note.txt"));
});

test("a second copy is not to be deleted while its attachment folder is the only one", async (t) => {
  const vault = await vaultToRekey();
  failOn(t, vault.root, "rename", "attachments/NEW-2");
  failOn(t, vault.root, "rename", "attachments/ACME-1");
  failOn(t, vault.root, "rm", "items/NEW-1.md");

  await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
    assert.match(
      err.message,
      /items\/NEW-1\.md could not be removed \(EPERM\), so it is a second copy of ACME-1 that may name keys that do not exist: move attachments\/NEW-1 back to attachments\/ACME-1, since it is the only one and is deleted with this copy, then delete this copy;/,
    );
    return true;
  });
  await fs.access(path.join(vault.root, "attachments", "NEW-1", "note.txt"));
  await assert.rejects(fs.access(path.join(vault.root, "attachments", "ACME-1")), { code: "ENOENT" });
});

test("a create or rename onto a project file that declares another key names both", async () => {
  const vault = await vaultToRekey();
  const file = path.join(vault.root, "projects", "NEW.md");
  const text = (await fs.readFile(path.join(vault.root, "projects", "OPS.md"), "utf8")).replace(
    "key: OPS",
    "key: ELSE",
  );
  await fs.writeFile(file, text);
  await vault.load();

  const expected =
    /projects\/NEW\.md already exists but declares key: ELSE, so it is read as project ELSE and there is no project NEW\. Correct its key or its filename first\.$/;
  await assert.rejects(vault.createProject({ key: "NEW", name: "New" }), expected);
  await assert.rejects(vault.renameProject("ACME", "NEW"), expected);
  assert.equal(await fs.readFile(file, "utf8"), text);
});

type ReadIndex = (options?: { from?: string }) => Promise<{ items: Map<string, unknown>; projects: Map<string, unknown> }>;

/**
 * load() on `vault` with something done inside each of its reads, so that it
 * gets to its last attempt: `overlap(n, read)` runs in place of read `n` and
 * returns what the load is to go on with. Only load()'s own reads count, and
 * `whole` is how many times the vault was read in full for any reason.
 */
async function loadOverlapped(
  vault: Vault,
  overlap: (n: number, read: () => ReturnType<ReadIndex>) => ReturnType<ReadIndex>,
): Promise<{ reads: number; whole: number; result: Awaited<ReturnType<Vault["load"]>> }> {
  const patched = vault as unknown as { readIndex: ReadIndex };
  const readIndex = patched.readIndex.bind(vault);
  let reads = 0;
  let whole = 0;
  patched.readIndex = async (options) => {
    if (!(options as { projectsOnly?: boolean } | undefined)?.projectsOnly) whole++;
    return options?.from === "changed" ? overlap(++reads, () => readIndex(options)) : readIndex(options);
  };
  try {
    const result = await vault.load();
    return { reads, whole, result };
  } finally {
    patched.readIndex = readIndex;
  }
}

/**
 * load() whose last read sees a rename of ACME to NEW with every item already
 * under its new key, just before the rename fails and is undone (TV-103).
 */
async function loadDuringUndoneRename(t: TestContext, vault: Vault, beforeReread = () => {}) {
  const target = path.join(vault.root, "projects/ACME.md");
  const realRm = fs.rm.bind(fs) as (...args: unknown[]) => Promise<void>;
  let atFailure: (() => Promise<void>) | undefined;
  const rm = mock.method(fs, "rm", async (...args: unknown[]) => {
    if (!atFailure || String(args[0]) !== target) return realRm(...args);
    await atFailure();
    throw Object.assign(new Error(`EPERM: operation not permitted, rm '${target}'`), { code: "EPERM" });
  });
  t.after(() => rm.mock.restore());

  const loaded = await loadOverlapped(vault, async (n, read) => {
    if (n < 3) {
      const seen = await read();
      await vault.updateItem("OPS-1", { summary: `Written during read ${n}` });
      return seen;
    }
    let seen: Awaited<ReturnType<ReadIndex>> | undefined;
    atFailure = async () => void (seen = await read());
    await assert.rejects(vault.renameProject("ACME", "NEW"), /EPERM/);
    atFailure = undefined;
    beforeReread();
    assert.ok(seen?.items.has("NEW-1") && seen.projects.has("NEW"), "the last read saw the new keys");
    return seen;
  });
  assert.equal(loaded.reads, 3, "the load was on its last attempt");
  return loaded;
}

test("a rename undone during load()'s last read leaves none of its new keys in the index (TV-103)", async (t) => {
  const vault = await vaultToRekey();
  const { result } = await loadDuringUndoneRename(t, vault);

  assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)), "the index is what is on disk");
  assert.deepEqual(vault.listItems({ limit: 500 }).items.map((i) => i.key).sort(), ["ACME-1", "ACME-2", "ACME-3", "OPS-1"]);
  assert.deepEqual(result, { items: 4, projects: 2, errors: [], notices: [] });
});

test("a load that cannot take the lock after an undone rename says so, and the next one is right (TV-103)", async (t) => {
  const vault = await vaultToRekey();
  const lock = path.join(vault.root, ".write-lock");
  const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let refuse = false;
  const mkdir = mock.method(fs, "mkdir", async (...args: unknown[]) => {
    if (refuse && args[0] === lock) throw Object.assign(new Error("EROFS: mkdir"), { code: "EROFS" });
    return realMkdir(...args);
  });
  t.after(() => mkdir.mock.restore());

  const { result } = await loadDuringUndoneRename(t, vault, () => void (refuse = true));
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], /could not be created: EROFS\), so the items and the projects written during this load/);

  await vault.load();
  assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)));
});

/**
 * load() whose last read is overlapped by `write`, which reads the whole vault
 * and lands. `onList` runs in place of the next listing of `items/` after it,
 * which is the one load() makes under the lock.
 */
async function loadThenReread(
  t: TestContext,
  vault: Vault,
  write: () => Promise<unknown>,
  onList: (list: () => Promise<unknown>) => Promise<unknown>,
) {
  const items = path.join(vault.root, "items");
  const realReaddir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let armed = false;
  const readdir = mock.method(fs, "readdir", async (...args: unknown[]) => {
    if (!armed || args[0] !== items) return realReaddir(...args);
    armed = false;
    return onList(() => realReaddir(...args));
  });
  t.after(() => readdir.mock.restore());

  const loaded = await loadOverlapped(vault, async (n, read) => {
    const seen = await read();
    if (n < 3) await vault.updateItem("OPS-1", { summary: `Written during read ${n}` });
    else {
      await write();
      armed = true;
    }
    return seen;
  });
  assert.equal(loaded.reads, 3, "the load was on its last attempt");
  assert.equal(armed, false, "the load listed the items again");
  return loaded;
}

const landed: Array<[string, (vault: Vault) => Promise<unknown>]> = [
  ["rename", (vault) => vault.renameProject("ACME", "NEW")],
  ["delete", (vault) => vault.deleteItem("ACME-3")],
];

for (const [what, write] of landed) {
  test(`a ${what} during load()'s last read stands when items/ cannot be listed again (TV-103)`, async (t) => {
    const vault = await vaultToRekey();
    const { result } = await loadThenReread(t, vault, () => write(vault), async () => {
      throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
    });
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /^items: the folder could not be listed/);
    assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)));
  });
}

test("an item created while load() reads the vault again stays in the index (TV-103)", async (t) => {
  const vault = await vaultToRekey();
  let listed!: () => void;
  // Chained out here, so that the create is a call of its own and not part of the load's lock.
  const creating = new Promise<void>((r) => (listed = r)).then(() =>
    vault.createItem({ project: "OPS", summary: "Created meanwhile" }),
  );
  await loadThenReread(t, vault, () => vault.deleteItem("ACME-3"), async (list) => {
    const names = await list();
    listed();
    await creating;
    return names;
  });
  assert.equal(vault.getItem((await creating).key).summary, "Created meanwhile");
  assert.ok(!vault.hasItem("ACME-3"), "the deleted item is not put back");
  assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)));
});

/** OPS-2, made by another process, in a file not named after its key. Nothing else refers to it, so a rename goes ahead. */
async function addMisnamed(vault: Vault): Promise<void> {
  const other = await Vault.open(vault.root);
  const { key } = await other.createItem({ project: "OPS", summary: "Misnamed" });
  assert.equal(key, "OPS-2");
  await fs.rename(path.join(vault.root, "items/OPS-2.md"), path.join(vault.root, "items/copy.md"));
}

for (const when of ["before", "since"]) {
  test(`an item in a file not named after its key, there ${when} the last load, stays listed through an undone rename (TV-103)`, async (t) => {
    const vault = await vaultToRekey();
    await addMisnamed(vault);
    if (when === "before") await vault.load();
    await loadDuringUndoneRename(t, vault);
    assert.ok(vault.hasItem("OPS-2"));
    assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)));
  });
}

test("an item in a file not named after its key stays listed when item writes overlap every read of a load", async () => {
  const vault = await vaultToRekey();
  await addMisnamed(vault);
  const { reads, whole } = await loadOverlapped(vault, async (n, read) => {
    const seen = await read();
    await vault.updateItem("OPS-1", { summary: `Written during read ${n}` });
    return seen;
  });
  assert.ok(vault.hasItem("OPS-2"));
  assert.equal(vault.getItem("OPS-1").summary, "Written during read 3");
  assert.deepEqual([reads, whole], [3, 3], "only the item written is read again, not the whole vault");
});

test("a load that no write overlaps reads the vault once and takes no lock", async (t) => {
  const vault = await vaultToRekey();
  const mkdir = mock.method(fs, "mkdir");
  t.after(() => mkdir.mock.restore());
  const { reads, whole } = await loadOverlapped(vault, (_n, read) => read());
  assert.deepEqual([reads, whole], [1, 1]);
  assert.equal(mkdir.mock.callCount(), 0);
});

/**
 * Start a re-key of ACME-1 that writes `text` to its old file just after
 * removing it, and is then stopped by an edit to ACME-2.md. Returns the error.
 */
async function savedAgainDuring(t: TestContext, vault: Vault, op: "move" | "rename", text: string): Promise<string> {
  const old = path.join(vault.root, "items/ACME-1.md");
  const real = fs.rm.bind(fs) as (...args: unknown[]) => Promise<void>;
  let done = false;
  const rm = mock.method(fs, "rm", async (...args: unknown[]) => {
    await real(...args);
    if (String(args[0]) !== old || done) return;
    done = true;
    await fs.writeFile(old, text);
    await fs.appendFile(path.join(vault.root, "items/ACME-2.md"), "edited\n");
  });
  t.after(() => rm.mock.restore());
  let message = "";
  await assert.rejects(
    op === "move" ? vault.moveItemsToProject("ACME-1", "OPS") : vault.renameProject("ACME", "NEW"),
    (err: Error) => {
      message = err.message;
      return true;
    },
  );
  rm.mock.restore();
  assert.match(message, /items\/ACME-2\.md was changed by something else/);
  return message;
}

const decoded = (text: string) => Buffer.from(text, "base64").toString();

test("an old file saved again just as it was during a re-key that fails counts as put back (TV-125)", async (t) => {
  for (const op of ["move", "rename"] as const) {
    const vault = await vaultToRekey();
    const before = await snapshot(vault.root);
    const message = await savedAgainDuring(t, vault, op, decoded(before["items/ACME-1.md"]));
    assert.doesNotMatch(message, /by hand/);
    const after = await snapshot(vault.root);
    // The test edits the one, and a move reserves numbers in the other.
    for (const files of [before, after]) for (const k of ["items/ACME-2.md", ".counters.json"]) delete files[k];
    assert.deepEqual(after, before, op);
  }
});

test("an old file saved again with any other text does not cost the item its new copy (TV-125)", async (t) => {
  const texts: Array<[string, (old: string) => string, "second" | "only"]> = [
    ["an older version", (old) => old.replace("summary: Story", "summary: Draft"), "second"],
    ["a cut-off description", (old) => old.slice(0, old.indexOf("Last line")), "second"],
    ["empty", () => "", "only"],
    ["broken YAML", (old) => old.replace("summary:", "this: [is not valid\nsummary:"), "only"],
    ["plain text", () => "Just some notes\n", "only"],
    ["another item", (old) => old.replace("key: ACME-1", "key: ACME-9"), "only"],
  ];
  for (const op of ["move", "rename"] as const) {
    for (const [what, change, copy] of texts) {
      const vault = await vaultToRekey();
      await vault.updateItem("ACME-1", { description: "First line\n\nLast line" });
      const saved = change(await fs.readFile(path.join(vault.root, "items/ACME-1.md"), "utf8"));
      const message = await savedAgainDuring(t, vault, op, saved);
      const created = op === "move" ? "OPS-2" : "NEW-1";
      assert.match(message, /items\/ACME-1\.md was edited meanwhile and left as it is/);
      assert.ok(message.includes(`items/${created}.md was kept, as ${copy === "only" ? "the only" : "a second"} copy of ACME-1`), message);
      assert.equal(message.includes("the only copy"), copy === "only", message);
      assert.equal(message.includes(`move attachments/${created} back to attachments/ACME-1`), copy === "second", message);

      const after = await snapshot(vault.root);
      assert.equal(decoded(after["items/ACME-1.md"]), saved, `${op}, ${what}`);
      assert.match(decoded(after[`items/${created}.md`]), /summary: Story[\s\S]*Last line/, `${op}, ${what}`);
      assert.equal(decoded(after[`attachments/${created}/note.txt`]), "attached\n");
      assert.equal(vault.hasItem("ACME-1"), copy === "second");
      assert.equal(vault.getItem(created).summary, "Story");
      assert.equal(op === "rename", "projects/NEW.md" in after);
    }
  }
});

test("following the advice after an undone re-key leaves one whole item, and the re-key works (TV-131)", async (t) => {
  for (const op of ["move", "rename"] as const) {
    const vault = await vaultToRekey();
    const file = path.join(vault.root, "items/ACME-1.md");
    const saved = (await fs.readFile(file, "utf8")).replace("summary: Story", "summary: Draft");
    const message = await savedAgainDuring(t, vault, op, saved);
    const created = op === "move" ? "OPS-2" : "NEW-1";
    assert.ok(
      message.includes(
        `It may name keys that do not exist, and the other items call it ACME-1, so the easier way is to copy what you want to keep ` +
          `from it into items/ACME-1.md, then move attachments/${created} back to attachments/ACME-1, since it is the only one ` +
          "and is deleted with this copy, then delete this copy.",
      ),
      message,
    );

    await fs.writeFile(file, saved.replace("summary: Draft", "summary: Story"));
    await fs.rename(path.join(vault.root, "attachments", created), path.join(vault.root, "attachments/ACME-1"));
    await vault.deleteItem(created);
    if (op === "rename") {
      await assert.rejects(vault.renameProject("ACME", "NEW"), /Project NEW already exists/);
      assert.match(message, /Renaming to NEW is refused until it is deleted, so once it is empty, delete it\.$/);
      await vault.deleteProject("NEW");
      await vault.renameProject("ACME", "NEW");
    } else {
      await vault.moveItemsToProject("ACME-1", "OPS");
    }
    await assertAttachmentsExist(vault);
    assert.equal(vault.listItems({ limit: 500 }).items.filter((i) => i.summary === "Story").length, 1);
  }
});

test("a new project file that cannot be removed again is to be deleted before the next rename (TV-131)", async (t) => {
  const vault = await vaultToRekey();
  const { stop } = failOn(t, vault.root, "rename", "attachments/NEW-2");
  const { stop: stopRm } = failOn(t, vault.root, "rm", "projects/NEW.md");
  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /by hand: projects\/NEW\.md could not be removed \(EPERM\), so delete project NEW before renaming to it again\.$/,
  );
  stopRm();
  stop();
  await vault.deleteProject("NEW");
  await vault.renameProject("ACME", "NEW");
});

test("the undo waits for a new file that is busy for a moment, and removes it (TV-125)", async (t) => {
  const vault = await vaultToRekey();
  const before = await snapshot(vault.root);
  failOn(t, vault.root, "rm", "items/ACME-1.md");
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let busy = 2;
  const read = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === path.join(vault.root, "items/NEW-1.md") && busy-- > 0) {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return real(...args);
  });
  t.after(() => read.mock.restore());
  await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
    assert.doesNotMatch(err.message, /check these by hand/);
    return true;
  });
  assert.ok(busy <= 0, "the file was busy when the undo read it");
  assert.deepEqual(await snapshot(vault.root), before);
});
