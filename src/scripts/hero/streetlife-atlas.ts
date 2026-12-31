import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import type { Heightfield } from './heightfield.ts';
import { USAGE, type BoxBuilding, type PolyBuilding } from './buildings-data.ts';
import { LINE, type LineFeature } from './lines-data.ts';
import { toLocal } from './geo.ts';
import { hash1 } from './util.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from './geometry-memory.ts';
import { hasFrameBudget, yieldFrameWork } from './task-yield.ts';

export type StreetlifeKind = 'sign' | 'parkingSign' | 'parkingBay';

export interface StreetlifeAtlasCell {
  readonly id: string;
  readonly col: number;
  readonly row: number;
  readonly kind: StreetlifeKind;
  readonly emissive: number;
  readonly bg: string;
  readonly border: string;
  readonly accent: string;
  readonly text: string;
  readonly jpMain: string;
  readonly sub: string;
}

export const STREETLIFE_ATLAS_COLS = 4;
export const STREETLIFE_ATLAS_ROWS = 2;

/** 8 procedural Kyoto street-life graphics packed into a single 1024x512 atlas. */
export const STREETLIFE_ATLAS_CELLS: readonly StreetlifeAtlasCell[] = [
  {
    id: 'coffee',
    col: 0,
    row: 0,
    kind: 'sign',
    emissive: 1.52,
    bg: '#f4e7cf',
    border: '#4b2d1c',
    accent: '#9a4f25',
    text: '#2d190f',
    jpMain: '珈琲',
    sub: 'COFFEE',
  },
  {
    id: 'photo',
    col: 1,
    row: 0,
    kind: 'sign',
    emissive: 1.68,
    bg: '#163844',
    border: '#64bec6',
    accent: '#64bec6',
    text: '#f5fbfc',
    jpMain: '写真',
    sub: 'KPC LAB',
  },
  {
    id: 'matcha',
    col: 2,
    row: 0,
    kind: 'sign',
    emissive: 1.56,
    bg: '#1d442b',
    border: '#c7a454',
    accent: '#d8b86a',
    text: '#f8f3e3',
    jpMain: '抹茶',
    sub: '宇治茶寮',
  },
  {
    id: 'ramen',
    col: 3,
    row: 0,
    kind: 'sign',
    emissive: 1.66,
    bg: '#8f261e',
    border: '#f4d9a6',
    accent: '#f0b857',
    text: '#fff7e8',
    jpMain: '麺処',
    sub: '京都の味',
  },
  {
    id: 'books',
    col: 0,
    row: 1,
    kind: 'sign',
    emissive: 1.54,
    bg: '#1f2d47',
    border: '#d2b27c',
    accent: '#e0bc7a',
    text: '#f7f1e1',
    jpMain: '書房',
    sub: '古書・文具',
  },
  {
    id: 'ryokan',
    col: 1,
    row: 1,
    kind: 'sign',
    emissive: 1.52,
    bg: '#f7eedc',
    border: '#6c3e26',
    accent: '#b6432b',
    text: '#2c1e16',
    jpMain: '旅館',
    sub: '京の宿',
  },
  {
    id: 'parking-sign',
    col: 2,
    row: 1,
    kind: 'parkingSign',
    emissive: 1.68,
    bg: '#17488a',
    border: '#f5c736',
    accent: '#27d96c',
    text: '#ffffff',
    jpMain: 'P',
    sub: '24H 空',
  },
  {
    id: 'parking-bay',
    col: 3,
    row: 1,
    kind: 'parkingBay',
    emissive: 0.0,
    bg: '#2c3036',
    border: '#e7e9ec',
    accent: '#d8b44c',
    text: '#eef1f4',
    jpMain: 'P',
    sub: 'STALL',
  },
];

export interface StreetlifeBudget {
  readonly maxInstances: number;
  readonly maxRadius: number;
}

/** Map adaptive quality tier (0..4+) to streetlife instance cap and active GPU cull radius (m). */
export function streetlifeBudgetForTier(tier: number): StreetlifeBudget {
  const t = Number.isFinite(tier) ? Math.floor(tier) : 4;
  if (t <= 0) return { maxInstances: 0, maxRadius: 0 };
  if (t === 1) return { maxInstances: 900, maxRadius: 190 };
  if (t === 2) return { maxInstances: 1800, maxRadius: 240 };
  if (t === 3) return { maxInstances: 2800, maxRadius: 300 };
  return { maxInstances: 3600, maxRadius: 340 };
}

export interface StreetlifeInstance {
  readonly kind: StreetlifeKind;
  readonly cellIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly emissive: number;
  readonly phase: number;
  readonly warmShift: number;
}

export interface StreetlifePlacementOptions {
  /** Optional filter selecting valid host boxes for mounted shop signs (e.g. excluding replaced landmarks). */
  signHostBoxes?: readonly BoxBuilding[];
  /** Optional polygonal commercial buildings (e.g. Shijo-Kawaramachi & Kyoto Station blocks) for blade signs. */
  signHostPolys?: readonly PolyBuilding[];
  /** Maximum total instances across signs and coin-parking lots. */
  maxInstances?: number;
}

export interface StreetlifeAtlasResult {
  readonly group: THREE.Group;
  readonly mesh: THREE.InstancedMesh | null;
  readonly count: number;
  update(camPos: THREE.Vector3): void;
  setQualityTier(tier: number): void;
  dispose(): void;
}

const MAX_STREETLIFE_INSTANCES = 3600;
const BASIN_LIMIT_M = 11800;
const HIGH_ALT_HIDE_M = 260;
const HIGH_ALT_SHOW_M = 230;
const CAM_MOVE_THRESH_SQ = 12 * 12;
const ASYNC_SLICE_MS = 3;

interface CommercialFocus {
  readonly x: number;
  readonly z: number;
  readonly rSq: number;
  readonly boost: number;
}

const COMMERCIAL_FOCI: readonly CommercialFocus[] = [
  // Shijo-Kawaramachi / Teramachi / Shinkyogoku
  { ...toLocal(35.0038, 135.7685), rSq: 1100 * 1100, boost: 1.0 },
  // Kyoto Station / Shichijo
  { ...toLocal(34.9858, 135.7588), rSq: 950 * 950, boost: 0.95 },
  // Gion / Hanamikoji / Sanjo Keihan
  { ...toLocal(35.0068, 135.7752), rSq: 850 * 850, boost: 0.95 },
  // Karasuma Oike / Nakagyo
  { ...toLocal(35.0108, 135.7596), rSq: 850 * 850, boost: 0.85 },
  // Arashiyama / Togetsukyo shopping street
  { ...toLocal(35.0145, 135.6778), rSq: 700 * 700, boost: 0.85 },
  // KUAS Uzumasa Campus corridor / Saiin
  { ...toLocal(35.0046, 135.7145), rSq: 780 * 780, boost: 0.9 },
  // Fushimi Inari / Momoyama
  { ...toLocal(34.9672, 135.7720), rSq: 650 * 650, boost: 0.78 },
];

function commercialWeightAt(x: number, z: number): number {
  let best = 0;
  for (let i = 0; i < COMMERCIAL_FOCI.length; i++) {
    const f = COMMERCIAL_FOCI[i];
    const dx = x - f.x;
    const dz = z - f.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < f.rSq) {
      const w = f.boost * (1 - d2 / f.rSq);
      if (w > best) best = w;
    }
  }
  return best;
}

