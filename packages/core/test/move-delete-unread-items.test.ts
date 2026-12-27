// TV-119: an item file that could not be read is not in the index, so moving an
// item left an unreadable child behind and deleting a project left its
// unreadable items behind, both without a word.

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

const BROKEN = "---\nthis: [is not valid\n---\n";

/** ACME-1, an epic with the task ACME-2 under it, then the epic ACME-3 on its own, and OPS-1. */
async function twoProjects(): Promise<Vault> {
  const vault = await Vault.init(await fs.mkdtemp(path.join(os.tmpdir(), "vault-move-unread-")));
  await vault.createProject({ key: "ACME", name: "Acme" });
  await vault.createProject({ key: "OPS", name: "Ops" });
  await vault.createItem({ project: "ACME", type: "epic", summary: "Epic" });
  await vault.createItem({ project: "ACME", summary: "Child", parent: "ACME-1" });
  await vault.createItem({ project: "ACME", type: "epic", summary: "Other epic" });
  await vault.createItem({ project: "OPS", summary: "Outside" });
  return vault;
}

const itemFile = (vault: Vault, name: string) => path.join(vault.root, "items", name);

async function edit(vault: Vault, name: string, from: string | RegExp, to: string): Promise<void> {
  const text = await fs.readFile(itemFile(vault, name), "utf8");
  const next = text.replace(from, to);
  assert.notEqual(next, text);
  await fs.writeFile(itemFile(vault, name), next);
}

/** Every file in the vault, by path, with its text. */
async function filesOf(vault: Vault): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(vault.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(vault.root, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

/** Fail reads of `name` with EACCES, the first `times` times. */
function deny(t: TestContext, vault: Vault, name: string, times = Infinity): () => void {
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let left = times;
  const mocked = mock.method(fs, "readFile", async (...args: unknown[]) => {
    if (String(args[0]) === itemFile(vault, name) && left-- > 0) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return real(...args);
  });
  const stop = () => mocked.mock.restore();
  t.after(stop);
  return stop;
}

async function refuses(vault: Vault, op: () => Promise<unknown>, ...expected: RegExp[]): Promise<void> {
  const before = await filesOf(vault);
  await assert.rejects(op(), (err: Error) => {
    assert.match(err.message, /and nothing was changed/);
    for (const pattern of expected) assert.match(err.message, pattern);
    return true;
  });
  assert.deepEqual(await filesOf(vault), before);
}

// ---------------------------------------------------------------- the move

test("a move refuses while a child will not parse, then takes it along once it is fixed", async () => {
  const vault = await twoProjects();
  const good = await fs.readFile(itemFile(vault, "ACME-2.md"), "utf8");
  await fs.writeFile(itemFile(vault, "ACME-2.md"), BROKEN);
  await refuses(
    vault,
    () => vault.moveItemsToProject("ACME-1", "OPS"),
    /^ACME-1 was not moved/,
    /^items\/ACME-2\.md: Frontmatter is not valid YAML/m,
  );

  await fs.writeFile(itemFile(vault, "ACME-2.md"), good);
  const { rekeyed, passedOver } = await vault.moveItemsToProject("ACME-1", "OPS");
  assert.equal(rekeyed.length, 2);
  assert.equal(passedOver, undefined);
});

test("a move refuses while a child cannot be opened", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const stop = deny(t, vault, "ACME-2.md");
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), /^items\/ACME-2\.md: EACCES/m);
  stop();
  assert.deepEqual(await filesOf(vault), before);
});

test("a move refuses when a child could not be opened only as the index was read", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  deny(t, vault, "ACME-2.md", 1);
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), /^items\/ACME-2\.md: .*so try again$/m);
  assert.deepEqual(await filesOf(vault), before);
  assert.equal((await vault.moveItemsToProject("ACME-1", "OPS")).rekeyed.length, 2);
});

test("a file that fails only the schema stops a move of its parent, and no other", async () => {
  const vault = await twoProjects();
  await edit(vault, "ACME-2.md", "status: todo", "status: nonsense");
  await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), /^items\/ACME-2\.md: status: /m);

  assert.deepEqual(await vault.moveItemsToProject("ACME-3", "OPS"), {
    rekeyed: [{ from: "ACME-3", to: "OPS-2" }],
    parentDropped: undefined,
  });
});

