import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Vault } from "todo-vault";

import { VaultService, type SessionStart, type SessionStartOptions } from "../src/index.js";
import { finish, fixture } from "./helpers.js";

/**
 * VaultService.prime (TV-74): the session-start view vault_prime gives an
 * agent, from the host service. Its result is core's objects rather than the
 * tool's trimmed JSON, so "the same as vault_prime" is checked as the same
 * rows in the same order, with the same match, handoff, counts and friction.
 */

/** Core's built MCP server: the one the embed ships and an agent's session runs. */
const SERVER = fileURLToPath(new URL("../../core/dist/mcp-server.js", import.meta.url));

async function connect(root: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, VAULT_DIR: root } as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "host-prime-test", version: "0" });
  await client.connect(transport);
  return client;
}

function git(root: string, ...args: string[]): string {
  const config = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false"];
  return execFileSync("git", [...config, ...args], { cwd: root, encoding: "utf8" }).trim();
}

/** Every file outside .git, with its bytes and mtime, to prove a call wrote nothing. */
async function files(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const stat = await fs.stat(full);
        out.set(path.relative(root, full), `${stat.mtimeMs} ${await fs.readFile(full, "base64")}`);
      }
    }
  };
  await walk(root);
  return out;
}

type Handoff = { author: string; at: string; body?: string } | null;
interface View {
  held: { key: string; match: string; handoff: Handoff; commentsAfterHandoff: number }[];
  ready: { total: number; keys: string[] };
  needsUser: string[];
  reviewRequests: { key: string; lastComment: { author: string; at: string } | null }[];
  friction: { open: number; unreadable: number };
}

/**
 * prime's result reduced to what vault_prime's reply carries: a role row's
 * handoff without its body, and a review request's last comment without its.
 */
