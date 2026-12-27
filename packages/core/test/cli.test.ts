import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import {
  COMMAND_FLAGS,
  GLOBAL_FLAGS,
  gitEnabled,
  parseArgs,
  unknownFlagMessage,
  unknownFlags,
} from "../src/cli-args.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// --- parseArgs ---------------------------------------------------------------

test("--git before a subcommand is a switch and leaves the command alone", () => {
  const { _, flags } = parseArgs(["--git", "comment", "ACME-1", "hello"]);
  assert.equal(flags.git, true);
  assert.deepEqual(_, ["comment", "ACME-1", "hello"]);
});

test("every boolean flag leaves the next word as a positional", () => {
  for (const flag of ["git", "json", "open", "all", "cascade", "undo", "no-copy", "dry", "diff", "projects", "ready", "write"]) {
    const { _, flags } = parseArgs([`--${flag}`, "show", "ACME-1"]);
    assert.equal(flags[flag], true, flag);
    assert.deepEqual(_, ["show", "ACME-1"], flag);
  }
});

test("--git=false and --git=0 switch it off; --git=true switches it on", () => {
  assert.equal(parseArgs(["--git=false"]).flags.git, false);
  assert.equal(parseArgs(["--git=0"]).flags.git, false);
  assert.equal(parseArgs(["--git=true"]).flags.git, true);
});

test("value flags still take the next word", () => {
  const { _, flags } = parseArgs(["comment", "ACME-1", "hi", "--author", "core-worker", "--vault", "./v"]);
  assert.equal(flags.author, "core-worker");
  assert.equal(flags.vault, "./v");
  assert.deepEqual(_, ["comment", "ACME-1", "hi"]);
});

test("--reporter still takes a name for new and set", () => {
  assert.equal(parseArgs(["new", "--reporter", "Priya"]).flags.reporter, "Priya");
});

// --- gitEnabled --------------------------------------------------------------

test("VAULT_GIT=1 turns git on, like the MCP server", () => {
  assert.equal(gitEnabled({}, { VAULT_GIT: "1" }), true);
  assert.equal(gitEnabled({}, {}), false);
  // Matches mcp-server.ts, which accepts only "1".
  assert.equal(gitEnabled({}, { VAULT_GIT: "true" }), false);
});

test("an explicit --git flag wins over VAULT_GIT either way", () => {
  assert.equal(gitEnabled({ git: true }, {}), true);
  assert.equal(gitEnabled({ git: false }, { VAULT_GIT: "1" }), false);
});

// --- end to end --------------------------------------------------------------

/** A git-backed vault with one item, ACME-1. Returns its directory. */
async function gitVault(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-cli-test-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  await vault.createItem({ project: "ACME", summary: "First" });
  return dir;
}

async function commitCount(dir: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", "HEAD"], { cwd: dir });
  return Number.parseInt(stdout.trim(), 10);
}

/** Runs the CLI with VAULT_GIT controlled by the test, not by whoever runs it. */
async function vault(args: string[], vaultGit?: string): Promise<string> {
  const env = { ...process.env };
  delete env.VAULT_GIT;
  if (vaultGit !== undefined) env.VAULT_GIT = vaultGit;
  const { stdout } = await execFileAsync(process.execPath, [tsx, cli, ...args], { env });
  return stdout;
}

async function lastComment(dir: string) {
  const v = await Vault.open(dir);
  const item = v.getItem("ACME-1");
  return item.comments[item.comments.length - 1];
}

test("vault set --add-labels and --remove-labels edit the list in place", async () => {
  const dir = await gitVault();
  await vault(["set", "ACME-1", "--labels", "a,b", "--vault", dir]);
  await vault(["set", "ACME-1", "--add-labels", "c", "--remove-labels", "a", "--vault", dir]);
  assert.deepEqual((await Vault.open(dir)).getItem("ACME-1").labels, ["b", "c"]);
});

