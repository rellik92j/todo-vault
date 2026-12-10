/**
 * The ✎ on a link row changes that row's label in place (TV-36): the row keeps
 * its position and its date, and a label another link to the same target
 * already has is refused with core's own message. Driven in the detail panel,
 * against the built app.
 *
 * The arguments the ✎ hands core are unit-tested in core's test/link-rows.test.ts.
 * What only a real window shows is the wiring: that the renderer passes the
 * row and the typed label through preload and the IPC channel to core's
 * relabelLink, and that a refusal reaches the banner.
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

const SHARED = "https://example.com/shared-page";
const FIRST = "https://example.com/first";
const LAST = "https://example.com/last";

const linkRows = (page: Page): Locator => page.locator("aside.detail .link-row");

/** The link rows on screen, as the text of their target cell, in order. */
async function shownRows(page: Page): Promise<string[]> {
  return linkRows(page).evaluateAll((rows) =>
    rows.map((row) => row.querySelector(".link-target")?.textContent?.trim() ?? ""),
  );
}

type Stored = { label: string; addedAt: string | undefined };

/** The links on disk, in order, with "-" for no label. */
async function stored(root: string, key: string): Promise<Stored[]> {
  const item = (await Vault.open(root)).getItem(key);
  return item.links.map((l) => ({ label: l.label ?? "-", addedAt: l.addedAt }));
}

const labels = (links: Stored[]): string[] => links.map((l) => l.label);

/** Open the ✎ on the row showing `text`, type `next`, and press Enter. */
async function relabel(page: Page, text: string, next: string): Promise<void> {
  const row = linkRows(page).filter({ has: page.locator(".link-target", { hasText: text }) });
  await row.locator('button[title="Edit label"]').click();
  const input = page.locator('aside.detail input[aria-label="Link label"]');
  await input.waitFor({ state: "visible" });
  await input.fill(next);
  await input.press("Enter");
  await input.waitFor({ state: "detached" });
}

describe("the link ✎ relabels the row in place", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;
  let before0: Stored[];

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });

    const vault = await Vault.open(harness.vaultRoot);
    key = (await vault.createItem({ project: "ACME", summary: "Carries links to relabel" })).key;
    await vault.addLink(key, { type: "url", target: FIRST, label: "First" });
    await vault.addLink(key, { type: "url", target: SHARED, label: "Spec" });
    await vault.addLink(key, { type: "url", target: SHARED, label: "Design" });
    await vault.addLink(key, { type: "url", target: LAST, label: "Last" });
    before0 = await stored(harness.vaultRoot, key);
    // Every date comparison below means something only if there is a date.
    assert.ok(before0.every((l) => l.addedAt), "addLink dates every link");

    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
    await eventually("all four rows are shown", () => linkRows(harness.page).count(), (n) => n === 4);
  });

  after(async () => {
    await harness.close();
  });

  test("a new label lands on the clicked row, which keeps its place and date", async () => {
    await relabel(harness.page, "Design", "Mockups");
    await eventually(
      "the Design link is relabelled on disk",
      async () => labels(await stored(harness.vaultRoot, key)),
      (rows) => rows.includes("Mockups"),
    );
    const after1 = await stored(harness.vaultRoot, key);
    assert.deepEqual(labels(after1), ["First", "Spec", "Mockups", "Last"]);
    assert.equal(after1[2].addedAt, before0[2].addedAt, "the relabelled link keeps its date");

    await eventually(
      "the third row shows the new label",
      () => shownRows(harness.page),
      (shown) => shown[2]?.includes("Mockups") ?? false,
    );
    const shown = await shownRows(harness.page);
    assert.ok(shown[0].includes("First") && shown[3].includes("Last"), JSON.stringify(shown));
  });

  test("a label another link to the same target has shows core's error and changes nothing", async () => {
    await relabel(harness.page, "Mockups", "Spec");
    const banner = harness.page.locator(".banner.banner-warn", { hasText: "already has" });
    await banner.waitFor({ state: "visible" });
    assert.match((await banner.textContent()) ?? "", /already has a "Spec" url link/);
    assert.deepEqual(labels(await stored(harness.vaultRoot, key)), ["First", "Spec", "Mockups", "Last"]);
  });

  test("a blank label removes the label, still in place", async () => {
    await relabel(harness.page, "Mockups", "");
    await eventually(
      "the Mockups link loses its label on disk",
      async () => labels(await stored(harness.vaultRoot, key)),
      (rows) => !rows.includes("Mockups"),
    );
    const after3 = await stored(harness.vaultRoot, key);
    assert.deepEqual(labels(after3), ["First", "Spec", "-", "Last"]);
    assert.equal(after3[2].addedAt, before0[2].addedAt);
    await eventually(
      "the third row shows the target itself",
      () => shownRows(harness.page),
      (shown) => shown[2] === SHARED,
    );
  });
});
