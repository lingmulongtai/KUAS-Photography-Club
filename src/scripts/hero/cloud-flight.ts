import * as THREE from 'three';
import type { QualityTier } from './adaptive-quality.ts';

export type CloudSubsample = 1 | 2 | 4;

export interface CloudSubpixelStep {
  subsample: CloudSubsample;
  strideX: 1 | 2;
  strideY: 1 | 2;
  offsetX: 0 | 1;
  offsetY: 0 | 1;
  /** Periodic 4-cycle stratification offset in [0, 1) applied across full sub-pixel cycles. */
  cycleJitter: number;
}

/** 2x2 Bayer visit order: diagonal pair first so 2 consecutive frames already cover both axes evenly. */
const BAYER_2X2: readonly (readonly [0 | 1, 0 | 1])[] = [
  [0, 0],
  [1, 1],
  [1, 0],
  [0, 1],
];

/**
 * Deterministic sub-pixel schedule for 1x1 full, 2x1 interleaved, or 2x2 Bayer quarter-grid raymarching.
 * Keeps cycleJitter at 0 so the isotropic blue-noise dither remains temporally stationary across cycles
 * without 4-frame step jumps between freshly marched and reprojected sub-pixels.
 */
export function cloudSubpixelStep(subsample: CloudSubsample, frameIndex: number): CloudSubpixelStep {
  const idx = Math.max(0, Math.floor(Number.isFinite(frameIndex) ? frameIndex : 0));
  if (subsample === 4) {
    const phase = idx & 3;
    const [offsetX, offsetY] = BAYER_2X2[phase];
    return {
      subsample: 4,
      strideX: 2,
      strideY: 2,
      offsetX,
      offsetY,
      cycleJitter: 0,
    };
  }
  if (subsample === 2) {
    const phase = (idx & 1) as 0 | 1;
    return {
      subsample: 2,
      strideX: 2,
      strideY: 1,
      offsetX: phase,
      offsetY: 0,
      cycleJitter: 0,
    };
  }
  return {
    subsample: 1,
    strideX: 1,
    strideY: 1,
    offsetX: 0,
    offsetY: 0,
    cycleJitter: 0,
  };
}

/**
 * Compute stride-aligned reconstruction (Wr x Hr) and raymarch (Wm x Hm) dimensions
 * so Wr === Wm * strideX and Hr === Hm * strideY with zero fractional border drift.
 */
export function computeCloudTargetSizes(
  screenW: number,
  screenH: number,
  scale: number,
  maxPixels: number,
  strideX: 1 | 2,
  strideY: 1 | 2,
): { reconW: number; reconH: number; marchW: number; marchH: number } {
  const w = Math.max(1, Math.round(screenW));
  const h = Math.max(1, Math.round(screenH));
  const safeScale = Math.max(0.25, Math.min(1.0, Number.isFinite(scale) ? scale : 0.5));
  const safeMax = Math.max(64_000, Number.isFinite(maxPixels) ? maxPixels : 1_000_000);
  const effScale = Math.min(safeScale, Math.sqrt(safeMax / Math.max(1, w * h)));
  // Keep reconstruction dimensions even-aligned (multiples of 2) so switching between
  // 1x1, 2x1, and 2x2 subsampling never resizes or invalidates the ping-pong history FBOs.
  const reconW = Math.max(2, Math.round((w * effScale) / 2) * 2);
  const reconH = Math.max(2, Math.round((h * effScale) / 2) * 2);
  const marchW = Math.max(1, Math.floor(reconW / strideX));
  const marchH = Math.max(1, Math.floor(reconH / strideY));
  return {
    reconW: marchW * strideX,
    reconH: marchH * strideY,
    marchW,
    marchH,
  };
}

/**
 * Shift a PerspectiveCamera projection matrix so fragment (mx + 0.5, my + 0.5) in a (marchW x marchH)
 * target traces the exact world ray of pixel (mx * strideX + offsetX + 0.5, my * strideY + offsetY + 0.5)
 * in the (marchW * strideX) x (marchH * strideY) reconstruction target.
 */
export function applySubpixelProjectionOffset(
  baseProjection: THREE.Matrix4,
  outProjection: THREE.Matrix4,
  marchW: number,
  marchH: number,
  strideX: 1 | 2,
  strideY: 1 | 2,
  offsetX: 0 | 1,
  offsetY: 0 | 1,
): THREE.Matrix4 {
  outProjection.copy(baseProjection);
  if (strideX > 1) {
    const shiftX = (2 * offsetX + 1 - strideX) / (strideX * Math.max(1, marchW));
    outProjection.elements[8] = baseProjection.elements[8] + shiftX;
  }
  if (strideY > 1) {
    const shiftY = (2 * offsetY + 1 - strideY) / (strideY * Math.max(1, marchH));
    outProjection.elements[9] = baseProjection.elements[9] + shiftY;
  }
  return outProjection;
}

