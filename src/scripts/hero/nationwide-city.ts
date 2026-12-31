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
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { WET_ROAD_GLSL } from './wet-road-glsl.ts';
import { NATIONWIDE_HIGHWAY_TRAFFIC_GLSL } from './nationwide-highway-traffic-glsl.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, ORIGIN, toLocal, type Box } from './geo.ts';
import { SHADOW_LAYER } from './shadow.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import type { BuildingColliderWorld, ColliderPrimitive } from './building-collider.ts';
import { NATIONWIDE_LANDMARK_SPECS } from './nationwide-landmarks.ts';
import { getNationwideClearingObbs } from './airports-data.ts';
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
import { createFacadeSignageTexture } from './facade-signage.ts';
import { STREET_LAMPS_GLSL } from './street-lamps-glsl.ts';
import { WATER_WAKE_GLSL } from './water-wake.ts';
import {
  HORIZON_CITY_COV_HALF_SPAN_M,
  buildHorizonCityInstances,
  buildHorizonCityMesh,
  createHorizonCityMaterial,
  createHorizonCoverageTexture,
  updateHorizonCoverageTexture,
} from './nationwide-horizon-city.ts';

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
  /** Linear RGB from resident aerial imagery, without new tile requests. */
  sampleAerialRgb?: (wx: number, wz: number, out: [number, number, number]) => boolean;
  sampleWater?: (wx: number, wz: number) => number;
}

export interface NationwideCityStats {
  skylineTowers: number;
  horizonInstances?: number;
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
  getWarmupGroup(): THREE.Group;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void>;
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
const TILE_REVEAL_DURATION_SEC = 0.38;
const TILE_REVEAL_SETTLE_SEC = 0.40;
const TILE_REVEAL_WALL_FALLBACK_MS = 650;
const NOOP_RENDER_HOOK = () => {};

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
  roadRadiusM?: number;
  exclusionRadiusM?: number;
  r?: number;
}

function buildSerializableExclusionCircles(forRoads = false): ExclusionCircle[] {
  const circles: ExclusionCircle[] = [];
  for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
    const s = NATIONWIDE_LANDMARK_SPECS[i];
    const baseR =
      forRoads && typeof s.roadExclusionRadiusM === 'number' && Number.isFinite(s.roadExclusionRadiusM)
        ? s.roadExclusionRadiusM
        : s.exclusionRadiusM;
    if (baseR > 0) {
      circles.push({
        wx: s.wx,
        wz: s.wz,
        rSq: baseR * baseR,
      });
    }
    // Defensively support multi-point exclusion circles (e.g. Rainbow Bridge twin towers/anchors) when present.
    const extraPts = (s as { exclusionPoints?: readonly OptionalExclusionPoint[] }).exclusionPoints;
    if (Array.isArray(extraPts)) {
      const roadScale =
        forRoads && s.exclusionRadiusM > 0 && baseR < s.exclusionRadiusM ? baseR / s.exclusionRadiusM : 1;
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
        const r =
          forRoads && typeof pt.roadRadiusM === 'number' && Number.isFinite(pt.roadRadiusM) && pt.roadRadiusM > 0
            ? pt.roadRadiusM
            : (typeof rRaw === 'number' && Number.isFinite(rRaw) && rRaw > 0 ? rRaw : s.exclusionRadiusM) * roadScale;
        circles.push({ wx, wz, rSq: r * r });
      }
    }
  }
  return circles;
}

function buildSerializableExclusionObbs(): ExclusionObb[] {
  const clearings = getNationwideClearingObbs();
  const out: ExclusionObb[] = new Array(clearings.length);
  for (let i = 0; i < clearings.length; i++) {
    const obb = clearings[i];
    const extX = (Math.abs(obb.ux) * obb.halfAlong + Math.abs(obb.rx) * obb.halfAcross) / obb.sx;
    const extZ = (Math.abs(obb.uz) * obb.halfAlong + Math.abs(obb.rz) * obb.halfAcross) / obb.sy;
    const aabbR = Math.max(extX, extZ) + 1;
    out[i] = {
      cx: obb.cx,
      cz: obb.cz,
      ux: obb.ux,
      uz: obb.uz,
      rx: obb.rx,
      rz: obb.rz,
      halfLen: obb.halfAlong,
      halfWidth: obb.halfAcross,
      aabbR,
      sx: obb.sx,
      sy: obb.sy,
    };
  }
  return out;
}

/* ---------- Shaders (Option-B MagicaVoxel City + Night Windows + Aviation Beacons) ---------- */

