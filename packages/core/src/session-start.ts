import type { Item, ItemFilter } from "./schema.js";
import type { Vault } from "./vault.js";

type Comment = Item["comments"][number];

/**
 * What an agent needs at the start of a session, collected in one read (TV-6).
 *
 * The agent vault's protocol used to open every session with two to four
 * calls: list the items in flight, fetch the one assigned to you for its last
 * HANDOFF comment, then ask for the ready set. This does all of that at once
 * and writes nothing. Claiming stays a separate, deliberate call.
 *
 * It lives here rather than inside the MCP server so it can be tested without
 * a stdio session, and so another surface (a CLI command, say) can reuse it.
 */

/** How an item's assignee matched the name the caller gave. */
export type AgentMatch = "exact" | "role";

export interface HeldItem {
  item: Item;
  match: AgentMatch;
  /** The latest HANDOFF comment, or null when the item has none. */
  handoff: Comment | null;
  /**
   * Comments written after that handoff (every comment when there is none).
   * A review, a `PLAN: approved` or a note relayed from the user lands here,
   * and the count is the cue to read the whole item before resuming.
   */
  commentsAfterHandoff: number;
}

/**
 * An open item in another project that asks the primed project to review it
 * (TV-42), by carrying the label `review-by:<PROJECT>`.
 */
export interface ReviewRequest {
  item: Item;
  /**
   * The item's latest comment, from any author, or null when it has none.
   * When its author is the reviewer's cross-project signature
   * (`orchestrator@TV`, say), the request has been answered and waits on the
   * requester to clear the label.
   */
  lastComment: Comment | null;
}

export interface SessionStart {
  held: HeldItem[];
  ready: { total: number; items: Item[] };
  needsUser: Item[];
  /** Open items in other projects labelled `review-by:<project>`, in work order. */
  reviewRequests: ReviewRequest[];
  friction: { open: number; unreadable: number };
}

export interface SessionStartOptions {
  project: string;
  agent: string;
  /** Filters the ready set only. A list matches any of its categories. */
  category?: string | string[];
  /** Rows of the ready set to return. `ready.total` always counts all of them. */
  readyLimit?: number;
}

/** The label PROTOCOL.md puts on an item that waits on the user. */
export const NEEDS_USER_LABEL = "needs-user";

const fold = (s: string) => s.trim().toLowerCase();

/**
 * The prefix of the label that asks another project to review an item
 * (TV-42): `review-by:TV` on an SA item asks TV's orchestrator to look at it.
 */
export const REVIEW_LABEL_PREFIX = "review-by:";

/** The label that asks `project` to review an item, e.g. `review-by:TV`. */
export function reviewLabel(project: string): string {
  return `${REVIEW_LABEL_PREFIX}${project}`;
}

/**
 * Whether a label asks `project` for a review. Trimmed and case-insensitive on
 * both sides, so `review-by:tv` and ` Review-By:TV ` count: labels are free
 * text, and an agent will sooner or later lowercase one.
 */
export function isReviewLabelFor(label: string, project: string): boolean {
  return fold(label) === fold(reviewLabel(project.trim()));
}

/**
 * Whether an item's assignee belongs to the caller, and how.
 *
 * Names follow PROTOCOL.md: a single-holder role is its bare name
 * (`orchestrator`), a role that runs several copies is `<role>@<branch>`.
 * Both sides are trimmed and case-folded, as vault_list_items' assignee filter
 * folds them.
 *
 * A name with an `@` matches that assignee exactly and nothing else. A bare
 * name matches itself exactly, and every `<name>@<anything>` as a `role`
 * match. A role match is information only: it shows what other copies of
 * the caller's role hold, which are never the caller's to resume or edit.
 */
export function agentMatches(assignee: string | undefined, agent: string): AgentMatch | null {
  if (!assignee?.trim()) return null;
  const a = fold(assignee);
  const me = fold(agent);
  if (!me) return null;
  if (a === me) return "exact";
  if (!me.includes("@") && a.startsWith(`${me}@`)) return "role";
  return null;
}

/**
 * Whether a comment is a protocol HANDOFF: the first line of its trimmed body
 * is the word HANDOFF, alone or followed by a newline. Spaces or tabs after
 * the word on that line are allowed ("HANDOFF  \nState: ..."). Prose that
 * merely starts with the word ("HANDOFF notes are...") is not one, and the
 * match is case-sensitive.
 */
export function isHandoff(comment: Comment): boolean {
  const firstLine = comment.body.trim().split(/\r?\n/, 1)[0];
  return firstLine.trim() === "HANDOFF";
}

/** The item's latest HANDOFF, from any author, and how many comments followed it. */
export function latestHandoff(item: Item): { handoff: Comment | null; commentsAfterHandoff: number } {
  for (let i = item.comments.length - 1; i >= 0; i--) {
    if (isHandoff(item.comments[i])) {
      return { handoff: item.comments[i], commentsAfterHandoff: item.comments.length - 1 - i };
    }
  }
  return { handoff: null, commentsAfterHandoff: item.comments.length };
}

/** Whether a scratch note is a trial `friction:` note, in any case, `[SA]` prefix or not. */
export function isFrictionNote(text: string): boolean {
  return /^friction:/i.test(text.trimStart());
}

/** Every item a filter matches, past listItems' page size, in its order. */
function allItems(vault: Vault, filter: Partial<ItemFilter>): Item[] {
  const page = 500;
  const out: Item[] = [];
  for (let offset = 0; ; offset += page) {
    const { total, items } = vault.listItems({ ...filter, limit: page, offset });
    out.push(...items);
    if (offset + page >= total) return out;
  }
}

/**
 * Collect a session start. The vault must already be loaded; reload it first
 * if anything else may have written since.
 */
export async function sessionStart(vault: Vault, opts: SessionStartOptions): Promise<SessionStart> {
  const { project, agent } = opts;
  vault.getProject(project);

  const held: HeldItem[] = [];
  for (const item of allItems(vault, { project, open: true })) {
    const match = agentMatches(item.assignee, agent);
    if (match) held.push({ item, match, ...latestHandoff(item) });
  }
  // Your own items first; role matches after, for information.
  held.sort((a, b) => (a.match === b.match ? 0 : a.match === "exact" ? -1 : 1));

  const categories =
    opts.category === undefined
      ? undefined
      : new Set(Array.isArray(opts.category) ? opts.category : [opts.category]);
  const ready = allItems(vault, { project, ready: true }).filter(
    (item) => !categories || (item.category !== undefined && categories.has(item.category)),
  );

  const needsUser = allItems(vault, { project, label: NEEDS_USER_LABEL, open: true });

  // Every project but this one: an item here carrying its own review label
  // already reaches this project through held, ready and needsUser.
  const reviewRequests: ReviewRequest[] = allItems(vault, { open: true })
    .filter((item) => item.project !== project && item.labels.some((l) => isReviewLabelFor(l, project)))
    .map((item) => ({ item, lastComment: item.comments.at(-1) ?? null }));

  const { notes, errors } = await vault.listScratch();
  return {
    held,
    ready: { total: ready.length, items: ready.slice(0, opts.readyLimit ?? 10) },
    needsUser,
    reviewRequests,
    friction: { open: notes.filter((n) => isFrictionNote(n.text)).length, unreadable: errors.length },
  };
}
