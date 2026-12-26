/**
 * `gitStatus()` starts as few git processes as it can and still says what it
 * said when it started four each time (TV-120).
 *
 * The processes are counted by git itself, which logs each start to the file
 * `GIT_TRACE2_EVENT` names, and what is reported is compared with those four
 * commands, kept here as `fourCommands`. What they took for healthy or for no
 * repository, and is a fault since TV-141, is in git-status-faults.test.ts.
 */
import { strict as assert } from "node:assert";
import { ChildProcess, execFile, execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { promisify } from "node:util";

import { Vault, type GitStatus } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (dir: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd: dir, windowsHide: true })).stdout;

const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), "vault-git-status-"));

async function init(dir: string): Promise<string> {
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "core.autocrlf", "false");
  return dir;
}

const commitEmpty = (dir: string, subject: string) => git(dir, "commit", "-q", "--allow-empty", "-m", subject);

/** A vault with one project, whose last commit `gitStatus()` has already read. */
async function vaultIn(dir: string): Promise<Vault> {
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.gitStatus();
  return vault;
}

const vaultInOwnRepo = async () => vaultIn(await init(await tmpDir()));

/** A vault that is a folder of a larger repository. */
async function nestedVault(): Promise<{ vault: Vault; outer: string }> {
  const outer = await init(await tmpDir());
  return { vault: await vaultIn(path.join(outer, "tasks")), outer };
}

/** The same with nothing of the vault committed: git ignores no folder that it has files of. */
async function uncommittedNestedVault(): Promise<{ vault: Vault; outer: string }> {
  const outer = await init(await tmpDir());
  await commitEmpty(outer, "Notes");
  const vault = await Vault.init(path.join(outer, "tasks"), { git: true });
  await vault.gitStatus();
  return { vault, outer };
}

/** What the four commands `gitStatus()` used to run find for this folder. */
async function fourCommands(dir: string): Promise<Partial<GitStatus>> {
  await execFileAsync("git", ["--version"], { windowsHide: true });
  const top = await git(dir, "rev-parse", "--show-toplevel").catch(() => undefined);
  if (top === undefined) {
    return { gitAvailable: true, isRepo: false, repoRoot: undefined, ignored: false, lastCommit: undefined };
  }
  // By its real path: git calls one through a junction "outside repository".
  const real = await fs.realpath(dir);
  const ignored = await git(real, "check-ignore", "-q", real).then(() => true, () => false);
  const log = await git(dir, "log", "-1", "--format=%h%x00%s%x00%cI").catch(() => "");
  const [hash, subject = "", at = ""] = log.trim().split("\0");
  return {
    gitAvailable: true,
    isRepo: true,
    repoRoot: path.resolve(top.trim()),
    ignored,
    lastCommit: hash ? { hash, subject, at } : undefined,
  };
}

