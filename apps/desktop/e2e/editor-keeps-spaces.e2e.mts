/**
 * The rich editor without TipTap's injected <style>, driven end to end (TV-44).
 *
 * RichEditor passes `injectCSS: false`, ProseMirror's base rules moved into
 * index.css, and the renderer's style-src dropped 'unsafe-inline'. What could
 * go wrong is quiet: with the base rules missing, the surface falls back to
 * `white-space: normal`, and a run of spaces collapses as you type it. So
 * each editor types one, and the check is on both layers: what the surface
 * shows, and what the file got.
 *
 * The CSP half listens from the very first load. The harness hands over a page
 * that has already loaded, so this adds the listener as an init script and
 * reloads, which is the only way to hear a violation raised at startup.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Vault } from "todo-vault";

import { launchHarness, type Harness } from "./harness.mjs";
import {
  commentEditorSurface,
  commentForm,
  eventually,
  findItemKey,
  openItem,
  readComments,
} from "./drive.mjs";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

/** Runs of two, three and four spaces, so a collapse of any of them shows. */
const SPACED = "one  two   three    four";

describe("the rich editor keeps runs of spaces under the strict CSP", { concurrency: 1 }, () => {
  let harness: Harness;
  let key: string;
  const consoleViolations: string[] = [];

  before(async () => {
    harness = await launchHarness();
    harness.page.on("console", (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text())) consoleViolations.push(msg.text());
    });
    await harness.page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations?.push(`${e.violatedDirective}: ${e.blockedURI || "inline"}`);
      });
    });
    await harness.page.reload();
    await harness.page.locator("table.table tbody tr").first().waitFor({ state: "visible", timeout: 20_000 });

    key = await findItemKey(harness.vaultRoot, "Agree the target reporting schema");
    await openItem(harness.page, key);
  });

  after(async () => {
    await harness.close();
  });

  test("the page's style-src allows no inline styles", async () => {
    const policy = await harness.page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute("content");
    assert.ok(policy, "expected a CSP meta tag");
    const styleSrc = policy.split(";").map((d) => d.trim()).find((d) => d.startsWith("style-src"));
    assert.equal(styleSrc, "style-src 'self'");
  });

  test("the description editor keeps the spaces, on screen and on disk", async () => {
    const section = harness.page
      .locator(".detail-section")
      .filter({ has: harness.page.locator("h3", { hasText: "Description" }) });
    await harness.page.getByRole("button", { name: "edit", exact: true }).click();
    const surface = section.locator(".rich-surface[contenteditable]");
    await surface.waitFor({ state: "visible" });

    // TipTap did not inject its own tag, so whatever styles the surface came
    // from index.css.
    assert.equal(await harness.page.locator("style[data-tiptap-style]").count(), 0);
    assert.equal(await surface.evaluate((el) => getComputedStyle(el).whiteSpace), "break-spaces");

    await surface.click();
    await harness.page.keyboard.press("Control+a");
    await surface.pressSequentially(SPACED);

    // innerText reports what is rendered. Under `white-space: normal` the runs
    // would come back collapsed, or as no-break spaces Chromium substitutes to
    // keep them visible; either way not equal to SPACED.
    assert.equal((await surface.innerText()).trim(), SPACED);

    await harness.page.keyboard.press("Control+Enter");
    const description = await eventually(
      "the description on disk after Ctrl+Enter",
      async () => (await Vault.open(harness.vaultRoot)).getItem(key).description,
      (text) => text.trim() === SPACED,
    );
    assert.equal(description.trim(), SPACED);
  });

  test("the comment editor keeps the spaces, on screen and on disk", async () => {
    const surface = commentEditorSurface(harness.page);
    assert.equal(await surface.evaluate((el) => getComputedStyle(el).whiteSpace), "break-spaces");

    await surface.click();
    await surface.pressSequentially(SPACED);
    assert.equal((await surface.innerText()).trim(), SPACED);

    const before = (await readComments(harness.vaultRoot, key)).length;
    await commentForm(harness.page).locator('button[type="submit"]').click();
    const comments = await eventually(
      "the comment on disk after posting",
      () => readComments(harness.vaultRoot, key),
      (list) => list.length === before + 1,
    );
    assert.equal(comments[comments.length - 1]?.body, SPACED);
  });

  test("nothing in those scenarios broke the policy, and an inline style would have", async () => {
    const seen = await harness.page.evaluate(() => window.__cspViolations ?? null);
    assert.ok(seen, "expected the init script's listener to be installed");
    // The one known exception, and not a style: zod's `allowsEval` probes with
    // `new Function("")` in a try/catch, and Chromium reports the refusal even
    // though zod swallows it. TV-88 removes it; drop this filter with it.
    const KNOWN = "script-src: eval";
    assert.deepEqual(seen.filter((v) => v !== KNOWN), [], `CSP violations: ${JSON.stringify(seen)}`);
    assert.deepEqual(
      consoleViolations.filter((m) => !/unsafe-eval/.test(m)),
      [],
      `CSP console messages: ${JSON.stringify(consoleViolations)}`,
    );

    // The positive control for the two empty lists above: the listener hears a
    // violation, and the policy really does refuse an inline <style>.
    await harness.page.evaluate(() => {
      const tag = document.createElement("style");
      tag.textContent = "body { outline: 1px solid red; }";
      document.head.appendChild(tag);
    });
    await eventually(
      "a violation for the deliberately inline <style>",
      () => harness.page.evaluate(() => window.__cspViolations ?? []),
      (list) => list.some((v) => v.startsWith("style-src")),
    );
  });
});
