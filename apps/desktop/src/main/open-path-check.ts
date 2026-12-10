import path from "node:path";

import { classifyOpen } from "todo-vault/open-target";

/**
 * Why a `file` or `folder` link may not be opened, or null when it may.
 *
 * Core's `classifyOpen` reads the link as written. What `shell.openPath` is
 * handed is `path.resolve` of it, which can name something else: on posix a
 * `\` is a filename character, so `evil.jar/\/..` resolves to `evil.jar`;
 * an empty or climb-past-start path resolves to the launch folder; and on
 * Windows `..` stops at a UNC share's root. So both strings are checked, and
 * a refusal of either one refuses the open (TV-56). The written value is
 * asked first, so its reason is the one shown when both refuse.
 *
 * `resolve` is a parameter only so a test can take the other platform's
 * reading; the app always passes its own `path.resolve`.
 */
export function openPathRefusal(
  kind: "file" | "folder",
  value: string,
  resolve: (p: string) => string = path.resolve,
): string | null {
  return firstRefusal(kind, [value, resolve(value)]);
}

/**
 * Why an attachment may not be opened, or null when it may.
 *
 * Containment in the vault (checked by the caller, which holds the root) says
 * where the file is, not what opening it does: `shell.openPath` runs a `.exe`,
 * `.bat` or `.lnk` wherever it sits. Attachments reach a vault through the MCP
 * server and sync as well as this UI, so they get the `file` rule and its
 * message too (TV-60). Both the name as written and the path the vault
 * resolved it to are asked, as for a file link; the written name first.
 */
export function openAttachmentRefusal(value: string, resolved: string): string | null {
  return firstRefusal("file", [value, resolved]);
}

function firstRefusal(kind: "file" | "folder", candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    const decision = classifyOpen({ kind, value: candidate });
    if (!decision.allowed) return decision.reason;
  }
  return null;
}
