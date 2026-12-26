// TV-115: a caller that has shown a person an item's status can say so when it
// moves the item, and the write is refused if that is no longer the status.
// `a` and `b` are two Vaults on one folder, standing in for two processes, and
// `b` loaded before `a` wrote.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import type { Status } from "../src/constants.js";
import { UnexpectedStatusError, Vault, VaultError } from "../src/vault.js";

const execFileAsync = promisify(execFile);

/** ACME-1, ACME-2 and so on, ranked in that order, with the statuses given. */
async function twoWriters(statuses: Status[], git = false): Promise<{ a: Vault; b: Vault }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-expected-status-"));
  if (git) {
    await execFileAsync("git", ["init"], { cwd: dir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
  }
  const setup = await Vault.init(dir, { git });
  await setup.createProject({ key: "ACME", name: "Acme" });
  for (const [i, status] of statuses.entries()) {
    const { key } = await setup.createItem({ project: "ACME", summary: "An item", status });
    await setup.updateItem(key, { rank: (i + 1) * 1000 });
  }
  return { a: await Vault.open(dir, { git }), b: await Vault.open(dir, { git }) };
}

/** Every file outside `.git`, by its path. */
async function files(vault: Vault): Promise<Map<string, string>> {
  const entries = await fs.readdir(vault.root, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((p) => !path.relative(vault.root, p).startsWith(".git"));
  return new Map(await Promise.all(paths.map(async (p) => [p, await fs.readFile(p, "utf8")] as const)));
}

/** Run a call that must be refused, check that it changed no file, and return the error. */
async function refused(vault: Vault, call: () => Promise<unknown>): Promise<VaultError> {
  const before = await files(vault);
  let error: unknown;
  await assert.rejects(call, (err) => ((error = err), true));
  assert.deepEqual(await files(vault), before, "no file changed");
  assert.ok(error instanceof VaultError, String(error));
  return error;
}

/** The same, for a status that did not match. */
async function mismatch(vault: Vault, call: () => Promise<unknown>, key: string, status: Status): Promise<string> {
  const error = await refused(vault, call);
  assert.ok(error instanceof UnexpectedStatusError, error.message);
  assert.deepEqual(
    { name: error.name, code: error.code, key: error.key, status: error.status },
    { name: "VaultError", code: "UNEXPECTED_STATUS", key, status },
  );
  return error.message;
}

const commits = async (vault: Vault) =>
  Number((await execFileAsync("git", ["rev-list", "--count", "HEAD"], { cwd: vault.root, windowsHide: true })).stdout);

const order = async (vault: Vault) =>
  (await Vault.open(vault.root)).listItems({ project: "ACME", sort: "rank" }).items.map((i) => i.key.slice(5)).join(" ");

test("transition writes when the status is the one expected", async () => {
  const { a } = await twoWriters(["todo"]);
  const item = await a.transition("ACME-1", "in_progress", { expectedStatus: "todo" });
  assert.equal(item.status, "in_progress");
  assert.ok(item.startDate, "by the same rules as without it");
});

test("transition refuses a status another process set, and commits nothing", async () => {
  const { a, b } = await twoWriters(["todo"], true);
  await a.transition("ACME-1", "blocked");
  assert.equal(b.getItem("ACME-1").status, "todo", "b has not seen it");

  const before = await commits(b);
  const message = await mismatch(
    b,
    () => b.transition("ACME-1", "in_progress", { expectedStatus: "todo" }),
    "ACME-1",
    "blocked",
  );
  assert.equal(message, "ACME-1 is blocked, not todo as expected. Nothing was changed.");
  assert.equal(await commits(b), before);

  // The caller can go on from what the error says.
  await b.transition("ACME-1", "in_progress", { expectedStatus: "blocked" });
});

test("an expected status that went stale in memory passes when the file has it", async () => {
  const { a, b } = await twoWriters(["todo"]);
  await a.transition("ACME-1", "blocked");
  await b.transition("ACME-1", "in_progress", { expectedStatus: "blocked" });
});

test("transition names the mismatch, not the workflow, when both would refuse", async () => {
  const { a, b } = await twoWriters(["in_progress"]);
  await a.transition("ACME-1", "blocked");
  await mismatch(b, () => b.transition("ACME-1", "in_review", { expectedStatus: "in_progress" }), "ACME-1", "blocked");
  // With the right one, the workflow still has its say.
  const error = await refused(b, () => b.transition("ACME-1", "in_review", { expectedStatus: "blocked" }));
  assert.ok(!(error instanceof UnexpectedStatusError), error.message);
});

test("an item already at the new status is a mismatch", async () => {
  const { a, b } = await twoWriters(["todo"]);
  await a.transition("ACME-1", "in_progress");
  await mismatch(b, () => b.transition("ACME-1", "in_progress", { expectedStatus: "todo" }), "ACME-1", "in_progress");
});

test("moveItem writes when all three statuses are the ones expected, each its own", async () => {
  const { a } = await twoWriters(["todo", "blocked", "todo", "in_progress"]);
  await a.moveItem(
    "ACME-4",
    { after: "ACME-1", before: "ACME-2" },
    { expectedStatus: "in_progress", expectedAfterStatus: "todo", expectedBeforeStatus: "blocked" },
  );
  assert.equal(await order(a), "1 4 2 3");
});

test("moveItem refuses when the item or a named neighbour has another status, and names that one", async () => {
  const position = { after: "ACME-1", before: "ACME-2" };
  const all = { expectedStatus: "todo", expectedAfterStatus: "todo", expectedBeforeStatus: "todo" } as const;
  const { a, b } = await twoWriters(["todo", "todo", "todo"], true);

  // From the last one checked to the first, so each has to win over the ones before.
  await a.transition("ACME-2", "blocked");
  let before = await commits(b);
  assert.equal(
    await mismatch(b, () => b.moveItem("ACME-3", position, all), "ACME-2", "blocked"),
    "ACME-2 is blocked, not todo as expected, so ACME-3 was not moved. Nothing was changed.",
  );
  await a.transition("ACME-1", "in_progress");
  await mismatch(b, () => b.moveItem("ACME-3", position, all), "ACME-1", "in_progress");
  await a.transition("ACME-3", "done");
  assert.equal(
    await mismatch(b, () => b.moveItem("ACME-3", position, all), "ACME-3", "done"),
    "ACME-3 is done, not todo as expected. Nothing was changed.",
  );
  assert.equal(await commits(b), before + 2, "only a's two since");

  // Each is checked on its own, and only when asked.
  before = await commits(b);
  await mismatch(b, () => b.moveItem("ACME-3", position, { expectedBeforeStatus: "todo" }), "ACME-2", "blocked");
  await mismatch(b, () => b.moveItem("ACME-3", position, { expectedAfterStatus: "todo" }), "ACME-1", "in_progress");
  assert.equal(await commits(b), before);
  await b.moveItem("ACME-3", position);
  assert.equal(await commits(b), before + 1);
});

test("a last card that was closed no longer pulls a drop at the end out of place", async () => {
  const { a, b } = await twoWriters(["todo", "todo", "todo"]);
  await a.transition("ACME-3", "done");
  await mismatch(
    b,
    () => b.moveItem("ACME-1", { after: "ACME-3" }, { expectedAfterStatus: "todo" }),
    "ACME-3",
    "done",
  );
});

test("an expected status for a neighbour that is not named is refused", async () => {
  const { a } = await twoWriters(["todo", "todo"]);
  assert.equal(
    (await refused(a, () => a.moveItem("ACME-1", { after: "ACME-2" }, { expectedBeforeStatus: "todo" }))).message,
    "expectedBeforeStatus was given without before, so there is no item to check. Nothing was changed.",
  );
  assert.match(
    (await refused(a, () => a.moveItem("ACME-1", {}, { expectedAfterStatus: "todo" }))).message,
    /^expectedAfterStatus was given without after,/,
  );
});

test("an expected status in moveItem's second argument is refused, and any other extra key there is not", async () => {
  const { a } = await twoWriters(["todo", "todo"]);
  // From a variable, as TypeScript refuses it only in a literal.
  for (const name of ["expectedStatus", "expectedAfterStatus", "expectedBeforeStatus"]) {
    const position = { after: "ACME-2", [name]: "todo" };
    assert.equal(
      (await refused(a, () => a.moveItem("ACME-1", position))).message,
      `${name} goes in moveItem's third argument, not in the second with after and before. Nothing was changed.`,
    );
  }
  const position = { after: "ACME-2", column: "todo" };
  await a.moveItem("ACME-1", position);
  assert.equal(await order(a), "2 1");
});

test("a neighbour that cannot be read stops the move only when its status is expected", async () => {
  const { b } = await twoWriters(["todo", "todo", "todo"]);
  await fs.writeFile(b.itemPath("ACME-1"), "---\nkey: [\n---\n");
  const move = (opts?: { expectedAfterStatus: Status }) =>
    b.moveItem("ACME-3", { after: "ACME-1", before: "ACME-2" }, opts);

  const error = await refused(b, () => move({ expectedAfterStatus: "todo" }));
  assert.ok(!(error instanceof UnexpectedStatusError), "its status is not known, so there is none to give");
  assert.match(
    error.message,
    /^ACME-3 was not moved, and nothing was changed, because the status of ACME-1 cannot be checked: its file cannot be read\. .*items\/ACME-1\.md: /,
  );
  assert.ok((await move()).rank! < 2000, "placed by the copy in memory, as before");
});

test("an option core does not know is refused, and one that is undefined is left out", async () => {
  const { a } = await twoWriters(["todo", "todo"]);
  // As plain JavaScript, or a caller of a newer build's option, would send them.
  const transition = (opts: unknown) => a.transition("ACME-1", "in_progress", opts as never);
  const move = (opts: unknown) => a.moveItem("ACME-1", { after: "ACME-2" }, opts as never);

  for (const call of [transition, move]) {
    assert.match((await refused(a, () => call({ expectStatus: "todo" }))).message, /^Unknown option expectStatus\. Known: expectedStatus/);
    assert.match((await refused(a, () => call({ expected: undefined }))).message, /^Unknown option expected\./);
    assert.match((await refused(a, () => call({ expectedStatus: "doing" }))).message, /^expectedStatus is not a status: doing\. One of: todo, /);
    assert.match((await refused(a, () => call({ expectedStatus: null }))).message, /^expectedStatus is not a status: null\./);
    assert.match((await refused(a, () => call("todo"))).message, /^The options must be an object/);
    assert.match((await refused(a, () => call(null))).message, /^The options must be an object/);
  }
  // moveItem's options are not transition's.
  assert.match((await refused(a, () => transition({ expectedAfterStatus: "todo" }))).message, /^Unknown option expectedAfterStatus\./);

  await move({ expectedStatus: undefined, expectedAfterStatus: undefined, expectedBeforeStatus: undefined });
  await transition({ expectedStatus: undefined });
  assert.equal(await order(a), "2 1");
});
