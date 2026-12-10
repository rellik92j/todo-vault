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
 * The desktop's openTarget check, as apps/desktop/src/main/index.ts runs it:
 * path.resolve, then extname, lower-cased, against the list. `flavour` picks
 * the platform it runs on. Relative paths resolve against a fixed base rather
 * than the test runner's working directory, which is not something a link
 * target chooses; the base's own name is harmless, as a launch folder's is.
 */
function desktopRefusal(value: string, flavour: "win32" | "posix" = "win32"): string | null {
  const p = path[flavour];
  const resolved = p.resolve(flavour === "win32" ? "C:\\base" : "/base", value);
  const ext = p.extname(resolved).toLowerCase();
  return EXECUTABLE_EXTENSIONS.has(ext)
    ? `Refusing to open ${p.basename(resolved)} — a ${ext} file would run rather than open`
    : null;
}

test("a backslash is a filename character on POSIX, so a path is refused if that reading names an executable", () => {
  // TV-64: on macOS and Linux this is a file named `x\.jar`, which runs.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/Users/u/Downloads/x\\.jar" }),
    refusal("Refusing to open x\\.jar — a .jar file would run rather than open"),
  );
  // POSIX: `\` is a segment that `..` pops, leaving evil.exe. Windows: the
  // `..` pops evil.exe itself.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/u/evil.exe/\\/.." }),
    refusal("Refusing to open evil.exe — a .exe file would run rather than open"),
  );
  // When both readings refuse, the message names the Windows one's segment.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/u/a.jar\\b.exe" }),
    refusal("Refusing to open b.exe — a .exe file would run rather than open"),
  );
  // The POSIX reading keeps trailing dots: `x\.jar.` is a `.` file there, and
  // the Windows reading's `.jar.` is a dotfile.
  assert.deepEqual(classifyOpen({ kind: "file", value: "/home/u/x\\.jar." }), ALLOWED);
});

test("a .. never climbs above a UNC path's server and share in the Windows reading", () => {
  // TV-65: Windows stops at \\srv\evil.exe, the share root, which the desktop
  // names evil.exe and refuses.
  for (const [value, name, ext] of [
    ["\\\\srv\\evil.exe\\..", "evil.exe", ".exe"],
    ["//srv/run.bat/..", "run.bat", ".bat"],
    ["\\/srv\\x.jar/..\\..", "x.jar", ".jar"],
    ["/\\srv//y.cmd\\sub\\..\\..\\..", "y.cmd", ".cmd"],
    ["\\\\srv\\share\\a\\..\\..\\z.ps1", "z.ps1", ".ps1"],
  ]) {
    assert.deepEqual(
      classifyOpen({ kind: "file", value }),
      refusal(`Refusing to open ${name} — a ${ext} file would run rather than open`),
      value,
    );
  }
  // Below the share, a `..` pops as usual.
  assert.deepEqual(classifyOpen({ kind: "folder", value: "\\\\srv\\share\\evil.exe\\.." }), ALLOWED);
  // With no share there is no UNC root: to Windows, `\\evil.exe\` is a file
  // at the top of the current drive, and refused as one.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "\\\\evil.exe\\" }),
    refusal("Refusing to open evil.exe — a .exe file would run rather than open"),
  );
  // `\\.\` is a device root, not a server: `..` pops what follows it.
  assert.deepEqual(classifyOpen({ kind: "file", value: "\\\\.\\evil.exe\\.." }), ALLOWED);
  // A share named `.` is kept, so the Windows reading names `.` and allows it,
  // and the POSIX reading's `\a.JAR` is the one refused, as on the desktop.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/\\a.JAR/." }),
    refusal("Refusing to open \\a.JAR — a .jar file would run rather than open"),
  );
});