test("vault --git comment ... --author commits the comment under that author", async () => {
  const dir = await gitVault();
  const before = await commitCount(dir);
  const out = await vault(["--git", "comment", "ACME-1", "hello", "there", "--author", "core-worker@x", "--vault", dir]);
  assert.match(out, /Comment added to ACME-1/);
  assert.equal(await commitCount(dir), before + 1);
  const comment = await lastComment(dir);
  assert.equal(comment.author, "core-worker@x");
  assert.equal(comment.body, "hello there");
});

test("a comment without --author is still signed me", async () => {
  const dir = await gitVault();
  await vault(["comment", "ACME-1", "plain", "--vault", dir]);
  assert.equal((await lastComment(dir)).author, "me");
});

test("VAULT_GIT=1 commits a CLI write with no --git flag", async () => {
  const dir = await gitVault();
  const before = await commitCount(dir);
  await vault(["comment", "ACME-1", "from env", "--vault", dir], "1");
  assert.equal(await commitCount(dir), before + 1);
});

test("with neither --git nor VAULT_GIT, a CLI write is not committed", async () => {
  const dir = await gitVault();
  const before = await commitCount(dir);
  await vault(["comment", "ACME-1", "uncommitted", "--vault", dir]);
  assert.equal(await commitCount(dir), before);
});

test("--git=false keeps VAULT_GIT=1 from committing", async () => {
  const dir = await gitVault();
  const before = await commitCount(dir);
  await vault(["--git=false", "comment", "ACME-1", "opted out", "--vault", dir], "1");
  assert.equal(await commitCount(dir), before);
});

test("vault list --link-match exact finds PR #1 and not PR #12", async () => {
  const dir = await gitVault();
  const v = await Vault.open(dir);
  const twelve = await v.createItem({ project: "ACME", summary: "Second" });
  await v.addLink("ACME-1", { type: "url", target: "https://github.com/acme/app/pull/1", label: "PR #1" });
  await v.addLink(twelve.key, { type: "url", target: "https://github.com/acme/app/pull/12", label: "PR #12" });
  const listed = async (...extra: string[]) =>
    (JSON.parse(await vault(["list", "--json", "--link-label", "PR #1", ...extra, "--vault", dir])) as {
      items: Array<{ key: string }>;
    }).items
      .map((i) => i.key)
      .sort();
  assert.deepEqual(await listed(), ["ACME-1", twelve.key].sort());
  assert.deepEqual(await listed("--link-match", "exact"), ["ACME-1"]);
});

/*
 * parseArgs reads `--link-target ""` and a trailing `--link-target` as a bare
 * switch, which used to mean "no filter" and list the whole vault.
 */
test("vault list refuses a link filter flag with no value", async () => {
  const dir = await gitVault();
  for (const args of [
    ["--link-target", ""],
    ["--link-label", "   "],
    ["--link-target"],
    ["--link-match"],
  ]) {
    await assert.rejects(vault(["list", "--vault", dir, ...args]), /needs a value/, JSON.stringify(args));
  }
});

test("vault ready lists only what can start, and set --add-depends-on changes that", async () => {
  const dir = await gitVault();
  await vault(["new", "--project", "ACME", "--summary", "Second", "--depends-on", "ACME-1", "--vault", dir]);
  const ready = async (...extra: string[]) =>
    (JSON.parse(await vault(["ready", "--json", ...extra, "--vault", dir])) as {
      items: Array<{ key: string }>;
    }).items.map((i) => i.key);
  assert.deepEqual(await ready(), ["ACME-1"]);
  const listed = JSON.parse(await vault(["list", "--ready", "--json", "--vault", dir])) as {
    items: Array<{ key: string }>;
  };
  assert.deepEqual(listed.items.map((i) => i.key), ["ACME-1"], "list --ready agrees");

  await vault(["new", "--project", "ACME", "--summary", "Third", "--vault", dir]);
  await vault(["set", "ACME-1", "--add-depends-on", "ACME-3", "--vault", dir]);
  assert.deepEqual(await ready(), ["ACME-3"]);
  assert.match(await vault(["show", "ACME-1", "--vault", dir]), /waits on {2}ACME-3 \(todo\) Third/);

  await vault(["set", "ACME-1", "--remove-depends-on", "ACME-3", "--vault", dir]);
  await vault(["done", "ACME-1", "--vault", dir]);
  assert.deepEqual(await ready(), ["ACME-2", "ACME-3"]);
});

