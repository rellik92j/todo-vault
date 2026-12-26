/**
 * The embed build produces exactly the files EMBED.md promises, and each one
 * works on its own from a folder with no node_modules or package.json above
 * it: the server over stdio under plain node, host.cjs and rules.cjs under
 * require. This is TV-51's "Done when", and the contract SessionsAI's sync
 * (SA-429) and server injection (SA-430) read. The declarations type-check a
 * consumer from that same folder (TV-63), which SA-433 relies on.
 *
 * Needs packages/core/dist, as CI's check job and `npm run build:embed` both
 * build it first.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { build, type Metafile } from "esbuild";
import ts from "typescript";
import { z } from "zod";

import {
  buildEmbed,
  declarationImports,
  DEFAULT_TARGET,
  EMBED_FILES,
  englishOnlyZodLocales,
  MANIFEST_NAME,
  NOTICES_NAME,
  parseTarget,
  strayZodLocales,
  thirdPartyNotices,
  type EmbedResult,
} from "./build-embed.mjs";
import { REPO_ROOT } from "./shared.mjs";

/**
 * rules.cjs's runtime exports, pinned. A leaf module gaining or losing an
 * export fails here, and EMBED.md's list has to change with this one.
 */
const RULES_EXPORTS = [
  // todo-vault/ordering
  "BOARD_ORDER", "backlogOrder", "visibleBoardStatuses", "boardLanes", "boardColumns", "compareByManualRank", "groupIntoBands",
  // todo-vault/item-form
  "legalParents", "CHILD_TYPES", "STICKY_FIELDS", "initialValues", "validParent", "reseed", "toInput", "canCreate",
  // todo-vault/link-rows
  "removeLinkArgs", "relabelLinkArgs", "labelChanged",
  // todo-vault/open-target
  "ALLOWED_EXTERNAL_SCHEMES", "EXECUTABLE_EXTENSIONS", "classifyOpen",
  // todo-vault/handoff (TV-77)
  "isHandoff",
  // todo-vault/description and todo-vault/description-editor (TV-109)
  "parseDescription", "serializeDescription", "isLosslessDescription", "docFromBlocks", "blocksFromDoc",
  // todo-vault/constants
  "isClosed", "DONE_STATUSES", "ITEM_TYPES", "STATUSES", "PRIORITIES", "CADENCES", "LINK_TYPES", "SYNC_STATES",
  "AGENDA_SCOPES", "UMBRELLA_LABEL", "TRANSITIONS", "PROJECT_KEY_RE", "ITEM_KEY_RE", "FRONTMATTER_ORDER",
  "SCRATCH_DIR", "SCRATCH_ID_RE", "SCRATCH_FRONTMATTER_ORDER", "PROJECT_FRONTMATTER_ORDER",
];

const coreVersion = (
  JSON.parse(readFileSync(path.join(REPO_ROOT, "packages", "core", "package.json"), "utf8")) as { version: string }
).version;

interface HostModule {
  VaultService: new () => {
    init(root: string): Promise<unknown>;
    createProject(input: { key: string; name: string }): Promise<unknown>;
    createItem(input: { project: string; summary: string }): Promise<{ key: string }>;
    snapshot(): Promise<{ items: { key: string; summary: string }[] }>;
    refresh(): Promise<{ items: number; errors: string[] }>;
    prime(opts: { project: string; agent: string }): Promise<{ ready: { total: number; items: { key: string }[] } }>;
    updateItem(key: string, patch: { addDependsOn: string[] }): Promise<unknown>;
    getDependencies(key: string): { dependencies: { key: string }[]; dependents: string[] };
    stopWatching(): Promise<void>;
    close(): Promise<void>;
    readonly isOpen: boolean;
  };
}

let outDir: string;
let vaultDir: string;
let result: EmbedResult;
const children: ChildProcess[] = [];

before(async () => {
  // os.tmpdir(), not under the repo, so no node_modules or package.json is
  // above the bundles for a stray require to find.
  const scratch = mkdtempSync(path.join(os.tmpdir(), "tv-embed-"));
  outDir = path.join(scratch, "dist-embed");
  vaultDir = mkdtempSync(path.join(os.tmpdir(), "tv-embed-vault-"));
  result = await buildEmbed({ outDir });
});

