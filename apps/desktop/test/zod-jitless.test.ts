/**
 * The renderer's zod setting (TV-88). Node allows eval, so without `jitless`
 * zod's probe would succeed here and `allowsEval` would read true; reading
 * false is what shows the probe never ran, which in the renderer is what keeps
 * the CSP from reporting it.
 */
// First, as in main.tsx, so nothing below can parse before it runs.
import "../src/renderer/src/zod-jitless";

import assert from "node:assert/strict";
import { test } from "node:test";
import { CommentSchema } from "todo-vault";
import { config } from "zod";
import { util } from "zod/v4/core";

test("importing the module sets zod jitless", () => {
  assert.equal(config().jitless, true);
});

test("zod skips its eval probe, so a strict CSP has nothing to report", () => {
  assert.equal(util.allowsEval.value, false);
});

test("the core's schemas still parse jitless", () => {
  const ok = CommentSchema.safeParse({ author: "a", at: "2026-12-16T00:00:00.000Z", body: "b" });
  assert.equal(ok.success, true);
  const bad = CommentSchema.safeParse({ author: "a", at: "2026-12-16T00:00:00.000Z", body: "" });
  assert.equal(bad.success, false, "an empty body is still refused");
});
