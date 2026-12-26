// TV-112: `git log --follow` followed copies as well as renames, counted every
// commit in the vault for `--skip`, and lost an item whose re-key rewrote most
// of its file. One item's history is now found by its `id`. TV-113: in a vault
// inside a larger repository, every entry lost its fields. All of it is checked
// here against real git repositories.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseGitLog, parseRawLog, type FileChange, type HistoryPage } from "../src/history.js";
import { Vault, VaultError } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;

/** Long enough that two items with it are near-identical to git. */
const CHECKLIST = Array.from(
  { length: 7 },
  (_, i) => `- [ ] step ${i + 1} of the release checklist, done by whoever holds it`,
).join("\n");

async function repo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-item-history-"));
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "core.autocrlf", "false");
  return dir;
}

/** A vault with project SA: the repository itself, or a folder inside one. */
async function gitVault({ nested = false } = {}): Promise<Vault> {
  const top = await repo();
  let root = top;
  if (nested) {
    await fs.writeFile(path.join(top, "NOTES.md"), "# Unrelated\n");
    await commitAll(top, "Unrelated notes");
    root = path.join(top, "notes", "vault");
  }
  const vault = await Vault.init(root, { git: true });
  await vault.createProject({ key: "SA", name: "Sessions" });
  return vault;
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", message, "--no-verify");
}

const itemFile = (vault: Vault, key: string) => path.join(vault.root, "items", `${key}.md`);
const readItem = (vault: Vault, key: string) => fs.readFile(itemFile(vault, key), "utf8");
const writeItem = (vault: Vault, key: string, text: string) =>
  fs.writeFile(itemFile(vault, key), text);

/** One line per file in each entry, so a whole list can be compared at once. */
function lines(page: HistoryPage): string[] {
  const line = (f: FileChange) =>
    [
      f.kind,
      f.fromPath ? `${trim(f.fromPath)} > ${trim(f.path)}` : trim(f.path),
      ...f.fields.map((c) => `${c.field}=${c.after ?? "none"}`),
      ...(f.bodyChanged ? ["body"] : []),
    ].join(" ");
  return page.entries.map((e) => e.files.map(line).join(" & "));
}

/** `.trash/items/SA-1-<stamp>.md` → `trash/SA-1`, `items/SA-1.md` → `SA-1`. */
const trim = (p: string) =>
  p
    .replace(/^items\//, "")
    .replace(/^\.trash\/items\//, "trash/")
    .replace(/(-\d{4}-\d{2}-\d{2}T[\d-]+Z)?\.md$/, "");

/**
 * The whole list for one item, having checked that paging through it gives the
 * same list: every hash once, and `hasMore` false on the last page only.
 */
async function historyOf(vault: Vault, key: string, limits = [2]): Promise<string[]> {
  const whole = await vault.history({ key, limit: 100 });
  assert.equal(whole.hasMore, false);
  const hashes = whole.entries.map((e) => e.hash);
  assert.equal(new Set(hashes).size, hashes.length, "no commit is listed twice");

  for (const limit of limits) {
    const paged: HistoryPage["entries"] = [];
    for (let offset = 0; offset < Math.max(hashes.length, 1); offset += limit) {
      const page = await vault.history({ key, offset, limit });
      paged.push(...page.entries);
      assert.equal(
        page.hasMore,
        offset + limit < hashes.length,
        `hasMore at offset ${offset}, limit ${limit}, of ${hashes.length}`,
      );
    }
    assert.deepEqual(paged, whole.entries, `pages of ${limit}, joined, are the whole list`);
  }
  assert.deepEqual(await vault.history({ key, offset: hashes.length, limit: 5 }), {
    entries: [],
    hasMore: false,
  });
  return lines(whole);
}

/** How many git processes `run` starts. */
async function gitRuns(run: () => Promise<unknown>): Promise<number> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-git-trace-")), "trace");
  const saved = process.env.GIT_TRACE;
  process.env.GIT_TRACE = file;
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = saved;
  }
  return (await fs.readFile(file, "utf8")).split("built-in: git ").length - 1;
}

// ------------------------------------------------------------------- paging

test("an item's pages list each change once when other items' commits lie between", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one" });
  await vault.createItem({ project: "SA", summary: "two", description: CHECKLIST });
  for (let i = 1; i <= 5; i++) {
    await vault.updateItem("SA-1", { summary: `one v${i}` });
    await vault.updateItem("SA-2", { summary: `two v${i}a` });
    await vault.updateItem("SA-2", { summary: `two v${i}b` });
  }

  assert.deepEqual(await historyOf(vault, "SA-1", [1, 2, 3]), [
    "modified SA-1 summary=one v5",
    "modified SA-1 summary=one v4",
    "modified SA-1 summary=one v3",
    "modified SA-1 summary=one v2",
    "modified SA-1 summary=one v1",
    "added SA-1",
  ]);
});

// ------------------------------------------------------ only its own changes

test("an item created with nearly the same text lists only its own changes", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
  await vault.updateItem("SA-1", { priority: "high" });
  await vault.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
  await vault.updateItem("SA-2", { priority: "high" });

  assert.deepEqual(await historyOf(vault, "SA-2"), [
    "modified SA-2 priority=high",
    "added SA-2",
  ]);
});

