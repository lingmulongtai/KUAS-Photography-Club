/**
 * Pure touch gesture helpers for mobile flight controls (Eagle, Airliner, Cat).
 *
 * Touch screen split:
 * - Upper region (`relY < lookRatio`): single-finger drag orbits/looks camera with smooth
 *   velocity-scaled flick inertia on release; double-tap smoothly resets orbit & zoom.
 * - Lower region (`relY >= lookRatio`): single-finger drag steers the vehicle with a
 *   circular radial deadzone, progressive precision curve, and floating thumb-stick ring.
 * - Two-finger pinch anywhere on the flight canvas zooms smoothly in/out (`ratio > 1` fingers
 *   spreading apart zooms in closer; `ratio < 1` fingers pinching together zooms out farther).
 */

/** Default portrait fraction of stage height reserved at the top for single-finger camera orbit/look. */
export const FLIGHT_LOOK_ZONE_RATIO = 0.48;
/** Landscape phone fraction (leaves comfortable lower thumb-steering space on short 390 px screens). */
export const FLIGHT_LOOK_ZONE_RATIO_LANDSCAPE = 0.44;
/** Circular radial deadzone radius (CSS px) before lower-screen steering engages. */
export const FLIGHT_STEER_DEADZONE_PX = 9;
/** Visual thumb-stick outer travel radius (CSS px). */
export const FLIGHT_STEER_VISUAL_RADIUS_PX = 40;

export type FlightTouchZone = 'look' | 'steer';

export interface FlightTouchTap {
  x: number;
  y: number;
  atMs: number;
}

export interface FlightSteerVector {
  /** Horizontal roll/turn input in [-1, 1] (+right). */
  steerX: number;
  /** Vertical pitch/climb input in [-1, 1] (+pull back / climb, -push forward / dive). */
  steerY: number;
  /** Normalized deflection magnitude in [0, 1] after radial deadzone. */
  activeMag: number;
  /** Clamped visual thumb-knob offset X in CSS px (for floating touch ring). */
  knobX: number;
  /** Clamped visual thumb-knob offset Y in CSS px (for floating touch ring). */
  knobY: number;
}

export interface FlightOrbitInertiaState {
  active: boolean;
  vxPxPerSec: number;
  vyPxPerSec: number;
  lastSampleMs: number;
  hasSample: boolean;
  pendingDx: number;
  pendingDy: number;
}

export interface FlightOrbitInertiaStep {
  dx: number;
  dy: number;
  active: boolean;
}

/**
 * Orientation-aware touch split ratio between upper camera-look zone and lower steering zone.
 * Compact landscape phones (`width > height && height <= 520`) shift the boundary slightly higher
 * so thumb steering has generous vertical headroom above the bottom flight controls.
 */
export function resolveFlightLookZoneRatio(viewportWidth: number, viewportHeight: number): number {
  if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return FLIGHT_LOOK_ZONE_RATIO;
  }
  return viewportWidth > viewportHeight && viewportHeight <= 520
    ? FLIGHT_LOOK_ZONE_RATIO_LANDSCAPE
    : FLIGHT_LOOK_ZONE_RATIO;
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
 * Compute smooth lower-screen flight steering vector with circular radial deadzone and
 * progressive precision response (`0.65 * lin + 0.35 * lin^2`), eliminating axis-box notches
 * when sweeping smoothly through banked turns and glideslope flares.
 */
