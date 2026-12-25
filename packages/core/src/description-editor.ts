/**
 * A description's blocks to and from the document a tiptap (ProseMirror)
 * editor holds.
 *
 * description.ts is the grammar and this is the only other thing a rich editor
 * needs, so a second UI can edit a description as formatted text without a
 * second reading of what a description may contain (TV-109). Exposed as
 * `todo-vault/description-editor`.
 *
 * A leaf: its one import is a type, erased at emit. tiptap is not a dependency
 * of this package, and `EditorNode` says why it does not have to be.
 *
 * Callers must check `isLosslessDescription` before opening an editor. The
 * mapping normalises, with one spelling per construct, so on a body that does
 * not already round-trip it would rewrite the file on the way out. EMBED.md
 * describes a second check, made once the editor has loaded the document.
 */
import type { Block, Inline } from "./description.js";

/**
 * One node of the editor's document, as plain JSON.
 *
 * tiptap calls this `JSONContent`. The two types accept each other, which
 * apps/desktop's tests check against the real one, so `editor.getJSON()` goes
 * straight into `blocksFromDoc` and `docFromBlocks` straight into the editor.
 *
 * A node's `attrs` says `| undefined` outright and a mark's does not, because
 * that is how tiptap has them. Under `exactOptionalPropertyTypes` either one
 * written the other way stops the types accepting each other.
 */
export type EditorNode = {
  type?: string;
  attrs?: Record<string, unknown> | undefined;
  content?: EditorNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
};

// ----------------------------------------------------------- into the editor

function inlineToNodes(nodes: Inline[]): EditorNode[] {
  return nodes.flatMap((node): EditorNode[] => {
    if (node.kind === "break") return [{ type: "hardBreak" }];
    // ProseMirror rejects an empty text node outright.
    if (!node.text) return [];
    switch (node.kind) {
      case "strong":
        return [{ type: "text", text: node.text, marks: [{ type: "bold" }] }];
      case "em":
        return [{ type: "text", text: node.text, marks: [{ type: "italic" }] }];
      case "code":
        return [{ type: "text", text: node.text, marks: [{ type: "code" }] }];
      case "link":
        return [
          { type: "text", text: node.text, marks: [{ type: "link", attrs: { href: node.href } }] },
        ];
      default:
        return [{ type: "text", text: node.text }];
    }
  });
}

