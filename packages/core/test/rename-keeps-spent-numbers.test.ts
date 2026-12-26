// TV-118: renaming a project deleted the old key's mark in `.counters.json`, so
// a project created under that key again issued ACME-1 a second time.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";

import { RENAME_RETRY_DELAYS_MS } from "../src/util.js";
import { Vault } from "../src/vault.js";

/** ACME-1 and ACME-2, and OPS-1, which depends on ACME-1. */
async function twoProjects(): Promise<Vault> {
  const vault = await Vault.init(await fs.mkdtemp(path.join(os.tmpdir(), "vault-rename-spent-")));
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Two" });
  await vault.createItem({ project: "OPS", summary: "Outside", dependsOn: ["ACME-1"] });
  return vault;
}

const countersPath = (vault: Vault) => path.join(vault.root, ".counters.json");

const counters = async (vault: Vault): Promise<unknown> =>
  JSON.parse(await fs.readFile(countersPath(vault), "utf8"));

/** Create ACME again, and return the key of the first item in it. */
async function firstKeyOfNewAcme(vault: Vault): Promise<string> {
  await vault.createProject({ key: "ACME", name: "Another Acme" });
  return (await vault.createItem({ project: "ACME", summary: "Later" })).key;
}

/** Every file under the vault, by path, with its text. */
async function filesOf(vault: Vault): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(vault.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(vault.root, full).split(path.sep).join("/")] = await fs.readFile(full, "utf8");
  }
  return out;
}

/**
 * Fail reads of `.counters.json` with EBUSY while `when` says so, given how many
 * have failed. Returns that number, and a way to stop.
 */
async function holdCounters(
  t: TestContext,
  vault: Vault,
  when: (failed: number) => boolean | Promise<boolean>,
): Promise<{ failed: () => number; stop: () => void }> {
  const target = countersPath(vault);
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let failed = 0;
  const mocked = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === target && (await when(failed))) {
      failed += 1;
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${target}'`), { code: "EBUSY" });
    }
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return { failed: () => failed, stop };
}

/** The rename has got as far as removing the old project file. */
const oldProjectGone = (vault: Vault) => () =>
  fs.access(path.join(vault.root, "projects", "ACME.md")).then(
    () => false,
    () => true,
  );

test("a project created under a renamed project's old key does not issue its numbers again", async () => {
  const vault = await twoProjects();
  await vault.renameProject("ACME", "NEW");
  assert.deepEqual(await counters(vault), { ACME: 2, NEW: 2, OPS: 1 });

  assert.equal(await firstKeyOfNewAcme(vault), "ACME-3");
  assert.equal((await vault.createItem({ project: "NEW", summary: "Next" })).key, "NEW-3");
});

test("numbers of items deleted before the rename stay used under both keys", async () => {
  const vault = await twoProjects();
  await vault.deleteItem("ACME-2");
  await vault.renameProject("ACME", "NEW");

  assert.equal(await firstKeyOfNewAcme(vault), "ACME-3");
  assert.equal((await vault.createItem({ project: "NEW", summary: "Next" })).key, "NEW-3");
});

test("the items count when .counters.json is missing or behind them", async () => {
  for (const damage of [
    (file: string) => fs.rm(file),
    (file: string) => fs.writeFile(file, '{ "ACME": 1, "OPS": 1 }\n'),
  ]) {
    const vault = await twoProjects();
    await damage(countersPath(vault));
    await vault.renameProject("ACME", "NEW");
    assert.equal(await firstKeyOfNewAcme(vault), "ACME-3");
  }
});

test("renaming back gives the items their old keys, and goes on after the highest number", async () => {
  const vault = await twoProjects();
  const { id } = vault.getItem("ACME-1");
  await vault.renameProject("ACME", "NEW");
  await vault.createItem({ project: "NEW", summary: "Three" });
  await vault.renameProject("NEW", "ACME");

  assert.equal(vault.getItem("ACME-1").id, id);
  assert.equal(vault.getItem("ACME-3").summary, "Three");
  assert.deepEqual(await counters(vault), { ACME: 3, NEW: 3, OPS: 1 });
  assert.equal((await vault.createItem({ project: "ACME", summary: "Next" })).key, "ACME-4");
});

