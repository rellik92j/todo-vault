/**
 * An auto-commit holds the files its write touched and nothing else (TV-95).
 *
 * The other half of that is what no longer gets swept up: a write that forgets
 * to record a path leaves it uncommitted for good. "every write leaves a clean
 * vault clean" is the guard against it, so a new write method belongs in it.
 */
import { strict as assert } from "node:assert";
import { ChildProcess, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { promisify } from "node:util";

import { CATCH_UP_SUBJECT, GIT_LOCK_WAIT_MS } from "../src/auto-commit.js";
import { UNFINISHED_SUBJECT, Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (dir: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd: dir })).stdout;

async function repo(prefix = "vault-touched-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "core.autocrlf", "false");
  return dir;
}

/** A vault in a repository of its own, with projects ACME and OPS and everything committed. */
async function gitVault(): Promise<Vault> {
  const vault = await Vault.init(await repo(), { git: true });
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  assert.deepEqual(await uncommitted(vault.root), []);
  return vault;
}

/** What `git status` lists, as "XY path". */
async function uncommitted(dir: string): Promise<string[]> {
  const out = await git(dir, "-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all", "--no-renames");
  return out.split("\n").filter(Boolean).sort();
}

/** The files the newest commit changed, a move as both of its ends. */
async function committed(dir: string): Promise<string[]> {
  const out = await git(dir, "-c", "core.quotepath=false", "show", "--name-only", "--no-renames", "--format=", "HEAD");
  return out.split("\n").filter(Boolean).sort();
}

const subjects = async (dir: string): Promise<string[]> => (await git(dir, "log", "--format=%s")).trim().split("\n");

const inVault = (vault: Vault, ...parts: string[]) => path.join(vault.root, ...parts);

async function outsideFile(name: string, text = "bytes"): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-touched-src-")), name);
  await fs.writeFile(file, text);
  return file;
}

test("a hand edit stays uncommitted after an item write", async () => {
  const vault = await gitVault();
  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Rules\n");
  await git(vault.root, "add", "PROTOCOL.md");
  await git(vault.root, "commit", "-qm", "Rules");
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Two" });

  await fs.appendFile(inVault(vault, "PROTOCOL.md"), "A new rule\n");
  await fs.appendFile(vault.itemPath("ACME-2"), "\nBy hand\n");
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");
  const byHand = [" M PROTOCOL.md", " M items/ACME-2.md", "?? notes.txt"];

  await vault.updateItem("ACME-1", { priority: "high" });
  assert.deepEqual(await committed(vault.root), ["items/ACME-1.md"]);
  assert.deepEqual(await uncommitted(vault.root), byHand);

  await vault.createItem({ project: "ACME", summary: "Three" });
  assert.deepEqual(await committed(vault.root), [".counters.json", "items/ACME-3.md"]);
  assert.deepEqual(await uncommitted(vault.root), byHand);
  assert.equal((await vault.gitStatus()).healthy, true);
});

