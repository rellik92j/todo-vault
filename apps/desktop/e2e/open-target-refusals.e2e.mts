/**
 * Opening a link from the detail panel goes through core's `classifyOpen`
 * (TV-56), which refuses executables and unsafe schemes with the desktop's own
 * messages. Driven against the built app, so what this checks is the wiring:
 * the click reaches main's openTarget, main asks core, and core's reason lands
 * on the error banner word for word.
 *
 * The decisions themselves are unit-tested in core's open-target.test.ts.
 *
 * Every path here is under a folder that does not exist. A refusal is decided
 * before the file is looked at, so the refused cases never touch the disk, and
 * the allowed one stops at "is not on disk" instead of handing anything to the
 * OS. Nothing in this file can open or run a program, even if the check broke.
 *
 * The links are seeded from outside the app, which picks the change up from
 * disk, because adding them is not what is under test here.
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, openItem } from "./drive.mjs";

const NOWHERE = path.join(os.tmpdir(), "tv56-no-such-folder");

const LINKS = [
  { type: "file", target: path.join(NOWHERE, "evil.exe"), label: "Executable" },
  { type: "file", target: path.join(NOWHERE, "evil.exe."), label: "Executable with a trailing dot" },
  { type: "folder", target: path.join(NOWHERE, "Setup.BAT"), label: "Folder named like a script" },
  { type: "file", target: path.join(NOWHERE, "notes.txt"), label: "Missing notes" },
];

const DESCRIPTION = "Opens [an msdt link](ms-msdt:/id PCWDiagnostic) and [a broken one](not a url).";

async function clickLinkRow(page: Page, label: string): Promise<void> {
  await page
    .locator("aside.detail .link-row")
    .filter({ has: page.locator(".link-target", { hasText: label }) })
    .locator("button.link-btn")
    .first()
    .click();
}

async function bannerSays(page: Page, text: string): Promise<void> {
  const banner = page.locator(".banner.banner-warn");
  await eventually("the banner shows the refusal", () => banner.innerText().catch(() => ""), (t) =>
    t.includes(text),
  );
  assert.ok((await banner.innerText()).includes(text));
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await banner.waitFor({ state: "detached" });
}

describe("opening a link asks core whether it may be opened", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });

    const vault = await Vault.open(harness.vaultRoot);
    key = (
      await vault.createItem({ project: "ACME", summary: "Carries links nobody should run", description: DESCRIPTION })
    ).key;
    await vault.addLinks(key, LINKS);

    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
    await eventually(
      "every link row is shown",
      () => harness.page.locator("aside.detail .link-row").count(),
      (n) => n === LINKS.length,
    );
  });

  after(async () => {
    await harness.close();
  });

  test("an .exe file link is refused", async () => {
    await clickLinkRow(harness.page, "Executable");
    await bannerSays(harness.page, "Refusing to open evil.exe — a .exe file would run rather than open");
  });

  // New with TV-56, and intended: core strips the trailing dots and spaces
  // Windows ignores, so `evil.exe.` (which runs evil.exe) is refused too. The
  // desktop's own check read its extension as "." and let it through.
  test("an .exe file link with a trailing dot is refused (new behaviour)", async () => {
    await clickLinkRow(harness.page, "Executable with a trailing dot");
    await bannerSays(harness.page, "Refusing to open evil.exe. — a .exe file would run rather than open");
  });

  test("a folder link takes the same rule, case-insensitively", async () => {
    await clickLinkRow(harness.page, "Folder named like a script");
    await bannerSays(harness.page, "Refusing to open Setup.BAT — a .bat file would run rather than open");
  });

  test("a harmless file link passes the check and stops at the disk", async () => {
    await clickLinkRow(harness.page, "Missing notes");
    await bannerSays(harness.page, "notes.txt is not on disk");
  });

  test("a description link with a refused scheme is refused", async () => {
    await harness.page.locator("aside.detail .description a", { hasText: "an msdt link" }).click();
    await bannerSays(harness.page, "Refusing to open a ms-msdt: link");
  });

  test("a description link that is not a URL is refused", async () => {
    await harness.page.locator("aside.detail .description a", { hasText: "a broken one" }).click();
    await bannerSays(harness.page, "not a url is not a valid URL");
  });
});
