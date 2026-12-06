/**
 * TV-27: `vault deps import-links` moves `blocked-by` item links onto
 * `dependsOn`, the field the ready set reads. A dry run by default; `--write`
 * applies the same plan in one commit; open items only; the links are kept.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { formatLinkImportPlan, planLinkImport, type LinkImportPlan } from "../src/deps-import.js";
import type { BulkUpdateResult } from "../src/vault.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** A git-backed vault with project ACME and no items. */
async function gitVault(): Promise<{ dir: string; vault: Vault }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-deps-import-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return { dir, vault };
}

async function item(vault: Vault, summary: string, extra: Record<string, unknown> = {}): Promise<string> {
  return (await vault.createItem({ project: "ACME", summary, ...extra })).key;
}

async function blockedBy(vault: Vault, key: string, target: string): Promise<void> {
  await vault.addLink(key, { type: "item", target, label: "blocked-by" });
}

async function commitCount(dir: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", "HEAD"], { cwd: dir });
  return Number.parseInt(stdout.trim(), 10);
}

/** Every item file's bytes, to prove a dry run wrote nothing. */
async function snapshot(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (at: string) => {
    for (const entry of await fs.readdir(at, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.set(full, await fs.readFile(full, "utf8"));
    }
  };
  await walk(dir);
  return files;
}

async function run(args: string[]): Promise<string> {
  const env = { ...process.env };
  delete env.VAULT_GIT;
  const { stdout } = await execFileAsync(process.execPath, [tsx, cli, ...args], { env });
  return stdout;
}

test("the dry run lists what it would add per item and writes nothing", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  const c = await item(vault, "C");
  await blockedBy(vault, c, a);
  await blockedBy(vault, c, b);
  await vault.addLink(b, { type: "item", target: a, label: "relates-to" });

  const before = await snapshot(dir);
  const commits = await commitCount(dir);
  const out = await run(["deps", "import-links", "--label", "blocked-by", "--git", "--vault", dir]);

  assert.match(out, /Dry run: would add 2 dependsOn entries to 1 item\(s\)/);
  assert.match(out, /ACME: 2 entries on 1 item\(s\)/);
  assert.match(out, new RegExp(`${c} +\\+ ${a}, ${b}`));
  assert.deepEqual(await snapshot(dir), before, "no file changed");
  assert.equal(await commitCount(dir), commits, "no commit");
  assert.deepEqual((await Vault.open(dir)).getItem(c).dependsOn, []);
});

test("--write adds them in one commit, keeps the links, and a second run changes nothing", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  const c = await item(vault, "C");
  await blockedBy(vault, b, a);
  await blockedBy(vault, c, a);
  await blockedBy(vault, c, b);

  const commits = await commitCount(dir);
  const out = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.match(out, /Added 3 dependsOn entries to 2 item\(s\)/);
  assert.equal(await commitCount(dir), commits + 1, "one commit for the lot");
  const { stdout: subject } = await execFileAsync("git", ["log", "-1", "--format=%s"], { cwd: dir });
  assert.match(subject, /Import 3 "blocked-by" links into dependsOn/);

  const after = await Vault.open(dir);
  assert.deepEqual(after.getItem(b).dependsOn, [a]);
  assert.deepEqual(after.getItem(c).dependsOn, [a, b]);
  assert.equal(after.getItem(c).links.filter((l) => l.label === "blocked-by").length, 2, "links kept");
  assert.deepEqual(after.listItems({ ready: true }).items.map((i) => i.key), [a]);

  const before = await snapshot(dir);
  const again = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.match(again, /Nothing written/);
  assert.match(again, /Already in dependsOn: 3 link\(s\)/);
  assert.equal(await commitCount(dir), commits + 1, "no second commit");
  assert.deepEqual(await snapshot(dir), before, "no file changed");
});

test("an entry already in dependsOn is kept as it is and the rest are appended", async () => {
  const { vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  const c = await item(vault, "C", { dependsOn: [b] });
  await blockedBy(vault, c, a);
  await blockedBy(vault, c, b);

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, [{ key: c, add: [a] }]);
  assert.equal(plan.alreadyPresent, 1);
  await vault.addDependencies(plan.additions, "import");
  assert.deepEqual(vault.getItem(c).dependsOn, [b, a]);
});