const ROAD_HALF_W = [1.8, 2.6, 5.0, 8.6, 12.8] as const;

function pairGridKey(gx: number, gz: number): number {
  return (gx + 1048576) * 2097152 + (gz + 1048576);
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Golden-ratio coprime stride visiting every element [0..n-1] exactly once with uniform spatial distribution. */
function coprimeStride(n: number): number {
  if (n <= 2) return 1;
  let s = Math.max(1, Math.floor(n * 0.61803398875));
  while (gcd(s, n) !== 1) s++;
  return s;
}

function pointInRing(x: number, z: number, pts: Float32Array): boolean {
  const n = pts.length >> 1;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i * 2];
    const zi = pts[i * 2 + 1];
    const xj = pts[j * 2];
    const zj = pts[j * 2 + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distSqPointToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 <= 1e-6) {
    const ex = px - ax;
    const ez = pz - az;
    return ex * ex + ez * ez;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
  const cx = ax + dx * t;
  const cz = az + dz * t;
  const ex = px - cx;
  const ez = pz - cz;
  return ex * ex + ez * ez;
}

interface CorridorSegment {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly halfW: number;
}

interface WaterPolygon {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly pts: Float32Array;
}

function shouldYieldSlice(sliceStart: number): boolean {
  const elapsed = performance.now() - sliceStart;
  return elapsed >= ASYNC_SLICE_MS || !hasFrameBudget(elapsed);
}

/**
 * Deterministic spatial guard preventing overlapping signs, buildings, rivers/canals, and cross-roads/rails.
 */
class StreetlifeSpatialGuard {
  private readonly cellSize = 48;
  private readonly bGrid = new Map<number, BoxBuilding[]>();
  private readonly segGrid = new Map<number, CorridorSegment[]>();
  private readonly waterPolys: WaterPolygon[] = [];
  private readonly waterHoles: WaterPolygon[] = [];
  private readonly usedSignSpots = new Set<number>();
  private readonly usedParkingSpots = new Set<number>();

  private addBuilding(b: BoxBuilding): void {
    if (Math.abs(b.x) > BASIN_LIMIT_M || Math.abs(b.z) > BASIN_LIMIT_M) return;
    const rad = Math.hypot(b.w * 0.5, b.d * 0.5) + 3.6;
    const minGx = Math.floor((b.x - rad) / this.cellSize);
    const maxGx = Math.floor((b.x + rad) / this.cellSize);
    const minGz = Math.floor((b.z - rad) / this.cellSize);
    const maxGz = Math.floor((b.z + rad) / this.cellSize);
    for (let gx = minGx; gx <= maxGx; gx++) {
      for (let gz = minGz; gz <= maxGz; gz++) {
        const key = pairGridKey(gx, gz);
        let arr = this.bGrid.get(key);
        if (!arr) {
          arr = [];
          this.bGrid.set(key, arr);
        }
        arr.push(b);
      }
    }
  }

  private addLineFeature(f: LineFeature): void {
    const vertCount = f.pts.length >> 1;
    if (vertCount < 2) return;
    if (f.kind === LINE.water || f.kind === LINE.waterHole) {
      if (vertCount < 3) return;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < vertCount; i++) {
        const x = f.pts[i * 2];
        const z = f.pts[i * 2 + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      if (maxX < -BASIN_LIMIT_M || minX > BASIN_LIMIT_M || maxZ < -BASIN_LIMIT_M || minZ > BASIN_LIMIT_M) return;
      const poly: WaterPolygon = { minX, maxX, minZ, maxZ, pts: f.pts };
      if (f.kind === LINE.water) this.waterPolys.push(poly);
      else this.waterHoles.push(poly);
      return;
    }

    if (f.kind !== LINE.road && f.kind !== LINE.rail) return;
    const halfW = f.kind === LINE.rail ? 4.2 : ROAD_HALF_W[Math.min(4, Math.max(0, f.attr & 0xf))];
    const pad = halfW + 3.2;
    for (let s = 0; s + 1 < vertCount; s++) {
      const ax = f.pts[s * 2];
      const az = f.pts[s * 2 + 1];
      const bx = f.pts[(s + 1) * 2];
      const bz = f.pts[(s + 1) * 2 + 1];
      const minX = Math.min(ax, bx) - pad;
      const maxX = Math.max(ax, bx) + pad;
      const minZ = Math.min(az, bz) - pad;
      const maxZ = Math.max(az, bz) + pad;
      if (maxX < -BASIN_LIMIT_M || minX > BASIN_LIMIT_M || maxZ < -BASIN_LIMIT_M || minZ > BASIN_LIMIT_M) continue;
      const seg: CorridorSegment = { ax, az, bx, bz, halfW };
      const minGx = Math.floor(minX / this.cellSize);
      const maxGx = Math.floor(maxX / this.cellSize);
      const minGz = Math.floor(minZ / this.cellSize);
      const maxGz = Math.floor(maxZ / this.cellSize);
      for (let gx = minGx; gx <= maxGx; gx++) {
        for (let gz = minGz; gz <= maxGz; gz++) {
          const key = pairGridKey(gx, gz);
          let arr = this.segGrid.get(key);
          if (!arr) {
            arr = [];
            this.segGrid.set(key, arr);
          }
          arr.push(seg);
        }
      }
    }
  }

  static createSync(boxes: readonly BoxBuilding[], lines: readonly LineFeature[]): StreetlifeSpatialGuard {
    const g = new StreetlifeSpatialGuard();
    for (let i = 0; i < boxes.length; i++) g.addBuilding(boxes[i]);
    for (let i = 0; i < lines.length; i++) g.addLineFeature(lines[i]);
    return g;
  }

  static async createAsync(
    boxes: readonly BoxBuilding[],
    lines: readonly LineFeature[],
    yieldSlice: () => Promise<void>,
  ): Promise<StreetlifeSpatialGuard> {
    const g = new StreetlifeSpatialGuard();
    let sliceStart = performance.now();
    for (let i = 0; i < boxes.length; i++) {
      g.addBuilding(boxes[i]);
      if ((i & 255) === 255 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        sliceStart = performance.now();
      }
    }
    for (let i = 0; i < lines.length; i++) {
      g.addLineFeature(lines[i]);
      if ((i & 127) === 127 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        sliceStart = performance.now();
      }
    }
    return g;
  }

  hitsBuilding(x: number, z: number, pad: number, exclude?: BoxBuilding): boolean {
    const gx = Math.floor(x / this.cellSize);
    const gz = Math.floor(z / this.cellSize);
    const key = pairGridKey(gx, gz);
    const arr = this.bGrid.get(key);
    if (!arr) return false;
    for (let i = 0; i < arr.length; i++) {
      const b = arr[i];
      if (b === exclude) continue;
      const dx = x - b.x;
      const dz = z - b.z;
      const cos = Math.cos(b.angle);
      const sin = Math.sin(b.angle);
      const lx = dx * cos + dz * sin;
      const lz = -dx * sin + dz * cos;
      if (Math.abs(lx) < b.w * 0.5 + pad && Math.abs(lz) < b.d * 0.5 + pad) return true;
    }
    return false;
  }

  hitsCorridor(x: number, z: number, pad: number): boolean {
    const gx = Math.floor(x / this.cellSize);
    const gz = Math.floor(z / this.cellSize);
    const key = pairGridKey(gx, gz);
    const arr = this.segGrid.get(key);
    if (!arr) return false;
    for (let i = 0; i < arr.length; i++) {
      const seg = arr[i];
      const limit = seg.halfW + pad;
      if (distSqPointToSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz) < limit * limit) return true;
    }
    return false;
  }

  hitsWater(x: number, z: number, pad = 1.5): boolean {
    let inWater = false;
    for (let i = 0; i < this.waterPolys.length; i++) {
      const w = this.waterPolys[i];
      if (x < w.minX - pad || x > w.maxX + pad || z < w.minZ - pad || z > w.maxZ + pad) continue;
      if (
        pointInRing(x, z, w.pts) ||
        pointInRing(x + pad, z, w.pts) ||
        pointInRing(x - pad, z, w.pts) ||
        pointInRing(x, z + pad, w.pts) ||
        pointInRing(x, z - pad, w.pts)
      ) {
        inWater = true;
        break;
      }
    }
    if (!inWater) return false;
    for (let i = 0; i < this.waterHoles.length; i++) {
      const h = this.waterHoles[i];
      if (x < h.minX || x > h.maxX || z < h.minZ || z > h.maxZ) continue;
      if (pointInRing(x, z, h.pts)) return false;
    }
    return true;
  }

  claimSignSpot(x: number, z: number): boolean {
    const gx = Math.floor(x / 8);
    const gz = Math.floor(z / 8);
    const key = pairGridKey(gx, gz);
    if (this.usedSignSpots.has(key)) return false;
    this.usedSignSpots.add(key);
    return true;
  }

  claimParkingSpot(x: number, z: number): boolean {
    const gx = Math.floor(x / 28);
    const gz = Math.floor(z / 28);
    const key = pairGridKey(gx, gz);
    if (this.usedParkingSpots.has(key)) return false;
    this.usedParkingSpots.add(key);
    return true;
  }
}

function tryBuildSignOnBuilding(
  b: BoxBuilding,
  i: number,
  priorityOnly: boolean,
  hf: Pick<Heightfield, 'height'>,
  guard: StreetlifeSpatialGuard,
): StreetlifeInstance | null {
  if (Math.abs(b.x) > BASIN_LIMIT_M || Math.abs(b.z) > BASIN_LIMIT_M) return null;
  if (b.w < 4.2 || b.d < 4.2 || b.h < 5.4 || b.h > 68) return null;

  const use = b.kind >> 2;
  const cw = commercialWeightAt(b.x, b.z);
  const isCommercial = use === USAGE.shop || use === USAGE.hotel || use === USAGE.office;
  const isPriority = cw > 0.08;
  if (priorityOnly !== isPriority) return null;
  if (!isPriority && !isCommercial) return null;

  const h0 = hash1(i * 131 + 17);
  const keepRate = isPriority ? (isCommercial ? 0.84 : 0.34) : 0.14;
  if (h0 > keepRate) return null;

  const groundElev = hf.height(b.x, b.z);
  if (!Number.isFinite(groundElev) || groundElev < 8 || groundElev > 240) return null;
  const baseY = groundElev + (b.ground ?? 0);

  const tallScale = b.h >= 12 ? 1.22 : 1.0;
  const sx = (0.96 + hash1(i * 73 + 5) * 0.28) * tallScale;
  const syRaw = (2.8 + hash1(i * 97 + 11) * 1.45) * tallScale;
  const sy = Math.min(syRaw, Math.max(1.8, b.h - 3.2));
  const sz = 0.28;
  const minMountRel = Math.max(3.0, sy * 0.5 + 1.8);
  const maxMountRel = b.h - sy * 0.5 - 0.9;
  if (maxMountRel < minMountRel) return null;

  const mountRel = Math.min(
    maxMountRel,
    Math.max(minMountRel, 4.3 + hash1(i * 59 + 3) * Math.max(0, Math.min(6.2, maxMountRel - 4.3))),
  );
  const mountY = baseY + mountRel;

  const cos = Math.cos(b.angle);
  const sin = Math.sin(b.angle);
  const faceStart = Math.floor(hash1(i * 223 + 31) * 4) & 3;
  const protrude = sx * 0.5 + 0.22;

  // Prefer faces overlooking an open street corridor (clear 8 m out) before falling back to tighter alley faces
  let fallbackCandidate: { px: number; pz: number; outX: number; outZ: number } | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const faceIdx = (faceStart + attempt) & 3;
    let lx = 0;
    let lz = 0;
    let outLx = 0;
    let outLz = 0;
    if (faceIdx === 0) { lz = b.d * 0.5 + protrude; outLz = 1; }
    else if (faceIdx === 1) { lz = -(b.d * 0.5 + protrude); outLz = -1; }
    else if (faceIdx === 2) { lx = b.w * 0.5 + protrude; outLx = 1; }
    else { lx = -(b.w * 0.5 + protrude); outLx = -1; }

    const px = b.x + cos * lx - sin * lz;
    const pz = b.z + sin * lx + cos * lz;
    if (guard.hitsBuilding(px, pz, sx * 0.5 + 0.2, b)) continue;
    const outX = cos * outLx - sin * outLz;
    const outZ = sin * outLx + cos * outLz;
    const streetFacing = guard.hitsCorridor(px + outX * 5.0, pz + outZ * 5.0, 2.0) || !guard.hitsBuilding(px + outX * 7.5, pz + outZ * 7.5, 1.5, b);
    if (!streetFacing) {
      fallbackCandidate ??= { px, pz, outX, outZ };
      continue;
    }
    if (!guard.claimSignSpot(px, pz)) continue;

    // Projecting blade sign: local +Z graphic face points along the street perpendicular to wall outward normal
    const yaw = Math.atan2(-outZ, outX);
    const cellIndex = Math.floor(hash1(i * 313 + 7) * 6) % 6;
    const cell = STREETLIFE_ATLAS_CELLS[cellIndex];
    return {
      kind: 'sign',
      cellIndex,
      x: px,
      y: mountY,
      z: pz,
      yaw,
      sx,
      sy,
      sz,
      emissive: cell.emissive,
      phase: hash1(i * 191 + 43),
      warmShift: (hash1(i * 277 + 19) - 0.5) * 0.16,
    };
  }
  if (fallbackCandidate && guard.claimSignSpot(fallbackCandidate.px, fallbackCandidate.pz)) {
    const yaw = Math.atan2(-fallbackCandidate.outZ, fallbackCandidate.outX);
    const cellIndex = Math.floor(hash1(i * 313 + 7) * 6) % 6;
    const cell = STREETLIFE_ATLAS_CELLS[cellIndex];
    return {
      kind: 'sign',
      cellIndex,
      x: fallbackCandidate.px,
      y: mountY,
      z: fallbackCandidate.pz,
      yaw,
      sx,
      sy,
      sz,
      emissive: cell.emissive,
      phase: hash1(i * 191 + 43),
      warmShift: (hash1(i * 277 + 19) - 0.5) * 0.16,
    };
  }
  return null;
}

