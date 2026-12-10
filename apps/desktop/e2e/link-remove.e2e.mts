/**
 * The ✕ on a link row removes that row and no other, when several rows share
 * one target. Driven in the detail panel, against the built app.
 *
 * The arguments the ✕ hands core are unit-tested in core's test/link-rows.test.ts.
 * What only a real window shows is the wiring: that the renderer passes the
 * clicked row through preload and the IPC channel to the main process intact.
 * Before, it passed the target alone, and every row on that target went.
 *
 * The links are seeded from outside the app, which picks the change up from
 * disk, because adding them is not what is under test here.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, openItem } from "./drive.mjs";

const URL = "https://example.com/shared-page";

const linkRows = (page: Page): Locator => page.locator("aside.detail .link-row");

/** The link rows on screen, as their visible text minus the ✕, in order. */
async function shownRows(page: Page): Promise<string[]> {
  return linkRows(page).evaluateAll((rows) =>
    rows.map((row) => row.querySelector(".link-target")?.textContent?.trim() ?? ""),
  );
}

/** The links on disk, as "type:label" with "-" for no label. */
async function storedRows(root: string, key: string): Promise<string[]> {
  const item = (await Vault.open(root)).getItem(key);
  return item.links.map((l) => `${l.type}:${l.label ?? "-"}`);
}

async function removeRow(page: Page, text: string): Promise<void> {
  await linkRows(page)
    .filter({ has: page.locator(".link-target", { hasText: text }) })
    .locator('button[title="Remove link"]')
    .click();
}

describe("the link ✕ removes only the row that was clicked", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });

    const vault = await Vault.open(harness.vaultRoot);
    key = (await vault.createItem({ project: "ACME", summary: "Carries three links to one page" })).key;
    await vault.addLink(key, { type: "url", target: URL, label: "Spec" });
    await vault.addLink(key, { type: "url", target: URL, label: "Design" });
    await vault.addLink(key, { type: "url", target: URL });

    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
    await eventually("all three rows are shown", () => linkRows(harness.page).count(), (n) => n === 3);
  });

  after(async () => {
    await harness.close();
  });

  test("✕ on one of two labelled rows leaves the other and the unlabelled one", async () => {
    await removeRow(harness.page, "Design");
    await eventually(
      "the Design link is gone from disk",
      () => storedRows(harness.vaultRoot, key),
      (rows) => !rows.includes("url:Design"),
    );
    assert.deepEqual(await storedRows(harness.vaultRoot, key), ["url:Spec", "url:-"]);
    await eventually("two rows are shown", () => linkRows(harness.page).count(), (n) => n === 2);
    const shown = await shownRows(harness.page);
    assert.ok(shown.some((t) => t.includes("Spec")), `expected the Spec row, saw ${JSON.stringify(shown)}`);
  });

  test("✕ on the unlabelled row leaves the labelled one", async () => {
    // The unlabelled row shows the target itself; the Spec row shows its label.
    const bare = linkRows(harness.page).filter({ hasNotText: "Spec" });
    await bare.locator('button[title="Remove link"]').click();
    await eventually(
      "the unlabelled link is gone from disk",
      () => storedRows(harness.vaultRoot, key),
      (rows) => rows.length < 2,
    );
    assert.deepEqual(await storedRows(harness.vaultRoot, key), ["url:Spec"]);
    await eventually("one row is shown", () => linkRows(harness.page).count(), (n) => n === 1);
  });
});