test("a byte-identical copy starts at the copy, before and after its key is edited", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Original", description: CHECKLIST });
  await vault.updateItem("SA-1", { priority: "high" });
  const text = await readItem(vault, "SA-1");
  await writeItem(vault, "SA-9", text);
  await commitAll(vault.root, "Copy");
  assert.deepEqual(await historyOf(vault, "SA-9"), ["added SA-9"]);

  await writeItem(vault, "SA-9", text.replace("key: SA-1", "key: SA-9"));
  await commitAll(vault.root, "Edit the key");
  assert.deepEqual(await historyOf(vault, "SA-9"), ["modified SA-9 key=SA-9", "added SA-9"]);
  assert.equal((await historyOf(vault, "SA-1")).length, 2, "the original keeps its own");
});

test("an item created in the commit that removed a similar one starts there", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
  await vault.updateItem("SA-1", { priority: "high" });
  const text = await readItem(vault, "SA-1");
  await fs.rm(itemFile(vault, "SA-1"));
  await writeItem(
    vault,
    "SA-2",
    text.replace("key: SA-1", "key: SA-2").replace(/^id: .*$/m, "id: another-id"),
  );
  await commitAll(vault.root, "One out, one in");

  assert.deepEqual(await historyOf(vault, "SA-2"), ["added SA-2"]);
  assert.deepEqual((await historyOf(vault, "SA-1"))[0], "deleted SA-1");
});

test("an item with a key another one had before does not list that one's changes", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Old", description: CHECKLIST });
  await vault.updateItem("SA-1", { priority: "high" });
  await vault.renameProject("SA", "NEW");
  await vault.createProject({ key: "SA", name: "Again" });
  // Whichever number it is given: TV-118 may stop SA-1 from being issued again.
  const { id } = await vault.createItem({ project: "NEW", summary: "New", description: CHECKLIST });
  await writeItem(
    vault,
    "SA-1",
    (await readItem(vault, "NEW-1"))
      .replace("key: NEW-1", "key: SA-1")
      .replace("project: NEW", "project: SA")
      .replace(/^id: .*$/m, `id: ${id}-other`),
  );
  await commitAll(vault.root, "Another SA-1");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["added SA-1"]);

  // One commit that changes both: each lists its own file only.
  for (const key of ["SA-1", "NEW-1"]) {
    await writeItem(
      vault,
      key,
      (await readItem(vault, key)).replace("priority: high", "priority: low"),
    );
  }
  await commitAll(vault.root, "Both");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["modified SA-1 priority=low", "added SA-1"]);
  assert.deepEqual(await historyOf(vault, "NEW-1"), [
    "modified NEW-1 priority=low",
    "renamed SA-1 > NEW-1 key=NEW-1 project=NEW",
    "modified SA-1 priority=high",
    "added SA-1",
  ]);
});

test("an item is not paired with another one that leaves its old key in the same commit", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Ours" });
  await vault.renameProject("SA", "OPS");
  const ours = await readItem(vault, "OPS-1");

  // Another item now has SA-1. Then both files go in one commit, and what ours
  // becomes reads much more like the other one than like what it was.
  const other = ours
    .replace("key: OPS-1", "key: SA-1")
    .replace(/^id: .*$/m, "id: other-id")
    .concat(CHECKLIST, "\n");
  await writeItem(vault, "SA-1", other);
  await commitAll(vault.root, "Another SA-1");
  await fs.rm(itemFile(vault, "SA-1"));
  await fs.rm(itemFile(vault, "OPS-1"));
  await writeItem(vault, "NEW-1", ours.replace("key: OPS-1", "key: NEW-1").concat(CHECKLIST, "\n"));
  await commitAll(vault.root, "One moves, one goes");

  assert.deepEqual(await historyOf(vault, "NEW-1"), [
    "renamed OPS-1 > NEW-1 key=NEW-1 body",
    "renamed SA-1 > OPS-1 key=OPS-1 project=OPS",
    "added SA-1",
  ]);
});

// ------------------------------------------------------- older changes kept

for (const nested of [false, true]) {
  const where = nested ? "a folder in a larger repository" : "its own repository";

  test(`an item keeps its history through re-keys, trash and restore, in ${where}`, async () => {
    const vault = await gitVault({ nested });
    await vault.createProject({ key: "OPS", name: "Ops" });
    // Four near-identical items re-keyed together: similarity cannot tell them
    // apart, and the id can.
    for (let i = 0; i < 4; i++) {
      await vault.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
    }
    await vault.updateItem("SA-3", { priority: "high" });
    await vault.updateItem("SA-1", { priority: "low" });
    await vault.renameProject("SA", "NEW");
    await vault.updateItem("NEW-3", { description: `${CHECKLIST}\nAnd one more.` });
    await vault.moveItemsToProject("NEW-3", "OPS");
    const [{ trashedTo }] = await vault.deleteItem("OPS-1");
    await vault.restoreItem(path.posix.basename(trashedTo));
    await vault.updateItem("OPS-1", { summary: "Release it" });

    assert.deepEqual(await historyOf(vault, "OPS-1"), [
      "modified OPS-1 summary=Release it",
      "restored trash/OPS-1 > OPS-1",
      "trashed OPS-1 > trash/OPS-1",
      "renamed NEW-3 > OPS-1 key=OPS-1 project=OPS",
      "modified NEW-3 body",
      "renamed SA-3 > NEW-3 key=NEW-3 project=NEW",
      "modified SA-3 priority=high",
      "added SA-3",
    ]);
  });

  test(`an item in the trash reads trashed, and then its older changes, in ${where}`, async () => {
    const vault = await gitVault({ nested });
    await vault.createItem({ project: "SA", summary: "Going", description: CHECKLIST });
    await vault.createItem({ project: "SA", summary: "Going", description: CHECKLIST });
    await vault.updateItem("SA-1", { priority: "high" });
    const [{ trashedTo }] = await vault.deleteItem("SA-1");

    const expected = ["trashed SA-1 > trash/SA-1", "modified SA-1 priority=high", "added SA-1"];
    assert.deepEqual(await historyOf(vault, "SA-1"), expected);
    const first = await vault.history({ key: "SA-1" });
    assert.equal(first.entries[0]!.files[0]!.path, trashedTo);
    const one = await vault.history({ key: "SA-1", limit: 1 });
    assert.deepEqual(lines(one), expected.slice(0, 1));
    assert.equal(one.hasMore, true);

    // Its file purged from the trash later: that commit is not at this path.
    await fs.rm(path.join(vault.root, trashedTo));
    await commitAll(vault.root, "Empty the trash");
    assert.deepEqual(await historyOf(vault, "SA-1"), expected);
  });
}

