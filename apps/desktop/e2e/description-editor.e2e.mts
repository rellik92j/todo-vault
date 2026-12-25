/**
 * The description editor over core's mapping (TV-110), in the three places it is
 * mounted: the detail panel, the item form (the New item dialog and the promote
 * panel), and the comment box.
 *
 * Two promises. Opening text and leaving it changes nothing: text the loaded
 * editor would alter gets the markdown box instead. And Tab in a list, which
 * makes a shape the file cannot hold, loses no words when it is saved.
 *
 * The bodies are written through the core, the way an MCP write would arrive,
 * and everything claimed about a save is read back from disk.
 *
 * One app, one vault, ordered subtests (`{ concurrency: 1 }`).
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { commentEditorSurface, commentForm, eventually, itemRow, openItem, readComments, stays } from "./drive.mjs";

/** Every block and inline kind, spelled the one way the grammar writes them. */
const ORDINARY = [
  "plain **bold** *italic* `code` [link](https://example.com)\nand a second line",
  "## A heading",
  "- one\n- **two**",
  "1. first\n2. second",
  "> said *this*\n> and that",
  "```ts\nif (a) {\n  b();\n}\n```",
].join("\n\n");

/** Lossless to the grammar; only the loaded editor shows that it would move the space. */
const ALTERED = "** bold** text";

const LIST = "- first\n- second\n- third";

const NOTE = /Editing as markdown/;

