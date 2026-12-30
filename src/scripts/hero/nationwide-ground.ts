import * as THREE from 'three';
import {
  effectiveHorizonFar,
  nationwideBudgetForTier,
  type NationwideQualityBudget,
} from './adaptive-quality.ts';
import {
  AIRPORT_RUNWAYS,
  isKansaiAirport,
  metricScaleAtLat,
  type AirportId,
} from './airports-data.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, ORIGIN, toLocal, type Box } from './geo.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import {
  approxSxForLat,
  isTileInJapan,
  sampleTileHeight,
  selectQuadtreeTiles,
  type NationwideDemZoom,
  type QuadtreeLookaheadOptions,
  type QuadtreeTileDescriptor,
  type TileLocalBounds,
} from './nationwide-dem-math.ts';
import type { NationwideTileReply, NationwideWorkerRequest } from './nationwide-dem.worker.ts';
import {
  classifyTileError,
  computeTileBudgetLimits,
  createRegionRequestEpoch,
  createTileFailureTracker,
  estimateGeometryByteSize,
  estimateTextureByteSize,
  type TileBudgetLimits,
  type TileFailureCounts,
} from './nationwide-tile-budget.ts';
import { SHADOW_LAYER } from './shadow.ts';
import { STREET_LAMPS_GLSL } from './street-lamps-glsl.ts';
import { WATER_WAKE_GLSL } from './water-wake.ts';

export type SceneEnv = Env;

export const DEFAULT_MAY_ALPINE_SNOWLINE_M = 2600;
export const TILE_REVEAL_DURATION_SEC = 0.32;
export const LOW_ALT_CRISP_MAX_Y_M = 2600;

/** Cubic ease-out reveal curve (`0 -> 1` over `TILE_REVEAL_DURATION_SEC`) for smooth tile promotion & 5 m upgrades. */
export function computeTileReveal(nowSec: number, startTimeSec: number): number {
  if (!Number.isFinite(startTimeSec)) return 1;
  const elapsed = nowSec - startTimeSec;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  if (elapsed >= TILE_REVEAL_DURATION_SEC) return 1;
  const inv = 1 - elapsed / TILE_REVEAL_DURATION_SEC;
  return 1 - inv * inv * inv;
}

/**
 * Pure CPU mirror of the GLSL continuous alpine snowline formula.
 * - Uses `overrideMeters` directly when finite and `> 0`.
 * - Falls back to `2600 m` when all 4 seasonal weights are near-zero (auto May), preventing 0 m collapse.
 * - Otherwise computes the smooth seasonal weighted average (1800..3200 m).
 */
export function resolveAlpineSnowLineMeters(
  weights: { snow: number; spring: number; autumn: number; summer: number },
  overrideMeters?: number | null,
): number {
  if (typeof overrideMeters === 'number' && Number.isFinite(overrideMeters) && overrideMeters > 0) {
    return overrideMeters;
  }
  const snow = Number.isFinite(weights.snow) ? Math.max(0, weights.snow) : 0;
  const spring = Number.isFinite(weights.spring) ? Math.max(0, weights.spring) : 0;
  const autumn = Number.isFinite(weights.autumn) ? Math.max(0, weights.autumn) : 0;
  const summer = Number.isFinite(weights.summer) ? Math.max(0, weights.summer) : 0;
  const rawSum = snow + spring + autumn + summer;
  if (rawSum < 0.01) return DEFAULT_MAY_ALPINE_SNOWLINE_M;
  return (snow * 1800 + spring * 2150 + autumn * 2650 + summer * 3200) / rawSum;
}

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideGroundOptions {
  kansaiBox?: Box;
  boundaryTex?: THREE.DataTexture | null;
  boundaryBox?: Box;
  aniso?: number;
  renderer?: THREE.WebGLRenderer;
}

export interface NationwideGroundStats {
  residentTiles: number;
  pendingTiles: number;
  visibleTiles: number;
  hardMaxTiles: number;
  pendingRequests: number;
  preloadRequests: number;
  queuedUploads: number;
  abortedRequests: number;
  discardedLateResults: number;
  earlyZTiles: number;
  maskedTiles: number;
  estimatedGeometryBytes: number;
  estimatedTextureBytes: number;
  failureCounts: TileFailureCounts;
  evictedTiles: number;
}

export interface NationwideGroundController {
  group: THREE.Group;
  update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    focusWx?: number,
    focusWz?: number,
    speedMps?: number,
  ): void;
  update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    lookahead?: QuadtreeLookaheadOptions,
  ): void;
  preloadArea(
    wx: number,
    wz: number,
    radiusM?: number,
    timeoutMs?: number,
    budget?: NationwideQualityBudget,
    fwdX?: number,
    fwdZ?: number,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Return resident terrain height in metres (`0` for loaded ocean/sea-level) or `null` when unloaded. */
  groundAt(wx: number, wz: number): number | null;
  /** Return `true` iff a resident terrain tile covers `(wx, wz)` (including loaded ocean at `0 m`). */
  hasLoadedGroundAt(wx: number, wz: number): boolean;
  sampleWater(wx: number, wz: number): number;
  /** Linear RGB from the resident z14 orthophoto. Leaves out untouched on a miss. */
  sampleAerialRgb(wx: number, wz: number, out: [number, number, number]): boolean;
  setKansaiMask(active: boolean, boundaryTex?: THREE.DataTexture | null, boundaryBox?: Box): void;
  setReflectPass(active: boolean): void;
  /** Override alpine snowline elevation in metres (`null` or `<= 0` restores seasonal/May 2600 m curve). */
  setAlpineSnowLine(meters: number | null): void;
  /** Reset transient/timeout tile backoffs on network recovery so the active location resumes cleanly. */
  onNetworkOnline(): void;
  getWarmupGroup(): THREE.Group;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void>;
  trimCaches(): void;
  getStats(): NationwideGroundStats;
  dispose(): void;
}

export type NationwideGroundHandle = NationwideGroundController;

// Precompute Mt. Fuji and 8 major nationwide metropolitan night-light hubs in Kyoto-local metres.
const FUJI_LOCAL = toLocal(35.360626, 138.727363);
const METRO_CENTERS = [
  { pos: toLocal(35.6812, 139.7671), r: 26000, w: 1.35 }, // Tokyo
  { pos: toLocal(35.4437, 139.6380), r: 15000, w: 1.05 }, // Yokohama
  { pos: toLocal(35.1709, 136.8815), r: 16000, w: 1.05 }, // Nagoya
  { pos: toLocal(43.0618, 141.3545), r: 13000, w: 0.95 }, // Sapporo
  { pos: toLocal(38.2682, 140.8694), r: 10500, w: 0.85 }, // Sendai
  { pos: toLocal(34.3853, 132.4553), r: 10000, w: 0.85 }, // Hiroshima
  { pos: toLocal(33.5902, 130.4017), r: 13000, w: 0.95 }, // Fukuoka
  { pos: toLocal(26.2124, 127.6792), r: 8500, w: 0.80 },  // Naha
] as const;

const METRO_GLOW_GLSL = METRO_CENTERS.map(({ pos, r, w }, idx) => {
  const invR2 = (1 / (r * r)).toExponential(6);
  return `  { vec2 d${idx} = geoXZ - vec2(${pos.x.toFixed(1)}, ${pos.z.toFixed(1)}); glow = max(glow, exp(-dot(d${idx}, d${idx}) * ${invR2}) * ${w.toFixed(2)}); }`;
}).join('\n');

interface AirportExclusionObb {
  cx: number;
  cz: number;
  sx: number;
  sy: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  halfAlong: number;
  halfAcross: number;
}

interface AirportExclusionCluster {
  airportId: AirportId;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  obbs: AirportExclusionObb[];
}

