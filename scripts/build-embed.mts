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
 * - zod 4's locales are cut to English (TV-73), the only one core uses, by
 *   `englishOnlyZodLocales`. Any other locale file in a bundle fails the build.
 *
 * The declarations (TV-63) are `host.d.cts` and `rules.d.cts`, not `.d.ts`:
 * TypeScript pairs `./host.cjs` only with `./host.d.cts`, under every module
 * resolution mode, and would leave `host.d.ts` beside it unread. Each is one
 * self-contained file from dts-bundle-generator, with core's types and the zod
 * types core's schema is written in inlined, so a consumer needs no
 * `todo-vault` or `zod` package. The only import left is `node:events` in
 * host.d.cts (VaultService extends EventEmitter), which @types/node provides.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { generateDtsBundle } from "dts-bundle-generator";
import { build, type Metafile, type Plugin } from "esbuild";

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
export const EMBED_FILES = [
  "mcp-server.cjs",
  "host.cjs",
  "host.d.cts",
  "rules.cjs",
  "rules.d.cts",
  NOTICES_NAME,
  MANIFEST_NAME,
] as const;

/** The core subpaths rules.cjs re-exports, flat, under their own names. */
export const RULES_SUBPATHS = [
  "ordering", "item-form", "link-rows", "open-target", "handoff", "description", "description-editor", "constants",
] as const;

/** The packages whose types the declaration files carry inlined, rather than importing them. */
export const INLINED_TYPE_PACKAGES = ["todo-vault", "zod"] as const;

/**
 * Core's plain data types, which both declaration files export by name
 * though host's source exports none of them and rules' only some (TV-66), so a consumer can write `Item` rather than
 * `VaultSnapshot["items"][number]`. Types only: host.cjs and rules.cjs are
 * unchanged at runtime.
 */
export const CORE_DATA_TYPES = [
  "Item", "Project", "Comment", "Link", "Attachment", "ScratchNote",
  "Status", "ItemType", "Priority", "Cadence", "LinkType", "SyncState",
] as const;

/**
 * The ones rules.d.cts adds to what its subpaths export. The rest are in
 * `todo-vault/constants`, which rules already re-exports whole.
 */
const RULES_ADDED_TYPES = ["Item", "Project", "Comment", "Link", "Attachment", "ScratchNote"] as const;

/** rules.cjs's entry: one `export *` line per subpath. */
function rulesEntrySource(): string {
  return RULES_SUBPATHS.map((sub) => `export * from "todo-vault/${sub}";`).join("\n") + "\n";
}

/**
 * The entries the declarations are built from: each bundle's entry plus an
 * `export type` of core's data types. `todo-vault/schema` and `#host` resolve
 * through the build's `paths`; schema is not a public subpath, and is only
 * read for its types.
 */
function declarationEntrySources(): { host: string; rules: string } {
  const typeLine = (names: readonly string[]) => `export type { ${names.join(", ")} } from "todo-vault/schema";\n`;
  return {
    host: `export * from "#host";\n${typeLine(CORE_DATA_TYPES)}`,
    rules: rulesEntrySource() + typeLine(RULES_ADDED_TYPES),
  };
}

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
  /** Which bundles and declaration files carry it, sorted. */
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

/**
 * zod 4's locale index, as esbuild's input paths name it. zod's classic and
 * core entries re-export it whole as `z.locales`, and esbuild cannot drop the
 * 63 locales nobody calls, which put about 340 KB of message tables into each
 * of host.cjs and mcp-server.cjs (TV-73).
 */