export interface CloudTurnInput {
  /** Angular rotation between previous and current camera pose in radians. */
  turnRad: number;
  /** World-space camera translation distance since previous frame in metres. */
  moveDistM: number;
  /** Absolute camera FOV change since previous frame in degrees. */
  fovDeltaDeg: number;
  /** Nearest distance from camera altitude to the low-cloud slab [base, top] in metres (>= 120). */
  slabProximityM: number;
  /** Absolute sun direction delta (chord length) since previous frame. */
  sunDelta: number;
  /** Absolute storm-flash intensity change since previous frame. */
  stormFlashDelta: number;
  /** Cloud style difference since previous frame. */
  styleDelta: number;
}

export interface CloudTurnAssessment {
  /** True on teleports, view cuts, style flips, or large time jumps where history must reset cleanly. */
  cut: boolean;
  /**
   * 0..1 responsiveness factor: 0 during steady cruise, rising smoothly toward 1 during rapid bird
   * banking, fast fly-through parallax, dynamic boost FOV shifts, or storm lightning onset so
   * variance clamping tightens and suppresses ghosting/trails.
   */
  turnFactor: number;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth01 = (x: number, lo: number, hi: number) => {
  const t = clamp01((x - lo) / Math.max(1e-6, hi - lo));
  return t * t * (3 - 2 * t);
};

/**
 * Evaluate camera/weather deltas between consecutive frames to decide history cuts vs
 * adaptive variance-clamp tightening during rapid bird banking and cloud fly-through.
 */
export function assessCloudMotionFrame(input: CloudTurnInput): CloudTurnAssessment {
  const turnRad = Number.isFinite(input.turnRad) ? Math.max(0, input.turnRad) : 0;
  const moveDistM = Number.isFinite(input.moveDistM) ? Math.max(0, input.moveDistM) : 0;
  const fovDeltaDeg = Number.isFinite(input.fovDeltaDeg) ? Math.max(0, input.fovDeltaDeg) : 0;
  const proxM = Number.isFinite(input.slabProximityM) ? Math.max(120, input.slabProximityM) : 800;
  const sunDelta = Number.isFinite(input.sunDelta) ? Math.max(0, input.sunDelta) : 0;
  const flashDelta = Number.isFinite(input.stormFlashDelta) ? Math.max(0, input.stormFlashDelta) : 0;
  const styleDelta = Number.isFinite(input.styleDelta) ? Math.max(0, input.styleDelta) : 0;

  // Hard cut on camera teleport (> 450 m in one frame), > 28 deg snap turn, > 12 deg FOV jump,
  // cloud character flip, or abrupt time-of-day sun jump (> ~2.3 deg in one frame).
  if (
    moveDistM > 450 ||
    turnRad > 0.49 ||
    fovDeltaDeg > 12 ||
    styleDelta > 0.5 ||
    sunDelta > 0.04
  ) {
    return { cut: true, turnFactor: 1 };
  }

  // At 60 fps, full 58 deg/s bird banking + roll rate is ~0.018-0.025 rad/frame (~0.036-0.05 rad at 30 fps).
  const rotSignal = smooth01(turnRad, 0.004, 0.042);
  const parallaxRad = moveDistM / proxM;
  const transSignal = smooth01(parallaxRad, 0.002, 0.025);
  const fovSignal = smooth01(fovDeltaDeg, 0.08, 0.9);
  const flashSignal = smooth01(flashDelta, 0.03, 0.22);

  const turnFactor = clamp01(Math.max(rotSignal, transSignal, fovSignal, flashSignal));
  return { cut: false, turnFactor };
}

export interface CloudSubsampleInput {
  tier: QualityTier;
  /** Active camera motion (bird flight, spot flight, ride, or fast free-explore motion). */
  inMotion: boolean;
  /** Cloud coverage factor in [0, 1] (low when sky is clear so cheap skies need less aggressive subsampling). */
  cloudCover: number;
  /** Measured EMA GPU frame time in ms from EXT_disjoint_timer_query_webgl2, or null when unsupported (e.g. WebKit/Apple). */
  gpuMs: number | null;
  /** Frame delta seconds. */
  dt: number;
  /** Reconstruction pixel count (Wr * Hr) to avoid over-subsampling tiny viewports. */
  reconPixels?: number;
}

/**
 * Stateful adaptive cloud subsampling controller with deadband hysteresis:
 * - Strong GPUs at tier 3-4 with comfortable GPU frame time keep full per-frame marching (1x) or 1/2 checkerboard.
 * - Apple GPUs (where timer queries are absent and thick clouds stretch frame time) and tiers 0-2 scale cleanly
 *   into 1/4 Bayer temporal reprojection without mid-flight oscillation.
 */
export function createCloudMotionBudget() {
  let subsample: CloudSubsample = 1;
  let emaFrameMs = 16.67;
  let heavySec = 0;
  let lightSec = 0;

  function targetBaseline(tier: QualityTier, inMotion: boolean, gpuMs: number | null, cover: number): CloudSubsample {
    if (!inMotion && cover < 0.22 && tier >= 3) return 1;
    if (tier <= 1) return 4;
    if (tier === 2) {
      if (gpuMs !== null && gpuMs < 6.5 && !inMotion) return 2;
      return 4;
    }
    if (tier === 3) {
      if (gpuMs !== null) {
        if (gpuMs < 7.0) return 1;
        if (gpuMs < 12.0) return 2;
        return 4;
      }
      // Without GPU timer queries (Safari on macOS/iOS), use 1/4 in active motion under thick clouds and 1/2 when lighter.
      if (!inMotion) return cover > 0.45 ? 2 : 1;
      if (emaFrameMs > 17.6) return 4;
      return cover >= 0.34 ? 4 : 2;
    }
    // Tier 4 (Ultra): keep full 1x native march unless measured GPU or frame time shows heavy load.
    if (gpuMs !== null) {
      if (gpuMs < 9.5) return 1;
      if (gpuMs < 14.0) return 2;
      return 4;
    }
    if (emaFrameMs > 18.2) return 4;
    if (emaFrameMs > 14.2 && inMotion && cover >= 0.36) return 2;
    return 1;
  }

  return {
    get subsample() {
      return subsample;
    },
    reset() {
      subsample = 1;
      emaFrameMs = 16.67;
      heavySec = 0;
      lightSec = 0;
    },
    step(input: CloudSubsampleInput): CloudSubsample {
      const dt = Number.isFinite(input.dt) ? Math.max(0, Math.min(0.1, input.dt)) : 0;
      if (dt > 0) {
        const clampedMs = Math.min(80, dt * 1000);
        emaFrameMs = emaFrameMs * 0.86 + clampedMs * 0.14;
      }
      const reconPixels = input.reconPixels ?? 400_000;
      if (reconPixels < 48_000) {
        subsample = 1;
        heavySec = 0;
        lightSec = 0;
        return subsample;
      }
      const maxSubsample: CloudSubsample = reconPixels < 96_000 ? 2 : 4;
      const validGpu = input.gpuMs !== null && Number.isFinite(input.gpuMs) && input.gpuMs > 0 ? input.gpuMs : null;
      const desiredRaw = targetBaseline(input.tier, input.inMotion, validGpu, input.cloudCover);
      const desired = Math.min(maxSubsample, desiredRaw) as CloudSubsample;

      // First active motion frame or tier drop to 0-1 snaps directly toward safety so flight starts smooth.
      if (input.tier <= 1 && desired > subsample) {
        subsample = desired;
        heavySec = 0;
        lightSec = 0;
        return subsample;
      }

      if (desired > subsample) {
        // Demote quickly (0.30 s sustain) when GPU load rises or motion starts.
        heavySec += Math.max(dt, 1 / 120);
        lightSec = Math.max(0, lightSec - dt * 2);
        if (heavySec >= 0.30) {
          subsample = desired;
          heavySec = 0;
          lightSec = 0;
        }
      } else if (desired < subsample) {
        // Promote conservatively: require generous extra GPU headroom for 1.8 s so saving cloud cost never causes oscillation.
        const hasPromoteMargin = validGpu !== null
          ? (subsample === 4 ? validGpu < 8.2 : validGpu < 5.2)
          : (subsample === 4 ? (input.tier >= 4 && emaFrameMs < 13.5) || (!input.inMotion && input.tier >= 3 && emaFrameMs < 16.0) : (input.tier >= 4 && emaFrameMs < 10.5));
        if (hasPromoteMargin) {
          lightSec += Math.max(dt, 1 / 120);
          heavySec = Math.max(0, heavySec - dt * 2);
          if (lightSec >= 1.8) {
            subsample = (subsample === 4 ? (desired === 1 ? 2 : desired) : 1) as CloudSubsample;
            lightSec = 0;
            heavySec = 0;
          }
        } else {
          lightSec = Math.max(0, lightSec - dt);
        }
      } else {
        heavySec = Math.max(0, heavySec - dt);
        lightSec = Math.max(0, lightSec - dt);
      }

      if (subsample > maxSubsample) subsample = maxSubsample;
      return subsample;
    },
  };
}
