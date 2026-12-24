// TV-116: one move used to rewrite every file in the project, with a new
// `updated`, whenever any item in it had no rank. These read the files.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";
import { promisify } from "node:util";

import type { Status } from "../src/constants.js";
import { buildPushPlan, JiraMapSchema } from "../src/jira.js";
import { boardColumns } from "../src/ordering.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);
const LONG_AGO = "2026-01-01T00:00:00.000Z";

/** ACME-1, ACME-2 and so on, each with the rank and status given, last updated long ago. */
async function vaultOf(specs: Array<{ rank?: number; status?: Status }>, git = false): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-ranking-writes-"));
  if (git) {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  }
  const vault = await Vault.init(dir, { git });
  await vault.createProject({ key: "ACME", name: "Acme" });
  for (const { rank, status } of specs) {
    const { key } = await vault.createItem({ project: "ACME", summary: "An item", status });
    if (rank !== undefined) await vault.updateItem(key, { rank });
    const file = vault.itemPath(key);
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^updated: .*$/m, `updated: ${LONG_AGO}`));
  }
  if (git) {
    await execFileAsync("git", ["add", "-A"], { cwd: dir });
    await execFileAsync("git", ["commit", "-m", "Dates"], { cwd: dir });
  }
  assert.deepEqual((await vault.load()).errors, []);
  return vault;
}

const files = async (vault: Vault) => {
  const dir = path.join(vault.root, "items");
  const names = await fs.readdir(dir);
  return new Map(await Promise.all(names.map(async (n) => [n.slice(0, -3), await fs.readFile(path.join(dir, n), "utf8")] as const)));
};

/** Run `move`, and say which items' files are no longer the same bytes. */
async function changedBy(vault: Vault, move: () => Promise<unknown>): Promise<string[]> {
  const before = await files(vault);
  await move();
  const after = await files(vault);
  assert.deepEqual([...after.keys()], [...before.keys()]);
  return [...after].filter(([key, text]) => before.get(key) !== text).map(([key]) => key);
}

/** One column as a fresh process draws it. */
async function columnOf(vault: Vault, status: Status): Promise<string> {
  const fresh = await Vault.open(vault.root);
  const [column] = boardColumns(fresh.listItems({ project: "ACME" }).items, ["ACME"], [status]);
  return column.items.map((i) => i.key.slice("ACME-".length)).join(" ");
}
const todo = (vault: Vault) => columnOf(vault, "todo");

const log = async (vault: Vault) =>
  (await execFileAsync("git", ["log", "--format=%s"], { cwd: vault.root })).stdout.trim().split("\n");

test("a drop among ranked cards writes one file in a project with unranked items", async () => {
  const vault = await vaultOf([{ rank: 1000 }, { rank: 2000 }, {}, {}, { status: "done" }, { rank: 500, status: "done" }], true);
  const commits = (await log(vault)).length;

  assert.deepEqual(await changedBy(vault, () => vault.moveItem("ACME-4", { after: "ACME-1", before: "ACME-2" })), ["ACME-4"]);
  assert.equal(await todo(vault), "1 4 2 3");

  const after = await log(vault);
  assert.equal(after.length, commits + 1, "one commit");
  assert.equal(after[0], "Reorder ACME-4");
});

test("a drop below unranked cards writes those and the moved one, and only its `updated`", async () => {
  const vault = await vaultOf([{ rank: 1000 }, {}, { status: "blocked" }, {}, {}, {}, { status: "done" }], true);
  const commits = (await log(vault)).length;

  const changed = await changedBy(vault, () => vault.moveItem("ACME-6", { after: "ACME-4" }));
  assert.deepEqual(changed, ["ACME-2", "ACME-3", "ACME-4", "ACME-6"]);
  assert.equal(await todo(vault), "1 2 4 6 5");
  assert.equal((await log(vault)).length, commits + 1, "one commit for all of them");

  const fresh = await Vault.open(vault.root);
  const touched = fresh.listItems({ project: "ACME" }).items.filter((i) => i.updated !== LONG_AGO);
  assert.deepEqual(touched.map((i) => i.key), ["ACME-6"]);
});

test("a closed gap leaves items further away alone, and no `updated` but the moved item's changes", async () => {
  const vault = await vaultOf([{ rank: 1000 }, { rank: 1001 }, { rank: 2000 }, { rank: 3000 }, {}, {}]);
  assert.deepEqual(await changedBy(vault, () => vault.moveItem("ACME-5", { before: "ACME-2" })), ["ACME-2", "ACME-5"]);
  assert.equal(await todo(vault), "1 5 2 3 4 6");
  assert.equal(vault.getItem("ACME-2").updated, LONG_AGO);
  assert.notEqual(vault.getItem("ACME-5").updated, LONG_AGO);
});