function tryBuildSignOnPoly(
  p: PolyBuilding,
  i: number,
  priorityOnly: boolean,
  hf: Pick<Heightfield, 'height'>,
  guard: StreetlifeSpatialGuard,
): StreetlifeInstance | null {
  const ring = p.ring;
  const n = ring.length >> 1;
  if (n < 3 || p.h < 6.0 || p.h > 72) return null;

  let cx = 0;
  let cz = 0;
  for (let k = 0; k < n; k++) {
    cx += ring[k * 2];
    cz += ring[k * 2 + 1];
  }
  cx /= n;
  cz /= n;
  if (Math.abs(cx) > BASIN_LIMIT_M || Math.abs(cz) > BASIN_LIMIT_M) return null;

  const use = p.kind >> 2;
  const cw = commercialWeightAt(cx, cz);
  const isCommercial = use === USAGE.shop || use === USAGE.hotel || use === USAGE.office;
  const isPriority = cw > 0.08;
  if (priorityOnly !== isPriority) return null;
  if (!isPriority && !isCommercial) return null;

  const h0 = hash1(i * 157 + 29);
  const keepRate = isPriority ? (isCommercial ? 0.90 : 0.45) : 0.16;
  if (h0 > keepRate) return null;

  const groundElev = hf.height(cx, cz);
  if (!Number.isFinite(groundElev) || groundElev < 8 || groundElev > 240) return null;
  const baseY = groundElev + (p.ground ?? 0);

  // Prefer the exterior facade edge facing a road corridor (or open frontage) >= 5.5 m long
  let bestEdge = -1;
  let bestScore = -1;
  const startEdge = Math.floor(hash1(i * 109 + 13) * n) % n;
  for (let step = 0; step < n; step++) {
    const k = (startEdge + step) % n;
    const kn = (k + 1) % n;
    const ex = ring[kn * 2] - ring[k * 2];
    const ez = ring[kn * 2 + 1] - ring[k * 2 + 1];
    const len = Math.hypot(ex, ez);
    if (len < 5.5) continue;
    const emx = (ring[k * 2] + ring[kn * 2]) * 0.5;
    const emz = (ring[k * 2 + 1] + ring[kn * 2 + 1]) * 0.5;
    let ox = ez / len;
    let oz = -ex / len;
    if (pointInRing(emx + ox * 0.35, emz + oz * 0.35, ring)) {
      ox = -ox;
      oz = -oz;
    }
    const onStreet = guard.hitsCorridor(emx + ox * 5.5, emz + oz * 5.5, 2.2) ? 100 : 0;
    const openFront = !guard.hitsBuilding(emx + ox * 7.5, emz + oz * 7.5, 1.5) ? 25 : 0;
    const score = onStreet + openFront + Math.min(len, 24);
    if (score > bestScore) {
      bestScore = score;
      bestEdge = k;
    }
  }
  if (bestEdge < 0) return null;

  const ax = ring[bestEdge * 2];
  const az = ring[bestEdge * 2 + 1];
  const nextEdge = (bestEdge + 1) % n;
  const bx = ring[nextEdge * 2];
  const bz = ring[nextEdge * 2 + 1];
  const edx = bx - ax;
  const edz = bz - az;
  const elen = Math.hypot(edx, edz);
  if (elen < 5.5) return null;

  const mx = (ax + bx) * 0.5;
  const mz = (az + bz) * 0.5;
  let outX = edz / elen;
  let outZ = -edx / elen;
  if (pointInRing(mx + outX * 0.35, mz + outZ * 0.35, ring)) {
    outX = -outX;
    outZ = -outZ;
  }

  const tallScale = p.h >= 14 ? 1.25 : 1.05;
  const sx = (1.05 + hash1(i * 71 + 3) * 0.30) * tallScale;
  const syRaw = (3.1 + hash1(i * 113 + 7) * 1.5) * tallScale;
  const sy = Math.min(syRaw, Math.max(2.0, p.h - 3.4));
  const sz = 0.28;
  const minMountRel = Math.max(3.4, sy * 0.5 + 2.0);
  const maxMountRel = p.h - sy * 0.5 - 1.0;
  if (maxMountRel < minMountRel) return null;

  const mountRel = Math.min(
    maxMountRel,
    Math.max(minMountRel, 4.8 + hash1(i * 67 + 11) * Math.max(0, Math.min(8.5, maxMountRel - 4.8))),
  );
  const protrude = sx * 0.5 + 0.25;
  const px = mx + outX * protrude;
  const pz = mz + outZ * protrude;
  if (guard.hitsBuilding(px, pz, sx * 0.5 + 0.15)) return null;
  if (!guard.claimSignSpot(px, pz)) return null;

  const yaw = Math.atan2(-outZ, outX);
  const cellIndex = Math.floor(hash1(i * 337 + 13) * 6) % 6;
  const cell = STREETLIFE_ATLAS_CELLS[cellIndex];
  return {
    kind: 'sign',
    cellIndex,
    x: px,
    y: baseY + mountRel,
    z: pz,
    yaw,
    sx,
    sy,
    sz,
    emissive: cell.emissive,
    phase: hash1(i * 211 + 37),
    warmShift: (hash1(i * 293 + 23) - 0.5) * 0.16,
  };
}

