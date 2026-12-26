/**
 * A history read that fails says so, in the item panel and in the History view
 * (TV-143). The panel used to stay on "Reading the git log…" for good, and the
 * view used to swap the pages it had for the reason.
 *
 * The app's `vault:get-history` handler is wrapped so that it can be told to
 * fail or to wait. The failure has the shape and the wording of core's own
 * (TV-114), which the last cases get from a repository that is really damaged.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually } from "./drive.mjs";

const REASON = "This vault's history could not be read: fatal: your current branch appears to be broken";
const READING = "Reading the git log…";
/** One page of the History view. */
const PAGE = 25;

/** What the wrapped handler does with the next read. */
interface Control {
  fail: string | null;
  /** Reads wait for this before they answer, with what `fail` was when they were asked. */
  held: Promise<void> | null;
  release?: () => void;
  asked: number;
  /** Reads that have their answer, whichever it was. */
  answered: number;
}
type WithControl = typeof globalThis & { historyReads: Control };

const panel = (page: Page) => page.locator("aside.detail");
const content = (page: Page) => page.locator(".content");
const card = (page: Page, key: string) => page.locator(`.board [data-item-key="${key}"]`);

describe("a history read that fails says so", { concurrency: 1 }, () => {
  let harness: Harness;
  /** Another process's view of the vault. It commits, as the app does. */
  let elsewhere: Vault;
  let first: string;
  let second: string;

  const failWith = (message: string | null) =>
    harness.app.evaluate((_electron, value) => {
      (globalThis as WithControl).historyReads.fail = value;
    }, message);
  const hold = () =>
    harness.app.evaluate(() => {
      const control = (globalThis as WithControl).historyReads;
      control.held = new Promise<void>((resolve) => (control.release = resolve));
    });
  const release = () =>
    harness.app.evaluate(() => {
      const control = (globalThis as WithControl).historyReads;
      control.release?.();
      control.held = null;
    });
  const asked = () => harness.app.evaluate(() => (globalThis as WithControl).historyReads.asked);
  const answered = () => harness.app.evaluate(() => (globalThis as WithControl).historyReads.answered);

  const openCard = async (key: string) => {
    await card(harness.page, key).click();
    await panel(harness.page).locator(`.detail-head .cell-key:text-is("${key}")`).waitFor();
  };
  const show = () => panel(harness.page).getByRole("button", { name: "show", exact: true }).click();

  before(async () => {
    harness = await launchHarness();
    const { app, vaultRoot } = harness;
    await app.evaluate(({ BrowserWindow, ipcMain }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);

      // Electron has no public way to wrap a handler.
      type Handler = (...args: unknown[]) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const read = handlers.get("vault:get-history")!;
      const control: Control = { fail: null, held: null, asked: 0, answered: 0 };
      (globalThis as WithControl).historyReads = control;
      handlers.set("vault:get-history", async (...args) => {
        const { fail, held } = control;
        control.asked += 1;
        await held;
        try {
          return fail === null ? await read(...args) : { ok: false, message: fail };
        } finally {
          control.answered += 1;
        }
      });
    });

    elsewhere = await Vault.open(vaultRoot, { git: true });
    await elsewhere.createProject({ key: "READ", name: "Reading" });
    first = (await elsewhere.createItem({ project: "READ", summary: "The first card" })).key;
    second = (await elsewhere.createItem({ project: "READ", summary: "The second card" })).key;
    // Enough commits for a third page, so "Load more" is still there after two.
    for (let i = 0; i < 2 * PAGE; i += 1) {
      await elsewhere.updateItem(second, { summary: `The second card, take ${i}` });
    }
  });

  beforeEach(async () => {
    const { page } = harness;
    await release();
    await failWith(null);
    await page.reload();
    await page.getByRole("tab", { name: "Board" }).click();
    await page.locator('[title^="Reading — "]').click();
    await card(page, first).waitFor();
  });

  after(async () => {
    await harness.close();
  });

  test("item panel: a first read that fails shows why, and the next good one clears it", async () => {
    const { page } = harness;
    await failWith(REASON);
    await openCard(first);
    await show();
    await panel(page).getByText(REASON).waitFor();
    assert.equal(await panel(page).getByText(READING).count(), 0, "it is no longer reading");
    assert.equal(await panel(page).getByText("Nothing recorded").count(), 0, "it does not know that");

    await failWith(null);
    await elsewhere.updateItem(first, { priority: "high" });
    await panel(page).locator(".history-entry").first().waitFor();
    assert.equal(await panel(page).getByText(REASON).count(), 0);
  });

  test("item panel: a re-read that fails keeps the list, and another item starts clean", async () => {
    const { page } = harness;
    await openCard(first);
    await show();
    await panel(page).locator(".history-entry").first().waitFor();
    const before = await panel(page).locator(".history-hash").allInnerTexts();

    await failWith(REASON);
    await elsewhere.updateItem(first, { priority: "low" });
    await panel(page).getByText(REASON).waitFor();
    assert.deepEqual(await panel(page).locator(".history-hash").allInnerTexts(), before);

    // Held, so that what the other item shows before its answer can be seen.
    await failWith(null);
    await hold();
    await openCard(second);
    await panel(page).getByText(READING).waitFor();
    assert.equal(await panel(page).getByText(REASON).count(), 0, "the message was the first item's");
    await release();
    await panel(page).locator(".history-entry").first().waitFor();
  });

  test("item panel: a failure for an item that has been left never shows", async () => {
    const { page } = harness;
    await failWith(REASON);
    await hold();
    const start = await asked();
    await openCard(first);
    await show();
    await eventually("the first item's read is waiting", asked, (n) => n > start);

    // The second item's read is asked with no failure, and waits as well.
    await failWith(null);
    await openCard(second);
    await panel(page).getByText(READING).waitFor();
    await release();
    await panel(page).locator(".history-entry").first().waitFor();
    assert.equal(await panel(page).getByText(REASON).count(), 0);
  });

  test("History view: a first read that fails can be tried again from the keyboard", async () => {
    const { page } = harness;
    await failWith(REASON);
    await page.getByRole("tab", { name: "History" }).click();
    await content(page).getByText(REASON).waitFor();

    await failWith(null);
    await content(page).getByRole("button", { name: "Try again" }).focus();
    await page.keyboard.press("Enter");
    await content(page).locator(".history-entry").first().waitFor();
    assert.equal(await content(page).getByText(REASON).count(), 0);
  });

  test("History view: a failed Load more keeps the pages, and Enter tries again", async () => {
    const { page } = harness;
    const entries = content(page).locator(".history-entry");
    const focused = () => page.evaluate(() => document.activeElement?.textContent ?? "");

    await page.getByRole("tab", { name: "History" }).click();
    await content(page).getByRole("button", { name: "Load more" }).waitFor();
    assert.equal(await entries.count(), PAGE);

    await failWith(REASON);
    await content(page).getByRole("button", { name: "Load more" }).focus();
    await page.keyboard.press("Enter");
    await content(page).getByText(REASON).waitFor();
    assert.equal(await entries.count(), PAGE, "the first page stays");
    await eventually("the same button now tries again", focused, (text) => text === "Try again");

    // Still failing: another try is a new read, and says the same.
    const start = await asked();
    await page.keyboard.press("Enter");
    await eventually("it was asked again", asked, (n) => n === start + 1);
    await eventually("the focus stays through a second failure", focused, (text) => text === "Try again");
    assert.equal(await content(page).getByText(REASON).count(), 1);

    await failWith(null);
    await page.keyboard.press("Enter");
    await eventually("the second page follows the first", () => entries.count(), (n) => n === 2 * PAGE);
    assert.equal(await content(page).getByText(REASON).count(), 0);
    await eventually("the button goes back to loading more", focused, (text) => text === "Load more");
    const hashes = await content(page).locator(".history-hash").allInnerTexts();
    assert.equal(new Set(hashes).size, hashes.length, "no page twice");
  });

  test("History view: another project does not start with the last one's failure", async () => {
    const { page } = harness;
    await page.getByRole("tab", { name: "History" }).click();
    await content(page).locator(".history-entry").first().waitFor();
    await failWith(REASON);
    await content(page).getByRole("button", { name: "Load more" }).click();
    await content(page).getByText(REASON).waitFor();

    await failWith(null);
    await hold();
    await page.locator('select:has(option:text-is("Every project"))').selectOption("READ");
    await content(page).getByText(READING).waitFor();
    assert.equal(await content(page).getByText(REASON).count(), 0);
    await release();
    await content(page).locator(".history-entry").first().waitFor();
  });

  test("a damaged repository: both places show git's reason, and read again once it is mended", async () => {
    const { page, vaultRoot } = harness;
    const head = await promisify(execFile)("git", ["symbolic-ref", "HEAD"], { cwd: vaultRoot });
    const ref = path.join(vaultRoot, ".git", head.stdout.trim());
    const good = await fs.readFile(ref);
    await fs.writeFile(ref, "garbage\n");
    try {
      await openCard(first);
      await show();
      await panel(page).getByText(REASON).waitFor();
      assert.equal(await panel(page).getByText("Nothing recorded").count(), 0);

      await page.getByRole("tab", { name: "History" }).click();
      await content(page).getByText(REASON).waitFor();
    } finally {
      await fs.writeFile(ref, good);
    }
    await content(page).getByRole("button", { name: "Try again" }).click();
    await content(page).locator(".history-entry").first().waitFor();
    assert.equal(await content(page).getByText(REASON).count(), 0);
  });

  test("History view: the reason goes by itself once the repository is mended, with no new commit", async () => {
    const { page, vaultRoot } = harness;
    const entries = content(page).locator(".history-entry");
    // Its panel says when the window has each edit.
    await openCard(first);
    await page.getByRole("tab", { name: "History" }).click();
    await content(page).getByRole("button", { name: "Load more" }).waitFor();
    const before = await content(page).locator(".history-hash").allInnerTexts();
    assert.equal(before.length, PAGE);

    const uncommitted = await Vault.open(vaultRoot);
    const edit = async (summary: string) => {
      await uncommitted.updateItem(first, { summary });
      await panel(page).locator(".detail-summary", { hasText: summary }).waitFor();
    };
    const gitHead = path.join(vaultRoot, ".git", "HEAD");
    await fs.rename(gitHead, `${gitHead}-away`);
    try {
      await edit("Edited while damaged");
      await content(page).locator(".history-error").waitFor();
      assert.equal(await entries.count(), PAGE, "the list stays");

      // The page is still wanted, so the message stays and the button reads it.
      const start = await answered();
      await content(page).getByRole("button", { name: "Try again" }).click();
      // Answered, and not only asked: a read still under way would find the repository mended.
      await eventually("it was read again", answered, (n) => n > start);
      await content(page).getByRole("button", { name: "Try again" }).waitFor();
      assert.equal(await content(page).locator(".history-error").count(), 1);
    } finally {
      await fs.rename(`${gitHead}-away`, gitHead);
    }

    // The newest commit is the one the list has, so there is nothing to read.
    await edit("Edited once mended");
    await content(page).locator(".history-error").waitFor({ state: "detached", timeout: 5_000 });
    await content(page).getByRole("button", { name: "Load more" }).waitFor();
    assert.deepEqual(await content(page).locator(".history-hash").allInnerTexts(), before);
  });

  // The last two: this one takes the vault's repository away.
  test("History view: the failure shows ahead of what the git status says", async () => {
    const { page, stem, vaultRoot } = harness;
    await fs.rename(path.join(vaultRoot, ".git"), path.join(stem, "git-away"));
    const notARepo = content(page).locator(".empty", { hasText: "not a git repository" });

    await page.reload();
    await page.getByRole("tab", { name: "History" }).click();
    await notARepo.waitFor();

    await failWith(REASON);
    await page.reload();
    await page.getByRole("tab", { name: "History" }).click();
    await content(page).getByText(REASON).waitFor();
    assert.equal(await notARepo.count(), 0);
  });

  test("item panel: with no history to read, it says which case it is", async () => {
    const { page, vaultRoot } = harness;
    await openCard(first);
    await show();
    const note = panel(page).locator(".field-note");
    await note.getByText("This vault folder is not a git repository, so no history is being kept.").waitFor();

    await promisify(execFile)("git", ["init", "-q", vaultRoot]);
    await openCard(second);
    await note.getByText("Nothing has been committed in this vault yet.").waitFor();
    assert.equal(await panel(page).locator(".history-error").count(), 0);
  });
});
