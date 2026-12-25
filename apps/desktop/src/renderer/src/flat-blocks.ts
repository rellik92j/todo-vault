import { commands as core, Extension, findParentNode, isList, isNodeActive } from "@tiptap/core";
import { Blockquote } from "@tiptap/extension-blockquote";
import { ListItem } from "@tiptap/extension-list";
import { Slice, type Node } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";

/**
 * Lists and quotes as flat as the file keeps them (TV-135).
 *
 * The grammar's list has one level and one line per item, and its quote is a
 * run of lines. tiptap's own list item and quote take any block at any depth,
 * so the editor could show a nested list that came back flat after a save. Here
 * the schema refuses that shape. The commands below replace the ones of
 * tiptap's that relied on it: they build a deeper document on the way to a flat
 * one, and on this schema would do nothing, or half of what was asked.
 */

/**
 * One line per item.
 *
 * Tab and Shift+Tab are left unbound, so both move the focus, as they do
 * everywhere else in the editor. Tab has nothing to nest into, and swallowing
 * it would trap the keyboard. Shift+Tab goes with it: still bound, it would
 * turn an item into a paragraph for somebody on their way back to the toolbar.
 * Enter on an empty item, Backspace at the start of one, and the toolbar's
 * list buttons all still leave a list.
 */
const FlatListItem = ListItem.extend({
  content: "paragraph",
  addKeyboardShortcuts() {
    return { Enter: () => this.editor.commands.splitListItem(this.name) };
  },
});

/** Lines only, and more than one, because Enter has to be able to start the next. */
const FlatBlockquote = Blockquote.extend({
  content: "paragraph+",
  addCommands() {
    return {
      ...this.parent?.(),
      // Whatever is selected becomes plain lines first, as tiptap's list
      // buttons already do. A list item cannot hold a quote and a quote cannot
      // hold a heading, so wrapping them as they are would do nothing.
      toggleBlockquote:
        () =>
        ({ state, commands, chain }) =>
          isNodeActive(state, this.name)
            ? commands.lift(this.name)
            : chain().clearNodes().wrapIn(this.name).run(),
    };
  },
});

/**
 * Makes each selected block an item of its own, in one list with any list of
 * the same kind on either side.
 *
 * tiptap wraps them all in one item and splits that afterwards. Works from the
 * end back, so that the positions still to come are not moved.
 */
function wrapEachInList(tr: Transaction, listName: string): boolean {
  const range = tr.selection.$from.blockRange(tr.selection.$to);
  const list = tr.doc.type.schema.nodes[listName];
  const item = tr.doc.type.schema.nodes.listItem;
  if (!range || !list || !item) return false;

  const starts: number[] = [];
  let end = range.start;
  for (let i = range.startIndex; i < range.endIndex; i++) {
    starts.push(end);
    end += range.parent.child(i).nodeSize;
  }

  for (const start of [...starts].reverse()) {
    const block = tr.doc.resolve(start + 1).blockRange();
    if (!block) return false;
    tr.wrap(block, [{ type: list }, { type: item }]);
  }

  // Each wrapped block has gained the four tokens of its own list and item.
  const seams = [...starts, end].map((pos, i) => pos + 4 * i);
  for (const seam of seams.reverse()) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(seam);
    if (nodeBefore?.type === list && nodeAfter?.type === list && canJoin(tr.doc, seam)) tr.join(seam);
  }
  return true;
}

/**
 * Backspace at the start of the block after a list: its text joins the last
 * item. Null anywhere else.
 *
 * tiptap's own version puts the block inside that item before joining the two,
 * so here it left a new item, and the caret at the end of the one before it.
 */
function joinIntoListBefore(state: EditorState): Transaction | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parentOffset !== 0) return null;
  const before = state.doc.resolve($from.before()).nodeBefore;
  if (before?.lastChild?.type.name !== "listItem") return null;

  // Back over the ends of the list, its last item and that item's paragraph.
  const target = $from.before() - 3;
  const tr = state.tr.replace(target, $from.after(), new Slice($from.parent.content, 0, 0));
  return tr.setSelection(TextSelection.create(tr.doc, target)).scrollIntoView();
}

/** What an item cannot hold, and what a quote cannot. */
const TOO_DEEP = "li, blockquote"
  .split(", ")
  .flatMap((holder) => ["pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"].map((tag) => `${holder} ${tag}`))
  .concat("blockquote ul", "blockquote ol")
  .join(", ");