test("a file whose parent is missing or malformed stops a move only if it needs one", async () => {
  const vault = await twoProjects();
  await edit(vault, "ACME-2.md", "parent: ACME-1", "parent: the epic");
  await refuses(vault, () => vault.moveItemsToProject("ACME-3", "OPS"), /^items\/ACME-2\.md: parent: /m);
  await edit(vault, "ACME-2.md", "parent: the epic\n", "");
  await edit(vault, "ACME-2.md", "type: task", "type: subtask");
  await refuses(vault, () => vault.moveItemsToProject("ACME-3", "OPS"), /^items\/ACME-2\.md: parent: /m);

  await edit(vault, "ACME-2.md", "type: subtask", "type: task\nestimate: lots");
  await vault.moveItemsToProject("ACME-3", "OPS");
});

test("a file whose frontmatter is gone is not taken for one without a parent", async () => {
  const vault = await twoProjects();
  for (const text of ["", "<<<<<<< HEAD\n---\nkey: ACME-2\n"]) {
    await fs.writeFile(itemFile(vault, "ACME-2.md"), text);
    await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), /^items\/ACME-2\.md: /m);
  }
});

test("a subtask moves past a broken file, since nothing can be under it", async () => {
  const vault = await twoProjects();
  await vault.createItem({ project: "ACME", type: "subtask", summary: "Step", parent: "ACME-2" });
  await fs.writeFile(itemFile(vault, "ACME-3.md"), BROKEN);
  const { rekeyed } = await vault.moveItemsToProject("ACME-4", "OPS", { parent: "OPS-1" });
  assert.deepEqual(rekeyed, [{ from: "ACME-4", to: "OPS-2" }]);
});

test("a broken file in another project stops a move only if it says its parent is moving", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "OPS-7.md"), "---\nkey: OPS-7\nparent: ACME-1\nthis: [is not valid\n---\n");
  await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), /^items\/OPS-7\.md: /m);
  await vault.moveItemsToProject("ACME-3", "OPS");
});

test("a move names the unreadable files that may still hold an old key", async (t) => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "OPS-7.md"), "---\nkey: OPS-7\ndependsOn: [ACME-3\n---\n");
  await fs.writeFile(itemFile(vault, "OPS-8.md"), "---\nkey: OPS-8\ndependsOn: [ACME-33\n---\n");
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);
  await fs.writeFile(itemFile(vault, "OPS-9.md"), "never read");
  deny(t, vault, "OPS-9.md");

  const { passedOver } = await vault.moveItemsToProject("ACME-3", "OPS");
  assert.deepEqual(
    passedOver?.map((line) => line.split(":")[0]).sort(),
    ["items/OPS-7.md", "items/OPS-9.md", "items/my note.md"],
  );
});

test("a move refuses while an item in it has a second file, and names the copy", async () => {
  const vault = await twoProjects();
  await fs.copyFile(itemFile(vault, "ACME-2.md"), itemFile(vault, "my note.md"));
  await refuses(
    vault,
    () => vault.moveItemsToProject("ACME-1", "OPS"),
    /1 file\(s\)/,
    /^items\/my note\.md: it declares key: ACME-2, /m,
  );
  await vault.moveItemsToProject("ACME-3", "OPS");
});

test("a refused move names at most ten files", async () => {
  const vault = await twoProjects();
  for (let n = 10; n < 22; n++) await fs.writeFile(itemFile(vault, `ACME-${n}.md`), BROKEN);
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), (err: Error) => {
    const lines = err.message.split("\n");
    assert.match(lines[0], /12 file\(s\)/);
    assert.equal(lines.length, 12);
    assert.equal(lines[11], "and 2 more");
    return true;
  });
});

// ------------------------------------------------------- deleting a project

test("deleting a project refuses while its only item will not parse", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "OPS-1.md"), BROKEN);
  for (const cascade of [false, true]) {
    await refuses(
      vault,
      () => vault.deleteProject("OPS", { cascade }),
      /^Project OPS was not deleted/,
      /^items\/OPS-1\.md: ./m,
    );
  }
  await fs.rm(itemFile(vault, "OPS-1.md"));
  await vault.deleteProject("OPS");
});

test("deleting a project with cascade refuses while one of its items cannot be opened", async (t) => {
  const vault = await twoProjects();
  const before = await filesOf(vault);
  const stop = deny(t, vault, "ACME-2.md");
  await assert.rejects(vault.deleteProject("ACME", { cascade: true }), /^items\/ACME-2\.md: EACCES/m);
  stop();
  assert.deepEqual(await filesOf(vault), before);

  const { items, passedOver } = await vault.deleteProject("ACME", { cascade: true });
  assert.equal(items.length, 3);
  assert.equal(passedOver, undefined);
});

