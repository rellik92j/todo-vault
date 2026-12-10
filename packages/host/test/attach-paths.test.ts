import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { finish, fixture } from "./helpers.js";

// The first two tests are TV-43's, copied from apps/desktop/test/attach-paths.test.ts
// with the import changed. TV-50 deleted the desktop's copy when the app moved onto this package.

test("attachPaths writes nothing for blank and whitespace-only paths, and reports them", async () => {
  const f = await fixture();
  try {
    const result = await f.svc.attachPaths(f.key, ["", "   "], true, true);
    assert.equal(result.skippedNoPath, 2);
    assert.deepEqual(result.linkedInstead, []);
    assert.deepEqual(result.item.links, []);
    assert.deepEqual(result.item.attachments, []);
  } finally {
    await finish(f);
  }
});

test("attachPaths attaches the real path in a mixed drop and reports the blank one", async () => {
  const f = await fixture();
  try {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-folder-"));
    try {
      const result = await f.svc.attachPaths(f.key, ["", folder], true, true);
      assert.equal(result.skippedNoPath, 1);
      assert.equal(result.item.links.length, 1);
      assert.equal(result.item.links[0]?.type, "folder");
      assert.equal(path.resolve(result.item.links[0]?.target ?? ""), path.resolve(folder));
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  } finally {
    await finish(f);
  }
});

test("attachPaths copies a file in when asked to copy", async () => {
  const f = await fixture();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-src-"));
  try {
    const file = path.join(outside, "notes.txt");
    await fs.writeFile(file, "hello");
    const result = await f.svc.attachPaths(f.key, [file], true);
    assert.equal(result.item.attachments.length, 1);
    assert.deepEqual(result.item.links, []);
    const stored = f.svc.resolveAttachment(result.item.attachments[0]!.path);
    assert.equal(await fs.readFile(stored, "utf8"), "hello");
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
    await finish(f);
  }
});

test("a drop links a file in a synced folder in place, and says so", async () => {
  const synced = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-onedrive-"));
  const f = await fixture({}, (svc) => svc.useSyncedRoots([synced]));
  try {
    const file = path.join(synced, "plan.docx");
    await fs.writeFile(file, "x");
    const result = await f.svc.attachPaths(f.key, [file], true, true);
    assert.deepEqual(result.linkedInstead, [path.resolve(file)]);
    assert.deepEqual(result.item.attachments, []);
    assert.equal(result.item.links.length, 1);
    assert.equal(result.item.links[0]?.type, "file");
  } finally {
    await fs.rm(synced, { recursive: true, force: true });
    await finish(f);
  }
});

test("without downgradeSynced, core's refusal to copy a synced file reaches the caller", async () => {
  const synced = await fs.mkdtemp(path.join(os.tmpdir(), "attach-paths-onedrive-"));
  const f = await fixture({}, (svc) => svc.useSyncedRoots([synced]));
  try {
    const file = path.join(synced, "plan.docx");
    await fs.writeFile(file, "x");
    await assert.rejects(f.svc.attachPaths(f.key, [file], true), /inside a synced folder/);
  } finally {
    await fs.rm(synced, { recursive: true, force: true });
    await finish(f);
  }
});
