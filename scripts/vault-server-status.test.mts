import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { vaultServerStatus } from "./vault-server-status.mjs";

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** A repo with one commit; commit() adds another touching the given file. */
function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "vault-status-"));
  git(root, "init", "-q");
  const commit = (file: string): string => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), String(Math.random()));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", file);
    return git(root, "rev-parse", "HEAD");
  };
  const stamp = (sha: string | null) => {
    mkdirSync(path.join(root, "packages/core/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/core/dist/build-info.json"), JSON.stringify({ sha }));
  };
  const originMain = (sha: string) => git(root, "update-ref", "refs/remotes/origin/main", sha);
  return { root, commit, stamp, originMain, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a build at origin/main is up to date", () => {
  const r = makeRepo();
  try {
    const sha = r.commit("packages/core/src/a.ts");
    r.originMain(sha);
    r.stamp(sha);
    assert.match(vaultServerStatus(r.root), /up to date with origin\/main/);
  } finally {
    r.done();
  }
});

test("newer core commits on origin/main are counted and the fix is named", () => {
  const r = makeRepo();
  try {
    const built = r.commit("packages/core/src/a.ts");
    r.commit("packages/core/src/b.ts");
    const tip = r.commit("packages/core/src/c.ts");
    r.originMain(tip);
    r.stamp(built);
    const line = vaultServerStatus(r.root);
    assert.match(line, new RegExp(`built from ${built.slice(0, 7)}`));
    assert.match(line, /origin\/main has 2 newer commits touching packages\/core/);
    assert.match(line, /npm run build -w packages\/core/);
  } finally {
    r.done();
  }
});

test("one newer commit is not pluralised", () => {
  const r = makeRepo();
  try {
    const built = r.commit("packages/core/src/a.ts");
    r.originMain(r.commit("packages/core/src/b.ts"));
    r.stamp(built);
    assert.match(vaultServerStatus(r.root), /has 1 newer commit touching/);
  } finally {
    r.done();
  }
});

test("newer commits that leave packages/core alone read as up to date", () => {
  const r = makeRepo();
  try {
    const built = r.commit("packages/core/src/a.ts");
    r.commit("README.md");
    r.originMain(r.commit("apps/desktop/src/x.ts"));
    r.stamp(built);
    assert.match(vaultServerStatus(r.root), /up to date/);
  } finally {
    r.done();
  }
});

test("no stamp says the build predates it, without alarm", () => {
  const r = makeRepo();
  try {
    r.originMain(r.commit("packages/core/src/a.ts"));
    const line = vaultServerStatus(r.root);
    assert.match(line, /predates the build stamp/);
    assert.doesNotMatch(line, /newer commit/);
  } finally {
    r.done();
  }
});

test("a stamp with no sha says git was absent at build", () => {
  const r = makeRepo();
  try {
    r.originMain(r.commit("packages/core/src/a.ts"));
    r.stamp(null);
    assert.match(vaultServerStatus(r.root), /built without git/);
  } finally {
    r.done();
  }
});

test("a missing origin/main ref is named rather than guessed at", () => {
  const r = makeRepo();
  try {
    r.stamp(r.commit("packages/core/src/a.ts"));
    assert.match(vaultServerStatus(r.root), /no origin\/main ref/);
  } finally {
    r.done();
  }
});

test("a sha this checkout lacks is reported as uncomparable", () => {
  const r = makeRepo();
  try {
    r.originMain(r.commit("packages/core/src/a.ts"));
    r.stamp("0123456789abcdef0123456789abcdef01234567");
    assert.match(vaultServerStatus(r.root), /does not have/);
  } finally {
    r.done();
  }
});
