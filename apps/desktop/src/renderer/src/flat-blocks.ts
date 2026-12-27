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

/** What ProseMirror's parser starts a line for. A row and a cell are not among them. */
const BLOCKS =
  "address, article, aside, blockquote, dd, div, dl, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, " +
  "h6, header, hgroup, hr, li, ol, output, p, pre, section, table, ul";

/**
 * Whether a block is what comes next to `from` on one side, with no words
 * between. Adds the blank text on the way there to `blanks`. The end of the
 * block that `from` is in is not a block next to it.
 */
function meetsBlock(from: ChildNode, side: "previousSibling" | "nextSibling", blanks: Text[]): boolean {
  let node = from;
  for (;;) {
    while (!node[side]) {
      const parent = node.parentElement;
      if (!parent || parent.matches(`${BLOCKS}, body, tr, td, th`)) return false;
      node = parent;
    }
    node = node[side];
    // Into a tag around the words, which may be around whole blocks.
    while (node instanceof Element && node.textContent?.trim() && !node.matches(BLOCKS)) {
      node = side === "nextSibling" ? node.firstChild! : node.lastChild!;
    }
    if (node instanceof Element && (node.matches("hr") || node.textContent?.trim())) return true;
    if (!(node instanceof Text)) continue;
    if (node.data.trim()) return false;
    blanks.push(node);
  }
}

/**
 * Takes out each line break that is next to a block (TV-177), and the space
 * around it. The block has a line of its own already, and the editor made a
 * paragraph for the break, which the file wrote as blank lines. In code, a
 * blank line is one of the lines.
 */
function dropBreaksBetweenBlocks(body: HTMLElement): boolean {
  let dropped = false;
  for (const br of body.querySelectorAll("br")) {
    if (br.closest("pre")) continue;
    const blanks: Text[] = [];
    const before = meetsBlock(br, "previousSibling", blanks);
    const after = meetsBlock(br, "nextSibling", blanks);
    if (!before && !after) continue;
    for (const node of [br, ...blanks]) node.remove();
    dropped = true;
  }
  return dropped;
}

interface Emphasis {
  bold: boolean;
  italic: boolean;
}

/**
 * What the text in `el` looks like, given what the text around it does: by its
 * tag, then by its `style`, which can turn either off again.
 *
 * The page's policy blocks inline styles, and that covers the document a paste
 * is read into, so `el.style` is empty there and tiptap's own style rules never
 * match. It does not cover a style set from script, so the browser still reads
 * the attribute's text here, a `font` that sets several at once included. What
 * counts as bold is tiptap's rule, which starts at 500.
 */
function emphasisOf(el: Element, around: Emphasis): Emphasis {
  let bold = around.bold || el.matches("b, strong");
  let italic = around.italic || el.matches("i, em");
  const css = el.getAttribute("style");
  if (!css) return { bold, italic };

  const { style } = document.createElement("span");
  style.cssText = css;
  const { fontWeight: weight, fontStyle } = style;
  if (/^(normal|lighter|initial|[1-4]?\d?\d)$/.test(weight)) bold = false;
  // A heading is heavy by being one, and a page that says so is not stressing it.
  else if (/^(bold(er)?|[5-9]\d\d|1000)$/.test(weight) && !el.matches("h1, h2, h3, h4, h5, h6")) bold = true;
  if (/^(normal|initial)$/.test(fontStyle)) italic = false;
  else if (/^(italic|oblique)/.test(fontStyle)) italic = true;
  return { bold, italic };
}

/**
 * Puts the bold and italic of `el` around each piece of its text, as tags
 * (TV-173), and takes out the tags that were there.
 *
 * Around the text and not the element, because only there is it settled: Google
 * Docs wraps a whole copy in a `<b>` whose style says it is not bold, and a
 * span can turn off what is around it. The rows' pass below also drops the
 * elements that carried the styles.
 */
function styleAsTags(el: Element, around: Emphasis): void {
  const { bold, italic } = emphasisOf(el, around);
  for (const node of [...el.childNodes]) {
    if (node instanceof Element) styleAsTags(node, { bold, italic });
    if (!(node instanceof Text)) continue;
    // The space between blocks is not text, and in a tag it would become some.
    if (!node.data.trim() && el.querySelector(`${BLOCKS}, tr, td, th`)) continue;
    let piece: ChildNode = node;
    for (const tag of [italic ? "i" : "", bold ? "b" : ""].filter(Boolean)) {
      const wrap = el.ownerDocument.createElement(tag);
      piece.replaceWith(wrap);
      wrap.append(piece);
      piece = wrap;
    }
  }
  if (el.matches("b, strong, i, em")) el.replaceWith(...el.childNodes);
}

/** What `el` holds, moved into a new `tag`. */
function contentIn(tag: string, el: Element): Element {
  const copy = el.ownerDocument.createElement(tag);
  copy.append(...el.childNodes);
  return copy;
}

/**
 * Whether a cell is one line, taking off any paragraph around the whole of it,
 * which is how Word writes every cell.
 */
function isOneLine(cell: Element): boolean {
  const words = cell.textContent?.trim();
  const blocks = [...cell.querySelectorAll(BLOCKS)];
  if (!blocks.every((block) => block.matches("p, div") && ["", words].includes(block.textContent?.trim()))) return false;
  for (const block of blocks) block.replaceWith(block.textContent?.trim() ? contentIn("span", block) : " ");
  return true;
}

/**
 * Makes a table row a line, with a space between its cells (TV-145).
 *
 * The editor has no table, and joined every cell and row into one word. A cell
 * of several lines, or one that holds a list or another table, keeps its own
 * lines: a page or a mail laid out with a table is all in such cells. An empty
 * cell leaves nothing. It all stays in one cell of the row, because a paragraph
 * directly in a row would be moved out of the table when the HTML is read again.
 */
function rowAsLine(row: HTMLTableRowElement): void {
  const lines: Element[] = [];
  let line: Element | null = null;
  for (const cell of [...row.cells]) {
    if (!cell.textContent?.trim()) continue;
    if (!isOneLine(cell)) {
      lines.push(contentIn("div", cell));
      line = null;
    } else if (line) {
      line.append(" ", contentIn("span", cell));
    } else {
      line = row.ownerDocument.createElement("p");
      line.append(contentIn("span", cell));
      lines.push(line);
    }
  }
  row.replaceChildren();
  if (lines.length) row.insertCell().append(...lines);
}

/**
 * Pasted HTML with its lists and quotes made flat, its tables made lines, its
 * bold and italic made tags, and no line breaks between its blocks.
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
  const dropped = dropBreaksBetweenBlocks(body);
  // Before the rows' pass, because that drops the elements that have the styles.
  const styled = body.ownerDocument.querySelector("[style*='font' i]");
  if (styled) styleAsTags(body, { bold: false, italic: false });
  const rows = body.querySelectorAll("tr");
  rows.forEach(rowAsLine);
  const lists = body.querySelectorAll(NESTED_LIST);
  // Outermost first, in both of these passes, so that each is one step from flat.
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
  if (dropped || rows.length || lists.length || blocks.length) {
    // Another ProseMirror editor's note of how deep the copy began and ended,
    // which is no longer true.
    body.querySelectorAll("[data-pm-slice]").forEach((el) => el.removeAttribute("data-pm-slice"));
  } else if (!styled) {
    // Untouched, it goes through as it came.
    return html;
  }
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
