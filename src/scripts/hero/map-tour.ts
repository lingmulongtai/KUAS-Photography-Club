export const MAP_TOUR_STORAGE_KEY = 'kuas-map-tour-v1';

export interface TourRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TourViewport {
  width: number;
  height: number;
  insetTop?: number;
  insetRight?: number;
  insetBottom?: number;
  insetLeft?: number;
}

export interface Step1Placement {
  left: number;
  top: number;
}

export interface Step2Placement {
  left: number;
  top: number;
  tailX: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function overlapArea(a: TourRect, b: TourRect): number {
  const x = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  if (x <= 0) return 0;
  const y = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return y > 0 ? x * y : 0;
}

function totalOverlap(candidate: TourRect, avoid: readonly TourRect[]): number {
  let sum = 0;
  for (const r of avoid) sum += overlapArea(candidate, r);
  return sum;
}

/**
 * Place Step 1 cleanly inside the viewport over the open scenery while avoiding
 * the viewpoint/spot picker and time control on every screen size down to 320 px.
 */
export function computeStep1Placement(
  viewport: TourViewport,
  bubble: { width: number; height: number },
  avoid: readonly TourRect[],
  options: { topBandBottom?: number; skyTop?: number; skyBottom?: number; skyLeft?: number } = {},
): Step1Placement {
  const padL = Math.max(10, viewport.insetLeft ?? 0);
  const padR = Math.max(10, viewport.insetRight ?? 0);
  const padT = Math.max(10, viewport.insetTop ?? 0);
  const padB = Math.max(10, viewport.insetBottom ?? 0);

  const maxLeft = Math.max(padL, viewport.width - bubble.width - padR);
  const maxTop = Math.max(padT, viewport.height - bubble.height - padB);
  const centerX = clamp((viewport.width - bubble.width) / 2, padL, maxLeft);

  const topFloor = clamp((options.topBandBottom ?? 160) + 12, padT, maxTop);
  const skyTop = options.skyTop ?? viewport.height - padB;
  const skyBottom = options.skyBottom ?? viewport.height - padB;

  const candidates: Step1Placement[] = [];

  // 1. Viewport center (horizontally & vertically centered, clamped cleanly below top controls).
  const centerY = clamp((viewport.height - bubble.height) / 2, topFloor, maxTop);
  candidates.push({ left: centerX, top: centerY });

  // 2. Centered vertically inside the open scenery band between top controls and sky control.
  if (skyTop - topFloor >= bubble.height + 8) {
    const bandMid = topFloor + (skyTop - topFloor - bubble.height) / 2;
    candidates.push({ left: centerX, top: clamp(bandMid, padT, maxTop) });
  }

  // 2. Right below top controls, horizontally centered.
  candidates.push({ left: centerX, top: topFloor });

  // 3. Desktop/tablet: just left of the sky panel, or upper-right open scenery.
  if (typeof options.skyLeft === 'number') {
    candidates.push({ left: clamp(options.skyLeft - bubble.width - 14, padL, maxLeft), top: topFloor });
  }
  candidates.push({ left: maxLeft, top: topFloor });
  candidates.push({ left: maxLeft, top: clamp(padT + 84, padT, maxTop) });
  candidates.push({ left: padL, top: clamp(topFloor, padT, maxTop) });

  // 4. Below the mobile sky toggle (e.g. 320x568 where the upper band is tight).
  candidates.push({ left: centerX, top: clamp(skyBottom + 10, padT, maxTop) });
  candidates.push({ left: centerX, top: maxTop });

  let best = candidates[0];
  let bestScore = Infinity;
  for (const c of candidates) {
    const rect: TourRect = { left: c.left, top: c.top, width: bubble.width, height: bubble.height };
    const area = totalOverlap(rect, avoid);
    if (area === 0) return c;
    if (area < bestScore) {
      bestScore = area;
      best = c;
    }
  }
  return best;
}

/**
 * Anchor Step 2's speech bubble beneath the header tabs (or MENU button on narrow screens),
 * clamping the bubble strictly inside the viewport while aiming the tail at the target centre.
 */
export function computeStep2Placement(
  viewport: TourViewport,
  bubble: { width: number; height: number },
  target: TourRect,
): Step2Placement {
  const padL = Math.max(10, viewport.insetLeft ?? 0);
  const padR = Math.max(10, viewport.insetRight ?? 0);
  const padT = Math.max(10, viewport.insetTop ?? 0);
  const padB = Math.max(10, viewport.insetBottom ?? 0);

  const maxLeft = Math.max(padL, viewport.width - bubble.width - padR);
  const maxTop = Math.max(padT, viewport.height - bubble.height - padB);

  const targetCenterX = target.left + target.width / 2;
  const left = clamp(targetCenterX - bubble.width / 2, padL, maxLeft);
  const top = clamp(target.top + target.height + 14, padT, maxTop);
  const tailMargin = Math.min(28, Math.max(16, bubble.width * 0.14));
  const tailX = clamp(targetCenterX - left, tailMargin, Math.max(tailMargin, bubble.width - tailMargin));

  return { left, top, tailX };
}

export function readTourSeen(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(MAP_TOUR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markTourSeen(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(MAP_TOUR_STORAGE_KEY, '1');
  } catch {
    // Storage may be blocked; the tour still works for this visit.
  }
}
