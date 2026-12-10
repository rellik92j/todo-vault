import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { classifyOpen, EXECUTABLE_EXTENSIONS } from "todo-vault/open-target";

import { openAttachmentRefusal, openPathRefusal } from "../src/main/open-path-check.js";

// openTarget opens path.resolve(value), so a file or folder link is refused
// when either the link as written or that resolved string names an
// executable (TV-56). Each platform's reading is taken explicitly, so these
// run the same on every CI host.

test("a posix path whose \\/.. resolves back onto a .jar is refused", () => {
  assert.equal(path.posix.resolve("/Users/u/Downloads/evil.jar/\\/.."), "/Users/u/Downloads/evil.jar");
  assert.match(
    openPathRefusal("file", "/Users/u/Downloads/evil.jar/\\/..", path.posix.resolve) ?? "",
    /^Refusing to open .* — a \.jar file would run rather than open$/,
  );
});

test("a posix name with a literal backslash before .jar is refused", () => {
  assert.match(
    openPathRefusal("file", "/Users/u/Downloads/x\\.jar", path.posix.resolve) ?? "",
    / — a \.jar file would run rather than open$/,
  );
});

test("a UNC path whose .. stops at the share root is refused by its resolved form", () => {
  const value = "\\\\srv\\evil.exe\\..";
  // Windows cannot climb out of a share, so this resolves to the share itself.
  assert.equal(path.win32.resolve(value), "\\\\srv\\evil.exe\\");
  // Core's own Windows reading keeps the share root too (TV-65), so the link
  // as written and its resolved form are both refused, with one message.
  assert.deepEqual(classifyOpen({ kind: "file", value }), {
    allowed: false,
    reason: "Refusing to open evil.exe — a .exe file would run rather than open",
  });
  assert.equal(
    openPathRefusal("file", value, path.win32.resolve),
    "Refusing to open evil.exe — a .exe file would run rather than open",
  );
});

test("an empty path is checked as the folder it resolves to", () => {
  assert.equal(
    openPathRefusal("folder", "", () => "/home/u/run.bat"),
    "Refusing to open run.bat — a .bat file would run rather than open",
  );
  assert.equal(openPathRefusal("folder", "", () => "/home/u/projects"), null);
});

test("the link as written is still checked, so the trailing-dot refusal stands", () => {
  assert.equal(
    openPathRefusal("file", "C:\\a\\evil.exe.", path.win32.resolve),
    "Refusing to open evil.exe. — a .exe file would run rather than open",
  );
});

test("an ordinary document passes on both platforms", () => {
  assert.equal(openPathRefusal("file", "C:\\docs\\notes.txt", path.win32.resolve), null);
  assert.equal(openPathRefusal("file", "/home/u/docs/notes.txt", path.posix.resolve), null);
  assert.equal(openPathRefusal("folder", "/home/u/docs", path.posix.resolve), null);
});

// Attachments are checked by the same rule as file links once they are known
// to be inside the vault, since openPath would run an executable attachment
// (TV-60).

test("every refused extension is refused as an attachment, with the file link's message", () => {
  for (const ext of EXECUTABLE_EXTENSIONS) {
    const name = `payload${ext.toUpperCase()}`;
    const resolved = `C:\\vault\\attachments\\TV-1\\${name}`;
    const asAttachment = openAttachmentRefusal(name, resolved);
    assert.ok(asAttachment, `${ext} attachment was allowed`);
    assert.equal(asAttachment, openPathRefusal("file", `D:\\elsewhere\\${name}`, path.win32.resolve));
  }
});

test("an attachment's trailing-dot name is refused as written", () => {
  assert.equal(
    openAttachmentRefusal("evil.exe.", "/vault/attachments/TV-1/evil.exe."),
    "Refusing to open evil.exe. — a .exe file would run rather than open",
  );
});

test("an attachment is refused by its resolved path when its written name hides the executable", () => {
  // The vault resolves the name; what it resolved to is what openPath runs.
  assert.equal(
    openAttachmentRefusal("notes", "/vault/attachments/TV-1/run.bat"),
    "Refusing to open run.bat — a .bat file would run rather than open",
  );
});

test("an ordinary attachment passes", () => {
  assert.equal(openAttachmentRefusal("report.pdf", "C:\\vault\\attachments\\TV-1\\report.pdf"), null);
  assert.equal(openAttachmentRefusal("TV-1/photo.png", "/vault/attachments/TV-1/photo.png"), null);
});