/** The document an editor opens for these blocks. */
export function docFromBlocks(blocks: Block[]): EditorNode {
  const content = blocks.map((block): EditorNode => {
    switch (block.kind) {
      case "heading":
        return {
          type: "heading",
          attrs: { level: block.level },
          content: inlineToNodes(block.content),
        };
      case "list":
        return {
          type: block.ordered ? "orderedList" : "bulletList",
          content: block.items.map((item) => ({
            type: "listItem",
            content: [{ type: "paragraph", content: inlineToNodes(item) }],
          })),
        };
      case "quote":
        return {
          type: "blockquote",
          content: [{ type: "paragraph", content: inlineToNodes(block.content) }],
        };
      case "code":
        return {
          type: "codeBlock",
          attrs: { language: block.language ?? null },
          content: block.text ? [{ type: "text", text: block.text }] : [],
        };
      default:
        return { type: "paragraph", content: inlineToNodes(block.content) };
    }
  });

  // An empty document still needs somewhere to put the cursor.
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

// --------------------------------------------------------- out of the editor

/*
 * The rule for everything below: no text node is dropped, whatever holds it.
 *
 * An editor's document can be deeper than the grammar. tiptap's list item and
 * quote take any block at any depth, so pressing Tab in a list is enough to
 * make a shape the file cannot hold. What cannot be kept is the nesting. The
 * words are kept, in order, in the nearest shape the grammar has, and a node
 * type this file has never heard of is looked through rather than skipped.
 */

const TEXTBLOCKS: ReadonlySet<string | undefined> = new Set(["paragraph", "heading", "codeBlock"]);
const LISTS: ReadonlySet<string | undefined> = new Set(["bulletList", "orderedList"]);

function isInline(node: EditorNode): boolean {
  return node.type === "hardBreak" || !!node.text;
}

/** A node the document lays out as a block of its own, as far as this file knows. */
function isBlock(node: EditorNode): boolean {
  return (
    TEXTBLOCKS.has(node.type) ||
    LISTS.has(node.type) ||
    node.type === "listItem" ||
    node.type === "blockquote"
  );
}

/**
 * Whether a node's children are a run of text rather than a stack of blocks.
 * ProseMirror never mixes the two in one node, so a single inline child
 * settles it for a type this file does not know.
 */
function holdsText(node: EditorNode): boolean {
  return TEXTBLOCKS.has(node.type) || (node.content ?? []).some(isInline);
}

/**
 * What ends a line inside a text node, for the blocks that hold one line at a
 * time: headings, list items and quotes. The parser cannot read a lone
 * carriage return back in any of them.
 */
const ANY_LINE_END = /\r\n?|\n/;

/**
 * The same for a paragraph, where a lone carriage return is ordinary text. The
 * grammar reads and writes it as it is, so changing it here would rewrite a
 * file nobody edited.
 */
const PARAGRAPH_LINE_END = /\r?\n/;

/**
 * One text node as inline runs.
 *
 * The grammar has no nesting — `**bold *and italic***` is not something
 * parseDescription can read back — so a run carrying two marks has to pick one.
 * The order below is by how much meaning each mark carries: a link is a
 * destination, code is a literal, and emphasis is the least of the three. The
 * dropped mark is visible immediately, provided the caller re-renders from what
 * was written rather than from what was on screen.
 */
function textToInline(node: EditorNode, text: string, lineEnd: RegExp): Inline[] {
  // A code block's text has real newlines in it, and this is reached with one
  // when the block sits inside a list item or a quote. A run cannot span lines.
  const lines = text.split(lineEnd);
  if (lines.length > 1) {
    return lines.flatMap((line, index): Inline[] => [
      ...(index > 0 ? [{ kind: "break" } as const] : []),
      ...textToInline(node, line, lineEnd),
    ]);
  }
  if (!text) return [];

  /**
   * A marked run with its surrounding spaces pushed outside the markers.
   *
   * Double-clicking or Ctrl+Shift+Right takes the trailing space with the word,
   * which would write `**bold **text` or `[label ](url)text`. Our own parser
   * reads both back, but CommonMark does not accept the first — a closing `**`
   * may not follow whitespace — so every other tool that opens the file would
   * show the asterisks instead of bold text. The space belongs to the sentence,
   * not to the emphasis or the label.
   */
  const spaced = (make: (core: string) => Inline): Inline[] => {
    const core = text.trim();
    if (!core) return [{ kind: "text", text }];
    const start = text.indexOf(core);
    const lead = text.slice(0, start);
    const trail = text.slice(start + core.length);
    return [
      ...(lead ? [{ kind: "text", text: lead } as const] : []),
      make(core),
      ...(trail ? [{ kind: "text", text: trail } as const] : []),
    ];
  };

  const marks = (node.marks ?? []).map((m) => m.type);
  const href = node.marks?.find((m) => m.type === "link")?.attrs?.href as string | undefined;

  if (href) return spaced((core) => ({ kind: "link", text: core, href }));
  // Inline code keeps its text verbatim — a space inside a code span is part
  // of the literal, and it round-trips as written.
  if (marks.includes("code")) return [{ kind: "code", text }];
  if (marks.includes("bold")) return spaced((core) => ({ kind: "strong", text: core }));
  if (marks.includes("italic")) return spaced((core) => ({ kind: "em", text: core }));
  return [{ kind: "text", text }];
}

/**
 * Every run of text under a node, with a break between one block and the next.
 *
 * For a paragraph that is its own runs. For a quote it is one line for each
 * thing inside it, however deep, which is the only shape the grammar has for a
 * quotation of more than one line.
 */
function inlineUnder(node: EditorNode, lineEnd: RegExp = ANY_LINE_END): Inline[] {
  const flowing = holdsText(node);
  const out: Inline[] = [];
  let previous: EditorNode | undefined;

  for (const child of node.content ?? []) {
    const apart = previous && (!flowing || isBlock(previous) || isBlock(child));
    if (apart && out.length) out.push({ kind: "break" });
    if (child.type === "hardBreak") out.push({ kind: "break" });
    else if (child.text) out.push(...textToInline(child, child.text, lineEnd));
    else out.push(...inlineUnder(child, lineEnd));
    previous = child;
  }
  return out;
}

/** A code block's text: verbatim, with no marks. */
function plainUnder(node: EditorNode): string {
  if (node.type === "hardBreak") return "\n";
  return node.text ?? (node.content ?? []).map(plainUnder).join("");
}

/**
 * Flattens breaks to spaces for the two blocks that are one line by definition.
 *
 * Shift+Enter works anywhere in a ProseMirror document, including inside a
 * heading or a list item. Written out, that newline would end the block: the
 * second half of a heading would read back as a paragraph. Turning it into a
 * space keeps the words and loses only a line break that the file could not
 * have held anyway.
 *
 * Space at the start goes, because the parser takes it for part of the marker:
 * `-  a` reads back as `- a`, and a file that does not read back as it was
 * written cannot be opened in the editor again.
 */
function oneLine(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    const run: Inline = node.kind === "break" ? { kind: "text", text: " " } : node;
    if (out.length || run.kind !== "text") {
      out.push(run);
      continue;
    }
    const text = run.text.trimStart();
    if (text) out.push({ kind: "text", text });
  }
  return out;
}

