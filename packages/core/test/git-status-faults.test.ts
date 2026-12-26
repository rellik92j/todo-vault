/**
 * `gitStatus()` says why git cannot read a repository, and `turnOnHistory()`
 * leaves such a one alone (TV-141). Both used to take a refused repository for
 * none at all, and a damaged one for a healthy one without commits.
 *
 * How many processes this takes, and a git that is killed, are in
 * git-status.test.ts.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Vault, VaultError, type GitStatus } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (dir: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd: dir, windowsHide: true })).stdout.trim();

const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), "vault-git-faults-"));

// No `safe.directory` or `user.name` of this machine may change what is tested.
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = path.join(await tmpDir(), "gitconfig");
await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, "");

async function init(dir: string): Promise<string> {
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "core.autocrlf", "false");
  // So that every object stays a file of its own, to be damaged by itself.
  await git(dir, "config", "gc.auto", "0");
  await git(dir, "config", "maintenance.auto", "false");
  return dir;
}

/** A vault in its own repository, with three commits, whose last one has been read. */
async function gitVault(): Promise<Vault> {
  const vault = await Vault.init(await init(await tmpDir()), { git: true });
  await vault.createProject({ key: "SA", name: "Sessions" });
  await vault.createItem({ project: "SA", summary: "Recorded" });
  await vault.addComment("SA-1", "Said");
  assertHealthy(await vault.gitStatus());
  return vault;
}

const inGit = (vault: Vault, ...parts: string[]) => path.join(vault.root, ".git", ...parts);

function assertHealthy(status: GitStatus): void {
  assert.equal("fault" in status, false, status.fault);
  assert.equal(status.healthy, true);
}

/** Undoes the damage. */
type Mend = () => Promise<unknown>;

interface Damage {
  name: string;
  reason: RegExp;
  damage: (vault: Vault) => Promise<Mend>;
}

/** Put `content` where a file was, or nothing, or let `change` do it. */
async function replace(file: string, content?: string): Promise<Mend> {
  const aside = path.join(await tmpDir(), "aside");
  await fs.rename(file, aside);
  if (content !== undefined) await fs.writeFile(file, content);
  return async () => {
    await fs.rm(file, { recursive: true, force: true });
    await fs.rename(aside, file);
  };
}

async function replaceObject(vault: Vault, name: string, content?: string): Promise<Mend> {
  const hash = await git(vault.root, "rev-parse", name);
  return replace(inGit(vault, "objects", hash.slice(0, 2), hash.slice(2)), content);
}

const branchRef = async (vault: Vault) => inGit(vault, await git(vault.root, "symbolic-ref", "HEAD"));

const NOT_ACCEPTED = /^git does not accept the \.git in the vault's folder \(fatal: not a git repository \(or any /;

/** git reads nothing at all of these. */
const REFUSED: Damage[] = [
  {
    name: "a repository of another owner",
    reason: /^fatal: detected dubious ownership in repository at /,
    damage: async () => {
      process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
      return async () => delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    },
  },
  {
    name: "a bad line in .git/config",
    reason: /^fatal: bad config line \d+ in file /,
    damage: async (vault) => replace(inGit(vault, "config"), "[bad\n"),
  },
  { name: "no .git/HEAD", reason: NOT_ACCEPTED, damage: async (vault) => replace(inGit(vault, "HEAD")) },
  {
    name: "an empty .git folder",
    reason: NOT_ACCEPTED,
    damage: async (vault) => {
      const mend = await replace(inGit(vault));
      await fs.mkdir(inGit(vault));
      return mend;
    },
  },
  {
    name: "a .git file that points nowhere",
    reason: /^fatal: /,
    damage: async (vault) => replace(inGit(vault), "gitdir: /nowhere/at/all\n"),
  },
];

/** git reads everything here but the status needs a work tree, so `history()` works. */
const BARE: Damage = {
  name: "core.bare in the vault's own repository",
  reason: /^fatal: this operation must be run in a work tree$/,
  damage: async (vault) => {
    await git(vault.root, "config", "core.bare", "true");
    return () => git(vault.root, "config", "core.bare", "false");
  },
};

const LOST_REF: Damage = {
  name: "a branch whose ref is lost",
  reason: /^there have been commits on the branch .*, but git can no longer find the newest one$/,
  damage: async (vault) => replace(await branchRef(vault)),
};

const COMMIT_GONE: Damage = {
  name: "a newest commit that is gone",
  reason: /^fatal: bad object HEAD$/,
  damage: async (vault) => replaceObject(vault, "HEAD"),
};