test("every write leaves a clean vault clean, in one commit", async () => {
  const vault = await gitVault();
  const item = (summary: string, more: object = {}) => vault.createItem({ project: "ACME", summary, ...more });
  let commits = (await subjects(vault.root)).length;
  const step = async <T>(what: string, write: () => Promise<T>): Promise<T> => {
    const result = await write();
    assert.deepEqual(await uncommitted(vault.root), [], what);
    const now = (await subjects(vault.root)).length;
    assert.equal(now, commits + 1, `${what}: one commit`);
    commits = now;
    return result;
  };

  await step("create", () => item("One"));
  await step("create a child", () => item("Two", { type: "epic" }));
  await step("create a third", () => item("Three", { parent: "ACME-2" }));
  await step("update", () => vault.updateItem("ACME-1", { status: "in_progress" }));
  await step("bulk update", () => vault.updateItems(["ACME-1", "ACME-3"], { priority: "low" }));
  await step("add dependencies", () => vault.addDependencies([{ key: "ACME-1", add: ["ACME-3"] }], "Depend"));
  await step("claim", () => vault.claim("ACME-3", "worker"));
  await step("comment on two", () => vault.addComments(["ACME-1", "ACME-3"], "Said"));
  await step("link", () => vault.addLink("ACME-1", { type: "url", target: "https://example.com" }));
  await step("relabel", () => vault.relabelLink("ACME-1", { type: "url", target: "https://example.com", newLabel: "Site" }));
  await step("unlink", () => vault.removeLink("ACME-1", "https://example.com", "url"));
  await step("add links", () => vault.addLinks("ACME-1", [{ type: "note", target: "a" }, { type: "note", target: "b" }]));
  await step("transition", () => vault.transition("ACME-1", "in_review"));
  await step("create a recurring item", () => item("Daily", { cadence: "daily" }));
  await step("tick", () => vault.tickItem("ACME-4"));
  await step("untick", () => vault.untickItem("ACME-4"));
  await step("mark pushed", () => vault.markPushed("ACME-1", "JIRA-1"));
  await step("reorder", () => vault.moveItem("ACME-1", { after: "ACME-3" }));

  const file = await outsideFile("[x] résumé ü.txt");
  await step("attach", () => vault.addAttachment("ACME-3", file));
  await fs.writeFile(file, "newer bytes");
  await step("attach again", () => vault.addAttachment("ACME-3", file));

  await step("cascade delete", () => vault.deleteItem("ACME-2", { cascade: true }));
  const trashed = await vault.listTrash();
  const trashedAs = (key: string) => trashed.find((e) => e.key === key)!.file;
  await step("restore", () => vault.restoreItem(trashedAs("ACME-2")));
  await step("restore with an attachment", () => vault.restoreItem(trashedAs("ACME-3")));

  await step("move to another project", () => vault.moveItemsToProject("ACME-2", "OPS"));
  await step("rename a project", () => vault.renameProject("OPS", "NEW"));

  const note = await step("scratch add", () => vault.addScratch("A note"));
  await step("scratch edit", () => vault.updateScratch(note.id, "Another"));
  const removed = await step("scratch trash", () => vault.removeScratch(note.id));
  await step("scratch restore", () => vault.restoreScratch(removed.file));
  await step("promote", () => vault.promoteScratch(note.id, { project: "ACME", summary: "Promoted" }));

  const third = await step("create a project", () => vault.createProject({ key: "THIRD", name: "Third" }));
  await step("update a project", () => vault.updateProject(third.key, { name: "Third one" }));
  await step("hide a project", () => vault.hideProject("THIRD"));
  await step("unhide a project", () => vault.unhideProject("THIRD"));
  await step("delete a project", () => vault.deleteProject("NEW", { cascade: true }));
  const [project] = await vault.listTrashedProjects();
  await step("restore a project", () => vault.restoreProject(project.file));

  // This one is two commits when it has to give every project a rank first.
  await vault.moveProject("THIRD", { before: "ACME" });
  assert.deepEqual(await uncommitted(vault.root), [], "reorder projects");
});

test("a move that has to rank other items commits those too", async () => {
  const vault = await gitVault();
  for (const summary of ["One", "Two", "Three"]) await vault.createItem({ project: "ACME", summary });
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");

  await vault.moveItem("ACME-1", { after: "ACME-2" });
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);
  assert.ok((await committed(vault.root)).length > 1);
});

test("a re-key beside a hand edit commits its own files only", async () => {
  const vault = await gitVault();
  const attachment = await outsideFile("a.txt");
  await vault.createItem({ project: "ACME", summary: "Moves" });
  await vault.addAttachment("ACME-1", attachment);
  await vault.createItem({ project: "ACME", summary: "Refers", dependsOn: ["ACME-1"] });
  await vault.createItem({ project: "ACME", summary: "Not involved" });
  await fs.appendFile(vault.itemPath("ACME-3"), "\nBy hand\n");

  await vault.moveItemsToProject("ACME-1", "OPS");
  assert.deepEqual(await committed(vault.root), [
    ".counters.json",
    "attachments/ACME-1/a.txt",
    "attachments/OPS-1/a.txt",
    "items/ACME-1.md",
    "items/ACME-2.md",
    "items/OPS-1.md",
  ]);
  assert.deepEqual(await uncommitted(vault.root), [" M items/ACME-3.md"]);
});

test("a rename commits both of the counters it writes, and the one it drops", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "OPS", summary: "Counted" });
  await vault.renameProject("OPS", "NEW");
  assert.deepEqual(await committed(vault.root), [
    ".counters.json",
    "items/NEW-1.md",
    "items/OPS-1.md",
    "projects/NEW.md",
    "projects/OPS.md",
  ]);

  // A mark no number can follow, on a project with no items, is dropped.
  await fs.writeFile(inVault(vault, ".counters.json"), `{\n  "ACME": ${Number.MAX_SAFE_INTEGER + 1}\n}\n`);
  await git(vault.root, "commit", "-qam", "By hand");
  await vault.renameProject("ACME", "ZED");
  assert.deepEqual(await committed(vault.root), [".counters.json", "projects/ACME.md", "projects/ZED.md"]);
  assert.deepEqual(await uncommitted(vault.root), []);
});

