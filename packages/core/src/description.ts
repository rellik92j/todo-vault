/**
 * The markdown an item description is allowed to contain, parsed and written.
 *
 * An item's body *is* its description, so the same text has to be understood in
 * three places: the desktop panel that renders it, the rich editor that writes
 * it, and the Jira push that converts it to ADF. This file is the single grammar
 * all of them read, so the app can never show or produce formatting the push
 * would drop, or drop formatting the push keeps.
 *
 * Split out of jira.ts, which owned it first — importing it from there would
 * pull node:fs, zod and yaml into a browser bundle. Exposed as
 * `todo-vault/description`.
 *
 * Nothing in this file may import anything, the same rule constants.ts keeps
 * and for the same reason.
 *
 * The subset is deliberately small: it is what actually turns up in task
 * descriptions. Anything else degrades to a paragraph rather than failing.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "em"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string }
  /** A newline inside a paragraph. See parseDescription's note on soft wrap. */
  | { kind: "break" };

export type Block =
  | { kind: "paragraph"; content: Inline[] }
  | { kind: "heading"; level: number; content: Inline[] }
  | { kind: "list"; ordered: boolean; items: Inline[][] }
  | { kind: "quote"; content: Inline[] }
  | { kind: "code"; language?: string; text: string };

const INLINE_RE = /(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_)/g;

/** One line of text, split into runs. Newlines are handled a level up. */
function inlineNodes(text: string): Inline[] {
  if (!text) return [];
  const nodes: Inline[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > lastIndex) {
      nodes.push({ kind: "text", text: text.slice(lastIndex, index) });
    }

    if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push({ kind: "link", text: linkMatch[1], href: linkMatch[2] });
      }
    } else if (token.startsWith("`")) {
      nodes.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**")) {
      nodes.push({ kind: "strong", text: token.slice(2, -2) });
    } else {
      nodes.push({ kind: "em", text: token.slice(1, -1) });
    }
    lastIndex = index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return nodes.length ? nodes : [{ kind: "text", text }];
}

/**
 * A list item's whole line, with its text captured.
 *
 * A line ends at \n and nowhere else, but `.` also stops at a lone carriage
 * return, U+2028 and U+2029, and a paste can bring any of them in. So the text
 * is matched with the `s` flag, and the space after the marker leaves those
 * three to the text rather than taking them for part of the marker.
 */
const BULLET_ITEM_RE = /^\s*[-*+][^\S\r\u2028\u2029]+(.*)$/s;
const ORDERED_ITEM_RE = /^\s*\d+[.)][^\S\r\u2028\u2029]+(.*)$/s;

/**
 * The line that starts a code block: its fence, and the language after it.
 *
 * Every backtick at the start is fence, so none of them is read as language.
 * A line with another backtick further on opens nothing, as CommonMark has it:
 * it is code written on one line, such as "```npm test```" (TV-174). Reading
 * that as a fence hid its words and made code of everything below it.
 */
const OPENING_FENCE_RE = /^(`{3,})([^`]*)$/;

/**
 * A line that can end a code block: backticks and nothing else but space.
 *
 * A line with more on it is part of the code, as CommonMark has it. Ending the
 * block there would leave the rest of the line in no block at all, so neither
 * the app nor a Jira push would have it (TV-137).
 */
const BARE_FENCE_RE = /^(`{3,})\s*$/;

/**
 * How many backticks a line is a bare fence of, or 0 when it is not one.
 *
 * A bare fence ends a block only if it is at least as long as the one that
 * opened it. A shorter one is code, which is how a block can hold another
 * whole code block (TV-172).
 */
function bareFenceLength(line: string): number {
  return BARE_FENCE_RE.exec(line)?.[1].length ?? 0;
}

/**
 * One line of a paragraph.
 *
 * A line that starts like a fence but is not one is text exactly as typed.
 * INLINE_RE knows only single backticks, so it would find a code run inside
 * the longer ones and take a backtick from each side.
 */
function paragraphLine(line: string): Inline[] {
  return line.startsWith("```") ? [{ kind: "text", text: line }] : inlineNodes(line);
}

/**
 * Parse a description body into blocks.
 *
 * The one place this departs from strict markdown: a newline inside a paragraph
 * is a hard break, not a soft wrap. Strict markdown joins those lines with a
 * space, which is exactly the collapsing that makes a hand-written description
 * unreadable — people type descriptions in a textarea and mean the line breaks
 * they put there. Both consumers honour the break, so what you see and what
 * Jira gets stay the same document.
 */
