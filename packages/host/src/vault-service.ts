import { promises as fs } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";

import { FSWatcher } from "chokidar";
import { isClosed, SCRATCH_DIR } from "todo-vault/constants";
import {
  itemDependencies,
  jiraMapPath,
  listEveryItem,
  loadJiraMap,
  sessionStart,
  syncedRootFor,
  Vault,
  VaultError,
  writeJiraMap,
  type JiraMap,
  type JiraMapEdit,
  type MoveItemOptions,
  type BulkUpdateResult,
  type CreateItemInput,
  type DeleteResult,
  type HistoryPage,
  type HistoryQuery,
  type Item,
  type ItemDependencies,
  type Project,
  type RemoveScratchResult,
  type ScratchNote,
  type ScratchTrashEntry,
  type SessionStart,
  type SessionStartOptions,
  type Status,
  type TransitionOptions,
  type TrashEntry,
  type TurnOnHistoryOptions,
  type TurnOnHistoryResult,
} from "todo-vault";

import { relabelLinkArgs, removeLinkArgs, type LinkRow } from "todo-vault/link-rows";

import type { AgendaScope, AgendaView, ProjectSummary, VaultSnapshot } from "./snapshot.js";

/** What `attachPaths` reports back, beside the item as it now stands. */
export interface AttachPathsResult {
  item: Item;
  /** Files a drop asked to copy that live under a sync root, linked in place instead. */
  linkedInstead: string[];
  /** Blank paths, skipped rather than resolved to the working folder. */
  skippedNoPath: number;
}

/** Everything in the vault that points at an item, or that it points at. */
export interface RelatedItems {
  children: Item[];
  backlinks: Item[];
  /** Each `item` link's target and its status, or null for a key that names nothing. */
  linked: Record<string, Status | null>;
}

export interface VaultServiceOptions {
  /**
   * Where the service reports the failures it cannot hand back to a caller: a
   * watcher error, or a reload after a file change that failed. Defaults to
   * `console.error`. A VS Code host can point it at an output channel.
   */
  log?: (message: string, err: unknown) => void;
}

/** What `refresh` reports back: core's own answer from `Vault.load()`. */
export type RefreshResult = Awaited<ReturnType<Vault["load"]>>;

/** What every entry point of a closed VaultService refuses with. */
function closedError(): VaultError {
  return new VaultError("This VaultService is closed; create a new one to open a vault.");
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    // A missing path is not a directory; addAttachment reports it properly.
    return false;
  }
}

/**
 * A chokidar watcher that stays closed, and quiet (TV-107, TV-140).
 *
 * chokidar 4 and 5 finish a `stat` that was under way when `close()` was
 * called, and if the file has gone they may `add()` its folder, to see it come
 * back. `add()` reopens a closed watcher. When the folder has gone too it goes
 * up to the nearest one that exists, so a vault deleted as its service closed
 * left a watch on the folder above it, which kept the process running.
 *
 * If that `stat` fails with anything else, such as the EPERM Windows can give
 * for a file being deleted, they emit `error`. `close()` has removed every
 * listener by then, so the emit threw, and became an unhandled rejection that
 * ends the process.
 *
 * chokidar 6 refuses `add()` and drops errors after `close()` itself, so this can
 * go once we are on it.
 */
class ClosableWatcher extends FSWatcher {
  private stopped = false;

  override add(...args: Parameters<FSWatcher["add"]>): FSWatcher {
    return this.stopped ? this : super.add(...args);
  }

  override close(): Promise<void> {
    if (this.stopped) return super.close();
    this.stopped = true;
    const closing = super.close();
    // After super.close(), which removes the listeners there are.
    this.on("error", () => {});
    return closing;
  }
}

/**
 * Owns the single Vault instance, the file watcher, and snapshot production.
 *
 * Host-neutral: it needs Node, `chokidar` and `todo-vault`, and nothing from
 * Electron or VS Code. The desktop's main process and an editor's extension
 * host both run it, and their UIs only ever see the plain-object snapshots it
 * produces. A host calls `close()` when it shuts down: it stops the watcher,
 * whose handles keep the process busy and hold folders open on Windows, and
 * waits for the git children of work already started. `stopWatching()` alone
 * only pauses the watcher.
 */
export class VaultService extends EventEmitter {
  private vault: Vault | undefined;
  private watcher: FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private readonly log: (message: string, err: unknown) => void;

  /** Set the moment `close()` is called, and never cleared: a closed service stays closed. */
  private closed = false;
  /** The one shutdown, so every `close()` call returns the same promise. */
  private closing: Promise<void> | undefined;
  /**
   * Work running outside the queue that `close()` must still wait for:
   * `getHistory`'s `git log`, and an `open` or `init` part-way through.
   */
  private readonly inflight = new Set<Promise<unknown>>();