test("what the user has staged is not committed and stays staged", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Two" });
  await fs.writeFile(inVault(vault, "staged.txt"), "Mine\n");
  await fs.appendFile(vault.itemPath("ACME-2"), "\nBy hand\n");
  await git(vault.root, "add", "staged.txt", "items/ACME-2.md");

  await vault.addComment("ACME-1", "Said");
  assert.deepEqual(await committed(vault.root), ["items/ACME-1.md"]);
  assert.deepEqual(await uncommitted(vault.root), ["A  staged.txt", "M  items/ACME-2.md"]);

  // The same file is committed as the write left it, which is what is on disk.
  await vault.updateItem("ACME-2", { priority: "high" });
  assert.deepEqual(await committed(vault.root), ["items/ACME-2.md"]);
  assert.match(await git(vault.root, "show", "HEAD:items/ACME-2.md"), /priority: high[\s\S]*By hand/);
  assert.deepEqual(await uncommitted(vault.root), ["A  staged.txt"]);
});

test("a new file staged by a commit that failed, and deleted since, does not stop the next one", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await git(vault.root, "add", "--intent-to-add", "."); // nothing to add; the index is as committed
  await fs.writeFile(vault.itemPath("ACME-2"), await fs.readFile(vault.itemPath("ACME-1"), "utf8").then((t) => t.replace("ACME-1", "ACME-2")));
  await git(vault.root, "add", "items/ACME-2.md");
  await vault.load();

  await vault.deleteItem("ACME-2");
  assert.deepEqual(await uncommitted(vault.root), []);
  assert.equal((await vault.gitStatus()).lastError, undefined);
});

test("a write that changes nothing beside a hand edit is not an error", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await fs.writeFile(inVault(vault, "jira-map.yaml"), "a: 1\n");
  await vault.commitChange("Update Jira mapping", ["jira-map.yaml"]);
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");
  const before = await subjects(vault.root);

  await vault.commitChange("Update Jira mapping", ["jira-map.yaml"]);
  assert.deepEqual(await subjects(vault.root), before, "no commit");
  const status = await vault.gitStatus();
  assert.equal(status.lastError, undefined);
  assert.equal(status.healthy, true);
});

test("the first commit in a repository takes the whole vault folder", async () => {
  const dir = await repo();
  const before = await Vault.init(dir);
  await before.createProject({ key: "ACME", name: "Acme" });
  await before.createItem({ project: "ACME", summary: "Written before history existed" });

  const vault = await Vault.open(dir, { git: true });
  await vault.updateItem("ACME-1", { priority: "high" });
  assert.deepEqual(await committed(dir), [".counters.json", "items/ACME-1.md", "projects/ACME.md"]);
  assert.deepEqual(await uncommitted(dir), []);
});

test("the first project in a repository with commits brings the vault's counters with it", async () => {
  const dir = await repo();
  await git(dir, "commit", "-q", "--allow-empty", "-m", "Before the vault");
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme" });
  assert.deepEqual(await uncommitted(dir), []);
});

// ------------------------------------------------- a vault inside another repo

/** A repository with a modified, a staged and an untracked file of its own, and a vault folder in it. */
async function outerRepo({ commits = true, ignore = "" } = {}): Promise<{ outer: string; vault: Vault; theirs: string[] }> {
  const outer = await repo("vault-touched-outer-");
  await fs.writeFile(path.join(outer, ".gitignore"), ignore);
  await fs.writeFile(path.join(outer, "app.js"), "1\n");
  if (commits) {
    await git(outer, "add", "-A");
    await git(outer, "commit", "-qm", "App");
    await fs.writeFile(path.join(outer, "app.js"), "2\n");
  }
  await fs.writeFile(path.join(outer, "staged.js"), "s\n");
  await git(outer, "add", "staged.js");
  await fs.writeFile(path.join(outer, ".env"), "SECRET=1\n");
  const theirs = await uncommitted(outer);
  return { outer, theirs, vault: await Vault.init(path.join(outer, "my vault"), { git: true }) };
}

test("a vault inside another repo commits only its own files there", async () => {
  const { outer, vault, theirs } = await outerRepo();
  await vault.createProject({ key: "ACME", name: "Acme" });
  assert.deepEqual(await committed(outer), ["my vault/.counters.json", "my vault/projects/ACME.md"]);
  await vault.createItem({ project: "ACME", summary: "One" });
  assert.deepEqual(await committed(outer), ["my vault/.counters.json", "my vault/items/ACME-1.md"]);
  assert.deepEqual(await uncommitted(outer), theirs);
});

test("a vault that an outer repo ignores commits nothing there", async () => {
  const { outer, vault, theirs } = await outerRepo({ ignore: "my vault/\n" });
  await vault.createProject({ key: "ACME", name: "Acme" });
  assert.deepEqual(await subjects(outer), ["App"]);
  assert.deepEqual(await uncommitted(outer), theirs);
  assert.equal((await vault.gitStatus()).ignored, true);
});

test("the first commit in an outer repo takes the vault folder and nothing else", async () => {
  const { outer, vault, theirs } = await outerRepo({ commits: false });
  await vault.createProject({ key: "ACME", name: "Acme" });
  assert.deepEqual(await committed(outer), ["my vault/.counters.json", "my vault/projects/ACME.md"]);
  assert.deepEqual(await uncommitted(outer), theirs);
});