const NESTED_LIST = "li ul, li ol, ul > ul, ul > ol, ol > ul, ol > ol";

/**
 * Takes `inner` out of `holder`, putting `content` after it, and what followed
 * `inner` after that in a copy of the holder. A half left with no words goes, and
 * so does half an item at the cut.
 */
function splitAround(holder: Element, inner: Element, content: Iterable<globalThis.Node>): void {
  const range = holder.ownerDocument.createRange();
  range.setStartAfter(inner);
  range.setEndAfter(holder);
  const rest = range.extractContents();
  inner.remove();
  if (holder.matches("ul, ol")) {
    for (const half of [holder.lastElementChild, rest.firstElementChild?.firstElementChild]) {
      if (half && !half.textContent?.trim()) half.remove();
    }
  }
  if (rest.textContent?.trim()) holder.after(rest);
  holder.after(...content);
  if (!holder.textContent?.trim()) holder.remove();
}

/**
 * Pasted HTML with its lists and quotes made flat.
 *
 * ProseMirror loses no words on this schema, but it closes a list at the first
 * thing the list cannot hold and starts a new one for what follows: a nested
 * list came in as four lists, and the steps after a code block in a numbered
 * list came in as bullets. Here a nested list's items join the list around
 * them, and a code block, heading or quote stands between two halves of the
 * same list or quote.
 */
export function flattenPastedHtml(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const lists = body.querySelectorAll(NESTED_LIST);
  // Outermost first, in both passes, so that each is one step from flat.
  for (const list of lists) {
    const item = list.parentElement?.closest("li");
    if (item) splitAround(item, list, [...list.childNodes]);
    else list.replaceWith(...list.childNodes);
  }
  const blocks = body.querySelectorAll(TOO_DEEP);
  for (const block of blocks) {
    const holder = block.parentElement?.closest("ul, ol, blockquote");
    if (holder) splitAround(holder, block, [block]);
  }
  // Untouched, it goes through as it came.
  if (!lists.length && !blocks.length) return html;
  // Another ProseMirror editor's note of how deep the copy began and ended,
  // which is no longer true.
  body.querySelectorAll("[data-pm-slice]").forEach((el) => el.removeAttribute("data-pm-slice"));
  return body.innerHTML;
}

const FlatLists = Extension.create({
  name: "flatLists",

  transformPastedHTML: flattenPastedHtml,

  addCommands() {
    return {
      // Both list buttons and both shortcuts come through here.
      toggleList:
        (listType, itemType, keepMarks, attributes) =>
        (props) => {
          const { state, chain, editor } = props;
          const { selection, doc } = state;
          const isListNode = (node: Node): boolean => isList(node.type.name, editor.extensionManager.extensions);
          const around = findParentNode(isListNode)(selection);
          const range = selection.$from.blockRange(selection.$to);
          // The one list the selection is in. Select all is at the top of the
          // document, so there it is the list that is the whole document.
          const only = selection.$from.depth === 0 && doc.childCount === 1 ? doc.child(0) : null;
          const list = around && range && range.depth >= around.depth ? around.node : only && isListNode(only) ? only : null;
          const wanted = typeof listType === "string" ? listType : listType.name;

          // tiptap takes several items out of a list by way of one item that
          // holds them all, so plain lines do that here too.
          if (list?.type.name === wanted) return chain().clearNodes().run();
          // The other kind of list is only a change of name.
          if (list) return core.toggleList(listType, itemType, keepMarks, attributes)(props);
          return chain()
            .clearNodes()
            .command(({ tr, dispatch }) => !dispatch || wrapEachInList(tr, wanted))
            .run();
        },
    };
  },

  addKeyboardShortcuts() {
    const backspace = (): boolean => {
      // First, as in tiptap's own handlers: straight after "## " became a
      // heading, Backspace means to have the characters back.
      if (this.editor.commands.undoInputRule()) return true;
      const tr = joinIntoListBefore(this.editor.state);
      if (tr) this.editor.view.dispatch(tr);
      return !!tr;
    };
    return { Backspace: backspace, "Mod-Backspace": backspace };
  },
});

/**
 * In place of StarterKit's list item and quote, which must be turned off there.
 * After StarterKit in the list, so that these commands and keys win.
 */
export const FLAT_BLOCKS = [FlatListItem, FlatBlockquote, FlatLists];
