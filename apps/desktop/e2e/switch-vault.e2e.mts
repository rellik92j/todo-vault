/**
 * After a switch of vault, the window shows the vault that is open, and what
 * was begun in the first one never lands in the second (TV-128). Text that was
 * typed and not sent stays with the item and the vault it was typed in (TV-129).
 *
 * Every vault here has the same project and the same keys, since that is what
 * lets a write go astray without an error.
 *
 * The folder dialog is replaced by one that waits for `answerDialog`, and a
 * handler in main can be held, so each order of events is made rather than
 * hoped for. One app, with two new vaults for each scenario.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import type { VaultApi } from "../src/shared/api.js";
import { launchHarness, type Harness } from "./harness.mjs";
import { commentEditorSurface, commentForm, eventually, itemRow, openItem, readComments } from "./drive.mjs";

const execFileAsync = promisify(execFile);

/** What the mocks in the main process hang on to between calls. */
interface MainSide {
  answerDialog?: (root: string | null) => void;
  release?: () => void;
}

interface Bridge {
  vault: VaultApi;
}

const panel = (page: Page) => page.locator("aside.detail");
const switchButton = (page: Page) => page.getByRole("button", { name: "Switch", exact: true });
const toast = (page: Page) => page.locator(".toast");
const banner = (page: Page) => page.locator(".main > .banner-warn");
const shownRoot = (page: Page) => page.locator(".sidebar-foot .status-line").first().getAttribute("title");

const untilShown = (page: Page, root: string): Promise<unknown> =>
  eventually("the vault on screen", () => shownRoot(page), (seen) => seen === root);

const descriptionSection = (page: Page) =>
  panel(page).locator(".detail-section", { has: page.locator("h3", { hasText: "Description" }) });

const descriptionOf = async (root: string, key: string): Promise<string> =>
  (await Vault.open(root)).getItem(key).description.trim();

