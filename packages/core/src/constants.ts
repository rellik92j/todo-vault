/**
 * The enums, the workflow table, and the key formats — with no imports at all.
 *
 * Split out of schema.ts so the desktop renderer can use the real values instead
 * of its own copy. Importing them from schema.ts would pull in zod, and importing
 * them from the package root would pull in vault.ts and with it node:fs,
 * node:crypto and node:child_process — none of which can be bundled for a
 * browser context. Exposed as `todo-vault/constants`.
 *
 * Nothing in this file may import anything. That is the whole point of it.
 */

export const ITEM_TYPES = ["epic", "story", "task", "bug", "subtask"] as const;
export const STATUSES = [
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "disregard",
] as const;
export const PRIORITIES = ["highest", "high", "medium", "low", "lowest"] as const;
export const CADENCES = ["daily", "weekly", "monthly", "quarterly", "none"] as const;
export const LINK_TYPES = ["url", "file", "folder", "item", "outlook", "note"] as const;
export const SYNC_STATES = ["never", "pending", "pushed", "drifted"] as const;

/**
 * The windows `Vault.agenda()` can be asked for, in the order a menu should
 * offer them: shortest first, and each rolling window after the calendar
 * period it is most easily confused with.
 *
 * Here rather than in vault.ts because six places need the list and only one of
 * them can import vault.ts — the renderer's `<select>` and the zod enum in the
 * MCP server both reach it through `todo-vault/constants`. That is the point:
 * the union used to be retyped by hand at each of those sites with nothing
 * forcing them to agree, so a new scope silently reached some and not others.
 * `Record<AgendaScope, …>` on the ranges table now makes a missing range a
 * typecheck failure rather than a runtime `undefined`.
 */
export const AGENDA_SCOPES = [
  "today",
  "week",
  "nextWeek",
  "twoWeeks",
  "month",
  "next30Days",
] as const;

export type ItemType = (typeof ITEM_TYPES)[number];
export type Status = (typeof STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type Cadence = (typeof CADENCES)[number];
export type LinkType = (typeof LINK_TYPES)[number];
export type SyncState = (typeof SYNC_STATES)[number];
export type AgendaScope = (typeof AGENDA_SCOPES)[number];

/**
 * Statuses that mean "no longer needs attention".
 *
 * `disregard` is finished work's other ending: the item is closed because it
 * will not be done, rather than because it was. Everything that asks "is this
 * still live" reads this array — the `open` filter, the agenda, and both sort
 * comparators — so the two statuses part company only where the difference is
 * the point, which is the board, the reports, and the Jira mapping.
 */
export const DONE_STATUSES: readonly Status[] = ["done", "disregard"];

/**
 * Whether a status means the item is finished with, however it ended.
 *
 * Takes a string rather than a `Status` because its callers hold whatever was
 * on disk or came over a wire, and an unknown status is simply not closed.
 * Moved here from the desktop renderer (TV-55) so a second UI asks the same
 * question the same way; anything asking "is this still live" — an open-only
 * filter, sidebar counts, the overdue flag — should ask this.
 */
export function isClosed(status: string): boolean {
  return DONE_STATUSES.includes(status as Status);
}

/**
 * The one reserved label. An item carrying it is never ready to start
 * (Vault.isReady): it names a goal whose work lives in other items, like an
 * epic, but is a task or story so it can sit under one.
 */
export const UMBRELLA_LABEL = "umbrella";

/**
 * Allowed status transitions. Kept deliberately permissive except that
 * nothing jumps straight from todo to done without passing through work,
 * which is what makes the daily/weekly rollups meaningful.
 *
 * `disregard` is reachable from everywhere, including `blocked` and `done`,
 * which is looser than `done`'s own row. That is deliberate: the reason
 * `todo -> in_review` and `blocked -> done` are refused is rollup integrity —
 * they would claim work happened that did not. Disregarding is the decision not
 * to do something at all, and blocked work is the likeliest candidate for it,
 * so routing it back through `todo` first would be friction with no story
 * behind it.
 */
export const TRANSITIONS: Record<Status, readonly Status[]> = {
  todo: ["in_progress", "blocked", "done", "disregard"],
  in_progress: ["in_review", "blocked", "done", "todo", "disregard"],
  in_review: ["in_progress", "done", "blocked", "disregard"],
  blocked: ["todo", "in_progress", "disregard"],
  done: ["todo", "in_progress", "disregard"],
  disregard: ["todo", "in_progress", "done"],
};

/** Item keys look like PROJ-42. Project keys look like PROJ. */
export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
export const ITEM_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;

/**
 * Frontmatter key order. Fixed so that every write produces a stable file and
 * git diffs show only what actually changed.
 */
export const FRONTMATTER_ORDER: readonly string[] = [
  "id",
  "key",
  "project",
  "type",
  "summary",
  "status",
  "priority",
  "parent",
  "category",
  "labels",
  "components",
  "assignee",
  "reporter",
  "startDate",
  "dueDate",
  "estimate",
  "cadence",
  "completions",
  "rank",
  "dependsOn",
  "links",
  "attachments",
  "comments",
  "sync",
  "created",
  "updated",
];

/**
 * The scratch pad's folder, vault-relative. Here rather than only in vault.ts
 * so the desktop's file watcher names the same folder the core writes to.
 */
export const SCRATCH_DIR = "scratch";

/** A scratch note's id: a v4-shaped UUID, also its filename. */
export const SCRATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const SCRATCH_FRONTMATTER_ORDER: readonly string[] = ["id", "created"];

export const PROJECT_FRONTMATTER_ORDER: readonly string[] = [
  "key",
  "name",
  "category",
  "lead",
  "status",
  "rank",
  "startDate",
  "dueDate",
  "jiraProjectKey",
  "created",
  "updated",
];
