/**
 * A vault with more items than one `listItems` page (500) reaches the window
 * whole: a closed item that sorts past the 500th row is listed and opens
 * (TV-102). `snapshot.test.ts` in packages/host proves the snapshot itself.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { itemRow, openItem } from "./drive.mjs";

describe("a vault past 500 items is shown whole", { concurrency: 1 }, () => {
  let harness: Harness;
  let lastKey: string;

  before(async () => {
    harness = await launchHarness();
    const vault = await Vault.open(harness.vaultRoot);
    const seed = await vault.createItem({ project: "ACME", summary: "Bulk item", priority: "lowest" });
    const text = await fs.readFile(vault.itemPath(seed.key), "utf8");
    const base = Number(seed.key.split("-")[1]);
    // Copied files, not createItem: 600 locked writes would also be 600 watcher events.
    for (let n = base + 1; n <= base + 600; n += 1) {
      await fs.writeFile(
        path.join(path.dirname(vault.itemPath(seed.key)), `ACME-${n}.md`),
        text
          .replace(/^key: .*$/m, `key: ACME-${n}`)
          .replace(/^id: .*$/m, `id: ${randomUUID()}`)
          .replace(/^summary: .*$/m, `summary: Bulk item ${n}`)
          .replace(/^status: .*$/m, "status: done"),
      );
    }
    lastKey = `ACME-${base + 600}`;

    // The check only means something if this item is past the first page.
    await vault.load();
    const page = vault.listItems({ limit: 500 });
    assert.ok(page.total > 600);
    assert.ok(!page.items.some((i) => i.key === lastKey), `${lastKey} should sort past the 500th item`);
  });

  after(async () => {
    await harness.close();
  });

  test("a closed item past the 500th is listed and opens", async () => {
    // On by default, and it hides every closed item.
    await harness.page.getByRole("checkbox", { name: "Hide closed" }).click();
    await itemRow(harness.page, lastKey).waitFor({ state: "visible", timeout: 30_000 });
    await openItem(harness.page, lastKey);
  });
});
