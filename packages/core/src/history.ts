/**
 * Turning `git log -p` back into vault terms.
 *
 * The vault auto-commits every write, so the git log is already a complete audit
 * trail — but its subjects are uninformative (`Update OPS-5`, `Update 2 items`)
 * and its patches are YAML. All the meaning is in the diff. This module's job is
 * to turn `-dueDate: 2026-08-06` / `+dueDate: 2026-08-19` back into
 * `dueDate 2026-08-06 → 2026-08-19`.
 *
 * That is only tractable because `FRONTMATTER_ORDER` (constants.ts) fixes field
 * order on every write, so a diff shows what changed and nothing else. This
 * module is the payoff for a decision made for other reasons.
 *
 * Pure by design — no fs, no child_process. `Vault.history()` spawns git and
 * hands the stdout here, which keeps vault.ts the only file in the repo that
 * runs git and keeps this file testable against hand-written fixtures.
 */

import {
  FRONTMATTER_ORDER,
  PROJECT_FRONTMATTER_ORDER,
  SCRATCH_DIR,
  SCRATCH_FRONTMATTER_ORDER,
} from "./constants.js";
import { FrontmatterReader } from "./frontmatter-reader.js";
import { parseFrontmatter, type ParsedFile } from "./markdown.js";
import { finish, type Steps } from "./slices.js";
import { diffLines, type TextDiff } from "./text-diff.js";

export interface FieldChange {
  /** Dotted path into the frontmatter: "dueDate", "sync.state", "labels". */
  field: string;
  /** Rendered value. Absent means the field was not present on that side. */
  before?: string;
  after?: string;
  /**
   * Which entries came and went. Present for array fields with a change, also
   * where a side is absent: the first entry of a list, or the last one gone.
   */
  items?: EntryChange[];
}

export interface EntryChange {
  op: "added" | "removed" | "changed";
  before?: string;
  after?: string;
}

export type FileChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "trashed"
  | "restored"
  | "renamed";

export interface FileChange {
  kind: FileChangeKind;
  /** POSIX, vault-relative. */
  path: string;
  /** The other end of a rename/trash/restore. */
  fromPath?: string;
  subject: "item" | "project" | "scratch" | "other";
  /** OPS-5, OPS for a project, the note's id for a scratch note. */
  key?: string;
  /** summary / name / a note's first line, newer side preferred. */
  title?: string;
  fields: FieldChange[];
  bodyChanged: boolean;
  /** The line-level diff, present whenever `bodyChanged` came from two parsed sides. */
  body?: TextDiff;
  /** Why `fields` is empty despite a change. */
  unparsed?: "binary" | "partial" | "unparsable";
}

export interface HistoryEntry {
  /** Full hash, %H. */
  hash: string;
  shortHash: string;
  author: string;
  /** %cI — the same shape as `gitStatus().lastCommit.at`. */
  at: string;
  subject: string;
  files: FileChange[];
}

export interface HistoryPage {
  entries: HistoryEntry[];
  /** git had more past `limit`. Drives "Load more". */
  hasMore: boolean;
  /**
   * Why there is no history to read, on an empty page only: git is not
   * installed, the vault is not in a repository, or nothing is committed yet.
   * An empty page without it means git answered and nothing matched. A read
   * that failed is neither: `Vault.history()` rejects.
   */
  noHistory?: "no-git" | "not-a-repo" | "no-commits";
}

/**
 * The `--format` string `Vault.history()` must pass for `parseGitLog` to read
 * the result. Here rather than there so the producer and the consumer of this
 * encoding cannot drift apart.
 */
export const HISTORY_LOG_FORMAT = "%x00%H%x00%an%x00%cI%x00%s";

/** The `--format` that goes with `--raw`, for `parseRawLog` to read. */
export const HISTORY_RAW_FORMAT = "%x00%H";

/** One file in one commit, as `git log --raw -z --no-abbrev --no-renames` lists it. */
export interface RawChange {
  /** A, M, D or T. Never a rename or a copy: `--no-renames` is always passed. */
  status: string;
  /** The file's blob on each side. All zeros where it does not exist. */
  before: string;
  after: string;
  /** From the top of the repository, which a vault can be a folder in. */
  path: string;
}

