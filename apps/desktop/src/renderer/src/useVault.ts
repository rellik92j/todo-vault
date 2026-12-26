import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CreateItemInput, Item, ScratchNote, TurnOnHistoryResult } from "todo-vault";
import type { MaybeSnapshot, Result, VaultApi, VaultCalls, VaultSnapshot } from "@shared/api";
import { onceReadable } from "@shared/switch-error";

import { adoptSnapshot, hasMovedOn } from "./adopt-snapshot";
import { commitLooks, isLateCommit, sameGit } from "./late-commit";
import { splitStopped } from "./paste";
import { callsFor } from "./vault-calls";

/**
 * The renderer's whole data layer: one snapshot, replaced wholesale.
 *
 * No query cache, because there is no network and nothing to invalidate — main
 * pushes a fresh snapshot whenever disk changes, and every call returns the
 * whole thing. A cache here would only be a second copy to keep in sync.
 *
 * Every call that touches the vault is tied to the one on screen (TV-128). A
 * reply that comes after the window has moved to another vault does not bring
 * the old one back, and leaves neither an Undo nor a selection behind.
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
  /** The calls for the vault on screen. While none is, they are all refused. */
  calls: VaultCalls;
  /** A switch of vault is under way, from the folder dialog to the new view. */
  switching: boolean;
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
   * A history that shows on screen calls this, and calls what it returns when it
   * goes. Until then the window looks for commits that come after the change
   * they belong to. See late-commit.ts.
   */
  followCommits: () => () => void;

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
  /**
   * One note per line, last line first, so they read in the order given (the
   * list is newest first). Stops at the first refusal; `saved` counts those
   * before it. `note` is the last one made, which is the first line.
   */
  addScratchLines: (
    lines: string[],
  ) => Promise<{ saved: number; error: string | null; note: ScratchNote | null }>;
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

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * What the banner says. `opening`: it came from opening or reading a vault, so it
 * can stop being true by itself, once that vault is on screen. A write that was
 * refused stays refused.
 */
interface Failure {
  message: string;
  opening: boolean;
}

type Attempt<T> =
  /** `here`: the vault the call was for is still the one on screen. */
  { ok: true; value: T; here: boolean } | { ok: false; message: string };

/**
 * How long a switch still waits for its reply once the other vault is on screen.
 * Normally the reply is a moment behind, while main finishes: it refuses another
 * switch until then, so the window is not handed back any sooner than it has to be.
 */
const SWITCH_GRACE_MS = 5000;

