// TV-101: an item file that could not be read or parsed is not in the index, so
// renaming its project passed over it and left it under the old key, in a
// project that no longer existed, without a word.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { Vault } from "../src/vault.js";

/** ACME-1 and ACME-2, and OPS-1, which depends on ACME-1. */
async function twoProjects(): Promise<Vault> {
  const vault = await Vault.init(await fs.mkdtemp(path.join(os.tmpdir(), "vault-rename-unread-")));
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Two" });
  await vault.createItem({ project: "OPS", summary: "Outside", dependsOn: ["ACME-1"] });
  return vault;
}

/** Every file the rename could touch, by path, with its text. */
async function filesOf(vault: Vault): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const dir of ["items", "projects"]) {
    for (const file of await fs.readdir(path.join(vault.root, dir))) {
      out[`${dir}/${file}`] = await fs.readFile(path.join(vault.root, dir, file), "utf8");
    }
  }
  out.counters = await fs.readFile(path.join(vault.root, ".counters.json"), "utf8");
  return out;
}

/** Fail `fs[op]` on `target` with EACCES, the first `times` times. */
function deny(t: TestContext, op: "readFile" | "readdir", target: string, times = Infinity): () => void {
  const real = fs[op].bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let left = times;
  const mocked = mock.method(fs, op, async (...args: unknown[]) => {
    if (String(args[0]) === target && left-- > 0) {
      throw Object.assign(new Error(`EACCES: permission denied, '${target}'`), { code: "EACCES" });
    }
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return stop;
}

test("renameProject refuses while an item file will not parse, then renames once it is fixed", async () => {
  const vault = await twoProjects();
  const file = path.join(vault.root, "items", "ACME-2.md");
  const good = await fs.readFile(file, "utf8");
  await fs.writeFile(file, "---\nthis: [is not valid\n---\n");
  const before = await filesOf(vault);

  await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
    assert.match(err.message, /ACME was not renamed, and nothing was changed\. 1 file/);
    assert.match(err.message, /^items\/ACME-2\.md: ./m);
    assert.doesNotMatch(err.message, /ACME-1/);
    return true;
  });
  assert.deepEqual(await filesOf(vault), before);
  assert.equal(vault.getItem("ACME-1").project, "ACME");

  await fs.writeFile(file, good);
  await vault.renameProject("ACME", "NEW");
  assert.equal(vault.getItem("NEW-2").summary, "Two");
  assert.deepEqual((await fs.readdir(path.join(vault.root, "items"))).sort(), [
    "NEW-1.md",
    "NEW-2.md",
    "OPS-1.md",
  ]);
});

test("renameProject refuses while an item file cannot be opened", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const stop = deny(t, "readFile", path.join(vault.root, "items", "ACME-2.md"));

  await assert.rejects(vault.renameProject("ACME", "NEW"), /^items\/ACME-2\.md: EACCES/m);
  stop();
  assert.deepEqual(await filesOf(vault), before);
});

test("renameProject refuses when an item file could not be opened only as the index was read", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  deny(t, "readFile", path.join(vault.root, "items", "ACME-2.md"), 1);

  await assert.rejects(vault.renameProject("ACME", "NEW"), /^items\/ACME-2\.md: .*so try again$/m);
  assert.deepEqual(await filesOf(vault), before);

  await vault.renameProject("ACME", "NEW");
  assert.equal(vault.getItem("NEW-2").summary, "Two");
});

test("renameProject refuses when the items folder cannot be listed", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const stop = deny(t, "readdir", path.join(vault.root, "items"));

  await assert.rejects(vault.renameProject("ACME", "NEW"), /items folder could not be listed.*EACCES/);
  stop();
  assert.deepEqual(await filesOf(vault), before);
});

test("renameProject refuses while a file named for the project declares another key", async () => {
  const vault = await twoProjects();
  const items = path.join(vault.root, "items");
  await fs.copyFile(path.join(items, "ACME-2.md"), path.join(items, "ACME-2 (conflicted copy).md"));
  const before = await filesOf(vault);

  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /items\/ACME-2 \(conflicted copy\)\.md: it declares key: ACME-2$/m,
  );
  assert.deepEqual(await filesOf(vault), before);
});

