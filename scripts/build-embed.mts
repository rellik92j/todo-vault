/**
 * Builds the files SessionsAI vendors into its extension: the vault's MCP
 * server and its host service as self-contained CommonJS bundles, the pure
 * rules its native views share with the desktop, the notices for everything
 * bundled into them, and a manifest that says what was built (TV-51, under
 * TV-48). EMBED.md is the contract; this is what produces it.
 *
 * Built here rather than in SessionsAI so a change that breaks the bundle
 * fails in this repo's CI, not at SessionsAI's next sync.
 *
 * Run it as `npm run build:embed` from the root, which builds core first:
 * host.cjs reaches core through the `todo-vault` package, whose exports point
 * at packages/core/dist. `-- --target node26` overrides the default target.
 *
 * Settings, and why:
 * - Unminified, so a stack trace in a SessionsAI bug report is readable. The
 *   VSIX is a zip, so the size mostly comes back anyway.
 * - No sourcemaps: they would be more files, and they embed source paths.
 * - `absWorkingDir` is the repo root, so the path comments esbuild writes are
 *   repo-relative and two builds of one commit differ only in the manifest's
 *   `builtAt`.
 * - Nothing is external but Node builtins. Any other external, or any esbuild
 *   warning, fails the build, so a dependency that cannot bundle is caught
 *   here.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import process from "node:process";

import { build, type Metafile } from "esbuild";

import { isMain, REPO_ROOT } from "./shared.mjs";

/** The default esbuild target. SessionsAI's floor is VS Code ^1.123.0, Node 24 (SA-441). */
export const DEFAULT_TARGET = "node24";

/** The lowest Node major a target may name: core's `engines` floor. */
export const MIN_NODE_MAJOR = 24;

/** Bumped only when the contract in EMBED.md changes incompatibly. */
export const MANIFEST_VERSION = 1;

export const MANIFEST_NAME = "embed-manifest.json";
export const NOTICES_NAME = "THIRD-PARTY-NOTICES.txt";

/** Every file the build leaves in its output folder, and nothing else. */
export const EMBED_FILES = ["mcp-server.cjs", "host.cjs", "rules.cjs", NOTICES_NAME, MANIFEST_NAME] as const;

/** The core subpaths rules.cjs re-exports, flat, under their own names. */
export const RULES_SUBPATHS = ["ordering", "item-form", "link-rows", "open-target", "constants"] as const;

/** Licenses whose notice travelling with the code is all they ask. */
export const ALLOWED_LICENSES = ["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0"] as const;

export interface ManifestFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface EmbedManifest {
  manifestVersion: number;
  version: string;
  sha: string | null;
  dirty: boolean;
  builtAt: string;
  node: string;
  files: ManifestFile[];
}

export interface BundledPackage {
  name: string;
  version: string;
  license: string;
  /** Repo-relative, forward slashes, e.g. `node_modules/zod`. */
  dir: string;
  /** Which of the three bundles carry it, sorted. */
  bundles: string[];
}

export interface EmbedResult {
  outDir: string;
  manifest: EmbedManifest;
  /** esbuild's warnings across all three bundles. The build throws if there are any, so this is [] on return. */
  warnings: string[];
  /** Every external import across the bundles: Node builtins only. */
  externals: string[];
  packages: BundledPackage[];
}

/** Returns the target if it names Node 24 or later, as `node<major>`; throws otherwise. */
export function parseTarget(target: string): string {
  const match = /^node(\d+)$/.exec(target);
  if (!match || Number(match[1]) < MIN_NODE_MAJOR) {
    throw new Error(
      `--target must be node${MIN_NODE_MAJOR} or later, written as node<major> (e.g. ${DEFAULT_TARGET}); got "${target}"`,
    );
  }
  return target;
}

interface BundleSpec {
  file: (typeof EMBED_FILES)[number];
  platform: "node" | "neutral";
  entry: { entryPoints: string[] } | { stdin: { contents: string; resolveDir: string; sourcefile: string } };
}

