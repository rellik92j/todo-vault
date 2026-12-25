import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import type { Block, Inline } from "../src/description.js";
import type { AdfNode } from "../src/jira-adf.js";
import { Vault } from "../src/vault.js";

/**
 * Characters a regex `.` does not match, or that only look like a space, in
 * every place a description can hold one (TV-136).
 *
 * The fault this guards against never returned and allocated until memory ran
 * out, so nothing here parses in this process. A regression has to fail a
 * test, not take the machine down with it.
 */

const HEAP_LIMIT = "--max-old-space-size=256";

interface Read {
  blocks: Block[];
  written: string;
  lossless: boolean;
  adf: AdfNode;
}

const READER = `
  import { readFileSync } from "node:fs";
  import { isLosslessDescription, parseDescription, serializeDescription } from "./src/description.ts";
  import { markdownToAdf } from "./src/jira-adf.ts";
  const out = JSON.parse(readFileSync(0, "utf8")).map((body) => {
    const blocks = parseDescription(body);
    return {
      blocks,
      written: serializeDescription(blocks),
      lossless: isLosslessDescription(body),
      adf: markdownToAdf(body),
    };
  });
  process.stdout.write(JSON.stringify(out));
`;

/** Read every body in one child process, which is stopped if it does not finish. */
function readAll(bodies: string[]): Read[] {
  const child = spawnSync(
    process.execPath,
    [HEAP_LIMIT, "--import", "tsx", "--input-type=module", "--eval", READER],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify(bodies),
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  assert.equal(child.status, 0, `parsing did not finish: ${child.error ?? child.stderr.slice(0, 2000)}`);
  return JSON.parse(child.stdout) as Read[];
}

const LINE_ENDS = { "U+2028": "\u2028", "U+2029": "\u2029", "a lone carriage return": "\r" };

const text = (value: string): Inline[] => [{ kind: "text", text: value }];

test("a list item keeps an unusual line separator wherever its text has one", () => {
  const cases = Object.entries(LINE_ENDS).flatMap(([name, c]) =>
    [`${c}ab`, `a${c}b`, `ab${c}`, c].flatMap((item) =>
      [false, true].map((ordered) => ({ name, item, ordered })),
    ),
  );
  // Last in the list, since a carriage return before a newline is a CRLF.
  const bodies = cases.map(({ item, ordered }) =>
    ordered ? `1. first\n2. ${item}` : `- first\n- ${item}`,
  );

  readAll(bodies).forEach((read, n) => {
    const { name, item, ordered } = cases[n];
    const label = `${name} in ${JSON.stringify(bodies[n])}`;
    assert.deepEqual(read.blocks, [{ kind: "list", ordered, items: [text("first"), text(item)] }], label);
    assert.equal(read.written, bodies[n], label);
    assert.equal(read.lossless, true, label);
  });
});

test("a list item with an unusual line separator still has its formatting read", () => {
  const [read] = readAll(["- a\u2028**b** `c`"]);
  assert.deepEqual(read.blocks, [
    {
      kind: "list",
      ordered: false,
      items: [
        [
          { kind: "text", text: "a\u2028" },
          { kind: "strong", text: "b" },
          { kind: "text", text: " " },
          { kind: "code", text: "c" },
        ],
      ],
    },
  ]);
});

test("a body a write would restyle is not lossless because it holds a separator", () => {
  const bodies = Object.values(LINE_ENDS).flatMap((c) => [`* a${c}b`, `1) a${c}b`, `-  a${c}b`]);
  readAll(bodies).forEach((read, n) => {
    assert.equal(read.lossless, false, JSON.stringify(bodies[n]));
  });
});

test("parsing ends, with every word kept, for odd characters in every kind of block", () => {
  const odd = [
    ...Object.values(LINE_ENDS),
    "\r\r",
    "\u0085",
    "\v",
    "\f",
    "\0",
    "\u00a0",
    "\u200b",
    "\ufeff",
    "\ud800",
  ];
  const markers = ["", "# ", "###### ", "- ", "* ", "+ ", "  - ", "1. ", "12) ", "> ", ">", "```", "```\n"];
  const bodies = markers.flatMap((marker) =>
    odd.flatMap((c) => {
      const lines = [
        `${c}${marker}one two`,
        `${marker}${c}one two`,
        `${marker}one${c}two`,
        `${marker}one two${c}`,
        `${marker.trimEnd()}${c}one two`,
        `${marker}${c}`,
      ];
      return lines.flatMap((line) => [
        line,
        `before\n${line}\nafter`,
        // Twice, for the kinds that gather lines. A second fence closes the
        // first, and the parser drops what follows a closing fence.
        `- before\n${line}\n${marker.startsWith("```") ? "" : line}\n\nafter`,
      ]);
    }),
  );
  const words = (value: string): string[] => value.match(/[a-z]+/g) ?? [];

  readAll(bodies).forEach((read, n) => {
    const label = JSON.stringify(bodies[n]);
    assert.deepEqual(words(read.written), words(bodies[n]), label);
    assert.equal(read.lossless, read.written === bodies[n], label);
  });
});

test("the Jira document of such an item holds its whole text", () => {
  const separators = Object.values(LINE_ENDS);
  readAll(separators.map((c) => `- a${c}b\n\n1. c${c}d`)).forEach((read, n) => {
    const item = (value: string) => ({
      type: "listItem",
      content: [{ type: "paragraph", content: [{ type: "text", text: value }] }],
    });
    assert.deepEqual(read.adf.content, [
      { type: "bulletList", content: [item(`a${separators[n]}b`)] },
      { type: "orderedList", content: [item(`c${separators[n]}d`)] },
    ]);
  });
});

test("vault_plan_jira_push answers for an item with such a description", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-odd-characters-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  for (const c of Object.values(LINE_ENDS)) {
    await setup.createItem({ project: "ACME", summary: "Pasted", description: `- a${c}b\n\n1. c${c}d` });
  }
  await fs.writeFile(path.join(root, "jira-map.yaml"), "jiraProjectKey: ENG\nissueTypes: {}\n");

  const client = new Client({ name: "odd-characters-test", version: "0" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        HEAP_LIMIT,
        "--import",
        "tsx",
        fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url)),
      ],
      cwd: path.dirname(createRequire(import.meta.url).resolve("../package.json")),
      env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
      stderr: "ignore",
    }),
  );

  const result = (await client.callTool(
    { name: "vault_plan_jira_push", arguments: { project: "ACME" } },
    undefined,
    { timeout: 60_000 },
  )) as { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };
  assert.equal(result.isError, undefined, result.content[0]?.text);

  const drafts = result.structuredContent.drafts as unknown[];
  assert.equal(drafts.length, 3);
  Object.values(LINE_ENDS).forEach((c, n) => {
    const sent = JSON.stringify(drafts[n]);
    for (const value of [`a${c}b`, `c${c}d`]) assert.ok(sent.includes(JSON.stringify(value)), sent);
  });
});
