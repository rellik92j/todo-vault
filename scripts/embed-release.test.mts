/**
 * The checks embed-release.mts makes before attaching an embed folder to a
 * tag's release, and the gh commands it runs (TV-52). These use a small fake
 * folder rather than a real build: build-embed.test.mts and CI's embed job
 * already cover real ones.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  dryRunHeadline,
  parseArgs,
  readEmbedFolder,
  releaseCommands,
  tagCommitFromLsRemote,
  tagProblems,
  type FolderManifest,
} from "./embed-release.mjs";
import { registeredToolNames } from "./smoke-embed.mjs";

const SHA = "a".repeat(40);
let dir: string;

function entry(name: string, contents: string) {
  const bytes = Buffer.from(contents);
  return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Writes a folder of the given files and a manifest describing them. */
function writeFolder(files: Record<string, string>, overrides: Partial<FolderManifest> = {}): FolderManifest {
  for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(dir, name), contents);
  const manifest: FolderManifest = {
    manifestVersion: 1,
    version: "0.9.0",
    sha: SHA,
    dirty: false,
    node: "node24",
    files: Object.entries(files)
      .map(([name, contents]) => entry(name, contents))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    ...overrides,
  };
  writeFileSync(path.join(dir, "embed-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tv-embed-release-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the assets are every file the manifest lists, then the manifest, so a new file needs no change here", () => {
  writeFolder({ "mcp-server.cjs": "server", "host.cjs": "host", "host.d.ts": "types" });
  assert.deepEqual(readEmbedFolder(dir).assets, ["host.cjs", "host.d.ts", "mcp-server.cjs", "embed-manifest.json"]);
});

test("a folder that does not match its manifest is refused, naming every mismatch", () => {
  writeFolder({ "host.cjs": "host", "rules.cjs": "rules", "gone.cjs": "x" });
  writeFileSync(path.join(dir, "host.cjs"), "host, edited after the build");
  writeFileSync(path.join(dir, "stray.txt"), "not in the manifest");
  rmSync(path.join(dir, "gone.cjs"));

  assert.throws(
    () => readEmbedFolder(dir),
    (err: Error) =>
      /host\.cjs is \d+ bytes; the manifest says 4/.test(err.message) &&
      /host\.cjs has sha256/.test(err.message) &&
      /gone\.cjs is listed in the manifest but missing/.test(err.message) &&
      /stray\.txt is in the folder but not in the manifest/.test(err.message),
  );
});

test("a manifest naming a path rather than a file, or a newer manifestVersion, is refused", () => {
  writeFolder({ "host.cjs": "host" }, { files: [entry("../outside.cjs", "x"), entry("host.cjs", "host")] });
  assert.throws(() => readEmbedFolder(dir), /"\.\.\/outside\.cjs", which is not a plain file name/);

  writeFolder({ "host.cjs": "host" }, { manifestVersion: 2 });
  assert.throws(() => readEmbedFolder(dir), /manifestVersion 2 is not one this script knows/);
});

test("a missing manifest says to build first", () => {
  assert.throws(() => readEmbedFolder(dir), /run `npm run build:embed` first/);
});

test("the tag must be v<version>, of the built commit, from a clean tree", () => {
  const manifest = writeFolder({ "host.cjs": "host" });
  assert.deepEqual(tagProblems("v0.9.0", manifest, SHA), []);
  assert.deepEqual(tagProblems("v0.9.0", manifest), []);

  const problems = tagProblems("v0.9.1", { ...manifest, dirty: true }, "b".repeat(40));
  assert.equal(problems.length, 3);
  assert.match(problems[0]!, /tag v0\.9\.1 does not match the manifest's version 0\.9\.0/);
  assert.match(problems[1]!, /built from a{40}, not b{40}/);
  assert.match(problems[2]!, /uncommitted changes/);

  assert.match(tagProblems("v0.9.0", { ...manifest, sha: null }, SHA)[0]!, /built from an unknown commit/);
});

test("a tag with no release gets one created with --verify-tag before the upload, and never a new tag", () => {
  writeFolder({ "host.cjs": "host", "rules.cjs": "rules" });
  const folder = readEmbedFolder(dir);

  const fresh = releaseCommands(folder, "v0.9.0", false);
  assert.equal(fresh.length, 2);
  assert.deepEqual(fresh[0]!.slice(0, 4), ["release", "create", "v0.9.0", "--verify-tag"]);
  assert.deepEqual(fresh[1], [
    "release", "upload", "v0.9.0",
    path.join(dir, "host.cjs"), path.join(dir, "rules.cjs"), path.join(dir, "embed-manifest.json"),
    "--clobber",
  ]);

  const existing = releaseCommands(folder, "v0.9.0", true);
  assert.deepEqual(existing, [fresh[1]]);

  for (const c of [...fresh, ...existing]) {
    assert.equal(c[0], "release", "only ever a release command");
    assert.ok(["create", "upload"].includes(c[1]!), c.join(" "));
  }
});

test("arguments parse, and an unknown or valueless one is refused", () => {
  const args = parseArgs(["--dir", dir, "--tag", "v1.0.0", "--expect-sha", SHA, "--dry-run"]);
  assert.deepEqual(args, { dir: path.resolve(dir), tag: "v1.0.0", expectSha: SHA, dryRun: true });
  assert.equal(parseArgs([]).dryRun, false);
  assert.throws(() => parseArgs(["--tag"]), /--tag needs a value/);
  assert.throws(() => parseArgs(["--upload"]), /unknown argument --upload/);
});

test("the tag's commit is read from ls-remote, peeled for an annotated tag", () => {
  const annotated = `${"1".repeat(40)}\trefs/tags/v0.9.0\n${"2".repeat(40)}\trefs/tags/v0.9.0^{}\n`;
  assert.equal(tagCommitFromLsRemote(annotated, "v0.9.0"), "2".repeat(40));
  assert.equal(tagCommitFromLsRemote(`${"3".repeat(40)}\trefs/tags/v1.0.0\r\n`, "v1.0.0"), "3".repeat(40));
  assert.equal(tagCommitFromLsRemote("", "v1.0.0"), null);
  assert.equal(tagCommitFromLsRemote(annotated, "v0.9"), null);
});

test("the dry run says a version bump is needed when the tag exists at another commit", () => {
  const other = "c".repeat(40);
  const text = dryRunHeadline("v0.9.0", SHA, other, false).join("\n");
  assert.match(text, new RegExp(`Tag v0\\.9\\.0 already exists at ${other}, not at this build's commit \\(${SHA}\\)`));
  assert.match(text, /needs a version bump/);
  assert.doesNotMatch(text, /A push of v0\.9\.0/);
});

test("the dry run says a push would run the commands when the tag is new, or already here", () => {
  assert.deepEqual(dryRunHeadline("v0.10.0", SHA, null, false), [
    "Dry run. The release for v0.10.0 does not exist yet.",
    "Tag v0.10.0 does not exist yet. A push of v0.10.0 at this commit would run:",
  ]);
  assert.match(dryRunHeadline("v0.10.0", SHA, SHA, true).join("\n"), /release for v0\.10\.0 exists\.\nTag v0\.10\.0 is at this commit/);
  assert.match(dryRunHeadline("v0.10.0", SHA, undefined, null).join("\n"), /could not be checked.*\nWhether tag v0\.10\.0 exists could not be checked/);
});

test("the smoke test's tool scrape finds registerTool names in either layout", () => {
  const source = 'server.registerTool("vault_b", {});\nserver.registerTool(\n  "vault_a",\n  {});';
  assert.deepEqual(registeredToolNames(source), ["vault_a", "vault_b"]);
});