export function computeFlightSteerVector(
  rawDx: number,
  rawDy: number,
  radiusPx: number,
  deadzonePx = FLIGHT_STEER_DEADZONE_PX,
  visualMaxPx = FLIGHT_STEER_VISUAL_RADIUS_PX,
): FlightSteerVector {
  if (!Number.isFinite(rawDx) || !Number.isFinite(rawDy) || !Number.isFinite(radiusPx) || radiusPx <= 1) {
    return { steerX: 0, steerY: 0, activeMag: 0, knobX: 0, knobY: 0 };
  }
  const safeDz = Math.max(0, Number.isFinite(deadzonePx) ? deadzonePx : FLIGHT_STEER_DEADZONE_PX);
  const safeVisMax = Math.max(8, Number.isFinite(visualMaxPx) ? visualMaxPx : FLIGHT_STEER_VISUAL_RADIUS_PX);
  const dist = Math.hypot(rawDx, rawDy);
  const visScale = dist > safeVisMax ? safeVisMax / dist : 1;
  const knobX = rawDx * visScale;
  const knobY = rawDy * visScale;

  if (dist <= safeDz) {
    return { steerX: 0, steerY: 0, activeMag: 0, knobX, knobY };
  }

  const effectiveRadius = Math.max(16, radiusPx - safeDz);
  const lin = Math.min(1, (dist - safeDz) / effectiveRadius);
  // Progressive fine-control response: silky small corrections near center, full 1.0 authority at rim
  const curved = lin * (0.65 + 0.35 * lin);
  const ux = rawDx / dist;
  const uy = rawDy / dist;
  return {
    steerX: ux === 0 ? 0 : ux * curved,
    steerY: uy === 0 ? 0 : -uy * curved,
    activeMag: curved,
    knobX,
    knobY,
  };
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
  const refSpan = Math.max(
    320,
    Math.min(
      Number.isFinite(viewportWidth) ? viewportWidth : 390,
      Number.isFinite(viewportHeight) ? viewportHeight : 844,
    ),
  );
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

const ORBIT_INERTIA_MAX_SPEED_PX_S = 2200;
const ORBIT_INERTIA_MIN_RELEASE_PX_S = 65;
const ORBIT_INERTIA_STOP_SPEED_PX_S = 14;
const ORBIT_INERTIA_STALE_MS = 95;
const ORBIT_INERTIA_DECAY_PER_SEC = 5.2;

export function createFlightOrbitInertia(): FlightOrbitInertiaState {
  return {
    active: false,
    vxPxPerSec: 0,
    vyPxPerSec: 0,
    lastSampleMs: -1e9,
    hasSample: false,
    pendingDx: 0,
    pendingDy: 0,
  };
}

export function resetFlightOrbitInertia(state: FlightOrbitInertiaState): void {
  state.active = false;
  state.vxPxPerSec = 0;
  state.vyPxPerSec = 0;
  state.lastSampleMs = -1e9;
  state.hasSample = false;
  state.pendingDx = 0;
  state.pendingDy = 0;
}

/** Record an upper-zone touch orbit move sample to estimate release flick velocity smoothly. */
export function recordFlightOrbitSample(
  state: FlightOrbitInertiaState,
  dx: number,
  dy: number,
  nowMs: number,
): void {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(nowMs)) return;
  if (!state.hasSample) {
    state.lastSampleMs = nowMs;
    state.hasSample = true;
    state.vxPxPerSec = 0;
    state.vyPxPerSec = 0;
    state.pendingDx = dx;
    state.pendingDy = dy;
    return;
  }
  const dtMs = nowMs - state.lastSampleMs;
  if (dtMs <= 1) {
    // Accumulate coalesced / same-millisecond bursts (Safari timer rounding, Firefox, high-Hz pen)
    state.pendingDx += dx;
    state.pendingDy += dy;
    return;
  }
  const totalDx = state.pendingDx + dx;
  const totalDy = state.pendingDy + dy;
  state.pendingDx = 0;
  state.pendingDy = 0;
  const dtSec = Math.min(0.12, dtMs / 1000);
  const instVx = Math.max(-ORBIT_INERTIA_MAX_SPEED_PX_S, Math.min(ORBIT_INERTIA_MAX_SPEED_PX_S, totalDx / dtSec));
  const instVy = Math.max(-ORBIT_INERTIA_MAX_SPEED_PX_S, Math.min(ORBIT_INERTIA_MAX_SPEED_PX_S, totalDy / dtSec));
  // Exponentially smooth velocity across rapid touch samples while staying responsive to quick flicks
  const alpha = 1 - Math.exp(-dtSec * 22);
  state.vxPxPerSec = state.vxPxPerSec + (instVx - state.vxPxPerSec) * alpha;
  state.vyPxPerSec = state.vyPxPerSec + (instVy - state.vyPxPerSec) * alpha;
  state.lastSampleMs = nowMs;
}

