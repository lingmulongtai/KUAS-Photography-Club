/**
 * Zero-GC per-frame spatial audio environmental context estimator for the 3D Kyoto/Japan map.
 *
 * Pure TypeScript (zero Three.js runtime imports) calibrated to Kansai basin elevations,
 * building footprint occlusion textures, woodland/water samplers, live road traffic probes,
 * live train consists, railway grade crossings, and nationwide Japan urban/coastal/alpine/airport cues.
 */

import { AIRPORTS_CATALOG, metricScaleAtLat } from './airports-data.ts';
import { M_PER_DEG_LAT, ORIGIN, toLocal } from './geo.ts';

export type TrainAudioKind = 'shinkansen' | 'commuter' | 'randen';

export interface BuiltOcclusionSource {
  data: Uint8Array;
  width: number;
  height: number;
  /** 1 = R-only (core), 2 = RG (R=core, G=active region), 4 = RGBA (R=core, G=region) */
  stride: number;
  coreBox: readonly [number, number, number, number];
  regionBox?: readonly [number, number, number, number] | null;
  regionActive?: boolean;
}

export interface AudioEnvContext {
  urbanFactor: number;
  distantUrbanFactor: number;
  forestFactor: number;
  mountainFactor: number;
  waterFactor: number;
  oceanFactor: number;
  coastSurfFactor: number;
  lakeFactor: number;
  alpineWindFactor: number;
  airportFactor: number;
  latDeg: number;
  ruralNatureFactor: number;
  roadProximity: number;
  carPassStrength: number;
  carPassPan: number;
  carPassSpeed: number;
  carIsBus: boolean;
  trainPresence: number;
  trainDistM: number;
  trainSpeedMps: number;
  trainPan: number;
  trainKind: TrainAudioKind;
  trainElevated: boolean;
  trainRadialVel: number;
  crossingActive: boolean;
  crossingIntensity: number;
  crossingDistM: number;
  crossingPan: number;
  crossingId: number;
  crossingIsTram: boolean;
}

export interface TrafficAudioProbe {
  flowDensity: number;
  hasNearest: boolean;
  carX: number;
  carY: number;
  carZ: number;
  carVx: number;
  carVz: number;
  carSpeed: number;
  carIsBus: boolean;
}

export interface TrainFleetSnapshot {
  serviceCount: number;
  routeIds: readonly string[];
  svcRoute: Int16Array;
  svcX: Float32Array | Float64Array;
  svcY: Float32Array | Float64Array;
  svcZ: Float32Array | Float64Array;
  svcDx: Float32Array;
  svcDz: Float32Array;
  svcHalfSpan: Float32Array;
  svcSpeed: Float32Array | Float64Array;
  svcDir: Int8Array;
  svcVisible: Uint8Array;
  svcState: Uint8Array;
}

export interface CrossingAudioResult {
  active: boolean;
  intensity: number;
  distM: number;
  pan: number;
  crossingId: number;
  isTram: boolean;
}

export interface RiderTrainState {
  routeId: string;
  speedMps: number;
  inTunnel: boolean;
}

export interface AudioEnvSources {
  camX: number;
  camY: number;
  camZ: number;
  rx: number;
  ry: number;
  rz: number;
  groundY: number;
  aglM: number;
  /** True inside the Kansai terrain/occlusion region (default `true` for backwards compatibility). */
  inKansai?: boolean;
  /** Listener geographic latitude in degrees N (default `35.01` Kyoto; auto-derived from `camZ` when `!inKansai`). */
  latDeg?: number;
  /** Nationwide urban density sampler (`0..1`) from `skyline-cores` + resident MVT tiles. */
  nationwideUrbanDensity?: ((wx: number, wz: number) => number) | null;
  /** Continuous water sampler (`0` land, `0.5` inland lake/river, `1.0` ocean). */
  waterSample?: ((wx: number, wz: number) => number) | null;
  /** Optional precomputed distance to nearest airport in metres; otherwise scanned from `AIRPORTS_CATALOG`. */
  nearestAirportDistM?: number | null;
  builtSource?: BuiltOcclusionSource | null;
  sampleWoodland?: ((x: number, z: number) => number) | null;
  isWater?: ((x: number, z: number) => boolean) | null;
  trafficProbe?: TrafficAudioProbe | null;
  trainFleet?: TrainFleetSnapshot | null;
  crossingResult?: CrossingAudioResult | null;
  riderTrain?: RiderTrainState | null;
}

