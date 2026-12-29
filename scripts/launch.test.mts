import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { REPO_ROOT } from "./shared.mjs";

const LAUNCHER = readFileSync(path.join(REPO_ROOT, "scripts", "launch.vbs"), "utf8");

/**
 * Every double-quoted run on a line that is not a whole-line comment.
 *
 * Crude by design. VBScript has no escape for a quote inside a string other
 * than doubling it, and launch.vbs has no such string, so pairing quotes left
 * to right is exact here. Comments in that file are always whole lines, which
 * is what makes skipping them on the first character correct.
 */
export function stringLiterals(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("'"))
    .flatMap((line) => [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? ""));
}

test("every string the launcher can display is plain ASCII", () => {
  // The Windows Script Host reads a .vbs through the system ANSI codepage
  // rather than as UTF-8, so an em dash written into a message arrives in the
  // dialog as the three characters its UTF-8 bytes spell. It looks correct in
  // the source and wrong only on screen, which is the kind of defect that
  // survives review, so it is pinned here instead.
  const offenders = stringLiterals(LAUNCHER)
    .filter((literal) => [...literal].some((char) => char.charCodeAt(0) > 127))
    .map((literal) => literal.trim());

  assert.deepEqual(offenders, [], `non-ASCII in a launcher string: ${offenders.join(" | ")}`);
});

test("the ASCII check reads strings and ignores comments", () => {
  // The negative control. A scan like the one above passes just as happily when
  // it is finding nothing because it is looking in the wrong place, and the
  // first version of this file did exactly that — so the extractor is pinned
  // against a sample with the answer known, rather than only against a file
  // that is expected to be clean.
  const sample = [
    `' a comment containing — an em dash, which never renders`,
    `    message = "plain ascii"`,
    `    other = "has — a dash"`,
  ].join("\n");

  assert.deepEqual(stringLiterals(sample), ["plain ascii", "has — a dash"]);

  const offenders = stringLiterals(sample).filter((s) =>
    [...s].some((c) => c.charCodeAt(0) > 127),
  );
  assert.deepEqual(offenders, ["has — a dash"]);
});

test("the launcher and the checker agree on what the exit codes mean", () => {
  // The two files are the only pair in the repo with a numeric contract between
  // them, and nothing else would notice if one side renumbered. check-updates
  // exports the codes; this asserts the launcher still branches on the same set.
  for (const code of [2, 3, 4]) {
    assert.ok(
      new RegExp(`verdict = ${code}`).test(LAUNCHER),
      `launch.vbs no longer handles verdict ${code}`,
    );
  }
});

test("the launcher starts the app before it checks for updates", () => {
  // The whole reason the check is worth having is that it costs nothing at
  // startup. Reordering these two would reintroduce the wait the shortcut was
  // built to remove, and would do it invisibly.
  const launch = LAUNCHER.indexOf("shell.Run \"\"\"\" & electronExe");
  const check = LAUNCHER.indexOf("check-updates.mts");

  assert.ok(launch !== -1 && check !== -1, "expected both the launch and the check to be present");
  assert.ok(launch < check, "the update check must not run before the app is started");
});

// ------------------------------------------------------------------ the repair
//
// These run the real launch.vbs, with the two things that would reach the
// screen replaced. VBScript lets a script define a function with a built-in's
// name, and hoists it, so stand-ins for MsgBox and CreateObject appended to an
// unmodified copy take over every call the launcher makes. cscript rather than
// wscript, so what they record comes back on stdout.

const windowsOnly = { skip: process.platform === "win32" ? false : "launch.vbs is Windows only" };

const ELECTRON = "node_modules/electron/dist/electron.exe";
const BUILD = "apps/desktop/out/main/index.js";

/** `ask` is the dialog's text, and `run` each command, as "<window> <wait> <command>". */
type Launch = { code: number | null; ask: string[]; run: string[] };

/** A stand-in repo. The name has a space and an `&` in it, to test the quoting. */
function fakeRepo(t: TestContext, present: string[]): string {
  const parent = mkdtempSync(path.join(tmpdir(), "todo-vault-launch-"));
  // Retried because a wscript that is still exiting has the folder as its
  // working directory, and Windows will not remove it until then.
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const root = path.join(parent, "todo & vault");
  for (const file of ["scripts/launch.vbs", ...present]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "");
  }
  return root;
}

