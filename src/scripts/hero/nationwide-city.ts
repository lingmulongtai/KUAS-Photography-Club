/**
 * Nationwide Japan Skylines & Live On-Demand GSI MVT (experimental_bvmap z16)
 * 3D Voxel City Streaming Manager (Issue #140 Pillar 1).
 *
 * - Mounts inside `nationwideMetricGroup` positioned relative to floating origin `(origin.ox, origin.oz)`.
 * - Lazily loads `/japan/skyline-cores.json` once on first activation outside Kansai.
 * - Renders regional skyline skyscraper voxel batches (within 65 km) with twinkling red
 *   aviation obstacle beacons on tall towers (`h >= 120 m`) at night.
 * - Streams live z16 GSI `experimental_bvmap` tiles via Web Workers with `1.25x` hysteresis
 *   eviction, pauses z16 fetching during high-altitude fast flight (`aglM > 750 && fastFlight`),
 *   skips Kansai core (`[-137600, -86200, 63600, 127000]`), and registers/unregisters tile
 *   building AABBs & skyline OBBs cleanly with `BuildingColliderWorld`.
 */

import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, ORIGIN, toLocal, type Box } from './geo.ts';
import { SHADOW_LAYER } from './shadow.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import type { BuildingColliderWorld, ColliderPrimitive } from './building-collider.ts';
import { NATIONWIDE_LANDMARK_SPECS } from './nationwide-landmarks.ts';
import { AIRPORT_RUNWAYS, isKansaiAirport, metricScaleAtLat } from './airports-data.ts';
import {
  DEFAULT_KANSAI_BOX,
  GSI_BVMAP_BASE_URL,
  SUBTERRANEAN_SKIRT_M,
  buildSkylineBatchMesh,
  compileMvtVoxelTile,
  createExclusionMatcher,
  pointInBox,
  tileBoundsInfo,
  worldToTileXY,
  type CompiledMvtRibbonMesh,
  type CompiledMvtVoxelMesh,
  type CompiledMvtVoxelTile,
  type CompiledMvtWaterMesh,
  type ExclusionCircle,
  type ExclusionObb,
  type SkylineCoresData,
  type SkylineTower,
} from './nationwide-city-math.ts';
import type {
  NationwideCityWorkerRequest,
  NationwideCityWorkerResponse,
} from './nationwide-city.worker.ts';
import {
  classifyTileError,
  computeTileBudgetLimits,
  createRegionRequestEpoch,
  createTileFailureTracker,
  estimateGeometryByteSize,
  type TileBudgetLimits,
  type TileFailureCounts,
} from './nationwide-tile-budget.ts';

export type SceneEnv = Env;

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideCityBudgetLike {
  /** Optional quality tier (0..4) for worker pool, cache size, and upload pacing. */
  tier?: number;
  /** Target resident z16 city tile count (clamped `12..96`). */
  maxCityTiles?: number;
  /** Maximum concurrent z16 MVT tile requests while idle/exploring (`NationwideQualityBudget`). */
  maxConcurrentIdle?: number;
  /** Maximum concurrent z16 MVT tile requests during fast flight (`NationwideQualityBudget`). */
  maxConcurrentFlight?: number;
  /** Optional explicit concurrency override. */
  cityConcurrency?: number;
  /** Maximum MVT tile GPU uploads committed per frame (1 on Tier 0–1, 2 on Tier 2–4). */
  maxUploadsPerFrame?: number;
  /** Optional worker blob cache limit hint. */
  workerCacheLimit?: number;
  /** Skyline tower visibility batch radius in metres (default `65000`). */
  skylineRadiusM?: number;
}

export interface NationwideCityOptions {
  collider?: BuildingColliderWorld;
  isExcluded?: (wx: number, wz: number) => boolean;
  kansaiBox?: Box;
  skylineUrl?: string;
  bvmapBaseUrl?: string;
}

export interface NationwideCityStats {
  skylineTowers: number;
  residentCityTiles: number;
  pendingCityTiles: number;
  residentTiles: number;
  visibleTiles: number;
  hardMaxTiles: number;
  pendingRequests: number;
  preloadRequests: number;
  queuedUploads: number;
  abortedRequests: number;
  discardedLateResults: number;
  activeColliderSources: number;
  estimatedGeometryBytes: number;
  failureCounts: TileFailureCounts;
  evictedTiles: number;
  culledSmallBuildings: number;
}

export interface LoadedRoadPathTile {
  readonly key: string;
  readonly centerWx: number;
  readonly centerWz: number;
  /** Live DEM re-seat vertical offset (metres) synchronized automatically with terrain updates. */
  yOffset: number;
  /** Tile-local `(lx, y, lz)` sampled polyline vertices (3 floats per point). */
  readonly points: Float32Array;
  /** Per-path metadata (4 floats per path): `[pointOffset, pointCount, widthM, flags]`. */
  readonly spans: Float32Array;
  readonly pathCount: number;
}

export interface NationwideCityController {
  readonly group: THREE.Group;
  update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideCityBudgetLike | null | undefined,
    groundAt: (wx: number, wz: number) => number,
    fastFlight: boolean,
    detailWorldX?: number,
    detailWorldZ?: number,
  ): void;
  preloadArea(
    wx: number,
    wz: number,
    timeoutMs?: number,
    groundAt?: (wx: number, wz: number) => number,
    budget?: NationwideCityBudgetLike | null,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Zero-GC urban density estimator (0..1) combining CBD falloffs and resident z16 tile density. */
  sampleUrbanDensity(wx: number, wz: number): number;
  /** Read-only snapshot of loaded MVT major road polylines (zero per-frame allocation). */
  getLoadedRoadPaths(): readonly LoadedRoadPathTile[];
  /** Precompile city building, ribbon, urban river, and aviation beacon shaders offscreen. */
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void;
  /** Abort in-flight requests, evict all resident city tiles & skyline, unregister all colliders, and trim caches. */
  drainForKansai(): void;
  /** Reset transient/timeout tile backoffs on network recovery so the active location resumes cleanly. */
  onNetworkOnline(): void;
  /** Drop cached raw PBF blobs on workers and main thread (e.g. when returning to Kyoto). */
  trimCaches(): void;
  getStats(): NationwideCityStats;
  dispose(): void;
}

const CITY_ZOOM = 16;
const CITY_ZOOM_SCALE = 1 << CITY_ZOOM;
const ELEV_GRID_N = 8;
const DEFAULT_SKYLINE_RADIUS_M = 65_000;
const SKYLINE_REBUILD_MOVE_M = 12_000;
const HYSTERESIS_FACTOR = 1.25;
const FAST_FLIGHT_PAUSE_AGL_M = 750;
const SKYLINE_COLLIDER_SOURCE_ID = 'nationwide-skyline';
const GROUND_RESEAT_EPS_M = 0.75;
const SKYLINE_GROUND_CHECK_INTERVAL = 15;
const TELEPORT_JUMP_DIST_M = 30_000;
const DEG_TO_RAD = Math.PI / 180;

/** Low-tier distant simplification constants (Bonus #2). */
export const LOW_TIER_SMALL_BUILDING_MAX_HEIGHT_M = 6.0;
export const LOW_TIER_NEAR_PROTECTED_RADIUS_TILES = 1.45;

export function lowTierFootprintThresholdM2(tier: number): number {
  if (tier <= 0) return 72;
  if (tier <= 1) return 48;
  return 0;
}

export interface LowTierSimplifyResult {
  tile: CompiledMvtVoxelTile;
  culledCount: number;
  simplified: boolean;
}

/**
 * At low quality tiers (`tier <= 1`), simplify outer/distant z16 city tiles (strictly beyond
 * `LOW_TIER_NEAR_PROTECTED_RADIUS_TILES` so underfoot landing surfaces and the immediate 3x3
 * neighborhood around camera/detailEye stay 100% intact) by skipping tiny low sheds/micro-structures
 * (`footprint < threshold && height < 6 m`). All prominent roofs, mid-rises, and skyscrapers are preserved.
 */
export function simplifyLowTierDistantCityTile(
  tile: CompiledMvtVoxelTile,
  tier: number,
  distTiles: number,
): LowTierSimplifyResult {
  const footprintThresholdM2 = lowTierFootprintThresholdM2(tier);
  if (
    footprintThresholdM2 <= 0 ||
    !Number.isFinite(distTiles) ||
    distTiles <= LOW_TIER_NEAR_PROTECTED_RADIUS_TILES ||
    tile.buildingCount <= 0 ||
    tile.colliders.length < 6
  ) {
    return { tile, culledCount: 0, simplified: false };
  }

  const rawColliders = tile.colliders;
  const totalBuildings = Math.floor(rawColliders.length / 6);
  const culledBoxes: Array<{
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    maxTopY: number;
  }> = [];
  const keptColliderFloats: number[] = [];

  for (let b = 0; b < totalBuildings; b++) {
    const off = b * 6;
    const wx = rawColliders[off];
    const wz = rawColliders[off + 1];
    const hw = rawColliders[off + 2];
    const hd = rawColliders[off + 3];
    const baseY = rawColliders[off + 4];
    const topY = rawColliders[off + 5];
    const footprintM2 = 4 * hw * hd;
    const approxH = topY - baseY - SUBTERRANEAN_SKIRT_M;

    if (footprintM2 < footprintThresholdM2 && approxH < LOW_TIER_SMALL_BUILDING_MAX_HEIGHT_M) {
      const lx = wx - tile.centerWx;
      const lz = wz - tile.centerWz;
      culledBoxes.push({
        minX: lx - hw - 0.6,
        maxX: lx + hw + 0.6,
        minZ: lz - hd - 0.6,
        maxZ: lz + hd + 0.6,
        maxTopY: topY + 0.6,
      });
    } else {
      keptColliderFloats.push(wx, wz, hw, hd, baseY, topY);
    }
  }

  if (culledBoxes.length === 0) {
    return { tile, culledCount: 0, simplified: false };
  }

  const src = tile.buildings;
  const { positions, normals, colors, meta, indices, vertexCount, triangleCount } = src;
  const remap = new Int32Array(vertexCount);
  remap.fill(-1);

  const outPos: number[] = [];
  const outNrm: number[] = [];
  const outCol: number[] = [];
  const outMeta: number[] = [];
  const outIdx: number[] = [];

  const copyVert = (vi: number): number => {
    const mapped = remap[vi];
    if (mapped >= 0) return mapped;
    const ni = outPos.length / 3;
    remap[vi] = ni;
    const v3 = vi * 3;
    const v4 = vi * 4;
    outPos.push(positions[v3], positions[v3 + 1], positions[v3 + 2]);
    outNrm.push(normals[v3], normals[v3 + 1], normals[v3 + 2]);
    outCol.push(colors[v3], colors[v3 + 1], colors[v3 + 2]);
    outMeta.push(meta[v4], meta[v4 + 1], meta[v4 + 2], meta[v4 + 3]);
    return ni;
  };

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const wallTopH = meta[i0 * 4 + 2];

    let skip = false;
    if (wallTopH < LOW_TIER_SMALL_BUILDING_MAX_HEIGHT_M) {
      const p0 = i0 * 3;
      const p1 = i1 * 3;
      const p2 = i2 * 3;
      const cx = (positions[p0] + positions[p1] + positions[p2]) / 3;
      const cz = (positions[p0 + 2] + positions[p1 + 2] + positions[p2 + 2]) / 3;
      const maxY = Math.max(positions[p0 + 1], positions[p1 + 1], positions[p2 + 1]);
      for (let c = 0; c < culledBoxes.length; c++) {
        const box = culledBoxes[c];
        if (
          cx >= box.minX &&
          cx <= box.maxX &&
          cz >= box.minZ &&
          cz <= box.maxZ &&
          maxY <= box.maxTopY
        ) {
          skip = true;
          break;
        }
      }
    }

    if (!skip) {
      outIdx.push(copyVert(i0), copyVert(i1), copyVert(i2));
    }
  }

  const newVertCount = outPos.length / 3;
  const newIndices = newVertCount <= 65535 ? new Uint16Array(outIdx) : new Uint32Array(outIdx);
  const keptBuildingCount = Math.max(0, tile.buildingCount - culledBoxes.length);

  const simplifiedTile: CompiledMvtVoxelTile = {
    ...tile,
    buildingCount: keptBuildingCount,
    buildings: {
      positions: new Float32Array(outPos),
      normals: new Float32Array(outNrm),
      colors: new Float32Array(outCol),
      meta: new Float32Array(outMeta),
      indices: newIndices,
      vertexCount: newVertCount,
      triangleCount: outIdx.length / 3,
    },
    colliders: new Float32Array(keptColliderFloats),
  };

  return {
    tile: simplifiedTile,
    culledCount: culledBoxes.length,
    simplified: true,
  };
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Active nationwide city controller reference for module-level zero-GC helper exports. */
let activeCityController: NationwideCityController | null = null;
const EMPTY_ROAD_PATHS: readonly LoadedRoadPathTile[] = Object.freeze([]);