const SQRT1_2 = Math.SQRT1_2;
const KERNEL9_X = [0, 1, -1, 0, 0, SQRT1_2, SQRT1_2, -SQRT1_2, -SQRT1_2] as const;
const KERNEL9_Z = [0, 0, 0, 1, -1, SQRT1_2, -SQRT1_2, SQRT1_2, -SQRT1_2] as const;

const DEFAULT_KYOTO_LAT_DEG = 35.01;
const WOODLAND_TAP_RADIUS_M = 85;
const WATER_TAP_RADIUS_M = 55;
const COAST_PROBE_RADIUS_M = 160;
const BUILT_NEAR_RADIUS_M = 95;
const BUILT_FAR_RADIUS_M = 340;
const AIRPORT_MAX_DIST_M = 2500;
const PAN_LIMIT = 0.88;

// Precomputed flat coordinate tables for all 11 major Japanese airports (zero per-frame allocations).
const AIRPORT_COUNT = AIRPORTS_CATALOG.length;
const AIRPORT_X = new Float64Array(AIRPORT_COUNT);
const AIRPORT_Z = new Float64Array(AIRPORT_COUNT);
const AIRPORT_SX = new Float64Array(AIRPORT_COUNT);
const AIRPORT_SY = new Float64Array(AIRPORT_COUNT);
for (let i = 0; i < AIRPORT_COUNT; i++) {
  const a = AIRPORTS_CATALOG[i];
  const p = toLocal(a.lat, a.lon);
  const scale = metricScaleAtLat(a.lat);
  AIRPORT_X[i] = p.x;
  AIRPORT_Z[i] = p.z;
  AIRPORT_SX[i] = scale.sx;
  AIRPORT_SY[i] = scale.sy;
}

/** Lightweight zero-GC scan returning true metric distance (m) to the nearest of the 11 Japanese airports. */
export function computeNearestAirportDistM(wx: number, wz: number): number {
  if (!Number.isFinite(wx) || !Number.isFinite(wz)) return Infinity;
  let bestSq = Infinity;
  for (let i = 0; i < AIRPORT_COUNT; i++) {
    const dx = (wx - AIRPORT_X[i]) * AIRPORT_SX[i];
    const dz = (wz - AIRPORT_Z[i]) * AIRPORT_SY[i];
    const dSq = dx * dx + dz * dz;
    if (dSq < bestSq) bestSq = dSq;
  }
  return bestSq < Infinity ? Math.sqrt(bestSq) : Infinity;
}

function evalWaterPoint(
  x: number,
  z: number,
  groundY: number,
  inKansai: boolean,
  waterSample: ((wx: number, wz: number) => number) | null | undefined,
  isWater: ((x: number, z: number) => boolean) | null | undefined,
): number {
  if (waterSample) {
    return clamp01Finite(waterSample(x, z));
  }
  if (isWater) {
    if (!isWater(x, z)) return 0;
    if (inKansai) {
      // Osaka Bay (southwest low-elevation bay) vs Lake Biwa (northeast ~85 m ASL) vs Kyoto rivers
      if (x < -22000 && z > 28000 && groundY <= 18) return 1.0;
      if (x > 14000 && z < 12000 && groundY >= 60 && groundY <= 115) return 0.5;
    }
    return 0.5;
  }
  return 0;
}