test("an unreadable item in another project does not stop a rename", async () => {
  const vault = await twoProjects();
  const broken = path.join(vault.root, "items", "OPS-2.md");
  await fs.writeFile(broken, "---\nthis: [is not valid\n---\n");

  await vault.renameProject("ACME", "NEW");
  assert.deepEqual(vault.getItem("OPS-1").dependsOn, ["NEW-1"]);
  assert.equal(await fs.readFile(broken, "utf8"), "---\nthis: [is not valid\n---\n");
});

const BROKEN = "---\nthis: [is not valid\n---\n";

/** A readable copy of ACME-2 with its own text, under a name the project pattern does not match. */
async function addCopyOfAcme2(vault: Vault): Promise<void> {
  const items = path.join(vault.root, "items");
  const text = await fs.readFile(path.join(items, "ACME-2.md"), "utf8");
  await fs.writeFile(path.join(items, "Copy of ACME-2.md"), text.replace("Two", "Two, copied"));
}

test("renameProject refuses while an item file will not parse, though a copy supplies its key", async () => {
  const vault = await twoProjects();
  await addCopyOfAcme2(vault);
  await fs.writeFile(path.join(vault.root, "items", "ACME-2.md"), BROKEN);
  await vault.load();
  assert.equal(vault.getItem("ACME-2").summary, "Two, copied");
  const before = await filesOf(vault);

  await assert.rejects(vault.renameProject("ACME", "NEW"), /^items\/ACME-2\.md: ./m);
  assert.deepEqual(await filesOf(vault), before);
});

test("renameProject refuses when a copy supplied the key of a file that only failed to open for a moment", async (t) => {
  const vault = await twoProjects();
  await addCopyOfAcme2(vault);
  const before = await filesOf(vault);
  deny(t, "readFile", path.join(vault.root, "items", "ACME-2.md"), 1);

  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /^items\/ACME-2\.md: .*so try again\nitems\/Copy of ACME-2\.md: it declares key: ACME-2$/m,
  );
  assert.deepEqual(await filesOf(vault), before);
});

test("renameProject refuses while an item file with a lower-case name will not parse", async () => {
  const vault = await twoProjects();
  const items = path.join(vault.root, "items");
  await fs.rm(path.join(items, "ACME-2.md"));
  await fs.writeFile(path.join(items, "acme-2.md"), BROKEN);
  const before = await filesOf(vault);

  await assert.rejects(vault.renameProject("ACME", "NEW"), /^items\/acme-2\.md: ./m);
  assert.deepEqual(await filesOf(vault), before);
});

test("renameProject still renames a readable item file with a lower-case name", async () => {
  const vault = await twoProjects();
  const items = path.join(vault.root, "items");
  await fs.rename(path.join(items, "ACME-2.md"), path.join(items, "acme-2.md"));

  await vault.renameProject("ACME", "NEW");
  assert.equal(vault.getItem("NEW-2").summary, "Two");
  const files = await fs.readdir(items);
  assert.ok(files.includes("NEW-2.md"));
  // Where case counts in filenames, the old file is not the one the rename
  // removes, so it stays, as it did before TV-101 (TV-119). CI
  // runs on Windows only, so nothing there checks that half.
  const caseCounts = await fs.access(path.join(vault.root, "ITEMS")).then(
    () => false,
    () => true,
  );
  assert.equal(files.includes("acme-2.md"), caseCounts);
});

test("a refused rename gives each file one line, and names at most ten", async () => {
  const vault = await twoProjects();
  for (let n = 10; n < 22; n++) {
    await fs.writeFile(path.join(vault.root, "items", `ACME-${n}.md`), BROKEN);
  }

  await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
    const [intro, ...lines] = err.message.split("\n");
    assert.match(intro, /12 file\(s\)/);
    assert.equal(lines.length, 11);
    lines.slice(0, 10).forEach((line, i) => assert.match(line, new RegExp(`^items/ACME-${10 + i}\\.md: .`)));
    assert.equal(lines[10], "and 2 more");
    return true;
  });
});