test("turning history on takes everything in the vault's folder and nothing outside it", async () => {
  for (const commits of [true, false]) {
    const { outer, vault, theirs } = await outerRepo({ commits });
    await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");
    assert.equal((await vault.turnOnHistory()).outcome, "done");
    assert.deepEqual(await committed(outer), [
      "my vault/.counters.json",
      "my vault/.gitattributes",
      "my vault/notes.txt",
    ]);
    assert.deepEqual(await uncommitted(outer), theirs);

    // Again, with nothing to commit: still a commit, and still not theirs.
    const count = (await subjects(outer)).length;
    assert.equal((await vault.turnOnHistory()).outcome, "done");
    assert.equal((await subjects(outer)).length, count + 1);
    assert.deepEqual(await uncommitted(outer), theirs);
  }
});

test("turning history on where every file in the vault is ignored still proves a commit lands", async () => {
  const { outer, vault, theirs } = await outerRepo({ ignore: "my vault/*\n" });
  assert.equal((await vault.turnOnHistory()).outcome, "done");
  assert.deepEqual(await committed(outer), []);
  assert.deepEqual(await uncommitted(outer), theirs);
});

// --------------------------------------------------------- commits that fail

const indexLock = (vault: Vault) => inVault(vault, ".git", "index.lock");

test("a commit waits for another git process to finish with the index", async () => {
  const vault = await gitVault();
  await fs.writeFile(indexLock(vault), "");
  setTimeout(() => void fs.rm(indexLock(vault)), 1_000);
  await vault.createItem({ project: "ACME", summary: "One" });
  assert.deepEqual(await uncommitted(vault.root), []);
  assert.equal((await vault.gitStatus()).lastError, undefined);
});

test("a git lock that never clears holds up one write, not each one", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await fs.writeFile(indexLock(vault), "");
  const timed = async (write: () => Promise<unknown>) => {
    const start = performance.now();
    await write();
    return performance.now() - start;
  };

  const first = await timed(() => vault.updateItem("ACME-1", { priority: "high" }));
  assert.ok(first >= GIT_LOCK_WAIT_MS - 500, `the first waited: ${first} ms`);
  const reason = (await vault.gitStatus()).lastError;
  assert.match(reason ?? "", /index\.lock/);

  // Counted rather than timed, since a busy machine can take seconds over one
  // try: a second wait would have to sleep, and there is no sleep in one try.
  const sleeps = mock.method(globalThis, "setTimeout");
  try {
    await vault.createItem({ project: "ACME", summary: "Two" });
  } finally {
    sleeps.mock.restore();
  }
  assert.equal(sleeps.mock.callCount(), 0, "the second did not wait");
  assert.equal(vault.getItem("ACME-2").summary, "Two");
  assert.match((await vault.gitStatus()).lastError ?? "", /index\.lock/);

  // Once it clears, the next write commits its own files and then the rest.
  await fs.rm(indexLock(vault));
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");
  await vault.addScratch("A note");
  assert.deepEqual((await subjects(vault.root)).slice(0, 2), [CATCH_UP_SUBJECT, "Add scratch note"]);
  assert.deepEqual(await committed(vault.root), [".counters.json", "items/ACME-1.md", "items/ACME-2.md"]);
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);
  assert.equal((await vault.gitStatus()).healthy, true);

  // And the wait is back.
  await fs.writeFile(indexLock(vault), "");
  setTimeout(() => void fs.rm(indexLock(vault)), 500);
  await vault.addScratch("Another note");
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);
});

test("many creates at once are all committed, each on its own", async () => {
  const vault = await gitVault();
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");
  const before = (await subjects(vault.root)).length;
  const items = await Promise.all(
    Array.from({ length: 6 }, (_, i) => vault.createItem({ project: "ACME", summary: `At once ${i}` })),
  );
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);
  const made = (await subjects(vault.root)).slice(0, -before);
  assert.deepEqual(made.sort(), items.map((i) => `Add ${i.key}: ${i.summary}`).sort());
});

