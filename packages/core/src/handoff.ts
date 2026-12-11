/**
 * The protocol's HANDOFF rule, on its own (TV-77).
 *
 * `vault_prime` and `VaultService.prime` use it to find an item's latest
 * handoff. It used to live in session-start.ts, which imports the vault and
 * so is not a leaf, and SessionsAI had to copy the one-line check to run it
 * in its own views. A copied rule drifts. Here it has no imports at all, so
 * it is exposed as `todo-vault/handoff` and ships in the embed's `rules.cjs`.
 *
 * Nothing in this file may import anything at runtime: leaf-modules.test.ts
 * holds it to that.
 */

/**
 * Whether a comment is a protocol HANDOFF: the first line of its trimmed body
 * is the word HANDOFF, alone or followed by a newline. Spaces or tabs after
 * the word on that line are allowed ("HANDOFF  \nState: ..."). Prose that
 * merely starts with the word ("HANDOFF notes are...") is not one, and the
 * match is case-sensitive. Lines end at LF or CRLF; a lone CR does not end
 * one.
 *
 * It takes any `{ body: string }`, so a `Comment` fits, and so does a draft
 * that is not a comment yet.
 */
export function isHandoff(comment: { body: string }): boolean {
  const firstLine = comment.body.trim().split(/\r?\n/, 1)[0];
  return firstLine.trim() === "HANDOFF";
}