/** Module-level zero-GC urban density query (0..1) delegating to the active nationwide city controller. */
export function sampleUrbanDensity(wx: number, wz: number): number {
  return activeCityController ? activeCityController.sampleUrbanDensity(wx, wz) : 0;
}

/** Module-level read-only accessor for loaded MVT major road polylines. */
export function getLoadedRoadPaths(): readonly LoadedRoadPathTile[] {
  return activeCityController ? activeCityController.getLoadedRoadPaths() : EMPTY_ROAD_PATHS;
}

function sampleGround(groundAt: (wx: number, wz: number) => number, wx: number, wz: number): number {
  const h = groundAt(wx, wz);
  return Number.isFinite(h) ? h : 0;
}

interface OptionalExclusionPoint {
  wx?: number;
  wz?: number;
  lat?: number;
  lon?: number;
  radiusM?: number;
  exclusionRadiusM?: number;
  r?: number;
}

function buildSerializableExclusionCircles(): ExclusionCircle[] {
  const circles: ExclusionCircle[] = [];
  for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
    const s = NATIONWIDE_LANDMARK_SPECS[i];
    circles.push({
      wx: s.wx,
      wz: s.wz,
      rSq: s.exclusionRadiusM * s.exclusionRadiusM,
    });
    // Defensively support multi-point exclusion circles (e.g. Rainbow Bridge twin towers/anchors) when present.
    const extraPts = (s as { exclusionPoints?: readonly OptionalExclusionPoint[] }).exclusionPoints;
    if (Array.isArray(extraPts)) {
      for (let j = 0; j < extraPts.length; j++) {
        const pt = extraPts[j];
        if (!pt || typeof pt !== 'object') continue;
        let wx = pt.wx;
        let wz = pt.wz;
        if (!(typeof wx === 'number' && Number.isFinite(wx) && typeof wz === 'number' && Number.isFinite(wz))) {
          if (typeof pt.lat === 'number' && Number.isFinite(pt.lat) && typeof pt.lon === 'number' && Number.isFinite(pt.lon)) {
            const lp = toLocal(pt.lat, pt.lon);
            wx = lp.x;
            wz = lp.z;
          } else {
            continue;
          }
        }
        const rRaw = pt.radiusM ?? pt.exclusionRadiusM ?? pt.r ?? s.exclusionRadiusM;
        const r = typeof rRaw === 'number' && Number.isFinite(rRaw) && rRaw > 0 ? rRaw : s.exclusionRadiusM;
        circles.push({ wx, wz, rSq: r * r });
      }
    }
  }
  return circles;
}

function buildSerializableExclusionObbs(): ExclusionObb[] {
  const out: ExclusionObb[] = [];
  for (let i = 0; i < AIRPORT_RUNWAYS.length; i++) {
    const r = AIRPORT_RUNWAYS[i];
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
    const halfLen = lenM * 0.5 + 260;
    const halfWidth = r.width * 0.5 + 240;
    const extX = (Math.abs(ux) * halfLen + Math.abs(rx) * halfWidth) / sx;
    const extZ = (Math.abs(uz) * halfLen + Math.abs(rz) * halfWidth) / sy;
    const aabbR = Math.max(extX, extZ) + 1;
    out.push({ cx, cz, ux, uz, rx, rz, halfLen, halfWidth, aabbR, sx, sy });
  }
  return out;
}

/* ---------- Shaders (Option-B MagicaVoxel City + Night Windows + Aviation Beacons) ---------- */

function createNationwideBuildingMaterial(env: SceneEnv): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute vec4 aMeta; // x: wallU, y: wallV, z: wallTopH, w: packedRoleSeed
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vMeta = aMeta;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;

      void main() {
        // Uniform control flow: derivatives and sunShadow always run before any branch.
        vec3 n = normalize(vNormal);
        vec2 fwWall = fwidth(vMeta.xy);
        float fw = max(fwWall.x, fwWall.y);
        float sh = sunShadow(vWorld, n);

        vec3 albedo = vColor;
        float ao = 1.0;
        float glassSpecMask = 0.;
        vec3 emit = vec3(0.);

        float packed = vMeta.w;
        float skyHint = smoothstep(-.1, .5, uSunDir.y) * (1. - uCity);
        float nightOn = smoothstep(.04, .30, uCity);

        // Subtle anti-aliased 0.50 m voxel seam texture (faded before aliasing)
        vec2 vUv = vMeta.xy * 2.0;
        vec2 fwv = fwWall * 2.0;
        float seamDetail = 1. - smoothstep(.24, .55, max(fwv.x, fwv.y));
        vec2 cellF = fract(vUv);
        vec2 e2 = min(cellF, 1. - cellF);
        vec2 s2 = 1. - smoothstep(vec2(.032) - fwv, vec2(.032) + fwv, e2);
        float seam = max(s2.x, s2.y) * seamDetail;

        if (packed < -.5) {
          // Roofs & mechanical penthouses
          if (packed > -1.5) {
            // Stepped kawara roof tiles: subtle course/rib modulation matching voxel-buildings.ts
            float ribFade = 1. - smoothstep(.35, 1.15, fw * 2.0);
            float rib = mix(1., mod(floor(vUv.x), 2.) > .5 ? 1.035 : .965, ribFade * .65);
            albedo *= rib;
            ao *= n.y > .5 ? 1.0 : .82;
          } else if (packed > -2.5) {
            // Flat roof concrete terrace
            float gridFade = 1. - smoothstep(.45, 1.4, fw);
            float tile = mod(floor(vMeta.x * .5) + floor(vMeta.y * .5), 2.) > .5 ? 1.03 : .97;
            albedo *= mix(1., tile, gridFade * .5);
            ao *= .88;
          } else {
            // Rooftop mechanical penthouse
            ao *= n.y > .5 ? 1.02 : .90;
          }
        } else {
          // Facade walls: archKind = floor(packed) in {0: house, 1: mid, 2: high-rise, 3: shed}
          float archKind = floor(packed + 1e-4);
          float seed = fract(packed);
          float vy = vMeta.y;
          float topH = max(vMeta.z, 3.0);
          float hNorm = clamp(vy / topH, 0., 1.);
          albedo *= mix(.90, 1.05, hNorm);

          // Concrete foundation plinth at base (and subterranean skirt below 0)
          float plinth = 1. - smoothstep(.38 - fwWall.y, .48 + fwWall.y, vy);
          albedo = mix(albedo, vec3(.22, .222, .22), plinth * .82);

          if (archKind < 2.5 && vy > .45 && vy < topH - .40) {
            bool isHouse = archKind < .5;
            bool isHigh = archKind > 1.5;
            float bayW = isHigh ? 2.4 : (isHouse ? 2.85 : 2.75);
            float floorH = isHigh ? 3.5 : (isHouse ? 2.65 : 3.0);

            vec2 g = vec2(vMeta.x / bayW, max(0., vy - .45) / floorH);
            vec2 bayId = floor(g);
            vec2 f = fract(g);
            vec2 fwB = fwWall / vec2(bayW, floorH);
            float tinyX = smoothstep(.18, .50, fwB.x);
            float tinyY = smoothstep(.18, .50, fwB.y);

            // Floor spandrel line on mid/high-rise buildings
            if (!isHouse) {
              float slab = (1. - smoothstep(.07 - fwB.y, .13 + fwB.y, f.y)) * (1. - tinyY);
              albedo = mix(albedo, albedo * .74, slab * .65);
              ao *= 1. - .08 * slab;
            }

            float xPad = isHigh ? .17 : (isHouse ? .23 : .19);
            float yLo = isHigh ? .28 : (isHouse ? .32 : .30);
            float yHi = isHigh ? .82 : (isHouse ? .76 : .80);

            float wx = smoothstep(xPad - fwB.x, xPad + fwB.x, f.x) * (1. - smoothstep((1. - xPad) - fwB.x, (1. - xPad) + fwB.x, f.x));
            float wy = smoothstep(yLo - fwB.y, yLo + fwB.y, f.y) * (1. - smoothstep(yHi - fwB.y, yHi + fwB.y, f.y));
            float bayProb = isHouse ? .48 : .86;
            float bayExists = step(1. - bayProb, hash12(bayId + seed * 11.7));
            float avgX = 1. - 2. * xPad;
            float avgY = yHi - yLo;
            float winMask = mix(wx, avgX, tinyX) * mix(wy, avgY, tinyY) * mix(bayExists, bayProb, max(tinyX, tinyY));

            if (winMask > .005) {
              float paneVar = .88 + .24 * hash12(bayId + seed * 23.1);
              vec3 dayGlass = vec3(.032, .048, .074) * paneVar + mix(uHorizon, uMid, .45) * ((isHigh ? .085 : .045) * skyHint);

              float awake = step(.16, fract(seed * 7.31));
              // Realistic Japanese city night window schedule driven by uClock (0..24 JST):
              // shift by +6h so evening -> midnight -> dawn (18:00..07:00) is a single continuous span 0..13.
              float nightHr = mod(mod(uClock, 24.0) + 6.0, 24.0);
              float officeLateDim = smoothstep(3.8, 7.0, nightHr) * (1.0 - smoothstep(10.5, 12.6, nightHr));
              float homeLateDim = smoothstep(4.5, 7.0, nightHr) * (1.0 - smoothstep(10.5, 12.2, nightHr));
              float lateDim = isHigh ? officeLateDim : (isHouse ? homeLateDim : mix(homeLateDim, officeLateDim, 0.5));
              float scheduleGain = mix(1.0, isHigh ? 0.14 : (isHouse ? 0.18 : 0.22), lateDim);
              float baseLit = mix(0.28, 0.62, clamp(uLit, 0.0, 1.0)) * scheduleGain;
              float rate = baseLit * (isHigh ? .54 : (isHouse ? .38 : .46)) * awake;
              float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
              vec2 k0 = vec2(exp2(floor(lod)), 1.);
              vec2 roomCell = floor(bayId / k0);
              float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
              float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);

              // High-rises blend restrained neutral office white + warm amber; houses glow warm golden-amber
              float coolMix = isHouse ? 0.0 : (isHigh ? step(.44, hash12(bayId + seed * 5.9)) : step(.68, hash12(bayId + seed * 5.9)));
              vec3 glowCol = mix(vec3(1.0, .54, .20), vec3(.90, .88, .82), coolMix * .64);

              vec3 glassCol = dayGlass;
              if (uCity > .02 && litRoom > .5 && (winMask > .26 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                glassCol = mix(dayGlass, glowCol, smoothstep(.05, .40, uCity));
                float camDist = length(vWorld - cameraPosition);
                float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                float emitGain = (isHigh ? .46 : (isHouse ? .36 : .42)) * mix(1.0, 0.72, lateDim) * distFade * farWallDamp * shimmer;
                emit = glowCol * (litRoom * winMask * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
              }
              albedo = mix(albedo, glassCol, winMask);
              ao *= mix(1., f.y > .68 ? .52 : .64, winMask);
              glassSpecMask = winMask * (isHigh ? 1.24 : (isHouse ? .65 : .95));
            }
          }
        }

        // Seasonal snow cover on upward-facing roofs
        float snowCov = 0.;
        if (uSnow > .001 && n.y > .70) {
          float rawSnow = snowCoverFrom(n, vWorld, 0., vnoise(vWorld.xz * .045 + 3.7));
          snowCov = smoothstep(.38, .60, rawSnow);
          if (snowCov > .01) albedo = snowMixAlbedo(albedo, vWorld, snowCov);
        }

        vec3 lit = shade(albedo, n, vWorld, sh);

        // Option-B directional face contrast (balanced cardinal readability under AgX)
        float sunT = max(dot(n, uSunDir), 0.) * sh;
        vec3 an = abs(n);
        float faceK = n.y > .5 ? 1.0 : (n.y < -.5 ? .52 : (an.x >= an.z ? .86 : .74));
        lit *= mix(1., faceK, .48 * (1. - .58 * sunT));
        float aoFactor = clamp(ao, .42, 1.0);
        float dayAo = smoothstep(-.02, .22, uSunDir.y) * (1. - uCity);
        vec3 aoTint = mix(vec3(aoFactor), mix(vec3(.88, .94, 1.06), vec3(1.), aoFactor) * aoFactor, dayAo);
        lit *= aoTint;
        lit *= 1. - .07 * seam;

        if (snowCov > .01) {
          lit = applySnowShading(lit, n, vWorld, sh, snowCov);
        }

        // Cool cyan-teal nocturnal shadow floor matching Kyoto's crisp dark building contrast
        lit += albedo * vec3(.015, .020, .032) * uCity * aoFactor * faceK;

        // Soft highlight compression tuned for AgX diffuse highlight shoulder
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > .92) {
          float compressed = .92 + .26 * (1. - exp(-(litPeak - .92) * 1.8));
          lit *= compressed / litPeak;
        }

        // View-dependent Fresnel sky reflection + crisp solar glint on architectural glass windows (matching voxel-buildings.ts)
        if (glassSpecMask > .001 && uCity < .99) {
          vec3 viewW = normalize(vWorld - cameraPosition);
          float ndotv = clamp(dot(-viewW, n), 0., 1.);
          float omv = 1. - ndotv;
          float omv2 = omv * omv;
          float fres = .08 + .62 * (omv2 * omv2 * omv);
          vec3 reflDir = reflect(viewW, n);
          reflDir.y = clamp(reflDir.y + .06, .01, 1.);
          vec3 rNorm = normalize(reflDir);
          vec3 skyRefl = skyColor(rNorm);
          float sunGlint = pow(max(dot(rNorm, uSunDir), 0.), 64.) * .55 * sh;
          lit += (skyRefl * fres * .46 + uSunLight * sunGlint) * glassSpecMask * (1. - uCity);
        }

        gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-voxel-building-v2';
  return mat;
}