test("deleting a project refuses for a file that only says it is in the project", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "my note.md"), "---\nproject: OPS\nthis: [is not valid\n---\n");
  await refuses(vault, () => vault.deleteProject("OPS", { cascade: true }), /^items\/my note\.md: /m);
});

test("deleting a project names the unreadable files that show no project", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "Copy of OPS-1.md"), BROKEN);
  await fs.writeFile(itemFile(vault, "ACME-2.md"), BROKEN);
  const { passedOver } = await vault.deleteProject("OPS", { cascade: true });
  assert.equal(passedOver?.length, 1);
  assert.match(passedOver[0], /^items\/Copy of OPS-1\.md: ./);
});

// ------------------------------------------------------- renaming a project

test("a rename refuses for a readable copy whatever its name, and names it", async () => {
  const vault = await twoProjects();
  await fs.rename(itemFile(vault, "ACME-2.md"), itemFile(vault, "my note.md"));
  await refuses(
    vault,
    () => vault.renameProject("ACME", "NEW"),
    /^items\/my note\.md: it declares key: ACME-2, /m,
  );
});

test("a rename reports the unreadable files that may still hold an old key", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "OPS-7.md"), "---\nkey: OPS-7\ndependsOn: [ACME-3\n---\n");
  await fs.writeFile(itemFile(vault, "OPS-8.md"), BROKEN);
  await fs.writeFile(itemFile(vault, "Copy of ACME-2.md"), BROKEN);
  let files: string[] = [];
  await vault.renameProject("ACME", "NEW", { onPassedOver: (f) => (files = f) });
  assert.deepEqual(files.map((line) => line.split(":")[0]).sort(), [
    "items/Copy of ACME-2.md",
    "items/OPS-7.md",
  ]);
});

// ------------------------------------------------------ from the review of it

/** Run `then` just after the first read of `name`, which is the one under the lock. */
function afterFirstRead(t: TestContext, vault: Vault, name: string, then: () => Promise<void>): void {
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  let done = false;
  const mocked = mock.method(fs, "readFile", async (...args: unknown[]) => {
    const result = await real(...args);
    if (String(args[0]) === itemFile(vault, name) && !done) {
      done = true;
      await then();
    }
    return result;
  });
  t.after(() => mocked.mock.restore());
}

const names = (files: string[] | undefined) => files?.map((line) => line.split(":")[0]).sort();

test("a child in another project that shows no whole frontmatter is named, by a move and a rename", async () => {
  const shapes: Array<[string, (text: string) => string | Buffer]> = [
    ["UTF-16", (text) => Buffer.from("\uFEFF" + text, "utf16le")],
    ["empty", () => ""],
    ["NULs", (text) => Buffer.alloc(text.length)],
    ["cut off", (text) => text.slice(0, text.indexOf("parent:"))],
  ];
  for (const [shape, change] of shapes) {
    for (const op of ["move", "rename"]) {
      const vault = await twoProjects();
      await vault.createItem({ project: "OPS", summary: "Child", parent: "ACME-1" });
      const file = itemFile(vault, "OPS-2.md");
      await fs.writeFile(file, change(await fs.readFile(file, "utf8")));
      let files: string[] | undefined;
      if (op === "move") files = (await vault.moveItemsToProject("ACME-1", "OPS")).passedOver;
      else await vault.renameProject("ACME", "NEW", { onPassedOver: (f) => (files = f) });
      assert.deepEqual(names(files), ["items/OPS-2.md"], `${op}, ${shape}`);
    }
  }
});

test("a child in another project whose parent is malformed is named", async () => {
  const vault = await twoProjects();
  await vault.createItem({ project: "OPS", summary: "Child", parent: "ACME-1" });
  await edit(vault, "OPS-2.md", "parent: ACME-1", "parent: the epic");
  const { passedOver } = await vault.moveItemsToProject("ACME-1", "OPS");
  assert.deepEqual(names(passedOver), ["items/OPS-2.md"]);
});

