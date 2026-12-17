import type { Vault } from "./vault.js";
import type { Status } from "./schema.js";

/**
 * One key in an item's `dependsOn`, resolved: the item it names, by status
 * and summary, or `missing: true` for a key that names no item (an older
 * build's re-key, a hand edit, a trashed item), which counts as unmet.
 */
export type DependencyRow =
  | { key: string; status: Status; summary: string }
  | { key: string; missing: true };

/** What an item waits on, and what waits on it. */
export interface ItemDependencies {
  /** One row per `dependsOn` key, in the order the list holds them. */
  dependencies: DependencyRow[];
  /** Keys of the items whose `dependsOn` names this one, in work order. */
  dependents: string[];
}

/**
 * The `dependencies` and `dependents` of `vault_get_item`'s reply (TV-78).
 *
 * The MCP server and `VaultService.getDependencies` both call this, so the
 * tool and a host in-process cannot drift apart: the TV-55/TV-77 pattern of
 * one rule with two callers.
 *
 * Reads the vault as it is in memory; a caller that needs it fresh loads
 * first. An unknown key throws core's VaultError, as `vault_get_item` does:
 * `dependencies` is resolved first, through `getItem`, so the error is the
 * same one the tool has always given.
 */
export function itemDependencies(vault: Vault, key: string): ItemDependencies {
  const dependencies: DependencyRow[] = vault
    .dependencies(key)
    .map(({ key: dep, item: blocker }) =>
      blocker
        ? { key: dep, status: blocker.status, summary: blocker.summary }
        : { key: dep, missing: true as const },
    );
  return { dependencies, dependents: vault.dependents(key).map((i) => i.key) };
}
