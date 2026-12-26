// TV-157: reading the history of an item with hundreds of comments held the
// process for seconds, because every version of the file was parsed whole, two
// or three times. Each field and comment is now parsed once per read, with the
// event loop let go in between. What a read costs is counted here in what it
// hands to the YAML parser, never in time.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import YAML from "yaml";

import { FRONTMATTER_ORDER } from "../src/constants.js";
import { FrontmatterReader } from "../src/frontmatter-reader.js";
import { itemIdOf, itemIdsOf, parseGitLog, readGitLog } from "../src/history.js";
import { parseFrontmatter, serializeFrontmatter } from "../src/markdown.js";
import { finish, inSlices } from "../src/slices.js";
import { Vault } from "../src/vault.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd, windowsHide: true });

/** Comments of every kind the serializer writes differently. */
const BODIES = [
  "One line, and it **holds**.",
  "Several\n\n- one: thing\n  - and another\n\nThe end",
  "key: value",
  "  starts with spaces\nand goes on",
  "ends with a line break\n",
  "---\nnot a fence\n# nor a comment",
  "it's \"quoted\" \\ *a &b",
  "",
  "123",
  "\n\nstarts with blank lines",
];
const comment = (i: number) => ({
  author: i % 2 ? "orchestrator" : "core-worker@some-branch",
  at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
  body: BODIES[i % BODIES.length]!,
});

const item = (comments: number, more: Record<string, unknown> = {}) =>
  serializeFrontmatter(
    {
      id: "the-id",
      key: "SA-1",
      project: "SA",
      type: "task",
      summary: "Talked about a lot",
      status: "todo",
      labels: ["one", "two"],
      comments: Array.from({ length: comments }, (_, i) => comment(i)),
      sync: { state: "never" },
      created: comment(0).at,
      updated: comment(comments).at,
      ...more,
    },
    "What it is.",
    FRONTMATTER_ORDER,
  );

/** How much is handed to the YAML parser, from here to the end of the test. */
function yamlParsed(t: TestContext): { calls: number; chars: number } {
  const count = { calls: 0, chars: 0 };
  const parse = YAML.parse as (text: string) => unknown;
  t.mock.method(YAML, "parse", (text: string) => {
    count.calls += 1;
    count.chars += text.length;
    return parse(text);
  });
  return count;
}

// ------------------------------------------------------------------ answers

const file = (yaml: string) => `---\n${yaml}\n---\n\nBody.\n`;

const LAYOUTS: Record<string, string> = {
  "as the vault writes it": item(BODIES.length * 2),
  "no frontmatter": "Just text.\n",
  "empty frontmatter": "---\n---\n",
  "never closed": "---\nid: a\n",
  "a byte order mark and CRLF": `\uFEFF${item(3).replace(/\n/g, "\r\n")}`,
  "lists at the margin": file("id: a\nlabels:\n- one\n- two\nkey: SA-1"),
  "lists indented by one and by four": file("a:\n - x\n - y\nb:\n    - x\n    - y"),
  "a list of lists": file("a:\n  - - x\n    - y\n  - - z"),
  "an entry that is only a dash": file("a:\n  -\n    x: 1\n  - y"),
  "inline lists and maps": file("a: [x, y]\nb: {c: 1}\nd: []"),
  "an inline list over several lines": file("a: [x,\n  y]\nb: 1"),
  "an inline list closed at the margin": file("a: [\n  x\n]\nb: 1"),
  "a quote over several lines": file('a: "x\n\n  y"\nb: 1'),
  "a quote going on at the margin": file('a: "x\nb: y"\nc: 1'),
  "a quote over two entries": file('a:\n  - "x\n  - y"\nb: 1'),
  "blank lines kept at the end": file("a: |+\n  x\n\n\nb:\n  - |+\n    y\n\n  - z"),
  "folded text": file("a: >\n  x\n  y\n\n  z\nb: >-\n  x"),
  "comments in the YAML": file("# top\na: 1 # why\n# between\nb:\n  # inside\n  - x\n  - y # z"),
  "a comment after a field with a list": file("a: # why\n  - x\n  - y"),
  "an anchor and its alias in two fields": file("a: &x [1, 2]\nb: *x"),
  "an anchor and its alias in two entries": file("a:\n  - &x q\n  - *x"),
  "an anchor and its alias in one entry": file("a:\n  - b: &x [1]\n    c: *x"),
  "an alias to nothing": file("a: *x"),
  "a field given twice": file("a: 1\nb: 2\na: 3"),
  "names that are not text": file("null: 1\ntrue: 2\n12: 3"),
  "names that need care": file('"a b": 1\n__proto__: 2\n<<: {c: 1}\n? d\n: 3\nconstructor: 4'),
  "empty values": file("a:\nb: ~\nc:\n\nd: ''"),
  "no space after the colon": file("a:1"),
  "not a mapping": file("- a\n- b"),
  "a document marker inside": file("a: 1\n...\nb: 2"),
  "a tab at the margin": file("a:\n\tb: 1"),
  "a tab on an otherwise blank line of a list": file("labels:\n  - |\n  \t\n  - b"),
  "indented fields": file("  a: 1\n  b: 2"),
  "dates, numbers and tags": file("a: 2026-01-01\nb: 0x10\nc: !!str 1\nd: 1.0"),
};