describe("a vault switch", { concurrency: 1 }, () => {
  let harness: Harness;
  /** The vault the scenario starts in, and the one it goes to. */
  let a: string;
  let b: string;
  let made = 0;

  async function makeVault(root: string, name: string): Promise<void> {
    await Vault.init(root);
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: root });
    await git("init", "-q");
    await git("config", "user.email", "e2e@example.invalid");
    await git("config", "user.name", "e2e");
    const vault = await Vault.open(root, { git: true });
    await vault.createProject({ key: "SW", name });
    for (const which of ["first", "second", "third"]) {
      await vault.createItem({ project: "SW", summary: `The ${which} of ${name}` });
    }
  }

  const answer = (root: string | null): Promise<void> =>
    harness.app.evaluate((_electron, picked) => {
      (globalThis as MainSide).answerDialog!(picked);
    }, root);

  /** Press Switch, which leaves the dialog up. */
  async function pressSwitch(): Promise<void> {
    await harness.app.evaluate(() => {
      delete (globalThis as MainSide).answerDialog;
    });
    await switchButton(harness.page).click();
    await eventually(
      "the folder dialog",
      () => harness.app.evaluate(() => (globalThis as MainSide).answerDialog !== undefined),
      Boolean,
    );
  }

  async function switchTo(root: string): Promise<void> {
    await pressSwitch();
    await answer(root);
    await untilShown(harness.page, root);
  }

  /**
   * Hold the next call to a channel until `release`: before it is handled, or
   * after, with only its reply held. With `refuse` the reply is that refusal,
   * and the call is never made. `skip` lets that many through first.
   * Electron has no public way to wrap a handler.
   */
  const hold = (channel: string, when: "before" | "after", { skip = 0, refuse = "" } = {}): Promise<void> =>
    harness.app.evaluate(
      ({ ipcMain }, { channel, when, skip, refuse }) => {
        type Handler = (...args: unknown[]) => unknown;
        const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
        const real = handlers.get(channel)!;
        const gate = new Promise<void>((resolve) => {
          (globalThis as MainSide).release = resolve;
        });
        let passed = 0;
        handlers.set(channel, async (...args) => {
          if (passed < skip) {
            passed += 1;
            return real(...args);
          }
          handlers.set(channel, real);
          if (refuse) {
            await gate;
            return { ok: false, message: refuse };
          }
          if (when === "before") await gate;
          const reply = await real(...args);
          if (when === "after") await gate;
          return reply;
        });
      },
      { channel, when, skip, refuse },
    );

  const release = (): Promise<void> => harness.app.evaluate(() => (globalThis as MainSide).release!());

  /** Type a description and leave its editor open. */
  async function typeDescription(key: string, text: string): Promise<void> {
    const { page } = harness;
    await openItem(page, key);
    await descriptionSection(page).locator("button.inline-empty").click();
    const surface = descriptionSection(page).locator(".rich-surface[contenteditable]");
    await surface.click();
    await surface.pressSequentially(text);
  }

  async function typeComment(text: string): Promise<void> {
    await commentEditorSurface(harness.page).click();
    await commentEditorSurface(harness.page).pressSequentially(text);
  }

  const commentText = async (): Promise<string> => (await commentEditorSurface(harness.page).innerText()).trim();

  const sendComment = (): Promise<void> =>
    commentForm(harness.page).getByRole("button", { name: "Comment", exact: true }).click();

  /** The next write goes to the vault on screen, and only there. */
  async function commentLandsIn(root: string, other: string): Promise<void> {
    const before = (await readComments(other, "SW-1")).length;
    await openItem(harness.page, "SW-1");
    await typeComment("Meant for the vault on screen");
    await sendComment();
    await eventually(
      "the comment on disk",
      async () => (await readComments(root, "SW-1")).map((c) => c.body.trim()),
      (bodies) => bodies.includes("Meant for the vault on screen"),
    );
    assert.equal((await readComments(other, "SW-1")).length, before, "nothing in the other vault");
  }

  const commentsOn = async (root: string): Promise<string[]> =>
    (await readComments(root, "SW-1")).map((c) => c.body.trim());

  async function toScratch(): Promise<void> {
    await harness.page.locator("section.sb-scratch .sb-more, section.sb-scratch .add-btn").first().waitFor();
    await harness.page.keyboard.press("6");
    await harness.page.locator(".scratch-page").waitFor();
  }

  const notesIn = async (root: string): Promise<string[]> =>
    (await (await Vault.open(root)).listScratch()).notes.map((n) => n.text);

  before(async () => {
    harness = await launchHarness();
    await harness.app.evaluate(({ BrowserWindow, dialog }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);
      dialog.showOpenDialog = (() =>
        new Promise((resolve) => {
          (globalThis as MainSide).answerDialog = (root) =>
            resolve(root === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [root] });
        })) as typeof dialog.showOpenDialog;
    });
  });

  beforeEach(async () => {
    made += 1;
    a = path.join(harness.stem, `home-${made}`);
    b = path.join(harness.stem, `work-${made}`);
    await makeVault(a, "Home");
    await makeVault(b, "Work");
    await harness.page.reload();
    await switchButton(harness.page).waitFor();
    await switchTo(a);
    await itemRow(harness.page, "SW-1").waitFor();
  });

  after(async () => {
    await harness.close();
  });

  test("a description saved by the click on Switch stays in its vault, and the window moves", async () => {
    await typeDescription("SW-1", "Written at home");
    await pressSwitch();
    await eventually("the save", () => descriptionOf(a, "SW-1"), (text) => text === "Written at home");
    // On screen too, so the reply is in before the dialog closes.
    await descriptionSection(harness.page).locator(".description", { hasText: "Written at home" }).waitFor();
    await answer(b);

    await untilShown(harness.page, b);
    assert.equal(await panel(harness.page).count(), 0, "the open item closes with its vault");
    assert.equal(await descriptionOf(b, "SW-1"), "");
    await commentLandsIn(b, a);
  });

  test("the same, with the reply to the save held until the other vault is up", async () => {
    await hold("vault:update-item", "after");
    await typeDescription("SW-1", "Written at home");
    await pressSwitch();
    await eventually("the save", () => descriptionOf(a, "SW-1"), (text) => text === "Written at home");
    await answer(b);
    await untilShown(harness.page, b);
    await release();

    await commentLandsIn(b, a);
    assert.equal(await shownRoot(harness.page), b);
    assert.equal(await descriptionOf(b, "SW-1"), "");
  });

  test("a change on disk while the dialog is up does not keep the window on the old vault", async () => {
    await pressSwitch();
    await (await Vault.open(a, { git: true })).createItem({ project: "SW", summary: "From elsewhere" });
    await itemRow(harness.page, "SW-4").waitFor();
    await answer(b);

    await untilShown(harness.page, b);
    await commentLandsIn(b, a);
  });

  test("a late change of the old vault never brings it back on screen", async () => {
    const { page, app } = harness;
    const stale = await page.evaluate(async () => {
      const result = await (window as unknown as Bridge).vault.getSnapshot();
      return result.ok ? result.value : null;
    });
    assert.equal(stale?.root, a);
    await switchTo(b);

    // Every vault the window shows from here on, however briefly.
    await page.evaluate(() => {
      const seen: string[] = ((window as unknown as { seenRoots: string[] }).seenRoots = []);
      new MutationObserver(() => {
        seen.push(document.querySelector(".sidebar-foot .status-line")?.getAttribute("title") ?? "");
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await app.evaluate(({ BrowserWindow }, snapshot) => {
      BrowserWindow.getAllWindows()[0].webContents.send("vault:changed", snapshot);
    }, stale);
    // Sent after it on the same channel, so once this shows, that was handled.
    await (await Vault.open(b, { git: true })).createItem({ project: "SW", summary: "From elsewhere" });
    await itemRow(page, "SW-4").waitFor();

    const seen = await page.evaluate(() => (window as unknown as { seenRoots: string[] }).seenRoots);
    assert.ok(seen.length > 0, "the recorder saw the later change");
    assert.deepEqual([...new Set(seen)], [b]);
  });

  test("a call made for the old vault is refused, and changes neither", async () => {
    const { page } = harness;
    await switchTo(b);
    const send = (root: string) =>
      page.evaluate(async (meant) => {
        const result = await (window as unknown as Bridge).vault.forVault!(meant).addComment("SW-1", "By hand");
        return { ok: result.ok, code: result.ok ? undefined : result.code };
      }, root);

    assert.deepEqual(await send(a), { ok: false, code: "other-vault" });
    assert.equal((await readComments(a, "SW-1")).length, 0);
    assert.equal((await readComments(b, "SW-1")).length, 0);
    assert.deepEqual(await send(b), { ok: true, code: undefined });
    assert.equal((await readComments(b, "SW-1")).length, 1);
  });

  test("a vault made from the dialog is shown, whatever the old one did meanwhile", async () => {
    const { page, app } = harness;
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({
        response: 0,
        checkboxChecked: false,
      })) as unknown as typeof dialog.showMessageBox;
    });
    const fresh = path.join(harness.stem, `fresh-${made}`);
    await fs.mkdir(fresh);

    await pressSwitch();
    await (await Vault.open(a, { git: true })).createItem({ project: "SW", summary: "From elsewhere" });
    await itemRow(page, "SW-4").waitFor();
    await answer(fresh);

    await untilShown(page, fresh);
    assert.equal(await page.locator("table.table tbody tr td.cell-key").count(), 0);
  });

  test("a vault that cannot be read leaves the old one open and on screen", async () => {
    const { page } = harness;
    await fs.rm(path.join(b, "scratch"), { recursive: true, force: true });
    await fs.writeFile(path.join(b, "scratch"), "not a folder");

    await pressSwitch();
    await answer(b);
    await banner(page).filter({ hasText: `${path.basename(a)} is still open.` }).waitFor();
    assert.match(await banner(page).innerText(), new RegExp(`${path.basename(b)} could not be opened`));

    assert.equal(await shownRoot(page), a);
    await openItem(page, "SW-1");
    await typeComment("Still at home");
    await sendComment();
    await eventually("the comment on disk", async () => (await readComments(a, "SW-1")).length, (n) => n === 1);
    const other = await fs.readdir(path.join(b, "items"), { recursive: true });
    const twin = other.find((file) => file.includes("SW-1"));
    assert.ok(twin, "the case under test: the other vault has the same key");
    assert.doesNotMatch(await fs.readFile(path.join(b, "items", twin), "utf8"), /Still at home/);
  });

  test("ticked rows, filters and an Undo stay behind, and the tab does not", async () => {
    const { page } = harness;
    await itemRow(page, "SW-3").click();
    await panel(page).getByRole("button", { name: "Delete", exact: true }).click();
    await toast(page).getByRole("button", { name: "Undo" }).waitFor();
    await itemRow(page, "SW-1").locator("input[type=checkbox]").check();
    await page.locator(".bulk-bar").waitFor();
    await switchTo(b);

    await itemRow(page, "SW-3").waitFor();
    assert.equal(await page.locator(".bulk-bar").count(), 0);
    assert.equal(await itemRow(page, "SW-1").locator("input[type=checkbox]").isChecked(), false);
    assert.equal(await toast(page).count(), 0);

    await page.getByRole("tab", { name: "Board" }).click();
    await page.getByRole("checkbox", { name: "Hide closed" }).uncheck();
    await page.getByPlaceholder("Filter this view… (/)").fill("nothing like this");
    await switchTo(a);
    assert.equal(await page.getByRole("tab", { name: "Board" }).getAttribute("aria-selected"), "true");
    assert.equal(await page.getByRole("checkbox", { name: "Hide closed" }).isChecked(), true);
    assert.equal(await page.getByPlaceholder("Filter this view… (/)").inputValue(), "");
    await page.getByRole("tab", { name: "Backlog" }).click();
  });

  test("an unsent comment waits in its own vault, and the window says so", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("Half a thought");
    await switchTo(b);

    await toast(page)
      .getByText(`Your unsent comment on SW-1 is kept with ${path.basename(a)} until you close the app.`)
      .waitFor();
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "");
    await typeComment("A thought for work");
    await sendComment();
    await eventually("the comment on disk", async () => (await readComments(b, "SW-1")).length, (n) => n === 1);

    await switchTo(a);
    // The comment sent above counts as unsent until its reply is in.
    await eventually("no notice in the vault that has the text", () => toast(page).count(), (n) => n === 0);
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "Half a thought");
    await sendComment();
    await eventually(
      "the comment on disk",
      async () => (await readComments(a, "SW-1")).map((c) => c.body.trim()),
      (bodies) => bodies.join() === "Half a thought",
    );
    assert.deepEqual((await readComments(b, "SW-1")).map((c) => c.body.trim()), ["A thought for work"]);
  });

  test("an unsent comment does not follow the panel to the next item, and closing drops it", async () => {
    const { page } = harness;
    const shows = (key: string) =>
      panel(page).locator(`.detail-head .cell-key:text-is(${JSON.stringify(key)})`).waitFor();
    await openItem(page, "SW-1");
    await typeComment("Half a thought");
    await page.keyboard.press("Escape");
    await page.keyboard.press("j");
    await shows("SW-2");
    assert.equal(await commentText(), "");
    await page.keyboard.press("k");
    await shows("SW-1");
    assert.equal(await commentText(), "Half a thought");

    await panel(page).getByRole("button", { name: "Close", exact: true }).click();
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "");
  });

  test("a description that comes too late is refused, and its text is kept to save again", async () => {
    const { page } = harness;
    await hold("vault:update-item", "before");
    await typeDescription("SW-1", "Written at home");
    await pressSwitch();
    await answer(b);
    await untilShown(page, b);
    await release();

    await banner(page).filter({ hasText: "Nothing was changed." }).waitFor();
    await toast(page).getByText("Your unsaved description of SW-1 is kept with").waitFor();
    assert.equal(await descriptionOf(a, "SW-1"), "");
    assert.equal(await descriptionOf(b, "SW-1"), "");

    await switchTo(a);
    await openItem(page, "SW-1");
    const kept = panel(page).locator(".description-refused");
    assert.equal(await kept.locator("pre").innerText(), "Written at home");
    await kept.getByRole("button", { name: "Save it now" }).click();
    await eventually("the save", () => descriptionOf(a, "SW-1"), (text) => text === "Written at home");
    await kept.waitFor({ state: "detached" });
  });

  test("a kept description says so before it replaces a newer one", async () => {
    const { page } = harness;
    await hold("vault:update-item", "before");
    await typeDescription("SW-1", "Written at home");
    await switchTo(b);
    await release();
    await toast(page).getByText("Your unsaved description of SW-1 is kept with").waitFor();
    await (await Vault.open(a, { git: true })).updateItem("SW-1", { description: "Newer, by an agent" });

    await switchTo(a);
    await openItem(page, "SW-1");
    const kept = panel(page).locator(".description-refused");
    await kept.getByText("the description above has changed since").waitFor();
    assert.equal(await kept.getByRole("button", { name: "Save it now" }).count(), 0);
    assert.equal(await descriptionOf(a, "SW-1"), "Newer, by an agent");
    await kept.getByRole("button", { name: "Replace the description with this" }).click();
    await eventually("the save", () => descriptionOf(a, "SW-1"), (text) => text === "Written at home");
    await kept.waitFor({ state: "detached" });
  });

  test("a kept edit of a note does not replace a newer one until told to", async () => {
    const { page } = harness;
    const note = await (await Vault.open(a, { git: true })).addScratch("As it was");
    const card = page.locator(`.scratch-card[data-note-id="${note.id}"]`);
    const editor = page.getByRole("textbox", { name: "Edit scratch note" });
    await toScratch();
    await hold("scratch:update", "before");
    await card.dblclick();
    await editor.fill("Typed at home");
    await switchTo(b);
    await release();
    await toast(page).getByText("Your change to a scratch note is kept with").waitFor();
    await (await Vault.open(a, { git: true })).updateScratch(note.id, "Newer, by an agent");
    await (await Vault.open(a, { git: true })).addScratch("Another note");

    await switchTo(a);
    await editor.waitFor();
    await page.locator(".scratch-gone pre", { hasText: "Newer, by an agent" }).waitFor();
    // Leaves the box, which is what saved it over the newer text.
    await page.locator(".capture textarea").click();
    // And a second edit does not push the first one out.
    await page.locator(".scratch-card", { hasText: "Another note" }).dblclick();
    assert.equal(await editor.count(), 1);
    assert.equal(await editor.inputValue(), "Typed at home");
    assert.deepEqual((await notesIn(a)).sort(), ["Another note", "Newer, by an agent"]);

    await page.getByRole("button", { name: "Replace it with your text" }).click();
    await editor.waitFor({ state: "detached" });
    assert.deepEqual((await notesIn(a)).sort(), ["Another note", "Typed at home"]);
  });

  test("a pasted list split during a switch leaves only the lines not added yet", async () => {
    const { page } = harness;
    const box = page.locator(".capture textarea");
    const lines = ["one", "two", "three", "four", "five", "six"];
    await toScratch();
    // Not the clipboard, which is the machine's. The event raises the question
    // and the text follows it into the box, as in a real paste.
    await box.evaluate((el, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
    }, `${lines.join("\n")}\n`);
    await box.fill(`${lines.join("\n")}\nmy own words`);
    await hold("scratch:add", "before", { skip: 2 });
    await page.getByRole("button", { name: "Add as 6 notes" }).click();
    await eventually("the first two", () => notesIn(a), (notes) => notes.length === 2);
    await switchTo(b);
    await release();

    await banner(page)
      .getByText(`2 of the 6 pasted lines were added to ${path.basename(a)} before another vault was opened.`)
      .waitFor();
    assert.doesNotMatch(await banner(page).innerText(), /Nothing was changed/);
    assert.deepEqual(await notesIn(b), []);
    await switchTo(a);
    assert.equal(await box.inputValue(), [...lines.slice(0, 4), "my own words"].join("\n"));
    assert.deepEqual(await notesIn(a), ["five", "six"]);
  });

  /** Neither vault can be read, so the window has nothing open. */
  async function failToOpenEither(): Promise<void> {
    const breakScratch = async (root: string): Promise<void> => {
      await fs.rm(path.join(root, "scratch"), { recursive: true, force: true });
      await fs.writeFile(path.join(root, "scratch"), "not a folder");
    };
    await breakScratch(b);
    await pressSwitch();
    await breakScratch(a);
    await answer(b);
    await harness.page.locator(".welcome").getByText("could not be opened again either").waitFor();
  }

  /** The old one can be read again, and the window goes back to it by itself. */
  async function mendOld(): Promise<void> {
    await fs.rm(path.join(a, "scratch"));
    await (await Vault.open(a, { git: true })).createItem({ project: "SW", summary: "From elsewhere" });
    await untilShown(harness.page, a);
    await itemRow(harness.page, "SW-4").waitFor();
  }

  test("when the old vault can be read again, the error no longer says it cannot", async () => {
    await failToOpenEither();
    await mendOld();
    const said = await banner(harness.page).innerText();
    assert.match(said, new RegExp(`${path.basename(b)} could not be opened: .*${path.basename(a)} is still open\\.`));
    assert.doesNotMatch(said, /either|Choose a folder/);
  });

  test("a refused comment is still said once the old vault can be read again", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("Not posted");
    await hold("vault:add-comment", "before", { refuse: "The vault is locked." });
    await sendComment();
    await failToOpenEither();
    await release();
    await page.locator(".welcome").getByText("The vault is locked.").waitFor();

    await mendOld();
    assert.match(await banner(page).innerText(), /The vault is locked\./);
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "Not posted");
  });

  test("typing goes on in the box when the comment before it is refused", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("First");
    await hold("vault:add-comment", "before", { refuse: "The vault is locked." });
    await sendComment();
    await eventually("the box to empty", commentText, (text) => text === "");
    await typeComment("abc");
    // Where each key lands from here on, and what has the focus each time the box
    // is rebuilt. Outside the box a bare `e` or `x` is a shortcut.
    await page.evaluate(() => {
      const strays: string[] = ((window as unknown as { strays: string[] }).strays = []);
      const box = ".comment-form .rich-surface";
      window.addEventListener(
        "keydown",
        (e) => {
          if (!(e.target as Element).closest(box)) strays.push(`key ${e.key}`);
        },
        true,
      );
      // Told before the browser can deliver another key, so a box that gets its
      // focus only on the next frame is seen without it.
      new MutationObserver(() => {
        if (!document.activeElement?.closest(box)) strays.push("focus");
      }).observe(document.querySelector(".comment-form")!, { childList: true, subtree: true });
    });
    const typing = page.keyboard.type(" def x2 more", { delay: 60 });
    await release();
    await typing;
    await banner(page).filter({ hasText: "The vault is locked." }).waitFor();

    assert.deepEqual(await page.evaluate(() => (window as unknown as { strays: string[] }).strays), []);
    assert.match(await commentText(), /^First\s+abc def x2 more$/);
    assert.equal((await Vault.open(a)).getItem("SW-1").summary, "The first of Home");
  });

  test("a comment refused while the focus is elsewhere does not take it", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("First");
    await hold("vault:add-comment", "before", { refuse: "The vault is locked." });
    await sendComment();
    await eventually("the box to empty", commentText, (text) => text === "");
    const filter = page.getByPlaceholder("Filter this view… (/)");
    await filter.focus();
    await release();
    await eventually("the comment to be back", commentText, (text) => text === "First");
    assert.equal(await filter.evaluate((el) => el === document.activeElement), true);
  });

  test("the item opened after a refused comment does not take the focus into its box", async () => {
    const { page } = harness;
    const open = () => panel(page).locator(".detail-head .cell-key").innerText();
    await openItem(page, "SW-1");
    await typeComment("First");
    await hold("vault:add-comment", "before", { refuse: "The vault is locked." });
    await sendComment();
    await eventually("the box to empty", commentText, (text) => text === "");
    await typeComment("abc");
    await release();
    await eventually("the comment to be back", commentText, (text) => /^First\s+abc$/.test(text));

    await page.keyboard.press("Escape");
    await page.keyboard.press("j");
    await eventually("the second item", open, (key) => key === "SW-2");
    await page.keyboard.press("j");
    await eventually("the third item", open, (key) => key === "SW-3");
    assert.equal(await commentText(), "");
  });

  test("a description changed before its save was refused says so", async () => {
    const { page } = harness;
    await (await Vault.open(a, { git: true })).updateItem("SW-1", { description: "D zero", summary: "Before" });
    await itemRow(page, "SW-1").filter({ hasText: "Before" }).waitFor();
    await openItem(page, "SW-1");
    await descriptionSection(page).locator(".description", { hasText: "D zero" }).click();
    const surface = descriptionSection(page).locator(".rich-surface[contenteditable]");
    await surface.press("Control+End");
    await surface.pressSequentially(" and mine");
    await hold("vault:update-item", "before", { refuse: "The vault is locked." });
    await surface.press("Control+Enter");
    await (await Vault.open(a, { git: true })).updateItem("SW-1", { description: "D one", summary: "After" });
    await itemRow(page, "SW-1").filter({ hasText: "After" }).waitFor();
    await release();

    const kept = panel(page).locator(".description-refused");
    await kept.getByText("the description above has changed since").waitFor();
    await kept.getByRole("button", { name: "Replace the description with this" }).waitFor();
    assert.equal(await kept.locator("pre").innerText(), "D zero and mine");
    assert.equal(await descriptionOf(a, "SW-1"), "D one");
  });

  for (const source of [false, true]) {
    test(`a switch does not save an open ${source ? "markdown box" : "rich editor"} over a change`, async () => {
      const { page } = harness;
      const change = async (key: string, description: string, summary: string) => {
        await (await Vault.open(a, { git: true })).updateItem(key, { description, summary });
        await itemRow(page, key).filter({ hasText: summary }).waitFor();
      };
      const openEditor = async (key: string): Promise<void> => {
        await openItem(page, key);
        if (source) await descriptionSection(page).getByRole("button", { name: "source", exact: true }).click();
        await descriptionSection(page).getByRole("button", { name: "edit", exact: true }).click();
        await descriptionSection(page).locator(source ? "textarea" : ".rich-surface[contenteditable]").click();
        await page.keyboard.press("Control+End");
        await page.waitForTimeout(150);
      };
      await change("SW-1", "D zero", "Typed in");
      await change("SW-2", "D zero", "Only opened");

      // Nothing typed: nothing to write, and nothing to say.
      await openEditor("SW-2");
      await change("SW-2", "D one", "Changed, two");
      await switchTo(b);
      assert.equal(await descriptionOf(a, "SW-2"), "D one");
      assert.equal(await toast(page).getByText("is kept with").count(), 0);

      await switchTo(a);
      await openEditor("SW-1");
      await page.keyboard.type(" and mine");
      await change("SW-1", "D one", "Changed, one");
      await switchTo(b);
      await toast(page).getByText("Your unsaved description of SW-1 is kept with").waitFor();
      await openItem(page, "SW-1");
      assert.equal(await panel(page).locator(".description-refused").count(), 0);
      assert.equal(await descriptionOf(b, "SW-1"), "");

      await switchTo(a);
      await openItem(page, "SW-1");
      const kept = panel(page).locator(".description-refused");
      await kept.getByText("the description above has changed since").waitFor();
      assert.equal(await kept.locator("pre").innerText(), "D zero and mine");
      assert.equal(await descriptionOf(a, "SW-1"), "D one");
    });
  }

  test("what is typed while a comment is being posted is the next comment", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("The first");
    await hold("vault:add-comment", "after");
    await sendComment();
    await eventually("the comment on disk", () => commentsOn(a), (bodies) => bodies.length === 1);
    await eventually("the box to empty", commentText, (text) => text === "");
    await typeComment("The second");
    await release();

    await panel(page).locator(".comment-body", { hasText: "The first" }).waitFor();
    // The reply is in once a later call has been answered.
    await panel(page).locator(".detail-head select").first().selectOption("bug");
    await eventually(
      "the later write",
      async () => (await Vault.open(a)).getItem("SW-1").type,
      (type) => type === "bug",
    );
    assert.equal(await commentText(), "The second");
    await sendComment();
    await eventually("both", () => commentsOn(a), (bodies) => bodies.join() === "The first,The second");
  });

  test("a posted comment is not offered again to someone who comes back before the reply", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("Only once");
    await hold("vault:add-comment", "after");
    await sendComment();
    await eventually("the comment on disk", () => commentsOn(a), (bodies) => bodies.length === 1);
    await switchTo(b);
    await switchTo(a);
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "");
    await typeComment("Something else");
    await release();
    await switchTo(b);
    await switchTo(a);
    await openItem(page, "SW-1");
    assert.equal(await commentText(), "Something else");
    assert.deepEqual(await commentsOn(a), ["Only once"]);
  });

  test("a comment that is refused goes back in its box, before what was typed since", async () => {
    const { page } = harness;
    await openItem(page, "SW-1");
    await typeComment("The first");
    await hold("vault:add-comment", "before");
    await sendComment();
    await eventually("the box to empty", commentText, (text) => text === "");
    await typeComment("The second");
    await switchTo(b);
    await release();
    await banner(page).filter({ hasText: "Nothing was changed." }).waitFor();

    await switchTo(a);
    await openItem(page, "SW-1");
    assert.match(await commentText(), /^The first\s+The second$/);
    assert.deepEqual([...(await commentsOn(a)), ...(await commentsOn(b))], []);
  });

  test("the window can be used once the other vault shows, even if the reply never comes", async () => {
    const { page } = harness;
    await hold("vault:choose", "after");
    await pressSwitch();
    await answer(b);
    const inert = () => page.locator(".app").evaluate((el) => (el as HTMLElement).inert);
    // Nothing has said that the other vault is open yet.
    assert.equal(await inert(), true);
    // Edited until the watcher of the new vault is up to report it.
    let n = 0;
    await eventually(
      "the vault on screen",
      async () => {
        n += 1;
        await (await Vault.open(b, { git: true })).updateItem("SW-3", { summary: `Seen ${n}` });
        return shownRoot(page);
      },
      (seen) => seen === b,
      { interval: 500 },
    );
    await eventually("the window to be handed back", inert, (is) => !is);
    await commentLandsIn(b, a);
    await switchTo(a);
    await release();
    await commentLandsIn(a, b);
    assert.equal(await shownRoot(page), a);
  });
});
