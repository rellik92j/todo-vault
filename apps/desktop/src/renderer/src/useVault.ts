import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CreateItemInput, Item, ScratchNote, TurnOnHistoryResult } from "todo-vault";
import type { MaybeSnapshot, Result, VaultApi, VaultSnapshot } from "@shared/api";

/**
 * The renderer's whole data layer: one snapshot, replaced wholesale.
 *
 * No query cache, because there is no network and nothing to invalidate — main
 * pushes a fresh snapshot whenever disk changes, and every call returns the
 * whole thing. A cache here would only be a second copy to keep in sync.
 */

/** An offer to undo the last destructive action, shown as a toast. */
export interface UndoOffer {
  message: string;
  /** Which trash the files are in, and so which restore puts them back. */
  kind: "items" | "scratch";
  /** The trashed filenames to hand back: to restoreItem, or to restoreScratch. */
  files: string[];
}

export interface VaultState {
  snapshot: VaultSnapshot | null;
  loading: boolean;
  /** Set when a call came back `ok: false`. Cleared on the next success. */
  error: string | null;
  busy: boolean;
  undo: UndoOffer | null;
  dismissError: () => void;
  dismissUndo: () => void;
  chooseVault: () => Promise<void>;
  openVault: (root: string) => Promise<void>;
  reload: () => Promise<void>;

  /**
   * Run a mutation and adopt the snapshot it returns.
   *
   * Resolves to the error message on failure rather than throwing, so callers
   * can react — the delete flow turns "has children" into a confirmation instead
   * of an error toast.
   */
  mutate: (
    call: () => Promise<Result<VaultSnapshot | MaybeSnapshot>>,
    options?: { undo?: UndoOffer },
  ) => Promise<string | null>;

  /**
   * Create and delete return more than a snapshot — the new key, and what went
   * to the trash — so they get their own helpers rather than bending `mutate`
   * into a generic that every other call site would have to unwrap.
   */
  createItem: (input: Record<string, unknown>) => Promise<string | null>;
  /**
   * Create a project. Returns only a snapshot, so it could have gone through
   * `mutate` — except that `mutate` surfaces a failure as the banner over the
   * main pane, and "Project ACME already exists" belongs in the dialog that is
   * still open, beside the field that caused it. So it keeps its error too.
   */
  createProject: (input: Parameters<VaultApi["createProject"]>[0]) => Promise<string | null>;
  deleteItem: (
    key: string,
    cascade: boolean,
  ) => Promise<{ error: string | null; files: string[] }>;
  /**
   * The backlog's bulk edit. Its own helper rather than a `mutate` call: a
   * successful write here still needs to report which keys were skipped and
   * why, which `mutate`'s plain-snapshot contract has nowhere to carry.
   */
  updateItems: (
    keys: string[],
    patch: Record<string, unknown>,
  ) => Promise<{
    error: string | null;
    updated: number;
    skipped: Array<{ key: string; reason: string }>;
  }>;
  /**
   * Attach dropped paths. A helper for the same reason `updateItems` is one:
   * main may have linked a file in place instead of copying it, because the
   * file lives in a synced folder, and the panel has to be able to say so.
   * `mutate` carries a snapshot and nothing else.
   */
  attachPaths: (
    key: string,
    paths: string[],
    copy: boolean,
  ) => Promise<{ error: string | null; linkedInstead: string[]; skippedNoPath: number }>;
  restore: (files: string[]) => Promise<void>;
  /**
   * Add a scratch note. Resolves to the error rather than raising the shared
   * banner, like createItem: "A scratch note needs some text" belongs beside
   * the box that was typed into.
   */
  addScratch: (text: string) => Promise<{ error: string | null; note: ScratchNote | null }>;
  /** Replace a note's text. Same resolve as addScratch. */
  updateScratch: (id: string, text: string) => Promise<{ error: string | null; note: ScratchNote | null }>;
  /** Trash a note and offer Undo. Resolves to an error message, or null. */
  removeScratch: (id: string) => Promise<string | null>;
  /** Put a trashed note back, by the filename removeScratch reported. */
  restoreScratch: (file: string) => Promise<{ error: string | null; note: ScratchNote | null }>;
  /**
   * Promote a note. Deliberately not createItem: that one selects what it made,
   * which would open the item's panel over the form this was called from. The
   * item is reported by key and the caller says where to go.
   *
   * `createdKey` is set when the item exists even though `error` is too — the
   * core's "Created KEY, but the note stayed" case — so a caller can show the
   * message and still not offer a second Create.
   */
  promoteScratch: (
    id: string,
    input: CreateItemInput,
    keep: boolean,
  ) => Promise<{ error: string | null; item: Item | null; createdKey: string | null }>;
  /** Undo whatever the toast is offering, from whichever trash it came out of. */
  undoLast: () => Promise<void>;
  /**
   * Set git up for the open vault. A helper rather than `mutate` because the
   * outcome is the point: `needs-identity` and `nested` are not failures, they
   * are the banner's cue to ask for two fields or explain a choice. A real
   * failure stays out of the shared error banner, so it can be shown next to
   * the button that caused it.
   */
  turnOnHistory: (
    options: Parameters<VaultApi["turnOnHistory"]>[0],
  ) => Promise<{ error: string | null; result: TurnOnHistoryResult | null }>;
  /** Selects the item created by the last successful createItem, if any. */
  lastCreated: string | null;
}