function createNationwideBuildingMaterial(
  env: SceneEnv,
  signTex: THREE.Texture,
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, uTileReveal: { value: 1.0 }, uSignTex: { value: signTex } },
    vertexShader: /* glsl */ `
      uniform float uTileReveal;
      attribute vec3 aColor;
      attribute vec4 aMeta; // x: wallU, y: wallV, z: wallTopH (top faces: height above base), w: packedRoleSeed
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;
      void main() {
        vec3 pos = position;
        if (uTileReveal < .999) {
          float rise = clamp(uTileReveal, 0.0, 1.0);
          // Anchor ground base & subterranean skirt; scale building height smoothly from just beneath terrain.
          // Vertical faces carry exact (y - baseY) in aMeta.y; +Y top faces carry exact (y1 - baseY) in aMeta.z.
          float aboveBase = normal.y > .5 ? max(0.0, aMeta.z) : max(0.0, aMeta.y);
          pos.y -= (aboveBase + .35) * (1.0 - rise);
        }
        vec4 wp = modelMatrix * vec4(pos, 1.);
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
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      uniform sampler2D uSignTex;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;

      void main() {
        // Uniform control flow: derivatives and sunShadow always run before any branch.
        vec3 n = normalize(vNormal);
        vec2 fwWall = fwidth(vMeta.xy);
        vec2 fwSafe = max(fwWall, vec2(.002));
        float fw = max(fwWall.x, fwWall.y);
        float fwS = max(fw, .002);
        float sh = sunShadow(vWorld, n);

        float camDist = length(vWorld - cameraPosition);
        float closeFade = 1. - smoothstep(240., 820., camDist);
        float midFade = 1. - smoothstep(650., 1800., camDist);
        float signFade = 1. - smoothstep(130., 265., camDist);
        float signMip = clamp(log2(max(fwS * 16.0, 1.0)), 0.0, 2.0);
        float viewSlopeY = clamp((vWorld.y - cameraPosition.y) / max(length(vWorld.xz - cameraPosition.xz), 8.0), -.55, .55);

        vec3 albedo = vColor;
        float ao = 1.0;
        float glassSpecMask = 0.;
        vec3 emit = vec3(0.);

        float packed = vMeta.w;
        float skyHint = smoothstep(-.1, .5, uSunDir.y) * (1. - uCity);
        float nightOn = smoothstep(.04, .30, uCity);

        // Realistic Japanese city night window schedule driven by uClock (0..24 JST):
        // shift by +6h so evening -> midnight -> dawn (18:00..07:00) is a single continuous span 0..13.
        float nightHr = mod(mod(uClock, 24.0) + 6.0, 24.0);
        float officeLateDim = smoothstep(3.8, 7.0, nightHr) * (1.0 - smoothstep(10.5, 12.6, nightHr));
        float homeLateDim = smoothstep(4.5, 7.0, nightHr) * (1.0 - smoothstep(10.5, 12.2, nightHr));
        float shopLateDim = smoothstep(4.2, 6.4, nightHr) * (1.0 - smoothstep(11.0, 13.0, nightHr));

        // Subtle anti-aliased 0.50 m voxel seam texture (faded strictly below Nyquist to prevent orbit moire)
        vec2 vUv = vMeta.xy * 2.0;
        vec2 fwv = fwSafe * 2.0;
        float seamDetail = 1. - smoothstep(.08, .22, max(fwv.x, fwv.y));
        vec2 cellF = fract(vUv);
        vec2 e2 = min(cellF, 1. - cellF);
        vec2 s2 = 1. - smoothstep(vec2(.032) - min(fwv, vec2(.03)), vec2(.032) + fwv, e2);
        float seam = max(s2.x, s2.y) * seamDetail;

        if (packed < -.5) {
          // Roofs & mechanical penthouses
          if (packed > -1.5) {
            // Stepped kawara / Hokkaido metal / Okinawa akagawara roof courses
            float ribFade = 1. - smoothstep(.08, .24, fwv.x);
            float rib = mix(1., mod(floor(vUv.x), 2.) > .5 ? 1.036 : .964, ribFade * .70);
            float courseLine = (1. - smoothstep(.04, .09 + fwSafe.y, fract(vMeta.y * 1.6))) * (1. - smoothstep(.10, .28, fwv.y)) * closeFade * step(.5, n.y);
            albedo *= rib * (1. - .07 * courseLine);
            ao *= mix(n.y > .5 ? 1.0 : .84, .94, smoothstep(.14, .40, max(fwv.x, fwv.y)));
          } else if (packed > -2.5) {
            // Flat roof waterproof membrane, gravel micro-grain, parapet coping rim & tall-tower helipad
            float gridFade = 1. - smoothstep(.08, .26, fw);
            float memSeamX = 1. - smoothstep(.02, .05 + fwSafe.x * .42, abs(fract(vMeta.x * .42) - .5));
            float memSeamY = 1. - smoothstep(.02, .05 + fwSafe.y * .42, abs(fract(vMeta.y * .42) - .5));
            float memSeam = max(memSeamX, memSeamY) * closeFade * .55;
            float tile = mod(floor(vMeta.x * .42) + floor(vMeta.y * .42), 2.) > .5 ? 1.028 : .972;
            float gravel = (vnoise(vMeta.xy * 2.4) * .58 + vnoise(vMeta.xy * 7.6 + 5.3) * .42 - .5) * .12 * closeFade;
            albedo *= mix(1., tile, gridFade * .55) * (1. + gravel) * (1. - .09 * memSeam);
            ao *= .89;

            // Decode packed roof dimensions & helipad flag (strictly inside -2.5..-1.5, excluding -2.0 fallback)
            float hasRoofDims = step(packed, -1.54) * (1. - step(abs(packed + 2.0), .03)) * step(.5, n.y);
            if (hasRoofDims > .5) {
              float isHelipadRoof = step(packed, -2.04);
              float roofBase = mix(1.55, 2.05, isHelipadRoof);
              float roofCode = floor((-packed - roofBase) / 6e-6 + .5);
              float roofW = max(1.0, floor(roofCode / 256.0) * .5);
              float roofD = max(1.0, mod(roofCode, 256.0) * .5);

              // Parapet coping concrete rim + recessed inner parapet shadow along all 4 edges
              float edgeX = max(0., roofW * .5 - abs(vMeta.x));
              float edgeZ = max(0., roofD * .5 - abs(vMeta.y));
              float edgeDist = min(edgeX, edgeZ);
              float copingFade = 1. - smoothstep(.55, 1.8, fw);
              float copingRim = (1. - smoothstep(.42, .56 + fwS, edgeDist)) * copingFade;
              float innerShade = smoothstep(.44, .58 + fwS, edgeDist)
                               * (1. - smoothstep(1.10, 1.65 + fwS, edgeDist)) * copingFade;
              vec3 copingCol = mix(albedo, vec3(.34, .345, .34), .48);
              albedo = mix(albedo, copingCol, copingRim * .82);
              ao = mix(ao, 1.0, copingRim * .75);
              ao *= mix(1.0, .74, innerShade);

              // Procedural rooftop rescue helipad (circle + H) on open tall towers (wallTopH >= 50 m, 0 extra tris!)
              float minDim = min(roofW, roofD);
              if (isHelipadRoof > .5 && vMeta.z >= 50.0 && minDim >= 12.0 && midFade > .01) {
                float padR = clamp(minDim * .24, 3.0, 5.2);
                vec2 hp = vMeta.xy;
                float hr = length(hp);
                float hfw = max(fwS, .045);

                float padDisc = (1. - smoothstep(padR - hfw, padR + hfw, hr)) * midFade;
                vec3 padMat = vec3(.098, .105, .114);
                albedo = mix(albedo, padMat, padDisc * .88);

                float ringW = padR * .085;
                float ringMask = (1. - smoothstep(ringW - hfw, ringW + hfw, abs(hr - padR * .84))) * midFade;

                float barHalfW = padR * .082;
                float barOffX = padR * .265;
                float barHalfH = padR * .44;
                float vBars = (1. - smoothstep(barHalfW - hfw, barHalfW + hfw, abs(abs(hp.x) - barOffX)))
                            * (1. - smoothstep(barHalfH - hfw, barHalfH + hfw, abs(hp.y)));
                float hBar = (1. - smoothstep(barHalfW * .95 - hfw, barHalfW * .95 + hfw, abs(hp.y)))
                           * (1. - smoothstep(barOffX - hfw, barOffX + hfw, abs(hp.x)));
                float hMask = clamp(max(vBars, hBar), 0., 1.) * midFade;

                vec3 paintYellow = vec3(.72, .56, .09);
                vec3 paintWhite = vec3(.66, .68, .70);
                albedo = mix(albedo, paintYellow, ringMask * .92);
                albedo = mix(albedo, paintWhite, hMask * .94);

                // Subtle 4-corner perimeter helipad marker lights at night
                if (uCity > .05) {
                  vec2 cornerP = abs(hp) - vec2(padR * .66);
                  float lampD = length(cornerP);
                  float lampDot = (1. - smoothstep(.18, .38 + hfw, lampD)) * midFade;
                  emit += vec3(.95, .74, .22) * (lampDot * .28 * uCity);
                }
              }
            }
          } else {
            // Rooftop mechanical penthouses & HVAC cooling towers (packed <= -2.5)
            if (n.y > .5) {
              // Subtle recessed cooling-fan grille / service hatch on equipment tops
              float hatchFade = closeFade * (1. - smoothstep(.20, .65, fw));
              vec2 gr = fract(vMeta.xy * .65) - .5;
              float fanRing = (1. - smoothstep(.26, .34 + fwS * .5, length(gr))) * hatchFade;
              albedo *= mix(1.0, .72, fanRing * .75);
              ao *= mix(1.02, .82, fanRing);
            } else {
              // Crisp horizontal HVAC louver bands along equipment side walls
              float phLocalY = max(0., vMeta.y - vMeta.z);
              float louvFade = closeFade * (1. - smoothstep(.07, .24, fwWall.y));
              float bayF = fract(vMeta.x / 2.2);
              float inBay = smoothstep(.10, .14 + fwSafe.x * .45, bayF)
                          * (1. - smoothstep(.86 - fwSafe.x * .45, .90, bayF))
                          * smoothstep(.28, .38 + fwSafe.y, phLocalY);
              float slatF = fract(phLocalY / .18);
              float slatGap = (1. - smoothstep(.18, .34 + fwSafe.y * 5.0, slatF)) * inBay * louvFade;
              float slatLip = smoothstep(.42, .56 + fwSafe.y * 5.0, slatF)
                            * (1. - smoothstep(.78, .92 + fwSafe.y * 5.0, slatF)) * inBay * louvFade;
              albedo = mix(albedo, albedo * .36, slatGap * .85);
              albedo = mix(albedo, albedo * 1.14, slatLip * .45);
              ao *= .90 * (1. - .30 * slatGap);
            }
          }
        } else if (closeFade > 0. || uCity > .02 || packed < 1. || packed >= 3.) {
          // Skip the detailed daytime window path when fully replaced by the filtered facade.
          // Facade walls: archKind = floor(packed) in {0: house, 1: mid, 2: high-rise, 3: shed}
          float archKind = floor(packed + 1e-4);
          float seed = fract(packed);
          float vy = vMeta.y;
          float topH = max(vMeta.z, 3.0);
          float hNorm = clamp(vy / topH, 0., 1.);
          albedo *= mix(.90, 1.05, hNorm);

          // Ground-contact AO so buildings feel firmly seated on terrain
          ao *= mix(.74, 1.0, smoothstep(0.0, 2.8, vy));

          // Concrete foundation plinth at base (and subterranean skirt below 0) + crisp drip flashing line
          float plinth = 1. - smoothstep(.38, .48 + fwSafe.y, vy);
          albedo = mix(albedo, vec3(.21, .214, .212), plinth * .82);
          float dripLine = smoothstep(.44, .48 + fwSafe.y, vy)
                         * (1. - smoothstep(.50, .56 + fwSafe.y, vy)) * closeFade;
          ao *= 1. - .16 * dripLine;

          bool isHouse = archKind < .5;
          bool isMid = archKind >= .5 && archKind < 1.5;
          bool isHigh = archKind >= 1.5 && archKind < 2.5;
          bool isShed = archKind >= 2.5;

          float rStyle = fract(seed * 23.17);
          float rSub = fract(seed * 31.41);
          float rShop = fract(seed * 13.73);
          float rTone = fract(seed * 47.29);

          // Determine 1F commercial storefront eligibility (high-rise podiums, 72% mid-rises, 18% urban 2F houses)
          bool hasStorefront =
            (isHigh && rShop < .84 && topH >= 12.0) ||
            (isMid && rShop < .72 && topH >= 7.0) ||
            (isHouse && rShop < .18 && topH >= 4.4);
          float shopH = isHigh ? 4.2 : (isMid ? 3.9 : 3.15);
          bool in1FShop = hasStorefront && vy >= .05 && vy < shopH;

          if (isShed) {
            // Subtle corrugated steel rib micro-texture on utility sheds
            float corrFade = closeFade * (1. - smoothstep(.08, .26, fwWall.x));
            float corr = sin(vMeta.x * 24.0) * .045 * corrFade;
            albedo *= 1.0 + corr;
          } else if (in1FShop) {
            // --- 1F Japanese Commercial Storefronts (Shibuya / Shinjuku / Ginza / Susukino / Tenjin / Kokusai-dori) ---
            float bayW = isHigh ? 3.8 : (isMid ? 3.2 : 2.8);
            float gx = vMeta.x / bayW;
            float bxId = floor(gx);
            float fx = fract(gx);
            float fwx = fwSafe.x / bayW;
            float fwy = fwSafe.y / shopH;
            float tinyX = smoothstep(.18, .50, fwx);
            float tinyY = smoothstep(.18, .50, fwy);
            float fy = clamp(vy / shopH, 0., 1.);

            float bayRand = hash12(vec2(bxId, seed * 41.7));
            bool isDoorBay = bayRand < .28;
            float awningY0 = shopH - .86;
            float awningY1 = shopH - .18;

            // Dark anodized aluminum surround frame + pilaster dividers between shop bays
            vec3 frameCol = vec3(.062, .068, .078);
            albedo = mix(albedo, frameCol, .88);

            // Shopfront canvas awning band + crisp cast shadow directly underneath
            float awnMask = smoothstep(awningY0 - fwSafe.y, awningY0 + fwSafe.y, vy)
                          * (1. - smoothstep(awningY1 - fwSafe.y, awningY1 + fwSafe.y, vy))
                          * (1. - tinyY);
            float awnShadow = smoothstep(awningY0 - .58, awningY0 - .04, vy)
                            * (1. - smoothstep(awningY0 - .02, awningY0 + .06 + fwSafe.y, vy))
                            * (1. - tinyY);
            ao *= mix(1.0, .56, awnShadow * mix(.65, 1.0, closeFade));

            if (awnMask > .005) {
              float awnSeed = fract(seed * 29.3 + bxId * .17);
              vec3 awnBase =
                awnSeed < .20 ? vec3(.065, .115, .23) :
                awnSeed < .40 ? vec3(.30, .068, .078) :
                awnSeed < .60 ? vec3(.062, .18, .105) :
                awnSeed < .80 ? vec3(.38, .18, .068) :
                                vec3(.10, .105, .115);
              bool striped = fract(seed * 53.7) < .52;
              float stripeF = fract(vMeta.x / .24);
              float stripeFade = closeFade * (1. - smoothstep(.07, .22, fwWall.x));
              float stripe = striped ? smoothstep(.42, .52 + fwSafe.x * 4.0, stripeF) * stripeFade : 0.;
              vec3 awnCol = mix(awnBase, vec3(.58, .55, .49), stripe * .72);
              // Awning valance hem darkening at bottom edge
              float hem = 1. - smoothstep(awningY0, awningY0 + .12 + fwSafe.y, vy);
              albedo = mix(albedo, awnCol * (1. - .18 * hem), awnMask);
              ao *= mix(1.0, .92, awnMask);
            }

            // Subtle illuminated overhead signboard band (kanban) above awning with procedural Japanese kanji lettering up close
            float signMask = smoothstep(awningY1, awningY1 + .04 + fwSafe.y, vy)
                           * (1. - smoothstep(shopH - .04, shopH + .02 + fwSafe.y, vy))
                           * smoothstep(.06, .12 + fwx, fx) * (1. - smoothstep(.88 - fwx, .94, fx))
                           * (1. - max(tinyX, tinyY));
            if (signMask > .01) {
              float signOn = step(.35, fract(seed * 19.1 + bxId * .31));
              vec3 signTint = fract(bayRand * 9.3) < .5 ? vec3(.92, .76, .46) : vec3(.78, .88, .96);
              vec3 signAlb = mix(vec3(.22, .22, .23), signTint * .55, signOn);
              if (signFade > .02) {
                float tileIdx = floor(fract(seed * 23.7 + bxId * .37) * 8.0);
                float colIdx = mod(tileIdx, 4.0);
                float rowIdx = floor(tileIdx / 4.0);
                vec2 locUv = vec2(clamp((fx - .08) / .84, .03, .97), clamp((vy - awningY1) / max(shopH - awningY1, .08), .05, .95));
                vec2 atlasUv = vec2((colIdx + locUv.x) * .25, 1.0 - (rowIdx + (1.0 - locUv.y)) * .25);
                vec3 texSign = textureLod(uSignTex, atlasUv, signMip).rgb;
                signAlb = mix(signAlb, texSign, signFade * .92);
              }
              albedo = mix(albedo, signAlb, signMask);
              if (uCity > .05 && signOn > .5) {
                float distFadeS = mix(1.0, .25, smoothstep(260., 1200., camDist));
                vec3 signGlowCol = mix(signTint, max(signAlb * 1.35, signTint * .55), signFade);
                emit += signGlowCol * (signMask * .38 * mix(1.0, .25, shopLateDim) * distFadeS * nightOn);
              }
            }

            // Display window & recessed doorway glazing below awning
            float winLo = isDoorBay ? .08 : .56;
            float winHi = awningY0 - .05;
            float xLo = isDoorBay ? .18 : .09;
            float xHi = isDoorBay ? .82 : .91;
            float wx = smoothstep(xLo - fwx, xLo + fwx, fx) * (1. - smoothstep(xHi - fwx, xHi + fwx, fx));
            float wy = smoothstep(winLo - fwSafe.y, winLo + fwSafe.y, vy)
                     * (1. - smoothstep(winHi - fwSafe.y, winHi + fwSafe.y, vy));
            float shopGlass = mix(wx, .74, tinyX) * mix(wy, .60, tinyY);

            if (shopGlass > .005) {
              // Vertical aluminum mullion bar (door frame / display divider)
              float mullDist = isDoorBay ? abs(fx - .5) : min(abs(fx - .5), abs(fx - .25));
              float mull = (1. - smoothstep(.014, .022 + fwx, mullDist)) * (1. - tinyX) * closeFade;
              // Door horizontal push-bar / transom divider
              float transom = isDoorBay
                ? (1. - smoothstep(.02, .05 + fwSafe.y, abs(vy - 2.15))) * (1. - tinyY) * closeFade
                : 0.;
              float metalBar = clamp(max(mull, transom), 0., 1.);

              // Warm daytime interior glimpse (display shelves/wood tone) vs darker recessed doorway
              vec3 interiorDay = isDoorBay
                ? vec3(.024, .028, .036)
                : mix(vec3(.075, .062, .048), vec3(.14, .11, .078), closeFade * .65);
              vec3 dayGlass = interiorDay + mix(uHorizon, uMid, .45) * (.075 * skyHint);
              vec3 glassCol = mix(dayGlass, frameCol * 1.4, metalBar);

              float shopAwake = step(.14, fract(seed * 17.7 + bxId * .23));
              float shopRate = mix(.78, .22, shopLateDim) * shopAwake;
              float shopLit = step(hash12(vec2(bxId, seed * 61.3)), shopRate);
              vec3 shopGlow = mix(vec3(1.0, .64, .28), vec3(1.0, .86, .62), step(.55, bayRand));
              float paneCov = shopGlass * (1. - metalBar);

              if (uCity > .02 && shopLit > .5 && (paneCov > .24 || (max(tinyX, tinyY) > .30 && uCity > .20))) {
                glassCol = mix(glassCol, shopGlow, smoothstep(.04, .35, uCity) * (1. - metalBar));
                float distFade = mix(1.0, .34, smoothstep(380., 2200., camDist));
                float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(850., 2800., camDist));
                float emitGain = .56 * mix(1.0, .65, shopLateDim) * distFade * shimmer;
                emit += shopGlow * (shopLit * paneCov * emitGain * nightOn);
              }

              albedo = mix(albedo, glassCol, shopGlass);
              ao *= mix(1.0, isDoorBay ? .46 : (fy > .62 ? .52 : .68), shopGlass);
              glassSpecMask = paneCov * 1.15;
            }
          } else if (vy > .45 && vy < topH - .25) {
            // --- Upper Facades by Architectural Kind ---
            if (isHigh) {
              // High-rise (archKind == 2): split between sleek Glass Curtain-Wall & Ribbed Precast Concrete towers
              bool isCurtainWall = seed < .58;
              float bayW = isCurtainWall ? 1.85 : 2.60;
              float floorH = isCurtainWall ? 3.60 : 3.45;
              float yStart = hasStorefront ? shopH : .45;
              vec2 g = vec2(vMeta.x / bayW, max(0., vy - yStart) / floorH);
              vec2 bayId = floor(g);
              vec2 f = fract(g);
              vec2 fwB = fwSafe / vec2(bayW, floorH);
              float tinyX = smoothstep(.18, .50, fwB.x);
              float tinyY = smoothstep(.18, .50, fwB.y);

              if (isCurtainWall) {
                // Glass Curtain-Wall Tower: slim vertical aluminum mullions + tinted blue-silver/bronze glass spandrels
                bool isBronze = vColor.r > vColor.b * 1.12;
                vec3 spandrelTint = isBronze ? vec3(.095, .076, .062) : vec3(.052, .082, .125);
                vec3 visionBase = isBronze ? vec3(.048, .044, .042) : vec3(.028, .048, .078);
                vec3 mullionCol = isBronze ? vec3(.14, .125, .115) : vec3(.30, .33, .37);

                float mullW = .065;
                float isMullion = (1. - smoothstep(mullW - min(fwB.x, .05), mullW + fwB.x, min(f.x, 1. - f.x))) * (1. - tinyX);
                float isTransom = (1. - smoothstep(.035, .065 + fwB.y, abs(f.y - .27))) * (1. - tinyY);
                float spandrelBand = (1. - smoothstep(.24 - min(fwB.y, .08), .28 + fwB.y, f.y)) * (1. - tinyY);
                float visionY = smoothstep(.27 - min(fwB.y, .08), .30 + fwB.y, f.y)
                              * (1. - smoothstep(.94 - min(fwB.y, .05), .97 + fwB.y, f.y));
                float visionX = smoothstep(mullW - min(fwB.x, .04), mullW + fwB.x, f.x)
                              * (1. - smoothstep((1. - mullW) - min(fwB.x, .04), (1. - mullW) + fwB.x, f.x));
                float winMask = mix(visionX, .86, tinyX) * mix(visionY, .68, tinyY);

                float roomHash = hash12(bayId + seed * 23.1);
                float paneVar = .84 + .32 * roomHash;
                float winNormY = clamp((f.y - .28) / .68, 0., 1.);
                float roomDetail = closeFade * (1. - max(tinyX, tinyY));
                // Analytic interior room parallax: recessed acoustic ceiling light panel + pulled venetian blinds + floor slab depth
                float roomY = clamp(winNormY + viewSlopeY * .22, 0., 1.);
                float blindDrop = step(.44, fract(roomHash * 7.13)) * mix(.20, .68, fract(roomHash * 13.9));
                float inBlind = smoothstep(1. - blindDrop - .04, 1. - blindDrop + .02, winNormY) * step(.01, blindDrop) * roomDetail;
                float ceilBand = smoothstep(.74, .95, roomY) * roomDetail;
                float floorShade = (1. - smoothstep(.05, .26, roomY)) * roomDetail;

                vec3 spandrelCol = mix(albedo * .45, spandrelTint, .72) + mix(uHorizon, uMid, .45) * (.082 * skyHint);
                vec3 dayGlass = visionBase * paneVar * mix(.82, 1.14, f.y) + mix(uHorizon, uMid, .45) * (.13 * skyHint);
                vec3 blindCol = mix(vec3(.20, .22, .24), vec3(.32, .30, .27), fract(roomHash * 11.7));
                dayGlass = mix(dayGlass, blindCol, inBlind * .34);
                dayGlass *= 1. - .20 * floorShade + .10 * ceilBand;

                float awake = step(.14, fract(seed * 7.31));
                float scheduleGain = mix(1.0, .14, officeLateDim);
                float rate = mix(.32, .66, clamp(uLit, 0., 1.)) * scheduleGain * .58 * awake;
                float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
                vec2 k0 = vec2(exp2(floor(lod)), 1.);
                vec2 roomCell = floor(bayId / k0);
                float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
                float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);
                float tempPick = hash12(bayId + seed * 5.9);
                vec3 glowCol = tempPick < .36
                  ? vec3(1.0, .62, .28)
                  : (tempPick < .76 ? vec3(.95, .93, .87) : vec3(.82, .91, 1.0));
                // Realistic interior luminance depth: glowing overhead office ceiling troffers + warm furnishings + shaded blinds
                float roomLum = mix(1.0, (.76 + .48 * ceilBand - .18 * floorShade) * (1. - .38 * inBlind), roomDetail);

                vec3 glassCol = dayGlass;
                if (uCity > .02 && litRoom > .5 && (winMask > .26 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                  glassCol = mix(dayGlass, glowCol * roomLum, smoothstep(.05, .40, uCity));
                  float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                  float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                  float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                  float emitGain = .50 * roomLum * mix(1.0, .72, officeLateDim) * distFade * farWallDamp * shimmer;
                  emit += glowCol * (litRoom * winMask * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
                }

                vec3 facadeCol = mix(spandrelCol, glassCol, winMask);
                float metalMask = clamp(max(isMullion, isTransom), 0., 1.);
                albedo = mix(facadeCol, mullionCol, metalMask);
                ao *= mix(.84, .66, winMask) * (1. - .10 * isTransom);
                glassSpecMask = (winMask * 1.52 * (1. - .34 * inBlind) + spandrelBand * .82) * (1. - metalMask);
              } else {
                // Ribbed Precast Concrete / Granite Office Tower: vertical structural ribs + deeply recessed punched bays
                float ribEdge = (1. - smoothstep(.04, .09 + fwB.x, abs(f.x - .19)))
                              + (1. - smoothstep(.04, .09 + fwB.x, abs(f.x - .81)));
                float pierMask = (1. - smoothstep(.18, .22 + fwB.x, f.x)) + smoothstep(.78 - fwB.x, .82, f.x);
                albedo *= mix(1.0, 1.07, clamp(pierMask, 0., 1.) * (1. - tinyX) * closeFade);
                ao *= 1. - .12 * clamp(ribEdge, 0., 1.) * (1. - tinyX) * closeFade;

                float slabBelt = (1. - smoothstep(.07, .14 + fwB.y, f.y)) * (1. - tinyY);
                albedo = mix(albedo, albedo * .76, slabBelt * .70);
                ao *= 1. - .10 * slabBelt;

                float xPad = .21;
                float yLo = .30;
                float yHi = .82;
                float wx = smoothstep(xPad - min(fwB.x, .08), xPad + fwB.x, f.x)
                         * (1. - smoothstep((1. - xPad) - min(fwB.x, .08), (1. - xPad) + fwB.x, f.x));
                float wy = smoothstep(yLo - min(fwB.y, .08), yLo + fwB.y, f.y)
                         * (1. - smoothstep(yHi - min(fwB.y, .08), yHi + fwB.y, f.y));
                float winMask = mix(wx, 1. - 2. * xPad, tinyX) * mix(wy, yHi - yLo, tinyY);

                // Pale recessed window sill directly below opening
                float sill = smoothstep(yLo - .06 - fwB.y, yLo - .01 + fwB.y, f.y)
                           * (1. - smoothstep(yLo - .01, yLo + .04 + fwB.y, f.y))
                           * wx * (1. - max(tinyX, tinyY)) * closeFade;
                albedo = mix(albedo, albedo * 1.24 + vec3(.04), sill * .8);

                if (winMask > .005) {
                  float roomHash = hash12(bayId + seed * 23.1);
                  float paneVar = .84 + .30 * roomHash;
                  float winNormY = clamp((f.y - yLo) / (yHi - yLo), 0., 1.);
                  float roomDetail = closeFade * (1. - max(tinyX, tinyY));
                  float roomY = clamp(winNormY + viewSlopeY * .20, 0., 1.);
                  float blindDrop = step(.46, fract(roomHash * 7.13)) * mix(.22, .66, fract(roomHash * 13.9));
                  float inBlind = smoothstep(1. - blindDrop - .04, 1. - blindDrop + .02, winNormY) * step(.01, blindDrop) * roomDetail;
                  float ceilBand = smoothstep(.74, .95, roomY) * roomDetail;
                  float floorShade = (1. - smoothstep(.05, .26, roomY)) * roomDetail;

                  vec3 dayGlass = vec3(.028, .042, .066) * paneVar + mix(uHorizon, uMid, .45) * (.092 * skyHint);
                  vec3 blindCol = mix(vec3(.22, .23, .25), vec3(.34, .32, .29), fract(roomHash * 11.7));
                  dayGlass = mix(dayGlass, blindCol, inBlind * .38);
                  dayGlass *= 1. - .18 * floorShade + .08 * ceilBand;

                  float awake = step(.16, fract(seed * 7.31));
                  float scheduleGain = mix(1.0, .14, officeLateDim);
                  float rate = mix(.30, .64, clamp(uLit, 0., 1.)) * scheduleGain * .54 * awake;
                  float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
                  vec2 k0 = vec2(exp2(floor(lod)), 1.);
                  vec2 roomCell = floor(bayId / k0);
                  float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
                  float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);
                  float coolMix = step(.46, hash12(bayId + seed * 5.9));
                  vec3 glowCol = mix(vec3(1.0, .57, .22), vec3(.93, .91, .85), coolMix * .68);
                  float roomLum = mix(1.0, (.78 + .44 * ceilBand - .18 * floorShade) * (1. - .36 * inBlind), roomDetail);

                  vec3 glassCol = dayGlass;
                  if (uCity > .02 && litRoom > .5 && (winMask > .26 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                    glassCol = mix(dayGlass, glowCol * roomLum, smoothstep(.05, .40, uCity));
                    float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                    float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                    float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                    float emitGain = .47 * roomLum * mix(1.0, .72, officeLateDim) * distFade * farWallDamp * shimmer;
                    emit += glowCol * (litRoom * winMask * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
                  }

                  albedo = mix(albedo, glassCol, winMask);
                  // Deep top lintel shadow inside recessed precast window bay
                  ao *= mix(1.0, f.y > .66 ? .46 : .62, winMask);
                  glassSpecMask = winMask * 1.18 * (1. - .32 * inBlind);
                }
              }

              // Subtle upper-crown / parapet architectural trim & night accent strip on tall towers (>= 36 m)
              if (topH >= 36.0 && vy > topH - 1.85) {
                float crownBand = smoothstep(topH - 1.65, topH - 1.35 + fwSafe.y, vy)
                                * (1. - smoothstep(topH - .42, topH - .18 + fwSafe.y, vy));
                albedo = mix(albedo, mix(albedo * 1.25, vec3(.34, .37, .41), .55), crownBand * .75);
                if (uCity > .06 && fract(seed * 41.9) < .56) {
                  float trimStrip = smoothstep(topH - 1.18, topH - .98 + fwSafe.y, vy)
                                  * (1. - smoothstep(topH - .68, topH - .46 + fwSafe.y, vy));
                  float cPick = fract(seed * 67.3);
                  vec3 crownAccent = cPick < .45
                    ? vec3(.98, .86, .66)
                    : (cPick < .78 ? vec3(.72, .86, 1.0) : vec3(1.0, .72, .42));
                  float crownFade = mix(1.0, .42, smoothstep(800., 4500., camDist));
                  float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3200., camDist));
                  emit += crownAccent * (trimStrip * .34 * crownFade * shimmer * smoothstep(.06, .35, uCity));
                }
              }
            } else if (isMid) {
              // Mid-rise (archKind == 1, 3-8F): deterministic split between Balcony Manshon & Tiled Tenant/Office
              bool isManshon = rSub < .54;
              float bayW = isManshon ? 3.20 : 2.65;
              float floorH = isManshon ? 2.95 : 3.20;
              float yStart = hasStorefront ? shopH : .45;
              vec2 g = vec2(vMeta.x / bayW, max(0., vy - yStart) / floorH);
              vec2 bayId = floor(g);
              vec2 f = fract(g);
              vec2 fwB = fwSafe / vec2(bayW, floorH);
              float tinyX = smoothstep(.18, .50, fwB.x);
              float tinyY = smoothstep(.18, .50, fwB.y);

              if (isManshon) {
                // Japanese Balcony Manshon: recessed shadowed loggia + light balustrade/handrail + sliding glass doors behind
                float slabEdge = (1. - smoothstep(.05, .10 + fwB.y, f.y)) * (1. - tinyY);
                albedo = mix(albedo, albedo * .78, slabEdge * .65);
                ao *= 1. - .10 * slabEdge;

                float balX = smoothstep(.08 - min(fwB.x, .04), .08 + fwB.x, f.x)
                           * (1. - smoothstep(.92 - min(fwB.x, .04), .92 + fwB.x, f.x));
                float balY = smoothstep(.08 - min(fwB.y, .04), .08 + fwB.y, f.y)
                           * (1. - smoothstep(.92 - min(fwB.y, .04), .92 + fwB.y, f.y));
                float balMask = mix(balX, .82, tinyX) * mix(balY, .80, tinyY);

                // Lower balcony balustrade panel (f.y in 0.08..0.44) + light horizontal handrail cap (0.42..0.47)
                float railWall = (1. - smoothstep(.42 - min(fwB.y, .04), .45 + fwB.y, f.y)) * balMask;
                float railCap = smoothstep(.41 - min(fwB.y, .03), .44 + fwB.y, f.y)
                              * (1. - smoothstep(.46, .50 + fwB.y, f.y)) * balX * (1. - tinyY);
                bool frostedRail = rTone > .55;
                vec3 railCol = frostedRail
                  ? mix(vec3(.24, .30, .36), albedo, .35)
                  : mix(albedo, vec3(.48, .48, .46), .42);

                // Recessed balcony loggia interior & sliding glass doors behind rail (f.y in 0.45..0.90)
                float loggiaMask = smoothstep(.44 - min(fwB.y, .04), .47 + fwB.y, f.y) * balMask;
                float doorX = smoothstep(.16 - min(fwB.x, .05), .16 + fwB.x, f.x)
                            * (1. - smoothstep(.84 - min(fwB.x, .05), .84 + fwB.x, f.x));
                float doorY = smoothstep(.45 - min(fwB.y, .04), .48 + fwB.y, f.y)
                            * (1. - smoothstep(.87 - min(fwB.y, .04), .89 + fwB.y, f.y));
                float doorGlass = mix(doorX, .66, tinyX) * mix(doorY, .40, tinyY);
                float doorMull = (1. - smoothstep(.015, .025 + fwB.x, abs(f.x - .5))) * doorGlass * (1. - tinyX) * closeFade;

                // Darken shadowed alcove behind balcony
                albedo = mix(albedo, albedo * .56, loggiaMask * .72);
                ao *= mix(1.0, f.y > .82 ? .44 : .56, loggiaMask);

                if (doorGlass > .005) {
                  float paneVar = .88 + .22 * hash12(bayId + seed * 23.1);
                  vec3 dayGlass = vec3(.030, .046, .070) * paneVar + mix(uHorizon, uMid, .45) * (.048 * skyHint);

                  float awake = step(.14, fract(seed * 7.31));
                  float scheduleGain = mix(1.0, .18, homeLateDim);
                  float rate = mix(.30, .62, clamp(uLit, 0., 1.)) * scheduleGain * .48 * awake;
                  float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
                  vec2 k0 = vec2(exp2(floor(lod)), 1.);
                  vec2 roomCell = floor(bayId / k0);
                  float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
                  float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);
                  float coolMix = step(.72, hash12(bayId + seed * 5.9));
                  vec3 glowCol = mix(vec3(1.0, .54, .20), vec3(.92, .88, .80), coolMix * .56);

                  vec3 glassCol = mix(dayGlass, vec3(.22, .23, .24), doorMull);
                  float paneCov = doorGlass * (1. - doorMull);
                  if (uCity > .02 && litRoom > .5 && (paneCov > .22 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                    glassCol = mix(glassCol, glowCol, smoothstep(.05, .40, uCity) * (1. - doorMull));
                    float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                    float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                    float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                    float emitGain = .44 * mix(1.0, .72, homeLateDim) * distFade * farWallDamp * shimmer;
                    emit += glowCol * (litRoom * paneCov * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
                  }

                  albedo = mix(albedo, glassCol, doorGlass);
                  glassSpecMask = paneCov * .85;
                }

                // Apply balcony parapet & bright handrail cap on top of lower loggia
                albedo = mix(albedo, railCol, railWall * .92);
                ao = mix(ao, .95, railWall * .70);
                albedo = mix(albedo, vec3(.52, .54, .56), railCap * .90);
                if (frostedRail) glassSpecMask = max(glassSpecMask, railWall * .42);
              } else {
                // Tiled Tenant / Office Building ("Zakkabiru"): exterior ceramic tiles + column pilasters + spandrel bands + framed windows
                float tileFade = closeFade * (1. - smoothstep(.09, .30, fw));
                float groutX = 1. - smoothstep(.03, .08 + fwSafe.x * 2.2, abs(fract(vMeta.x / .45) - .5));
                float groutY = 1. - smoothstep(.05, .12 + fwSafe.y * 4.5, abs(fract(vy / .22) - .5));
                float grout = max(groutX, groutY) * tileFade;
                albedo *= 1. - .075 * grout;

                // Vertical structural column pilasters & horizontal spandrel belt
                float pilaster = clamp((1. - smoothstep(.11, .14 + fwB.x, f.x)) + smoothstep(.86 - fwB.x, .89, f.x), 0., 1.) * (1. - tinyX);
                float spandrel = (1. - smoothstep(.24, .28 + fwB.y, f.y)) * (1. - tinyY);
                albedo = mix(albedo, albedo * 1.07, pilaster * .65 * closeFade);
                albedo = mix(albedo, albedo * .86, spandrel * .45);
                ao *= 1. - .08 * (1. - smoothstep(.06, .12 + fwB.y, f.y)) * (1. - tinyY);

                float xPad = .16;
                float yLo = .29;
                float yHi = .82;
                float wx = smoothstep(xPad - min(fwB.x, .06), xPad + fwB.x, f.x)
                         * (1. - smoothstep((1. - xPad) - min(fwB.x, .06), (1. - xPad) + fwB.x, f.x));
                float wy = smoothstep(yLo - min(fwB.y, .06), yLo + fwB.y, f.y)
                         * (1. - smoothstep(yHi - min(fwB.y, .06), yHi + fwB.y, f.y));
                float bayExists = step(.10, hash12(bayId + seed * 11.7));
                float winMask = mix(wx, 1. - 2. * xPad, tinyX) * mix(wy, yHi - yLo, tinyY) * mix(bayExists, .90, max(tinyX, tinyY));

                if (winMask > .005) {
                  float winNormY = clamp((f.y - yLo) / (yHi - yLo), 0., 1.);
                  float frameX = (1. - smoothstep(xPad + .035 - min(fwB.x, .02), xPad + .035 + fwB.x, f.x))
                               + smoothstep((1. - xPad - .035) - min(fwB.x, .02), (1. - xPad - .035) + fwB.x, f.x);
                  float frameY = (1. - smoothstep(.06, .08 + fwB.y * 1.8, winNormY))
                               + smoothstep(.92 - min(fwB.y * 1.8, .06), .94 + fwB.y * 1.8, winNormY);
                  float mull = (1. - smoothstep(.014, .024 + fwB.x, abs(f.x - .5))) * (1. - tinyX);
                  float frameCov = clamp(max(max(frameX, frameY) * (1. - max(tinyX, tinyY)), mull), 0., 1.) * closeFade;

                  float paneVar = .88 + .24 * hash12(bayId + seed * 23.1);
                  vec3 dayGlass = vec3(.032, .048, .074) * paneVar + mix(uHorizon, uMid, .45) * (.058 * skyHint);
                  vec3 sashCol = vec3(.14, .15, .165);

                  float awake = step(.16, fract(seed * 7.31));
                  float lateDim = mix(homeLateDim, officeLateDim, .55);
                  float scheduleGain = mix(1.0, .20, lateDim);
                  float rate = mix(.28, .62, clamp(uLit, 0., 1.)) * scheduleGain * .48 * awake;
                  float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
                  vec2 k0 = vec2(exp2(floor(lod)), 1.);
                  vec2 roomCell = floor(bayId / k0);
                  float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
                  float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);
                  float coolMix = step(.54, hash12(bayId + seed * 5.9));
                  vec3 glowCol = mix(vec3(1.0, .56, .22), vec3(.90, .88, .82), coolMix * .64);

                  vec3 glassCol = dayGlass;
                  float paneCov = winMask * (1. - frameCov);
                  if (uCity > .02 && litRoom > .5 && (paneCov > .24 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                    glassCol = mix(dayGlass, glowCol, smoothstep(.05, .40, uCity));
                    float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                    float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                    float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                    float emitGain = .43 * mix(1.0, .72, lateDim) * distFade * farWallDamp * shimmer;
                    emit += glowCol * (litRoom * paneCov * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
                  }

                  albedo = mix(albedo, mix(glassCol, sashCol, frameCov), winMask);
                  ao *= mix(1.0, mix(winNormY > .70 ? .50 : .64, .88, frameCov), winMask);
                  glassSpecMask = paneCov * 1.02;
                }

                // Vertical Japanese commercial street signboards (sode-kanban) on lower 2F-5F pilasters with procedural kanji lettering up close
                if (hasStorefront && vy > shopH + .25 && vy < min(topH - 1.1, 18.5) && closeFade > .02) {
                  float colSeed = hash12(vec2(bayId.x, seed * 37.1));
                  if (colSeed > .64) {
                    float sbX = (1. - smoothstep(.11 - min(fwB.x, .03), .12 + fwB.x, f.x))
                              * smoothstep(.015, .03 + fwB.x, f.x);
                    float sbY = smoothstep(.16 - min(fwB.y, .04), .19 + fwB.y, f.y)
                              * (1. - smoothstep(.84 - min(fwB.y, .04), .87 + fwB.y, f.y));
                    float sbMask = sbX * sbY * closeFade * (1. - max(tinyX, tinyY));
                    if (sbMask > .01) {
                      float palS = fract(colSeed * 19.7 + bayId.y * .37);
                      vec3 sbCol =
                        palS < .22 ? vec3(.64, .11, .10) :
                        palS < .44 ? vec3(.09, .24, .56) :
                        palS < .66 ? vec3(.78, .74, .66) :
                        palS < .84 ? vec3(.76, .48, .08) :
                                     vec3(.09, .42, .24);
                      if (signFade > .02) {
                        float vIdx = 8.0 + floor(palS * 8.0);
                        float colIdx = mod(vIdx, 4.0);
                        float rowIdx = floor(vIdx / 4.0);
                        vec2 locUv = vec2(clamp((f.x - .02) / .095, .04, .96), clamp((f.y - .17) / .68, .04, .96));
                        vec2 atlasUv = vec2((colIdx + locUv.x) * .25, 1.0 - (rowIdx + (1.0 - locUv.y)) * .25);
                        vec3 texSb = textureLod(uSignTex, atlasUv, signMip).rgb;
                        sbCol = mix(sbCol, texSb, signFade * .92);
                      }
                      albedo = mix(albedo, sbCol, sbMask * .92);
                      ao = mix(ao, .96, sbMask * .75);
                      if (uCity > .05) {
                        float sbDistFade = mix(1.0, .26, smoothstep(220., 950., camDist));
                        emit += sbCol * (sbMask * .58 * mix(1.0, .28, shopLateDim) * sbDistFade * nightOn);
                      }
                    }
                  }
                }
              }
            } else {
              // Residential Houses (archKind == 0): two-tone 1F/2F split, horizontal siding/stucco grain,
              // framed sliding windows with sills & interior shade variation, plus crisp eaves drop-shadow!
              bool isTwoTone = rSub < .42 && topH >= 4.4 && !hasStorefront;
              if (isTwoTone) {
                float split2F = smoothstep(2.60 - fwSafe.y, 2.70 + fwSafe.y, vy);
                vec3 lowerTone = mix(albedo * .72, vec3(.24, .235, .225), .42);
                albedo = mix(lowerTone, albedo * 1.04, split2F);
                // Crisp horizontal belly-band trim strip (幕板) between 1F and 2F
                float trimBand = smoothstep(2.56, 2.61 + fwSafe.y, vy)
                               * (1. - smoothstep(2.68, 2.74 + fwSafe.y, vy)) * closeFade;
                albedo = mix(albedo, vec3(.28, .285, .29), trimBand * .72);
              }

              // Subtle horizontal siding lap lines (~55%) or warm stucco micro-grain (~45%)
              float texFade = closeFade * (1. - smoothstep(.07, .24, fw));
              if (rStyle < .55) {
                float lap = sin(vy * 22.4) * .034 * texFade;
                albedo *= 1.0 + lap;
              } else {
                float stucco = (vnoise(vMeta.xy * 5.2 + seed * 19.0) - .5) * .065 * texFade;
                albedo *= 1.0 + stucco;
              }

              // Eaves overhang drop-shadow immediately below wallTopH
              float eaveShadow = smoothstep(topH - .72, topH - .02, vy) * step(1.5, topH);
              ao *= mix(1.0, .58, eaveShadow);

              if (vy < topH - .38) {
                float bayW = 2.85;
                float floorH = 2.65;
                vec2 g = vec2(vMeta.x / bayW, max(0., vy - .45) / floorH);
                vec2 bayId = floor(g);
                vec2 f = fract(g);
                vec2 fwB = fwSafe / vec2(bayW, floorH);
                float tinyX = smoothstep(.18, .50, fwB.x);
                float tinyY = smoothstep(.18, .50, fwB.y);

                float xPad = .23;
                float yLo = .32;
                float yHi = .76;
                float wx = smoothstep(xPad - min(fwB.x, .06), xPad + fwB.x, f.x)
                         * (1. - smoothstep((1. - xPad) - min(fwB.x, .06), (1. - xPad) + fwB.x, f.x));
                float wy = smoothstep(yLo - min(fwB.y, .06), yLo + fwB.y, f.y)
                         * (1. - smoothstep(yHi - min(fwB.y, .06), yHi + fwB.y, f.y));
                float bayRand = hash12(bayId + seed * 11.7);
                float bayExists = step(.50, bayRand);
                float winMask = mix(wx, 1. - 2. * xPad, tinyX) * mix(wy, yHi - yLo, tinyY) * mix(bayExists, .50, max(tinyX, tinyY));

                // Subtle pale window sill & cast under-sill shadow
                float sill = smoothstep(yLo - .05 - fwB.y, yLo - .01 + fwB.y, f.y)
                           * (1. - smoothstep(yLo - .01, yLo + .03 + fwB.y, f.y))
                           * wx * bayExists * (1. - max(tinyX, tinyY)) * closeFade;
                float sillShade = smoothstep(yLo - .12 - fwB.y, yLo - .05 + fwB.y, f.y)
                                * (1. - smoothstep(yLo - .05, yLo - .01 + fwB.y, f.y))
                                * wx * bayExists * (1. - max(tinyX, tinyY)) * closeFade;
                albedo = mix(albedo, vec3(.42, .425, .42), sill * .68);
                ao *= 1. - .16 * sillShade;

                if (winMask > .005) {
                  float winNormY = clamp((f.y - yLo) / (yHi - yLo), 0., 1.);
                  float borderX = (1. - smoothstep(xPad + .032 - min(fwB.x, .02), xPad + .032 + fwB.x, f.x))
                                + smoothstep((1. - xPad - .032) - min(fwB.x, .02), (1. - xPad - .032) + fwB.x, f.x);
                  float borderY = (1. - smoothstep(.07, .09 + fwB.y * 2.0, winNormY))
                                + smoothstep(.91 - min(fwB.y * 2.0, .06), .93 + fwB.y * 2.0, winNormY);
                  float mull = (1. - smoothstep(.014, .024 + fwB.x, abs(f.x - .5))) * (1. - tinyX);
                  float frameCov = clamp(max(max(borderX, borderY) * (1. - max(tinyX, tinyY)), mull), 0., 1.) * closeFade;

                  vec3 sashCol = rTone > .5 ? vec3(.34, .35, .36) : vec3(.14, .145, .155);
                  // Interior shade / curtain variation per room
                  float shadeVar = .74 + .42 * hash12(bayId + seed * 23.1);
                  float curtain = smoothstep(.55, .95, hash12(bayId + seed * 37.9)) * closeFade;
                  vec3 dayGlass = mix(vec3(.028, .042, .066) * shadeVar, vec3(.16, .15, .13), curtain * .28)
                                + mix(uHorizon, uMid, .45) * (.048 * skyHint);

                  float awake = step(.16, fract(seed * 7.31));
                  float scheduleGain = mix(1.0, .18, homeLateDim);
                  float rate = mix(.28, .62, clamp(uLit, 0., 1.)) * scheduleGain * .38 * awake;
                  float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
                  vec2 k0 = vec2(exp2(floor(lod)), 1.);
                  vec2 roomCell = floor(bayId / k0);
                  float shift = floor((uClock + 2.0 * hash12(roomCell + seed * 17.3)) / 2.0);
                  float litRoom = step(hash12(roomCell * vec2(1.7, 3.1) + seed * 31.3 + shift * 7.13), rate);
                  vec3 glowCol = vec3(1.0, .54, .20);

                  vec3 glassCol = dayGlass;
                  float paneCov = winMask * (1. - frameCov);
                  if (uCity > .02 && litRoom > .5 && (paneCov > .24 || (max(tinyX, tinyY) > .30 && uCity > .22))) {
                    glassCol = mix(dayGlass, glowCol, smoothstep(.05, .40, uCity));
                    float distFade = mix(1.0, .38, smoothstep(420., 2600., camDist));
                    float farWallDamp = mix(1.0, .68, max(tinyX, tinyY));
                    float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                    float emitGain = .36 * mix(1.0, .72, homeLateDim) * distFade * farWallDamp * shimmer;
                    emit += glowCol * (litRoom * paneCov * emitGain * (max(tinyX, tinyY) > .30 ? smoothstep(.22, .50, uCity) : nightOn));
                  }

                  albedo = mix(albedo, mix(glassCol, sashCol, frameCov), winMask);
                  ao *= mix(1.0, mix(winNormY > .70 ? .52 : .64, .88, frameCov), winMask);
                  glassSpecMask = paneCov * .68;
                }
              }
            }
          }
        }

        // Gaussian pixel filter for sinusoidal 2F/4F ribbons and wider structural bays.
        // With sigma = pixel footprint / sqrt(12), each harmonic fades to its area mean.
        if (packed >= 1.0 && packed < 3.0 && closeFade < 1.0) {
          bool curtain = packed >= 2.0 && fract(packed) < .58;
          float floorM = packed >= 2.0 ? (curtain ? 3.60 : 3.45) : (fract(fract(packed) * 31.41) < .54 ? 2.95 : 3.20);
          float pierM = curtain ? 11.1 : 10.4;
          vec3 cycles = vec3(vMeta.yy / (floorM * vec2(2., 4.)), vMeta.x / pierM);
          vec3 footprint = vec3(fwSafe.yy / (floorM * vec2(2., 4.)), fwSafe.x / pierM);
          vec3 waves = cos(6.2831853 * cycles) * exp(-1.644934 * footprint * footprint);
          float macroPane = .52 - .27 * waves.x - .19 * waves.y;
          float colBay = .5 + .5 * waves.z;
          float halfPixel = max(.12, fwSafe.y * .5);
          float podiumH = min(vMeta.z * .28, packed >= 2.0 ? 7.2 : 3.8);
          float podium = 1. - smoothstep(podiumH - halfPixel, podiumH + halfPixel, vMeta.y);
          float corniceH = clamp(.027 * vMeta.z, .7, 3.2);
          float cornice = (1. - smoothstep(corniceH - halfPixel, corniceH + halfPixel, vMeta.z - vMeta.y))
                        * min(1., corniceH / halfPixel);
          float glazing = macroPane * (1. - .38 * colBay) * (1. - cornice);
          vec3 facade = vColor * mix(.88, 1.12, clamp(vMeta.y / max(vMeta.z, 1.), 0., 1.));
          facade *= 1. + .14 * colBay - (curtain ? .53 : .35) * glazing;
          facade *= 1. - .32 * podium + .38 * cornice;
          albedo = mix(facade, albedo, closeFade);
          ao = mix(1. - .17 * podium, ao, closeFade);
          // Feed the same skyColor/Fresnel response as the close-up glass.
          glassSpecMask = mix(glassSpecMask, glazing * (curtain ? 1.12 : .25), 1. - closeFade);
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
        float aoFactor = clamp(ao, .40, 1.0);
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

        if (uWetness > .004) {
          lit = applySurfaceRainWeather(lit, albedo, n, vWorld, sh, snowCov);
        }

        // View-dependent Fresnel sky & live cloud reflections, per-pane wobble, opposite-skyline mirror & solar/lunar glints
        if (glassSpecMask > .001) {
          vec3 vDeltaN = vWorld - cameraPosition;
          vec3 viewW = vDeltaN / max(length(vDeltaN), 1e-4);
          float nwCurtain = (packed >= 2.0 && fract(packed) < .58) ? 1.0 : smoothstep(.85, 1.35, glassSpecMask) * .65;
          vec3 nRefl = n;
          float wobbleFade = (1. - smoothstep(260., 960., camDist)) * (1. - abs(n.y));
          if (wobbleFade > .01) {
            vec2 paneCell = floor(vMeta.xy / vec2(nwCurtain > .5 ? 1.85 : 2.65, nwCurtain > .5 ? 3.60 : 3.20));
            float pHash = hash12(paneCell + vec2(fract(packed) * 37.1, 9.3));
            vec2 wtN = vec2(-n.z, n.x);
            float wtNLen = length(wtN);
            vec3 tanN = wtNLen > 1e-4 ? vec3(wtN.x, 0., wtN.y) / wtNLen : vec3(1., 0., 0.);
            float tiltU = (fract(pHash * 17.3) - .5) * mix(.024, .048, nwCurtain) * wobbleFade;
            float tiltV = (fract(pHash * 31.7) - .5) * mix(.018, .036, nwCurtain) * wobbleFade;
            nRefl = normalize(n + tanN * tiltU + vec3(0., tiltV, 0.));
          }
          float ndotv = clamp(dot(-viewW, nRefl), 0., 1.);
          float omv = 1. - ndotv;
          float omv2 = omv * omv;
          float omv5 = omv2 * omv2 * omv;
          float f0 = mix(.06, .18, nwCurtain);
          float fres = f0 + (mix(.56, .92, nwCurtain) - f0) * omv5;
          vec3 reflDir = reflect(viewW, nRefl);
          float reflElev = reflDir.y;
          vec3 rNorm = normalize(reflDir);
          vec3 skyDir = normalize(vec3(reflDir.x, clamp(reflElev + .025, .004, 1.), reflDir.z));
          vec3 skyRefl = reflectSkyAndClouds(skyDir, vWorld, mix(.22, .06, nwCurtain));
          float dayBoost = 1. - uCity;
          if (reflElev < .18) {
            vec2 rxz = length(rNorm.xz) > 1e-4 ? rNorm.xz : vec2(1., 0.);
            float azRefl = atan(rxz.y, rxz.x);
            float cityCol1 = floor(azRefl * 18.0 + 3.1);
            float cityCol2 = floor(azRefl * 42.0 + 11.7);
            float skyLineH = -0.02 + 0.11 * hash12(vec2(cityCol1, 4.7)) * step(0.28, hash12(vec2(cityCol1, 9.2)))
                                   + 0.06 * hash12(vec2(cityCol2, 2.3));
            float inOppTower = 1.0 - smoothstep(skyLineH - 0.02, skyLineH + 0.02, reflElev);
            vec2 sunXz = length(uSunDir.xz) > 1e-4 ? normalize(uSunDir.xz) : vec2(1., 0.);
            float oppSunSide = clamp(dot(normalize(rxz), sunXz) * 0.5 + 0.5, 0.0, 1.0);
            float goldenRefl = smoothstep(-0.06, 0.04, uSunDir.y) * (1.0 - smoothstep(0.16, 0.44, uSunDir.y));
            vec3 oppBase = mix(uZenith * 0.18 + vec3(0.018, 0.022, 0.030), uHorizon * 0.42 + uSunLight * (0.14 + 0.12 * goldenRefl), oppSunSide * 0.72 * dayBoost);
            float oppBand = smoothstep(0.35, 0.75, fract(reflElev * 52.0 + hash12(vec2(cityCol2, 7.1))));
            float oppWin = step(0.55, hash12(vec2(cityCol2, floor(reflElev * 52.0))));
            vec3 oppBounce = uSunLight * vec3(1.08, 0.84, 0.54) * oppBand * oppWin * oppSunSide * 0.16 * goldenRefl * dayBoost;
            vec3 oppNight = vec3(0.95, 0.62, 0.28) * oppBand * oppWin * 0.34 * uCity;
            float oppDepth = mix(0.66, 1.0, smoothstep(-0.40, -0.02, reflElev));
            vec3 oppCol = oppBase * (0.72 + 0.28 * oppBand) * oppDepth + oppBounce + oppNight;
            skyRefl = mix(skyRefl, oppCol, inOppTower * 0.88);
          }
          float sunDotRaw = clamp(dot(rNorm, uSunDir), 0., 1.);
          float sunDot = max(sunDotRaw, 1e-4);
          float sunCore = (sunDotRaw > 1e-4 ? pow(sunDot, 160.) : 0.) * (.42 + 1.18 * nwCurtain);
          float sunSheen = (sunDotRaw > 1e-4 ? pow(sunDot, 28.) : 0.) * (.12 + .32 * nwCurtain);
          vec3 sunGlint = dayBoost > .01 ? uSunLight * (sunCore + sunSheen) * sh * dayBoost : vec3(0.);
          float moonDot = clamp(dot(rNorm, uMoonDir), 0., 1.);
          float moonGlint = (uCity > .01 && moonDot > 1e-4) ? pow(max(moonDot, 1e-4), 60.) * (1.1 + 1.2 * nwCurtain) * uCity : 0.;
          lit += (skyRefl * fres * mix(.34, .82, dayBoost) + sunGlint + uMoonLight * moonGlint) * glassSpecMask;
        }

        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.);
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
  uGridOriginMod: { value: THREE.Vector4 },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, uOriginMod, uGridOriginMod },
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      uniform vec4 uGridOriginMod; // xy = mod(ox,2048), mod(oz,2048); zw = invSx, invSy
      attribute vec3 aColor;
      attribute float aKind; // 0 = road deck, 1 = rail track, 2 = concrete viaduct fascia/pier
      attribute vec3 aRibbonUv; // x = acrossM (-halfW..+halfW), y = alongM, z = halfW
      varying vec3 vWorld;
      varying vec2 vGridXZ;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vKind;
      varying vec3 vRibbon;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vGridXZ = wp.xz * uGridOriginMod.zw + uGridOriginMod.xy;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vKind = aKind;
        vRibbon = aRibbonUv;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      ${STREET_LAMPS_GLSL}
      ${WET_ROAD_GLSL}
      ${NATIONWIDE_HIGHWAY_TRAFFIC_GLSL}
      uniform vec2 uOriginMod;
      varying vec3 vWorld;
      varying vec2 vGridXZ;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vKind;
      varying vec3 vRibbon;
      void main() {
        // Uniform control flow: all screen-space derivatives & shadow lookups run before branches.
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        vec2 gridDx = dFdx(vGridXZ), gridDy = dFdy(vGridXZ);
        float fp = max(length(gridDx), length(gridDy));
        vec2 fwRib = max(fwidth(vRibbon.xy), vec2(.004));
        float camDist = length(vWorld - cameraPosition);
        float laneFade = 1. - smoothstep(420., 1200., camDist);
        float microFade = 1. - smoothstep(120., 520., camDist);

        vec2 q = vWorld.xz + uOriginMod;
        vec2 lampQ = mod(vGridXZ, 2048.0);
        vec3 baseCol = vColor;
        float railMetalMask = 0.;
        float halfW = vRibbon.z;
        float across = vRibbon.x;
        float along = vRibbon.y;

        if (vKind < .5 && n.y > .5 && halfW > .2) {
          // Road top deck: asphalt micro-grain + pale concrete sidewalks/curbs + crisp longitudinal lane markings
          float absAcross = abs(across);
          float edgeDist = max(0., halfW - absAcross);

          // Subtle multi-scale asphalt aggregate grain + faint lane tire-wear polish
          float grain = (vnoise(q * 2.1) * .58 + vnoise(q * 7.4 + 11.3) * .42 - .5) * .16 * microFade;
          float wear = exp(-pow(abs(absAcross - min(halfW * .42, 2.6)) * 1.15, 2.0)) * .08 * microFade;
          baseCol *= (1.0 + grain) * (1.0 - wear);

          // Pale concrete sidewalk + curb stone + dark gutter crease along road edges
          float sidewalkW = halfW >= 6.5 ? 1.50 : (halfW >= 3.8 ? 1.00 : (halfW >= 2.0 ? .45 : 0.));
          if (sidewalkW > .1 && laneFade > .005) {
            float fwX = fwRib.x;
            float swMask = (1. - smoothstep(sidewalkW - fwX, sidewalkW + fwX, edgeDist)) * laneFade;
            float curbMask = smoothstep(sidewalkW - .20 - fwX, sidewalkW - .14 + fwX, edgeDist)
                           * (1. - smoothstep(sidewalkW - .02, sidewalkW + .06 + fwX, edgeDist)) * laneFade;
            float gutter = smoothstep(sidewalkW, sidewalkW + .06 + fwX, edgeDist)
                         * (1. - smoothstep(sidewalkW + .12, sidewalkW + .28 + fwX, edgeDist)) * microFade;
            float jointFade = microFade * (1. - smoothstep(.18, .65, fwRib.y));
            float swJoint = (1. - smoothstep(.03, .07 + fwRib.y * .5, abs(fract(along * .5) - .5))) * jointFade;
            vec3 swCol = vec3(.255, .258, .250) * (1. - .09 * swJoint);
            baseCol = mix(baseCol, swCol, swMask * .90);
            baseCol = mix(baseCol, vec3(.34, .345, .34), curbMask * .72);
            baseCol *= 1. - .26 * gutter;
          }

          // Crisp longitudinal lane markings (fwidth-antialiased, distance-faded beyond 1.2 km)
          if (laneFade > .005 && halfW >= 3.4) {
            float fwX = fwRib.x;
            float fwY = fwRib.y;
            float aaX = max(fwX, .035);
            float aaY = max(fwY, .08);
            float lineFade = laneFade * (1. - smoothstep(.28, .95, fwX));
            vec3 paintWhite = vec3(.56, .57, .55);
            vec3 paintAmber = vec3(.68, .43, .075);

            // Solid white road-shoulder edge lines just inside curb/sidewalk
            float edgeLinePos = max(.4, halfW - sidewalkW - .24);
            float shoulderLine = (1. - smoothstep(.06 - min(aaX, .04), .06 + aaX, abs(absAcross - edgeLinePos))) * lineFade;
            baseCol = mix(baseCol, paintWhite, shoulderLine * .84);

            // Dash pattern along polyline (5 m dash / 5 m gap)
            float dashPhase = fract(along / 10.0);
            float dashMask = smoothstep(.04, .06 + aaY * .1, dashPhase)
                           * (1. - smoothstep(.52, .54 + aaY * .1, dashPhase))
                           * (1. - smoothstep(.22, .75, fwY * .1));

            if (halfW >= 6.5) {
              // Major 4-6 lane arterial / expressway: amber center median + dashed lane dividers
              if (halfW >= 9.5) {
                float medCurb = (1. - smoothstep(.42 - min(aaX, .15), .42 + aaX, absAcross)) * lineFade;
                baseCol = mix(baseCol, vec3(.19, .195, .198), medCurb * .88);
                float medEdge = (1. - smoothstep(.07 - min(aaX, .04), .07 + aaX, abs(absAcross - .52))) * lineFade;
                baseCol = mix(baseCol, paintAmber, medEdge * .90);
              } else {
                float dblAmber = (1. - smoothstep(.065 - min(aaX, .04), .065 + aaX, abs(absAcross - .14))) * lineFade;
                baseCol = mix(baseCol, paintAmber, dblAmber * .90);
              }
              float lane1 = (1. - smoothstep(.065 - min(aaX, .04), .065 + aaX, abs(absAcross - 3.2))) * dashMask * lineFade;
              baseCol = mix(baseCol, paintWhite, lane1 * .84);
              if (halfW >= 9.5) {
                float lane2 = (1. - smoothstep(.065 - min(aaX, .04), .065 + aaX, abs(absAcross - 6.2))) * dashMask * lineFade;
                baseCol = mix(baseCol, paintWhite, lane2 * .80);
              }
            } else {
              // Standard 2-lane street: crisp dashed white centerline
              float centerDash = (1. - smoothstep(.065 - min(aaX, .04), .065 + aaX, absAcross)) * dashMask * lineFade;
              baseCol = mix(baseCol, paintWhite, centerDash * .82);
            }

            // Procedural Japanese zebra crosswalks (oudan-hodou) & left-hand-traffic stop bars on surface urban avenues
            // Excludes motorways / elevated viaduct bridges (halfW >= 7.2 m) while covering 2-lane & 4-lane city streets.
            if (halfW >= 4.1 && halfW < 7.2) {
              float xwFade = (1. - smoothstep(260., 760., camDist)) * (1. - smoothstep(.16, .55, fwX));
              if (xwFade > .005) {
                float blockAlong = fract(along / 48.0) * 48.0;
                float xwY = smoothstep(2.0 - aaY, 2.0 + aaY, blockAlong)
                          * (1. - smoothstep(5.8 - aaY, 5.8 + aaY, blockAlong));
                float xwSpan = 1. - smoothstep(edgeLinePos - .24 - aaX, edgeLinePos - .14 + aaX, absAcross);
                float stripeF = fract((across + .45) / .90);
                float stripeBar = smoothstep(.24 - min(fwX, .12), .26 + fwX, stripeF)
                                * (1. - smoothstep(.74 - min(fwX, .12), .76 + fwX, stripeF));
                float xwMask = xwY * xwSpan * stripeBar * xwFade;
                // +across is right of +along; Japan left-hand traffic places stop bars on -across for +along and +across for -along.
                float stopFwd = smoothstep(.25 - aaY, .35 + aaY, blockAlong)
                              * (1. - smoothstep(.65 - aaY, .75 + aaY, blockAlong))
                              * smoothstep(.20, .35 + aaX, -across) * xwSpan;
                float stopRev = smoothstep(7.05 - aaY, 7.15 + aaY, blockAlong)
                              * (1. - smoothstep(7.45 - aaY, 7.55 + aaY, blockAlong))
                              * smoothstep(.20, .35 + aaX, across) * xwSpan;
                float markMask = clamp(max(xwMask, max(stopFwd, stopRev) * xwFade), 0., 1.);
                baseCol = mix(baseCol, paintWhite * 1.06, markMask * .86);
              }
            }
          }
        } else if (vKind >= .5 && vKind < 1.5 && n.y > .5 && halfW > .2) {
          // Railway ribbons: crushed ballast micro-texture + wooden/concrete sleepers + gleaming steel rails
          float ballast = (vnoise(q * 3.6) * .56 + vnoise(q * 11.2 + 7.1) * .44 - .5) * .26 * microFade;
          float shoulderLift = smoothstep(halfW * .58, halfW, abs(across)) * .16;
          baseCol = baseCol * (1.0 + ballast + shoulderLift);

          // Anti-aliased cross-sleepers (0.68 m spacing along track)
          float sleeperFade = microFade * (1. - smoothstep(.14, .48, fwRib.y / .68));
          float trackCenterOff = halfW >= 2.2 ? 1.40 : 0.0;
          float localAcross = halfW >= 2.2 ? abs(abs(across) - trackCenterOff) : abs(across);
          float inSleeperSpan = 1. - smoothstep(.98 - min(fwRib.x, .08), .98 + fwRib.x, localAcross);
          float tieF = fract(along / .68);
          float tieMask = (1. - smoothstep(.18, .28 + fwRib.y * 1.4, abs(tieF - .5))) * inSleeperSpan * sleeperFade;
          baseCol = mix(baseCol, vec3(.048, .040, .034), tieMask * .72);

          // Parallel 1067 mm narrow-gauge steel rails with metallic sheen
          float railFade = laneFade * (1. - smoothstep(.18, .65, fwRib.x));
          float railDist = abs(localAcross - .53);
          float railMask = (1. - smoothstep(.045, .075 + fwRib.x, railDist)) * railFade;
          baseCol = mix(baseCol, vec3(.34, .36, .39), railMask * .92);
          railMetalMask = railMask;
        } else if (vKind > 1.5) {
          // Subtle Option-B directional contrast + expansion joints on concrete viaduct fascia & piers
          vec3 an = abs(n);
          float faceK = n.y > .5 ? 1.0 : (n.y < -.5 ? .58 : (an.x >= an.z ? .88 : .76));
          float jointFade = microFade * (1. - smoothstep(.20, .80, fwRib.y / 12.0));
          float expJoint = (1. - smoothstep(.01, .025 + fwRib.y / 12.0, abs(fract(along / 12.0) - .5))) * jointFade;
          float deckShadow = (1. - smoothstep(-.22, -.02, across)) * step(abs(n.y), .5) * microFade;
          baseCol *= faceK * (1. - .12 * expJoint) * (1. - .14 * deckShadow);
        }

        vec3 col = shade(seasonalSurface(baseCol, n, vWorld), n, vWorld, sh);

        // Directional metallic specular glint along steel railway rails
        if (railMetalMask > .01 && uCity < .98) {
          vec3 viewW = normalize(cameraPosition - vWorld);
          vec3 halfV = normalize(uSunDir + viewW);
          float sunSpec = pow(max(dot(n, halfV), 0.), 48.) * .75 * sh * max(uSunDir.y, 0.);
          float ndv = clamp(dot(n, viewW), 0., 1.);
          float fres = .14 + .52 * pow(1. - ndv, 4.0);
          col += (uSunLight * sunSpec + skyColor(reflect(-viewW, n)) * fres * .35) * railMetalMask * (1. - uCity);
        }

        vec3 emit = vec3(0.);
        // ONLY road top decks (vKind < 0.5 && upward normal) receive night streetlamps;
        // railway tracks (vKind ~ 1.0) and viaduct concrete sides/piers (vKind ~ 2.0) stay clean!
        if (uCity > .01 && vKind < .5 && n.y > .5) {
          float roadNight = smoothstep(.16, .62, uCity);
          float arterialBias = smoothstep(3.0, 7.5, halfW);
          vec3 organicLamps = roadNight > .001
            ? evalStreetLampsPeriodic(lampQ, gridDx, gridDy, 2048.0, 0.92, arterialBias)
            : vec3(0.);

          // HKD3D-style curb-aligned avenue streetlights (zero extra draw calls, Nyquist AA via fwRib):
          // arterial avenues get paired sodium-amber lamps along both curbs; secondary streets get staggered warm LEDs.
          vec3 curbLamps = vec3(0.);
          float curbLampFade = (1. - smoothstep(950., 2100., camDist)) * (1. - smoothstep(4.5, 11.0, fwRib.y));
          if (roadNight > .001 && halfW >= 2.6 && curbLampFade > .005) {
            float curbSw = halfW >= 6.5 ? 1.50 : (halfW >= 3.8 ? 1.00 : .45);
            float lampX = max(halfW - curbSw - .12, halfW * .72);
            float spacing = halfW >= 5.2 ? 28.0 : 26.0;
            float cellIdx = floor(along / spacing);
            float dAlong = (fract(along / spacing) - .5) * spacing;
            float sideSign = mod(cellIdx, 2.0) < 0.5 ? 1.0 : -1.0;
            float dAcross = halfW >= 5.2 ? (abs(across) - lampX) : (across - sideSign * lampX);

            float rHeadX = max(.32, fwRib.x * .85);
            float rHeadY = max(.32, fwRib.y * .85);
            float headGain = clamp((.32 * .32) / (rHeadX * rHeadY), .02, 1.0);
            float nxH = dAcross / rHeadX;
            float nyH = dAlong / rHeadY;
            float lampHead = exp(-1.25 * (nxH * nxH + nyH * nyH)) * headGain;

            float poolW = mix(2.8, 4.4, arterialBias);
            float poolL = mix(4.6, 6.8, arterialBias);
            float poolD = (dAcross * dAcross) / (poolW * poolW) + (dAlong * dAlong) / (poolL * poolL);
            float lampPool = exp(-1.15 * poolD);

            float poleVar = vnoise(vec2(cellIdx * 1.37 + halfW * .71, halfW * 2.13));
            float poleOn = smoothstep(.04, .09, poleVar);
            vec3 poleCol = mix(
              mix(vec3(1.0, .87, .70), vec3(.94, .96, 1.0), poleVar * .35),
              mix(vec3(1.0, .64, .24), vec3(1.0, .76, .38), poleVar * .5),
              arterialBias
            );
            curbLamps = poleCol * (lampHead * .46 + lampPool * .082) * poleOn * curbLampFade;
          }

          vec3 trafficLamps = evalNationwideHighwayTraffic(across, along, halfW, fwRib, camDist, uWetness);
          float wash = mix(0.004, 0.011, arterialBias);
          vec3 washCol = mix(vec3(1., .68, .36), vec3(1., .86, .64), arterialBias * 0.65);
          float jacWeight = mix(1.0, 0.42, curbLampFade * step(2.6, halfW));
          // Static streetlamps gate on blue-hour/night + shimmer; moving car headlights/taillights stay crisp & steady!
          vec3 staticLamps = (washCol * wash + organicLamps * mix(0.042, 0.085, arterialBias) * jacWeight + curbLamps)
                           * roadNight * cityLightShimmer(vWorld);
          emit = staticLamps + trafficLamps * uCity;
        }
        if (uWetness > .004) {
          if (vKind < .5 && n.y > .5 && halfW > .2) {
            float wetSw = halfW >= 6.5 ? 1.50 : (halfW >= 3.8 ? 1.00 : (halfW >= 2.0 ? .45 : 0.));
            float edgeD = max(0., halfW - abs(across));
            float wetCurb = clamp(1. - smoothstep(0., 1.8, abs(edgeD - wetSw)), 0., 1.);
            // Use canonical unscaled periodic lampQ (mod 2048 m) so puddles & ripples never stretch or jump on origin rebases
            col = applyWetRoadShading(col, n, vWorld, lampQ, sh, fp, 1.0, wetCurb, emit);
          } else {
            col = applySurfaceRainWeather(col, vColor, n, vWorld, sh, 0.);
          }
        }
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(col, emit, vWorld), emit, vWorld), 1.);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-ribbon-v3';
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
      uniform float uReflectPass;
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        // Cull MVT waterarea polygons in vertex stage during planar reflection passes (zero fragment discard -> Early-Z intact).
        gl_Position = uReflectPass > 0.5 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${WATER_WAKE_GLSL}
      uniform vec2 uOriginMod;
      uniform sampler2D uPlanarTex;
      uniform float uPlanarMix;
      uniform float uPlanarPlaneY;
      uniform float uPlanarTol;
      uniform mat4 uPlanarVP;
      varying vec3 vWorld;

      vec2 riverWaveGrad(vec2 p, vec2 drift, float med, float broad) {
        const mat2 R1 = mat2(0.80, -0.60, 0.60, 0.80);
        const mat2 R2 = mat2(0.54, 0.84, -0.84, 0.54);
        vec2 warp = vec2(vnoise(p * 0.016 + drift * 0.18), vnoise(p * 0.016 - drift * 0.15 + 13.7)) - 0.5;
        vec2 q0 = p + warp * 5.2;
        vec2 g = vec2(0.0);
        if (broad > 0.001) {
          vec2 b1 = vnoiseD(R1 * (q0 * 0.032) * vec2(1.0, 2.0) + drift * 0.34).yz;
          g += ((b1 * vec2(1.0, 2.0)) * R1) * (0.056 * broad);
          vec2 b2 = vnoiseD(R2 * (q0 * 0.070) * vec2(1.0, 2.0) - drift * 0.44 + 9.4).yz;
          g += ((b2 * vec2(1.0, 2.0)) * R2) * (0.044 * broad);
        }
        if (med > 0.001) {
          vec2 m1 = vnoiseD(R1 * (q0 * 0.190) + drift * 0.78 + 24.1).yz;
          g += (m1 * R1) * (0.058 * med);
        }
        return g;
      }

      void main() {
        vec2 q = vWorld.xz + uOriginMod;
        float fp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
        float isInland = smoothstep(1.5, 3.2, vWorld.y);
        float broad = 1.0 - smoothstep(5.0, 34.0, fp);
        float med = 1.0 - smoothstep(1.2, 11.5, fp);
        vec2 drift = vec2(uTime * 0.38, uTime * 0.26) * mix(1.0, 0.55, isInland);
        float gustA = vnoise(q * 0.0024 + vec2(uTime * 0.012, -uTime * 0.009));
        float gustB = vnoise(q * 0.0068 - vec2(uTime * 0.018, uTime * 0.014) + 3.7);
        float gust = mix(0.84 + 0.36 * (gustA * 0.65 + gustB * 0.35), 0.68 + 0.24 * gustA, isInland);
        float nearPlanar = uPlanarMix > 0.001
          ? (1.0 - smoothstep(uPlanarTol * 0.3, uPlanarTol, abs(vWorld.y - uPlanarPlaneY)))
          : 0.0;
        float openScale = mix(1.0, 0.30, isInland) * gust;
        vec2 slope = riverWaveGrad(q, drift, med, broad) * openScale;
        vec3 wake = evalWaterWake(vWorld.xz, uTime);
        slope += wake.yz;

        // Subpixel wave-slope variance (matched seamlessly to nationwide-ground.ts renderSea)
        float slopeVar = (
          0.0018 +
          (1.0 - med) * 0.0032 +
          (1.0 - broad) * 0.0048
        ) * (openScale * openScale);
        float sig = sqrt(max(slopeVar, 1e-6));
        vec3 view = normalize(vWorld - cameraPosition);
        vec3 V = -view;
        float viewElev = max(V.y, 0.004);
        float hvLen = length(V.xz);
        vec2 hv = hvLen > 1e-3 ? (V.xz / hvLen) : vec2(0.0);
        vec2 effSlope = slope + hv * (slopeVar / (viewElev + 1.2 * sig));
        vec3 n = normalize(vec3(effSlope.x, 1.0, effSlope.y));
        vec3 r = reflect(view, n);
        r.y = clamp(abs(r.y) + mix(0.032, 0.012, isInland), 0.012, 1.0);
        vec3 rn = normalize(r);
        float facing = clamp(dot(V, n), 0.0, 1.0);

        vec3 sky = reflectSkyAndClouds(rn, vWorld, clamp(sig * 3.2 + (1.0 - isInland) * 0.28, 0.0, 1.0));
        float csh = mix(0.60, 1.0, cloudShadow(vWorld));
        float az = atan(rn.x, rn.z);
        float sill = 1.0 - smoothstep(0.03, 0.10, rn.y);
        vec3 shoreCol = vec3(0.08, 0.095, 0.11) * (skyLight(vec3(0.0, 0.7, 0.7)) + uSunLight * max(uSunDir.y, 0.0) * 0.48 * csh);
        if (uCity > 0.01) {
          float cityBand = exp(-rn.y * 12.0) * (0.45 + 0.55 * vnoise(vec2(az * 14.0 + q.x * 0.0025, q.y * 0.0025)));
          float rippleGlow = 0.55 + 0.45 * sin(q.x * 0.18 + q.y * 0.14 + uTime * 2.1 + slope.x * 16.0);
          vec3 nightTint = mix(vec3(1.0, 0.62, 0.28), vec3(0.75, 0.88, 1.0), vnoise(q * 0.012 + 3.1) * 0.42);
          shoreCol += nightTint * cityBand * rippleGlow * uCity * 0.22;
        }
        vec3 envRefl = mix(sky, shoreCol, sill * mix(0.36, 0.54, isInland));

        float planarBlend = 0.0;
        if (uPlanarMix > 0.001 && nearPlanar > 0.001) {
          vec4 reflClip = uPlanarVP * vec4(vWorld.x, uPlanarPlaneY, vWorld.z, 1.0);
          if (reflClip.w > 0.01) {
            vec2 baseUv = (reflClip.xy / max(reflClip.w, 0.0001)) * 0.5 + 0.5;
            vec2 pUv = clamp(baseUv + slope * mix(0.42, 0.10, isInland), vec2(0.004), vec2(0.996));
            vec3 refl = textureLod(uPlanarTex, pUv, 0.0).rgb;
            if (isInland < 0.5) {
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
              float distFade = 1.0 - smoothstep(4500.0, 14000.0, length(vWorld - cameraPosition));
              float chopSoften = mix(1.0, 0.60, (1.0 - isInland) * clamp(length(slope) * 4.5 + sig * 3.8, 0.0, 1.0));
              planarBlend = clamp(uPlanarMix * edgeFade * nearPlanar * distFade * chopSoften, 0.0, 0.96);
              envRefl = mix(envRefl, refl, planarBlend);
            }
          }
        }

        float openFresGain = mix(0.74, 0.94, isInland);
        float baseFres = 0.024 + openFresGain * pow(max(1.0 - min(facing + 0.52 * sig, 1.0), 1e-5), 4.6);
        float calmLakeFres = mix(baseFres, 0.24 + 0.72 * pow(max(1.0 - facing, 1e-5), 3.0), isInland * planarBlend);
        vec3 ambient = skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * csh;
        float unresolved = clamp((1.0 - med) * 0.48 + (1.0 - broad) * 0.52, 0.0, 1.0);
        vec3 waterBase = mix(vec3(0.010, 0.044, 0.068), vec3(0.010, 0.044, 0.072), isInland);
        float facetLit = clamp(dot(n, uSunDir), 0.0, 1.0);
        float waveRelief = mix(1.0, 0.76 + 0.52 * facetLit + 0.18 * clamp(slope.x * 3.5 + slope.y * 3.5, -0.5, 0.6), (1.0 - isInland));
        vec3 deepCol = waterBase * ambient * waveRelief;
        vec3 col = mix(deepCol, envRefl, calmLakeFres * mix(1.0, 0.80, unresolved * (1.0 - isInland * planarBlend * 0.65)));

        float sunDot = max(dot(rn, uSunDir), 0.0);
        float moonDot = max(dot(rn, uMoonDir), 0.0);
        float tight = mix(mix(170.0, 210.0, isInland), 56.0, unresolved);
        float broadExp = mix(mix(24.0, 28.0, isInland), 16.0, unresolved);
        // Subpixel slope-variance anisotropic solar & lunar glitter path (matched to nationwide-ground.ts)
        float lowSun = (1.0 - smoothstep(0.03, 0.34, uSunDir.y)) * smoothstep(-0.03, 0.015, uSunDir.y);
        vec3 hSunRaw = uSunDir - view;
        float hSunLen = length(hSunRaw);
        vec3 hSun = hSunLen > 1e-4 ? (hSunRaw / hSunLen) : vec3(0.0);
        vec2 dSlopeS = hSun.xz / max(hSun.y, 0.06) - effSlope;
        float sigma2S = max(mix(mix(0.0018, 0.0014, isInland), 0.0115, unresolved) * (0.62 + 0.56 * gust), slopeVar * 1.45);
        float sunGlitMask = smoothstep(-0.02, 0.03, uSunDir.y) * smoothstep(0.04, 0.14, hSun.y);
        float brunetonSun = sunGlitMask * exp(-0.5 * dot(dSlopeS, dSlopeS) / max(sigma2S, 1e-4)) * min(1.55, 0.0024 / max(sigma2S, 1e-4));
        col += uSunLight * csh * (pow(sunDot, tight) * mix(0.34, 0.15, unresolved) + pow(sunDot, broadExp) * 0.095 + brunetonSun * (0.92 + 1.18 * lowSun));
        col += uMoonLight * (pow(moonDot, tight) * mix(0.95, 0.42, unresolved) + pow(moonDot, broadExp) * 0.28);
        if (wake.x > 0.005) {
          vec3 wakeLit = vec3(0.86, 0.91, 0.96) * (ambient + uMoonLight * 0.65);
          col = mix(col, wakeLit, wake.x * 0.88);
        }

        gl_FragColor = vec4(applyValleyMist(applyHaze(col, vec3(0.0), vWorld), vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-water-v2';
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
  const uvs =
    raw.uvs && raw.uvs.length === raw.vertexCount * 3
      ? raw.uvs
      : new Float32Array(raw.vertexCount * 3);
  geo.setAttribute('aRibbonUv', new THREE.BufferAttribute(uvs, 3));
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
  waterMesh: THREE.Mesh | null;
  waterSamplePoints: number[];
  waterBakedG: number;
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
  const exclusionCircles = buildSerializableExclusionCircles(false);
  const roadExclusionCircles = buildSerializableExclusionCircles(true);
  const exclusionObbs = buildSerializableExclusionObbs();
  const builtInExcluded = createExclusionMatcher(exclusionCircles, exclusionObbs);
  const builtInRoadExcluded = createExclusionMatcher(roadExclusionCircles, exclusionObbs);
  const isBuildingExcluded = userIsExcluded
    ? (wx: number, wz: number) => builtInExcluded(wx, wz) || userIsExcluded(wx, wz)
    : builtInExcluded;
  const isRoadExcluded = userIsExcluded
    ? (wx: number, wz: number) => builtInRoadExcluded(wx, wz) || userIsExcluded(wx, wz)
    : builtInRoadExcluded;

  const group = new THREE.Group();
  group.name = 'nationwide-city';

  const skylineGroup = new THREE.Group();
  skylineGroup.name = 'nationwide-skyline';
  group.add(skylineGroup);

  const cityTilesGroup = new THREE.Group();
  cityTilesGroup.name = 'nationwide-mvt-tiles';
  group.add(cityTilesGroup);

  const uOriginMod = { value: new THREE.Vector2(0, 0) };
  const uGridOriginMod = { value: new THREE.Vector4(0, 0, 1, 1) };
  const signTex = createFacadeSignageTexture();
  const buildingMat = createNationwideBuildingMaterial(env, signTex);
  const ribbonMat = createNationwideRibbonMaterial(env, uOriginMod, uGridOriginMod);
  const waterMat = createNationwideWaterMaterial(env, uOriginMod);
  const beaconMat = createSkylineBeaconMaterial(env);
  const horizonCovTex = createHorizonCoverageTexture();
  const horizonCovBounds = {
    value: new THREE.Vector4(
      -HORIZON_CITY_COV_HALF_SPAN_M,
      -HORIZON_CITY_COV_HALF_SPAN_M,
      1 / (HORIZON_CITY_COV_HALF_SPAN_M * 2),
      1 / (HORIZON_CITY_COV_HALF_SPAN_M * 2),
    ),
  };
  const horizonMat = createHorizonCityMaterial(env, {
    uCovTex: { value: horizonCovTex },
    uCovBounds: horizonCovBounds,
  });

  let disposed = false;
  let frameCounter = 0;
  let nextJobId = 1;
  let lastSeenUTime = env.uTime?.value ?? 0;
  let staticUTimeFrames = 0;
  let uTimeAdvancing = false;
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
  let horizonMesh: THREE.Mesh | null = null;
  let horizonInstanceCount = 0;
  let horizonCovDirty = false;
  let horizonRefreshCountdown = -1;
  let horizonRefreshedForAnchor = false;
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
  let foregroundFx = 0;
  let foregroundFy = 0;

  function streamDistance(x: number, y: number): number {
    // Include the exact underfoot tile at high latitudes where z16 cells narrow.
    if (x === Math.floor(lastCamFx) && y === Math.floor(lastCamFy)) return 0;
    return Math.min(
      Math.hypot(x + .5 - foregroundFx, y + .5 - foregroundFy),
      Math.hypot(x + .5 - lastEyeFx, y + .5 - lastEyeFy),
    );
  }

  const candidates: { x: number; y: number; score: number; loaded: boolean }[] = [];
  function tilePriority(x: number, y: number): number {
    const front = Math.hypot(x + .5 - foregroundFx, y + .5 - foregroundFy);
    const focus = Math.hypot(x + .5 - lastEyeFx, y + .5 - lastEyeFy);
    const camera = Math.hypot(x + .5 - lastCamFx, y + .5 - lastCamFy);
    // Prefer the first forward tile, then protect the camera and the focus tile even on tier 0.
    if (x === Math.floor(foregroundFx) && y === Math.floor(foregroundFy)) return -3;
    if (x === Math.floor(lastCamFx) && y === Math.floor(lastCamFy)) return -2;
    if (x === Math.floor(lastEyeFx) && y === Math.floor(lastEyeFy)) return -1;
    return Math.min(front, camera + .45, focus + .7);
  }

  function entirelyWater(info: ReturnType<typeof tileBoundsInfo>): boolean {
    const water = opts.sampleWater;
    if (!water || water(info.centerWx, info.centerWz) < 1) return false;
    const dx = (info.east - info.west) * M_PER_DEG_LON * .44;
    const dz = (info.north - info.south) * M_PER_DEG_LAT * .44;
    return water(info.centerWx - dx, info.centerWz - dz) >= 1 && water(info.centerWx + dx, info.centerWz - dz) >= 1 &&
      water(info.centerWx - dx, info.centerWz + dz) >= 1 && water(info.centerWx + dx, info.centerWz + dz) >= 1;
  }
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
      roadExclusionCircles,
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
    const modPos = (v: number, m: number) => ((v % m) + m) % m;
    const invSx = origin.sx > 1e-4 ? 1 / origin.sx : 1;
    const invSy = origin.sy > 1e-4 ? 1 / origin.sy : 1;
    uGridOriginMod.value.set(modPos(origin.ox, 2048), modPos(origin.oz, 2048), invSx, invSy);
    if (syncedOx === origin.ox && syncedOz === origin.oz) return;
    syncedOx = origin.ox;
    syncedOz = origin.oz;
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

  function syncWaterMeshElevation(
    waterMesh: THREE.Mesh | null,
    samplePoints: readonly number[],
    waterBakedG: number,
    tileYOffset: number,
    groundAt: (wx: number, wz: number) => number,
  ): void {
    if (!waterMesh || samplePoints.length < 2) return;
    let minLiveG = Infinity;
    for (let i = 0; i + 1 < samplePoints.length; i += 2) {
      const g = sampleGround(groundAt, samplePoints[i], samplePoints[i + 1]);
      if (g < minLiveG) minLiveG = g;
    }
    const liveWaterG = Number.isFinite(minLiveG) ? Math.max(0, minLiveG) : 0;
    waterMesh.position.y = (liveWaterG - waterBakedG) - tileYOffset;
  }

  function reseatResidentTile(
    entry: ResidentTileEntry,
    groundAt: (wx: number, wz: number) => number,
  ): boolean {
    const newG = sampleGround(groundAt, entry.centerWx, entry.centerWz);
    const deltaY = newG - entry.bakedGroundY;
    if (Math.abs(deltaY) <= GROUND_RESEAT_EPS_M) {
      if (entry.waterMesh) {
        syncWaterMeshElevation(entry.waterMesh, entry.waterSamplePoints, entry.waterBakedG, entry.yOffset, groundAt);
      }
      return false;
    }
    hasRealGroundAt = true;
    entry.yOffset += deltaY;
    entry.bakedGroundY = newG;
    entry.group.position.y = entry.yOffset;
    if (entry.waterMesh) {
      syncWaterMeshElevation(entry.waterMesh, entry.waterSamplePoints, entry.waterBakedG, entry.yOffset, groundAt);
    }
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
    if (horizonMesh) {
      skylineGroup.remove(horizonMesh);
      horizonMesh.geometry.dispose();
      horizonMesh = null;
    }
    horizonInstanceCount = 0;
    horizonCovDirty = false;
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

    let batchGeoBytes = 0;
    if (nearby.length > 0) {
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
    }

    // Distant Horizon City Ring (1.0–10.8 km, 1 draw call, smooth sink-out under resident z16 tiles)
    const horizonData = buildHorizonCityInstances(skylineData.cbds, anchorWx, anchorWz, groundAt, {
      tier: currentTier,
      kansaiBox,
      sampleWater: opts.sampleWater,
      isExcluded: isBuildingExcluded,
    });
    if (horizonData.count > 0) {
      const hMesh = buildHorizonCityMesh(horizonData, horizonMat);
      if (hMesh) {
        batchGeoBytes += estimateGeometryByteSize([
          horizonData.pos,
          horizonData.size,
          horizonData.meta,
          horizonData.color,
        ]);
        horizonMesh = hMesh;
        horizonInstanceCount = horizonData.count;
        skylineGroup.add(hMesh);
        updateHorizonCoverageTexture(horizonCovTex, anchorWx, anchorWz, resident.values());
        horizonCovDirty = false;
      }
    }
    // Always schedule one deferred refresh ~90 frames after initial regional arrival (even if count was 0
    // while distant DEM tiles were still warming up on fallback 0 m elevation) so horizon rings populate cleanly.
    if (currentTier > 0 && !horizonRefreshedForAnchor && horizonRefreshCountdown < 0) {
      horizonRefreshCountdown = 90;
    }

    skylineGeoBytes = batchGeoBytes;
    if (!skylineMesh && !horizonMesh) {
      skylineGroup.visible = false;
      return;
    }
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
    if (horizonMesh) horizonCovDirty = true;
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
      const da = tilePriority(a.x, a.y);
      const db = tilePriority(b.x, b.y);
      return db - da || a.lastUsedFrame - b.lastUsedFrame;
    });
    const toDrop = resident.size - cap;
    for (let i = 0; i < toDrop && i < entries.length; i++) {
      evictTile(entries[i].key, true);
    }
  }

  const aerialRgb: [number, number, number] = [0, 0, 0];
  function tintBuildingsFromAerial(tile: CompiledMvtVoxelTile): void {
    const { buildingEnds, colliders, buildings: { colors, meta } } = tile;
    if (!opts.sampleAerialRgb || !buildingEnds) return;
    for (let i = 0; i < buildingEnds.length; i++) {
      const start = i ? buildingEnds[i - 1] : 0;
      const end = buildingEnds[i];
      if (start >= end) continue;
      if (!opts.sampleAerialRgb(colliders[i * 6], colliders[i * 6 + 1], aerialRgb)) continue;
      const [rawR, rawG, rawB] = aerialRgb;
      const luma = 0.2126 * rawR + 0.7152 * rawG + 0.0722 * rawB;
      if (!(luma > 0.055 && luma < 0.86 && Math.min(rawR, rawG, rawB) >= 0 && Math.max(rawR, rawG, rawB) <= 1)) continue;
      // Reject dark olive tree foliage while preserving genuine green/teal waterproofed & metal roofs
      if (rawG > rawR * 1.16 && rawG > rawB * 1.48 && luma < 0.22) continue;
      const liftedR = clamp(luma + (rawR - luma) * 1.44, 0, 1);
      const liftedG = clamp(luma + (rawG - luma) * 1.44, 0, 1);
      const liftedB = clamp(luma + (rawB - luma) * 1.44, 0, 1);
      aerialRgb[0] = liftedR;
      aerialRgb[1] = liftedG;
      aerialRgb[2] = liftedB;
      for (let v = start; v < end; v++) {
        const role = meta[v * 4 + 3];
        // Flat roofs (-2.5..-1.5): 72%, pitched roofs (-1.5..-0.5): 56%, commercial/tall walls (1..3): 34%, residential walls (0..1): 22%
        const mix =
          role > -2.5 && role < -1.5
            ? 0.72
            : role > -1.5 && role < -0.5
              ? 0.56
              : role >= 1 && role < 3
                ? 0.34
                : role >= 0 && role < 1
                  ? 0.22
                  : 0;
        if (!mix) continue;
        for (let c = 0; c < 3; c++) {
          const k = v * 3 + c;
          colors[k] += (aerialRgb[c] - colors[k]) * mix;
        }
      }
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

    const distToEyeTiles = streamDistance(rawTile.x, rawTile.y);
    const distToCamTiles = Math.hypot(rawTile.x + 0.5 - lastCamFx, rawTile.y + 0.5 - lastCamFy);

    // Drop stale non-preloaded tile if detail eye already moved past eviction radius
    if (!skipRangeCheck && distToEyeTiles > lastEvictRadiusTiles * 1.15) {
      discardedLateResults++;
      return false;
    }

    // Bonus #2: Low-quality distant small-building simplification (never touches near/underfoot/preloaded landing zone!)
    const minProtectedDist = skipRangeCheck ? 0 : Math.min(distToEyeTiles, distToCamTiles);
    tintBuildingsFromAerial(rawTile);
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
      // Zero-pop-in cubic ease-out rise-in ONLY for live-streamed tiles while uTime is advancing
      // (strictly 1.0 during preloadArea, reduced-motion, and static-time test runs; zero material cloning).
      const curUTime = env.uTime?.value ?? 0;
      if (!skipRangeCheck && uTimeAdvancing && curUTime > 0) {
        const mountTimeSec = curUTime;
        const mountWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        bldMesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, material) => {
          if (material !== buildingMat) return;
          const elapsed = env.uTime.value - mountTimeSec;
          const wallElapsedMs =
            (typeof performance !== 'undefined' ? performance.now() : Date.now()) - mountWallMs;
          if (
            !Number.isFinite(elapsed) ||
            elapsed < 0 ||
            elapsed >= TILE_REVEAL_SETTLE_SEC ||
            wallElapsedMs >= TILE_REVEAL_WALL_FALLBACK_MS
          ) {
            buildingMat.uniforms.uTileReveal.value = 1.0;
            buildingMat.uniformsNeedUpdate = true;
            bldMesh.onBeforeRender = NOOP_RENDER_HOOK;
            bldMesh.onAfterRender = NOOP_RENDER_HOOK;
            return;
          }
          const t = clamp(elapsed / TILE_REVEAL_DURATION_SEC, 0, 1);
          const inv = 1 - t;
          const ease = 1 - inv * inv * inv;
          buildingMat.uniforms.uTileReveal.value = ease;
          buildingMat.uniformsNeedUpdate = true;
        };
        bldMesh.onAfterRender = (_renderer, _scene, _camera, _geometry, material) => {
          if (material !== buildingMat) return;
          buildingMat.uniforms.uTileReveal.value = 1.0;
          buildingMat.uniformsNeedUpdate = true;
        };
      }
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
        tile.ribbons.uvs,
        tile.ribbons.indices,
      ]);
      const ribMesh = new THREE.Mesh(ribGeo, ribbonMat);
      ribMesh.name = 'nationwide-tile-ribbons';
      tileGroup.add(ribMesh);
      geometries.push(ribGeo);
    }

    const waterGeo = tile.water ? waterMeshToBufferGeometry(tile.water) : null;
    let waterMesh: THREE.Mesh | null = null;
    const waterSamplePoints: number[] = [];
    let waterBakedG = 0;
    if (waterGeo && tile.water) {
      const wPos = tile.water.positions;
      let minWy = Infinity;
      for (let i = 1; i < wPos.length; i += 3) {
        if (wPos[i] < minWy) minWy = wPos[i];
      }
      if (Number.isFinite(minWy)) {
        waterBakedG = Math.max(0, minWy - 0.16);
        const lowIndices: number[] = [];
        const tolY = minWy + 0.25;
        for (let i = 0; i + 2 < wPos.length; i += 3) {
          if (wPos[i + 1] <= tolY) lowIndices.push(i);
        }
        const maxSamples = 8;
        if (lowIndices.length <= maxSamples) {
          for (let k = 0; k < lowIndices.length; k++) {
            const idx = lowIndices[k];
            waterSamplePoints.push(tile.centerWx + wPos[idx], tile.centerWz + wPos[idx + 2]);
          }
        } else {
          for (let k = 0; k < maxSamples; k++) {
            const idx = lowIndices[Math.floor((k * lowIndices.length) / maxSamples)];
            waterSamplePoints.push(tile.centerWx + wPos[idx], tile.centerWz + wPos[idx + 2]);
          }
        }
      }
      geoBytes += estimateGeometryByteSize([tile.water.positions, tile.water.indices]);
      waterMesh = new THREE.Mesh(waterGeo, waterMat);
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
      if (waterMesh) {
        syncWaterMeshElevation(waterMesh, waterSamplePoints, waterBakedG, yOffset, lastGroundAt);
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
      waterMesh,
      waterSamplePoints,
      waterBakedG,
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
    if (horizonMesh) horizonCovDirty = true;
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
        const da = tilePriority(a.x, a.y);
        const db = tilePriority(b.x, b.y);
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
            isRoadExcluded,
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

  function evictOutOfRange(evictRadiusTiles: number, hardMaxResident: number): void {
    for (const entry of Array.from(resident.values())) {
      if (activePreload && entry.fromPreload && requestEpoch.isCurrent(entry.epoch)) continue;
      const d = streamDistance(entry.x, entry.y);
      if (d > evictRadiusTiles) {
        evictTile(entry.key, true);
      }
    }
    for (const job of Array.from(pendingByKey.values())) {
      if (job.preloaded && requestEpoch.isCurrent(job.epoch)) continue;
      const d = streamDistance(job.x, job.y);
      if (d > evictRadiusTiles || !requestEpoch.isCurrent(job.epoch)) {
        cancelPending(job);
      }
    }
    // Drop queued uploads that fell outside eviction radius or belong to older epochs
    for (let i = pendingUploads.length - 1; i >= 0; i--) {
      const q = pendingUploads[i];
      const d = streamDistance(q.x, q.y);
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

  async function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void> {
    if (disposed || !renderer || renderer.getContext?.()?.isContextLost?.()) return;
    const scratch = new THREE.Scene();
    scratch.add(...getWarmupGroup().children);
    if (!targetScene) scratch.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
    try {
      if (renderer.compileAsync) {
        await renderer.compileAsync(scratch, camera, targetScene ?? scratch);
      } else {
        renderer.compile(scratch, camera, targetScene ?? scratch);
      }
    } finally {
      for (const proxy of scratch.children) {
        if (proxy instanceof THREE.Mesh || proxy instanceof THREE.Points) proxy.geometry.dispose();
      }
    }
  }

  function getWarmupGroup(): THREE.Group {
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
    rGeo.setAttribute('aRibbonUv', new THREE.BufferAttribute(new Float32Array([-4, 0, 4, 4, 0, 4, -4, 10, 4]), 3));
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

    // 5. Distant horizon city instanced proxy
    const hMesh = buildHorizonCityMesh(
      {
        count: 1,
        pos: new Float32Array([0, 0, 0]),
        size: new Float32Array([20, 30, 20]),
        meta: new Float32Array([0, 0, 0.5, 0.8]),
        color: new Float32Array([0.4, 0.4, 0.45]),
      },
      horizonMat,
    );
    if (hMesh) hMesh.frustumCulled = false;

    bMesh.layers.enable(SHADOW_LAYER);
    const warmup = new THREE.Group().add(bMesh, rMesh, wMesh, pMesh);
    if (hMesh) warmup.add(hMesh);
    return warmup;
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
      horizonRefreshCountdown = -1;
      horizonRefreshedForAnchor = false;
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
      const curUTime = env.uTime?.value ?? 0;
      if (Number.isFinite(curUTime) && curUTime > lastSeenUTime + 1e-4) {
        uTimeAdvancing = true;
        staticUTimeFrames = 0;
      } else {
        staticUTimeFrames++;
        if (staticUTimeFrames >= 2) uTimeAdvancing = false;
      }
      lastSeenUTime = curUTime;
      lastGroundAt = groundAt;
      groundAtSupplied = true;
      syncOriginPositions(origin);

      const dx = typeof detailWorldX === 'number' && Number.isFinite(detailWorldX) ? detailWorldX - camWx : 0;
      const dz = typeof detailWorldZ === 'number' && Number.isFinite(detailWorldZ) ? detailWorldZ - camWz : 0;
      const focusScale = 1400 / Math.max(1400, Math.hypot(dx * origin.sx, dz * origin.sy));
      const eyeWx = camWx + dx * focusScale;
      const eyeWz = camWz + dz * focusScale;
      const fwdLen = Math.hypot(fwdX * origin.sx, fwdZ * origin.sy);
      const forward = fwdLen > 1e-4 ? 600 / fwdLen : 0;
      const foreground = worldToTileXY(camWx + fwdX * forward, camWz + fwdZ * forward, CITY_ZOOM);
      foregroundFx = foreground.fx;
      foregroundFy = foreground.fy;

      const nextTier = typeof budget?.tier === 'number' && Number.isFinite(budget.tier) ? budget.tier : currentTier;
      const nextCacheLimit = resolveBlobCacheLimit(nextTier, budget?.workerCacheLimit);
      if (nextTier !== currentTier || nextCacheLimit !== currentBlobCacheLimit) {
        if (nextTier !== currentTier && skylineData && Number.isFinite(skylineAnchorWx)) {
          skylineNeedsRebuild = true;
        }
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
        skylineTowerCount === 0 &&
        horizonInstanceCount === 0
      ) {
        return;
      }

      if (regionJumped) {
        requestEpoch.bump('region-jump');
        abortOlderEpochWork();
      }

      // Keep both the foreground and focus through the eviction hysteresis ring.
      evictOutOfRange(evictRadiusTiles, hardMaxResident);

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
        if (movedFar) {
          horizonRefreshCountdown = -1;
          horizonRefreshedForAnchor = false;
        } else if (horizonRefreshCountdown > 0) {
          horizonRefreshCountdown--;
          if (horizonRefreshCountdown === 0) {
            horizonRefreshedForAnchor = true;
            skylineNeedsRebuild = true;
          }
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

      // Refresh the 1 KB horizon sink-out coverage mask only when resident z16 tiles actually changed
      if (horizonMesh && horizonCovDirty && Number.isFinite(skylineAnchorWx) && Number.isFinite(skylineAnchorWz)) {
        updateHorizonCoverageTexture(horizonCovTex, skylineAnchorWx, skylineAnchorWz, resident.values());
        horizonCovDirty = false;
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
        const dEye = streamDistance(entry.x, entry.y);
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
      const now = Date.now();
      const maxTileCoord = (1 << CITY_ZOOM) - 1;
      let candidateCount = 0;
      // Scan the bounding box once. Intersecting disks must never dispatch duplicate jobs.
      const minX = Math.max(0, Math.min(eyeTx, foreground.x) - span);
      const maxX = Math.min(maxTileCoord, Math.max(eyeTx, foreground.x) + span);
      const minY = Math.max(0, Math.min(eyeTy, foreground.y) - span);
      const maxY = Math.min(maxTileCoord, Math.max(eyeTy, foreground.y) + span);
      for (let ty = minY; ty <= maxY; ty++) {
        for (let tx = minX; tx <= maxX; tx++) {
          if (streamDistance(tx, ty) > radiusTiles) continue;
          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          const loaded = resident.has(key) || pendingByKey.has(key) || pendingUploadKeys.has(key);
          if (!loaded) {
            if (!failureTracker.canAttempt(key, now)) continue;
            const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
            if (pointInBox(info.centerWx, info.centerWz, kansaiBox) || entirelyWater(info)) continue;
          }
          const candidate = candidates[candidateCount] ??= { x: 0, y: 0, score: 0, loaded: false };
          candidate.x = tx;
          candidate.y = ty;
          candidate.score = tilePriority(tx, ty);
          candidate.loaded = loaded;
          candidateCount++;
        }
      }

      // Include resident tiles in the ranking to prevent two overlapping disks cycling at the cap.
      candidates.length = candidateCount;
      candidates.sort((a, b) => a.score - b.score);
      const limit = Math.min(candidates.length, activeLimits.targetMaxTiles);
      for (let i = 0; i < limit && pendingByKey.size < maxConcurrency; i++) {
        const tile = candidates[i];
        if (!tile.loaded) dispatchTile(tile.x, tile.y, groundAt, false, requestEpoch.current);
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
      lastEyeFx = foregroundFx = fx;
      lastEyeFy = foregroundFy = fy;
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

      const radiusTiles = 2;
      for (let dy = -radiusTiles; dy <= radiusTiles; dy++) {
        const ty = cy + dy;
        if (ty < 0 || ty > maxTileCoord) continue;
        for (let dx = -radiusTiles; dx <= radiusTiles; dx++) {
          const tx = cx + dx;
          if (tx < 0 || tx > maxTileCoord) continue;
          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          if (resident.has(key) || !failureTracker.canAttempt(key, nowMs)) continue;
          const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
          if (pointInBox(info.centerWx, info.centerWz, kansaiBox) || entirelyWater(info)) continue;
          targets.push({ x: tx, y: ty, key, distSq: (tx + .5 - fx) ** 2 + (ty + .5 - fy) ** 2 });
        }
      }

      if (targets.length === 0) return;
      targets.sort((a, b) => a.distSq - b.distSq);
      // Leave three slots free for the first in-flight updates on the 12-tile mobile tier.
      targets.length = Math.min(targets.length, 18, Math.max(1, activeLimits.hardMaxTiles - 3));

      const maxPreloadConc = Math.max(1, Math.min(lastMaxConcurrency, activeLimits.maxPreloadConcurrent));
      const maxTotalConc = Math.max(maxPreloadConc, Math.min(lastMaxConcurrency, activeLimits.maxConcurrentTotal));
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;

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

    getWarmupGroup,
    prepareShaders,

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
        horizonInstances: horizonInstanceCount,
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
      horizonMat.dispose();
      horizonCovTex.dispose();
      signTex.dispose();
      group.clear();
    },
  };

  activeCityController = controller;
  return controller;
}
