/**
 * Pure touch gesture helpers for mobile flight controls (Eagle, Airliner, Cat).
 *
 * Touch screen split:
 * - Upper region (`relY < FLIGHT_LOOK_ZONE_RATIO`): single-finger drag orbits/looks camera,
 *   double-tap smoothly resets orbit & zoom back behind the vehicle.
 * - Lower region (`relY >= FLIGHT_LOOK_ZONE_RATIO`): single-finger drag steers the vehicle
 *   (identical to existing thumb steering).
 * - Two-finger pinch anywhere on the flight canvas zooms smoothly in/out (`ratio > 1` fingers
 *   spreading apart zooms in closer; `ratio < 1` fingers pinching together zooms out farther).
 */

/** Fraction of stage height reserved at the top for single-finger touch camera orbit/look. */
export const FLIGHT_LOOK_ZONE_RATIO = 0.48;

export type FlightTouchZone = 'look' | 'steer';

export interface FlightTouchTap {
  x: number;
  y: number;
  atMs: number;
}

/** Classify whether a touch `clientY` inside `[rectTop, rectTop + rectHeight]` starts camera look or steering. */
export function classifyFlightTouchZone(
  clientY: number,
  rectTop: number,
  rectHeight: number,
  lookRatio = FLIGHT_LOOK_ZONE_RATIO,
): FlightTouchZone {
  if (!Number.isFinite(clientY) || !Number.isFinite(rectTop) || !Number.isFinite(rectHeight) || rectHeight <= 0) {
    return 'steer';
  }
  const relY = (clientY - rectTop) / rectHeight;
  return relY < lookRatio ? 'look' : 'steer';
}

/**
 * Viewport-scaled orbit/look sensitivity in degrees per CSS pixel.
 * On narrow phone screens, a comfortable upper-half swipe smoothly sweeps ~140-170 deg.
 */
export function computeFlightOrbitSensitivity(
  viewportWidth: number,
  viewportHeight: number,
  isTouch: boolean,
): { yawDegPerPx: number; pitchDegPerPx: number } {
  if (!isTouch) {
    return { yawDegPerPx: 0.36, pitchDegPerPx: 0.28 };
  }
  const refSpan = Math.max(320, Math.min(Number.isFinite(viewportWidth) ? viewportWidth : 390, Number.isFinite(viewportHeight) ? viewportHeight : 844));
  const yawDegPerPx = Math.max(0.36, Math.min(0.56, 175 / refSpan));
  const pitchDegPerPx = Math.max(0.26, Math.min(0.42, 125 / refSpan));
  return { yawDegPerPx, pitchDegPerPx };
}

/**
 * Compute per-event two-finger pinch ratio (`afterDist / beforeDist`) with noise & spike guards.
 * - `> 1`: fingers spread apart (zoom in / move closer)
 * - `< 1`: fingers pinched together (zoom out / pull farther away)
 */
export function computePinchZoomRatio(prevDist: number, nextDist: number): number | null {
  if (!Number.isFinite(prevDist) || !Number.isFinite(nextDist) || prevDist < 6 || nextDist < 6) {
    return null;
  }
  const raw = nextDist / prevDist;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const clamped = Math.max(0.7, Math.min(1.45, raw));
  return Math.abs(clamped - 1) > 1e-4 ? clamped : null;
}

/** Detect an intentional double-tap in the upper camera zone to reset orbit & zoom. */
export function isFlightDoubleTap(
  prevTap: FlightTouchTap | null,
  clientX: number,
  clientY: number,
  nowMs: number,
  maxIntervalMs = 320,
  maxDistancePx = 28,
): boolean {
  if (!prevTap) return false;
  const dt = nowMs - prevTap.atMs;
  if (dt < 0 || dt > maxIntervalMs) return false;
  return Math.hypot(clientX - prevTap.x, clientY - prevTap.y) <= maxDistancePx;
}