function createNationwideRibbonMaterial(
  env: SceneEnv,
  uOriginMod: { value: THREE.Vector2 },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, uOriginMod },
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aKind; // 0 = road deck, 1 = rail track, 2 = concrete viaduct fascia/pier
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vKind;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vKind = aKind;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      uniform vec2 uOriginMod;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vKind;
      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        float fp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
        vec3 baseCol = vColor;
        // Subtle Option-B directional contrast on vertical concrete viaduct fascia & piers
        if (vKind > 1.5) {
          vec3 an = abs(n);
          float faceK = n.y > .5 ? 1.0 : (n.y < -.5 ? .58 : (an.x >= an.z ? .88 : .76));
          baseCol *= faceK;
        }
        vec3 col = shade(seasonalSurface(baseCol, n, vWorld), n, vWorld, sh);
        vec3 emit = vec3(0.);
        // ONLY road top decks (vKind < 0.5 && upward normal) receive warm streetlight pools;
        // railway tracks (vKind ~ 1.0) and viaduct concrete sides/piers (vKind ~ 2.0) stay clean!
        if (uCity > .01 && vKind < .5 && n.y > .5) {
          vec2 cell = (vWorld.xz + uOriginMod) / 26.;
          float s = hash12(floor(cell));
          vec2 d = fract(cell) - .5;
          float pool = exp(-dot(d, d) * 18.) * step(.42, s);
          float soft = mix(pool, .26, smoothstep(4., 15., fp));
          vec3 lamp = mix(vec3(1., .68, .36), vec3(1., .86, .64), step(.66, s));
          emit = lamp * (.004 + .018 * soft) * uCity * cityLightShimmer(vWorld);
        }
        gl_FragColor = vec4(applyHaze(col, emit, vWorld), 1.);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-ribbon-v2';
  return mat;
}