test("a write during an unfinished merge leaves the merge alone, and is committed after it", async () => {
  const vault = await gitVault();
  const dir = vault.root;
  await vault.createItem({ project: "ACME", summary: "One" });
  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Base\n");
  await git(dir, "add", "PROTOCOL.md");
  await git(dir, "commit", "-qm", "Base");
  const main = (await git(dir, "branch", "--show-current")).trim();
  await git(dir, "switch", "-qc", "other");
  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Theirs\n");
  await git(dir, "commit", "-qam", "Theirs");
  await git(dir, "switch", "-q", main);
  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Ours\n");
  await git(dir, "commit", "-qam", "Ours");
  await assert.rejects(git(dir, "merge", "other"));
  const merging = await uncommitted(dir);
  assert.deepEqual(merging, ["UU PROTOCOL.md"]);
  const tip = await git(dir, "rev-parse", "HEAD");

  await vault.createItem({ project: "ACME", summary: "Two" });
  assert.equal(await git(dir, "rev-parse", "HEAD"), tip, "no commit");
  assert.deepEqual(await uncommitted(dir), [" M .counters.json", "?? items/ACME-2.md", ...merging].sort(), "nothing staged");
  assert.match((await vault.gitStatus()).lastError ?? "", /merge/);

  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Both\n");
  await git(dir, "add", "PROTOCOL.md");
  await git(dir, "commit", "-qm", "Merge");
  await vault.addComment("ACME-1", "Said");
  assert.deepEqual((await subjects(dir)).slice(0, 2), [CATCH_UP_SUBJECT, "Comment on ACME-1"]);
  assert.deepEqual(await uncommitted(dir), []);
});

test("no git is left running after a write whose commit failed", async () => {
  // On Windows a process still in the folder keeps it from being removed.
  for (let i = 0; i < 5; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-touched-norepo-"));
    const vault = await Vault.init(dir, { git: true });
    await vault.createProject({ key: "ACME", name: "Acme" });
    await fs.rm(dir, { recursive: true });
    assert.match((await vault.gitStatus()).lastError ?? "", /not a git repository/);
  }
});

test("a write during an unfinished revert is not committed, so the revert can go on", async () => {
  const vault = await gitVault();
  const dir = vault.root;
  await vault.createItem({ project: "ACME", summary: "One" });
  for (const text of ["First\n", "Second\n", "Third\n"]) {
    await fs.writeFile(inVault(vault, "PROTOCOL.md"), text);
    await git(dir, "add", "PROTOCOL.md");
    await git(dir, "commit", "-qm", text.trim());
  }
  await assert.rejects(git(dir, "revert", "--no-edit", "HEAD~1"));

  await vault.addComment("ACME-1", "Said");
  assert.equal((await subjects(dir))[0], "Third");
  assert.deepEqual(await uncommitted(dir), [" M items/ACME-1.md", "UU PROTOCOL.md"]);
  assert.match((await vault.gitStatus()).lastError ?? "", /revert/);

  await fs.writeFile(inVault(vault, "PROTOCOL.md"), "Reverted\n");
  await git(dir, "add", "PROTOCOL.md");
  await git(dir, "-c", "core.editor=true", "revert", "--continue");
  await vault.addScratch("A note");
  assert.deepEqual((await subjects(dir)).slice(0, 3), [CATCH_UP_SUBJECT, "Add scratch note", 'Revert "Second"']);
  assert.deepEqual(await uncommitted(dir), []);
});

// ------------------------------------------- history through an uncommitted move

/** The subjects in an item's own history, newest first. */
const historyOf = async (vault: Vault, key: string): Promise<string[]> =>
  (await vault.history({ key })).entries.map((e) => e.subject);

/** Run writes that git is kept from committing. */
async function withGitHeld(vault: Vault, write: () => Promise<unknown>): Promise<void> {
  await fs.writeFile(indexLock(vault), "");
  await write();
  await fs.rm(indexLock(vault));
  assert.match((await vault.gitStatus()).lastError ?? "", /index\.lock/);
}

test("an item keeps its history when the commit of its move failed and the next write is to it", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.addAttachment("ACME-1", await outsideFile("a.txt"));
  await withGitHeld(vault, () => vault.moveItemsToProject("ACME-1", "OPS"));

  await vault.addComment("OPS-1", "Said");
  assert.deepEqual(await historyOf(vault, "OPS-1"), ["Comment on OPS-1", "Attach a.txt to ACME-1", "Add ACME-1: One"]);
  assert.deepEqual(await uncommitted(vault.root), []);
});

test("every item keeps its history when the commit of a project rename failed", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Two" });
  await withGitHeld(vault, () => vault.renameProject("ACME", "NEW"));

  await vault.addComment("NEW-1", "Said");
  assert.deepEqual(await historyOf(vault, "NEW-1"), ["Comment on NEW-1", "Add ACME-1: One"]);
  assert.deepEqual(await historyOf(vault, "NEW-2"), [CATCH_UP_SUBJECT, "Add ACME-2: Two"]);
  assert.deepEqual(await uncommitted(vault.root), []);
});