test("vault doctor reports a missing dependency, a cycle and a dependency on a parent left on disk", async () => {
  const dir = await gitVault();
  const v = await Vault.open(dir);
  await v.createItem({ project: "ACME", summary: "Second", dependsOn: ["ACME-1"] });
  await v.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  await v.createItem({ project: "ACME", summary: "Under the epic", parent: "ACME-3" });
  // Close the loop by hand, as an edit outside the vault's own checks would.
  const file = v.itemPath("ACME-1");
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - ACME-2\n  - ACME-9"), "utf8");
  const child = v.itemPath("ACME-4");
  const childRaw = await fs.readFile(child, "utf8");
  await fs.writeFile(child, childRaw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - ACME-3"), "utf8");
  await assert.rejects(vault(["doctor", "--vault", dir]), (err: { stdout: string }) => {
    assert.match(err.stdout, /ACME-1 depends on missing item ACME-9/);
    assert.match(err.stdout, /dependency cycle.*ACME-1 -> ACME-2 -> ACME-1/);
    assert.match(err.stdout, /ACME-4 depends on ACME-3, one of its own parents/);
    return true;
  });
});

test("vault set edits a dependsOn holding a malformed key, and doctor follows (TV-32)", async () => {
  const dir = await gitVault();
  const v = await Vault.open(dir);
  await v.createItem({ project: "ACME", summary: "Second" });
  await v.createItem({ project: "ACME", summary: "Third" });
  const file = v.itemPath("ACME-1");
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - acme-2"), "utf8");

  await assert.rejects(vault(["doctor", "--vault", dir]), (err: { stdout: string }) => {
    assert.match(err.stdout, /ACME-1 depends on missing item acme-2/);
    return true;
  });

  await vault(["set", "ACME-1", "--add-depends-on", "ACME-3", "--vault", dir]);
  assert.deepEqual((await Vault.open(dir)).getItem("ACME-1").dependsOn, ["acme-2", "ACME-3"]);
  await assert.rejects(vault(["doctor", "--vault", dir]), (err: { stdout: string }) => {
    assert.match(err.stdout, /ACME-1 depends on missing item acme-2/);
    assert.doesNotMatch(err.stdout, /missing item ACME-3/);
    return true;
  });

  await vault(["set", "ACME-1", "--remove-depends-on", "acme-2", "--vault", dir]);
  assert.deepEqual((await Vault.open(dir)).getItem("ACME-1").dependsOn, ["ACME-3"]);
  assert.doesNotMatch(await vault(["doctor", "--vault", dir]), /acme-2/);
});

test("vault claim KEY --agent NAME claims, and a second agent is refused", async () => {
  const dir = await gitVault();
  const before = await commitCount(dir);
  const out = await vault(["--git", "claim", "ACME-1", "--agent", "core-worker@a", "--vault", dir]);
  assert.match(out, /ACME-1 claimed by core-worker@a -> in_progress/);
  assert.equal(await commitCount(dir), before + 1);
  const item = (await Vault.open(dir)).getItem("ACME-1");
  assert.equal(item.assignee, "core-worker@a");
  assert.equal(item.status, "in_progress");

  const again = JSON.parse(await vault(["--json", "claim", "ACME-1", "--agent", "core-worker@a", "--vault", dir]));
  assert.equal(again.alreadyHeld, true);
  assert.equal(again.assignee, "core-worker@a");

  await assert.rejects(
    vault(["claim", "ACME-1", "--agent", "core-worker@b", "--vault", dir]),
    /already claimed by core-worker@a/,
  );
});

test("vault claim without --agent or without KEY is an error", async () => {
  const dir = await gitVault();
  await assert.rejects(vault(["claim", "ACME-1", "--vault", dir]), /Pass --agent NAME/);
  await assert.rejects(vault(["claim", "--agent", "core-worker@a", "--vault", dir]), /Usage: vault claim KEY --agent NAME/);
  assert.equal((await Vault.open(dir)).getItem("ACME-1").status, "todo");
});

test("vault --git git-status reports auto-commit as requested", async () => {
  const dir = await gitVault();
  const status = JSON.parse(await vault(["--git", "--json", "git-status", "--vault", dir])) as {
    enabled: boolean;
  };
  assert.equal(status.enabled, true);
});

// --- unknown flags (TV-30) ---------------------------------------------------

test("unknownFlags accepts a command's own flags and the global ones, and names the rest", () => {
  const { flags } = parseArgs([
    "set", "ACME-1", "--status", "done", "--git", "--json", "--vault", "v", "--add-label", "x",
  ]);
  assert.equal(unknownFlags("set", "ACME-1", flags).name, "set");
  assert.deepEqual(unknownFlags("set", "ACME-1", flags).unknown, ["add-label"]);
  assert.match(unknownFlagMessage("set", "ACME-1", flags) ?? "", /'vault set' does not know the flag --add-label/);
  assert.equal(unknownFlagMessage("set", "ACME-1", parseArgs(["--status", "done"]).flags), undefined);
});

test("unknownFlags reads a subcommand's own flags, and leaves an unknown command alone", () => {
  assert.deepEqual(unknownFlags("jira", "csv", { reporter: true }).unknown, []);
  // Only csv takes --reporter; plan does not.
  assert.deepEqual(unknownFlags("jira", "plan", { reporter: true }).unknown, ["reporter"]);
  assert.deepEqual(unknownFlags("deps", "import-links", { label: "x", write: true }).unknown, []);
  // Not checked: the unknown command's own error says more than a flag error would.
  assert.deepEqual(unknownFlags("frobnicate", undefined, { anything: true }).unknown, []);
  assert.deepEqual(unknownFlags("constructor", undefined, { anything: true }).unknown, []);
});

/*
 * A cheap guard against reading a flag in cli.ts without declaring it, which
 * would make the command refuse its own flag. It sees the literal reads only
 * (str, listFlag, requiredValue, flags.x, flags["x"]); fieldPatch's map and
 * link's type list are declared by hand.
 */
test("every flag cli.ts reads by name is declared for some command", async () => {
  const source = await fs.readFile(cli, "utf8");
  const read = new Set<string>();
  for (const re of [
    /(?:str|listFlag|requiredValue)\(flags, "([a-z-]+)"\)/g,
    /flags\.([a-z]+)\b/g,
    /flags\["([a-z-]+)"\]/g,
  ]) {
    for (const m of source.matchAll(re)) read.add(m[1]);
  }
  assert.ok(read.size > 20, `found only ${read.size} flag reads; has the source changed shape?`);
  const declared = new Set([...GLOBAL_FLAGS, ...Object.values(COMMAND_FLAGS).flat()]);
  assert.deepEqual([...read].filter((f) => !declared.has(f)), []);
});

test("a read command refuses a flag it does not know, and exits non-zero", async () => {
  const dir = await gitVault();
  await assert.rejects(vault(["list", "--stauts", "todo", "--vault", dir]), (err: { code?: number; stderr?: string }) => {
    assert.equal(err.code, 1);
    assert.match(err.stderr ?? "", /'vault list' does not know the flag --stauts/);
    return true;
  });
  // Its own flags and the global ones still pass.
  const listed = JSON.parse(await vault(["list", "--json", "--open", "--git", "--vault", dir])) as { total: number };
  assert.equal(listed.total, 1);
});

test("a write command refuses a flag it does not know, and writes nothing", async () => {
  const dir = await gitVault();
  const status = async () => (await execFileAsync("git", ["status", "--porcelain"], { cwd: dir })).stdout;
  const dirtyBefore = await status();
  const commits = await commitCount(dir);
  await assert.rejects(
    vault(["--git", "set", "ACME-1", "--status", "in_progress", "--add-label", "x", "--vault", dir]),
    /'vault set' does not know the flag --add-label/,
  );
  assert.equal(await status(), dirtyBefore);
  assert.equal(await commitCount(dir), commits);
  const item = (await Vault.open(dir)).getItem("ACME-1");
  assert.equal(item.status, "todo");
  assert.deepEqual(item.labels, []);
});

// --- history -----------------------------------------------------------------

test("vault history says which case an empty answer is, and exits 0", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-cli-test-"));
  await Vault.init(dir);
  assert.equal(
    await vault(["history", "--vault", dir]),
    `No history. This vault is not a git repository. To start one, run: git init "${dir}"\n`,
  );
  assert.equal(JSON.parse(await vault(["history", "--json", "--vault", dir])).noHistory, "not-a-repo");

  await execFileAsync("git", ["init"], { cwd: dir });
  assert.equal(await vault(["history", "--vault", dir]), "No history. Nothing has been committed yet.\n");

  assert.equal(await vault(["history", "ACME-9", "--vault", await gitVault()]), "No changes found.\n");
});

