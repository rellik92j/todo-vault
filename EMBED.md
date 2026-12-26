# The embed bundles

SessionsAI (the VS Code extension) ships the vault's MCP server and its host
service inside its own VSIX. It does not install todo-vault from npm. It copies
a set of files that this repo builds, from a pinned tag. This document is the
contract between the two repos: the files, what each one exports, the manifest
that describes them, and the Node version they are built for.

A change to anything below is a change to another repo's input. Additions are
safe. Renames, removals and changes of type are not (see
[Compatibility](#compatibility)).

## Building

```bash
npm ci
npm run build:embed                     # default target node24
npm run build:embed -- --target node26  # any node<major>, 24 or later
```

`build:embed` builds core first, then runs `scripts/build-embed.mts`, which
empties `dist-embed/` at the repo root (gitignored) and writes exactly the seven
files below into it. The build fails, rather than writing a bundle that might
not work, when esbuild reports any warning, when anything other than a Node
builtin is left external, when a declaration file still imports anything other
than a Node builtin, or when a bundled package has no license file or a license
outside MIT, ISC, BSD-2-Clause, BSD-3-Clause and Apache-2.0.

`scripts/build-embed.test.mts` runs the same build in every `npm test` and
checks each file, as described under each heading below.

## CI and releases

`.github/workflows/embed.yml` runs on every PR and push to `main`, on Node 24
and 26: `npm run build:embed`, then `scripts/smoke-embed.mts dist-embed`, which
copies the built folder away from `node_modules`, checks it against its
manifest, opens a temporary vault through `host.cjs`, and runs `mcp-server.cjs`
through `initialize`, `tools/list`, `vault_ready` and `vault_get_protocol` with
`VAULT_GIT=1`, on a vault that has a `PROTOCOL.md`. The
Node 24 leg also runs the release step below with `--dry-run`, printing the
`gh` commands a tag push would run. When the tag for the current version
already exists at another commit, the dry run says so: that build cannot be
released under it, and the next release needs a version bump first.

When the user pushes a tag `v<version>` (e.g. `v0.9.0`), the workflow's
`release` job takes the Node 24 leg's folder, the one that passed the smoke
test, and attaches every file to that tag's GitHub release, creating the
release entry if there is none. SessionsAI pins a tag and downloads the files
from its release. `scripts/embed-release.mts` does the upload, and refuses when:

- the folder does not match its manifest (a listed file missing or with a
  different size or hash, or a file the manifest does not list);
- the tag is not `v` followed by the manifest's `version`;
- the manifest's `sha` is not the tagged commit, or `dirty` is `true`.

The files uploaded are the ones the manifest lists, plus the manifest, so a
file added to the embed is released with no workflow change. Re-running a tag's
job replaces its assets (`--clobber`). The workflow never creates a tag, bumps
a version, or builds anything other than the embed. The `release` job is the
only one with `contents: write`.

## Files

### `mcp-server.cjs`

The MCP server (`packages/core/src/mcp-server.ts`) with everything bundled in.
It needs no `package.json` or `node_modules` beside it.

```bash
node mcp-server.cjs [vaultDir]
# or Code.exe / Electron with ELECTRON_RUN_AS_NODE=1
```

Its start-up interface is the same as the unbundled server:

- `VAULT_DIR`, else `argv[2]`, else `./vault`: the vault folder.
- `VAULT_GIT=1`: commit every write to git, each with the files it touched and
  no others (from TV-95; before that a commit took every change in the
  repository). Needs git 2.25 or later. SCHEMA.md, under Concurrency, says what
  can stay uncommitted.
- The transport is stdio. `serverInfo.version` in the `initialize` reply is the
  manifest's `version`.

### `host.cjs`

`packages/host` with core and chokidar bundled in, for an extension host:
`require("./host.cjs")`.

Its only runtime export is the `VaultService` class, which extends Node's
`EventEmitter`. [`host.d.cts`](#hostdcts-and-rulesdcts) is the full,
typed list of its members; by name, they are:

- `new VaultService(options?)`, where `options` is `{ log?: (message, err) => void }`.
- static `looksLikeVault(root)` and `isEmptyish(root)`.
- the vault: `root`, `isOpen` (getters), `open`, `init`, `reload`, `snapshot`,
  `refresh` (below), `onChanged(listener)` (returns an unsubscribe function;
  see [Snapshots and changes](#snapshots-and-changes)), `close` (below),
  `stopWatching`,
  `useSyncedRoots`, `syncedRootFor`, `read(fn)` (runs `fn` against the open
  core `Vault`).
- agent sessions: `prime(opts)`, below.
- items: `listItems`, `getAgenda`, `getRelated`, `getDependencies` (below),
  `getHistory` (below), `createItem`, `updateItem`, `updateItems`,
  `transition` and `moveItem` (see [Expected statuses](#expected-statuses)),
  `tick`, `addComment` (see [Signing writes](#signing-writes)), `addLink`,
  `removeLink`, `relabelLink`, `attachPaths`, `deleteItem`, `restoreItem`,
  `listTrash`, `itemPath`, `resolveAttachment`.
- the scratch pad: `listScratch`, `addScratch`, `updateScratch`,
  `removeScratch`, `listTrashedScratch`, `promoteScratch`, `restoreScratch`.
- projects: `createProject`, `updateProject`, `moveProject`, `hideProject`,
  `unhideProject`.
- Jira and history: `saveJiraMap`, `markPushed`, `turnOnHistory` (see `git.fault`
  under [Snapshots and changes](#snapshots-and-changes)).

The source also exports these types, which `host.d.cts` carries:
`VaultServiceOptions`, `VaultSnapshot`, `ProjectSummary`, `AgendaView`,
`AgendaScope`, `AttachPathsResult`, `RefreshResult`, `RelatedItems`,
`LinkRow`, and, for `prime`, `SessionStart`, `SessionStartOptions`,
`HeldItem`, `ReviewRequest` and `AgentMatch`, and, for `getDependencies`,
`ItemDependencies` and `DependencyRow`.

#### Snapshots and changes

From the release after v0.13.1 (TV-105):

- **Treat everything in a snapshot as read-only.** An item whose file has not
  changed is the same object in one snapshot as in the last, and the one
  `read(fn)` gives. Sorting its labels in place, say, would show in every later
  snapshot until the file changes. Nothing written would be wrong, since a write
  starts from the file. The `items` array itself is new each time.
- **`open()` and `init()` may be followed by one `changed` event.** They
  return as soon as the vault is read, before the watcher is ready. Once it is,
  the service looks again, and sends `changed` if anything differs from what
  they returned, or from a snapshot you were given since. Before this, a change
  made in that time was not reported at all. Subscribe before you open.
- **If `open()` rejects while making its snapshot, the vault is still open**, as
  before, and it is watched. That can happen when another program holds
  `scratch/` for a moment. `root` says which vault is open, and `snapshot()`
  tries again. If you have asked for no snapshot by the time the watcher is ready, a
  `changed` event brings one.
- **A changed item can have the same `updated` as before**, from the release
  after v0.14.0 (TV-116). Moving one item can give others a `rank`, and that
  leaves their `updated` alone, since nobody moved them. So the same `updated`
  does not mean the same item. The same object does, as above.
- **One `changed` event can carry several changes.** Changes that arrive close
  together, or while a write holds the queue, share one reload. Compare
  snapshots rather than counting events.
- **`snapshot()`, `refresh()` and every write read only the files that
  changed**, going by each file's stat ([SCHEMA.md](SCHEMA.md#concurrency) has
  the rules). `reload()` reads every file, so use it for a refresh the user
  asks for.
- **`git.lastCommit` is remembered while the newest commit's full hash stays the
  same**, from the release after v0.16.0 (TV-120), so a `git replace` of that commit,
  a change in the length of short hashes, or its parent going missing shows
  only after the next commit or once the vault is opened again.
- **`git.fault` says why git cannot read the repository**, from the release after
  v0.16.0 (TV-141), in the words `getHistory` rejects with. It is there when git
  refuses the repository (another owner, a bad config, a damaged `.git`), when the
  newest commit or its top folder cannot be read, and when the vault's folder is
  gone. The key is left out otherwise, also for a vault with no repository or no
  commits yet. `git.healthy` is `false` with a fault, though git may still commit.
  `git.isRepo` is `false` for a refused repository, as before, so look at `fault`
  first: without it, `isRepo: false` means that there is none. The two kinds of
  damage named under [`getHistory`](#gethistoryquery) read as a normal case here
  too. Before this, a damaged repository read as healthy, and a refused one as no
  repository.
- **`turnOnHistory` rejects when there is a fault**, from the same release, with the
  reason and the vault's folder in the message, and changes nothing. Before, it could
  run `git init` over a repository that git could not read and start a second history
  there. It also refuses some that this mended, such as an empty `.git` folder. And
  it refuses a vault with no `.git` of its own inside a larger repository that git
  refuses or cannot read. Before, that vault got a repository of its own there, but
  the larger one may hold its history, which a new one would cut it off from.
- **`git.ignored` is right for a vault opened through a junction**, from the same
  release. It was always `false` there.

#### Opening another vault

One service can open vault after vault. `open()` does not wait for the queue, so
work for the last vault may still be waiting when the next one takes over. From
the release after v0.14.0 (TV-128):

- **A write goes to the vault that was open when you called it.** Before, it
  went to whichever was open when its turn came: a comment queued for one vault
  could be written to the next vault's item with the same key. This holds for
  every write, and for `listTrash`, `listScratch`, `listTrashedScratch` and
  `prime`. The write resolves with the item from its own vault, though that
  vault is no longer open. If you opened the same folder again, `read()` and the
  other readers have the write once it has resolved.
- **`snapshot()`, `reload()` and `refresh()` are of the vault open when their
  turn comes.** So a snapshot you ask for once a write has finished may be of
  the next vault, not of the one you wrote to. A `changed` event for the last
  vault can also still arrive after the next one has taken over.
- **`opening` on a snapshot says which one it is of.** It is 1 for the first
  vault a service opens and higher each time that service opens one, the same
  folder again included. Every snapshot of one opening has the same number.
  Compare it with the last one you showed from the same service, and drop a
  snapshot whose number is lower. A number can be missing from what you see,
  when an `open()` failed part-way.
- **With more than one service, compare the service before the number.** The
  number belongs to one `VaultService`, and each new one starts at 1 again. Keep
  which service gave the snapshot you show. When you replace a service
  (`close()` it and make a new one), take the new one's first snapshot although
  its number may be lower, and drop whatever still arrives from the old one,
  since a write or a `snapshot()` made before `close()` still resolves. With
  several services shown side by side, keep a last number for each. Do not go
  by `root` to tell services apart, as two can have the same folder open.
- **With no vault open, a write rejects**, even if you call `open()` right after
  it. Wait for `open()` first.

The service cannot know which vault a person was looking at when they pressed a
button. If your UI can show one vault while another is open, compare the root it
shows with `root` in the same tick as you call the write.

An older `host.cjs` sends no `opening`, so `snapshot.opening` is `undefined`
there, and a queued write can still go to the wrong vault. With one of those,
wait for your writes to finish before you call `open()`, and start none until it
resolves.

#### `refresh()`

`refresh(): Promise<RefreshResult>` brings the vault in memory up to date with
the disk, and does nothing else (TV-105). Use it to check an item just before a write,
then read the item with `read(fn)`. `snapshot()` also gives a fresh read, but
it starts `git`, usually one to three times, and lists the trash and the scratch pad too.

```ts
await service.refresh();
const item = service.read((v) => (v.hasItem(key) ? v.getItem(key) : undefined));
```

It resolves to `{ items, projects, errors, notices }`: two counts, a line for
each file that could not be read or would not parse, and core's notices. It runs
inside the service's queue, so it waits for writes already queued. It writes
nothing and sends no `changed` event; the watcher still sends one for a change
it picked up.

**When something is wrong, it usually resolves and says so in `errors`.** An
item whose own file failed is missing from memory, so before you take a missing
item for a deleted one, look for its file there. If the whole `items/` or
`projects/` folder could not be listed, `errors` has a line starting `items:` or
`projects:`, and what was in memory stays, which may be out of date. It rejects
if no vault is open, or after `close()`.

It is only a check. Another process can write between it and your write. The
write re-reads the item under the vault's lock, so a field you do not set is
safe, but a field you do set replaces whatever was put there meanwhile. For a
status, [say which one you expect](#expected-statuses).

`refresh` first ships in the release after v0.13.1. An older `host.cjs` has no
such method, so fall back to `snapshot()`:

```ts
await (typeof service.refresh === "function" ? service.refresh() : service.snapshot());
```

#### `prime(opts)`

`prime({ project, agent, category?, readyLimit? }): Promise<SessionStart>` is
the read the MCP server's `vault_prime` tool makes at the start of an agent
session (TV-74), with the same arguments and the same rules:

- `held`: open items in `project` whose assignee matches `agent`, each as
  `{ item, match, handoff, commentsAfterHandoff }`. `match` is `"exact"`, or
  `"role"` when `agent` is a bare role and the assignee is `<agent>@<branch>`.
  `handoff` is the latest HANDOFF comment or `null`.
- `ready: { total, items }`: the ready set in work order, filtered by
  `category` (one value or a list), cut to `readyLimit` rows. `total` counts
  them all.
- `needsUser`: open items in `project` labelled `needs-user`.
- `reviewRequests`: open items in other projects labelled
  `review-by:<project>`, each as `{ item, lastComment }`.
- `friction: { open, unreadable }`: the scratch pad's `friction:` notes.

It returns core's objects, not `vault_prime`'s JSON. Every row carries the
whole `Item`, and every handoff and last comment the whole `Comment`, where
the tool trims them to save an agent's context. The rows, their order, and
each `match`, handoff and count are the same as the tool's for the same
arguments. The tool's `project`, `agent` and `today` fields are left out: the
caller passed the first two.

`readyLimit` defaults to 10, as the tool's does. Anything that is not a whole
number of 1 or more rejects with a `RangeError`. There is no upper limit,
unlike the tool's 100, since a host may want the whole ready set. An unknown
project rejects with core's error.

It reloads the vault from disk and reads inside the service's queue, so it
sees what an MCP server wrote a moment ago and never reads part-way through a
write. It writes nothing and emits no `changed` event.

`prime` first ships in v0.11.0. A `host.cjs` from v0.10.0 or earlier has no
`prime`, and calling it there throws "not a function", so an embedder that
may load an older `host.cjs` checks first:

```ts
if (typeof service.prime === "function") {
  const start = await service.prime({ project: "TV", agent: "core-worker" });
}
```

#### `getDependencies(key)`

`getDependencies(key): ItemDependencies` is what an item waits on and what
waits on it: the `dependencies` and `dependents` of the MCP server's
`vault_get_item` reply (TV-78), built by the same core function, so the two
give the same answer for the same vault.

```ts
type DependencyRow =
  | { key: string; status: Status; summary: string }
  | { key: string; missing: true };
interface ItemDependencies {
  dependencies: DependencyRow[]; // one row per dependsOn key, in list order
  dependents: string[];          // keys of items whose dependsOn names this one, in work order
}
```

- A `dependsOn` key that names no item (an older build's re-key, a hand edit,
  a trashed item) is the row `{ key, missing: true }`. It counts as unmet.
  Tell the two row shapes apart with `"missing" in row`.
- `dependents` are keys, as in the tool's reply. Look the items up in the
  snapshot if you need them.
- An unknown `key` throws core's `VaultError`, as `vault_get_item` returns an
  error for one. This is unlike `getRelated`, which returns empty lists.

It is synchronous and reads the in-memory vault, the one the watcher keeps
current, without reloading first. A dependency an MCP server changed within
the watcher's debounce window can still show its old status. A caller that
needs it current as of now awaits `refresh()` first, and calls
`getDependencies` after.
It writes nothing and emits no `changed` event.

`getDependencies` first ships in the release after v0.12.0. An older
`host.cjs` has no such method, so check before calling, and keep reading
through `read(fn)` where it is missing:

```ts
if (typeof service.getDependencies === "function") {
  const { dependencies, dependents } = service.getDependencies("TV-78");
}
```

#### `getHistory(query)`

`getHistory({ key?, project?, limit?, offset? }): Promise<HistoryPage>` reads a
page of the vault's git log. From the release after v0.15.0 (TV-114), a read
that failed can be told from an empty history:

- **A failed read rejects** with core's `VaultError`, "This vault's history
  could not be read: " and then git's reason, such as "fatal: your current branch
  appears to be broken". The message is a whole sentence, so show it as it is.
  Any reason git gives that core does not know counts as a failure.
- **An empty page with `noHistory`** says why there is nothing to read:
  `"no-git"` (git is not installed), `"not-a-repo"` (the vault is not in a git
  repository) or `"no-commits"` (nothing has been committed yet).
- **An empty page without `noHistory`** means that git answered and nothing
  matched: an item or project with no commits, an `offset` past the end, or a
  malformed key. A vault that its repository ignores ends up here too, and
  `git.ignored` in the snapshot tells you about it.

Two kinds of damage still read as a normal case, because git says the same about
both:

- `"not-a-repo"` can also be a vault without its own `.git`, inside a larger
  repository whose `.git` is damaged.
- `"no-commits"` can also be a branch whose ref is lost, in a repository that
  keeps no reflogs or has lost that one too. With the reflog there, as it is by
  default, the read rejects.

What a page holds is fuller from the same release (TV-97):

- **A description change too large to diff line by line** (`body.truncated`) has
  its old and new text in `body.before` and `body.after`, without the lines at
  the start and the end that both share. `body.lines` is still empty.
- **The first entry of a list, or the last one removed,** is in `items` like any
  other. `before` or `after` is still absent on the side without a list, and the
  other is still the count, or the joined values of a list like `labels`.
- **A change to a file of over 1,000 lines** says what changed. Before, it could
  come back as `unparsed`. On a page whose patches are over 32 MB it still can,
  so ask for fewer changes at a time there.

**Before that release, an empty page can be a failed read.** `getHistory` in
v0.15.0 and earlier gives `{ entries: [], hasMore: false }` for every one of the
cases above, failures included, and never sets `noHistory`. An app that pins an
older `host.cjs` must not read its empty page as "no history". `noHistory` being
absent does not tell the two apart either, so go by the `version` in
[`embed-manifest.json`](#embed-manifestjson). With an older one, say no more
than that nothing was found, or run git yourself to check.

#### `close()`

`close(): Promise<void>` shuts the service down, and resolves once nothing it
started is still running (TV-89). Call it from the host's deactivate and await
it before removing or reusing the vault folder. On Windows a `git` child
still running in the folder makes removing it fail with `EPERM`. In order:

1. It stops accepting work. Nothing new joins the queue, and no new watcher
   reload starts.
2. It stops the watcher and cancels a pending reload, as `stopWatching()`
   does.
3. It waits for the work already started: every queued write, reload,
   snapshot, `refresh`, `prime` and scratch read, with their `git` calls, and
   the work that runs outside the queue: `getHistory`'s `git` calls, and an
   `open` or `init` part-way through.
4. It drops the vault, so `isOpen` is `false` and `root` is `undefined`.

After it resolves, no `git` child of the service is running and no `changed`
event is sent, even for a reload that was running when `close()` was called.

- **Work accepted before the call still finishes.** A write queued before
  `close()` lands and commits, and its caller gets its result. Close does
  not drop work it has already taken.
- **An `open` or `init` in flight is refused.** It rejects with the closed
  error and starts no watcher. Close waits for it first.
- **Everything after it refuses** with core's `VaultError`, "This
  VaultService is closed; create a new one to open a vault.". The async
  methods (`open`, `init`, `snapshot`, `reload`, `prime`, `getHistory`,
  every write and every scratch call) reject. The synchronous readers throw:
  `listItems`, `getAgenda`, `getRelated`, `getDependencies`, `read`,
  `itemPath` and `resolveAttachment`. So don't call them from a UI event that
  can arrive after deactivate, or guard the call with `isOpen`.
- **Closed is final.** To open another vault, make a new `VaultService`.
- `close()` never rejects, and every call returns the same promise.
  `stopWatching()` after it does nothing.
- It has no timeout. A queued write whose `git commit` hangs holds it up. A
  host that wants a limit races `close()` against a timer itself.

`stopWatching()` is still there. It only pauses the watcher, and does not
wait for any work in flight.

`close` first ships in the release after v0.12.0. A `host.cjs` from v0.12.0
or earlier has no `close`, and calling it throws "not a function". There,
stop the watcher and then queue a cheap read behind everything in flight.
The queue runs in order, so it settles only after the work queued before it:

```ts
if (typeof service.close === "function") {
  await service.close();
} else {
  await service.stopWatching();
  await service.listScratch().catch(() => undefined); // drains the queue
}
```

The fallback does not wait for a `getHistory` in flight, which runs outside
the queue, and it does not refuse later calls.

#### Signing writes

`addComment(key, body, author?)` records who wrote the comment. **Always pass
your agent name** as `author`. Left out, the comment is signed `"me"`, core's
default and what the desktop app writes for the person at the keyboard. The
agent vault's protocol requires every write to carry an agent name, never
`"me"`.

```ts
await service.addComment("TV-75", "HANDOFF\nState: …", "orchestrator");
```

The author is trimmed. A blank or whitespace-only author, or one over 120
characters (an assignee's limit), rejects and writes nothing.
`addComment` is the only `VaultService` write that records an author;
`createItem`, `updateItem` and `updateItems` already take `assignee` and
`reporter` as ordinary fields.

The `author` parameter first ships in v0.12.0. A
`host.cjs` from v0.11.0 or earlier has a two-argument `addComment`, and
JavaScript drops the extra argument without an error, so the comment is
silently signed `"me"`. `typeof` cannot tell the two apart. An embedder that
may load an older `host.cjs` reads the `version` in
[`embed-manifest.json`](#embed-manifestjson) instead, and does not call
`addComment` on behalf of an agent when it is v0.11.0 or earlier.

#### Expected statuses

`transition` and `moveItem` take the status you last read, and refuse the write
if the item has another by then (TV-115). It is for a UI that shows a status and
writes on a click or a drop, while agents write to the same vault:

```ts
transition(key, status, opts?: { expectedStatus?: Status })
moveItem(key, { after?, before? }, opts?: {
  expectedStatus?: Status;        // of the moved item
  expectedAfterStatus?: Status;   // of `after`
  expectedBeforeStatus?: Status;  // of `before`
})
```

- **Core checks them under the vault's write lock**, on the files as they are
  then. So no other process that takes the lock can write between the check and
  the write. One you leave out, or pass as `undefined`, is not checked.
- **On a mismatch it rejects with nothing changed.** The error is core's
  `VaultError` with `code: "UNEXPECTED_STATUS"`, `key` and `status`. Go by
  `code`, since `host.cjs` exports no error class. **`key` is the item that did
  not match**, which can be a neighbour, and `status` is what it has now. They
  are checked in the order item, `after`, `before`, and the first mismatch is
  the one given.
- **An item already at the new status is a mismatch too.** So if a reply was
  lost and you try again, the second call is refused, and `status` tells you
  where the item is.
- **Give a neighbour's status when you name only one neighbour.** If the last
  card of a column was closed since you read it, dropping below it ranks the item
  among the closed ones, and it is listed somewhere else. That holds for a
  neighbour in another column too. With both named, core refuses by itself when
  only the upper one was closed, because the two are then in the wrong order. If
  both were closed, it writes, and giving both statuses prevents that.
- **With both named, you can leave it out for one in another column.** While the
  other neighbour's status is checked, a change to this one does not misplace the
  item, and you would be refusing the move for nothing.
- **Three refusals that come with these options have no `code`:** a status for a
  neighbour you did not name; a neighbour whose file cannot be read, so that its
  status is not known; and a value that is not a status, or an option name core
  does not know. An unknown option is refused rather than ignored, so that you
  never take something for checked that is not.

```ts
try {
  await service.transition(key, "in_progress", { expectedStatus: shown });
} catch (err) {
  const { code, status } = err as { code?: string; status?: Status };
  if (code !== "UNEXPECTED_STATUS") throw err;
  // Someone else moved it. It is `status` now.
}
```

It checks the status and nothing else. An item that left the status and came back
passes, and of two people ranking at once the last one still wins.

The options first ship in the release after v0.16.0. **An older `host.cjs` drops
them without an error and writes unchecked**, and `typeof` cannot tell the two
apart. An embedder that may load an older one reads the `version` in
[`embed-manifest.json`](#embed-manifestjson). With one of those, do not name the
last card alone when dropping at the end of a column: name no neighbour instead.
A process on v0.11.0 or older takes no lock, and neither does a hand edit, so
either can still get in between.

The MCP tools `vault_transition_item` and `vault_move_item` take the same names
as flat arguments. There the refusal is the message alone, which names the item
and its status. A server from v0.10.0 on that does not have them refuses the call.

### `rules.cjs`

Core's pure leaf modules, for SessionsAI's native views. It is built for
esbuild's `neutral` platform, so it cannot contain a Node builtin: it works
under `require` in the extension host and inside a webview bundle.

Its exports are these core subpaths, flattened, under the names the
`todo-vault/<subpath>` imports use. The test pins this list.

| Subpath | Exports |
|---|---|
| `todo-vault/ordering` | `BOARD_ORDER`, `backlogOrder`, `visibleBoardStatuses`, `boardLanes`, `boardColumns`, `compareByManualRank`, `groupIntoBands` |
| `todo-vault/item-form` | `legalParents`, `CHILD_TYPES`, `STICKY_FIELDS`, `initialValues`, `validParent`, `reseed`, `toInput`, `canCreate` |
| `todo-vault/link-rows` | `removeLinkArgs`, `relabelLinkArgs`, `labelChanged` |
| `todo-vault/open-target` | `ALLOWED_EXTERNAL_SCHEMES`, `EXECUTABLE_EXTENSIONS`, `classifyOpen` |
| `todo-vault/handoff` | `isHandoff` |
| `todo-vault/description` | `parseDescription`, `serializeDescription`, `isLosslessDescription` |
| `todo-vault/description-editor` | `docFromBlocks`, `blocksFromDoc` |
| `todo-vault/constants` | `isClosed`, `DONE_STATUSES`, `ITEM_TYPES`, `STATUSES`, `PRIORITIES`, `CADENCES`, `LINK_TYPES`, `SYNC_STATES`, `AGENDA_SCOPES`, `UMBRELLA_LABEL`, `TRANSITIONS`, `PROJECT_KEY_RE`, `ITEM_KEY_RE`, `FRONTMATTER_ORDER`, `SCRATCH_DIR`, `SCRATCH_ID_RE`, `SCRATCH_FRONTMATTER_ORDER`, `PROJECT_FRONTMATTER_ORDER` |

`isHandoff(comment)` (TV-77) is the rule `vault_prime` and
`VaultService.prime` use to recognise a protocol HANDOFF: the first line of
the trimmed body, itself trimmed, is exactly `HANDOFF`. The match is
case-sensitive. Spaces or tabs after the word are allowed, and lines end at LF
or CRLF (a lone CR does not end one). It takes any `{ body: string }`, so a
`Comment` fits. A `rules.cjs` from 0.11.0 or earlier has no `isHandoff`, so
check `typeof rules.isHandoff === "function"` and keep a fallback until your
oldest supported build has it.

The two `description` subpaths (TV-109) are for editing an item's description
as formatted text. `parseDescription` turns the markdown into `Block`s and
`serializeDescription` writes them back. `docFromBlocks` and `blocksFromDoc`
map those blocks to and from the document a tiptap editor holds. tiptap is
neither bundled nor imported: `EditorNode` is this build's own type for a
document node, and it and tiptap's `JSONContent` accept each other.

```ts
const editor = new Editor({ extensions, content: docFromBlocks(parseDescription(source)) });
const markdown = serializeDescription(blocksFromDoc(editor.getJSON()));
```

- **Open the formatted editor only when it would change nothing by itself.**
  That takes two checks. Before loading, `isLosslessDescription(source)` must
  be `true`: it says the grammar can write the body back exactly as it is.
  Once the editor has loaded the document, and before anyone types,
  `serializeDescription(blocksFromDoc(editor.getJSON())) === source` must hold
  too. The first check does not cover the editor's document: `** bold** text`
  passes it, but the mapping moves the space out of the mark, and an editor
  merges the two runs of `**a****b**` into one. When either check fails, edit
  the markdown as plain text instead.
- **Limit the editor to what the grammar holds:** paragraphs, headings 1 to 6,
  bullet and ordered lists one level deep, quotes, code blocks, hard breaks,
  bold, italic, inline code and links, under tiptap's own names for them. In
  tiptap's StarterKit, turn off `strike`, `underline`, `horizontalRule` and
  `trailingNode`. A mark with no place in the grammar is dropped from its text.
  The desktop also swaps its list item and quote for ones that hold only
  paragraphs, so what is on screen is what will be saved. Several of tiptap's
  list commands need replacing with them:
  `apps/desktop/src/renderer/src/flat-blocks.ts` has the set.
- **`blocksFromDoc` flattens what is left and never drops a text node.** An
  editor can still nest (Tab in a list item is enough). A nested list's items
  follow the item that held them, several blocks in one list item join into
  one line, anything inside a quote becomes lines of the quote, and a node of
  an unknown type is replaced by what it holds. This is a safety net, not a
  feature: the words are kept, the nesting is not.
- **Some blank space is not read back as it was written.** A paragraph of its
  own that starts or ends with a hard break, has two hard breaks in a row, or
  holds only spaces is written with blank lines, which the next read collapses
  or takes for the end of the paragraph. No words are lost.
- **The grammar has no escaping.** Text typed as `# not a heading` or
  `*not italic*` is read back as markup, and a link address is cut at its
  first `)`.

A `rules.cjs` from 0.15.0 or earlier has none of these five functions, so
check `typeof rules.docFromBlocks === "function"` and keep the plain text
editor until your oldest supported build has them.

`rules.cjs` is about 24 KB, unminified. If it and `host.cjs` are both loaded,
the extension host holds two copies of the modules host uses as well.

### `host.d.cts` and `rules.d.cts`

TypeScript declarations for `host.cjs` and `rules.cjs`. They are `.d.cts`, not
`.d.ts`, because TypeScript pairs an import of `./host.cjs` only with
`./host.d.cts`, under every `moduleResolution`. A `host.d.ts` beside it would
never be read. So with the files side by side,

```ts
import { VaultService, type Item, type VaultSnapshot } from "./host.cjs";
import { boardColumns, classifyOpen, type Status } from "./rules.cjs";
```

is fully typed with no further configuration.

Each file is self-contained. Core's types, and the zod types core's schema is
written in, are inlined, so a consumer needs neither the `todo-vault` nor the
`zod` package. The only import left is `node:events` in `host.d.cts`, for
`VaultService`'s base class, which `@types/node` provides. `rules.d.cts`
imports nothing, so a webview's TypeScript can check it without Node types.
The inlined zod types, and the zod bundled into the `.cjs` files, are zod 4
(since TV-70; zod 3 before). A consumer that writes its own zod schemas
against these types, or passes them to a zod-aware library, should use zod 4
too; one that only reads `Item` and the other plain data types is unaffected.
The zod in `host.cjs` and `mcp-server.cjs` carries its English messages
only (TV-73): its other locales are left out of the build, which keeps about
360 KB out of each bundle. Neither bundle exports zod, so this changes no
message a consumer sees.

Each file exports exactly what its `.cjs` exports at runtime, plus types:

- the types the same source exports: for `host.d.cts`, the types listed under
  `host.cjs`; for `rules.d.cts`, the leaf modules' types (`Status`,
  `Priority`, `ItemType`, `Cadence`, `LinkType`, `SyncState`, `AgendaScope`,
  `BacklogRow`, `BoardLane`, `RowGroup`, `LinkRow`, `RelabelLinkArgs`,
  `ItemFormValues`, `ItemFormSeed`, `OpenTarget`, `OpenDecision`, `Block`,
  `Inline`, `EditorNode`);
- in both files, core's plain data types, by name (TV-66):

  | Type | What it is |
  |---|---|
  | `Item` | An item: its frontmatter plus `description`, the markdown body |
  | `Project` | A project, likewise |
  | `Comment` | One entry of `Item["comments"]` |
  | `Link` | One entry of `Item["links"]` |
  | `Attachment` | One entry of `Item["attachments"]` |
  | `ScratchNote` | A scratch pad note: `id`, `created`, `text` |
  | `Status`, `ItemType`, `Priority`, `Cadence` | The item enums' unions |
  | `LinkType` | `Link["type"]` |
  | `SyncState` | `Item["sync"]["state"]` |

  These are types only: neither `.cjs` gained a runtime export, which is why
  `manifestVersion` stayed 1. Each is the field list this build knows, with
  no index signature for the unknown fields a vault file may carry.

Core's other types are declared in the files but not exported, so they are
not part of this contract. Reach them through what is exported, e.g.
`Item["sync"]`.

The files are built by `dts-bundle-generator` from `packages/host/src` and
core's built declarations. The test pins both export lists, reading each file
with the TypeScript compiler, and type-checks a consumer that imports both
from a folder with no `node_modules` above it, with `skipLibCheck` off. The
consumer fails if `Item`, `Project` or `Status` from either file is `any`.

### `THIRD-PARTY-NOTICES.txt`

todo-vault's own MIT notice, then one entry for each bundled package: its
name, version, SPDX license, which bundles and declaration files contain it,
and the full text of its LICENSE file (and its NOTICE file, if it has one). It
travels with the bundles, as those licenses require. zod is listed in the two
declaration files as well as in the bundles, since its types are inlined there.

### `embed-manifest.json`

Pretty-printed UTF-8 JSON describing the build.

| Field | Type | Meaning |
|---|---|---|
| `manifestVersion` | `number` | `1`. Bumped only on a breaking change to this contract. |
| `version` | `string` | `packages/core/package.json`'s version, e.g. `"0.9.0"`. Equal to the server's `serverInfo.version`. |
| `sha` | `string \| null` | `git rev-parse HEAD` at build time, 40 lowercase hex characters. `null` when git was unavailable. |
| `dirty` | `boolean` | `true` when `git status --porcelain` listed changes at build time, so `sha` does not describe the files exactly. Always `false` for CI and tag builds, which run on a clean checkout. `false` when `sha` is `null`. |
| `builtAt` | `string` | ISO-8601 UTC, e.g. `"2026-12-10T12:00:00.000Z"`. |
| `node` | `string` | The esbuild target the bundles were built for, e.g. `"node24"`. |
| `files` | `Array<{ name: string; bytes: number; sha256: string }>` | The six other files (the manifest does not list itself), sorted by name in code-unit order, so `THIRD-PARTY-NOTICES.txt` comes first. `sha256` is 64 lowercase hex characters. |

## Node floor

The default target is `node24`, SessionsAI's floor (VS Code ^1.123.0, Electron
42, Node 24). Any `node24` or later is accepted, since core's `engines` is
`>=24`. The test suite runs the bundles on Node 24 and 26 in CI.

## Compatibility

A consumer of the manifest must ignore fields it does not know, and must refuse a `manifestVersion` greater than the one it knows.

Adding a field to the manifest, an export to `host.cjs` or `rules.cjs`, or a
file to the folder never bumps `manifestVersion`, so an older SessionsAI keeps
syncing and ignores what it does not know. Renaming or removing a file, an
export or a field, or changing a field's type, bumps it, and an older
SessionsAI then refuses the sync loudly rather than vendoring half a contract.

The vault data is unaffected by any of this: the bundles read and write the
format in [`SCHEMA.md`](SCHEMA.md), like any other build of core. An embedded
server and the desktop app at different versions on one vault is the usual
mixed-build case, and the manifest's `version` and `sha` are what let
SessionsAI show which build it is running.

Concurrent writes from separate processes (an embedded `VaultService`, MCP
servers, the desktop app) are guarded by the vault's write lock from
v0.12.0 on (TV-79, SCHEMA.md "Concurrency"): each write to an
existing item re-reads it from disk under `.write-lock/`, so a write to one
field never reverts another process's write to a different field. Two writes
to the *same* field stay last-write-wins: both land, the later one stays. A
process running 0.11.0 or older takes no lock, so while one writes the same
vault, its writes can still revert fields; vendor a bundle with the lock
before relying on it. No new export or file: the guard is inside core, and a
write that cannot get the lock in 30 seconds rejects with a `VaultError` whose
message names the lock. A write refused because the vault folder cannot be
written to rejects with a plain `Error` instead, not a `VaultError`: its
`code` is the errno name (`EPERM`, `EACCES` or `EROFS`), and after v0.15.0 its
message names the folder.

**A write to an item whose file cannot be read is refused**, from the release
after v0.14.0 (TV-127). It rejects with core's `VaultError`, and nothing was
changed: the file is byte for byte as it was. There is no code to test for. The
message names the file and the reason, so show it as it is:

```
ACME-1 was not changed, because its file cannot be read. Fix that first, or try again if another program has the file open: items/ACME-1.md: Frontmatter is not valid YAML: …
```

Up to v0.14.0 the write could replace the file with the copy in memory and
resolve. Two cases differ. `updateItems` still resolves, with the item in
`skipped` and this message as its `reason`. And if the file breaks while an
attachment is being copied, the copy stays in `attachments/`, not recorded on
the item, and the message says so. SCHEMA.md "Concurrency" has the rules.
