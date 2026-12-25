/**
 * The editor's lists and quotes, held to what the file can hold (TV-135).
 *
 * The buttons' commands run here through a real editor with no window. What
 * needs a DOM is in description-editor.e2e.mts: the keys, and pasting.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Editor, getSchema } from "@tiptap/core";
import { Fragment } from "@tiptap/pm/model";

import { documentFor, EXTENSIONS, markdownIn } from "../src/renderer/src/description-document.js";

const LIST = "- first\n- second\n- third";

test("the schema refuses what the file cannot hold in a list item or a quote", () => {
  const { nodes } = getSchema(EXTENSIONS);
  const holds = (holder: string, ...held: string[]): boolean =>
    nodes[holder]!.validContent(Fragment.from(held.map((name) => nodes[name]!.createAndFill()!)));
  assert.equal(holds("listItem", "paragraph"), true);
  assert.equal(holds("blockquote", "paragraph", "paragraph"), true);
  assert.equal(holds("listItem", "paragraph", "paragraph"), false);
  for (const block of ["bulletList", "orderedList", "blockquote", "codeBlock", "heading"]) {
    assert.equal(holds("listItem", "paragraph", block), false, `${block} in a list item`);
    assert.equal(holds("blockquote", block), false, `${block} in a quote`);
  }
});

type Button = "toggleBulletList" | "toggleOrderedList" | "toggleBlockquote";

/** Presses a button with the text from `from` to `to` selected, or everything, and returns the file. */
function press(t: { after: (fn: () => void) => void }, source: string, select: [string, string] | "all", button: Button): string {
  const editor = new Editor({ element: null, extensions: EXTENSIONS, content: documentFor(source) });
  t.after(() => editor.destroy());
  if (select === "all") editor.commands.selectAll();
  else {
    let from = 0;
    let to = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.text?.includes(select[0])) from ||= pos;
      if (node.text?.includes(select[1])) to = pos + node.nodeSize;
    });
    editor.commands.setTextSelection({ from, to });
  }
  assert.equal(editor.commands[button](), true);
  editor.state.doc.check();
  return markdownIn(editor);
}

const PRESSES: [string, string, [string, string] | "all", Button, string][] = [
  ["bullets make an item of each paragraph", "x\n\na\n\nb\n\ny", ["a", "b"], "toggleBulletList", "x\n\n- a\n- b\n\ny"],
  ["bullets join the lists on either side", "- x\n\na\n\nb\n\n- y", ["a", "b"], "toggleBulletList", "- x\n- a\n- b\n- y"],
  ["bullets leave a numbered list beside them alone", "1. x\n\na\n\n- y", ["a", "a"], "toggleBulletList", "1. x\n\n- a\n- y"],
  ["bullets take the lines of a quote out of it", "> a", ["a", "a"], "toggleBulletList", "- a"],
  [
    "bullets make one flat list of everything",
    "a\n\n1. b\n2. c\n\n> d\n\n## e",
    "all",
    "toggleBulletList",
    "- a\n- b\n- c\n- d\n- e",
  ],
  ["bullets again take one item out", LIST, ["second", "second"], "toggleBulletList", "- first\n\nsecond\n\n- third"],
  ["bullets again take several items out", LIST, ["first", "second"], "toggleBulletList", "first\n\nsecond\n\n- third"],
  ["bullets again take a whole list out", LIST, "all", "toggleBulletList", "first\n\nsecond\n\nthird"],
  ["numbers turn a bullet list into a numbered one", LIST, ["first", "second"], "toggleOrderedList", "1. first\n2. second\n3. third"],
  ["numbers turn a whole bullet list", LIST, "all", "toggleOrderedList", "1. first\n2. second\n3. third"],
  ["a quote takes one item out of its list", LIST, ["second", "second"], "toggleBlockquote", "- first\n\n> second\n\n- third"],
  ["a quote takes a whole list", LIST, "all", "toggleBlockquote", "> first\n> second\n> third"],
  ["a quote takes a heading as a line", "## h", ["h", "h"], "toggleBlockquote", "> h"],
  ["a quote again gives the line back", "> a", ["a", "a"], "toggleBlockquote", "a"],
];

for (const [name, source, select, button, expected] of PRESSES) {
  test(name, (t) => {
    assert.equal(press(t, source, select, button), expected);
  });
}
