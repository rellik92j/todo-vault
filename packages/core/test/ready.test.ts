/**
 * TV-4: `dependsOn` and the ready set.
 *
 * Readiness used to be a convention, `blocked-by` links each agent checked by
 * fetching every candidate. Now an item carries the keys it waits on, writes
 * refuse a dependency that could never be met (a missing key, the item
 * itself, an ancestor, a loop), and `listItems({ ready: true })` answers
 * "what can I start" in one query.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "../src/vault.js";

async function tmpVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-ready-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

function readyKeys(vault: Vault, filter: Record<string, unknown> = {}): string[] {
  return vault.listItems({ ...filter, ready: true }).items.map((i) => i.key);
}

test("ready is todo and unassigned, and nothing else", async () => {
  const vault = await tmpVault();
  const plain = await vault.createItem({ project: "ACME", summary: "Plain" });
  await vault.createItem({ project: "ACME", summary: "Taken", assignee: "core-worker@x" });
  for (const status of ["in_progress", "in_review", "blocked", "done", "disregard"] as const) {
    await vault.createItem({ project: "ACME", summary: status, status });
  }
  assert.deepEqual(readyKeys(vault), [plain.key]);
  assert.equal(vault.isReady(plain), true);
});

test("a chain becomes ready one link at a time", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  const c = await vault.createItem({ project: "ACME", summary: "C", dependsOn: [b.key] });

  assert.deepEqual(readyKeys(vault), [a.key]);
  await vault.transition(a.key, "done");
  assert.deepEqual(readyKeys(vault), [b.key], "C still waits on B");
  await vault.transition(b.key, "in_progress");
  assert.deepEqual(readyKeys(vault), [], "an in-progress blocker is not met");
  await vault.transition(b.key, "done");
  assert.deepEqual(readyKeys(vault), [c.key]);
});

test("a disregarded blocker counts as met; todo and blocked do not", async () => {
  const vault = await tmpVault();
  const dropped = await vault.createItem({ project: "ACME", summary: "Dropped", status: "disregard" });
  const stuck = await vault.createItem({ project: "ACME", summary: "Stuck", status: "blocked" });
  const open = await vault.createItem({ project: "ACME", summary: "Open", assignee: "someone" });
  const afterDropped = await vault.createItem({ project: "ACME", summary: "1", dependsOn: [dropped.key] });
  await vault.createItem({ project: "ACME", summary: "2", dependsOn: [stuck.key] });
  await vault.createItem({ project: "ACME", summary: "3", dependsOn: [open.key] });
  assert.deepEqual(readyKeys(vault), [afterDropped.key]);
});

test("a dependency on another project counts like any other", async () => {
  const vault = await tmpVault();
  await vault.createProject({ key: "SA", name: "Sessions" });
  const core = await vault.createItem({ project: "ACME", summary: "Core change", assignee: "x" });
  const ext = await vault.createItem({ project: "SA", summary: "Uses it", dependsOn: [core.key] });
  assert.deepEqual(readyKeys(vault, { project: "SA" }), []);
  await vault.transition(core.key, "in_progress");
  await vault.transition(core.key, "done");
  assert.deepEqual(readyKeys(vault, { project: "SA" }), [ext.key]);
});

test("umbrellas, recurring items and future starts are never ready", async () => {
  const vault = await tmpVault();
  const epic = await vault.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  const parentTask = await vault.createItem({ project: "ACME", summary: "Has open subtasks", parent: epic.key });
  const sub = await vault.createItem({ project: "ACME", type: "subtask", summary: "Sub", parent: parentTask.key });
  await vault.createItem({ project: "ACME", summary: "Umbrella task", labels: ["umbrella"] });
  await vault.createItem({ project: "ACME", summary: "Daily", cadence: "daily" });
  await vault.createItem({ project: "ACME", summary: "Later", startDate: "2999-01-01" });
  const startedToday = await vault.createItem({ project: "ACME", summary: "Today", startDate: "2000-01-01" });

  assert.deepEqual(readyKeys(vault).sort(), [sub.key, startedToday.key].sort());

  // Once its only child closes, the task is work in its own right again.
  await vault.transition(sub.key, "done");
  assert.ok(readyKeys(vault).includes(parentTask.key));
  assert.equal(vault.isReady(epic), false, "an epic stays out even with no open children");
});

test("ready comes back in work order, and vault_move_item's rank does not change it", async () => {
  const vault = await tmpVault();
  const low = await vault.createItem({ project: "ACME", summary: "Low", priority: "low" });
  const high = await vault.createItem({ project: "ACME", summary: "High", priority: "high" });
  const due = await vault.createItem({ project: "ACME", summary: "Due", priority: "lowest", dueDate: "2999-01-01" });
  const medium = await vault.createItem({ project: "ACME", summary: "Medium" });
  const expected = [due.key, high.key, medium.key, low.key];
  assert.deepEqual(readyKeys(vault), expected);

  await vault.moveItem(low.key, { before: due.key });
  assert.deepEqual(readyKeys(vault), expected);
});

test("a dependency on a missing item is refused on write, and unmet if it turns up on disk", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Waits" });
  await assert.rejects(
    vault.createItem({ project: "ACME", summary: "x", dependsOn: ["ACME-99"] }),
    /Cannot depend on ACME-99: no item with that key/,
  );
  await assert.rejects(vault.updateItem(item.key, { addDependsOn: ["ACME-99"] }), /no item with that key/);

  // An older build's re-key leaves exactly this behind.
  const file = vault.itemPath(item.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - ACME-99"), "utf8");
  await vault.load();
  assert.deepEqual(vault.getItem(item.key).dependsOn, ["ACME-99"]);
  assert.deepEqual(readyKeys(vault), []);
  assert.deepEqual(vault.dependencies(item.key), [{ key: "ACME-99", item: undefined }]);

  // The dangling key does not block other edits of the list.
  const other = await vault.createItem({ project: "ACME", summary: "Other" });
  const updated = await vault.updateItem(item.key, { addDependsOn: [other.key] });
  assert.deepEqual(updated.dependsOn, ["ACME-99", other.key]);
});

test("cycles are refused with the loop named, and nothing is written", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  const c = await vault.createItem({ project: "ACME", summary: "C", dependsOn: [b.key] });
  const before = await fs.readFile(vault.itemPath(a.key), "utf8");

  await assert.rejects(vault.updateItem(a.key, { dependsOn: [a.key] }), /ACME-1 cannot depend on itself/);
  await assert.rejects(
    vault.updateItem(a.key, { addDependsOn: [b.key] }),
    /that would make a cycle, ACME-1 -> ACME-2 -> ACME-1/,
  );
  await assert.rejects(
    vault.updateItem(a.key, { addDependsOn: [c.key] }),
    /that would make a cycle, ACME-1 -> ACME-3 -> ACME-2 -> ACME-1/,
  );
  assert.equal(await fs.readFile(vault.itemPath(a.key), "utf8"), before, "file bytes unchanged");
  assert.deepEqual(vault.getItem(a.key).dependsOn, []);
  assert.deepEqual(vault.dependencyCycles(), []);
});

test("an item cannot depend on one of its parents, by dependency or by re-parenting", async () => {
  const vault = await tmpVault();
  const epic = await vault.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  const task = await vault.createItem({ project: "ACME", summary: "Task", parent: epic.key });
  const sub = await vault.createItem({ project: "ACME", type: "subtask", summary: "Sub", parent: task.key });
  await assert.rejects(vault.updateItem(sub.key, { addDependsOn: [epic.key] }), /is one of its parents/);
  await assert.rejects(
    vault.createItem({ project: "ACME", type: "subtask", summary: "x", parent: task.key, dependsOn: [task.key] }),
    /is one of its parents/,
  );

  const otherEpic = await vault.createItem({ project: "ACME", type: "epic", summary: "Other epic" });
  const loose = await vault.createItem({ project: "ACME", summary: "Loose", dependsOn: [otherEpic.key] });
  await assert.rejects(vault.updateItem(loose.key, { parent: otherEpic.key }), /is one of its parents/);
});

test("moving a parent under an item one of its descendants waits on is refused", async () => {
  // The reviewer's case: subtask Z under task T waits on epic E, then T is
  // moved under E. Z's own parent never changes, but E becomes its ancestor.
  const vault = await tmpVault();
  const e = await vault.createItem({ project: "ACME", type: "epic", summary: "E" });
  const t = await vault.createItem({ project: "ACME", summary: "T" });
  const z = await vault.createItem({ project: "ACME", type: "subtask", summary: "Z", parent: t.key, dependsOn: [e.key] });
  const before = await fs.readFile(vault.itemPath(t.key), "utf8");

  await assert.rejects(
    vault.updateItem(t.key, { parent: e.key }),
    new RegExp(`Cannot put ${t.key} under ${e.key}: ${z.key}, beneath ${t.key}, depends on ${e.key}`),
  );
  assert.equal(await fs.readFile(vault.itemPath(t.key), "utf8"), before, "file bytes unchanged");
  assert.equal(vault.getItem(t.key).parent, undefined);

  // The same move into another project, under a parent there, is refused too.
  await vault.createProject({ key: "OPS", name: "Ops" });
  const opsEpic = await vault.createItem({ project: "OPS", type: "epic", summary: "Ops epic" });
  await vault.updateItem(z.key, { addDependsOn: [opsEpic.key] });
  await assert.rejects(
    vault.moveItemsToProject(t.key, "OPS", { parent: opsEpic.key }),
    new RegExp(`${z.key}, beneath ${t.key}, depends on ${opsEpic.key}`),
  );
  assert.equal(vault.getItem(t.key).project, "ACME");
  assert.deepEqual(vault.dependenciesOnAncestors(), []);
});

test("doctor's check finds a dependency on an ancestor left on disk", async () => {
  // What an older build's re-parent leaves behind: it does not know dependsOn.
  const vault = await tmpVault();
  const e = await vault.createItem({ project: "ACME", type: "epic", summary: "E" });
  const t = await vault.createItem({ project: "ACME", summary: "T" });
  const z = await vault.createItem({ project: "ACME", type: "subtask", summary: "Z", parent: t.key, dependsOn: [e.key] });
  const file = vault.itemPath(t.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, `cadence: none\nparent: ${e.key}`), "utf8");
  await vault.load();
  assert.equal(vault.getItem(t.key).parent, e.key);
  assert.deepEqual(vault.dependenciesOnAncestors(), [{ key: z.key, ancestor: e.key }]);
});

test("a malformed dependsOn written by hand still loads", async () => {
  // A file is never rejected for what its dependsOn says (SCHEMA.md). The
  // build before the field loaded all three of these; so must this one.
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const empty = await vault.createItem({ project: "ACME", summary: "Empty value" });
  const scalar = await vault.createItem({ project: "ACME", summary: "Single string" });
  const lower = await vault.createItem({ project: "ACME", summary: "Lowercase key" });
  const cases: [string, string][] = [
    [empty.key, "dependsOn:"],
    [scalar.key, `dependsOn: ${a.key}`],
    [lower.key, "dependsOn:\n  - acme-1"],
  ];
  for (const [key, yaml] of cases) {
    const file = vault.itemPath(key);
    const raw = await fs.readFile(file, "utf8");
    await fs.writeFile(file, raw.replace(/^cadence: none$/m, `cadence: none\n${yaml}`), "utf8");
  }

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.deepEqual(vault.getItem(empty.key).dependsOn, []);
  assert.deepEqual(vault.getItem(scalar.key).dependsOn, [a.key]);
  assert.deepEqual(vault.getItem(lower.key).dependsOn, ["acme-1"]);
  assert.equal(vault.listItems({ limit: 500 }).total, 4, "every item is listed");

  // Null reads as none, so it is ready; the single string waits on A; the
  // lowercase key names no item, so it counts as unmet.
  assert.deepEqual(readyKeys(vault).sort(), [a.key, empty.key].sort());
  await vault.transition(a.key, "done");
  assert.deepEqual(readyKeys(vault).sort(), [empty.key, scalar.key].sort());

  // A later write keeps the lowercase key (it is not being added), and still
  // refuses one newly added.
  const lowerNext = await vault.updateItem(lower.key, { summary: "Still lowercase" });
  assert.deepEqual(lowerNext.dependsOn, ["acme-1"]);
  await assert.rejects(vault.updateItem(lower.key, { addDependsOn: ["acme-2"] }));
});

test("add and remove still edit a list that holds a malformed key (TV-32)", async () => {
  // The reviewer's case on PR #123: with [acme-2] on disk, every add/remove
  // was refused because the merged list was format-checked as a whole.
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Holds a bad key" });
  const two = await vault.createItem({ project: "ACME", summary: "Two" });
  const three = await vault.createItem({ project: "ACME", summary: "Three" });
  const file = vault.itemPath(item.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, "cadence: none\ndependsOn:\n  - acme-2"), "utf8");
  await vault.load();

  // Adding checks only the key added; the malformed one is carried as written.
  const added = await vault.updateItem(item.key, { addDependsOn: [three.key] });
  assert.deepEqual(added.dependsOn, ["acme-2", three.key]);
  assert.deepEqual(vault.dependencies(item.key).map((d) => [d.key, d.item?.key]), [
    ["acme-2", undefined],
    [three.key, three.key],
  ]);

  // Removing a well-formed key works around it too.
  const removedValid = await vault.updateItem(item.key, { removeDependsOn: [three.key] });
  assert.deepEqual(removedValid.dependsOn, ["acme-2"]);

  // The added key itself must still look like a key, and is still checked.
  await assert.rejects(vault.updateItem(item.key, { addDependsOn: ["acme-3"] }), /Item keys look like ACME-42/);
  await assert.rejects(vault.updateItem(item.key, { addDependsOn: [item.key] }), /cannot depend on itself/);

  // The malformed entry is removed by its exact text; text it does not hold
  // is a no-op, as for labels.
  const unchanged = await vault.updateItem(item.key, { removeDependsOn: ["ACME-2 "] });
  assert.deepEqual(unchanged.dependsOn, ["acme-2"]);
  const removedBad = await vault.updateItem(item.key, {
    removeDependsOn: ["acme-2"],
    addDependsOn: [two.key],
  });
  assert.deepEqual(removedBad.dependsOn, [two.key]);
  assert.match(await fs.readFile(file, "utf8"), /dependsOn:\n {2}- ACME-2\n/);

  // An empty string is still refused: it cannot be an entry anyone meant.
  await assert.rejects(vault.updateItem(item.key, { removeDependsOn: [""] }));
});

test("dependsOn entries that are neither strings nor numbers are dropped on the next write", async () => {
  // SCHEMA.md says so: a boolean or a mapping cannot be a key, and the list a
  // write produces holds only what was read as text. A date-shaped value is
  // read as a string by this YAML parser, so it is kept (and counts as unmet).
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const item = await vault.createItem({ project: "ACME", summary: "Odd entries" });
  const file = vault.itemPath(item.key);
  const raw = await fs.readFile(file, "utf8");
  const odd = `cadence: none\ndependsOn:\n  - ${a.key}\n  - 2026-01-01\n  - true\n  - { key: ACME-9 }\n  - 7`;
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, odd), "utf8");

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  assert.deepEqual(vault.getItem(item.key).dependsOn, [a.key, "2026-01-01", "7"]);

  await vault.updateItem(item.key, { summary: "Rewritten" });
  const written = await fs.readFile(file, "utf8");
  assert.match(written, /dependsOn:\n {2}- ACME-1\n {2}- 2026-01-01\n {2}- "7"\nsync:/);
  assert.doesNotMatch(written, /- true|ACME-9/);
});

test("duplicates fold, and add/remove apply to the list as loaded", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B" });
  const c = await vault.createItem({ project: "ACME", summary: "C", dependsOn: [a.key, a.key, b.key] });
  assert.deepEqual(c.dependsOn, [a.key, b.key]);

  // Another process adds a dependency behind this one's back...
  const other = await Vault.open(vault.root);
  const d = await other.createItem({ project: "ACME", summary: "D" });
  await other.updateItem(c.key, { addDependsOn: [d.key] });
  // ...and an add resolved after a reload keeps it.
  await vault.load();
  const next = await vault.updateItem(c.key, { addDependsOn: [a.key], removeDependsOn: [b.key] });
  assert.deepEqual(next.dependsOn, [a.key, d.key]);

  await assert.rejects(
    vault.updateItem(c.key, { dependsOn: [], addDependsOn: [a.key] }),
    /either dependsOn .* or addDependsOn\/removeDependsOn/,
  );
  await assert.rejects(
    vault.updateItem(c.key, { addDependsOn: [a.key], removeDependsOn: [a.key] }),
    /ACME-1 is in both addDependsOn and removeDependsOn/,
  );
  assert.deepEqual((await vault.updateItem(c.key, { dependsOn: [] })).dependsOn, []);
});

test("dependents show up as backlinks and as dependents", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  const linker = await vault.createItem({ project: "ACME", summary: "Linker" });
  await vault.addLink(linker.key, { type: "item", target: a.key, label: "see" });
  // An item that both links and depends is listed once.
  await vault.addLink(b.key, { type: "item", target: a.key, label: "blocked-by" });

  assert.deepEqual(vault.dependents(a.key).map((i) => i.key), [b.key]);
  assert.deepEqual(vault.backlinks(a.key).map((i) => i.key).sort(), [b.key, linker.key].sort());
});

test("a re-key rewrites dependsOn elsewhere in the vault", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  await vault.renameProject("ACME", "ACX");
  assert.deepEqual(vault.getItem("ACX-2").dependsOn, ["ACX-1"]);

  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.moveItemsToProject("ACX-1", "OPS");
  assert.deepEqual(vault.getItem("ACX-2").dependsOn, ["OPS-1"]);
});

test("dependsOn is local only: adding one to a pushed item does not mark it drifted", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B" });
  await vault.markPushed(b.key, "JIRA-1");
  const next = await vault.updateItem(b.key, { addDependsOn: [a.key] });
  assert.equal(next.sync.state, "pushed");
});

test("an item with no dependencies is written exactly as before the field existed", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const raw = await fs.readFile(vault.itemPath(a.key), "utf8");
  assert.doesNotMatch(raw, /dependsOn/);

  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  await vault.updateItem(b.key, { dependsOn: [] });
  assert.doesNotMatch(await fs.readFile(vault.itemPath(b.key), "utf8"), /dependsOn/, "cleared list leaves no key");
});

test("dependencyCycles reports a loop left on disk once", async () => {
  const vault = await tmpVault();
  const a = await vault.createItem({ project: "ACME", summary: "A" });
  const b = await vault.createItem({ project: "ACME", summary: "B", dependsOn: [a.key] });
  const file = vault.itemPath(a.key);
  const raw = await fs.readFile(file, "utf8");
  await fs.writeFile(file, raw.replace(/^cadence: none$/m, `cadence: none\ndependsOn:\n  - ${b.key}`), "utf8");
  await vault.load();
  assert.deepEqual(vault.dependencyCycles(), [[a.key, b.key, a.key]]);
  assert.deepEqual(readyKeys(vault), []);
});
