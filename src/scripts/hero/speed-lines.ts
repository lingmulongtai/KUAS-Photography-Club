/**
 * Unified zero-extra-draw-call High-Speed Optical Motion Blur controller.
 *
 * Drives `post.windStreaks` (`uWindStreaks` in `fusedFinalPass`, rendered as
 * depth-aware linear-HDR peripheral optical shutter motion blur + wide-angle
 * corner lens optics rather than cartoon screen lines) across Stratospheric
 * fast-travel, Airliner high-speed/warp/dives, Eagle flight, and Drive mode
 * highway boost — 0 extra render passes, 0 GPU cost at normal speeds.
 */

export interface UnifiedSpeedLineInput {
  reducedMotion: boolean;
  /** Adaptive quality tier (0 disables optional screen-edge streak effects). */
  qualityTier: number;
  /** Stratospheric fast-travel arc streak intensity (0..1), if active. */
  stratosphericIntensity?: number;
  /** Active vehicle mode when flying/driving. */
  vehicle?: 'eagle' | 'airliner' | 'cat' | 'car' | 'none';
  /** Eagle wind-streak intensity already computed by bird-flight.ts (0..1). */
  eagleIntensity?: number;
  /** Airliner telemetry when vehicle === 'airliner'. */
  airliner?: {
    speedMps: number;
    sinkRateMps: number;
    cruiseWarp: boolean;
    onGround: boolean;
    cockpitView: boolean;
  };
  /** Drive telemetry when vehicle === 'car'. */
  drive?: {
    speedMps: number;
    boosting: boolean;
    hoodView: boolean;
  };
}

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (!Number.isFinite(x) || edge1 <= edge0) return 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

export function computeUnifiedSpeedLines(input: UnifiedSpeedLineInput): number {
  if (input.reducedMotion || !Number.isFinite(input.qualityTier) || input.qualityTier <= 0) {
    return 0;
  }

  let peak = clamp01(input.stratosphericIntensity ?? 0);

  if (input.vehicle === 'eagle') {
    peak = Math.max(peak, clamp01(input.eagleIntensity ?? 0));
  } else if (input.vehicle === 'airliner' && input.airliner) {
    const { speedMps, sinkRateMps, cruiseWarp, onGround, cockpitView } = input.airliner;
    if (!onGround && Number.isFinite(speedMps)) {
      const warpBurst = cruiseWarp ? 0.56 : 0;
      const highSpeed = smoothstep(165, 255, speedMps) * 0.44;
      const diveRush =
        Number.isFinite(sinkRateMps) && speedMps > 100
          ? smoothstep(14, 34, sinkRateMps) * smoothstep(100, 170, speedMps) * 0.42
          : 0;
      const raw = Math.min(0.76, Math.max(warpBurst, highSpeed + diveRush * 0.7));
      // Keep cockpit instruments crisp by softening radial edge lines inside cockpit view.
      peak = Math.max(peak, cockpitView ? raw * 0.45 : raw);
    }
  } else if (input.vehicle === 'car' && input.drive) {
    const { speedMps, boosting, hoodView } = input.drive;
    if (Number.isFinite(speedMps)) {
      const absSpeed = Math.abs(speedMps);
      const speedRamp = smoothstep(25, 42, absSpeed) * (boosting ? 0.42 : 0.24);
      peak = Math.max(peak, hoodView ? speedRamp * 0.75 : speedRamp);
    }
  }

  return clamp01(peak);
}
