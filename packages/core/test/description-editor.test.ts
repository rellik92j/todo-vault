import assert from "node:assert/strict";
import test from "node:test";

import { blocksFromDoc, docFromBlocks, type EditorNode } from "../src/description-editor.js";
import {
  isLosslessDescription,
  parseDescription,
  serializeDescription,
  type Block,
  type Inline,
} from "../src/description.js";

// ------------------------------------------------------------------ helpers

const t = (text: string, ...marks: NonNullable<EditorNode["marks"]>): EditorNode => ({
  type: "text",
  text,
  ...(marks.length ? { marks } : {}),
});
const bold = { type: "bold" };
const italic = { type: "italic" };
const code = { type: "code" };
const link = (href: string) => ({ type: "link", attrs: { href } });
const br: EditorNode = { type: "hardBreak" };

const node = (type: string, ...content: EditorNode[]): EditorNode => ({ type, content });
const p = (...content: EditorNode[]): EditorNode => node("paragraph", ...content);
const li = (...content: EditorNode[]): EditorNode => node("listItem", ...content);
const ul = (...items: EditorNode[]): EditorNode => node("bulletList", ...items);
const ol = (...items: EditorNode[]): EditorNode => node("orderedList", ...items);
const quote = (...content: EditorNode[]): EditorNode => node("blockquote", ...content);
const doc = (...content: EditorNode[]): EditorNode => node("doc", ...content);

const written = (d: EditorNode): string => serializeDescription(blocksFromDoc(d));

/** Through the editor's document and back. */
const through = (blocks: Block[]): Block[] => blocksFromDoc(docFromBlocks(blocks));

const EVERY_INLINE: Inline[] = [
  { kind: "text", text: "plain " },
  { kind: "strong", text: "bold" },
  { kind: "text", text: " " },
  { kind: "em", text: "italic" },
  { kind: "text", text: " " },
  { kind: "code", text: " code " },
  { kind: "text", text: " " },
  { kind: "link", text: "link", href: "https://example.com/a?b=c#d" },
];

// -------------------------------------------------------------- there and back

const KINDS: Record<string, Block[]> = {
  "a paragraph with every inline kind and a break": [
    { kind: "paragraph", content: [...EVERY_INLINE, { kind: "break" }, { kind: "text", text: "next line" }] },
  ],
  "headings of every level": [1, 2, 3, 4, 5, 6].map((level) => ({ kind: "heading", level, content: EVERY_INLINE })),
  "a bullet list": [{ kind: "list", ordered: false, items: [EVERY_INLINE, [{ kind: "text", text: "two" }]] }],
  "an ordered list": [{ kind: "list", ordered: true, items: [EVERY_INLINE, [{ kind: "text", text: "two" }]] }],
  "a quote of several lines, one of them blank": [
    {
      kind: "quote",
      content: [...EVERY_INLINE, { kind: "break" }, { kind: "break" }, { kind: "text", text: "after a blank" }],
    },
  ],
  "a code block with a language": [{ kind: "code", language: "ts", text: "if (a) {\n  b();\n\n}" }],
  "a code block with none": [{ kind: "code", text: "plain" }],
  "an empty heading, list item, quote and code block": [
    { kind: "heading", level: 2, content: [] },
    { kind: "list", ordered: false, items: [[], [{ kind: "text", text: "second" }], []] },
    { kind: "quote", content: [] },
    { kind: "code", text: "" },
  ],
};

for (const [name, blocks] of Object.entries(KINDS)) {
  test(`${name} comes back from the editor's document unchanged`, () => {
    assert.deepEqual(through(blocks), blocks);
  });
}

test("a whole description goes through the editor's document byte for byte", () => {
  const source = [
    "# Ship the *thing*",
    "First line\nsecond line with `code` and **bold**.",
    "- one\n- two with [a link](https://example.com)",
    "1. first\n2. second",
    "> quoted\n> twice",
    "```sh\nnpm test\n\nnpm run build\n```",
    "Last.",
  ].join("\n\n");
  assert.equal(isLosslessDescription(source), true);
  assert.equal(written(docFromBlocks(parseDescription(source))), source);
});

test("a lone carriage return in a paragraph stays as it is, inside every inline kind too", () => {
  // Not a line end to the grammar, and a vault can hold one, so turning it
  // into a break would rewrite a file nobody edited.
  const source = "one\rtwo **a\rb** *c\rd* `e\rf` [g\rh](https://example.com)\nnext\rline";
  assert.equal(isLosslessDescription(source), true);
  const blocks = parseDescription(source);
  assert.deepEqual(through(blocks), blocks);
  assert.equal(written(docFromBlocks(blocks)), source);
  assert.equal(written(doc(p(t("a\r\nb\nc")))), "a\nb\nc", "a line end with a newline in it is still a break");
});