test("an item keeps its history when it was moved with git off", async () => {
  const { outer, vault, theirs } = await outerRepo();
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.createItem({ project: "ACME", summary: "One é" });
  await vault.createItem({ project: "ACME", summary: "Two" });
  const off = await Vault.open(vault.root);
  await off.moveItemsToProject("ACME-1", "OPS");
  await off.moveItemsToProject("ACME-2", "OPS");

  await vault.load();
  await vault.addComment("OPS-1", "Said");
  assert.deepEqual(await committed(outer), ["my vault/items/ACME-1.md", "my vault/items/OPS-1.md"]);
  assert.deepEqual(await historyOf(vault, "OPS-1"), ["Comment on OPS-1", "Add ACME-1: One é"]);

  // The other one is still as it was left, and keeps its history when its turn comes, here on its way to the trash.
  const left = (await uncommitted(outer)).filter((line) => !theirs.includes(line));
  assert.deepEqual(left, [' D "my vault/items/ACME-2.md"', ' M "my vault/.counters.json"', '?? "my vault/items/OPS-2.md"']);
  await vault.deleteItem("OPS-2");
  await vault.restoreItem((await vault.listTrash())[0].file);
  assert.deepEqual(await historyOf(vault, "OPS-2"), ["Restore OPS-2 from trash", "Trash OPS-2", "Add ACME-2: Two"]);
});

test("an item keeps its history when git-off writes moved it again after a failed commit", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await withGitHeld(vault, () => vault.moveItemsToProject("ACME-1", "OPS"));
  const off = await Vault.open(vault.root);
  await off.renameProject("OPS", "NEW");

  // This process knows only ACME-1 and OPS-1, and commits those after its next write.
  await vault.addScratch("A note");
  assert.equal((await subjects(vault.root))[0], CATCH_UP_SUBJECT);
  await vault.load();
  await vault.addComment("NEW-1", "Said");
  assert.deepEqual(await historyOf(vault, "NEW-1"), ["Comment on NEW-1", CATCH_UP_SUBJECT, "Add ACME-1: One"]);
});

/** Copy an item's file by hand to another key, with its `id` left in. */
async function copyByHand(vault: Vault, from: string, to: string): Promise<void> {
  const text = await fs.readFile(vault.itemPath(from), "utf8");
  const [project, copied] = [from, to].map((key) => key.split("-")[0]);
  const copy = text.replace(`key: ${from}`, `key: ${to}`).replace(`project: ${project}`, `project: ${copied}`);
  assert.ok(copy.includes(`key: ${to}\n`) && copy.includes(`project: ${copied}\n`));
  await fs.writeFile(vault.itemPath(to), copy);
}

test("two items with one id keep their own history when the commit of a rename failed", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await copyByHand(vault, "ACME-1", "ACME-9");
  await git(vault.root, "add", "items/ACME-9.md");
  await git(vault.root, "commit", "-qm", "Copy by hand");
  await vault.load();
  await vault.updateItem("ACME-1", { priority: "high" });
  await vault.updateItem("ACME-9", { priority: "low" });
  await withGitHeld(vault, () => vault.renameProject("ACME", "NEW"));

  await vault.addComment("NEW-9", "Said");
  assert.deepEqual(await historyOf(vault, "NEW-9"), ["Comment on NEW-9", "Update ACME-9", "Copy by hand"]);
  assert.deepEqual(await historyOf(vault, "NEW-1"), ["Comment on NEW-9", "Update ACME-1", "Add ACME-1: One"]);
  assert.deepEqual(await uncommitted(vault.root), []);
});

test("a moved item keeps its history when the next write is to an uncommitted copy of it", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await copyByHand(vault, "ACME-1", "ACME-9");
  const off = await Vault.open(vault.root);
  await off.moveItemsToProject("ACME-1", "OPS");

  await vault.load();
  await vault.addComment("ACME-9", "Said");
  assert.deepEqual(await committed(vault.root), ["items/ACME-1.md", "items/ACME-9.md", "items/OPS-1.md"]);
  await vault.addComment("OPS-1", "Said");
  assert.deepEqual(await historyOf(vault, "OPS-1"), ["Comment on OPS-1", "Comment on ACME-9", "Add ACME-1: One"]);
});

test("a moved item keeps its history when only its removal is left to commit, beside a copy of it", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await copyByHand(vault, "ACME-1", "ACME-9");
  await vault.load();
  await withGitHeld(vault, () => vault.moveItemsToProject("ACME-1", "OPS"));
  const off = await Vault.open(vault.root);
  await off.renameProject("OPS", "NEW");

  await vault.addScratch("A note");
  assert.equal((await subjects(vault.root))[0], CATCH_UP_SUBJECT);
  await vault.load();
  await vault.addComment("NEW-1", "Said");
  assert.deepEqual(await historyOf(vault, "NEW-1"), ["Comment on NEW-1", CATCH_UP_SUBJECT, "Add ACME-1: One"]);
});

