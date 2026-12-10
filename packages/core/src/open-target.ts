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
 * A path is read twice, because the same string names different files on
 * different platforms, and a host does not know which platform will act on
 * it (TV-64). It is refused if either reading names an executable:
 *
 * - The Windows reading, as `path.win32.resolve` does: both `/` and `\`
 *   separate segments, and `.` and `..` segments are resolved before the last
 *   one is taken, with no `..` climbing above a UNC path's `\\server\share`.
 *   It is stricter than the desktop's `path.extname` check in
 *   one respect: trailing dots and spaces are dropped before the extension is
 *   taken, because Windows drops them when it opens the file — `evil.exe.`
 *   runs `evil.exe`, while `extname` reports its extension as `"."`.
 *   Before that, an NTFS stream suffix is dropped from the last segment
 *   (TV-71): `evil.exe::$DATA` and `evil.exe:stream` are streams of
 *   `evil.exe`, and the first names the file itself, so they are read, and
 *   refused, as `evil.exe`. See `withoutStream`.
 * - The POSIX reading, as `path.posix.resolve` does on macOS and Linux: only
 *   `/` separates segments, and `\` is an ordinary character, so
 *   `/Users/u/x\.jar` is a file named `x\.jar`, a `.jar`. Trailing dots and
 *   spaces are kept, since POSIX keeps them in the name.
 *
 * The refusal names the segment from the reading that refused, the Windows
 * one when both do.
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

  const windowsName = withoutStream(windowsBaseName(target.value));
  const windowsExt = extensionOf(windowsName.replace(/[. ]+$/, ""));
  if (EXECUTABLE_EXTENSIONS.has(windowsExt)) return refuseExecutable(windowsName, windowsExt);

  const posixName = baseName([], target.value, POSIX_SEPARATOR);
  const posixExt = extensionOf(posixName);
  if (EXECUTABLE_EXTENSIONS.has(posixExt)) return refuseExecutable(posixName, posixExt);

  return { allowed: true };
}

const WINDOWS_SEPARATORS = /[\\/]/;
const POSIX_SEPARATOR = "/";

function refuseExecutable(name: string, ext: string): OpenDecision {
  return {
    allowed: false,
    reason: `Refusing to open ${name} — a ${ext} file would run rather than open`,
  };
}

/**
 * A UNC root as `path.win32.resolve` matches one: two separators of either
 * kind, a server, one or more separators, and a share. `\\srv\share`,
 * `//srv/share` and `\/srv\share` all match; `\\\srv\share` does not, since
 * its server would be empty, and neither does `\\srv` with no share.
 */
const UNC_ROOT = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/;

/**
 * The Windows reading's last segment: `baseName` with both separators, and
 * with a UNC path's server and share held as a root that `..` cannot pop.
 *
 * Windows never climbs above `\\server\share`, so `\\srv\evil.exe\..` is the
 * share root, named `evil.exe`, and `path.basename` of it names the share.
 * Letting `..` pop the share would name less than the desktop checks, and
 * allow what it refuses (TV-65). A share named `.` or `..` is kept as written,
 * as `path.win32.resolve` keeps it.
 *
 * `\\.\` and `\\?\` are device roots, not UNC ones: there the root is the
 * `.` or `?` alone, and `..` may pop what follows it, as it does in Node.
 */
function windowsBaseName(value: string): string {
  const unc = UNC_ROOT.exec(value);
  if (unc !== null && unc[1] !== "." && unc[1] !== "?") {
    return baseName([unc[1]!, unc[2]!], value.slice(unc[0].length), WINDOWS_SEPARATORS);
  }
  return baseName([], value, WINDOWS_SEPARATORS);
}

/**
 * The last segment of the path once it is resolved — what the desktop's
 * `path.basename(path.resolve(value))` names — without `node:path`, so this
 * module stays a leaf.
 *
 * `root` is the segments `value` hangs from, which no `..` pops: a UNC
 * path's server and share, with `value` the rest of the path after them.
 * `separator` splits segments: both `/` and `\` for the Windows reading, `/`
 * alone for the POSIX one. Empty and `.` segments are dropped and each `..`
 * pops the one before it, down to the root, the normalisation `path.resolve`
 * does. Taking the last segment as written instead would let
 * `C:\a\evil.exe\.` or `C:\a\evil.exe\sub\..` through while the desktop
 * refuses them both.
 *
 * Deliberately "" — and so allowed — when nothing is left: an empty value, or
 * a relative path whose `..` climbs past its start. The desktop resolves those
 * against its working directory and checks the launch folder's name instead,
 * but a host never opens an empty path, and the working directory is not
 * something a link target chooses. A drive letter, which Windows also keeps
 * as a root, is popped like any other segment. That changes no verdict:
 * every segment after it is kept or popped as it would be anyway, and `C:`
 * itself has no extension.
 */
function baseName(root: readonly string[], value: string, separator: RegExp | string): string {
  const segments = [...root];
  for (const segment of value.split(separator)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > root.length) segments.pop();
    } else segments.push(segment);
  }
  return segments[segments.length - 1] ?? "";
}

/**
 * The Windows reading's file name with any NTFS stream suffix dropped:
 * `evil.exe::$DATA`, `evil.exe:$DATA` and `evil.exe:stream` all become
 * `evil.exe`. Windows allows no `:` in a file name, so everything from the
 * first one on is a stream name and type, and the file is what precedes it.
 *
 * A leading drive letter is dropped first, so `C:` is not taken for a file
 * named `C` with a stream: `C:evil.exe`, a path relative to drive C's working
 * directory, names `evil.exe`, as `path.win32.resolve` reads it, and a bare
 * `C:` left as the last segment by `..` becomes "", which has no extension.
 * That also reads a one-letter file's stream, `a:evil.exe`, as `evil.exe`
 * and refuses it: the stricter reading, kept because it can only refuse more.
 *
 * The POSIX reading does not call this. There `:` is an ordinary character.
 */
function withoutStream(name: string): string {
  const file = name.replace(/^[A-Za-z]:/, "");
  const colon = file.indexOf(":");
  return colon === -1 ? file : file.slice(0, colon);
}

/**
 * The lower-cased extension of a file name, by `path.extname`'s rules: from
 * the last dot, and none for a name whose only dot leads it (`.js` is a
 * dotfile, not a script). The Windows reading strips trailing dots and spaces
 * before calling this; the POSIX reading does not.
 */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}