/** The repository is found, and its newest commit cannot be read. */
const DAMAGED: Damage[] = [
  {
    name: "a branch ref that is garbage",
    reason: /^fatal: your current branch appears to be broken$/,
    damage: async (vault) => replace(await branchRef(vault), "garbage\n"),
  },
  {
    name: "a branch ref to a commit that is not there",
    reason: /^fatal: bad object HEAD$/,
    damage: async (vault) => replace(await branchRef(vault), `${"12".repeat(20)}\n`),
  },
  LOST_REF,
  COMMIT_GONE,
  {
    name: "a newest commit that is damaged",
    reason: /^fatal: loose object [0-9a-f]+ .* is corrupt$/,
    damage: async (vault) => replaceObject(vault, "HEAD", "not a commit"),
  },
];

/** The newest commit can be read, and its files cannot. `git log` does not notice. */
const NO_FILES: Damage[] = [
  {
    name: "a tree of the newest commit that is gone",
    reason: /^fatal: not a tree object$/,
    damage: async (vault) => replaceObject(vault, "HEAD^{tree}"),
  },
  {
    name: "a tree of the newest commit that is damaged",
    reason: /^fatal: loose object [0-9a-f]+ .* is corrupt$/,
    damage: async (vault) => replaceObject(vault, "HEAD^{tree}", "not a tree"),
  },
];

function assertFault(status: GitStatus, reason: RegExp, isRepo: boolean): void {
  assert.match(status.fault ?? "", reason);
  assert.equal(status.healthy, false);
  assert.equal(status.gitAvailable, true);
  assert.equal(status.isRepo, isRepo);
  assert.equal(status.repoRoot !== undefined, isRepo);
  assert.equal(status.lastError, undefined, "that is about the last commit, not about the repository");
}

/** Every file of the vault and its repository, with what is in it. */
async function everyFile(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  const listed = entries.map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    const content = entry.isFile() ? createHash("sha1").update(await fs.readFile(file)).digest("hex") : "";
    return `${path.relative(root, file)} ${content}`;
  });
  return (await Promise.all(listed)).sort();
}

// ------------------------------------------------------------- what is a fault

for (const { name, reason, damage } of [...REFUSED, BARE, ...DAMAGED, ...NO_FILES]) {
  const isRepo = [...DAMAGED, ...NO_FILES].some((d) => d.name === name);
  const isRead = NO_FILES.some((d) => d.name === name);

  test(`${name} is a fault, in an open vault and a reopened one, until it is mended`, async () => {
    const vault = await gitVault();
    const { lastCommit } = await vault.gitStatus();
    const mend = await damage(vault);
    try {
      for (const opened of [vault, await Vault.open(vault.root, { git: true })]) {
        const status = await opened.gitStatus();
        assertFault(status, reason, isRepo);
        assert.deepEqual(status.lastCommit, isRead ? lastCommit : undefined);
        assert.deepEqual(await opened.gitStatus(), status, "the same at every status");
        if (isRead || name === BARE.name) continue;
        await assert.rejects(opened.history(), {
          message: `This vault's history could not be read: ${status.fault}`,
        });
      }
    } finally {
      await mend();
    }
    const mended = await vault.gitStatus();
    assertHealthy(mended);
    assert.deepEqual(mended.lastCommit, lastCommit);
  });
}

test("a parent of the newest commit that is gone is a fault once the vault is opened again", async () => {
  const vault = await gitVault();
  const mend = await replaceObject(vault, "HEAD~1");
  // Seen late in an open vault, which has no reason to read that commit again.
  assert.equal((await vault.gitStatus()).lastCommit?.subject, "Comment on SA-1");

  const reopened = await Vault.open(vault.root, { git: true });
  const status = await reopened.gitStatus();
  assertFault(status, /^(fatal|error): /, true);
  assert.equal(status.lastCommit, undefined);
  await mend();
  assertHealthy(await reopened.gitStatus());
});

test("a larger repository that git refuses is a fault of the vault in it", async () => {
  const outer = await init(await tmpDir());
  const vault = await Vault.init(path.join(outer, "tasks"), { git: true });
  const mend = await replace(path.join(outer, ".git", "config"), "[bad\n");
  assertFault(await vault.gitStatus(), /^fatal: bad config line /, false);
  await mend();
  assertHealthy(await vault.gitStatus());
});

test("a vault folder that is gone is a fault, and not one without a repository", async () => {
  const vault = await gitVault();
  await fs.rename(vault.root, path.join(await tmpDir(), "moved"));
  assertFault(await vault.gitStatus(), /^there is no folder at /, false);
  await assert.rejects(vault.turnOnHistory(), /History could not be turned on: .*there is no folder at /);
});

