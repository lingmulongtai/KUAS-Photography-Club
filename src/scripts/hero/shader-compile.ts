/**
 * Bound Three.js compileAsync() so a lost WebGL context or stalled KHR_parallel_shader_compile
 * completion poll never leaves scene readiness hanging indefinitely.
 */
export async function compileWithTimeout(
  runAsync: () => Promise<unknown>,
  gl?: { isContextLost?: () => boolean } | null,
  timeoutMs = 12000,
): Promise<void> {
  if (gl?.isContextLost?.()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(runAsync).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
