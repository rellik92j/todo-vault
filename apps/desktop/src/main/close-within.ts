/**
 * Wait for `close()`, but never longer than `ms`.
 *
 * Quit awaits VaultService.close() so a write or git command in flight
 * finishes instead of being cut off. close() has no timeout of its own (a
 * `git commit` that hangs holds it up), so the app races it against a timer
 * and quits anyway. Never rejects: whatever close() does, quit goes on.
 */
export async function closeWithin(
  close: () => Promise<void>,
  ms: number,
): Promise<"closed" | "timed-out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), ms);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(close)
        .then(() => "closed" as const),
      timeout,
    ]);
  } catch (err) {
    console.error("[main] closing the vault service failed:", err);
    return "closed";
  } finally {
    clearTimeout(timer);
  }
}
