import assert from "node:assert/strict";
import test from "node:test";

import type { VaultSnapshot } from "../src/index.js";
import { finish, fixture, stopWatchingFully, until, watcherSettles } from "./helpers.js";

test("refresh() picks up another process's change without asking git anything (TV-105)", async () => {
  const f = await fixture();
  try {
    // So that only refresh() can bring the change in.
    await stopWatchingFully(f.svc);
    let gitCalls = 0;
    f.svc.read((v) => {
      v.gitStatus = async () => {
        gitCalls++;
        throw new Error("refresh() asked for the git status");
      };
    });
    let events = 0;
    f.svc.onChanged(() => events++);

    await f.outside.updateItem(f.key, { summary: "Changed outside" });
    assert.equal(f.svc.read((v) => v.getItem(f.key).summary), "Seed item", "the change was already in memory");

    const found = await f.svc.refresh();
    assert.equal(f.svc.read((v) => v.getItem(f.key).summary), "Changed outside");
    assert.deepEqual(found, { items: 1, projects: 1, errors: [], notices: [] });
    assert.equal(gitCalls, 0);
    assert.equal(events, 0, "refresh() sent a changed event");
  } finally {
    await finish(f);
  }
});

test("refresh() waits for the writes queued before it", async () => {
  const f = await fixture();
  try {
    let written = false;
    const write = f.svc.updateItem(f.key, { summary: "Queued first" }).then(() => (written = true));
    await f.svc.refresh();
    assert.equal(written, true, "refresh() resolved before the write did");
    assert.equal(f.svc.read((v) => v.getItem(f.key).summary), "Queued first");
    await write;
  } finally {
    await finish(f);
  }
});

test("a change refresh() already picked up still reaches onChanged", async () => {
  const f = await fixture();
  try {
    const seen: VaultSnapshot[] = [];
    f.svc.onChanged((snap) => seen.push(snap));
    await watcherSettles();

    await f.outside.updateItem(f.key, { summary: "Changed outside" });
    await f.svc.refresh();
    await until(() => seen.some((s) => s.items[0].summary === "Changed outside"), "a snapshot with the change");
  } finally {
    await finish(f);
  }
});
