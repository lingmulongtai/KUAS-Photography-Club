export type QualityTier = 0 | 1 | 2 | 3 | 4;

export interface RegionalQualityBudget {
  tier: QualityTier;
  /** Circular radius in zoom-16 (~500 m) tiles for detailed 3D regional buildings and streets. */
  detailRadius: number;
  /** Circular radius in zoom-12 (~8 km) tiles for distant skyline buildings. */
  skylineRadius: number;
  /** Maximum concurrent zoom-16/zoom-12 builds. */
  buildingConcurrency: number;
  /** Circular radius in zoom-12 (~8 km) tiles for residential neighborhood roof batches. */
  neighborhoodRadius: number;
  /** Density falloff divisor for distant neighborhoods (lower retains denser roofs farther out). */
  neighborhoodFalloff: number;
  /** Spherical Euclidean horizon fade radius for regional ground (metres, well inside camera.far). */
  groundFar: number;
  /** Ground patch load radius (metres, strictly larger than groundFar so patches load before fading in). */
  groundLoad: number;
  /** Ground patch unload radius (metres, with hysteresis over groundLoad). */
  groundUnload: number;
  /** Maximum concurrent ground patch downloads/uploads. */
  groundConcurrency: number;
  /** Live close-up orthophoto grid radius (1 => 3x3 tiles, 2 => 5x5 tiles, 3 => 7x7 tiles). */
  photoRadius: 1 | 2 | 3;
  /** Maximum live GSI orthophoto zoom level when close to the ground. */
  photoMaxZoom: 16 | 17;
  /** Maximum altitude above ground (metres) at which z17 close-up orthophotos remain active. */
  photoZ17MaxAlt: number;
}

export interface EffectBudget {
  tier: QualityTier;
  /** Enable volumetric crepuscular sun rays. */
  sunRays: boolean;
  /** Maximum offscreen render scale for volumetric sun rays (0 when disabled). */
  sunRaysScale: number;
  /** Cloud raymarch vertical step budget. */
  cloudSteps: number;
  /** Offscreen cloud volume scale when moving/exploring. */
  cloudScale: number;
  /** Pixel cap for offscreen cloud volume render target. */
  cloudMaxPixels: number;
  /** Pixel cap for temporal cloud history targets. */
  cloudHistoryMaxPixels: number;
  /** Enable planar water reflections near lakes/bay. */
  waterReflection: boolean;
  /** Offscreen planar water reflection render scale. */
  waterReflectionScale: number;
  /** Maximum planar reflection width in pixels. */
  waterReflectionMaxWidth: number;
  /** Sun shadow map resolution (square). */
  shadowSize: number;
  /** Scene HDR MSAA sample count (clamped to device maxSamples). */
  msaaSamples: number;
  /** Maximum bloom input width in CSS-equivalent pixels. */
  bloomMaxWidth: number;
  /** Traffic simulation update frequency cap (Hz). */
  carsHz: number;
  /** Fraction of city vehicles actively simulated per frame (0.15..1.0). */
  carsFraction: number;
  /** Forest tile cache byte budget. */
  forestCacheBytes: number;
  /** Maximum cached off-center terrain grids. */
  terrainCacheLimit: number;
  /** Maximum render pixel count before DPR is capped (expanded on Ultra for native HiDPI >= 2x). */
  maxRenderPixels: number;
}