function createNationwideWaterMaterial(
  env: SceneEnv,
  uOriginMod: { value: THREE.Vector2 },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, uOriginMod },
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -3,
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      uniform vec2 uOriginMod;
      varying vec3 vWorld;

      vec2 riverWaveGrad(vec2 p, vec2 drift, float med, float broad) {
        const mat2 R1 = mat2(0.80, -0.60, 0.60, 0.80);
        const mat2 R2 = mat2(0.54, 0.84, -0.84, 0.54);
        vec2 warp = vec2(vnoise(p * 0.025 + drift * 0.22), vnoise(p * 0.025 - drift * 0.19 + 13.7)) - 0.5;
        vec2 q0 = p + warp * 6.0;
        vec2 g = vec2(0.0);
        if (broad > 0.001) {
          g += (vnoiseD(R1 * (q0 * 0.044) + drift * 0.38).yz * R1) * (0.044 * 1.15 * broad);
          g += (vnoiseD(R2 * (q0 * 0.095) - drift * 0.44 + 9.4).yz * R2) * (0.095 * 0.60 * broad);
        }
        if (med > 0.001) {
          g += (vnoiseD(R1 * (q0 * 0.22) + drift * 0.82 + 24.1).yz * R1) * (0.22 * 0.34 * med);
        }
        return g;
      }

      void main() {
        vec2 q = vWorld.xz + uOriginMod;
        float fp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
        float broad = 1.0 - smoothstep(2.0, 16.0, fp);
        float med = 1.0 - smoothstep(0.4, 4.5, fp);
        vec2 drift = vec2(uTime * 0.34, uTime * 0.24);
        float gust = 0.58 + 0.62 * vnoise(q * 0.0015 + vec2(uTime * 0.014, -uTime * 0.01));
        vec2 slope = riverWaveGrad(q, drift, med, broad) * 0.10 * gust;
        vec3 n = normalize(vec3(slope.x, 1.0, slope.y));
        vec3 view = normalize(vWorld - cameraPosition);
        vec3 r = reflect(view, n);
        r.y = clamp(abs(r.y) + 0.02, 0.015, 1.0);
        vec3 rn = normalize(r);
        float facing = clamp(dot(-view, n), 0.0, 1.0);
        float fres = 0.055 + 0.84 * pow(1.0 - facing, 4.2);

        vec3 sky = skyColor(rn);
        if (rn.y > 0.04) {
          vec2 cloudUv = q * 0.000035 + rn.xz / max(rn.y + 0.18, 0.22) * 0.75 + vec2(uTime * 0.0014, 0.0);
          float cMask = smoothstep(0.46, 0.78, fbm(cloudUv * 2.1)) * smoothstep(0.04, 0.28, rn.y) * (1.0 - smoothstep(0.55, 0.95, rn.y));
          vec3 cCol = mix(uCloudLight * 0.88 + uHorizon * 0.25, uHorizon * 0.45, uCity);
          sky = mix(sky, cCol, cMask * 0.40);
        }

        float csh = cloudShadow(vWorld);
        float az = atan(rn.x, rn.z);
        float sill = 1.0 - smoothstep(0.03, 0.10, rn.y);
        vec3 shoreCol = vec3(0.08, 0.095, 0.105) * (skyLight(vec3(0.0, 0.7, 0.7)) + uSunLight * max(uSunDir.y, 0.0) * 0.45 * csh);
        if (uCity > 0.01) {
          float cityBand = exp(-rn.y * 12.0) * (0.45 + 0.55 * vnoise(vec2(az * 14.0 + q.x * 0.0025, q.y * 0.0025)));
          float rippleGlow = 0.55 + 0.45 * sin(q.x * 0.18 + q.y * 0.14 + uTime * 2.1 + slope.x * 16.0);
          vec3 nightTint = mix(vec3(1.0, 0.62, 0.28), vec3(0.75, 0.88, 1.0), vnoise(q * 0.012 + 3.1) * 0.42);
          shoreCol += nightTint * cityBand * rippleGlow * uCity * 0.22;
        }
        vec3 envRefl = mix(sky, shoreCol, sill * 0.55);

        vec3 ambient = skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * csh;
        float unresolved = clamp((1.0 - med) * 0.48 + (1.0 - broad) * 0.52, 0.0, 1.0);
        vec3 deepCol = vec3(0.012, 0.036, 0.048) * ambient;
        vec3 col = mix(deepCol, envRefl, fres * mix(1.0, 0.88, unresolved));

        float sunDot = max(dot(rn, uSunDir), 0.0);
        float moonDot = max(dot(rn, uMoonDir), 0.0);
        float tight = mix(160.0, 52.0, unresolved);
        float broadExp = mix(24.0, 16.0, unresolved);
        col += uSunLight * csh * (pow(sunDot, tight) * mix(0.55, 0.24, unresolved) + pow(sunDot, broadExp) * 0.065);
        col += uMoonLight * (pow(moonDot, tight) * mix(2.6, 1.1, unresolved) + pow(moonDot, broadExp) * 0.26);

        gl_FragColor = vec4(applyHaze(col, vec3(0.0), vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-water-v1';
  return mat;
}

function createSkylineBeaconMaterial(env: SceneEnv): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      attribute vec2 aBeacon; // x: phase [0..1], y: 1 = medium flashing, 0 = steady low
      varying float vPower;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 mv = viewMatrix * wp;
        float dist = max(40., -mv.z);
        float night = smoothstep(.14, .62, uCity);
        bool isMedium = aBeacon.y > .5;
        float pulse = isMedium
          ? (.14 + .86 * pow(.5 + .5 * sin(uTime * 3.1 + aBeacon.x * 6.28318), 3.0))
          : (.84 + .16 * sin(uTime * 1.4 + aBeacon.x * 12.566));
        float distFade = 1. - smoothstep(12000., 52000., dist);
        float tr = hazeTransmittance(wp.xyz);
        vPower = night * pulse * distFade * mix(.35, 1.0, tr) * (isMedium ? 1.15 : 0.72);
        float pxSize = clamp(2400. / dist, isMedium ? 3.2 : 2.4, isMedium ? 11.0 : 7.5);
        gl_PointSize = vPower > .01 ? pxSize : 0.0;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vPower;
      void main() {
        if (vPower <= .01) discard;
        vec2 c = gl_PointCoord - .5;
        float r2 = dot(c, c) * 4.0;
        if (r2 > 1.0) discard;
        float core = exp(-r2 * 4.8);
        float halo = (1.0 - r2) * (1.0 - r2) * 0.42;
        vec3 col = mix(vec3(1.0, 0.06, 0.03), vec3(1.0, 0.55, 0.35), core * .55);
        gl_FragColor = vec4(col * (core + halo) * vPower, 1.0);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'nationwide-skyline-beacon-v1';
  return mat;
}

/* ---------- Geometry Builders ---------- */

function voxelMeshToBufferGeometry(raw: CompiledMvtVoxelMesh): THREE.BufferGeometry | null {
  if (raw.triangleCount <= 0 || raw.vertexCount <= 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(raw.positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(raw.normals, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(raw.colors, 3));
  geo.setAttribute('aMeta', new THREE.BufferAttribute(raw.meta, 4));
  // Worker already packs Uint16Array directly when vertexCount <= 65535 (zero main-thread conversion).
  if (raw.indices instanceof Uint16Array || raw.vertexCount > 65535) {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  releaseGeometryOnUpload(geo);
  return geo;
}

function ribbonMeshToBufferGeometry(raw: CompiledMvtRibbonMesh): THREE.BufferGeometry | null {
  if (raw.triangleCount <= 0 || raw.vertexCount <= 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(raw.positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(raw.normals, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(raw.colors, 3));
  geo.setAttribute('aKind', new THREE.BufferAttribute(raw.kinds, 1));
  if (raw.indices instanceof Uint16Array || raw.vertexCount > 65535) {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  releaseGeometryOnUpload(geo);
  return geo;
}

function waterMeshToBufferGeometry(raw: CompiledMvtWaterMesh): THREE.BufferGeometry | null {
  if (raw.triangleCount <= 0 || raw.vertexCount <= 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(raw.positions, 3));
  if (raw.indices instanceof Uint16Array || raw.vertexCount > 65535) {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  releaseGeometryOnUpload(geo);
  return geo;
}

function sampleElevationGridForTile(
  x: number,
  y: number,
  zoom: number,
  groundAt: (wx: number, wz: number) => number,
): Float32Array {
  const info = tileBoundsInfo(x, y, zoom);
  const stride = ELEV_GRID_N + 1;
  const out = new Float32Array(stride * stride);
  const lonSpan = info.east - info.west;
  const latSpan = info.north - info.south;
  for (let j = 0; j <= ELEV_GRID_N; j++) {
    const lat = info.south + (latSpan * j) / ELEV_GRID_N;
    for (let i = 0; i <= ELEV_GRID_N; i++) {
      const lon = info.west + (lonSpan * i) / ELEV_GRID_N;
      const lp = toLocal(lat, lon);
      const h = groundAt(lp.x, lp.z);
      out[j * stride + i] = Number.isFinite(h) ? h : 0;
    }
  }
  return out;
}

/* ---------- Main Controller ---------- */

interface ResidentTileEntry {
  key: string;
  numKey: number;
  x: number;
  y: number;
  centerWx: number;
  centerWz: number;
  buildingCount: number;
  bakedGroundY: number;
  yOffset: number;
  group: THREE.Group;
  geometries: THREE.BufferGeometry[];
  geoBytes: number;
  colliderSourceId: string | null;
  rawColliders: Float32Array | null;
  roadPathEntry: LoadedRoadPathTile | null;
  simplifiedForLowTier: boolean;
  upgradingDetail: boolean;
  lastUsedFrame: number;
  fromPreload: boolean;
  epoch: number;
}

interface PendingJob {
  id: number;
  key: string;
  x: number;
  y: number;
  bakedGroundY: number;
  workerIdx: number; // -1 for main-thread fallback
  controller?: AbortController;
  preloaded: boolean;
  epoch: number;
  waiters: (() => void)[];
}

interface QueuedTileUpload {
  key: string;
  x: number;
  y: number;
  bakedGroundY: number;
  epoch: number;
  tile: CompiledMvtVoxelTile;
}

interface CityPreloadSession {
  epoch: number;
  maxPreloadConc: number;
  maxTotalConc: number;
  queue: Array<{ x: number; y: number; key: string }>;
  inFlightKeys: Set<string>;
  settled: boolean;
  signal?: AbortSignal;
  onSignalAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  resolve: () => void;
}

interface SkylineGroundProbe {
  wx: number;
  wz: number;
  bakedY: number;
}

function tileNumKey(tx: number, ty: number): number {
  return ty * 65536 + tx;
}

function resolveWorkerPoolSize(tier: number): number {
  const hwCores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 4;
  return tier <= 1 || hwCores <= 4 ? 1 : 2;
}

function resolveBlobCacheLimit(tier: number, hint?: number): number {
  if (tier <= 1) return Math.min(64, hint && hint > 0 ? Math.max(16, Math.round(hint)) : 64);
  return clamp(Math.round(hint ?? 256), 64, 256);
}

export function createNationwideCity(
  env: SceneEnv,
  opts: NationwideCityOptions = {},
): NationwideCityController {
  const kansaiBox = opts.kansaiBox ?? DEFAULT_KANSAI_BOX;
  const skylineUrl = opts.skylineUrl ?? '/japan/skyline-cores.json';
  const bvmapBaseUrl = opts.bvmapBaseUrl ?? GSI_BVMAP_BASE_URL;
  const collider = opts.collider;
  const userIsExcluded = opts.isExcluded;
  const exclusionCircles = buildSerializableExclusionCircles();
  const exclusionObbs = buildSerializableExclusionObbs();
  const builtInExcluded = createExclusionMatcher(exclusionCircles, exclusionObbs);
  const isBuildingExcluded = userIsExcluded
    ? (wx: number, wz: number) => builtInExcluded(wx, wz) || userIsExcluded(wx, wz)
    : builtInExcluded;

  const group = new THREE.Group();
  group.name = 'nationwide-city';

  const skylineGroup = new THREE.Group();
  skylineGroup.name = 'nationwide-skyline';
  group.add(skylineGroup);

  const cityTilesGroup = new THREE.Group();
  cityTilesGroup.name = 'nationwide-mvt-tiles';
  group.add(cityTilesGroup);

  const uOriginMod = { value: new THREE.Vector2(0, 0) };
  const buildingMat = createNationwideBuildingMaterial(env);
  const ribbonMat = createNationwideRibbonMaterial(env, uOriginMod);
  const waterMat = createNationwideWaterMaterial(env, uOriginMod);
  const beaconMat = createSkylineBeaconMaterial(env);

  let disposed = false;
  let frameCounter = 0;
  let nextJobId = 1;
  let currentTier = 2;
  let currentBlobCacheLimit = 256;
  let lastMaxCityTiles = 36;
  let lastMaxConcurrency = 6;
  let activeLimits: TileBudgetLimits = computeTileBudgetLimits(currentTier, 0, lastMaxCityTiles);

  // Unified failure tracker, region epoch cancellation, and telemetry counters
  const failureTracker = createTileFailureTracker({ maxEntries: 1024 });
  const requestEpoch = createRegionRequestEpoch();
  const activeTileColliderIds = new Set<string>();
  let skylineColliderActive = false;
  let skylineGeoBytes = 0;
  let abortedRequests = 0;
  let discardedLateResults = 0;
  let evictedTiles = 0;
  let culledSmallBuildings = 0;
  let activePreload: CityPreloadSession | null = null;

  const handleWindowOnline = () => {
    if (!disposed) failureTracker.resetOnReconnect();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', handleWindowOnline);
  }

  // Floating-origin tracking
  let currentOrigin: RenderOriginLike = { ox: 0, oz: 0, sx: 1, sy: 1 };
  let syncedOx = NaN;
  let syncedOz = NaN;
  let lastRegionWx = NaN;
  let lastRegionWz = NaN;
  let lastGroundAt: (wx: number, wz: number) => number = () => 0;
  let groundAtSupplied = false;
  let hasRealGroundAt = false;
  let skylineBuiltWithFallbackGround = false;

  // Lazy skyline state + flat zero-GC CBD density table ([wx, wz, outerR, invOuterR, weight] per CBD)
  let skylineData: SkylineCoresData | null = null;
  let cbdDensityTable = new Float64Array(0);
  let skylineLoadPromise: Promise<SkylineCoresData | null> | null = null;
  let skylineAnchorWx = NaN;
  let skylineAnchorWz = NaN;
  let skylineBakedGroundY = NaN;
  let skylineGroundProbes: SkylineGroundProbe[] = [];
  let lastSkylineGroundCheckFrame = 0;
  let skylineMesh: THREE.Mesh | null = null;
  let skylineBeacons: THREE.Points | null = null;
  let skylineTowerCount = 0;
  let skylineNeedsRebuild = false;
  let skylineDeferredFrames = 0;

  // Streaming z16 tile state
  const resident = new Map<string, ResidentTileEntry>();
  const residentByNumKey = new Map<number, ResidentTileEntry>();
  const loadedRoadPaths: LoadedRoadPathTile[] = [];
  let tileReseatIter: IterableIterator<ResidentTileEntry> | null = null;
  const pendingByKey = new Map<string, PendingJob>();
  const pendingById = new Map<number, PendingJob>();
  const pendingUploads: QueuedTileUpload[] = [];
  const pendingUploadKeys = new Set<string>();
  const mainThreadBlobCache = new Map<string, Uint8Array | null>();

  // Lazy worker pool
  let workers: (Worker | null)[] = [];
  let workersInitialized = false;
  let workerRR = 0;
  let lastCamFx = 0;
  let lastCamFy = 0;
  let lastEyeFx = 0;
  let lastEyeFy = 0;
  let lastEvictRadiusTiles = 4;

  function rebuildCbdDensityTable(): void {
    const cbds = skylineData?.cbds;
    if (!cbds || cbds.length === 0) {
      cbdDensityTable = new Float64Array(0);
      return;
    }
    const tbl = new Float64Array(cbds.length * 5);
    for (let i = 0; i < cbds.length; i++) {
      const c = cbds[i];
      const lp = toLocal(c.lat, c.lon);
      const outerR = Math.max(400, c.radiusM * 2.2);
      const weight = clamp(c.coreH / 180, 0.55, 1.0);
      const off = i * 5;
      tbl[off] = lp.x;
      tbl[off + 1] = lp.z;
      tbl[off + 2] = outerR;
      tbl[off + 3] = 1 / outerR;
      tbl[off + 4] = weight;
    }
    cbdDensityTable = tbl;
  }

  function recordEmptyTile(key: string): void {
    failureTracker.record(key, 'empty', Date.now());
  }

  function sendInitToWorkers(): void {
    const msg: NationwideCityWorkerRequest = {
      type: 'init',
      cbds: skylineData?.cbds ?? [],
      towers: skylineData?.towers ?? [],
      exclusionCircles,
      exclusionObbs,
      maxBlobCacheEntries: currentBlobCacheLimit,
    };
    for (let i = 0; i < workers.length; i++) {
      workers[i]?.postMessage(msg);
    }
  }

  function ensureSkylineLoaded(): Promise<SkylineCoresData | null> {
    if (skylineData) return Promise.resolve(skylineData);
    if (skylineLoadPromise) return skylineLoadPromise;
    skylineLoadPromise = (async () => {
      try {
        const res = await fetch(skylineUrl);
        if (!res.ok) throw new Error(`skyline-cores HTTP ${res.status}`);
        const parsed = (await res.json()) as SkylineCoresData;
        if (disposed) return null;
        if (parsed && Array.isArray(parsed.cbds) && Array.isArray(parsed.towers)) {
          skylineData = parsed;
          rebuildCbdDensityTable();
          skylineNeedsRebuild = true;
          sendInitToWorkers();
          return parsed;
        }
        return null;
      } catch {
        skylineLoadPromise = null;
        return null;
      }
    })();
    return skylineLoadPromise;
  }

  function syncOriginPositions(origin: RenderOriginLike): void {
    currentOrigin = { ox: origin.ox, oz: origin.oz, sx: origin.sx, sy: origin.sy };
    if (syncedOx === origin.ox && syncedOz === origin.oz) return;
    syncedOx = origin.ox;
    syncedOz = origin.oz;
    const modPos = (v: number, m: number) => ((v % m) + m) % m;
    uOriginMod.value.set(modPos(origin.ox, 2600), modPos(origin.oz, 2600));
    if (Number.isFinite(skylineAnchorWx) && Number.isFinite(skylineAnchorWz)) {
      skylineGroup.position.set(skylineAnchorWx - origin.ox, 0, skylineAnchorWz - origin.oz);
    }
    for (const entry of resident.values()) {
      entry.group.position.set(entry.centerWx - origin.ox, entry.yOffset, entry.centerWz - origin.oz);
    }
  }

  function registerTileColliders(
    colliderSourceId: string,
    rawColliders: Float32Array,
    yOffset: number,
  ): void {
    if (!collider || rawColliders.length < 6) return;
    const count = Math.floor(rawColliders.length / 6);
    const aabbs: ColliderPrimitive[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const off = i * 6;
      const wx = rawColliders[off];
      const wz = rawColliders[off + 1];
      const hw = rawColliders[off + 2];
      const hd = rawColliders[off + 3];
      const baseY = rawColliders[off + 4] + yOffset;
      const topY = rawColliders[off + 5] + yOffset;
      aabbs[i] = {
        kind: 'aabb',
        minX: wx - hw,
        minY: baseY,
        minZ: wz - hd,
        maxX: wx + hw,
        maxY: topY,
        maxZ: wz + hd,
      };
    }
    collider.registerPrimitiveSource(colliderSourceId, aabbs);
    activeTileColliderIds.add(colliderSourceId);
  }

  function reseatResidentTile(
    entry: ResidentTileEntry,
    groundAt: (wx: number, wz: number) => number,
  ): boolean {
    const newG = sampleGround(groundAt, entry.centerWx, entry.centerWz);
    const deltaY = newG - entry.bakedGroundY;
    if (Math.abs(deltaY) <= GROUND_RESEAT_EPS_M) return false;
    hasRealGroundAt = true;
    entry.yOffset += deltaY;
    entry.bakedGroundY = newG;
    entry.group.position.y = entry.yOffset;
    if (entry.roadPathEntry) entry.roadPathEntry.yOffset = entry.yOffset;
    if (entry.colliderSourceId && entry.rawColliders) {
      registerTileColliders(entry.colliderSourceId, entry.rawColliders, entry.yOffset);
    }
    return true;
  }

  function skylineGroundDrifted(groundAt: (wx: number, wz: number) => number): boolean {
    if (
      !Number.isFinite(skylineAnchorWx) ||
      !Number.isFinite(skylineAnchorWz) ||
      !Number.isFinite(skylineBakedGroundY)
    ) {
      return false;
    }
    if (
      Math.abs(sampleGround(groundAt, skylineAnchorWx, skylineAnchorWz) - skylineBakedGroundY) >
      GROUND_RESEAT_EPS_M
    ) {
      return true;
    }
    for (let i = 0; i < skylineGroundProbes.length; i++) {
      const p = skylineGroundProbes[i];
      if (Math.abs(sampleGround(groundAt, p.wx, p.wz) - p.bakedY) > GROUND_RESEAT_EPS_M) {
        return true;
      }
    }
    return false;
  }

  function clearSkylineMeshes(): void {
    if (skylineMesh) {
      skylineGroup.remove(skylineMesh);
      skylineMesh.geometry.dispose();
      skylineMesh = null;
    }
    if (skylineBeacons) {
      skylineGroup.remove(skylineBeacons);
      skylineBeacons.geometry.dispose();
      skylineBeacons = null;
    }
    skylineTowerCount = 0;
    skylineGeoBytes = 0;
    skylineBakedGroundY = NaN;
    skylineGroundProbes = [];
    if (skylineColliderActive) {
      collider?.unregisterSource(SKYLINE_COLLIDER_SOURCE_ID);
      skylineColliderActive = false;
    } else {
      collider?.unregisterSource(SKYLINE_COLLIDER_SOURCE_ID);
    }
  }

  function rebuildSkylineBatch(
    anchorWx: number,
    anchorWz: number,
    radiusM: number,
    groundAt: (wx: number, wz: number) => number,
  ): void {
    if (!skylineData || disposed) return;
    clearSkylineMeshes();
    skylineAnchorWx = anchorWx;
    skylineAnchorWz = anchorWz;
    skylineBakedGroundY = sampleGround(groundAt, anchorWx, anchorWz);
    if (Math.abs(skylineBakedGroundY) > GROUND_RESEAT_EPS_M) {
      hasRealGroundAt = true;
    }
    lastSkylineGroundCheckFrame = frameCounter;
    skylineNeedsRebuild = false;
    skylineDeferredFrames = 0;

    const rSq = radiusM * radiusM;
    const nearby: SkylineTower[] = [];
    for (let i = 0; i < skylineData.towers.length; i++) {
      const t = skylineData.towers[i];
      const lp = toLocal(t.lat, t.lon);
      if (pointInBox(lp.x, lp.z, kansaiBox)) continue;
      if (isBuildingExcluded(lp.x, lp.z)) continue;
      const dx = lp.x - anchorWx;
      const dz = lp.z - anchorWz;
      if (dx * dx + dz * dz <= rSq) nearby.push(t);
    }

    if (nearby.length === 0) {
      skylineGroup.visible = false;
      return;
    }

    const probeCount = Math.min(4, nearby.length);
    const probes: SkylineGroundProbe[] = [];
    for (let p = 0; p < probeCount; p++) {
      const idx = Math.floor((p * nearby.length) / probeCount);
      const t = nearby[idx];
      const lp = toLocal(t.lat, t.lon);
      const bakedY = sampleGround(groundAt, lp.x, lp.z);
      if (Math.abs(bakedY) > GROUND_RESEAT_EPS_M) hasRealGroundAt = true;
      probes.push({ wx: lp.x, wz: lp.z, bakedY });
    }
    skylineGroundProbes = probes;

    const compiled = buildSkylineBatchMesh(nearby, anchorWx, anchorWz, groundAt);
    let batchGeoBytes = 0;
    const geo = voxelMeshToBufferGeometry(compiled.mesh);
    if (geo) {
      batchGeoBytes += estimateGeometryByteSize([
        compiled.mesh.positions,
        compiled.mesh.normals,
        compiled.mesh.colors,
        compiled.mesh.meta,
        compiled.mesh.indices,
      ]);
      skylineMesh = new THREE.Mesh(geo, buildingMat);
      skylineMesh.name = 'nationwide-skyline-towers';
      skylineMesh.layers.enable(SHADOW_LAYER);
      skylineGroup.add(skylineMesh);
    }

    if (compiled.beaconPositions.length > 0) {
      batchGeoBytes += estimateGeometryByteSize([compiled.beaconPositions, compiled.beaconMeta]);
      const bGeo = new THREE.BufferGeometry();
      bGeo.setAttribute('position', new THREE.BufferAttribute(compiled.beaconPositions, 3));
      bGeo.setAttribute('aBeacon', new THREE.BufferAttribute(compiled.beaconMeta, 2));
      bGeo.computeBoundingSphere();
      releaseGeometryOnUpload(bGeo);
      skylineBeacons = new THREE.Points(bGeo, beaconMat);
      skylineBeacons.name = 'nationwide-skyline-beacons';
      skylineGroup.add(skylineBeacons);
    }
    skylineGeoBytes = batchGeoBytes;

    if (collider && compiled.colliders.length > 0) {
      const prims: ColliderPrimitive[] = compiled.colliders.map((c) => ({
        kind: 'obb',
        x: c.wx,
        z: c.wz,
        hx: c.hx,
        hz: c.hz,
        angle: c.yawRad,
        yBase: c.baseY,
        yTop: c.topY,
      }));
      collider.registerPrimitiveSource(SKYLINE_COLLIDER_SOURCE_ID, prims);
      skylineColliderActive = true;
    }

    skylineTowerCount = compiled.towerCount;
    skylineGroup.position.set(anchorWx - currentOrigin.ox, 0, anchorWz - currentOrigin.oz);
    skylineGroup.visible = true;
  }

  function evictTile(key: string, countAsEviction = true): void {
    const entry = resident.get(key);
    if (!entry) return;
    resident.delete(key);
    residentByNumKey.delete(entry.numKey);
    if (entry.roadPathEntry) {
      const idx = loadedRoadPaths.indexOf(entry.roadPathEntry);
      if (idx >= 0) {
        const last = loadedRoadPaths.length - 1;
        if (idx !== last) loadedRoadPaths[idx] = loadedRoadPaths[last];
        loadedRoadPaths.pop();
      }
      entry.roadPathEntry = null;
    }
    entry.rawColliders = null;
    cityTilesGroup.remove(entry.group);
    for (let i = 0; i < entry.geometries.length; i++) {
      entry.geometries[i].dispose();
    }
    if (entry.colliderSourceId) {
      if (collider) collider.unregisterSource(entry.colliderSourceId);
      activeTileColliderIds.delete(entry.colliderSourceId);
    }
    if (countAsEviction) evictedTiles++;
  }

  function finishPreloadSession(session: CityPreloadSession, abortInFlight: boolean): void {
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
        if (job.epoch === session.epoch && job.preloaded) {
          cancelPending(job);
        }
      }
      session.inFlightKeys.clear();
    } else {
      for (const job of Array.from(pendingById.values())) {
        if (job.epoch === session.epoch && job.preloaded) {
          job.preloaded = false;
        }
      }
    }

    if (activePreload === session) activePreload = null;
    session.resolve();
  }

  function maybeCompletePreloadSession(session: CityPreloadSession | null): void {
    if (!session || session.settled) return;
    if (session.queue.length === 0 && session.inFlightKeys.size === 0) {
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

    const nowMs = Date.now();
    while (
      session.queue.length > 0 &&
      session.inFlightKeys.size < session.maxPreloadConc &&
      pendingByKey.size < session.maxTotalConc
    ) {
      const next = session.queue.shift()!;
      if (resident.has(next.key) || !failureTracker.canAttempt(next.key, nowMs)) continue;
      if (pendingUploadKeys.has(next.key)) {
        for (let q = 0; q < pendingUploads.length; q++) {
          if (pendingUploads[q].key === next.key) {
            const item = pendingUploads.splice(q, 1)[0];
            pendingUploadKeys.delete(next.key);
            if (requestEpoch.isCurrent(item.epoch)) {
              commitTileUpload(item.key, item.bakedGroundY, item.tile, item.epoch, true);
            } else {
              discardedLateResults++;
            }
            break;
          }
        }
        if (resident.has(next.key)) continue;
      }
      const existing = pendingByKey.get(next.key);
      if (existing) {
        if (existing.epoch === session.epoch) {
          existing.preloaded = true;
          session.inFlightKeys.add(next.key);
        }
        continue;
      }
      const job = dispatchTile(next.x, next.y, lastGroundAt, true, session.epoch);
      if (job && pendingById.has(job.id)) {
        session.inFlightKeys.add(next.key);
      }
    }

    maybeCompletePreloadSession(session);
  }

  function settlePending(job: PendingJob): void {
    pendingById.delete(job.id);
    if (pendingByKey.get(job.key) === job) pendingByKey.delete(job.key);
    if (activePreload && job.epoch === activePreload.epoch) {
      activePreload.inFlightKeys.delete(job.key);
    }
    const existing = resident.get(job.key);
    if (existing && existing.upgradingDetail) existing.upgradingDetail = false;
    for (let i = 0; i < job.waiters.length; i++) {
      try {
        job.waiters[i]();
      } catch {
        // Ignore waiter errors
      }
    }
    job.waiters.length = 0;
  }

  function cancelPending(job: PendingJob): void {
    abortedRequests++;
    if (job.workerIdx >= 0 && workers[job.workerIdx]) {
      const msg: NationwideCityWorkerRequest = { type: 'cancel', id: job.id };
      workers[job.workerIdx]!.postMessage(msg);
    }
    job.controller?.abort();
    settlePending(job);
  }

  function abortOlderEpochWork(): void {
    const curEpoch = requestEpoch.current;
    if (activePreload && activePreload.epoch < curEpoch) {
      finishPreloadSession(activePreload, true);
    }
    for (const job of Array.from(pendingById.values())) {
      if (job.epoch < curEpoch) {
        cancelPending(job);
      }
    }
    for (let i = pendingUploads.length - 1; i >= 0; i--) {
      if (pendingUploads[i].epoch < curEpoch) {
        const item = pendingUploads.splice(i, 1)[0];
        pendingUploadKeys.delete(item.key);
        discardedLateResults++;
      }
    }
  }

  function enforceResidentHardCap(hardCap: number): void {
    const cap = Math.max(0, Math.floor(hardCap));
    if (cap === 0) {
      for (const key of Array.from(resident.keys())) {
        evictTile(key, true);
      }
      return;
    }
    if (resident.size <= cap) return;
    const entries = Array.from(resident.values()).sort((a, b) => {
      const da = Math.hypot(a.x + 0.5 - lastEyeFx, a.y + 0.5 - lastEyeFy);
      const db = Math.hypot(b.x + 0.5 - lastEyeFx, b.y + 0.5 - lastEyeFy);
      return db - da || a.lastUsedFrame - b.lastUsedFrame;
    });
    const toDrop = resident.size - cap;
    for (let i = 0; i < toDrop && i < entries.length; i++) {
      evictTile(entries[i].key, true);
    }
  }

  function commitTileUpload(
    key: string,
    bakedGroundYInit: number,
    rawTile: CompiledMvtVoxelTile,
    epoch: number,
    skipRangeCheck = false,
  ): boolean {
    if (disposed || !requestEpoch.isCurrent(epoch) || activeLimits.hardMaxTiles <= 0) {
      if (!disposed) discardedLateResults++;
      return false;
    }

    const distToEyeTiles = Math.hypot(rawTile.x + 0.5 - lastEyeFx, rawTile.y + 0.5 - lastEyeFy);
    const distToCamTiles = Math.hypot(rawTile.x + 0.5 - lastCamFx, rawTile.y + 0.5 - lastCamFy);

    // Drop stale non-preloaded tile if detail eye already moved past eviction radius
    if (!skipRangeCheck && distToEyeTiles > lastEvictRadiusTiles * 1.15) {
      discardedLateResults++;
      return false;
    }

    // Bonus #2: Low-quality distant small-building simplification (never touches near/underfoot/preloaded landing zone!)
    const minProtectedDist = skipRangeCheck ? 0 : Math.min(distToEyeTiles, distToCamTiles);
    const simplifiedRes = simplifyLowTierDistantCityTile(rawTile, currentTier, minProtectedDist);
    const tile = simplifiedRes.tile;
    if (simplifiedRes.culledCount > 0) {
      culledSmallBuildings += simplifiedRes.culledCount;
    }

    if (resident.has(key)) {
      evictTile(key, false);
    }

    const tileGroup = new THREE.Group();
    tileGroup.name = `nationwide-tile-${key}`;
    const geometries: THREE.BufferGeometry[] = [];
    let geoBytes = 0;

    const bldGeo = voxelMeshToBufferGeometry(tile.buildings);
    if (bldGeo) {
      geoBytes += estimateGeometryByteSize([
        tile.buildings.positions,
        tile.buildings.normals,
        tile.buildings.colors,
        tile.buildings.meta,
        tile.buildings.indices,
      ]);
      const bldMesh = new THREE.Mesh(bldGeo, buildingMat);
      bldMesh.name = 'nationwide-tile-buildings';
      bldMesh.layers.enable(SHADOW_LAYER);
      tileGroup.add(bldMesh);
      geometries.push(bldGeo);
    }

    const ribGeo = ribbonMeshToBufferGeometry(tile.ribbons);
    if (ribGeo) {
      geoBytes += estimateGeometryByteSize([
        tile.ribbons.positions,
        tile.ribbons.normals,
        tile.ribbons.colors,
        tile.ribbons.kinds,
        tile.ribbons.indices,
      ]);
      const ribMesh = new THREE.Mesh(ribGeo, ribbonMat);
      ribMesh.name = 'nationwide-tile-ribbons';
      tileGroup.add(ribMesh);
      geometries.push(ribGeo);
    }

    const waterGeo = tile.water ? waterMeshToBufferGeometry(tile.water) : null;
    if (waterGeo) {
      geoBytes += estimateGeometryByteSize([tile.water.positions, tile.water.indices]);
      const waterMesh = new THREE.Mesh(waterGeo, waterMat);
      waterMesh.name = 'nationwide-tile-water';
      tileGroup.add(waterMesh);
      geometries.push(waterGeo);
    }

    if (geometries.length === 0) {
      recordEmptyTile(key);
      return false;
    }

    let bakedGroundY = bakedGroundYInit;
    let yOffset = 0;
    if (groundAtSupplied) {
      const liveG = sampleGround(lastGroundAt, tile.centerWx, tile.centerWz);
      const deltaY = liveG - bakedGroundY;
      if (Math.abs(deltaY) > GROUND_RESEAT_EPS_M) {
        hasRealGroundAt = true;
        yOffset = deltaY;
        bakedGroundY = liveG;
      }
    }

    tileGroup.position.set(tile.centerWx - currentOrigin.ox, yOffset, tile.centerWz - currentOrigin.oz);
    cityTilesGroup.add(tileGroup);

    let colliderSourceId: string | null = null;
    let rawColliders: Float32Array | null = null;
    if (collider && tile.colliders.length >= 6) {
      colliderSourceId = `nationwide-mvt:${key}`;
      rawColliders = tile.colliders;
      registerTileColliders(colliderSourceId, rawColliders, yOffset);
    }

    let roadPathEntry: LoadedRoadPathTile | null = null;
    if (tile.roadPaths && tile.roadPaths.pathCount > 0) {
      roadPathEntry = {
        key,
        centerWx: tile.centerWx,
        centerWz: tile.centerWz,
        yOffset,
        points: tile.roadPaths.points,
        spans: tile.roadPaths.spans,
        pathCount: tile.roadPaths.pathCount,
      };
      loadedRoadPaths.push(roadPathEntry);
    }

    const numKey = tileNumKey(tile.x, tile.y);
    const entry: ResidentTileEntry = {
      key,
      numKey,
      x: tile.x,
      y: tile.y,
      centerWx: tile.centerWx,
      centerWz: tile.centerWz,
      buildingCount: tile.buildingCount,
      bakedGroundY,
      yOffset,
      group: tileGroup,
      geometries,
      geoBytes,
      colliderSourceId,
      rawColliders,
      roadPathEntry,
      simplifiedForLowTier: simplifiedRes.simplified,
      upgradingDetail: false,
      lastUsedFrame: frameCounter,
      fromPreload: skipRangeCheck,
      epoch,
    };
    resident.set(key, entry);
    residentByNumKey.set(numKey, entry);
    failureTracker.clearKey(key);

    if (resident.size > activeLimits.hardMaxTiles) {
      enforceResidentHardCap(activeLimits.hardMaxTiles);
    }
    return true;
  }

  function mountCompiledTile(job: PendingJob, tile: CompiledMvtVoxelTile | null, empty: boolean): void {
    const isPreloaded = job.preloaded;
    const key = job.key;
    const bakedGroundY = job.bakedGroundY;
    const jobEpoch = job.epoch;
    settlePending(job);
    if (disposed) return;

    if (!requestEpoch.isCurrent(jobEpoch) || activeLimits.hardMaxTiles <= 0) {
      if (!empty && tile) discardedLateResults++;
      pumpPreloadSession();
      return;
    }

    if (empty || !tile) {
      recordEmptyTile(key);
      pumpPreloadSession();
      return;
    }

    if (isPreloaded) {
      // Preloaded tiles mount immediately so preloadArea() resolves with live meshes & colliders ready.
      commitTileUpload(key, bakedGroundY, tile, jobEpoch, true);
      pumpPreloadSession();
      return;
    }

    // Streaming arrival: enqueue for frame-capped GPU upload so bursts never spike a single frame.
    if (pendingUploadKeys.has(key)) {
      for (let i = 0; i < pendingUploads.length; i++) {
        if (pendingUploads[i].key === key) {
          pendingUploads[i] = { key, x: tile.x, y: tile.y, bakedGroundY, epoch: jobEpoch, tile };
          pumpPreloadSession();
          return;
        }
      }
    }
    pendingUploadKeys.add(key);
    pendingUploads.push({ key, x: tile.x, y: tile.y, bakedGroundY, epoch: jobEpoch, tile });
    pumpPreloadSession();
  }

  function drainUploadQueue(maxUploads: number): number {
    if (pendingUploads.length === 0 || maxUploads <= 0) return 0;
    if (pendingUploads.length > 1) {
      pendingUploads.sort((a, b) => {
        const da = (a.x + 0.5 - lastEyeFx) ** 2 + (a.y + 0.5 - lastEyeFy) ** 2;
        const db = (b.x + 0.5 - lastEyeFx) ** 2 + (b.y + 0.5 - lastEyeFy) ** 2;
        return da - db;
      });
    }
    let committed = 0;
    while (pendingUploads.length > 0 && committed < maxUploads) {
      const item = pendingUploads.shift()!;
      pendingUploadKeys.delete(item.key);
      if (commitTileUpload(item.key, item.bakedGroundY, item.tile, item.epoch, false)) {
        committed++;
      }
    }
    return committed;
  }

  function handleWorkerMessage(ev: MessageEvent<NationwideCityWorkerResponse>): void {
    const data = ev.data;
    if (!data) return;
    const job = pendingById.get(data.id);
    if (!job) {
      if (!disposed && data.type === 'result' && !data.empty && data.tile) {
        discardedLateResults++;
      }
      return;
    }
    if (data.type === 'cancelled') {
      settlePending(job);
      pumpPreloadSession();
      return;
    }
    if (data.type === 'error') {
      const kind = classifyTileError(data.error);
      failureTracker.record(job.key, kind, Date.now());
      settlePending(job);
      pumpPreloadSession();
      return;
    }
    if (data.type === 'result') {
      mountCompiledTile(job, data.tile, data.empty);
    }
  }

  function ensureWorkers(): void {
    if (workersInitialized || disposed) return;
    workersInitialized = true;
    if (typeof Worker !== 'function') return;
    const poolSize = resolveWorkerPoolSize(currentTier);
    for (let i = 0; i < poolSize; i++) {
      try {
        const w = new Worker(new URL('./nationwide-city.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = handleWorkerMessage;
        w.onerror = () => {
          workers[i] = null;
          w.terminate();
          // Fail any pending jobs assigned to this worker cleanly so they can retry
          const nowMs = Date.now();
          for (const job of Array.from(pendingById.values())) {
            if (job.workerIdx === i) {
              failureTracker.record(job.key, 'transient', nowMs);
              settlePending(job);
            }
          }
          pumpPreloadSession();
        };
        workers.push(w);
      } catch {
        // Fallback cleanly to main-thread fetch/compile
      }
    }
    sendInitToWorkers();
  }

  function dispatchMainThreadCompile(job: PendingJob, elevations: Float32Array): void {
    const controller = new AbortController();
    job.controller = controller;
    void (async () => {
      try {
        let raw = mainThreadBlobCache.get(job.key);
        if (raw === undefined) {
          const url = `${bvmapBaseUrl}/${CITY_ZOOM}/${job.x}/${job.y}.pbf`;
          const res = await fetch(url, { signal: controller.signal });
          if (res.status === 404 || res.status === 204) {
            raw = null;
          } else if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
            err.status = res.status;
            throw err;
          } else {
            const bytes = new Uint8Array(await res.arrayBuffer());
            raw = bytes.byteLength > 0 ? bytes : null;
          }
          const cacheCap = Math.min(128, currentBlobCacheLimit);
          while (mainThreadBlobCache.size >= cacheCap) {
            const oldest = mainThreadBlobCache.keys().next().value;
            if (oldest !== undefined) mainThreadBlobCache.delete(oldest);
            else break;
          }
          mainThreadBlobCache.set(job.key, raw);
        }
        if (controller.signal.aborted || disposed) {
          settlePending(job);
          pumpPreloadSession();
          return;
        }
        if (!requestEpoch.isCurrent(job.epoch)) {
          if (raw) discardedLateResults++;
          settlePending(job);
          pumpPreloadSession();
          return;
        }
        if (!raw) {
          mountCompiledTile(job, null, true);
          return;
        }
        const compiled = compileMvtVoxelTile(
          raw,
          job.x,
          job.y,
          CITY_ZOOM,
          { n: ELEV_GRID_N, samples: elevations },
          skylineData?.cbds ?? [],
          {
            skylineTowers: skylineData?.towers,
            isExcluded: isBuildingExcluded,
          },
        );
        const empty =
          compiled.buildingCount === 0 &&
          compiled.ribbons.triangleCount === 0 &&
          compiled.water.triangleCount === 0;
        mountCompiledTile(job, empty ? null : compiled, empty);
      } catch (err) {
        if (!controller.signal.aborted && !disposed) {
          failureTracker.record(job.key, classifyTileError(err), Date.now());
        }
        settlePending(job);
        pumpPreloadSession();
      }
    })();
  }

  function dispatchTile(
    x: number,
    y: number,
    groundAt: (wx: number, wz: number) => number,
    preloaded = false,
    epoch = requestEpoch.current,
  ): PendingJob | null {
    const key = `${CITY_ZOOM}/${x}/${y}`;
    const existing = pendingByKey.get(key);
    if (existing) {
      if (preloaded && existing.epoch === epoch) existing.preloaded = true;
      return existing;
    }

    ensureWorkers();
    const elevations = sampleElevationGridForTile(x, y, CITY_ZOOM, groundAt);
    const centerIdx = (ELEV_GRID_N >> 1) * (ELEV_GRID_N + 1) + (ELEV_GRID_N >> 1);
    const bakedGroundY = Number.isFinite(elevations[centerIdx]) ? elevations[centerIdx] : 0;

    // Choose a live worker if available
    let chosenIdx = -1;
    for (let k = 0; k < workers.length; k++) {
      const idx = (workerRR + k) % workers.length;
      if (workers[idx]) {
        chosenIdx = idx;
        workerRR = (idx + 1) % workers.length;
        break;
      }
    }

    const id = nextJobId++;
    const job: PendingJob = {
      id,
      key,
      x,
      y,
      bakedGroundY,
      workerIdx: chosenIdx,
      preloaded,
      epoch,
      waiters: [],
    };
    pendingByKey.set(key, job);
    pendingById.set(id, job);

    if (chosenIdx >= 0 && workers[chosenIdx]) {
      const msg: NationwideCityWorkerRequest = {
        type: 'compile',
        id,
        x,
        y,
        zoom: CITY_ZOOM,
        gridN: ELEV_GRID_N,
        elevations,
        baseUrl: bvmapBaseUrl,
      };
      workers[chosenIdx]!.postMessage(msg, [elevations.buffer]);
    } else {
      dispatchMainThreadCompile(job, elevations);
    }
    return job;
  }

  function evictOutOfRange(eyeFx: number, eyeFy: number, evictRadiusTiles: number, hardMaxResident: number): void {
    for (const entry of Array.from(resident.values())) {
      if (entry.fromPreload && requestEpoch.isCurrent(entry.epoch)) continue;
      const d = Math.hypot(entry.x + 0.5 - eyeFx, entry.y + 0.5 - eyeFy);
      if (d > evictRadiusTiles) {
        evictTile(entry.key, true);
      }
    }
    for (const job of Array.from(pendingByKey.values())) {
      if (job.preloaded && requestEpoch.isCurrent(job.epoch)) continue;
      const d = Math.hypot(job.x + 0.5 - eyeFx, job.y + 0.5 - eyeFy);
      if (d > evictRadiusTiles || !requestEpoch.isCurrent(job.epoch)) {
        cancelPending(job);
      }
    }
    // Drop queued uploads that fell outside eviction radius or belong to older epochs
    for (let i = pendingUploads.length - 1; i >= 0; i--) {
      const q = pendingUploads[i];
      const d = Math.hypot(q.x + 0.5 - eyeFx, q.y + 0.5 - eyeFy);
      if (d > evictRadiusTiles || !requestEpoch.isCurrent(q.epoch)) {
        pendingUploadKeys.delete(q.key);
        pendingUploads.splice(i, 1);
        discardedLateResults++;
      }
    }

    enforceResidentHardCap(hardMaxResident);
  }

  /** Zero-GC urban density estimator (0..1) combining CBD radial falloffs & resident z16 tile building density. */
  function sampleUrbanDensityImpl(wx: number, wz: number): number {
    if (!Number.isFinite(wx) || !Number.isFinite(wz)) return 0;

    // 1. Surveyed CBD radial falloff (pure flat Float64Array scan, zero allocations)
    let cbdDensity = 0;
    const tbl = cbdDensityTable;
    for (let i = 0; i < tbl.length; i += 5) {
      const dx = wx - tbl[i];
      const outerR = tbl[i + 2];
      if (dx > outerR || dx < -outerR) continue;
      const dz = wz - tbl[i + 1];
      if (dz > outerR || dz < -outerR) continue;
      const dist = Math.hypot(dx, dz);
      if (dist >= outerR) continue;
      const t = 1 - dist * tbl[i + 3];
      const w = t * t * (3 - 2 * t) * tbl[i + 4];
      if (w > cbdDensity) cbdDensity = w;
    }

    // 2. Live resident z16 tile building density (inline Web Mercator math, zero allocations)
    let tileDensity = 0;
    if (residentByNumKey.size > 0) {
      const lat = ORIGIN.lat - wz / M_PER_DEG_LAT;
      const lon = ORIGIN.lon + wx / M_PER_DEG_LON;
      const clampedLat = clamp(lat, -85.0511, 85.0511);
      const latRad = clampedLat * DEG_TO_RAD;
      const tx = Math.floor(((lon + 180) / 360) * CITY_ZOOM_SCALE);
      const ty = Math.floor(
        ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) * 0.5) * CITY_ZOOM_SCALE,
      );
      const center = residentByNumKey.get(tileNumKey(tx, ty));
      let sum = 0;
      let wSum = 0;
      if (center) {
        sum += clamp(center.buildingCount / 220, 0, 1);
        wSum += 1.0;
      }
      const nW = residentByNumKey.get(tileNumKey(tx - 1, ty));
      if (nW) { sum += clamp(nW.buildingCount / 220, 0, 1) * 0.35; wSum += 0.35; }
      const nE = residentByNumKey.get(tileNumKey(tx + 1, ty));
      if (nE) { sum += clamp(nE.buildingCount / 220, 0, 1) * 0.35; wSum += 0.35; }
      const nN = residentByNumKey.get(tileNumKey(tx, ty - 1));
      if (nN) { sum += clamp(nN.buildingCount / 220, 0, 1) * 0.35; wSum += 0.35; }
      const nS = residentByNumKey.get(tileNumKey(tx, ty + 1));
      if (nS) { sum += clamp(nS.buildingCount / 220, 0, 1) * 0.35; wSum += 0.35; }
      if (wSum > 0) tileDensity = sum / wSum;
    }

    if (cbdDensity <= 0 && tileDensity <= 0) return 0;
    const hi = cbdDensity > tileDensity * 0.88 ? cbdDensity : tileDensity * 0.88;
    const lo = cbdDensity < tileDensity ? cbdDensity : tileDensity;
    return clamp(hi + lo * 0.14, 0, 1);
  }

  function prepareShadersImpl(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    if (disposed || !renderer || typeof renderer.compile !== 'function') return;
    const scratch = new THREE.Scene();

    // 1. Building material proxy
    const bGeo = new THREE.BufferGeometry();
    bGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    bGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    bGeo.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]), 3));
    bGeo.setAttribute('aMeta', new THREE.BufferAttribute(new Float32Array([0, 0, 10, 1.5, 1, 0, 10, 1.5, 0, 1, 10, 1.5]), 4));
    const bMesh = new THREE.Mesh(bGeo, buildingMat);
    bMesh.frustumCulled = false;

    // 2. Ribbon material proxy
    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
    rGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    rGeo.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array([0.05, 0.05, 0.06, 0.05, 0.05, 0.06, 0.05, 0.05, 0.06]), 3));
    rGeo.setAttribute('aKind', new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 1));
    const rMesh = new THREE.Mesh(rGeo, ribbonMat);
    rMesh.frustumCulled = false;

    // 3. Urban water material proxy
    const wGeo = new THREE.BufferGeometry();
    wGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
    const wMesh = new THREE.Mesh(wGeo, waterMat);
    wMesh.frustumCulled = false;

    // 4. Aviation beacon proxy
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 100, 0]), 3));
    pGeo.setAttribute('aBeacon', new THREE.BufferAttribute(new Float32Array([0.5, 1.0]), 2));
    const pMesh = new THREE.Points(pGeo, beaconMat);
    pMesh.frustumCulled = false;

    scratch.add(bMesh, rMesh, wMesh, pMesh);
    try {
      renderer.compile(scratch, camera);
    } finally {
      bGeo.dispose();
      rGeo.dispose();
      wGeo.dispose();
      pGeo.dispose();
    }
  }

  function trimCachesImpl(clearFailures = true): void {
    mainThreadBlobCache.clear();
    if (clearFailures) failureTracker.clear();
    if (pendingUploads.length > 0) {
      discardedLateResults += pendingUploads.length;
      pendingUploads.length = 0;
      pendingUploadKeys.clear();
    }
    const msg: NationwideCityWorkerRequest = { type: 'trim', keepEntries: 0 };
    for (let i = 0; i < workers.length; i++) {
      workers[i]?.postMessage(msg);
    }
  }

  function drainForKansaiImpl(): void {
    if (disposed) return;
    const hadWork =
      resident.size > 0 ||
      pendingById.size > 0 ||
      pendingUploads.length > 0 ||
      skylineTowerCount > 0 ||
      skylineColliderActive ||
      activePreload !== null;

    activeLimits = computeTileBudgetLimits(currentTier, 0, 0);

    if (hadWork) {
      requestEpoch.bump('kansai-drain');
      if (activePreload) {
        finishPreloadSession(activePreload, true);
      }
      for (const job of Array.from(pendingById.values())) {
        cancelPending(job);
      }
      if (pendingUploads.length > 0) {
        discardedLateResults += pendingUploads.length;
        pendingUploads.length = 0;
        pendingUploadKeys.clear();
      }
      for (const key of Array.from(resident.keys())) {
        evictTile(key, true);
      }
      residentByNumKey.clear();
      loadedRoadPaths.length = 0;
      tileReseatIter = null;
      clearSkylineMeshes();
      skylineAnchorWx = NaN;
      skylineAnchorWz = NaN;
      skylineNeedsRebuild = false;
    }
    // Preserve 10-minute 404 'empty' tile skip records across Kansai returns.
    trimCachesImpl(false);
  }

  function onNetworkOnlineImpl(): void {
    if (disposed) return;
    failureTracker.resetOnReconnect();
  }

  const controller: NationwideCityController = {
    group,

    update(
      camWx: number,
      camY: number,
      camWz: number,
      fwdX: number,
      fwdZ: number,
      origin: RenderOriginLike,
      budget: NationwideCityBudgetLike | null | undefined,
      groundAt: (wx: number, wz: number) => number,
      fastFlight: boolean,
      detailWorldX?: number,
      detailWorldZ?: number,
    ): void {
      if (disposed) return;
      frameCounter++;
      lastGroundAt = groundAt;
      groundAtSupplied = true;
      syncOriginPositions(origin);

      const eyeWx = typeof detailWorldX === 'number' && Number.isFinite(detailWorldX) ? detailWorldX : camWx;
      const eyeWz = typeof detailWorldZ === 'number' && Number.isFinite(detailWorldZ) ? detailWorldZ : camWz;

      const nextTier = typeof budget?.tier === 'number' && Number.isFinite(budget.tier) ? budget.tier : currentTier;
      const nextCacheLimit = resolveBlobCacheLimit(nextTier, budget?.workerCacheLimit);
      if (nextTier !== currentTier || nextCacheLimit !== currentBlobCacheLimit) {
        currentTier = nextTier;
        currentBlobCacheLimit = nextCacheLimit;
        if (workersInitialized) sendInitToWorkers();
      }

      const preloadInProgress = activePreload !== null && requestEpoch.isCurrent(activePreload.epoch);

      // Explicit zero-tile budget drains all nationwide city tiles, colliders, skyline & worker caches cleanly.
      // Never drain while a destination preload for the current epoch is actively running.
      if (budget?.maxCityTiles !== undefined && budget.maxCityTiles <= 0) {
        if (preloadInProgress) return;
        drainForKansaiImpl();
        lastRegionWx = eyeWx;
        lastRegionWz = eyeWz;
        return;
      }

      const inKansai = pointInBox(camWx, camWz, kansaiBox) && pointInBox(eyeWx, eyeWz, kansaiBox);
      const rawMaxTiles = clamp(Math.round(budget?.maxCityTiles ?? 36), 1, 96);
      lastMaxCityTiles = rawMaxTiles;
      activeLimits = computeTileBudgetLimits(nextTier, 0, rawMaxTiles);

      const rawConcurrency = fastFlight
        ? (budget?.maxConcurrentFlight ?? budget?.cityConcurrency ?? Math.min(3, activeLimits.maxConcurrentTotal))
        : (budget?.maxConcurrentIdle ?? budget?.cityConcurrency ?? activeLimits.maxConcurrentTotal);
      const maxConcurrency = clamp(Math.round(rawConcurrency), 1, Math.min(8, Math.max(1, activeLimits.maxConcurrentTotal)));
      lastMaxConcurrency = maxConcurrency;

      const maxUploadsPerFrame =
        budget?.maxUploadsPerFrame !== undefined
          ? clamp(Math.round(budget.maxUploadsPerFrame), 1, nextTier <= 1 ? 1 : 2)
          : nextTier <= 1
            ? 1
            : 2;
      const skylineRadiusM = Math.max(15_000, budget?.skylineRadiusM ?? DEFAULT_SKYLINE_RADIUS_M);

      const radiusTiles = Math.max(1.5, Math.sqrt(activeLimits.targetMaxTiles / Math.PI));
      const evictRadiusTiles = radiusTiles * HYSTERESIS_FACTOR;
      const hardMaxResident = activeLimits.hardMaxTiles;
      const { x: eyeTx, y: eyeTy, fx: eyeFx, fy: eyeFy } = worldToTileXY(eyeWx, eyeWz, CITY_ZOOM);
      const { fx: camFx, fy: camFy } = worldToTileXY(camWx, camWz, CITY_ZOOM);
      lastEyeFx = eyeFx;
      lastEyeFy = eyeFy;
      lastCamFx = camFx;
      lastCamFy = camFy;
      lastEvictRadiusTiles = evictRadiusTiles;

      const regionJumped =
        !preloadInProgress &&
        Number.isFinite(lastRegionWx) &&
        Math.hypot(eyeWx - lastRegionWx, eyeWz - lastRegionWz) > TELEPORT_JUMP_DIST_M;
      if (!preloadInProgress) {
        lastRegionWx = eyeWx;
        lastRegionWz = eyeWz;
      }

      // Stay completely dormant (zero network, zero workers) while never having left Kansai
      if (
        inKansai &&
        !skylineLoadPromise &&
        resident.size === 0 &&
        pendingByKey.size === 0 &&
        pendingUploads.length === 0 &&
        skylineTowerCount === 0
      ) {
        return;
      }

      if (regionJumped) {
        requestEpoch.bump('region-jump');
        abortOlderEpochWork();
      }

      // Evict far tiles relative to detailEye even when flying back into Kansai
      evictOutOfRange(eyeFx, eyeFy, evictRadiusTiles, hardMaxResident);

      // Re-seat 1 resident z16 tile per frame (round-robin, O(1)) if real DEM elevation shifted
      let tileDemChanged = false;
      if (resident.size > 0) {
        if (!tileReseatIter) tileReseatIter = resident.values();
        let step = tileReseatIter.next();
        if (step.done) {
          tileReseatIter = resident.values();
          step = tileReseatIter.next();
        }
        if (!step.done && step.value) {
          tileDemChanged = reseatResidentTile(step.value, groundAt);
        }
      }

      // Activate lazy skyline loading once outside Kansai
      if (!inKansai) {
        void ensureSkylineLoaded();
      }

      // Amortize skyline rebuild vs. MVT tile uploads so both NEVER spike the same frame.
      let skylineRebuiltThisFrame = false;
      if (skylineData) {
        const movedFar =
          !Number.isFinite(skylineAnchorWx) ||
          Math.hypot(eyeWx - skylineAnchorWx, eyeWz - skylineAnchorWz) > SKYLINE_REBUILD_MOVE_M;
        if (
          !skylineNeedsRebuild &&
          !movedFar &&
          skylineTowerCount > 0 &&
          (skylineBuiltWithFallbackGround ||
            tileDemChanged ||
            frameCounter - lastSkylineGroundCheckFrame >= SKYLINE_GROUND_CHECK_INTERVAL)
        ) {
          lastSkylineGroundCheckFrame = frameCounter;
          if (skylineGroundDrifted(groundAt)) {
            hasRealGroundAt = true;
            skylineNeedsRebuild = true;
          }
          skylineBuiltWithFallbackGround = false;
        }
        const wantsSkylineRebuild = skylineNeedsRebuild || skylineBuiltWithFallbackGround || movedFar;
        if (wantsSkylineRebuild) {
          // If queued MVT tiles are waiting AND this is a fresh non-urgent rebuild, let 1 MVT upload go first,
          // then rebuild skyline on the next frame with zero MVT uploads so frame pacing stays flat.
          const deferForUpload = pendingUploads.length > 0 && skylineDeferredFrames < 1 && !movedFar;
          if (deferForUpload) {
            skylineDeferredFrames++;
          } else {
            skylineBuiltWithFallbackGround = false;
            rebuildSkylineBatch(eyeWx, eyeWz, skylineRadiusM, groundAt);
            skylineRebuiltThisFrame = true;
          }
        }
      }

      // Drain frame-capped MVT upload queue (skipped on skyline-rebuild frames to prevent double spikes)
      if (!skylineRebuiltThisFrame && pendingUploads.length > 0) {
        drainUploadQueue(maxUploadsPerFrame);
      }

      // High-altitude fast-flight pause: skip z16 streaming so jet cruise stays silky smooth
      const groundY = groundAt(camWx, camWz);
      const aglM = camY - (Number.isFinite(groundY) ? groundY : 0);
      if (aglM > FAST_FLIGHT_PAUSE_AGL_M && fastFlight) {
        for (const job of Array.from(pendingByKey.values())) {
          if (!job.preloaded) cancelPending(job);
        }
        return;
      }

      // Touch resident tiles inside active detailEye radius so LRU reflects active usage;
      // seamlessly upgrade any previously low-tier-simplified tile if it enters underfoot landing range.
      for (const entry of resident.values()) {
        const dEye = Math.hypot(entry.x + 0.5 - eyeFx, entry.y + 0.5 - eyeFy);
        if (dEye <= radiusTiles) {
          entry.lastUsedFrame = frameCounter;
        }
        if (
          entry.simplifiedForLowTier &&
          !entry.upgradingDetail &&
          pendingByKey.size < maxConcurrency &&
          Math.min(dEye, Math.hypot(entry.x + 0.5 - camFx, entry.y + 0.5 - camFy)) <= 0.85 &&
          !pendingByKey.has(entry.key) &&
          !pendingUploadKeys.has(entry.key)
        ) {
          entry.upgradingDetail = true;
          dispatchTile(entry.x, entry.y, groundAt, false, requestEpoch.current);
        }
      }

      if (pendingByKey.size >= maxConcurrency) return;

      const span = Math.ceil(radiusTiles);
      const fwdLen = Math.hypot(fwdX, fwdZ);
      const nfX = fwdLen > 1e-4 ? fwdX / fwdLen : 0;
      const nfZ = fwdLen > 1e-4 ? fwdZ / fwdLen : 0;
      const now = Date.now();
      const maxTileCoord = (1 << CITY_ZOOM) - 1;

      const candidates: { x: number; y: number; score: number }[] = [];
      for (let dy = -span; dy <= span; dy++) {
        const ty = eyeTy + dy;
        if (ty < 0 || ty > maxTileCoord) continue;
        for (let dx = -span; dx <= span; dx++) {
          const tx = eyeTx + dx;
          if (tx < 0 || tx > maxTileCoord) continue;
          const distTiles = Math.hypot(tx + 0.5 - eyeFx, ty + 0.5 - eyeFy);
          if (distTiles > radiusTiles) continue;

          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          if (resident.has(key) || pendingByKey.has(key) || pendingUploadKeys.has(key)) continue;
          if (!failureTracker.canAttempt(key, now)) continue;

          const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
          if (pointInBox(info.centerWx, info.centerWz, kansaiBox)) continue;

          // Forward-weighted priority around detailEye: orbit focus / look-ahead tiles load first
          let score = distTiles;
          if (fwdLen > 1e-4 && distTiles > 0.25) {
            const toX = info.centerWx - eyeWx;
            const toZ = info.centerWz - eyeWz;
            const toLen = Math.hypot(toX, toZ) || 1;
            const dot = (toX * nfX + toZ * nfZ) / toLen;
            score *= dot > 0 ? 1 - 0.28 * dot : 1 + 0.15 * -dot;
          }
          candidates.push({ x: tx, y: ty, score });
        }
      }

      if (candidates.length === 0) return;
      candidates.sort((a, b) => a.score - b.score);

      const slots = Math.min(candidates.length, maxConcurrency - pendingByKey.size);
      for (let i = 0; i < slots; i++) {
        dispatchTile(candidates[i].x, candidates[i].y, groundAt, false, requestEpoch.current);
      }
    },

    async preloadArea(
      wx: number,
      wz: number,
      timeoutMs = 4500,
      groundAt?: (wx: number, wz: number) => number,
      budget?: NationwideCityBudgetLike | null,
      signal?: AbortSignal,
    ): Promise<void> {
      if (disposed || signal?.aborted || pointInBox(wx, wz, kansaiBox)) return;

      if (budget) {
        if (budget.maxCityTiles !== undefined && budget.maxCityTiles <= 0) return;
        const nextTier = typeof budget.tier === 'number' && Number.isFinite(budget.tier) ? budget.tier : currentTier;
        const nextCacheLimit = resolveBlobCacheLimit(nextTier, budget.workerCacheLimit);
        if (nextTier !== currentTier || nextCacheLimit !== currentBlobCacheLimit) {
          currentTier = nextTier;
          currentBlobCacheLimit = nextCacheLimit;
          if (workersInitialized) sendInitToWorkers();
        }
        if (budget.maxCityTiles !== undefined) {
          lastMaxCityTiles = clamp(Math.round(budget.maxCityTiles), 1, 96);
        }
        const rawConc = budget.maxConcurrentIdle ?? budget.cityConcurrency;
        if (rawConc !== undefined && Number.isFinite(rawConc)) {
          lastMaxConcurrency = clamp(Math.round(rawConc), 1, 8);
        }
      }

      activeLimits = computeTileBudgetLimits(currentTier, 0, Math.max(1, lastMaxCityTiles));
      if (activeLimits.hardMaxTiles <= 0) return;

      if (groundAt) {
        lastGroundAt = groundAt;
        groundAtSupplied = true;
        if (skylineGroundDrifted(groundAt)) {
          hasRealGroundAt = true;
          skylineNeedsRebuild = true;
        }
      }

      // Bump epoch immediately to cancel any superseded preload or stale cross-region fetches.
      const epoch = requestEpoch.bump('city-preload');
      abortOlderEpochWork();
      lastRegionWx = wx;
      lastRegionWz = wz;

      const { x: cx, y: cy, fx, fy } = worldToTileXY(wx, wz, CITY_ZOOM);
      lastEyeFx = fx;
      lastEyeFy = fy;
      lastCamFx = fx;
      lastCamFy = fy;

      const deadline = Date.now() + Math.max(100, timeoutMs);

      // Load skyline envelopes first so preloaded MVT tiles use full metropolitan heights
      let skyTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ensureSkylineLoaded(),
        new Promise<void>((resolve) => {
          skyTimer = setTimeout(resolve, Math.max(50, deadline - Date.now()));
        }),
      ]);
      if (skyTimer !== undefined) clearTimeout(skyTimer);
      if (disposed || signal?.aborted || !requestEpoch.isCurrent(epoch)) return;

      if (skylineData) {
        const movedFar =
          !Number.isFinite(skylineAnchorWx) ||
          Math.hypot(wx - skylineAnchorWx, wz - skylineAnchorWz) > SKYLINE_REBUILD_MOVE_M;
        if (skylineNeedsRebuild || movedFar) {
          rebuildSkylineBatch(wx, wz, DEFAULT_SKYLINE_RADIUS_M, lastGroundAt);
          skylineBuiltWithFallbackGround = !groundAtSupplied || !hasRealGroundAt;
        }
      }

      const maxTileCoord = (1 << CITY_ZOOM) - 1;
      const nowMs = Date.now();
      const targets: Array<{ x: number; y: number; key: string; distSq: number }> = [];

      for (let dy = -1; dy <= 1; dy++) {
        const ty = cy + dy;
        if (ty < 0 || ty > maxTileCoord) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const tx = cx + dx;
          if (tx < 0 || tx > maxTileCoord) continue;
          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          if (resident.has(key) || !failureTracker.canAttempt(key, nowMs)) continue;
          const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
          if (pointInBox(info.centerWx, info.centerWz, kansaiBox)) continue;
          targets.push({ x: tx, y: ty, key, distSq: dx * dx + dy * dy });
        }
      }

      if (targets.length === 0) return;
      // Load center tile first, then cardinals, then diagonals.
      targets.sort((a, b) => a.distSq - b.distSq);

      const maxPreloadConc = Math.max(1, Math.min(lastMaxConcurrency, activeLimits.maxPreloadConcurrent));
      const maxTotalConc = Math.max(maxPreloadConc, Math.min(lastMaxConcurrency, activeLimits.maxConcurrentTotal));
      const remaining = Math.max(20, deadline - Date.now());

      await new Promise<void>((resolve) => {
        const session: CityPreloadSession = {
          epoch,
          maxPreloadConc,
          maxTotalConc,
          queue: targets.map(({ x, y, key }) => ({ x, y, key })),
          inFlightKeys: new Set<string>(),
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
        }, remaining);

        pumpPreloadSession();
      });
    },

    sampleUrbanDensity: sampleUrbanDensityImpl,

    getLoadedRoadPaths(): readonly LoadedRoadPathTile[] {
      return loadedRoadPaths;
    },

    prepareShaders: prepareShadersImpl,

    drainForKansai: drainForKansaiImpl,

    onNetworkOnline: onNetworkOnlineImpl,

    trimCaches: trimCachesImpl,

    getStats(): NationwideCityStats {
      let visibleTiles = 0;
      let estimatedGeometryBytes = skylineGeoBytes;
      for (const entry of resident.values()) {
        estimatedGeometryBytes += entry.geoBytes;
        if (entry.group.visible && cityTilesGroup.visible) visibleTiles++;
      }
      let inFlightPreload = 0;
      for (const job of pendingByKey.values()) {
        if (job.preloaded) inFlightPreload++;
      }
      const queuedPreload = activePreload ? activePreload.queue.length : 0;
      const pendingRequests = pendingByKey.size;
      const queuedUploads = pendingUploads.length;

      return {
        skylineTowers: skylineTowerCount,
        residentCityTiles: resident.size,
        pendingCityTiles: pendingRequests + queuedUploads + queuedPreload,
        residentTiles: resident.size,
        visibleTiles,
        hardMaxTiles: activeLimits.hardMaxTiles,
        pendingRequests,
        preloadRequests: inFlightPreload + queuedPreload,
        queuedUploads,
        abortedRequests,
        discardedLateResults,
        activeColliderSources: (skylineColliderActive ? 1 : 0) + activeTileColliderIds.size,
        estimatedGeometryBytes,
        failureCounts: failureTracker.getStats(),
        evictedTiles,
        culledSmallBuildings,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleWindowOnline);
      }
      if (activeCityController === controller) activeCityController = null;
      requestEpoch.bump('dispose');
      if (activePreload) {
        finishPreloadSession(activePreload, true);
      }
      for (const job of Array.from(pendingByKey.values())) {
        cancelPending(job);
      }
      pendingByKey.clear();
      pendingById.clear();
      pendingUploads.length = 0;
      pendingUploadKeys.clear();

      for (let i = 0; i < workers.length; i++) {
        workers[i]?.terminate();
      }
      workers = [];

      for (const key of Array.from(resident.keys())) {
        evictTile(key, false);
      }
      residentByNumKey.clear();
      activeTileColliderIds.clear();
      loadedRoadPaths.length = 0;
      cbdDensityTable = new Float64Array(0);
      tileReseatIter = null;
      clearSkylineMeshes();
      failureTracker.clear();
      activeLimits = computeTileBudgetLimits(currentTier, 0, 0);
      buildingMat.dispose();
      ribbonMat.dispose();
      waterMat.dispose();
      beaconMat.dispose();
      group.clear();
    },
  };

  activeCityController = controller;
  return controller;
}
