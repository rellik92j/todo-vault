// TV-114: every git error used to give an empty page, so a damaged repository
// looked like an item with no history. A failed read now rejects with git's
// reason, and an empty page says when the vault has no history at all.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import type { HistoryPage } from "../src/history.js";
import { Vault, VaultError } from "../src/vault.js";

const execFileAsync = promisify(execFile);

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout;

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "vault-history-failures-"));

async function initRepo(dir: string): Promise<void> {
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "core.autocrlf", "false");
}

/** A vault in its own repository, with one item, SA-1, committed. */
async function gitVault(): Promise<Vault> {
  const dir = await tmp();
  await initRepo(dir);
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "SA", name: "Sessions" });
  await vault.createItem({ project: "SA", summary: "Recorded" });
  return vault;
}

const inGit = (vault: Vault, ...parts: string[]) => path.join(vault.root, ".git", ...parts);

/** The whole vault, one project and one item: each reads git in its own way. */
const VIEWS = [{}, { project: "SA" }, { key: "SA-1" }];

const EMPTY: HistoryPage = { entries: [], hasMore: false };

/** Every view rejects with core's own sentence, `reason` in it, and no command line. */
async function everyViewFails(vault: Vault, reason: string): Promise<void> {
  for (const query of VIEWS) {
    await assert.rejects(vault.history(query), (err: unknown) => {
      assert.ok(err instanceof VaultError, String(err));
      assert.ok(err.message.startsWith("This vault's history could not be read: "), err.message);
      assert.ok(err.message.includes(reason), `${JSON.stringify(query)}: ${err.message}`);
      assert.doesNotMatch(err.message, /Command failed|--no-color|core\.quotepath|\n/);
      return true;
    });
  }
}

/** Run with some environment variables set, and put them back. */
async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The vault with every git run failing in the way given. Its error is what execFile gives. */
function failing(vault: Vault, failure: { stderr?: string; code?: unknown; signal?: string; message?: string }): Vault {
  const { stderr = "", code = 128, signal, message = "Command failed: git -c core.quotepath=false log --no-color" } = failure;
  (vault as unknown as { readGit: () => Promise<Buffer> }).readGit = () =>
    Promise.reject(Object.assign(new Error(message), { stderr: Buffer.from(stderr), code, signal }));
  return vault;
}

// ------------------------------------------------------- no history, no fault

test("a vault without a repository says so, in every view", async () => {
  const vault = await Vault.init(await tmp());
  for (const query of VIEWS) {
    assert.deepEqual(await vault.history(query), { ...EMPTY, noHistory: "not-a-repo" });
  }
});

test("a repository without commits says so, in every view, also around a nested vault", async () => {
  const top = await tmp();
  await initRepo(top);
  for (const root of [top, path.join(top, "notes", "vault")]) {
    const vault = await Vault.init(root);
    for (const query of VIEWS) {
      assert.deepEqual(await vault.history(query), { ...EMPTY, noHistory: "no-commits" });
    }
  }
});

test("a new branch without commits says so, also where another one has them", async () => {
  const vault = await gitVault();
  await git(vault.root, "checkout", "-q", "--orphan", "fresh");
  for (const query of VIEWS) {
    assert.deepEqual(await vault.history(query), { ...EMPTY, noHistory: "no-commits" });
  }
});

test("a machine without git says so, in every view", async () => {
  const vault = await gitVault();
  await withEnv({ PATH: await tmp() }, async () => {
    for (const query of VIEWS) {
      assert.deepEqual(await vault.history(query), { ...EMPTY, noHistory: "no-git" });
    }
  });
});

test("an empty page of a vault that has a history gives no reason", async () => {
  const vault = await gitVault();
  for (const query of [
    { key: "SA-99" },
    { project: "NONE" },
    { key: "SA-1", offset: 50 },
    { offset: 50 },
    { key: "not a key" },
    { project: "../etc" },
  ]) {
    assert.deepEqual(await vault.history(query), EMPTY, JSON.stringify(query));
  }
  const full = await vault.history({ key: "SA-1" });
  assert.equal(full.entries.length, 1);
  assert.equal("noHistory" in full, false);
});

// ------------------------------------------------------------- failed reads

test("a damaged branch fails the read, and reading works again once it is mended", async () => {
  const vault = await gitVault();
  const ref = inGit(vault, (await git(vault.root, "symbolic-ref", "HEAD")).trim());
  const good = await fs.readFile(ref);
  await fs.writeFile(ref, "garbage\n");
  await everyViewFails(vault, "fatal: your current branch appears to be broken");

  await fs.writeFile(ref, `${"12".repeat(20)}\n`);
  await everyViewFails(vault, "fatal: bad object HEAD");

  await fs.writeFile(ref, good);
  assert.equal((await vault.history({ key: "SA-1" })).entries.length, 1);
});

