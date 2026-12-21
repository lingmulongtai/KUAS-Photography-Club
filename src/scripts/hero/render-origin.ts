import { ORIGIN, M_PER_DEG_LON, M_PER_DEG_LAT, fromLocal, type Box } from './geo.ts';

/** WGS84 ellipsoid semi-major axis (m) and first eccentricity squared (matches tools/kyoto-data/region.py). */
const WGS84_A = 6378137.0;
const WGS84_E2 = 0.00669437999014;
const RAD = Math.PI / 180;

/** Core Kansai bounding box in local Kyoto metres where floating-origin rebase and latitude scaling stay locked off. */
export const KANSAI_CORE_BOX: Box = [-145000, -95000, 70000, 135000];

/** Nationwide Japan travel envelope in local Kyoto metres (Yonaguni to Cape Soya & Nemuro). */
export const JAPAN_BOUNDS: Box = [-1250000, -1220000, 980000, 1280000];

/** Power-of-two rebase grid snap (m), aligned with all voxel/terrace/mosaic/lamp cell sizes. */
export const RENDER_ORIGIN_SNAP_M = 16384;

/** Smooth transition band (m) outside KANSAI_CORE_BOX over which local latitude scaling blends in. */
export const KANSAI_BLEND_BAND_M = 40000;

export interface RenderOriginState {
  ox: number;
  oz: number;
  lat0: number;
  sx: number;
  sy: number;
  distOutsideKansai: number;
  inKansai: boolean;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Create an initial floating render-origin state anchored at Shijo-Karasuma with identity scaling. */
export function createRenderOrigin(): RenderOriginState {
  return {
    ox: 0,
    oz: 0,
    lat0: ORIGIN.lat,
    sx: 1,
    sy: 1,
    distOutsideKansai: 0,
    inKansai: true,
  };
}

/**
 * Metres per degree of longitude and latitude on the WGS84 ellipsoid at `latDeg` degrees north.
 * At Kyoto's origin (35.0036°N) this matches `M_PER_DEG_LON` and `M_PER_DEG_LAT` in `geo.ts`.
 */
export function tileMetresPerDegree(latDeg: number): readonly [number, number] {
  const clamped = Math.max(-89.9, Math.min(89.9, Number.isFinite(latDeg) ? latDeg : ORIGIN.lat));
  const phi = clamped * RAD;
  const sinPhi = Math.sin(phi);
  const w = Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
  const mLon = (RAD * WGS84_A * Math.cos(phi)) / w;
  const mLat = (RAD * WGS84_A * (1 - WGS84_E2)) / (w * w * w);
  return [mLon, mLat] as const;
}

/** Euclidean distance in metres from `(x, z)` to `box`, returning `0` inside or on the boundary. */
export function distOutsideBox(x: number, z: number, box: Box): number {
  const dx = x < box[0] ? box[0] - x : x > box[2] ? x - box[2] : 0;
  const dz = z < box[1] ? box[1] - z : z > box[3] ? z - box[3] : 0;
  return dx === 0 && dz === 0 ? 0 : Math.hypot(dx, dz);
}

/** Whether `(x, z)` lies inside `KANSAI_CORE_BOX`. */
export function inKansaiCore(x: number, z: number): boolean {
  return (
    x >= KANSAI_CORE_BOX[0] &&
    x <= KANSAI_CORE_BOX[2] &&
    z >= KANSAI_CORE_BOX[1] &&
    z <= KANSAI_CORE_BOX[3]
  );
}

/**
 * Update floating render-origin state for camera world coordinates `(camWx, camWz)`.
 * Returns `true` when `(ox, oz)` was rebased to a new snapped origin (or snapped back to `(0, 0)` in Kansai).
 */
export function updateRenderOrigin(state: RenderOriginState, camWx: number, camWz: number): boolean {
  const dist = distOutsideBox(camWx, camWz, KANSAI_CORE_BOX);
  if (dist === 0) {
    state.sx = 1;
    state.sy = 1;
    state.lat0 = ORIGIN.lat;
    state.inKansai = true;
    state.distOutsideKansai = 0;
    if (state.ox !== 0 || state.oz !== 0) {
      state.ox = 0;
      state.oz = 0;
      return true;
    }
    return false;
  }

  state.inKansai = false;
  state.distOutsideKansai = dist;
  const { lat } = fromLocal(camWx, camWz);
  state.lat0 = lat;

  const blend = smoothstep(0, KANSAI_BLEND_BAND_M, dist);
  const [mx, my] = tileMetresPerDegree(lat);
  const rawSx = mx / M_PER_DEG_LON;
  const rawSy = my / M_PER_DEG_LAT;
  state.sx = 1 + (rawSx - 1) * blend;
  state.sy = 1 + (rawSy - 1) * blend;

  const needRebase =
    state.ox === 0 && state.oz === 0
      ? dist > RENDER_ORIGIN_SNAP_M
      : Math.hypot(camWx - state.ox, camWz - state.oz) > RENDER_ORIGIN_SNAP_M;

  if (needRebase) {
    const nextOx = Math.round(camWx / RENDER_ORIGIN_SNAP_M) * RENDER_ORIGIN_SNAP_M || 0;
    const nextOz = Math.round(camWz / RENDER_ORIGIN_SNAP_M) * RENDER_ORIGIN_SNAP_M || 0;
    if (nextOx !== state.ox || nextOz !== state.oz) {
      state.ox = nextOx;
      state.oz = nextOz;
      return true;
    }
  }
  return false;
}

export function worldToRenderX(state: Readonly<RenderOriginState>, wx: number): number {
  return (wx - state.ox) * state.sx;
}

export function worldToRenderZ(state: Readonly<RenderOriginState>, wz: number): number {
  return (wz - state.oz) * state.sy;
}

export function renderToWorldX(state: Readonly<RenderOriginState>, rx: number): number {
  return state.ox + rx / state.sx;
}

export function renderToWorldZ(state: Readonly<RenderOriginState>, rz: number): number {
  return state.oz + rz / state.sy;
}
