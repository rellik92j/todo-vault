// Runtime values come from the constants subpath, which imports nothing.
// Importing them from the package root would pull vault.js — and node:fs — into
// the renderer bundle. Types are erased, so they can come from the root.
import { TRANSITIONS, isClosed, type Status } from "todo-vault/constants";
import { isTickedFor, todayIso } from "todo-vault/recurrence";
import type { Item } from "todo-vault";

// The parent hierarchy (legalParents, CHILD_TYPES), the closed test and the
// board's column order live in core, so a second UI over the vault reads them
// the same way (TV-55). Re-exported so this stays the place the renderer
// reaches for them, with one implementation, not two.
export { CHILD_TYPES, legalParents } from "todo-vault/item-form";
export { BOARD_ORDER } from "todo-vault/ordering";
export { isClosed };

/**
 * Which statuses an item can actually move to, straight from the core's table.
 *
 * The UI reads this rather than offering everything and letting the write fail:
 * todo → in_review is rejected by design, and a rejected drag looks like a bug
 * even when the error message is perfect.
 */
export function legalTransitions(from: Status): readonly Status[] {
  return TRANSITIONS[from] ?? [];
}

export function canTransition(from: Status, to: Status): boolean {
  return from === to || legalTransitions(from).includes(to);
}

/**
 * Every name the vault has used for a given person-field, for the suggestion
 * menus.
 *
 * Derived, never stored. The names *are* whatever is on the items, so a list kept
 * beside them could only ever be a second copy to drift; and one copy read by
 * both the create form and the detail panel is the same bargain legalParents
 * makes, for the same reason.
 *
 * Spellings fold case-insensitively: "John Doe", "john doe" and "John doe" are
 * one person, and three entries in a menu offering you a person is a bug. The one
 * offered is whichever spelling the vault uses most, ties broken alphabetically,
 * so picking from the menu converges the vault on it over time. Nothing here
 * rewrites anything — what is on disk stays exactly as it was typed, and the
 * filter that consumes this folds case the same way so the menu's claim that
 * these are one person holds when you act on it.
 */
