/**
 * Pure TypeScript math, MVT parsing, deterministic height inference, and Option-B
 * orthogonal voxel geometry compiler for Nationwide Japan City Streaming (Issue #140).
 *
 * ZERO Three.js or DOM imports: runs identically in Web Workers, Node tests, and main thread.
 */

import { VectorTile, classifyRings, type VectorTileFeature } from '@mapbox/vector-tile';
import earcut from 'earcut';
import Pbf from 'pbf';
import {
  M_PER_DEG_LAT,
  M_PER_DEG_LON,
  fromLocal,
  toLocal,
  type Box,
} from './geo.ts';
import { lonLat, tileMetresPerDegree, tileXY, type Point } from '../kansai/coordinates.ts';

export const DEFAULT_KANSAI_BOX: Box = [-137600, -86200, 63600, 127000];
export const GSI_BVMAP_BASE_URL = 'https://cyberjapandata.gsi.go.jp/xyz/experimental_bvmap';
export const SUBTERRANEAN_SKIRT_M = 3.0;
export const SKYLINE_SKIRT_M = 6.0;

export interface SkylineCbd {
  id: string;
  lat: number;
  lon: number;
  radiusM: number;
  coreH: number;
  midH: number;
}

export type SkylineTowerStyle = 'glass' | 'stone' | 'dark' | 'residential';
export type SkylineTowerArch = 'box' | 'setback' | 'twin' | 'spire' | 'sail' | 'crown';

export interface SkylineTower {
  id: string;
  lat: number;
  lon: number;
  w: number;
  d: number;
  h: number;
  yaw: number;
  style: SkylineTowerStyle;
  beacon?: boolean;
  arch?: SkylineTowerArch;
}

export interface SkylineCoresData {
  version: number;
  cbds: SkylineCbd[];
  towers: SkylineTower[];
}

export interface ElevationGrid {
  /** Number of intervals along each axis; `samples.length === (n + 1) * (n + 1)`. */
  n: number;
  /** Row-major (j=0 south -> n north, i=0 west -> n east) ground elevation samples (metres ASL). */
  samples: Float32Array;
}

