/**
 * A description that is changed by something else while its editor is open
 * (TV-158). Two promises, in the rich editor and in the markdown box: an editor
 * closed without typing writes nothing, and typed text neither replaces the
 * newer description nor is lost, until the person says which one to keep.
 *
 * The change is written through the core, the way an MCP write would arrive,
 * together with a new summary, so its row says when the window has it. What
 * was or was not saved is read back from disk.
 *
 * One app, a new item for each case. The same over a switch of vault is in
 * switch-vault.e2e.mts.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { Vault } from "todo-vault";

import { eventually, itemRow, openItem, stays } from "./drive.mjs";
import { launchHarness, type Harness } from "./harness.mjs";

const NEWER = "Newer, by an agent";
/** The grammar would rewrite this one, so it can only be opened as markdown. */
const NOT_RICH = "_by_ an agent\n\n\n\n+ with its own spelling";

type Form = "rich" | "markdown";
const FORMS: Form[] = ["rich", "markdown"];

describe("a description changed while its editor is open", { concurrency: 1 }, () => {
  let harness: Harness;
  let page: Page;
  let made = 0;
  /** The item to go to when a case leaves for another one. */
  let other: string;

  const section = (): Locator =>
    page.locator("aside.detail .detail-section").filter({ has: page.locator("h3", { hasText: "Description" }) });
  const box = (form: Form): Locator =>
    section().locator(form === "rich" ? ".rich-surface[contenteditable]" : "textarea");
  const toggle = (name: "rich" | "source"): Promise<void> =>
    section().getByRole("button", { name, exact: true }).click();
  const kept = (): Locator => section().locator(".description-refused");
  const notice = (): Locator => section().locator(".description-newer");
  const button = (name: string): Locator => kept().getByRole("button", { name, exact: true });

  const textIn = async (form: Form): Promise<string> =>
    form === "rich" ? (await box(form).innerText()).trim() : box(form).inputValue();
  const hasFocus = (form: Form): Promise<boolean> =>
    box(form).evaluate((el) => el.contains(document.activeElement));

  /** With `updated`, so a write that changed nothing else shows too. */
  const onDisk = async (key: string) => {
    const { description, updated } = (await Vault.open(harness.vaultRoot)).getItem(key);
    return { description, updated };
  };
  const saved = (key: string, text: string): Promise<unknown> =>
    eventually("the description on disk", async () => (await onDisk(key)).description, (now) => now === text);

  const makeItem = async (description = "Before"): Promise<string> => {
    made += 1;
    const vault = await Vault.open(harness.vaultRoot, { git: true });
    const { key } = await vault.createItem({
      project: "ACME",
      type: "task",
      summary: `Case ${made}`,
      description,
    });
    await itemRow(page, key).waitFor({ state: "visible" });
    return key;
  };

  /** Opens the editor, and nothing more: it has to be ready to type in. */
  const openEditor = async (key: string, form: Form): Promise<void> => {
    await openItem(page, key);
    if (form === "markdown") await toggle("source");
    await section().getByRole("button", { name: "edit", exact: true }).click();
    await box(form).waitFor({ state: "visible" });
    // Where the caret is put on opening is not what these are about.
    await box(form).click();
    await page.keyboard.press("Control+End");
    await page.waitForTimeout(150);
  };

  /** Writes the item from outside, and waits for the window to have it. */
  const changeElsewhere = async (key: string, description: string) => {
    made += 1;
    const summary = `Changed ${made}`;
    const vault = await Vault.open(harness.vaultRoot, { git: true });
    await vault.updateItem(key, { description, summary });
    await itemRow(page, key).filter({ hasText: summary }).waitFor({ state: "visible" });
    return onDisk(key);
  };

  const WAYS: Record<string, () => Promise<void>> = {
    Esc: () => page.keyboard.press("Escape"),
    "Ctrl+Enter": () => page.keyboard.press("Control+Enter"),
    "a click away": () => page.locator(".detail-head .cell-key").click(),
    "a click on another item": () => openItem(page, other),
  };

  before(async () => {
    harness = await launchHarness();
    page = harness.page;
    await harness.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);
    });
    other = await makeItem("Another item's own text");
  });

  after(async () => {
    await harness.close();
  });

  for (const form of FORMS) {
    for (const [way, leave] of Object.entries(WAYS)) {
      test(`${form}: ${way}, with nothing typed, writes nothing`, async () => {
        const key = await makeItem();
        await openEditor(key, form);
        const before = await changeElsewhere(key, NEWER);
        await leave();
        await box(form).waitFor({ state: "detached" });
        await stays("the item on disk", () => onDisk(key), before);
        await openItem(page, key);
        await section().locator(".description", { hasText: NEWER }).waitFor();
        assert.equal(await kept().count(), 0);
      });

      test(`${form}: ${way}, with text typed, saves nothing and keeps both`, async () => {
        const key = await makeItem();
        await openEditor(key, form);
        await page.keyboard.type(" and mine");
        const before = await changeElsewhere(key, NEWER);
        await notice().locator("pre", { hasText: NEWER }).waitFor();
        await leave();
        await box(form).waitFor({ state: "detached" });
        await stays("the item on disk", () => onDisk(key), before);

        await openItem(page, key);
        await kept().getByText("the description above has changed since").waitFor();
        assert.equal(await kept().locator("pre").innerText(), "Before and mine");
        await section().locator(".description", { hasText: NEWER }).waitFor();
        await button("Replace the description with this").click();
        await saved(key, "Before and mine");
        await kept().waitFor({ state: "detached" });
      });
    }

    test(`${form}: typing goes on over the change, in the same place`, async () => {
      const key = await makeItem("Before\n\nlast");
      await openEditor(key, form);
      await page.keyboard.type(" one");
      await page.keyboard.press("ArrowLeft");
      await page.waitForTimeout(150);
      // The rich editor cannot hold this one, and must not be swapped for the box.
      await changeElsewhere(key, NOT_RICH);
      assert.equal(await hasFocus(form), true);
      // Each of these is a shortcut anywhere else; `x` deletes the item.
      await page.keyboard.type("xn2");
      assert.match(await textIn(form), /^Before\s+last onxn2e$/);
      await page.keyboard.press("Control+Enter");
      assert.equal(await kept().locator("pre").innerText(), "Before\n\nlast onxn2e");
      assert.equal((await onDisk(key)).description, NOT_RICH);
      await button("Discard").click();
      await kept().waitFor({ state: "detached" });
    });

    test(`${form}: typing begun after the change is not saved over it either`, async () => {
      const key = await makeItem();
      await openEditor(key, form);
      await changeElsewhere(key, NEWER);
      assert.equal(await notice().count(), 0);
      await page.keyboard.type(" and mine");
      await notice().waitFor();
      await page.keyboard.press("Control+Enter");
      await kept().waitFor();
      assert.equal(await kept().locator("pre").innerText(), "Before and mine");
      assert.equal((await onDisk(key)).description, NEWER);
    });

    test(`${form}: a change undone while the editor is open is no longer in the way`, async () => {
      const key = await makeItem();
      await openEditor(key, form);
      await page.keyboard.type(" and mine");
      await changeElsewhere(key, NEWER);
      await notice().waitFor();
      await changeElsewhere(key, "Before");
      await notice().waitFor({ state: "detached" });
      await page.keyboard.press("Control+Enter");
      await saved(key, "Before and mine");
      assert.equal(await kept().count(), 0);
    });

    test(`${form}: a change to exactly what was typed leaves nothing to save`, async () => {
      const key = await makeItem();
      await openEditor(key, form);
      await page.keyboard.type(" and mine");
      const before = await changeElsewhere(key, "Before and mine");
      assert.equal(await notice().count(), 0);
      await page.keyboard.press("Control+Enter");
      await box(form).waitFor({ state: "detached" });
      await stays("the item on disk", () => onDisk(key), before);
      assert.equal(await kept().count(), 0);
    });

    test(`${form}: text emptied over a change leaves the newer one`, async () => {
      const key = await makeItem();
      await openEditor(key, form);
      await page.keyboard.press("Control+A");
      await page.keyboard.press("Delete");
      const before = await changeElsewhere(key, NEWER);
      await notice().getByText("the new text stays").waitFor();
      await page.keyboard.press("Control+Enter");
      await stays("the item on disk", () => onDisk(key), before);
      assert.equal(await kept().count(), 0);
    });

    test(`${form}: with no change elsewhere, Esc drops the text and Ctrl+Enter saves it`, async () => {
      const key = await makeItem();
      const before = await onDisk(key);
      await openEditor(key, form);
      await page.keyboard.type(" dropped");
      await page.keyboard.press("Escape");
      await box(form).waitFor({ state: "detached" });
      await stays("the item on disk", () => onDisk(key), before);
      assert.equal(await kept().count(), 0);
      await section().getByRole("button", { name: "edit", exact: true }).click();
      await box(form).click();
      await page.keyboard.press("Control+End");
      await page.waitForTimeout(150);
      await page.keyboard.type(" and mine");
      await page.keyboard.press("Control+Enter");
      await saved(key, "Before and mine");
    });

    test(`${form}: the other editor opens on the text so far, with the caret`, async () => {
      const key = await makeItem();
      const to: Form = form === "rich" ? "markdown" : "rich";
      await openEditor(key, form);
      await page.keyboard.type(" and");
      await toggle(form === "rich" ? "source" : "rich");
      await box(to).waitFor({ state: "visible" });
      assert.equal(await hasFocus(to), true);
      await page.keyboard.type(" mine, xn2");
      assert.equal(await textIn(to), "Before and mine, xn2");
      await changeElsewhere(key, NEWER);
      await page.keyboard.press("Control+Enter");
      await kept().waitFor();
      assert.equal(await kept().locator("pre").innerText(), "Before and mine, xn2");
      assert.equal((await onDisk(key)).description, NEWER);
    });

    test(`${form}: the editor can be typed in as it opens`, async () => {
      const key = await makeItem();
      await openItem(page, key);
      if (form === "markdown") await toggle("source");
      await section().getByRole("button", { name: "edit", exact: true }).click();
      await box(form).waitFor({ state: "visible" });
      assert.equal(await hasFocus(form), true);
      await page.keyboard.press("Control+End");
      await page.waitForTimeout(150);
      await page.keyboard.type("xn2");
      assert.equal(await textIn(form), "Beforexn2");
      await page.keyboard.press("Escape");
      await box(form).waitFor({ state: "detached" });
      await page.locator("aside.detail").waitFor({ state: "visible" });
    });
  }

  /** Where the kept text's button comes up for these texts, found by closing with the keyboard. */
  const placeOf = async (name: string, form: Form, newer: string): Promise<{ x: number; y: number }> => {
    const key = await makeItem();
    await openEditor(key, form);
    await page.keyboard.type(" and mine");
    await changeElsewhere(key, newer);
    await notice().waitFor();
    await page.keyboard.press("Control+Enter");
    const at = await button(name).boundingBox();
    assert.ok(at);
    return { x: at.x + at.width / 2, y: at.y + at.height / 2 };
  };
  const whatIsAt = (at: { x: number; y: number }): Promise<string> =>
    page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      if (el?.closest(".description-newer")) return "the newer text";
      if (el?.closest(".rich-editor, textarea")) return "the editor";
      if (el?.closest("button, a, input, select")) return "a control";
      return el?.closest("aside.detail") ? "the panel" : "something else";
    }, at);
  const paragraphs = (count: number): string =>
    Array.from({ length: count }, (_, i) => `Paragraph ${i + 1} by an agent`).join("\n\n");

  for (const form of FORMS) {
    for (const name of ["Replace the description with this", "Discard"]) {
      test(`${form}: a double-click on the newer text, where "${name}" would come up, stays in the editor`, async () => {
        const newer = paragraphs(form === "rich" ? 4 : 6);
        const at = await placeOf(name, form, newer);
        const key = await makeItem();
        await openEditor(key, form);
        await page.keyboard.type(" and mine");
        const before = await changeElsewhere(key, newer);
        await notice().waitFor();
        assert.equal(await whatIsAt(at), "the newer text");
        await page.mouse.dblclick(at.x, at.y);
        await stays("the item on disk", () => onDisk(key), before);
        assert.equal(await hasFocus(form), true);
        await page.keyboard.type(", still");
        await page.keyboard.press("Control+Enter");
        assert.equal(await kept().locator("pre").innerText(), "Before and mine, still");
        assert.deepEqual(await onDisk(key), before);
      });

      test(`${form}: a double-click beside the editor does not press "${name}" as it comes up`, async () => {
        const newer = paragraphs(form === "rich" ? 10 : 13);
        const at = await placeOf(name, form, newer);
        const key = await makeItem();
        await openEditor(key, form);
        await page.keyboard.type(" and mine");
        const before = await changeElsewhere(key, newer);
        await notice().waitFor();
        assert.equal(await whatIsAt(at), "the panel");
        await page.mouse.dblclick(at.x, at.y);
        await box(form).waitFor({ state: "detached" });
        await stays("the item on disk", () => onDisk(key), before);
        assert.equal(await kept().locator("pre").innerText(), "Before and mine");
        // The keyboard still presses it. On the board, since Space and Enter are
        // the backlog's own keys, even with the focus on a button.
        await page.getByRole("tab", { name: "Board", exact: true }).click();
        await button(name).press("Space");
        await kept().waitFor({ state: "detached" });
        if (name === "Discard") assert.deepEqual(await onDisk(key), before);
        else await saved(key, "Before and mine");
        await page.getByRole("tab", { name: "Backlog", exact: true }).click();
      });
    }

    test(`${form}: a long newer text can be scrolled by its scrollbar`, async () => {
      const key = await makeItem();
      await openEditor(key, form);
      await page.keyboard.type(" and mine");
      await changeElsewhere(key, paragraphs(30));
      const pre = notice().locator("pre");
      await pre.scrollIntoViewIfNeeded();
      const at = await pre.boundingBox();
      assert.ok(at);
      const x = at.x + at.width - 5;
      await page.mouse.move(x, at.y + 25);
      await page.mouse.down();
      await page.mouse.move(x, at.y + 90, { steps: 5 });
      await page.mouse.up();
      assert.ok((await pre.evaluate((el) => el.scrollTop)) > 0);
      assert.equal(await hasFocus(form), true);
      await page.keyboard.press("Escape");
    });
  }

  test("a kept text can be saved once the change is undone, and goes once it is saved elsewhere", async () => {
    const key = await makeItem();
    await openEditor(key, "rich");
    await page.keyboard.type(" and mine");
    await changeElsewhere(key, NEWER);
    await page.keyboard.press("Control+Enter");
    await button("Replace the description with this").waitFor();

    await changeElsewhere(key, "Before");
    await button("Save it now").waitFor();
    assert.equal(await kept().getByText("has changed since").count(), 0);
    await changeElsewhere(key, "Before and mine");
    await kept().waitFor({ state: "detached" });
  });

  test("a second kept text does not take the place of the first", async () => {
    const key = await makeItem();
    await openEditor(key, "rich");
    await page.keyboard.type(" one");
    await changeElsewhere(key, NEWER);
    await page.keyboard.press("Control+Enter");
    await kept().waitFor();
    await openEditor(key, "rich");
    await page.keyboard.type(" two");
    await changeElsewhere(key, "Newer still");
    await page.keyboard.press("Control+Enter");
    await eventually(
      "both texts",
      () => kept().locator("pre").allInnerTexts(),
      (texts) => texts.join("|") === `Before one|${NEWER} two`,
    );
    await button("Discard").first().click();
    await eventually(
      "the other one",
      () => kept().locator("pre").allInnerTexts(),
      (texts) => texts.join("|") === `${NEWER} two`,
    );
    assert.equal((await onDisk(key)).description, "Newer still");
  });
});
