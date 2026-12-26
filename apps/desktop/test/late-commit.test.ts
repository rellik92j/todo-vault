import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { GitStatus } from "todo-vault";
import {
  commitLooks,
  isLateCommit,
  LOOK_AFTER_MS,
  readForItem,
  sameGit,
  type ItemRead,
  type Timer,
} from "../src/renderer/src/late-commit.js";

const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const commit = (hash: string, at: string) => ({ hash: hash.slice(0, 7), subject: "A change", at });

describe("a late commit", () => {
  const shown = commit(OLD, "2026-12-26T12:00:05+01:00");

  test("is another one, newer or in the same second", () => {
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T12:00:06+01:00" }, shown), true);
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T12:00:05+01:00" }, shown), true);
  });

  test("is any one, when the snapshot has none", () => {
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T12:00:05+01:00" }, undefined), true);
  });

  test("is not the one on screen, by its short hash", () => {
    assert.equal(isLateCommit({ hash: OLD, at: shown.at }, shown), false);
  });

  test("is not an older one, which the log shows when the newest commit touched no item", () => {
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T12:00:04+01:00" }, shown), false);
  });

  test("goes by the moment, not by how the committer's clock writes it", () => {
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T11:00:06+00:00" }, shown), true);
    assert.equal(isLateCommit({ hash: NEW, at: "2026-12-26T13:00:04+02:00" }, shown), false);
  });

  test("is not there when the log is empty", () => {
    assert.equal(isLateCommit(undefined, shown), false);
    assert.equal(isLateCommit(undefined, undefined), false);
  });
});

test("a git status is the same only as a whole", () => {
  const git: GitStatus = {
    enabled: true,
    gitAvailable: true,
    isRepo: true,
    ignored: false,
    healthy: true,
    lastCommit: commit(OLD, "2026-12-26T12:00:05+01:00"),
  };
  assert.equal(sameGit(git, structuredClone(git)), true);
  assert.equal(sameGit(git, { ...git, lastCommit: commit(NEW, "2026-12-26T12:00:05+01:00") }), false);
  assert.equal(sameGit(git, { ...git, lastError: "refused" }), false);
});

describe("when to look", () => {
  /** A clock that moves only when told, and the times at which there was a look. */
  function setUp({
    worthIt = () => true,
    onLook = () => {},
  }: { worthIt?: () => boolean; onLook?: () => void } = {}) {
    let now = 0;
    let made = 0;
    const due = new Map<unknown, { at: number; run: () => void }>();
    const timer: Timer = {
      set: (run, ms) => {
        due.set(++made, { at: now + ms, run });
        return made;
      },
      clear: (handle) => void due.delete(handle),
    };
    const lookedAt: number[] = [];
    const looks = commitLooks(
      () => {
        lookedAt.push(now);
        onLook();
      },
      worthIt,
      timer,
    );
    const pass = (ms: number): void => {
      const end = now + ms;
      for (;;) {
        const next = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].run();
      }
      now = end;
    };
    return { looks, lookedAt, pass };
  }

  test("twice after a change, and then no more", () => {
    const { looks, lookedAt, pass } = setUp();
    looks.follow();
    pass(60_000);
    lookedAt.length = 0;
    looks.changed();
    pass(60_000);
    assert.deepEqual(lookedAt, LOOK_AFTER_MS.map((ms) => 60_000 + ms));
  });

  test("twice for a history just opened, but not for a second one beside it", () => {
    const { looks, lookedAt, pass } = setUp();
    looks.follow();
    pass(500);
    looks.follow();
    pass(60_000);
    assert.deepEqual(lookedAt, LOOK_AFTER_MS);
  });

  test("a further change starts them again", () => {
    const { looks, lookedAt, pass } = setUp();
    looks.follow();
    pass(2_000);
    looks.changed();
    pass(60_000);
    assert.deepEqual(lookedAt, [1_000, 3_000, 6_000]);
  });

  test("never without a history on screen", () => {
    const { looks, lookedAt, pass } = setUp();
    looks.changed();
    pass(60_000);
    assert.deepEqual(lookedAt, []);
  });

  test("not after the last history has gone, and it counts each one once", () => {
    const { looks, lookedAt, pass } = setUp();
    const first = looks.follow();
    const second = looks.follow();
    first();
    first();
    pass(1_500);
    assert.deepEqual(lookedAt, [1_000], "one is still there");
    second();
    pass(60_000);
    assert.deepEqual(lookedAt, [1_000], "the one still waiting is dropped");
    looks.changed();
    pass(60_000);
    assert.deepEqual(lookedAt, [1_000]);
  });

  test("not after another vault is on screen", () => {
    const { looks, lookedAt, pass } = setUp();
    looks.follow();
    looks.cancel();
    pass(60_000);
    assert.deepEqual(lookedAt, []);
  });

  test("not where no commit can come, until that changes", () => {
    let repository = false;
    const { looks, lookedAt, pass } = setUp({ worthIt: () => repository });
    looks.follow();
    looks.changed();
    pass(60_000);
    assert.deepEqual(lookedAt, []);
    repository = true;
    looks.changed();
    pass(60_000);
    assert.equal(lookedAt.length, 2);
  });

  test("the last look still runs after one that found a commit, and then nothing", () => {
    // Two late commits, as two new items can have: neither takes the write lock.
    const landed = [900, 3_500];
    const found: number[] = [];
    const { looks, lookedAt, pass } = setUp({
      onLook: () => {
        const at = lookedAt[lookedAt.length - 1];
        while (landed.length && landed[0] <= at) found.push(landed.shift()!);
      },
    });
    looks.follow();
    pass(1_000);
    assert.deepEqual(found, [900]);
    pass(60_000);
    assert.deepEqual(found, [900, 3_500]);
    assert.deepEqual(lookedAt, LOOK_AFTER_MS);
  });
});

