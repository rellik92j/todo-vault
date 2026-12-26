/**
 * A history on screen shows a change whose commit lands after the app has read
 * the log (TV-126). Another process writes its files first and commits them
 * afterwards, and nothing watches `.git`.
 *
 * The commit is held back with `.git/index.lock`, as another git at work would:
 * core waits up to 3 s for it, and commits when it goes. Each case checks that
 * the window showed the change while the lock was still held, since otherwise the
 * commit was in time and nothing was tested.
 *
 * The app's `vault:get-history` handler is wrapped to record what is asked, for
 * the cases about what must not be read. A look for a commit asks for one entry
 * (`limit: 1`), which nothing else does.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import type { Page } from "playwright-core";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import { commentEditorSurface, eventually, stays } from "./drive.mjs";

/** How long a commit is held back: past the first look, and inside core's wait. */
const HELD_MS = 2_000;
/** Longer than the wait for the last look, so a stretch this long without one means they are over. */
const LOOKS_OVER_MS = 5_000;

interface Read {
  key?: string;
  limit?: number;
  at: number;
}
interface Control {
  reads: Read[];
  /** Snapshots main has pushed. */
  pushes: number;
  /** While set, a push waits in `waiting` instead, the newest one only. */
  holdPushes: boolean;
  waiting: unknown[] | null;
  /** The window's own `send`, for letting the held push go. */
  send: (channel: string, ...args: unknown[]) => void;
}
type WithControl = typeof globalThis & { lateCommit: Control };