export function useVault(): VaultState {
  const [snapshot, setSnapshot] = useState<VaultSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [undo, setUndo] = useState<UndoOffer | null>(null);
  const [lastCreated, setLastCreated] = useState<string | null>(null);

  /** Guards against a late reply from an abandoned call clobbering newer state. */
  const generation = useRef(0);

  /** `snapshot` as of now, for a reply that lands before the next render. */
  const shown = useRef<VaultSnapshot | null>(null);

  const show = useCallback((incoming: VaultSnapshot | null, options?: { switchReply?: boolean }) => {
    const before = shown.current;
    const next = incoming && adoptSnapshot(before, incoming, options);
    if (next === before) return;
    shown.current = next;
    setSnapshot(next);
    if (before && before.root !== next?.root) {
      setUndo(null);
      setLastCreated(null);
    }
  }, []);

  const root = snapshot?.root ?? "";
  const calls = useMemo(() => callsFor(root), [root]);

  const run = useCallback(
    async (call: () => Promise<Result<MaybeSnapshot>>, { silent = false } = {}) => {
      const mine = ++generation.current;
      if (!silent) setLoading(true);
      try {
        const result = await call();
        if (mine !== generation.current) return;
        if (result.ok) {
          setFailure(null);
          if (result.value) show(result.value);
        } else {
          setFailure({ message: result.message, opening: true });
        }
      } catch (err) {
        if (mine === generation.current) setFailure({ message: messageOf(err), opening: true });
      } finally {
        if (mine === generation.current) setLoading(false);
      }
    },
    [show],
  );

  useEffect(() => {
    void run(() => window.vault.getSnapshot());
    // Deliberately once, on mount: this is the initial load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The switch under way, and what was on screen when it began. */
  const inSwitch = useRef<{ before: VaultSnapshot | null } | null>(null);
  const endSwitch = useCallback(() => {
    inSwitch.current = null;
    setSwitching(false);
  }, []);

  /**
   * One look for a commit newer than the snapshot on screen has. Only the log is
   * read, and only its newest entry, so a look that finds nothing costs one git.
   * A look that fails says nothing: the history on screen reports its own.
   */
  const lookForCommit = useCallback(async () => {
    const before = shown.current;
    if (!before) return;
    try {
      const page = await callsFor(before.root).getHistory({ limit: 1 });
      const now = shown.current;
      if (!page.ok || !now || hasMovedOn(before, now)) return;
      if (!isLateCommit(page.value.entries[0], now.git.lastCommit)) return;

      const asked = generation.current;
      const fresh = await window.vault.getSnapshot();
      // Something newer has come meanwhile, or another vault is being opened.
      if (!fresh.ok || !fresh.value || asked !== generation.current) return;
      if (hasMovedOn(shown.current, fresh.value) || sameGit(now.git, fresh.value.git)) return;
      show(fresh.value);
    } catch {
      // See above.
    }
  }, [show]);

  const looks = useMemo(
    () =>
      commitLooks(
        () => void lookForCommit(),
        () => {
          const git = shown.current?.git;
          return git !== undefined && git.isRepo && !git.ignored;
        },
      ),
    [lookForCommit],
  );
  // The looks were for the vault that was on screen. A history that stays up
  // over the next one is a history just opened there.
  const opening = snapshot?.opening;
  useEffect(() => {
    looks.changed();
    return looks.cancel;
  }, [looks, root, opening]);

  // Disk changes arrive as pushes rather than polling.
  useEffect(() => {
    return window.vault.onChanged((incoming) => {
      generation.current += 1;
      const hadNone = shown.current === null;
      show(incoming);
      looks.changed();
      // The window had nothing to show and said why. That has changed.
      if (hadNone) {
        setFailure((current) => {
          if (!current?.opening) return current;
          const message = onceReadable(current.message, incoming.root);
          return message === null ? null : { message, opening: true };
        });
      }
      // The other vault is on screen, so if the reply that should say so never
      // comes, the window must not stay inert for it.
      const pending = inSwitch.current;
      if (pending && hasMovedOn(pending.before, shown.current)) {
        setTimeout(() => {
          if (inSwitch.current === pending) endSwitch();
        }, SWITCH_GRACE_MS);
      }
      setLoading(false);
    });
  }, [show, endSwitch, looks]);

  /**
   * Open another vault. Not `run`: a disk change or a finished save arriving
   * meanwhile makes `run` drop its reply, and here that reply is the new vault.
   */
  const switchTo = useCallback(
    async (call: () => Promise<Result<MaybeSnapshot>>) => {
      if (inSwitch.current) return;
      const mine = { before: shown.current };
      inSwitch.current = mine;
      setSwitching(true);
      // Cleared now and not on success: a save that is refused because the
      // other vault has opened must still be readable once that one shows.
      setFailure(null);
      const failed = async (message: string): Promise<void> => {
        const said: Failure = { message, opening: true };
        setFailure(said);
        // Whatever is open now is what the window has to show, if that is
        // nothing then nothing.
        const now = await window.vault.getSnapshot().catch(() => null);
        const open = now?.ok ? now.value : null;
        show(open);
        // It can be read after all. With one open before, most failures are
        // about the other vault and still hold.
        // Not if something else has been said meanwhile.
        if (open) {
          const left = onceReadable(message, open.root) ?? (mine.before ? message : null);
          setFailure((current) =>
            current !== said ? current : left === null ? null : { message: left, opening: true },
          );
        }
      };
      try {
        const result = await call();
        // Null is a cancelled dialog.
        if (result.ok) {
          if (result.value) show(result.value, { switchReply: true });
        } else {
          await failed(result.message);
        }
      } catch (err) {
        await failed(messageOf(err));
      } finally {
        // Not if this one was given up on and another has begun since.
        if (inSwitch.current === mine) endSwitch();
      }
    },
    [show, endSwitch],
  );

  /**
   * Make one call about the vault on screen and adopt the snapshot in its reply.
   *
   * `banner` shows a failure over the main pane. Without it the caller shows it
   * where it happened, unless the window has moved to another vault by then:
   * that place is gone, so the banner has it either way. `inBanner` words it for
   * the banner, where the call was one step of something larger.
   */
  const attempt = useCallback(
    async <T>(
      call: () => Promise<Result<T>>,
      snapshotOf: (value: T) => VaultSnapshot | null,
      {
        banner = false,
        inBanner = (message) => message,
      }: { banner?: boolean; inBanner?: (message: string, otherVault: boolean) => string } = {},
    ): Promise<Attempt<T>> => {
      setBusy(true);
      const here = (): boolean => (shown.current?.root ?? "") === root;
      const refused = (message: string, always: boolean, otherVault = false): Attempt<T> => {
        if (always || !here()) setFailure({ message: inBanner(message, otherVault), opening: false });
        return { ok: false, message };
      };
      try {
        const result = await call();
        if (!result.ok) {
          const otherVault = result.code === "other-vault";
          return refused(result.message, banner || otherVault, otherVault);
        }
        if (here()) {
          generation.current += 1;
          setFailure(null);
        }
        const next = snapshotOf(result.value);
        if (next) show(next);
        return { ok: true, value: result.value, here: here() };
      } catch (err) {
        return refused(messageOf(err), banner);
      } finally {
        setBusy(false);
      }
    },
    [root, show],
  );

  const mutate = useCallback<VaultState["mutate"]>(
    async (call, options) => {
      // Surfaced *and* returned. Most callers pass the result to `void`, so a
      // failure that is only returned goes unseen — which is how a rejected
      // reorder looked like a card that simply refused to move. Callers that
      // treat a refusal as a question (delete, with its cascade prompt) use
      // the dedicated helpers instead.
      const done = await attempt(call, (value) => value, { banner: true });
      if (!done.ok) return done.message;
      if (options?.undo && done.here) setUndo(options.undo);
      return null;
    },
    [attempt],
  );

  const createItem = useCallback(
    async (input: Record<string, unknown>) => {
      const done = await attempt(() => calls.createItem(input as never), (value) => value.snapshot);
      if (!done.ok) return done.message;
      if (done.here) setLastCreated(done.value.key);
      return null;
    },
    [attempt, calls],
  );

  const createProject = useCallback<VaultState["createProject"]>(
    async (input) => {
      const done = await attempt(() => calls.createProject(input), (value) => value);
      return done.ok ? null : done.message;
    },
    [attempt, calls],
  );

  const deleteItem = useCallback(
    async (key: string, cascade: boolean) => {
      const done = await attempt(() => calls.deleteItem(key, cascade), (value) => value.snapshot);
      if (!done.ok) return { error: done.message, files: [] };

      const { trashed } = done.value;
      const files = trashed.map((t) => t.trashedTo.split("/").pop() as string);
      const dangling = [...new Set(trashed.flatMap((t) => t.danglingBacklinks))];
      if (done.here) {
        setUndo({
          kind: "items",
          message:
            `Trashed ${trashed.map((t) => t.key).join(", ")}.` +
            (dangling.length ? ` Still linked from ${dangling.join(", ")}.` : ""),
          files,
        });
      }
      return { error: null, files };
    },
    [attempt, calls],
  );

  const updateItems = useCallback(
    async (keys: string[], patch: Record<string, unknown>) => {
      const done = await attempt(() => calls.updateItems(keys, patch as never), (value) => value.snapshot);
      if (!done.ok) return { error: done.message, updated: 0, skipped: [] };
      return { error: null, updated: done.value.updated, skipped: done.value.skipped };
    },
    [attempt, calls],
  );

  const attachPaths = useCallback(
    async (key: string, paths: string[], copy: boolean) => {
      // The banner too: a drop that attached nothing should not be silent just
      // because this call reports its own errors as well.
      const done = await attempt(() => calls.attachPaths(key, paths, copy), (value) => value.snapshot, {
        banner: true,
      });
      if (!done.ok) return { error: done.message, linkedInstead: [], skippedNoPath: 0 };
      return {
        error: null,
        linkedInstead: done.value.linkedInstead,
        skippedNoPath: done.value.skippedNoPath,
      };
    },
    [attempt, calls],
  );

  const turnOnHistory = useCallback(
    async (options: Parameters<VaultApi["turnOnHistory"]>[0]) => {
      const done = await attempt(() => calls.turnOnHistory(options), (value) => value.snapshot);
      return done.ok ? { error: null, result: done.value.result } : { error: done.message, result: null };
    },
    [attempt, calls],
  );

  const restore = useCallback(
    async (files: string[]) => {
      // Deepest-first on the way out, so parents come back before their children.
      for (const file of [...files].reverse()) {
        const done = await attempt(() => calls.restoreItem(file), (value) => value, { banner: true });
        if (!done.ok) break;
      }
      if ((shown.current?.root ?? "") === root) setUndo(null);
    },
    [attempt, calls, root],
  );

  const addScratch = useCallback<VaultState["addScratch"]>(
    async (text) => {
      const done = await attempt(() => calls.addScratch(text), (value) => value.snapshot);
      return done.ok ? { error: null, note: done.value.note } : { error: done.message, note: null };
    },
    [attempt, calls],
  );

  const addScratchLines = useCallback<VaultState["addScratchLines"]>(
    async (lines) => {
      let saved = 0;
      let note: ScratchNote | null = null;
      for (const text of [...lines].reverse()) {
        const done = await attempt(() => calls.addScratch(text), (value) => value.snapshot, {
          inBanner: (message, otherVault) =>
            splitStopped({ message, otherVault, saved, total: lines.length, root }),
        });
        if (!done.ok) return { saved, error: done.message, note };
        note = done.value.note;
        saved += 1;
      }
      return { saved, error: null, note };
    },
    [attempt, calls, root],
  );

  const updateScratch = useCallback<VaultState["updateScratch"]>(
    async (id, text) => {
      const done = await attempt(() => calls.updateScratch(id, text), (value) => value.snapshot);
      return done.ok ? { error: null, note: done.value.note } : { error: done.message, note: null };
    },
    [attempt, calls],
  );

  const removeScratch = useCallback<VaultState["removeScratch"]>(
    async (id) => {
      const done = await attempt(() => calls.removeScratch(id), (value) => value.snapshot, { banner: true });
      if (!done.ok) return done.message;
      if (done.here) {
        setUndo({ kind: "scratch", message: "Trashed a scratch note.", files: [done.value.removed.file] });
      }
      return null;
    },
    [attempt, calls],
  );

  const restoreScratch = useCallback<VaultState["restoreScratch"]>(
    async (file) => {
      const done = await attempt(() => calls.restoreScratch(file), (value) => value.snapshot, { banner: true });
      return done.ok ? { error: null, note: done.value.note } : { error: done.message, note: null };
    },
    [attempt, calls],
  );

  const promoteScratch = useCallback<VaultState["promoteScratch"]>(
    async (id, input, keep) => {
      const done = await attempt(() => calls.promoteScratch(id, input, keep), (value) => value.snapshot);
      if (!done.ok) {
        const stayed = /^Created (\S+), but the note stayed/.exec(done.message);
        return { error: done.message, item: null, createdKey: stayed ? stayed[1] : null };
      }
      return { error: null, item: done.value.item, createdKey: done.value.item.key };
    },
    [attempt, calls],
  );

  const undoLast = useCallback(async () => {
    if (!undo) return;
    if (undo.kind === "items") return restore(undo.files);
    for (const file of undo.files) {
      const { error: message } = await restoreScratch(file);
      if (message) break;
    }
    if ((shown.current?.root ?? "") === root) setUndo(null);
  }, [undo, restore, restoreScratch, root]);

  return useMemo<VaultState>(
    () => ({
      snapshot,
      calls,
      switching,
      loading,
      busy,
      error: failure?.message ?? null,
      undo,
      dismissError: () => setFailure(null),
      dismissUndo: () => setUndo(null),
      chooseVault: () => switchTo(() => window.vault.chooseVault()),
      openVault: (target: string) => switchTo(() => window.vault.openVault(target)),
      reload: () => run(() => window.vault.reload(), { silent: true }),
      followCommits: looks.follow,
      mutate,
      createItem,
      createProject,
      deleteItem,
      updateItems,
      attachPaths,
      restore,
      addScratch,
      addScratchLines,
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
      calls,
      switching,
      loading,
      busy,
      failure,
      undo,
      lastCreated,
      run,
      switchTo,
      looks,
      mutate,
      createItem,
      createProject,
      deleteItem,
      updateItems,
      attachPaths,
      restore,
      addScratch,
      addScratchLines,
      updateScratch,
      removeScratch,
      restoreScratch,
      promoteScratch,
      undoLast,
      turnOnHistory,
    ],
  );
}
