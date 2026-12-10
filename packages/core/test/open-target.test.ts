import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { classifyOpen, EXECUTABLE_EXTENSIONS } from "../src/open-target.js";

const ALLOWED = { allowed: true };

function refusal(reason: string) {
  return { allowed: false, reason };
}

test("http, https and mailto links may be opened", () => {
  for (const value of ["http://example.com", "https://example.com/a?b=c", "mailto:someone@example.com"]) {
    assert.deepEqual(classifyOpen({ kind: "external", value }), ALLOWED, value);
  }
});

test("any other scheme is refused with the desktop's message", () => {
  for (const [value, scheme] of [
    ["file:///C:/Windows/System32/calc.exe", "file:"],
    ["javascript:alert(1)", "javascript:"],
    ["ms-msdt:/id PCWDiagnostic", "ms-msdt:"],
    ["search-ms:query=x", "search-ms:"],
  ]) {
    assert.deepEqual(
      classifyOpen({ kind: "external", value }),
      refusal(`Refusing to open a ${scheme} link`),
      value,
    );
  }
});

test("a string that is not a URL is refused as one", () => {
  assert.deepEqual(
    classifyOpen({ kind: "external", value: "example.com/no-scheme" }),
    refusal("example.com/no-scheme is not a valid URL"),
  );
});

test("every executable extension is refused for a file, with the desktop's message", () => {
  assert.equal(EXECUTABLE_EXTENSIONS.size, 13);
  for (const ext of EXECUTABLE_EXTENSIONS) {
    assert.deepEqual(
      classifyOpen({ kind: "file", value: `C:\\Users\\me\\Downloads\\thing${ext}` }),
      refusal(`Refusing to open thing${ext} — a ${ext} file would run rather than open`),
      ext,
    );
  }
});

test("a folder takes the same rule as a file", () => {
  assert.deepEqual(
    classifyOpen({ kind: "folder", value: "/home/me/run.sh.lnk" }),
    refusal("Refusing to open run.sh.lnk — a .lnk file would run rather than open"),
  );
  assert.deepEqual(classifyOpen({ kind: "folder", value: "/home/me/Projects" }), ALLOWED);
});

test("documents and folders open", () => {
  for (const value of [
    "C:\\Users\\me\\Documents\\plan.docx",
    "/home/me/notes.md",
    "C:/Users/me/Pictures",
    "\\\\server\\share\\report.pdf",
  ]) {
    assert.deepEqual(classifyOpen({ kind: "file", value }), ALLOWED, value);
  }
});

test("either separator splits the path, and a trailing one is ignored", () => {
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:/Users/me/setup.exe/" }),
    refusal("Refusing to open setup.exe — a .exe file would run rather than open"),
  );
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/me\\setup.exe\\" }),
    refusal("Refusing to open setup.exe — a .exe file would run rather than open"),
  );
  // A dot in a folder name is not the file's extension.
  assert.deepEqual(classifyOpen({ kind: "file", value: "C:\\tools.exe\\readme" }), ALLOWED);
});

test("dot segments are resolved before the last segment is taken, as the desktop's path.resolve does", () => {
  for (const [value, name, ext] of [
    ["C:\\a\\evil.exe\\.", "evil.exe", ".exe"],
    ["C:\\a\\evil.exe\\sub\\..", "evil.exe", ".exe"],
    ["C:/a/evil.exe/./", "evil.exe", ".exe"],
    ["C:\\a\\evil.exe\\.\\.", "evil.exe", ".exe"],
    ["C:\\a\\run.bat\\x\\..\\", "run.bat", ".bat"],
  ]) {
    assert.deepEqual(
      classifyOpen({ kind: "file", value }),
      refusal(`Refusing to open ${name} — a ${ext} file would run rather than open`),
      value,
    );
  }
  // And the other way: a `..` can take an executable name out of the path.
  assert.deepEqual(classifyOpen({ kind: "folder", value: "C:\\a\\evil.exe\\.." }), ALLOWED);
});

