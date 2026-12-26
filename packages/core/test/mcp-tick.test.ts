import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { addDays, todayIso } from "../src/recurrence.js";
import { Vault } from "../src/vault.js";

/**
 * What vault_tick_item answers. The reply lists the last five completions, and
 * Claude Code shows the model only the payload, never the sentence before it,
 * so the payload has to say which day the call was about and whether that day
 * is on the item now. Every case checks both, since other clients show the
 * sentence too. Driven through a real stdio MCP session.
 */
let root: string;
let setup: Vault;
let client: Client;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-tick-"));
  setup = await Vault.init(root);
  await setup.createProject({ key: "ACME", name: "Acme rollout" });
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  client = new Client({ name: "tick-test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [tsx, server],
      env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client.close();
  await fs.rm(root, { recursive: true, force: true });
});

/** Six days running, one more than the reply lists. */
const SIX_DAYS = ["2026-03-20", "2026-03-21", "2026-03-22", "2026-03-23", "2026-03-24", "2026-03-25"];
const LAST_FIVE = SIX_DAYS.slice(1);

async function daily(completions: string[] = []): Promise<string> {
  const { key } = await setup.createItem({ project: "ACME", summary: "Daily review", cadence: "daily" });
  for (const day of completions) await setup.tickItem(key, day);
  return key;
}

/** The payload under `ticked`, and the sentence: the text's first line. */
async function tick(args: Record<string, unknown>): Promise<{ ticked: any; sentence: string }> {
  const result = (await client.callTool({ name: "vault_tick_item", arguments: args })) as {
    isError?: boolean;
    structuredContent?: any;
    content: Array<{ text: string }>;
  };
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return { ticked: result.structuredContent.ticked, sentence: result.content[0].text.split("\n")[0] };
}

async function onDisk(key: string): Promise<string[]> {
  await setup.load();
  return setup.getItem(key).completions;
}

test("a tick older than the last five completions says it was recorded", async () => {
  const key = await daily(SIX_DAYS);

  const { ticked, sentence } = await tick({ key, on: "2026-03-01" });

  // The premise: the list alone cannot show the day that was just filled in.
  assert.deepEqual(ticked.completions, LAST_FIVE);
  assert.equal(ticked.date, "2026-03-01");
  assert.equal(ticked.recorded, true);
  assert.match(sentence, new RegExp(`^${key} logged as done for 2026-03-01\\.`));
  assert.deepEqual(await onDisk(key), ["2026-03-01", ...SIX_DAYS]);
});

test("a tick without `on` names today, and keeps the fields it had", async () => {
  const key = await daily();
  // Taken on both sides of the call, so a run over midnight does not fail.
  const earliest = todayIso();
  const { ticked, sentence } = await tick({ key });

  assert.ok([earliest, todayIso()].includes(ticked.date), ticked.date);
  assert.deepEqual(ticked, {
    key,
    type: "task",
    summary: "Daily review",
    status: "todo",
    priority: "medium",
    cadence: "daily",
    completions: [ticked.date],
    tickedThisPeriod: ticked.date === todayIso(),
    date: ticked.date,
    recorded: true,
  });
  assert.equal(
    sentence,
    `${key} logged as done for ${ticked.date}. Status is still todo; it returns when the daily cadence comes round.`,
  );
});

test("ticking the same date again is still recorded, once", async () => {
  const key = await daily(["2026-03-01"]);

  const { ticked, sentence } = await tick({ key, on: "2026-03-01" });

  assert.equal(ticked.date, "2026-03-01");
  assert.equal(ticked.recorded, true);
  assert.match(sentence, /logged as done for 2026-03-01\./);
  assert.deepEqual(await onDisk(key), ["2026-03-01"]);
});

test("an undo says the date is no longer recorded", async () => {
  const key = await daily(["2026-03-01", ...SIX_DAYS]);

  const { ticked, sentence } = await tick({ key, on: "2026-03-01", undo: true });

  assert.deepEqual(ticked.completions, LAST_FIVE);
  assert.equal(ticked.date, "2026-03-01");
  assert.equal(ticked.recorded, false);
  assert.equal(sentence, `Removed ${key}'s completion for 2026-03-01.`);
  assert.deepEqual(await onDisk(key), SIX_DAYS);
});

test("an undo without `on` is about today", async () => {
  const key = await daily([addDays(todayIso(), -1), todayIso(), addDays(todayIso(), 1)]);

  const { ticked, sentence } = await tick({ key, undo: true });

  assert.equal(ticked.recorded, false);
  assert.ok(!ticked.completions.includes(ticked.date));
  assert.equal(ticked.completions.length, 2);
  assert.equal(sentence, `Removed ${key}'s completion for ${ticked.date}.`);
});

test("an undo of a date that was never ticked does not claim to have removed it", async () => {
  const key = await daily(SIX_DAYS);

  const { ticked, sentence } = await tick({ key, on: "2025-01-01", undo: true });

  assert.equal(ticked.date, "2025-01-01");
  assert.equal(ticked.recorded, false);
  assert.equal(sentence, `${key} has no completion for 2025-01-01.`);
  assert.deepEqual(await onDisk(key), SIX_DAYS);
});

test("an undo answers for an item whose cadence was cleared, which lists no completions", async () => {
  const key = await daily(["2026-03-01", "2026-03-02"]);
  await setup.updateItem(key, { cadence: "none" });

  const { ticked, sentence } = await tick({ key, on: "2026-03-01", undo: true });

  assert.ok(!("completions" in ticked));
  assert.equal(ticked.date, "2026-03-01");
  assert.equal(ticked.recorded, false);
  assert.equal(sentence, `Removed ${key}'s completion for 2026-03-01.`);
  assert.deepEqual(await onDisk(key), ["2026-03-02"]);
});

test("an item whose file cannot be read is refused as a write, tick or undo", async () => {
  const key = await daily();
  await fs.writeFile(path.join(root, "items", `${key}.md`), "---\nkey: [broken\n---\n");

  for (const undo of [false, true]) {
    const result = (await client.callTool({
      name: "vault_tick_item",
      arguments: { key, on: "2026-03-01", undo },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(`${key} was not changed, because its file cannot be read`));
  }
});

for (const status of ["done", "disregard"] as const) {
  test(`a tick on a ${status} item is recorded, and does not say the item returns`, async () => {
    const key = await daily();
    await setup.updateItem(key, { status });

    const { ticked, sentence } = await tick({ key, on: "2026-03-01" });

    assert.equal(ticked.status, status);
    assert.equal(ticked.date, "2026-03-01");
    assert.equal(ticked.recorded, true);
    assert.equal(sentence, `${key} logged as done for 2026-03-01. Status is still ${status}.`);
  });
}
