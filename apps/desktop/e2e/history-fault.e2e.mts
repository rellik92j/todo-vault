/**
 * A repository that git cannot read, in the real window (TV-166). The banner,
 * the sidebar's tooltip and the History view give git's reason, and nothing
 * offers to turn history on over a repository that is there. The states that
 * are no fault read as they did.
 *
 * Every repository here is really damaged, so the reasons are git's own.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

import { Vault } from "todo-vault";

import type { VaultApi } from "../src/shared/api.js";
import { launchHarness, type Harness } from "./harness.mjs";

const CANNOT_READ = "Git cannot read this vault's history:";

describe("a repository git cannot read says why", { concurrency: 1 }, () => {
  let harness: Harness;
  let gitDir: string;

  const git = async (cwd: string, ...args: string[]): Promise<string> =>
    (await promisify(execFile)("git", args, { cwd })).stdout.trim();

  const banner = () => harness.page.locator(".banner-history");
  const content = () => harness.page.locator(".content");
  const entries = () => content().locator(".history-entry");

  /** The window with a fresh status, on the History view. */
  const reopen = async () => {
    await harness.page.reload();
    await harness.page.getByRole("tab", { name: "History" }).click();
  };

  /** What every fault has in common. */
  const assertFault = async (reason: RegExp) => {
    await banner().waitFor();
    const said = await banner().innerText();
    assert.ok(said.includes(CANNOT_READ), said);
    assert.match(said, reason);
    assert.doesNotMatch(said, /not a git repository|Writes are not being committed/);
    assert.equal(await banner().getByRole("button").count(), 0, "nothing to click");
    assert.equal(await harness.page.getByRole("button", { name: "Turn on history" }).count(), 0);

    const title = await harness.page.getByText("history unreadable").getAttribute("title");
    assert.ok(title?.startsWith(CANNOT_READ), title ?? "no tooltip");
    assert.match(title!, reason);
  };
  const assertNoEmptyState = async () => {
    const said = await content().innerText();
    assert.doesNotMatch(said, /not a git repository|No commits yet/);
  };

  before(async () => {
    harness = await launchHarness();
    gitDir = path.join(harness.vaultRoot, ".git");
    const elsewhere = await Vault.open(harness.vaultRoot, { git: true });
    await elsewhere.createProject({ key: "READ", name: "Reading" });
    await elsewhere.createItem({ project: "READ", summary: "A card" });
  });

  after(async () => {
    await harness.close();
  });

  test("healthy: no banner, and the log is there", async () => {
    await reopen();
    await entries().first().waitFor();
    assert.equal(await banner().count(), 0);
  });

  test("a refused repository", async () => {
    const config = path.join(gitDir, "config");
    const good = await fs.readFile(config);
    await fs.writeFile(config, "[bad\n");
    try {
      await reopen();
      await assertFault(/fatal: bad config line 1 in file/);
      await content().locator(".history-error", { hasText: "bad config line 1" }).waitFor();
      await assertNoEmptyState();
    } finally {
      await fs.writeFile(config, good);
    }
  });

  test("a damaged repository", async () => {
    const ref = path.join(gitDir, await git(harness.vaultRoot, "symbolic-ref", "HEAD"));
    const good = await fs.readFile(ref);
    await fs.writeFile(ref, "garbage\n");
    try {
      await reopen();
      await assertFault(/fatal: your current branch appears to be broken/);
      await content().locator(".history-error", { hasText: "appears to be broken" }).waitFor();
      await assertNoEmptyState();
    } finally {
      await fs.writeFile(ref, good);
    }
  });

  test("a fault that leaves the log readable: the entries are shown", async () => {
    await git(harness.vaultRoot, "config", "core.bare", "true");
    try {
      await reopen();
      await assertFault(/fatal: this operation must be run in a work tree/);
      await entries().first().waitFor();
      await assertNoEmptyState();
    } finally {
      await git(harness.vaultRoot, "config", "core.bare", "false");
    }
  });

  test("mended: the banner is gone", async () => {
    await reopen();
    await entries().first().waitFor();
    assert.equal(await banner().count(), 0);
    await harness.page.getByText("history on").waitFor();
  });

  test("a failed commit still gives its own reason", async () => {
    const lock = path.join(gitDir, "index.lock");
    await fs.writeFile(lock, "");
    try {
      await harness.page.evaluate(async () => {
        const { vault } = window as unknown as { vault: VaultApi };
        const done = await vault.updateItem("READ-1", { summary: "Not committed" });
        if (!done.ok) throw new Error(done.message);
      });
      await banner().getByText("Writes are not being committed").waitFor({ timeout: 15_000 });
      const said = await banner().innerText();
      assert.match(said, /index\.lock/);
      assert.ok(!said.includes(CANNOT_READ), said);
      await banner().getByRole("button", { name: "Turn on history" }).waitFor();
    } finally {
      await fs.rm(lock, { force: true });
    }
  });

  // The last two: these take the vault's repository away.
  test("no repository still says so, and offers to turn history on", async () => {
    await fs.rename(gitDir, path.join(harness.stem, "git-away"));
    await reopen();
    await banner().getByText("The vault folder is not a git repository.").waitFor();
    await banner().getByRole("button", { name: "Turn on history" }).waitFor();
    await content().locator(".empty", { hasText: "not a git repository" }).waitFor();
  });

  test("a larger repository that ignores the vault still says so", async () => {
    await git(harness.stem, "init", "-q");
    await fs.writeFile(path.join(harness.stem, ".gitignore"), "*\n");
    await reopen();
    await banner().getByText("ignores this vault").waitFor();
    await banner().getByRole("button", { name: "Keep a separate history here" }).waitFor();
    await content().locator(".empty", { hasText: "ignores it" }).waitFor();
  });
});
