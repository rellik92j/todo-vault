#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { SCRATCH_MAX_CHARS, Vault, VaultError, type LoadResult } from "./vault.js";
import { listEveryItem } from "./every-item.js";
import { LINK_TARGETS_MAX, linkFilter } from "./link-filter.js";
import { buildPushPlan, loadJiraMap } from "./jira.js";
import { isClosed } from "./constants.js";
import { sessionStart } from "./session-start.js";
import { itemDependencies } from "./item-dependencies.js";
import { ADDED_COMMENT_CHARS, itemChanges } from "./item-changes.js";
import {
  AGENDA_SCOPES,
  CADENCES,
  ITEM_TYPES,
  PRIORITIES,
  SCRATCH_ID_RE,
  STATUSES,
  itemKey,
  projectKey,
  type Item,
} from "./schema.js";
import { formatZodError, isTickedFor, todayIso } from "./util.js";
import { anyInteger, nonnegativeNumber } from "./zod3-numbers.js";
import { VERSION } from "./version.js";
import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * stdio MCP server over a local vault.
 *
 * The transport is stdio, and that is load-bearing beyond the obvious:
 * advisories against `@modelcontextprotocol/sdk`'s transitive `@hono/node-server`
 * and `hono` land as unreachable here only because nothing imports
 * `StreamableHTTPServerTransport`. They are patched in the lockfile, so the audit
 * is quiet either way — but adding an HTTP transport pulls those packages into
 * the running code, and the next advisory would then be real. See "The `npm
 * audit` findings, and why the unreachable ones got fixed anyway" in PLAN.md
 * before doing so.
 *
 * Deliberately not a thin CRUD wrapper: `get_agenda` and `plan_jira_push`
 * exist because "what should I do today" and "what would go to Jira" are the
 * questions actually asked, and answering them in one call keeps far less
 * junk in the model's context than ten list calls would.
 */

const VAULT_DIR = process.env.VAULT_DIR ?? process.argv[2] ?? "./vault";
/** The vault's own rules for agents, when it has any. Absolute, since VAULT_DIR may be relative. */
const PROTOCOL_PATH = path.resolve(VAULT_DIR, "PROTOCOL.md");
const CHARACTER_LIMIT = 24_000;
/** Most links or keys one vault_link_item or vault_add_comment call takes. */
const BULK_MAX = 200;
const linkType = z.enum(["url", "file", "folder", "item", "outlook", "note"]);

/**
 * The text of the vault's PROTOCOL.md, or undefined when there is no such file
 * (a folder of that name counts as none). A symlink is followed. Throws when
 * something is there but its text cannot be had, so that is never taken for
 * "no rules": a link to a missing target, a file that will not open, or one
 * that is not UTF-8, which would otherwise decode to altered text.
 */
function readProtocol(): string | undefined {
  // lstat, because stat cannot tell a missing file from a link to one.
  if (!lstatSync(PROTOCOL_PATH, { throwIfNoEntry: false })) return undefined;
  if (!statSync(PROTOCOL_PATH).isFile()) return undefined;
  const bytes = readFileSync(PROTOCOL_PATH);
  if (!isUtf8(bytes)) throw new Error("the file is not valid UTF-8. Save it as UTF-8.");
  return bytes.toString("utf8");
}

/**
 * The paragraph that tells an agent the vault has a PROTOCOL.md, or "" when it
 * has none, so a vault without one gets the same instructions as before. One
 * that is there but unreadable still gets the paragraph: the agent then asks
 * the tool and hears why, rather than never learning that there are rules.
 *
 * It goes second in the block because clients cut long instructions from the
 * end: Claude Code keeps 4,096 characters, and kept 2,048 before v2.1.296. It
 * names the file and the tool because some agents can use only one of them.
 */
function protocolParagraph(): string {
  try {
    if (!readProtocol()?.trim()) return "";
  } catch {
    // Fall through to the paragraph; vault_get_protocol reports the reason.
  }
  return `This vault has rules for agents. Before you first write to it, read ${PROTOCOL_PATH}, unless its text is already in this conversation. If you cannot read that file, vault_get_protocol returns the same text.\n\n`;
}

/**
 * The `instructions` block, built at startup rather than declared as a const.
 *
 * Every client pays for this in context on every session, and unlike a tool
 * description that cost is not already being paid — so it carries only what has
 * no per-tool home: guidance that is cross-cutting (true across tools and
 * therefore fitting in none of them), that is a *runtime* fact a compiled string
 * literal cannot report, or that describes something no tool does. Most of what
 * looks like missing guidance is already in a tool description, arriving at the
 * moment of the call; restating it here buys a second copy and charges every
 * session for it.
 *
 * The git line is why this is a function. Descriptions cannot say whether the
 * process was started with an undo behind it, nor whether this vault has a
 * PROTOCOL.md.
 */
function buildInstructions(): string {
  const git = process.env.VAULT_GIT === "1";
  return `A local todo vault of markdown files, one per item, grouped into projects.

${protocolParagraph()}Read before you write. Keys are assigned by the vault, never chosen; projects must exist before an item can go in one; parent items are type-checked. Call vault_list_projects first when you do not already know the shape of the vault.

A good item. A summary in the imperative naming the outcome, not the activity. A category reused from the vocabulary already in the vault rather than a new one invented for this item. A reporter whenever the request names who asked. And one of: a dueDate, a cadence, or an explicit decision that it has no deadline — an item with none of the three tends to be one nobody meant.

What can be taken back. Deleting an item is recoverable: it moves to the trash and comes back through vault_list_trash and vault_restore_item. Three things are not, and they are ranked here because no single tool description can rank them. Re-keying is the costliest — vault_move_item_to_project and vault_rename_project reissue keys across a whole subtree, keys are never reused, and moving an item back burns a third set while outside references to the old keys stay broken. A comment cannot be removed. A copied attachment cannot be detached, and re-attaching the same filename overwrites the bytes. Confirm before those three; the delete needs confirming least, whatever the tool annotations suggest.

${
  git
    ? "Undo. Every write is committed to git, so the vault's history is a real backstop even for the operations above."
    : "Undo. This server was started without git (VAULT_GIT is not set to 1), so no write is being committed and there is no history to recover from. Treat the irreversible operations above with more care than usual, and say so when you are about to perform one."
}

Files in synced folders. Do not copy a file out of OneDrive, SharePoint, Google Drive, or Dropbox into the vault — link to it, or attach it with copy: false. Copying makes a second copy that diverges from the one the sync client keeps updating. This server cannot detect synced folders, so the rule is yours to apply.`;
}

const server = new McpServer(
  { name: "todo-vault-mcp-server", version: VERSION },
  { instructions: buildInstructions() },
);

let vault: Vault;

/** Compact projection — full item bodies blow up context fast in list results. */
function summarize(item: Item): Record<string, unknown> {
  return {
    key: item.key,
    type: item.type,
    summary: item.summary,
    status: item.status,
    priority: item.priority,
    ...(item.parent ? { parent: item.parent } : {}),
    ...(item.category ? { category: item.category } : {}),
    ...(item.dueDate ? { dueDate: item.dueDate } : {}),
    ...(item.startDate ? { startDate: item.startDate } : {}),
    ...(item.cadence !== "none"
      ? {
          cadence: item.cadence,
          // Last few only: a long-lived daily item has hundreds, and the
          // question a model is answering from this is "is it handled".
          completions: item.completions.slice(-5),
          tickedThisPeriod: isTickedFor(item, todayIso()),
        }
      : {}),
    ...(item.labels.length ? { labels: item.labels } : {}),
    ...(item.dependsOn.length ? { dependsOn: item.dependsOn } : {}),
    ...(item.sync.jiraKey ? { jiraKey: item.sync.jiraKey } : {}),
  };
}

/**
 * What a write tool echoes back. The caller just sent the rest, so echoing the
 * whole item (every comment body included) only spends its context; anything
 * more is one vault_get_item away. assignee is null rather than absent, so a
 * claim can be checked from the response alone.
 */
function brief(item: Item): { key: string; status: string; assignee: string | null; labels: string[] } {
  return { key: item.key, status: item.status, assignee: item.assignee ?? null, labels: item.labels };
}

/** The fields vault_update_item can set, in the order they are reported. */
const UPDATABLE_FIELDS = [
  "summary",
  "description",
  "status",
  "priority",
  "parent",
  "category",
  "assignee",
  "reporter",
  "labels",
  "startDate",
  "dueDate",
  "cadence",
  "estimate",
  "dependsOn",
] as const;

/**
 * Names of the fields that differ between two versions of an item. Diffed
 * rather than read off the patch, so a no-op reports nothing and a startDate
 * the server stamped is reported even though the caller never passed it.
 */
function changedFields(before: Item, after: Item): string[] {
  return UPDATABLE_FIELDS.filter(
    (f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null),
  );
}

/**
 * brief() plus the two things a create decides rather than echoes: the type
 * (task when none was passed) and a startDate stamped by starting in_progress.
 * Also dependsOn, when the item has any: a server older than the field drops
 * the argument and still reports success, so its absence here is the only way
 * a caller can tell its dependencies were not recorded.
 */
function createdBrief(item: Item): Record<string, unknown> {
  const { key, ...rest } = brief(item);
  return {
    key,
    type: item.type,
    ...rest,
    ...(item.startDate ? { startDate: item.startDate } : {}),
    ...(item.dependsOn.length ? { dependsOn: item.dependsOn } : {}),
  };
}

function detail(item: Item): Record<string, unknown> {
  return {
    ...summarize(item),
    description: item.description,
    assignee: item.assignee,
    reporter: item.reporter,
    estimate: item.estimate,
    links: item.links,
    attachments: item.attachments,
    comments: item.comments,
    sync: item.sync,
    created: item.created,
    updated: item.updated,
  };
}

/**
 * The payload twice, as text and as `structuredContent`, with `text` as a
 * sentence before the first. What the model is shown differs by client:
 *
 *   - Claude Code 2.1.357, and VS Code 1.151.1's own chat: only the payload.
 *   - Copilot CLI 1.0.123: the text, then the payload again.
 *
 * So a fact about this call goes in the payload. The sentence may only repeat
 * it, or say what the tool's description already does. See "What a tool's
 * reply has to say in its payload" in PLAN.md.
 */
function ok(payload: unknown, text?: string) {
  let body = JSON.stringify(payload, null, 2);
  let truncated = false;
  if (body.length > CHARACTER_LIMIT) {
    body = `${body.slice(0, CHARACTER_LIMIT)}\n... truncated`;
    truncated = true;
  }
  return {
    content: [
      {
        type: "text" as const,
        text: text
          ? `${text}\n${body}${truncated ? "\n\nNarrow the filter to see everything." : ""}`
          : body,
      },
    ],
    structuredContent: payload as Record<string, unknown>,
  };
}

function fail(err: unknown) {
  const message = err instanceof VaultError ? err.message : formatZodError(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

/**
 * Turns anything thrown by a tool into `fail`'s error result.
 *
 * Every one of the tools below can throw — `VaultError` for a rejected
 * transition or a missing key, a `ZodError` from a schema that `inputSchema`
 * cannot express — and an exception escaping a tool callback is not an error
 * result the client can read, it is a dead request. So every tool needs the
 * same `catch`, and before this they each carried their own: twenty-seven
 * copies of `} catch (err) { return fail(err); }`, byte-identical.
 *
 * The other two surfaces over this vault had already reached the same place by
 * the same road. `handle()` in the desktop's `main/index.ts` wraps every
 * `ipcMain.handle` so the renderer receives a `Result` rather than a rejected
 * promise; `cli.ts` catches once, around the whole command. Only this file was
 * still paying per tool.
 *
 * It wraps the callback rather than the whole `registerTool` call, and that is
 * the one thing here worth not changing. `registerTool` is generic over its
 * `inputSchema`, and it is what gives each handler's `args` its type — wrapping
 * the registration means threading that inference through by hand, and getting
 * it wrong degrades every handler's `args` to `unknown` silently, in twenty-seven
 * places at once. Wrapping the callback leaves the inference exactly where it
 * was: `guard` is generic over the handler's own signature, so the SDK still
 * types the argument and the call site still reads like a registration.
 */
function guard<A extends unknown[], R>(
  run: (...args: A) => Promise<R>,
): (...args: A) => Promise<R | ReturnType<typeof fail>> {
  return async (...args: A) => {
    try {
      return await run(...args);
    } catch (err) {
      return fail(err);
    }
  };
}

/**
 * The message for an argument this server does not know.
 *
 * Only the `unrecognized_keys` issue is rewritten; every other issue (a missing
 * or ill-typed known argument) keeps zod's default text, so those errors read
 * exactly as they did before tools became strict. Returning undefined is how a
 * zod 4 error map hands an issue on to zod's own message.
 */
const unknownArgumentError = (issue: z.core.$ZodRawIssue) => {
  if (issue.code !== "unrecognized_keys") return undefined;
  const names = issue.keys.map((k) => JSON.stringify(k)).join(", ");
  const noun = issue.keys.length === 1 ? "argument" : "arguments";
  const pronoun = issue.keys.length === 1 ? "it" : "them";
  return {
    message:
      `Unknown ${noun} ${names}. This server (todo-vault ${VERSION}) does not accept ${pronoun}, so nothing was done. ` +
      `If the ${noun} ${issue.keys.length === 1 ? "is" : "are"} in the tool's current Args, this server is older than the caller expects: ` +
      `rebuild core (npm run build -w packages/core in the checkout the server runs from) and restart the session. ` +
      `Otherwise check the spelling against this tool's Args.`,
  };
};

