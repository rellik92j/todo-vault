/**
 * Turn off zod's JIT before anything in the renderer parses (TV-88).
 *
 * The first object schema zod parses calls `allowsEval`, which probes with
 * `new Function("")` inside a try/catch. The renderer's CSP has no
 * 'unsafe-eval', so the probe throws and zod falls back to its interpreted
 * path, as intended, but Chromium still reports a `securitypolicyviolation`
 * for it. That one known violation would hide any real one behind it.
 * `jitless` makes zod skip the probe; the interpreted path is the one it was
 * already taking, so parsing is unchanged.
 *
 * zod keeps this setting on `globalThis`, so it reaches the copy that the
 * `todo-vault` subpaths bundle in, whichever copy this import resolves to.
 * main.tsx imports this module first, ahead of anything that could parse.
 */
import { config } from "zod";

config({ jitless: true });
