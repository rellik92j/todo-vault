/**
 * Lists, and with --delete removes, the agent worktrees under `.claude/worktrees/`
 * whose work is already merged.
 *
 *   npm run prune-worktrees                    dry run: keep or remove, with a reason, for everything; changes nothing
 *   npm run prune-worktrees -- --delete        removes what the dry run lists as remove
 *
 * Every agent run gets a worktree with its own node_modules (about 190 MB), and
 * they piled up: some never removed, many deregistered by `git worktree remove`
 * but left on disk because Windows (VS Code's file watcher) blocked the final
 * rmdir. Ported from SessionsAI's scripts/prune-worktrees.mjs (SA 5447ee4,
 * 14ba9a7), with origin/main as the only merged branch since this repo has no
 * dev. HELP below is the user-facing statement of the rules.
 *
 * Run it from the main checkout or any worktree of it: it finds the main
 * checkout through `git worktree list`, and keeps the worktree it runs in.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { isMain } from "./shared.mjs";

export const HELP = `Usage: npm run prune-worktrees [-- options]

Lists every worktree and stray folder under .claude/worktrees/ in the main
checkout with keep or remove and the reason. Changes nothing unless --delete.

Options:
  --delete            remove what the dry run lists as remove
  --no-fetch          skip \`git fetch --prune origin\`
  --no-gh             skip the open-PR check (every branch then counts as having no PR)
  --min-age-hours N   keep anything changed within N hours (default 6)
  --help              print this

A worktree is kept when it is locked (a running agent's worktree is), is the
one this runs in, has uncommitted changes or untracked files that are not
gitignored (node_modules alone does not keep it), changed within
--min-age-hours, is on a branch with an open PR, or has non-merge commits that
are on no remote and whose subjects are not in origin/main.

Nothing outside .claude/worktrees/ is removed. The one exception is
\`git worktree prune\`, run when a removal falls back to deleting the folder:
it drops every registration whose folder is already gone, wherever it was.

Local branches are deleted only when nothing on them is unpushed and
unmerged: the branch a removed worktree held, and any worktree-agent-* branch.
A running agent usually switches off its worktree-agent-* branch to a named
one, so that branch is listed as removable while the agent runs. Nothing has
it checked out, so deleting it is harmless.

The age check reads the folder, its index file and its HEAD reflog. This
script runs git status with --no-optional-locks, so it does not refresh any
index itself, but other git commands do (an editor's git integration, say).
A stale worktree touched that way between the dry run and --delete counts as
recently changed and is kept. That only errs toward keeping.

On Windows \`git worktree remove\` fails on long node_modules paths, so a
failed removal deletes the folder and runs \`git worktree prune\`. A folder
that still cannot be deleted (a file held open) is reported and skipped.`;

type Run = (args: string[]) => string;

function gitIn(cwd: string): Run {
  return (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
}

const norm = (p: string): string => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split("\n")[0]!;

export type Worktree = { path: string; head?: string; branch?: string; locked: boolean; prunable: boolean };

/** Parses `git worktree list --porcelain`. */
export function parseWorktrees(text: string): Worktree[] {
  const out: Worktree[] = [];
  let cur: Worktree | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), locked: false, prunable: false };
      out.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line === "locked" || line.startsWith("locked ")) cur.locked = true;
    else if (line === "prunable" || line.startsWith("prunable ")) cur.prunable = true;
  }
  return out;
}

/** Subject lines of every non-merge commit reachable from origin/main. */
function mergedSubjects(git: Run): Set<string> {
  try {
    git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]);
  } catch {
    return new Set();
  }
  return new Set(git(["log", "--no-merges", "--format=%s", "refs/remotes/origin/main"]).split(/\r?\n/).filter(Boolean));
}

/**
 * Subjects of the non-merge commits of `rev` that are on no remote and whose
 * subjects are not on origin/main. Merge commits are ignored, so a test merge
 * of main into a branch does not hold it back; subjects rather than SHAs, so a
 * rebased copy of merged work does not either.
 */
function unmergedLocalCommits(git: Run, rev: string, merged: Set<string>): string[] {
  return git(["rev-list", "--no-merges", "--format=%s", rev, "--not", "--remotes"])
    .split(/\r?\n/)
    .filter((l) => l && !/^commit [0-9a-f]{40,64}$/.test(l))
    .filter((s) => !merged.has(s));
}