  /** How many times a vault has been made the open one. Never goes back. */
  private openings = 0;
  /**
   * Which opening each vault came from, for `VaultSnapshot.opening`. Kept per
   * Vault, since a snapshot of one that has been left can still be under way.
   */
  private readonly openingOf = new WeakMap<Vault, number>();
  /**
   * Writes finished, whichever vault they went to. One count and not one per
   * folder, because a folder can be spelled several ways: another letter case,
   * or a junction to it.
   */
  private writesDone = 0;
  /** The value `writesDone` had when each vault last read its folder from outside a write of its own. */
  private readonly caughtUpTo = new WeakMap<Vault, number>();
  /** The end of each vault's last `catchUp`, so that they run one at a time. */
  private readonly catchingUp = new WeakMap<Vault, Promise<void>>();
  /** Vaults an `open()` has loaded and not yet answered with, taken over or not. */
  private readonly arriving = new Set<Vault>();

  constructor(options: VaultServiceOptions = {}) {
    super();
    this.log = options.log ?? ((message, err) => console.error(message, err));
  }

  /**
   * Subscribe to the snapshot sent after a change on disk, and get back the
   * function that unsubscribes. The same event as `on("changed", …)`, typed,
   * and shaped so an editor host can wrap the return value as a disposable.
   */
  onChanged(listener: (snapshot: VaultSnapshot) => void): () => void {
    this.on("changed", listener);
    return () => {
      this.off("changed", listener);
    };
  }

  /**
   * Tail of the serialized work queue. Every write, every reload and every
   * snapshot joins it, so no two of them are ever in flight at once.
   *
   * The vault's in-memory index is shared mutable state, and the watcher fires
   * on this app's *own* writes: attaching four dropped files runs four writes
   * and four `git commit`s inside one call, which is long enough for the
   * debounced reload below to land in the middle of it. That reload re-reads
   * the item as it was two files ago and puts it back in the index, so the next
   * file in the batch is written on top of stale state and the ones between are
   * lost. Serializing is the fix: a reload waits for the batch to finish, by
   * which point it reads the finished article.
   */
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Run `fn` once everything already queued has settled.
   *
   * The tail swallows rejections so one failed write does not poison every
   * operation after it — the caller still gets the rejection, via `run`.
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    // Refused at the door once closed, so close()'s drain has a tail that
    // stops moving. Work queued before close() still runs to completion.
    if (this.closed) return Promise.reject(closedError());
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  get root(): string | undefined {
    return this.vault?.root;
  }

  get isOpen(): boolean {
    return this.vault !== undefined;
  }

  /**
   * OneDrive/SharePoint sync roots, discovered once at startup and handed to
   * every Vault this service opens. Empty until `useSyncedRoots` is called, so
   * a vault opened before discovery finishes simply behaves as it did before.
   */
  private syncedRoots: string[] = [];

  /** Auto-commit is always on. Deletes go to .trash regardless, but history is free. */
  private get options(): { git: true; syncedRoots: string[] } {
    return { git: true, syncedRoots: this.syncedRoots };
  }

  useSyncedRoots(roots: string[]): void {
    this.syncedRoots = roots;
  }

  /** Which sync root holds this path, if any — the drop handler asks before copying. */
  syncedRootFor(target: string): string | undefined {
    return syncedRootFor(target, this.syncedRoots);
  }

  /**
   * Open the vault at `root`. Refused once the service is closed, and refused
   * part-way if `close()` lands while it is opening: it then starts no
   * watcher, and `close()` waits for it before it resolves.
   */
  open(root: string): Promise<VaultSnapshot> {
    return this.openWith(() => Vault.open(root, this.options));
  }

  /** Make a vault at `root` and open it. Refused after `close()`, as `open` is. */
  init(root: string): Promise<VaultSnapshot> {
    return this.openWith(() => Vault.init(root, this.options));
  }

  private openWith(load: () => Promise<Vault>): Promise<VaultSnapshot> {
    if (this.closed) return Promise.reject(closedError());
    return this.track(
      (async () => {
        const before = this.writesDone;
        const vault = await load();
        this.caughtUpTo.set(vault, before);
        // From here every write that finishes brings this vault up to date
        // itself, so only one that finished during the load is left to read.
        this.arriving.add(vault);
        try {
          // A failure is left for the opening snapshot, which tries again.
          await this.catchUp(vault).catch(() => undefined);
          return await this.attach(vault);
        } finally {
          this.arriving.delete(vault);
        }
      })(),
    );
  }

  /**
   * Load `vault` again if a write has finished since it last read its folder
   * (TV-128). A write queued for a folder's last opening runs on that opening's
   * Vault, so the next opening of the same folder does not have it. For another
   * folder the load finds nothing new, and goes by each file's stat.
   *
   * One at a time per vault: of two loads at once, the one that read first can
   * end last and put the older state back.
   */
  private catchUp(vault: Vault): Promise<void> {
    const run = (this.catchingUp.get(vault) ?? Promise.resolve()).then(async () => {
      const done = this.writesDone;
      if (this.caughtUpTo.get(vault) === done) return;
      await vault.load();
      this.caughtUpTo.set(vault, done);
    });
    this.catchingUp.set(vault, run.catch(() => undefined));
    return run;
  }