test("a key an item no longer has says where the item went", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Moves on" });
  await vault.renameProject("SA", "NEW");
  await vault.updateItem("NEW-1", { priority: "high" });
  assert.deepEqual(await historyOf(vault, "SA-1"), [
    "renamed SA-1 > NEW-1 key=NEW-1 project=NEW",
    "added SA-1",
  ]);
});

test("a re-key that rewrites more than half the file keeps the older changes", async () => {
  const vault = await gitVault();
  const blockers: string[] = [];
  for (let i = 0; i < 12; i++) {
    blockers.push((await vault.createItem({ project: "SA", summary: "Before" })).key);
  }
  await vault.createItem({ project: "SA", summary: "After", dependsOn: blockers });
  await vault.updateItem("SA-13", { priority: "high" });
  await vault.renameProject("SA", "VERYLONG");
  // The premise: git's own rename detection does not see this one.
  const status = await git(vault.root, "show", "-M50%", "--name-status", "--format=", "HEAD");
  assert.match(status, /^A\titems\/VERYLONG-13\.md$/m);

  const history = await historyOf(vault, "VERYLONG-13");
  assert.match(history[0]!, /^renamed SA-13 > VERYLONG-13 key=VERYLONG-13 /);
  assert.deepEqual(history.slice(1), ["modified SA-13 priority=high", "added SA-13"]);
});

test("a file removed and put back by hand is one item, unless its id is another", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Here" });
  await vault.updateItem("SA-1", { priority: "high" });
  const text = await readItem(vault, "SA-1");
  await fs.rm(itemFile(vault, "SA-1"));
  await commitAll(vault.root, "Gone");
  await writeItem(vault, "SA-1", text);
  await commitAll(vault.root, "Back");
  const before = [
    "added SA-1",
    "deleted SA-1",
    "modified SA-1 priority=high",
    "added SA-1",
  ];
  assert.deepEqual(await historyOf(vault, "SA-1"), before);

  await fs.rm(itemFile(vault, "SA-1"));
  await commitAll(vault.root, "Gone again");
  await writeItem(vault, "SA-1", text.replace(/^id: .*$/m, "id: someone-else"));
  await commitAll(vault.root, "Someone else");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["added SA-1"]);
});

test("an id edited by hand is listed as a change, not read as another item", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Same file" });
  await writeItem(
    vault,
    "SA-1",
    (await readItem(vault, "SA-1")).replace(/^id: .*$/m, "id: edited"),
  );
  await commitAll(vault.root, "Edit the id");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["modified SA-1 id=edited", "added SA-1"]);
});

test("a change of file mode still names its item", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Executable" });
  await git(vault.root, "update-index", "--chmod=+x", "items/SA-1.md");
  await git(vault.root, "commit", "-qm", "Mode");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["modified SA-1", "added SA-1"]);
});

test("changes made on two branches are both listed after they are merged", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Shared", description: CHECKLIST });
  const main = (await git(vault.root, "branch", "--show-current")).trim();
  await git(vault.root, "switch", "-qc", "side");
  await vault.updateItem("SA-1", { description: CHECKLIST.replace("step 7", "step seven") });
  await git(vault.root, "switch", "-q", main);
  // Only the summary line, so that the merge has nothing to ask about.
  await writeItem(
    vault,
    "SA-1",
    (await readItem(vault, "SA-1")).replace("summary: Shared", "summary: Renamed"),
  );
  await commitAll(vault.root, "Main edit");
  await git(vault.root, "merge", "-q", "side", "-m", "Merge");

  const history = await historyOf(vault, "SA-1");
  assert.deepEqual([...history].sort(), [
    "added SA-1",
    "modified SA-1 body",
    "modified SA-1 summary=Renamed",
  ]);
  assert.equal(history.at(-1), "added SA-1");
});

test("an item in the repository's first commit starts there, whatever log.* says", async () => {
  const root = await repo();
  const vault = await Vault.init(root, { git: false });
  await vault.createProject({ key: "SA", name: "Sessions" });
  await vault.createItem({ project: "SA", summary: "From the start" });
  await commitAll(root, "Everything");
  await git(root, "config", "log.showRoot", "false");
  await git(root, "config", "log.follow", "true");
  assert.deepEqual(await historyOf(vault, "SA-1"), ["added SA-1"]);
});

