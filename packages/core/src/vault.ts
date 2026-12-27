import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";

import { assertCanCommitPart, AutoCommit } from "./auto-commit.js";
import { FrontmatterReader } from "./frontmatter-reader.js";
import {
  HISTORY_LOG_FORMAT,
  HISTORY_RAW_FORMAT,
  itemIdsOf,
  likeliestFirst,
  parseBlobBatch,
  parseRawLog,
  readGitLog,
  splitItemPath,
  type HistoryEntry,
  type HistoryPage,
  type RawChange,
} from "./history.js";
import { linkFilter } from "./link-filter.js";
import { syncedRootFor } from "./links.js";
import { readFolder, statsAreTrusted, type FolderRead, type Kept } from "./load-cache.js";
import { parseFrontmatter, serializeFrontmatter } from "./markdown.js";
import { compareByRank, planRanking } from "./ranking.js";
import {
  BulkUpdateInput,
  CADENCES,
  CreateItemInput,
  DependsOnEdits,
  DONE_STATUSES,
  FRONTMATTER_ORDER,
  ITEM_KEY_RE,
  ItemFilter,
  ItemFrontmatterSchema,
  LabelEdits,
  PROJECT_FRONTMATTER_ORDER,
  PROJECT_KEY_RE,
  ProjectSchema,
  SCRATCH_DIR,
  SCRATCH_FRONTMATTER_ORDER,
  SCRATCH_ID_RE,
  ScratchFrontmatterSchema,
  STATUSES,
  TRANSITIONS,
  UMBRELLA_LABEL,
  UpdateItemInput,
  UpdateProjectInput,
  unknownFrontmatterKeys,
  type AgendaScope,
  type Cadence,
  type Item,
  type Project,
  type ScratchNote,
  type Status,
} from "./schema.js";
import { inSlices } from "./slices.js";
import {
  addDays,
  contentHash,
  createFileExclusive,
  endOfMonth,
  formatZodError,
  fromPosixPath,
  hasErrorCode,
  isTransientRenameError,
  isSettledForWindow,
  nowIso,
  pathExists,
  randomUUID,
  RANK_GAP,
  rankBetween,
  retryTransient,
  startOfMonth,
  startOfWeek,
  todayIso,
  toPosixPath,
  writeFileAtomic,
} from "./util.js";
import { UndoLog } from "./undo-log.js";
import { acquireWriteLock, WRITE_LOCK_DIR, WriteLockTimeoutError } from "./write-lock.js";

const execFileAsync = promisify(execFile);

/** How many files a re-key or a project delete names before it says "and N more". */
const MAX_FILES_NAMED = 10;

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}

/**
 * A write was refused because an item no longer has the status the caller
 * expected (TV-115). Nothing was written. `key` is the item that did not match,
 * which for `moveItem` can be a neighbour, and `status` is the one it has now.
 */
export class UnexpectedStatusError extends VaultError {
  readonly code = "UNEXPECTED_STATUS";

  constructor(
    message: string,
    readonly key: string,
    readonly status: Status,
  ) {
    super(message);
  }
}

/**
 * A re-key found a file already sitting at one of its new keys. That is either
 * another process that created there first, or a hand-edited item that will not
 * parse and so is missing from the index. Nothing was changed. `moveItemsToProject`
 * catches this and retries past `key`. Anything else lets the message through.
 */
class KeyTakenError extends VaultError {
  constructor(readonly key: string) {
    super(
      `${key} already has a file on disk that this vault did not know about ` +
        `(another process created it, or it will not parse). Nothing was changed.`,
    );
  }
}

export interface TransitionOptions {
  /** The status the item must have now, or nothing is written. Left out, any will do. */
  expectedStatus?: Status;
}

export interface MoveItemOptions {
  /** The status the moved item must have now, or nothing is written. Left out, any will do. */
  expectedStatus?: Status;
  /** The same for the item named in `after`. */
  expectedAfterStatus?: Status;
  /** The same for the item named in `before`. */
  expectedBeforeStatus?: Status;
}

export interface VaultOptions {
  /** Auto-commit every write to git, giving you free undo and an audit trail. */
  git?: boolean;
  /**
   * Absolute paths whose contents must never be copied into the vault —
   * OneDrive and SharePoint sync folders, whose whole point is that the
   * document has exactly one version.
   *
   * Empty by default, so the CLI and MCP server behave exactly as before
   * unless something configures this. Finding these roots is Windows-shaped
   * and per-user, so the desktop main process discovers them and passes them
   * in rather than the core going looking.
   */
  syncedRoots?: string[];
}

/** What `load()` found. */
export interface LoadResult {
  items: number;
  projects: number;
  /** Files that could not be read or parsed, and a folder that could not be listed. */
  errors: string[];
  notices: string[];
}

/** One file as `load()` parsed it. */
interface ParsedFile<T> {
  value: T;
  /** Frontmatter keys this build does not know, kept with it so every load can say so. */
  unknown: string[];
}

interface IndexRead {
  items: Map<string, Item>;
  projects: Map<string, Project>;
  errors: string[];
  notices: string[];
  itemFiles: ItemFiles;
  /** Folders that exist but could not be listed, with the reason. Their map above is empty and means nothing. */
  unlisted: { items?: string; projects?: string };
}

/**
 * Which files the items in the index came from, as of the read that filled it.
 * Only right after a read of the whole folder under the write lock
 * (freshWrite "all") does it say what is on disk, so only writes that
 * re-read everything (re-keying, deleting, hiding) use it.
 */
interface ItemFiles {
  /** Every filename that declared each key, in folder order. The last is the one in the index. */
  declaring: Map<string, string[]>;
  /** What the other files of those keys say, which the index does not have (TV-125). */
  shadowed: Array<{ name: string; item: Item }>;
  /** Files that could not be read or parsed, so the index has nothing from them. */
  unread: Array<{ name: string; error: unknown }>;
}

/** What can be told about an item file the index does not have (TV-119). */
interface UnreadItem {
  name: string;
  /** `items/<name>: <why it could not be read>` */
  line: string;
  /** Not set when the file cannot be opened. */
  text?: string;
  /** Its frontmatter, when that is a YAML mapping and only the schema refused it. */
  data?: Record<string, unknown>;
  /** Whether its text has a whole frontmatter block, well-formed or not. */
  whole: boolean;
  /** Whether its text leaves open whether the item has a parent, or which. */
  parentUnclear: boolean;
  /** It failed when the index was read, but reads as an item now. */
  readableNow: boolean;
  /** What it gives for these fields, in upper case, as far as its text shows. */
  says: { key: string[]; project: string[]; parent: string[] };
}

/** Why an item's own file, which is there, gave no item with its key (TV-127). */
class UnreadFile {
  /** `declares` is the key it has instead, when it can be read but is another item's (TV-131). */
  constructor(
    readonly name: string,
    readonly reason: string,
    readonly declares?: string,
  ) {}

  static ofOtherKey(name: string, declares: string): UnreadFile {
    return new UnreadFile(name, `it declares key: ${declares}`, declares);
  }

  get line(): string {
    return `items/${this.name}: ${this.reason}`;
  }

  /** What is wrong, after "its file". */
  get problem(): string {
    return this.declares ? "declares another key" : "cannot be read";
  }
}

/** What a write knows about the files it re-read under the lock. */
interface WriteScope {
  /** By key, the ones whose file is there but could not be read as that item. No write may replace them. */
  unread: Map<string, UnreadFile>;
}

interface Counters {
  [projectKey: string]: number;
}

/**
 * A subdivision of a section's window, for display only.
 *
 * Ranges rather than items on purpose. `items` below is already sorted by due
 * date — `sortByWorkOrder` compares dates before anything else, and everything
 * in a `due` section has one — so a band is a contiguous slice a consumer finds
 * by filtering on `dueDate`. Carrying the items again instead would duplicate
 * the whole section in a payload the MCP server has to fit inside 24k
 * characters, to say something the caller can already work out.
 */
export interface AgendaBand {
  label: string;
  from: string;
  to: string;
}

export interface AgendaSection {
  /**
   * What the section is, kept separate from the window it covers. "due" is
   * dated work landing inside the window; "recurring" is cadence work that has
   * no date and simply comes round again. Interleaving the two reads as though
   * the recurring items were also due, which they are not.
   */
  kind: "overdue" | "due" | "recurring";
  scope: AgendaScope;
  from?: string;
  to?: string;
  /**
   * Present on `due` only, and only for the scopes long enough to need it.
   * Absent everywhere else, so a consumer that ignores this reads exactly the
   * agenda it read before bands existed.
   *
   * Not on `recurring`: those items are listed because a cadence comes round
   * inside the window, and most carry no due date at all, so there is nothing
   * to band them by. Not on `overdue` either — it is anchored to "before the
   * reference date" rather than to the window, and subdividing "late" by how
   * late buries the oldest item at the bottom.
   */
  bands?: AgendaBand[];
  items: Item[];
}

export interface DeleteResult {
  key: string;
  /** Where the markdown went, relative to the vault root. */
  trashedTo: string;
  /** Where the attachment folder went, if the item had one. */
  attachmentsTrashedTo?: string;
  /** Items that linked to this one and now have a dangling link. */
  danglingBacklinks: string[];
}

export interface DeleteProjectResult {
  key: string;
  trashedTo: string;
  /** Items trashed alongside it, each restorable on its own. */
  items: DeleteResult[];
  /**
   * Item files that could not be read and that nothing ties to a project, each
   * with the reason. Any of them may have belonged to this one. At most ten,
   * then "and N more". Set only when there are any.
   */
  passedOver?: string[];
}

export interface MoveProjectResult {
  /** Every key that changed, old to new. */
  rekeyed: Array<{ from: string; to: string }>;
  /** Set when the moved item's parent stayed behind and the link was dropped. */
  parentDropped?: string;
  /**
   * Item files that could not be read and may name an old key, each with the
   * reason. A reference in one was not updated. At most ten, then "and N
   * more". Set only when there are any.
   */
  passedOver?: string[];
}

export interface BulkUpdateResult {
  updated: Item[];
  skipped: Array<{ key: string; reason: string }>;
}

export interface TrashEntry {
  /** Filename inside .trash — pass this to restoreItem. */
  file: string;
  key: string;
  trashedAt: string;
  summary?: string;
  hasAttachments: boolean;
}

export interface ScratchTrashEntry {
  /** Filename inside .trash/scratch — pass this to restoreScratch. */
  file: string;
  id: string;
  trashedAt: string;
  /** The note's first line, when the file still parses. */
  preview?: string;
}

export interface RemoveScratchResult {
  id: string;
  /** What restoreScratch takes to put it back. */
  file: string;
  /** Where the note went, relative to the vault root. */
  trashedTo: string;
}

/** Longer than any sane note, short enough that a runaway paste is refused. */
export const SCRATCH_MAX_CHARS = 100_000;

/** What Vault.isReady needs beyond the item, built once per listing. */
interface ReadinessContext {
  today: string;
  /** Keys of items that have at least one child still open. */
  openParents: Set<string>;
}

export interface GitStatus {
  /** Whether auto-commit was requested when the vault was opened. */
  enabled: boolean;
  gitAvailable: boolean;
  /** Also false for a repository git refuses to read, which `fault` then says. */
  isRepo: boolean;
  /**
   * Root of the repo the vault sits in, which is not necessarily the vault
   * itself — a vault kept inside a larger notes repo commits into that one.
   */
  repoRoot?: string;
  /** True when that repo ignores the vault, so writes are committed nowhere. */
  ignored: boolean;
  lastCommit?: { hash: string; subject: string; at: string };
  /** Why the most recent auto-commit did not happen, if it didn't. */
  lastError?: string;
  /**
   * Why git cannot read the repository or its newest commit, in the words
   * `history()` fails with. Not there when it can, and not for a vault with no
   * repository or no commits yet, which are normal states (TV-141).
   */
  fault?: string;
  /**
   * True only if a write right now would actually be committed. False does not
   * always mean that it would not be: with a `fault`, git may still be able to
   * commit on top of what it cannot read.
   */
  healthy: boolean;
}

export interface TurnOnHistoryOptions {
  /**
   * Written as repo-local config, never global: the app has no business
   * changing who the user is in every other repository on the machine.
   */
  identity?: { name: string; email: string };
  /**
   * Go ahead and start a repo of the vault's own inside an outer repo that
   * ignores it. Never the default. That nesting may be exactly what the user
   * wants, but it should be chosen, not come about as a side effect of a click.
   */
  allowNested?: boolean;
}

/**
 * Every outcome but `done` is something to explain rather than a failure,
 * because each one is a situation where the next step is the user's to take.
 */
export type TurnOnHistoryResult =
  | { outcome: "no-git" }
  | { outcome: "nested"; repoRoot: string }
  | { outcome: "needs-identity" }
  | { outcome: "done"; commit: { hash: string; subject: string } };

/** The subject of the commit that proves history works. */
export const TURN_ON_HISTORY_SUBJECT = "Turn on history";

/** The subject for what a write had changed when it failed partway. */
export const UNFINISHED_SUBJECT = "Record a write that did not finish";

export interface HistoryQuery {
  /**
   * One item's own changes, back to its creation. It is followed by its `id`
   * through key changes, the trash and restores, and a move of the vault's
   * folder inside its repository. An item it was copied from is not listed, nor
   * one that had this key before, with two exceptions. A single commit, on any
   * merged branch, replaced the one's file with the other's: that reads as an
   * `id` edited by hand. Or a merge itself edited this item's `id`, or put the
   * item at a key or folder path that the other one also had. Left out are
   * changes made on a parallel branch while the other one re-keyed, trashed and
   * restored, or moved the item (its vault's folder included), once the two are
   * merged. Mutually exclusive with project.
   */
  key?: string;
  /** One project's items and its project file. */
  project?: string;
  offset?: number;
  /** Default 25, capped at 100 — this returns a page, not a whole repo. */
  limit?: number;
}

/**
 * One commit that changed an item, and where the item's file was. The paths
 * start at the top of the repository, because the vault's folder can move in it.
 */
interface ItemCommit {
  hash: string;
  status: string;
  /** The file's blob before the commit. */
  before: string;
  path: string;
  /** Where the file came from, when this commit moved it to `path`. */
  from?: string;
  /** Where the file went, when this commit moved it away from `path`. */
  to?: string;
}

/** Why a git read gave nothing: a normal state without a history, or a fault. Neither when it did give something. */
interface Unread {
  noHistory?: HistoryPage["noHistory"];
  fault?: string;
}

/**
 * Takes out what may be set in the environment to change how git reads paths:
 * `check-ignore` fails when it finds one of them, whatever it is asked about.
 */
const PLAIN_PATHSPECS: NodeJS.ProcessEnv = {
  GIT_LITERAL_PATHSPECS: undefined,
  GIT_GLOB_PATHSPECS: undefined,
  GIT_NOGLOB_PATHSPECS: undefined,
  GIT_ICASE_PATHSPECS: undefined,
};

/** Set on every history read, so the user's git config cannot change its output. */
const HISTORY_CONFIG = [
  ...["-c", "core.quotepath=false"],
  ...["-c", "log.showRoot=true"],
  ...["-c", "diff.relative=false"],
];

/** The most that is read of one page's patches. */
const PATCH_LIMIT_MB = 32;

/**
 * Lines of context in a patch: more than any item file has, so that each patch
 * holds its whole file. The second is for a page that is over PATCH_LIMIT_MB
 * with the first, which takes a file of some thousand lines changed in most of
 * its commits. Files of up to 1,000 lines are still whole then.
 */
const PATCH_CONTEXT = [1_000_000, 1000];

/** What a failed git run printed on stderr, or "" when it never ran. */
function gitStderr(err: unknown): string {
  const { stderr } = (err ?? {}) as { stderr?: Buffer | string };
  return (stderr ?? "").toString().replace(/\r\n/g, "\n");
}

async function isFolder(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether there is nothing at all at `p`, not even a link whose target is gone. */
async function isAbsent(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return false;
  } catch (err) {
    return hasErrorCode(err, "ENOENT");
  }
}

/** How many item files one `git cat-file` reads while looking for an `id`. */
const ID_BATCH = 100;

export class Vault {
  readonly root: string;
  private readonly options: VaultOptions;
  private items = new Map<string, Item>();
  private projects = new Map<string, Project>();
  private itemFiles: ItemFiles = { declaring: new Map(), shadowed: [], unread: [] };
  private loaded = false;
  private lastResult: LoadResult = { items: 0, projects: 0, errors: [], notices: [] };
  /**
   * What `load()` last parsed each file to, by filename, for the next one to
   * reuse where the file's stat has not changed (load-cache.ts). The objects in
   * it are the ones in the index, so nothing may change an item in place.
   */
  private keptItems: ReadonlyMap<string, Kept<ParsedFile<Item>>> = new Map();
  private keptProjects: ReadonlyMap<string, Kept<ParsedFile<Project>>> = new Map();
  private readonly autoCommit: AutoCommit;
  /**
   * The last commit `gitStatus()` read, reported again for as long as the
   * newest one has this full hash. The commit itself cannot change under its
   * hash, but three things around it can, and are not seen until there is a new
   * commit or the vault is opened again: `git replace` gives it another subject
   * or date, the length of a short hash changes, or its parent goes missing,
   * which makes `git log` fail. Accepted, as all are rare (TV-120).
   */
  private lastCommitRead?: { fullHash: string; commit: NonNullable<GitStatus["lastCommit"]> };
  /**
   * This vault may have made a commit since the last `gitStatus()`, which then
   * starts reading it without waiting to hear that there is one. It decides
   * when that git starts, and never what is reported.
   */
  private newCommitLikely = false;
  /**
   * What the running write has changed and not committed yet, as absolute
   * paths. Kept apart from `writing` because a create, a scratch add and an
   * attachment's copy touch files without taking the write lock.
   */
  private readonly touched = new AsyncLocalStorage<Set<string>>();
  /** Set inside freshWrite, so a nested write knows the lock is already held, and what could not be read under it. */
  private readonly writing = new AsyncLocalStorage<WriteScope>();
  /**
   * Bumped when an outermost freshWrite starts and again when it ends, so a
   * load() whose read overlapped any part of a write in this process sees it
   * changed and does not swap what it read over the write's index (TV-84).
   */
  private writeGeneration = 0;
  /**
   * Bumped when a freshWrite("all") puts its read of the whole vault in the
   * index. Only such a write re-keys or deletes, so load()'s last attempt reads
   * everything again, rather than single items, if one ran (TV-103).
   */
  private wholeIndexWrites = 0;
  /** Outermost freshWrites in flight in this process, waiting on the lock or holding it. */
  private activeWrites = 0;
  /** Resolved when activeWrites drops to 0; load() waits on it. */
  private writesIdle?: { promise: Promise<void>; resolve: () => void };

  constructor(root: string, options: VaultOptions = {}) {
    this.root = path.resolve(root);
    this.options = options;
    this.autoCommit = new AutoCommit(this.root);
  }

  // ---------------------------------------------------------------- paths

  get itemsDir(): string {
    return path.join(this.root, "items");
  }

  get projectsDir(): string {
    return path.join(this.root, "projects");
  }

  get attachmentsDir(): string {
    return path.join(this.root, "attachments");
  }

  private get countersPath(): string {
    return path.join(this.root, ".counters.json");
  }

  itemPath(key: string): string {
    return path.join(this.itemsDir, `${key}.md`);
  }

  projectPath(key: string): string {
    return path.join(this.projectsDir, `${key}.md`);
  }

  attachmentDir(key: string): string {
    return path.join(this.attachmentsDir, key);
  }

  get trashDir(): string {
    return path.join(this.root, ".trash");
  }

  /**
   * Items and projects are trashed into separate folders. A project trashed
   * alongside items would produce `.trash/ACME-2026-07-25T...md`, which reads as
   * item key "ACME-2026" to anything parsing those filenames.
   */
  get itemTrashDir(): string {
    return path.join(this.trashDir, "items");
  }

  get projectTrashDir(): string {
    return path.join(this.trashDir, "projects");
  }

  get scratchDir(): string {
    return path.join(this.root, SCRATCH_DIR);
  }

  get scratchTrashDir(): string {
    return path.join(this.trashDir, SCRATCH_DIR);
  }

  private scratchPath(id: string): string {
    return path.join(this.scratchDir, `${id}.md`);
  }

  /**
   * Absolute path for a stored attachment. Accepts either separator, so
   * attachments written by an older build — or on another OS — still resolve.
   */
  resolveAttachment(storedPath: string): string {
    return path.resolve(this.root, fromPosixPath(toPosixPath(storedPath)));
  }

  // --------------------------------------------------------------- loading

  static async init(root: string, options: VaultOptions = {}): Promise<Vault> {
    const vault = new Vault(root, options);
    await fs.mkdir(vault.itemsDir, { recursive: true });
    await fs.mkdir(vault.projectsDir, { recursive: true });
    await fs.mkdir(vault.attachmentsDir, { recursive: true });
    if (!(await pathExists(vault.countersPath))) {
      await writeFileAtomic(vault.countersPath, "{}\n");
    }
    await vault.load();
    return vault;
  }

  static async open(root: string, options: VaultOptions = {}): Promise<Vault> {
    const vault = new Vault(root, options);
    if (!(await pathExists(vault.itemsDir))) {
      throw new VaultError(
        `No vault found at ${vault.root}. Run \`vault init\` there first, or point at a different directory.`,
      );
    }
    await vault.load();
    return vault;
  }

  /**
   * Rebuilds the in-memory index from disk. Cheap enough to call on any file change.
   *
   * It lists both folders and stats every file, and reads the ones that are
   * new or whose stat has changed since the last load (TV-105). load-cache.ts
   * has the rules, which fall back to reading wherever a stat proves nothing.
   * `full` reads every file whatever its stat says, for a refresh the user
   * asked for. A load inside a write reads every file too.
   *
   * A folder that exists and cannot be listed is reported in `errors`, and the
   * index keeps what it had from it. Emptying it would tell every caller that
   * the items had been deleted.
   *
   * Built into fresh maps and swapped in at the end, rather than clearing the
   * live ones first. Clearing up front left the vault genuinely empty across
   * every `await` in the read below, and a `load()` triggered by the file
   * watcher runs interleaved with whatever else is in flight — so a multi-step
   * write such as attaching four dropped files at once would hit a `getItem`
   * that threw "No item with key ...", losing the rest of the batch. Swapping
   * at the end means there is no window in which the index is wrong: it is the
   * old contents, then the new ones.
   *
   * Nor does it swap over a write in this process (TV-84). freshWrite re-reads
   * what it is about to change under the write lock and puts that in the
   * index, and a load whose read began before then, and ended while the write
   * was still running, would put the older copy back under it: a re-key
   * awaits allocateKey before rekeyItems walks the index, and would walk the
   * stale one. So a load first waits for this process's writes to finish, and
   * if one started or ended while it was reading, it reads again. A load that
   * keeps losing that race stops retrying after a few reads: it waits for the
   * writes to finish, swaps in its last read, and then reads again from disk,
   * under the write lock, every entry a write replaced while that read ran, or
   * everything if one of the writes had re-read everything (rereadReplaced).
   * Writes only ever put new objects in the maps, so an entry that is no
   * longer the object it was when the read began is one a write touched. Neither the read's copy of such an entry nor the write's
   * is sure to be the newer, since another process may have written it in
   * between; the file under the lock is. Every other entry, including one
   * another process changed, comes from the read. So the index left behind
   * is never staler than a plain read would leave it. A load inside a write
   * (which holds the lock) swaps at once, since waiting there would wait on
   * itself.
   */
  async load(options: { full?: boolean } = {}): Promise<LoadResult> {
    const nested = Boolean(this.writing.getStore());
    let read: IndexRead;
    for (let attempt = 1; ; attempt++) {
      if (!nested) await this.writesSettled();
      const generation = this.writeGeneration;
      // On the last attempt, shallow copies of what the index holds as the
      // read begins, to tell afterwards which entries a write replaced.
      const before =
        !nested && attempt >= MAX_LOAD_ATTEMPTS
          ? {
              items: new Map(this.items),
              projects: new Map(this.projects),
              wholeIndexWrites: this.wholeIndexWrites,
            }
          : undefined;
      read = await this.readIndex({ from: nested ? "disk" : options.full ? "disk, keeping" : "changed" });
      if (nested || generation === this.writeGeneration) {
        this.swapIndex(read);
        break;
      }
      if (before) {
        // Checked in the same synchronous run as the swap, so no write's fn
        // is left walking a map the swap replaced.
        while (this.activeWrites > 0) await this.writesSettled();
        const all = before.wholeIndexWrites !== this.wholeIndexWrites;
        const itemKeys = replacedKeys(before.items, this.items);
        const projectsReplaced = replacedKeys(before.projects, this.projects).length > 0;
        this.swapIndex(read);
        if (all || itemKeys.length || projectsReplaced) {
          read = await this.rereadReplaced(read, itemKeys, projectsReplaced, all);
        }
        break;
      }
    }
    this.lastResult = {
      items: this.items.size,
      projects: this.projects.size,
      errors: read.errors,
      notices: read.notices,
    };
    return this.lastResult;
  }

  /** What the most recent `load()` returned, for a caller that was handed an open vault. */
  get lastLoad(): LoadResult {
    return this.lastResult;
  }

  /**
   * load()'s last attempt: the entries a write in this process replaced while
   * the read ran, read again from disk under the write lock (TV-84). The read
   * may hold an older copy of them than the write did, or a newer one, if
   * another process wrote the same item after the write ended and before the
   * read reached its file. Under the lock neither this process's writes nor
   * another process's (on 0.12 or later, which takes the lock) can change
   * them, so what is on disk then is the answer.
   * Items are re-read by key; projects, which are few, all at once.
   *
   * `all` reads both folders again, for when one of the writes was a
   * freshWrite("all") (TV-103). Such a write may be a re-key that failed and
   * was undone, and the read may have seen the new files before they were
   * removed. Their keys are in the index neither before nor after, so nothing
   * would name them as replaced. Reading by key every key that only the read
   * has is no answer: it opens `items/<KEY>.md`, so it would drop an item whose
   * file has another name. This costs little more than going by key would, as
   * such a write has replaced every entry in the index.
   *
   * Nothing that takes the lock changes the index during that second read, and
   * that includes every project write. createItem takes none, so an item it
   * indexes meanwhile may be missing from the read, and is put back after the
   * swap. If `items/` cannot be listed this time, the items the writes replaced
   * are read by key after all, since the first read's copies of them may be
   * from before a rename or a delete.
   *
   * Returns what load() is to report: `read`, or the read that replaced it,
   * since errors in the first may be about files that were on their way out.
   *
   * If the lock cannot be had (the wait for it runs out, or the root is
   * read-only), the read stays as it was swapped in: what a plain
   * load() would leave, and the next load() reads them again. That is added to
   * `read` as a notice for load() to pass on, since the caller may have waited
   * 30 s for it. A wait that ran out does not say why: one process may have held the
   * lock throughout, or several in turn, so the notice does not either.
   * Only those two failures are taken this way (TV-90): freshWrite
   * reports the lock timeout as a VaultError, and a permission error can only
   * be the lock's mkdir, since the reads inside report theirs or skip the
   * file. Anything else is a bug or a broken vault, and load() rejects with it.
   */
  private async rereadReplaced(
    read: IndexRead,
    itemKeys: string[],
    projects: boolean,
    all: boolean,
  ): Promise<IndexRead> {
    try {
      // `all` is read inside rather than by freshWrite("all"), which throws if a
      // folder cannot be listed. Here that is an error to report, as in any load.
      return await this.freshWrite(all ? [] : itemKeys, async () => {
        if (!all && !projects) return read;
        const atStart = all ? new Map(this.items) : undefined;
        const again = await this.readIndex({ projectsOnly: !all });
        if (atStart) {
          const byKey = again.unlisted.items ? await this.readItemFiles(itemKeys) : undefined;
          // No await from here on, so nothing is indexed between the look and the swap.
          const live = this.items;
          const created = replacedKeys(atStart, live).filter((key) => !again.items.has(key));
          this.swapIndex(again);
          for (const key of created) {
            const item = live.get(key);
            if (item) this.items.set(key, item);
          }
          for (const [key, item] of byKey ?? []) {
            if (item instanceof UnreadFile) continue;
            if (item) this.items.set(key, item);
            else this.items.delete(key);
          }
          return again;
        }
        if (!again.unlisted.projects) this.projects = again.projects;
        return read;
      });
    } catch (err) {
      const code = ["EPERM", "EACCES", "EROFS"].find((c) => hasErrorCode(err, c));
      if (!code && !(err instanceof VaultError)) throw err;
      const why = code ? `it could not be created: ${code}` : "the wait for it ran out";
      const what = all
        ? ["the items", "the projects"]
        : [itemKeys.length ? `${itemKeys.length} item(s)` : "", projects ? "the projects" : ""];
      read.notices.push(
        `${WRITE_LOCK_DIR}: could not take the write lock (${why}), so ${what.filter(Boolean).join(" and ")} ` +
          "written during this load may be out of date until the next one",
      );
      return read;
    }
  }

