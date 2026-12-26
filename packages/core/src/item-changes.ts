import type { EntryChange, FileChangeKind, FileChange, HistoryEntry, HistoryPage } from "./history.js";
import type { TextDiff } from "./text-diff.js";
import type { Vault } from "./vault.js";

/**
 * What changed on one item, commit by commit: the reply of `vault_get_history`
 * (TV-97).
 *
 * `Vault.history()` finds the item's commits and reads them. This makes a page
 * of them small enough to hand to a model without leaving out a text that is
 * nowhere else. It lives here rather than in the MCP server so that the size
 * rules can be tested without a stdio session.
 */

/** An added comment longer than this is cut. The item itself has all of it. */
export const ADDED_COMMENT_CHARS = 200;

/**
 * Where a page stops taking changes, in characters of the JSON the server
 * prints. Below the server's own limit on that text, which would cut it in the
 * middle of a change. What a model is shown can be the structured content
 * instead, which nothing else limits.
 */
export const PAGE_CHARS = 20_000;

export interface ChangedEntry extends EntryChange {
  /** Characters in the whole text, when `after` is only the start of it. */
  length?: number;
}

/** A field's old and new value, or for a list the entries that came and went. */
export type ChangedField =
  | { field: string; before?: string; after?: string }
  | { field: string; items: ChangedEntry[] };

export interface ItemChange {
  /** Short hash. */
  commit: string;
  /** UTC, like the item's own timestamps. */
  at: string;
  /** The commit's subject. */
  subject: string;
  kind: FileChangeKind;
  /** Where the file was and where it went, when the commit moved it. */
  from?: string;
  to?: string;
  fields: ChangedField[];
  description?: {
    added: number;
    removed: number;
    /**
     * The changed lines only: `- ` before an old one, `+ ` before a new one.
     * Where core found it too large to diff, the old passage and then the new.
     */
    diff: string;
  };
  /** The commit changed the file, but what it changed could not be worked out. */
  unparsed?: NonNullable<FileChange["unparsed"]>;
}

export interface ItemChanges {
  key: string;
  offset: number;
  count: number;
  /** Newest first. */
  changes: ItemChange[];
  has_more: boolean;
  /** The `offset` to go on from. Present when `has_more` is true. */
  next_offset?: number;
  /** Why `changes` is empty. */
  message?: string;
}

/** The reply for a vault that has no history to read. */
export interface NoItemChanges {
  key: string;
  noHistory: NonNullable<HistoryPage["noHistory"]>;
  message: string;
}

const NO_HISTORY: Record<NoItemChanges["noHistory"], string> = {
  "no-git": "Git is not installed, or not on this server's PATH, so this vault's history cannot be read.",
  "not-a-repo": "This vault is not in a git repository, so it keeps no history of changes.",
  "no-commits": "Nothing has been committed in this vault's git repository yet, so there is no history of changes.",
};

/**
 * A page of the changes to one item, newest first.
 *
 * Throws a VaultError when the history cannot be read, or when no item has this
 * key and none in the history had it.
 *
 * `load` loads `vault`. It is the caller's, so that the MCP server's own goes on
 * writing the notices of every load to its log. Called only when no commit has
 * the item, since the history itself is read from git.
 */
export async function itemChanges(
  vault: Vault,
  { key, limit, offset }: { key: string; limit: number; offset: number },
  load: () => Promise<unknown>,
): Promise<ItemChanges | NoItemChanges> {
  const page = await vault.history({ key, limit, offset });
  if (page.noHistory) return { key, noHistory: page.noHistory, message: NO_HISTORY[page.noHistory] };
  if (page.entries.length > 0) return changesPage(key, offset, page);

  const empty = (message: string): ItemChanges => ({
    key,
    offset,
    count: 0,
    changes: [],
    has_more: false,
    message,
  });
  if (offset > 0 && (await vault.history({ key, limit: 1 })).entries.length > 0) {
    return empty(`${key} has no changes from offset ${offset} on. Start at offset 0 for the newest.`);
  }
  await load();
  vault.getItem(key); // throws for a key that names nothing
  return empty(
    (await vault.gitStatus()).ignored
      ? `The git repository this vault is in ignores it, so no change to ${key} is recorded.`
      : `${key} is in the vault, but no commit has its file yet, so no change to it is recorded.`,
  );
}

/** The changes of one page, as many as fit in PAGE_CHARS but always one. */
export function changesPage(key: string, offset: number, page: HistoryPage): ItemChanges {
  const changes: ItemChange[] = [];
  let size = 0;
  for (const entry of page.entries) {
    const change = itemChange(entry);
    size += JSON.stringify({ changes: [change] }, null, 2).length;
    if (changes.length > 0 && size > PAGE_CHARS) break;
    changes.push(change);
  }
  const hasMore = page.hasMore || changes.length < page.entries.length;
  return {
    key,
    offset,
    count: changes.length,
    changes,
    has_more: hasMore,
    ...(hasMore ? { next_offset: offset + changes.length } : {}),
  };
}

function itemChange(entry: HistoryEntry): ItemChange {
  // One file, except where git could not pair the two ends of a move. Then the
  // end the item is at now says more than the one it left.
  const file = entry.files.find((f) => f.kind !== "deleted") ?? entry.files[0];
  return {
    commit: entry.shortHash,
    at: new Date(entry.at).toISOString(),
    subject: entry.subject,
    kind: file?.kind ?? "modified",
    ...(file?.fromPath ? { from: file.fromPath, to: file.path } : {}),
    fields: (file?.fields ?? []).map(({ field, before, after, items }) =>
      // Not the list as a whole beside its entries: a daily item would repeat
      // every date it was ever done on, twice in each commit.
      items ? { field, items: items.map((e) => changedEntry(field, e)) } : { field, before, after },
    ),
    ...(file?.body ? { description: descriptionChange(file.body) } : {}),
    ...(file?.unparsed ? { unparsed: file.unparsed } : {}),
  };
}

/** A comment that was changed or removed is whole: its old text is nowhere else. */
function changedEntry(field: string, entry: EntryChange): ChangedEntry {
  const text = entry.after;
  if (field !== "comments" || entry.op !== "added" || !text || text.length <= ADDED_COMMENT_CHARS) {
    return entry;
  }
  // Not between the two halves of an emoji.
  const start = text.slice(0, ADDED_COMMENT_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  return { ...entry, after: `${start}…`, length: text.length };
}

function descriptionChange(body: TextDiff): ItemChange["description"] {
  const marked = (mark: string, text: string | undefined): string[] =>
    text === undefined ? [] : text.split("\n").map((line) => `${mark} ${line}`);
  const lines = body.truncated
    ? [...marked("-", body.before), ...marked("+", body.after)]
    : body.lines.map((line) => `${line.op === "add" ? "+" : "-"} ${line.text}`);
  return { added: body.added, removed: body.removed, diff: lines.join("\n") };
}
