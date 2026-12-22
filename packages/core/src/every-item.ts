import type { Item, ItemFilter } from "./schema.js";
import type { Vault } from "./vault.js";

/**
 * Every item a filter matches, in listItems' order, however many there are.
 *
 * `listItems` returns one page of at most 500, so asking it for 500 and taking
 * what comes back gives a partial list that looks complete: the desktop app
 * lost every item past the 500th that way (TV-102). Anything that means "all of
 * them" uses this instead. Something that only counts needs neither, since
 * `total` is the full count on any page.
 *
 * The pages are read with no await between them, so nothing can change the
 * vault in memory part way through and repeat or skip an item.
 */
export function listEveryItem(vault: Vault, filter: Partial<Omit<ItemFilter, "limit" | "offset">> = {}): Item[] {
  const page = 500;
  const collected: Item[] = [];
  for (let offset = 0; ; offset += page) {
    const { items, total } = vault.listItems({ ...filter, limit: page, offset });
    collected.push(...items);
    if (collected.length >= total || items.length === 0) return collected;
  }
}