export interface CompiledMvtVoxelMesh {
  /** Tile-local XYZ vertices relative to `(centerWx, 0, centerWz)` in metres. */
  positions: Float32Array;
  /** Strictly axis-aligned unit normals `(±1,0,0)|(0,±1,0)|(0,0,±1)` for MVT tiles. */
  normals: Float32Array;
  /** Per-vertex linear RGB albedo `[r, g, b, ...]`. */
  colors: Float32Array;
  /**
   * Per-vertex architectural metadata `[wallU, wallV, wallTopH, packedRoleSeed]`:
   *  - `packedRoleSeed >= 0`: facade wall (`floor(w)` = archKind 0 house / 1 mid / 2 high / 3 shed; `fract(w)` = seed in 0.01..0.99)
   *  - `-1.5 < w < -0.5`: stepped kawara roof
   *  - `-2.5 < w < -1.5`: flat roof terrace / parapet
   *  - `w < -2.5`: rooftop mechanical penthouse / AC equipment
   */
  meta: Float32Array;
  indices: Uint16Array | Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

export interface CompiledMvtRibbonMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  /** Per-vertex ribbon kind: `0` = road top deck, `1` = railway track, `2` = concrete viaduct fascia/pier. */
  kinds: Float32Array;
  /** Per-vertex ribbon metric coordinates `[acrossM, alongM, halfW]` (3 floats/vert) for close-up markings & rails. */
  uvs: Float32Array;
  indices: Uint16Array | Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

export interface CompiledMvtWaterMesh {
  /** Tile-local XYZ vertices relative to `(centerWx, 0, centerWz)` in metres. */
  positions: Float32Array;
  indices: Uint16Array | Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

export interface CompiledMvtRoadPaths {
  /** Packed tile-local `(lx, y, lz)` sampled vertices for major motorways & arterials (3 floats/pt). */
  points: Float32Array;
  /** Per-path header (4 floats/path): `[pointOffset, pointCount, widthM, flags]` (bit0=motorway, bit1=elevated). */
  spans: Float32Array;
  pathCount: number;
}

export interface CompiledMvtVoxelTile {
  x: number;
  y: number;
  zoom: number;
  centerWx: number;
  centerWz: number;
  buildingCount: number;
  buildings: CompiledMvtVoxelMesh;
  /** Exclusive vertex ends in collider order, used only before LOD simplification. */
  buildingEnds?: Uint32Array;
  ribbons: CompiledMvtRibbonMesh;
  water: CompiledMvtWaterMesh;
  roadPaths: CompiledMvtRoadPaths;
  /** Compact building AABBs (6 floats/building): `[wx, wz, hw, hd, baseY, topY]` in global metric world coordinates. */
  colliders: Float32Array;
}

export interface SkylineTowerColliderRecord {
  wx: number;
  wz: number;
  hx: number;
  hz: number;
  yawRad: number;
  baseY: number;
  topY: number;
}

export interface CompiledSkylineBatch {
  mesh: CompiledMvtVoxelMesh;
  beaconPositions: Float32Array;
  beaconMeta: Float32Array;
  colliders: SkylineTowerColliderRecord[];
  towerCount: number;
}

export interface TileBoundsInfo {
  x: number;
  y: number;
  zoom: number;
  west: number;
  south: number;
  east: number;
  north: number;
  centerLon: number;
  centerLat: number;
  centerWx: number;
  centerWz: number;
  trueMx: number;
  trueMy: number;
  lonScale: number;
}

export interface ExclusionCircle {
  wx: number;
  wz: number;
  rSq: number;
}

export interface ExclusionObb {
  cx: number;
  cz: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  halfLen: number;
  halfWidth: number;
  aabbR: number;
  /** Optional Kyoto-local -> true-metre scale factors (defaults to 1 when omitted). */
  sx?: number;
  sy?: number;
}

/** Fast worker-safe spatial exclusion predicate with optional tile-level AABB overlap fast-skip. */
export type ExclusionMatcher = ((wx: number, wz: number) => boolean) & {
  overlapsBox?: (centerWx: number, centerWz: number, halfSpanX: number, halfSpanZ: number) => boolean;
};

/**
 * Build a fast, worker-safe spatial exclusion predicate from serializable landmark circles
 * and airport runway OBBs in global Kyoto-local `(wx, wz)` coordinates.
 */
export function createExclusionMatcher(
  circles: readonly ExclusionCircle[],
  obbs: readonly ExclusionObb[],
): ExclusionMatcher {
  const circleEntries = circles.map((c) => {
    const rSq = Math.max(0, Number.isFinite(c.rSq) ? c.rSq : 0);
    return { wx: c.wx, wz: c.wz, r: Math.sqrt(rSq), rSq };
  });
  const obbEntries = obbs.map((o) => ({
    cx: o.cx,
    cz: o.cz,
    ux: o.ux,
    uz: o.uz,
    rx: o.rx,
    rz: o.rz,
    halfLen: o.halfLen,
    halfWidth: o.halfWidth,
    aabbR: o.aabbR,
    sx: o.sx ?? 1,
    sy: o.sy ?? 1,
  }));

  if (circleEntries.length === 0 && obbEntries.length === 0) {
    const empty: ExclusionMatcher = () => false;
    empty.overlapsBox = () => false;
    return empty;
  }

  const matcher: ExclusionMatcher = (wx: number, wz: number): boolean => {
    for (let i = 0; i < circleEntries.length; i++) {
      const c = circleEntries[i];
      const dx = wx - c.wx;
      if (dx > c.r || dx < -c.r) continue;
      const dz = wz - c.wz;
      if (dz > c.r || dz < -c.r) continue;
      if (dx * dx + dz * dz <= c.rSq) return true;
    }
    for (let i = 0; i < obbEntries.length; i++) {
      const o = obbEntries[i];
      const dx = wx - o.cx;
      if (dx > o.aabbR || dx < -o.aabbR) continue;
      const dz = wz - o.cz;
      if (dz > o.aabbR || dz < -o.aabbR) continue;
      const mx = dx * o.sx;
      const mz = dz * o.sy;
      const along = mx * o.ux + mz * o.uz;
      if (Math.abs(along) > o.halfLen) continue;
      const across = mx * o.rx + mz * o.rz;
      if (Math.abs(across) <= o.halfWidth) return true;
    }
    return false;
  };

  matcher.overlapsBox = (centerWx: number, centerWz: number, halfSpanX: number, halfSpanZ: number): boolean => {
    for (let i = 0; i < circleEntries.length; i++) {
      const c = circleEntries[i];
      if (Math.abs(centerWx - c.wx) <= halfSpanX + c.r && Math.abs(centerWz - c.wz) <= halfSpanZ + c.r) {
        return true;
      }
    }
    for (let i = 0; i < obbEntries.length; i++) {
      const o = obbEntries[i];
      if (Math.abs(centerWx - o.cx) <= halfSpanX + o.aabbR && Math.abs(centerWz - o.cz) <= halfSpanZ + o.aabbR) {
        return true;
      }
    }
    return false;
  };

  return matcher;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Fast deterministic hash returning `[0, 1)` from 2–3 numeric inputs. */
export function deterministicHash01(a: number, b: number, c = 0): number {
  let h = Math.imul((a | 0) ^ 0x9e3779b9, 2654435761);
  h = Math.imul(h ^ (b | 0), 2246822507);
  h = Math.imul(h ^ (c | 0), 3266489909);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function pointInBox(wx: number, wz: number, box: Box): boolean {
  return wx >= box[0] && wx <= box[2] && wz >= box[1] && wz <= box[3];
}

export function tileBoundsInfo(x: number, y: number, zoom = 16): TileBoundsInfo {
  const [west, north] = lonLat(x, y, zoom);
  const [east, south] = lonLat(x + 1, y + 1, zoom);
  const centerLon = (west + east) * 0.5;
  const centerLat = (south + north) * 0.5;
  const local = toLocal(centerLat, centerLon);
  const [trueMx, trueMy] = tileMetresPerDegree(centerLat);
  return {
    x,
    y,
    zoom,
    west,
    south,
    east,
    north,
    centerLon,
    centerLat,
    centerWx: local.x,
    centerWz: local.z,
    trueMx,
    trueMy,
    lonScale: M_PER_DEG_LON / Math.max(1, trueMx),
  };
}

export function worldToTileXY(wx: number, wz: number, zoom = 16): { x: number; y: number; fx: number; fy: number } {
  const { lat, lon } = fromLocal(wx, wz);
  const [fx, fy] = tileXY(lon, lat, zoom);
  return { x: Math.floor(fx), y: Math.floor(fy), fx, fy };
}

/**
 * Sample an `(n+1) x (n+1)` elevation grid with bilinear interpolation.
 * `u` in `[0, 1]` maps west -> east; `v` in `[0, 1]` maps south -> north.
 */
export function sampleElevationGrid(grid: ElevationGrid, u: number, v: number): number {
  const n = Math.max(1, grid.n | 0);
  const stride = n + 1;
  if (grid.samples.length < stride * stride) return 0;
  const cu = clamp(Number.isFinite(u) ? u : 0.5, 0, 1) * n;
  const cv = clamp(Number.isFinite(v) ? v : 0.5, 0, 1) * n;
  const i0 = Math.min(n - 1, Math.floor(cu));
  const j0 = Math.min(n - 1, Math.floor(cv));
  const fu = cu - i0;
  const fv = cv - j0;
  const row0 = j0 * stride + i0;
  const row1 = row0 + stride;
  const h00 = grid.samples[row0];
  const h10 = grid.samples[row0 + 1];
  const h01 = grid.samples[row1];
  const h11 = grid.samples[row1 + 1];
  const a = h00 + (h10 - h00) * fu;
  const b = h01 + (h11 - h01) * fu;
  const out = a + (b - a) * fv;
  return Number.isFinite(out) ? out : 0;
}

/**
 * Deterministic building height inference combining GSI `ftCode`/`vt_code`,
 * footprint area (`areaM2`), and Japanese metropolitan CBD height envelopes.
 *
 * - High-rise (`3103` / `3113`): scales with CBD `coreH`, clamped `32..210 m`.
 * - Mid-rise solid (`3102` / `3112`): scales with CBD `midH`, clamped `11..48 m`.
 * - Ordinary house (`3101`): `5.8..9.6 m`.
 * - Light / shed (`3111`): `3.5..4.8 m`.
 */
export function inferBuildingHeight(
  ftCode: number,
  areaM2: number,
  lat: number,
  lon: number,
  cbds: readonly SkylineCbd[],
  hash01: number,
): number {
  const h01 = clamp(Number.isFinite(hash01) ? hash01 : 0.5, 0, 1);
  const safeArea = Math.max(4, Number.isFinite(areaM2) ? areaM2 : 60);
  const code = Math.round(Number.isFinite(ftCode) ? ftCode : 3101);

  if (code === 3111) {
    return clamp(3.5 + 1.3 * h01, 3.5, 4.8);
  }

  const [mx, my] = tileMetresPerDegree(lat);
  let coreBoost = 0;
  let midBoost = 0;
  let maxInfluence = 0;

  for (let i = 0; i < cbds.length; i++) {
    const cbd = cbds[i];
    if (Math.abs(lat - cbd.lat) > 0.16 || Math.abs(lon - cbd.lon) > 0.22) continue;
    const dist = Math.hypot((lon - cbd.lon) * mx, (lat - cbd.lat) * my);
    const outer = Math.max(250, cbd.radiusM * 2.0);
    if (dist >= outer) continue;
    const t = 1 - dist / outer;
    const w = t * t * (3 - 2 * t);
    if (w > maxInfluence) maxInfluence = w;
    const cH = cbd.coreH * w;
    if (cH > coreBoost) coreBoost = cH;
    const mH = cbd.midH * w;
    if (mH > midBoost) midBoost = mH;
  }

  const areaFactor = clamp(Math.sqrt(safeArea) / 30, 0.45, 1.35);

  if (code === 3103 || code === 3113) {
    const ruralH = 32 + 6.5 * areaFactor + 8.5 * h01;
    const cbdH = coreBoost * (0.60 + 0.36 * h01) * (0.80 + 0.24 * Math.min(1.25, areaFactor));
    return clamp(Math.max(ruralH, cbdH), 32, 210);
  }

  if (code === 3102 || code === 3112) {
    const ruralH = 11 + 4.5 * Math.min(1.25, areaFactor) + 4.5 * h01;
    const cbdH = midBoost * (0.56 + 0.38 * h01) * (0.80 + 0.24 * Math.min(1.2, areaFactor));
    return clamp(Math.max(ruralH, cbdH), 11, 48);
  }

  // Ordinary house (3101) and default residential fallback
  const sizeBump = safeArea > 150 ? 0.9 : safeArea > 85 ? 0.45 : 0;
  return clamp(5.8 + sizeBump + 0.55 * maxInfluence + 2.35 * h01, 5.8, 9.6);
}

/* ---------- Option-B MagicaVoxel palette (synchronized with voxel-palette.ts) ---------- */

type RGB3 = readonly [number, number, number];

const PALETTE_HOUSE_WALLS: readonly RGB3[] = [
  [0.51, 0.49, 0.44],   // sidingIvory
  [0.42, 0.385, 0.33],  // sidingWarm
  [0.32, 0.315, 0.30],  // sidingGreige
  [0.49, 0.465, 0.415], // plaster
  [0.39, 0.355, 0.305], // plasterAged
  [0.275, 0.218, 0.152],// jurakuWall
  [0.14, 0.145, 0.155], // dark modern siding
];

const PALETTE_KAWARA_ROOF: readonly RGB3[] = [
  [0.052, 0.058, 0.068], // tileBase
  [0.048, 0.056, 0.074], // tileBlue
  [0.044, 0.047, 0.052], // slateRoof
  [0.072, 0.054, 0.044], // roofUmber
  [0.075, 0.082, 0.094], // lighter ibushi
];
const PALETTE_KAWARA_RIDGE: RGB3 = [0.026, 0.029, 0.036];

/** Okinawa (`lat < 29°N`): bright Ryukyu white concrete walls/flat roofs + terracotta akagawara tiles. */
const PALETTE_OKINAWA_WALLS: readonly RGB3[] = [
  [0.64, 0.62, 0.58], // coral limestone white
  [0.58, 0.56, 0.52], // sun-bleached concrete
  [0.54, 0.52, 0.49], // warm off-white plaster
  [0.48, 0.47, 0.45], // light coastal concrete
];
const PALETTE_OKINAWA_FLAT_ROOF: readonly RGB3[] = [
  [0.63, 0.63, 0.60], // bright white waterproofed concrete slab
  [0.57, 0.58, 0.56], // light concrete terrace
  [0.52, 0.53, 0.52], // weathered bright concrete
];
const PALETTE_OKINAWA_AKAGAWARA: readonly RGB3[] = [
  [0.42, 0.14, 0.078], // classic Ryukyu red terracotta tile
  [0.37, 0.12, 0.068], // deep terracotta
  [0.46, 0.165, 0.090], // sun-baked orange-red tile
];
const PALETTE_OKINAWA_RIDGE: RGB3 = [0.58, 0.56, 0.52]; // white lime mortar (shikkui) ridge

/** Hokkaido (`lat > 41°N`): colorful steep snow-shedding metal roofs (totan / sankaku-yane). */
const PALETTE_HOKKAIDO_ROOF: readonly RGB3[] = [
  [0.32, 0.072, 0.064], // crimson metal
  [0.062, 0.175, 0.105], // forest green metal
  [0.074, 0.145, 0.245], // slate blue metal
  [0.066, 0.165, 0.178], // northern teal metal
  [0.24, 0.105, 0.062], // warm rust-red metal
  [0.090, 0.102, 0.125], // steel charcoal metal
];
const PALETTE_HOKKAIDO_RIDGE: RGB3 = [0.14, 0.15, 0.165];

const VIADUCT_FASCIA_RGB: RGB3 = [0.29, 0.30, 0.31];
const VIADUCT_SOFFIT_RGB: RGB3 = [0.20, 0.21, 0.22];
const VIADUCT_PIER_RGB: RGB3 = [0.25, 0.26, 0.27];

// Linear albedos. Keep the warm ceramic and stone finishes distinct under atmospheric haze.
const PALETTE_MID_WALLS: readonly RGB3[] = [
  [0.50, 0.46, 0.38], // ivory limestone
  [0.38, 0.29, 0.19], // ochre tile
  [0.33, 0.15, 0.095], // terracotta
  [0.28, 0.36, 0.33], // celadon ceramic
  [0.22, 0.30, 0.36], // blue-grey cladding
  [0.43, 0.39, 0.34], // warm concrete
  [0.16, 0.18, 0.20], // charcoal granite
  [0.34, 0.35, 0.36], // silver aluminium
];

const GLASS_WALLS: readonly RGB3[] = [
  [0.13, 0.25, 0.39], [0.105, 0.27, 0.29], // blue and teal
  [0.32, 0.39, 0.44], [0.28, 0.20, 0.14], // silver and bronze
];

const PALETTE_HIGH_WALLS: readonly RGB3[] = [
  ...GLASS_WALLS,
  [0.45, 0.43, 0.38], [0.34, 0.25, 0.18],
  [0.14, 0.16, 0.19], [0.27, 0.34, 0.32],
];

const PALETTE_SHED_WALLS: readonly RGB3[] = [
  [0.23, 0.235, 0.23],
  [0.18, 0.19, 0.20],
  [0.26, 0.24, 0.21],
];

const PALETTE_FLAT_ROOF: readonly RGB3[] = [
  [0.40, 0.405, 0.39], // gravel concrete
  [0.21, 0.35, 0.32],  // mint urethane
  [0.31, 0.135, 0.095], // red oxide waterproofing
  [0.31, 0.285, 0.25], // warm concrete
  [0.20, 0.235, 0.27], // slate
  [0.10, 0.108, 0.12], // asphalt
];
const PALETTE_PENTHOUSE: RGB3 = [0.30, 0.305, 0.30];
const PALETTE_HVAC: RGB3 = [0.34, 0.36, 0.37];

/**
 * Pack flat-roof footprint `(dx, dz)` (0.5 m resolution up to 127.5 m) and optional helipad flag
 * strictly inside the `-2.5 < aMeta.w < -1.5` flat-roof band while keeping `-2.0` reserved as fallback.
 *  - No helipad: `-1.55 - code * 6e-6` in `[-1.94321, -1.55]`
 *  - Helipad:    `-2.05 - code * 6e-6` in `[-2.44321, -2.05]`
 */
function encodeFlatRoofMeta(dx: number, dz: number, helipad = false): number {
  const qW = clamp(Math.round(dx * 2), 1, 255);
  const qD = clamp(Math.round(dz * 2), 1, 255);
  const code = qW * 256 + qD;
  return (helipad ? -2.05 : -1.55) - code * 6e-6;
}

const TOWER_STYLE_WALL: Record<SkylineTowerStyle, readonly RGB3[]> = {
  glass: GLASS_WALLS,
  stone: [[0.49, 0.45, 0.38], [0.41, 0.32, 0.22], [0.32, 0.155, 0.105], [0.31, 0.39, 0.36]],
  dark: [[0.10, 0.12, 0.15], [0.18, 0.135, 0.11], [0.11, 0.19, 0.20]],
  residential: [[0.48, 0.44, 0.38], [0.39, 0.31, 0.25], [0.36, 0.39, 0.38], [0.31, 0.17, 0.125]],
};

const TOWER_STYLE_CROWN: Record<SkylineTowerStyle, RGB3> = {
  glass: [0.30, 0.36, 0.43],
  stone: [0.34, 0.33, 0.30],
  dark: [0.17, 0.19, 0.22],
  residential: [0.36, 0.35, 0.33],
};

/* ---------- Fast Dynamic Mesh Builders ---------- */

class VoxelBuildingMeshBuilder {
  private pos: number[] = [];
  private nrm: number[] = [];
  private col: number[] = [];
  private meta: number[] = [];
  private idx: number[] = [];

  private pushQuad(
    x0: number, y0: number, z0: number, u0: number, v0: number,
    x1: number, y1: number, z1: number, u1: number, v1: number,
    x2: number, y2: number, z2: number, u2: number, v2: number,
    x3: number, y3: number, z3: number, u3: number, v3: number,
    nx: number, ny: number, nz: number,
    r: number, g: number, b: number,
    wallTopH: number,
    metaW: number,
  ): void {
    const base = this.pos.length / 3;
    this.pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
    this.nrm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.col.push(r, g, b, r, g, b, r, g, b, r, g, b);
    this.meta.push(
      u0, v0, wallTopH, metaW,
      u1, v1, wallTopH, metaW,
      u2, v2, wallTopH, metaW,
      u3, v3, wallTopH, metaW,
    );
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /**
   * Emit a strictly axis-aligned orthogonal box (normals guaranteed `(±1,0,0)|(0,±1,0)|(0,0,±1)`).
   */
  emitAxisBox(
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
    baseY: number,
    wallTopH: number,
    wallRgb: RGB3,
    wallMetaW: number,
    topRgb: RGB3 | null,
    topMetaW: number,
  ): void {
    if (!(x1 > x0 + 1e-4 && y1 > y0 + 1e-4 && z1 > z0 + 1e-4)) return;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const v0 = y0 - baseY;
    const v1 = y1 - baseY;
    const [wr, wg, wb] = wallRgb;

    // +Z face (south)
    this.pushQuad(
      x0, y0, z1, 0, v0,
      x1, y0, z1, dx, v0,
      x1, y1, z1, dx, v1,
      x0, y1, z1, 0, v1,
      0, 0, 1, wr, wg, wb, wallTopH, wallMetaW,
    );
    // -Z face (north)
    this.pushQuad(
      x1, y0, z0, 0, v0,
      x0, y0, z0, dx, v0,
      x0, y1, z0, dx, v1,
      x1, y1, z0, 0, v1,
      0, 0, -1, wr, wg, wb, wallTopH, wallMetaW,
    );
    // +X face (east)
    this.pushQuad(
      x1, y0, z1, 0, v0,
      x1, y0, z0, dz, v0,
      x1, y1, z0, dz, v1,
      x1, y1, z1, 0, v1,
      1, 0, 0, wr, wg, wb, wallTopH, wallMetaW,
    );
    // -X face (west)
    this.pushQuad(
      x0, y0, z0, 0, v0,
      x0, y0, z1, dz, v0,
      x0, y1, z1, dz, v1,
      x0, y1, z0, 0, v1,
      -1, 0, 0, wr, wg, wb, wallTopH, wallMetaW,
    );
    // +Y top face (optional when covered by stepped roof)
    if (topRgb) {
      const [tr, tg, tb] = topRgb;
      const isFlatRoof = topMetaW > -2.5 && topMetaW < -1.5;
      const resolvedTopMeta =
        isFlatRoof && Math.abs(topMetaW + 2.0) < 0.02
          ? encodeFlatRoofMeta(dx, dz, false)
          : topMetaW;
      const uMin = isFlatRoof ? -dx * 0.5 : 0;
      const uMax = isFlatRoof ? dx * 0.5 : dx;
      const vMin = isFlatRoof ? -dz * 0.5 : 0;
      const vMax = isFlatRoof ? dz * 0.5 : dz;
      // Store exact height above building base (`v1 = y1 - baseY`) in aMeta.z so top faces
      // track walls/roof steps/penthouses seamlessly during smooth uTileReveal rise-in.
      this.pushQuad(
        x0, y1, z1, uMin, vMax,
        x1, y1, z1, uMax, vMax,
        x1, y1, z0, uMax, vMin,
        x0, y1, z0, uMin, vMin,
        0, 1, 0, tr, tg, tb, v1, resolvedTopMeta,
      );
    }
  }

  /**
   * Emit a yaw-rotated rectangular prism (used for surveyed skyline towers with exact real-world yaw).
   */
  emitRotatedBox(
    cx: number,
    cz: number,
    hw: number,
    hd: number,
    y0: number,
    y1: number,
    cosY: number,
    sinY: number,
    baseY: number,
    wallTopH: number,
    wallRgb: RGB3,
    wallMetaW: number,
    topRgb: RGB3 | null,
    topMetaW: number,
  ): void {
    if (!(hw > 0.1 && hd > 0.1 && y1 > y0 + 0.05)) return;
    // Local -> world: x = cx + cos*lx - sin*lz, z = cz + sin*lx + cos*lz
    const pt = (lx: number, lz: number): [number, number] => [
      cx + cosY * lx - sinY * lz,
      cz + sinY * lx + cosY * lz,
    ];
    const [p00x, p00z] = pt(-hw, -hd);
    const [p10x, p10z] = pt(hw, -hd);
    const [p11x, p11z] = pt(hw, hd);
    const [p01x, p01z] = pt(-hw, hd);
    const w = hw * 2;
    const d = hd * 2;
    const v0 = y0 - baseY;
    const v1 = y1 - baseY;
    const [wr, wg, wb] = wallRgb;

    // +Z local face: normal (-sinY, 0, cosY)
    this.pushQuad(
      p01x, y0, p01z, 0, v0,
      p11x, y0, p11z, w, v0,
      p11x, y1, p11z, w, v1,
      p01x, y1, p01z, 0, v1,
      -sinY, 0, cosY, wr, wg, wb, wallTopH, wallMetaW,
    );
    // -Z local face: normal (sinY, 0, -cosY)
    this.pushQuad(
      p10x, y0, p10z, 0, v0,
      p00x, y0, p00z, w, v0,
      p00x, y1, p00z, w, v1,
      p10x, y1, p10z, 0, v1,
      sinY, 0, -cosY, wr, wg, wb, wallTopH, wallMetaW,
    );
    // +X local face: normal (cosY, 0, sinY)
    this.pushQuad(
      p11x, y0, p11z, 0, v0,
      p10x, y0, p10z, d, v0,
      p10x, y1, p10z, d, v1,
      p11x, y1, p11z, 0, v1,
      cosY, 0, sinY, wr, wg, wb, wallTopH, wallMetaW,
    );
    // -X local face: normal (-cosY, 0, -sinY)
    this.pushQuad(
      p00x, y0, p00z, 0, v0,
      p01x, y0, p01z, d, v0,
      p01x, y1, p01z, d, v1,
      p00x, y1, p00z, 0, v1,
      -cosY, 0, -sinY, wr, wg, wb, wallTopH, wallMetaW,
    );
    if (topRgb) {
      const [tr, tg, tb] = topRgb;
      const isFlatRoof = topMetaW > -2.5 && topMetaW < -1.5;
      const resolvedTopMeta =
        isFlatRoof && Math.abs(topMetaW + 2.0) < 0.02
          ? encodeFlatRoofMeta(w, d, false)
          : topMetaW;
      const uMin = isFlatRoof ? -hw : 0;
      const uMax = isFlatRoof ? hw : w;
      const vMin = isFlatRoof ? -hd : 0;
      const vMax = isFlatRoof ? hd : d;
      this.pushQuad(
        p01x, y1, p01z, uMin, vMax,
        p11x, y1, p11z, uMax, vMax,
        p10x, y1, p10z, uMax, vMin,
        p00x, y1, p00z, uMin, vMin,
        0, 1, 0, tr, tg, tb, v1, resolvedTopMeta,
      );
    }
  }

  get vertexCount(): number { return this.pos.length / 3; }

  finish(): CompiledMvtVoxelMesh {
    const vertexCount = this.pos.length / 3;
    const indices = vertexCount <= 65535 ? new Uint16Array(this.idx) : new Uint32Array(this.idx);
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nrm),
      colors: new Float32Array(this.col),
      meta: new Float32Array(this.meta),
      indices,
      vertexCount,
      triangleCount: this.idx.length / 3,
    };
  }
}

class RibbonMeshBuilder {
  private pos: number[] = [];
  private nrm: number[] = [];
  private col: number[] = [];
  private knd: number[] = [];
  private uv: number[] = [];
  private idx: number[] = [];

  private pushQuad(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
    x3: number, y3: number, z3: number,
    nx: number, ny: number, nz: number,
    r: number, g: number, b: number,
    kind: number,
    u0 = 0, v0 = 0,
    u1 = 0, v1 = 0,
    u2 = 0, v2 = 0,
    u3 = 0, v3 = 0,
    halfW = 0,
  ): void {
    const base = this.pos.length / 3;
    this.pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
    this.nrm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.col.push(r, g, b, r, g, b, r, g, b, r, g, b);
    this.knd.push(kind, kind, kind, kind);
    this.uv.push(
      u0, v0, halfW,
      u1, v1, halfW,
      u2, v2, halfW,
      u3, v3, halfW,
    );
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  addSegment(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    halfW: number,
    lonScale: number,
    r: number, g: number, b: number,
    kind = 0,
    viaductDepth = 0,
    along0 = 0,
    along1?: number,
  ): void {
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) return;
    const endAlong = along1 ?? (along0 + len);
    // Perpendicular unit vector in XZ
    const ux = -dz / len;
    const uz = dx / len;
    // Scaled mildly along X for latitude projection consistency.
    const px = ux * halfW * lonScale;
    const pz = uz * halfW;

    // Top deck CCW upward (+Y) quad with exact [acrossM, alongM, halfW] coordinates
    this.pushQuad(
      ax - px, ay, az - pz,
      ax + px, ay, az + pz,
      bx + px, by, bz + pz,
      bx - px, by, bz - pz,
      0, 1, 0,
      r, g, b,
      kind,
      -halfW, along0,
      halfW, along0,
      halfW, endAlong,
      -halfW, endAlong,
      halfW,
    );

    if (viaductDepth > 0.1) {
      const ayB = ay - viaductDepth;
      const byB = by - viaductDepth;
      const [fr, fg, fb] = VIADUCT_FASCIA_RGB;
      // +P outer side fascia (outward normal = +u)
      this.pushQuad(
        ax + px, ayB, az + pz,
        bx + px, byB, bz + pz,
        bx + px, by, bz + pz,
        ax + px, ay, az + pz,
        ux, 0, uz,
        fr, fg, fb,
        2,
        -viaductDepth, along0,
        -viaductDepth, endAlong,
        0, endAlong,
        0, along0,
        halfW,
      );
      // -P outer side fascia (outward normal = -u)
      this.pushQuad(
        bx - px, byB, bz - pz,
        ax - px, ayB, az - pz,
        ax - px, ay, az - pz,
        bx - px, by, bz - pz,
        -ux, 0, -uz,
        fr, fg, fb,
        2,
        -viaductDepth, endAlong,
        -viaductDepth, along0,
        0, along0,
        0, endAlong,
        halfW,
      );
      // Underside deck soffit (downward normal = -Y)
      const [sr, sg, sb] = VIADUCT_SOFFIT_RGB;
      this.pushQuad(
        ax - px, ayB, az - pz,
        bx - px, byB, bz - pz,
        bx + px, byB, bz + pz,
        ax + px, ayB, az + pz,
        0, -1, 0,
        sr, sg, sb,
        2,
        0, along0,
        0, endAlong,
        0, endAlong,
        0, along0,
        halfW,
      );
    }
  }

  /** Emit a vertical axis-aligned concrete viaduct support pier down into terrain. */
  addPier(cx: number, cz: number, yBottom: number, yTop: number, halfW: number, lonScale: number): void {
    if (yTop <= yBottom + 0.35) return;
    const hx = halfW * lonScale;
    const hz = halfW;
    const x0 = cx - hx;
    const x1 = cx + hx;
    const z0 = cz - hz;
    const z1 = cz + hz;
    const [pr, pg, pb] = VIADUCT_PIER_RGB;
    const pierH = yTop - yBottom;
    // +Z
    this.pushQuad(x0, yBottom, z1, x1, yBottom, z1, x1, yTop, z1, x0, yTop, z1, 0, 0, 1, pr, pg, pb, 2, -pierH, 0, -pierH, 0, 0, 0, 0, 0, halfW);
    // -Z
    this.pushQuad(x1, yBottom, z0, x0, yBottom, z0, x0, yTop, z0, x1, yTop, z0, 0, 0, -1, pr, pg, pb, 2, -pierH, 0, -pierH, 0, 0, 0, 0, 0, halfW);
    // +X
    this.pushQuad(x1, yBottom, z1, x1, yBottom, z0, x1, yTop, z0, x1, yTop, z1, 1, 0, 0, pr, pg, pb, 2, -pierH, 0, -pierH, 0, 0, 0, 0, 0, halfW);
    // -X
    this.pushQuad(x0, yBottom, z0, x0, yBottom, z1, x0, yTop, z1, x0, yTop, z0, -1, 0, 0, pr, pg, pb, 2, -pierH, 0, -pierH, 0, 0, 0, 0, 0, halfW);
  }

  finish(): CompiledMvtRibbonMesh {
    const vertexCount = this.pos.length / 3;
    const indices = vertexCount <= 65535 ? new Uint16Array(this.idx) : new Uint32Array(this.idx);
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nrm),
      colors: new Float32Array(this.col),
      kinds: new Float32Array(this.knd),
      uvs: new Float32Array(this.uv),
      indices,
      vertexCount,
      triangleCount: this.idx.length / 3,
    };
  }
}

class WaterMeshBuilder {
  private pos: number[] = [];
  private idx: number[] = [];