test("a branch whose ref is lost is not taken for one without commits", async () => {
  const vault = await gitVault();
  const name = (await git(vault.root, "symbolic-ref", "HEAD")).trim();
  const lost =
    `there have been commits on the branch ${name.slice("refs/heads/".length)}, ` +
    "but git can no longer find the newest one";
  const ref = inGit(vault, name);
  const good = await fs.readFile(ref);

  await fs.rm(ref);
  await everyViewFails(vault, lost);

  await fs.writeFile(ref, good);
  await git(vault.root, "pack-refs", "--all");
  await assert.rejects(fs.stat(ref), "the ref is in packed-refs only");
  await fs.writeFile(inGit(vault, "packed-refs"), "");
  await everyViewFails(vault, lost);
  await fs.rm(inGit(vault, "packed-refs"));
  await everyViewFails(vault, lost);

  // The limit: with that log gone as well, nothing git reads tells it from new.
  await fs.rm(inGit(vault, "logs", name));
  assert.deepEqual(await vault.history(), { ...EMPTY, noHistory: "no-commits" });
});

test("a first commit that lands while the history is read is in it, in every view", async () => {
  for (const query of VIEWS) {
    const dir = await tmp();
    await initRepo(dir);
    const vault = await Vault.init(dir);
    await vault.createProject({ key: "SA", name: "Sessions" });
    await vault.createItem({ project: "SA", summary: "Recorded" });
    const inner = vault as unknown as { readGit: (args: string[], options?: object) => Promise<Buffer> };
    const readGit = inner.readGit.bind(vault);
    let landed = false;
    inner.readGit = async (args, options) => {
      // `git log` has said by now that there are no commits.
      if (args[0] === "symbolic-ref" && !landed) {
        landed = true;
        await git(dir, "add", "-A");
        await git(dir, "commit", "-q", "-m", "First");
      }
      return readGit(args, options);
    };
    const page = await vault.history(query);
    assert.ok(landed);
    assert.deepEqual(page.entries.map((entry) => entry.subject), ["First"], JSON.stringify(query));
    assert.equal("noHistory" in page, false);
  }
});

test("a look for the branch's log that fails is a failure, not an empty page", async () => {
  const vault = await Vault.init(await tmp());
  const fail = (stderr: string) =>
    Promise.reject(Object.assign(new Error("Command failed: git"), { stderr: Buffer.from(stderr), code: 128 }));
  (vault as unknown as { readGit: (args: string[]) => Promise<Buffer> }).readGit = ([command]) => {
    if (command === "symbolic-ref") return Promise.resolve(Buffer.from("refs/heads/main\n"));
    if (command === "reflog") return fail("fatal: the log is on fire\n");
    return fail("fatal: your current branch 'main' does not have any commits yet\n");
  };
  await everyViewFails(vault, "fatal: the log is on fire");
});

test("a .git that links to a folder that is gone is not taken for a missing one", async () => {
  const vault = await gitVault();
  const elsewhere = path.join(await tmp(), "repository");
  await fs.rename(inGit(vault), elsewhere);
  await fs.symlink(elsewhere, inGit(vault), "junction");
  assert.equal((await vault.history({ key: "SA-1" })).entries.length, 1);

  await fs.rename(elsewhere, `${elsewhere}-moved`);
  await everyViewFails(vault, "git does not accept the .git in the vault's folder");
});

test("a damaged .git in the vault's own folder is not taken for a missing one", async () => {
  const vault = await gitVault();
  const head = await fs.readFile(inGit(vault, "HEAD"));
  // git says the same about this one as about a folder with no repository.
  await fs.writeFile(inGit(vault, "HEAD"), "");
  await everyViewFails(vault, "git does not accept the .git in the vault's folder (fatal: not a git repository");

  await fs.writeFile(inGit(vault, "HEAD"), head);
  await fs.appendFile(inGit(vault, "config"), "[bad\n");
  await everyViewFails(vault, "fatal: bad config line");

  const pointer = await Vault.init(await tmp());
  await fs.writeFile(path.join(pointer.root, ".git"), "gitdir: /nowhere/at/all\n");
  // No more than that: git's own words for this one differ between versions.
  await everyViewFails(pointer, "could not be read: fatal: ");
});

test("a vault folder that is gone fails the read, and is not taken for a missing git", async () => {
  const vault = await gitVault();
  await fs.rename(vault.root, `${vault.root}-moved`);
  await everyViewFails(vault, `there is no folder at ${vault.root}`);

  await fs.writeFile(vault.root, "a file by now\n");
  await everyViewFails(vault, `there is no folder at ${vault.root}`);
});