function bundleSpecs(root: string): BundleSpec[] {
  return [
    {
      file: "mcp-server.cjs",
      platform: "node",
      entry: { entryPoints: [path.join(root, "packages", "core", "src", "mcp-server.ts")] },
    },
    {
      file: "host.cjs",
      platform: "node",
      entry: { entryPoints: [path.join(root, "packages", "host", "src", "index.ts")] },
    },
    {
      // Neutral, so a Node builtin cannot get in: SessionsAI loads this in its
      // webview bundle as well as its extension host.
      file: "rules.cjs",
      platform: "neutral",
      entry: {
        stdin: {
          contents: RULES_SUBPATHS.map((sub) => `export * from "todo-vault/${sub}";`).join("\n") + "\n",
          resolveDir: path.join(root, "packages", "host"),
          sourcefile: "rules-entry.js",
        },
      },
    },
  ];
}

/** `node_modules/<pkg>` for an esbuild input path, using the innermost node_modules; null for first-party code. */
function packageDirOf(input: string): string | null {
  const marker = "node_modules/";
  const at = input.lastIndexOf(marker);
  if (at < 0) return null;
  const rest = input.slice(at + marker.length).split("/");
  const nameParts = rest[0]!.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  return input.slice(0, at + marker.length) + nameParts.join("/");
}

function licenseOf(pkg: { license?: unknown }): string | null {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license === "object" && typeof (pkg.license as { type?: unknown }).type === "string") {
    return (pkg.license as { type: string }).type;
  }
  return null;
}

function collectPackages(root: string, metafiles: Map<string, Metafile>): BundledPackage[] {
  const byDir = new Map<string, Set<string>>();
  for (const [file, meta] of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const dir = packageDirOf(input.replaceAll("\\", "/"));
      if (!dir) continue;
      if (!byDir.has(dir)) byDir.set(dir, new Set());
      byDir.get(dir)!.add(file);
    }
  }
  const packages: BundledPackage[] = [];
  for (const [dir, bundles] of byDir) {
    const pkg = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8")) as {
      name: string;
      version: string;
      license?: unknown;
    };
    const license = licenseOf(pkg);
    if (!license || !(ALLOWED_LICENSES as readonly string[]).includes(license)) {
      throw new Error(`${pkg.name}@${pkg.version} (${dir}) has license ${license ?? "none"}, not one of ${ALLOWED_LICENSES.join(", ")}`);
    }
    packages.push({ name: pkg.name, version: pkg.version, license, dir, bundles: [...bundles].sort() });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** The LICENSE (or LICENCE, COPYING) and NOTICE texts in a package folder. Throws if there is no license file. */
function legalTexts(root: string, pkg: BundledPackage): { license: string; notice: string | null } {
  const entries = readdirSync(path.join(root, pkg.dir));
  const licenseFile = entries.find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  if (!licenseFile) throw new Error(`${pkg.name}@${pkg.version} has no LICENSE file in ${pkg.dir}`);
  const noticeFile = entries.find((f) => /^notice(\.(md|txt))?$/i.test(f));
  const read = (f: string) => readFileSync(path.join(root, pkg.dir, f), "utf8").replace(/\r\n/g, "\n").trimEnd();
  return { license: read(licenseFile), notice: noticeFile ? read(noticeFile) : null };
}

function noticesText(root: string, packages: BundledPackage[]): string {
  const rule = "=".repeat(78);
  const own = readFileSync(path.join(root, "LICENSE"), "utf8").replace(/\r\n/g, "\n").trimEnd();
  const parts = [
    "THIRD-PARTY NOTICES for the todo-vault embed bundles (mcp-server.cjs, host.cjs, rules.cjs)",
    "",
    "todo-vault itself:",
    "",
    own,
    "",
    "The bundles also contain the following packages, under the licenses below.",
  ];
  for (const pkg of packages) {
    const { license, notice } = legalTexts(root, pkg);
    parts.push("", rule, `${pkg.name}@${pkg.version} (${pkg.license}), in ${pkg.bundles.join(", ")}`, rule, "", license);
    if (notice) parts.push("", "NOTICE:", "", notice);
  }
  return parts.join("\n") + "\n";
}

