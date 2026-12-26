export type QualityTier = 0 | 1 | 2 | 3 | 4;
export type QualityPreset = 'auto' | 'lowest' | 'low' | 'medium' | 'high' | 'ultra';
export const QUALITY_PRESETS: readonly QualityPreset[] = [
  'auto',
  'lowest',
  'low',
  'medium',
  'high',
  'ultra',
] as const;

export const QUALITY_PRESET_KEY = 'kuas-hero-quality-v1';
export const SUSTAINED_TIER0_KEY = 'kuas-hero-sustained-tier0-v1';
export const SUSTAINED_TIER0_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CONTEXT_LOST_RELOAD_KEY = 'kuas-hero-context-lost-reload-v1';
export const CONTEXT_LOST_RELOAD_COOLDOWN_MS = 45_000;

/**
 * Circuit breaker preventing infinite page-reload loops when a mobile GPU repeatedly loses context.
 * Allows at most one automatic recovery reload per `cooldownMs` window (stored in sessionStorage).
 */
export function shouldReloadAfterContextLoss(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  nowMs = Date.now(),
  cooldownMs = CONTEXT_LOST_RELOAD_COOLDOWN_MS,
): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(CONTEXT_LOST_RELOAD_KEY);
    if (raw) {
      const prev = Number(raw);
      if (Number.isFinite(prev) && nowMs >= prev && nowMs - prev < cooldownMs) {
        return false;
      }
    }
    storage.setItem(CONTEXT_LOST_RELOAD_KEY, String(Math.round(nowMs)));
    return true;
  } catch {
    return true;
  }
}

export function parseQualityPreset(value: unknown): QualityPreset {
  if (typeof value !== 'string') return 'auto';
  const normalized = value.trim().toLowerCase();
  switch (normalized) {
    case 'lowest':
    case 'low':
    case 'medium':
    case 'high':
    case 'ultra':
      return normalized;
    case 'light':
      return 'lowest';
    case 'standard':
      return 'medium';
    default:
      return 'auto';
  }
}

export function readSustainedTier0(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(SUSTAINED_TIER0_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    if (!Number.isFinite(ts) || ts <= 0) return false;
    return nowMs - ts >= 0 && nowMs - ts <= SUSTAINED_TIER0_TTL_MS;
  } catch {
    return false;
  }
}

export function writeSustainedTier0(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined,
  active: boolean,
  nowMs = Date.now(),
): void {
  if (!storage) return;
  try {
    if (active) storage.setItem(SUSTAINED_TIER0_KEY, String(Math.round(nowMs)));
    else storage.removeItem(SUSTAINED_TIER0_KEY);
  } catch {
    /* Storage is optional. */
  }
}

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

export interface NationwideQualityBudget {
  tier: QualityTier;
  /** Maximum resident DEM+orthophoto quadtree terrain tiles across Japan. */
  maxTerrainTiles: number;
  /** Default mesh segments per side for z8/z10/z12 terrain tiles. */
  gridSegments: number;
  /** Mesh segments per side for close-range z14 terrain tiles. */
  closeGridSegments: number;
  /** Maximum orthophoto texture dimension (px) per terrain tile. */
  maxTexturePx: number;
  /** Horizon fade radius at low altitude (AGL <= 500 m), in metres. */
  groundFarLow: number;
  /** Horizon fade radius at cruise altitude (AGL >= 6000 m), in metres. */
  groundFarCruise: number;
  /** Maximum resident nationwide procedural city tiles. */
  maxCityTiles: number;
  /** Worker LRU blob cache entry limit for GSI DEM/photo tiles. */
  workerCacheLimit: number;
  /** Maximum concurrent tile fetches while hovering/exploring. */
  maxConcurrentIdle: number;
  /** Maximum concurrent tile fetches during fast cruise flight. */
  maxConcurrentFlight: number;
  /** Maximum terrain tile GPU texture/mesh uploads committed per frame. */
  maxUploadsPerFrame: number;
}

export interface EffectBudget {
  tier: QualityTier;
  /** Enable optical starburst (光芒) post-processing pass. */
  starburst: boolean;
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
  /** Active UnrealBloomPass mip levels (3..5; lower tiers skip wide blurs and renormalize weights). */
  bloomMips: number;
  /** Offscreen volumetric atmosphere (valley mist / Hokkaido aurora) render scale. */
  volAtmoScale: number;
  /** Pixel cap for offscreen volumetric atmosphere render target. */
  volAtmoMaxPixels: number;
  /** Raymarch step budget for valley mist mode. */
  volAtmoMistSteps: number;
  /** Raymarch step budget for Hokkaido aurora mode. */
  volAtmoAuroraSteps: number;
  /** Separable bilateral blur passes for volumetric atmosphere. */
  volAtmoBlurPasses: 1 | 2;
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
  /** Square resolution (px) for the baked 2D road SDF field texture. */
  roadFieldSize: number;
  /** Cloud column lookup render-target width (2 side-by-side pages, RGBA16F). */
  cloudColumnsWidth: number;
  /** Cloud column lookup render-target height (RGBA16F). */
  cloudColumnsHeight: number;
  /** Streaming radius (metres) for procedural street props around the camera. */
  streetPropRadius: number;
  /** Maximum active procedural street prop instances. */
  streetPropMaxCount: number;
  /** Maximum resident 3D voxel road tiles (0 uses the crisp 2D road SDF directly). */
  voxelRoadTileCap: number;
  /** Square atlas resolution (px) per tile for forest billboard impostors. */
  forestImpostorAtlasSize: number;
}

