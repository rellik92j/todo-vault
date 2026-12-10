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
empties `dist-embed/` at the repo root (gitignored) and writes exactly the five
files below into it. The build fails, rather than writing a bundle that might
not work, when esbuild reports any warning, when anything other than a Node
builtin is left external, or when a bundled package has no license file or a
license outside MIT, ISC, BSD-2-Clause, BSD-3-Clause and Apache-2.0.

`scripts/build-embed.test.mts` runs the same build in every `npm test` and
checks each file, as described under each heading below.

## CI and releases

`.github/workflows/embed.yml` runs on every PR and push to `main`, on Node 24
and 26: `npm run build:embed`, then `scripts/smoke-embed.mts dist-embed`, which
copies the built folder away from `node_modules`, checks it against its
manifest, opens a temporary vault through `host.cjs`, and runs `mcp-server.cjs`
through `initialize`, `tools/list` and `vault_ready` with `VAULT_GIT=1`. The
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
- `VAULT_GIT=1`: commit every write to git.
- The transport is stdio. `serverInfo.version` in the `initialize` reply is the
  manifest's `version`.

### `host.cjs`

`packages/host` with core and chokidar bundled in, for an extension host:
`require("./host.cjs")`.

Its only runtime export is the `VaultService` class:

- `new VaultService(options?)`, where `options` is `{ log?: (message, err) => void }`.
- static `isEmptyish(dir)`.
- instance: `onChanged(listener)` (returns an unsubscribe function), `root`,
  `isOpen`, `open`, `init`, `reload`, `snapshot`, `stopWatching`, `listItems`,
  `getAgenda`, `getRelated`, `getHistory`, `createItem`, `updateItem`,
  `updateItems`, `transition`, `tick`, `moveItem`, `addComment`, `addLink`,
  `removeLink`, `relabelLink`, `attachPaths`, `deleteItem`, `restoreItem`,
  `listTrash`; the scratch pad (`listScratch`, `addScratch`, `updateScratch`,
  `removeScratch`, `listTrashedScratch`, `promoteScratch`, `restoreScratch`);
  projects (`createProject`, `updateProject`, `moveProject`, `hideProject`,
  `unhideProject`); `itemPath`, `resolveAttachment`; and the Jira and history
  methods.

The source also exports these types, which a `.cjs` cannot carry:
`VaultServiceOptions`, `VaultSnapshot`, `ProjectSummary`, `AgendaView`,
`AgendaScope`, `AttachPathsResult`, `RelatedItems`, `LinkRow`. The embed ships
no `.d.ts` files yet (TV-63).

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
| `todo-vault/constants` | `isClosed`, `DONE_STATUSES`, `ITEM_TYPES`, `STATUSES`, `PRIORITIES`, `CADENCES`, `LINK_TYPES`, `SYNC_STATES`, `AGENDA_SCOPES`, `UMBRELLA_LABEL`, `TRANSITIONS`, `PROJECT_KEY_RE`, `ITEM_KEY_RE`, `FRONTMATTER_ORDER`, `SCRATCH_DIR`, `SCRATCH_ID_RE`, `SCRATCH_FRONTMATTER_ORDER`, `PROJECT_FRONTMATTER_ORDER` |

If `host.cjs` and `rules.cjs` are both loaded, the extension host holds two
copies of this code. It is about 12 KB.

### `THIRD-PARTY-NOTICES.txt`

todo-vault's own MIT notice, then one entry for each bundled package: its
name, version, SPDX license, which bundles contain it, and the full text of its
LICENSE file (and its NOTICE file, if it has one). It travels with the bundles,
as those licenses require.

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
| `files` | `Array<{ name: string; bytes: number; sha256: string }>` | The four other files (the manifest does not list itself), sorted by name in code-unit order, so `THIRD-PARTY-NOTICES.txt` comes first. `sha256` is 64 lowercase hex characters. |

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
