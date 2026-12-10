import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { VaultSnapshot } from "../src/index.js";
import { finish, fixture, sleep, until, watcherSettles } from "./helpers.js";

test("a change made outside the service sends a snapshot that has it", async () => {
  const f = await fixture();
  try {
    const seen: VaultSnapshot[] = [];
    f.svc.onChanged((snap) => seen.push(snap));
    await watcherSettles();

    const external = await f.outside.createItem({ project: "ACME", summary: "From outside" });
    await until(() => seen.some((s) => s.items.some((i) => i.key === external.key)), "a snapshot with the new item");
  } finally {
    await finish(f);
  }
});

test("a burst of changes is debounced into fewer snapshots than writes", async () => {
  const f = await fixture();
  try {
    const seen: VaultSnapshot[] = [];
    f.svc.on("changed", (snap: VaultSnapshot) => seen.push(snap));
    await watcherSettles();

    for (let n = 1; n <= 5; n++) await f.outside.createItem({ project: "ACME", summary: `Burst ${n}` });
    await until(() => (seen.at(-1)?.items.length ?? 0) === 6, "a snapshot holding all five");
    // Let any trailing event arrive before counting.
    await sleep(600);
    assert.ok(seen.length < 5, `expected fewer than 5 snapshots, got ${seen.length}`);
    assert.equal(seen.at(-1)?.items.length, 6);
  } finally {
    await finish(f);
  }
});

test("atomic-write temp files are ignored", async () => {
  const f = await fixture();
  try {
    let events = 0;
    f.svc.onChanged(() => events++);
    await watcherSettles();

    await fs.writeFile(path.join(f.dir, "items", "ACME-1.md.tmp-1234"), "half a write");
    await sleep(1000);
    assert.equal(events, 0, "a .tmp- file sent a snapshot");

    // And the watcher is still alive: a real change after it does send one.
    await f.outside.createItem({ project: "ACME", summary: "Real change" });
    await until(() => events > 0, "a snapshot after a real change");
  } finally {
    await finish(f);
  }
});

test("a scratch note written outside sends a snapshot that has it", async () => {
  const f = await fixture();
  try {
    const seen: VaultSnapshot[] = [];
    f.svc.onChanged((snap) => seen.push(snap));
    await watcherSettles();

    const note = await f.outside.addScratch("jotted over MCP");
    await until(() => seen.some((s) => s.scratch.some((n) => n.id === note.id)), "a snapshot with the note");
  } finally {
    await finish(f);
  }
});

test("onChanged's return value unsubscribes only that listener", async () => {
  const f = await fixture();
  try {
    let kept = 0;
    let dropped = 0;
    f.svc.onChanged(() => kept++);
    const unsubscribe = f.svc.onChanged(() => dropped++);
    unsubscribe();
    await watcherSettles();

    await f.outside.createItem({ project: "ACME", summary: "Seen by one listener" });
    await until(() => kept > 0, "the kept listener to fire");
    assert.equal(dropped, 0);
  } finally {
    await finish(f);
  }
});

test("nothing is sent after stopWatching", async () => {
  const f = await fixture();
  try {
    let events = 0;
    f.svc.onChanged(() => events++);
    await watcherSettles();
    await f.svc.stopWatching();

    await f.outside.createItem({ project: "ACME", summary: "Unwatched" });
    await sleep(1000);
    assert.equal(events, 0);
  } finally {
    await finish(f);
  }
});