function tryBuildParkingClusterAtSegment(
  f: LineFeature,
  i: number,
  s: number,
  hf: Pick<Heightfield, 'height'>,
  guard: StreetlifeSpatialGuard,
): StreetlifeInstance[] | null {
  const rank = Math.min(4, Math.max(0, f.attr & 0xf));
  const halfW = ROAD_HALF_W[rank];
  const ax = f.pts[s * 2];
  const az = f.pts[s * 2 + 1];
  const bx0 = f.pts[(s + 1) * 2];
  const bz0 = f.pts[(s + 1) * 2 + 1];
  const dx = bx0 - ax;
  const dz = bz0 - az;
  const segLen = Math.hypot(dx, dz);
  if (segLen < 18) return null;

  const mx = (ax + bx0) * 0.5;
  const mz = (az + bz0) * 0.5;
  if (Math.abs(mx) > BASIN_LIMIT_M || Math.abs(mz) > BASIN_LIMIT_M) return null;
  const cw = commercialWeightAt(mx, mz);
  const h = hash1(i * 179 + s * 61 + 23);
  if (h > (cw > 0.05 ? 0.36 : 0.09)) return null;

  const tx = dx / segLen;
  const tz = dz / segLen;
  const side = hash1(i * 89 + s * 37) < 0.5 ? 1 : -1;
  const nx = -tz * side;
  const nz = tx * side;

  // Offset stall center cleanly past the road edge (halfW + 0.9 m curb + 2.4 m half stall depth)
  const bayCenterDist = halfW + 3.6;
  const bx = mx + nx * bayCenterDist;
  const bz = mz + nz * bayCenterDist;
  if (guard.hitsWater(bx, bz, 3.2)) return null;
  if (guard.hitsCorridor(bx, bz, 2.55)) return null;
  if (guard.hitsBuilding(bx, bz, 3.0)) return null;

  const gy = hf.height(bx, bz);
  if (!Number.isFinite(gy) || gy < 10 || gy > 180) return null;

  const gyFwd = hf.height(bx + tx * 2.8, bz + tz * 2.8);
  const gyBack = hf.height(bx - tx * 2.8, bz - tz * 2.8);
  const gyOut = hf.height(bx + nx * 2.4, bz + nz * 2.4);
  const maxSlope = Math.max(Math.abs(gyFwd - gy), Math.abs(gyBack - gy), Math.abs(gyOut - gy));
  if (!Number.isFinite(maxSlope) || maxSlope > 0.24) return null;

  if (!guard.claimParkingSpot(bx, bz)) return null;

  // BoxGeometry +Y face has uv.y=1 (back curb/wheel-stop) at local -Z and uv.y=0 (open entrance) at local +Z.
  // Align local +Z toward (-nx, -nz) (facing the road) so open entrance meets the street and wheel-stop is at rear.
  const bayYaw = Math.atan2(-nx, -nz);
  const cluster: StreetlifeInstance[] = [];
  const parkingSignCell = STREETLIFE_ATLAS_CELLS[6];
  const parkingBayCell = STREETLIFE_ATLAS_CELLS[7];

  for (const offset of [-1.4, 1.4]) {
    const px = bx + tx * offset;
    const pz = bz + tz * offset;
    if (guard.hitsBuilding(px, pz, 2.65) || guard.hitsCorridor(px, pz, 2.45) || guard.hitsWater(px, pz, 2.6)) {
      continue;
    }
    const py = hf.height(px, pz);
    if (!Number.isFinite(py)) continue;
    cluster.push({
      kind: 'parkingBay',
      cellIndex: 7,
      x: px,
      y: py + 0.045,
      z: pz,
      yaw: bayYaw,
      sx: 2.5,
      sy: 0.09,
      sz: 4.8,
      emissive: parkingBayCell.emissive,
      phase: 0,
      warmShift: 0,
    });
  }

  if (cluster.length === 0) return null;

  const signX = bx - tx * 3.1 - nx * 1.4;
  const signZ = bz - tz * 3.1 - nz * 1.4;
  if (!guard.hitsBuilding(signX, signZ, 0.85) && !guard.hitsCorridor(signX, signZ, 0.75) && !guard.hitsWater(signX, signZ, 1.4)) {
    const syGround = hf.height(signX, signZ);
    if (Number.isFinite(syGround)) {
      cluster.push({
        kind: 'parkingSign',
        cellIndex: 6,
        x: signX,
        y: syGround + 1.45,
        z: signZ,
        yaw: Math.atan2(tx, tz),
        sx: 0.72,
        sy: 2.2,
        sz: 0.22,
        emissive: parkingSignCell.emissive,
        phase: hash1(i * 41 + s * 19),
        warmShift: -0.04,
      });
    }
  }

  return cluster;
}

