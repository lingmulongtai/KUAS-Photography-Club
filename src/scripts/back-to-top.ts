/** Unhurried: a short page takes about a second, the longest just under two. */
export const glideDuration = (distance: number) => Math.min(1800, 900 + Math.max(0, distance) * 0.12);

/** Soft start and soft landing. */
export const glideEase = (t: number) => t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;

/** Scroll to the top; the visitor's own scrolling, touch or key takes over at once. */
export function glideToTop() {
  const from = scrollY;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    scrollTo(0, 0);
    return;
  }
  const duration = glideDuration(from), start = performance.now();
  const takeover = new AbortController();
  for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    addEventListener(type, () => takeover.abort(), { passive: true, signal: takeover.signal });
  }
  const step = (now: number) => {
    if (takeover.signal.aborted) return;
    const t = Math.min(1, Math.max(0, now - start) / duration);
    scrollTo(scrollX, from * (1 - glideEase(t)));
    if (t < 1) requestAnimationFrame(step);
    else takeover.abort();
  };
  requestAnimationFrame(step);
}
