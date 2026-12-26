import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CADENCES,
  ITEM_TYPES,
  PRIORITIES,
  type Cadence,
  type ItemType,
  type Priority,
  type Status,
} from "todo-vault/constants";
import { isTickedFor, todayIso } from "todo-vault/recurrence";
import { classifyLinkTarget } from "todo-vault/link-target";
import type { HistoryPage, Item } from "todo-vault";
import type { Result, VaultSnapshot } from "@shared/api";
import { labelChanged, type LinkRow } from "todo-vault/link-rows";

import { parseUriList } from "./drops";
import { HistoryList } from "./History";
import { emptyHistoryNote } from "./history-format";
import { readForItem, type ItemRead } from "./late-commit";
import { Markdown } from "./Markdown";
import { openThrough } from "./open-through";
import { RichEditor } from "./RichEditor";
import {
  EditableDate,
  EditableList,
  EditableMarkdown,
  EditableSelect,
  EditableText,
} from "./Editable";
import {
  Cadence as CadencePill,
  CHILD_TYPES,
  STATUS_LABELS,
  StatusPill,
  isOverdue,
  legalParents,
  legalTransitions,
} from "./pieces";
import { EMPTY_DRAFTS, keepDescription, putBack, sameText, useDraft } from "./drafts";
import { useVaultCalls } from "./vault-calls";

/**
 * Everything the vault knows about one item, editable in place.
 *
 * Every field commits straight through to the vault — there is no local draft
 * state to get out of sync, and no save button, because the file on disk is the
 * document. The reveal buttons make that point: the app is a view over markdown.
 */
