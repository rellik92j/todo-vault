# Changelog

All notable changes to the app, the `vault` CLI and the MCP server. They share
one version: the four packages are built and shipped together, and
`scripts/versions.mts` fails the test suite if their `package.json` files
disagree.

The format follows [Keep a Changelog](https://keepachangelog.com/). Until 1.0.0
the version is pre-1.0 semver: 1.0.0 is reserved for freezing the vault file
format (`SCHEMA.md`) and the MCP tool names and shapes.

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
