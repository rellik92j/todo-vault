/**
 * `vault deps import-links`: move a vault's dependency links (item links
 * labelled `blocked-by`, say) onto the `dependsOn` field, which is what the
 * ready set reads.
 *
 * Planning is kept apart from writing so the dry run, which is the default,
 * is the very same computation the write applies. The plan never touches
 * disk; Vault.addDependencies writes it in one commit.
 *
 * What the plan does, per open item (closed items are counted and skipped:
 * their dependencies cannot change what is ready, and rewriting every
 * finished file would bury the history in noise):
 * - each `item` link with the label whose target is not in `dependsOn` yet is
 *   proposed as an addition;
 * - a target already there counts as already present, which is what makes a
 *   second run a no-op;
 * - a target that names no item, the item itself, one of its parents, or an
 *   item whose dependencies (on disk or planned earlier in this run) lead back
 *   here is skipped and reported, never written.
 *
 * The links themselves are kept. Older builds and older role files still read
 * them, and they remain the record of who linked what.
 *
 * It also lists places where an open item's description or a comment says
 * "blocked by KEY" with no matching link and no dependency. Before TV-14 a
 * second link to the same target was silently dropped, so some dependencies
 * survive only as prose. Those are listed for a person to judge (some read
 * the other way round) and are never written.
 */
import type { Item } from "./schema.js";
import type { BulkUpdateResult, Vault } from "./vault.js";

export type LinkSkipReason = "missing" | "self" | "ancestor" | "cycle";

export interface LinkImportSkip {
  key: string;
  target: string;
  reason: LinkSkipReason;
  /** One sentence a person can act on, e.g. the cycle the edge would close. */
  detail: string;
}

export interface TextMention {
  /** The open item the text says is blocked. */
  key: string;
  target: string;
  /** The item whose text says so: `key` itself, or another (an epic, say). */
  source: string;
  /** In `source`: "description", or "comment N by AUTHOR" counting from 1. */
  where: string;
  /** The words around the mention, on one line. */
  excerpt: string;
  /** The target's status, or undefined when no item has that key. */
  targetStatus?: string;
}

export interface LinkImportPlan {
  label: string;
  /** Per item, the keys to append to its dependsOn, in link order. */
  additions: Array<{ key: string; add: string[] }>;
  /** Links on open items whose target is already in dependsOn. */
  alreadyPresent: number;
  skipped: LinkImportSkip[];
  /** Links with the label on done or disregarded items, left alone. */
  closed: { items: number; links: number };
  mentions: TextMention[];
  /** "Blocked by" mentions about done or disregarded items, counted, not listed. */
  closedMentions: number;
}

const byKey = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

const isClosed = (item: Item) => item.status === "done" || item.status === "disregard";

/**
 * "blocked by TV-4", "Blocked-by: `SA-12`", "blocked by **TV-4**". The key
 * must be in capitals, as keys are, so "blocked by the review" never matches.
 */
const KEY = String.raw`[A-Z][A-Z0-9]{1,9}-\d+`;
/** Captures the whole run of keys: "blocked by SA-25 and SA-26" names two. */
const MENTION_RE = new RegExp(
  String.raw`\b[Bb]locked[ -]by\b[\s:*_\x60"'(]*(${KEY}(?:[\x60*_]*(?:\s*,\s*|\s*&\s*|\s*\/\s*|\s+and\s+)[\x60*_]*${KEY})*)`,
  "g",
);

const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

/**
 * The item a "blocked by" at `at` is said of, when the text names one just
 * before it on the same line: "SA-121 is blocked-by SA-117" is about SA-121,
 * and "SA-145 (first line heard; blocked-by SA-144)" about SA-145. Undefined
 * when no key comes first, so the mention is about the item holding the text.
 * The window is short so a key from an earlier clause is not picked up.
 */
function subjectBefore(body: string, at: number): string | undefined {
  const lineStart = body.lastIndexOf("\n", at - 1) + 1;
  const before = body.slice(Math.max(lineStart, at - 80), at);
  const keys = [...before.matchAll(KEY_RE)].map((m) => m[0]);
  return keys[keys.length - 1];
}

/** Every item in the vault, closed ones included, in key order. */
function everyItem(vault: Vault): Item[] {
  const page = 500;
  const collected: Item[] = [];
  for (let offset = 0; ; offset += page) {
    const { items, total } = vault.listItems({ limit: page, offset });
    collected.push(...items);
    if (collected.length >= total || items.length === 0) break;
  }
  return collected.sort((a, b) => byKey(a.key, b.key));
}

