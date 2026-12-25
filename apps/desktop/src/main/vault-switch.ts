import path from "node:path";

import type { VaultSnapshot } from "../shared/api.js";

/** The part of `VaultService` a switch uses. */
export interface Switchable {
  readonly root: string | undefined;
  open(root: string): Promise<VaultSnapshot>;
  snapshot(): Promise<VaultSnapshot>;
}

/** The error as a sentence, since another one follows it. */
function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/**
 * `VaultService.open()` makes the vault the open one before it takes the
 * snapshot, and leaves it open when that fails. Often it is only that another
 * program held a file for a moment, so the snapshot is tried once more.
 */
async function openWithRetry(
  service: Switchable,
  open: () => Promise<VaultSnapshot>,
): Promise<VaultSnapshot> {
  const before = service.root;
  try {
    return await open();
  } catch (err) {
    // The same vault as before: it never got that far.
    if (service.root === undefined || service.root === before) throw err;
    return await service.snapshot().catch(() => {
      throw err;
    });
  }
}

/**
 * Open another vault, so that a failure does not leave the new one open behind
 * a window that still shows the old one (TV-128). When the new one cannot be
 * read, the old one is opened again, and the error says which one is open.
 */
export async function switchVault(
  service: Switchable,
  open: () => Promise<VaultSnapshot>,
): Promise<VaultSnapshot> {
  const before = service.root;
  try {
    return await openWithRetry(service, open);
  } catch (err) {
    const now = service.root;
    // It never took over, so nothing has changed.
    if (now === undefined || now === before) throw err;
    const failed = `The vault ${path.basename(now)} could not be opened: ${reason(err)}`;
    if (before === undefined) throw new Error(failed);
    try {
      await openWithRetry(service, () => service.open(before));
    } catch (back) {
      throw new Error(
        `${failed} ${path.basename(before)} could not be opened again either: ${reason(back)} Choose a folder to go on.`,
      );
    }
    throw new Error(`${failed} ${path.basename(before)} is still open.`);
  }
}
