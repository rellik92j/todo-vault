import { promises as fs } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";

import chokidar, { type FSWatcher } from "chokidar";
import { SCRATCH_DIR } from "todo-vault/constants";
import {
  itemDependencies,
  jiraMapPath,
  loadJiraMap,
  sessionStart,
  syncedRootFor,
  Vault,
  VaultError,
  writeJiraMap,
  type JiraMap,
  type JiraMapEdit,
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

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    // A missing path is not a directory; addAttachment reports it properly.
    return false;
  }
}

/**
 * Owns the single Vault instance, the file watcher, and snapshot production.
 *
 * Host-neutral: it needs Node, `chokidar` and `todo-vault`, and nothing from
 * Electron or VS Code. The desktop's main process and an editor's extension
 * host both run it, and their UIs only ever see the plain-object snapshots it
 * produces. A host calls `stopWatching()` when it shuts down, since the
 * watcher's handles keep the process busy and hold folders open on Windows.
 */
export class VaultService extends EventEmitter {
  private vault: Vault | undefined;
  private watcher: FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private readonly log: (message: string, err: unknown) => void;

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

  async open(root: string): Promise<VaultSnapshot> {
    const vault = await Vault.open(root, this.options);
    await this.attach(vault);
    return this.snapshot();
  }

  async init(root: string): Promise<VaultSnapshot> {
    const vault = await Vault.init(root, this.options);
    await this.attach(vault);
    return this.snapshot();
  }

  private async attach(vault: Vault): Promise<void> {
    await this.stopWatching();
    this.vault = vault;
    // Before the watcher, not after: chokidar's behaviour on a path that does
    // not exist yet is unverified, and a vault made before the pad has no
    // scratch/ folder. Watching a missing one could mean notes added over MCP
    // never reach the sidebar until a restart.
    await vault.ensureScratchDir();
    this.startWatching(vault.root);
  }

  /** Manual refresh. `snapshot()` re-reads from disk itself. */
  async reload(): Promise<VaultSnapshot> {
    return this.snapshot();
  }

  private requireVault(): Vault {
    if (!this.vault) throw new Error("No vault is open");
    return this.vault;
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
    this.watcher = chokidar.watch(
      [path.join(root, "items"), path.join(root, "projects"), path.join(root, SCRATCH_DIR)],
      {
        ignoreInitial: true,
        // Temp files from writeFileAtomic are transient and never worth a reload.
        ignored: (candidate) => candidate.includes(".tmp-"),
        awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
      },
    );

    const onChange = (): void => {
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = setTimeout(() => {
        void this.emitSnapshot();
      }, 150);
    };

    this.watcher.on("add", onChange);
    this.watcher.on("change", onChange);
    this.watcher.on("unlink", onChange);
    this.watcher.on("error", (err) => {
      this.log("[vault-service] watcher error:", err);
    });
  }

  private async emitSnapshot(): Promise<void> {
    if (!this.vault) return;
    try {
      // One queue slot for the whole thing, not one per step: `readSnapshot`
      // reloads for itself, and re-entering `serialize` here would deadlock.
      const snapshot = await this.serialize(async () => {
        await this.requireVault().load();
        return this.readSnapshot();
      });
      this.emit("changed", snapshot);
    } catch (err) {
      this.log("[vault-service] reload after a file change failed:", err);
    }
  }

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
   */
  async snapshot(): Promise<VaultSnapshot> {
    return this.serialize(() => this.readSnapshot());
  }

  /** The body of `snapshot`, for callers that already hold the queue slot. */
  private async readSnapshot(): Promise<VaultSnapshot> {
    const vault = this.requireVault();
    const { errors } = await vault.load();

    // listProjects() is unfiltered by design, so hidden projects arrive here
    // like any other. `hidden` is decoded once, here, and the UI works
    // from that — nothing over the boundary needs to know that "archived" is
    // the value carrying it.
    const projects: ProjectSummary[] = vault.listProjects().map((project) => ({
      ...project,
      openItems: vault.listItems({ project: project.key, open: true, limit: 500 }).total,
      totalItems: vault.listItems({ project: project.key, limit: 500 }).total,
      hidden: project.status === "archived",
    }));

    const { items } = vault.listItems({ limit: 500 });
    const trash = await vault.listTrash();
    const scratch = await vault.listScratch();
    const trashedNotes = await vault.listTrashedScratch();

    return {
      root: vault.root,
      projects,
      items,
      // A note that does not parse is reported beside an item that does not, the
      // same way: skipped, never thrown, and visible rather than silently gone.
      errors: [...errors, ...scratch.errors],
      scratch: scratch.notes,
      git: await vault.gitStatus(),
      // Notes count too: the sidebar's Trash button is one promise about everything that left.
      trashCount: trash.length + trashedNotes.length,
      loadedAt: new Date().toISOString(),
    };
  }

  listItems(filter: Record<string, unknown>): { total: number; items: Item[] } {
    return this.requireVault().listItems(filter);
  }

  /**
   * Agenda sections as item keys rather than items, so the payload does not
   * repeat what the snapshot already carries.
   */
  getAgenda(scope: AgendaScope): AgendaView[] {
    return this.requireVault()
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
    const vault = this.requireVault();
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
    return itemDependencies(this.requireVault(), key);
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
   */
  getHistory(query: HistoryQuery): Promise<HistoryPage> {
    return this.requireVault().history(query);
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
    return this.serialize(async () => {
      const vault = this.requireVault();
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
   */
  private async write<T>(fn: (vault: Vault) => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const vault = this.requireVault();
      await vault.load();
      return fn(vault);
    });
  }

  /**
   * A read that needs the vault itself rather than a list from it. The Jira
   * push planner is the one caller: a pushed description resolves its links
   * and a child's parent through the vault, so it cannot work from items alone.
   * Synchronous and never writes, so it does not queue behind writes.
   */
  read<T>(fn: (vault: Vault) => T): T {
    return fn(this.requireVault());
  }

  /**
   * Write `jira-map.yaml` and commit it, as one queued write. It is a file in
   * the vault like any other, and the commit is a `git add -A`. Unqueued, it
   * could race an item write's own commit for `index.lock`, or be swept into
   * that commit under the item's message.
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
      await v.commitChange("Update Jira mapping");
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

  transition(key: string, status: Status): Promise<Item> {
    return this.write((v) => v.transition(key, status));
  }

  tick(key: string, on: string | undefined, undo: boolean): Promise<Item> {
    return this.write((v) => (undo ? v.untickItem(key, on) : v.tickItem(key, on)));
  }

  moveItem(key: string, position: { after?: string; before?: string }): Promise<Item> {
    return this.write((v) => v.moveItem(key, position));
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
   * Queued like a write, because it is one: `git add -A` and a commit, racing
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
    return this.serialize(() => this.requireVault().listScratch());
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
    return this.serialize(() => this.requireVault().listTrashedScratch());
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
    return this.requireVault().itemPath(key);
  }

  resolveAttachment(stored: string): string {
    return this.requireVault().resolveAttachment(stored);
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
