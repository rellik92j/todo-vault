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
 * The list on screen is kept during a re-read, so the last scenario checks that
 * it is not kept for another vault's item with the same key. A switch closes the
 * panel (TV-128), so that item is opened there again.
 *
 * One app, but each scenario gets a project of its own and a reloaded window,
 * so one that fails does not fail the rest. The vault switch goes last, since
 * the app is on the other vault from then on.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { commentEditorSurface, eventually, readComments, stays } from "./drive.mjs";

const execFileAsync = promisify(execFile);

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

async function showHistory(page: Page): Promise<void> {
  await panel(page).getByRole("button", { name: "show", exact: true }).click();
  await panel(page).locator(".history-entry").first().waitFor();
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
  /** This scenario's project, and its three unranked `todo` items in key order. */
  let project: string;
  let keys: string[] = [];
  let made = 0;

  before(async () => {
    harness = await launchHarness();
    const { app, vaultRoot } = harness;
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);
    });

    elsewhere = await Vault.open(vaultRoot, { git: true });
  });

  beforeEach(async () => {
    const { page } = harness;
    made += 1;
    project = `RANK${made}`;
    // Committed as they are made, so each item's first commit is in the past
    // and the one that ranks it shows a rank line rather than a new file.
    await elsewhere.createProject({ key: project, name: `Ranking ${made}` });
    keys = [];
    for (const name of ["first", "second", "third"]) {
      const item = await elsewhere.createItem({ project, summary: `The ${name} card` });
      keys.push(item.key);
    }

    await page.reload();
    await page.getByRole("tab", { name: "Board" }).click();
    await page.locator(`[title^="Ranking ${made} — "]`).click();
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
    await showHistory(page);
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
  });

  test("a rank given while a comment is being typed leaves the text, the focus and the box in place", async () => {
    const { page } = harness;
    const [first, second, third] = keys;

    await openCard(page, second);
    await showHistory(page);
    const surface = commentEditorSurface(page);
    await surface.click();
    await surface.pressSequentially("Half a ");
    // Scrolled as far as it goes, which is where a shorter panel would move it.
    await panel(page).locator(".detail-body").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const place = await surface.boundingBox();

    await elsewhere.moveItem(first, { after: third });
    await eventually(
      "the board shows the move",
      () => cardOrder(page),
      (order) => order.indexOf(first) === order.indexOf(third) + 1,
    );
    // Watched across the re-read. Blanking the list for it moved the box 81px.
    await stays("the comment box's place", () => surface.boundingBox(), place);
    await page.keyboard.type("thought");
    assert.equal((await surface.innerText()).trim(), "Half a thought");
  });

  test("a rank given while the description is open leaves the draft and the focus", async () => {
    const { page, vaultRoot } = harness;
    const [first, second, third] = keys;

    await openCard(page, second);
    const section = panel(page).locator(".detail-section", {
      has: page.locator("h3", { hasText: "Description" }),
    });
    await section.locator("button.inline-empty").click();
    const surface = section.locator(".rich-surface[contenteditable]");
    await surface.click();
    await page.keyboard.type("Half a ");

    await elsewhere.moveItem(first, { after: third });
    await eventually(
      "the board shows the move",
      () => cardOrder(page),
      (order) => order.indexOf(first) === order.indexOf(third) + 1,
    );
    assert.notEqual((await Vault.open(vaultRoot)).getItem(second).rank, undefined, "this one was ranked too");

    await page.keyboard.type("description");
    assert.equal((await surface.innerText()).trim(), "Half a description");
  });

  test("switching to a vault with the same key does not show the first vault's history", async () => {
    const { page, app, stem } = harness;
    const [first] = keys;
    const otherRoot = path.join(stem, "other-vault");
    await Vault.init(otherRoot);
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: otherRoot });
    await git("init", "-q");
    await git("config", "user.email", "e2e@example.invalid");
    await git("config", "user.name", "e2e");
    const other = await Vault.open(otherRoot, { git: true });
    await other.createProject({ key: project, name: "Elsewhere" });
    const twin = await other.createItem({ project, summary: "Same key, other vault" });
    assert.equal(twin.key, first, "the case under test: one key, two items");

    await openCard(page, first);
    await showHistory(page);

    await app.evaluate(({ dialog, ipcMain }, root) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [root] })) as typeof dialog.showOpenDialog;
      // Hold the next history reads back, so what the panel shows meanwhile
      // can be looked at. Electron has no public way to wrap a handler.
      type Handler = (...args: unknown[]) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const read = handlers.get("vault:get-history")!;
      const held = new Promise<void>((resolve) => {
        (globalThis as { releaseHistory?: () => void }).releaseHistory = resolve;
      });
      handlers.set("vault:get-history", async (...args) => {
        await held;
        return read(...args);
      });
    }, otherRoot);
    await page.getByRole("button", { name: "Switch", exact: true }).click();

    await card(page, first).filter({ hasText: "Same key, other vault" }).waitFor();
    assert.equal(await panel(page).count(), 0, "the open item closes with its vault");
    await openCard(page, first);
    assert.equal(await panel(page).locator(".detail-summary").innerText(), "Same key, other vault");
    await panel(page).getByRole("button", { name: "show", exact: true }).click();
    await panel(page).getByText("Reading the git log…").waitFor({ timeout: 5_000 });
    assert.equal(await panel(page).locator(".history-entry").count(), 0);

    await app.evaluate(() => (globalThis as { releaseHistory?: () => void }).releaseHistory?.());
    await panel(page).locator(".history-title", { hasText: "Same key, other vault" }).waitFor();
  });
});
