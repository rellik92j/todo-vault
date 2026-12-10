import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyPlan,
  parseArgs,
  parseWorktrees,
  planPrune,
  removeWorktree,
  run,
  type Plan,
} from "./prune-worktrees.mjs";

const SCRIPT = fileURLToPath(new URL("./prune-worktrees.mts", import.meta.url));

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function commit(cwd: string, file: string, subject: string): void {
  writeFileSync(path.join(cwd, file), subject);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", subject);
}

/** A main checkout cloned from a local bare origin with one commit on main, and an empty .claude/worktrees/. No network. */
function makeRepo() {
  // The long form: a CI runner's temp dir can be an 8.3 short path, which git never prints.
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "prune-wt-")));
  const origin = path.join(base, "origin.git");
  const root = path.join(base, "main");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, root);
  git(root, "switch", "-q", "-c", "main");
  commit(root, "a.txt", "First commit");
  git(root, "push", "-q", "origin", "main");
  // Real checkouts ignore their node_modules the same way.
  appendFileSync(path.join(root, ".git", "info", "exclude"), "node_modules/\n");
  const dir = path.join(root, ".claude", "worktrees");
  mkdirSync(dir, { recursive: true });
  const add = (name: string, branch: string): string => {
    const p = path.join(dir, name);
    git(root, "worktree", "add", "-q", "-b", branch, p, "origin/main");
    return p;
  };
  const done = (): void => rmSync(base, { recursive: true, force: true });
  return { base, root, dir, add, done };
}

const byBranch = (plan: Plan, branch: string) => {
  const w = plan.worktrees.find((x) => x.branch === branch);
  assert.ok(w, `no worktree on ${branch}`);
  return w;
};
const branchEntry = (plan: Plan, name: string) => plan.branches.find((b) => b.name === name);
const localBranches = (root: string): string[] =>
  git(root, "branch", "--format=%(refname:short)").split(/\r?\n/).filter(Boolean);