test("a lone carriage return ends a line where the parser could not read it back", () => {
  assert.equal(written(doc({ type: "heading", attrs: { level: 1 }, content: [t("a\rb")] })), "# a b");
  assert.equal(written(doc(ul(li(p(t("a\rb", bold)))))), "- **a** **b**");
  assert.equal(written(doc(quote(p(t("a\rb"))))), "> a\n> b");
});

test("an empty document has a paragraph for the cursor, and writes nothing", () => {
  assert.deepEqual(docFromBlocks([]), { type: "doc", content: [{ type: "paragraph" }] });
  assert.deepEqual(blocksFromDoc(docFromBlocks([])), []);
  assert.equal(written(docFromBlocks([])), "");
  assert.deepEqual(blocksFromDoc({ type: "doc" }), []);
  assert.deepEqual(blocksFromDoc({}), []);
});

test("an empty paragraph between two blocks is not written", () => {
  assert.equal(written(doc(p(t("a")), p(), { type: "paragraph" }, p(t("b")))), "a\n\nb");
});

// --------------------------------------------------------------- the runs

test("a run with two marks keeps the one that carries most", () => {
  const url = "https://example.com";
  const one = (...marks: NonNullable<EditorNode["marks"]>) => blocksFromDoc(doc(p(t("x", ...marks))));
  const para = (run: Inline): Block[] => [{ kind: "paragraph", content: [run] }];

  assert.deepEqual(one(bold, link(url)), para({ kind: "link", text: "x", href: url }));
  assert.deepEqual(one(code, link(url)), para({ kind: "link", text: "x", href: url }));
  assert.deepEqual(one(bold, code), para({ kind: "code", text: "x" }));
  assert.deepEqual(one(italic, bold), para({ kind: "strong", text: "x" }));
  assert.deepEqual(one({ type: "highlight" }, italic), para({ kind: "em", text: "x" }));
  assert.deepEqual(one({ type: "highlight" }), para({ kind: "text", text: "x" }));
  assert.deepEqual(one({ type: "link" }, bold), para({ kind: "strong", text: "x" }), "a link with no address");
});

test("spaces at the edge of a mark move outside it, except in code", () => {
  const write = (text: string, mark: { type: string }) => written(doc(p(t("a"), t(text, mark), t("b"))));
  assert.equal(write(" x ", bold), "a **x** b");
  assert.equal(write(" x y ", italic), "a *x y* b");
  assert.equal(write("x ", link("https://example.com")), "a[x](https://example.com) b");
  assert.equal(write(" x ", code), "a` x `b");
  assert.equal(write("  ", bold), "a  b", "a mark over nothing but space is not written");
});

test("a line break in a heading or a list item becomes a space", () => {
  assert.equal(written(doc({ type: "heading", attrs: { level: 2 }, content: [t("a"), br, t("b")] })), "## a b");
  assert.equal(written(doc(ul(li(p(t("a"), br, t("b"))), li(p(t("c")))))), "- a b\n- c");
});

test("space at the start of a heading or a list item goes, since the parser would not read it back", () => {
  assert.equal(written(doc({ type: "heading", attrs: { level: 1 }, content: [br, t("  a")] })), "# a");
  assert.equal(written(doc(ol(li(p(t(" a"))), li(p(t(" b", bold)))))), "1. a\n2. **b**");
  assert.equal(written(doc(ul(li(p(t(" a", code)))))), "- ` a`", "but not inside code");
});

// ------------------------------------------- deeper than the grammar can hold

test("a nested list's items follow the item that held them", () => {
  // Tab in a list item, which is all it takes to nest one.
  const nested = doc(ul(li(p(t("first")), ul(li(p(t("second")), ol(li(p(t("deep"))))))), li(p(t("third")))));
  assert.equal(written(nested), "- first\n- second\n- deep\n- third");
  assert.equal(written(doc(ol(li(p(t("a")), ul(li(p(t("b"))))), li(p(t("c")))))), "1. a\n2. b\n3. c");
});

test("text after a nested list stays after it", () => {
  assert.equal(written(doc(ul(li(p(t("a")), ul(li(p(t("b")))), p(t("c")))))), "- a\n- b\n- c");
});

test("an item holding only a nested list adds no empty item", () => {
  assert.equal(written(doc(ul(li(p(), ul(li(p(t("a")))))))), "- a");
});

