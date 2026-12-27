/**
 * Enter and Space press the control that has the focus, in every view, and
 * stay shortcuts when none has it (TV-169).
 *
 * The window's key handler used to take Enter as "open the highlighted item"
 * and, on the backlog, Space as "check the row", whatever had the focus. Every
 * case here therefore runs with an item highlighted and its panel closed, so a
 * key that did both things would show: the panel would open or the row would
 * be checked beside whatever the button did.
 *
 * `shell.openExternal` is replaced by a recorder, so the link opens nothing.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { Vault } from "todo-vault";
import { todayIso } from "todo-vault/recurrence";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, stays } from "./drive.mjs";

const LINK = "https://example.com/tv169";
const KEYS = ["Enter", "Space"] as const;
const VIEWS = ["Backlog", "Board", "Agenda", "Calendar", "History", "Scratch"] as const;
type View = (typeof VIEWS)[number];

describe("Enter and Space press the focused control", { concurrency: 1 }, () => {
  let harness: Harness;
  let page: Page;
  let parent: string;
  let child: string;
  let daily: string;
  let other: string;

  const tab = (view: View): Locator => page.getByRole("tab", { name: view, exact: true });
  const panel = (): Locator => page.locator("aside.detail");
  const panelKey = async (): Promise<string | null> =>
    (await panel().count()) ? panel().locator(".detail-head .cell-key").innerText() : null;
  const palette = (): Locator => page.locator(".palette-input");
  const checkedRows = (): Promise<number> => page.locator("table.table tbody input:checked").count();
  const inView = (key: string): Locator => page.locator(`.content [data-item-key="${key}"]`).first();
  const highlighted = (): Promise<string | null> =>
    page.evaluate(
      () =>
        document
          .querySelector('.content [aria-selected="true"]')
          ?.closest("[data-item-key]")
          ?.getAttribute("data-item-key") ?? null,
    );
  /** What has the focus, by tag. BODY when no control has it. */
  const focusedTag = (): Promise<string> => page.evaluate(() => document.activeElement?.tagName ?? "");

  const pressOn = async (control: Locator, key: string): Promise<void> => {
    await control.focus();
    assert.equal(await control.evaluate((el) => el === document.activeElement), true, "the control has the focus");
    await page.keyboard.press(key);
  };

  const opens = async (key: string): Promise<void> => {
    await eventually(`${key}'s panel to open`, panelKey, (shown) => shown === key);
  };
  const closePanel = async (): Promise<void> => {
    await panel().getByRole("button", { name: "Close" }).click();
    await panel().waitFor({ state: "detached" });
  };

  /** A view, reached by its key, with nothing holding the focus. */
  const show = async (view: View): Promise<void> => {
    await page.keyboard.press(String(VIEWS.indexOf(view) + 1));
    if (view === "Scratch") {
      await page.locator(".scratch-page").waitFor();
      // The page opens with the caret in its box, and Escape leaves it.
      await page.keyboard.press("Escape");
    } else {
      await eventually(`${view} to show`, () => tab(view).getAttribute("aria-selected"), (on) => on === "true");
    }
    await eventually("nothing to have the focus", focusedTag, (tag) => tag === "BODY");
  };

  before(async () => {
    harness = await launchHarness();
    page = harness.page;
    await harness.app.evaluate(({ shell }) => {
      const g = globalThis as unknown as { tv169Opened: string[] };
      g.tv169Opened = [];
      shell.openExternal = async (url: string) => {
        g.tv169Opened.push(url);
      };
    });

    // Committed, so that the History view has rows for them.
    const vault = await Vault.open(harness.vaultRoot, { git: true });
    const dueDate = todayIso();
    parent = (
      await vault.createItem({
        project: "ACME",
        summary: "Keys parent",
        dueDate,
        description: `See [the page](${LINK}).`,
      })
    ).key;
    child = (await vault.createItem({ project: "ACME", type: "subtask", parent, summary: "Keys child", dueDate })).key;
    daily = (await vault.createItem({ project: "ACME", summary: "Keys daily", cadence: "daily", dueDate })).key;
    other = (await vault.createItem({ project: "ACME", summary: "Keys other", dueDate })).key;
    await vault.addScratch("An older note");
    await vault.addScratch("A newer note");
    for (const key of [parent, child, daily, other]) await itemRow(page, key).waitFor();
  });

  after(async () => {
    await harness.close();
  });

  /** Each case starts on the backlog with `parent` highlighted and its panel closed. */
  beforeEach(async () => {
    await show("Backlog");
    await itemRow(page, parent).click();
    await opens(parent);
    await page.keyboard.press("Escape");
    await panel().waitFor({ state: "detached" });
    assert.equal(await highlighted(), parent);
  });

  for (const view of VIEWS) {
    test(`${view}: a toolbar button is pressed, and nothing else happens`, async () => {
      await show(view);
      for (const key of KEYS) {
        await pressOn(page.locator(".toolbar").getByRole("button", { name: "Search", exact: true }), key);
        await palette().waitFor();
        assert.equal(await palette().inputValue(), "", `${key} was not typed into what it opened`);
        await page.keyboard.press("Escape");
        await palette().waitFor({ state: "detached" });
        assert.equal(await panel().count(), 0, `${key} did not open the highlighted item too`);
        if (view === "Backlog") assert.equal(await checkedRows(), 0, `${key} did not check the row too`);
      }
    });
  }

  test("the view tabs are pressed", async () => {
    for (const key of KEYS) {
      await pressOn(tab("Board"), key);
      await page.locator(".board").waitFor();
      await pressOn(tab("Backlog"), key);
      await page.locator("table.table").waitFor();
      assert.equal(await panel().count(), 0);
      assert.equal(await checkedRows(), 0);
    }
  });

  test("Backlog: the arrow beside a parent folds it once per press", async () => {
    const twisty = itemRow(page, parent).locator(".twisty");
    for (const key of KEYS) {
      await pressOn(twisty, key);
      await itemRow(page, child).waitFor({ state: "detached" });
      await page.keyboard.press(key);
      await itemRow(page, child).waitFor();
    }
    assert.equal(await panel().count(), 0);
    assert.equal(await checkedRows(), 0);
  });

  test("the panel's buttons and links are pressed, and Space on a link is still a shortcut", async () => {
    await page.keyboard.press("Enter");
    await opens(parent);

    const summary = panel().locator(".detail-summary");
    for (const key of KEYS) {
      await pressOn(summary.getByRole("button"), key);
      await summary.locator("input").waitFor();
      assert.equal(await summary.locator("input").inputValue(), "Keys parent", "the key was not typed");
      await page.keyboard.press("Escape");
      await summary.getByRole("button").waitFor();
    }

    const link = panel().locator(".description a");
    const opened = () =>
      harness.app.evaluate(() => [...(globalThis as unknown as { tv169Opened: string[] }).tv169Opened]);
    await pressOn(link, "Enter");
    await eventually("the link to open", opened, (urls) => urls.length > 0);
    assert.equal(await checkedRows(), 0);
    await pressOn(link, "Space");
    await eventually("the row to be checked", checkedRows, (n) => n === 1);
    await stays("the link opened once", opened, [LINK], { forMs: 500 });
    await page.keyboard.press("Space");
    await eventually("the row to be unchecked", checkedRows, (n) => n === 0);

    for (const key of KEYS) {
      await pressOn(panel().getByRole("button", { name: "Close" }), key);
      await panel().waitFor({ state: "detached" });
      await page.keyboard.press("Enter");
      await opens(parent);
    }
    await closePanel();
  });

  for (const view of ["Board", "Agenda", "Calendar", "History"] as const) {
    test(`${view}: the focused item is the one that opens`, async () => {
      await show(view);
      for (const key of KEYS) {
        // Highlighted again each time, since opening the other one moves it.
        await inView(parent).click();
        await opens(parent);
        await closePanel();
        await pressOn(inView(other), key);
        await opens(other);
        await stays("only that one opened", panelKey, other, { forMs: 300 });
        await closePanel();
      }
    });
  }

  test("Agenda: the tick is pressed once", async () => {
    await show("Agenda");
    const tick = page.locator(".row-wrap", { has: page.locator(`[data-item-key="${daily}"]`) }).locator(".tick").first();
    for (const [key, pressed] of [["Enter", "true"], ["Space", "false"]] as const) {
      await pressOn(tick, key);
      const read = () => tick.getAttribute("aria-pressed");
      await eventually(`${key} to reach the tick`, read, (now) => now === pressed);
      await stays("it was one press", read, pressed, { forMs: 500 });
    }
    assert.equal(await panel().count(), 0);
  });

  test("Calendar: the month buttons are pressed", async () => {
    await show("Calendar");
    const month = page.locator(".cal-toolbar span");
    const now = await month.innerText();
    await pressOn(page.locator('.cal-toolbar [title^="Next month"]'), "Enter");
    await eventually("the next month", () => month.innerText(), (text) => text !== now);
    await pressOn(page.locator('.cal-toolbar [title^="Previous month"]'), "Space");
    await eventually("this month again", () => month.innerText(), (text) => text === now);
    assert.equal(await panel().count(), 0);
  });

  test("Scratch: a note's remove button is pressed, with a note selected", async () => {
    await show("Scratch");
    const cards = page.locator(".scratch-card");
    for (const key of KEYS) {
      const before = await cards.count();
      await cards.first().click();
      await pressOn(cards.first().getByRole("button", { name: "Remove note" }), key);
      await eventually("one note to go", () => cards.count(), (n) => n === before - 1);
      assert.equal(await focusedTag(), "BODY", `${key} did not go to the promote panel as well`);
    }
  });

  test("with no control focused, both keys do what the shortcut list says", async () => {
    await page.keyboard.press("Space");
    await eventually("Space to check the backlog row", checkedRows, (n) => n === 1);
    await page.keyboard.press("Space");
    await eventually("and to uncheck it", checkedRows, (n) => n === 0);

    for (const view of ["Backlog", "Board", "Agenda", "Calendar", "History"] as const) {
      await show(view);
      if (view !== "Backlog") {
        await page.keyboard.press("Space");
        await stays(`Space does nothing on ${view}`, panelKey, null, { forMs: 300 });
      }
      await page.keyboard.press("Enter");
      await opens(parent);
      await closePanel();
    }

    await show("Scratch");
    await page.keyboard.press("j");
    await page.locator('.scratch-card[aria-selected="true"]').waitFor();
    await page.keyboard.press("Enter");
    await eventually("Enter to go to the promote panel's Summary", focusedTag, (tag) => tag !== "BODY");
    assert.equal(await panel().count(), 0);
    await page.keyboard.press("Escape");
  });

  test("a clicked button is pressed again by Enter, until the highlight moves", async () => {
    const chip = page.locator(".chips .chip", { hasText: "task" }).last();
    const pressed = () => chip.getAttribute("aria-pressed");
    // Twice, so that the filter is off again and both rows are still there.
    await chip.click();
    await eventually("the click to filter", pressed, (on) => on === "true");
    await page.keyboard.press("Enter");
    await eventually("Enter to press the same chip", pressed, (on) => on === "false");
    assert.equal(await panel().count(), 0);

    await page.keyboard.press("j");
    await eventually("the highlight to move", highlighted, (key) => key !== null && key !== parent);
    assert.equal(await focusedTag(), "BODY", "and the chip to let go of the focus");
    const next = await highlighted();
    await page.keyboard.press("Enter");
    await opens(next!);
    assert.equal(await pressed(), "false", "the chip was not pressed again");
    await closePanel();
  });

  test("a clicked item gives way to the one the arrows moved to", async () => {
    for (const view of ["Board", "Agenda", "Calendar"] as const) {
      await show(view);
      await inView(parent).click();
      await opens(parent);
      await page.keyboard.press("ArrowDown");
      const next = await eventually("the highlight to move", highlighted, (key) => key !== null && key !== parent);
      await page.keyboard.press("Escape");
      await panel().waitFor({ state: "detached" });
      await page.keyboard.press("Enter");
      await opens(next!);
      await closePanel();
    }
  });

  test("changing view by key lets go of a clicked tab, and Tab goes on from there", async () => {
    await tab("Backlog").click();
    await page.keyboard.press("2");
    await page.locator(".board").waitFor();
    await page.keyboard.press("Enter");
    await opens(parent);
    assert.equal(await page.locator(".board").count(), 1, "still on the board");
    await closePanel();

    await tab("Backlog").focus();
    await page.keyboard.press("2");
    await page.locator(".board").waitFor();
    assert.equal(await focusedTag(), "BODY");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Board", "the tab after Backlog");
  });
});
