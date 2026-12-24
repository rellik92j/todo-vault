import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault, VaultError, type HistoryPage } from "todo-vault";

import { VaultService } from "../src/index.js";
import { finish, fixture, sleep, until, watcherSettles } from "./helpers.js";

/**
 * close() (TV-89). The git children are counted by wrapping the open Vault's
 * `gitStatus` and `history`, the two paths that run git outside a write: core
 * binds execFile at import, so child_process cannot be watched from here.
 * Each wrapper waits at a gate the test opens, so close() can be caught with
 * git work still running.
 */

interface Gate {
  wait: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** A promise's state, read without waiting for it. */
function watch(p: Promise<unknown>): { settled: boolean } {
  const state = { settled: false };
  const done = (): void => {
    state.settled = true;
  };
  p.then(done, done);
  return state;
}

function isClosedError(err: unknown): boolean {
  return err instanceof VaultError && /closed/.test(err.message);
}

test("close() waits for a watcher reload's git, and nothing runs or is sent after it", async () => {
  const f = await fixture();
  try {
    const g = gate();
    let calls = 0;
    let active = 0;
    f.svc.read((v) => {
      const real = v.gitStatus.bind(v);
      v.gitStatus = async () => {
        calls++;
        active++;
        try {
          await g.wait;
          return await real();
        } finally {
          active--;
        }
      };
    });
    let events = 0;
    f.svc.onChanged(() => events++);
    await watcherSettles();

    await f.outside.createItem({ project: "ACME", summary: "Starts a reload" });
    await until(() => calls > 0, "the watcher's reload to reach git");

    const closing = f.svc.close();
    const state = watch(closing);
    await sleep(200);
    assert.equal(state.settled, false, "close() resolved with the reload's git still held");

    g.open();
    await closing;
    assert.equal(active, 0, "a git call was still running after close() resolved");
    assert.equal(events, 0, "the reload finished after close() and still sent a snapshot");
    assert.equal(f.svc.isOpen, false);

    const before = calls;
    await f.outside.createItem({ project: "ACME", summary: "After close" });
    await sleep(1000);
    assert.equal(calls, before, "a reload started after close()");
    assert.equal(events, 0, "a snapshot was sent after close()");

    // SA's symptom: on Windows a git child or a watcher handle still in the
    // folder makes this fail with EPERM. No retries, so it would show.
    await fs.rm(f.dir, { recursive: true, force: true });
  } finally {
    await finish(f);
  }
});

test("close() waits for an unqueued getHistory, which still gets its page", async () => {
  const f = await fixture();
  try {
    const g = gate();
    let active = 0;
    f.svc.read((v) => {
      const real = v.history.bind(v);
      v.history = async (query) => {
        active++;
        try {
          await g.wait;
          return await real(query);
        } finally {
          active--;
        }
      };
    });

    const history = f.svc.getHistory({});
    const closing = f.svc.close();
    const state = watch(closing);
    await sleep(200);
    assert.equal(state.settled, false, "close() resolved with git log still held");

    g.open();
    await closing;
    assert.equal(active, 0);
    const page: HistoryPage = await history;
    assert.ok(Array.isArray(page.entries));
  } finally {
    await finish(f);
  }
});

test("a write queued before close() still lands, and its caller gets the item", async () => {
  const f = await fixture();
  try {
    const write = f.svc.createItem({ project: "ACME", summary: "Queued before close" });
    await f.svc.close();
    const item = await write;
    await f.outside.load();
    assert.equal(f.outside.getItem(item.key).summary, "Queued before close");
  } finally {
    await finish(f);
  }
});

test("an open() in flight when close() lands is refused and leaves no watcher or vault", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-"));
  const svc = new VaultService();
  try {
    const seed = await Vault.init(dir);
    await seed.createProject({ key: "ACME", name: "Acme" });

    let events = 0;
    svc.onChanged(() => events++);
    const order: string[] = [];
    const opening = svc.open(dir).then(
      () => order.push("opened"),
      (err: unknown) => order.push(isClosedError(err) ? "refused" : `failed: ${String(err)}`),
    );
    const closing = svc.close().then(() => order.push("closed"));
    await Promise.all([opening, closing]);

    assert.deepEqual(order, ["refused", "closed"]);
    assert.equal(svc.isOpen, false);
    assert.equal(svc.root, undefined);
    // The private field, since an event could not tell a live watcher from
    // one the closed service ignores.
    assert.equal((svc as unknown as { watcher: unknown }).watcher, undefined, "a watcher was left running");

    await seed.createItem({ project: "ACME", summary: "Unwatched" });
    await sleep(800);
    assert.equal(events, 0);
  } finally {
    await svc.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("after close() every entry point refuses, and close() and stopWatching() stay safe", async () => {
  const f = await fixture();
  try {
    const first = f.svc.close();
    assert.equal(f.svc.close(), first, "a second close() returned a different promise");
    await first;

    await assert.rejects(f.svc.snapshot(), isClosedError);
    await assert.rejects(f.svc.reload(), isClosedError);
    await assert.rejects(f.svc.refresh(), isClosedError);
    await assert.rejects(f.svc.createItem({ project: "ACME", summary: "Too late" }), isClosedError);
    await assert.rejects(f.svc.listScratch(), isClosedError);
    await assert.rejects(f.svc.prime({ project: "ACME", agent: "core-worker" }), isClosedError);
    await assert.rejects(f.svc.getHistory({}), isClosedError);
    await assert.rejects(f.svc.open(f.dir), isClosedError);
    await assert.rejects(f.svc.init(f.dir), isClosedError);

    assert.throws(() => f.svc.listItems({}), isClosedError);
    assert.throws(() => f.svc.getAgenda("today"), isClosedError);
    assert.throws(() => f.svc.getRelated(f.key), isClosedError);
    assert.throws(() => f.svc.getDependencies(f.key), isClosedError);
    assert.throws(() => f.svc.read((v) => v.root), isClosedError);
    assert.throws(() => f.svc.itemPath(f.key), isClosedError);

    await f.svc.close();
    await f.svc.stopWatching();
    assert.equal(f.svc.isOpen, false);
  } finally {
    await finish(f);
  }
});