/**
 * Deterministically interleave priority signs, outer signs, and coin-parking lot clusters
 * so every prefix `0..maxInstances` (Tier 1..4) preserves both shop signs and parking lots across districts.
 */
function interleaveStreetlifeStreams(
  prioritySigns: StreetlifeInstance[],
  outerSigns: StreetlifeInstance[],
  parkingClusters: StreetlifeInstance[][],
  cap: number,
): StreetlifeInstance[] {
  // Deterministic stride permutation so geographic ordering in buildings.bin does not drop whole wards on lower tiers
  const spread = <T>(arr: T[], salt: number): T[] => {
    const n = arr.length;
    if (n <= 1) return arr;
    const indexed = arr.map((item, idx) => ({ item, key: hash1(idx * 2654435761 + salt) }));
    indexed.sort((a, b) => a.key - b.key);
    return indexed.map((e) => e.item);
  };

  const pSigns = spread(prioritySigns, 17);
  const oSigns = spread(outerSigns, 53);
  const lots = spread(parkingClusters, 97);

  const out: StreetlifeInstance[] = [];
  let pi = 0;
  let oi = 0;
  let li = 0;
  while (out.length < cap && (pi < pSigns.length || oi < oSigns.length || li < lots.length)) {
    // 4 priority signs -> 1 outer sign -> 1 coin-parking lot cluster (keeps ~72% signs, ~28% parking at every tier)
    for (let k = 0; k < 4 && pi < pSigns.length && out.length < cap; k++) out.push(pSigns[pi++]);
    if (oi < oSigns.length && out.length < cap) out.push(oSigns[oi++]);
    if (li < lots.length) {
      const lot = lots[li++];
      if (out.length + lot.length <= cap) {
        for (let k = 0; k < lot.length; k++) out.push(lot[k]);
      }
    }
    if (pi >= pSigns.length && oi < oSigns.length && out.length < cap) {
      for (let k = 0; k < 3 && oi < oSigns.length && out.length < cap; k++) out.push(oSigns[oi++]);
    }
  }
  return out;
}

/**
 * Compute deterministic Kyoto streetlife placements synchronously (for unit tests and offline tools).
 */
export function computeStreetlifePlacements(
  hf: Pick<Heightfield, 'height'>,
  boxes: readonly BoxBuilding[],
  lines: readonly LineFeature[],
  maxInstancesOrOptions: number | StreetlifePlacementOptions = MAX_STREETLIFE_INSTANCES,
): StreetlifeInstance[] {
  const opts: StreetlifePlacementOptions =
    typeof maxInstancesOrOptions === 'number' ? { maxInstances: maxInstancesOrOptions } : maxInstancesOrOptions;
  const cap = Math.max(0, Math.min(MAX_STREETLIFE_INSTANCES, Math.floor(opts.maxInstances ?? MAX_STREETLIFE_INSTANCES)));
  if (cap === 0) return [];

  const guard = StreetlifeSpatialGuard.createSync(boxes, lines);
  const hostBoxes = opts.signHostBoxes ?? boxes;
  const hostPolys = opts.signHostPolys ?? [];
  const prioritySignCap = Math.floor(cap * 0.62);
  const outerSignCap = Math.floor(cap * 0.28);
  const maxLots = Math.max(1, Math.floor((cap * 0.34) / 3));

  const prioritySigns: StreetlifeInstance[] = [];
  const outerSigns: StreetlifeInstance[] = [];
  const parkingClusters: StreetlifeInstance[][] = [];

  // Coprime golden-ratio stride ensures uniform east-to-west coverage (Arashiyama, KUAS, Karasuma, Shijo-Kawaramachi, Gion, Kyoto Station, Fushimi)
  const polyStride = coprimeStride(hostPolys.length);
  const polyPriorityCap = Math.floor(prioritySignCap * 0.45);
  for (let step = 0; step < hostPolys.length && prioritySigns.length < polyPriorityCap; step++) {
    const i = (step * polyStride) % hostPolys.length;
    const s = tryBuildSignOnPoly(hostPolys[i], i, true, hf, guard);
    if (s) prioritySigns.push(s);
  }
  const boxStride = coprimeStride(hostBoxes.length);
  for (let step = 0; step < hostBoxes.length && prioritySigns.length < prioritySignCap; step++) {
    const i = (step * boxStride) % hostBoxes.length;
    const s = tryBuildSignOnBuilding(hostBoxes[i], i, true, hf, guard);
    if (s) prioritySigns.push(s);
  }
  for (let step = 0; step < hostPolys.length && outerSigns.length < Math.floor(outerSignCap * 0.4); step++) {
    const i = (step * polyStride) % hostPolys.length;
    const s = tryBuildSignOnPoly(hostPolys[i], i, false, hf, guard);
    if (s) outerSigns.push(s);
  }
  for (let step = 0; step < hostBoxes.length && outerSigns.length < outerSignCap; step++) {
    const i = (step * boxStride) % hostBoxes.length;
    const s = tryBuildSignOnBuilding(hostBoxes[i], i, false, hf, guard);
    if (s) outerSigns.push(s);
  }
  const lineStride = coprimeStride(lines.length);
  for (let step = 0; step < lines.length && parkingClusters.length < maxLots; step++) {
    const i = (step * lineStride) % lines.length;
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const rank = Math.min(4, Math.max(0, f.attr & 0xf));
    const vertCount = f.pts.length >> 1;
    if (rank < 2 || vertCount < 2) continue;
    for (let s = 0; s + 1 < vertCount && parkingClusters.length < maxLots; s++) {
      const lot = tryBuildParkingClusterAtSegment(f, i, s, hf, guard);
      if (lot) parkingClusters.push(lot);
    }
  }

  return interleaveStreetlifeStreams(prioritySigns, outerSigns, parkingClusters, cap);
}

