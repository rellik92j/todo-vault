import assert from "node:assert/strict";
import test from "node:test";

import type { VaultService, VaultSnapshot } from "../src/index.js";
import { finish, fixture, stopWatchingFully, type Fixture } from "./helpers.js";

/**
 * How many times a change makes the service read the whole vault (TV-105).
 *
 * `emitSnapshot` is what the watcher's debounce calls. It is called directly,
 * with the watcher stopped, so that how many changes arrive, and when, does not
 * depend on how busy the machine is. watcher.test.ts covers the watcher itself.
 */
function changeArrives(svc: VaultService): Promise<void> {
  return (svc as unknown as { emitSnapshot(): Promise<void> }).emitSnapshot();
}

interface Watched extends Fixture {
  seen: VaultSnapshot[];
  loads(): number;
  /** Called at the end of each load, once it has read the disk, and awaited. */
  afterLoad(hook: (nth: number) => Promise<void> | void): void;
}

async function watched(): Promise<Watched> {
  const f = await fixture();
  await stopWatchingFully(f.svc);
  const seen: VaultSnapshot[] = [];
  f.svc.onChanged((snap) => seen.push(snap));
  let loads = 0;
  let hook: (nth: number) => Promise<void> | void = () => {};
  f.svc.read((v) => {
    const real = v.load.bind(v);
    v.load = async () => {
      const nth = ++loads;
      const result = await real();
      await hook(nth);
      return result;
    };
  });
  return { ...f, seen, loads: () => loads, afterLoad: (h) => (hook = h) };
}

function summaries(snap: VaultSnapshot): string[] {
  return snap.items.map((i) => i.summary).sort();
}

test("one change is one load and one snapshot", async () => {
  const f = await watched();
  try {
    await f.outside.updateItem(f.key, { summary: "Changed outside" });
    await changeArrives(f.svc);
    assert.equal(f.loads(), 1);
    assert.deepEqual(f.seen.map(summaries), [["Changed outside"]]);
  } finally {
    await finish(f);
  }
});

test("changes that arrive while a write holds the queue share one reload, which has them all", async () => {
  const f = await watched();
  try {
    const arrivals: Promise<void>[] = [];
    f.afterLoad(async (nth) => {
      if (nth !== 1) return;
      // Inside the write's own load, so the queue is held.
      for (let n = 1; n <= 5; n++) {
        await f.outside.createItem({ project: "ACME", summary: `Outside ${n}` });
        arrivals.push(changeArrives(f.svc));
      }
    });
    await f.svc.updateItem(f.key, { priority: "high" });
    await Promise.all(arrivals);

    assert.equal(arrivals.length, 5);
    assert.equal(f.loads(), 2, "the write's load, and one reload for all five changes");
    assert.deepEqual(f.seen.map(summaries), [
      ["Outside 1", "Outside 2", "Outside 3", "Outside 4", "Outside 5", "Seed item"],
    ]);
  } finally {
    await finish(f);
  }
});

test("a change that arrives after a reload has read gets a reload of its own", async () => {
  const f = await watched();
  try {
    let second: Promise<void> | undefined;
    f.afterLoad(async (nth) => {
      if (nth !== 1) return;
      await f.outside.updateItem(f.key, { summary: "Too late for the first" });
      second = changeArrives(f.svc);
    });
    await changeArrives(f.svc);
    assert.ok(second, "the change arrived during the first reload");
    await second;

    assert.equal(f.loads(), 2);
    assert.deepEqual(f.seen.map(summaries), [["Seed item"], ["Too late for the first"]]);
  } finally {
    await finish(f);
  }
});

test("a reload that fails does not stop the next one", async () => {
  const logged: string[] = [];
  const f = await watched();
  (f.svc as unknown as { log: (message: string) => void }).log = (message) => logged.push(message);
  try {
    f.afterLoad((nth) => {
      if (nth === 1) throw new Error("the disk went away");
    });
    await changeArrives(f.svc);
    assert.equal(logged.length, 1);
    assert.deepEqual(f.seen, []);

    await changeArrives(f.svc);
    assert.deepEqual(f.seen.map(summaries), [["Seed item"]]);
  } finally {
    await finish(f);
  }
});