test("a reader answers what parseFrontmatter does, whatever the layout", () => {
  const outcome = <T>(read: () => T) => {
    try {
      return { value: read() };
    } catch (err) {
      return { error: (err as Error).message };
    }
  };
  // One for all of them, twice, so that no piece one leaves behind misleads another.
  const reader = new FrontmatterReader();
  for (const round of [1, 2]) {
    for (const [name, text] of Object.entries(LAYOUTS)) {
      const expected = outcome(() => parseFrontmatter(text));
      const got = outcome(() => finish(reader.read(text)));
      assert.deepEqual(got, expected, `${name}, round ${round}`);
      // The order of the fields too, which deepEqual does not look at.
      assert.equal(JSON.stringify(got), JSON.stringify(expected), `${name}, round ${round}`);
    }
  }
});

test("ids read together are the ids read one by one", () => {
  const files = Object.values(LAYOUTS);
  const encoder = new TextEncoder();
  assert.deepEqual(finish(itemIdsOf(files.map((f) => encoder.encode(f)))), files.map(itemIdOf));
});

// --------------------------------------------------------------------- cost

/** What `git log` prints for commits that each add a comment, newest first. */
function commentLog(from: number, changes: number): string {
  const versions = Array.from({ length: changes + 1 }, (_, i) => item(from + i));
  const records = versions.slice(1).map((after, i) => {
    const [was, is] = [versions[i]!, after].map((text) => text.trimEnd().split("\n"));
    let same = 0;
    while (was![same] === is![same]) same += 1;
    const patch = [
      "diff --git a/items/SA-1.md b/items/SA-1.md",
      "--- a/items/SA-1.md",
      "+++ b/items/SA-1.md",
      `@@ -1,${was!.length} +1,${is!.length} @@`,
      ...is!.slice(0, same).map((line) => ` ${line}`),
      ...was!.slice(same).map((line) => `-${line}`),
      ...is!.slice(same).map((line) => `+${line}`),
    ];
    const hash = (i + 1).toString(16).padStart(40, "0");
    return `\0${hash}\0T\x002026-01-01T00:00:00Z\0Update SA-1\n\n${patch.join("\n")}\n`;
  });
  return records.reverse().join("");
}

test("a page of changes to a long item parses each comment once", (t) => {
  const log = commentLog(420, 25);
  const parsed = yamlParsed(t);
  const entries = parseGitLog(log);

  assert.equal(entries.length, 25);
  for (const [n, entry] of entries.entries()) {
    const i = 420 + 24 - n; // the comment this change added
    assert.deepEqual(entry.files, [
      {
        kind: "modified",
        path: "items/SA-1.md",
        subject: "item",
        key: "SA-1",
        title: "Talked about a lot",
        fields: [
          {
            field: "comments",
            before: String(i),
            after: String(i + 1),
            items: [{ op: "added", after: comment(i).body }],
          },
        ],
        bodyChanged: false,
      },
    ]);
  }
  // 50 whole files before. Now the longest one, a new `updated` for each, and
  // the field name that goes with each comment.
  const longest = item(445).length;
  assert.ok(parsed.chars < longest * 1.5, `${parsed.chars} characters, the file has ${longest}`);
});

