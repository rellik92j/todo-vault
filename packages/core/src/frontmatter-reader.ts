import { parseYamlBlock, splitFrontmatter, type ParsedFile } from "./markdown.js";
import type { Steps } from "./slices.js";

/**
 * `parseFrontmatter` for many versions of one file, as its history has them.
 *
 * Parsing YAML is nearly all the time it takes to read a history, and two
 * versions of an item differ in a line or a comment. So the YAML is cut into
 * its fields, and a list into its entries, and each piece is parsed once
 * however many versions hold it.
 *
 * The answer is always `parseFrontmatter`'s. Text is only cut where the pieces
 * are sure to mean the same alone, which is the layout `serializeFrontmatter`
 * writes. Everything else is parsed whole: a file edited by hand into another
 * layout, a piece that is not valid alone (an alias to an anchor elsewhere, a
 * quote left open), a field given twice. That is slower, and says what is wrong.
 *
 * Versions share the values of the pieces they share, so do not change them.
 * Keep a reader for one read only: it holds on to every piece it has seen.
 */
export class FrontmatterReader {
  /** By the exact text that was parsed. */
  private readonly parsed = new Map<string, Record<string, unknown>>();

  /** Yields after each piece it had to parse. */
  *read(text: string): Steps<ParsedFile> {
    const { yaml, body } = splitFrontmatter(text);
    if (yaml === undefined) return { data: {}, body };
    return { data: (yield* this.fromPieces(yaml)) ?? (yield* this.parse(yaml)), body };
  }

  private *parse(yaml: string): Steps<Record<string, unknown>> {
    let data = this.parsed.get(yaml);
    if (data === undefined) {
      data = parseYamlBlock(yaml);
      this.parsed.set(yaml, data);
      yield;
    }
    return data;
  }

  /** Undefined when the YAML has to be read whole. */
  private *fromPieces(yaml: string): Steps<Record<string, unknown> | undefined> {
    const fields = cutFields(yaml);
    if (!fields) return undefined;

    const data: Record<string, unknown> = {};
    try {
      for (const { name, text, entries } of fields) {
        if (Object.hasOwn(data, name)) return undefined;
        if (!entries) {
          const value = only(yield* this.parse(text), name);
          if (value === undefined) return undefined;
          data[name] = value;
          continue;
        }
        const list: unknown[] = [];
        for (const entry of entries) {
          // Under its own field name, so that it is read just as in the file.
          const value = only(yield* this.parse(`${name}:\n${entry}`), name);
          if (!Array.isArray(value) || value.length !== 1) return undefined;
          list.push(value[0]);
        }
        data[name] = list;
      }
    } catch {
      return undefined;
    }
    return data;
  }
}

/** The value of `name`, when that is the one field there is. */
function only(data: Record<string, unknown>, name: string): unknown {
  return Object.keys(data).length === 1 && Object.hasOwn(data, name) ? data[name] : undefined;
}

interface Field {
  name: string;
  /** The field's lines, exactly as they are in the file. */
  text: string;
  /** For a list with each entry at `  - `, the lines of each entry. */
  entries?: string[];
}

/** A plain field name. Not a quoted one, nor `<<`, `? ` or `__proto__`. */
const FIELD_RE = /([A-Za-z][\w-]*):(?=[ \n]|$)/y;

/**
 * Cut a YAML mapping at each line that starts with a field name. Undefined when
 * any other line starts at the margin, such as a comment or a `- `.
 *
 * A name at the margin cannot be inside the value above it. Everything in a
 * value is indented, but for a quote or a bracket still open, and then that
 * value is not valid alone.
 */
function cutFields(yaml: string): Field[] | undefined {
  const fields: Field[] = [];
  let start = 0; // of the field being read
  let name: string | undefined;
  // Where each entry of its list starts, or undefined once it is not such a list.
  let entries: number[] | undefined;

  const close = (end: number) => {
    if (name === undefined) return;
    const cut = entries?.length ? entries : undefined;
    fields.push({
      name,
      text: yaml.slice(start, end),
      ...(cut ? { entries: cut.map((from, i) => yaml.slice(from, cut[i + 1] ?? end)) } : {}),
    });
  };

  for (let at = 0; at < yaml.length; ) {
    const eol = yaml.indexOf("\n", at);
    const next = eol === -1 ? yaml.length : eol + 1;
    const first = yaml[at];

    if (first !== " " && first !== "\n") {
      FIELD_RE.lastIndex = at;
      const field = FIELD_RE.exec(yaml);
      if (!field) return undefined;
      close(at);
      start = at;
      name = field[1]!;
      entries = FIELD_RE.lastIndex === eol ? [] : undefined;
    } else if (name === undefined) {
      return undefined;
    } else if (entries) {
      if (yaml.startsWith("  - ", at)) entries.push(at);
      // An entry's other lines are deeper than its dash, or blank.
      else if (
        entries.length === 0 ||
        (!yaml.startsWith("    ", at) && !/^ *\n?$/.test(yaml.slice(at, next)))
      ) {
        entries = undefined;
      }
    }
    at = next;
  }
  close(yaml.length);
  return fields;
}