  /**
   * Make `vault` the open one, and answer with a snapshot of what its own load
   * just read, rather than loading again (TV-105). The watcher starts last: its
   * first scan competes with anything else reading the folder, and at 2,000
   * items made even a load that read no file take seconds. `checkOnceWatching`
   * covers what changed in between.
   *
   * It starts even if the snapshot fails, as when another program holds
   * `scratch/` for a moment. The vault is open by then and `snapshot()` may
   * well work next time, so a host could go on with a vault that never
   * reported a change.
   */
  private async attach(vault: Vault): Promise<VaultSnapshot> {
    await this.stopWatching();
    // Checked after every await, so a close() that landed meanwhile leaves no
    // watcher behind. The vault itself is dropped by close() once this settles.
    this.assertOpen();
    this.vault = vault;
    this.openingOf.set(vault, ++this.openings);
    let snapshot: VaultSnapshot;
    try {
      // Before the watcher, not after: chokidar's behaviour on a path that does
      // not exist yet is unverified, and a vault made before the pad has no
      // scratch/ folder. Watching a missing one could mean notes added over MCP
      // never reach the sidebar until a restart.
      await vault.ensureScratchDir();
      snapshot = await this.serialize(async () => {
        // Every write for the last vault is ahead of this in the queue, and
        // has brought this one up to date already unless a load failed.
        await this.catchUp(vault);
        const opened = await this.snapshotOf(vault, vault.lastLoad.errors);
        this.sentToAll = this.lastShown = opened;
        return opened;
      });
    } finally {
      // Another open() may have replaced this vault while the snapshot was made.
      // The watcher is then that one's to start, and this one would leak.
      if (!this.closed && this.vault === vault) this.startWatching(vault.root);
    }
    this.assertOpen();
    return snapshot;
  }

  /**
   * Manual refresh. Reads every file, where `snapshot()` goes by each file's
   * stat, so that there is always a way to see the disk as it is.
   */
  async reload(): Promise<VaultSnapshot> {
    return this.serialize(async () => (this.lastShown = await this.readSnapshot({ full: true })));
  }

  /**
   * Bring the in-memory vault up to date with the disk, and nothing more: no
   * git status and no snapshot (TV-105). It is for a host that checks an item
   * just before it writes, and then reads the item with `read()`. `snapshot()`
   * does that too, but runs four `git` commands the check has no use for.
   *
   * Queued like a snapshot, so it waits for writes already queued. It sends no
   * `changed` event. The watcher still sends one for whatever this picked up,
   * so views fed by `onChanged` are not left behind.
   *
   * Resolves to what core's `load()` found: how many items and projects, the
   * files that would not parse (`errors`), and `notices`.
   *
   * Like `snapshot()` and `reload()`, it is for whichever vault is open when
   * its turn comes, since `read()` afterwards is too.
   */
  refresh(): Promise<RefreshResult> {
    return this.serialize(async () => this.requireVault().load());
  }

  private requireVault(): Vault {
    if (!this.vault) throw new Error("No vault is open");
    return this.vault;
  }

  /**
   * `requireVault` for the public synchronous readers, which refuse once the
   * service is closed, and for work about to be queued (`onOpenVault`). Work
   * already accepted uses `requireVault` itself, since it still runs while
   * `close()` waits for it.
   */
  private openVault(): Vault {
    this.assertOpen();
    return this.requireVault();
  }

  /**
   * Queue `fn` for the vault that is open now, at the call, and not whichever
   * is open when its turn comes. `open()` replaces the vault without waiting
   * for the queue, so work that looked it up late ran in the wrong one: a
   * comment queued for one vault was written to the next one's item with the
   * same key (TV-128).
   *
   * `async`, so that no vault, or a closed service, rejects rather than throws.
   */
  private async onOpenVault<T>(fn: (vault: Vault) => Promise<T>): Promise<T> {
    const vault = this.openVault();
    return this.serialize(() => fn(vault));
  }

  private assertOpen(): void {
    if (this.closed) throw closedError();
  }

