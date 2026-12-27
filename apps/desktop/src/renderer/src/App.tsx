import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// The constants subpath, not the package root — see the note at the top of
// pieces.tsx: the root pulls vault.js, and node:fs with it, into the bundle.
import { ITEM_TYPES, type ItemType } from "todo-vault/constants";
import type { CreateItemInput, Item, ScratchNote, Status } from "todo-vault";
import type { AgendaScope, ProjectSummary, ThemePreference, VaultSnapshot } from "@shared/api";

import { drafts, useKeptElsewhere } from "./drafts";
import { useVault, type VaultState } from "./useVault";
import { ShownVaultContext, type ShownVault } from "./vault-calls";
import { BacklogTable } from "./BacklogTable";
import { Board } from "./Board";
import { Agenda } from "./Agenda";
import { Calendar } from "./CalendarView";
import { History } from "./History";
import { HistorySetup } from "./HistorySetup";
import { CANNOT_READ, gitTitle } from "./git-notes";
import { ItemDetail } from "./ItemDetail";
import { Welcome } from "./Welcome";
import { CreateDialog } from "./CreateDialog";
import { ProjectDialog } from "./ProjectDialog";
import { TrashPanel } from "./TrashPanel";
import { HiddenPanel } from "./HiddenPanel";
import { CommandPalette } from "./CommandPalette";
import { PromotePanel, type StickyFields } from "./PromotePanel";
import { ScratchPage } from "./ScratchPage";
import { ScratchSection } from "./ScratchSection";
import { selectionAfterRemove, stepNote } from "./scratch";
import { APP_NAME } from "@shared/app-name";
import { ShortcutHelp } from "./ShortcutHelp";
import { ClaudeSettings } from "./ClaudeSettings";
import { JiraSettings } from "./JiraSettings";
import { isTypingTarget, movesToList, pressesFocused } from "./shortcuts";
import { backlogOrder, boardLanes, visibleBoardStatuses } from "todo-vault/ordering";
import { monthGrid, stepMonth } from "./calendar";
import { rangeBetween } from "./selection";
import { THEME_DESCRIPTIONS, THEME_LABELS, nextTheme } from "./theme";
import { BOARD_ORDER, STATUS_LABELS, isClosed, knownPeople, knownReporters, todayIso } from "./pieces";
import { BulkBar } from "./BulkBar";
import { isLater } from "./later";
import { JiraPush } from "./JiraPush";
import {
  classifyTarget,
  isOnOverlay,
  mergeTargets,
  outsideClickAction,
  type OutsideTarget,
} from "./outside-click";

type View = "backlog" | "board" | "agenda" | "calendar" | "history" | "scratch";

/** What a new-item form should open pointed at. Empty from the toolbar. */
type NewItemDefaults = { project?: string; type?: ItemType; parent?: string };

/**
 * What outlives a switch of vault: the data layer, which tab is up, and the
 * notice about text left behind. The rest is `Workspace`.
 */
export function App(): React.JSX.Element {
  const vault = useVault();
  const [view, setView] = useState<View>("backlog");
  const { snapshot, calls } = vault;
  const root = snapshot?.root ?? null;

  const shown = useMemo<ShownVault | null>(() => (root === null ? null : { root, calls }), [root, calls]);

  // Up until it is dismissed or the text is dealt with, and said afresh after
  // the next switch.
  const kept = useKeptElsewhere(root);
  const [dismissedIn, setDismissedIn] = useState<string | null>(null);
  useEffect(() => setDismissedIn(null), [root]);

  if (!snapshot || !shown) {
    return (
      <Welcome
        loading={vault.loading || vault.switching}
        error={vault.error}
        onChoose={vault.chooseVault}
        onOpen={vault.openVault}
      />
    );
  }

  return (
    <ShownVaultContext.Provider value={shown}>
      <Workspace
        key={shown.root}
        vault={vault}
        snapshot={snapshot}
        view={view}
        setView={setView}
        keptNotice={dismissedIn === root ? null : kept}
        onDismissKept={() => setDismissedIn(root)}
      />
    </ShownVaultContext.Provider>
  );
}

/**
 * The window over one vault. Keyed by its folder, so that a switch starts it
 * afresh: a filter, a ticked row or an open item means something else, or
 * nothing, in the next vault, where the same key can be another item (TV-128).
 */