export function ItemDetail({
  item,
  items,
  reporters,
  assignees,
  editSummary,
  onEditSummaryConsumed,
  onClose,
  onSelect,
  onDelete,
  onNewChild,
  onPushToJira,
  mutate,
  attachPaths,
  head,
  followCommits,
  refusedClicks = 0,
  onOutstandingChange,
}: {
  item: Item;
  /** Everything this window admits exists, for the parent picker to choose from. */
  items: Item[];
  /**
   * Every name the vault has used, for the Reporter menu. A prop rather than
   * derived from `items`, because the two answer different questions: a parent
   * must be somewhere you can see, and a name need only have been used once.
   */
  reporters: string[];
  /** Same deal as `reporters`, for the Assignee menu. */
  assignees: string[];
  /** Open with the summary already in edit mode — the `e` shortcut. */
  editSummary?: boolean;
  onEditSummaryConsumed?: () => void;
  onClose: () => void;
  onSelect: (key: string) => void;
  onDelete: (item: Item) => void;
  /** Opens the create form pointed at this item as parent, already typed. */
  onNewChild: (parent: Item, type: ItemType) => void;
  /** Opens the push pane for this one item. */
  onPushToJira: (key: string) => void;
  mutate: (call: () => Promise<Result<VaultSnapshot | null>>) => Promise<string | null>;
  /** Dropped paths, which main may link rather than copy — see `onDrop`. */
  attachPaths: (
    key: string,
    paths: string[],
    copy: boolean,
  ) => Promise<{ error: string | null; linkedInstead: string[]; skippedNoPath: number }>;
  /** The newest commit the window knows of, for the history section. */
  head: string | undefined;
  /** Says that a history is on screen, until what it returns is called. See useVault. */
  followCommits: () => () => void;
  /**
   * Bumped by App each time a click beside the panel was refused because a
   * comment is unsent. Each bump shows the notice by the comment box and
   * scrolls it into view, since the box can be far below the fold.
   */
  refusedClicks?: number;
  /** What only this panel knows: whether a click away would lose typed text. */
  onOutstandingChange?: (state: { unsentComment: boolean }) => void;
}): React.JSX.Element {
  const calls = useVaultCalls();
  const [related, setRelated] = useState<{
    children: Item[];
    backlinks: Item[];
    linked: Record<string, Status | null>;
  }>({
    children: [],
    backlinks: [],
    linked: {},
  });
  /*
    `showHistory` survives switching items on purpose. App.tsx mounts
    <ItemDetail> without a `key` prop, so React reuses the instance and this
    stays set — so it reads as a preference ("I want to see history") rather
    than something to re-click on every item. That is only defensible because
    the toggle beside the heading can turn it back off; sticky state with no
    way out is just a section you cannot dismiss.

    If a `key` prop is ever added here, lift this flag up to App or it silently
    becomes per-item.
  */
  const [showHistory, setShowHistory] = useState(false);
  /** null until the first page arrives — distinct from an item with no history. */
  const [history, setHistory] = useState<HistoryPage | null>(null);
  /** Why the last read failed. The list from the read before it can still be there. */
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Kept by item outside this panel, so it is never on screen for another one,
  // and is still there after a switch of vault and back. See drafts.ts.
  const [comment, setComment] = useDraft("comment", item.id, item.key);
  // Bumped to remount the editor whenever the draft becomes something that was
  // not typed into it: emptied by a post, or put back when one is refused.
  // RichEditor takes its content once, at mount, so setComment("") alone would
  // clear the state and leave the typed text on screen. CreateDialog has the
  // same trick. The item's id is in the key beside it, for the same reason.
  const commentFormRef = useRef<HTMLFormElement | null>(null);
  const [commentEditor, setCommentEditor] = useState({ generation: 0, takeFocus: false });
  const inEditor = useRef({ id: item.id, text: comment });
  useLayoutEffect(() => {
    const before = inEditor.current;
    if (before.id === item.id && before.text === comment) return;
    inEditor.current = { id: item.id, text: comment };
    // Another item's editor is a new one already.
    if (before.id !== item.id) return;
    // Someone may be typing in the one about to go, when a refusal arrives.
    const takeFocus =
      commentFormRef.current?.querySelector(".rich-editor")?.contains(document.activeElement) ?? false;
    setCommentEditor(({ generation }) => ({ generation: generation + 1, takeFocus }));
  }, [item.id, comment]);
  // Used once: the next item's editor is a new one too, and must open without it.
  useEffect(() => {
    if (commentEditor.takeFocus) setCommentEditor(({ generation }) => ({ generation, takeFocus: false }));
  }, [commentEditor.takeFocus]);
  const unsentComment = comment.trim() !== "";
  const [showUnsentNotice, setShowUnsentNotice] = useState(false);

  useEffect(() => {
    onOutstandingChange?.({ unsentComment });
  }, [unsentComment, onOutstandingChange]);
  // A panel that is not there has nothing to protect from a click.
  useEffect(() => () => onOutstandingChange?.({ unsentComment: false }), [onOutstandingChange]);

  useEffect(() => {
    if (refusedClicks === 0) return;
    setShowUnsentNotice(true);
    commentFormRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [refusedClicks]);
  // Posted or cleared: the notice has nothing left to say.
  useEffect(() => {
    if (!unsentComment) setShowUnsentNotice(false);
  }, [unsentComment]);
  const [linkDraft, setLinkDraft] = useDraft("link", item.id, item.key);
  const showLinkForm = linkDraft.open;
  /** Descriptions that were typed and not saved, so that they are not lost with the editor. */
  const [keptDescriptions, setKeptDescriptions] = useDraft("description", item.id, item.key);
  // The item says it by now, whoever wrote it, so there is nothing left to save.
  useLayoutEffect(() => {
    if (!keptDescriptions.some((kept) => sameText(kept.text, item.description))) return;
    setKeptDescriptions((all) => all.filter((kept) => !sameText(kept.text, item.description)));
  }, [keptDescriptions, setKeptDescriptions, item.description]);
  /**
   * The index of the link row whose label is open for editing. An index is
   * enough because a relabel keeps the row where it stands; it is cleared when
   * the panel moves to another item, whose rows are different links.
   */
  const [editingLink, setEditingLink] = useState<number | null>(null);
  const [dropping, setDropping] = useState(false);
  /**
   * What a drop did, when that differs from what it looked like it would do.
   * Not an error, so it does not belong on the error banner; dismissible,
   * because it is a statement rather than a question.
   */
  const [dropNote, setDropNote] = useState<string | null>(null);
  /** By item, so that another one's description never opens in the editor, not even for a frame. */
  const [descriptionEditedFor, setDescriptionEditedFor] = useState<string | null>(null);
  const editingDescription = descriptionEditedFor === item.id;
  const setEditingDescription = (next: boolean): void => setDescriptionEditedFor(next ? item.id : null);
  const [sourceDescription, setSourceDescription] = useState(false);

  const ticked = isTickedFor(item, todayIso());

  /**
   * Which of the keys on this panel the rest of the window agrees exist.
   *
   * `related` is resolved in main, over the whole vault, so it can name an item
   * in a hidden project — deliberately, but it means a row here can be one the
   * sidebar, the backlog and the board all say is not there. Clicking it would
   * close this panel rather than move it, so the row says so first.
   */
  const inWindow = useMemo(() => new Set(items.map((i) => i.key)), [items]);

  useEffect(() => {
    let live = true;
    void calls.getRelated(item.key).then((result) => {
      if (live && result.ok) setRelated(result.value);
    });
    return () => {
      live = false;
    };
  }, [item.key, item.updated]);

  useEffect(() => (showHistory ? followCommits() : undefined), [showHistory, followCommits]);

  /**
   * The reads for the history on screen, numbered. Null while the section is
   * closed. A new one for each item, so an answer for another item is told by it.
   */
  const historyReads = useRef<{ asked: number; shown: number; last: ItemRead | null } | null>(null);

  // Another item's log, or one just opened, starts from "Reading the git log…".
  // By `id` as well as key: after a switch of vault, the same key can be
  // another item.
  useEffect(() => {
    setHistory(null);
    setHistoryError(null);
    historyReads.current = showHistory ? { asked: 0, shown: 0, last: null } : null;
    return () => {
      historyReads.current = null;
    };
  }, [calls, item.id, item.key, showHistory]);

  /*
    `item.updated` and `item.rank`, never `item`.

    This component re-renders on every keystroke — it holds the comment box and
    the inline editors — and `git log` is the most expensive call in the app.
    `updated` is the ISO stamp the core rewrites when someone changes this item,
    and typing in the comment box does not touch it.

    `rank` is there because one commit leaves `updated` alone: moving another
    item can give this one a rank, and nobody changed this one (TV-116).

    `head` is there because the commit of another process's change can land after
    the read for it (TV-126). It changes with every commit in the vault, so
    `readForItem` lets one of them through for each change to this item. Hence
    the numbers too: a commit that brings no read must not drop the answer to one
    still under way, as a cleanup here would.

    The list on screen stays while the same item is read again. Blanking it
    makes the panel shorter for a moment, which scrolls the comment box out
    from under someone typing in it, now even when they moved nothing.
    It stays when that read fails too, with the reason above it.
  */
  useEffect(() => {
    const reads = historyReads.current;
    if (!reads) return;
    const { read, next } = readForItem(reads.last, { updated: item.updated, rank: item.rank, head });
    reads.last = next;
    if (!read) return;
    const mine = ++reads.asked;
    void calls.getHistory({ key: item.key, limit: 10 }).then((result) => {
      // Left, closed, or a later read has answered first.
      if (historyReads.current !== reads || mine < reads.shown) return;
      reads.shown = mine;
      if (!result.ok) {
        setHistoryError(result.message);
        return;
      }
      setHistoryError(null);
      setHistory(result.value);
    });
  }, [calls, item.id, item.key, item.updated, item.rank, head, showHistory]);

  // Keyed on the item alone, not on `updated`: another item's description is a
  // different document, so the field closes, but a write landing while you type
  // must not take the textarea out from under you.
  useEffect(() => {
    setDescriptionEditedFor(null);
    setSourceDescription(false);
    // The note describes a drop onto *this* item, so it must not follow the
    // panel to the next one.
    setDropNote(null);
    setEditingLink(null);
  }, [item.key]);

  const patch = (fields: Record<string, unknown>): void => {
    void mutate(() => calls.updateItem(item.key, fields));
  };

  /** `base` is the description this text was written over. */
  const saveDescription = (description: string, base: string): void => {
    void mutate(() => calls.updateItem(item.key, { description })).then((err) => {
      setKeptDescriptions((kept) => {
        if (!err) return kept.filter((k) => k.text !== description);
        // An emptied description has no text to keep.
        return description ? keepDescription(kept, { text: description, base }) : kept.filter((k) => k.held);
      });
    });
  };

  const holdDescription = (text: string, base: string): void =>
    setKeptDescriptions((kept) => keepDescription(kept, { text, base, held: true }));

  /**
   * For the kept texts' buttons, which come up as the editor closes, so the
   * second click of a double-click elsewhere can land on one. A key press has
   * a `detail` of 0.
   */
  const unlessDoubled =
    (act: () => void) =>
    (event: React.MouseEvent): void => {
      if (event.detail <= 1) act();
    };

  const reveal = (kind: "item" | "attachment", value: string): void => {
    void calls.revealPath({ kind, value });
  };

  // Routed through `mutate` even though nothing here touches the snapshot,
  // so a failed open surfaces on the same error banner every other refusal
  // in this panel uses, instead of the click just doing nothing.
  const openTarget = (
    kind: "attachment" | "file" | "folder" | "external",
    value: string,
  ): void => {
    void mutate(() => calls.openTarget({ kind, value }));
  };

  // Only legal destinations, plus the current one, so a rejected write is
  // impossible rather than merely reported.
  const statusOptions = [item.status, ...legalTransitions(item.status)] as Status[];

  /**
   * What to say about a pasted OneDrive link, if anything.
   *
   * A warning and never a refusal. The hostname sniff is a heuristic — a
   * tenant can sit on a vanity domain, and `contoso.sharepoint.com` without
   * the `-my` is a document library rather than OneDrive — so a wrong silent
   * rule would block links that are perfectly good. The link is stored as
   * `url` either way; this only decides whether to say the guess disagrees.
   */
  const oneDriveWarning = useMemo(() => {
    if (linkDraft.type !== "onedrive") return null;
    const target = linkDraft.target.trim();
    if (!target) return null;

    switch (classifyLinkTarget(target)) {
      case "onedrive":
        return null;
      case "sharepoint":
        return "That is a SharePoint library rather than OneDrive. The same rule applies — it stays where it is — so this is fine to add.";
      case "path":
        return "That is a filesystem path, not a link. Paste the web link from OneDrive's Share menu, or use the file type to point at the synced copy.";
      default:
        return "That host does not look like OneDrive. Adding it is fine — it is stored as an ordinary url link either way.";
    }
  }, [linkDraft.type, linkDraft.target]);

  /**
   * Three kinds of drag land here, and before this only the first worked.
   *
   * Files from Explorer arrive as `dataTransfer.files` and are copied in —
   * except when they live in a OneDrive or SharePoint folder, where main links
   * them in place instead. That is a different outcome from the one the
   * gesture implies, so it is stated rather than assumed: `dropNote` says what
   * happened and why.
   *
   * A folder carries a path that is not a file; main routes it to a `folder`
   * link, which used to throw and fail the whole drop.
   *
   * A document dragged out of the OneDrive web UI carries no file at all —
   * just a URL — and used to do nothing whatsoever.
   */
  const onDrop = (event: React.DragEvent): void => {
    event.preventDefault();
    setDropping(false);
    setDropNote(null);

    const files = Array.from(event.dataTransfer.files);
    if (files.length) {
      const paths = window.vault.pathsForFiles(files);
      void attachPaths(item.key, paths, true).then(({ error, linkedInstead, skippedNoPath }) => {
        if (error) return;
        const notes: string[] = [];
        if (linkedInstead.length) {
          const names = linkedInstead.map((p) => p.split(/[\\/]/).pop() ?? p);
          notes.push(
            `${names.join(", ")} ${names.length === 1 ? "is" : "are"} in a synced folder, so ` +
              `${names.length === 1 ? "it was" : "they were"} linked in place rather than copied — ` +
              `one version, still owned by OneDrive.`,
          );
        }
        if (skippedNoPath > 0) {
          notes.push(
            `${skippedNoPath} dropped ${skippedNoPath === 1 ? "item" : "items"} had no file on ` +
              `disk and ${skippedNoPath === 1 ? "was" : "were"} not attached.`,
          );
        }
        if (notes.length) setDropNote(notes.join(" "));
      });
      return;
    }

    const urls = parseUriList(event.dataTransfer.getData("text/uri-list"));
    if (!urls.length) return;
    void (async () => {
      for (const url of urls) {
        // Stored as `type: url`, whatever the host: a separate link type would
        // be an enum value older builds cannot parse. See SCHEMA.md.
        const error = await mutate(() =>
          calls.addLink(item.key, { type: "url", target: url }),
        );
        if (error) return;
      }
      const fromOneDrive = urls.filter((u) => classifyLinkTarget(u) !== "url");
      if (fromOneDrive.length) {
        setDropNote(
          `Linked ${fromOneDrive.length === 1 ? "the document" : `${fromOneDrive.length} documents`} ` +
            `where ${fromOneDrive.length === 1 ? "it lives" : "they live"} — nothing was copied into the vault.`,
        );
      }
    })();
  };

  return (
    <aside
      className={`detail ${dropping ? "detail-dropping" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
    >
      <header className="detail-head">
        <span className="cell-key">{item.key}</span>
        <EditableSelect<ItemType>
          value={item.type}
          options={ITEM_TYPES}
          onCommit={(type) => patch({ type })}
        />
        <div className="spacer" />
        <button className="btn" onClick={() => reveal("item", item.key)} title="Show the markdown file">
          Reveal
        </button>
        <button className="btn btn-danger" onClick={() => onDelete(item)} title="Move to .trash">
          Delete
        </button>
        <button className="btn" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </header>

      <div className="detail-body">
        <h2 className="detail-summary">
          <EditableText
            value={item.summary}
            autoEdit={editSummary}
            onAutoEditConsumed={onEditSummaryConsumed}
            onCommit={(summary) => patch({ summary })}
          />
        </h2>

        <dl className="fields">
          <dt>Status</dt>
          <dd>
            <EditableSelect<Status>
              value={item.status}
              options={statusOptions}
              labels={STATUS_LABELS}
              onCommit={(status) => void mutate(() => calls.transitionItem(item.key, status))}
            />
            {legalTransitions(item.status).length === 0 && (
              <span className="field-note">no moves from here</span>
            )}
          </dd>

          <dt>Priority</dt>
          <dd>
            <EditableSelect<Priority>
              value={item.priority}
              options={PRIORITIES}
              onCommit={(priority) => patch({ priority })}
            />
          </dd>

          <dt>Project</dt>
          <dd>{item.project}</dd>

          <dt>Parent</dt>
          <dd>
            <ParentField
              item={item}
              items={items}
              onSelect={onSelect}
              onCommit={(parent) => patch({ parent })}
            />
          </dd>

          <dt>Category</dt>
          <dd>
            <EditableText
              value={item.category ?? ""}
              placeholder="none"
              onCommit={(category) => patch({ category: category || null })}
            />
          </dd>

          <dt>Labels</dt>
          <dd>
            <EditableList
              value={item.labels}
              placeholder="none"
              onCommit={(labels) => patch({ labels })}
            />
          </dd>

          <dt>Start</dt>
          <dd>
            <EditableDate value={item.startDate} onCommit={(startDate) => patch({ startDate })} />
          </dd>

          <dt>Due</dt>
          <dd>
            <EditableDate value={item.dueDate} onCommit={(dueDate) => patch({ dueDate })} />
            {/*
              The flag only, not the date again: the field beside it is already
              showing the date, and printing it twice made the row read as two
              different facts. Overdue is the part the field itself cannot say.
            */}
            {isOverdue(item) && <span className="field-note due-overdue">overdue</span>}
          </dd>

          <dt>Cadence</dt>
          <dd>
            <EditableSelect<Cadence>
              value={item.cadence}
              options={CADENCES}
              onCommit={(cadence) => patch({ cadence })}
            />
            <CadencePill cadence={item.cadence} ticked={ticked} />
          </dd>

          {/*
            Only for recurring items, and the panel is where undo has to live:
            ticking removes the row from the agenda, so the ✓ that did it is no
            longer on screen to press again.
          */}
          {item.cadence !== "none" && (
            <>
              <dt>Done</dt>
              <dd>
                <button
                  type="button"
                  className={`tick-wide${ticked ? " tick-done" : ""}`}
                  aria-pressed={ticked}
                  onClick={() =>
                    void mutate(() => calls.tickItem(item.key, undefined, ticked))
                  }
                >
                  {ticked ? "✓ done this period — undo" : `✓ log as done`}
                </button>
                <span className="field-note">
                  {item.completions.length === 0
                    ? "never ticked"
                    : `${item.completions.length} recorded, last ${item.completions[item.completions.length - 1]}`}
                </span>
              </dd>
            </>
          )}

          <dt>Estimate</dt>
          <dd>
            <EditableText
              value={item.estimate === undefined ? "" : String(item.estimate)}
              placeholder="none"
              onCommit={(raw) => {
                if (!raw) return patch({ estimate: null });
                const parsed = Number(raw);
                if (Number.isFinite(parsed) && parsed >= 0) patch({ estimate: parsed });
              }}
            />
          </dd>

          <dt>Assignee</dt>
          <dd>
            <EditableText
              value={item.assignee ?? ""}
              placeholder="none"
              suggestions={assignees}
              onCommit={(assignee) => patch({ assignee: assignee || null })}
            />
          </dd>

          {/*
            Who asked for this. Named for the field on disk rather than "requested
            by", because it sits beside Assignee — Jira's word too — and this
            panel is a view over the file, where the key is `reporter` and the CLI
            flag is `--reporter`.

            The menu is what the vault has already been told, not a roster: a name
            it has never seen is typed straight in, and is on the menu from then
            on. See knownReporters for how spellings of one person are folded.
          */}
          <dt>Reporter</dt>
          <dd>
            <EditableText
              value={item.reporter ?? ""}
              placeholder="none"
              suggestions={reporters}
              onCommit={(reporter) => patch({ reporter: reporter || null })}
            />
          </dd>

          <dt>Jira</dt>
          <dd>
            {item.sync.jiraKey ? (
              <>
                {item.sync.jiraKey} <span className="pill">{item.sync.state}</span>
              </>
            ) : (
              <>
                <span className="field-note">not pushed</span>{" "}
                <button type="button" className="btn" onClick={() => onPushToJira(item.key)}>
                  Push to Jira…
                </button>
              </>
            )}
          </dd>

          <dt>Updated</dt>
          <dd className="mono-path">{item.updated.replace("T", " ").slice(0, 19)}</dd>
        </dl>

        <div className="detail-section">
          <h3>
            Description
            {/* The read view renders markdown, so it cannot be a button you
                click to edit — hence the affordance up here, beside the ones
                Links and Attachments already carry. */}
            {/* Gone while the textarea is open: a mousedown on it would blur
                the field, commit, and then the click would re-open it — the
                same trap EditableDate's clear button documents. Blur and
                Ctrl+Enter both commit, so it has nothing left to do there. */}
            {item.description && !editingDescription && (
              <button className="add-btn" onClick={() => setEditingDescription(true)}>
                edit
              </button>
            )}
            {/* The rich editor is the default, but the file is still the
                document: this is how you see and fix exactly what is in it. */}
            {item.description && (
              <button
                className="add-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setSourceDescription((v) => !v)}
                title="Edit the raw markdown"
              >
                {sourceDescription ? "rich" : "source"}
              </button>
            )}
          </h3>
          <EditableMarkdown
            value={item.description}
            placeholder="Click to add a description…"
            editing={editingDescription}
            setEditing={setEditingDescription}
            source={sourceDescription}
            onCommit={saveDescription}
            onHold={holdDescription}
            onOpenLink={(href) => openTarget("external", href)}
          />
          {!editingDescription &&
            keptDescriptions.map((kept) => {
              /** Saving it would replace text that was not there when it was written. */
              const movedOn = !sameText(kept.base, item.description);
              return (
                <div className="description-refused" role="status" key={kept.text}>
                  <div className="field-note">
                    {movedOn
                      ? "This text was not saved, and the description above has changed since."
                      : "This text was not saved."}
                  </div>
                  <pre>{kept.text}</pre>
                  <button
                    className="btn"
                    onClick={unlessDoubled(() => saveDescription(kept.text, item.description))}
                  >
                    {movedOn ? "Replace the description with this" : "Save it now"}
                  </button>{" "}
                  <button
                    className="btn"
                    onClick={unlessDoubled(() =>
                      setKeptDescriptions((all) => all.filter((k) => k.text !== kept.text)),
                    )}
                  >
                    Discard
                  </button>
                </div>
              );
            })}
        </div>

        {/*
          The second disjunct is defensive and should be dead — the core
          forbids a subtask being a parent — but a hand-edited file that broke
          the rule would otherwise have its children silently disappear from
          the panel, and hiding data is the worse failure.
        */}
        {(CHILD_TYPES[item.type].length > 0 || related.children.length > 0) && (
          <div className="detail-section">
            <h3>
              Children
              <NewChildControl types={CHILD_TYPES[item.type]} onPick={(type) => onNewChild(item, type)} />
            </h3>
            <div className="rows">
              {related.children.map((child) => (
                <button type="button" className="row" key={child.key} onClick={() => onSelect(child.key)}>
                  <span className="cell-key">{child.key}</span>
                  <span className="row-summary">{child.summary}</span>
                  <RelatedStatus status={child.status} inWindow={inWindow.has(child.key)} />
                </button>
              ))}
            </div>
            {related.children.length === 0 && (
              <div className="field-note">No children.</div>
            )}
          </div>
        )}

        <div className="detail-section">
          <h3>
            Links
            <button className="add-btn" onClick={() => setLinkDraft({ ...linkDraft, open: !showLinkForm })}>
              {showLinkForm ? "cancel" : "+ add"}
            </button>
          </h3>

          {showLinkForm && (
            <form
              className="mini-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!linkDraft.target.trim()) return;
                void mutate(() =>
                  calls.addLink(item.key, {
                    // "onedrive" is a mode of this form, not a link type. It
                    // stores `url`, because `LinkSchema.type` is a zod enum and
                    // an older build reading a value it does not know fails to
                    // parse the whole item — it would vanish from every view
                    // rather than degrade. See SCHEMA.md.
                    type: linkDraft.type === "onedrive" ? "url" : linkDraft.type,
                    target: linkDraft.target.trim(),
                    label: linkDraft.label.trim() || undefined,
                  }),
                ).then((err) => {
                  if (!err) setLinkDraft(EMPTY_DRAFTS.link);
                });
              }}
            >
              <select
                value={linkDraft.type}
                onChange={(e) => setLinkDraft({ ...linkDraft, type: e.target.value })}
              >
                {["url", "onedrive", "item", "file", "folder", "outlook", "note"].map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <input
                placeholder={
                  linkDraft.type === "item"
                    ? "ACME-42"
                    : linkDraft.type === "onedrive"
                      ? "paste the OneDrive share link"
                      : "target"
                }
                value={linkDraft.target}
                onChange={(e) => setLinkDraft({ ...linkDraft, target: e.target.value })}
              />
              <input
                placeholder="label (optional)"
                value={linkDraft.label}
                onChange={(e) => setLinkDraft({ ...linkDraft, label: e.target.value })}
              />
              <button className="btn btn-primary" type="submit">
                Add
              </button>
              {oneDriveWarning && <div className="field-note">{oneDriveWarning}</div>}
            </form>
          )}

          {item.links.map((link, index) => (
            <div className="link-row" key={`${link.type}-${link.target}-${index}`}>
              <span className="link-type">{linkTypeLabel(link)}</span>
              <span className="link-target">
                {editingLink === index ? (
                  <LinkLabelEditor
                    link={link}
                    onDone={() => setEditingLink(null)}
                    onCommit={(next) =>
                      void mutate(() => calls.relabelLink(item.key, link, next))
                    }
                  />
                ) : link.type === "item" ? (
                  <button className="link-btn" onClick={() => onSelect(link.target)}>
                    {link.label ?? link.target}
                  </button>
                ) : link.type === "url" ? (
                  // Opened through openTarget, so the scheme allowlist that
                  // refuses a `javascript:` or `file:` row is core's, not only
                  // main's window-open handler (TV-45). target="_blank" stays
                  // so that, if the handler ever did not run, the fallback is
                  // that filtered new-window request, not a navigation.
                  <a
                    className="link-btn"
                    href={link.target}
                    title={link.target}
                    target="_blank"
                    rel="noreferrer"
                    {...openThrough(() => openTarget("external", link.target))}
                  >
                    {link.label ?? link.target}
                  </a>
                ) : link.type === "file" || link.type === "folder" ? (
                  <>
                    <button
                      className="link-btn"
                      onClick={() => openTarget(link.type as "file" | "folder", link.target)}
                    >
                      {link.label ?? link.target}
                    </button>
                    {link.label && <div className="mono-path">{link.target}</div>}
                  </>
                ) : (
                  <>
                    {link.label && <div>{link.label}</div>}
                    <div className="mono-path">{link.target}</div>
                  </>
                )}
              </span>
              {/*
                Only `item` links have a status to carry — a url or a folder is
                not work in progress. The lookup can miss in two different ways
                and RelatedStatus tells them apart.
              */}
              {link.type === "item" && (
                <RelatedStatus
                  status={related.linked[link.target]}
                  inWindow={inWindow.has(link.target)}
                />
              )}
              <button
                className="clear-btn edit-btn"
                title="Edit label"
                aria-label="Edit label"
                onClick={() => setEditingLink(editingLink === index ? null : index)}
              >
                ✎
              </button>
              <button
                className="clear-btn"
                title="Remove link"
                onClick={() => {
                  // Removing a row shifts the ones below it, so an open editor
                  // would now point at a different link.
                  setEditingLink(null);
                  void mutate(() => calls.removeLink(item.key, link));
                }}
              >
                ✕
              </button>
            </div>
          ))}
          {item.links.length === 0 && !showLinkForm && (
            <div className="field-note">No links.</div>
          )}
        </div>

        <div className="detail-section">
          <h3>
            Attachments
            <button className="add-btn" onClick={() => void mutate(() => calls.attachViaDialog(item.key, true))}>
              + copy in
            </button>
            <button className="add-btn" onClick={() => void mutate(() => calls.attachViaDialog(item.key, false))}>
              + link in place
            </button>
          </h3>

          {dropNote && (
            <div className="field-note drop-note">
              {dropNote}
              <button className="add-btn" onClick={() => setDropNote(null)}>
                dismiss
              </button>
            </div>
          )}

          {item.attachments.map((attachment) => (
            <div className="link-row" key={attachment.path}>
              <span className="link-type">file</span>
              <span className="link-target">
                <button
                  className="link-btn"
                  onClick={() => openTarget("attachment", attachment.path)}
                >
                  {attachment.title ?? attachment.path.split("/").pop()}
                </button>
                <button
                  className="mono-path"
                  title="Show in folder"
                  onClick={() => reveal("attachment", attachment.path)}
                >
                  {attachment.path}
                  {attachment.bytes !== undefined && ` · ${formatBytes(attachment.bytes)}`}
                </button>
              </span>
            </div>
          ))}
          {item.attachments.length === 0 && (
            <div className="field-note">
              None. Drop files anywhere on this panel to copy them in — folders and
              OneDrive documents are linked where they are instead.
            </div>
          )}
        </div>

        {related.backlinks.length > 0 && (
          <div className="detail-section">
            <h3>Linked from</h3>
            <div className="rows">
              {related.backlinks.map((source) => (
                <button type="button" className="row" key={source.key} onClick={() => onSelect(source.key)}>
                  <span className="cell-key">{source.key}</span>
                  <span className="row-summary">{source.summary}</span>
                  <RelatedStatus status={source.status} inWindow={inWindow.has(source.key)} />
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="detail-section">
          <h3>Comments</h3>
          {item.comments.map((entry, index) => (
            <div className="comment" key={`${entry.at}-${index}`}>
              <div className="comment-meta">
                {entry.author} · {entry.at.replace("T", " ").slice(0, 16)}
              </div>
              <div className="comment-body prose">
                <Markdown source={entry.body} onOpenLink={(href) => openTarget("external", href)} />
              </div>
            </div>
          ))}

          <form
            className="comment-form"
            ref={commentFormRef}
            onSubmit={(e) => {
              e.preventDefault();
              if (!comment.trim()) return;
              // Emptied as it is sent, like the scratch boxes, and not when the
              // reply comes: what is typed meanwhile is the next comment, and a
              // panel closed and opened again meanwhile must not offer this one
              // a second time.
              setComment("");
              void mutate(() => calls.addComment(item.key, comment)).then((err) => {
                if (err) setComment((typedSince) => putBack(comment, typedSince));
              });
            }}
          >
            {/* No onAltered: this opens empty or on a draft it wrote itself, so
                there is no file to protect, and Comment posts the draft as it
                was typed, not as the editor would write it back. */}
            <RichEditor
              key={`${item.id}:${commentEditor.generation}`}
              takeFocus={commentEditor.takeFocus}
              value={comment}
              onChange={(next) => {
                inEditor.current = { id: item.id, text: next };
                setComment(next);
              }}
            />
            <button className="btn" type="submit" disabled={!comment.trim()}>
              Comment
            </button>
          </form>
          {showUnsentNotice && (
            <div className="comment-unsent" role="status">
              Unsent comment. Post it or clear it, or close with ✕.
            </div>
          )}
        </div>

        {/*
          Last, after Comments, and deliberately so. It is the only section on
          this panel you cannot edit and the only one whose height has no bound,
          so a read-only log sitting between two write surfaces would break the
          rhythm of the whole panel.
        */}
        <div className="detail-section">
          <h3>
            History
            {/*
              In the heading, the way Links and Attachments carry theirs, and
              labelled with the action rather than the state — the same shape as
              the `+ add` / `cancel` toggle above.

              It has to stay visible while the log is open. The first cut put a
              "Show history" button inside the hidden branch only, which made it
              a one-way door: opening it once turned the section on for every
              item with nothing on screen to turn it off again.
            */}
            <button className="add-btn" onClick={() => setShowHistory((v) => !v)}>
              {showHistory ? "hide" : "show"}
            </button>
          </h3>
          {/*
            Lazy, and only fetched while open. The panel already fires
            getRelated on open and `git log` is the most expensive call in the
            app, so opening a detail panel has to stay instant.
          */}
          {showHistory && historyError !== null && (
            <div className="history-error" role="status">
              {historyError}
            </div>
          )}
          {/* After a failed read, "nothing recorded" would be a guess. */}
          {!showHistory || (historyError !== null && !history?.entries.length) ? null : history === null ? (
            <div className="field-note">Reading the git log…</div>
          ) : history.entries.length === 0 ? (
            <div className="field-note">{emptyHistoryNote(history.noHistory)}</div>
          ) : (
            <>
              <HistoryList entries={history.entries} liveKeys={inWindow} showDays={false} />
              {/*
                Core follows the item by its id through key changes, and an
                entry keeps the key the item had when it was made.
              */}
              <div className="field-note">
                History from before a key change may be listed under the old key.
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}

/**
 * A related item's status, in the colour every other view says it in.
 *
 * One component for all three sections, so Children, Links and "Linked from"
 * cannot end up disagreeing about what a missing or an out-of-window target
 * looks like.
 *
 * Three states, and they are three because collapsing any two of them lies.
 * `undefined` is the map not having answered yet: `getRelated` is a round trip
 * and this panel renders before it lands, so reading "no status" as "deleted"
 * would flash `missing` on every open. `null` is the answer arriving and the
 * target being gone — `addLink` validates the target exists and `doctor` checks
 * for dangling item links anyway, because deleting the other end still happens,
 * and a link that has lost its item should say so rather than leave a
 * pill-shaped hole. Anything else is a status.
 *
 * `inWindow` is the other question, and it has a different source on purpose:
 * the status comes from main, which holds the whole vault, while this comes
 * from the `items` prop, which is what this window admits exists. Without the
 * note a real status would imply a row you can click through to, and clicking
 * one whose project is hidden closes the panel instead. Same split the parent
 * field makes with `offProject`, for the same reason — name the key you could
 * not place rather than go blank.
 */
function RelatedStatus({
  status,
  inWindow,
}: {
  status: Status | null | undefined;
  inWindow: boolean;
}): React.JSX.Element | null {
  if (status === undefined) return null;
  if (status === null) return <span className="field-note">missing</span>;
  return (
    <>
      <StatusPill status={status} />
      {!inWindow && <span className="field-note">not shown here</span>}
    </>
  );
}

/**
 * The parent: a link you can follow, and a picker you can change it with.
 *
 * Every other field in this panel opens for editing when you click its value,
 * and this one did not — an item with no parent read "none" as dead text, so
 * the only way to attach one was the create form or the CLI. It now clicks
 * through to a picker like the rest of them.
 *
 * A set parent stays a link rather than becoming the picker's trigger, because
 * an item key is a cross-reference everywhere else in this panel and following
 * it is the only way up the hierarchy. So the picker gets its own control
 * beside it, and the click that already meant "go there" still means that.
 *
 * What it offers is legalParents(), the list the create form uses, so a parent
 * the vault would refuse is never on the menu.
 */
function ParentField({
  item,
  items,
  onSelect,
  onCommit,
}: {
  item: Item;
  items: Item[];
  onSelect: (key: string) => void;
  onCommit: (next: string | null) => void;
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    if (!editing) return;
    ref.current?.focus();
    try {
      // The same bargain EditableDate makes: the click that opened the field is
      // the user activation this needs, and if it has lapsed the select is
      // still a focused select — the list is one more click away, not gone.
      ref.current?.showPicker();
    } catch {
      /* the keyboard and a second click both still work */
    }
  }, [editing]);

  // Nothing to pick from, so the field says why rather than offering an empty
  // menu. The core refuses this outright: epics are the top of the hierarchy.
  if (item.type === "epic") {
    return <span className="field-note">epics sit at the top</span>;
  }

  const parent = item.parent;
  const choices = legalParents(items, item.project, item.type);
  // A parent set from outside this window can be one `choices` excludes — the
  // CLI and MCP server allow a cross-project link, and the project it points
  // into may also be hidden here. Offer it as an option anyway, or the select
  // would render blank and quietly misreport what the file says.
  const offProject = parent && !choices.some((c) => c.key === parent) ? parent : null;

  if (editing) {
    return (
      <select
        ref={ref}
        className="inline-select"
        value={parent ?? ""}
        onChange={(e) => {
          setEditing(false);
          onCommit(e.target.value || null);
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          // No draft to revert — the select commits whole choices only — so
          // Escape just leaves. It closes this before App's handler sees it,
          // which is what stops the same keypress from closing the panel.
          if (e.key === "Escape") {
            e.preventDefault();
            setEditing(false);
          }
        }}
      >
        {/* A subtask must name a parent, so detaching is not on offer. */}
        {item.type !== "subtask" && <option value="">none</option>}
        {offProject && <option value={offProject}>{offProject}</option>}
        {choices.map((candidate) => (
          <option key={candidate.key} value={candidate.key}>
            {candidate.key} — {candidate.summary}
          </option>
        ))}
      </select>
    );
  }

  return (
    <span className="parent-field">
      {parent ? (
        <>
          <button className="link-btn" onClick={() => onSelect(parent)}>
            {parent}
          </button>
          <button className="add-btn" onClick={() => setEditing(true)} title="Pick another parent">
            change
          </button>
          {/*
            No detach for a subtask: the schema requires it to name a parent, so
            this button could only ever fail. Moving it means picking another.
          */}
          {item.type !== "subtask" && (
            <button
              className="clear-btn"
              title="Detach from parent"
              onClick={() => onCommit(null)}
            >
              ✕
            </button>
          )}
        </>
      ) : (
        <button
          className="inline-edit inline-empty"
          onClick={() => setEditing(true)}
          title="Click to pick a parent"
        >
          none
        </button>
      )}
      {/*
        Said before the menu is opened rather than discovered inside it, the way
        Status says "no moves from here" instead of offering a dropdown of one.
      */}
      {!parent && choices.length === 0 && (
        <span className="field-note">
          {item.type === "subtask"
            ? `nothing in ${item.project} to hang it off`
            : `no epic in ${item.project} yet`}
        </span>
      )}
    </span>
  );
}

/**
 * The button (or menu, when there is a real choice) that opens the create
 * form already pointed at this item as parent.
 *
 * A native `<select>`, the same pattern ParentField uses just above: it
 * renders its list above the page and inherits keyboard handling, dismissal
 * and scroll behaviour for free, which a popover positioned inside this
 * panel's own scroll would have to reimplement.
 */
function NewChildControl({
  types,
  onPick,
}: {
  types: readonly ItemType[];
  onPick: (type: ItemType) => void;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    if (!open) return;
    ref.current?.focus();
    try {
      // Same bargain ParentField and EditableDate make: the click that opened
      // this is the user activation showPicker needs, and if it has lapsed the
      // select is still a focused select — the list is one more click away.
      ref.current?.showPicker();
    } catch {
      /* the keyboard and a second click both still work */
    }
  }, [open]);

  if (types.length === 0) return null;

  // One legal type is not a choice, and a menu of one is a wasted click. The
  // button names the type instead — the same instinct as ParentField rendering
  // "epics sit at the top" rather than an empty menu.
  if (types.length === 1) {
    return (
      <button className="add-btn" onClick={() => onPick(types[0])}>
        + new {types[0]}
      </button>
    );
  }

  if (!open) {
    return (
      <button className="add-btn" onClick={() => setOpen(true)}>
        + new ▾
      </button>
    );
  }

  return (
    <select
      ref={ref}
      className="inline-select"
      // Always empty: this picks an action, not a value, and it unmounts the
      // moment one is picked — so there is no state to reset. The placeholder
      // is what the closed select would otherwise have nothing to display.
      value=""
      onChange={(e) => {
        setOpen(false);
        onPick(e.target.value as ItemType);
      }}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => {
        // Closes this before App's handler sees the key, which is what stops
        // the same Escape from closing the whole panel. ParentField:908.
        if (e.key === "Escape") {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      <option value="" disabled>
        new child…
      </option>
      {types.map((t) => (
        <option key={t} value={t}>
          {t}
        </option>
      ))}
    </select>
  );
}

/**
 * What to call a link in its type chip.
 *
 * OneDrive and SharePoint links are stored as `url` — deliberately, so an
 * older build can still parse the item — which leaves the row calling a
 * OneDrive document "url". Deriving the label from the target is the whole
 * benefit a separate link type would have bought, without the enum value that
 * makes the item unreadable elsewhere.
 */
function linkTypeLabel(link: { type: string; target: string }): string {
  if (link.type !== "url") return link.type;
  const kind = classifyLinkTarget(link.target);
  return kind === "onedrive" || kind === "sharepoint" ? kind : link.type;
}

/**
 * The label of one link row, open for editing in place (TV-36).
 *
 * Commits on Enter or blur and cancels on Escape, like the Editable fields. An
 * unchanged label makes no call. A blank one removes the label, which is how
 * core's `relabelLink` reads `""`. The editor closes either way: a refusal
 * (a label another link to the same target already has) lands on the error
 * banner, and the row still shows the label it kept.
 */
function LinkLabelEditor({
  link,
  onCommit,
  onDone,
}: {
  link: LinkRow;
  onCommit: (next: string) => void;
  onDone: () => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(link.label ?? "");
  // Enter commits and closes, and closing can blur the input on its way out;
  // this keeps that second event from committing again.
  const settled = useRef(false);

  const finish = (commit: boolean): void => {
    if (settled.current) return;
    settled.current = true;
    if (commit && labelChanged(link, draft)) onCommit(draft);
    onDone();
  };

  return (
    <>
      <input
        className="inline-input"
        aria-label="Link label"
        placeholder="label (blank for none)"
        value={draft}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") {
            // The panel closes on Escape too; this one belongs to the field.
            e.stopPropagation();
            finish(false);
          }
        }}
      />
      <div className="mono-path">{link.target}</div>
    </>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
