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
/** One page of the History view. */
const PAGE = 25;

interface Read {
  key?: string;
  limit?: number;
  offset?: number;
  at: number;
}
interface Control {
  reads: Read[];
  /** Snapshots main has pushed. */
  pushes: number;
  /** While set, a push waits in `waiting` instead, the newest one only. */
  holdPushes: boolean;
  waiting: unknown[] | null;
  /** Snapshots the window has asked for, which wait for `heldSnapshots`. */
  snapshots: number;
  heldSnapshots: Promise<void> | null;
  /** Reads of history wait for this, but not the looks. */
  heldReads: Promise<void> | null;
  letGo: Partial<Record<"heldSnapshots" | "heldReads", () => void>>;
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
  /** An item whose project has more than a page of commits. */
  let many: string;

  const control = () =>
    harness.app.evaluate(() => {
      const { reads, pushes, snapshots } = (globalThis as WithControl).lateCommit;
      return { reads, pushes, snapshots };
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
      control.snapshots = 0;
    });
  const hold = (what: "heldSnapshots" | "heldReads") =>
    harness.app.evaluate((_electron, name) => {
      const control = (globalThis as WithControl).lateCommit;
      control[name] = new Promise<void>((resolve) => (control.letGo[name] = resolve));
    }, what);
  const letGo = (what: "heldSnapshots" | "heldReads") =>
    harness.app.evaluate((_electron, name) => {
      const control = (globalThis as WithControl).lateCommit;
      control.letGo[name]?.();
      control[name] = null;
    }, what);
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
        snapshots: 0,
        heldSnapshots: null,
        heldReads: null,
        letGo: {},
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
      handlers.set("vault:get-history", async (...args) => {
        const { key, limit, offset } = args.at(-1) as Omit<Read, "at">;
        control.reads.push({ key, limit, offset, at: Date.now() });
        if (limit !== 1) await control.heldReads;
        return read(...args);
      });
      const snapshot = handlers.get("vault:get-snapshot")!;
      handlers.set("vault:get-snapshot", async (...args) => {
        control.snapshots += 1;
        await control.heldSnapshots;
        return snapshot(...args);
      });
    });

    elsewhere = await Vault.open(harness.vaultRoot, { git: true });
    // More than a page of commits in one project, for the cases with "Load more".
    await elsewhere.createProject({ key: "MANY", name: "Many" });
    many = (await elsewhere.createItem({ project: "MANY", summary: "Changed often" })).key;
    for (let take = 1; take <= PAGE; take += 1) {
      await elsewhere.updateItem(many, { summary: `Changed often, take ${take}` });
    }
  });

  beforeEach(async () => {
    const { page } = harness;
    await letGo("heldSnapshots");
    await letGo("heldReads");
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

  /**
   * A commit that lands late while no history is on screen, so nothing looks for
   * it. The window's `lastCommit` is then old when the History view is opened, and
   * the view's own read has the commit already.
   */
  const missLateCommit = async () => {
    const [first] = keys;
    await openCard(first);
    await withCommitHeld(
      () => elsewhere.addComment(first, "Said elsewhere", "agent"),
      () => panel(harness.page).locator(".comment-body", { hasText: "Said elsewhere" }).waitFor(),
    );
    await forget();
    // Held, so that the pages are loaded before a look can correct `lastCommit`.
    await hold("heldSnapshots");
  };
  const entries = () => content(harness.page).locator(".history-entry").count();
  const loadMore = async (): Promise<number> => {
    await eventually("the first page", entries, (n) => n === PAGE);
    await content(harness.page).getByRole("button", { name: "Load more" }).click();
    return eventually("a second page", entries, (n) => n > PAGE);
  };
  /** Which pages were read, by their offset, without the looks. */
  const offsets = async () =>
    (await control()).reads.filter((read) => read.limit !== 1).map((read) => read.offset ?? 0);
  const correctLastCommit = async () => {
    await eventually("a look has found the commit", async () => (await control()).snapshots, (n) => n > 0);
    await letGo("heldSnapshots");
  };

  test("History view: loaded pages outlast a commit the list has already", async () => {
    const { page } = harness;
    await missLateCommit();
    await page.getByRole("tab", { name: "History" }).click();
    const loaded = await loadMore();
    await historyShows(content(page), await head());

    await correctLastCommit();
    await stays("the entries on screen", entries, loaded);
    await looksOver();
    assert.equal(await entries(), loaded);
    assert.deepEqual(await offsets(), [0, PAGE], "nothing was read again");
  });

  test("History view: with a filter, only a commit it shows voids the pages", async () => {
    const { page } = harness;
    const filter = page.locator('select:has(option:text-is("Every project"))');
    await page.getByRole("tab", { name: "History" }).click();
    await filter.selectOption("MANY");
    await page.getByRole("tab", { name: "Board" }).click();

    await missLateCommit();
    await page.getByRole("tab", { name: "History" }).click();
    const loaded = await loadMore();

    // The commit is another project's. The first page is read again to find out,
    // and the list stays both while that read runs and after it.
    await hold("heldReads");
    await correctLastCommit();
    await eventually("the first page is asked for again", offsets, (all) => all.join() === `0,${PAGE},0`);
    await stays("the entries during the read", entries, loaded);
    await letGo("heldReads");
    await stays("the entries after it", entries, loaded);

    await elsewhere.updateItem(many, { priority: "high" });
    await historyShows(content(page), await head());
    assert.equal(await entries(), PAGE, "back to one page");

    await loadMore();
    await filter.selectOption(project);
    await eventually("the other project's entries, and no more", entries, (n) => n > 0 && n < PAGE);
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
