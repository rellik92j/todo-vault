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
      /check these by hand: items\/NEW-1\.md could not be removed \(EPERM\), so it is a second copy of ACME-1, to be deleted; projects\/NEW\.md was kept, as the project of what is still in it\.$/,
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
    /by hand: items\/ACME-1\.md could not be put back \(EPERM\); attachments\/NEW-1 was kept, with the attachments of NEW-1; items\/NEW-1\.md was kept, as the only copy of ACME-1: references between it and other items may name keys that no longer exist; projects\/NEW\.md was kept, as the project of what is still in it\.$/,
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
    /by hand: projects\/ACME\.md could not be put back \(EPERM\), so nothing else was undone: project NEW holds every item, reference and attachment, and only \.counters\.json still counts under ACME\.$/,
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

// The load gives up on a clean read after three, each overlapped by a write.
// The third overlaps a rename that is failing, so the read holds the NEW files
// that the undo then removes, and neither copy of the index has them.
test("a load that read a re-key's files before they were taken back does not keep them", async (t) => {
  const vault = await vaultToRekey();
  const patched = vault as unknown as {
    readIndex: (...args: unknown[]) => Promise<{ items: Map<string, unknown> }>;
  };
  const readIndex = patched.readIndex.bind(vault);
  const realRename = fs.rename.bind(fs);
  let reads = 0;
  let sawNew = false;
  patched.readIndex = async (...args) => {
    const attempt = ++reads;
    if (attempt < 3) {
      const read = await readIndex(...args);
      patchedOff();
      await vault.updateItem("OPS-1", { summary: `Written during read ${attempt}` });
      patchedOn();
      return read;
    }
    patchedOff();
    let read: { items: Map<string, unknown> } | undefined;
    const rename = mock.method(fs, "rename", async (...a: Parameters<typeof fs.rename>) => {
      if (String(a[1]) !== path.join(vault.root, "attachments", "NEW-2")) return realRename(...a);
      read = await readIndex();
      throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    });
    t.after(() => rename.mock.restore());
    await assert.rejects(vault.renameProject("ACME", "NEW"), { code: "EPERM" });
    rename.mock.restore();
    assert.ok(read);
    sawNew = read.items.has("NEW-1");
    return read;
  };
  const wrapped = patched.readIndex;
  const patchedOff = () => void (patched.readIndex = readIndex);
  const patchedOn = () => void (patched.readIndex = wrapped);

  await vault.load();
  assert.equal(reads, 3, "every read was overlapped");
  assert.ok(sawNew, "the last read held the files the undo removed");
  assert.deepEqual(indexed(vault), indexed(await Vault.open(vault.root)));
  assert.deepEqual(indexed(vault).items.map((i) => i[0]), ["ACME-1", "ACME-2", "ACME-3", "OPS-1"]);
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