test("an item holding a malformed entry on disk still gets its link imported, and keeps the entry", async () => {
  // The reviewer's case from PR #124: passed as a { dependsOn } replacement,
  // the whole list was shape-checked and the item skipped over `acme-2`.
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const c = await item(vault, "C");
  await blockedBy(vault, c, a);
  const file = vault.itemPath(c);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - acme-2"), "utf8");
  await execFileAsync("git", ["commit", "-am", "hand edit"], { cwd: dir });

  const out = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.match(out, /Added 1 dependsOn entry to 1 item\(s\)/);
  assert.doesNotMatch(out, /Item keys look like/);
  assert.deepEqual((await Vault.open(dir)).getItem(c).dependsOn, ["acme-2", a]);
});

test("closed items are counted and left alone", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const done = await item(vault, "Done");
  const dropped = await item(vault, "Dropped");
  await blockedBy(vault, done, a);
  await blockedBy(vault, dropped, a);
  await vault.transition(done, "done");
  await vault.transition(dropped, "disregard");

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(plan.closed, { items: 2, links: 2 });

  const before = await snapshot(dir);
  const out = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.match(out, /Closed items left alone: 2 link\(s\) on 2 done or disregarded item\(s\)/);
  assert.deepEqual(await snapshot(dir), before);
});

test("--write without --git warns that nothing is committed, and --git does not", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  await blockedBy(vault, b, a);

  const commits = await commitCount(dir);
  const out = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--vault", dir]);
  assert.match(out, /Added 1 dependsOn entry/);
  assert.match(out, /WARNING: git auto-commit is off.*NOT committed/);
  assert.equal(await commitCount(dir), commits, "no commit was made");
  assert.deepEqual((await Vault.open(dir)).getItem(b).dependsOn, [a], "the file did change");

  const c = await item(vault, "C");
  await blockedBy(vault, c, a);
  const committed = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.doesNotMatch(committed, /WARNING/);
});

test("a refused item is not listed as added", () => {
  const plan = {
    label: "blocked-by",
    additions: [
      { key: "ACME-2", add: ["ACME-1"] },
      { key: "ACME-3", add: ["ACME-1"] },
    ],
    alreadyPresent: 0,
    closed: { links: 0, items: 0 },
    skipped: [],
    mentions: [],
    closedMentions: 0,
  } as unknown as LinkImportPlan;

  const refusedAll = formatLinkImportPlan(plan, {
    updated: [],
    skipped: [{ key: "ACME-2", reason: "cycle" }, { key: "ACME-3", reason: "cycle" }],
  } as unknown as BulkUpdateResult).join("\n");
  assert.match(refusedAll, /Nothing written/);
  assert.match(refusedAll, /Refused on write \(2\)/);
  assert.doesNotMatch(refusedAll, /\+ ACME-1/);
  assert.doesNotMatch(refusedAll, /ACME: \d+ entr/);

  const partial = formatLinkImportPlan(plan, {
    updated: [{ key: "ACME-2" }],
    skipped: [{ key: "ACME-3", reason: "cycle" }],
  } as unknown as BulkUpdateResult).join("\n");
  assert.match(partial, /Added 1 dependsOn entry to 1 item/);
  assert.match(partial, /ACME-2 +\+ ACME-1/);
  assert.doesNotMatch(partial, /ACME-3 +\+/);
});

test("a link pair that would make a cycle imports one direction and reports the other", async () => {
  const { vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  await blockedBy(vault, a, b);
  await blockedBy(vault, b, a);

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, [{ key: a, add: [b] }]);
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].key, b);
  assert.equal(plan.skipped[0].reason, "cycle");
  assert.match(plan.skipped[0].detail, new RegExp(`${b} -> ${a} -> ${b}`));

  const result = await vault.addDependencies(plan.additions, "import");
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(vault.getItem(b).dependsOn, []);
});