// Build oriented runway + terminal apron exclusion boxes for all 8 non-Kansai nationwide airports
// (HND, NRT, CTS, SDJ, NGO, HIJ, FUK, OKA) so procedural night streetlights never appear on airfields.
const NATIONWIDE_AIRPORT_EXCLUSIONS: readonly AirportExclusionCluster[] = (() => {
  const byAirport = new Map<AirportId, AirportExclusionCluster>();
  const addObb = (airportId: AirportId, obb: AirportExclusionObb) => {
    const extX = (Math.abs(obb.ux) * (obb.halfAlong + 80) + Math.abs(obb.rx) * (obb.halfAcross + 80)) / obb.sx;
    const extZ = (Math.abs(obb.uz) * (obb.halfAlong + 80) + Math.abs(obb.rz) * (obb.halfAcross + 80)) / obb.sy;
    let cluster = byAirport.get(airportId);
    if (!cluster) {
      cluster = {
        airportId,
        minX: obb.cx - extX,
        maxX: obb.cx + extX,
        minZ: obb.cz - extZ,
        maxZ: obb.cz + extZ,
        obbs: [],
      };
      byAirport.set(airportId, cluster);
    } else {
      if (obb.cx - extX < cluster.minX) cluster.minX = obb.cx - extX;
      if (obb.cx + extX > cluster.maxX) cluster.maxX = obb.cx + extX;
      if (obb.cz - extZ < cluster.minZ) cluster.minZ = obb.cz - extZ;
      if (obb.cz + extZ > cluster.maxZ) cluster.maxZ = obb.cz + extZ;
    }
    cluster.obbs.push(obb);
  };

  let hndAxis: { ux: number; uz: number; rx: number; rz: number } | null = null;
  let nrtAxis: { ux: number; uz: number; rx: number; rz: number } | null = null;

  for (const r of AIRPORT_RUNWAYS) {
    if (isKansaiAirport(r.airportId)) continue;
    const p0 = toLocal(r.start[0], r.start[1]);
    const p1 = toLocal(r.end[0], r.end[1]);
    const cx = (p0.x + p1.x) * 0.5;
    const cz = (p0.z + p1.z) * 0.5;
    const midLat = (r.start[0] + r.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    const dxM = (p1.x - p0.x) * sx;
    const dzM = (p1.z - p0.z) * sy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const ux = dxM / lenM;
    const uz = dzM / lenM;
    const rx = -uz;
    const rz = ux;
    const halfAlong = lenM * 0.5 + (r.airportId === 'fukuoka' ? 240 : 320);
    const halfAcross =
      r.airportId === 'centrair'
        ? 540
        : r.airportId === 'newChitose'
          ? 460
          : r.airportId === 'naha'
            ? 440
            : 380;
    addObb(r.airportId, { cx, cz, sx, sy, ux, uz, rx, rz, halfAlong, halfAcross });
    if (r.id === 'hnd-34L') hndAxis = { ux, uz, rx, rz };
    if (r.id === 'nrt-34L') nrtAxis = { ux, uz, rx, rz };
  }

  // Cover central passenger/cargo aprons between parallel runways at Haneda & Narita.
  if (hndAxis) {
    const c = toLocal(35.5494, 139.7798);
    const { sx, sy } = metricScaleAtLat(35.5494);
    addObb('haneda', { cx: c.x, cz: c.z, sx, sy, ...hndAxis, halfAlong: 1450, halfAcross: 850 });
  }
  if (nrtAxis) {
    const c = toLocal(35.7647, 140.3863);
    const { sx, sy } = metricScaleAtLat(35.7647);
    addObb('narita', { cx: c.x, cz: c.z, sx, sy, ...nrtAxis, halfAlong: 1550, halfAcross: 760 });
  }

  return Array.from(byAirport.values());
})();

/** Pure CPU check matching the GLSL 8-airport airfield night-light exclusion mask. */
export function isInNationwideAirportExclusion(wx: number, wz: number): boolean {
  for (let i = 0; i < NATIONWIDE_AIRPORT_EXCLUSIONS.length; i++) {
    const c = NATIONWIDE_AIRPORT_EXCLUSIONS[i];
    if (wx < c.minX || wx > c.maxX || wz < c.minZ || wz > c.maxZ) continue;
    for (let j = 0; j < c.obbs.length; j++) {
      const o = c.obbs[j];
      const mx = (wx - o.cx) * o.sx;
      const mz = (wz - o.cz) * o.sy;
      if (Math.abs(mx * o.ux + mz * o.uz) <= o.halfAlong && Math.abs(mx * o.rx + mz * o.rz) <= o.halfAcross) {
        return true;
      }
    }
  }
  return false;
}

const AIRPORT_MASK_GLSL = NATIONWIDE_AIRPORT_EXCLUSIONS.map((c) => {
  const obbChecks = c.obbs
    .map(
      (o) =>
        `    { vec2 dm = (geoXZ - vec2(${o.cx.toFixed(1)}, ${o.cz.toFixed(1)})) * vec2(${o.sx.toFixed(5)}, ${o.sy.toFixed(5)}); float d = max(abs(dot(dm, vec2(${o.ux.toFixed(5)}, ${o.uz.toFixed(5)}))) - ${o.halfAlong.toFixed(1)}, abs(dot(dm, vec2(${o.rx.toFixed(5)}, ${o.rz.toFixed(5)}))) - ${o.halfAcross.toFixed(1)}); ex = max(ex, 1.0 - smoothstep(-20.0, 60.0, d)); }`,
    )
    .join('\n');
  return `  if (geoXZ.x >= ${c.minX.toFixed(1)} && geoXZ.x <= ${c.maxX.toFixed(1)} && geoXZ.y >= ${c.minZ.toFixed(1)} && geoXZ.y <= ${c.maxZ.toFixed(1)}) {\n${obbChecks}\n  }`;
}).join('\n');

const VERTEX_SHADER = /* glsl */ `
  uniform vec2 uTileCenter;
  uniform vec2 uTileGridPhase;
  varying vec2 vUv;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vGeoXZ;
  varying vec2 vGridXZ;
  varying float vElev;
  varying float vMetroGlow;
  varying float vAirportMask;

  float nationwideMetroGlow(vec2 geoXZ) {
    float glow = 0.0;
${METRO_GLOW_GLSL}
    return glow;
  }

  float nationwideAirportExclusion(vec2 geoXZ) {
    float ex = 0.0;
${AIRPORT_MASK_GLSL}
    return 1.0 - ex;
  }

  void main() {
    vUv = uv;
    vNormal = normal;
    vElev = position.y;
    vGeoXZ = position.xz + uTileCenter;
    vGridXZ = position.xz + uTileGridPhase;
    vMetroGlow = nationwideMetroGlow(vGeoXZ);
    vAirportMask = nationwideAirportExclusion(vGeoXZ);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

function buildNationwideFragmentShader(allowDiscard: boolean): string {
  const maskUniforms = allowDiscard
    ? `
  uniform float uChildMask;
  uniform sampler2D uBoundaryTex;
  uniform float uHasBoundaryTex;
  uniform float uKansaiMaskActive;
  uniform vec4 uKansaiBox;
  uniform vec4 uBoundaryBox;`
    : '';

  const maskPreSample = allowDiscard
    ? `
    vec2 bUv = (vGeoXZ - uBoundaryBox.xy) / max(uBoundaryBox.zw - uBoundaryBox.xy, vec2(1.0));
    float inBBox = step(0.0, bUv.x) * step(bUv.x, 1.0) * step(0.0, bUv.y) * step(bUv.y, 1.0);
    float bMask = texture2D(uBoundaryTex, clamp(bUv, 0.0, 1.0)).r;

    if (uChildMask > 0.5) {
      vec2 cq = clamp(floor(vUv * 4.0), vec2(0.0), vec2(3.0));
      float bitIdx = cq.y * 4.0 + cq.x;
      float pow2 = floor(exp2(bitIdx) + 0.5);
      float bitVal = mod(floor((uChildMask + 0.5) / pow2), 2.0);
      if (bitVal > 0.5) discard;
    }

    if (uKansaiMaskActive > 0.5) {
      bool inKansaiBox = vGeoXZ.x >= uKansaiBox.x && vGeoXZ.y >= uKansaiBox.y
        && vGeoXZ.x <= uKansaiBox.z && vGeoXZ.y <= uKansaiBox.w;
      if (uHasBoundaryTex > 0.5) {
        if ((inBBox > 0.5 && bMask > 0.5) || (inKansaiBox && inBBox < 0.5)) discard;
      } else if (inKansaiBox) {
        discard;
      }
    }`
    : '';

  const reflectDiscardBlock = allowDiscard
    ? `
    // Planar reflection pass: discard water fragments so terrain/Mt. Fuji above the lake renders cleanly.
    if (uReflectPass > 0.5 && waterAlpha > 0.5) discard;`
    : '';

  return /* glsl */ `
  uniform sampler2D uBasePhoto;
  uniform float uHasPhoto;
  uniform sampler2D uWaterMask;${maskUniforms}
  uniform float uNationwideFar;
  uniform float uAlpineSnowLine;
  uniform float uTileReveal;
  uniform sampler2D uPlanarTex;
  uniform float uWaterSunVis;
  uniform float uPlanarMix;
  uniform float uPlanarPlaneY;
  uniform float uPlanarTol;
  uniform vec2 uWaterSunOrigin;
  uniform mat4 uPlanarVP;

  varying vec2 vUv;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vGeoXZ;
  varying vec2 vGridXZ;
  varying float vElev;
  varying float vMetroGlow;
  varying float vAirportMask;

  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${VALLEY_MIST_GLSL}
  ${SURFACE_WEATHER_GLSL}
  ${STREET_LAMPS_GLSL}
  ${WATER_WAKE_GLSL}

  // Exact periodic 2D hash / value noise / rotated analytical derivative noise so every procedural
  // detail on mod(vGridXZ, 2048.0) is C1-continuous across tile borders and 16,384 m origin rebases.
  vec2 hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
  }

  float vnoiseP(vec2 p, float period) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(mod(i, period));
    float b = hash12(mod(i + vec2(1.0, 0.0), period));
    float c = hash12(mod(i + vec2(0.0, 1.0), period));
    float d = hash12(mod(i + vec2(1.0, 1.0), period));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  vec3 vnoiseDRotP(vec2 p, mat2 unrot, float period) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 du = 6.0 * f * (1.0 - f);
    float a = hash12(mod(unrot * i, period));
    float b = hash12(mod(unrot * (i + vec2(1.0, 0.0)), period));
    float c = hash12(mod(unrot * (i + vec2(0.0, 1.0)), period));
    float d = hash12(mod(unrot * (i + vec2(1.0, 1.0)), period));
    float k1 = b - a, k2 = c - a, k3 = a - b - c + d;
    return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y, du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
  }

  // Loop-free organic winding boulevard ridge distance (zero 3x3 Voronoi loop -> 10x faster D3D11 FXC compile).
  float voronoiEdgeP(vec2 p, float period) {
    float r1 = abs(vnoiseP(p, period) - 0.5);
    float r2 = abs(vnoiseP(p * 1.5 + vec2(4.7, 9.3), period * 1.5) - 0.5);
    return min(r1, r2) * 1.45;
  }

  vec3 fadeHorizon(vec3 color, vec3 world) {
    vec3 delta = world - cameraPosition;
    float radialDist = length(delta);
    vec3 vDir = delta / max(radialDist, 1e-4);
    // Subtle sunward Mie aerial perspective veil gated by direct sun strength (never darkens overcast horizons)
    float directSun = clamp(dot(uSunLight, vec3(0.333)) * 1.4, 0.0, 1.0);
    float midAerial = smoothstep(7500.0, 32000.0, radialDist) * (1.0 - uCity) * directSun;
    if (midAerial > 0.005) {
      float sunDot = max(dot(vDir, uSunDir), 0.0);
      float s2 = sunDot * sunDot;
      float sunMie = s2 * s2 * s2 * smoothstep(-0.04, 0.28, uSunDir.y);
      vec3 mieCol = uHorizon + uSunLight * 0.34;
      color = mix(color, mieCol, clamp(midAerial * sunMie * 0.20, 0.0, 0.20));
    }
    float fade = smoothstep(uNationwideFar * 0.84, uNationwideFar, radialDist);
    return fade > 0.0 ? mix(color, skyBackground(vDir), fade) : color;
  }

  vec2 stokesWaveP(vec2 p, vec2 kn, float spd, float amp) {
    // Exact-periodic over 2048 m (kn = integer cycles per 2048 m -> zero rebase seam!)
    vec2 k = kn * (6.2831853 / 2048.0);
    float ph = dot(p, k) - uTime * spd;
    vec2 dir = normalize(kn);
    return dir * ((-sin(ph) - 0.34 * sin(2.0 * ph)) * amp);
  }

  // Rebase-invariant 5-octave directional ocean Stokes swell + wind-chop wave gradient (exact-periodic over 2,048 m).
  // Physically calibrated slopes so open ocean waves & macro swells read crisply from airliner approach altitude.
  vec2 seaWaveGrad(vec2 q, vec2 drift, float fine, float med, float broad, float macro) {
    const mat2 R1 = mat2(0.8, 0.6, -0.6, 0.8);
    const mat2 R1T5 = mat2(4.0, -3.0, 3.0, 4.0);
    // Exact integer unrotations for 1:2 anisotropic wind swells: diag(1,2)*R1 -> inv*10 = mat2(8,-6,3,4), period 10*k
    const mat2 R1T5_A = mat2(8.0, -6.0, 3.0, 4.0);
    const mat2 R2 = mat2(5.0 / 13.0, 12.0 / 13.0, -12.0 / 13.0, 5.0 / 13.0);
    // diag(1,2)*R2 -> inv*26 = mat2(10,-24,12,5), period 26*143 = 3718
    const mat2 R2T13_A = mat2(10.0, -24.0, 12.0, 5.0);
    const mat2 R3 = mat2(-8.0 / 17.0, 15.0 / 17.0, -15.0 / 17.0, -8.0 / 17.0);
    const mat2 R3T17 = mat2(-8.0, -15.0, 15.0, -8.0);
    vec2 warp = vec2(
      vnoiseP(q * (22.0 / 2048.0) + drift * 0.12, 22.0),
      vnoiseP(q * (22.0 / 2048.0) - drift * 0.10 + 13.7, 22.0)
    ) - 0.5;
    vec2 q0 = q + warp * 10.0;
    vec2 g = vec2(0.0);
    if (macro > 0.001) {
      g += stokesWaveP(q0, vec2(32.0, -20.0), 0.95, 0.062 * macro);
      g += stokesWaveP(q0, vec2(37.0, -54.0), 1.18, 0.056 * macro);
      vec2 m0 = vnoiseDRotP(R1 * (q0 * (38.0 / 2048.0)) * vec2(1.0, 2.0) + drift * 0.22, R1T5_A, 380.0).yz;
      g += ((m0 * vec2(1.0, 2.0)) * R1) * (0.058 * macro);
    }
    if (broad > 0.001) {
      g += stokesWaveP(q0, vec2(94.0, -85.0), 1.52, 0.072 * broad);
      g += stokesWaveP(q0, vec2(211.0, -68.0), 1.88, 0.060 * broad);
      vec2 b1 = vnoiseDRotP(R1 * (q0 * (65.0 / 2048.0)) * vec2(1.0, 2.0) + drift * 0.34, R1T5_A, 650.0).yz;
      g += ((b1 * vec2(1.0, 2.0)) * R1) * (0.070 * broad);
      vec2 b2 = vnoiseDRotP(R2 * (q0 * (143.0 / 2048.0)) * vec2(1.0, 2.0) - drift * 0.44 + 9.4, R2T13_A, 3718.0).yz;
      g += ((b2 * vec2(1.0, 2.0)) * R2) * (0.058 * broad);
    }
    if (med > 0.001) {
      vec2 m1 = vnoiseDRotP(R3 * (q0 * (391.0 / 2048.0)) + drift * 0.78 + 24.1, R3T17, 6647.0).yz;
      g += (m1 * R3) * (0.068 * med);
    }
    if (fine > 0.001) {
      vec2 f1 = vnoiseDRotP(R1 * (q * (1180.0 / 2048.0)) - drift * 1.35 + 47.1, R1T5, 5900.0).yz;
      g += (f1 * R1) * (0.050 * fine);
    }
    return g;
  }

  vec3 renderSea(vec3 wp, vec2 geoXZ, vec2 q, float fp, float isInland, float waterAlpha, float lat) {
    float macro = (1.0 - smoothstep(8.0, 54.0, fp)) * (1.0 - isInland * 0.85);
    float broad = 1.0 - smoothstep(5.0, 34.0, fp);
    float med = 1.0 - smoothstep(1.2, 11.5, fp);
    float fine = 1.0 - smoothstep(0.18, 2.2, fp);
    vec2 drift = vec2(uTime * 0.38, uTime * 0.26) * mix(1.0, 0.55, isInland);
    // Elongated periodic wind-slick vs wind-gust lanes (calm glassy sky-mirror bands next to choppy troughs)
    const mat2 R1W = mat2(0.8, 0.6, -0.6, 0.8);
    vec2 wq = R1W * q;
    float gustA = vnoiseP(wq * vec2(2.0 / 2048.0, 6.0 / 2048.0) + vec2(uTime * 0.010, -uTime * 0.007), 10.0);
    float gustB = vnoiseP(wq * vec2(6.0 / 2048.0, 14.0 / 2048.0) - vec2(uTime * 0.016, uTime * 0.012) + 3.7, 28.0);
    float windSlick = smoothstep(0.30, 0.76, gustA * 0.66 + gustB * 0.34) * (1.0 - isInland);
    float gust = mix(mix(1.36, 0.50, windSlick), 0.68 + 0.24 * gustA, isInland);
    float openScale = mix(1.0, 0.30, isInland) * gust;
    vec2 slope = seaWaveGrad(q, drift, fine, med, broad, macro) * openScale;
    vec3 wake = evalWaterWake(wp.xz, uTime);
    slope += wake.yz;

    // Subpixel wave-slope variance (sundown-slide / LEAN filtering): unresolved micro-ripples stay alive
    // at 1..15 km distance instead of collapsing into a flat mirror, tilting grazing facets skyward and
    // lowering grazing Fresnel so open bays keep deep rich marine color all the way to the horizon.
    float slopeVar = (
      (1.0 - fine) * 0.0018 +
      (1.0 - med) * 0.0032 +
      (1.0 - broad) * 0.0044 +
      (1.0 - macro) * 0.0024
    ) * (openScale * openScale);
    float sig = sqrt(max(slopeVar, 1e-6));
    vec3 view = normalize(wp - cameraPosition);
    vec3 V = -view;
    float viewElev = max(V.y, 0.004);
    float hvLen = length(V.xz);
    vec2 hv = hvLen > 1e-3 ? (V.xz / hvLen) : vec2(0.0);
    // Grazing microfacet bias toward camera-facing wave slopes (n uses +effSlope, hv points toward camera)
    vec2 effSlope = slope + hv * (slopeVar / (viewElev + 1.2 * sig));
    vec3 n = normalize(vec3(effSlope.x, 1.0, effSlope.y));
    vec3 r = reflect(view, n);
    r.y = clamp(abs(r.y) + mix(0.024, 0.012, isInland), 0.012, 1.0);
    vec3 rn = normalize(r);
    float facing = clamp(dot(V, n), 0.0, 1.0);
    // Roughness-aware Fresnel: calm wind-slicks catch bright live sky/cloud reflections while chop shows deep sea
    float openFresGain = mix(mix(0.78, 0.94, windSlick), 0.94, isInland);
    float fres = 0.024 + openFresGain * pow(max(1.0 - min(facing + 0.44 * sig, 1.0), 1e-5), 4.6);
    float surfRough = clamp(sig * 3.2 + (1.0 - windSlick) * (1.0 - isInland) * 0.34, 0.0, 1.0);
    vec3 sky = reflectSkyAndClouds(rn, wp, surfRough);
    // Natural cloud shadow contrast pools across open sea (stronger than flat 0.88 without dark oil puddles)
    float csh = mix(0.60, 1.0, cloudShadow(wp));
    float localOcc = 1.0 - smoothstep(4500.0, 14000.0, length(wp.xz - uWaterSunOrigin));
    float sunVis = mix(1.0, clamp(uWaterSunVis, 0.0, 1.0), localOcc);
    float directVis = csh * sunVis;
    float sunSpark = directVis * (1.0 + 0.32 * smoothstep(0.68, 0.96, directVis) * uSunbreak);
    float az = atan(rn.x, rn.z);
    float ridge = 0.035 + 0.025 * vnoise(vec2(az * 3.2 + geoXZ.x * 0.00003, geoXZ.y * 0.00003 + 3.7));
    float sill = 1.0 - smoothstep(ridge * 0.6, ridge * 1.15 + 0.015, rn.y);
    vec3 shoreCol = vec3(0.075, 0.092, 0.110) * (skyLight(vec3(0.0, 0.7, 0.7)) + uSunLight * max(uSunDir.y, 0.0) * 0.48 * directVis);
    if (uCity > 0.01) {
      float glow = exp(-rn.y * 16.0) * (0.45 + 0.55 * vnoise(vec2(az * 12.0 + geoXZ.x * 0.0003, geoXZ.y * 0.0003)));
      shoreCol += vec3(1.0, 0.64, 0.32) * glow * uCity * 0.24;
    }
    vec3 envRefl = mix(sky, shoreCol, sill * mix(0.34, 0.54, isInland));
    float planarBlend = 0.0;
    if (uReflectPass < 0.5 && uPlanarMix > 0.001) {
      vec4 reflClip = uPlanarVP * vec4(wp.x, uPlanarPlaneY, wp.z, 1.0);
      if (reflClip.w > 0.01) {
        vec2 baseUv = (reflClip.xy / max(reflClip.w, 0.0001)) * 0.5 + 0.5;
        vec2 pUv = clamp(baseUv + slope * mix(0.42, 0.10, isInland), vec2(0.004), vec2(0.996));
        vec3 refl = textureLod(uPlanarTex, pUv, 0.0).rgb;
        if (isInland < 0.5) {
          // 3-tap vertical wave-streak blur on open sea: keeps bridges/towers softly shimmering vertically
          // across ocean chop while dissolving sharp white cloud-patch edges (inland lakes stay 1-tap mirror!).
          float vy = 0.011 + abs(slope.y) * 0.22 + sig * 0.06;
          float vx = slope.x * 0.14;
          vec3 reflUp = textureLod(uPlanarTex, clamp(pUv + vec2(vx, vy), vec2(0.004), vec2(0.996)), 0.0).rgb;
          vec3 reflDn = textureLod(uPlanarTex, clamp(pUv + vec2(-vx, -vy), vec2(0.004), vec2(0.996)), 0.0).rgb;
          refl = refl * 0.44 + (reflUp + reflDn) * 0.28;
        }
        bool ok = refl.r < 1e20 && refl.g < 1e20 && refl.b < 1e20 && refl.r > -1e20 && refl.g > -1e20 && refl.b > -1e20;
        if (ok && !any(isnan(refl))) {
          refl = clamp(refl, 0.0, 2000.0);
          vec2 edge = min(baseUv, 1.0 - baseUv);
          float edgeFade = smoothstep(0.0, 0.06, min(edge.x, edge.y));
          float planeFade = 1.0 - smoothstep(uPlanarTol * 0.3, uPlanarTol, abs(wp.y - uPlanarPlaneY));
          float distFade = 1.0 - smoothstep(4500.0, 14000.0, length(wp - cameraPosition));
          float chopSoften = mix(1.0, 0.60, (1.0 - isInland) * clamp(length(slope) * 4.5 + sig * 3.8, 0.0, 1.0));
          planarBlend = clamp(uPlanarMix * edgeFade * planeFade * distFade * chopSoften, 0.0, 0.96);
          envRefl = mix(envRefl, refl, planarBlend);
        }
      }
    }
    vec3 ambient = skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * (directVis + 0.18 * sunSpark);
    float seaUnresolved = clamp((1.0 - fine) * 0.20 + (1.0 - med) * 0.32 + (1.0 - broad) * 0.32 + (1.0 - macro) * 0.16, 0.0, 1.0);
    // Latitude-driven ocean absorption palette: authentic deep Japanese coastal slate-teal
    // transitioning to turquoise coral reefs in Okinawa (>=32N -> 26N), distinct from alpine inland lakes.
    float tropical = (1.0 - smoothstep(26.0, 32.0, lat)) * (1.0 - isInland);
    float shallowProx = (1.0 - smoothstep(0.38, 0.985, waterAlpha)) * (1.0 - isInland);
    float reefPatch = vnoiseP(q * (5.0 / 2048.0) + 4.1, 5.0) * 0.58 + vnoiseP(q * (14.0 / 2048.0) + 9.2, 14.0) * 0.42;
    float shallowMix = clamp(shallowProx + tropical * smoothstep(0.56, 0.90, reefPatch) * 0.28, 0.0, 1.0);
    vec3 northOcean = mix(vec3(0.008, 0.025, 0.032), vec3(0.015, 0.044, 0.052), shallowProx * 0.55);
    vec3 tropOcean = mix(vec3(0.012, 0.078, 0.128), vec3(0.032, 0.175, 0.182), shallowMix);
    vec3 oceanBase = mix(northOcean, tropOcean, tropical);
    vec3 lakeBase = vec3(0.010, 0.044, 0.072);
    vec3 waterBase = mix(oceanBase, lakeBase, isInland);
    float calmLakeFres = mix(fres, 0.24 + 0.72 * pow(1.0 - facing, 3.0), isInland * planarBlend);
    float seaFres = calmLakeFres * mix(1.0, 0.84, seaUnresolved * (1.0 - isInland * planarBlend * 0.65) * (1.0 - windSlick * 0.50)) * mix(1.0, 0.74, tropical * shallowMix);
    // Crisp directional wave-facet shading (sun-facing swells catch marine teal light, leeward troughs stay deep navy)
    float facetLit = clamp(dot(n, uSunDir), 0.0, 1.0);
    float waveRelief = mix(1.0, 0.72 + 0.56 * facetLit + 0.22 * clamp(slope.x * 2.8 + slope.y * 2.8, -0.55, 0.65), (1.0 - isInland));
    vec3 waterBody = waterBase * ambient * waveRelief;
    vec3 col = mix(waterBody, envRefl, seaFres);
    // Match Kansai regional-ground / water.ts ocean unresolved ratio on open sea so coastal boundaries stay seamless
    float seaGlitUnresolved = mix(clamp((1.0 - med) * 0.48 + (1.0 - broad) * 0.52, 0.0, 1.0), seaUnresolved, isInland);
    float seaSss = pow(max(dot(view, uSunDir), 0.0), 4.0) * (1.0 - facing) * smoothstep(0.02, 0.35, uSunDir.y) * directVis * (1.0 - seaGlitUnresolved * 0.55);
    col += mix(vec3(0.018, 0.105, 0.102), vec3(0.032, 0.175, 0.168), tropical) * uSunLight * seaSss * 0.42;
    if (uAurora > 0.001) {
      col += auroraReflectionGlow(rn, uTime) * fres * (1.0 - planarBlend) * (1.0 - sill * 0.55);
    }
    float sunDot = max(dot(rn, uSunDir), 0.0);
    float moonDot = max(dot(rn, uMoonDir), 0.0);
    float seaTight = mix(mix(170.0, 210.0, isInland), 56.0, seaUnresolved);
    float seaBroad = mix(mix(24.0, 28.0, isInland), 16.0, seaUnresolved);
    float seaTightGain = mix(1.0, 0.42, seaUnresolved);
    float seaBroadGain = mix(1.0, 1.2, seaUnresolved);
    // Subpixel slope-variance anisotropic solar & lunar glitter path (sundown-slide + Bruneton synthesis)
    float lowSun = (1.0 - smoothstep(0.03, 0.34, uSunDir.y)) * smoothstep(-0.03, 0.015, uSunDir.y);
    vec3 hSunRaw = uSunDir - view;
    float hSunLen = length(hSunRaw);
    vec3 hSun = hSunLen > 1e-4 ? (hSunRaw / hSunLen) : vec3(0.0);
    vec2 dSlopeS = hSun.xz / max(hSun.y, 0.06) - effSlope;
    float sigma2S = max(mix(mix(0.0018, 0.0014, isInland), 0.0115, seaGlitUnresolved) * (0.62 + 0.56 * gust), slopeVar * 1.45);
    float sunGlitMask = smoothstep(-0.02, 0.03, uSunDir.y) * smoothstep(0.04, 0.14, hSun.y);
    float brunetonSun = sunGlitMask * exp(-0.5 * dot(dSlopeS, dSlopeS) / max(sigma2S, 1e-4)) * min(1.55, 0.0024 / max(sigma2S, 1e-4));
    float glitterCol = brunetonSun * (0.92 + 1.18 * lowSun);
    col += uSunLight * sunSpark * (pow(sunDot, seaTight) * (0.34 * seaTightGain) + pow(sunDot, seaBroad) * (0.095 * seaBroadGain) + glitterCol);
    vec3 hMoonRaw = uMoonDir - view;
    float hMoonLen = length(hMoonRaw);
    vec3 hMoon = hMoonLen > 1e-4 ? (hMoonRaw / hMoonLen) : vec3(0.0);
    vec2 dSlopeM = hMoon.xz / max(hMoon.y, 0.06) - effSlope;
    float moonGlitMask = smoothstep(-0.02, 0.03, uMoonDir.y) * smoothstep(0.04, 0.14, hMoon.y);
    float brunetonMoon = moonGlitMask * exp(-0.5 * dot(dSlopeM, dSlopeM) / max(sigma2S, 1e-4)) * min(1.55, 0.0024 / max(sigma2S, 1e-4));
    col += uMoonLight * (pow(moonDot, seaTight) * (0.95 * seaTightGain) + pow(moonDot, seaBroad) * (0.28 * seaBroadGain) + brunetonMoon * 2.15);
    if (wake.x > 0.005) {
      vec3 wakeLit = vec3(0.86, 0.91, 0.96) * (ambient + uMoonLight * 0.65);
      col = mix(col, wakeLit, wake.x * 0.88);
    }
    return col;
  }

  void main() {
    // Evaluate derivatives, shadows, and textures in uniform control flow before any ${allowDiscard ? 'discard/return' : 'early return'}.
    vec3 geomN = normalize(vNormal);
    vec3 n = geomN;
    float sh = sunShadow(vWorld, geomN);
    vec2 gridDx = dFdx(vGridXZ), gridDy = dFdy(vGridXZ);
    float groundFp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
    float fwy = fwidth(vElev);
    vec4 photoSample = texture2D(uBasePhoto, vUv);
    float wm = texture2D(uWaterMask, vUv).r;${maskPreSample}

    // Rebase-invariant continuous phase coordinate in [0, 2048) and pixel latitude.
    vec2 q = mod(vGridXZ, 2048.0);
    float lat = ${ORIGIN.lat.toFixed(6)} - vGeoXZ.y * ${(1 / M_PER_DEG_LAT).toFixed(10)};

    // Anti-aliased ocean (wm ~ 1.0, low elevation) & inland lake (wm ~ 0.5, elevated) water mask.
    float isInland = smoothstep(1.5, 3.2, vElev);
    float seaAlpha = smoothstep(0.35, 0.65, wm);
    float lakeAlpha = smoothstep(0.18, 0.42, wm);
    float waterAlpha = mix(seaAlpha, lakeAlpha, isInland);${reflectDiscardBlock}

    float shoreBand = smoothstep(0.08, 0.26, waterAlpha) * (1.0 - smoothstep(0.42, 0.65, waterAlpha));
    vec3 surfaceLit = vec3(0.0);
    vec3 surfaceEmit = vec3(0.0);
    if (waterAlpha < 0.995) {
    float vDist = length(vWorld - cameraPosition);
    float revealT = clamp(uTileReveal, 0.0, 1.0);
    float revealGain = clamp(mix(0.35, 1.0, uTileReveal), 0.35, 1.0);

    // Base orthophoto blended with natural elevation fallback if imagery is absent.
    vec3 fallbackRgb = mix(
      vec3(0.11, 0.17, 0.09),
      vec3(0.24, 0.22, 0.20),
      smoothstep(700.0, 2400.0, vElev)
    );
    vec3 photoRgb = photoSample.rgb;
    if (revealT < 0.999 && uHasPhoto > 0.5) {
      vec3 softPhoto = textureLod(uBasePhoto, vUv, (1.0 - revealT) * 1.6).rgb;
      photoRgb = mix(softPhoto, photoRgb, revealGain);
    }
    vec3 rawPhoto = mix(fallbackRgb, photoRgb, uHasPhoto);
    // De-mud GSI seamlessphoto tiles: subtract baked aerial shadow veil, lift foliage/tile chroma
    // selectively, and soften bright neutral urban roofs without crushing color clarity.
    float photoLuma = dot(rawPhoto, vec3(0.2126, 0.7152, 0.0722));
    float photoNeutral = 1.0 - smoothstep(0.04, 0.19, max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b)));
    vec3 cleanPhoto = max(rawPhoto - vec3(0.006, 0.007, 0.009) * smoothstep(0.02, 0.18, photoLuma), vec3(0.0));
    float cleanLuma = dot(cleanPhoto, vec3(0.2126, 0.7152, 0.0722));
    cleanPhoto = max(mix(vec3(cleanLuma), cleanPhoto, mix(1.18, 1.03, photoNeutral)), vec3(0.0));
    float photoShoulder = 1.0 - 0.22 * photoNeutral * smoothstep(0.22, 0.74, photoLuma);
    vec3 albedo = cleanPhoto * (0.78 * photoShoulder);

    // Strictly detect genuine green foliage/forests (g > max(r, b)) so roads, concrete, beaches, and rivers keep natural color.
    float green = smoothstep(0.014, 0.055, rawPhoto.g - max(rawPhoto.r, rawPhoto.b * 0.96));
    float metro = vMetroGlow;

    // Conifer vs broadleaf stand separation (evgF style, seamless over 2,048 m).
    if (green > 0.005 && (uSpring > 0.001 || uSummer > 0.001 || uAutumn > 0.001)) {
      float grove = smoothstep(0.30, 0.70, vnoiseP(q * (9.0 / 2048.0), 9.0) * 0.72 + vnoiseP(q * (27.0 / 2048.0) + 4.3, 27.0) * 0.28);
      float evgF = clamp(grove * 0.48 + smoothstep(180.0, 580.0, vElev) * 0.34 + (1.0 - smoothstep(-0.32, 0.18, n.z)) * 0.16, 0.06, 0.94);

      if (uSpring > 0.001) {
        // Fresh spring new-growth greens on deciduous broadleaf + subtle cherry-blossom pink accents in parks/riverside lowlands.
        vec3 springTint = mix(vec3(1.13, 1.18, 0.79), vec3(0.96, 1.03, 0.94), evgF);
        albedo = mix(albedo, albedo * springTint, green * uSpring * 0.48);
        float sakuraElev = 1.0 - smoothstep(880.0, 1400.0, vElev);
        float sakuraLat = smoothstep(26.5, 31.0, lat);
        float lowlandPark = smoothstep(0.84, 0.96, n.y) * (0.45 + 0.55 * clamp(metro * 1.4, 0.0, 1.0));
        float sakuraCluster = smoothstep(0.58, 0.84, vnoiseP(q * (14.0 / 2048.0) + 19.3, 14.0))
                            * smoothstep(0.34, 0.76, vnoiseP(q * (48.0 / 2048.0) + 5.7, 48.0));
        float sakuraAmt = green * (1.0 - evgF * 0.82) * sakuraElev * sakuraLat * lowlandPark * sakuraCluster * uSpring;
        if (sakuraAmt > 0.005) {
          albedo = mix(albedo, vec3(0.68, 0.50, 0.56) * (0.88 + 0.22 * photoLuma), clamp(sakuraAmt * 0.62, 0.0, 0.46));
        }
      }
      if (uSummer > 0.001) {
        vec3 summerTint = mix(vec3(0.84, 1.16, 0.80), vec3(0.80, 1.05, 0.84), evgF);
        albedo = mix(albedo, albedo * summerTint, green * uSummer * 0.48);
      }
      if (uAutumn > 0.001) {
        // Conifer vs broadleaf separation with latitude & elevation koyo-zensen (autumn front) modulation.
        float latAutumn = smoothstep(27.5, 33.0, lat);
        float elevAutumn = smoothstep(120.0, 1400.0, vElev) * 0.36;
        float northAutumn = smoothstep(34.0, 43.0, lat) * 0.26;
        float autumnFront = clamp(latAutumn * (0.72 + elevAutumn + northAutumn), 0.0, 1.12);
        float patchTone = vnoiseP(q * (8.0 / 2048.0) + 2.7, 8.0);
        float crimsonBias = clamp(patchTone * 0.65 + smoothstep(350.0, 1500.0, vElev) * 0.35, 0.0, 1.0);
        vec3 decAutumn = mix(vec3(1.48, 1.02, 0.38), vec3(1.54, 0.58, 0.29), crimsonBias);
        vec3 conAutumn = vec3(1.03, 0.98, 0.90);
        vec3 autumnTint = mix(decAutumn, conAutumn, evgF * 0.78);
        albedo = mix(albedo, albedo * autumnTint, green * (1.0 - evgF * 0.62) * uAutumn * autumnFront * 0.62);
      }
    }

    // Triplanar mountain rock-cliff strata, volcanic basalt, Japanese Alps granite & alpine treeline.
    // Replaces vertically stretched aerial orthophotos on steep slopes (> ~33 deg) and high-altitude
    // ridges (Hotaka Peaks at Kamikochi, Mt. Fuji gullies, Daisetsuzan, Nachi/Misen/Takachiho crags).
    vec2 fujiDelta = vGeoXZ - vec2(${FUJI_LOCAL.x.toFixed(1)}, ${FUJI_LOCAL.z.toFixed(1)});
    float fujiProx = exp(-dot(fujiDelta, fujiDelta) / (18000.0 * 18000.0));
    float cliffSlope = (1.0 - smoothstep(0.48, 0.84, geomN.y)) * (1.0 - waterAlpha);
    float alpineTreeLine = mix(2280.0, 1620.0, smoothstep(35.0, 44.0, lat))
      + (vnoiseP(q * (12.0 / 2048.0) + 5.7, 12.0) - 0.5) * 260.0;
    float alpineRock = smoothstep(alpineTreeLine - 220.0, alpineTreeLine + 245.0, vElev) * (1.0 - waterAlpha);
    float cliffDistFade = 1.0 - smoothstep(16000.0, 36000.0, vDist);
    float rockZone = clamp(max(cliffSlope, alpineRock), 0.0, 1.0);
    if (rockZone > 0.005) {
      // Smooth triplanar X/Z blend avoids 45-deg diagonal seams down conical peaks & 2048 m wrap seams.
      vec3 absGN = abs(geomN);
      float triW = smoothstep(0.35, 0.65, absGN.x / max(absGN.x + absGN.z, 1e-4));
      float strataBroadZ = vnoiseP(vec2(q.x * (48.0 / 2048.0), vElev * 0.038), 48.0);
      float strataBroadX = vnoiseP(vec2(q.y * (48.0 / 2048.0), vElev * 0.038), 48.0);
      float strataBroad = mix(strataBroadZ, strataBroadX, triW);
      float fineFade = (1.0 - smoothstep(10.0, 42.0, groundFp)) * cliffDistFade;
      float strataFine = mix(
        0.5,
        mix(
          vnoiseP(vec2(q.x * (160.0 / 2048.0) + 11.3, vElev * 0.135 + strataBroad * 1.5), 160.0),
          vnoiseP(vec2(q.y * (160.0 / 2048.0) + 11.3, vElev * 0.135 + strataBroad * 1.5), 160.0),
          triW
        ),
        fineFade
      );
      // Integer period multiple of 2048 m (96.0) ensures zero wrap seam across tile grid boundaries.
      float crackVert = mix(
        0.5,
        vnoiseP(vec2((q.x + q.y) * (96.0 / 2048.0) + 3.4, vElev * 0.016), 96.0),
        fineFade
      );
      float crag = strataBroad * 0.52 + strataFine * 0.30 + crackVert * 0.18;
      float ledge = smoothstep(0.36, 0.72, strataFine) * (1.0 - smoothstep(0.72, 0.94, strataFine));
      float crevice = smoothstep(0.18, 0.54, crackVert);

      // Regional geology: pale alpine granite in Japanese Alps, dark basalt on Fuji/Kyushu, warm slate lower.
      float graniteT = smoothstep(1050.0, 2100.0, vElev) * (1.0 - fujiProx * 0.85) * smoothstep(33.5, 36.0, lat);
      float volcanicT = max(fujiProx, 1.0 - smoothstep(30.5, 33.5, lat));
      vec3 slateRock = vec3(0.145, 0.142, 0.132);
      vec3 graniteRock = vec3(0.295, 0.292, 0.280);
      vec3 basaltRock = vec3(0.088, 0.078, 0.074);
      vec3 rockCol = mix(mix(slateRock, graniteRock, graniteT), basaltRock, volcanicT * 0.78);
      rockCol *= (0.68 + 0.56 * crag) * mix(0.72, 1.08, crevice) * (1.0 + 0.18 * ledge);

      // Keep lush subalpine forest intact on moderate vegetated slopes; expose bare rock on cliffs & above treeline.
      float vegKeep = green * smoothstep(0.54, 0.78, geomN.y) * (1.0 - alpineRock);
      float cliffWeight = cliffSlope * 0.86 * cliffDistFade * (1.0 - vegKeep * 0.74);
      float alpineWeight = alpineRock * mix(0.62, 0.88, fujiProx) * mix(0.45, 1.0, cliffDistFade);
      float rockMix = clamp(max(cliffWeight, alpineWeight), 0.0, 0.92);
      albedo = mix(albedo, rockCol, rockMix);

      // Carve crisp 3D cliff ridges & bedding ledges into the lighting normal before snow & sun shading.
      float rBump = (strataFine - 0.5) * 0.52 + (crackVert - 0.5) * 0.38;
      vec3 cliffTangent = normalize(mix(vec3(0.78, 0.62, 0.0), vec3(0.0, 0.62, 0.78), triW));
      n = normalize(n + cliffTangent * (rBump * rockMix * fineFade * 0.42));
    }

    // Crisp 2 m elevation terrace contour shading (-6% step bands), anti-aliased by fwidth(vElev).
    float terraceStep = vElev * 0.5;
    float duStep = clamp(fwy * 0.5, 0.012, 0.48);
    float slopeVis = smoothstep(0.004, 0.045, 1.0 - n.y);
    float terraceVis = (1.0 - smoothstep(0.65, 1.85, fwy)) * slopeVis;
    float twoBand = fract(terraceStep * 0.5) * 2.0;
    float shelfParity = smoothstep(0.5 - duStep, 0.5 + duStep, twoBand)
                      * (1.0 - smoothstep(1.5 - duStep, 1.5 + duStep, twoBand));
    float riserCrease = 1.0 - smoothstep(0.15 - duStep, 0.15 + duStep, fract(terraceStep));
    float terraceBand = clamp(max(shelfParity, riserCrease * 0.85), 0.0, 1.0) * terraceVis;
    albedo *= 1.0 - 0.06 * terraceBand;

    // Adaptive power-of-two voxel-mosaic micro-grid (sub-mm precision everywhere via vGridXZ).
    float octTarget = log2(max(groundFp * 5.0, 4.0) / 16.0);
    float octHi = clamp(ceil(octTarget), -2.0, 7.0);
    float octLo = octHi - 1.0;
    float C1 = 16.0 * exp2(octHi);
    float C0 = max(4.0, 16.0 * exp2(octLo));
    float octMix = C1 > C0 + 0.01 ? smoothstep(0.12, 0.88, 1.0 - (octHi - octTarget)) : 0.0;

    vec2 g0 = fract(vGridXZ / C0);
    vec2 e0 = min(g0, 1.0 - g0);
    float fw0 = groundFp / C0;
    vec2 l0 = 1.0 - smoothstep(vec2(0.036) - fw0, vec2(0.036) + fw0, e0);
    float grid0 = max(l0.x, l0.y) * (1.0 - octMix) * (1.0 - smoothstep(0.18, 0.34, fw0));

    vec2 g1 = fract(vGridXZ / C1);
    vec2 e1 = min(g1, 1.0 - g1);
    float fw1 = groundFp / C1;
    vec2 l1 = 1.0 - smoothstep(vec2(0.036) - fw1, vec2(0.036) + fw1, e1);
    float grid1 = max(l1.x, l1.y) * octMix * (1.0 - smoothstep(0.18, 0.34, fw1));
    float voxelGridLine = clamp(grid0 + grid1, 0.0, 1.0) * (1.0 - waterAlpha);

    // Latitude-aware seasonal snow (matching env.ts curve: 0 in Okinawa <=28.5N, 1.0 Kansai, 1.35 Hokkaido >=42N)
    // + smooth continuous season-aware alpine & Mt. Fuji snowline (Japanese Alps & Daisetsuzan included).
    float snowCover = 0.0;
    float latSnowLo = smoothstep(28.5, 34.2, lat);
    float latSnowHi = smoothstep(35.8, 42.0, lat);
    float latSnowScale = latSnowLo + 0.35 * latSnowHi;
    float seasonalSnow = uSnow * latSnowScale;
    if (seasonalSnow > 0.001) {
      float snowAltFloor = mix(90.0, -80.0, latSnowHi);
      float altFactor = 0.28 + 0.72 * smoothstep(snowAltFloor, snowAltFloor + 430.0, vElev);
      float slope = smoothstep(0.38, 0.86, n.y);
      float mottle = vnoiseP(q * (25.0 / 2048.0), 25.0) * 0.62 + vnoiseP(q * (112.0 / 2048.0) + 17.3, 112.0) * 0.38;
      float raw = clamp(seasonalSnow * slope * altFactor, 0.0, 1.0);
      snowCover = smoothstep(0.18, 0.62, raw + (mottle - 0.5) * 0.42) * smoothstep(0.04, 0.18, raw);
    }

    // Continuous alpine snowline (NO hard vElev branch): winter ~1,800 m, spring ~2,150 m, May fallback 2,600 m, autumn ~2,650 m, summer ~3,200 m.
    float rawSeasonSum = uSnow + uSpring + uAutumn + uSummer;
    float baseSnowLine = uAlpineSnowLine > 0.0
      ? uAlpineSnowLine
      : (rawSeasonSum < 0.01
          ? ${DEFAULT_MAY_ALPINE_SNOWLINE_M.toFixed(1)}
          : (uSnow * 1800.0 + uSpring * 2150.0 + uAutumn * 2650.0 + uSummer * 3200.0) / rawSeasonSum);
    float latSnowLineShift = -620.0 * smoothstep(36.0, 44.0, lat) + 520.0 * (1.0 - smoothstep(28.0, 34.0, lat));
    float alpinePreMask = smoothstep(950.0, 1300.0, vElev);
    if (alpinePreMask > 0.001) {
      float alpineRidge = vnoiseP(q * (12.0 / 2048.0) + 3.1, 12.0) * 0.60
                        + vnoiseP(q * (32.0 / 2048.0) + 8.4, 32.0) * 0.40;
      float gullyField = alpineRidge;
      float cone = smoothstep(.70, .94, fujiProx);
      float ribs = 0.0;
      if (cone > .001) {
        // Sample direction rather than azimuth to avoid a seam on the west slope.
        vec2 radial = fujiDelta / max(length(fujiDelta), 1.0);
        float flutes = .63 * vnoise(radial * 14. + vElev * .0009)
                     + .37 * vnoise(radial * 47. - vElev * .0017);
        gullyField = mix(alpineRidge, flutes, cone);
        ribs = cone * smoothstep(.54, .76, flutes) * (1. - smoothstep(3100., 3730., vElev));
      }
      float gully = (gullyField - 0.5) * (320.0 + 540.0 * cone);
      float aspectShift = clamp(n.z, -1.0, 1.0) * 120.0;
      float mantle = cone * (1. - uSummer) * clamp(baseSnowLine - 2150., 0., 220.);
      float alpineSnowLine = baseSnowLine + latSnowLineShift + gully + aspectShift - mantle;
      float alpineCap = smoothstep(alpineSnowLine - 220.0 + cone * 130., alpineSnowLine + 260.0 - cone * 130., vElev)
                      * smoothstep(0.28, 0.76, n.y) * alpinePreMask;
      float capStrength = mix(mix(0.80, 0.96, fujiProx), mix(0.22, 0.36, fujiProx), uSummer);
      float summerPatch = mix(1.0, smoothstep(0.32, 0.72, gullyField), uSummer * 0.85);
      snowCover = max(snowCover, alpineCap * capStrength * summerPatch) * (1. - .79 * ribs);
      albedo *= 1. - .26 * ribs;
    }

    vec3 dryAlbedo = albedo;
    if (snowCover > 0.005) {
      albedo = snowMixAlbedo(albedo, vWorld, snowCover);
    }

    // Compress pale neutral daytime orthophoto roofs/concrete at night so ground reads as crisp dark earth.
    if (uCity > 0.01) {
      float albChroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
      float paleGround = (1.0 - smoothstep(0.03, 0.14, albChroma)) * smoothstep(0.10, 0.34, photoLuma);
      albedo *= 1.0 - 0.40 * paleGround * uCity;
    }

    // Distance-gated low-altitude procedural micro-detail & analytical micro-normal perturbation
    // (ZERO fragment cost at cruise altitude >= 4.8 km; seamless periodic 2.2 m & 7.5 m octaves over 2,048 m).
    float waterMask = waterAlpha;
    float closeMicro = (1.0 - smoothstep(1400.0, 4800.0, vDist)) * (1.0 - waterMask);
    if (closeMicro > 0.001) {
      float fineAA = 1.0 - smoothstep(0.65, 2.4, groundFp);
      float medAA = 1.0 - smoothstep(2.4, 8.5, groundFp);
      float microEff = closeMicro * revealGain;

      // Exact integer periods over 2,048 m: 273 (~7.50 m) & 931 (~2.20 m) with analytical derivatives (2 taps vs 6).
      const mat2 ID2 = mat2(1.0, 0.0, 0.0, 1.0);
      vec3 dMed = medAA > 0.005 ? vnoiseDRotP(q * (273.0 / 2048.0) + vec2(3.7, 11.3), ID2, 273.0) : vec3(0.5, 0.0, 0.0);
      vec3 dFine = fineAA > 0.005 ? vnoiseDRotP(q * (931.0 / 2048.0) + vec2(17.1, 5.9), ID2, 931.0) : vec3(0.5, 0.0, 0.0);
      float hMed0 = dMed.x;
      float hFine0 = dFine.x;

      float greenish = max(green, smoothstep(0.012, 0.050, cleanPhoto.g - max(cleanPhoto.r, cleanPhoto.b * 0.96)));
      float woodMask = greenish > 0.22 ? smoothstep(0.22, 0.58, greenish) * (1.0 - snowCover * 0.85) : 0.0;
      float steepSlope = 1.0 - smoothstep(0.70, 0.86, geomN.y);
      float alpineBand = smoothstep(1200.0, 1850.0, vElev) * (1.0 - greenish * 0.72);
      float rockMask = clamp(max(steepSlope, alpineBand), 0.0, 1.0) * (1.0 - snowCover * 0.80);
      float urbanMask = photoNeutral
        * smoothstep(0.90, 0.97, geomN.y)
        * (1.0 - smoothstep(200.0, 260.0, vElev))
        * (1.0 - greenish)
        * (1.0 - shoreBand)
        * (1.0 - snowCover * 0.90);

      // 1. Woodland / parks / grass: dappled 2-8 m canopy clump albedo (+/-14%) + subtle warm sunlit crown highlights.
      if (woodMask > 0.005) {
        float canopyVar = ((hMed0 - 0.5) * 0.62 * medAA + (hFine0 - 0.5) * 0.38 * fineAA) * 2.0;
        albedo *= 1.0 + 0.14 * canopyVar * woodMask * microEff;
        float crownPeak = smoothstep(0.56, 0.88, hMed0 * 0.65 + hFine0 * 0.35) * medAA;
        float sunDay = smoothstep(0.0, 0.22, uSunDir.y);
        albedo = mix(albedo, albedo * vec3(1.14, 1.11, 0.90), crownPeak * woodMask * microEff * 0.52 * sunDay);
      }

      // 2. Urban pavement / concrete: fine aggregate micro-grain + faint 8 m paved block cadence.
      if (urbanMask > 0.005) {
        float aggGrain = ((hFine0 - 0.5) * 0.72 * fineAA + (hMed0 - 0.5) * 0.28 * medAA) * 2.0;
        vec2 paveCell = fract(q * (256.0 / 2048.0));
        vec2 paveEdge = min(paveCell, 1.0 - paveCell);
        float paveFw = max(groundFp / 8.0, 0.015);
        vec2 paveSeam = 1.0 - smoothstep(vec2(0.035) - paveFw, vec2(0.035) + paveFw, paveEdge);
        float paveCadence = max(paveSeam.x, paveSeam.y) * (1.0 - smoothstep(0.18, 0.36, paveFw));
        albedo *= 1.0 + (aggGrain * 0.075 - paveCadence * 0.045) * urbanMask * microEff;
      }

      // 3. Mountain rock / steep slopes: stratified stone/scree grain & cliff fracture detail.
      if (rockMask > 0.005) {
        float strata = (vnoiseP(vec2((q.x + q.y) * (273.0 / 2048.0), vElev * 0.085 + hMed0 * 1.4), 273.0) - 0.5) * 2.0 * medAA;
        float fracture = (1.0 - smoothstep(0.0, 0.22, abs(hFine0 - 0.5))) * fineAA;
        float scree = (hFine0 - 0.5) * 2.0 * fineAA;
        albedo *= 1.0 + (strata * 0.11 + scree * 0.09 - fracture * 0.13) * rockMask * microEff;
      }

      // 4. Coastal shore: fine sand/shingle grain along the shore transition band.
      if (shoreBand > 0.05) {
        float shoreGrain = ((hFine0 - 0.5) * 0.75 * fineAA + (hMed0 - 0.5) * 0.25 * medAA) * 2.0;
        float shoreWeight = shoreBand * (1.0 - isInland * 0.45) * (1.0 - snowCover * 0.85);
        albedo *= 1.0 + (shoreGrain * 0.12 - smoothstep(0.20, 0.50, waterAlpha) * 0.08) * shoreWeight * microEff;
      }

      // Analytical derivative micro-normal perturbation BEFORE diffuse/sun/sky/specular lighting (zero extra noise taps).
      vec2 gradMicro = dMed.yz * (0.58 * medAA * (273.0 / 2048.0) * 1.5)
                     + dFine.yz * (0.42 * fineAA * (931.0 / 2048.0) * 0.55);
      float dMicroX = -gradMicro.x * 2.4;
      float dMicroZ = -gradMicro.y * 2.4;
      float microBumpAmp = max(
        max(rockMask * 0.44, woodMask * 0.36),
        max(shoreBand * 0.16, mix(0.14 * (1.0 - snowCover * 0.72), 0.08, urbanMask))
      ) * revealGain;
      n = normalize(n + vec3(dMicroX, 0.0, dMicroZ) * microBumpAmp * closeMicro);
    }

    // Wave O: Mid-to-far (3–54 km) mountain ridge relief micro-shading (1 periodic tap + grazing Nyquist rolloff)
    float farRelief = smoothstep(2600.0, 8200.0, vDist)
      * (1.0 - smoothstep(32000.0, 56000.0, vDist))
      * (1.0 - smoothstep(45.0, 140.0, groundFp))
      * (1.0 - waterMask);
    if (farRelief > 0.005) {
      float ridgeWeight = clamp((1.0 - geomN.y) * 2.5 + smoothstep(160.0, 950.0, vElev) * 0.52, 0.0, 1.0)
        * (1.0 - snowCover * 0.55);
      if (ridgeWeight > 0.02) {
        const mat2 ID_FAR = mat2(1.0, 0.0, 0.0, 1.0);
        vec3 dFar = vnoiseDRotP(q * (14.0 / 2048.0) + vec2(6.3, 13.9), ID_FAR, 14.0);
        float reliefAmt = ridgeWeight * farRelief;
        albedo *= 1.0 + (dFar.x - 0.5) * 0.16 * reliefAmt;
        vec2 gFar = dFar.yz * (14.0 / 2048.0) * 18.0;
        n = normalize(n + vec3(-gFar.x, 0.0, -gFar.y) * (reliefAmt * 0.24));
      }
    }

    vec3 lit = shade(albedo, n, vWorld, sh);
    // Wave O: Subtle daytime rooftop/glass macro-specularity across distant metropolitan plains (3–32 km)
    if (metro > 0.12 && uCity < 0.85) {
      float metroSheen = smoothstep(2200.0, 7500.0, vDist)
        * (1.0 - smoothstep(20000.0, 34000.0, vDist))
        * smoothstep(0.12, 0.65, metro)
        * smoothstep(0.88, 0.97, geomN.y)
        * (1.0 - green)
        * (1.0 - waterMask)
        * (1.0 - snowCover)
        * (1.0 - uCity);
      if (metroSheen > 0.005) {
        vec3 vToCam = (cameraPosition - vWorld) / max(vDist, 1e-4);
        vec3 halfRaw = vToCam + uSunDir;
        float halfLen2 = dot(halfRaw, halfRaw);
        float glint = 0.0;
        if (halfLen2 > 1e-6) {
          float ndh = max(dot(n, halfRaw * inversesqrt(halfLen2)), 0.0);
          float ndh4 = ndh * ndh;
          ndh4 *= ndh4;
          glint = ndh4 * ndh4 * smoothstep(0.02, 0.26, uSunDir.y) * sh;
        }
        lit += (uHorizon * 0.048 + uSunLight * (glint * 0.14)) * metroSheen;
      }
    }
    lit *= 1.0 - 0.062 * voxelGridLine;
    if (snowCover > 0.005) {
      lit = applySnowShading(lit, n, vWorld, sh, snowCover);
      if (fujiProx > .70 && vElev > 1500. && uSunDir.y > -.02 && uSunDir.y < .26) {
        // Benifuji: exposed snow catches the first light while shadowed gullies stay blue.
        float rose = smoothstep(-.02, .025, uSunDir.y) * (1. - smoothstep(.09, .26, uSunDir.y));
        float exposure = smoothstep(-.09, .32, dot(n, uSunDir)) * mix(.52, 1., sh);
        vec3 peach = mix(vec3(1.,.42,.38), vec3(1.,.72,.50), smoothstep(.01,.21,uSunDir.y));
        vec3 glow = mix(vec3(.064,.118,.26), peach, exposure);
        lit = mix(lit, glow, rose * snowCover * smoothstep(.70,.94,fujiProx) * smoothstep(1500.,2200.,vElev) * .87);
      }
    }
    if (uWetness > 0.004) {
      lit = applySurfaceRainWeather(lit, dryAlbedo, n, vWorld, sh, snowCover);
    }

    // Nationwide organic urban & metropolitan night lights:
    // - 8-airport airfield exclusion mask (HND, NRT, CTS, SDJ, NGO, HIJ, FUK, OKA)
    // - Strictly gated to blue hour / night (zero artificial ground glow during sunlit sunset)
    // - Continuous photo-derived urban radiance + domain-warped boulevards + metro hubs (ZERO dot grids!)
    vec3 emit = vec3(0.0);
    float cityRamp = smoothstep(0.18, 0.66, uCity);
    if (cityRamp > 0.0) {
      float airportMask = vAirportMask;
      if (airportMask > 0.005) {
        float luma = photoLuma;
        float chroma = max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b));
        float neutral = 1.0 - smoothstep(0.026, 0.125, chroma);
        float oliveForest = smoothstep(-0.004, 0.016, rawPhoto.g - rawPhoto.b * 1.02) * (1.0 - smoothstep(0.11, 0.21, luma));
        float bareSoil = smoothstep(0.028, 0.090, rawPhoto.r - rawPhoto.b) * smoothstep(0.012, 0.052, rawPhoto.g - rawPhoto.b);
        float flatBasin = smoothstep(0.962, 0.992, geomN.y) * (1.0 - smoothstep(145.0, 290.0, vElev));
        float flatHighValley = smoothstep(0.985, 0.997, geomN.y) * (1.0 - smoothstep(420.0, 680.0, vElev)) * smoothstep(0.15, 0.30, luma);
        float flatUrban = max(flatBasin, flatHighValley);
        float photoUrban = (1.0 - green) * (1.0 - oliveForest * 0.88) * (1.0 - bareSoil * 0.72) * smoothstep(0.115, 0.28, luma) * (0.22 + 0.78 * neutral);
        float metroFill = (1.0 - green * 0.85) * (1.0 - oliveForest * 0.85) * metro * flatUrban * 0.26;
        float urban = clamp(max(photoUrban * flatUrban, metroFill), 0.0, 1.0) * (1.0 - waterAlpha) * airportMask;
        if (urban > 0.01) {
          float dist = vDist;
          // Photo-derived local road / urban roofline contrast (explicit LOD avoids non-uniform derivative issues).
          vec3 loPhoto = mix(fallbackRgb, textureLod(uBasePhoto, vUv, 2.5).rgb, uHasPhoto);
          float loLuma = dot(loPhoto, vec3(0.2126, 0.7152, 0.0722));
          float photoContrast = smoothstep(0.032, 0.17, abs(luma - loLuma)) * neutral * (1.0 - green);
          float brightCore = smoothstep(0.22, 0.50, luma) * neutral * (1.0 - green);

          // Continuous zero-dot periodic urban street radiance on mod(vGridXZ, 2048.0) (seamless, full float32 precision).
          vec3 organicLamps = evalStreetLampsPeriodic(
            q,
            gridDx,
            gridDy,
            2048.0,
            urban,
            clamp(photoContrast * 0.72 + brightCore * 0.45 + metro * 0.30, 0.0, 1.0)
          );

          // Organic domain-warped periodic Voronoi boulevards (winding urban arteries, zero orthogonal grid).
          vec2 pB = q * (6.0 / 2048.0);
          vec2 warpB = vec2(
            vnoiseP(pB * 2.0 + vec2(1.7, 3.1), 12.0),
            vnoiseP(pB * 2.0 + vec2(8.3, 2.4), 12.0)
          ) - 0.5;
          float edgeDist = voronoiEdgeP(pB + warpB * 0.78, 6.0);
          float districtMask = smoothstep(0.26, 0.72, vnoiseP(q * (4.0 / 2048.0) + 7.3, 4.0));
          float boulevard = exp(-pow(edgeDist / 0.068, 2.0)) * districtMask * (0.42 + 0.58 * photoUrban);
          float hub = smoothstep(0.42, 0.82, vnoiseP(q * (2.0 / 2048.0) + 2.1, 2.0));

          float metroBoost = 1.0 + 0.34 * min(metro, 1.2);
          float coolMix = clamp(boulevard * 0.30 + brightCore * 0.32 + metro * 0.16, 0.0, 1.0);
          vec3 warmCol = mix(vec3(1.0, 0.58, 0.24), vec3(1.0, 0.84, 0.62), coolMix);
          float gain = mix(0.062, 0.115, smoothstep(450.0, 4200.0, dist));
          float organicStructure = boulevard * 0.024
            + photoContrast * 0.020
            + brightCore * 0.008
            + hub * 0.006
            + metro * 0.006;
          float energy = (1.0 - exp(-organicStructure * urban * metroBoost * 2.4)) / 2.4;
          vec3 lampEmit = organicLamps * (gain * (0.72 + 0.55 * boulevard) * metroBoost);
          emit = (warmCol * energy + lampEmit) * cityRamp * cityLightShimmer(vWorld);
        }
      }
    }

    surfaceLit = lit;
    surfaceEmit = emit;
    }
    if (waterAlpha > 0.005) {
      vec3 seaCol = renderSea(vWorld, vGeoXZ, q, groundFp, isInland, waterAlpha, lat);
      surfaceLit = waterAlpha >= 0.995 ? seaCol : mix(surfaceLit, seaCol, waterAlpha);
      surfaceEmit *= (1.0 - waterAlpha);
      // Animated white coastline surf foam along the ocean shore transition band (0.08..0.65).
      float foamFade = (1.0 - smoothstep(3.5, 20.0, groundFp)) * (1.0 - isInland);
      if (shoreBand * foamFade > 0.005) {
        float surfWave = sin(waterAlpha * 18.0 - uTime * 2.1 + vnoiseP(q * (12.0 / 2048.0), 12.0) * 6.2831853);
        float foamN = vnoiseP(q * (64.0 / 2048.0) + vec2(uTime * 0.12, -uTime * 0.09), 64.0) * 0.65
                    + vnoiseP(q * (160.0 / 2048.0) - vec2(uTime * 0.18, uTime * 0.14), 160.0) * 0.35;
        float foamLace = smoothstep(0.32, 0.78, foamN + 0.22 * surfWave);
        float tropical = 1.0 - smoothstep(26.0, 32.0, lat);
        float foamAmt = clamp(shoreBand * foamLace * foamFade * mix(0.62, 0.88, tropical), 0.0, 0.88);
        vec3 foamLit = vec3(0.84, 0.88, 0.91) * (skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * sh);
        surfaceLit = mix(surfaceLit, foamLit, foamAmt);
        surfaceEmit *= (1.0 - foamAmt);
      }
    }
    gl_FragColor = vec4(fadeHorizon(applyValleyMistEmit(applyHaze(surfaceLit, surfaceEmit, vWorld), surfaceEmit, vWorld), vWorld), 1.0);
  }
