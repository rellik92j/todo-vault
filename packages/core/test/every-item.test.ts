import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PRIORITIES, STATUSES } from "../src/constants.js";
import { listEveryItem } from "../src/every-item.js";
import type { Item, ItemFilter } from "../src/schema.js";
import { Vault } from "../src/vault.js";

/**
 * 1,203 items across two projects, so a full listing is three listItems pages.
 * Copies of one item's file, since that many createItem calls would each take
 * the write lock. Priority, status, due date and rank all vary, and many items
 * tie on each, so neither order is key order.
 */
async function bigVault(t: test.TestContext): Promise<Vault> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-every-item-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const vault = await Vault.init(root);
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Operations" });
  const first = await vault.createItem({ project: "ACME", summary: "Item 1" });
  const seed = await fs.readFile(vault.itemPath(first.key), "utf8");
  for (let n = 2; n <= 1203; n += 1) {
    const project = n % 7 === 0 ? "OPS" : "ACME";
    const extra = [
      ...(n % 3 === 0 ? [`dueDate: "2026-12-${String((n % 28) + 1).padStart(2, "0")}"`] : []),
      ...(n % 4 === 0 ? [`rank: ${((n * 7) % 50) + 1}`] : []),
    ];
    const text = seed
      .replace(/^key: .*$/m, `key: ${project}-${n}`)
      .replace(/^id: .*$/m, `id: ${randomUUID()}`)
      .replace(/^project: .*$/m, `project: ${project}`)
      .replace(/^summary: .*$/m, `summary: Item ${n}`)
      .replace(/^priority: .*$/m, `priority: ${PRIORITIES[n % PRIORITIES.length]}`)
      .replace(/^status: .*$/m, [`status: ${STATUSES[n % STATUSES.length]}`, ...extra].join("\n"));
    await fs.writeFile(path.join(root, "items", `${project}-${n}.md`), text);
  }
  assert.deepEqual((await vault.load()).errors, []);
  return vault;
}

/** How listEveryItem read the vault before TV-104: listItems, page after page. */
function pageByPage(vault: Vault, filter: Partial<ItemFilter>): Item[] {
  const all: Item[] = [];
  for (let offset = 0; ; offset += 500) {
    const { items, total } = vault.listItems({ ...filter, limit: 500, offset });
    all.push(...items);
    if (all.length >= total) return all;
  }
}

test("listEveryItem gives what listItems gives page by page, and goes through the vault once (TV-104)", async (t) => {
  const vault = await bigVault(t);
  const keys = (items: Item[]) => items.map((i) => i.key);

  assert.equal(listEveryItem(vault).length, 1203);
  for (const filter of [
    {},
    { sort: "rank" },
    { project: "ACME" },
    { project: "ACME", sort: "rank" },
    { open: true },
    { ready: true },
    { text: "item 11" },
    { text: "matches nothing" },
  ] satisfies Array<Partial<ItemFilter>>) {
    assert.deepEqual(keys(listEveryItem(vault, filter)), keys(pageByPage(vault, filter)), JSON.stringify(filter));
  }

  // The cost that was the point: one pass over the items, however many pages
  // they would fill.
  const items = (vault as unknown as { items: Map<string, Item> }).items;
  const values = t.mock.method(items, "values");
  listEveryItem(vault);
  assert.equal(values.mock.callCount(), 1);

  // A caller may sort or cut the list it gets without changing the next one.
  const mine = listEveryItem(vault);
  mine.length = 0;
  assert.equal(listEveryItem(vault).length, 1203);

  // listItems keeps its page limit.
  assert.equal(vault.listItems({ limit: 500 }).items.length, 500);
  assert.throws(() => vault.listItems({ limit: 501 }));
});
