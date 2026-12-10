/**
 * Whether a link target may be opened, decided from the string alone.
 *
 * Link targets reach a host from hand-edited frontmatter and the MCP server,
 * not just from its own UI, so opening one unchecked is a local-code-execution
 * vector rather than a UX nicety: a `file:`, `javascript:`, `ms-msdt:` or
 * `search-ms:` URL handed to the OS, or a `.exe` handed to something like
 * Electron's `shell.openPath`, which runs a file rather than opening it.
 *
 * Moved from the desktop main process (TV-55) and wrapped in one function so a
 * second host — SessionsAI — never re-implements the check. A leaf, exposed as
 * `todo-vault/open-target`: it imports nothing, and uses no `node:path`, so it
 * runs in a renderer, in Node, or in a CommonJS bundle alike.
 *
 * Attachments are deliberately not classified here. Their guard is that the
 * resolved path stays inside the vault, which needs the vault's root and so
 * belongs to the host that holds it.
 */

/**
 * Schemes an `external` target may have. Everything else is refused, because
 * the OS hands most other schemes to a registered handler that can run code.
 */
export const ALLOWED_EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/**
 * Extensions a `file` or `folder` target may not have, compared lower-cased.
 * Opening one of these runs it.
 */
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".exe", ".bat", ".cmd", ".com", ".scr", ".msi", ".ps1", ".vbs", ".js", ".jar", ".lnk", ".url", ".reg",
]);

/** What a host is about to open: a URL, or a path outside the vault. */
export interface OpenTarget {
  kind: "external" | "file" | "folder";
  value: string;
}

/** The verdict. A refusal carries a sentence written for a person. */
export type OpenDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Whether `target` may be opened, and if not, why.
 *
 * The refusal messages are the desktop's own, word for word, so a host that
 * switches to this function changes no text a person sees.
 *
 * The extension check reads the path as Windows does, on every platform: both
 * `/` and `\` separate segments, and trailing separators are ignored. It is
 * stricter than the desktop's `path.extname` check in one respect: trailing
 * dots and spaces are dropped before the extension is taken, because Windows
 * drops them when it opens the file — `evil.exe.` runs `evil.exe`, while
 * `extname` reports its extension as `"."`.
 */
export function classifyOpen(target: OpenTarget): OpenDecision {
  if (target.kind === "external") {
    let scheme: string;
    try {
      scheme = new URL(target.value).protocol;
    } catch {
      return { allowed: false, reason: `${target.value} is not a valid URL` };
    }
    if (!ALLOWED_EXTERNAL_SCHEMES.has(scheme)) {
      return { allowed: false, reason: `Refusing to open a ${scheme} link` };
    }
    return { allowed: true };
  }

  const name = baseName(target.value);
  const ext = extensionOf(name);
  if (EXECUTABLE_EXTENSIONS.has(ext)) {
    return {
      allowed: false,
      reason: `Refusing to open ${name} — a ${ext} file would run rather than open`,
    };
  }
  return { allowed: true };
}

/** The last segment of a path, with either separator, ignoring trailing ones. */
function baseName(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
}

/**
 * The lower-cased extension of a file name, by `path.extname`'s rules — from
 * the last dot, and none for a name whose only dot leads it (`.js` is a
 * dotfile, not a script) — after the trailing dots and spaces Windows ignores.
 */
function extensionOf(name: string): string {
  const effective = name.replace(/[. ]+$/, "");
  const dot = effective.lastIndexOf(".");
  return dot > 0 ? effective.slice(dot).toLowerCase() : "";
}
