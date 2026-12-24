/**
 * Smoke-tests a built embed folder: the exact files a tag push would attach to
 * its release (TV-52). CI runs it on `dist-embed/` after `npm run build:embed`,
 * on every Node version in its matrix, so a change that breaks the bundled
 * server or host fails in the PR that made it, on the runtime SessionsAI loads
 * it in (Node 24) and the next one.
 *
 * scripts/build-embed.test.mts checks a build it makes itself, in a temporary
 * folder. This checks the folder that is actually going to be shipped, after
 * copying it somewhere with no node_modules or package.json above it, so a
 * stray require cannot be satisfied by the repo's own dependencies.
 *
 *   tsx scripts/smoke-embed.mts [dir]     (default dist-embed)
 *
 * It checks, in order:
 * - the folder matches its manifest (embed-release.mts's readEmbedFolder);
 * - host.cjs opens a new temporary vault, writes a project and an item, and
 *   reads them back in a snapshot;
 * - host.cjs loads, in a second vault, an item file with numbers zod 3 took
 *   and zod 4 alone would refuse (rank and bytes above 2^53, estimate .inf),
 *   and a save keeps them as written (TV-70);
 * - rules.cjs loads and its rules answer;
 * - mcp-server.cjs, under this Node with VAULT_GIT=1 on that vault, answers
 *   `initialize` with the manifest's version and the path of the vault's
 *   PROTOCOL.md, lists every tool the source registers, lists the item from a
 *   `vault_ready` call, and returns PROTOCOL.md exactly from
 *   `vault_get_protocol` (TV-108).
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { readEmbedFolder } from "./embed-release.mjs";
import { isMain, REPO_ROOT } from "./shared.mjs";

interface VaultServiceLike {
  init(root: string): Promise<unknown>;
  createProject(input: { key: string; name: string }): Promise<unknown>;
  createItem(input: { project: string; summary: string }): Promise<{ key: string }>;
  snapshot(): Promise<{ items: { key: string; summary: string }[] }>;
  stopWatching(): Promise<void>;
}

type Message = { id?: number; result?: Record<string, unknown>; error?: unknown };

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** The tool names the server's source registers, read from the source itself. */
export function registeredToolNames(source: string): string[] {
  return [...source.matchAll(/server\.registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!).sort();
}

async function smokeHost(dir: string, vaultDir: string): Promise<string> {
  const host = createRequire(dir + path.sep)(path.join(dir, "host.cjs")) as {
    VaultService?: new () => VaultServiceLike;
  };
  check(typeof host.VaultService === "function", "host.cjs does not export a VaultService class");
  const svc = new host.VaultService();
  try {
    await svc.init(vaultDir);
    await svc.createProject({ key: "SMOKE", name: "Smoke" });
    const item = await svc.createItem({ project: "SMOKE", summary: "Written through host.cjs" });
    const snap = await svc.snapshot();
    check(
      snap.items.some((i) => i.key === item.key && i.summary === "Written through host.cjs"),
      `host.cjs wrote ${item.key} but its snapshot does not have it`,
    );
    console.log(`  host.cjs: opened a vault, wrote ${item.key} and read it back`);
    return item.key;
  } finally {
    await svc.stopWatching();
  }
}

/**
 * An item file carrying numbers zod 4 would refuse but zod 3 took: a rank and
 * attachment bytes above 2^53 and `estimate: .inf` (TV-70). host.cjs must load
 * it, with the values intact, and a save through it must keep them as written.
 */
async function smokeHostOldNumbers(dir: string, vaultDir: string): Promise<void> {
  const host = createRequire(dir + path.sep)(path.join(dir, "host.cjs")) as {
    VaultService: new () => Omit<VaultServiceLike, "snapshot"> & {
      snapshot(): Promise<{ items: { key: string; rank?: number; estimate?: number; attachments: { bytes?: number }[] }[] }>;
      updateItem(key: string, patch: { summary: string }): Promise<unknown>;
    };
  };
  const first = new host.VaultService();
  let key: string;
  try {
    await first.init(vaultDir);
    await first.createProject({ key: "NUMS", name: "Numbers" });
    key = (await first.createItem({ project: "NUMS", summary: "Numbers zod 3 took" })).key;
  } finally {
    await first.stopWatching();
  }
  const file = readdirSync(vaultDir, { recursive: true, encoding: "utf8" })
    .map((rel) => path.join(vaultDir, rel))
    .find((p) => p.endsWith(".md") && /^key: NUMS-1$/m.test(readFileSync(p, "utf8")));
  check(file, "host.cjs wrote NUMS-1 but no file has it");
  const edited = readFileSync(file, "utf8")
    .replace(/^priority: medium$/m, "priority: medium\nestimate: .inf")
    .replace(/^sync:$/m, "rank: 10000000000000000\nattachments:\n  - path: attachments/a.bin\n    bytes: 18014398509481984\nsync:");
  writeFileSync(file, edited);

  const second = new host.VaultService();
  try {
    await second.init(vaultDir);
    const item = (await second.snapshot()).items.find((i) => i.key === key);
    check(item, `host.cjs did not load ${key} with a rank of 1e16, bytes above 2^53 and estimate .inf`);
    check(
      item.rank === 1e16 && item.estimate === Infinity && item.attachments[0]?.bytes === 18014398509481984,
      `host.cjs loaded ${key} with the wrong numbers: ${JSON.stringify(item)}`,
    );
    await second.updateItem(key, { summary: "Saved through host.cjs" });
    const saved = readFileSync(file, "utf8");
    for (const line of ["estimate: .inf", "rank: 10000000000000000", "    bytes: 18014398509481984"]) {
      check(saved.split(/\r?\n/).includes(line), `a save through host.cjs lost "${line}"`);
    }
  } finally {
    await second.stopWatching();
  }
  console.log(`  host.cjs: loaded and saved ${key} with rank 1e16, bytes above 2^53 and estimate .inf`);
}

function smokeRules(dir: string): void {
  const rules = createRequire(dir + path.sep)(path.join(dir, "rules.cjs")) as Record<string, unknown>;
  const isClosed = rules.isClosed as ((s: string) => boolean) | undefined;
  check(typeof isClosed === "function", "rules.cjs does not export isClosed");
  check(isClosed("disregard") && !isClosed("in_progress"), "rules.cjs's isClosed answers wrongly");
  const isHandoff = rules.isHandoff as ((c: { body: string }) => boolean) | undefined;
  check(typeof isHandoff === "function", "rules.cjs does not export isHandoff");
  check(
    isHandoff({ body: "HANDOFF  \r\nState: x" }) && !isHandoff({ body: "HANDOFF notes" }),
    "rules.cjs's isHandoff answers wrongly",
  );
  console.log(`  rules.cjs: ${Object.keys(rules).length} exports, isClosed and isHandoff answer`);
}

async function smokeServer(dir: string, vaultDir: string, version: string, itemKey: string): Promise<void> {
  execFileSync("git", ["init", "-q"], { cwd: vaultDir });
  execFileSync("git", ["config", "user.name", "embed-smoke"], { cwd: vaultDir });
  execFileSync("git", ["config", "user.email", "embed-smoke@example.invalid"], { cwd: vaultDir });
  const protocol = "# Rules\r\n\r\nRésumé, 日本語, 🚀.\n";
  writeFileSync(path.join(vaultDir, "PROTOCOL.md"), protocol);

  const child = spawn(process.execPath, [path.join(dir, "mcp-server.cjs")], {
    cwd: os.tmpdir(),
    env: { ...process.env, VAULT_DIR: vaultDir, VAULT_GIT: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));

  const waiting = new Map<number, (m: Message) => void>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line) as Message;
      if (message.id !== undefined) waiting.get(message.id)?.(message);
    }
  });
  const exited = new Promise<never>((_, reject) =>
    child.once("exit", (code) => reject(new Error(`mcp-server.cjs exited with ${code}; stderr: ${stderr}`))),
  );
  exited.catch(() => {});

  let nextId = 1;
  const send = (method: string, params: Record<string, unknown>): Promise<Message> => {
    const id = nextId++;
    const reply = new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${method} reply within 20s; stderr: ${stderr}`)), 20_000);
      waiting.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return Promise.race([reply, exited]);
  };

  try {
    const init = await send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "embed-smoke", version: "0" },
    });
    const served = (init.result?.serverInfo as { version?: string } | undefined)?.version;
    check(served === version, `initialize reports version ${String(served)}; the manifest says ${version}`);
    const instructions = String(init.result?.instructions);
    check(
      instructions.includes(path.join(vaultDir, "PROTOCOL.md")),
      `the instructions do not give the path of PROTOCOL.md: ${instructions}`,
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const list = await send("tools/list", {});
    const names = ((list.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
    const expected = registeredToolNames(
      readFileSync(path.join(REPO_ROOT, "packages", "core", "src", "mcp-server.ts"), "utf8"),
    );
    check(expected.length > 30, `scraped only ${expected.length} tool names from mcp-server.ts`);
    const missing = expected.filter((n) => !names.includes(n));
    const extra = names.filter((n) => !expected.includes(n));
    check(
      missing.length === 0 && extra.length === 0,
      `tools/list differs from the source: missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"}`,
    );

    const ready = await send("tools/call", { name: "vault_ready", arguments: {} });
    check(ready.error === undefined && ready.result?.isError !== true, `vault_ready failed: ${JSON.stringify(ready)}`);
    const text = (ready.result?.content as { text: string }[] | undefined)?.[0]?.text ?? "";
    check(text.includes(itemKey), `vault_ready does not list ${itemKey}: ${text}`);

    const rules = await send("tools/call", { name: "vault_get_protocol", arguments: {} });
    const returned = rules.result?.content as { text: string }[] | undefined;
    check(
      returned?.length === 1 && returned[0]!.text === protocol,
      `vault_get_protocol did not return PROTOCOL.md exactly: ${JSON.stringify(rules)}`,
    );
    console.log(
      `  mcp-server.cjs: initialize (version ${version}), tools/list (${names.length} tools), vault_ready lists ${itemKey}, vault_get_protocol returns PROTOCOL.md`,
    );
  } finally {
    // On Windows a running server holds the vault open, and the caller's
    // rmSync would fail on it, so wait until it is gone.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await gone;
    }
  }
}

/** Runs every check above against `dir`. Throws on the first failure. */
export async function smokeEmbed(dir: string): Promise<void> {
  const { manifest, assets } = readEmbedFolder(dir);
  console.log(`${dir} matches its manifest (${assets.length} files, version ${manifest.version}, ${manifest.node})`);
  console.log(`Running it on Node ${process.versions.node}:`);

  const scratch = mkdtempSync(path.join(os.tmpdir(), "tv-embed-smoke-"));
  try {
    const copy = path.join(scratch, "embed");
    cpSync(dir, copy, { recursive: true });
    const vaultDir = path.join(scratch, "vault");
    mkdirSync(vaultDir);
    const itemKey = await smokeHost(copy, vaultDir);
    const numbersVault = path.join(scratch, "numbers-vault");
    mkdirSync(numbersVault);
    await smokeHostOldNumbers(copy, numbersVault);
    smokeRules(copy);
    await smokeServer(copy, vaultDir, manifest.version, itemKey);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (isMain(import.meta.url)) {
  try {
    await smokeEmbed(path.resolve(process.argv[2] ?? path.join(REPO_ROOT, "dist-embed")));
    console.log("The embed works.");
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
