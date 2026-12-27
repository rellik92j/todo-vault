// TV-101: an item file that could not be read or parsed is not in the index, so
// renaming its project passed over it and left it under the old key, in a
// project that no longer existed, without a word.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
    /items\/ACME-2 \(conflicted copy\)\.md: it declares key: ACME-2, as items\/ACME-2\.md does, so keep only one$/m,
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
    /^items\/ACME-2\.md: .*so try again\nitems\/Copy of ACME-2\.md: it declares key: ACME-2, and items\/ACME-2\.md is named for it, so keep only one$/m,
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
  assert.deepEqual((await fs.readdir(items)).sort(), ["NEW-1.md", "NEW-2.md", "OPS-1.md"]);
});

// ------------------------------------------- where case counts in filenames

/** `twoProjects`, with case counting in `items/`. Windows can do that for one folder. Skips the test where it cannot. */
async function caseCounts(t: TestContext): Promise<{ vault: Vault; items: string } | undefined> {
  const vault = await twoProjects();
  const items = path.join(vault.root, "items");
  if (process.platform === "win32") {
    // The folder has to be empty when it is turned on.
    const aside = path.join(vault.root, "aside");
    await fs.rename(items, aside);
    await fs.mkdir(items);
    try {
      execFileSync("fsutil", ["file", "setCaseSensitiveInfo", items, "enable"], { stdio: "ignore" });
    } catch {
      // Checked below.
    }
    for (const name of await fs.readdir(aside)) await fs.rename(path.join(aside, name), path.join(items, name));
  }
  if (await fs.access(path.join(items, "acme-1.md")).then(() => true, () => false)) {
    t.skip("case does not count in filenames here");
    return undefined;
  }
  return { vault, items };
}

test("where case counts, a rename removes the lower-case file it read the item from", async (t) => {
  const { vault, items } = (await caseCounts(t)) ?? {};
  if (!vault || !items) return;
  await fs.rename(path.join(items, "ACME-2.md"), path.join(items, "acme-2.md"));
  await fs.rename(path.join(items, "OPS-1.md"), path.join(items, "ops-1.md"));

  await vault.renameProject("ACME", "NEW");
  // One file each: a second would come back as an item in ACME, or put the old reference back.
  assert.deepEqual((await fs.readdir(items)).sort(), ["NEW-1.md", "NEW-2.md", "OPS-1.md"]);
  assert.deepEqual((await vault.load()).errors, []);
  assert.equal(vault.getItem("NEW-2").summary, "Two");
  assert.deepEqual(vault.getItem("OPS-1").dependsOn, ["NEW-1"]);
});

test("where case counts, an edit to the lower-case file stops the rename and is kept", async (t) => {
  const { vault, items } = (await caseCounts(t)) ?? {};
  if (!vault || !items) return;
  const lower = path.join(items, "acme-2.md");
  await fs.rename(path.join(items, "ACME-2.md"), lower);
  await fs.rename(path.join(items, "OPS-1.md"), path.join(items, "ops-1.md"));
  const before = await filesOf(vault);

  const real = fs.rm.bind(fs) as (...args: unknown[]) => Promise<void>;
  const edited = before["items/acme-2.md"].replace("summary: Two", "summary: By hand");
  const mocked = mock.method(fs, "rm", async (...args: unknown[]) => {
    await real(...args);
    if (String(args[0]) === path.join(items, "ACME-1.md")) await fs.writeFile(lower, edited);
  });
  t.after(() => mocked.mock.restore());
  await assert.rejects(vault.renameProject("ACME", "NEW"), /^VaultError: items\/acme-2\.md was changed by something else/);
  mocked.mock.restore();
  assert.deepEqual(await filesOf(vault), { ...before, "items/acme-2.md": edited });
});

test("where case counts, undoing keeps the new file of an item whose lower-case file cannot be put back", async (t) => {
  const { vault, items } = (await caseCounts(t)) ?? {};
  if (!vault || !items) return;
  const lower = path.join(items, "ops-1.md");
  await fs.rename(path.join(items, "OPS-1.md"), lower);

  // The last step, removing the old project file, fails, and so does putting ops-1.md back.
  const refuse = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  const rm = fs.rm.bind(fs) as (...args: unknown[]) => Promise<void>;
  const rename = fs.rename.bind(fs) as (...args: unknown[]) => Promise<void>;
  const mocks = [
    mock.method(fs, "rm", async (...args: unknown[]) =>
      String(args[0]) === path.join(vault.root, "projects", "ACME.md") ? refuse() : rm(...args),
    ),
    mock.method(fs, "rename", async (...args: unknown[]) => (String(args[1]) === lower ? refuse() : rename(...args))),
  ];
  t.after(() => mocks.forEach((m) => m.mock.restore()));
  await assert.rejects(vault.renameProject("ACME", "NEW"), /items\/OPS-1\.md was kept, as the only copy of OPS-1/);
  assert.deepEqual((await fs.readdir(items)).filter((name) => name.endsWith(".md")).sort(), [
    "ACME-1.md",
    "ACME-2.md",
    "OPS-1.md",
  ]);
});

test("where case counts, a move or rename names the second file of an item it has to update", async (t) => {
  const { vault, items } = (await caseCounts(t)) ?? {};
  if (!vault || !items) return;
  const text = await fs.readFile(path.join(items, "OPS-1.md"), "utf8");
  await fs.writeFile(path.join(items, "ops-1.md"), text.replace("summary: Outside", "summary: Other"));
  const before = await filesOf(vault);
  const expected = /^items\/ops-1\.md: it declares key: OPS-1, as items\/OPS-1\.md does, so keep only one$/m;
  await assert.rejects(vault.renameProject("ACME", "NEW"), expected);
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), expected);
  assert.deepEqual(await filesOf(vault), before);
});

test("where case counts, so does one beside an upper-case file that cannot be read", async (t) => {
  const { vault, items } = (await caseCounts(t)) ?? {};
  if (!vault || !items) return;
  await fs.rename(path.join(items, "OPS-1.md"), path.join(items, "ops-1.md"));
  await fs.writeFile(path.join(items, "OPS-1.md"), BROKEN);
  const before = await filesOf(vault);
  for (const op of [() => vault.renameProject("ACME", "NEW"), () => vault.moveItemsToProject("ACME-1", "OPS")]) {
    await assert.rejects(op(), (err: Error) => {
      assert.match(err.message, /and nothing was changed\. 2 file\(s\)/);
      assert.match(err.message, /^items\/OPS-1\.md: Frontmatter is not valid YAML/m);
      assert.match(err.message, /^items\/ops-1\.md: it declares key: OPS-1, and items\/OPS-1\.md is named for it, so keep only one$/m);
      return true;
    });
    assert.deepEqual(await filesOf(vault), before);
  }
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
