/**
 * Stratospheric Fast-Travel Arc for long-distance Japan Atlas jumps (> 35 km).
 *
 * Smoothly climbs out of the origin area into a high-altitude stratospheric glide
 * across the Japanese archipelago while destination terrain/buildings preload in
 * parallel, then eases gently into the arrival vantage with zero abrupt pops.
 *
 * Pure math module — zero allocations per frame when sampling into an `out` struct.
 */

export const STRATOSPHERIC_MIN_DIST_M = 35_000;

export type StratosphericPhase = 'climb' | 'cruise' | 'descent';

export interface StratosphericVec3 {
  x: number;
  y: number;
  z: number;
}

export interface StratosphericArcSpec {
  fromPos: StratosphericVec3;
  fromLook: StratosphericVec3;
  toPos: StratosphericVec3;
  toLook: StratosphericVec3;
  /** True horizontal distance in metres (caller accounts for metric scale). */
  distanceM: number;
  labelJa: string;
  labelEn: string;
  /** Optional explicit duration override in seconds. */
  durationSec?: number;
}

export interface StratosphericArc {
  fromX: number;
  fromY: number;
  fromZ: number;
  fromLookX: number;
  fromLookY: number;
  fromLookZ: number;
  toX: number;
  toY: number;
  toZ: number;
  toLookX: number;
  toLookY: number;
  toLookZ: number;
  distanceM: number;
  peakAltM: number;
  durationSec: number;
  labelJa: string;
  labelEn: string;
}

export interface StratosphericSample {
  x: number;
  y: number;
  z: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  phase: StratosphericPhase;
  progress: number;
  remainingKm: number;
  altitudeM: number;
  speedLineIntensity: number;
  fovBoostDeg: number;
  done: boolean;
}

export interface StratosphericStatus {
  active: boolean;
  phase: StratosphericPhase;
  progress: number;
  remainingKm: number;
  altitudeM: number;
  labelJa: string;
  labelEn: string;
}

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** C2 quintic smootherstep for silky acceleration/deceleration without jerks. */
function smootherstep(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * c * (c * (c * 6 - 15) + 10);
}

/** Decide whether a jump should use the stratospheric arc. */
export function shouldUseStratosphericArc(
  distanceM: number,
  options?: { reducedMotion?: boolean; instant?: boolean },
): boolean {
  if (options?.reducedMotion || options?.instant) return false;
  return Number.isFinite(distanceM) && distanceM >= STRATOSPHERIC_MIN_DIST_M;
}

/** Compute arc peak altitude (ASL metres) scaled to horizontal distance (jet cruising band so Japanese cities & coastlines stay vivid below). */
export function computeStratosphericPeakAltM(distanceM: number, baseMaxY: number): number {
  const safeDist = Math.max(STRATOSPHERIC_MIN_DIST_M, Number.isFinite(distanceM) ? distanceM : STRATOSPHERIC_MIN_DIST_M);
  const safeBase = Number.isFinite(baseMaxY) ? Math.max(0, baseMaxY) : 0;
  const climbAdd = clamp(safeDist * 0.021, 3_800, 8_200);
  return Math.max(safeBase + 2_200, climbAdd);
}

/** Compute smooth travel duration (2.0 s – 3.2 s) scaled logarithmically by distance. */
export function computeStratosphericDurationSec(distanceM: number): number {
  const distKm = Math.max(35, (Number.isFinite(distanceM) ? distanceM : STRATOSPHERIC_MIN_DIST_M) / 1000);
  return clamp(2.0 + Math.log10(Math.max(1, distKm / 35)) * 0.9, 2.0, 3.2);
}

export function createStratosphericArc(spec: StratosphericArcSpec): StratosphericArc {
  const safe = (v: number, fallback = 0) => (Number.isFinite(v) ? v : fallback);
  const fromX = safe(spec.fromPos.x);
  const fromY = safe(spec.fromPos.y, 120);
  const fromZ = safe(spec.fromPos.z);
  const toX = safe(spec.toPos.x);
  const toY = safe(spec.toPos.y, 120);
  const toZ = safe(spec.toPos.z);

  const rawDist = safe(spec.distanceM, Math.hypot(toX - fromX, toZ - fromZ));
  const distanceM = Math.max(1, rawDist);
  const peakAltM = computeStratosphericPeakAltM(distanceM, Math.max(fromY, toY));
  const durationSec =
    typeof spec.durationSec === 'number' && Number.isFinite(spec.durationSec) && spec.durationSec > 0
      ? clamp(spec.durationSec, 0.5, 8.0)
      : computeStratosphericDurationSec(distanceM);

  return {
    fromX,
    fromY,
    fromZ,
    fromLookX: safe(spec.fromLook.x, toX),
    fromLookY: safe(spec.fromLook.y, fromY),
    fromLookZ: safe(spec.fromLook.z, toZ),
    toX,
    toY,
    toZ,
    toLookX: safe(spec.toLook.x, toX),
    toLookY: safe(spec.toLook.y, toY),
    toLookZ: safe(spec.toLook.z, toZ),
    distanceM,
    peakAltM,
    durationSec,
    labelJa: spec.labelJa || '目的地',
    labelEn: spec.labelEn || 'Destination',
  };
}

