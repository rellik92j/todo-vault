/**
 * The MCP server and the CLI bundle into a single CommonJS file that runs on
 * its own: no --define, no banner, no package.json beside it. That is what an
 * editor extension shipping the vault server needs (TV-40, for TV-51's embed
 * target). The settings are exactly the command in TV-40's "Done when"; in
 * particular no target is set here, since the embed build owns that choice.
 */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";

import { build } from "esbuild";

import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);
const coreDir = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(coreDir, "package.json"), "utf8")) as { version: string };

let outDir: string;
let vaultDir: string;
const children: ChildProcess[] = [];

before(async () => {
  // os.tmpdir(), not anywhere under the repo, so no package.json is anywhere
  // above the bundle for it to find.
  outDir = mkdtempSync(path.join(os.tmpdir(), "tv-cjs-bundle-"));
  vaultDir = mkdtempSync(path.join(os.tmpdir(), "tv-cjs-vault-"));
  await Vault.init(vaultDir);
});

after(() => {
  // A hung handshake must not leave a process holding the temp folders open on
  // Windows, where an open handle makes the rmSync fail.
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(vaultDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function bundle(entry: string, outName: string): Promise<string> {
  const outfile = path.join(outDir, outName);
  const result = await build({
    entryPoints: [path.join(coreDir, "src", entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  // The import.meta read this replaced showed up here first, as
  // empty-import-meta, before it crashed the bundle at start-up.
  assert.deepEqual(
    result.warnings.map((w) => w.text),
    [],
    "esbuild warned while bundling " + entry,
  );
  return outfile;
}

test("the CJS-bundled MCP server answers initialize with the package version", async () => {
  const server = await bundle("mcp-server.ts", "mcp-server.cjs");

  const env = { ...process.env, VAULT_DIR: vaultDir };
  delete env.VAULT_GIT;
  const child = spawn(process.execPath, [server], { cwd: outDir, env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);

  try {
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));

    const response = await new Promise<{ id: number; result?: { serverInfo?: { version?: string } } }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no initialize response within 20s; stderr: ${stderr}`)),
          20_000,
        );
        let buffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          buffer += chunk;
          let newline: number;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const message = JSON.parse(line) as { id?: number };
            if (message.id === 1) {
              clearTimeout(timer);
              resolve(message as { id: number });
            }
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`server exited with ${code} before answering; stderr: ${stderr}`));
        });
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "cjs-bundle-test", version: "0" },
            },
          }) + "\n",
        );
      },
    );

    assert.equal(response.result?.serverInfo?.version, pkg.version);
  } finally {
    child.kill();
  }
});

test("the CJS-bundled CLI prints the package version", async () => {
  const cli = await bundle("cli.ts", "cli.cjs");
  const { stdout } = await execFileAsync(process.execPath, [cli, "--version"], { cwd: outDir });
  assert.equal(stdout, `${pkg.version}\n`);
});