describe("when the open item's history is read", () => {
  type Now = Omit<ItemRead, "oneMore">;
  /** Feeds the panel's states in turn, and says for each whether it read. */
  const reads = (...states: Array<Now | "reopened">): boolean[] => {
    let last: ItemRead | null = null;
    const out: boolean[] = [];
    for (const state of states) {
      if (state === "reopened") {
        last = null;
        continue;
      }
      const { read, next } = readForItem(last, state);
      last = next;
      out.push(read);
    }
    return out;
  };
  const at = (updated: string, head: string | undefined, rank?: number): Now => ({ updated, rank, head });

  test("a section just opened reads, and the same again does not", () => {
    assert.deepEqual(reads(at("1", "a"), at("1", "a")), [true, false]);
  });

  test("a change before its commit reads, and so does the commit, once", () => {
    assert.deepEqual(
      reads(at("1", "a"), at("2", "a"), at("2", "b"), at("2", "c"), at("2", "d")),
      [true, true, true, false, false],
    );
  });

  test("a change together with a new commit is one read, with one more allowed", () => {
    assert.deepEqual(reads(at("1", "a"), at("2", "b"), at("2", "b"), at("2", "c"), at("2", "d")), [
      true,
      true,
      false,
      true,
      false,
    ]);
  });

  test("two quick changes, the first with its commit and the second without", () => {
    // Both changes and the first commit in one snapshot, then the second commit.
    assert.deepEqual(reads(at("1", "a"), at("3", "b"), at("3", "c"), at("3", "d")), [true, true, true, false]);
  });

  test("a rank given in passing counts as a change", () => {
    assert.deepEqual(reads(at("1", "a"), at("1", "a", 64), at("1", "b", 64), at("1", "c", 64)), [
      true,
      true,
      true,
      false,
    ]);
  });

  test("another item, or the section closed and opened, starts over", () => {
    assert.deepEqual(reads(at("1", "a"), at("1", "b"), at("1", "c"), "reopened", at("1", "c"), at("1", "d")), [
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  test("a status that could not be read is not a new commit", () => {
    assert.deepEqual(reads(at("1", "a"), at("1", undefined), at("1", "a"), at("1", "b")), [
      true,
      false,
      false,
      true,
    ]);
  });

  test("the first commit of a vault is a new one", () => {
    assert.deepEqual(reads(at("1", undefined), at("1", "a")), [true, true]);
  });
});