function Workspace({
  vault,
  snapshot,
  view,
  setView,
  keptNotice,
  onDismissKept,
}: {
  vault: VaultState;
  snapshot: VaultSnapshot;
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  /** What was typed in another vault and not saved, or null. */
  keptNotice: string | null;
  onDismissKept: () => void;
}): React.JSX.Element {
  const { calls, switching } = vault;
  const [project, setProject] = useState<string | null>(null);
  const [status, setStatus] = useState<Status | "all">("all");
  const [cadence, setCadence] = useState<string>("all");
  /**
   * The reporter filter, holding a *folded* name — lowercased — or "all".
   *
   * Folded because knownReporters offers one entry per person and picks the
   * spelling the vault uses most, so the canonical spelling can change under a
   * live filter when an edit tips the count. Matching on the folded name means
   * that reshuffle is invisible here, and the menu's claim that "John Doe" and
   * "john doe" are one person holds when you act on it.
   */
  const [reporter, setReporter] = useState<string>("all");
  /**
   * The type filter, holding the types to *keep*. Empty means every type.
   *
   * A set rather than a single value because there are five types and the two
   * things worth asking for are "epics only", which reads as a roadmap, and
   * "everything except subtasks", which is noise reduction. One select gives
   * the first and cannot express the second.
   *
   * Empty-means-all rather than starting full: it makes the unfiltered view the
   * default state *and* the place clicking the last chip off returns to, so the
   * one failure mode a multi-toggle has over a select — emptying the view by
   * deselecting everything — is unreachable.
   *
   * Absent from the dangling-filter recovery above `filtered`, and that is not
   * an oversight. That effect exists because the project and reporter menus are
   * derived from the items, so an option can vanish under a live filter.
   * ITEM_TYPES is a constant; these cannot dangle.
   */
  const [types, setTypes] = useState<ReadonlySet<ItemType>>(() => new Set());
  const [openOnly, setOpenOnly] = useState(true);
  /**
   * "Hide later": drop work that is open but not for today — a future start
   * date, or a recurring item already ticked this period. See `isLater`.
   *
   * Off by default, unlike Hide closed. Closed work is finished, so hiding it
   * loses nothing; later work is real work, and a card that disappears the
   * moment its start date is typed in would read as the edit having deleted it.
   *
   * Backlog and board only. The calendar is where future-start work is *meant*
   * to be seen, so the control is absent there rather than present and
   * quietly inverting that view's purpose.
   */
  const [hideLater, setHideLater] = useState(false);
  /**
   * Whether the board splits into one band per project.
   *
   * Board-only, and held here beside the other view state rather than inside
   * `Board` for the reason `collapsed` is: `orderedKeys` below has to build the
   * keyboard walk from the same grouping the board draws, and grouping changes
   * that order from status-major to lane-major.
   *
   * Not persisted, because nothing here is — not even which view is open. See
   * `settings.ts`, which remembers the vault and the zoom level and deliberately
   * nothing else.
   */
  const [grouped, setGrouped] = useState(false);
  /**
   * History's own project filter, separate from `project` above.
   *
   * The two mean different things. `project` narrows a list of items; this
   * narrows a list of commits, and a single commit routinely touches several
   * projects at once — `Update 2 items` and `Reseed: 3 projects, 15 items` are
   * both real entries in this vault's log. Sharing the sidebar selection would
   * make History reshuffle whenever someone clicked a project to look at it.
   */
  const [historyProject, setHistoryProject] = useState<string | null>(null);
  const [text, setText] = useState("");
  /**
   * The backlog rows whose children are hidden — view state, sat here beside
   * the filters rather than inside BacklogTable, because `orderedKeys` below is
   * built from a second `backlogOrder` call and both must be given the same
   * set. A table hiding rows privately would turn every collapsed subtree into
   * a stretch of the keyboard walk where the highlight is off screen.
   *
   * Keys, not row indices: the array is re-derived from a fresh snapshot on
   * every write. Nothing prunes keys whose items have gone — a stale one
   * matches nothing, and keeping it means a subtree filtered out and then back
   * in returns the way the user left it.
   */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [scope, setScope] = useState<AgendaScope>("week");
  /**
   * The calendar's visible month, YYYY-MM. Not persisted, for the same reason
   * `grouped` is not — see the note there. Resets to the current month on
   * every launch.
   */
  const [month, setMonth] = useState<string>(() => todayIso().slice(0, 7));
  const [creating, setCreating] = useState<NewItemDefaults | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [dragProject, setDragProject] = useState<string | null>(null);

  /**
   * Two pieces of state, not one, because the detail panel is `position: fixed`
   * over the right-hand 520px of the window. If moving the keyboard cursor also
   * opened the panel, every `j` would slide a panel across the list being
   * navigated. So `selected` is the highlight — which every view already renders
   * as `aria-selected`, so none of them needed changing — and `detailKey` is what
   * the panel shows. A click sets both; `j`/`k` set only the first.
   */
  const [selected, setSelected] = useState<string | null>(null);
  const [detailKey, setDetailKey] = useState<string | null>(null);

  /**
   * The backlog's multi-select, for the bulk edit bar. A third notion of "which
   * item" beside `selected` and `detailKey` — deliberately: folding it into the
   * cursor would mean every `j` throws away a twelve-item selection, since the
   * cursor's whole job is to move freely.
   *
   * `anchorRef` is the shift-click/shift-J/K pivot. A ref rather than state: it
   * is read only from inside the same handlers that set it, on the next
   * keypress or click, and never rendered — nothing on screen depicts "the
   * anchor" on its own.
   */
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // The scratch pad. The notes themselves ride on the snapshot; this is only the
  // window's own state about them.
  const [scratchSel, setScratchSel] = useState<string | null>(null);
  const [scratchAdding, setScratchAdding] = useState(false);
  // A fresh number asks the Scratch page's capture box for focus. Null leaves it
  // alone, which is what opening a particular note wants.
  const [captureFocus, setCaptureFocus] = useState<number | null>(null);
  // A fresh number asks the page to open the selected note for editing (`e`).
  const [noteEdit, setNoteEdit] = useState<number | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  // The promote panel. What the last promote used, kept here so it survives the
  // panel closing; a number that asks the panel's Summary for focus; and the
  // note being promoted, so the panel is not torn down in the instant between
  // the snapshot losing that note and the selection moving to the next one.
  const stickyRef = useRef<StickyFields | null>(null);
  const [summaryFocus, setSummaryFocus] = useState<number | null>(null);
  const promotingRef = useRef<string | null>(null);
  const lastPanelNote = useRef<ScratchNote | null>(null);
  // A passing message with at most one action, for what is not an Undo: "Note
  // added to Scratch · Open". The undo toast, when there is one, takes the slot
  // first.
  const [notice, setNotice] = useState<{ message: string; action?: { label: string; run: () => void } } | null>(null);
  const [claudeOpen, setClaudeOpen] = useState(false);
  /** The keys the push pane is open for, or null when it is closed. */
  const [jiraPushKeys, setJiraPushKeys] = useState<string[] | null>(null);
  const [jiraOpen, setJiraOpen] = useState(false);
  /** Set by `e`: the item whose summary should open for editing. Consumed once. */
  const [editSummaryFor, setEditSummaryFor] = useState<string | null>(null);
  /** The agenda builds its order asynchronously, so it reports it upward. */
  const [agendaOrder, setAgendaOrder] = useState<string[]>([]);

  /**
   * The theme, held here only to label its own button.
   *
   * Nothing on this screen renders from it. Main applied the saved preference
   * before the window was created and the stylesheet resolved against
   * `prefers-color-scheme` on first paint, so by the time this fetch lands the
   * palette has been right for several frames. Which is why starting at
   * "system" and correcting is harmless here and would not be for a palette.
   */
  const [theme, setTheme] = useState<ThemePreference>("system");

  const searchRef = useRef<HTMLInputElement | null>(null);

  // `inert` takes focus off the Switch button. A cancelled dialog gives it back.
  const switchRef = useRef<HTMLButtonElement | null>(null);
  const wasSwitching = useRef(false);
  useEffect(() => {
    if (!switching && wasSwitching.current) switchRef.current?.focus({ preventScroll: true });
    wasSwitching.current = switching;
  }, [switching]);

  /** Any overlay that owns the keyboard while it is up. */
  const overlaid =
    creating !== null ||
    creatingProject ||
    showTrash ||
    showHidden ||
    paletteOpen ||
    helpOpen ||
    claudeOpen ||
    jiraOpen;

  /** Whether the bulk edit bar is showing — backlog only, and only with a selection. */
  const bulkBarOpen = view === "backlog" && checked.size > 0;

  // Once, for the title row. A failure leaves the version off the row, which is
  // all it is: faint text beside a name.
  useEffect(() => {
    void window.vault.getVersion().then((result) => {
      if (result.ok) setVersion(result.value);
    });
  }, []);

  const scratch = useMemo<ScratchNote[]>(() => snapshot.scratch ?? [], [snapshot]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  // A selected note that is gone — removed here, or by Claude over MCP — must not
  // leave `x` pointing at nothing. Derived rather than pruned in an effect: an
  // effect would clear the selection the moment the snapshot lost the note, ahead
  // of removeNote moving it to the neighbour.
  const scratchSelected = scratch.some((note) => note.id === scratchSel) ? scratchSel : null;
  const scratchNote = scratch.find((note) => note.id === scratchSel) ?? null;
  if (scratchNote) lastPanelNote.current = scratchNote;
  // The panel shows the selected note. Mid-promote that note is already gone from
  // the snapshot while the selection has not moved yet; the last one stands in
  // for that moment so the panel keeps its form and its focus.
  const panelNote =
    scratchNote ?? (promotingRef.current !== null && promotingRef.current === scratchSel ? lastPanelNote.current : null);

  /**
   * The hiding split, computed once.
   *
   * The snapshot carries every project, hidden or not — `listProjects()` stays
   * unfiltered so the CLI and MCP server keep seeing the whole vault. Dropping
   * them is this window's job, and it has to happen in both directions: the
   * project list, and the items belonging to those projects. Hiding a project
   * while leaving its cards on the board would be worse than not hiding it.
   */
  const visibleProjects = useMemo<ProjectSummary[]>(
    () => snapshot.projects.filter((p) => !p.hidden),
    [snapshot],
  );
  const hiddenProjects = useMemo<ProjectSummary[]>(
    () => snapshot.projects.filter((p) => p.hidden),
    [snapshot],
  );
  const hiddenKeys = useMemo(
    () => new Set(hiddenProjects.map((p) => p.key)),
    [hiddenProjects],
  );

  /** Every item this window will admit exists. The agenda works from this too. */
  const visibleItems = useMemo<Item[]>(
    () => snapshot.items.filter((i) => !hiddenKeys.has(i.project)),
    [snapshot, hiddenKeys],
  );

  /**
   * Two lists of names, because the menus ask different questions.
   *
   * `allReporters` is every name the vault has ever been given, hidden projects
   * included, and it feeds the two places you *type* a name. A name is not an
   * item: hiding a project should not make a colleague un-nameable, and the
   * alternative is that the person you are trying to record silently stops being
   * offered for a reason nothing on screen explains.
   *
   * `reporters` is the subset this window can actually match on, and it feeds the
   * toolbar filter — where an option drawn from a hidden project could only ever
   * return an empty view, which is the exact failure the dangling-filter recovery
   * below exists to prevent.
   */
  const allReporters = useMemo(() => knownReporters(snapshot.items), [snapshot]);
  const reporters = useMemo(() => knownReporters(visibleItems), [visibleItems]);

  /**
   * Assignee's counterpart to `allReporters` — same source, same reasoning:
   * hiding a project should not make a colleague un-nameable in the menu. There
   * is no `assignees` (visible-only) twin because nothing filters on assignee
   * yet; see the toolbar non-goal.
   */
  const allAssignees = useMemo(() => knownPeople(snapshot.items, "assignee"), [snapshot]);

  /**
   * Open items per project, for the Hide button's tooltip. The count alone is
   * already on ProjectSummary; this is what the core's refusal would name, so
   * the reason is readable before the click rather than after it.
   */
  const openByProject = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const item of snapshot.items) {
      if (isClosed(item.status)) continue;
      const list = map.get(item.project);
      if (list) list.push(item.key);
      else map.set(item.project, [item.key]);
    }
    return map;
  }, [snapshot]);

  // Once, to label the button. A failure leaves the label at "Auto" and is not
  // worth a banner: the palette on screen is already correct either way, so the
  // only casualty is three characters of text.
  useEffect(() => {
    void window.vault.getTheme().then((result) => {
      if (result.ok) setTheme(result.value);
    });
  }, []);

  const cycleTheme = useCallback((): void => {
    setTheme((current) => {
      const next = nextTheme(current);
      // Optimistic, and safe to be: main is the only writer, it cannot refuse a
      // value from THEME_CYCLE, and the palette flips from Electron's side the
      // moment it lands rather than from this state.
      void window.vault.setTheme(next);
      return next;
    });
  }, []);

  // Select whatever was just created, so the detail panel opens on it.
  useEffect(() => {
    if (vault.lastCreated) {
      setSelected(vault.lastCreated);
      setDetailKey(vault.lastCreated);
    }
  }, [vault.lastCreated]);

  // A selection that no longer exists — deleted, or re-keyed by a project
  // rename — must not leave a stale panel open.
  useEffect(() => {
    // Against the visible set, not the whole snapshot: an item can also leave
    // the window by having its project hidden, and a detail panel left open on
    // one is a card from a project the sidebar says is not there.
    const gone = (key: string | null): boolean =>
      Boolean(key) && !visibleItems.some((i) => i.key === key);
    if (gone(selected)) setSelected(null);
    if (gone(detailKey)) setDetailKey(null);
    // Pruned against visibleItems, not filtered: a bulk edit routinely pushes
    // its own targets out of the filtered view — set twelve items to done with
    // "Hide closed" on and they all vanish from the table — and the selection
    // must survive that. Only a truly gone item (deleted, re-keyed, or its
    // project hidden) drops out here.
    setChecked((current) => {
      const next = new Set([...current].filter((key) => !gone(key)));
      return next.size === current.size ? current : next;
    });
    // A project filter pointing at something no longer in the sidebar — hidden,
    // deleted, or renamed — leaves every view empty with nothing saying why.
    // Falling back to All is the same recovery in all three cases.
    if (project && !snapshot.projects.some((p) => p.key === project && !p.hidden)) {
      setProject(null);
    }
    // The same recovery for the reporter filter, which needs it more: that menu
    // is derived from the items themselves, so clearing the last item carrying a
    // name takes the name off the menu, and a select left pointing at it would
    // filter everything out while showing a blank option as the reason.
    if (reporter !== "all" && !reporters.some((name) => name.toLowerCase() === reporter)) {
      setReporter("all");
    }
  }, [snapshot, visibleItems, selected, detailKey, project, reporter, reporters]);

  const filtered = useMemo<Item[]>(() => {
    const needle = text.trim().toLowerCase();
    const today = todayIso();
    const dropLater = hideLater && (view === "backlog" || view === "board");
    return visibleItems.filter((item) => {
      if (project && item.project !== project) return false;
      if (status !== "all" && item.status !== status) return false;
      if (types.size && !types.has(item.type)) return false;
      if (cadence !== "all" && item.cadence !== cadence) return false;
      if (reporter !== "all" && item.reporter?.trim().toLowerCase() !== reporter) return false;
      if (openOnly && isClosed(item.status)) return false;
      if (dropLater && isLater(item, today)) return false;
      if (needle) {
        const haystack = `${item.key} ${item.summary} ${item.description} ${item.category ?? ""} ${item.labels.join(" ")} ${item.reporter ?? ""} ${item.assignee ?? ""}`;
        if (!haystack.toLowerCase().includes(needle)) return false;
      }
      return true;
    });
  }, [snapshot, visibleItems, project, status, types, cadence, reporter, openOnly, hideLater, view, text]);

  /**
   * Every key the vault still holds — not `visibleItems`.
   *
   * History names things that may since have been deleted, and this is what
   * decides whether a row opens the detail panel or is drawn as plain text. An
   * item in a hidden project still exists, so hiding must not make its history
   * rows look like they point at nothing.
   */
  const liveKeys = useMemo(
    () => new Set(snapshot.items.map((i) => i.key)),
    [snapshot],
  );

  const projectOrder = useMemo(
    () => visibleProjects.map((p) => p.key),
    [visibleProjects],
  );

  /** Key -> name, for the board's lane headers. */
  const projectNames = useMemo(
    () => new Map(visibleProjects.map((p) => [p.key, p.name])),
    [visibleProjects],
  );

  /**
   * Which board columns the current filters leave reachable — computed once and
   * given to both `<Board>` and the `boardLanes` call in `orderedKeys` below, the
   * same arrangement `projectOrder` already has, and for the same reason: the
   * keyboard cursor has to walk the columns the board actually drew.
   */
  const boardStatuses = useMemo(
    () => visibleBoardStatuses(openOnly, status),
    [openOnly, status],
  );

  /**
   * The backlog as it is drawn, kept whole rather than reduced straight to keys
   * because `←`/`→` also need to know whether the row under the cursor has
   * anything to collapse. `BacklogTable` derives the same rows from the same
   * two inputs — see its own note on why the collapsed set is a prop.
   */
  const backlogRows = useMemo(
    () => (view === "backlog" ? backlogOrder(filtered, collapsed) : []),
    [view, filtered, collapsed],
  );

  /**
   * The keys of the current view, in the order it is actually displaying them,
   * which is what `j`/`k` walk. Each view's ordering is the one it renders with —
   * imported from core's `todo-vault/ordering` rather than recomputed here,
   * because a cursor that steps through a different order than the eye sees is worse than no
   * cursor at all. The agenda's comes back over IPC, hence the reported copy.
   */
  const orderedKeys = useMemo<string[]>(() => {
    if (view === "backlog") return backlogRows.map(({ item }) => item.key);
    if (view === "board") {
      return boardLanes(filtered, projectOrder, grouped, boardStatuses).flatMap((lane) =>
        lane.columns.flatMap((c) => c.items.map((i) => i.key)),
      );
    }
    if (view === "calendar") {
      return monthGrid(month, filtered, todayIso()).flatMap((day) =>
        day.items.map((i) => i.key),
      );
    }
    return agendaOrder;
  }, [view, backlogRows, filtered, projectOrder, grouped, boardStatuses, month, agendaOrder]);

  const selectedItem = visibleItems.find((i) => i.key === selected) ?? null;
  const detailItem = visibleItems.find((i) => i.key === detailKey) ?? null;

  /**
   * The checked rows, resolved against visibleItems rather than filtered — the
   * same reasoning as the pruning effect above. This is what the bulk bar
   * actually edits.
   */
  const checkedItems = useMemo(
    () => visibleItems.filter((i) => checked.has(i.key)),
    [visibleItems, checked],
  );

  /**
   * How many checked rows the current filter is hiding, so the bar can say so
   * instead of silently acting on rows nobody can see right now. `filtered`,
   * unlike `visibleItems`, is what a filter chip or "Hide closed" can shrink.
   */
  const checkedHiddenByFilter = useMemo(() => {
    if (checked.size === 0) return 0;
    const shown = new Set(filtered.map((i) => i.key));
    return checkedItems.filter((i) => !shown.has(i.key)).length;
  }, [checked, checkedItems, filtered]);

  /**
   * Close the panel on purpose, which throws away what was half typed in it.
   * Moving it to another item does not: that text waits for its own item.
   */
  const detailId = detailItem?.id;
  const closeDetail = useCallback(() => {
    if (detailId !== undefined) drafts.discardItem(snapshot.root, detailId);
    setDetailKey(null);
  }, [detailId, snapshot.root]);

  /** Open an item in the detail panel, and put the cursor on it. */
  const open = useCallback((key: string) => {
    setSelected(key);
    setDetailKey(key);
    // Opening an item from Scratch (Ctrl-K, a search result) goes to Backlog:
    // the item's panel and the page do not share the window's right-hand slot.
    setView((current) => (current === "scratch" ? "backlog" : current));
  }, []);

  /**
   * Go to the Scratch page. With a note, that note is selected and the capture
   * box is left alone; without one the box takes focus. An item selection from
   * the view being left is dropped, or `x` and Enter would act on an item that
   * is no longer on screen.
   */
  const showScratch = useCallback((noteId?: string) => {
    setView("scratch");
    setDetailKey(null);
    setSelected(null);
    if (noteId !== undefined) {
      setScratchSel(noteId);
      setCaptureFocus(null);
    } else {
      setCaptureFocus((n) => (n ?? 0) + 1);
    }
  }, []);

  /** Ask the Scratch page's box for focus, from wherever the request came. */
  const focusCapture = useCallback(() => setCaptureFocus((n) => (n ?? 0) + 1), []);

  /** A project row is a filter, so choosing one leaves the Scratch page for Backlog. */
  const chooseProject = useCallback((key: string | null) => {
    setProject(key);
    setView((current) => (current === "scratch" ? "backlog" : current));
  }, []);

  /** Add a note from the sidebar's box. Off the page, say so and offer to open it. */
  const addNoteFromSidebar = useCallback(
    async (text: string): Promise<string | null> => {
      const { error, note } = await vault.addScratch(text);
      if (error || !note) return error;
      if (view !== "scratch") {
        setNotice({ message: "Note added to Scratch", action: { label: "Open", run: () => showScratch(note.id) } });
      }
      return null;
    },
    [vault, view, showScratch],
  );

  /** One note per pasted line, for a paste the person chose to split. */
  const addManyNotes = useCallback(
    async (lines: string[], fromSidebar: boolean): Promise<{ saved: number; error: string | null }> => {
      const { saved, error, note } = await vault.addScratchLines(lines);
      if (!error && fromSidebar && view !== "scratch" && note) {
        setNotice({
          message: `${lines.length} notes added to Scratch`,
          action: { label: "Open", run: () => showScratch(note.id) },
        });
      }
      return { saved, error };
    },
    [vault, view, showScratch],
  );

  /** Replace a note's text from its card. The card itself shows the result. */
  const updateNote = useCallback(
    async (id: string, text: string): Promise<string | null> => (await vault.updateScratch(id, text)).error,
    [vault],
  );

  /** Add a note from the page's own box. The note is already on screen, so no toast. */
  const addNoteFromPage = useCallback(
    async (text: string): Promise<string | null> => (await vault.addScratch(text)).error,
    [vault],
  );

  /**
   * Promote a note into an item, then move on: the next note is selected and the
   * panel refills from it. Not `vault.createItem`, whose lastCreated would open
   * the new item's panel over the form (Finding 15); the toast's Open is the way
   * to it. The item counts as created even when the core says the note stayed on
   * the pad, since a retry would make it twice.
   */
  const promoteNote = useCallback(
    async (id: string, input: CreateItemInput, keep: boolean) => {
      const next = keep ? null : selectionAfterRemove(scratch, id);
      promotingRef.current = id;
      const result = await vault.promoteScratch(id, input, keep);
      if (!result.createdKey) {
        promotingRef.current = null;
        return { error: result.error, createdKey: null };
      }
      const key = result.createdKey;
      stickyRef.current = {
        project: input.project,
        parent: input.parent ?? "",
        category: input.category ?? "",
      };
      vault.dismissUndo();
      setNotice({
        message: `Created ${key}${keep ? " · note kept" : ""}`,
        action: { label: "Open", run: () => open(key) },
      });
      if (!keep && !result.error) setScratchSel((current) => (current === id ? next : current));
      promotingRef.current = null;
      return { error: result.error, createdKey: key };
    },
    [scratch, vault, open],
  );

  /** Remove a note and move the selection to its neighbour, as `x` does in the backlog. */
  const removeNote = useCallback(
    async (id: string) => {
      const next = selectionAfterRemove(scratch, id);
      const error = await vault.removeScratch(id);
      if (!error) setScratchSel((current) => (current === id ? next : current));
    },
    [scratch, vault],
  );

  /**
   * Toggle one row, or extend from the anchor — Ctrl/Cmd+click and shift-click
   * respectively. A plain click replaces the anchor with the clicked row, so the
   * next shift-click ranges from there rather than from wherever the selection
   * started.
   */
  const toggleCheck = useCallback(
    (key: string, event: { shiftKey: boolean }) => {
      setChecked((current) => {
        if (event.shiftKey && anchorRef.current) {
          const range = rangeBetween(orderedKeys, anchorRef.current, key);
          const next = new Set(current);
          for (const k of range) next.add(k);
          return next;
        }
        anchorRef.current = key;
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      });
    },
    [orderedKeys],
  );

  const selectAllVisible = useCallback(() => {
    setChecked(new Set(orderedKeys));
  }, [orderedKeys]);

  const clearChecked = useCallback(() => {
    setChecked(new Set());
    anchorRef.current = null;
  }, []);

  /** The backlog table's header checkbox: force a set of rows to one state. */
  const setCheckedMany = useCallback((keys: string[], next: boolean) => {
    setChecked((current) => {
      const updated = new Set(current);
      for (const key of keys) {
        if (next) updated.add(key);
        else updated.delete(key);
      }
      return updated;
    });
  }, []);

  /** One type chip on or off. A new Set each time — the state is read-only. */
  const toggleType = useCallback((type: ItemType) => {
    setTypes((current) => {
      const next = new Set(current);
      if (!next.delete(type)) next.add(type);
      return next;
    });
  }, []);

  const move = useCallback(
    (delta: number) => {
      if (!orderedKeys.length) return;
      const at = selected ? orderedKeys.indexOf(selected) : -1;
      const next =
        at === -1
          ? delta > 0
            ? 0
            : orderedKeys.length - 1
          : (at + delta + orderedKeys.length) % orderedKeys.length;
      const key = orderedKeys[next];
      setSelected(key);
      // An open panel follows the cursor, the way a mail client's reading pane
      // does. A closed one stays closed — that is the whole point of the split.
      setDetailKey((current) => (current === null ? null : key));
    },
    [orderedKeys, selected],
  );

  /**
   * Shift+J / Shift+K: move the cursor exactly as `move` does, and grow the
   * checked set to cover the span just crossed. The anchor seeds from wherever
   * the cursor already was when it is not already set, so the first Shift+J
   * from an empty selection checks two rows, not one.
   */
  const moveAndExtend = useCallback(
    (delta: number) => {
      if (!orderedKeys.length) return;
      if (!anchorRef.current) anchorRef.current = selected ?? orderedKeys[0];
      const at = selected ? orderedKeys.indexOf(selected) : -1;
      const next =
        at === -1
          ? delta > 0
            ? 0
            : orderedKeys.length - 1
          : (at + delta + orderedKeys.length) % orderedKeys.length;
      const key = orderedKeys[next];
      setSelected(key);
      setDetailKey((current) => (current === null ? null : key));
      setChecked((current) => {
        const range = rangeBetween(orderedKeys, anchorRef.current as string, key);
        const nextSet = new Set(current);
        for (const k of range) nextSet.add(k);
        return nextSet;
      });
    },
    [orderedKeys, selected],
  );

  /**
   * Collapse or expand one subtree.
   *
   * The cursor rule is the part worth stating: closing a subtree the cursor is
   * inside would leave the next `j` resuming from a row nobody can see, so the
   * cursor comes up to the parent that just closed. Whether it is still visible
   * is asked of `backlogOrder` itself rather than re-derived from `parent`
   * links here — one answer, and it cannot disagree with what the table draws.
   */
  const setCollapse = useCallback(
    (key: string, next: boolean) => {
      if (collapsed.has(key) === next) return;
      const updated = new Set(collapsed);
      if (next) updated.add(key);
      else updated.delete(key);
      setCollapsed(updated);

      if (!next || !selected) return;
      const visible = backlogOrder(filtered, updated);
      if (!visible.some(({ item }) => item.key === selected)) setSelected(key);
    },
    [collapsed, filtered, selected],
  );

  const toggleCollapse = useCallback(
    (key: string) => setCollapse(key, !collapsed.has(key)),
    [collapsed, setCollapse],
  );

  /**
   * ← and → on the backlog. A row with no children is left alone rather than
   * added to the set: it would hide nothing today and quietly hide something
   * the day it gains a child.
   *
   * Reports whether it did anything, so the handler can leave the key alone
   * otherwise — the board is six columns wide and `.content` scrolls, and
   * swallowing → there would take away the only way to scroll it from the
   * keyboard.
   */
  const collapseSelected = useCallback(
    (next: boolean): boolean => {
      if (view !== "backlog" || !selected) return false;
      const row = backlogRows.find(({ item }) => item.key === selected);
      if (!row?.hasChildren) return false;
      setCollapse(selected, next);
      return true;
    },
    [view, selected, backlogRows, setCollapse],
  );

  // Keep the highlighted row on screen. Scoped to `.content` because the view
  // tabs are a real tablist and carry aria-selected too.
  useEffect(() => {
    if (!selected) return;
    document
      .querySelector('.content [aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [selected, view]);

  /**
   * Delete, turning the core's refusal into a question.
   *
   * `deleteItem` fails when the item has children and the message lists them.
   * That is a decision for the user, not an error, so it becomes a confirm and a
   * retry with cascade.
   */
  const handleDelete = useCallback(
    async (item: Item) => {
      const first = await vault.deleteItem(item.key, false);
      if (!first.error) return;

      if (/beneath it/.test(first.error)) {
        if (window.confirm(`${first.error}\n\nTrash all of them together?`)) {
          await vault.deleteItem(item.key, true);
        }
        return;
      }
      window.alert(first.error);
    },
    [vault],
  );

  /**
   * The one keyboard handler, driven by the same registry the help overlay
   * renders — see shortcuts.ts for why they must not be two lists.
   *
   * Ctrl-K and Escape are the only things that fire while a text field has
   * focus. A bare `n` mid-word must type an "n".
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (switching) return;
      const typing = isTypingTarget(event.target);
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((current) => !current);
        return;
      }

      // Not marked whileTyping in the registry, deliberately: Ctrl-A inside a
      // text field must still select that field's text, so this only acts
      // outside one. No preventDefault otherwise, which is what leaves the
      // native behaviour intact.
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        if (!typing && !overlaid && view === "backlog") {
          event.preventDefault();
          selectAllVisible();
        }
        return;
      }

      if (event.key === "Escape") {
        // Every overlay closes itself; this only handles the layers below them.
        if (overlaid) return;
        // Out of the field first. An inline editor has already reverted itself
        // by now — its own onKeyDown runs before this one — so this only stops
        // Escape from closing the whole panel while a field still has focus.
        if (typing) {
          (event.target as HTMLElement).blur();
          return;
        }
        // On the Scratch page the note selection is the only thing Escape has to
        // let go of; the item selection and its panel are not on screen.
        if (view === "scratch") {
          if (scratchSelected) setScratchSel(null);
          return;
        }
        // First rung: drop the bulk selection, the same way a Finder or Gmail
        // Escape does before it touches anything else. Otherwise clearing a
        // twelve-item selection takes as many Escapes as the panel does.
        if (checked.size > 0) {
          clearChecked();
          return;
        }
        if (detailKey) closeDetail();
        else setSelected(null);
        return;
      }

      if (typing || !plain || overlaid) return;

      // Before both switches below, so no view can take the key from a button.
      const focused = event.target instanceof HTMLElement ? event.target : null;
      if (pressesFocused(event.key, focused)) return;
      // Tab still carries on from where the focus was.
      if (movesToList(event.key, view)) focused?.blur();

      // Shift+N jots a note from any view: the sidebar's box, or on the Scratch
      // page its own. A bare key like the others, so the typing guard above
      // already keeps it out of every text field.
      if (event.key === "N") {
        event.preventDefault();
        if (view === "scratch") focusCapture();
        else setScratchAdding(true);
        return;
      }

      if (view === "scratch") {
        switch (event.key) {
          case "j":
          case "ArrowDown":
            event.preventDefault();
            setScratchSel((current) => stepNote(scratch, current, 1));
            return;
          case "k":
          case "ArrowUp":
            event.preventDefault();
            setScratchSel((current) => stepNote(scratch, current, -1));
            return;
          case "x":
            if (scratchSelected) void removeNote(scratchSelected);
            return;
          case "c":
            event.preventDefault();
            focusCapture();
            return;
          case "e":
            if (scratchSelected) {
              // Or the "e" lands in the box it opens.
              event.preventDefault();
              setNoteEdit((n) => (n ?? 0) + 1);
            }
            return;
          // Into the promote panel's Summary. These must not fall through to
          // the item shortcuts below, which would act on whatever item was
          // selected before the page was opened.
          case "Enter":
          case "p":
            if (scratchSelected) {
              event.preventDefault();
              setSummaryFocus((n) => (n ?? 0) + 1);
            }
            return;
          // The filter row is hidden here, so "/" would focus an input nobody can see.
          case "/":
          case "h":
          case "l":
          case "ArrowLeft":
          case "ArrowRight":
          case " ":
          case "J":
          case "K":
          case "g":
          case "[":
          case "]":
            return;
          default:
            break;
        }
      }

      switch (event.key) {
        case "j":
        case "ArrowDown":
          event.preventDefault();
          move(1);
          return;
        case "k":
        case "ArrowUp":
          event.preventDefault();
          move(-1);
          return;
        // Shift+J / Shift+K. The plain gate above excludes Ctrl/Meta/Alt but not
        // Shift, so these arrive here as "J"/"K" without any change to it.
        // Backlog-only: checked rows only mean anything where the bulk bar is.
        case "J":
          if (view === "backlog") {
            event.preventDefault();
            moveAndExtend(1);
          }
          return;
        case "K":
          if (view === "backlog") {
            event.preventDefault();
            moveAndExtend(-1);
          }
          return;
        case " ":
          if (view === "backlog" && selected) {
            event.preventDefault();
            toggleCheck(selected, { shiftKey: false });
          }
          return;
        case "h":
        case "ArrowLeft":
          if (collapseSelected(true)) event.preventDefault();
          return;
        case "l":
        case "ArrowRight":
          if (collapseSelected(false)) event.preventDefault();
          return;
        case "Enter":
          if (selected) {
            event.preventDefault();
            open(selected);
          }
          return;
        case "/":
          event.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
          return;
        case "1":
          setView("backlog");
          return;
        case "2":
          setView("board");
          return;
        case "3":
          setView("agenda");
          return;
        case "4":
          setView("calendar");
          return;
        case "5":
          setView("history");
          return;
        case "6":
          // Cancelled so the key's own character is not typed into the capture
          // box that this is about to focus.
          event.preventDefault();
          showScratch();
          return;
        // Gated on the board rather than global: it is the only view with lanes,
        // and a key that silently changes something two views away is worse than
        // one that does nothing.
        case "g":
          if (view === "board") setGrouped((on) => !on);
          return;
        // Same reasoning as "g": a key that pages the calendar's month while
        // some other view is open is worse than a key that does nothing there.
        case "[":
          if (view === "calendar") setMonth((m) => stepMonth(m, -1));
          return;
        case "]":
          if (view === "calendar") setMonth((m) => stepMonth(m, 1));
          return;
        case "n":
          event.preventDefault();
          setCreating({});
          return;
        case "x":
          if (selectedItem) void handleDelete(selectedItem);
          return;
        case "e":
          if (selected) {
            event.preventDefault();
            open(selected);
            setEditSummaryFor(selected);
          }
          return;
        case "t":
          setShowTrash(true);
          return;
        case "r":
          void vault.reload();
          return;
        case "?":
          event.preventDefault();
          setHelpOpen(true);
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    switching,
    closeDetail,
    overlaid,
    view,
    detailKey,
    selected,
    selectedItem,
    checked,
    move,
    moveAndExtend,
    toggleCheck,
    selectAllVisible,
    clearChecked,
    open,
    collapseSelected,
    handleDelete,
    vault,
    scratch,
    scratchSelected,
    showScratch,
    focusCapture,
    removeNote,
  ]);

  /*
    A click on empty space beside the open item closes it, unless that would
    lose something. The rules are in outside-click.ts. This is only the wiring.

    Capture phase, on document, so it runs before React's own handlers on the
    root. That is what lets "stay" swallow a click on another card before the
    card's onClick switches the panel away from the unsent comment.

    What changes while a click is in progress is read through a ref rather than
    listed as a dependency. A blur that commits a field makes `busy` flip
    between the press and the click, and re-registering then would forget
    where the press landed.
  */
  const detailOpen = detailItem !== null;
  const outstanding = useRef({ unsentComment: false });
  const onOutstandingChange = useCallback((state: { unsentComment: boolean }) => {
    outstanding.current = state;
  }, []);
  const [refusedClicks, setRefusedClicks] = useState(0);
  const clickContext = useRef({ overlaid, busy: vault.busy });
  clickContext.current = { overlaid, busy: vault.busy };
  const closeRef = useRef(closeDetail);
  closeRef.current = closeDetail;

  useEffect(() => {
    if (!detailOpen) {
      setRefusedClicks(0);
      return;
    }
    const panel = (): Element | null => document.querySelector("aside.detail");
    const inPanel = (node: EventTarget | null): boolean =>
      node instanceof Node && Boolean(panel()?.contains(node));
    const asElement = (node: EventTarget | null): Element | null =>
      node instanceof Element ? node : null;

    let press: { inside: boolean; onOverlay: boolean; target: OutsideTarget; typing: boolean } = {
      inside: false,
      onOverlay: false,
      target: "empty",
      typing: false,
    };
    let releaseInside = false;

    // Where the press landed, and whether a panel field had focus, have to be
    // read now: the press's default action moves focus off the field, so by
    // the click it is already gone.
    const onDown = (event: PointerEvent): void => {
      const active = document.activeElement;
      press = {
        inside: inPanel(event.target),
        onOverlay: isOnOverlay(asElement(event.target)),
        target: classifyTarget(asElement(event.target)),
        typing: inPanel(active) && isTypingTarget(active),
      };
    };
    const onUp = (event: PointerEvent): void => {
      releaseInside = inPanel(event.target);
    };
    const onClick = (event: MouseEvent): void => {
      const target = asElement(event.target);
      const action = outsideClickAction({
        button: event.button,
        downInside: press.inside,
        upInside: releaseInside,
        overlaid: clickContext.current.overlaid || press.onOverlay || isOnOverlay(target),
        target: mergeTargets(press.target, classifyTarget(target)),
        typingInPanel: press.typing,
        unsentComment: outstanding.current.unsentComment,
        busy: clickContext.current.busy,
      });
      if (action === "close") {
        closeRef.current();
      } else if (action === "leave-field") {
        const active = document.activeElement;
        if (active instanceof HTMLElement && inPanel(active)) active.blur();
      } else if (action === "stay") {
        event.preventDefault();
        event.stopPropagation();
        setRefusedClicks((n) => n + 1);
      }
    };

    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("click", onClick, true);
    };
  }, [detailOpen]);

  const onProjectDrop = (target: ProjectSummary): void => {
    if (!dragProject || dragProject === target.key) return;
    const from = projectOrder.indexOf(dragProject);
    const to = projectOrder.indexOf(target.key);
    setDragProject(null);
    if (from === -1 || to === -1) return;
    void vault.mutate(() =>
      calls.moveProject(
        dragProject,
        from < to ? { after: target.key } : { before: target.key },
      ),
    );
  };

  /**
   * Hide and unhide. Both are plain mutations: the core refuses a hide that
   * would take live work out of view, and `mutate` already puts that refusal in
   * the banner naming the items. The sidebar disables the button before it gets
   * that far, so the banner is for the case where the last open item was
   * reopened from outside the app since this render.
   */
  const handleHideProject = useCallback(
    (key: string) => {
      void vault.mutate(() => calls.hideProject(key));
    },
    [vault],
  );

  const handleUnhideProject = useCallback(
    (key: string) => {
      void vault.mutate(() => calls.unhideProject(key));
    },
    [vault],
  );

  /**
   * Create, then filter to what was just created. A new project lands at the
   * bottom of an unranked list and is empty besides, so leaving the view on
   * "All projects" would make a successful create look like nothing happened.
   */
  const handleCreateProject = async (
    input: Parameters<typeof vault.createProject>[0],
  ): Promise<string | null> => {
    const message = await vault.createProject(input);
    if (!message) setProject(input.key);
    return message;
  };

  return (
    // Nothing typed or clicked here once a switch has begun: it would land in a
    // view that is about to go.
    <div className="app" inert={switching}>
      <nav className="sidebar">
        <div className="app-title">
          <span className="app-name">{APP_NAME}</span>
          {version && (
            <span className="app-version" title="Version">
              v{version}
            </span>
          )}
        </div>

        <ScratchSection
          notes={scratch}
          onPage={view === "scratch"}
          selectedId={scratchSelected}
          adding={scratchAdding}
          onAddingChange={setScratchAdding}
          onAdd={addNoteFromSidebar}
          onAddMany={(lines) => addManyNotes(lines, true)}
          onOpenNote={(id) => showScratch(id)}
          onMore={() => showScratch()}
          /* On the page the page's own box is the place to type. */
          onNew={() => (view === "scratch" ? focusCapture() : setScratchAdding((on) => !on))}
        />

        <div className="sidebar-head">
          <span className="sidebar-title">Projects</span>
          {/*
            An auto margin rather than a .spacer element: this row aligns on the
            baseline, and an empty div has nothing to align to.
          */}
          <span className="project-count" style={{ marginLeft: "auto" }}>
            {visibleItems.length} items
          </span>
          <button
            className="add-btn"
            onClick={() => setCreatingProject(true)}
            title="New project"
          >
            + new
          </button>
        </div>

        <div className="sidebar-scroll">
          <button
            className="project"
            aria-current={view !== "scratch" && project === null}
            onClick={() => chooseProject(null)}
          >
            <span className="project-name">All projects</span>
            <span className="project-count">
              {visibleItems.filter((i) => !isClosed(i.status)).length}
            </span>
          </button>

          {/*
            Drag to reorder. listProjects already returns manual order, and
            hidden ones are dropped here rather than in the core.

            A row is a div wrapping two buttons, not one button, because a
            button cannot contain a button and the Hide control has to live on
            the row it acts on. The drag handlers moved out to the wrapper with
            it, so dragging still grabs the whole row.
          */}
          {visibleProjects.map((p) => {
            const blockers = openByProject.get(p.key) ?? [];
            return (
              <div
                className={`project-row ${dragProject === p.key ? "project-dragging" : ""}`}
                key={p.key}
                draggable
                onDragStart={() => setDragProject(p.key)}
                onDragEnd={() => setDragProject(null)}
                onDragOver={(e) => e.preventDefault()}
                // Both events have to be cancelled, not just dragover:
                // cancelling dragover only makes this a valid drop target, and
                // the drop's own default is to navigate to whatever was
                // dropped. A OneDrive document dragged onto a project row is
                // an easy miss for the detail panel.
                onDrop={(e) => {
                  e.preventDefault();
                  onProjectDrop(p);
                }}
              >
                <button
                  className="project"
                  aria-current={view !== "scratch" && project === p.key}
                  onClick={() => chooseProject(p.key)}
                  title={`${p.name} — ${p.totalItems} items, ${p.openItems} open${p.rank !== undefined ? `, rank ${p.rank}` : ""}\nDrag to reorder`}
                >
                  <span className="project-key">{p.key}</span>
                  <span className="project-name">{p.name}</span>
                  <span className="project-count">{p.openItems}</span>
                </button>
                {/*
                  The title sits on the span rather than the button: a disabled
                  button takes no pointer events, so its own tooltip never
                  appears — which is exactly the case that needs explaining.
                */}
                <span
                  className="project-hide-slot"
                  title={
                    blockers.length
                      ? `Cannot hide ${p.key}: ${blockers.slice(0, 6).join(", ")}${blockers.length > 6 ? `, and ${blockers.length - 6} more` : ""} ${blockers.length === 1 ? "is" : "are"} not done or disregarded`
                      : `Hide ${p.key} from this sidebar. Nothing is deleted, and the CLI and MCP server still see it.`
                  }
                >
                  <button
                    className="project-hide"
                    disabled={blockers.length > 0 || vault.busy}
                    aria-label={`Hide project ${p.key}`}
                    onClick={() => handleHideProject(p.key)}
                  >
                    Hide
                  </button>
                </span>
              </div>
            );
          })}
        </div>

        <div className="sidebar-foot">
          <div className="status-line" title={snapshot.root}>
            <span className="mono-path">{shortenPath(snapshot.root)}</span>
          </div>
          <div className="status-line">
            <span
              className="dot"
              style={{ background: snapshot.git.healthy ? "var(--done)" : "var(--high)" }}
            />
            <span title={gitTitle(snapshot.git)}>
              {snapshot.git.healthy ? "history on" : "history off"}
            </span>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button className="btn" onClick={() => void calls.revealPath({ kind: "vault" })}>
              Folder
            </button>
            <button className="btn" onClick={() => setShowTrash(true)} title="Trash (t)">
              Trash{snapshot.trashCount > 0 ? ` (${snapshot.trashCount})` : ""}
            </button>
            {/*
              Always here, even at zero, and beside Trash on purpose: the two
              are the same promise. Something left this window and there is one
              place that says where it went.
            */}
            <button
              className="btn"
              onClick={() => setShowHidden(true)}
              title="Projects dropped from this sidebar. Nothing is deleted."
            >
              Hidden{hiddenProjects.length > 0 ? ` (${hiddenProjects.length})` : ""}
            </button>
            <button className="btn" ref={switchRef} onClick={vault.chooseVault}>
              {switching ? "Switching…" : "Switch"}
            </button>
            <button
              className="btn"
              onClick={() => setClaudeOpen(true)}
              title="Claude drafting — optional, off until a key is added"
            >
              Claude
            </button>
            <button
              className="btn"
              onClick={() => setJiraOpen(true)}
              title="Jira connection — for pushing reviewed items to one Jira project"
            >
              Jira
            </button>
            <button className="btn" onClick={() => setHelpOpen(true)} title="Keyboard shortcuts (?)">
              ?
            </button>
            {/*
              Labelled with the state it is in, not the one it would move to —
              see theme.ts. No shortcut and no palette entry: a theme is set once
              and left, and the Display group in SHORTCUTS is for things pressed
              while working.
            */}
            <button
              className="btn"
              onClick={cycleTheme}
              title="Theme: Auto, Light, Dark. Click to cycle."
              aria-label={THEME_DESCRIPTIONS[theme]}
            >
              {THEME_LABELS[theme].glyph} {THEME_LABELS[theme].label}
            </button>
          </div>
        </div>
      </nav>

      {/* The side panels are position: fixed over the main pane's right end,
          so a banner's own Dismiss button would sit under them. These classes
          pad the banners clear of whichever panel is open. */}
      <main
        className={`main${detailItem ? " main-beside-detail" : ""}${
          view === "scratch" && panelNote ? " main-beside-promote" : ""
        }`}
      >
        <div className="toolbar">
          <div className="tabs" role="tablist">
            {(["backlog", "board", "agenda", "calendar", "history"] as const).map((candidate, index) => (
              <button
                key={candidate}
                role="tab"
                className="tab"
                aria-selected={view === candidate}
                onClick={() => setView(candidate)}
                title={`${candidate[0].toUpperCase() + candidate.slice(1)} (${index + 1})`}
              >
                {candidate[0].toUpperCase() + candidate.slice(1)}
              </button>
            ))}
          </div>

          {/*
            History gets a project dropdown and nothing else. A status/cadence/
            reporter row over a list of commits is five controls that do nothing,
            and the filter is its own state rather than the sidebar's because one
            commit routinely spans projects — following the selection would make
            the same commit appear and disappear for reasons the row does not
            explain.
          */}
          {view === "history" ? (
            <select
              value={historyProject ?? ""}
              onChange={(e) => setHistoryProject(e.target.value || null)}
            >
              <option value="">Every project</option>
              {visibleProjects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.key} — {p.name}
                </option>
              ))}
            </select>
          ) : view === "agenda" ? (
            <select value={scope} onChange={(e) => setScope(e.target.value as AgendaScope)}>
              <option value="today">Today</option>
              <option value="week">This week</option>
              <option value="nextWeek">Next week</option>
              <option value="twoWeeks">This week and next</option>
              <option value="month">This month</option>
              <option value="next30Days">Next 30 days</option>
            </select>
          ) : view === "scratch" ? null : (
            <>
              {/*
                Calendar-only, and at the head of the row rather than replacing
                it: the shared filters below still narrow the grid, which is the
                whole reason the calendar reads `filtered` instead of going over
                IPC like the agenda does.
              */}
              {view === "calendar" && (
                <div className="cal-toolbar">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setMonth((m) => stepMonth(m, -1))}
                    title="Previous month ([)"
                  >
                    ‹
                  </button>
                  <span>{monthLabel(month)}</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setMonth((m) => stepMonth(m, 1))}
                    title="Next month (])"
                  >
                    ›
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setMonth(todayIso().slice(0, 7))}
                  >
                    Today
                  </button>
                </div>
              )}
              <select value={status} onChange={(e) => setStatus(e.target.value as Status | "all")}>
                <option value="all">Any status</option>
                {BOARD_ORDER.map((s) => (
                  <option key={s} value={s}>
                    {STATUS_LABELS[s]}
                  </option>
                ))}
              </select>
              <select value={cadence} onChange={(e) => setCadence(e.target.value)}>
                <option value="all">Any cadence</option>
                <option value="none">One-off</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
              </select>
              {/*
                Absent rather than empty in a vault where nobody has used the
                field: a select offering only "Any reporter" is a control that
                cannot do anything, and the toolbar is already five wide.
              */}
              {reporters.length > 0 && (
                <select
                  value={reporter}
                  onChange={(e) => setReporter(e.target.value)}
                  title="Who asked for the work"
                >
                  <option value="all">Any reporter</option>
                  {reporters.map((name) => (
                    <option key={name} value={name.toLowerCase()}>
                      {name}
                    </option>
                  ))}
                </select>
              )}
              {/*
                Toggles rather than a select, because "everything except
                subtasks" is one of the two things worth asking for and a select
                cannot say it. A role=group of aria-pressed buttons, not a
                tablist: selection here is not exclusive, and aria-selected
                would tell a screen reader it was.
              */}
              <div
                className="chips"
                role="group"
                aria-label="Filter by type"
                title="Show only these types. With none picked, every type is shown."
              >
                {ITEM_TYPES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="chip"
                    aria-pressed={types.has(t)}
                    onClick={() => toggleType(t)}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <label
                className="status-line"
                style={{ cursor: "pointer" }}
                title="Hides both endings — work that got done, and work that was disregarded"
              >
                <input
                  type="checkbox"
                  checked={openOnly}
                  onChange={(e) => setOpenOnly(e.target.checked)}
                />
                Hide closed
              </label>
              {view !== "calendar" && (
                <label
                  className="status-line"
                  style={{ cursor: "pointer" }}
                  title="Hides work not meant for today — a to-do whose start date is still ahead, and recurring work already ticked for this period. Both come back on their own."
                >
                  <input
                    type="checkbox"
                    checked={hideLater}
                    onChange={(e) => setHideLater(e.target.checked)}
                  />
                  Hide later
                </label>
              )}
              {/*
                Board-only, so it is absent on the backlog rather than present
                and inert. A checkbox and not a .chip: .chip capitalizes its
                label, which would render this as "Group By Project".
              */}
              {view === "board" && (
                <label
                  className="status-line"
                  style={{ cursor: "pointer" }}
                  title="One band per project, in sidebar order (g)"
                >
                  <input
                    type="checkbox"
                    checked={grouped}
                    onChange={(e) => setGrouped(e.target.checked)}
                  />
                  Group by project
                </label>
              )}
            </>
          )}

          <div className="spacer" />

          {/*
            This filters the view. Ctrl-K is the other one, and it searches the
            whole vault regardless of what is filtered here — the two are
            deliberately different tools, so the placeholder says which this is.
          */}
          {/* Hidden on Scratch (and "/" does nothing there): the notes are not filtered. */}
          {view !== "scratch" && (
            <input
              ref={searchRef}
              type="search"
              placeholder="Filter this view… (/)"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          )}
          <button
            className="btn"
            onClick={() => setPaletteOpen(true)}
            title="Search the whole vault (Ctrl-K)"
          >
            Search
          </button>
          <button
            className="btn btn-primary"
            onClick={() => setCreating({})}
            title="New item (n)"
          >
            + New
          </button>
        </div>

        {vault.error && (
          <div className="banner banner-warn">
            <span style={{ flex: 1 }}>{vault.error}</span>
            <button className="banner-close" onClick={vault.dismissError} aria-label="Dismiss">
              ✕
            </button>
          </div>
        )}

        {/* Without this, a file with broken YAML just vanishes from every view. */}
        {snapshot.errors.length > 0 && (
          <div className="banner banner-warn">
            <span style={{ flex: 1 }}>
              <strong>
                {snapshot.errors.length} file{snapshot.errors.length === 1 ? "" : "s"} failed to
                parse
              </strong>{" "}
              and {snapshot.errors.length === 1 ? "is" : "are"} not shown anywhere:{" "}
              {snapshot.errors.map((e, i) => (
                <span key={i}>
                  {i > 0 && "; "}
                  <code>{e}</code>
                </span>
              ))}
            </span>
          </div>
        )}

        {/*
          Its own banner, ahead of every other reason. Whether writes are still
          committed is not known: git can commit on top of what it cannot read.
          And there is no button, because core refuses to start a history over
          one that is there.
        */}
        {snapshot.git.fault !== undefined && (
          <div className="banner banner-info banner-history">
            <span style={{ flex: 1 }}>
              {CANNOT_READ} <code>{snapshot.git.fault}</code>. Until that is repaired, writes may not
              be committed and there may be no undo. Deletes still go to <code>.trash</code> and stay
              recoverable.
            </span>
          </div>
        )}

        {!snapshot.git.healthy && snapshot.git.fault === undefined && (
          <div className="banner banner-info banner-history">
            <span style={{ flex: 1 }}>
              Writes are not being committed, so there is no undo history.{" "}
              {!snapshot.git.gitAvailable ? (
                "Git is not installed, or not on this app's PATH."
              ) : snapshot.git.ignored ? (
                <>
                  The repository at <code>{snapshot.git.repoRoot}</code> ignores this vault. A
                  separate history here would be a second repository inside that one, which may be
                  what you want.
                </>
              ) : snapshot.git.isRepo ? (
                snapshot.git.lastError
              ) : (
                "The vault folder is not a git repository."
              )}{" "}
              Deletes still go to <code>.trash</code> and stay recoverable.
            </span>
            <HistorySetup
              git={snapshot.git}
              busy={vault.busy}
              turnOnHistory={vault.turnOnHistory}
            />
          </div>
        )}

        <div
          className={`content${bulkBarOpen ? " content-with-bulk-bar" : ""}${
            view === "scratch" && panelNote ? " content-with-promote" : ""
          }`}
        >
          {view === "backlog" && (
            <BacklogTable
              items={filtered}
              collapsed={collapsed}
              onToggleCollapse={toggleCollapse}
              selected={selected}
              onSelect={open}
              checked={checked}
              onCheck={toggleCheck}
              onCheckAll={setCheckedMany}
            />
          )}
          {view === "board" && (
            <Board
              items={filtered}
              projectOrder={projectOrder}
              projectNames={projectNames}
              grouped={grouped}
              statuses={boardStatuses}
              filterStatus={status}
              selected={selected}
              onSelect={open}
              onTransition={(key, next) =>
                void vault.mutate(() => calls.transitionItem(key, next))
              }
              onReorder={(key, position) =>
                void vault.mutate(() => calls.moveItem(key, position))
              }
            />
          )}
          {view === "agenda" && (
            <Agenda
              scope={scope}
              /*
                Not snapshot.items: the agenda's sections are computed in the
                core, over the whole vault, so this is the only thing keeping a
                hidden project's overdue work off the agenda. Without it, hiding
                would silence the board and the backlog but not the one view
                that leads with "Overdue".
              */
              items={visibleItems}
              selected={selected}
              onSelect={open}
              onOrder={setAgendaOrder}
              onTick={(key, undo) =>
                void vault.mutate(() => calls.tickItem(key, undefined, undo))
              }
            />
          )}
          {view === "calendar" && (
            <Calendar
              month={month}
              items={filtered}
              today={todayIso()}
              selected={selected}
              onSelect={open}
              onJumpToMonth={setMonth}
              onReschedule={(key, dueDate) =>
                void vault.mutate(() => calls.updateItem(key, { dueDate }))
              }
            />
          )}
          {view === "scratch" && (
            <ScratchPage
              notes={scratch}
              selectedId={scratchSelected}
              focusToken={captureFocus}
              editToken={noteEdit}
              onSelect={setScratchSel}
              onAdd={addNoteFromPage}
              onUpdate={updateNote}
              onAddMany={(lines) => addManyNotes(lines, false)}
              onRemove={(id) => void removeNote(id)}
              onOpenLink={(href) => void calls.openTarget({ kind: "external", value: href })}
            />
          )}
          {view === "history" && (
            <History
              git={snapshot.git}
              project={historyProject}
              /* Deliberately not visibleItems — see the memo above. */
              liveKeys={liveKeys}
              onSelect={open}
              followCommits={vault.followCommits}
            />
          )}
        </div>

        {/*
          Anchored to the bottom of .main, out of normal flow — see .bulk-bar's
          CSS. In flow it pushed .content down by its own height the instant a
          first checkbox was ticked, which read as the whole table jumping.
          Positioned rather than in the .toast slot for the reason recorded
          there: the undo toast can appear at the same moment a bulk edit
          finishes, and the two would collide in one fixed spot.
        */}
        {bulkBarOpen && (
          <BulkBar
            checkedItems={checkedItems}
            hiddenByFilter={checkedHiddenByFilter}
            reporters={allReporters}
            assignees={allAssignees}
            busy={vault.busy}
            onClear={clearChecked}
            onPushToJira={() => setJiraPushKeys([...checked])}
            onUpdate={(patch) => vault.updateItems([...checked], patch)}
          />
        )}
      </main>

      {view === "scratch" && panelNote && (
        <PromotePanel
          note={panelNote}
          /* The same lists the New item dialog gets, hidden projects dropped. */
          projects={visibleProjects}
          items={visibleItems}
          reporters={allReporters}
          defaultProject={project}
          sticky={stickyRef.current}
          focusToken={summaryFocus}
          onClose={() => setScratchSel(null)}
          onPromote={promoteNote}
        />
      )}

      {detailItem && (
        <ItemDetail
          item={detailItem}
          /* Parent choices, filtered like the create form's: a project this
             window says is not there is not somewhere to file work under. */
          items={visibleItems}
          reporters={allReporters}
          assignees={allAssignees}
          editSummary={editSummaryFor === detailItem.key}
          onEditSummaryConsumed={() => setEditSummaryFor(null)}
          onClose={closeDetail}
          onSelect={open}
          onDelete={handleDelete}
          onPushToJira={(key) => setJiraPushKeys([key])}
          onNewChild={(parent, type) =>
            setCreating({ project: parent.project, type, parent: parent.key })
          }
          mutate={vault.mutate}
          attachPaths={vault.attachPaths}
          head={snapshot.git.lastCommit?.hash}
          followCommits={vault.followCommits}
          refusedClicks={refusedClicks}
          onOutstandingChange={onOutstandingChange}
        />
      )}

      {jiraPushKeys && <JiraPush keys={jiraPushKeys} onClose={() => setJiraPushKeys(null)} />}

      {paletteOpen && (
        <CommandPalette
          /*
            Hidden projects and their items are out of the palette too. It sets
            the sidebar filter, and jumping to a project that is not in the
            sidebar would land on an empty view with nothing explaining it.
          */
          items={visibleItems}
          projects={visibleProjects}
          actions={
            checked.size > 0
              ? [
                  {
                    id: "push-to-jira",
                    label: "Push to Jira…",
                    meta: `${checked.size} checked`,
                    run: () => setJiraPushKeys([...checked]),
                  },
                ]
              : detailItem
                ? [
                    {
                      id: "push-to-jira",
                      label: "Push to Jira…",
                      meta: detailItem.key,
                      run: () => setJiraPushKeys([detailItem.key]),
                    },
                  ]
                : []
          }
          onClose={() => setPaletteOpen(false)}
          notes={scratch}
          onSelectItem={open}
          onSelectNote={(id) => showScratch(id)}
          onSelectProject={chooseProject}
        />
      )}

      {helpOpen && <ShortcutHelp onClose={() => setHelpOpen(false)} />}

      {claudeOpen && <ClaudeSettings onClose={() => setClaudeOpen(false)} />}
      {jiraOpen && <JiraSettings onClose={() => setJiraOpen(false)} vaultPeople={allAssignees} />}

      {creating && (
        <CreateDialog
          /* No creating work into a project you cannot see it land in. */
          projects={visibleProjects}
          items={visibleItems}
          reporters={allReporters}
          /* The sidebar's project, unless a prefill names the parent's. */
          defaultProject={creating.project ?? project}
          defaultType={creating.type}
          defaultParent={creating.parent}
          onClose={() => setCreating(null)}
          onCreate={vault.createItem}
        />
      )}

      {creatingProject && (
        <ProjectDialog
          /*
            Every project, hidden included — this list is only used to catch a
            key that is already taken, and a hidden project's key is still taken.
          */
          projects={snapshot.projects}
          onClose={() => setCreatingProject(false)}
          onCreate={handleCreateProject}
        />
      )}

      {showTrash && (
        <TrashPanel
          onClose={() => setShowTrash(false)}
          onRestore={(file) => vault.restore([file])}
          onRestoreNote={async (file) => {
            await vault.restoreScratch(file);
          }}
        />
      )}

      {showHidden && (
        <HiddenPanel
          projects={hiddenProjects}
          busy={vault.busy}
          onClose={() => setShowHidden(false)}
          onUnhide={handleUnhideProject}
        />
      )}

      {!vault.undo && notice && (
        <div className="toast" role="status">
          <span style={{ flex: 1 }}>{notice.message}</span>
          {notice.action && (
            <button
              className="btn"
              onClick={() => {
                notice.action?.run();
                setNotice(null);
              }}
            >
              {notice.action.label}
            </button>
          )}
          <button className="banner-close" onClick={() => setNotice(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {/* Stays up, so not over the bulk bar's buttons. */}
      {!vault.undo && !notice && !bulkBarOpen && keptNotice && (
        <div className="toast" role="status">
          <span style={{ flex: 1 }}>{keptNotice}</span>
          <button className="banner-close" onClick={onDismissKept} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {vault.undo && (
        <div className="toast">
          <span style={{ flex: 1 }}>{vault.undo.message}</span>
          <button
            className="btn"
            onClick={() => void vault.undoLast()}
            disabled={vault.busy}
          >
            Undo
          </button>
          <button className="banner-close" onClick={vault.dismissUndo} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}
    </div>
  );
}

function monthLabel(month: string): string {
  const [year, monthIndex] = month.split("-").map(Number);
  return new Date(year, monthIndex - 1, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function shortenPath(full: string): string {
  const parts = full.split(/[\\/]/);
  return parts.length <= 3 ? full : `…${parts.slice(-2).join("/")}`;
}
