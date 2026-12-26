/**
 * Long work done in short slices (TV-157).
 *
 * The work is a generator that yields wherever it can be interrupted. Run with
 * `finish` it is an ordinary synchronous call; run with `inSlices` it lets the
 * process do other things in between. The desktop app and SessionsAI's
 * extension host both read a vault on the thread that everything else waits for.
 */
export type Steps<T> = Generator<void, T, void>;

/** Run to the end without stopping. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** How long to hold the event loop before letting go of it: under one frame. */
const SLICE_MS = 10;

/** Run to the end, letting the event loop turn every `SLICE_MS`. */
export async function inSlices<T>(steps: Steps<T>): Promise<T> {
  let since = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - since < SLICE_MS) continue;
    // Not a promise or nextTick: those run before any I/O or timer gets a turn.
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  }
}
