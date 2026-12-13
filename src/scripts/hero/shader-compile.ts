/**
 * Bound Three.js compileAsync() so a lost WebGL context (or a startup timeout)
 * never leaves scene readiness hanging indefinitely.
 * Pass `timeoutMs <= 0` when the live scene is already running so callers wait
 * until every program is truly ready (exiting early only on context loss) instead
 * of adding an unlinked object that would stall the next draw frame.
 */
export async function compileWithTimeout(
  runAsync: () => Promise<unknown>,
  gl?: { isContextLost?: () => boolean } | null,
  timeoutMs = 12000,
): Promise<void> {
  if (gl?.isContextLost?.()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lostPoll: ReturnType<typeof setInterval> | undefined;
  try {
    const compilePromise = Promise.resolve().then(runAsync).then(() => undefined);
    const guards: Promise<void>[] = [compilePromise];
    if (timeoutMs > 0) {
      guards.push(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      );
    }
    if (gl?.isContextLost) {
      guards.push(
        new Promise<void>((resolve) => {
          lostPoll = setInterval(() => {
            if (gl.isContextLost?.()) resolve();
          }, 250);
        }),
      );
    }
    await Promise.race(guards);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (lostPoll !== undefined) clearInterval(lostPoll);
  }
}
