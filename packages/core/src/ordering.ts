/**
 * The display order of the board, the backlog and the agenda's bands.
 *
 * Moved from the desktop renderer (TV-55) so that a second UI over the same
 * vault — SessionsAI's native views — draws items in the order the desktop
 * does. Rules kept in one app drift the moment a second one copies them.
 *
 * A leaf, exposed as `todo-vault/ordering`: its only runtime import is
 * `./constants.js`, which imports nothing. Everything else is `import type`,
 * erased at emit, so a sandboxed renderer or a CommonJS bundle can take it
 * without node built-ins, zod or vault.ts coming along.
 */
import { isClosed, type Status } from "./constants.js";
import type { Item } from "./schema.js";

/**
 * A column each, including disregard.
 *
 * Not folding it into Done: a column only shows items whose status it names, so
 * a status missing from this list would make those cards vanish from the board
 * with no explanation. Six columns overflow a narrow window, and `.content`
 * scrolls, which is the cheaper of the two failures.
 */
export const BOARD_ORDER = [
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "disregard",
] as const;

export interface BacklogRow {
  item: Item;
  depth: number;
  /**
   * Whether this item has children in the filtered set — what decides if a row
   * gets a twisty. The walk knows this already; recomputing it in the table
   * would be a second answer to a question with one right one.
   */
  hasChildren: boolean;
}

/**
 * The backlog's display order: parents followed by their children, depth-first.
 *
 * Children are nested under their parent so the hierarchy is visible without a
 * tree widget, but only when the parent is in the filtered set; otherwise an
 * orphaned child would silently disappear from view.
 *
 * `collapsed` holds the keys whose children are hidden. It arrives as an
 * argument rather than being read from anywhere because two callers must agree
 * on the result — see the note above `orderedKeys` in the desktop's App.tsx.
 */