test("an item moved into the old key's new project does not get a used number", async () => {
  const vault = await twoProjects();
  await vault.renameProject("ACME", "NEW");
  await vault.createProject({ key: "ACME", name: "Another Acme" });
  await vault.moveItemsToProject("OPS-1", "ACME");
  assert.equal(vault.getItem("ACME-3").summary, "Outside");
});

test("an item trashed before the rename can be restored into the old key's new project", async () => {
  const vault = await twoProjects();
  await vault.deleteItem("ACME-2");
  await vault.renameProject("ACME", "NEW");
  assert.equal(await firstKeyOfNewAcme(vault), "ACME-3");

  const [trashed] = await vault.listTrash();
  await vault.restoreItem(trashed.file);
  assert.equal(vault.getItem("ACME-2").summary, "Two");
});

test("renaming a project that never had an item leaves the counters alone", async () => {
  const vault = await twoProjects();
  await vault.createProject({ key: "EMPTY", name: "Empty" });
  const before = await fs.readFile(countersPath(vault), "utf8");
  await vault.renameProject("EMPTY", "NEW");
  assert.equal(await fs.readFile(countersPath(vault), "utf8"), before);
});

const LIMIT = Number.MAX_SAFE_INTEGER;

/** A hand-made item in ACME whose number is `number`, copied from ACME-2. */
async function addByHand(vault: Vault, number: string): Promise<void> {
  const text = await fs.readFile(path.join(vault.root, "items", "ACME-2.md"), "utf8");
  await fs.writeFile(
    path.join(vault.root, "items", `ACME-${number}.md`),
    text
      .replace("key: ACME-2", `key: ACME-${number}`)
      .replace("summary: Two", "summary: By hand")
      .replace(/^id: .*$/m, "id: 7c1f0000-0000-4000-8000-0000000000e2"),
  );
  await vault.load();
  assert.equal(vault.getItem(`ACME-${number}`).summary, "By hand");
}

// A mark no number can follow exactly would leave the old key's next project
// with a used key first and then no key at all.
const tooLarge: Array<{ what: string; number: string; create?: true; drop?: true; next: string[]; marks: object }> = [
  { what: "past the limit", number: "20261224123456789", next: ["ACME-3", "ACME-4"], marks: { ACME: 2, NEW: 2 } },
  {
    what: "past the limit, after a create has stored such a mark",
    number: "20261224123456789",
    create: true,
    next: ["ACME-3", "ACME-4"],
    marks: { ACME: 2, NEW: 2 },
  },
  {
    // The create wrote its number over the mark, so nothing says 2 was used.
    what: "past the limit, after such a create, with no ordinary item left",
    number: "20261224123456789",
    create: true,
    drop: true,
    next: ["ACME-1", "ACME-2"],
    marks: {},
  },
  { what: "exactly at the limit", number: String(LIMIT), next: ["ACME-3", "ACME-4"], marks: { ACME: 2, NEW: 2 } },
  {
    what: "exactly at the limit, after a create",
    number: String(LIMIT),
    create: true,
    next: ["ACME-3", "ACME-4"],
    marks: { ACME: 2, NEW: 2 },
  },
];

for (const { what, number, create, drop, next, marks } of tooLarge) {
  test(`an item number ${what} is no mark for the old key, and stops no rename`, async () => {
    const vault = await twoProjects();
    await addByHand(vault, number);
    if (create) {
      await vault.createItem({ project: "ACME", summary: "Next" });
      assert.ok(((await counters(vault)) as { ACME: number }).ACME > LIMIT, "the create stored a mark past the limit");
    }
    if (drop) for (const key of ["ACME-1", "ACME-2"]) await vault.deleteItem(key);

    await vault.renameProject("ACME", "NEW");
    assert.equal(vault.getItem(`NEW-${number}`).summary, "By hand");
    assert.deepEqual(await counters(vault), { ...marks, OPS: 1 });
    await vault.renameProject("NEW", "ACME");
    assert.equal(vault.getItem(`ACME-${number}`).summary, "By hand");
    await vault.renameProject("OPS", "OPT");
    await vault.renameProject("ACME", "NEW");

    const keys = [await firstKeyOfNewAcme(vault), (await vault.createItem({ project: "ACME", summary: "Second" })).key];
    assert.deepEqual(keys, next);
  });
}