test("a merged edit is listed when the clock that dated it was behind", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Shared", description: CHECKLIST });
  const main = (await git(vault.root, "branch", "--show-current")).trim();
  await git(vault.root, "switch", "-qc", "side");
  const text = await readItem(vault, "SA-1");
  await writeItem(vault, "SA-1", text.replace("step 7", "step seven"));
  await git(vault.root, "add", "-A");
  const saved = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try {
    await git(vault.root, "commit", "-qm", "Side edit, dated before the item");
  } finally {
    if (saved === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = saved;
  }
  await git(vault.root, "switch", "-q", main);
  await writeItem(vault, "SA-1", text.replace("summary: Shared", "summary: Renamed"));
  await commitAll(vault.root, "Main edit");
  await git(vault.root, "merge", "-q", "side", "-m", "Merge");

  const history = await historyOf(vault, "SA-1", [1, 2]);
  assert.deepEqual([...history].sort(), [
    "added SA-1",
    "modified SA-1 body",
    "modified SA-1 summary=Renamed",
  ]);
  assert.equal(history.at(-1), "added SA-1", "the creation is the oldest entry");
});

test("an item created on a branch, squash-merged and merged back keeps every change", async () => {
  const vault = await gitVault();
  const main = (await git(vault.root, "branch", "--show-current")).trim();
  await git(vault.root, "switch", "-qc", "feature");
  await vault.createItem({ project: "SA", summary: "Feature" });
  await vault.updateItem("SA-1", { priority: "high" });
  await vault.updateItem("SA-1", { priority: "low" });
  await git(vault.root, "switch", "-q", main);
  await git(vault.root, "merge", "-q", "--squash", "feature");
  await git(vault.root, "commit", "-qm", "Squash the feature");
  await git(vault.root, "switch", "-q", "feature");
  await git(vault.root, "merge", "-q", main, "-m", "Merge main back");

  const four = ["added SA-1", "added SA-1", "modified SA-1 priority=high", "modified SA-1 priority=low"];
  assert.deepEqual((await historyOf(vault, "SA-1", [1, 2])).sort(), four);
  await vault.updateItem("SA-1", { summary: "After" });
  const history = await historyOf(vault, "SA-1", [1, 2]);
  assert.equal(history[0], "modified SA-1 summary=After");
  assert.deepEqual(history.slice(1).sort(), four);
});

test("an item whose creation was cherry-picked keeps the changes of both branches", async () => {
  const vault = await gitVault();
  const main = (await git(vault.root, "branch", "--show-current")).trim();
  await git(vault.root, "switch", "-qc", "side");
  await vault.createItem({ project: "SA", summary: "Picked", description: CHECKLIST });
  const text = await readItem(vault, "SA-1");
  await writeItem(vault, "SA-1", text.replace("step 7", "step seven"));
  await commitAll(vault.root, "Side edit");
  await git(vault.root, "switch", "-q", main);
  // Not a fast-forward, so that the pick is a commit of its own.
  await fs.writeFile(path.join(vault.root, "NOTES.txt"), "Unrelated\n");
  await commitAll(vault.root, "Unrelated");
  await git(vault.root, "cherry-pick", "side~1");
  await writeItem(vault, "SA-1", text.replace("summary: Picked", "summary: Renamed"));
  await commitAll(vault.root, "Main edit");
  // The file was added on both sides, so git has no common version to merge from.
  await git(vault.root, "merge", "-q", "-X", "ours", "side", "-m", "Merge");

  assert.deepEqual((await historyOf(vault, "SA-1", [1, 2])).sort(), [
    "added SA-1",
    "added SA-1",
    "modified SA-1 body",
    "modified SA-1 summary=Renamed",
  ]);
});

for (const [kept, other] of [
  ["Trunk", "Side"],
  ["Side", "Trunk"],
] as const) {
  test(`two items made under one key on two branches: the ${kept} one, kept, lists its own`, async () => {
    const vault = await gitVault();
    const main = (await git(vault.root, "branch", "--show-current")).trim();
    await fs.writeFile(path.join(vault.root, "items", ".keep"), "");
    await commitAll(vault.root, "Before the branches");
    const template = `---\nid: ID\nkey: SA-1\nproject: SA\ntype: task\nsummary: NAME\nstatus: todo\npriority: medium\n---\n\n${CHECKLIST}\n`;
    for (const [branch, name] of [["side", "Side"], [main, "Trunk"]] as const) {
      await git(vault.root, "switch", "-q", ...(branch === main ? [main] : ["-c", branch]));
      const text = template.replace("ID", `id-${name}`).replace("NAME", name);
      await writeItem(vault, "SA-1", text);
      await commitAll(vault.root, `${name} creates`);
      await writeItem(vault, "SA-1", text.replace("priority: medium", "priority: high"));
      await commitAll(vault.root, `${name} edits`);
    }
    // Both added the file, so the merge stops for someone to choose one.
    await git(vault.root, "merge", "side").catch(() => undefined);
    await git(vault.root, "checkout", kept === "Trunk" ? "--ours" : "--theirs", "--", "items/SA-1.md");
    await commitAll(vault.root, "Merge");

    const subjects = async () =>
      (await vault.history({ key: "SA-1", limit: 100 })).entries.map((e) => e.subject);
    assert.deepEqual(await subjects(), [`${kept} edits`, `${kept} creates`]);
    assert.deepEqual(await historyOf(vault, "SA-1", [1, 2]), [
      "modified SA-1 priority=high",
      "added SA-1",
    ]);

    await writeItem(
      vault,
      "SA-1",
      (await readItem(vault, "SA-1")).replace("priority: high", "priority: low"),
    );
    await commitAll(vault.root, "After");
    assert.deepEqual(await subjects(), ["After", `${kept} edits`, `${kept} creates`]);
    await historyOf(vault, "SA-1", [1, 2]);

    // Gone from the vault, the key still means the item that was removed.
    await fs.rm(itemFile(vault, "SA-1"));
    await commitAll(vault.root, "Remove");
    assert.deepEqual(await subjects(), ["Remove", "After", `${kept} edits`, `${kept} creates`]);
    await historyOf(vault, "SA-1", [1]);
    assert.ok(!(await subjects()).some((subject) => subject.startsWith(other)));
  });
}

