/**
 * Dumps the MCP server's `tools/list` and diffs two dumps (TV-70).
 *
 * The tools' input schemas are a contract with every agent client, SessionsAI
 * included, and they are generated rather than written: zod builds them, and
 * the MCP SDK turns zod into JSON Schema with whichever converter suits the
 * zod major it is handed. A dependency bump can therefore change the contract
 * with no line of mcp-server.ts changing. This script makes that visible:
 *
 *   tsx scripts/dump-tools-list.mts dump <out.json>
 *   tsx scripts/dump-tools-list.mts diff <before.json> <after.json>
 *
 * `dump` starts packages/core/src/mcp-server.ts over stdio on a newly
 * initialised temporary vault and writes every tool's name, description and input schema,
 * sorted by name. Run it on the old dependency and the new one.
 *
 * `diff` prints every difference between two dumps, after removing only the
 * differences the rules in NORMALIZATIONS name, each of which is purely how a
 * schema is written down rather than what it accepts. Anything else is printed
 * and makes the exit code 1. Every rule is listed by name in the output with
 * how many places it applied, so a reviewer can check it hid nothing else.
 *
 * Deliberately no committed snapshot: a fixture of the whole tool list would
 * fail every future change to a tool, and the point is a before/after check
 * for a dependency change, not a second copy of mcp-server.ts.
 */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { isMain, REPO_ROOT } from "./shared.mjs";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export interface ToolDump {
  name: string;
  description: string;
  inputSchema: Json;
}

export async function dumpTools(): Promise<ToolDump[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-tools-list-"));
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  // Through the CLI rather than an import of Vault, so this script stays one of
  // root's own: nothing under packages/ comes into its typecheck.
  execFileSync(process.execPath, [tsx, path.join(REPO_ROOT, "packages/core/src/cli.ts"), "init", root], { stdio: "ignore" });
  const server = path.join(REPO_ROOT, "packages/core/src/mcp-server.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsx, server],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "dump-tools-list", version: "0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools
      .map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema as Json }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * The only differences `diff` hides. Each is a change of notation for the same
 * set of accepted values; none can hide a field changing between required and
 * optional, a lost default or description, an enum, a length limit or a change
 * to additionalProperties, since none of them touches those keys.
 */
export const NORMALIZATIONS = {
  /**
   * zod-to-json-schema (zod 3) writes a repeated sub-schema as a `$ref` to
   * where it first appeared, e.g. `{"$ref": "#/properties/key"}`; zod 4 writes
   * it out again. Both sides have every `$ref` replaced by what it points at.
   */
  "ref-inline": "a $ref into the same schema is replaced by the schema it points at",
  /**
   * zod-to-json-schema writes a nullable primitive as `type: ["string", "null"]`;
   * zod 4 writes `anyOf: [{type: "string"}, {type: "null"}]`. Both sides are
   * rewritten to the anyOf form, with the non-null branch first.
   */
  "nullable-anyof": "type: [x, \"null\"] is rewritten as anyOf: [{type: x, ...}, {type: \"null\"}]",
  /**
   * zod 4's `.int()` means a safe integer, and says so with these bounds; zod
   * 3's `.int()` rejected unsafe integers too, it just did not write the bounds.
   * Removed only when they are exactly +/-MAX_SAFE_INTEGER on an integer.
   */
  "int-safe-bounds": "minimum/maximum of exactly -/+Number.MAX_SAFE_INTEGER on type integer are removed",
  /**
   * zod 4 annotates formats (date-time, email, ...) with both `format` and the
   * `pattern` it checks. Hidden only where the before side has no `format` or
   * `pattern` key at that place at all; an existing pattern that changes is
   * still printed.
   */
  "added-format-pattern": "a format or pattern key present only in the after dump is ignored",
} as const;

export type RuleName = keyof typeof NORMALIZATIONS;

function resolvePointer(root: Json, ref: string): Json | undefined {
  if (!ref.startsWith("#")) return undefined;
  let node: Json | undefined = root;
  for (const raw of ref.slice(1).split("/").slice(1)) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) node = node[Number(part)];
    else if (isObject(node)) node = node[part];
    else return undefined;
  }
  return node;
}