const BUDGETS: readonly RegionalQualityBudget[] = [
  {
    tier: 0,
    detailRadius: 2.6,
    skylineRadius: 2.6,
    buildingConcurrency: 2,
    neighborhoodRadius: 2.8,
    neighborhoodFalloff: 1.75,
    groundFar: 26000,
    groundLoad: 38000,
    groundUnload: 48000,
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
    groundFar: 40000,
    groundLoad: 52000,
    groundUnload: 66000,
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
    starburst: false,
    sunRays: false,
    sunRaysScale: 0,
    cloudSteps: 18,
    cloudScale: 0.38,
    cloudMaxPixels: 180_000,
    cloudHistoryMaxPixels: 240_000,
    waterReflection: false,
    waterReflectionScale: 0,
    waterReflectionMaxWidth: 0,
    shadowSize: 1024,
    msaaSamples: 0,
    bloomMaxWidth: 512,
    bloomMips: 3,
    volAtmoScale: 0.30,
    volAtmoMaxPixels: 135_000,
    volAtmoMistSteps: 10,
    volAtmoAuroraSteps: 14,
    volAtmoBlurPasses: 1,
    carsHz: 15,
    carsFraction: 0.25,
    forestCacheBytes: 6_000_000,
    terrainCacheLimit: 1,
    maxRenderPixels: 950_000,
    roadFieldSize: 1024,
    cloudColumnsWidth: 512,
    cloudColumnsHeight: 256,
    streetPropRadius: 160,
    streetPropMaxCount: 3000,
    voxelRoadTileCap: 0,
    forestImpostorAtlasSize: 256,
  },
  {
    tier: 1,
    starburst: true,
    sunRays: true,
    sunRaysScale: 0.30,
    cloudSteps: 24,
    cloudScale: 0.44,
    cloudMaxPixels: 320_000,
    cloudHistoryMaxPixels: 440_000,
    waterReflection: true,
    waterReflectionScale: 0.32,
    waterReflectionMaxWidth: 512,
    shadowSize: 1280,
    msaaSamples: 0,
    bloomMaxWidth: 768,
    bloomMips: 3,
    volAtmoScale: 0.35,
    volAtmoMaxPixels: 200_000,
    volAtmoMistSteps: 12,
    volAtmoAuroraSteps: 16,
    volAtmoBlurPasses: 2,
    carsHz: 20,
    carsFraction: 0.50,
    forestCacheBytes: 10_000_000,
    terrainCacheLimit: 2,
    maxRenderPixels: 1_600_000,
    roadFieldSize: 1024,
    cloudColumnsWidth: 512,
    cloudColumnsHeight: 256,
    streetPropRadius: 220,
    streetPropMaxCount: 6000,
    voxelRoadTileCap: 20,
    forestImpostorAtlasSize: 256,
  },
  {
    tier: 2,
    starburst: true,
    sunRays: true,
    sunRaysScale: 0.36,
    cloudSteps: 30,
    cloudScale: 0.50,
    cloudMaxPixels: 520_000,
    cloudHistoryMaxPixels: 780_000,
    waterReflection: true,
    waterReflectionScale: 0.40,
    waterReflectionMaxWidth: 768,
    shadowSize: 1536,
    msaaSamples: 0,
    bloomMaxWidth: 896,
    bloomMips: 3,
    volAtmoScale: 0.40,
    volAtmoMaxPixels: 280_000,
    volAtmoMistSteps: 16,
    volAtmoAuroraSteps: 18,
    volAtmoBlurPasses: 2,
    carsHz: 30,
    carsFraction: 0.75,
    forestCacheBytes: 16_000_000,
    terrainCacheLimit: 2,
    maxRenderPixels: 3_200_000,
    roadFieldSize: 2048,
    cloudColumnsWidth: 1024,
    cloudColumnsHeight: 512,
    streetPropRadius: 280,
    streetPropMaxCount: 10000,
    voxelRoadTileCap: 36,
    forestImpostorAtlasSize: 512,
  },
  {
    tier: 3,
    starburst: true,
    sunRays: true,
    sunRaysScale: 0.42,
    cloudSteps: 38,
    cloudScale: 0.58,
    cloudMaxPixels: 820_000,
    cloudHistoryMaxPixels: 1_250_000,
    waterReflection: true,
    waterReflectionScale: 0.48,
    waterReflectionMaxWidth: 960,
    shadowSize: 2048,
    msaaSamples: 0,
    bloomMaxWidth: 1024,
    bloomMips: 4,
    volAtmoScale: 0.42,
    volAtmoMaxPixels: 360_000,
    volAtmoMistSteps: 20,
    volAtmoAuroraSteps: 22,
    volAtmoBlurPasses: 2,
    carsHz: 30,
    carsFraction: 1.0,
    forestCacheBytes: 24_000_000,
    terrainCacheLimit: 3,
    maxRenderPixels: 4_500_000,
    roadFieldSize: 2048,
    cloudColumnsWidth: 1024,
    cloudColumnsHeight: 512,
    streetPropRadius: 300,
    streetPropMaxCount: 11000,
    voxelRoadTileCap: 48,
    forestImpostorAtlasSize: 512,
  },
  {
    tier: 4,
    starburst: true,
    sunRays: true,
    sunRaysScale: 0.65,
    cloudSteps: 56,
    cloudScale: 1.0,
    cloudMaxPixels: 1_800_000,
    cloudHistoryMaxPixels: 2_600_000,
    waterReflection: true,
    waterReflectionScale: 0.68,
    waterReflectionMaxWidth: 1280,
    shadowSize: 4096,
    msaaSamples: 4,
    bloomMaxWidth: 1600,
    bloomMips: 5,
    volAtmoScale: 0.48,
    volAtmoMaxPixels: 520_000,
    volAtmoMistSteps: 24,
    volAtmoAuroraSteps: 24,
    volAtmoBlurPasses: 2,
    carsHz: 30,
    carsFraction: 1.0,
    forestCacheBytes: 36_000_000,
    terrainCacheLimit: 4,
    maxRenderPixels: 6_220_800,
    roadFieldSize: 4096,
    cloudColumnsWidth: 2048,
    cloudColumnsHeight: 1024,
    streetPropRadius: 420,
    streetPropMaxCount: 14000,
    voxelRoadTileCap: 64,
    forestImpostorAtlasSize: 512,
  },
];