export function backlogOrder(
  items: Item[],
  collapsed: ReadonlySet<string> = new Set(),
): BacklogRow[] {
  const present = new Set(items.map((i) => i.key));
  const roots = items.filter((i) => !i.parent || !present.has(i.parent));
  const childrenOf = new Map<string, Item[]>();
  for (const item of items) {
    if (item.parent && present.has(item.parent)) {
      const list = childrenOf.get(item.parent) ?? [];
      list.push(item);
      childrenOf.set(item.parent, list);
    }
  }

  const ordered: BacklogRow[] = [];
  const walk = (item: Item, depth: number): void => {
    const children = childrenOf.get(item.key) ?? [];
    ordered.push({ item, depth, hasChildren: children.length > 0 });
    // Collapse is checked here, on an item that has just been emitted, rather
    // than by filtering the finished array. That is what stops a collapsed key
    // the filter dropped from reaching through and hiding its children anyway:
    // those children were promoted to roots above, and this line never runs for
    // a parent that was never emitted. Collapse hides the children of a visible
    // parent, and only that.
    if (collapsed.has(item.key)) return;
    for (const child of children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  return ordered;
}

/**
 * Which board columns a card could possibly land in under these filters.
 *
 * "Impossible", not "empty": a column is dropped only when the filters make it
 * unreachable, never because nothing happens to be in it right now. An empty
 * Blocked column is still where you drag a card *to* block it, and the set must
 * not flicker as cards move — it can only change when a filter does, which is a
 * deliberate act rather than a side effect of the last card leaving a column.
 */
export function visibleBoardStatuses(openOnly: boolean, status: Status | "all"): Status[] {
  return BOARD_ORDER.filter((s) => {
    if (status !== "all" && s !== status) return false;
    if (openOnly && isClosed(s)) return false;
    return true;
  });
}

/**
 * One horizontal band of the board.
 *
 * `project` is null in exactly one case: ungrouped mode, which is a single lane
 * holding every project. Null rather than a sentinel string because it is the
 * one value a project key can never be, so nothing downstream has to know which
 * made-up key means "all of them".
 */
export interface BoardLane {
  project: string | null;
  columns: Array<{ status: Status; items: Item[] }>;
}

/**
 * The board as it is drawn: a list of lanes, each a full row of status columns.
 *
 * One function for both modes, called by the board *and* by `orderedKeys` in
 * the desktop's App.tsx — see the note there. The keyboard cursor walks the order the eye
 * sees, and the only way to guarantee that is for there to be one answer to
 * what that order is.
 *
 * Grouping changes the flattened order from status-major to lane-major, which is
 * the point: with lanes on screen, walking every project's To do column before
 * any project's In progress column would send the cursor back up the page.
 */
export function boardLanes(
  items: Item[],
  projectOrder: string[],
  grouped: boolean,
  statuses: readonly Status[] = BOARD_ORDER,
): BoardLane[] {
  if (!grouped) return [{ project: null, columns: boardColumns(items, projectOrder, statuses) }];

  const byProject = new Map<string, Item[]>();
  for (const item of items) {
    const list = byProject.get(item.project);
    if (list) list.push(item);
    else byProject.set(item.project, [item]);
  }

  // Sidebar order for the projects the sidebar knows, then anything left over.
  // The leftovers cannot normally happen — every item's project has a project
  // file — but `boardColumns` already sorts an unknown project last rather than
  // dropping it, and the same rule here keeps the promise the whole file is
  // written around: nothing in `items` may silently fail to appear.
  const known = projectOrder.filter((key) => byProject.has(key));
  const knownSet = new Set(known);
  const rest = [...byProject.keys()]
    .filter((key) => !knownSet.has(key))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  // A project with nothing in the filtered set gets no lane. Under a filter —
  // and "Hide closed" is one, on by default — the alternative is a screen of
  // empty bands with the cards buried among them.
  return [...known, ...rest].map((project) => ({
    project,
    columns: boardColumns(byProject.get(project) ?? [], projectOrder, statuses),
  }));
}

/**
 * The board's columns: grouped by project, then by manual rank inside each project.
 *
 * Ranks are per project, so two ranks from different projects are numbers from
 * different spaces — comparing them directly made a single drag appear to
 * reshuffle every project at once. Grouping first gives a stable order that can
 * be explained: project blocks in the order the sidebar shows, each internally
 * in the order you dragged.
 *
 * Still sorts by project when called for one lane, where every item shares a
 * project and that comparison is a no-op. Cheaper than a second code path.
 */
export function boardColumns(
  items: Item[],
  projectOrder: string[],
  statuses: readonly Status[] = BOARD_ORDER,
): Array<{ status: Status; items: Item[] }> {
  const projectRank = new Map(projectOrder.map((key, index) => [key, index]));

  return statuses.map((status) => ({
    status,
    items: items
      .filter((i) => i.status === status)
      .sort((a, b) => {
        const byProject =
          (projectRank.get(a.project) ?? Number.MAX_SAFE_INTEGER) -
          (projectRank.get(b.project) ?? Number.MAX_SAFE_INTEGER);
        if (byProject !== 0) return byProject;
        return compareByManualRank(a, b);
      }),
  }));
}

/**
 * Manual order within one project: rank ascending, ranked before unranked,
 * then key.
 *
 * The one comparator behind both the board's columns and core's
 * `compareByRank` (`vault_list_items sort: "rank"`, and where
 * `moveItem` puts an item), so the two cannot disagree about a column (TV-59).
 *
 * Unranked items fall back to key order, not work order. It is what the board
 * has always shown; it is stable, so an unranked card does not move when its
 * due date or priority is edited; and since keys only grow, a freshly created
 * item lands at the end of the column. It is also the order
 * `moveItem` ranks unranked items in when a card is dropped below them, so a
 * drag leaves every other card where the board was already showing it.
 */
export function compareByManualRank(a: Item, b: Item): number {
  if (a.rank !== undefined && b.rank !== undefined && a.rank !== b.rank) {
    return a.rank - b.rank;
  }
  if (a.rank !== undefined && b.rank === undefined) return -1;
  if (a.rank === undefined && b.rank !== undefined) return 1;
  return a.key.localeCompare(b.key, undefined, { numeric: true });
}

/** One rendered run of agenda rows: a whole section, or one of its bands. */
export interface RowGroup {
  /** Null for an unbanded section, which draws no sub-heading at all. */
  label: string | null;
  from?: string;
  to?: string;
  keys: string[];
}

/**
 * An agenda section's keys split into the bands the core described.
 *
 * No sorting happens here and none is needed: `keys` arrives ordered by due
 * date — `sortByWorkOrder` compares dates first and everything in a `due`
 * section has one — so each band is a contiguous run and this only decides
 * where to cut. That is also why the keyboard walk is unaffected: concatenating
 * these groups reproduces the order the section already had.
 *
 * Which dates count as "this week" is not decided here. The core sends the
 * ranges, for the reason the effect in the desktop's `Agenda.tsx` gives about the window
 * itself — it depends on today's date, so it is not the renderer's to derive.
 */
export function groupIntoBands(
  section: { bands?: { label: string; from: string; to: string }[]; keys: string[] },
  byKey: ReadonlyMap<string, Item>,
): RowGroup[] {
  if (!section.bands?.length) return [{ label: null, keys: section.keys }];

  const groups: RowGroup[] = section.bands.map((band) => ({ ...band, keys: [] }));
  for (const key of section.keys) {
    const due = byKey.get(key)?.dueDate ?? "";
    const index = groups.findIndex((g) => g.from && g.to && due >= g.from && due <= g.to);
    // Unreachable while the core's bands span the window, and deliberately a
    // fallback rather than a skip: a row in a slightly wrong band is a display
    // bug, and a row silently dropped off the agenda is a missed deadline.
    groups[index < 0 ? groups.length - 1 : index].keys.push(key);
  }

  // An empty band is dropped rather than headed, the same way `populated` in
  // Agenda.tsx drops an emptied section. The cost is that a clear week says
  // nothing rather than saying it is clear.
  return groups.filter((group) => group.keys.length > 0);
}