  addTriangle(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
  ): void {
    const e1x = x1 - x0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2z = z2 - z0;
    const crossY = e1z * e2x - e1x * e2z;
    if (Math.abs(crossY) < 1e-4) return;
    const base = this.pos.length / 3;
    if (crossY > 0) {
      this.pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
    } else {
      this.pos.push(x0, y0, z0, x2, y2, z2, x1, y1, z1);
    }
    this.idx.push(base, base + 1, base + 2);
  }

  finish(): CompiledMvtWaterMesh {
    const vertexCount = this.pos.length / 3;
    const indices = vertexCount <= 65535 ? new Uint16Array(this.idx) : new Uint32Array(this.idx);
    return {
      positions: new Float32Array(this.pos),
      indices,
      vertexCount,
      triangleCount: this.idx.length / 3,
    };
  }
}

/* ---------- 2D Polygon Helpers ---------- */

function openRing2D(ring: readonly Point[]): Point[] {
  if (ring.length < 2) return ring.slice();
  const a = ring[0];
  const b = ring[ring.length - 1];
  return a[0] === b[0] && a[1] === b[1] ? ring.slice(0, -1) : ring.slice();
}

function ringArea2D(ring: readonly Point[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % ring.length];
    sum += x0 * y1 - y0 * x1;
  }
  return Math.abs(sum) * 0.5;
}

function pointInRing2D(px: number, py: number, ring: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygon2D(px: number, py: number, rings: readonly (readonly Point[])[]): boolean {
  if (!rings.length || !pointInRing2D(px, py, rings[0])) return false;
  for (let k = 1; k < rings.length; k++) {
    if (pointInRing2D(px, py, rings[k])) return false;
  }
  return true;
}

function clipSegmentToUnitBox(
  ax: number, ay: number,
  bx: number, by: number,
): [number, number, number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !clip(-dx, ax) ||
    !clip(dx, 1 - ax) ||
    !clip(-dy, ay) ||
    !clip(dy, 1 - ay)
  ) {
    return null;
  }
  if (t0 >= t1) return null;
  return [ax + dx * t0, ay + dy * t0, ax + dx * t1, ay + dy * t1];
}

/** Sutherland-Hodgman clip of a 2D polygon ring against the unit tile square `[0, 1] x [0, 1]`. */
function clipPolygonToUnitBox(ring: readonly Point[]): Point[] {
  let pts: Point[] = ring.slice();
  if (pts.length < 3) return [];

  const clipEdge = (
    input: readonly Point[],
    inside: (p: Point) => boolean,
    intersect: (a: Point, b: Point) => Point,
  ): Point[] => {
    const out: Point[] = [];
    const n = input.length;
    if (n < 3) return out;
    let prev = input[n - 1];
    let prevIn = inside(prev);
    for (let i = 0; i < n; i++) {
      const curr = input[i];
      const currIn = inside(curr);
      if (currIn) {
        if (!prevIn) out.push(intersect(prev, curr));
        out.push(curr);
      } else if (prevIn) {
        out.push(intersect(prev, curr));
      }
      prev = curr;
      prevIn = currIn;
    }
    return out;
  };

  // x >= 0
  pts = clipEdge(
    pts,
    (p) => p[0] >= 0,
    (a, b) => {
      const t = (0 - a[0]) / (b[0] - a[0] || 1e-12);
      return [0, a[1] + (b[1] - a[1]) * t];
    },
  );
  if (pts.length < 3) return [];
  // x <= 1
  pts = clipEdge(
    pts,
    (p) => p[0] <= 1,
    (a, b) => {
      const t = (1 - a[0]) / (b[0] - a[0] || 1e-12);
      return [1, a[1] + (b[1] - a[1]) * t];
    },
  );
  if (pts.length < 3) return [];
  // y >= 0
  pts = clipEdge(
    pts,
    (p) => p[1] >= 0,
    (a, b) => {
      const t = (0 - a[1]) / (b[1] - a[1] || 1e-12);
      return [a[0] + (b[0] - a[0]) * t, 0];
    },
  );
  if (pts.length < 3) return [];
  // y <= 1
  pts = clipEdge(
    pts,
    (p) => p[1] <= 1,
    (a, b) => {
      const t = (1 - a[1]) / (b[1] - a[1] || 1e-12);
      return [a[0] + (b[0] - a[0]) * t, 1];
    },
  );
  return pts.length >= 3 ? pts : [];
}

