#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

import { Vault, VaultError } from "./vault.js";
import { additionsByProject, formatLinkImportPlan, planLinkImport } from "./deps-import.js";
import { listEveryItem } from "./every-item.js";
import type { HistoryPage } from "./history.js";
import { buildPushPlan, changedSincePush, loadJiraMap, toJiraCsv } from "./jira.js";
import { discoverJiraMap } from "./jira-discover.js";
import {
  AGENDA_SCOPES,
  ITEM_KEY_RE,
  PROJECT_KEY_RE,
  STATUSES,
  type AgendaScope,
  type Item,
  type Status,
} from "./schema.js";
import { addDays, cadencePeriod, formatZodError, todayIso } from "./util.js";
import { VERSION } from "./version.js";

import { gitEnabled, parseArgs, unknownFlagMessage, type Args } from "./cli-args.js";

function str(flags: Args["flags"], name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

const HELP = `todo-vault — a local, Jira-shaped task vault

Usage: vault <command> [options]

  init [dir]                        Create a new vault (default: ./vault)
  doctor                            Validate every file and report problems
  projects                          List projects
  project new KEY "Name"            Create a project
  project set KEY --name "..."      Update project fields
  project rename OLD NEW            Change the key, re-keying every item
  project reorder KEY --before K    Reorder the project list by hand
  project move ITEM TARGET          Move an item + subtree to another project
  project hide KEY                  Drop it from the desktop app's sidebar
  project unhide KEY                Put it back
  project delete KEY [--cascade]    Trash a project
  project restore FILE              Restore a trashed project
  new --project KEY --summary "..." Create an item
  list                              List items
  ready                             Items ready to start, in work order
                                    (todo, unassigned, dependencies closed)
  show KEY                          Show one item with children and backlinks
  set KEY --status done             Update fields on an item
  claim KEY --agent NAME            Assign a todo item and start it, unless
                                    someone else already holds it
  done KEY                          Shorthand for --status done
  disregard KEY                     Close it as "not doing this"
  tick KEY [--on DATE] [--undo]     Log a recurring item as done for its period
  comment KEY "text" [--author N]   Append a comment (author defaults to "me")
  link KEY --url|--item|--file X    Attach a link
  attach KEY <path> [--no-copy]     Attach a file
  agenda [SCOPE]                    What needs attention (see Agenda scopes)
  move KEY --after K --before K     Reorder by hand (rank)
  delete KEY [--cascade]            Move to .trash (recoverable)
  trash [--projects]                List trashed items, or trashed projects
  restore FILE                      Bring one back from .trash
  git-status                        Whether writes are being committed
  history [KEY|PROJ]                What changed, newest first, from the git log
  deps import-links --label L       Copy item links labelled L (e.g. blocked-by)
            [--write]               on open items into dependsOn. A dry run
                                    unless --write; the links are kept
  jira plan [--out plan.json]       Build a reviewable Jira push payload
  jira csv  [--out issues.csv]      Export for Jira Cloud's CSV importer
            [--all] [--reporter]    --all includes done items; --reporter adds
                                    a Reporter column (names must match Jira)
  jira record --from export.csv     Record what an import created, so the next
                                    export skips it
  jira discover --url U --project K Read a live instance for jira-map.yaml ids
                                    (needs JIRA_EMAIL and JIRA_TOKEN set)

Global options:
  --vault <dir>   Vault location (default: $VAULT_DIR or ./vault)
  --git           Auto-commit every write (also on when VAULT_GIT=1;
                  --git=false turns it off)
  --json          Machine-readable output
  --version       Print the version and exit
  A flag the command does not read is refused, and nothing is done.

Item options for new/set:
  --type epic|story|task|bug|subtask   --status ${STATUSES.join("|")}
  --priority highest|high|medium|low|lowest
  --parent KEY      --category TEXT    --labels a,b,c (replaces the list)
  --add-labels a,b  --remove-labels a,b  (set only: edit the list in place)
  --depends-on K,K  items that must close first (replaces the list)
  --add-depends-on K,K  --remove-depends-on K,K  (set only)
  --assignee NAME   --reporter NAME    --start YYYY-MM-DD --due YYYY-MM-DD
  --cadence daily|weekly|monthly|quarterly|none
  --estimate N      --description TEXT

List options:
  --sort work|rank  work = by urgency (default), rank = manual order
  --ready           only items ready to start (what "vault ready" lists)
  --link-target T   items with a link whose target matches T (any case);
                    contains T unless --link-match exact
  --link-label L    items with a link whose label matches L, e.g. "PR #12";
                    contains L unless --link-match exact
  --link-match exact|substring  exact: the whole target/label must equal it,
                    so "PR #1" stops finding "PR #12" (default: substring)
  To find the item behind a PR, use --link-target with the PR's URL and
  --link-match exact: "PR #N" labels repeat across repos sharing a vault.

Agenda scopes (default: today). Weeks run Monday to Sunday:
  today       week        nextWeek    the calendar periods around now
  twoWeeks    this week and next, as one fourteen-day window
  month       next30Days  the calendar month, or thirty days from today
`;

/** [x] done, [-] disregarded, [>] in progress, [ ] still open. */
function itemLine(item: Item): string {
  const mark =
    item.status === "done"
      ? "x"
      : item.status === "disregard"
        ? "-"
        : item.status === "in_progress"
          ? ">"
          : " ";
  const due = item.dueDate ? ` due:${item.dueDate}` : "";
  const cad = item.cadence !== "none" ? ` @${item.cadence}` : "";
  const parent = item.parent ? ` ^${item.parent}` : "";
  return `[${mark}] ${item.key.padEnd(10)} ${item.type.padEnd(7)} ${item.summary}${due}${cad}${parent}`;
}

/** When a just-ticked item comes round again: the day after its current period ends. */
function nextTurn(item: Item, on: string): string {
  const period = cadencePeriod(item.cadence, on);
  return period ? addDays(period.to, 1) : on;
}

/**
 * A flag that must carry a non-blank value when it is given at all. parseArgs
 * reads `--link-target ""` and a trailing `--link-target` as the switch
 * `true`, which str() would turn into "not passed", so `vault list` silently
 * listed the whole vault for a link filter built from a missing value.
 */
function requiredValue(flags: Args["flags"], name: string): string | undefined {
  if (!(name in flags)) return undefined;
  const value = flags[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new VaultError(`--${name} needs a value; leave it out to list without it`);
  }
  return value;
}

/** A comma-separated flag as a trimmed list, or undefined when it was not passed. */
function listFlag(flags: Args["flags"], name: string): string[] | undefined {
  const value = str(flags, name);
  return value === undefined ? undefined : value.split(",").map((s) => s.trim()).filter(Boolean);
}

function fieldPatch(flags: Args["flags"]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const map: Record<string, string> = {
    summary: "summary",
    description: "description",
    type: "type",
    status: "status",
    priority: "priority",
    parent: "parent",
    category: "category",
    assignee: "assignee",
    reporter: "reporter",
    start: "startDate",
    due: "dueDate",
    cadence: "cadence",
  };
  for (const [flag, field] of Object.entries(map)) {
    const value = str(flags, flag);
    if (value !== undefined) patch[field] = value === "none" && field !== "cadence" ? null : value;
  }
  const labels = listFlag(flags, "labels");
  if (labels) patch.labels = labels;
  const dependsOn = listFlag(flags, "depends-on");
  if (dependsOn) patch.dependsOn = dependsOn;
  const estimate = str(flags, "estimate");
  if (estimate !== undefined) patch.estimate = Number(estimate);
  return patch;
}

/**
 * A CSV row splitter that understands quoted cells.
 *
 * Deliberately minimal, and deliberately not a dependency: the only file it
 * ever reads is one a person exported out of Jira minutes earlier, and the one
 * thing it has to get right is a quoted summary containing a comma.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  // Strip a BOM if the file has one; Jira's own exports usually do.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Case- and space-insensitive header lookup, returning a column index. */
function columnIndex(headers: string[], candidates: string[]): number {
  const normalised = headers.map((h) => h.trim().toLowerCase().replace(/\s+/g, " "));
  for (const candidate of candidates) {
    const found = normalised.indexOf(candidate);
    if (found !== -1) return found;
  }
  return -1;
}

/**
 * Stamp the issue keys an import created back onto the vault items.
 *
 * Without this the export is a one-shot: nothing in the vault records that Jira
 * now holds these issues, so the next export offers to create them all again.
 * `markPushed` writes the content hash that makes that skip work.
 *
 * Columns are found by name rather than position, because the file is whatever
 * the person exported back out of Jira and its column order is not ours to
 * assume.
 *
 * A row that cannot be recorded does not stop the rest, and its line says why.
 * Without the report nobody could tell which rows were done (TV-131). `failed`
 * counts them, but not the rows that name no item. A dry run reads the same
 * files a write would, so it fails the same rows.
 */
async function recordImport(
  vault: Vault,
  from: string,
  dryRun: boolean,
): Promise<{ lines: string[]; failed: number }> {
  const rows = parseCsv(await fs.readFile(from, "utf8"));
  if (rows.length < 2) {
    throw new VaultError(`${from} has no data rows. Expected a header row and at least one issue.`);
  }

  const headers = rows[0];
  const localAt = columnIndex(headers, ["issue id", "local key", "vault key"]);
  const jiraAt = columnIndex(headers, ["issue key", "key", "jira key"]);
  if (localAt === -1 || jiraAt === -1) {
    throw new VaultError(
      `Could not find the columns to read in ${from}. Need one of "Issue Id"/"Local Key" for the vault key and one of "Issue Key"/"Key" for what Jira created. Found: ${headers.join(", ")}`,
    );
  }

  const lines: string[] = [];
  // What this run has recorded, or would have, so a repeated row reads the same with --dry.
  const recordedNow = new Map<string, string>();
  let stamped = 0;
  let already = 0;
  let failed = 0;
  for (const row of rows.slice(1)) {
    const localKey = (row[localAt] ?? "").trim();
    const jiraKey = (row[jiraAt] ?? "").trim();
    if (!localKey || !jiraKey) continue;
    const notRecorded = (err: unknown) => {
      failed += 1;
      lines.push(`  not recorded: ${localKey} -> ${jiraKey}: ${err instanceof Error ? err.message : String(err)}`);
    };

    let item: Item | undefined;
    try {
      item = await vault.readItemNow(localKey);
    } catch (err) {
      notRecorded(err);
      continue;
    }
    if (!item) {
      // Loaded, but from a file with another name, which no write goes to.
      if (vault.hasItem(localKey)) notRecorded(`there is no items/${localKey}.md`);
      else lines.push(`  skip ${localKey}: no such item in this vault`);
      continue;
    }
    // A different key already recorded is either a double import or the wrong
    // file. Both want a human, and neither wants the baseline overwritten.
    const recordedAs = recordedNow.get(localKey) ?? item.sync.jiraKey;
    if (recordedAs && recordedAs !== jiraKey) {
      lines.push(`  skip ${localKey}: already recorded as ${recordedAs}, but this file says ${jiraKey}`);
      continue;
    }
    // Stamping again would take the item as it is now for what Jira holds, which
    // hides an edit made since, and would drop the Jira id an API push stored.
    // With no hash there is nothing to compare with, so that item is stamped.
    const repeated = recordedNow.has(localKey);
    const pushedBefore = item.sync.state === "pushed" || item.sync.state === "drifted";
    if (repeated || (recordedAs && pushedBefore && item.sync.contentHash)) {
      already += 1;
      const edited = !repeated && changedSincePush(item) ? ", and changed since, so it still reads as changed" : "";
      lines.push(`  skip ${localKey}: already recorded as ${jiraKey}${edited}`);
      continue;
    }
    try {
      if (!dryRun) await vault.markPushed(localKey, jiraKey);
    } catch (err) {
      notRecorded(err);
      continue;
    }
    stamped += 1;
    recordedNow.set(localKey, jiraKey);
    lines.push(`  ${localKey} -> ${jiraKey}`);
  }

  const rest = (already ? ` ${already} already recorded.` : "") + (failed ? ` ${failed} could not be recorded.` : "");
  lines.push(
    dryRun
      ? `\nWould record ${stamped} item(s).${rest} Re-run without --dry to write.`
      : `\nRecorded ${stamped} item(s) as pushed.${rest}`,
  );
  return { lines, failed };
}

/** After a re-key, a delete or a hide: the files it could not read, and why they matter. */
function notePassedOver(files: string[] | undefined, why: string, out: NodeJS.WriteStream = process.stdout): void {
  if (!files) return;
  out.write(`Note: these item files could not be read and ${why}:\n`);
  for (const file of files) out.write(`  ${file}\n`);
}

/** What `vault history` says about an empty page. */
function noHistoryLine(page: HistoryPage, root: string): string {
  switch (page.noHistory) {
    case "no-git":
      return "No history. git is not installed, or not on the PATH.";
    case "not-a-repo":
      return `No history. This vault is not a git repository. To start one, run: git init "${root}"`;
    case "no-commits":
      return "No history. Nothing has been committed yet.";
    default:
      return "No changes found.";
  }
}

async function main(): Promise<void> {
  const { _, flags } = parseArgs(process.argv.slice(2));
  const command = _[0];
  const sub = _[1];

  // Checked before help: `vault --version` has no command, and would
  // otherwise fall through to the help text.
  if (flags.version || command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (!command || command === "help" || flags.help) {
    process.stdout.write(HELP);
    return;
  }

  // Before the vault is opened, so a refused command has written nothing.
  const refused = unknownFlagMessage(command, sub, flags);
  if (refused) throw new VaultError(refused);

  const vaultDir = str(flags, "vault") ?? process.env.VAULT_DIR ?? "./vault";
  const asJson = flags.json === true;
  // Same switch the MCP server reads, so a shell with VAULT_GIT=1 exported
  // commits CLI writes too. No later commit takes in one that was left out.
  const options = { git: gitEnabled(flags) };

  if (command === "init") {
    const target = _[1] ?? vaultDir;
    const vault = await Vault.init(target, options);
    process.stdout.write(`Vault ready at ${vault.root}\n`);
    process.stdout.write(`Next: vault project new ACME "Acme rollout" --vault ${target}\n`);
    return;
  }

  const vault = await Vault.open(vaultDir, options);

  switch (command) {
    case "doctor": {
      const { items, projects, errors, notices } = await vault.load();
      // load() does not read the pad (it is read from disk on demand), so a
      // broken note would otherwise pass doctor and only vanish from the list.
      const scratch = await vault.listScratch();
      process.stdout.write(
        `${projects} projects, ${items} items, ${scratch.notes.length} scratch notes loaded from ${vault.root}\n`,
      );
      const dangling: string[] = [];
      let offset = 0;
      for (;;) {
        const page = vault.listItems({ limit: 500, offset });
        for (const item of page.items) {
          if (item.parent && !vault.hasItem(item.parent)) {
            dangling.push(`${item.key} points at missing parent ${item.parent}`);
          }
          for (const dep of item.dependsOn) {
            if (!vault.hasItem(dep)) {
              dangling.push(`${item.key} depends on missing item ${dep}, so it is never ready`);
            }
          }
          for (const link of item.links) {
            if (link.type === "item" && !vault.hasItem(link.target)) {
              dangling.push(`${item.key} links to missing item ${link.target}`);
            }
            if (link.type === "file" && path.isAbsolute(link.target)) {
              try {
                await fs.access(link.target);
              } catch {
                dangling.push(`${item.key} links to a file that no longer exists: ${link.target}`);
              }
            }
          }
          for (const attachment of item.attachments) {
            try {
              await fs.access(vault.resolveAttachment(attachment.path));
            } catch {
              dangling.push(`${item.key} lists an attachment that is missing: ${attachment.path}`);
            }
          }
        }
        offset += page.items.length;
        // Belt-and-suspenders: stops the loop if total and the page ever disagree.
        if (offset >= page.total || !page.items.length) break;
      }
      // A write refuses to close a loop, but a hand edit, or two builds writing
      // at once, can still leave one on disk, and no item in it is ever ready.
      for (const cycle of vault.dependencyCycles()) {
        dangling.push(`dependency cycle, so none of these is ever ready: ${cycle.join(" -> ")}`);
      }
      // Likewise a dependency on one's own parent: refused on write, but an
      // older build's re-parent or a hand edit can still make one.
      for (const { key, ancestor } of vault.dependenciesOnAncestors()) {
        dangling.push(`${key} depends on ${ancestor}, one of its own parents, so it is never ready`);
      }
      const problems = [...errors, ...scratch.errors, ...dangling];
      if (!problems.length) {
        process.stdout.write("No problems found.\n");
      } else {
        process.stdout.write(`\n${problems.length} problem(s):\n`);
        for (const p of problems) process.stdout.write(`  - ${p}\n`);
        process.exitCode = 1;
      }
      // Notices, not problems, and they leave the exit code alone: a newer
      // build may have written these fields, and they are kept on save. Listed
      // because a misspelled field in a hand edit looks exactly the same.
      if (notices.length) {
        process.stdout.write(
          `\n${notices.length} notice(s) — fine if a newer build wrote them, a typo if you did:\n`,
        );
        for (const n of notices) process.stdout.write(`  - ${n}\n`);
      }
      return;
    }

    case "projects": {
      const projects = vault.listProjects();
      if (asJson) {
        process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
        return;
      }
      if (!projects.length) {
        process.stdout.write("No projects yet. Try: vault project new ACME \"Acme rollout\"\n");
        return;
      }
      for (const p of projects) {
        const open = vault.listItems({ project: p.key, open: true, limit: 500 }).total;
        // Hidden ones are still listed — hiding is the desktop app's business,
        // not the vault's — but silently listing them identically would make
        // "why is this not in the sidebar" unanswerable from here.
        const hidden = p.status === "archived" ? " [hidden]" : "";
        process.stdout.write(`${p.key.padEnd(8)} ${p.name} (${open} open)${hidden}\n`);
      }
      return;
    }

    case "project": {
      switch (sub) {
        case "new": {
          const key = _[2];
          const name = _[3];
          if (!key || !name) throw new VaultError('Usage: vault project new KEY "Name"');
          const project = await vault.createProject({
            key,
            name,
            description: str(flags, "description"),
            category: str(flags, "category"),
            lead: str(flags, "lead"),
            startDate: str(flags, "start"),
            dueDate: str(flags, "due"),
            jiraProjectKey: str(flags, "jira"),
          });
          process.stdout.write(`Created project ${project.key}\n`);
          return;
        }

        case "set": {
          const key = _[2];
          if (!key) throw new VaultError("Usage: vault project set KEY --name ... --lead ...");
          const patch: Record<string, unknown> = {};
          for (const [flag, field] of Object.entries({
            name: "name",
            description: "description",
            category: "category",
            lead: "lead",
            start: "startDate",
            due: "dueDate",
            status: "status",
            jira: "jiraProjectKey",
          })) {
            const value = str(flags, flag);
            if (value !== undefined) {
              patch[field] = value === "none" && field !== "name" ? null : value;
            }
          }
          const updated = await vault.updateProject(key, patch);
          process.stdout.write(`Updated project ${updated.key}\n`);
          return;
        }

        case "rename": {
          const from = _[2];
          const to = _[3];
          if (!from || !to) throw new VaultError("Usage: vault project rename OLD NEW");
          const before = vault.listItems({ project: from, limit: 500 }).total;
          let passedOver: string[] | undefined;
          const renamed = await vault.renameProject(from, to, {
            onPassedOver: (files) => (passedOver = files),
          });
          process.stdout.write(`Renamed ${from} to ${renamed.key}, re-keying ${before} item(s)\n`);
          if (before) {
            process.stdout.write(
              `Note: anything outside the vault that quoted a ${from}- key still says ${from}-.\n`,
            );
          }
          notePassedOver(passedOver, "may still name an old key");
          return;
        }

        case "move": {
          const key = _[2];
          const target = _[3];
          if (!key || !target) {
            throw new VaultError("Usage: vault project move ITEM-KEY TARGET-PROJECT [--parent KEY]");
          }
          const parentFlag = str(flags, "parent");
          const result = await vault.moveItemsToProject(key, target, {
            parent: parentFlag === "none" ? null : parentFlag,
          });
          for (const { from, to } of result.rekeyed) {
            process.stdout.write(`${from} -> ${to}\n`);
          }
          if (result.parentDropped) {
            process.stdout.write(
              `Note: parent ${result.parentDropped} stayed in the old project, so the link was dropped.\n`,
            );
          }
          notePassedOver(result.passedOver, "may still name an old key");
          return;
        }

        case "reorder": {
          const key = _[2];
          if (!key) {
            throw new VaultError("Usage: vault project reorder KEY [--after KEY] [--before KEY]");
          }
          const moved = await vault.moveProject(key, {
            after: str(flags, "after"),
            before: str(flags, "before"),
          });
          process.stdout.write(`${moved.key} now ranked ${moved.rank}\n`);
          for (const p of vault.listProjects()) {
            process.stdout.write(`  ${p.key.padEnd(8)} ${p.name}\n`);
          }
          return;
        }

        case "hide": {
          const key = _[2];
          if (!key) throw new VaultError("Usage: vault project hide KEY");
          let passedOver: string[] | undefined;
          const hidden = await vault.hideProject(key, { onPassedOver: (files) => (passedOver = files) });
          process.stdout.write(
            `Hid project ${hidden.key}. It is still here and still listed by 'vault projects' — ` +
              `only the desktop app's sidebar drops it. Undo with: vault project unhide ${hidden.key}\n`,
          );
          notePassedOver(passedOver, "may be open work in this project");
          return;
        }

        case "unhide": {
          const key = _[2];
          if (!key) throw new VaultError("Usage: vault project unhide KEY");
          const shown = await vault.unhideProject(key);
          process.stdout.write(`Project ${shown.key} is visible again, with status ${shown.status}.\n`);
          return;
        }

        case "delete": {
          const key = _[2];
          if (!key) throw new VaultError("Usage: vault project delete KEY [--cascade]");
          const result = await vault.deleteProject(key, { cascade: flags.cascade === true });
          process.stdout.write(`Trashed project ${result.key} -> ${result.trashedTo}\n`);
          for (const item of result.items) {
            process.stdout.write(`  ${item.key} -> ${item.trashedTo}\n`);
          }
          notePassedOver(result.passedOver, "may have been in this project");
          return;
        }

        case "restore": {
          const file = _[2];
          if (!file) {
            throw new VaultError("Usage: vault project restore FILE  (see: vault trash --projects)");
          }
          const project = await vault.restoreProject(file);
          process.stdout.write(
            `Restored project ${project.key}. Its items are still in the trash — restore them with: vault trash\n`,
          );
          return;
        }

        default:
          throw new VaultError(
            "Usage: vault project new|set|rename|reorder|move|hide|unhide|delete|restore — see: vault help",
          );
      }
    }

    case "new": {
      const item = await vault.createItem({
        project: str(flags, "project"),
        type: str(flags, "type") ?? "task",
        summary: str(flags, "summary") ?? _[1],
        description: str(flags, "description") ?? "",
        ...fieldPatch(flags),
      });
      process.stdout.write(asJson ? `${JSON.stringify(item, null, 2)}\n` : `${item.key}\n`);
      return;
    }

    case "list": {
      const { total, items } = vault.listItems({
        project: str(flags, "project"),
        type: str(flags, "type") as never,
        status: str(flags, "status") as never,
        cadence: str(flags, "cadence") as never,
        category: str(flags, "category"),
        label: str(flags, "label"),
        parent: str(flags, "parent"),
        text: str(flags, "text"),
        linkTarget: requiredValue(flags, "link-target"),
        linkLabel: requiredValue(flags, "link-label"),
        linkMatch: requiredValue(flags, "link-match") as never,
        open: flags.open === true ? true : undefined,
        ready: flags.ready === true ? true : undefined,
        sort: str(flags, "sort") as never,
        limit: Number(str(flags, "limit") ?? 100),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ total, items }, null, 2)}\n`);
        return;
      }
      for (const item of items) process.stdout.write(`${itemLine(item)}\n`);
      process.stdout.write(`\n${items.length} of ${total} shown\n`);
      return;
    }

    case "ready": {
      const { total, items } = vault.listItems({
        project: str(flags, "project"),
        type: str(flags, "type") as never,
        category: str(flags, "category"),
        label: str(flags, "label"),
        ready: true,
        limit: Number(str(flags, "limit") ?? 100),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ total, items }, null, 2)}\n`);
        return;
      }
      for (const item of items) process.stdout.write(`${itemLine(item)}\n`);
      process.stdout.write(`\n${items.length} of ${total} ready\n`);
      return;
    }

    case "show": {
      const item = vault.getItem(_[1]);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(item, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${item.key}  ${item.summary}\n`);
      process.stdout.write(`${"-".repeat(60)}\n`);
      process.stdout.write(`type      ${item.type}\nstatus    ${item.status}\npriority  ${item.priority}\n`);
      if (item.parent) process.stdout.write(`parent    ${item.parent}\n`);
      if (item.category) process.stdout.write(`category  ${item.category}\n`);
      if (item.startDate) process.stdout.write(`start     ${item.startDate}\n`);
      if (item.dueDate) process.stdout.write(`due       ${item.dueDate}\n`);
      if (item.cadence !== "none") {
        process.stdout.write(`cadence   ${item.cadence}\n`);
        // Most recent first, capped: a long-running daily item accumulates
        // hundreds of these and the point here is "am I on top of it", which
        // the last handful answers.
        const recent = [...item.completions].reverse().slice(0, 5);
        const more = item.completions.length - recent.length;
        process.stdout.write(
          `done      ${recent.join(", ") || "not yet"}${more > 0 ? ` (+${more} earlier)` : ""}\n`,
        );
      }
      if (item.labels.length) process.stdout.write(`labels    ${item.labels.join(", ")}\n`);
      for (const { key: dep, item: blocker } of vault.dependencies(item.key)) {
        process.stdout.write(
          `waits on  ${dep} ${blocker ? `(${blocker.status}) ${blocker.summary}` : "(no such item: counts as unmet)"}\n`,
        );
      }
      if (item.sync.jiraKey) process.stdout.write(`jira      ${item.sync.jiraKey} (${item.sync.state})\n`);
      if (item.description) process.stdout.write(`\n${item.description}\n`);

      for (const link of item.links) {
        process.stdout.write(`\nlink      ${link.type}: ${link.label ?? link.target}`);
      }
      for (const att of item.attachments) {
        process.stdout.write(`\nattach    ${att.path}`);
      }
      if (item.links.length || item.attachments.length) process.stdout.write("\n");

      const kids = vault.children(item.key);
      if (kids.length) {
        process.stdout.write(`\nChildren:\n`);
        for (const k of kids) process.stdout.write(`  ${itemLine(k)}\n`);
      }
      const back = vault.backlinks(item.key);
      if (back.length) {
        process.stdout.write(`\nReferenced by:\n`);
        for (const b of back) process.stdout.write(`  ${b.key}  ${b.summary}\n`);
      }
      for (const c of item.comments) {
        process.stdout.write(`\n${c.author} at ${c.at}:\n  ${c.body}\n`);
      }
      return;
    }

    case "set": {
      const patch = fieldPatch(flags);
      // Only on set: a new item has no list to edit, so `new` keeps --labels.
      const addLabels = listFlag(flags, "add-labels");
      if (addLabels) patch.addLabels = addLabels;
      const removeLabels = listFlag(flags, "remove-labels");
      if (removeLabels) patch.removeLabels = removeLabels;
      const addDependsOn = listFlag(flags, "add-depends-on");
      if (addDependsOn) patch.addDependsOn = addDependsOn;
      const removeDependsOn = listFlag(flags, "remove-depends-on");
      if (removeDependsOn) patch.removeDependsOn = removeDependsOn;
      const item = await vault.updateItem(_[1], patch);
      process.stdout.write(`${item.key} updated -> ${item.status}\n`);
      return;
    }

    case "claim": {
      const key = _[1];
      if (!key) throw new VaultError("Usage: vault claim KEY --agent NAME");
      const agent = str(flags, "agent");
      if (!agent) throw new VaultError("Pass --agent NAME: the name to claim the item under.");
      const { item, alreadyHeld } = await vault.claim(key, agent);
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ ...item, alreadyHeld }, null, 2)}\n`);
      } else {
        process.stdout.write(
          alreadyHeld
            ? `${item.key} already held by ${item.assignee} -> ${item.status}\n`
            : `${item.key} claimed by ${item.assignee} -> ${item.status}\n`,
        );
      }
      return;
    }

    case "done": {
      const item = await vault.transition(_[1], "done" as Status);
      process.stdout.write(`${item.key} done\n`);
      return;
    }

    case "disregard": {
      const item = await vault.transition(_[1], "disregard" as Status);
      process.stdout.write(`${item.key} disregarded\n`);
      return;
    }

    case "tick": {
      const on = str(flags, "on") ?? todayIso();
      const undo = flags.undo === true;
      const item = undo
        ? await vault.untickItem(_[1], on)
        : await vault.tickItem(_[1], on);
      process.stdout.write(
        undo
          ? `${item.key} completion on ${on} removed (${item.completions.length} left)\n`
          : `${item.key} ticked for ${on} — back on the agenda ${nextTurn(item, on)}\n`,
      );
      return;
    }

    case "comment": {
      const item = await vault.addComment(_[1], _.slice(2).join(" "), str(flags, "author") || "me");
      process.stdout.write(`Comment added to ${item.key}\n`);
      return;
    }

    case "link": {
      const key = _[1];
      const types = ["url", "item", "file", "folder", "outlook", "note"] as const;
      const found = types.find((t) => typeof flags[t] === "string");
      if (!found) throw new VaultError(`Specify one of: ${types.map((t) => `--${t}`).join(", ")}`);
      const item = await vault.addLink(key, {
        type: found,
        target: flags[found] as string,
        label: str(flags, "label"),
      });
      process.stdout.write(`${item.key} now has ${item.links.length} link(s)\n`);
      return;
    }

    case "attach": {
      const item = await vault.addAttachment(_[1], _[2], {
        copy: flags["no-copy"] !== true,
        title: str(flags, "title"),
      });
      process.stdout.write(
        `${item.key}: ${item.attachments.length} attachment(s), ${item.links.filter((l) => l.type === "file").length} file link(s)\n`,
      );
      return;
    }

    case "agenda": {
      // Checked rather than cast: an unrecognised scope used to reach
      // `ranges[scope]` as undefined and die destructuring it, which told the
      // user nothing. Six scope names, two of them camelCase, make the typo
      // likelier than it was with four.
      const requested = _[1] ?? "today";
      if (!(AGENDA_SCOPES as readonly string[]).includes(requested)) {
        throw new VaultError(
          `Unknown agenda scope '${requested}'. Try one of: ${AGENDA_SCOPES.join(", ")}`,
        );
      }
      const scope = requested as AgendaScope;
      const sections = vault.agenda(scope);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(sections, null, 2)}\n`);
        return;
      }
      const scopePhrase: Record<AgendaScope, string> = {
        today: "today",
        week: "this week",
        nextWeek: "next week",
        twoWeeks: "this week and next",
        month: "this month",
        next30Days: "in the next 30 days",
      };
      for (const section of sections) {
        const label =
          section.kind === "overdue"
            ? `Overdue as of ${todayIso()}`
            : section.kind === "recurring"
              ? `Recurring ${scopePhrase[section.scope]}`
              : `Due ${scopePhrase[section.scope]} (${section.from} to ${section.to})`;
        process.stdout.write(`\n${label}\n${"-".repeat(label.length)}\n`);
        if (!section.items.length) process.stdout.write("  nothing\n");
        if (!section.bands) {
          for (const item of section.items) process.stdout.write(`  ${itemLine(item)}\n`);
          continue;
        }
        // Bands are contiguous slices of an already date-sorted list, so this
        // walks each range rather than re-sorting. An empty band is skipped
        // for the same reason the desktop drops one: a heading over nothing
        // reads as a section that failed to load.
        for (const band of section.bands) {
          const inBand = section.items.filter(
            (i) => i.dueDate && i.dueDate >= band.from && i.dueDate <= band.to,
          );
          if (!inBand.length) continue;
          process.stdout.write(`  ${band.label} (${band.from} to ${band.to})\n`);
          for (const item of inBand) process.stdout.write(`    ${itemLine(item)}\n`);
        }
      }
      process.stdout.write("\n");
      return;
    }

    case "move": {
      const key = _[1];
      if (!key) throw new VaultError("Usage: vault move KEY [--after KEY] [--before KEY]");
      const moved = await vault.moveItem(key, {
        after: str(flags, "after"),
        before: str(flags, "before"),
      });
      process.stdout.write(`${moved.key} now ranked ${moved.rank}\n`);
      return;
    }

    case "delete": {
      const key = _[1];
      if (!key) throw new VaultError("Usage: vault delete KEY [--cascade]");
      let passedOver: string[] | undefined;
      const results = await vault.deleteItem(key, {
        cascade: flags.cascade === true,
        onPassedOver: (files) => (passedOver = files),
      });
      const whyNamed = "may be a child of what was trashed";
      if (asJson) {
        process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
        notePassedOver(passedOver, whyNamed, process.stderr);
        return;
      }
      for (const r of results) {
        process.stdout.write(`Trashed ${r.key} -> ${r.trashedTo}\n`);
        if (r.attachmentsTrashedTo) {
          process.stdout.write(`  attachments -> ${r.attachmentsTrashedTo}\n`);
        }
        for (const source of r.danglingBacklinks) {
          process.stdout.write(`  warning: ${source} still links to ${r.key}\n`);
        }
      }
      notePassedOver(passedOver, whyNamed);
      process.stdout.write(`\nRecover with: vault restore ${path.basename(results[0].trashedTo)}\n`);
      return;
    }

    case "trash": {
      const projectsOnly = flags.projects === true;
      const entries = projectsOnly ? await vault.listTrashedProjects() : await vault.listTrash();
      if (asJson) {
        process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
        return;
      }
      if (!entries.length) {
        process.stdout.write(projectsOnly ? "No trashed projects.\n" : "Trash is empty.\n");
        return;
      }
      for (const e of entries) {
        const attach = e.hasAttachments ? " (+attachments)" : "";
        process.stdout.write(`${e.key.padEnd(10)} ${e.summary ?? "(unreadable)"}${attach}\n`);
        process.stdout.write(`${" ".repeat(11)}${e.file}\n`);
      }
      return;
    }

    case "restore": {
      const file = _[1];
      if (!file) throw new VaultError("Usage: vault restore FILE  (see: vault trash)");
      const item = await vault.restoreItem(file);
      process.stdout.write(`Restored ${item.key}: ${item.summary}\n`);
      return;
    }

    case "git-status": {
      const status = await vault.gitStatus();
      if (asJson) {
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
        return;
      }
      process.stdout.write(`auto-commit  ${status.enabled ? "requested" : "off (no --git, and VAULT_GIT is not 1)"}\n`);
      process.stdout.write(`git present  ${status.gitAvailable ? "yes" : "no"}\n`);
      const noRepo = status.fault === undefined ? `no — run: git init ${vault.root}` : "unreadable";
      process.stdout.write(`is a repo    ${status.isRepo ? "yes" : noRepo}\n`);
      if (status.fault !== undefined) {
        process.stdout.write(`cannot read  ${status.fault}\n`);
      }
      if (status.repoRoot) {
        const nested = status.repoRoot !== vault.root ? "  (the vault is nested inside it)" : "";
        process.stdout.write(`history in   ${status.repoRoot}${nested}\n`);
      }
      if (status.ignored) {
        process.stdout.write(`ignored      yes — that repo ignores this vault, so nothing is committed\n`);
      }
      if (status.lastCommit) {
        process.stdout.write(`last commit  ${status.lastCommit.hash} ${status.lastCommit.subject}\n`);
      }
      if (status.lastError) {
        process.stdout.write(`last error   ${status.lastError}\n`);
      }
      process.stdout.write(
        `\n${
          status.healthy
            ? "Writes are being committed. Undo is available."
            : status.fault !== undefined
              ? // Git may still commit on top of what it cannot read, so neither is certain.
                "Git cannot read this repository, so writes may not be committed and there may be no undo. " +
                "Deletes are still recoverable from .trash."
              : "Writes are NOT being committed. Deletes are still recoverable from .trash."
        }\n`,
      );
      if (!status.healthy) process.exitCode = 1;
      return;
    }

    case "history": {
      const target = _[1];
      const page = await vault.history({
        key: target && ITEM_KEY_RE.test(target) ? target : undefined,
        project: target && PROJECT_KEY_RE.test(target) ? target : undefined,
        offset: Number(str(flags, "offset") ?? 0) || 0,
        limit: Number(str(flags, "limit") ?? 25) || 25,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(page, null, 2)}\n`);
        return;
      }
      if (!page.entries.length) {
        process.stdout.write(`${noHistoryLine(page, vault.root)}\n`);
        return;
      }
      const showDiff = flags.diff === true;
      for (const entry of page.entries) {
        process.stdout.write(
          `${entry.shortHash}  ${entry.at.slice(0, 16).replace("T", " ")}  ${entry.subject}\n`,
        );
        for (const file of entry.files) {
          const badge = file.kind === "modified" ? "" : ` (${file.kind})`;
          const name = file.key ?? file.path;
          process.stdout.write(`  ${name}${badge}${file.title ? `  ${file.title}` : ""}\n`);
          for (const change of file.fields) {
            process.stdout.write(
              `      ${change.field}  ${change.before ?? "—"} → ${change.after ?? "—"}\n`,
            );
            for (const item of change.items ?? []) {
              const line =
                item.op === "added"
                  ? `+ ${item.after}`
                  : item.op === "removed"
                    ? `− ${item.before}`
                    : `${item.before} → ${item.after}`;
              process.stdout.write(`        ${line}\n`);
            }
          }
          if (file.bodyChanged) {
            const diff = file.body;
            const counts = diff && !diff.truncated ? ` (+${diff.added} −${diff.removed})` : "";
            process.stdout.write(`      description edited${counts}\n`);
            if (showDiff && diff && !diff.truncated) {
              for (const line of diff.lines) {
                process.stdout.write(`        ${line.op === "add" ? "+" : "−"} ${line.text}\n`);
              }
            }
          }
          if (file.unparsed) process.stdout.write(`      (${file.unparsed})\n`);
        }
      }
      if (page.hasMore) process.stdout.write("\n… more (use --offset)\n");
      return;
    }

    case "deps": {
      if (sub !== "import-links") {
        throw new VaultError('Usage: vault deps import-links --label blocked-by [--write]');
      }
      const label = requiredValue(flags, "label");
      if (!label) {
        throw new VaultError('Pass --label NAME: the link label to import, e.g. --label blocked-by');
      }
      const plan = planLinkImport(vault, label);
      // Only an import that has something to add writes, so a second run makes
      // no commit at all rather than an empty one.
      const result =
        flags.write === true && plan.additions.length
          ? await vault.addDependencies(
              plan.additions,
              `Import ${plan.additions.reduce((n, a) => n + a.add.length, 0)} "${label}" links into dependsOn`,
            )
          : flags.write === true
            ? { updated: [], skipped: [] }
            : undefined;
      if (asJson) {
        process.stdout.write(
          `${JSON.stringify(
            {
              written: result !== undefined,
              committed: result !== undefined && result.updated.length > 0 && options.git,
              byProject: additionsByProject(plan),
              ...plan,
              ...(result
                ? { updated: result.updated.map((i) => i.key), refused: result.skipped }
                : {}),
            },
            null,
            2,
          )}\n`,
        );
        return;
      }
      process.stdout.write(`${formatLinkImportPlan(plan, result, { committed: options.git }).join("\n")}\n`);
      return;
    }

    case "jira": {
      // Before the map is loaded, deliberately: discovery is how you get a map,
      // so requiring one first would make the command impossible to run for its
      // only purpose.
      if (sub === "discover") {
        const email = process.env.JIRA_EMAIL;
        const token = process.env.JIRA_TOKEN;

        // Read from the environment rather than accepted as flags. A token on a
        // command line is in shell history and in the process list, and this
        // repo already treats a credential as something with no read path at
        // all — the Anthropic key goes into safeStorage with no getter on the
        // IPC surface. A discovery convenience is not the place to lower that.
        if (!email || !token) {
          const missing = [!email && "JIRA_EMAIL", !token && "JIRA_TOKEN"].filter(Boolean);
          throw new VaultError(
            `Set ${missing.join(" and ")} before running this. JIRA_EMAIL is the account's email address; JIRA_TOKEN is an API token from id.atlassian.com. They are read from the environment rather than passed as flags so the token stays out of your shell history.`,
          );
        }

        const site = str(flags, "url");
        if (!site) {
          throw new VaultError(
            "Pass --url https://yoursite.atlassian.net. This is the one value that cannot be guessed, since no map exists yet to read a baseUrl from.",
          );
        }

        const projectKey = str(flags, "project");
        if (!projectKey) {
          throw new VaultError(
            "Pass --project ENG — the Jira project key, not the vault's. Issue type names are per project, so there is nothing to look up without one.",
          );
        }

        process.stdout.write(`${await discoverJiraMap(site, { email, token }, projectKey)}\n`);
        return;
      }

      // Recording what an import created needs no map, same as discover.
      if (sub === "record") {
        const from = str(flags, "from");
        if (!from) {
          throw new VaultError(
            "Pass --from <file.csv> — the CSV you exported back out of Jira after the import, with a column of local keys and a column of the issue keys Jira created.",
          );
        }
        const recorded = await recordImport(vault, from, flags.dry === true);
        for (const line of recorded.lines) process.stdout.write(`${line}\n`);
        if (recorded.failed) process.exitCode = 1;
        return;
      }

      const mapPath = str(flags, "map") ?? path.join(vault.root, "jira-map.yaml");
      const map = await loadJiraMap(mapPath);
      const items = listEveryItem(vault, {
        project: str(flags, "project"),
        open: flags.all === true ? undefined : true,
      });

      if (sub === "csv") {
        const result = toJiraCsv(items, map, vault, { reporter: flags.reporter === true });
        const out = str(flags, "out");
        if (!out) {
          process.stdout.write(result.csv);
          return;
        }

        await fs.writeFile(out, result.csv, "utf8");
        process.stdout.write(`Wrote ${result.rowCount} row(s) to ${out}\n`);

        // The mapping screen is where this file either works or quietly loses
        // the hierarchy, and Issue Id / Parent id are the two nobody guesses.
        process.stdout.write("\nOn the importer's mapping screen:\n");
        const seen = new Set<string>();
        for (const column of result.columns) {
          if (seen.has(column.header)) continue;
          seen.add(column.header);
          process.stdout.write(`  ${column.header.padEnd(14)} -> ${column.maps}\n`);
        }

        if (result.assignees.length) {
          process.stdout.write(
            `\nAssignees in this file — check these resolve on your site before importing:\n  ${result.assignees.join(", ")}\n`,
          );
        }
        if (result.reporters.length) {
          process.stdout.write(`Reporters:\n  ${result.reporters.join(", ")}\n`);
        }

        for (const s of result.skipped) process.stdout.write(`  skip ${s.localKey}: ${s.reason}\n`);
        for (const w of result.warnings) process.stdout.write(`  warn ${w}\n`);
        process.stdout.write(
          `\nAfter importing, run \`vault jira record --from <export.csv>\` so this vault knows what Jira created and the next export skips it.\n`,
        );
        return;
      }

      const plan = buildPushPlan(items, map, vault);
      const out = str(flags, "out");
      if (out) {
        await fs.writeFile(out, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
      } else if (asJson) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return;
      }

      process.stdout.write(
        `Plan for Jira project ${plan.jiraProjectKey}: ${plan.drafts.length} issue(s) to create\n`,
      );
      for (const draft of plan.drafts) {
        const parent = draft.parentLocalKey ? ` (after ${draft.parentLocalKey})` : "";
        process.stdout.write(`  ${draft.localKey}  ${draft.fields.summary as string}${parent}\n`);
      }
      for (const s of plan.skipped) process.stdout.write(`  skip ${s.localKey}: ${s.reason}\n`);
      for (const w of plan.warnings) process.stdout.write(`  warn ${w}\n`);
      if (out) process.stdout.write(`\nWrote plan to ${out}. Review it before pushing.\n`);
      return;
    }

    default:
      throw new VaultError(`Unknown command '${command}'. Run \`vault help\` for the list.`);
  }
}

main().catch((err) => {
  const message = err instanceof VaultError ? err.message : formatZodError(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
