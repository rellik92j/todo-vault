# Running todo-vault on a new computer

This covers the one path that's actually verified today: getting a working copy
running from a terminal with `npm run dev`. Setting it up needs a terminal;
running it day to day doesn't, once you've made the desktop shortcut in step 6.
(There is still no packaged `.exe` — see `PACKAGING.md` for that plan.)

Fastest path on Windows, nothing installed yet:

```powershell
irm https://raw.githubusercontent.com/rellik92j/todo-vault/main/scripts/bootstrap.ps1 | iex
```

Installs Node and Git if missing, clones, installs dependencies, and opens the
menu — one run, in the terminal you already have open, landing you at step 5
below. It asks one question on the way, about PowerShell's execution policy;
step 4 explains what that is. See the README for what it does before running it.
The rest of this page is the same steps by hand.

## 1. Install Node

```bash
winget install OpenJS.NodeJS
```

Node 24 is the floor and what this is developed against; CI runs 24 and 26.
Restart your terminal after installing so `node` and `npm` are on `PATH`.

## 2. Install Git (recommended)

Git isn't required for the app to run, but without it the vault keeps no
history — every write still succeeds, it's just not committed. Grab it from
[git-scm.com](https://git-scm.com/) or `winget install Git.Git`, and confirm
it's on `PATH`:

```bash
git --version
```

## 3. Clone the repo

```bash
git clone https://github.com/rellik92j/todo-vault.git
cd todo-vault
```

## 4. Install dependencies

```bash
npm install
```

This is fast — Electron itself isn't downloaded yet, only declared.

**If PowerShell answers with a security error instead**, naming `npm.ps1` and
"running scripts is disabled on this system", nothing is wrong with your install.
Windows ships PowerShell set to `Restricted`, and PowerShell resolves `npm` to
`npm.ps1` rather than the `npm.cmd` sitting beside it — so the policy blocks it,
along with every other `npm` command on this page. The standard fix, for your
account only and with no administrator rights:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

Scripts you write yourself then run; anything downloaded still has to be signed.
If your machine sets this by group policy, that overrules a per-user change —
type `npm.cmd` wherever this page says `npm` instead. The bootstrap script above
handles all of this for you, which is the main reason to prefer it.

## 5. Open the menu

```bash
npm run menu
```

Everything from here is a keypress. The first launch of **Dev app** or **Prod
preview** downloads Electron's runtime (~350 MB). It is cached in
`%LOCALAPPDATA%\electron\Cache`, so this happens once per machine.

What you do next depends on why you're here.

### Track A — try it with the example vault

1. Press `S` — seeds a worked example: three projects and fifteen items,
   covering an epic with children, recurring items with completion history,
   every link type, a hidden project, and both ways an item can close. It's
   also what the UI is developed against.
2. Press `2` (Prod preview) or `1` (Dev app).
3. In the app, click **Open the example vault**.

### Track B — set up your own vault

1. Press `2` (Prod preview) or `1` (Dev app) — no need to seed first.
2. In the app, click **Choose a folder…**. Pick an empty folder and confirm
   **Create a vault here** to start blank. Leave **Keep an undo history with
   git** ticked; it's offered when git is on `PATH`. Or point it at a vault
   copied over from another machine (copy it separately first; it's its own
   git repo).

## 6. A few things to set up once you're in

- **Anthropic API key** (only if you want the AI drafting feature): the
  **Claude** button at the foot of the sidebar. It's encrypted with Windows
  DPAPI and bound to this machine, so it has to be re-entered on every new
  computer — there's no export/import path, by design.
- **Git history**: the sidebar shows a "history on / history off" dot for the
  open vault. If it's off, a banner at the top of the window offers **Turn on
  history**, and asks for a name and email if git has none set. When it's on,
  press `5` for the History view, which reads the commits back as field changes;
  an item's own history is at the bottom of its detail panel, behind **Show
  history**.
- **Press `?`** for every keyboard shortcut. `1`–`5` move between Backlog,
  Board, Agenda, Calendar and History. **Ctrl+K** searches every item and
  project, whatever the current filter. Ctrl+`+`/`−`/`0` size the text, and the
  level is remembered across launches.
- **A scratch pad** for things that are not items yet: press `Shift+N` anywhere,
  type, and Enter. The Scratch section in the sidebar lists the newest notes;
  `6` opens them all, where `j`/`k` move and `x` removes one (with an Undo).
  Select a note to promote it: the form beside it is filled from the note, and
  `Ctrl+Enter` creates the item and moves to the next note.
- **Light or dark**: the button at the foot of the sidebar cycles Auto → Light →
  Dark, and is labelled with the state it is in. Auto follows the OS.
- **A desktop shortcut**, so you stop needing a terminal to start the app: press
  `D` in the menu, or `npm run shortcut`. It writes `todo-vault.lnk` to your
  desktop, and a double-click starts the app with no console window. It
  launches whatever is currently built, then offers to run the update or the
  build if either is due. If Electron or the build is missing, it offers to
  install and build first, in a terminal you can watch. Double-clicking it while
  the app is open brings that window forward instead of starting a second copy. Re-run `npm run shortcut`
  if you ever move the repo; it rewrites the shortcut in place.

## 7. Connect Claude to the vault (optional)

Separate from the in-app drafting above: this is what lets Claude Desktop,
Cowork or Claude Code read and write the vault directly, so you can ask *"what's
due this week"* in a normal chat.

In the menu, press `C`. It asks which vault to point at, then prints a config
block with the real paths on this machine already in it — worth using rather
than copying the one in the README, since the two placeholders there are exactly
what goes wrong. Paste it into

```
%APPDATA%\Claude\claude_desktop_config.json
```

creating the file if it isn't there, then **quit Claude Desktop completely and
reopen it**. Closing the window leaves it running in the tray, and the config is
only read at startup, so a tray-close looks like the setting simply didn't work.

That one entry covers Cowork too — Cowork has no MCP config of its own, it reads
Desktop's and bridges the server across. For Claude Code, the same block goes in
`.mcp.json` at the repo root instead; it's gitignored, so creating it is safe.

Two things to know when it appears not to work. The config points at
`packages/core/dist/mcp-server.js`, which only exists once you've built — press
`7` if you skipped it. And a config pointing at a missing file fails silently:
no error, the vault tools just never show up. Pressing `C` checks for that build
and warns you before printing.

## 8. Connect Jira (optional)

Only if you push reviewed items into a Jira Cloud project. Click **Jira** at the
foot of the sidebar:
- On **Connection**, enter the site, your Atlassian email and an API token, and
  press **Connect**. It checks the pair with Jira before saving it, encrypted,
  on this machine.
- On **Mapping**, load the project and choose its issue types.

Then **Push to Jira…** from the bulk bar, an item's detail panel or Ctrl+K shows
what would be sent before anything is. README's
[Pushing to Jira](README.md#pushing-to-jira) covers the rest: extra fields,
people, updating issues that changed, and the CSV route.

## Updating an existing copy

Already cloned and just want the latest changes? `npm run menu`, then press
`U` — it pulls (refusing rather than surprising you with a merge if your copy
has diverged), reinstalls (a no-op if nothing changed), and rebuilds core and host, in
that order.

By hand, the same three steps:

```bash
git pull
npm install       # only needed if that pull touched package.json / package-lock.json
npm run build     # rebuilds core; needed whenever the pull touched its source, not its deps
npm run dev
```

**If you start the app from the desktop shortcut, `U` on its own is not
enough.** It rebuilds core and host only, and the shortcut builds nothing itself. Press
`7` (Build) after `U`, or run `npm run build`. The shortcut also checks after it
starts and offers to run the build for you, which is why that dialog appears.

### What `npm ci` does to the shortcut

`npm ci` deletes `node_modules` and installs it again without Electron's
runtime, which only a build of the desktop app brings back. The shortcut stays
on your desktop, but it takes its icon from that runtime, so the icon can go
blank, and there is nothing for it to start. `npm install` does the same when it
moves Electron to a new version.

Double-click it anyway. It says that Electron is not installed and offers to fix
it: **Yes** opens a terminal that runs `npm install && npm run build`, starts the
app, and closes. If a step fails, the terminal stays open with the error and the
app does not start. **No** changes nothing. Running `npm run build` yourself after
`npm ci` does the same job. A build of core alone (`-w todo-vault`) does not.

### If the pull refuses over package-lock.json

```
error: Your local changes to the following files would be overwritten by merge:
        package-lock.json
```

Nothing of yours is in that file; `npm install` rewrote it. Throw the edit away
and the pull brings the real copy:

```bash
git restore package-lock.json
```

`npm run update` and the `U` menu entry now do that for you, and say so when
they do. They stop instead if a `package.json` changed too, or if you had
staged the lockfile — that is a dependency change of yours, and worth keeping.

Your vault and settings (API key, last-open vault) live outside the repo, so
pulling never touches them.

## Everyday commands, once set up

```bash
npm run menu            # numbered launcher — pick any of the below by keypress
npm run update          # pull, install, rebuild core and host — the [U] menu entry
npm run dev             # build core and host, launch the app
npm run preview         # build core and host, launch the production build
npm run shortcut        # desktop shortcut that starts the app with no terminal
npm run check-updates   # is the build stale, or is a newer version upstream?
npm run build           # both workspaces
npm test                # core, desktop, and the launcher's own tests
npm run e2e             # build both, then drive the built app end to end (slow, not in CI)
npm run typecheck       # both workspaces, plus scripts/
npm run vault -- agenda week --vault ./vault   # CLI, run from repo root
```

`npm run menu` lists these commands, runs the one you pick, and returns to the
list when it finishes, so you don't have to remember any of the names above.

Set `VAULT_DIR` as an environment variable to skip passing `--vault` on every
CLI call.

## If you're copying a folder instead of cloning

That works too, as long as you exclude `node_modules/` and
`apps/desktop/out/` — `node_modules/` is rebuilt by step 4's `npm install`,
`apps/desktop/out/` by whichever menu option you launch in step 5. A zip
preserves line endings exactly; if you use git instead, `.gitattributes`
already pins `eol=lf` so Windows checkouts don't get corrupted into CRLF.