const four: Status[] = ["todo", "todo", "todo", "todo", "done", "done", "done"];
const across: Array<{
  what: string; statuses: Status[]; key: string; after: string; to: Status; order: string; ranks: string[];
}> = [
  { what: "closing an item placed after a closed one", statuses: four, key: "ACME-1", after: "ACME-6", to: "done", order: "5 6 1 7", ranks: ["ACME-5", "ACME-6"] },
  { what: "reopening an item placed after an open one", statuses: four, key: "ACME-7", after: "ACME-2", to: "todo", order: "1 2 7 3 4", ranks: ["ACME-1", "ACME-2"] },
  { what: "closing one of two in progress", statuses: ["in_progress", "in_progress", "done", "done", "done"], key: "ACME-1", after: "ACME-4", to: "done", order: "3 4 1 5", ranks: ["ACME-3", "ACME-4"] },
];
for (const { what, statuses, key, after, to, order, ranks } of across) {
  for (const allRanked of [true, false]) {
    test(`${what} leaves it next to that one, ${allRanked ? "all" : "none"} ranked`, async () => {
      const vault = await vaultOf(statuses.map((status, i) => ({ status, rank: allRanked ? (i + 1) * 1000 : undefined })));
      const others = async () => {
        const fresh = await Vault.open(vault.root);
        return fresh.listItems({ project: "ACME", sort: "rank" }).items.map((i) => i.key).filter((k) => k !== key);
      };
      const before = await others();
      const changed = await changedBy(vault, () => vault.moveItem(key, { after }));
      assert.deepEqual(changed, [...(allRanked ? [] : ranks), key].sort(), "nothing is written for its place until then");
      assert.deepEqual(await others(), before);

      await vault.transition(key, to);
      assert.equal(await columnOf(vault, to), order);
      assert.deepEqual(await others(), before);
    });
  }
}

test("a position no rank can meet writes and commits nothing", async () => {
  const vault = await vaultOf([{ rank: 1000 }, { rank: 2000 }, {}], true);
  const commits = (await log(vault)).length;
  const changed = await changedBy(vault, () =>
    assert.rejects(
      vault.moveItem("ACME-3", { after: "ACME-2", before: "ACME-1" }),
      /Cannot place ACME-3 after ACME-2 and before ACME-1: ACME-1 does not come after ACME-2/,
    ),
  );
  assert.deepEqual(changed, []);
  assert.equal((await log(vault)).length, commits);
});

/** Make the write of one item's file fail, as when another program has it open. */
function failWriting(t: TestContext, vault: Vault, key: string): void {
  const rename = fs.rename.bind(fs);
  const mocked = mock.method(fs, "rename", async (from: string, to: string) => {
    if (path.resolve(String(to)) === path.resolve(vault.itemPath(key))) {
      throw Object.assign(new Error("in use"), { code: "EIO" });
    }
    return rename(from, to);
  });
  t.after(() => mocked.mock.restore());
}

const partway: Array<[string, Array<{ rank?: number }>, string[]]> = [
  // Spread for ACME-6 after ACME-1: ACME-4 is written first, then 3, 2 and 6.
  ["spreading a closed gap", [{ rank: 1000 }, { rank: 1001 }, { rank: 1002 }, { rank: 1003 }, { rank: 2000 }, {}], ["4", "3", "2", "6"]],
  // Ranked for ACME-6 after ACME-5: ACME-2 is written first.
  ["ranking unranked items", [{ rank: 1000 }, {}, {}, {}, {}, {}], ["2", "3", "4", "5", "6"]],
];
for (const [what, specs, written] of partway) {
  for (const [done, failing] of written.entries()) {
    test(`a write that fails while ${what}, after ${done} file(s), leaves the order as it was`, async (t) => {
      const vault = await vaultOf(specs);
      const target = written[0] === "4" ? "ACME-1" : "ACME-5";
      failWriting(t, vault, `ACME-${failing}`);
      const changed = await changedBy(vault, () => assert.rejects(vault.moveItem("ACME-6", { after: target }), /in use/));
      assert.deepEqual(changed, written.slice(0, done).map((n) => `ACME-${n}`).sort());
      assert.equal(await todo(vault), "1 2 3 4 5 6");
    });
  }
}

test("a rank given in passing is no change to push to Jira, and hides none", async () => {
  const vault = await vaultOf([{}, {}, {}, {}]);
  const map = JiraMapSchema.parse({
    jiraProjectKey: "ENG",
    issueTypes: { epic: "Epic", story: "Story", task: "Task", bug: "Bug", subtask: "Subtask" },
  });
  await vault.markPushed("ACME-1", "ENG-1");
  await vault.markPushed("ACME-2", "ENG-2");
  // Changed by hand, so the item still says it is pushed and unchanged.
  const file = vault.itemPath("ACME-2");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("summary: An item", "summary: Another summary"));
  await vault.load();

  await vault.moveItem("ACME-4", { after: "ACME-3" });
  const items = vault.listItems({ project: "ACME" }).items;
  assert.ok(items.filter((i) => i.key !== "ACME-4").every((i) => i.rank !== undefined), "all three were ranked");
  assert.equal(vault.getItem("ACME-1").sync.state, "pushed");

  const reasons = new Map(buildPushPlan(items, map, vault, { holdDrifted: true }).skipped.map((s) => [s.localKey, s.reason]));
  assert.match(reasons.get("ACME-1") ?? "", /unchanged/);
  assert.match(reasons.get("ACME-2") ?? "", /Changed since it was pushed as ENG-2/);
});
