# Vault schema

This is the contract. The desktop app, the MCP server, the CLI, and any Claude
with filesystem access all rely on it. `src/schema.ts` is the executable version
and wins any disagreement with this document.

## Layout

```
vault/
├── projects/
│   ├── ACME.md              one file per project
│   └── OPS.md
├── items/
│   ├── ACME-1.md            one file per item, flat
│   └── ACME-2.md
├── attachments/
│   └── ACME-2/              files copied into the vault
│       └── target-schema.md
├── scratch/                 the scratch pad, one file per note
│   └── 7c1f…e2.md           named by the note's id
├── .trash/                  deleted, recoverable
│   ├── items/
│   │   └── ACME-9-2026-07-25T13-06-03-925Z.md
│   ├── projects/
│   │   └── OLD-2026-07-25T13-06-03-925Z.md
│   └── scratch/
│       └── 7c1f…e2-2026-10-01T14-02-11-123Z.md
├── jira-map.yaml            how this vault maps onto a Jira instance
├── PROTOCOL.md              optional: this vault's own rules for agents
├── .counters.json           highest number used per project key
└── .write-lock/             empty; exists only while a write holds it (see Concurrency)
```

`load()` reads `items/` and `projects/` and nothing else, so anything in
`.trash/` is invisible to every query without needing a flag to exclude it.

`PROTOCOL.md` is free UTF-8 text written by whoever runs the vault. Nothing here
ever writes it or parses it. When it has text, the MCP server's instructions give
its path, and `vault_get_protocol` returns its text as it is.

Items and projects are trashed into separate folders because a project trashed
alongside items would produce `.trash/ACME-2026-07-25T…md`, which reads as item
key "ACME-2026" to anything parsing those names.

Items are flat rather than nested under their epics, because in Jira everything
is an issue and `type` is what distinguishes them. A flat folder means
re-parenting a task is a one-line frontmatter edit rather than a file move, which
matters when two processes might be writing at once.

## Item file

YAML frontmatter, then the markdown body. The body **is** the description — no
separate `description` key. A file that has one is rejected, the same as any
other invalid file: it is reported in `load().errors` and left out of the
index, so no build rewrites it and the key's text is never dropped. The same
holds for a project file.

```markdown
---
id: 45ef97de-f280-4500-a5eb-406c75f37d5c
key: ACME-3
project: ACME
type: task
summary: Send the vendor SOW for legal review
status: in_progress
priority: medium
parent: ACME-1
category: Procurement
labels:
  - vendor
  - legal
dueDate: 2026-07-31
cadence: none
links:
  - type: outlook
    target: outlook:AAMkAGI2NDQyZjc5
    label: Vendor kickoff thread
sync:
  state: never
created: 2026-07-24T09:12:03.104Z
updated: 2026-07-24T11:40:55.812Z
---

Legal needs to review sections 4 and 7 before this goes out.
```

### Fields

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | Stable identity. Survives everything. Read as any 8-4-4-4-12 hex string; its version and variant bits are not checked (TV-70). |
| `key` | `PROJ-42` | Human-facing. Issued once, never reused, with two exceptions (see Re-keying). |
| `project` | `PROJ` | Must match the key prefix. |
| `type` | enum | `epic` `story` `task` `bug` `subtask` |
| `summary` | string ≤255 | Jira's name for the title. |
| `status` | enum | `todo` `in_progress` `in_review` `blocked` `done` `disregard` |
| `priority` | enum | `highest` `high` `medium` `low` `lowest` |
| `parent` | key | Epic link, or parent task for a subtask. |
| `category` | string | Your grouping. Becomes a label or custom field on push — `jira-map.yaml` decides which — and counts as drift either way. |
| `labels` | string[] | Passes straight through to Jira. |
| `components` | string[] | Passes straight through to Jira. |
| `assignee` | string | Who is doing it. Pushed to Jira's `assignee` as the account id `jira-map.yaml`'s `people` maps the name to; a name with no entry is pushed unassigned, with a warning, since Jira Cloud does not accept names. Filtered case-insensitively — spellings of one person fold together, so the app's assignee menu and `listItems` agree. |
| `reporter` | string | Who asked for it. Filtered case-insensitively, same rule as `assignee`. **Not pushed** — `buildPushPlan` maps `assignee` only, and `pushableFields` ignores this, so editing it does not count as drift. |
| `startDate` / `dueDate` | `YYYY-MM-DD` | `dueDate` is standard in Jira; `startDate` is a custom field. **`startDate` is written by the app** when an item enters `in_progress` — see below. |
| `estimate` | number | Story points or hours — `jira-map.yaml` decides which. Non-negative; `.inf` is read and kept, as it always was (TV-70). |
| `cadence` | enum | `daily` `weekly` `monthly` `quarterly` `none`. **Local only.** |
| `completions` | `YYYY-MM-DD`[] | Dates this recurring item was ticked off, sorted. **Local only.** See below. |
| `rank` | int | Manual sort position within the project. **Local only.** See below. Any non-negative integer, including ones above 2^53; the same holds for a project's `rank` and an attachment's `bytes` (TV-70). |
| `dependsOn` | key[] | Items that must be `done` or `disregard` before this one is ready to start. **Local only.** See "Dependencies and the ready set". |
| `links` | Link[] | See below. |
| `attachments` | Attachment[] | Paths relative to the vault root, always with forward slashes. |
| `comments` | Comment[] | Append-only running log. |
| `sync` | Sync | Jira relationship. See below. |
| `created` / `updated` | ISO 8601 | UTC with offset. Written as `2026-07-20T14:02:11.000Z`; read in any form zod 3's `datetime({ offset: true })` took: seconds and fraction optional, `Z` or `±HH:MM` / `±HHMM`. The same holds for every other timestamp below (TV-70). `updated` changes with every write except one: a `rank` an item is given because another item was moved. See "Ordering". |

Empty optional fields are omitted from the file entirely rather than written as
`null`, which keeps the files readable and the diffs small.

### Links

The mechanism for associating arbitrary content with an item.

| `type` | `target` is | Behaviour |
|---|---|---|
| `url` | a web address; also the right type for a cloud share link (OneDrive, SharePoint, Google Drive, Dropbox) | Passed through to Jira as a real link |
| `file` | absolute path | File stays where it is; the vault stores a pointer |
| `folder` | absolute path | Same, for directories |
| `item` | another item key | Validated; produces a backlink on the other item. Jira gets it in the description, with its label: `Related vault item (blocked-by): ACME-2` |
| `outlook` | deep link or entry id | Preserved as text; Jira gets it in the description |
| `note` | free text | Escape hatch |