/** Applies the whole-schema rules (everything but added-format-pattern, which needs both sides). */
export function normalizeSchema(schema: Json, counts: Map<RuleName, number>): Json {
  const bump = (rule: RuleName) => counts.set(rule, (counts.get(rule) ?? 0) + 1);
  const walk = (node: Json, depth: number): Json => {
    if (depth > 50) throw new Error("schema too deep: a $ref cycle?");
    if (Array.isArray(node)) return node.map((n) => walk(n, depth + 1));
    if (!isObject(node)) return node;
    if (typeof node.$ref === "string") {
      const target = resolvePointer(schema, node.$ref);
      if (target === undefined) throw new Error(`unresolvable $ref ${node.$ref}`);
      bump("ref-inline");
      const { $ref: _ref, ...rest } = node;
      return walk({ ...(target as JsonObject), ...rest }, depth + 1);
    }
    let out: JsonObject = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v, depth + 1);
    if (Array.isArray(out.type) && out.type.length === 2 && out.type[1] === "null" && typeof out.type[0] === "string") {
      bump("nullable-anyof");
      const { type, ...rest } = out;
      out = { anyOf: [{ type: (type as Json[])[0], ...rest }, { type: "null" }] };
    }
    if (out.type === "integer") {
      if (out.minimum === -MAX_SAFE) {
        delete out.minimum;
        bump("int-safe-bounds");
      }
      if (out.maximum === MAX_SAFE) {
        delete out.maximum;
        bump("int-safe-bounds");
      }
    }
    return out;
  };
  return walk(schema, 0);
}

/** Every difference between a and b as `path: before -> after` lines. */
export function diffJson(a: Json | undefined, b: Json | undefined, at: string, counts: Map<RuleName, number>): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (isObject(a) && isObject(b)) {
    const lines: string[] = [];
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(key in a) && (key === "format" || key === "pattern") && !("format" in a) && !("pattern" in a)) {
        counts.set("added-format-pattern", (counts.get("added-format-pattern") ?? 0) + 1);
        continue;
      }
      lines.push(...diffJson(a[key], b[key], `${at}/${key}`, counts));
    }
    return lines;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.flatMap((v, i) => diffJson(v, b[i], `${at}/${i}`, counts));
  }
  const show = (v: Json | undefined) => (v === undefined ? "(absent)" : JSON.stringify(v));
  return [`${at}: ${show(a)} -> ${show(b)}`];
}

export function diffDumps(before: ToolDump[], after: ToolDump[]): { lines: string[]; counts: Map<RuleName, number> } {
  const counts = new Map<RuleName, number>();
  const lines: string[] = [];
  const byName = (dump: ToolDump[]) => new Map(dump.map((t) => [t.name, t]));
  const a = byName(before);
  const b = byName(after);
  for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(name);
    const y = b.get(name);
    if (!x || !y) {
      lines.push(`${name}: tool ${x ? "missing after" : "added after"}`);
      continue;
    }
    if (x.description !== y.description) lines.push(`${name}: description changed`);
    const nx = normalizeSchema(x.inputSchema, counts);
    const ny = normalizeSchema(y.inputSchema, counts);
    lines.push(...diffJson(nx, ny, name, counts));
  }
  return { lines, counts };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "dump" && rest.length === 1) {
    const tools = await dumpTools();
    await fs.writeFile(rest[0]!, JSON.stringify(tools, null, 2) + "\n");
    console.log(`${tools.length} tools written to ${rest[0]}`);
    return 0;
  }
  if (command === "diff" && rest.length === 2) {
    const read = async (file: string) => JSON.parse(await fs.readFile(file, "utf8")) as ToolDump[];
    const { lines, counts } = diffDumps(await read(rest[0]!), await read(rest[1]!));
    console.log("Normalizations applied (the only differences hidden):");
    for (const rule of Object.keys(NORMALIZATIONS) as RuleName[]) {
      console.log(`  ${rule}: ${counts.get(rule) ?? 0} (${NORMALIZATIONS[rule]})`);
    }
    console.log(lines.length === 0 ? "No other differences." : `${lines.length} other difference(s):`);
    for (const line of lines) console.log(`  ${line}`);
    return lines.length === 0 ? 0 : 1;
  }
  console.error("usage: tsx scripts/dump-tools-list.mts dump <out.json> | diff <before.json> <after.json>");
  return 2;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