test("a removed item file that can't be read stays uncommitted and stops no commit", async () => {
  const vault = await gitVault();
  for (const summary of ["Too long", "Damaged", "Moves"]) await vault.createItem({ project: "ACME", summary });
  const off = await Vault.open(vault.root);
  await off.moveItemsToProject("ACME-3", "OPS");
  await fs.rm(vault.itemPath("ACME-1"));
  await fs.rm(vault.itemPath("ACME-2"));
  // One whose blob in git is cut short, which makes `git cat-file` fail.
  const blob = (await git(vault.root, "rev-parse", "HEAD:items/ACME-2.md")).trim();
  const object = inVault(vault, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  await fs.chmod(object, 0o644);
  const whole = await fs.readFile(object);
  await fs.writeFile(object, whole.subarray(0, whole.length >> 1));
  await assert.rejects(git(vault.root, "cat-file", "-p", blob));
  // And one that can't be decoded, as one too long for a string can't.
  const real = TextDecoder.prototype.decode;
  let refused = 0;
  const decode = mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, bytes?: Uint8Array) {
    if (bytes && Buffer.from(bytes).includes("summary: Too long")) {
      refused += 1;
      throw new Error("Cannot create a string longer than 0x1fffffe8 characters");
    }
    return real.call(this, bytes);
  });
  try {
    await vault.load();
    await vault.createItem({ project: "ACME", summary: "New" });
    assert.deepEqual(await committed(vault.root), [".counters.json", "items/ACME-4.md"]);
    // The one that can be read is still matched.
    await vault.addComment("OPS-1", "Said");
    assert.deepEqual(await committed(vault.root), ["items/ACME-3.md", "items/OPS-1.md"]);
  } finally {
    decode.mock.restore();
  }
  assert.ok(refused > 0, "the decode was tried");
  assert.equal((await vault.gitStatus()).lastError, undefined);
  assert.deepEqual(await uncommitted(vault.root), [" D items/ACME-1.md", " D items/ACME-2.md"]);
});

const CAT_FILE_FAILURES = ["not started", "killed", "ended with code 1"] as const;

/** Run a write while each `git cat-file` fails in one of these ways. Returns how many there were. */
async function withoutCatFile(how: (typeof CAT_FILE_FAILURES)[number], write: () => Promise<unknown>): Promise<number> {
  type Spawn = (this: ChildProcess, options: { file: string; args: string[] }) => number;
  const proto = ChildProcess.prototype as unknown as { spawn: Spawn };
  const real = proto.spawn;
  let failed = 0;
  const spawn = mock.method(proto, "spawn", function (this: ChildProcess, options: Parameters<Spawn>[0]) {
    if (!options.args.includes("cat-file")) return real.call(this, options);
    failed += 1;
    if (how === "not started") return real.call(this, { ...options, file: "git-that-is-not-here" });
    if (how === "ended with code 1") {
      // What node reports on Windows for a git that another process ended.
      return real.call(this, { ...options, file: process.execPath, args: ["node", "-e", "process.exit(1)"] });
    }
    const started = real.call(this, options);
    this.kill();
    return started;
  });
  try {
    await write();
  } finally {
    spawn.mock.restore();
  }
  return failed;
}

for (const how of CAT_FILE_FAILURES) {
  test(`a git ${how} while it reads the removed file fails the commit, not half of the move`, async () => {
    const vault = await gitVault();
    await vault.createItem({ project: "ACME", summary: "One" });
    const off = await Vault.open(vault.root);
    await off.moveItemsToProject("ACME-1", "OPS");
    await vault.load();

    assert.equal(await withoutCatFile(how, () => vault.addComment("OPS-1", "Said")), 1);
    assert.match((await vault.gitStatus()).lastError ?? "", /git/);
    assert.equal((await subjects(vault.root))[0], "Add ACME-1: One");

    await vault.addComment("OPS-1", "Said again");
    assert.equal((await vault.gitStatus()).lastError, undefined);
    assert.deepEqual(await committed(vault.root), ["items/ACME-1.md", "items/OPS-1.md"]);
    assert.deepEqual(await historyOf(vault, "OPS-1"), ["Comment on OPS-1", "Add ACME-1: One"]);
  });
}

test("an item file deleted by hand stays uncommitted when another item's file is new", async () => {
  const vault = await gitVault();
  for (const summary of ["One", "Two", "Three"]) await vault.createItem({ project: "ACME", summary });
  await fs.rm(vault.itemPath("ACME-1"));
  // And a copy made by hand, with the id of an item whose own move is whole.
  await copyByHand(vault, "ACME-2", "COPY-9");
  const byHand = [" D items/ACME-1.md", "?? items/COPY-9.md"];
  await vault.load();

  await vault.createItem({ project: "ACME", summary: "Four" });
  assert.deepEqual(await committed(vault.root), [".counters.json", "items/ACME-4.md"]);
  assert.deepEqual(await uncommitted(vault.root), byHand);
  await vault.moveItemsToProject("ACME-2", "OPS");
  assert.deepEqual(await committed(vault.root), [".counters.json", "items/ACME-2.md", "items/OPS-1.md"]);
  assert.deepEqual(await uncommitted(vault.root), byHand);
});