test("vault history reports a failed read on stderr and exits 1", async () => {
  const dir = await gitVault();
  const { stdout } = await execFileAsync("git", ["symbolic-ref", "HEAD"], { cwd: dir });
  await fs.writeFile(path.join(dir, ".git", stdout.trim()), "garbage\n");
  for (const args of [["history"], ["history", "ACME-1"], ["history", "--json"]]) {
    await assert.rejects(vault([...args, "--vault", dir]), (err: unknown) => {
      const failed = err as { code: number; stdout: string; stderr: string };
      assert.equal(failed.code, 1);
      assert.equal(failed.stdout, "");
      assert.equal(
        failed.stderr.trim(),
        "Error: This vault's history could not be read: fatal: your current branch appears to be broken",
      );
      return true;
    });
  }
});

// --- jira record ---------------------------------------------------------------

/** ACME-1 to ACME-3, and a CSV that gives each of them, and ACME-7, a Jira key. */
async function vaultToRecord(): Promise<{ dir: string; csv: string }> {
  const dir = await gitVault();
  const v = await Vault.open(dir);
  await v.createItem({ project: "ACME", summary: "Second" });
  await v.createItem({ project: "ACME", summary: "Third" });
  const csv = path.join(dir, "export.csv");
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-2,ENG-2\nACME-3,ENG-3\nACME-7,ENG-7\n");
  return { dir, csv };
}

