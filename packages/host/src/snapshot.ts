import type { AgendaSection, GitStatus, Item, Project, ScratchNote } from "todo-vault";

/**
 * The shapes `VaultService` hands to a UI.
 *
 * This is their one home. The desktop's `src/shared/api.ts` re-exports them
 * type-only rather than restating them (TV-67), so a field added here reaches
 * its renderer too. They are plain data, so they cross Electron's IPC and a
 * VS Code webview's postMessage alike.
 */

export interface ProjectSummary extends Project {
  openItems: number;
  totalItems: number;
  /**
   * Whether this project is hidden from the sidebar.
   *
   * Derived from `status === "archived"`, so a UI never learns the encoding
   * and never has to remember which of the four status values is
   * load-bearing. The raw `status` still comes across on the Project fields —
   * this is the interpretation of it, not a replacement for it.
   */
  hidden: boolean;
}

/**
 * The whole vault, sent after every read and every mutation.
 *
 * Reconciling per-item deltas would be a bug farm for no gain at this size —
 * `load()` already rebuilds the entire index on any change.
 */
export interface VaultSnapshot {
  root: string;
  /**
   * Which opening of a vault this is a snapshot of: 1 for the first vault the
   * service opened, and higher each time it opens one, the same folder again
   * included. The number belongs to one service, and each new `VaultService`
   * starts at 1 again. So among snapshots of one service, a lower number than
   * one already shown is of a vault that has been left (TV-128); a host with
   * more than one compares which service gave the snapshot first (EMBED.md,
   * "Opening another vault"). `VaultService` always sets it; it is optional
   * because an older host did not.
   */
  opening?: number;
  projects: ProjectSummary[];
  items: Item[];
  /**
   * Files that failed to parse, items and scratch notes alike. Surfaced in the
   * UI; otherwise they vanish silently.
   */
  errors: string[];
  /**
   * Every scratch note, newest first. On the snapshot rather than behind its own
   * call because the sidebar shows the newest few and a count on every view.
   */
  scratch: ScratchNote[];
  git: GitStatus;
  trashCount: number;
  loadedAt: string;
}

/** Agenda sections carry keys, not items, so the payload does not duplicate the snapshot. */
export interface AgendaView {
  kind: AgendaSection["kind"];
  scope: AgendaSection["scope"];
  from?: string;
  to?: string;
  /**
   * Display subdivisions of a long `due` window, straight from the core,
   * passed through untouched: which dates count as "this week" depends on
   * today's date, so the core owns it and the UI draws it.
   */
  bands?: AgendaSection["bands"];
  keys: string[];
}

/** Re-exported rather than restated, so a scope added in core reaches every UI. */
export type AgendaScope = AgendaSection["scope"];