/**
 * A tool's input schema that refuses arguments it does not declare.
 *
 * Handed a raw shape, the SDK builds `z.object(shape)`, which strips unknown
 * keys before the handler sees `args`. Agents often run a server built from an
 * older checkout than the protocol text they follow, so a call using an
 * argument added since (`addLabels`, `linkMatch`, `targets`) was accepted,
 * quietly did less, and reported success. A refusal costs one retry; a silent
 * no-op costs a wrong vault. `tools/list` already advertised
 * `additionalProperties: false` for every tool, so this makes the server as
 * strict as the contract it publishes rather than tightening that contract.
 *
 * Every registration passes its shape through here explicitly rather than
 * having strictness applied afterwards to the SDK's private tool registry,
 * whose shape has already changed within 1.x. Passing a `ZodObject` keeps the
 * SDK's inference of each handler's `args`. The walk test in
 * `mcp-strict-args.test.ts` calls every listed tool with an unknown argument,
 * so a tool registered without this fails CI.
 */
function strictArgs<S extends z.ZodRawShape>(shape: S) {
  return z.strictObject(shape, { error: unknownArgumentError });
}

/** The notices the last load() gave, so that one which stands is logged once. */
let standingNotices: ReadonlySet<string> = new Set();

/**
 * Writes a load's notices to the server's log. No tool result carries them,
 * and one of them, that load() could not take the write lock, happens only
 * where writes overlap a load, which is this process and not `vault doctor`
 * (TV-100).
 *
 * To stderr, because stdout is the MCP transport. Every tool call loads, so
 * only a notice the load before did not give is written: a field this build
 * does not know is one line and not one per call, and a notice that went away
 * and came back is news again.
 */
function logNotices({ notices }: LoadResult): void {
  for (const n of notices) {
    if (!standingNotices.has(n)) process.stderr.write(`  notice: ${n}\n`);
  }
  standingNotices = new Set(notices);
}

/** What a tool calls instead of `vault.load()`, so that no notice is dropped. */
async function loadVault(): Promise<void> {
  logNotices(await vault.load());
}

/**
 * Reloads before running, since the desktop app may have changed files
 * underneath us.
 *
 * Named for writes and used by them, but the reason is not that writes are
 * special — it is that any answer built from a stale in-memory vault is wrong,
 * and a read hands that staleness straight to the caller. The read tools do the
 * same reload inline rather than through here, which is why this no longer
 * claims to be about writes.
 */
async function withFreshVault<T>(fn: () => Promise<T>): Promise<T> {
  await loadVault();
  return fn();
}

/** Said with `passedOver` after a re-key. */
const OLD_KEYS_NOTE = "Some item files could not be read and may still name an old key: see passedOver.";

// ------------------------------------------------------------------- read

server.registerTool(
  "vault_list_items",
  {
    title: "List vault items",
    description: `List tasks, stories, epics, and bugs from the local vault, with filters.

Returns a compact projection of each item (no description body). Use vault_get_item for the full record.

Args:
  - project (string, optional): project key, e.g. "ACME"
  - type ('epic'|'story'|'task'|'bug'|'subtask', optional)
  - status (string[], optional): any of ${STATUSES.join(", ")}
  - cadence ('daily'|'weekly'|'monthly'|'quarterly'|'none', optional)
  - category, label, assignee, parent (string, optional)
  - reporter (string, optional): who asked for the work — also spoken as "requested by". Matched case-insensitively.
  - dueBefore / dueAfter (YYYY-MM-DD, optional)
  - startBefore / startAfter (YYYY-MM-DD, optional): by startDate, the day work is meant to begin. "startAfter: <tomorrow>" finds work not meant to begin yet. Items with no startDate match neither.
  - open (boolean, optional): true excludes closed items — both 'done' and 'disregard'
  - text (string, optional): case-insensitive match on summary, description, category, labels, and reporter
  - linkTarget (string, optional): a link's target — a URL, path, item key or note — matched case-insensitively. To find the item behind a PR, pass the PR's full URL here with linkMatch 'exact', not its "PR #N" label, which repeats across repos that share a vault and can return another repo's item.
  - linkTargets (string[], 1-${LINK_TARGETS_MAX}, optional): several at once, e.g. every PR URL in a release: finds items with a link matching any of them. Pass linkMatch 'exact' with PR URLs, and limit: 500 with a long list (the default page is 100). Use this or linkTarget, not both.
  - linkLabel (string, optional): a link's label, e.g. "PR #12", matched case-insensitively. With linkTarget or linkTargets too, both must hold on the same link. An item with several matching links is still returned once.
  - linkMatch ('substring'|'exact', default 'substring'): how linkTarget, linkTargets and linkLabel match. A substring lets "PR #1" also find "PR #12" and ".../pull/12" find ".../pull/120"; 'exact' compares the whole value (trimmed, any case). Ignored without a link filter.
    A blank linkTarget, linkLabel or entry of linkTargets, or an empty linkTargets, is an error, not "no filter": leave the argument out to list without one.
  - sort ('work'|'rank', default 'work'): the order of the rows.
      work — work order: items with a due date first, earliest first; then by priority, highest first; then by key number.
      rank — the manual order vault_move_item sets, as a board column shows it: ranked items in their set order, then never-ranked items by key number, oldest first, with done and disregard items last. Ranks are per project, so pass project with it; without it, rows are grouped by project in sidebar order, each group in its own manual order.
  - limit (number, 1-500, default 100), offset (number, default 0)

Returns: { total, count, offset, sort, items: [{ key, type, summary, status, priority, dueDate?, ... }], has_more }
  - sort: the order the rows are in, echoed on every reply. A reply without sort came from a server too old for the argument, and is in work order whatever you asked for.
  With linkTargets only:
  - matchedTargets, on each item: the targets of its links that matched, as stored on the item.
  - unmatchedTargets: the entries that matched no item on any page, as you wrote them. That includes an entry whose item exists but was left out by another filter (project, open, linkLabel, ...), so list it again without the other filters before creating one. A reply without unmatchedTargets came from a server too old for linkTargets, which listed everything.

Use when: "what's open on ACME", "show me everything blocked", "find the task about the vendor SOW".
Don't use when: you want today's or this week's priorities — vault_get_agenda is better.`,
    inputSchema: strictArgs({
      project: projectKey.optional(),
      type: z.enum(ITEM_TYPES).optional(),
      status: z.array(z.enum(STATUSES)).optional(),
      cadence: z.enum(CADENCES).optional(),
      category: z.string().optional(),
      label: z.string().optional(),
      assignee: z.string().optional(),
      reporter: z.string().optional(),
      parent: itemKey.optional(),
      dueBefore: z.string().optional(),
      dueAfter: z.string().optional(),
      startBefore: z.string().optional(),
      startAfter: z.string().optional(),
      open: z.boolean().optional(),
      text: z.string().optional(),
      linkTarget: z.string().optional(),
      linkTargets: z.array(z.string()).min(1).max(LINK_TARGETS_MAX).optional(),
      linkLabel: z.string().optional(),
      linkMatch: z.enum(["substring", "exact"]).optional(),
      sort: z.enum(["work", "rank"]).default("work"),
      limit: z.number().int().min(1).max(500).default(100),
      offset: anyInteger().min(0).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args) => {
    await loadVault();
    const { total, items, unmatchedLinkTargets } = vault.listItems(args);
    const page = { total, count: items.length, offset: args.offset, sort: args.sort };
    const has_more = total > args.offset + items.length;
    const byLink = args.linkTargets && linkFilter(args);
    if (!byLink) return ok({ ...page, items: items.map(summarize), has_more });
    // The rows go last here: ok() cuts long text from the end, and the entries
    // that found nothing matter more to this caller than the last rows.
    return ok({
      ...page,
      has_more,
      unmatchedTargets: unmatchedLinkTargets,
      items: items.map((item) => ({ ...summarize(item), matchedTargets: byLink.matchedTargets(item) })),
    });
  }),
);

server.registerTool(
  "vault_get_item",
  {
    title: "Get one vault item",
    description: `Fetch the complete record for a single item, including its description body, links, attachments, comments, children, and any items that reference it.

Args:
  - key (string): item key such as "ACME-42"

Returns: { item: {...}, children: [...], backlinks: [...], dependencies: [...], dependents: [...] }
  - dependencies: one entry per key in the item's dependsOn, as { key, status, summary }, or { key, missing: true } for a key that names no item (which counts as unmet). Whether the item is waiting on anything is answered here, with no call per blocker.
  - dependents: keys of the items whose dependsOn names this one. They are in backlinks too, beside the items that link here.

Use when: you need the full context of a task before updating it or writing about it.`,
    inputSchema: strictArgs({ key: itemKey }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key }) => {
    await loadVault();
    const item = vault.getItem(key);
    return ok({
      item: detail(item),
      children: vault.children(key).map(summarize),
      backlinks: vault.backlinks(key).map(summarize),
      // Shared with VaultService.getDependencies (TV-78), so the two agree.
      ...itemDependencies(vault, key),
    });
  }),
);

