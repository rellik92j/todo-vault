import { useCallback, useSyncExternalStore } from "react";

import { useShownVault } from "./vault-calls";

/**
 * Text that has been typed and not saved, kept outside the components it was
 * typed into (TV-129).
 *
 * In a component it either goes with the panel or, worse, stays in the box
 * while the panel moves on, and a comment meant for one item is posted to
 * another. Here each text belongs to its vault and its item, so a box shows
 * only its own, and a switch of vault takes nothing away.
 *
 * In memory only: closing the app still loses it.
 */

export interface LinkDraft {
  open: boolean;
  type: string;
  target: string;
  label: string;
}

/** A scratch note open for editing. */
export interface NoteEdit {
  id: string;
  draft: string;
  /** The note's text the edit began from, or that it last saved. */
  base: string;
  /** What this edit last tried to save, which may be on disk whatever the reply says. */
  sent?: string;
  error: string | null;
  /** The save was refused with "No scratch note": the file is gone. */
  missing: boolean;
}

/** A description that was typed and not saved. */
export interface KeptDescription {
  text: string;
  /** What the item's description was when its editor opened. */
  base: string;
  /**
   * Never sent, because the description had changed while it was typed. Without
   * it, the vault refused the save.
   */
  held?: true;
}

interface DraftValues {
  /** A comment on an item, by the item's id. */
  comment: string;
  /** The "+ add" link form, by the item's id. */
  link: LinkDraft;
  /** Descriptions that were typed and not saved, by the item's id, oldest first. */
  description: readonly KeptDescription[];
  /** The sidebar's Scratch box. */
  sidebarNote: string;
  /** The Scratch page's box. */
  pageNote: string;
  noteEdit: NoteEdit | null;
}

export type DraftKind = keyof DraftValues;

export const EMPTY_DRAFTS: Readonly<DraftValues> = {
  comment: "",
  link: { open: false, type: "url", target: "", label: "" },
  description: [],
  sidebarNote: "",
  pageNote: "",
  noteEdit: null,
};

interface Entry {
  kind: DraftKind;
  value: DraftValues[DraftKind];
  /** The key of the item it is about, for the notice. */
  about: string;
}

/** Windows ignores letter case in a path, and a vault can be opened with either. */
function rootKey(root: string): string {
  return /^([a-z]:|\\\\)/i.test(root) ? root.toLowerCase() : root;
}

function hasText({ kind, value }: Entry): boolean {
  switch (kind) {
    case "link": {
      const link = value as LinkDraft;
      return link.target.trim() !== "" || link.label.trim() !== "";
    }
    case "noteEdit":
      return value !== null;
    case "description":
      return (value as readonly KeptDescription[]).length > 0;
    default:
      return (value as string).trim() !== "";
  }
}

const WHAT: Record<DraftKind, (about: string) => string> = {
  comment: (about) => `unsent comment on ${about}`,
  link: (about) => `link for ${about}`,
  description: (about) => `unsaved description of ${about}`,
  sidebarNote: () => "note in the sidebar",
  pageNote: () => "note on the Scratch page",
  noteEdit: () => "change to a scratch note",
};

/** The same text to a reader: the core trims as it saves, so the ends do not count. */
export function sameText(a: string, b: string): boolean {
  const plain = (text: string): string => text.replace(/\r\n/g, "\n").trim();
  return plain(a) === plain(b);
}

/**
 * Whether a note open for editing now says something this edit neither began
 * from nor wrote itself, so that saving would replace someone else's text.
 */
export function noteChangedSince(edit: Pick<NoteEdit, "base" | "sent">, now: string): boolean {
  return !sameText(now, edit.base) && (edit.sent === undefined || !sameText(now, edit.sent));
}

/**
 * What closing a description editor on `text` has to do: `base` is what it
 * opened with and `now` what the item says by now.
 *
 * "hold" is typed text over a description that changed meanwhile, which only
 * the person can choose between.
 */
export function leavingDescription({
  text,
  base,
  now,
}: {
  text: string;
  base: string;
  now: string;
}): "nothing" | "save" | "hold" {
  if (sameText(text, base) || sameText(text, now)) return "nothing";
  return sameText(now, base) ? "save" : "hold";
}