function parseRoadWidth(props: Record<string, unknown>): number {
  const raw = props.rnkWidth ?? props.vt_rnkwidth;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const widths = [2.8, 4.5, 8.5, 15.0, 22.0];
    return widths[clamp(Math.round(raw), 0, 4)];
  }
  const label = String(raw ?? '');
  if (label.includes('19.5m')) return 22.0;
  if (label.startsWith('13m')) return 15.0;
  if (label.startsWith('5.5m')) return 8.5;
  if (label.startsWith('3m-')) return 4.5;
  if (label === '4') return 22.0;
  if (label === '3') return 15.0;
  if (label === '2') return 8.5;
  if (label === '1') return 4.5;
  return 2.8;
}

function isHiddenRoad(code: number, props: Record<string, unknown>): boolean {
  if (code === 2704 || code === 2714 || code === 2724 || code === 2734) return true;
  const state = String(props.state ?? props.vt_rdstate ?? '');
  return /トンネル|地下|計画/.test(state);
}

function isHiddenRail(layerName: string, code: number, props: Record<string, unknown>): boolean {
  if (code >= 2820 && code < 2830) return true; // cableway/ropeway
  const rtCode = String(props.rtCode ?? props.vt_rtcode ?? '');
  if (rtCode === '索道') return true;
  if (layerName === 'RailTrCL') {
    const form = code % 10;
    if (form === 2 || form === 4) return true;
  }
  const rs = props.railState ?? props.vt_railstate;
  if (typeof rs === 'number' && (rs === 2 || rs === 3)) return true;
  const stateStr = String(rs ?? '');
  if (stateStr === '2' || stateStr === '3') return true;
  return /地下|トンネル|遮蔽|未供用/.test(stateStr);
}

function isElevatedRail(layerName: string, code: number, props: Record<string, unknown>): boolean {
  if (layerName === 'RailTrCL' && code % 10 === 3) return true;
  const rs = props.railState ?? props.vt_railstate;
  if (rs === 1 || rs === '1') return true;
  return /橋|高架/.test(String(rs ?? ''));
}

function emitBuildingGeometry(
  builder: VoxelBuildingMeshBuilder,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  baseY: number,
  skirtY: number,
  h: number,
  ftCode: number,
  seed: number,
  lat = 35.5,
): void {
  const w = x1 - x0;
  const d = z1 - z0;
  const s1 = deterministicHash01(Math.round(seed * 1e6), 17, ftCode);
  const s2 = deterministicHash01(Math.round(seed * 1e6), 53, ftCode);
  const s3 = deterministicHash01(Math.round(seed * 1e6), 97, ftCode);
  const clampedSeed = clamp(seed, 0.01, 0.99);
  const roofRgb = PALETTE_FLAT_ROOF[Math.floor(s3 * PALETTE_FLAT_ROOF.length) % PALETTE_FLAT_ROOF.length];

  if (ftCode === 3111) {
    // Light / shed utility structure (archKind = 3, no windows)
    const wall = PALETTE_SHED_WALLS[Math.floor(s1 * PALETTE_SHED_WALLS.length) % PALETTE_SHED_WALLS.length];
    const tone = 0.92 + 0.16 * s2;
    const rgb: RGB3 = [wall[0] * tone, wall[1] * tone, wall[2] * tone];
    builder.emitAxisBox(x0, x1, skirtY, baseY + h, z0, z1, baseY, h, rgb, 3 + clampedSeed, roofRgb, -2.0);
    return;
  }

  if (ftCode === 3103 || ftCode === 3113) {
    // High-rise tower (archKind = 2)
    // High-rise seeds below .58 denote curtain walls in both facade LODs.
    const finish = Math.floor(s1 * GLASS_WALLS.length);
    const wall = PALETTE_HIGH_WALLS[finish + (clampedSeed < .58 ? 0 : GLASS_WALLS.length)];
    const tone = 0.92 + 0.16 * s2;
    const rgb: RGB3 = [wall[0] * tone, wall[1] * tone, wall[2] * tone];
    const wallMetaW = 2 + clampedSeed;

    if (h >= 55 && Math.min(w, d) >= 15) {
      // Stepped upper setback crown for realistic Japanese skyscraper profiles
      const lowerH = h * 0.78;
      const upperTop = baseY + h;
      builder.emitAxisBox(x0, x1, skirtY, baseY + lowerH, z0, z1, baseY, lowerH, rgb, wallMetaW, roofRgb, encodeFlatRoofMeta(w, d, false));
      const ix = w * 0.09;
      const iz = d * 0.09;
      const ux0 = x0 + ix;
      const ux1 = x1 - ix;
      const uz0 = z0 + iz;
      const uz1 = z1 - iz;
      const uw = ux1 - ux0;
      const ud = uz1 - uz0;
      const hasHelipad = h >= 50 && uw >= 12 && ud >= 12;
      const crownRgb: RGB3 = [rgb[0] * 1.06, rgb[1] * 1.06, rgb[2] * 1.08];
      builder.emitAxisBox(ux0, ux1, baseY + lowerH, upperTop, uz0, uz1, baseY, h, crownRgb, wallMetaW, roofRgb, encodeFlatRoofMeta(uw, ud, hasHelipad));
      if (hasHelipad) {
        // Place elevator bulkhead neatly in one corner so the central rescue helipad stays 100% unobstructed
        const pw = clamp(uw * 0.21, 2.2, 7.0);
        const pd = clamp(ud * 0.21, 2.2, 7.0);
        const ph = 2.4 + s3 * 1.9;
        const padX = Math.max(0.75, uw * 0.06);
        const padZ = Math.max(0.75, ud * 0.06);
        const flipX = s1 > 0.5;
        const flipZ = s2 > 0.5;
        const px0 = flipX ? ux1 - padX - pw : ux0 + padX;
        const pz0 = flipZ ? uz1 - padZ - pd : uz0 + padZ;
        builder.emitAxisBox(px0, px0 + pw, upperTop, upperTop + ph, pz0, pz0 + pd, baseY, h, PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0);
        // Compact secondary HVAC cooling-tower unit in diagonally opposite corner on larger crown decks
        if (uw * ud >= 200) {
          const hw = clamp(uw * 0.16, 1.8, 4.6);
          const hd = clamp(ud * 0.15, 1.6, 4.0);
          const hh = 1.4 + s2 * 1.1;
          const hx0 = flipX ? ux0 + padX : ux1 - padX - hw;
          const hz0 = flipZ ? uz0 + padZ : uz1 - padZ - hd;
          builder.emitAxisBox(hx0, hx0 + hw, upperTop, upperTop + hh, hz0, hz0 + hd, baseY, h, PALETTE_HVAC, -3.0, PALETTE_HVAC, -3.0);
        }
      } else if (uw >= 8 && ud >= 8) {
        const pw = clamp(uw * 0.34, 2.5, 9);
        const pd = clamp(ud * 0.34, 2.5, 9);
        const ph = 2.5 + s3 * 2.0;
        const cx = (ux0 + ux1) * 0.5;
        const cz = (uz0 + uz1) * 0.5;
        builder.emitAxisBox(cx - pw * 0.5, cx + pw * 0.5, upperTop, upperTop + ph, cz - pd * 0.5, cz + pd * 0.5, baseY, h, PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0);
      }
    } else {
      const hasHelipad = h >= 50 && w >= 12 && d >= 12;
      builder.emitAxisBox(x0, x1, skirtY, baseY + h, z0, z1, baseY, h, rgb, wallMetaW, roofRgb, encodeFlatRoofMeta(w, d, hasHelipad));
      if (hasHelipad) {
        const pw = clamp(w * 0.21, 2.2, 6.5);
        const pd = clamp(d * 0.21, 2.2, 6.5);
        const ph = 2.1 + s3 * 1.8;
        const padX = Math.max(0.75, w * 0.06);
        const padZ = Math.max(0.75, d * 0.06);
        const flipX = s1 > 0.5;
        const flipZ = s2 > 0.5;
        const px0 = flipX ? x1 - padX - pw : x0 + padX;
        const pz0 = flipZ ? z1 - padZ - pd : z0 + padZ;
        builder.emitAxisBox(px0, px0 + pw, baseY + h, baseY + h + ph, pz0, pz0 + pd, baseY, h, PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0);
        if (w * d >= 180) {
          const hw = clamp(w * 0.16, 1.8, 4.4);
          const hd = clamp(d * 0.15, 1.5, 3.8);
          const hh = 1.3 + s2 * 1.0;
          const hx0 = flipX ? x0 + padX : x1 - padX - hw;
          const hz0 = flipZ ? z0 + padZ : z1 - padZ - hd;
          builder.emitAxisBox(hx0, hx0 + hw, baseY + h, baseY + h + hh, hz0, hz0 + hd, baseY, h, PALETTE_HVAC, -3.0, PALETTE_HVAC, -3.0);
        }
      } else if (Math.min(w, d) >= 8) {
        const pw = clamp(w * 0.30, 2.2, 7.2);
        const pd = clamp(d * 0.30, 2.2, 7.2);
        const ph = 2.0 + s3 * 1.8;
        const dirX = s1 > 0.5 ? 1 : -1;
        const dirZ = s2 > 0.5 ? 1 : -1;
        const maxOffX = Math.max(0, (w - pw) * 0.5 - 0.9);
        const maxOffZ = Math.max(0, (d - pd) * 0.5 - 0.9);
        const pcx = (x0 + x1) * 0.5 + dirX * maxOffX * 0.45;
        const pcz = (z0 + z1) * 0.5 + dirZ * maxOffZ * 0.45;
        builder.emitAxisBox(pcx - pw * 0.5, pcx + pw * 0.5, baseY + h, baseY + h + ph, pcz - pd * 0.5, pcz + pd * 0.5, baseY, h, PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0);
        if (w * d >= 130) {
          const hw = clamp(w * 0.18, 1.5, 3.4);
          const hd = clamp(d * 0.16, 1.3, 2.8);
          const hh = 1.15 + s1 * 0.8;
          const hcx = (x0 + x1) * 0.5 - dirX * Math.max(0, (w - hw) * 0.5 - 0.9) * 0.62;
          const hcz = (z0 + z1) * 0.5 - dirZ * Math.max(0, (d - hd) * 0.5 - 0.9) * 0.62;
          builder.emitAxisBox(hcx - hw * 0.5, hcx + hw * 0.5, baseY + h, baseY + h + hh, hcz - hd * 0.5, hcz + hd * 0.5, baseY, h, PALETTE_HVAC, -3.0, PALETTE_HVAC, -3.0);
        }
      }
    }
    return;
  }

  if (ftCode === 3102 || ftCode === 3112) {
    // Mid-rise solid concrete/apartment/office building (archKind = 1)
    const wall = PALETTE_MID_WALLS[Math.floor(s1 * PALETTE_MID_WALLS.length) % PALETTE_MID_WALLS.length];
    const tone = 0.92 + 0.16 * s2;
    const rgb: RGB3 = [wall[0] * tone, wall[1] * tone, wall[2] * tone];
    const wallMetaW = 1 + clampedSeed;
    builder.emitAxisBox(x0, x1, skirtY, baseY + h, z0, z1, baseY, h, rgb, wallMetaW, roofRgb, encodeFlatRoofMeta(w, d, false));
    // Rooftop stair-head penthouse & compact HVAC/cooling-tower equipment on flat-roof mid-rises (lean: <= 2 boxes)
    const areaM2 = w * d;
    if (h >= 12 && areaM2 >= 110 && Math.min(w, d) >= 6.5) {
      const dirX = s1 >= 0.5 ? 1 : -1;
      const dirZ = s3 >= 0.5 ? 1 : -1;
      if (h >= 15 && Math.min(w, d) >= 7.5 && s3 > 0.3) {
        const pw = clamp(w * 0.28, 2.0, 6.2);
        const pd = clamp(d * 0.28, 2.0, 6.2);
        const ph = 1.6 + s2 * 1.4;
        const maxOffX = Math.max(0, (w - pw) * 0.5 - 0.85);
        const maxOffZ = Math.max(0, (d - pd) * 0.5 - 0.85);
        const cx = (x0 + x1) * 0.5 + dirX * maxOffX * 0.52;
        const cz = (z0 + z1) * 0.5 + dirZ * maxOffZ * 0.52;
        builder.emitAxisBox(cx - pw * 0.5, cx + pw * 0.5, baseY + h, baseY + h + ph, cz - pd * 0.5, cz + pd * 0.5, baseY, h, PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0);
        if (areaM2 >= 150) {
          const hw = clamp(w * 0.18, 1.5, 3.4);
          const hd = clamp(d * 0.16, 1.3, 2.6);
          const hh = 1.0 + s1 * 0.7;
          const hx = (x0 + x1) * 0.5 - dirX * Math.max(0, (w - hw) * 0.5 - 0.85) * 0.62;
          const hz = (z0 + z1) * 0.5 - dirZ * Math.max(0, (d - hd) * 0.5 - 0.85) * 0.62;
          builder.emitAxisBox(hx - hw * 0.5, hx + hw * 0.5, baseY + h, baseY + h + hh, hz - hd * 0.5, hz + hd * 0.5, baseY, h, PALETTE_HVAC, -3.0, PALETTE_HVAC, -3.0);
        }
      } else {
        const pw = clamp(w * 0.22, 1.8, 4.0);
        const pd = clamp(d * 0.20, 1.5, 3.4);
        const ph = 1.2 + s2 * 1.1;
        const maxOffX = Math.max(0, (w - pw) * 0.5 - 0.8);
        const maxOffZ = Math.max(0, (d - pd) * 0.5 - 0.8);
        const cx = (x0 + x1) * 0.5 + dirX * maxOffX * 0.48;
        const cz = (z0 + z1) * 0.5 + dirZ * maxOffZ * 0.48;
        const boxRgb = s2 > 0.5 ? PALETTE_PENTHOUSE : PALETTE_HVAC;
        builder.emitAxisBox(cx - pw * 0.5, cx + pw * 0.5, baseY + h, baseY + h + ph, cz - pd * 0.5, cz + pd * 0.5, baseY, h, boxRgb, -3.0, boxRgb, -3.0);
        if (areaM2 >= 240 && s1 > 0.45) {
          const hw = clamp(w * 0.15, 1.5, 2.6);
          const hd = clamp(d * 0.14, 1.2, 2.0);
          const hh = 0.9 + s3 * 0.5;
          const hx = (x0 + x1) * 0.5 - dirX * Math.max(0, (w - hw) * 0.5 - 0.8) * 0.62;
          const hz = (z0 + z1) * 0.5 - dirZ * Math.max(0, (d - hd) * 0.5 - 0.8) * 0.62;
          builder.emitAxisBox(hx - hw * 0.5, hx + hw * 0.5, baseY + h, baseY + h + hh, hz - hd * 0.5, hz + hd * 0.5, baseY, h, PALETTE_HVAC, -3.0, PALETTE_HVAC, -3.0);
        }
      }
    }
    return;
  }

  // Ordinary Japanese house (3101): latitude-aware regional walls & roof architecture!
  const isOkinawa = lat < 29.0;
  const isHokkaido = lat > 41.0;

  const wallPalette = isOkinawa ? PALETTE_OKINAWA_WALLS : PALETTE_HOUSE_WALLS;
  const wall = wallPalette[Math.floor(s1 * wallPalette.length) % wallPalette.length];
  const tone = 0.93 + 0.14 * s2;
  const wallRgb: RGB3 = [wall[0] * tone, wall[1] * tone, wall[2] * tone];
  const wallMetaW = 0 + clampedSeed;

  // Okinawa (< 29°N): mostly bright white concrete flat roofs (~78%) + occasional Ryukyu red terracotta tiles (~22%)
  if (isOkinawa && s3 >= 0.22) {
    const flatRoof =
      PALETTE_OKINAWA_FLAT_ROOF[
        Math.floor(s2 * PALETTE_OKINAWA_FLAT_ROOF.length) % PALETTE_OKINAWA_FLAT_ROOF.length
      ];
    const roofTone = 0.96 + 0.08 * s1;
    const roofRgb: RGB3 = [flatRoof[0] * roofTone, flatRoof[1] * roofTone, flatRoof[2] * roofTone];
    const parapetH = Math.min(0.55, h * 0.08);
    builder.emitAxisBox(x0, x1, skirtY, baseY + h - parapetH, z0, z1, baseY, h, wallRgb, wallMetaW, null, -2.0);
    // Crisp concrete slab parapet cap
    const capRgb: RGB3 = [
      Math.min(0.74, wallRgb[0] * 1.04),
      Math.min(0.74, wallRgb[1] * 1.04),
      Math.min(0.72, wallRgb[2] * 1.04),
    ];
    builder.emitAxisBox(
      x0 - 0.12, x1 + 0.12,
      baseY + h - parapetH, baseY + h,
      z0 - 0.12, z1 + 0.12,
      baseY, h,
      capRgb, -2.0,
      roofRgb, -2.0,
    );
    return;
  }

  const roofPalette = isOkinawa
    ? PALETTE_OKINAWA_AKAGAWARA
    : isHokkaido
      ? PALETTE_HOKKAIDO_ROOF
      : PALETTE_KAWARA_ROOF;
  const ridgeRgb = isOkinawa
    ? PALETTE_OKINAWA_RIDGE
    : isHokkaido
      ? PALETTE_HOKKAIDO_RIDGE
      : PALETTE_KAWARA_RIDGE;
  const roofBase = roofPalette[Math.floor(s3 * roofPalette.length) % roofPalette.length];

  // Hokkaido snow-shedding metal roofs sit slightly steeper (eave at 70% height, 4 steps)
  const eaveH = isHokkaido ? h * 0.70 : h * 0.76;
  const roofH = Math.max(0.8, h - eaveH);
  const eaveY = baseY + eaveH;

  // Main wall block up to eave (top covered by roof)
  builder.emitAxisBox(x0, x1, skirtY, eaveY, z0, z1, baseY, eaveH, wallRgb, wallMetaW, null, -1.0);

  // Strictly orthogonal stepped roof (ridge along longer axis, zero sloped triangles!)
  const STEPS = isHokkaido ? 4 : 3;
  const ohX = Math.min(0.35, w * 0.06);
  const ohZ = Math.min(0.35, d * 0.06);
  const ridgeAlongX = w >= d;
  const stepH = roofH / STEPS;

  for (let k = 0; k < STEPS; k++) {
    const frac = k / STEPS;
    const y0 = eaveY + k * stepH;
    const y1 = eaveY + (k + 1) * stepH;
    const shrinkMajor = frac * (isHokkaido ? 0.10 : 0.14);
    const shrinkMinor = frac * (isHokkaido ? 0.37 : 0.34);
    const rx0 = (x0 - ohX) + (w + ohX * 2) * (ridgeAlongX ? shrinkMajor : shrinkMinor);
    const rx1 = (x1 + ohX) - (w + ohX * 2) * (ridgeAlongX ? shrinkMajor : shrinkMinor);
    const rz0 = (z0 - ohZ) + (d + ohZ * 2) * (ridgeAlongX ? shrinkMinor : shrinkMajor);
    const rz1 = (z1 + ohZ) - (d + ohZ * 2) * (ridgeAlongX ? shrinkMinor : shrinkMajor);
    const courseShade = k % 2 === 0 ? 1.04 : 0.95;
    const stepRgb: RGB3 = [roofBase[0] * courseShade, roofBase[1] * courseShade, roofBase[2] * courseShade];
    builder.emitAxisBox(rx0, rx1, y0, y1, rz0, rz1, baseY, eaveH, stepRgb, -1.0, stepRgb, -1.0);
  }

  // Ridge cap block (棟瓦 / metal ridge flashing)
  const capH = Math.min(0.32, stepH * 0.45);
  if (ridgeAlongX) {
    const cz = (z0 + z1) * 0.5;
    const halfCapZ = Math.max(0.22, d * 0.07);
    const rx0 = x0 + w * 0.12;
    const rx1 = x1 - w * 0.12;
    builder.emitAxisBox(rx0, rx1, baseY + h, baseY + h + capH, cz - halfCapZ, cz + halfCapZ, baseY, eaveH, ridgeRgb, -1.0, ridgeRgb, -1.0);
  } else {
    const cx = (x0 + x1) * 0.5;
    const halfCapX = Math.max(0.22, w * 0.07);
    const rz0 = z0 + d * 0.12;
    const rz1 = z1 - d * 0.12;
    builder.emitAxisBox(cx - halfCapX, cx + halfCapX, baseY + h, baseY + h + capH, rz0, rz1, baseY, eaveH, ridgeRgb, -1.0, ridgeRgb, -1.0);
  }
}