/** Branches with an open PR. Throws rather than guessing, since "no PRs" would mark more for removal. */
export function openPrBranches(root: string): Set<string> {
  let json: string;
  try {
    json = execFileSync("gh", ["pr", "list", "--state", "open", "--limit", "500", "--json", "headRefName"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    throw new Error(`gh pr list failed (${firstLine(e)}); fix gh, or pass --no-gh to skip the open-PR check`);
  }
  return new Set((JSON.parse(json) as { headRefName: string }[]).map((p) => p.headRefName));
}

/** The newest of the folder's mtime, its index file's mtime and its HEAD reflog entry, in ms. */
function lastChange(wtPath: string): number {
  const times = [statSync(wtPath).mtimeMs];
  const git = gitIn(wtPath);
  try {
    const gitDir = git(["rev-parse", "--absolute-git-dir"]).trim();
    try {
      times.push(statSync(path.join(gitDir, "index")).mtimeMs);
    } catch {
      // A worktree with no index yet has nothing to add.
    }
    const ct = git(["log", "-g", "-1", "--format=%ct", "HEAD"]).trim();
    if (ct) times.push(Number(ct) * 1000);
  } catch {
    // The folder's own mtime still stands.
  }
  return Math.max(...times);
}

export type Action = "keep" | "remove";
export type WorktreeEntry = { kind: "worktree"; path: string; branch?: string; action: Action; reason: string };
export type StrayEntry = { kind: "folder" | "file" | "link"; path: string; action: Action; reason: string };
export type BranchEntry = { kind: "branch"; name: string; action: Action; reason: string };
export type Plan = {
  root: string;
  /** The main checkout, as git spells it (long form, even when root was given as an 8.3 short path). */
  main: string;
  dir: string;
  worktrees: WorktreeEntry[];
  strays: StrayEntry[];
  branches: BranchEntry[];
};

export type PlanOptions = {
  /** Any checkout of the repo; git commands run here. */
  root: string;
  /** The worktree the script runs in, which is always kept. */
  cwd?: string;
  fetch?: boolean;
  minAgeHours?: number;
  now?: number;
  openBranches?: Set<string> | (() => Set<string>);
};

const hoursAgo = (ms: number): string => `changed ${(ms / 3_600_000).toFixed(1)} h ago`;

/** Decides what to keep and what to remove. Changes nothing (a fetch aside). */
export function planPrune(opts: PlanOptions): Plan {
  const git = gitIn(opts.root);
  if (opts.fetch !== false) git(["fetch", "--prune", "origin"]);
  const all = parseWorktrees(git(["worktree", "list", "--porcelain"]));
  const main = all[0];
  if (!main) throw new Error("git worktree list returned nothing");
  const dir = path.join(main.path, ".claude", "worktrees");
  const open = typeof opts.openBranches === "function" ? opts.openBranches() : (opts.openBranches ?? new Set<string>());
  const merged = mergedSubjects(git);
  const minAgeHours = opts.minAgeHours ?? 6;
  const minAgeMs = minAgeHours * 3_600_000;
  const now = opts.now ?? Date.now();
  const here = opts.cwd ? norm(gitIn(opts.cwd)(["rev-parse", "--show-toplevel"]).trim()) : "";
  const inDir = (p: string): boolean => norm(p).startsWith(norm(dir) + "/");
  const young = `within --min-age-hours ${minAgeHours}`;

  const worktrees: WorktreeEntry[] = [];
  for (const wt of all.slice(1).filter((w) => inDir(w.path))) {
    const item: WorktreeEntry = { kind: "worktree", path: wt.path, branch: wt.branch, action: "keep", reason: "" };
    worktrees.push(item);
    if (wt.locked) {
      item.reason = "locked, so an agent is running in it";
      continue;
    }
    if (wt.prunable || !existsSync(wt.path)) {
      item.action = "remove";
      item.reason = "folder is already gone, only the registration is left";
      continue;
    }
    if (norm(wt.path) === here) {
      item.reason = "it is the worktree this script is running in";
      continue;
    }
    try {
      // Times first. --no-optional-locks stops git status refreshing the index,
      // which would otherwise make the next run see every worktree as new.
      const changedAt = lastChange(wt.path);
      if (gitIn(wt.path)(["--no-optional-locks", "status", "--porcelain"]).trim()) {
        item.reason = "uncommitted changes, or untracked files that are not gitignored";
        continue;
      }
      const ageMs = now - changedAt;
      if (ageMs < minAgeMs) {
        item.reason = `${hoursAgo(ageMs)}, ${young}`;
        continue;
      }
      if (wt.branch && open.has(wt.branch)) {
        item.reason = `open PR on ${wt.branch}`;
        continue;
      }
      const unmerged = unmergedLocalCommits(gitIn(wt.path), "HEAD", merged);
      if (unmerged.length) {
        item.reason = `${unmerged.length} unpushed commit(s) not on origin/main, e.g. "${unmerged[0]}"`;
        continue;
      }
      item.action = "remove";
      item.reason = "clean, no open PR, nothing unpushed and unmerged";
    } catch (e) {
      item.reason = `could not inspect it (${firstLine(e)})`;
    }
  }

  // Folders, files and links under .claude/worktrees/ that git does not know as worktrees.
  const known = new Set(all.map((w) => norm(w.path)));
  const strays: StrayEntry[] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (known.has(norm(full))) continue;
      const st = lstatSync(full);
      const kind = st.isSymbolicLink() ? "link" : st.isDirectory() ? "folder" : "file";
      const ageMs = now - st.mtimeMs;
      strays.push(
        ageMs < minAgeMs
          ? { kind, path: full, action: "keep", reason: `${hoursAgo(ageMs)}, ${young}` }
          : {
              kind,
              path: full,
              action: "remove",
              reason: kind === "folder" ? "folder git does not track as a worktree" : `stray ${kind}`,
            },
      );
    }
  }

  // Local branches that may go: those the removed worktrees held, and worktree-agent-* branches.
  const keptBranches = new Set<string>();
  for (const w of all) {
    if (!w.branch) continue;
    const entry = worktrees.find((x) => norm(x.path) === norm(w.path));
    if (!entry || entry.action === "keep") keptBranches.add(w.branch);
  }
  const heldByRemoved = new Set(worktrees.filter((w) => w.action === "remove" && w.branch).map((w) => w.branch!));
  const wanted = new Set(heldByRemoved);
  for (const b of git(["for-each-ref", "--format=%(refname:short)", "refs/heads/worktree-agent-*"]).split(/\r?\n/)) {
    if (b) wanted.add(b);
  }
  const branches: BranchEntry[] = [];
  for (const b of [...wanted].sort()) {
    const item: BranchEntry = { kind: "branch", name: b, action: "keep", reason: "" };
    branches.push(item);
    if (keptBranches.has(b)) {
      item.reason = "checked out in a worktree that is kept";
    } else if (open.has(b)) {
      item.reason = "open PR";
    } else {
      try {
        const unmerged = unmergedLocalCommits(git, `refs/heads/${b}`, merged);
        if (unmerged.length) {
          item.reason = `${unmerged.length} commit(s) not on a remote or origin/main`;
        } else {
          item.action = "remove";
          item.reason = heldByRemoved.has(b)
            ? "held by a worktree being removed; no open PR, every commit is on a remote or merged"
            : "not checked out in any worktree (a running agent may have switched off it, which is harmless); no open PR, every commit is on a remote or merged";
        }
      } catch {
        item.reason = "could not inspect it";
      }
    }
  }
  return { root: opts.root, main: main.path, dir, worktrees, strays, branches };
}