/**
 * Fields never shown. `updated` changes on every single write and is already
 * implied by the commit timestamp; `sync.contentHash` is a 16-hex-character
 * digest nobody can read.
 *
 * `id` is deliberately *not* hidden. schema.ts calls it "stable identity,
 * survives renames and key changes" — so an `id` that changed means something
 * went wrong, which is exactly what an audit log must not swallow.
 */
const HIDDEN_FIELDS = new Set(["updated", "sync.contentHash"]);

/** `.trash/items/OPS-6-2026-07-25T20-30-44-819Z.md` → `OPS-6`. */
const TRASH_STAMP_RE = /-\d{4}-\d{2}-\d{2}T[\d-]+Z\.md$/;

const FULL_HASH_RE = /^[0-9a-f]{40}$/;

// ------------------------------------------------------------------- paths

export function keyFromPath(p: string): { subject: FileChange["subject"]; key?: string } {
  if (p.startsWith(".trash/items/") && p.endsWith(".md")) {
    const base = p.slice(".trash/items/".length);
    return { subject: "item", key: base.replace(TRASH_STAMP_RE, "") || undefined };
  }
  if (p.startsWith("items/") && p.endsWith(".md")) {
    return { subject: "item", key: p.slice("items/".length, -".md".length) || undefined };
  }
  if (p.startsWith("projects/") && p.endsWith(".md")) {
    return { subject: "project", key: p.slice("projects/".length, -".md".length) || undefined };
  }
  const trashedScratch = `.trash/${SCRATCH_DIR}/`;
  if (p.startsWith(trashedScratch) && p.endsWith(".md")) {
    const base = p.slice(trashedScratch.length);
    return { subject: "scratch", key: base.replace(TRASH_STAMP_RE, "") || undefined };
  }
  if (p.startsWith(`${SCRATCH_DIR}/`) && p.endsWith(".md")) {
    return { subject: "scratch", key: p.slice(SCRATCH_DIR.length + 1, -".md".length) || undefined };
  }
  return { subject: "other" };
}

function isTrashPath(p: string): boolean {
  return p.startsWith(".trash/");
}

// ------------------------------------------------- finding an item's commits

/**
 * Read `git log --raw -z --format=HISTORY_RAW_FORMAT`, or the one commit of a
 * `git diff-tree --raw -z`, into what each commit did to each file.
 *
 * `-z` because git otherwise quotes a path that holds a quote, a tab, a
 * newline or a backslash, and the path is handed back to git as it is.
 */
export function parseRawLog(stdout: string): Array<RawChange & { hash: string }> {
  const out: Array<RawChange & { hash: string }> = [];
  const parts = stdout.split("\0");
  let hash = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.replace(/^\n/, "");
    const change = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(part);
    if (change) {
      const [, before, after, status] = change;
      // The path is the next part whatever it looks like, so skip past it.
      i += 1;
      out.push({ hash, status: status!, before: before!, after: after!, path: parts[i] ?? "" });
    } else if (FULL_HASH_RE.test(part)) {
      hash = part;
    }
  }
  return out;
}

/**
 * Split a path from the top of the repository into the vault folder it is in
 * and the item file inside that. Undefined for anything that is not an item
 * file, such as an attachment in `.trash/items/<key>-<stamp>-attachments/`.
 */
export function splitItemPath(path: string): { folder: string; file: string } | undefined {
  const m = /^((?:[^]*?\/)??)((?:\.trash\/)?items\/[^/]+\.md)$/.exec(path);
  return m ? { folder: m[1]!, file: m[2]! } : undefined;
}

/**
 * Read `git cat-file --batch` output into blob → contents. A blob git could
 * not find is left out, so the caller can tell "missing" from "empty".
 */
export function parseBlobBatch(bytes: Uint8Array): Map<string, Uint8Array> {
  const decoder = new TextDecoder();
  const out = new Map<string, Uint8Array>();
  let at = 0;
  while (at < bytes.length) {
    const eol = bytes.indexOf(10, at);
    if (eol === -1) break;
    const [hash, , size] = decoder.decode(bytes.subarray(at, eol)).split(" ");
    if (size === undefined) {
      at = eol + 1; // "<hash> missing"
      continue;
    }
    const end = eol + 1 + Number(size);
    out.set(hash!, bytes.subarray(eol + 1, end));
    at = end + 1;
  }
  return out;
}