test("a child in another project with broken YAML and no clear parent is named", async () => {
  const shapes: Array<[string, string[]?]> = [
    ["parent: ACME_1"],
    ["parent: the epic"],
    ["  parent: ACME_1"],
    ["parent:\n  ACME_1"],
    ["type: subtask"],
    ["parent:\n- ACME_1"],
    ["parent ACME_1"],
    // These say there is no parent, or another one.
    ["parent:", []],
    ["parent: # none", []],
    ["parent: OPS-1", []],
    ["parent OPS-1", []],
    ["parent:\nlabels:\n- ACME_1", []],
  ];
  for (const [line, expected = ["items/OPS-2.md"]] of shapes) {
    for (const op of ["move", "rename"]) {
      const vault = await twoProjects();
      await fs.writeFile(itemFile(vault, "OPS-2.md"), `---\nkey: OPS-2\n${line}\nlabels: [is not valid\n---\n`);
      let files: string[] | undefined;
      if (op === "move") files = (await vault.moveItemsToProject("ACME-1", "OPS")).passedOver;
      else await vault.renameProject("ACME", "NEW", { onPassedOver: (f) => (files = f) });
      assert.deepEqual(names(files) ?? [], expected, `${op}, ${line}`);
    }
  }
});

test("undoing a re-key leaves a file edited after the re-key wrote it, and names it", async (t) => {
  for (const op of ["move", "rename"]) {
    const created = op === "move" ? "OPS-2.md" : "NEW-1.md";
    for (const edited of ["OPS-1.md", created]) {
      const vault = await twoProjects();
      await vault.updateItem("OPS-1", { dependsOn: ["ACME-1"] });
      const before = await filesOf(vault);
      // The re-key removes ACME-1.md once every new file is written. Edit one of
      // those then, and ACME-2.md, whose edit is what stops the re-key.
      const real = fs.rm.bind(fs) as (...args: unknown[]) => Promise<void>;
      let done = false;
      mock.method(fs, "rm", async (...args: unknown[]) => {
        await real(...args);
        if (String(args[0]) !== itemFile(vault, "ACME-1.md") || done) return;
        done = true;
        await edit(vault, edited, "status: todo", "status: blocked");
        await edit(vault, "ACME-2.md", "status: todo", "status: blocked");
      });
      await assert.rejects(
        op === "move" ? vault.moveItemsToProject("ACME-1", "OPS") : vault.renameProject("ACME", "NEW"),
        (err: Error) => {
          assert.match(err.message, /items\/ACME-2\.md was changed by something else/);
          const advice =
            edited === "OPS-1.md"
              ? "so it still names the new keys"
              : "so it is a second copy of ACME-1 that may name keys that do not exist: copy the edit into items/ACME-1.md, then delete this copy";
          assert.ok(
            err.message.includes(`check these by hand: items/${edited} was edited meanwhile and left as it is, ${advice}`),
            err.message,
          );
          return true;
        },
      );
      mock.restoreAll();

      const after = await filesOf(vault);
      assert.match(after[path.join("items", edited)], /status: blocked/, `${op}, ${edited}`);
      assert.match(after[path.join("items", "ACME-2.md")], /status: blocked/);
      for (const name of ["ACME-1.md", "ACME-3.md"]) {
        assert.equal(after[path.join("items", name)], before[path.join("items", name)]);
      }
      // The project of a new file that stays is kept with it.
      assert.equal(path.join("projects", "NEW.md") in after, edited === "NEW-1.md");
    }
  }
});

test("a file is not placed by something that only looks like a key or a project", async (t) => {
  const item = (fields: string) => `---\n${fields}\nsummary: Lost\n---\n`;
  const cases: Array<[string, string, boolean?]> = [
    ["my note.md", item("key: ACME_9")],
    ["my note.md", item("key: ACME_9\nthis: [is not valid")],
    ["my note.md", item("key: TBD\nproject: Acme Corp")],
    ["my note.md", item("key: TBD\nproject: Acme Corp\nthis: [is not valid")],
    ["my note.md", item('key: ""')],
    ["my note.md", item("key: GONE-4")],
    ["Backup-2 of ACME-2.md", BROKEN],
    ["Backup-2 of ACME-2.md", BROKEN, true],
  ];
  for (const [name, text, unopenable] of cases) {
    const vault = await twoProjects();
    await fs.writeFile(itemFile(vault, name), text);
    const stop = unopenable ? deny(t, vault, name) : () => {};
    const { passedOver } = await vault.deleteProject("ACME", { cascade: true });
    stop();
    assert.deepEqual(names(passedOver), [`items/${name}`], text);
  }

  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "my note.md"), item("key: ACME_9"));
  let files: string[] | undefined;
  await vault.renameProject("ACME", "NEW", { onPassedOver: (f) => (files = f) });
  assert.deepEqual(names(files), ["items/my note.md"]);
});

