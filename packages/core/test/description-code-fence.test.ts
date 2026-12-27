import assert from "node:assert/strict";
import test from "node:test";

import { blocksFromDoc, docFromBlocks } from "../src/description-editor.js";
import {
  isLosslessDescription,
  parseDescription,
  serializeDescription,
  type Block,
} from "../src/description.js";
import { markdownToAdf } from "../src/jira-adf.js";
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
