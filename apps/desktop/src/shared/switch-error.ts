/**
 * What the window says when neither the new vault nor the old one can be read
 * after a failed switch. Both sides are here because the old one is often
 * readable again a moment later: the window then shows it by itself, and half of
 * this message is no longer true.
 */
const AGAIN = " could not be opened again either: ";

/** `failed` is the sentence about the new vault, `reason` why `name` did not open again. */
export function neitherOpened(failed: string, name: string, reason: string): string {
  return `${failed} ${name}${AGAIN}${reason} Choose a folder to go on.`;
}

/** The new vault did not open, and the old one is what is open. */
export function stillOpen(failed: string, name: string): string {
  return `${failed} ${name} is still open.`;
}

/**
 * What is left to say once the vault at `root` is on screen after all. Null when
 * the message was not `neitherOpened` about that vault.
 */
export function onceReadable(message: string, root: string): string | null {
  const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
  const at = message.indexOf(` ${name}${AGAIN}`);
  return at === -1 ? null : stillOpen(message.slice(0, at), name);
}