function launch(root: string, answer: "vbYes" | "vbNo"): Launch {
  const script = path.join(root, "scripts", "launch.vbs");
  writeFileSync(
    script,
    `${LAUNCHER}
Class FakeShell
    Public CurrentDirectory
    Public Function Run(command, window, wait)
        WScript.Echo "RUN " & window & " " & CInt(wait) & " " & command
        Run = 0
    End Function
End Class
Function CreateObject(name)
    If name = "WScript.Shell" Then
        Set CreateObject = New FakeShell
    Else
        Set CreateObject = WScript.CreateObject(name)
    End If
End Function
Function MsgBox(text, buttons, title)
    WScript.Echo "ASK " & Replace(text, vbCrLf, "|")
    MsgBox = ${answer}
End Function
`,
  );
  const result = spawnSync("cscript.exe", ["//nologo", script], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(result.stderr, "");
  const lines = result.stdout.split(/\r?\n/);
  const tagged = (tag: string) =>
    lines.filter((line) => line.startsWith(tag)).map((line) => line.slice(tag.length));
  return { code: result.status, ask: tagged("ASK "), run: tagged("RUN ") };
}

test("with nothing missing, the launcher starts the app and asks nothing", windowsOnly, (t) => {
  const root = fakeRepo(t, [ELECTRON, BUILD]);
  const { code, ask, run } = launch(root, "vbNo");

  assert.equal(code, 0);
  assert.deepEqual(ask, []);
  assert.deepEqual(run, [
    `0 0 "${path.join(root, ELECTRON)}" "${path.join(root, "apps", "desktop")}"`,
  ]);
});

for (const { name, present, says } of [
  { name: "Electron", present: [BUILD], says: ["Electron is not installed."] },
  { name: "the build", present: [ELECTRON], says: ["The app has not been built."] },
  {
    name: "both",
    present: [],
    says: ["Electron is not installed.", "The app has not been built."],
  },
]) {
  test(`missing ${name}: Yes opens one visible terminal, No runs nothing`, windowsOnly, (t) => {
    const root = fakeRepo(t, present);

    const no = launch(root, "vbNo");
    assert.equal(no.code, 1);
    assert.deepEqual(no.run, []);

    const yes = launch(root, "vbYes");
    assert.equal(yes.code, 0);
    assert.equal(yes.ask.length, 1);
    assert.deepEqual(yes.ask[0]?.split("||")[0]?.split("|"), says);
    // The dialog names what it is about to run, and the app is not started
    // beside the repair.
    assert.match(yes.ask[0] ?? "", /npm install && npm run build/);
    assert.equal(yes.run.length, 1);
    assert.match(yes.run[0] ?? "", /^1 0 cmd \/k .*npm install && npm run build && /);
  });
}

/**
 * Runs the launcher's own repair command in a hidden cmd, against a stand-in
 * npm that logs its arguments and fails when the first one is `failOn`.
 */
async function repair(t: TestContext, failOn: string) {
  const root = fakeRepo(t, []);
  const command = launch(root, "vbYes").run[0]?.replace(/^1 0 cmd /, "") ?? "";

  // What the chain starts at the end, in place of the real launcher.
  writeFileSync(
    path.join(root, "scripts", "launch.vbs"),
    'CreateObject("Scripting.FileSystemObject").CreateTextFile("started.txt").Close\n',
  );

  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // Ends on the command whose status matters, as the real npm.cmd does.
  writeFileSync(
    path.join(bin, "npm.cmd"),
    `@echo off\r\necho %*>>npm.log\r\nif "%1"=="${failOn}" (cmd /c exit 1) else (cmd /c exit 0)\r\n`,
  );

  // Windows calls it Path, and two spellings in one environment is a coin toss.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  const result = spawnSync("cmd.exe", [command], {
    encoding: "utf8",
    env: { ...env, PATH: `${bin};${process.env.PATH ?? ""}` },
    // Only a terminal that is still open after the chain reads this.
    input: "echo still-open\r\n",
    timeout: 60_000,
    windowsHide: true,
    windowsVerbatimArguments: true,
  });

  const started = path.join(root, "started.txt");
  // Started by a process nothing waits for: allow a slow machine its time when
  // it is expected, and a moment to show up when it is not.
  for (let i = 0; i < (failOn ? 10 : 200) && !existsSync(started); i++) await sleep(100);

  return {
    ran: readFileSync(path.join(root, "npm.log"), "utf8").trim().split(/\r?\n/),
    started: existsSync(started),
    leftOpen: result.stdout.includes("still-"),
  };
}

test("a repair that works starts the app and closes its terminal", windowsOnly, async (t) => {
  assert.deepEqual(await repair(t, ""), {
    ran: ["install", "run build"],
    started: true,
    leftOpen: false,
  });
});

test("a failed install stops there, with the terminal left open", windowsOnly, async (t) => {
  assert.deepEqual(await repair(t, "install"), {
    ran: ["install"],
    started: false,
    leftOpen: true,
  });
});

test("a failed build does not start the app, and leaves the terminal open", windowsOnly, async (t) => {
  assert.deepEqual(await repair(t, "run"), {
    ran: ["install", "run build"],
    started: false,
    leftOpen: true,
  });
});