test("vault jira record names an unreadable file as unreadable, and records the rest (TV-131)", async () => {
  const { dir, csv } = await vaultToRecord();
  await fs.writeFile(path.join(dir, "items", "ACME-2.md"), "---\nkey: ACME-2\nsummary: [half\n---\n");
  for (const [args, summary] of [
    [["--dry"], /Would record 2 item\(s\)\. 1 could not be recorded\. Re-run without --dry to write\.\n$/],
    [[], /Recorded 2 item\(s\) as pushed\. 1 could not be recorded\.\n$/],
  ] as const) {
    await assert.rejects(
      vault(["jira", "record", "--from", csv, "--vault", dir, ...args]),
      (err: Error & { code: number; stdout: string }) => {
        assert.equal(err.code, 1);
        assert.match(
          err.stdout,
          /^  ACME-1 -> ENG-1\n  not recorded: ACME-2 -> ENG-2: ACME-2 was not changed, because its file cannot be read\. .*: items\/ACME-2\.md: Front.*\n  ACME-3 -> ENG-3\n  skip ACME-7: no such item in this vault\n/,
        );
        assert.match(err.stdout, summary);
        return true;
      },
    );
  }
});

test("vault jira record prints its report when a file breaks after the load (TV-131)", async () => {
  const { dir, csv } = await vaultToRecord();
  // Broken while the CLI holds no lock: once it has read the vault, before it reads the CSV.
  const preload = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "vault-cli-preload-")), "break.mjs");
  await fs.writeFile(
    preload,
    `import fs from "node:fs";
const real = fs.promises.readFile;
fs.promises.readFile = async (file, ...rest) => {
  if (String(file) === ${JSON.stringify(csv)}) {
    fs.writeFileSync(${JSON.stringify(path.join(dir, "items", "ACME-2.md"))}, "---\\nkey: ACME-2\\nsummary: [half\\n---\\n");
  }
  return real(file, ...rest);
};
`,
  );
  await assert.rejects(
    execFileAsync(process.execPath, [tsx, cli, "jira", "record", "--from", csv, "--vault", dir], {
      env: { ...process.env, VAULT_GIT: "0", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    }),
    (err: Error & { code: number; stdout: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /^  ACME-1 -> ENG-1\n  not recorded: ACME-2 -> ENG-2: ACME-2 was not changed, .*items\/ACME-2\.md: Front.*\n  ACME-3 -> ENG-3\n/);
      assert.match(err.stdout, /Recorded 2 item\(s\) as pushed\. 1 could not be recorded\.\n$/);
      return true;
    },
  );
  const v = await Vault.open(dir);
  assert.equal(v.getItem("ACME-3").sync.jiraKey, "ENG-3");
});

