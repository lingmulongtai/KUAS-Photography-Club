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
import { toLocal, type Box } from './geo.ts';
import { SHADOW_LAYER } from './shadow.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import type { BuildingColliderWorld, ColliderPrimitive } from './building-collider.ts';
import { NATIONWIDE_LANDMARK_SPECS } from './nationwide-landmarks.ts';
import { AIRPORT_RUNWAYS, isKansaiAirport, metricScaleAtLat } from './airports-data.ts';
import {
  DEFAULT_KANSAI_BOX,
  GSI_BVMAP_BASE_URL,
  buildSkylineBatchMesh,
  compileMvtVoxelTile,
  createExclusionMatcher,
  pointInBox,
  tileBoundsInfo,
  worldToTileXY,
  type CompiledMvtRibbonMesh,
  type CompiledMvtVoxelMesh,
  type CompiledMvtVoxelTile,
  type ExclusionCircle,
  type ExclusionObb,
  type SkylineCoresData,
  type SkylineTower,
} from './nationwide-city-math.ts';
import type {
  NationwideCityWorkerRequest,
  NationwideCityWorkerResponse,
} from './nationwide-city.worker.ts';

export type SceneEnv = Env;

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideCityBudgetLike {
  /** Target resident z16 city tile count (clamped `12..96`). */
  maxCityTiles?: number;
  /** Maximum concurrent z16 MVT tile requests while idle/exploring (`NationwideQualityBudget`). */
  maxConcurrentIdle?: number;
  /** Maximum concurrent z16 MVT tile requests during fast flight (`NationwideQualityBudget`). */
  maxConcurrentFlight?: number;
  /** Optional explicit concurrency override. */
  cityConcurrency?: number;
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
  ): void;
  preloadArea(
    wx: number,
    wz: number,
    timeoutMs?: number,
    groundAt?: (wx: number, wz: number) => number,
  ): Promise<void>;
  getStats(): NationwideCityStats;
  dispose(): void;
}

const CITY_ZOOM = 16;
const ELEV_GRID_N = 8;
const DEFAULT_SKYLINE_RADIUS_M = 65_000;
const SKYLINE_REBUILD_MOVE_M = 12_000;
const HYSTERESIS_FACTOR = 1.25;
const FAST_FLIGHT_PAUSE_AGL_M = 750;
const MAX_EMPTY_TILE_CACHE = 512;
const RETRY_COOLDOWN_MS = 20_000;
const WORKER_POOL_SIZE = 2;
const SKYLINE_COLLIDER_SOURCE_ID = 'nationwide-skyline';
const GROUND_RESEAT_EPS_M = 0.75;
const SKYLINE_GROUND_CHECK_INTERVAL = 15;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function sampleGround(groundAt: (wx: number, wz: number) => number, wx: number, wz: number): number {
  const h = groundAt(wx, wz);
  return Number.isFinite(h) ? h : 0;
}

