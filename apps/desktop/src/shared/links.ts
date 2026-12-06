import type { Item } from "todo-vault";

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
