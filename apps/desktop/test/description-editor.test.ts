/**
 * Core's editor mapping against the real tiptap (TV-109).
 *
 * Here rather than in core's tests because tiptap is a dependency only of this
 * workspace. Core declares the document's shape for itself, as `EditorNode`,
 * and this is what says that shape is tiptap's.
 *
 * The extensions are RichEditor's own, and the last tests run them through a
 * real editor, which needs no window until it is given an element.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import { isLosslessDescription, parseDescription, serializeDescription } from "todo-vault/description";
import { blocksFromDoc, docFromBlocks, type EditorNode } from "todo-vault/description-editor";

import {
  documentFor,
  EXTENSIONS,
  markdownIn,
  opensUnchanged,
} from "../src/renderer/src/description-document.js";

const schema = getSchema(EXTENSIONS);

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

/** An editor as RichEditor opens it on this text, but for the window. */
function opened(t: { after: (fn: () => void) => void }, source: string): Editor {
  const editor = new Editor({ element: null, extensions: EXTENSIONS, content: documentFor(source) });
  t.after(() => editor.destroy());
  return editor;
}

for (const [name, source] of Object.entries(SOURCES)) {
  test(`${name} opens unchanged, so the rich editor is offered`, (t) => {
    const editor = opened(t, source);
    assert.equal(opensUnchanged(editor, source), true);
    assert.equal(markdownIn(editor), source);
  });
}

// Each is lossless to the grammar, so nothing but the loaded editor can say no.
const ALTERED: Record<string, string> = {
  "a space at the edge of bold": "** bold** text",
  "a space at the edge of italic": "*a *b",
  "spaces at the edges of a link": "[ l ](https://x.y)",
  "two bold runs side by side": "**a****b**",
  "a space inside bold at the start of a bullet": "- ** a**",
  "a lone carriage return in a bullet": "- a\rb",
  "a line separator at the start of a bullet": "- \u2028a",
};

for (const [name, source] of Object.entries(ALTERED)) {
  test(`${name} passes the grammar's check and is caught once loaded`, (t) => {
    assert.equal(isLosslessDescription(source), true);
    const editor = opened(t, source);
    assert.equal(opensUnchanged(editor, source), false, markdownIn(editor));
  });
}

test("nesting a list item, as Tab does, keeps every item's words", (t) => {
  const editor = opened(t, "- first\n- second\n- third");
  let inSecond = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.text === "second") inSecond = pos + 1;
  });
  editor.commands.setTextSelection(inSecond);
  assert.equal(editor.commands.sinkListItem("listItem"), true);
  // The control: the item really is nested, not left where it was.
  assert.equal(editor.getJSON().content?.[0]?.content?.length, 2);
  assert.equal(markdownIn(editor), "- first\n- second\n- third");
});