test("several blocks in one list item are joined by a space", () => {
  assert.equal(written(doc(ul(li(p(t("one")), p(t("two")))))), "- one two");
  assert.equal(written(doc(ul(li(p(t("one")), p())))), "- one", "an empty one adds nothing");
  assert.equal(written(doc(ul(li(p(t("run")), node("codeBlock", t("a\n  b")))))), "- run a   b");
});

test("a list, a code block and a quote inside a quote become its lines", () => {
  assert.equal(written(doc(quote(p(t("a")), ul(li(p(t("b"))), li(p(t("c"))))))), "> a\n> b\n> c");
  assert.equal(written(doc(quote(node("codeBlock", t("x\r\n\n  y"))))), "> x\n> \n>   y");
  assert.equal(written(doc(quote(quote(p(t("a"))), p(t("b"))))), "> a\n> b");
});

test("a node of a type the mapping does not know is looked through", () => {
  const panel = node("panel", { type: "heading", attrs: { level: 2 }, content: [t("a")] }, ul(li(p(t("b")))));
  assert.equal(written(doc(panel, p(t("c")))), "## a\n\n- b\n\nc");
  assert.equal(written(doc(node("callout", t("a "), t("b", bold)))), "a **b**");
  assert.equal(written(doc(node("taskList", node("taskItem", p(t("a"))), node("taskItem", p(t("b")))))), "a\n\nb");
  // Inline, so it is part of the sentence and not a line of its own.
  assert.equal(written(doc(p(t("a "), node("mention", t("b")), node("mention", t("c")), t(" d")))), "a bc d");
  assert.equal(written(doc(p(node("mention", t("a")), node("mention", t("b"))))), "ab");
  assert.equal(written(doc(node("codeBlock", t("a"), br, node("token", t("b"))))), "```\na\nb\n```");
});

test("text where the editor's own schema would not allow it is still written", () => {
  assert.equal(written(doc(t("bare"))), "bare");
  assert.equal(written(doc(ul(t("bare"), li(t("item"))))), "- bare\n- item");
  assert.equal(written(doc(quote(t("bare"), p(t("line"))))), "> bare\n> line");
});

/**
 * The rule itself rather than its cases: whatever holds a text node, its words
 * are written, in order, and what is written reads back as it is.
 */
const HOLDERS: Record<string, (inner: EditorNode) => EditorNode> = {
  "a bullet list's item": (inner) => ul(li(p(t("before")), inner, p(t("after"))), li(p(t("last")))),
  "an ordered list's item, first": (inner) => ol(li(inner, p(t("after")))),
  "a quote": (inner) => quote(p(t("before")), inner, p(t("after"))),
  "a quote, alone": (inner) => quote(inner),
  "an unknown node": (inner) => node("panel", p(t("before")), node("panelBody", inner), p(t("after"))),
};

const HELD: Record<string, EditorNode> = {
  "a paragraph": p(t("some "), t("bold ", bold), t("both", bold, italic), br, t("words")),
  "a heading": { type: "heading", attrs: { level: 3 }, content: [t("title "), t("words", italic)] },
  "a bullet list": ul(li(p(t("one"))), li(p(t("two", bold))), li(p())),
  "an ordered list": ol(li(p(t("one")), p(t("more"))), li(p(t("two")))),
  "a quote": quote(p(t("said")), p(), p(t("twice"))),
  "a code block": node("codeBlock", t("\n  start\n\n    middle\nend\n")),
  "an unknown node": node("mystery", node("part", t("alpha")), node("part", t("beta"))),
};

/** Every word in the document, in order. */
function words(n: EditorNode): string[] {
  return n.text ? (n.text.match(/\w+/g) ?? []) : (n.content ?? []).flatMap(words);
}

function keepsItsWords(d: EditorNode): void {
  const source = written(d);
  assert.deepEqual(source.replace(/^\d+\. /gm, "").match(/\w+/g), words(d), source);
  assert.equal(serializeDescription(parseDescription(source)), source, "reads back as written");
}

for (const [holder, hold] of Object.entries(HOLDERS)) {
  for (const [held, inner] of Object.entries(HELD)) {
    test(`${held} in ${holder} keeps every word`, () => {
      keepsItsWords(doc(p(t("above")), hold(inner), p(t("below"))));
    });
  }
}

test("every kind of block nested two and three deep keeps every word", () => {
  for (const outer of Object.values(HOLDERS)) {
    for (const middle of Object.values(HOLDERS)) {
      for (const inner of Object.values(HELD)) {
        keepsItsWords(doc(outer(middle(inner)), p(t("below"))));
        for (const innermost of Object.values(HOLDERS)) {
          keepsItsWords(doc(outer(middle(innermost(inner))), p(t("below"))));
        }
      }
    }
  }
});
