import path from "node:path";

import type { VaultSnapshot } from "../shared/api.js";
import { neitherOpened, stillOpen } from "../shared/switch-error.js";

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
      throw new Error(neitherOpened(failed, path.basename(before), reason(back)));
    }
    throw new Error(stillOpen(failed, path.basename(before)));
  }
}

/**
 * Which vault the next start opens: the last one the window showed.
 *
 * With no vault open before, one that cannot be read stays the open one, and the
 * window shows it by itself once it can be. Remembering it at the failure would
 * give up a vault that worked for one that may never.
 */
export class LastShown {
  private unread: string | undefined;

  constructor(private readonly remember: (root: string) => Promise<void>) {}

  async opened(root: string): Promise<void> {
    this.unread = undefined;
    await this.remember(root);
  }

  /** A switch failed, and left the vault at `root` open. */
  failed(before: string | undefined, root: string | undefined): void {
    if (before === undefined) this.unread = root;
  }

  /** A snapshot of the vault at `root` is on its way to the window. */
  async shown(root: string): Promise<void> {
    if (root === this.unread) await this.opened(root);
  }
}
