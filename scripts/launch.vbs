' Starts the built app with no terminal attached, and nothing left behind.
'
'     wscript.exe scripts\launch.vbs
'
' Every other way of starting this app leaves a console window open for as long
' as the app runs, because every other way puts a process above Electron that
' has to stay alive: `npm run preview` is npm, which waits on electron-vite,
' which waits on Electron. Close the terminal and all three go. That is correct
' behaviour for a dev command and wrong for something you want to double-click
' at the start of the day.
'
' The escape is not a flag, it is a different script host. Windows runs a .vbs
' through wscript.exe by default, and wscript is a GUI-subsystem binary — it
' never allocates a console, so there is no window to close and no parent left
' waiting. (cscript.exe, the same language with a console attached, is what you
' get from `cscript launch.vbs`, and it is exactly what this file exists to
' avoid.) The `0, False` on the Run below is belt and braces: 0 asks for a
' hidden window and False says do not wait, so wscript exits immediately and
' Electron is left running on its own.
'
' Which also means MsgBox is the only way to say anything. Under wscript there
' is no stdout to write to — an error printed here would vanish, and the symptom
' of double-clicking a shortcut would be nothing whatsoever happening. So a
' missing runtime or a missing build ends in a dialog, and that dialog offers
' the repair.
'
' The LF line endings are not an oversight. .gitattributes pins the whole tree to
' eol=lf, which for a .vbs looks like it ought to matter — plenty of Windows
' tooling assumes CRLF — and does not: the Windows Script Host parses this file
' and starts the app either way, which was checked rather than assumed.
'
' What this deliberately does not do is build behind the double-click. That
' would be a click that does nothing visible for about ten seconds, measured on
' a warm build, and minutes on a clone that has never built, where Electron's
' runtime is fetched first, with no console to show progress in. The failure
' mode is someone clicking again. So every build this file starts is asked for
' in a dialog first and runs in a terminal the user can watch. When there is
' something to launch, it launches that at once and asks afterwards.

Option Explicit

Dim fso, shell, repoRoot, appDir, electronExe, mainEntry

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

' scripts\launch.vbs -> scripts -> the repo. Derived rather than hardcoded so
' the file survives the repo being cloned somewhere else, which is the whole
' point of it living in the repo instead of in the shortcut.
repoRoot = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
appDir = fso.BuildPath(repoRoot, "apps\desktop")
mainEntry = fso.BuildPath(appDir, "out\main\index.js")

' Electron 43 has no install script. It downloads, or unpacks from the
' per-machine cache, on first require(), and the desktop build is what does that
' (ensure-electron, in apps/desktop/package.json). So this path is absent on a
' clone that has never been built, and absent again after every `npm ci`, which
' deletes node_modules and puts back everything but this. A build of core alone
' does not restore it.
electronExe = fso.BuildPath(repoRoot, "node_modules\electron\dist\electron.exe")

Dim missing, repair

missing = ""
If Not fso.FileExists(electronExe) Then missing = "Electron is not installed."
If Not fso.FileExists(mainEntry) Then
    If missing <> "" Then missing = missing & vbCrLf
    missing = missing & "The app has not been built."
End If

If missing <> "" Then
    ' One command for all three cases. The build is what brings Electron back,
    ' so it is needed whichever of the two is gone; the install in front of it
    ' takes seconds when nothing is missing, and is what makes the build possible
    ' when node_modules is gone, incomplete, or older than the source.
    repair = "npm install && npm run build"

    If MsgBox(missing & vbCrLf & vbCrLf & _
              "Fix this now? A terminal will open and run:" & vbCrLf & vbCrLf & _
              "    " & repair & vbCrLf & vbCrLf & _
              "The app starts when that finishes. If it fails, the terminal " & _
              "stays open with the error." & vbCrLf & vbCrLf & _
              "The first time on a machine, this downloads Electron's " & _
              "runtime (~350 MB).", _
              vbYesNo + vbQuestion, "todo-vault") <> vbYes Then
        WScript.Quit 1
    End If

    ' Every step is joined with &&, so a failure stops the chain there: the app
    ' is not started, `exit` is not reached, and /k leaves the window open on the
    ' error. On success the terminal closes, since the app is then the answer.
    '
    ' The app is started by running this file again rather than electron.exe
    ' directly, so the launch below stays the only one, and Electron's parent is
    ' again a wscript that is about to exit rather than this terminal.
    shell.Run "cmd /k cd /d """ & repoRoot & """ && " & repair & _
              " && start wscript.exe scripts\launch.vbs && exit", 1, False
    WScript.Quit 0
End If

' The app probes <cwd>/vault when offering the example vault on the Welcome
' screen, so the working directory is part of first-run behaviour rather than
' incidental. A shortcut carries whatever directory Explorer felt like handing
' it, which is why this is set explicitly instead of left to the caller.
shell.CurrentDirectory = repoRoot

' Quoted because both paths contain the user's profile directory and will
' contain a space on any machine whose account name has one.
shell.Run """" & electronExe & """ """ & appDir & """", 0, False