server.registerTool(
  "vault_get_history",
  {
    title: "Get what changed on one vault item",
    description: `List the changes to one item, newest first, from the vault's git history: when, in which commit, and the old and new value of every field that changed, with the changed lines of the description.

The item is followed through key changes, the trash and restores. A key it had before gives its changes up to when it lost that key.

Args:
  - key (string): item key such as "ACME-42"
  - limit (number, 1-100, default 20): how many changes at most
  - offset (number, default 0): how many of the newest to skip

Returns: { key, offset, count, changes: [{ commit, at, subject, kind, from?, to?, fields, description?, unparsed? }], has_more, next_offset? }
  - kind: added, modified, trashed, restored, renamed or deleted. from and to are the file's paths when it moved.
  - fields: { field, before, after }, where a missing side means the field was not set, or for a list { field, items: [{ op, before?, after? }] } with the entries added, removed and changed. The text of an added comment is cut at ${ADDED_COMMENT_CHARS} characters, with its full length in 'length'; vault_get_item has all of it. Comments changed or removed are given whole.
  - description: { added, removed, diff }. diff holds only the changed lines, "- " before an old one and "+ " before a new one, and is never cut. After a very large rewrite it is the whole old passage, then the whole new one.
  - unparsed: the commit changed the file, but what changed in it could not be read. On a very long item, a smaller limit can help.
  - A page can hold fewer than limit, because it stops once it is large. Go on with offset: next_offset while has_more is true. A commit made between two calls moves the rest down by one, so a change can come twice; commit tells you.
  - A vault without a history gives { key, noHistory, message } and no changes list. An empty changes list has a message with the reason.

Reading it: an 'added' change does not repeat the description the item was created with. Once you have every page, a line that is in no diff and not in the item now was never in a committed version, except where one of these holds, and then it proves nothing:
  - an entry is unparsed.
  - there is more than one 'added' change: the item's file was deleted and added again outside the vault's tools, perhaps with other text.
  - the item is in the trash or gone, so there is no text now to compare with.

Not in the history: a write that was never committed, and a change made only in a merge commit. No name is given for who made a change, since git records the machine's user for every agent.

Use when: "when did this change", "was this line ever in the description", "what changed since I last read it".
Don't use when: you want the item as it is now — use vault_get_item.`,
    inputSchema: strictArgs({
      key: itemKey,
      limit: z.number().int().min(1).max(100).default(20),
      offset: anyInteger().min(0).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args) => ok(await itemChanges(vault, args, loadVault))),
);

server.registerTool(
  "vault_ready",
  {
    title: "List items ready to start",
    description: `List the items ready to be picked up, in work order: the one-call answer to "what should I take next".

An item is ready when all of these hold:
  - its status is 'todo' and it has no assignee
  - every key in its dependsOn names an item that is 'done' or 'disregard' (a key naming no item counts as unmet)
  - it is not an umbrella: not an epic, not an item with open children, and not labelled 'umbrella'
  - it is not recurring (cadence 'none'), since recurring work is ticked off rather than claimed
  - its startDate, if it has one, is not after today

Work order: items with a due date first, earliest first; then by priority, highest first; then by key number. It does not read the manual order vault_move_item sets, and takes no sort, so what to claim next never depends on whether someone has ranked a column. For the manual order, use vault_list_items with sort: 'rank'.

Args:
  - project (string, optional): project key, e.g. "ACME"
  - category, label (string, optional)
  - type ('epic'|'story'|'task'|'bug'|'subtask', optional)
  - limit (number, 1-500, default 100), offset (number, default 0)

Returns: { total, count, offset, items: [{ key, type, summary, status, priority, dependsOn?, ... }], has_more }, the same rows as vault_list_items.

Use when: picking work. Claim the first row. At the start of a session, vault_prime returns this same set together with the items you already hold.
Don't use when: you want everything open, including what is blocked or taken — use vault_list_items.`,
    inputSchema: strictArgs({
      project: projectKey.optional(),
      category: z.string().optional(),
      label: z.string().optional(),
      type: z.enum(ITEM_TYPES).optional(),
      limit: z.number().int().min(1).max(500).default(100),
      offset: anyInteger().min(0).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args) => {
    await loadVault();
    const { total, items } = vault.listItems({ ...args, ready: true });
    return ok({
      total,
      count: items.length,
      offset: args.offset,
      items: items.map(summarize),
      has_more: total > args.offset + items.length,
    });
  }),
);

server.registerTool(
  "vault_prime",
  {
    title: "Start a session",
    description: `Everything a session needs before it picks work, in one read: the items you hold, each with its latest HANDOFF comment; the ready set; the items waiting on the user; the items other projects ask this project to review; and how many friction notes are on the scratch pad. It writes nothing and never claims.

Args:
  - project (string, required): project key, e.g. "TV". Held, ready and needs-user items are all from this project.
  - agent (string, required, max 120): your agent name, e.g. "orchestrator" or "core-worker@links-keep-every-label". Matched trimmed and case-insensitively.
  - category (string or string[], optional): filters the ready set only. A list matches any of its categories (vault_ready takes one).
  - readyLimit (number, 1-100, default 10): how many ready rows to return. ready.total counts them all.

Returns: { project, agent, today, held: [...], ready: { total, items: [...] }, needsUser: [...], reviewRequests: [...], friction: { open, unreadable? } }
  - held: open items (any status but done and disregard) whose assignee matches agent. Each is the vault_list_items row plus assignee, match, handoff ({ author, at, body } of the latest comment whose trimmed body has "HANDOFF" alone on its first line, trailing spaces allowed, from any author, or null when there is none; role rows get { author, at } with no body) and commentsAfterHandoff (comments written after it; all of them when there is no handoff). Only the handoff's body is returned, never the description or other comments.
  - match 'exact': the assignee is your name. Resume these. If commentsAfterHandoff is above 0, vault_get_item first: a review, an approval or a note from the user came after the handoff.
  - match 'role': only when agent has no "@". The assignee is <agent>@<branch>, another copy of your role. Listed for information only: never resume or edit an item you matched by role. Its handoff carries only author and at, no body.
  - ready: the vault_ready rows for the project (and category), in its work order.
  - needsUser: open items in the project labelled 'needs-user', with assignee.
  - reviewRequests: open items in any OTHER project labelled 'review-by:<project>' (e.g. 'review-by:TV' on an SA item asks TV to review it; matched trimmed and case-insensitively), in work order. An item in this project carrying its own review label is not listed. Each row is the vault_list_items row plus assignee and lastComment ({ author, at } of the item's latest comment from anyone, or null when it has none; no bodies). If lastComment's author is your own cross-project signature, you have already answered and the requester has not yet cleared the label. Always present, [] when there are none, and returned to whoever primes the project, whatever the agent: they are information for the project's orchestrator. A worker never claims or edits them; workers pick only from ready. A server older than this returns no reviewRequests key at all: treat its absence as unknown, not as none.
  - friction.open: scratch notes starting "friction:" (any case, after leading whitespace). The scratch pad is shared by every project, so this counts the whole vault. unreadable appears when some notes could not be read and so were not counted.

Use when: starting a session, before claiming anything.
Don't use when: you already know your item — vault_get_item it.`,
    inputSchema: strictArgs({
      project: projectKey,
      agent: z.string().min(1).max(120),
      category: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
      readyLimit: z.number().int().min(1).max(100).default(10),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args) => {
    await loadVault();
    const start = await sessionStart(vault, args);
    const withAssignee = (item: Item) => ({ ...summarize(item), assignee: item.assignee ?? null });
    const payload = {
      project: args.project,
      agent: args.agent,
      today: todayIso(),
      held: start.held.map(({ item, match, handoff, commentsAfterHandoff }) => ({
        ...withAssignee(item),
        match,
        // A role row is another copy's item, never yours to resume, so its
        // handoff body is only reply weight. Keep who wrote it and when.
        handoff: handoff
          ? match === "role"
            ? { author: handoff.author, at: handoff.at }
            : { author: handoff.author, at: handoff.at, body: handoff.body }
          : null,
        commentsAfterHandoff,
      })),
      ready: { total: start.ready.total, items: start.ready.items.map(summarize) },
      needsUser: start.needsUser.map(withAssignee),
      // Who last commented and when, never the body: that is enough to tell
      // an answered request from one still waiting, and the reviewer
      // vault_get_items the one it takes up.
      reviewRequests: start.reviewRequests.map(({ item, lastComment }) => ({
        ...withAssignee(item),
        lastComment: lastComment ? { author: lastComment.author, at: lastComment.at } : null,
      })),
      friction: {
        open: start.friction.open,
        ...(start.friction.unreadable ? { unreadable: start.friction.unreadable } : {}),
      },
    };
    return ok(payload, primeLine(start));
  }),
);

server.registerTool(
  "vault_get_protocol",
  {
    title: "Read the vault's rules for agents",
    description: `Return the text of PROTOCOL.md at the top of the vault: this vault's own rules for agents, such as how to claim, comment and hand off. It reads only that file, from disk on each call, and writes nothing.

Args: none

Returns: the file's exact text and nothing else. When the vault has no PROTOCOL.md, or it is empty, a sentence saying so (not an error). When the file is there but cannot be read as UTF-8 text, an error with the reason.

Use when: you are about to write to this vault for the first time and its rules are not already in the conversation.
Don't use when: you have already read PROTOCOL.md.`,
    inputSchema: strictArgs({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async () => {
    // Not through ok(), on purpose. ok() cuts its text at CHARACTER_LIMIT, so
    // long rules would lose their end, and it adds structuredContent, which
    // Claude Code shows the model instead of the text. One text block is the
    // only shape that delivers the file as written.
    const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
    let text: string | undefined;
    try {
      text = readProtocol();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new VaultError(
        `This vault has a PROTOCOL.md, but it could not be read, so its rules for agents are unknown. ${PROTOCOL_PATH}: ${reason}`,
      );
    }
    if (text === undefined) {
      return reply(`This vault has no PROTOCOL.md (looked for ${PROTOCOL_PATH}), so it sets no rules of its own for agents.`);
    }
    if (!text.trim()) {
      return reply(`This vault's PROTOCOL.md is empty (${PROTOCOL_PATH}), so it sets no rules of its own for agents.`);
    }
    return reply(text);
  }),
);

/**
 * The one line vault_prime puts ahead of its JSON. It names every held key,
 * so a reply cut short by the character limit still says what you hold.
 */
function primeLine(start: Awaited<ReturnType<typeof sessionStart>>): string {
  const mine = start.held.filter((h) => h.match === "exact");
  const others = start.held.filter((h) => h.match === "role");
  const parts = [
    mine.length
      ? `You hold ${mine.map((h) => `${h.item.key} (${h.item.status})`).join(", ")}.`
      : "You hold nothing.",
    ...(others.length
      ? [`Other copies of your role hold ${others.map((h) => h.item.key).join(", ")} (not yours to resume).`]
      : []),
    start.ready.total
      ? `${start.ready.total} ready, first ${start.ready.items[0].key}.`
      : "Nothing ready.",
    `${start.needsUser.length} waiting on the user.`,
    reviewRequestsLine(start.reviewRequests.map((r) => r.item.key)),
    `${start.friction.open} friction note${start.friction.open === 1 ? "" : "s"} on the scratch pad.`,
  ];
  return parts.join(" ");
}

/** How many review-request keys primeLine names before it says "+N more". */
const PRIME_LINE_REVIEW_KEYS = 5;

/**
 * primeLine's sentence about review requests. It names the keys, so a
 * truncated reply still says them, but at most five, so a backlog of
 * requests cannot swallow the one-line summary.
 */
function reviewRequestsLine(keys: string[]): string {
  if (!keys.length) return "No review requests from other projects.";
  const named = keys.slice(0, PRIME_LINE_REVIEW_KEYS).join(", ");
  const more = keys.length - PRIME_LINE_REVIEW_KEYS;
  return `${keys.length} review request${keys.length === 1 ? "" : "s"} from other projects: ${named}${more > 0 ? ` +${more} more` : ""}.`;
}

server.registerTool(
  "vault_get_agenda",
  {
    title: "Get the agenda",
    description: `Answer "what needs my attention" for a time window.

Returns up to three sections, each tagged with 'kind':
  - overdue:   past its due date and still open. Always first when present.
  - due:       has a due date landing inside the window.
  - recurring: no due date in the window, but its cadence comes round inside it.

'due' and 'recurring' are separate because recurring work has no deadline —
reporting them as one list implies the recurring items are due, which they are
not. An item that is both due and recurring appears only under 'due'.

'recurring' leaves out anything already ticked for the period in question, so
the section is what is still owed rather than everything on a cadence. A daily
item ticked today is gone from 'today' but still listed for 'week', because it
comes round again inside that window.

Args:
  - scope (default 'today'), one of:
      today       just the reference date
      week        the calendar week containing it, Monday to Sunday
      nextWeek    the following Monday to Sunday
      twoWeeks    this week and next as one window, Monday to the Sunday after
      month       the calendar month containing the reference date
      next30Days  rolling: the reference date plus thirty days
  - reference (YYYY-MM-DD, optional): treat this as the current date

Returns: { sections: [{ kind, scope, from?, to?, bands?, count, items: [...] }] }

The 'due' section of a long scope also carries 'bands': [{ label, from, to }] —
'This week' / 'Next week' / 'Later' for next30Days, 'This week' / 'Rest of the
month' for month, 'This week' / 'Next week' for twoWeeks. They are ranges, not
copies of the items: 'items' is one flat list sorted by due date, and a band is
the slice of it falling inside that band's range. Use them when summarising a
long window — "three this week, two next week, eight later" is the shape of a
month; a flat list of thirteen is not.

'month' and 'next30Days' answer different questions and the gap is widest late
in the month: on the 28th, 'month' has three days left in it, while 'next30Days'
reaches well into the following month. Ask for 'month' when the user means the
calendar period ("what's left this month", a monthly rollup) and 'next30Days'
when they mean the horizon ("what's coming up", "anything in the next month").

Use when: "what's on for today", "what's due this week", "what's coming up next week", "the next couple of weeks", "give me a monthly status rollup", "what's on my plate for the next 30 days".`,
    inputSchema: strictArgs({
      scope: z.enum(AGENDA_SCOPES).default("today"),
      reference: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ scope, reference }) => {
    await loadVault();
    const sections = vault.agenda(scope, reference ?? todayIso());
    return ok({
      reference: reference ?? todayIso(),
      sections: sections.map((s) => ({
        kind: s.kind,
        scope: s.scope,
        from: s.from,
        to: s.to,
        // Ranges, not items. The section's `items` stay one flat list and a
        // band is the slice of them whose dueDate falls in its range, so
        // reporting the structure costs three short strings per band rather
        // than a second copy of the agenda.
        bands: s.bands,
        count: s.items.length,
        items: s.items.map(summarize),
      })),
    });
  }),
);

server.registerTool(
  "vault_list_projects",
  {
    title: "List projects",
    description: `List every project in the vault with its open item count.

Returned in manual order where one has been set with vault_reorder_project, alphabetically by key otherwise.

Deliberately unfiltered: a project with status 'archived' is hidden from the desktop app's sidebar but still listed here, because hiding is about that one window and must not narrow what you can see.

Returns: { projects: [{ key, name, status, category?, lead?, dueDate?, rank?, openItems }] }

Use when: you need a project key before creating an item, or want a portfolio-level view.`,
    inputSchema: strictArgs({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async () => {
    await loadVault();
    return ok({
      projects: vault.listProjects().map((p) => ({
        key: p.key,
        name: p.name,
        status: p.status,
        category: p.category,
        lead: p.lead,
        dueDate: p.dueDate,
        rank: p.rank,
        openItems: vault.listItems({ project: p.key, open: true, limit: 500 }).total,
      })),
    });
  }),
);

// ------------------------------------------------------------------ write

/**
 * Shared by vault_create_item and vault_scratch_promote, so a promote can never
 * accept a field a plain create would refuse, or the other way round.
 */
const CREATE_ITEM_ARGS = {
  project: projectKey,
  type: z.enum(ITEM_TYPES).default("task"),
  summary: z.string().min(1).max(255),
  description: z.string().default(""),
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  parent: itemKey.optional(),
  category: z.string().max(60).optional(),
  assignee: z.string().max(120).optional(),
  reporter: z.string().max(120).optional(),
  labels: z.array(z.string().max(60)).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cadence: z.enum(CADENCES).optional(),
  estimate: nonnegativeNumber().optional(),
  dependsOn: z.array(itemKey).optional(),
};

server.registerTool(
  "vault_create_item",
  {
    title: "Create a vault item",
    description: `Create a new epic, story, task, bug, or subtask. The vault assigns the key.

Args:
  - project (string, required): existing project key
  - type ('epic'|'story'|'task'|'bug'|'subtask', default 'task')
  - summary (string, required, max 255)
  - description (string, optional): markdown body
  - status (${STATUSES.join("|")}, default 'todo'): the status the item starts in. Any of them is a legal starting point, including in_review and done, which a transition from todo could not reach in one step. Use it for a record of work that already happened, or to keep a new item out of the ready set without a second call. Starting in in_progress dates it: startDate becomes today unless you pass one or the dueDate has already passed, the same rule as moving an item into in_progress.
  - priority (${PRIORITIES.join("|")}, default 'medium')
  - parent (string, optional): epic key for a story/task/bug, task key for a subtask
  - category, assignee (string, optional)
  - reporter (string, optional): who asked for the work. Set this whenever the request names one — "Priya asked for this", "requested by Sam", "raised by the vendor" all mean reporter. A name left in the description body cannot be filtered or read back.
  - labels (string[], optional)
  - startDate / dueDate (YYYY-MM-DD, optional)
  - cadence (${CADENCES.join("|")}, default 'none'): marks this as a recurring daily/weekly/monthly item
  - estimate (number, optional)
  - dependsOn (string[], optional): keys of items that must be done or disregarded before this one is ready (see vault_ready). Each must exist; a key in any project is fine. An ancestor of this item is refused, since it cannot close first.

Returns: { created: { key, type, status, assignee, labels, startDate?, dependsOn? } } — assignee is null when unset, startDate appears only when the item has one, and dependsOn only when it has any. The other fields you passed are not echoed; for the full item, call vault_get_item.

Hierarchy rules: epics take no parent; stories, tasks, and bugs may only be parented to an epic; subtasks must have a parent that is a story, task, or bug.

Error handling: returns a message naming the valid options if the project does not exist or the parent is the wrong type.`,
    inputSchema: strictArgs(CREATE_ITEM_ARGS),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async (args) => {
    const item = await withFreshVault(() => vault.createItem(args));
    return ok({ created: createdBrief(item) }, `Created ${item.key}.`);
  }),
);

server.registerTool(
  "vault_update_item",
  {
    title: "Update a vault item",
    description: `Change fields on an existing item. Only the fields you pass are touched.

Args:
  - key (string, required)
  - summary, description, category, assignee (string, optional)
  - reporter (string or null, optional): who asked for the work — "requested by", "asked for by", and "raised by" all mean this field. null clears it.
  - status (${STATUSES.join("|")}, optional)
  - priority (${PRIORITIES.join("|")}, optional)
  - parent (string or null, optional): null clears it
  - labels (string[], optional): replaces the whole list
  - addLabels (string[], optional): adds these to the labels the item has now, keeping the rest. One already there is left alone.
  - removeLabels (string[], optional): takes these out, keeping the rest. One the item does not have is ignored.
  - startDate / dueDate (YYYY-MM-DD or null, optional)
  - cadence, estimate (optional)
  - dependsOn (string[], optional): keys of items that must be done or disregarded before this one is ready (see vault_ready). Replaces the whole list; [] clears it.
  - addDependsOn / removeDependsOn (string[], optional): edit the list in place, like addLabels/removeLabels. Prefer these: two planners adding to one item's list cannot overwrite each other.
    A key added must name an existing item (any project), and may not be this item, one of its parents, or an item whose own dependencies lead back here; the error names the loop, e.g. "TV-5 -> TV-4 -> TV-5". A refused change writes nothing.
    Only the keys you add are checked; keys already on the item are kept as they are, even one vault_get_item shows as missing. removeDependsOn takes any text, so a malformed entry (say "acme-2") is removed by its exact text.

Returns: { updated: { key, status, assignee, labels, dependsOn?, changed: [field names] } } — assignee is null when unset. dependsOn is the item's list after the call, present whenever you passed dependsOn, addDependsOn or removeDependsOn: if it is absent, the server predates the field and dropped them. changed names the fields that differ from before the call, so it is [] for a patch that changed nothing, and it includes startDate when moving to in_progress stamped one. Other values are not echoed; for the full item, call vault_get_item.

To add or remove a label, use addLabels/removeLabels rather than reading the list and passing labels back: they apply to the item as it is on disk at the moment of the write, so a label someone else added since your read survives, even one added during the call. A process on an older build (0.11.0 or before) takes no write lock, and a write from one of those landing during the call is still last-write-wins. Passing labels together with addLabels or removeLabels is refused, and so is a label named in both addLabels and removeLabels. The same rules hold for dependsOn and addDependsOn/removeDependsOn.

Status moves are validated against the workflow. If a move is rejected the error names the statuses reachable from the current one. An item already pushed to Jira is flagged as drifted when its pushable content changes.

Setting status to 'in_progress' also sets startDate to today when the item has none — the same rule as vault_transition_item, since it is the same write path. Passing a startDate in the same call wins over the stamp.`,
    inputSchema: strictArgs({
      key: itemKey,
      summary: z.string().min(1).max(255).optional(),
      description: z.string().optional(),
      status: z.enum(STATUSES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      parent: itemKey.nullable().optional(),
      category: z.string().max(60).nullable().optional(),
      assignee: z.string().max(120).nullable().optional(),
      reporter: z.string().max(120).nullable().optional(),
      labels: z.array(z.string().max(60)).optional(),
      addLabels: z.array(z.string().max(60)).optional(),
      removeLabels: z.array(z.string().max(60)).optional(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      cadence: z.enum(CADENCES).optional(),
      estimate: nonnegativeNumber().nullable().optional(),
      dependsOn: z.array(itemKey).optional(),
      addDependsOn: z.array(itemKey).optional(),
      // Any text, not itemKey: a malformed entry a hand edit left on the item
      // (say "acme-2") has to be removable by exactly what it says.
      removeDependsOn: z.array(z.string().min(1)).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, ...patch }) => {
    const touchesDeps =
      patch.dependsOn !== undefined ||
      patch.addDependsOn !== undefined ||
      patch.removeDependsOn !== undefined;
    // addLabels/removeLabels resolve inside updateItem, after the reload, so
    // they apply to what is on disk now rather than what this process last saw.
    const { before, item } = await withFreshVault(async () => {
      // Taken after the reload, so it is the state updateItem works from.
      const before = structuredClone(vault.getItem(key));
      return { before, item: await vault.updateItem(key, patch) };
    });
    const changed = changedFields(before, item);
    // Echoed only when asked about, so the reply stays brief otherwise. Its
    // presence is the caller's proof the server knew the field: an older one
    // strips the arguments and answers success with changed: [].
    return ok(
      { updated: { ...brief(item), ...(touchesDeps ? { dependsOn: item.dependsOn } : {}), changed } },
      `Updated ${item.key}: ${changed.length ? changed.join(", ") : "nothing changed"}.`,
    );
  }),
);

server.registerTool(
  "vault_transition_item",
  {
    title: "Move an item to a new status",
    description: `Shorthand for the most common update: moving an item through the workflow.

'done' and 'disregard' are both closed states and both drop out of the agenda
and out of open-only listings. They are not interchangeable: 'done' means the
work happened, 'disregard' means it was decided against and will not happen.
Pick the one the user actually said; do not disregard something on their behalf.

If the item has a cadence, use vault_tick_item instead. 'done' retires a
recurring item for good rather than completing this turn of it.

Moving into 'in_progress' sets startDate to today if the item has none, so you
do not need to pass one — it comes back in the response. An item that already
has a startDate keeps it, and one whose dueDate has already passed is left
alone rather than failing the move.

To take an item to work on, use vault_claim instead: it sets the assignee and
moves to 'in_progress' in one call, and refuses if someone else holds it.

Args:
  - key (string, required)
  - status (${STATUSES.join("|")}, required)
  - expectedStatus (same values, optional): the status you last read. If the item has any other by now, the new one included, the move is refused, nothing is written, and the error names the current status. Checked under the vault's write lock.

Returns: { updated: { key, status, assignee, ... } } — assignee is null when unset.

Use when: "mark ACME-12 done", "I've started on the vendor task", "we're not doing ACME-4".`,
    inputSchema: strictArgs({
      key: itemKey,
      status: z.enum(STATUSES),
      expectedStatus: z.enum(STATUSES).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, status, expectedStatus }) => {
    const item = await withFreshVault(() => vault.transition(key, status, { expectedStatus }));
    return ok(
      { updated: { ...summarize(item), assignee: brief(item).assignee } },
      `${item.key} is now ${item.status}.`,
    );
  }),
);

server.registerTool(
  "vault_claim",
  {
    title: "Claim an item to work on",
    description: `Take a 'todo' item for an agent: set its assignee and move it to 'in_progress' in one call, and get back what a claim check needs.

Refuses, with the reason, when the item is already assigned to someone else (the error names the holder) or when it is not 'todo' (the error names its status; blocked, in_review, done and disregard items cannot be claimed). Take a refusal as a lost race and pick other work.

A 'todo' item already assigned to the same agent is claimed normally. Claiming again an item the same agent already holds in 'in_progress' succeeds without writing anything and reports alreadyHeld: true, so a caller unsure whether its claim landed can simply call again.

Moving to 'in_progress' stamps startDate to today if the item has none, as vault_transition_item does.

The check and the write run under the vault's write lock, on the item as it is on disk, so of two servers claiming one item at once the second is refused. A process on an older build (0.11.0 or before) takes no lock, and against one of those the later write still wins. It does not check blocked-by links; whether an item is ready is a separate question.

Args:
  - key (string, required)
  - agent (string, required, max 120): the name to claim it under; becomes the assignee

Returns: { claimed: { key, status, assignee, labels, startDate?, alreadyHeld } }

Use when: an agent is starting work on an item and needs to own it.`,
    inputSchema: strictArgs({ key: itemKey, agent: z.string().min(1).max(120) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, agent }) => {
    const { item, alreadyHeld } = await withFreshVault(() => vault.claim(key, agent));
    return ok(
      {
        claimed: {
          ...brief(item),
          ...(item.startDate ? { startDate: item.startDate } : {}),
          alreadyHeld,
        },
      },
      alreadyHeld
        ? `${item.key} is already held by ${item.assignee}; still ${item.status}.`
        : `${item.key} claimed by ${item.assignee}; now ${item.status}.`,
    );
  }),
);

server.registerTool(
  "vault_tick_item",
  {
    title: "Log a recurring item as done for this period",
    description: `Record that a recurring item (one with a cadence) was done, without closing it.

Use this instead of vault_transition_item for anything with a cadence. Marking a
recurring item 'done' retires it permanently — it drops out of the agenda and
never comes back, which is almost never what someone means by "I did my daily
standup". A tick records the completion and lets the item return when its
cadence next comes round.

The item's status is left exactly as it was. Reserve 'done' for a recurring item
the user has actually stopped doing, e.g. "I've quit the daily standup".

Ticking the same date twice is a no-op, not an error.

Args:
  - key (string, required)
  - on (YYYY-MM-DD, optional): defaults to today. Use it to backfill a day that was missed.
  - undo (boolean, optional): remove that date's completion instead of adding it.

Returns: { ticked: { key, cadence, completions, tickedThisPeriod, ..., date, recorded } }
  - completions: only the last five, so an older date is not in it even when it is recorded.
  - date: the day this call was about.
  - recorded: whether the item has a completion for date now: true after a tick, false after an undo, whether or not this call changed anything. If it is missing, the server predates it; the tick did not fail.

Use when: "I did the daily review", "log my weekly report as done", "tick off ACME-3",
"I forgot to mark yesterday's run".`,
    inputSchema: strictArgs({
      key: itemKey,
      on: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a plain calendar date, e.g. 2026-08-14")
        .optional(),
      undo: z.boolean().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, on, undo }) => {
    const date = on ?? todayIso();
    const { hadIt, item } = await withFreshVault(async () => {
      // Another process can still change this before the write, so only the
      // undo's sentence depends on it. The payload is read off the write, and
      // an item that is not loaded is left for the write to refuse.
      const hadIt = vault.hasItem(key) && vault.getItem(key).completions.includes(date);
      return { hadIt, item: await (undo ? vault.untickItem(key, date) : vault.tickItem(key, date)) };
    });
    const undone = hadIt
      ? `Removed ${item.key}'s completion for ${date}.`
      : `${item.key} has no completion for ${date}.`;
    const returns = isClosed(item.status) ? "" : `; it returns when the ${item.cadence} cadence comes round`;
    return ok(
      { ticked: { ...summarize(item), date, recorded: item.completions.includes(date) } },
      undo ? undone : `${item.key} logged as done for ${date}. Status is still ${item.status}${returns}.`,
    );
  }),
);

server.registerTool(
  "vault_add_comment",
  {
    title: "Comment on an item",
    description: `Append a timestamped comment. Comments are the running log of what happened, distinct from the description, which is what the work is.

Pass key for one item, or keys for the same comment on several items (say every item a release shipped). Use one form or the other, not both.

Args:
  - key (string): one item
  - keys (string[], 1-${BULK_MAX}): several items, commented on in one commit; a key named twice gets one comment
  - body (string, required)
  - author (string, default 'me')

Returns: { key, commentCount } for key; { commented, items: [{ key, commentCount }] } for keys

All or nothing: if any key does not exist, no item is commented on and the error lists the unknown keys. A comment cannot be removed, so check the keys before a large call.`,
    inputSchema: strictArgs({
      key: itemKey.optional(),
      keys: z.array(itemKey).min(1).max(BULK_MAX).optional(),
      body: z.string().min(1),
      author: z.string().default("me"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ key, keys, body, author }) => {
    if ((key === undefined) === (keys === undefined)) {
      throw new VaultError("Pass key for one item or keys for several, not both and not neither.");
    }
    if (key !== undefined) {
      const item = await withFreshVault(() => vault.addComment(key, body, author));
      return ok({ key: item.key, commentCount: item.comments.length }, `Comment added to ${item.key}.`);
    }
    const items = await withFreshVault(() => vault.addComments(keys!, body, author));
    return ok(
      {
        commented: items.length,
        items: items.map((i) => ({ key: i.key, commentCount: i.comments.length })),
      },
      `Comment added to ${items.length} item${items.length === 1 ? "" : "s"}: ${items.map((i) => i.key).join(", ")}.`,
    );
  }),
);

server.registerTool(
  "vault_link_item",
  {
    title: "Link content to an item",
    description: `Attach a reference to an item. This is how arbitrary content gets associated with a task.

Args:
  - key (string, required)
  - type ('url'|'file'|'folder'|'item'|'outlook'|'note', required)
      url     — a web address; also the right type for a cloud share link (OneDrive, SharePoint, Google Drive, Dropbox) — record the share URL here rather than writing it into the item's description, since only a link reaches the detail panel's link rows and the Jira push's link handling, and only a link can be queried
      file    — an absolute path to a file left where it lives
      folder  — an absolute path to a directory
      item    — another vault item key, creating a two-way relationship
      outlook — an Outlook deep link or message id
      note    — free text
  - target (string)
  - label (string, optional)
  - targets ([{ type, target, label? }], 1-${BULK_MAX}): several links at once, each with its own type and label, stored in one commit

Pass type and target (and label) for one link, or targets for several. Use one form or the other, not both.

Returns: { key, added, skipped, linkCount, results: [{ type, target, label?, added }] }
  added and skipped are counts; linkCount is how many links the item now has; results has one entry per link you passed, in order, with added false for one that was already there. Call vault_get_item to see the item's whole links list.

A link is identified by type, target and label together, so one item can carry several links to the same target under different labels (say both 'discovered-from' and 'blocked-by' the same item). Repeating a link that already exists with the same label stores nothing and counts as skipped.

Links of type 'item' are validated against the vault and produce backlinks on the other item. All or nothing: if any 'item' target does not exist, no link is added and the error lists the missing keys.

To change a link's label, use vault_relabel_link; removing and re-adding loses its date and position.`,
    inputSchema: strictArgs({
      key: itemKey,
      type: linkType.optional(),
      target: z.string().min(1).optional(),
      label: z.string().max(200).optional(),
      targets: z
        .array(
          strictArgs({
            type: linkType,
            target: z.string().min(1),
            label: z.string().max(200).optional(),
          }),
        )
        .min(1)
        .max(BULK_MAX)
        .optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, type, target, label, targets }) => {
    const single = type !== undefined || target !== undefined || label !== undefined;
    if (single === (targets !== undefined)) {
      throw new VaultError(
        "Pass type and target for one link or targets for several, not both and not neither.",
      );
    }
    if (single && (type === undefined || target === undefined)) {
      throw new VaultError("A single link needs both type and target.");
    }
    const links = targets ?? [{ type: type!, target: target!, label }];
    const { item, results } = await withFreshVault(() => vault.addLinks(key, links));
    const added = results.filter((r) => r.added).length;
    const skipped = results.length - added;
    const describe = (r: { type: string; target: string; label?: string }) =>
      `${r.type} ${r.target}${r.label ? ` labelled "${r.label}"` : ""}`;

    let text: string;
    if (single) {
      const labelled = label ? ` labelled "${label}"` : "";
      text = added
        ? `Linked ${type}${labelled} to ${item.key}.`
        : `${item.key} already has that ${type} link${labelled}; nothing was added.`;
    } else {
      const already = results.filter((r) => !r.added).map(describe);
      text =
        `Linked ${added} of ${results.length} to ${item.key}.` +
        (already.length ? ` ${already.length} already there: ${already.join("; ")}.` : "");
    }
    return ok({ key: item.key, added, skipped, linkCount: item.links.length, results }, text);
  }),
);

server.registerTool(
  "vault_unlink_item",
  {
    title: "Remove a link from an item",
    description: `Remove a link previously added with vault_link_item. This is the undo for that tool.

Args:
  - key (string, required)
  - type ('url'|'file'|'folder'|'item'|'outlook'|'note', required): which link to remove
  - target (string, required): must match the recorded target exactly
  - label (string, optional): which of several links to this target to remove; "" names the unlabelled one

Returns: { key, removed, linkCount } — how many links went, and how many the item has left. Call vault_get_item to see them.

Both type and target are required because two links may share a target under different types; only the one you name is removed. One type and target can also carry several labels (say 'discovered-from' and 'blocked-by' to the same item). If more than one matches and no label is given, nothing is removed and the error lists the labels to choose from. Call vault_get_item first if you are unsure of the exact target string.

Removing an 'item' link removes the backlink on the other item with it. A file attached with copy: false is recorded as a 'file' link and can be removed this way; a copied attachment cannot be removed at all.

To change a link's label, use vault_relabel_link; removing and re-adding loses its date and position.`,
    inputSchema: strictArgs({
      key: itemKey,
      type: z.enum(["url", "file", "folder", "item", "outlook", "note"]),
      target: z.string().min(1),
      label: z.string().max(200).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, type, target, label }) => {
    const { item, removed } = await withFreshVault(async () => {
      const before = vault.getItem(key).links.length;
      const item = await vault.removeLink(key, target, type, label);
      return { item, removed: before - item.links.length };
    });
    const labelled = label === undefined ? "" : label === "" ? " without a label" : ` labelled "${label}"`;
    return ok(
      { key: item.key, removed, linkCount: item.links.length },
      `Removed ${type} link${labelled} from ${item.key}.`,
    );
  }),
);

server.registerTool(
  "vault_relabel_link",
  {
    title: "Change a link's label",
    description: `Change the label of one link on an item, in place. The link keeps the date it was added, its position in the item's list, and anything else stored on it; only the label changes. Removing the link and adding it again would lose the date and move it to the end.

Args:
  - key (string, required)
  - type ('url'|'file'|'folder'|'item'|'outlook'|'note', required): the link's type
  - target (string, required): must match the recorded target exactly
  - label (string, optional): the link's current label, to pick one of several links with this type and target; "" names the unlabelled one
  - newLabel (string, required, max 200): the label it should have; "" removes the label

Returns: { key, changed, link: { type, target, label? } }
  changed is false when the link already had newLabel, and nothing is written. link is the link as it now stands.

If more than one link has this type and target and no label is given, nothing changes and the error lists the labels to choose from. A newLabel that another link with the same type and target already carries is refused, since a link is identified by type, target and label together. Relabelling a link on an item already pushed to Jira marks it drifted, as any link change does.

Use when: a link was filed under the wrong label ('blocked-by' that should be 'discovered-from', a 'PR #12' that should be 'PR #13').`,
    inputSchema: strictArgs({
      key: itemKey,
      type: linkType,
      target: z.string().min(1),
      label: z.string().max(200).optional(),
      newLabel: z.string().max(200),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, type, target, label, newLabel }) => {
    const { item, changed } = await withFreshVault(() =>
      vault.relabelLink(key, { type, target, label, newLabel }),
    );
    const link = { type, target, ...(newLabel !== "" ? { label: newLabel } : {}) };
    const now = newLabel === "" ? "without a label" : `labelled "${newLabel}"`;
    return ok(
      { key: item.key, changed, link },
      changed
        ? `Relabelled the ${type} link to ${target} on ${item.key}; it is now ${now}.`
        : `The ${type} link to ${target} on ${item.key} is already ${now}; nothing was changed.`,
    );
  }),
);

server.registerTool(
  "vault_attach_file",
  {
    title: "Attach a file to an item",
    description: `Attach a file from disk.

Args:
  - key (string, required)
  - sourcePath (string, required): absolute path to an existing file
  - copy (boolean, default true): true copies the file into the vault under attachments/<key>/ so it is versioned alongside the item; false records a pointer to where it already lives, which is what you want for large files, files on a network share, or files inside a synced cloud folder (a path under OneDrive, OneDrive - <Company>, Dropbox, or a Google Drive letter) — copying a synced file makes a second copy that immediately begins diverging from the one other people are editing
  - title (string, optional)

Returns: { key, attachments: [...] }

Error handling: returns a message naming the path if the file does not exist or is a directory.`,
    inputSchema: strictArgs({
      key: itemKey,
      sourcePath: z.string().min(1),
      copy: z.boolean().default(true),
      title: z.string().max(200).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ key, sourcePath, copy, title }) => {
    const item = await withFreshVault(() => vault.addAttachment(key, sourcePath, { copy, title }));
    return ok(
      { key: item.key, attachments: item.attachments, links: item.links.filter((l) => l.type === "file") },
      `Attached to ${item.key}.`,
    );
  }),
);

server.registerTool(
  "vault_create_project",
  {
    title: "Create a project",
    description: `Create a new project. Items cannot exist without one.

Args:
  - key (string, required): 2-10 uppercase letters/digits, e.g. "ACME". Becomes the item key prefix and cannot be changed later.
  - name (string, required)
  - description (string, optional)
  - category, lead (string, optional)
  - startDate / dueDate (YYYY-MM-DD, optional)
  - jiraProjectKey (string, optional): where this project's items would land in Jira

Returns: { created: { key, name, ... } }`,
    inputSchema: strictArgs({
      key: projectKey,
      name: z.string().min(1).max(200),
      description: z.string().optional(),
      category: z.string().max(60).optional(),
      lead: z.string().max(120).optional(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      jiraProjectKey: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async (args) => {
    const project = await withFreshVault(() => vault.createProject(args));
    return ok({ created: project }, `Created project ${project.key}.`);
  }),
);

server.registerTool(
  "vault_update_project",
  {
    title: "Update a project",
    description: `Change a project's fields. Not its key — that re-keys every item in it, so use vault_rename_project.

Args (all optional; pass null to clear a field):
  - key (string, required): the project to update
  - name, description, category, lead (string)
  - startDate / dueDate (YYYY-MM-DD)
  - status ('active'|'on_hold'|'complete')
  - jiraProjectKey (string): target project in Jira

'archived' is rejected here on purpose: it is what hides a project from the desktop app, and hiding refuses while the project still holds open work. Use vault_hide_project so that check runs.

Returns: { updated: { key, name, status, ... } }`,
    inputSchema: strictArgs({
      key: projectKey,
      name: z.string().min(1).max(200).optional(),
      description: z.string().optional(),
      category: z.string().max(60).nullable().optional(),
      lead: z.string().max(120).nullable().optional(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      status: z.enum(["active", "on_hold", "complete", "archived"]).optional(),
      jiraProjectKey: z.string().nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, ...patch }) => {
    const project = await withFreshVault(() => vault.updateProject(key, patch));
    return ok({ updated: project }, `Updated project ${project.key}.`);
  }),
);

server.registerTool(
  "vault_rename_project",
  {
    title: "Rename a project key",
    description: `Change a project's key, re-keying every item in it: ACME-42 becomes NEW-42.

This is the one operation that changes item keys, which are otherwise issued once and never reused. Item numbers and every item's stable 'id' are preserved, and sync.jiraKey is untouched. Anything OUTSIDE the vault that quoted an old key — an email, a Jira issue, a document — will not be updated. Say so when reporting the result.

The old key's numbers stay used: a project created under it later starts after them, not at 1. Renaming back gives the items their old keys again. Renaming onto a key that another project has used can give an item a key that project already issued.

Refused, with nothing changed, while the project has an item file that cannot be read, a second file for one of its items, or a second file for another item that refers to one of them, or while .counters.json is unreadable or damaged. The error names the files, at most ten; fix those first.

Args:
  - from (string, required): current project key
  - to (string, required): new key, 2-10 uppercase letters/digits

Returns: { project, rekeyed: <count>, passedOver? }
  - passedOver: item files elsewhere that cannot be read and may still name an old key. Tell the user.

Use when: the user explicitly asks to rename or re-key a project.
Don't use when: they only want to change the display name — that is vault_update_project with 'name'.`,
    inputSchema: strictArgs({ from: projectKey, to: projectKey }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ from, to }) => {
    return await withFreshVault(async () => {
      const count = vault.listItems({ project: from, limit: 500 }).total;
      let passedOver: string[] | undefined;
      const project = await vault.renameProject(from, to, { onPassedOver: (files) => (passedOver = files) });
      return ok(
        { project, rekeyed: count, ...(passedOver ? { passedOver } : {}) },
        `Renamed ${from} to ${to}, re-keying ${count} item(s). References outside the vault still say ${from}-.` +
          (passedOver ? ` ${OLD_KEYS_NOTE}` : ""),
      );
    });
  }),
);

server.registerTool(
  "vault_move_item_to_project",
  {
    title: "Move an item to another project",
    description: `Move an item, and everything beneath it, into a different project. Like Jira's Move, the items get fresh keys in the target project, because a key belongs to a project.

The whole subtree moves together. Each item keeps its stable 'id', so only the human-facing keys change.

If the item's parent stays behind in the old project, the parent link is dropped and reported — pass 'parent' to attach it to something in the target instead. A subtask cannot lose its parent, so moving one requires 'parent'.

Args:
  - key (string, required): the item to move
  - targetProject (string, required)
  - parent (string, optional): new parent in the target project; null to detach

Refused, with nothing changed, while a file that cannot be read could be an item beneath this one, or a second file holds one of the items being moved, or holds another item and refers to one of them. The error names the files, at most ten; fix those first.

Returns: { rekeyed: [{ from, to }], parentDropped?, passedOver? }
  - passedOver: other item files that cannot be read and may still name an old key. Tell the user.`,
    inputSchema: strictArgs({
      key: itemKey,
      targetProject: projectKey,
      parent: itemKey.nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ key, targetProject, parent }) => {
    const result = await withFreshVault(() =>
      vault.moveItemsToProject(key, targetProject, { parent }),
    );
    const moved = result.rekeyed.find((r) => r.from === key);
    return ok(
      result,
      `Moved ${key} to ${targetProject} as ${moved?.to}` +
        (result.rekeyed.length > 1 ? ` with ${result.rekeyed.length - 1} descendant(s).` : ".") +
        (result.parentDropped ? ` Parent ${result.parentDropped} stayed behind, link dropped.` : "") +
        (result.passedOver ? ` ${OLD_KEYS_NOTE}` : ""),
    );
  }),
);

server.registerTool(
  "vault_reorder_project",
  {
    title: "Reorder the project list",
    description: `Set a project's manual position in the project list — the order vault_list_projects returns, and what a sidebar would show.

This reorders PROJECTS. To move work between projects, use vault_move_item_to_project. To reorder items inside a project, use vault_move_item.

Positions are list positions, not rank numbers: name the neighbours it should land between. One side is enough — 'before' means IMMEDIATELY before that project. Naming neither sends it to the end.

Projects with no manual position sort alphabetically after ranked ones, so a vault where nothing has been reordered reads as it always did.

Args:
  - key (string, required)
  - after (string, optional): the project it should follow
  - before (string, optional): the project it should precede

Returns: { key, rank, order: [<keys in the new order>] }`,
    inputSchema: strictArgs({ key: projectKey, after: projectKey.optional(), before: projectKey.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, after, before }) => {
    return await withFreshVault(async () => {
      const project = await vault.moveProject(key, { after, before });
      const order = vault.listProjects().map((p) => p.key);
      return ok(
        { key: project.key, rank: project.rank, order },
        `${project.key} repositioned. Order is now ${order.join(", ")}.`,
      );
    });
  }),
);

server.registerTool(
  "vault_hide_project",
  {
    title: "Hide a project",
    description: `Take a project out of the desktop app's sidebar, without deleting anything.

This is NOT a delete. The project file, its items, and its history all stay exactly where they are, and vault_list_projects keeps returning it — hiding is a decision about one window, so it must not change what you can see. It is stored as status 'archived'.

Refuses while the project still holds items that are not done or disregarded, and the error names them. That refusal is the point: hiding pulls every one of the project's items out of the app's views, so live work would go quiet rather than get finished. Report the named items rather than looking for a way round.

Also refuses while the project has an item file that cannot be read, unless the file still says the item is closed. The error names the files, at most ten; fix those first.

Args:
  - key (string, required)

Returns: { project, passedOver? }
  - passedOver: item files that cannot be read and do not show which project they are in, so any may be open work in this one. Tell the user.

Use when: the user wants a finished or dormant project out of the way.
Don't use when: they want it gone — that is vault_delete_project, which is recoverable from .trash.`,
    inputSchema: strictArgs({ key: projectKey }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key }) => {
    let passedOver: string[] | undefined;
    const project = await withFreshVault(() =>
      vault.hideProject(key, { onPassedOver: (files) => (passedOver = files) }),
    );
    return ok(
      { project, ...(passedOver ? { passedOver } : {}) },
      `Hid project ${project.key}. Nothing was deleted — it is still in vault_list_projects, ` +
        `and vault_unhide_project puts it back in the sidebar.` +
        (passedOver ? " Some item files could not be read and may be open work in it: see passedOver." : ""),
    );
  }),
);

server.registerTool(
  "vault_unhide_project",
  {
    title: "Unhide a project",
    description: `Put a hidden project back in the desktop app's sidebar. No preconditions.

It comes back 'active' even if it was 'on_hold' or 'complete' before it was hidden — status is the only field that held that, and hiding overwrote it. Say so if the user cared about the old value.

Args:
  - key (string, required)

Returns: { project }`,
    inputSchema: strictArgs({ key: projectKey }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key }) => {
    const project = await withFreshVault(() => vault.unhideProject(key));
    return ok({ project }, `Project ${project.key} is visible again, with status ${project.status}.`);
  }),
);

// -------------------------------------------------------------- destructive

server.registerTool(
  "vault_delete_item",
  {
    title: "Delete an item (recoverable)",
    description: `Move an item to the vault's .trash/ folder. The file is NOT destroyed and vault_restore_item brings it back, so this is recoverable without relying on git.

Refuses when the item has children, rather than orphaning them — the error lists them. Pass cascade to trash the whole subtree together.

Also refuses, with cascade or without, while an item file that cannot be read could be a child of an item being trashed. The error names the files, at most ten; fix those first. The same goes when the file named for an item being trashed cannot be read or holds another item; the error names that file.

Items elsewhere that link to this one are reported in danglingBacklinks. Their links are left alone rather than silently edited; mention them when reporting the result.

The key is never reissued, even though items/ no longer contains it.

Args:
  - key (string, required)
  - cascade (boolean, default false): also trash everything beneath it

Returns: { trashed: [{ key, trashedTo, attachmentsTrashedTo?, danglingBacklinks }], passedOver? }
  - passedOver: other item files that cannot be read and may be a child of what was trashed. Tell the user.

Use when: the user asks to delete, remove, or drop an item.`,
    inputSchema: strictArgs({ key: itemKey, cascade: z.boolean().default(false) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ key, cascade }) => {
    let passedOver: string[] | undefined;
    const trashed = await withFreshVault(() =>
      vault.deleteItem(key, { cascade, onPassedOver: (files) => (passedOver = files) }),
    );
    const dangling = trashed.flatMap((t) => t.danglingBacklinks);
    return ok(
      { trashed, ...(passedOver ? { passedOver } : {}) },
      `Trashed ${trashed.map((t) => t.key).join(", ")}. Recoverable with vault_restore_item.` +
        (dangling.length ? ` Still linking to it: ${[...new Set(dangling)].join(", ")}.` : "") +
        (passedOver ? " Some item files could not be read and may be a child of it: see passedOver." : ""),
    );
  }),
);

server.registerTool(
  "vault_delete_project",
  {
    title: "Delete a project (recoverable)",
    description: `Move a project to .trash/projects/. Recoverable with vault_restore_project.

Refuses while the project still holds items, rather than trashing work by implication. Pass cascade to trash the project and every item in it; each item becomes its own trash entry so they can be restored individually.

Also refuses, with cascade or without, while the project has an item file that cannot be read, or a second file for one of its items. The error names the files, at most ten; fix those first.

Args:
  - key (string, required)
  - cascade (boolean, default false)

Returns: { key, trashedTo, items: [{ key, trashedTo }], passedOver? }
  - passedOver: item files that cannot be read and do not show which project they are in, so any may have been in this one. Tell the user.

Use when: the user asks to delete a project. Confirm the cascade with them first if it holds items — the refusal exists so that choice is theirs.`,
    inputSchema: strictArgs({ key: projectKey, cascade: z.boolean().default(false) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ key, cascade }) => {
    const result = await withFreshVault(() => vault.deleteProject(key, { cascade }));
    return ok(
      result,
      `Trashed project ${result.key}` +
        (result.items.length ? ` and ${result.items.length} item(s).` : ".") +
        " Recoverable with vault_restore_project." +
        (result.passedOver ? " Some item files could not be read and may have been in it: see passedOver." : ""),
    );
  }),
);

server.registerTool(
  "vault_list_trash",
  {
    title: "List the trash",
    description: `What is recoverable, most recently trashed first.

Args:
  - projects (boolean, default false): list trashed projects instead of items
  - scratch (boolean, default false): list trashed scratch notes instead of items

Returns: { entries: [{ file, key, trashedAt, summary?, hasAttachments }] }, or for scratch { entries: [{ file, id, trashedAt, preview? }] }

Pass 'file' to vault_restore_item, vault_restore_project or vault_scratch_restore.`,
    inputSchema: strictArgs({ projects: z.boolean().default(false), scratch: z.boolean().default(false) }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ projects, scratch }) => {
    if (projects && scratch) throw new VaultError("Pass projects or scratch, not both");
    await loadVault();
    if (scratch) {
      const entries = await vault.listTrashedScratch();
      return ok({ entries }, `${entries.length} recoverable scratch note(s).`);
    }
    const entries = projects ? await vault.listTrashedProjects() : await vault.listTrash();
    return ok({ entries }, `${entries.length} recoverable ${projects ? "project" : "item"}(s).`);
  }),
);

server.registerTool(
  "vault_restore_item",
  {
    title: "Restore a trashed item",
    description: `Bring an item back from .trash/, along with any attachments trashed with it.

Takes the 'file' from vault_list_trash — a bare filename, not a path.

Fails when the key has since been reissued, or when the item's parent is itself still in the trash; restore the parent first.

Args:
  - file (string, required)

Returns: { restored: { key, summary, status, assignee, labels } } — assignee is null when unset. For the full item, call vault_get_item.`,
    inputSchema: strictArgs({ file: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ file }) => {
    const item = await withFreshVault(() => vault.restoreItem(file));
    const { key, ...rest } = brief(item);
    return ok({ restored: { key, summary: item.summary, ...rest } }, `Restored ${item.key}: ${item.summary}`);
  }),
);

server.registerTool(
  "vault_restore_project",
  {
    title: "Restore a trashed project",
    description: `Bring a project back from .trash/projects/.

Its items stay in the trash — restore them separately with vault_restore_item, so a project can return without everything that was once in it.

Args:
  - file (string, required): from vault_list_trash with projects: true

Returns: { restored: { key, name, ... } }`,
    inputSchema: strictArgs({ file: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ file }) => {
    const project = await withFreshVault(() => vault.restoreProject(file));
    return ok(
      { restored: project },
      `Restored project ${project.key}. Its items are still in the trash.`,
    );
  }),
);

server.registerTool(
  "vault_move_item",
  {
    title: "Reorder an item by hand",
    description: `Set an item's manual position within its project — the order a board column shows.

To read this order back, call vault_list_items with sort: 'rank' (and the item's project). vault_ready, vault_prime and the default vault_list_items listing use work order and ignore it.

Positions are list positions, not rank numbers: give the neighbours it should land between. Naming one side is enough — 'before' means IMMEDIATELY before that item. Naming neither sends it to the end.

Ranks are per project, so both neighbours must be in the same project as the item. If you name both, 'before' must come after 'after' in rank order, or the move is refused and nothing is written.

Closed items (done or disregard) are always listed after open ones. So an open item placed next to a closed one, or a closed one next to an open one, is not beside it yet: it takes that place once its status changes to match, and until then its place among the items of its own kind may change too. If both neighbours are named and only one of them is closed, the one that matches the item decides: a closed item goes next to the closed one, an open item next to the open one.

Args:
  - key (string, required)
  - after (string, optional): the item it should follow
  - before (string, optional): the item it should precede
  - expectedStatus, expectedAfterStatus, expectedBeforeStatus (${STATUSES.join("|")}, optional): the status you last read for the item, for 'after' and for 'before'. If one of them has another by now, the move is refused, nothing is written, and the error names that item and its current status. Checked under the vault's write lock. One for a neighbour you did not name is refused. Leave it out for a neighbour whose status does not matter.

Returns: { key, rank }

Use when: the user asks to prioritise, reorder, or move something up or down a list.
Don't use when: they mean a different project — that is vault_move_item_to_project.`,
    inputSchema: strictArgs({
      key: itemKey,
      after: itemKey.optional(),
      before: itemKey.optional(),
      expectedStatus: z.enum(STATUSES).optional(),
      expectedAfterStatus: z.enum(STATUSES).optional(),
      expectedBeforeStatus: z.enum(STATUSES).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, after, before, ...expected }) => {
    const item = await withFreshVault(() => vault.moveItem(key, { after, before }, expected));
    return ok({ key: item.key, rank: item.rank }, `${item.key} repositioned.`);
  }),
);

// ----------------------------------------------------------------- scratch

const scratchId = z.string().regex(SCRATCH_ID_RE, "A scratch note id is a UUID, from vault_scratch_list");

server.registerTool(
  "vault_scratch_add",
  {
    title: "Add a scratch note",
    description: `Jot something onto the vault's scratch pad: a staging area for text that is not an item yet. A note has no key, project, type or due date, and nothing on the pad is ever pushed to Jira.

Args:
  - text (string, required): the note, kept as written (indentation included), up to ${SCRATCH_MAX_CHARS.toLocaleString("en")} characters

Returns: { added: { id, created, text } }

Use when: "put this on my scratch pad", "jot this down for later", "park this idea", a pasted snippet or link the user wants kept but has not decided what to do with.
Don't use when: the request already says what the work is and where it goes — create the item with vault_create_item. The pad is for when that decision has not been made, not a way to avoid asking.`,
    inputSchema: strictArgs({ text: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ text }) => {
    const note = await vault.addScratch(text);
    return ok({ added: note }, "Added to the scratch pad.");
  }),
);

server.registerTool(
  "vault_scratch_list",
  {
    title: "List scratch notes",
    description: `The notes on the scratch pad, newest first, with their full text.

Args:
  - limit (number, 1-200, default 50)

Returns: { total, count, notes: [{ id, created, text }], errors }

'errors' names note files that would not parse; they are skipped, not lost.

Use when: "what's on my scratch pad", or before vault_scratch_promote or vault_scratch_remove, which need a note's id.`,
    inputSchema: strictArgs({ limit: z.number().int().min(1).max(200).default(50) }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ limit }) => {
    const { notes, errors } = await vault.listScratch();
    const shown = notes.slice(0, limit);
    return ok(
      { total: notes.length, count: shown.length, notes: shown, errors },
      `${notes.length} note(s) on the scratch pad.`,
    );
  }),
);

server.registerTool(
  "vault_scratch_remove",
  {
    title: "Remove a scratch note (recoverable)",
    description: `Move a note to .trash/scratch/. Recoverable: vault_list_trash with scratch: true finds it, vault_scratch_restore brings it back.

Args:
  - id (string, required): from vault_scratch_list

Returns: { removed: { id, file, trashedTo } }

Use when: the user says a note is done with, not needed, or already dealt with.
Don't use when: the note is becoming an item — vault_scratch_promote does both in one step.`,
    inputSchema: strictArgs({ id: scratchId }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ id }) => {
    const removed = await vault.removeScratch(id);
    return ok({ removed }, "Removed from the scratch pad. Recoverable with vault_scratch_restore.");
  }),
);

server.registerTool(
  "vault_scratch_restore",
  {
    title: "Restore a trashed scratch note",
    description: `Put a removed note back on the scratch pad, unchanged.

Args:
  - file (string, required): from vault_list_trash with scratch: true — a bare filename, not a path

Returns: { restored: { id, created, text } }`,
    inputSchema: strictArgs({ file: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ file }) => {
    const note = await vault.restoreScratch(file);
    return ok({ restored: note }, "Restored to the scratch pad.");
  }),
);

server.registerTool(
  "vault_scratch_promote",
  {
    title: "Turn a scratch note into an item",
    description: `Create an item from a scratch note and take the note off the pad, as one write and one commit ("Promote scratch note to <KEY>"). Use this rather than vault_create_item followed by vault_scratch_remove, which is two commits and strands a duplicate if the second step fails.

The note's text is NOT copied into the item for you. Read it with vault_scratch_list, then write the summary (imperative, naming the outcome) and put whatever detail is worth keeping in description. Nothing about the pad is added to the item; the commit subject is the record of where it came from.

Args:
  - id (string, required): the note, from vault_scratch_list
  - keep (boolean, default false): create the item but leave the note on the pad, for "one thought, two items"
  - every argument vault_create_item takes: project and summary required, and the same hierarchy rules for parent

Returns: { created: { key, type, status, assignee, labels, startDate? } }, the same shape as vault_create_item. For the full item, call vault_get_item.

Errors: a create that fails validation changes nothing. An error beginning "Created <KEY>, but the note stayed on the scratch pad" means the item WAS created — do not retry; remove the note with vault_scratch_remove instead.

Use when: "turn my scratch notes into tickets", "make that note a task on ACME". Confirm the project and type with the user when the note does not make them obvious.`,
    inputSchema: strictArgs({ id: scratchId, keep: z.boolean().default(false), ...CREATE_ITEM_ARGS }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  guard(async ({ id, keep, ...input }) => {
    const item = await withFreshVault(() => vault.promoteScratch(id, input, { keep }));
    return ok(
      { created: createdBrief(item) },
      `Created ${item.key}${keep ? "; the note is still on the scratch pad." : " and took the note off the scratch pad."}`,
    );
  }),
);

// -------------------------------------------------------------------- jira

server.registerTool(
  "vault_plan_jira_push",
  {
    title: "Build a Jira push plan",
    description: `Produce a reviewable payload of what would be created in Jira. This tool does NOT contact Jira and sends nothing over the network — it only reads the vault and the local jira-map.yaml.

Args:
  - project (string, optional): limit to one project
  - includeDone (boolean, default false)
  - mapPath (string, optional): defaults to <vault>/jira-map.yaml

Returns: { jiraProjectKey, drafts: [{ localKey, parentLocalKey?, fields }], attachments, skipped, warnings }

Drafts are ordered so every parent is created before its children. Items already pushed and unchanged are skipped. An item changed since its push is drafted again as a new issue, with a warning: updating the existing issue is done from the desktop app's push pane, which shows the differences field by field. Descriptions are converted to Atlassian Document Format.

Use when: "what would go to Jira", "prepare the sprint items for push".
Don't use when: you want the items themselves — use vault_list_items.`,
    inputSchema: strictArgs({
      project: projectKey.optional(),
      includeDone: z.boolean().default(false),
      mapPath: z.string().optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ project, includeDone, mapPath }) => {
    await loadVault();
    const map = await loadJiraMap(mapPath ?? path.join(vault.root, "jira-map.yaml"));
    const items = listEveryItem(vault, { project, open: includeDone ? undefined : true });
    const plan = buildPushPlan(items, map, vault);
    return ok(plan, `${plan.drafts.length} issue(s) would be created in ${plan.jiraProjectKey}.`);
  }),
);

server.registerTool(
  "vault_mark_pushed",
  {
    title: "Record a completed Jira push",
    description: `Record that a local item now exists in Jira. Call this after the issue has actually been created so future plans skip it and drift detection has a baseline. It also re-stamps an item whose Jira issue was brought up to date by hand. It rebuilds the item's sync record from these arguments alone, so pass jiraId again when re-stamping, or the stored id is lost.

Args:
  - key (string, required): local item key
  - jiraKey (string, required): the key Jira assigned, e.g. "ENG-1043"
  - jiraId (string, optional): Jira's numeric id

Returns: { key, sync: { jiraKey, state, lastPushedAt } }`,
    inputSchema: strictArgs({ key: itemKey, jiraKey: z.string().min(1), jiraId: z.string().optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async ({ key, jiraKey, jiraId }) => {
    const item = await withFreshVault(() => vault.markPushed(key, jiraKey, jiraId));
    return ok({ key: item.key, sync: item.sync }, `${item.key} recorded as ${jiraKey}.`);
  }),
);

// --------------------------------------------------------------- resources

server.registerResource(
  "vault-item",
  "vault://item/{key}",
  {
    title: "Vault item",
    description: "The raw markdown file for a single item, frontmatter included",
    mimeType: "text/markdown",
  },
  async (uri: URL) => {
    const key = decodeURIComponent(uri.pathname.replace(/^\/+/, "")) || uri.href.split("/").pop()!;
    await loadVault();
    const item = vault.getItem(key);
    const { promises: fsp } = await import("node:fs");
    const text = await fsp.readFile(vault.itemPath(item.key), "utf8");
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
  },
);

async function main(): Promise<void> {
  // A client may close our stderr and go on using the tools. Unhandled, the
  // error from the next notice written there would end the process.
  process.stderr.on("error", () => {});
  vault = await Vault.open(VAULT_DIR, { git: process.env.VAULT_GIT === "1" });
  const loaded = await vault.load();
  const { items, projects, errors } = loaded;
  // stderr only — stdout is the MCP transport and must carry nothing else.
  process.stderr.write(
    `todo-vault MCP server ready: ${projects} project(s), ${items} item(s) at ${vault.root}\n`,
  );
  for (const e of errors) process.stderr.write(`  invalid file: ${e}\n`);
  logNotices(loaded);

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`Failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