// --------------------------------------------------------------- what is not

test("no repository, and no commits, are no fault", async () => {
  const none = await (await Vault.init(await tmpDir(), { git: true })).gitStatus();
  assert.equal("fault" in none, false);
  assert.equal(none.isRepo, false);

  const dir = await init(await tmpDir());
  const vault = await Vault.init(dir, { git: true });
  const empty = await vault.gitStatus();
  assertHealthy(empty);
  assert.equal(empty.lastCommit, undefined);

  await vault.createProject({ key: "SA", name: "Sessions" });
  assertHealthy(await vault.gitStatus());
  assertHealthy(await (await Vault.open(dir, { git: true })).gitStatus());
  await git(dir, "switch", "-q", "--orphan", "fresh");
  await fs.mkdir(path.join(dir, "items"), { recursive: true });
  const orphan = await (await Vault.open(dir, { git: true })).gitStatus();
  assertHealthy(orphan);
  assert.equal(orphan.lastCommit, undefined);
});

test("a vault in a folder of a bare repository is in none, and gets its own", async () => {
  // Worktrees beside the repository they share, and the vault beside them.
  const project = await tmpDir();
  await git(project, "init", "-q", "--bare", ".bare");
  await fs.writeFile(path.join(project, ".git"), "gitdir: ./.bare\n");
  const larger = await init(await tmpDir());
  await git(larger, "commit", "-q", "--allow-empty", "-m", "Notes");
  await git(larger, "config", "core.bare", "true");

  for (const outer of [project, larger]) {
    const vault = await Vault.init(path.join(outer, "tasks"), { git: true });
    const status = await vault.gitStatus();
    assert.equal("fault" in status, false, status.fault);
    assert.equal(status.gitAvailable, true);
    assert.equal(status.isRepo, false);
    const identity = { name: "A", email: "a@example.com" };
    assert.equal((await vault.turnOnHistory({ identity })).outcome, "done");
    const own = await vault.gitStatus();
    assertHealthy(own);
    assert.equal(path.basename(own.repoRoot ?? ""), "tasks");
  }
});

test("a shallow clone, a merge and a linked worktree are no fault", async () => {
  const vault = await gitVault();
  const branch = await git(vault.root, "branch", "--show-current");
  await git(vault.root, "switch", "-q", "-c", "side", "HEAD~1");
  await git(vault.root, "commit", "-q", "--allow-empty", "-m", "Beside it");
  await git(vault.root, "switch", "-q", branch);
  await git(vault.root, "merge", "-q", "--no-ff", "-m", "Merged", "side");

  const shallow = path.join(await tmpDir(), "shallow");
  await git(vault.root, "clone", "-q", "--depth", "1", `file://${vault.root.replaceAll("\\", "/")}`, shallow);
  const linked = path.join(await tmpDir(), "linked");
  await git(vault.root, "worktree", "add", "-q", "--detach", linked);

  for (const root of [vault.root, shallow, linked]) {
    const status = await (await Vault.open(root, { git: true })).gitStatus();
    assertHealthy(status);
    assert.equal(status.lastCommit?.subject, "Merged", root);
  }
});

// ------------------------------------------------------------ turnOnHistory()

for (const { name, reason, damage } of [...REFUSED, BARE, LOST_REF, COMMIT_GONE]) {
  test(`turning history on over ${name} is refused, and changes nothing`, async () => {
    const vault = await gitVault();
    await fs.rm(path.join(vault.root, ".gitattributes"), { force: true });
    // Without an identity too: a name is no use where the reason is another.
    await git(vault.root, "config", "--unset", "user.name");
    const mend = await damage(vault);
    try {
      const before = await everyFile(vault.root);
      for (const options of [{}, { identity: { name: "A", email: "a@example.com" } }, { allowNested: true }]) {
        await assert.rejects(vault.turnOnHistory(options), (err: unknown) => {
          assert.ok(err instanceof VaultError);
          const start = `History could not be turned on: git cannot read the repository of the vault in ${vault.root}: `;
          assert.ok(err.message.startsWith(start), err.message);
          assert.match(err.message.slice(start.length), reason);
          return true;
        });
      }
      assert.deepEqual(await everyFile(vault.root), before);
    } finally {
      await mend();
    }
  });
}

test("turning history on still works with no repository, and with no commits", async () => {
  const identity = { name: "A", email: "a@example.com" };
  for (const dir of [await tmpDir(), await init(await tmpDir())]) {
    const vault = await Vault.init(dir, { git: true });
    assert.equal((await vault.turnOnHistory({ identity })).outcome, "done");
    assertHealthy(await vault.gitStatus());
  }
});