  /** Resolves once no write in this process is waiting on the lock or holding it. */
  private async writesSettled(): Promise<void> {
    while (this.activeWrites > 0 && this.writesIdle) await this.writesIdle.promise;
  }

  /**
   * Swapped in synchronously, so no `await` falls between it and a caller's
   * next step. A folder that could not be listed leaves its half as it was.
   */
  private swapIndex(read: IndexRead): void {
    if (!read.unlisted.items) {
      this.items = read.items;
      this.itemFiles = read.itemFiles;
    }
    if (!read.unlisted.projects) this.projects = read.projects;
    this.loaded = true;
  }

  /**
   * Every item and project on disk.
   *
   * `from` is where a file whose stat has not changed comes from. `"disk"`, the
   * default, reads every file and is what everything under the write lock uses:
   * a write must not start from what an earlier load saw, however sure the stat
   * is. Only `load()` passes the others, which keep what they read for the next
   * load: `"changed"` reuses what the last one kept, and `"disk, keeping"` does
   * not.
   *
   * `projectsOnly` skips the items folder, for a write that reads no item
   * (freshWrite "projects").
   */
  private async readIndex(
    options: { projectsOnly?: boolean; from?: "disk" | "changed" | "disk, keeping" } = {},
  ): Promise<IndexRead> {
    const from = options.from ?? "disk";
    const reuse = async <T>(dir: string, kept: ReadonlyMap<string, Kept<T>>) => {
      if (from === "disk" || !(await statsAreTrusted(dir))) return undefined;
      return from === "changed" ? kept : new Map<string, Kept<T>>();
    };

    const projectFiles = await readFolder(
      this.projectsDir,
      parseProjectFile,
      await reuse(this.projectsDir, this.keptProjects),
    );
    const itemFiles: FolderRead<ParsedFile<Item>> = options.projectsOnly
      ? { files: [], kept: new Map() }
      : await readFolder(this.itemsDir, parseItemFile, await reuse(this.itemsDir, this.keptItems));
    if (from !== "disk") {
      if (!projectFiles.unlisted) this.keptProjects = projectFiles.kept;
      if (!itemFiles.unlisted) this.keptItems = itemFiles.kept;
    }

    const read: IndexRead = {
      items: new Map(),
      projects: new Map(),
      errors: [],
      notices: [],
      itemFiles: { declaring: new Map(), shadowed: [], unread: [] },
      unlisted: {},
    };
    this.collect("projects", projectFiles, read.projects, read);
    this.collect("items", itemFiles, read.items, read);
    return read;
  }

  /** One folder's files into `into`, by key, with its errors and notices added to `read`. */
  private collect<T extends Item | Project>(
    folder: "items" | "projects",
    found: FolderRead<ParsedFile<T>>,
    into: Map<string, T>,
    read: IndexRead,
  ): void {
    if (found.unlisted !== undefined) {
      const reason = formatZodError(found.unlisted);
      read.unlisted[folder] = reason;
      const left = this[folder].size ? "what was loaded from it before still stands" : "nothing in it is loaded";
      read.errors.push(`${folder}: the folder could not be listed, so ${left}: ${reason}`);
    }
    // In folder order, so that of two files declaring one key the same one wins every time.
    for (const file of found.files) {
      const where = path.join(folder, file.name);
      if ("error" in file) {
        read.errors.push(`${where}: ${formatZodError(file.error)}`);
        if (folder === "items") read.itemFiles.unread.push(file);
        continue;
      }
      const { value, unknown } = file.parsed;
      if (folder === "items") {
        const { declaring, shadowed } = read.itemFiles;
        const names = declaring.get(value.key) ?? [];
        const item = read.items.get(value.key);
        if (item) shadowed.push({ name: names[names.length - 1], item });
        declaring.set(value.key, [...names, file.name]);
      }
      into.set(value.key, value);
      // Loaded, but carrying frontmatter keys this build does not know. Kept and
      // written back (see ItemFrontmatterSchema), so not errors. `vault doctor`
      // lists them so that a typo in a hand edit is not ignored forever.
      if (unknown.length) {
        read.notices.push(`${where}: field(s) this build does not know: ${unknown.join(", ")}`);
      }
    }
  }