/**
 * Every combination of a few prefixes, up to three segments, either separator
 * between them, and an optional trailing separator. The segments cover
 * executable and harmless extensions, upper case, trailing dots and spaces,
 * dotfiles, a backslash inside a name, and `.`, `..` and empty segments.
 *
 * The UNC prefixes stop at the server, so the first segment is the share:
 * an executable share, a `.` or `..` share, or none, with `..` climbing past
 * it. They cover `\\`, `//` and both mixed openings, a third separator (no
 * UNC root), and the `\\.\` and `\\?\` device roots.
 */
function generatedPaths(): string[] {
  const prefixes = [
    "/home/u/",
    "C:\\a\\",
    "C:/a/",
    "\\\\srv\\share\\",
    "",
    "\\\\srv\\",
    "//srv/",
    "\\/srv\\",
    "/\\srv/",
    "\\\\\\srv\\",
    "\\\\.\\",
    "//?/",
  ];
  const segments = [
    "evil.exe",
    "Run.BAT",
    "doc.md",
    "notes",
    "x.jar.",
    "y.cmd ",
    "z.ps1. ",
    ".js",
    "w\\.vbs",
    ".",
    "..",
    "",
  ];
  const separators = ["/", "\\"];
  const endings = ["", "/", "\\"];
  const paths: string[] = [];
  const build = (sofar: string, depth: number): void => {
    for (const ending of endings) paths.push(sofar + ending);
    if (depth === 3) return;
    for (const separator of separators) {
      for (const segment of segments) build(sofar + separator + segment, depth + 1);
    }
  };
  for (const prefix of prefixes) {
    for (const segment of segments) build(prefix + segment, 1);
  }
  return [...new Set(paths)];
}

test("core refuses every generated path the desktop refuses on Windows or on POSIX", () => {
  const paths = generatedPaths();
  assert.ok(paths.length > 50_000, `only ${paths.length} paths generated`);

  const extras: string[] = [];
  let refusedByDesktop = 0;
  let refusedByPosixOnly = 0;
  for (const value of paths) {
    const windows = desktopRefusal(value, "win32");
    const posix = desktopRefusal(value, "posix");
    const core = classifyOpen({ kind: "file", value });
    if (windows !== null || posix !== null) {
      refusedByDesktop++;
      if (windows === null) refusedByPosixOnly++;
      assert.equal(core.allowed, false, `the desktop refuses ${JSON.stringify(value)}`);
      // Windows first: the desktop's Windows message whenever it has one.
      // Otherwise the POSIX one.
      assert.deepEqual(core, refusal(windows ?? posix!), JSON.stringify(value));
    } else if (!core.allowed) {
      extras.push(value);
    }
  }
  // The table has to exercise both readings, or it proves nothing.
  assert.ok(refusedByDesktop > 1000, `the desktop refuses only ${refusedByDesktop}`);
  assert.ok(refusedByPosixOnly > 100, `only ${refusedByPosixOnly} are refused by POSIX alone`);

  // Every path core refuses beyond the desktop is the approved trailing-dot
  // and trailing-space rule: the Windows reading's last segment hides an
  // executable extension behind dots or spaces that Windows drops.
  const unexplained = extras.filter((value) => {
    const name = path.win32.basename(path.win32.resolve("C:\\base", value));
    const stripped = name.replace(/[. ]+$/, "");
    return stripped === name || !EXECUTABLE_EXTENSIONS.has(path.win32.extname(stripped).toLowerCase());
  });
  assert.deepEqual(unexplained, []);
  assert.ok(extras.includes("C:\\a\\y.cmd "));
  assert.ok(extras.includes("/home/u/w\\.vbs\\z.ps1. "));
});