test("vault jira record --dry fails the rows the real run would, and skips a key in the wrong case (TV-131)", async () => {
  const { dir, csv } = await vaultToRecord();
  const item = (name: string) => path.join(dir, "items", name);
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-2,ENG-2\nACME-3,ENG-3\nacme-3,ENG-4\n");
  // ACME-1 is loaded from a copy, while its own file is broken. ACME-2.md is another item's.
  await fs.copyFile(item("ACME-1.md"), item("Copy of ACME-1.md"));
  await fs.writeFile(item("ACME-1.md"), "---\nkey: ACME-1\nsummary: [half\n---\n");
  await fs.writeFile(item("ACME-2.md"), (await fs.readFile(item("ACME-2.md"), "utf8")).replace("key: ACME-2", "key: ACME-9"));
  for (const args of [["--dry"], []]) {
    await assert.rejects(
      vault(["jira", "record", "--from", csv, "--vault", dir, ...args]),
      (err: Error & { code: number; stdout: string }) => {
        assert.equal(err.code, 1);
        assert.match(
          err.stdout,
          /^  not recorded: ACME-1 -> ENG-1: .*cannot be read.*\n  not recorded: ACME-2 -> ENG-2: .*its file declares another key\. Fix that first: items\/ACME-2\.md: it declares key: ACME-9\n  ACME-3 -> ENG-3\n  skip acme-3: no such item in this vault\n/,
        );
        return true;
      },
    );
  }

  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-3,ENG-3\nacme-3,ENG-4\n");
  assert.match(await vault(["jira", "record", "--from", csv, "--vault", dir]), /Recorded 0 item\(s\) as pushed\. 1 already recorded\.\n$/, "exit 0");
});

