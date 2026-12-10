/**
 * A drop whose File has no path on disk (an image dragged from a browser)
 * links nothing and says so, rather than linking the app's launch folder.
 *
 * Electron's `webUtils.getPathForFile` returns '' for a File made in the page,
 * which is exactly what a browser image drag looks like to the renderer, so
 * the drop here is a synthetic File in a real DataTransfer. The blank-path
 * handling itself is unit-tested in test/attach-paths.test.ts; what only the
 * built app shows is the preload round trip and the note.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { eventually, itemRow, openItem } from "./drive.mjs";

describe("a drop with no file path", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;

  before(async () => {
    harness = await launchHarness();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible" });
    const vault = await Vault.open(harness.vaultRoot);
    key = (await vault.createItem({ project: "ACME", summary: "Receives a browser image" })).key;
    await itemRow(harness.page, key).waitFor({ state: "visible" });
    await openItem(harness.page, key);
  });

  after(async () => {
    await harness.close();
  });

  test("adds no link and the drop note says so", async () => {
    await harness.page.locator("aside.detail").evaluate((panel) => {
      const data = new DataTransfer();
      data.items.add(new File(["not on disk"], "from-browser.png", { type: "image/png" }));
      panel.dispatchEvent(
        new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }),
      );
    });

    const note = harness.page.locator("aside.detail .drop-note");
    await note.waitFor({ state: "visible" });
    const text = (await note.textContent()) ?? "";
    assert.match(text, /1 dropped item had no file on disk and was not attached/);

    // Settled: give the write a moment to have happened if it were going to.
    await eventually(
      "the vault has been read back",
      async () => (await Vault.open(harness.vaultRoot)).getItem(key),
      (item) => item.key === key,
    );
    const item = (await Vault.open(harness.vaultRoot)).getItem(key);
    assert.deepEqual(item.links, []);
    assert.deepEqual(item.attachments, []);
  });
});