// ---------------------------------------------------------- writes that fail

/** Fail `fs.rename` where `when` says so. */
async function failingRename<T>(when: (from: string, to: string) => boolean, fn: () => Promise<T>): Promise<T> {
  const real = fs.rename;
  const mocked = mock.method(fs, "rename", (async (from: string, to: string) => {
    if (when(String(from), String(to))) throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" });
    return real(from, to);
  }) as typeof fs.rename);
  try {
    return await fn();
  } finally {
    mocked.mock.restore();
  }
}

test("a cascade delete that fails partway commits what it did, and still reports its own error", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  await vault.createItem({ project: "ACME", summary: "Child", parent: "ACME-1" });
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");

  const failing = () =>
    failingRename(
      (from) => path.basename(from) === "ACME-1.md",
      () => vault.deleteItem("ACME-1", { cascade: true }),
    );
  await assert.rejects(failing(), /ENOSPC: injected/);
  assert.equal((await subjects(vault.root))[0], UNFINISHED_SUBJECT);
  const files = await committed(vault.root);
  assert.equal(files.length, 2);
  assert.match(files[0], /^\.trash\/items\/ACME-2-/);
  assert.equal(files[1], "items/ACME-2.md");
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);

  // The same with a commit that fails as well: the write's own error is the one passed on.
  await vault.createItem({ project: "ACME", summary: "Child", parent: "ACME-1" });
  await fs.writeFile(indexLock(vault), "");
  await assert.rejects(failing(), /ENOSPC: injected/);
  await fs.rm(indexLock(vault));
  assert.match((await vault.gitStatus()).lastError ?? "", /index\.lock/);
});

test("a write that fails before changing anything does not commit a hand edit in the same file", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await fs.appendFile(vault.itemPath("ACME-1"), "\nBy hand\n");
  const before = await subjects(vault.root);
  await assert.rejects(
    failingRename(
      (_, to) => path.basename(to) === "ACME-1.md",
      () => vault.updateItem("ACME-1", { priority: "high" }),
    ),
    /ENOSPC/,
  );
  assert.deepEqual(await subjects(vault.root), before);
  assert.deepEqual(await uncommitted(vault.root), [" M items/ACME-1.md"]);
});

test("a re-key that was undone commits nothing, and its counter goes with a later write", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.createItem({ project: "ACME", summary: "Refers", dependsOn: ["ACME-1"] });
  const before = await subjects(vault.root);
  await assert.rejects(
    failingRename(
      (_, to) => path.basename(to) === "ACME-2.md",
      () => vault.moveItemsToProject("ACME-1", "OPS"),
    ),
    /ENOSPC/,
  );
  assert.deepEqual(await subjects(vault.root), before);
  assert.deepEqual(await uncommitted(vault.root), [" M .counters.json"]);

  await vault.addComment("ACME-1", "Said");
  assert.deepEqual((await subjects(vault.root)).slice(0, 2), [CATCH_UP_SUBJECT, "Comment on ACME-1"]);
  assert.deepEqual(await uncommitted(vault.root), []);
});

test("a re-key that could not be fully undone commits what is left of it", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  await vault.addAttachment("ACME-1", await outsideFile("a.txt"));
  await fs.writeFile(inVault(vault, "notes.txt"), "Mine\n");

  // The old item file cannot be removed, and then the folder cannot be moved back.
  const realRm = fs.rm;
  const rm = mock.method(fs, "rm", (async (p: string, opts?: object) => {
    if (path.basename(String(p)) === "ACME-1.md") throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" });
    return realRm(p, opts);
  }) as typeof fs.rm);
  try {
    await assert.rejects(
      failingRename(
        (from) => path.basename(from) === "OPS-1",
        () => vault.moveItemsToProject("ACME-1", "OPS"),
      ),
      /undoing the change failed in part/,
    );
  } finally {
    rm.mock.restore();
  }
  assert.equal((await subjects(vault.root))[0], UNFINISHED_SUBJECT);
  assert.deepEqual(await committed(vault.root), [
    ".counters.json",
    "attachments/ACME-1/a.txt",
    "attachments/OPS-1/a.txt",
  ]);
  assert.deepEqual(await uncommitted(vault.root), ["?? notes.txt"]);
});

test("a copied attachment that could not be recorded is still committed", async () => {
  const vault = await gitVault();
  await vault.createItem({ project: "ACME", summary: "One" });
  const file = await outsideFile("a.txt");
  await assert.rejects(
    failingRename(
      (_, to) => path.basename(to) === "ACME-1.md",
      () => vault.addAttachment("ACME-1", file),
    ),
    /ENOSPC/,
  );
  assert.equal((await subjects(vault.root))[0], UNFINISHED_SUBJECT);
  assert.deepEqual(await committed(vault.root), ["attachments/ACME-1/a.txt"]);
});