after(async () => {
  // A server still running holds its files open, and on Windows an open
  // handle makes the rmSync below fail, so wait for each one to be gone.
  await Promise.all(
    children.map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? undefined
        : new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.kill();
          }),
    ),
  );
  rmSync(path.dirname(outDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(vaultDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("the output folder holds exactly the seven contract files", () => {
  assert.deepEqual(readdirSync(outDir).sort(), [...EMBED_FILES].sort());
});

test("the build reports no warnings and leaves nothing external but Node builtins", () => {
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.externals.filter((p) => !isBuiltin(p)), []);
});

test("the manifest has the contract's fields, and its hashes match the files", () => {
  const manifest = JSON.parse(readFileSync(path.join(outDir, MANIFEST_NAME), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(manifest), ["manifestVersion", "version", "sha", "dirty", "builtAt", "node", "files"]);
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.version, coreVersion);
  assert.ok(manifest.sha === null || /^[0-9a-f]{40}$/.test(manifest.sha as string), `sha: ${String(manifest.sha)}`);
  assert.equal(typeof manifest.dirty, "boolean");
  assert.equal(new Date(manifest.builtAt as string).toISOString(), manifest.builtAt);
  assert.equal(manifest.node, DEFAULT_TARGET);

  const files = manifest.files as { name: string; bytes: number; sha256: string }[];
  assert.deepEqual(
    files.map((f) => f.name),
    EMBED_FILES.filter((f) => f !== MANIFEST_NAME).sort(),
    "every file but the manifest, sorted by name",
  );
  for (const f of files) {
    const bytes = readFileSync(path.join(outDir, f.name));
    assert.deepEqual(Object.keys(f), ["name", "bytes", "sha256"]);
    assert.equal(f.bytes, bytes.length, f.name);
    assert.equal(f.sha256, createHash("sha256").update(bytes).digest("hex"), f.name);
  }
});

test("host.cjs exports VaultService, which opens a vault, writes an item and reads a snapshot", async () => {
  const host = createRequire(outDir + path.sep)(path.join(outDir, "host.cjs")) as HostModule;
  assert.deepEqual(Object.keys(host), ["VaultService"]);
  const svc = new host.VaultService();
  try {
    await svc.init(vaultDir);
    await svc.createProject({ key: "ACME", name: "Acme" });
    const item = await svc.createItem({ project: "ACME", summary: "Written through host.cjs" });
    const snap = await svc.snapshot();
    assert.ok(snap.items.some((i) => i.key === item.key && i.summary === "Written through host.cjs"));
    // TV-105: so does the re-read a host makes before a write.
    const found = await svc.refresh();
    assert.deepEqual([found.items, found.errors], [1, []]);
    // TV-74: the session-start view runs in the bundle too.
    const start = await svc.prime({ project: "ACME", agent: "core-worker" });
    assert.deepEqual(start.ready.items.map((i) => i.key), [item.key]);
    // TV-78: and so does the dependency read.
    const waits = await svc.createItem({ project: "ACME", summary: "Waits on the first" });
    await svc.updateItem(waits.key, { addDependsOn: [item.key] });
    assert.deepEqual(svc.getDependencies(waits.key).dependencies.map((d) => d.key), [item.key]);
    assert.deepEqual(svc.getDependencies(item.key).dependents, [waits.key]);
  } finally {
    await svc.stopWatching();
  }
});

test("host.cjs's close() resolves, and the closed service refuses a snapshot", async () => {
  // TV-89, in the bundle: SessionsAI's deactivate calls close() through it.
  const host = createRequire(outDir + path.sep)(path.join(outDir, "host.cjs")) as HostModule;
  const dir = mkdtempSync(path.join(os.tmpdir(), "tv-embed-close-"));
  const svc = new host.VaultService();
  try {
    await svc.init(dir);
    await svc.createProject({ key: "ACME", name: "Acme" });
    const write = svc.createItem({ project: "ACME", summary: "Queued before close" });
    await svc.close();
    assert.match((await write).key, /^ACME-\d+$/);
    assert.equal(svc.isOpen, false);
    await assert.rejects(svc.snapshot(), /closed/);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("rules.cjs exports exactly the pinned names, and they work", () => {
  const rules = createRequire(outDir + path.sep)(path.join(outDir, "rules.cjs")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(rules).sort(), [...RULES_EXPORTS].sort());
  const isClosed = rules.isClosed as (s: string) => boolean;
  assert.equal(isClosed("disregard"), true);
  assert.equal(isClosed("in_progress"), false);
  const classifyOpen = rules.classifyOpen as (t: { kind: string; value: string }) => { allowed: boolean };
  assert.equal(classifyOpen({ kind: "external", value: "https://example.com" }).allowed, true);
  assert.equal(classifyOpen({ kind: "file", value: "C:/x/evil.exe" }).allowed, false);
  const isHandoff = rules.isHandoff as (c: { body: string }) => boolean;
  assert.equal(isHandoff({ body: "HANDOFF  \r\nState: x" }), true);
  assert.equal(isHandoff({ body: "HANDOFF notes" }), false);
});

test("rules.cjs takes a description to an editor's document and back", () => {
  // TV-109, for SessionsAI's formatted description editor (SA-522).
  const rules = createRequire(outDir + path.sep)(path.join(outDir, "rules.cjs")) as {
    parseDescription(source: string): unknown[];
    serializeDescription(blocks: unknown[]): string;
    isLosslessDescription(source: string): boolean;
    docFromBlocks(blocks: unknown[]): { type?: string; content?: { type?: string }[] };
    blocksFromDoc(doc: unknown): unknown[];
  };
  const source = "# Title\n\nSome **bold** text\nand a [link](https://example.com).\n\n- one\n- two";
  assert.equal(rules.isLosslessDescription(source), true);
  assert.equal(rules.isLosslessDescription("_em_"), false);
  const doc = rules.docFromBlocks(rules.parseDescription(source));
  assert.deepEqual(doc.content?.map((n) => n.type), ["heading", "paragraph", "bulletList"]);
  // Through JSON, since a webview and the extension host pass it as a message.
  assert.equal(rules.serializeDescription(rules.blocksFromDoc(JSON.parse(JSON.stringify(doc)))), source);
});

test("rules.cjs has no Node builtin in it, so a webview can bundle it", () => {
  const text = readFileSync(path.join(outDir, "rules.cjs"), "utf8");
  assert.doesNotMatch(text, /require\(/);
});

// ------------------------------------------------------------ the declarations

/**
 * Type-checks `source` as `consumer.ts` beside the embed folder, which has no
 * node_modules or package.json above it, so `todo-vault` and `zod` cannot be
 * found. `types` names the @types packages it may see, read from this repo's
 * node_modules/@types and nothing else. Returns tsc's output and exit code.
 */
function typecheckConsumer(name: string, source: string, types: string[]): { status: number | null; output: string } {
  const dir = path.join(path.dirname(outDir), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "consumer.ts"), source);
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: types.length === 0 ? ["ES2023", "DOM"] : ["ES2023"],
        strict: true,
        noEmit: true,
        // Off by default, but said here: the declaration files themselves are checked.
        skipLibCheck: false,
        types,
        typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
      },
      files: ["consumer.ts"],
    }),
  );
  const tsc = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const run = spawnSync(process.execPath, [tsc, "-p", path.join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/**
 * Consumer source that fails to type-check if any of `names`, imported by
 * name from `from` under the prefix `prefix`, is missing or `any`.
 */
function notAnyChecks(prefix: string, from: string, names: readonly string[]): string {
  const imports = names.map((n) => `${n} as ${prefix}${n}`).join(", ");
  const checks = names.map((n) => `export const ${prefix}${n}IsNotAny: IsAny<${prefix}${n}> = false;`).join("\n");
  return `import type { ${imports} } from "${from}";\n${checks}\n`;
}

const IS_ANY = "type IsAny<T> = 0 extends 1 & T ? true : false;\n";

/** The core data types the TV-66 consumer checks by name, from each file. */
const NAMED_CORE_TYPES = ["Item", "Project", "Status"] as const;

test("host.d.cts and rules.d.cts type a consumer with no todo-vault or zod on the module path", () => {
  // The consumer's expect-error lines prove the types are real: were either
  // import `any`, the expectation would go unmet and tsc would fail on it.
  // The IsAny lines do the same for core's types imported by name (TV-66).
  const { status, output } = typecheckConsumer(
    "consumer-host",
    `import { VaultService, type VaultSnapshot, type Item, type Project, type SessionStart, type HeldItem, type ItemDependencies, type DependencyRow, type RefreshResult } from "../dist-embed/host.cjs";
import { boardColumns, classifyOpen, type Status } from "../dist-embed/rules.cjs";
${IS_ANY}${notAnyChecks("Host", "../dist-embed/host.cjs", [...NAMED_CORE_TYPES, "SessionStart", "HeldItem", "ItemDependencies", "DependencyRow", "RefreshResult"])}${notAnyChecks("Rules", "../dist-embed/rules.cjs", NAMED_CORE_TYPES)}
export async function resumable(svc: VaultService): Promise<Item[]> {
  const start: SessionStart = await svc.prime({ project: "TV", agent: "core-worker@x", readyLimit: 5 });
  const mine: HeldItem[] = start.held.filter((h) => h.match === "exact");
  // @ts-expect-error a held row's match is "exact" or "role"
  const wrong: HeldItem["match"] = "maybe";
  void wrong;
  return mine.map((h) => h.item);
}

export async function sign(svc: VaultService, key: string): Promise<Item[]> {
  // TV-75: the author is an optional third argument, so a call written
  // against v0.11.0's two-argument addComment still compiles.
  const signed: Item = await svc.addComment(key, "Picked this up", "core-worker@x");
  const unsigned: Item = await svc.addComment(key, "From the app");
  // @ts-expect-error the author is a string
  await svc.addComment(key, "Body", 42);
  return [signed, unsigned];
}

export async function drop(svc: VaultService, key: string, after: string): Promise<Item[]> {
  // TV-115: the expected statuses are an optional last argument on both.
  const from: Status = "todo";
  const moved: Item = await svc.transition(key, "in_progress", { expectedStatus: from });
  const ranked: Item = await svc.moveItem(key, { after }, { expectedStatus: "in_progress", expectedAfterStatus: undefined });
  await svc.transition(key, "todo");
  await svc.moveItem(key, { before: after });
  // @ts-expect-error "finished" is not a status
  await svc.transition(key, "done", { expectedStatus: "finished" });
  // @ts-expect-error the same for a neighbour's
  await svc.moveItem(key, { before: after }, { expectedBeforeStatus: "finished" });
  // @ts-expect-error a neighbour's status is moveItem's option, not transition's
  await svc.transition(key, "done", { expectedAfterStatus: "todo" });
  return [moved, ranked];
}

export function unmet(svc: VaultService, key: string): string[] {
  // TV-78: a row is a resolved dependency or a missing one, told apart by "missing".
  const { dependencies, dependents }: ItemDependencies = svc.getDependencies(key);
  const keys: string[] = dependents;
  void keys;
  // @ts-expect-error dependents are keys, not Items
  const wrong: Item[] = dependents;
  void wrong;
  return dependencies
    .filter((d: DependencyRow) => "missing" in d || (d.status !== "done" && d.status !== "disregard"))
    .map((d) => d.key);
}

export async function beforeWrite(svc: VaultService, key: string): Promise<Item | undefined> {
  // TV-105: refresh() takes nothing, and the item is then read from memory.
  const found: RefreshResult = await svc.refresh();
  const errors: string[] = found.errors;
  void errors;
  // @ts-expect-error found.items is a count, not the items
  const wrong: Item[] = found.items;
  void wrong;
  return svc.read((v) => (v.hasItem(key) ? v.getItem(key) : undefined));
}

export async function shutDown(svc: VaultService): Promise<void> {
  // TV-89: close() takes nothing and resolves to nothing.
  const closing: Promise<void> = svc.close();
  // @ts-expect-error close() takes no arguments
  await svc.close(true);
  await closing;
}

export function firstOpen(snap: VaultSnapshot): Item | undefined {
  const projects: Project[] = snap.projects;
  void projects;
  const item: Item | undefined = snap.items.find((i) => i.status !== "done");
  // @ts-expect-error an Item's status is a Status, which "finished" is not
  const wrong: Status = "finished";
  void wrong;
  return item;
}

export async function columns(dir: string): Promise<Status[]> {
  const svc = new VaultService({ log: (message, err) => console.error(message, err) });
  const snap: VaultSnapshot = await svc.open(dir);
  // @ts-expect-error snapshot items are Items, not strings
  const wrong: string[] = snap.items;
  void wrong;
  return boardColumns(snap.items, snap.projects.map((p) => p.key)).map((c) => c.status);
}

export function opens(url: string): boolean {
  const decision = classifyOpen({ kind: "external", value: url });
  // @ts-expect-error classifyOpen returns a decision, not a boolean
  const wrong: boolean = decision;
  void wrong;
  return decision.allowed;
}

export const looksLikeVault: (root: string) => Promise<boolean> = VaultService.looksLikeVault;
`,
    ["node"],
  );
  assert.equal(status, 0, output);
});

test("rules.d.cts needs no Node types, so a webview bundle can type it", () => {
  const { status, output } = typecheckConsumer(
    "consumer-rules",
    `import { isClosed, isHandoff, STATUSES, type OpenDecision, type Comment, type Link } from "../dist-embed/rules.cjs";
import { blocksFromDoc, docFromBlocks, isLosslessDescription, parseDescription, serializeDescription } from "../dist-embed/rules.cjs";
${IS_ANY}${notAnyChecks("Rules", "../dist-embed/rules.cjs", [...NAMED_CORE_TYPES, "Comment", "Link", "Block", "Inline", "EditorNode"])}
export const open = STATUSES.filter((s) => !isClosed(s));
export const allowed = (d: OpenDecision): boolean => d.allowed;
export const byWhom = (c: Comment): string => c.author;
export const handedOff = (c: Comment): boolean => isHandoff(c);
export const draftIsHandoff: boolean = isHandoff({ body: "HANDOFF\\nState: x" });
export const where = (l: Link): string => l.target;
export const opened = (source: string): RulesEditorNode => docFromBlocks(parseDescription(source));
export const saved = (doc: RulesEditorNode): string => serializeDescription(blocksFromDoc(doc));
export const unchanged = (source: string): boolean => isLosslessDescription(source) && saved(opened(source)) === source;
export const linkTo = (run: RulesInline): string | undefined => (run.kind === "link" ? run.href : undefined);
export const levels = (blocks: RulesBlock[]): number[] => blocks.flatMap((b) => (b.kind === "heading" ? [b.level] : []));
// @ts-expect-error a document is a node, not its text
export const wrong: string = docFromBlocks([]);
`,
    [],
  );
  assert.equal(status, 0, output);
});

/**
 * The names a declaration file exports, as the TypeScript checker sees its
 * module: every form of export, including `export default`, namespaces,
 * `let`/`var`, `abstract class` and `export { A as B }` lists. Nothing it
 * imports is resolved, since only its own export list is read.
 */
function declaredExports(file: string): string[] {
  const program = ts.createProgram([file], { noResolve: true, noLib: true, types: [] });
  const source = program.getSourceFile(file);
  assert.ok(source, `${file} was read`);
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (!moduleSymbol) return [];
  return checker
    .getExportsOfModule(moduleSymbol)
    .map((s) => s.name)
    .sort();
}

test("declaredExports lists every export form, not only the ones dts-bundle-generator writes today", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tv-embed-exports-"));
  try {
    const file = path.join(dir, "fixture.d.cts");
    writeFileSync(
      file,
      [
        `import { EventEmitter } from "node:events";`,
        `export interface I {}`,
        `export type T = string;`,
        `export declare class C extends EventEmitter {}`,
        `export declare abstract class A {}`,
        `export declare const K: 1;`,
        `export declare let L: 2;`,
        `export declare var V: 3;`,
        `export declare function f(): void;`,
        `export declare enum E { X }`,
        `export declare namespace N { const inner: 1; }`,
        `interface Hidden {}`,
        `interface Renamed$1 {}`,
        `export { Hidden as Shown, Renamed$1 as Renamed };`,
        `declare const d: 4;`,
        `export default d;`,
        `export {};`,
      ].join("\n"),
    );
    assert.deepEqual(declaredExports(file), ["A", "C", "E", "I", "K", "L", "N", "Renamed", "Shown", "T", "V", "default", "f"]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

/**
 * Core's plain data types, which both files export by name (TV-66). SessionsAI
 * asked for Item, Project, Comment, Link, Status, ItemType and Priority; the
 * rest are the other plain data types a view would name. EMBED.md lists them.
 */
const CORE_TYPES = [
  "Item", "Project", "Comment", "Link", "Attachment", "ScratchNote", "Status", "ItemType", "Priority", "Cadence",
  "LinkType", "SyncState",
];

/** host.d.cts's types from host's source, which EMBED.md lists under host.cjs. */
const HOST_SOURCE_TYPES = [
  "AgendaScope", "AgendaView", "AttachPathsResult", "LinkRow", "ProjectSummary", "RefreshResult", "RelatedItems", "VaultServiceOptions",
  "VaultSnapshot", "AgentMatch", "HeldItem", "ReviewRequest", "SessionStart", "SessionStartOptions", "DependencyRow",
  "ItemDependencies",
];

test("host.d.cts exports VaultService, host's types and core's data types, and no more", () => {
  assert.deepEqual(
    declaredExports(path.join(outDir, "host.d.cts")),
    ["VaultService", ...HOST_SOURCE_TYPES, ...CORE_TYPES].sort(),
  );
});

test("host.d.cts declares addComment's author as an optional third parameter", () => {
  // TV-75. The consumer check above proves it types; this pins the shape an
  // embedder reads in the file.
  assert.match(
    readFileSync(path.join(outDir, "host.d.cts"), "utf8"),
    /\baddComment\(key: string, body: string, author\?: string\): Promise<Item>;/,
  );
});

test("host.d.cts declares close() as taking nothing and resolving to nothing", () => {
  // TV-89. Generated from host's source by tsc; this pins what an embedder reads.
  assert.match(readFileSync(path.join(outDir, "host.d.cts"), "utf8"), /\bclose\(\): Promise<void>;/);
});

test("rules.d.cts exports rules.cjs's runtime names, the leaf modules' types and core's data types, and no more", () => {
  const leafTypes = [
    "AgendaScope", "BacklogRow", "BoardLane", "RowGroup", "LinkRow", "RelabelLinkArgs", "ItemFormValues", "ItemFormSeed",
    "OpenTarget", "OpenDecision", "Block", "Inline", "EditorNode",
  ];
  assert.deepEqual(
    declaredExports(path.join(outDir, "rules.d.cts")),
    [...new Set([...RULES_EXPORTS, ...leafTypes, ...CORE_TYPES])].sort(),
  );
});

test("the declarations import nothing but node:events, and rules.d.cts not even that", () => {
  assert.deepEqual(declarationImports(readFileSync(path.join(outDir, "host.d.cts"), "utf8")), ["node:events"]);
  assert.deepEqual(declarationImports(readFileSync(path.join(outDir, "rules.d.cts"), "utf8")), []);
});

test("declarationImports finds import, export, import() and reference forms, and skips prose", () => {
  const text = [
    `import { EventEmitter } from 'node:events';`,
    `import {`,
    `  A,`,
    `} from "multi-line";`,
    `export * from "reexported";`,
    `/// <reference types="node" />`,
    `type T = import("dynamic").T;`,
    `/** Imported from "prose", which is not an import. */`,
    `interface X {}`,
  ].join("\n");
  assert.deepEqual(declarationImports(text), ["dynamic", "multi-line", "node:events", "reexported", "types:node"]);
});

test("the notices name every bundled package with its license text", () => {
  const notices = readFileSync(path.join(outDir, NOTICES_NAME), "utf8");
  const names = result.packages.map((p) => p.name);
  for (const expected of ["@modelcontextprotocol/sdk", "zod", "yaml", "chokidar"]) {
    assert.ok(names.includes(expected), `${expected} is bundled`);
  }
  assert.ok(!names.includes("todo-vault"), "todo-vault is first-party, not a third-party entry");
  for (const p of result.packages) {
    assert.ok(notices.includes(`${p.name}@${p.version} (${p.license}), in ${p.bundles.join(", ")}`), p.name);
  }
  assert.match(notices, /MIT License\n\nCopyright \(c\) 2026 rellik92j/);
  const zod = result.packages.find((p) => p.name === "zod")!;
  assert.ok(zod.bundles.includes("host.d.cts") && zod.bundles.includes("rules.d.cts"), "zod's types are inlined in both");
});

// ------------------------------------------------------------- zod's locales

/** The zod 4 locale files a bundle names in esbuild's `// node_modules/...` path comments. */
function zodLocalesIn(file: string): string[] {
  const text = readFileSync(path.join(outDir, file), "utf8");
  return [...new Set([...text.matchAll(/^\/\/ node_modules\/zod\/v4\/locales\/(\S+)$/gm)].map((m) => m[1]!))].sort();
}

test("host.cjs and mcp-server.cjs carry zod's English locale and no other", () => {
  for (const file of ["host.cjs", "mcp-server.cjs"]) {
    assert.deepEqual(zodLocalesIn(file), ["en.js", "index.js"], file);
  }
  assert.deepEqual(zodLocalesIn("rules.cjs"), [], "rules.cjs reaches no zod at all");
});

test("strayZodLocales names every zod 4 locale but English and the index", () => {
  const inputs = (paths: string[]) =>
    ({ inputs: Object.fromEntries(paths.map((p) => [p, { bytes: 0, imports: [] }])), outputs: {} }) as Metafile;
  assert.deepEqual(
    strayZodLocales(
      inputs([
        "node_modules/zod/v4/locales/en.js",
        "node_modules/zod/v4/locales/index.js",
        "node_modules/zod/v4/locales/fr.js",
        "node_modules\\zod\\v4\\locales\\ar.cjs",
        "node_modules/zod/v3/locales/en.js",
        "node_modules/zod/v4/classic/schemas.js",
        "packages/core/src/locales/de.js",
      ]),
    ),
    ["node_modules/zod/v4/locales/ar.cjs", "node_modules/zod/v4/locales/fr.js"],
  );
});

test("englishOnlyZodLocales leaves z.locales as { en } and English messages in a bundle", async () => {
  const out = await build({
    stdin: {
      contents:
        'import { z } from "zod";\n' +
        "module.exports = { locales: Object.keys(z.locales), message: z.string().safeParse(5).error.issues[0].message };\n",
      resolveDir: REPO_ROOT,
      sourcefile: "entry.js",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    absWorkingDir: REPO_ROOT,
    logLevel: "silent",
    plugins: [englishOnlyZodLocales],
  });
  const mod = { exports: {} as { locales: string[]; message: string } };
  new Function("module", "exports", "require", out.outputFiles[0]!.text)(mod, mod.exports, createRequire(import.meta.url));
  assert.deepEqual(mod.exports.locales, ["en"]);
  assert.equal(mod.exports.message, z.string().safeParse(5).error!.issues[0]!.message);
});

// ------------------------------------------------------------ license checks

/**
 * Bundles `import "<pkg>"` from a fixture root holding one package in
 * node_modules, and runs the same license check the build runs over the
 * metafile. A fixture, so nothing in the real node_modules is touched.
 */
async function noticesForFixture(pkg: { name: string; license?: string; files: Record<string, string> }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tv-embed-license-"));
  try {
    const dir = path.join(root, "node_modules", pkg.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: pkg.name, version: "1.0.0", main: "index.js", ...(pkg.license ? { license: pkg.license } : {}) }),
    );
    writeFileSync(path.join(dir, "index.js"), "module.exports = 1;\n");
    for (const [file, text] of Object.entries(pkg.files)) writeFileSync(path.join(dir, file), text);
    const out = await build({
      stdin: { contents: `import "${pkg.name}";\n`, resolveDir: root, sourcefile: "entry.js" },
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      absWorkingDir: root,
      logLevel: "silent",
    });
    return thirdPartyNotices(root, new Map([["fixture.cjs", out.metafile]]));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test("a fixture package with an allowed license and a LICENSE file passes, with its NOTICE", async () => {
  const { packages, text } = await noticesForFixture({
    name: "fine-pkg",
    license: "ISC",
    files: { LICENSE: "ISC License text", NOTICE: "Notice text" },
  });
  assert.deepEqual(packages.map((p) => [p.name, p.license, p.bundles]), [["fine-pkg", "ISC", ["fixture.cjs"]]]);
  assert.ok(text.includes("fine-pkg@1.0.0 (ISC), in fixture.cjs"));
  assert.ok(text.includes("ISC License text"));
  assert.ok(text.includes("NOTICE:\n\nNotice text"));
});

test("a bundled package under a license outside the allowed list fails the build", async () => {
  await assert.rejects(
    noticesForFixture({ name: "copyleft-pkg", license: "GPL-3.0", files: { LICENSE: "GPL text" } }),
    /copyleft-pkg@1\.0\.0 .* has license GPL-3\.0, not one of MIT/,
  );
});

test("a bundled package with no license field fails the build", async () => {
  await assert.rejects(
    noticesForFixture({ name: "unlicensed-pkg", files: { LICENSE: "text" } }),
    /unlicensed-pkg@1\.0\.0 .* has license none/,
  );
});

test("a bundled package with no LICENSE file fails the build", async () => {
  await assert.rejects(
    noticesForFixture({ name: "bare-pkg", license: "MIT", files: { "README.md": "no license here" } }),
    /bare-pkg@1\.0\.0 has no LICENSE file/,
  );
});

test("a target below node24, or not written as node<major>, is refused", () => {
  assert.equal(parseTarget("node24"), "node24");
  assert.equal(parseTarget("node26"), "node26");
  assert.throws(() => parseTarget("node22"), /node24 or later/);
  assert.throws(() => parseTarget("node20"), /node24 or later/);
  assert.throws(() => parseTarget("es2022"), /node24 or later/);
  assert.throws(() => parseTarget("node24.1"), /node24 or later/);
});

// ------------------------------------------------------------- the MCP server

type Message = { id?: number; result?: Record<string, unknown>; error?: unknown };

/** The tool names the server's source registers, read from the source itself. */
function registeredToolNames(): string[] {
  const source = readFileSync(path.join(REPO_ROOT, "packages", "core", "src", "mcp-server.ts"), "utf8");
  return [...source.matchAll(/server\.registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!).sort();
}

test("mcp-server.cjs runs under plain node with VAULT_GIT=1 and answers initialize, tools/list and vault_ready", async () => {
  // host.cjs's test above made the vault; git it so VAULT_GIT=1 has a repo.
  execFileSync("git", ["init", "-q"], { cwd: vaultDir });
  execFileSync("git", ["config", "user.name", "embed-test"], { cwd: vaultDir });
  execFileSync("git", ["config", "user.email", "embed-test@example.invalid"], { cwd: vaultDir });

  const env = { ...process.env, VAULT_DIR: vaultDir, VAULT_GIT: "1" };
  const child = spawn(process.execPath, [path.join(outDir, "mcp-server.cjs")], {
    cwd: os.tmpdir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);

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
    child.on("exit", (code) => reject(new Error(`server exited with ${code}; stderr: ${stderr}`))),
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

  const init = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "embed-test", version: "0" },
  });
  assert.equal((init.result?.serverInfo as { version?: string } | undefined)?.version, coreVersion);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const list = await send("tools/list", {});
  const names = ((list.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
  const expected = registeredToolNames();
  assert.ok(expected.length > 30, `scraped ${expected.length} tool names from the source`);
  assert.deepEqual(names, expected);

  // A zod message from the bundled server reads as unbundled zod writes it,
  // so cutting the locales to English (TV-73) left the default in place.
  const expectedMessage = z.string().safeParse(5).error!.issues[0]!.message;
  assert.match(expectedMessage, /expected string, received number/);
  const bad = await send("tools/call", { name: "vault_get_item", arguments: { key: 5 } });
  const badText = bad.error
    ? JSON.stringify(bad.error)
    : (bad.result?.content as { text: string }[]).map((c) => c.text).join("\n");
  assert.ok(badText.includes(expectedMessage), `the bundled server's validation error: ${badText}`);

  const ready = await send("tools/call", { name: "vault_ready", arguments: {} });
  assert.equal(ready.error, undefined);
  assert.notEqual(ready.result?.isError, true, JSON.stringify(ready.result));
  const text = (ready.result?.content as { text: string }[])[0]!.text;
  assert.ok(text.includes("ACME-1"), `vault_ready lists the item host.cjs wrote: ${text}`);
  // after() kills the server and waits for it to exit.
});