function gitState(root: string): { sha: string | null; dirty: boolean } {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (head.status !== 0) return { sha: null, dirty: false };
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  return { sha: head.stdout.trim(), dirty: status.status === 0 && status.stdout.trim() !== "" };
}

function describeFile(dir: string, name: string): ManifestFile {
  const bytes = readFileSync(path.join(dir, name));
  return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Empties `outDir` and builds the embed into it. Throws, leaving whatever was
 * written so far, if esbuild warns or fails, if anything but a Node builtin
 * stays external, or if a bundled package's license is missing or not allowed.
 */
export async function buildEmbed(options: { outDir: string; target?: string; root?: string }): Promise<EmbedResult> {
  const root = options.root ?? REPO_ROOT;
  const target = parseTarget(options.target ?? DEFAULT_TARGET);
  const outDir = path.resolve(options.outDir);
  if (!existsSync(path.join(root, "packages", "core", "dist", "index.js"))) {
    throw new Error("packages/core/dist is missing: run `npm run build -w todo-vault` first (npm run build:embed does)");
  }

  rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(outDir, { recursive: true });

  const metafiles = new Map<string, Metafile>();
  const warnings: string[] = [];
  for (const spec of bundleSpecs(root)) {
    const result = await build({
      ...spec.entry,
      bundle: true,
      format: "cjs",
      platform: spec.platform,
      target,
      minify: false,
      sourcemap: false,
      legalComments: "eof",
      absWorkingDir: root,
      outfile: path.join(outDir, spec.file),
      metafile: true,
      logLevel: "silent",
    });
    warnings.push(...result.warnings.map((w) => `${spec.file}: ${w.text}`));
    metafiles.set(spec.file, result.metafile);
  }
  if (warnings.length > 0) throw new Error(`esbuild warned:\n${warnings.join("\n")}`);

  const externals = [
    ...new Set(
      [...metafiles.values()].flatMap((m) =>
        Object.values(m.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)),
      ),
    ),
  ].sort();
  const stray = externals.filter((p) => !isBuiltin(p));
  if (stray.length > 0) throw new Error(`these stayed external but are not Node builtins: ${stray.join(", ")}`);

  const packages = collectPackages(root, metafiles);
  writeFileSync(path.join(outDir, NOTICES_NAME), noticesText(root, packages));

  const core = JSON.parse(readFileSync(path.join(root, "packages", "core", "package.json"), "utf8")) as { version: string };
  const manifest: EmbedManifest = {
    manifestVersion: MANIFEST_VERSION,
    version: core.version,
    ...gitState(root),
    builtAt: new Date().toISOString(),
    node: target,
    files: EMBED_FILES.filter((f) => f !== MANIFEST_NAME)
      .map((f) => describeFile(outDir, f))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
  writeFileSync(path.join(outDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n");

  return { outDir, manifest, warnings, externals, packages };
}

function targetFromArgv(argv: string[]): string {
  const at = argv.findIndex((a) => a === "--target" || a.startsWith("--target="));
  if (at < 0) return DEFAULT_TARGET;
  const arg = argv[at]!;
  return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : (argv[at + 1] ?? "");
}

if (isMain(import.meta.url)) {
  try {
    const outDir = path.join(REPO_ROOT, "dist-embed");
    const { manifest } = await buildEmbed({ outDir, target: targetFromArgv(process.argv.slice(2)) });
    console.log(`Built the embed for ${manifest.node} into ${outDir}:`);
    for (const f of manifest.files) {
      console.log(`  ${f.name.padEnd(24)} ${String(f.bytes).padStart(9)} bytes  ${f.sha256}`);
    }
    console.log(`  ${MANIFEST_NAME}  version ${manifest.version}, sha ${manifest.sha ?? "unknown"}${manifest.dirty ? " (dirty)" : ""}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
