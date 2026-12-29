import type { LinearRGB } from './voxel-types.ts';

/**
 * Unified MagicaVoxel-inspired linear RGB palette calibrated to ENV_GLSL HDR sunlight, ACES tone mapping,
 * and bloom threshold = 1.0 (non-emissive white capped at linear Y <= 0.80 to prevent sunlit blowout).
 */
export const VOXEL_PALETTE = {
  // Kyoto wood (京杉・焼杉 — weathered cedar/charcoal tones, not chocolate-orange)
  woodPale: [0.52, 0.35, 0.21] as LinearRGB,
  woodCedar: [0.235, 0.125, 0.064] as LinearRGB,
  woodAged: [0.105, 0.062, 0.036] as LinearRGB,
  woodCharred: [0.040, 0.026, 0.018] as LinearRGB,

  // Roof tiles (いぶし瓦 + muted Japanese colonial slate/umber roofs)
  tileHighlight: [0.098, 0.108, 0.124] as LinearRGB,
  tileBase: [0.048, 0.054, 0.066] as LinearRGB,
  tileBlue: [0.042, 0.054, 0.078] as LinearRGB,
  tileRidge: [0.022, 0.025, 0.032] as LinearRGB,
  slateRoof: [0.042, 0.046, 0.055] as LinearRGB,
  roofUmber: [0.068, 0.048, 0.038] as LinearRGB,
  copperGreen: [0.068, 0.152, 0.112] as LinearRGB,
  barkRoof: [0.076, 0.056, 0.040] as LinearRGB,

  // Walls (漆喰・聚楽壁・サイディング・コンクリート) — HDR-safe linear values
  plaster: [0.51, 0.485, 0.435] as LinearRGB,
  plasterAged: [0.36, 0.325, 0.275] as LinearRGB,
  jurakuWall: [0.255, 0.198, 0.135] as LinearRGB,
  sidingIvory: [0.53, 0.505, 0.455] as LinearRGB,
  sidingWarm: [0.39, 0.352, 0.298] as LinearRGB,
  sidingGreige: [0.285, 0.278, 0.262] as LinearRGB,
  sidingCharcoal: [0.072, 0.078, 0.088] as LinearRGB,
  foundationConcrete: [0.21, 0.212, 0.208] as LinearRGB,
  concreteLight: [0.39, 0.392, 0.378] as LinearRGB,
  concreteMid: [0.205, 0.21, 0.205] as LinearRGB,
  concreteDark: [0.098, 0.104, 0.112] as LinearRGB,
  windowGlassDay: [0.020, 0.032, 0.050] as LinearRGB,

  // Shrines / temples / accents
  vermilion: [0.58, 0.075, 0.026] as LinearRGB,
  goldLeaf: [0.68, 0.48, 0.10] as LinearRGB,
  norenRed: [0.479, 0.021, 0.027] as LinearRGB,
  norenIndigo: [0.018, 0.032, 0.102] as LinearRGB,
  vendingBlue: [0.021, 0.080, 0.392] as LinearRGB,
  vendingWhite: [0.68, 0.72, 0.76] as LinearRGB,
  bikeRed: [0.48, 0.032, 0.024] as LinearRGB,
  bikeBlue: [0.032, 0.11, 0.32] as LinearRGB,

  // Emissive colors (linear base; multiply by emit strength in VoxelMaterialEntry)
  lanternCore: [1.0, 0.434, 0.117] as LinearRGB, // emit ~3.0
  lanternEdge: [1.0, 0.195, 0.027] as LinearRGB, // emit ~1.2
  windowWarm: [1.0, 0.539, 0.195] as LinearRGB,  // emit ~1.05
  vendingGlow: [0.807, 0.888, 1.0] as LinearRGB, // emit ~1.4
  lampLed: [1.0, 0.694, 0.352] as LinearRGB,     // emit ~3.0

  // Sakura (5 steps dark -> light + petals + bark, HDR-calibrated pink without whiteout bloom)
  sakura: [
    [0.320, 0.072, 0.138],
    [0.465, 0.142, 0.228],
    [0.575, 0.235, 0.330],
    [0.640, 0.355, 0.435],
    [0.700, 0.485, 0.555],
  ] as readonly LinearRGB[],
  sakuraPetal: [0.620, 0.310, 0.395] as LinearRGB,
  sakuraBark: [0.068, 0.030, 0.021] as LinearRGB,

  // Autumn maple (4 steps)
  maple: [
    [0.270, 0.013, 0.013],
    [0.578, 0.032, 0.013],
    [0.807, 0.162, 0.023],
    [0.871, 0.434, 0.032],
  ] as readonly LinearRGB[],

  // Greens (Kitayama cedar, Kyoto broadleaf, bamboo — calibrated for harmonious hillside blending)
  cedar: [
    [0.019, 0.050, 0.023],
    [0.036, 0.092, 0.034],
    [0.072, 0.148, 0.048],
  ] as readonly LinearRGB[],
  broadleaf: [
    [0.034, 0.078, 0.021],
    [0.062, 0.128, 0.030],
    [0.112, 0.195, 0.048],
  ] as readonly LinearRGB[],
  bamboo: [
    [0.052, 0.145, 0.036],
    [0.098, 0.218, 0.052],
    [0.158, 0.285, 0.074],
  ] as readonly LinearRGB[],

  // Ground, roads, crosswalks, stone paving, embankments
  asphalt: [0.038, 0.043, 0.055] as LinearRGB,
  asphaltWet: [0.022, 0.026, 0.034] as LinearRGB,
  laneMark: [0.62, 0.62, 0.56] as LinearRGB,
  crosswalk: [0.68, 0.67, 0.62] as LinearRGB,
  curbTop: [0.332, 0.314, 0.275] as LinearRGB,
  curbShade: [0.156, 0.144, 0.127] as LinearRGB,
  cobble: [
    [0.296, 0.254, 0.231],
    [0.209, 0.175, 0.168],
    [0.133, 0.107, 0.102],
  ] as readonly LinearRGB[],
  sidewalkTile: [0.262, 0.238, 0.216] as LinearRGB,
  riverStoneLight: [0.254, 0.223, 0.168] as LinearRGB,
  riverStoneDark: [0.156, 0.138, 0.098] as LinearRGB,
  riverMoss: [0.107, 0.127, 0.065] as LinearRGB,
  riverGravel: [0.371, 0.332, 0.254] as LinearRGB,

  // Vehicles (cars, city bus, trains)
  carWhite: [0.50, 0.50, 0.48] as LinearRGB,
  carSilver: [0.34, 0.36, 0.38] as LinearRGB,
  carBlack: [0.014, 0.015, 0.019] as LinearRGB,
  carRed: [0.392, 0.024, 0.019] as LinearRGB,
  carBlue: [0.035, 0.095, 0.26] as LinearRGB,
  carTaxiYellow: [0.64, 0.48, 0.065] as LinearRGB,
  carTaxiGreen: [0.065, 0.24, 0.105] as LinearRGB,
  carGlass: [0.011, 0.019, 0.030] as LinearRGB,
  tireBlack: [0.010, 0.010, 0.011] as LinearRGB,
  headlight: [1.0, 0.888, 0.687] as LinearRGB,   // emit ~3.5
  taillight: [1.0, 0.024, 0.011] as LinearRGB,   // emit ~1.6
  busLightGreen: [0.147, 0.429, 0.112] as LinearRGB,
  busDarkGreen: [0.027, 0.147, 0.045] as LinearRGB,
  busCream: [0.807, 0.745, 0.552] as LinearRGB,

  // Trains
  hankyuMaroon: [0.102, 0.013, 0.015] as LinearRGB,
  keihanGreen: [0.005, 0.112, 0.042] as LinearRGB,
  keihanLime: [0.381, 0.578, 0.042] as LinearRGB,
  jrSilver: [0.456, 0.479, 0.503] as LinearRGB,
  jrBlue: [0.024, 0.102, 0.392] as LinearRGB,
  shinkansenWhite: [0.50, 0.51, 0.49] as LinearRGB,
  shinkansenBlue: [0.014, 0.045, 0.262] as LinearRGB,
  randenPurple: [0.165, 0.048, 0.22] as LinearRGB,

  // Golden Eagle (イヌワシ)
  eagleBody: [0.042, 0.024, 0.014] as LinearRGB,
  eagleMantle: [0.095, 0.058, 0.032] as LinearRGB,
  eagleGoldenNape: [0.479, 0.238, 0.068] as LinearRGB,
  eaglePrimary: [0.014, 0.010, 0.008] as LinearRGB,
  eagleBeak: [0.631, 0.434, 0.065] as LinearRGB,
  eagleBeakTip: [0.024, 0.024, 0.024] as LinearRGB,
  eagleFoot: [0.745, 0.434, 0.030] as LinearRGB,

  // Boeing 787-8 Airliner (calibrated to ENV_GLSL HDR sun so voxel seams stay razor-sharp without bloom blowout)
  airlinerFuselage: [0.44, 0.46, 0.49] as LinearRGB,
  airlinerBelly: [0.24, 0.27, 0.31] as LinearRGB,
  airlinerWing: [0.32, 0.35, 0.40] as LinearRGB,
  airlinerLeading: [0.38, 0.40, 0.44] as LinearRGB,
  airlinerNacelle: [0.38, 0.40, 0.43] as LinearRGB,
  airlinerLiveryNavy: [0.020, 0.072, 0.285] as LinearRGB,
  airlinerLiveryCyan: [0.032, 0.265, 0.385] as LinearRGB,
  airlinerWindow: [0.011, 0.015, 0.022] as LinearRGB,
  navRed: [1.0, 0.024, 0.011] as LinearRGB,      // emit ~2.5
  navGreen: [0.024, 1.0, 0.102] as LinearRGB,    // emit ~2.5
} as const;