describe("the description editor, driven end to end", { concurrency: 1 }, () => {
  let harness: Harness;
  let page: Page;
  const keys = { ordinary: "", altered: "", list: "", carriageReturn: "", separator: "" };

  const section = (): Locator =>
    page.locator(".detail-section").filter({ has: page.locator("h3", { hasText: "Description" }) });
  const surface = (within: Locator): Locator => within.locator(".rich-surface[contenteditable]");
  const edit = (): Promise<void> => section().getByRole("button", { name: "edit", exact: true }).click();
  /** Leaves the field for a plain <span>, not with Tab, which the list items bind. */
  const leave = (): Promise<void> => page.locator(".detail-head .cell-key").click();

  /** To another item by the panel's own "Linked from" row. */
  const follow = async (key: string): Promise<void> => {
    await page
      .locator(".detail-section")
      .filter({ has: page.locator("h3", { hasText: "Linked from" }) })
      .locator(`button.row:has(.cell-key:text-is("${key}"))`)
      .click();
    await page.locator(`.detail-head .cell-key:text-is("${key}")`).waitFor({ state: "visible" });
  };

  /** The whole item from disk, so a write that changed only `updated` shows too. */
  const onDisk = async (key: string) => {
    const { description, updated } = (await Vault.open(harness.vaultRoot)).getItem(key);
    return { description, updated };
  };
  const createdNamed = async (summary: string) =>
    (
      await eventually(
        `the item ${JSON.stringify(summary)} to reach disk`,
        async () =>
          (await Vault.open(harness.vaultRoot)).listItems({}).items.filter((i) => i.summary === summary),
        (items) => items.length === 1,
      )
    )[0];

  /**
   * Types a three-item list and nests the second with Tab, checking on screen
   * that it nested: without that, the words would survive having proved nothing.
   */
  const typeNestedList = async (editor: Locator, toolbar: Locator): Promise<void> => {
    await editor.click();
    await toolbar.locator('button[title="Bullet list"]').click();
    await editor.pressSequentially("alpha");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await editor.pressSequentially("beta");
    await page.keyboard.press("Enter");
    await editor.pressSequentially("gamma");
    assert.deepEqual(await editor.locator("ul ul > li").allInnerTexts(), ["beta", "gamma"]);
  };
  const FLATTENED = "- alpha\n- beta\n- gamma";

  before(async () => {
    harness = await launchHarness();
    page = harness.page;

    const vault = await Vault.open(harness.vaultRoot);
    const add = async (summary: string, description: string): Promise<string> =>
      (await vault.createItem({ project: "ACME", type: "task", summary, description })).key;
    keys.ordinary = await add("An ordinary description", ORDINARY);
    keys.altered = await add("A description the editor would alter", ALTERED);
    keys.list = await add("A description with a list", LIST);
    keys.carriageReturn = await add("A list item with a carriage return", "- a\rb");
    keys.separator = await add("A list item starting with a line separator", "- \u2028a");
    for (const note of (await vault.listScratch()).notes) await vault.removeScratch(note.id);
    await vault.addScratch(`Promoted with its own spacing\n${ALTERED}`);

    // Each way, so each panel has the other under "Linked from": with a comment
    // unsent, a click outside the panel is refused, and one inside it is not.
    await vault.addLink(keys.list, { type: "item", target: keys.ordinary });
    await vault.addLink(keys.ordinary, { type: "item", target: keys.list });

    for (const key of Object.values(keys)) await itemRow(page, key).waitFor({ state: "visible" });
  });

  after(async () => {
    await harness.close();
  });

  test("an ordinary description opens as formatted text, and leaving it writes nothing", async () => {
    await openItem(page, keys.ordinary);
    const before = await onDisk(keys.ordinary);
    assert.equal(before.description, ORDINARY);

    await edit();
    await surface(section()).waitFor({ state: "visible" });
    assert.equal(await section().getByText(NOTE).count(), 0);
    await surface(section()).click();
    await leave();
    await surface(section()).waitFor({ state: "detached" });
    await stays("the item on disk after leaving it", () => onDisk(keys.ordinary), before);
  });

  test("a description the loaded editor would alter opens as markdown, and leaving it writes nothing", async () => {
    await openItem(page, keys.altered);
    const before = await onDisk(keys.altered);
    assert.equal(before.description, ALTERED);

    await edit();
    const box = section().locator("textarea");
    await box.waitFor({ state: "visible" });
    assert.equal(await box.inputValue(), ALTERED);
    assert.equal(await section().getByText(NOTE).count(), 1);
    assert.equal(await surface(section()).count(), 0);
    assert.equal(await box.evaluate((el) => el === document.activeElement), true, "the box has the caret");

    await leave();
    await box.waitFor({ state: "detached" });
    await stays("the item on disk after leaving it", () => onDisk(keys.altered), before);

    // The control: the same box does save a change, and only that change.
    await edit();
    await box.fill(`${ALTERED} more`);
    await leave();
    await eventually(
      "the change to reach disk",
      async () => (await onDisk(keys.altered)).description,
      (text) => text === `${ALTERED} more`,
    );
  });

  test("list items with unusual line separators open as markdown too, and leaving them writes nothing", async () => {
    for (const [key, source] of [
      [keys.carriageReturn, "- a\rb"],
      [keys.separator, "- \u2028a"],
    ]) {
      await openItem(page, key);
      const before = await onDisk(key);
      assert.equal(before.description, source);
      await edit();
      const box = section().locator("textarea");
      await box.waitFor({ state: "visible" });
      assert.equal(await surface(section()).count(), 0);
      await leave();
      await box.waitFor({ state: "detached" });
      await stays("the item on disk after leaving it", () => onDisk(key), before);
    }
  });

  test("Tab in a list item, then a save, keeps every item's words", async () => {
    await openItem(page, keys.list);
    await edit();
    const editor = surface(section());
    await editor.locator("li", { hasText: "second" }).click();
    await page.keyboard.press("End");
    // An edit as well, so there is a write to wait for: the nesting alone is
    // flattened back to the text the file already has. Typed before Tab, because
    // ProseMirror learns of a moved caret a moment late, and a Tab straight
    // after the click would act on the first item, which cannot nest.
    await page.keyboard.type(" edited");
    await eventually(
      "the edit in the second item",
      () => editor.locator("li").allInnerTexts(),
      (items) => items[1] === "second edited",
    );
    await page.keyboard.press("Tab");
    assert.deepEqual(await editor.locator("ul ul > li").allInnerTexts(), ["second edited"], "Tab nested the item");

    await page.keyboard.press("Control+Enter");
    await eventually(
      "the list on disk after Ctrl+Enter",
      async () => (await onDisk(keys.list)).description,
      (text) => text === "- first\n- second edited\n- third",
    );
    await eventually(
      "the panel to show the saved list, now with one level",
      () => section().locator(".description > ul > li").allInnerTexts(),
      (items) => items.join("|") === "first|second edited|third",
    );
  });

  test("the comment box keeps the words of a nested list, across a change of item and a post", async () => {
    await openItem(page, keys.list);
    await typeNestedList(commentEditorSurface(page), commentForm(page));

    await follow(keys.ordinary);
    assert.equal((await commentEditorSurface(page).innerText()).trim(), "");
    await follow(keys.list);
    assert.deepEqual(await commentEditorSurface(page).locator("li").allInnerTexts(), ["alpha", "beta", "gamma"]);

    await commentForm(page).locator('button[type="submit"]').click();
    const comments = await eventually(
      "the comment on disk",
      () => readComments(harness.vaultRoot, keys.list),
      (list) => list.length === 1,
    );
    assert.equal(comments[0].body, FLATTENED);
  });

  test("the New item dialog keeps the words of a nested list", async () => {
    await leave();
    await page.keyboard.press("n");
    const dialog = page.locator("form.modal");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator('label:has(> span:text-is("Summary")) input').fill("Made with a nested list");
    await typeNestedList(surface(dialog), dialog);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    assert.equal((await createdNamed("Made with a nested list")).description, FLATTENED);
    await dialog.waitFor({ state: "detached" });
  });

  test("the New item dialog keeps text the editor would alter as markdown, while it is typed in", async () => {
    // Creating the last one opened it; focus is not in a field either way.
    await page.keyboard.press("n");
    const dialog = page.locator("form.modal");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator('label:has(> span:text-is("Summary")) input').fill("Made from markdown");
    const box = dialog.locator("textarea");
    const toggle = (name: string) => dialog.getByRole("button", { name, exact: true }).click();

    await toggle("source");
    await box.fill(ALTERED);
    await toggle("rich");
    await dialog.getByText(NOTE).waitFor({ state: "visible" });
    assert.equal(await box.inputValue(), ALTERED);
    assert.equal(await surface(dialog).count(), 0);

    // The first keystroke makes text the editor could hold as it is. The box
    // stays, because swapping it would take the caret with it.
    await box.focus();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Delete");
    await page.keyboard.press("End");
    await box.pressSequentially(" and more");
    assert.equal(await box.inputValue(), "**bold** text and more");

    // Asked again by the toggle, and now it opens.
    await toggle("source");
    await toggle("rich");
    await surface(dialog).waitFor({ state: "visible" });
    assert.equal(await dialog.getByText(NOTE).count(), 0);
    assert.equal(await surface(dialog).locator("strong").innerText(), "bold");

    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    assert.equal((await createdNamed("Made from markdown")).description, "**bold** text and more");
    await dialog.waitFor({ state: "detached" });
  });

  test("a promoted note the editor would alter opens as markdown and is created as written", async () => {
    await page.locator("section.sb-scratch .sb-more").click();
    await page.locator(".scratch-page").waitFor({ state: "visible" });
    await page.locator(".scratch-card", { hasText: "Promoted with its own spacing" }).click();
    const panel = page.locator("aside.promote");
    await panel.waitFor({ state: "visible" });

    assert.equal(await panel.locator("textarea").inputValue(), ALTERED);
    assert.equal(await panel.getByText(NOTE).count(), 1);
    assert.equal(await surface(panel).count(), 0);

    await panel.locator('label:has(> span:text-is("Summary")) input').focus();
    await page.keyboard.press("Control+Enter");
    const item = await createdNamed("Promoted with its own spacing");
    assert.equal(item.description, ALTERED);
    // The promote goes on past the item's file, so let it finish before the app closes.
    await page.locator(".toast").getByText(`Created ${item.key}`).waitFor({ state: "visible" });
  });
});
