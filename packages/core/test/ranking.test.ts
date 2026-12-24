// TV-116: which ranks one manual move has to write, on its own. That the right
// files are written, and only those, is in ranking-writes.test.ts.

import assert from "node:assert/strict";
import test from "node:test";

import { DONE_STATUSES, STATUSES, type Status } from "../src/constants.js";
import { boardColumns, BOARD_ORDER } from "../src/ordering.js";
import { compareByRank, planRanking } from "../src/ranking.js";
import type { Item } from "../src/schema.js";

/** `planRanking` reads the key, status and rank, and nothing else. */
const item = (n: number, rank?: number, status: Status = "todo"): Item =>
  ({ key: `T-${n}`, project: "T", status, rank }) as Item;

const closed = (i: Item) => DONE_STATUSES.includes(i.status);
const keys = (items: Item[]) => items.map((i) => i.key).join(" ");
const inOrder = (items: Item[]) => [...items].sort(compareByRank);

function write(items: Item[], key: string, rank: number): Item[] {
  return items.map((i) => (i.key === key ? { ...i, rank } : i));
}

/** Plan the move, and return what it writes and the project's order after it. */
function move(items: Item[], n: number, position: { after?: number; before?: number } = {}) {
  const at = (m?: number) => (m === undefined ? undefined : items.find((i) => i.key === `T-${m}`));
  const plan = planRanking(items, at(n)!, { after: at(position.after), before: at(position.before) });
  if (!plan) return undefined;
  const after = [...plan].reduce((now, [key, rank]) => write(now, key, rank), items);
  return { plan: [...plan], order: keys(inOrder(after)) };
}

test("a drop between ranked items ranks only the moved one, unranked items or not", () => {
  const items = [item(1, 1000), item(2, 2000), item(3), item(4)];
  assert.deepEqual(move(items, 4, { after: 1 }), { plan: [["T-4", 1500]], order: "T-1 T-4 T-2 T-3" });
  assert.deepEqual(move(items, 4, { before: 2 }), { plan: [["T-4", 1500]], order: "T-1 T-4 T-2 T-3" });
  assert.deepEqual(move(items, 4, { before: 1 }), { plan: [["T-4", 500]], order: "T-4 T-1 T-2 T-3" });
  assert.deepEqual(move(items, 4, { after: 2 }), { plan: [["T-4", 3000]], order: "T-1 T-2 T-4 T-3" });
});

test("a drop below unranked items ranks those first, in key order, and none further down", () => {
  const items = [item(1, 1000), item(2), item(3), item(10), item(11)];
  assert.deepEqual(move(items, 11, { after: 3 }), {
    plan: [["T-2", 2000], ["T-3", 3000], ["T-11", 4000]],
    order: "T-1 T-2 T-3 T-11 T-10",
  });
  // Before an unranked item, that one can stay unranked: it sorts after anyway.
  assert.deepEqual(move(items, 11, { before: 3 }), {
    plan: [["T-2", 2000], ["T-11", 3000]],
    order: "T-1 T-2 T-11 T-3 T-10",
  });
  assert.deepEqual(move(items, 1, {}), {
    plan: [["T-2", 1000], ["T-3", 2000], ["T-10", 3000], ["T-11", 4000], ["T-1", 5000]],
    order: "T-2 T-3 T-10 T-11 T-1",
  });
});

test("only the moved item's side is ranked, and closed ranks are never reused", () => {
  const items = [item(1, 1000), item(2), item(3, 1500, "done"), item(4, undefined, "done"), item(5)];
  // Halfway to the next rank in use, which is a closed item's.
  assert.deepEqual(move(items, 5, { after: 1 })?.plan, [["T-5", 1250]]);
  assert.deepEqual(move(items, 5, {})?.plan, [["T-2", 2500], ["T-5", 3500]]);
  assert.deepEqual(move([...items, item(6, 9000, "disregard")], 6, { after: 4 }), {
    plan: [["T-4", 2500], ["T-6", 3500]],
    order: "T-1 T-2 T-5 T-3 T-4 T-6",
  });
});