A link is identified by `(type, target, label)`, with a missing label and an
empty one counting as the same. One item can therefore carry several links to
one target, under different types or under one type with different labels (an
item both `discovered-from` and `blocked-by` the same item). Adding an exact
repeat stores nothing, and `vault_link_item` counts it as skipped (`added: 0`
for a single link, and `added: false` in that link's entry of `results`). A
repeat within one `targets` batch is skipped the same way. A batch is checked
whole before it is written: one missing `item` target and none of it is stored.

Removal matches on target, and additionally on type and label when given. It
removes the one link those name: when they match more than one, the removal is
refused, the error lists what matched, and nothing is removed. The desktop ✕
passes the clicked row's type, target and label, so it removes that row alone.
`vault_unlink_item` always names a type; if several labels still match and it
names none, the error lists them. A call that names a type and a label removes
every entry with that identity, which only matters when a hand edit has left
two (one with no label and one with `label: ""`).
A link's label can be changed in place with `relabelLink` (`vault_relabel_link`),
which keeps its date, position and unknown fields; see "Extending it".

`listItems` finds items by their links: `linkTarget` and `linkLabel` are
case-insensitive substrings, and when both are given they must hold on the
same link. `linkMatch: "exact"` makes both compare the whole value instead
(trimmed, any case), so `PR #1` stops finding `PR #12` and `…/pull/12` stops
finding `…/pull/120`; without a link filter it is ignored. A blank or
whitespace-only `linkTarget` or `linkLabel` is refused rather than read as no
filter, because a caller that built it from a missing PR URL would otherwise
get the whole vault back. To find the item behind a PR, match the PR's URL
exactly (`linkTarget` with `linkMatch: "exact"`), not its `PR #N` label:
a vault can hold several repos' items, and their labels repeat, so `PR #116`
finds every repo's PR 116 while the URL names one. The filter decides per item, so an item with several
matching links (several labels on one PR, say) comes back once. This reads
links only and writes nothing, so it changes nothing an older build sees.

`linkTargets` is the same filter for a list of 1 to 500 targets: an item
matches when any of its links matches any entry. `linkMatch` applies to each
entry, and `linkLabel` must still hold on the same link as the target. The
result then has `unmatchedLinkTargets` as well, the entries that matched no
item on any page, as the caller wrote them. An entry whose item another filter
left out (`project`, `open`, `linkLabel`) is in it too, so it does not mean
that no item has the link. In `vault_list_items` the field is
`unmatchedTargets`, and each row gains `matchedTargets`, the targets of its
links that matched. An empty list, a blank entry, more than 500 entries, and
`linkTarget` together with `linkTargets` are refused.

A build from before labels counted towards identity reads these files
unchanged, but treats a second label on the same type and target as already
present and will not add one, and its typed removal takes every label at once.

`file` links versus attachments is a real decision, not a duplicate feature.
Attaching with `copy: true` brings the file into `attachments/<key>/` so it is
versioned with the item; `copy: false` records a `file` link instead. Copy small
documents you want kept alongside the task. Point at anything large, anything
living on a network share, or anything inside a synced cloud folder (OneDrive,
Dropbox, Google Drive) — copying a synced file makes a second copy that
immediately begins diverging from the one other people are editing.

For OneDrive and SharePoint that last sentence is now a rule rather than
advice. `VaultOptions.syncedRoots` lists folders whose contents must never be
copied, and `addAttachment` refuses `copy: true` from inside one, naming
`copy: false` as the way through. The option is **empty by default**, so the
CLI and the MCP server behave exactly as they always have; only the desktop app
fills it in, discovering the roots from the OneDrive environment variables and
`HKCU\Software\Microsoft\OneDrive\Accounts\*\UserFolder` at startup. That
asymmetry is deliberate — the roots are per-machine and Windows-shaped, so the
core takes them as input rather than going looking, and a vault opened on a
machine without OneDrive simply has no synced folders.

The desktop app softens the refusal in exactly one place. Dropping a file onto
the detail panel links it in place instead of failing, and says so, because a
drag carries no dialog in which to have chosen otherwise. The file picker's
"Copy in" button *was* an explicit choice, so there the refusal stands.

**There is no `onedrive` link type, on purpose.** `LinkSchema.type` is a zod
enum, and while an unknown top-level *field* survives a round-trip through an
older build (see **Extending it**), an unknown *enum value* does not: an older
app opening a vault that contains one fails to parse the whole item, which then
lands in `snapshot.errors` and disappears from every view. Running the desktop app and a globally-installed
MCP server at different versions is the normal state, so that is a live
data-visibility risk rather than a theoretical one. OneDrive links are stored as
`type: url` and recognised by their target — the app derives the "onedrive"
label in the link row from the URL, which is the only thing a separate type
would have bought.

Attachment paths are stored POSIX-style — `attachments/ACME-2/spec.pdf` — even
when written on Windows, so a vault stays readable wherever it is opened. Use
`Vault.resolveAttachment()` to turn one back into a native absolute path; it
accepts either separator, so vaults written by older builds still resolve.

Share URLs with `?e=`, `?d=`, or `guestaccess.aspx` are capability URLs —
possession is permission, subject to the share's audience — and a vault with
`--git` on and a remote commits them. Worth knowing before recording one, not a
reason to avoid `url` links.

### Ordering

There are two orders, and they answer different questions.

**Work order** is derived — unfinished first, then due date, then priority, then
key. It answers "what should I look at next", so it is right for a backlog and is
the default for `listItems`.

**Rank order** is manual: whatever you dragged. `rank` is a sparse integer, gaps
of ~1000, so moving one card among ranked ones rewrites one file. Items without
a rank sort after ranked ones, by key number, which puts a newly created item at
the end of its column rather than in the middle. Pass `sort: "rank"` to get it:
to `listItems`, to `vault list --sort rank`, or to the `vault_list_items` MCP tool.
Ranks are per project, so a rank listing that spans several projects groups
the items by project, in the order `listProjects()` returns, and orders each
group by rank; filter to one project to read a single column. The ready set
(`vault_ready`, `vault ready`) always uses work order.

Projects carry a `rank` of their own, for the order the project list is shown
in. `listProjects()` returns manual order where one has been set and
alphabetical by key otherwise, so a vault where nothing has been dragged reads
exactly as it did before ranks existed, and a newly created project appears at
the end rather than in the middle of a hand-arranged list. Set it with
`Vault.moveProject(key, { after, before })`.

Three operations sound similar and are not:

| | |
|---|---|
| `moveItem` | Reorder an item within its project |
| `moveProject` | Reorder the project list itself |
| `moveItemsToProject` | Move work from one project into another, re-keying it |

Item ranks are per project. Set them with `Vault.moveItem(key, { after, before })`
rather than by patching `rank` directly — it derives whichever neighbour you
leave out, so `{ before: "ACME-7" }` means *immediately* before ACME-7. Sparse
integers rather than fractional string keys: the numbers stay hand-editable, and
making room when a gap closes takes a few writes.

`moveItem` writes the moved item and only what its new place cannot be had
without (TV-116):

- **Dropped below items with no rank**, those get one too, in the order they
  already have. That is only the ones on the same side as the place, open or
  closed. Items further down keep having none.
- **Dropped where no whole number is left**, the next few ranked items are spread
  out to make room.
- **If ranks are too large to add to** (near 2^53, which only a hand edit makes),
  every ranked item in the project is numbered again. This is the one move that
  writes them all.

Closed items always come after open ones, so an open item can't sit next to a
closed one, nor the other way round. Naming such a neighbour still works: the item
gets the rank next to it, and takes that place once its status changes to match.
Until then it is listed among the items on its own side wherever that rank falls.
With both neighbours named and only one of them closed, the one on the item's own
side decides, so it lands beside that one at once. If `before` does not come after
`after`, the move is refused and nothing is written.

A caller can also say which status it expects the item and each named neighbour
to have, and the move is refused if one has another (see Concurrency).

In each case only the moved item gets a new `updated`. The others were not
worked on, so a new `rank` with an old `updated` is normal, and "same `updated`"
does not mean "same file". Builds up to 0.14.0 gave every item in the project a
rank and a new `updated` whenever one of them had no rank. The ranks they write
and the ones written now are read alike.

### Dependencies and the ready set

`dependsOn` lists the keys of items that have to close before this one can
start:

```yaml
dependsOn:
  - TV-23
  - TV-8
```

An empty list is not written, so an item without dependencies is byte for byte
what it was before the field existed. A key may name an item in any project.

**Checked on write.** `createItem` and `updateItem` (and so `vault_create_item`,
`vault_update_item`, `vault new` and `vault set`) refuse, writing nothing:

- a key that names no item in the vault;
- the item's own key;
- one of the item's ancestors (its parent, its parent's parent). The ancestor
  cannot close until this item does, so this item could never be ready.
  Re-parenting an item under something it depends on is refused for the same
  reason, and so is moving an item (into another project too) when something
  beneath it depends on one of the ancestors the move gives it;
