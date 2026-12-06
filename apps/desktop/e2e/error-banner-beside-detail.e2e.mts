/**
 * The error banner's ✕ Dismiss stays clickable while the detail panel is open
 * (TV-37). The panel is position: fixed over the main pane's right end, and the
 * banner used to span the pane underneath it, so its Dismiss button sat under
 * the panel: Playwright reported "detail-body intercepts pointer events". Every
 * refusal a detail-panel edit raises lands on that banner.
 *
 * The refusal used here is a relabel to a label another link to the same
 * target already has (TV-36), which needs nothing but the detail panel. The
 * links are seeded from outside the app, which picks the change up from disk.
 *
 * The click below has no `force`, so Playwright's own hit test is part of the
 * assertion: it refuses to click a button another element covers.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, openItem } from "./drive.mjs";

const SHARED = "https://example.com/shared-page";

describe("the error banner beside an open detail panel", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });

    const vault = await Vault.open(harness.vaultRoot);
    key = (await vault.createItem({ project: "ACME", summary: "Raises a refusal from the panel" })).key;
    await vault.addLink(key, { type: "url", target: SHARED, label: "Spec" });
    await vault.addLink(key, { type: "url", target: SHARED, label: "Design" });

    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
    await eventually(
      "both link rows are shown",
      () => harness.page.locator("aside.detail .link-row").count(),
      (n) => n === 2,
    );
  });

  after(async () => {
    await harness.close();
  });

  test("Dismiss sits clear of the panel and closes the banner with the panel still open", async () => {
    const page = harness.page;
    const row = page
      .locator("aside.detail .link-row")
      .filter({ has: page.locator(".link-target", { hasText: "Design" }) });
    await row.locator('button[title="Edit label"]').click();
    const input = page.locator('aside.detail input[aria-label="Link label"]');
    await input.waitFor({ state: "visible" });
    await input.fill("Spec");
    await input.press("Enter");

    const banner = page.locator(".banner.banner-warn", { hasText: "already has" });
    await banner.waitFor({ state: "visible" });
    const dismiss = banner.getByRole("button", { name: "Dismiss" });

    const panelBox = await page.locator("aside.detail").boundingBox();
    const dismissBox = await dismiss.boundingBox();
    assert.ok(panelBox && dismissBox, "both the panel and the Dismiss button are laid out");
    assert.ok(
      dismissBox.x + dismissBox.width <= panelBox.x,
      `Dismiss ends at ${dismissBox.x + dismissBox.width}, left of the panel at ${panelBox.x}`,
    );

    // The banner's message is beside the panel too, not under it.
    const textBox = await banner.locator("span").first().boundingBox();
    assert.ok(textBox && textBox.x + textBox.width <= panelBox.x, "the message ends left of the panel");

    await dismiss.click({ timeout: 5000 });
    await banner.waitFor({ state: "detached" });
    assert.equal(await page.locator("aside.detail").count(), 1, "the panel stays open");
  });
});