test("an id edited by hand on one branch still lists the changes of both", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Shared", description: CHECKLIST });
  const main = (await git(vault.root, "branch", "--show-current")).trim();
  const text = await readItem(vault, "SA-1");
  await git(vault.root, "switch", "-qc", "side");
  await writeItem(vault, "SA-1", text.replace("step 7", "step seven"));
  await commitAll(vault.root, "Side edit");
  await git(vault.root, "switch", "-q", main);
  await writeItem(vault, "SA-1", text.replace(/^id: .*$/m, "id: edited"));
  await commitAll(vault.root, "Edit the id");
  await git(vault.root, "merge", "-q", "side", "-m", "Merge");

  assert.deepEqual((await historyOf(vault, "SA-1", [1, 2])).sort(), [
    "added SA-1",
    "modified SA-1 body",
    "modified SA-1 id=edited",
  ]);
});

// An id edited by hand and a merge, in both parent orders: git lists the two
// branches the other way round, and the walk meets them in that order.
for (const into of ["trunk", "side"] as const) {
  const from = into === "trunk" ? "side" : "trunk";
  const editId = (text: string) => text.replace(/^id: .*$/m, "id: edited");
  const rename = (text: string, to: string) => text.replace(/^summary: .*$/m, `summary: ${to}`);

  /** Change SA-1 on the branch checked out, and commit it. */
  const edit = async (vault: Vault, message: string, change: (text: string) => string) => {
    await writeItem(vault, "SA-1", change(await readItem(vault, "SA-1")));
    await commitAll(vault.root, message);
  };
  /** Merge, with this as SA-1 whatever git makes of the two sides. */
  const mergeAs = async (vault: Vault, text: string) => {
    await git(vault.root, "switch", "-q", into);
    await git(vault.root, "merge", "-q", "--no-ff", "--no-commit", from).catch(() => undefined);
    await writeItem(vault, "SA-1", text);
    await commitAll(vault.root, "Merge");
  };
  const subjectsOf = async (vault: Vault) => {
    await historyOf(vault, "SA-1", [1, 2]);
    const { entries } = await vault.history({ key: "SA-1", limit: 100 });
    return entries.map((e) => e.subject).sort();
  };

  test(`an id edited in the merge of ${from} into ${into} keeps the item's history`, async () => {
    const vault = await gitVault();
    await git(vault.root, "branch", "-m", "trunk");
    await vault.createItem({ project: "SA", summary: "Shared", description: CHECKLIST });
    await git(vault.root, "branch", "side");
    await edit(vault, "Trunk edit", (text) => rename(text, "Renamed"));
    const text = await readItem(vault, "SA-1");
    await git(vault.root, "switch", "-q", "side");
    await edit(vault, "Side edit", (t) => t.replace("step 7", "step seven"));
    await mergeAs(vault, editId(text));

    const older = ["Add SA-1: Shared", "Side edit", "Trunk edit"];
    assert.deepEqual(await subjectsOf(vault), older);
    await edit(vault, "A later edit", (t) => rename(t, "Later"));
    assert.deepEqual(await subjectsOf(vault), ["A later edit", ...older]);
  });

  test(`an id edited on a side that a merge into ${into} did not keep lists that side`, async () => {
    const vault = await gitVault();
    await git(vault.root, "branch", "-m", "trunk");
    await vault.createItem({ project: "SA", summary: "Shared", description: CHECKLIST });
    await git(vault.root, "branch", "side");
    await edit(vault, "Trunk edit", (text) => rename(text, "Renamed"));
    const text = await readItem(vault, "SA-1");
    await git(vault.root, "switch", "-q", "side");
    await edit(vault, "Side id", editId);
    await edit(vault, "Side edit", (t) => rename(t, "On the side"));
    await mergeAs(vault, text);

    assert.deepEqual(await subjectsOf(vault), [
      "Add SA-1: Shared",
      "Side edit",
      "Side id",
      "Trunk edit",
    ]);
  });

  test(`an id edited after a cherry-picked creation, merged into ${into}, lists both`, async () => {
    const vault = await gitVault();
    await git(vault.root, "branch", "-m", "trunk");
    await git(vault.root, "switch", "-qc", "side");
    await vault.createItem({ project: "SA", summary: "Picked", description: CHECKLIST });
    await git(vault.root, "switch", "-q", "trunk");
    await fs.writeFile(path.join(vault.root, "NOTES.txt"), "Unrelated\n");
    await commitAll(vault.root, "Unrelated");
    await git(vault.root, "cherry-pick", "side");
    await edit(vault, "Trunk edit", (text) => rename(text, "Renamed"));
    await git(vault.root, "switch", "-q", "side");
    await edit(vault, "Side id", editId);
    await mergeAs(vault, rename(await readItem(vault, "SA-1"), "Renamed"));
    await edit(vault, "A later edit", (text) => rename(text, "Later"));

    assert.deepEqual(await subjectsOf(vault), [
      "A later edit",
      "Add SA-1: Picked",
      "Add SA-1: Picked",
      "Side id",
      "Trunk edit",
    ]);
  });
}