const BUDGETS: readonly RegionalQualityBudget[] = [
  {
    tier: 0,
    detailRadius: 2.6,
    skylineRadius: 2.6,
    buildingConcurrency: 2,
    neighborhoodRadius: 2.8,
    neighborhoodFalloff: 1.75,
    groundFar: 62000,
    groundLoad: 74000,
    groundUnload: 82000,
    groundConcurrency: 2,
    photoRadius: 1,
    photoMaxZoom: 16,
    photoZ17MaxAlt: 220,
  },
  {
    tier: 1,
    detailRadius: 3.8,
    skylineRadius: 3.6,
    buildingConcurrency: 2,
    neighborhoodRadius: 3.8,
    neighborhoodFalloff: 1.05,
    groundFar: 76000,
    groundLoad: 88000,
    groundUnload: 96000,
    groundConcurrency: 2,
    photoRadius: 2,
    photoMaxZoom: 17,
    photoZ17MaxAlt: 220,
  },
  {
    tier: 2,
    detailRadius: 5.0,
    skylineRadius: 4.5,
    buildingConcurrency: 3,
    neighborhoodRadius: 4.8,
    neighborhoodFalloff: 0.65,
    groundFar: 92000,
    groundLoad: 106000,
    groundUnload: 114000,
    groundConcurrency: 3,
    photoRadius: 3,
    photoMaxZoom: 17,
    photoZ17MaxAlt: 220,
  },
  {
    tier: 3,
    detailRadius: 6.2,
    skylineRadius: 5.5,
    buildingConcurrency: 4,
    neighborhoodRadius: 5.6,
    neighborhoodFalloff: 0.4,
    groundFar: 108000,
    groundLoad: 122000,
    groundUnload: 130000,
    groundConcurrency: 3,
    photoRadius: 3,
    photoMaxZoom: 17,
    photoZ17MaxAlt: 220,
  },
  {
    tier: 4,
    detailRadius: 7.5,
    skylineRadius: 6.5,
    buildingConcurrency: 4,
    neighborhoodRadius: 6.6,
    neighborhoodFalloff: 0.28,
    groundFar: 124000,
    groundLoad: 138000,
    groundUnload: 148000,
    groundConcurrency: 4,
    photoRadius: 3,
    photoMaxZoom: 17,
    photoZ17MaxAlt: 420,
  },
];

const EFFECT_BUDGETS: readonly EffectBudget[] = [
  {
    tier: 0,
    sunRays: false,
    sunRaysScale: 0,
    cloudSteps: 20,
    cloudScale: 0.42,
    cloudMaxPixels: 640_000,
    cloudHistoryMaxPixels: 900_000,
    waterReflection: false,
    waterReflectionScale: 0,
    waterReflectionMaxWidth: 0,
    shadowSize: 1024,
    msaaSamples: 0,
    bloomMaxWidth: 640,
    carsHz: 15,
    carsFraction: 0.28,
    forestCacheBytes: 6_000_000,
    terrainCacheLimit: 1,
    maxRenderPixels: 3_600_000,
  },
  {
    tier: 1,
    sunRays: true,
    sunRaysScale: 0.36,
    cloudSteps: 28,
    cloudScale: 0.5,
    cloudMaxPixels: 1_000_000,
    cloudHistoryMaxPixels: 1_500_000,
    waterReflection: true,
    waterReflectionScale: 0.35,
    waterReflectionMaxWidth: 640,
    shadowSize: 2048,
    msaaSamples: 2,
    bloomMaxWidth: 960,
    carsHz: 30,
    carsFraction: 0.55,
    forestCacheBytes: 10_000_000,
    terrainCacheLimit: 2,
    maxRenderPixels: 6_220_800,
  },
  {
    tier: 2,
    sunRays: true,
    sunRaysScale: 0.45,
    cloudSteps: 38,
    cloudScale: 0.625,
    cloudMaxPixels: 1_000_000,
    cloudHistoryMaxPixels: 2_140_000,
    waterReflection: true,
    waterReflectionScale: 0.5,
    waterReflectionMaxWidth: 960,
    shadowSize: 3072,
    msaaSamples: 4,
    bloomMaxWidth: 1280,
    carsHz: 60,
    carsFraction: 1,
    forestCacheBytes: 16_000_000,
    terrainCacheLimit: 3,
    maxRenderPixels: 6_220_800,
  },
  {
    tier: 3,
    sunRays: true,
    sunRaysScale: 0.5,
    cloudSteps: 44,
    cloudScale: 0.625,
    cloudMaxPixels: 1_000_000,
    cloudHistoryMaxPixels: 2_140_000,
    waterReflection: true,
    waterReflectionScale: 0.5,
    waterReflectionMaxWidth: 960,
    shadowSize: 4096,
    msaaSamples: 4,
    bloomMaxWidth: 1280,
    carsHz: 60,
    carsFraction: 1,
    forestCacheBytes: 22_000_000,
    terrainCacheLimit: 3,
    maxRenderPixels: 6_220_800,
  },
  {
    tier: 4,
    sunRays: true,
    sunRaysScale: 0.625,
    cloudSteps: 56,
    cloudScale: 1.0,
    cloudMaxPixels: 2_600_000,
    cloudHistoryMaxPixels: 3_600_000,
    waterReflection: true,
    waterReflectionScale: 0.65,
    waterReflectionMaxWidth: 1280,
    shadowSize: 6144,
    msaaSamples: 8,
    bloomMaxWidth: 1600,
    carsHz: 60,
    carsFraction: 1,
    forestCacheBytes: 32_000_000,
    terrainCacheLimit: 4,
    maxRenderPixels: 9_600_000,
  },
];

