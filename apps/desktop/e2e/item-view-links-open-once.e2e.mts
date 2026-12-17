/**
 * Every link in the item view opens through main's `openTarget`, once, and
 * never as a new-window request (TV-45).
 *
 * Before this, a url link row was a bare `target="_blank"` anchor whose only
 * scheme check was main's `setWindowOpenHandler`, and a description link
 * cancelled its default but let the click bubble on to any anchor handler a
 * host added. Both now cancel, stop the click, and call `openTarget`, where
 * core's `classifyOpen` decides.
 *
 * How it is observed, without a browser ever opening:
 * - `shell.openExternal` in main is replaced by a recorder, so an allowed
 *   `openTarget` call shows up as one recorded URL and nothing is launched.
 * - The window's open handler is replaced by one that records and denies, so
 *   a click that fell through to a new-window request would show up there.
 *   The app's own handler is not under test; it is unchanged.
 * - A bubbling click listener on the renderer's document stands in for a
 *   host's anchor handler. A click that reached it would open twice there.
 *
 * Every URL is under example.com and none is ever fetched.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, openItem, stays } from "./drive.mjs";

const DESCRIPTION_URL = "https://example.com/tv45/description";
const ROW_URL = "https://example.com/tv45/row";

const DESCRIPTION = `Read [the description link](${DESCRIPTION_URL}) first.`;

const LINKS = [
  { type: "url", target: ROW_URL, label: "Allowed row" },
  { type: "url", target: "javascript:alert(1)", label: "Script row" },
  { type: "url", target: "file:///C:/Windows/notepad.exe", label: "File-scheme row" },
];

interface Seen {
  opened: string[];
  windowOpens: string[];
  bubbled: number;
}

/** Installs the three recorders. Run once, after the window exists. */
async function installRecorders(harness: Harness): Promise<void> {
  await harness.app.evaluate(({ shell, BrowserWindow }) => {
    const g = globalThis as unknown as { tv45Opened: string[]; tv45WindowOpens: string[] };
    g.tv45Opened = [];
    g.tv45WindowOpens = [];
    shell.openExternal = async (url: string) => {
      g.tv45Opened.push(url);
    };
    BrowserWindow.getAllWindows()[0]!.webContents.setWindowOpenHandler(({ url }) => {
      g.tv45WindowOpens.push(url);
      return { action: "deny" };
    });
  });
  await harness.page.evaluate(() => {
    const g = globalThis as unknown as { tv45Bubbled: number };
    g.tv45Bubbled = 0;
    // No named function in here: tsx's keepNames would wrap it in a `__name`
    // call, which does not exist in the page.
    for (const type of ["click", "auxclick"]) {
      document.addEventListener(type, (event) => {
        if ((event.target as Element | null)?.closest?.("aside.detail")) g.tv45Bubbled += 1;
      });
    }
  });
}

async function seen(harness: Harness): Promise<Seen> {
  const main = await harness.app.evaluate(() => {
    const g = globalThis as unknown as { tv45Opened: string[]; tv45WindowOpens: string[] };
    return { opened: [...g.tv45Opened], windowOpens: [...g.tv45WindowOpens] };
  });
  const bubbled = await harness.page.evaluate(
    () => (globalThis as unknown as { tv45Bubbled: number }).tv45Bubbled,
  );
  return { ...main, bubbled };
}

async function reset(harness: Harness): Promise<void> {
  await harness.app.evaluate(() => {
    const g = globalThis as unknown as { tv45Opened: string[]; tv45WindowOpens: string[] };
    g.tv45Opened.length = 0;
    g.tv45WindowOpens.length = 0;
  });
  await harness.page.evaluate(() => {
    (globalThis as unknown as { tv45Bubbled: number }).tv45Bubbled = 0;
  });
}

function rowAnchor(page: Page, label: string): Locator {
  return page
    .locator("aside.detail .link-row")
    .filter({ has: page.locator(".link-target", { hasText: label }) })
    .locator("a.link-btn");
}

function descriptionAnchor(page: Page): Locator {
  return page.locator("aside.detail .description a", { hasText: "the description link" });
}

/** One allowed open: exactly one openTarget, no new window, nothing bubbled. */
async function opensOnce(harness: Harness, url: string): Promise<void> {
  await eventually("openTarget handed the URL to the shell", () => seen(harness), (s) => s.opened.length > 0);
  await stays("what the click produced", () => seen(harness), { opened: [url], windowOpens: [], bubbled: 0 });
}

/** Waits for the refusal, checks nothing else happened, then dismisses it. */
async function refused(harness: Harness, text: string): Promise<void> {
  const page = harness.page;
  const banner = page.locator(".banner.banner-warn");
  await eventually("the banner shows the refusal", () => banner.innerText().catch(() => ""), (t) =>
    t.includes(text),
  );
  assert.deepEqual(await seen(harness), { opened: [], windowOpens: [], bubbled: 0 });
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await banner.waitFor({ state: "detached" });
}

describe("links in the item view open through openTarget, once", { concurrency: 1 }, () => {
  let harness: Harness;

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });

    const vault = await Vault.open(harness.vaultRoot);
    const key = (
      await vault.createItem({ project: "ACME", summary: "Carries every kind of url link", description: DESCRIPTION })
    ).key;
    await vault.addLinks(key, LINKS);

    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
    await eventually(
      "every link row is shown",
      () => harness.page.locator("aside.detail .link-row").count(),
      (n) => n === LINKS.length,
    );
    await installRecorders(harness);
  });

  after(async () => {
    await harness.close();
  });

  // The positive control for `bubbled`: a click elsewhere in the panel does
  // reach the document listener, so a zero below means the link stopped it.
  test("a click on plain panel text reaches the host's listener", async () => {
    await reset(harness);
    await harness.page.locator("aside.detail .link-row .link-type").first().click();
    await eventually("the click bubbled to the document", () => seen(harness), (s) => s.bubbled === 1);
  });

  test("a description link opens once, through openTarget", async () => {
    await reset(harness);
    await descriptionAnchor(harness.page).click();
    await opensOnce(harness, DESCRIPTION_URL);
  });

  test("a url link row opens once, through openTarget", async () => {
    await reset(harness);
    await rowAnchor(harness.page, "Allowed row").click();
    await opensOnce(harness, ROW_URL);
  });

  test("a middle-click on a url link row opens once, through openTarget", async () => {
    await reset(harness);
    await rowAnchor(harness.page, "Allowed row").click({ button: "middle" });
    await opensOnce(harness, ROW_URL);
  });

  test("a middle-click on a description link opens once, through openTarget", async () => {
    await reset(harness);
    await descriptionAnchor(harness.page).click({ button: "middle" });
    await opensOnce(harness, DESCRIPTION_URL);
  });

  test("a javascript: url link row is refused by openTarget", async () => {
    await reset(harness);
    await rowAnchor(harness.page, "Script row").click();
    await refused(harness, "Refusing to open a javascript: link");
  });

  test("a file: url link row is refused by openTarget", async () => {
    await reset(harness);
    await rowAnchor(harness.page, "File-scheme row").click();
    await refused(harness, "Refusing to open a file: link");
  });
});