function buildSerializableExclusionCircles(): ExclusionCircle[] {
  return NATIONWIDE_LANDMARK_SPECS.map((s) => ({
    wx: s.wx,
    wz: s.wz,
    rSq: s.exclusionRadiusM * s.exclusionRadiusM,
  }));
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

            float xPad = isHigh ? .12 : (isHouse ? .22 : .17);
            float yLo = isHigh ? .24 : (isHouse ? .32 : .28);
            float yHi = isHigh ? .86 : (isHouse ? .78 : .82);

            float wx = smoothstep(xPad - fwB.x, xPad + fwB.x, f.x) * (1. - smoothstep((1. - xPad) - fwB.x, (1. - xPad) + fwB.x, f.x));
            float wy = smoothstep(yLo - fwB.y, yLo + fwB.y, f.y) * (1. - smoothstep(yHi - fwB.y, yHi + fwB.y, f.y));
            float bayProb = isHouse ? .54 : .94;
            float bayExists = step(1. - bayProb, hash12(bayId + seed * 11.7));
            float avgX = 1. - 2. * xPad;
            float avgY = yHi - yLo;
            float winMask = mix(wx, avgX, tinyX) * mix(wy, avgY, tinyY) * mix(bayExists, bayProb, max(tinyX, tinyY));

            if (winMask > .005) {
              float paneVar = .88 + .24 * hash12(bayId + seed * 23.1);
              vec3 dayGlass = vec3(.032, .048, .074) * paneVar + mix(uHorizon, uMid, .45) * ((isHigh ? .085 : .045) * skyHint);

              float awake = step(.14, fract(seed * 7.31));
              float effLit = max(uLit, .24);
              float rate = effLit * (isHigh ? .72 : (isHouse ? .42 : .56)) * awake;
              float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
              vec2 k0 = vec2(exp2(floor(lod)), 1.);
              float litRoom = step(hash12(floor(bayId / k0) * vec2(1.7, 3.1) + seed * 31.3), rate);

              // High-rises blend crisp cool office white + warm amber; houses glow warm golden-amber
              float coolMix = isHouse ? 0.0 : (isHigh ? step(.36, hash12(bayId + seed * 5.9)) : step(.64, hash12(bayId + seed * 5.9)));
              vec3 glowCol = mix(vec3(1.0, .54, .20), vec3(.86, .91, 1.0), coolMix * .72);

              vec3 glassCol = dayGlass;
              if (uCity > .02 && litRoom > .5) {
                glassCol = mix(dayGlass, glowCol, smoothstep(.05, .40, uCity));
                float camDist = length(vWorld - cameraPosition);
                float distFade = mix(1.0, .48, smoothstep(600., 5000., camDist));
                float shimmer = mix(1.0, cityLightShimmer(vWorld), smoothstep(900., 3000., camDist));
                float emitGain = (isHigh ? 1.25 : (isHouse ? .90 : 1.05)) * distFade * shimmer;
                emit = glowCol * (litRoom * winMask * emitGain * nightOn);
              }
              albedo = mix(albedo, glassCol, winMask);
              ao *= mix(1., f.y > .68 ? .52 : .64, winMask);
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

        // Option-B directional face contrast (strong cardinal readability)
        float sunT = max(dot(n, uSunDir), 0.) * sh;
        vec3 an = abs(n);
        float faceK = n.y > .5 ? 1.0 : (n.y < -.5 ? .52 : (an.x >= an.z ? .86 : .74));
        lit *= mix(1., faceK, .62 * (1. - .58 * sunT));
        lit *= clamp(ao, .42, 1.0);
        lit *= 1. - .07 * seam;

        if (snowCov > .01) {
          lit = applySnowShading(lit, n, vWorld, sh, snowCov);
        }

        // Cool cyan-teal nocturnal shadow floor matching voxel-shader.ts
        lit += albedo * vec3(.020, .026, .040) * uCity * ao * faceK;

        // Soft highlight compression below bloom threshold (1.0) so sunlit buildings stay crisp
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > .74) {
          float compressed = .74 + .22 * (1. - exp(-(litPeak - .74) * 1.8));
          lit *= compressed / litPeak;
        }

        gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-voxel-building-v1';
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
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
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
      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        float fp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
        vec3 col = shade(seasonalSurface(vColor, n, vWorld), n, vWorld, sh);
        vec3 emit = vec3(0.);
        if (uCity > .01) {
          vec2 cell = (vWorld.xz + uOriginMod) / 26.;
          float s = hash12(floor(cell));
          vec2 d = fract(cell) - .5;
          float pool = exp(-dot(d, d) * 14.) * step(.36, s);
          float soft = mix(pool, .36, smoothstep(4., 15., fp));
          vec3 lamp = mix(vec3(1., .68, .36), vec3(1., .86, .64), step(.66, s));
          emit = lamp * (.010 + .038 * soft) * uCity * cityLightShimmer(vWorld);
        }
        gl_FragColor = vec4(applyHaze(col, emit, vWorld), 1.);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-ribbon-v1';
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
        vPower = night * pulse * distFade * mix(.35, 1.0, tr) * (isMedium ? 1.85 : 1.15);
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
  if (raw.vertexCount <= 65535) {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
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
  if (raw.vertexCount <= 65535) {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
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
  x: number;
  y: number;
  centerWx: number;
  centerWz: number;
  bakedGroundY: number;
  yOffset: number;
  group: THREE.Group;
  geometries: THREE.BufferGeometry[];
  colliderSourceId: string | null;
  rawColliders: Float32Array | null;
  lastUsedFrame: number;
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
  waiters: (() => void)[];
}

interface SkylineGroundProbe {
  wx: number;
  wz: number;
  bakedY: number;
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
  const beaconMat = createSkylineBeaconMaterial(env);

  let disposed = false;
  let frameCounter = 0;
  let nextJobId = 1;

  // Floating-origin tracking
  let currentOrigin: RenderOriginLike = { ox: 0, oz: 0, sx: 1, sy: 1 };
  let syncedOx = NaN;
  let syncedOz = NaN;
  let lastGroundAt: (wx: number, wz: number) => number = () => 0;
  let groundAtSupplied = false;
  let hasRealGroundAt = false;
  let skylineBuiltWithFallbackGround = false;

  // Lazy skyline state
  let skylineData: SkylineCoresData | null = null;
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

  // Streaming z16 tile state
  const resident = new Map<string, ResidentTileEntry>();
  let tileReseatIter: IterableIterator<ResidentTileEntry> | null = null;
  const pendingByKey = new Map<string, PendingJob>();
  const pendingById = new Map<number, PendingJob>();
  const emptyTiles = new Set<string>();
  const failedAt = new Map<string, number>();
  const mainThreadBlobCache = new Map<string, Uint8Array | null>();

  // Lazy worker pool
  let workers: (Worker | null)[] = [];
  let workersInitialized = false;
  let workerRR = 0;
  let lastCamFx = 0;
  let lastCamFy = 0;
  let lastEvictRadiusTiles = 4;

  function recordEmptyTile(key: string): void {
    if (emptyTiles.has(key)) emptyTiles.delete(key);
    emptyTiles.add(key);
    while (emptyTiles.size > MAX_EMPTY_TILE_CACHE) {
      const oldest = emptyTiles.values().next().value;
      if (oldest !== undefined) emptyTiles.delete(oldest);
      else break;
    }
  }

  function sendInitToWorkers(): void {
    const msg: NationwideCityWorkerRequest = {
      type: 'init',
      cbds: skylineData?.cbds ?? [],
      towers: skylineData?.towers ?? [],
      exclusionCircles,
      exclusionObbs,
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
    skylineBakedGroundY = NaN;
    skylineGroundProbes = [];
    collider?.unregisterSource(SKYLINE_COLLIDER_SOURCE_ID);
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
    const geo = voxelMeshToBufferGeometry(compiled.mesh);
    if (geo) {
      skylineMesh = new THREE.Mesh(geo, buildingMat);
      skylineMesh.name = 'nationwide-skyline-towers';
      skylineMesh.layers.enable(SHADOW_LAYER);
      skylineGroup.add(skylineMesh);
    }

    if (compiled.beaconPositions.length > 0) {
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
    }

    skylineTowerCount = compiled.towerCount;
    skylineGroup.position.set(anchorWx - currentOrigin.ox, 0, anchorWz - currentOrigin.oz);
    skylineGroup.visible = true;
  }

  function evictTile(key: string): void {
    const entry = resident.get(key);
    if (!entry) return;
    resident.delete(key);
    entry.rawColliders = null;
    cityTilesGroup.remove(entry.group);
    for (let i = 0; i < entry.geometries.length; i++) {
      entry.geometries[i].dispose();
    }
    if (entry.colliderSourceId && collider) {
      collider.unregisterSource(entry.colliderSourceId);
    }
  }

  function settlePending(job: PendingJob): void {
    pendingById.delete(job.id);
    if (pendingByKey.get(job.key) === job) pendingByKey.delete(job.key);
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
    if (job.workerIdx >= 0 && workers[job.workerIdx]) {
      const msg: NationwideCityWorkerRequest = { type: 'cancel', id: job.id };
      workers[job.workerIdx]!.postMessage(msg);
    }
    job.controller?.abort();
    settlePending(job);
  }

  function mountCompiledTile(job: PendingJob, tile: CompiledMvtVoxelTile | null, empty: boolean): void {
    settlePending(job);
    if (disposed) return;

    if (empty || !tile) {
      recordEmptyTile(job.key);
      return;
    }

    // Drop stale non-preloaded tile if camera already flew past eviction radius
    if (!job.preloaded) {
      const distTiles = Math.hypot(tile.x + 0.5 - lastCamFx, tile.y + 0.5 - lastCamFy);
      if (distTiles > lastEvictRadiusTiles * 1.15) return;
    }

    if (resident.has(job.key)) {
      evictTile(job.key);
    }

    const tileGroup = new THREE.Group();
    tileGroup.name = `nationwide-tile-${job.key}`;
    const geometries: THREE.BufferGeometry[] = [];

    const bldGeo = voxelMeshToBufferGeometry(tile.buildings);
    if (bldGeo) {
      const bldMesh = new THREE.Mesh(bldGeo, buildingMat);
      bldMesh.name = 'nationwide-tile-buildings';
      bldMesh.layers.enable(SHADOW_LAYER);
      tileGroup.add(bldMesh);
      geometries.push(bldGeo);
    }

    const ribGeo = ribbonMeshToBufferGeometry(tile.ribbons);
    if (ribGeo) {
      const ribMesh = new THREE.Mesh(ribGeo, ribbonMat);
      ribMesh.name = 'nationwide-tile-ribbons';
      tileGroup.add(ribMesh);
      geometries.push(ribGeo);
    }

    if (geometries.length === 0) {
      recordEmptyTile(job.key);
      return;
    }

    let bakedGroundY = job.bakedGroundY;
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
      colliderSourceId = `nationwide-mvt:${job.key}`;
      rawColliders = tile.colliders;
      registerTileColliders(colliderSourceId, rawColliders, yOffset);
    }

    resident.set(job.key, {
      key: job.key,
      x: tile.x,
      y: tile.y,
      centerWx: tile.centerWx,
      centerWz: tile.centerWz,
      bakedGroundY,
      yOffset,
      group: tileGroup,
      geometries,
      colliderSourceId,
      rawColliders,
      lastUsedFrame: frameCounter,
    });
  }

  function handleWorkerMessage(ev: MessageEvent<NationwideCityWorkerResponse>): void {
    const data = ev.data;
    if (!data) return;
    const job = pendingById.get(data.id);
    if (!job) return;
    if (data.type === 'cancelled') {
      settlePending(job);
      return;
    }
    if (data.type === 'error') {
      failedAt.set(job.key, Date.now());
      settlePending(job);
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
    for (let i = 0; i < WORKER_POOL_SIZE; i++) {
      try {
        const w = new Worker(new URL('./nationwide-city.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = handleWorkerMessage;
        w.onerror = () => {
          workers[i] = null;
          w.terminate();
          // Fail any pending jobs assigned to this worker cleanly so they can retry
          for (const job of Array.from(pendingById.values())) {
            if (job.workerIdx === i) settlePending(job);
          }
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
            throw new Error(`HTTP ${res.status}`);
          } else {
            const bytes = new Uint8Array(await res.arrayBuffer());
            raw = bytes.byteLength > 0 ? bytes : null;
          }
          if (mainThreadBlobCache.size >= 128) {
            const oldest = mainThreadBlobCache.keys().next().value;
            if (oldest !== undefined) mainThreadBlobCache.delete(oldest);
          }
          mainThreadBlobCache.set(job.key, raw);
        }
        if (controller.signal.aborted || disposed) {
          settlePending(job);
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
        const empty = compiled.buildingCount === 0 && compiled.ribbons.triangleCount === 0;
        mountCompiledTile(job, empty ? null : compiled, empty);
      } catch {
        if (!controller.signal.aborted) failedAt.set(job.key, Date.now());
        settlePending(job);
      }
    })();
  }

  function dispatchTile(
    x: number,
    y: number,
    groundAt: (wx: number, wz: number) => number,
    preloaded = false,
  ): PendingJob | null {
    const key = `${CITY_ZOOM}/${x}/${y}`;
    const existing = pendingByKey.get(key);
    if (existing) {
      if (preloaded) existing.preloaded = true;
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

  function evictOutOfRange(camFx: number, camFy: number, evictRadiusTiles: number, maxResident: number): void {
    for (const entry of Array.from(resident.values())) {
      const d = Math.hypot(entry.x + 0.5 - camFx, entry.y + 0.5 - camFy);
      if (d > evictRadiusTiles) {
        evictTile(entry.key);
      }
    }
    for (const job of Array.from(pendingByKey.values())) {
      if (job.preloaded) continue;
      const d = Math.hypot(job.x + 0.5 - camFx, job.y + 0.5 - camFy);
      if (d > evictRadiusTiles) {
        cancelPending(job);
      }
    }

    if (resident.size > maxResident) {
      const entries = Array.from(resident.values()).sort((a, b) => {
        const da = Math.hypot(a.x + 0.5 - camFx, a.y + 0.5 - camFy);
        const db = Math.hypot(b.x + 0.5 - camFx, b.y + 0.5 - camFy);
        return db - da || a.lastUsedFrame - b.lastUsedFrame;
      });
      const toDrop = resident.size - maxResident;
      for (let i = 0; i < toDrop; i++) {
        evictTile(entries[i].key);
      }
    }
  }

  return {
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
    ): void {
      if (disposed) return;
      frameCounter++;
      lastGroundAt = groundAt;
      groundAtSupplied = true;
      syncOriginPositions(origin);

      const inKansai = pointInBox(camWx, camWz, kansaiBox);
      const maxTiles = clamp(Math.round(budget?.maxCityTiles ?? 36), 12, 96);
      const rawConcurrency = fastFlight
        ? (budget?.maxConcurrentFlight ?? budget?.cityConcurrency ?? 3)
        : (budget?.maxConcurrentIdle ?? budget?.cityConcurrency ?? 4);
      const maxConcurrency = clamp(Math.round(rawConcurrency), 2, 8);
      const skylineRadiusM = Math.max(15_000, budget?.skylineRadiusM ?? DEFAULT_SKYLINE_RADIUS_M);

      const radiusTiles = Math.max(1.5, Math.sqrt(maxTiles / Math.PI));
      const evictRadiusTiles = radiusTiles * HYSTERESIS_FACTOR;
      const maxResident = Math.ceil(maxTiles * HYSTERESIS_FACTOR);
      const { x: camTx, y: camTy, fx: camFx, fy: camFy } = worldToTileXY(camWx, camWz, CITY_ZOOM);
      lastCamFx = camFx;
      lastCamFy = camFy;
      lastEvictRadiusTiles = evictRadiusTiles;

      // Stay completely dormant (zero network, zero workers) while never having left Kansai
      if (inKansai && !skylineLoadPromise && resident.size === 0 && pendingByKey.size === 0) {
        return;
      }

      // Evict far tiles even when flying back into Kansai
      evictOutOfRange(camFx, camFy, evictRadiusTiles, maxResident);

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

      // Rebuild regional skyline voxel batch when needed, after real DEM arrives, or after moving > 12 km
      if (skylineData) {
        const movedFar =
          !Number.isFinite(skylineAnchorWx) ||
          Math.hypot(camWx - skylineAnchorWx, camWz - skylineAnchorWz) > SKYLINE_REBUILD_MOVE_M;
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
        if (skylineNeedsRebuild || skylineBuiltWithFallbackGround || movedFar) {
          skylineBuiltWithFallbackGround = false;
          rebuildSkylineBatch(camWx, camWz, skylineRadiusM, groundAt);
        }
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

      // Touch resident tiles inside active radius so LRU reflects active usage
      for (const entry of resident.values()) {
        if (Math.hypot(entry.x + 0.5 - camFx, entry.y + 0.5 - camFy) <= radiusTiles) {
          entry.lastUsedFrame = frameCounter;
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
        const ty = camTy + dy;
        if (ty < 0 || ty > maxTileCoord) continue;
        for (let dx = -span; dx <= span; dx++) {
          const tx = camTx + dx;
          if (tx < 0 || tx > maxTileCoord) continue;
          const distTiles = Math.hypot(tx + 0.5 - camFx, ty + 0.5 - camFy);
          if (distTiles > radiusTiles) continue;

          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          if (resident.has(key) || pendingByKey.has(key) || emptyTiles.has(key)) continue;
          const lastFail = failedAt.get(key);
          if (lastFail !== undefined && now - lastFail < RETRY_COOLDOWN_MS) continue;

          const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
          if (pointInBox(info.centerWx, info.centerWz, kansaiBox)) continue;

          // Forward-weighted priority: tiles ahead of flight path stream first
          let score = distTiles;
          if (fwdLen > 1e-4 && distTiles > 0.25) {
            const toX = info.centerWx - camWx;
            const toZ = info.centerWz - camWz;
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
        dispatchTile(candidates[i].x, candidates[i].y, groundAt, false);
      }
    },

    async preloadArea(
      wx: number,
      wz: number,
      timeoutMs = 4500,
      groundAt?: (wx: number, wz: number) => number,
    ): Promise<void> {
      if (disposed || pointInBox(wx, wz, kansaiBox)) return;
      if (groundAt) {
        lastGroundAt = groundAt;
        groundAtSupplied = true;
        if (skylineGroundDrifted(groundAt)) {
          hasRealGroundAt = true;
          skylineNeedsRebuild = true;
        }
      }
      const deadline = Date.now() + Math.max(100, timeoutMs);

      // Load skyline envelopes first so preloaded MVT tiles use full metropolitan heights
      await Promise.race([
        ensureSkylineLoaded(),
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(50, deadline - Date.now()))),
      ]);
      if (disposed) return;

      if (skylineData) {
        const movedFar =
          !Number.isFinite(skylineAnchorWx) ||
          Math.hypot(wx - skylineAnchorWx, wz - skylineAnchorWz) > SKYLINE_REBUILD_MOVE_M;
        if (skylineNeedsRebuild || movedFar) {
          rebuildSkylineBatch(wx, wz, DEFAULT_SKYLINE_RADIUS_M, lastGroundAt);
          skylineBuiltWithFallbackGround = !groundAtSupplied || !hasRealGroundAt;
        }
      }

      const { x: cx, y: cy } = worldToTileXY(wx, wz, CITY_ZOOM);
      const maxTileCoord = (1 << CITY_ZOOM) - 1;
      const jobs: PendingJob[] = [];

      for (let dy = -1; dy <= 1; dy++) {
        const ty = cy + dy;
        if (ty < 0 || ty > maxTileCoord) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const tx = cx + dx;
          if (tx < 0 || tx > maxTileCoord) continue;
          const key = `${CITY_ZOOM}/${tx}/${ty}`;
          if (resident.has(key) || emptyTiles.has(key)) continue;
          const info = tileBoundsInfo(tx, ty, CITY_ZOOM);
          if (pointInBox(info.centerWx, info.centerWz, kansaiBox)) continue;
          const job = dispatchTile(tx, ty, lastGroundAt, true);
          if (job) jobs.push(job);
        }
      }

      if (jobs.length === 0) return;

      const remaining = Math.max(20, deadline - Date.now());
      await new Promise<void>((resolve) => {
        let pendingCount = jobs.length;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          for (let i = 0; i < jobs.length; i++) jobs[i].preloaded = false;
          resolve();
        };
        const timer = setTimeout(done, remaining);
        for (let i = 0; i < jobs.length; i++) {
          jobs[i].waiters.push(() => {
            pendingCount--;
            if (pendingCount <= 0) done();
          });
        }
      });
    },

    getStats(): NationwideCityStats {
      return {
        skylineTowers: skylineTowerCount,
        residentCityTiles: resident.size,
        pendingCityTiles: pendingByKey.size,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const job of Array.from(pendingByKey.values())) {
        cancelPending(job);
      }
      pendingByKey.clear();
      pendingById.clear();

      for (let i = 0; i < workers.length; i++) {
        workers[i]?.terminate();
      }
      workers = [];

      for (const key of Array.from(resident.keys())) {
        evictTile(key);
      }
      tileReseatIter = null;
      clearSkylineMeshes();
      buildingMat.dispose();
      ribbonMat.dispose();
      beaconMat.dispose();
      group.clear();
    },
  };
}