export function regionalBudgetForTier(tier: QualityTier): RegionalQualityBudget {
  return BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

export function effectBudgetForTier(tier: QualityTier): EffectBudget {
  return EFFECT_BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

export interface HardwareSpec {
  cores: number;
  memoryGb?: number;
  coarse: boolean;
  width: number;
  quality: number;
  renderer?: string;
}

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|software|microsoft basic render/i;
const STRONG_GPU = /\b(rtx|gtx\s*(?:10[78]|16[6]|20|30|40|50)|radeon\s*(?:rx|pro)|apple\s*m[1-9]|arc\s*a[57]|quadro|geforce)\b/i;

export interface HeroQualityInput {
  coarse: boolean;
  cores: number;
  memoryGb?: number;
  width: number;
}

/** Pick initial Hero rendering quality scale from input modality and static hardware hints. */
export function detectHeroQuality({ coarse, cores, memoryGb, width }: HeroQualityInput): number {
  if ((memoryGb !== undefined && memoryGb <= 2) || cores <= 2) {
    return 0.58;
  }
  if (coarse || width < 900 || (memoryGb !== undefined && memoryGb <= 4) || cores <= 4) {
    return 0.85;
  }
  return 1.0;
}

/** Pick starting and ceiling quality tiers from static hardware hints before live FPS is observed. */
export function detectQualityRange(spec: HardwareSpec): { initial: QualityTier; max: QualityTier } {
  const renderer = spec.renderer ?? '';
  if (SOFTWARE_RENDERER.test(renderer)) {
    return { initial: 0, max: 1 };
  }
  const lowRam = spec.memoryGb !== undefined && spec.memoryGb <= 2;
  const midRam = spec.memoryGb !== undefined && spec.memoryGb <= 4;
  if (spec.coarse && spec.quality >= 0.8 && spec.cores > 2 && (spec.memoryGb === undefined || spec.memoryGb >= 4)) {
    return { initial: 1, max: 2 };
  }
  if (lowRam || spec.cores <= 2 || (spec.coarse && (spec.cores <= 4 || spec.quality < 0.75))) {
    return { initial: 0, max: 1 };
  }
  if (spec.coarse || spec.width < 900 || spec.quality < 0.75 || midRam) {
    return { initial: 1, max: spec.coarse ? 2 : 3 };
  }
  if (STRONG_GPU.test(renderer) && spec.cores >= 8 && (spec.memoryGb === undefined || spec.memoryGb >= 8)) {
    return { initial: 3, max: 4 };
  }
  return { initial: 2, max: 3 };
}

export interface AdaptiveQualityState {
  tier: QualityTier;
  pixelRatio: number;
  budget: RegionalQualityBudget;
  effects: EffectBudget;
  tierChanged: boolean;
  dprChanged: boolean;
}

/**
 * Bidirectional runtime quality controller: lowers regional draw distance or pixel ratio when
 * sustained FPS drops, and smoothly restores sharpness and higher draw-distance tiers once
 * frame pacing shows steady headroom.
 */
export function createAdaptiveQuality(spec: HardwareSpec, initialMaxDpr: number) {
  const { initial, max: maxTier } = detectQualityRange(spec);
  const renderer = spec.renderer ?? '';
  const strongGpu = STRONG_GPU.test(renderer);
  let tier: QualityTier = initial;
  const minDpr = !SOFTWARE_RENDERER.test(renderer) && initialMaxDpr >= 1.75 && spec.quality >= 0.8 ? 1.25 : 0.75;
  let maxDpr = Math.max(minDpr, initialMaxDpr);
  let pixelRatio = maxDpr;
  let emaMs = 16.67;
  let slowSeconds = 0;
  let fastSeconds = 0;
  let ultraHeadroomSeconds = 0;
  let ultraOverloadSeconds = 0;
  let lastChangeAt = -Infinity;
  let promoteCooldown = 6;
  let startedAt: number | undefined;

  const dprStep = 0.125;
  const activeMinDpr = () => (maxDpr >= 1.75 ? minDpr : 0.75);

  function snapshot(tierChanged = false, dprChanged = false): AdaptiveQualityState {
    return {
      tier,
      pixelRatio,
      budget: regionalBudgetForTier(tier),
      effects: effectBudgetForTier(tier),
      tierChanged,
      dprChanged,
    };
  }

  return {
    get tier() { return tier; },
    get maxTier() { return maxTier; },
    get pixelRatio() { return pixelRatio; },
    get budget() { return regionalBudgetForTier(tier); },
    get effects() { return effectBudgetForTier(tier); },
    setMaxDpr(nextMax: number) {
      const floor = nextMax >= 1.75 ? minDpr : 0.75;
      const clamped = Math.max(floor, nextMax);
      const prevMax = maxDpr;
      maxDpr = clamped;
      if (pixelRatio > clamped) {
        pixelRatio = clamped;
      } else if (Math.abs(pixelRatio - prevMax) < 1e-3) {
        pixelRatio = clamped;
      }
      if (pixelRatio < floor) {
        pixelRatio = floor;
      }
      return pixelRatio;
    },
    step(dt: number, nowSec: number, settleHold = false, gpuMs: number | null = null): AdaptiveQualityState {
      if (dt <= 0 || !Number.isFinite(dt)) return snapshot();
      startedAt ??= nowSec;
      // Ignore single-frame spikes (tab switch / initial shader compile) so they never permanently latch low quality.
      const clampedMs = Math.min(80, dt * 1000);
      emaMs = emaMs * 0.88 + clampedMs * 0.12;

      if (settleHold || nowSec - startedAt < 3.5) {
        slowSeconds = 0;
        fastSeconds = 0;
        ultraHeadroomSeconds = 0;
        ultraOverloadSeconds = 0;
        return snapshot();
      }

      const validGpuMs = gpuMs !== null && Number.isFinite(gpuMs) && gpuMs > 0 ? gpuMs : null;

      // Step down fast from Ultra (tier 4) as soon as GPU frame time or pacing loses headroom.
      if (tier === 4) {
        const ultraHeavy = (validGpuMs !== null && validGpuMs > 15.0) || emaMs > 23.5;
        if (ultraHeavy) {
          ultraOverloadSeconds += dt;
          if (ultraOverloadSeconds >= 1.2) {
            ultraOverloadSeconds = 0;
            ultraHeadroomSeconds = 0;
            slowSeconds = 0;
            fastSeconds = 0;
            lastChangeAt = nowSec;
            promoteCooldown = Math.min(18, promoteCooldown * 1.5);
            tier = 3;
            return snapshot(true, false);
          }
        } else {
          ultraOverloadSeconds = Math.max(0, ultraOverloadSeconds - dt * 1.5);
        }
      } else {
        ultraOverloadSeconds = 0;
      }

      const isSlow = emaMs > 30; // < ~33 FPS sustained
      const isFast = emaMs < 19.5; // > ~51 FPS sustained

      if (isSlow) {
        slowSeconds += dt;
        fastSeconds = Math.max(0, fastSeconds - dt * 2);
        ultraHeadroomSeconds = 0;
      } else if (isFast) {
        fastSeconds += dt;
        slowSeconds = Math.max(0, slowSeconds - dt * 2);
      } else {
        slowSeconds = Math.max(0, slowSeconds - dt * 0.5);
        fastSeconds = Math.max(0, fastSeconds - dt * 0.5);
      }

      // Measure sustained GPU headroom for promoting into Ultra (tier 4); prefer GPU timer queries over vsync-capped rAF FPS.
      if (tier === 3 && maxTier >= 4 && pixelRatio >= maxDpr - 1e-3) {
        const hasUltraHeadroom = validGpuMs !== null
          ? (validGpuMs < 11.5 && emaMs < 19.0)
          : (strongGpu && emaMs < 14.5);
        if (hasUltraHeadroom) {
          ultraHeadroomSeconds += dt;
        } else {
          ultraHeadroomSeconds = Math.max(0, ultraHeadroomSeconds - dt * 2);
        }
        const neededSec = validGpuMs !== null ? 4.0 : 6.0;
        if (ultraHeadroomSeconds >= neededSec && nowSec - lastChangeAt >= promoteCooldown) {
          ultraHeadroomSeconds = 0;
          fastSeconds = 0;
          slowSeconds = 0;
          lastChangeAt = nowSec;
          tier = 4;
          return snapshot(true, false);
        }
      } else {
        ultraHeadroomSeconds = 0;
      }

      // Downgrade quickly when frame rate stays below target; react faster under severe (<20 fps) stall.
      const downgradeCooldown = emaMs > 50 ? 2.2 : 4.5;
      if (slowSeconds >= 2.2 && nowSec - lastChangeAt >= downgradeCooldown) {
        slowSeconds = 0;
        fastSeconds = 0;
        lastChangeAt = nowSec;
        promoteCooldown = Math.min(14, promoteCooldown * 1.4);
        // Trim draw-distance tier first while above tier 0, then trim pixel density if still slow.
        if (tier > 0 && pixelRatio >= Math.min(maxDpr, 1.0)) {
          tier = (tier - 1) as QualityTier;
          return snapshot(true, false);
        }
        const floorDpr = activeMinDpr();
        if (pixelRatio > floorDpr + 1e-3) {
          pixelRatio = Math.max(floorDpr, Math.round((pixelRatio - dprStep) * 1000) / 1000);
          return snapshot(false, true);
        }
        if (tier > 0) {
          tier = (tier - 1) as QualityTier;
          return snapshot(true, false);
        }
      }

      // Recover sharpness first, then promote regional draw-distance tier (up to 3; tier 4 uses GPU headroom above).
      if (fastSeconds >= 3.0 && nowSec - lastChangeAt >= promoteCooldown) {
        fastSeconds = 0;
        slowSeconds = 0;
        lastChangeAt = nowSec;
        promoteCooldown = Math.max(6, promoteCooldown * 0.85);
        if (pixelRatio < maxDpr - 1e-3) {
          pixelRatio = Math.min(maxDpr, Math.round((pixelRatio + dprStep) * 1000) / 1000);
          return snapshot(false, true);
        }
        const regularMax = Math.min(3, maxTier);
        if (tier < regularMax && emaMs < 18.5) {
          tier = (tier + 1) as QualityTier;
          return snapshot(true, false);
        }
      }

      return snapshot();
    },
  };
}