// ------------------------------------------------ large files and odd names

test("an item with a large attachment keeps its history in the trash and out of it", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Heavy" });
  const source = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-large-")), "large.bin");
  await fs.writeFile(source, Buffer.alloc(33 * 1024 * 1024));
  await vault.addAttachment("SA-1", source);
  const [{ trashedTo }] = await vault.deleteItem("SA-1");
  const trashed = ["trashed SA-1 > trash/SA-1", "modified SA-1 attachments=1", "added SA-1"];
  assert.deepEqual(await historyOf(vault, "SA-1"), trashed);

  await vault.restoreItem(path.posix.basename(trashedTo));
  assert.match((await historyOf(vault, "SA-1"))[0]!, /^restored trash\/SA-1 > SA-1/);
  assert.deepEqual((await historyOf(vault, "SA-1")).slice(1), trashed);
});

test("many large items re-keyed together each keep their history", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Large" });
  const text = await readItem(vault, "SA-1");
  // 36 MB together, more than one git run may print by any fixed limit here.
  const body = `${"x".repeat(99)}\n`.repeat(30_000);
  const as = (key: string, id: number) =>
    `${text.replace("key: SA-1", `key: ${key}`).replace(/^id: .*$/m, `id: item-${id}`)}${body}`;
  for (let i = 1; i <= 12; i++) await writeItem(vault, `SA-${i}`, as(`SA-${i}`, i));
  await commitAll(vault.root, "Large");
  for (let i = 1; i <= 12; i++) {
    await fs.rm(itemFile(vault, `SA-${i}`));
    await writeItem(vault, `NEW-${i}`, as(`NEW-${i}`, i));
  }
  await commitAll(vault.root, "Re-key");

  const history = lines(await vault.history({ key: "NEW-12" }));
  assert.deepEqual(history, ["renamed SA-12 > NEW-12 key=NEW-12", "added SA-12"]);
});

test("an item is followed out of a folder whose name git would quote", async () => {
  // Built from git objects, since Windows cannot hold such a folder. It can
  // read one, except for a backslash, which its git takes for a separator.
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Odd" });
  const odd = `a "b"\tc\nd é${process.platform === "win32" ? "" : "\\e"}`;
  const tree = async (...entries: Array<[mode: string, type: string, hash: string, name: string]>) => {
    const running = execFileAsync("git", ["mktree", "-z"], { cwd: vault.root });
    running.child.stdin!.end(entries.map(([m, t, h, n]) => `${m} ${t} ${h}\t${n}\0`).join(""));
    return (await running).stdout.trim();
  };
  const hash = async (text: string) => {
    const running = execFileAsync("git", ["hash-object", "-w", "--stdin"], { cwd: vault.root });
    running.child.stdin!.end(text);
    return (await running).stdout.trim();
  };
  const inOddFolder = async (text: string) => {
    const items = await tree(["100644", "blob", await hash(text), "SA-1.md"]);
    return tree(["040000", "tree", await tree(["040000", "tree", items, "items"]), odd]);
  };
  const text = await readItem(vault, "SA-1");
  const now = (await git(vault.root, "rev-parse", "HEAD^{tree}")).trim();
  const commit = async (treeHash: string, message: string, ...parents: string[]) =>
    (
      await git(vault.root, "commit-tree", treeHash, "-m", message, ...parents.flatMap((p) => ["-p", p]))
    ).trim();
  const one = await commit(await inOddFolder(text), "One");
  const edited = text.replace("priority: medium", "priority: high");
  const two = await commit(await inOddFolder(edited), "Two", one);
  await git(vault.root, "update-ref", "HEAD", await commit(now, "Moved", two));

  assert.deepEqual(await historyOf(vault, "SA-1"), [
    `renamed ${odd}/items/SA-1 > SA-1 priority=medium`,
    "modified SA-1 priority=high",
    "added SA-1",
  ]);
});

test("paths git quotes are read as they are, in lists and in patches", () => {
  const [a, b, hash] = ["1".repeat(40), "2".repeat(40), "c".repeat(40)];
  const names = ['we"ird.md', "tab\there.md", "new\nline.md", "back\\slash.md", "d".repeat(40)];
  assert.deepEqual(
    parseRawLog(
      `\0${hash}\0\n${names.map((n) => `:100644 100644 ${a} ${b} M\0items/${n}\0`).join("")}`,
    ),
    names.map((n) => ({ hash, status: "M", before: a, after: b, path: `items/${n}` })),
  );

  const patch = (from: string, to: string) =>
    `\0${hash}\0Test\x002026-08-04T09:50:00+01:00\0Subject\n${[
      `diff --git ${from.replace("^", "a/")} ${to.replace("^", "b/")}`,
      "old mode 100644",
      "new mode 100755",
      ...(from === to ? [] : [`rename from ${from.replace("^", "")}`, `rename to ${to.replace("^", "")}`]),
      "",
    ].join("\n")}`;
  const read = (from: string, to: string) => {
    const { path: p, fromPath } = parseGitLog(patch(from, to))[0]!.files[0]!;
    return [fromPath, p];
  };
  assert.deepEqual(read('"^items/we\\"ird.md"', "^items/A-1.md"), ['items/we"ird.md', "items/A-1.md"]);
  assert.deepEqual(read('"^items/a\\tb\\nc.md"', '"^items/d\\\\101.md"'), [
    "items/a\tb\nc.md",
    "items/d\\101.md",
  ]);
  assert.deepEqual(read('"^items/\\303\\251\\001.md"', '"^items/\\303\\251\\001.md"'), [
    undefined,
    "items/é\x01.md",
  ]);
});

