import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { GitStatus } from "todo-vault";
import { emptyLog, gitLabel, gitTitle, notRecording } from "../src/renderer/src/git-notes.js";

const lastCommit = { hash: "1111111", subject: "A change", at: "2026-12-26T12:00:05+01:00" };
const healthy: GitStatus = {
  enabled: true,
  gitAvailable: true,
  isRepo: true,
  repoRoot: "C:/vault",
  ignored: false,
  lastCommit,
  healthy: true,
};
const unhealthy: GitStatus = { ...healthy, healthy: false };
const REASON = "fatal: bad config line 1 in file .git/config";
const SAID = `Git cannot read this vault's history: ${REASON}`;

describe("a repository git cannot read", () => {
  const faults: [string, GitStatus][] = [
    ["refused", { ...unhealthy, isRepo: false, repoRoot: undefined, lastCommit: undefined, fault: REASON }],
    ["damaged", { ...unhealthy, lastCommit: undefined, fault: REASON }],
    ["with a newest commit", { ...unhealthy, fault: REASON }],
    ["after a failed commit", { ...unhealthy, lastError: "index.lock is held", fault: REASON }],
    ["that ignores the vault", { ...unhealthy, ignored: true, fault: REASON }],
  ];
  for (const [name, git] of faults) {
    test(`${name}: gives git's reason, and leaves the log to be shown`, () => {
      assert.equal(gitLabel(git), "history unreadable");
      assert.equal(gitTitle(git), SAID);
      assert.equal(notRecording(git), null);
      assert.equal(emptyLog(git), SAID);
    });
  }
});

describe("without a fault", () => {
  test("the sidebar says whether writes are being committed", () => {
    assert.equal(gitLabel(healthy), "history on");
    assert.equal(gitLabel(unhealthy), "history off");
    assert.equal(gitLabel({ ...unhealthy, lastError: "index.lock is held" }), "history off");
    assert.equal(gitLabel({ ...unhealthy, isRepo: false }), "history off");
    assert.equal(gitLabel({ ...unhealthy, ignored: true }), "history off");
    assert.equal(gitLabel({ ...unhealthy, gitAvailable: false, isRepo: false }), "history off");
  });

  test("the tooltip says where commits go, or why the last one failed", () => {
    assert.equal(gitTitle(healthy), "Every write is committed to C:/vault");
    assert.equal(gitTitle({ ...unhealthy, lastError: "index.lock is held" }), "index.lock is held");
    assert.equal(gitTitle(unhealthy), "Auto-commit is not active for this vault");
  });

  test("the History view says which case it is", () => {
    assert.equal(notRecording(healthy), null);
    assert.equal(emptyLog(healthy), "Nothing recorded here.");
    assert.match(notRecording({ ...unhealthy, gitAvailable: false, isRepo: false }) ?? "", /^Git is not installed/);
    assert.match(notRecording({ ...unhealthy, isRepo: false }) ?? "", /is not a git repository/);
    assert.match(notRecording({ ...unhealthy, ignored: true }) ?? "", /ignores it/);
    assert.equal(notRecording({ ...healthy, lastCommit: undefined }), "No commits yet.");
  });
});