test("a move and a rename refuse rather than write a copy's text over a file that cannot be read", async () => {
  const vault = await twoProjects();
  await vault.updateItem("OPS-1", { dependsOn: ["ACME-1"] });
  await fs.copyFile(itemFile(vault, "OPS-1.md"), itemFile(vault, "Copy of OPS-1.md"));
  await fs.writeFile(itemFile(vault, "OPS-1.md"), BROKEN);
  const expected = [
    /^items\/Copy of OPS-1\.md: it declares key: OPS-1, and items\/OPS-1\.md is named for it, so keep only one$/m,
    /^items\/OPS-1\.md: Frontmatter is not valid YAML/m,
  ];
  await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), ...expected);
  await refuses(vault, () => vault.renameProject("ACME", "NEW"), ...expected);
  // Nothing in OPS-1 refers to this one.
  await vault.moveItemsToProject("ACME-3", "OPS");
});

test("a hand edit made after the locked read is kept, and the re-key undone", async (t) => {
  for (const name of ["ACME-2.md", "OPS-1.md"]) {
    for (const op of ["move", "rename"]) {
      const vault = await twoProjects();
      await vault.updateItem("OPS-1", { dependsOn: ["ACME-1"] });
      const before = await filesOf(vault);
      afterFirstRead(t, vault, name, () => edit(vault, name, "status: todo", "status: blocked"));
      await assert.rejects(
        op === "move" ? vault.moveItemsToProject("ACME-1", "OPS") : vault.renameProject("ACME", "NEW"),
        new RegExp(`items/${name} was changed by something else.*Try again`),
      );
      const key = path.join("items", name);
      const after = await filesOf(vault);
      assert.match(after[key], /status: blocked/);
      // Only the edit, and a move's reserved numbers, differ.
      for (const files of [before, after]) for (const k of [key, ".counters.json"]) delete files[k];
      assert.deepEqual(after, before);
      mock.restoreAll();

      if (op === "move") await vault.moveItemsToProject("ACME-1", "OPS");
      else await vault.renameProject("ACME", "NEW");
    }
  }
});

test("a rename refuses for an item file that appeared after the locked read", async (t) => {
  const vault = await twoProjects();
  afterFirstRead(t, vault, "ACME-2.md", () => fs.writeFile(itemFile(vault, "ACME-9.md"), BROKEN));
  await assert.rejects(vault.renameProject("ACME", "NEW"), /^items\/ACME-9\.md: it appeared just now/m);
});

test("a move refuses while a healthy file that refers to the item failed to open for a moment", async (t) => {
  const vault = await twoProjects();
  await vault.updateItem("OPS-1", { dependsOn: ["ACME-1"] });
  const before = await filesOf(vault);
  deny(t, vault, "OPS-1.md", 1);
  await assert.rejects(vault.moveItemsToProject("ACME-1", "OPS"), /^items\/OPS-1\.md: .*so try again$/m);
  assert.deepEqual(await filesOf(vault), before);
});

test("a plain-text file named for the project is refused by name, with one short reason", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "ACME-notes.md"), "Just some notes\n");
  const line = /^items\/ACME-notes\.md: it has no frontmatter that can be read$/m;
  await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), line);
  await refuses(vault, () => vault.deleteProject("ACME", { cascade: true }), line);
});

// ------------------------------------------------------------------ TV-125

const rekeys: Array<[string, (vault: Vault) => Promise<unknown>]> = [
  ["move", (vault) => vault.moveItemsToProject("ACME-1", "OPS", { parent: null })],
  ["rename", (vault) => vault.renameProject("ACME", "NEW")],
];