/**
 * A list's items, with a nested list's items following the one that held them.
 *
 * The grammar's list has one level. Several blocks in one item become one line,
 * since its items hold one line too.
 */
function itemsUnder(list: EditorNode): Inline[][] {
  return (list.content ?? []).flatMap((item) => {
    const items: Inline[][] = [];
    let line: Inline[] = [];
    const endLine = (): void => {
      if (line.length) items.push(oneLine(line));
      line = [];
    };
    const add = (runs: Inline[]): void => {
      if (line.length && runs.length) line.push({ kind: "break" });
      line.push(...runs);
    };

    const walk = (node: EditorNode): void => {
      if (LISTS.has(node.type)) {
        endLine();
        items.push(...itemsUnder(node));
      } else if (isInline(node)) {
        add(inlineUnder({ content: [node] }));
      } else if (holdsText(node)) {
        add(inlineUnder(node));
      } else {
        (node.content ?? []).forEach(walk);
      }
    };
    walk(item);
    endLine();

    // An item with nothing in it is still an item: the one being typed.
    return items.length ? items : [[]];
  });
}

/** The blocks one node stands for. A node of no known type stands for what it holds. */
function blocksUnder(node: EditorNode): Block[] {
  switch (node.type) {
    case "heading":
      return [
        {
          kind: "heading",
          level: (node.attrs?.level as number) ?? 1,
          content: oneLine(inlineUnder(node)),
        },
      ];
    case "bulletList":
    case "orderedList":
      return [{ kind: "list", ordered: node.type === "orderedList", items: itemsUnder(node) }];
    case "blockquote":
      return [{ kind: "quote", content: inlineUnder(node) }];
    case "codeBlock": {
      const language = (node.attrs?.language as string | null) ?? undefined;
      return [{ kind: "code", ...(language ? { language } : {}), text: plainUnder(node) }];
    }
    default: {
      if (!holdsText(node)) return (node.content ?? []).flatMap(blocksUnder);
      const content = inlineUnder(node, PARAGRAPH_LINE_END);
      // An empty paragraph is the cursor resting between blocks, not a block.
      // Kept out, or every save would grow the file by a blank line.
      return content.length ? [{ kind: "paragraph", content }] : [];
    }
  }
}

/**
 * The blocks an editor's document stands for, ready for serializeDescription.
 *
 * A document the grammar can hold comes back as it was, but for space at the
 * edge of a mark (see textToInline) or at the start of a line that has a marker
 * (see oneLine). One that it cannot hold is flattened, never cut: see the rule
 * above.
 */
export function blocksFromDoc(doc: EditorNode): Block[] {
  return blocksUnder(doc);
}