// ------------------------------------------------------------------- ignored

/** A vault in `folder` of a larger repository with these ignore rules, and nothing committed. */
async function nestedVault(rules: string, folder = "tasks"): Promise<Vault> {
  const outer = await init(await tmpDir());
  await git(outer, "commit", "-q", "--allow-empty", "-m", "Notes");
  await fs.writeFile(path.join(outer, ".gitignore"), rules);
  return Vault.init(path.join(outer, folder), { git: true });
}

async function throughJunction(vault: Vault): Promise<Vault> {
  const link = path.join(await tmpDir(), "link");
  await fs.symlink(vault.root, link, "junction");
  return Vault.open(link, { git: true });
}

test("a vault opened through a junction is ignored when its folder is", async () => {
  const linked = await throughJunction(await nestedVault("tasks/\n"));
  const status = await linked.gitStatus();
  assert.equal(status.ignored, true);
  assert.equal(status.healthy, false);
  assert.equal("fault" in status, false);
  assert.equal((await linked.turnOnHistory()).outcome, "nested");

  const kept = await (await throughJunction(await nestedVault(""))).gitStatus();
  assert.equal(kept.ignored, false);
  assertHealthy(kept);
});

test("a vault is not ignored where only other things in its folder are", async () => {
  const vault = await nestedVault("tasks/*\n!tasks/items\n");
  for (const opened of [vault, await throughJunction(vault)]) assertHealthy(await opened.gitStatus());
});

test("the ignore rules are asked about by the folder's exact name", async () => {
  for (const folder of ["-dash", "[x]", "#h", "!bang", "with space", "zażółć 日本", path.join("a", "b")]) {
    assert.equal((await (await nestedVault("/*\n", folder)).gitStatus()).ignored, true, folder);
    assertHealthy(await (await nestedVault("/x\n", folder)).gitStatus());
  }
});

test("how the environment makes git read paths does not change the answer", async () => {
  const ignored = await nestedVault("tasks/\n");
  const kept = await nestedVault("");
  for (const how of ["LITERAL", "GLOB", "NOGLOB", "ICASE"]) {
    const name = `GIT_${how}_PATHSPECS`;
    process.env[name] = "1";
    try {
      const status = await ignored.gitStatus();
      assert.equal("fault" in status, false, status.fault);
      assert.equal(status.ignored, true, name);
      assertHealthy(await kept.gitStatus());
    } finally {
      delete process.env[name];
    }
  }
});

// ----------------------------------------------------------------------- CLI

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** What `vault git-status` prints, and its exit code. */
async function cliStatus(root: string): Promise<{ out: string; code: number }> {
  const args = [tsx, cli, "--git", "git-status", "--vault", root];
  return execFileAsync(process.execPath, args).then(
    ({ stdout }) => ({ out: stdout, code: 0 }),
    (err: { stdout: string; code: number }) => ({ out: err.stdout, code: err.code }),
  );
}

const MAY_NOT = /\nGit cannot read this repository, so writes may not be committed and there may be no undo\. /;

test("vault git-status gives the reason, and does not suggest git init over a refused repository", async () => {
  const vault = await gitVault();
  const good = await cliStatus(vault.root);
  assert.equal(good.code, 0);
  assert.doesNotMatch(good.out, /cannot read/i);

  const mend = await replace(inGit(vault, "config"), "[bad\n");
  const refused = await cliStatus(vault.root);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /^is a repo    unreadable$/m);
  assert.match(refused.out, /^cannot read  fatal: bad config line \d+ in file /m);
  assert.match(refused.out, MAY_NOT);
  assert.doesNotMatch(refused.out, /git init|NOT being committed/);
  await mend();

  await replace(await branchRef(vault), "garbage\n");
  const damaged = await cliStatus(vault.root);
  assert.equal(damaged.code, 1);
  assert.match(damaged.out, /^is a repo    yes$/m);
  assert.match(damaged.out, /^cannot read  fatal: your current branch appears to be broken$/m);
  assert.match(damaged.out, MAY_NOT);
});

test("vault git-status says as before that a vault has no repository, or is ignored", async () => {
  const none = await cliStatus((await Vault.init(await tmpDir())).root);
  assert.equal(none.code, 1);
  assert.match(none.out, /^is a repo    no — run: git init /m);
  assert.match(none.out, /Writes are NOT being committed\./);

  const ignored = await cliStatus((await throughJunction(await nestedVault("tasks/\n"))).root);
  assert.equal(ignored.code, 1);
  assert.match(ignored.out, /^ignored      yes/m);
  assert.match(ignored.out, /Writes are NOT being committed\./);
});
