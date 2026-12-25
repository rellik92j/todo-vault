import type { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { parseDescription, serializeDescription } from "todo-vault/description";
import { blocksFromDoc, docFromBlocks, type EditorNode } from "todo-vault/description-editor";

import { FLAT_BLOCKS } from "./flat-blocks";

/**
 * What RichEditor loads and what it writes, without the component, so the tests
 * can run the same extensions through a real editor with no window.
 *
 * The mapping itself is core's, shared with SessionsAI (TV-109).
 */

/** The subset the core grammar can express, and therefore all the editor may produce. */
export const EXTENSIONS = [
  StarterKit.configure({
    // Everything the grammar has no node for. Turned off at the schema rather
    // than merely left off the toolbar: a paste, a keyboard shortcut or an
    // input rule would otherwise create something the file cannot hold, and it
    // would vanish on save with no way for anyone to see why.
    strike: false,
    underline: false,
    horizontalRule: false,
    // Replaced below by ones that hold only lines, as the file does.
    listItem: false,
    blockquote: false,
    // Appends a stray paragraph after a trailing block, which would serialize
    // as blank lines the file never had.
    trailingNode: false,
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    // The renderer never navigates a link itself — the main process owns that,
    // and its scheme allowlist is the reason why.
    link: { openOnClick: false, autolink: false },
  }),
  ...FLAT_BLOCKS,
];

/** The document to open the editor with. */
export function documentFor(source: string): EditorNode {
  return docFromBlocks(parseDescription(source));
}

/** The markdown for what the editor holds now. */
export function markdownIn(editor: Editor): string {
  return serializeDescription(blocksFromDoc(editor.getJSON()));
}

/**
 * Whether an editor that has just loaded `source` would write it back as it is.
 *
 * `isLosslessDescription` answers for the grammar only. `** bold** text` passes
 * it, but the mapping moves the space out of the mark; `**a****b**` passes it,
 * but the editor merges the two runs. Only the loaded editor can say, and only
 * before anyone types.
 */
export function opensUnchanged(editor: Editor, source: string): boolean {
  return markdownIn(editor) === source;
}
