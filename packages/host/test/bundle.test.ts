/**
 * The host bundles into one CommonJS file with core and chokidar inside it, and
 * that file runs on its own: what SessionsAI's extension host loads (TV-48,
 * TV-51). The settings are the command in TV-49's "Done when", run through
 * esbuild's API because the repo has no esbuild CLI shim. No target is set:
 * the embed build owns that choice.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import { build, type Metafile } from "esbuild";

import type * as Host from "../src/index.js";

const hostDir = fileURLToPath(new URL("..", import.meta.url));

let outDir: string;
let vaultDir: string;
let outfile: string;
let metafile: Metafile;
let warnings: string[];

before(async () => {
  // os.tmpdir(), not under the repo, so no node_modules or package.json is
  // above the bundle for a stray require to find.
  outDir = mkdtempSync(path.join(os.tmpdir(), "tv-host-bundle-"));
  vaultDir = mkdtempSync(path.join(os.tmpdir(), "tv-host-bundle-vault-"));
  outfile = path.join(outDir, "host.cjs");
  const result = await build({
    entryPoints: [path.join(hostDir, "src", "index.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    metafile: true,
    logLevel: "silent",
  });
  metafile = result.metafile;
  warnings = result.warnings.map((w) => w.text);
});

after(() => {
  rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(vaultDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("the host bundles into CommonJS with no warnings", () => {
  assert.deepEqual(warnings, []);
});

test("the bundle imports nothing but Node builtins, so no electron", () => {
  const externals = Object.values(metafile.outputs).flatMap((o) =>
    o.imports.filter((i) => i.external).map((i) => i.path),
  );
  assert.ok(!externals.includes("electron"), "the bundle requires electron");
  assert.deepEqual(
    externals.filter((p) => !isBuiltin(p)),
    [],
    "everything but Node builtins is bundled in",
  );
  // And core and chokidar really are inside it. Input paths are relative to
  // the working folder, which is packages/host under `npm test -w`.
  const inputs = Object.keys(metafile.inputs);
  assert.ok(inputs.some((i) => i.includes("core/dist/")), "core is bundled");
  assert.ok(inputs.some((i) => i.includes("node_modules/chokidar/")), "chokidar is bundled");
});

test("nothing from the desktop app reaches the bundle", () => {
  const inputs = Object.keys(metafile.inputs);
  assert.deepEqual(
    inputs.filter((i) => i.includes("apps/desktop")),
    [],
  );
});

/** Module specifiers named by static, dynamic and require imports in `text`. */
function importedSpecifiers(text: string): string[] {
  const specs: string[] = [];
  for (const match of text.matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*["'`]([^"'`]+)["'`]/g)) {
    specs.push(match[1]!);
  }
  return specs;
}

function isForbidden(spec: string): boolean {
  return (
    spec === "electron" ||
    spec.startsWith("electron/") ||
    spec.startsWith("@shared") ||
    spec.includes("apps/desktop")
  );
}

/** Every .ts file under `dir`, at any depth, as paths relative to `dir`. */
function tsFilesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .sort();
}

test("the source scan catches static, dynamic and require imports of forbidden modules", () => {
  const sample = [
    'import a from "electron";',
    'const b = await import("electron");',
    "const c = require('electron/main');",
    'import("@shared/types");',
    'export { d } from "../../apps/desktop/x";',
    'import ok from "node:fs";',
  ].join("\n");
  assert.deepEqual(importedSpecifiers(sample).filter(isForbidden), [
    "electron",
    "electron",
    "electron/main",
    "@shared/types",
    "../../apps/desktop/x",
  ]);
});

test("the host's source imports no electron, @shared alias or desktop path", () => {
  const srcDir = path.join(hostDir, "src");
  const files = tsFilesUnder(srcDir);
  assert.ok(files.length > 0, "the scan found no source files");
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(srcDir, file), "utf8");
    for (const spec of importedSpecifiers(text)) {
      if (isForbidden(spec)) offenders.push(`${file}: ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the bundle requires on its own and opens, writes and reads a vault", async () => {
  const host = createRequire(outfile)(outfile) as typeof Host;
  const svc = new host.VaultService();
  try {
    const empty = await host.VaultService.isEmptyish(vaultDir);
    assert.equal(empty, true);
    await svc.init(vaultDir);
    await svc.createProject({ key: "ACME", name: "Acme" });
    const item = await svc.createItem({ project: "ACME", summary: "Written through host.cjs" });
    const snap = await svc.snapshot();
    assert.ok(snap.items.some((i) => i.key === item.key && i.summary === "Written through host.cjs"));
    assert.equal(snap.projects[0]?.openItems, 1);
  } finally {
    await svc.stopWatching();
  }
});