test("next to an item on the other side, it gets the rank for when its status matches", () => {
  const items = [item(1), item(2), item(3), item(4, undefined, "done"), item(5, undefined, "done"), item(6, undefined, "done")];
  const then = (n: number, position: { after?: number; before?: number }, status: Status) => {
    const { plan, order } = move(items, n, position)!;
    const written = plan.reduce((now, [key, rank]) => write(now, key, rank), items);
    return { plan, order, then: keys(inOrder(written.map((i) => (i.key === `T-${n}` ? { ...i, status } : i)))) };
  };
  // Only the neighbour's side is ranked, and only as far as the place.
  assert.deepEqual(then(3, { after: 4 }, "done"), {
    plan: [["T-4", 1000], ["T-3", 2000]],
    order: "T-3 T-1 T-2 T-4 T-5 T-6",
    then: "T-1 T-2 T-4 T-3 T-5 T-6",
  });
  assert.deepEqual(then(6, { before: 2 }, "todo"), {
    plan: [["T-1", 1000], ["T-6", 2000]],
    order: "T-1 T-2 T-3 T-6 T-4 T-5",
    then: "T-1 T-6 T-2 T-3 T-4 T-5",
  });
});

test("with a neighbour on each side, the item is beside the one on its own side at once", () => {
  const items = [item(1, 5000), item(2, 6000), item(3), item(4, 8000), ...[1000, 2000, 3000].map((r, i) => item(i + 5, r, "done"))];
  assert.deepEqual(move(items, 7, { after: 1, before: 6 }), { plan: [["T-7", 1500]], order: "T-1 T-2 T-4 T-3 T-5 T-7 T-6" });
  assert.deepEqual(move(items, 4, { after: 1, before: 6 }), { plan: [["T-4", 5500]], order: "T-1 T-4 T-2 T-3 T-5 T-6 T-7" });

  const unranked = items.map((i) => ({ ...i, rank: undefined }));
  assert.deepEqual(move(unranked, 7, { after: 1, before: 6 }), {
    plan: [["T-5", 1000], ["T-7", 2000]],
    order: "T-1 T-2 T-3 T-4 T-5 T-7 T-6",
  });
  assert.deepEqual(move(unranked, 4, { after: 1, before: 6 }), {
    plan: [["T-1", 1000], ["T-4", 2000]],
    order: "T-1 T-4 T-2 T-3 T-5 T-6 T-7",
  });
});

test("neighbours in the wrong order are refused", () => {
  const items = [item(1, 1000), item(2, 2000), item(3, 3000), item(4, 500, "done")];
  assert.equal(move(items, 3, { after: 2, before: 1 }), undefined);
  assert.equal(move(items, 3, { after: 1, before: 1 }), undefined);
  assert.equal(move(items, 3, { after: 4, before: 1 }), undefined, "a closed item is after an open one");
  assert.equal(move(items, 3, { after: 1, before: 2 })?.order, "T-1 T-3 T-2 T-4");
});

test("a closed gap spreads only the ranked items it has to, last one first", () => {
  const items = [item(1, 1000), item(2, 1001), item(3, 1002), item(4, 2000), item(5, 3000), item(6)];
  assert.deepEqual(move(items, 6, { after: 1 }), {
    plan: [["T-3", 1750], ["T-2", 1500], ["T-6", 1250]],
    order: "T-1 T-6 T-2 T-3 T-4 T-5",
  });
  // At the bottom there is always room.
  assert.deepEqual(move([item(1, 7), item(2, 8), item(3)], 3, { after: 1 })?.plan, [["T-2", 2007], ["T-3", 1007]]);
  // And nothing sorts below zero.
  assert.deepEqual(move([item(1, 0), item(2, 500), item(3)], 3, { before: 1 })?.plan, [["T-1", 332], ["T-3", 166]]);
});

test("ranks too large to add to are numbered again, and unranked items still are not", () => {
  const items = [item(1, 1000), item(2, 9e15), item(3, Number.MAX_SAFE_INTEGER), item(4), item(5), item(6)];
  assert.deepEqual(move(items, 6, { after: 4 }), {
    plan: [["T-2", 2000], ["T-3", 3000], ["T-4", 4000], ["T-6", 5000]],
    order: "T-1 T-2 T-3 T-4 T-6 T-5",
  });
});

