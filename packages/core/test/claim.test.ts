import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { todayIso } from "../src/recurrence.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);

/** A git-backed vault with one project, so a test can count commits. */
async function gitVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-claim-test-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  const vault = await Vault.init(dir, { git: true });
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

async function commitCount(dir: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", "HEAD"], { cwd: dir });
  return Number.parseInt(stdout.trim(), 10);
}

async function fileOf(vault: Vault, key: string): Promise<string> {
  return fs.readFile(vault.itemPath(key), "utf8");
}

test("claiming an unassigned todo item assigns it, starts it and stamps startDate in one commit", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Ready" });
  const before = await commitCount(vault.root);

  const { item: claimed, alreadyHeld } = await vault.claim(item.key, "  core-worker@a  ");
  assert.equal(alreadyHeld, false);
  assert.equal(claimed.assignee, "core-worker@a", "the name is trimmed");
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.startDate, todayIso());
  assert.equal(await commitCount(vault.root), before + 1, "one commit for the claim");

  const reopened = await Vault.open(vault.root);
  assert.equal(reopened.getItem(item.key).assignee, "core-worker@a");
  assert.equal(reopened.getItem(item.key).status, "in_progress");
});

test("a claim keeps a startDate the item already has", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Planned", startDate: "2026-01-02" });
  const { item: claimed } = await vault.claim(item.key, "core-worker@a");
  assert.equal(claimed.startDate, "2026-01-02");
});

test("a todo item pre-assigned to the same agent is claimed", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Named", assignee: "core-worker@a" });
  const { item: claimed, alreadyHeld } = await vault.claim(item.key, "core-worker@a");
  assert.equal(alreadyHeld, false);
  assert.equal(claimed.status, "in_progress");
});

test("a claim on an item someone else holds is refused, names the holder, and writes nothing", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Taken" });
  await vault.claim(item.key, "core-worker@a");
  const bytes = await fileOf(vault, item.key);
  const before = await commitCount(vault.root);

  await assert.rejects(
    vault.claim(item.key, "core-worker@b"),
    /ACME-1 is already claimed by core-worker@a \(status in_progress\)/,
  );
  assert.equal(await fileOf(vault, item.key), bytes);
  assert.equal(await commitCount(vault.root), before);

  // Pre-assigned to someone else while still todo is refused the same way.
  const named = await vault.createItem({ project: "ACME", summary: "Reserved", assignee: "core-worker@a" });
  await assert.rejects(vault.claim(named.key, "core-worker@b"), /already claimed by core-worker@a \(status todo\)/);
});

test("an item that is not todo cannot be claimed, even unassigned", async () => {
  const vault = await gitVault();
  for (const status of ["blocked", "in_review", "done", "disregard"] as const) {
    const item = await vault.createItem({ project: "ACME", summary: status, status });
    await assert.rejects(
      vault.claim(item.key, "core-worker@a"),
      new RegExp(`${item.key} is ${status}, not todo, so it cannot be claimed`),
    );
    assert.equal(vault.getItem(item.key).assignee, undefined);
  }
  // in_progress with nobody on it is not a claim either; it is a transition.
  const started = await vault.createItem({ project: "ACME", summary: "Started", status: "in_progress" });
  await assert.rejects(vault.claim(started.key, "core-worker@a"), /is in_progress, not todo/);
});

test("the same agent holding a blocked item still cannot claim it", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Parked" });
  await vault.claim(item.key, "core-worker@a");
  await vault.transition(item.key, "blocked");
  await assert.rejects(vault.claim(item.key, "core-worker@a"), /is blocked, not todo/);
});

test("claiming again an item the same agent holds in progress succeeds without a write", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Mine" });
  await vault.claim(item.key, "core-worker@a");
  const bytes = await fileOf(vault, item.key);
  const before = await commitCount(vault.root);

  const { item: again, alreadyHeld } = await vault.claim(item.key, "core-worker@a");
  assert.equal(alreadyHeld, true);
  assert.equal(again.assignee, "core-worker@a");
  assert.equal(again.status, "in_progress");
  assert.equal(await fileOf(vault, item.key), bytes, "the file is untouched");
  assert.equal(await commitCount(vault.root), before, "no commit");
});

test("holder names compare exactly, so a different case is a different agent", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Case" });
  await vault.claim(item.key, "core-worker@a");
  await assert.rejects(vault.claim(item.key, "Core-Worker@a"), /already claimed by core-worker@a/);
});

test("a blank or over-long agent name is refused, and a missing key says so", async () => {
  const vault = await gitVault();
  const item = await vault.createItem({ project: "ACME", summary: "Anyone" });
  await assert.rejects(vault.claim(item.key, "   "), /agent name is required/);
  await assert.rejects(vault.claim(item.key, "x".repeat(121)), /at most 120 characters/);
  assert.equal(vault.getItem(item.key).status, "todo");
  await assert.rejects(vault.claim("ACME-99", "core-worker@a"), /No item with key ACME-99/);
});