export interface CompileMvtOptions {
  /** Optional list of nearby surveyed skyline towers to avoid Z-fighting generic MVT boxes inside them. */
  skylineTowers?: readonly SkylineTower[];
  /** Optional building exclusion callback in global metric coordinates `(wx, wz)`. */
  isExcluded?: ExclusionMatcher;
  /** Optional tighter road/traffic exclusion callback (defaults to `isExcluded` when omitted). */
  isRoadExcluded?: ExclusionMatcher;
}

/**
 * Parse a GSI `experimental_bvmap` (or `optimal_bvmap`) z16 PBF vector tile and compile:
 *  1. One merged Option-B strictly-orthogonal voxel building mesh (tile-local coords, subterranean 3 m skirts).
 *  2. One merged flat road/railway ribbon mesh hugging the supplied `(N+1)x(N+1)` elevation grid.
 *  3. Compact global-metric collider AABBs (`6` floats/building: `[wx, wz, hw, hd, baseY, topY]`).
 */
export function compileMvtVoxelTile(
  pbfBytes: Uint8Array,
  x: number,
  y: number,
  zoom: number,
  elevations: ElevationGrid,
  cbds: readonly SkylineCbd[],
  options: CompileMvtOptions = {},
): CompiledMvtVoxelTile {
  const info = tileBoundsInfo(x, y, zoom);
  const buildingBuilder = new VoxelBuildingMeshBuilder();
  const ribbonBuilder = new RibbonMeshBuilder();
  const waterBuilder = new WaterMeshBuilder();
  const roadPathPoints: number[] = [];
  const roadPathSpans: number[] = [];
  let roadPathCount = 0;
  const colliderList: number[] = [];
  let buildingCount = 0;
  const buildingEnds: number[] = [];

  const emptyResult = (): CompiledMvtVoxelTile => ({
    x,
    y,
    zoom,
    centerWx: info.centerWx,
    centerWz: info.centerWz,
    buildingCount: 0,
    buildings: buildingBuilder.finish(),
    ribbons: ribbonBuilder.finish(),
    water: waterBuilder.finish(),
    roadPaths: { points: new Float32Array(0), spans: new Float32Array(0), pathCount: 0 },
    colliders: new Float32Array(0),
  });

  if (!pbfBytes || pbfBytes.byteLength === 0) {
    return emptyResult();
  }

  let tile: VectorTile;
  try {
    tile = new VectorTile(new Pbf(pbfBytes));
  } catch {
    return emptyResult();
  }
  const lonSpan = info.east - info.west;
  const latSpan = info.north - info.south;
  const tileHalfX = lonSpan * M_PER_DEG_LON * 0.5 + 32;
  const tileHalfZ = latSpan * M_PER_DEG_LAT * 0.5 + 32;
  const activeBuildingExcluded =
    options.isExcluded &&
    (!options.isExcluded.overlapsBox ||
      options.isExcluded.overlapsBox(info.centerWx, info.centerWz, tileHalfX, tileHalfZ))
      ? options.isExcluded
      : null;
  const rawRoadExcluded = options.isRoadExcluded ?? options.isExcluded;
  const activeRoadExcluded =
    rawRoadExcluded &&
    (!rawRoadExcluded.overlapsBox ||
      rawRoadExcluded.overlapsBox(info.centerWx, info.centerWz, tileHalfX, tileHalfZ))
      ? rawRoadExcluded
      : null;

  // Pre-filter nearby skyline towers to this tile + 120 m margin so checks are O(1)
  const nearTowers: { wx: number; wz: number; rSq: number }[] = [];
  if (options.skylineTowers && options.skylineTowers.length > 0) {
    for (let i = 0; i < options.skylineTowers.length; i++) {
      const t = options.skylineTowers[i];
      if (Math.abs(t.lat - info.centerLat) > 0.01 || Math.abs(t.lon - info.centerLon) > 0.015) continue;
      const lp = toLocal(t.lat, t.lon);
      const r = Math.max(t.w, t.d) * 0.58 + 4;
      nearTowers.push({ wx: lp.x, wz: lp.z, rSq: r * r });
    }
  }

  const groundAtLonLat = (lon: number, lat: number): number => {
    const u = (lon - info.west) / lonSpan;
    const v = (lat - info.south) / latSpan;
    return sampleElevationGrid(elevations, u, v);
  };

  const groundAtLocal = (lx: number, lz: number): number => {
    const lon = info.centerLon + lx / M_PER_DEG_LON;
    const lat = info.centerLat - lz / M_PER_DEG_LAT;
    return groundAtLonLat(lon, lat);
  };

  // --- 1. Buildings: support both GSI experimental_bvmap (`building` + `ftCode`) and optimal_bvmap (`BldA` + `vt_code`) ---
  const bldLayers = [tile.layers.building, tile.layers.BldA].filter(
    (l): l is NonNullable<typeof l> => Boolean(l),
  );

  for (const layer of bldLayers) {
    for (let i = 0; i < layer.length; i++) {
      const f: VectorTileFeature = layer.feature(i);
      const props = f.properties as Record<string, unknown>;
      const ftCode = Number(props.ftCode ?? props.vt_code ?? 3101);
      const ext = f.extent || 4096;

      let groups: ReturnType<typeof classifyRings>;
      try {
        groups = classifyRings(f.loadGeometry());
      } catch {
        continue;
      }

      for (let g = 0; g < groups.length; g++) {
        const polyGroup = groups[g];
        if (!polyGroup.length) continue;

        const geoRings: Point[][] = [];
        const localRings: Point[][] = [];
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;

        for (let rIdx = 0; rIdx < polyGroup.length; rIdx++) {
          const rawRing = polyGroup[rIdx];
          if (rawRing.length < 3) continue;
          const gRing: Point[] = [];
          const lRing: Point[] = [];
          for (let k = 0; k < rawRing.length; k++) {
            const pt = rawRing[k];
            const [lon, lat] = lonLat(x + pt.x / ext, y + pt.y / ext, zoom);
            const lx = (lon - info.centerLon) * M_PER_DEG_LON;
            const lz = -(lat - info.centerLat) * M_PER_DEG_LAT;
            gRing.push([lon, lat]);
            lRing.push([lx, lz]);
            if (rIdx === 0) {
              if (lon < minLon) minLon = lon;
              if (lon > maxLon) maxLon = lon;
              if (lat < minLat) minLat = lat;
              if (lat > maxLat) maxLat = lat;
              if (lx < minX) minX = lx;
              if (lx > maxX) maxX = lx;
              if (lz < minZ) minZ = lz;
              if (lz > maxZ) maxZ = lz;
            }
          }
          const openG = openRing2D(gRing);
          const openL = openRing2D(lRing);
          if (openL.length >= 3) {
            geoRings.push(openG);
            localRings.push(openL);
          }
        }

        if (!localRings.length) continue;

        const midLon = (minLon + maxLon) * 0.5;
        const midLat = (minLat + maxLat) * 0.5;
        // Deduplicate tile-straddling footprints strictly by tile ownership
        if (midLon < info.west || midLon >= info.east || midLat <= info.south || midLat > info.north) {
          continue;
        }

        const localW = maxX - minX;
        const localD = maxZ - minZ;
        if (localW < 2.2 || localD < 2.2) continue;

        const localArea = ringArea2D(localRings[0]);
        const trueAreaM2 = localArea / Math.max(0.25, info.lonScale);
        if (trueAreaM2 < 9) continue;

        const localCx = (minX + maxX) * 0.5;
        const localCz = (minZ + maxZ) * 0.5;
        const globalWx = info.centerWx + localCx;
        const globalWz = info.centerWz + localCz;

        if (activeBuildingExcluded && activeBuildingExcluded(globalWx, globalWz)) continue;

        // Avoid Z-fighting generic MVT boxes inside surveyed skyline skyscrapers
        let overlapsSkyline = false;
        for (let t = 0; t < nearTowers.length; t++) {
          const nt = nearTowers[t];
          const ddx = globalWx - nt.wx;
          const ddz = globalWz - nt.wz;
          if (ddx * ddx + ddz * ddz < nt.rSq) {
            overlapsSkyline = true;
            break;
          }
        }
        if (overlapsSkyline) continue;

        const hash01 = deterministicHash01(
          Math.round(midLon * 1e6),
          Math.round(midLat * 1e6),
          ftCode,
        );
        const h = inferBuildingHeight(ftCode, trueAreaM2, midLat, midLon, cbds, hash01);

        // Sample ground across center + 4 corners with slope-adaptive foundation skirt
        // (3.0 m on flat ground, smoothly extending up to 14.0 m on steep hillsides so corners never float)
        const gC = groundAtLocal(localCx, localCz);
        const g00 = groundAtLocal(minX, minZ);
        const g10 = groundAtLocal(maxX, minZ);
        const g01 = groundAtLocal(minX, maxZ);
        const g11 = groundAtLocal(maxX, maxZ);
        const minCornerGround = Math.min(gC, g00, g10, g01, g11);
        const maxCornerGround = Math.max(gC, g00, g10, g01, g11);
        const slopeExtra = Math.min(11.0, Math.max(0, (maxCornerGround - minCornerGround) * 0.9));
        const skirtDepth = SUBTERRANEAN_SKIRT_M + slopeExtra;
        const baseY = gC;
        const skirtY = minCornerGround - skirtDepth;

        const aabbArea = localW * localD;
        const fillRatio = clamp(localArea / Math.max(1e-3, aabbArea), 0, 1);

        if (fillRatio < 0.68 && Math.max(localW, localD) >= 14) {
          // Decompose large L/U-shaped or diagonal complexes into axis-aligned orthogonal sub-blocks
          const cols = localW >= 32 ? 3 : 2;
          const rows = localD >= 32 ? 3 : 2;
          const cellW = localW / cols;
          const cellD = localD / rows;
          let emittedAny = false;
          let bMinX = Infinity;
          let bMaxX = -Infinity;
          let bMinZ = Infinity;
          let bMaxZ = -Infinity;

          for (let r = 0; r < rows; r++) {
            const cz = minZ + (r + 0.5) * cellD;
            let runStart = -1;
            for (let c = 0; c <= cols; c++) {
              const inside = c < cols && pointInPolygon2D(minX + (c + 0.5) * cellW, cz, localRings);
              if (inside && runStart < 0) {
                runStart = c;
              } else if (!inside && runStart >= 0) {
                const bx0 = minX + runStart * cellW;
                const bx1 = minX + c * cellW;
                const bz0 = minZ + r * cellD;
                const bz1 = minZ + (r + 1) * cellD;
                emitBuildingGeometry(buildingBuilder, bx0, bx1, bz0, bz1, baseY, skirtY, h, ftCode, hash01, midLat);
                emittedAny = true;
                if (bx0 < bMinX) bMinX = bx0;
                if (bx1 > bMaxX) bMaxX = bx1;
                if (bz0 < bMinZ) bMinZ = bz0;
                if (bz1 > bMaxZ) bMaxZ = bz1;
                runStart = -1;
              }
            }
          }

          if (!emittedAny) {
            // Fallback: compact area-matched orthogonal box centered on footprint
            const shrink = Math.sqrt(clamp(fillRatio, 0.55, 1.0));
            const hw = localW * 0.5 * shrink;
            const hd = localD * 0.5 * shrink;
            emitBuildingGeometry(
              buildingBuilder,
              localCx - hw, localCx + hw,
              localCz - hd, localCz + hd,
              baseY, skirtY, h, ftCode, hash01, midLat,
            );
            colliderList.push(globalWx, globalWz, hw, hd, skirtY, baseY + h);
          } else {
            const cx = (bMinX + bMaxX) * 0.5;
            const cz = (bMinZ + bMaxZ) * 0.5;
            colliderList.push(
              info.centerWx + cx,
              info.centerWz + cz,
              (bMaxX - bMinX) * 0.5,
              (bMaxZ - bMinZ) * 0.5,
              skirtY,
              baseY + h,
            );
          }
        } else {
          // Compact rectangular / house footprint: area-matched orthogonal voxel box
          const shrink = Math.sqrt(clamp(fillRatio, 0.74, 1.0));
          const hw = Math.max(1.1, localW * 0.5 * shrink);
          const hd = Math.max(1.1, localD * 0.5 * shrink);
          emitBuildingGeometry(
            buildingBuilder,
            localCx - hw, localCx + hw,
            localCz - hd, localCz + hd,
            baseY, skirtY, h, ftCode, hash01, midLat,
          );
          colliderList.push(globalWx, globalWz, hw, hd, skirtY, baseY + h);
        }
        buildingCount++;
        buildingEnds.push(buildingBuilder.vertexCount);
      }
    }
  }

  // --- 2. Roads & Railways: separate road/rail kinds + viaduct fascia & piers + major road polylines ---
  const MAX_ROAD_PATHS_PER_TILE = 64;
  const MAX_ROAD_PATH_POINTS = 512;
  const VIADUCT_PIER_STEP_M = 28;

  const emitPolyline = (
    line: readonly { x: number; y: number }[],
    ext: number,
    halfW: number,
    liftM: number,
    rgb: RGB3,
    kind: number, // 0 = road, 1 = rail
    recordTrafficMeta?: { widthM: number; flags: number },
  ) => {
    const isViaduct = liftM > 1.5;
    const viaductDepth = isViaduct ? Math.min(1.4, Math.max(0.85, liftM * 0.28)) : 0;
    const pierHalfW = clamp(halfW * 0.24, 0.55, 1.25);
    const twinPierOffset = halfW >= 5.5 ? halfW * 0.52 : 0;
    let pierDistAcc = VIADUCT_PIER_STEP_M * 0.45;
    let alongAcc = 0;

    // Optional compact sampled polyline buffer for living traffic (only major roads)
    const shouldRecord =
      Boolean(recordTrafficMeta) &&
      roadPathCount < MAX_ROAD_PATHS_PER_TILE &&
      roadPathPoints.length / 3 < MAX_ROAD_PATH_POINTS - 2;
    let curPathPts: number[] | null = shouldRecord ? [] : null;
    let curPathLen = 0;

    const flushTrafficRun = () => {
      if (!curPathPts || !recordTrafficMeta) return;
      const ptCount = curPathPts.length / 3;
      if (
        ptCount >= 2 &&
        curPathLen >= 35 &&
        roadPathCount < MAX_ROAD_PATHS_PER_TILE &&
        roadPathPoints.length / 3 + ptCount <= MAX_ROAD_PATH_POINTS
      ) {
        const ptOffset = roadPathPoints.length / 3;
        for (let i = 0; i < curPathPts.length; i++) roadPathPoints.push(curPathPts[i]);
        roadPathSpans.push(ptOffset, ptCount, recordTrafficMeta.widthM, recordTrafficMeta.flags);
        roadPathCount++;
      }
      curPathPts = [];
      curPathLen = 0;
    };

    for (let k = 1; k < line.length; k++) {
      const a = line[k - 1];
      const b = line[k];
      const clipped = clipSegmentToUnitBox(a.x / ext, a.y / ext, b.x / ext, b.y / ext);
      if (!clipped) {
        flushTrafficRun();
        continue;
      }
      const [u0, v0, u1, v1] = clipped;
      const [lon0, lat0] = lonLat(x + u0, y + v0, zoom);
      const [lon1, lat1] = lonLat(x + u1, y + v1, zoom);
      const ax = (lon0 - info.centerLon) * M_PER_DEG_LON;
      const az = -(lat0 - info.centerLat) * M_PER_DEG_LAT;
      const bx = (lon1 - info.centerLon) * M_PER_DEG_LON;
      const bz = -(lat1 - info.centerLat) * M_PER_DEG_LAT;
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < 0.35) continue;

      const subSteps = Math.max(1, Math.min(8, Math.ceil(segLen / 30)));

      if (curPathPts) {
        let trafficExcluded = false;
        if (activeRoadExcluded) {
          for (let s = 0; s < subSteps; s++) {
            const t0 = s / subSteps;
            const t1 = (s + 1) / subSteps;
            const sx0 = ax + (bx - ax) * t0;
            const sz0 = az + (bz - az) * t0;
            const sx1 = ax + (bx - ax) * t1;
            const sz1 = az + (bz - az) * t1;
            if (
              activeRoadExcluded(info.centerWx + (sx0 + sx1) * 0.5, info.centerWz + (sz0 + sz1) * 0.5) ||
              activeRoadExcluded(info.centerWx + sx0, info.centerWz + sz0) ||
              activeRoadExcluded(info.centerWx + sx1, info.centerWz + sz1)
            ) {
              trafficExcluded = true;
              break;
            }
          }
        }
        if (trafficExcluded) {
          flushTrafficRun();
        } else {
          const yA = groundAtLocal(ax, az) + liftM;
          const yB = groundAtLocal(bx, bz) + liftM;
          const nPts = curPathPts.length;
          if (nPts === 0) {
            curPathPts.push(ax, yA, az, bx, yB, bz);
            curPathLen += segLen;
          } else {
            const prevX = curPathPts[nPts - 3];
            const prevZ = curPathPts[nPts - 1];
            const gap = Math.hypot(ax - prevX, az - prevZ);
            if (gap > 3.0) {
              flushTrafficRun();
              curPathPts!.push(ax, yA, az, bx, yB, bz);
              curPathLen += segLen;
            } else {
              const distFromPrev = Math.hypot(bx - prevX, bz - prevZ);
              if (distFromPrev >= 12.0 || k === line.length - 1) {
                curPathPts.push(bx, yB, bz);
              } else {
                curPathPts[nPts - 3] = bx;
                curPathPts[nPts - 2] = yB;
                curPathPts[nPts - 1] = bz;
              }
              curPathLen += segLen;
            }
          }
        }
      }

      const ux = -(bz - az) / segLen;
      const uz = (bx - ax) / segLen;
      const metricSegLen = Math.hypot((bx - ax) * info.lonScale, bz - az);
      const subLen = metricSegLen / subSteps;
      for (let s = 0; s < subSteps; s++) {
        const t0 = s / subSteps;
        const t1 = (s + 1) / subSteps;
        const sx0 = ax + (bx - ax) * t0;
        const sz0 = az + (bz - az) * t0;
        const sx1 = ax + (bx - ax) * t1;
        const sz1 = az + (bz - az) * t1;
        // Skip <= 30 m road/rail/viaduct sub-steps overlapping bespoke landmark dioramas or runways
        // so generic MVT paths never slice through gardens, villages, castles, or custom crossings.
        if (
          activeRoadExcluded &&
          (activeRoadExcluded(info.centerWx + (sx0 + sx1) * 0.5, info.centerWz + (sz0 + sz1) * 0.5) ||
            activeRoadExcluded(info.centerWx + sx0, info.centerWz + sz0) ||
            activeRoadExcluded(info.centerWx + sx1, info.centerWz + sz1))
        ) {
          alongAcc += subLen;
          continue;
        }
        const g0 = groundAtLocal(sx0, sz0);
        const g1 = groundAtLocal(sx1, sz1);
        const sy0 = g0 + liftM;
        const sy1 = g1 + liftM;
        ribbonBuilder.addSegment(
          sx0, sy0, sz0,
          sx1, sy1, sz1,
          halfW, info.lonScale,
          rgb[0], rgb[1], rgb[2],
          kind,
          viaductDepth,
          alongAcc,
          alongAcc + subLen,
        );
        alongAcc += subLen;

        if (isViaduct) {
          pierDistAcc += subLen;
          if (pierDistAcc >= VIADUCT_PIER_STEP_M) {
            pierDistAcc -= VIADUCT_PIER_STEP_M;
            const pxM = (sx0 + sx1) * 0.5;
            const pzM = (sz0 + sz1) * 0.5;
            const gM = (g0 + g1) * 0.5;
            const pierTop = gM + liftM - viaductDepth + 0.1;
            const pierBot = gM - 2.0;
            if (twinPierOffset > 0) {
              const ox = ux * twinPierOffset * info.lonScale;
              const oz = uz * twinPierOffset;
              ribbonBuilder.addPier(pxM - ox, pzM - oz, pierBot, pierTop, pierHalfW, info.lonScale);
              ribbonBuilder.addPier(pxM + ox, pzM + oz, pierBot, pierTop, pierHalfW, info.lonScale);
            } else {
              ribbonBuilder.addPier(pxM, pzM, pierBot, pierTop, pierHalfW, info.lonScale);
            }
          }
        }
      }
    }
    flushTrafficRun();
  };

  const roadLayers = [tile.layers.road, tile.layers.RdCL].filter(
    (l): l is NonNullable<typeof l> => Boolean(l),
  );
  for (const layer of roadLayers) {
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const props = f.properties as Record<string, unknown>;
      const code = Number(props.ftCode ?? props.vt_code ?? 2701);
      if (isHiddenRoad(code, props)) continue;
      const width = parseRoadWidth(props);
      const lvOrder = Number(props.lvOrder ?? props.vt_lvorder ?? 0);
      const isMotorway = Number(props.motorway ?? props.vt_motorway ?? 0) === 1;
      const isBridge = code === 2703 || code === 2713 || code === 2723 || code === 2733 || lvOrder > 0;
      const liftM = isBridge ? Math.min(12, 4.5 + Math.max(0, lvOrder) * 2.5) : 0.35;
      const rgb: RGB3 =
        isMotorway || width >= 14
          ? [0.036, 0.041, 0.052]
          : width >= 8
            ? [0.048, 0.052, 0.062]
            : [0.068, 0.070, 0.076];
      const ext = f.extent || 4096;
      const lines = f.loadGeometry();
      const trafficMeta =
        isMotorway || width >= 8.5
          ? { widthM: width, flags: (isMotorway ? 1 : 0) | (isBridge ? 2 : 0) }
          : undefined;
      for (let l = 0; l < lines.length; l++) {
        if (lines[l].length >= 2) emitPolyline(lines[l], ext, width * 0.5, liftM, rgb, 0, trafficMeta);
      }
    }
  }

  const railSpecs: readonly [string, typeof tile.layers[string] | undefined][] = [
    ['railway', tile.layers.railway],
    ['RailCL', tile.layers.RailCL],
    ['RailTrCL', tile.layers.RailTrCL],
  ];
  for (const [layerName, layer] of railSpecs) {
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const props = f.properties as Record<string, unknown>;
      const code = Number(props.ftCode ?? props.vt_code ?? 2801);
      if (isHiddenRail(layerName, code, props)) continue;
      const snglDbl = props.snglDbl ?? props.vt_sngldbl;
      const isDouble = snglDbl === 2 || String(snglDbl ?? '').includes('複線');
      const width = isDouble ? 5.6 : 3.2;
      const lvOrder = Number(props.lvOrder ?? props.vt_lvorder ?? 0);
      const elevated = isElevatedRail(layerName, code, props) || lvOrder > 0;
      const liftM = elevated ? Math.min(13, 5.2 + Math.max(0, lvOrder) * 2.4) : 0.48;
      const rgb: RGB3 = [0.074, 0.066, 0.060];
      const ext = f.extent || 4096;
      const lines = f.loadGeometry();
      for (let l = 0; l < lines.length; l++) {
        if (lines[l].length >= 2) emitPolyline(lines[l], ext, width * 0.5, liftM, rgb, 1);
      }
    }
  }

  // --- 3. Urban Rivers & Canals from GSI `waterarea` / `WA` polygons ---
  const WATER_LIFT_M = 0.16;
  const WATER_SUBDIV_EDGE_M = 95;
  const emitWaterTri = (
    ax: number, az: number,
    bx: number, bz: number,
    cx: number, cz: number,
    depth: number,
    seaLevelPoly: boolean,
  ): void => {
    if (depth > 0) {
      const ab = Math.hypot(bx - ax, bz - az);
      const bc = Math.hypot(cx - bx, cz - bz);
      const ca = Math.hypot(ax - cx, az - cz);
      const maxE = Math.max(ab, bc, ca);
      if (maxE > WATER_SUBDIV_EDGE_M) {
        if (ab >= bc && ab >= ca) {
          const mx = (ax + bx) * 0.5;
          const mz = (az + bz) * 0.5;
          emitWaterTri(ax, az, mx, mz, cx, cz, depth - 1, seaLevelPoly);
          emitWaterTri(mx, mz, bx, bz, cx, cz, depth - 1, seaLevelPoly);
          return;
        }
        if (bc >= ca) {
          const mx = (bx + cx) * 0.5;
          const mz = (bz + cz) * 0.5;
          emitWaterTri(ax, az, bx, bz, mx, mz, depth - 1, seaLevelPoly);
          emitWaterTri(ax, az, mx, mz, cx, cz, depth - 1, seaLevelPoly);
          return;
        }
        const mx = (cx + ax) * 0.5;
        const mz = (cz + az) * 0.5;
        emitWaterTri(ax, az, bx, bz, mx, mz, depth - 1, seaLevelPoly);
        emitWaterTri(mx, mz, bx, bz, cx, cz, depth - 1, seaLevelPoly);
        return;
      }
    }
    const ga = groundAtLocal(ax, az);
    const gb = groundAtLocal(bx, bz);
    const gc = groundAtLocal(cx, cz);
    const minG = Math.min(ga, gb, gc);
    // Keep sea-level bays/estuaries dead-flat at sea level even where a coarse 16x16 DEM cell
    // overlaps an adjacent coastal hillside (e.g., Miyajima Mt. Misen or Seto Ohashi Yoshima),
    // and clamp stray steep-bank outliers on inland rivers so water never climbs cliffs.
    if (seaLevelPoly || minG <= 1.2) {
      const flatY = Math.max(0, seaLevelPoly ? 0 : minG) + WATER_LIFT_M;
      waterBuilder.addTriangle(ax, flatY, az, bx, flatY, bz, cx, flatY, cz);
      return;
    }
    const capY = minG + 1.5;
    const ay = Math.min(ga, capY) + WATER_LIFT_M;
    const by = Math.min(gb, capY) + WATER_LIFT_M;
    const cy = Math.min(gc, capY) + WATER_LIFT_M;
    waterBuilder.addTriangle(ax, ay, az, bx, by, bz, cx, cy, cz);
  };

  const waterLayers = [tile.layers.waterarea, tile.layers.WA].filter(
    (l): l is NonNullable<typeof l> => Boolean(l),
  );
  for (const layer of waterLayers) {
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const ext = f.extent || 4096;
      let groups: ReturnType<typeof classifyRings>;
      try {
        groups = classifyRings(f.loadGeometry());
      } catch {
        continue;
      }
      for (let g = 0; g < groups.length; g++) {
        const polyGroup = groups[g];
        if (!polyGroup.length) continue;

        const rawOuter: Point[] = [];
        for (let k = 0; k < polyGroup[0].length; k++) {
          rawOuter.push([polyGroup[0][k].x / ext, polyGroup[0][k].y / ext]);
        }
        const outerNorm = clipPolygonToUnitBox(openRing2D(rawOuter));
        if (outerNorm.length < 3 || ringArea2D(outerNorm) < 1e-6) continue;

        const flatCoords: number[] = [];
        const holeIndices: number[] = [];
        let polyMinG = Infinity;
        const pushNormRing = (ring: readonly Point[]) => {
          for (let k = 0; k < ring.length; k++) {
            const [lon, lat] = lonLat(x + ring[k][0], y + ring[k][1], zoom);
            const lx = (lon - info.centerLon) * M_PER_DEG_LON;
            const lz = -(lat - info.centerLat) * M_PER_DEG_LAT;
            flatCoords.push(lx, lz);
            const gh = groundAtLocal(lx, lz);
            if (gh < polyMinG) polyMinG = gh;
          }
        };
        pushNormRing(outerNorm);

        for (let rIdx = 1; rIdx < polyGroup.length; rIdx++) {
          const rawHole: Point[] = [];
          for (let k = 0; k < polyGroup[rIdx].length; k++) {
            rawHole.push([polyGroup[rIdx][k].x / ext, polyGroup[rIdx][k].y / ext]);
          }
          const holeNorm = clipPolygonToUnitBox(openRing2D(rawHole));
          if (holeNorm.length < 3 || ringArea2D(holeNorm) < 1e-6) continue;
          holeIndices.push(flatCoords.length / 2);
          pushNormRing(holeNorm);
        }

        const seaLevelPoly = polyMinG <= 1.2;
        const tris = earcut(flatCoords, holeIndices.length > 0 ? holeIndices : undefined, 2);
        for (let t = 0; t + 2 < tris.length; t += 3) {
          const i0 = tris[t] * 2;
          const i1 = tris[t + 1] * 2;
          const i2 = tris[t + 2] * 2;
          emitWaterTri(
            flatCoords[i0], flatCoords[i0 + 1],
            flatCoords[i1], flatCoords[i1 + 1],
            flatCoords[i2], flatCoords[i2 + 1],
            2,
            seaLevelPoly,
          );
        }
      }
    }
  }

  return {
    x,
    y,
    zoom,
    centerWx: info.centerWx,
    centerWz: info.centerWz,
    buildingCount,
    buildingEnds: new Uint32Array(buildingEnds),
    buildings: buildingBuilder.finish(),
    ribbons: ribbonBuilder.finish(),
    water: waterBuilder.finish(),
    roadPaths: {
      points: new Float32Array(roadPathPoints),
      spans: new Float32Array(roadPathSpans),
      pathCount: roadPathCount,
    },
    colliders: new Float32Array(colliderList),
  };
}