/** The arguments of each git that `run` started, without those git started itself. */
async function gitsStarted(run: () => Promise<unknown>): Promise<string[]> {
  const log = path.join(await tmpDir(), "trace");
  await fs.writeFile(log, "");
  process.env.GIT_TRACE2_EVENT = log;
  try {
    await run();
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const events = (await fs.readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return events
    .filter((e) => e.event === "start" && !e.sid.includes("/"))
    .map((e) => (e.argv as string[]).slice(1).join(" ").replace(/(^| )-c \S+/g, "").trim());
}

const TOP = "rev-parse --show-toplevel --show-prefix HEAD^{commit} HEAD^{tree}";
const LOG = "log -1 --format=%H%x00%h%x00%s%x00%cI";
/** For a vault one folder down in the larger repository. */
const ignoreCheck = (vault: Vault) => `check-ignore -q :(top)${path.basename(vault.root)}`;
/** What tells a branch without commits from one whose ref is lost. */
const isNew = async (vault: Vault) => {
  const ref = (await git(vault.root, "symbolic-ref", "HEAD")).trim();
  return ["symbolic-ref HEAD", `reflog exists ${ref}`];
};

/** Take a status, and check which gits it started and that it is what the four commands say. */
async function statusStarting(vault: Vault, expected: string[], fault?: RegExp): Promise<GitStatus> {
  let status!: GitStatus;
  const started = await gitsStarted(async () => (status = await vault.gitStatus()));
  assert.deepEqual(started.sort(), [...expected].sort());
  await assertAsBefore(vault, status, fault);
  return status;
}

/** `fault` is what is said on top of that, about what the four commands took for normal. */
async function assertAsBefore(vault: Vault, status: GitStatus, fault?: RegExp): Promise<void> {
  const found = await fourCommands(vault.root);
  if (fault) assert.match(status.fault ?? "", fault);
  // deepStrictEqual, so a field that is there as undefined has to stay there,
  // and `fault` may not be there at all where there is none.
  assert.deepStrictEqual(status, {
    enabled: true,
    ...found,
    lastError: status.lastError,
    ...(fault && { fault: status.fault }),
    healthy: Boolean(found.isRepo && !found.ignored && !status.lastError && !fault),
  });
}

/** Run `run` with each start of a git passed to `change`, which returns what to start instead. */
async function changingGit<T>(
  change: (args: string[], nth: number) => { file: string; args: string[] } | undefined,
  run: (children: ChildProcess[]) => Promise<T>,
): Promise<T> {
  type Spawn = (this: ChildProcess, options: { file: string; args: string[] }) => number;
  const proto = ChildProcess.prototype as unknown as { spawn: Spawn };
  const real = proto.spawn;
  const children: ChildProcess[] = [];
  const spawn = mock.method(proto, "spawn", function (this: ChildProcess, options: Parameters<Spawn>[0]) {
    children.push(this);
    return real.call(this, { ...options, ...change(options.args, children.length) });
  });
  try {
    return await run(children);
  } finally {
    spawn.mock.restore();
  }
}

const node = (script: string) => ({ file: process.execPath, args: ["node", "-e", script] });
/** What node reports on Windows for a git that another process ended. */
const ENDED = node("process.exit(1)");
const MISSING = { file: "git-that-is-not-here", args: ["git"] };

const NO_GIT = { enabled: true, gitAvailable: false, isRepo: false, ignored: false, healthy: false };

// ------------------------------------------------------------- how many start

test("an unchanged vault in its own repository starts one git", async () => {
  const vault = await vaultInOwnRepo();
  const status = await statusStarting(vault, [TOP]);
  assert.equal(status.lastCommit?.hash, (await git(vault.root, "rev-parse", "--short", "HEAD")).trim());
  assert.equal(status.healthy, true);
  await statusStarting(vault, [TOP]);
});

test("after a write of its own it starts two, without one waiting for the other", async () => {
  const vault = await vaultInOwnRepo();
  await vault.createItem({ project: "ACME", summary: "One" });
  const status = await statusStarting(vault, [TOP, LOG]);
  assert.equal(status.lastCommit?.subject, "Add ACME-1: One");
  await statusStarting(vault, [TOP]);

  await vault.addComment("ACME-1", "Said");
  await changingGit(() => undefined, async (children) => {
    const status = vault.gitStatus();
    assert.equal(children.length, 2, "both are running before either has answered");
    assert.equal((await status).lastCommit?.subject, "Comment on ACME-1");
  });
});

test("after a commit by another process it starts two", async () => {
  const vault = await vaultInOwnRepo();
  await commitEmpty(vault.root, "From elsewhere");
  const status = await statusStarting(vault, [TOP, LOG]);
  assert.equal(status.lastCommit?.subject, "From elsewhere");
  await statusStarting(vault, [TOP]);
});

test("a vault inside a larger repository asks about the ignore rules each time", async () => {
  const { vault, outer } = await nestedVault();
  const status = await statusStarting(vault, [TOP, ignoreCheck(vault)]);
  assert.notEqual(status.repoRoot, vault.root);
  assert.equal(status.healthy, true);
  await commitEmpty(outer, "Something else in the notes");
  await statusStarting(vault, [TOP, ignoreCheck(vault), LOG]);
  await vault.createItem({ project: "ACME", summary: "One" });
  await statusStarting(vault, [TOP, ignoreCheck(vault), LOG]);
  await statusStarting(vault, [TOP, ignoreCheck(vault)]);
});

test("a repository with no commits starts four, and is still a repository", async () => {
  const dir = await init(await tmpDir());
  const vault = await Vault.init(dir, { git: true });
  const status = await statusStarting(vault, [TOP, LOG, ...(await isNew(vault))]);
  assert.equal(status.isRepo, true);
  assert.ok(status.repoRoot);
  assert.equal(status.lastCommit, undefined);

  await fs.mkdir(path.join(dir, "tasks"));
  const nested = await Vault.init(path.join(dir, "tasks"), { git: true });
  const inside = await statusStarting(nested, [TOP, LOG, ignoreCheck(nested), ...(await isNew(nested))]);
  assert.equal(inside.repoRoot, status.repoRoot);
});

test("a folder in no repository starts one, also after a write that could not be committed", async () => {
  const vault = await vaultIn(await tmpDir());
  const status = await statusStarting(vault, [TOP]);
  assert.equal(status.isRepo, false);
  assert.ok(status.lastError);
  await vault.createItem({ project: "ACME", summary: "One" });
  await statusStarting(vault, [TOP]);
});

test("turning history on starts two at the next status, at once", async () => {
  const vault = await vaultInOwnRepo();
  await vault.turnOnHistory();
  await changingGit(() => undefined, async (children) => {
    const status = vault.gitStatus();
    assert.equal(children.length, 2);
    await assertAsBefore(vault, await status);
    assert.equal((await status).lastCommit?.subject, "Turn on history");
  });
});

// ---------------------------------------------- what changes while it is open

test("a repository made, removed or replaced shows up at the next status", async () => {
  const vault = await vaultIn(await tmpDir());
  const aside = path.join(await tmpDir(), "moved.git");
  assert.equal((await statusStarting(vault, [TOP])).isRepo, false);

  await init(vault.root);
  assert.equal((await statusStarting(vault, [TOP, LOG, ...(await isNew(vault))])).isRepo, true);
  await commitEmpty(vault.root, "First");
  assert.equal((await statusStarting(vault, [TOP, LOG])).lastCommit?.subject, "First");

  await fs.rename(path.join(vault.root, ".git"), aside);
  const gone = await statusStarting(vault, [TOP]);
  assert.equal(gone.isRepo, false);
  assert.equal(gone.lastCommit, undefined);

  await init(vault.root);
  assert.equal((await statusStarting(vault, [TOP, LOG, ...(await isNew(vault))])).lastCommit, undefined);
  await commitEmpty(vault.root, "In the new one");
  assert.equal((await statusStarting(vault, [TOP, LOG])).lastCommit?.subject, "In the new one");
});

test("the vault's own repository removed inside a larger one leaves it in the larger one", async () => {
  const { vault, outer } = await nestedVault();
  await init(vault.root);
  await commitEmpty(vault.root, "Its own");
  const own = await vault.gitStatus();
  await assertAsBefore(vault, own);
  assert.equal(own.lastCommit?.subject, "Its own");

  await fs.rename(path.join(vault.root, ".git"), path.join(await tmpDir(), "moved.git"));
  const status = await vault.gitStatus();
  await assertAsBefore(vault, status);
  assert.notEqual(status.repoRoot, own.repoRoot);
  assert.equal(status.lastCommit?.hash, (await git(outer, "rev-parse", "--short", "HEAD")).trim());
});

for (const rules of [".gitignore", ".git/info/exclude"]) {
  test(`an ignore rule added to the larger repository's ${rules}, and taken out, shows up`, async () => {
    const { vault, outer } = await uncommittedNestedVault();
    await fs.writeFile(path.join(outer, rules), "tasks/\n");
    const status = await statusStarting(vault, [TOP, ignoreCheck(vault)]);
    assert.equal(status.ignored, true);
    assert.equal(status.healthy, false);
    await fs.writeFile(path.join(outer, rules), "");
    assert.equal((await statusStarting(vault, [TOP, ignoreCheck(vault)])).ignored, false);
  });
}

test("a rule that covers everything does not make a vault in its own repository ignored", async () => {
  const vault = await vaultInOwnRepo();
  for (const rule of ["*", "**", "/*", "/", ".", "./", `${path.basename(vault.root)}/`]) {
    await fs.writeFile(path.join(vault.root, ".gitignore"), `${rule}\n`);
    assert.equal((await statusStarting(vault, [TOP])).ignored, false, rule);
  }
});

test("an amended, undone or switched commit shows up at the next status", async () => {
  const vault = await vaultInOwnRepo();
  await commitEmpty(vault.root, "Second");
  await vault.gitStatus();

  await git(vault.root, "commit", "-q", "--amend", "--allow-empty", "-m", "Second, amended");
  assert.equal((await statusStarting(vault, [TOP, LOG])).lastCommit?.subject, "Second, amended");
  await git(vault.root, "reset", "-q", "--soft", "HEAD~1");
  assert.equal((await statusStarting(vault, [TOP, LOG])).lastCommit?.subject, "Add project ACME");
  await git(vault.root, "switch", "-q", "--orphan", "empty");
  assert.equal((await statusStarting(vault, [TOP, LOG, ...(await isNew(vault))])).lastCommit, undefined);
});

test("a newest commit that git can no longer read is not reported from memory", async () => {
  const vault = await vaultInOwnRepo();
  const { lastCommit } = await vault.gitStatus();
  assert.ok(lastCommit);
  const hash = (await git(vault.root, "rev-parse", "HEAD")).trim();
  const object = path.join(vault.root, ".git", "objects", hash.slice(0, 2), hash.slice(2));
  const aside = path.join(await tmpDir(), "object");

  await fs.rename(object, aside);
  assert.equal((await statusStarting(vault, [TOP, LOG], /^fatal: bad object HEAD$/)).lastCommit, undefined);
  // Damaged rather than gone, which stops git before it repeats what it was asked.
  await fs.writeFile(object, "not a commit");
  const status = await statusStarting(vault, [TOP, LOG], /^fatal: loose object .* is corrupt$/);
  assert.equal(status.isRepo, true);
  assert.equal(status.lastCommit, undefined);

  await fs.rm(object);
  await fs.rename(aside, object);
  assert.deepEqual((await statusStarting(vault, [TOP])).lastCommit, lastCommit);
});

test("a subject outside ASCII comes back whole, also when it is remembered", async () => {
  const vault = await vaultInOwnRepo();
  await commitEmpty(vault.root, "Zażółć gęślą jaźń — 日本 🎉");
  for (const started of [[TOP, LOG], [TOP]]) {
    assert.equal((await statusStarting(vault, started)).lastCommit?.subject, "Zażółć gęślą jaźń — 日本 🎉");
  }
});

test("a vault opened through a link to its folder is reported as the folder itself is", async () => {
  const own = await vaultInOwnRepo();
  const { vault, outer } = await uncommittedNestedVault();
  const ignored = await uncommittedNestedVault();
  await fs.writeFile(path.join(ignored.outer, ".gitignore"), "tasks/\n");
  for (const [target, place] of [
    [own.root, await tmpDir()],
    [own.root, outer],
    [vault.root, await tmpDir()],
    [ignored.vault.root, await tmpDir()],
  ]) {
    const link = path.join(place, "link");
    await fs.symlink(target, link, "junction");
    const linked = await Vault.open(link, { git: true });
    // The second time from the commit it has kept.
    for (let i = 0; i < 2; i += 1) await assertAsBefore(linked, await linked.gitStatus());
  }
});

test("what a caller does to the last commit does not reach the next status", async () => {
  const vault = await vaultInOwnRepo();
  const first = await vault.gitStatus();
  first.lastCommit!.subject = "Changed by the caller";
  await statusStarting(vault, [TOP]);
});

// ------------------------------------------------------- a git that goes wrong

test("without git, or with one that always fails, the answer is that there is no git", async () => {
  const vault = await vaultInOwnRepo();
  await vault.createItem({ project: "ACME", summary: "One" });
  for (const how of [MISSING, ENDED]) {
    assert.deepStrictEqual(await changingGit(() => how, () => vault.gitStatus()), NO_GIT);
  }
  await statusStarting(vault, [TOP, LOG]);
});

test("a vault whose folder is gone is in no repository, and git is there", async () => {
  const vault = await vaultInOwnRepo();
  await fs.rename(vault.root, path.join(await tmpDir(), "moved"));
  await assertAsBefore(vault, await vault.gitStatus(), /^there is no folder at /);
});

test("a first git that was killed or did not start is not taken for no repository", async () => {
  const vault = await vaultInOwnRepo();
  for (const how of [MISSING, ENDED]) {
    const status = await changingGit((_, nth) => (nth === 1 ? how : undefined), () => vault.gitStatus());
    await assertAsBefore(vault, status);
    assert.equal(status.isRepo, true);
  }
});

test("a last commit that was read too early, or not at all, is read again", async () => {
  const vault = await vaultInOwnRepo();
  // Another process commits just after the early read, which sees the one before.
  const tooEarly = (args: string[]) => ({ file: "git", args: [...args, "HEAD~1"] });
  for (const early of [tooEarly, () => ENDED, () => MISSING]) {
    await vault.createItem({ project: "ACME", summary: "One more" });
    const status = await changingGit(
      (args, nth) => {
        if (nth !== 1) return undefined;
        assert.ok(args.includes("log"), "the early read is started first");
        return early(args);
      },
      () => vault.gitStatus(),
    );
    await assertAsBefore(vault, status);
  }
});

/** Run a status with every git of this command started as `how` says, or only the first of them. */
const statusWith = (vault: Vault, command: string, how: typeof MISSING, times = Infinity) => {
  let seen = 0;
  return changingGit((args) => (args.includes(command) && (seen += 1) <= times ? how : undefined), () => vault.gitStatus());
};

test("a later git that was killed once is asked again, and is no fault", async () => {
  const vault = await vaultInOwnRepo();
  for (const how of [MISSING, ENDED]) {
    await commitEmpty(vault.root, "From elsewhere");
    await assertAsBefore(vault, await statusWith(vault, "log", how, 1));
  }
  // An `ENDED` one cannot be told from git saying "not ignored".
  const { vault: ignored, outer } = await uncommittedNestedVault();
  await fs.writeFile(path.join(outer, ".gitignore"), "tasks/\n");
  const status = await statusWith(ignored, "check-ignore", MISSING, 1);
  assert.equal(status.ignored, true);
  await assertAsBefore(ignored, status);

  const empty = await Vault.init(await init(await tmpDir()), { git: true });
  await assertAsBefore(empty, await statusWith(empty, "symbolic-ref", ENDED, 1));
});

test("a later git that fails twice is a fault, and one that is gone by then is no git", async () => {
  const vault = await vaultInOwnRepo();
  const unread = /^git exited with code 1 and gave no reason$/;
  const top = await statusWith(vault, "rev-parse", ENDED);
  assert.match(top.fault ?? "", unread);
  assert.equal(top.gitAvailable, true);
  assert.equal(top.healthy, false);

  await commitEmpty(vault.root, "From elsewhere");
  const log = await statusWith(vault, "log", ENDED);
  assert.match(log.fault ?? "", unread);
  assert.equal(log.isRepo, true);
  assert.equal(log.healthy, false);

  assert.deepStrictEqual(await statusWith(vault, "log", MISSING), NO_GIT);
  await statusStarting(vault, [TOP, LOG]);

  const { vault: nested } = await uncommittedNestedVault();
  const fatal = node("console.error('fatal: no rules today'); process.exit(128)");
  const rules = await statusWith(nested, "check-ignore", fatal);
  assert.equal(rules.fault, "fatal: no rules today");
  assert.equal(rules.ignored, false);
  assert.equal(rules.healthy, false);
});

test("a first commit that lands during a status is reported, and is no lost branch", async () => {
  const vault = await Vault.init(await init(await tmpDir()), { git: true });
  let landed = false;
  const status = await changingGit(
    (args) => {
      // `git log` has said by now that there are no commits.
      if (args.includes("symbolic-ref") && !landed) {
        landed = true;
        execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "First"], { cwd: vault.root, windowsHide: true });
      }
      return undefined;
    },
    () => vault.gitStatus(),
  );
  assert.ok(landed);
  await assertAsBefore(vault, status);
  assert.equal(status.lastCommit?.subject, "First");
});

test("a tree that only the first git could not read is no fault", async () => {
  const vault = await vaultInOwnRepo();
  const root = vault.root.replaceAll("\\", "/");
  const head = (await git(vault.root, "rev-parse", "HEAD")).trim();
  const partly = node(`console.log(${JSON.stringify(`${root}\n\n${head}\nHEAD^{tree}`)}); process.exit(128)`);
  const status = await statusWith(vault, "rev-parse", partly);
  assert.equal("fault" in status, false);
  assert.equal(status.healthy, true);
});

test("no git is still running when a status is returned", async () => {
  const slow = node("setTimeout(() => {}, 700)");
  const aside = path.join(await tmpDir(), "moved.git");
  const vault = await vaultInOwnRepo();
  const statusWithSlowLog = async (others?: typeof MISSING) => {
    await changingGit(
      (args) => (args.includes("log") ? slow : others),
      async (children) => {
        await vault.gitStatus();
        assert.ok(children.length > 1);
        for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null);
      },
    );
  };
  await vault.createItem({ project: "ACME", summary: "One" });
  await statusWithSlowLog(MISSING);
  await vault.createItem({ project: "ACME", summary: "Two" });
  await fs.rename(path.join(vault.root, ".git"), aside);
  await statusWithSlowLog();
});
