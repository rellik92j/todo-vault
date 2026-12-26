import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";

import { documentFor, EXTENSIONS, markdownIn, opensUnchanged } from "./description-document";

/**
 * A description, edited as formatting rather than as syntax.
 *
 * Ctrl+B bolds, the toolbar makes lists, and nothing shows its markers — but the
 * file on disk is still the same plain markdown the CLI, the MCP server and the
 * Jira push read. The editor is a way of typing into the document, not a second
 * copy of it.
 *
 * There is deliberately no markdown library here, and no mapping either. The
 * grammar lives in the core's description.ts, shared with the ADF converter, and
 * description-editor.ts beside it maps TipTap's document to and from that AST. A
 * second implementation of either in the renderer is exactly the drift the core
 * modules exist to prevent.
 *
 * A caller whose text already exists in a file must check
 * `isLosslessDescription` before mounting this, and pass `onAltered`. The
 * mapping normalises — one spelling per construct — so on content that does not
 * already round-trip it would rewrite the file on the way out.
 */

const LINK_SCHEMES = ["http:", "https:", "mailto:"];

export function RichEditor({
  value,
  onChange,
  onCommit,
  onCancel,
  onSubmit,
  onAltered,
  takeFocus = false,
  hint = "Ctrl+Enter saves · Esc cancels",
}: {
  value: string;
  /** Every edit, for a caller holding the text itself. */
  onChange?: (next: string) => void;
  /**
   * Leaving the field, or Ctrl+Enter. Omitted by a form, which saves as a
   * whole; an inline field writes here and not in `onChange`, since a write per
   * keystroke would be a git commit per keystroke.
   */
  onCommit?: (next: string) => void;
  /** Escape. Omitted where Escape belongs to something outer, like a dialog. */
  onCancel?: () => void;
  /**
   * Ctrl+Enter, for a form that submits on it. The editor claims that chord for
   * itself and stops it here, so a form around it never hears it; this is how it
   * is passed on. Called after `onCommit`, if there is one.
   */
  onSubmit?: () => void;
  /**
   * The editor has loaded `value` and would already write something else, so
   * the caller should show the markdown instead. Called before the first paint,
   * so this editor is never seen and nothing can have been typed into it.
   * Omitted where there is no text of anyone's to protect.
   */
  onAltered?: () => void;
  /**
   * Open with the caret at the end of the text: for an editor someone just
   * asked for, or one that replaces another being typed in. Focused in the
   * commit that shows it, so no key can land on the page in between, where a
   * bare letter is a shortcut.
   */
  takeFocus?: boolean;
  /** What the keys do here, shown only with `onCommit`. */
  hint?: string;
}): React.JSX.Element {
  const [linkForm, setLinkForm] = useState<{ href: string; error: string | null } | null>(null);
  const linkRef = useRef<HTMLInputElement | null>(null);
  // Read by the blur handler, which fires after a commit has already happened
  // via Escape or Ctrl+Enter and must not then fire a second one.
  const settled = useRef(false);

  const editor = useEditor({
    extensions: EXTENSIONS,
    // TipTap's default appends ProseMirror's base rules to <head> as a <style>
    // element, and an inline <style> is exactly what the renderer's CSP no
    // longer allows. The same rules are in index.css instead; without them a
    // run of spaces collapses while you type.
    injectCSS: false,
    content: documentFor(value),
    editorProps: {
      // Reuses the read view's block styling, so the text does not change shape
      // between reading it and editing it.
      attributes: { class: "description prose rich-surface" },
    },
    ...(onChange
      ? { onUpdate: ({ editor: e }) => onChange(markdownIn(e)) }
      : {}),
  });

  // Once per editor, against the text it was opened with: from then on `value`
  // follows the typing in a form, and a difference is somebody's edit.
  const opened = useRef(value);
  useLayoutEffect(() => {
    if (editor && !opensUnchanged(editor, opened.current)) onAltered?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  useLayoutEffect(() => {
    if (!editor || !takeFocus) return;
    editor.commands.setTextSelection(editor.state.doc.content.size);
    // Not the focus command, which waits for the next frame.
    editor.view.focus();
    // Only as it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  useEffect(() => {
    if (linkForm) linkRef.current?.focus();
  }, [linkForm]);

  if (!editor) return <div className="description prose rich-surface" />;

  const commit = (): void => {
    if (settled.current || !onCommit) return;
    settled.current = true;
    onCommit(markdownIn(editor));
  };

  const cancel = (): void => {
    if (settled.current || !onCancel) return;
    settled.current = true;
    onCancel();
  };

  const openLinkForm = (): void => {
    setLinkForm({ href: (editor.getAttributes("link").href as string) ?? "", error: null });
  };

  const applyLink = (): void => {
    if (!linkForm) return;
    const href = linkForm.href.trim();
    if (!href) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      setLinkForm(null);
      return;
    }
    // Refused here rather than written and refused later: the main process will
    // not open a scheme off its allowlist, so a link that could never be
    // followed is worth stopping while the person is still looking at it.
    let scheme: string;
    try {
      scheme = new URL(href).protocol;
    } catch {
      setLinkForm({ ...linkForm, error: "That is not a full URL — try https://…" });
      return;
    }
    if (!LINK_SCHEMES.includes(scheme)) {
      setLinkForm({ ...linkForm, error: `${scheme} links cannot be opened from here` });
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    setLinkForm(null);
  };

  return (
    <div
      className="rich-editor"
      /*
       * Capture, not bubble. ProseMirror's own keymap is a listener on the
       * editable element itself, and TipTap binds Mod-Enter to hardBreak — so a
       * bubble-phase handler here runs *after* Ctrl+Enter has already replaced
       * the selection with a line break, and "save this" silently deleted the
       * selected word. Stopping the event during capture means the editor never
       * sees the three combinations this field has claimed for itself.
       */
      onKeyDownCapture={(e) => {
        if (e.key === "Escape") {
          // Closes the link form first if it is open, so Escape means "back out
          // of the thing I am in" rather than always "abandon the edit".
          if (linkForm) {
            e.preventDefault();
            e.stopPropagation();
            setLinkForm(null);
            editor.commands.focus();
            return;
          }
          // Only swallowed when this field owns Escape. In a dialog it belongs
          // to the dialog, and closing that is what the key should do.
          if (!onCancel) return;
          e.preventDefault();
          e.stopPropagation();
          cancel();
          return;
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          e.stopPropagation();
          commit();
          onSubmit?.();
          return;
        }
        if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          e.stopPropagation();
          openLinkForm();
        }
      }}
      // Leaving the whole control commits, the same bargain every other field in
      // this panel makes. Checked at the container so that clicking a toolbar
      // button — which blurs the text — is not mistaken for leaving.
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        commit();
      }}
    >
      <div className="rich-toolbar">
        <ToolButton editor={editor} label="B" title="Bold  (Ctrl+B)" mark="bold" onClick={() => editor.chain().focus().toggleBold().run()} />
        <ToolButton editor={editor} label="I" title="Italic  (Ctrl+I)" mark="italic" onClick={() => editor.chain().focus().toggleItalic().run()} />
        <ToolButton editor={editor} label="‹›" title="Inline code" mark="code" onClick={() => editor.chain().focus().toggleCode().run()} />
        <span className="rich-sep" />
        <ToolButton editor={editor} label="H" title="Heading" mark="heading" attrs={{ level: 4 }} onClick={() => editor.chain().focus().toggleHeading({ level: 4 }).run()} />
        <ToolButton editor={editor} label="•" title="Bullet list" mark="bulletList" onClick={() => editor.chain().focus().toggleBulletList().run()} />
        <ToolButton editor={editor} label="1." title="Numbered list" mark="orderedList" onClick={() => editor.chain().focus().toggleOrderedList().run()} />
        <ToolButton editor={editor} label="❝" title="Quote" mark="blockquote" onClick={() => editor.chain().focus().toggleBlockquote().run()} />
        <ToolButton editor={editor} label="{ }" title="Code block" mark="codeBlock" onClick={() => editor.chain().focus().toggleCodeBlock().run()} />
        <span className="rich-sep" />
        <ToolButton editor={editor} label="🔗" title="Link  (Ctrl+K)" mark="link" onClick={openLinkForm} />
        <span className="spacer" />
        {/* Only where those keys mean that. In a dialog the field commits with
            the form and Escape belongs to the dialog, so the hint would be
            telling you about two shortcuts this field does not have. */}
        {onCommit && <span className="field-note">{hint}</span>}
      </div>

      {linkForm && (
        <div className="rich-link-form">
          <input
            ref={linkRef}
            value={linkForm.href}
            placeholder="https://…  (empty removes the link)"
            onChange={(e) => setLinkForm({ href: e.target.value, error: null })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                applyLink();
              }
            }}
          />
          <button type="button" className="btn" onMouseDown={(e) => e.preventDefault()} onClick={applyLink}>
            Apply
          </button>
          {linkForm.error && <span className="field-note">{linkForm.error}</span>}
        </div>
      )}

      <EditorContent editor={editor} />
    </div>
  );
}

function ToolButton({
  editor,
  label,
  title,
  mark,
  attrs,
  onClick,
}: {
  editor: Editor;
  label: string;
  title: string;
  mark: string;
  attrs?: Record<string, unknown>;
  onClick: () => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={`rich-btn ${editor.isActive(mark, attrs) ? "rich-btn-on" : ""}`}
      title={title}
      // Without this the text loses its selection before the command runs, so
      // "bold this word" would bold nothing.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
