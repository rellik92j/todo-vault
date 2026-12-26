import type { VaultSnapshot } from "@shared/api";

/** Whether `now` is another opening of a vault than `before`, so that a switch has happened. */
export function hasMovedOn(before: VaultSnapshot | null, now: VaultSnapshot | null): boolean {
  return now !== null && (now.root !== before?.root || now.opening !== before.opening);
}

/**
 * Which snapshot the window shows, when `incoming` arrives and `shown` is up.
 *
 * Replies and pushes can arrive out of order across a switch: one that was
 * taken of the vault just left must not bring that vault back on screen
 * (TV-128). `opening` rises each time the host opens a vault, so the higher one
 * is the vault that is open now. The path would not do: a vault can be left and
 * come back to.
 *
 * Within one opening, a newly arrived snapshot replaces the old one, as ever.
 * The reply to the switch itself is the exception. It was taken first, so
 * anything else already here from that opening is at least as new.
 */
export function adoptSnapshot(
  shown: VaultSnapshot | null,
  incoming: VaultSnapshot,
  { switchReply = false } = {},
): VaultSnapshot {
  // A host written before `opening` cannot say. Then the last one wins, as it did.
  if (shown?.opening === undefined || incoming.opening === undefined) return incoming;
  if (incoming.opening < shown.opening) return shown;
  if (incoming.opening === shown.opening && switchReply) return shown;
  return incoming;
}