/**
 * Cooperative async version of `computeStreetlifePlacements` yielding <= 3 ms slices.
 */
async function computeStreetlifePlacementsAsync(
  hf: Pick<Heightfield, 'height'>,
  boxes: readonly BoxBuilding[],
  lines: readonly LineFeature[],
  opts: StreetlifePlacementOptions,
  yieldSlice: () => Promise<void>,
): Promise<StreetlifeInstance[]> {
  const cap = Math.max(0, Math.min(MAX_STREETLIFE_INSTANCES, Math.floor(opts.maxInstances ?? MAX_STREETLIFE_INSTANCES)));
  if (cap === 0) return [];

  const guard = await StreetlifeSpatialGuard.createAsync(boxes, lines, yieldSlice);
  const hostBoxes = opts.signHostBoxes ?? boxes;
  const hostPolys = opts.signHostPolys ?? [];
  const prioritySignCap = Math.floor(cap * 0.62);
  const outerSignCap = Math.floor(cap * 0.28);
  const maxLots = Math.max(1, Math.floor((cap * 0.34) / 3));

  const prioritySigns: StreetlifeInstance[] = [];
  const outerSigns: StreetlifeInstance[] = [];
  const parkingClusters: StreetlifeInstance[][] = [];

  const polyStride = coprimeStride(hostPolys.length);
  const polyPriorityCap = Math.floor(prioritySignCap * 0.45);
  let sliceStart = performance.now();
  for (let step = 0; step < hostPolys.length && prioritySigns.length < polyPriorityCap; step++) {
    const i = (step * polyStride) % hostPolys.length;
    const s = tryBuildSignOnPoly(hostPolys[i], i, true, hf, guard);
    if (s) prioritySigns.push(s);
    if ((step & 255) === 255 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  const boxStride = coprimeStride(hostBoxes.length);
  for (let step = 0; step < hostBoxes.length && prioritySigns.length < prioritySignCap; step++) {
    const i = (step * boxStride) % hostBoxes.length;
    const s = tryBuildSignOnBuilding(hostBoxes[i], i, true, hf, guard);
    if (s) prioritySigns.push(s);
    if ((step & 255) === 255 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  for (let step = 0; step < hostPolys.length && outerSigns.length < Math.floor(outerSignCap * 0.4); step++) {
    const i = (step * polyStride) % hostPolys.length;
    const s = tryBuildSignOnPoly(hostPolys[i], i, false, hf, guard);
    if (s) outerSigns.push(s);
    if ((step & 255) === 255 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  for (let step = 0; step < hostBoxes.length && outerSigns.length < outerSignCap; step++) {
    const i = (step * boxStride) % hostBoxes.length;
    const s = tryBuildSignOnBuilding(hostBoxes[i], i, false, hf, guard);
    if (s) outerSigns.push(s);
    if ((step & 255) === 255 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  const lineStride = coprimeStride(lines.length);
  for (let step = 0; step < lines.length && parkingClusters.length < maxLots; step++) {
    const i = (step * lineStride) % lines.length;
    const f = lines[i];
    if (f.kind === LINE.road) {
      const rank = Math.min(4, Math.max(0, f.attr & 0xf));
      const vertCount = f.pts.length >> 1;
      if (rank >= 2 && vertCount >= 2) {
        for (let s = 0; s + 1 < vertCount && parkingClusters.length < maxLots; s++) {
          const lot = tryBuildParkingClusterAtSegment(f, i, s, hf, guard);
          if (lot) parkingClusters.push(lot);
        }
      }
    }
    if ((step & 63) === 63 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }

  return interleaveStreetlifeStreams(prioritySigns, outerSigns, parkingClusters, cap);
}

/**
 * Paint the procedural 1024x512 Japanese streetlife graphic atlas (6 Kyoto shop signs,
 * 1 illuminated 24h coin-parking P-sign, and 1 asphalt parking bay pad).
 */
export function createStreetlifeAtlasTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([220, 210, 195, 255, 45, 50, 56, 255, 45, 50, 56, 255, 220, 210, 195, 255]);
    const fallback = new THREE.DataTexture(data, 2, 2, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([200, 190, 180, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const cw = 256;
  const ch = 256;

  for (let i = 0; i < STREETLIFE_ATLAS_CELLS.length; i++) {
    const cell = STREETLIFE_ATLAS_CELLS[i];
    const x0 = cell.col * cw;
    const y0 = cell.row * ch;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, cw, ch);
    ctx.clip();

    if (cell.kind === 'parkingBay') {
      // Dark weathered Kyoto asphalt bay with crisp white stall bracket & concrete wheel-stop
      ctx.fillStyle = '#2d3138';
      ctx.fillRect(x0, y0, cw, ch);
      for (let g = 0; g < 160; g++) {
        const gx = x0 + hash1(g * 31 + 3) * cw;
        const gy = y0 + hash1(g * 71 + 9) * ch;
        ctx.fillStyle = g % 2 === 0 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.08)';
        ctx.fillRect(gx, gy, 4, 4);
      }
      // Crisp white painted parking bay U-frame (closed rear at top of cell, open street entry at bottom)
      ctx.strokeStyle = '#eceff2';
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(x0 + 22, y0 + ch - 14);
      ctx.lineTo(x0 + 22, y0 + 22);
      ctx.lineTo(x0 + cw - 22, y0 + 22);
      ctx.lineTo(x0 + cw - 22, y0 + ch - 14);
      ctx.stroke();

      // Concrete wheel-stop curb near rear of stall with yellow caution ends
      ctx.fillStyle = '#b4b8bd';
      ctx.fillRect(x0 + 46, y0 + 46, cw - 92, 18);
      ctx.fillStyle = '#dfb73d';
      ctx.fillRect(x0 + 46, y0 + 46, 24, 18);
      ctx.fillRect(x0 + cw - 70, y0 + 46, 24, 18);

      // Subtle painted 'P' stencil readable from street approach
      ctx.fillStyle = 'rgba(236, 239, 242, 0.72)';
      ctx.font = '700 82px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('P', x0 + cw * 0.5, y0 + ch * 0.62);
    } else if (cell.kind === 'parkingSign') {
      // Japanese 24H Coin Parking illuminated vertical cabinet with padded gutter
      ctx.fillStyle = cell.bg;
      ctx.fillRect(x0, y0, cw, ch);
      ctx.strokeStyle = cell.border;
      ctx.lineWidth = 10;
      ctx.strokeRect(x0 + 16, y0 + 16, cw - 32, ch - 32);

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x0 + cw * 0.5, y0 + 84, 46, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#144385';
      ctx.font = '800 68px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('P', x0 + cw * 0.5, y0 + 88);

      ctx.fillStyle = '#f5c736';
      ctx.fillRect(x0 + 32, y0 + 144, cw - 64, 28);
      ctx.fillStyle = '#172333';
      ctx.font = '800 21px sans-serif';
      ctx.fillText('24H COIN', x0 + cw * 0.5, y0 + 159);

      ctx.fillStyle = '#0d2318';
      ctx.fillRect(x0 + 48, y0 + 182, cw - 96, 46);
      ctx.strokeStyle = '#3ef086';
      ctx.lineWidth = 4;
      ctx.strokeRect(x0 + 50, y0 + 184, cw - 100, 42);
      ctx.fillStyle = '#47ff94';
      ctx.font = '800 34px sans-serif';
      ctx.fillText('空', x0 + cw * 0.5, y0 + 207);
    } else {
      // Kyoto vertical commercial projecting lightbox signboard with 16 px solid bleed-safe gutter
      ctx.fillStyle = cell.bg;
      ctx.fillRect(x0, y0, cw, ch);

      // Subtle vertical acrylic diffuser sheen inside the cabinet frame
      const grad = ctx.createLinearGradient(x0 + 16, y0 + 16, x0 + cw - 16, y0 + ch - 16);
      grad.addColorStop(0, 'rgba(255, 250, 240, 0.12)');
      grad.addColorStop(0.55, 'rgba(255, 250, 240, 0.0)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0.14)');
      ctx.fillStyle = grad;
      ctx.fillRect(x0 + 16, y0 + 16, cw - 32, ch - 32);

      ctx.strokeStyle = cell.border;
      ctx.lineWidth = 9;
      ctx.strokeRect(x0 + 16, y0 + 16, cw - 32, ch - 32);
      ctx.strokeStyle = cell.accent;
      ctx.lineWidth = 3;
      ctx.strokeRect(x0 + 26, y0 + 26, cw - 52, ch - 52);

      // Corner bracket accents for crisp architectural framing
      ctx.fillStyle = cell.accent;
      ctx.fillRect(x0 + 24, y0 + 24, 14, 4);
      ctx.fillRect(x0 + cw - 38, y0 + 24, 14, 4);
      ctx.fillRect(x0 + 24, y0 + ch - 28, 14, 4);
      ctx.fillRect(x0 + cw - 38, y0 + ch - 28, 14, 4);

      ctx.fillStyle = cell.accent;
      ctx.beginPath();
      ctx.arc(x0 + cw * 0.5, y0 + 54, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = cell.bg;
      ctx.beginPath();
      ctx.arc(x0 + cw * 0.5, y0 + 54, 6.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.font = '800 56px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const chars = Array.from(cell.jpMain);
      if (chars.length >= 2) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
        ctx.fillText(chars[0], x0 + cw * 0.5 + 2, y0 + 110);
        ctx.fillText(chars[1], x0 + cw * 0.5 + 2, y0 + 166);
        ctx.fillStyle = cell.text;
        ctx.fillText(chars[0], x0 + cw * 0.5, y0 + 108);
        ctx.fillText(chars[1], x0 + cw * 0.5, y0 + 164);
      } else {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
        ctx.fillText(cell.jpMain, x0 + cw * 0.5 + 2, y0 + 138);
        ctx.fillStyle = cell.text;
        ctx.fillText(cell.jpMain, x0 + cw * 0.5, y0 + 136);
      }

      ctx.fillStyle = cell.accent;
      ctx.fillRect(x0 + 36, y0 + 199, cw - 72, 24);
      ctx.fillStyle = cell.bg;
      ctx.font = '800 14px sans-serif';
      ctx.fillText(cell.sub, x0 + cw * 0.5, y0 + 212);
    }

    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export const STREETLIFE_VERTEX_GLSL = /* glsl */ `
attribute vec4 aAtlasRect;
attribute vec4 aSignProps;

uniform float uCullDist;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUv;
varying vec4 vAtlasRect;
varying vec4 vSignProps;
varying float vFaceMask;
varying float vDist;

void main() {
  vec3 instPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec2 dCamXZ = instPos.xz - cameraPosition.xz;
  float camDist2 = dot(dCamXZ, dCamXZ);
  float cullR = max(uCullDist, 1.0);
  if (camDist2 > cullR * cullR) {
    vWorldPos = instPos;
    vNormal = vec3(0.0, 1.0, 0.0);
    vUv = uv;
    vAtlasRect = aAtlasRect;
    vSignProps = aSignProps;
    vFaceMask = 0.0;
    vDist = cullR;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float dist = sqrt(camDist2);
  float fadeScale = 1.0 - smoothstep(cullR * 0.78, cullR, dist);
  vec3 scaledPos = position * fadeScale;

  vec4 wp = modelMatrix * instanceMatrix * vec4(scaledPos, 1.0);
  vWorldPos = wp.xyz;
  vDist = dist;

  // Inverse-transpose world normal under non-uniform box scaling: R * S * (S^-2 * n) = R * S^-1 * n
  vec3 colScale = vec3(
    length(instanceMatrix[0].xyz),
    length(instanceMatrix[1].xyz),
    length(instanceMatrix[2].xyz)
  );
  vec3 localN = normal / max(colScale * colScale, vec3(1e-8));
  vNormal = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * localN));

  vUv = uv;
  vAtlasRect = aAtlasRect;
  vSignProps = aSignProps;
  // Vertical signboards display graphics on +Z/-Z broad faces; horizontal parking slabs on +Y top face
  vFaceMask = aSignProps.w > 0.5
    ? step(0.5, normal.y)
    : step(0.5, abs(normal.z));

  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

export const STREETLIFE_FRAGMENT_GLSL = /* glsl */ `
${ENV_GLSL}
${SHADOW_GLSL}
${VALLEY_MIST_GLSL}
${SURFACE_WEATHER_GLSL}

uniform sampler2D uAtlas;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUv;
varying vec4 vAtlasRect;
varying vec4 vSignProps;
varying float vFaceMask;
varying float vDist;

void main() {
  vec3 n = normalize(vNormal);
  // Distance-adaptive inset keeps higher mip taps strictly inside each padded 256x256 cell
  float inset = mix(0.025, 0.085, smoothstep(55.0, 240.0, vDist));
  vec2 uvInset = clamp(vUv, vec2(inset), vec2(1.0 - inset));
  vec2 atlasUv = vAtlasRect.xy + uvInset * vAtlasRect.zw;

  vec3 texCol = texture2D(uAtlas, atlasUv).rgb;
  // Housing frame on sign sides (dark anodized charcoal) or asphalt curb on parking slab sides
  vec3 frameCol = vSignProps.w > 0.5 ? vec3(0.08, 0.085, 0.092) : vec3(0.045, 0.052, 0.062);
  vec3 albedo = mix(frameCol, texCol, vFaceMask);

  // Subtle winter frost on upward-facing tops of sign cabinets & parking slabs
  float upN = max(0.0, n.y);
  float snowCov = clamp(uSnow * uSnowLatScale * upN * 0.65, 0.0, 0.85);
  albedo = mix(albedo, vec3(0.84, 0.87, 0.92), snowCov);

  float sh = sunShadow(vWorldPos, n);
  vec3 lit = shade(albedo, n, vWorldPos, sh);
  lit = applySurfaceRainWeather(lit, albedo, n, vWorldPos, sh, snowCov);

  // Dusk/night backlit signboard glow (0 during bright day so signs never trigger daytime bloom)
  float nightOn = smoothstep(0.10, 0.68, uCity);
  // Subtle opening-hours variety: late night after 01:00 dims a fraction of non-24h shop signs
  float lateNight = smoothstep(0.5, 1.8, uClock) * (1.0 - smoothstep(4.2, 5.4, uClock));
  float openMask = mix(1.0, step(0.32, vSignProps.y), lateNight * (1.0 - step(1.38, vSignProps.x)));
  vec3 warmTint = vec3(1.0 + vSignProps.z * 0.6, 1.0, 1.0 - vSignProps.z * 0.5);
  vec3 emit = texCol * warmTint * (vSignProps.x * vFaceMask * nightOn * openMask);

  // Softly compress peak night radiance so neon signs pop cleanly with controlled bloom
  float ePeak = max(max(emit.r, emit.g), emit.b);
  if (ePeak > 1.65) emit *= 1.65 / ePeak;

  vec3 col = applyHaze(lit, emit, vWorldPos);
  col = applyValleyMistEmit(col, emit, vWorldPos);
  gl_FragColor = vec4(col, 1.0);
}
`;

async function createStreetlifeMeshAsync(
  env: Env,
  instances: readonly StreetlifeInstance[],
  initialTier: number,
  hf: Pick<Heightfield, 'height'>,
  yieldSlice: () => Promise<void>,
): Promise<StreetlifeAtlasResult> {
  const group = new THREE.Group();
  group.name = 'kyoto-streetlife-atlas';

  if (instances.length === 0) {
    return {
      group,
      mesh: null,
      count: 0,
      update() {},
      setQualityTier() {},
      dispose() {},
    };
  }

  const baseGeo = new THREE.BoxGeometry(1, 1, 1);
  const count = instances.length;
  const atlasRectArr = new Float32Array(count * 4);
  const signPropsArr = new Float32Array(count * 4);

  const du = 1 / STREETLIFE_ATLAS_COLS;
  const dv = 1 / STREETLIFE_ATLAS_ROWS;
  for (let i = 0; i < count; i++) {
    const inst = instances[i];
    const cell = STREETLIFE_ATLAS_CELLS[inst.cellIndex] ?? STREETLIFE_ATLAS_CELLS[0];
    atlasRectArr[i * 4 + 0] = cell.col * du;
    atlasRectArr[i * 4 + 1] = (STREETLIFE_ATLAS_ROWS - 1 - cell.row) * dv;
    atlasRectArr[i * 4 + 2] = du;
    atlasRectArr[i * 4 + 3] = dv;

    signPropsArr[i * 4 + 0] = inst.emissive;
    signPropsArr[i * 4 + 1] = inst.phase;
    signPropsArr[i * 4 + 2] = inst.warmShift;
    signPropsArr[i * 4 + 3] = inst.kind === 'parkingBay' ? 1.0 : 0.0;
  }

  const atlasRectAttr = new THREE.InstancedBufferAttribute(atlasRectArr, 4);
  const signPropsAttr = new THREE.InstancedBufferAttribute(signPropsArr, 4);
  baseGeo.setAttribute('aAtlasRect', atlasRectAttr);
  baseGeo.setAttribute('aSignProps', signPropsAttr);
  releaseGeometryOnUpload(baseGeo);

  const atlasTex = createStreetlifeAtlasTexture();
  await yieldSlice();

  const initialBudget = streetlifeBudgetForTier(initialTier);
  const uCullDist = { value: initialBudget.maxRadius };

  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uAtlas: { value: atlasTex },
      uCullDist,
    },
    vertexShader: STREETLIFE_VERTEX_GLSL,
    fragmentShader: STREETLIFE_FRAGMENT_GLSL,
    depthWrite: true,
    depthTest: true,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.InstancedMesh(baseGeo, material, count);
  mesh.name = 'kyoto-streetlife-instanced';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;

  const dummy = new THREE.Object3D();
  let sliceStart = performance.now();
  for (let i = 0; i < count; i++) {
    const inst = instances[i];
    dummy.position.set(inst.x, inst.y, inst.z);
    dummy.rotation.set(0, inst.yaw, 0);
    dummy.scale.set(inst.sx, inst.sy, inst.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    if ((i & 511) === 511 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  releaseAttributeOnUpload(mesh.instanceMatrix);

  let disposed = false;
  let highAltitudeHidden = false;
  let outOfBasinHidden = false;
  let lastCamX = Number.NaN;
  let lastCamY = Number.NaN;
  let lastCamZ = Number.NaN;

  const applyBudget = (tier: number) => {
    const b = streetlifeBudgetForTier(tier);
    uCullDist.value = b.maxRadius;
    mesh.count = Math.min(count, b.maxInstances);
    mesh.visible = mesh.count > 0 && !highAltitudeHidden && !outOfBasinHidden;
  };

  applyBudget(initialTier);
  group.add(mesh);

  return {
    group,
    mesh,
    count,
    setQualityTier(tier: number) {
      if (disposed) return;
      applyBudget(tier);
    },
    update(camPos: THREE.Vector3) {
      if (disposed) return;
      const cx = camPos.x;
      const cy = camPos.y;
      const cz = camPos.z;
      const dx = cx - lastCamX;
      const dy = cy - lastCamY;
      const dz = cz - lastCamZ;
      if (dx * dx + dz * dz <= CAM_MOVE_THRESH_SQ && dy * dy <= CAM_MOVE_THRESH_SQ) return;
      lastCamX = cx;
      lastCamY = cy;
      lastCamZ = cz;

      outOfBasinHidden = Math.abs(cx) > BASIN_LIMIT_M + 400 || Math.abs(cz) > BASIN_LIMIT_M + 400;
      if (outOfBasinHidden) {
        mesh.visible = false;
        return;
      }

      const groundY = hf.height(cx, cz);
      const agl = cy - (Number.isFinite(groundY) ? groundY : 0);
      highAltitudeHidden = highAltitudeHidden ? agl > HIGH_ALT_SHOW_M : agl > HIGH_ALT_HIDE_M;
      mesh.visible = mesh.count > 0 && !highAltitudeHidden;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.removeFromParent();
      mesh.dispose();
      baseGeo.dispose();
      material.dispose();
      const img = atlasTex.image as { width?: number; height?: number } | undefined;
      if (img && typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) {
        img.width = 0;
        img.height = 0;
      }
      atlasTex.dispose();
    },
  };
}

/**
 * Cooperative async post-open builder for Kyoto 1-DC streetlife signboards & parking atlas.
 * Yields <= 3 ms frame slices so initial opening and camera interaction stay smooth.
 */
export async function buildStreetlifeAtlasAsync(
  env: Env,
  hf: Pick<Heightfield, 'height'>,
  boxes: readonly BoxBuilding[],
  lines: readonly LineFeature[],
  tier: number,
  optionsOrYield?: StreetlifePlacementOptions | (() => Promise<void>),
  yieldSliceArg?: () => Promise<void>,
): Promise<StreetlifeAtlasResult> {
  const opts: StreetlifePlacementOptions =
    typeof optionsOrYield === 'function' ? {} : (optionsOrYield ?? {});
  const yieldSlice =
    typeof optionsOrYield === 'function'
      ? optionsOrYield
      : (yieldSliceArg ?? (() => yieldFrameWork(3)));

  const budget = streetlifeBudgetForTier(tier);
  if (budget.maxInstances <= 0) {
    return createStreetlifeMeshAsync(env, [], tier, hf, yieldSlice);
  }
  const placements = await computeStreetlifePlacementsAsync(
    hf,
    boxes,
    lines,
    { ...opts, maxInstances: opts.maxInstances ?? MAX_STREETLIFE_INSTANCES },
    yieldSlice,
  );
  return createStreetlifeMeshAsync(env, placements, tier, hf, yieldSlice);
}