export type Remover = (p: string) => void;
const rmFolder: Remover = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });

/**
 * Removes one worktree. Falls back to deleting the folder and pruning, which
 * Windows needs: `git worktree remove` fails on long node_modules paths, and
 * can deregister the worktree yet leave a folder a file watcher holds open.
 * Returns how it went; "stuck" means the folder is still there.
 */
export function removeWorktree(wtPath: string, git: Run, rm: Remover = rmFolder): { how: "git" | "folder" | "stuck"; error?: string } {
  let usedGit = true;
  try {
    git(["worktree", "remove", "--force", wtPath]);
  } catch {
    usedGit = false;
  }
  if (usedGit && !existsSync(wtPath)) return { how: "git" };
  let error: string | undefined;
  try {
    rm(wtPath);
  } catch (e) {
    error = firstLine(e);
  }
  try {
    git(["worktree", "prune"]);
  } catch {
    // Nothing left to prune is not a failure.
  }
  return existsSync(wtPath) ? { how: "stuck", error: error ?? "the folder is still there" } : { how: "folder" };
}

export type Applied = { removed: number; stuck: number; branchesDeleted: number };

/** Carries out a plan from planPrune. Only entries marked remove are touched. */
export function applyPlan(plan: Plan, hooks: { git?: Run; rm?: Remover; log?: (m: string) => void } = {}): Applied {
  const git = hooks.git ?? gitIn(plan.root);
  const rm = hooks.rm ?? rmFolder;
  const log = hooks.log ?? (() => {});
  let removed = 0;
  let stuck = 0;
  for (const w of plan.worktrees.filter((x) => x.action === "remove")) {
    if (!existsSync(w.path)) {
      git(["worktree", "prune"]);
      log(`pruned ${w.path}`);
      removed++;
      continue;
    }
    const r = removeWorktree(w.path, git, rm);
    if (r.how === "stuck") {
      log(`could not delete ${w.path} (${r.error}); close whatever holds it open and run again`);
      stuck++;
    } else {
      log(`removed ${w.path}${r.how === "folder" ? " (folder deleted, then git worktree prune)" : ""}`);
      removed++;
    }
  }
  for (const s of plan.strays.filter((x) => x.action === "remove")) {
    try {
      rm(s.path);
    } catch (e) {
      log(`could not delete ${s.path} (${firstLine(e)}); close whatever holds it open and run again`);
      stuck++;
      continue;
    }
    if (existsSync(s.path)) {
      log(`could not delete ${s.path} (it is still there); close whatever holds it open and run again`);
      stuck++;
    } else {
      log(`deleted ${s.path}`);
      removed++;
    }
  }
  let branchesDeleted = 0;
  for (const b of plan.branches.filter((x) => x.action === "remove")) {
    try {
      git(["branch", "-D", b.name]);
      branchesDeleted++;
      log(`deleted branch ${b.name}`);
    } catch (e) {
      log(`could not delete branch ${b.name}: ${firstLine(e)}`);
    }
  }
  return { removed, stuck, branchesDeleted };
}

