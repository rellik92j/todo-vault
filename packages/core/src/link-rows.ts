/**
 * How a UI names one link row when it asks the vault to remove or relabel it.
 *
 * Moved from the desktop's `shared/links.ts` (TV-55) so a second UI names rows
 * the same way. Not `links.ts`: that name is taken by the sync-root helpers,
 * which need `node:path`. A leaf, exposed as `todo-vault/link-rows`: its one
 * import is a type, erased at emit.
 */
import type { Item } from "./schema.js";

type Link = Item["links"][number];

/** What names one link row: the three fields a link is identified by. */
export type LinkRow = Pick<Link, "type" | "target" | "label">;

/**
 * The arguments core's `removeLink` takes to remove exactly one row.
 *
 * One item can carry several links to the same target, under different types
 * or under one type with different labels, so the target alone names them all.
 * The row a person clicked is named by all three fields. A row with no label is
 * the unlabelled link, which core spells `""`: leaving the label out instead
 * would mean "any label" and take the labelled rows beside it too.
 */
export function removeLinkArgs(row: LinkRow): [target: string, type: Link["type"], label: string] {
  return [row.target, row.type, row.label ?? ""];
}

/** The argument core's `relabelLink` takes, past the item key. */
export type RelabelLinkArgs = {
  type: Link["type"];
  target: string;
  label: string;
  newLabel: string;
};

/**
 * The arguments core's `relabelLink` takes to change one row's label in place.
 *
 * The row is named by its current label as well as its type and target, for
 * the reason `removeLinkArgs` gives: with the label left out, core refuses as
 * soon as two links share a type and target. A row with no label is spelled
 * `""`. The new label is trimmed, and a blank one is `""`, which core reads as
 * "remove the label".
 */
export function relabelLinkArgs(row: LinkRow, newLabel: string): RelabelLinkArgs {
  return { type: row.type, target: row.target, label: row.label ?? "", newLabel: newLabel.trim() };
}

/**
 * Whether a typed label would change anything. Core already writes nothing
 * for an unchanged label, but the renderer asks first so that opening the
 * editor and leaving it without a change makes no round trip at all.
 */
export function labelChanged(row: LinkRow, newLabel: string): boolean {
  return newLabel.trim() !== (row.label ?? "");
}