test("the largest number that counts is the one below the limit", async () => {
  const vault = await twoProjects();
  await addByHand(vault, String(LIMIT - 1));
  await vault.renameProject("ACME", "NEW");
  assert.deepEqual(await counters(vault), { ACME: LIMIT - 1, NEW: LIMIT - 1, OPS: 1 });
});

const damaged: Array<[string, string, RegExp]> = [
  ["cut short", '{ "ACME": 2, "OP', /\.counters\.json is not valid JSON \(.+\)/],
  ["empty", "", /\.counters\.json is not valid JSON/],
  ["a list", "[]", /\.counters\.json is not an object of project keys and numbers/],
  ["null", "null", /\.counters\.json is not an object of project keys and numbers/],
  ["text for a mark", '{ "ACME": 2, "OPS": "1" }', /\.counters\.json has "1" for OPS, which is not a whole number/],
  ["null for a mark", '{ "ACME": null, "OPS": 1 }', /\.counters\.json has null for ACME, which/],
  ["a negative mark", '{ "ACME": 2, "OPS": -1 }', /\.counters\.json has -1 for OPS, which/],
  ["a fraction for a mark", '{ "ACME": 2.5, "OPS": 1 }', /\.counters\.json has 2\.5 for ACME, which/],
];

for (const [what, text, expected] of damaged) {
  test(`renameProject refuses, changing nothing, when .counters.json is damaged: ${what}`, async () => {
    const vault = await twoProjects();
    await fs.writeFile(countersPath(vault), text);
    const before = await filesOf(vault);

    await assert.rejects(vault.renameProject("ACME", "NEW"), (err: Error) => {
      assert.equal(err.name, "VaultError");
      assert.match(err.message, /^Project ACME was not renamed, and nothing was changed\. /);
      assert.match(err.message, expected);
      return true;
    });
    assert.deepEqual(await filesOf(vault), before);
    assert.equal(vault.getItem("ACME-1").project, "ACME");

    await fs.writeFile(countersPath(vault), '{ "ACME": 2, "OPS": 1 }\n');
    await vault.renameProject("ACME", "NEW");
    assert.deepEqual(await counters(vault), { ACME: 2, NEW: 2, OPS: 1 }, "and works once it is corrected");
  });
}

test("a .counters.json held for a moment does not stop the rename, at either read", async (t) => {
  const early = await twoProjects();
  const first = await holdCounters(t, early, (failed) => failed < 2);
  await early.renameProject("ACME", "NEW");
  assert.equal(first.failed(), 2);
  first.stop();
  assert.deepEqual(await counters(early), { ACME: 2, NEW: 2, OPS: 1 });

  const late = await twoProjects();
  const gone = oldProjectGone(late);
  const second = await holdCounters(t, late, async (failed) => failed < 2 && (await gone()));
  await late.renameProject("ACME", "NEW");
  assert.equal(second.failed(), 2);
  second.stop();
  assert.deepEqual(await counters(late), { ACME: 2, NEW: 2, OPS: 1 });
});

test("a .counters.json that stays held refuses the rename before anything changes", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const { failed, stop } = await holdCounters(t, vault, () => true);
  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /^VaultError: Project ACME was not renamed, and nothing was changed\. \.counters\.json could not be read \(EBUSY/,
  );
  assert.equal(failed(), RENAME_RETRY_DELAYS_MS.length + 1, "it was given the whole retry budget");
  stop();
  assert.deepEqual(await filesOf(vault), before);
});

test("a .counters.json that becomes unreadable during the rename undoes it", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const { failed, stop } = await holdCounters(t, vault, oldProjectGone(vault));
  await assert.rejects(
    vault.renameProject("ACME", "NEW"),
    /^VaultError: Project ACME was not renamed, and what it had changed was undone\. \.counters\.json could not be read \(EBUSY/,
  );
  assert.equal(failed(), RENAME_RETRY_DELAYS_MS.length + 1);
  stop();
  assert.deepEqual(await filesOf(vault), before);
  assert.deepEqual(vault.listProjects().map((p) => p.key).sort(), ["ACME", "OPS"]);
});
