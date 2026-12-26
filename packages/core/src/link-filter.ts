import type { Item, ItemFilter } from "./schema.js";

/** Most entries one `linkTargets` list takes: as many as the largest page of items. */
export const LINK_TARGETS_MAX = 500;

type ItemLink = Item["links"][number];

/**
 * How `listItems` matches items by their links, in one place because
 * `vault_list_items` also has to say which links matched. Two copies of the
 * rule could disagree, and a row would then name a link that did not match.
 *
 * Every test is on one link at a time, so a target and a label together mean "a
 * link with this target and this label", not "some link with the target and some
 * other link with the label". An item matches once however many of its links do.
 *
 * `linkMatch: "exact"` compares the whole value, so "PR #1" stops finding
 * "PR #12". A missing label compares as "", which ItemFilter's refusal of a
 * blank `linkLabel` means an exact label can never equal.
 *
 * Takes a filter ItemFilter has already accepted. Undefined when it has no link
 * filter.
 */
export function linkFilter(
  filter: Partial<Pick<ItemFilter, "linkTarget" | "linkTargets" | "linkLabel" | "linkMatch">>,
) {
  const targets = filter.linkTargets ?? (filter.linkTarget === undefined ? undefined : [filter.linkTarget]);
  if (targets === undefined && filter.linkLabel === undefined) return undefined;

  const exact = filter.linkMatch === "exact";
  const needle = (value: string) => value.trim().toLowerCase();
  const stored = exact ? needle : (value: string) => value.toLowerCase();

  // Each entry folded, with its first spelling. A repeated entry counts once.
  const entries = new Map<string, string>();
  for (const target of targets ?? []) {
    if (!entries.has(needle(target))) entries.set(needle(target), target);
  }
  const label = filter.linkLabel === undefined ? undefined : needle(filter.linkLabel);

  const labelHolds = (link: ItemLink) => {
    if (label === undefined) return true;
    const value = stored(link.label ?? "");
    return exact ? value === label : value.includes(label);
  };
  /** Which of `among` this target matches. An exact match is one lookup, not a scan. */
  const entriesMatching = (target: string, among: Map<string, string>): string[] => {
    const value = stored(target);
    if (exact) return among.has(value) ? [value] : [];
    return [...among.keys()].filter((entry) => value.includes(entry));
  };
  const linkMatches = (link: ItemLink) =>
    labelHolds(link) && (targets === undefined || entriesMatching(link.target, entries).length > 0);

  return {
    matches: (item: Item): boolean => item.links.some(linkMatches),

    /** The targets of the item's matching links, as stored, each once. */
    matchedTargets: (item: Item): string[] => [...new Set(item.links.filter(linkMatches).map((l) => l.target))],

    /** The entries no link on `items` matches, as the caller wrote them. */
    unmatched(items: Item[]): string[] {
      const left = new Map(entries);
      for (const item of items) {
        if (left.size === 0) break;
        for (const link of item.links) {
          if (!labelHolds(link)) continue;
          for (const entry of entriesMatching(link.target, left)) left.delete(entry);
        }
      }
      return [...left.values()];
    },
  };
}