function clamp(v: number, lo: number, hi: number): number {
  if (v !== v) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01Finite(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smooth01(x: number, edge0: number, edge1: number): number {
  if (x !== x) return 0;
  const span = edge1 - edge0;
  if (!(span > 0)) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

function classifyTrainKind(routeId: string): TrainAudioKind {
  if (routeId === 'jr-shinkansen' || routeId === 'shinkansen' || routeId.startsWith('shinkansen-')) {
    return 'shinkansen';
  }
  if (routeId.startsWith('randen')) return 'randen';
  return 'commuter';
}

/**
 * Compute softened stereo pan in `[-0.88, 0.88]` from listener-to-source offset `(dx, dy, dz)`
 * projected onto the camera right axis `(rx, ry, rz)`. Guards non-finite inputs to `0`.
 */
export function computeStereoPan(
  dx: number,
  dy: number,
  dz: number,
  rx: number,
  ry: number,
  rz: number,
  softenM = 12,
): number {
  if (
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Number.isFinite(dz) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rz) ||
    !Number.isFinite(softenM)
  ) {
    return 0;
  }
  const denom = Math.hypot(dx, dy, dz, softenM);
  if (!(denom > 0)) return 0;
  const raw = (dx * rx + dy * ry + dz * rz) / denom;
  if (!Number.isFinite(raw)) return 0;
  const clamped = raw < -PAN_LIMIT ? -PAN_LIMIT : raw > PAN_LIMIT ? PAN_LIMIT : raw;
  return clamped === 0 ? 0 : clamped;
}

/**
 * Sample a single world `(px, pz)` point from a building occlusion texture whose rows run
 * north (`minZ`) to south (`maxZ`) without vertical flip, matching `building-occlusion.ts`.
 * Returns `-1` when `(px, pz)` lies outside both active boxes.
 */
function sampleBuiltPoint(
  data: Uint8Array,
  width: number,
  height: number,
  stride: number,
  cMinX: number,
  cMinZ: number,
  cMaxX: number,
  cMaxZ: number,
  hasCore: boolean,
  rMinX: number,
  rMinZ: number,
  rMaxX: number,
  rMaxZ: number,
  hasRegion: boolean,
  px: number,
  pz: number,
): number {
  if (hasRegion && px >= rMinX && px < rMaxX && pz >= rMinZ && pz < rMaxZ) {
    let col = Math.floor(((px - rMinX) / (rMaxX - rMinX)) * width);
    let row = Math.floor(((pz - rMinZ) / (rMaxZ - rMinZ)) * height);
    if (col < 0) col = 0;
    else if (col >= width) col = width - 1;
    if (row < 0) row = 0;
    else if (row >= height) row = height - 1;
    const idx = (row * width + col) * stride + 1;
    return idx < data.length ? data[idx] / 255 : -1;
  }
  if (hasCore && px >= cMinX && px < cMaxX && pz >= cMinZ && pz < cMaxZ) {
    let col = Math.floor(((px - cMinX) / (cMaxX - cMinX)) * width);
    let row = Math.floor(((pz - cMinZ) / (cMaxZ - cMinZ)) * height);
    if (col < 0) col = 0;
    else if (col >= width) col = width - 1;
    if (row < 0) row = 0;
    else if (row >= height) row = height - 1;
    const idx = (row * width + col) * stride;
    return idx < data.length ? data[idx] / 255 : -1;
  }
  return -1;
}

/**
 * Zero-allocation 9-tap (`(0,0)`, 4 cardinals at `r`, 4 diagonals at `r * 0.7071`) building
 * footprint density sampler reading `R/255` inside `coreBox` or `G/255` inside `regionBox`
 * when `regionActive && stride >= 2`. Returns `-1` when `(x, z)` is outside both active boxes.
 */
export function sampleBuiltDensity(
  source: BuiltOcclusionSource | null | undefined,
  x: number,
  z: number,
  radiusM = BUILT_NEAR_RADIUS_M,
): number {
  if (!source) return -1;
  const { data, width, height, stride, coreBox, regionBox, regionActive } = source;
  if (
    !data ||
    !(width > 0) ||
    !(height > 0) ||
    !(stride >= 1) ||
    !coreBox ||
    !Number.isFinite(x) ||
    !Number.isFinite(z)
  ) {
    return -1;
  }

  const cMinX = coreBox[0];
  const cMinZ = coreBox[1];
  const cMaxX = coreBox[2];
  const cMaxZ = coreBox[3];
  const hasCore =
    Number.isFinite(cMinX) &&
    Number.isFinite(cMinZ) &&
    Number.isFinite(cMaxX) &&
    Number.isFinite(cMaxZ) &&
    cMaxX > cMinX &&
    cMaxZ > cMinZ;

  let rMinX = 0;
  let rMinZ = 0;
  let rMaxX = 0;
  let rMaxZ = 0;
  let hasRegion = false;
  if (regionActive && stride >= 2 && regionBox) {
    rMinX = regionBox[0];
    rMinZ = regionBox[1];
    rMaxX = regionBox[2];
    rMaxZ = regionBox[3];
    hasRegion =
      Number.isFinite(rMinX) &&
      Number.isFinite(rMinZ) &&
      Number.isFinite(rMaxX) &&
      Number.isFinite(rMaxZ) &&
      rMaxX > rMinX &&
      rMaxZ > rMinZ;
  }

  const center = sampleBuiltPoint(
    data,
    width,
    height,
    stride,
    cMinX,
    cMinZ,
    cMaxX,
    cMaxZ,
    hasCore,
    rMinX,
    rMinZ,
    rMaxX,
    rMaxZ,
    hasRegion,
    x,
    z,
  );
  if (center < 0) return -1;

  if (!Number.isFinite(radiusM) || !(radiusM > 0)) {
    return center;
  }

  let sum = center;
  let count = 1;
  for (let i = 1; i < 9; i++) {
    const s = sampleBuiltPoint(
      data,
      width,
      height,
      stride,
      cMinX,
      cMinZ,
      cMaxX,
      cMaxZ,
      hasCore,
      rMinX,
      rMinZ,
      rMaxX,
      rMaxZ,
      hasRegion,
      x + KERNEL9_X[i] * radiusM,
      z + KERNEL9_Z[i] * radiusM,
    );
    if (s >= 0) {
      sum += s;
      count++;
    }
  }
  return sum / count;
}

/** Allocate a reusable `AudioEnvContext` struct once at scene initialization. */
export function createAudioEnvContext(): AudioEnvContext {
  return {
    urbanFactor: 0,
    distantUrbanFactor: 0,
    forestFactor: 0,
    mountainFactor: 0,
    waterFactor: 0,
    oceanFactor: 0,
    coastSurfFactor: 0,
    lakeFactor: 0,
    alpineWindFactor: 0,
    airportFactor: 0,
    latDeg: DEFAULT_KYOTO_LAT_DEG,
    ruralNatureFactor: 0,
    roadProximity: 0,
    carPassStrength: 0,
    carPassPan: 0,
    carPassSpeed: 0,
    carIsBus: false,
    trainPresence: 0,
    trainDistM: Infinity,
    trainSpeedMps: 0,
    trainPan: 0,
    trainKind: 'commuter',
    trainElevated: false,
    trainRadialVel: 0,
    crossingActive: false,
    crossingIntensity: 0,
    crossingDistM: 0,
    crossingPan: 0,
    crossingId: 0,
    crossingIsTram: false,
  };
}

/**
 * Update `out` in-place from the current frame's scene sources with zero heap allocations.
 * Returns `out` for ergonomic chaining.
 */
export function updateAudioEnvContext(src: AudioEnvSources, out: AudioEnvContext): AudioEnvContext {
  const camX = Number.isFinite(src.camX) ? src.camX : 0;
  const camY = Number.isFinite(src.camY) ? src.camY : 0;
  const camZ = Number.isFinite(src.camZ) ? src.camZ : 0;
  const rx = Number.isFinite(src.rx) ? src.rx : 1;
  const ry = Number.isFinite(src.ry) ? src.ry : 0;
  const rz = Number.isFinite(src.rz) ? src.rz : 0;
  const groundY = Number.isFinite(src.groundY) ? src.groundY : 0;
  const aglM = Number.isNaN(src.aglM) ? 0 : Math.max(0, src.aglM);
  const inKansai = src.inKansai !== false;
  const latDeg =
    src.latDeg !== undefined && Number.isFinite(src.latDeg)
      ? clamp(src.latDeg, -90, 90)
      : !inKansai && camZ !== 0
        ? clamp(ORIGIN.lat - camZ / M_PER_DEG_LAT, -90, 90)
        : DEFAULT_KYOTO_LAT_DEG;

  // 1. Continuous water sampling (ocean >= 0.8, inland lake/river 0.25..0.8, land < 0.25)
  //    + 4-neighbor finite coastline surf probe at ±160 m where ocean meets low-elevation land (groundY <= 18 m).
  const waterSample = src.waterSample;
  const isWater = src.isWater;
  let waterFactor = 0;
  let oceanFactor = 0;
  let lakeFactor = 0;
  let coastSurfFactor = 0;

  if (waterSample || isWater) {
    const wC = evalWaterPoint(camX, camZ, groundY, inKansai, waterSample, isWater);
    const wE55 = evalWaterPoint(camX + WATER_TAP_RADIUS_M, camZ, groundY, inKansai, waterSample, isWater);
    const wW55 = evalWaterPoint(camX - WATER_TAP_RADIUS_M, camZ, groundY, inKansai, waterSample, isWater);
    const wS55 = evalWaterPoint(camX, camZ + WATER_TAP_RADIUS_M, groundY, inKansai, waterSample, isWater);
    const wN55 = evalWaterPoint(camX, camZ - WATER_TAP_RADIUS_M, groundY, inKansai, waterSample, isWater);

    let oceanHits55 = 0;
    let lakeHits55 = 0;
    if (wC >= 0.8) oceanHits55++;
    else if (wC >= 0.25) lakeHits55++;
    if (wE55 >= 0.8) oceanHits55++;
    else if (wE55 >= 0.25) lakeHits55++;
    if (wW55 >= 0.8) oceanHits55++;
    else if (wW55 >= 0.25) lakeHits55++;
    if (wS55 >= 0.8) oceanHits55++;
    else if (wS55 >= 0.25) lakeHits55++;
    if (wN55 >= 0.8) oceanHits55++;
    else if (wN55 >= 0.25) lakeHits55++;

    const waterHits55 = oceanHits55 + lakeHits55;
    oceanFactor = clamp(oceanHits55 * 0.2, 0, 1);
    lakeFactor = clamp(lakeHits55 * 0.2, 0, 1);
    waterFactor = clamp(waterHits55 * 0.2, 0, 1);

    // 4-neighbor finite coastline probe at ±160 m around (camX, camZ) for low-elevation shore surf
    if (groundY <= 32) {
      const wE160 = evalWaterPoint(camX + COAST_PROBE_RADIUS_M, camZ, groundY, inKansai, waterSample, isWater);
      const wW160 = evalWaterPoint(camX - COAST_PROBE_RADIUS_M, camZ, groundY, inKansai, waterSample, isWater);
      const wS160 = evalWaterPoint(camX, camZ + COAST_PROBE_RADIUS_M, groundY, inKansai, waterSample, isWater);
      const wN160 = evalWaterPoint(camX, camZ - COAST_PROBE_RADIUS_M, groundY, inKansai, waterSample, isWater);

      let oceanHits160 = 0;
      let landHits160 = 0;
      if (wC >= 0.8) oceanHits160++;
      else if (wC < 0.25) landHits160++;
      if (wE160 >= 0.8) oceanHits160++;
      else if (wE160 < 0.25) landHits160++;
      if (wW160 >= 0.8) oceanHits160++;
      else if (wW160 < 0.25) landHits160++;
      if (wS160 >= 0.8) oceanHits160++;
      else if (wS160 < 0.25) landHits160++;
      if (wN160 >= 0.8) oceanHits160++;
      else if (wN160 < 0.25) landHits160++;

      const coastMix160 = Math.min(1, 4.2 * (oceanHits160 * 0.2) * (landHits160 * 0.2));
      const coastMix55 = Math.min(1, 4.2 * (oceanHits55 * 0.2) * ((5 - waterHits55) * 0.2));
      const lowElevGate = 1 - smooth01(groundY, 18, 32);
      coastSurfFactor = clamp(Math.max(coastMix160, coastMix55) * lowElevGate, 0, 1);
    }
  }

  // Kansai regional sea/lake detection (Osaka Bay & Lake Biwa) when Kyoto-only masks don't extend there
  const occNear = inKansai ? sampleBuiltDensity(src.builtSource, camX, camZ, BUILT_NEAR_RADIUS_M) : -1;
  const occFar = inKansai ? sampleBuiltDensity(src.builtSource, camX, camZ, BUILT_FAR_RADIUS_M) : -1;
  const kansaiNotDenseBuilt = occNear < 0 || occNear <= 0.04;
  if (inKansai && !waterSample && kansaiNotDenseBuilt) {
    // Osaka Bay: southwest of (-22000, +28000) at sea level / low bayfront
    if (camX < -22000 && camZ > 28000 && groundY <= 2.5) {
      const baySea = 1 - smooth01(groundY, 1.0, 2.5);
      if (baySea > oceanFactor) oceanFactor = baySea;
      if (baySea > waterFactor) waterFactor = baySea;
      // Gentle bay surf when close to the Osaka Bay shoreline/islands
      if (coastSurfFactor < 0.01 && (camX > -34000 || camZ < 38000)) {
        coastSurfFactor = clamp(baySea * 0.45, 0, 1);
      }
    }
    // Lake Biwa: northeast of (+14000, < +12000) at lake surface elevation (~85 m ASL)
    if (
      camX > 14000 &&
      camZ < 12000 &&
      Math.abs(groundY - 85) <= 3.5 &&
      (!src.sampleWoodland || clamp01Finite(src.sampleWoodland(camX, camZ)) < 0.15)
    ) {
      const biwaLake = 1 - smooth01(Math.abs(groundY - 85), 1.5, 3.5);
      if (biwaLake > lakeFactor) lakeFactor = biwaLake;
      if (biwaLake > waterFactor) waterFactor = biwaLake;
    }
  }

  // 2. Alpine wind, urban density, forest, mountain & rural nature factors
  const alpineWindFactor = smooth01(groundY, 1150, 3100);
  let forestFactor = 0;
  let urbanFactor = 0;
  let distantUrbanFactor = 0;

  if (inKansai) {
    // Kansai woodland 5-tap neighborhood sampling (preserves Kyoto basin behavior verbatim)
    const sampleWoodland = src.sampleWoodland;
    if (sampleWoodland) {
      const wSum =
        clamp01Finite(sampleWoodland(camX, camZ)) +
        clamp01Finite(sampleWoodland(camX + WOODLAND_TAP_RADIUS_M, camZ)) +
        clamp01Finite(sampleWoodland(camX - WOODLAND_TAP_RADIUS_M, camZ)) +
        clamp01Finite(sampleWoodland(camX, camZ + WOODLAND_TAP_RADIUS_M)) +
        clamp01Finite(sampleWoodland(camX, camZ - WOODLAND_TAP_RADIUS_M));
      forestFactor = smooth01(wSum * 0.2, 0.08, 0.62);
    }

    // Kansai built-footprint occlusion with elevation/forest/water fallback
    if (occNear >= 0) {
      urbanFactor = smooth01(occNear, 0.04, 0.42);
      distantUrbanFactor = occFar >= 0 ? smooth01(occFar, 0.05, 0.40) * 0.45 : urbanFactor * 0.4;
    } else {
      urbanFactor =
        (1 - smooth01(groundY, 100, 260)) * (1 - forestFactor * 0.85) * (1 - waterFactor * 0.7);
      distantUrbanFactor = urbanFactor * 0.35;
    }
  } else {
    // Nationwide Japan: direct skyline/MVT urban density (never fake urbanFactor=1 on beaches/plains!)
    const nwUrban = src.nationwideUrbanDensity;
    if (nwUrban) {
      const rawCenter = clamp01Finite(nwUrban(camX, camZ));
      urbanFactor = clamp(rawCenter * (1 - oceanFactor * 0.6), 0, 1);
      const farAvg =
        (clamp01Finite(nwUrban(camX + BUILT_FAR_RADIUS_M, camZ)) +
          clamp01Finite(nwUrban(camX - BUILT_FAR_RADIUS_M, camZ)) +
          clamp01Finite(nwUrban(camX, camZ + BUILT_FAR_RADIUS_M)) +
          clamp01Finite(nwUrban(camX, camZ - BUILT_FAR_RADIUS_M))) *
        0.25;
      distantUrbanFactor = clamp(farAvg * 0.45, 0, 1);
    }

    // Estimate nationwide forest from elevation, non-urban, non-water, non-beach, and alpine treeline
    // (descending smoothstep(2350, 1700, groundY) => 0 above 2,350 m barren rock/snow on Mt. Fuji!).
    // Also honor an optional nationwide park/woodland sampler (e.g. Imperial Palace, Yoyogi, Shinjuku Gyoen,
    // Odori Park, Miyajima, Shuri Hills) so major parks outside Kansai get crisp woodland birds & breeze.
    const treeline = 1 - smooth01(groundY, 1700, 2350);
    const elevForest = 0.25 + 0.75 * smooth01(groundY, 15, 220);
    let parkWoodland = 0;
    const sampleWoodland = src.sampleWoodland;
    if (sampleWoodland) {
      const wSum =
        clamp01Finite(sampleWoodland(camX, camZ)) +
        clamp01Finite(sampleWoodland(camX + WOODLAND_TAP_RADIUS_M, camZ)) +
        clamp01Finite(sampleWoodland(camX - WOODLAND_TAP_RADIUS_M, camZ)) +
        clamp01Finite(sampleWoodland(camX, camZ + WOODLAND_TAP_RADIUS_M)) +
        clamp01Finite(sampleWoodland(camX, camZ - WOODLAND_TAP_RADIUS_M));
      parkWoodland = smooth01(wSum * 0.2, 0.08, 0.62);
    }
    const baseForest = elevForest * (1 - urbanFactor) * (1 - waterFactor) * (1 - coastSurfFactor * 0.65);
    forestFactor = clamp(Math.max(baseForest, parkWoodland * (1 - waterFactor)) * treeline, 0, 1);
  }

  urbanFactor = clamp(urbanFactor, 0, 1);
  distantUrbanFactor = clamp(distantUrbanFactor, 0, 1);

  // 3. Mountain, rural nature & airport proximity factors
  const mountainFactor = clamp(
    smooth01(groundY, 105, 380) *
      (0.55 + 0.45 * (inKansai ? forestFactor : Math.max(forestFactor, alpineWindFactor))) *
      (1 - urbanFactor * 0.7),
    0,
    1,
  );
  const ruralNatureFactor = inKansai
    ? clamp(Math.max(forestFactor, (1 - urbanFactor) * (1 - waterFactor * 0.5) * 0.65), 0, 1)
    : clamp(
        Math.max(
          forestFactor,
          (1 - urbanFactor) * (1 - oceanFactor * 0.55) * (1 - lakeFactor * 0.15) * 0.72,
          alpineWindFactor * (1 - urbanFactor) * 0.85,
        ),
        0,
        1,
      );

  const airportDistM =
    src.nearestAirportDistM !== undefined &&
    src.nearestAirportDistM !== null &&
    Number.isFinite(src.nearestAirportDistM)
      ? Math.max(0, src.nearestAirportDistM)
      : computeNearestAirportDistM(camX, camZ);
  const airportProx = 1 - smooth01(airportDistM, 350, AIRPORT_MAX_DIST_M);
  const airportAltFade = 1 - smooth01(aglM, 450, 1450);
  const airportFactor = clamp(airportProx * airportAltFade, 0, 1);

  out.urbanFactor = urbanFactor;
  out.distantUrbanFactor = distantUrbanFactor;
  out.forestFactor = forestFactor;
  out.mountainFactor = mountainFactor;
  out.waterFactor = waterFactor;
  out.oceanFactor = oceanFactor;
  out.coastSurfFactor = coastSurfFactor;
  out.lakeFactor = lakeFactor;
  out.alpineWindFactor = alpineWindFactor;
  out.airportFactor = airportFactor;
  out.latDeg = latDeg;
  out.ruralNatureFactor = ruralNatureFactor;

  // 4. Live road traffic probe (works identically inside Kansai and nationwide outside Kansai)
  const traffic = src.trafficProbe;
  if (traffic) {
    out.roadProximity = clamp01Finite(traffic.flowDensity);
    const speed = Number.isFinite(traffic.carSpeed) ? Math.max(0, traffic.carSpeed) : 0;
    if (traffic.hasNearest && aglM < 135 && speed > 0.25) {
      const dx = traffic.carX - camX;
      const dy = traffic.carY - camY;
      const dz = traffic.carZ - camZ;
      const dist = Math.hypot(dx, dy, dz);
      const strength =
        Number.isFinite(dist) && dist < 165
          ? (1 - smooth01(dist, 18, 165)) *
            clamp(speed / 14, 0.25, 1) *
            (1 - smooth01(aglM, 45, 135))
          : 0;
      if (strength > 0) {
        out.carPassStrength = clamp01Finite(strength);
        out.carPassPan = computeStereoPan(dx, dy, dz, rx, ry, rz);
        out.carPassSpeed = speed;
        out.carIsBus = Boolean(traffic.carIsBus);
      } else {
        out.carPassStrength = 0;
        out.carPassPan = 0;
        out.carPassSpeed = 0;
        out.carIsBus = false;
      }
    } else {
      out.carPassStrength = 0;
      out.carPassPan = 0;
      out.carPassSpeed = 0;
      out.carIsBus = false;
    }
  } else {
    out.roadProximity = 0;
    out.carPassStrength = 0;
    out.carPassPan = 0;
    out.carPassSpeed = 0;
    out.carIsBus = false;
  }

  // 5. Live train fleet spatialization (closest point along each consist segment)
  let bestPresence = 0;
  let bestDist = Infinity;
  let bestSpeed = 0;
  let bestKind: TrainAudioKind = 'commuter';
  let bestElevated = false;
  let bestDx = 0;
  let bestDy = 0;
  let bestDz = 0;
  let bestVx = 0;
  let bestVz = 0;

  const fleet = src.trainFleet;
  if (fleet && fleet.serviceCount > 0) {
    const {
      routeIds,
      svcRoute,
      svcX,
      svcY,
      svcZ,
      svcDx,
      svcDz,
      svcHalfSpan,
      svcSpeed,
      svcDir,
      svcVisible,
      svcState,
    } = fleet;
    const count = Math.min(
      fleet.serviceCount,
      svcRoute.length,
      svcX.length,
      svcY.length,
      svcZ.length,
      svcDx.length,
      svcDz.length,
      svcHalfSpan.length,
      svcSpeed.length,
      svcDir.length,
      svcVisible.length,
      svcState.length,
    );
    for (let s = 0; s < count; s++) {
      // Tunnel / underground (state >= 2) or non-visible trains are silent from outside
      if (svcVisible[s] !== 1) continue;
      const state = svcState[s];
      if (state >= 2) continue;

      const routeIdx = svcRoute[s];
      const routeId = routeIdx >= 0 && routeIdx < routeIds.length ? routeIds[routeIdx] : '';
      const kind = classifyTrainKind(routeId);
      const maxRange = kind === 'shinkansen' ? 520 : kind === 'randen' ? 280 : 420;

      const cx = svcX[s];
      const cy = svcY[s];
      const cz = svcZ[s];
      const rawDx = svcDx[s];
      const rawDz = svcDz[s];
      const segLen = Math.hypot(rawDx, rawDz);
      const ux = segLen > 1e-6 ? rawDx / segLen : 0;
      const uz = segLen > 1e-6 ? rawDz / segLen : 0;
      const halfSpan = Math.max(0, svcHalfSpan[s]);

      // Project camera onto [center - halfSpan*u, center + halfSpan*u]
      const proj = clamp((camX - cx) * ux + (camZ - cz) * uz, -halfSpan, halfSpan);
      const px = cx + ux * proj;
      const py = cy;
      const pz = cz + uz * proj;

      const dx = px - camX;
      const dy = py - camY;
      const dz = pz - camZ;
      const dist3d = Math.hypot(dx, dy, dz);
      if (!Number.isFinite(dist3d) || dist3d >= maxRange) continue;

      const speed = Number.isFinite(svcSpeed[s]) ? Math.max(0, svcSpeed[s]) : 0;
      if (speed <= 0.05) continue;
      const presence = (1 - smooth01(dist3d, 22, maxRange)) * clamp(speed / 12, 0.35, 1);
      if (presence > bestPresence || (presence > 0 && presence === bestPresence && dist3d < bestDist)) {
        bestPresence = presence;
        bestDist = dist3d;
        bestSpeed = speed;
        bestKind = kind;
        bestElevated = state === 1;
        bestDx = dx;
        bestDy = dy;
        bestDz = dz;
        // `svcDx`/`svcDz` from `LiveTrainFleet` already carry the signed travel heading (`segDx * dirSign`).
        bestVx = ux * speed;
        bestVz = uz * speed;
      }
    }
  }

  if (bestPresence > 0) {
    out.trainPresence = clamp01Finite(bestPresence);
    out.trainDistM = bestDist;
    out.trainSpeedMps = bestSpeed;
    out.trainPan = computeStereoPan(bestDx, bestDy, bestDz, rx, ry, rz);
    out.trainKind = bestKind;
    out.trainElevated = bestElevated;
    const radialVel = -(bestDx * bestVx + bestDz * bestVz) / Math.max(1, bestDist);
    out.trainRadialVel = Number.isFinite(radialVel) ? (radialVel === 0 ? 0 : radialVel) : 0;
  } else {
    out.trainPresence = 0;
    out.trainDistM = Infinity;
    out.trainSpeedMps = 0;
    out.trainPan = 0;
    out.trainKind = 'commuter';
    out.trainElevated = false;
    out.trainRadialVel = 0;
  }

  // Ride-mode train override (paused train stays silent)
  const rider = src.riderTrain;
  if (rider) {
    const riderSpeed = Number.isFinite(rider.speedMps) ? Math.max(0, rider.speedMps) : 0;
    const riderPresence = riderSpeed > 0.05 ? clamp(riderSpeed / 15, 0.25, 0.92) : 0;
    if (riderPresence > 0) {
      if (riderPresence >= out.trainPresence) {
        out.trainKind = classifyTrainKind(rider.routeId);
        out.trainSpeedMps = riderSpeed;
        out.trainDistM = 0;
        out.trainRadialVel = 0;
      }
      out.trainPresence = Math.max(out.trainPresence, riderPresence);
      out.trainPan = 0;
      out.trainElevated = Boolean(rider.inTunnel);
    }
  }

  // 6. Grade crossing copy — strict invariant: ALWAYS inactive/zero outside Kansai,
  //    when `crossingResult` is null, or when inactive / zero intensity (never rings on Shinkansen or elevated tracks).
  const crossing = inKansai ? src.crossingResult : null;
  const crossingIntensity = crossing && crossing.active ? clamp01Finite(crossing.intensity) : 0;
  if (crossing && crossing.active && crossingIntensity > 0) {
    out.crossingActive = true;
    out.crossingIntensity = crossingIntensity;
    out.crossingDistM = Number.isFinite(crossing.distM) ? Math.max(0, crossing.distM) : 0;
    const cPan = Number.isFinite(crossing.pan) ? clamp(crossing.pan, -1, 1) : 0;
    out.crossingPan = cPan === 0 ? 0 : cPan;
    out.crossingId = Number.isFinite(crossing.crossingId) ? crossing.crossingId : 0;
    out.crossingIsTram = Boolean(crossing.isTram);
  } else {
    out.crossingActive = false;
    out.crossingIntensity = 0;
    out.crossingDistM = 0;
    out.crossingPan = 0;
    out.crossingId = 0;
    out.crossingIsTram = false;
  }

  return out;
}
