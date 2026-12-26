/**
 * Pasting several lines into a scratch box is ambiguous: one note, or one per
 * line? So the box asks once, and this decides whether there is anything to ask
 * about. Nothing is guessed from punctuation: a line that looks like code is not
 * treated as code, and prose with parentheses is not treated as a snippet.
 */

/**
 * Past this many lines no split is offered. Each note is its own file and its own
 * commit, so splitting a pasted log into two hundred of them would hang the
 * window for as long as that takes, and nobody pasting a log wants that.
 */
export const SPLIT_MAX_LINES = 50;

/**
 * The lines still to add after a split stopped part-way.
 *
 * Notes are added last line first, so a failure after `saved` of them leaves the
 * *first* `lines.length - saved` lines unsaved. Offering the whole list again
 * would save the ones that already exist a second time.
 */
export function remainingAfter(lines: string[], saved: number): string[] {
  return lines.slice(0, Math.max(0, lines.length - saved));
}

/**
 * The pasted text without the lines that were saved, for the box it sits in: the
 * same lines `remainingAfter` leaves, as they were pasted. If the paste ended in
 * a line break so does what is left, since what was typed below it follows.
 */
export function textRemainingAfter(text: string, saved: number): string {
  const raw = text.split("\n");
  const endsLine = raw[raw.length - 1].trim() === "";
  for (let left = saved; left > 0 && raw.length > 0; ) {
    if (raw.pop()!.trim() !== "") left -= 1;
  }
  const left = raw.join("\n");
  return endsLine && left !== "" && !left.endsWith("\n") ? `${left}\n` : left;
}

/**
 * What the banner says when a split stopped part-way. The refusal on its own is
 * about one line, and says nothing was changed when some lines had been added.
 */
export function splitStopped({
  message,
  otherVault,
  saved,
  total,
  root,
}: {
  message: string;
  /** It stopped because another vault was opened, which `message` then says. */
  otherVault: boolean;
  saved: number;
  total: number;
  /** The vault the lines were for. */
  root: string;
}): string {
  if (saved === 0) return message;
  const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
  const left = total - saved;
  const rest = `The other ${left === 1 ? "line is" : `${left} lines are`} still in the box there.`;
  return otherVault
    ? `${saved} of the ${total} pasted lines ${saved === 1 ? "was" : "were"} added to ${name} before another vault was opened. ${rest}`
    : `${message} (${saved} of ${total} lines were added to ${name}.) ${rest}`;
}

/** Line breaks as a textarea holds them, whatever the clipboard used. */
export function normalizePaste(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * The notes a paste would become if the person says to split it, or null when it
 * should simply be one note and nothing needs asking.
 *
 * It is one note when it has fewer than two lines with something on them (blank
 * lines are never notes), when any line opens a code fence, or when every line is
 * indented, which is how a pasted snippet or a block of config arrives. The lines
 * come back trimmed.
 */
export function splitPaste(text: string): string[] | null {
  const raw = normalizePaste(text).split("\n");
  const lines = raw.filter((line) => line.trim() !== "");

  if (lines.length < 2 || lines.length > SPLIT_MAX_LINES) return null;
  if (raw.some((line) => line.trimStart().startsWith("```"))) return null;
  if (lines.every((line) => /^[ \t]/.test(line))) return null;

  return lines.map((line) => line.trim());
}
