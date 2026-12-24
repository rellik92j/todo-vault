/**
 * `@todo-vault/host`: the vault service a UI host runs, with no Electron in it.
 *
 * The desktop app's main process and SessionsAI's extension host both run
 * `VaultService` (TV-48). Core stays free of `chokidar`, since the MCP server
 * never watches; the watcher, the write queue and snapshot production live here.
 * Core's own types (`Item`, `Status`, …) are imported from `todo-vault`, not
 * re-exported, so there is one spelling of each.
 */
export { VaultService } from "./vault-service.js";
export type { AttachPathsResult, RefreshResult, RelatedItems, VaultServiceOptions } from "./vault-service.js";
export type { AgendaScope, AgendaView, ProjectSummary, VaultSnapshot } from "./snapshot.js";
export type { LinkRow } from "todo-vault/link-rows";
// Named by VaultService.prime's signature (TV-74), so re-exported the way LinkRow is.
export type { AgentMatch, HeldItem, ReviewRequest, SessionStart, SessionStartOptions } from "todo-vault";
// Named by VaultService.getDependencies's signature (TV-78), re-exported the same way.
export type { DependencyRow, ItemDependencies } from "todo-vault";