export function createStratosphericSample(): StratosphericSample {
  return {
    x: 0,
    y: 0,
    z: 0,
    lookX: 0,
    lookY: 0,
    lookZ: 0,
    phase: 'climb',
    progress: 0,
    remainingKm: 0,
    altitudeM: 0,
    speedLineIntensity: 0,
    fovBoostDeg: 0,
    done: false,
  };
}

/**
 * Sample the stratospheric arc at `elapsedSec` (seconds).
 * Writes into `out` when provided to avoid per-frame allocations.
 */
export function sampleStratosphericArc(
  arc: StratosphericArc,
  elapsedSec: number,
  out: StratosphericSample = createStratosphericSample(),
): StratosphericSample {
  const t = clamp(elapsedSec / Math.max(0.001, arc.durationSec), 0, 1);
  const horizT = smootherstep(t);

  // Horizontal position moves monotonically along the chord with smooth C2 acceleration.
  const x = lerp(arc.fromX, arc.toX, horizT);
  const z = lerp(arc.fromZ, arc.toZ, horizT);

  // Altitude profile: climb (0..0.28) -> stratospheric crest (0.28..0.72) -> descent (0.72..1.0)
  let phase: StratosphericPhase;
  let altWeight: number;
  if (t < 0.28) {
    phase = 'climb';
    altWeight = smootherstep(t / 0.28);
  } else if (t <= 0.72) {
    phase = 'cruise';
    // Gentle 8% parabolic crest across the stratosphere so altitude never feels flat-clamped.
    const u = (t - 0.28) / 0.44;
    const arch = Math.sin(u * Math.PI);
    altWeight = 1 + 0.08 * arch;
  } else {
    phase = 'descent';
    altWeight = 1 - smootherstep((t - 0.72) / 0.28);
  }

  const baseLineY = lerp(arc.fromY, arc.toY, horizT);
  const climbSpan = Math.max(0, arc.peakAltM - baseLineY);
  const y = baseLineY + climbSpan * altWeight;

  // Look target angles gently downward across the archipelago ahead during cruise so coastlines,
  // bays, and glowing Japanese cities fill the lower half of the window, then eases onto arrival target.
  const leadT = smootherstep(clamp(t * 1.12, 0, 1));
  const midLookX = lerp(arc.fromX, arc.toX, clamp(horizT + 0.12, 0, 1));
  const midLookZ = lerp(arc.fromZ, arc.toZ, clamp(horizT + 0.12, 0, 1));
  const midLookY = 0;

  const cruiseLookBlend = Math.sin(t * Math.PI);
  const directLookX = lerp(arc.fromLookX, arc.toLookX, leadT);
  const directLookY = lerp(arc.fromLookY, arc.toLookY, leadT);
  const directLookZ = lerp(arc.fromLookZ, arc.toLookZ, leadT);

  const lookX = lerp(directLookX, midLookX, cruiseLookBlend * 0.72);
  const lookY = lerp(directLookY, midLookY, cruiseLookBlend * 0.82);
  const lookZ = lerp(directLookZ, midLookZ, cruiseLookBlend * 0.72);

  // Subtle peripheral speed lines peak cleanly in climb/cruise without obscuring the archipelago & clouds.
  let speedLineIntensity = 0;
  if (t > 0.04 && t < 0.92) {
    const rise = smootherstep((t - 0.04) / 0.18);
    const fall = 1 - smootherstep((t - 0.72) / 0.20);
    speedLineIntensity = clamp(rise * fall * 0.38, 0, 0.5);
  }

  // Subtle dynamic FOV widening (0..+11 deg) during high-altitude cruise.
  const fovBoostDeg = clamp(Math.sin(t * Math.PI) * 11, 0, 12);

  const remainingKm = Math.max(0, ((1 - horizT) * arc.distanceM) / 1000);

  out.x = x;
  out.y = y;
  out.z = z;
  out.lookX = lookX;
  out.lookY = lookY;
  out.lookZ = lookZ;
  out.phase = phase;
  out.progress = t;
  out.remainingKm = remainingKm;
  out.altitudeM = Math.max(0, y);
  out.speedLineIntensity = speedLineIntensity;
  out.fovBoostDeg = fovBoostDeg;
  out.done = t >= 1;
  return out;
}