  /**
   * Run one read-modify-write of existing items under the vault's write lock,
   * on copies of them read from disk just now (TV-79).
   *
   * Every item write builds the whole item from the copy in `this.items` and
   * writes all of it back. That copy is as old as this process's last
   * `load()`: the MCP server reloads before each call, but a load goes through
   * every file in the vault, which leaves time for another process to write
   * one of them after it was looked at.
   * The write then put back the old values of every field it did not mean to
   * touch. That is how a comment on SA-436 undid a claim made 0.3s earlier.
   *
   * So the items a write is about to change are re-read from their files after
   * the lock is taken, and the lock is held until the write and its commit are
   * done. Another process running this build cannot write in between, so a
   * change to one field never reverts a change to another. Two writes to the
   * same field still both land, in turn, and the later one is what stays.
   *
   * `keys` may instead be a function that lists them once the lock is held,
   * for a write whose set of items is itself something another process can
   * change (`moveItem` may have to rank any item of a project, including one
   * created a moment ago).
   *
   * Two more forms cover the writes that read more than a known set of items
   * (TV-80). `"all"` re-reads the whole index, items and projects, as `load()`
   * does: for re-keying, deleting, restoring and hiding, which read a subtree,
   * backlinks or a project's open work and rewrite whatever references it.
   * `"projects"` re-reads only the project files, for a write that touches
   * projects and reads no item (update, unhide, reorder, restore a project).
   * Both refuse the write if a folder they need cannot be listed, since the
   * index would then be older than the lock, or empty.
   * An empty list takes the lock and re-reads nothing, for the scratch pad,
   * whose writes read their note from disk already and need only to not
   * interleave with each other.
   *
   * An item whose own file is there but cannot be read, or declares another
   * key, keeps the copy the index had, and is noted in the WriteScope (TV-127).
   * That copy may be older than the file, so it is good enough to read (a
   * neighbour's rank, a link's target) and never to write: `itemToWrite`
   * refuses, and `writeAndIndex` does if a caller forgot to ask.
   *
   * Re-entrant within one call chain (transition calls updateItem, addComment
   * calls addComments), so an inner write runs inside the outer one's lock
   * rather than waiting on it forever. Two unrelated calls in one process are
   * separate chains and take turns like two processes.
   */
  private async freshWrite<T>(
    keys: readonly string[] | (() => Promise<readonly string[]>) | "all" | "projects",
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.writing.getStore()) return fn();
    const scope: WriteScope = { unread: new Map() };
    return this.writing.run(scope, async () => {
      this.writeStarted();
      let release: () => Promise<void>;
      try {
        release = await acquireWriteLock(path.join(this.root, WRITE_LOCK_DIR));
      } catch (err) {
        this.writeEnded();
        if (err instanceof WriteLockTimeoutError) throw new VaultError(err.message);
        throw err;
      }
      try {
        if (keys === "all" || keys === "projects") {
          const read = await this.readIndex({ projectsOnly: keys === "projects" });
          for (const folder of ["items", "projects"] as const) {
            const reason = read.unlisted[folder];
            if (reason) {
              throw new VaultError(`Nothing was changed: the ${folder} folder could not be listed (${reason}).`);
            }
          }
          for (const { name, error } of read.itemFiles.unread) {
            const own = fileKey(name);
            // On a case-sensitive file system `acme-2.md` can sit beside ACME-2.md, and is not its file.
            if (read.itemFiles.declaring.get(own)?.includes(`${own}.md`)) continue;
            scope.unread.set(own, new UnreadFile(name, readFailure(error)));
          }
          for (const [key, names] of read.itemFiles.declaring) {
            for (const name of names) {
              const own = fileKey(name);
              if (own === key || !ITEM_KEY_RE.test(own) || scope.unread.has(own)) continue;
              if (read.itemFiles.declaring.get(own)?.includes(`${own}.md`)) continue;
              scope.unread.set(own, UnreadFile.ofOtherKey(name, key));
            }
          }
          // Swapped and then fn started with no await between, as below.
          if (keys === "all") {
            this.swapIndex(read);
            this.wholeIndexWrites++;
          } else this.projects = read.projects;
          return await this.recorded(fn);
        }
        const fresh = await this.readItemFiles(typeof keys === "function" ? await keys() : keys);
        // Applied and then fn started with no await between, so a load()
        // finishing elsewhere in this process cannot swap an older index in.
        for (const [key, item] of fresh) {
          if (item instanceof UnreadFile) scope.unread.set(key, item);
          else if (item) this.items.set(key, item);
          else this.items.delete(key);
        }
        return await this.recorded(fn);
      } finally {
        try {
          await release();
        } finally {
          this.writeEnded();
        }
      }
    });
  }

  /**
   * Run a write so that its commit holds the files it touched and no others
   * (TV-95). Every public method that changes a file runs in one, through
   * `freshWrite` or directly, and changes files only through the helpers that
   * record it: `writeItem`, `writeProject`, `writeCounters`, `moveFile`,
   * `removeFile`, or `touch` beside the change. A path that is not recorded
   * stays uncommitted, since nothing sweeps it up later.
   *
   * If `fn` throws with changes left on disk, they are committed as an
   * unfinished write. `commit` never throws, so the caller still gets the
   * error `fn` threw. A key counter on its own waits for the next commit
   * instead: a write that was refused or undone has nothing else to show.
   *
   * Nested calls record in the outermost one.
   */
  private async recorded<T>(fn: () => Promise<T>): Promise<T> {
    if (this.touched.getStore()) return fn();
    const touched = new Set<string>();
    return this.touched.run(touched, async () => {
      try {
        return await fn();
      } catch (err) {
        if ([...touched].every((p) => p === this.countersPath)) {
          if (this.options.git) this.autoCommit.putOff(touched);
        } else {
          await this.commit(UNFINISHED_SUBJECT);
        }
        throw err;
      }
    });
  }

  /**
   * Record paths as changed by the running write. After the change rather than
   * before it: a hand edit in a file that could not be written is not this
   * write's to commit.
   */
  private touch(...paths: string[]): void {
    const touched = this.touched.getStore();
    for (const p of paths) touched?.add(p);
  }

  /** Rename a file or a folder. A folder's path stands for everything in it. */
  private async moveFile(from: string, to: string): Promise<void> {
    await fs.rename(from, to);
    this.touch(from, to);
  }

  private async removeFile(filePath: string): Promise<void> {
    await fs.rm(filePath, { force: true });
    this.touch(filePath);
  }

  private writeStarted(): void {
    this.writeGeneration++;
    if (this.activeWrites++ === 0) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      this.writesIdle = { promise, resolve };
    }
  }

  private writeEnded(): void {
    this.writeGeneration++;
    if (--this.activeWrites === 0) {
      const idle = this.writesIdle;
      this.writesIdle = undefined;
      idle?.resolve();
    }
  }

  /**
   * Every item `moveItem` can read or write for `key`: the item, the named
   * neighbours (checked to be in its project), and every item of its project,
   * since `planRanking` reads all their ranks and may have to rank any of them.
   * Listed under the lock, so an item another process created there a moment
   * ago is included.
   *
   * A project's items are its `<PROJECT>-<n>.md` files, because a key is
   * issued from its project and re-keyed when the item moves (`rekeyItems`).
   * The items the index already places in the project are added too, so a
   * hand edit that broke that rule leaves nothing out that the index would
   * have used. Reading only these, not the whole vault, keeps the lock held
   * for a project's worth of files rather than every file in the vault.
   */
  private async projectItemKeys(key: string, neighbours: Array<string | undefined>): Promise<string[]> {
    const projects = new Set([key.slice(0, key.lastIndexOf("-"))]);
    const known = this.items.get(key)?.project;
    if (known) projects.add(known);

    const keys = new Set<string>([key]);
    for (const n of neighbours) if (n) keys.add(n);
    let files: string[] = [];
    try {
      files = await fs.readdir(this.itemsDir);
    } catch {
      // No items folder: nothing to add, and getItem will say so.
    }
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const fileKey = file.slice(0, -3);
      if ([...projects].some((p) => fileKey.startsWith(`${p}-`))) keys.add(fileKey);
    }
    for (const item of this.items.values()) {
      if (projects.has(item.project)) keys.add(item.key);
    }
    return [...keys];
  }

  /**
   * The current file of each key, or `null` for one that is no longer on disk
   * (deleted or re-keyed by another process), or an `UnreadFile` for one that
   * is there and cannot be opened, will not parse, or declares another key. A
   * file that another program holds open for a moment is tried again first.
   */
  private async readItemFiles(keys: readonly string[]): Promise<Map<string, Item | UnreadFile | null>> {
    const fresh = new Map<string, Item | UnreadFile | null>();
    await Promise.all(
      [...new Set(keys)].filter((key) => ITEM_KEY_RE.test(key)).map(async (key) => {
        try {
          const { value } = parseItemFile(await retryTransient(() => fs.readFile(this.itemPath(key), "utf8")));
          fresh.set(
            key,
            value.key === key ? value : UnreadFile.ofOtherKey(`${key}.md`, value.key),
          );
        } catch (err) {
          fresh.set(key, hasErrorCode(err, "ENOENT") ? null : new UnreadFile(`${key}.md`, readFailure(err)));
        }
      }),
    );
    return fresh;
  }

  /**
   * `getItem` for an item this write is about to replace. Refuses when its file
   * could not be read under the lock, since the index then has an older copy,
   * or none, and writing it would lose what is in the file (TV-127).
   */
  private itemToWrite(key: string): Item {
    const unread = this.writing.getStore()?.unread.get(key);
    if (unread) throw notWritable(key, unread);
    return this.getItem(key);
  }

  /**
   * The same for an item about to be trashed. One loaded from another file,
   * while the file with its name is some other item's, would take that file with
   * it (TV-131).
   */
  private itemToTrash(key: string, asked: string): Item {
    const own = this.writing.getStore()?.unread.get(key);
    const source = this.itemFiles.declaring.get(key)?.at(-1);
    if (own?.declares && source) {
      // Moved out first, not renamed: `source` can have the name it should get.
      const { second, named, taken } = this.inTheWay(own.name, own.declares, source);
      const inTheWay = second ?? named ?? taken;
      throw new VaultError(
        `${asked} was not trashed, and nothing was changed. items/${own.name} declares key: ${own.declares}, and ${key} ` +
          `was read from items/${source}. First move items/${own.name} out of items/, then rename items/${source} to ${key}.md. ` +
          (inTheWay
            ? `Do not put the first back as ${own.declares}.md while items/${inTheWay} is there` +
              (second ? `, which declares key: ${own.declares} too: keep only one of the two.` : ".")
            : `Then put the first back as ${own.declares}.md.`),
      );
    }
    return this.itemToWrite(key);
  }

  /** The files, of those `keys` name, that this write could not read as their items. */
  private unreadAmong(keys: readonly string[]): UnreadFile[] {
    const unread = this.writing.getStore()?.unread;
    return keys.flatMap((key) => unread?.get(key) ?? []);
  }

  /**
   * The file `key` has although the index has no such item, if that is so. One
   * deleted since the last load is no such file. That is only looked up here,
   * when there is a refusal to word.
   */
  private unreadFile(key: string): UnreadFile | undefined {
    const now = this.writing.getStore()?.unread.get(key);
    if (now) return now;
    const then = this.itemFiles.unread.find(({ name }) => fileKey(name) === key);
    if (!then || isGone(path.join(this.itemsDir, then.name))) return undefined;
    return new UnreadFile(then.name, readFailure(then.error));
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new VaultError("Vault not loaded. Call load() first.");
    }
  }

  // ------------------------------------------------------------- retrieval

  getItem(key: string): Item {
    this.assertLoaded();
    const item = this.items.get(key);
    if (!item) {
      const unread = this.unreadFile(key);
      if (unread) {
        const why = unread.declares ? "the file with that name declares another key" : "its file could not be read";
        throw new VaultError(`No item with key ${key} is loaded, because ${why}: ${unread.line}`);
      }
      const suggestion = this.nearestKey(key);
      throw new VaultError(
        `No item with key ${key}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`,
      );
    }
    return item;
  }

  /**
   * The item as its own file has it now, for a caller that wants to know what a
   * write would find, such as a dry run. `undefined` when it has no such file.
   * Throws the write's own refusal for a file that cannot be read or declares
   * another key. Changes nothing, the index included.
   */
  async readItemNow(key: string): Promise<Item | undefined> {
    const now = (await this.readItemFiles([key])).get(key);
    if (now instanceof UnreadFile) throw notWritable(key, now);
    return now ?? undefined;
  }

  hasItem(key: string): boolean {
    return this.items.has(key);
  }

  getProject(key: string): Project {
    this.assertLoaded();
    const project = this.projects.get(key);
    if (!project) {
      const known = [...this.projects.keys()].join(", ") || "none yet";
      throw new VaultError(`No project with key ${key}. Known projects: ${known}`);
    }
    return project;
  }

  /**
   * Projects in manual order where one has been set, alphabetical by key
   * otherwise. No sort option, because the fallback already covers both: a vault
   * where nothing has been dragged reads exactly as it did before ranks existed.
   */
  listProjects(): Project[] {
    this.assertLoaded();
    return [...this.projects.values()].sort(compareProjectsByRank);
  }

  private nearestKey(key: string): string | undefined {
    const prefix = key.split("-")[0];
    return [...this.items.keys()].find((k) => k.startsWith(prefix));
  }

  /**
   * One page of the items a filter matches, and how many match in all.
   *
   * `unmatchedLinkTargets` is there only when `linkTargets` was passed: the
   * entries that found nothing. It is worked out over every match rather than
   * the page, so an item on page 2 does not make its link look unmatched. An
   * entry whose item another filter left out is in it too.
   */
  listItems(filterInput: Partial<ItemFilter> = {}): {
    total: number;
    items: Item[];
    unmatchedLinkTargets?: string[];
  } {
    const filter = ItemFilter.parse(filterInput);
    const { matched, byLink } = this.sortedMatches(filter);
    return {
      total: matched.length,
      items: matched.slice(filter.offset, filter.offset + filter.limit),
      ...(byLink && filter.linkTargets ? { unmatchedLinkTargets: byLink.unmatched(matched) } : {}),
    };
  }

  /**
   * Every item a filter matches, in the same order as `listItems` but with no
   * page size. It filters and sorts once, where reading page after page does
   * both again for each one (TV-104). The array is the caller's to change.
   */
  listEveryItem(filterInput: Partial<Omit<ItemFilter, "limit" | "offset">> = {}): Item[] {
    return this.sortedMatches(ItemFilter.parse(filterInput)).matched;
  }

  /** What `listItems` and `listEveryItem` share: every match, in order, in a new array. */
  private sortedMatches(filter: ItemFilter): { matched: Item[]; byLink: ReturnType<typeof linkFilter> } {
    this.assertLoaded();
    const statuses = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : undefined;
    const text = filter.text?.toLowerCase();
    /*
     * Folded once here rather than per item. Both reporter and assignee are
     * typed free-hand into a suggestion menu that already folds spellings of one
     * person together (knownPeople), so a filter that did not fold would
     * contradict the menu offering it: pick "Dan Okafor" from the menu and it
     * must still find the item that was written "dan okafor".
     */
    const reporter = filter.reporter?.trim().toLowerCase();
    const assignee = filter.assignee?.trim().toLowerCase();
    const byLink = linkFilter(filter);
    // Built once for the whole list: the open-children rule would otherwise
    // scan every item once per candidate.
    const readiness = filter.ready ? this.readinessContext() : undefined;

    const matched = [...this.items.values()].filter((item) => {
      if (filter.project && item.project !== filter.project) return false;
      if (filter.type && item.type !== filter.type) return false;
      if (statuses && !statuses.has(item.status)) return false;
      if (readiness && !this.readyGiven(item, readiness)) return false;
      if (filter.priority && item.priority !== filter.priority) return false;
      if (filter.cadence && item.cadence !== filter.cadence) return false;
      if (filter.category && item.category !== filter.category) return false;
      if (assignee && item.assignee?.trim().toLowerCase() !== assignee) return false;
      if (reporter && item.reporter?.trim().toLowerCase() !== reporter) return false;
      if (filter.parent && item.parent !== filter.parent) return false;
      if (filter.label && !item.labels.includes(filter.label)) return false;
      if (filter.open && DONE_STATUSES.includes(item.status)) return false;
      if (filter.dueBefore && (!item.dueDate || item.dueDate > filter.dueBefore)) return false;
      if (filter.dueAfter && (!item.dueDate || item.dueDate < filter.dueAfter)) return false;
      if (filter.startBefore && (!item.startDate || item.startDate > filter.startBefore)) return false;
      if (filter.startAfter && (!item.startDate || item.startDate < filter.startAfter)) return false;
      if (byLink && !byLink.matches(item)) return false;
      if (text) {
        const haystack = [
          item.summary,
          item.description,
          item.category ?? "",
          item.labels.join(" "),
          item.reporter ?? "",
          item.assignee ?? "",
        ]
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(text)) return false;
      }
      return true;
    });

    /*
     * Ranks are per project and every project numbers its own from the same
     * gap, so comparing ranks across projects would interleave columns into a
     * meaningless order. A rank listing that spans projects therefore groups by
     * project first, in the sidebar's order (listProjects), and applies the
     * column order within each. A listing filtered to one project is
     * unaffected, since every item shares the same group.
     */
    if (filter.sort === "rank") {
      const projectOrder = new Map(this.listProjects().map((p, i) => [p.key, i]));
      const groupOf = (item: Item) => projectOrder.get(item.project) ?? projectOrder.size;
      matched.sort((a, b) => {
        const group = groupOf(a) - groupOf(b);
        if (group !== 0) return group;
        if (a.project !== b.project) return a.project.localeCompare(b.project);
        return compareByRank(a, b);
      });
    } else {
      matched.sort(sortByWorkOrder);
    }
    return { matched, byLink };
  }

  /** Direct children of an item — stories under an epic, subtasks under a task. */
  children(key: string): Item[] {
    this.assertLoaded();
    return [...this.items.values()].filter((i) => i.parent === key).sort(sortByWorkOrder);
  }

  /**
   * Items that link to this one, or name it in `dependsOn`, so the UI can
   * show backlinks. Each item appears once, whichever way it refers here.
   */
  backlinks(key: string): Item[] {
    this.assertLoaded();
    return [...this.items.values()].filter(
      (i) =>
        i.key !== key &&
        (i.dependsOn.includes(key) || i.links.some((l) => l.type === "item" && l.target === key)),
    );
  }

  /** Items whose `dependsOn` names this one: what is waiting on it. */
  dependents(key: string): Item[] {
    this.assertLoaded();
    return [...this.items.values()]
      .filter((i) => i.key !== key && i.dependsOn.includes(key))
      .sort(sortByWorkOrder);
  }

  /**
   * This item's `dependsOn` keys, each resolved to the item it names, or to
   * `undefined` for a key that names no item (an older build's re-key, a hand
   * edit, a trashed item). In the order the list holds them.
   */
  dependencies(key: string): Array<{ key: string; item: Item | undefined }> {
    const item = this.getItem(key);
    return item.dependsOn.map((dep) => ({ key: dep, item: this.items.get(dep) }));
  }

  /**
   * Whether an item is ready to start: what `vault_ready` and `vault ready`
   * list. All of these must hold:
   *
   * - it is `todo` and nobody is assigned;
   * - every `dependsOn` key names an item that is `done` or `disregard`. A key
   *   naming no item counts as unmet, never as met: an item whose blocker was
   *   lost should stay out of the ready set until someone looks;
   * - it is not an umbrella: not an epic, not an item with open children (the
   *   work is in the children), and not labelled `umbrella` (for a task that
   *   is one in practice, which neither structural rule catches);
   * - it is not recurring, since a cadence item is ticked off, not claimed;
   * - its `startDate`, if any, is not after `today`.
   */
  isReady(item: Item, today: string = todayIso()): boolean {
    this.assertLoaded();
    return this.readyGiven(item, this.readinessContext(today));
  }

  private readinessContext(today: string = todayIso()): ReadinessContext {
    const openParents = new Set<string>();
    for (const i of this.items.values()) {
      if (i.parent && !DONE_STATUSES.includes(i.status)) openParents.add(i.parent);
    }
    return { today, openParents };
  }

  private readyGiven(item: Item, ctx: ReadinessContext): boolean {
    if (item.status !== "todo") return false;
    if (item.assignee?.trim()) return false;
    if (item.type === "epic") return false;
    if (item.labels.includes(UMBRELLA_LABEL)) return false;
    if (ctx.openParents.has(item.key)) return false;
    if (item.cadence !== "none") return false;
    if (item.startDate && item.startDate > ctx.today) return false;
    return item.dependsOn.every((dep) => {
      const blocker = this.items.get(dep);
      return blocker !== undefined && DONE_STATUSES.includes(blocker.status);
    });
  }

  agenda(scope: AgendaScope, reference = todayIso()): AgendaSection[] {
    this.assertLoaded();
    const open = [...this.items.values()].filter((i) => !DONE_STATUSES.includes(i.status));

    const overdue = open
      .filter((i) => i.dueDate && i.dueDate < reference)
      .sort(sortByWorkOrder);

    // Every scope in AGENDA_SCOPES must appear here or this stops compiling,
    // which is the whole reason the list is a shared constant.
    const ranges: Record<AgendaScope, { from: string; to: string; cadences: Cadence[] }> = {
      today: { from: reference, to: reference, cadences: ["daily"] },
      week: {
        from: startOfWeek(reference),
        to: addDays(startOfWeek(reference), 6),
        cadences: ["daily", "weekly"],
      },
      nextWeek: {
        from: addDays(startOfWeek(reference), 7),
        to: addDays(startOfWeek(reference), 13),
        cadences: ["daily", "weekly"],
      },
      // One fourteen-day range, not two seven-day ones stacked. Building this
      // in the UI from agenda("week") + agenda("nextWeek") is the tempting
      // shortcut and it is wrong: `overdue` is computed against `reference` and
      // ignores `to` entirely, so both calls return the same overdue items and
      // the union lists each of them twice. The dedup below — and overdue
      // winning the tie for an item due earlier this week — only holds inside
      // a single call.
      twoWeeks: {
        from: startOfWeek(reference),
        to: addDays(startOfWeek(reference), 13),
        cadences: ["daily", "weekly"],
      },
      month: {
        from: startOfMonth(reference),
        to: endOfMonth(reference),
        cadences: ["daily", "weekly", "monthly"],
      },
      // Rolling, not calendar: today sits at the start of its own window rather
      // than somewhere in the middle of one, so a due date three weeks out is
      // visible here on any day of the month, which is what "next 30 days"
      // means and what `month` cannot say on the 28th.
      next30Days: {
        from: reference,
        to: addDays(reference, 30),
        cadences: ["daily", "weekly", "monthly"],
      },
    };

    const { from, to, cadences } = ranges[scope];

    // Each item lands in exactly one section, or the day's work gets
    // double-counted. Something due last Tuesday is inside this week's window
    // *and* overdue; overdue is the more useful framing, and it is listed first,
    // so it wins.
    const isOverdue = new Set(overdue.map((i) => i.key));
    const due = open
      .filter((i) => i.dueDate && i.dueDate >= from && i.dueDate <= to && !isOverdue.has(i.key))
      .sort(sortByWorkOrder);

    // A recurring item that also carries a due date belongs under "due" — that
    // is the one with a deadline attached.
    //
    // Ticked items drop out, but only once the tick covers the rest of the
    // window: see isSettledForWindow. Today's daily task still belongs in the
    // week's agenda, because it comes round again tomorrow.
    const alreadyListed = new Set([...overdue, ...due].map((i) => i.key));
    const recurring = open
      .filter(
        (i) =>
          cadences.includes(i.cadence) &&
          !alreadyListed.has(i.key) &&
          !isSettledForWindow(i, reference, to),
      )
      .sort(sortByWorkOrder);

    const sections: AgendaSection[] = [];
    if (overdue.length) {
      sections.push({ kind: "overdue", scope, to: reference, items: overdue });
    }
    sections.push({
      kind: "due",
      scope,
      from,
      to,
      bands: bandsForWindow(scope, reference, from, to),
      items: due,
    });
    if (recurring.length) {
      sections.push({ kind: "recurring", scope, from, to, items: recurring });
    }
    return sections;
  }

  // --------------------------------------------------------------- writing

  /**
   * Validate, write, index, commit. Every item mutation goes through here.
   *
   * The validation is the point: writing an item that does not satisfy the
   * schema produces a file that throws on the next `load()`, so the item
   * silently disappears from every view and turns up in `load().errors`
   * instead. Cheaper to reject it here, where there is a caller to tell.
   */
  private async writeAndIndex(next: Item, exclusive = false): Promise<Item> {
    const unread = exclusive ? undefined : this.writing.getStore()?.unread.get(next.key);
    if (unread) throw notWritable(next.key, unread);
    const frontmatter = ItemFrontmatterSchema.parse(stripDescription(next));
    const item: Item = { ...frontmatter, description: next.description };
    await this.writeItem(item, exclusive);
    this.items.set(item.key, item);
    return item;
  }

  private async persist(next: Item, message: string): Promise<Item> {
    const item = await this.writeAndIndex(markDriftIfChanged(next));
    await this.commit(message);
    return item;
  }

  private async writeAndIndexProject(next: Project, exclusive = false): Promise<Project> {
    const frontmatter = ProjectSchema.parse(stripDescription({ ...next }));
    const project: Project = { ...frontmatter, description: next.description };
    await this.writeProject(project, exclusive);
    this.projects.set(project.key, project);
    return project;
  }

  private async persistProject(next: Project, message: string): Promise<Project> {
    const project = await this.writeAndIndexProject(next);
    await this.commit(message);
    return project;
  }

  async createProject(input: {
    key: string;
    name: string;
    description?: string;
    category?: string;
    lead?: string;
    startDate?: string;
    dueDate?: string;
    jiraProjectKey?: string;
  }): Promise<Project> {
    this.assertLoaded();
    // Two guards against a project another process created after this one
    // loaded (TV-83). The check runs on the project files as re-read under the
    // write lock, so two writers on this build never both pass it. And the file
    // is claimed with an exclusive create, as an item's is, so a writer that
    // takes no lock (0.11.0 and before), or a project file on disk that failed
    // to parse and so is missing from the index, is refused rather than
    // replaced: the rename an ordinary write ends with would overwrite it.
    return this.freshWrite("projects", async () => {
      if (this.projects.has(input.key)) {
        throw new VaultError(`Project ${input.key} already exists`);
      }
      const now = nowIso();
      const frontmatter = ProjectSchema.parse({
        key: input.key,
        name: input.name,
        category: input.category,
        lead: input.lead,
        status: "active",
        startDate: input.startDate,
        dueDate: input.dueDate,
        jiraProjectKey: input.jiraProjectKey,
        created: now,
        updated: now,
      });
      let project: Project;
      try {
        project = await this.writeAndIndexProject(
          { ...frontmatter, description: input.description ?? "" },
          true,
        );
      } catch (err) {
        if (hasErrorCode(err, "EEXIST")) throw await this.projectFileTaken(input.key);
        throw err;
      }
      // `init` made this one and committed nothing. A vault's first project is
      // the first write after it, often from another process.
      this.touch(this.countersPath);
      await this.commit(`Add project ${frontmatter.key}`);
      return project;
    });
  }

  /**
   * The refusal for an exclusive create of a project file, or a restore of a
   * trashed one (TV-130), that found one already there (TV-87). Under the
   * write lock the index was just re-read, so a file that parses would normally
   * have been caught before the write. One that is here anyway failed to parse,
   * and so appears in no view, or declares another key than its filename, and is
   * indexed under that one (TV-92), or was written a moment ago by a build that
   * takes no lock.
   * "Project OPS already exists" would send the user looking for a project
   * they cannot find in the first two cases, so those name the file instead.
   */
  private async projectFileTaken(key: string): Promise<VaultError> {
    try {
      const { data } = parseFrontmatter(await fs.readFile(this.projectPath(key), "utf8"));
      const declared = ProjectSchema.parse(data).key;
      if (declared !== key) {
        return new VaultError(
          `projects/${key}.md already exists but declares key: ${declared}, so it is read as project ` +
            `${declared} and there is no project ${key}. Correct its key or its filename first.`,
        );
      }
      return new VaultError(`Project ${key} already exists`);
    } catch {
      return new VaultError(
        `projects/${key}.md already exists but could not be read, so project ${key} ` +
          `appears in no view. Fix or remove that file first (vault doctor reports what is wrong with it).`,
      );
    }
  }

  async createItem(rawInput: unknown): Promise<Item> {
    return this.recorded(async () => {
      const item = await this.writeNewItem(rawInput);
      await this.commit(`Add ${item.key}: ${item.summary}`);
      return item;
    });
  }

  /**
   * Everything createItem does except the commit: validate, allocate a key,
   * claim it by creating the file exclusively, index it. Split out so a caller
   * that writes more than the item (promoteScratch) can commit the lot once.
   * The key-collision retry stays in here, around the write alone, because a
   * retry has to re-allocate before anything else is touched.
   */
  private async writeNewItem(rawInput: unknown): Promise<Item> {
    this.assertLoaded();
    const input = CreateItemInput.parse(rawInput);

    if (!this.projects.has(input.project)) {
      const known = [...this.projects.keys()].join(", ") || "none yet";
      throw new VaultError(
        `Project ${input.project} does not exist. Create it first. Known projects: ${known}`,
      );
    }
    if (input.parent) this.assertParentValid(input.type, input.parent);
    const dependsOn = this.checkDependsOn(undefined, input.parent, input.dependsOn ?? [], [], false);

    const now = nowIso();

    // An item can be born in_progress — CreateItemInput takes any status and
    // there is no transition here to hang the rule on — so it gets the same
    // stamp updateItem would have given it.
    const status = input.status ?? "todo";

    const draft = {
      id: randomUUID(),
      project: input.project,
      type: input.type,
      summary: input.summary,
      status,
      priority: input.priority ?? "medium",
      parent: input.parent,
      category: input.category,
      labels: input.labels ?? [],
      components: input.components ?? [],
      assignee: input.assignee,
      reporter: input.reporter,
      startDate:
        status === "in_progress"
          ? startDateOnPickup(input.startDate, input.dueDate)
          : input.startDate,
      dueDate: input.dueDate,
      estimate: input.estimate,
      cadence: input.cadence ?? "none",
      dependsOn,
      links: (input.links ?? []).map((l) => ({ ...l, addedAt: l.addedAt ?? now })),
      attachments: [],
      comments: [],
      sync: { state: "never" as const },
      created: now,
      updated: now,
    };

    // Allocate, then claim the key by creating its file exclusively. Another
    // process (the MCP server beside the app, say) can allocate the same number
    // from the same `.counters.json`, because nothing serializes the two.
    // Whichever creates the file first keeps the key, and the other comes back
    // round from past it. The same guard stops a hand-broken item file, one
    // that is on disk but missing from the index, from being written over.
    let above = 0;
    for (let attempt = 1; ; attempt++) {
      const key = await this.allocateKey(input.project, above);
      // Only now is there a key to close a cycle on. An existing item can
      // already name this key, left dangling by a hand edit or a re-key. A
      // refusal here has advanced the counter, so it burns this one key; it
      // takes a dangling dependency on the very next key to get here at all.
      this.assertNoDependencyCycle(key, dependsOn);
      const frontmatter = ItemFrontmatterSchema.parse({ ...draft, key });
      try {
        return await this.writeAndIndex(
          { ...frontmatter, description: input.description ?? "" },
          true,
        );
      } catch (err) {
        if (!hasErrorCode(err, "EEXIST")) throw err;
        if (attempt >= MAX_KEY_ATTEMPTS) {
          throw new VaultError(
            `Could not find a free key in ${input.project} after ${attempt} tries. ` +
              `Something else is creating items there as fast as this can.`,
          );
        }
        above = Number.parseInt(key.slice(input.project.length + 1), 10);
      }
    }
  }

  /**
   * Everything a single-item update does short of touching disk: parse the
   * patch, check the transition and parent are legal, merge, stamp the
   * in_progress start date and `updated`, and re-validate the whole item.
   *
   * Shared by updateItem and updateItems so the bulk path cannot drift from
   * the single-item one on the start-date stamp, the transition table, or
   * parent validity — a copy would pass review today and silently stop
   * stamping startDate the next time that rule changes.
   */
  private mergeUpdate(key: string, rawPatch: unknown, editedDependsOn?: string[]): Item {
    const existing = this.itemToWrite(key);
    const patch = UpdateItemInput.parse(rawPatch);
    // A list from addDependsOn/removeDependsOn (applyDependsOnEdits), which
    // may carry malformed entries already on the item; a replacement in the
    // patch has had every key format-checked above.
    const nextDependsOn = editedDependsOn ?? patch.dependsOn;

    if (patch.status && patch.status !== existing.status) {
      this.assertTransitionAllowed(existing.status, patch.status);
    }
    const nextType = patch.type ?? existing.type;
    const nextParent = patch.parent === undefined ? existing.parent : patch.parent ?? undefined;
    if (nextParent) this.assertParentValid(nextType, nextParent, key);
    // A new parent is checked against the dependencies already held as well,
    // since re-parenting under an item this one waits on is the same deadlock
    // as adding that dependency.
    const parentChanged = nextParent !== existing.parent;
    const dependsOn =
      nextDependsOn !== undefined || parentChanged
        ? this.checkDependsOn(
            key,
            nextParent,
            nextDependsOn ?? existing.dependsOn,
            existing.dependsOn,
            parentChanged,
          )
        : undefined;
    // Moving this item also gives everything beneath it new ancestors, and a
    // descendant already waiting on one of them would never become ready.
    if (parentChanged) this.assertNoDescendantWaitsOnAncestor(key, nextParent);

    const merged: Record<string, unknown> = { ...existing };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (field === "description") continue;
      merged[field] = value === null ? undefined : value;
    }
    if (nextDependsOn !== undefined) merged.dependsOn = dependsOn;
    // Picking work up dates it. This sits here rather than in transition()
    // because vault_update_item and `vault set --status` both patch status
    // directly, and a rule one level up would silently skip them.
    if (patch.status === "in_progress" && existing.status !== "in_progress") {
      merged.startDate = startDateOnPickup(
        merged.startDate as string | undefined,
        merged.dueDate as string | undefined,
      );
    }
    merged.updated = nowIso();

    const description = patch.description ?? existing.description;
    const frontmatter = ItemFrontmatterSchema.parse(stripDescription(merged));
    return { ...frontmatter, description };
  }

  /**
   * `rawPatch` is an UpdateItemInput, optionally with `addLabels` and
   * `removeLabels` (see LabelEdits). Those two are resolved against the item
   * as it is on disk at the moment of the write (freshWrite re-reads it under
   * the write lock), so a caller adding one label never has to read the list
   * first and cannot clobber a label another writer added, even one added
   * during this call by another process on this build.
   * Passing them together with `labels` is refused: a replace and an
   * edit of the same list in one call has no single obvious meaning.
   */
  async updateItem(key: string, rawPatch: unknown): Promise<Item> {
    return this.freshWrite([key], async () => {
      // Drift is recomputed in persist(), not here: addLink and removeLink never
      // come through this method, and a rule at this level silently skipped them.
      const { patch, dependsOn } = this.applyDependsOnEdits(key, this.applyLabelEdits(key, rawPatch));
      return this.persist(this.mergeUpdate(key, patch, dependsOn), `Update ${key}`);
    });
  }

  /**
   * Turns `addDependsOn`/`removeDependsOn` (see DependsOnEdits) into the
   * edited `dependsOn` list, by the same rules as applyLabelEdits: resolved
   * against the item as re-read under the write lock, a no-op add or remove is silent, and a
   * key in both lists, or either list beside `dependsOn`, is refused.
   *
   * The list comes back beside the patch rather than inside it, because the
   * patch's `dependsOn` is a replacement and every key in it must look like a
   * key. An edited list carries the entries already on the item as they are,
   * a malformed one included, so an add is not refused for an entry it did
   * not touch. mergeUpdate then checks only what was added (checkDependsOn).
   */
  private applyDependsOnEdits(
    key: string,
    rawPatch: unknown,
  ): { patch: unknown; dependsOn?: string[] } {
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
      return { patch: rawPatch };
    }
    const { addDependsOn, removeDependsOn, ...rest } = rawPatch as Record<string, unknown>;
    if (addDependsOn === undefined && removeDependsOn === undefined) return { patch: rawPatch };

    const edits = DependsOnEdits.parse({ addDependsOn, removeDependsOn });
    if (rest.dependsOn !== undefined) {
      throw new VaultError(
        "Pass either dependsOn (replaces the whole list) or addDependsOn/removeDependsOn (edits it), not both.",
      );
    }
    const both = (edits.addDependsOn ?? []).filter((k) => edits.removeDependsOn?.includes(k));
    if (both.length) {
      throw new VaultError(
        `${[...new Set(both)].join(", ")} is in both addDependsOn and removeDependsOn.`,
      );
    }

    const remove = new Set(edits.removeDependsOn ?? []);
    const dependsOn = this.itemToWrite(key).dependsOn.filter((dep) => !remove.has(dep));
    for (const dep of edits.addDependsOn ?? []) {
      if (!dependsOn.includes(dep)) dependsOn.push(dep);
    }
    return { patch: rest, dependsOn };
  }

  /**
   * Turns `addLabels`/`removeLabels` into the plain `labels` array
   * mergeUpdate expects, and returns any other patch untouched. Adding a
   * label the item already has, or removing one it does not, is a silent
   * no-op, as in the bulk path. A label named in both lists is refused rather
   * than resolved by an order the caller cannot see.
   */
  private applyLabelEdits(key: string, rawPatch: unknown): unknown {
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) return rawPatch;
    const { addLabels, removeLabels, ...rest } = rawPatch as Record<string, unknown>;
    if (addLabels === undefined && removeLabels === undefined) return rawPatch;

    const edits = LabelEdits.parse({ addLabels, removeLabels });
    if (rest.labels !== undefined) {
      throw new VaultError(
        "Pass either labels (replaces the whole list) or addLabels/removeLabels (edits it), not both.",
      );
    }
    const both = (edits.addLabels ?? []).filter((label) => edits.removeLabels?.includes(label));
    if (both.length) {
      throw new VaultError(
        `${[...new Set(both)].map((l) => `"${l}"`).join(", ")} is in both addLabels and removeLabels.`,
      );
    }

    // Appends only what is missing rather than reusing resolveLabels' "add",
    // which rebuilds the list through a Set: that would also fold a duplicate
    // a hand edit left in the file, so a no-op add could still change the
    // label set and mark a pushed item drifted.
    const remove = new Set(edits.removeLabels ?? []);
    const labels = this.itemToWrite(key).labels.filter((label) => !remove.has(label));
    for (const label of edits.addLabels ?? []) {
      if (!labels.includes(label)) labels.push(label);
    }
    return { ...rest, labels };
  }

  /**
   * Apply one patch to many items as a single unit: validate every candidate
   * before writing any of them, then write and commit once for the batch.
   *
   * Two passes rather than one because there is no rollback — writeFileAtomic
   * is atomic per file only, and a throw partway through a loop would leave
   * the earlier files written with no way back. Building every candidate in
   * memory first means nothing touches disk until the whole set is known to
   * be acceptable.
   */
  async updateItems(keys: string[], rawPatch: unknown): Promise<BulkUpdateResult> {
    return this.freshWrite(keys, async () => {
      this.assertLoaded();
      const patch = BulkUpdateInput.parse(rawPatch);

      const candidates: Item[] = [];
      const skipped: Array<{ key: string; reason: string }> = [];

      for (const key of keys) {
        try {
          const resolved: Record<string, unknown> = { ...patch };
          if (patch.labels) {
            const existing = this.itemToWrite(key);
            resolved.labels = resolveLabels(existing.labels, patch.labels);
          }
          candidates.push(this.mergeUpdate(key, resolved));
        } catch (err) {
          skipped.push({
            key,
            reason: err instanceof VaultError ? err.message : formatZodError(err),
          });
        }
      }

      const updated: Item[] = [];
      try {
        for (const next of candidates) {
          updated.push(await this.writeAndIndex(markDriftIfChanged(next)));
        }
      } finally {
        // A genuine I/O failure partway through still commits whatever reached
        // disk before rethrowing — leaving written-but-uncommitted files would
        // put a hole in the audit trail --git exists to provide, and the
        // validation pass above means a failure here is a disk problem rather
        // than a rejected edit.
        if (updated.length) {
          const message =
            updated.length === 1 ? `Update ${updated[0].key}` : `Update ${updated.length} items`;
          await this.commit(message);
        }
      }

      return { updated, skipped };
    });
  }

  /**
   * Add a different set of `dependsOn` keys to each of several items, written
   * and committed once for the lot. For `vault deps import-links`, which moves
   * a vault's dependency links onto the field in one commit.
   *
   * Each item goes through mergeUpdate, so the usual checks apply: a missing
   * key, the item itself, an ancestor and a cycle are refused. Each refused
   * item is skipped with its reason, and the rest are still written. Keys an
   * item already holds are left alone, so running the same additions twice
   * changes nothing the second time and writes nothing at all.
   *
   * Every accepted item is indexed before the next is checked, so the cycle
   * check sees the earlier additions in the same batch: A gaining B and B
   * gaining A in one call cannot both get through, as they would if each were
   * checked only against what is on disk.
   */
  async addDependencies(
    additions: ReadonlyArray<{ key: string; add: readonly string[] }>,
    message: string,
  ): Promise<BulkUpdateResult> {
    return this.freshWrite(additions.map((a) => a.key), async () => {
      this.assertLoaded();
      const originals = new Map<string, Item>();
      const candidates: Item[] = [];
      const skipped: Array<{ key: string; reason: string }> = [];

      for (const { key, add } of additions) {
        try {
          const existing = this.itemToWrite(key);
          const fresh = add.filter((dep) => !existing.dependsOn.includes(dep));
          if (!fresh.length) continue;
          // Passed as the edited list, not a { dependsOn } replacement: a
          // replacement shape-checks every key, and would skip an item that
          // already holds a hand-malformed entry.
          const next = this.mergeUpdate(key, {}, [...existing.dependsOn, ...fresh]);
          if (!originals.has(key)) originals.set(key, existing);
          this.items.set(key, next);
          candidates.push(next);
        } catch (err) {
          skipped.push({
            key,
            reason: err instanceof VaultError ? err.message : formatZodError(err),
          });
        }
      }

      // The last candidate for a key holds every addition made to it.
      const finals = [...new Map(candidates.map((c) => [c.key, c])).values()];
      const updated: Item[] = [];
      try {
        for (const next of finals) {
          updated.push(await this.writeAndIndex(markDriftIfChanged(next)));
        }
      } finally {
        // Anything not written goes back to what is on disk, so the index never
        // holds a dependency the files do not.
        const written = new Set(updated.map((i) => i.key));
        for (const [key, original] of originals) {
          if (!written.has(key)) this.items.set(key, original);
        }
        if (updated.length) await this.commit(message);
      }

      return { updated, skipped };
    });
  }

  /**
   * Move an item to `status`, if the workflow allows it.
   *
   * With `expectedStatus`, refused with an `UnexpectedStatusError` and nothing
   * written when the item, as re-read under the write lock, has any other
   * status. Being at `status` already counts as any other. Checked before the
   * workflow, so a caller with a stale view is told where the item is now.
   */
  async transition(key: string, status: Status, opts: TransitionOptions = {}): Promise<Item> {
    const { expectedStatus } = readExpected(opts, ["expectedStatus"]);
    return this.freshWrite([key], async () => {
      if (expectedStatus) assertStatus(this.itemToWrite(key), expectedStatus);
      return this.updateItem(key, { status });
    });
  }

  /**
   * Take a `todo` item for `agent`: set the assignee and move it to
   * `in_progress` (startDate is stamped by mergeUpdate's usual rule) in one
   * write and one commit.
   *
   * Refused when someone else holds the item, naming the holder, and when the
   * item is not `todo`, naming its status. A `todo` item already assigned to
   * this same agent (an orchestrator pre-assigning it) is claimed normally.
   * Calling again for an item this agent already holds in `in_progress` is
   * a success that writes nothing and reports `alreadyHeld`, so a worker that
   * crashed between its claim and its own check can simply claim again.
   *
   * The check runs on the item as re-read from disk under the vault's write
   * lock (freshWrite), so of two processes on this build claiming the same
   * item at once, the second is refused. A process on an older build takes
   * no lock, and against one of those the later write still wins. Readiness
   * (open blocked-by links) is not checked here.
   */
  async claim(key: string, agent: string): Promise<{ item: Item; alreadyHeld: boolean }> {
    return this.freshWrite([key], async () => {
      const name = agent.trim();
      if (!name) throw new VaultError("An agent name is required to claim an item.");
      if (name.length > 120) {
        throw new VaultError("An agent name can be at most 120 characters, the same as an assignee.");
      }
      const existing = this.itemToWrite(key);
      const holder = existing.assignee?.trim() || undefined;

      if (holder && holder !== name) {
        throw new VaultError(`${key} is already claimed by ${holder} (status ${existing.status}).`);
      }
      if (holder === name && existing.status === "in_progress") {
        return { item: existing, alreadyHeld: true };
      }
      if (existing.status !== "todo") {
        throw new VaultError(`${key} is ${existing.status}, not todo, so it cannot be claimed.`);
      }
      const item = await this.persist(
        this.mergeUpdate(key, { assignee: name, status: "in_progress" }),
        `Claim ${key} for ${name}`,
      );
      return { item, alreadyHeld: false };
    });
  }

  /**
   * Record that a recurring item was done for the period containing `on`.
   *
   * Deliberately not a status change. `done` means "this item is finished and
   * should stop appearing", which is right when you abandon a habit and wrong
   * when you perform one — so a tick leaves `status` untouched and appends to
   * the item's own history instead. The agenda then hides the item until its
   * cadence comes round again (see `isSettledForWindow`).
   *
   * Idempotent: ticking twice on the same date is a no-op rather than an error,
   * because a double-click on the UI's ✓ should not be a failure state.
   *
   * The commit message names the completion rather than reusing `updateItem`'s
   * generic `Update ${key}`, so the history stays greppable even though the
   * frontmatter is already the authoritative record.
   */
  async tickItem(key: string, on: string = todayIso()): Promise<Item> {
    return this.freshWrite([key], async () => {
      const existing = this.itemToWrite(key);
      if (existing.cadence === "none") {
        throw new VaultError(
          `${key} has no cadence, so a tick has no period to apply to. Give it one ` +
            `(${CADENCES.filter((c) => c !== "none").join("|")}), or transition it to done instead.`,
        );
      }
      if (existing.completions.includes(on)) return existing;

      // Sorted so the file stays stable regardless of the order ticks arrive in —
      // backfilling a missed day should not reshuffle the whole list in the diff.
      const completions = [...existing.completions, on].sort();
      return this.persist(
        { ...existing, completions, updated: nowIso() },
        `Complete ${key} (${existing.cadence} ${on})`,
      );
    });
  }

  /**
   * Remove one recorded completion. A ✓ with no undo is a trap, and a mis-tick
   * otherwise has to be fixed by hand-editing the file.
   *
   * Unlike `tickItem` this does not require a cadence: clearing an item's
   * cadence should not strand the completions it already accumulated.
   */
  async untickItem(key: string, on: string = todayIso()): Promise<Item> {
    return this.freshWrite([key], async () => {
      const existing = this.itemToWrite(key);
      if (!existing.completions.includes(on)) return existing;

      return this.persist(
        {
          ...existing,
          completions: existing.completions.filter((done) => done !== on),
          updated: nowIso(),
        },
        `Undo completion of ${key} (${on})`,
      );
    });
  }

  async addComment(key: string, body: string, author = "me"): Promise<Item> {
    return (await this.addComments([key], body, author))[0];
  }

  /**
   * One comment on many items, written and committed once (TV-16). A release
   * that comments on every item it shipped used to take one call and one
   * commit per item.
   *
   * All or nothing, unlike updateItems' skip-and-report. A comment cannot be
   * removed, so a call that partly landed and is then retried would leave
   * duplicates on the items that took the first time. Every key is checked
   * before anything is written, and one error lists every unknown key.
   * Repeated keys are folded, keeping the first occurrence's place, so a key
   * named twice gets one comment.
   */
  async addComments(keys: string[], body: string, author = "me"): Promise<Item[]> {
    return this.freshWrite(keys, async () => {
      this.assertLoaded();
      if (keys.length === 0) {
        throw new VaultError("Name at least one item to comment on");
      }
      const unique = [...new Set(keys)];
      // One key keeps the single item's own message, with its "did you mean" hint.
      if (unique.length === 1) this.itemToWrite(unique[0]);
      const unread = this.unreadAmong(unique);
      if (unread.length) {
        throw new VaultError(
          [
            `No comment was added, and nothing was changed. The file of ${unread.length} item(s) ${problemOf(unread)}. ${fixFirst(...unread)}:`,
            ...nameFiles(unread.map((u) => u.line)),
          ].join("\n"),
        );
      }
      const unknown = unique.filter((k) => !this.items.has(k));
      if (unknown.length) {
        throw new VaultError(
          `No comment was added. ${unknown.length === 1 ? "This item does" : "These items do"} not exist: ${unknown.join(", ")}`,
        );
      }
      const text = body.trim();
      if (!text) {
        throw new VaultError("A comment needs a body");
      }

      const at = nowIso();
      const candidates = unique.map((k) => {
        const existing = this.getItem(k);
        return {
          ...existing,
          comments: [...existing.comments, { author, at, body: text }],
          updated: at,
        };
      });

      const written: Item[] = [];
      try {
        for (const next of candidates) {
          written.push(await this.writeAndIndex(markDriftIfChanged(next)));
        }
      } finally {
        // As in updateItems: an I/O failure partway still commits what reached
        // disk, so the history has no written-but-uncommitted hole.
        if (written.length) {
          await this.commit(
            written.length === 1 ? `Comment on ${written[0].key}` : `Comment on ${written.length} items`,
          );
        }
      }
      return written;
    });
  }

  async addLink(
    key: string,
    link: { type: string; target: string; label?: string },
  ): Promise<Item> {
    return (await this.addLinkIfNew(key, link)).item;
  }

  /**
   * `addLink`, reporting whether a link was actually stored. A link is
   * identified by `(type, target, label)`, so one item can be both
   * `discovered-from` and `blocked-by` the same item (TV-14). Only an exact
   * repeat is a no-op, and `added: false` says so rather than letting the
   * caller read success into it. A missing label and an empty one are the same
   * label.
   */
  async addLinkIfNew(
    key: string,
    link: { type: string; target: string; label?: string },
  ): Promise<{ item: Item; added: boolean }> {
    const { item, results } = await this.addLinks(key, [link]);
    return { item, added: results[0].added };
  }

  /**
   * Add several links to one item in one write and one commit (TV-16), and
   * report per link whether it was stored.
   *
   * Identity is `(type, target, label)` as in TV-14, with a missing and an
   * empty label the same. An exact repeat of a link already on the item, or of
   * one earlier in the same batch, is skipped rather than stored twice.
   *
   * All or nothing: every `item` target is checked before anything is written,
   * and one error names every missing one. If nothing is new, nothing is
   * written.
   */
  async addLinks(
    key: string,
    links: Array<{ type: string; target: string; label?: string }>,
  ): Promise<{ item: Item; results: Array<{ type: string; target: string; label?: string; added: boolean }> }> {
    return this.freshWrite([key, ...links.filter((l) => l.type === "item").map((l) => l.target)], async () => {
      const existing = this.itemToWrite(key);
      if (links.length === 0) {
        throw new VaultError("Name at least one link to add");
      }
      const missing = [
        ...new Set(links.filter((l) => l.type === "item" && !this.items.has(l.target)).map((l) => l.target)),
      ];
      // A target already loaded is linked to even if its file cannot be read
      // now: only its key is needed. One that never loaded is not vouched for.
      if (missing.some((target) => this.unreadFile(target))) {
        const named = missing.map((target) => {
          const file = this.unreadFile(target);
          if (!file) return target;
          return `${target}, whose file ${file.declares ? file.problem : "could not be read"} (${file.line})`;
        });
        throw new VaultError(`No link was added. Not loaded in this vault: ${named.join("; ")}`);
      }
      if (missing.length === 1 && links.length === 1) {
        throw new VaultError(`Cannot link to ${missing[0]} — no such item in this vault`);
      }
      if (missing.length) {
        throw new VaultError(
          `No link was added. ${missing.length === 1 ? "This item does" : "These items do"} not exist in this vault: ${missing.join(", ")}`,
        );
      }

      const identity = (l: { type: string; target: string; label?: string }) =>
        JSON.stringify([l.type, l.target, l.label ?? ""]);
      const seen = new Set(existing.links.map(identity));
      const at = nowIso();
      const stored: Array<Record<string, unknown>> = [];
      const results = links.map((link) => {
        const id = identity(link);
        const added = !seen.has(id);
        if (added) {
          seen.add(id);
          // Built from the known input fields rather than by spreading `link`.
          // Stored links keep fields from a newer build (TV-11), so the link
          // schema no longer rejects an extra key, and a spread would write
          // whatever else the caller's object carried (the desktop IPC handler
          // passes the renderer's through unchecked). Keeping unknown fields is
          // for what is already on disk, not for keys a caller hands in.
          stored.push({
            type: link.type,
            target: link.target,
            ...(link.label !== undefined ? { label: link.label } : {}),
            addedAt: at,
          });
        }
        return {
          type: link.type,
          target: link.target,
          ...(link.label !== undefined ? { label: link.label } : {}),
          added,
        };
      });
      if (stored.length === 0) return { item: existing, results };

      const item = await this.persist(
        {
          ...existing,
          links: [...existing.links, ...stored] as Item["links"],
          updated: at,
        },
        stored.length === 1 ? `Link ${key} -> ${stored[0].target}` : `Link ${key} -> ${stored.length} targets`,
      );
      return { item, results };
    });
  }

  /**
   * Remove the one link named by `target`, `type` and `label`. Links are
   * identified by `(type, target, label)`, and a label of `""` names the
   * unlabelled link. Leaving `type` or `label` out widens the match to every
   * type or every label on that target.
   *
   * When the arguments match exactly one link, that link goes. When they match
   * more than one, this refuses, lists what matched, and removes nothing,
   * rather than guessing or taking them all (TV-35). It used to take them all
   * when `type` was left out; nothing in the repo calls it that way since the
   * desktop ✕ started passing the clicked row's full identity (TV-20).
   *
   * With both `type` and `label` given, several matches can only be exact
   * duplicates of one identity, left by a hand edit (say one entry with no
   * label and one with `label: ""`). There is no way to tell those apart, so
   * all of them go.
   */
  async removeLink(
    key: string,
    target: string,
    type?: Item["links"][number]["type"],
    label?: string,
  ): Promise<Item> {
    return this.freshWrite([key], async () => {
      const existing = this.itemToWrite(key);
      const matches = (l: Item["links"][number]) =>
        l.target === target &&
        (type === undefined || l.type === type) &&
        (label === undefined || (l.label ?? "") === label);
      const matched = existing.links.filter(matches);
      if (matched.length === 0) throw noSuchLink(key, target, type, label);
      if (matched.length > 1 && (type === undefined || label === undefined)) {
        throw ambiguousLinks(key, target, type, matched, "remove");
      }
      const links = existing.links.filter((l) => !matches(l));
      return this.persist({ ...existing, links, updated: nowIso() }, `Unlink ${key} -> ${target}`);
    });
  }

  /**
   * Change one link's label where it stands (TV-12). A remove and an add would
   * build a fresh entry: a new `addedAt`, the end of the list, and none of the
   * fields a newer build put on it (kept since TV-11). This spreads the stored
   * entry instead, so all three survive and only the label changes.
   *
   * The link is picked by `type` and `target`, narrowed by `label` (its current
   * label; `""` names the unlabelled one). With `label` left out and more than
   * one link matching, this refuses and lists the labels, as `removeLink` does.
   *
   * `newLabel: ""` removes the label key rather than storing an empty string,
   * so the result reads like a link added without one. A `newLabel` another
   * link with the same type and target already carries is refused, since two
   * entries would then share one identity. A `newLabel` equal to the current
   * label writes nothing and reports `changed: false`.
   *
   * Drift needs no code here: `persist` runs `markDriftIfChanged`, and every
   * link's label is in the pushable hash.
   */
  async relabelLink(
    key: string,
    link: { type: Item["links"][number]["type"]; target: string; label?: string; newLabel: string },
  ): Promise<{ item: Item; changed: boolean }> {
    return this.freshWrite([key], async () => {
      const existing = this.itemToWrite(key);
      const { type, target, label, newLabel } = link;
      const candidates = existing.links
        .map((l, index) => ({ l, index }))
        .filter(({ l }) => l.type === type && l.target === target);
      const matched = candidates.filter(({ l }) => label === undefined || (l.label ?? "") === label);
      if (matched.length === 0) throw noSuchLink(key, target, type, label);
      if (matched.length > 1) {
        throw ambiguousLinks(
          key,
          target,
          type,
          matched.map(({ l }) => l),
          "relabel",
        );
      }
      const { l: old, index } = matched[0];
      if ((old.label ?? "") === newLabel) return { item: existing, changed: false };
      if (candidates.some(({ l }) => (l.label ?? "") === newLabel)) {
        const taken = newLabel === "" ? "an unlabelled" : `a "${newLabel}"`;
        throw new VaultError(`${key} already has ${taken} ${type} link to ${target}`);
      }

      // A copy of the stored entry at the same index keeps addedAt, the link's
      // position and any unknown fields. Key order inside the entry is not ours to
      // keep: the schema parse in persist writes known keys in schema order and
      // unknown ones after.
      const next: Item["links"][number] = { ...old, label: newLabel };
      if (newLabel === "") delete next.label;
      const links = existing.links.slice();
      links[index] = next;
      const item = await this.persist({ ...existing, links, updated: nowIso() }, `Relabel ${key} -> ${target}`);
      return { item, changed: true };
    });
  }

  /**
   * Attach a file. `copy: true` brings it into the vault (good for small
   * documents you want versioned); `copy: false` records a pointer to where it
   * already lives (good for a 200MB video or a file on a network share).
   *
   * Copying out of a synced folder is refused rather than quietly downgraded —
   * see the check below for why the honest failure lives here and the smooth
   * gesture lives in the caller.
   */
  async addAttachment(
    key: string,
    sourcePath: string,
    opts: { copy?: boolean; title?: string } = {},
  ): Promise<Item> {
    return this.recorded(() => this.attach(key, sourcePath, opts));
  }

  private async attach(
    key: string,
    sourcePath: string,
    opts: { copy?: boolean; title?: string },
  ): Promise<Item> {
    // Before the copy, so that a refusal leaves no file behind and replaces none.
    const own = (await this.readItemFiles([key])).get(key);
    if (own instanceof UnreadFile) throw notWritable(key, own);
    this.getItem(key);
    const copy = opts.copy ?? true;
    const absSource = path.resolve(sourcePath);

    let stat;
    try {
      stat = await fs.stat(absSource);
    } catch {
      throw new VaultError(`Cannot read ${absSource} — check the path exists`);
    }
    if (!stat.isFile()) {
      throw new VaultError(`${absSource} is not a file`);
    }

    // A file in a OneDrive or SharePoint folder already has exactly one
    // authoritative version, which is the reason it is there. Copying it into
    // the vault creates a second one that starts diverging the moment either
    // is edited — the failure this rule exists to prevent.
    //
    // Refusing rather than silently downgrading to `copy: false` keeps the API
    // honest: a caller that asked for a copy and got a link should be told.
    // Callers that want the gesture to stay smooth — the app's drop handler —
    // catch this shape by checking first and passing `copy: false` themselves,
    // so the downgrade is visible at the surface where a person can see it.
    if (copy) {
      const syncedRoot = syncedRootFor(absSource, this.options.syncedRoots ?? []);
      if (syncedRoot) {
        throw new VaultError(
          `${path.basename(absSource)} is inside a synced folder (${syncedRoot}), where it already has one authoritative version. ` +
            `Copying it into the vault would create a second one that diverges — attach it without copying to link it where it lives.`,
        );
      }
    }

    if (!copy) {
      return this.addLink(key, {
        type: "file",
        target: absSource,
        label: opts.title ?? path.basename(absSource),
      });
    }

    const destDir = this.attachmentDir(key);
    await fs.mkdir(destDir, { recursive: true });
    const destPath = path.join(destDir, path.basename(absSource));
    // Before the copy, unlike the rest: one that fails partway has still
    // replaced what was there.
    this.touch(destPath);
    await fs.copyFile(absSource, destPath);
    // Stored POSIX-style so the vault survives being opened on another OS.
    const relative = toPosixPath(path.relative(this.root, destPath));

    // Only the item write takes the lock, not the copy above: a large file
    // can take longer to copy than a lock is allowed to look alive for.
    return this.freshWrite([key], async () => {
      const [unread] = this.unreadAmong([key]);
      if (unread) {
        throw new VaultError(
          `${relative} was copied into the vault but not recorded on ${key}, because the item's file ` +
            `${unread.problem} now. ${fixFirst(unread)}, then attach it again: ${unread.line}`,
        );
      }
      const existing = this.getItem(key);
      // Re-attaching a file of the same name replaces its entry. Spread the old
      // one first so a field a newer build put on it survives (TV-11); every
      // known field is set below, so none of the old values leak through.
      const replaced = existing.attachments.find((a) => a.path === relative);

      return this.persist(
        {
          ...existing,
          attachments: [
            ...existing.attachments.filter((a) => a.path !== relative),
            {
              ...replaced,
              path: relative,
              title: opts.title ?? path.basename(absSource),
              bytes: stat.size,
              addedAt: nowIso(),
            },
          ],
          updated: nowIso(),
        },
        `Attach ${path.basename(absSource)} to ${key}`,
      );
    });
  }

  /**
   * Records the outcome of a Jira push so drift detection has a baseline.
   *
   * Every known sync field is set here, so a `jiraId` not passed is dropped as
   * before. The stored block is spread first only so that a field a newer build
   * added to it survives an older build's push (TV-11).
   */
  async markPushed(key: string, jiraKey: string, jiraId?: string): Promise<Item> {
    return this.freshWrite([key], async () => {
      const existing = this.itemToWrite(key);
      return this.persist(
        {
          ...existing,
          sync: {
            ...existing.sync,
            jiraKey,
            jiraId,
            lastPushedAt: nowIso(),
            contentHash: contentHash(pushableFields(existing)),
            state: "pushed",
          },
          updated: nowIso(),
        },
        `Mark ${key} pushed as ${jiraKey}`,
      );
    });
  }

  // ------------------------------------------------------- manual ordering

  /**
   * Place an item manually: after one neighbour, before another, or between two
   * when a card is dropped in the middle of a column. Pass neither to send it to
   * the end of its project.
   *
   * `after` and `before` are list positions — the item after another has the
   * higher rank. Naming one side is enough: "before X" means *immediately*
   * before X. Two that are in the wrong order are refused. Next to an item that
   * is closed when this one is open, or the other way round, it takes its place
   * when its status changes to match (see `planRanking`).
   *
   * Writes the moved item, and any other the new place cannot be had without:
   * `planRanking` says which. Those get a rank and keep their `updated`.
   * Refused, with nothing written, if the file of one of them cannot be read.
   * One that is only passed over does not stop the move (TV-127).
   *
   * `opts` gives the status the item and each named neighbour must have, as
   * re-read under the write lock. The first that has another, in that order,
   * refuses the move with an `UnexpectedStatusError` and nothing written. A
   * neighbour matters as much as the item: if the only one named was closed
   * since the caller read it, the item gets a rank among the closed ones and is
   * not listed where it was dropped. A neighbour whose status is expected must
   * be readable, since an older copy cannot say what its status is now.
   */
  async moveItem(
    key: string,
    position: { after?: string; before?: string } = {},
    opts: MoveItemOptions = {},
  ): Promise<Item> {
    const options = ["expectedStatus", "expectedAfterStatus", "expectedBeforeStatus"] as const;
    const expected = readExpected(opts, options);
    // Ignored there, one would look checked. Any other extra key still is ignored.
    const misplaced = options.find((name) => (position as MoveItemOptions)[name] !== undefined);
    if (misplaced) {
      throw new VaultError(
        `${misplaced} goes in moveItem's third argument, not in the second with after and before. Nothing was changed.`,
      );
    }
    const neighbours = [
      { side: "after", key: position.after, option: "expectedAfterStatus" },
      { side: "before", key: position.before, option: "expectedBeforeStatus" },
    ] as const;
    for (const { side, key: neighbour, option } of neighbours) {
      if (expected[option] && !neighbour) {
        throw new VaultError(`${option} was given without ${side}, so there is no item to check. Nothing was changed.`);
      }
    }
    return this.freshWrite(() => this.projectItemKeys(key, [position.after, position.before]), async () => {
      const item = this.itemToWrite(key);
      if (expected.expectedStatus) assertStatus(item, expected.expectedStatus);
      if (position.after === key || position.before === key) {
        throw new VaultError(`Cannot position ${key} relative to itself`);
      }

      for (const { key: k, option } of neighbours) {
        if (!k) continue;
        const neighbour = this.getItem(k);
        if (neighbour.project !== item.project) {
          throw new VaultError(
            `${neighbour.key} is in ${neighbour.project}, not ${item.project} — ranks are per project`,
          );
        }
        const status = expected[option];
        if (!status) continue;
        const [unread] = this.unreadAmong([k]);
        if (unread) {
          throw new VaultError(
            `${key} was not moved, and nothing was changed, because the status of ${k} cannot be checked: ` +
              `its file ${unread.problem}. ${fixFirst(unread)}: ${unread.line}`,
          );
        }
        assertStatus(neighbour, status, `, so ${key} was not moved`);
      }

      const ranks = planRanking(
        [...this.items.values()].filter((i) => i.project === item.project),
        item,
        {
          after: position.after ? this.getItem(position.after) : undefined,
          before: position.before ? this.getItem(position.before) : undefined,
        },
      );
      if (!ranks) {
        throw new VaultError(
          `Cannot place ${key} after ${position.after} and before ${position.before}: ` +
            `${position.before} does not come after ${position.after}`,
        );
      }

      // The plan may go by an older rank of an item whose file cannot be read
      // now, but it may not write that item.
      const unread = this.unreadAmong([...ranks.keys()]);
      if (unread.length) {
        throw new VaultError(
          [
            `${key} was not moved, and nothing was changed. That place needs a new rank on ${unread.length} other ` +
              `item(s) whose file ${problemOf(unread)}. ${fixFirst(...unread)}:`,
            ...nameFiles(unread.map((u) => u.line)),
          ].join("\n"),
        );
      }

      // In the plan's order, which ends with the moved item. The others keep
      // their `updated`: nobody moved them, and it is what a reader sorts by to
      // see what someone worked on.
      for (const [other, rank] of ranks) {
        if (other !== key) await this.writeAndIndex({ ...this.getItem(other), rank });
      }
      return this.persist({ ...item, rank: ranks.get(key), updated: nowIso() }, `Reorder ${key}`);
    });
  }

  // ----------------------------------------------------------------- trash

  /**
   * Move an item to `.trash/` instead of unlinking it.
   *
   * Recovery deliberately does not depend on git: the file is still on disk and
   * `restoreItem` puts it back, so undo works even when auto-commit is off or
   * the vault was never `git init`ed. Refuses to orphan children unless
   * `cascade` is set — a dangling parent is invisible in every view and only
   * surfaces when `doctor` runs.
   *
   * Refused too, with `cascade` or without, while a file that cannot be read
   * could be a child of an item that would go (TV-122). `onPassedOver` is
   * called after the delete with the files in other projects, or showing none,
   * that do not say whose child they are, each with the reason. At most ten,
   * then "and N more", and only when there are any.
   */
  async deleteItem(
    key: string,
    opts: { cascade?: boolean; onPassedOver?: (files: string[]) => void } = {},
  ): Promise<DeleteResult[]> {
    return this.freshWrite("all", async () => {
      this.getItem(key);
      const item = this.itemToTrash(key, key);
      const below = this.descendants(key);
      // Before the question of cascade, so that nobody agrees to a cascade that is then refused.
      const passedOver = await this.assertNoChildOrphaned([item, ...below]);

      if (below.length && !opts.cascade) {
        throw new VaultError(
          `${key} has ${below.length} item(s) beneath it: ${below.map((i) => i.key).join(", ")}. ` +
            `Re-parent them, delete them first, or pass cascade to trash the lot together.`,
        );
      }

      // Deepest first, so a partial failure never leaves a parent pointing at
      // something already gone.
      const doomed = [...below.reverse(), item];
      // An item loaded from a copy under another name can have a file of its own
      // name that is broken or another item's, and trashing would take that one.
      for (const target of doomed) this.itemToTrash(target.key, key);
      const results: DeleteResult[] = [];
      for (const target of doomed) {
        results.push(await this.trashOne(target));
      }

      await this.commit(
        doomed.length > 1 ? `Trash ${key} and ${doomed.length - 1} descendant(s)` : `Trash ${key}`,
      );
      if (passedOver.length) opts.onPassedOver?.(nameFiles(passedOver.map((u) => u.line)));
      return results;
    });
  }

  /** Everything beneath an item, breadth-first. */
  descendants(key: string): Item[] {
    this.assertLoaded();
    const out: Item[] = [];
    const queue = [key];
    while (queue.length) {
      const current = queue.shift() as string;
      for (const child of this.children(current)) {
        out.push(child);
        queue.push(child.key);
      }
    }
    return out;
  }

  private async trashOne(item: Item): Promise<DeleteResult> {
    await fs.mkdir(this.itemTrashDir, { recursive: true });
    // Colons are illegal in Windows filenames, so the ISO stamp gets flattened.
    const stamp = nowIso().replace(/[:.]/g, "-");
    const danglingBacklinks = this.backlinks(item.key).map((i) => i.key);

    const trashName = `${item.key}-${stamp}.md`;
    await this.moveFile(this.itemPath(item.key), path.join(this.itemTrashDir, trashName));

    let attachmentsTrashedTo: string | undefined;
    const attachDir = this.attachmentDir(item.key);
    if (await pathExists(attachDir)) {
      const dirName = `${item.key}-${stamp}-attachments`;
      await this.moveFile(attachDir, path.join(this.itemTrashDir, dirName));
      attachmentsTrashedTo = `.trash/items/${dirName}`;
    }

    this.items.delete(item.key);

    return {
      key: item.key,
      trashedTo: `.trash/items/${trashName}`,
      attachmentsTrashedTo,
      danglingBacklinks,
    };
  }

  /**
   * How many entries `listTrash` and `listTrashedScratch` have between them,
   * from the file names alone (TV-170). Both decide by name what to list, and
   * open a file only to label it, so one that cannot be read or parsed counts.
   * Trashed projects are not in it.
   */
  async countTrash(): Promise<number> {
    const [items, notes] = await Promise.all([
      namesOrNone(this.itemTrashDir),
      namesOrNone(this.scratchTrashDir),
    ]);
    return (
      items.filter((file) => ITEM_TRASH_RE.test(file)).length +
      notes.filter((file) => SCRATCH_TRASH_RE.test(file)).length
    );
  }

  async listTrash(): Promise<TrashEntry[]> {
    const entries = await namesOrNone(this.itemTrashDir);

    const out: TrashEntry[] = [];
    for (const file of entries) {
      const match = ITEM_TRASH_RE.exec(file);
      if (!match) continue;

      let summary: string | undefined;
      try {
        const raw = await fs.readFile(path.join(this.itemTrashDir, file), "utf8");
        const { data } = parseFrontmatter(raw);
        const value = (data as { summary?: unknown }).summary;
        if (typeof value === "string") summary = value;
      } catch {
        // A trashed file that no longer parses is still listed, just unlabelled.
      }

      out.push({
        file,
        key: match[1],
        trashedAt: match[2],
        summary,
        hasAttachments: entries.includes(`${match[1]}-${match[2]}-attachments`),
      });
    }

    return out.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  }

  /** Put a trashed item back where it came from. */
  async restoreItem(file: string): Promise<Item> {
    return this.freshWrite("all", async () => {
      // `file` may arrive from the UI over IPC, so it never gets to name a path.
      if (file.includes("/") || file.includes("\\") || file.includes("..")) {
        throw new VaultError(`Expected a filename from listTrash(), got a path: ${file}`);
      }

      const source = path.join(this.itemTrashDir, file);
      let raw: string;
      try {
        raw = await fs.readFile(source, "utf8");
      } catch {
        throw new VaultError(`Nothing called ${file} in the trash`);
      }

      const { data, body } = parseFrontmatter(raw);
      let frontmatter;
      try {
        frontmatter = ItemFrontmatterSchema.parse(data);
      } catch (err) {
        throw new VaultError(`${file} no longer matches the schema: ${formatZodError(err)}`);
      }

      if (this.items.has(frontmatter.key)) {
        throw new VaultError(
          `${frontmatter.key} exists again — restoring would overwrite it. Rename the live one first.`,
        );
      }
      // The index has nothing from a file that cannot be read, and the rename
      // below would replace it (TV-127).
      const live = (await this.readItemFiles([frontmatter.key])).get(frontmatter.key);
      if (live instanceof UnreadFile) {
        const { second, named, taken } = live.declares ? this.inTheWay(live.name, live.declares) : {};
        const canRename = live.declares && !(second ?? named ?? taken);
        throw new VaultError(
          `${file} was not restored, and nothing was changed. There is already a file named for ${frontmatter.key}, ` +
            `which ${live.problem}. ` +
            (canRename ? `Rename it to ${live.declares}.md, or move it out of items/, first` : "Move it out of items/ first") +
            (live.declares ? "" : ", or fix it if it is the one to keep") +
            `: ${live.line}` +
            (second ? `, as items/${second} does, so keep only one of those two` : ""),
        );
      }
      if (live) {
        throw new VaultError(`${file} was not restored: ${frontmatter.key} appeared just now, so try again`);
      }
      const parentUnread = frontmatter.parent && !this.items.has(frontmatter.parent) && this.unreadFile(frontmatter.parent);
      if (parentUnread) {
        throw new VaultError(
          `${file} was not restored, and nothing was changed. ${frontmatter.key} hangs off ${frontmatter.parent}, ` +
            `whose file ${parentUnread.problem}. ${fixFirst(parentUnread)}: ${parentUnread.line}`,
        );
      }
      if (frontmatter.parent && !this.items.has(frontmatter.parent)) {
        throw new VaultError(
          `${frontmatter.key} hangs off ${frontmatter.parent}, which is not in the vault. Restore that first.`,
        );
      }

      await this.moveFile(source, this.itemPath(frontmatter.key));

      const stamp = file.slice(frontmatter.key.length + 1, -3);
      const attachSource = path.join(this.itemTrashDir, `${frontmatter.key}-${stamp}-attachments`);
      if (await pathExists(attachSource)) {
        await this.moveFile(attachSource, this.attachmentDir(frontmatter.key));
      }

      const item: Item = { ...frontmatter, description: body };
      this.items.set(item.key, item);
      await this.commit(`Restore ${item.key} from trash`);
      return item;
    });
  }

  // ---------------------------------------------------------------- scratch

  /*
   * The scratch pad: one file per note, `scratch/<id>.md`.
   *
   * One file per note rather than one shared file because the app and the MCP
   * server are separate processes writing the same vault. A shared list is
   * read-modify-write, and two writers interleaving lose one of the writes.
   * Here, add, remove and restore each touch exactly one file, so they cannot
   * clobber each other — the same answer the vault gives for items.
   *
   * Nothing is cached. Every MCP tool call reloads the vault anyway, and the
   * desktop re-reads on a watcher event, so an index would only be one more
   * thing that can go stale. `load()` does not read this folder.
   */

  /**
   * Create `scratch/` if it is missing. Vaults made before the pad have no such
   * folder, and the desktop calls this before pointing its file watcher there.
   */
  async ensureScratchDir(): Promise<void> {
    await fs.mkdir(this.scratchDir, { recursive: true });
  }

  /**
   * Every note, newest first. A file that will not parse is skipped and named in
   * `errors`, never thrown, so one hand-edited note cannot hide the rest.
   */
  async listScratch(): Promise<{ notes: ScratchNote[]; errors: string[] }> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.scratchDir);
    } catch (err) {
      if (hasErrorCode(err, "ENOENT")) return { notes: [], errors: [] };
      throw err;
    }

    const notes: ScratchNote[] = [];
    const errors: string[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const filePath = path.join(this.scratchDir, entry);
      try {
        notes.push(parseScratch(await fs.readFile(filePath, "utf8"), entry.slice(0, -3)));
      } catch (err) {
        // A note deleted between readdir and readFile is simply gone, not broken.
        if (hasErrorCode(err, "ENOENT")) continue;
        errors.push(`${toPosixPath(path.relative(this.root, filePath))}: ${formatZodError(err)}`);
      }
    }

    notes.sort((a, b) => b.created.localeCompare(a.created) || a.id.localeCompare(b.id));
    return { notes, errors };
  }

  /**
   * Add a note. The text is kept as written, apart from leading blank lines and
   * trailing whitespace; leading indentation on the first line survives, which
   * matters for a pasted YAML or Python snippet.
   */
  async addScratch(rawText: string): Promise<ScratchNote> {
    const text = checkScratchText(rawText);
    const note: ScratchNote = { id: randomUUID(), created: nowIso(), text };
    // Exclusive, though a UUID collision is not a real risk: the point is that
    // this write can never replace a file, whatever is already there.
    return this.recorded(async () => {
      const filePath = this.scratchPath(note.id);
      await createFileExclusive(filePath, serializeScratch(note));
      this.touch(filePath);
      await this.commit("Add scratch note");
      return note;
    });
  }

  /**
   * Replace a note's text, keeping its id, its `created` and its place in the
   * list. The text is cleaned and limited exactly as an add's is.
   *
   * Only the body is rewritten. The frontmatter is carried over as written, so a
   * field from a newer version survives an edit from an older one.
   *
   * Committed as `Edit scratch note`, once per call: the caller saves when the
   * person is done, not per keystroke. An edit cannot skip the commit, since
   * no later one would take it: the note would stay changed and uncommitted.
   * Saving unchanged text writes and commits nothing.
   *
   * Runs under the write lock, as remove, restore and promote do, so on this
   * build a note cannot be removed between the read and the write (TV-80).
   * Against an older writer that takes no lock it still can, and the note
   * comes back with the new text: a duplicate of what is in the trash, never
   * a lost edit.
   */
  async updateScratch(id: string, rawText: string): Promise<ScratchNote> {
    return this.freshWrite([], async () => {
      assertScratchId(id);
      const text = checkScratchText(rawText);
      const filePath = this.scratchPath(id);

      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch (err) {
        if (hasErrorCode(err, "ENOENT")) throw new VaultError(`No scratch note ${id}`);
        throw err;
      }
      let note: ScratchNote;
      try {
        note = parseScratch(raw, id);
      } catch (err) {
        throw new VaultError(`Scratch note ${id} no longer reads as a note: ${formatZodError(err)}`);
      }
      if (note.text === text) return note;

      // parseScratch has already proved the block is there and closed.
      const normalized = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n");
      const head = normalized.slice(0, normalized.indexOf("\n---", 3) + 4);
      await writeFileAtomic(filePath, `${head}\n\n${text}\n`);
      this.touch(filePath);
      await this.commit("Edit scratch note");
      return { ...note, text };
    });
  }

  /** Move a note to `.trash/scratch/`. Recoverable with restoreScratch. */
  async removeScratch(id: string): Promise<RemoveScratchResult> {
    return this.freshWrite([], async () => {
      assertScratchId(id);
      const removed = await this.trashScratchFile(id);
      if (!removed) throw new VaultError(`No scratch note ${id}`);
      await this.commit("Trash scratch note");
      return removed;
    });
  }

  /**
   * Turn a note into an item in one commit: write the item, trash the note
   * (unless `keep`), then commit once, as `Promote scratch note to <KEY>`.
   *
   * The order is the guarantee. The item is written first, so a crash or a
   * failure between the two steps leaves a duplicate — the note and the item
   * both — never a lost note. A create that fails validation throws before
   * anything is written, and the note is untouched. The note goes to the trash
   * rather than being deleted, so a promote can be walked back by hand: delete
   * the item, restore the note.
   *
   * A note that vanishes after the item is written (the other process removed
   * it in the gap) is not an error: the item exists and the note is gone, which
   * is the state a promote asks for.
   */
  async promoteScratch(
    id: string,
    rawInput: unknown,
    opts: { keep?: boolean } = {},
  ): Promise<Item> {
    return this.freshWrite([], async () => {
      assertScratchId(id);
      // Checked up front so promoting a note that is already gone creates
      // nothing. The note's text is not used: the caller has already turned it
      // into the summary and description it wants.
      if (!(await pathExists(this.scratchPath(id)))) {
        throw new VaultError(`No scratch note ${id}`);
      }

      const item = await this.writeNewItem(rawInput);
      let trashFailure: unknown;
      if (!opts.keep) {
        try {
          await this.trashScratchFile(id);
        } catch (err) {
          trashFailure = err;
        }
      }
      // Committed under its own subject even when the trash step failed, since
      // the item exists either way.
      await this.commit(`Promote scratch note to ${item.key}`);
      if (trashFailure !== undefined) {
        // Said plainly, because a caller that took this for "nothing happened"
        // and retried would create the item twice.
        throw new VaultError(
          `Created ${item.key}, but the note stayed on the scratch pad: ` +
            `${trashFailure instanceof Error ? trashFailure.message : String(trashFailure)}`,
        );
      }
      return item;
    });
  }

  /** Rename a note into `.trash/scratch/`. Undefined when there was no such note. */
  private async trashScratchFile(id: string): Promise<RemoveScratchResult | undefined> {
    const stamp = nowIso().replace(/[:.]/g, "-");
    const file = `${id}-${stamp}.md`;
    await fs.mkdir(this.scratchTrashDir, { recursive: true });
    try {
      await this.moveFile(this.scratchPath(id), path.join(this.scratchTrashDir, file));
    } catch (err) {
      if (hasErrorCode(err, "ENOENT")) return undefined;
      throw err;
    }
    return { id, file, trashedTo: `.trash/${SCRATCH_DIR}/${file}` };
  }

  async listTrashedScratch(): Promise<ScratchTrashEntry[]> {
    const out: ScratchTrashEntry[] = [];
    for (const file of await namesOrNone(this.scratchTrashDir)) {
      const match = SCRATCH_TRASH_RE.exec(file);
      if (!match) continue;
      let preview: string | undefined;
      try {
        const note = parseScratch(
          await fs.readFile(path.join(this.scratchTrashDir, file), "utf8"),
          match[1],
        );
        preview = firstLine(note.text);
      } catch {
        // Listed unlabelled rather than hidden, as trashed items are.
      }
      out.push({ file, id: match[1], trashedAt: match[2], ...(preview ? { preview } : {}) });
    }
    return out.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  }

  /** Put a trashed note back, unchanged, under its original id. */
  async restoreScratch(file: string): Promise<ScratchNote> {
    return this.freshWrite([], async () => {
      const match = SCRATCH_TRASH_RE.exec(file);
      if (!match) {
        throw new VaultError(`Expected a filename from listTrashedScratch(), got: ${file}`);
      }
      const source = path.join(this.scratchTrashDir, file);

      let note: ScratchNote;
      try {
        note = parseScratch(await fs.readFile(source, "utf8"), match[1]);
      } catch (err) {
        if (hasErrorCode(err, "ENOENT")) throw new VaultError(`Nothing called ${file} in the scratch trash`);
        throw new VaultError(`${file} no longer reads as a scratch note: ${formatZodError(err)}`);
      }

      const target = this.scratchPath(note.id);
      if (await pathExists(target)) {
        throw new VaultError(`Scratch note ${note.id} is already on the pad`);
      }
      await fs.mkdir(this.scratchDir, { recursive: true });
      await this.moveFile(source, target);
      await this.commit("Restore scratch note from trash");
      return note;
    });
  }

  // -------------------------------------------------------------- projects

  async updateProject(key: string, rawPatch: unknown): Promise<Project> {
    return this.freshWrite("projects", async () => {
      const existing = this.getProject(key);
      const patch = UpdateProjectInput.parse(rawPatch);

      // `archived` is what hiding writes, and hiding refuses while the project
      // still holds live work. Left reachable here, that rule would hold on one
      // path and be bypassable from `vault project set` and vault_update_project,
      // which is the same as not having it. The value stays in the enum rather
      // than being dropped from it so this sentence is what a caller sees,
      // instead of zod's "Invalid enum value".
      if (patch.status === "archived") {
        throw new VaultError(
          `Setting status to 'archived' is how a project is hidden, and hiding refuses while ` +
            `the project still holds items that are not done or disregarded. Use hideProject ` +
            `(vault project hide ${key}, or vault_hide_project) so that check runs.`,
        );
      }

      const merged: Record<string, unknown> = { ...existing };
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (field === "description") continue;
        merged[field] = value === null ? undefined : value;
      }
      merged.updated = nowIso();

      return this.persistProject(
        { ...(merged as unknown as Project), description: patch.description ?? existing.description },
        `Update project ${key}`,
      );
    });
  }

  /**
   * Take a project out of the desktop app's sidebar without trashing it.
   *
   * Encoded as `status: "archived"` — the one ProjectSchema value nothing else
   * in the codebase reads — so there is no new field, no migration, and the
   * state round-trips through the project tools the CLI and MCP server already
   * have. The desktop app is the only thing that acts on it; `listProjects`
   * stays unfiltered, because filtering there would make hidden projects vanish
   * from an external Claude's view of the vault as well, and hiding is a
   * decision about one window, not about the data.
   *
   * Refuses while the project still holds live work, and names it. Same
   * reasoning as deleteProject's refusal: hiding a project pulls its items out
   * of every view in the app, and open work that disappears silently is how a
   * commitment gets forgotten. Closed items — done or disregarded, both of them —
   * are precisely what you want out of sight, so they are no obstacle.
   *
   * An item file that cannot be read counts as open work, unless its
   * frontmatter still says that it is closed (TV-122). `onPassedOver` is called
   * after the hide with the ones that show no project, as in `deleteItem`.
   */
  async hideProject(
    key: string,
    opts: { onPassedOver?: (files: string[]) => void } = {},
  ): Promise<Project> {
    return this.freshWrite("all", async () => {
      const project = this.getProject(key);
      if (project.status === "archived") return project;

      const open = [...this.items.values()]
        .filter((i) => i.project === key && !DONE_STATUSES.includes(i.status))
        // Numeric, or ACME-10 sorts above ACME-4 and the list reads as nonsense.
        .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));

      if (open.length) {
        // Capped, because the message is read in a terminal and in an MCP result,
        // and a project with two hundred open items would drown both.
        const named = open.slice(0, 10).map((i) => i.key).join(", ");
        const rest = open.length > 10 ? `, and ${open.length - 10} more` : "";
        throw new VaultError(
          `Project ${key} still has ${open.length} item(s) that are not done or disregarded: ` +
            `${named}${rest}. Close them, disregard them, or move them to another project first.`,
        );
      }

      const unread = (await this.unreadItems()).filter(
        ({ data }) => !DONE_STATUSES.includes(data?.status as Status),
      );
      const inProject = unread.filter((u) => belongsTo(key, u));
      if (inProject.length) {
        throw new VaultError(
          [
            `Project ${key} was not hidden, and nothing was changed. ${inProject.length} file(s) belonging to it ` +
              `cannot be read, and could be open work. ${FIX_EACH}:`,
            ...nameFiles(inProject.map((u) => u.line).sort()),
          ].join("\n"),
        );
      }

      const hidden = await this.persistProject(
        { ...project, status: "archived", updated: nowIso() },
        `Hide project ${key}`,
      );
      const passedOver = unread.filter((u) => isUnplaced(u, this.projects)).map((u) => u.line);
      if (passedOver.length) opts.onPassedOver?.(nameFiles(passedOver));
      return hidden;
    });
  }

  /**
   * Put a hidden project back in the sidebar. No preconditions — nothing about
   * being hidden can make unhiding the unsafe direction.
   *
   * It comes back `active` even if it was `on_hold` or `complete` before it was
   * hidden, because `status` is the only place that value lived and hiding
   * overwrote it. That is what "effectively reactivating" costs, and nothing in
   * the app sets either of those two today.
   */
  async unhideProject(key: string): Promise<Project> {
    return this.freshWrite("projects", async () => {
      const project = this.getProject(key);
      if (project.status !== "archived") return project;
      return this.persistProject(
        { ...project, status: "active", updated: nowIso() },
        `Unhide project ${key}`,
      );
    });
  }

  /**
   * Reorder the project list by hand — the sidebar order, not the items inside.
   *
   * Same shape as moveItem: positions are list positions, and naming one side is
   * enough, because "before X" means immediately before X. Distinct from
   * moveItemsToProject, which moves work between projects.
   */
  async moveProject(
    key: string,
    position: { after?: string; before?: string } = {},
  ): Promise<Project> {
    return this.freshWrite("projects", async () => {
      const project = this.getProject(key);
      if (position.after === key || position.before === key) {
        throw new VaultError(`Cannot position ${key} relative to itself`);
      }
      for (const neighbour of [position.after, position.before]) {
        if (neighbour) this.getProject(neighbour);
      }

      if ([...this.projects.values()].some((p) => p.rank === undefined)) {
        await this.renumberProjects();
      }

      const bounds = (): { lower?: number; upper?: number } => {
        const list = [...this.projects.values()]
          .filter((p) => p.key !== key)
          .sort(compareProjectsByRank);

        let above = position.after ? list.find((p) => p.key === position.after) : undefined;
        let below = position.before ? list.find((p) => p.key === position.before) : undefined;

        if (below && !above) {
          const at = list.indexOf(below);
          above = at > 0 ? list[at - 1] : undefined;
        } else if (above && !below) {
          const at = list.indexOf(above);
          below = at >= 0 && at + 1 < list.length ? list[at + 1] : undefined;
        } else if (!above && !below) {
          above = list[list.length - 1]; // no position given: send it to the end
        }

        return { lower: above?.rank, upper: below?.rank };
      };

      let { lower, upper } = bounds();
      let rank = rankBetween(lower, upper);

      if (rank === undefined) {
        await this.renumberProjects();
        ({ lower, upper } = bounds());
        rank = rankBetween(lower, upper);
        if (rank === undefined) {
          throw new VaultError(
            `Could not find a rank between ${lower ?? "start"} and ${upper ?? "end"} even after renumbering`,
          );
        }
      }

      return this.persistProject(
        { ...this.getProject(key), rank, updated: nowIso() },
        `Reorder project ${key}`,
      );
    });
  }

  /** Respace every project rank to multiples of RANK_GAP, preserving order. */
  private async renumberProjects(): Promise<void> {
    const ordered = [...this.projects.values()].sort(compareProjectsByRank);
    let rank = RANK_GAP;
    let changed = 0;
    for (const project of ordered) {
      if (project.rank !== rank) {
        await this.writeAndIndexProject({ ...project, rank, updated: nowIso() });
        changed += 1;
      }
      rank += RANK_GAP;
    }
    if (changed) await this.commit("Respace project ranks");
  }

  /**
   * Change a project's key, re-keying every item in it.
   *
   * This is the one operation that breaks the "keys are issued once" rule, so it
   * is deliberately explicit rather than a side effect of an update. Item numbers
   * are preserved — ACME-42 becomes NEW-42 — and every `id` stays put, so
   * identity survives even though the human-facing key does not. Anything
   * outside the vault that quoted the old key (an email, a Jira issue) will not
   * be updated; `sync.jiraKey` is left alone because that one is Jira's.
   *
   * The old key's high-water mark stays under it as well as going to the new
   * one, so a project created under the old key later starts after the numbers
   * this one used, and a quoted ACME-42 never comes to name another item
   * (TV-118). The exception is a rename onto a key whose later numbers another
   * project used: item numbers are preserved, so it can use those keys again.
   *
   * Refused, before anything is written, while `.counters.json` cannot be read,
   * since writing it back would lose every other project's mark, and while
   * `items/` has a file that belongs to the project and does not read as one of
   * the items being re-keyed (TV-101). `onPassedOver` is given the unreadable
   * files that do not stop the rename but may name an old key, as in
   * `MoveProjectResult.passedOver`. It is called after the rename, and only
   * when there are any.
   */
  async renameProject(
    oldKey: string,
    newKey: string,
    opts: { onPassedOver?: (files: string[]) => void } = {},
  ): Promise<Project> {
    return this.freshWrite("all", async () => {
      const project = this.getProject(oldKey);
      if (oldKey === newKey) return project;
      if (!PROJECT_KEY_RE.test(newKey)) {
        throw new VaultError(`${newKey} is not a valid project key (2-10 uppercase letters/digits)`);
      }
      if (this.projects.has(newKey)) {
        throw new VaultError(`Project ${newKey} already exists`);
      }

      const frontmatter = ProjectSchema.parse({
        ...stripDescription({ ...project }),
        key: newKey,
        updated: nowIso(),
      });
      const renamed: Project = { ...frontmatter, description: project.description };

      const mapping = new Map<string, string>();
      let highest = 0;
      for (const item of this.items.values()) {
        if (item.project === oldKey) {
          const number = item.key.split("-")[1];
          mapping.set(item.key, `${newKey}-${number}`);
          if (isUsableMark(Number(number))) highest = Math.max(highest, Number(number));
        }
      }
      const refused = `Project ${oldKey} was not renamed`;
      const unread = await this.assertNoFileLeftBehind(oldKey, "renamed");
      const passedOver = this.assertReferencesWritable(refused, mapping, unread);
      await this.readCountersOrRefuse(`${refused}, and nothing was changed`);

      // Claim the new key's project file first, with an exclusive create, as
      // createProject does (TV-87). A file already there is one the index could
      // not read, or one a build that takes no lock has just written, and a
      // replacing write would destroy either. Claiming before the items are
      // re-keyed means a refusal leaves nothing to undo: the old project and
      // every item in it are still exactly as they were.
      //
      // A failure anywhere after that is undone too (allOrNothing): a re-key
      // that stops partway would otherwise leave both projects on disk holding
      // copies of the same items.
      await this.allOrNothing(async (undo) => {
        try {
          await this.writeProject(renamed, true);
        } catch (err) {
          if (hasErrorCode(err, "EEXIST")) throw await this.projectFileTaken(newKey);
          throw err;
        }
        // If undoing has to keep an item under the new key, it keeps the
        // project file with it, so the item is not left without a project.
        undo.created(this.projectPath(newKey), projectText(renamed), {
          keepIfLeft: [...mapping.values()].map((k) => this.itemPath(k)),
          kept: `as the project of what is still in it. Renaming to ${newKey} is refused until it is deleted, so once it is empty, delete it`,
          stuck: `so delete project ${newKey} before renaming to it again`,
        });

        await this.rekeyItems(mapping, undo);

        const oldPath = this.projectPath(oldKey);
        // Everything is under the new key by now. If a failure after this
        // cannot bring the old project back, the items stay where they are,
        // rather than go back to a project that no longer exists.
        await undo.change(oldPath, () => this.removeFile(oldPath), {
          stop: true,
          stuck: (_left, edited) =>
            edited
              ? undefined
              : `so nothing else was undone: project ${newKey} holds every item, reference and attachment, ` +
                `and only .counters.json still counts under ${oldKey}, so numbers of items deleted earlier ` +
                `can be handed out again under ${newKey}`,
        });
        this.projects.delete(oldKey);
        this.projects.set(newKey, renamed);

        // Record the numbers used so far under both keys, so neither issues one
        // again. The items count too, for a mark that is missing or behind them.
        // Read again, since a build that takes no lock may have written it. Last,
        // and one atomic write, so it needs no undo.
        const counters = await this.readCountersOrRefuse(`${refused}, and what it had changed was undone`);
        const mark = counters[oldKey] ?? 0;
        const spent = Math.max(isUsableMark(mark) ? mark : 0, highest);
        if (spent > 0) {
          counters[oldKey] = spent;
          counters[newKey] = Math.max(counters[newKey] ?? 0, spent);
          await this.writeCounters(counters);
        } else if (mark > 0) {
          // Only a mark that is not usable. Left there, it would keep a project
          // created under the old key from getting any key.
          delete counters[oldKey];
          await this.writeCounters(counters);
        }
      });

      await this.commit(`Rename project ${oldKey} to ${newKey}`);
      if (passedOver.length) opts.onPassedOver?.(nameFiles(passedOver.map((u) => u.line)));
      return renamed;
    });
  }

  /**
   * Throw if `items/` has a file that belongs to the project but does not read
   * as one of its items, or not as the only copy of one (TV-101, TV-119). The
   * index does not have such a file, or has its key from another one, so a
   * rename or a delete would leave it under a project that no longer exists, or
   * act on one file with what another says.
   *
   * A file belongs to the project if its name, its `key` or its `project` says
   * so, in any case. Returned are the unreadable files that none of those ties
   * to it, for the caller to name.
   *
   * It goes by what the read under the lock found in each file, so only the
   * files that failed then are read again. The folder is listed again, for a
   * file that has appeared since. One changed since is caught as it is replaced
   * or removed (`rekeyItems`).
   */
  private async assertNoFileLeftBehind(
    projectKey: string,
    done: "renamed" | "deleted",
  ): Promise<UnreadItem[]> {
    const left: string[] = [];
    for (const key of this.itemFiles.declaring.keys()) {
      for (const name of this.straysOf(key)) {
        if (isKeyOf(projectKey, key) || isKeyOf(projectKey, fileKey(name))) {
          left.push(this.strayLine(name, key));
        }
      }
    }

    const seen = new Set([
      ...[...this.itemFiles.declaring.values()].flat(),
      ...this.itemFiles.unread.map(({ name }) => name),
    ]);
    for (const name of await fs.readdir(this.itemsDir).catch(noneIfMissing)) {
      if (name.endsWith(".md") && !seen.has(name) && isKeyOf(projectKey, fileKey(name))) {
        left.push(`items/${name}: it appeared just now, so try again`);
      }
    }

    const untied: UnreadItem[] = [];
    for (const unread of await this.unreadItems()) {
      if (belongsTo(projectKey, unread)) left.push(unread.line);
      else untied.push(unread);
    }
    if (!left.length) return untied;
    throw new VaultError(
      [
        `Project ${projectKey} was not ${done}, and nothing was changed. ${left.length} file(s) belonging to it ` +
          "do not read as its items, and would be lost or left behind. " +
          `${FIX_EACH}:`,
        ...nameFiles(left.sort()),
      ].join("\n"),
    );
  }

  /**
   * The same check for moving `subtree`, whose first item is the one asked for
   * (TV-119). Throws if a file could be a child of an item that moves, or is a
   * second file for one, and returns the other unreadable files.
   */
  private async assertNoChildLeftBehind(subtree: readonly Item[]): Promise<UnreadItem[]> {
    const moving = new Set(subtree.map((i) => i.key));
    const left: string[] = [];
    for (const key of moving) {
      for (const name of this.straysOf(key)) left.push(this.strayLine(name, key));
    }

    const others: UnreadItem[] = [];
    for (const unread of await this.unreadItems()) {
      const { name, says } = unread;
      const isCopy = [fileKey(name), ...says.key].some((key) => moving.has(key));
      if (isCopy || couldBeChild(subtree, unread)) left.push(unread.line);
      else others.push(unread);
    }
    if (!left.length) return others;
    throw new VaultError(
      [
        `${subtree[0].key} was not moved, and nothing was changed. ${left.length} file(s) could be an item ` +
          "beneath it, or another copy of an item being moved, and would be left behind. " +
          `${FIX_EACH}:`,
        ...nameFiles(left.sort()),
      ].join("\n"),
    );
  }

  /**
   * The same check for trashing `subtree` (TV-122), but only for children: a
   * copy of an item is not trashed with it, readable or not. Returned are the
   * files that do not stop it and cannot show that they are not a child. One
   * whose YAML will not parse is among them if it mentions a trashed item at
   * all, since its `parent` line may not be recognised as one.
   *
   * The message must not say "beneath it", which the desktop app takes as the
   * refusal that `cascade` answers.
   */
  private async assertNoChildOrphaned(subtree: readonly Item[]): Promise<UnreadItem[]> {
    const unread = await this.unreadItems();
    const left = unread.filter((u) => couldBeChild(subtree, u));
    if (left.length) {
      throw new VaultError(
        [
          `${subtree[0].key} was not trashed, and nothing was changed. ${left.length} file(s) that cannot be read ` +
            `could be a child of an item being trashed, and would be left without its parent. ${FIX_EACH}:`,
          ...nameFiles(left.map((u) => u.line).sort()),
        ].join("\n"),
      );
    }
    if (subtree[0].type === "subtask") return [];
    const keys = subtree.map((i) => i.key);
    return unread.filter((u) => (u.data ? u.parentUnclear : mayName(u, keys, this.projects)));
  }

  /**
   * Throw if updating the references to `keys` would write over a file that is
   * not the one the index read, or would miss a reference in a healthy file
   * (TV-119), which a second file for an item outside `keys` can be (TV-125).
   * Otherwise returns those of `unread` that may name one of them.
   *
   * An item loaded from `Copy of OPS-1.md` is written to OPS-1.md, so a file
   * there that could not be read would lose its text to the copy's. The same
   * goes for `ops-1.md` beside OPS-1.md, readable or not, where case counts in
   * filenames.
   */
  private assertReferencesWritable(
    refused: string,
    keys: { has(key: string): boolean; keys(): Iterable<string> },
    unread: readonly UnreadItem[],
  ): UnreadItem[] {
    const left: string[] = [];
    for (const item of this.items.values()) {
      if (keys.has(item.key)) continue;
      const refers = keysNamedBy(item).some((key) => keys.has(key));
      const names = this.itemFiles.declaring.get(item.key) ?? [];
      const source = names.at(-1);
      if (!refers || source === undefined || source === `${item.key}.md`) continue;
      const sameName = [...names, ...unread.map((u) => u.name)].filter((name) => fileKey(name) === item.key);
      if (fileKey(source) === item.key && sameName.length === 1) continue;
      left.push(this.strayLine(source, item.key));
      left.push(...unread.filter((u) => fileKey(u.name) === item.key).map((u) => u.line));
    }

    for (const { name, item } of this.itemFiles.shadowed) {
      const named = keysNamedBy(item).find((key) => keys.has(key));
      if (keys.has(item.key) || named === undefined) continue;
      const used = this.itemFiles.declaring.get(item.key)?.at(-1);
      left.push(`items/${name}: it refers to ${named}, and declares key: ${item.key} as items/${used} does, so keep only one`);
    }

    const passedOver = unread.filter((u) => mayName(u, [...keys.keys()], this.projects));
    left.push(...passedOver.filter((u) => u.readableNow).map((u) => u.line));
    if (!left.length) return passedOver;
    const lines = [...new Set(left)].sort();
    throw new VaultError(
      [
        `${refused}, and nothing was changed. ${lines.length} file(s) stand in the way of updating references. ` +
          `${FIX_EACH}:`,
        ...nameFiles(lines),
      ].join("\n"),
    );
  }

  /** The files that declare `key` but are not its own. `acme-2.md` is ACME-2's if no other file declares it. */
  private straysOf(key: string): string[] {
    const names = this.itemFiles.declaring.get(key) ?? [];
    return names.filter((name) => (names.length > 1 ? name !== `${key}.md` : fileKey(name) !== key));
  }

  /** The line for a file that is not its item's own, with what to do. */
  private strayLine(name: string, key: string): string {
    const { second, named, taken } = this.inTheWay(name, key);
    const line = `items/${name}: it declares key: ${key}`;
    if (second) return `${line}, as items/${second} does, so keep only one`;
    if (named) return `${line}, and items/${named} is named for it, so keep only one`;
    return (
      `${line}, so correct the key, or rename it to ${key}.md` +
      (taken ? ` once items/${taken} has been moved out of items/` : "")
    );
  }

  /**
   * What stops `items/<name>`, which declares `key`, from being renamed to
   * `<key>.md`, or nothing. Advice to rename a file has to ask this first, since
   * following it would destroy what already has the name (TV-131). `gone` is a
   * file that an earlier step of the advice takes away.
   *
   * - `second`: another file that declares the key.
   * - `named`: a file with that name that cannot be read, so likely the same item.
   * - `taken`: a file with that name that is another item's.
   */
  private inTheWay(name: string, key: string, gone?: string): { second?: string; named?: string; taken?: string } {
    const { declaring, unread } = this.itemFiles;
    const isThere = (other: string) => other !== name && other !== gone;
    const hasName = (other: string) => isThere(other) && fileKey(other) === key;
    const others = (declaring.get(key) ?? []).filter(isThere);
    if (others.length) return { second: others.find((other) => other === `${key}.md`) ?? others.at(-1) };
    const named = unread.find((file) => hasName(file.name))?.name;
    if (named) return { named };
    return { taken: [...declaring.values()].flat().find(hasName) };
  }

  /**
   * The items whose only file is named for them in another case, as `acme-2.md`
   * is for ACME-2, by key, where case counts in filenames (TV-122). Elsewhere
   * that name and ACME-2.md are one file, and there are none.
   */
  private async otherCaseHomes(): Promise<Map<string, string>> {
    const homes = new Map<string, string>();
    for (const [key, names] of this.itemFiles.declaring) {
      const [name] = names;
      if (names.length > 1 || name === `${key}.md` || fileKey(name) !== key) continue;
      if (!(await pathExists(this.itemPath(key)))) homes.set(key, path.join(this.itemsDir, name));
    }
    return homes;
  }

  /** The files the read under the lock could not read, with what can be told about each now. */
  private async unreadItems(): Promise<UnreadItem[]> {
    const out: UnreadItem[] = [];
    for (const { name, error } of this.itemFiles.unread) {
      let text: string | undefined;
      let reason: string;
      let readableNow = false;
      try {
        text = await fs.readFile(path.join(this.itemsDir, name), "utf8");
        parseItemFile(text);
        reason = "it could not be read at first, but can be now, so try again";
        readableNow = true;
      } catch (err) {
        // Gone since the folder was read, so there is nothing to leave behind.
        if (hasErrorCode(err, "ENOENT")) continue;
        reason = text === undefined ? readFailure(error) : readFailure(err);
      }
      const shown = whatItSays(text);
      if (isReadme(name, text, shown)) continue;
      // Rather than one schema error for every field an item needs.
      if (text !== undefined && !shown.data && !shown.whole && !text.startsWith("---")) {
        reason = "it has no frontmatter that can be read";
      }
      out.push({ name, line: `items/${name}: ${reason}`, text, readableNow, ...shown });
    }
    return out;
  }

  /**
   * Move an item, and everything beneath it, into another project.
   *
   * Jira calls this Move, and like Jira it issues fresh keys in the target: a
   * key belongs to a project, so ACME-5 cannot stay ACME-5 once it lives in OPS.
   * The subtree moves together, because an epic without its stories is rarely
   * what anyone means.
   *
   * Refused, before anything is written, while a file that cannot be read could
   * be part of that subtree (TV-119).
   */
  async moveItemsToProject(
    key: string,
    targetProject: string,
    opts: { parent?: string | null } = {},
  ): Promise<MoveProjectResult> {
    return this.freshWrite("all", async () => {
      const item = this.getItem(key);
      if (!this.projects.has(targetProject)) {
        const known = [...this.projects.keys()].join(", ") || "none yet";
        throw new VaultError(`No project ${targetProject}. Known projects: ${known}`);
      }
      if (item.project === targetProject) {
        throw new VaultError(`${key} is already in ${targetProject}`);
      }

      const subtree = [item, ...this.descendants(key)];
      const inSubtree = new Set(subtree.map((i) => i.key));

      // The root's parent stays behind in the old project, which would leave a
      // cross-project parent link. Decide what happens to it before writing.
      const leavingParent = item.parent && !inSubtree.has(item.parent);
      let finalParent: string | undefined;

      if (opts.parent) {
        const candidate = this.getItem(opts.parent);
        if (candidate.project !== targetProject) {
          throw new VaultError(
            `Parent ${opts.parent} is in ${candidate.project}, not ${targetProject}`,
          );
        }
        if (inSubtree.has(opts.parent)) {
          throw new VaultError(`${opts.parent} is inside the subtree being moved`);
        }
        this.assertParentValid(item.type, opts.parent, key);
        const newAncestors = new Set(this.ancestorChain(opts.parent));
        const waitsOnParent = item.dependsOn.find((d) => newAncestors.has(d));
        if (waitsOnParent) {
          throw new VaultError(
            `${key} cannot go under ${opts.parent}: it depends on ${waitsOnParent}, which would become one of its parents and cannot close until it does`,
          );
        }
        this.assertNoDescendantWaitsOnAncestor(key, opts.parent);
        finalParent = opts.parent;
      } else if (leavingParent) {
        if (item.type === "subtask") {
          throw new VaultError(
            `${key} is a subtask of ${item.parent}, which stays in ${item.project}. ` +
              `Name a parent in ${targetProject} to move it under.`,
          );
        }
        finalParent = undefined; // dropped, and reported back
      } else {
        finalParent = item.parent;
      }
      const unread = await this.assertNoChildLeftBehind(subtree);
      const passedOver = this.assertReferencesWritable(`${key} was not moved`, inSubtree, unread);

      // Same race as createItem: another process can be handed the same numbers
      // in the target. rekeyItems claims every new key before it changes
      // anything else, and a failure at any point is undone, so a lost claim
      // leaves the vault as it was, and the move comes back round from past the
      // key it lost. Only the counter stays advanced, as after any lost key.
      // Each key also floors the next, so the subtree cannot be handed one
      // number twice even if the counter write quietly failed.
      let mapping = new Map<string, string>();
      let above = 0;
      for (let attempt = 1; ; attempt++) {
        mapping = new Map();
        let floor = above;
        for (const member of subtree) {
          const next = await this.allocateKey(targetProject, floor);
          mapping.set(member.key, next);
          floor = keyNumber(next);
        }
        try {
          const overrides = new Map([[key, { parent: finalParent } as Partial<Item>]]);
          await this.allOrNothing((undo) => this.rekeyItems(mapping, undo, overrides));
          break;
        } catch (err) {
          if (!(err instanceof KeyTakenError)) throw err;
          if (attempt >= MAX_KEY_ATTEMPTS) {
            throw new VaultError(
              `Could not find free keys in ${targetProject} after ${attempt} tries. ` +
                `Something else is creating items there as fast as this can.`,
            );
          }
          above = keyNumber(err.key);
        }
      }

      const rekeyed = [...mapping].map(([from, to]) => ({ from, to }));
      await this.commit(
        `Move ${key} to ${targetProject} as ${mapping.get(key)}` +
          (subtree.length > 1 ? ` with ${subtree.length - 1} descendant(s)` : ""),
      );

      return {
        rekeyed,
        parentDropped: Boolean(leavingParent && !opts.parent) ? item.parent : undefined,
        ...(passedOver.length ? { passedOver: nameFiles(passedOver.map((u) => u.line)) } : {}),
      };
    });
  }

  /**
   * Trash a project. Its items are trashed alongside it but as separate entries,
   * so they can be restored one at a time. Refused, with `cascade` or without,
   * while the project has an item file that cannot be read (TV-119).
   */
  async deleteProject(
    key: string,
    opts: { cascade?: boolean } = {},
  ): Promise<DeleteProjectResult> {
    return this.freshWrite("all", async () => {
      const project = this.getProject(key);
      const owned = [...this.items.values()].filter((i) => i.project === key);

      if (owned.length && !opts.cascade) {
        throw new VaultError(
          `Project ${key} still holds ${owned.length} item(s). Move them to another project, ` +
            `or pass cascade to trash the project and everything in it.`,
        );
      }

      const unread = await this.assertNoFileLeftBehind(key, "deleted");
      const passedOver = unread.filter((u) => isUnplaced(u, this.projects)).map((u) => u.line);

      // Deepest first, so nothing is ever left pointing at something already gone.
      const byDepth = [...owned].sort((a, b) => this.depthOf(b) - this.depthOf(a));
      const items: DeleteResult[] = [];
      for (const member of byDepth) {
        items.push(await this.trashOne(member));
      }

      await fs.mkdir(this.projectTrashDir, { recursive: true });
      const stamp = nowIso().replace(/[:.]/g, "-");
      const trashName = `${key}-${stamp}.md`;
      await this.moveFile(this.projectPath(key), path.join(this.projectTrashDir, trashName));
      this.projects.delete(key);

      await this.commit(
        `Trash project ${key}` + (items.length ? ` and ${items.length} item(s)` : ""),
      );

      return {
        key: project.key,
        trashedTo: `.trash/projects/${trashName}`,
        items,
        ...(passedOver.length ? { passedOver: nameFiles(passedOver) } : {}),
      };
    });
  }

  async listTrashedProjects(): Promise<TrashEntry[]> {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.projectTrashDir);
    } catch {
      return [];
    }

    const out: TrashEntry[] = [];
    for (const file of entries) {
      if (!file.endsWith(".md")) continue;
      const match = /^([A-Z][A-Z0-9]{1,9})-(\d{4}-.+)\.md$/.exec(file);
      if (!match) continue;

      let summary: string | undefined;
      try {
        const raw = await fs.readFile(path.join(this.projectTrashDir, file), "utf8");
        const value = (parseFrontmatter(raw).data as { name?: unknown }).name;
        if (typeof value === "string") summary = value;
      } catch {
        // Listed unlabelled rather than hidden.
      }

      out.push({ file, key: match[1], trashedAt: match[2], summary, hasAttachments: false });
    }
    return out.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  }

  /**
   * Restore a trashed project. Its items stay in the trash — restore them
   * individually, so a project can come back without everything that was in it.
   */
  async restoreProject(file: string): Promise<Project> {
    return this.freshWrite("projects", async () => {
      if (file.includes("/") || file.includes("\\") || file.includes("..")) {
        throw new VaultError(`Expected a filename from listTrashedProjects(), got a path: ${file}`);
      }

      const source = path.join(this.projectTrashDir, file);
      let raw: string;
      try {
        raw = await fs.readFile(source, "utf8");
      } catch {
        throw new VaultError(`Nothing called ${file} in the project trash`);
      }

      const { data, body } = parseFrontmatter(raw);
      let frontmatter;
      try {
        frontmatter = ProjectSchema.parse(data);
      } catch (err) {
        throw new VaultError(`${file} no longer matches the schema: ${formatZodError(err)}`);
      }
      if (this.projects.has(frontmatter.key)) {
        throw new VaultError(`Project ${frontmatter.key} exists again — restoring would overwrite it`);
      }

      // The index has nothing under this key from a file that cannot be read or
      // that declares another key, and the rename below would replace it
      // (TV-130). lstat, so that a link to nothing counts as a file, and any
      // failure but "not there" stops the restore.
      const target = this.projectPath(frontmatter.key);
      const inPlace = await fs.lstat(target).catch((err: unknown) => {
        if (hasErrorCode(err, "ENOENT")) return undefined;
        throw err;
      });
      if (inPlace) {
        const taken = await this.projectFileTaken(frontmatter.key);
        throw new VaultError(`${file} was not restored, and nothing was changed. ${taken.message}`);
      }

      await this.moveFile(source, target);
      const project: Project = { ...frontmatter, description: body };
      this.projects.set(project.key, project);
      await this.commit(`Restore project ${project.key} from trash`);
      return project;
    });
  }

  /** How many ancestors an item has. Used to trash children before parents. */
  private depthOf(item: Item): number {
    let depth = 0;
    let cursor = item.parent;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      cursor = this.items.get(cursor)?.parent;
    }
    return depth;
  }

  /**
   * Run a write that changes many files so that it either finishes or leaves
   * the vault as it was, files and index both (TV-92). `fn` logs each file
   * change in `undo`. If it throws, they are taken back and the error is passed
   * on. Nothing has been committed by then, since callers commit afterwards.
   *
   * Undoing can itself fail, most likely where the first failure came from:
   * another program holding a file open on Windows. The rest is still undone,
   * and the error names each path that was not and what that means. By what
   * could not be undone, this is left:
   *
   * - The old project file: the whole rename stands. Nothing more is undone,
   *   since the items would go back to a project that does not exist. The new
   *   project is complete, but the counter is still the old key's, so numbers
   *   of items deleted earlier can be handed out again under the new key.
   * - An item's old file: the item stays under its new key, with its attachment
   *   folder and, in a rename, the new project file. Everything else is back
   *   under its old key, so references between that item and the others name
   *   keys that no longer exist, in both directions.
   * - An item's new file: the item is there twice, and the new copy, which is
   *   the one to delete, names attachments and items by keys that are gone. A rename
   *   keeps the new project file for it, which has to be deleted before the same
   *   rename can be tried again. If the attachment folder could not be
   *   moved back either, it is the item's only one and has to be moved back
   *   first, since deleting the new copy takes the folder with it.
   * - An attachment folder: the item is back under its old key, but its files
   *   are in the folder named after the new one.
   * - An item that refers to a re-keyed one: it still names the new key.
   *
   * The same is left, and named, by a file that was edited after `fn` wrote or
   * removed it, since undoing would lose the edit. Only for the old project
   * file is the rest still undone, as there is a project for the items then. An
   * item's old file that is there again with another text is left, and so is the
   * new copy, since the text may be older or cut off (TV-125).
   *
   * No item or attachment is lost in any of these. The index is read again
   * from disk, so it shows what is there. What is left is committed as an
   * unfinished write (`recorded`). A change that was undone completely leaves
   * nothing to commit.
   *
   * A process killed partway undoes nothing. `rekeyItems` removes old files
   * only after every new one is written, so that leaves duplicates at worst.
   */
  private async allOrNothing(fn: (undo: UndoLog) => Promise<void>): Promise<void> {
    const items = new Map(this.items);
    const projects = new Map(this.projects);
    const touched = [...(this.touched.getStore() ?? [])];
    const undo = new UndoLog(this.root);
    try {
      await fn(undo);
    } catch (err) {
      const left = await undo.unwind();
      if (!left.length) {
        this.items = items;
        this.projects = projects;
        this.touched.getStore()?.clear();
        this.touch(...touched);
        throw err;
      }
      this.swapIndex(await this.readIndex());
      const message = err instanceof Error ? err.message : String(err);
      throw new VaultError(
        `${message}\nHowever, undoing the change failed in part, so check these by hand: ${left.join("; ")}.`,
      );
    }
  }

  /**
   * Rewrite item keys and every reference to them, in one pass.
   *
   * Shared by renameProject and moveItemsToProject, which both have to fix the
   * same five things: the item's own key and project, its filename, its
   * attachment folder plus the paths recorded inside it, and every `parent`,
   * item-link and `dependsOn` key elsewhere in the vault that pointed at the
   * old key.
   *
   * `overrides` are keyed by the OLD key and applied as the item is rewritten —
   * needed because some changes cannot be made before or after. Clearing a
   * subtask's parent in a separate write would fail validation on its own.
   *
   * Every file change goes in `undo`, and the caller runs this inside
   * `allOrNothing`, which takes them back if any step here throws.
   */
  private async rekeyItems(
    mapping: Map<string, string>,
    undo: UndoLog,
    overrides: Map<string, Partial<Item>> = new Map(),
  ): Promise<void> {
    if (!mapping.size && !overrides.size) return;

    for (const [from, to] of mapping) {
      if (!this.items.has(from)) throw new VaultError(`No item with key ${from}`);
      if (!ITEM_KEY_RE.test(to)) throw new VaultError(`${to} is not a valid item key`);
      if (this.items.has(to) && !mapping.has(to)) {
        throw new VaultError(`Cannot re-key ${from} to ${to} — ${to} already exists`);
      }
    }

    // What each file held under the lock. A file that holds something else when
    // its turn comes was edited since, and going on would lose that edit.
    const started = new Map(this.items);
    const check = (filePath: string, key: string) => (before: Buffer) => {
      let now: Item | undefined;
      try {
        now = parseItemFile(before.toString("utf8")).value;
      } catch {
        // Broken since then, which is a change too.
      }
      if (!isDeepStrictEqual(now, started.get(key))) {
        throw new VaultError(
          `items/${path.basename(filePath)} was changed by something else while ${[...mapping.keys()][0]} was being re-keyed, ` +
            "so this was undone and that change was kept. Try again.",
        );
      }
    };

    const rewritten: Item[] = [];
    const arriving = new Set<string>();
    /** The files to remove, with the key of the item each one held. */
    const vacated: Array<{ filePath: string; key: string }> = [];
    const otherCase = await this.otherCaseHomes();
    /** Where each re-keyed item came from, by its new key. */
    const homeOf = new Map<string, { oldKey: string; oldPath: string }>();
    const attachMoves: Array<{ from: string; to: string; oldPath: string }> = [];

    for (const item of this.items.values()) {
      const newKey = mapping.get(item.key) ?? item.key;
      const keyChanged = newKey !== item.key;

      const mappedParent = item.parent ? mapping.get(item.parent) ?? item.parent : undefined;
      const links = item.links.map((l) =>
        l.type === "item" && mapping.has(l.target)
          ? { ...l, target: mapping.get(l.target) as string }
          : l,
      );
      const attachments = keyChanged
        ? item.attachments.map((a) => ({
            ...a,
            path: a.path.startsWith(`attachments/${item.key}/`)
              ? `attachments/${newKey}/${a.path.slice(`attachments/${item.key}/`.length)}`
              : a.path,
          }))
        : item.attachments;

      const dependsOn = item.dependsOn.map((dep) => mapping.get(dep) ?? dep);

      const override = overrides.get(item.key);
      const linksChanged = links.some((l, i) => l.target !== item.links[i].target);
      const depsChanged = dependsOn.some((dep, i) => dep !== item.dependsOn[i]);
      if (
        !keyChanged &&
        !linksChanged &&
        !depsChanged &&
        mappedParent === item.parent &&
        !override
      ) {
        continue;
      }

      if (keyChanged) {
        arriving.add(newKey);
        const oldPath = otherCase.get(item.key) ?? this.itemPath(item.key);
        homeOf.set(newKey, { oldKey: item.key, oldPath });
        vacated.push({ filePath: oldPath, key: item.key });
        attachMoves.push({
          from: this.attachmentDir(item.key),
          to: this.attachmentDir(newKey),
          oldPath,
        });
      } else {
        // Written to the file named for its key, so the old one would be a second copy.
        const oldPath = otherCase.get(item.key);
        if (oldPath) vacated.push({ filePath: oldPath, key: item.key });
      }

      rewritten.push({
        ...item,
        key: newKey,
        project: newKey.split("-")[0],
        parent: mappedParent,
        dependsOn,
        links,
        attachments,
        ...override,
        updated: nowIso(),
      });
    }

    // Claim every new home before touching anything else, by creating its file
    // exclusively, as createItem does. A file already there belongs to another
    // process or is a hand-edit that will not parse, and a replacing write would
    // destroy either. Claiming first keeps the likeliest refusal the cheapest to
    // undo: the only changes so far are files this call just created. A key that
    // some other item in this mapping is vacating (a chain like A→B, B→C) is
    // already ours, and keeps the replacing write.
    const vacatedPaths = new Set(vacated.map((v) => v.filePath));
    const claims = rewritten.filter(
      (i) => arriving.has(i.key) && !vacatedPaths.has(this.itemPath(i.key)),
    );
    const claimed = new Set<string>();
    // How the error describes a new file that is kept: its old file may be there, saved again.
    const keptAs = (key: string, oldPath: string, second: string, only: string) =>
      (left: ReadonlyMap<string, Buffer | undefined>) => {
        const now = left.get(oldPath);
        return now && declaresKey(now, key)
          ? `as a second copy of ${key} with its text from before that edit${second}`
          : `as the only copy of ${key}${only}`;
      };
    // How to go back to the old file, which the other items refer to. Keeping
    // the new one would mean correcting every reference by hand.
    const dropNew = (newKey: string, left: ReadonlyMap<string, Buffer | undefined>, text?: string) => {
      const { oldKey, oldPath } = homeOf.get(newKey) as { oldKey: string; oldPath: string };
      return [
        ...(text ? [`copy ${text} into items/${path.basename(oldPath)}`] : []),
        ...(left.has(this.attachmentDir(newKey))
          ? [`move attachments/${newKey} back to attachments/${oldKey}, since it is the only one and is deleted with this copy`]
          : []),
        "delete this copy",
      ].join(", then ");
    };
    for (const item of claims) {
      let written: Item;
      try {
        written = await this.writeAndIndex(item, true);
      } catch (err) {
        throw hasErrorCode(err, "EEXIST") ? new KeyTakenError(item.key) : err;
      }
      const { oldKey, oldPath } = homeOf.get(item.key) as { oldKey: string; oldPath: string };
      undo.created(this.itemPath(item.key), itemText(written), {
        keepIfLeft: [oldPath],
        kept: (left) =>
          keptAs(
            oldKey,
            oldPath,
            `. It may name keys that do not exist, and the other items call it ${oldKey}, so the easier way is to ` +
              `${dropNew(item.key, left, "what you want to keep from it")}. To keep this copy instead, delete the ` +
              "other one and correct every reference by hand",
            ": references between it and other items may name keys that no longer exist",
          )(left),
        stuck: (left, edited) =>
          `so it is a second copy of ${oldKey} that may name keys that do not exist: ` +
          dropNew(item.key, left, edited ? "the edit" : undefined),
      });
      claimed.add(item.key);
    }

    for (const item of rewritten) {
      if (claimed.has(item.key)) continue;
      const filePath = this.itemPath(item.key);
      const oldPath = otherCase.get(item.key);
      await undo.change(filePath, async () => itemText(await this.writeAndIndex(item)), {
        stuck: "so it still names the new keys",
        check: check(filePath, item.key),
        ...(oldPath && {
          keepIfLeft: [oldPath],
          kept: keptAs(
            item.key,
            oldPath,
            `. It still names the new keys, so copy what you want to keep from it into items/${path.basename(oldPath)}, then delete it`,
            ", and still names the new keys",
          ),
        }),
      });
    }

    // Then the attachment folders. After the writes, because a folder is the
    // hardest thing here to put back: Windows refuses to rename one while any
    // file in it is open, so the fewer steps left to fail after this the better.
    for (const move of attachMoves) {
      if (await pathExists(move.from)) {
        await fs.mkdir(path.dirname(move.to), { recursive: true });
        await this.moveFile(move.from, move.to);
        // The folder stays with whichever copy of the item is kept.
        undo.moved(move.from, move.to, {
          keepIfLeft: [move.oldPath],
          kept: `with the attachments of ${path.basename(move.to)}`,
          stuck: `where ${path.basename(move.from)} looks for its attachments`,
        });
      }
    }

    // Drop the files left behind, but never one that is now someone's new home.
    // Last, so that until every new file is in place the old ones still are.
    const live = new Set(rewritten.map((i) => this.itemPath(i.key)));
    for (const { filePath, key } of vacated) {
      if (live.has(filePath)) continue;
      await undo.change(filePath, () => this.removeFile(filePath), { check: check(filePath, key) });
    }
    for (const from of mapping.keys()) {
      if (!rewritten.some((i) => i.key === from)) this.items.delete(from);
    }
  }

  // ------------------------------------------------------------------- git

  /**
   * Whether writes are actually being committed.
   *
   * `commit()` is intentionally non-fatal, which means a vault that was never
   * `git init`ed accepts every write and silently keeps no history — the one
   * failure mode that loses work. This is what the UI shows so "I have undo" is
   * something you can check rather than assume.
   */
  async gitStatus(): Promise<GitStatus> {
    const enabled = this.options.git === true;
    const noGit = { enabled, gitAvailable: false, isRepo: false, ignored: false, healthy: false };
    // Only a head start: a failure is asked about again below.
    const early = this.newCommitLikely ? this.readLastCommit().catch(() => undefined) : undefined;
    this.newCommitLikely = false;

    let top = await this.readTop();
    if ("failure" in top && !top.answered) {
      // Git is missing or broken, the vault's folder is gone, or this one run
      // was killed. Only the first is an answer, so ask what tells it apart.
      try {
        await execFileAsync("git", ["--version"], { windowsHide: true });
      } catch {
        await early;
        return noGit;
      }
      top = await this.readTop();
    }
    // Waited for even without a repo: no git may be left running on return.
    await early;

    const repo = "failure" in top ? undefined : top;
    const kept = this.lastCommitRead;
    // Together, and none of them rejects, so all are over before this returns.
    const [found, newest, files, ignoring] = await Promise.all([
      "failure" in top ? this.whyUnread(top.failure) : {},
      repo?.head && repo.tree && repo.head === kept?.fullHash
        ? { value: kept.commit }
        : this.tryRead(async () => repo && this.readLastCommit()),
      // `git log` does not look at the commit's files, and the next commit has
      // to. Asked again by itself, so that git says what is wrong with them.
      this.tryRead(async () => repo?.head && !repo.tree && this.askGit(["ls-tree", "-z", "HEAD"])),
      // Being inside a repo is not enough. A vault the repo ignores accepts
      // every write and keeps no history at all — which is how this method
      // reported "healthy" for a vault sitting gitignored inside another repo.
      // Git never ignores the top folder of a repo itself.
      this.tryRead(async () => (repo?.prefix ? this.isIgnored(repo.prefix) : false)),
    ]);
    const reads: Unread[] = [found, newest, files, ignoring];
    if (reads.some((read) => read.noHistory === "no-git")) return noGit;
    const lastCommit = newest.value;
    const ignored = ignoring.value ?? false;
    // The first one, in this order, so that the same damage reads the same at
    // every status.
    const fault = reads.find((read) => read.fault !== undefined)?.fault;

    return {
      enabled,
      gitAvailable: true,
      isRepo: repo !== undefined,
      repoRoot: repo?.root,
      ignored,
      // A copy, so that nothing the caller does to it reaches the one kept.
      lastCommit: lastCommit && { ...lastCommit },
      lastError: this.autoCommit.lastError,
      ...(fault !== undefined && { fault }),
      healthy: enabled && repo !== undefined && !ignored && !this.autoCommit.lastError && fault === undefined,
    };
  }

  /**
   * The repository the vault is in, the vault's path in it (empty at its top,
   * else ending in a slash), and the full hashes of its newest commit and that
   * commit's tree, in one git process. No `head` or no `tree` when git finds
   * none there, or cannot read it: `HEAD` alone would still give a hash for a
   * commit that is damaged.
   *
   * Or the failure, when git found no repository. It is `answered` only with
   * 128, git's own code for a fatal error. On Windows, a git ended by another
   * process exits with 1.
   */
  private async readTop(): Promise<
    { root: string; prefix: string; head?: string; tree?: string } | { failure: unknown; answered: boolean }
  > {
    let printed: string;
    let failure: unknown;
    try {
      const asked = ["--show-toplevel", "--show-prefix", "HEAD^{commit}", "HEAD^{tree}"];
      printed = (await this.readGit(["rev-parse", ...asked])).toString("utf8");
    } catch (err) {
      const { code, stdout } = err as { code?: unknown; stdout?: Buffer };
      if (code !== 128) return { failure: err, answered: false };
      // What it found before it failed on the commit is printed all the same.
      printed = stdout?.toString("utf8") ?? "";
      failure = err;
    }
    // One line each. Where there is no such commit or tree, git may repeat what
    // it was asked for instead, and it stops there.
    const lines =
      /^([^]+?)\n(.*)\n(?:([0-9a-f]{40,})\n(?:([0-9a-f]{40,})\n)?)?(?:HEAD\^\{(?:commit|tree)\}\n)?$/.exec(printed);
    if (!lines) {
      return { failure: failure ?? new Error("git rev-parse gave an answer that was not understood"), answered: true };
    }
    const [, root, prefix, head, tree] = lines;
    return { root: path.resolve(root.trim()), prefix, head, tree };
  }

  /**
   * Whether git ignores the vault's folder, given its path in the repository.
   * Not its path on disk, which git calls "outside repository" when the vault
   * was opened through a junction. Throws when git cannot tell.
   */
  private async isIgnored(prefix: string): Promise<boolean> {
    try {
      await this.askGit(["check-ignore", "-q", `:(top)${prefix.replace(/\/$/, "")}`], [1, 128], PLAIN_PATHSPECS);
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return false;
      throw err;
    }
  }

  /** The newest commit, kept in `lastCommitRead`. Throws when there is none or it cannot be read. */
  private async readLastCommit(): Promise<GitStatus["lastCommit"]> {
    const stdout = await this.askGit(["log", "-1", "--format=%H%x00%h%x00%s%x00%cI"]);
    const [fullHash, hash, subject = "", at = ""] = stdout.toString("utf8").trim().split("\0");
    if (!hash) return undefined;
    const commit = { hash, subject, at };
    this.lastCommitRead = { fullHash, commit };
    return commit;
  }

  /**
   * Set git up for this vault and prove that a commit lands.
   *
   * The order is the point of this method:
   *
   * 1. **Identity before `git init`.** Without a `user.name` and `user.email`,
   *    `git add` succeeds and `git commit` fails. `commit()` swallows that by
   *    design, so every write would land with none of them committed. Checking
   *    afterwards would leave a repo that has no way to commit. When identity
   *    is missing, this returns `needs-identity` so the caller can ask for two
   *    fields, rather than failing.
   * 2. **`.gitattributes` before the first `git add`.** Otherwise Windows
   *    stages CRLF while the vault writes LF, every file reads as wholly
   *    modified, and the stable frontmatter ordering the diffs depend on is
   *    lost. It is only written when absent, never over one the user wrote.
   * 3. **Verify by doing it.** `healthy` only turns false after a commit has
   *    already failed, so a fresh repo looks healthy whether or not a commit
   *    can land. The initial commit is `--allow-empty` so that the same proof
   *    works for a repo that exists, has nothing to stage, and was failing to
   *    commit. It is read back from `git log` before `done` is returned.
   *
   * It is a snapshot, so unlike a write's commit it takes everything in the
   * vault's folder, hand edits included. In a repo that holds more than the
   * vault it takes nothing outside that folder (TV-95).
   *
   * Throws, with nothing changed, over a repository that git cannot read.
   * `git init` there can start a second history on top of the first one, and
   * the reason is what helps the user mend it (TV-141).
   */
  async turnOnHistory(options: TurnOnHistoryOptions = {}): Promise<TurnOnHistoryResult> {
    const git = (args: string[]) =>
      execFileAsync("git", args, { cwd: this.root, maxBuffer: Number.POSITIVE_INFINITY });

    try {
      await execFileAsync("git", ["--version"]);
    } catch {
      return { outcome: "no-git" };
    }

    const status = await this.gitStatus();
    if (!status.gitAvailable) return { outcome: "no-git" };
    if (status.fault !== undefined) {
      throw new VaultError(
        `History could not be turned on: git cannot read the repository of the vault in ${this.root}: ${status.fault}`,
      );
    }
    // Inside an outer repo that ignores the vault, `git init` would nest a
    // second repository inside the first.
    const nested = status.isRepo && status.ignored;
    if (nested && !options.allowNested) {
      return { outcome: "nested", repoRoot: status.repoRoot ?? this.root };
    }

    const identity = options.identity && {
      name: options.identity.name.trim(),
      email: options.identity.email.trim(),
    };
    if (identity) {
      if (!identity.name) throw new VaultError("A name is needed to sign the commits.");
      if (!/^[^\s@]+@[^\s@]+$/.test(identity.email)) {
        throw new VaultError(`${identity.email || "An empty email"} is not an email address.`);
      }
    } else if (!(await this.hasGitIdentity())) {
      return { outcome: "needs-identity" };
    }

    try {
      const attributes = path.join(this.root, ".gitattributes");
      if (!(await pathExists(attributes))) await writeFileAtomic(attributes, "* text eol=lf\n");

      if (!status.isRepo || nested) await git(["init", "-q"]);
      if (identity) {
        await git(["config", "user.name", identity.name]);
        await git(["config", "user.email", identity.email]);
      }

      await assertCanCommitPart(this.root);
      await git(["add", "-A", "--", "."]);
      // Where git ignores every file here, "." matches nothing and is refused.
      // `--only` with no path then makes the empty commit, and still leaves
      // what is staged elsewhere in the repo out of it.
      const { stdout: tracked } = await git(["ls-files", "--", "."]);
      await git([
        ...["commit", "--allow-empty", "--only", "-q", "-m", TURN_ON_HISTORY_SUBJECT, "--no-verify"],
        ...(tracked ? ["--", "."] : []),
      ]);
      const { stdout } = await git(["log", "-1", "--format=%h%x00%s"]);
      const [hash = "", subject = ""] = stdout.trim().split("\0");
      if (subject !== TURN_ON_HISTORY_SUBJECT) {
        throw new Error(`the newest commit is "${subject}", not the one just made`);
      }

      this.autoCommit.caughtUp();
      this.newCommitLikely = true;
      return { outcome: "done", commit: { hash, subject } };
    } catch (err) {
      const detail = gitStderr(err).trim() || (err instanceof Error ? err.message : String(err));
      throw new VaultError(`History could not be turned on: ${detail.split("\n")[0]}`);
    }
  }

  /**
   * Whether git would sign a commit made here, as configured at any level.
   * Strict on purpose: some git builds invent `user@host` when nothing is set,
   * and a history signed that way is not one anybody chose.
   */
  private async hasGitIdentity(): Promise<boolean> {
    try {
      const get = (key: string) => execFileAsync("git", ["config", "--get", key], { cwd: this.root });
      const [{ stdout: name }, { stdout: email }] = await Promise.all([
        get("user.name"),
        get("user.email"),
      ]);
      return name.trim() !== "" && email.trim() !== "";
    } catch {
      return false; // `config --get` exits 1 for an unset key
    }
  }

  /**
   * A page of vault commits, newest first, with their patches read back into
   * vault terms by history.ts.
   *
   * The subjects this writes are deliberately terse (`Update OPS-5`, `Update 2
   * items`), so a list of them would say nothing. All the meaning is in the
   * diff, which is why this fetches patches rather than just a log.
   *
   * Throws a VaultError when the log cannot be read. An empty page is an answer:
   * `noHistory` on it says when there is no history to read at all.
   */
  async history(query: HistoryQuery = {}): Promise<HistoryPage> {
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const offset = Math.max(query.offset ?? 0, 0);

    // So a malformed key is a clean empty answer rather than a confusing git
    // error about an unmatched pathspec.
    if (query.key && !ITEM_KEY_RE.test(query.key)) return { entries: [], hasMore: false };
    if (query.project && !PROJECT_KEY_RE.test(query.project)) {
      return { entries: [], hasMore: false };
    }

    const page = await this.tryRead(async () => {
      if (query.key) return this.itemHistory(query.key, offset, limit);

      // A pathspec is always passed, never omitted. gitStatus() already models
      // repoRoot !== root because a vault can sit inside a larger notes repo;
      // with no pathspec, History would list that repo's unrelated commits.
      // attachments/ is left out because a diff of PDF bytes is unreadable, and
      // nothing is lost: attaching a file also rewrites the item's `attachments`
      // array in the same commit, which is the legible version of the event.
      const paths = query.project
        ? [
            `items/${query.project}-*.md`,
            `projects/${query.project}.md`,
            `.trash/items/${query.project}-*.md`,
          ]
        : ["items", "projects", ".trash/items", SCRATCH_DIR, `.trash/${SCRATCH_DIR}`];

      const stdout = await this.readPatches([
        // Paths from the vault's folder, not from the top of the repository it
        // may be a folder in. Otherwise no path in a nested vault is an item's.
        "--relative",
        // Git's default 50% rename threshold, deliberately not tightened. Trash
        // and restore show up as R100 pairs between items/ and .trash/items/,
        // but a project rename scores only 57–75% because the key is rewritten
        // inside the file too.
        "-M",
        `--skip=${offset}`,
        // The +1 is how hasMore is learned, with no second rev-list --count.
        "-n",
        String(limit + 1),
        "--",
        ...paths,
      ]);
      const entries = await inSlices(readGitLog(stdout));
      return { entries: entries.slice(0, limit), hasMore: entries.length > limit };
    });
    if (page.value) return page.value;
    if (page.noHistory) return { entries: [], hasMore: false, noHistory: page.noHistory };
    throw new VaultError(`This vault's history could not be read: ${page.fault}`);
  }

  /**
   * What `read` gives, or why it failed. Never rejects. A read that failed
   * because there were no commits yet is done once more when there is one by
   * then, as another process can make the first one at any moment.
   */
  private async tryRead<T>(read: () => Promise<T>): Promise<Unread & { value?: T }> {
    try {
      return { value: await read() };
    } catch (err) {
      const why = await this.whyUnread(err);
      if (why.noHistory || why.fault !== undefined) return why;
    }
    try {
      return { value: await read() };
    } catch (err) {
      return { fault: this.readGitFailure(err) };
    }
  }

  /**
   * What a failed read means: that there is no history, or a fault and its
   * reason. `history()` and `gitStatus()` both ask here, so that they cannot
   * disagree about the same repository. Neither when the first commit was made
   * just after the read, which can then be done again.
   */
  private async whyUnread(err: unknown): Promise<Unread> {
    try {
      const noHistory = await this.whyNoHistory(err);
      if (noHistory === "committed-since") return {};
      return noHistory ? { noHistory } : { fault: this.readGitFailure(err) };
    } catch (found) {
      return { fault: this.readGitFailure(found) };
    }
  }

  /**
   * Which normal state without a history a failed read was, or undefined for a
   * real failure. Only the texts known here count, so that whatever else git
   * says, now or in a later version, is never taken for an empty history.
   *
   * Goes by what the failed run printed, which `readGit` keeps in English. git
   * exits 128 for these and for a damaged repository alike. Throws when a
   * closer look finds the failure, or fails itself.
   */
  private async whyNoHistory(err: unknown): Promise<HistoryPage["noHistory"] | "committed-since"> {
    // Node reports a folder that is gone in the same way as a git that is.
    if (hasErrorCode(err, "ENOENT")) return (await isFolder(this.root)) ? "no-git" : undefined;

    const said = gitStderr(err);
    if (/^fatal: your current branch .* does not have any commits yet$/m.test(said)) {
      return (await this.isBranchNew()) ? "no-commits" : "committed-since";
    }
    // "(or any of the parent directories)" or "(or any parent up to mount point
    // …)". git says the same about a `.git` it finds damaged.
    // The other one is about a bare repository, which has no folder of files that
    // the vault could be in, such as `project/.bare` with its worktrees and the
    // vault beside it. In the vault's own repository it is a wrong setting.
    if (
      /^fatal: (not a git repository \(or any |this operation must be run in a work tree$)/m.test(said) &&
      (await isAbsent(path.join(this.root, ".git")))
    ) {
      return "not-a-repo";
    }
    return undefined;
  }

  /**
   * Whether the current branch, on which git found no commits, has never had
   * any. git says "does not have any commits yet" about a branch whose ref is
   * lost too, but the log it keeps of a branch's changes is another file, and is
   * still there. A branch that is new has none, also when others have commits.
   *
   * False when a commit can be read there by now, and throws when it is lost.
   */
  private async isBranchNew(): Promise<boolean> {
    const ref = (await this.askGit(["symbolic-ref", "HEAD"])).toString("utf8").trimEnd();
    try {
      await this.askGit(["reflog", "exists", ref], [1, 128]);
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return true; // no such log
      throw err;
    }
    try {
      await this.askGit(["rev-parse", "-q", "--verify", "HEAD^{commit}"], [1, 128]);
      return false;
    } catch {
      throw new VaultError(
        `there have been commits on the branch ${ref.replace(/^refs\/heads\//, "")}, ` +
          "but git can no longer find the newest one",
      );
    }
  }

  /** Why a history read failed, in git's words where it gave any. */
  private readGitFailure(err: unknown): string {
    if (hasErrorCode(err, "ENOENT") || hasErrorCode(err, "ENOTDIR")) {
      return `there is no folder at ${this.root}`;
    }
    if (hasErrorCode(err, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) {
      return `the changes on this page are over ${PATCH_LIMIT_MB} MB, the most that is read at once`;
    }
    const lines = gitStderr(err)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const reason =
      lines.find((line) => line.startsWith("fatal:")) ??
      lines.find((line) => line.startsWith("error:")) ??
      lines[0];
    // Reads like the normal case, which `whyNoHistory` has ruled out.
    if (reason?.startsWith("fatal: not a git repository (or any ")) {
      return `git does not accept the .git in the vault's folder (${reason})`;
    }
    if (reason) return reason;
    // Node's own message for a git that ran and failed is its whole command line.
    const { code, signal } = err as { code?: unknown; signal?: unknown };
    if (signal) return `git was stopped by ${String(signal)}`;
    if (typeof code === "number") return `git exited with code ${code} and gave no reason`;
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * One item's page: find its commits, then read the patches of the page only.
   *
   * Not `git log --follow`, which cannot do this. It follows copies as well as
   * renames, so it lists a similar item's changes; it counts every commit in
   * the vault for `--skip`, so pages repeat; and it loses an item whose re-key
   * rewrote more than half the file (TV-112).
   */
  private async itemHistory(key: string, offset: number, limit: number): Promise<HistoryPage> {
    const commits = await this.itemCommits(key, offset + limit + 1);
    const page = commits.slice(offset, offset + limit);
    if (page.length === 0) return { entries: [], hasMore: false };

    // Where the file went, for a commit that took it away: the trash, or the
    // key it has now. Usually only the newest entry, when `key` is not live.
    for (const commit of page) {
      if (commit.status !== "D") continue;
      const added = await this.itemFilesIn(commit.hash, "A", commit.path);
      const to = await this.sameItem(
        commit.before,
        added.map((c) => ({ blob: c.after, path: c.path })),
      );
      if (to) commit.to = to.path;
    }

    return { entries: await this.readItemPatches(page), hasMore: commits.length > offset + limit };
  }

  /**
   * The commits that changed one item, newest first, until there are `want` of
   * them or the item starts.
   *
   * Takes a `git log` of the item's path for each path it has had. Where that
   * path was added, the item either starts or came from a file the same commit
   * deleted, and the `id` in the two files says which. The `id` is the one
   * field that survives a re-key, and the vault gives every item its own.
   *
   * There is no limit on this but `want`: each path adds at least one commit
   * to the list and costs two git runs, plus one for every ID_BATCH item files
   * deleted in the commit that moved it. One more finds the file as it is now.
   *
   * It throws when any git run fails. A short list would say that the item
   * starts where the reading stopped.
   */
  private async itemCommits(key: string, want: number): Promise<ItemCommit[]> {
    const commits: ItemCommit[] = [];
    let file: string | undefined = `items/${key}.md`;
    // Empty rather than HEAD, so that git's error for a repository without
    // commits says so, instead of "bad revision 'HEAD'".
    let since: string[] = [];
    let tip: string | undefined;

    while (file !== undefined) {
      const pathspec: string = file;
      file = undefined;
      const log = await this.itemLog(pathspec, since, tip, want - commits.length);

      for (const [i, change] of log.entries()) {
        const { hash, status, before, path: at } = change;
        const commit: ItemCommit = { hash, status, before, path: at };
        commits.push(commit);
        if (commits.length === want) return commits;
        if (status !== "A") continue;

        const deleted = (await this.itemFilesIn(hash, "D", at)).map((c) => ({
          blob: c.before,
          path: c.path,
        }));
        const older = log[i + 1];
        const source = await this.sameItem(change.after, [
          ...deleted,
          // The same item under the same path before that: removed and put
          // back by a later commit, or added on two branches since merged, as a
          // squash merge or a cherry-pick does.
          ...(older
            ? [{ blob: older.status === "D" ? older.before : older.after, path: at }]
            : []),
        ]);
        // Two ids can be one item's, when one was edited by hand.
        if (source?.path === at || (!source && older?.own)) continue;
        if (!source) return commits; // the item starts here

        commit.from = source.path;
        file = `:(top,literal)${source.path}`;
        since = [`${hash}^`];
        tip = source.blob;
        break;
      }
    }
    return commits;
  }

  /**
   * The commits that changed the file at one path, newest first, at least
   * `want` of them if there are that many, without those of another item that
   * had the same path. Two branches that each create an item can give both the
   * same key, and after a merge the log of that path holds both.
   *
   * `own` is set on a commit whose file holds an `id` known to be the item's.
   *
   * `tip` is the file's blob where the log starts. Not given for the first
   * path, where it is looked up, and stays undefined for a key that is not live.
   */
  private async itemLog(
    pathspec: string,
    since: string[],
    tip: string | undefined,
    want: number,
  ): Promise<Array<RawChange & { hash: string; own?: boolean }>> {
    // The whole log is read only when some of its newest commits are left out,
    // so that a page never depends on how much was asked for.
    for (const limit of [["-n", String(want)], []]) {
      const stdout = await this.readGit([
        "log",
        "--no-color",
        "--no-follow",
        "--no-renames",
        "--no-merges",
        "--full-history",
        // Not by date, git's default: a clock that was behind on one of two
        // merged branches would list an edit after the item's creation, where
        // the reading stops.
        "--topo-order",
        "--raw",
        "-z",
        "--no-abbrev",
        `--format=${HISTORY_RAW_FORMAT}`,
        ...limit,
        ...since,
        "--",
        pathspec,
      ]);
      const log = parseRawLog(stdout.toString("utf8"));
      if (log.length === 0) return log;
      if (since.length === 0 && tip === undefined) {
        const now = await this.readGit(["ls-tree", "-z", "HEAD", "--", pathspec]);
        tip = /^\d+ blob ([0-9a-f]+)\t/.exec(now.toString("utf8"))?.[1];
      }

      // Each commit starts from what the one before it left, back from the file
      // as it is now: one line of changes to one file, and nothing to tell apart.
      const newest = log[0]!;
      const oneLine =
        (tip === undefined ? newest.status === "D" : newest.after === tip) &&
        log.every((c, i) => {
          const older = log[i + 1];
          return !older || (c.status !== "A" && c.before === older.after);
        });
      if (oneLine) return log;

      const whole = limit.length === 0 || log.length < want;
      const item = tip ?? log.find((c) => c.status === "D")?.before;
      if (item === undefined && !whole) continue;

      const ids = await this.itemIds([
        ...(item === undefined ? [] : [item]),
        ...log.flatMap((c) => [c.before, c.after]).filter((blob) => !/^0+$/.test(blob)),
      ]);
      const idOf = (c: RawChange) => ids.get(c.status === "D" ? c.before : c.after);
      const id = item === undefined ? idOf(newest) : ids.get(item);
      if (id === undefined) return log; // nothing to tell another item by

      // An id edited by hand is the same item under both. So when a commit
      // changed the id and one of the two is the item's, take the other as well,
      // until there are no more. Both ways round, because the edit can be on a
      // branch whose file the merge did not keep.
      const own = new Set([id]);
      for (let size = 0; size !== own.size; ) {
        size = own.size;
        for (const c of log) {
          const [was, is] = [ids.get(c.before), ids.get(c.after)];
          if (was === undefined || is === undefined) continue;
          if (own.has(was) || own.has(is)) own.add(was).add(is);
        }
      }
      const marked = log.map((c) => ({ ...c, own: own.has(idOf(c) ?? "") }));
      const mine = marked.filter((c) => c.own || idOf(c) === undefined);
      if (!whole) {
        if (mine.length === log.length) return mine;
        continue;
      }
      // An item starts where its file is added. When none of these commits does
      // that, a merge did it, and merges are not in the log: it edited the id,
      // or put the item at a path another one also had. The two look the same
      // here, so leave no commit out. For the second, those are the other item's.
      return mine.some((c) => c.status === "A")
        ? mine
        : log.map((c) => ({ ...c, own: idOf(c) !== undefined }));
    }
    return []; // not reached: the second round has the whole log
  }

  /** The `id` in each of these item files, undefined where none can be read. */
  private async itemIds(blobs: string[]): Promise<Map<string, string | undefined>> {
    const reader = new FrontmatterReader();
    const ids = new Map<string, string | undefined>();
    const all = [...new Set(blobs)];
    for (let at = 0; at < all.length; at += ID_BATCH) {
      const batch = all.slice(at, at + ID_BATCH);
      const files = parseBlobBatch(
        await this.readGit(["cat-file", "--batch"], { input: `${batch.join("\n")}\n` }),
      );
      const contents = batch.map((blob) => {
        const bytes = files.get(blob);
        if (bytes === undefined) throw new VaultError(`git has no blob ${blob}`);
        return bytes;
      });
      const found = await inSlices(itemIdsOf(contents, reader));
      batch.forEach((blob, i) => ids.set(blob, found[i]));
    }
    return ids;
  }

  /**
   * The item files, live or in the trash, that one commit added or deleted, the
   * likeliest other end of a move from or to `path` first.
   *
   * From the whole repository, those in the same vault folder first. The folder
   * itself can move, and then an item's file goes from one to the other.
   */
  private async itemFilesIn(hash: string, status: "A" | "D", path: string): Promise<RawChange[]> {
    const stdout = await this.readGit([
      "diff-tree",
      "--root",
      "-r",
      "--no-commit-id",
      "--no-renames",
      "--no-abbrev",
      "--raw",
      "-z",
      `--diff-filter=${status}`,
      hash,
    ]);
    const files = parseRawLog(stdout.toString("utf8")).filter((c) => splitItemPath(c.path));
    const folder = splitItemPath(path)?.folder;
    const here = (c: RawChange) => splitItemPath(c.path)?.folder === folder;
    return [
      ...likeliestFirst(path, files.filter(here)),
      ...likeliestFirst(path, files.filter((c) => !here(c))),
    ];
  }

  /** The first of `candidates` holding the same `id` as the item file `blob`. */
  private async sameItem<T extends { blob: string }>(
    blob: string,
    candidates: T[],
  ): Promise<T | undefined> {
    const decoder = new TextDecoder();
    const reader = new FrontmatterReader();
    const idOf = async (file: Uint8Array) => (await inSlices(itemIdsOf([file], reader)))[0];
    let id: string | undefined;
    let unread: string | undefined;
    for (let at = 0; at < candidates.length; at += ID_BATCH) {
      const batch = candidates.slice(at, at + ID_BATCH);
      const blobs = [...(at === 0 ? [blob] : []), ...batch.map((c) => c.blob)];
      const files = parseBlobBatch(
        await this.readGit(["cat-file", "--batch"], { input: `${blobs.join("\n")}\n` }),
      );
      if (at === 0) {
        const own = files.get(blob);
        if (own === undefined) throw new VaultError(`git has no blob ${blob}`);
        id = await idOf(own);
      }
      const wanted = id;
      if (!wanted) return undefined;
      for (const candidate of batch) {
        const bytes = files.get(candidate.blob);
        if (bytes === undefined) {
          unread = candidate.blob;
          continue;
        }
        // The cheap test first: YAML is only parsed where the id is in the text.
        if (decoder.decode(bytes).includes(wanted) && (await idOf(bytes)) === wanted) {
          return candidate;
        }
      }
    }
    // One of these might have been it, so "no match" would be a guess.
    if (unread) throw new VaultError(`git has no blob ${unread}`);
    return undefined;
  }

  /** The patches of these commits, in this order, each with the item's file only. */
  private async readItemPatches(commits: ItemCommit[]): Promise<HistoryEntry[]> {
    const paths = new Set(commits.flatMap((c) => [c.path, c.from ?? c.path, c.to ?? c.path]));
    const stdout = await this.readPatches([
      "--no-walk=unsorted",
      "--no-follow",
      // As good as "always a rename". Which file became which is already known
      // from the id, and only those paths are given, so a re-key that rewrote
      // most of the file still reads as one.
      "-M01%",
      ...commits.map((c) => c.hash),
      "--",
      ...[...paths].map((p) => `:(top,literal)${p}`),
    ]);
    // Each commit's paths start at the folder the vault was in at that commit.
    // One outside it, which only a move of the folder has, starts with `../` or
    // at the top of the repository.
    const folders = new Map(commits.map((c) => [c.hash, splitItemPath(c.path)?.folder ?? ""]));
    const toVaultPath = (p: string, hash: string): string => {
      const folder = folders.get(hash) ?? "";
      return p.startsWith(folder) ? p.slice(folder.length) : path.posix.relative(folder, p);
    };
    const byHash = new Map(
      (await inSlices(readGitLog(stdout, toVaultPath))).map((entry) => [entry.hash, entry]),
    );

    const entries: HistoryEntry[] = [];
    for (const commit of commits) {
      const entry = byHash.get(commit.hash);
      if (!entry) throw new VaultError(`git did not return commit ${commit.hash}`);
      const [now, from] = (
        commit.to ? [commit.to, commit.path] : [commit.path, commit.from]
      ).map((p) => p && toVaultPath(p, commit.hash));
      const own = entry.files.find((f) => f.path === now && f.fromPath === from);
      if (own) entries.push({ ...entry, files: [own] });
      // Another item can hold a key this one had before, and git may have
      // paired the wrong two files. Alone, only this commit's paths are given.
      else if (commits.length > 1) entries.push(...(await this.readItemPatches([commit])));
      else entries.push(entry);
    }
    return entries;
  }

  /** Run `git log --patch` with these arguments, for `parseGitLog` to read. */
  private async readPatches(args: string[], [context, ...less] = PATCH_CONTEXT): Promise<string> {
    const read = [
      "log",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      // The prefixes history.ts takes off again, whatever the user's own
      // diff.srcPrefix or diff.noprefix says.
      "--src-prefix=a/",
      "--dst-prefix=b/",
      // With this much context the single hunk spans the whole file, so
      // history.ts can rebuild both sides byte-for-byte and run the real
      // frontmatter parser over them. Exact for multi-line YAML and the nested
      // sync block, where no hunk heuristic can be. A file longer than this
      // loses what changed in it, and long comment threads do pass 1,000 lines.
      "--patch",
      `--unified=${context}`,
      `--format=${HISTORY_LOG_FORMAT}`,
      ...args,
    ];
    try {
      const maxBuffer = PATCH_LIMIT_MB * 1024 * 1024;
      return (await this.readGit(read, { maxBuffer })).toString("utf8");
    } catch (err) {
      // A page that says less about its longest files, rather than no page.
      if (less.length === 0 || !hasErrorCode(err, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) throw err;
      return this.readPatches(args, less);
    }
  }

  /**
   * `readGit`, run once more when the first run ended without an answer: it was
   * killed, or did not start. `answers` are the exit codes that are one, and
   * 128 is git's own for a fatal error.
   */
  private async askGit(
    args: string[],
    answers: readonly number[] = [128],
    env: NodeJS.ProcessEnv = {},
  ): Promise<Buffer> {
    try {
      return await this.readGit(args, { env });
    } catch (err) {
      const { code } = err as { code?: unknown };
      if (typeof code === "number" && answers.includes(code)) throw err;
      return this.readGit(args, { env });
    }
  }

  /**
   * Run one git command that only reads, and return what it printed. Throws
   * git's own error when it fails: `history()` decides what that means, so that
   * several runs behind one page cannot fail in different ways.
   */
  private async readGit(
    args: string[],
    {
      input,
      maxBuffer = Number.POSITIVE_INFINITY,
      env = {},
    }: { input?: string; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
  ): Promise<Buffer> {
    // execFile takes an argv array, so there is no shell to inject into.
    const running = execFileAsync("git", [...HISTORY_CONFIG, ...args], {
      cwd: this.root,
      // `whyNoHistory` reads git's messages, which are translated on some
      // systems. What git prints about commits and files does not depend on it.
      env: { ...process.env, LC_ALL: "C", ...env },
      encoding: "buffer",
      // execFile's own default is 1 MB, and a read that passes the limit fails.
      // None by default: these are lists of files, and at most ID_BATCH item
      // files at a time, however large each of them is.
      maxBuffer,
      windowsHide: true,
    });
    if (input !== undefined) {
      // A git that fails to start or exits early closes the pipe. The exit is
      // what gets reported; without a listener this would crash the process.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(input);
    }
    return (await running).stdout;
  }

  // ------------------------------------------------------------ validation

  private assertParentValid(childType: string, parentKey: string, selfKey?: string): void {
    if (selfKey && parentKey === selfKey) {
      throw new VaultError("An item cannot be its own parent");
    }
    const parent = this.items.get(parentKey);
    if (!parent) {
      throw new VaultError(`Parent ${parentKey} does not exist in this vault`);
    }
    if (childType === "epic") {
      throw new VaultError("Epics sit at the top of the hierarchy and cannot have a parent");
    }
    if (childType === "subtask") {
      if (parent.type === "subtask" || parent.type === "epic") {
        throw new VaultError(
          `Subtasks hang off a story, task, or bug. ${parentKey} is ${parent.type === "epic" ? "an epic" : "a subtask"}.`,
        );
      }
      return;
    }
    // story / task / bug
    if (parent.type !== "epic") {
      throw new VaultError(
        `A ${childType} can only be parented to an epic. ${parentKey} is a ${parent.type}.`,
      );
    }
    // Guard against cycles introduced by re-parenting.
    let cursor: string | undefined = parentKey;
    const seen = new Set<string>();
    while (cursor) {
      if (selfKey && cursor === selfKey) {
        throw new VaultError(`Re-parenting ${selfKey} to ${parentKey} would create a cycle`);
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      cursor = this.items.get(cursor)?.parent;
    }
  }

  /**
   * Checks a `dependsOn` list about to be written and returns it with
   * duplicates folded. `selfKey` is undefined for an item not created yet,
   * whose cycle check waits for its key (assertNoDependencyCycle).
   *
   * Only keys not already in `previous` are checked for existence and
   * cycles, so a key an older build left dangling does not block every later
   * edit of the list; doctor reports it instead. When `checkAllAncestors` is
   * set (the parent is changing), every key is checked against the new
   * ancestors, not just the added ones.
   *
   * Refused, so nothing is written:
   * - a key naming no item in the vault (any project: SA can wait on TV);
   * - the item's own key;
   * - one of its ancestors. The ancestor cannot close until this item does,
   *   so this item could never become ready;
   * - a key whose own dependencies lead back here. The error names the path.
   */
  private checkDependsOn(
    selfKey: string | undefined,
    parent: string | undefined,
    next: readonly string[],
    previous: readonly string[],
    checkAllAncestors: boolean,
  ): string[] {
    const deps = [...new Set(next)];
    const added = deps.filter((dep) => !previous.includes(dep));
    for (const dep of added) {
      if (dep === selfKey) throw new VaultError(`${dep} cannot depend on itself`);
      if (!this.items.has(dep)) {
        throw new VaultError(`Cannot depend on ${dep}: no item with that key in this vault`);
      }
    }

    const ancestors = new Set<string>();
    for (let cursor = parent; cursor && !ancestors.has(cursor); ) {
      ancestors.add(cursor);
      cursor = this.items.get(cursor)?.parent;
    }
    for (const dep of checkAllAncestors ? deps : added) {
      if (ancestors.has(dep)) {
        throw new VaultError(
          `${selfKey ?? "This item"} cannot depend on ${dep}: ${dep} is one of its parents, which cannot close until it does`,
        );
      }
    }

    if (selfKey) this.assertNoDependencyCycle(selfKey, added);
    return deps;
  }

  /** The chain of parents above `parent`, `parent` itself included. */
  private ancestorChain(parent: string | undefined): string[] {
    const chain: string[] = [];
    for (let cursor = parent; cursor && !chain.includes(cursor); ) {
      chain.push(cursor);
      cursor = this.items.get(cursor)?.parent;
    }
    return chain;
  }

  /**
   * Refuses putting `key` under `newParent` when an item beneath `key` waits
   * on one of the ancestors the move gives it: that ancestor cannot close
   * until the descendant does, so the descendant could never become ready.
   * `key`'s own list is checked by checkDependsOn; this covers its subtree,
   * whose parents do not change but whose ancestors do.
   */
  private assertNoDescendantWaitsOnAncestor(key: string, newParent: string | undefined): void {
    const ancestors = new Set(this.ancestorChain(newParent));
    if (!ancestors.size) return;
    for (const below of this.descendants(key)) {
      const dep = below.dependsOn.find((d) => ancestors.has(d));
      if (dep) {
        throw new VaultError(
          `Cannot put ${key} under ${newParent}: ${below.key}, beneath ${key}, depends on ${dep}, which would become one of its parents and cannot close until it does`,
        );
      }
    }
  }

  /**
   * Items that depend on one of their own ancestors, which can never close
   * first, so the item is never ready. A write refuses this, but a hand edit
   * or an older build's re-parent can leave one on disk. For `vault doctor`.
   */
  dependenciesOnAncestors(): { key: string; ancestor: string }[] {
    this.assertLoaded();
    const found: { key: string; ancestor: string }[] = [];
    for (const item of this.items.values()) {
      const ancestors = new Set(this.ancestorChain(item.parent));
      for (const dep of item.dependsOn) {
        if (ancestors.has(dep)) found.push({ key: item.key, ancestor: dep });
      }
    }
    return found.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  }

  /**
   * Refuses when any of `added` already leads back to `selfKey` through the
   * `dependsOn` lists on disk, naming the loop, e.g. "TV-5 -> TV-4 -> TV-5".
   * Walking from the added keys is enough: a loop through `selfKey` has to
   * leave it by one of its own dependencies, and the ones it already had did
   * not lead back (or that loop is already on disk, for doctor to report).
   */
  private assertNoDependencyCycle(selfKey: string, added: readonly string[]): void {
    for (const dep of added) {
      const loop = this.dependencyPath(dep, selfKey);
      if (loop) {
        throw new VaultError(
          `${selfKey} cannot depend on ${dep}: that would make a cycle, ${[selfKey, ...loop].join(" -> ")}`,
        );
      }
    }
  }

  /**
   * A path of `dependsOn` steps from `from` to `to`, both ends included, or
   * undefined when there is none. Iterative, so a long chain cannot overflow
   * the stack, and each key is visited once, so a loop already on disk ends
   * the walk rather than hanging it.
   */
  private dependencyPath(from: string, to: string): string[] | undefined {
    const cameFrom = new Map<string, string | undefined>([[from, undefined]]);
    const queue = [from];
    while (queue.length) {
      const key = queue.shift() as string;
      if (key === to) {
        const route: string[] = [];
        for (let k: string | undefined = key; k !== undefined; k = cameFrom.get(k)) route.unshift(k);
        return route;
      }
      for (const next of this.items.get(key)?.dependsOn ?? []) {
        if (cameFrom.has(next)) continue;
        cameFrom.set(next, key);
        queue.push(next);
      }
    }
    return undefined;
  }

  /**
   * Dependency loops already on disk, each as a path that starts and ends on
   * the same key. A write never makes one (checkDependsOn), but a hand edit,
   * or two builds writing at once, can. For `vault doctor`. Each loop is
   * reported once, from its smallest key.
   */
  dependencyCycles(): string[][] {
    this.assertLoaded();
    const cycles: string[][] = [];
    const reported = new Set<string>();
    const keys = [...this.items.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const key of keys) {
      if (reported.has(key)) continue;
      for (const dep of this.items.get(key)?.dependsOn ?? []) {
        const loop = this.dependencyPath(dep, key);
        if (!loop) continue;
        const cycle = [key, ...loop];
        cycles.push(cycle);
        for (const k of cycle) reported.add(k);
        break;
      }
    }
    return cycles;
  }

  private assertTransitionAllowed(from: Status, to: Status): void {
    const allowed = TRANSITIONS[from];
    if (!allowed.includes(to)) {
      throw new VaultError(
        `Cannot move an item from ${from} to ${to}. From ${from} you can go to: ${allowed.join(", ")}.`,
      );
    }
  }

  // ---------------------------------------------------------------- persistence

  /**
   * `exclusive` is for a key that has just been allocated: the write then
   * refuses to replace a file that is already there, which is what turns a lost
   * race for a key into a retry rather than an overwritten item.
   */
  private async writeItem(item: Item, exclusive = false): Promise<void> {
    const text = itemText(item);
    const target = this.itemPath(item.key);
    await (exclusive ? createFileExclusive(target, text) : writeFileAtomic(target, text));
    this.touch(target);
  }

  /** `exclusive` refuses to replace a file already there, as for `writeItem`. */
  private async writeProject(project: Project, exclusive = false): Promise<void> {
    const text = projectText(project);
    const target = this.projectPath(project.key);
    await (exclusive ? createFileExclusive(target, text) : writeFileAtomic(target, text));
    this.touch(target);
  }

  /**
   * Allocates the next key for a project. Takes the max of the stored counter
   * and the highest key on disk so a deleted item never has its key reused —
   * important once keys have been referenced in Jira or in an email.
   */
  private async readCounters(): Promise<Counters> {
    try {
      return JSON.parse(await fs.readFile(this.countersPath, "utf8")) as Counters;
    } catch {
      return {};
    }
  }

  /**
   * The counters, or a `VaultError` starting with `refused` if the file is there
   * but does not hold them. For a caller that writes the whole file back, where
   * taking an unread one for empty would lose the other projects' marks. A file
   * another program holds for a moment is waited for. A mark too large to be
   * exact is accepted, since a create after a hand-made key can store one.
   */
  private async readCountersOrRefuse(refused: string): Promise<Counters> {
    const refuse = (why: string) =>
      new VaultError(
        `${refused}. .counters.json ${why}. It holds the highest item number each project has used, ` +
          "so correct it first.",
      );
    let raw: string;
    try {
      raw = await retryTransient(() => fs.readFile(this.countersPath, "utf8"));
    } catch (err) {
      if (hasErrorCode(err, "ENOENT")) return {};
      throw refuse(`could not be read (${err instanceof Error ? err.message : String(err)})`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw refuse(`is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw refuse("is not an object of project keys and numbers");
    }
    for (const [key, mark] of Object.entries(parsed)) {
      if (!Number.isInteger(mark) || (mark as number) < 0) {
        throw refuse(`has ${JSON.stringify(mark)} for ${key}, which is not a whole number`);
      }
    }
    return parsed as Counters;
  }

  private async writeCounters(counters: Counters): Promise<void> {
    await writeFileAtomic(this.countersPath, `${JSON.stringify(counters, null, 2)}\n`);
    this.touch(this.countersPath);
  }

  /**
   * `above` is a floor for a retry. A key lost to another process is known to
   * be taken even though neither this process's index nor `.counters.json`
   * necessarily says so yet, so the next attempt has to start past it.
   */
  private async allocateKey(projectKey: string, above = 0): Promise<string> {
    const counters = await this.readCounters();

    let highestOnDisk = 0;
    for (const key of this.items.keys()) {
      if (!key.startsWith(`${projectKey}-`)) continue;
      const n = Number.parseInt(key.slice(projectKey.length + 1), 10);
      if (Number.isFinite(n) && n > highestOnDisk) highestOnDisk = n;
    }

    const next = Math.max(counters[projectKey] ?? 0, highestOnDisk, above) + 1;
    await this.advanceCounter(projectKey, next);
    return `${projectKey}-${next}`;
  }

  /**
   * Record that `next` has been handed out, so a later delete cannot free it.
   *
   * Since `createItem` claims its key by creating the item file exclusively,
   * this counter is no longer what stops two processes sharing a key. What it
   * still does is keep a deleted item's key from being reissued. So it is
   * written with more care than an item and allowed to fail more quietly:
   *
   * - **Merged, not replaced.** It is re-read just before each write and only
   *   ever moves up. Two processes that read the same old value no longer write
   *   the counter backwards.
   * - **Retried longer than `writeFileAtomic` retries.** Concurrent renames onto
   *   one file fail with `EPERM` on Windows while another holds the target.
   *   Twelve creates at once exhausted the usual three attempts. The jitter is
   *   so that contenders stop retrying in lockstep.
   * - **Never fatal.** If every attempt fails, the item is still created. The
   *   cost is a narrow chance that this one key is reissued after its item is
   *   deleted, and only if no other create in the project advances the counter
   *   first. Failing the create would lose the user's input to save a
   *   bookkeeping file.
   */
  private async advanceCounter(projectKey: string, next: number): Promise<void> {
    for (let attempt = 1; attempt <= COUNTER_WRITE_ATTEMPTS; attempt++) {
      const counters = await this.readCounters();
      if ((counters[projectKey] ?? 0) >= next) return;
      counters[projectKey] = next;
      try {
        await this.writeCounters(counters);
        return;
      } catch (err) {
        if (!isTransientRenameError(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20 * attempt));
      }
    }
  }

  /**
   * Commit files the vault keeps but does not write itself, named by their
   * path from its root: `jira-map.yaml`, written by `writeJiraMap`. A change
   * made in Settings → Jira then lands in history like every other write, and
   * can be taken back the same way. Nothing else that is changed goes with it.
   * Best-effort, exactly as the vault's own commits are.
   */
  async commitChange(message: string, files: readonly string[]): Promise<void> {
    await this.recorded(async () => {
      this.touch(...files.map((file) => path.resolve(this.root, file)));
      await this.commit(message);
    });
  }

  /**
   * Best-effort git commit of what the running write has touched so far. Never
   * throws — version history is a bonus, not a dependency — but the reason for
   * a failure is kept so `gitStatus()` can report it. Silently doing nothing
   * is the failure that loses work.
   */
  private async commit(message: string): Promise<void> {
    const touched = this.touched.getStore();
    const files = [...(touched ?? [])];
    touched?.clear();
    if (!this.options.git) return;
    await this.autoCommit.commit(message, files);
    if (!this.autoCommit.lastError) this.newCommitLikely = true;
  }
}

// ------------------------------------------------------------------ helpers

/**
 * How many keys `createItem` (or key sets `moveItemsToProject`) will try
 * before giving up. Each lost race moves the floor past the key that was lost,
 * so hitting this means twenty keys in a row were taken between allocation and
 * write. That is not a race any more; it is something broken, and it should be
 * said rather than retried forever.
 */
const MAX_KEY_ATTEMPTS = 20;

/**
 * How many times load() reads the vault when a write in this process keeps
 * overlapping its read. The last read is kept rather than thrown away, and
 * what the writes touched is read again under the lock (rereadReplaced).
 */
const MAX_LOAD_ATTEMPTS = 3;

function parseItemFile(raw: string): ParsedFile<Item> {
  const { data, body } = parseFrontmatter(raw);
  const value = { ...ItemFrontmatterSchema.parse(data), description: body };
  return { value, unknown: unknownFrontmatterKeys("item", data) };
}

/** Why a file could not be read or parsed. The first line only: a YAML error goes on to quote the file. */
function readFailure(err: unknown): string {
  return badKeyFailure(err) ?? formatZodError(err).split(/\r?\n/)[0].replace(/:$/, "");
}

/**
 * The expected statuses in `opts`, checked. A name not in `allowed` is refused:
 * ignored, it would leave the caller believing that something was checked. An
 * option that is `undefined` counts as left out. TypeScript refuses both
 * mistakes, and an embedder's plain JavaScript does not.
 */
function readExpected<K extends string>(
  opts: { [name in K]?: Status },
  allowed: readonly K[],
): { [name in K]?: Status } {
  if (typeof opts !== "object" || opts === null) {
    throw new VaultError(`The options must be an object with ${allowed.join(", ")}. Nothing was changed.`);
  }
  const expected: { [name in K]?: Status } = {};
  for (const [name, value] of Object.entries(opts)) {
    if (!allowed.includes(name as K)) {
      throw new VaultError(`Unknown option ${name}. Known: ${allowed.join(", ")}. Nothing was changed.`);
    }
    if (value === undefined) continue;
    if (!STATUSES.includes(value as Status)) {
      throw new VaultError(
        `${name} is not a status: ${String(value)}. One of: ${STATUSES.join(", ")}. Nothing was changed.`,
      );
    }
    expected[name as K] = value as Status;
  }
  return expected;
}

function assertStatus(item: Item, expected: Status, consequence = ""): void {
  if (item.status === expected) return;
  throw new UnexpectedStatusError(
    `${item.key} is ${item.status}, not ${expected} as expected${consequence}. Nothing was changed.`,
    item.key,
    item.status,
  );
}

/** The advice after what is wrong. A file that could be read is not one another program holds open. */
function fixFirst(...files: UnreadFile[]): string {
  const busy = files.some((file) => !file.declares);
  return `Fix that first${busy ? ", or try again if another program has the file open" : ""}`;
}

/** Renaming is not in it: a second file for a key, or one whose text gives a project, counts under any name. */
const FIX_EACH = "Fix each one, or move it out of items/, first, unless it says to try again";

/** The refusal to write one item over a file that could not be read as it (TV-127). */
function notWritable(key: string, file: UnreadFile): VaultError {
  return new VaultError(`${key} was not changed, because its file ${file.problem}. ${fixFirst(file)}: ${file.line}`);
}

/** What is wrong with `files`, said once for all of them. */
function problemOf(files: readonly UnreadFile[]): string {
  return [...new Set(files.map((file) => file.problem))].sort().join(" or ");
}

/** Whether nothing is there. A file that cannot be looked at still counts as there. */
function isGone(filePath: string): boolean {
  try {
    return lstatSync(filePath, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Whether `bytes` read as an item with this key. */
function declaresKey(bytes: Buffer, key: string): boolean {
  try {
    return parseItemFile(bytes.toString("utf8")).value.key === key;
  } catch {
    return false;
  }
}

/**
 * The reason for a file whose `key` is missing or malformed, or undefined for
 * any other failure. Such a file is often no item at all, and then the schema
 * has an error for every field one needs, so the others are only counted.
 */
function badKeyFailure(err: unknown): string | undefined {
  const { issues } = err as { issues?: Array<{ path: PropertyKey[]; message: string }> };
  const issue = issues?.find(({ path: at }) => at[0] === "key");
  if (!issues || !issue) return undefined;
  const others = issues.length - 1;
  const missing = /received (?:undefined|null)$|^Required$/.test(issue.message);
  return `${missing ? "it has no key" : `key: ${issue.message}`}${others ? `, and ${others} more problem(s)` : ""}`;
}

/** The keys an item gives for its parent, its dependencies and its item links: what a re-key updates. */
function keysNamedBy({ parent, dependsOn, links }: Item): string[] {
  return [
    ...(parent === undefined ? [] : [parent]),
    ...dependsOn,
    ...links.filter((l) => l.type === "item").map((l) => l.target),
  ];
}

function itemText({ description, ...frontmatter }: Item): string {
  return serializeFrontmatter(frontmatter as Record<string, unknown>, description, FRONTMATTER_ORDER);
}

function projectText({ description, ...frontmatter }: Project): string {
  return serializeFrontmatter(frontmatter as Record<string, unknown>, description, PROJECT_FRONTMATTER_ORDER);
}

function parseProjectFile(raw: string): ParsedFile<Project> {
  const { data, body } = parseFrontmatter(raw);
  const value = { ...ProjectSchema.parse(data), description: body };
  return { value, unknown: unknownFrontmatterKeys("project", data) };
}

/** A README that does not open with frontmatter, closed or not, which is about the folder and no lost item (TV-125). */
function isReadme(
  name: string,
  text: string | undefined,
  { data, whole, says }: Pick<UnreadItem, "data" | "whole" | "says">,
): boolean {
  if (fileKey(name) !== "README" || !text?.trim() || /^\s*---/.test(text)) return false;
  return !data && !whole && !says.key.length && !says.project.length && !says.parent.length;
}

/** The key an item file's name gives, in upper case, since `acme-2.md` is ACME-2's file on Windows. */
function fileKey(name: string): string {
  return name.slice(0, -3).toUpperCase();
}

function isKeyOf(projectKey: string, key: string): boolean {
  return key.startsWith(`${projectKey}-`);
}

function belongsTo(projectKey: string, { name, says }: UnreadItem): boolean {
  return (
    [fileKey(name), ...says.key].some((key) => isKeyOf(projectKey, key)) ||
    says.project.includes(projectKey)
  );
}

/**
 * Nothing places the file in a project the vault has: not a filename that is a
 * whole key, nor a well-formed `key` or `project` in it.
 */
function isUnplaced({ name, says }: UnreadItem, projects: ReadonlyMap<string, Project>): boolean {
  const keys = [fileKey(name), ...says.key].filter((key) => ITEM_KEY_RE.test(key));
  return ![...keys.map((key) => key.split("-")[0]), ...says.project].some((p) => projects.has(p));
}

/**
 * Whether an unreadable file could be a child of one of the items of `subtree`,
 * whose first item is the one the operation was asked for.
 *
 * A file that fails only the schema shows its parent, so it could be only if
 * that is one of the items. For one that shows no frontmatter the parent is
 * unknown. It could be when its name or what can be read of it puts it in a
 * project the items come from. A child may be in another project, but counting
 * every broken file in the vault would stop operations that have nothing to do
 * with it, so the caller names those instead.
 */
function couldBeChild(subtree: readonly Item[], unread: UnreadItem): boolean {
  if (subtree.some((i) => unread.says.parent.includes(i.key))) return true;
  // Nothing goes under a subtask.
  if (subtree[0].type === "subtask") return false;
  return (!unread.data || unread.parentUnclear) && subtree.some((i) => belongsTo(i.project, unread));
}

/** Frontmatter that does not say whether the item has a parent, or which. */
function leavesParentUnclear(data: Record<string, unknown>): boolean {
  if (data.parent === undefined || data.parent === null) return data.type === "subtask";
  // A list of one key would pass as that key, if it were made a string.
  return typeof data.parent !== "string" || !ITEM_KEY_RE.test(data.parent);
}

/**
 * The same for frontmatter whose YAML will not parse, by its lines. Indented
 * ones count, since a wrong indent is one way to break it, and so does a value
 * on the lines below, or a `parent` at the margin that has lost its colon.
 */
function linesLeaveParentUnclear(frontmatter: string): boolean {
  const values = [...frontmatter.matchAll(/^(?:[ \t]*["']?parent["']?[ \t]*:|parent[ \t]+(?=[^\s:]))(.*(?:\r?\n(?:[ \t]+(?![\w-]+[ \t]*:)|-[ \t]+)\S.*)*)/gim)]
    .map((match) => match[1].replace(/(^|\s)#.*/g, "").trim())
    .filter((value) => value && !/^(?:null|~)$/i.test(value));
  if (!values.length) return /^[ \t]*type[ \t]*:[ \t]*["']?subtask\b/im.test(frontmatter);
  return values.some((value) => !/^["']?[A-Z][A-Z0-9]{1,9}-\d+\b/i.test(value));
}

/** Whether an unreadable file could refer to one of `keys`: it says so, or cannot show that it does not. */
function mayName(unread: UnreadItem, keys: readonly string[], projects: ReadonlyMap<string, Project>): boolean {
  const { text, whole, parentUnclear } = unread;
  if (text === undefined || !whole || parentUnclear || isUnplaced(unread, projects)) return true;
  const named = new Set(text.toUpperCase().match(/(?<![A-Z0-9])[A-Z][A-Z0-9]{1,9}-\d+/g));
  return keys.some((key) => named.has(key));
}

function noneIfMissing(err: unknown): string[] {
  if (hasErrorCode(err, "ENOENT")) return [];
  throw new VaultError(`Nothing was changed: the items folder could not be listed (${formatZodError(err)}).`);
}

/**
 * What an unreadable item file's text gives for the fields that place it. Where
 * the YAML will not parse, the lines that look like those fields are used: they
 * can show that a file belongs somewhere, never that it does not.
 */
function whatItSays(text: string | undefined): Pick<UnreadItem, "data" | "whole" | "parentUnclear" | "says"> {
  const says: UnreadItem["says"] = { key: [], project: [], parent: [] };
  const fields = ["key", "project", "parent"] as const;
  if (text === undefined) return { whole: false, parentUnclear: true, says };
  let whole = false;
  try {
    const { data } = parseFrontmatter(text);
    // No fields at all is a file whose frontmatter is gone, not an item without a parent.
    if (Object.keys(data).length) {
      for (const field of fields) {
        const value = data[field];
        if (typeof value === "string") says[field].push(value.trim().toUpperCase());
      }
      return { data, whole: true, parentUnclear: leavesParentUnclear(data), says };
    }
  } catch {
    // Not YAML, so go by its lines.
    whole = /^\uFEFF?---\r?\n[\s\S]*?\n---/.test(text);
  }
  // Blank lines or a conflict marker above the first fence are one way to break it.
  const [frontmatter] = text.replace(/^\uFEFF?(?:(?:[ \t]*|<{7}.*)\r?\n)+(?=---)/, "").split(/\n---/);
  for (const field of fields) {
    const value = field === "project" ? "[A-Z][A-Z0-9]{1,9}(?=[\"']?\\s*(?:#.*)?$)" : "[A-Z][A-Z0-9]{1,9}-\\d+\\b";
    const line = new RegExp(`^${field}[ \\t]*:[ \\t]*["']?(${value})`, "gim");
    for (const match of frontmatter.matchAll(line)) says[field].push(match[1].toUpperCase());
  }
  return { whole, parentUnclear: linesLeaveParentUnclear(frontmatter), says };
}

/** At most MAX_FILES_NAMED of `lines`, then how many more there are. */
function nameFiles(lines: readonly string[]): string[] {
  const more = lines.length - MAX_FILES_NAMED;
  return [...lines.slice(0, MAX_FILES_NAMED), ...(more > 0 ? [`and ${more} more`] : [])];
}

/**
 * The keys where `now` holds a different object than `before` did: entries a
 * write in this process replaced, added or removed since `before` was copied.
 * Used by load()'s last attempt. A load that reuses an unchanged file's object
 * does not hide a write from this: a write always puts in an object read under
 * the lock or built from one, never a kept one.
 */
function replacedKeys<V>(before: Map<string, V>, now: Map<string, V>): string[] {
  const keys: string[] = [];
  for (const key of new Set([...before.keys(), ...now.keys()])) {
    if (now.get(key) !== before.get(key)) keys.push(key);
  }
  return keys;
}

/**
 * The refusal when `removeLink` or `relabelLink` finds no link matching what
 * the caller named. Shared so the two say it the same way.
 */
function noSuchLink(
  key: string,
  target: string,
  type: Item["links"][number]["type"] | undefined,
  label: string | undefined,
): VaultError {
  const what = [
    type ? `${type} link` : "link",
    `to ${target}`,
    label === undefined ? "" : label === "" ? "without a label" : `labelled "${label}"`,
  ];
  return new VaultError(`${key} has no ${what.filter(Boolean).join(" ")}`);
}

/**
 * The refusal when the caller's arguments name more than one link. With a
 * `type`, every match shares it and only the labels differ, so this lists the
 * labels. Without one, the matches can differ in type too, so it lists each
 * match's type and label and asks for both.
 */
function ambiguousLinks(
  key: string,
  target: string,
  type: Item["links"][number]["type"] | undefined,
  matched: readonly Item["links"][number][],
  verb: "remove" | "relabel",
): VaultError {
  const labelOf = (l: Item["links"][number]) => (l.label ? `"${l.label}"` : `"" (no label)`);
  if (type !== undefined) {
    return new VaultError(
      `${key} has ${matched.length} ${type} links to ${target}, labelled ${matched.map(labelOf).join(", ")}. ` +
        `Name the label of the one to ${verb}.`,
    );
  }
  return new VaultError(
    `${key} has ${matched.length} links to ${target}: ${matched.map((l) => `${l.type} ${labelOf(l)}`).join(", ")}. ` +
      `Name the type and label of the one to ${verb}.`,
  );
}

/** The number in `ACME-12`. */
function keyNumber(key: string): number {
  return Number.parseInt(key.slice(key.lastIndexOf("-") + 1), 10);
}

/** The names in a trash folder, or none when it cannot be listed, as before the first delete. */
async function namesOrNone(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

/** `.trash/items/ACME-12-2026-10-01T14-02-11-123Z.md` → key, stamp. Any stamp will do. */
const ITEM_TRASH_RE = /^([A-Z][A-Z0-9]{1,9}-\d+)-(.+)\.md$/;

/** `.trash/scratch/<id>-2026-10-01T14-02-11-123Z.md` → id, stamp. */
const SCRATCH_TRASH_RE = new RegExp(
  `^(${SCRATCH_ID_RE.source.slice(1, -1)})-(\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z)\\.md$`,
);

/** An id may arrive over IPC or MCP, so it never gets to name a path. */
function assertScratchId(id: string): void {
  if (!SCRATCH_ID_RE.test(id)) throw new VaultError(`Not a scratch note id: ${id}`);
}

/**
 * `expectedId` is the filename's id. A file whose frontmatter names a different
 * one is refused rather than trusted, because removing it by the id in the list
 * would then name a file that does not exist.
 */
function parseScratch(raw: string, expectedId: string): ScratchNote {
  const { data, body } = parseFrontmatter(raw);
  const front = ScratchFrontmatterSchema.parse(data);
  if (front.id !== expectedId) {
    throw new VaultError(`its id (${front.id}) does not match its filename`);
  }
  return { id: front.id, created: front.created, text: body };
}

/**
 * Not `serializeFrontmatter(…, text)`: that trims the body, which would strip
 * the indentation from a pasted snippet's first line. The reader only drops
 * leading newlines, so writing the text after the blank line keeps it intact.
 */
function serializeScratch(note: ScratchNote): string {
  const head = serializeFrontmatter(
    { id: note.id, created: note.created },
    "",
    SCRATCH_FRONTMATTER_ORDER,
  ).trimEnd();
  return `${head}\n\n${note.text}\n`;
}

function normalizeScratchText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/** Normalized text, or the refusal an add and an edit share. */
function checkScratchText(rawText: string): string {
  const text = normalizeScratchText(rawText);
  if (!text) throw new VaultError("A scratch note needs some text");
  if (text.length > SCRATCH_MAX_CHARS) {
    throw new VaultError(
      `That note is ${text.length.toLocaleString("en")} characters; the limit is ${SCRATCH_MAX_CHARS.toLocaleString("en")}. ` +
        "Attach a file to an item for anything that size.",
    );
  }
  return text;
}

function firstLine(text: string): string | undefined {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("```")) || undefined
  );
}

/**
 * Whether a project can go on counting from `mark`. From
 * `Number.MAX_SAFE_INTEGER` up, adding 1 can give the same number again, so
 * no new key would follow. A key may have any number of digits, so a hand-made
 * one gets there, and a create after it stores such a number as the mark. That
 * replaces the old mark, so a rename that finds one no longer knows the numbers
 * of smaller items deleted before.
 */
function isUsableMark(mark: number): boolean {
  return mark < Number.MAX_SAFE_INTEGER;
}

/** See `advanceCounter`: enough to outlast a burst of concurrent creates. */
const COUNTER_WRITE_ATTEMPTS = 8;

const PRIORITY_RANK: Record<string, number> = {
  highest: 0,
  high: 1,
  medium: 2,
  low: 3,
  lowest: 4,
};

/** Overdue and high priority first, then by due date, then by key. */
/**
 * How a long window subdivides for display: fine-grained near, coarse far.
 *
 * The rejected alternative was one band per calendar week, which sounds
 * uniform and is not: a thirty-day window opening on a Wednesday touches six
 * calendar weeks with a partial one at each end, so it spends six headings to
 * tell the reader what the date already beside each row said. These shapes are
 * fixed at two or three bands whatever day it is, and the first is always the
 * current week, because that is the horizon someone can actually act on.
 *
 * `twoWeeks` gets the two-band case rather than a rule of its own, so "This
 * week" and "Next week" mean the same thing in every scope carrying them.
 */
function bandsForWindow(
  scope: AgendaScope,
  reference: string,
  from: string,
  to: string,
): AgendaBand[] | undefined {
  const thisWeekEnd = addDays(startOfWeek(reference), 6);
  const nextWeekEnd = addDays(thisWeekEnd, 7);

  // Label and unclipped end. Ascending, and the last one is the window itself.
  const shape: Partial<Record<AgendaScope, [string, string][]>> = {
    twoWeeks: [
      ["This week", thisWeekEnd],
      ["Next week", to],
    ],
    month: [
      ["This week", thisWeekEnd],
      ["Rest of the month", to],
    ],
    next30Days: [
      ["This week", thisWeekEnd],
      ["Next week", nextWeekEnd],
      ["Later", to],
    ],
  };
  const shapeForScope = shape[scope];
  if (!shapeForScope) return undefined;

  // Start at the current week, not at the window's own `from`. They differ only
  // for `month`, where `from` is the 1st: labelling the 1st-to-9th "This week"
  // on the 3rd would be a nine-day week. Nothing is lost by skipping those
  // days, because an item due before the reference date is overdue and was
  // partitioned out of this section already.
  const weekStart = startOfWeek(reference);
  let cursor = from > weekStart ? from : weekStart;

  const bands: AgendaBand[] = [];
  for (const [label, rawEnd] of shapeForScope) {
    const end = rawEnd > to ? to : rawEnd;
    // Skipped rather than emitted empty: in the last week of a month, "This
    // week" has already swallowed the remaining window and there is no rest of
    // the month left to head.
    if (cursor > end) continue;
    bands.push({ label, from: cursor, to: end });
    cursor = addDays(end, 1);
  }

  // One band is not a subdivision, it is the section it sits in with a second
  // heading on it.
  return bands.length > 1 ? bands : undefined;
}

function sortByWorkOrder(a: Item, b: Item): number {
  const aDone = DONE_STATUSES.includes(a.status) ? 1 : 0;
  const bDone = DONE_STATUSES.includes(b.status) ? 1 : 0;
  if (aDone !== bDone) return aDone - bDone;

  if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
    return a.dueDate < b.dueDate ? -1 : 1;
  }
  if (a.dueDate && !b.dueDate) return -1;
  if (!a.dueDate && b.dueDate) return 1;

  const pri = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (pri !== 0) return pri;

  return a.key.localeCompare(b.key, undefined, { numeric: true });
}

/**
 * Manual project order, falling back to alphabetical.
 *
 * Ranked projects lead, in the order they were dragged; unranked ones follow by
 * key, so a newly created project appears at the end of the list rather than
 * jumping into the middle of a hand-arranged sidebar.
 */
export function compareProjectsByRank(a: Project, b: Project): number {
  if (a.rank !== undefined && b.rank !== undefined) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.key.localeCompare(b.key);
  }
  if (a.rank !== undefined) return -1;
  if (b.rank !== undefined) return 1;
  return a.key.localeCompare(b.key);
}

function stripDescription(obj: Record<string, unknown>): Record<string, unknown> {
  const { description, ...rest } = obj;
  return rest;
}

/**
 * The `startDate` an item being picked up should carry, given what it has.
 *
 * Nobody types the date they started something on the day they start it, so the
 * field stays empty on exactly the items that are being worked. Moving into
 * `in_progress` fills it in; an explicit date always wins, so this only ever
 * writes into an empty field.
 *
 * Returns the existing value unchanged when today would fall after `dueDate`,
 * and that is the whole reason this returns a value rather than assigning one.
 * `ItemFrontmatterSchema` rejects `startDate > dueDate`, so stamping an overdue
 * item would fail the write and blame two dates the user never typed together —
 * and dragging an overdue card into In Progress works today. A convenience must
 * never be why an action fails, so it yields instead. The honest cost is that
 * the items likeliest to be started late are the ones it does nothing for.
 */
function startDateOnPickup(
  startDate: string | undefined,
  dueDate: string | undefined,
  today: string = todayIso(),
): string | undefined {
  if (startDate) return startDate;
  if (dueDate && today > dueDate) return undefined;
  return today;
}

/** Only the fields that actually get pushed to Jira, for drift detection. */
export function pushableFields(item: Item): Record<string, unknown> {
  return {
    type: item.type,
    summary: item.summary,
    description: item.description,
    priority: item.priority,
    parent: item.parent ?? null,
    // Pushed as a label or as a custom field, depending on jira-map.yaml, but
    // pushed either way — so it belongs here. Left out, editing a category
    // changed what Jira should hold while leaving this hash identical, and the
    // item read as "pushed and unchanged" forever after. Same bug the links
    // note below describes, found the same way.
    category: item.category ?? null,
    labels: [...item.labels].sort(),
    components: [...item.components].sort(),
    assignee: item.assignee ?? null,
    startDate: item.startDate ?? null,
    dueDate: item.dueDate ?? null,
    estimate: item.estimate ?? null,
    // Links reach Jira inside the description, via buildDescription's footer, so
    // a link added to a pushed item leaves Jira stale exactly as an edited
    // summary does. Left out of this list, that went unreported: the plan read
    // the item as "pushed and unchanged" and skipped it.
    //
    // Flattened to strings deliberately. contentHash passes Object.keys(...) to
    // JSON.stringify as a replacer allowlist, which filters object properties at
    // every depth — so raw link objects would hash as [{"type":"url"}] with
    // `target` and `label` silently dropped, and only a change of link *type*
    // would ever register.
    //
    // Not sorted, unlike labels and components: the footer renders links in
    // array order, so their order is part of what gets pushed.
    links: item.links.map((l) => [l.type, l.target, l.label ?? ""].join(" ")),
  };
}

/**
 * Flip a pushed item to `drifted` when its pushable content no longer matches
 * the baseline `markPushed` stamped.
 *
 * Called from `persist`, which every item write funnels through, rather than
 * from `updateItem`. The write paths do not all go through `updateItem` —
 * `addLink` and `removeLink` build the next item themselves — so a check there
 * looked complete while missing the two writers that change the description
 * footer, which is the one part of a link Jira ever sees.
 *
 * The writers that reach `writeAndIndex` directly are deliberately excluded:
 * `moveItem` gives other items only a `rank`, and `rekeyItems` is renaming a
 * project, where the local key changing is not a claim about Jira's copy.
 *
 * One-way, still: nothing here moves `drifted` back to `pushed`, because only a
 * real push can say Jira has caught up. `buildPushPlan` compares hashes rather
 * than trusting this label, so an item edited and then reverted is skipped
 * correctly despite still reading `drifted`.
 */
function markDriftIfChanged(next: Item): Item {
  if (next.sync.state !== "pushed" || !next.sync.contentHash) return next;
  if (contentHash(pushableFields(next)) === next.sync.contentHash) return next;
  return { ...next, sync: { ...next.sync, state: "drifted" } };
}

/**
 * Resolves a bulk edit's labels patch into the plain array mergeUpdate
 * expects, so UpdateItemInput never learns about add/remove/replace
 * semantics. Add and replace fold duplicates; removing a label an item
 * never had is a no-op rather than an error.
 */
function resolveLabels(
  existing: readonly string[],
  patch: { mode: "add" | "remove" | "replace"; values: string[] },
): string[] {
  switch (patch.mode) {
    case "add":
      return [...new Set([...existing, ...patch.values])];
    case "remove":
      return existing.filter((label) => !patch.values.includes(label));
    case "replace":
      return [...new Set(patch.values)];
  }
}