test("parseWorktrees reads branches, locks and prunable registrations", () => {
  const list = parseWorktrees(
    [
      "worktree C:/repo",
      "HEAD abc",
      "branch refs/heads/main",
      "",
      "worktree C:/repo/.claude/worktrees/agent-1",
      "HEAD def",
      "branch refs/heads/some-work",
      "locked claude agent agent-1 (pid 5168)",
      "",
      "worktree C:/repo/.claude/worktrees/agent-2",
      "HEAD 123",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n"),
  );
  assert.deepEqual(
    list.map((w) => [w.path, w.branch, w.locked, w.prunable]),
    [
      ["C:/repo", "main", false, false],
      ["C:/repo/.claude/worktrees/agent-1", "some-work", true, false],
      ["C:/repo/.claude/worktrees/agent-2", undefined, false, true],
    ],
  );
});

test("parseArgs takes the documented options and refuses anything else", () => {
  assert.deepEqual(parseArgs([]), { delete: false, fetch: true, gh: true, minAgeHours: 6, help: false });
  assert.deepEqual(parseArgs(["--delete", "--no-fetch", "--no-gh", "--min-age-hours", "0.5"]), {
    delete: true,
    fetch: false,
    gh: false,
    minAgeHours: 0.5,
    help: false,
  });
  assert.throws(() => parseArgs(["--min-age-hours"]), /needs a number/);
  assert.throws(() => parseArgs(["--min-age-hours", "-1"]), /needs a number/);
  assert.throws(() => parseArgs(["--force"]), /unknown option --force/);
});

test("each keep reason keeps its worktree", () => {
  const r = makeRepo();
  try {
    const dirty = r.add("agent-dirty", "dirty");
    writeFileSync(path.join(dirty, "a.txt"), "changed");

    const fresh = r.add("agent-newfile", "newfile");
    writeFileSync(path.join(fresh, "brand-new.txt"), "not committed yet");

    r.add("agent-open", "has-open-pr");

    const locked = r.add("agent-locked", "locked-one");
    git(r.root, "worktree", "lock", "--reason", "claude agent", locked);

    const unmerged = r.add("agent-unmerged", "unmerged");
    commit(unmerged, "u.txt", "Work nobody has merged");

    const plan = planPrune({ root: r.root, minAgeHours: 0, openBranches: new Set(["has-open-pr"]) });
    const expect: [string, RegExp][] = [
      ["dirty", /uncommitted/],
      ["newfile", /untracked files that are not gitignored/],
      ["has-open-pr", /open PR on has-open-pr/],
      ["locked-one", /locked/],
      ["unmerged", /1 unpushed commit\(s\) not on origin\/main, e\.g\. "Work nobody has merged"/],
    ];
    for (const [branch, reason] of expect) {
      assert.equal(byBranch(plan, branch).action, "keep", branch);
      assert.match(byBranch(plan, branch).reason, reason);
    }
    // A kept worktree's branch is never offered for deletion.
    for (const [branch] of expect) assert.equal(branchEntry(plan, branch), undefined, branch);
    git(r.root, "worktree", "unlock", locked);
  } finally {
    r.done();
  }
});

test("a worktree changed within --min-age-hours is kept, an older one is not", () => {
  const r = makeRepo();
  try {
    r.add("agent-young", "young");
    const hour = 3_600_000;
    const now = planPrune({ root: r.root, fetch: false, openBranches: new Set() });
    assert.equal(byBranch(now, "young").action, "keep");
    assert.match(byBranch(now, "young").reason, /within --min-age-hours 6/);
    const fiveHours = planPrune({ root: r.root, fetch: false, now: Date.now() + 5 * hour, openBranches: new Set() });
    assert.equal(byBranch(fiveHours, "young").action, "keep");
    const sevenHours = planPrune({ root: r.root, fetch: false, now: Date.now() + 7 * hour, openBranches: new Set() });
    assert.equal(byBranch(sevenHours, "young").action, "remove");
  } finally {
    r.done();
  }
});

test("gitignored files alone, merged work and work already on origin/main are removable", () => {
  const r = makeRepo();
  try {
    const ignored = r.add("agent-ignored", "ignored-only");
    mkdirSync(path.join(ignored, "node_modules"));
    writeFileSync(path.join(ignored, "node_modules", "dep.js"), "x");

    // Merged with a merge commit, as gh pr merge --merge does: the branch's own commits reach origin/main.
    const merged = r.add("agent-merged", "merged-work");
    commit(merged, "m.txt", "Work that was merged");
    git(r.root, "merge", "-q", "--no-ff", "-m", "Merge merged-work", "merged-work");
    git(r.root, "push", "-q", "origin", "main");

    // A rebased copy of the work landed instead: same subject, different SHA.
    const copied = r.add("agent-copied", "copied-work");
    commit(copied, "c.txt", "Work that landed as a copy");
    commit(r.root, "c2.txt", "Work that landed as a copy");
    git(r.root, "push", "-q", "origin", "main");

    // Fast-forwarded: every commit is on origin/main itself.
    const ff = r.add("agent-ff", "ff-work");
    commit(ff, "f.txt", "Fast-forwarded work");
    git(ff, "push", "-q", "origin", "HEAD:main");

    // A test merge of main does not hold a branch back.
    const tested = r.add("agent-testmerge", "test-merged");
    git(tested, "merge", "-q", "--no-ff", "-m", "Merge origin/main for a test", "origin/main");

    const plan = planPrune({ root: r.root, minAgeHours: 0, openBranches: new Set() });
    for (const b of ["ignored-only", "merged-work", "copied-work", "ff-work", "test-merged"]) {
      assert.equal(byBranch(plan, b).action, "remove", `${b}: ${byBranch(plan, b).reason}`);
      assert.equal(branchEntry(plan, b)?.action, "remove", b);
      assert.match(branchEntry(plan, b)!.reason, /held by a worktree being removed/);
    }
  } finally {
    r.done();
  }
});

test("stray folders and files under .claude/worktrees/ are listed, and nothing outside it is", () => {
  const r = makeRepo();
  try {
    const stray = path.join(r.dir, "agent-orphan");
    mkdirSync(path.join(stray, "node_modules"), { recursive: true });
    writeFileSync(path.join(stray, "node_modules", "x.js"), "x");
    writeFileSync(path.join(r.dir, "old.log"), "log");
    // A clean, merged worktree outside .claude/worktrees/, like files-wt-lead.
    const outside = path.join(r.base, "main-wt-lead");
    git(r.root, "worktree", "add", "-q", "-b", "lead-branch", outside, "origin/main");

    const plan = planPrune({ root: r.root, minAgeHours: 0, openBranches: new Set() });
    const strays = Object.fromEntries(plan.strays.map((s) => [path.basename(s.path), s]));
    assert.equal(strays["agent-orphan"]?.action, "remove");
    assert.equal(strays["agent-orphan"]?.kind, "folder");
    assert.equal(strays["old.log"]?.action, "remove");
    assert.equal(strays["old.log"]?.kind, "file");
    assert.equal(plan.worktrees.length, 0);
    assert.equal(branchEntry(plan, "lead-branch"), undefined);
    assert.equal(branchEntry(plan, "main"), undefined);

    // Within the age window a stray is kept too: an agent's folder may be half made.
    const young = planPrune({ root: r.root, fetch: false, openBranches: new Set() });
    assert.ok(young.strays.every((s) => s.action === "keep" && /min-age-hours/.test(s.reason)));
  } finally {
    r.done();
  }
});

test("a worktree-agent-* branch nothing has checked out is removable, and says why", () => {
  const r = makeRepo();
  try {
    // What the Agent tool leaves: the worktree started on worktree-agent-x, then the agent switched to its own branch.
    const wt = r.add("agent-x", "worktree-agent-x");
    git(wt, "switch", "-q", "-c", "named-work");
    git(r.root, "worktree", "lock", wt);
    git(r.root, "branch", "worktree-agent-unpushed", "origin/main");
    const side = r.add("agent-side", "side");
    commit(side, "s.txt", "Unpushed side work");
    git(r.root, "branch", "-f", "worktree-agent-unpushed", "side");

    const plan = planPrune({ root: r.root, minAgeHours: 0, openBranches: new Set() });
    assert.equal(byBranch(plan, "named-work").action, "keep");
    assert.equal(branchEntry(plan, "worktree-agent-x")?.action, "remove");
    assert.match(branchEntry(plan, "worktree-agent-x")!.reason, /not checked out in any worktree/);
    assert.equal(branchEntry(plan, "worktree-agent-unpushed")?.action, "keep");
    assert.match(branchEntry(plan, "worktree-agent-unpushed")!.reason, /not on a remote or origin\/main/);
    git(r.root, "worktree", "unlock", wt);
  } finally {
    r.done();
  }
});

test("the worktree the script runs in is kept", () => {
  const r = makeRepo();
  try {
    const wt = r.add("agent-self", "self");
    const plan = planPrune({ root: wt, cwd: wt, minAgeHours: 0, openBranches: new Set() });
    assert.equal(byBranch(plan, "self").action, "keep");
    assert.match(byBranch(plan, "self").reason, /running in/);
  } finally {
    r.done();
  }
});

/**
 * Everything a dry run must leave alone: local branches, the worktree registry,
 * the folder listing, and each worktree's index. Remote-tracking refs are left
 * out, since updating them is what the fetch is for.
 */
function snapshot(root: string, dir: string): string {
  const indexTimes = parseWorktrees(git(root, "worktree", "list", "--porcelain")).map((w) => {
    const gitDir = git(w.path, "rev-parse", "--absolute-git-dir").trim();
    return `${w.path} ${statSync(path.join(gitDir, "index")).mtimeMs}`;
  });
  return [
    git(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
    git(root, "worktree", "list", "--porcelain"),
    readdirSync(dir).sort().join("\n"),
    ...indexTimes,
  ].join("\n---\n");
}

test("the command with no --delete is a dry run that changes nothing", () => {
  const r = makeRepo();
  try {
    const merged = r.add("agent-merged", "merged-work");
    commit(merged, "m.txt", "Work that was merged");
    git(merged, "push", "-q", "origin", "HEAD:main");
    git(r.root, "branch", "worktree-agent-old", "origin/main");
    mkdirSync(path.join(r.dir, "agent-orphan"));
    const before = snapshot(r.root, r.dir);

    // The real command, as npm runs it, from the main checkout. Fetch runs against the local origin.
    const tsx = import.meta.resolve("tsx");
    const cli = spawnSync(process.execPath, ["--import", tsx, SCRIPT, "--no-gh", "--min-age-hours", "0"], {
      cwd: r.root,
      encoding: "utf8",
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /^remove worktree \.claude\/worktrees\/agent-merged \[merged-work\]: clean/m);
    assert.match(cli.stdout, /^remove folder \.claude\/worktrees\/agent-orphan: /m);
    assert.match(cli.stdout, /^remove branch worktree-agent-old: not checked out/m);
    assert.match(cli.stdout, /Dry run: 2 to remove, 0 to keep, 2 local branch\(es\) to delete\. Add --delete to do it\./);
    assert.equal(snapshot(r.root, r.dir), before);
  } finally {
    r.done();
  }
});

test("on a clean clone with no .claude/worktrees/ the command only prints the summary", () => {
  const r = makeRepo();
  try {
    rmSync(r.dir, { recursive: true, force: true });
    assert.deepEqual(run(["--no-gh"], r.root), [
      "\nDry run: 0 to remove, 0 to keep, 0 local branch(es) to delete. Add --delete to do it.",
    ]);
    assert.ok(!existsSync(r.dir));
  } finally {
    r.done();
  }
});

test("--delete removes exactly what the dry run listed as remove", () => {
  const r = makeRepo();
  try {
    const dirty = r.add("agent-dirty", "dirty");
    writeFileSync(path.join(dirty, "a.txt"), "changed");
    const open = r.add("agent-open", "has-open-pr");
    const unmerged = r.add("agent-unmerged", "unmerged");
    commit(unmerged, "u.txt", "Work nobody has merged");
    const merged = r.add("agent-merged", "merged-work");
    commit(merged, "m.txt", "Work that was merged");
    git(merged, "push", "-q", "origin", "HEAD:main");
    const clean = r.add("agent-clean", "clean-branch");
    const stray = path.join(r.dir, "agent-orphan");
    mkdirSync(stray);
    writeFileSync(path.join(stray, "x.txt"), "x");
    git(r.root, "branch", "worktree-agent-old", "origin/main");

    const gh = (): Set<string> => new Set(["has-open-pr"]);
    const dry = run(["--min-age-hours", "0"], r.root, { openBranches: gh });
    const listed = dry.filter((l) => l.startsWith("remove "));
    assert.deepEqual(listed.map((l) => l.split(":")[0]).sort(), [
      "remove branch clean-branch",
      "remove branch merged-work",
      "remove branch worktree-agent-old",
      "remove folder .claude/worktrees/agent-orphan",
      "remove worktree .claude/worktrees/agent-clean [clean-branch]",
      "remove worktree .claude/worktrees/agent-merged [merged-work]",
    ]);

    const out = run(["--delete", "--min-age-hours", "0"], r.root, { openBranches: gh });
    assert.deepEqual(
      out.filter((l) => l.startsWith("remove ")),
      listed,
    );
    for (const p of [merged, clean, stray]) assert.ok(!existsSync(p), p);
    for (const p of [dirty, open, unmerged]) assert.ok(existsSync(p), p);
    assert.deepEqual(localBranches(r.root).sort(), ["dirty", "has-open-pr", "main", "unmerged"]);
    assert.match(out.at(-1)!, /Removed 3 worktree\(s\), folder\(s\) and file\(s\), could not delete 0, deleted 3 branch\(es\), kept 3\./);
  } finally {
    r.done();
  }
});

test("removeWorktree falls back to deleting the folder and pruning when git cannot remove it", () => {
  const r = makeRepo();
  try {
    const p = r.add("agent-stubborn", "stubborn");
    const calls: string[] = [];
    const result = removeWorktree(p, (args) => {
      calls.push(args[1]!);
      if (args[1] === "remove") throw new Error("Filename too long");
      return git(r.root, ...args);
    });
    assert.equal(result.how, "folder");
    assert.deepEqual(calls, ["remove", "prune"]);
    assert.ok(!existsSync(p));
    assert.ok(!git(r.root, "worktree", "list", "--porcelain").includes("agent-stubborn"));
  } finally {
    r.done();
  }
});

test("a folder that cannot be deleted is reported and the rest still goes", () => {
  const r = makeRepo();
  try {
    const held = r.add("agent-held", "held");
    const free = r.add("agent-free", "free");
    const plan = planPrune({ root: r.root, minAgeHours: 0, openBranches: new Set() });
    const logs: string[] = [];
    const realGit = (args: string[]): string => git(r.root, ...args);
    const isHeld = (p: string | undefined): boolean => p !== undefined && path.resolve(p) === path.resolve(held);
    const result = applyPlan(plan, {
      // Windows' lock, simulated: git fails on the held folder and so does deleting it.
      git: (args) => {
        if (args[1] === "remove" && isHeld(args.at(-1))) throw new Error("Permission denied");
        return realGit(args);
      },
      rm: (p) => {
        if (isHeld(p)) throw new Error("EBUSY: resource busy or locked");
        rmSync(p, { recursive: true, force: true });
      },
      log: (m) => logs.push(m),
    });
    assert.equal(result.stuck, 1);
    assert.equal(result.removed, 1);
    assert.ok(existsSync(held));
    assert.ok(!existsSync(free));
    assert.ok(logs.some((l) => l.includes("agent-held") && /could not delete .*EBUSY/.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /could not delete branch held/.test(l)), logs.join("\n"));
    // Its branch is still checked out there, so git refuses to delete it, which is reported too.
    assert.ok(localBranches(r.root).includes("held"));
    assert.ok(!localBranches(r.root).includes("free"));
  } finally {
    r.done();
  }
});