export function planLinkImport(vault: Vault, label: string): LinkImportPlan {
  const wanted = label.trim().toLowerCase();
  const items = everyItem(vault);
  const byItemKey = new Map(items.map((i) => [i.key, i]));

  // The dependency graph as it will stand once the plan is applied, grown
  // edge by edge, so an edge planned earlier in this run counts toward a
  // cycle just as one on disk does.
  const graph = new Map(items.map((i) => [i.key, [...i.dependsOn]]));
  const pathBetween = (from: string, to: string): string[] | undefined => {
    const cameFrom = new Map<string, string | undefined>([[from, undefined]]);
    const queue = [from];
    while (queue.length) {
      const key = queue.shift() as string;
      if (key === to) {
        const route: string[] = [];
        for (let k: string | undefined = key; k !== undefined; k = cameFrom.get(k)) route.unshift(k);
        return route;
      }
      for (const next of graph.get(key) ?? []) {
        if (cameFrom.has(next)) continue;
        cameFrom.set(next, key);
        queue.push(next);
      }
    }
    return undefined;
  };
  const ancestorsOf = (item: Item): Set<string> => {
    const seen = new Set<string>();
    for (let cursor = item.parent; cursor && !seen.has(cursor); cursor = byItemKey.get(cursor)?.parent) {
      seen.add(cursor);
    }
    return seen;
  };

  const plan: LinkImportPlan = {
    label,
    additions: [],
    alreadyPresent: 0,
    skipped: [],
    closed: { items: 0, links: 0 },
    mentions: [],
    closedMentions: 0,
  };

  for (const item of items) {
    const targets = item.links
      .filter((l) => l.type === "item" && (l.label ?? "").trim().toLowerCase() === wanted)
      .map((l) => l.target);

    if (isClosed(item)) {
      if (targets.length) {
        plan.closed.items += 1;
        plan.closed.links += targets.length;
      }
      continue;
    }

    const add: string[] = [];
    const ancestors = ancestorsOf(item);
    for (const target of [...new Set(targets)]) {
      const skip = (reason: LinkSkipReason, detail: string) =>
        plan.skipped.push({ key: item.key, target, reason, detail });
      if (item.dependsOn.includes(target)) {
        plan.alreadyPresent += 1;
      } else if (target === item.key) {
        skip("self", `${item.key} links to itself`);
      } else if (!byItemKey.has(target)) {
        skip("missing", `no item ${target} in this vault`);
      } else if (ancestors.has(target)) {
        skip("ancestor", `${target} is one of ${item.key}'s parents, which cannot close until it does`);
      } else {
        const loop = pathBetween(target, item.key);
        if (loop) {
          skip("cycle", `would close a cycle, ${[item.key, ...loop].join(" -> ")}`);
        } else {
          add.push(target);
          graph.get(item.key)?.push(target);
        }
      }
    }
    if (add.length) plan.additions.push({ key: item.key, add });
  }

  // Prose that names a blocker with no link and no dependency behind it. Any
  // item's text is read, closed ones included, since an epic's comment often
  // says which of its open children waits on which; only open subjects are
  // reported, since only theirs can change what is ready.
  const planned = new Map(plan.additions.map((a) => [a.key, a.add]));
  const recorded = (subject: Item, target: string) =>
    subject.dependsOn.includes(target) ||
    (planned.get(subject.key) ?? []).includes(target) ||
    // A link to the target under another label does not count: a blocked-by
    // beside an existing discovered-from to the same item is exactly what was
    // dropped before TV-14.
    subject.links.some(
      (l) => l.type === "item" && l.target === target && (l.label ?? "").trim().toLowerCase() === wanted,
    );
  const reported = new Set<string>();
  for (const item of items) {
    const texts: Array<{ where: string; body: string }> = [
      { where: "description", body: item.description },
      ...item.comments.map((c, i) => ({ where: `comment ${i + 1} by ${c.author}`, body: c.body })),
    ];
    for (const { where, body } of texts) {
      for (const match of body.matchAll(MENTION_RE)) {
        const at = match.index ?? 0;
        const excerpt = body
          .slice(Math.max(0, at - 60), at + match[0].length + 60)
          .replace(/\s+/g, " ")
          .trim();
        for (const [target] of match[1].matchAll(KEY_RE)) {
          // "TV-14 landed, so this is no longer blocked by TV-14" names the
          // target first; the sentence is then about the item holding it.
          const before = subjectBefore(body, at);
          const subjectKey = before && before !== target ? before : item.key;
          const subject = byItemKey.get(subjectKey);
          if (!subject || subjectKey === target) continue;
          if (isClosed(subject)) {
            plan.closedMentions += 1;
            continue;
          }
          if (recorded(subject, target)) continue;
          const id = `${item.key}\u0000${where}\u0000${subjectKey}\u0000${target}`;
          if (reported.has(id)) continue;
          reported.add(id);
          plan.mentions.push({
            key: subjectKey,
            target,
            source: item.key,
            where,
            excerpt,
            targetStatus: byItemKey.get(target)?.status,
          });
        }
      }
    }
  }

  return plan;
}