`;
}

export const NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER = buildNationwideFragmentShader(true);
export const NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER = buildNationwideFragmentShader(false);

const ZOOM_LEVELS: readonly NationwideDemZoom[] = [14, 12, 10, 8];
const ZOOM_SCALES = [16384, 4096, 1024, 256] as const;
const MAX_MERCATOR_LAT = 85.05112878;
const MAX_CONCURRENT_UPGRADES_5M = 2;
const TELEPORT_SNAP_DIST_M = 30000;

function zoomToIndex(z: NationwideDemZoom): number {
  switch (z) {
    case 14: return 0;
    case 12: return 1;
    case 10: return 2;
    case 8: return 3;
  }
}

function tileNumKey(tx: number, ty: number): number {
  return ty * 65536 + tx;
}

function polygonOffsetForZoom(z: NationwideDemZoom): { factor: number; units: number } {
  switch (z) {
    case 14: return { factor: 0, units: 0 };
    case 12: return { factor: 1, units: 2 };
    case 10: return { factor: 2, units: 4 };
    case 8: return { factor: 3, units: 6 };
  }
}

function ringRadiusForZoom(z: NationwideDemZoom, horizonFarM: number): number {
  switch (z) {
    case 14: return Math.min(horizonFarM, 5000);
    case 12: return Math.min(horizonFarM, 20000);
    case 10: return Math.min(horizonFarM, 75000);
    case 8: return horizonFarM;
  }
}

function desiredWorkerCountForTier(tier: number): number {
  if (tier <= 1) return 1;
  const cores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : 8;
  return cores <= 4 ? 1 : 2;
}

function yieldPreloadFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function createSolidRedTex(value: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([value]), 1, 1, THREE.RedFormat);
  tex.unpackAlignment = 1;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createSolidRgbaTex(r: number, g: number, b: number, a: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.unpackAlignment = 1;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

interface ResidentTile {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  gridSegments: number;
  cpuHeights: Float32Array;
  waterMask128: Uint8Array;
  isOcean: boolean;
  hasWater: boolean;
  has5mUpgrade: boolean;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  uniforms: Record<string, THREE.IUniform>;
  polyOffset: { factor: number; units: number };
  earlyZMat: THREE.ShaderMaterial | null;
  maskedMat: THREE.ShaderMaterial | null;
  depthMat: THREE.ShaderMaterial | null;
  usesEarlyZ: boolean;
  childMask: number;
  aerialRgb: Uint8Array | null;
  photoTex: THREE.Texture | null;
  waterTex: THREE.DataTexture | null;
  geoBytes: number;
  texBytes: number;
  requestedTexPx: number;
  fromPreload: boolean;
  epoch: number;
  lastUsedFrame: number;
  lastDistM: number;
  inForwardCone: boolean;
  mountTimeSec: number;
  upgradeTimeSec: number;
}

interface PendingJob {
  id: number;
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  priority: number;
  preload: boolean;
  epoch: number;
  workerIdx: number;
  gridSegments: number;
  maxTexturePx: number;
  sxApprox: number;
  upgrade5m: boolean;
  waiters: Array<() => void>;
}

interface PendingUpgradeJob {
  id: number;
  key: string;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  workerIdx: number;
}

interface QueuedUpload {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  priority: number;
  preload: boolean;
  epoch: number;
  workerIdx: number;
  gridSegments: number;
  maxTexturePx: number;
  sxApprox: number;
  upgrade5m: boolean;
  reply: NationwideTileReply;
  waiters?: Array<() => void>;
}

interface PreloadSession {
  epoch: number;
  budget: NationwideQualityBudget;
  maxPreloadConc: number;
  maxTotalConc: number;
  queue: QuadtreeTileDescriptor[];
  inFlightKeys: Set<string>;
  pendingCommits: number;
  settled: boolean;
  signal?: AbortSignal;
  onSignalAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  resolve: () => void;
}

interface WorkerSlot {
  worker: Worker;
  inFlight: number;
}

export function createNationwideGround(
  env: SceneEnv,
  opts?: NationwideGroundOptions,
): NationwideGroundController {
  const group = new THREE.Group();
  group.name = 'nationwide-ground';

  const aniso = opts?.aniso ?? 4;
  const dummyPhotoTex = createSolidRgbaTex(40, 56, 36, 255);
  const oceanMaskTex = createSolidRedTex(255);
  const landMaskTex = createSolidRedTex(0);
  const dummyBoundaryTex = createSolidRedTex(0);

  const uNationwideFar = { value: effectiveHorizonFar(2, 300) };
  const uReflectPass = env.uReflectPass ?? { value: 0 };
  const uAlpineSnowLine = { value: -1.0 };
  const uKansaiMaskActive = { value: opts?.kansaiBox ? 1 : 0 };
  const uKansaiBox = {
    value: opts?.kansaiBox
      ? new THREE.Vector4(opts.kansaiBox[0], opts.kansaiBox[1], opts.kansaiBox[2], opts.kansaiBox[3])
      : new THREE.Vector4(0, 0, 0, 0),
  };
  const uBoundaryTex = { value: (opts?.boundaryTex ?? dummyBoundaryTex) as THREE.Texture };
  const uHasBoundaryTex = { value: opts?.boundaryTex ? 1 : 0 };
  const initialBBox = opts?.boundaryBox ?? opts?.kansaiBox;
  const uBoundaryBox = {
    value: initialBBox
      ? new THREE.Vector4(initialBBox[0], initialBBox[1], initialBBox[2], initialBBox[3])
      : new THREE.Vector4(0, 0, 1, 1),
  };

  const resident = new Map<string, ResidentTile>();
  const zoomMaps: [
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
  ] = [new Map(), new Map(), new Map(), new Map()];

  const pendingByKey = new Map<string, PendingJob>();
  const pendingById = new Map<number, PendingJob>();
  const pendingUpgradesByKey = new Map<string, PendingUpgradeJob>();
  const pendingUpgradesById = new Map<number, PendingUpgradeJob>();
  const MAX_NO_5M_DATA_KEYS = 512;
  const no5mDataKeys = new Set<string>();
  const failureTracker = createTileFailureTracker({ maxEntries: 1024 });
  const requestEpoch = createRegionRequestEpoch();
  const uploadQueue: QueuedUpload[] = [];
  const uploadKeys = new Set<string>();
  const preloadUploadQueue: QueuedUpload[] = [];
  let preloadDraining = false;
  let activePreload: PreloadSession | null = null;

  // 2-worker DEM pool (1 worker when tier <= 1 or hardwareConcurrency <= 4, up to 2 on mid/high hardware).
  const workerSlots: Array<WorkerSlot | null> = [];
  let workersUnsupported = false;
  let roundRobinCursor = 0;
  let nextJobId = 0;
  let frameCounter = 0;
  let disposed = false;
  const preparedRenderers = new WeakSet<THREE.WebGLRenderer>();
  let lastBudget: NationwideQualityBudget = nationwideBudgetForTier(2);
  let activeLimits: TileBudgetLimits = computeTileBudgetLimits(lastBudget.tier, lastBudget.maxTerrainTiles, 0);
  let lastOrigin: RenderOriginLike = { ox: 0, oz: 0, sx: 1, sy: 1 };
  let lastCamWx = Number.NaN;
  let lastCamWz = Number.NaN;
  let lastRegionWx = Number.NaN;
  let lastRegionWz = Number.NaN;
  let lastHorizonFarM = uNationwideFar.value;
  let visibilityDirty = false;
  let desiredKeys = new Set<string>();
  let abortedRequests = 0;
  let discardedLateResults = 0;
  let evictedTiles = 0;
  let drainedWorkerTrimmed = false;

  const handleWindowOnline = () => {
    if (!disposed) failureTracker.resetOnReconnect();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', handleWindowOnline);
  }

  function tileOverlapsKansaiMask(bounds: TileLocalBounds): boolean {
    if (uKansaiMaskActive.value <= 0.5) return false;
    const pad = 1.0;
    const kb = uKansaiBox.value;
    if (
      bounds.maxX >= kb.x - pad &&
      bounds.minX <= kb.z + pad &&
      bounds.maxZ >= kb.y - pad &&
      bounds.minZ <= kb.w + pad
    ) {
      return true;
    }
    if (uHasBoundaryTex.value > 0.5) {
      const bb = uBoundaryBox.value;
      if (
        bounds.maxX >= bb.x - pad &&
        bounds.minX <= bb.z + pad &&
        bounds.maxZ >= bb.y - pad &&
        bounds.minZ <= bb.w + pad
      ) {
        return true;
      }
    }
    return false;
  }

  function createTileUniforms(
    cx: number,
    cz: number,
    photoTex: THREE.Texture | null,
    boundWaterTex: THREE.Texture,
  ): Record<string, THREE.IUniform> {
    const gridPhaseX = ((cx % 2048) + 2048) % 2048;
    const gridPhaseZ = ((cz % 2048) + 2048) % 2048;
    return {
      ...env,
      uAurora: env.uAurora,
      uTileCenter: { value: new THREE.Vector2(cx, cz) },
      uTileGridPhase: { value: new THREE.Vector2(gridPhaseX, gridPhaseZ) },
      uBasePhoto: { value: photoTex ?? dummyPhotoTex },
      uHasPhoto: { value: photoTex ? 1 : 0 },
      uWaterMask: { value: boundWaterTex },
      uChildMask: { value: 0 },
      uBoundaryTex,
      uHasBoundaryTex,
      uKansaiMaskActive,
      uKansaiBox,
      uBoundaryBox,
      uNationwideFar,
      uAlpineSnowLine,
      uTileReveal: { value: 1.0 },
      uReflectPass,
    };
  }

  function buildTileShaderMaterial(
    uniforms: Record<string, THREE.IUniform>,
    polyOffset: { factor: number; units: number },
    earlyZ: boolean,
  ): THREE.ShaderMaterial {
    const material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: earlyZ
        ? NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER
        : NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
      polygonOffset: true,
      polygonOffsetFactor: polyOffset.factor,
      polygonOffsetUnits: polyOffset.units,
    });
    material.customProgramCacheKey = () =>
      earlyZ ? 'nationwide-ground-earlyz-v3' : 'nationwide-ground-masked-v3';
    return material;
  }

  function buildTileMaskedDepthMaterial(
    uniforms: Record<string, THREE.IUniform>,
  ): THREE.ShaderMaterial {
    const material = new THREE.ShaderMaterial({
      uniforms: { uChildMask: uniforms.uChildMask },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uChildMask;
        varying vec2 vUv;
        void main() {
          if (uChildMask > 0.5) {
            vec2 cq = clamp(floor(vUv * 4.0), vec2(0.0), vec2(3.0));
            float bitIdx = cq.y * 4.0 + cq.x;
            float pow2 = floor(exp2(bitIdx) + 0.5);
            float bitVal = mod(floor((uChildMask + 0.5) / pow2), 2.0);
            if (bitVal > 0.5) discard;
          }
          gl_FragColor = vec4(1.0);
        }
      `,
      side: THREE.FrontSide,
      colorWrite: false,
    });
    material.customProgramCacheKey = () => 'nationwide-ground-depth-masked-v1';
    return material;
  }

  function syncTileMaterial(tile: ResidentTile): void {
    const needsMasked =
      tile.childMask > 0 ||
      uReflectPass.value > 0.5 ||
      tileOverlapsKansaiMask(tile.bounds);
    if (needsMasked) {
      if (!tile.maskedMat) {
        tile.maskedMat = buildTileShaderMaterial(tile.uniforms, tile.polyOffset, false);
      }
      tile.usesEarlyZ = false;
      if (tile.mesh.material !== tile.maskedMat) {
        tile.mesh.material = tile.maskedMat;
      }
    } else {
      if (!tile.earlyZMat) {
        tile.earlyZMat = buildTileShaderMaterial(tile.uniforms, tile.polyOffset, true);
      }
      tile.usesEarlyZ = true;
      if (tile.mesh.material !== tile.earlyZMat) {
        tile.mesh.material = tile.earlyZMat;
      }
    }

    // Keep ocean-only tiles off the sun shadow map, and ensure any partially-covered
    // parent tile (z8/z10/z12) discards child-covered quadrants in the shadow pass so
    // coarse parent geometry never casts phantom shadows onto finer child tiles.
    if (tile.isOcean) {
      tile.mesh.layers.disable(SHADOW_LAYER);
      if (tile.mesh.userData.depthMaterial) delete tile.mesh.userData.depthMaterial;
    } else {
      tile.mesh.layers.enable(SHADOW_LAYER);
      if (tile.childMask > 0) {
        if (!tile.depthMat) {
          tile.depthMat = buildTileMaskedDepthMaterial(tile.uniforms);
        }
        tile.mesh.userData.depthMaterial = tile.depthMat;
      } else if (tile.mesh.userData.depthMaterial) {
        delete tile.mesh.userData.depthMaterial;
      }
    }
  }

  function syncAllTileMaterials(): void {
    for (const tile of resident.values()) {
      syncTileMaterial(tile);
    }
  }

  function spawnWorkerSlot(slotIdx: number): WorkerSlot | null {
    if (disposed || workersUnsupported) return null;
    if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
      workersUnsupported = true;
      return null;
    }
    try {
      const w = new Worker(new URL('./nationwide-dem.worker.ts', import.meta.url), { type: 'module' });
      const slot: WorkerSlot = { worker: w, inFlight: 0 };
      w.onmessage = ({ data }: MessageEvent<NationwideTileReply>) => handleWorkerReply(slotIdx, data);
      w.onerror = () => {
        w.terminate();
        if (workerSlots[slotIdx] === slot) {
          workerSlots[slotIdx] = null;
        }
        const now = performance.now();
        for (const job of Array.from(pendingById.values())) {
          if (job.workerIdx !== slotIdx) continue;
          pendingById.delete(job.id);
          pendingByKey.delete(job.key);
          failureTracker.record(job.key, 'transient', now);
          if (activePreload && job.epoch === activePreload.epoch) {
            activePreload.inFlightKeys.delete(job.key);
          }
          for (const waiter of job.waiters) waiter();
        }
        for (const up of Array.from(pendingUpgradesById.values())) {
          if (up.workerIdx !== slotIdx) continue;
          pendingUpgradesById.delete(up.id);
          pendingUpgradesByKey.delete(up.key);
        }
        pumpPreloadSession();
      };
      workerSlots[slotIdx] = slot;
      return slot;
    } catch {
      workersUnsupported = true;
      return null;
    }
  }

  function pickWorkerSlot(tier: number): { idx: number; slot: WorkerSlot } | null {
    if (disposed || workersUnsupported) return null;
    const poolSize = desiredWorkerCountForTier(tier);
    let bestIdx = -1;
    let bestLoad = Infinity;

    for (let offset = 0; offset < poolSize; offset++) {
      const idx = (roundRobinCursor + offset) % poolSize;
      let slot = workerSlots[idx] ?? null;
      if (!slot) {
        slot = spawnWorkerSlot(idx);
        if (!slot) continue;
      }
      if (slot.inFlight < bestLoad) {
        bestLoad = slot.inFlight;
        bestIdx = idx;
      }
    }

    if (bestIdx < 0) return null;
    roundRobinCursor = (bestIdx + 1) % poolSize;
    return { idx: bestIdx, slot: workerSlots[bestIdx]! };
  }

  function buildTileGeometry(
    reply: NationwideTileReply,
    bounds: TileLocalBounds,
  ): { geometry: THREE.BufferGeometry; geoBytes: number } {
    const geoBytes = estimateGeometryByteSize([
      reply.positions,
      reply.normals,
      reply.uvs,
      reply.indices,
    ]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(reply.positions!, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(reply.normals!, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(reply.uvs!, 2));
    geometry.setIndex(new THREE.BufferAttribute(reply.indices!, 1));

    const halfW = bounds.widthM * 0.5;
    const halfD = bounds.depthM * 0.5;
    const minY = reply.minY ?? -300;
    const maxY = reply.maxY ?? 4000;
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(-halfW, minY, -halfD),
      new THREE.Vector3(halfW, maxY, halfD),
    );
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    releaseGeometryOnUpload(geometry, { skipBounds: true });
    return { geometry, geoBytes };
  }

  function createWaterTexture(reply: NationwideTileReply): {
    waterTex: THREE.DataTexture | null;
    boundWaterTex: THREE.Texture;
    waterTexBytes: number;
  } {
    if (reply.isOcean) return { waterTex: null, boundWaterTex: oceanMaskTex, waterTexBytes: 0 };
    if (reply.hasWater === false) return { waterTex: null, boundWaterTex: landMaskTex, waterTexBytes: 0 };
    const waterTex = new THREE.DataTexture(reply.waterMask128!, 128, 128, THREE.RedFormat);
    waterTex.unpackAlignment = 1;
    waterTex.flipY = false;
    waterTex.minFilter = THREE.LinearFilter;
    waterTex.magFilter = THREE.LinearFilter;
    waterTex.wrapS = THREE.ClampToEdgeWrapping;
    waterTex.wrapT = THREE.ClampToEdgeWrapping;
    waterTex.generateMipmaps = false;
    waterTex.needsUpdate = true;
    return {
      waterTex,
      boundWaterTex: waterTex,
      waterTexBytes: estimateTextureByteSize(128, 128, 1, false),
    };
  }

  function cancelUpgradeJob(up: PendingUpgradeJob): void {
    pendingUpgradesById.delete(up.id);
    pendingUpgradesByKey.delete(up.key);
    const slot = workerSlots[up.workerIdx];
    if (slot) {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
      slot.worker.postMessage({ type: 'cancel', id: up.id } satisfies NationwideWorkerRequest);
    }
  }

  function disposeTile(tile: ResidentTile, countAsEviction = false): void {
    const pendingUp = pendingUpgradesByKey.get(tile.key);
    if (pendingUp) cancelUpgradeJob(pendingUp);
    group.remove(tile.mesh);
    tile.mesh.geometry.dispose();
    tile.aerialRgb = null;
    tile.photoTex?.dispose();
    tile.waterTex?.dispose();
    tile.earlyZMat?.dispose();
    tile.maskedMat?.dispose();
    tile.depthMat?.dispose();
    tile.earlyZMat = null;
    tile.maskedMat = null;
    tile.depthMat = null;
    resident.delete(tile.key);
    zoomMaps[zoomToIndex(tile.z)].delete(tileNumKey(tile.tx, tile.ty));
    visibilityDirty = true;
    if (countAsEviction) evictedTiles++;
  }

  function recordNo5mDataKey(key: string): void {
    if (no5mDataKeys.has(key)) return;
    if (no5mDataKeys.size >= MAX_NO_5M_DATA_KEYS) {
      const oldest = no5mDataKeys.values().next().value;
      if (oldest !== undefined) no5mDataKeys.delete(oldest);
    }
    no5mDataKeys.add(key);
  }

  function scheduleUpgrade5m(
    tile: ResidentTile,
    workerIdx: number,
    gridSegments: number,
    sxApprox: number,
  ): void {
    if (
      disposed ||
      tile.z !== 14 ||
      tile.isOcean ||
      tile.has5mUpgrade ||
      no5mDataKeys.has(tile.key) ||
      pendingUpgradesByKey.has(tile.key) ||
      pendingUpgradesByKey.size >= MAX_CONCURRENT_UPGRADES_5M
    ) {
      return;
    }
    const slot = workerSlots[workerIdx];
    if (!slot) return;
    const id = ++nextJobId;
    const up: PendingUpgradeJob = {
      id,
      key: tile.key,
      tx: tile.tx,
      ty: tile.ty,
      bounds: tile.bounds,
      workerIdx,
    };
    pendingUpgradesById.set(id, up);
    pendingUpgradesByKey.set(tile.key, up);
    slot.inFlight++;
    slot.worker.postMessage({
      type: 'upgrade5m',
      id,
      z: 14,
      tx: tile.tx,
      ty: tile.ty,
      gridSegments,
      sxApprox,
      cacheLimit: lastBudget.workerCacheLimit,
    } satisfies NationwideWorkerRequest);
  }

  function applyUpgrade5mInPlace(up: PendingUpgradeJob, reply: NationwideTileReply): void {
    if (
      disposed ||
      !reply.upgraded ||
      !reply.positions ||
      !reply.normals ||
      !reply.uvs ||
      !reply.indices ||
      !reply.cpuHeights ||
      !reply.waterMask128
    ) {
      return;
    }
    const tile = resident.get(up.key);
    if (!tile) return;

    const { geometry: nextGeo, geoBytes } = buildTileGeometry(reply, tile.bounds);
    const prevGeo = tile.mesh.geometry;
    tile.mesh.geometry = nextGeo;
    prevGeo.dispose();

    const prevWaterTex = tile.waterTex;
    const prevWaterBytes = prevWaterTex ? estimateTextureByteSize(128, 128, 1, false) : 0;
    const { waterTex, boundWaterTex, waterTexBytes } = createWaterTexture(reply);
    tile.waterTex = waterTex;
    tile.uniforms.uWaterMask.value = boundWaterTex;
    prevWaterTex?.dispose();

    tile.geoBytes = geoBytes;
    tile.texBytes = Math.max(0, tile.texBytes - prevWaterBytes) + waterTexBytes;
    tile.cpuHeights = reply.cpuHeights;
    tile.waterMask128 = reply.waterMask128;
    tile.gridSegments = reply.gridSegments ?? tile.gridSegments;
    tile.isOcean = Boolean(reply.isOcean);
    tile.hasWater = Boolean(reply.isOcean || reply.hasWater !== false);
    tile.has5mUpgrade = true;
    tile.upgradeTimeSec = performance.now() * 0.001;
    if (tile.earlyZMat) tile.earlyZMat.uniformsNeedUpdate = true;
    if (tile.maskedMat) tile.maskedMat.uniformsNeedUpdate = true;
    no5mDataKeys.delete(up.key);
  }

  function computeTileDistM(bounds: TileLocalBounds, refWx: number, refWz: number): number {
    if (!Number.isFinite(refWx) || !Number.isFinite(refWz)) return 0;
    const dx = Math.max(bounds.minX - refWx, 0, refWx - bounds.maxX);
    const dz = Math.max(bounds.minZ - refWz, 0, refWz - bounds.maxZ);
    return Math.hypot(dx, dz);
  }

  function evictionRank(tile: ResidentTile): number {
    const isUnderfoot = tile.lastDistM === 0;
    const isDesired = desiredKeys.has(tile.key);
    const isStalePreload = tile.fromPreload && !isDesired && tile.epoch < requestEpoch.current;
    const isCoarseParent = tile.z <= 10 || (tile.z < 14 && tile.childMask !== 0xffff);
    if (isUnderfoot) return 6;
    if (isStalePreload) return 0;
    if (!isDesired && !tile.inForwardCone && tile.z === 14) return 1;
    if (!isDesired && !isCoarseParent) return 2;
    if (!isDesired && isCoarseParent) return 3;
    if (isDesired && !tile.inForwardCone && tile.z === 14) return 4;
    if (isDesired && !isCoarseParent) return 4.5;
    return 5;
  }

  function enforceHardCeiling(hardCap: number): void {
    const cap = Math.max(0, Math.floor(hardCap));
    if (cap === 0) {
      for (const tile of Array.from(resident.values())) {
        disposeTile(tile, true);
      }
      return;
    }
    if (resident.size <= cap) return;
    const candidates = Array.from(resident.values());
    candidates.sort((a, b) => {
      const ra = evictionRank(a);
      const rb = evictionRank(b);
      if (ra !== rb) return ra - rb;
      const aCone = a.inForwardCone ? 1 : 0;
      const bCone = b.inForwardCone ? 1 : 0;
      if (aCone !== bCone) return aCone - bCone;
      if (a.z !== b.z) return b.z - a.z;
      if (a.lastDistM !== b.lastDistM) return b.lastDistM - a.lastDistM;
      return a.lastUsedFrame - b.lastUsedFrame;
    });
    const excess = resident.size - cap;
    for (let i = 0; i < excess && i < candidates.length; i++) {
      disposeTile(candidates[i], true);
    }
  }

  const thumbSize = 64;
  let thumbCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
  function captureAerialRgb(bitmap: ImageBitmap): Uint8Array | null {
    try {
      const n = thumbSize;
      if (!thumbCtx) {
        if (typeof OffscreenCanvas !== 'undefined') {
          thumbCtx = new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true });
        } else if (typeof document !== 'undefined') {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = n;
          thumbCtx = canvas.getContext('2d', { willReadFrequently: true });
        }
      }
      if (!thumbCtx) return null;
      thumbCtx.clearRect(0, 0, n, n);
      thumbCtx.drawImage(bitmap, 0, 0, n, n);
      const rgba = thumbCtx.getImageData(0, 0, n, n).data;
      const rgb = new Uint8Array(n * n * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4) {
        rgb[j++] = rgba[i];
        rgb[j++] = rgba[i + 1];
        rgb[j++] = rgba[i + 2];
      }
      return rgb;
    } catch {
      // Readback may be unavailable on a restricted canvas. Keep the original GPU image.
      thumbCtx = null;
      return null;
    }
  }

  function sampleAerialRgb(wx: number, wz: number, out: [number, number, number]): boolean {
    const found = findCoveringTile(wx, wz);
    if (!found || found.tile.z !== 14 || !found.tile.aerialRgb) return false;
    const { tile, fy0, n, ty } = found;
    const u = Math.max(0, Math.min(0.999999, (wx - tile.bounds.minX) / tile.bounds.widthM));
    const v = Math.max(0, Math.min(0.999999, fy0 * n - ty));
    if (tile.waterMask128[Math.floor(v * 128) * 128 + Math.floor(u * 128)] >= 128) return false;
    const i = (Math.floor(v * thumbSize) * thumbSize + Math.floor(u * thumbSize)) * 3;
    const rgb = found.tile.aerialRgb;
    for (let c = 0; c < 3; c++) {
      const s = rgb[i + c] / 255;
      out[c] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }
    return true;
  }

  function commitUpload(item: QueuedUpload): void {
    const { reply, key, z, tx, ty, bounds } = item;
    if (
      disposed ||
      !requestEpoch.isCurrent(item.epoch) ||
      activeLimits.hardMaxTiles <= 0 ||
      !reply.positions ||
      !reply.normals ||
      !reply.uvs ||
      !reply.indices ||
      !reply.cpuHeights ||
      !reply.waterMask128
    ) {
      reply.photoBitmap?.close();
      if (!disposed) discardedLateResults++;
      return;
    }

    const existing = resident.get(key);
    if (existing) disposeTile(existing, false);

    const { geometry, geoBytes } = buildTileGeometry(reply, bounds);

    let photoTex: THREE.Texture | null = null;
    let photoTexBytes = 0;
    if (reply.photoBitmap) {
      const bm = reply.photoBitmap;
      const bmW = typeof bm.width === 'number' && bm.width > 0 ? bm.width : item.maxTexturePx;
      const bmH = typeof bm.height === 'number' && bm.height > 0 ? bm.height : item.maxTexturePx;
      photoTexBytes = estimateTextureByteSize(bmW, bmH, 4, true);
      photoTex = new THREE.Texture(bm);
      photoTex.flipY = false;
      photoTex.colorSpace = THREE.SRGBColorSpace;
      photoTex.anisotropy = aniso;
      photoTex.wrapS = THREE.ClampToEdgeWrapping;
      photoTex.wrapT = THREE.ClampToEdgeWrapping;
      photoTex.generateMipmaps = true;
      photoTex.minFilter = THREE.LinearMipmapLinearFilter;
      photoTex.magFilter = THREE.LinearFilter;
      photoTex.needsUpdate = true;
      photoTex.addEventListener('dispose', () => bm.close());
    }

    const isOcean = Boolean(reply.isOcean);
    const hasWater = Boolean(isOcean || reply.hasWater !== false);
    const { waterTex, boundWaterTex, waterTexBytes } = createWaterTexture(reply);
    const aerialRgb = z === 14 && reply.photoBitmap && !isOcean ? captureAerialRgb(reply.photoBitmap) : null;
    // Budget one upload per tile for the mipmapped photo. Mixed land tiles also
    // carry a tiny 16 KiB, non-mipmapped mask, which Three binds at first use.
    const texture = photoTex ?? waterTex;
    if (texture) opts?.renderer?.initTexture(texture);
    const polyOffset = polygonOffsetForZoom(z);
    const uniforms = createTileUniforms(bounds.cx, bounds.cz, photoTex, boundWaterTex);
    const initialNeedsMasked = uReflectPass.value > 0.5 || tileOverlapsKansaiMask(bounds);
    const initialMat = buildTileShaderMaterial(uniforms, polyOffset, !initialNeedsMasked);

    const mesh = new THREE.Mesh(geometry, initialMat);
    mesh.name = `nationwide-tile-${key}`;
    if (!isOcean) mesh.layers.enable(SHADOW_LAYER);
    mesh.matrixAutoUpdate = false;
    mesh.position.set(bounds.cx - lastOrigin.ox, 0, bounds.cz - lastOrigin.oz);
    mesh.updateMatrix();
    group.add(mesh);

    const tile: ResidentTile = {
      key,
      z,
      tx,
      ty,
      bounds,
      gridSegments: reply.gridSegments ?? 32,
      cpuHeights: reply.cpuHeights,
      waterMask128: reply.waterMask128,
      isOcean,
      hasWater,
      has5mUpgrade: false,
      mesh,
      uniforms,
      polyOffset,
      earlyZMat: initialNeedsMasked ? null : initialMat,
      maskedMat: initialNeedsMasked ? initialMat : null,
      depthMat: null,
      usesEarlyZ: !initialNeedsMasked,
      childMask: 0,
      aerialRgb,
      photoTex,
      waterTex,
      geoBytes,
      texBytes: photoTexBytes + waterTexBytes,
      requestedTexPx: item.maxTexturePx,
      fromPreload: item.preload,
      epoch: item.epoch,
      lastUsedFrame: frameCounter,
      lastDistM: computeTileDistM(bounds, lastRegionWx, lastRegionWz),
      inForwardCone: true,
      mountTimeSec: z > 8 ? performance.now() * 0.001 : -Infinity,
      upgradeTimeSec: -Infinity,
    };
    mesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, material) => {
      const activeStart = Math.max(tile.mountTimeSec, tile.upgradeTimeSec);
      if (activeStart === -Infinity) return;
      const shaderMat = material as THREE.ShaderMaterial | undefined;
      if (!shaderMat?.uniforms?.uTileReveal) return;
      const nowSec = performance.now() * 0.001;
      const reveal = computeTileReveal(nowSec, activeStart);
      shaderMat.uniforms.uTileReveal.value = reveal;
      shaderMat.uniformsNeedUpdate = true;
      if (reveal >= 1) {
        tile.mountTimeSec = -Infinity;
        tile.upgradeTimeSec = -Infinity;
      }
    };
    mesh.onAfterRender = (_renderer, _scene, _camera, _geometry, material) => {
      const shaderMat = material as THREE.ShaderMaterial | undefined;
      if (shaderMat?.uniforms?.uTileReveal && shaderMat.uniforms.uTileReveal.value !== 1.0) {
        shaderMat.uniforms.uTileReveal.value = 1.0;
        shaderMat.uniformsNeedUpdate = true;
      }
    };
    resident.set(key, tile);
    zoomMaps[zoomToIndex(z)].set(tileNumKey(tx, ty), tile);
    failureTracker.clearKey(key);
    visibilityDirty = true;

    if (resident.size > activeLimits.hardMaxTiles) {
      enforceHardCeiling(activeLimits.hardMaxTiles);
    }

    // Schedule non-blocking 5 m LiDAR DEM follow-up upgrade for close z14 land tiles.
    if (item.upgrade5m && z === 14 && !isOcean && resident.has(key)) {
      scheduleUpgrade5m(tile, item.workerIdx, item.gridSegments, item.sxApprox);
    }
  }

  function finishPreloadSession(session: PreloadSession, abortInFlight: boolean): void {
    if (session.settled) return;
    session.settled = true;
    if (session.timer !== undefined) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (session.signal && session.onSignalAbort) {
      session.signal.removeEventListener('abort', session.onSignalAbort);
      session.onSignalAbort = undefined;
    }
    session.queue.length = 0;

    if (abortInFlight) {
      for (const job of Array.from(pendingById.values())) {
        if (job.epoch === session.epoch && job.preload) {
          cancelPendingJob(job);
        }
      }
      for (let i = preloadUploadQueue.length - 1; i >= 0; i--) {
        const item = preloadUploadQueue[i];
        if (item.epoch === session.epoch) {
          preloadUploadQueue.splice(i, 1);
          item.reply.photoBitmap?.close();
          discardedLateResults++;
          if (item.waiters) {
            for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
          }
        }
      }
      session.inFlightKeys.clear();
      session.pendingCommits = 0;
    } else {
      for (const job of Array.from(pendingById.values())) {
        if (job.epoch === session.epoch && job.preload) {
          job.preload = false;
        }
      }
    }

    if (activePreload === session) {
      activePreload = null;
    }
    if (!disposed && visibilityDirty) updateQuadtreeVisibility();
    session.resolve();
  }

  function maybeCompletePreloadSession(session: PreloadSession | null): void {
    if (!session || session.settled) return;
    if (
      session.queue.length === 0 &&
      session.inFlightKeys.size === 0 &&
      session.pendingCommits <= 0
    ) {
      finishPreloadSession(session, false);
    }
  }

  function pumpPreloadSession(): void {
    const session = activePreload;
    if (!session || session.settled || disposed) return;
    if (!requestEpoch.isCurrent(session.epoch) || session.signal?.aborted) {
      finishPreloadSession(session, true);
      return;
    }

    const nowMs = performance.now();
    while (
      session.queue.length > 0 &&
      session.inFlightKeys.size < session.maxPreloadConc &&
      pendingByKey.size < session.maxTotalConc
    ) {
      const desc = session.queue.shift()!;
      if (resident.has(desc.key) || uploadKeys.has(desc.key)) continue;
      if (!failureTracker.canAttempt(desc.key, nowMs)) continue;
      const existing = pendingByKey.get(desc.key);
      if (existing) {
        if (existing.epoch === session.epoch) {
          existing.preload = true;
          session.inFlightKeys.add(desc.key);
        }
        continue;
      }
      const job = dispatchTileFetch(desc, session.budget, false, true, session.epoch);
      if (!job) break;
      session.inFlightKeys.add(desc.key);
    }

    maybeCompletePreloadSession(session);
  }

  function schedulePreloadDrain(): void {
    if (preloadDraining || disposed) return;
    preloadDraining = true;
    void (async () => {
      try {
        while (!disposed && preloadUploadQueue.length > 0) {
          // Also pace isolated worker replies that arrive in separate tasks within one RAF.
          if (opts?.renderer) await yieldPreloadFrame();
          const chunkBudget = 2;
          let committed = 0;
          while (!disposed && preloadUploadQueue.length > 0 && committed < chunkBudget) {
            const next = preloadUploadQueue.shift()!;
            commitUpload(next);
            if (activePreload && next.epoch === activePreload.epoch) {
              activePreload.pendingCommits = Math.max(0, activePreload.pendingCommits - 1);
            }
            if (next.waiters) {
              for (let i = 0; i < next.waiters.length; i++) next.waiters[i]();
            }
            committed++;
          }
          if (!disposed && visibilityDirty) updateQuadtreeVisibility();
          maybeCompletePreloadSession(activePreload);
          if (!opts?.renderer && !disposed && preloadUploadQueue.length > 0) {
            await yieldPreloadFrame();
          }
        }
      } finally {
        preloadDraining = false;
        maybeCompletePreloadSession(activePreload);
        if (!disposed && preloadUploadQueue.length > 0) schedulePreloadDrain();
      }
    })();
  }

  function handleWorkerReply(slotIdx: number, reply: NationwideTileReply): void {
    const slot = workerSlots[slotIdx];
    if (slot) slot.inFlight = Math.max(0, slot.inFlight - 1);

    if (reply.isUpgrade) {
      const up = pendingUpgradesById.get(reply.id);
      if (!up) return;
      pendingUpgradesById.delete(reply.id);
      pendingUpgradesByKey.delete(up.key);
      if (!disposed && !reply.aborted) {
        if (reply.upgraded) {
          applyUpgrade5mInPlace(up, reply);
        } else if (reply.upgraded === false) {
          recordNo5mDataKey(up.key);
        }
      }
      return;
    }

    const job = pendingById.get(reply.id);
    if (!job) {
      reply.photoBitmap?.close();
      if (!disposed && !reply.aborted) discardedLateResults++;
      return;
    }
    pendingById.delete(reply.id);
    if (pendingByKey.get(job.key) === job) pendingByKey.delete(job.key);

    const sessionForJob = activePreload && activePreload.epoch === job.epoch ? activePreload : null;
    if (sessionForJob) {
      sessionForJob.inFlightKeys.delete(job.key);
    }

    if (disposed || reply.aborted) {
      reply.photoBitmap?.close();
      for (const w of job.waiters) w();
      pumpPreloadSession();
      return;
    }

    if (!requestEpoch.isCurrent(job.epoch) || activeLimits.hardMaxTiles <= 0) {
      reply.photoBitmap?.close();
      discardedLateResults++;
      for (const w of job.waiters) w();
      pumpPreloadSession();
      return;
    }

    if (reply.error || !reply.positions) {
      reply.photoBitmap?.close();
      const kind = classifyTileError(reply.error ?? 'empty');
      failureTracker.record(job.key, kind, performance.now());
      for (const w of job.waiters) w();
      pumpPreloadSession();
      return;
    }

    const item: QueuedUpload = {
      key: job.key,
      z: job.z,
      tx: job.tx,
      ty: job.ty,
      bounds: job.bounds,
      priority: job.priority,
      preload: job.preload,
      epoch: job.epoch,
      workerIdx: job.workerIdx,
      gridSegments: job.gridSegments,
      maxTexturePx: job.maxTexturePx,
      sxApprox: job.sxApprox,
      upgrade5m: job.upgrade5m,
      reply,
    };

    if (job.preload) {
      // Frame-pace preload GPU uploads in small chunks so cached bursts never dump 24 512px textures in 1 frame.
      item.waiters = job.waiters;
      if (sessionForJob) sessionForJob.pendingCommits++;
      preloadUploadQueue.push(item);
      schedulePreloadDrain();
      pumpPreloadSession();
    } else {
      uploadQueue.push(item);
      uploadKeys.add(job.key);
      for (const w of job.waiters) w();
      pumpPreloadSession();
    }
  }

  function isTileResidentReady(tile: ResidentTile | undefined): boolean {
    return tile !== undefined && tile.mesh.parent === group;
  }

  function isCoveredByChildren(z: NationwideDemZoom, tx: number, ty: number): boolean {
    if (z === 14) return false;
    const childZ = (z + 2) as NationwideDemZoom;
    const childMap = zoomMaps[zoomToIndex(childZ)];
    if (childMap.size === 0 && childZ === 14) return false;

    const baseX = tx * 4;
    const baseY = ty * 4;
    let inJapanCount = 0;
    for (let dy = 0; dy < 4; dy++) {
      const cy = baseY + dy;
      for (let dx = 0; dx < 4; dx++) {
        const cx = baseX + dx;
        if (!isTileInJapan(childZ, cx, cy)) continue;
        inJapanCount++;
        const child = childMap.get(tileNumKey(cx, cy));
        if (!isTileResidentReady(child) && !isCoveredByChildren(childZ, cx, cy)) {
          return false;
        }
      }
    }
    return inJapanCount > 0;
  }

  function updateQuadtreeVisibility(): void {
    visibilityDirty = false;
    for (const tile of resident.values()) {
      if (tile.z === 14) {
        tile.childMask = 0;
        tile.uniforms.uChildMask.value = 0;
        tile.mesh.visible = true;
        syncTileMaterial(tile);
        continue;
      }
      const childZ = (tile.z + 2) as NationwideDemZoom;
      const childMap = zoomMaps[zoomToIndex(childZ)];
      const baseX = tile.tx * 4;
      const baseY = tile.ty * 4;
      let mask = 0;
      let inJapanCount = 0;
      let coveredInJapanCount = 0;
      for (let dy = 0; dy < 4; dy++) {
        const cy = baseY + dy;
        for (let dx = 0; dx < 4; dx++) {
          const cx = baseX + dx;
          const child = childMap.get(tileNumKey(cx, cy));
          const covered = isTileResidentReady(child) || isCoveredByChildren(childZ, cx, cy);
          if (covered) {
            mask |= 1 << (dy * 4 + dx);
          }
          if (isTileInJapan(childZ, cx, cy)) {
            inJapanCount++;
            if (covered) coveredInJapanCount++;
          }
        }
      }
      tile.childMask = mask;
      tile.uniforms.uChildMask.value = mask;
      tile.mesh.visible = !(inJapanCount > 0 && coveredInJapanCount === inJapanCount);
      syncTileMaterial(tile);
    }
  }

  function rebaseAllTiles(ox: number, oz: number): void {
    for (const tile of resident.values()) {
      tile.mesh.position.set(tile.bounds.cx - ox, 0, tile.bounds.cz - oz);
      tile.mesh.updateMatrix();
    }
  }

  function cancelPendingJob(job: PendingJob): void {
    pendingById.delete(job.id);
    if (pendingByKey.get(job.key) === job) pendingByKey.delete(job.key);
    abortedRequests++;
    const slot = workerSlots[job.workerIdx];
    if (slot) {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
      slot.worker.postMessage({ type: 'cancel', id: job.id } satisfies NationwideWorkerRequest);
    }
    for (const w of job.waiters) w();
  }

  function abortOlderEpochWork(): void {
    const curEpoch = requestEpoch.current;
    if (activePreload && activePreload.epoch < curEpoch) {
      finishPreloadSession(activePreload, true);
    }
    for (const job of Array.from(pendingById.values())) {
      if (job.epoch < curEpoch) {
        cancelPendingJob(job);
      }
    }
    for (let i = uploadQueue.length - 1; i >= 0; i--) {
      if (uploadQueue[i].epoch < curEpoch) {
        const item = uploadQueue.splice(i, 1)[0];
        uploadKeys.delete(item.key);
        item.reply.photoBitmap?.close();
        discardedLateResults++;
      }
    }
    for (let i = preloadUploadQueue.length - 1; i >= 0; i--) {
      if (preloadUploadQueue[i].epoch < curEpoch) {
        const item = preloadUploadQueue.splice(i, 1)[0];
        item.reply.photoBitmap?.close();
        discardedLateResults++;
        if (item.waiters) {
          for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
        }
      }
    }
  }

  function dispatchTileFetch(
    desc: QuadtreeTileDescriptor,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    preload: boolean,
    epoch = requestEpoch.current,
    camY = 500,
  ): PendingJob | null {
    const existing = pendingByKey.get(desc.key);
    if (existing) {
      if (preload && existing.epoch === epoch) existing.preload = true;
      return existing;
    }

    const picked = pickWorkerSlot(budget.tier);
    if (!picked) return null;

    const id = ++nextJobId;
    const midLat = ORIGIN.lat - desc.bounds.cz / M_PER_DEG_LAT;
    const sxApprox = approxSxForLat(midLat);
    const gridSegments = desc.z === 14 ? budget.closeGridSegments : budget.gridSegments;
    const keepCrispLowAltZ14 =
      fastFlight &&
      Number.isFinite(camY) &&
      camY < LOW_ALT_CRISP_MAX_Y_M &&
      budget.maxTexturePx >= 512 &&
      desc.z === 14 &&
      desc.inForwardCone;
    const maxTexturePx = fastFlight && !keepCrispLowAltZ14 ? 256 : budget.maxTexturePx;
    const upgrade5m = desc.z === 14 && !fastFlight && !preload && budget.tier >= 2;

    const job: PendingJob = {
      id,
      key: desc.key,
      z: desc.z,
      tx: desc.tx,
      ty: desc.ty,
      bounds: desc.bounds,
      priority: desc.score,
      preload,
      epoch,
      workerIdx: picked.idx,
      gridSegments,
      maxTexturePx,
      sxApprox,
      upgrade5m,
      waiters: [],
    };
    pendingByKey.set(desc.key, job);
    pendingById.set(id, job);
    picked.slot.inFlight++;

    picked.slot.worker.postMessage({
      type: 'tile',
      id,
      z: desc.z,
      tx: desc.tx,
      ty: desc.ty,
      gridSegments,
      maxTexturePx,
      sxApprox,
      upgrade5m,
      cacheLimit: budget.workerCacheLimit,
    } satisfies NationwideWorkerRequest);

    return job;
  }

  function evictStaleTiles(
    camWx: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    horizonFarM: number,
    hardMaxTerrainTiles: number,
  ): void {
    const cap = hardMaxTerrainTiles <= 0 ? 0 : hardMaxTerrainTiles;
    if (cap === 0) {
      for (const tile of Array.from(resident.values())) {
        disposeTile(tile, true);
      }
      return;
    }

    const fwdLen = Math.hypot(fwdX, fwdZ);
    const hasFwd = fwdLen > 1e-4;
    const nx = hasFwd ? fwdX / fwdLen : 0;
    const nz = hasFwd ? fwdZ / fwdLen : -1;

    // Step 1: Refresh distances/cone status & evict tiles beyond 1.25x hysteresis radius.
    const toEvict: ResidentTile[] = [];
    for (const tile of resident.values()) {
      const b = tile.bounds;
      const dx = Math.max(b.minX - camWx, 0, camWx - b.maxX);
      const dz = Math.max(b.minZ - camWz, 0, camWz - b.maxZ);
      const distM = Math.hypot(dx, dz);
      tile.lastDistM = distM;
      if (distM === 0 || !hasFwd) {
        tile.inForwardCone = true;
      } else {
        const toCx = b.cx - camWx;
        const toCz = b.cz - camWz;
        const cLen = Math.hypot(toCx, toCz);
        tile.inForwardCone = cLen <= 1 || (toCx * nx + toCz * nz) / cLen > 0.1;
      }

      const desired = desiredKeys.has(tile.key);
      if (desired) {
        tile.lastUsedFrame = frameCounter;
      } else if (tile.fromPreload && requestEpoch.isCurrent(tile.epoch)) {
        // Protect tiles preloaded for the current navigation epoch until arrival or a new epoch.
        tile.lastUsedFrame = frameCounter;
      } else {
        const unloadDist = ringRadiusForZoom(tile.z, horizonFarM) * 1.25;
        if (distM > unloadDist) {
          toEvict.push(tile);
        }
      }
    }
    for (let i = 0; i < toEvict.length; i++) {
      disposeTile(toEvict[i], true);
    }

    // Step 2: Enforce strict tier hard cap with eviction priority:
    // (1) stale/superseded preloads, (2) behind-camera z14, (3) distant high-res, protecting coarse parents & underfoot ground.
    enforceHardCeiling(cap);
  }

  function findCoveringTile(wx: number, wz: number): { tile: ResidentTile; fy0: number; n: number; ty: number } | null {
    if (!Number.isFinite(wx) || !Number.isFinite(wz)) return null;
    const lat = ORIGIN.lat - wz / M_PER_DEG_LAT;
    const lon = ORIGIN.lon + wx / M_PER_DEG_LON;
    const clampedLat = lat < -MAX_MERCATOR_LAT ? -MAX_MERCATOR_LAT : lat > MAX_MERCATOR_LAT ? MAX_MERCATOR_LAT : lat;
    const rad = (clampedLat * Math.PI) / 180;
    const fx0 = (lon + 180) / 360;
    const fy0 = (1 - Math.asinh(Math.tan(rad)) / Math.PI) * 0.5;

    for (let zi = 0; zi < 4; zi++) {
      const map = zoomMaps[zi];
      if (map.size === 0) continue;
      const n = ZOOM_SCALES[zi];
      let tx = Math.floor(fx0 * n);
      let ty = Math.floor(fy0 * n);
      if (tx < 0) tx = 0;
      else if (tx >= n) tx = n - 1;
      if (ty < 0) ty = 0;
      else if (ty >= n) ty = n - 1;
      const tile = map.get(tileNumKey(tx, ty));
      if (tile) {
        return { tile, fy0, n, ty };
      }
    }
    return null;
  }

  function groundAt(wx: number, wz: number): number | null {
    const found = findCoveringTile(wx, wz);
    if (!found) return null;
    const { tile } = found;
    return sampleTileHeight(tile.cpuHeights, tile.gridSegments, tile.bounds, wx, wz);
  }

  function hasLoadedGroundAt(wx: number, wz: number): boolean {
    return findCoveringTile(wx, wz) !== null;
  }

  function sampleWater(wx: number, wz: number): number {
    const found = findCoveringTile(wx, wz);
    if (!found) return 0;
    const { tile, fy0, n, ty } = found;
    if (tile.isOcean) return 1;
    const b = tile.bounds;
    const uNorm = (wx - b.minX) / Math.max(1e-6, b.widthM);
    const vNorm = fy0 * n - ty;
    const ix = Math.max(0, Math.min(127, Math.floor((uNorm < 0 ? 0 : uNorm > 1 ? 1 : uNorm) * 128)));
    const iy = Math.max(0, Math.min(127, Math.floor((vNorm < 0 ? 0 : vNorm > 1 ? 1 : vNorm) * 128)));
    const raw = tile.waterMask128[iy * 128 + ix];
    if (raw >= 192) return 1;
    if (raw < 64) return 0;
    const elev = sampleTileHeight(tile.cpuHeights, tile.gridSegments, b, wx, wz);
    return elev > 1.8 ? 0.5 : raw >= 128 ? 1 : 0;
  }

  function drainAllForKansai(): void {
    const hadWork =
      resident.size > 0 ||
      pendingById.size > 0 ||
      uploadQueue.length > 0 ||
      preloadUploadQueue.length > 0 ||
      pendingUpgradesById.size > 0 ||
      activePreload !== null;

    if (hadWork) {
      requestEpoch.bump('kansai-drain');
      if (activePreload) {
        finishPreloadSession(activePreload, true);
      }
      for (const job of Array.from(pendingById.values())) {
        cancelPendingJob(job);
      }
      for (let i = 0; i < uploadQueue.length; i++) {
        uploadQueue[i].reply.photoBitmap?.close();
        discardedLateResults++;
      }
      uploadQueue.length = 0;
      uploadKeys.clear();
      for (let i = 0; i < preloadUploadQueue.length; i++) {
        const item = preloadUploadQueue[i];
        item.reply.photoBitmap?.close();
        discardedLateResults++;
        if (item.waiters) {
          for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
        }
      }
      preloadUploadQueue.length = 0;
      for (const up of Array.from(pendingUpgradesById.values())) {
        cancelUpgradeJob(up);
      }
      for (const tile of Array.from(resident.values())) {
        disposeTile(tile, true);
      }
      drainedWorkerTrimmed = false;
    }

    if (!drainedWorkerTrimmed) {
      drainedWorkerTrimmed = true;
      for (let i = 0; i < workerSlots.length; i++) {
        const slot = workerSlots[i];
        if (slot) {
          slot.worker.postMessage({ type: 'trim', maxEntries: 0 } satisfies NationwideWorkerRequest);
        }
      }
    }
  }

  function update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    focusWxOrOpts?: number | QuadtreeLookaheadOptions,
    focusWzArg?: number,
    speedMpsArg?: number,
  ): void {
    if (disposed) return;
    frameCounter++;
    lastBudget = budget;
    activeLimits = computeTileBudgetLimits(budget.tier, budget.maxTerrainTiles, 0);

    let focusWx: number | undefined;
    let focusWz: number | undefined;
    let speedMps: number | undefined;
    if (typeof focusWxOrOpts === 'object' && focusWxOrOpts !== null) {
      focusWx = focusWxOrOpts.focusWx;
      focusWz = focusWxOrOpts.focusWz;
      speedMps = focusWxOrOpts.speedMps;
    } else {
      focusWx = focusWxOrOpts;
      focusWz = focusWzArg;
      speedMps = speedMpsArg;
    }
    const effectiveSpeedMps =
      typeof speedMps === 'number' && Number.isFinite(speedMps)
        ? speedMps
        : fastFlight
          ? 120
          : undefined;
    const lookahead: QuadtreeLookaheadOptions | undefined =
      (typeof focusWx === 'number' && Number.isFinite(focusWx) && typeof focusWz === 'number' && Number.isFinite(focusWz)) ||
      (typeof effectiveSpeedMps === 'number' && effectiveSpeedMps > 35)
        ? { focusWx, focusWz, speedMps: effectiveSpeedMps }
        : undefined;

    const originMoved = origin.ox !== lastOrigin.ox || origin.oz !== lastOrigin.oz;
    lastOrigin = { ox: origin.ox, oz: origin.oz, sx: origin.sx, sy: origin.sy };
    if (originMoved) {
      rebaseAllTiles(origin.ox, origin.oz);
    }

    const preloadInProgress = activePreload !== null && requestEpoch.isCurrent(activePreload.epoch);

    const jumpedFar =
      !Number.isFinite(lastCamWx) ||
      Math.hypot(camWx - lastCamWx, camWz - lastCamWz) > TELEPORT_SNAP_DIST_M;
    lastCamWx = camWx;
    lastCamWz = camWz;

    const regionJumped =
      !preloadInProgress &&
      Number.isFinite(lastRegionWx) &&
      Math.hypot(camWx - lastRegionWx, camWz - lastRegionWz) > TELEPORT_SNAP_DIST_M;
    if (!preloadInProgress) {
      lastRegionWx = camWx;
      lastRegionWz = camWz;
    }

    // On return to Kansai (`maxTerrainTiles <= 0`), abort ALL in-flight fetches (including preloads),
    // close queued ImageBitmaps, dispose all resident terrain tiles, and trim worker caches cleanly.
    // Never drain while a Kyoto->nationwide preload for the current epoch is actively running.
    if (budget.maxTerrainTiles <= 0 || activeLimits.hardMaxTiles <= 0) {
      if (preloadInProgress) return;
      desiredKeys = new Set<string>();
      drainAllForKansai();
      return;
    }
    drainedWorkerTrimmed = false;

    // On large cross-region jump (>30 km), bump epoch immediately so stale requests abort & late results discard.
    if (regionJumped) {
      requestEpoch.bump('region-jump');
      abortOlderEpochWork();
    }

    const groundH = groundAt(camWx, camWz) ?? 0;
    const aglM = Math.max(0, camY - groundH);
    const targetFar = effectiveHorizonFar(budget.tier, aglM);
    uNationwideFar.value = jumpedFar
      ? targetFar
      : THREE.MathUtils.lerp(uNationwideFar.value, targetFar, 0.18);
    lastHorizonFarM = Math.max(uNationwideFar.value, targetFar);

    const desired = selectQuadtreeTiles(
      camWx,
      camWz,
      camY,
      fwdX,
      fwdZ,
      lastHorizonFarM,
      activeLimits.targetMaxTiles,
      lookahead,
    );
    desiredKeys = new Set<string>();
    for (let i = 0; i < desired.length; i++) {
      desiredKeys.add(desired[i].key);
    }

    // Cancel stale non-preload pending worker requests that fell outside the desired set.
    for (const job of Array.from(pendingByKey.values())) {
      if (!job.preload && !desiredKeys.has(job.key)) {
        cancelPendingJob(job);
      }
    }

    if (uploadQueue.length > 0 && budget.maxUploadsPerFrame > 0) {
      // Pump bounded GPU uploads per frame (dropping uploads that are no longer desired or from older epochs).
      uploadQueue.sort((a, b) => a.priority - b.priority);
      let uploaded = 0;
      const maxUploads = fastFlight ? 1 : budget.maxUploadsPerFrame;
      while (uploadQueue.length > 0 && uploaded < maxUploads) {
        const next = uploadQueue.shift()!;
        uploadKeys.delete(next.key);
        if (!desiredKeys.has(next.key) || !requestEpoch.isCurrent(next.epoch)) {
          next.reply.photoBitmap?.close();
          discardedLateResults++;
          continue;
        }
        commitUpload(next);
        uploaded++;
      }
    }

    // Evict distant / excess tiles according to strict tier hard budget & 1.25x hysteresis.
    evictStaleTiles(camWx, camWz, fwdX, fwdZ, lastHorizonFarM, activeLimits.hardMaxTiles);

    if (visibilityDirty) {
      updateQuadtreeVisibility();
    }

    // Dispatch new tile fetches (plus crisp 512 px aerial promotion for close forward 256 px z14 tiles) up to shared budget.
    const maxConcurrent = fastFlight ? budget.maxConcurrentFlight : budget.maxConcurrentIdle;
    const nowMs = performance.now();
    for (let i = 0; i < desired.length && pendingByKey.size < maxConcurrent; i++) {
      const desc = desired[i];
      if (pendingByKey.has(desc.key) || uploadKeys.has(desc.key)) continue;
      const existingTile = resident.get(desc.key);
      if (existingTile) {
        const wantsCrispUpgrade =
          desc.z === 14 &&
          !existingTile.isOcean &&
          budget.maxTexturePx >= 512 &&
          existingTile.requestedTexPx < budget.maxTexturePx &&
          (!fastFlight || (aglM < LOW_ALT_CRISP_MAX_Y_M && desc.inForwardCone));
        if (!wantsCrispUpgrade) continue;
      }
      if (!failureTracker.canAttempt(desc.key, nowMs)) continue;
      dispatchTileFetch(desc, budget, fastFlight, false, requestEpoch.current, aglM);
    }

    // Opportunistically schedule background 5 m LiDAR upgrades for resident z14 land tiles (e.g. after preloadArea).
    if (!fastFlight && budget.tier >= 2 && pendingUpgradesByKey.size < MAX_CONCURRENT_UPGRADES_5M) {
      for (const tile of zoomMaps[0].values()) {
        if (pendingUpgradesByKey.size >= MAX_CONCURRENT_UPGRADES_5M) break;
        if (tile.isOcean || tile.has5mUpgrade || no5mDataKeys.has(tile.key) || pendingUpgradesByKey.has(tile.key)) continue;
        if (!desiredKeys.has(tile.key)) continue;
        const picked = pickWorkerSlot(budget.tier);
        if (!picked) break;
        const midLat = ORIGIN.lat - tile.bounds.cz / M_PER_DEG_LAT;
        scheduleUpgrade5m(tile, picked.idx, budget.closeGridSegments, approxSxForLat(midLat));
      }
    }
  }

  async function preloadArea(
    wx: number,
    wz: number,
    radiusM = 12000,
    timeoutMs = 6000,
    budget?: NationwideQualityBudget,
    fwdX?: number,
    fwdZ?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (disposed || signal?.aborted) return;
    const activeBudget = budget ?? lastBudget;
    lastBudget = activeBudget;
    activeLimits = computeTileBudgetLimits(activeBudget.tier, activeBudget.maxTerrainTiles, 0);
    if (activeBudget.maxTerrainTiles <= 0 || activeLimits.hardMaxTiles <= 0) return;

    if (!workerSlots[0] && !spawnWorkerSlot(0)) return;

    // Supersede any previous preload / region fetch generation immediately.
    const epoch = requestEpoch.bump('preload-area');
    abortOlderEpochWork();
    lastRegionWx = wx;
    lastRegionWz = wz;
    drainedWorkerTrimmed = false;
    for (const tile of resident.values()) {
      tile.lastDistM = computeTileDistM(tile.bounds, wx, wz);
    }

    const safeRadius = Math.max(2000, Number.isFinite(radiusM) ? radiusM : 12000);
    const safeTimeout = Math.max(200, Number.isFinite(timeoutMs) ? timeoutMs : 6000);
    const dirX = typeof fwdX === 'number' && Number.isFinite(fwdX) ? fwdX : 0;
    const dirZ = typeof fwdZ === 'number' && Number.isFinite(fwdZ) ? fwdZ : -1;

    const desired = selectQuadtreeTiles(
      wx,
      wz,
      500,
      dirX,
      dirZ,
      Math.max(safeRadius, 24000),
      Math.min(activeLimits.hardMaxTiles, 24),
    );

    const nowMs = performance.now();
    const queue = desired.filter(
      (d) =>
        (d.distM <= safeRadius || d.distM === 0) &&
        !resident.has(d.key) &&
        !uploadKeys.has(d.key) &&
        failureTracker.canAttempt(d.key, nowMs),
    );
    if (queue.length === 0) return;

    const idleCap = Math.max(1, Math.floor(activeBudget.maxConcurrentIdle));
    const maxPreloadConc = Math.max(1, Math.min(idleCap, activeLimits.maxPreloadConcurrent));
    const maxTotalConc = Math.max(maxPreloadConc, Math.min(idleCap, activeLimits.maxConcurrentTotal));

    await new Promise<void>((resolve) => {
      const session: PreloadSession = {
        epoch,
        budget: activeBudget,
        maxPreloadConc,
        maxTotalConc,
        queue,
        inFlightKeys: new Set<string>(),
        pendingCommits: 0,
        settled: false,
        signal,
        resolve,
      };
      activePreload = session;

      if (signal) {
        const onAbort = () => {
          finishPreloadSession(session, true);
        };
        session.onSignalAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      session.timer = setTimeout(() => {
        finishPreloadSession(session, false);
      }, safeTimeout);

      pumpPreloadSession();
    });
  }

  function setKansaiMask(
    active: boolean,
    boundaryTex?: THREE.DataTexture | null,
    boundaryBox?: Box,
  ): void {
    uKansaiMaskActive.value = active ? 1 : 0;
    if (boundaryTex !== undefined) {
      uBoundaryTex.value = boundaryTex ?? dummyBoundaryTex;
      uHasBoundaryTex.value = boundaryTex ? 1 : 0;
    }
    if (boundaryBox !== undefined) {
      uBoundaryBox.value.set(boundaryBox[0], boundaryBox[1], boundaryBox[2], boundaryBox[3]);
    }
    syncAllTileMaterials();
  }

  let lastReflectPassActive = uReflectPass.value > 0.5;
  function setReflectPass(active: boolean): void {
    const nextActive = Boolean(active);
    const next = nextActive ? 1 : 0;
    uReflectPass.value = next;
    // Compare against internal state (not shared env.uReflectPass.value, which scene.ts writes first).
    if (lastReflectPassActive === nextActive) return;
    lastReflectPassActive = nextActive;
    syncAllTileMaterials();
  }

  function setAlpineSnowLine(meters: number | null): void {
    if (typeof meters === 'number' && Number.isFinite(meters) && meters > 0) {
      uAlpineSnowLine.value = meters;
    } else {
      uAlpineSnowLine.value = -1.0;
    }
  }

  function onNetworkOnline(): void {
    if (disposed) return;
    failureTracker.resetOnReconnect();
  }

  // Hold the material references through the controller lifetime. Disposing the last
  // owner immediately after compilation would release these programs before tile 1.
  const proxyUniforms = createTileUniforms(0, 0, dummyPhotoTex, landMaskTex);
  const maskedProxyMat = buildTileShaderMaterial(proxyUniforms, { factor: 0, units: 0 }, false);
  const earlyZProxyMat = buildTileShaderMaterial(proxyUniforms, { factor: 0, units: 0 }, true);
  const maskedDepthMat = buildTileMaskedDepthMaterial(proxyUniforms);

  async function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void> {
    if (disposed || !renderer || preparedRenderers.has(renderer) || renderer.getContext?.()?.isContextLost?.()) return;
    preparedRenderers.add(renderer);
    const scratch = new THREE.Scene();
    scratch.add(...getWarmupGroup().children);
    if (!targetScene) scratch.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
    try {
      if (renderer.compileAsync) {
        await renderer.compileAsync(scratch, camera, targetScene ?? scratch);
        // The shadow camera sees no scene lights. Warm the custom depth variant separately.
        const shadow = new THREE.Scene();
        for (const mesh of scratch.children) {
          if (mesh instanceof THREE.Mesh && mesh.userData.depthMaterial) {
            shadow.add(new THREE.Mesh(mesh.geometry, mesh.userData.depthMaterial));
          }
        }
        await renderer.compileAsync(shadow, camera, shadow);
      } else {
        renderer.compile(scratch, camera, targetScene ?? scratch);
      }
    } catch (error) {
      preparedRenderers.delete(renderer);
      throw error;
    } finally {
      (scratch.children[0] as THREE.Mesh).geometry.dispose();
    }
  }

  function getWarmupGroup(): THREE.Group {
    const proxyGeo = new THREE.BufferGeometry();
    proxyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
    proxyGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    proxyGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    proxyGeo.setIndex([0, 1, 2]);
    const maskedProxyMesh = new THREE.Mesh(proxyGeo, maskedProxyMat);
    maskedProxyMesh.frustumCulled = false;
    const earlyZProxyMesh = new THREE.Mesh(proxyGeo, earlyZProxyMat);
    earlyZProxyMesh.frustumCulled = false;
    maskedProxyMesh.layers.enable(SHADOW_LAYER);
    maskedProxyMesh.userData.depthMaterial = maskedDepthMat;
    earlyZProxyMesh.layers.enable(SHADOW_LAYER);
    return new THREE.Group().add(maskedProxyMesh, earlyZProxyMesh);
  }

  function trimCaches(): void {
    if (disposed) return;
    failureTracker.clear();
    no5mDataKeys.clear();
    for (const up of Array.from(pendingUpgradesById.values())) {
      cancelUpgradeJob(up);
    }
    for (let i = uploadQueue.length - 1; i >= 0; i--) {
      const item = uploadQueue[i];
      if (!desiredKeys.has(item.key)) {
        item.reply.photoBitmap?.close();
        uploadKeys.delete(item.key);
        uploadQueue.splice(i, 1);
      }
    }
    for (let i = 0; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot) {
        slot.worker.postMessage({ type: 'trim', maxEntries: 0 } satisfies NationwideWorkerRequest);
      }
    }
  }

  function getStats(): NationwideGroundStats {
    let visibleTiles = 0;
    let earlyZTiles = 0;
    let maskedTiles = 0;
    let estimatedGeometryBytes = 0;
    let estimatedTextureBytes = 0;

    for (const tile of resident.values()) {
      estimatedGeometryBytes += tile.geoBytes;
      estimatedTextureBytes += tile.texBytes;
      if (tile.mesh.visible) {
        visibleTiles++;
        if (tile.usesEarlyZ) earlyZTiles++;
        else maskedTiles++;
      }
    }

    let inFlightPreload = 0;
    for (const job of pendingByKey.values()) {
      if (job.preload) inFlightPreload++;
    }
    const queuedPreload = activePreload ? activePreload.queue.length : 0;
    const queuedUploads = uploadQueue.length + preloadUploadQueue.length;
    const pendingRequests = pendingByKey.size;

    return {
      residentTiles: resident.size,
      pendingTiles: pendingRequests + queuedUploads + queuedPreload,
      visibleTiles,
      hardMaxTiles: activeLimits.hardMaxTiles,
      pendingRequests,
      preloadRequests: inFlightPreload + queuedPreload,
      queuedUploads,
      abortedRequests,
      discardedLateResults,
      earlyZTiles,
      maskedTiles,
      estimatedGeometryBytes,
      estimatedTextureBytes,
      failureCounts: failureTracker.getStats(),
      evictedTiles,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', handleWindowOnline);
    }
    requestEpoch.bump('dispose');
    if (activePreload) {
      finishPreloadSession(activePreload, true);
    }
    for (const job of Array.from(pendingById.values())) {
      cancelPendingJob(job);
    }
    pendingById.clear();
    pendingByKey.clear();
    for (const up of Array.from(pendingUpgradesById.values())) {
      cancelUpgradeJob(up);
    }
    pendingUpgradesById.clear();
    pendingUpgradesByKey.clear();
    for (let i = 0; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot) {
        slot.worker.terminate();
        workerSlots[i] = null;
      }
    }
    workerSlots.length = 0;
    for (let i = 0; i < uploadQueue.length; i++) {
      uploadQueue[i].reply.photoBitmap?.close();
    }
    uploadQueue.length = 0;
    uploadKeys.clear();
    for (let i = 0; i < preloadUploadQueue.length; i++) {
      const item = preloadUploadQueue[i];
      item.reply.photoBitmap?.close();
      if (item.waiters) {
        for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
      }
    }
    preloadUploadQueue.length = 0;
    for (const tile of Array.from(resident.values())) {
      disposeTile(tile, false);
    }
    resident.clear();
    no5mDataKeys.clear();
    failureTracker.clear();
    for (let i = 0; i < ZOOM_LEVELS.length; i++) zoomMaps[i].clear();
    maskedProxyMat.dispose();
    earlyZProxyMat.dispose();
    maskedDepthMat.dispose();
    thumbCtx = null;
    dummyPhotoTex.dispose();
    oceanMaskTex.dispose();
    landMaskTex.dispose();
    dummyBoundaryTex.dispose();
  }

  return {
    group,
    update,
    preloadArea,
    groundAt,
    hasLoadedGroundAt,
    sampleWater,
    sampleAerialRgb,
    setKansaiMask,
    setReflectPass,
    setAlpineSnowLine,
    onNetworkOnline,
    getWarmupGroup,
    prepareShaders,
    trimCaches,
    getStats,
    dispose,
  };
}