' ---------------------------------------------------------------- update check
'
' Everything below runs with the app already on screen, and that ordering is the
' point rather than an implementation detail. The shortcut exists to open the
' app instantly; a check in front of the launch would spend a `git fetch` of
' silence before the window appeared, and would do it on every launch including
' the ones with nothing to report. So the app starts, wscript stays alive a few
' seconds longer, and a dialog arrives over a running app or not at all.
'
' scripts/check-updates.mts answers in its exit code, because reading a child's
' stdout from VBScript means redirecting to a temp file and then owning the
' cleanup, while Run(..., True) returns the exit code for nothing. 0 is up to
' date; 2, 3 and 4 are the three things worth saying; anything else — including
' the 1 Node exits with after an uncaught exception, and the error raised when
' node is not on PATH at all — means the check could not tell, and the right
' response to that is silence.

Dim tsxCli, checker, verdict, message, command

tsxCli = fso.BuildPath(repoRoot, "node_modules\tsx\dist\cli.mjs")
checker = fso.BuildPath(repoRoot, "scripts\check-updates.mts")

verdict = 0
If fso.FileExists(tsxCli) And fso.FileExists(checker) Then
    ' `node` by bare name, resolved through PATH, and wrapped because Run raises
    ' rather than returning when the executable is not found — a machine with
    ' the repo but no Node on PATH should still get its app, in silence.
    On Error Resume Next
    verdict = shell.Run("node """ & tsxCli & """ """ & checker & """", 0, True)
    If Err.Number <> 0 Then verdict = 0
    On Error GoTo 0
End If

' Every string below is deliberately plain ASCII, and this is the one rule in
' this file that cannot be inferred from reading it. The Windows Script Host
' reads a .vbs through the system ANSI codepage, not as UTF-8, so an em dash
' written here arrives in the dialog as the three characters its UTF-8 bytes
' happen to spell. That was found by reading the rendered dialog back out of the
' window rather than by looking at the source, where it is invisible. Comments
' are exempt because nothing renders them; strings are not.
'
' `npm run build` alone where nothing needs pulling: the two cases that involve
' new commits need the update first, and the one that does not would be spending
' a pull to fix a problem a build already fixes.
If verdict = 2 Then
    message = "The app has changed since it was last built, so this just " & _
              "started the previous version." & vbCrLf & vbCrLf & _
              "Rebuild it now?"
    command = "npm run build"
ElseIf verdict = 3 Then
    message = "A newer version is available." & vbCrLf & vbCrLf & _
              "Update now?"
    command = "npm run update && npm run build"
ElseIf verdict = 4 Then
    message = "A newer version is available, and the app has changed since " & _
              "it was last built, so this just started the previous version." & _
              vbCrLf & vbCrLf & "Update and rebuild now?"
    command = "npm run update && npm run build"
Else
    WScript.Quit 0
End If

message = message & " A terminal will open and run:" & vbCrLf & vbCrLf & _
          "    " & command & vbCrLf & vbCrLf & _
          "The app already running is the old one. Close it and use the " & _
          "shortcut again once this finishes."

If MsgBox(message, vbYesNo + vbQuestion, "todo-vault") = vbYes Then
    ' Visible, and /k so the window stays after it finishes — the one moment in
    ' this whole design where a console is what the user wants, since a build is
    ' the thing worth watching and a failure here needs reading. cmd.exe rather
    ' than PowerShell because `npm` resolves to npm.cmd there and cannot be
    ' stopped by an execution policy, which is the trap scripts/bootstrap.ps1
    ' exists to explain.
    shell.Run "cmd /k cd /d """ & repoRoot & """ && " & command, 1, False
End If