// ------------------------------------------- a vault inside a larger repository

for (const [name, before, after] of [
  ["renamed inside its repository", "notes/vault", "kept/my tasks [x]"],
  ["moved from the top of its repository into a folder", "", "vault"],
  ["moved from a folder to the top of its repository", "vault", ""],
] as const) {
  test(`a vault ${name} keeps its items' history`, async () => {
    const top = await repo();
    await fs.writeFile(path.join(top, "NOTES.txt"), "Unrelated\n");
    await commitAll(top, "Unrelated notes");
    const old = await Vault.init(path.join(top, before), { git: true });
    await old.createProject({ key: "SA", name: "Sessions" });
    // Near-identical, so that only the id says which file became which.
    await old.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
    await old.createItem({ project: "SA", summary: "Release", description: CHECKLIST });
    await old.updateItem("SA-2", { priority: "high" });
    await old.renameProject("SA", "NEW");

    await fs.mkdir(path.join(top, after), { recursive: true });
    for (const entry of await fs.readdir(old.root)) {
      if ([".git", "NOTES.txt", after.split("/")[0]].includes(entry)) continue;
      await fs.rename(path.join(old.root, entry), path.join(top, after, entry));
    }
    await commitAll(top, "Move the vault");
    const vault = await Vault.open(path.join(top, after), { git: true });
    await vault.updateItem("NEW-2", { priority: "low" });

    const from = { "notes/vault": "../../notes/vault/items", "": "../items", vault: "vault/items" }[
      before
    ];
    assert.deepEqual(await historyOf(vault, "NEW-2"), [
      "modified NEW-2 priority=low",
      `renamed ${from}/NEW-2 > NEW-2`,
      "renamed SA-2 > NEW-2 key=NEW-2 project=NEW",
      "modified SA-2 priority=high",
      "added SA-2",
    ]);
  });
}

/** The same writes in any vault, so what its history says can be compared. */
async function everyKindOfChange(vault: Vault): Promise<void> {
  await vault.createItem({ project: "SA", summary: "Compared", description: CHECKLIST });
  await vault.updateItem("SA-1", { priority: "high", labels: ["one", "two"] });
  await vault.updateItem("SA-1", { description: `${CHECKLIST}\nAnd one more.` });
  await vault.updateProject("SA", { name: "Sessions AI" });
  const [{ trashedTo }] = await vault.deleteItem("SA-1");
  await vault.restoreItem(path.posix.basename(trashedTo));
  await vault.renameProject("SA", "NEW");
  const note = await vault.addScratch("A thought\n");
  await vault.removeScratch(note.id);
}

/** A page without what differs between two vaults: hashes, times and note ids. */
function comparable(page: HistoryPage): HistoryPage {
  const entries = page.entries.map(({ subject, files }) => ({ subject, files }));
  return JSON.parse(
    JSON.stringify({ entries, hasMore: page.hasMore })
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<note>")
      .replace(/\d{4}-\d{2}-\d{2}T[\d-]+Z/g, "<stamp>"),
  );
}

test("a nested vault's history says the same as a top-level one's, in every view", async () => {
  const top = await gitVault();
  const nested = await gitVault({ nested: true });
  await everyKindOfChange(top);
  await everyKindOfChange(nested);

  for (const query of [{}, { project: "SA" }, { project: "NEW" }, { key: "NEW-1" }]) {
    const expected = comparable(await top.history(query));
    assert.ok(expected.entries.length > 0);
    assert.deepEqual(comparable(await nested.history(query)), expected, JSON.stringify(query));
  }
  const files = (await nested.history()).entries.flatMap((e) => e.files);
  assert.ok(files.some((f) => f.fields.some((c) => c.field === "priority")));
  assert.ok(files.some((f) => f.bodyChanged && f.body));
  assert.ok(files.some((f) => f.subject === "project" && f.fields.length > 0));
  assert.ok(files.some((f) => f.kind === "restored"));
  assert.equal(files.filter((f) => f.subject === "other").length, 0);
});

test("the user's diff settings do not hide what changed, and are left as they are", async () => {
  const vault = await gitVault({ nested: true });
  await vault.createItem({ project: "SA", summary: "Configured" });
  await vault.updateItem("SA-1", { priority: "high" });
  const queries = [{}, { project: "SA" }, { key: "SA-1" }];
  const plain = await Promise.all(queries.map((query) => vault.history(query)));
  assert.deepEqual(lines(plain[0]!)[0], "modified SA-1 priority=high");

  for (const settings of [
    { "diff.srcPrefix": "old/", "diff.dstPrefix": "new/" },
    { "diff.noprefix": "true" },
    { "diff.mnemonicPrefix": "true" },
    { "diff.relative": "false" },
    { "diff.relative": "true" },
  ]) {
    for (const [name, value] of Object.entries(settings)) await git(vault.root, "config", name, value);
    const config = await git(vault.root, "config", "--local", "--list");
    for (const [i, query] of queries.entries()) {
      assert.deepEqual(await vault.history(query), plain[i], JSON.stringify([settings, query]));
    }
    assert.equal(await git(vault.root, "config", "--local", "--list"), config);
    for (const name of Object.keys(settings)) await git(vault.root, "config", "--unset", name);
  }
});

// -------------------------------------------------------- failures and cost

