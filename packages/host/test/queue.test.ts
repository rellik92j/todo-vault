import assert from "node:assert/strict";
import test from "node:test";

import { finish, fixture } from "./helpers.js";

test("concurrent writes all land, each with its own key", async () => {
  const f = await fixture();
  try {
    const created = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => f.svc.createItem({ project: "ACME", summary: `Parallel ${n}` })),
    );
    const keys = created.map((item) => item.key);
    assert.equal(new Set(keys).size, 5);
    const snap = await f.svc.snapshot();
    for (const key of keys) assert.ok(snap.items.some((i) => i.key === key), `${key} is in the snapshot`);
  } finally {
    await finish(f);
  }
});

test("a rejected write does not hold up the ones queued behind it", async () => {
  const f = await fixture();
  try {
    const failing = f.svc.updateItem("ACME-999", { summary: "No such item" });
    const next = f.svc.createItem({ project: "ACME", summary: "After the failure" });
    await assert.rejects(failing);
    assert.equal((await next).summary, "After the failure");
  } finally {
    await finish(f);
  }
});

test("a snapshot asked for during a write waits for it", async () => {
  const f = await fixture();
  try {
    const write = f.svc.createItem({ project: "ACME", summary: "Queued first" });
    const snap = await f.svc.snapshot();
    const item = await write;
    assert.ok(snap.items.some((i) => i.key === item.key));
  } finally {
    await finish(f);
  }
});

test("a write reloads first, so it sees and keeps what another process wrote", async () => {
  const f = await fixture();
  try {
    // Unqueued and unwatched: the service's index has not seen this item.
    const external = await f.outside.createItem({ project: "ACME", summary: "Written outside" });

    // Updating it only works if the service reloaded before writing.
    const updated = await f.svc.updateItem(external.key, { priority: "high" });
    assert.equal(updated.summary, "Written outside");
    assert.equal(updated.priority, "high");

    // And a create takes the next key rather than reusing the external one.
    const mine = await f.svc.createItem({ project: "ACME", summary: "Written by the service" });
    assert.notEqual(mine.key, external.key);

    const snap = await f.svc.snapshot();
    const summaries = snap.items.map((i) => i.summary).sort();
    assert.deepEqual(summaries, ["Seed item", "Written by the service", "Written outside"]);
  } finally {
    await finish(f);
  }
});
