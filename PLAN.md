# Plan: the Electron desktop shell

Stack is decided: **Electron**. This started as the plan for the desktop shell
and has become the log of what was built and why each call was made.

**Phases 0 through 4 are complete**, plus the run of smaller features recorded
below them. The suite is at 252 green tests as of 2026-09-29 — 127 in the core,
81 over the app (ordering, selection, navigation, links, history formatting,
theme and colour tokens) and 44 over the scripts in `scripts/`. The counts in
this paragraph have drifted before; CI now runs the suite on every push, so a stale number here is a documentation lapse
rather than an untested claim.
**Phase 5, the Jira push UI, is the only phase left**, and it carries
`vault jira discover` with it.

Two other documents hold work this one does not: `PLAN-LINKS.md` designs
OneDrive-aware links, of which the first half has shipped, and `IDEAS.md` holds
what has not been scheduled. Ideas are promoted out of it into sections here.

## Phase 0 — make the existing code run ✅

Node 24.18.0 installed via winget. The nine modules moved into `src/`,
`vault.test.ts` into `test/`, which is what `tsconfig.json`'s `rootDir` and the
npm scripts had always named. `npm install`, typecheck clean, 14 tests green on
the first run — the core was sound, it had just never been executed.

Two git repos, because `Vault.commit()` shells out with `cwd: this.root` and so
commits into the *vault*, not the code tree. The code repo gitignores `/vault/`
to avoid a nested repo. Both carry a `.gitattributes` pinning `eol=lf`: without
it git checks files out as CRLF on Windows, the app rewrites them as LF, and
every file reads as wholly modified — which would defeat the stable frontmatter
ordering the whole design rests on.

The example vault is seeded by `scripts/seed-vault.ts` (12 items, 2 projects at
this point, every link type, both attachment modes) and `doctor` reports it
clean. The seed has grown since, and now emits 3 projects and 15 items.

## Phase 0.5 — the two schema decisions ✅

**Manual ordering — `rank`, as sparse integers.** Gaps of 1000; a drag rewrites
one file; `moveItem` respaces the project when a gap closes. I had floated
LexoRank-style fractional strings in the first draft of this plan and changed my
mind: those exist for trackers with millions of rows, whereas a respace here is
a few hundred instant writes, and integers stay hand-editable in the markdown.

Work order and rank order are kept as **separate sorts** rather than one blended
comparator — `listItems({ sort: "work" | "rank" })`. A backlog wants "what is
most urgent"; a board column wants "the order I dragged them into". Blending them
gives neither.

**Deletion — `.trash/`, not a hard delete and not an `archived` flag.** This
reversed the recommendation in the first draft, after checking what git actually
guarantees. `git add -A` does stage deletions, so a hard delete *would* be
recoverable — but only if `git: true` is passed, the vault is really a repo, and
git is on PATH, and `commit()` swallows every failure silently. Recovery that
depends on three unverified conditions is not recovery.

A trash directory beats both alternatives: unlike a hard delete it does not need
git configured correctly, and unlike an `archived` flag nothing has to filter on
it — `load()` only reads `items/` and `projects/`, so trashed items leave the
index for free. It composes with git rather than competing, since the move is
committed too.

Delete refuses to orphan children without `cascade`, and reports the links it
leaves dangling instead of silently editing other items.

**`gitStatus()`** closes the silent-failure hole so the UI can show whether
history is really accruing. `commit()` stays non-fatal but now records why it
failed. Worth noting what shook out of testing this: checking
`--is-inside-work-tree` is *not* enough, because a vault sitting gitignored
inside another repo answers yes while committing nothing. It now reports the repo
root and whether that repo ignores the vault.

Also fixed, both found by running the code rather than reading it:

- Attachment paths were stored with Windows backslashes. Now POSIX-style, with
  `resolveAttachment()` accepting either separator so older vaults still load.
- `addComment` wrote unvalidated, so an empty comment produced a file that threw
  on the next `load()`. All seven write paths now go through one `persist()` that
  validates first.
- `moveItem` with only one neighbour named put the card in the wrong place, and
  could assign a rank that collided with an existing one. `{ before: X }` now
  means *immediately* before X, deriving the other bound from the real order.

## Phase 1 — the shell, read-only ✅

Built and verified running. Workspaces are `packages/core` (unchanged, 36 tests
still green) and `apps/desktop`. Four views — backlog table, board, agenda, and
an item detail panel — plus a project sidebar in manual rank order, filters, and
a first-run vault picker.

The gate passed: an item edited entirely outside the app appeared without any
interaction, and breaking a file's YAML produced the load-error banner naming the
file, with the item count dropping to match.

Two things caught only by running it, both worth remembering:

- **`electron-vite` cannot start Electron 43 out of the box.** It looks for the
  binary on disk, while Electron 43 downloads lazily on first `require()`, so it
  fails with a bare `Error: Electron uninstall`. Fixed with an `ensure-electron`
  script wired to `predev`/`prebuild` — `node -e "require('electron')"`, which
  costs ~0.2s once the binary is there.
- **`ready-to-show` is not a reliable trigger to show the window.** With
  `show: false`, a renderer that fails to boot leaves no window and nothing on
  stdout. The window is now shown once the load settles either way, and renderer
  console output is forwarded to the terminal. Note Electron 35 changed
  `console-message` from positional arguments to a details object; the old
  signature silently logs nothing, which is how a production-only problem stays
  invisible.

## Phase 1 — as designed

**Dependencies — pin these.** Installing the latest of everything fails outright:
`electron-vite@5` accepts Vite `^5 || ^6 || ^7`, while the current
`@vitejs/plugin-react@6` requires Vite `^8`, so npm exits with `ERESOLVE`. This
combination is verified to resolve and run on this machine:

| | |
|---|---|
| `electron` | `^43` |
| `electron-vite` | `^5` |
| `vite` | `^7` — **not 8**, until electron-vite catches up |
| `@vitejs/plugin-react` | `^5` — 6.x demands Vite 8 |
| `react` / `react-dom` | `^19` |
| `typescript` | `^5` |
| `chokidar` | `^4` |
| `@dnd-kit/core` + `@dnd-kit/sortable` | latest |

Nothing in that set compiles native code, so no Visual Studio Build Tools,
Python, or node-gyp are needed. The only `.node` files in the tree are prebuilt
binaries shipped inside Electron's zip extractor.

**Electron downloads on first run, not on install.** Electron 43 declares no
install scripts; `require('electron')` lazily triggers `install.js`. So
`npm install` finishes in seconds and the first `npm run dev` pauses to fetch
~350 MB. The zip is cached in `%LOCALAPPDATA%\electron\Cache`, so a second
project extracts from cache rather than re-downloading.

**Structure.** Convert to npm workspaces: `packages/core` (everything that exists
now) and `apps/desktop`. The CLI and MCP server stay independently shippable,
and the app depends on `core`'s built `dist/` with its type declarations — which
`tsconfig.json` already emits.

**The one constraint that shapes everything.** `Vault` imports `node:fs` and
`node:child_process`. It runs in the **main** process only. The renderer never
touches it, never gets `nodeIntegration`, and reaches the vault exclusively over
IPC through a `contextBridge` preload. `contextIsolation: true`, `sandbox: true`
— the preload only needs `ipcRenderer`, so sandboxing costs nothing.

**Main process.** Owns one `Vault` instance. Owns a chokidar watcher on
`items/` and `projects/`, debounced ~150ms, calling `vault.load()` and pushing a
fresh snapshot to the renderer. Owns the vault-directory choice, persisted in
`app.getPath('userData')`, with a first-run picker.

**IPC.** One typed channel per method — `vault:list`, `vault:get`,
`vault:create`, `vault:update`, `vault:transition`, `vault:comment`,
`vault:link`, `vault:attach`, `vault:projects`, `vault:agenda`, `vault:jiraPlan`
— all `invoke`/`handle`, plus `vault:changed` as the one main→renderer push.

Two details worth getting right the first time:

- **Serialize errors deliberately.** Structured clone strips the `VaultError`
  class and its `name` across IPC. Return `{ ok: false, message }`. Those
  messages are already written for a human — *"Cannot move an item from todo to
  in_review. From todo you can go to: in_progress, blocked, done."* — so pipe
  them straight to a toast and the UI inherits the core's error quality for free.
- **Return the whole snapshot after every mutation.** A few hundred items is
  nothing, `load()` already rebuilds the entire index, and reconciling
  per-item deltas is a bug farm for no gain.

**Renderer.** React + TypeScript on electron-vite. Three views: backlog table,
board, item detail. Filters by project, status, cadence, category. Plain React
state and a `useVault()` hook over the snapshot — no TanStack Query, there's no
network and no cache to invalidate. No router for three views.

**Agenda view.** Three sections, not one list: overdue, due, recurring. The core
already returns them tagged with `kind`, so this is layout.

**Surface the load errors.** `load()` returns an `errors[]` that currently
nothing reads. When an external Claude writes broken YAML, those items silently
vanish from every view. A persistent banner — "2 files failed to parse" with the
paths — is a thirty-minute job that saves an afternoon of confusion.

**Gate:** launch the app, see the example vault, edit an item's `.md` in Notepad,
watch the board update without touching the app.

## Phase 2 — editing ✅

Built and verified by driving the real app: create through the form, edit every
field in place, drag on the board, delete with undo, and a trash view.

Verification note worth keeping: the app cannot be driven by synthetic OS clicks,
because Windows refuses `SetForegroundWindow` to a process launched this way and
the clicks land on whatever is actually on top. Screenshots still work
(`PrintWindow` ignores focus), which makes it look like input is working when it
is not. The reliable approach is a script that requires the built main process
and drives the renderer with `executeJavaScript` plus `webContents.sendInputEvent`
— real Chromium input, which dnd-kit's pointer sensors accept and synthetic DOM
events do not.

Three problems this turned up:

- **The renderer cannot import runtime values from the package root.** Phase 1
  only imported types, which are erased. Phase 2 needs `TRANSITIONS` and the
  enums as real values, and importing them from `todo-vault` drags in `vault.js`
  and with it `node:fs`, `node:crypto` and `node:child_process`, which fails the
  browser build. Fixed by moving the pure constants into `constants.ts`, which
  imports nothing, exposed as `todo-vault/constants`. Still one source of truth —
  the schema re-exports it.
- **A board column mixes projects, but rank is per project.** Dragging within a
  column asked the vault to rank across projects, which it rightly refused; and
  sorting a column by raw rank compared numbers from different rank spaces, so
  one drag appeared to reshuffle every project. Columns are now grouped by
  project in sidebar order, then by rank inside each, and a reorder attaches to
  the nearest same-project neighbour in the direction of travel.
  *Since superseded in one mode:* the **Group by project** toggle draws that
  grouping as bands, and inside a band every card shares a project, so the walk
  finds the drop target itself on its first step. The same-project search is kept
  because ungrouped columns still interleave, and one code path that is exactly
  right in both modes beats two.
- **Failed mutations were silent.** `mutate` returned the message but every
  caller passed the result to `void`, so a rejected reorder looked like a card
  that just refused to move. It now surfaces the error as well as returning it;
  the delete flow uses a dedicated helper because there a refusal is a question,
  not an error.

## Phase 2 — as designed

- Item detail form covering every field; create dialog built on `CreateItemInput`.
- **Transition-aware controls.** `TRANSITIONS` is exported — import it in the
  renderer and disable illegal drop targets and status options rather than
  letting the write throw. `todo → in_review` is rejected by design (SCHEMA.md
  explains why), and on a drag-and-drop board an unguarded rejection surfaces as
  a card snapping back with an error toast, which reads as a bug.
- Board drag-and-drop with `@dnd-kit/core`. Cross-column → `transition`,
  intra-column → `moveItem(key, { after, before })` with the two neighbours the
  drop landed between. Read columns with `sort: "rank"`. The project sidebar
  is draggable the same way, via `moveProject`.
- Delete via the trash, with an undo affordance backed by `restoreItem`, and a
  trash view. Deleting a parent must surface the cascade prompt rather than
  swallowing the refusal.
- Links, attachments, comments. For dropping files onto an item, note that
  `File.path` was removed from Electron — use `webUtils.getPathForFile`.

**Gate:** run a day of real work in it before adding anything else.

## Phase 3 — polish ✅

Built and verified by driving the real app. The agenda screen had already landed
in Phase 1, so what was actually left was Ctrl-K, a real shortcut set, and the
recurring/due-date loose end below.

**Ctrl-K searches the whole vault**, ignoring every filter — that is the only
reason to have it as well as the toolbar box, which narrows the current view, so
the two now say which they are in their placeholders. Matching is plain
substring, not fuzzy: over a few hundred items it is instant, and a fuzzy ranker
that surprises you is worse than one that occasionally needs another word. Words
are ANDed so a second word always narrows. Results rank by where the first term
landed — key, then summary, then category/labels, then description — with done
items sunk and a description snippet shown only when the match is somewhere the
row does not already display.

**Fifteen shortcuts, generated from one registry.** `shortcuts.ts` is read by
both the handler and the `?` overlay, because a hand-written cheatsheet drifting
from the handler is the standard way this feature rots. (Twenty-two now:
collapse added `h`/`l`, zoom added a Display group, and the board's `g` joined
it. The registry earning its keep is the point — every one of those seven
appeared in the overlay for free.)

**The cursor is not the selection.** The detail panel is `position: fixed` over
the right 520px, so if `j` also opened it, every keystroke would slide a panel
across the list being navigated. `selected` is the highlight and `detailKey` is
what the panel shows; `Enter` promotes one to the other, and an *already open*
panel follows the cursor the way a mail client's reading pane does. This cost no
changes to the three views at all — they already rendered `aria-selected`.

Each view's display order moved into `ordering.ts` so keyboard navigation walks
the order the eye actually sees; the agenda's is built over IPC, so it reports
its visible keys upward instead.

Three things worth remembering, all caught by running it rather than reading it:

- **A flex column will stack a fragment's text nodes one per line.** The palette
  put the summary and its snippet in a `flex-direction: column`, and the
  highlighter returns a fragment — so "Revenue widget double-counts refunds"
  rendered as three rows, split around the `<mark>`, with the mark stretched to
  full width. Inline content inside a flex column needs its own element.
- **The recurring section can only ever show a *later* due date.** `agenda()`
  partitions first: anything already past goes to `overdue`, anything inside the
  window to `due`. So the "also overdue" and plain "due" branches are unreachable
  today. They are kept deliberately, as the guard that stops a change to that
  partitioning from silently restoring the bare unexplained date.
- **`.section-range` is declared after `.due-overdue`**, so a row carrying both
  lost the overdue colour to source order at equal specificity.

## Phase 4 — in-app Claude ✅ verified against the real API

Built and driven end to end, including the API call itself: a real key was
entered and a draft was successfully requested and returned. See "Handoff:
first run with a real key" below — the call path is now proven, but the
specific checks that section calls out (date resolution, project inference,
vague-prompt behaviour) were not individually verified and are worth a look
if drafting ever produces a surprising result.

`apps/desktop/src/main/claude.ts` holds the call, `secrets.ts` the key. The key
is typed into the settings panel, sent to main once, and encrypted with
`safeStorage`; there is deliberately **no getter on the IPC surface**, so the
renderer cannot read it back even to mask it — verified by driving Replace and
watching the input come up empty. `setApiKey` refuses when `safeStorage` is
unavailable rather than falling back to plaintext.

**Structured outputs, not tool-use.** This plan said tool-use; `output_config.
format` is the mechanism for exactly this now and needs no tool loop. The
requirement that mattered — validate against `CreateItemInput` — is unchanged.

**Two schemas, on purpose.** Structured outputs cannot express `max(255)`, the
date regex, or the key format, so a schema derived from `CreateItemInput` would
silently drop the constraints worth keeping. The wire schema covers shape and
enums only; the core's schema stays the sole authority. Both directions of that
contract are checked: three representative drafts validate, and four malformed
ones are still rejected — including `notes` leaking through, which `.strict()`
catches, which is why `stripEmpty` drops it.

`parent` is deliberately absent from the wire schema. Guessing a parent key
invents a relationship the user did not ask for, and the form already has a
picker that only offers legal parents.

The draft is never written. It fills the create form and the user presses
Create — the confirmation step is the feature, not a formality.

Two things worth remembering:

- **The create form had no `labels` or `cadence` field**, but a draft can set
  both. Applying a draft that silently dropped them would have been a real bug,
  so the form gained them. It is now closer to the "built on `CreateItemInput`"
  the Phase 2 note claimed.
- **`effort: "low"` with thinking left on**, rather than thinking disabled.
  Drafting one task is not hard, but disabling thinking on this model is the
  more expensive lever — it can put a tool call or a `<thinking>` tag into the
  visible text, which here would land in the summary field.

## `disregard` — the second way an item can end ✅

A sixth status, for work that is closed because it is not going to happen. The
rules live in SCHEMA.md; what is worth recording here is what the choice cost.

Almost nothing, as it turned out, because `DONE_STATUSES` was already the
abstraction: the `open` filter, the agenda, and both sort comparators read it
rather than comparing against `"done"`, so making it a two-element array closed
every "is this still live" question at once. The renderer was the opposite —
three separate hand-written `=== "done"` checks, which is why it now has one
`isClosed()` reading the core's array.

Two decisions in it:

- **The transitions are looser than `done`'s.** `disregard` is reachable from
  everywhere, `blocked` and `done` included. The rule the existing refusals
  protect is that nothing may claim work that did not happen; choosing not to do
  something makes no such claim, and blocked work is the likeliest candidate for
  it. Sending it back through `todo` first would be ceremony.
- **A board column of its own, not folded into Done.** A column renders only the
  status it names, so a status with no column does not merge into another one —
  it vanishes, silently. Six columns overflow a narrow window and `.content`
  scrolls, which is the cheaper failure of the two.

The Jira side is a mapping, not a feature: `jira-map.example.yaml` gains a
`disregard` transition, commented, because "Won't Do" is the common name for it
and not a guaranteed one.

## Openable `file` and `folder` links ✅ — the first half of `PLAN-LINKS.md`

Steps 1 and 2 of that document's build order, which it says are worth landing on
their own. `file` and `folder` links rendered as dead text and attachments only
*revealed* in Explorer; both now open, through a single `openTarget` channel in
main.

The scheme allowlist came first, because it closes a live hole rather than adding
a feature: `setWindowOpenHandler` passed anything to `shell.openExternal`, and a
description or a link target can be written by an external Claude or by Notepad.
The link form now refuses a scheme off that list while you are still looking at
it, rather than storing one that could never be followed. Attachments keep an
extension refusal list on top, since opening is a stronger act than revealing.

**Steps 3–5 are not built** — `classifyLinkTarget`, `syncedRoots`, and the
OneDrive routing on drop. That is the half that actually prevents a synced
document being copied into `attachments/` and quietly forking, and `PLAN-LINKS.md`
is explicit that 3 alone would look finished and prevent nothing.

## Descriptions render as markdown, and edit as formatting ✅

An item's description *is* the markdown body of its file, and the create dialog
says so, but the panel passed it to `EditableText`, whose read mode is a button
holding the raw string — so every newline, bullet and heading collapsed the
moment you clicked away. The formatting survived on disk and survived a push to
Jira; it disappeared only where you read it.

**The grammar was not an open question.** `markdownToAdf` already defined which
markdown this project honours, so rather than a second, subtly different parser
for the renderer, it moved into `description.ts` — import-free, read by the app,
the ADF converter and the editor's schema alike. The panel cannot show, and the
toolbar cannot produce, formatting the push would drop.

**The risk this is built around is the round trip, not the editor.** These files
are written by things that are not this app, and `--git` commits every write, so
an editor that normalised on the way out would restyle prose its author wrote
deliberately and fill the history with commits nobody typed.
`isLosslessDescription` asks whether this exact text survives a parse and a write
byte for byte; only then is the rich editor offered, and anything else opens in a
plain markdown box saying why. Lossless or plain text, never lossy.

One deliberate departure reaches Jira: a newline inside a paragraph is a break
rather than a soft wrap, in the app and in the ADF alike, because people type
descriptions in a box and mean the line breaks they put there.

Three things only driving it caught, all of them collisions with a host element
rather than with the grammar: TipTap binds Mod-Enter to `hardBreak`, so Ctrl+Enter
deleted the selected word before the save handler ran — the three keys this field
claims are taken during capture now; a `<label>` around the field forwarded a
click on the prose to the source toggle, because a contenteditable is not a form
control and there was nothing else for the label to point at; and a selection that
took the trailing space with the word wrote `**bold **text`, which our parser
reads and CommonMark rejects. The space belongs to the sentence, not to the mark.

## Zoom, owned by the app rather than by Electron's default menu ✅

Ctrl+`−` zoomed out and Ctrl+`=` did nothing, which reads as a broken app rather
than an undiscovered chord. Neither key was ours: the default menu is still there
behind `autoHideMenuBar`, and its `zoomIn` role binds `CommandOrControl+Plus` — a
character a US layout only produces with Shift held.

`zoom.ts` claims the keys in main via `before-input-event`, which is what lets
them work with a text field focused; `preventDefault` also suppresses the menu's
own accelerator, so Ctrl+`−` is not applied twice. Both the physical `code` and
the produced `key` are matched, so layouts that move plus and minus still work.
The level is clamped to 58%–207% — past the ceiling the 900px minimum window
width starts clipping the board — saved to `settings.json` debounced so
auto-repeat does not hammer the file that also holds `vaultRoot`, and reapplied
on load, since Chromium keys its own zoom to a host and neither `file://` nor
localhost carries one worth trusting.

## Recurring work completes with a tick, not a status change ✅

Recurring items did not recur. `cadence` was a static tag that nothing read to
generate a next occurrence, and `agenda()` filters to open items, so marking a
daily task done removed it permanently. The only pattern that worked was leaving
recurring items in `todo` forever — which meant no record of whether the thing
was ever actually done.

That record had nowhere durable to live. The file carried `status`, a single slot
holding the current state rather than the fact that a completion happened, and
`updated`, which every edit bumps. Git was the sole history, and it is
deliberately optional here; even with it on, `updateItem` committed the literal
string `Update ${key}`, so a completion was indistinguishable from fixing a typo.

So completions live in the item's own frontmatter and status is left alone. **A
tick is not a transition**: `done` still means retire this item, which is right
when you drop a habit and wrong when you perform one. `tickItem` is idempotent,
because a double-click on a checkmark should not be a failure state, and
`untickItem` exists because a checkmark with no undo is a trap.

**The agenda rule is the part worth stating.** An item drops out of a window when
it is ticked for its current period *and* that period runs to the end of the
window. The simpler rule — ticked means hide it — is wrong in a way that is easy
to miss: doing today's daily task would empty the weekly agenda of it too, even
though it comes round again tomorrow, well inside that window.

Period arithmetic moved to `recurrence.ts`, which imports nothing, for the reason
`constants.ts` and `description.ts` are shaped that way: the renderer decides
whether to draw a row as ticked, and taking that from `util.ts` would pull
`node:fs` into a browser bundle. Reimplementing it renderer-side was the
alternative, and a tick the agenda and the UI disagree about is worse than no
tick. `completions` is absent from `pushableFields`, so a tick never marks a
pushed item as drifted.

The checkmark is in the agenda and the detail panel, **not on board cards**:
those sit inside a dnd-kit draggable, where a nested button competes with the
drag handler for the pointer. The cadence pill shows ticked state everywhere
instead, so a card still says whether this week's report is handled.

## Collapsing a subtree in the backlog ✅ built and driven

Promoted out of IDEAS.md. Renderer-only: no schema change, no IPC, nothing on
disk. Collapse is view state, the same as the toolbar filters, and is forgotten
when the window closes — an item's file never learns it was folded shut.

`backlogOrder()` had already done the hard half, so the change inside it is four
lines: a `collapsed` argument, and a `return` before the recursion.

**The set lives in `App.tsx`, not in `BacklogTable`.** `App.tsx` calls
`backlogOrder` a second time to build `orderedKeys`, the list `j`/`k` walk, and
the comment above it already stated the rule — a cursor stepping through a
different order than the eye sees is worse than no cursor at all. A table hiding
rows privately would turn every collapsed subtree into a stretch of the keyboard
walk where the highlight is off screen. So the set is passed into both calls,
and it holds keys rather than row indices, because the array is re-derived from
a fresh snapshot on every write.

**Collapse hides the children of a *visible* parent, and only that.**
`backlogOrder` promotes a child to a root when its parent is not in the filtered
set, precisely so nothing disappears silently; a collapsed key that is itself
filtered out must therefore not reach through and hide its children anyway. The
check sits inside `walk()`, on an item that has just been emitted, which gives
this for free — the line never runs for a parent that was never emitted. That is
why it is not a filter over the finished array, and it is the one rule here
worth a test.

**The cursor comes up to the parent** when the subtree it was inside closes.
Leaving it means the next `j` resumes from a row nobody can see. Whether it is
still visible is asked of `backlogOrder` itself rather than re-derived from
`parent` links in the handler: one answer to the question, and it cannot
disagree with what the table drew.

Two smaller calls, both from the idea doc:

- **A twisty only where there is something to collapse**, which `childrenOf`
  already knows — so `backlogOrder` returns `hasChildren` per row instead of the
  table asking a second time. Childless rows get a blank of the same width; the
  alternative is sibling summaries starting at two different offsets.
- **`h`/`←` and `l`/`→`**, pairing vim and arrow keys the way `j`/`k` already
  do. A row with no children is left alone rather than added to the set: it
  would hide nothing today and quietly hide something the day it gains a child.

Nothing prunes keys whose items have gone. A stale key matches nothing, and
keeping it means a subtree filtered out and then back in returns the way the
user left it.

**This gave the desktop app its first tests.** `ordering.ts` is pure, so seven
cases run under `node:test` via `tsx` — the same setup the core package uses,
no new runner. They cover the nesting rule above, which is the part that would
be easy to break later and impossible to notice. `tsconfig.test.json` is a third
pass rather than an extension of `tsconfig.web.json`, because that config sets
`"types": []` on purpose: renderer code must not see node's globals, or an `fs`
import into a browser bundle typechecks cleanly. Root `npm test` now runs every
workspace instead of only the core.

**Driven in the real app**, against the demo vault under an isolated
`--user-data-dir`, which is worth doing this way: the app remembers its vault in
`userData/settings.json`, so a driver that does not override that path opens
whatever real vault was last used. Twenty-five checks, including the two the
unit tests cannot reach — that clicking a twisty does not also select the row or
open the panel, and that `j` from a collapsed parent skips the rows underneath.

The one thing driving it caught was the twisty itself, and it was invisible to
every other kind of verification. At `font-size: 9px` in `--text-faint` it was
an 11×9px target rendering as roughly four pixels of ink — on screen it read as
dust on the display, not a control. Two separate mistakes:

- **Size.** A backlog row is 36px with a 22px content box, so the button now
  takes 16×20px of that and *nothing moves* — the row height is identical
  before and after. There was never a reason for the target to be small.
- **The codepoint.** `▸`/`▾` are the U+25B8 *small* triangles: most of their em
  is whitespace, so they need ~16px to carry the weight `└` carries at 12.5px.
  The full-size `▶`/`▼` look right at 11px, but they have emoji presentation
  variants and can arrive as a colour emoji on a machine whose font stack
  disagrees — so the small ones stay, at a larger size.

The other open question answered itself: the cursor coming up to a collapsing
parent reads as correct, not as the list moving, because the row it lands on is
the one just clicked. It also holds two levels deep — collapsing a grandparent
with the cursor on a grandchild lands on the grandparent.

## A type filter, on the backlog and the board ✅ built and driven

Promoted out of IDEAS.md. Renderer-only, like collapse: view state beside the
other toolbar filters, forgotten when the window closes, nothing on disk.

The mechanical half is one line in `filtered` — `if (types.size &&
!types.has(item.type)) return false;` — and that one line covers the board, the
backlog *and* the keyboard cursor, because `orderedKeys` is derived from the
same array.

**The filter means "show only these types", in both views.** The idea doc left
this open, expecting the board to want that reading and the backlog to want
"these types plus whatever ancestors place them". Three things settled it the
other way:

- **Neither use case that motivated the feature hits the problem.** Epics have
  no parents to lose, so "epics only" is a flat list either way. Subtasks are
  leaves, so "everything except subtasks" prunes without disturbing the tree at
  all. The flattening only bites when filtering to a *middle* type, and "show me
  the tasks" is a worklist request, not a structural one.
- **The backlog already flattens under a filter, and has since Phase 1.** Turn
  on "Hide closed" with a done epic and its children are promoted to roots by
  the same rule. Type filtering does not introduce the behaviour; it makes an
  existing one easier to notice.
- **The alternative puts rows on screen that do not match the filter**, which no
  other filter here does. That is a real cost, paid in every view, to rescue a
  case neither user story asks for.

Both halves of that ruling are now tests in `ordering.test.ts` — one asserting
the flattening happens, one asserting that excluding a leaf type leaves the
hierarchy standing. They assert nothing new about the code; what they add is a
name, so the flattening reads as a decision rather than as a bug someone finds
later and fixes.

**Toggles, not a select**, because "everything except subtasks" is one of the
two things worth asking for and a select cannot say it. Five chips styled as a
sibling of `.tabs`, since the toolbar should have one idiom for "a row of small
toggles". They are `aria-pressed` buttons in a `role="group"`, not a tablist:
selection is not exclusive here, and `aria-selected` would tell a screen reader
that it was.

**Empty means every type.** Starting with all five on and letting the user
deselect would make "no filter" unrepresentable and put an empty view one click
away. Empty-means-all makes the unfiltered state both the default and the place
turning the last chip off returns to.

**It is deliberately absent from the dangling-filter recovery** in the effect
above `filtered`, and the comment says so, because its absence otherwise reads
as an oversight. That effect exists because the project and reporter menus are
derived from the items, so an option can vanish under a live filter. `ITEM_TYPES`
is a constant; these cannot dangle.

**Driving it caught the one thing nothing else could**, the same way the twisty
was caught above. Every check passed and the control was still wrong: with all
five chips off — the state every user meets first — the group was five unadorned
words sitting in a row of bordered selects, and it read as a caption rather than
as something you could press. The tabs get away with a bare trough only because
one of them is always raised out of it; a group where *none* may be on has no
such anchor. One `1px solid var(--border)`, the same border the selects carry,
and it reads as a control. That border is load-bearing, not decorative.

Driven against the seeded vault under an isolated `--user-data-dir`, for the
reason recorded above — eleven checks, including that a chip click moves neither
the keyboard cursor nor the detail panel, that the chips are absent on the
agenda, and that the group sits level with the selects beside it. Also
screenshotted in both colour schemes: this machine reports
`prefers-color-scheme: light`, so the dark on-state would otherwise have gone
unlooked-at on the strength of `--accent-dim` being defined in both blocks.

## The detail panel's related items carry the status colour ✅ built and driven

Promoted out of IDEAS.md. `StatusPill` was already the one place a status
becomes a colour, and every view used it except the one screen devoted to a
single item's relationships: Children drew the lozenge without the `.dot`, and
Links and "Linked from" carried no status at all.

Children and backlinks were free — `getRelated` already hands back full `Item`s.
The Links section is where the decision was, because `item.links` records a key,
not an item.

**Statuses for `item` links are resolved in main, against the whole vault.** The
renderer looked like the obvious place and is the wrong one: `ItemDetail`'s
`items` prop is `visibleItems`, which drops hidden projects, so a link pointing
into one would resolve to nothing and the absent pill would read as "no status"
rather than "not shown here". `vault-service` holds the vault unfiltered, and
this is the precedent `backlinks` already set — `vault.backlinks()` does not
filter hidden projects either, so this panel could already name an item the rest
of the window says is not there.

So this panel shows relationships across a boundary every other view honours.
That is now chosen rather than inherited, and it is paid for on screen: a row
whose key is not in `items` gets a `not shown here` note. Clicking such a row
still closes the panel — `App`'s `gone(detailKey)` recovery drops a selection
outside `visibleItems` — and that papercut predates this and stays. The note is
what makes it legible before the click rather than after it.

**Three states, because collapsing any two of them lies.** `getRelated` returns
`Record<string, Status | null>`, and `RelatedStatus` reads it as:

- `undefined` — the round trip has not answered. Not a hypothetical: the panel
  renders before the IPC lands, so treating "no status" as "deleted" flashed
  `missing` on every open.
- `null` — answered, and the target is gone. `addLink` validates the target
  exists and `doctor` checks for dangling item links anyway, because deleting
  the other end still happens; the row says `missing` rather than leaving a
  pill-shaped hole.
- a `Status` — the pill, in the same colour every other view uses.

One component for all three sections, so they cannot drift apart on what a
missing or an out-of-window target looks like. The two questions have different
sources on purpose — the status from main, which holds everything; `inWindow`
from the `items` prop, which is what this window admits exists. Same split the
parent field makes with `offProject`.

**No CSS.** `.link-row` is a left-packed flex row with no `margin-left: auto` on
`.clear-btn`, so the pill drops into the existing gap; `.row` already ends with
a pill everywhere else; `.field-note` already existed.

**Driven in the real app** against a fixture vault holding all three cases at
once — five children in five statuses, a link to a deleted item, and a link plus
a backlink into a hidden project. Worth recording how, because the usual recipe
did not apply: `playwright-core` is not installed, so instead of
`_electron.launch` the driver spawns Electron with `--remote-debugging-port` and
speaks CDP over Node's global `WebSocket`. No new dependency. The isolated
`--user-data-dir` is still the load-bearing part, and it doubles as the way in:
seeding `settings.json` under it points the app at the fixture vault without
touching the first-run picker.

Building that fixture turned up a rule worth knowing: **`project hide` refuses
while any item is open**, so a hidden project reached by the normal path only
ever contains closed work. The `in_progress` item behind the curtain had to be
closed, hidden, then reopened via the CLI — which is exactly the cross-boundary
write the parent field's `offProject` comment already describes.

## The board groups into one band per project ✅ built and driven

Promoted out of IDEAS.md. Renderer-only, like collapse and the type filter: view
state behind `g`, forgotten when the window closes, nothing on disk.

A board column mixes projects, and Phase 2 records the two bugs that came of
that — ranks compared across projects, and a drag that appeared to reshuffle
everything. The fix there was to *sort* by project inside each column. This is
the same information drawn as structure instead: `boardLanes` returns a list of
bands, each a full row of status columns, and the grouped board renders one per
project in sidebar order.

**One function for both modes, and it is the same one `orderedKeys` calls.**
Ungrouped is an early return — a single lane, `project: null`, holding the
columns the board already drew — so the flat board is now a special case of the
grouped one rather than a second code path. That matters because `App.tsx` calls
`boardLanes` again to build the keyboard order, and the rule the collapse work
set still holds: the cursor walks the order the eye sees, and the only way to
guarantee that is for there to be one answer to what the order is.

**Grouping turns that order from status-major into lane-major**, which is the
whole point of the flattening being derived rather than written twice. With
bands on screen, walking every project's To do column before any project's In
progress column would send the cursor back up the page. There is a test for
exactly this, because it is invisible until someone presses `j` eleven times.

**`project: null` rather than a sentinel key** for the ungrouped lane. It is the
one value a project key can never be, so nothing downstream has to know which
made-up string means "all of them" — and `laneAllows` reads it directly: a null
lane accepts any card, a named lane accepts only its own project's.

**A project with no cards in the filtered set gets no lane.** "Hide closed" is a
filter and it is on by default, so the alternative is a screen of empty bands
with the real cards buried among them. An *unknown* project still gets one, at
the end, sorted among its fellows — `boardColumns` already refused to drop a
card whose project the sidebar does not know, and a lane that silently swallowed
one would break the same promise.

Three things worth remembering:

- **The lane header counts its own cards, not the project's open items.**
  `ProjectSummary.openItems` is computed over the whole vault *and* counts only
  open work, so it disagrees with the cards under it in two directions at once —
  with Hide closed off, a band of twelve headed "7".
- **`--columns` is set from `BOARD_ORDER.length`, not written as `6` in the
  CSS.** The status names are drawn once, sticky, above the lanes — and the
  header row and every lane are *separate* grids, because a sticky element
  cannot escape its own grid area and one big grid gave it nowhere to travel.
  Separate grids have to be told the same track count or the names stop sitting
  above the columns they name, so `BOARD_ORDER.length` feeds both. This is the
  third place `BOARD_ORDER` has turned out to own something (see `disregard`,
  and `pieces.tsx`'s note about vanishing cards); the "Scheduled" idea in
  IDEAS.md prices a seventh status against it.
  *Found while writing this up:* the comment at that line said a seventh status
  would wrap the extra header cell onto the lanes' row, which two separate grids
  cannot do. Corrected in place — the reason is real, the mechanism was not.
- **The intra-column reorder walk was left exactly as it was.** Grouped, every
  card in a lane shares a project, so the search for the nearest same-project
  neighbour finds the drop target on its first step and reduces to "after the
  card you dropped on". Ungrouped columns still interleave, so the walk is still
  load-bearing there. One path that is exactly right in both modes beats two,
  which is the same call Phase 2 recorded making.

**`g` is gated on the board** rather than bound globally. It is the only view
with lanes, and a key that silently changes something two views away is worse
than one that does nothing. It appears in the `?` overlay for free, under
Display — the registry earning its keep for the sixth time.

**Eleven tests**, which is why the desktop suite went from nine to twenty. They
cover the two claims nothing else could check: that every item appears exactly
once whether grouped or not, and that grouping is what turns the keyboard order
lane-major.

## Starting something date-stamps it ✅ built

Promoted out of IDEAS.md. `startDate` was stored, editable and pushed to Jira,
and nothing ever wrote it except a person typing into the detail panel. Nobody
types the date they started something on the day they start it, so the field was
empty on exactly the items being worked — which is what made it useless as the
filter the "Scheduled" idea still wants it to become.

**The rule lives in `updateItem`, and that is the whole implementation.**
`transition()` is a one-line delegation to it, so the board drag, the detail
panel's status control, `vault done`/`vault disregard` and
`vault_transition_item` were never the risk. The risk was the callers that skip
`transition` entirely and patch `status` directly: `vault_update_item` and
`vault set --status`. A rule written inside `transition` would have looked
complete while missing both — the two least likely to be checked by hand. The
desktop `vault:update-item` IPC is a third, latent: it passes `patch: unknown`
through unfiltered, so nothing but `UpdateItemInput` stops a status arriving that
way, and now it would be handled if one did.

**Any move into `in_progress`, not `todo → in_progress`.** `TRANSITIONS` reaches
`in_progress` from every other status, and `todo → blocked → in_progress` is the
ordinary shape of picking up work that was waiting on somebody. The narrow rule
never fires there and leaves the item in progress with no date, which is the case
it exists to fix. "Unless already set" makes the broader rule identical
everywhere else.

**Skipped, not clamped, when it would collide with `dueDate`.**
`ItemFrontmatterSchema` rejects `startDate > dueDate`, and it refines the merged
object, so stamping an overdue item would fail the whole write — including the
status change — and blame two dates the user never typed together. Dragging an
overdue card into In Progress worked before this and still does. A convenience
must never be why an action fails, so it yields. The cost is honest and worth
stating: the items likeliest to be started late are the ones this does nothing
for. Due *today* still stamps, since the check is strict `>`.

**Creation too**, because `CreateItemInput.status` takes any status and there is
no transition to hang the rule on. `vault new --status in_progress` is the only
live route in — `vault_create_item` has no `status`, the desktop dialog sends
none, and `DRAFT_SCHEMA` has neither `status` nor `startDate` — but discovering
that gap later would have been worse than closing it now. (It was not later
for long: `vault_create_item` and `vault_scratch_promote` took `status` once
agents needed to file a release record straight into `in_review`, and an item
born `in_progress` through them is dated by this same rule.)

Two writers were left alone deliberately. `restoreItem` and `rekeyItems`
re-serialize frontmatter straight through `writeAndIndex`, carrying `status`
verbatim, so an item trashed while `in_progress` comes back untouched: restoring
is not starting, and renaming a project is not either.

**It drifts pushed items, and that is now safe.** `startDate` is in
`pushableFields` while `status` and `rank` are not, so this is the first time a
plain status change can flip an item to `drifted`. Investigating this idea is
what turned up why that used to be dangerous — `buildPushPlan` checked only
`state === "pushed"`, so a drifted item was re-drafted as a duplicate issue with
no warning. That is fixed separately, and it was a prerequisite rather than a
side note.

`todayIso()` is local-time, built from `getFullYear`/`getDate`, so a late-evening
start records today rather than tomorrow. It takes the date as a parameter for
the same reason `tickItem` does.

One limit accepted rather than engineered around: `updateItem` clears fields by
mapping `null` to `undefined`, so "no `startDate`" cannot distinguish "never had
one" from "deliberately emptied". Clear it, cycle through `blocked`, and it comes
back. The rule reads the *merged* value, so at least clearing it and moving in
the same call does not immediately refill it.

## Links count as drift, and the check moved down a level ✅ built

Found by auditing IDEAS.md against the code rather than by using the app, which
is worth saying because it was invisible from the outside: nothing failed, an
item simply stayed silent when it should have spoken up.

`buildDescription` puts every one of an item's `links` into the Jira description,
under a `## Links` heading — that is what `PLAN-LINKS.md` gotcha 12 meant by
"links are pushed". But `pushableFields`, which is the hash deciding whether a
pushed item has drifted, omitted `links` entirely. So adding a link to a pushed
item changed what Jira *should* hold and changed nothing the plan could see:
`buildPushPlan` read it as "Already pushed as ENG-412 and unchanged since" and
skipped it. Not a wrong answer on screen — no answer at all.

That also made `SCHEMA.md`'s flat claim that "`contentHash` covers only the
fields that actually get pushed" false in exactly one case, which is the kind of
sentence that stays trusted precisely because it reads as a definition.

**IDEAS.md had this backwards and now says so.** Its caution paragraph told the
next reader that `PLAN-LINKS.md` was wrong about links causing drift and to
"check the field list rather than the prose". The mechanism it describes is
right and the conclusion was not: the field list was the thing that was wrong,
and the prose it warned against was describing correct behaviour that had never
been implemented.

**Links are flattened to strings before hashing, and this is not a style
choice.** `contentHash` hands `Object.keys(input).sort()` to `JSON.stringify` as
the *replacer* argument, and an array replacer filters object properties at
every depth, not just the top. Raw link objects would have hashed as
`[{"type":"url"}]` — `target` and `label` dropped, `type` surviving only because
it collides with the top-level field of the same name. The naive version
typechecks, passes a test that changes a link's type, and detects nothing else.
Every other value in `pushableFields` is a primitive or an array of strings,
which is why this never came up before; a comment now says so, because the next
field added there will face the same trap.

**Not sorted, unlike `labels` and `components`.** The footer renders links in
array order, so their order is part of what reaches Jira.

**The check moved from `updateItem` into `persist`, and that is most of the
value.** `addLink` and `removeLink` build the next item themselves and go
straight to `persist` — they never pass through `updateItem` — so the hash fix
alone would have left the *label* saying `pushed` while the plan correctly
re-drafted the item. Two surfaces disagreeing is worse than one being wrong.
`persist` is the funnel Phase 0.5 built for exactly this reason, and the
argument is the one the `startDate` rule already made: a rule one level up looks
complete while missing the writers least likely to be checked by hand.

Moving it is safe in a way worth recording rather than re-deriving. Of
`persist`'s ten callers, `createItem` carries `state: "never"`, `tickItem`,
`untickItem`, `addComment` and `moveItem` touch nothing pushable, and
`markPushed` re-hashes the item it just stamped and finds it equal. The two
writers that reach `writeAndIndex` directly stay excluded on purpose: respacing
only rewrites `rank`, and `rekeyItems` is a project rename, where a local key
changing is not a claim about Jira's copy.

**`addAttachment` is the tenth caller, and it is deliberately left alone.** It
looks like the same shape as links — `buildPushPlan` carries an `attachments`
list, so attaching a file to a pushed item does change what a push would do —
but the resemblance stops at the surface. Links are *content*, rendered into a
description field that a re-push overwrites; attachments are uploaded by a
separate call that appends, so an item marked `drifted` for a new attachment
would be telling the user Jira is stale while offering a remedy that duplicates
every file already up there. Making that honest needs a push that can upload
attachments incrementally, which is Phase 5's problem. Recorded here so the
asymmetry reads as a decision rather than as the same oversight left half-fixed.

Still one-way. Nothing moves `drifted` back to `pushed`, because only a real
push can say Jira has caught up — and `buildPushPlan` already compares hashes
rather than trusting the label, so a reverted item is skipped correctly despite
reading `drifted`. The detail panel's stale pill is unchanged, and is still
IDEAS.md's to fix.

**Four tests.** A link added after a push drifts the item and reaches the plan's
warnings; retargeting a link drifts it; relabelling one drifts it while leaving
the stored baseline hash alone. Those middle two exist because the replacer trap
is exactly what a careless fix falls into, and it passes a test that only ever
changes a link's type.

The fourth guards the other direction, and is the one that would fail silently
years from now. Moving the check into `persist` means it runs *before*
`writeAndIndex` parses, while `markPushed` stamped a hash of an already-parsed
item — so the two agree only as long as nothing in `LinkSchema` defaults or
transforms. Nothing does. If that ever changes, every pushed item carrying a
link would read `drifted` after any edit at all, and a test asserting that a
comment and a reorder leave a linked, pushed item alone is what says so out
loud. The suite is at 84 — 64 in the core, 20 over the app's `ordering.ts`.

## `doctor` checks that attachments resolve, and the tool descriptions name synced storage ✅ built

Two entries from IDEAS.md, picked up together because both are the same failure
shape — something recorded in a way that cannot be queried, or recorded and then
silently untrue — and both were small enough to need no external instance, no
schema change, and no new design decision.

**`doctor` gained a third check.** Beside the existing dangling-parent and
`link.type === "file"` checks in the `doctor` loop (`cli.ts`), a new loop over
`item.attachments` calls `vault.resolveAttachment()` and `fs.access()`s the
result, reporting the item key and the stored POSIX path — not the resolved
native one — when it fails. What this proves is narrower than it sounds: a
passing check means the file at that path exists, not that it is the *right*
file. A `copy: true` attachment silently replaced by a same-named file passes
just as cleanly as one that was never touched. Content is not verified, only
presence.

**The loop that check runs in was also capped at 500 items,** silently, since
`vault.listItems({ limit: 500 })` is bounded by `ItemFilter.limit`'s `.max(500)`
(`schema.ts:317`) while the `doctor` usage line promises "Validate every file and
report problems" (`cli.ts:47`). Fixed by paging with the `total` that `listItems`
already returns, stopping when `offset >= total` or a page comes back empty —
the latter guard is what keeps this from looping forever if the two ever
disagree, which they shouldn't but cost nothing to guard against. Only the
cross-reference checks were capped; parse errors come from `load()` and always
covered every file. The fixture vault is 15 items, so this is verified at
fixture scale, not at 500.

**The two MCP tool descriptions (`vault_link_item`'s `url` line,
`vault_attach_file`'s `copy` line) now name OneDrive, SharePoint, Google Drive,
and Dropbox explicitly,** and `SCHEMA.md`'s Links section carries matching
wording plus a one-line note that share URLs with `?e=`, `?d=`, or
`guestaccess.aspx` are capability URLs a `--git` vault with a remote will
happily commit. This does not contradict `PLAN-LINKS.md` gotcha 3, which
concludes the CLI, MCP tool descriptions, and `SCHEMA.md` table "need no
changes" — that ruling is about the *schema*: storing OneDrive as `type: url`
requires no format change, and still doesn't. This edit is not a schema change;
it exists because a model given no instruction writes the URL into the
description body instead, where it cannot be queried. Guidance, not a guard —
the guard is `syncedRoots`, and it stays unbuilt (`PLAN-LINKS.md` build steps
3–4). IDEAS.md's OneDrive entry is trimmed to record only what remains.

No test file changes. `doctor`'s two existing sibling checks were untested
CLI-level behaviour before this, and stayed that way — verified by driving the
command against the fixture vault instead.

## Bulk edit in the backlog ✅ built and driven

Shaped in its own working document rather than filed as a phase, because there
were real decisions in it. That draft was never committed, so this section is
the record of it. Scope, settled up front: status, assignee, reporter,
priority, due date and labels, in the backlog table only, under one git commit
per batch.

**The write happens in one place in the main process, not a renderer loop over
`updateItem`.** The obvious implementation already exists as a pattern — `useVault`'s
undo path loops `updateItem` over a list — and looks free. Twelve items on that
path costs twelve of each of: a `vault.load()`, a `git add -A` plus `git commit`
subprocess pair, another `load()`, a whole snapshot pushed at the renderer, and a
React re-render, with the chokidar watcher firing throughout. `writeAndIndex` is
private, so assembling a batch from the app side was never on the table — it has
to live inside `Vault`, which is the fact that shaped everything else.

**Two passes, because there is no rollback.** `writeFileAtomic` is atomic per
file only, and a throw partway through a loop would leave the earlier files
written with nothing to undo them. `Vault.updateItems` builds and validates every
candidate in memory first — nothing touches disk until the whole set is known to
be acceptable — then writes every candidate and commits once. A genuine I/O
failure partway through the write pass still commits whatever reached disk before
rethrowing, so a crash mid-batch cannot leave written files outside the audit
trail `--git` exists to provide.

**`updateItem` and `updateItems` now share one `mergeUpdate` step**, pulled out of
the old `updateItem` body: the patch parse, the transition and parent checks, the
field merge, and the `in_progress` start-date stamp. A copy would have passed
review and then silently stopped stamping `startDate` the next time that rule
changed; sharing it means the bulk path cannot drift from the single-item one on
any of the four.

**The status control offers only the intersection of what every selected item can
legally reach, not a raw list of every status.** A selection holding a `todo` and
a `done` item does not have "the legal moves"; it has an intersection, which can
be empty. `commonTransitions` builds this on `canTransition` rather than
intersecting `legalTransitions` arrays directly, so that an item already at the
target status is never the reason the whole set is refused — "set everything to
done" must not choke on the one item that already is. Driving it turned up a
fact worth recording rather than changing: `disregard` is reachable from every
other status in `TRANSITIONS`, so the intersection can never actually come up
empty through this UI today — the fully-disabled state is correct and
unit-tested, just not reachable with the current transition table. Left as is;
narrowing `TRANSITIONS` to make the disabled state reachable would be solving a
problem the feature does not have.

**Labels take a `mode` — add, remove, or replace — instead of the whole-array
replace `UpdateItemInput.labels` uses everywhere else.** For one item at a time,
replace is fine: the detail panel shows you the current list while you edit it.
For twelve it is almost never what is meant — "add `blocked-on-legal` to these
twelve" would otherwise silently drop every label the twelve already had. The
patch resolves per item, into a plain array, before `mergeUpdate` ever sees it —
so `UpdateItemInput` is untouched and the CLI and MCP server do not inherit set
arithmetic nobody asked them for. Duplicates fold on add and replace; removing a
label an item never had is a no-op, not an error.

**The checked set is a third notion of "which item", beside the keyboard cursor
and the detail panel, and deliberately so.** Folding it into the cursor would
mean every `j` throws away a twelve-item selection, which defeats the cursor's
whole job of moving freely. It is pruned against `visibleItems`, not against the
filtered view: a bulk edit routinely pushes its own targets out of the filtered
table — set twelve items to `done` with "Hide closed" on and they all vanish from
the rows on screen — and the selection has to survive that rather than being
silently discarded as a side effect of the edit that just ran. Where the two
diverge, the bar says so: "12 selected — 3 not shown here."

**`Escape` gained a first rung.** It already closed the detail panel, then
cleared the cursor. A checked selection now clears before either of those, the
same order Gmail and Finder use — otherwise dropping a twelve-item selection
costs as many `Escape`s as the panel does.

**`Space` was free to take.** `x` already means delete, so the Gmail/Linear
convention of `x` for toggle-selection was never available here. `Space` toggles
the row under the cursor; `Shift+J`/`Shift+K` move the cursor while extending the
selection from an anchor, arriving as plain `"J"`/`"K"` since the existing
keyboard gate excludes Ctrl/Meta/Alt but not Shift, so the gate itself needed no
change.

**No MCP or CLI surface for this, yet.** An agent that wants to update a dozen
items can already call `vault_update_item` a dozen times, and pays a dozen
commits for it. Recorded as an asymmetry rather than assumed away — see the list
in the README.

**Left alone deliberately: board and agenda multi-select, bulk delete, bulk
move-to-project, and bulk tick.** The board's cards are already dnd-kit
draggables and droppables; layering checkbox selection over that is a second
design problem, not a second checkbox, and is worth revisiting once the backlog
version has been lived with. `moveItemsToProject` re-keys the whole subtree, so
every key in a bulk selection would go stale the moment the first call in a batch
returned — the same objection `README.md` already raises against letting a stray
drag re-key an item, just at bulk scale, and bulk delete is technically easy
enough that it is excluded for the same reason rather than a separate one.
Ticking is per-cadence and per-period, so a mixed selection has no single
meaning for it.

Driven against a freshly seeded vault under an isolated `--user-data-dir`, over
CDP rather than `playwright-core` (not installed): a shift-click range checks
exactly the rows between two clicks, in both directions, and a collapsed
parent's hidden children are never included even when the range spans past them.
A `todo`/`in_progress` mix narrowed the status control to the two statuses both
can reach; a fourteen-item batch landed as exactly one commit. `Escape` cleared a
live selection before it touched an open detail panel, and only closed the panel
on the second press. Turning on "Hide closed" and bulk-closing two open items
reported how many were no longer visible rather than letting them vanish with
nothing on screen explaining why. The keyboard cursor sat on the same row after
the batch edit that it sat on before. Screenshotted in both colour schemes.

The suite is at 96 — 69 in the core, 27 over the app's renderer logic, the newest
of them `selection.ts`'s range and status-intersection functions for the same
reason `ordering.ts` has its own: this is renderer logic where a wrong answer is
invisible, and the wrong rows would simply be selected with nothing on screen
looking broken.

## OneDrive documents stay in OneDrive ✅ built, not yet driven

Steps 3–4 of `PLAN-LINKS.md`, landed together because that plan is emphatic
that step 3 alone ships something which looks finished and prevents nothing.
The failure being prevented: copying a synced document into `attachments/`
produces a second version that starts diverging the moment either is edited,
of a file whose entire point is that there is one of it.

**The rule lives in the core, the knowledge does not.** `VaultOptions.syncedRoots`
is a list of absolute paths, empty by default, and `addAttachment` refuses
`copy: true` from inside one. Discovering *where* OneDrive syncs is Windows-shaped
and per-user, so `apps/desktop/src/main/synced-roots.ts` reads the
`OneDrive`/`OneDriveCommercial`/`OneDriveConsumer` variables and falls back to
`HKCU\Software\Microsoft\OneDrive\Accounts\*\UserFolder`, then hands the union
in at startup. Both sources are read because they fail differently — the
variables are missing for a process that started before OneDrive did, and the
registry is the only place a second account reliably appears. Roots that no
longer exist on disk are dropped, so an unlinked account cannot leave a stale
key refusing copies from what is now an ordinary directory.

**Refuse in the core, downgrade at one surface.** `addAttachment` throws, naming
`copy: false` as the way through, so the API never quietly does something other
than what was asked. The drop handler is the single exception: a drag carries no
dialog in which the choice could have been made, so main links the file in place
and the panel says so in a dismissible note. The file picker's "Copy in" *was* an
explicit choice, so there the refusal stands and reaches the error toast intact.

**No new link type, and the enum is the reason.** Adding `onedrive` to
`LinkSchema.type` would make every item carrying one unparseable to an older
build — `snapshot.errors`, gone from every view — and running the app against a
globally-installed MCP server at a different version is the normal state, not an
edge case. OneDrive links are stored as `type: url`; the row derives its
"onedrive" chip from the target, which is the only thing the separate type would
have bought. The same argument kills the `removeLink` collision gotcha 8 warns
about, since there is never a second URL-shaped type to collide with.

**A split the plan did not anticipate.** The proposed shape put
`classifyLinkTarget` beside `isSyncedPath` in one core module. That cannot work:
the sync-root comparison needs `node:path`, the renderer is sandboxed and bundles
for Chromium, and the link form is exactly where the classifier is needed. So the
string-only half is its own leaf entry point, `todo-vault/link-target`, importing
nothing — the same reason `constants` and `recurrence` are separate — and
`links.ts` keeps the path logic. Verified by grepping the built renderer bundle:
the OneDrive hostnames are in it and `node:path` is not.

**Two dead gestures now work.** Dropping a folder used to throw and fail the
whole drop, because `addAttachment` accepts files only; directories now route to
`folder` links. Dragging a document out of the OneDrive *web* UI used to do
nothing at all, because `dataTransfer.files` is empty for it; `text/uri-list` is
read when there are no files, and non-http schemes are dropped rather than stored
as links that would be refused on click.

**The suite is at 103** — 73 in the core, 30 over the app. The new ones cover
`syncedRootFor` against nested, sibling and case-differing roots (the sibling
case is the one a naive prefix match gets wrong: `…\OneDrive` must not swallow
`…\OneDrive - Contoso`), `classifyLinkTarget` across all three OneDrive URL
shapes plus a SharePoint library and a Windows path — which parses as a URL,
drive letter as scheme, and is the case most likely to be misread —
`addAttachment` refusing and still linking, `parseUriList`, and the two
discovery parsers.

**Discovery is proven on this machine; the gesture is not.** `discoverSyncedRoots`
was run for real and returned `C:\Users\bisch\OneDrive`, with the environment
variables and the registry agreeing and deduplicating to one root; a path inside
it resolves to that root and a path outside it resolves to nothing. That was the
seam most likely to be quietly wrong, because its failure mode is silent — a
synced file copied in as though nothing were special about it, which is exactly
what this exists to prevent — and `reg query`'s real output does match what
`parseUserFolders` expects.

What has *not* been done is dropping an actual file out of that folder onto the
detail panel and reading the note, or pasting a share link into the link form
and watching the warning behave. Both are UI paths with tests underneath them
and no verification above them. Note also that this account is consumer OneDrive
only — `OneDriveCommercial` is empty here — so the two-account case the registry
fallback exists for has never actually been exercised.

## Two more agenda scopes ✅ built and driven

Two of the three from `IDEAS.md`: `twoWeeks` (this week and next, as one
fourteen-day window) and `next30Days` (rolling, today plus thirty). `nextMonth`
was deliberately left out and stays in `IDEAS.md`, which now holds only it.

**The list became a constant, which is the part worth keeping.** The idea entry
counted six places where the `AgendaScope` union was retyped by hand with
nothing forcing them to agree, and it was right — but paying that tax twice more
was the wrong move when the fix is smaller than the tax. `AGENDA_SCOPES` now
lives in `constants.ts` beside `ITEM_TYPES` and `STATUSES`, `AgendaScope` is
`(typeof AGENDA_SCOPES)[number]`, and every other site imports rather than
restates: `mcp-server.ts` does `z.enum(AGENDA_SCOPES)` exactly as it already did
for the other enums, `shared/api.ts` aliases `AgendaSection["scope"]`, and
`cli.ts` uses the type for both the argument and the phrase record. `constants.ts`
is the right home rather than `vault.ts` because the renderer's `<select>` and
the zod enum both need the values and neither can import `vault.ts` — that file
pulls `node:fs` into a browser bundle.

The payoff is not tidiness, it is that `ranges` is now `Record<AgendaScope, …>`:
a scope in the array without a range fails the typecheck instead of arriving as
`undefined` and dying in a destructure. That failure mode was reachable from the
CLI until now — `vault agenda nextmonth` threw a `TypeError` about destructuring
undefined. It is checked against `AGENDA_SCOPES` and names the six valid scopes
instead.

**`twoWeeks` is one range, not two stacked.** The trap the idea entry called
out, restated where it can bite: `overdue` is `open.filter(dueDate < reference)`
and does not read `to` at all, so `agenda("week")` and `agenda("nextWeek")`
return identical overdue lists and a caller-side merge shows every overdue item
twice. The dedup — `alreadyListed`, and overdue winning the tie against an item
due earlier in the same window — only holds inside one call. So this is a real
entry in `ranges`, `startOfWeek(reference)` to `+13`, and the test asserts both
the fourteen-day span and that no key appears in two sections.

**`next30Days` earns its place against `month` at the end of the month.** Both
carry `["daily", "weekly", "monthly"]` and on the 1st they nearly agree, which
is why the test uses the 28th: `month` has three days left and returns nothing,
while the rolling window still reaches a month out and finds the work. The MCP
description says this in as many words, because "what's coming up in the next
month" and "what's left this month" are the same sentence to a model otherwise.

Neither scope needed a change to `isSettledForWindow`. Both put `reference`
inside their own window — `next30Days` at its start, `twoWeeks` in its first
half — which is the already-proven case, and neither inherits the
`cadencePeriod` subtlety that makes `nextMonth` the awkward one. That analysis
survives intact in `IDEAS.md` for whoever builds it.

**The suite is at 105** — 75 in the core, 30 over the app. Two new tests:
`twoWeeks`'s span, its cadence set (monthly does not come round inside a
fortnight), and the no-double-count assertion; `next30Days`'s inclusive
thirty-day boundary, that a monthly cadence recurs inside it, and the
end-of-month divergence from `month` in both directions.

**Driven at the CLI and in the app.** `vault agenda twoWeeks` and
`vault agenda next30Days` were run against the example vault and their headers,
ranges and sections read correctly — "Due this week and next (2026-08-03 to
2026-08-16)", "Due in the next 30 days (2026-08-03 to 2026-09-02)" — and the
unknown-scope error was triggered on purpose. Both new `<option>`s were then
picked from the dropdown in a running window, and their `SCOPE_PHRASE` headings
render as "Due this week and next" and "Due in the next 30 days" with the
matching "Recurring …" below. One thing to know if the typecheck ever seems to
lie: the desktop workspace resolves `todo-vault` through `packages/core/dist`,
so a change to `constants.ts` does not reach it until
`npm run build -w todo-vault` has run — the first typecheck of this change
failed for exactly that reason and not for any fault in the code.

## A long agenda window subdivides ✅ built and driven

The complaint behind it: `next30Days` and `month` return a flat list, and a flat
list of fifteen dated items is not a month — it is fifteen dates the reader has
to hold in their head to see the shape of.

**Ranges, not groups.** `AgendaSection.bands?: { label, from, to }[]`, present on
`due` and only for the scopes long enough to want it. It carries no items:
`items` stays one flat list and a band is the slice of it inside that range.
That works because `sortByWorkOrder` compares due dates before anything else and
everything in a `due` section has one, so the list is already in date order and
a band is a contiguous run — nothing re-sorts, and appending the bands back
together reproduces the order the section already had, which is what leaves the
desktop keyboard walk untouched. The alternative — bands carrying their own
items — would have doubled an agenda payload the MCP server has to fit in 24k
characters, to say something every consumer can already derive.

The compatibility property is the point of the shape: a consumer that ignores
`bands` reads exactly the agenda it read before they existed, so the CLI's
`--json`, `SCHEMA.md`'s "up to three sections", and the section `kind` all still
mean what they meant.

**Decaying resolution, not one band per week.** `twoWeeks` gets This week /
Next week, `month` gets This week / Rest of the month, `next30Days` gets This
week / Next week / Later. The rejected design was a band per calendar week,
which sounds more uniform and is not: a thirty-day window opening on a Wednesday
touches six calendar weeks with a partial one at each end, spending six headings
to repeat what the date beside each row already said. These are two or three
whatever day it is, and the first is always the current week because that is the
horizon that can be acted on. `twoWeeks` is the two-band case of the same rule
rather than a rule of its own, so "This week" means one thing everywhere.

**Two edges that needed deciding rather than falling out.** The first band
starts at the current week's Monday, not at the window's own `from` — they
differ only for `month`, where a band running from the 1st would be a nine-day
"this week" on the 3rd. Nothing is lost, because anything due before the
reference date is overdue and left the section already. And when only one band
survives clipping — the last week of a month, where "this week" has swallowed
what remains — `bandsForWindow` returns `undefined` rather than one band, since
a single band is the section again with a second heading on it.

**Where the renderer's half lives.** `groupIntoBands` went into `ordering.ts`
beside `backlogOrder` and `boardLanes`, not into `Agenda.tsx`, so the desktop
suite can test it — that file is where the pure "how do rows arrange" functions
live precisely because their failures are invisible on screen. It renders each
group as a `Fragment`, so an unbanded section produces exactly the DOM it did
before, and it places a key no band covers in the last band rather than skipping
it: a row in a slightly wrong band is a display bug, a row silently dropped off
the agenda is a missed deadline.

**Empty bands are dropped**, matching what `populated` already does to an
emptied section. The cost is real and worth writing down: a clear week now says
nothing rather than saying it is clear. What partly covers it is that the
surviving heading still narrows the claim — a `next30Days` agenda showing only
"This week" is telling you the next three weeks are empty.

**The suite is at 114** — 78 core, 36 desktop. Core: which scopes band and which
do not, the clipping at both a month's end and its ragged start, a Sunday
reference where "this week" is one day, and that every due item is claimed by
exactly one band. Desktop: the contiguous cut, order preservation, the empty
band dropping, and both fallbacks — an uncovered key and an item missing from
the map — landing rather than vanishing.

**Driven at the CLI and in the app.** A scratch vault with due dates spread
across all three bands was run through `twoWeeks`, `month` and `next30Days` at
the CLI, each printing its own shape, and then opened in the desktop app with
each scope picked from the dropdown. The headings render as designed: band
titles a step down from the section title, one note per section rather than per
band, and each band its own rows card. `month` showed six items to
`next30Days`'s seven — the 1 September item correctly outside the calendar
month — and its first band read `2026-08-03 → 2026-08-09` under a section
reading `2026-08-01 → 2026-08-31`, which is the Monday clamp visible on screen.
The example vault exercised the empty-band path from the other direction:
everything in it falls in one week, so the two later bands printed nothing at
all.

Two notes for whoever drives it next, because both cost time here. The desktop
app's userData is **nested**: the package is `@todo-vault/desktop`, and Electron
turns that scoped name into `%APPDATA%\@todo-vault\desktop\`, so the
`settings.json` sitting directly under `%APPDATA%\@todo-vault\` is a leftover
that is never read — editing it to repoint `vaultRoot` changes nothing and
looks like it should have. And a PowerShell screenshot driver must be
`SetProcessDPIAware` and must pick the Electron window by largest area rather
than by title: while a native `<select>` popup is open the main window reports
an empty title, and the obvious fallback of "first window handle" grabs a 0x0
helper and captures nothing.

## A History view over the vault's git log ✅ built, driven for the global view

The app auto-commits every write and calls that its undo story, and none of it
was visible from inside the app. The only git surface was diagnostic — a
sidebar dot and a three-case warning banner. The app could tell you history was
being kept; it could not show you any of it.

**The diff is the whole feature.** Real subjects in this vault are `Update
OPS-5` and `Update 2 items`; a view listing them would say nothing. The value is
entirely in turning `-dueDate: 2026-08-06` / `+dueDate: 2026-08-19` into
`due 2026-08-06 → 2026-08-19`, which is only tractable because
`FRONTMATTER_ORDER` fixes field order so a diff shows what changed and nothing
else. That constant's comment says git diffs should show only what actually
changed; this feature is the payoff for a decision made for other reasons.

**`--unified=1000`, and why that is not the bug it looks like.** With that much
context the single hunk spans the whole item file, so `context + minus`
reconstructs the *before* file byte-for-byte and `context + plus` the *after*.
Both then go through the real `parseFrontmatter` and the field diff becomes an
object comparison — exact for multi-line YAML, arrays, and the nested `sync:`
block, where no hunk heuristic can be: a `sync.state` change arrives as
`-  state: never` / `+  state: pushed` with only indentation to say what owns
it. It works because `updated:` changes on every app write and sits in the first
~25 lines, so the hunk always reaches line 1. That is a property of how the app
writes files, not a guarantee, and the code says so — an external tool editing
only the tail of a very long description falls through to "description
changed", which is the right answer anyway. The measured worst case in a real
110-commit vault is an 18 KB patch, so reading whole files costs nothing today.

**Measured before designed.** Several calls rest on facts about the real vault
rather than caution. `git log` emits no NUL bytes even for a committed 2.6 MB
PDF, so a `%x00`-delimited `--format` is safe. That PDF's own patch is 426
bytes, not megabytes — so `attachments/` is excluded for *readability*, not
safety, and nothing is lost because attaching a file also rewrites the item's
`attachments` array in the same commit. Trash and restore already appear as
`R100` renames between `items/` and `.trash/items/`, which is what makes them
render as `trashed`/`restored` rather than as a raw path into `.trash`. And a
project rename scores only 57–75% similarity, because the key is rewritten
inside the file as well as in the filename — so rename detection stays at git's
default 50%, and tightening it to 90% would have lost those. One item's history
no longer depends on similarity at all; see the next paragraph.

**One item is followed by its `id`, not by `git log --follow`** (TV-112). The
first version used `--follow`, and it was wrong in three ways. It follows copies
as well as renames, so an item created with nearly the same text as another one
listed that item's changes too. It counts every commit in the vault for
`--skip`, not only the item's, so pages repeated changes, or lost the older ones
when a rename was in the skipped part. And it needs 50% similarity, while an item
with a dozen `dependsOn` keys scores 45% after a project rename, because every
key in it is rewritten. No threshold fixes both ends of that: a lower one follows
more copies. The `id` has neither problem, since a re-key keeps it and a new item
gets its own. So core lists the commits on the item's path without patches. Where
that path was added, it compares the `id` with those of the item files deleted in
the same commit. A match is a re-key, a move, the trash or a restore, and the
walk goes on from there; no match is where the item starts. Only then does it
read patches, for the page's commits and the item's own paths. A copy is left
out, not reported: its first entry is `added`, like any other item's.

It costs more git runs, by design: four for an item that was never re-keyed,
and three more for each re-key the page reaches, plus one for every further 100
item files deleted in the same commit. Any of them failing fails the whole read.
A short list would claim that the item starts where the reading stopped.

What the first build of this got wrong, each found in review by comparing with
`--follow`. An attachment in the trash is under `.trash/items/` too, so only
the `.md` files directly in the two item folders are read. There is no limit on
the output of that reading, because a hundred large items passed any fixed one,
and the failed read emptied the page. The price is memory: 100 item files of 5 MB
in one commit take about 1.2 GB. The commits come in `--topo-order`: by
date, git's default, one slow clock among merged branches put an edit after the
item's creation, where the walk stops. It costs a walk of the whole log for a
page that would have ended sooner, about 250 ms at 9,000 commits. And the vault's
own folder can move inside its repository, so the `id` is looked for among the
item files deleted anywhere in the commit, those in the same folder first. The
walk keeps its paths from the top of the repository for that, and makes them the
vault's own only when it reads the patches. A later review found a fifth: a
commit that adds the file is not always where the item starts. A squash merge
or a cherry-pick adds it on a second branch, so the walk also goes on when the
next older commit on that path holds the same `id`.

**Two items can have had the same path.** Two branches that each create an item
can give both the same key, and after a merge the log of that path holds both. So
the walk starts from the file as it is now, or from the newest commit that removed
it when the key is not live, and passes over commits whose file holds another
`id`. Reading every version for that would be slow, and is rarely needed: the raw
log gives the blob before and after each commit, and while each one starts from
what the next older one left, it is one line of changes to one file. Only a break
in that line, a merge or a reused key, has the `id`s read. When commits are then
left out, the whole log of the path is read, so that a page does not depend on
how much was asked for.

An `id` edited by hand still means one item, which core never does but a person
can. A commit that changed the `id` ties the two together, whichever of them the
item has now, so an edit on a branch whose file the merge did not keep counts too.
An `id` edited in a merge commit cannot be seen that way, because merges are not
in the log. It shows as a history without a commit that added the file, and then
nothing is left out. Other mixes of a hand-edited `id` and a merge are not chased.

**Another item's changes can still be listed**, as `--follow` did, in two cases:

- One commit made by hand put another item in the file, also on a side branch.
- A merge edited the item's `id`, or put the item at a key or folder path that
  another item also had. The second needs no edited `id`. For example, both
  branches create an item that gets the same key, one branch also moves the
  vault's folder, and the merge keeps the other branch's item. Or a merge keeps
  both of two items under one key, and gives one a key that a trashed or re-keyed
  item had. The list then holds that other item's changes, and not the item's own
  from before the merge.

Nothing core writes does either on its own. Telling the two merges apart was tried
in review, and left such an item with an empty history until its next edit. Too
much was judged better than nothing.

**What `--follow` showed and this does not**, both accepted on purpose:

- Changes made on a parallel branch while the other one re-keyed, trashed and
  restored, or moved the item, once the two are merged. A move of the vault's
  folder counts too. The walk goes on from the commit that moved the file, so it
  does not see the other side. That side can be the trunk: with the trash and
  restore on a merged branch, the changes left out are the trunk's own, under the
  same key and possibly newer than the restore. The vault commits on one branch,
  and finding these would mean walking every side branch.
- The older changes of an item, when one commit made by hand both re-keyed it and
  put another item at its old key. Its history starts at that commit, and the
  other item's history goes on into its changes. Core never makes such a commit.
  The same goes for one on a side branch, merged since.

Two more limits: a re-key split over two commits by hand (new file first, old one
deleted later) looks like a copy, and an item with no readable `id` is not
followed past a re-key.

**A pathspec is always passed, never omitted.** `gitStatus()` already models
`repoRoot !== root` because a vault can live inside a larger notes repo; with no
pathspec, History would list that repo's unrelated commits. There is a test that
puts a vault in a subdirectory of a repo with its own commit and asserts it does
not appear.

**Paths are asked for the way the parser reads them** (TV-113). By default git
prints them from the top of the repository, so in that nested vault every entry
came back as some other file, with no key, fields or description change. The
same happened with a `diff.srcPrefix`, `diff.dstPrefix` or `diff.noprefix` in the
user's git config. `--relative` and fixed `--src-prefix`/`--dst-prefix` settle
both, and the user's config is not written to. One item's history leaves out
`--relative` and takes the folder off itself, because an older change can be in
the folder the vault was in before.

**Everything degrades rather than throws.** Binary blocks, multi-hunk patches
and unclosed frontmatter each produce a coarser answer with an `unparsed`
reason, never an exception. A history view that dies on one odd commit is worse
than one that says "changed — too large to summarise".

**A read that fails is the exception, and it throws** (TV-114). It used to give an
empty page like everything else here, so a damaged repository looked like an item
with no history. Now it rejects with git's own reason. The normal cases without a
history stay an empty page and say which one it is in `noHistory`: git is not
installed, no repository, or no commits. It is not a flag for failures too, since
a caller that does not know the flag would still show "no history", which was the
bug. A missing git is not a failure, because it is a lasting state of the machine,
as `gitStatus` and `turnOnHistory` have it.

They are told apart by what the failed run itself printed, so a good read starts
no extra git process. `LC_ALL=C` keeps git's messages in English, and anything
that is not one of the known texts is a failure: if git rewords one, a new vault
shows an error, and a broken one never shows as empty. Git says exactly "not a git
repository (or any of the parent directories)" about a `.git` it finds damaged,
so that text only counts when the vault's own folder has no `.git`, not even a
link whose target is gone. It also says "does not have any commits yet" about a
branch whose ref is lost, which would tell a vault with a full history that
nothing was ever committed. So that answer is checked against the branch's reflog,
a file of its own: a lost ref still has one, and a new branch has none. The
branch's and not HEAD's, which also exists on a new branch beside an old one.

Three limits. A vault inside a larger repository whose `.git` is damaged that way
still reads as not being in one. Looking in every parent folder would close that,
but would call a normal vault broken where git stops at a file system boundary. A
lost ref reads as having no commits where reflogs are off, or when that reflog is
gone too. And a git that never answers still never returns.

**`updated` is hidden entirely** — it changes on every write and is implied by
the commit timestamp — as is `sync.contentHash`, a digest nobody reads. **`id`
is deliberately not hidden**: the schema calls it "stable identity, survives
renames and key changes", so an `id` that moved means something went wrong, and
that is precisely what an audit log must not swallow. It showed up immediately
in the real log, on the reseed commits. A file whose only change was `updated`
renders as "touched, no visible change" rather than vanishing.

**Parsing lives in core, not in desktop main.** It needs `parseFrontmatter`, the
two frontmatter orders and the nested `sync` shape; main would have had to
import core anyway, at which point it is core code in the wrong workspace. Core
also owns the only test harness that does a real `git init`, and the CLI gets a
`vault history [KEY|PROJ]` verb for free — which is what made every later step
debuggable without launching Electron, and is where the field rendering was
first judged against 110 real commits.

**The one read that skips the write queue.** `git log` reads the object
database, which auto-commit only appends to, and touches neither the working
tree nor the in-memory index — the two things `serialize` exists to protect.
Queuing it would make History wait behind a batch of attachment writes for an
answer none of them can change. `listTrash` stays queued for the opposite
reason: it reads the working tree, which a write is part-way through rewriting.
The reason sits in a comment next to the method, because it is the first
exception to a rule the file otherwise keeps.

**`git.lastCommit.hash` as the refresh key.** `Agenda.tsx` keys its fetch on
`items`; copying that would have re-read the whole log every time the snapshot
changed for a reason git had nothing to do with. `GitStatus` rides on every
snapshot and `lastCommit.hash` changes if and only if a commit landed, so the
view refreshes through the existing `onChanged` subscription with no second
channel, and never otherwise. `ItemDetail` uses the same trick with
`item.updated` — that component re-renders on every keystroke, and `git log` is
the most expensive call in the app, so keying on `item` would have refetched
while you typed a comment.

**`pageCount` is explicit state, not `pages.length`.** They are the same number
one render later, and deriving it makes the effect that *fills* page N the
effect that *asks for* page N+1 — the view walks the whole log on its own. This
was caught before it shipped but it is the kind of bug that reads as correct.

**No new CSS tokens.** The light-mode block overrides only about ten tokens, so
an `--added`/`--removed` pair would have been invisible in light mode.
`--highest` (red) and `--done` (green) are already handled there and already
mean "was" and "is" everywhere else in the app.

**The suite is at 158** — 94 core, 47 desktop, 17 root. Core covers the parser
against hand-written fixtures (binary, multi-hunk, rename headers, the
no-newline marker) and `Vault.history()` against a real `git init` vault: a
field change without the `updated` churn, creation with zero fields, the
trash/restore round trip, `sync.state` without `contentHash`, a description-only
edit, multi-line YAML labels, pagination with `hasMore`, the nested-repo case,
and empty-rather-than-error for a non-repo and a bad key. Desktop covers
`history-format.ts`: the em dash for an absent side, which fields get renamed,
truncation, which kinds earn a badge, the "touched, no visible change"
fallback, and day grouping that never re-sorts.

**Driven in the real app, with one gap.** Pressing `4` renders commit `828a4dd8`
as `OPS-5 · due 2026-08-06 → 2026-08-19` with no `updated` line, day headings
grouping the log, and the short hash at the right edge. `OPS-6` shows `trashed`
and `restored` badges rather than a `.trash/items/OPS-6-2026-…Z.md` path, and
commit `5584fbaa` — the 2.6 MB PDF — renders as `attachments — → 1` with no PDF
bytes anywhere. The live refresh was driven from outside the app: a
`vault set` with `--git` in another process produced a new commit, and the entry
appeared with a new day heading and no manual refresh, which is the
`lastCommit.hash` dependency working end to end. The detail panel's History
section was confirmed present, last, after Comments, behind its **Show history**
button.

The detail panel's list went unverified on the first pass and was driven
immediately afterwards, alongside the fix below. It renders `status todo →
in_progress`, `cadence monthly → daily` and the reseed commit's `id` change,
scoped to the one item and with no day headings, which is what `showDays={false}`
is for.

A third note for whoever writes the next screenshot driver, beside the two
already recorded above, because it cost most of an afternoon here:
**`SetCursorPos`, `MoveWindow` and `GetWindowRect` all speak *logical* pixels to
a non-DPI-aware caller, while `CopyFromScreen` captures *physical* ones.** On
this 1.5× display that puts every click a third of the way off target and makes
a `MoveWindow` to "the screen size" push the window 120 px off the right edge —
which is what hid the detail panel and the commit hash through a dozen confusing
screenshots. The failure is silent and reads exactly like input being blocked: I
concluded from it that Electron was ignoring `mouse_event` and `SendInput`, which
was wrong, and shipped a commit saying so. `SetProcessDPIAware()` as the first
line of the driver makes every one of those APIs agree, and then clicks land.

## The item panel's history can be hidden again ✅ built and driven

Shipped broken and reported straight back: opening the history on one item
turned the section on for every item, with nothing on screen to turn it off.

The cause was a one-way door. `setShowHistory(true)` — never a toggle — and the
button lived inside the `!showHistory` branch, so the act of using it removed the
only control that referred to it. Sticky-across-items was deliberate and is
still right; sticky with no way out is just a section you cannot dismiss, and the
two are easy to conflate when the "off" state is the one you develop in.

The fix takes the shape the panel already had an answer for: a toggle in the
`<h3>`, labelled with the action, exactly like `Links`' `+ add`/`cancel`. That
also puts it in the one place guaranteed to stay on screen — the heading is
rendered in both states, which is precisely what the first cut got wrong.

The lesson worth keeping is not about React. Both the plan and the commit said
"behind a show/hide toggle" and what got built was show-only, because the branch
that was exercised while writing it was the one where the button exists. A
control whose *only* affordance sits inside one branch of the state it controls
deserves a second look before it ships.

## Phase 5 — Jira push from the UI

`buildPushPlan` output in a review pane, then the POST as an explicit user
action. `vault jira discover` was the other half of this phase and has been
built ahead of it — see its section below — because it had stopped being a
missing feature and become a warning that named a command the CLI would reject.
What remains here is the push itself, which is the part that writes.

One requirement for the pane, raised in the September review: show a **per-field
diff**, not a list of items. For a new issue that means the payload as Jira will
receive it, after `buildDescription` has added its footer. For a drifted item it
means local against the last-pushed baseline. The diff is what makes an explicit
POST an informed choice rather than a confirmation dialog, and it is the view the
missing "update a drifted issue" path (IDEAS.md) needs anyway. Build the diff
once and both of them get it.

The bulk-create CSV (PR #53) and `vault jira record` now give a no-API route into
Jira. That changes how urgent this phase is, not whether it is wanted: the CSV
round trip is right for a first import, and the pane is right for the trickle of
edits after it.

## `reporter` — who asked for it, surfaced in the app ✅ built and driven

Promoted out of IDEAS.md. The field already exists everywhere except the place
you would actually use it: `ItemFrontmatterSchema`, `CreateItemInput` and
`UpdateItemInput` all carry `reporter`, and `cli.ts` maps `--reporter` onto it.
The desktop app has never mentioned it. So this is renderer-only work — no schema
change, no new IPC channel, nothing to migrate in existing files.

**Correcting the note this idea was filed under:** `reporter` does *not* map to
Jira's reporter on push. `buildPushPlan` writes `assignee` and stops there, and
`pushableFields` — the hash deciding whether a pushed item has drifted — omits
`reporter` too, so editing it would not even mark the item as changed. Today the
field is stored, CLI-settable, and otherwise inert. Pushing it belongs to Phase 5:
instances routinely forbid setting reporter without elevated permission, and Cloud
wants an `accountId` where the existing assignee mapping uses Server-style
`{ name }`. That is a decision to make against a live instance, with the rest of
the push work.

**Labelled "Reporter", not "Requested by".** It sits directly beside Assignee,
which is Jira's word too, and the panel is a view over the file — where the key is
`reporter`. The app does translate elsewhere (`in_progress` → "In progress",
cadence `none` → "one-off"), but those rename encodings nobody types; this would
rename a field you can also set from the CLI.

### The suggestion list is derived, never stored

`knownReporters(items)` in `pieces.tsx`, beside `legalParents` and for the same
reason: one copy read by every surface, so the create form and the detail panel
cannot disagree about what has been used before. The renderer already holds every
item in one snapshot, so this is a `useMemo` — not an IPC call, and not a second
list on disk to keep in sync with the items that are the actual source of truth.

It is computed twice, over two different sets, because the menus ask different
questions. **Typing** a name draws on the whole snapshot, hidden projects
included: a name is not an item, hiding a project should not make a colleague
un-nameable, and the alternative is that the person you are trying to record
silently stops being offered for a reason nothing on screen explains.
**Filtering** draws on `visibleItems` alone, because a name used only inside a
hidden project could only ever return an empty view — the exact failure the
dangling-filter recovery below exists to prevent.

Neither list is ever scoped to the project selected in the sidebar. That filter
narrows the view, not the vocabulary: the names on offer are every name the vault
knows, whichever project you happen to be looking at.

**Case drift is deduped for display, never rewritten on disk.** "John Doe", "john
doe" and "John doe" collapse to one entry: group case-insensitively, offer the
spelling used most often, ties broken alphabetically. Picking from the menu then
converges the vault on that spelling over time, without any write ever touching an
item you did not edit. Trimming comes free — `EditableText` commits trimmed.

### `Suggest`, after `<datalist>` failed

Built first as a `suggestions` prop on `EditableText` that added a `list`
attribute, a `<datalist>`, and `showPicker()`. That shipped, typechecked, and was
wrong, in a way worth recording because the *verification* was what let it
through.

**Chromium filters the native datalist popup against the input's own contents.**
So a field reading `Dan Okafor` opened a menu of exactly one name — itself — and
every other name was unreachable without emptying the field by hand. An empty
field showed all of them. Two items behaved differently for a reason nothing on
screen explained, which is how it was reported: "OPS-1 doesn't show the same
dropdown values as OPS-5."

The check that missed it read `datalist.options` out of the DOM, which is always
the full list no matter what the popup renders. The popup is native and not in the
document at all, so nothing reachable from the page could have caught this. It
took an OS-level screen capture of the open menu — `grab.ps1` beside the drivers —
to see it.

So the menu is ours: `Suggest`, in `Editable.tsx`, used by both the detail panel
(through `EditableText`, which delegates to it whenever `suggestions` is
non-empty) and the create dialog. That buys the behaviour the field actually
needs, **opening shows everything, typing narrows**, which a datalist cannot
express — and as a side effect the options are now real DOM the next test can
read.

`touched` is what separates the two states, because the value cannot: `Dan Okafor`
as the committed value and `Dan Okafor` as what you have typed looking for it are
the same string and want opposite menus. It resets every time the menu opens.

Three details that are load-bearing rather than decorative:

- **The menu is `position: fixed`**, anchored off the input's measured rect. Both
  hosts scroll their own body — `.detail-body` and `.modal-body` are each
  `overflow-y: auto` — so a menu positioned within one is clipped by it exactly
  when the field sits near the bottom. It closes on scroll, which is what makes
  viewport anchoring honest.
- **Options `preventDefault` on mousedown.** Blur commits, so without it the field
  would close before the click landed — the same trap `EditableDate`'s clear
  button documents.
- **Escape is two-stage, and stops propagating on the first.** Dismissing the menu
  is not abandoning the edit, and both layers above would read it as that: the
  modal closes on Escape, and App's handler blurs the focused field, which commits
  it.

The create dialog's field is a `div.modal-field`, not a `<label>`, for the reason
the description field beside it already documents: a click anywhere inside a label
is forwarded to the control it names, so picking a name would re-focus the input
and reopen the menu just chosen from.

### The four surfaces

1. **Detail panel** — a `Reporter` row after `Assignee` in the `fields` list,
   committing `{ reporter: value || null }` exactly as Assignee does.
2. **Create dialog** — a field in the last `.modal-row`, submitted as
   `reporter: reporter.trim() || undefined`. This leaves the form asymmetric,
   since Assignee is still not on it. Deliberate: who asked for something is known
   while you are logging it, whereas who will do it usually is not yet.
3. **Filter bar** — an "Any reporter" `<select>` beside status and cadence,
   applied client-side in `filtered`, and needing nothing from the core:
   nothing in this window goes through `listItems`. (`ItemFilter` gained
   `reporter` later, for the MCP server — see below.) Absent rather than empty
   where nobody has used the field — a select offering only "Any reporter" is a
   control that cannot do anything.

   It holds a *folded* name rather than the displayed one. `knownReporters` picks
   the spelling the vault uses most, so the canonical one can change under a live
   filter when an edit tips the count; matching folded makes that reshuffle
   invisible, and makes the menu's claim that "John Doe" and "john doe" are one
   person hold when you act on it. It still needs the recovery `App.tsx` already
   performs for a dangling project filter — a name that leaves the vault entirely
   (last item deleted, or its reporter cleared) falls back to "any", or the view
   empties with nothing saying why.
4. **View search** — `reporter` joins the haystack in `filtered`, so `/` finds a
   person's items by name.

Not doing: a Reporter column in the backlog table, already seven columns wide.
MCP parity was deferred here too and has since landed — `reporter` is in `detail()`,
in both write tools' `inputSchema`, and in `ItemFilter`, where it matches folded so
`listItems` agrees with the app about who is one person.

### The fixture demonstrates it

`seed-vault.ts` sets a reporter on nine of its fifteen items: four names across
three projects. A name appearing more than once is the point — a fixture where every
name appeared exactly once would show a menu you can only ever add to and never
pick from, which is the opposite of what the field is for. Plenty of items carry
none, because work you raised yourself has no reporter and empty is the state the
field is in most of the time.

One spelling each, deliberately. The UI folds `Priya Raman` and `priya raman`
together and offers the commoner one, but that is a defence against drift, not
something a worked example should model as normal.

**`Nadia Hart` earns her place by being awkward.** She reports one item, in the
archived `LEG` project, and appears nowhere else — which is the only way the
fixture shows that the two menus differ. Verified in the app: the detail panel
offers `Dan Okafor, Mei Lin, Nadia Hart, Priya Raman`, and the toolbar filter
offers the same list without her.

### While in there: what the fixture could not previously show

Auditing the seed against what the UI actually renders turned up several
surfaces with nothing to display, all now filled:

- **Both endings.** `ACME-8` is driven to `done` and `ACME-9` to `disregard`,
  through legal transitions rather than created in that state. Before this, two
  of the board's six columns were permanently empty, "Hide closed" had nothing
  to hide, and the sidebar's open count always equalled its total. The board now
  reads `To do 8 · In progress 2 · In review 1 · Blocked 1 · Done 1 · Disregarded 1`.
- **Assignees**, on four items, from a cast deliberately disjoint from the
  reporters — overlapping them would make the fixture read as though the two
  fields were interchangeable, and `assignee` is the one of the pair that
  actually reaches Jira.
- **A hidden project.** `LEG`, closed out and hidden, so the Hidden panel has
  something in it. It is hidden by driving its item to `done` and then calling
  `hideProject` — which refuses while a project holds live work, so the sidebar's
  disabled Hide button is exercised rather than asserted.
- **One pushed item.** `ACME-2` carries `ENG-412`, matching ACME's declared
  `jiraProjectKey`, so the detail panel's Jira row reads `ENG-412 pushed` instead
  of "not pushed". `markPushed` runs last, after every edit to that item, because
  it stamps a hash of the pushable fields as they stand — pushing first would
  seed an item reporting itself as drifted, which is a different demonstration.
- **`components` and `lowest`**, the last two schema values with no example.

Still not covered, and deliberately: nothing in `.trash` (the panel opens onto an
empty list), and no item that fails to parse.

A seeded vault is *not* what is checked in at `vault/` — that one carries real
edits. Reseeding is `npm run seed -- ./vault --force`, and that flag is sharper
than it reads: it clears `items/`, `projects/`, `attachments/`, `.trash` and
`.counters.json`, and it writes **no commit**, because the script calls
`Vault.init` without `git: true`. So a reseed of a git-backed vault is
recoverable exactly as far as its last commit and no further — there is no
reflog entry, because nothing ever entered git. `vault/` was reseeded once
during this work and came back only because `git checkout` had a commit to come
back to.

### Verification ✅ driven in the real app

Built, then driven end to end against the example vault under Playwright's
`_electron`, because none of this is provable by typechecking it:

- The toolbar select is **absent** on a vault where nobody has used the field,
  and appears once a name exists.
- Typing "John Doe" into OPS-5's Reporter row wrote `reporter: John Doe` into
  `vault/items/OPS-5.md`, and it was on ACME-4's menu next — the name having
  never been stored anywhere but the item.
- Spellings fold: OPS-7 set to "john doe", and filtering on that one menu entry
  returned OPS-5 *and* OPS-7.
- Creating through the dialog's field wrote `reporter: Jane Doe`.
- `/` finds a person by name.

After the menu was rewritten, driven again against a fresh seed:

- A field already reading `Dan Okafor` now offers **all three** names with
  `current` beside its own — the defect, gone.
- Typing `me` narrows to `Mei Lin`; ArrowDown and Enter pick it and write it.
- Escape closes the menu, and a second Escape reverts: `zzz` typed over
  `Priya Raman` left the file untouched.
- Clicking a name in the create dialog fills the field and closes the menu
  rather than reopening it.
- Scoped to OPS in the sidebar, the menu still offers the ACME-only names.
- Across the whole run, exactly one item file was written: the one deliberately
  changed.

The lesson worth keeping: **a check that reads the DOM cannot verify a native
control.** The datalist bug was invisible to every assertion the page could make
about itself, and survived a run that reported green on every point. Anything
rendered by the browser rather than by us — a native picker, a select popup, a
file dialog — needs a screen capture or it is not being checked at all.

Re-run against a freshly seeded vault in a throwaway Chromium profile, which also
answered the question the first run raised: opening the field, escaping out, and
blurring it by opening the modal writes **no** item file at all.

The example vault at `vault/` was left as it was found — every commit the driving
produced was rolled back, so nothing here ships test names in `items/`.

**One write happened that is still unexplained.** A driving run that had leaked a
previous app instance — `app.close()` did not kill it, and two were briefly live
at once — left `reporter: John Doe` on ACME-5, a value that run never typed. The
obvious suspect was Chromium autofill replaying an earlier session's typing, and
that was tested directly and ruled out: in a profile where a name had just been
committed to the same field, opening a different empty Reporter gave an empty
input and blurring it wrote nothing. Controlled runs since have produced no
stray writes. The likeliest remaining explanation is the overlapping instances,
one of them holding renderer state for files that had been rewritten underneath
it by a `git reset` — an artefact of how it was driven, not a path a user can
take. Recorded rather than closed, because it was not reproduced.

## The draft box knows that "requested by" is `reporter` ✅ built

Promoted out of IDEAS.md, and the last surface that took prose and had nowhere to
put a name. The MCP tools got there first; `DRAFT_SCHEMA` in `claude.ts` still had
no `reporter`, so a note reading *"Priya asked for this"* left the model one
reasonable option — write the name into the description body, where
`knownReporters` never sees it and the reporter filter never matches it. Not lost;
filed where it cannot be queried, which is harder to notice than an empty field and
harder to correct.

**One property, and two paragraphs of prose.** The wire schema gained `reporter` in
`required` and in `properties`, and that is the entire main-process change:
`ItemDraft.input` is already `CreateItemInput`, which carries the field, and
`stripEmpty` already turns `""` into absence exactly as it does for `category`. The
work is in the description text and a new paragraph in the system prompt, because
those are the only places a model can learn that "requested by", "asked for by" and
"raised by" all name this field. Both say the same three things: the synonyms, that
a note naming nobody answers `""`, and that a name left in the description is
findable only by accident.

**The note's author is not a reporter**, said in both places. The prompt is written
in the first person by the person creating the item, and a model asked who wanted
the work will otherwise sometimes answer with them. Work you raised yourself has no
reporter, which is the state the field is in most of the time.

**The trap was one layer up.** `CreateDialog` deliberately did *not* apply a draft's
reporter, and its comment gave the reason: the schema never asked for one. Adding
the property without touching that comment would have dropped the drafted name
silently — the same failure this fixes, one layer higher, and the same shape as the
`labels`/`cadence` gap Phase 4 records having caught. So it is applied
conditionally, `if (input.reporter)`, rather than with the unconditional
`?? ""` clear the fields above it use. That asymmetry is load-bearing: a note that
mentions nobody must not wipe a name typed before pressing Draft, because "the note
said nothing about who asked" is not "nobody asked".

**One key, not two.** `requestedBy` is not accepted as an alias. The synonym belongs
in the text the model reads; a schema carrying both keys would immediately need a
rule for what happens when both arrive, and there is no good answer to that.

**The vault's existing reporter names are not passed into the prompt**, though the
categories and labels beside them are, for exactly that purpose. The cases differ.
A near-miss category splits a facet permanently and nobody notices, because nobody
knows the existing set by heart; a person's name you just typed into your own note,
you do. The draft lands in a `Suggest` field with the known names one keystroke
away, in a form that has to be read before Create — and case is folded by the
filter already, so what is left is `Priya` against `Priya Raman`, which the
confirmation step catches. Cheap to add if drafts ever start inventing spellings.

**Verified as far as it can be without a key.** Typecheck clean, and the wire
payload `DRAFT_SCHEMA` now emits was run through `stripEmpty` and `CreateItemInput`
both with a name and with `""`, with the conditional guard exercised in both
directions. `claude.ts` cannot be imported outside Electron — `secrets.ts` pulls in
`safeStorage` — which is why the draft schema still has no committed test and why
this check reproduced the contract rather than the module. Unverified is the half
that needs the model: whether a note naming someone actually comes back with the
name in `reporter` rather than in the description. That wants a real key and one
draft.

## Phase 0.6 — parity across the three surfaces ✅

**MCP is level with the CLI again**, at 23 tools from 13 — 26 today, after
`hide_project`, `unhide_project` and `tick_item`. The ten additions are
`move_item`, `delete_item`, `restore_item`, `list_trash`, `update_project`,
`rename_project`, `reorder_project`, `move_item_to_project`, `delete_project`,
`restore_project`.
The destructive ones carry `destructiveHint` and refuse rather than guess:
deleting something with children returns the list of what is in the way. Verified
by driving the server over stdio — handshake, `tools/list`, then a delete, a
trash listing, a restore, and a refusal.

**Project operations.** `updateProject`, `renameProject`, `deleteProject`,
`restoreProject`, `listTrashedProjects`, `moveProject`, and
`moveItemsToProject`.

Projects rank too, so the list order is yours. `listProjects()` honours manual
order where one is set and falls back to alphabetical, which means a vault where
nothing has been dragged reads exactly as it did before, and a new project lands
at the end instead of the middle of an arranged list. Three verbs stay distinct
and are named to stop a model conflating them: `moveItem` reorders within a
project, `moveProject` reorders the list, `moveItemsToProject` moves work
between projects.

Rename and cross-project move share one `rekeyItems` primitive, because both have
to fix the same five kinds of reference — the item's key and project, its
filename, its attachment folder and the paths inside it, and every `parent` and
item link pointing at it from anywhere in the vault. Both preserve every `id`, so
identity survives a key change; neither touches `sync.jiraKey`, which is Jira's.

Trash moved to `.trash/items/` and `.trash/projects/`. A project trashed
alongside items would have produced `.trash/ACME-2026-07-25T…md`, which parses as
item key "ACME-2026".

**Agenda split into `overdue` / `due` / `recurring`.** Sections now carry a `kind`
separate from the window. Recurring work has no deadline, so listing it with
dated work implied a due date it does not have.

Worth noting what running it caught: every item now lands in exactly one section.
Something due last Tuesday is both inside this week's window *and* overdue, and
until it was on screen with real data I had deduped `recurring` against the others
but left `due` and `overdue` double-listing the same three items.

## Loose ends worth knowing about

**`vault jira discover` exists now** — see its own section below. The warning at
`jira.ts:243` that advertised it has told the truth since.

**The OneDrive half of `PLAN-LINKS.md` is built** — steps 3–4, landed together.
A file inside a discovered sync root can no longer be copied into
`attachments/`. What remains from that plan is step 5's other half: the attach
dialog is still file-only, so a `folder` link is created by dropping a
directory or typing the path, not by picking one.

**`reporter` is not pushed to Jira**, and editing it does not even mark an item as
drifted — see the reporter section above for why that is a decision to make
against a live instance rather than a gap to close now.

**Recurring items showing a due date outside the window** — fixed in Phase 3.
OPS-2 now reads `↻ weekly · due 2026-07-29 · after this window` under "recurring
this week", so the date no longer looks like it contradicts the heading.

## Handoff: first run with a real key ✅ done — basic smoke test

A real key was entered and a draft was requested and returned successfully.
That proves the request is accepted and `output_config.format` returns
something the schema accepts. **Not individually re-checked**: the three
specific failure modes below (date resolution, project inference, an empty
vs. invented note) and the vague-prompt behaviour in step 4. Worth walking
through if a draft ever looks wrong, since nothing has ruled those out yet.

**Proven, by driving the built app with no key and then a dummy one:**
status reporting; `safeStorage` encrypt → store → clear round trip (Windows
DPAPI reports available); the settings panel's Save / Replace / Remove; Replace
never revealing the stored key; the create dialog degrading to a plain form with
a "Drafting is off" line; `draftItem` refusing with *"No Anthropic API key is
stored"*, which exercises the whole IPC path into main. The dummy key was
removed afterwards — `hasKey` is false and nothing is left in the keychain.

**Remaining, if a draft ever looks wrong, check in this order:**

1. Press `n`, type something with a relative date and no project, e.g.
   *"chase legal for the signed DPA, high priority, by Friday"*, then Draft.
2. Check the three things most likely to be wrong, in this order:
   - **The date.** Today's date is injected into the system prompt and the model
     is told to resolve against it. A date in the past means that instruction is
     not landing, and it is the failure most likely to go unnoticed.
   - **The project.** With none named it should pick by inference and say so in
     the note; it must be a key that exists.
   - **The note.** Empty every time probably means the field is being ignored
     rather than that nothing needed assuming.
3. Then try a deliberately vague prompt — *"sort out the thing with the invoices"*.
   The interesting behaviour is whether it leaves fields empty and says so, or
   invents detail. The prompt asks for the former; if it invents, tighten the
   system prompt in `claude.ts` rather than adding validation.

**If it fails, the message says where.** The failure branches are deliberately
distinct: a rejected key, a refusal, a truncated reply, a non-JSON reply, and a
draft the vault would refuse each read differently, and the last of those quotes
the core's own field-level complaint.

**Two live risks worth naming.** The model ID is pinned to `claude-sonnet-5` in
one constant, `CLAUDE_MODEL` — if the account cannot reach it, that is a
`PermissionDeniedError` with a clear message and a one-line fix. And nothing
bounds cost: there is no request timeout and no cap on how many drafts a session
can trigger. Fine for one person pressing a button; worth revisiting before this
is ever automatic.

**On the model choice.** Sonnet rather than Opus, because drafting one task from
one sentence is small structured extraction, not reasoning. Haiku 4.5 would be
cheaper again and is a fair fit, but it predates `output_config.effort` and
would 400 on every call until that parameter came out — so switching down is two
edits, not one. The tier to watch is judgement under vagueness: if a vague
prompt starts coming back with invented specifics rather than blank fields and
an honest note, that is the signal to raise `effort` first and change tier
second.

## The risk that stays

Last-write-wins between the app, the MCP server, and an external Claude. Both
writers reload before mutating, writes are atomic, and git makes every version
recoverable — that's the accepted trade in SCHEMA.md and it's the right one for a
single user. The file watcher improves it in practice by making a clobber
*visible* within a second rather than discovered a week later.

The Windows `EPERM` hole is closed. `writeFileAtomic` now retries the *rename*
three times, ~10ms then ~40ms apart — the write is deliberately not retried,
having no such failure mode. `EPERM` is ambiguous: a scanner holding the file
reports exactly what a genuine permissions failure reports, so the retry is kept
short and always rethrows on its last attempt rather than trying to tell them
apart. `isTransientRenameError` is exported and tested; a real lock is not
simulated, because doing so on Windows is flaky, and that is the honest coverage
boundary.

## The `npm audit` findings, and why the unreachable ones got fixed anyway

`npm audit --omit=dev` grew to four findings, every one of them arriving through
`@modelcontextprotocol/sdk` — the only runtime dependency `packages/core` has:

| Package | Sev | Advisory | What it is |
|---|---|---|---|
| `@hono/node-server` | moderate | GHSA-frvp-7c67-39w9 | Path traversal in `serve-static` on Windows via an encoded backslash (`%5C`) |
| `hono` | moderate | GHSA-8j4g-w8fx-2239 | ReDoS in the CORS middleware via `Access-Control-Request-Headers` |
| `fast-uri` | high | GHSA-7p8r-x3mc-p8w7 | Host confusion — a backslash authority introducer parses to a different host than it reads as |
| `@modelcontextprotocol/sdk` | moderate | — | Flagged only for depending on the first |

**Three of the four are not reachable from this codebase, on two independent
counts.** The SDK never imports `serve-static` at all — that is a separate
subpath export (`@hono/node-server/serve-static`), and the SDK's only use of the
package is `getRequestListener` from the package root. And that single import
lives in `server/streamableHttp.js`, which is not in the transitive import
closure of `server/mcp.js` plus `server/stdio.js` — the 16-file closure
`mcp-server.ts` actually pulls in reaches nothing outside `ajv` and `zod`. The
server speaks stdio; no HTTP listener is ever constructed, let alone a static
file handler or a CORS middleware.

**`fast-uri` is the one that argument does not cover, and saying so is the
point.** It sits under `ajv`, which the closure above explicitly does reach, so
that code loads on every server start. What it parses is the `$id`/`$ref` URIs
in the tool schemas this repo writes itself — never anything a caller supplies —
so a host-confusion bug in it has no untrusted input to confuse. That is a
narrower and more fragile claim than the other three, resting on where the data
comes from rather than on the code being unloadable, which is exactly why it is
written down separately instead of being waved through with them.

**They are fixed rather than merely recorded, which reverses what this section
used to say.** The earlier verdict was that the upgrade — SDK 1.30.0 widening
the range to `^1.19.9 || ^2.0.5`, pulling `@hono/node-server` up across a major
— bought nothing but a quieter audit line. Two things changed that. The audit
line stopped being private: `scripts/bootstrap.ps1` runs `npm install` in front
of someone installing todo-vault for the first time, so "4 vulnerabilities (3
moderate, 1 high)" is now part of the first thing a new user ever sees, and the
reassurance sits in a file they have no reason to open. And the findings
accumulated — one advisory against an unreachable transport is a footnote, four
including a high is a thing people reasonably refuse to ignore. Neither is a
security argument. Both are reasons the quieter audit line is worth more than it
was.

The bump is lockfile-only. `^1.29.0` already admits SDK 1.30.0, so no manifest
changed; `@hono/node-server` 1.19.15 → 2.1.0, `hono` 4.12.32 → 4.13.0,
`fast-uri` 3.1.4 → 3.1.5, and `ajv-formats` 3.0.1 arrives as a new SDK
dependency. Crossing a major with no source edits is safe here for the same
reason the advisory was harmless: it is a major version of code that is
installed but never loaded. Verified after the bump — audit clean, typecheck
passes, all 127 tests pass, and a stdio smoke test handshakes, lists all 26
tools, and returns real vault data from `vault_list_projects` and
`vault_get_agenda`.

**What would invalidate the reachability argument.** It is contingent on the
transport staying stdio. If `mcp-server.ts` ever imports
`StreamableHTTPServerTransport`, `@hono/node-server` and `hono` enter the
running code and the first three rows above stop being unreachable — see the
note at that file's imports. Keeping the argument written down after fixing the
findings is deliberate: the next advisory against this dependency will land the
same way, and the reasoning is what makes it a five-minute triage instead of a
fresh investigation.

## History shows what changed, not just that it changed ✅ built and driven

The History view (above) could say *that* a description changed or *that* a
comment was added, but never show either — `description changed` was a fixed
string, object arrays collapsed to their length (`comments 2 → 3`), and a
label edit reprinted the whole scalar list and left you to spot the delta.
Both were deliberate calls at the time: the comment at the object-array branch
called entry-by-entry comparison "a diff algorithm this does not need," and a
test asserted "no word diff — 'description changed' is the answer wanted."
Both comments were rewritten rather than deleted, so the reversal is on the
record next to the reasoning it replaces — a reader who finds the old
argument simply gone learns nothing about why the design moved.

**Structural, not textual.** `parseFileBlock` already reconstructs both whole
files from the `--unified=1000` patch and parses them with `parseFrontmatter`
before this feature touches anything, so the change is to the *comparison*,
not to plumbing. A textual diff of the YAML was the rejected alternative:
sparse-integer ranks and ordinary rewrites move array entries around, so a
line diff would report six link changes for a drag that changed nothing.

**`text-diff.ts` is a new pure module with zero imports**, bundled into the
Electron renderer alongside `description.ts` and `recurrence.ts` — pulling in
a diff library there would cost more than the module saves. `diffLines`
trims the common prefix and suffix before running an LCS table over what's
left, which is load-bearing rather than micro-tuning: a pure append to a
description trims to zero DP cells. A flat `Uint32Array` backs the table (a
worst case is 160 KB contiguous, not thousands of boxed arrays), and a
40,000-cell guard (~200×200 lines) returns `truncated: true` instead of
running the DP — measured against a prototype on the real vault (15 items,
110 commits), a whole 25-commit page costs ~0.25 ms against git's own ~85 ms
process-spawn cost, so the feature adds essentially nothing to the page it
rides on.

**Entries are matched by identity, not position**, so a reorder produces no
output at all — the whole reason identity matching earns its code. Identity
is per-field: a link's is `type` + `target`, an attachment's is `path`, a
comment's is `at` + `author`, a scalar array's is the value itself, and
anything else falls back to `JSON.stringify`. This is a heuristic and known
to be one: editing a link's `target` reads as a remove-plus-add rather than a
change, since `target` is half the link's identity — correct for
attachments, where a new path really is a new file, and nearly irrelevant for
comments, which are append-only. Matching links on `label` instead would make
a URL correction read as an edit and a re-labelling read as a replacement;
the chosen tradeoff is the better of the two, not a free one, and it showed
up immediately in the real vault log as a reseed commit whose attachment
rows read as `− Target schema draft` / `+ Target schema draft` — a path
change, not a title edit.

**`bodyChanged` and `FieldChange.before`/`after` keep their exact old
meaning.** Everything new is additive — `FieldChange.items?: EntryChange[]`
and `FileChange.body?: TextDiff` — so a consumer that ignores the new fields
renders exactly what it rendered before. `bodyChanged` stays load-bearing on
its own: the `unparsed: "partial"`/`"unparsable"` degraded paths set it
*without* ever having two parseable sides, so it remains the one honest
signal on those paths, and both `fallbackNote` and the CLI still key off it.

**The renderer gets one expander, not two.** `History.tsx`'s `FileRow` gained
a single `open` boolean: it drives both the collapsed-description button
(`Description edited  +3 −1`, raw text never rendered markdown — a diff of
rendered markdown would hide exactly the syntax that changed) and the cap on
entry-level lines under each field row (4 lines, then `+N more`, revealed by
the same toggle). Entry lines truncate to 80 characters with the full text in
`title`, matching the existing field-row convention.

**The CLI got a `--diff` flag**, off by default because it already prints
every commit on the page and long descriptions would bury the log; the
one-line `description edited (+3 −1)` summary prints unconditionally,
matching what the desktop view shows collapsed.

Driven against the real vault via the Electron dev build: a reseed commit's
`links 3 → 3` row expanded into three real lines (a URL link, an item link,
a file link, each rendered `label — target`), its `attachments 1 → 1` row
into the remove/add pair described above, and its `comments 1 → 1` row into
the old and new comment bodies plus a `+1 more`. A separate commit's
collapsed `Description edited  +4 −0` button expanded into the exact four
added lines the CLI printed for the same commit under `--diff`.

## The server says its own rules, and a link can be taken back ✅ built and driven

`mcp-server.ts` had twenty-six tools and no `instructions` block. That looks
like a straightforward omission — write down the traps an external Claude keeps
falling into — and the first draft was going to be seventeen bullets long. It is
five, and the reason it is five is the finding that shaped the whole change.

**Most of the traps were already stated, at the moment of the call.** Checked one
by one against the file: that `labels` replaces the whole list is written
verbatim in `update_item`'s description; that a rejected transition names the
statuses reachable from here; that `in_progress` stamps `startDate`, exception
included; that `done` is not `disregard`, closing with "do not disregard
something on their behalf"; that re-keying a subtree leaves outside quotes of the
old key stale, and to say so when reporting. Restating any of that in
`instructions` buys a second copy of guidance the client is already guaranteed to
receive, and charges it to every session that connects — including the ones that
never call the tool. Tool descriptions are paid for on use; the block is paid for
on connect, and that asymmetry is the whole budget.

So the bar became: the block carries only what has **no per-tool home at all**,
of which there are three kinds. **Cross-cutting** — true across tools and
therefore fitting in none of them; the symptom is duplication, and the
synced-cloud warning was written out three times (`link_item`, `attach_file`,
`SCHEMA.md`) and held in agreement by hand. **Runtime** — descriptions are string
literals compiled into the file and cannot report the state the process actually
started in. **Absent** — a thing no tool does has no description to be missing
from. That triple is the test for anything proposed for the block later.

**`buildInstructions()` is a function rather than a const because of the git
line.** `mcp-server.ts` opens the vault with `git: process.env.VAULT_GIT === "1"`
where the desktop app hardcodes `git: true`. With it off, no MCP write is
committed, so the history that backstops every irreversible operation does not
exist — and there is no `vault_history` or `vault_git_status` tool, so a client
cannot ask. This is not currently broken: `.mcp.json`, `README.md` and
`connectionSnippet()` in `scripts/menu.mts` all set `VAULT_GIT=1`, and
`menu.test.mts` pins the last of them. The exposure is a hand-rolled config and
the fact that nothing would tell you. The block now does, in one sentence that
says something different in each world — verified by driving `initialize` over
stdio twice and diffing the `instructions` that came back.

**The reversibility bullet exists because `destructiveHint` points the wrong
way.** `delete_item` renames into `.trash/` and pairs with `restore_item`, and it
is annotated `true`. A comment has no inverse anywhere in the core; a copied
attachment has none and re-attaching the same basename overwrites the bytes; and
`move_item_to_project` re-keys a subtree, where keys are never reissued and
moving back burns a third set. All three were `false`. A client honouring the
annotations confirms the recoverable operation and waves through three that are
not. No per-tool description could fix this, because each annotation is locally
defensible — it is only the *set* that misleads. That is the same shape as the
re-key warning, which is thorough on its own tool and still incomplete: the
missing information is *comparative*, and ranking exists only across a set, never
inside one member of it. So the bullet is one paragraph about ordering rather
than a restatement of what each tool does.

**`vault_unlink_item` is the smallest part and changed the most.** `removeLink`
was already built, tested and shipped in the desktop app, and `README.md` listed
it as desktop-only; the MCP was the surface that could not reach it. It could not
be registered as-is: `PLAN-LINKS.md` gotcha 8 recorded that `removeLink` matches
on `target` alone while `addLink` dedupes on `(type, target)`, so one call
deletes every link sharing a target. Survivable behind a ✕ a person clicked, who
could see the rows; not behind a tool an agent calls to undo its own last write.
`removeLink` gained an optional `type` that narrows the match and defaults to
today's wide behaviour, so the desktop caller and its two tests are untouched —
and the gotcha 8 case, previously untested on either side, now has both halves
covered. The tool always passes a type, and is annotated `destructiveHint: true`,
given that wrong annotations are half of why this change exists.

**What it buys the block is subtraction.** The append-only warning would have had
to cover links, comments and attachments; with the tool registered it covers two,
and the trap that said otherwise was rewritten before it was ever written down
rather than a week after shipping. That ordering — server surface first,
conversational skills second — is the reverse of what was first proposed, and the
reason is that a skill in `.claude/skills/` triggers only inside this checkout,
while the complaint was always about someone running this server from their own
Claude Desktop. Rules that must reach that reader go in the block; workflows that
may cite the CLI, the desktop app and `npm run menu` go in skills, which are still
to be written and should point at the rules rather than restate them. The
synced-cloud warning living in three places is the failure mode not to repeat.

Three things were deliberately left out and logged in `IDEAS.md` instead:
`removeComment`/`removeAttachment` in the core, which are schema decisions and
not oversights; a real `vault_git_status`, which is one parity pass over
`doctor`, `git-status` and `history` rather than a twenty-eighth tool; and
exposing `components`, which the core accepts on both input types and no MCP tool
sets — a genuine absence, but a field nobody has yet asked for does not earn a
line in every session's context. The two synced-cloud tool descriptions were also
left long rather than shortened to point at the block: that trades guaranteed
guidance for guidance that only arrives if the client honours `instructions`, and
it is worth doing only once the block has been seen working in more than one
client.

Driven end to end over stdio against a real vault: two links sharing a target
under `url` and `note`, `vault_unlink_item` on the `url` one, and the `note` link
still there afterwards.

## The app starts without a terminal ✅ built and driven

The complaint was a console window sitting open all day behind an app that has
no use for it. The obvious reading is that this is what `PACKAGING.md` is for and
the answer is "wait for the packaged build" — and that reading is wrong, which
is the finding this change turned on.

**The console is a parent process, not a window.** `npm run preview` is npm
waiting on electron-vite waiting on Electron; three processes, and the terminal
lives as long as the innermost one because the two above it are still holding
it. Closing the window kills all three. Nothing about that is Electron's doing,
and nothing about packaging is required to undo it.

**The built app has not needed electron-vite at runtime for some time, and
nobody had noticed.** `index.ts` reaches for a dev server only when
`ELECTRON_RENDERER_URL` is set and otherwise does `loadFile` off
`out/renderer/index.html`; a grep for `process.env` across `src/main/` returns
that one variable and `discoverSyncedRoots`'s injected parameter. So
`electron.exe apps/desktop` is the same launch with two fewer processes above
it. `electron-vite preview` was never a dependency of the running app — it is a
convenience for starting it — and the distinction had gone unstated because
every path to the app went through npm.

**A `.vbs` is not a trick for hiding a console; it is a host that never gets
one.** Windows opens a `.vbs` with `wscript.exe`, a GUI-subsystem binary, where
`cscript.exe` is the identical language with a console attached. That is the
whole mechanism. The `0, False` on `Run` — hidden window, do not wait — is belt
and braces, and the part that matters is `False`: wscript exits immediately and
leaves Electron with no parent at all. Verified rather than assumed, by reading
`ParentProcessId` off the main Electron process after a launch and confirming
the parent was already gone.

**The shortcut targets `wscript.exe` and passes the script as an argument**,
rather than pointing at the `.vbs` and letting Explorer resolve it. A `.lnk` to a
script file goes through the `.vbs` file association, which is not reliably
wscript — administrators repoint it at an editor to discourage script execution,
and a stray "Open with" does the same thing one user at a time. On such a machine
the shortcut opens Notepad and the app never starts, with nothing to suggest why.
Naming the host makes the association irrelevant. `shortcutScript()` is pure and
exported for the same reason `connectionSnippet()` is: both ways this shortcut
breaks are invisible on the machine that wrote it and only surface on someone
else's, so a test is the only thing positioned to notice.

**`MsgBox` is the only channel, which is why both guards exist.** Under wscript
there is no stdout — a message printed on the way out would go nowhere, and a
missing build would present as double-clicking an icon and having *nothing
whatsoever happen*. So the launcher checks for `electron.exe` and for
`out/main/index.js` and puts up a dialog naming the command that fixes each
(since TV-185 it offers to run it; see "The shortcut repairs what `npm ci` takes
away").
Driven by moving the built entry aside and confirming no Electron process
started.

**It launches; it does not build.** (Still true of the click itself. Since TV-185
it offers a build in a visible terminal when there is nothing to launch.) Two
arguments, and the second is the one that decided it. A build behind a double-click is about ten seconds of nothing
visible — measured, warm, and minutes on a clone that has to fetch Electron
first — with no console to show progress in; the failure mode is a user clicking
again. And
`package.json` already owns the build-then-launch order for `preview`, with a
comment explaining why that sequence must not live in the menu; putting it in the
launcher too would make that two places, which is the same mistake the
synced-cloud warning made in three. The cost is real and is written down in all
three documents rather than discovered: after a pull that touched the desktop
app, the shortcut starts the old one until `npm run build`.

**Two things it does not fix, both logged rather than papered over.** The app has
no single-instance lock, so a second double-click is a second window over the
same vault — previously unlikely when launching meant typing a command, and much
easier with an icon sitting on the desktop; `IDEAS.md` has it, since it is a
change to the main process and not to the launcher. And a shortcut still requires
a clone, an install and a build on the machine, so it does nothing for the
portability problem. `PACKAGING.md` was rewritten to say which half it now owns,
because its opening line — that you still start the app from a terminal — had
become false.

The icon is Electron's own, taken from the binary with `IconLocation`. There is
still no `.ico` in the tree, and the honest choice was between the stock atom and
wscript's script page, which reads as "some automation" rather than as an app.
`PACKAGING.md` keeps the real icon on its checklist.

One Windows detail worth recording because it looks like it should bite and does
not: `.gitattributes` pins the whole tree to `eol=lf`, and the Windows Script
Host parses an LF-only `.vbs` and starts the app anyway. Checked, not assumed.

## The launcher notices an update is due ✅ built and driven

Starting from an icon rather than a command made the shortcut the one way into
this app that can quietly run a version replaced weeks ago. Every other route
builds on the way past — `dev` and `preview` both do — and the shortcut
deliberately does not, so the staleness it trades for an instant start needed
something to close the loop. The previous change wrote that cost into three
documents. Writing it down is not the same as handling it.

**The check runs after the launch, and that ordering is the design rather than
an implementation detail.** A check in front would spend a `git fetch` of
silence before the window appeared, on every launch including the overwhelming
majority with nothing to report — which is precisely the instant start the
shortcut was built to get. So Electron starts and is orphaned as before,
wscript stays alive a few seconds longer, and a dialog arrives over a running
app or not at all. `launch.test.mts` pins the order, because reversing those two
lines would reintroduce the wait invisibly and nothing else would notice.

**Two questions, deliberately different in cost.** Is the build stale — newest
source timestamp against oldest build output, instant and offline — and is there
a newer version, which needs a fetch. The first is the one that matters most
here and is the one git cannot answer: after `npm run update` the tree is
perfectly clean and the app is still the old one, because update rebuilds the
core alone and `electron.vite.config.ts` compiles the core *into*
`out/main/index.js`. A clean `git status` and a stale app are the same state.
Oldest output rather than newest, so a build that failed partway cannot have one
rewritten file vouch for two that were left behind.

**The verdict travels as an exit code.** VBScript cannot read a child's stdout
without redirecting to a temp file and then owning the cleanup, while
`Run(..., True)` returns the exit code for nothing. 0 up to date, 2 stale, 3
behind, 4 both; anything else — including the 1 Node exits with on an uncaught
exception, and the error `Run` raises when node is not on `PATH` — means the
check could not tell, and the response to that is silence. A test asserts no
verdict is ever 1, since a crashed check surfacing as advice is the failure this
numbering exists to prevent.

**Everything fails soft, which is most of the code.** No git, no remote, no
upstream for this branch, offline, credentials refused, a folder copied out of
its clone: each returns zero and says nothing. `GIT_TERMINAL_PROMPT=0` and
`GCM_INTERACTIVE=never` are both set because this runs from a hidden window —
the first stops a console prompt waiting forever on a stdin nobody can reach,
and the second stops Git Credential Manager raising a GUI dialog that would
appear from nowhere with nothing to say what wanted it. A twenty-second timeout
backstops the rest. The failure mode being designed against is a dialog nagging
on every single launch about something it could not actually determine.

**`Yes` opens a visible terminal**, and picks the command from the verdict:
`npm run build` alone when nothing needs pulling, `npm run update && npm run
build` when it does. Visible and `/k` so the window stays, because this is the
one moment in the whole design where a console is what the user wants — a build
is worth watching and a failure needs reading. `cmd.exe` rather than PowerShell,
since `npm` resolves to `npm.cmd` there and cannot be stopped by an execution
policy, which is the trap `scripts/bootstrap.ps1` exists to explain.

**The bug worth recording is an encoding one, and it was invisible in the
source.** The Windows Script Host reads a `.vbs` through the system ANSI
codepage rather than as UTF-8, so an em dash written into a message arrived in
the dialog as the three characters its UTF-8 bytes spell. It was found by
reading the rendered dialog back out of the window with `GetWindowText` — a step
taken to check the wording, not the encoding — and would have survived any
amount of reading the file. Strings in that file are ASCII now, comments are
not, since nothing renders a comment. `launch.test.mts` pins the rule, and pins
the extractor against a sample with a known answer as well: the first version of
that test passed because it was looking in the wrong place, which a scan for
absence will always do quietly.

All four verdicts were driven end to end, with the dialog text read back out of
the window each time rather than assumed: silent when up to date, the rebuild
prompt naming `npm run build`, and both new-version prompts naming the update.
`No` was confirmed to run nothing; `Yes` was confirmed to open the terminal and
complete the build — which it does with the app still running, so Windows does
not hold `out/main/index.js` open the way it holds a running `.exe`.

## CI, and the three things it decided differently ✅ built

`.github/workflows/ci.yml` runs `npm ci`, a core build, typecheck and the suite
on every pull request and every push to `main`, plus a separate build job. It
came out of an `IDEAS.md` entry, and the interesting part of writing this down
is that the entry proposed a shape and the first real runs overruled it three
times. Each reversal is the sort of thing that only an execution can settle.

**The runner is `windows-latest`, and only that.** The idea argued the opposite,
and argued it well: every Windows-shaped predicate in the tree is tested as a
pure function against canned input — `synced-roots.ts` parsing `reg query`,
`isTransientRenameError` naming `EPERM`/`EACCES`/`EBUSY`, `classifyLinkTarget`
handling `C:\` and UNC paths — so nothing in the suite needs a Windows
filesystem, and Linux would be faster and cheaper. What that reasoning left out
is what a green run would then be evidence *of*. This codebase has Windows in it
on purpose; `menu.mts` routes around the `npm.cmd` shim, and the vault's atomic
write retries its rename for transient Windows locks. Neither path is reachable
on Linux at all, so a Linux pass would be a true statement about a program
nobody runs. Cheapness is not the axis.

**The build job exists, where the idea said to leave it out at first.** The
argument for omitting it was that typecheck already covers all five projects and
`build` only adds bundling, while `prebuild` forces the lazy Electron download on
every run. The first half is exactly wrong in a way worth remembering: typecheck
reads types and never invokes the bundler, so a change can typecheck clean and
fail to build. The second half was real and got solved rather than avoided — the
Electron binary is cached on `package-lock.json`'s hash, and the job is kept
separate so it is the only one paying for it.

**The engines floor was a guess, and CI is what turned it into a fact.**
`package.json` claimed `>=20`, which nothing had ever run. `npm test` globs its
test files; npm hands scripts to `cmd.exe` on Windows; `cmd.exe` does not expand
globs; and Node only learned to expand the pattern itself in 22. The suite could
therefore never have run on 20, in any workspace. Node 20 also left LTS on
2026-04-30. The floor moved to 22, and the matrix runs 22 and 24 — 22 because a
claim nothing tests is a guess, 24 because it is what this gets developed on.

**One thing no one predicted.** The check job builds core before typechecking,
because `apps/desktop` imports the `todo-vault` workspace package whose `types`
field points at `dist/index.d.ts` — build output, and gitignored. A working copy
has that directory lying around from earlier builds, so typecheck passes locally
and a clean checkout reports `Cannot find module 'todo-vault'` ten times over.
This is the class of bug CI exists for: not a mistake anyone made, but a
dependency on local state that no amount of reading finds, because every machine
that could notice it already had the file.

What has *not* been done is the part the idea was most interested in, and it
stays in `IDEAS.md`: a check that compares the test counts written into prose
against the ones the suite reports. That drift has now recurred twice more since
the entry was written. `main` also remains unprotected — verified, not assumed —
so a red run is still a red X that can be merged straight past.

## `vault jira discover` ✅ built, and the one thing here never run for real

This was Phase 5 work that arrived early, because it had stopped being a missing
feature and become a false statement. `buildPushPlan` emits a warning during a
real push — "Run `vault jira discover` to find the custom field id for your
instance" — and `cli.ts` had no case for that subcommand. The `fields` JSDoc in
`jira.ts` said the same thing. Every other gap in this repo is something a
*reader* notices; this one was the app telling a *user* to run a command that
would answer `Unknown command`.

**It reads and prints, and both halves were settled by precedent rather than
decided fresh.** Reading only follows from `jira.ts`'s own opening: the vault is
upstream of Jira and never a mirror, so nothing here creates, updates or
transitions anything — discovery is two GETs against metadata. Printing rather
than writing `jira-map.yaml` is the argument `[C] Connect Claude` had already
had with `claude_desktop_config.json`: merging into a file means reserialising
everything around it, and `jira-map.example.yaml` is nine tenths comments
explaining what each value is for. A writer would have to preserve those by hand
or destroy them.

**Credentials come from the environment, not from flags.** A token passed as
`--token` is in shell history and in the process list. This repo already treats
a credential as something with no read path at all — the Anthropic key goes into
`safeStorage` with no getter on the IPC surface — and a discovery convenience is
not the place to lower that bar. `--url` and `--project` are flags because
neither is secret and neither can be guessed: no map exists yet to read a
`baseUrl` from, and issue type names are per project.

**The two findings worth reporting rather than resolving.** Jira permits two
fields to share a display name, and a company-managed and a team-managed project
each having their own "Story Points" is the ordinary way it happens — picking
one silently is how estimates end up written into a field nobody reads, so both
come back as `alternatives` for a person to settle. And a site that renamed
Story to "Deliverable" cannot be inferred, so unmatched types are named in the
output instead of guessed at. The command's value is that it is checkable: every
id is printed beside the name it carried on the instance.

**A bug the tests caught that reading would not have.** The candidate name lists
originally held case variants — "Story Points" beside "Story points" — while
matching was already case-insensitive, so a single field matched twice and
surfaced as a phantom duplicate in exactly the ambiguity report that exists to
be trusted. Names are now listed once, and matches dedupe by id rather than by
name, since two genuinely distinct fields sharing a name is the finding and one
field counted twice is the bug.

**`packages/core` now globs its tests.** It ran `test/vault.test.ts` by name,
which is not a suite so much as a suite that silently ignores everything added
to it — this change added the second test file and would otherwise never have
run it. That also makes the `>=22` floor in that workspace load-bearing rather
than merely consistent with the root: the glob is expanded by Node, because npm
hands scripts to `cmd.exe` and `cmd.exe` will not do it.

**What has never happened is a request to a real Jira.** The pure matchers are
covered by twelve tests against canned payloads, and the command was driven end
to end against a local stub serving realistic `field` and `createmeta`
responses — which proves the URL building, the Basic auth header, the zod
parsing and the matchers, since the stub 401s without credentials and answered
with data. Argument handling and the unreachable-host path were driven too. None
of that is evidence that Atlassian answers in the shape assumed here. The first
run against a real instance is what would turn this from plausible into
verified, and it is the only way to find out.

## A `+ new child` from the open item ✅ built

The only route to a child used to be the toolbar's **+ New**, which opens the
create form with Parent empty and asks you to find the item you were just
reading in a menu. The detail panel's Children section now carries the
affordance itself — a button in the heading that opens the create form already
pointed at the open item.

**The type and the parent have to be set together, in initial state, or the
form silently undoes the prefill.** `CreateDialog` defaults `type` to `"task"`
and runs an effect that clears `parent` whenever the chosen type makes it
illegal. A parent-only prefill survives from an epic — a task's legal parents
are epics — and is wiped everywhere else, since a story, task or bug can only
parent a subtask and `type` is still `"task"` when the effect first runs. The
form would look like it had ignored the click. Both values go into `useState`
initialisers rather than an effect after mount, so the clearing effect's first
run always sees a legal pairing.

**The menu is filtered by the open item's type, not the four non-epic types
flat, for the same reason.** `CHILD_TYPES` in `pieces.tsx` answers "what may
hang off this type" — the inverse reading of `legalParents`, which answers
"what can this type hang off." `epic` is never offered: an epic takes no
parent, so a child that is one cannot exist. An unfiltered menu would let `+
new task` open under a task, a pairing the vault refuses, and reintroduce the
exact silent-clear failure through a control that looks deliberate. Where only
one type is legal — everywhere except an epic — there is no menu at all: the
button names the type directly (`+ new subtask`), since a menu of one is a
wasted click and the type is genuinely prefilled, not guessed.

**The Children section now renders whenever the open item's type can have
children, with the button as its empty state, because an epic with no children
is worth seeing as an absence rather than a missing section.** It used to be
gated on `related.children.length > 0`, which hid the section from exactly the
item most likely to want a first child. The empty state — heading, button, one
faint "No children." line — is a direct copy of the Links section's existing
`+ add` / `field-note` pattern rather than a new idea, so it costs three lines
of vertical space at rest and no new CSS.

`NewChildControl` (`ItemDetail.tsx`) is the same native-`<select>`,
focus-and-`showPicker()` pattern `ParentField` already uses just above it in
the same file, for the same reason: the panel scrolls its own body, and a
native select renders its list above the page rather than needing to be
reasoned about inside that scroll. `creating` in `App.tsx` became
`NewItemDefaults | null` instead of a boolean, carrying `project`, `type` and
`parent` from wherever the click originated; the toolbar's **+ New** and the
`n` shortcut still pass `{}` and land on an unprefilled `task`, which is the
regression this change was likeliest to cause.

One interaction was left deliberately unhandled: pressing **Draft** in the
opened form can clear the prefilled parent, because `draft()` sets `project`
and `type` from Claude's answer and never touches `parent`, so if the draft
changes either in a way that makes the parent illegal, the same clearing
effect fires. That is the effect doing the right thing — the parent genuinely
became illegal — and the Parent select still shows the true state, so nothing
is hidden. No core work: `parent` was already accepted on create by the vault,
the CLI and `vault_create_item`.

No unit test — `pieces.tsx` and `ItemDetail.tsx` are exactly the kind of `.tsx`
module the desktop suite already excludes, since `tsx --test` importing JSX
drags React in. Verified with a clean `npm run typecheck` (which does cover
`CHILD_TYPES`'s `Record<ItemType, …>` exhaustiveness and the `overlaid`
boolean-to-union change) and, short of a full click-through, a Vite dev-server
fetch of all four touched files confirming each transforms without error.

## Comments get the description's editor ✅ built and driven

The comment box was an `<input>` inside a `mini-form`, so a newline could not be
typed at all, and bodies rendered as raw text. Both halves now reuse what the
description already had: `RichEditor` mounts in place of the input, and bodies
render through `Markdown` instead of `{entry.body}`. No core work — `addComment`
already only trimmed its input, and the frontmatter writer already emitted a
`body: |-` block scalar for anything multi-line.

**The comment editor takes `onChange`, never `onCommit`.** `RichEditor`'s
`onCommit` is what wires blur-to-save and Ctrl+Enter — the right bargain for a
description, which can be edited again after a stray commit. A comment cannot be
removed, so a half-typed paragraph posted because the sidebar was clicked would
be permanent. The cost is real and was taken deliberately: Enter now types a
paragraph instead of submitting, and Ctrl+Enter is dead rather than merely
unbound, because `commit()` returns early with no `onCommit` to call. Posting is
type-then-click-**Comment**, full stop. `onCancel` is omitted for the same
reason in miniature — Escape would discard a paragraph with no undo, and stays
the panel's key instead. Both omissions are also why the toolbar's
`Ctrl+Enter saves · Esc cancels` hint does not render on this mount; that
condition already existed in `RichEditor`, unchanged.

**`.description` split into a frame and `.prose`.** The old rule was two
stylesheets in one selector — chrome (background, border, padding, cursor) and
typography (font size, heading scale, list/quote/code rules) — and a comment
wants only the second: `.comment` already draws its own left rule, and a
bordered inset box nested inside it would read as an editable field, which a
posted comment is not. Renamed rather than duplicated, the same reason
`description.ts` is one grammar instead of two: thirteen descendant selectors
moved from `.description X` to `.prose X`, and the three mount sites
(`Editable.tsx`'s read view, `RichEditor.tsx`'s `rich-surface`, and the new
comment body) each carry both classes now. `.comment-body`'s own font-size and
line-height became redundant once `.prose` supplied them and were dropped;
`white-space: pre-wrap` was deleted outright, since rendered markdown supplies
real line breaks and pre-wrap would double every gap between blocks — the same
trap `.description` had already hit once.

**Rendering old comments as markdown reinterprets them, and that was accepted
rather than avoided.** Every existing comment was typed into a plain input by
someone with no reason to think markdown was in play; a body opening `- `
becomes a bullet, `*roughly*` loses its asterisks. Unfixable, since a comment
cannot be removed — but measured rather than guessed: the example vault held
exactly one comment that rendered differently, and it rendered *better* (a
backtick span someone clearly meant as code). No `format` flag, no per-comment
opt-out — a second grammar for comments would be the drift `description.ts`
exists to prevent, and comments are not pushed to Jira, so there was never a
correctness argument for a richer one.

`commentGeneration` remounts the editor after a successful post, `CreateDialog`'s
`draftGeneration` trick under a local name — `useEditor` takes its content once,
at mount, so `setComment("")` alone would clear the state and leave the typed
text on screen.

No unit test, consistent with the rest of the panel: `ItemDetail.tsx`,
`RichEditor.tsx` and `Markdown.tsx` are all `.tsx` the desktop suite already
excludes, since `tsx --test` importing JSX drags React in.

**Driven in the real app** instead, against the seeded fixture vault, under
`apps/desktop/e2e/comment-editor.e2e.mts` — see "Driving the desktop app with
Playwright" below for the harness itself. The old comment renders as markdown
while the file on disk still holds its literal backticks, the bargain this
feature actually struck. The `Ctrl+Enter saves · Esc cancels` hint is absent
from this mount, proven against the description editor's own hint as a positive
control rather than trusting an unrendered `.field-note` to mean what it looks
like it means. Blur does not post, with the blur itself confirmed via
`document.activeElement` before concluding anything from what did not follow
it. Ctrl+Enter is inert, confirmed by zero `<br>` and byte-identical text
rather than only an unchanged comment count, so a capture-phase handler that
later moved to the bubble phase would still be caught. And posting for real
works — the positive control the two negative checks above depend on to mean
anything at all.

The one check that still wants a person: a nested `> quote`'s left border
reading fine next to the comment's own, in both colour schemes. Two same-width,
same-coloured `border-left` rules stacked can only be proven offset by a
measured amount, not proven to actually *read* as two rules rather than one
thick line or an artefact — the same limit the reporter datalist's "a check
that reads the DOM cannot verify a native control" already put a name to.
`apps/desktop/e2e/artifacts/panel-dark.png` and `panel-light.png` are that
check, and being looked at by a person is what discharges it.

## Driving the desktop app with Playwright, so a click-through stops needing a human ✅ built and driven

The comment editor above was the trigger, but not a one-off: `ItemDetail.tsx`,
`RichEditor.tsx` and `Markdown.tsx` are exactly the `.tsx` the desktop suite
deliberately excludes, since `tsx --test` importing JSX drags React in. So the
panel where most recent work has landed had no automated coverage of any kind,
and every change to it ended the same way — a green typecheck, unverified
behaviour, and a note asking someone to go and look. `npm run e2e` now builds
core and the app, launches the built app against a throwaway vault, drives the
comment editor, and answers those questions — leaving a harness the next panel
change reuses instead of rebuilding.

**`playwright-core`'s `_electron`, not `@playwright/test`** — and **this
supersedes the two "not installed" notes above**, on the related-items status
colour and on bulk edit, rather than editing them: both drove the app over
`--remote-debugging-port` and Node's global `WebSocket` because
`playwright-core` genuinely was not installed at the time. It is now. The
tempting argument against it was the install script — `@playwright/test` pulls
`playwright`, which downloads three browsers this harness would never launch —
but that argument does not hold: the script only downloads browsers, so
`allowScripts: { playwright: false }` would deny it with no functional loss,
Electron already being the browser. The decisive argument is that
`@playwright/test` cannot be run by `tsx --test` — it wants its own CLI, its own
config, its own idea of what a test file is — and this repo has exactly one test
runner. A second one means two answers to "how do I run a test here," a
permanent conceptual cost the polling loop below did not need bought. Auto-
waiting lives in the *library*, not the runner, and comes with `playwright-core`
unchanged — every action retries actionability and every read that resolves an
element waits for it, which is the overwhelming majority of e2e flake, free.
What auto-waiting does not cover is a read that answers about right now
(`count()`, `isVisible()`, …), and "the comment list grew by one" is only true a
React render after the IPC round trip — so `eventually()` and `stays()` in
`e2e/drive.mts` were the only waiting logic this needed writing. The honest cost
is the trace viewer; partly bought back by piping the renderer's console and the
main process's stderr into the test output, and screenshotting the failing case
on the visual check. And the dependency itself: `playwright-core` installed at
~14 MB with no browser download, against a `node_modules` already at hundreds of
MB whose `electron` alone is 351 MB — and `electron` is itself a
`devDependency`, as are `react`, `vite` and `typescript`. Nothing here builds or
launches without them, so "why is a test tool in everyone's install" has an
answer worth writing down once rather than re-arguing at review time.

**`.mts`, not `.ts`.** `apps/desktop` has no `"type": "module"`, so tsx
transpiles a `.ts` file here to CJS — and `todo-vault` is `"type": "module"`
with no CJS entry, so `import { Vault } from "todo-vault"` would become a
`require()` of an ESM-only package, working only on Node ≥22.12 while `engines`
says `>=22`. `.mts` is unambiguously ESM regardless of the package's own
`type`, matching `scripts/*.mts` at the repo root. A fourth tsconfig
(`tsconfig.e2e.json`) rather than folding `e2e/**` into `tsconfig.test.json`:
that config uses `"moduleResolution": "bundler"`, `.mts` with `.mjs`-suffixed
specifiers wants `NodeNext`, and `*.ts` globs do not match `.mts` regardless. It
is wired in as a fourth `tsc --noEmit -p` pass, which does pull `e2e/**` into
CI's `check` job — deliberately: `playwright-core` has no browser to download,
`npm ci` installs it in seconds, and typechecking reads its types without
launching a binary.

**A throwaway vault, and a `--user-data-dir` checked against the app's own
answer, not the string passed in.** The desktop app ignores `VAULT_DIR` — only
the core's CLI and MCP server read it — so the only way in is an isolated
`--user-data-dir` holding a pre-written `settings.json` naming a throwaway
vault, which also avoids the first-run picker's native OS dialogs that no
harness can click. Before the harness does anything else it asks the running
app for its own `app.getPath("userData")` over Electron's `evaluate` and asserts
that answer — not the path this run constructed — resolves under the OS temp
directory. If `--user-data-dir` were ever silently ignored, the app would open
whatever vault this machine last used and every write this suite makes would
land in it: not a flake, damage. `git init` plus a repo-local identity, not
merely `git init`: `VaultService` always opens `{ git: true }` and the core's
auto-commit is best-effort and never throws, so a vault with no identity at all
would not fail — it would silently fail to commit on every write, leaving
`gitStatus().healthy` false and a `banner-info` in `App.tsx` shifting every
screenshot down.

**Teardown asks, checks, then insists.** An earlier driving run, on the
`reporter` field above, recorded `app.close()` not killing the instance, leaving
two briefly live at once — so `close()` here races `app.close()` against a 10s
timeout, checks `process.kill(pid, 0)` for whether the Electron process is
actually gone, and only then runs `taskkill /pid <pid> /T /F` (`/T` for the GPU
and utility child processes, which would otherwise keep the temp directory
open). `fs.rm`'s own retries never clear a Windows `EPERM` — git marks objects
under `.git` read-only, the same reason a Windows worktree refuses to delete —
so removal falls back to `cmd /c rd /s /q`. And because a crashed run can still
leave a leaked Electron holding handles no amount of retrying will free, every
new run first sweeps sibling temp directories over an hour old: the only cleanup
that reliably happens is the one done by the *next* run, not the one that made
the mess.

**Six checks, all under `apps/desktop/e2e/comment-editor.e2e.mts`, one app and
one vault, run in order.** An old plain-text comment renders as markdown while
the file keeps its literal backticks. The `Ctrl+Enter saves · Esc cancels` hint
is absent from the comment form, proven against the description editor's own
hint as a positive control. Blur does not post — with the blur itself confirmed
via `document.activeElement`, the biggest false-pass risk in the file, before
concluding anything from what did not follow it. Ctrl+Enter is inert, confirmed
by zero `<br>` and byte-identical text rather than only an unchanged comment
count. Posting for real works, the positive control the two negative checks
depend on to be falsifiable at all. And a quoted comment's border sits at least
~8px inside the comment's own — mechanical, and paired with three screenshots in
`e2e/artifacts/` (gitignored) for the part no DOM assertion can prove, per the
reporter datalist's lesson above. Proved the suite can actually fail by
temporarily flipping the Ctrl+Enter check to expect a post, watching it go red,
then reverting. Across the whole run the real `vault/` at the repo root stayed
untouched — same precedent the reporter section set.

CI stays out of scope, deliberately: it belongs in `ci.yml`'s **`build`** job,
which already caches the Electron download, not in `check`, which never
downloads Electron and would otherwise pay the ~150 MB twice across the Node
22/24 matrix.

## `vault-capture` and `vault-update`, the draft-then-confirm step for an external Claude ✅ built and driven

The in-app assistant already solves this problem once: `claude.ts` hands
Claude the live project list, categories, and labels in use, then drafts
straight into the create form, where the user sees every field before
anything is written. An external Claude talking to the vault through the MCP
server has no form. Every write tool looks identical from outside —
`vault_update_item` moving a due date and `vault_move_item_to_project`
re-keying a subtree are both one call — and nothing prompted filling in the
fields (category, labels, parent, due date, reporter) that make an item
findable a month later instead of a bare summary nobody can find again.

Two project skills, `.claude/skills/vault-capture/` and
`.claude/skills/vault-update/`, split on trigger rather than tool — "add a
task" and "push it to Friday" arrive in different moods and need different
material in front of them. Alongside `git-recover` / `ship-change` /
`start-change`, so they ship with the repo on clone and are scoped to this
checkout, the same trade those three already made.

**The draft is the question, not an interrogation.** The naive reading of
"ask or assume" is a per-field decision procedure, which produces five
questions before a single task exists. Inverted instead: resolve everything
into one complete draft, mark what was inferred with a `←` note, and let one
reply correct all of it. A question only comes *before* the draft when it
truly can't be built without an answer — no project fits, two fit equally, or
the note implies an illegal hierarchy. Category and label reuse comes from
reading `vault_list_items` before drafting, the same context `claude.ts`
already assembles, rebuilt from the MCP side.

**The confirmation ladder comes from two axes, not a field list.** Who chose
the change — named by the user, or inferred by Claude — crossed with what it
costs to be wrong — cheap to undo, or hard/wide. A named, cheap change (a due
date) just happens, reported in one line after the fact. An inferred or
costly one gets confirmed, and for a costly one the confirmation says what it
touches, not just what it is — "re-keys ACME-4 and its subtask ACME-5, drops
the ACME-1 epic link" rather than "move ACME-4 to OPS?" A list of fields would
need re-deriving by hand for every case it didn't anticipate; the two axes
don't.

Twelve traps are encoded in `vault-update/references/significance.md`, each
one a case where a tool's own description states the rule correctly but too
late — by the time an agent has already chosen `vault_update_item` with a bare
`labels: ["urgent"]`, the four words in that tool's description warning that
labels replace the whole list are behind it. The skill's job is catching the
moment ("add a label" *sounds* like it should be additive) before the call is
reached for, not restating rules the tool descriptions and `SCHEMA.md` already
carry correctly.

Driven against the real dev vault on the branch before merging, each check
reverted after: capture on "add a task to chase the renewal quote" reused the
existing `Procurement` category and `vendor` label rather than coining new
ones; "add a label 'urgent' to ACME-6" preserved `reporting` and `finance`
through a read-modify-write; "I did the morning batch check" on the daily-
cadence `OPS-1` ticked it and left `status` at `todo` rather than closing it
for good; and forcing `ACME-10` from `todo` straight to `in_review` failed
exactly as `SCHEMA.md`'s transition table says it should, then succeeded once
routed through `in_progress`, which also confirmed the `startDate` auto-stamp
along the way. The remaining prompts in the plan's eleven-prompt test table —
a project-move confirmation, `copy: false` on a synced-folder path, a project
rename, a four-item brain-dump split — were left unrun in favor of shipping
the four covering the sharpest failure modes: silent data loss, a permanently
retired recurring item, and a hard validation error.

Left for later, sketched in the plan and not built: `vault-groom` (the
hygiene sweep — stale `in_progress`, missing categories, orphaned epics),
`vault-jira-push` (the multi-tool push loop, worth building once Jira use is
more than one item), and `vault-review` (agenda reporting, lowest priority
since `vault_get_agenda`'s own description already carries most of the
banding advice).

## A Calendar view, beside Agenda ✅ built and driven

A fifth tab, between Agenda and History because the two date-shaped views
belong together. The agenda ranks; the calendar arranges — a month grid is the
one layout that makes density visible, answering "what does the shape of this
month look like" where the backlog column, the board card, and the agenda's
list all only answer "what is coming up."

**It reads `filtered`, not the core.** Deciding which dates count as "this
week" is core logic the agenda rightly goes over IPC for, but a month grid is
pure layout over items that already carry a date. So `calendar.ts` +
`CalendarView.tsx` work from `filtered` in the renderer, the way the board and
backlog do — every toolbar filter narrows the grid the same way it narrows the
board, unlike the agenda, which notably takes only `visibleItems` and a scope.
No new IPC channel, no `shared/api.ts` change, no main-process work, and it
re-renders synchronously with every edit.

**Due dates only.** An item appears on a day when `item.dueDate` equals it;
recurring items appear only if they also carry one. Projecting cadences onto
the grid (a weekly item landing on each Monday) was considered and rejected —
a single daily item would put a chip in every cell, burying the deadlines the
view exists to show. Recurrence is a schedule, not a deadline, and the agenda
already has a section that says so.

**Sunday-anchored weeks**, deliberately apart from `recurrence.ts`'s
Monday-anchored `startOfWeek`. The two consumers that key off that shared
anchor — the agenda's week bands and a weekly cadence's period — never draw a
grid, so there was no second consumer for the calendar's own visual anchor to
stay in step with. A small local `sundayOnOrBefore` in `calendar.ts` handles
it, tested on its own in `test/calendar.test.ts` alongside `stepMonth` and the
priority/key tie-break `compareWithinDay` uses within a day.

**The grid grows; it does not truncate.** Rows are `minmax(110px, auto)`, so a
heavy day makes its week taller rather than hiding chips behind a "+N more" —
which would break the keyboard walk, since `j` stepping onto an off-screen chip
is exactly the failure `orderedKeys` exists to prevent.

**Overdue work from before the visible month** gets a one-line banner above
the grid with a jump-to-earliest button, so the view never silently reads as
"you are clear" just because last month's deadline scrolled off the left edge.

Phase 1 shipped the read-only grid: `calendar.ts`, `CalendarView.tsx`, the tab
(renumbering History from `4` to `5`), the month stepper, `[`/`]` to page
months, and `j`/`k` walking the grid in reading order through `orderedKeys`.

**Phase 2, drag to reschedule, followed the same session.** `Board.tsx` was
the working model: `@dnd-kit/core`'s `DndContext` wraps the grid, each day
cell is a `useDroppable` keyed on its own `YYYY-MM-DD` — already globally
unique across the grid, leading/trailing days included, so no composite id
was needed the way the board needs one for `project` + `status` — and each
chip is a `useDraggable` keyed on the item's key. Dropping fires
`vault.mutate(() => window.vault.updateItem(key, { dueDate }))`, a plain field
on `UpdateItemInput` that needed no schema change. Deliberately kept out of
Phase 1: a calendar that only reads is useful on its own, and a mis-drop that
silently rewrites a deadline is a worse bug than a missing feature — so it
shipped once the read-only view had already proven itself.

Driven end to end against the built app: a chip dragged from a seeded item's
due date onto today's cell moved the due date on disk and the chip followed
in the DOM, checked on both layers the way the comment-editor e2e suite
already does. No permanent e2e file was added — the drag path was verified
with a throwaway script against `e2e/harness.mts`, then deleted, in line with
the plan's own "Verifying it" section treating this as a by-hand check rather
than an addition to the unit suite.

**The seven columns came out uneven, and the fix was one keyword.**
`.cal-grid` read `grid-template-columns: repeat(7, 1fr)`, which looks like
seven equal fractions and is not one: `1fr` is shorthand for
`minmax(auto, 1fr)`, and grid track sizing always satisfies every track's
*minimum* before the `fr` units divide whatever space is left. With `auto` in
that minimum slot, a track can never end up narrower than its widest chip's
min-content width — and `.cal-chip`'s `white-space: nowrap` makes that width
the chip's entire un-truncated summary, since intrinsic sizing runs before
`overflow: hidden` / `text-overflow: ellipsis` get a chance to clip anything.
The practical effect: a Tuesday holding a long summary grew visibly wider than
its neighbours, the header row (sharing the same grid) drifted out of line
with the days below it, and past a certain point the whole grid started
scrolling sideways — which a seven-day week, unlike the board's paginated
columns, has no business ever doing. The fix takes content out of track
sizing entirely: `repeat(7, minmax(0, 1fr))`. An explicit `0` minimum means
all seven tracks split the container evenly regardless of what is inside
them, and the truncation CSS that was already sitting on `.cal-chip` — written
for exactly this, never once engaged — finally does its job. Deliberately not
given the board's `minmax(170px, 320px)` floor: the board can fall back to
horizontal scrolling because its columns are a list that happens to be six
long, but a week is fixed at seven and cannot be paged, so a floor would just
push the seventh day off the right edge instead of narrowing it. The window's
own 900px `minWidth` already bounds how far the columns can shrink.

Verified with a new permanent spec, `e2e/calendar-columns.e2e.mts`: a positive
control confirming a chip is genuinely truncated (unfalsifiable without it —
seven equal columns is also what an empty grid or the wrong view produces),
equal day-column widths, the weekday header aligned to the columns below it,
and equal-and-widening columns with no horizontal overflow across a resize
from 1000px to 1600px, screenshotted at both. Running it against the
pre-fix CSS first, deliberately, showed the mechanism rather than assumed it:
the positive control itself failed — no chip truncated, because the track
was still growing to fit it — alongside the uneven-column assertion. 10/10
desktop e2e, 112/112 core unit tests, typecheck clean.

## Assignee gets the menu Reporter already had ✅

Reporter and Assignee sit next to each other, hold the same kind of value —
a person's name, typed free-hand, `max(120)` in the schema — and behaved
completely differently. Reporter offered every name the vault had ever been
told; Assignee was a bare text box. The asymmetry was not a decision anyone
made, it was where the work stopped: `knownReporters` was written for the
reporter menu, wired into the two places that needed it, and Assignee was
never revisited. The consequence was the one a suggestion menu exists to
prevent — the same person accumulating as "Dan Okafor", "dan okafor", and
"Dan  Okafor" with nothing offering the spelling already in use.

`knownReporters` generalized into `knownPeople(items, field)` in
`pieces.tsx`, kept as a thin wrapper at its old name because it reads
better at its call sites and because the doc comment above it — about why
the list is derived rather than stored, and how spellings fold — was worth
keeping attached to something. `App.tsx` derives `allAssignees` from the
whole snapshot the same way it derives `allReporters` (hidden projects
included — a name is not an item, and hiding a project should not make a
colleague un-nameable). `ItemDetail`'s Assignee field gets `suggestions`
the same way Reporter's does.

`BulkBar`'s Assignee input got a matching `<datalist>` rather than
`Suggest`, deliberately, even though `Editable.tsx` carries a pointed note
about why `datalist` was wrong *there*: Chromium filters the native popup
against the input's existing value, so a box already reading "Dan Okafor"
offers a menu of one name. The bulk bar's boxes are always empty — they
reset after every commit, because a pick there is an instruction rather
than a fact about the selection — so that failure mode can't arise. And
`Suggest` doesn't express the bulk bar's actual commit semantics anyway:
Enter commits even when empty (clearing the field across the whole
selection), blur commits only when non-empty (a passive click elsewhere
must not read as "clear the assignee for twelve items"), Escape discards.
`CreateDialog` was left alone on purpose — there is still no Assignee
field on the create form, for the same reason Reporter's comment already
gives: who wants the work is known while logging it, who will do it
usually is not.

Taken with it: once the menu folds spellings for Assignee, an exact-match
filter would contradict it — pick "Dan Okafor" off the menu and a query for
"dan okafor" would miss the item just written, which is precisely the
failure the reporter fold was introduced to avoid. `Vault.listItems` now
folds `filter.assignee` case-insensitively in the same pre-pass `reporter`
already gets, the free-text search haystack (`vault.ts` and `App.tsx`'s
client-side filter both) now includes `assignee`, and `schema.ts` /
`SCHEMA.md` describe one rule for both fields instead of spelling out an
asymmetry that no longer existed.

112 core tests green (new: case-insensitive assignee filter, mixed
whitespace/case, assignee-only text search), 65 desktop tests green (new:
5 `knownPeople` tests covering fold, tie-break, whitespace-only values, and
parity between the two fields over the same data), typecheck clean.
Verified by hand against the running app: the detail panel's suggestion
menu, the bulk bar's native datalist popup and its empty-box commit
semantics, and a hidden project's assignee still surfacing in the menu.

## The theme is chosen rather than inherited ✅ built and driven

The app has had a light theme since `004a8f3`, the first Electron commit —
`index.css` carries a `@media (prefers-color-scheme: light)` block that flips
`color-scheme` and redefines the surfaces. What it never had was a way to say
which one you wanted. The OS decided and the app followed, silently: on a
machine reporting light there was no way to see the dark design the app was
actually built against, and on one reporting dark, no way out.

The mechanism is `nativeTheme.themeSource`, not a `data-theme` attribute on the
document, and the stylesheet was not edited at all. `themeSource` changes what
`prefers-color-scheme` reports in every renderer, so the media query that has
been there since day one simply *becomes* the thing the button drives. The
attribute was rejected for a specific reason rather than a stylistic one:
keeping a "follow the OS" option means keeping the media query whatever else is
added, so an attribute would leave the palette with two independent ways of
being chosen — exactly the seam a future token gets added to only one side of.
That is not hypothetical here. `--disregard` was added to `:root` in `e383a5b`,
a day after light mode already existed, and never got a light counterpart, on a
codebase that has only ever had one selection mechanism.

`themeSource` also reaches what CSS cannot. `color-scheme` follows it, so
Chromium's own controls flip with the page — the date picker's popup and its
indicator icon, scrollbars, focus rings — which is the thing `index.css`'s own
comment at the `color-scheme: dark` line is already an argument for: without it
the date input's calendar icon rendered dark-on-dark and the picker "was there
the whole time and simply could not be seen." On Windows the window frame
follows `shouldUseDarkColors` for free.

Three states rather than a toggle, borrowing `themeSource`'s own vocabulary:
nothing in a boolean can express "I have no opinion", so a two-position switch
would strand the user the first time they pressed it, with "follow the OS"
unreachable forever. `system` stays the default and an absent `theme` key in
`settings.json` means `system`, so upgrading changes nobody's rendering.

Theme went into `settings.json` beside zoom, on the argument that file's own
comment already makes — it "is a property of this screen and these eyes, not of
the vault" — but it is applied at a *different moment*, and that difference is
the whole point. `restoreZoom` runs on `did-finish-load`, after the renderer has
painted, which is fine because a page resizing a tick late is invisible. A
theme applied a tick late is a flash of the wrong palette on every launch, so
`applySavedTheme()` runs inside `whenReady` before `createWindow()`. The
consequence removes work rather than adding it: the renderer never fetches the
theme in order to render, only to label its own button, and a label that
resolves one tick late is not visible to anyone.

Which made `backgroundColor: "#111318"` — the colour Chromium paints before the
renderer's first frame — a bug one line below the fix, since under light mode it
is a near-black flash on every launch. It resolves from
`nativeTheme.shouldUseDarkColors` now, and `setBackgroundColor` is called again
when the toggle flips so a later reload does not flash the scheme just left.
While there: `#111318` was never `--bg`, which is `#0f1115`. Harmless in the
dark-only world, but the pre-paint colour exists specifically to be
indistinguishable from the first painted frame, so both constants are the token
values exactly and carry a comment saying they are copies that must move when
`--bg` moves. Main cannot read the stylesheet, so the duplication is
unavoidable; saying so is the mitigation.

The control is one `.btn` in the `.sidebar-foot` row, beside Folder / Trash /
Hidden / Switch / Claude / ?, cycling `◐ Auto → ☀ Light → ☾ Dark`. Not a
three-segment `.chips` group, which is otherwise the house idiom for a small
exclusive set: the sidebar is 236px and that row already wraps at six buttons.
It is labelled with the state it is *in*, never the state pressing would move
to, which settles the ambiguity every mode button has — "does ☾ mean it *is*
dark, or that pressing makes it dark?" — and is the reading that stays true when
the OS flips underneath `Auto`. No keyboard shortcut and no palette entry: a
theme is set once and left, `SHORTCUTS`' Display group is for things pressed
while working, and `CommandPalette` has no command layer to add one to.
Accepted limitation: `.sidebar-foot` only exists once a vault is open, so the
button is unreachable from `Welcome` — which is the wrong moment to be adjusting
a theme and the right one to be picking a folder.

**What the e2e found, and it was not in the product.** The plan flagged one
thing to confirm while writing the spec: whether Playwright's
`page.emulateMedia({ colorScheme })` — which `comment-editor.e2e.mts` uses to
screenshot both schemes — would fight `themeSource`. The answer turned out to be
worse than the question. `electron.launch`'s `colorScheme` option **defaults to
`"light"`**, so Playwright has been forcing `prefers-color-scheme: light` over
CDP in every e2e run since the harness was written, above anything the app does.
The first run of this spec watched Electron flip to dark — `themeSource` and
`getBackgroundColor` both agreed — while the page sat at `rgb(247, 248, 250)`,
the light `--bg`. The harness grew a `colorScheme` passthrough and this spec
passes `null`, which resets to the system default; every other spec keeps the
`"light"` default deliberately, because that is what stops their screenshots
depending on the OS theme of whichever machine ran them. The flip side is
reassuring: `comment-editor.e2e.mts` was never at risk, since its emulation sits
*above* `themeSource` rather than beside it.

The harness also grew what the plan assumed it already had. It hardcoded
`{ vaultRoot, zoomLevel: 0 }` and `close()` removed the whole temp stem, so
there was no seam to seed a theme and no way to relaunch against the same
`userData`. `launchHarness` now takes `settings` and `stem`, exposes
`userDataDir` and `stem`, and `close({ keepStem: true })` leaves the stem for a
relaunch — which is what makes the no-flash check possible at all, since
`win.getBackgroundColor()` reads the colour painted *before* the renderer exists
and no page assertion can see that.

231 tests green (new: 5 in `test/theme.test.ts` — the cycle closes from every
starting point, holds each preference once, has a label and a spoken description
for every state, and recovers to `system` from an unrecognised value), 21 e2e
green across four specs, typecheck clean on all four desktop projects. The e2e
proves the part that matters: `getComputedStyle(document.body).backgroundColor`
resolves to the dark `--bg` after two clicks, which — since no CSS was written
for this feature — is the evidence that the untouched media query is the thing
the button drives.

Checked afterwards by hand, and both fine: the date picker's popup and its
indicator icon follow into Light and back, and the Windows frame follows into
Dark. That was the pair a `data-theme` attribute would have failed silently.

## Identity colours are chosen against both grounds ✅ built and driven

Part 2 of the same plan, and the thing that turned light mode from offered into
supported.

The light block redefined twelve surface tokens and left ten identity hues —
every status, and three of five priorities — at values chosen against `#0f1115`.
Diffing the block against its first version shows it was *born* that way rather
than drifting: it covered surfaces and skipped identity colours from the start.

**But the plan's ranking of the damage was wrong, and measuring it said so.**
The plan's by-hand check was whether the six status dots stay distinguishable at
6px in light, with `--disregard` called "the worst possible token to have
missed". Measured, `--disregard` lands at 3.05–3.49:1 on the light surfaces —
it clears the 3:1 that non-text UI owes, and it was confirmed fine by eye. The
real failure was the tokens that also render as *text*, which that check never
looks at: `--done` is **1.97:1** as `.history-diff-add` on white, and
`--overdue` is 2.60:1 as `.due-overdue`. The History view's whole red/green diff
was failing WCAG AA, and the dots — the thing being inspected — were the half
that mostly worked.

Three things the plan did not mention at all. `--lowest` already *had* a light
value and it was still wrong at 2.63:1, which breaks the rule the plan wanted to
write down — "a token in `:root` and not in the light block is a bug" catches
omissions, not bad values. The three `color: #fff` literals were framed as a
light-mode problem, and two of them are a *dark*-mode problem: `.btn-primary` is
white on `--accent`, which is `#6ea8fe` in dark, at **2.42:1**. And
`.btn-danger:hover` is white on `--overdue` at 2.77:1 in both schemes.

Ten tokens turned out to be seven hues — `--highest`/`--blocked`/`--overdue`
are one red, `--low`/`--todo` one grey — so the design work was smaller than the
count implied. The values were chosen to a 3:1 floor against all three light
surfaces, 4.5:1 for the three that render as text, and checked for mutual
separation with ΔE2000: the closest pair in light is in-progress against
in-review at 15.1, where dark's closest is 16.6. Light is now at least as
distinguishable as dark rather than merely passing.

Two picks worth their reasoning. `--in_progress` takes `--accent`'s light value
because it holds `--accent`'s dark one — that equivalence already existed in the
dark palette, and leaving `--in_progress` behind would have dissolved it in one
scheme only. And `--low` moved despite clearing the floor on its own: `--lowest`
has to stay lighter than `--low` while still reaching 3:1 on `--bg-inset`, and
there was no room under `#7f8796`, so `--low` had to make some. `--todo` and
`--disregard` are the two left unchanged, because the warm/cool split the
`--disregard` comment reasons about is a property of the *pair*.

The three `#fff` became `--on-fill`, defined in both blocks: dark ink in the
dark scheme, where the fills are pale, and white in the light one, where they
are dark.

**The mechanism, which is the part that outlasts the values.** The plan proposed
writing a rule into this document. A rule here would not have caught
`--disregard` either — nothing did, for months. So the invariant is enforced in
`test/tokens.test.ts` instead: every colour in `:root` must appear in the light
block, neither block may introduce a colour the other lacks, every identity
token must clear 3:1 against all three grounds *in both schemes*, the ones that
render as text must clear 4.5:1 where they render, `--on-fill` must be readable
on every fill it is painted onto, and no rule outside the two token blocks may
hardcode a colour literal. The light block now restates every colour including
the three that come out identical, because one redundant line is what separates
"checked, correct against white" from "nobody looked".

It earned itself on the first run by failing on something nobody had suspected:
`--lowest` at `#5d646f` is **2.94:1** against `--bg-raised` — in the *dark*
palette, which this whole plan treated as the finished half. Nudged to `#646c78`.

Left alone deliberately: the twelve `rgb(0 0 0 / …)` values the plan wanted
moved behind tokens. Nine are `box-shadow`, and black shadows on light surfaces
are how light UIs cast shadows; the two backdrops at `0.55` are scrims, where a
heavy dim is the intent in both schemes. Also left: on a selected row the ground
becomes `--accent-dim` and the greys fall to ~2.4:1 — pre-existing, worse in
dark (`--lowest` at 1.5:1 there), and a question about `--accent-dim` as a
selected background rather than about these hues. Both are recorded in the
stylesheet rather than silently skipped.

237 tests green (6 new in `test/tokens.test.ts`), 21 e2e green, typecheck clean,
and screenshots of the board, the backlog and the command-palette scrim read in
both schemes. Not verified: nothing was checked on a real display other than
this one, so the values are right by measurement and by one pair of eyes on one
monitor.

## The board drops the columns its filters have emptied ✅ built and driven

"Hide closed" defaults on and excludes `done` and `disregard` from `filtered`,
so the board drew six columns of which two were structurally, permanently
empty — not empty right now, empty for as long as the checkbox stayed ticked,
which is nearly always. `.column`'s `min-width: 170px` comment recorded why:
six columns fit the default 1360px window with nothing to spare, so the four
that hold work were squeezed to make room for two that never would.

**The rule is "impossible", not "empty".** `visibleBoardStatuses(openOnly,
status)` in `ordering.ts` drops a status when the current filters make it
unreachable, never because nothing happens to be in it. "Hide empty columns"
was the tempting simpler rule and wrong in a way that shows up immediately: an
empty Blocked column is still where you drag a card *to* block it, and it
would flicker as you worked — dragging the last card out of a column would
make the column you just emptied disappear from under the cursor. The
impossibility rule can only change when a filter changes, a deliberate act.
Folding the status select into the same rule cost nothing and fixed the
identical complaint one control over: picking "To do" alone used to leave five
empty columns for the same reason ticking Hide closed left two.

**One function, threaded through both existing entry points rather than a new
one.** `boardColumns` and `boardLanes` gained a `statuses` parameter
defaulting to `BOARD_ORDER`, and `App.tsx` computes `boardStatuses` once via
`useMemo` and passes it to both `<Board>` and the `boardLanes` call inside
`orderedKeys` — the same arrangement `grouped` already had, for the reason
recorded when grouping was built: the keyboard cursor walks the order the eye
sees, and the only way to guarantee that is for there to be one answer to what
that order is. Threading the list into `boardColumns` mattered for a second
reason: that function's own comment already promises "nothing in `items` may
silently fail to appear," and a bucketing pass over a short status list would
have broken that promise for any card whose status wasn't in it. The property
test that promise demanded — every status an item surviving `filtered` could
carry is in `visibleBoardStatuses`' result, for every `(openOnly, status)`
pair — is in `ordering.test.ts` alongside the named cases (`openOnly` alone,
a single status, and the zero-column combination).

**`--columns` already generalised.** It was set from `BOARD_ORDER.length` for
the sticky header row and every lane grid to agree on track count; it became
`statuses.length` and nothing else about that arrangement changed, which was
the entire payoff of that number never having been a literal `6` in the
stylesheet.

**Dragging a card closed survives losing the Done column, via a fixed strip
shown only while a card is in flight.** While `dragging` is non-null, a bar
pinned to `.content` renders one drop zone per status that is both currently
hidden and legally reachable from `dragging.status` via `canTransition`
(`hiddenReachable` in `Board.tsx`). The alternative — revealing the hidden
columns while dragging — was rejected in the plan and stayed rejected: it
would move the layout under the cursor, snapping every live column's width
mid-gesture the same way the file's existing note about regrouping mid-drag
already warns against. Each zone carries `{ kind: "column", project: null,
status }`, so `onDragEnd`'s existing column branch handles it with no new
logic — `project === null` already skips the lane check, correctly, since a
transition never moves an item between projects.

**The real snag was not the one the plan flagged.** It predicted dnd-kit's
default measuring strategy might miss a droppable that mounts mid-gesture, and
said to reach for `MeasuringStrategy.Always` if drops landed nowhere. Drops
registered fine; the actual problem was stacking order. dnd-kit's collision
algorithms compare rects, not paint order, so the card visually underneath a
strip zone was just as valid a `pointerWithin` match as the zone drawn on top
of it, and on a short board the card could win the drop. Fixed with a custom
`CollisionDetection` (`boardCollisionDetection`) that checks for a
`dropstrip:`-prefixed hit first and returns it alone when present, falling
back to plain `pointerWithin` and then `rectIntersection` — the same fallback
chain dnd-kit's own docs use, kept for the reason it's there in the docs: a
fast pointer flick can end a drag between measured positions, landing outside
every droppable under the stricter test.

**The zero-column case gets an explicit empty state**, not a blank screen.
`openOnly` on plus a status of Done or Disregarded makes every column
impossible at once, and the two controls sit inches apart in the same
toolbar. `statuses.length === 0` now renders `.board-empty`: *"Hide closed and
a status of {label} cannot both be true. Untick Hide closed, or pick another
status."*

**Widths.** `.column`'s `max-width` and the grouped grid's `minmax()` ceiling
both moved from 320px to 420px in `index.css`, because `flex: 1 1 0` and
`minmax(170px, 320px)` redistribute the freed space on their own but started
binding at the old ceiling sooner than the wider columns should have had to.
420 rather than no ceiling at all, because a card is a three-line clamped
summary and four unbounded columns on a large monitor would read as a table
that lost its table; six columns don't reach the new ceiling until well past
2000px of content width, so the unfiltered board is unaffected in practice.

Verified against the real app in `e2e/board-hides-columns.e2e.mts`, ordered
subtests against one harness following `calendar-columns.e2e.mts`'s shape:
the default board draws four wide columns with Done and Disregarded absent,
unticking Hide closed brings back six, picking a status narrows to one, Done
plus Hide closed shows the empty state, and dragging a card closes it through
the strip. `ordering.test.ts` covers everything that's a pure function; the
e2e file covers the part that isn't — layout, the gesture, and the one thing
the change put at risk, that closing a card still works once its column is
gone.

## One launch, one window ✅ built and driven

`npm run shortcut` put an icon on the desktop, and with it made a second
double-click an ordinary accident rather than something you had to type. The app
never asked for the single-instance lock, so a second click opened a second
window over the same vault. IDEAS.md asked for what two instances actually do to
be established before the fix, because that decides whether the second copy
should be refused outright or allowed and merely focused.

**What two copies do, measured rather than guessed.** A scratch Playwright probe
launched two copies against one vault and one user-data directory, then drove
both. The IDEAS entry's guess was the wrong one:

- *Stale rendering is not the problem.* An edit made in one window showed up in
  the other within the watcher's debounce. Each copy runs its own `chokidar`,
  and both see every write.
- *Key allocation is.* Six creates in one project, alternating between the two
  windows and fired together, came back as `OPS-6, OPS-6, OPS-7…`. Both calls
  returned success, and only one `OPS-6` exists on disk. The first item was
  overwritten and neither window said so. `allocateKey` is a read-modify-write
  of `.counters.json`. `VaultService.serialize` makes that safe inside one
  process and does nothing across two.
- *Git contends too.* Ten concurrent updates produced eight commits and a
  `Command failed: git add -A` in one window's `gitStatus()`, from the two
  processes racing for `index.lock`. Nothing was lost, because the other copy's
  next `add -A` swept the change into a commit that was not its own. But the
  history banner went unhealthy over a failure that had already healed, and the
  commit messages no longer described their commits.
- Chromium also logged `Unable to move the cache: Access is denied` over the
  shared user-data directory. That is cosmetic, but it shows the profile was
  never meant to be shared.

Silent overwriting decided it: **refused outright**, and the existing window
restored and focused. A second copy has nothing to offer that the first does
not, and "allowed and focused" would have meant keeping a process alive whose
only safe action is to do nothing.

**`requestSingleInstanceLock()` sits at module scope in `src/main/index.ts`, not
in the launcher.** A `.vbs` cannot focus a window it did not create, which is why
the shortcut change left it out. The refused copy calls `app.quit()`, and
`whenReady` also returns early on `!isPrimaryInstance`, because `quit()` is
asynchronous and a copy on its way out could otherwise still reopen the vault
and start a watcher. The `second-instance` handler restores, shows and focuses
`mainWindow`, or creates one if there is none.

**The refusal prints a line to the terminal.** The lock is keyed on `userData`,
which `npm run dev` shares with the desktop-icon copy. A developer who runs
`dev` while the app is already open now gets the running window focused instead
of a new one. Without the line, that looks exactly like the dev build failing
to start.

**The lock does not fix the key race; it removes the common way to reach it.**
The MCP server and the CLI are separate processes over the same vault, so an
external Claude creating an item at the same moment as the app still goes
through the same unguarded `.counters.json` read-modify-write. That race needs a
lock in the core (an exclusive-create lockfile around `allocateKey`, or
`createItem` refusing to overwrite an existing key file), and it belongs in its
own change. It got one: see "Two creates never share a key" below.

Verified in `e2e/single-instance.e2e.mts`. The spec launches through the
harness, minimizes the window, and spawns a bare second Electron against the
same `--user-data-dir` (not a second `launchHarness`, which would wait for a
vault table the refused copy never draws). It then asserts that the second copy
exits 0 inside 15 seconds, that the first window came back from minimized, and
that there is still exactly one window. Minimizing first is what makes the
handler's effect observable, because a window already in front looks the same
whether the handler ran or not. Run against the pre-fix build, the spec fails
with the second copy still running at 15 seconds. Each harness run gets its own
temporary user-data directory, so the lock is per run and parallel e2e runs do
not refuse each other.

## The pile can hide work that is not for today ✅ built and driven

Promoted out of IDEAS.md's "Scheduled as a seventh status", which asked for a
new status and was answered with two filters instead. The complaint was real: a
daily item ticked an hour ago held its slot in the `todo` column exactly like one
nobody had touched all week, and a task meant to begin in November looked, in
every view, like work actionable this morning. `startDate` was stored, edited
and pushed to Jira, and filtered nothing anywhere.

**Why not a status.** The question that decided it, and will decide the next one
like it: *does the item leave the state on its own, or does a person decide it
leaves?* A start date arriving and a recurrence period turning are both the
clock. A stored status for either goes stale the morning it comes true, and the
only fixes are a sweep on load — the app rewriting `status` on files it merely
opened, which lands in history as an edit nobody made — or nothing. Derived
filters have neither problem. The one case a status could still fit, "I have
decided not to look at this yet" with no date, stays in IDEAS.md as `parked`,
to be priced once the filters have been lived with.

**One control, not two.** IDEAS.md described two filters, and the core has them
separately. The toolbar folds them into a single "Hide later" beside Hide closed,
because to the person looking at the pile they answer the same question — is
this for today? — and the toolbar was already seven controls wide. `isLater` in
`later.ts` holds the reading as a pure function, tested in `later.test.ts`.

**Only `todo` is deferred by a future start.** An item in progress, in review or
blocked has begun, whatever its start date says. Moving into `in_progress`
stamps `startDate` with today anyway, so a future start on a started item is a
hand edit, and hiding the item it was typed on would hide the evidence.

**`isTickedFor`, not `isSettledForWindow`.** IDEAS.md named `isSettledForWindow`
as the helper a filter would want. That is right for the agenda, which asks
whether anything more is owed before a *window* closes. The backlog and board
have no window; they ask about today. A window ending today makes the two
functions agree, since every period containing today ends on or after it, and
`isTickedFor` says what is meant without a window argument that is always
`today`.

**Off by default, unlike Hide closed.** Closed work is finished, so hiding it
loses nothing. Later work is real work, and a card vanishing the moment someone
types a start date would read as the edit having deleted it. This is the one
place a default of "off" is doing the job a confirmation would otherwise do.

**Backlog and board only.** The calendar is where future-start work is meant to
be seen, so the checkbox is absent there rather than present and quietly
inverting that view's purpose. The agenda already drops settled items on its
own terms and has its own toolbar branch.

**The core gets `startBefore` and `startAfter`**, mirroring `dueBefore` and
`dueAfter` exactly — inclusive, and an undated item never matches — and
`vault_list_items` exposes both, so an outside Claude can ask what is not meant
to start yet. The app does not use them: its filtering runs over the snapshot in
the renderer, as every other toolbar filter does, and "undated counts as
actionable" is a different predicate from a date range anyway.

257 tests green (128 core, 85 app, 44 scripts), typecheck clean. Driven in the
real app by `e2e/hide-later.e2e.mts`, five ordered checks: off by default with
both kinds of later item listed, ticking it hides a future-start todo and a daily
ticked today while keeping a plain one, the board honours it, the calendar has no
such control, and unticking brings both back. Not verified: the filter's
reading at midnight. `today` is computed when `filtered` recomputes, not on a
timer, so a window left open overnight keeps yesterday's reading until the next
edit or filter change. That is true of every date the app shows, and not new
here.

## A CSV export Jira's bulk create can actually load ✅ built (PR #53)

`vault jira csv` existed, but it was a spreadsheet dump with Jira-shaped column
names. Nine columns wide and untested, it lost most of what the vault knows, and
the worst of that was silent. The `Parent` column carried the local key, and
with no `Issue Id` column for it to resolve against, an import *succeeded* and
arrived with every epic and story unparented.

**It extends `toJiraCsv` rather than adding a script.** The obvious reading of
"write a script to export tickets" is `scripts/export-jira-csv.mts`, and it
would have been a second interpreter of `jira-map.yaml`, free to drift from the
API path exactly as the old CSV path already had. The same item exported by CSV
and pushed by API produced two different issues: one had `buildDescription`'s
link footer and provenance line, and the other had the raw body. Running the
export twice created everything twice, because only `buildPushPlan` skipped
items Jira already held. So the *decisions* both paths must make identically
(eligibility, priority lookup, where `category` goes, whether a start date has a
field id) became named helpers in `jira.ts` that both call. The field
*derivation* deliberately stayed separate: REST wants nested objects and CSV
wants flat cells under readable headers, and a shared shape would have needed a
translation layer harder to read than the two loops.

**What the Cloud importer wants**, each for a reason that shows up only on a
real import:
- `Issue Id` and `Parent id` link rows within one batch. An out-of-batch parent
  already in Jira goes in `Parent` by its real key. An `Epic Link` column is
  added alongside when `fields.epicLink` is set, for older company-managed
  projects.
- Labels and components use repeated columns, not one space-joined cell. That
  takes two passes, because the header's width is the widest row.
- Descriptions are converted to wiki markup by `blocksToWiki`, a serializer over
  the same closed block subset `markdownToAdf` uses, so it can flatten but never
  fail.
- The file has a BOM and CRLF endings, so Excel does not mojibake it on the way
  to being checked by eye. Jira ignores both.

**People are the real import risk.** `assignee` and `reporter` are free text
typed by hand, and Cloud resolves a person column against real accounts: it
fails the row or offers to create a user when it cannot. `Assignee` is always
emitted, because an unassigned bulk import is not much use. `Reporter` is
opt-in behind `--reporter`, because it is the field most likely to hold a name
with no account behind it and the one Jira cares least about. Either way, the
command prints the distinct names it is about to emit, so they can be checked
before the import rather than after a half-failed one.

**`vault jira record --from <csv>` closes the loop.** A bulk import leaves Jira
holding new issues and the vault knowing nothing, so the next export duplicates
everything. `record` reads the file exported back out of Jira *by column name*,
since that file's column order is not ours to assume, and stamps each key with
`markPushed`. An unknown local key is reported and skipped. So is a local key
already stamped with a *different* Jira key, since that is either a double
import or the wrong file, and both want a human. One already stamped with the
*same* key is left alone, because a second stamp would take an edit made since
the first for something Jira has, and the next push would skip it. Without
`record`, the export would be a one-shot, and a one-shot bulk loader gets run
twice.

**Where the build departed from the plan.** The plan said the 500-row cap should
*refuse* rather than truncate. The build *pages* instead, reading `total` from
`listItems` and looping until it has everything, with a guard that stops if the
two ever disagree. A refusal would have made every vault over 500 open items
unexportable, which is the same failure moved to a different place.

**Found on the way: `category` was missing from `pushableFields`**, although
`buildPushPlan` pushes it. Editing a category left the content hash unmoved, so
the item read as pushed-and-unchanged indefinitely. That is the same bug the
`links` comment beside it records. It was latent until `record` existed, and
stamping made it live, because the whole point of a stamp is that the next
export skips what Jira already has. Adding the field changes the hash of every
already-pushed item, so the first export afterwards produces one burst of drift
warnings. That is correct: those items genuinely have an unverified category in
Jira.

**Not doing.** Status: the importer wants status *names*, while `jira-map.yaml`
holds transition names, a different vocabulary. Deriving one from the other
would fail rows for unrelated reasons, and open-only is already the default.
Attachments: a CSV can only reference a URL Jira can fetch, and a local path is
not one. Comments: the importer's `date;author;body` column format is brittle
and lossy, and `buildDescription` omits comments on the API path too.

Covered by `test/jira-csv.test.ts` (new), which tests the silent failures: a
parent and child linked by id, a label containing a space surviving as one
label, a description holding a comma, a quote and a newline round-tripping
through a CSV parser, skip versus drift-warn, BOM and CRLF, an object-valued
default warning rather than printing `[object Object]`, and a category-only
edit moving an item out of pushed-and-unchanged. **Not verified:** no file has
been loaded into a real Jira Cloud importer. The column names come from Cloud's
documentation, and its mapping screen lets a human pair columns by hand, which
limits the damage if one is off.

## `vault-capture` splits an ask into its deliverables ✅ built (PR #54)

A one-line ask, *"create a task for the Emailgistics epic to call Renee and
check stats against the logs"*, came back as one task with two verbs in its
summary. It was filed nowhere, because the epic did not exist, and Renee ended
up either lost in prose or put in `reporter`, although she asked for nothing.
That one sentence holds two deliverables, a container, and a person who is the
object of the work rather than a party to it.

**One test for splitting:** two clauses are two items when either could be
finished while the other is not. The manner, the acceptance criterion, or the
audience of a single outcome ("send the SOW and cc Legal") stays one item. The
test is deliberately about completion rather than grammar, because "and" joins
both kinds.

**A missing container is drafted as an epic, not asked about.** An epic is
cheap to re-parent later. A project is not, because its prefix is stamped into
every child key and re-keying is the costliest operation the vault has. So the
container becomes a project only when the user says so, and the draft names
that alternative in one line.

**`assignee` and `startDate` moved from "never guessed" to guessed with
evidence.** People resolve against the roster of names already in the vault. A
bare first name counts only if exactly one name matches, and an assignee is
inferred only when every open item in the project agrees. A reporter / assignee
/ neither table is what fixes the Renee case: the object of a verb is neither.
Every item now gets a proposed due date derived from the shape of the work,
because an item with no date and no cadence never reaches the agenda.
`startDate` is proposed only as a plan, since the first move to `in_progress`
overwrites it anyway.

**Not verified:** the change is skill prose only. No capture has been run
against a live vault with the new text, so whether it produces the worked
example's draft in practice is untested.

## History turns on from a button ✅ built and driven

Setting up history used to be a manual sequence nobody should have to know:
copy in a `.gitattributes`, `git init`, add, commit, and, the step that
actually bites, have a `user.name` and `user.email` configured first. Miss the
identity and `git add` succeeds while `git commit` fails, and `commit()`
swallows that by design. Every write lands and none is committed. The banner
in `App.tsx` already diagnosed this correctly. What was missing was anything to
click.

**The work is a core method, `Vault.turnOnHistory`, not desktop code.**
Everything it does is git plus the vault root, which is what the core already
owns. It also has to clear `lastCommitError`, which is private to `Vault` for
good reason. And a method there can be reached from the CLI or MCP later
without copying the sequence. The desktop side is one IPC channel,
`vault:turn-on-history`, the first git *write* across the boundary. It runs
through `VaultService.write` like any other mutation, because its
`git add -A` would otherwise race an auto-commit for `index.lock`, the same
contention measured in "One launch, one window".

**The order is the spec, and each step is where it is for a reason:**

1. *Identity before `git init`.* Checked with `git config --get` at every
   level. If it is missing, the method returns `needs-identity` before writing
   anything, so the user is never left with a repo that has no way to commit.
   The check is strict on purpose: some git builds invent `user@host` when
   nothing is set, and a history signed that way is not one anybody chose. A
   name and email supplied by the user are written as **repo-local** config.
   Changing who the user is in every other repository on the machine is not
   this app's business.
2. *`.gitattributes` (`* text eol=lf`) before the first `git add`.* Otherwise
   Windows stages CRLF against the LF the vault writes, and every file diffs
   as wholly modified. It is written only when absent. A user's own attributes
   file is left exactly as it was.
3. *Verify by doing.* `healthy` only goes false after a commit has already
   failed, so a fresh repo looks healthy either way. The method makes a
   `Turn on history` commit and reads it back from `git log` before it
   reports `done`. `--allow-empty` is what lets the same proof cover the other
   repair: a repo that exists, has nothing new to stage, and was failing to
   commit for want of an identity.

**Explain rather than act, and the outcomes are values, not errors.**
`no-git`, `nested` and `needs-identity` come back as `ok: true` results,
because each is the user's next step rather than a failure. Only a real git
error is `ok: false`, and it is shown next to the button rather than in the
shared error banner. With no git, the banner says so and offers **Get git**
(the download page) plus a note to restart the app afterwards, since a running
process never sees a `PATH` change. There is no setup button, because there is
nothing for one to do. For a vault inside a repo that ignores it, the banner
names the outer repo and the button reads **Keep a separate history here**. The
nesting is allowed, but only as a labelled choice (`allowNested`), never as the
side effect of a button labelled "Fix".

**The identity form appears only after main has looked.** Asking every user
for a name and email up front would ask everyone who already has one
configured, which is most people. The first click either finishes or comes
back `needs-identity`, and only then do the two fields appear inline in the
banner. At the 900px minimum width the controls wrap under the sentence
(`.banner-history`) instead of squeezing it to a column one word wide. That was
caught in a screenshot, not predicted.

**The first-run offer is a checkbox on the "Create a vault here" dialog, not a
button in `Welcome.tsx`.** IDEAS.md said to offer it "at the first-run picker
once a folder is chosen". The Welcome screen never sees that moment: choosing a
folder either opens a vault, and the app replaces Welcome at once, or reaches
main's "Not a vault yet" message box. That box is the one place where someone
is deciding how a new vault gets set up, so it gained a checkbox, *Keep an undo
history with git*, ticked by default and shown only when git runs at all.
Anything short of `done` there (typically no identity) falls through to the
banner, which has room for the two fields and the explanation a message box
does not. An existing vault opened from Welcome gets the banner too. So every
first-run path ends in front of the same button, with no second implementation
of it.

Verified in `packages/core/test/vault.test.ts` (six cases) and
`e2e/turn-on-history.e2e.mts`. Both run git with `GIT_CONFIG_GLOBAL` pointed at
an empty file and `GIT_CONFIG_NOSYSTEM` set, because otherwise "no identity"
is only true on a machine that never configured one, and the suite would test
different paths on a developer's laptop and a CI runner. The core cases cover:
nothing written before the identity check; the full sequence ending healthy
with the next auto-commit landing; a failing repo repaired and its error
cleared; nesting refused and then done on request; an existing
`.gitattributes` untouched and a bad email rejected; and `no-git` with an empty
`PATH`. The e2e spec drives the banner from *not a git repository* through the
form to *history on*, then checks the repo: one `Turn on history` commit,
repo-local identity, the attributes file, a clean tree, and the next write
committed as `Update <key>`. The harness gained `git: false` and `env` options
for it. Not driven in a real window: the dialog checkbox (a native message box
Playwright cannot click), the Get git button, and the nested banner. The core
tests cover the logic under all three.

## Two creates never share a key ✅ built

Found while measuring what two app windows do to one vault (see "One launch,
one window"). Six creates fired together came back as `OPS-6, OPS-6, OPS-7…`.
Both calls reported success, and one `OPS-6` was silently overwritten. The
single-instance lock closed the easy way to reach this, but the app, the MCP
server and the CLI are still three processes over one vault, and nothing
serializes them against each other.

**The item file is the reservation.** `allocateKey` still reads
`.counters.json` and proposes a number, but the key belongs to whichever
process *creates the file*. `createItem` now writes through
`createFileExclusive`, which fails with `EEXIST` rather than replacing what is
there. The loser comes back round with `allocateKey(project, above)`, a floor
set to the key it just lost, so each retry makes progress even when neither
its own index nor the counter has caught up with the other process. Twenty
straight losses throw a `VaultError` that says so, since at that point
something is broken rather than racing.

**A hard link, not `wx`, so the atomic write survives.** `writeFileAtomic`
exists so that a reader (the watcher in another window, an external Claude)
sees the whole file or no file. `wx` would keep the exclusivity and lose that.
`createFileExclusive` writes a temp file and then `link`s it into place:
`link` refuses an existing target in one system call, and the file appears
complete. Where the filesystem has no hard links (FAT, exFAT, some shares) it
falls back to `wx`. That gives up whole-or-nothing visibility only for the
milliseconds of the write, and never gives up exclusivity.

**The same guard covers a case that was never a race.** An item file that is on
disk but will not parse is missing from the index, so `highestOnDisk` did not
count it, and the next create could be handed its key and write over the
hand-edit someone was about to fix. The exclusive create now skips it. That
case has its own test.

**`.counters.json` became a hint, and is written like one.** The first run of
the new race test failed on something else, twice over:

- `writeFileAtomic`'s temp name was `pid` plus `Date.now()`, unique across
  processes but not within one. Two writes to `.counters.json` in the same
  millisecond shared a temp file, and the second rename failed with ENOENT. A
  single core `Vault` taking concurrent calls (the MCP server can) would hit
  the same thing. The name now carries eight random hex characters too.
- On Windows, concurrent renames onto one file fail with `EPERM` while another
  holds the target, and twelve creates at once used up `writeFileAtomic`'s
  three quick retries. That was already true before this change: two processes
  could fail a create outright over a bookkeeping file. It was just hidden
  behind the duplicate keys.

Now that uniqueness comes from the item file, the counter's only job is to keep
a *deleted* item's key from being reissued. `advanceCounter` therefore re-reads
before each write and only moves the counter up, so two processes no longer
write it backwards. It retries up to eight times with jitter, and if every
attempt fails it lets the create succeed anyway. The cost is a narrow window in
which one key could be reissued after its item is deleted, and only if no other
create in that project advanced the counter first. That was judged better than
losing what the user typed.

**Not covered at first: moving an item between projects.** `moveItemsToProject`
also allocates keys, and it wrote them through `rekeyItems`, which still used
the replacing write. Giving it the same guard meant making a multi-file re-key
retryable part-way through, so it was left as a change of its own. It got one:
see "A move never overwrites a racing create" below.

Verified in `vault.test.ts`. Two `Vault` instances on one root, standing in for
two processes, fire twelve creates alternately. The test asserts twelve
distinct keys, then reads all twelve summaries back from a third, cold
instance. With the exclusive write switched off, the same test fails on
duplicate keys, so it does exercise the race. With it on, it passed 20 runs out
of 20 after the counter change; before that change it had failed 6 of 10 on
`EPERM`.

## The core talks to one Jira project through one client ✅ built (Jira push, slice A1)

The first slice of `plans/PLAN-jira-push.md`, the design for Phase 5. It adds no
UI. It gives the push, the app's connection check and `discover` a single way to
talk to Jira, and lets them read what one project will accept.

**One client, because the rules are security rules.** `createJiraClient` in
`jira-client.ts` is the only thing in the codebase that sends a request to
Jira. Each of its rules closes a specific way a token leaks, and a second fetch
path would be a second place to forget each one:
- `normaliseBaseUrl` *refuses* `http:` rather than upgrading it, because Basic
  auth over plain HTTP is the token in the clear.
- Callers pass a path, never a URL. Anything that would resolve outside the
  site (`//host`, `://`, `..`) is refused before a request is made.
- Redirects are refused rather than followed, because a redirect carrying
  `Authorization` to another host is the textbook leak.
- The Basic header is formatted inside `request` and nowhere else.
  `JiraError` carries status, path and Jira's own messages, never a header.

The slice-B session asked for the client to land first for exactly this reason.
Its Test connection button would otherwise have needed a request path of its
own in the main process.

**`redirect: "manual"`, not the `"error"` the plan named.** Both refuse to
follow. `"error"` surfaces as an opaque network failure, while `"manual"` hands
back the 3xx so the message can say a redirect was refused and why. One test
asserts a single request with no follow, and another that the token is absent
from the error, the stack and every property of every failure kind.

**A 401 is written as an expiry, not a mystery.** Atlassian API tokens now
expire (a year at most), so the most likely cause of a 401 on a credential that
used to work is time. The message says so and says where to replace it. A 429 is
retried on `Retry-After`, capped at a minute, with a callback so a UI can say
how long it is waiting.

**Scoped tokens are addressed through the gateway.** A scoped token is sent to
`https://api.atlassian.com/ex/jira/{cloudId}`, not the site. `resolveCloudId`
reads `/_edge/tenant_info`, which is unauthenticated on purpose, so it sends no
credential at all. The client keeps the site separately, for links a person
clicks.

**Project metadata, read per project and per issue type.** `jira-meta.ts` reads
the project, its issue types, and each type's create-screen fields through the
paginated `createmeta/{project}/issuetypes[/{id}]` endpoints. Everything
downstream works one issue type at a time, because a field can be required on
Story and absent from Epic:
- `requiredGaps`: the required fields with no default that nothing covers.
- `valueKindFor`: which editor a field needs, with `raw` as the escape hatch for
  Sprint, Team and app fields whose shapes vary by site.
- `searchAssignable`: people Jira will accept as an assignee here, active human
  accounts only.

The renderer can import all of it through the new `todo-vault/jira-meta`
subpath.

**The list key is read tolerantly, and only that.** Atlassian's current
reference names the lists `issueTypes` and `fields`. Older documentation and
some deployments send `values`. Both are accepted, and everything else is
parsed strictly, so a genuine API change fails at the parse and names the path.

**`discover` moved onto both.** It used to have its own fetch helper, and it
matched names against `GET /rest/api/3/field`, which lists every field on the
*site*. That could propose a field this project's create screen does not have,
which Jira then rejects at create time. It also read the deprecated
`createmeta?expand=projects.issuetypes.fields`. Now it matches against the
project's own fields, through the client. It is still a printer: writing the map
is slice A2's comment-preserving writer.

291 tests green (162 core, 85 app, 44 scripts), typecheck clean. The fake
`fetch` in `test/jira-fake-fetch.ts` records every request, so the rules above
are asserted on what was actually sent. **Not verified:** nothing here has
talked to a real Jira. Which list key a live site sends, and whether
`/_edge/tenant_info` answers for every Cloud site, are exactly what the one
hand-run check in the plan is for.

## Jira, part B1: the credential is stored once ✅ built and driven

The first piece of Settings → Jira, from `plans/PLAN-jira-push.md` (slice B,
split in two as the plan allowed). It stores the connection and nothing more.
Test connection, the project picker and the mapping need slice A's Jira client
and are part B2. This half ships on its own because it has no dependency on the
client, and because the storage rules are the part worth getting right before
anything can send.

**`secrets.ts` went from one key to named secrets, with no rule weakened.** It
now has `setSecret`, `getSecret`, `clearSecret` and `secretStatus`, each taking
`"claude" | "jira"`, one file per name in `userData`
(`claude-key.bin`, `jira-credentials.bin`). The Claude functions remain as
one-line wrappers, so the Claude layer did not change. It is one module rather
than a copy per secret because a second secret is exactly when a copied module
starts drifting from the first. The rules are still: main process only, no
plaintext fallback, and a secret that will not decrypt counts as absent.

**Site, email and token are one encrypted blob.** The plan already paired the
email with the token, so the two can never disagree: replacing one re-enters
the other, and the "right token, stale email" 401 cannot happen. Building it
added the site to the same blob, for the same reason in a different form. A
token is issued for one site, and a stored token with no record of which site
might be sent to whatever site a map later names. The map's `baseUrl` still
exists and is still what the push is configured by. The credential's site is
what slice C can check it against before sending anything. The blob is
versioned (`v: 1`), and one this code cannot read counts as no credential, the
same as one it cannot decrypt.

**The site is checked where it is stored, by the rules the client uses.**
`parseJiraSite` is a thin layer over the core's `normaliseBaseUrl`, which slice
A1 landed while this was in review. It refuses `http:` rather than upgrading
it, refuses a URL with a user or password in it, and reduces a pasted board URL
to its origin. B1 first had its own copy of those three rules. It was swapped
onto the core's before merging, so a site the panel accepts is one the client
will accept, and there is only one place the rules can change. The layer adds
two things that matter only in a settings field: a prompt for an empty field,
and `https://` for a bare host. A bad site is therefore never stored at all,
and every request checks it again.

**One way across IPC, as with the Claude key.** `jira:set-credentials` sends
the pair in once. `jira:status` and `jira:clear-credentials` answer with
`{ storageAvailable, credential?: { site, auth, email, verifiedAt? } }`, which is
`summarise()`'s output. That function builds the summary from named fields, so
the token is absent by construction rather than because someone remembered to
delete it. The panel's Replace prefills site, kind and email and asks for the
token, because the three are stored together and the token is the one thing
the panel never has.

**Two token kinds, chosen up front.** A classic token authenticates against the
site. A scoped one goes through `api.atlassian.com/ex/jira/{cloudId}`. The
header is the same and the base URL differs, so the kind is stored with the
credential and resolving `cloudId` is left to slice A's client. The radio
options were first labelled "API token" and "Scoped API token", which gave the
page two controls both named "API token". Playwright's strict locator found
that before a screen reader user could. They are now "Classic token" and
"Scoped token". The scope names the panel suggests ("read and write Jira work
items, read users") are still the unverified fact the plan flags.

**A stored credential reads as "not verified yet".** Nothing in B1 can talk to
Jira, so the panel claims nothing beyond what is on disk. `verifiedAt` already
exists in the blob and the status for B2's Test connection to set.

Verified in `test/jira-credential.test.ts` (site parsing, validation, the blob
round trip, and a summary that never contains the token) and
`e2e/jira-settings.e2e.mts`. The e2e spec drives the panel in a real window.
An `http:` site is refused and no file is written. An https board URL is
stored as its origin. The file on disk contains neither the token nor the
email in plain text, so `safeStorage` really encrypted it on this machine.
Status over IPC is exactly the summary. Replace keeps site and email and
empties the token. Remove deletes the file. Not verified: any request to
Jira. B1 makes none, by design.

## The Jira map is written by the app, and checked against the project ✅ built (Jira push, slice A2)

The second core slice of `plans/PLAN-jira-push.md`. It adds the parts of
`jira-map.yaml` that Settings → Jira fills in, a writer that can fill them in
without destroying the file, and a planner that checks every draft against what
the target project will actually accept.

**The map gains four keys, all optional:** `auth` and `cloudId` for scoped
tokens, `people`, and `extraFields`. A map written before this still loads.
The schema stays `.strict()`, and a `superRefine` refuses `auth: scoped` without
a `cloudId`.

**`writeJiraMap` keeps every comment.** `discover` refuses to write this file,
because parse-and-reserialise would destroy the explanations that make it
usable. That was right for that kind of writer. `YAML.parseDocument` instead
edits values in place with their comments still attached, so the writer takes
path-level edits and changes only those paths:
- **Paths, not objects.** Replacing the whole `fields` block would take its
  comments with it.
- **Validated before disk.** An edit that would make the map invalid is refused,
  and the file is left byte-for-byte as it was.
- **No place for a secret.** Strictness means an invented key such as `token` is
  refused at any depth.
- **Committed like other writes.** `Vault.commitChange` lets the app's save land
  in git beside every other write.

**A first write starts from the example's own text.** The example is embedded as
`JIRA_MAP_TEMPLATE`, so a packaged app, which has no repo to read the example
from, still writes a commented file. `scripts/sync-jira-map-template.ts`
regenerates it, and a test fails, naming that script, whenever the two differ.
Building this surfaced a trap in the example: `startDate: customfield_10015` and
`estimate: customfield_10016` were live values, with a comment saying not to
trust them. A person copying the file might read that comment. An app writing
from it would not, and would silently keep a guessed id that is wrong on half of
all sites. Both are now commented out. An unset start date field produces the
existing warning, which is the safe failure.

**Assignees go by account id.** Jira Cloud stopped accepting `{ name }` for
users in 2019, so the old payload was refused for every assigned item.
`people` maps the vault's spellings, case-folded as `listItems` folds them, to
`{ accountId }`. A name with no entry is left unassigned, with a warning rather
than a refusal, because the rest of the issue is still worth creating.

**Extra fields are applied first, and the item's own fields last.** An extra
field that happens to share an id with a vault field, such as `priority`, must
not override the item. `ask` fields send their prefilled value unless the push
pane passes an `askValues` override, which applies to that push only.
`issueTypes` limits a field to the types that have it.

**With `meta`, each draft is checked against its own issue type.** Never against
a union, since a field can be required on Story and absent from Epic:
- A field the screen lacks is **removed, with a warning**, because Jira would
  refuse the whole create over it and the rest is still worth sending.
- A required field with no default that nothing fills is a **blocker**, which
  the push will refuse.
- An issue type the project cannot create is a blocker, and so is one whose
  fields were never loaded. A check that cannot run must not pass by default.
- The issue type is sent **by id**, which survives a rename between setup and
  push.

A child created in the same batch counts `parent` as covered, because the child
is filled in once its parent exists.

**Warnings are grouped.** A batch of forty epics on a project whose Epic has no
labels field would otherwise print forty near-identical lines and bury the one
that matters. The same message is now said once, with the keys listed.

**Without `meta`, nothing changes.** The MCP planner and the CLI get the plan
they always got, now with an empty `blockers` list and account-id assignees.
Only the app, which holds a credential, can fetch the metadata the checks need.

314 tests green (179 core, 91 app, 44 scripts), typecheck clean.
`jira-map.test.ts` covers the template-equals-example check, the example being
valid with no live guessed ids, old maps loading, every comment surviving both a
first write and an in-place edit, refusals leaving the file untouched, and
`token` being refused at the top level and nested. `jira-push-plan.test.ts`
covers each outcome above against a hand-built `ProjectMeta`. **Not verified:**
a real project's metadata has never been fed through the screen checks. The one
hand-run push in the plan is where that happens.

## The app pushes to Jira: the pane, the send, the journal ✅ built (Jira push, slice C1)

Phase 5's remaining line from the top of this file — "`buildPushPlan` output
in a review pane, then the POST as an explicit user action" — now exists. Two
entry points open the pane: **Push to Jira…** on the backlog's bulk bar, for the
checked rows, and on an unpushed item's Jira row in the detail panel. What
reaches Jira is decided in three places, each with one job.

**The core sends; it does not decide.** `sendPushPlan` in `jira-push.ts` takes
a client, a plan and callbacks, and runs the whole send under test against the
fake `fetch`:
- **Sequential, parents first.** Jira's bulk endpoint cannot create a parent and
  its child in one call, and reports partial failure per element.
- **Each success is stamped** with `markPushed` before the next request, so a
  crash halfway leaves every created issue stamped, and the next push skips it.
- **A refused create does not orphan its children.** The children are skipped
  with the reason, and unrelated items carry on.
- **A plan with blockers is refused outright.** The pane never offers the button
  then, and this is the check that does not depend on the pane.

**The journal is for the one ambiguous failure.** When the connection drops
after a request has left, nobody knows whether Jira created the issue.
Retrying risks a duplicate in a tracker a whole team reads, and giving up risks
a lost stamp. So:
- Each attempt is written to a journal before it is sent, and settled once the
  outcome is known.
- A 4xx or 5xx is Jira saying no, so it settles. Only a request with no answer
  stays open, and so does a create whose stamp failed, because that issue does
  exist.
- An open entry holds its item back from later pushes and appears in the pane
  as *Did these reach Jira?*, with a **Check in Jira** search and two answers.
  *It exists* takes a key and stamps it. *It was not created* clears the entry.

The journal lives in `userData`, keyed by vault root. It is about this
machine's requests, and a journal that synced would have another machine asking
about pushes it never made.

**The search is opened, not run.** The person deciding whether a near-match is
the same issue is better served by Jira's own results page than by a count.
The JQL starts from the day *before* the attempt, by date only, because JQL
reads times in the user's Jira timezone, which the app cannot know. A tight UTC
window could begin hours after the attempt and miss the very issue being looked
for. Quotes in the summary are neutralised so they cannot end the phrase early.

**Main holds the credential and rebuilds the plan.** `main/jira-push.ts` is the
only place the stored credential is read for a push, and it goes no further
than the client built there. The renderer sends keys and its choices for `ask`
fields, and gets back a preview, progress events and an outcome. `runPush`
rebuilds the plan from those keys with freshly fetched metadata, rather than
trusting the preview it showed. So a field made required in Jira since the
preview becomes a blocker here instead of a refusal halfway through the batch.
A module-level flag turns a double click into one push.

**The token goes only to the site it was saved for.** This check was proposed
by the slice-B session. `pushTargetProblem` refuses unless the map's `baseUrl`
normalises to exactly the credential's site. The map is a file in a synced,
committed folder that anyone with the vault can edit; if it could point a push
somewhere else, the token would go with it. A scoped token's cloud id comes from
the credential (Settings → Jira caches it there), then from the map, then from
a fresh lookup, so a credential saved before that cache existed still works.

**The preview re-plans as `ask` values change.** It waits a moment after the
last change, so the blockers shown always match what would be sent. Project
metadata is cached in main for ten minutes, keyed by site, token kind, project
and mapped issue types, so each re-plan is not a dozen requests. Each `ask`
control is chosen by `valueKindFor`:
- selects for options, versions, components and priority, built from Jira's own
  `allowedValues` and sent by id
- checkboxes for their multi-value forms
- typed inputs for text, number and dates
- a JSON box for everything whose shape varies by site, labelled as sent exactly
  as written

**The button says what it does:** *Create 3 issues in ENG*. It is the one action
in the app that writes somewhere other than the vault.

**Deliberately left for slice C2:** a push driven end to end against the fake
HTTPS Jira the slice-B session is building (`e2e/fake-jira.mts`). One fake, not
two, because Test connection needs it as well.

322 tests green (187 core, 91 app, 44 scripts), typecheck clean.
`test/jira-push.test.ts` covers:
- order and parent keys, with a stamp before each next request
- the blocker refusal, with nothing sent
- a 400 with its field errors, whose child is skipped rather than sent unparented
- a dropped connection left journalled as uncertain
- a created-but-unstamped issue kept in the journal
- the site-match refusal in all four shapes
- the search URL's day-early window and quote handling

`e2e/jira-push-pane.e2e.mts` opens the pane from both entry points in the built
app and confirms that, with no credential saved, main's refusal is shown and
the create button is disabled. **Not verified:** no issue has been created by
this code in any Jira, fake or real. C2 covers the fake, and the plan's one
hand-run push covers the real one.

## Jira, part B2a: Connect proves the pair, and a fake Jira speaks real HTTPS ✅ built and driven

B1 stored a connection and could say nothing about it. With slice A1's client
on main, B2a makes the credential mean something. **Connect** asks Jira
`GET /rest/api/3/myself` before anything is stored, and **Test connection** asks
again later. The mapping half of Settings → Jira is B2b, built on A2's
`writeJiraMap`.

**Verify, then store, never the other way round.** A pair Jira refuses is
never written, so a stored credential is always one that worked at least once.
Storing first would have left a wrong token sitting there looking configured,
and the first push would have been the moment that showed. The cost is that a
connection cannot be saved while Jira is unreachable. That is also a moment
when nothing could be done with one, so it was accepted. Test connection on a
stored pair works the other way: a failure leaves the credential, and its last
`verifiedAt`, exactly as they were. That way an expired token reads as expired,
with the date it last worked, and does not vanish.

**Everything that talks to Jira is the core's client.** `verifyCredential` in
`jira-credential.ts` decides only what to ask and what to keep. For a scoped
token it calls `resolveCloudId` once, unauthenticated, and keeps the id in the
blob, so later checks and slice C's push go straight to the gateway. It keeps
Jira's `displayName` as `accountName` too, so the panel reads "Dan Okafor ·
me@acme.com on acme.atlassian.net" and not an email alone. An email is what
was typed, and a display name is Jira's own answer about whose token it is.
There was a suggestion to write a minimal fetch in main while the client was
still being built. It was turned down, because a second fetch path is how the
client's rules (https only, `redirect: "error"`, origin pinning, token-free
errors) would start to drift.

**One message is reworded, and only on first Connect.** The client's 401 says
"Jira rejected the *stored* token — it may have expired". That is right for
Test connection and for a push, and wrong on Connect, where nothing is stored
yet and the likelier causes are a token pasted short or an email that does not
own it. `forFirstConnect` rewrites that one case. Every other failure (network,
redirect, forbidden) already reads correctly and passes through unchanged.

**The fake Jira is real HTTPS, because the client allows nothing else.**
`e2e/fake-jira.mts` starts an HTTPS server on 127.0.0.1 with a throwaway
self-signed certificate made by `openssl` at start. The app trusts it through
`NODE_EXTRA_CA_CERTS`, passed with the harness's `env` option. That rests on
one fact, checked with a scratch launch before anything was built on it:
**Electron's main-process `fetch` honours `NODE_EXTRA_CA_CERTS`** the way any
Node process does. Without that, the only way to test against a fake would
have been an `http:` escape hatch in `normaliseBaseUrl`, which is exactly the
hole the rule exists to close, opened for tests. The fake checks Basic auth on
every request and answers a mismatch with Jira's own 401 shape. So a passing
spec is also proof the app sent the right pair. It serves `/myself` out of the
box, and `route()` lets a spec add the rest, which is how slice C's push spec
extends it rather than building a second one. Two limits: the site is
`https://localhost:<port>`, so a scoped token (addressed through
`api.atlassian.com`, a fixed host) cannot be faked and is unit-tested over a
fake `fetch` instead. And a machine without `openssl` on `PATH` skips the spec
with that reason given, rather than passing it silently. Under Git Bash the
certificate subject needs `MSYS_NO_PATHCONV=1`, or `/CN=localhost` is rewritten
into a Windows path.

Verified in `test/jira-credential.test.ts` and `e2e/jira-settings.e2e.mts`. The
unit tests cover: a classic token goes to the site with the right Basic header;
a scoped token resolves the cloud id once, without credentials, keeps it, and
uses the gateway; a 401 carries no token; the blob round-trips the new fields;
and the first-Connect rewording. The e2e spec runs against the fake. An `http:`
site is refused with no request sent at all. A wrong token draws one refused
`/myself`, the first-Connect message, and no file. The right token is verified,
then stored encrypted, and the account is named. Test connection sends one
more authorized `/myself`. Replace keeps the site and email. Remove deletes the
file. Not verified: a real Jira Cloud site, and the scoped-token scope names.
Both stay on the plan's list for the manual check before slice C is done.

## A push lands in a fake Jira, end to end ✅ built and driven (Jira push, slice C2)

C1 left one sentence standing: *no issue has been created by this code in any
Jira*. This removes it for a fake one. `e2e/jira-push.e2e.mts` drives the built
app against the real HTTPS server the slice-B session wrote
(`e2e/fake-jira.mts`), and checks four things in order:
1. **The credential goes in through Settings → Jira**, verified against the fake
   before it is stored. The spec writes the map exactly as the panel will, with
   `writeJiraMap`.
2. **An epic and its story, pushed together, are blocked on Team.** The push
   pane names Team, the button stays disabled, and the fake records no POST.
3. **Adding Team as an `ask` field clears the blocker.** Choosing *Payments* in
   the pane, then pressing *Create 2 issues in ENG*, creates the epic first.
   The story arrives with `parent: { key: <the epic's new key> }`, Team
   `{ id: "t2" }` (the pane's choice, not the map's default) and assignee
   `{ accountId }`. Every request carried the stored pair.
4. **The vault is stamped, and a second push sends nothing.** The vault's files
   read back as `pushed` with a key and an id. The next push shows *0 issues to
   create* and *Already pushed as ENG-1*, and makes no new POST.

**One fake project, shared.** `e2e/fake-jira-project.mts` serves an ENG project
on top of the fake server, so this spec and the mapping panel's spec cannot
drift into two slightly different Jiras. It is built to catch the mistakes that
matter:
- Story requires Team, with no default.
- Epic has no Start date field.
- `POST /issue` validates as Jira does, answering a missing Team, a wrong
  project or a field off the screen with Jira's own `errors` shape.

A payload the planner should have stopped therefore fails loudly here, rather
than passing because the fake accepted anything.

**`fieldsTheMapCanFill`, for the settings panel.** The slice-B session asked for
this. Settings → Jira needs to say *"Story requires Team, which nothing fills
in"* before any item is chosen. That is a question about the map, not about a
draft, and the rule for what a push fills belongs beside `buildPushPlan`, not
copied into the renderer:
- **Generous on item-dependent fields** (due date, assignee, labels, components,
  parent), so a gap it shows is certain. Gaps that depend on an item are still
  caught per draft at push time.
- **Shares `extraFieldAppliesTo`** with the planner, so issue-type matching is
  one rule.
- **Held to the planner by a test.** Every field a fully populated item's draft
  carries must be in the set. Removing `components` from the set makes that
  test fail and name the field, which was tried to prove the test can fail.

The cast `jira-push.ts` used for a cached cloud id became `stored.cloudId` once
the credential type grew the field.

329 tests green (189 core, 96 app, 44 scripts), typecheck clean, and the new
spec's four checks green against the fake. **Not verified:** a real Jira. What
the fake cannot tell us is which list key a live site sends (`issueTypes` or
`values`, both accepted), whether a real Team or Sprint field takes what the
raw-JSON box sends, and the scope names on a real scoped token. That is the
plan's one hand-run push, and it is the next step.

## A move never overwrites a racing create ✅ built

"Two creates never share a key" closed the race for `createItem` and left one
path open. `moveItemsToProject` hands out fresh keys in the target project, and
`rekeyItems` wrote them with the replacing write. So an MCP server creating in
OPS while the app moved an epic into OPS could be handed the same number, and
whichever wrote second silently replaced the other's item. A stray file that
would not parse got the same treatment. The guard is the same as the one on
create: a new key is claimed by creating its file exclusively. What changed is
the order of the work around it.

**Claim first, so a lost claim has nothing to undo.** A re-key touches many
files: the moved items' new homes, their attachment folders, every other item
whose parent or links named them, and the files left behind. The reason this
was deferred was that a race lost part-way through that would leave a
half-moved subtree. So `rekeyItems` now writes every *new* home first, before
it moves an attachment folder, rewrites a reference, or deletes anything. If
one claim finds a file already there, the only changes made so far are the
files this call just created. Those are removed, the index entries go with
them, and it throws `KeyTakenError` naming the key. The vault is exactly as it
was.

**The move comes back round; a rename does not need to.** `moveItemsToProject`
catches `KeyTakenError`, re-allocates the whole subtree from past the lost key,
and tries again, with the same twenty-attempt ceiling as `createItem`.
`renameProject` fixes its numbers (ACME-7 becomes NEW-7), so there is nothing
to retry. There the error reaches the caller as a `VaultError` that says a file
is in the way and nothing changed, instead of the old silent overwrite. A key
that another item in the same mapping is vacating is already this call's own,
and keeps the replacing write. No caller builds such a chain today, but
`rekeyItems` permits one.

**Attachment folders now move after the claims, not before.** They used to go
first, so the paths an item records would point at something real once its file
landed. Now there is a moment where a claimed file names a folder that is still
arriving. The alternative was moving folders first and renaming them back on a
lost claim. That fails in exactly the conditions where it would be needed:
a rename on Windows can fail with `EPERM` while something holds the folder open.
A brief dangling path that fixes itself was judged better than a rollback
that can strand the folder.

**Revised by TV-92: later failures are now undone, folders included.** Claiming
first covers a lost claim and nothing after it. An `EPERM` on a later step, a
folder rename being the likeliest, left every item on disk under both keys,
and the next write committed that. Stranding one folder in the rare case that
its rename back fails too is the smaller harm, so `renameProject` and
`moveItemsToProject` now run in `allOrNothing`, which logs each file change
and takes them back newest first. The argument above still decides the order:
folders move last but for removing the old files, so a lost claim or a failed
reference rewrite never has a folder to rename back. When an undo step fails,
a folder stays with whichever copy of its item is kept. If the old project
file is what cannot be restored, the undoing stops there and the rename
stands, since items without a project are worse than a finished rename that
reported an error. The error names what was left.

**A rename refuses while it cannot see every item (TV-101).** An item file that
will not read or parse is not in the index, so a rename used to pass over it and
leave it under the old key, in a project that was gone. It now refuses before
writing anything and names the files. Going ahead with a warning was the
alternative, but the caller would then have to re-key the stray file and every
reference to it by hand, while fixing the file first costs one edit. The check
lists the folder rather than reusing the load's errors, so a file that failed to
open only for a moment is caught too. It reads each file again and compares it
with the index, because a key in the index does not say which file it came from:
with a readable `Copy of ACME-2.md` beside a broken `ACME-2.md`, the rename wrote
the copy's text and deleted the broken file.

**Revised by TV-119: the read under the lock now notes which file each key came
from, and which files failed.** So the check reads only the failed files again,
where it used to read the whole project a second time with the lock held. It also
catches a readable copy whatever it is called, and names it. A file edited by
hand after that read is caught later and better: `UndoLog.change` reads each file
just before replacing or removing it anyway, so a re-key compares that with what
it started from, and undoes everything if they differ. The old check looked once,
before the first write, and an edit made during the writes was lost. The undo
has the same rule: it leaves a file that no longer holds what the re-key wrote,
and names it, since putting the old bytes back would lose that edit instead.

**A move or a project delete refuses as well (TV-119).** A delete uses the
rename's check. A move asks for less, or one broken file would stop every move
out of its project: a file that fails only the schema still shows its `parent`,
so it counts only if that is an item being moved, and nothing can be under a
subtask. A file whose YAML will not parse, or whose frontmatter is gone, cannot
show its parent, so it stops every other move out of its project. It could be a
child from another project too, since the parent rules allow that. Refusing for
those would let one broken file stop moves everywhere, so they stop a move only
if a `parent:` line in them names an item being moved.

**Trashing an item refuses by the move's rule, though a trashed parent can be
restored (TV-122).** Only reporting the file was the alternative. But the desktop
app and an embedder get a delete's result as a list of trashed items, with no
place for a report, so there it would have stayed silent. The check runs before
the question of `cascade`, or the app would offer a cascade and then drop its
refusal. Hiding a project counts an unreadable item as open unless its
frontmatter still says that it is closed, because a finished project should not
be stuck in the sidebar over a bad `estimate`.

**References in an unreadable file are reported, not fixed.** The file cannot be
rewritten safely, and refusing would hold up a re-key for a file in some other
project. What the re-key passed over is named in its result if it mentions an
old key, or if it cannot show that it does not: a UTF-16, empty or cut-off file
has no complete frontmatter to go by. The one file a re-key does refuse for in
another project is one it would write over: OPS-1.md broken, with OPS-1 loaded
from a readable copy that refers to an item being re-keyed.

**A readable second file that names an old key stops a re-key (TV-125).** Of two
files declaring OPS-1 the index holds the last one, and a re-key updated only
that. The other kept the old key with no message. Naming it in `passedOver` was
the alternative, but then the old key is already gone when the caller hears of
it, and someone has to fix the reference by hand. The vault should not have both
files anyway, and deleting one first takes a moment. A second file that names no key
being replaced stops nothing. The read under the lock keeps what each unused file
says, so the check reads nothing again.

**A removed file that is there again counts as put back only if it is unchanged
(TV-125).** When an editor saved the old file again during a re-key that then
failed, the undo kept the new file and called it "the only copy". Removing the
new file whenever the old one read as the item was tried, but an older version or
a cut-off description reads as the item too, and the rest of the text was then in
no file. So both stay unless the old file holds just its old bytes. The error
calls the new one a second copy to compare if the old one reads as the item, and
the only copy if it does not.

**The advice after an undone re-key goes back to the old file (TV-131).** The other
items name the old key again, so keeping the new copy means correcting each
reference by hand. The error gives the shorter way in order: copy the wanted text
into the old file, move the attachment folder back, delete the new copy. The folder
comes before the delete, since trashing the new copy takes it along. A rename also
leaves the new project, and the error says to delete it, because the same rename is
refused while it exists.

**Each key floors the next.** The subtree used to call `allocateKey(target)`
once per member with no floor. `allocateKey` counts on `.counters.json`
advancing between calls, and since the create fix that write is allowed to fail
quietly. If it did, two members of one subtree could be handed the same number.
Now each allocation passes the previous key as its floor, so distinct keys no
longer depend on the counter.

Verified in `vault.test.ts` by three tests. In the first, a subtree of two lands
on a broken OPS-2: OPS-1 is claimed, then given back, and the move lands as
OPS-3 and OPS-4 with the broken file untouched and no OPS-1 left behind. In
the second, a rename onto a stray NEW-2 refuses and changes nothing. The third
runs two `Vault` instances on one root: four sequential moves into OPS against
eight concurrent creates there, then a cold read that expects all twelve
summaries. With the claim switched back to the replacing write, all three
failed in 5 runs out of 5. With it on, the race test passed 15 out of 15.

## Jira, part B2b-1: the mapping is chosen in the app ✅ built and driven

B2a proved the credential. B2b-1 puts it to work. Settings → Jira gains a
**Mapping** tab that reads one project's issue types and create screens with
the stored credential, offers only what that project has, and saves the choice
into the vault's `jira-map.yaml` through A2's `writeJiraMap`, committed as
"Update Jira mapping". Extra fields and people are B2b-2.

**Tabs, not one long panel.** The first version put the mapping under the
connection in one scrolling modal. That was turned down before it landed, in
favour of Connection and Mapping tabs. The connection is set once, and the
mapping is revisited whenever the project changes, so each gets its own short
view. The modal is one width (640px) for both, so switching never resizes it.
Mapping is disabled until a credential is stored, and again while Replace is
open, because everything it does asks Jira with that pair. It stays mounted
while hidden, so a project loaded on Mapping is still there after a look at
Connection. Remove, Test connection and Replace belong to Connection and show
only there.

**The renderer says what it picked, and main decides what is written.** The
panel sends a `JiraMappingChoice`: a project key, five issue type names and
three field ids. `mappingEdits` in `main/jira-mapping.ts` turns that into map
edits, and it writes `baseUrl`, `auth` and `cloudId` from the verified
credential, never from the choice. So the push's own check, that the map's
site is the token's site, holds by construction for any map saved here, and
nothing the renderer sends can aim the token somewhere else. `cloudId` is
deleted for a classic token rather than left behind by an earlier scoped one.
The key and field ids are checked against Jira's shapes before anything is
written, so a `../` or a stray space is refused in main and not merely
avoided by the dropdowns.

**Edits are paths, never blocks.** `writeJiraMap` keeps the comments on a
block only if the block is edited key by key. Replacing `fields` whole would
have dropped its explanations, and also `epicLink`, which this panel does not
show. So each Save touches `issueTypes.<type>` and `fields.<name>` one at a
time, and leaves `priorities`, `statusTransitions`, `extraFields` and `people`
alone. A first Save writes from the commented example, so the file a person
opens later still explains itself.

**Gaps are computed in main, from metadata already fetched.** A gap is a
required field, with no default, on a mapped issue type that no item could
ever fill under this map. `mappingGaps` holds `requiredGaps` against #67's
`fieldsTheMapCanFill` for each distinct mapped type, so bug and task both on
Task is one set of gaps and not two. Main caches the last project metadata
the panel loaded, tagged with the credential's site. A load or save of the
map returns gaps whenever that cache matches, and after Replace moves to
another site the cache answers nothing rather than something wrong. The panel
re-reads the map after loading a project, so the saved mapping's gaps appear
before anything is changed. It says "Story requires Team, which nothing fills
in", which is the same blocker the push would raise, but shown at setup rather
than at send. Gaps are for the *saved* map on purpose: they answer what a
push would do now, not what unsaved picks might do.

**The panel only offers what could work.** Each vault type's dropdown lists
the project's own issue types, and subtask types appear only for the vault's
subtask. That's because Jira refuses a parentless subtask and a parented story
alike. Field dropdowns list only fields of the right kind that are on at least
one chosen type, labelled with the types they are on. A saved choice the
project no longer offers stays visible and marked, rather than silently
blanked. Loading guesses the usual names (Epic, Story, Task, Bug,
Subtask/Sub-task). A type with no match, such as Bug in a team-managed project
without one, is left blank, and Save waits until someone chooses.

Verified in `test/jira-mapping.test.ts` and `e2e/jira-mapping.e2e.mts`. The
unit tests cover:
- edits are paths, and none replaces a whole block
- the site and auth come from the credential, even when the choice tries to carry them
- `cloudId` is written for a scoped token and removed for a classic one
- a bad key, field id or category, or a missing type, is refused
- a real `writeJiraMap` round trip keeps a comment inside `fields` and leaves `epicLink` and `extraFields` alone
- gaps: named once per type, never for defaulted, always-sent or parent fields, closed by an extra field only on its own types, and undefined for another project's metadata

The e2e runs against the fake ENG from `fake-jira-project.mts`. Mapping stays
disabled until Connect succeeds. ENG loads from a typed "eng". Bug is left
blank and Save is disabled until it is chosen. The subtask dropdown offers
only Subtask. A loaded project survives a trip to Connection. The saved file
starts from the commented example, has `baseUrl` equal to the fake's site, and
does not contain the token. The last commit is "Update Jira mapping" with
nothing left uncommitted. Story's Team gap is the only one shown. Replace
disables Mapping. Reopened, the panel reads the saved map back, keeps Bug on
Task, and shows the gap again. Not verified: a real Jira Cloud site, which
stays on the list for the manual check after slice B.

**One trap for the next spec.** A `<select>` inside its `<label>` takes the
selected option into its accessible name, so the Epic select is named "Epic
Epic". An exact `getByLabel` then never matches, and the spec finds selects by
their caption instead.

## Jira, part B2b-2: extra fields and people are set in the app ✅ built and driven

B2b-1 let the app choose the project, the issue types and the vault's own
fields. It could also name a gap, "Story requires Team, which nothing fills
in", and give no way to close it short of editing `jira-map.yaml` by hand.
B2b-2 adds the two sections that close such gaps. **Extra fields** are the
Jira fields the vault has no equivalent for. **People** are the Jira accounts
behind the vault's assignees. Both sit in the Mapping tab and are saved by the
same Save, which finishes slice B.

**One value editor, drawn in two places.** The push pane already had an editor
for an `ask` field's value, chosen by `valueKindFor`: a select over Jira's own
options, checkboxes for multi-selects, a date or number input, and raw JSON
for sprint, Team and app fields. It moved out of `JiraPush.tsx` into
`JiraValueField.tsx`, and `choicesFor` moved from main to
`shared/jira-choices.ts`, so an extra field's stored value and a push's
one-off value are drawn and shaped the same way. A value chosen in Settings
is then recognised as selected in the pane, rather than being an equal-looking
object that fails a `JSON.stringify` comparison. The push e2e runs unchanged
through the moved editor.

**A new extra field is limited to the types that have it.** Adding Team in ENG
writes `issueTypes: [Epic, Story, Task]`, because ENG's Subtask screen has no
Team field. Jira answers a field sent off-screen with a 400, so an unlimited
field would be a push failure waiting for the first subtask. The limit is left
off only when every chosen type has the field. A gap line gets a **Fill it
in** button that adds the field this way, or extends an existing entry's
types to the one the gap is on. Once filled, the line says "Added above; save
to check it", because gaps are still the saved map's.

**Only fields nothing else fills are offered.** The add list skips fields the
push fills from each item: summary, description, labels, components,
assignee, due date, parent and priority. It also skips `reporter`, which the
push never sends because it is the field most likely to name someone with no
account, and the fields already chosen for the vault's own. Required fields
come first. The skip list mirrors the item-dependent half of the core's
`fieldsTheMapCanFill`. The renderer cannot import that from `todo-vault`,
which loads `fs`, so the list is written out in `JiraMappingExtras.tsx` with
a comment naming its source.

**People are linked on one match and no fewer.** Each assignee in the vault,
one spelling each through `knownPeople`, is searched with the assignable
search for the project (`jira:search-people`, via the core's
`searchAssignable`). The general user search was not used: an account Jira
would refuse as an assignee in this project is not worth mapping. A search
that returns exactly one person links it. More than one offers a choice, and
none says so. That is the same evidence floor `vault-capture` keeps. "Find
everyone" runs the searches one after another, and each link is merged
through React's functional setter, so a later answer never drops an earlier
one. Two spellings of one person are refused at Save, because the push folds
case and would otherwise have to pick between them.

**When the panel sends a set, it owns the set.** A choice carrying
`extraFields` or `people` replaces the map's, and an entry it no longer names
is removed. A choice without them, such as a B2b-1-shaped save, leaves them
alone. The panel sends them only once it has read the saved map, because
before that they are empty for want of reading, not because someone removed
everything. A removal is an edit to a key the choice no longer names, so main
needs the file as it is. `VaultService.saveJiraMap` now takes a function of
the current map and reads the file *inside* the queued write. Read outside the
queue, a removal could be worked out against a file another write was about
to change.

**Entry by entry, except into an empty block.** Existing entries are edited
one at a time, so comments between them survive, as in B2b-1. An empty block
is the one exception. The example file writes `extraFields: {}` and
`people: {}`, and entries added into a flow map stay flow, which would put a
whole Team entry on one line. So a block with no entries is set whole, which
`yaml` writes in block style. The example's commented-out sample entry,
written just below it, survives either way. The unit test checks exactly that
text.

Not done, each deliberately:
- **`defaults` is not converted to `extraFields`.** The plan had the panel
  offer this. `defaults` still loads and still counts as filled for the gaps,
  so nothing is broken by leaving it, and a conversion is its own reviewable
  change.
- **A user-typed extra field is raw JSON, not a people search.** The
  assignable search answers "who can be assigned here", which is the wrong
  question for, say, a reviewer field.
- **Linked accounts are not re-checked.** A deactivated account shows as
  linked until Jira refuses it at push time.

Verified in `test/jira-mapping.test.ts`, 19 tests with 6 new. They cover:
- a choice without the sets leaves them alone
- the sets replace entry by entry, with removals
- nothing empty is written (null value, blank name, empty type list)
- a bad field id, a mode that is neither `always` nor `ask`, two spellings of
  one person, or a person with no account is refused
- a first Save into the example file writes both blocks in block style and
  keeps the commented sample
- `mapState` hands both back

`e2e/jira-mapping.e2e.mts` grew to 11 steps against the fake ENG:
- **Fill it in** adds Team on Epic, Story and Task, and Payments is chosen from
  Jira's options.
- Dan is linked from his only match, through an authorized assignable search.
- Save writes both exactly, the gap disappears, and the commit is made.
- Removing Team and saving again removes it from the file, brings the gap
  back, and leaves Dan linked.

`jira-push`, `jira-push-pane` and `jira-settings` still pass. Not verified: a
real Jira Cloud site, where the assignable search's results and Team's schema
may differ from the fake's. That check is next, now that slice B is done.

## A click beside the open item closes it, unless something would be lost ✅ built and driven

The detail panel is fixed to the right with no backdrop, and the only ways out
were its ✕ and Escape. Someone reading a card and wanting the board back had to
travel to the ✕, or know about Escape. Every side panel people already use
closes on a click in the empty space beside it, and now this one does too. The
ask came with a condition, and it was the important half: only when nothing on
the item is still outstanding.

**Almost nothing in the panel is outstanding, so the rule is short.** Every
field commits on blur, by design, so a click that blurs a field saves it rather
than losing it. That leaves three cases. A field with focus: the first click
leaves it, which commits, and the panel stays long enough to show that it did.
The second click closes. That is the same rung Escape already climbs. An unsent
comment: the click is refused, and a notice by the comment box says *post it or
clear it, or close with ✕*. The ✕ stays the deliberate way out. A write in
flight: the click does nothing, so an error from that write still has a panel
to show in.

**Only empty space closes. Everything else keeps its meaning.** A toolbar
filter, the sidebar or the bulk bar does what it does, and the panel stays open.
Someone narrowing the board while reading a card should not lose the card.
Another item's card or row switches the panel, as it always has. The one change
is that with a comment unsent it does not switch either, because switching
loses the text as surely as closing. `ItemDetail` is mounted without a `key`,
so the text would in fact have followed the person onto the next item, where
posting it would comment on the wrong one. (Since TV-129 the text stays with its
own item, by whatever route the panel moves on.)

**The rules are one pure function, and App only wires it.**
`outside-click.ts` decides `close`, `leave-field`, `stay` or `ignore` from
plain facts: where the press and release landed, what was under them, whether
a panel field had focus, whether a comment is unsent, and whether a write is
busy. That is the part with tests (`test/outside-click.test.ts`). App holds three
listeners on `document`, in the capture phase:

- **Capture, because the card has to lose.** React's handlers sit on the root,
  below `document`, so a capture listener runs first. That is the only way
  "stay" can stop a card's `onClick` before it switches the panel. The e2e
  shows it: with `stopPropagation` taken out, the unsent-comment check fails
  because the panel moves to OPS-1.
- **Focus is read at the press, not the click.** Pressing on empty space moves
  focus off the field as its default action. By the time `click` fires, the
  field has already let go, and "leave the field first" would never trigger.
- **Both ends are classified, and the busier one wins.** A press in the panel
  that ends on the board is a text selection, not a click. A card dragged to
  another column fires `click` on the board, the nearest ancestor of both ends,
  and would otherwise look like empty space.
- **What changes mid-click is read through refs.** A blur that commits a field
  flips `busy` between the press and the click. Re-registering the listeners
  then would forget where the press landed.

**Where the build moved off the plan.**

- **Items are marked, not recognised by class.** The plan listed `.card, tr,
  .cal-chip` among the controls. Each view's clickable item now carries
  `data-item-key` instead: the board card, the backlog row, the agenda row, the
  calendar chip and the history row. Matching one attribute means a restyled
  view cannot quietly drop out, and it separates "another item" from "a
  control". The rules need that distinction, because the calendar chip and the
  agenda row are buttons too.
- **Overlays are recognised by their backdrop too, not only by `overlaid`.**
  The Jira push pane is a modal that App's `overlaid` flag does not include. A
  click on `.modal-backdrop` or `.palette-backdrop` counts as the overlay's
  whatever the flag says.
- **No portals.** The plan asked to check whether the panel's menus render
  outside `aside.detail`. None do, since nothing in the renderer uses
  `createPortal`, so containment in the panel is the whole check.

The plan's three questions went to the user, and each got the recommended
answer. With a comment unsent, clicking another card stays rather than
switches. The rule applies in all five views, not the board alone. A warning
on ✕ for an unsent comment is a separate follow-up, now in IDEAS.md.

**A finding the e2e forced.** At the harness's default window size, the panel
covers the right-hand board columns and the right of the toolbar, including
Hide closed. A card or a filter under it cannot be clicked by anyone. The spec
widens the window to 1600×1000 and finds a card and a filter the panel leaves
uncovered, rather than naming ones that may be hidden. That is how the panel
has always behaved, and it is worth knowing when people ask why a filter will
not respond.

Verified: 12 unit tests; `e2e/detail-outside-click.e2e.mts` 7/7 on the board,
and the full e2e suite 62/62. **Not verified:** the other four views were not
driven. They share the listener, and all that differs between them is the
`data-item-key` markup. Nobody has yet spent the plan's ten minutes of real use
deciding whether "empty space" feels right on a busy board.

## Jira values are typed as a person means them, and shaped by the core ✅ built (core half)

The first real use of the push, against a production Jira, showed what the
design got wrong. Every extra field without a control of its own fell to a
JSON box labelled *sent exactly as written*. On a real project that was most of
them. The ones that hit were paragraph fields (*Project objective / goal*,
*Proposed solution at onset*), people fields other than the assignee,
cascading selects, and custom text and multi-select fields. A person was
expected to write ADF by hand to say one sentence. The ask that came back was
plain: accept a valid value and build the JSON.

**Shaping moved from the editor to the planner.** `plans/PLAN-jira-push.md` had
every value stored *already in Jira's shape*, so the push never translates. The
consequence was that the editor had to emit Jira's JSON, so any field without a
bespoke editor dumped that JSON on the person. Now `shapeFieldValue` in
`jira-meta.ts` takes what was typed and the field's create-screen metadata, and
returns Jira's shape:
- an option's name becomes `{ id }`, matched against Jira's own list
- a paragraph becomes ADF
- a person's name becomes `{ accountId }`, through the map's `people`
- `Parent / Child` becomes a cascading value
- `a, b` becomes a list
- a browser's `2026-10-01T09:30` becomes Jira's full datetime with the local zone

It runs in `buildPushPlan`, inside the screen check, so each value is shaped
against the field on that draft's own issue type. That's where the metadata
already was, and where a field's options can differ between types.

**Idempotent, so nothing already written breaks.** A value that is already
Jira-shaped (`{ id }`, an ADF document, `{ accountId }`) comes back unchanged.
Every map written before this, by hand or by Settings → Jira, pushes exactly as
it did. `defaults`, the older hand-written form, is not shaped at all.

**A value that cannot be shaped is a blocker, with Jira's options named.**
"Valid" means valid against this project's screen: *Team has no option
"Paymnts". Jira offers: Payments, Platform.* That is the same line Jira's own
400 would have drawn, but drawn before anything is sent, with the fix in the
message. A stored `{ id }` whose option has since been deleted is refused the
same way, which the plan wanted from sending ids rather than names. Where a
field lists no values, an option goes as `{ value }` and a version as
`{ name }`. Jira accepts both and checks them itself.

**New kinds, each with a reason.**
- `managed` covers Rank, which Jira keeps for the board's order. It was offered
  as an extra field and showed a JSON box. It is now never sent, with a
  grouped warning.
- `sprint` takes the sprint's number.
- `team` takes the team's id as a string. Whether every site takes the bare id
  or `{ id }` is still unverified, so an object is left as written.
- `strings` covers array-of-string custom fields. They used to be `raw`, and
  are now a comma list. A custom *labels* field is `labels`, with spaces
  hyphenated as Jira requires.
- `group`, `groups` and `project` are small, but no longer JSON.
- `raw` remains for app fields whose schema says nothing. If Jira lists values
  for one, it is treated as a select over them. Otherwise text goes as text, and
  JSON still parses for the rare app field that wants an object.

**The ADF converter got its own module, and an inverse.** `markdownToAdf` lived
in `jira.ts`, which imports `fs`, so `jira-meta.ts` (imported by the renderer)
could not use it. It is now `jira-adf.ts`, beside `adfToMarkdown`, which
the settings panel needs to show a stored paragraph as editable text.
`adfToMarkdown` builds the description grammar's blocks and hands them to
`serializeDescription`, so the grammar still has one home. Whatever
`markdownToAdf` writes reads back byte for byte, which a test holds. ADF
written in Jira with more than the grammar knows (mentions, panels) arrives as
its words rather than vanishing.

**The category's custom field is shaped too.** Category could only be mapped to
a text field, and still can. Shaping it means the panel could later offer a
select there and the push would send `{ id }`, not a bare string Jira refuses.

**Drifted items are held back from the app's push.** Reviewing the build
against the plan found that an item edited after its push was drafted as a
*new* issue, with a warning. The plan said it should be listed as *update not
supported yet* and never re-created. A duplicate in a tracker a whole team
reads is the expensive mistake, so `buildPushPlan` takes `holdDrifted`. The
app's push sets it, and such an item is listed as not sent, naming the Jira key
to update by hand. The CSV export and the MCP planner keep the warning, because
a person reads their output before anything reaches Jira.

**Blank is blank.** An extra field holding `""` or `[]` used to be sent as
that, and counted as filling a required field. Now it sends nothing and fills
nothing, so a required field left blank in Settings is still a gap.

Also added: `searchUsers`, the general user search, for people fields that are
not the assignee. The assignable search answers "who may be assigned here",
which is the wrong question for a reviewer.

**Split between the two sessions.** This is the core half. The editors are the
Project Lead session's half: a paragraph box, two selects for cascading, a
people picker, comma lists, and *Edit as JSON* only as an explicit toggle on
`raw`. That half also covers no Rank in the add list, `holdDrifted` wired in
main, and three gaps the review found: the 429 wait shown in the pane, Jira's
field errors named rather than given as ids, and *Push to Jira…* in the command
palette.

18 new tests (14 in `jira-shape.test.ts`, 4 in `jira-push-plan.test.ts`), and
the kind table updated: Team and Sprint are no longer `raw`. Two mutations were tried to prove the planner tests
can fail: skipping the shaped assignment, and ignoring `holdDrifted`. Each
failed its test. 381 unit tests green, root typecheck clean, and the
`jira-push`, `jira-mapping` and `jira-push-pane` e2e specs pass unchanged
against the fake Jira. **Not verified:** the shapes for Team and Sprint on a
real site, and whether `user/search` answers for a scoped token's scopes.

## Jira values are typed as a person means them: the editors ✅ built and driven (app half)

The app half of the section above. With `shapeFieldValue` doing the shaping at
push time, the editor no longer has to produce Jira's JSON. So it stops asking
for it.

**Every kind has a control, and none of them is a JSON box.** `JiraValueField`
is still the one editor for both an extra field in Settings → Jira → Mapping
and an `ask` field in the push pane. Each control stores what a person means:
- options, priorities, versions and components are the selects and checkboxes
  they were, storing `{ id }`
- a paragraph (`richText`) is a textarea of markdown, noted *Formatted like a
  description*. A paragraph value already stored as ADF opens as its markdown
  through `adfToMarkdown`, so editing it round-trips
- a cascading select is two selects, the second listing the children Jira
  gives under the chosen parent, storing `{ id, child: { id } }`. A hand-typed
  `Parent / Child` in the map still shows as selected
- a user or users field is a picker. The map's linked people come first, and
  anyone else is found through a new `jira:search-users` IPC over the core's
  `searchUsers`, the site-wide search. It stores `{ accountId }`
  - A name written by hand in the map is resolved through People the way
    `shapeUser` resolves it. One that names nobody linked stays text, shown
    as a dashed chip, and is never wrapped as `{ accountId: "Renee" }`,
    which Jira would refuse. That keeps the push's lookup and its blocker in
    play. A comma string reads as several people. OverSeer's review found
    this.
- labels, string lists and groups are a comma input
- sprint is a number input explaining where the id is found, and team is a
  text input for the team's id
- a datetime opens an older full-ISO value as the local time it stands for,
  since a `datetime-local` input shows nothing else
- `raw` is a plain text input. *Edit as JSON* is the only JSON path in the app,
  and only that box keeps the *sent exactly as written* note. An object already
  stored opens in it

**Mistakes show under the field in Settings.** The Mapping tab passes the
field's create-screen metadata and the map's people, and the editor runs
`shapeFieldValue` on each change. *Team has no option "Paymnts". Jira offers:
Payments, Platform.* appears before Save, not only as a push blocker. The push
pane doesn't repeat it, because its blockers list is already the same check.

**Rank is never offered.** The add list skips `managed` fields. One already in
a map, written by hand or before this, shows *Jira sets this itself; it is not
sent* with Remove and no send-mode select.

**The review gaps, closed.**
- `planFor` passes `holdDrifted: true`, so the app's push lists a drifted item
  as not sent and never creates it a second time.
- A 429 is shown. `loadContext` hands the client an `onRateLimit` that becomes
  a `slowedDown` progress event with no item key. The pane counts it down:
  *Jira asked us to slow down — resuming in 12s*.
- Field errors come back named. `namedFieldErrors` (`main/jira-names.ts`, apart
  from `jira-push.ts` so a test can import it without Electron) rekeys the
  outcome's `fieldErrors` from ids to the names on that draft's issue type, and
  renames the same `id: error` lines in the message.
- *Push to Jira…* is in the command palette, the third entry point the plan
  named. The palette grew an *Actions* group above its results, matched by the
  same words. An action acts on what the window already holds: the checked
  rows, else the open item. With neither, the action isn't offered, so the
  palette never asks which items.

`main/jira-push.ts`'s private `adfText` is gone in favour of the core's
`adfToMarkdown`.

**Tests.** 8 unit tests in `test/jira-choices.test.ts` cover the choice
helpers (cascading lookup by id and by label, people choices, comma lists, the
datetime reading, hand-written names in a people field) and the error naming. The fake ENG now has, on Story, a
textarea *Proposed Solution at Onset*, a cascading *Region*, a *Reviewer*
user field, and *Rank*. It serves the site-wide `user/search`, with an app
account mixed in that must not be offered. Its `POST /issue` refuses non-ADF
in the paragraph, unknown ids in the cascade, and any Rank, as Jira does. New
e2e:
- Mapping never offers Rank, and stores a typed paragraph as markdown and two
  selects as `{ id, child }`
- the Reviewer picker offers Dan, who is linked, then finds Priya through the
  site search, leaves the app account out, and stores her `{ accountId }`
- a Rank already in the map shows as not sent, and the paragraph reads back as
  typed
- a push of a hand-written map arrives in Jira's shape: `payments` as
  `{ id: "t2" }`, markdown as ADF with its bold, `Europe / Berlin` as ids, and
  no Rank
- the palette opens the pane for the checked rows

A screenshot of the Mapping tab found every note under a value editor
uppercased like a caption. `.modal-field > span` styled every span in the
field, which is how the old JSON box's note looked too. It is now
`:first-child`, the caption only.

The `jira-mapping`, `jira-push` and `jira-push-pane` specs pass. **Not
verified:** the countdown, which no e2e drives because the fake Jira never
answers 429.

## Older `defaults` convert to extra fields in the app ✅ built and driven

`defaults` is the map's older form of extra fields. It is always sent, holds
no names, and has no per-type limit, so a field there goes to issue types whose
screen lacks it. The panel never showed it, so a map started by hand kept it
forever. The Mapping tab now offers to move it.

**Offered, and written only on Save.** When the loaded map's `defaults` isn't
empty, Extra fields shows *N fields use the older `defaults` form.* with
Convert. Convert adds each entry to the draft's extra fields, the way a newly
added field is added:
- `always`
- named from the project
- limited to the chosen types whose screen has it, with no limit when all do
- its value unchanged. It was written in Jira's shape, which `shapeFieldValue`
  passes through.

The file isn't touched until Save, like every other edit on the tab. The Save
then carries `convertDefaults`, the ids to remove from `defaults`.

**A value is never just deleted.** `mappingEdits` refuses a converted id that
isn't among the extra fields on the same Save. The renderer sends only the ids
still in its draft. So a converted row removed again before Save stays in
`defaults`, and the notice offers it again.

**Edge cases.**
- An id already among the extra fields keeps that entry and drops the
  default. The extra field was already the one being sent over it.
- A default whose field is on none of the chosen types converts without a
  limit, as it was sent before, and its row says *on none of the chosen
  types*. The push's screen check then drops it per type.
  `newExtraField` gained the same rule: it used to write `issueTypes: []`,
  which the map can't hold and which saved as unlimited without saying so.

**Comments survive.** The removals are path edits, so the block's comments
stay. When every entry goes, the block is set to `{}` rather than deleted,
which is how the example file writes an empty block.

**Tests.** Two unit tests in `jira-mapping.test.ts`, against a real file:
- a partial conversion keeps the other entry and the comment, and a full one
  leaves `defaults: {}`
- a conversion without the matching extra field is refused

One e2e case: a hand-written `defaults.customfield_10001: { id: t1 }` shows the
notice. Convert gives a Team row on Epic, Story and Task with Platform
selected, and the file is unchanged until Save. After Save, the file has the
extra field, `defaults: {}`, and a clean commit. **Not driven:** the *on none of
the chosen types* note.
## An issue changed since its push is updated, field by field ✅ built (core half; Jira push, slice D1)

Slice D's first item, re-planned after the push had been used against a real
project, as `plans/PLAN-jira-push.md` asked. Until now an item edited after its
push was either created a second time (the old behaviour) or held back with
*update it in Jira by hand* (`holdDrifted`, earlier today). The issue in Jira
went stale, and the item read as `drifted` forever.

**Read Jira first, because the vault does not know what it sent.** The push
stamps a content hash, not the values, so the vault can say *something
changed* but not *what Jira holds*. Jira may also have been edited since,
by anyone. So an update reads the issue
(`GET /issue/{key}?fields=…`), sets it beside what the vault would send, and
offers only the fields that differ. Nothing is sent that was not shown. Storing
a snapshot of every pushed payload in the item would have avoided the read, but
it would still be wrong the moment someone edited the issue in Jira, and that
is exactly the case worth seeing.

**Four pieces, so the pane can stand between them.**
- `buildUpdatePlan` (in `jira.ts`, beside `buildPushPlan`): pure. It builds the
  vault's side for each item changed since its push. `itemFields` was pulled out
  of `buildPushPlan` for this, so a create and an update cannot disagree about
  what an item sends. `changedSincePush` is likewise the one test both paths
  use.
- `readIssueState`: the issue's current values, and its **edit** screen
  (`/editmeta`), which is its own list. A field can be settable at create and
  locked afterwards.
- `diffIssue`: pure. One `JiraFieldChange` per differing field, with Jira's
  value and the vault's as a person reads them, whether Jira will take the
  change, and why not when it will not.
- `sendUpdates`: one `PUT` per issue with only the chosen fields, then a
  restamp.

**What counts as the same.** Jira hands values back fuller than it takes them,
so the comparison is driven by the vault's side:
- `{ name: "High" }` matches `{ id: "2", name: "high", iconUrl: … }`
- labels match in any order
- rich text is compared as the markdown it reads as (`adfToMarkdown`), because
  Jira adds ids and attributes to stored ADF

A test feeds Jira's fuller shapes for every vault field and expects no changes.
Making the comparison a plain `===` fails three tests.

**What the item no longer has is cleared, with two exceptions.** A due date
removed in the vault is sent as `null`, so it is removed in Jira, and a list
emptied is sent as `[]`. The exceptions:
- Priority, which Jira never leaves empty.
- An assignee whose name has no account in `people`. That is left as Jira has
  it, because "the map does not know this person" is not an instruction to
  unassign.

Removing a parent is shown but cannot be chosen. That is done in Jira. A
changed issue type is a warning, since an update cannot move an issue.

**Extra fields are not updated.** They are the map's, set once at create, and
an update is about what changed in the item. Updating them would also re-send a
Team or a Sprint someone deliberately changed in Jira.

**The restamp follows the person's choice, not the field count.** After an
update lands, the item is stamped as pushed, even if some differing fields were
left unticked. Keeping Jira's value for a field is a decision. Without the
stamp the item would read as changed forever, and the same field would be
offered at every push. An item whose diff is empty, because someone already
made the change in Jira, is restamped with no request at all. That is how a
`drifted` label finally heals.

**Except a difference nobody decided about.** Reviewing the pane's PR found
the gap in that rule. The push re-reads Jira, so its diff can hold a field that
changed after the person looked, or a ticked field that Jira has since stopped
accepting. Stamping then would bury that field until the next edit. So
`UpdateChoice` takes `restamp: false`. The chosen fields are still sent, the
item keeps reading as changed, and the rest is offered at the next push.

**No journal.** The create journals each attempt because a dropped connection
leaves a duplicate possible. A `PUT` repeated leaves the issue as one would, so
a dropped update says sending it again is safe, and nothing is held back.

**The other half is the pane's.** The Project Lead session will add a *Changed
since pushed* section to the push pane, with a row per field reading *Jira now
→ vault*, a checkbox each, and *Create N and update M*.

11 tests in `jira-update.test.ts`:
- planning: only changed items, carrying `jiraId`, no extra fields, and the
  clearing rules
- the diff: Jira's fuller shapes, readable rows, non-editable reasons, a typed
  category shaped against the edit screen, a type change
- the read, against the fake `fetch`
- the send: only chosen fields, empty means restamp only, a refused update is
  not stamped, a dropped one says a retry is safe
- a round trip through a real `Vault`, after which nothing is offered

400 unit tests green (221 core), root typecheck clean. The `jira-push`, `jira-push-pane`
and `jira-mapping` e2e specs pass. **Not verified:** a real site's `editmeta`
and the shapes it hands back, notably whether `parent` appears on a
team-managed project's edit screen.

## The push pane updates changed issues ✅ built and driven (app half; Jira push, slice D1)

The app half of the section above. An item changed since its push no longer
sits in *not sent* with "update not supported yet". The pane shows it beside
its Jira issue, field by field, and the same button sends what was ticked.

**The pane.** *Changed since pushed* sits above the creates. Each item has its
key, summary, and a link to the issue, then one row per differing field:
- name, Jira's value now, →, the vault's value, with "empty" for nothing
- a tick, on by default
- a field the edit screen won't take is shown, unticked and disabled, with
  Jira's reason, so no difference is hidden

An item Jira already matches says so and offers *Mark as in sync*. The button
counts both halves and leaves out an empty one:
- *Create 2 issues in ENG*
- *Update 1 issue in ENG*
- *Create 2 and update 1 in ENG*

*0 issues to create* is left out when the push only updates. The outcome gains
an *Updated* list naming the fields sent. Progress shows *updating…* and the key.

**What crosses IPC.** The preview sends only texts and tick state, never values.
The push sends `updateFields`, the ticked field ids per item. Main then:
- runs the creates first, so a parent made a moment ago is in Jira before its
  child's parent field is compared
- rebuilds the update plan and reads each issue again
- takes every value from that fresh diff
- drops a ticked field that no longer differs without a word
- skips, with its reason, a ticked field that has become uneditable

**Stamped only for what was seen.** OverSeer's review found this. The fresh
diff at push time can hold a difference nobody saw: someone edits the issue in
Jira while the pane is open, or a ticked field stops being editable. The pane
therefore sends, per item, the ids it showed (`seen`) beside those ticked. When
the fresh diff has a change outside `seen`, or a ticked field Jira will no
longer take, main sets `restamp: false` (#78). The ticked fields still go, but
the item keeps reading as changed. The outcome says which, for example *ENG-7:
Due date changed in Jira since you looked, so ACME-3 still reads as changed*,
and the next look offers that row.

**Nothing ticked means "not now".** Unticking every field is the only way to
hold one item back from a push. Such an item is left out of the push: not sent,
not stamped, and not counted in the button. Its block says *Nothing ticked:
left for a later push*. With some fields ticked, the unticked ones keep Jira's
values and the item is restamped, since that is a decision per field. Every
changed item the push doesn't update is listed once as *not updated this time*.
`updateFieldChoices` (`shared/jira-push-label.ts`) builds the `{ ticked, seen }`
per item.

**Mark as in sync** is its own IPC, `jira:mark-in-sync`. It reads Jira again,
restamps only if the diff is still empty, and sends nothing to Jira. If the
issue has changed meanwhile, it refuses and names the fields that now differ.

**An unreadable issue is that item's problem only.** A 404 reads *ENG-7 no
longer exists in Jira, so ACME-3 is not updated*, and that item is left out.
Any other read failure says the same with Jira's message. The preview drops
items listed as updates or problems from *not sent*, so none appears twice.

**Field errors from a refused update** are named from the issue's edit screen,
not the create screen. To allow that, `namedFieldErrors` now takes a name
lookup instead of a project and issue type.

**Fake Jira.** Each created issue gets three routes:
- `GET /issue/{key}`, with its type named
- `/editmeta`: the create screen less project, issue type and reporter
- `PUT`, which is checked like the create (no field off the edit screen, no
  non-ADF rich text, no Rank) and applies `null` as a clear

`updated` records exactly what each PUT carried.

**Tests.** 3 unit tests, in `jira-push-label.test.ts` and the updated naming
test. Three e2e cases:
- **Update:** push a story, then change its summary and clear its due date in
  the vault. The pane shows exactly those two rows, ticked; the item isn't
  under *not sent*. Unticking the due date and pressing *Update 1 issue in ENG*
  sends one PUT carrying only `summary`. Jira keeps its due date, the item
  reads pushed, and a third look offers nothing.
- **A change in Jira after the pane was read:** the pane shows only the
  summary. The fake then moves the due date before *Update* is pressed. The
  PUT carries only `summary`, the outcome names the due date, and the item
  isn't stamped. The next look offers *Due date* (Jira's new date → the
  vault's), and unticking it leaves the item for a later push, with no button
  to press.
- **Mark as in sync, and a deleted issue:** one issue edited the same way on
  both sides, and another deleted in Jira (its GET answers 404). The pane
  offers *Mark as in sync* for the first, which stamps it with no PUT, and
  names the second as no longer in Jira.

A screenshot of the pane was checked by eye. **Not verified:** a refused PUT's
named field errors through the app, and the "became uneditable between preview
and push" path. The unseen-change path is driven, but the fake's edit screen
never changes.

## The scratch pad: dump first, decide later ✅ built and driven (#85–#96)

Ideas, pasted snippets and half-formed to-dos had nowhere to land short of a
real item, which demands a project, a type and a summary the person does not
have yet. The scratch pad is a staging area for them: notes go in with nothing
decided, the keepers are promoted into items one motion at a time, and the rest
are removed. It was built in nine slices over one day by two sessions,
OverSeer on the core and the Project Lead on the app, against a plan reviewed
twice before any code was written. Most of what follows is what those reviews
changed.

**One file per note, not one list.** The first draft kept the pad in a single
`scratch.json`. The app and the MCP server are separate processes writing the
same vault, and a shared list is read-modify-write: Claude adding a note while
the app removes one would lose one of the two writes. A note is therefore
`scratch/<id>.md`, with `id` and `created` as frontmatter and the text as the
body, the answer the vault already gives for items. Every add, remove and
restore touches exactly one file. A test drives two `Vault` instances over one
folder with interleaved adds and removes and checks that nothing is lost. JSON
would also have escaped newlines, turning a pasted SQL query into an unreadable
one-line diff in history.

**Nothing is cached, and `load()` does not read the folder.** Every MCP tool
call reloads the vault anyway, and the desktop re-reads on a watcher event, so
an index would only be one more thing to go stale. `listScratch()` reads the
folder on each call, newest first, and returns a note that will not parse in
`errors` rather than throwing, so one hand-edited file cannot hide the rest. A
file whose `id` disagrees with its filename counts as broken, because removing
it by the listed id would name a file that does not exist. The schema is
passthrough rather than strict, unlike items: an MCP server a version behind
the app is a normal state, and strict would make it drop every note carrying a
field it has not heard of.

**The text is kept as written.** `serializeFrontmatter` trims the body, which
would strip the indentation from a pasted YAML or Python snippet's first line,
so notes are written after the frontmatter rather than through it. Only leading
blank lines and trailing whitespace go.

**Removing trashes.** Notes go to `.trash/scratch/`, like items, so the Undo
toast and Claude's remove are both recoverable, the Trash panel lists them, and
its count includes them. History covers `scratch/` and `.trash/scratch`, with a
`scratch` subject titled by the note's first line.

**Promote is one commit, and the order is the guarantee.** Building promote on
`createItem` as it stood would have made two commits, since `createItem`
committed itself, and an interruption between them would strand a duplicate
with nothing tying the two together. `createItem` was split into
`writeNewItem`, which keeps the key-collision retry around the write alone, and
a thin commit. `promoteScratch(id, input, { keep })` writes the item first,
trashes the note second, and commits once as `Promote scratch note to <KEY>`. A
failure between the two steps leaves a duplicate, never a lost note. If the
note cannot be trashed, the item is still committed and the error begins
*Created <KEY>, but the note stayed on the scratch pad*. Both the app and
Claude's tool description treat that message as "the item exists", because a
caller that read it as "nothing happened" and retried would create the item
twice.

**Provenance is the commit subject, never the description.** The first draft
appended *Promoted from scratch* to the item's description. The description is
what a Jira push sends as the issue body, so that line would have reached every
ticket, read by people who never saw the pad, and sat in the rich editor as
text to delete. History keeps the subject; nothing visible changes.

**Claude gets five tools, not three.** With only add, list and remove, "turn my
scratch notes into tickets" would have Claude call `vault_create_item` and then
`vault_scratch_remove`: the two-commit strand the core promote exists to
prevent. `vault_scratch_promote` takes exactly `vault_create_item`'s arguments,
now one shared object so the two cannot drift, and its description says the
note's text is not copied for Claude, which writes the summary itself.
`vault_scratch_restore` is the fifth, because the server's own instructions say
deletes are recoverable and a remove with no way back would contradict them.

**In the sidebar, under the app's name.** Scratch was planned as a sixth tab,
then as a single row above Projects. A tab implied the project filter applies,
as it does on the other five. The single row, at the top of the sidebar, read
as the app's title and showed nothing of the pad. The sidebar is now the
**ToDo Vault** title with the version beside it, then a Scratch section built
like Projects (count, *+ new*, the five newest notes, *More…*), then Projects.
*+ new* and Shift+N add a note inline from any view without leaving it. The
notes therefore ride on every snapshot, not just the page's, and the watcher
covers `scratch/` so a note Claude adds appears without a click.

**The page shares keys with the item views without inheriting them.** `j` and
`k` move between notes, `x` removes the selected one, `c` returns to the
capture box, and every other item key is swallowed on Scratch so it cannot act
on an item selected before the page was opened. The capture box takes focus on
arrival and never after an add or a remove, because a focused box disables
every bare key. The selected note is derived from the snapshot rather than
pruned by an effect; the effect raced the move to the neighbour after `x`. `/`
does nothing there, and opening an item from Scratch goes to Backlog, since the
item's panel and the promote panel would want the same side of the window.

**The promote panel reuses the New item form.** `CreateDialog` was a modal that
owned its fields. They were extracted first, as `ItemFormFields` and
`useItemForm`, with no change in behaviour and an e2e of the dialog written
against the old code before the extraction. The panel then fills the form from
the note:
- the summary is the first line, cut near a word boundary at 255 characters
  with the rest moved into the description, never dropped
- a note that opens with a code fence keeps its whole text as the description,
  since splitting off a line would unbalance the fence
- the type is `bug` only on strong words and `task` otherwise, never a story
  on a guess

After Create the next note is selected and `reseed()` refills type, summary and
description while project, parent and category stay, so triaging ten notes into
one epic is ten Ctrl+Enters. Ctrl+Enter works from the description too, through
a new `onSubmit` on the rich editor, which otherwise keeps that chord to itself.
Promote never sets `lastCreated`, which would open the new item over the panel;
the toast's *Open* is the way to it.

**Claude drafts only on request.** The plan once had the panel ask Claude for
every note it showed. That defeats the batch rhythm, costs money per note, and
sends a pasted query or token to the API without anyone choosing to. *Draft
with Claude* is a button, labelled as sending the note, off with a pointer when
no key is stored, and a reply that arrives after the selection moved is
dropped. Its e2e answers from a local fake through `ANTHROPIC_BASE_URL`, and
checks in the main process, before the dummy key is stored and before each
click, that the app really is pointed at it.

**A pasted list asks once.** Several plain lines pasted into either box offer
*Add as N notes* or *Keep as 1 note*. A fenced block or wholly indented text is
one note with no question. Nothing is guessed from punctuation: the mockups'
test for `;{}()=` would have called prose with brackets code. Blank lines are
never notes, and past 50 lines no split is offered, since each note is its own
file and commit. A split that fails part-way shrinks the offer to the lines not
yet saved, so a retry cannot duplicate them. The sidebar's box became a
textarea for this: as an input it silently turned a pasted newline into a space
and would have merged the list.

**Left out on purpose.** Bulk promote, along with the planned modes that made
one note an epic and the others its stories, which would need
dependency-ordered creates in one commit; "separate items" waits until someone
asks. The per-note monospace toggle, since fences already render as code.
Capture from outside the app (`vault scratch add`, a global hotkey) and an age
nudge in Agenda are the next steps worth taking, and are not built.

**The e2e suite and load.** Running the suite while both sessions were building
on one machine timed out `detail-outside-click` twice. The test, not the app,
was wrong: a click during a write is ignored on purpose, and the commit that
finishes a rename can still be running after the file has changed, so the
closing click now repeats while the panel is open (#93). A cap on how many spec
files run at once was measured, four at a time taking a full run from 47 s to
75 s, and closed unmerged (#94): no run failed either way, so the cost bought
nothing demonstrable. The paste spec restores the clipboard's text afterwards,
because the clipboard is machine-wide and `--user-data-dir` does not isolate it.

The version moved to 0.9.0 the same day (#83, #84). The number is read from
`package.json` by the MCP handshake and `vault --version`, and by the app
through `app.getVersion()`; the title row is where it shows.

**Tests.** 246 core tests (20 over the store and promote, and one stdio MCP
session over every scratch tool) and 185 desktop tests, typecheck clean, and
the full e2e suite at 120/120, with new specs for the plumbing, the page,
promote, the Claude draft and pasting. **Not verified:** the scratch tools from
a live Claude Desktop or Claude Code session, Claude's drafts against the real
API, the dark theme and a small window for the new panels, and a real process
crash between promote's two writes, which the ordering argues for and no test
reproduces.

## The scratch pad after a day of use: a box that empties, notes that edit ✅ built and driven (#98–#101)

Two complaints came out of the first day of real use, both on 2026-10-01. A note
added from the sidebar seemed not to be saved, so it was added again. A note,
once saved, could not be changed, and fixing a typo meant removing it and
typing it out again. They were written up in IDEAS.md (#98) and built the same
day, the core by OverSeer (#99) and the app by the Project Lead (#100, #101).

**The box empties as the note is sent, not once it lands.** The report said
Ctrl+Enter added a note and left the text in the box, and the write-up guessed
that some window-level handler was saving it without going through `submit`.
Driving the built app showed otherwise. Ctrl+Enter did nothing in either box;
plain Enter was what saved. Both boxes did empty, but only after main had
answered, which is after the git commit. On a vault where a commit takes a
moment, the text sat in the box long enough to read as "not saved", and nothing
stopped a second press. So `submit` in both `ScratchSection` and `ScratchPage`
now clears the box in the keypress that sends the note. A second press finds
nothing to send, while a new note typed during the save still goes. A refused
save puts the text back, but only if the box is still empty, so it never
overwrites what was typed since. A busy flag was tried first and dropped: it
swallowed the Enter of a note typed while the previous commit was running, and
the paste spec caught it. Ctrl+Enter now adds too, since it is what saves
everywhere else. The confirmation reads *Note added to Scratch*, or *N notes
added to Scratch* for a split paste, and shows only away from the Scratch page,
where the new card is confirmation enough. Whether the user's own vault commits
slowly enough to explain the report is not verified.

**An edit is a commit, though the ask was for none.** The request was that
edits need not be kept in history. Skipping the commit does not achieve that:
`commit()` stages with `git add -A`, so an uncommitted edit would be swept into
the next unrelated commit under that commit's subject, which is worse than a
commit of its own. Keeping notes out of git altogether, by ignoring `scratch/`
in the vault, would have untracked every existing note and broken the server's
promise that every write is committed. So `updateScratch(id, text)` makes one
`Edit scratch note` commit per save, and the app saves when the person is done,
not per keystroke. Unchanged text writes and commits nothing, which is what
makes saving on blur free. It shares an add's cleaning and limit through
`checkScratchText`. Only the body is rewritten, and the frontmatter is copied
as written, so a field from a newer version survives an edit from an older one.
The note keeps its id and `created`, and with them its place in the list; an
`updated` field would have been a schema change for no visible gain. There is
no MCP tool for it, since Claude can remove and re-add.

**Editing happens on the card.** Double-click a card, or press `e` on the
selected note, and its rendered Markdown becomes a box. `e` was already
swallowed on Scratch and already meant "edit" on the other views, so it was
free to take. Ctrl+Enter or leaving the box saves; Escape cancels, and stops
the event, because App's own Escape blurs the field and a blur saves. The edit
lives on the page, keyed by the note's id, not inside the card: each save
refreshes the list, and a note promoted or removed elsewhere mid-edit takes its
card with it. When that happens the text moves into a box above the list with
*Save as a new note* and *Discard*, and Escape there only leaves the box, so a
slip of the key cannot lose it. One edge is left. Text typed while a save is
still running, followed by a blur, is not saved by that blur, so the box stays
open with the text until the next one.

**The promote panel follows an edit.** The write-up called `PromotePanel` safe
because it prefills only when the note changes. Review found the gap: selecting
a note to edit it opens the panel, which prefills from the text before the
edit, so a typo fixed on the card came back in Summary. The panel now refills
Type, Summary and Description when the same note's text changes, but only the
fields still equal to what the old text put there. Anything typed over, or
filled by a Claude draft, is kept. It patches those fields through
`useItemForm.patchText` rather than reseeding, which would also have cleared
the priority and due date chosen since. If the rich editor normalizes the
Markdown, the description counts as touched and is left alone; whether it does
is not verified.

**Tests.** 250 core tests (4 new over the edit) and 185 desktop tests, typecheck
clean. New e2e specs drive Ctrl+Enter twice in the sidebar box (one note on
disk, an empty box, the toast, focus kept), editing (counting `Edit scratch
note` commits in the vault's log: one per save, none for a cancel or an
unchanged blur), the rescue of a note removed mid-edit, and Summary following a
fix made on the card. #100 and #101 both changed `ScratchPage` and were each
tested alone, so the scratch, edit and paste specs were run again on the merged
main, 27/27. One flake is open: *More… opens the page* failed once in a full
run and passed on three reruns, and has not been traced.

## A field from a newer build survives an older one ✅ built

SCHEMA.md promised that unknown fields on disk were kept when an item was
rewritten. They never got that far. `ItemFrontmatterSchema` and
`ProjectSchema` were strict, so an older build rejected any file carrying a
field it did not know, recorded `Unrecognized key(s) in object` in
`load().errors`, and left it out of the index. The file was safe, because
nothing can write an item it cannot load, but it was invisible in every view
and refused every write. Project-wide writes passed over it: a rename left it
under the old key, pointing at a project that no longer existed, and a
project whose only item was the hidden one could be trashed without
`cascade`. The desktop app, the in-app assistant and several MCP servers
routinely run different builds against one vault, and the next item fields
(`dependsOn`, `claimedBy`) were about to land, so the first test recorded the
failure as it stood before anything was changed.

**Keep, rather than document the strictness.** The other option was to leave
both schemas strict, correct SCHEMA.md, and ship every new field only after
every build was upgraded together. That costs nothing now and something every
time a field is added, and the app and the MCP servers are not upgraded
together in practice. Keeping was also nearly free, because the write side was
already there: every write path spreads the stored item (`mergeUpdate`, tick,
comment, link, rank, `rekeyItems`), and `serializeFrontmatter` already wrote
keys outside `FRONTMATTER_ORDER` after the known ones. Only the strict parse
was in the way. The user chose this option and asked for projects to be
included.

**Passthrough on the schema, strict on the type.** `.passthrough()` adds
`[k: string]: unknown` to the inferred type, and then `item.dueDtae` would
compile in core and desktop alike. So the field list is declared once as a
plain object (`ItemFrontmatterShape`, `ProjectShape`), the exported schemas
are that list with `.passthrough()`, and `ItemFrontmatter` and
`ProjectFrontmatter` are inferred from the list, not from the schemas. A
misspelled field in code still fails to compile, which was checked with a
throwaway `@ts-expect-error` probe.

**A typo in a file is now a notice.** Keeping unknown fields means a
hand-edited `dueDtae:` is kept and ignored, not rejected. `load()` now returns
`notices` beside `errors`, one line per file naming the keys this build does
not know, and `vault doctor` lists them under their own heading without
setting a failing exit code, because the same line is correct when a newer
build wrote it.

**Except `description`.** The first cut let a `description:` key in
frontmatter load like any other unknown key. The loader then overwrote it with
the body, and the next save dropped it, so its text was lost without anyone
having seen it: the desktop snapshot ignores `notices`, and the MCP tools
project known fields only. No build writes that key; it arrives from hand
edits, often copied from tools that keep a description in frontmatter. Review
caught it, and both schemas now carry a `superRefine` issue for it, so the
file lands in `load().errors` as it did before this change and is never
rewritten. `unknownFrontmatterKeys` skips it. The write paths are unaffected,
because `writeAndIndex` strips `description` before it parses.

**What the write-side parse no longer catches.** `writeAndIndex` parses with
the passthrough schemas, so a stray key that code casts onto an `Item` or
`Project` is now written to disk instead of rejected. The exposure is small:
`CreateItemInput`, `UpdateItemInput`, `BulkUpdateInput` and
`UpdateProjectInput` are still strict, and the exported types still refuse a
misspelled field, so a key can only get there through a cast.

**What it does not cover.** Builds older than this change still reject unknown
fields, so a new field is safe only once every app and MCP server opening the
vault has been rebuilt past it. The nested link, attachment, comment and sync
schemas stay strict. A field added inside one link still drops the whole item
in an older build, and making them passthrough means also checking the writes
that build those objects fresh (`markPushed`, `addLink`). That is TV-11 in the
agent vault, and a test in `unknown-fields.test.ts` records the gap. An older
build also carries a newer field without acting on it: it will not rewrite
item keys held in one during a re-key, and it will not enforce a rule one
implies. SCHEMA.md's "Extending it" now says so.

**Tests.** `unknown-fields.test.ts` has 14 tests. The item loads, is listed
and searchable, and keeps its unknown key through update, bulk update,
transition, comment, link, clearing a known field, project rename, move to
another project, and trash and restore. `deleteProject` now counts it. A
pushed item does not read as drifted. A project keeps its unknown key through
update and rename. `notices` names a misspelled field, and a nested link field
still drops its item. An item file and a project file with a `description:`
key are in `errors`, missing from every read, refuse writes, and are byte for
byte unchanged afterwards, while the write paths still save a body. `vault
doctor` is run from source: a misspelled field is one notice with exit code 0,
and a `description:` key is a problem with exit code 1. Not verified: the
desktop app and an MCP server were not run against such a vault. Both go
through the same `load()` and write paths, and nothing in the app shows
notices.

## A field inside a link, attachment, comment or sync block survives too ✅ built

The section above stopped at the top level. `LinkSchema`, `AttachmentSchema`,
`CommentSchema` and `SyncSchema` were still strict, so a newer build adding
`pinned: true` to one link made every older build drop the whole item from
every view, which is the failure the top-level change fixed one level up. The
test that recorded that gap is now the first of the new ones. TV-11 in the
agent vault.

**Same split, one level down.** Each block is now a plain field list
(`LinkShape` and so on) and a passthrough schema built from it.
`ItemFrontmatterShape` uses the field lists, so `ItemFrontmatter` and every
`Item["links"][number]` stay without an index signature, and
`ItemFrontmatterSchema` swaps in the passthrough schemas with `.extend()`
before its own `.passthrough()`. That restates the four nested fields once,
which is cheaper than a second copy of the item field list. A throwaway
`@ts-expect-error` probe confirmed that `link.lable`, `sync.jiraUrl`,
`attachment.pinned` and `comment.edited` still fail to compile.

**Accepting the field was half of it.** Two writes built a block from nothing
and would have dropped a nested field even once the parse kept it.
`markPushed` wrote a fresh `sync` object, and `addAttachment` replaced a
same-named attachment with a fresh entry. Both now spread the stored object
first and then set every known field, so a known field behaves exactly as
before (a `jiraId` the caller does not pass is still dropped, which
`JiraIssueUpdate.jiraId` relies on) and only the unknown ones survive. The
others already spread or append: `rekeyItems` maps each link and attachment
with a spread, `addLink` and `addComment` append a new entry and leave the
rest alone, `addLink` on an existing type and target returns the item
untouched, and drift marking spreads `sync`. `removeLink` drops the whole
entry on purpose. A relabel is a remove and an add, so the relabelled link
loses its unknown fields; there is no relabel-in-place to fix that with, and
adding one is its own change. (TV-12 added it; see "A link is relabelled where
it stands" below.)

**Keeping can mean keeping something stale.** A newer field that describes
the rest of its block, say a checksum on an attachment or a Jira URL in sync,
outlives the values it describes when an older build re-attaches the file or
restamps the push. Dropping it instead would lose fields that do not go stale
(`pinned`, a note on a link), and the Done-when list asked for keeping.
SCHEMA.md now tells whoever designs a nested field to make outliving its
block safe.

**Input stays strict.** `CreateItemInput.links` uses `LinkShape.strict()`. A
caller is not a newer build with a field to carry, so an unknown key in a
link passed to `createItem` is still a mistake and still rejected. As at the
top level, a key cast onto a link in code is now written to disk rather than
rejected by `writeAndIndex`.

**`vault doctor` reports nested keys.** A `lable:` inside a link is the same
hand-edit typo as `dueDtae:` and is just as silently ignored, so
`unknownFrontmatterKeys` now walks an item's links, attachments, comments and
sync and names each unknown key by its zod-style path (`links.0.lable`,
`sync.jiraUrl`), after the top-level ones, on the same notice line. Shapes the
schema would reject are left to the schema. A project has no nested blocks.

**Tests.** `unknown-fields.test.ts` has 23. An item with an unknown field in
each block (a url link, an item link, a copied attachment, a comment and a
pushed sync block) loads, is listed and searchable, and opens fresh. Every
field survives update, transition and bulk update; adding, re-adding and
removing other links; a project rename, which rewrites the item link's target
and the attachment's path; re-attaching the same file name; a new comment;
and a second `markPushed`, which still drops a `jiraId` it is not given. A
rank change does not drift the pushed item. Notices name the nested keys by
path, and a link passed to `createItem` with an unknown key is still
rejected. With either spread removed, its test fails. Not verified: the
desktop app and an MCP server against such a vault, and what a pre-TV-11
build does with a vault this one has written, which is reject the item, as
SCHEMA.md says.

## A tool argument the server does not know is refused, not dropped ✅ built

Agents run the agent-vault MCP server from the main checkout's last build,
which lags what has merged. Every tool handed the SDK a raw shape as its
`inputSchema`, and the SDK turns a raw shape into a zod object that strips
unknown keys before the handler sees `args`. So a server built before
`addLabels` existed accepted a call using it, changed nothing, and reported
success. It happened twice while TV-5 and TV-8 were being planned. A refusal
costs the caller one retry; a silent no-op leaves a wrong vault that nobody
notices.

**The server now matches what it already advertised.** `tools/list` was
publishing `additionalProperties: false` for every tool all along, because
the JSON Schema converter writes that for stripping objects too. Refusing
unknown keys tightens nothing a well-behaved client relied on. MCP carries
client metadata in `params._meta` and task data in `params.task`, siblings of
`arguments`, so neither reaches the schema. Clients other than Claude Code
(Copilot, Claude Desktop) were not checked for keys of their own in
`arguments`.

**Explicit per tool, enforced by a walk.** Each registration wraps its shape
in `strictArgs`, which builds `z.object(shape).strict()` with an error map
that rewrites only the unknown-key issue. The other way was to make the tools
strict after registration by editing the SDK's private tool registry, whose
shape already changed once within 1.x. Passing a `ZodObject` keeps the SDK's
inference of each handler's `args` (a throwaway type probe confirmed it).
Forgetting the wrapper on a new tool is the risk, so
`mcp-strict-args.test.ts` lists every tool over a real stdio session, calls
each with only an unknown argument, and fails if any call does not come back
refused with the argument named. The vault's files are compared byte for
byte afterwards to show that no handler ran. The element objects in
`vault_link_item`'s `targets` are strict too.

**The error says what to do.** It names the argument and the server's
version, says nothing was done, and points to the likely cause: rebuild core
(`npm run build -w packages/core`) and restart the session. It also covers a
plain typo. A missing or mistyped known argument keeps zod's own text. The
protection starts only once the running servers are rebuilt from a checkout
that has this, because an older server goes on stripping.

## Claiming is one call, and still not a lock ✅ built

An agent taking an item made three calls: `vault_update_item` for the
assignee, `vault_transition_item` to `in_progress`, then `vault_get_item`,
because the transition's response left out `assignee` and the claim could
not be checked without a read. TV-5 in the agent vault.

**`Vault.claim(key, agent)`** does the check and the write together. It
refuses when someone else is the assignee, and the error names the holder
and the status so the loser learns who has it without another call. It
refuses when the item is not `todo`, naming the status: a `blocked` item
someone parked is moved back to `todo` by its holder or the orchestrator,
not taken. Otherwise it sets the assignee and moves to `in_progress` through
`mergeUpdate`, so the startDate stamp, the transition table and drift
marking are the ones every other update uses, in one write and one commit.
A `todo` item already assigned to the same agent is claimed normally, since
an orchestrator pre-assigning work is the common case. Names compare exactly
after trimming; agent names are generated, and folding case would let two
of them both believe they hold one item.

**Claiming what you already hold succeeds without a write.** A worker that
crashed between its claim and its own check should be able to call again
and be told it holds the item, not be refused by its own claim. The response
says `alreadyHeld: true`. Only `in_progress` counts: a `blocked` or
`in_review` item the same agent holds is a transition, not a claim.

**Not a lock, on purpose.** The item first asked for a cross-process
exclusive-create marker. The user rescoped it after the trial: across about
300 SA items no lost claim race was reported, because orchestrators name
each worker's key. So the claim is a reload-then-check inside one process.
The MCP server reloads just before the call, but two processes claiming one
item in the same instant can both pass, and the later write wins. The tool
description says so, and so does the doc comment. (Superseded by TV-79, at the
end of this file: a claim now runs under the vault's write lock.) Readiness is not checked
either: whether every `blocked-by` link is closed is TV-4's question, and a
claim stays an ownership operation.

**Responses.** `vault_claim` returns `brief(item)` (key, status, assignee,
labels) plus `startDate` and `alreadyHeld`, built on the helper TV-8 added
for write responses rather than a second projection. `vault_transition_item`
keeps its `summarize` shape and adds `assignee`, null when unset, so a
caller on the old three-call path can at least drop the read. The CLI has
`vault claim KEY --agent NAME`. Nothing new is written to disk: a claim sets
`assignee`, `status` and `startDate`, which every build already knows, so
the only mixed-build effect is that an older MCP server has no `vault_claim`
tool, and PROTOCOL.md keeps the three-call path as a fallback for it.

**Tests.** `claim.test.ts` (9) covers a claim with one commit and a stamped
startDate, an existing startDate kept, a same-agent pre-assignment, refusal
when another agent holds it (file bytes and commit count unchanged), refusal
for every non-todo status, the idempotent re-claim with no write and no
commit, case-sensitive names, and blank or over-long names.
`mcp-claim.test.ts` (4) drives a real stdio session: the response shape, a
second agent refused, a claim made by another process seen after the reload,
a blocked item refused, and the transition response carrying assignee both
set and null. `cli.test.ts` gains two. Not verified: the desktop app, which
has no claim action, and two live MCP servers racing for one item.

## Agents ask which items are ready to start ✅ built

Agents working from the agent vault picked work by convention: `blocked-by`
item links, which nothing in core read, so every session fetched each
candidate and each of its blockers to find one it could start. The friction
notes from the trial were all about that: a call per blocker, umbrella items
like TV-2 picked up as if they were work, and "work order" meaning nothing
anyone could state. TV-4 in the agent vault.

**A field, not a filter over links.** The user chose this in chat over a
ready filter built on the existing `blocked-by` labels. A label is free text
that the vault does not own, so it cannot check it: a typo, a dropped link
(TV-14) or a link in the wrong direction is invisible until someone notices
the item never comes up. `dependsOn` is the vault's own field, so a write can
refuse what could never be met: a key that names nothing, the item itself, an
ancestor (which cannot close until the item does), and a loop, with the loop
named in the error. On read nothing is refused. A key that has come to name
nothing counts as unmet, so an item whose blocker was lost stays out of the
ready set until someone looks, and `vault doctor` says where to look.
Moving the 194 existing `blocked-by` links across is TV-27, kept out of this
change so that the field ships and is checked against older builds first.

**Only what is added is checked.** An older build's re-key leaves a stale key
in the list (it does not know to rewrite the field), and if every write
re-checked every key, that one stale key would block every later edit of the
list, including the one that removes it. Existence and loops are checked for
the keys a write adds; ancestors are checked for all of them when the parent
changes, since re-parenting under something the item waits on is the same
deadlock.

**What "ready" means.** `todo`, unassigned, and every dependency `done` or
`disregard`. Three rules keep out what is not claimable work: umbrellas (an
epic, an item with open children, or a task labelled `umbrella`, the only rule
that catches TV-2, which was a task under an epic), recurring items (ticked
off, not claimed) and items whose start date is still ahead. It is one
predicate, `Vault.isReady`, behind `listItems({ ready: true })`, so the MCP
tool, the CLI and anything later (TV-6's session start) cannot disagree.

**Work order, stated.** Due date, then priority, then key, which is what
`sortByWorkOrder` already did. It does not read `rank`. The friction note
that `vault_move_item` "does not affect" order turned out to be a missing
`sort: "rank"` option on `vault_list_items`, not a broken rank, and making the
ready set depend on manual ranks would make it depend on that fix too. That
fix is TV-31.

**An older server says yes and records nothing.** The MCP SDK strips
arguments a tool does not list before core sees them, so an older
`vault_update_item` given `addDependsOn` answers success with `changed: []`.
A current server echoes `dependsOn` in the reply whenever the call passed one,
even when nothing changed, which makes its absence the caller's signal. It is
echoed only then, so the TV-8 reply stays brief otherwise.

**Tests.** `ready.test.ts` has 18: the basic set; a chain that becomes ready
one link at a time; a disregarded blocker met and blocked or in-progress ones
not; a dependency across projects; umbrellas, cadence and future starts
excluded; work order unchanged by `moveItem`; a missing key refused on write
and unmet on disk without blocking later edits; self, two- and three-step
loops refused with the bytes on disk unchanged; ancestors refused both ways;
duplicates folded and add/remove applied after a reload; dependents in
backlinks; a re-key and a move rewriting the field; no drift on a pushed item;
no key written for an empty list; and a loop left on disk found once.
`mcp-ready.test.ts` drives the tools over stdio, `cli.test.ts` gains `vault
ready`, `list --ready`, `--add-depends-on` and doctor, and
`unknown-fields.test.ts` re-saves an item through the older field order. The
older build itself (`fdc3afd`) was run by hand: it kept the list through
update, transition, comment, link and label edits, refused the argument in
core, and left a dangling key after renaming the project. Not verified: the
desktop app, which shows dependents under "Linked from" through `backlinks`
but was not opened.

**Review fixes.** The first version read `dependsOn` with the same
`z.array(itemKey)` it validated writes with, so an empty `dependsOn:` (null),
a single key written without a list, or a lowercase key made the whole item
fail to load, which the build before the field did not do. Reading now goes
through `lenientKeyList`: null is no keys, a string is a list of one, any
string is kept, and only the write path checks that a key names an item. The
ancestor rule also had a hole: it ran when an item's own parent changed, but
moving the item's parent (or any ancestor) gives every descendant new
ancestors too. A parent change, in `updateItem` and in `moveItemsToProject`,
now refuses when something beneath the moved item waits on one of its new
ancestors, and `vault doctor` reports a dependency on an ancestor that an
older build's re-parent or a hand edit left on disk. The reviewer ran the
older MCP server over stdio and confirmed it answers ok with no `dependsOn`
echo, as the tool description says.

## `vault_list_items` reads the manual order ✅ built

`vault_move_item` set a rank that core read under `listItems({ sort: "rank" })`
and the CLI under `--sort rank`, but the MCP listing had no `sort` argument,
so an agent could reorder items and never see the order it had set. Since
TV-25 the argument was refused as unknown; before it, silently dropped. TV-31
in the agent vault.

**The argument, echoed.** `vault_list_items` takes `sort: 'work' | 'rank'`
(default `'work'`) and every reply carries `sort`. A server from before TV-25
strips the argument and answers in work order with success, so the echo's
absence is the caller's only sign it did not get rank order, the same reasoning
as the `dependsOn` echo above.

**A rank listing across projects groups by project.** Every project numbers
its ranks from the same gap, so a rank sort with no project filter compared
numbers from different rank spaces and interleaved the columns. `listItems`
now groups by project in `listProjects()` order and applies `compareByRank`
within each group, which is what the desktop board already did for its
columns. Only callers that asked for rank order without a project see a
change (`vault list --sort rank` with no `--project`); `moveItem` and the
respace sort one project and are untouched.

**The ready set takes no `sort`.** Settled at plan review: what to claim next
must not depend on whether someone has ranked a column, so `vault_ready` and
`vault_prime` stay in work order. The descriptions of `vault_ready` and
`vault_move_item` point to `vault_list_items` with `sort: 'rank'` for the
manual order.

**Tests.** `mcp-list-sort.test.ts` drives the tools over stdio: a
`vault_move_item` followed by `vault_list_items` in rank order, the default and
`'work'` still in key order, done items last and never-ranked ones after ranked
ones, the echo on every reply, an unknown value refused, and two ranked
projects grouped rather than interleaved. `vault.test.ts` checks the grouping
in core. Not verified: the desktop app, which does not call `listItems` with
`sort: "rank"`.

## Existing `blocked-by` links move onto `dependsOn` ✅ built

The ready set reads `dependsOn`, but every dependency the agent vault already
held was a `blocked-by` item link, so until they move across, `vault_ready`
offers items that are still waiting. TV-27 in the agent vault, split out of
TV-4 at plan review.

**One command, a dry run unless told otherwise.** `vault deps import-links
--label blocked-by` prints what it would add, item by item and per project,
and touches nothing; `--write` applies the very same plan. The plan is
computed once (`planLinkImport`), so what the dry run shows is what the
write does, not a second pass that could disagree. The label is an argument
because the vault does not own link labels; it is matched in any case.

**Open items only, and the links stay.** A done or disregarded item's
dependencies cannot change what is ready, and rewriting a hundred finished
files would bury the vault's history under a reorder. They are counted in the
report instead. The links are kept: older servers and older role files still
read them during the changeover, and they remain the record of who linked
what. Removing them is a later decision, once every server is rebuilt.

**What is never written.** A link whose target no longer exists, one to the
item itself, one to an item's own parent (which cannot close first) and one
that would close a loop are each skipped and listed with the reason, the loop
named. The loop check walks the graph as it will stand after the import, so a
pair of links pointing at each other imports one direction and reports the
other, rather than each passing a check against the disk alone. The write
side, `Vault.addDependencies`, makes the same guarantee on its own: each item
goes through the usual update checks and is indexed before the next is
checked, so a batch cannot write a loop whoever builds it, and anything it
refuses is restored in the index and reported.

**One commit, and a second run is a no-op.** Every accepted item is written
and then committed once. A target already in `dependsOn` counts as already
present, and when there is nothing to add the command writes nothing, so a
second `--write` makes no commit at all rather than an empty one.

**Prose is listed, not imported.** Before TV-14 a second link to the same
target under another label was silently dropped, so some dependencies may
survive only as "blocked by KEY" in a description or comment. Those cannot be
recovered from git (the drop made no commit), and some read the other way
round, so the report lists them for the orchestrators and writes none. Every
item's text is read, closed ones included, because an epic's comment often
says which of its children waits on which: a key written just before "blocked
by" on the same line is taken as the subject ("SA-121 is blocked-by SA-117"
is about SA-121). Only mentions about open items without a matching
`blocked-by` link or dependency are listed; the rest are counted.

**Tests.** `deps-import.test.ts` has 11, on temp git vaults: the dry run
lists per item and leaves every byte and the commit count alone; `--write`
adds in one commit, keeps the links and makes the ready set right; a second
`--write` makes no commit; an entry already present is kept in place;
closed items counted and untouched; a mutual pair imports one way and
reports the other; a loop through a dependency already on disk; a target
that was deleted; a link to the item's own parent; the label matched in any
case and other labels ignored; `addDependencies` refusing a loop inside one
batch; and the prose scan, including a subject named in an epic's comment, a
link under another label not counting, and a closed subject counted only.
The dry run was run against the live agent vault; `--write` was not, since
writing that vault waits for the user's approval after the merge.

## A link is relabelled where it stands ✅ built

Core had no way to change a link's label. A remove and an add built a fresh
entry: a new `addedAt`, the end of the list, and none of the fields a newer
build had put on the link, which TV-11 had just taught core to keep. `addLink`
with an existing identity returns the item unchanged, so it could not relabel
either. TV-12 in the agent vault.

**The entry is copied, not rebuilt.** `Vault.relabelLink(key, { type, target,
label?, newLabel })` finds the link and writes a copy of the stored entry with
the new label at the same index, so `addedAt`, position and unknown fields all
survive. It goes through `persist`, which already runs `markDriftIfChanged`,
and every link's label is in the pushable hash, so a pushed item drifts with no
extra code.

**The old label picks the link.** Since TV-14 a link is identified by type,
target and label, so one target can carry several labels. `label` names the
current one (`""` the unlabelled link). Left out with more than one match, the
call refuses and lists the labels, the rule `removeLink` follows for a caller
that names a type. `type` is required: a relabel picks one entry, so the
desktop ✕'s "every link to this target" default has no meaning here.

**Two refusals and a no-op.** A `newLabel` that another link with the same type
and target already carries is refused, since two entries would share one
identity, which `addLinks` never stores. A `newLabel` equal to the current
label writes nothing and makes no commit, and reports `changed: false`.
`newLabel: ""` deletes the `label` key rather than storing an empty string, so
the link reads like one added without a label; storing `""` would make more of
the empty labels TV-24 is about.

**Label only.** Settled at plan review: changing type or target changes the
link's identity and, for an item link, which item shows the backlink. That is
a different operation and not in this one.

**The MCP tool.** `vault_relabel_link` takes `key`, `type`, `target`, an
optional `label` and a required `newLabel`, and returns `{ key, changed, link
}`. `vault_link_item` and `vault_unlink_item` point to it, because the
remove-and-add they would otherwise suggest loses the date and position. An
older server has no such tool, so a caller gets "unknown tool" and can fall
back to remove and add. Nothing new is written to disk: only the value of an
existing `label` changes, which every build reads.

No CLI command (the CLI has no unlink either) and no desktop control yet; the
desktop edit-label control is its own item, for the desktop role. (TV-36 added
it: a ✎ on each link row in the detail panel opens the label for editing in
place, and passes the row's current label so the right one of several labelled
links to one target is changed. A refusal lands on the error banner.)

**Tests.** `relabel-link.test.ts` has 8: addedAt, position and a hand-written
nested field survive; the entry's keys come out in schema order; `""` drops the
key; a same-label call makes no commit; the old label picks one of two and
leaving it out refuses; a taken label is refused; a missing link is refused
with the wording of what was asked for; a pushed item drifts and keeps its
baseline hash. `mcp-link-unlink.test.ts` drives the tool over stdio: the happy
path with the date kept, the no-op reply, clearing the label, and the
ambiguous refusal. Not verified: the desktop app, which does not call it.

## A project's orchestrator sees what other projects ask it to review ✅ built

The SA orchestrator, asked by the user to have TV's orchestrator review
SA-419, could only leave a comment on SA-419. `vault_prime(project: "TV")`
reads TV items alone, so nothing surfaced it and the user carried the request
across by hand. Live sessions can message each other now, but a request has to
outlast the session that would read it, so it belongs in the vault. TV-42.

**A label, not a field.** The request is the label `review-by:<KEY>` on the
item that wants reviewing. A label needs no schema change, every older build
already reads, writes back and filters on it, and the desktop shows it as a
chip without being taught anything. A new frontmatter field would have needed
the whole unknown-field story (TV-3, TV-11) for no gain. The match is trimmed
and case-insensitive (`review-by:tv` counts), because labels are typed by hand
and one will be lowercased sooner or later; `isReviewLabelFor` holds that rule
so nothing else re-implements it.

**`sessionStart` gains `reviewRequests`.** Every open item in any project
other than the primed one that carries the primed project's label, in work
order. An item in the project itself carrying its own label is left out: it
already reaches that project through held, ready and needsUser. Each row pairs
the item with its latest comment from anyone. The MCP reply turns that into the
usual list row plus `assignee` and `lastComment: { author, at }`, never a body,
for the weight reason role rows carry no handoff body: the reviewer
`vault_get_item`s the one it takes up. The section is always present, `[]` when
empty, so an older server's reply, which has no key at all, reads as "unknown"
rather than "none". The rows go to whoever primes the project; the server
cannot tell an orchestrator from a worker, so the tool description says they
are the orchestrator's and that workers pick only from `ready`.

**Answered is read from `lastComment.author`.** A single-holder role that
comments on an item outside its own project signs as `<role>@<its project>`
(`orchestrator@TV` on SA-419), inside its own project it stays `orchestrator`.
That makes the author alone enough to tell the two orchestrators apart, and
`lastComment.author` enough to tell an answered request from a waiting one
without returning bodies. The name is for comment authors only and never an
assignee, since `agentMatches` would read an assignee `orchestrator@TV` as a
role match for bare `orchestrator`. Nothing enforces it: it is a protocol rule,
proposed in the PR, and `PROTOCOL.md` lives in the agent vault, not here.

**The requester clears the label.** Settled at plan review. The protocol
forbids editing an item assigned to another agent, and a reviewer from another
project would usually be doing exactly that, with no safe way to tell an item
held by that project's agent from an unassigned one. So the reviewer's part ends
at its signed comment; the row stays in `reviewRequests` until the requester
has read the review and removes the label.

**The summary line names at most five.** `primeLine` adds "N review requests
from other projects: SA-1, SA-2." so a truncated reply still names them, capped
at five keys and then "+N more" so a backlog cannot swallow the line.

**Tests.** `session-start.test.ts`: the label rule (case, whitespace, a longer
key, another project), and one vault with a match, a lowercased match, a
request for another project, done and disregard items, and an own-project
item, primed as a worker, as the orchestrator, as the asked project and as a
project nobody asks. `mcp-prime.test.ts`: the reply's key set now includes
`reviewRequests` and is `[]` with no requests; over stdio a populated section
with exactly `{ author, at }` in `lastComment`, null for an item with no
comments, no description or comment text anywhere in the reply; and the
five-key cap with "+2 more". Not verified: the desktop app, which does not call
`vault_prime`.

## The board and `sort: "rank"` agree on never-ranked items ✅ built

Two orders of one column disagreed. The board (`boardColumns`, now in
`todo-vault/ordering`) drew unranked cards by key. Core's `compareByRank`,
behind `vault_list_items sort: "rank"`, drew them in work order, by due date
and then priority. The tool description promised the latter was "as a board
column shows it", and for an undragged item it was not. Found while moving the
board's rules into core. TV-59.

The disagreement reached further than the listing. `compareByRank` also orders
`moveItem`'s neighbours and `renumber`, which ranks a whole project the first
time anything in it is dragged. That froze the project in work order, so the
first drag reshuffled cards nobody touched: a high-priority card jumped above
older ones the board had been showing first. Every card created afterwards is
unranked again, so the next drag did the same to those.

**Key order wins.** It is what every board has shown since ranks existed, so
choosing it changes no board, here or in SessionsAI's views. It is stable: an
unranked card keeps its place when its due date or priority is edited, and a
"manual" order that moves on a priority edit is not manual. Keys only grow, so
a new item lands at the end of the column, which is what `compareByRank`'s own
comment already claimed. And it makes `renumber` freeze what the board showed,
so the first drag moves only the dragged card. Urgency has its own tools
(`sort: "work"`, `vault_ready`, `vault_prime`). Settled at plan review.

**One comparator.** `compareByManualRank` in `ordering.ts` (rank, ranked
before unranked, key by number) is the board's within-project step, and
`compareByRank` keeps only its closed-last step before delegating to it.
Within one status column closed-last does nothing, so the two agree by
construction. `ordering.ts` stays a leaf; `vault.ts` imports from it, not the
other way round.

**What an older build does.** Nothing new is written: the same `rank` field
with the same numbers. An agent on an older server still gets undragged items
in work order under `sort: "rank"`, which differs only where due date or
priority inverts key order. An older core that performs the first drag in a
never-ranked project still freezes work order, writing ordinary ranks that
every build then reads alike.

**Tests.** `vault.test.ts`: a fixture whose work order is the reverse of its
key order; the listing in key order; the first drag's full column before and
after, against both the listing and `boardColumns`; an urgent item created
after ranking landing after an older unranked one; and every status column of
a mixed ranked and unranked project matching `boardColumns`.
`mcp-list-sort.test.ts`: one status over stdio against `boardColumns`, and the
description's new wording. `ordering.test.ts`: the comparator alone, and a
one-project column equal to the items sorted by it. Not verified: the desktop
app, which still carries its own copy of the board's comparator until TV-56.

## A write starts from the item on disk, under a write lock ✅ built

Two MCP servers on the agent vault lost an update (TV-79). A subagent's server
claimed SA-436 at 00:35:51.881Z (vault commit `deb92df3`). The SA
orchestrator's server commented on it at 00:35:52.208Z (`ca211f9d`), and that
commit's diff put `status` back to `todo` and dropped `assignee` and
`startDate`. Only the comment should have changed.

**The cause.** Every item write builds the whole item from the copy in the
Vault's in-memory index and writes all of it back. The MCP server reloads
that index before each call, but the reload reads every file in the vault, one
after another, and on a vault of a few hundred items that takes long enough
for another process to write a file after it was read. The comment was merged
into a copy of SA-436 read before the claim landed and written back whole, so
it carried the old status and assignee with it. Nothing in core went back to
the file between the reload and the write, and nothing stopped two processes
from interleaving their read-modify-write. There is no other cache, and the
file watcher plays no part (it is the desktop's, and only triggers reloads).

**The fix, in two parts.** Either alone leaves a hole.

- *A fresh read just before the change.* `freshWrite(keys, fn)` re-reads the
  named items from their files into the index, then runs the write. That
  shrinks the window from a whole-vault load to a few milliseconds, but does
  not close it.
- *A cross-process lock around the read, write and commit.* `.write-lock/` at
  the vault root, made with `mkdir`, which fails with `EEXIST` atomically. An
  empty directory because git does not track one: a build without the lock
  that runs `git add -A` while it is held commits nothing of it. Held for one
  operation and its commit; waiters retry with a jittered backoff. The holder
  touches the directory's mtime every 5 s (a heartbeat), so one older than
  15 s can only be left by a dead process, and is broken: renamed aside first
  so two waiters cannot both break it, and with an inode check so a breaker
  that raced a fresh lock puts it back, and a slow holder's release cannot
  remove its successor's lock. After 30 s a waiter gives up with an error
  naming the lock rather than writing unguarded. `mkdir` failing with
  anything but `EEXIST` is thrown after at most three quick retries (Windows
  reports EPERM for a directory mid-removal), so a read-only root fails at
  once. Three were too few on a loaded machine (TV-142), so once a waiter has
  seen a lock, by `EEXIST` or by `stat`, it waits out up to 5 s of permission
  errors in a row. A stale lock that may not be renamed aside gets the same
  5 s: in an unwritable folder with a lock left in it, `mkdir` gives only
  `EEXIST`, and the refused rename is the first sign. While that lock is not
  yet stale it looks like a live holder's, so the refusal waits for that too.
  A test directory beside the lock would tell the two causes apart for
  certain, but would be litter in the vault after a crash. A release retries a
  failed `rmdir` three times, since an antivirus or indexer handle would
  otherwise leave a lock that stalls every writer until it goes stale. No new
  dependency.

  The first version had no heartbeat. Review measured a full load of a copy
  of the agent vault (538 items, Windows) at 6-9 s idle and up to 66 s under
  load, so a `moveItem` that re-read the whole vault could outlive the stale
  age; a waiter would break a live lock, and the respace would then write back
  an item the waiter had just changed. The heartbeat makes "stale" mean "dead",
  and `moveItem` now re-reads only its project.

An mtime compare-and-retry without a lock was the alternative. It needs no
stale-lock recovery, but leaves a window between the compare and the rename,
and every write method would need restructuring into a retryable closure. The
lock needs only the wrapper.

**Re-entrancy.** `transition` calls `updateItem`, `addComment` calls
`addComments`, `addLink` reaches `addLinks`. A nested write would wait on its
own lock forever, so `freshWrite` marks its call chain with an
`AsyncLocalStorage` and a nested write runs inside the outer one. Two
unrelated calls in one process are separate chains and take turns like two
processes, which also covers two Vault instances in one process (how most of
the tests stand in for two servers).

**Covered.** `updateItem` (and so `transition`), `updateItems`,
`addDependencies`, `claim`, `tickItem`, `untickItem`, `addComments`
(`addComment`), `addLinks` (`addLink`, `addLinkIfNew`; the `item` targets it
validates are re-read too), `removeLink`, `relabelLink`, `addAttachment` (the
item write only, not the copy, which can be slow), `markPushed`, and
`moveItem`. `moveItem` re-reads its item, the named neighbours and every item
of its project, listed under the lock (`projectItemKeys`): `renumber` may
rewrite every item in the project and `bounds` reads all their ranks, and it
touches nothing outside the project. A project's items are its
`<PROJECT>-<n>.md` files, since a key comes from its project and is re-keyed
when the item moves; the items the index places in the project are added in
case a hand edit broke that. A claim is now a real check-and-set among builds that
have the lock, which supersedes "Claiming is one call, and still not a lock".

**Not covered, filed separately.** Creating an item needs none (its key is
claimed by an exclusive create). Deletes, restores, re-keys, project files and
scratch notes are still unguarded read-modify-writes. (TV-80 covered them
since: see below.)

**TV-80: the rest of the writes.** `freshWrite` gained two forms. `"all"`
re-reads the whole index under the lock, as `load()` does, and is used by
`deleteItem`, `restoreItem`, `deleteProject`, `hideProject`, `renameProject`
and `moveItemsToProject`: each reads more than a known list of items (a
subtree, the backlinks a re-key rewrites, a project's open work), and listing
them under the lock as `moveItem` does would mean a bespoke key-lister per
method for writes that happen a few times a month. `"projects"` re-reads only
the project files, for `updateProject`, `unhideProject`, `moveProject` and
`restoreProject`, which read no item. The scratch writes (`updateScratch`,
`removeScratch`, `restoreScratch`, `promoteScratch`) pass an empty list: they
read their note from disk already, and the lock only stops a removal falling
between an edit's read and its write, which used to resurrect the note.
`createProject` was left unguarded and filed separately (TV-83, covered
since: see below).

Tests, each failing on the build before: two Vault instances loaded before
either writes, where a project edit keeps the other's earlier description and
a reorder places a project after one it never loaded; a hide succeeds once
the other instance disregarded the last open item, and refuses once it added
one; six notes each edited by one instance and removed by the other at once
all stay removed; a move to another project keeps the other's comment and
rewrites a link from an item it never loaded, and a rename does the same; and
a delete refuses to orphan a child the other instance added.

**TV-83: creating a project.** `createProject` now runs under
`freshWrite("projects")`, so its "already exists" check reads the project
files as they are under the lock, and it writes the file with
`createFileExclusive`, as `writeNewItem` does. Either alone would leave a gap:
the lock alone does nothing against a 0.11.0-or-older writer, which takes no
lock, or against a project file that is on disk but failed to parse and so is
missing from any index; the exclusive create alone would turn a lost race into
an `EEXIST` rather than the same "already exists" refusal a known project
gets. An `EEXIST` is reported as that refusal, and the file on disk is left
as it was. Tests, each failing on the build before: two instances loaded
before either writes, where the second create of one key is refused and the
first's file is unchanged byte for byte; two creates of one key at once, of
which exactly one lands; and an unparseable `OPS.md` that a create refuses
rather than replaces.

**What stays last-write-wins.** Two writes to the same field both land in
turn, and the later value stays. SA-436's conflict handling relies on that
being the only loss. A build older than the lock (0.11.0 and before) neither
takes it nor re-reads, so while one of those writes the vault, a write from it
can still revert a field another process wrote moments before. SCHEMA.md's
Concurrency section says the same.

**What an older build does with what this writes.** Nothing new is written to
any item. The lock directory is ignored by `load()`, by the desktop watcher
(which watches `items/`, `projects/` and `scratch/`), and by git while empty.

**Tests.** `concurrent-writes.test.ts`, whose write tests failed before the
fix: two Vault instances on one folder, both loaded before either writes,
reproduce SA-436 (a claim, then a comment from the other) and the same for
priority, labels, links and a transition; a claim refused when the other
instance claimed since it loaded; a comment refused on an item the other
deleted; eight comments and eight label adds from the two instances
interleaved with `Promise.all`; and six CLI processes started at once on one
item (a claim, three comments, two label adds). The lock alone: a stale lock
is broken and the write goes ahead; a live one makes a writer wait and then
time out naming the lock; a release after being broken leaves the new
holder's lock alone; a holder with its heartbeat running keeps the lock past
three stale ages (thresholds scaled down to 300 ms stale and an 80 ms beat);
a lock that cannot be made fails at once. And `moveItem` keeps a comment and
a priority the other instance wrote to items it respaces, and ranks an item
created after it loaded. Not verified: the desktop app, and a real pair of MCP
servers on the agent vault; the lock on a network share, or on a filesystem
that reports every `ino` as 0, where the inode checks fall back to trusting
the rename.

## Agents are told the vault has a `PROTOCOL.md` ✅ built

A vault can carry its own rules for agents in a `PROTOCOL.md` at its top, and
nothing told a session given the MCP server that the file was there. A Claude
Code session on this machine learns it from a hook. A session SessionsAI starts
has no hook, and its Copilot chat may be refused a file outside its folder. TV-108,
asked for by SA-523.

**Two halves, because no one of them reaches every client.** The server's
`instructions` give the file's full path when the file has text at start-up.
Copilot CLI does not show `instructions` to the model by default, so
`vault_get_protocol` returns the text as well. It takes no arguments and can
reach no other file. The paragraph passes the "runtime" test for that block:
no compiled description can say whether this vault has the file. A vault
without one gets the same instructions as before, character for character.

**The tool does not reply through `ok()`.** Measured with Claude Code 2.1.357:
when a result has both text and `structuredContent`, the model is shown only
the `structuredContent`. `ok()` sends both, and cuts its text at 24,000
characters. So the tool returns one text block with the file's exact text. What
this means for the other tools is the next section.

**The paragraph goes second, not last.** Claude Code cuts a server's
instructions at 4,096 characters, and did at 2,048 before v2.1.296. Ours are
about 1,900 without the paragraph, so one at the end could be lost.

**"No rules" is only said when it is true.** A missing or blank file is a plain
sentence, not an error. Something that is there but cannot be read is an error
with the path and reason: a link whose target is missing, a file that will not
open, or one that is not UTF-8. The last would otherwise come back altered with
nothing to say so. The first version used `stat` alone, which cannot tell a
dangling link from no file. In each of those cases the server still starts and
still gives the paragraph, so the agent asks the tool and hears the reason. The
tool reads the disk on each call, so it finds a file created after start-up; the
paragraph needs a restart.

**Size.** The whole text reaches the model up to 50,000 characters in Claude
Code and 20,480 bytes in Copilot CLI 1.0.123. Above that each saves the result
to a file and gives the model its path, so there is no paging here.

**Tests.** `mcp-protocol.test.ts`, over stdio: the paragraph with and without
`VAULT_GIT`, with a relative `VAULT_DIR` and with a blank file; the exact text
past 24,000 characters, BOM included; a file created, edited, blanked, deleted
and replaced by a folder while the server runs; the paragraph and the error for
a link to itself, a link to nothing, a file whose read is denied while `stat`
still works, a Windows-1252 file and a UTF-16 one; and a call that leaves the
files, `HEAD` and `git status` as they were. The embed smoke test covers both
halves in the bundled server.

## What a tool's reply has to say in its payload ✅ built

TV-117. `ok()` sends every result twice, as text and as `structuredContent`, and
31 of the 38 tools put a sentence before the text. TV-108 found that Claude Code
never shows the model that sentence. The question was what is lost.

**What each client shows the model.** A real server and vault, with a fake API
recording what each client sent it. No model was run.

| Client | When a result has both |
|---|---|
| Claude Code 2.1.357 | Only the payload, as compact JSON |
| Copilot CLI 1.0.123 | The text, then the payload. Once, if the text is the same JSON |
| VS Code 1.151.1's own chat | Only the payload. Read in its installed code, not run |

An error is text alone, and both CLIs show it. Claude Desktop was not checked. So
the cut at 24,000 characters does nothing in Claude Code, and loses nothing in
Copilot CLI, where the whole payload follows the cut text.

**Only `vault_tick_item` changed.** The sentence says more than the payload in eight
tools. In seven, such as "Recoverable with vault_restore_item", the tool's
description already says it or the caller passed it. A tick is different. Its reply
lists the last five completions, so filling in an older day gave a reply without
that day in it, and undoing a date that was never ticked gave the same one. No
description can say what happened in one call. The reply now has `date`, the day the
call was about, and `recorded`, whether the item has it now.

**`recorded` does not say that this call changed anything.** It is read off the item
the write returned. Whether the date was there before needs a read ahead of the
write, which another process can make wrong, so only the sentence uses that. An undo
of a date that is not there no longer says it removed one, and a tick on a closed
item no longer says the item will return.

**Considered and not done.** A `message` field on every reply would cost Claude Code
context on each call to repeat what it has. Dropping `structuredContent` would leave
every client with text cut at 24,000 characters, and SessionsAI's tests and ours read
the structured part. Sending Copilot CLI each result once is TV-154.

**Tests.** `mcp-tick.test.ts`, over stdio. The one for a day older than the last five
first checks that the list does not show it.

## A load reads only what changed ✅ built

TV-105. At 600 items an edit in the desktop app took 2 to 4 s, and about 85% of
it was reading every file in the vault, once before the write and once for the
snapshot after it. The watcher then read them all twice more. Two PRs: the first
gave a change one load instead of two and let at most one reload wait, and this
one stopped a load from reading files that had not changed.

**A stat, with a rule for when not to believe it.** `load()` keeps each file's
inode, size, mtime and ctime with what it parsed to, and reads the file again
when any of them differ. That alone is not safe: a same-size rewrite straight
after a stat left all four identical in 1,583 of 2,000 tries on NTFS. So a file
is only kept once both its times are 3 seconds old, as git treats its index.
Every doubt ends in a read: a time in the future, a missing inode or ctime, a
network path. The stat is taken before the read, so a write that lands between
them is read next time rather than missed for good.

**Never under the write lock.** What a write starts from is always read from the
file. So the worst a wrong stat can do is show something old, and there is a way
out: a refresh the user asks for reads everything.

**Considered and not done.** Telling the vault which files the watcher saw change
would save the stats too, but the watcher misses changes while it starts, and
the MCP server has none. Parallel reads alone took an edit at 600 items from
about 1.4 s to 0.5 s, without any of this risk, and are in as well; at 2,000
items they still left it at 2.4 s. Having a write put its own result in the cache
would save one read, and would have to be sure no one else wrote in between.

**Opening.** The snapshot `open()` returns now comes from the one load it makes.
The watcher starts after it, since its first scan slowed a second load to seconds
at 2,000 items even when that load read nothing. That made an old gap matter: a
change made while the watcher starts, 1.3 s or more at 600 items, was never
reported, because `ignoreInitial` takes it for how things were. When the watcher
is ready the service looks once more, and sends `changed` if anything differs from
what a host may be showing: the last snapshot sent to every listener, and the last
one handed to any caller. Comparing with `open()`'s alone missed a change that a
later snapshot showed and that was then undone. The watcher starts even when the
opening snapshot fails, since the vault is open by then and a host may go on
with it.

**One object per unchanged item.** Loaded items are shared between loads, so one
changed in place would stay wrong until its file changed. Core does not do that,
and tests run every write and read on frozen items to keep it so. They are not
frozen in production, where it would turn an embedder's harmless sort into an
exception.

**A folder that cannot be listed** used to load as an empty one, so a host's
check before a write saw every item as deleted. It is now an error, and what was
loaded stays. A write that needs the whole folder is refused, since going ahead
would mean deleting or re-keying by an index older than the lock.

**Tests.** `load-cache.test.ts` in core and `opening.test.ts` in host count file
reads, not time. The clock is moved forward rather than the files backward,
because a ctime cannot be set.

## A ranking writes only what it needs ✅ built

TV-116. `moveItem` numbered a whole project again whenever any item in it had no
rank, and new items never have one. So in a vault agents use, nearly every drag
did it: with 526 items, 276 of them ranked, one drag wrote 525 files, gave each a
new `updated` and held the write lock for seconds while other writers waited.

**What a place needs.** An unranked item sorts after every ranked one, so an item
dropped below unranked ones can only stay there if they are ranked too. Nothing
else is needed. `planRanking` in `ranking.ts` works out the ranks from the
project's items before anything is written, as a pure function, so it can be tried
against thousands of random projects. Dropped between ranked cards that is one
file, and at the end of To Do in the same project 42 the first time, then one.

**One side only.** Closed items always follow open ones, so a place among the open
ones never needs a closed one ranked, nor the other way round. A closed item
dropped below unranked closed ones does need those: about 200 files for the very
end of Done in that project, once.

**A neighbour on the other side** can't be next to the item yet, but an agent may
place an item after a closed one and then close it. The first version dropped such
a neighbour and put the item at the nearest end, so closing it left it in the wrong
place, where the old code had it right. Found in review. The item now gets the rank
next to that neighbour, and the listing on its own side shows it wherever that
falls, rather than writing more files for a place it is about to leave. With a
neighbour named on each side, the one on its own side decides, since a caller who
says "before 6" should not find the item below 6.

**`updated` stays on items nobody moved.** It is what lists of recent work sort
by, and a rank given in passing is not work on the item. The cost is that the same
`updated` no longer means the same file, which `EMBED.md` says. The desktop's item
panel read history again only when `updated` changed, so it missed a rank line until
it was reopened. It now goes by `rank` as well (TV-124). A change made by another
process whose commit lands after the app has read the log is looked for afterwards
(TV-126, in its own section below). The Jira push goes by a hash of the fields it sends, and `rank` is not one, so neither half
of this reaches it.

**When a gap closes,** the few ranked items after the drop are spread out, not the
project. The run is the shortest that leaves 32 between ranks. Because it is the
shortest, its ranks only go up, so writing the last one first never puts two items
in the wrong order, even if a write fails halfway. Ranks near 2^53, which only a
hand edit makes, still renumber every ranked item, and there a failure partway can
leave some out of order.

**Considered and not done.** Ranking new items when they are created would have
made every drag cheap, but an older build creates them without one, and it would
write a rank on items in projects nobody orders by hand. Ranking only the moved
item's status column would write a few files fewer, but an item in another column
would then change place in the project's order without being touched.

**What an older build does.** The ranks are the same integers in the same field,
so it reads them alike. When it moves an item itself it still rewrites the project
and every `updated`, so the gain is full only once every program that ranks in a
vault has this.

**Tests.** `ranking.test.ts`: each rule, and seeded random projects compared with
taking the item out and putting it back in, after every single write.
`ranking-writes.test.ts`: which files change and that the rest are the same bytes,
`updated`, commits, a write that fails partway, and the Jira plan.
`concurrent-writes.test.ts`: another process's items.

## A write never replaces an unread file ✅ built

TV-127. A write re-reads its item under the lock, and used to pass over a file it
could not open or parse. It went on from the older copy in memory, replaced the
file with that and reported success. A hand edit saved with broken YAML after the
last load was lost this way, in v0.13.1 as well. v0.14.0 added a second way in:
it keeps the loaded items when `items/` cannot be listed.

**Refuse the write, not the read.** The older copy is fine for what a write only
looks at, such as a neighbour's rank, so it stays in the index and the files that
failed are noted beside it. `itemToWrite` refuses by that note, and
`writeAndIndex` checks it again for a caller that forgot. Refusing for every
unread file among the keys would have been simpler, but `moveItem` passes the
whole project, so one broken file would have stopped all ordering in it.

**A file that is another item's is not "unreadable" (TV-131).** With ACME-9's text
in ACME-1.md and ACME-1 in a copy, trashing ACME-1 took ACME-9's file, because the
whole-folder read noted only files that failed. It now notes these too, and each
refusal says which of the two is wrong, since "try again if another program has the
file open" is no help for one. The refusals for several files no longer say to
rename them: a second file for a key still has the key under any name.

**No advice to rename a file onto a name that is taken.** Following it replaces the
other file without a word, and the text that is lost was in no commit if someone
had just edited it. `inTheWay` is asked before any message says "rename it to".
A refused delete says to move the wrong file out first, not to rename it, since two
files with each other's keys cannot both be renamed in place.

**One that never loaded** is still refused as a target, neighbour or parent. Its
name is all there is to say it is an item. The error names the file rather than
calling the key unknown.

## The window shows the vault that is open, and writes go to the one shown ✅ built and driven

TV-128 and TV-129. The window kept one reply out of several by order of arrival,
so a save finishing during a switch could make it drop the new vault's snapshot.
It went on showing the old vault while main had the new one open, and since two
vaults often share keys, the next comment went to the other vault's item. An
unsent comment also stayed in its box when the panel moved to another item or
another vault.

**Main decides, not the window.** Each call that touches a vault carries the root
of the vault on screen (`VaultApi.forVault`), and main refuses it, with the code
`other-vault`, if another one is open. The check runs in the same tick as the
call to the service, which ties a write to the vault open at that moment. Getting
the window to agree with main faster would only have made the gap smaller. In the
renderer `window.vault` has no such call in its type, so an unbound one does not
typecheck. `forVault` is optional and the old calls still work, because
SessionsAI has the same contract.

**The higher `opening` wins** (`adopt-snapshot.ts`), not the last to arrive and
not the path, since a vault can be left and come back to.

**A switch starts the window afresh.** `Workspace` is keyed by the vault's root,
so what is in it cannot be carried over by forgetting to reset it. The user chose
to keep only the tab. A switch and a Jira push refuse to overlap.

**A vault that cannot be read gives way to the old one** (`vault-switch.ts`). If
that cannot be read either, the window has nothing open and says so.

**Unsaved text lives outside the panel** (`drafts.ts`), by vault, item and kind,
until the app closes. ✕ and Escape still discard it. The rule that a click on
another card is refused while a comment is unsent stayed, since the user chose it,
though the text would no longer be lost.

## One call finds the items behind many links ✅ built

TV-96. Shipping SessionsAI 0.5.0 meant finding the items behind 152 PRs.
`linkTarget` takes one value a call and the rows carry no links, so the
release-manager searched the item files by hand.

**A new argument, not a wider `linkTarget`.** `linkTargets` takes 1 to 500
targets and finds the items with a link matching any of them. Had `linkTarget`
taken a string or a list, a list sent by mistake as one JSON string would have been
a valid target that finds nothing. As `linkTargets` it is a type error. An empty
list, a blank entry, too many entries, and both arguments at once are refused in
core's `ItemFilter`, since hosts pass their filter straight through.

**What found nothing is the point.** Each row names its `matchedTargets`, and the
reply lists `unmatchedTargets`, because a PR with no item is what a release has to
find. That is worked out over every match, not the page. It respects the other
filters, so with `open: true` the PR of a done item is in it. The description says
so, or an agent would read it as "no item exists" and file a second one. URLs are
not normalised: `…/pull/12/files` does not exactly match `…/pull/12`.

**One rule for matching** (`link-filter.ts`). `listItems` decides with it and the
tool names links with it, so a row cannot name a link that did not match.

**Size.** 152 PR URLs from the agent vault gave 151 rows and 43,659 characters of
JSON with `limit: 500`, under the 50,000 Claude Code shows. The default `limit`
stayed 100, since `total` and `has_more` show there is more. Rows name the target
and not its label, which would have added several thousand characters. With
`linkTargets` the rows come last in the reply, so the cut `ok()` makes at 24,000
characters of text loses rows rather than `unmatchedTargets`.

**Tests.** `mcp-list-links.test.ts`, over stdio: two PRs and two items, a missing
one, two pages, a done item left out by `open`, each refusal, the old reply
unchanged without the argument, and a cut reply. `vault.test.ts`: labels, repeats,
substrings, the project filter, and the same refusals in core.

## A renamed project's old keys stay used ✅ built

TV-118. A rename moved the project's mark in `.counters.json` to the new key and
deleted it under the old one. A project created under the old key then issued
`SA-1` again, and every commit subject, link or note naming the old item came to
name the new one. A trashed `SA-2` could not be restored once there was a new one.

**The mark stays under both keys.** The file keeps its format, and a key with no
project was already possible, since a deleted project leaves one. So older builds
(v0.9.0 and v0.15.0 were tried) obey the mark and keep it when they write. A
nested form for retired keys would have been kept by them but not obeyed. A rename
by an older build still drops that project's mark.

**The rename refuses when the counters cannot be read.** Every other caller takes
an unread file for empty. A rename doing that would have written back a file with
two keys in it and lost every other project's mark. It reads before changing
anything, and again just before the write, and waits out a file held for a moment
both times. Creates and moves still have that weakness (TV-146).

**Not covered:** renaming onto a key whose later numbers another project used. A
rename keeps item numbers, so it cannot avoid them, and refusing would also have
blocked undoing a rename. A mark lost before this is not repaired either, as
nothing in the vault says what it was. `SCHEMA.md` gives the repair by hand.

**Tests.** `rename-keeps-spent-numbers.test.ts`.

## Agents read what changed on an item ✅ built

TV-97. A reviewer could not tell whether a line of an item had never been there or
had been overwritten: core read the vault's git log, but no MCP tool did.
`vault_get_history` is that tool, over `Vault.history()` and `item-changes.ts`.

**Three edits had no text to show,** so core was fixed first. A rewrite too large to
diff now carries both texts. A list that was missing on one side counts as empty, so
its first and last entries are named. And a patch holds the whole file: with 1,000
lines of context, any change to a file longer than that could come back as "too
large", since comments sit above the description. 100 commits to a file of about
4,000 lines pass the 32 MB a page may take. Such a page is read again with the 1,000
lines it had before, so it says less about its longest files instead of failing.

**The reply limits itself.** Claude Code shows the model the structured content, which
the server's own limit on text does not touch. A page stops at 20,000 characters, but
never inside a change, and an added comment is cut, since the item has all of it.
Nothing else is: an old description or a removed comment is nowhere else.

**No author.** It is the machine's git user, the same for every agent, and would be
taken for who made the change. **No filter by field** either: it would work after
paging, and give pages that are short or empty.

**Tests.** `mcp-history.test.ts` over real sessions, `item-changes.test.ts` for the
size rules, and the core fixes in `item-history.test.ts` and `history-failures.test.ts`.

## A write commits only the files it touched ✅ built

TV-95. Each commit began with `git add -A`, which takes everything uncommitted in
the repository. A hand edit to `PROTOCOL.md` was committed as "Update TV-9". A
vault inside another repository committed that repository's files, a `.env`
included, and a write during a conflicted merge committed the conflict markers.

**The write records what it touches; the caller does not list it.** The paths are
added where a file is changed, into a set that follows the write through its
calls (`Vault.recorded`). A new method that changes files the usual way cannot
forget one. `auto-commit.ts` then asks `git status` which of those paths changed
and gives exactly those to `git commit --only`, which leaves the rest of the
index as the user had it.

**The sweep was also a safety net, and only part of it could be kept.** A file
whose commit failed used to go into the next commit. Now the process remembers it
and commits it by itself later, and a write that fails partway commits what it did
at once. A process that is killed, or one that ran with git off, leaves a file
uncommitted for good, because git cannot tell it from a hand edit. A list of such
files kept in `.git` would have closed that gap, at the price of one more file
write in every vault write. The file itself is right, so the gap was accepted, and
TV-148 is to report it.

**A move is the exception, because its history could not be repaired later.** The
review found this. A move leaves two files, and a later write touches only the
new one. Committing that alone put the two halves in different commits, or left
the old one out for good, and an item's history is followed through a move by
finding both in one commit. It then began at the later write. So when a commit has
one half and git reports the other as uncommitted, it takes that too, matched by
`id` as the reader does. It works in both directions: after a failed commit, another
process with git off can move the item on, and then the first one holds only the
removal. It takes every uncommitted item file with that `id`, not the first one
found. Two items share an `id` once a file has been copied by hand, and picking
one here gave each of them the other's past. The reader tells them apart by key,
so it has to find them all.

**Items that share an `id` can still show each other's past,** when the commit
already has one half of each and so looks whole. Taking the rest whenever the
numbers of new and removed files differ was tried. It repaired a moved item whose
project was then renamed, but the hand-made copy lost its own past if it had the
original's number, which it keeps without that. So it was left out, and
`SCHEMA.md` names the limit.

**A git that did not start or was killed fails the commit.** Only one that exits
with 128, git's own code for a fatal error, is taken to have met a damaged file.
Any other code is not enough: on Windows, a git ended by another process exits
with 1. Otherwise one bad moment would commit half of a move, and the item's
history could not be put right later.

**Two commits still take the whole vault folder:** turning on history, which is a
snapshot, and the first commit in an empty repository. Without the second, someone
who ran `git init` by hand would have had none of the existing items in history.

**Waiting for `index.lock` is limited across writes, not only within one.** With
`git add -A`, losing the race for the lock went unnoticed, since the next commit
took the file. Now it is worth trying again. But most commits hold the vault's
write lock, and a lock file left by a git that died never clears. If each write
waited 3 seconds for it, a queue of them could pass the 30 seconds a writer waits
for its turn. So after one full wait, a process tries once per commit until one
works.

**A merge is checked for before anything is staged.** Git would refuse the commit
anyway, but only after the new files had been staged into the user's merge. A
revert is checked for as well: git makes the commit, but `git revert --continue`
no longer works after it.

**Tests.** `commit-only-touched.test.ts`. Its "every write leaves a clean vault
clean" runs every public write method and is what catches one that records
nothing. A new write method belongs in it.

## A stale status refuses the move ✅ built

TV-115. SessionsAI reads an item, shows its status, and moves it on a click. A
status an agent set in between was written over, even one set while the write
waited for the lock. Its own read just before the write narrowed that gap and
could not close it. `claim` already checked under the lock, but only for `todo`.

**The caller names the status it expects, and core compares under the lock.** A
revision number or the item's `updated` would have caught every change, and
refused a move because someone had commented. A status is what the person saw and
acted on.

**`moveItem` takes one for each named neighbour as well.** Measured on v0.15.0:
when the card above was closed after the caller's read, and only that card was
named, the item landed in the wrong place. Its own status was right all along.
There is one option per neighbour, since the cards above and below in project
order can be in different columns.

**An option core does not know is refused.** v0.15.0 ignored the third argument
without an error, so a caller could think it was protected. That cannot be fixed
in builds already out, but the next option added here will not have the problem.

**The error has a code,** where other refusals have only their message. An
embedder has to tell this one apart, to offer the choice again from the new
status, and it cannot use `instanceof`, because `host.cjs` exports no class.

**Not covered:** `updateItem` can set a status and does not check one, and the
desktop board does not pass one yet (TV-151).

**Tests.** `expected-status.test.ts` in core for the rules, and in host for the
gap itself: it holds the lock, lets the write reach it, and changes the status
then. `mcp-expected-status.test.ts` goes over stdio.

## A snapshot starts one git, not four ✅ built

TV-120. `gitStatus()` ran four git processes in turn for every snapshot, and an
edit in the app takes two: the reply, and the watcher's reload. Once a load read
only what had changed (TV-105), that was most of what an edit waited for.

**One question first, then only what its answer calls for.** One `rev-parse` gives
the repository's root, the vault's place in it, and the full hashes of the newest
commit and, since TV-141, its tree. `check-ignore` runs only for a vault inside a larger repository,
since git never ignores a root. `log -1` runs only for a hash not seen the time
before. `git --version` runs only when git gave no answer at all. So an unchanged
vault costs one process, and an edit three where it was eight.

**Only a commit is remembered, by its full hash.** Remembering git's version and the
root while the vault is open was the first idea. It saves no more, and it would
have missed a repository that was removed or replaced. The root, the ignore rules and
the newest commit's hash are asked for each time, so `git init`, a new ignore rule, an
amend or a reset show at the next snapshot. The hash is of `HEAD^{commit}`, because
plain `HEAD` gives one even when that commit is damaged, and what was remembered would
then hide it.

**Three rare changes are seen late, and that was accepted.** They leave the hash as it
is, so they show only after the next commit, or once the vault is opened again.
`git replace` can give the newest commit another subject or date. The length of a
short hash can change, by `core.abbrev` or as the repository grows; the old one still
names the same commit. And the newest commit's parent can go missing after it
was remembered: `log -1` would fail and report no last commit, but does not run, so
`HEAD^{commit}` shows only damage to that commit itself. Asking for the replace refs
and the short hash in the first read would catch the first two, still in one process,
but would make every snapshot's answer longer and harder to parse for cases a vault
is unlikely to meet.

**After its own commit it starts both reads at once.** The vault knows that a commit is
likely, and that only decides when the `log` starts. If what it read is not the hash
`rev-parse` gives, it is read again.

**A git that was killed is not an answer.** Only 128, git's own code for a fatal
error, means that there is no repository. After any other failure `--version` tells
whether git is there at all, and if so the question is put once more. Before, a
`rev-parse` that was killed made one snapshot say "not a repository".

**Considered and not done.** All four at once is as quick to wait for and starts as
many. Reading `.git` directly would miss worktrees, packed refs and a repository
that git refuses. Taking the last commit from the app's own would miss everyone
else's.

**Tests.** `git-status.test.ts` lets git log its own starts (`GIT_TRACE2_EVENT`) and
compares every answer with the four old commands. `git-processes.test.ts` in host
counts a whole edit.

## A repository git cannot read is a fault ✅ built

TV-141. `gitStatus()` took every error for a normal state. A repository that git
refuses (another owner, a bad config, no `HEAD`) was "not a repository", and one whose
newest commit could not be read was healthy without commits. The app offered **Turn on
history** for the first kind, and where `HEAD` was missing its `git init` worked: it
started a second history on another branch.

**One optional field.** `fault` says why, and is left out when there is nothing to say,
since SessionsAI embeds this result. `isRepo` stays false for a refused repository,
because there is no `repoRoot` to go with a true. `lastError` stays what the last
auto-commit said.

**One place decides.** `history()` already told "no repository" and "no commits yet"
from a failure (TV-114). `whyUnread()` is that decision, and both use it, so the
status and the History view cannot disagree. It also finds the branch whose ref is
lost, about which git says "does not have any commits yet". That costs a repository
without commits four processes a snapshot instead of two, until its first one.

**The newest commit's tree is asked for in the first read.** `git log` works without
it, so a status that relied on `log` never showed it, before TV-120 either, and the
next commit fails. A tree that the first read does not find is asked for once more by
`ls-tree`, for git's reason. An unchanged healthy vault still costs one process.

**The parents are not asked for.** A missing one makes `git log` fail, so a vault opened
in that state gets a fault, and one already open sees it late (above). Writes are still
committed then, and the fault goes at the next one while the history stays broken, so
asking at every snapshot would say little. For the same reason `healthy: false` with a
fault does not always mean that a write would not be committed, and the CLI says "may".

**Turning history on throws over a fault,** before it asks for a name or writes anything.
The rule is one: never `git init` over a repository that git refused to read. It also
refuses an empty `.git` folder and a `core.bare` one, which `git init` used to mend, as
guessing which are safe is how the second history came about. It is a throw rather than
a new `outcome`, because callers switch over those and already show an error's message.
It throws too when the repository is a larger one around a vault with no `.git` of its
own. `git init` would not touch that one, but it may hold the vault's history, and a new
repository would cut the vault off from it.

**A bare repository around the vault is not a fault.** With `project/.bare`, its
worktrees and the vault side by side, git says "this operation must be run in a work
tree" in the vault. Nothing is damaged, and git could not commit the vault there, so
it can have a repository of its own. The same message about the vault's own `.git` is a
wrong `core.bare`, and stays a fault.

**The first commit can land during a status.** `git log` says there are no commits, the
commit is made, and then the branch's log is there, just as when a ref is lost. So
before a branch counts as lost, `HEAD^{commit}` is asked for once more, and if it is
there the read is done again. `history()` had the same gap.

**The ignore rules are asked about by the folder's path in the repository,** as
`:(top)path`. By its path on disk, git calls a vault opened through a junction "outside
repository", which read as "not ignored". `check-ignore .` was not the answer: with
`v/*` and `!v/items` it says "ignored" of a vault whose items are committed. The short
form `:/` fails for folders named `-dash`, `#h` or `!bang`. `GIT_LITERAL_PATHSPECS` and
the three like it are left out of that command's environment, since `check-ignore` fails
with any of them.

**A git that was killed is asked again,** as in TV-120, and is a fault only when that
fails too.

**Not seen.** A vault without its own `.git`, inside a larger repository whose `HEAD` is
missing, still reads as "not a repository", as in `history()`: git says the same for
both. Damage below the top folder of the newest commit shows only when a write or a
history read meets it. A corrupt `.git/index`, and a branch ref that names a tree
instead of a commit, read as healthy. On Windows a `check-ignore` that another process ended exits as
if it had said "not ignored".

**Two new branches read as lost.** `history()` has had this since TV-114, both are rare,
and the first commit clears it. One is made by `git checkout -l --orphan` with
`core.logAllRefUpdates=false`, which starts an empty log. The other is an orphan branch
on Windows whose name differs only in case from one that is in `packed-refs`, as the
other's log file is found under both names.

**Tests.** `git-status-faults.test.ts` damages a repository in each of these ways, looks
at it from an open vault and a reopened one, and mends it. The process counts and the
killed gits are in `git-status.test.ts`.

## A late commit reaches the history on screen ✅ built

TV-126. Another process writes its files first and commits them afterwards. The app
reloads on the files, and nothing watches `.git`, so when the log was read before the
commit was in it, nothing asked again. The History view missed it because the
snapshot's `lastCommit` stayed old. The item panel missed it even when a later
snapshot had the commit, since it read only when the item itself changed. On a quiet
machine about 1 change in 30 was behind, and with other git work running 18 in 30.

**Two looks after each change, and only with a history on screen.** `useVault` asks
for the newest entry in the log 1 s and 4 s after the last change from disk, or after a
history is opened, and fetches a snapshot only if that entry is a commit it does not
have. A look is one git process. Core gives up on a held `index.lock` 3 s after it wrote,
so there is little left to find after 4 s, and an unchanged vault costs nothing. The
second look runs even when the first found a commit: creating an item, adding a note
and copying an attachment do not take the write lock, so two of those can both be late.

**Nothing cheap says that a commit is still to come.** A hand edit and a write with
git off look the same on disk as one about to be committed. Nor does a new
`lastCommit` say that all is in: of a comment and a status in quick succession, the
first can be committed and the second not. So the looks do not try to tell.

**An item's history is read once more after each change to it,** at the next new
commit, whoever made it. Reading at every commit would be simpler, but it is the
dearest read in the app, 0.5 to 1.8 s in a vault of 800 items. Once is enough, because
changes to one item take turns under the write lock, commit included. The rules are in
`late-commit.ts`, without React, so that they can be tested without a window.

**Only a commit that is new to the History view's list voids its pages.** It used to void them
for every new `lastCommit`, and a look can bring one that the list was read with: with
no history on screen nothing had looked, so the snapshot was old when the view opened.
Pages loaded in that first second were lost. Found in review. A head that is the first
entry now reads nothing. Another one, of a project the filter leaves out, say, reads the
first page again, and the pages stay until that shows another first entry.
`history-pages.ts` has these rules.

**In the window, not in the host.** One late `gitStatus()` after each reload in
`VaultService` would have made `lastCommit` right for every embedder. It would also have
cost a process or two for each change with nobody looking at a history, and only the
desktop's History view goes by `lastCommit`. It can be added if another embedder comes
to need it.

**Still missed:** a commit more than about 4 s after the last change, until the next
change on disk. So is a late commit whose change came with a git status that failed and
said there is no repository, since nothing looks then. And when some other commit lands
between a change and its own, the panel's one more read can go to that one. That takes a
writer that does not use the lock.

**Tests.** `late-commit.test.ts` and `history-pages.test.ts` for the rules.
`e2e/history-late-commit.e2e.mts` holds the commit back with `.git/index.lock`, and
counts the reads where there should be none.

## The shortcut repairs what `npm ci` takes away ✅ built and driven

The report was that the desktop shortcut "keeps getting deleted on rebuild". It
is not deleted. Its icon comes from `node_modules/electron/dist/electron.exe`,
which is also what it starts. `npm ci` deletes `node_modules`, and since
Electron 43 has no install script, nothing brings that file back until the
desktop build runs `ensure-electron`. After `npm ci` and a build of core alone, the launcher
stopped at its first check with a dialog naming two commands, and never reached
the part that offers to run commands for you.

**The launcher asks, and Yes runs the repair in a visible terminal.** The
argument against building behind a double-click was about silence, and it still
holds: nothing is built without a question first and a console to watch. The
other half of that argument, that `preview` owns the build-then-launch order, is
kept by never writing that order down here. The terminal runs the plain
`npm run build` and then runs `launch.vbs` again, so there is still one launch
line, and the update check still follows it.

**One command for every case.** Electron missing, the build missing and both
missing all run `npm install && npm run build`. The build is needed each time,
because it is what restores Electron. The install takes seconds when it has
nothing to do, and it covers a `node_modules` that is gone or incomplete, which
the launcher could otherwise only guess at.

**A postinstall that fetches Electron was refused.** It would have fixed the
cause, and made every worktree and every CI install unpack a 350 MB runtime that
most of them never start.

**Failure is the shape of the command line.** Every step is joined with `&&`
under `cmd /k`, ending in `exit`. A failed step skips the launch and the `exit`,
so the window stays with the error. Success closes it, because the app is then
the answer.

**The tests run the real script.** VBScript hoists functions and lets one take a
built-in's name, so `launch.test.mts` appends its own `MsgBox` and
`CreateObject` to an unmodified copy and runs that under `cscript`. The repair
command it captures is then run in a hidden `cmd` against a stand-in `npm`, once
working and once failing at each step, in a folder with a space and an `&` in its
name.

All three cases were driven through the real dialog and the real npm: Yes closed
its terminal and left the app running, 35 to 50 seconds later with Electron
already in the per-machine cache. The same command line was then run in a hidden
terminal with the desktop build broken on purpose: it stayed open and started
nothing. So did a broken core build, though there npm goes on to the other
workspaces first, so the error is above their output rather than last on the
screen.