test("a move and a rename refuse while a second file for another item names an old key", async () => {
  const references: Array<[string, string]> = [
    ["type: task", "type: task\nparent: ACME-1"],
    ["type: task", "type: task\ndependsOn: [ACME-1]"],
    ["type: task", "type: task\nlinks:\n  - type: item\n    target: ACME-1\n    addedAt: 2026-01-01T00:00:00.000Z"],
  ];
  for (const [what, rekey] of rekeys) {
    for (const [from, to] of references) {
      // The index has the last in folder order, so each of the two is the unused one once.
      for (const [unused, used] of [["OPS-1.md", "ZZZ.md"], ["Copy of OPS-1.md", "OPS-1.md"]]) {
        const vault = await twoProjects();
        const copy = unused === "OPS-1.md" ? used : unused;
        await fs.copyFile(itemFile(vault, "OPS-1.md"), itemFile(vault, copy));
        await edit(vault, unused, from, to);
        await refuses(
          vault,
          () => rekey(vault),
          new RegExp(`^items/${unused}: it refers to ACME-1, and declares key: OPS-1 as items/${used} does`, "m"),
          /1 file\(s\)/,
        );
        await fs.rm(itemFile(vault, unused));
        await rekey(vault);
        assert.ok(!(await fs.readFile(itemFile(vault, used), "utf8")).includes("ACME-"), `${what}, ${to}`);
      }
    }
  }
});

test("a second file that names no old key does not stop a move or a rename", async () => {
  for (const [, rekey] of rekeys) {
    const vault = await twoProjects();
    await fs.copyFile(itemFile(vault, "OPS-1.md"), itemFile(vault, "Copy of OPS-1.md"));
    await rekey(vault);
  }
});

test("a parent line counts under a blank line or a conflict marker", async () => {
  for (const top of ["\n", "\r\n  \n", "<<<<<<< HEAD\n", "\uFEFF\n<<<<<<< HEAD\r\n"]) {
    const vault = await twoProjects();
    await fs.writeFile(itemFile(vault, "OPS-7.md"), `${top}---\nkey: OPS-7\nparent: ACME-1\n---\n`);
    await refuses(vault, () => vault.moveItemsToProject("ACME-1", "OPS"), /^items\/OPS-7\.md: /m);
    const { passedOver } = await vault.moveItemsToProject("ACME-3", "OPS");
    assert.deepEqual(names(passedOver), ["items/OPS-7.md"]);
  }
});

test("a README without frontmatter is not named, and one that starts with a fence or is empty is", async () => {
  for (const [text, expected] of [
    ["# Items\n\nOne file each.\n\n---\n\nThe end.\n", undefined],
    ["---\nkey: ACME_9\n---\n", ["items/README.md"]],
    [BROKEN, ["items/README.md"]],
    ["---\nkey: ACME_9\nparent:\n  ACME-1\n", ["items/README.md"]],
    ["\uFEFF---\nnever closed\n", ["items/README.md"]],
    ["\n---\nkey: ACME_9\n", ["items/README.md"]],
    ["", ["items/README.md"]],
  ] as const) {
    const vault = await twoProjects();
    await fs.writeFile(itemFile(vault, "README.md"), text);
    assert.deepEqual(names((await vault.moveItemsToProject("ACME-3", "OPS")).passedOver), expected);
    let files: string[] | undefined;
    await vault.renameProject("ACME", "NEW", { onPassedOver: (f) => (files = f) });
    assert.deepEqual(names(files), expected);
    assert.deepEqual(names((await vault.deleteProject("NEW", { cascade: true })).passedOver), expected);
  }
});

test("a file whose key is malformed is named with that one problem", async () => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "my note.md"), "---\nkey: ACME_9\n---\n");
  const { passedOver } = await vault.moveItemsToProject("ACME-3", "OPS");
  assert.equal(passedOver?.length, 1);
  assert.match(passedOver[0], /^items\/my note\.md: key: Item keys look like ACME-42, and \d more problem\(s\)$/);
});

// ------------------------------------------------------------------ TV-131

test("a file without a key is said to have none", async () => {
  for (const top of ["", "key:\n"]) {
    const vault = await twoProjects();
    await fs.writeFile(itemFile(vault, "my note.md"), `---\n${top}summary: No key\n---\n`);
    const { passedOver } = await vault.moveItemsToProject("ACME-3", "OPS");
    assert.match(passedOver?.[0] ?? "", /^items\/my note\.md: it has no key, and \d+ more problem\(s\)$/);
  }
});