export function knownPeople(items: Item[], field: "reporter" | "assignee"): string[] {
  const byPerson = new Map<string, Map<string, number>>();
  for (const item of items) {
    const name = item[field]?.trim();
    if (!name) continue;
    const spellings = byPerson.get(name.toLowerCase()) ?? new Map<string, number>();
    spellings.set(name, (spellings.get(name) ?? 0) + 1);
    byPerson.set(name.toLowerCase(), spellings);
  }
  return [...byPerson.values()]
    .map(
      (spellings) =>
        [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
    )
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** `knownPeople` for reporter — kept as a name because it reads better at its
 * call sites. */
export function knownReporters(items: Item[]): string[] {
  return knownPeople(items, "reporter");
}

/** Small presentational pieces shared by the table, board, agenda, and detail. */

export const STATUS_LABELS: Record<string, string> = {
  todo: "To do",
  in_progress: "In progress",
  in_review: "In review",
  blocked: "Blocked",
  done: "Done",
  disregard: "Disregarded",
};

// Was a hand-rolled copy of the core's, from before there was a pure module to
// take it from. Re-exported rather than deleted so this stays the place the
// renderer reaches for it, but there is now one implementation, not two.
export { todayIso };

export function isOverdue(item: Item, today = todayIso()): boolean {
  return Boolean(item.dueDate && item.dueDate < today && !isClosed(item.status));
}

export function StatusPill({ status }: { status: string }): React.JSX.Element {
  return (
    <span className="pill">
      <span className="dot" style={{ background: `var(--${status})` }} />
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

export function PriorityMark({ priority }: { priority: string }): React.JSX.Element {
  return (
    <span className="pill" title={`Priority: ${priority}`}>
      <span className="dot" style={{ background: `var(--${priority})` }} />
      {priority}
    </span>
  );
}

export function DueDate({ item }: { item: Item }): React.JSX.Element | null {
  if (!item.dueDate) return null;
  return (
    <span className={isOverdue(item) ? "due-overdue" : undefined}>
      {item.dueDate}
      {isOverdue(item) ? " — overdue" : ""}
    </span>
  );
}

/**
 * Cadence is local-only and has nothing to do with a due date, so it reads as an
 * interval rather than a deadline.
 *
 * `ticked` marks this turn as already done. It is shown everywhere the pill is,
 * including the places that have no ✓ to press — knowing the weekly report is
 * handled is useful on a board card even when acting on it happens elsewhere.
 */
export function Cadence({
  cadence,
  ticked = false,
}: {
  cadence: string;
  ticked?: boolean;
}): React.JSX.Element | null {
  if (cadence === "none") return null;
  return (
    <span
      className={`pill${ticked ? " pill-ticked" : ""}`}
      title={
        ticked
          ? `Recurring — done for this ${cadence.replace(/ly$/, "")} period`
          : "Recurring — a cadence, not a deadline"
      }
    >
      ↻ {cadence}
      {ticked && " ✓"}
    </span>
  );
}

/**
 * The ✓ that logs a recurring item as done for the current period.
 *
 * Kept out of the Board card deliberately: those sit inside a dnd-kit
 * draggable, where a nested button competes with the drag handler for the
 * pointer. The board shows the ticked pill instead and the acting happens here
 * and in the detail panel.
 */
export function TickButton({
  item,
  onTick,
}: {
  item: Item;
  onTick: (undo: boolean) => void;
}): React.JSX.Element | null {
  if (item.cadence === "none") return null;
  const ticked = isTickedFor(item, todayIso());
  return (
    <button
      type="button"
      className={`tick${ticked ? " tick-done" : ""}`}
      aria-pressed={ticked}
      // The visible glyph would otherwise be the accessible name, and "✓" tells
      // a screen-reader user nothing about what pressing it does.
      aria-label={
        ticked
          ? `Undo ${item.key}'s completion for this period`
          : `Log ${item.key} as done for this ${item.cadence} period`
      }
      title={
        ticked
          ? `Done for this period — click to undo. Status stays ${item.status}.`
          : `Log as done for this ${item.cadence.replace(/ly$/, "")} period. Does not change status.`
      }
      onClick={() => onTick(ticked)}
    >
      ✓
    </button>
  );
}

/**
 * The date on an agenda row, labelled according to the section it sits in.
 *
 * A cadence is an interval and a due date is a deadline, and one item can carry
 * both. Under "overdue" and "due" the heading already says what the date means,
 * so it stands bare. Under "recurring" it does not, and a bare date there reads
 * as a contradiction of the heading — the seeded vault's OPS-2 shows under
 * "recurring this week" carrying 2026-07-29, which is true but looks wrong.
 *
 * In the recurring section the date is always *after* the window: Vault.agenda
 * partitions first, sending anything already past to "overdue" and anything
 * landing inside the window to "due", so only the later ones are left. The two
 * other branches below are therefore unreachable today, and kept deliberately —
 * they are what stops a change to that partitioning from silently reintroducing
 * the bare, unexplained date this component exists to prevent.
 */
export function AgendaDueDate({
  item,
  section,
}: {
  item: Item;
  section: { kind: "overdue" | "due" | "recurring"; from?: string; to?: string };
}): React.JSX.Element | null {
  if (!item.dueDate) return null;
  if (section.kind !== "recurring") {
    return <span className="section-range">{item.dueDate}</span>;
  }
  if (isOverdue(item)) {
    return <span className="section-range due-overdue">due {item.dueDate} · already overdue</span>;
  }
  if (section.to && item.dueDate > section.to) {
    return <span className="section-range">due {item.dueDate} · after this window</span>;
  }
  return <span className="section-range">due {item.dueDate}</span>;
}
