import assert from "node:assert/strict";
import test from "node:test";

import { blocksFromDoc, docFromBlocks } from "../src/description-editor.js";
import {
  isLosslessDescription,
  parseDescription,
  serializeDescription,
  type Block,
} from "../src/description.js";
import { adfToMarkdown, markdownToAdf } from "../src/jira-adf.js";
import { blocksToWiki } from "../src/jira.js";

/**
 * A line inside a code block that starts with a fence and has more on it is
 * code (TV-137). It used to end the block, and the rest of the line was lost.
 */

const code = (text: string, language?: string): Block => ({
  kind: "code",
  ...(language ? { language } : {}),
  text,
});
const para = (text: string): Block => ({ kind: "paragraph", content: [{ kind: "text", text }] });

test("a fence with more on its line is part of the code block it is in", () => {
  const cases: [string, Block[]][] = [
    ["```\na\n``` words\nb\n```\n\nafter", [code("a\n``` words\nb"), para("after")]],
    ["```sh\n```words\n```", [code("```words", "sh")]],
    ["```\na\n````` words\n```", [code("a\n````` words")]],
    ["```\na\n``` ```\n```", [code("a\n``` ```")]],
    // Never closed: the rest of the text is code, and none of it is missing.
    ["```\na\n``` words\n\nb", [code("a\n``` words\n\nb")]],
    // A block left open before the next one starts runs to the first bare fence.
    ["```\na\n```js\nb\n```\n\nafter", [code("a\n```js\nb"), para("after")]],
  ];
  for (const [body, blocks] of cases) {
    assert.deepEqual(parseDescription(body), blocks, JSON.stringify(body));
    assert.deepEqual(parseDescription(body.replaceAll("\n", "\r\n")), blocks, `CRLF ${JSON.stringify(body)}`);
  }
});

test("a fence with only space after it still ends the block", () => {
  for (const fence of ["```", "``` ", "```\t", "```\u00a0", "```\u2028", "````", "`````  "]) {
    assert.deepEqual(
      parseDescription(`\`\`\`ts\na\n${fence}\nafter`),
      [code("a", "ts"), para("after")],
      JSON.stringify(fence),
    );
  }
});

test("a code block holding such a line is written, and edited, byte for byte", () => {
  const body = "before\n\n```sh\na\n``` words\nb\n```\n\nafter";
  const blocks = parseDescription(body);
  assert.equal(serializeDescription(blocks), body);
  assert.equal(isLosslessDescription(body), true);
  assert.equal(serializeDescription(blocksFromDoc(docFromBlocks(blocks))), body);
});

test("Jira is sent the text after such a fence", () => {
  const body = "```sh\na\n``` words\nb\n```\n\nafter";
  assert.deepEqual(markdownToAdf(body).content, [
    { type: "codeBlock", attrs: { language: "sh" }, content: [{ type: "text", text: "a\n``` words\nb" }] },
    { type: "paragraph", content: [{ type: "text", text: "after" }] },
  ]);
  assert.ok(blocksToWiki(parseDescription(body)).includes("{code:sh}\na\n``` words\nb\n{code}"));
});

/*
 * Fence lengths are counted (TV-172). A four-backtick block used to be closed
 * by three, and its fourth backtick was read as part of the language.
 */

const NESTED = "````md\n```js\nx\n```\n````\n\nafter";
const NESTED_BLOCKS = [code("```js\nx\n```", "md"), para("after")];

test("a code block ends only at a bare fence at least as long as its opening one", () => {
  const cases: [string, Block[]][] = [
    [NESTED, NESTED_BLOCKS],
    ["````\na\n```\nb\n````\nafter", [code("a\n```\nb"), para("after")]],
    ["````\na\n`````` \nafter", [code("a"), para("after")]],
    ["`````` ts\na\n`````\n``````\nafter", [code("a\n`````", "ts"), para("after")]],
    // Never closed: a shorter fence does not end it, and nothing is missing.
    ["````js\na\n```\n\nafter", [code("a\n```\n\nafter", "js")]],
  ];
  for (const [body, blocks] of cases) {
    assert.deepEqual(parseDescription(body), blocks, JSON.stringify(body));
    assert.deepEqual(parseDescription(body.replaceAll("\n", "\r\n")), blocks, `CRLF ${JSON.stringify(body)}`);
  }
});

test("a code block is written in a fence its text cannot close", () => {
  const cases: [Block, string][] = [
    [code("a"), "```\na\n```"],
    [code("```", "js"), "````js\n```\n````"],
    [code("a\n```  \n`````\n```", "md"), "``````md\na\n```  \n`````\n```\n``````"],
    // None of these can close a block, so none makes the fence longer.
    [code("```js\n````` words\n  ````\n``"), "```\n```js\n````` words\n  ````\n``\n```"],
    // A language of backticks stays apart from the fence.
    [code("a", "```"), "``` ```\na\n```"],
  ];
  for (const [block, body] of cases) {
    assert.equal(serializeDescription([block]), body);
    assert.deepEqual(parseDescription(`${body}\n\nafter`), [block, para("after")], JSON.stringify(body));
    assert.equal(isLosslessDescription(body), true, JSON.stringify(body));
  }
});

test("a nested code block is written, and edited, byte for byte", () => {
  assert.equal(serializeDescription(parseDescription(NESTED)), NESTED);
  assert.equal(isLosslessDescription(NESTED), true);
  assert.equal(serializeDescription(blocksFromDoc(docFromBlocks(parseDescription(NESTED)))), NESTED);
  // Longer than it needs to be: a write would shorten it, so the app edits it as text.
  assert.equal(isLosslessDescription("````\na\n````"), false);
});

test("a body with no long or nested fence is read and written as it was", () => {
  const body = [
    "intro `x`", "```\nplain\n```", "```ts\nconst a = `b`;\n\n``\n```", "```\n\n```",
    "```sh\n``` words\n```", "- a\n- b", "> q", "end",
  ].join("\n\n");
  assert.deepEqual(
    parseDescription(body).filter((block) => block.kind === "code"),
    [code("plain"), code("const a = `b`;\n\n``", "ts"), code(""), code("``` words", "sh")],
  );
  assert.equal(serializeDescription(parseDescription(body)), body);
});

test("Jira is sent a nested code block as one block, and it reads back", () => {
  const adf = markdownToAdf(NESTED);
  assert.deepEqual(adf.content, [
    { type: "codeBlock", attrs: { language: "md" }, content: [{ type: "text", text: "```js\nx\n```" }] },
    { type: "paragraph", content: [{ type: "text", text: "after" }] },
  ]);
  assert.equal(adfToMarkdown(adf), NESTED);
  assert.ok(blocksToWiki(parseDescription(NESTED)).includes("{code:md}\n```js\nx\n```\n{code}"));
});
