/**
 * The description editor over core's mapping (TV-110), in the three places it is
 * mounted: the detail panel, the item form (the New item dialog and the promote
 * panel), and the comment box.
 *
 * Two promises. Opening text and leaving it changes nothing: text the loaded
 * editor would alter gets the markdown box instead. And a list on screen is as
 * flat as the file keeps it (TV-135): Tab leaves the editor rather than nesting,
 * and a nested list that is pasted comes in with one level and every word. A
 * pasted table, which the editor has no node for, comes in as a line for each row
 * (TV-145). Bold and italic that pasted HTML sets by style are kept (TV-173). A
 * line break between pasted blocks adds no blank lines (TV-177).
 *
 * The pastes are real, so the clipboard's text is read before the first one and
 * put back at the end. An image or files on it would be lost. A run of only the
 * tests that do not paste leaves the clipboard alone.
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
  const keys = { ordinary: "", altered: "", list: "", paste: "", table: "", styled: "", breaks: "", carriageReturn: "", separator: "" };
  /** Null until something is pasted. */
  let savedClipboard: string | null = null;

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

  const hasFocus = (within: Locator): Promise<boolean> => within.evaluate((el) => el.contains(document.activeElement));

  /**
   * ProseMirror hears of a moved caret from the browser a moment late, and a key
   * pressed before that acts where the caret was. Nothing on the page shows it,
   * so this is a wait, far longer than it takes and far shorter than a person.
   */
  const caretSettles = (): Promise<void> => page.waitForTimeout(150);

  /**
   * Types a three-item list, pressing Tab in the second item and coming back
   * with Shift+Tab. The third item goes where the caret was left.
   */
  const typeListWithTab = async (editor: Locator, toolbar: Locator): Promise<void> => {
    await editor.click();
    await toolbar.locator('button[title="Bullet list"]').click();
    await editor.pressSequentially("alpha");
    await page.keyboard.press("Enter");
    await editor.pressSequentially("beta");
    await page.keyboard.press("Tab");
    assert.equal(await hasFocus(editor), false, "Tab leaves the editor");
    assert.equal(await page.evaluate(() => document.activeElement !== document.body), true, "for something else");
    assert.deepEqual(await editor.locator("li").allInnerTexts(), ["alpha", "beta"]);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await hasFocus(editor), true, "Shift+Tab comes back to it");
    await page.keyboard.press("Enter");
    await page.keyboard.type("gamma");
    assert.deepEqual(await editor.locator(":scope > ul > li").allInnerTexts(), ["alpha", "beta", "gamma"]);
  };
  const TYPED = "- alpha\n- beta\n- gamma";

  /** Pastes at the end of a list item or a paragraph: HTML as copied from a page, or plain text. */
  const pasteInto = async (item: Locator, data: { html: string } | { text: string }): Promise<void> => {
    await item.click();
    await page.keyboard.press("End");
    await caretSettles();
    savedClipboard ??= await harness.app.evaluate(({ clipboard }) => clipboard.readText());
    await harness.app.evaluate(({ clipboard }, value) => clipboard.write(value), data);
    await page.keyboard.press("Control+V");
  };

  before(async () => {
    harness = await launchHarness();
    page = harness.page;

    const vault = await Vault.open(harness.vaultRoot);
    const add = async (summary: string, description: string): Promise<string> =>
      (await vault.createItem({ project: "ACME", type: "task", summary, description })).key;
    keys.ordinary = await add("An ordinary description", ORDINARY);
    keys.altered = await add("A description the editor would alter", ALTERED);
    keys.list = await add("A description with a list", LIST);
    keys.paste = await add("A description to paste into", LIST);
    keys.table = await add("A description to paste a table into", "- first\n\nlast");
    keys.styled = await add("A description to paste styled text into", "start");
    keys.breaks = await add("A description to paste line breaks into", "start");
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
    if (savedClipboard !== null) {
      await harness.app.evaluate(({ clipboard }, text) => clipboard.writeText(text), savedClipboard).catch(() => undefined);
    }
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
    // The panel is reused, so another item goes first: the box once came up with
    // that one's text, and took this one's a moment later (TV-144).
    await openItem(page, keys.ordinary);
    await openItem(page, keys.altered);
    const before = await onDisk(keys.altered);
    assert.equal(before.description, ALTERED);

    // What the box holds as it is added, which is too soon to ask from out here.
    const firstText = await section().evaluateHandle((el) => {
      const seen: string[] = [];
      new MutationObserver((changes) => {
        for (const node of changes.flatMap((change) => [...change.addedNodes])) {
          if (node instanceof HTMLTextAreaElement) seen.push(node.value);
        }
      }).observe(el, { childList: true, subtree: true });
      return seen;
    });

    await edit();
    const box = section().locator("textarea");
    await box.waitFor({ state: "visible" });
    assert.deepEqual(await firstText.jsonValue(), [ALTERED], "the box's text from the first");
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

  test("Tab in a list item leaves the field and saves it, flat", async () => {
    await openItem(page, keys.list);
    await edit();
    const editor = surface(section());
    await editor.locator("li", { hasText: "second" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" edited");
    await eventually(
      "the edit in the second item",
      () => editor.locator("li").allInnerTexts(),
      (items) => items[1] === "second edited",
    );

    // Back to the toolbar first, which is still inside the field.
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("title")), "Link  (Ctrl+K)");
    assert.deepEqual(await editor.locator(":scope > ul > li").allInnerTexts(), ["first", "second edited", "third"]);
    await page.keyboard.press("Tab");
    assert.equal(await hasFocus(editor), true);

    await page.keyboard.press("Tab");
    await editor.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement !== document.body), true, "the focus is on something");
    await eventually(
      "the list on disk after Tab",
      async () => (await onDisk(keys.list)).description,
      (text) => text === "- first\n- second edited\n- third",
    );
    // The next test edits this item again, so the panel has to have it too.
    await eventually(
      "the panel to show the saved list",
      () => section().locator(".description > ul > li").allInnerTexts(),
      (items) => items.join("|") === "first|second edited|third",
    );
  });

  test("Backspace after a list joins the text to its last item, and the caret stays between them", async () => {
    await openItem(page, keys.list);
    await edit();
    const editor = surface(section());
    await editor.locator("li", { hasText: "third" }).click();
    await page.keyboard.press("End");
    await caretSettles();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("after");
    await eventually(
      "the paragraph after the list",
      () => editor.locator(":scope > p").allInnerTexts(),
      (texts) => texts.join("|") === "after",
    );
    await page.keyboard.press("Home");
    await caretSettles();
    await page.keyboard.press("Backspace");
    await page.keyboard.type(", ");
    await page.keyboard.press("Control+Enter");
    await eventually(
      "the joined line on disk",
      async () => (await onDisk(keys.list)).description,
      (text) => text === "- first\n- second edited\n- third, after",
    );
  });

  test("what is pasted into a list item is as flat on screen as it is on disk", async () => {
    await openItem(page, keys.paste);
    await edit();
    const editor = surface(section());
    const items = (): Promise<string[]> => editor.locator("li").allInnerTexts();

    await pasteInto(editor.locator("li", { hasText: "second" }), {
      html: "<ul><li>: one<ol><li>two<ul><li>three</li></ul></li></ol></li><li>four</li></ul>",
    });
    await eventually(
      "the nested list's items",
      items,
      (texts) => texts.join("|") === "first|second: one|two|three|four|third",
    );
    assert.equal(await editor.locator("li ul, li ol").count(), 0);
    assert.equal(await editor.locator(":scope > ul").count(), 1, "in the one list");

    await pasteInto(editor.locator("li", { hasText: "first" }), { text: ": five\nsix\n\nseven" });
    await eventually(
      "an item for each pasted line",
      items,
      (texts) => texts.join("|") === "first: five|six|seven|second: one|two|three|four|third",
    );

    await pasteInto(editor.locator("li", { hasText: "third" }), {
      html: "<ol><li><p>: run</p><pre>npm i\nnpm test</pre><p>wait</p></li><li>done</li></ol>",
    });
    await eventually("the pasted code", () => editor.locator("pre").count(), (count) => count === 1);

    await page.keyboard.press("Control+Enter");
    await eventually(
      "the pasted text on disk",
      async () => (await onDisk(keys.paste)).description,
      (text) =>
        text ===
        "- first: five\n- six\n- seven\n- second: one\n- two\n- three\n- four\n- third: run\n\n" +
          "```\nnpm i\nnpm test\n```\n\n1. wait\n2. done",
    );
  });

  test("a pasted table is a line for each row, with a space between its cells", async () => {
    await openItem(page, keys.table);
    await edit();
    const editor = surface(section());
    const blocks = (): Promise<string[]> => editor.locator("p, h2").allInnerTexts();
    const pasted = (what: string, wanted: string[]): Promise<string[]> =>
      eventually(what, blocks, (texts) => JSON.stringify(texts) === JSON.stringify(wanted));

    // In a list each row is an item, as each pasted line is.
    await pasteInto(editor.locator("li", { hasText: "first" }), {
      html: "<table><tr><td>, A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>",
    });
    await pasted("an item for each row", ["first, A B", "C D", "last"]);
    assert.equal(await editor.locator("li").count(), 2);

    // Word's paragraph in every cell, bold kept; an empty cell and an empty row;
    // and a line break inside a cell.
    await pasteInto(editor.locator(":scope > p", { hasText: "last" }), {
      html:
        "<p>, one</p>\n<table>\n<thead><tr>\n<th>Name</th>\n<th>Age</th>\n</tr></thead>\n<tbody>" +
        "<tr><td><p>Ann</p></td><td><p><b>4</b>1</p></td></tr>\n<tr><td>&nbsp;</td><td></td></tr>" +
        "<tr><td>Bob<p></p>Roe</td><td></td><td>x<br>y</td></tr></tbody></table><p>end</p>",
    });
    await pasted("a line for each row", ["first, A B", "C D", "last, one", "Name Age", "Ann 41", "Bob Roe x\ny", "end"]);

    // A layout table: the cell with lines of its own keeps them.
    await pasteInto(editor.locator(":scope > p", { hasText: "end" }), {
      html:
        "<p>ing</p><table><tr><td>side</td><td><h2>Title</h2><p>text</p>" +
        "<table><tr><td>in</td><td>ner</td></tr></table></td><td>right</td></tr></table>",
    });
    const all = ["first, A B", "C D", "last, one", "Name Age", "Ann 41", "Bob Roe x\ny"];
    await pasted("the layout's own lines", [...all, "ending", "side", "Title", "text", "in ner", "right"]);

    await page.keyboard.press("Control+Enter");
    await eventually(
      "the pasted tables on disk",
      async () => (await onDisk(keys.table)).description,
      (text) =>
        text ===
        "- first, A B\n- C D\n\nlast, one\n\nName Age\n\nAnn **4**1\n\nBob Roe x\ny\n\nending\n\nside\n\n" +
          "## Title\n\ntext\n\nin ner\n\nright",
    );
  });

  test("bold and italic that pasted HTML sets by style are kept, and so is a style that turns them off", async () => {
    await openItem(page, keys.styled);
    await edit();
    const editor = surface(section());
    /** Pastes after the last paragraph's text, and waits for the file's words to be on screen. */
    const paste = async (html: string, last: string): Promise<void> => {
      await pasteInto(editor.locator(":scope > p").last(), { html });
      await eventually("the pasted text", () => editor.locator("p").last().innerText(), (text) => text === last);
    };

    // As Google Docs copies: all of it in a <b> that is not bold, each run a span.
    await paste(
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-0">' +
        '<p dir="ltr" style="line-height:1.38"><span style="font-weight:400;font-style:normal">, plain </span>' +
        '<span style="font-weight:700;font-style:normal">heavy</span><span style="font-weight:400"> </span>' +
        '<span style="font-weight:400;font-style:italic">slanted</span></p>\n' +
        '<h2 style="font-weight:700"><span style="font-weight:400">Title</span></h2>' +
        '<ul><li style="font-weight:400"><p><span style="font-weight:700;font-style:italic">both</span> item</p></li></ul>' +
        "<p><span>docs</span></p></b>",
      "docs",
    );

    // Turned off inside a tag and inside a style; the shorthand; and a heading,
    // which is not stressed for being heavy.
    await paste(
      "<p>: </p><p><strong>on <span style='font-weight: normal'>off</span> on</strong> " +
        "<em>on <span style='font-style:normal'>off</span></em></p>" +
        "<div style='font-weight:bold'>\n<p>all <span style='font-weight:400'>but</span> this</p>\n</div>" +
        "<h3 style='font-weight:600'>Heavy</h3>" +
        "<p style='font:italic bold 12px/1.5 Arial'>short</p><p>tags</p>",
      "tags",
    );

    // By the cell, by Word's paragraph in it, by the row, and off again.
    await paste(
      "<p>: </p><table>\n<tr>\n<th style='font-weight:700'>Name</th>\n<td><p style='font-style:italic'>Age</p></td>\n</tr>\n" +
        "<tr style='FONT-WEIGHT:BOLD'>\n<td>Ann</td>\n<td style='font-weight:400'>41</td>\n</tr>\n</table><p>end</p>",
      "end",
    );

    // Text that is both is both on screen. The file has one mark for a piece of
    // text, and keeps the bold.
    assert.deepEqual(await editor.locator("strong em, em strong").allInnerTexts(), ["both", "short"]);
    await page.keyboard.press("Control+Enter");
    await eventually(
      "the pasted styles on disk",
      async () => (await onDisk(keys.styled)).description,
      (text) =>
        text ===
        "start, plain **heavy** *slanted*\n\n## Title\n\n- **both** item\n\ndocs:\n\n" +
          "**on** off **on** *on* off\n\n**all** but **this**\n\n### Heavy\n\n**short**\n\ntags:\n\n" +
          "**Name** *Age*\n\n**Ann** 41\n\nend",
    );
  });

  test("a line break between pasted blocks adds no blank lines, and one inside a line is kept", async () => {
    await openItem(page, keys.breaks);
    await edit();
    const editor = surface(section());
    const paste = async (html: string, last: string): Promise<void> => {
      await pasteInto(editor.locator(":scope > p").last(), { html });
      await eventually("the pasted text", () => editor.locator("p").last().innerText(), (text) => text === last);
    };

    // Directly in the body: one, several with newlines around them, and one in a tag.
    await paste(
      "<p>, one</p><br><p>two</p>\n<br>\n<br>\n<h2>Three</h2><span><br></span><p>four</p>",
      "four",
    );
    // In the <b> Google Docs puts around a copy, with and without its style, and
    // the break a browser adds after it.
    await paste("<b><p>, five</p>\n<br><h2>Six</h2><br><br><p>seven</p></b>", "seven");
    await paste(
      '<b style="font-weight:normal;"><p><span style="font-weight:700">, eight</span></p>\n<br>\n<br><p>nine</p><br></b>' +
        '<br class="Apple-interchange-newline">',
      "nine",
    );
    // Between items, between the blocks of a quote and of a cell, and next to a table.
    await paste(
      "<p>: </p><ul><li>a</li><br><li>b</li></ul><br><blockquote><p>c</p><br><p>d</p></blockquote>" +
        "<br><table><tr><td><p>e</p><br><p>f</p></td></tr></table><br><p>ten</p>",
      "ten",
    );
    // The breaks that are lines: in a paragraph, an item, a cell and code, and in
    // text that is in no block, up to where a block starts.
    await paste(
      "<p>, g<br>h</p><ul><li>i<br>j</li></ul><table><tr><td>k<br>l</td><td>m</td></tr></table>" +
        "<pre>n<br><br>o</pre><br>p<br>q<br><p>end</p>",
      "end",
    );
    await paste("ing<br>loose", "ending\nloose");

    await page.keyboard.press("Control+Enter");
    await eventually(
      "the pasted line breaks on disk",
      async () => (await onDisk(keys.breaks)).description,
      (text) =>
        text ===
        "start, one\n\ntwo\n\n## Three\n\nfour**, five**\n\n## **Six**\n\n**seven, eight**\n\nnine:\n\n" +
          "- a\n- b\n\n> c\n> d\n\ne\n\nf\n\nten, g\nh\n\n- i j\n\nk\nl m\n\n" +
          "```\nn\n\no\n```\n\np\nq\n\nending\nloose",
    );
  });

  test("the comment box keeps a list typed around a Tab, across a change of item and a post", async () => {
    await openItem(page, keys.list);
    await typeListWithTab(commentEditorSurface(page), commentForm(page));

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
    assert.equal(comments[0].body, TYPED);
  });

  test("the New item dialog keeps a list typed around a Tab", async () => {
    await leave();
    await page.keyboard.press("n");
    const dialog = page.locator("form.modal");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator('label:has(> span:text-is("Summary")) input').fill("Made with a list");
    await typeListWithTab(surface(dialog), dialog);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    assert.equal((await createdNamed("Made with a list")).description, TYPED);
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
