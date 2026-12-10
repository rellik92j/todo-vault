/**
 * What moving core from zod 3 to zod 4 (TV-70) must not change on disk.
 *
 * zod 4 tightened two checks that item files depend on: `uuid()` now insists
 * on RFC 9562 version and variant bits, and `datetime({ offset: true })` now
 * refuses offsets zod 3 accepted (`+0530`, `+24:00`) and minutes without
 * seconds before an offset. An item a zod 3 build wrote, or a person typed,
 * must still load in a zod 4 build, or it vanishes from every view and every
 * write to it is refused. So the schema keeps zod 3's acceptance, and these
 * tests pin it: the datetime vectors below are the answers zod 3.25.76 gave.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { FRONTMATTER_ORDER } from "../src/constants.js";
import { parseFrontmatter, serializeFrontmatter } from "../src/markdown.js";
import { CommentSchema, ItemFrontmatterSchema } from "../src/schema.js";
import { Vault } from "../src/vault.js";

async function tmpVault(): Promise<Vault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-zod4-"));
  const vault = await Vault.init(dir);
  await vault.createProject({ key: "ACME", name: "Acme rollout" });
  return vault;
}

/** Valid under v1-style hex but not RFC 9562: version nibble 1, variant nibble 1. */
const NON_RFC_ID = "12345678-1234-1234-1234-123456789abc";

/** Accepted by zod 3's datetime({ offset: true }). */
const ACCEPTED = [
  "2026-12-10T13:09:28.718Z",
  "2026-12-10T13:09:28Z",
  "2026-12-10T13:09Z",
  "2026-12-10T13:09:28.123456789Z",
  "2026-12-10T13:09:28+05:30",
  "2026-12-10T13:09:28-0530",
  "2026-12-10T13:09+00:00",
  "2026-12-10T13:09:28.1-00:00",
  "2026-12-10T13:09:28+24:00",
  "2026-12-10T13:09:28+05:60",
  "2024-02-29T00:00:00Z",
];

/** Refused by zod 3's datetime({ offset: true }). */
const REFUSED = [
  "2026-12-10T13:09:28",
  "2026-12-10 13:09:28Z",
  "2026-12-10t13:09:28Z",
  "2026-12-10T13:09:28z",
  "2026-12-10T13:09:28+05",
  "2026-12-10T24:00:00Z",
  "2026-12-10T13:09:60Z",
  "2023-02-29T00:00:00Z",
  "2026-12-10T13:09:28.Z",
  "2026-12-10",
];

test("a comment's at accepts exactly the datetimes zod 3 accepted", () => {
  const comment = (at: string) => CommentSchema.safeParse({ author: "me", at, body: "hi" }).success;
  assert.deepEqual(ACCEPTED.filter((at) => !comment(at)), [], "zod 3 accepted these");
  assert.deepEqual(REFUSED.filter(comment), [], "zod 3 refused these");
});

test("an item with a non-RFC id and every offset form loads, and round-trips byte for byte", async () => {
  const vault = await tmpVault();
  const item = await vault.createItem({ project: "ACME", summary: "Written by a zod 3 build" });
  await vault.addComment(item.key, "first", "me");
  await vault.addComment(item.key, "second", "me");
  const file = vault.itemPath(item.key);

  // Rewrite the file as an older build or a person might have left it.
  let raw = await fs.readFile(file, "utf8");
  raw = raw.replace(/^id: .*$/m, `id: ${NON_RFC_ID}`);
  raw = raw.replace(/^created: .*$/m, "created: 2026-12-10T13:09+0530");
  raw = raw.replace(/^updated: .*$/m, "updated: 2026-12-10T13:09:28.5-00:00");
  let n = 0;
  const ats = ["2026-12-10T13:09:28+24:00", "2026-12-10T13:09:28.123456789Z"];
  raw = raw.replace(/^ {4}at: .*$/gm, () => `    at: ${ats[n++]}`);
  assert.equal(n, 2, "both comments' at lines were rewritten");
  await fs.writeFile(file, raw, "utf8");

  const { errors } = await vault.load();
  assert.deepEqual(errors, []);
  const loaded = vault.getItem(item.key);
  assert.equal(loaded.id, NON_RFC_ID);
  assert.equal(loaded.created, "2026-12-10T13:09+0530");
  assert.equal(loaded.updated, "2026-12-10T13:09:28.5-00:00");
  assert.deepEqual(
    loaded.comments.map((c) => c.at),
    ats,
  );

  // Parse and serialize, as every write does to the stored item: nothing moves.
  const { data, body } = parseFrontmatter(raw);
  const parsed = ItemFrontmatterSchema.parse(data);
  assert.equal(serializeFrontmatter(parsed, body, FRONTMATTER_ORDER), raw);

  // A real write keeps the id, created and the comment dates as they were.
  await vault.updateItem(item.key, { summary: "Saved by a zod 4 build" });
  const after = parseFrontmatter(await fs.readFile(file, "utf8")).data as Record<string, unknown>;
  assert.equal(after.id, NON_RFC_ID);
  assert.equal(after.created, "2026-12-10T13:09+0530");
  assert.deepEqual(
    (after.comments as Array<{ at: string }>).map((c) => c.at),
    ats,
  );
});

test("absent list and sync fields still default, and an empty sync block gets its state", () => {
  const base = {
    id: NON_RFC_ID,
    key: "ACME-1",
    project: "ACME",
    type: "task",
    summary: "x",
    status: "todo",
    priority: "medium",
    created: "2026-12-10T13:09:28Z",
    updated: "2026-12-10T13:09:28Z",
  };
  const bare = ItemFrontmatterSchema.parse(base);
  assert.deepEqual(bare.labels, []);
  assert.deepEqual(bare.dependsOn, []);
  assert.deepEqual(bare.links, []);
  assert.deepEqual(bare.comments, []);
  assert.deepEqual(bare.sync, { state: "never" });

  const emptySync = ItemFrontmatterSchema.parse({ ...base, sync: {} });
  assert.deepEqual(emptySync.sync, { state: "never" });

  // dependsOn's preprocess still turns a single key into a list.
  assert.deepEqual(ItemFrontmatterSchema.parse({ ...base, dependsOn: "ACME-2" }).dependsOn, ["ACME-2"]);
});

test("a bad nested link from a caller is named by its path", async () => {
  const vault = await tmpVault();
  await assert.rejects(
    vault.createItem({
      project: "ACME",
      summary: "x",
      links: [{ type: "url", target: "https://example.com", pinned: true } as never],
    }),
    (err: Error & { issues?: Array<{ path: unknown[]; code: string; keys?: string[] }> }) => {
      assert.deepEqual(
        err.issues?.map((i) => ({ path: i.path, code: i.code, keys: i.keys })),
        [{ path: ["links", 0], code: "unrecognized_keys", keys: ["pinned"] }],
      );
      return true;
    },
  );
});