test("an empty path is allowed, as is a relative one that climbs past its start", () => {
  // Deliberate (see baseName): the desktop checks its launch folder's name here.
  assert.deepEqual(classifyOpen({ kind: "file", value: "" }), ALLOWED);
  assert.deepEqual(classifyOpen({ kind: "file", value: "evil.exe/.." }), ALLOWED);
});

/**
 * The desktop's openTarget check, as apps/desktop/src/main/index.ts runs it on
 * Windows: path.resolve, then extname, lower-cased, against the list.
 */
function desktopRefusal(value: string): string | null {
  const resolved = path.win32.resolve(value);
  const ext = path.win32.extname(resolved).toLowerCase();
  return EXECUTABLE_EXTENSIONS.has(ext)
    ? `Refusing to open ${path.win32.basename(resolved)} — a ${ext} file would run rather than open`
    : null;
}

test("core refuses every path the desktop refuses, with the same message", () => {
  // Absolute paths only: a relative one resolves against the test runner's
  // working directory, which is not something a link target chooses.
  const table = [
    "C:\\a\\evil.exe",
    "C:\\a\\evil.exe\\",
    "C:\\a\\evil.exe\\.",
    "C:\\a\\evil.exe\\sub\\..",
    "C:/a/evil.exe/./",
    "C:\\a\\evil.exe\\.\\.",
    "C:\\a\\run.bat\\x\\..\\",
    "C:\\a\\x\\..\\..\\b\\tool.ps1",
    "C:\\a\\.\\script.JS",
    "C:\\a\\\\double\\\\setup.msi",
    "C:/a\\mixed/link.lnk",
    "C:\\..\\..\\up.cmd",
    "C:\\a\\evil.exe\\..",
    "C:\\a\\notes.md",
    "C:\\a\\.bat",
    "C:\\a\\archive.tar.gz",
    "C:\\a\\evil.exe.",
    "C:\\a\\evil.exe ",
    "\\\\server\\share\\run.vbs",
    "\\\\server\\share\\dir\\..\\run.reg",
    "\\\\server\\share\\report.pdf",
    "/home/me/app.jar",
    "/home/me/app.jar/../readme",
    "/home/me/Projects/",
  ];
  const differences: string[] = [];
  for (const value of table) {
    const desktop = desktopRefusal(value);
    const core = classifyOpen({ kind: "file", value });
    if (desktop !== null) {
      assert.deepEqual(core, refusal(desktop), `the desktop refuses ${value}`);
    } else if (!core.allowed) {
      differences.push(value);
    }
  }
  // The only paths core refuses and the desktop does not are the approved
  // trailing-dot and trailing-space cases.
  assert.deepEqual(differences, ["C:\\a\\evil.exe.", "C:\\a\\evil.exe "]);
});

test("a dotfile has no extension, as path.extname reads it", () => {
  assert.deepEqual(classifyOpen({ kind: "file", value: "/home/me/.js" }), ALLOWED);
  assert.deepEqual(classifyOpen({ kind: "file", value: "/home/me/.bat" }), ALLOWED);
});

// New behaviour beyond the desktop's current check (TV-55, approved in its
// PLAN): the desktop takes the extension with path.extname, which reports
// "evil.exe." as "." and lets it through, while Windows drops trailing dots
// and spaces and runs evil.exe. The desktop picks this up only through TV-56.
test("NEW: trailing dots and spaces do not hide an executable extension", () => {
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\Users\\me\\evil.exe." }),
    refusal("Refusing to open evil.exe. — a .exe file would run rather than open"),
  );
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\Users\\me\\evil.exe " }),
    refusal("Refusing to open evil.exe  — a .exe file would run rather than open"),
  );
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\Users\\me\\evil.exe. . " }),
    refusal("Refusing to open evil.exe. .  — a .exe file would run rather than open"),
  );
});

// Not new: the desktop already lower-cases the extension. Asserted here
// because the PLAN's review asked for it beside the trailing-dot cases.
test("the extension is compared case-insensitively", () => {
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\Users\\me\\EVIL.EXE" }),
    refusal("Refusing to open EVIL.EXE — a .exe file would run rather than open"),
  );
});