test("a git run that fails partway fails the read, and does not give a shorter list", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Whole", description: CHECKLIST });
  await vault.renameProject("SA", "NEW");
  await vault.updateItem("NEW-1", { priority: "high" });
  const whole = await vault.history({ key: "NEW-1" });
  assert.equal(whole.entries.length, 3);

  // Only the file as it was before the rename is lost, so the first git runs
  // still succeed. Read as "no match", it would make the rename a creation, and
  // nothing after it would need the lost file.
  const blob = (await git(vault.root, "rev-parse", "HEAD~2:items/SA-1.md")).trim();
  const object = path.join(vault.root, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  await fs.chmod(object, 0o666);
  await fs.rm(object);
  await assert.rejects(vault.history({ key: "NEW-1", limit: 2 }), (err: unknown) => {
    assert.ok(err instanceof VaultError);
    assert.equal(err.message, `This vault's history could not be read: git has no blob ${blob}`);
    return true;
  });
});

test("the git runs behind a page grow with its re-keys, not with the vault", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "Well travelled" });
  assert.equal(await gitRuns(() => vault.history({ key: "SA-1" })), 4);
  assert.equal(await gitRuns(() => vault.history({ project: "SA" })), 1);
  assert.equal(await gitRuns(() => vault.history()), 1);

  const keys = ["SA", "AB", "CD", "EF", "GH", "IJ"];
  for (const [i, to] of keys.slice(1).entries()) await vault.renameProject(keys[i]!, to);
  assert.equal((await vault.history({ key: "IJ-1" })).entries.length, 6);
  // One for the file as it is now, three for each re-key, two for the start of
  // the item, one for the patches.
  assert.equal(await gitRuns(() => vault.history({ key: "IJ-1" })), 1 + 5 * 3 + 2 + 1);
  assert.equal(
    await gitRuns(() => vault.history({ key: "IJ-1", limit: 1 })),
    1 + 3 + 1 + 1,
    "the file, one re-key, one look for an older change, and the patch",
  );
});

test("an item is found among more files than one git run reads", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "One of many" });
  const text = await readItem(vault, "SA-1");
  const as = (key: string, id: number) =>
    text.replace("key: SA-1", `key: ${key}`).replace(/^id: .*$/m, `id: item-${id}`);
  for (let i = 1; i <= 250; i++) await writeItem(vault, `SA-${i}`, as(`SA-${i}`, i));
  await commitAll(vault.root, "Many");
  // Renumbered in reverse, so the number in the key points at the wrong file.
  for (let i = 1; i <= 250; i++) await fs.rm(itemFile(vault, `SA-${i}`));
  for (let i = 1; i <= 250; i++) await writeItem(vault, `NEW-${251 - i}`, as(`NEW-${251 - i}`, i));
  await commitAll(vault.root, "Renumber");

  assert.deepEqual(lines(await vault.history({ key: "NEW-1" })), [
    "renamed SA-250 > NEW-1 key=NEW-1",
    "added SA-250",
  ]);
});

// ------------------------------------------------- what a change holds (TV-97)

const numbered = (word: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${word} ${i + 1}`).join("\n");

test("a rewrite too large to diff line by line comes with both texts", async () => {
  const vault = await gitVault();
  const [before, after] = [numbered("old", 300), numbered("new", 300)];
  await vault.createItem({ project: "SA", summary: "one", description: `Intro\n${before}\nEnd` });
  await vault.updateItem("SA-1", { description: `Intro\n${after}\nEnd` });

  const [edit] = (await vault.history({ key: "SA-1" })).entries;
  assert.deepEqual(edit!.files[0]!.body, {
    added: 300,
    removed: 300,
    lines: [],
    truncated: true,
    before,
    after,
  });
});

test("a change to a file far longer than 1,000 lines says what changed", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one", description: "Keep\nOld line" });
  for (let i = 1; i <= 3; i++) await vault.addComment("SA-1", numbered(`comment ${i}, line`, 1200), "me");
  await vault.updateItem("SA-1", { description: "Keep\nNew line" });
  await vault.updateItem("SA-1", { priority: "high" });

  for (const query of [{ key: "SA-1" }, { project: "SA" }, {}]) {
    const [priority, description, comment] = (await vault.history(query)).entries.map((e) => e.files[0]!);
    assert.deepEqual(priority!.fields, [{ field: "priority", before: "medium", after: "high" }]);
    assert.equal(priority!.bodyChanged, false);
    assert.equal(priority!.unparsed, undefined);
    assert.deepEqual(description!.fields, []);
    assert.deepEqual(description!.body, {
      added: 1,
      removed: 1,
      lines: [
        { op: "remove", text: "Old line" },
        { op: "add", text: "New line" },
      ],
    });
    assert.deepEqual(comment!.fields[0]!.items, [
      { op: "added", after: numbered("comment 3, line", 1200) },
    ]);
  }
});

test("the first link and the last one are named when they come and go", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "SA", summary: "one" });
  await vault.addLink("SA-1", { type: "url", target: "https://a.example", label: "A" });
  await vault.removeLink("SA-1", "https://a.example");

  const [removed, added] = (await vault.history({ key: "SA-1" })).entries.map((e) => e.files[0]!.fields);
  const link = "A — https://a.example";
  assert.deepEqual(added, [
    { field: "links", before: undefined, after: "1", items: [{ op: "added", after: link }] },
  ]);
  assert.deepEqual(removed, [
    { field: "links", before: "1", after: undefined, items: [{ op: "removed", before: link }] },
  ]);
});