test("a text of git's that core does not know is a failure, never an empty page", async () => {
  for (const said of [
    "fatal: the history of this repository is on another planet",
    // The known cases, translated or reworded by some other git.
    "fatal: Ihr aktueller Branch 'main' hat noch keine Commits.",
    "fatal: Kein Git-Repository (oder irgendeines der Elternverzeichnisse): .git",
    "fatal: your current branch 'main' has no commits",
    "fatal: this is not a git repository",
    // A known text that is not git's own verdict.
    "error: your current branch 'main' does not have any commits yet\nfatal: something else",
  ]) {
    const vault = failing(await Vault.init(await tmp()), { stderr: `warning: first, a warning\n${said}\n` });
    await everyViewFails(vault, said.split("\n").at(-1)!);
  }
});

test("a page over the limit with whole files is read again with less of them", async () => {
  const vault = await gitVault();
  await vault.updateItem("SA-1", { priority: "high" });
  const inner = vault as unknown as { readGit: (args: string[], options?: object) => Promise<Buffer> };
  const readGit = inner.readGit.bind(vault);
  const asked: string[] = [];
  inner.readGit = (args, options) => {
    const context = args.find((arg) => arg.startsWith("--unified="));
    if (context) asked.push(context);
    return context === "--unified=1000000"
      ? Promise.reject(Object.assign(new Error("too long"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))
      : readGit(args, options);
  };
  for (const query of VIEWS) {
    asked.length = 0;
    const [newest] = (await vault.history(query)).entries;
    assert.deepEqual(asked, ["--unified=1000000", "--unified=1000"]);
    assert.deepEqual(newest!.files[0]!.fields, [{ field: "priority", before: "medium", after: "high" }]);
  }
});

test("a failure without a reason from git gets words, not a command line", async () => {
  const vault = await Vault.init(await tmp());
  await everyViewFails(failing(vault, { code: 3 }), "git exited with code 3 and gave no reason");
  await everyViewFails(failing(vault, { code: null, signal: "SIGKILL" }), "git was stopped by SIGKILL");
  await everyViewFails(
    failing(vault, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded" }),
    "the changes on this page are over 32 MB",
  );
  await everyViewFails(failing(vault, { code: "EACCES", message: "spawn git EACCES" }), "spawn git EACCES");
  await everyViewFails(
    failing(vault, { stderr: "error: object file is empty\r\nerror: more\r\n", code: 1 }),
    "could not be read: error: object file is empty",
  );
});

// ---------------------------------------------------------------- language

test("git's messages are asked for in English, and non-ASCII text reads as it was written", async () => {
  const vault = await gitVault();
  const summary = "Prüfung der Übergabe – 日本語 ✓";
  const description = "Größe: 5 µm\nПривет, 世界 🎉";
  const { key } = await vault.createItem({ project: "SA", summary });
  await vault.updateItem(key, { labels: ["größe"], description });
  await fs.appendFile(path.join(vault.root, "items", `${key}.md`), "\nNachträglich ergänzt.\n");
  const subject = "Von Hand geändert: 日本語";
  await git(vault.root, "commit", "-qam", subject, "--author", "Zoë Müller <z@example.com>");

  const trace = path.join(await tmp(), "trace");
  const pages = await withEnv(
    { LC_ALL: "de_DE.UTF-8", LANGUAGE: "de", GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: "LC_ALL" },
    () => Promise.all([{ key }, { project: "SA" }, {}].map((query) => vault.history(query))),
  );
  const locales = (await fs.readFile(trace, "utf8"))
    .split("\n")
    .filter((line) => line.includes('"param":"LC_ALL"'))
    .map((line) => (JSON.parse(line) as { value: string }).value);
  assert.ok(locales.length >= 3);
  assert.deepEqual([...new Set(locales)], ["C"]);

  for (const { entries } of pages) {
    const [byHand, edited, created] = entries;
    assert.equal(byHand!.subject, subject);
    assert.equal(byHand!.author, "Zoë Müller");
    assert.deepEqual(byHand!.files[0]!.body!.lines.at(-1), { op: "add", text: "Nachträglich ergänzt." });
    assert.equal(edited!.files[0]!.title, summary);
    assert.equal(edited!.files[0]!.fields[0]!.after, "größe");
    assert.deepEqual(
      edited!.files[0]!.body!.lines.filter((l) => l.op === "add").map((l) => l.text),
      description.split("\n"),
    );
    assert.equal(created!.files[0]!.title, summary);
  }
});