test("vault jira record leaves an item already recorded alone, and records the rest (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  const v = await Vault.open(dir);
  await v.createItem({ project: "ACME", summary: "Fourth" });
  await v.markPushed("ACME-1", "ENG-1");
  await v.markPushed("ACME-2", "ENG-2");
  await v.markPushed("ACME-3", "ENG-3", "10003");
  await v.updateItem("ACME-2", { summary: "Second, edited" });
  await v.updateItem("ACME-3", { summary: "Third, edited" });
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-2,ENG-2\nACME-3,ENG-3\nACME-4,ENG-4\n");
  const files = () =>
    Promise.all(["ACME-1", "ACME-2", "ACME-3"].map((key) => fs.readFile(path.join(dir, "items", `${key}.md`), "utf8")));
  const before = await files();

  const lines =
    "  skip ACME-1: already recorded as ENG-1\n" +
    "  skip ACME-2: already recorded as ENG-2, and changed since, so it still reads as changed\n" +
    "  skip ACME-3: already recorded as ENG-3, and changed since, so it still reads as changed\n" +
    "  ACME-4 -> ENG-4\n\n";
  const record = ["jira", "record", "--from", csv, "--vault", dir];
  assert.equal(
    await vault([...record, "--dry"]),
    `${lines}Would record 1 item(s). 3 already recorded. Re-run without --dry to write.\n`,
  );
  assert.equal((await Vault.open(dir)).getItem("ACME-4").sync.state, "never");
  assert.equal(await vault(record), `${lines}Recorded 1 item(s) as pushed. 3 already recorded.\n`);

  assert.deepEqual(await files(), before);
  const after = await Vault.open(dir);
  assert.equal(after.getItem("ACME-1").sync.state, "pushed");
  assert.equal(after.getItem("ACME-2").sync.state, "drifted");
  assert.equal(after.getItem("ACME-3").sync.state, "drifted");
  assert.equal(after.getItem("ACME-3").sync.jiraId, "10003");
  assert.equal(after.getItem("ACME-4").sync.jiraKey, "ENG-4");
});

test("vault jira record run again after a bad file is fixed records only that one (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-2,ENG-2\nACME-3,ENG-3\n");
  const broken = path.join(dir, "items", "ACME-2.md");
  const good = await fs.readFile(broken, "utf8");
  await fs.writeFile(broken, "---\nkey: ACME-2\nsummary: [half\n---\n");
  const record = ["jira", "record", "--from", csv, "--vault", dir];
  await assert.rejects(vault(record), { code: 1 });

  // Still broken: the row fails again, beside the two that are already recorded.
  for (const [args, summary] of [
    [["--dry"], /\nWould record 0 item\(s\)\. 2 already recorded\. 1 could not be recorded\. Re-run without --dry to write\.\n$/],
    [[], /\nRecorded 0 item\(s\) as pushed\. 2 already recorded\. 1 could not be recorded\.\n$/],
  ] as const) {
    await assert.rejects(vault([...record, ...args]), (err: Error & { code: number; stdout: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /^  not recorded: ACME-2 -> ENG-2: .*cannot be read/m);
      assert.match(err.stdout, summary);
      return true;
    });
  }

  await fs.writeFile(broken, good);
  await (await Vault.open(dir)).updateItem("ACME-1", { summary: "First, edited" });
  const lines =
    "  skip ACME-1: already recorded as ENG-1, and changed since, so it still reads as changed\n" +
    "  ACME-2 -> ENG-2\n" +
    "  skip ACME-3: already recorded as ENG-3\n\n";
  assert.equal(
    await vault([...record, "--dry"]),
    `${lines}Would record 1 item(s). 2 already recorded. Re-run without --dry to write.\n`,
  );
  assert.equal(await vault(record), `${lines}Recorded 1 item(s) as pushed. 2 already recorded.\n`);
  const after = await Vault.open(dir);
  assert.equal(after.getItem("ACME-1").sync.state, "drifted");
  assert.equal(after.getItem("ACME-2").sync.jiraKey, "ENG-2");
});

test("vault jira record does not call an item changed when its edit was undone (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  const v = await Vault.open(dir);
  await v.markPushed("ACME-1", "ENG-1");
  await v.updateItem("ACME-1", { summary: "Edited" });
  await v.updateItem("ACME-1", { summary: "First" });
  assert.equal(v.getItem("ACME-1").sync.state, "drifted");
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\n");
  for (const args of [["--dry"], []]) {
    assert.match(
      await vault(["jira", "record", "--from", csv, "--vault", dir, ...args]),
      /^  skip ACME-1: already recorded as ENG-1\n\n.* 0 item\(s\).* 1 already recorded\./,
    );
  }
});

