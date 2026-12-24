# @todo-vault/host

The vault service a UI host runs: the open `Vault`, a chokidar watcher, the
queue that serializes writes, reloads and snapshots, and the attach and
Jira-map helpers. It needs Node, `chokidar` and `todo-vault`, and nothing from
Electron or VS Code, so the desktop app's main process and SessionsAI's
extension host can both run it (TV-48).

It is a separate workspace rather than part of core so that `chokidar` does not
ship to every MCP server, which never watches.

## Exports

One entry, `@todo-vault/host` (ESM, `dist/index.js`):

- `VaultService`, the class.
- Types: `VaultSnapshot`, `ProjectSummary`, `AgendaView`, `AgendaScope`,
  `AttachPathsResult`, `RefreshResult`, `RelatedItems`, `VaultServiceOptions`,
  and `LinkRow` (re-exported from `todo-vault/link-rows`).

Core's own types (`Item`, `Status`, ...) come from `todo-vault`; they are not
re-exported here.

## What a host does

- **Construct it** with `new VaultService({ log })`. `log(message, err)`
  receives the failures no caller can be handed (a watcher error, a reload after
  a file change that failed). It defaults to `console.error`.
- **Pass the sync roots** with `useSyncedRoots(roots)` before `open` or `init`.
  Finding OneDrive folders is the host's job (the desktop reads the environment
  and the registry). With none, a drop with `copy` set copies a OneDrive file in
  instead of linking it where it lives.
- **Listen** with `onChanged(snapshot => ...)`, which returns an unsubscribe
  function, or `on("changed", ...)`. It fires for changes the watcher sees,
  debounced, including the service's own writes. Changes that arrive while a
  reload is still waiting its turn share that reload and its one event. A
  caller that writes gets the result back and asks for `snapshot()` itself.
  Subscribe before `open`, which may be followed by one event for a change made
  while the watcher was starting.
- **Treat snapshots as read-only.** An unchanged item is the same object in each
  one.
- **Check before a write** with `refresh()`, then `read(fn)`. It re-reads the
  vault without the git status a `snapshot()` also gathers. Both read only the
  files that changed; `reload()` reads them all.
- **Call `close()` when the host shuts down, and await it.** It stops the
  watcher, whose handles keep the process busy and, on Windows, hold the
  vault's folders open. It then waits for what is already running to finish:
  queued writes, reloads and snapshots, `getHistory`'s `git log`, and an
  `open` part-way through. After it resolves, no `git` child of the service is
  running and no `changed` event follows. A closed service refuses everything
  after that, and stays closed, so open another vault with a new
  `VaultService`. `stopWatching()` only pauses the watcher. It does not wait
  for work in flight.

## Bundling

ESM output from `tsc`, like core. A CommonJS consumer bundles it:

```
esbuild packages/host/src/index.ts --bundle --platform=node --format=cjs
```

with `todo-vault` and `chokidar` bundled in. `test/bundle.test.ts` does exactly
that, asserts there are no warnings and nothing external but Node builtins, then
`require`s the result and opens a vault through it.

Node 24 or later, as for the rest of the workspace.