function fromPrime(start: SessionStart): View {
  return {
    held: start.held.map(({ item, match, handoff, commentsAfterHandoff }) => ({
      key: item.key,
      match,
      handoff: handoff
        ? match === "role"
          ? { author: handoff.author, at: handoff.at }
          : { author: handoff.author, at: handoff.at, body: handoff.body }
        : null,
      commentsAfterHandoff,
    })),
    ready: { total: start.ready.total, keys: start.ready.items.map((i) => i.key) },
    needsUser: start.needsUser.map((i) => i.key),
    reviewRequests: start.reviewRequests.map(({ item, lastComment }) => ({
      key: item.key,
      lastComment: lastComment ? { author: lastComment.author, at: lastComment.at } : null,
    })),
    friction: start.friction,
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the tool's reply is untyped JSON */
function fromTool(body: any): View {
  return {
    held: body.held.map((h: any) => ({
      key: h.key,
      match: h.match,
      handoff: h.handoff,
      commentsAfterHandoff: h.commentsAfterHandoff,
    })),
    ready: { total: body.ready.total, keys: body.ready.items.map((i: any) => i.key) },
    needsUser: body.needsUser.map((i: any) => i.key),
    reviewRequests: body.reviewRequests.map((r: any) => ({ key: r.key, lastComment: r.lastComment })),
    friction: { open: body.friction.open, unreadable: body.friction.unreadable ?? 0 },
  };
}

/**
 * A git-tracked vault with something in every section: an exact and two role
 * holds (one with a handoff and a later comment, one with none), ready items
 * in three categories and one waiting on a dependency, a needs-user item, a
 * review request from another project, a TV item asking TV for a review
 * (which is not a review request), a friction note and an unreadable note.
 */
async function busyVault(): Promise<{ root: string; keys: Record<string, string> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-prime-"));
  const v = await Vault.init(root);
  await v.createProject({ key: "TV", name: "Todo vault" });
  await v.createProject({ key: "SA", name: "SessionsAI" });

  const mine = await v.createItem({ project: "TV", summary: "Mine", assignee: "core-worker", status: "in_progress" });
  await v.addComment(mine.key, "HANDOFF\nState: halfway", "core-worker");
  await v.addComment(mine.key, "PLAN: approved", "orchestrator");
  const theirs = await v.createItem({ project: "TV", summary: "Theirs", assignee: "core-worker@b", status: "in_progress" });
  await v.addComment(theirs.key, "HANDOFF  \nState: their notes", "core-worker@b");
  const quiet = await v.createItem({ project: "TV", summary: "Quiet", assignee: "core-worker@c", status: "blocked" });
  await v.addComment(quiet.key, "Started", "core-worker@c");

  const categories = ["core", "mcp", "core", "mcp", "core", "mcp", "core", "mcp", "core", "mcp", "core", "mcp"];
  for (const [n, category] of categories.entries()) {
    await v.createItem({
      project: "TV",
      summary: `Ready ${n}`,
      category,
      priority: n % 3 === 0 ? "high" : "medium",
    });
  }
  await v.createItem({ project: "TV", summary: "Desktop work", category: "desktop" });
  await v.createItem({ project: "TV", summary: "Waits", category: "core", dependsOn: [mine.key] });

  const ask = await v.createItem({ project: "TV", summary: "Ask", labels: ["needs-user"], status: "blocked", assignee: "orchestrator" });
  const review = await v.createItem({ project: "SA", summary: "Review me", labels: ["review-by:TV"] });
  await v.addComment(review.key, "Please look at the plan", "orchestrator@SA");
  // A TV item asking TV to review it: both sides leave it out of
  // reviewRequests, since it reaches TV through its own sections (TV-75).
  // Blocked and unassigned, so it shows in no other section either.
  const selfReview = await v.createItem({ project: "TV", summary: "Review myself", labels: ["review-by:TV"], status: "blocked" });
  await v.addScratch("friction: something was awkward");
  await v.addScratch("not friction");
  // A note with broken YAML, so friction.unreadable is 1 and is compared (TV-75).
  await fs.writeFile(path.join(root, "scratch", "11111111-1111-4111-8111-111111111111.md"), "---\nid: [\n---\n\nfriction: unreadable\n");

  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "Seed");
  return {
    root,
    keys: { mine: mine.key, theirs: theirs.key, quiet: quiet.key, ask: ask.key, review: review.key, selfReview: selfReview.key },
  };
}

test("prime gives the same rows, order, matches, handoffs and counts as vault_prime", async (t) => {
  const { root, keys } = await busyVault();
  const svc = new VaultService();
  await svc.open(root);
  const client = await connect(root);
  t.after(async () => {
    await client.close();
    await svc.stopWatching();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const cases: SessionStartOptions[] = [
    // A bare role: one exact row and two role rows, a category list, a limit below the total.
    { project: "TV", agent: "core-worker", category: ["core", "mcp"], readyLimit: 3 },
    // A branch name and no readyLimit: both default to 10 of the 13 ready.
    { project: "TV", agent: "core-worker@b" },
    { project: "TV", agent: "orchestrator", category: "desktop" },
    { project: "SA", agent: "nobody" },
  ];
  for (const args of cases) {
    const result = (await client.callTool({ name: "vault_prime", arguments: { ...args } })) as {
      isError?: boolean;
      structuredContent?: unknown;
      content: Array<{ text: string }>;
    };
    assert.equal(result.isError, undefined, result.content[0]?.text);
    const fromService = fromPrime(await svc.prime(args));
    assert.deepEqual(fromService, fromTool(result.structuredContent), JSON.stringify(args));
  }

  // The fixture really does exercise every section.
  const bare = await svc.prime(cases[0]);
  assert.deepEqual(
    bare.held.map((h) => [h.item.key, h.match]),
    [[keys.mine, "exact"], [keys.theirs, "role"], [keys.quiet, "role"]],
  );
  assert.equal(bare.held[0].commentsAfterHandoff, 1);
  assert.equal(bare.held[2].handoff, null);
  assert.equal(bare.ready.total, 12);
  assert.equal(bare.ready.items.length, 3);
  assert.deepEqual(bare.needsUser.map((i) => i.key), [keys.ask]);
  assert.deepEqual(bare.reviewRequests.map((r) => r.item.key), [keys.review]);
  assert.ok(
    svc.listItems({ project: "TV", label: "review-by:TV" }).items.some((i) => i.key === keys.selfReview && i.labels.includes("review-by:TV")),
    "the self-review item exists, so leaving it out of reviewRequests is a real check",
  );
  assert.deepEqual(bare.friction, { open: 1, unreadable: 1 });
  assert.equal((await svc.prime({ project: "TV", agent: "core-worker@b" })).ready.items.length, 10);

  // Unlike the tool's reply, the rows are whole: a role row keeps its
  // handoff's body, and a review request its last comment's.
  assert.equal(bare.held[1].handoff?.body, "HANDOFF  \nState: their notes");
  assert.equal(bare.reviewRequests[0].lastComment?.body, "Please look at the plan");
  assert.equal(bare.held[0].item.comments.length, 2);
});

test("prime writes nothing: HEAD, git status and every file and mtime are unchanged", async (t) => {
  const { root } = await busyVault();
  const svc = new VaultService();
  t.after(async () => {
    await svc.stopWatching();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  // The service commits every write (git: true), so a write would move HEAD.
  await svc.open(root);
  const head = git(root, "rev-parse", "HEAD");
  const before = await files(root);
  let changed = 0;
  svc.onChanged(() => (changed += 1));

  await svc.prime({ project: "TV", agent: "core-worker" });
  await svc.prime({ project: "TV", agent: "orchestrator", readyLimit: 50 });

  assert.deepEqual(await files(root), before);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(changed, 0);
});

test("prime reloads first, so it sees an item another process just wrote", async () => {
  const f = await fixture();
  try {
    const external = await f.outside.createItem({
      project: "ACME",
      summary: "Written outside",
      assignee: "core-worker@x",
      status: "in_progress",
    });
    const start = await f.svc.prime({ project: "ACME", agent: "core-worker@x" });
    assert.deepEqual(start.held.map((h) => h.item.key), [external.key]);
  } finally {
    await finish(f);
  }
});

test("prime queued behind an attach batch sees the finished item", async () => {
  const f = await fixture();
  try {
    await f.svc.updateItem(f.key, { assignee: "core-worker@x" });
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-prime-src-"));
    const paths: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const file = path.join(sources, `file-${n}.txt`);
      await fs.writeFile(file, `file ${n}`);
      paths.push(file);
    }
    const attach = f.svc.attachPaths(f.key, paths, false);
    const start = await f.svc.prime({ project: "ACME", agent: "core-worker@x" });
    await attach;
    assert.equal(start.held.length, 1);
    assert.equal(start.held[0].item.links.length, 4);
    await fs.rm(sources, { recursive: true, force: true });
  } finally {
    await finish(f);
  }
});

test("prime rejects a readyLimit that is not a whole number of 1 or more, and an unknown project", async () => {
  const f = await fixture();
  try {
    for (const readyLimit of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(f.svc.prime({ project: "ACME", agent: "a", readyLimit }), RangeError, String(readyLimit));
    }
    // No upper cap, unlike the tool's 100.
    assert.equal((await f.svc.prime({ project: "ACME", agent: "a", readyLimit: 1000 })).ready.items.length, 1);
    await assert.rejects(f.svc.prime({ project: "NOPE", agent: "a" }), /NOPE/);
  } finally {
    await finish(f);
  }
});

test("prime on a service with no vault open rejects", async () => {
  await assert.rejects(new VaultService().prime({ project: "ACME", agent: "a" }), /No vault is open/);
});