export function regionalBudgetForTier(tier: QualityTier): RegionalQualityBudget {
  return BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

export const NATIONWIDE_BUDGETS: readonly NationwideQualityBudget[] = [
  {
    tier: 0,
    maxTerrainTiles: 48,
    gridSegments: 16,
    closeGridSegments: 32,
    maxTexturePx: 256,
    groundFarLow: 62000,
    groundFarCruise: 115000,
    maxCityTiles: 12,
    workerCacheLimit: 120,
    maxConcurrentIdle: 3,
    maxConcurrentFlight: 2,
    maxUploadsPerFrame: 1,
  },
  {
    tier: 1,
    maxTerrainTiles: 72,
    gridSegments: 32,
    closeGridSegments: 32,
    maxTexturePx: 256,
    groundFarLow: 76000,
    groundFarCruise: 145000,
    maxCityTiles: 24,
    workerCacheLimit: 200,
    maxConcurrentIdle: 4,
    maxConcurrentFlight: 2,
    maxUploadsPerFrame: 1,
  },
  {
    tier: 2,
    maxTerrainTiles: 110,
    gridSegments: 32,
    closeGridSegments: 32,
    maxTexturePx: 256,
    groundFarLow: 95000,
    groundFarCruise: 175000,
    maxCityTiles: 40,
    workerCacheLimit: 320,
    maxConcurrentIdle: 6,
    maxConcurrentFlight: 3,
    maxUploadsPerFrame: 2,
  },
  {
    tier: 3,
    maxTerrainTiles: 150,
    gridSegments: 32,
    closeGridSegments: 32,
    maxTexturePx: 512,
    groundFarLow: 115000,
    groundFarCruise: 205000,
    maxCityTiles: 64,
    workerCacheLimit: 420,
    maxConcurrentIdle: 8,
    maxConcurrentFlight: 4,
    maxUploadsPerFrame: 2,
  },
  {
    tier: 4,
    maxTerrainTiles: 200,
    gridSegments: 32,
    closeGridSegments: 48,
    maxTexturePx: 512,
    groundFarLow: 135000,
    groundFarCruise: 240000,
    maxCityTiles: 96,
    workerCacheLimit: 600,
    maxConcurrentIdle: 10,
    maxConcurrentFlight: 4,
    maxUploadsPerFrame: 3,
  },
];

export function nationwideBudgetForTier(tier: QualityTier): NationwideQualityBudget {
  return NATIONWIDE_BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

/**
 * Smoothly interpolate the nationwide horizon fade distance between low-altitude (`agl <= 500 m`)
 * and cruise-altitude (`agl >= 6000 m`), clamped to `[55000, 240000]` metres.
 */
export function effectiveHorizonFar(tier: QualityTier, aglM: number): number {
  const budget = nationwideBudgetForTier(tier);
  const safeAgl = Number.isNaN(aglM) ? 0 : aglM;
  const t = Math.max(0, Math.min(1, (safeAgl - 500) / (6000 - 500)));
  const smooth = t * t * (3 - 2 * t);
  const far = budget.groundFarLow + (budget.groundFarCruise - budget.groundFarLow) * smooth;
  return Math.max(55000, Math.min(240000, far));
}

export function effectBudgetForTier(tier: QualityTier): EffectBudget {
  return EFFECT_BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

/**
 * Enforce mobile-safe GPU VRAM & render-pass ceilings on touch/coarse devices (unless user explicitly
 * opted into `ultra`). Prevents Android/iOS GPU process OOM and Adreno/Mali MSAA TDR resets while
 * leaving desktop budgets untouched.
 */
export function clampEffectsForMobile(
  eff: EffectBudget,
  coarse: boolean,
  preset: QualityPreset = 'auto',
): EffectBudget {
  if (!coarse || parseQualityPreset(preset) === 'ultra') return eff;
  const auto = parseQualityPreset(preset) === 'auto';
  return {
    ...eff,
    msaaSamples: 0,
    waterReflection: false,
    waterReflectionScale: 0,
    waterReflectionMaxWidth: 0,
    shadowSize: Math.min(eff.shadowSize, auto ? 768 : 1024),
    roadFieldSize: Math.min(eff.roadFieldSize, auto ? 768 : 1024),
    maxRenderPixels: Math.min(eff.maxRenderPixels, auto ? 850_000 : 1_350_000),
    bloomMaxWidth: Math.min(eff.bloomMaxWidth, auto ? 512 : 640),
    bloomMips: Math.min(eff.bloomMips, 3),
    cloudMaxPixels: Math.min(eff.cloudMaxPixels, auto ? 210_000 : 300_000),
    cloudHistoryMaxPixels: Math.min(eff.cloudHistoryMaxPixels, auto ? 260_000 : 380_000),
    cloudColumnsWidth: Math.min(eff.cloudColumnsWidth, 512),
    cloudColumnsHeight: Math.min(eff.cloudColumnsHeight, 256),
    volAtmoMaxPixels: Math.min(eff.volAtmoMaxPixels, 160_000),
    volAtmoBlurPasses: 1,
    forestCacheBytes: Math.min(eff.forestCacheBytes, auto ? 4_000_000 : 8_000_000),
    terrainCacheLimit: auto ? 0 : Math.min(eff.terrainCacheLimit, 1),
    streetPropMaxCount: Math.min(eff.streetPropMaxCount, auto ? 2400 : 4500),
    voxelRoadTileCap: Math.min(eff.voxelRoadTileCap, auto ? 0 : 16),
    forestImpostorAtlasSize: Math.min(eff.forestImpostorAtlasSize, 256),
  };
}

/**
 * Clamp regional terrain/patch/orthophoto streaming radii on touch/coarse devices so resident 2K
 * ground patches stay bounded well below mobile GPU process memory limits.
 */
export function clampBudgetForMobile(
  budget: RegionalQualityBudget,
  coarse: boolean,
  preset: QualityPreset = 'auto',
): RegionalQualityBudget {
  if (!coarse || parseQualityPreset(preset) === 'ultra') return budget;
  const auto = parseQualityPreset(preset) === 'auto';
  return {
    ...budget,
    detailRadius: Math.min(budget.detailRadius, auto ? 2.6 : 3.6),
    skylineRadius: Math.min(budget.skylineRadius, auto ? 2.6 : 3.4),
    buildingConcurrency: Math.min(budget.buildingConcurrency, 2),
    neighborhoodRadius: Math.min(budget.neighborhoodRadius, auto ? 2.8 : 3.6),
    groundFar: Math.min(budget.groundFar, auto ? 26_000 : 36000),
    groundLoad: Math.min(budget.groundLoad, auto ? 34_000 : 46000),
    groundUnload: Math.min(budget.groundUnload, auto ? 40_000 : 54000),
    groundConcurrency: Math.min(budget.groundConcurrency, 2),
    photoRadius: Math.min(budget.photoRadius, auto ? 1 : 2) as 1 | 2 | 3,
  };
}

/**
 * Clamp nationwide terrain/city tile residency on touch/coarse devices to prevent VRAM exhaustion
 * during fast airliner cruises across Japan.
 */
export function clampNationwideBudgetForMobile(
  budget: NationwideQualityBudget,
  coarse: boolean,
  preset: QualityPreset = 'auto',
): NationwideQualityBudget {
  if (!coarse || parseQualityPreset(preset) === 'ultra') return budget;
  return {
    ...budget,
    maxTerrainTiles: Math.min(budget.maxTerrainTiles, 44),
    maxTexturePx: Math.min(budget.maxTexturePx, 256),
    maxCityTiles: Math.min(budget.maxCityTiles, 16),
    workerCacheLimit: Math.min(budget.workerCacheLimit, 120),
    maxConcurrentIdle: Math.min(budget.maxConcurrentIdle, 3),
    maxConcurrentFlight: Math.min(budget.maxConcurrentFlight, 2),
    maxUploadsPerFrame: 1,
  };
}

/** Compute effective traffic simulation rate (15..30 Hz) based on tier budget and camera context. */
export function effectiveCarsHz(
  budgetHz: number,
  context: { birdFlying?: boolean; altitudeM?: number; exploring?: boolean } = {},
): number {
  const capped = Math.max(15, Math.min(30, Number.isFinite(budgetHz) ? budgetHz : 30));
  if (context.birdFlying) return 15;
  const alt = context.altitudeM ?? 0;
  if (alt > 250) return Math.min(capped, 20);
  return capped;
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
const WEAK_MOBILE_GPU =
  /(?:adreno(?:\s*\(tm\))?\s*(?:[1-5]\d\d|6[0-4]\d|70\d|71\d)\b|mali-(?:[2-4]\d\d|t\d+|g[35]\d|g68)\b|\b(?:powervr|img\s*(?:bxm|ge)|vivante|tegra|xclipse\s*5\d\d)\b)/i;
const STRONG_GPU = /\b(rtx|gtx\s*(?:10[78]|16[6]|20|30|40|50)|radeon\s*(?:rx|pro)|apple\s*m[1-9]|arc\s*a[57]|quadro|geforce)\b/i;

export function isWeakMobileGpu(renderer = ''): boolean {
  return SOFTWARE_RENDERER.test(renderer) || WEAK_MOBILE_GPU.test(renderer);
}

export interface HeroQualityInput {
  coarse: boolean;
  cores: number;
  memoryGb?: number;
  width: number;
  renderer?: string;
  preset?: QualityPreset;
  /** True when a prior runtime FPS probe dropped to tier 0 for a sustained period on this device. */
  sustainedTier0?: boolean;
}

/**
 * Pick initial Hero rendering quality scale (lite data path when < 0.75).
 * Auto touch devices use the mobile atlas even with a fast GPU. Full-resolution
 * orthophotos remain resident after a frame-time downgrade, so choose at boot.
 * Explicit user presets (`lowest` / `low` / `medium` / `high` / `ultra`) override automatic classification.
 */
export function detectHeroQuality({
  coarse,
  cores,
  memoryGb,
  width,
  renderer = '',
  preset = 'auto',
  sustainedTier0 = false,
}: HeroQualityInput): number {
  const software = SOFTWARE_RENDERER.test(renderer);
  if (software) return 0.58;

  const constrained = (memoryGb !== undefined && memoryGb <= 2) || cores <= 2;
  const normalizedPreset = parseQualityPreset(preset);
  if (normalizedPreset === 'lowest') return 0.58;
  if (normalizedPreset === 'low') return constrained ? 0.58 : 0.68;
  if (normalizedPreset === 'medium') return constrained ? 0.58 : 0.85;
  if (normalizedPreset === 'high') return coarse || width < 900 ? 0.85 : 1.0;
  if (normalizedPreset === 'ultra') {
    return coarse && width < 900 ? ((memoryGb === undefined || memoryGb >= 8) ? 1.0 : 0.85) : 1.0;
  }

  if (constrained) {
    return 0.58;
  }
  if (sustainedTier0) {
    return 0.68;
  }
  if (coarse) {
    const lowOrMidRam = memoryGb !== undefined && memoryGb <= 4;
    const modestCores = cores <= 6;
    if (lowOrMidRam || modestCores || isWeakMobileGpu(renderer)) {
      return 0.68;
    }
    return 0.72;
  }
  if (width < 900 || (memoryGb !== undefined && memoryGb <= 4) || cores <= 4) {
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
  // Start with the 256-segment terrain grid and thin core. Promote to
  // tier 1 after sustained headroom without rebuilding those assets.
  if (spec.coarse) return { initial: 0, max: 1 };
  if (lowRam || spec.cores <= 2) {
    return { initial: 0, max: 1 };
  }
  if (spec.width < 900 || spec.quality < 0.75 || midRam) {
    return { initial: 1, max: 3 };
  }
  if (STRONG_GPU.test(renderer) && spec.cores >= 8 && (spec.memoryGb === undefined || spec.memoryGb >= 8)) {
    return { initial: 3, max: 4 };
  }
  return { initial: 2, max: 3 };
}

export interface PresetRange {
  initial: QualityTier;
  max: QualityTier;
  dprCap: number | null;
  preferUltra: boolean;
}

/** Map a user-selected quality preset onto tier bounds and DPR ceiling while preserving safe fallbacks. */
export function resolvePresetRange(
  base: { initial: QualityTier; max: QualityTier },
  preset: QualityPreset,
  renderer = '',
): PresetRange {
  const software = SOFTWARE_RENDERER.test(renderer);
  switch (parseQualityPreset(preset)) {
    case 'lowest':
      return { initial: 0, max: 0, dprCap: 1.0, preferUltra: false };
    case 'low':
      if (software) return { initial: 0, max: 1, dprCap: 1.0, preferUltra: false };
      return { initial: 1, max: 1, dprCap: 1.25, preferUltra: false };
    case 'medium':
      if (software) return { initial: 0, max: 1, dprCap: 1.25, preferUltra: false };
      return { initial: 2, max: 2, dprCap: 1.5, preferUltra: false };
    case 'high':
      if (software) return { initial: 0, max: 1, dprCap: 1.25, preferUltra: false };
      return { initial: 3, max: 3, dprCap: 2.0, preferUltra: false };
    case 'ultra':
      if (software) return { initial: 0, max: 1, dprCap: 1.25, preferUltra: false };
      return { initial: 4, max: 4, dprCap: null, preferUltra: true };
    case 'auto':
    default:
      return { initial: base.initial, max: base.max, dprCap: null, preferUltra: false };
  }
}

export interface AdaptiveQualityState {
  tier: QualityTier;
  preset: QualityPreset;
  pixelRatio: number;
  budget: RegionalQualityBudget;
  effects: EffectBudget;
  tierChanged: boolean;
  dprChanged: boolean;
  sustainedTier0: boolean;
  sustainedTier0Changed: boolean;
  /** True when user picked an explicit preset (e.g. high/ultra) and safety lowered tier below its target. */
  degradedFromPreset: boolean;
}

const PRESET_TARGET_TIER: Record<Exclude<QualityPreset, 'auto'>, QualityTier> = {
  lowest: 0,
  low: 1,
  medium: 2,
  high: 3,
  ultra: 4,
};

/**
 * Bidirectional runtime quality controller: lowers regional draw distance or pixel ratio when
 * sustained FPS drops, and smoothly restores sharpness and higher draw-distance tiers once
 * frame pacing shows steady headroom.
 */
export function createAdaptiveQuality(
  spec: HardwareSpec,
  initialMaxDpr: number,
  initialPreset: QualityPreset = 'auto',
) {
  const baseRange = detectQualityRange(spec);
  const renderer = spec.renderer ?? '';
  const strongGpu = STRONG_GPU.test(renderer);
  let preset: QualityPreset = parseQualityPreset(initialPreset);
  const presetRange = (next: QualityPreset): PresetRange => {
    const resolved = resolvePresetRange(baseRange, next, renderer);
    return spec.coarse && next === 'auto' ? { ...resolved, dprCap: 1.5 } : resolved;
  };
  let range = presetRange(preset);
  let tier: QualityTier = range.initial;
  const mobileRetina = spec.coarse && spec.quality >= 0.72 && initialMaxDpr >= 1.5;
  const minDpr = !SOFTWARE_RENDERER.test(renderer) && (mobileRetina || (initialMaxDpr >= 1.75 && spec.quality >= 0.8)) ? 1.25 : 0.75;
  const dprFloor = (cap: number) => (cap >= (mobileRetina ? 1.5 : 1.75) ? minDpr : 0.75);
  let baseMaxDpr = Math.max(minDpr, initialMaxDpr);
  const computeMaxDpr = (rawMax: number, cap: number | null) => {
    const capped = cap !== null ? Math.min(rawMax, cap) : rawMax;
    const floor = dprFloor(capped);
    return Math.max(floor, capped);
  };
  let maxDpr = computeMaxDpr(baseMaxDpr, range.dprCap);
  let pixelRatio = maxDpr;
  const BASE_PROMOTE_COOLDOWN = 6;
  const MAX_THERMAL_PROMOTE_COOLDOWN = 22;
  const MAX_BOUNCE_PROMOTE_COOLDOWN = 180;
  const BASE_DPR_DOWNGRADE_COOLDOWN = 10;
  const BASE_DPR_PROMOTE_COOLDOWN = 16;
  const MAX_THERMAL_DPR_PROMOTE_COOLDOWN = 30;
  const MAX_BOUNCE_DPR_PROMOTE_COOLDOWN = 240;
  const HEALTHY_RESET_SEC = 30;
  const BOUNCE_WINDOW_SEC = 30;
  const SPIKE_THRESHOLD_MS = 100;

  let emaMs = 16.67;
  let slowSeconds = 0;
  let fastSeconds = 0;
  let dprSlowSeconds = 0;
  let dprFastSeconds = 0;
  let ultraHeadroomSeconds = 0;
  let ultraOverloadSeconds = 0;
  let tier0Seconds = 0;
  let healthySeconds = 0;
  let consecutiveSpikes = 0;
  let sustainedTier0 = false;
  let lastChangeAt = -Infinity;
  let lastDprChangeAt = -Infinity;
  let lastTierPromoteAt = -Infinity;
  let lastPromotedToTier: QualityTier | null = null;
  let bouncedTier: QualityTier | null = null;
  let tierBounceCooldown = 0;
  let lastDprPromoteAt = -Infinity;
  let lastPromotedToDpr: number | null = null;
  let bouncedDpr: number | null = null;
  let dprBounceCooldown = 0;
  let promoteCooldown = BASE_PROMOTE_COOLDOWN;
  let dprDowngradeCooldown = BASE_DPR_DOWNGRADE_COOLDOWN;
  let dprPromoteCooldown = BASE_DPR_PROMOTE_COOLDOWN;
  let startedAt: number | undefined;
  let settleRemainingSec = 0;

  const isDegradedFromPreset = (): boolean =>
    preset !== 'auto' && tier < PRESET_TARGET_TIER[preset];

  // Coarse 0.25x DPR rungs keep canvas/FBO reallocations rare (at most 3 steps from 2.0x -> 1.25x).
  const dprStep = 0.25;
  const activeMinDpr = () => dprFloor(maxDpr);
  const snapDownDpr = (current: number, floor: number) => {
    const stepped = Math.floor((current - 1e-4) / dprStep) * dprStep;
    const next = Math.min(current - dprStep, stepped);
    return Math.max(floor, Math.round(next * 1000) / 1000);
  };
  const snapUpDpr = (current: number, ceiling: number) => {
    const stepped = Math.ceil((current + 1e-4) / dprStep) * dprStep;
    const next = Math.max(current + dprStep, stepped);
    return Math.min(ceiling, Math.round(next * 1000) / 1000);
  };

  function snapshot(tierChanged = false, dprChanged = false, sustainedTier0Changed = false): AdaptiveQualityState {
    return {
      tier,
      preset,
      pixelRatio,
      budget: clampBudgetForMobile(regionalBudgetForTier(tier), spec.coarse, preset),
      effects: clampEffectsForMobile(effectBudgetForTier(tier), spec.coarse, preset),
      tierChanged,
      dprChanged,
      sustainedTier0,
      sustainedTier0Changed,
      degradedFromPreset: isDegradedFromPreset(),
    };
  }

  return {
    get tier() { return tier; },
    get maxTier() { return range.max; },
    get preset() { return preset; },
    get dprCap() { return range.dprCap; },
    get pixelRatio() { return pixelRatio; },
    get budget() { return clampBudgetForMobile(regionalBudgetForTier(tier), spec.coarse, preset); },
    get effects() { return clampEffectsForMobile(effectBudgetForTier(tier), spec.coarse, preset); },
    get sustainedTier0() { return sustainedTier0; },
    get degradedFromPreset() { return isDegradedFromPreset(); },
    get settleHolding() { return settleRemainingSec > 0; },
    /**
     * Pause adaptive tier/DPR downgrades for `durationSec` seconds while post-teleport /
     * airport-jump / warp-exit streaming bursts settle.
     */
    holdSettle(durationSec = 3.0): void {
      const dur = Number.isFinite(durationSec) ? Math.max(0, durationSec) : 3.0;
      if (dur <= 0) return;
      settleRemainingSec = Math.max(settleRemainingSec, dur);
      slowSeconds = 0;
      fastSeconds = 0;
      dprSlowSeconds = 0;
      dprFastSeconds = 0;
      ultraHeadroomSeconds = 0;
      ultraOverloadSeconds = 0;
      consecutiveSpikes = 0;
    },
    setPreset(nextPreset: QualityPreset): AdaptiveQualityState {
      const normalized = parseQualityPreset(nextPreset);
      if (normalized === preset) return snapshot();
      const prevTier = tier;
      const prevDpr = pixelRatio;
      const prevRange = range;
      preset = normalized;
      range = presetRange(preset);
      slowSeconds = 0;
      fastSeconds = 0;
      dprSlowSeconds = 0;
      dprFastSeconds = 0;
      ultraHeadroomSeconds = 0;
      ultraOverloadSeconds = 0;
      tier0Seconds = 0;
      healthySeconds = 0;
      consecutiveSpikes = 0;
      const prevSustained = sustainedTier0;
      if (preset === 'low' || preset === 'medium' || preset === 'high' || preset === 'ultra') {
        sustainedTier0 = false;
      }
      lastChangeAt = -Infinity;
      lastDprChangeAt = -Infinity;
      lastTierPromoteAt = -Infinity;
      lastPromotedToTier = null;
      bouncedTier = null;
      tierBounceCooldown = 0;
      lastDprPromoteAt = -Infinity;
      lastPromotedToDpr = null;
      bouncedDpr = null;
      dprBounceCooldown = 0;
      promoteCooldown = BASE_PROMOTE_COOLDOWN;
      dprDowngradeCooldown = BASE_DPR_DOWNGRADE_COOLDOWN;
      dprPromoteCooldown = BASE_DPR_PROMOTE_COOLDOWN;
      if (preset !== 'auto') {
        tier = range.initial;
      } else {
        const restored = prevRange.max < range.initial ? Math.max(tier, range.initial) : tier;
        tier = Math.max(0, Math.min(range.max, restored)) as QualityTier;
      }
      const prevMax = maxDpr;
      maxDpr = computeMaxDpr(baseMaxDpr, range.dprCap);
      const floor = activeMinDpr();
      if (preset !== 'auto') {
        pixelRatio = Math.max(floor, maxDpr);
      } else {
        if (pixelRatio > maxDpr) {
          pixelRatio = maxDpr;
        } else if (Math.abs(pixelRatio - prevMax) < 1e-3) {
          pixelRatio = maxDpr;
        }
        if (pixelRatio < floor) pixelRatio = floor;
      }
      return snapshot(tier !== prevTier, Math.abs(pixelRatio - prevDpr) > 1e-3, sustainedTier0 !== prevSustained);
    },
    setMaxDpr(nextMax: number) {
      baseMaxDpr = Math.max(0.75, nextMax);
      const clamped = computeMaxDpr(baseMaxDpr, range.dprCap);
      const floor = dprFloor(clamped);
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
      const rawMs = dt * 1000;
      // Cap per-frame timer accumulation so a single long stall/GC frame can never trip sustained overload windows.
      const accumDt = Math.min(dt, 0.08);
      const holdingTimer = settleRemainingSec > 0;
      if (holdingTimer) {
        settleRemainingSec = Math.max(0, settleRemainingSec - accumDt);
      }
      // Reject isolated single-frame spikes (shader compile / GC pause / tab switch) before touching EMA or timers.
      if (rawMs > SPIKE_THRESHOLD_MS) {
        consecutiveSpikes++;
        if (consecutiveSpikes === 1 && !holdingTimer) {
          return snapshot();
        }
      } else {
        consecutiveSpikes = 0;
      }

      const clampedMs = Math.min(80, rawMs);
      if (holdingTimer) {
        // Keep EMA from latching onto temporary post-teleport streaming bursts while settle hold is active.
        emaMs = emaMs * 0.85 + Math.min(clampedMs, 16.67) * 0.15;
      } else {
        emaMs = emaMs * 0.88 + clampedMs * 0.12;
      }

      if (settleHold || holdingTimer || nowSec - startedAt < 3.5) {
        slowSeconds = 0;
        fastSeconds = 0;
        dprSlowSeconds = 0;
        dprFastSeconds = 0;
        ultraHeadroomSeconds = 0;
        ultraOverloadSeconds = 0;
        return snapshot();
      }

      let sustainedChanged = false;
      if (tier === 0 && emaMs > 30) {
        tier0Seconds += accumDt;
        if (!sustainedTier0 && tier0Seconds >= 10.0) {
          sustainedTier0 = true;
          sustainedChanged = true;
        }
      } else if (tier > 0) {
        tier0Seconds = Math.max(0, tier0Seconds - accumDt * 2);
        if (sustainedTier0 && tier >= 2) {
          sustainedTier0 = false;
          sustainedChanged = true;
        }
      } else {
        tier0Seconds = Math.max(0, tier0Seconds - accumDt * 0.5);
      }

      const validGpuMs = gpuMs !== null && Number.isFinite(gpuMs) && gpuMs > 0 ? gpuMs : null;

      const recordTierDowngrade = (fromTier: QualityTier) => {
        const isBounce =
          lastPromotedToTier === fromTier && nowSec - lastTierPromoteAt <= BOUNCE_WINDOW_SEC;
        slowSeconds = 0;
        fastSeconds = 0;
        dprSlowSeconds = 0;
        ultraHeadroomSeconds = 0;
        ultraOverloadSeconds = 0;
        healthySeconds = 0;
        lastChangeAt = nowSec;
        if (isBounce) {
          bouncedTier =
            bouncedTier === null ? fromTier : (Math.min(bouncedTier, fromTier) as QualityTier);
          tierBounceCooldown = Math.min(
            MAX_BOUNCE_PROMOTE_COOLDOWN,
            Math.max(tierBounceCooldown * 2.5, 60),
          );
        }
        const factor = fromTier === 4 ? 1.5 : 1.4;
        promoteCooldown = Math.min(MAX_THERMAL_PROMOTE_COOLDOWN, promoteCooldown * factor);
        tier = (fromTier - 1) as QualityTier;
      };

      // Step down from Ultra (tier 4) when GPU frame time or pacing loses headroom;
      // relax thresholds when the user explicitly selected Ultra while preserving FPS-collapse protection.
      if (tier === 4) {
        const explicitUltra = preset === 'ultra';
        const gpuLimit = explicitUltra ? 28.0 : 17.5;
        const emaLimit = explicitUltra ? 34.0 : 23.5;
        const holdSeconds = explicitUltra ? 2.4 : 1.2;
        const ultraHeavy = (validGpuMs !== null && validGpuMs > gpuLimit) || emaMs > emaLimit;
        if (ultraHeavy) {
          ultraOverloadSeconds += accumDt;
          if (ultraOverloadSeconds >= holdSeconds) {
            recordTierDowngrade(4);
            return snapshot(true, false, sustainedChanged);
          }
        } else {
          ultraOverloadSeconds = Math.max(0, ultraOverloadSeconds - accumDt * 1.5);
        }
      } else {
        ultraOverloadSeconds = 0;
      }

      // Wide asymmetric hysteresis deadbands prevent tier/DPR oscillation under steady borderline or thermal noise.
      const isSlow = emaMs > 32.0; // < ~31.25 FPS sustained
      const isFast = emaMs < 18.5; // > ~54 FPS sustained
      const isDprSlow = emaMs > 34.5; // < ~29 FPS sustained before reallocating framebuffers
      const isDprFast = emaMs < 18.0; // > ~55.5 FPS sustained before stepping resolution back up

      if (isSlow) {
        slowSeconds += accumDt;
        fastSeconds = Math.max(0, fastSeconds - accumDt * 2);
        ultraHeadroomSeconds = 0;
      } else if (isFast) {
        fastSeconds += accumDt;
        slowSeconds = Math.max(0, slowSeconds - accumDt * 2);
      } else {
        // Drain both accumulators symmetrically inside the deadband so slow thermal waves cannot ratchet.
        slowSeconds = Math.max(0, slowSeconds - accumDt);
        fastSeconds = Math.max(0, fastSeconds - accumDt);
      }

      if (isDprSlow) {
        dprSlowSeconds += accumDt;
        dprFastSeconds = Math.max(0, dprFastSeconds - accumDt * 2.5);
      } else if (isDprFast) {
        dprFastSeconds += accumDt;
        dprSlowSeconds = Math.max(0, dprSlowSeconds - accumDt * 2.5);
      } else {
        dprSlowSeconds = Math.max(0, dprSlowSeconds - accumDt);
        dprFastSeconds = Math.max(0, dprFastSeconds - accumDt);
      }

      // Smoothly reset escalated cooldowns after sustained healthy headroom (> 30 s) for genuine thermal recovery.
      const isHealthy =
        emaMs < 19.0 &&
        slowSeconds === 0 &&
        dprSlowSeconds === 0 &&
        ultraOverloadSeconds === 0;
      if (isHealthy) {
        healthySeconds += accumDt;
        if (healthySeconds >= HEALTHY_RESET_SEC) {
          promoteCooldown = Math.max(BASE_PROMOTE_COOLDOWN, promoteCooldown - accumDt * 3.0);
          dprPromoteCooldown = Math.max(BASE_DPR_PROMOTE_COOLDOWN, dprPromoteCooldown - accumDt * 3.0);
          dprDowngradeCooldown = Math.max(
            BASE_DPR_DOWNGRADE_COOLDOWN,
            dprDowngradeCooldown - accumDt * 1.5,
          );
          if (
            bouncedTier !== null &&
            tier >= bouncedTier &&
            nowSec - lastTierPromoteAt >= HEALTHY_RESET_SEC
          ) {
            bouncedTier = null;
            tierBounceCooldown = 0;
          }
          if (
            bouncedDpr !== null &&
            pixelRatio >= bouncedDpr - 0.04 &&
            nowSec - lastDprPromoteAt >= HEALTHY_RESET_SEC
          ) {
            bouncedDpr = null;
            dprBounceCooldown = 0;
          }
        }
      } else if (emaMs > 24.0 || slowSeconds > 0 || dprSlowSeconds > 0 || ultraOverloadSeconds > 0) {
        healthySeconds = Math.max(0, healthySeconds - accumDt * 2);
      }

      // Measure sustained GPU headroom for promoting into Ultra (tier 4); prefer GPU timer queries over vsync-capped rAF FPS.
      if (tier === 3 && range.max >= 4 && pixelRatio >= maxDpr - 1e-3) {
        const gpuLimit = range.preferUltra ? 15.2 : 13.8;
        const emaLimit = range.preferUltra ? 20.0 : 19.0;
        const fallbackEma = range.preferUltra ? 18.5 : 15.0;
        const hasUltraHeadroom = validGpuMs !== null
          ? (validGpuMs < gpuLimit && emaMs < emaLimit)
          : ((strongGpu || range.preferUltra) && emaMs < fallbackEma);
        if (hasUltraHeadroom) {
          ultraHeadroomSeconds += accumDt;
        } else {
          ultraHeadroomSeconds = Math.max(0, ultraHeadroomSeconds - accumDt * 2);
        }
        const neededSec = validGpuMs !== null ? (range.preferUltra ? 2.5 : 3.5) : (range.preferUltra ? 3.0 : 5.0);
        const effectiveUltraPromoteCooldown =
          bouncedTier !== null && 4 >= bouncedTier
            ? Math.max(promoteCooldown, tierBounceCooldown)
            : promoteCooldown;
        if (ultraHeadroomSeconds >= neededSec && nowSec - lastChangeAt >= effectiveUltraPromoteCooldown) {
          ultraHeadroomSeconds = 0;
          fastSeconds = 0;
          slowSeconds = 0;
          lastChangeAt = nowSec;
          lastTierPromoteAt = nowSec;
          lastPromotedToTier = 4;
          tier = 4;
          return snapshot(true, false, sustainedChanged);
        }
      } else {
        ultraHeadroomSeconds = 0;
      }

      // Downgrade draw-distance tier first when FPS stays below target; react faster under severe (<20 fps) stall.
      // Tier 4 uses its dedicated overload gate above so explicit Ultra honors its relaxed 28/34 ms / 2.4 s window.
      const downgradeCooldown = emaMs > 50 ? 2.2 : 4.5;
      if (tier > 0 && tier < 4 && slowSeconds >= 2.2 && nowSec - lastChangeAt >= downgradeCooldown) {
        recordTierDowngrade(tier);
        return snapshot(true, false, sustainedChanged);
      }

      // Only resize framebuffers (DPR step-down) at tier 0 after a sustained deficit and dedicated hysteresis cooldown.
      const floorDpr = activeMinDpr();
      const effectiveDprDownCooldown = emaMs > 55 ? Math.min(dprDowngradeCooldown, 8) : dprDowngradeCooldown;
      if (
        tier === 0 &&
        pixelRatio > floorDpr + 0.04 &&
        dprSlowSeconds >= 4.0 &&
        nowSec - lastDprChangeAt >= effectiveDprDownCooldown &&
        nowSec - lastChangeAt >= downgradeCooldown
      ) {
        const nextDpr = snapDownDpr(pixelRatio, floorDpr);
        if (pixelRatio - nextDpr >= 0.04 || nextDpr === floorDpr) {
          const isDprBounce =
            lastPromotedToDpr !== null &&
            Math.abs(pixelRatio - lastPromotedToDpr) < 0.04 &&
            nowSec - lastDprPromoteAt <= BOUNCE_WINDOW_SEC;
          slowSeconds = 0;
          fastSeconds = 0;
          dprSlowSeconds = 0;
          dprFastSeconds = 0;
          healthySeconds = 0;
          lastChangeAt = nowSec;
          lastDprChangeAt = nowSec;
          if (isDprBounce) {
            bouncedDpr = bouncedDpr === null ? pixelRatio : Math.min(bouncedDpr, pixelRatio);
            dprBounceCooldown = Math.min(
              MAX_BOUNCE_DPR_PROMOTE_COOLDOWN,
              Math.max(dprBounceCooldown * 2.5, 60),
            );
          }
          dprDowngradeCooldown = Math.min(24, dprDowngradeCooldown * 1.35);
          dprPromoteCooldown = Math.min(
            MAX_THERMAL_DPR_PROMOTE_COOLDOWN,
            Math.max(BASE_DPR_PROMOTE_COOLDOWN, dprPromoteCooldown * 1.25),
          );
          pixelRatio = nextDpr;
          return snapshot(false, true, sustainedChanged);
        }
      }

      // Recover sharpness with strict hysteresis (never bounce DPR back up on a brief glance at the sky).
      if (pixelRatio < maxDpr - 0.04 && dprFastSeconds >= 6.0) {
        const nextDpr = snapUpDpr(pixelRatio, maxDpr);
        const effectiveDprPromoteCooldown =
          bouncedDpr !== null && nextDpr >= bouncedDpr - 0.04
            ? Math.max(dprPromoteCooldown, dprBounceCooldown)
            : dprPromoteCooldown;
        if (
          nowSec - lastDprChangeAt >= effectiveDprPromoteCooldown &&
          nowSec - lastChangeAt >= promoteCooldown &&
          (nextDpr - pixelRatio >= 0.04 || nextDpr === maxDpr)
        ) {
          fastSeconds = 0;
          slowSeconds = 0;
          dprFastSeconds = 0;
          dprSlowSeconds = 0;
          lastChangeAt = nowSec;
          lastDprChangeAt = nowSec;
          lastDprPromoteAt = nowSec;
          lastPromotedToDpr = nextDpr;
          pixelRatio = nextDpr;
          return snapshot(false, true, sustainedChanged);
        }
      }

      // Once sharpness is restored, promote regional draw-distance tier (up to 3; tier 4 uses GPU headroom above).
      if (pixelRatio >= maxDpr - 0.04 && fastSeconds >= 4.0) {
        const regularMax = Math.min(3, range.max);
        const nextTier = (tier + 1) as QualityTier;
        const effectivePromoteCooldown =
          bouncedTier !== null && nextTier >= bouncedTier
            ? Math.max(promoteCooldown, tierBounceCooldown)
            : promoteCooldown;
        if (tier < regularMax && emaMs < 18.5 && nowSec - lastChangeAt >= effectivePromoteCooldown) {
          fastSeconds = 0;
          slowSeconds = 0;
          lastChangeAt = nowSec;
          lastTierPromoteAt = nowSec;
          lastPromotedToTier = nextTier;
          tier = nextTier;
          return snapshot(true, false, sustainedChanged);
        }
      }

      return snapshot(false, false, sustainedChanged);
    },
  };
}
