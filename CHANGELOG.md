# Changelog

All notable changes to the app, the `vault` CLI and the MCP server. They share
one version: the four packages are built and shipped together, and
`scripts/versions.mts` fails the test suite if their `package.json` files
disagree.

The format follows [Keep a Changelog](https://keepachangelog.com/). Until 1.0.0
the version is pre-1.0 semver: 1.0.0 is reserved for freezing the vault file
format (`SCHEMA.md`) and the MCP tool names and shapes.

## [0.16.0] - 2026-12-25

Agents can read what changed on an item, and find the items behind many links in
one call. A history that cannot be read now says so instead of looking empty.
The formatted description editor keeps the words of a nested list, and shows
what will be saved. A renamed project's old keys are not issued again. Nothing
in the vault's file format changes. Embedders: `getHistory` now rejects when the
read fails, so give it a `catch`. See `getHistory(query)` in `EMBED.md`, which
calls this version "the release after v0.15.0".

### Added

- **Agents can read what changed on an item.** The new MCP tool
  `vault_get_history` lists one item's changes from the vault's git history,
  newest first, with old and new values and the changed lines of the
  description. A page holds 20 changes unless you ask for more, 100 at most, and
  stops sooner once it is large. The text of an added comment is cut at 200
  characters. It does not say who made a change, since git records the same user
  for every agent. (#220)
- **`vault_list_items` finds the items behind many links in one call.** Pass 1
  to 500 link targets, such as every PR URL in a release, as `linkTargets`. Each
  row names the links that matched in `matchedTargets`, and `unmatchedTargets`
  lists the entries that found nothing. An entry is also there when another
  filter left its item out, so it does not mean that no item exists. Pass
  `linkMatch: "exact"` with PR URLs, and `limit: 500` with a long list. A server
  from 0.10.0 to 0.15.0 refuses the argument, and one before 0.10.0 ignores it
  and lists everything. (#219)
- **Embedders: `rules.cjs` can read and write a description for a formatted
  editor.** It gains `parseDescription`, `serializeDescription`,
  `isLosslessDescription`, `docFromBlocks` and `blocksFromDoc`, and
  `rules.d.cts` gains the types `Block`, `Inline` and `EditorNode`. The last two
  functions map to and from the document of a tiptap editor, which is not
  bundled. `EMBED.md` says how to open an editor without rewriting a description
  nobody changed. `rules.cjs` grows from about 13 KB to 24 KB. (#207)

### Changed

- **Embedders: `getHistory` rejects when the vault's history cannot be read.**
  It used to resolve with an empty page, which looked like an item with no
  history. The `VaultError` says why, in git's words. Make sure your call has a
  `catch`. An empty page now says in `noHistory` when there is no history to
  read: `"no-git"`, `"not-a-repo"` or `"no-commits"`. With an older `host.cjs`,
  an empty page can still be a failed read. (#216)
- **An item's history says more.** The app and `vault history` now also name the
  first entry added to a list and the last one removed, and say what changed in
  files of over 1,000 lines. A page with more than 32 MB of changes can still
  leave some of those out. For embedders, a description rewrite too large to
  compare line by line now has its old and new text in `body.before` and
  `body.after`. (#220)
- **The formatted editor's lists and quotes are as flat as the file.** A list
  item holds one paragraph and a quote holds only paragraphs, so what you see is
  what is saved. Tab and Shift+Tab in a list now move the focus, as elsewhere in
  the editor, instead of nesting an item or taking it out. A nested list that
  you paste becomes one flat list, and several paragraphs pasted into an item
  become an item each. (#215)
- **Renaming a project is refused while `.counters.json` cannot be read.** The
  error names the file and nothing is changed. Going ahead would have lost the
  other projects' last used numbers. Creating and moving items do not have this
  check yet. (#218)
- **Large vaults list and refresh faster.** Listing every item sorts the vault
  once, not once per 500 items, and the snapshot the app takes after each edit
  no longer sorts it twice more per project. In a synthetic vault of 2,000 items
  in four projects, that part went from 630 ms to 111 ms. (#222)
- **The MCP server writes load notices to its log.** A field this build does not
  know, or a write lock it could not get while loading, is a line on stderr.
  Tool results are unchanged. (#221)

### Fixed

- **A history that could not be read no longer looks empty.** The app's item
  panel and History view and `vault history` show git's reason, and
  `vault history` exits 1. When there is no history, the item panel and
  `vault history` say whether git is missing, the vault is not a repository, or
  nothing is committed yet. In the app, a failed read keeps the changes already
  on screen, and the History view has "Try again". The app's git
  status can still call a repository missing that git could not read. (#213, #216)
- **A project created again under an old key no longer starts at 1.** After a
  rename, the old key's numbers stay used, so an old commit or link that names
  `SA-1` cannot come to mean a new item. Limits:
  - A rename by an older build still forgets them, and numbers it already forgot
    are not restored. `SCHEMA.md` says how to put them back by hand.
  - Renaming onto a key that another project has used can still use a key twice.

  (#218)
- **A nested list in a description no longer loses words when it is saved.**
  Pressing Tab in a list item and saving used to drop that item's text, in
  comments too. (#211)
- **Opening a description and leaving it no longer changes the file.** Text such
  as `** bold** text`, which the formatted editor would write back differently,
  now opens in the markdown box. (#211)
- **Shift+Enter in the description of the New item dialog or the promote panel
  no longer switches to the markdown box and loses the caret.** Text you fix in
  the markdown box no longer switches back by itself either: press "source",
  then "rich". (#217)
- **A list item holding an unusual line separator no longer hangs the app or the
  MCP server.** With U+2028, U+2029 or a lone carriage return in it, which
  pasted text can bring in, reading the description never finished. This also
  covers the Jira export and push plan. (#208)
- **Embedders: a closed service no longer keeps the process running.** If the
  vault folder was deleted just as `close()` ran, the file watcher could start
  again on a folder above it. The same goes for `stopWatching()`. (#212)
- **A write no longer fails because Windows is still removing the last write's
  lock.** It waits up to 5 seconds, where it used to give up after about 0.14
  with a bare `EPERM`. A vault folder that cannot be written to is still
  refused, and the error now names it. If a lock was left in that folder, the
  refusal can take up to 20 seconds. (#214)
- **Restoring a project no longer replaces a project file that cannot be read.**
  The restore is refused with nothing changed, and the error names the file. The
  same goes for a file that declares another key. (#206)
- **The MCP server keeps running when its client closes the error stream.** The
  next line it wrote there used to be able to end it. (#221)
- **Embedders: `EMBED.md` says that `opening` belongs to one `VaultService`.**
  Each new service starts at 1 again, so compare the number only among snapshots
  of the same service. (#209)

## [0.15.0] - 2026-12-24

Changes stay with the vault they were made for: the desktop app shows the open
vault after a switch and refuses a change meant for another one, and a queued
write no longer lands in the next vault. An item whose file cannot be read is
no longer overwritten. Moving one card no longer rewrites its whole project.
Nothing in the vault's file format changes. Embedders: see "Snapshots and
changes" and "Opening another vault" in `EMBED.md`, which calls this version
"the release after v0.14.0".

### Added

- **Embedders: `opening` on a snapshot says which vault it is of.** It goes up
  each time the service opens a vault, the same folder again included. Drop a
  snapshot whose number is lower than the last one you showed: a `changed`
  event for the last vault can still arrive after the next has taken over. It
  is optional in the type, and an older `host.cjs` does not send it. (#203)
- **Hosts of the desktop UI: `forVault` and `code: "other-vault"` on
  `VaultApi`.** `forVault(root)` returns the calls that touch a vault, each
  refused with that code while another vault is open. Both are optional, so an
  existing implementation still compiles and works. Without `forVault`, the
  UI's calls go to whichever vault is open, so provide it if your host can open
  another vault while the UI is up. The comments in
  `apps/desktop/src/shared/api.ts` say how. (#204)

### Changed

- **Moving an item writes only what its new place needs.** One move used to
  rewrite the whole project whenever any item in it had no rank, which new
  items never have. In a synthetic project of 526 items, a move between two
  ranked cards now writes 1 file instead of 525. Some moves write more:
  - A move below items without a rank ranks those too. The first move to the
    end of To Do there wrote 42 files, and the first to the end of Done 210.
  - Where no whole number is left between two ranks, the few ranked items after
    that place are spread out.
  - Ranks near 2^53, which only a hand edit makes, are still all renumbered.

  An older build that moves an item still rewrites the project. A closed item
  without a rank that is reopened goes to its key's place among the others
  without one. (#200)
- **The same `updated` no longer means the same item.** Only the item you move
  gets a new `updated`. Others can be given a `rank` by that move and keep
  theirs. (#200)
- **`vault_move_item` refuses neighbours named in the wrong order before
  anything is written.** An item placed next to one on the other side, open or
  closed, takes that place once its status changes to match. With one neighbour
  on each side, the item goes next to the one on its own side. (#200)
- **Switching vaults in the desktop app keeps only the current tab.** The open
  item closes, the filters and "Hide closed" reset, and ticked rows and the Undo
  offer stay behind. Nothing can be typed or clicked while a vault is opening. A
  switch is refused during a Jira push, and a push during a switch. (#204)

### Fixed

- **After a vault switch, the desktop app shows the vault that is open.** A save
  or a change on disk during the switch could leave the old vault on screen, and
  a comment posted there went to the new vault's item with the same key. A
  change meant for another vault than the open one is now refused with a
  message. If the chosen vault cannot be read, the app goes back to the old one
  and says so. If neither can be read, it shows "No vault open" with the reason.
  (#204)
- **Unsent text stays with its own item and vault.** An unsent comment used to
  stay in the box when the panel moved to another item or vault, and could be
  posted there. It is now back in its box when you return to its item, until the
  app closes, and a notice says so after a switch. The link form, the Scratch
  boxes and an open edit of a note work the same way. A description whose save
  was refused is shown under the field, with "Save it now" and "Discard".
  Limits:
  - ✕ and Escape still discard an unsent comment.
  - "Save it now" replaces the description even if it has changed since.
  - Changes typed over the prefilled promote form are lost on a switch. The note
    itself stays.
  - If a switch lands while a pasted list is being split into notes, the box
    keeps the whole list, so splitting it again adds some notes twice.

  (#204)
- **A queued write goes to the vault that was open when it was called.** With
  `VaultService`, a write still waiting when another vault was opened ran in
  that one, on the item with the same key. The same now holds for `listTrash`,
  `listScratch`, `listTrashedScratch` and `prime`. `snapshot()`, `reload()` and
  `refresh()` are still of the vault open when their turn comes. After reopening
  the same folder, `read()` has a write once it has resolved. With an older
  `host.cjs`, wait for writes to finish before `open()`, and start none until it
  resolves. (#203)
- **A write to an item whose file cannot be read is refused.** If the file was
  broken by a hand edit after the last load, say, the write replaced it with the
  copy in memory and reported success. Now the file stays as it is, and the
  error names it and the reason. This covers the app, the CLI, the MCP server
  and embedders. A bulk update skips such an item with the reason and writes the
  rest, and a comment on several items adds none. Restoring an item from the
  trash over such a file is refused too. Restoring a project over a project file
  that cannot be read is not covered yet. (#202)
- **Moving an item to another project, or deleting a project, no longer leaves
  an unreadable item behind without a word.** A move is refused while a file
  that cannot be read could be a child of a moving item. A project delete is
  refused while the project has such a file. Both, and a project rename, are
  also refused for a second file for one of their items. The error names the
  files, at most ten. Files that do not stop it but may still name an old key,
  or may have been in the deleted project, are named in the result: as
  `passedOver` in the MCP tools, and as a note in the CLI. Trashing an item and
  hiding a project do not have this check yet. (#199)
- **A project move or rename keeps a file edited by hand while it runs.** The
  edit is kept, the rest is undone, and the error says to try again. An edit
  made in the moment between reading a file and replacing it can still be lost.
  (#199)
- **An open item's history shows a rank it was just given, and no longer blanks
  while it is read again.** A change from another process, such as an agent, can
  still be missing if its commit lands after the app reads the history. It shows
  once the item changes again or is reopened. (#201)

## [0.14.0] - 2026-12-24

An edit in a large vault shows sooner, because the vault is no longer read from
scratch each time. An item's history lists that item's own changes, page by
page. A vault can hand agents its own rules through a new MCP tool, and
embedders get `VaultService.refresh`. Nothing in the vault's file format
changes. Embedders: items are now shared between snapshots, and `changed` can
arrive at new times. See the entries under Changed, and "Snapshots and changes"
in `EMBED.md`, which calls this version "the release after v0.13.1".

### Added

- **`vault_get_protocol`, the vault's own rules for agents.** A vault can keep
  rules for agents in a `PROTOCOL.md` at its top. This read-only MCP tool
  returns its exact text, uncut. With no such file, or an empty one, it says
  the vault sets no rules; a file that cannot be read as UTF-8 is an error with
  the reason. When the file has text as the server starts, or is there but
  cannot be read, the server's instructions also give its full path. A vault
  without one gets the same instructions as before. A server already running
  has to be restarted. (#194)
- **`VaultService.refresh` for embedders.** `refresh()` brings the vault in
  memory up to date with the disk and does nothing else, for a check just
  before a write. `snapshot()` does that too, but also runs four `git`
  commands. It resolves to `{ items, projects, errors, notices }` (the exported
  type `RefreshResult`) and sends no `changed` event itself. Most problems come
  back in `errors` rather than as a rejection, so look there before taking a
  missing item for a deleted one. For an older `host.cjs`, check
  `typeof service.refresh === "function"` and fall back to `snapshot()`. (#196)

### Changed

- **Only changed files are read again.** Loading a vault checks each file's
  inode, size and times, and reads the ones that differ from its last load. A
  file changed in the last 3 seconds, or on a Windows network path, is always
  read. In a synthetic vault of 600 items, an edit in the app took about 0.7 s
  to show instead of about 1.9 s on the same busy machine. What is left is
  mostly `git`. This covers the app, the MCP server and embedders. Writes still
  start from the files on disk, read under the write lock. Refresh in the app,
  and `VaultService.reload()`, read every file. (#197)
- **Opening a vault loads it once, and so does each change on disk.** Both used
  to load it twice. While one reload waits its turn, further changes no longer
  queue more of them, which every write had to wait behind. (#196, #197)
- **Embedders: treat everything in a snapshot as read-only.** An item whose
  file has not changed is now the same object in one snapshot as in the last,
  and the one `read(fn)` gives. Changing one in place would show in later
  snapshots until its file changes. The `items` array itself is new each time.
  (#197)
- **Embedders: `changed` can follow `open()` and `init()`, and one event can
  carry several changes.** Both return before the watcher is ready. Once it is,
  the service looks again, and sends one `changed` if anything differs from
  what the host was given. Subscribe before you open. Changes close together
  share one event, so compare snapshots rather than counting events. If
  `open()` rejects while making its snapshot, the vault is open, as before, and
  is now watched too. (#196, #197)

### Fixed

- **An item's history lists its own changes, and pages through them.** The
  item view, `vault history <KEY>` and `VaultService.getHistory({ key })`
  could list the changes of an item it was copied from, repeat changes from
  page to page, or stop at a re-key that rewrote most of the file. Core now
  follows the item by its `id`, through re-keys, moves, the trash and
  restores. `offset` and `hasMore` are right for one item, an item in the
  trash has `trashed` as its newest entry, and a key the item no longer has
  gives `renamed` with the new key instead of `deleted`. No type or signature
  changes.

  A page can take longer: mostly 0.4 to 0.9 s in a test vault of 9,000
  commits, against 0.1 to 0.6 s before. Limits, all in vaults with merged
  branches or hand-made commits:
  - Changes made on one branch while another re-keyed, moved, or trashed and
    restored the item are left out once the two are merged.
  - If one hand-made commit both re-keyed an item and put another at its old
    key, the item's history starts at that commit.
  - Another item's changes can still be listed where a hand-made commit put
    that item in the file, or a merge edited the `id` or put the item at a key
    or folder path the other one also had.

  (#195)
- **History works in a vault inside a larger git repository.** Every change
  there came back without its item, fields or description. The git settings
  `diff.noprefix`, `diff.srcPrefix` and `diff.dstPrefix` did the same to any
  vault. (#195)
- **Renaming a project no longer leaves an unreadable item behind.** An item
  file that could not be read or parsed stayed under the old key, in a project
  that no longer existed, with no warning. The rename is now refused before
  anything changes, and the error names the files (at most ten, then "and N
  more") and why. A file whose name and declared key differ, such as a sync
  client's conflict copy named for the project, also stops it. (#193)
- **A change made while a vault is opening is no longer missed.** One made
  before the watcher was ready stayed unseen until the next change. (#197)
- **A folder that cannot be listed is no longer taken for an empty one.** If
  `items/` or `projects/` exists but cannot be read, `errors` says so and what
  was loaded stays, where every item used to look deleted. A write that has to
  re-read the whole folder is refused. (#197)

## [0.13.1] - 2026-12-21

The desktop app now receives every item in the vault, and so does an embedder
such as SessionsAI once it takes this build. Before this, a vault with more
than 500 items lost the rest from view, with no warning. A project rename, or
a move of items to another project, that fails partway is now undone. No MCP
tool's name or inputs, and nothing in the `VaultService` API, changes.

### Fixed

- **Every item reaches the desktop app and embedders, not only the first
  500.** `VaultService.snapshot()` returned at most 500 items, so in a larger
  vault the app and SessionsAI were missing every item past the 500th, with no
  warning. No item was lost on disk, and the MCP server's and CLI's listings
  reported the full total all along. The snapshot's shape and order are
  unchanged, but `items` can now hold more than 500, so in a large vault it is
  bigger and takes somewhat longer to produce. (#191)
- **`vault_plan_jira_push` plans every matching item.** It had the same fault,
  and planned from the first 500 matches without saying it had left any out.
  The CLI's Jira commands already read them all. (#191)
- **A project rename or move that fails partway is undone.** A failure such as
  Windows refusing to rename an attachment folder that is in use could leave
  the same items under both the old and the new keys, and the next write
  committed that. The vault's files are now put back as they were and nothing
  is committed; after a failed move, the numbers it had reserved in the target
  project are skipped. If something cannot be put back either, the error names
  each path left and what that means. A process killed partway still undoes
  nothing. (#190)
- **A project file that declares another key is named in the refusal.**
  Creating a project, or renaming one, onto a key whose file declares a
  different key said the project already existed, though no view showed it. The
  message now names the file and the key it declares. (#190)
- **A load no longer hides an unexpected error.** When writes in the same
  process keep overlapping a `load()`, it finishes by re-reading what they
  changed, under the write lock. If that re-read failed for an unexpected
  reason, the error was swallowed. Now the load fails with it, so an MCP tool
  call reports it. Only an MCP client sending calls in parallel could hit this.
  If the lock stays taken for the whole wait, or permissions forbid creating
  it, the load still succeeds, and `load()` now returns a notice of what may be
  out of date. Nothing shows that notice to a user yet. (#187)
- **A write's lock heartbeat ends before the write does.** The timer that keeps
  `.write-lock/` fresh could still have an update running just after a write,
  or `VaultService.close()`, finished. Both now wait for it. (#187)

## [0.13.0] - 2026-12-17

The write lock now covers every write, including projects, scratch notes,
deletes and re-keys, and rides out Windows' momentary permission errors.
Embedders get `VaultService.getDependencies` and `VaultService.close`, and the
embed bundles are about 360 KB smaller each. The desktop app's renderer runs
under a stricter content security policy. As with 0.12.0, the lock protects
only processes on 0.12.0 or later.

### Added

- **`VaultService.getDependencies` for embedders.** `getDependencies(key)` in
  `host.cjs` returns the same `dependencies` and `dependents` that
  `vault_get_item` gives: each `dependsOn` key with its status and summary, or
  `missing: true`, and the keys of the items that depend on this one. An
  unknown key throws `VaultError`, as the tool refuses it. It does not reload
  first, so a caller that needs a current answer awaits `snapshot()` or
  `reload()` before it. Core exports the shared function as `itemDependencies`
  with the types `DependencyRow` and `ItemDependencies`, which `host.d.cts`
  also carries. An embedder that may load an older `host.cjs` should check
  `typeof service.getDependencies === "function"` (`EMBED.md`). (#175)
- **`VaultService.close` for embedders.** `close()` stops the watcher, lets
  work already queued finish, waits for any git command the service started
  (a watcher reload, `getHistory`), and then refuses every later call with a
  `VaultError`. It never rejects, a second call returns the same promise, and
  a closed service stays closed. Calling it at shutdown means no git process is
  left running in the vault folder, which on Windows otherwise keeps the
  folder from being removed. `stopWatching()` stays, for pausing. For an older
  `host.cjs`, `EMBED.md` gives a fallback. (#182)

### Changed

- **The write lock covers every write.** Project edits, hiding, reordering and
  restoring projects, scratch note edits, removals and promotions, deleting
  and restoring items, and moving items or renaming a project now take
  `.write-lock/` and re-read what they change from disk, as item edits have
  since 0.12.0. Before this, a process loaded before another one's write could
  put the old state back: a project edit could drop another process's
  description, a re-key could leave links pointing at the old key, and a
  removed scratch note could reappear. Creating a project is covered too (see
  Fixed). (#173)
- **Smaller embed bundles.** `host.cjs` and `mcp-server.cjs` now carry only
  zod's English locale, which is all core uses. That takes about 364 KB out of
  each: `host.cjs` goes from about 1.27 MB in 0.12.0 to 921 KB, and
  `mcp-server.cjs` from about 1.91 MB to 1.56 MB. Error messages are
  unchanged. The build fails if any other zod locale reaches a bundle. (#172)
- **Stricter renderer security policy in the app.** The renderer's content
  security policy no longer allows inline styles (`style-src 'self'`). The
  editor's base styles now load from the app's stylesheet, so typing runs of
  spaces in a description or comment still keeps them. zod runs in its
  no-eval mode in the renderer, so the policy raises no violation reports.
  (#177, #181)

### Fixed

- **Two processes can no longer create the same project.** `createProject`
  checks for the key under the write lock and claims the project file with an
  exclusive create, so a project another process created since this one
  loaded is refused with `Project X already exists` instead of being silently
  replaced. A project file that fails to parse is refused too, and the message
  names it. (#174)
- **Renaming a project never overwrites a file at the new key.** The rename
  claims the new project file before it moves any item, so a file in the way,
  even one that does not parse, is refused with nothing moved. (#183)
- **A `load()` no longer undoes a write running in the same process.** A load
  whose read overlapped a write could swap an older index back in, so a move
  to another project could leave another process's new link pointing at the
  old key. Every `load()`, and so every MCP tool, now waits for that process's
  writes in flight before it reads. Only an MCP client sending calls in
  parallel could hit this. (#178)
- **The write lock rides out Windows permission errors.** A waiter no longer
  gives up after a few momentary EPERM or EACCES errors spread over a long
  wait, and a release that hits one no longer leaves the lock in place for
  every writer to wait out. If a holder cannot learn its lock's identity after
  taking it, release now leaves the lock to go stale rather than risk removing
  another process's lock. (#171, #176)
- **Writes on Windows wait longer for a reader to let go.** Replacing an item
  file now retries for about 750 ms instead of about 50 ms when Windows
  reports the file in use, as it does while another MCP server, the desktop
  app or git is reading it. A permissions failure that persists still
  surfaces in under a second. (#185)
- **Links in the item view open once, through the app's scheme check.** A url
  link row in the detail panel now goes through the same check as description
  links, so a `javascript:` or `file:` url row is refused on the error banner.
  Neither kind of link reaches a host's own link handler a second time.
  Middle-click is handled the same way. (#180)
- **Quitting the app waits for a write in flight.** The desktop app now closes
  its vault at quit, so a write or git command already running finishes
  first. A hung git cannot keep the app open: it quits after 5 seconds
  anyway. (#184)

## [0.12.0] - 2026-12-10

Writes from separate processes on one vault no longer revert each other: every
write to an existing item now takes a lock and re-reads the item from disk
first. The lock only protects processes running 0.12.0 or later; a 0.11.0 or
older build writing the same vault takes no lock. Embedders can also sign
comments written through `VaultService`, and `rules.cjs` carries the HANDOFF
rule.

### Added

- **`VaultService.addComment` takes an author.** `addComment(key, body,
  author?)` in `host.cjs` signs the comment with the given name instead of
  `"me"`. The name is trimmed; a blank one or one over 120 characters is
  refused and nothing is written. Leaving it out keeps `"me"`, so two-argument
  calls are unchanged. A `host.cjs` from 0.11.0 or earlier silently ignores
  the third argument, and `typeof` cannot tell, so an embedder should check
  the manifest's `version` first (`EMBED.md`, "Signing writes"). (#167)
- **`isHandoff` in `rules.cjs`.** The rule `vault_prime` uses to recognise a
  HANDOFF comment is now a core leaf, `todo-vault/handoff`, and is exported
  from `rules.cjs` and `rules.d.cts`. It takes any `{ body: string }`. An
  embedder that may load an older `rules.cjs` should check
  `typeof rules.isHandoff === "function"`. (#168)

### Changed

- **Cross-process write lock.** Every write to an existing item (edits,
  transitions, claims, ticks, comments, links, attachments and the manual
  ordering) now takes `.write-lock/` at the vault root, re-reads the items it
  changes from their files, writes, commits and releases. Before this, an MCP
  server, the desktop app or an embedded `VaultService` could write back a
  copy of an item read moments before another process changed it, undoing
  that change: a comment once put a just-claimed item back to `todo`. Now a
  write to one field never reverts another process's write to a different
  field, and `vault_claim` is a real check-and-set between processes. Two
  writes to the *same* field are still last-write-wins. The lock is an empty
  directory, which git never tracks, so no build commits it. A lock whose
  holder has died is broken after 15 seconds, and a writer that cannot get
  the lock in 30 seconds fails with an error naming it rather than writing
  unguarded. Creating, deleting, restoring and re-keying items, project files
  and scratch notes are not covered. This replaces `SCHEMA.md`'s "no
  lockfiles" rule; the item file format is unchanged. **Compatibility:** the
  lock only protects processes on 0.12.0 or later. A 0.11.0 or older app, MCP
  server or embed bundle takes no lock and does not re-read, so while one
  writes the same vault it can still revert fields; update every writer, and
  vendor a 0.12.0 bundle before relying on the lock. (#169)

## [0.11.0] - 2026-12-10

A host can now get `vault_prime`'s session-start view from `VaultService`, and
core validates with zod 4, which clears the last `npm audit` finding. Embedders
should read the zod 4 entry: the bundles are about twice as large.

### Added

- **`VaultService.prime` for embedders.** `prime({ project, agent, category?,
  readyLimit? })` in `host.cjs` returns what `vault_prime` gives an agent: the
  items it holds with their latest HANDOFF and the comments since, the ready
  set, items waiting on the user, review requests from other projects and the
  friction count. The rows and their order are `vault_prime`'s, but each row
  carries the whole `Item` and `Comment` rather than the tool's trimmed JSON.
  `readyLimit` defaults to 10 and has no cap of 100. It reloads the vault and
  writes nothing. `host.d.cts` adds the `prime` member and the types
  `AgentMatch`, `HeldItem`, `ReviewRequest`, `SessionStart` and
  `SessionStartOptions`. The change is additive: an embedder built against
  v0.10.0's types still compiles. An embedder that may load an older
  `host.cjs` should check `typeof service.prime === "function"` before
  calling it. (#165)

### Changed

- **Core validates with zod 4.** zod 3.25.76 is replaced by zod 4.6.7, which
  clears GHSA-mrhx-c7xc-m3w5 (memory exhaustion while validating oversized
  collections). Every file that loaded before still loads and is written back
  unchanged, and every MCP tool's schema in `tools/list` is the same apart from
  layout. MCP argument errors use zod 4's wording, e.g.
  `Invalid input: expected string, received undefined at key` where it was
  `Required at key`. They still name the field, and the unknown-argument
  message is unchanged. For embedders: the zod types inlined in `host.d.cts`
  and `rules.d.cts` are now zod 4's, so a consumer that writes its own zod
  schemas against them should use zod 4. The bundles grow, mostly from zod 4's
  locale files: `host.cjs` from about 617 KB to 1.26 MB, `mcp-server.cjs` from
  1.28 MB to 1.90 MB, `host.d.cts` from 144 KB to 315 KB and `rules.d.cts`
  from 99 KB to 274 KB. `rules.cjs` stays about 12 KB. (#164)
- **Security updates.** Electron 43.9.2 in the app, and MCP SDK 1.32.2 in the
  MCP server and `mcp-server.cjs`, with the fixed versions of their
  dependencies. `npm audit` reports no vulnerabilities. (#159)

### Fixed

- **Executable attachments no longer run.** Clicking an attachment with an
  executable extension (`.exe`, `.bat`, `.ps1`, `.lnk` and the rest of the
  file-link list) in the detail panel is refused with the same message a file
  link gets. Revealing it in its folder still works. (#157)
- **NTFS stream names are refused as executables.** `classifyOpen` (in core
  and `rules.cjs`) read `evil.exe::$DATA`, `evil.exe:$DATA` and
  `evil.exe:stream` as harmless, though opening them runs `evil.exe`. File
  links, folder links and attachments now refuse them. (#161)

## [0.10.0] - 2026-12-10

The first release that carries the embed bundles: the pieces of this repo that
SessionsAI pulls in and runs. The merged pull requests (#85 to #156) are the
detailed record; this entry groups them.

### Added

- **Embed bundles for SessionsAI.** `npm run build:embed` builds a self-contained
  folder (MCP server and host bundles, the host and rules types, and an
  `embed-manifest.json` naming the version and commit). CI builds and
  smoke-tests it on every pull request, and attaches it to a `v<version>` tag
  the user pushes. The embed's type files export `Item`, `Project`, `Comment`,
  `Link`, `Attachment`, `ScratchNote`, `Status`, `ItemType`, `Priority`,
  `Cadence`, `LinkType` and `SyncState` by name.
- **`@todo-vault/host`**, a fourth workspace holding `VaultService`, the vault
  service the desktop app and the embedded server both run on.
- **Scratch pad.** Notes in their own files, a sidebar section and a page, edit
  in place, a pasted list becoming several notes, promotion to an item from a
  side panel in one commit, drafting by Claude, and a live count on the More
  row. Claude can use the pad through MCP.
- **MCP and CLI.**
  - `vault_prime`: a session's held items, the ready set, items waiting on the
    user and review requests from other projects in one call.
  - `vault_ready`, `vault_claim`, `vault_relabel_link`, and many links or
    comments in one call.
  - Items are found by link target or label (`linkMatch` for exact matches),
    created in any status, and dependencies edited in place.
  - Labels are added and removed in place, `blocked-by` links become
    dependencies, and `list_items` can sort by the manual order.
  - Write tools return compact results and unknown tool arguments are
    refused.
  - The CLI refuses unknown flags and matches the MCP server.
- **Links.** A link's label can be changed in place, from the detail panel too,
  and an untyped remove refuses an ambiguous match. A link's identity is its
  type, target and label, so a second link to the same target under a
  different label is kept where it used to be dropped silently.
  `vault_link_item` reports `added`, and `vault_unlink_item` takes `label`.

### Changed

- Node 24 is the minimum.
- The rank form and link rules live in core, and the desktop app uses them.
  The board and the manual-order sort agree on the order of unranked items.
- The MCP server bundles to CommonJS without shims.
- Unknown item and nested frontmatter fields survive a rewrite by an older
  build, and `addLink` writes only known link fields.
- A role row in `vault_prime` drops the handoff body.
- A Jira push writes an item link's label in the description footer (`Related
  vault item (blocked-by): KEY`), visible in Jira and the CSV export.

### Fixed

- A dropped file without a path no longer creates a link.
- Removing a link in the desktop app clears only the row clicked.
- Opening a path refuses either reading of it, and `..` stops at a UNC share
  root.
- History separators read as text, and the error banner's Dismiss button is no
  longer hidden under the detail panel.
- `import-links` warns when nothing is committed.

## [0.9.0] - 2026-10-01

The first numbered release. Everything from the initial 0.1.0 scaffold up to
this point is summarised here rather than reconstructed version by version; the
merged pull requests (#1 to #82) are the detailed record.

### Added

- **Jira push.** The app pushes items to a Jira project and updates the ones that
  have changed since, from a push pane with a preview first. The Jira mapping,
  extra fields and people are set in the app, credentials are stored once, and
  Test connection proves the pair. A fake Jira backs the end-to-end tests.
  `vault jira discover` finds a project's field ids. Select, multi-select,
  version and component fields take a choice from Jira's own list.
- **Views.** A calendar beside the agenda (drag a chip to reschedule), board
  swimlanes by project, a type filter on the backlog and board, collapsible
  subtrees, and columns that hide when their filters leave them empty.
- **Editing.** Description and comment editors, a new child from the open item,
  a reporter and an assignee menu, clickable links, markdown descriptions, zoom,
  and a chosen light or dark theme with identity colours checked against both.
- **History.** A history view over the vault's git log, turned on from a button,
  showing what changed.
- **Links and attachments.** OneDrive-aware links that stay in OneDrive, and
  attachments that survive a reload mid-batch.
- **MCP server.** 29 tools, with server instructions, `vault_unlink_item`, and one
  failure shape for every tool.
- **Bulk work.** Bulk create from CSV that carries the whole item, bulk update,
  and recurring work completed with a tick.
- **Claude drafting.** In-app drafting of an item from a sentence, and capture
  that splits an ask into its deliverables.
- **Skills for this repo**, `vault-capture` and `vault-update`, plus the git
  workflow skills.
- **Getting it running.** `bootstrap.ps1` that finishes in one run, a numbered
  launcher menu, a launcher with no terminal, a desktop shortcut, a check for
  whether an update is due, and update and install options in the menu.
- **CI** that runs the test suite on every push.
- **Version.** The app reports its version over IPC (`app:version`) from
  `package.json`, for the sidebar title row. A test keeps the three
  `package.json` versions equal.

### Changed

- The window and page title is "ToDo Vault", from one constant.
- Dependencies are refreshed to their patches and `npm install` reports no
  vulnerabilities. Update installs from the lockfile.
- A move never overwrites a racing create, and two creates never share a key.

### Fixed

- A pasted, quoted vault path still resolves.
- The history panel hides again when asked.
- One launch opens one window.