test("vault jira record --dry reports a repeated local key as the real run does (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-1,ENG-1\nACME-1,ENG-9\n");
  const lines =
    "  ACME-1 -> ENG-1\n" +
    "  skip ACME-1: already recorded as ENG-1\n" +
    "  skip ACME-1: already recorded as ENG-1, but this file says ENG-9\n\n";
  const record = ["jira", "record", "--from", csv, "--vault", dir];
  assert.equal(
    await vault([...record, "--dry"]),
    `${lines}Would record 1 item(s). 1 already recorded. Re-run without --dry to write.\n`,
  );
  assert.equal(await vault(record), `${lines}Recorded 1 item(s) as pushed. 1 already recorded.\n`);
  assert.equal((await Vault.open(dir)).getItem("ACME-1").sync.jiraKey, "ENG-1");
});

test("vault jira record still records an item with the key but no push (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  // No build writes this. Skipped, it would be exported again with no way to record it.
  const file = path.join(dir, "items", "ACME-1.md");
  const text = await fs.readFile(file, "utf8");
  const edited = text.replace(/^( *)state: never$/m, "$1state: never\n$1jiraKey: ENG-1");
  assert.notEqual(edited, text);
  await fs.writeFile(file, edited);
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\n");
  for (const args of [["--dry"], []]) {
    assert.match(
      await vault(["jira", "record", "--from", csv, "--vault", dir, ...args]),
      /^  ACME-1 -> ENG-1\n\n.*ecord(ed)? 1 item\(s\)/,
    );
  }
  assert.equal((await Vault.open(dir)).getItem("ACME-1").sync.state, "pushed");
});

test("vault jira record stamps an item with the key but no hash, so a later edit shows (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  const v = await Vault.open(dir);
  await v.markPushed("ACME-1", "ENG-1");
  // No build writes this. Skipped, nothing would ever notice an edit to it.
  const file = path.join(dir, "items", "ACME-1.md");
  const text = await fs.readFile(file, "utf8");
  const edited = text.replace(/^ *contentHash: .*\n/m, "");
  assert.notEqual(edited, text);
  await fs.writeFile(file, edited);
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\n");
  for (const args of [["--dry"], []]) {
    assert.match(
      await vault(["jira", "record", "--from", csv, "--vault", dir, ...args]),
      /^  ACME-1 -> ENG-1\n\n.*ecord(ed)? 1 item\(s\)/,
    );
  }
  const after = await Vault.open(dir);
  assert.ok(after.getItem("ACME-1").sync.contentHash);
  await after.updateItem("ACME-1", { summary: "First, edited" });
  assert.equal(after.getItem("ACME-1").sync.state, "drifted");
});

test("vault jira record --dry does not call a repeated row changed when the real run would not (TV-182)", async () => {
  const { dir, csv } = await vaultToRecord();
  const v = await Vault.open(dir);
  await v.markPushed("ACME-1", "ENG-1");
  await v.updateItem("ACME-1", { summary: "First, edited" });
  // Edited since its hash was taken, with the Jira key gone: the first row stamps it.
  const file = path.join(dir, "items", "ACME-1.md");
  const text = await fs.readFile(file, "utf8");
  const edited = text.replace(/^ *jiraKey: .*\n/m, "");
  assert.notEqual(edited, text);
  await fs.writeFile(file, edited);
  await fs.writeFile(csv, "Issue Id,Issue Key\nACME-1,ENG-1\nACME-1,ENG-1\n");
  const lines = "  ACME-1 -> ENG-1\n  skip ACME-1: already recorded as ENG-1\n\n";
  const record = ["jira", "record", "--from", csv, "--vault", dir];
  assert.equal(
    await vault([...record, "--dry"]),
    `${lines}Would record 1 item(s). 1 already recorded. Re-run without --dry to write.\n`,
  );
  assert.equal(await vault(record), `${lines}Recorded 1 item(s) as pushed. 1 already recorded.\n`);
});