const panel = (page: Page) => page.locator("aside.detail");
const content = (page: Page) => page.locator(".content");
const card = (page: Page, key: string) => page.locator(`.board [data-item-key="${key}"]`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a commit that lands late reaches the history on screen", { concurrency: 1 }, () => {
  let harness: Harness;
  /** Another process's view of the vault. It commits, as the app does. */
  let elsewhere: Vault;
  /** This scenario's project, and its three unranked `todo` items in key order. */
  let project: string;
  let keys: string[] = [];
  let made = 0;

  const control = () =>
    harness.app.evaluate(() => {
      const { reads, pushes, waiting } = (globalThis as WithControl).lateCommit;
      return { reads, pushes, waiting: waiting as unknown };
    });
  const looks = async () => (await control()).reads.filter((read) => read.limit === 1).length;
  /** Every read but the looks. */
  const readsOfHistory = async () =>
    (await control()).reads.filter((read) => read.limit !== 1).map((read) => read.key ?? "whole vault");
  const forget = () =>
    harness.app.evaluate(() => {
      const control = (globalThis as WithControl).lateCommit;
      control.reads.length = 0;
      control.pushes = 0;
    });
  /** Waits until the looks have run and are over, by what was asked and not by a fixed time. */
  const looksOver = async () => {
    await eventually("the looks have run", looks, (n) => n >= 2, { timeout: 20_000 });
    await eventually(
      "the looks are over",
      async () => Date.now() - (await control()).reads.at(-1)!.at,
      (quiet) => quiet > LOOKS_OVER_MS,
      { timeout: 30_000 },
    );
  };

  const head = async () => (await elsewhere.gitStatus()).lastCommit?.hash;
  const newestShown = (where: ReturnType<typeof panel>) => where.locator(".history-hash").first().innerText();

  /** Makes `write` with its commit held back, until the window shows it and a bit longer. */
  async function withCommitHeld(write: () => Promise<unknown>, shown: () => Promise<unknown>): Promise<void> {
    const lock = path.join(harness.vaultRoot, ".git", "index.lock");
    const before = await head();
    await fs.writeFile(lock, "", { flag: "wx" });
    const release = Date.now() + HELD_MS;
    let written: Promise<unknown> | undefined;
    try {
      written = write();
      await shown();
      await fs.access(lock);
      assert.equal(await head(), before, "the case under test: on screen, and not committed yet");
      await sleep(Math.max(0, release - Date.now()));
    } finally {
      await fs.rm(lock, { force: true });
      await written;
    }
    assert.notEqual(await head(), before, "the commit landed once the lock was gone");
  }

  const openCard = async (key: string) => {
    await card(harness.page, key).click();
    await panel(harness.page).locator(`.detail-head .cell-key:text-is("${key}")`).waitFor();
  };
  const showHistory = async () => {
    await panel(harness.page).getByRole("button", { name: "show", exact: true }).click();
    await panel(harness.page).locator(".history-entry").first().waitFor();
  };
  const historyShows = async (where: ReturnType<typeof panel>, hash: string | undefined) => {
    assert.ok(hash, "a commit to look for");
    await eventually("the history shows the newest commit", () => newestShown(where), (text) => text.startsWith(hash));
  };

  before(async () => {
    harness = await launchHarness();
    await harness.app.evaluate(({ BrowserWindow, ipcMain }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setSize(1600, 1000);

      const send = win.webContents.send.bind(win.webContents);
      const control: Control = {
        reads: [],
        pushes: 0,
        holdPushes: false,
        waiting: null,
        send,
      };
      (globalThis as WithControl).lateCommit = control;
      win.webContents.send = (channel: string, ...args: unknown[]) => {
        if (channel !== "vault:changed") return send(channel, ...args);
        control.pushes += 1;
        if (control.holdPushes) control.waiting = args;
        else send(channel, ...args);
      };

      // Electron has no public way to wrap a handler.
      type Handler = (...args: unknown[]) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const read = handlers.get("vault:get-history")!;
      handlers.set("vault:get-history", (...args) => {
        const query = args.at(-1) as { key?: string; limit?: number };
        control.reads.push({ key: query.key, limit: query.limit, at: Date.now() });
        return read(...args);
      });
    });

    elsewhere = await Vault.open(harness.vaultRoot, { git: true });
  });

  beforeEach(async () => {
    const { page } = harness;
    made += 1;
    project = `LATE${made}`;
    await elsewhere.createProject({ key: project, name: `Late ${made}` });
    keys = [];
    for (const name of ["first", "second", "third"]) {
      keys.push((await elsewhere.createItem({ project, summary: `The ${name} card` })).key);
    }
    await page.reload();
    await page.getByRole("tab", { name: "Board" }).click();
    await page.locator(`[title^="Late ${made} — "]`).click();
    for (const key of keys) await card(page, key).waitFor();
    await forget();
  });

  after(async () => {
    await harness.close();
  });

  test("item panel: a comment on the open item", async () => {
    const { page } = harness;
    const [first] = keys;
    await openCard(first);
    await showHistory();

    await withCommitHeld(
      () => elsewhere.addComment(first, "Said elsewhere", "agent"),
      () => panel(page).locator(".comment-body", { hasText: "Said elsewhere" }).waitFor(),
    );
    await historyShows(panel(page), await head());
  });

  test("item panel: a rank given in passing, with a comment half written", async () => {
    const { page } = harness;
    const [first, second, third] = keys;
    await openCard(second);
    await showHistory();
    const surface = commentEditorSurface(page);
    await surface.click();
    await surface.pressSequentially("Half a ");

    await withCommitHeld(
      () => elsewhere.moveItem(first, { after: third }),
      () =>
        eventually(
          "the board shows the move",
          () => page.locator(".board [data-item-key]").evaluateAll((all) => all.map((el) => el.getAttribute("data-item-key"))),
          (order) => order.indexOf(first) === order.indexOf(third) + 1,
        ),
    );
    // Scrolled as far as it goes, which is where a list blanked for the second read would move it.
    await panel(page).locator(".detail-body").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const place = await surface.boundingBox();
    await historyShows(panel(page), await head());
    assert.deepEqual(await surface.boundingBox(), place, "the comment box has not moved");
    await panel(page).locator('.history-field-name:text-is("rank")').waitFor();
    await page.keyboard.type("thought");
    assert.equal((await surface.innerText()).trim(), "Half a thought");
  });

  test("item panel: two quick changes, the first committed in time and the second late", async () => {
    const { page, app } = harness;
    const [first] = keys;
    await openCard(first);
    await showHistory();

    // Both changes and the first one's commit reach the window in one push, so
    // that a new commit is there and is not the newest change's.
    await app.evaluate(() => {
      (globalThis as WithControl).lateCommit.holdPushes = true;
    });
    await elsewhere.addComment(first, "Said elsewhere", "agent");
    const inTime = await head();
    await withCommitHeld(
      () => elsewhere.updateItem(first, { priority: "highest" }),
      async () => {
        await eventually(
          "the push has both changes and the first commit",
          () =>
            app.evaluate((_electron, key) => {
              const [snapshot] = ((globalThis as WithControl).lateCommit.waiting ?? []) as Array<{
                items: Array<{ key: string; priority: string; comments: unknown[] }>;
                git: { lastCommit?: { hash: string } };
              }>;
              const item = snapshot?.items.find((i) => i.key === key);
              return item && `${item.priority} ${item.comments.length} ${snapshot.git.lastCommit?.hash}`;
            }, first),
          (seen) => seen === `highest 1 ${inTime}`,
        );
        await app.evaluate(() => {
          const control = (globalThis as WithControl).lateCommit;
          control.holdPushes = false;
          control.send("vault:changed", ...control.waiting!);
          control.waiting = null;
        });
        await historyShows(panel(page), inTime);
      },
    );
    await historyShows(panel(page), await head());
  });

  test("History view: the newest entry appears", async () => {
    const { page } = harness;
    const [first] = keys;
    await openCard(first);
    await page.getByRole("tab", { name: "History" }).click();
    await historyShows(content(page), await head());

    // The panel beside it says when the window has the change. Its own history is closed.
    await withCommitHeld(
      () => elsewhere.addComment(first, "Said elsewhere", "agent"),
      () => panel(page).locator(".comment-body", { hasText: "Said elsewhere" }).waitFor(),
    );
    await historyShows(content(page), await head());
  });

  test("an unchanged vault is not read again and again", async () => {
    const { page } = harness;
    await page.getByRole("tab", { name: "History" }).click();
    await content(page).locator(".history-entry").first().waitFor();
    await looksOver();
    const view = (await control()).reads.length;
    await stays("the reads with the History view open", async () => (await control()).reads.length, view, {
      forMs: 10_000,
      interval: 500,
    });

    await page.getByRole("tab", { name: "Board" }).click();
    await openCard(keys[0]);
    await forget();
    await showHistory();
    await looksOver();
    const item = (await control()).reads.length;
    await stays("the reads with an item's history open", async () => (await control()).reads.length, item, {
      forMs: 10_000,
      interval: 500,
    });
  });

  test("a change that is never committed is looked for twice, and that is all", async () => {
    const { page, vaultRoot } = harness;
    const [first] = keys;
    await openCard(first);
    await showHistory();
    await looksOver();

    await forget();
    const uncommitted = await Vault.open(vaultRoot);
    await uncommitted.addComment(first, "Never committed", "agent");
    await panel(page).locator(".comment-body", { hasText: "Never committed" }).waitFor();
    await looksOver();
    assert.deepEqual(await readsOfHistory(), [first], "the change itself, once");
    const { pushes } = await control();
    // One write can reach the window as more than one push, and each starts them again.
    assert.ok((await looks()) <= 2 * pushes, `${await looks()} looks for ${pushes} pushes`);
  });

  test("with no history on screen nothing looks", async () => {
    const { page } = harness;
    const [first] = keys;
    await openCard(first);
    await elsewhere.addComment(first, "Said elsewhere", "agent");
    await panel(page).locator(".comment-body", { hasText: "Said elsewhere" }).waitFor();
    await stays("the history reads", async () => (await control()).reads, [], { forMs: LOOKS_OVER_MS });
  });

  test("item panel: one more read after a change, and none for later commits to other items", async () => {
    const { page } = harness;
    const [first, second] = keys;
    await openCard(first);
    await showHistory();
    await elsewhere.addComment(first, "Said elsewhere", "agent");
    await historyShows(panel(page), await head());

    const commitToSecond = async (summary: string) => {
      await elsewhere.updateItem(second, { summary });
      await card(page, second).filter({ hasText: summary }).waitFor();
      await looksOver();
    };
    // Uses up the one more, if the comment's own commit did not.
    await commitToSecond("Take one");
    await forget();
    await commitToSecond("Take two");
    await commitToSecond("Take three");
    assert.deepEqual(await readsOfHistory(), []);
  });
});