/** Arm exponential inertia coast on upper-zone touch release unless paused, slow, or reducedMotion. */
export function releaseFlightOrbitInertia(
  state: FlightOrbitInertiaState,
  nowMs: number,
  reducedMotion: boolean,
): boolean {
  if (reducedMotion || !state.hasSample || !Number.isFinite(nowMs)) {
    resetFlightOrbitInertia(state);
    return false;
  }
  const elapsedMs = Math.max(0, nowMs - state.lastSampleMs);
  if (elapsedMs > ORBIT_INERTIA_STALE_MS) {
    resetFlightOrbitInertia(state);
    return false;
  }
  // Flush any sub-millisecond trailing displacement if release happened immediately after a burst
  if ((state.pendingDx !== 0 || state.pendingDy !== 0) && elapsedMs >= 1) {
    const dtSec = Math.min(0.08, elapsedMs / 1000);
    const instVx = Math.max(-ORBIT_INERTIA_MAX_SPEED_PX_S, Math.min(ORBIT_INERTIA_MAX_SPEED_PX_S, state.pendingDx / dtSec));
    const instVy = Math.max(-ORBIT_INERTIA_MAX_SPEED_PX_S, Math.min(ORBIT_INERTIA_MAX_SPEED_PX_S, state.pendingDy / dtSec));
    state.vxPxPerSec = state.vxPxPerSec * 0.4 + instVx * 0.6;
    state.vyPxPerSec = state.vyPxPerSec * 0.4 + instVy * 0.6;
    state.pendingDx = 0;
    state.pendingDy = 0;
  }
  // Smoothly decay velocity across any short pre-lift pause instead of a hard step cliff
  const pauseDecay = Math.exp(-ORBIT_INERTIA_DECAY_PER_SEC * (elapsedMs / 1000));
  const vx = state.vxPxPerSec * pauseDecay;
  const vy = state.vyPxPerSec * pauseDecay;
  const speed = Math.hypot(vx, vy);
  if (!Number.isFinite(speed) || speed < ORBIT_INERTIA_MIN_RELEASE_PX_S) {
    resetFlightOrbitInertia(state);
    return false;
  }
  // Gentle 0.72x impulse handoff so camera continues at natural matched flick feel without overshooting
  state.vxPxPerSec = vx * 0.72;
  state.vyPxPerSec = vy * 0.72;
  state.active = true;
  return true;
}

/** Advance orbit inertia by `dtSec` into `out` (zero allocations) using exact exponential decay. */
export function stepFlightOrbitInertia(
  state: FlightOrbitInertiaState,
  dtSec: number,
  reducedMotion: boolean,
  out: FlightOrbitInertiaStep,
): FlightOrbitInertiaStep {
  if (!state.active || reducedMotion || !Number.isFinite(dtSec) || dtSec <= 0) {
    if (reducedMotion && state.active) resetFlightOrbitInertia(state);
    out.dx = 0;
    out.dy = 0;
    out.active = false;
    return out;
  }
  const safeDt = Math.min(0.08, dtSec);
  const decay = Math.exp(-ORBIT_INERTIA_DECAY_PER_SEC * safeDt);
  // Exact integral of v0 * exp(-k*t) over [0, dt] = v0 * (1 - exp(-k*dt)) / k
  const stepScale = (1 - decay) / ORBIT_INERTIA_DECAY_PER_SEC;
  out.dx = state.vxPxPerSec * stepScale;
  out.dy = state.vyPxPerSec * stepScale;
  state.vxPxPerSec *= decay;
  state.vyPxPerSec *= decay;

  if (Math.hypot(state.vxPxPerSec, state.vyPxPerSec) < ORBIT_INERTIA_STOP_SPEED_PX_S) {
    resetFlightOrbitInertia(state);
    out.active = false;
  } else {
    out.active = true;
  }
  return out;
}