/**
 * The kept descriptions with one more. A held text never takes the place of
 * another; a refused one replaces the refused one before it.
 */
export function keepDescription(
  kept: readonly KeptDescription[],
  next: KeptDescription,
): readonly KeptDescription[] {
  const same = kept.find((k) => k.text === next.text);
  // A held text that was then sent, and refused, still waits for a choice.
  const entry: KeptDescription = same?.held ? { ...next, held: true } : next;
  return [...kept.filter((k) => k !== same && (k.held || entry.held)), entry];
}

/** A comment that was not posted, put back in front of whatever was typed since. */
export function putBack(unsent: string, typedSince: string): string {
  return typedSince.trim() === "" ? unsent : `${unsent}\n\n${typedSince}`;
}

export class DraftStore {
  private readonly vaults = new Map<string, { root: string; entries: Map<string, Entry> }>();
  private readonly listeners = new Set<() => void>();

  get<K extends DraftKind>(root: string, kind: K, id: string): DraftValues[K] {
    const entry = this.vaults.get(rootKey(root))?.entries.get(`${kind}:${id}`);
    return (entry ? entry.value : EMPTY_DRAFTS[kind]) as DraftValues[K];
  }

  set<K extends DraftKind>(root: string, kind: K, id: string, value: DraftValues[K], about = ""): void {
    const vault = this.vaults.get(rootKey(root)) ?? { root, entries: new Map<string, Entry>() };
    this.vaults.set(rootKey(root), vault);
    if (value === EMPTY_DRAFTS[kind]) vault.entries.delete(`${kind}:${id}`);
    else vault.entries.set(`${kind}:${id}`, { kind, value, about });
    for (const listener of this.listeners) listener();
  }

  /** What the ✕ and Escape throw away with the panel: the half-typed comment and link. */
  discardItem(root: string, id: string): void {
    this.set(root, "comment", id, EMPTY_DRAFTS.comment);
    this.set(root, "link", id, EMPTY_DRAFTS.link);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * What to say about text left in vaults other than the one on screen, or null
   * when there is none.
   */
  keptElsewhere(shownRoot: string): string | null {
    const sentences: string[] = [];
    for (const [key, { root, entries }] of this.vaults) {
      if (key === rootKey(shownRoot)) continue;
      const what = [...entries.values()].filter(hasText).map((e) => WHAT[e.kind](e.about));
      if (!what.length) continue;
      const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
      sentences.push(
        `Your ${listOf(what)} ${what.length === 1 ? "is" : "are"} kept with ${name} until you close the app.`,
      );
    }
    return sentences.length ? sentences.join(" ") : null;
  }
}

function listOf(what: string[]): string {
  if (what.length > 3) return `${what.slice(0, 2).join(", ")} and ${what.length - 2} more texts`;
  return what.length === 1 ? what[0] : `${what.slice(0, -1).join(", ")} and ${what[what.length - 1]}`;
}

export const drafts = new DraftStore();

/**
 * `useState` for a draft of the vault on screen. The setter keeps writing to
 * the draft it was made for, so a save that fails after the window has moved on
 * puts its text back where it came from.
 */
export function useDraft<K extends DraftKind>(
  kind: K,
  id = "",
  about = "",
): [DraftValues[K], (next: DraftValues[K] | ((current: DraftValues[K]) => DraftValues[K])) => void] {
  const { root } = useShownVault();
  const value = useSyncExternalStore(drafts.subscribe, () => drafts.get(root, kind, id));
  const set = useCallback(
    (next: DraftValues[K] | ((current: DraftValues[K]) => DraftValues[K])) => {
      const value = typeof next === "function" ? next(drafts.get(root, kind, id)) : next;
      drafts.set(root, kind, id, value, about);
    },
    [root, kind, id, about],
  );
  return [value, set];
}

/** The notice for `keptElsewhere`, up to date as drafts come and go. */
export function useKeptElsewhere(shownRoot: string | null): string | null {
  return useSyncExternalStore(drafts.subscribe, () =>
    shownRoot === null ? null : drafts.keptElsewhere(shownRoot),
  );
}