export function useVault(): VaultState {
  const [snapshot, setSnapshot] = useState<VaultSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoOffer | null>(null);
  const [lastCreated, setLastCreated] = useState<string | null>(null);

  /** Guards against a late reply from an abandoned call clobbering newer state. */
  const generation = useRef(0);

  const run = useCallback(
    async (call: () => Promise<Result<MaybeSnapshot>>, { silent = false } = {}) => {
      const mine = ++generation.current;
      if (!silent) setLoading(true);
      try {
        const result = await call();
        if (mine !== generation.current) return;
        if (result.ok) {
          setError(null);
          // Null means "no vault chosen" or "dialog cancelled". Only the former
          // should clear the view, and that only happens before one is open.
          if (result.value !== null || snapshot === null) setSnapshot(result.value);
        } else {
          setError(result.message);
        }
      } catch (err) {
        if (mine === generation.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mine === generation.current) setLoading(false);
      }
    },
    [snapshot],
  );

  useEffect(() => {
    void run(() => window.vault.getSnapshot());
    // Deliberately once, on mount: this is the initial load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Disk changes arrive as pushes rather than polling.
  useEffect(() => {
    return window.vault.onChanged((incoming) => {
      generation.current += 1;
      setSnapshot(incoming);
      setLoading(false);
    });
  }, []);

  const mutate = useCallback<VaultState["mutate"]>(async (call, options) => {
    setBusy(true);
    try {
      const result = await call();
      if (!result.ok) {
        // Surfaced *and* returned. Most callers pass the result to `void`, so a
        // failure that is only returned goes unseen — which is how a rejected
        // reorder looked like a card that simply refused to move. Callers that
        // treat a refusal as a question (delete, with its cascade prompt) use
        // the dedicated helpers instead.
        setError(result.message);
        return result.message;
      }
      generation.current += 1;
      setError(null);
      if (result.value) setSnapshot(result.value);
      if (options?.undo) setUndo(options.undo);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
    }
  }, []);

  const createItem = useCallback(async (input: Record<string, unknown>) => {
    setBusy(true);
    try {
      const result = await window.vault.createItem(input as never);
      if (!result.ok) return result.message;
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      setLastCreated(result.value.key);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
    }
  }, []);

  const createProject = useCallback<VaultState["createProject"]>(async (input) => {
    setBusy(true);
    try {
      const result = await window.vault.createProject(input);
      if (!result.ok) return result.message;
      generation.current += 1;
      setError(null);
      setSnapshot(result.value);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
    }
  }, []);

  const deleteItem = useCallback(async (key: string, cascade: boolean) => {
    setBusy(true);
    try {
      const result = await window.vault.deleteItem(key, cascade);
      if (!result.ok) return { error: result.message, files: [] };
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);

      const files = result.value.trashed.map((t) => t.trashedTo.split("/").pop() as string);
      const dangling = [...new Set(result.value.trashed.flatMap((t) => t.danglingBacklinks))];
      setUndo({
        kind: "items",
        message:
          `Trashed ${result.value.trashed.map((t) => t.key).join(", ")}.` +
          (dangling.length ? ` Still linked from ${dangling.join(", ")}.` : ""),
        files,
      });
      return { error: null, files };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), files: [] };
    } finally {
      setBusy(false);
    }
  }, []);

  const updateItems = useCallback(async (keys: string[], patch: Record<string, unknown>) => {
    setBusy(true);
    try {
      const result = await window.vault.updateItems(keys, patch as never);
      if (!result.ok) return { error: result.message, updated: 0, skipped: [] };
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return { error: null, updated: result.value.updated, skipped: result.value.skipped };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { error: message, updated: 0, skipped: [] };
    } finally {
      setBusy(false);
    }
  }, []);

  const attachPaths = useCallback(async (key: string, paths: string[], copy: boolean) => {
    setBusy(true);
    try {
      const result = await window.vault.attachPaths(key, paths, copy);
      // A failure still goes to the shared banner — a drop that attached
      // nothing should not be silent just because this call reports its own
      // errors as well.
      if (!result.ok) {
        setError(result.message);
        return { error: result.message, linkedInstead: [], skippedNoPath: 0 };
      }
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return {
        error: null,
        linkedInstead: result.value.linkedInstead,
        skippedNoPath: result.value.skippedNoPath,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      return { error: message, linkedInstead: [], skippedNoPath: 0 };
    } finally {
      setBusy(false);
    }
  }, []);

  const turnOnHistory = useCallback(
    async (options: Parameters<VaultApi["turnOnHistory"]>[0]) => {
      setBusy(true);
      try {
        const result = await window.vault.turnOnHistory(options);
        if (!result.ok) return { error: result.message, result: null };
        generation.current += 1;
        setError(null);
        setSnapshot(result.value.snapshot);
        return { error: null, result: result.value.result };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err), result: null };
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const restore = useCallback(async (files: string[]) => {
    setBusy(true);
    try {
      // Deepest-first on the way out, so parents come back before their children.
      for (const file of [...files].reverse()) {
        const result = await window.vault.restoreItem(file);
        if (!result.ok) {
          setError(result.message);
          break;
        }
        generation.current += 1;
        setSnapshot(result.value);
      }
      setUndo(null);
    } finally {
      setBusy(false);
    }
  }, []);

  const addScratch = useCallback<VaultState["addScratch"]>(async (text) => {
    setBusy(true);
    try {
      const result = await window.vault.addScratch(text);
      if (!result.ok) return { error: result.message, note: null };
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return { error: null, note: result.value.note };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), note: null };
    } finally {
      setBusy(false);
    }
  }, []);

  const updateScratch = useCallback<VaultState["updateScratch"]>(async (id, text) => {
    setBusy(true);
    try {
      const result = await window.vault.updateScratch(id, text);
      if (!result.ok) return { error: result.message, note: null };
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return { error: null, note: result.value.note };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), note: null };
    } finally {
      setBusy(false);
    }
  }, []);

  const removeScratch = useCallback<VaultState["removeScratch"]>(async (id) => {
    setBusy(true);
    try {
      const result = await window.vault.removeScratch(id);
      if (!result.ok) {
        setError(result.message);
        return result.message;
      }
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      setUndo({ kind: "scratch", message: "Trashed a scratch note.", files: [result.value.removed.file] });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
    }
  }, []);

  const restoreScratch = useCallback<VaultState["restoreScratch"]>(async (file) => {
    setBusy(true);
    try {
      const result = await window.vault.restoreScratch(file);
      if (!result.ok) {
        setError(result.message);
        return { error: result.message, note: null };
      }
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return { error: null, note: result.value.note };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), note: null };
    } finally {
      setBusy(false);
    }
  }, []);

  const promoteScratch = useCallback<VaultState["promoteScratch"]>(async (id, input, keep) => {
    setBusy(true);
    try {
      const result = await window.vault.promoteScratch(id, input, keep);
      if (!result.ok) {
        const stayed = /^Created (\S+), but the note stayed/.exec(result.message);
        return { error: result.message, item: null, createdKey: stayed ? stayed[1] : null };
      }
      generation.current += 1;
      setError(null);
      setSnapshot(result.value.snapshot);
      return { error: null, item: result.value.item, createdKey: result.value.item.key };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), item: null, createdKey: null };
    } finally {
      setBusy(false);
    }
  }, []);

  const undoLast = useCallback(async () => {
    if (!undo) return;
    if (undo.kind === "items") return restore(undo.files);
    for (const file of undo.files) {
      const { error: message } = await restoreScratch(file);
      if (message) break;
    }
    setUndo(null);
  }, [undo, restore, restoreScratch]);

  return useMemo<VaultState>(
    () => ({
      snapshot,
      loading,
      busy,
      error,
      undo,
      dismissError: () => setError(null),
      dismissUndo: () => setUndo(null),
      chooseVault: () => run(() => window.vault.chooseVault()),
      openVault: (root: string) => run(() => window.vault.openVault(root)),
      reload: () => run(() => window.vault.reload(), { silent: true }),
      mutate,
      createItem,
      createProject,
      deleteItem,
      updateItems,
      attachPaths,
      restore,
      addScratch,
      updateScratch,
      removeScratch,
      restoreScratch,
      promoteScratch,
      undoLast,
      turnOnHistory,
      lastCreated,
    }),
    [
      snapshot,
      loading,
      busy,
      error,
      undo,
      lastCreated,
      run,
      mutate,
      createItem,
      createProject,
      deleteItem,
      updateItems,
      attachPaths,
      restore,
      addScratch,
      updateScratch,
      removeScratch,
      restoreScratch,
      promoteScratch,
      undoLast,
      turnOnHistory,
    ],
  );
}