/**
 * Compile regional skyline towers (from `public/japan/skyline-cores.json`) into a single
 * Option-B voxel batch anchored at `(anchorWx, 0, anchorWz)` plus rooftop aviation beacons
 * and OBB collision descriptors.
 */
export function buildSkylineBatchMesh(
  towers: readonly SkylineTower[],
  anchorWx: number,
  anchorWz: number,
  groundAt: (wx: number, wz: number) => number,
): CompiledSkylineBatch {
  const builder = new VoxelBuildingMeshBuilder();
  const beaconPos: number[] = [];
  const beaconMeta: number[] = [];
  const colliders: SkylineTowerColliderRecord[] = [];

  for (let i = 0; i < towers.length; i++) {
    const t = towers[i];
    const lp = toLocal(t.lat, t.lon);
    const lx = lp.x - anchorWx;
    const lz = lp.z - anchorWz;
    const baseY = groundAt(lp.x, lp.z);
    const skirtY = baseY - SKYLINE_SKIRT_M;

    const [trueMx] = tileMetresPerDegree(t.lat);
    const lonScale = M_PER_DEG_LON / Math.max(1, trueMx);
    const yawRad = (t.yaw * Math.PI) / 180;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    // Keep footprint balanced in Kyoto-metric projection
    const scaleAvg = 0.5 + 0.5 * lonScale;
    const hw = Math.max(4, t.w * 0.5 * scaleAvg);
    const hd = Math.max(4, t.d * 0.5 * scaleAvg);

    const seed = clamp(
      deterministicHash01(Math.round(t.lat * 1e5), Math.round(t.lon * 1e5), Math.round(t.h)),
      0.01,
      0.99,
    );
    const finishes = TOWER_STYLE_WALL[t.style] ?? TOWER_STYLE_WALL.glass;
    const wallRgb = finishes[Math.floor(seed * finishes.length)];
    const roofRgb = PALETTE_FLAT_ROOF[Math.floor(((seed * 7.31) % 1) * PALETTE_FLAT_ROOF.length)];
    const crownRgb = TOWER_STYLE_CROWN[t.style] ?? TOWER_STYLE_CROWN.glass;
    // Match the curated tower material in both the detailed and filtered facade shaders.
    const wallMetaW = t.style === 'residential' ? 1 + seed
      : t.style === 'glass' ? 2.01 + seed * .56 : 2.59 + seed * .40;
    const arch: SkylineTowerArch = t.arch ?? (t.h >= 150 ? 'setback' : 'box');
    const offsetWorld = (ox: number, oz: number): [number, number] => [
      lx + cosY * ox - sinY * oz,
      lz + sinY * ox + cosY * oz,
    ];

    let topPeakY = baseY + t.h;
    const emitBeacon = (bx: number, by: number, bz: number, phaseOffset = 0) => {
      const isMedium = t.h >= 150 ? 1 : 0;
      beaconPos.push(bx, by, bz);
      beaconMeta.push((seed + phaseOffset) % 1, isMedium);
    };

    if (arch === 'twin') {
      // Iconic twin-tower silhouette (e.g. Tokyo Metropolitan Gov Bldg No. 1, Shinjuku Park Tower, Fuji TV)
      const splitH = t.h * 0.56;
      const towerTop = baseY + t.h;
      const shaftTop = baseY + t.h * 0.93;
      builder.emitRotatedBox(
        lx, lz, hw, hd, skirtY, baseY + splitH, cosY, sinY, baseY, splitH,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      const splitAlongX = hw >= hd;
      const gapOffset = splitAlongX ? hw * 0.56 : hd * 0.56;
      const subHw = splitAlongX ? hw * 0.36 : hw * 0.88;
      const subHd = splitAlongX ? hd * 0.88 : hd * 0.36;
      const coreH = Math.min(6, t.h * 0.026);
      for (let side = -1; side <= 1; side += 2) {
        const [sx, sz] = offsetWorld(splitAlongX ? side * gapOffset : 0, splitAlongX ? 0 : side * gapOffset);
        builder.emitRotatedBox(
          sx, sz, subHw, subHd, baseY + splitH, shaftTop, cosY, sinY, baseY, t.h,
          wallRgb, wallMetaW, roofRgb, -2.0,
        );
        // Gothic stepped twin crown cap
        builder.emitRotatedBox(
          sx, sz, subHw * 0.84, subHd * 0.84, shaftTop, towerTop, cosY, sinY, baseY, t.h,
          crownRgb, wallMetaW, roofRgb, -2.0,
        );
        builder.emitRotatedBox(
          sx, sz, subHw * 0.45, subHd * 0.45, towerTop, towerTop + coreH, cosY, sinY, baseY, t.h,
          PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0,
        );
        if (t.beacon || t.h >= 120) {
          emitBeacon(sx, towerTop + coreH + 1.8, sz, side > 0 ? 0.37 : 0);
        }
      }
      topPeakY = towerTop + coreH;
    } else if (arch === 'spire') {
      // Stepped pinnacle + tall telecommunications/architectural spire (e.g. NTT Docomo Yoyogi, Tokyo Opera City)
      const h1 = t.h * 0.62;
      const h2 = t.h * 0.78;
      const h3 = t.h * 0.88;
      const spireH = t.h * 1.07;
      builder.emitRotatedBox(
        lx, lz, hw, hd, skirtY, baseY + h1, cosY, sinY, baseY, h1,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.78, hd * 0.78, baseY + h1, baseY + h2, cosY, sinY, baseY, h2,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.52, hd * 0.52, baseY + h2, baseY + h3, cosY, sinY, baseY, h3,
        crownRgb, wallMetaW, roofRgb, -2.0,
      );
      const stHw = Math.max(1.8, hw * 0.22);
      const stHd = Math.max(1.8, hd * 0.22);
      builder.emitRotatedBox(
        lx, lz, stHw, stHd, baseY + h3, baseY + t.h, cosY, sinY, baseY, t.h,
        crownRgb, -3.0, PALETTE_PENTHOUSE, -3.0,
      );
      const mastR = Math.max(0.75, Math.min(hw, hd) * 0.065);
      builder.emitRotatedBox(
        lx, lz, mastR, mastR, baseY + t.h, baseY + spireH, cosY, sinY, baseY, t.h,
        PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0,
      );
      topPeakY = baseY + spireH;
      if (t.beacon || t.h >= 120) {
        emitBeacon(lx, topPeakY + 1.5, lz);
      }
    } else if (arch === 'sail') {
      // Sweeping stepped yacht-sail / curved fin silhouette (e.g. Yokohama Grand InterContinental, Hilton Sea Hawk, Dentsu)
      const sailAlongX = hw >= hd;
      const majorHalf = sailAlongX ? hw : hd;
      const minorHalf = sailAlongX ? hd : hw;
      const slices: readonly [number, number, number, number, number][] = [
        // [fracStart, fracEnd, majorScale, minorScale, shiftAlongMajor]
        [0.00, 0.24, 0.92, 0.98, 0.00],
        [0.24, 0.48, 1.00, 1.00, 0.04],
        [0.48, 0.70, 0.90, 0.94, 0.09],
        [0.70, 0.87, 0.68, 0.84, 0.15],
        [0.87, 1.00, 0.40, 0.66, 0.21],
      ];
      for (let sIdx = 0; sIdx < slices.length; sIdx++) {
        const [f0, f1, majS, minS, shift] = slices[sIdx];
        const y0 = sIdx === 0 ? skirtY : baseY + t.h * f0;
        const y1 = baseY + t.h * f1;
        const off = majorHalf * shift;
        const [sx, sz] = offsetWorld(sailAlongX ? off : 0, sailAlongX ? 0 : off);
        const sHw = sailAlongX ? majorHalf * majS : minorHalf * minS;
        const sHd = sailAlongX ? minorHalf * minS : majorHalf * majS;
        const rgb = sIdx >= 3 ? crownRgb : wallRgb;
        builder.emitRotatedBox(
          sx, sz, sHw, sHd, y0, y1, cosY, sinY, baseY, t.h,
          rgb, wallMetaW, roofRgb, -2.0,
        );
      }
      const crestOff = majorHalf * 0.21;
      const [bx, bz] = offsetWorld(sailAlongX ? crestOff : 0, sailAlongX ? 0 : crestOff);
      topPeakY = baseY + t.h;
      if (t.beacon || t.h >= 120) {
        emitBeacon(bx, topPeakY + 2.0, bz);
      }
    } else if (arch === 'crown') {
      // Sculpted waist + overhanging framed architectural crown (e.g. Roppongi Hills Mori, Azabudai, Midland Square, Shibuya Scramble Sq)
      const shaftH = t.h * 0.82;
      const waistTop = baseY + t.h * 0.88;
      const crownTop = baseY + t.h;
      const waistRgb: RGB3 = [wallRgb[0] * 0.78, wallRgb[1] * 0.78, wallRgb[2] * 0.82];
      const brightCrownRgb: RGB3 = [
        Math.min(0.68, crownRgb[0] * 1.12),
        Math.min(0.68, crownRgb[1] * 1.12),
        Math.min(0.72, crownRgb[2] * 1.14),
      ];
      builder.emitRotatedBox(
        lx, lz, hw, hd, skirtY, baseY + shaftH, cosY, sinY, baseY, shaftH,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.88, hd * 0.88, baseY + shaftH, waistTop, cosY, sinY, baseY, t.h,
        waistRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.97, hd * 0.97, waistTop, crownTop, cosY, sinY, baseY, t.h,
        brightCrownRgb, wallMetaW, roofRgb, -2.0,
      );
      const coreH = Math.min(7.5, t.h * 0.032);
      builder.emitRotatedBox(
        lx, lz, hw * 0.50, hd * 0.50, crownTop, crownTop + coreH, cosY, sinY, baseY, t.h,
        PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0,
      );
      topPeakY = crownTop + coreH;
      if (t.beacon || t.h >= 120) {
        emitBeacon(lx, topPeakY + 1.8, lz);
      }
    } else if (arch === 'setback') {
      // Three-tier stepped setback skyscraper silhouette
      const h1 = t.h * 0.68;
      const h2 = t.h * 0.88;
      const crownTop = baseY + t.h;
      builder.emitRotatedBox(
        lx, lz, hw, hd, skirtY, baseY + h1, cosY, sinY, baseY, h1,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.85, hd * 0.85, baseY + h1, baseY + h2, cosY, sinY, baseY, h2,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      builder.emitRotatedBox(
        lx, lz, hw * 0.68, hd * 0.68, baseY + h2, crownTop, cosY, sinY, baseY, t.h,
        crownRgb, wallMetaW, roofRgb, -2.0,
      );
      const coreH = Math.min(8, t.h * 0.032);
      builder.emitRotatedBox(
        lx, lz, hw * 0.38, hd * 0.38, crownTop, crownTop + coreH, cosY, sinY, baseY, t.h,
        PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0,
      );
      topPeakY = crownTop + coreH;
      if (t.beacon || t.h >= 120) {
        emitBeacon(lx, topPeakY + 1.8, lz);
      }
    } else {
      // Clean modern rectangular prism ('box')
      builder.emitRotatedBox(
        lx, lz, hw, hd, skirtY, baseY + t.h, cosY, sinY, baseY, t.h,
        wallRgb, wallMetaW, roofRgb, -2.0,
      );
      const coreH = Math.min(5, t.h * 0.035);
      builder.emitRotatedBox(
        lx, lz, hw * 0.38, hd * 0.38, baseY + t.h, baseY + t.h + coreH, cosY, sinY, baseY, t.h,
        PALETTE_PENTHOUSE, -3.0, PALETTE_PENTHOUSE, -3.0,
      );
      topPeakY = baseY + t.h + coreH;
      if (t.beacon || t.h >= 120) {
        emitBeacon(lx, topPeakY + 1.8, lz);
      }
    }

    colliders.push({
      wx: lp.x,
      wz: lp.z,
      hx: hw,
      hz: hd,
      yawRad,
      baseY: skirtY,
      topY: Math.max(baseY + t.h, topPeakY),
    });
  }

  return {
    mesh: builder.finish(),
    beaconPositions: new Float32Array(beaconPos),
    beaconMeta: new Float32Array(beaconMeta),
    colliders,
    towerCount: towers.length,
  };
}

/** Collect unique ArrayBuffers from a `CompiledMvtVoxelTile` for zero-copy Worker transfer. */
export function collectCompiledTileTransferables(tile: CompiledMvtVoxelTile): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const add = (buf: ArrayBufferLike) => {
    if (buf instanceof ArrayBuffer && buf.byteLength > 0) seen.add(buf);
  };
  if (tile.buildingEnds) add(tile.buildingEnds.buffer);
  add(tile.buildings.positions.buffer);
  add(tile.buildings.normals.buffer);
  add(tile.buildings.colors.buffer);
  add(tile.buildings.meta.buffer);
  add(tile.buildings.indices.buffer);
  add(tile.ribbons.positions.buffer);
  add(tile.ribbons.normals.buffer);
  add(tile.ribbons.colors.buffer);
  add(tile.ribbons.kinds.buffer);
  add(tile.ribbons.uvs.buffer);
  add(tile.ribbons.indices.buffer);
  add(tile.water.positions.buffer);
  add(tile.water.indices.buffer);
  add(tile.roadPaths.points.buffer);
  add(tile.roadPaths.spans.buffer);
  add(tile.colliders.buffer);
  return Array.from(seen);
}
