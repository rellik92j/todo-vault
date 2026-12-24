import { DONE_STATUSES } from "./constants.js";
import { compareByManualRank } from "./ordering.js";
import type { Item } from "./schema.js";
import { RANK_GAP, rankBetween } from "./util.js";

/**
 * Which ranks one manual move has to write (TV-116). `Vault.moveItem` is the
 * only user of `planRanking`. Nothing here reads or writes a file.
 */

/**
 * The least room `planRanking` leaves between ranks when it spreads out a run
 * that has none. A smaller number writes fewer files each time and has to do it
 * more often. Dropping 200 cards in one spot of a 276-item project wrote fewest
 * files in all at about this value (8, 16, 32, 64 and 100 were tried).
 */
const MIN_ROOM = 32;

const isClosed = (item: Item): boolean => DONE_STATUSES.includes(item.status);

/**
 * Manual order, for `vault_list_items sort: "rank"` and for where `moveItem`
 * puts an item.
 *
 * Closed items go last; within open and within closed it is the board's own
 * comparator, `compareByManualRank`: ranked items in the order they were
 * dragged into, then unranked ones by key. Within one status column the
 * closed-last step does nothing, so a column read through here matches the
 * board's `boardColumns` exactly (TV-59).
 *
 * Unranked items used to fall back to work order (due date, then priority).
 * That made the listing disagree with the board, and made the first drag in a
 * never-ranked project freeze it in work order, so cards the user had not
 * touched jumped about.
 */
export function compareByRank(a: Item, b: Item): number {
  const aDone = isClosed(a) ? 1 : 0;
  const bDone = isClosed(b) ? 1 : 0;
  if (aDone !== bDone) return aDone - bDone;

  return compareByManualRank(a, b);
}

/**
 * The ranks to write so that `moved` lands where `position` says and every
 * other item keeps its place, by key, in the order to write them.
 * `undefined` if `before` does not come after `after`, which no rank can meet.
 *
 * `items` is every item of the project, `moved` included. It goes right after
 * `after`, or else right before `before`, or else at the end of its own side.
 * The sides are the open and the closed items, since closed ones always follow
 * open ones. With `after` and `before` on different sides, the one on its own
 * side decides, as that is the one it is listed beside at once.
 *
 * **A neighbour on the other side**, with none on its own, cannot be next to it
 * yet. The rank it gets is the one next to that neighbour all the same, with the
 * neighbour's side ranked as far as that takes, so it is where it was dropped
 * once its status changes to that side. Until then its own side lists it wherever
 * that rank falls.
 *
 * - **Below unranked items**, those have to come before it, and an unranked item
 *   sorts after every ranked one. So they are ranked too, in the order they
 *   have, above every rank in the project. Unranked items further down are left
 *   alone and stay below.
 * - **Among ranked items**, only `moved` gets a rank, halfway to the next one in
 *   use. Closed items count there as well, so no two items come to share one.
 * - **With no whole number left to give**, the ranked items after the drop are
 *   spread out, as few as leaves MIN_ROOM between them.
 * - **With ranks too large to add to** (near 2^53, set by hand), every ranked
 *   item is numbered again. Only this writes them all.
 *
 * **The order of writing** keeps the project's order right if a write fails
 * partway, in all but the last case. The other items never change places among
 * themselves, and `moved`, always written last, is where it was, where it is
 * going, or between the two. Unranked items are ranked first one first. A run is
 * spread last one first, which is safe because its ranks only ever go up. If one
 * were to go down, the items before it would have had room without it, and the
 * run would have been shorter.
 */
export function planRanking(
  items: readonly Item[],
  moved: Item,
  position: { after?: Item; before?: Item } = {},
): Map<string, number> | undefined {
  const { after, before } = position;
  if (after && before && compareByRank(before, after) <= 0) return undefined;

  const others = items.filter((i) => i.key !== moved.key);
  const own = [after, before].find((i) => i && isClosed(i) === isClosed(moved));
  const neighbour = own ?? after ?? before;
  const side = others.filter((i) => isClosed(i) === isClosed(neighbour ?? moved)).sort(compareByRank);

  let at = side.length;
  if (neighbour) at = side.findIndex((i) => i.key === neighbour.key) + (neighbour === after ? 1 : 0);

  const ranked = others.filter((i) => i.rank !== undefined).sort(compareByManualRank);
  const plan = new Map<string, number>();
  // Ranked items lead their side, so everything from here on has no rank.
  const firstUnranked = side.filter((i) => i.rank !== undefined).length;

  if (at > firstUnranked) {
    let rank = ranked.at(-1)?.rank ?? 0;
    for (const item of side.slice(firstUnranked, at)) plan.set(item.key, (rank += RANK_GAP));
    plan.set(moved.key, rank + RANK_GAP);
  } else {
    // Where it goes among every ranked item of the project, open or closed.
    let next = ranked.length;
    if (at > 0) next = ranked.indexOf(side[at - 1]) + 1;
    else if (firstUnranked > 0) next = ranked.indexOf(side[0]);

    const lower = ranked[next - 1]?.rank;
    const free = rankBetween(lower, ranked[next]?.rank);
    if (free !== undefined) plan.set(moved.key, free);
    else spread(plan, moved.key, ranked.slice(next), lower ?? 0);
  }

  if ([...plan.values()].every(Number.isSafeInteger)) return plan;
  return planFromScratch(items, moved, position, ranked);
}

/** Rank `moved` and as few of the items `following` it as makes room, above `lower`. */
function spread(plan: Map<string, number>, movedKey: string, following: Item[], lower: number): void {
  let count = 0;
  let step = 0;
  do {
    count += 1;
    const end = following[count]?.rank;
    // `count` items and the moved one, so one more gap than that.
    step = end === undefined ? RANK_GAP : Math.floor((end - lower) / (count + 2));
  } while (step < MIN_ROOM);

  for (let i = count - 1; i >= 0; i -= 1) {
    const rank = lower + step * (i + 2);
    if (rank !== following[i].rank) plan.set(following[i].key, rank);
  }
  plan.set(movedKey, lower + step);
}

/** Number every ranked item again from RANK_GAP, then place `moved` among them. */
function planFromScratch(
  items: readonly Item[],
  moved: Item,
  position: { after?: Item; before?: Item },
  ranked: Item[],
): Map<string, number> | undefined {
  const ranks = new Map(ranked.map((item, index) => [item.key, (index + 1) * RANK_GAP]));
  const renumbered = (item: Item): Item =>
    ranks.has(item.key) ? { ...item, rank: ranks.get(item.key) } : item;

  const rest = planRanking(items.map(renumbered), moved, {
    after: position.after && renumbered(position.after),
    before: position.before && renumbered(position.before),
  });
  if (!rest) return undefined;

  const unchanged = new Map(ranked.map((item) => [item.key, item.rank]));
  return new Map([...ranks, ...rest].filter(([key, rank]) => unchanged.get(key) !== rank));
}
