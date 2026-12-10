/**
 * TV-6: sessionStart, the read behind vault_prime. One call answers what
 * PROTOCOL.md's session start took several to collect: what you hold and its
 * last HANDOFF, what is ready, what waits on the user, and the friction count.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "../src/vault.js";
import {
  agentMatches,
  isFrictionNote,
  isHandoff,
  isReviewLabelFor,
  latestHandoff,
  reviewLabel,
  sessionStart,
} from "../src/session-start.js";

async function tmpVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-session-start-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "TV", name: "Todo vault" });
  await vault.createProject({ key: "SA", name: "Sessions" });
  return vault;
}

const comment = (body: string) => ({ author: "x", at: "2026-12-05T00:00:00.000Z", body });

test("agentMatches: an @ name is exact only, a bare name also matches its role", () => {
  assert.equal(agentMatches("core-worker@a", "core-worker@a"), "exact");
  assert.equal(agentMatches("  Core-Worker@A ", "core-worker@a"), "exact");
  assert.equal(agentMatches("core-worker@b", "core-worker@a"), null);
  assert.equal(agentMatches("core-worker@b", "core-worker"), "role");
  assert.equal(agentMatches("core-worker", "core-worker"), "exact");
  assert.equal(agentMatches("core-workerx@b", "core-worker"), null);
  assert.equal(agentMatches("orchestrator", "Orchestrator"), "exact");
  assert.equal(agentMatches(undefined, "orchestrator"), null);
  assert.equal(agentMatches("   ", "orchestrator"), null);
  assert.equal(agentMatches("orchestrator", "  "), null);
});

test("isHandoff wants HANDOFF alone or on its own first line", () => {
  assert.equal(isHandoff(comment("HANDOFF\nState: x")), true);
  assert.equal(isHandoff(comment("  HANDOFF\r\nState: x")), true);
  assert.equal(isHandoff(comment("HANDOFF")), true);
  assert.equal(isHandoff(comment("HANDOFF notes are written at the end")), false);
  assert.equal(isHandoff(comment("handoff\nState: x")), false);
  assert.equal(isHandoff(comment("PLAN\nHANDOFF\n")), false);
});

test("isHandoff allows trailing spaces or tabs after the word on its first line", () => {
  assert.equal(isHandoff(comment("HANDOFF   \nState: x")), true);
  assert.equal(isHandoff(comment("HANDOFF\t\r\nState: x")), true);
  assert.equal(isHandoff(comment("  HANDOFF  \r\nState: x")), true);
  assert.equal(isHandoff(comment("HANDOFF  notes\nState: x")), false);
  assert.equal(isHandoff(comment("handoff  \nState: x")), false);
});

test("latestHandoff counts a trailing-space HANDOFF as the latest", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "TV", summary: "A" });
  await vault.addComment(item.key, "HANDOFF\nState: one", "a");
  await vault.addComment(item.key, "HANDOFF   \nState: two", "b");
  const { handoff, commentsAfterHandoff } = latestHandoff(vault.getItem(item.key));
  assert.equal(handoff?.author, "b");
  assert.equal(commentsAfterHandoff, 0);
});

test("latestHandoff takes the last one and counts what came after", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "TV", summary: "A" });
  assert.deepEqual(latestHandoff(item), { handoff: null, commentsAfterHandoff: 0 });

  await vault.addComment(item.key, "first note", "a");
  await vault.addComment(item.key, "HANDOFF\nState: one", "a");
  await vault.addComment(item.key, "HANDOFF\nState: two", "b");
  await vault.addComment(item.key, "PLAN: approved", "orchestrator");
  const { handoff, commentsAfterHandoff } = latestHandoff(vault.getItem(item.key));
  assert.equal(handoff?.body, "HANDOFF\nState: two");
  assert.equal(handoff?.author, "b");
  assert.equal(commentsAfterHandoff, 1);

  const bare = await vault.createItem({ project: "TV", summary: "B" });
  await vault.addComment(bare.key, "just a note", "a");
  assert.deepEqual(latestHandoff(vault.getItem(bare.key)), { handoff: null, commentsAfterHandoff: 1 });
});

test("held is open items in the project, exact matches before role matches", async () => {
  const vault = await tmpVault();
  const other = await vault.createItem({ project: "TV", summary: "Other copy", assignee: "core-worker@b", status: "in_progress" });
  const mine = await vault.createItem({ project: "TV", summary: "Mine", assignee: "core-worker@a", status: "in_progress" });
  const preassigned = await vault.createItem({ project: "TV", summary: "Pre-assigned", assignee: "core-worker@a" });
  const review = await vault.createItem({ project: "TV", summary: "In review", assignee: "core-worker@a", status: "in_review" });
  await vault.createItem({ project: "TV", summary: "Done", assignee: "core-worker@a", status: "done" });
  await vault.createItem({ project: "TV", summary: "Dropped", assignee: "core-worker@a", status: "disregard" });
  await vault.createItem({ project: "SA", summary: "Other project", assignee: "core-worker@a", status: "in_progress" });

  const exact = await sessionStart(vault, { project: "TV", agent: "core-worker@a" });
  assert.deepEqual(
    exact.held.map((h) => h.item.key).sort(),
    [mine.key, preassigned.key, review.key].sort(),
  );
  assert.ok(exact.held.every((h) => h.match === "exact"));

  const byRole = await sessionStart(vault, { project: "TV", agent: "core-worker" });
  assert.equal(byRole.held.length, 4);
  assert.ok(byRole.held.every((h) => h.match === "role"));
  assert.ok(byRole.held.some((h) => h.item.key === other.key));

  await vault.updateItem(other.key, { assignee: "core-worker" });
  const mixed = await sessionStart(vault, { project: "TV", agent: "core-worker" });
  assert.equal(mixed.held[0].item.key, other.key);
  assert.equal(mixed.held[0].match, "exact");
  assert.ok(mixed.held.slice(1).every((h) => h.match === "role"));
});

test("ready is vault_ready's set, filtered by one or several categories and cut to readyLimit", async () => {
  const vault = await tmpVault();
  for (const category of ["core", "mcp", "desktop", "tooling", "core"]) {
    await vault.createItem({ project: "TV", summary: category, category });
  }
  await vault.createItem({ project: "TV", summary: "No category" });
  await vault.createItem({ project: "TV", summary: "Taken", category: "core", assignee: "x" });
  await vault.createItem({ project: "SA", summary: "Elsewhere", category: "core" });

  const all = await sessionStart(vault, { project: "TV", agent: "a" });
  const expected = vault.listItems({ project: "TV", ready: true }).items.map((i) => i.key);
  assert.equal(all.ready.total, 6);
  assert.deepEqual(all.ready.items.map((i) => i.key), expected);

  const one = await sessionStart(vault, { project: "TV", agent: "a", category: "core" });
  assert.equal(one.ready.total, 2);

  const several = await sessionStart(vault, {
    project: "TV",
    agent: "a",
    category: ["core", "mcp", "tooling"],
    readyLimit: 2,
  });
  assert.equal(several.ready.total, 4);
  assert.equal(several.ready.items.length, 2);
  assert.deepEqual(
    several.ready.items.map((i) => i.key),
    expected.filter((k) => ["core", "mcp", "tooling"].includes(vault.getItem(k).category ?? "")).slice(0, 2),
  );
});

test("needsUser is open items in the project with the label", async () => {
  const vault = await tmpVault();
  const waiting = await vault.createItem({ project: "TV", summary: "Ask", labels: ["needs-user"], status: "blocked" });
  await vault.createItem({ project: "TV", summary: "Answered", labels: ["needs-user"], status: "done" });
  await vault.createItem({ project: "SA", summary: "Other project", labels: ["needs-user"], status: "blocked" });
  const start = await sessionStart(vault, { project: "TV", agent: "a" });
  assert.deepEqual(start.needsUser.map((i) => i.key), [waiting.key]);
});

test("friction counts every friction: note on the shared pad", async () => {
  assert.equal(isFrictionNote("friction: x"), true);
  assert.equal(isFrictionNote("  Friction: x"), true);
  assert.equal(isFrictionNote("FRICTION: [SA] x"), true);
  assert.equal(isFrictionNote("frictionless"), false);
  assert.equal(isFrictionNote("a note about friction: x"), false);

  const vault = await tmpVault();
  await vault.addScratch("friction: one");
  await vault.addScratch("friction: [SA] two");
  await vault.addScratch("an idea");
  const start = await sessionStart(vault, { project: "TV", agent: "a" });
  assert.deepEqual(start.friction, { open: 2, unreadable: 0 });
});

test("isReviewLabelFor matches review-by:<project> trimmed and in any case", () => {
  assert.equal(reviewLabel("TV"), "review-by:TV");
  assert.equal(isReviewLabelFor("review-by:TV", "TV"), true);
  assert.equal(isReviewLabelFor("review-by:tv", "TV"), true);
  assert.equal(isReviewLabelFor("  Review-By:TV ", "TV"), true);
  assert.equal(isReviewLabelFor("review-by:TVX", "TV"), false);
  assert.equal(isReviewLabelFor("review-by:SA", "TV"), false);
  assert.equal(isReviewLabelFor("review-by: TV", "TV"), false);
  assert.equal(isReviewLabelFor("needs-user", "TV"), false);
});

test("reviewRequests is open items in other projects labelled for this one", async () => {
  const vault = await tmpVault();
  await vault.createProject({ key: "XX", name: "Third" });
  const asked = await vault.createItem({ project: "SA", summary: "Review my findings", labels: ["review-by:TV"] });
  await vault.addComment(asked.key, "Please look", "orchestrator");
  await vault.addComment(asked.key, "Reviewed: fine", "orchestrator@TV");
  const lower = await vault.createItem({ project: "XX", summary: "Lowercased", labels: ["review-by:tv"], status: "blocked" });
  // Wrong project, closed items, and an item in TV itself are all left out.
  await vault.createItem({ project: "SA", summary: "Asks XX", labels: ["review-by:XX"] });
  await vault.createItem({ project: "SA", summary: "Reviewed and done", labels: ["review-by:TV"], status: "done" });
  await vault.createItem({ project: "SA", summary: "Dropped", labels: ["review-by:TV"], status: "disregard" });
  await vault.createItem({ project: "TV", summary: "Own project", labels: ["review-by:TV"] });

  const start = await sessionStart(vault, { project: "TV", agent: "core-worker@a" });
  assert.deepEqual(start.reviewRequests.map((r) => r.item.key).sort(), [asked.key, lower.key].sort());
  const answered = start.reviewRequests.find((r) => r.item.key === asked.key)!;
  assert.equal(answered.lastComment?.author, "orchestrator@TV");
  assert.equal(answered.lastComment?.body, "Reviewed: fine");
  assert.equal(start.reviewRequests.find((r) => r.item.key === lower.key)!.lastComment, null);

  // The same rows whoever primes: the server cannot tell roles apart.
  const orch = await sessionStart(vault, { project: "TV", agent: "orchestrator" });
  assert.deepEqual(orch.reviewRequests.map((r) => r.item.key).sort(), [asked.key, lower.key].sort());

  // XX sees SA's request for it; SA, asked by nobody, sees an empty list.
  const xx = await sessionStart(vault, { project: "XX", agent: "orchestrator" });
  assert.deepEqual(xx.reviewRequests.map((r) => r.item.summary), ["Asks XX"]);
  const sa = await sessionStart(vault, { project: "SA", agent: "orchestrator" });
  assert.deepEqual(sa.reviewRequests, []);
});

test("reviewRequests come back in work order, not key order", async () => {
  const vault = await tmpVault();
  // Created lowest-priority first, so key order is the reverse of work order.
  const low = await vault.createItem({ project: "SA", summary: "Low, no date", priority: "low", labels: ["review-by:TV"] });
  const high = await vault.createItem({ project: "SA", summary: "High, no date", priority: "high", labels: ["review-by:TV"] });
  const dated = await vault.createItem({ project: "SA", summary: "Due soon", priority: "lowest", dueDate: "2026-12-31", labels: ["review-by:TV"] });

  const start = await sessionStart(vault, { project: "TV", agent: "orchestrator" });
  // Dated items first, then by priority, highest first. Deliberately unsorted.
  assert.deepEqual(start.reviewRequests.map((r) => r.item.key), [dated.key, high.key, low.key]);
});

test("an unknown project is refused", async () => {
  const vault = await tmpVault();
  await assert.rejects(sessionStart(vault, { project: "NOPE", agent: "a" }), /No project with key NOPE/);
});
