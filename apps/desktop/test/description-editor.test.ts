/**
 * Core's editor mapping against the real tiptap (TV-109).
 *
 * Here rather than in core's tests because tiptap is a dependency only of this
 * workspace. Core declares the document's shape for itself, as `EditorNode`,
 * and this is what says that shape is tiptap's.
 *
 * The extension list repeats RichEditor.tsx's, which is not exported.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { getSchema, type JSONContent } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { parseDescription, serializeDescription } from "todo-vault/description";
import { blocksFromDoc, docFromBlocks, type EditorNode } from "todo-vault/description-editor";

const schema = getSchema([
  StarterKit.configure({
    strike: false,
    underline: false,
    horizontalRule: false,
    trailingNode: false,
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    link: { openOnClick: false, autolink: false },
  }),
]);

/** What the editor would hand back for a document it was given: checked, and with tiptap's own attributes. */
function throughEditor(doc: EditorNode): JSONContent {
  const node = schema.nodeFromJSON(doc);
  node.check();
  return node.toJSON() as JSONContent;
}

// Checked by typecheck, not at run time: each type is accepted as the other.
export const intoTiptap = (node: EditorNode): JSONContent => node;
export const outOfTiptap = (node: JSONContent): EditorNode => node;

const SOURCES: Record<string, string> = {
  "an empty description": "",
  "a paragraph with every inline kind":
    "plain **bold** *italic* `code` [link](https://example.com)\nand a second line",
  "headings of every level": "# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f",
  "both kinds of list": "- one\n- **two**\n\n1. first\n2. second",
  "a quote": "> said *this*\n> \n> and that",
  "code blocks": "```ts\nif (a) {\n  b();\n}\n```\n\n```\nplain\n```\n\n```\n\n```",
  "empty blocks": "# \n\n- \n- b\n\n> ",
};

for (const [name, source] of Object.entries(SOURCES)) {
  test(`${name} is a document tiptap accepts, and comes back as it was written`, () => {
    const doc = throughEditor(docFromBlocks(parseDescription(source)));
    assert.equal(serializeDescription(blocksFromDoc(doc)), source);
  });
}

test("a document tiptap allows and the grammar cannot hold keeps its words", () => {
  const p = (text: string): EditorNode => ({ type: "paragraph", content: [{ type: "text", text }] });
  const doc = throughEditor({
    type: "doc",
    content: [
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              p("first"),
              { type: "bulletList", content: [{ type: "listItem", content: [p("second")] }] },
              { type: "blockquote", content: [p("quoted"), p("twice")] },
            ],
          },
        ],
      },
      { type: "blockquote", content: [{ type: "orderedList", content: [{ type: "listItem", content: [p("third")] }] }] },
    ],
  });
  assert.equal(serializeDescription(blocksFromDoc(doc)), "- first\n- second\n- quoted twice\n\n> third");
});
