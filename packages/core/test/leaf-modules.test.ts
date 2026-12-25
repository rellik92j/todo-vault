import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * The subpath modules a renderer, a webview or a CommonJS bundle imports on
 * its own. Each must stay a leaf: nothing at runtime but `./constants.js`,
 * which itself imports nothing. One stray import of vault.ts or schema.ts
 * would drag in node:fs, node:child_process and zod, and the desktop's
 * sandboxed renderer — or SessionsAI's embed — would stop bundling.
 *
 * The rule used to live only in each file's comments. This makes it fail a
 * build instead (TV-55).
 */
const LEAVES = [
  "constants",
  "recurrence",
  "link-target",
  "ordering",
  "item-form",
  "link-rows",
  "open-target",
  "handoff",
  "description",
  "description-editor",
];

/** Every import/export-from statement in a source file, with its specifier. */
function moduleStatements(source: string): Array<{ statement: string; specifier: string }> {
  const found: Array<{ statement: string; specifier: string }> = [];
  const pattern = /^(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm;
  for (const match of source.matchAll(pattern)) {
    found.push({ statement: match[0], specifier: match[1] ?? match[2] });
  }
  return found;
}

function runtimeImports(name: string): string[] {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bimport\s*\(/, `${name}.ts uses a dynamic import`);
  assert.doesNotMatch(source, /\brequire\s*\(/, `${name}.ts uses require`);
  return moduleStatements(source)
    .filter(({ statement }) => !/^(?:import|export)\s+type\b/.test(statement))
    .map(({ specifier }) => specifier);
}

test("constants.ts imports nothing at all, not even a type", () => {
  const source = readFileSync(new URL("../src/constants.ts", import.meta.url), "utf8");
  assert.deepEqual(moduleStatements(source), []);
});

test("description.ts imports nothing at all, not even a type", () => {
  const source = readFileSync(new URL("../src/description.ts", import.meta.url), "utf8");
  assert.deepEqual(moduleStatements(source), []);
});

for (const name of LEAVES) {
  test(`${name}.ts has no runtime import but ./constants.js`, () => {
    const outside = runtimeImports(name).filter((specifier) => specifier !== "./constants.js");
    assert.deepEqual(outside, [], `${name}.ts imports ${outside.join(", ")} at runtime`);
  });
}

test("every leaf is a package subpath", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    exports: Record<string, { types: string; default: string }>;
  };
  for (const name of LEAVES) {
    assert.deepEqual(
      manifest.exports[`./${name}`],
      { types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` },
      `todo-vault/${name}`,
    );
  }
});