/** Numbers that look random and are the same on every run. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => (state = (state * 48271) % 2147483647) % below;
}

test("random projects: every other item keeps its place, after every single write", () => {
  const next = numbers(116);
  let spreads = 0;
  let refused = 0;
  let crossed = 0;

  for (let round = 0; round < 20_000; round += 1) {
    // Small ranges make equal ranks and closed gaps common.
    const range = [3, 12, 200, 40_000][next(4)];
    const items = Array.from({ length: 1 + next(12) }, (_, i) =>
      item(i + 1, next(2) ? next(range) : undefined, STATUSES[next(STATUSES.length)]),
    );
    const moved = items[next(items.length)];
    const neighbour = () => {
      const found = items[next(items.length)];
      return next(3) && found !== moved ? found : undefined;
    };
    const position = { after: neighbour(), before: neighbour() };
    const others = inOrder(items).filter((i) => i !== moved);
    const label = () => JSON.stringify({ items, moved: moved.key, position });

    const plan = planRanking(items, moved, position);
    if (!plan) {
      const { after, before } = position;
      assert.ok(after && before && others.indexOf(before) <= others.indexOf(after), `refused: ${label()}`);
      refused += 1;
      continue;
    }

    // Taken out, and put back in where it was dropped.
    // Next to one on the other side only, that is once its status matches.
    const named = [position.after, position.before].filter((i) => i !== undefined);
    const target = named.find((i) => closed(i) === closed(moved)) ?? named[0] ?? moved;
    const side = others.filter((i) => closed(i) === closed(target));
    let at = side.length;
    if (target === position.after) at = side.indexOf(target) + 1;
    else if (target === position.before) at = side.indexOf(target);
    const expected = side.map((i) => i.key);
    expected.splice(at, 0, moved.key);

    let now = items;
    const places = [inOrder(now).findIndex((i) => i.key === moved.key)];
    for (const [key, rank] of plan) {
      assert.ok(Number.isSafeInteger(rank) && rank >= 0, `${key} gets ${rank}: ${label()}`);
      now = write(now, key, rank);
      assert.equal(keys(inOrder(now).filter((i) => i.key !== moved.key)), keys(others), `after ${key}: ${label()}`);
      places.push(inOrder(now).findIndex((i) => i.key === moved.key));
    }
    assert.equal([...plan.keys()].at(-1), moved.key, `the moved item is last: ${label()}`);
    // It only ever goes towards where it was dropped.
    const way = Math.sign(places.at(-1)! - places[0]);
    places.slice(1).forEach((p, i) => assert.ok((p - places[i]) * way >= 0, `it moved away: ${places} ${label()}`));

    const result = inOrder(now);
    const matched = inOrder(now.map((i) => (i.key === moved.key ? { ...i, status: target.status } : i)));
    assert.equal(keys(matched.filter((i) => closed(i) === closed(target))), expected.join(" "), label());
    crossed += closed(target) === closed(moved) ? 0 : 1;
    for (const { status, items: column } of boardColumns(now, ["T"], BOARD_ORDER)) {
      assert.equal(keys(column), keys(result.filter((i) => i.status === status)), `${status}: ${label()}`);
    }

    // No more is written than the place needs.
    const above = side.slice(0, at).filter((i) => i.rank === undefined);
    const ranked = [...plan.keys()].filter((key) => key !== moved.key && items.find((i) => i.key === key)!.rank !== undefined);
    if (ranked.length) {
      spreads += 1;
      assert.equal(plan.size, ranked.length + 1, `spread and ranked at once: ${label()}`);
    } else {
      assert.deepEqual([...plan.keys()].slice(0, -1), above.map((i) => i.key), label());
    }
    const rank = plan.get(moved.key);
    assert.ok(!now.some((i) => i.key !== moved.key && i.rank === rank), `a shared rank: ${label()}`);
  }

  assert.ok(
    spreads > 500 && refused > 500 && crossed > 500,
    `each happened often: ${spreads} spread, ${refused} refused, ${crossed} next to the other side`,
  );
});
