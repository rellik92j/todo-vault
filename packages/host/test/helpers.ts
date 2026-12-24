import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Vault } from "todo-vault";

import { VaultService, type VaultServiceOptions } from "../src/index.js";

export { sleep };

export interface Fixture {
  svc: VaultService;
  /** A second Vault on the same folder: a stand-in for an external Claude or an MCP server. */
  outside: Vault;
  dir: string;
  /** The key of the one item the fixture starts with. */
  key: string;
}

/**
 * A service open on a fresh vault with project ACME and one item in it.
 * `before` runs on the service before it opens, for `useSyncedRoots`, which
 * only reaches a vault opened after it.
 */
export async function fixture(
  options: VaultServiceOptions = {},
  before?: (svc: VaultService) => void,
): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-"));
  const seed = await Vault.init(dir);
  await seed.createProject({ key: "ACME", name: "Acme" });
  const key = (await seed.createItem({ project: "ACME", summary: "Seed item" })).key;
  const svc = new VaultService(options);
  before?.(svc);
  await svc.open(dir);
  const outside = await Vault.open(dir);
  return { svc, outside, dir, key };
}

export async function finish(f: { svc: VaultService; dir: string }): Promise<void> {
  await f.svc.stopWatching();
  await fs.rm(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * Give chokidar time to finish its initial scan. With ignoreInitial on, a file
 * written before the watcher is ready can be missed, which would read as a
 * failed test rather than the setup race it is.
 */
export function watcherSettles(): Promise<void> {
  return sleep(600);
}

/**
 * Stop the watcher, and wait out the check the service makes when it is first
 * ready (TV-105), which may be running already. After this nothing reads the
 * vault but what the test does.
 */
export async function stopWatchingFully(svc: VaultService): Promise<void> {
  await svc.stopWatching();
  await svc.snapshot();
}

/** Poll until `check` holds, or fail after `timeoutMs`. Steadier on CI than a fixed sleep. */
export async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(25);
  }
}
