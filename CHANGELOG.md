# Changelog

All notable changes to the app, the `vault` CLI and the MCP server. They share
one version: the four packages are built and shipped together, and
`scripts/versions.mts` fails the test suite if their `package.json` files
disagree.

The format follows [Keep a Changelog](https://keepachangelog.com/). Until 1.0.0
the version is pre-1.0 semver: 1.0.0 is reserved for freezing the vault file
format (`SCHEMA.md`) and the MCP tool names and shapes.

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