test("a cycle through a dependency already on disk is reported, not written", async () => {
  const { vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B", { dependsOn: [a] });
  const c = await item(vault, "C", { dependsOn: [b] });
  await blockedBy(vault, a, c);

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(
    plan.skipped.map((s) => [s.key, s.target, s.reason]),
    [[a, c, "cycle"]],
  );
  assert.match(plan.skipped[0].detail, new RegExp(`${a} -> ${c} -> ${b} -> ${a}`));
});

test("a link whose target no longer exists is reported and skipped", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const gone = await item(vault, "Gone");
  await blockedBy(vault, a, gone);
  await vault.deleteItem(gone);
  assert.equal(vault.hasItem(gone), false);

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(plan.skipped.map((s) => [s.key, s.target, s.reason]), [[a, gone, "missing"]]);

  const commits = await commitCount(dir);
  const out = await run(["deps", "import-links", "--label", "blocked-by", "--write", "--git", "--vault", dir]);
  assert.match(out, new RegExp(`${a} -> ${gone} \\[missing\\]`));
  assert.equal(await commitCount(dir), commits);
  assert.deepEqual((await Vault.open(dir)).getItem(a).dependsOn, []);
});

test("a blocked-by link to the item's own parent is reported, never written", async () => {
  const { vault } = await gitVault();
  const epic = await item(vault, "Epic", { type: "epic" });
  const task = await item(vault, "Task", { parent: epic });
  await blockedBy(vault, task, epic);

  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(plan.skipped.map((s) => [s.key, s.target, s.reason]), [[task, epic, "ancestor"]]);
});

test("only links with the label are imported, matched in any case", async () => {
  const { vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  await vault.addLink(b, { type: "item", target: a, label: "Blocked-By" });
  const c = await item(vault, "C");
  await vault.addLink(c, { type: "item", target: a, label: "discovered-from" });

  assert.deepEqual(planLinkImport(vault, "blocked-by").additions, [{ key: b, add: [a] }]);
});

test("addDependencies checks a batch against itself, so it cannot write a loop", async () => {
  const { dir, vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B");
  const commits = await commitCount(dir);

  const result = await vault.addDependencies(
    [
      { key: a, add: [b] },
      { key: b, add: [a] },
    ],
    "import",
  );
  assert.deepEqual(result.updated.map((i) => i.key), [a]);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /cycle/);
  assert.equal(await commitCount(dir), commits + 1);
  const reread = await Vault.open(dir);
  assert.deepEqual(reread.getItem(a).dependsOn, [b]);
  assert.deepEqual(reread.getItem(b).dependsOn, [], "the refused item is unchanged on disk and in the index");
  assert.deepEqual(vault.getItem(b).dependsOn, []);
});

test("'blocked by KEY' in text with no link is listed for review, and never written", async () => {
  const { vault } = await gitVault();
  const a = await item(vault, "A");
  const b = await item(vault, "B", { description: "Can't start: blocked by `" + "ACME-1" + "`." });
  const c = await item(vault, "C");
  const d = await item(vault, "D");
  const epic = await item(vault, "Epic", { type: "epic" });
  // An epic's comment about two of its open items: the subject is the key
  // written before "blocked by", not the epic.
  await vault.addComment(epic, `Plan:\n- ${c} is blocked-by ${a} and ${b}.\n- ${d} waits too.`, "orchestrator");
  // Recorded already, so not listed.
  const e = await item(vault, "E", { description: `blocked by ${a}` });
  await blockedBy(vault, e, a);
  // About a closed item: counted, not listed.
  const f = await item(vault, "F", { description: `blocked by ${a}` });
  await vault.transition(f, "done");
  // A link under another label does not count as recorded.
  const g = await item(vault, "G", { description: `blocked by ${a}` });
  await vault.addLink(g, { type: "item", target: a, label: "discovered-from" });

  assert.equal(a, "ACME-1");
  const plan = planLinkImport(vault, "blocked-by");
  assert.deepEqual(
    plan.mentions.map((m) => [m.key, m.target, m.source, m.where]),
    [
      [b, a, b, "description"],
      [c, a, epic, "comment 1 by orchestrator"],
      [c, b, epic, "comment 1 by orchestrator"],
      [g, a, g, "description"],
    ],
  );
  assert.equal(plan.closedMentions, 1);
  assert.deepEqual(plan.mentions[0].targetStatus, "todo");
  assert.deepEqual(plan.additions, [{ key: e, add: [a] }], "mentions are never imported");
});
