/**
 * Bound Three.js compileAsync() so a lost WebGL context (or a startup timeout)
 * never leaves scene readiness hanging indefinitely.
 * Pass `timeoutMs <= 0` when the live scene is already running so callers wait
 * until every program is truly ready (exiting early only on context loss) instead
 * of adding an unlinked object that would stall the next draw frame.
 */
// Live scene: wait for the real link, but never forever if a driver's completion poll stalls.
export const LIVE_COMPILE_SAFETY_MS = 60000;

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

const guardedContexts = new WeakSet<object>();

/**
 * Dev-only guard: warn when a WebGL program links lazily inside Three's renderBufferDirect
 * after the scene is already live, which risks multi-second D3D11 stalls on first draw.
 */
export function installDevLazyLinkGuard(
  gl: Pick<WebGLRenderingContext, 'linkProgram'> | null | undefined,
  isLive: () => boolean,
  warn: (...args: unknown[]) => void = console.warn,
): void {
  if (!gl || typeof gl.linkProgram !== 'function' || guardedContexts.has(gl)) return;
  guardedContexts.add(gl);
  const original = gl.linkProgram;
  gl.linkProgram = function (program: WebGLProgram) {
    if (isLive()) {
      const stack = new Error().stack ?? '';
      if (/renderBufferDirect/.test(stack)) {
        warn(
          '[hero] WebGL program linked lazily inside renderBufferDirect while scene is live; precompile via prepare() before adding to the scene.',
          stack.split('\n').slice(1, 8).join('\n'),
        );
      }
    }
    return original.call(this, program);
  };
}