/** The `id` in an item file, or undefined when it has none that can be read. */
export function itemIdOf(text: string): string | undefined {
  try {
    return idIn(parseFrontmatter(text));
  } catch {
    return undefined;
  }
}

function idIn({ data: { id } }: ParsedFile): string | undefined {
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

/** `itemIdOf` for several files, most of them versions of one item. */
export function* itemIdsOf(
  files: Uint8Array[],
  reader = new FrontmatterReader(),
): Steps<Array<string | undefined>> {
  const decoder = new TextDecoder();
  const ids: Array<string | undefined> = [];
  for (const file of files) {
    try {
      ids.push(idIn(yield* reader.read(decoder.decode(file))));
    } catch {
      ids.push(undefined);
    }
    yield;
  }
  return ids;
}

/**
 * Put the files most likely to be the other end of a move first: the same key
 * (trash and restore), then the same number (a project rename keeps it). Only
 * an order for reading them in. What decides is the `id` inside.
 */
export function likeliestFirst<T extends { path: string }>(path: string, changes: T[]): T[] {
  const keyOf = (p: string): string => keyFromPath(splitItemPath(p)?.file ?? p).key ?? "";
  const key = keyOf(path);
  const number = key.slice(key.lastIndexOf("-"));
  const rank = (change: T): number => {
    const other = keyOf(change.path);
    if (other === key) return 0;
    return other.slice(other.lastIndexOf("-")) === number ? 1 : 2;
  };
  return [...changes].sort((a, b) => rank(a) - rank(b));
}

// ------------------------------------------------------------ field values

function isScalar(v: unknown): boolean {
  return v === null || (typeof v !== "object" && typeof v !== "function");
}

/**
 * A field's value as one line. `undefined` means "not present on this side",
 * which the UI draws as an em dash.
 */
function renderValue(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) {
    if (v.length === 0) return undefined;
    // This used to be the whole answer for object arrays too — three nested
    // keys per entry is unreadable, so a count stood in for "a comment was
    // added". That made every entry a dead end: "comments 2 → 3" says an edit
    // happened but never what it was. `diffArray` below now carries the real
    // per-entry detail as `FieldChange.items`; this compact string stays as the
    // one-line summary next to it, which is why scalar arrays still join inline
    // and object arrays still fall back to a bare count here.
    if (v.every(isScalar)) return v.map((x) => String(x)).join(", ");
    return String(v.length);
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Deep equality with key order ignored — YAML gives us plain data only. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameValue(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) =>
      sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

/** `attachments/OPS-4/spec.pdf` → `spec.pdf`. */
function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

/**
 * What makes two entries "the same thing" across a before/after pair, so an
 * edit reads as a change rather than a remove-plus-add. Per-field because a
 * link's identity is its target, an attachment's is its path, and a comment's
 * is when and who — see the table in plans/plan-history-detail.md for why each
 * choice is what it is.
 */
function entryIdentity(field: string, entry: unknown): string {
  if (isScalar(entry)) return String(entry);
  const o = entry as Record<string, unknown>;
  if (field === "links") return `${String(o.type)}\0${String(o.target)}`;
  if (field === "attachments") return String(o.path);
  if (field === "comments") return `${String(o.at)}\0${String(o.author)}`;
  return JSON.stringify(entry);
}

/** One untruncated line per entry. Truncation is the renderer's decision. */
function renderEntry(field: string, entry: unknown): string {
  if (isScalar(entry)) return String(entry);
  const o = entry as Record<string, unknown>;
  if (field === "links") {
    const label = typeof o.label === "string" && o.label ? o.label : String(o.target);
    const prefix = o.type && o.type !== "url" ? `${String(o.type)}: ` : "";
    return `${prefix}${label} — ${String(o.target)}`;
  }
  if (field === "attachments") {
    return typeof o.title === "string" && o.title ? o.title : basename(String(o.path));
  }
  if (field === "comments") return String(o.body);
  return JSON.stringify(entry);
}

/**
 * Which entries came and went between two arrays, matched by identity rather
 * than position. Reordering therefore produces no output, which is the whole
 * reason identity matching is worth the code: sparse-integer ranks and ordinary
 * rewrites move entries around without changing anything a person wrote.
 */
export function diffArray(
  field: string,
  before: unknown[],
  after: unknown[],
): EntryChange[] | undefined {
  const keyOf = (entry: unknown, counts: Map<string, number>): string => {
    const id = entryIdentity(field, entry);
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    return `${id}\0${n}`;
  };

  const beforeCounts = new Map<string, number>();
  const beforeMap = new Map<string, unknown>();
  for (const entry of before) beforeMap.set(keyOf(entry, beforeCounts), entry);

  const afterCounts = new Map<string, number>();
  const afterMap = new Map<string, unknown>();
  for (const entry of after) afterMap.set(keyOf(entry, afterCounts), entry);

  const out: EntryChange[] = [];
  for (const [key, b] of beforeMap) {
    if (!afterMap.has(key)) {
      out.push({ op: "removed", before: renderEntry(field, b) });
      continue;
    }
    const a = afterMap.get(key);
    if (!sameValue(b, a)) out.push({ op: "changed", before: renderEntry(field, b), after: renderEntry(field, a) });
  }
  for (const [key, a] of afterMap) {
    if (!beforeMap.has(key)) out.push({ op: "added", after: renderEntry(field, a) });
  }

  return out.length > 0 ? out : undefined;
}

/** Schema order first, then anything else the files happen to carry. */
function fieldsInOrder(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  order: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of order) {
    if (key in before || key in after) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const key of [...Object.keys(before), ...Object.keys(after)]) {
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * Compare two parsed frontmatter blocks, walking in schema order so changes
 * come out in a stable, sensible sequence for free.
 */
export function diffFrontmatter(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  order: readonly string[],
): FieldChange[] {
  const out: FieldChange[] = [];

  for (const field of fieldsInOrder(before, after, order)) {
    const b = before[field];
    const a = after[field];
    if (sameValue(b, a)) continue;

    // One level of nesting, dotted — `sync.state`, not a JSON blob.
    const bNested = b && typeof b === "object" && !Array.isArray(b);
    const aNested = a && typeof a === "object" && !Array.isArray(a);
    if (bNested || aNested) {
      const bo = (bNested ? b : {}) as Record<string, unknown>;
      const ao = (aNested ? a : {}) as Record<string, unknown>;
      for (const sub of fieldsInOrder(bo, ao, [])) {
        const dotted = `${field}.${sub}`;
        if (HIDDEN_FIELDS.has(dotted)) continue;
        if (sameValue(bo[sub], ao[sub])) continue;
        out.push({ field: dotted, before: renderValue(bo[sub]), after: renderValue(ao[sub]) });
      }
      continue;
    }

    if (HIDDEN_FIELDS.has(field)) continue;
    // A list without entries is left out of the file, so a missing one is empty.
    const [from, to] = [b ?? [], a ?? []];
    const items =
      (Array.isArray(b) || Array.isArray(a)) && Array.isArray(from) && Array.isArray(to)
        ? diffArray(field, from, to)
        : undefined;
    out.push({ field, before: renderValue(b), after: renderValue(a), ...(items ? { items } : {}) });
  }

  return out;
}

// -------------------------------------------------------------- log parsing

/**
 * Split the stdout of `git log --format=HISTORY_LOG_FORMAT --patch` into
 * commits with their changes rendered in vault terms.
 *
 * The NUL delimiter is safe because git escapes control characters in paths
 * (`core.quotepath`) and emits binary patches as text; the real vault log,
 * including a committed 2.6 MB PDF, contains no NUL bytes. The hash check below
 * is belt and braces: a stray NUL inside a patch re-joins to the diff it came
 * from rather than desynchronising every commit after it.
 *
 * Paths have to start at the vault's folder to be read as the vault's files.
 * Either git was asked for that (`--relative`), or `toVaultPath` makes them so.
 */
export function parseGitLog(
  stdout: string,
  toVaultPath?: (path: string, hash: string) => string,
): HistoryEntry[] {
  return finish(readGitLog(stdout, toVaultPath));
}

/**
 * `parseGitLog` in steps, for `inSlices`. No step is longer than comparing one
 * file's two sides, or parsing one piece of its frontmatter.
 */
export function* readGitLog(
  stdout: string,
  toVaultPath: (path: string, hash: string) => string = (path) => path,
): Steps<HistoryEntry[]> {
  const parts = stdout.split("\0");
  const entries: HistoryEntry[] = [];
  const raw: string[] = [];

  let i = 1; // parts[0] is whatever preceded the first record — always "".
  while (i < parts.length) {
    if (!FULL_HASH_RE.test(parts[i] ?? "") || i + 3 >= parts.length) {
      // Not a record boundary. Put the NUL back where it was found.
      if (raw.length > 0) raw[raw.length - 1] += `\0${parts[i]}`;
      i += 1;
      continue;
    }
    const [hash, author, at, tail] = parts.slice(i, i + 4) as [string, string, string, string];
    const cut = tail.indexOf("\n");
    entries.push({
      hash,
      shortHash: hash.slice(0, 8),
      author,
      at,
      subject: cut === -1 ? tail : tail.slice(0, cut),
      files: [],
    });
    raw.push(cut === -1 ? "" : tail.slice(cut + 1));
    i += 4;
  }

  const reader = new FrontmatterReader();
  for (const [n, entry] of entries.entries()) {
    const locate = (path: string) => toVaultPath(path, entry.hash);
    for (const block of fileBlocks(raw[n] ?? "")) {
      entry.files.push(yield* parseFileBlock(block, locate, reader));
      yield;
    }
  }
  return entries;
}

function fileBlocks(patch: string): string[] {
  if (!patch.trim()) return [];
  return patch.split(/^(?=diff --git )/m).filter((block) => block.startsWith("diff --git "));
}

interface HunkHeader {
  beforeStart: number;
  afterStart: number;
}

function parseHunkHeader(line: string): HunkHeader | undefined {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (!m) return undefined;
  return { beforeStart: Number(m[1]), afterStart: Number(m[2]) };
}

function stripPrefix(name: string): string {
  // Git ends a name that has a space in it with a tab.
  const p = unquote(name.replace(/\t$/, ""));
  if (p === "/dev/null") return "";
  return p.replace(/^[ab]\//, "");
}

const ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
};

/** Undo git's quoting of a path that holds a quote, a backslash or a control character. */
function unquote(name: string): string {
  if (!/^"[^]*"$/.test(name)) return name;
  return name.slice(1, -1).replace(/((?:\\[0-7]{3})+)|\\(.)/g, (_, octal, char: string) => {
    if (!octal) return ESCAPES[char] ?? char;
    const bytes = (octal as string).slice(1).split("\\").map((n) => Number.parseInt(n, 8));
    return new TextDecoder().decode(new Uint8Array(bytes));
  });
}

/**
 * The path in `diff --git a/<path> b/<path>`, when both sides name the same
 * file. The one place git gives the path of a change with no content to show,
 * such as a change of file mode or an empty new file.
 */
function headerPath(line: string): string | undefined {
  const names = line.slice("diff --git ".length);
  const half = (names.length - 1) / 2;
  const before = stripPrefix(names.slice(0, half));
  return before === stripPrefix(names.slice(half + 1)) ? before : undefined;
}

function* parseFileBlock(
  block: string,
  toVaultPath: (path: string) => string,
  reader: FrontmatterReader,
): Steps<FileChange> {
  const lines = block.split("\n");

  let isNew = false;
  let isDeleted = false;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let copyFrom: string | undefined;
  let copyTo: string | undefined;
  let minusPath: string | undefined;
  let plusPath: string | undefined;
  let binary = false;

  let hunkStart = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("@@")) {
      hunkStart = i;
      break;
    }
    if (line.startsWith("new file mode")) isNew = true;
    else if (line.startsWith("deleted file mode")) isDeleted = true;
    else if (line.startsWith("rename from ")) renameFrom = unquote(line.slice("rename from ".length));
    else if (line.startsWith("rename to ")) renameTo = unquote(line.slice("rename to ".length));
    else if (line.startsWith("copy from ")) copyFrom = unquote(line.slice("copy from ".length));
    else if (line.startsWith("copy to ")) copyTo = unquote(line.slice("copy to ".length));
    else if (line.startsWith("--- ")) minusPath = stripPrefix(line.slice(4));
    else if (line.startsWith("+++ ")) plusPath = stripPrefix(line.slice(4));
    else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      binary = true;
    }
  }

  const isRename = renameFrom !== undefined && renameTo !== undefined;
  const isCopy = copyFrom !== undefined && copyTo !== undefined;
  const located = (p: string | undefined) => (p ? toVaultPath(p) : p);
  const fromPath = located(isRename ? renameFrom : isCopy ? copyFrom : minusPath);
  const toPath = located(isRename ? renameTo : isCopy ? copyTo : plusPath);
  const path = toPath || fromPath || located(headerPath(lines[0]!)) || "";

  let kind: FileChangeKind = "modified";
  // A copy is a new file, and `fromPath` says what it was copied from.
  if (isNew || isCopy) kind = "added";
  else if (isDeleted) kind = "deleted";
  else if (isRename) {
    const from = fromPath!;
    const to = toPath!;
    if (!isTrashPath(from) && isTrashPath(to)) kind = "trashed";
    else if (isTrashPath(from) && !isTrashPath(to)) kind = "restored";
    else kind = "renamed";
  }

  const { subject, key: pathKey } = keyFromPath(path);
  const base: FileChange = {
    kind,
    path,
    ...(isRename || isCopy || (fromPath && toPath && fromPath !== toPath) ? { fromPath } : {}),
    subject,
    ...(pathKey ? { key: pathKey } : {}),
    fields: [],
    bodyChanged: false,
  };

  if (binary) return { ...base, unparsed: "binary" };
  if (subject === "other") return base;

  // Everything below reconstructs the two whole files out of the patch, which
  // only works because `--unified` asks for so many lines of context that the
  // single hunk spans the file. See `readPatches` in vault.ts, which has to ask
  // for fewer on a page that would be too large, so every failure below degrades
  // to a coarser answer rather than throwing.
  const hunkHeaders: HunkHeader[] = [];
  const beforeLines: string[] = [];
  const afterLines: string[] = [];

  for (let i = hunkStart; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("@@")) {
      const header = parseHunkHeader(line);
      if (header) hunkHeaders.push(header);
      continue;
    }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (i === lines.length - 1 && line === "") continue; // trailing split artefact
    const marker = line.slice(0, 1);
    const text = line.slice(1);
    if (marker === "-") beforeLines.push(text);
    else if (marker === "+") afterLines.push(text);
    else {
      beforeLines.push(text);
      afterLines.push(text);
    }
  }

  if (hunkHeaders.length === 0) return base; // a pure rename with no content change
  const partial =
    hunkHeaders.length > 1 ||
    (kind !== "added" && hunkHeaders[0]!.beforeStart > 1) ||
    (kind !== "deleted" && hunkHeaders[0]!.afterStart > 1);
  if (partial) return { ...base, bodyChanged: true, unparsed: "partial" };

  let before: ParsedFile;
  let after: ParsedFile;
  try {
    before = yield* reader.read(`${beforeLines.join("\n")}\n`);
    after = yield* reader.read(`${afterLines.join("\n")}\n`);
  } catch {
    return { ...base, bodyChanged: true, unparsed: "unparsable" };
  }

  // A note has no summary field; its title is its first line of text.
  const titleOf = (side: ParsedFile): string | undefined => {
    if (subject === "scratch") return noteTitle(side.body);
    const v = subject === "project" ? side.data.name : side.data.summary;
    return typeof v === "string" && v ? v : undefined;
  };
  const keyOf = (d: Record<string, unknown>): string | undefined =>
    typeof d.key === "string" && d.key ? d.key : undefined;

  // Frontmatter wins over the path; the path is the fallback for a delete whose
  // content did not parse.
  const resolved: FileChange = {
    ...base,
    key: keyOf(after.data) ?? keyOf(before.data) ?? base.key,
    title: titleOf(after) ?? titleOf(before),
  };

  // Twenty fields for a brand-new item is noise. "OPS-9 created · Ship the
  // thing" is the line worth reading, and the same in reverse for a delete.
  if (kind === "added" || kind === "deleted") return resolved;

  const order =
    subject === "project"
      ? PROJECT_FRONTMATTER_ORDER
      : subject === "scratch"
        ? SCRATCH_FRONTMATTER_ORDER
        : FRONTMATTER_ORDER;
  const bodyChanged = before.body !== after.body;
  return {
    ...resolved,
    fields: diffFrontmatter(before.data, after.data, order),
    bodyChanged,
    ...(bodyChanged ? { body: diffLines(before.body, after.body) } : {}),
  };
}

/** A note's first non-empty line, skipping a code fence's opening line. */
function noteTitle(body: string): string | undefined {
  return (
    body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("```")) || undefined
  );
}