export function formatPlan(plan: Plan): string[] {
  const rel = (p: string): string => path.relative(plan.main, p).replace(/\\/g, "/") || ".";
  return [
    ...plan.worktrees.map((w) => `${w.action.padEnd(6)} worktree ${rel(w.path)}${w.branch ? ` [${w.branch}]` : ""}: ${w.reason}`),
    ...plan.strays.map((s) => `${s.action.padEnd(6)} ${s.kind} ${rel(s.path)}: ${s.reason}`),
    ...plan.branches.map((b) => `${b.action.padEnd(6)} branch ${b.name}: ${b.reason}`),
  ];
}

export type Args = { delete: boolean; fetch: boolean; gh: boolean; minAgeHours: number; help: boolean };

export function parseArgs(argv: string[]): Args {
  const args: Args = { delete: false, fetch: true, gh: true, minAgeHours: 6, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--delete") args.delete = true;
    else if (a === "--no-fetch") args.fetch = false;
    else if (a === "--no-gh") args.gh = false;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--min-age-hours") {
      const n = Number(argv[++i]);
      if (argv[i] === undefined || argv[i] === "" || !Number.isFinite(n) || n < 0) {
        throw new Error("--min-age-hours needs a number of hours, 0 or more");
      }
      args.minAgeHours = n;
    } else throw new Error(`unknown option ${a}; see --help`);
  }
  return args;
}

/** The whole command, minus process handling. Returns the lines it printed. */
export function run(
  argv: string[],
  root: string,
  deps: { openBranches?: (root: string) => Set<string>; log?: (m: string) => void } = {},
): string[] {
  const lines: string[] = [];
  const log = (m: string): void => {
    lines.push(m);
    deps.log?.(m);
  };
  const args = parseArgs(argv);
  if (args.help) {
    log(HELP);
    return lines;
  }
  const gh = deps.openBranches ?? openPrBranches;
  const plan = planPrune({
    root,
    cwd: root,
    fetch: args.fetch,
    minAgeHours: args.minAgeHours,
    openBranches: args.gh ? () => gh(root) : new Set(),
  });
  for (const l of formatPlan(plan)) log(l);
  const rm = plan.worktrees.filter((w) => w.action === "remove").length + plan.strays.filter((s) => s.action === "remove").length;
  const keep = plan.worktrees.filter((w) => w.action === "keep").length + plan.strays.filter((s) => s.action === "keep").length;
  const br = plan.branches.filter((b) => b.action === "remove").length;
  if (!args.delete) {
    log(`\nDry run: ${rm} to remove, ${keep} to keep, ${br} local branch(es) to delete. Add --delete to do it.`);
    return lines;
  }
  const r = applyPlan(plan, { log });
  log(
    `\nRemoved ${r.removed} worktree(s), folder(s) and file(s), could not delete ${r.stuck}, deleted ${r.branchesDeleted} branch(es), kept ${keep}.`,
  );
  return lines;
}

if (isMain(import.meta.url)) {
  try {
    run(process.argv.slice(2), process.cwd(), { log: (m) => console.log(m) });
  } catch (e) {
    console.error(firstLine(e));
    process.exit(1);
  }
}