test("a refusal for a readable second file says what to do with it, and that works", async () => {
  for (const op of ["move", "rename", "delete"]) {
    const run = (vault: Vault) =>
      op === "move"
        ? vault.moveItemsToProject("ACME-1", "OPS")
        : op === "rename"
          ? vault.renameProject("ACME", "NEW")
          : vault.deleteProject("ACME", { cascade: true });

    // Two files for the key: under any name both still have it.
    let vault = await twoProjects();
    const own = itemFile(vault, "ACME-1.md");
    await fs.copyFile(own, itemFile(vault, "Copy of ACME-1.md"));
    const both = /^items\/Copy of ACME-1\.md: it declares key: ACME-1, as items\/ACME-1\.md does, so keep only one$/m;
    await refuses(vault, () => run(vault), both, /Fix each one, or move it out of items\/, first/);
    await fs.rename(itemFile(vault, "Copy of ACME-1.md"), itemFile(vault, "Old.md"));
    await refuses(vault, () => run(vault), /^items\/Old\.md: .* so keep only one$/m);
    await fs.rm(itemFile(vault, "Old.md"));
    await run(vault);

    // Only one, under the wrong name.
    vault = await twoProjects();
    await fs.rename(itemFile(vault, "ACME-1.md"), itemFile(vault, "Copy of ACME-1.md"));
    await refuses(vault, () => run(vault), /^items\/Copy of ACME-1\.md: it declares key: ACME-1, so correct the key, or rename it to ACME-1\.md$/m);
    await fs.rename(itemFile(vault, "Copy of ACME-1.md"), itemFile(vault, "ACME-1.md"));
    await run(vault);

    // That name is taken by a file for another item.
    vault = await twoProjects();
    await fs.copyFile(itemFile(vault, "ACME-1.md"), itemFile(vault, "Copy of ACME-1.md"));
    await edit(vault, "ACME-1.md", "key: ACME-1", "key: ACME-9");
    await refuses(vault, () => run(vault), /^items\/Copy of ACME-1\.md: .* rename it to ACME-1\.md once items\/ACME-1\.md has been moved out of items\/$/m);
    await fs.rename(itemFile(vault, "ACME-1.md"), itemFile(vault, "ACME-9.md"));
    await fs.rename(itemFile(vault, "Copy of ACME-1.md"), itemFile(vault, "ACME-1.md"));
    await run(vault);
  }
});

test("a re-key says when the name a file should have is taken, so that following it loses no text", async () => {
  for (const [, rekey] of rekeys) {
    // OPS-1 refers to the item, and is read from a file with another name.
    const vault = await twoProjects();
    await edit(vault, "OPS-1.md", "type: task", "type: task\ndependsOn: [ACME-1]");
    await fs.copyFile(itemFile(vault, "OPS-1.md"), itemFile(vault, "ZZZ.md"));
    await refuses(vault, () => rekey(vault), /^items\/ZZZ\.md: it declares key: OPS-1, as items\/OPS-1\.md does, so keep only one$/m);

    // OPS-1.md is another item's.
    await edit(vault, "OPS-1.md", "key: OPS-1", "key: OPS-9");
    await edit(vault, "OPS-1.md", "dependsOn: [ACME-1]", "dependsOn: []");
    await refuses(vault, () => rekey(vault), /^items\/ZZZ\.md: .* rename it to OPS-1\.md once items\/OPS-1\.md has been moved out of items\/$/m);
    await fs.rename(itemFile(vault, "OPS-1.md"), path.join(vault.root, "aside.md"));
    await fs.rename(itemFile(vault, "ZZZ.md"), itemFile(vault, "OPS-1.md"));
    await fs.rename(path.join(vault.root, "aside.md"), itemFile(vault, "OPS-9.md"));
    await rekey(vault);
    assert.deepEqual([vault.hasItem("OPS-1"), vault.hasItem("OPS-9")], [true, true]);
  }
});

// --------------------------------------------------------------------- MCP

test("the MCP tools pass on what was passed over", async (t) => {
  const vault = await twoProjects();
  await fs.writeFile(itemFile(vault, "my note.md"), BROKEN);
  const client = new Client({ name: "passed-over-test", version: "0" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        createRequire(import.meta.url).resolve("tsx/cli"),
        fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url)),
      ],
      env: { ...process.env, VAULT_DIR: vault.root } as Record<string, string>,
      stderr: "ignore",
    }),
  );
  for (const [name, args] of [
    ["vault_move_item_to_project", { key: "ACME-3", targetProject: "OPS" }],
    ["vault_rename_project", { from: "ACME", to: "NEW" }],
    ["vault_delete_project", { key: "OPS", cascade: true }],
  ] as const) {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: { passedOver?: string[] };
      content: Array<{ text: string }>;
    };
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.match(result.structuredContent?.passedOver?.[0] ?? "", /^items\/my note\.md: ./, name);
  }
});