  /** Remember `p` until it settles, so `close()` can wait for it. */
  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    const settled = (): void => {
      this.inflight.delete(p);
    };
    p.then(settled, settled);
    return p;
  }

  // -------------------------------------------------------------- closing

  /**
   * Shut the service down, and resolve once nothing it started is still
   * running (TV-89). In order: no new work is accepted, the watcher is
   * stopped and its pending reload cancelled, and then it waits for the
   * queue's tail (every write, reload and snapshot, with their `git` calls)
   * and for the work that runs outside the queue (`getHistory`'s `git log`,
   * and an `open` or `init` in flight). Then the vault is dropped, so
   * `isOpen` is false.
   *
   * Work queued before the call still finishes, and its callers get their
   * results. After it, every method that reads or writes the vault refuses
   * with a VaultError, the synchronous readers by throwing. Closed is final:
   * a host that wants another vault makes a new VaultService.
   *
   * It never rejects, and every call returns the same promise. A queued
   * write that hangs (a `git commit` that never exits) holds it up; a host
   * that wants a limit races it against a timer itself.
   */
  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<void> {
    this.closed = true;
    await this.stopQuietly();
    // Repeat until nothing moved while we waited. Nothing new can join the
    // queue once closed, so this ends; the loop is for work already accepted
    // that settles into more of itself (an open's snapshot joining the queue).
    for (;;) {
      const tail = this.queue;
      await Promise.allSettled([tail, ...this.inflight]);
      if (tail === this.queue && this.inflight.size === 0) break;
    }
    // Once more, for a watcher an open in flight started before close() was
    // called but after the stop above began.
    await this.stopQuietly();
    this.vault = undefined;
    this.sentToAll = this.lastShown = undefined;
  }

  private async stopQuietly(): Promise<void> {
    try {
      await this.stopWatching();
    } catch (err) {
      this.log("[vault-service] closing the watcher failed:", err);
    }
  }

  // ------------------------------------------------------------- watching

  /**
   * Watch items/, projects/ and scratch/ so an edit from outside the app — an
   * external Claude, or Notepad — shows up without a manual refresh. A change
   * under scratch/ reloads everything, items included: the snapshot is one
   * object and the item load is a read of a few hundred small files, so a
   * second, narrower refresh path would be more to keep right than it saves.
   *
   * Debounced because a single logical change can produce several events: the
   * atomic write in the core creates a temp file and renames it, which fires
   * add plus unlink plus change in quick succession.
   */
  private startWatching(root: string): void {
    const watcher = new ClosableWatcher({
      ignoreInitial: true,
      // Temp files from writeFileAtomic are transient and never worth a reload.
      ignored: (candidate) => candidate.includes(".tmp-"),
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
    });
    watcher.add([path.join(root, "items"), path.join(root, "projects"), path.join(root, SCRATCH_DIR)]);

    const onChange = (): void => {
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = setTimeout(() => {
        void this.emitSnapshot();
      }, 150);
    };

    this.watcher = watcher;
    watcher.on("add", onChange);
    watcher.on("change", onChange);
    watcher.on("unlink", onChange);
    watcher.on("error", (err) => {
      this.log("[vault-service] watcher error:", err);
    });
    watcher.once("ready", () => {
      void this.checkOnceWatching(watcher);
    });
  }

  /**
   * What a host may be showing, for `checkOnceWatching` to compare with: the
   * last snapshot that went to every listener (or that `open()` returned), and
   * the last one handed to anyone, `snapshot()` and `reload()` included. Both
   * count, since a view fed by events has not heard of what one caller of
   * `snapshot()` was given. Set inside the queue, so they are in step with it.
   */
  private sentToAll?: VaultSnapshot;
  private lastShown?: VaultSnapshot;

  /**
   * Read the vault once more when the watcher is ready, and send `changed` if
   * a host may be showing it otherwise (TV-105).
   *
   * Until then the watcher reports nothing: with `ignoreInitial`, a change made
   * during its first scan is taken for the way things were. That scan took 1.3 s
   * or more at 600 items and 5 to 13 s at 2,000, on a busy machine, and a change
   * made meanwhile stayed unseen until the next one. `open()` does not wait for
   * it, so this looks afterwards.
   *
   * Comparing with what `open()` returned would not do. A change that a later
   * snapshot showed, and that was undone before the watcher was ready, leaves
   * the disk as `open()` found it and the host showing the change. If no
   * snapshot has been handed out at all, because the opening one failed, there
   * is nothing to compare with and this one is sent.
   *
   * The git part is compared too. A commit that lands after `open()` asked git
   * changes no file the watcher looks at.
   */
  private async checkOnceWatching(watcher: FSWatcher): Promise<void> {
    // Closed, stopped, or watching another vault by now.
    const stale = (): boolean => this.closed || this.watcher !== watcher;
    if (stale()) return;
    try {
      const now = await this.serialize(async () => {
        if (stale()) return undefined;
        const found = await this.readSnapshot();
        const shown = [this.sentToAll, this.lastShown].filter((snap) => snap !== undefined);
        const same = (snap: VaultSnapshot): boolean => isDeepStrictEqual({ ...found, loadedAt: snap.loadedAt }, snap);
        if (stale() || (shown.length > 0 && shown.every(same))) return undefined;
        this.sentToAll = this.lastShown = found;
        return found;
      });
      if (!now || stale()) return;
      this.emit("changed", now);
    } catch (err) {
      this.log("[vault-service] the check after opening failed:", err);
    }
  }

  /**
   * Set while a watcher reload is queued and has not begun reading (TV-105).
   *
   * Changes arriving then need no reload of their own, since that one reads
   * after them. Each used to queue one, and every write waited behind them all.
   */
  private reloadWaiting = false;

  /** Reload and send `changed`. At most one of these runs while one more waits. */
  private async emitSnapshot(): Promise<void> {
    if (!this.vault || this.closed || this.reloadWaiting) return;
    this.reloadWaiting = true;
    try {
      // `readSnapshot` loads the vault itself, so nothing here does.
      const snapshot = await this.serialize(async () => {
        // Before the first read, not after the last: a change that lands while
        // this is reading may be missed by it, and has to queue another.
        this.reloadWaiting = false;
        return (this.sentToAll = this.lastShown = await this.readSnapshot());
      });
      // A reload that was running when close() came still finishes, inside
      // close's wait, but a closed service sends no more events.
      if (this.closed) return;
      this.emit("changed", snapshot);
    } catch (err) {
      this.log("[vault-service] reload after a file change failed:", err);
    }
  }

  /**
   * Stop the watcher and cancel a pending reload. It does not wait for a
   * reload already running, or for any other git work: `close()` does. Safe
   * to call after `close()`, where it does nothing.
   */
  async stopWatching(): Promise<void> {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = undefined;
    }
  }

  // ------------------------------------------------------------ snapshots

  /**
   * The queued entry point. Callers outside this class use this one, so a
   * snapshot can never be read out of the middle of a half-finished write.
   *
   * It is of the vault open when its turn comes, which after an `open()` is
   * not the one a write before it went to. `root` and `opening` say which.
   */
  async snapshot(): Promise<VaultSnapshot> {
    return this.serialize(async () => (this.lastShown = await this.readSnapshot()));
  }

  /** The body of `snapshot`, for callers that already hold the queue slot. */
  private async readSnapshot(options: { full?: boolean } = {}): Promise<VaultSnapshot> {
    const vault = this.requireVault();
    const { errors } = await vault.load(options);
    return this.snapshotOf(vault, errors);
  }

  /** A snapshot of `vault` as it is in memory, with `errors` from the load that put it there. */
  private async snapshotOf(vault: Vault, errors: readonly string[]): Promise<VaultSnapshot> {
    const items = listEveryItem(vault);
    // Counted in one pass over the items the snapshot carries anyway. Asking
    // `listItems` for each total sorted the vault's items twice per project,
    // only to throw the order away (TV-104).
    const counts = new Map<string, { open: number; total: number }>();
    for (const item of items) {
      const count = counts.get(item.project) ?? { open: 0, total: 0 };
      count.total += 1;
      if (!isClosed(item.status)) count.open += 1;
      counts.set(item.project, count);
    }

    // listProjects() is unfiltered by design, so hidden projects arrive here
    // like any other. `hidden` is decoded once, here, and the UI works
    // from that — nothing over the boundary needs to know that "archived" is
    // the value carrying it.
    const projects: ProjectSummary[] = vault.listProjects().map((project) => ({
      ...project,
      openItems: counts.get(project.key)?.open ?? 0,
      totalItems: counts.get(project.key)?.total ?? 0,
      hidden: project.status === "archived",
    }));

    const scratch = await vault.listScratch();

    return {
      root: vault.root,
      opening: this.openingOf.get(vault),
      projects,
      items,
      // A note that does not parse is reported beside an item that does not, the
      // same way: skipped, never thrown, and visible rather than silently gone.
      errors: [...errors, ...scratch.errors],
      scratch: scratch.notes,
      git: await vault.gitStatus(),
      // Notes count too: the sidebar's Trash button is one promise about everything that left.
      // Counted by name, since listing the trash reads every file in it (TV-170).
      trashCount: await vault.countTrash(),
      loadedAt: new Date().toISOString(),
    };
  }

  listItems(filter: Record<string, unknown>): { total: number; items: Item[] } {
    return this.openVault().listItems(filter);
  }

  /**
   * Agenda sections as item keys rather than items, so the payload does not
   * repeat what the snapshot already carries.
   */
  getAgenda(scope: AgendaScope): AgendaView[] {
    return this.openVault()
      .agenda(scope)
      .map((section) => ({
        kind: section.kind,
        scope: section.scope,
        from: section.from,
        to: section.to,
        bands: section.bands,
        keys: section.items.map((i) => i.key),
      }));
  }

  /**
   * Everything else in the vault that points at this item, or that it points at.
   *
   * The `linked` map is the part the UI cannot work out for itself: an
   * `item` link is a key, and the only list the panel has is the one this
   * window admits exists. Resolving here means a link into a hidden project
   * still reports its real status, at the price of this panel showing
   * relationships across a boundary every other view honours — which is the
   * bargain `backlinks` already struck, since it does not filter them either.
   *
   * `hasItem` rather than a try around `getItem`, in both places: `children`
   * and `backlinks` return empty for a key that is gone rather than throwing,
   * and a panel still open on an item deleted a moment ago should keep getting
   * an answer rather than an error banner on its way out.
   */
  getRelated(key: string): RelatedItems {
    const vault = this.openVault();
    const linked: Record<string, Status | null> = {};
    const links = vault.hasItem(key) ? vault.getItem(key).links : [];
    for (const link of links) {
      if (link.type !== "item") continue;
      linked[link.target] = vault.hasItem(link.target)
        ? vault.getItem(link.target).status
        : null;
    }
    return { children: vault.children(key), backlinks: vault.backlinks(key), linked };
  }

  /**
   * What an item waits on and what waits on it: the `dependencies` and
   * `dependents` of the MCP server's `vault_get_item` reply (TV-78), built by
   * the same core function, so the two cannot drift. `dependencies` has one
   * row per `dependsOn` key, `{ key, status, summary }`, or `{ key, missing:
   * true }` for a key that names no item; `dependents` is the keys of the
   * items whose `dependsOn` names this one, in work order.
   *
   * A method of its own rather than more fields on `getRelated`, so an
   * embedder can feature-detect it with `typeof`, and so the desktop panel's
   * getRelated payload stays as it is.
   *
   * Synchronous and unqueued, like `getRelated`: it reads the in-memory vault
   * the watcher keeps current, and does not reload. A caller that needs it
   * current as of now awaits `snapshot()` or `reload()` first. Unlike
   * `getRelated`, an unknown key throws core's VaultError, as the tool does.
   * It writes nothing and emits no `changed` event.
   */
  getDependencies(key: string): ItemDependencies {
    return itemDependencies(this.openVault(), key);
  }

  /**
   * A page of commits. The one read here that deliberately skips `serialize`.
   *
   * `git log` reads the object database, which auto-commit only ever appends
   * to, and touches neither the working tree nor the in-memory index — the two
   * things the queue exists to protect. Queuing it would make History wait
   * behind a batch of attachment writes for an answer none of them can change.
   * `listTrash` is queued for the opposite reason: it reads the working tree,
   * which a write is part-way through rewriting.
   *
   * Unqueued but tracked, so `close()` still waits for its `git log` to exit.
   *
   * Rejects with core's VaultError when the log cannot be read. An empty page
   * is an answer, and `noHistory` on it says when the vault has no history.
   */
  getHistory(query: HistoryQuery): Promise<HistoryPage> {
    if (this.closed) return Promise.reject(closedError());
    return this.track(this.requireVault().history(query));
  }

  /**
   * What an agent session needs before it picks work, the same read the MCP
   * server's `vault_prime` makes (TV-74): the items `agent` holds in
   * `project`, each with its latest HANDOFF and the count of comments after
   * it; the ready set; the items labelled `needs-user`; other projects' items
   * asking this one for a review; and the friction-note count.
   *
   * It returns core's objects, not vault_prime's JSON. A tool reply is
   * trimmed to spare an agent's context (role rows lose the handoff body,
   * review requests lose the comment body), and a host in-process has no
   * reason to lose that: every row carries the full `Item` and `Comment`.
   * The rows, their order, `match`, handoffs and counts are the same.
   *
   * Queued, and reloaded inside its slot, unlike `listItems` and `getAgenda`.
   * vault_prime reloads before it reads, so this does too: the answer is
   * fresh as of the call even if an MCP server wrote a moment ago. Queuing
   * keeps it out of the middle of a write batch, and `sessionStart` reads the
   * scratch folder from the working tree, which a write may be rewriting. It
   * writes nothing and emits no `changed` event.
   *
   * `readyLimit` defaults to 10, as vault_prime's does. Anything that is not
   * a whole number of 1 or more is a RangeError; there is no upper cap, since
   * a host may want the whole ready set. An unknown project rejects with
   * core's error.
   */
  prime(opts: SessionStartOptions): Promise<SessionStart> {
    const readyLimit = opts.readyLimit ?? 10;
    if (!Number.isInteger(readyLimit) || readyLimit < 1) {
      return Promise.reject(new RangeError(`readyLimit must be a whole number of 1 or more, not ${readyLimit}`));
    }
    return this.onOpenVault(async (vault) => {
      await vault.load();
      return sessionStart(vault, { ...opts, readyLimit });
    });
  }

  // ----------------------------------------------------------- mutations

  /**
   * Reload before every write, then hand the vault to the caller.
   *
   * The MCP server does the same thing for the same reason: an external Claude
   * may have changed a file since this process last read it, and writing back
   * stale state would clobber it. Last-write-wins is the accepted trade, but
   * only over state that was fresh a moment ago.
   *
   * It goes to the vault that was open when it was called, even if another has
   * been opened by the time it runs (see `onOpenVault`). That one may be the
   * same folder opened again, so before the write settles, the open vault and
   * any that is about to take over read what it wrote. A `read()` after an
   * awaited write then has it.
   */
  private write<T>(fn: (vault: Vault) => Promise<T>): Promise<T> {
    return this.onOpenVault(async (vault) => {
      await vault.load();
      try {
        return await fn(vault);
      } finally {
        // Even when it fails, since it may have written part of it. A load
        // that fails must not make the write look as if it had.
        this.writesDone++;
        for (const other of new Set([...this.arriving, this.vault])) {
          if (other && other !== vault) await this.catchUp(other).catch(() => undefined);
        }
      }
    });
  }

  /**
   * A read that needs the vault itself rather than a list from it. The Jira
   * push planner is the one caller: a pushed description resolves its links
   * and a child's parent through the vault, so it cannot work from items alone.
   * Synchronous and never writes, so it does not queue behind writes.
   */
  read<T>(fn: (vault: Vault) => T): T {
    return fn(this.openVault());
  }

  /**
   * Write `jira-map.yaml` and commit it, as one queued write. Queued so
   * that it cannot race an item write's own commit for `index.lock`.
   *
   * The edits are built from the map as it is inside the queue, because a
   * Save removes the extra fields and people it no longer names. Read outside
   * the queue, a removal could be worked out against a file another write was
   * about to change. Null means there is no map yet.
   */
  saveJiraMap(editsFor: (current: JiraMap | null) => readonly JiraMapEdit[]): Promise<JiraMap> {
    return this.write(async (v) => {
      const file = jiraMapPath(v.root);
      const current = await fs.access(file).then(
        () => loadJiraMap(file),
        () => null,
      );
      const map = await writeJiraMap(file, editsFor(current));
      await v.commitChange("Update Jira mapping", [file]);
      return map;
    });
  }

  /** Record that an item now exists in Jira. Queued like every other write. */
  markPushed(key: string, jiraKey: string, jiraId?: string): Promise<Item> {
    return this.write((v) => v.markPushed(key, jiraKey, jiraId));
  }

  createItem(input: unknown): Promise<Item> {
    return this.write((v) => v.createItem(input));
  }

  updateItem(key: string, patch: unknown): Promise<Item> {
    return this.write((v) => v.updateItem(key, patch));
  }

  updateItems(keys: string[], patch: unknown): Promise<BulkUpdateResult> {
    return this.write((v) => v.updateItems(keys, patch));
  }

  /**
   * With `expectedStatus`, refused when the item has another status by the time
   * of the write (TV-115): `code` on the error is `"UNEXPECTED_STATUS"`, `key`
   * the item and `status` the one it has. Core checks it under the write lock.
   */
  transition(key: string, status: Status, opts?: TransitionOptions): Promise<Item> {
    return this.write((v) => v.transition(key, status, opts));
  }

  tick(key: string, on: string | undefined, undo: boolean): Promise<Item> {
    return this.write((v) => (undo ? v.untickItem(key, on) : v.tickItem(key, on)));
  }

  /**
   * `opts` as for `transition`, with one more for each named neighbour. `key` on
   * the error is the item that did not match: the moved one or a neighbour.
   */
  moveItem(key: string, position: { after?: string; before?: string }, opts?: MoveItemOptions): Promise<Item> {
    return this.write((v) => v.moveItem(key, position, opts));
  }

  /**
   * Append a comment, signed by `author` (TV-75). An agent embedding the host
   * passes its own name, since PROTOCOL.md has every write carry one; omitted,
   * the comment is signed core's default `"me"`, which is what the desktop
   * app does. The author is trimmed, and a blank one or one over 120
   * characters (an assignee's limit, as core's claim uses) rejects with
   * nothing written. Core alone would refuse only the empty string, and with
   * a raw schema error; it would store a whitespace-only or overlong name.
   */
  addComment(key: string, body: string, author?: string): Promise<Item> {
    let signer: string | undefined;
    if (author !== undefined) {
      signer = author.trim();
      if (!signer) {
        return Promise.reject(new VaultError("A comment's author cannot be blank. Pass a name, or leave it out to sign \"me\"."));
      }
      if (signer.length > 120) {
        return Promise.reject(new VaultError("A comment's author can be at most 120 characters, the same as an assignee."));
      }
    }
    return this.write((v) => v.addComment(key, body, signer));
  }

  addLink(key: string, link: { type: string; target: string; label?: string }): Promise<Item> {
    return this.write((v) => v.addLink(key, link));
  }

  removeLink(key: string, link: LinkRow): Promise<Item> {
    return this.write((v) => v.removeLink(key, ...removeLinkArgs(link)));
  }

  /**
   * Change one link's label where it stands, so it keeps its place, its date
   * and any field a newer build put on it. Core's refusals (a label another
   * link to the same target already has) travel to the banner unchanged.
   */
  async relabelLink(key: string, link: LinkRow, newLabel: string): Promise<Item> {
    const { item } = await this.write((v) => v.relabelLink(key, relabelLinkArgs(link, newLabel)));
    return item;
  }

  /**
   * Queued like a write, because it is one: a `git add` and a commit, racing
   * an auto-commit from a write in flight, would fight it for `index.lock`.
   */
  turnOnHistory(options: TurnOnHistoryOptions): Promise<TurnOnHistoryResult> {
    return this.write((v) => v.turnOnHistory(options));
  }

  /**
   * Attach several paths at once, routing each one by what it actually is.
   *
   * `downgradeSynced` is the difference between a drop and the file picker.
   * A drop is a gesture with no dialog behind it, so a file living in OneDrive
   * is linked in place and the UI says so — failing the whole drop over
   * something the user could not have known would be hostile. The picker had
   * an explicit "Copy in" button, so there the core's refusal is the right
   * answer and travels to the caller unchanged.
   *
   * What counts as synced is the list given to `useSyncedRoots`. A host that
   * never calls it (or passes []) has no synced roots, so a copy is a copy.
   *
   * Directories are routed to `folder` links rather than thrown at
   * `addAttachment`, which only accepts files — before this, dropping a folder
   * failed the entire drop (gotcha 9).
   */
  async attachPaths(
    key: string,
    paths: string[],
    copy: boolean,
    downgradeSynced = false,
  ): Promise<AttachPathsResult> {
    return this.write(async (v) => {
      let item = v.getItem(key);
      const linkedInstead: string[] = [];
      let skippedNoPath = 0;

      for (const source of paths) {
        // A host can be handed '' for a dropped file with no file on disk
        // (Electron does this for an image dragged from a browser).
        // path.resolve('') is the process's working folder,
        // which would be linked as a folder, so a blank path is skipped and
        // counted for the caller instead.
        if (!source.trim()) {
          skippedNoPath += 1;
          continue;
        }
        const abs = path.resolve(source);
        if (await isDirectory(abs)) {
          item = await v.addLink(key, { type: "folder", target: abs, label: path.basename(abs) });
          continue;
        }

        const synced = copy && downgradeSynced && this.syncedRootFor(abs) !== undefined;
        if (synced) linkedInstead.push(abs);
        item = await v.addAttachment(key, abs, { copy: copy && !synced });
      }

      return { item, linkedInstead, skippedNoPath };
    });
  }

  deleteItem(key: string, cascade: boolean): Promise<DeleteResult[]> {
    return this.write((v) => v.deleteItem(key, { cascade }));
  }

  restoreItem(file: string): Promise<Item> {
    return this.write((v) => v.restoreItem(file));
  }

  listTrash(): Promise<TrashEntry[]> {
    return this.write((v) => v.listTrash());
  }

  // ------------------------------------------------------------- scratch

  /** Read from disk, queued so it never lands in the middle of a write. */
  listScratch(): Promise<{ notes: ScratchNote[]; errors: string[] }> {
    return this.onOpenVault((v) => v.listScratch());
  }

  addScratch(text: string): Promise<ScratchNote> {
    return this.write((v) => v.addScratch(text));
  }

  updateScratch(id: string, text: string): Promise<ScratchNote> {
    return this.write((v) => v.updateScratch(id, text));
  }

  removeScratch(id: string): Promise<RemoveScratchResult> {
    return this.write((v) => v.removeScratch(id));
  }

  listTrashedScratch(): Promise<ScratchTrashEntry[]> {
    return this.onOpenVault((v) => v.listTrashedScratch());
  }

  /** One commit: the item is written, then the note goes to the trash unless `keep`. */
  promoteScratch(id: string, input: CreateItemInput, keep: boolean): Promise<Item> {
    return this.write((v) => v.promoteScratch(id, input, { keep }));
  }

  restoreScratch(file: string): Promise<ScratchNote> {
    return this.write((v) => v.restoreScratch(file));
  }

  createProject(input: {
    key: string;
    name: string;
    description?: string;
    category?: string;
    lead?: string;
  }): Promise<Project> {
    return this.write((v) => v.createProject(input));
  }

  updateProject(key: string, patch: unknown): Promise<Project> {
    return this.write((v) => v.updateProject(key, patch));
  }

  moveProject(key: string, position: { after?: string; before?: string }): Promise<Project> {
    return this.write((v) => v.moveProject(key, position));
  }

  hideProject(key: string): Promise<Project> {
    return this.write((v) => v.hideProject(key));
  }

  unhideProject(key: string): Promise<Project> {
    return this.write((v) => v.unhideProject(key));
  }

  itemPath(key: string): string {
    return this.openVault().itemPath(key);
  }

  resolveAttachment(stored: string): string {
    return this.openVault().resolveAttachment(stored);
  }

  /**
   * Is this directory a vault? Used to decide between opening and offering to
   * initialise, so a first run on an empty folder is not a dead end.
   */
  static async looksLikeVault(root: string): Promise<boolean> {
    try {
      const stat = await fs.stat(path.join(root, "items"));
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  static async isEmptyish(root: string): Promise<boolean> {
    try {
      const entries = await fs.readdir(root);
      return entries.filter((e) => !e.startsWith(".")).length === 0;
    } catch {
      return false;
    }
  }
}