export function parseDescription(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  // Called on a line its own pattern has matched, so it always takes at least
  // that one. Deciding with a looser pattern than this reads with is how the
  // loop below once came back to the same line forever.
  const flushList = (ordered: boolean): Block => {
    const items: Inline[][] = [];
    const pattern = ordered ? ORDERED_ITEM_RE : BULLET_ITEM_RE;
    while (i < lines.length) {
      const m = pattern.exec(lines[i]);
      if (!m) break;
      items.push(inlineNodes(m[1]));
      i += 1;
    }
    return { kind: "list", ordered, items };
  };

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const opening = OPENING_FENCE_RE.exec(line);
    if (opening) {
      const fenceLength = opening[1].length;
      const language = opening[2].trim() || undefined;
      i += 1;
      const buffer: string[] = [];
      while (i < lines.length && bareFenceLength(lines[i]) < fenceLength) {
        buffer.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: "code", ...(language ? { language } : {}), text: buffer.join("\n") });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length,
        content: inlineNodes(heading[2]),
      });
      i += 1;
      continue;
    }

    if (BULLET_ITEM_RE.test(line)) {
      blocks.push(flushList(false));
      continue;
    }
    if (ORDERED_ITEM_RE.test(line)) {
      blocks.push(flushList(true));
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      // Consecutive `>` lines are one quote, not one each. A quotation is
      // almost always several lines, and a block apiece renders as a stack of
      // separate quotes with the left rule broken between them.
      const content = inlineNodes(quote[1]);
      i += 1;
      while (i < lines.length) {
        const next = /^>\s?(.*)$/.exec(lines[i]);
        if (!next) break;
        content.push({ kind: "break" }, ...inlineNodes(next[1]));
        i += 1;
      }
      blocks.push({ kind: "quote", content });
      continue;
    }

    const content = paragraphLine(line);
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !OPENING_FENCE_RE.test(lines[i]) &&
      !/^(#{1,6}\s|>|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[i])
    ) {
      content.push({ kind: "break" }, ...paragraphLine(lines[i]));
      i += 1;
    }
    blocks.push({ kind: "paragraph", content });
  }

  return blocks;
}

// ------------------------------------------------------------- writing it back

function serializeInline(nodes: Inline[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "strong":
          return `**${node.text}**`;
        case "em":
          return `*${node.text}*`;
        case "code":
          return `\`${node.text}\``;
        case "link":
          return `[${node.text}](${node.href})`;
        case "break":
          return "\n";
        default:
          return node.text;
      }
    })
    .join("");
}

/**
 * A code block, in a fence its own text cannot close.
 *
 * Three backticks, or one more than the longest bare fence in the text. Lines
 * that only start with a fence do not count, since they close nothing: a longer
 * fence for those would restyle files that already read back as they are.
 *
 * A language loses any backtick in it, since one on the fence would stop the
 * line from opening the block. The parser never reads such a language, but a
 * Jira document can hold one that an older build sent, with the user's words in
 * it. The words are kept: the Jira update compares and shows this text (TV-174).
 */
function serializeCode(text: string, language = ""): string {
  let length = 3;
  for (const line of text.split("\n")) length = Math.max(length, bareFenceLength(line) + 1);
  const fence = "`".repeat(length);
  return `${fence}${language.includes("`") ? language.replaceAll("`", "").trim() : language}\n${text}\n${fence}`;
}

/**
 * Blocks back to markdown — the inverse of parseDescription.
 *
 * This exists so a rich editor can write the file without a second markdown
 * implementation in the app. The grammar has one home, and both directions of it
 * live here next to each other where they can be read together.
 *
 * It emits one spelling of each construct: `*em*` not `_em_`, `-` bullets not `*`
 * or `+`, `1.` not `1)`, ordered lists renumbered from one, and a code fence no
 * longer than its text needs. That makes it a normaliser, which is exactly why
 * nothing calls it on content it has not first checked with isLosslessDescription.
 */
export function serializeDescription(blocks: Block[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
          return `${"#".repeat(block.level)} ${serializeInline(block.content)}`;
        case "list":
          return block.items
            .map((item, index) =>
              block.ordered
                ? `${index + 1}. ${serializeInline(item)}`
                : `- ${serializeInline(item)}`,
            )
            .join("\n");
        case "quote":
          // Every line of the quotation carries its own marker, which is what
          // the parser needs to read them back as one block rather than as a
          // quote followed by a paragraph.
          return serializeInline(block.content)
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n");
        case "code":
          return serializeCode(block.text, block.language);
        default:
          return serializeInline(block.content);
      }
    })
    .join("\n\n");
}

/**
 * Whether this description survives a parse-and-write round trip byte for byte.
 *
 * The app asks this before offering the rich editor. True means editing richly
 * can only ever write back what a person actually changed. False means the
 * round trip would reformat the file on its own — `_em_` rewritten to `*em*`,
 * `+` bullets to `-`, blank-line runs collapsed — so the app falls back to
 * editing the raw text instead.
 *
 * That matters because this vault is written by the CLI, the MCP server and any
 * text editor as well as by this app, and `--git` commits every write: a
 * normalising editor would fill the history with commits nobody typed, and would
 * quietly restyle prose its author wrote deliberately.
 *
 * Safe to call on `item.description` directly — parseFrontmatter hands back a
 * body that is already LF-normalised and trimmed, and serializeFrontmatter
 * trims it again on the way out, so there is no trailing whitespace in play.
 */
export function isLosslessDescription(source: string): boolean {
  return serializeDescription(parseDescription(source)) === source;
}
