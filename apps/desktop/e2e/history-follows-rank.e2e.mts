/**
 * An open item's history shows the rank it was given because another item was
 * moved (TV-124). Such an item keeps its `updated` (TV-116), so nothing but
 * its `rank` tells the panel that there is a new commit to read.
 *
 * The panel re-reads its history while someone may be typing in it, so the
 * same moves are also checked against a half-written comment and an open
 * description. Those are moved by a second `Vault` on the same folder, as an
 * agent would do through the MCP server, so that the field keeps the focus.
 *
 * Ordered subtests (`{ concurrency: 1 }`), one app. Each one moves a card past
 * items that have no rank yet, so it needs the ones before it to have run.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { commentEditorSurface, eventually, readComments, stays } from "./drive.mjs";

const panel = (page: Page) => page.locator("aside.detail");
const card = (page: Page, key: string) => page.locator(`.board [data-item-key="${key}"]`);
const rankLine = (page: Page) =>
  panel(page).locator(".history-field", { has: page.locator('.history-field-name:text-is("rank")') });

const cardOrder = (page: Page): Promise<string[]> =>
  page
    .locator(".board [data-item-key]")
    .evaluateAll((cards) => cards.map((el) => el.getAttribute("data-item-key") ?? ""));

async function openCard(page: Page, key: string): Promise<void> {
  await card(page, key).click();
  await eventually(
    "the panel shows the card",
    () => panel(page).locator(".detail-head .cell-key").innerText(),
    (text) => text === key,
  );
}

async function dragOnto(page: Page, from: string, to: string): Promise<void> {
  const start = await card(page, from).boundingBox();
  const end = await card(page, to).boundingBox();
  assert.ok(start && end, "expected both cards to be on screen");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  // In steps: dnd-kit starts a drag only once it has seen movement past 5px.
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 15 });
  await page.mouse.up();
}

describe("an open item's history follows its rank", { concurrency: 1 }, () => {
  let harness: Harness;
  /** Another process's view of the vault. It commits, as the app does. */
  let elsewhere: Vault;
  /** Eight unranked `todo` items of one project, in key order. */
  const keys: string[] = [];

  before(async () => {
    harness = await launchHarness();
    const { page, app, vaultRoot } = harness;
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);
    });

    // Committed as they are made, so each item's first commit is in the past
    // and the one that ranks it shows a rank line rather than a new file.
    elsewhere = await Vault.open(vaultRoot, { git: true });
    await elsewhere.createProject({ key: "RANK", name: "Ranking" });
    for (let n = 1; n <= 8; n += 1) {
      const item = await elsewhere.createItem({ project: "RANK", summary: `Card number ${n}` });
      keys.push(item.key);
    }

    await page.getByRole("tab", { name: "Board" }).click();
    await page.locator('[title^="Ranking — "]').click();
    await eventually("the board shows the new cards", () => cardOrder(page), (order) => order.join() === keys.join());
  });

  after(async () => {
    await harness.close();
  });

  test("dragging another card past it adds the rank line, and an unsent comment stays", async () => {
    const { page, vaultRoot } = harness;
    const [first, second, third] = keys;
    const updated = (await Vault.open(vaultRoot)).getItem(second).updated;

    await openCard(page, second);
    await panel(page).getByRole("button", { name: "show", exact: true }).click();
    await panel(page).locator(".history-entry").first().waitFor();
    assert.equal(await rankLine(page).count(), 0, "no rank yet");
    await commentEditorSurface(page).click();
    await commentEditorSurface(page).pressSequentially("Half a thought");

    await dragOnto(page, first, third);
    await eventually(
      "the board shows the drag",
      () => cardOrder(page),
      (order) => order.indexOf(first) === order.indexOf(third) + 1,
    );

    await rankLine(page).waitFor({ state: "visible" });
    assert.match(await rankLine(page).innerText(), /—\s*→\s*\d+/);
    assert.match(await panel(page).locator(".history-subject").first().innerText(), new RegExp(`Reorder ${first}`));

    const ranked = (await Vault.open(vaultRoot)).getItem(second);
    assert.notEqual(ranked.rank, undefined);
    assert.equal(ranked.updated, updated, "the case under test: ranked, with the same `updated`");

    assert.equal((await commentEditorSurface(page).innerText()).trim(), "Half a thought");
    assert.equal((await readComments(vaultRoot, second)).length, 0, "nothing posted");
    await panel(page).getByRole("button", { name: "Close" }).click();
  });

  test("a rank given while a comment is being typed leaves the text, the focus and the box in place", async () => {
    const { page } = harness;
    const [, second, , fourth, fifth] = keys;

    await openCard(page, fourth);
    await panel(page).getByRole("button", { name: "show", exact: true }).click();
    await panel(page).locator(".history-entry").first().waitFor();
    const surface = commentEditorSurface(page);
    await surface.click();
    await surface.pressSequentially("Half a ");
    // Scrolled as far as it goes, which is where a shorter panel would move it.
    await panel(page).locator(".detail-body").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const place = await surface.boundingBox();

    await elsewhere.moveItem(second, { after: fifth });
    await eventually(
      "the board shows the move",
      () => cardOrder(page),
      (order) => order.indexOf(second) === order.indexOf(fifth) + 1,
    );
    // Watched across the re-read. Blanking the list for it moved the box 81px.
    await stays("the comment box's place", () => surface.boundingBox(), place);
    await page.keyboard.type("thought");
    assert.equal((await surface.innerText()).trim(), "Half a thought");
    await panel(page).getByRole("button", { name: "Close" }).click();
  });

  test("a rank given while the description is open leaves the draft and the focus", async () => {
    const { page, vaultRoot } = harness;
    const [, , third, , , sixth, seventh] = keys;

    await openCard(page, sixth);
    const section = panel(page).locator(".detail-section", {
      has: page.locator("h3", { hasText: "Description" }),
    });
    await section.locator("button.inline-empty").click();
    const surface = section.locator(".rich-surface[contenteditable]");
    await surface.click();
    await page.keyboard.type("Half a ");

    await elsewhere.moveItem(third, { after: seventh });
    await eventually(
      "the board shows the move",
      () => cardOrder(page),
      (order) => order.indexOf(third) === order.indexOf(seventh) + 1,
    );
    assert.notEqual((await Vault.open(vaultRoot)).getItem(sixth).rank, undefined, "this one was ranked too");

    await page.keyboard.type("description");
    assert.equal((await surface.innerText()).trim(), "Half a description");
  });
});