test("the event loop can turn between any two pieces that are parsed", (t) => {
  const parsed = yamlParsed(t);
  const steps = readGitLog(commentLog(420, 5));
  const largest = Math.max(...BODIES.map((b) => b.length)) + 200;
  for (let done = false; !done; ) {
    const before = { ...parsed };
    done = steps.next().done === true;
    assert.ok(parsed.calls - before.calls <= 1, "one piece at a time");
    assert.ok(parsed.chars - before.chars <= largest, "and never the whole file");
  }
  assert.ok(parsed.calls > 420);
});

test("work in slices lets go of the event loop, and gives its result or its error", async () => {
  function* work(fail = false) {
    for (let i = 0; i < 4; i++) {
      const until = performance.now() + 15;
      while (performance.now() < until);
      yield;
    }
    if (fail) throw new Error("no good");
    return "done";
  }
  let turns = 0;
  let on = true;
  const turn = () => {
    turns += 1;
    if (on) setImmediate(turn);
  };
  setImmediate(turn);
  assert.equal(await inSlices(work()), "done");
  on = false;
  assert.ok(turns >= 3, `${turns} turns`);
  await assert.rejects(inSlices(work(true)), /no good/);
});

test("a long item that was moved, trashed and restored reads right, and as cheaply", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-history-cost-"));
  await git(root, "init", "-q");
  await git(root, "config", "user.email", "test@example.com");
  await git(root, "config", "user.name", "Test");
  await git(root, "config", "core.autocrlf", "false");

  const live = "items/SA-1.md";
  const trash = ".trash/items/SA-1-2026-07-25T20-30-44-819Z.md";
  const versions: Array<[string, string]> = [
    ["items/OLD-7.md", item(200, { key: "OLD-7", project: "OLD" })],
    ["items/OLD-7.md", item(201, { key: "OLD-7", project: "OLD" })],
    [live, item(201)],
    [live, item(202)],
    [trash, item(202)],
    [live, item(202)],
    [live, item(202, { status: "done" })],
    [live, item(203, { status: "done" })],
  ];
  let last: string | undefined;
  for (const [n, [name, text]] of versions.entries()) {
    if (last && last !== name) await fs.rm(path.join(root, last));
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", `Change ${n}`, "--no-verify");
    last = name;
  }

  const parsed = yamlParsed(t);
  const page = await new Vault(root).history({ key: "SA-1", limit: 100 });

  const title = "Talked about a lot";
  const at = { subject: "item", key: "SA-1", title, fields: [], bodyChanged: false };
  const added = (i: number) => ({
    field: "comments",
    before: String(i),
    after: String(i + 1),
    items: [{ op: "added", after: comment(i).body }],
  });
  assert.equal(page.hasMore, false);
  assert.deepEqual(
    page.entries.map((e) => [e.subject, e.files]),
    [
      ["Change 7", [{ ...at, kind: "modified", path: live, fields: [added(202)] }]],
      [
        "Change 6",
        [
          {
            ...at,
            kind: "modified",
            path: live,
            fields: [{ field: "status", before: "todo", after: "done" }],
          },
        ],
      ],
      // Moved without a change, so there is no text in the patch to read a title from.
      ["Change 5", [{ kind: "restored", path: live, fromPath: trash, subject: "item", key: "SA-1", fields: [], bodyChanged: false }]],
      ["Change 4", [{ kind: "trashed", path: trash, fromPath: live, subject: "item", key: "SA-1", fields: [], bodyChanged: false }]],
      ["Change 3", [{ ...at, kind: "modified", path: live, fields: [added(201)] }]],
      [
        "Change 2",
        [
          {
            ...at,
            kind: "renamed",
            path: live,
            fromPath: "items/OLD-7.md",
            fields: [
              { field: "key", before: "OLD-7", after: "SA-1" },
              { field: "project", before: "OLD", after: "SA" },
            ],
          },
        ],
      ],
      ["Change 1", [{ ...at, kind: "modified", path: "items/OLD-7.md", key: "OLD-7", fields: [added(200)] }]],
      ["Change 0", [{ ...at, kind: "added", path: "items/OLD-7.md", key: "OLD-7" }]],
    ],
  );
  // Once for the patches, and once for each time the ids have to be compared:
  // where a path is added, and to tell the versions at one path apart.
  const reads = parsed.chars / item(203).length;
  assert.ok(reads < 7, `the file was parsed ${reads.toFixed(1)} times over`);
});