/** How many entries the plan adds, and to how many items, per project. */
export function additionsByProject(
  plan: LinkImportPlan,
): Array<{ project: string; items: number; entries: number }> {
  const counts = new Map<string, { items: number; entries: number }>();
  for (const { key, add } of plan.additions) {
    const project = key.slice(0, key.lastIndexOf("-"));
    const c = counts.get(project) ?? { items: 0, entries: 0 };
    c.items += 1;
    c.entries += add.length;
    counts.set(project, c);
  }
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, c]) => ({ project, ...c }));
}

/** The plan as the lines `vault deps import-links` prints. */
export function formatLinkImportPlan(
  fullPlan: LinkImportPlan,
  result?: BulkUpdateResult,
  options: { committed?: boolean } = {},
): string[] {
  const lines: string[] = [];
  // After a write, only what landed counts as added. A refused item stays
  // listed under "Refused on write", so the "+" lines below cannot be read as
  // additions that never happened.
  const plan: LinkImportPlan = result
    ? {
        ...fullPlan,
        additions: fullPlan.additions.filter((a) => result.updated.some((i) => i.key === a.key)),
      }
    : fullPlan;
  const entries = plan.additions.reduce((n, a) => n + a.add.length, 0);

  if (!result) {
    lines.push(
      entries
        ? `Dry run: would add ${entries} dependsOn entr${entries === 1 ? "y" : "ies"} to ${plan.additions.length} item(s) from "${plan.label}" links. Nothing was written; re-run with --write to apply.`
        : `Nothing to add: every "${plan.label}" link on an open item is already in dependsOn, or is skipped below.`,
    );
  } else {
    const written = result.updated.reduce((n, item) => {
      const planned = plan.additions.find((a) => a.key === item.key);
      return n + (planned?.add.length ?? 0);
    }, 0);
    lines.push(
      result.updated.length
        ? `Added ${written} dependsOn entr${written === 1 ? "y" : "ies"} to ${result.updated.length} item(s) in one write.`
        : `Nothing written.`,
    );
    if (result.updated.length && options.committed === false) {
      lines.push(
        "WARNING: git auto-commit is off, so these changes are in the files but NOT committed. The next write through the MCP server or CLI will sweep them into an unrelated commit. Commit them yourself, or re-run with --git (or VAULT_GIT=1).",
      );
    }
  }

  for (const { project, items, entries: n } of additionsByProject(plan)) {
    lines.push(`  ${project}: ${n} entr${n === 1 ? "y" : "ies"} on ${items} item(s)`);
  }
  if (plan.additions.length) {
    lines.push("");
    for (const { key, add } of plan.additions) lines.push(`  ${key.padEnd(10)} + ${add.join(", ")}`);
  }

  if (result?.skipped.length) {
    lines.push("", `Refused on write (${result.skipped.length}):`);
    for (const { key, reason } of result.skipped) lines.push(`  ${key}: ${reason}`);
  }

  lines.push("", `Already in dependsOn: ${plan.alreadyPresent} link(s).`);
  lines.push(
    `Closed items left alone: ${plan.closed.links} link(s) on ${plan.closed.items} done or disregarded item(s).`,
  );

  if (plan.skipped.length) {
    lines.push("", `Skipped, never written (${plan.skipped.length}):`);
    for (const s of plan.skipped) lines.push(`  ${s.key} -> ${s.target} [${s.reason}]: ${s.detail}`);
  }

  lines.push(
    "",
    `"Blocked by KEY" in text about an open item with no matching link or dependency: ${plan.mentions.length}.` +
      ` (${plan.closedMentions} more are about done or disregarded items and are not listed.)`,
  );
  if (plan.mentions.length) {
    lines.push("Not written; for review, as some read the other way round:");
    for (const m of plan.mentions) {
      const source = m.source === m.key ? m.where : `${m.source} ${m.where}`;
      lines.push(`  ${m.key} -> ${m.target} (${m.targetStatus ?? "no such item"}), ${source}: "${m.excerpt}"`);
    }
  }
  return lines;
}