test("core refuses every listed path the desktop refuses, with the same message", () => {
  // `C:\a\.bat` is a dotfile to Windows but, on POSIX, a file named
  // `C:\a\.bat` in the working directory: a `.bat` file, refused there.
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
    "\\\\srv\\evil.exe\\..",
    "//srv/run.bat/..",
    "\\/srv\\x.jar/..\\..",
    "/\\a.JAR/.",
    "/home/me/app.jar",
    "/home/me/app.jar/../readme",
    "/home/me/Projects/",
  ];
  const differences: string[] = [];
  for (const value of table) {
    const desktop = desktopRefusal(value, "win32") ?? desktopRefusal(value, "posix");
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

// New (TV-71): an NTFS stream suffix names a stream of the file before it,
// and `::$DATA` the file itself, so `evil.exe::$DATA` runs evil.exe. The
// desktop's path.extname check took the extension as `.exe::$data`.
test("NEW: an NTFS stream suffix does not hide an executable extension", () => {
  for (const value of [
    "C:\\x\\evil.exe::$DATA",
    "C:\\x\\evil.exe:$DATA",
    "C:\\x\\evil.exe:stream",
    "C:\\x\\evil.exe:stream:$DATA",
    "C:/x/evil.exe::$DATA",
    "C:\\x\\evil.exe:",
    "\\\\srv\\share\\evil.exe::$DATA",
    "\\\\?\\C:\\x\\evil.exe::$DATA",
  ]) {
    assert.deepEqual(
      classifyOpen({ kind: "file", value }),
      refusal("Refusing to open evil.exe — a .exe file would run rather than open"),
      value,
    );
  }
  assert.deepEqual(
    classifyOpen({ kind: "folder", value: "C:\\x\\EVIL.EXE::$DATA" }),
    refusal("Refusing to open EVIL.EXE — a .exe file would run rather than open"),
  );
  // Stream first, then the trailing dots and spaces Windows drops.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\x\\evil.exe. ::$DATA" }),
    refusal("Refusing to open evil.exe.  — a .exe file would run rather than open"),
  );
});

test("a stream of a harmless file, or of a folder, is still allowed", () => {
  for (const value of [
    "C:\\x\\notes.txt::$DATA",
    "C:\\x\\notes.txt:payload",
    "C:\\x\\Projects::$INDEX_ALLOCATION",
    "C:\\x\\notes.txt:stream:$DATA",
  ]) {
    assert.deepEqual(classifyOpen({ kind: "file", value }), ALLOWED, value);
  }
  // A stream named like an executable is not one to Windows, but on POSIX the
  // whole string is a file name ending `.exe`, so that reading refuses it.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:\\x\\notes.txt:evil.exe" }),
    refusal("Refusing to open C:\\x\\notes.txt:evil.exe — a .exe file would run rather than open"),
  );
});

test("a drive letter is not taken for a file with a stream", () => {
  // Drive-relative: `C:evil.exe` is evil.exe in drive C's working directory.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "C:evil.exe" }),
    refusal("Refusing to open evil.exe — a .exe file would run rather than open"),
  );
  assert.deepEqual(classifyOpen({ kind: "file", value: "C:notes.md" }), ALLOWED);
  // A bare drive left by `..`, and a drive root, have no extension.
  assert.deepEqual(classifyOpen({ kind: "folder", value: "C:\\a\\.." }), ALLOWED);
  assert.deepEqual(classifyOpen({ kind: "folder", value: "C:\\" }), ALLOWED);
  // A one-letter file's stream reads like a drive: `a:b.jar` is refused as
  // `b.jar`, the stricter reading.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/u/a:b.jar" }),
    refusal("Refusing to open b.jar — a .jar file would run rather than open"),
  );
});

test("the POSIX reading keeps a colon as an ordinary character", () => {
  // Windows reads stream `c.jar` of a file `ab`, which has no extension. On
  // macOS and Linux this is a file named `ab:c.jar`, a `.jar`.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/u/ab:c.jar" }),
    refusal("Refusing to open ab:c.jar — a .jar file would run rather than open"),
  );
  // The other way round: POSIX takes the extension as `.jar:y` and allows it,
  // and the Windows reading, which drops stream `y`, is the one that refuses.
  assert.deepEqual(
    classifyOpen({ kind: "file", value: "/home/u/x.jar:y" }),
    refusal("Refusing to open x.jar — a .jar file would run rather than open"),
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