- a key whose own dependencies lead back to this item. The error names the loop,
  e.g. `TV-5 -> TV-4 -> TV-5`.

Duplicates are folded. Only keys being added are checked for existence and
loops, so a key that already dangles does not block every later edit of the
list. `dependsOn` on an update replaces the list (`[]` clears it), and every
key in it must be shaped like a key. `addDependsOn` and `removeDependsOn` edit
it in place, by the same rules as `addLabels`/`removeLabels` (see
Concurrency). Only the keys in `addDependsOn` are checked, for shape as well
as the rules above; entries already on the item are carried as they are,
including one a hand edit left malformed (`acme-2`). `removeDependsOn` takes
any non-empty text, so such an entry is removed by its exact text.

**Tolerated on read.** A file is never rejected for what its `dependsOn` says.
An empty value reads as no keys, a single key written without a list
(`dependsOn: TV-8`) as a list of one, and any string is kept as written, even
one not shaped like a key. A number is kept as its text (and written back
quoted, `"7"`); a date-shaped value such as `2026-01-01` is already a string
to the YAML parser and is kept. Any other entry (a boolean, a mapping, a
nested list) is **dropped**: it is not in the list the item reads as, and the
next write of that item removes it from the file. A `dependsOn` value that is
itself a mapping or a boolean reads as no keys, and the next write removes the
field. A key that names no item (a hand edit such as a
lowercase key, a trashed item, or an older build's re-key; see below) counts
as **unmet**, never as met, and `vault doctor` reports it, along with any loop
left on disk and any dependency on the item's own ancestor.

**The ready set.** `Vault.isReady(item)`, `listItems({ ready: true })`,
`vault_ready`, `vault ready` and the `ready` part of `vault_prime` agree on it. An item is ready when all of these
hold:

- its status is `todo` and it has no assignee;
- every key in `dependsOn` names an item that is `done` or `disregard`;
- it is not an umbrella: not an epic, not an item with a child still open (the
  work is in the children), and not labelled `umbrella`. That label is reserved
  for a task or story that is one in practice, which neither structural rule
  catches;
- it is not recurring (`cadence` is `none`), since recurring work is ticked off,
  not claimed;
- its `startDate`, if it has one, is not after today.

Ready items come back in work order (above): due date, then priority, then key.
The ready set never reads `rank`, so `moveItem` does not change it.

`dependsOn` is not in `pushableFields`, so a dependency added to a pushed item
does not mark it drifted. Nothing of it reaches Jira.

Items whose `dependsOn` names an item are listed in that item's backlinks, and
`Vault.dependents(key)` returns them alone.

**What an older build does with it.** Checked against the build before the field
(`fdc3afd`):

- It loads the item, lists it, and reports `dependsOn` as a field it does not
  know (a `vault doctor` notice). Every write it makes (update, transition,
  comment, link, label edits) writes the list back unchanged, as for any unknown
  field (see Extending it).
- When it rewrites an item it moves `dependsOn` to the end of the frontmatter,
  after the fields it knows, and the next write by a current build moves it
  back after `rank`. The value is unchanged; the cost is a one-line reorder in
  the file's diff each time the two builds take turns.
- It does not check dependencies when it re-parents an item, so it can leave
  an item depending on its new ancestor, which `vault doctor` reports.
- It does not rewrite `dependsOn` on a re-key. After an older build renames a
  project or moves an item, a dependency on a moved item names the old key,
  which counts as unmet: the dependent drops out of the ready set until someone
  fixes the list, and `vault doctor` names it.
- Its core refuses a `dependsOn` argument to `createItem` or `updateItem` as an
  unknown key. Its MCP server, though, strips arguments its tools do not list
  before core sees them, so `vault_create_item` and `vault_update_item` answer
  success and record nothing. That is why a current server echoes `dependsOn` in
  the reply whenever the call passed one: a reply without it came from an older
  server.
- It has no `vault_ready` tool, no `ready` filter, and no `dependencies` or
  `dependents` on `vault_get_item`. An older desktop app shows neither the field
  nor the dependents.

### Labels core reads

Labels are free text, but `sessionStart` (behind `vault_prime`) gives three of
them a meaning. None changes the file format; each is an ordinary entry in
`labels` that every build reads, writes back and filters on.

- `umbrella`: never ready (above).
- `needs-user`: the `needsUser` part of `vault_prime`, for the item's own
  project.
- `review-by:<KEY>` (TV-42): asks project `<KEY>` to review an item in another
  project, e.g. `review-by:TV` on an SA item. `vault_prime(project: KEY)` lists
  every open item in any **other** project carrying it, in `reviewRequests`.
  Matched trimmed and case-insensitively, so `review-by:tv` counts. An item in
  `<KEY>` itself carrying `<KEY>`'s label is not listed, since it already
  reaches that project through held, ready and needsUser. An older build shows
  the label as a plain chip and its `vault_prime` has no `reviewRequests` key.

## Deletion

`deleteItem` moves the file to `.trash/<key>-<timestamp>.md`, taking any
`attachments/<key>/` folder with it. It does not unlink anything.

This is deliberately independent of git. `commit()` is non-fatal by design, so a
vault that was never `git init`ed accepts every write and keeps no history at
all — recovery that depends on it would be recovery that quietly is not there.
A trashed file is on disk either way, and `restoreItem` puts it back. Use
`gitStatus()` to check whether history is actually accruing; it reports the repo
the vault commits into and whether that repo ignores the vault, because being
*inside* a repo is not the same as being tracked by it. When git cannot read that
repo, or its newest commit, `fault` says why.

Deleting refuses to orphan children unless `cascade` is passed — a dangling
parent is invisible in every view and only surfaces when `doctor` runs. Items
that linked to the deleted one come back in `danglingBacklinks` rather than
being edited behind your back.

Keys are never recycled: `.counters.json` holds the high-water mark, so trashing
`ACME-7` does not free the number even while `items/` no longer contains it. The
mark outlives its project too: a project deleted or renamed away and then created
again under the same key starts after the last number used, not at 1.

`deleteProject` refuses while the project still holds items. With `cascade` it
trashes them alongside, but as separate entries, so a project can be restored
without everything that was once in it. With `cascade` or without, it also
refuses for a file it could not trash with the rest, as `renameProject` does
(see Re-keying).

`restoreProject` refuses, with nothing changed, while anything is at
`projects/<KEY>.md`. For a file that cannot be read, or that declares another
key, the error names the file. Builds up to v0.15.0 replaced such a file with
the trashed one.

## Scratch notes

The scratch pad holds text that is not an item yet: no key, no project, no
type, and nothing `buildPushPlan` will ever see. A note is
`scratch/<id>.md`:

```markdown
---
id: 7c1f3a52-0d4e-4b8e-9a51-2f6d1c0b93e2
created: 2026-10-01T14:02:11.123Z
---

  retry: 3
  backoff: exponential
```

The body is the note, kept as written apart from leading blank lines and
trailing whitespace. Unlike an item's description it is not trimmed at the
start, so a pasted snippet keeps the indentation of its first line. The id
is a UUID and is also the filename; a file whose `id` disagrees with its name
is reported as broken rather than trusted.

One file per note, not one shared list, for the reason items are flat: the
app and the MCP server write at the same time, and a shared file is
read-modify-write, so one writer's change would be lost. Adding, removing and
restoring each touch exactly one file.

`load()` does not read `scratch/`. `listScratch()` reads the folder on every
call, newest first, and returns a broken file in `errors` instead of throwing.
`doctor` reports those errors too. The folder is created on the first add;
vaults made before the pad have none.

Removing a note moves it to `.trash/scratch/<id>-<timestamp>.md`, and
`restoreScratch` puts it back byte for byte.

`promoteScratch(id, input, { keep })` turns a note into an item in one commit,
`Promote scratch note to <KEY>`. The item is written first and the note trashed
second (unless `keep`), so a failure between the two leaves a duplicate rather
than a lost note; if the note cannot be trashed, the item is still committed
and the error names its key. Provenance lives only in that commit subject. The
item's description is what a Jira push sends as the issue body, so nothing
about the pad is written into it. The frontmatter schema is
passthrough rather than strict, so a field added by a newer build does not
make an older one drop the note.

## Hiding a project

`hideProject(key)` / `unhideProject(key)` are the not-deleting option: a project
that is finished with, out of the desktop app's sidebar, with nothing moved and
nothing removed. It is stored as `status: "archived"` — the fourth value in the
project status enum, which nothing else reads — so there is no extra field and
the state round-trips through `vault project set` and the MCP project tools like
any other.

Two things follow from that, both deliberate:

- **`listProjects()` stays unfiltered.** Filtering there would take hidden
  projects out of the CLI and the MCP server too, and hiding is a decision about
  one window, not about what the vault will admit exists. The desktop app drops
  them from its sidebar, and from the items, agenda, palette, and create dialog
  along with them. `vault projects` marks them `[hidden]` instead.
- **`updateProject` refuses to set `archived`.** Hiding refuses while the
  project still holds items outside `DONE_STATUSES`, and naming those items is
  the whole value of the refusal. Left reachable from the generic setter, the
  rule would hold on one path and be bypassable from the other two.

An item file that cannot be read counts as open work, so hiding also refuses,
before changing anything, while one belongs to the project (by its name, `key` or
`project`, as for a rename below), and names it. The exception is a file that fails
only the schema and whose `status` still says that the item is closed. Unreadable
files that show no project do not stop it, and are given to `onPassedOver`.

Unhiding restores `active`. A project that was `on_hold` or `complete` before
being hidden does not come back as either, because `status` is the only field
that held that and hiding overwrote it.

## Re-keying

Two operations change item keys, and both go through the same primitive because
both have to fix the same five things: the item's own `key` and `project`, its
filename, its attachment folder plus the paths recorded inside it, and every
`parent`, `item` link and `dependsOn` key elsewhere in the vault — including from
other projects.

**`renameProject(old, new)`** re-keys the whole project, preserving numbers:
`ACME-42` becomes `NEW-42`. The high-water mark is copied to the new key and kept
under the old one, so neither issues a number the project has used: a project
created as `ACME` later continues after it (TV-118). Renaming back gives the items
their old keys again.

Two cases can use a key twice. Numbers are preserved, so renaming onto a key that
another project has used since can give an item a key which that project had
issued. This is not refused, since the marks cannot tell it from renaming back.
And a rename does not count numbers of 9007199254740991 (2^53 - 1) or more towards
the mark, since numbers that large cannot be counted on from exactly. Only a key
made by hand leads to one. If a create has stored one as the mark, the numbers of
smaller items deleted before that are no longer known either.

A rename by a build older than this drops the old key's mark, and a project then
created under that key starts at 1. To restore it, add `"ACME": <last number used>`
to `.counters.json` while nothing else is writing to the vault, and save it as
UTF-8 without a BOM: with one, the next create takes the file for empty and drops
the other marks. In a vault with git, `git show <rename commit>^:.counters.json`
has the number.

The rename refuses, before changing anything, while `.counters.json` is there but
is not a readable object of whole numbers, because writing it back would lose the
other projects' marks. It also refuses, before changing anything, while
`items/` holds a file that belongs to the project but is not the one file of one
of its items: a file that cannot be read or parsed, that declares another key
than its name gives, or that is a second file for a key. A file belongs to the
project if its name (in any case), its `key` or its `project` says so. The error
names these files, at most ten. Renaming anyway would leave such a file under a
project that no longer exists, or delete it.

**`moveItemsToProject(key, target)`** moves an item and its subtree into another
project, issuing fresh keys there, the way Jira's Move does — a key belongs to a
project, so `ACME-5` cannot stay `ACME-5` in `OPS`. If the moved item's parent
stays behind, the link is dropped and reported rather than left pointing across
projects. A subtask cannot lose its parent, so moving one requires naming a new
parent in the target. The move refuses, before changing anything, while a file
that cannot be read could be a child of an item that moves: it names one as its
`parent`, or it is in a project the items come from and its parent cannot be
told. (Nothing can be under a subtask, so only the first applies to one.) It also
refuses while an item that moves has a second file.

Both also refuse, before changing anything, when an item whose references need
updating was loaded from a file that is not named for it (`Copy of OPS-1.md`
declaring `OPS-1`), since the update would be written over `OPS-1.md`. Where case
counts in filenames, `ops-1.md` beside `OPS-1.md`, readable or not, is such a
file. On its own it is the item's file, and is replaced by one named for the key in
upper case.

Nor do they pass over a second file for an item elsewhere: of two files declaring
`OPS-1` the vault uses one, and would leave an old key in the other. Both refuse,
before changing anything, while the one it does not use has a `parent`,
`dependsOn` or item link that names a key being replaced (TV-125).

Both also compare each file they replace or remove with what they read under the
lock. If one was edited in between, the edit is kept, everything else is undone, and the
error says to try again. Undoing, for this or any other failure, also leaves a
file that was edited after the operation wrote it, and the error names it.

An unreadable file these do not refuse for keeps whatever it says, including a
`parent`, `dependsOn` or item link that names an old key. It is named, in
`passedOver` in the move's result or to a rename's `onPassedOver`, if it mentions
an old key or cannot show that it does not refer to one: it cannot be opened, has
no complete frontmatter, does not say clearly whether it has a parent, or shows
no project. A file shows its project by a filename that is a whole key, or by a
well-formed `key` or `project` in it, when the vault has that project. A
`README.md` that has text and does not start with `---` is not taken for an item
or named.
`deleteProject` has a `passedOver` too, with only the files that show no project.

`deleteItem` refuses by the rule a move uses for a child that cannot be read, with
`cascade` or without: trashing its parent would leave it naming an item that is
gone (TV-122). A `parent` that is not a string, such as a list, does not tell the
parent, for either. Other unreadable files that may be a child are given to its
`onPassedOver`: the ones that do not say clearly whether they have a parent, and
the ones whose YAML will not parse and that mention a trashed key or show no
project.

Both preserve every `id`, which is the point of having one: identity survives
even though the human-facing key does not. `sync.jiraKey` is left alone, because
that key is Jira's. Nothing outside the vault gets updated — an email or a Jira
issue that quoted the old key still quotes it, so both operations are explicit
rather than a side effect of an edit.

## The agenda

`agenda(scope)` returns up to three sections, each tagged with `kind`:

| `kind` | |
|---|---|
| `overdue` | Past its due date and still open. First when present. |
| `due` | Has a due date inside the window. |
| `recurring` | No due date in the window, but its cadence comes round inside it. |

`due` and `recurring` are separate because recurring work has no deadline;
merging them reads as though the recurring items were also due. Every item lands
in exactly one section — something due last Tuesday is both inside this week's
window and overdue, and `overdue` claims it — so the sections can be totalled
without double-counting.

`recurring` leaves out anything already ticked for the period in question, so it
lists what is still owed rather than everything carrying a cadence. See below.

### The scopes

Six windows, all measured from a reference date that defaults to today. Weeks run
Monday to Sunday.

| `scope` | Window | Cadences it shows |
|---|---|---|
| `today` | The reference date alone | daily |
| `week` | The Monday-to-Sunday week containing it | daily, weekly |
| `nextWeek` | The following Monday to Sunday | daily, weekly |
| `twoWeeks` | This week and next, as one fourteen-day window | daily, weekly |
| `month` | The calendar month containing it | daily, weekly, monthly |
| `next30Days` | Rolling: the reference date plus 30 days | daily, weekly, monthly |

The last two are not the same question and the gap widens through the month: on
the 28th, `month` has three days left in it while `next30Days` reaches most of
the way through the next one. `month` is the calendar period — the right ask for
a rollup; `next30Days` is the horizon.

`twoWeeks` is a single range rather than `week` and `nextWeek` merged by the
caller, and that is load-bearing. `overdue` is computed against the reference
date and ignores the window's end entirely, so two calls return the same overdue
items and stacking their results lists each one twice; the "exactly one section"
guarantee above holds within a call, not across them.

### Bands

The three long scopes also carry `bands` on their `due` section — subdivisions
for display, so a thirty-day window reads as a shape rather than as a list:

| `scope` | bands |
|---|---|
| `twoWeeks` | This week · Next week |
| `month` | This week · Rest of the month |
| `next30Days` | This week · Next week · Later |

Each band is `{ label, from, to }` and **carries no items**. `items` stays one
flat list sorted by due date, and a band is the slice of it falling inside that
band's range — an exact partition, since everything in a `due` section has a
date. Carrying the items twice would double the payload to say something the
caller can already work out. A consumer that ignores `bands` reads exactly the
agenda it read before they existed.

Two consequences of the ranges being windows rather than groupings. A band can
be empty, and both the CLI and the desktop app drop an empty one rather than
printing a heading over nothing — so a clear week says nothing instead of
saying it is clear. And the first band starts at the current week's Monday, not
at the window's own `from`, which differ only for `month`: on the 3rd, a band
running from the 1st would be a nine-day "this week". Nothing is lost, because
anything due before the reference date is overdue and left the section already.

Bands are absent from `recurring` — those items are listed because a cadence
comes round inside the window, and most carry no due date to band them by — and
from `overdue`, which is anchored to "before the reference date" rather than to
the window.

The rejected alternative was one band per calendar week. It sounds more uniform
and is not: a thirty-day window opening on a Wednesday touches six calendar
weeks with a partial one at each end, spending six headings to repeat what the
date beside each row already said. The shapes above are fixed at two or three
whatever day it is, and the first is always the current week, because that is
the horizon that can be acted on.

## Recurring work

A cadence is a schedule, not a deadline, and completing one turn of it is not the
same as finishing the item. `done` and `disregard` retire an item permanently —
right when you drop a habit, wrong when you perform one — so recurring work is
completed with a **tick** instead:

```yaml
cadence: daily
completions:
  - 2026-07-26
  - 2026-07-27
  - 2026-07-28
```

`tickItem(key, on)` appends a date and `untickItem(key, on)` removes one. Neither
touches `status`: a daily task sits in `todo` forever and accumulates
completions. Ticking the same date twice is a no-op rather than an error.

The record lives in the item file because git here is optional and non-fatal by
design (see **Deletion** above) — a vault that was never `git init`ed still keeps
a full completion history. When git *is* on, the commit
message names the completion (`Complete OPS-1 (daily 2026-07-28)`) rather than
the generic `Update OPS-1`, so the history is greppable too.

### When a tick hides an item

Each cadence has a **period** containing the reference date — a day, a
Monday-to-Sunday week, a calendar month, a calendar quarter. An item drops out of
an agenda window when it is ticked for its current period *and* that period runs
to the end of the window, i.e. nothing more is owed before the window closes:

| Item | `today` | `week` |
|---|---|---|
| `daily`, ticked today | hidden | **shown** — it comes round again tomorrow |
| `weekly`, ticked Monday | hidden | hidden |
| `monthly`, ticked | hidden | hidden |

The simpler rule — "ticked means hide it" — is wrong in a way that is easy to
miss: doing today's daily task would empty the weekly agenda of it too.

`completions` is not in `pushableFields`, so a tick never marks a pushed item as
drifted against Jira.

The period arithmetic lives in `recurrence.ts`, which imports nothing, so the
desktop renderer shares it rather than reimplementing it — the same reason
`constants.ts` and `description.ts` are structured that way.

### Sync

```yaml
sync:
  jiraKey: ENG-1043
  jiraId: "10234"
  lastPushedAt: 2026-07-20T14:02:11.000Z
  contentHash: 4f2a91b0c7d3e815
  state: pushed        # never | pending | pushed | drifted
```

`key` and `sync.jiraKey` are deliberately separate fields. An item can live in
the vault forever without a Jira counterpart, and the local key never changes
because Jira assigned a different one.

`contentHash` covers only the fields that actually get pushed. Changing
`cadence` — which Jira never sees — will not flip an item to `drifted`.
Changing the summary will. So will moving an item into `in_progress` for the
first time, because that writes `startDate`, which is pushed — a status change
on its own is not drift, but the date it stamps is.

**`drifted` is a label, and the hash decides.** Any edit to a pushed item moves
`pushed → drifted`, and nothing moves it back except a fresh stamp. So an item
edited and then reverted still reads `drifted` while matching what Jira holds.
Everything that decides what to send compares the hash instead
(`changedSincePush`). The stamp is written by `markPushed`, which runs at four
points:
- a create
- an update from the app's push pane
- **Mark as in sync**, when Jira already matches
- `jira record` / `vault_mark_pushed` after a push made elsewhere. `jira record`
  leaves an item already recorded under the same Jira key alone;
  `vault_mark_pushed` stamps it again

It rebuilds `sync` from what it is given, so `jiraId` must be passed every time
or it is lost. `pending` is in the schema but nothing sets it today.

"Fields that actually get pushed" has twice turned out to be narrower in
`pushableFields` than in the code that does the pushing, and both times the
symptom was silence: the item read as pushed-and-unchanged while Jira held
something stale. `links` was the first, `category` the second. Anything added
to a push payload belongs in that list in the same commit.

## Rules the vault enforces

**Hierarchy.** Epics take no parent. Stories, tasks, and bugs may only be
parented to an epic. Subtasks must have a parent, and it must be a story, task,
or bug. Cycles are rejected on re-parenting.

**Transitions.**

| From | Can move to |
|---|---|
| `todo` | `in_progress` `blocked` `done` `disregard` |
| `in_progress` | `in_review` `blocked` `done` `todo` `disregard` |
| `in_review` | `in_progress` `done` `blocked` `disregard` |
| `blocked` | `todo` `in_progress` `disregard` |
| `done` | `todo` `in_progress` `disregard` |
| `disregard` | `todo` `in_progress` `done` |

`todo → in_review` is rejected on purpose: something that was never in progress
should not appear in a "what got worked on this week" rollup. Loosen this in
`TRANSITIONS` if it annoys you.

**Starting something dates it.** Any move into `in_progress` sets `startDate` to
today, unless the item already has one. Nobody types that date on the day it
happens, so without this the field is empty on exactly the items being worked.
It applies to every route into the status — the board, the detail panel,
`vault set --status`, both MCP write tools — because the rule lives in
`updateItem`, which all of them go through; an item created directly into
`in_progress` gets it too. Three things it deliberately does not do. It never
overwrites an existing date. It is skipped, not clamped, when today would fall
after `dueDate`, since `dueDate` cannot precede `startDate` and a convenience
must never be why a drag fails — so an item already overdue when you start it
gets nothing. And it cannot tell a field you cleared from one that was never
set, so clearing `startDate` and later passing back through `in_progress`
refills it.

**The two closed states.** `done` and `disregard` are both endings, and
`DONE_STATUSES` holds both — so the `open` filter, the agenda, and the work-order
sort treat them identically. They differ in what they claim: `done` says the work
happened, `disregard` says it was decided against. Keeping them apart is what
lets a rollup say what was achieved without counting what was dropped, and it is
why they get separate board columns and separate Jira transitions.

`disregard` is reachable from every other status, including `blocked` and `done`.
That is looser than `done`'s own row on purpose: the rule those refusals protect
is that nothing may claim work it did not do, and deciding *not* to do something
makes no such claim. Blocked work is the likeliest candidate for it, so routing
it back through `todo` first would be friction with nothing behind it.

**Keys.** Allocated as `max(stored counter, highest key on disk) + 1`. Deleting
`ACME-2` does not free up the number, because by then it may have been quoted in
an email or a Jira issue. `.counters.json` is a flat object of project key to
number, and can hold a key that has no project.

**Dates.** `dueDate` cannot precede `startDate`.

**Dependencies.** A `dependsOn` key must name an existing item, and may not be
the item itself, one of its ancestors, or close a loop. See "Dependencies and
the ready set".

## Concurrency

Several processes may write to this vault at once: the app, any number of MCP
servers (one per agent session), an embedding host such as SessionsAI's
extension, and the CLI. The defences:

- **Atomic writes.** Every write goes to a temp file in the same directory and
  is then renamed. A reader sees the old file or the new one, never a partial.
- **Reload before write.** The MCP server reloads the vault before every
  mutation, so it never writes back stale state it read minutes ago.
- **A reload reads what changed (TV-105).** `load()` stats every item and
  project file and reads only those whose inode, size, mtime or ctime differ
  from its last load. A file whose mtime or ctime is less than 3 seconds old,
  or in the future, is read every time, because two writes within one tick of
  the file system's clock leave the same stat. So is every file where there is
  no inode or ctime to go by, and in an `items/` or `projects/` that is on a
  Windows network path or links to one. This is
  each process's own memory, and nothing about it is on disk. Any writer is
  noticed that leaves its file with a different stat, which a build of any age
  does, since it replaces the file. If a tool ever changed a file and left all
  four the same, `load({ full: true })` reads it (Refresh in the app does
  that), as does a new process. Such a file could be shown out of date, but
  not written back: everything under the write lock is read from disk.
- **A folder that cannot be listed is not an empty one.** If `items/` or
  `projects/` exists and cannot be read, `load()` says so in its `errors` and
  keeps what it had loaded from it, if anything. A write that has to re-read that whole
  folder is refused.
- **A write never replaces a file it could not read (TV-127).** If an item's
  own file is there but cannot be opened, will not parse, or declares another
  key, a write to that item is refused. The file stays as it is, and the error
  names it and the reason. That includes trashing an item that was loaded from
  another file, since its own file would go instead (TV-131). A write that
  re-reads only the items it names tries a file that another program holds open
  again for under a second first, and so does a restore for the file in the
  item's place, though not for its parent's file, for which it refuses at once. The writes that read the whole folder do not, and refuse at once:
  trashing an item, hiding, renaming or deleting a project, and moving an item to
  another project. A bulk update skips such an item with that reason and
  writes the rest. A comment on several items adds none. Restoring an item from
  the trash is refused when a file that cannot be read has its place.
  A file the write only reads does not stop it: a link's target, a neighbour in
  the manual ordering and the other ranked items count as they were last
  loaded. An ordering is refused, with nothing written, only if such an item
  needs a new rank. A target, neighbour or parent that never loaded is refused,
  as one that does not exist is, and the error names its file.
  Builds up to v0.14.0 wrote the copy they had in memory over the file.
- **A write lock, and a fresh read under it.** Every write to an existing
  item rewrites the whole file, so it must start from the file as it is now.
  A reload is not enough for that: it goes through every file in the vault, and
  another process can write one of them after
  it was read and before the write lands, which the write then reverts (TV-79:
  a comment on SA-436 undid a claim made 0.3 s before it). So each write to
  existing items takes `.write-lock/` at the vault root, re-reads the items it
  is about to change from their files, changes them, writes them, commits,
  and releases the lock. The lock is an empty directory made with `mkdir`,
  which fails atomically when it already exists; git does not track an empty
  directory and `load()` ignores it, so no build of core ever reads or commits
  it. While it holds the lock, a writer touches the directory's mtime every 5
  seconds (a heartbeat), so a lock whose mtime is older than 15 seconds can
  only be one whose holder died, and a waiter breaks it. After 30 seconds of
  waiting a writer gives up with an error naming the lock rather than writing
  unguarded. A `mkdir` refused with a permission error is either a folder that
  cannot be written to, which is refused after a few quick retries, or a lock
  that Windows has not finished removing. A writer that has seen a lock
  therefore waits up to 5 seconds for such errors in a row to pass (builds up
  to v0.15.0 waited about 0.14 seconds and then failed the write). In a folder
  that cannot be written to but still has a lock in it, `mkdir` says only that
  the lock is there, and what is refused is breaking it. A writer allows the
  same 5 seconds for that. A lock that is not stale yet cannot be told from a
  live holder's, so there the refusal comes only once the lock has gone stale,
  up to 15 seconds later, plus the 5. Most writes hold the lock for one item's
  read, write and commit, well under a second. The manual ordering holds it
  longest: it re-reads every item in the project and may rewrite them all and
  commit twice, which on a project of a few hundred items can take seconds,
  and every other writer waits behind it.
  Covered: every edit, transition, claim, tick, comment, link and attachment
  on existing items, and the manual ordering. Also covered (TV-80): deleting
  and restoring items and projects, moving items to another project and
  renaming a project (re-keys), hiding a project, all of which re-read the
  whole vault under the lock, since they read a subtree, backlinks or a
  project's open work; editing, unhiding and reordering projects, which
  re-read every project file; and editing, removing, restoring and promoting
  scratch notes, which already read their note from disk and take the lock so
  that a removal cannot fall between an edit's read and its write. A re-read
  of the whole vault can hold the lock for seconds on a large one; these are
  rare writes. Creating a project (TV-83) takes the lock and re-reads every
  project file, so its "already exists" check sees a project another process
  created since this one loaded, and it also writes the project file with an
  exclusive create, so a project file it could not see (one written by a build
  that takes no lock, or one that fails to parse) is refused rather than
  replaced. Renaming a project (TV-87) claims the new key's project file the
  same way, before it re-keys a single item, so a refusal leaves the old
  project and its items as they were. When the file in the way fails to
  parse, either refusal names the file (`projects/OPS.md`) rather than a
  project no view shows. Not covered: creating an item (its key is claimed by an exclusive
  create instead) and adding a scratch note (an exclusive create of a new
  file).
- **An expected status (TV-115).** The lock keeps two writes to different fields
  apart. It does nothing for a caller that sets a status because of the one it
  read a minute ago: that write still replaces whatever was set since. So
  `transition` and `moveItem` take the status the caller expects, `moveItem` also
  one for each named neighbour, and compare it with the file under the lock. If
  one differs, nothing is written, and the error names the item and its current
  status. It is optional, and without it the later write still wins.
  `updateItem` has no such check. Nothing about it is on disk.
- **Within one process.** The lock is taken per write, so two unrelated
  calls in one process take turns at it as two processes do. A `load()` in
  that process does not swap its index in over a write that is running
  (TV-84): it waits for the process's writes to finish before it reads, and
  reads again if one started or ended while it was reading, since what it
  read may be older than what the write re-read under the lock. If writes
  overlap three reads in a row, it waits for them to finish, applies the
  third read, and then reads the entries a write changed during that read
  again from disk, under the write lock, where no process on 0.12 or later
  can change them meanwhile (an older build takes no lock). So no item or
  project is staler than a plain read would leave it. If that lock cannot be
  had within its wait, or cannot be created (a read-only vault), the third
  read stands as read, `load()` says so in its `notices`, and the next
  `load()` reads those entries again. Any other failure of the re-read
  rejects the `load()`.
  The cost is a wait: every `load()` in the process, so every MCP tool,
  read-only ones included, waits behind the process's writes in flight. That
  includes a write still waiting for the cross-process lock, up to 30 seconds,
  and a write that hangs (say, a `git commit` that never returns) holds every
  later `load()` with it. A steady stream of writes can keep a load waiting
  until it pauses. The re-read after a third overlapped read takes the lock
  itself, so it can wait up to the same 30 seconds for another process, and
  holds the lock for as long as reading those few files takes. This changes
  nothing on disk; it matters to an MCP server
  whose client sends calls in parallel, because the server reloads before
  every tool. The desktop host already runs its loads and writes one at a
  time.
- **What is still last-write-wins.** Two writes to the *same field* of one
  item both land, one after the other, and the later value is what stays: a
  `summary` set by one process and then by another keeps the second. That is
  the only loss between processes running a build with the lock. A build
  older than the lock (0.11.0 and before) neither takes it nor re-reads, so a
  write from one of those can still revert a field written moments before by
  any process.
- **Edits, not replacements, for labels.** `labels` on an update replaces the
  whole list, so adding one that way means reading the list first and writing
  it back, and a label another writer added since that read is lost.
  `updateItem` (and so `vault_update_item` and `vault set`) also takes
  `addLabels` and `removeLabels`, resolved against the item as re-read under
  the write lock, so they keep a label another writer added at any time
  before this write, during the call included. Adding a label already there, or removing one that is not, is a silent
  no-op, and the existing order is kept, so an edit that changes nothing does
  not mark a pushed item drifted. `labels` together with either of them is
  refused, as is a label named in both. These are input only: what is written
  is the same `labels` list, so older builds read it unchanged.
  `addDependsOn` and `removeDependsOn` do the same for `dependsOn`, for the
  same reason: two planners adding a dependency to one item must not overwrite
  each other's list.
- **Git.** With `--git`, every write is committed. Last-write-wins is fine when
  every previous version is one `git revert` away.
- **A commit holds what its write touched (TV-95).** That is every file the write
  created, changed, moved or deleted, and no other, with one exception given
  below. A hand edit, a file the user
  has staged, and, for a vault inside a larger repository, everything outside
  the vault's folder stay as they were. A hand edit in a file the write also
  changes goes in with it, since the file is committed as it is on disk. So
  can a number another process has just added to `.counters.json`. Older builds
  run `git add -A`, which commits everything in the repository, so a hand edit
  stays uncommitted only once every build that writes the vault has this.

  Nothing sweeps up what a commit left behind, so these stay **uncommitted**
  until the file is written again or someone commits it: a file from a process
  that was killed between its write and its commit, one from a CLI command
  whose commit failed, and one written with git off. The file on disk is right;
  only its history has a gap. Git cannot tell it from a hand edit. When git
  refuses a commit and the process goes on running, it keeps the paths and
  commits them after its next commit that works, as "Commit files left by an
  earlier write". A write that failed partway, and could not be undone, is
  committed as "Record a write that did not finish".

  The exception is an item's move, trash or restore that was never committed. A
  write that then touches the item's new file also commits the removal of its
  old one, and the reverse. Without this the item would lose its history from
  before the move, since that is followed by finding both files in one commit.
  The files are matched by `id`, and the commit takes every new or removed item
  file with that `id` that is still uncommitted. So a copy of the item made by
  hand, with its `id` left in, can go in as well. Any other item file removed
  by hand stays uncommitted, and so do the item's attachments.

  Two cases still get that history wrong. One is a process killed in the middle
  of a move, with the new file written and the old one not yet removed, and then
  a delete of the item under its old key. The delete is whole by itself, so the
  new file stays out of its commit, and the item loses its history from before
  the move. The other is two items that share an `id`, because one was copied by
  hand with its `id` left in. After a move of either that was not committed at
  the time, one can show the other's past, for instance once the project it went
  to is renamed, or it is moved again.

  Two commits take the whole vault folder, though nothing outside it. One is
  **turning on history**, which is a snapshot. The other is the **first commit in a
  repository that has none**, since someone who ran `git init` by hand expects
  the items already there to be in it.

  While a merge, a cherry-pick or a revert is unfinished, writes land and are
  not committed. Git refuses to commit some files and not others during the
  first two, and forgets a revert if anything is committed. `gitStatus()` says
  so, and they are committed once it is over. When another git process holds
  `index.lock`, a commit tries again for up to 3 seconds. After it has waited
  that long in vain, later commits in the process try once, until one works,
  because most commits are made while holding the write lock above.
  Auto-commit needs git 2.25 or later, which is the first where both
  `git add` and `git commit` read their paths from stdin.

The lock used to be deliberately absent, on the grounds that for a
single-user tracker stale-lock recovery would cost more than it saved. Several
agents writing one vault at once changed that: a lost claim lets two workers
take one item. The recovery cost is kept small by holding the lock only for
one operation, and by breaking a lock with no heartbeat on age rather than
asking anyone.

## Extending it

Add an item field to the field list behind `ItemFrontmatterSchema` in
`src/schema.ts`, and to `FRONTMATTER_ORDER` in `src/constants.ts`. A project
field goes behind `ProjectSchema` and into `PROJECT_FRONTMATTER_ORDER`, in the
same two files.

The desktop app and the MCP servers routinely run different builds against one
vault, so a new field is on disk before every reader knows it. Item and project
frontmatter is therefore passthrough, not strict. A build that meets a field
it does not know still loads the file, lists it, and keeps the field on the
parsed object; every write spreads the stored item, and `serializeFrontmatter`
writes keys outside the order list after the known ones, so an update, a
transition, a re-key or a trash-and-restore writes the field back unchanged.
Jira never sees it: `pushableFields` is an allowlist, so the field is not
pushed and cannot make a pushed item read as drifted. The exported
`ItemFrontmatter` and `ProjectFrontmatter` types are the known field list
only, so code that misspells a field still fails to compile.

The same holds one level down. `LinkSchema`, `AttachmentSchema`,
`CommentSchema` and `SyncSchema` are passthrough too, so a field a newer build
adds inside one link, attachment, comment or the sync block is kept, and the
types of those blocks are still their known field lists (exported by name as
`Link`, `Attachment` and `Comment`). The write paths that
rebuild one of those blocks keep it as well:

- `markPushed` spreads the stored `sync` block before setting its known
  fields, so an unknown sync field survives a push. Every known field is still
  set, so a `jiraId` the caller does not pass is dropped as before.
- `addAttachment` re-attaching a file of the same name spreads the entry it
  replaces before setting path, title, size and time.
- A re-key rewrites link targets and attachment paths by spreading each entry.
- `addLink` and `addComment` append a new entry and leave the others as they
  are. A link that already exists is not rebuilt: `addLink` with the same type,
  target and label returns the item unchanged.
- `removeLink` drops the whole entry, unknown fields included, because removing
  it was the request.
- `relabelLink` changes a link's label in place. It copies the stored entry
  with the new label, so the link keeps its `addedAt`, its position in the list
  and any unknown field; only `label` differs. An empty new label removes the
  `label` key rather than storing `""`. Like any link change, it marks a pushed
  item `drifted`.

Input is not a file from a newer build. A link passed to `createItem` is still
checked strictly, so an unknown key there is rejected as a mistake.

The cost of keeping unknown fields is that a misspelled field in a hand-edited
file (`dueDtae:`, or `lable:` inside a link) is kept and ignored, not rejected.
`load()` returns such keys as `notices`, and `vault doctor` lists them under a
notice heading without failing, because the same line is correct when a newer
build wrote it. The MCP server writes each notice to stderr when a load first
gives it. A key inside a nested block is named by its path, as zod would
name it in an error: `links.0.lable`, `sync.jiraUrl`.

One key is never kept: `description`. The body is the description, so the key
would be overwritten on load and dropped on the next save. A file with it is
an error, not a notice (see **Item file**).

Three limits:

- **Only builds from these changes onward.** Builds before TV-3 rejected any
  unknown field, and builds before TV-11 rejected any unknown field inside a
  link, attachment, comment or sync block; they still do. A new field is safe
  once every app and MCP server that opens the vault has been rebuilt at least
  once past the change for its level.
- **Kept, not understood.** An older build carries a newer field without acting
  on it. A field holding item keys is not rewritten when a re-key changes them,
  and a rule the field implies is not enforced. A field that describes the rest
  of its block goes stale when an older build rewrites that block: a checksum
  on an attachment is kept when the file is re-attached, and a remote URL in
  `sync` is kept when `markPushed` restamps it. Design new fields so that being
  ignored, and outliving the values they describe, is safe. An unknown enum
  value is still a parse failure (see **Links**).