const ZOD_LOCALE_INDEX_RE = /[\\/]node_modules[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/;

/** The zod 4 locale files a bundle may carry: English, the default, and the index that names it. */
const ZOD_LOCALES_KEPT = ["en.js", "index.js"] as const;

/**
 * Loads zod 4's locale index as a stub that exports `en` alone, so
 * `z.locales` is `{ en }` in the bundles. Error messages do not change: zod
 * sets English as its default through `locales/en.js` directly, not through
 * the index. Nothing bundled calls `z.config(z.locales.<other>())`;
 * `assertOnlyEnglishLocales` fails the build if a locale file arrives some
 * other way.
 */
export const englishOnlyZodLocales: Plugin = {
  name: "english-only-zod-locales",
  setup(b) {
    b.onLoad({ filter: ZOD_LOCALE_INDEX_RE }, (args) => ({
      contents: 'export { default as en } from "./en.js";\n',
      loader: "js",
      resolveDir: path.dirname(args.path),
    }));
  },
};

/**
 * The zod 4 locale files (`node_modules/zod/v4/locales/*`) a metafile's
 * inputs name other than those in ZOD_LOCALES_KEPT, sorted. Exported for the
 * test.
 */
export function strayZodLocales(meta: Metafile): string[] {
  return Object.keys(meta.inputs)
    .map((input) => input.replaceAll("\\", "/"))
    .filter((input) => {
      const m = /node_modules\/zod\/v4\/locales\/([^/]+)$/.exec(input);
      return m !== null && !(ZOD_LOCALES_KEPT as readonly string[]).includes(m[1]!);
    })
    .sort();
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
          contents: rulesEntrySource(),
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

/**
 * `typesIn` maps a package folder (`node_modules/zod`) to the declaration
 * files that carry its types inlined, which count as carrying it like a
 * bundle does.
 */
function collectPackages(
  root: string,
  metafiles: Map<string, Metafile>,
  typesIn: ReadonlyMap<string, readonly string[]>,
): BundledPackage[] {
  const byDir = new Map<string, Set<string>>();
  const add = (dir: string, file: string) => {
    if (!byDir.has(dir)) byDir.set(dir, new Set());
    byDir.get(dir)!.add(file);
  };
  for (const [file, meta] of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const dir = packageDirOf(input.replaceAll("\\", "/"));
      if (dir) add(dir, file);
    }
  }
  for (const [dir, files] of typesIn) for (const file of files) add(dir, file);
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

/**
 * The packages the bundles and declarations carry, and the notices file's
 * text. Throws if a package's license is missing or not in ALLOWED_LICENSES,
 * or if it has no LICENSE file, which fails the build. `root` is the folder
 * the metafiles' input paths are relative to (esbuild's `absWorkingDir`).
 * Exported for the test, which runs it over a fixture package.
 */
export function thirdPartyNotices(
  root: string,
  metafiles: Map<string, Metafile>,
  typesIn: ReadonlyMap<string, readonly string[]> = new Map(),
): { packages: BundledPackage[]; text: string } {
  const packages = collectPackages(root, metafiles, typesIn);
  const rule = "=".repeat(78);
  const own = readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8").replace(/\r\n/g, "\n").trimEnd();
  const parts = [
    "THIRD-PARTY NOTICES for the todo-vault embed bundles (mcp-server.cjs, host.cjs, rules.cjs)",
    "and their declarations (host.d.cts, rules.d.cts)",
    "",
    "todo-vault itself:",
    "",
    own,
    "",
    "The bundles and declarations also contain the following packages, under the licenses below.",
  ];
  for (const pkg of packages) {
    const { license, notice } = legalTexts(root, pkg);
    parts.push("", rule, `${pkg.name}@${pkg.version} (${pkg.license}), in ${pkg.bundles.join(", ")}`, rule, "", license);
    if (notice) parts.push("", "NOTICE:", "", notice);
  }
  return { packages, text: parts.join("\n") + "\n" };
}

/**
 * Writes host.d.cts and rules.d.cts into `outDir`. The tsconfig and rules
 * entry go in a temporary folder outside the repo, so the build leaves no file
 * behind for the manifest's `dirty` to see. `paths` points the entry's
 * `todo-vault/<subpath>` imports at core's built declarations, since nothing
 * there can find the workspace's node_modules. Throws if either file still
 * imports anything but a Node builtin, or references a types package other
 * than node.
 */
function buildDeclarations(root: string, outDir: string): void {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "tv-embed-dts-"));
  try {
    const sources = declarationEntrySources();
    const hostEntry = path.join(scratch, "host-entry.ts");
    writeFileSync(hostEntry, sources.host);
    const rulesEntry = path.join(scratch, "rules-entry.ts");
    writeFileSync(rulesEntry, sources.rules);
    const tsconfig = path.join(scratch, "tsconfig.json");
    writeFileSync(
      tsconfig,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          lib: ["ES2023"],
          strict: true,
          skipLibCheck: true,
          declaration: true,
          types: ["node"],
          typeRoots: [path.join(root, "node_modules", "@types")],
          paths: {
            "todo-vault/*": [path.join(root, "packages", "core", "dist", "*.d.ts")],
            "#host": [path.join(root, "packages", "host", "src", "index.ts")],
          },
        },
      }),
    );
    const libraries = { inlinedLibraries: [...INLINED_TYPE_PACKAGES] };
    // exportReferencedTypes off: each file exports what its entry exports
    // (its .cjs's source plus CORE_DATA_TYPES) and nothing more. The other
    // inlined core and zod types are declared in the file but not exported,
    // so they are not part of the contract.
    const output = { noBanner: true, exportReferencedTypes: false };
    const [host, rules] = generateDtsBundle(
      [
        { filePath: hostEntry, libraries, output },
        { filePath: rulesEntry, libraries, output },
      ],
      { preferredConfigPath: tsconfig },
    );
    for (const [name, text] of [
      ["host.d.cts", host!],
      ["rules.d.cts", rules!],
    ] as const) {
      const stray = declarationImports(text).filter((spec) => !isBuiltin(spec) && spec !== "types:node");
      if (stray.length > 0) throw new Error(`${name} still imports ${stray.join(", ")}, which should have been inlined`);
      // LF whatever the checkout's line endings, so the sha256 is the same on every OS.
      writeFileSync(path.join(outDir, name), text.replace(/\r\n/g, "\n"));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Every module a declaration file reaches outside itself: `from "x"`,
 * `import("x")` and `require("x")` specifiers, and `/// <reference types="x" />`
 * as `types:x`. Exported for the test.
 */
export function declarationImports(text: string): string[] {
  const found = new Set<string>();
  // `from` only at the start of an import or export statement, so prose in a
  // doc comment cannot trip it.
  for (const m of text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm)) found.add(m[1]!);
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) found.add(m[1]!);
  for (const m of text.matchAll(/^\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/gm)) found.add(`types:${m[1]}`);
  return [...found].sort();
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
 * stays external, if a declaration file imports anything but a Node builtin,
 * or if a bundled package's license is missing or not allowed.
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
      plugins: [englishOnlyZodLocales],
    });
    warnings.push(...result.warnings.map((w) => `${spec.file}: ${w.text}`));
    metafiles.set(spec.file, result.metafile);
  }
  if (warnings.length > 0) throw new Error(`esbuild warned:\n${warnings.join("\n")}`);
  for (const [file, meta] of metafiles) {
    const stray = strayZodLocales(meta);
    if (stray.length > 0) throw new Error(`${file} carries zod locales other than English: ${stray.join(", ")}`);
  }

  const externals = [
    ...new Set(
      [...metafiles.values()].flatMap((m) =>
        Object.values(m.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)),
      ),
    ),
  ].sort();
  const stray = externals.filter((p) => !isBuiltin(p));
  if (stray.length > 0) throw new Error(`these stayed external but are not Node builtins: ${stray.join(", ")}`);

  buildDeclarations(root, outDir);

  // Both declaration files carry every third-party package whose types are
  // inlined: zod's, through core's schema types, which both reach.
  const typesIn = new Map(
    INLINED_TYPE_PACKAGES.filter((name) => name !== "todo-vault").map((name) => [
      `node_modules/${name}`,
      ["host.d.cts", "rules.d.cts"],
    ]),
  );
  const { packages, text } = thirdPartyNotices(root, metafiles, typesIn);
  writeFileSync(path.join(outDir, NOTICES_NAME), text);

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
