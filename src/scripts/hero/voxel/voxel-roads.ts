import * as THREE from 'three';
import type { Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { LINE, type LineFeature } from '../lines-data.ts';
import { releaseGeometryOnUpload } from '../geometry-memory.ts';
import { hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { hash1 } from '../util.ts';
import { voxelMeshToGeometry } from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VoxelLightRig, createVoxelMaterial } from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';

/** Road widths in metres per GSI width rank (0..4), matching `roads.ts`. */
export const VOXEL_ROAD_WIDTH = [3, 4.5, 9, 16, 24] as const;

/** Spatial tile edge length in metres. */
export const ROAD_TILE_SIZE = 400;

/** Active camera visibility radius (point-to-tile-AABB distance) in metres. */
export const ROAD_TILE_VISIBLE_RADIUS = 520;

/** Maximum cached hidden tile geometries kept in memory during long flights. */
const MAX_CACHED_ROAD_TILES = 64;

/** Map adaptive quality tier (0..4+) to the maximum resident 400 m road tile geometry cache size. */
export function roadTileCacheCapForTier(tier: number): number {
  const t = Number.isFinite(tier) ? Math.floor(tier) : 3;
  if (t <= 0) return 0;
  if (t === 1) return 20;
  if (t === 2) return 36;
  return MAX_CACHED_ROAD_TILES;
}

/** Minimum horizontal camera movement (metres) before re-evaluating visible road tiles when no builds are pending. */
export const ROAD_TILE_UPDATE_THRESHOLD = 20;

/** AGL altitude (metres) above which sub-pixel 5-15 cm 3D road marks hide & defer tile builds. */
export const ROAD_HIGH_ALTITUDE_HIDE_AGL = 260;

const roadTileKey = (tx: number, tz: number): number => (tx + 32768) * 65536 + (tz + 32768);

/** Crosswalk zebra stripe dimensions matching Japanese road marking geometry. */
export const CROSSWALK_BAR_WIDTH = 0.45;
export const CROSSWALK_BAR_HEIGHT = 0.08;
export const CROSSWALK_BAR_LENGTH = 2.8;
export const CROSSWALK_BAR_SPACING = 0.90;

/** Amber Japanese no-passing center median color (linear RGB, bloom-safe <= 0.80). */
const LANE_AMBER_RGB: LinearRGB = [0.68, 0.43, 0.075];

export type RoadHeightFn = (x: number, z: number, dx: number, dz: number) => number;
export type HeightfieldRoadLike = Pick<Heightfield, 'height'>;
export type BuildingFootprintFn = (x: number, z: number) => boolean;

export interface ClampedSideClearance {
  /** Clear carriageway half-width toward this side (m). */
  half: number;
  /** Whether a raised curb fits cleanly without colliding with a building facade. */
  curb: boolean;
  /** Clear pedestrian sidewalk width outside the curb on this side (m; 0 when pinched tight). */
  walk: number;
}

/**
 * Split a side's total building-facade clearance `totalClear` into carriageway half-width,
 * curb presence, and sidewalk width so roads, lane lines, curbs & sidewalks fit flush against
 * real building walls without ever jutting into a building.
 */
export function resolveClampedSideClearance(
  totalClear: number,
  rank: number,
  nominalHalfW: number,
  curbW: number,
  nominalWalkW: number,
): ClampedSideClearance {
  const avail = Math.max(0, totalClear - 0.12);
  if (avail >= nominalHalfW + curbW + nominalWalkW) {
    return { half: nominalHalfW, curb: true, walk: nominalWalkW };
  }
  if (rank >= 2 && avail >= 5.0) {
    // Narrowed urban street (e.g. Uzumasa Sanjo-dori): preserve a clean sidewalk + curb inside building facades
    const walk = Math.min(nominalWalkW, Math.max(1.1, (avail - 4.0) * 0.40));
    const half = Math.min(nominalHalfW, Math.max(2.5, avail - curbW - walk));
    const remWalk = Math.max(0, Math.min(walk, avail - half - curbW));
    return { half, curb: avail >= half + curbW, walk: remWalk >= 0.35 ? remWalk : 0 };
  }
  if (avail >= 2.2) {
    const curb = avail >= 2.8;
    const half = Math.min(nominalHalfW, Math.max(1.5, avail - (curb ? curbW : 0)));
    return { half, curb, walk: 0 };
  }
  return { half: Math.max(0, avail), curb: false, walk: 0 };
}

/**
 * Probe lateral clearance from a road span centerline toward left (`sideSign = -1`) or right (`+1`)
 * against `isBuilding` across 5 longitudinal stations, returning the tightest building distance.
 */
export function probeSpanSideClearance(
  mx: number,
  mz: number,
  ux: number,
  uz: number,
  len: number,
  sideSign: -1 | 1,
  maxProbe: number,
  isBuilding: BuildingFootprintFn,
): number {
  const rx = uz * sideSign;
  const rz = -ux * sideSign;
  let minHit = maxProbe;
  const stations = len > 6 ? [-0.49, -0.25, 0, 0.25, 0.49] : [-0.48, 0, 0.48];
  for (let si = 0; si < stations.length; si++) {
    const a = len * stations[si];
    const sx = mx + ux * a;
    const sz = mz + uz * a;
    for (let d = 0.5; d < minHit; d += 0.5) {
      if (isBuilding(sx + rx * d, sz + rz * d)) {
        // Conservative lower bound: last strictly clear step is `d - 0.5`
        minHit = Math.max(0, d - 0.5);
        break;
      }
    }
  }
  return minHit;
}

/**
 * Apply a monotonic morphological envelope minimum along contiguous co-directional sub-spans of a
 * road polyline (`+/-2` spans ≈ 48 m window) so narrow driveway/alley gaps between roadside buildings
 * never cause sawtooth road bulges while guaranteeing `smoothed[k] <= raw[k]` everywhere.
 */
export function smoothPolylineClearances(
  spans: readonly { ux: number; uz: number }[],
  raw: readonly number[],
  windowRadius = 2,
): number[] {
  const n = raw.length;
  const out = new Array<number>(n);
  for (let k = 0; k < n; k++) {
    let env = raw[k];
    const ukx = spans[k].ux;
    const ukz = spans[k].uz;
    const lo = Math.max(0, k - windowRadius);
    const hi = Math.min(n - 1, k + windowRadius);
    for (let j = lo; j <= hi; j++) {
      if (j === k) continue;
      if (spans[j].ux * ukx + spans[j].uz * ukz > 0.85 && raw[j] < env) {
        env = raw[j];
      }
    }
    out[k] = env;
  }
  return out;
}

export type HistoricCobbleZoneId =
  | 'pontocho'
  | 'hanamikoji-gion'
  | 'kiyomizu-zaka'
  | 'shijo-promenade'
  | 'sanjo-teramachi';

interface CobbleZoneBox {
  readonly id: HistoricCobbleZoneId;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

/**
 * Historic Kyoto stone-paved (`石畳`) street & promenade districts in local Kyoto metres
 * (origin at Shijo-Karasuma; verified against `gion-streetscape.ts`, `kawaramachi-facades.ts`, `bridges.ts`, `spots.ts`).
 */
export const HISTORIC_COBBLE_ZONES: readonly CobbleZoneBox[] = [
  // Pontocho & Kiyamachi-dori lantern alleys between Sanjo and Shijo west of Kamo River
  { id: 'pontocho', minX: 945, minZ: -635, maxX: 1068, maxZ: 15 },
  // Gion, Hanamikoji-dori, Gion Shinbashi & Shirakawa historic machiya district
  { id: 'hanamikoji-gion', minX: 1145, minZ: -265, maxX: 1685, maxZ: 325 },
  // Kiyomizu-zaka, Sannenzaka (産寧坂), Ninenzaka (二年坂) & Yasaka-dori pagoda approach
  { id: 'kiyomizu-zaka', minX: 1515, minZ: 315, maxX: 2325, maxZ: 1085 },
  // Shijo-dori historic shopping promenade (Karasuma -> Kawaramachi -> Gion Yasaka)
  { id: 'shijo-promenade', minX: -80, minZ: -95, maxX: 1650, maxZ: 68 },
  // Sanjo-dori historic brick/stone street & Teramachi / Shinkyogoku shopping arcades
  { id: 'sanjo-teramachi', minX: -60, minZ: -670, maxX: 1260, maxZ: -525 },
] as const;

/** Check whether `(x, z)` lies inside one of Kyoto's historic stone-paving (`石畳`) zones. */
export function getHistoricCobbleZone(x: number, z: number): HistoricCobbleZoneId | null {
  for (let i = 0; i < HISTORIC_COBBLE_ZONES.length; i++) {
    const zBox = HISTORIC_COBBLE_ZONES[i];
    if (x >= zBox.minX && x <= zBox.maxX && z >= zBox.minZ && z <= zBox.maxZ) {
      return zBox.id;
    }
  }
  // Teramachi / Shinkyogoku N-S connector arcade between Sanjo and Shijo
  if (x >= 555 && x <= 825 && z >= -530 && z <= 40) {
    return 'sanjo-teramachi';
  }
  return null;
}

export function isHistoricCobbleZone(x: number, z: number): boolean {
  return getHistoricCobbleZone(x, z) !== null;
}

export interface RoadIntersectionArm {
  /** Outward unit direction `(ux, uz)` away from the junction center. */
  ux: number;
  uz: number;
  rank: number;
  width: number;
  /** Setback distance from `(x, z)` to the center of the crosswalk zebra band in metres. */
  setback: number;
  /** Crosswalk center in world XZ metres. */
  crosswalkX: number;
  crosswalkZ: number;
  /** Number of 0.45 m raised zebra bars placed across this arm. */
  barCount: number;
}

export interface RoadIntersection {
  x: number;
  z: number;
  /** Radius around `(x, z)` cleared of curbs and lane dashes so cross-traffic & crosswalks stay unobstructed. */
  clearRadius: number;
  arms: RoadIntersectionArm[];
}

interface RawRoadSeg {
  featureIdx: number;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  ux: number;
  uz: number;
  len: number;
  rank: number;
  width: number;
}

interface CandidateArm {
  ux: number;
  uz: number;
  rank: number;
  width: number;
}

interface CandidateNode {
  x: number;
  z: number;
  arms: CandidateArm[];
}

function evalRoadSurfaceY(
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  x: number,
  z: number,
  ux: number,
  uz: number,
): { y: number; elevated: boolean } {
  const g = hf.height(x, z);
  const base = Number.isFinite(g) ? g : 0;
  if (!roadHeight) return { y: base, elevated: false };
  const rh = roadHeight(x, z, ux, uz);
  if (Number.isFinite(rh) && rh > base + 0.05) {
    return { y: rh, elevated: rh > base + 1.15 };
  }
  return { y: base, elevated: false };
}

const ROAD_ASYNC_SLICE_MS = 3;

function shouldYieldRoadSlice(sliceStart: number): boolean {
  const elapsed = performance.now() - sliceStart;
  return elapsed >= ROAD_ASYNC_SLICE_MS || !hasFrameBudget(elapsed);
}

function addArmsForSegAt(arms: CandidateArm[], s: RawRoadSeg, tParam: number): void {
  const epsT = Math.min(0.18, 2.2 / s.len);
  if (tParam <= 1 - epsT) {
    arms.push({ ux: s.ux, uz: s.uz, rank: s.rank, width: s.width });
  }
  if (tParam >= epsT) {
    arms.push({ ux: -s.ux, uz: -s.uz, rank: s.rank, width: s.width });
  }
}

function testMajorSegPair(
  sA: RawRoadSeg,
  sB: RawRoadSeg,
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  candidates: CandidateNode[],
): void {
  // Skip adjacent segments of the same polyline that merely bend smoothly
  const crossDir = sA.ux * sB.uz - sA.uz * sB.ux;
  const absSin = Math.abs(crossDir);
  if (sA.featureIdx === sB.featureIdx) {
    const shareEnd =
      Math.hypot(sA.ax - sB.bx, sA.az - sB.bz) < 0.5 ||
      Math.hypot(sA.bx - sB.ax, sA.bz - sB.az) < 0.5;
    if (shareEnd) return;
  }

  // Fast AABB reject with 1.8 m node snap tolerance
  if (
    Math.max(sA.ax, sA.bx) + 1.8 < Math.min(sB.ax, sB.bx) ||
    Math.max(sB.ax, sB.bx) + 1.8 < Math.min(sA.ax, sA.bx) ||
    Math.max(sA.az, sA.bz) + 1.8 < Math.min(sB.az, sB.bz) ||
    Math.max(sB.az, sB.bz) + 1.8 < Math.min(sA.az, sA.bz)
  ) {
    return;
  }

  let hitX = NaN;
  let hitZ = NaN;
  let tA = 0;
  let tB = 0;

  // 1. Exact 2D segment-segment crossing when non-parallel
  const dAx = sA.bx - sA.ax;
  const dAz = sA.bz - sA.az;
  const dBx = sB.bx - sB.ax;
  const dBz = sB.bz - sB.az;
  const denom = dAx * dBz - dAz * dBx;

  if (Math.abs(denom) > 1e-6 && absSin >= 0.36) {
    const rx = sB.ax - sA.ax;
    const rz = sB.az - sA.az;
    const t = (rx * dBz - rz * dBx) / denom;
    const u = (rx * dAz - rz * dAx) / denom;
    const tolA = 1.6 / sA.len;
    const tolB = 1.6 / sB.len;
    if (t >= -tolA && t <= 1 + tolA && u >= -tolB && u <= 1 + tolB) {
      tA = Math.max(0, Math.min(1, t));
      tB = Math.max(0, Math.min(1, u));
      hitX = 0.5 * (sA.ax + dAx * tA + sB.ax + dBx * tB);
      hitZ = 0.5 * (sA.az + dAz * tA + sB.az + dBz * tB);
    }
  }

  // 2. Fallback endpoint-to-segment proximity for T-junctions & split polyline nodes
  if (Number.isNaN(hitX) && absSin >= 0.32) {
    const endpoints: readonly [number, number, number, boolean][] = [
      [sA.ax, sA.az, 0, true],
      [sA.bx, sA.bz, 1, true],
      [sB.ax, sB.az, 0, false],
      [sB.bx, sB.bz, 1, false],
    ];
    for (let e = 0; e < endpoints.length; e++) {
      const [px, pz, endParam, fromA] = endpoints[e];
      const other = fromA ? sB : sA;
      const odx = other.bx - other.ax;
      const odz = other.bz - other.az;
      const proj = Math.max(0, Math.min(1, ((px - other.ax) * odx + (pz - other.az) * odz) / (other.len * other.len)));
      const qx = other.ax + odx * proj;
      const qz = other.az + odz * proj;
      if (Math.hypot(px - qx, pz - qz) <= 1.65) {
        hitX = 0.5 * (px + qx);
        hitZ = 0.5 * (pz + qz);
        tA = fromA ? endParam : proj;
        tB = fromA ? proj : endParam;
        break;
      }
    }
  }

  if (Number.isNaN(hitX)) return;

  // Verify at-grade (exclude overpasses / bridges crossing high above lower roads)
  const surfA = evalRoadSurfaceY(hf, roadHeight, hitX, hitZ, sA.ux, sA.uz);
  const surfB = evalRoadSurfaceY(hf, roadHeight, hitX, hitZ, sB.ux, sB.uz);
  if (surfA.elevated || surfB.elevated || Math.abs(surfA.y - surfB.y) > 2.0) return;

  const arms: CandidateArm[] = [];
  addArmsForSegAt(arms, sA, tA);
  addArmsForSegAt(arms, sB, tB);
  candidates.push({ x: hitX, z: hitZ, arms });
}

interface CandidateCluster {
  sumX: number;
  sumZ: number;
  count: number;
  arms: CandidateArm[];
}

function finalizeClusterIntersection(
  cl: CandidateCluster,
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
): RoadIntersection | null {
  const jx = cl.sumX / cl.count;
  const jz = cl.sumZ / cl.count;

  const mergedArms: CandidateArm[] = [];
  for (let a = 0; a < cl.arms.length; a++) {
    const arm = cl.arms[a];
    let existing: CandidateArm | null = null;
    for (let m = 0; m < mergedArms.length; m++) {
      if (mergedArms[m].ux * arm.ux + mergedArms[m].uz * arm.uz > 0.84) {
        existing = mergedArms[m];
        break;
      }
    }
    if (!existing) {
      mergedArms.push({ ...arm });
    } else if (arm.rank > existing.rank) {
      existing.rank = arm.rank;
      existing.width = arm.width;
    }
  }

  // Require >= 3 distinct arms (T-junction or 4-way crossroad) with a genuine transverse crossing
  if (mergedArms.length < 3) return null;
  let hasTransverse = false;
  for (let a = 0; a < mergedArms.length && !hasTransverse; a++) {
    for (let b = a + 1; b < mergedArms.length; b++) {
      if (Math.abs(mergedArms[a].ux * mergedArms[b].ux + mergedArms[a].uz * mergedArms[b].uz) < 0.72) {
        hasTransverse = true;
        break;
      }
    }
  }
  if (!hasTransverse) return null;

  let maxWidth = 9;
  const finalArms: RoadIntersectionArm[] = [];
  for (let a = 0; a < mergedArms.length; a++) {
    const arm = mergedArms[a];
    if (arm.width > maxWidth) maxWidth = arm.width;

    let maxCrossHalf = arm.width * 0.5;
    for (let b = 0; b < mergedArms.length; b++) {
      if (a === b) continue;
      const dot = Math.abs(arm.ux * mergedArms[b].ux + arm.uz * mergedArms[b].uz);
      if (dot < 0.82) {
        maxCrossHalf = Math.max(maxCrossHalf, mergedArms[b].width * 0.5);
      }
    }
    const setback = maxCrossHalf + 2.5;
    const crosswalkX = jx + arm.ux * setback;
    const crosswalkZ = jz + arm.uz * setback;

    // Skip arms that step directly onto an elevated bridge span
    const armSurf = evalRoadSurfaceY(hf, roadHeight, crosswalkX, crosswalkZ, arm.ux, arm.uz);
    if (armSurf.elevated) continue;

    const usableWidth = Math.max(3.6, arm.width - 1.2);
    const barCount = Math.max(4, Math.floor(usableWidth / CROSSWALK_BAR_SPACING));
    finalArms.push({
      ux: arm.ux,
      uz: arm.uz,
      rank: arm.rank,
      width: arm.width,
      setback,
      crosswalkX,
      crosswalkZ,
      barCount,
    });
  }

  if (finalArms.length < 2) return null;

  const maxSetback = Math.max(...finalArms.map((a) => a.setback));
  return {
    x: jx,
    z: jz,
    clearRadius: Math.max(maxWidth * 0.5 + 1.5, maxSetback + CROSSWALK_BAR_LENGTH * 0.5 + 1.4),
    arms: finalArms,
  };
}

/**
 * Cooperative async version of `detectRoadIntersections` that yields every `<= 3 ms`
 * and produces identical `RoadIntersection[]` output.
 */
export async function detectRoadIntersectionsAsync(
  lines: readonly LineFeature[],
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  yieldSlice: () => Promise<void>,
): Promise<{ intersections: RoadIntersection[]; yielded: boolean; sliceStart: number }> {
  const majorSegs: RawRoadSeg[] = [];
  let sliceStart = performance.now();
  let yielded = false;

  for (let fIdx = 0; fIdx < lines.length; fIdx++) {
    const f = lines[fIdx];
    if (f.kind === LINE.road) {
      const rank = f.attr & 15;
      const motorway = (f.attr >> 4) === 3;
      if (rank >= 2 && rank < VOXEL_ROAD_WIDTH.length && !motorway) {
        const width = VOXEL_ROAD_WIDTH[rank];
        const pts = f.pts;
        for (let i = 0; i < pts.length - 2; i += 2) {
          const ax = pts[i];
          const az = pts[i + 1];
          const bx = pts[i + 2];
          const bz = pts[i + 3];
          const dx = bx - ax;
          const dz = bz - az;
          const len = Math.hypot(dx, dz);
          if (len < 1.0) continue;
          majorSegs.push({
            featureIdx: fIdx,
            ax,
            az,
            bx,
            bz,
            ux: dx / len,
            uz: dz / len,
            len,
            rank,
            width,
          });
        }
      }
    }
    if ((fIdx & 127) === 127 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  if (majorSegs.length === 0) return { intersections: [], yielded, sliceStart };

  const cellSize = 32;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < majorSegs.length; i++) {
    const s = majorSegs[i];
    const pad = 2.0;
    const x0 = Math.floor((Math.min(s.ax, s.bx) - pad) / cellSize);
    const x1 = Math.floor((Math.max(s.ax, s.bx) + pad) / cellSize);
    const z0 = Math.floor((Math.min(s.az, s.bz) - pad) / cellSize);
    const z1 = Math.floor((Math.max(s.az, s.bz) + pad) / cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
    if ((i & 255) === 255 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const candidates: CandidateNode[] = [];
  const testedPairs = new Set<number>();
  const stridePair = majorSegs.length + 1;
  let pairChecks = 0;

  for (const bucket of grid.values()) {
    for (let a = 0; a < bucket.length; a++) {
      const idxA = bucket[a];
      const sA = majorSegs[idxA];
      for (let b = a + 1; b < bucket.length; b++) {
        const idxB = bucket[b];
        const sB = majorSegs[idxB];
        const lo = idxA < idxB ? idxA : idxB;
        const hi = idxA < idxB ? idxB : idxA;
        const pairKey = lo * stridePair + hi;
        if ((++pairChecks & 127) === 0 && shouldYieldRoadSlice(sliceStart)) {
          await yieldSlice();
          yielded = true;
          sliceStart = performance.now();
        }
        if (testedPairs.has(pairKey)) continue;
        testedPairs.add(pairKey);
        testMajorSegPair(sA, sB, hf, roadHeight, candidates);
      }
    }
  }

  if (candidates.length === 0) return { intersections: [], yielded, sliceStart };

  const mergeRadius = 15;
  const clusterCell = 16;
  const clusterGrid = new Map<string, number[]>();
  const clusters: CandidateCluster[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const gx = Math.floor(c.x / clusterCell);
    const gz = Math.floor(c.z / clusterCell);
    let matched = -1;
    let bestD2 = mergeRadius * mergeRadius;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = clusterGrid.get(`${gx + dx},${gz + dz}`);
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const cid = list[k];
          const cl = clusters[cid];
          const cx = cl.sumX / cl.count;
          const cz = cl.sumZ / cl.count;
          const d2 = (c.x - cx) ** 2 + (c.z - cz) ** 2;
          if (d2 <= bestD2) {
            bestD2 = d2;
            matched = cid;
          }
        }
      }
    }

    if (matched >= 0) {
      const cl = clusters[matched];
      cl.sumX += c.x;
      cl.sumZ += c.z;
      cl.count++;
      for (let a = 0; a < c.arms.length; a++) cl.arms.push(c.arms[a]);
    } else {
      const id = clusters.length;
      clusters.push({ sumX: c.x, sumZ: c.z, count: 1, arms: c.arms.slice() });
      const key = `${gx},${gz}`;
      let list = clusterGrid.get(key);
      if (!list) {
        list = [];
        clusterGrid.set(key, list);
      }
      list.push(id);
    }

    if ((i & 255) === 255 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const intersections: RoadIntersection[] = [];
  for (let i = 0; i < clusters.length; i++) {
    const built = finalizeClusterIntersection(clusters[i], hf, roadHeight);
    if (built) intersections.push(built);
    if ((i & 127) === 127 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  return { intersections, yielded, sliceStart };
}

/**
 * Automatically detect major at-grade road intersections (`LINE.road`, `rank >= 2`, non-motorway)
 * supporting shared-endpoint nodes, interior T-junction vertices, and crossing road segments.
 */
export function detectRoadIntersections(
  lines: readonly LineFeature[],
  hf: HeightfieldRoadLike,
  roadHeight?: RoadHeightFn,
): RoadIntersection[] {
  const majorSegs: RawRoadSeg[] = [];

  for (let fIdx = 0; fIdx < lines.length; fIdx++) {
    const f = lines[fIdx];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 2 || rank >= VOXEL_ROAD_WIDTH.length) continue;
    const motorway = (f.attr >> 4) === 3;
    if (motorway) continue;

    const width = VOXEL_ROAD_WIDTH[rank];
    const pts = f.pts;
    for (let i = 0; i < pts.length - 2; i += 2) {
      const ax = pts[i];
      const az = pts[i + 1];
      const bx = pts[i + 2];
      const bz = pts[i + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1.0) continue;
      majorSegs.push({
        featureIdx: fIdx,
        ax,
        az,
        bx,
        bz,
        ux: dx / len,
        uz: dz / len,
        len,
        rank,
        width,
      });
    }
  }

  if (majorSegs.length === 0) return [];

  // Spatial grid hash (`32 m` cells) for fast O(N) segment-vertex and segment-segment intersection finding
  const cellSize = 32;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < majorSegs.length; i++) {
    const s = majorSegs[i];
    const pad = 2.0;
    const x0 = Math.floor((Math.min(s.ax, s.bx) - pad) / cellSize);
    const x1 = Math.floor((Math.max(s.ax, s.bx) + pad) / cellSize);
    const z0 = Math.floor((Math.min(s.az, s.bz) - pad) / cellSize);
    const z1 = Math.floor((Math.max(s.az, s.bz) + pad) / cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  const candidates: CandidateNode[] = [];
  const addArmsForSegAt = (arms: CandidateArm[], s: RawRoadSeg, tParam: number) => {
    const epsT = Math.min(0.18, 2.2 / s.len);
    if (tParam <= 1 - epsT) {
      arms.push({ ux: s.ux, uz: s.uz, rank: s.rank, width: s.width });
    }
    if (tParam >= epsT) {
      arms.push({ ux: -s.ux, uz: -s.uz, rank: s.rank, width: s.width });
    }
  };

  const testedPairs = new Set<number>();
  const stridePair = majorSegs.length + 1;

  for (const bucket of grid.values()) {
    for (let a = 0; a < bucket.length; a++) {
      const idxA = bucket[a];
      const sA = majorSegs[idxA];
      for (let b = a + 1; b < bucket.length; b++) {
        const idxB = bucket[b];
        const sB = majorSegs[idxB];
        const lo = idxA < idxB ? idxA : idxB;
        const hi = idxA < idxB ? idxB : idxA;
        const pairKey = lo * stridePair + hi;
        if (testedPairs.has(pairKey)) continue;
        testedPairs.add(pairKey);

        // Skip adjacent segments of the same polyline that merely bend smoothly
        const crossDir = sA.ux * sB.uz - sA.uz * sB.ux;
        const absSin = Math.abs(crossDir);
        if (sA.featureIdx === sB.featureIdx) {
          const shareEnd =
            Math.hypot(sA.ax - sB.bx, sA.az - sB.bz) < 0.5 ||
            Math.hypot(sA.bx - sB.ax, sA.bz - sB.az) < 0.5;
          if (shareEnd) continue;
        }

        // Fast AABB reject with 1.8 m node snap tolerance
        if (
          Math.max(sA.ax, sA.bx) + 1.8 < Math.min(sB.ax, sB.bx) ||
          Math.max(sB.ax, sB.bx) + 1.8 < Math.min(sA.ax, sA.bx) ||
          Math.max(sA.az, sA.bz) + 1.8 < Math.min(sB.az, sB.bz) ||
          Math.max(sB.az, sB.bz) + 1.8 < Math.min(sA.az, sA.bz)
        ) {
          continue;
        }

        let hitX = NaN;
        let hitZ = NaN;
        let tA = 0;
        let tB = 0;

        // 1. Exact 2D segment-segment crossing when non-parallel
        const dAx = sA.bx - sA.ax;
        const dAz = sA.bz - sA.az;
        const dBx = sB.bx - sB.ax;
        const dBz = sB.bz - sB.az;
        const denom = dAx * dBz - dAz * dBx;

        if (Math.abs(denom) > 1e-6 && absSin >= 0.36) {
          const rx = sB.ax - sA.ax;
          const rz = sB.az - sA.az;
          const t = (rx * dBz - rz * dBx) / denom;
          const u = (rx * dAz - rz * dAx) / denom;
          const tolA = 1.6 / sA.len;
          const tolB = 1.6 / sB.len;
          if (t >= -tolA && t <= 1 + tolA && u >= -tolB && u <= 1 + tolB) {
            tA = Math.max(0, Math.min(1, t));
            tB = Math.max(0, Math.min(1, u));
            hitX = 0.5 * (sA.ax + dAx * tA + sB.ax + dBx * tB);
            hitZ = 0.5 * (sA.az + dAz * tA + sB.az + dBz * tB);
          }
        }

        // 2. Fallback endpoint-to-segment proximity for T-junctions & split polyline nodes
        if (Number.isNaN(hitX) && absSin >= 0.32) {
          const endpoints: readonly [number, number, number, boolean][] = [
            [sA.ax, sA.az, 0, true],
            [sA.bx, sA.bz, 1, true],
            [sB.ax, sB.az, 0, false],
            [sB.bx, sB.bz, 1, false],
          ];
          for (let e = 0; e < endpoints.length; e++) {
            const [px, pz, endParam, fromA] = endpoints[e];
            const other = fromA ? sB : sA;
            const odx = other.bx - other.ax;
            const odz = other.bz - other.az;
            const proj = Math.max(0, Math.min(1, ((px - other.ax) * odx + (pz - other.az) * odz) / (other.len * other.len)));
            const qx = other.ax + odx * proj;
            const qz = other.az + odz * proj;
            if (Math.hypot(px - qx, pz - qz) <= 1.65) {
              hitX = 0.5 * (px + qx);
              hitZ = 0.5 * (pz + qz);
              tA = fromA ? endParam : proj;
              tB = fromA ? proj : endParam;
              break;
            }
          }
        }

        if (Number.isNaN(hitX)) continue;

        // Verify at-grade (exclude overpasses / bridges crossing high above lower roads)
        const surfA = evalRoadSurfaceY(hf, roadHeight, hitX, hitZ, sA.ux, sA.uz);
        const surfB = evalRoadSurfaceY(hf, roadHeight, hitX, hitZ, sB.ux, sB.uz);
        if (surfA.elevated || surfB.elevated || Math.abs(surfA.y - surfB.y) > 2.0) continue;

        const arms: CandidateArm[] = [];
        addArmsForSegAt(arms, sA, tA);
        addArmsForSegAt(arms, sB, tB);
        candidates.push({ x: hitX, z: hitZ, arms });
      }
    }
  }

  if (candidates.length === 0) return [];

  // Cluster nearby candidate nodes within 15 m so multi-segment intersections coalesce cleanly
  const mergeRadius = 15;
  const clusterCell = 16;
  const clusterGrid = new Map<string, number[]>();
  const clusters: { sumX: number; sumZ: number; count: number; arms: CandidateArm[] }[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const gx = Math.floor(c.x / clusterCell);
    const gz = Math.floor(c.z / clusterCell);
    let matched = -1;
    let bestD2 = mergeRadius * mergeRadius;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = clusterGrid.get(`${gx + dx},${gz + dz}`);
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const cid = list[k];
          const cl = clusters[cid];
          const cx = cl.sumX / cl.count;
          const cz = cl.sumZ / cl.count;
          const d2 = (c.x - cx) ** 2 + (c.z - cz) ** 2;
          if (d2 <= bestD2) {
            bestD2 = d2;
            matched = cid;
          }
        }
      }
    }

    if (matched >= 0) {
      const cl = clusters[matched];
      cl.sumX += c.x;
      cl.sumZ += c.z;
      cl.count++;
      for (let a = 0; a < c.arms.length; a++) cl.arms.push(c.arms[a]);
    } else {
      const id = clusters.length;
      clusters.push({ sumX: c.x, sumZ: c.z, count: 1, arms: c.arms.slice() });
      const key = `${gx},${gz}`;
      let list = clusterGrid.get(key);
      if (!list) {
        list = [];
        clusterGrid.set(key, list);
      }
      list.push(id);
    }
  }

  // Deduplicate arms per cluster and compute crosswalk placements
  const intersections: RoadIntersection[] = [];
  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i];
    const jx = cl.sumX / cl.count;
    const jz = cl.sumZ / cl.count;

    const mergedArms: CandidateArm[] = [];
    for (let a = 0; a < cl.arms.length; a++) {
      const arm = cl.arms[a];
      let existing: CandidateArm | null = null;
      for (let m = 0; m < mergedArms.length; m++) {
        if (mergedArms[m].ux * arm.ux + mergedArms[m].uz * arm.uz > 0.84) {
          existing = mergedArms[m];
          break;
        }
      }
      if (!existing) {
        mergedArms.push({ ...arm });
      } else if (arm.rank > existing.rank) {
        existing.rank = arm.rank;
        existing.width = arm.width;
      }
    }

    // Require >= 3 distinct arms (T-junction or 4-way crossroad) with a genuine transverse crossing
    if (mergedArms.length < 3) continue;
    let hasTransverse = false;
    for (let a = 0; a < mergedArms.length && !hasTransverse; a++) {
      for (let b = a + 1; b < mergedArms.length; b++) {
        if (Math.abs(mergedArms[a].ux * mergedArms[b].ux + mergedArms[a].uz * mergedArms[b].uz) < 0.72) {
          hasTransverse = true;
          break;
        }
      }
    }
    if (!hasTransverse) continue;

    let maxWidth = 9;
    const finalArms: RoadIntersectionArm[] = [];
    for (let a = 0; a < mergedArms.length; a++) {
      const arm = mergedArms[a];
      if (arm.width > maxWidth) maxWidth = arm.width;

      let maxCrossHalf = arm.width * 0.5;
      for (let b = 0; b < mergedArms.length; b++) {
        if (a === b) continue;
        const dot = Math.abs(arm.ux * mergedArms[b].ux + arm.uz * mergedArms[b].uz);
        if (dot < 0.82) {
          maxCrossHalf = Math.max(maxCrossHalf, mergedArms[b].width * 0.5);
        }
      }
      const setback = maxCrossHalf + 2.5;
      const crosswalkX = jx + arm.ux * setback;
      const crosswalkZ = jz + arm.uz * setback;

      // Skip arms that step directly onto an elevated bridge span
      const armSurf = evalRoadSurfaceY(hf, roadHeight, crosswalkX, crosswalkZ, arm.ux, arm.uz);
      if (armSurf.elevated) continue;

      const usableWidth = Math.max(3.6, arm.width - 1.2);
      const barCount = Math.max(4, Math.floor(usableWidth / CROSSWALK_BAR_SPACING));
      finalArms.push({
        ux: arm.ux,
        uz: arm.uz,
        rank: arm.rank,
        width: arm.width,
        setback,
        crosswalkX,
        crosswalkZ,
        barCount,
      });
    }

    if (finalArms.length < 2) continue;

    const maxSetback = Math.max(...finalArms.map((a) => a.setback));
    intersections.push({
      x: jx,
      z: jz,
      clearRadius: Math.max(maxWidth * 0.5 + 1.5, maxSetback + CROSSWALK_BAR_LENGTH * 0.5 + 1.4),
      arms: finalArms,
    });
  }

  return intersections;
}

interface RoadSpanRecord {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  mx: number;
  mz: number;
  ux: number;
  uz: number;
  len: number;
  rank: number;
  width: number;
  halfLeft: number;
  halfRight: number;
  walkLeft: number;
  walkRight: number;
  curbLeft: boolean;
  curbRight: boolean;
  cobbleZone: HistoricCobbleZoneId | null;
  alongOffset: number;
  /** Lazy per-tile clearance fields (computed on-demand when a tile first builds geometry). */
  rawClearL?: number;
  rawClearR?: number;
  polySpans?: RoadSpanRecord[];
  polyIndex?: number;
  clamped?: boolean;
}

interface MinorNodePoint {
  x: number;
  z: number;
  radius: number;
}

interface RoadTileData {
  tx: number;
  tz: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  spans: RoadSpanRecord[];
  crosswalkArms: { junctionX: number; junctionZ: number; arm: RoadIntersectionArm }[];
  junctionPads: RoadIntersection[];
  mesh: THREE.Mesh | null;
  triangleCount: number;
  lastUsedSeq: number;
}

interface BoxCollector {
  positions: number[];
  normals: number[];
  colors: number[];
  voxels: number[];
  indices: number[];
  quadCount: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function createBoxCollector(): BoxCollector {
  return {
    positions: [],
    normals: [],
    colors: [],
    voxels: [],
    indices: [],
    quadCount: 0,
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

/**
 * Emit a clean flat-topped 5-face extruded orthogonal 3D voxel prism (`+Y` top + 4 vertical sides).
 * All normals are strictly unit-length and mutually orthogonal (`(0,1,0)`, `(±ux,0,±uz)`, `(±uz,0,∓ux)`),
 * wound strictly counter-clockwise outward in Three.js right-handed coordinates.
 */
function emitExtrudedBox(
  out: BoxCollector,
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  halfWidth: number,
  halfLength: number,
  y0: number,
  y1: number,
  topRgb: LinearRGB,
  sideRgb: LinearRGB,
  voxelScale: number,
  aoBot = 0.78,
  emit = 0,
  uOriginOverride?: number,
  vOriginOverride?: number,
): void {
  if (y1 <= y0 + 1e-4 || halfWidth <= 1e-4 || halfLength <= 1e-4) return;

  // Rightward unit vector R = (uz, 0, -ux) forms right-handed basis (R, Y_up, U) with det = +1
  const rx = uz;
  const rz = -ux;

  const rHx = rx * halfWidth;
  const rHz = rz * halfWidth;
  const uHx = ux * halfLength;
  const uHz = uz * halfLength;

  // 4 horizontal corners: NW (-R, -U), SW (-R, +U), SE (+R, +U), NE (+R, -U)
  const nwX = cx - rHx - uHx;
  const nwZ = cz - rHz - uHz;
  const swX = cx - rHx + uHx;
  const swZ = cz - rHz + uHz;
  const seX = cx + rHx + uHx;
  const seZ = cz + rHz + uHz;
  const neX = cx + rHx - uHx;
  const neZ = cz + rHz - uHz;

  const invS = 1 / Math.max(0.05, voxelScale);
  const wU = (halfWidth * 2) * invS;
  const lV = (halfLength * 2) * invS;
  const hV = (y1 - y0) * invS;
  // World-anchored UV offset (or road-centered lane coordinates for asphalt decks/junction pads)
  const uBase = uOriginOverride !== undefined ? uOriginOverride : ((cx * rx + cz * rz) - halfWidth) * invS;
  const vBase = vOriginOverride !== undefined ? vOriginOverride : ((cx * ux + cz * uz) - halfLength) * invS;
  const yBase = y0 * invS;

  const pushFace = (
    p0x: number, p0y: number, p0z: number, u0: number, v0: number, a0: number,
    p1x: number, p1y: number, p1z: number, u1: number, v1: number, a1: number,
    p2x: number, p2y: number, p2z: number, u2: number, v2: number, a2: number,
    p3x: number, p3y: number, p3z: number, u3: number, v3: number, a3: number,
    nx: number, ny: number, nz: number,
    rgb: LinearRGB,
  ) => {
    const base = out.positions.length / 3;
    out.positions.push(p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, p3x, p3y, p3z);
    out.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    out.colors.push(
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
    );
    out.voxels.push(u0, v0, a0, emit, u1, v1, a1, emit, u2, v2, a2, emit, u3, v3, a3, emit);
    out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    out.quadCount++;
  };

  // 1. Top face (+Y): NW -> SW -> SE -> NE
  pushFace(
    nwX, y1, nwZ, uBase, vBase, 1.0,
    swX, y1, swZ, uBase, vBase + lV, 1.0,
    seX, y1, seZ, uBase + wU, vBase + lV, 1.0,
    neX, y1, neZ, uBase + wU, vBase, 1.0,
    0, 1, 0,
    topRgb,
  );

  // 2. Front face (+U): SW(y0) -> SE(y0) -> SE(y1) -> SW(y1)
  pushFace(
    swX, y0, swZ, uBase, yBase, aoBot,
    seX, y0, seZ, uBase + wU, yBase, aoBot,
    seX, y1, seZ, uBase + wU, yBase + hV, 1.0,
    swX, y1, swZ, uBase, yBase + hV, 1.0,
    ux, 0, uz,
    sideRgb,
  );

  // 3. Back face (-U): NE(y0) -> NW(y0) -> NW(y1) -> NE(y1)
  pushFace(
    neX, y0, neZ, uBase + wU, yBase, aoBot,
    nwX, y0, nwZ, uBase, yBase, aoBot,
    nwX, y1, nwZ, uBase, yBase + hV, 1.0,
    neX, y1, neZ, uBase + wU, yBase + hV, 1.0,
    -ux, 0, -uz,
    sideRgb,
  );

  // 4. Right face (+R): SE(y0) -> NE(y0) -> NE(y1) -> SE(y1)
  pushFace(
    seX, y0, seZ, vBase + lV, yBase, aoBot,
    neX, y0, neZ, vBase, yBase, aoBot,
    neX, y1, neZ, vBase, yBase + hV, 1.0,
    seX, y1, seZ, vBase + lV, yBase + hV, 1.0,
    rx, 0, rz,
    sideRgb,
  );

  // 5. Left face (-R): NW(y0) -> SW(y0) -> SW(y1) -> NW(y1)
  pushFace(
    nwX, y0, nwZ, vBase, yBase, aoBot,
    swX, y0, swZ, vBase + lV, yBase, aoBot,
    swX, y1, swZ, vBase + lV, yBase + hV, 1.0,
    nwX, y1, nwZ, vBase, yBase + hV, 1.0,
    -rx, 0, -rz,
    sideRgb,
  );

  const minBx = Math.min(nwX, swX, seX, neX);
  const maxBx = Math.max(nwX, swX, seX, neX);
  const minBz = Math.min(nwZ, swZ, seZ, neZ);
  const maxBz = Math.max(nwZ, swZ, seZ, neZ);
  if (minBx < out.minX) out.minX = minBx;
  if (y0 < out.minY) out.minY = y0;
  if (minBz < out.minZ) out.minZ = minBz;
  if (maxBx > out.maxX) out.maxX = maxBx;
  if (y1 > out.maxY) out.maxY = y1;
  if (maxBz > out.maxZ) out.maxZ = maxBz;
}

function finalizeCollector(out: BoxCollector): RawVoxelMesh {
  if (out.quadCount === 0) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Float32Array(0),
      voxels: new Float32Array(0),
      indices: new Uint32Array(0),
      voxelCount: 0,
      quadCount: 0,
      triangleCount: 0,
      bounds: { min: [0, 0, 0], max: [0, 0, 0] },
    };
  }
  return {
    positions: new Float32Array(out.positions),
    normals: new Float32Array(out.normals),
    colors: new Float32Array(out.colors),
    voxels: new Float32Array(out.voxels),
    indices: new Uint32Array(out.indices),
    voxelCount: Math.round(out.quadCount / 5),
    quadCount: out.quadCount,
    triangleCount: out.quadCount * 2,
    bounds: {
      min: [out.minX, out.minY, out.minZ],
      max: [out.maxX, out.maxY, out.maxZ],
    },
  };
}

/** Sample conservative maximum ground/bridge elevation across a box footprint so flat-topped blocks never dip into slopes. */
function maxFootprintGroundY(
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  hw: number,
  hl: number,
): number {
  const rx = uz;
  const rz = -ux;
  const s0 = evalRoadSurfaceY(hf, roadHeight, cx, cz, ux, uz).y;
  const s1 = evalRoadSurfaceY(hf, roadHeight, cx - rx * hw - ux * hl, cz - rz * hw - uz * hl, ux, uz).y;
  const s2 = evalRoadSurfaceY(hf, roadHeight, cx - rx * hw + ux * hl, cz - rz * hw + uz * hl, ux, uz).y;
  const s3 = evalRoadSurfaceY(hf, roadHeight, cx + rx * hw + ux * hl, cz + rz * hw + uz * hl, ux, uz).y;
  const s4 = evalRoadSurfaceY(hf, roadHeight, cx + rx * hw - ux * hl, cz + rz * hw - uz * hl, ux, uz).y;
  return Math.max(s0, s1, s2, s3, s4);
}

/**
 * Build the 3D extruded voxel road geometry (`RawVoxelMesh`) for a single 400 m spatial tile:
 * 1. Raised 3D white crosswalk zebra bars (`0.45 m x 0.06 m x 2.8 m`, spaced `0.90 m`, `VOXEL_PALETTE.crosswalk`)
 * 2. Raised 3D dashed white & amber lane markings (`+0.05 m`, `VOXEL_PALETTE.laneMark`)
 * 3. Raised 3D stone curbs & sidewalks (`+0.15 m`, `VOXEL_PALETTE.curbTop` / `curbShade` / `sidewalkTile`)
 * 4. 3-tone stone cobble paving blocks (`VOXEL_PALETTE.cobble`) in historic Kyoto zones
 */
function buildRoadTileGeometry(
  tile: RoadTileData,
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  isInsideJunction: (x: number, z: number, extraMargin?: number) => boolean,
  isNearCrossStreet: (x: number, z: number) => boolean,
  isBuilding?: BuildingFootprintFn,
): RawVoxelMesh {
  const out = createBoxCollector();

  // Base clearance keeps every bottom vertex >= +0.05 m above ground and every road deck top >= +0.135 m
  // (strictly clearing both smooth base terrain and Ring 0's +0.12 m terraced voxel treads with zero z-fighting).
  const PLINTH_BASE_OFFSET = 0.05;
  const DECK_TOP_OFFSET = 0.135;

  // 1. Junction asphalt pads, Right-Turn Guide Dashes (`交差点内誘導線`) & Raised 3D White Crosswalk Stripes (`横断歩道`)
  for (let p = 0; p < tile.junctionPads.length; p++) {
    const j = tile.junctionPads[p];
    const maxW = Math.max(...j.arms.map((a) => a.width));
    const primary = j.arms[0];
    let padHalf = maxW * 0.5 + 1.2;
    if (isBuilding) {
      const pRx = primary.uz;
      const pRz = -primary.ux;
      let clearPad = padHalf;
      // Cardinal axes constrain `clearPad <= d`, while 45-degree diagonals reach `clearPad * sqrt(2)` at square corners!
      const rays: readonly [number, number, number][] = [
        [primary.ux, primary.uz, 1],
        [-primary.ux, -primary.uz, 1],
        [pRx, pRz, 1],
        [-pRx, -pRz, 1],
        [(primary.ux + pRx) * Math.SQRT1_2, (primary.uz + pRz) * Math.SQRT1_2, Math.SQRT2],
        [(primary.ux - pRx) * Math.SQRT1_2, (primary.uz - pRz) * Math.SQRT1_2, Math.SQRT2],
        [(-primary.ux + pRx) * Math.SQRT1_2, (-primary.uz + pRz) * Math.SQRT1_2, Math.SQRT2],
        [(-primary.ux - pRx) * Math.SQRT1_2, (-primary.uz - pRz) * Math.SQRT1_2, Math.SQRT2],
      ];
      for (let ri = 0; ri < rays.length; ri++) {
        const [dxDir, dzDir, scale] = rays[ri];
        const maxD = clearPad * scale;
        for (let d = 1.5; d < maxD; d += 0.5) {
          if (isBuilding(j.x + dxDir * d, j.z + dzDir * d)) {
            clearPad = Math.max(1.5, (d - 0.5) / scale);
            break;
          }
        }
      }
      // Verify all 4 square corners and edge midpoints so rotated corner buildings never clip pad corners
      while (clearPad > 1.5) {
        const h = clearPad;
        const hitCorner =
          isBuilding(j.x + (primary.ux + pRx) * h, j.z + (primary.uz + pRz) * h) ||
          isBuilding(j.x + (primary.ux - pRx) * h, j.z + (primary.uz - pRz) * h) ||
          isBuilding(j.x + (-primary.ux + pRx) * h, j.z + (-primary.uz + pRz) * h) ||
          isBuilding(j.x + (-primary.ux - pRx) * h, j.z + (-primary.uz - pRz) * h);
        if (!hitCorner) break;
        clearPad = Math.max(1.5, clearPad - 0.5);
      }
      padHalf = clearPad;
    }
    const gMax = maxFootprintGroundY(hf, roadHeight, j.x, j.z, primary.ux, primary.uz, padHalf, padHalf);
    const padDeckY = gMax + DECK_TOP_OFFSET;
    emitExtrudedBox(
      out,
      j.x,
      j.z,
      primary.ux,
      primary.uz,
      padHalf,
      padHalf,
      gMax + PLINTH_BASE_OFFSET,
      padDeckY,
      VOXEL_PALETTE.asphalt,
      VOXEL_PALETTE.asphaltWet,
      1.0,
      0.85,
      0,
      500.0 - padHalf,
      -padHalf,
    );

    // `#kageyu` style right-turn guide dashes inside major wide crossroads (rank >= 3, >= 4 arms)
    if (j.arms.length >= 4 && maxW >= 14) {
      for (let a = 0; a < j.arms.length; a++) {
        const armIn = j.arms[a];
        if (armIn.rank < 3) continue;
        // Approaching direction is (-armIn.ux, -armIn.uz); right turn exits along arm with cross ~ +1
        // Right of approaching (-ux, -uz) in XZ (Y up): (+uz, -ux).
        const rInX = armIn.uz;
        const rInZ = -armIn.ux;
        let armOut: RoadIntersectionArm | null = null;
        let bestAlign = 0.72;
        for (let b = 0; b < j.arms.length; b++) {
          if (a === b) continue;
          const cand = j.arms[b];
          const align = cand.ux * rInX + cand.uz * rInZ;
          if (align > bestAlign) {
            bestAlign = align;
            armOut = cand;
          }
        }
        if (!armOut || armOut.rank < 2) continue;

        // Quadratic Bezier from approaching inner right-turn lane to exit inner left-hand lane
        const inLaneLat = Math.max(1.6, armIn.width * 0.14);
        const outLaneLat = Math.max(1.6, armOut.width * 0.16);
        const inStart = Math.max(3.5, armIn.setback - 2.1);
        const outEnd = Math.max(3.5, armOut.setback - 2.1);
        // Approaching left offset is (-armIn.uz, armIn.ux); departing left offset is (+armOut.uz, -armOut.ux)
        const p0x = j.x + armIn.ux * inStart - armIn.uz * inLaneLat;
        const p0z = j.z + armIn.uz * inStart + armIn.ux * inLaneLat;
        const p2x = j.x + armOut.ux * outEnd + armOut.uz * outLaneLat;
        const p2z = j.z + armOut.uz * outEnd - armOut.ux * outLaneLat;
        // Control point anchored toward lane-ray intersection apex (-(armIn*outLat + armOut*inLat))
        // so right-turn guide curves stay strictly in the turning quadrant without cutting oncoming lanes
        const p1x = j.x - (armIn.ux * outLaneLat + armOut.ux * inLaneLat) * 0.55;
        const p1z = j.z - (armIn.uz * outLaneLat + armOut.uz * inLaneLat) * 0.55;

        const dashTs = [0.16, 0.33, 0.50, 0.67, 0.84];
        for (let di = 0; di < dashTs.length; di++) {
          const t = dashTs[di];
          const mt = 1 - t;
          const qx = mt * mt * p0x + 2 * mt * t * p1x + t * t * p2x;
          const qz = mt * mt * p0z + 2 * mt * t * p1z + t * t * p2z;
          const txRaw = 2 * mt * (p1x - p0x) + 2 * t * (p2x - p1x);
          const tzRaw = 2 * mt * (p1z - p0z) + 2 * t * (p2z - p1z);
          const tLen = Math.hypot(txRaw, tzRaw);
          if (tLen < 0.25) continue;
          const tux = txRaw / tLen;
          const tuz = tzRaw / tLen;
          const gDash = maxFootprintGroundY(hf, roadHeight, qx, qz, tux, tuz, 0.08, 0.42);
          const dashBaseY = Math.max(padDeckY, gDash + DECK_TOP_OFFSET);
          emitExtrudedBox(
            out,
            qx,
            qz,
            tux,
            tuz,
            0.08,
            0.42,
            dashBaseY,
            dashBaseY + 0.052,
            VOXEL_PALETTE.laneMark,
            VOXEL_PALETTE.laneMark,
            0.45,
            0.84,
          );
        }
      }
    }
  }

  for (let c = 0; c < tile.crosswalkArms.length; c++) {
    const { arm } = tile.crosswalkArms[c];
    const rx = arm.uz;
    const rz = -arm.ux;
    // Left side for approaching vehicles traveling in (-arm.ux, -arm.uz) is (-rx, -rz) = (-arm.uz, arm.ux)
    const lx = -rx;
    const lz = -rz;
    const nomHalfW = arm.width * 0.5;
    const apronHalfL = CROSSWALK_BAR_LENGTH * 0.5 + 1.6;
    let cwHalfNeg = nomHalfW;
    let cwHalfPos = nomHalfW;
    if (isBuilding) {
      cwHalfNeg = Math.max(
        1.8,
        Math.min(nomHalfW, probeSpanSideClearance(arm.crosswalkX, arm.crosswalkZ, arm.ux, arm.uz, apronHalfL * 2, -1, nomHalfW + 0.5, isBuilding) - 0.15),
      );
      cwHalfPos = Math.max(
        1.8,
        Math.min(nomHalfW, probeSpanSideClearance(arm.crosswalkX, arm.crosswalkZ, arm.ux, arm.uz, apronHalfL * 2, 1, nomHalfW + 0.5, isBuilding) - 0.15),
      );
    }
    const apronHalfW = (cwHalfNeg + cwHalfPos) * 0.5;
    const cwShift = (cwHalfPos - cwHalfNeg) * 0.5;
    const cwCx = arm.crosswalkX + rx * cwShift;
    const cwCz = arm.crosswalkZ + rz * cwShift;
    const gApron = maxFootprintGroundY(
      hf,
      roadHeight,
      cwCx,
      cwCz,
      arm.ux,
      arm.uz,
      apronHalfW,
      apronHalfL,
    );
    const deckTopY = gApron + DECK_TOP_OFFSET;

    // Dark voxel asphalt crosswalk apron so white zebra bars always sit on crisp dark asphalt
    // Encode exact centerline-relative lateral metres + rank band (0 = rank4, 100 = rank3, 200 = rank2)
    // so winter tire ruts align seamlessly with true lanes across crosswalks.
    const cwRankBase = arm.rank >= 4 ? 0.0 : arm.rank === 3 ? 100.0 : 200.0;
    emitExtrudedBox(
      out,
      cwCx,
      cwCz,
      arm.ux,
      arm.uz,
      apronHalfW,
      apronHalfL,
      gApron + PLINTH_BASE_OFFSET,
      deckTopY,
      VOXEL_PALETTE.asphalt,
      VOXEL_PALETTE.asphaltWet,
      1.0,
      0.85,
      0,
      cwRankBase - cwHalfNeg,
    );

    // Parallel raised 3D white zebra bars (0.45 m x 0.06 m x 2.8 m, spaced 0.90 m), clamped strictly inside clear width
    const barHalfW = CROSSWALK_BAR_WIDTH * 0.5;
    const barHalfL = CROSSWALK_BAR_LENGTH * 0.5;
    const effUsableW = Math.max(2.6, apronHalfW * 2 - 1.2);
    const effBarCount = Math.min(arm.barCount, Math.max(3, Math.floor(effUsableW / CROSSWALK_BAR_SPACING)));
    for (let k = 0; k < effBarCount; k++) {
      const acrossOffset = (k - (effBarCount - 1) * 0.5) * CROSSWALK_BAR_SPACING;
      const bx = cwCx + rx * acrossOffset;
      const bz = cwCz + rz * acrossOffset;
      const gBar = maxFootprintGroundY(hf, roadHeight, bx, bz, arm.ux, arm.uz, barHalfW, barHalfL);
      const barBaseY = Math.max(deckTopY, gBar + DECK_TOP_OFFSET);
      emitExtrudedBox(
        out,
        bx,
        bz,
        arm.ux,
        arm.uz,
        barHalfW,
        barHalfL,
        barBaseY,
        barBaseY + CROSSWALK_BAR_HEIGHT,
        VOXEL_PALETTE.crosswalk,
        VOXEL_PALETTE.asphalt,
        0.45,
        0.76,
        0.18,
      );
    }

    // Crisp raised vehicle stop-bar (`停止線`, +0.05 m) on the true Japanese left-hand approaching lane(s)
    const approachHalf = Math.min(cwHalfNeg, arm.width * 0.5);
    const stopX = arm.crosswalkX + arm.ux * (barHalfL + 1.45) + lx * (approachHalf * 0.5);
    const stopZ = arm.crosswalkZ + arm.uz * (barHalfL + 1.45) + lz * (approachHalf * 0.5);
    const stopHalfW = Math.max(1.0, approachHalf * 0.46 - 0.25);
    const gStop = maxFootprintGroundY(hf, roadHeight, stopX, stopZ, arm.ux, arm.uz, stopHalfW, 0.22);
    const stopBaseY = Math.max(deckTopY, gStop + DECK_TOP_OFFSET);
    emitExtrudedBox(
      out,
      stopX,
      stopZ,
      arm.ux,
      arm.uz,
      stopHalfW,
      0.22,
      stopBaseY,
      stopBaseY + 0.05,
      VOXEL_PALETTE.crosswalk,
      VOXEL_PALETTE.laneMark,
      0.45,
      0.80,
    );

    // Zebra hatched median island (`ゼブラゾーン / 導流帯`) directly behind crosswalk on wide avenues (rank >= 3)
    if (arm.rank >= 3 && arm.width >= 15) {
      const zebCenterAlong = barHalfL + 4.7;
      const zebX = arm.crosswalkX + arm.ux * zebCenterAlong;
      const zebZ = arm.crosswalkZ + arm.uz * zebCenterAlong;
      if (!isHistoricCobbleZone(zebX, zebZ)) {
        const gZeb = maxFootprintGroundY(hf, roadHeight, zebX, zebZ, arm.ux, arm.uz, 0.88, 2.5);
        const zebBaseY = gZeb + DECK_TOP_OFFSET;
        // Side border rails of zebra median (inner edge at +/- 0.72 m)
        for (const side of [-1, 1] as const) {
          emitExtrudedBox(
            out,
            zebX + rx * (side * 0.80),
            zebZ + rz * (side * 0.80),
            arm.ux,
            arm.uz,
            0.08,
            2.35,
            zebBaseY,
            zebBaseY + 0.052,
            VOXEL_PALETTE.laneMark,
            VOXEL_PALETTE.laneMark,
            0.45,
            0.84,
          );
        }
        // 3 diagonal 45-deg hatched zebra bars strictly inside +/- 0.72 m border rails (zero coplanar overlap)
        const dUx = (arm.ux + rx) * Math.SQRT1_2;
        const dUz = (arm.uz + rz) * Math.SQRT1_2;
        for (let hi = -1; hi <= 1; hi++) {
          const hx = zebX + arm.ux * (hi * 1.35);
          const hz = zebZ + arm.uz * (hi * 1.35);
          emitExtrudedBox(
            out,
            hx,
            hz,
            dUx,
            dUz,
            0.14,
            0.74,
            zebBaseY,
            zebBaseY + 0.054,
            VOXEL_PALETTE.crosswalk,
            VOXEL_PALETTE.laneMark,
            0.45,
            0.84,
          );
        }
      }
    }

    // Iconic Japanese pedestrian crossing warning diamonds (`◇ 横断歩道あり`) centered inside true travel lanes
    if (arm.rank >= 2) {
      const diamondLaneOff = arm.rank >= 4 ? 5.4 : arm.rank === 3 ? 1.85 : arm.width * 0.24;
      const diamondDists = [barHalfL + 15.5, barHalfL + 22.5];
      // Elongated diamond legs angled ~22 deg from road axis; non-overlapping tip-to-tip lengths
      const cosA = 0.927;
      const sinA = 0.375;
      const leg1Ux = arm.ux * cosA + rx * sinA;
      const leg1Uz = arm.uz * cosA + rz * sinA;
      const leg2Ux = arm.ux * cosA - rx * sinA;
      const leg2Uz = arm.uz * cosA - rz * sinA;
      for (let di = 0; di < diamondDists.length; di++) {
        const dAlong = diamondDists[di];
        const cx = arm.crosswalkX + arm.ux * dAlong + lx * diamondLaneOff;
        const cz = arm.crosswalkZ + arm.uz * dAlong + lz * diamondLaneOff;
        if (isInsideJunction(cx, cz, 1.5) || isHistoricCobbleZone(cx, cz) || isBuilding?.(cx, cz)) continue;
        const surfD = evalRoadSurfaceY(hf, roadHeight, cx, cz, arm.ux, arm.uz);
        if (surfD.elevated) continue;
        const gDia = maxFootprintGroundY(hf, roadHeight, cx, cz, arm.ux, arm.uz, 0.72, 1.75);
        const diaBaseY = gDia + DECK_TOP_OFFSET;
        const offU = 0.74;
        const offR = 0.30;
        // 4 non-overlapping diamond edges (leg2 raised +0.002 m over leg1 to eliminate corner coplanar z-fighting)
        emitExtrudedBox(out, cx + arm.ux * offU + rx * offR, cz + arm.uz * offU + rz * offR, leg2Ux, leg2Uz, 0.085, 0.70, diaBaseY, diaBaseY + 0.054, VOXEL_PALETTE.crosswalk, VOXEL_PALETTE.laneMark, 0.45, 0.82);
        emitExtrudedBox(out, cx + arm.ux * offU - rx * offR, cz + arm.uz * offU - rz * offR, leg1Ux, leg1Uz, 0.085, 0.70, diaBaseY, diaBaseY + 0.052, VOXEL_PALETTE.crosswalk, VOXEL_PALETTE.laneMark, 0.45, 0.82);
        emitExtrudedBox(out, cx - arm.ux * offU + rx * offR, cz - arm.uz * offU + rz * offR, leg1Ux, leg1Uz, 0.085, 0.70, diaBaseY, diaBaseY + 0.052, VOXEL_PALETTE.crosswalk, VOXEL_PALETTE.laneMark, 0.45, 0.82);
        emitExtrudedBox(out, cx - arm.ux * offU - rx * offR, cz - arm.uz * offU - rz * offR, leg2Ux, leg2Uz, 0.085, 0.70, diaBaseY, diaBaseY + 0.054, VOXEL_PALETTE.crosswalk, VOXEL_PALETTE.laneMark, 0.45, 0.82);
      }
    }
  }

  // 2. Road Decks, 3D Stone Paving (`石畳`), Curbs & Sidewalks (`縁石・歩道`), and Lane Markings (`白線・中央線`)
  for (let s = 0; s < tile.spans.length; s++) {
    const sp = tile.spans[s];
    const rx = sp.uz;
    const rz = -sp.ux;
    const effHalfW = (sp.halfLeft + sp.halfRight) * 0.5;
    if (effHalfW < 0.75) continue;
    const centerShift = (sp.halfRight - sp.halfLeft) * 0.5;
    const deckCx = sp.mx + rx * centerShift;
    const deckCz = sp.mz + rz * centerShift;
    const effWidth = effHalfW * 2;
    const halfL = sp.len * 0.5;
    const inJunction = isInsideJunction(sp.mx, sp.mz, 0.5);
    const surfMid = evalRoadSurfaceY(hf, roadHeight, deckCx, deckCz, sp.ux, sp.uz);

    const sampleFootHalf = effHalfW + Math.min(1.6, Math.max(sp.walkLeft, sp.walkRight));
    const gSpan = maxFootprintGroundY(hf, roadHeight, deckCx, deckCz, sp.ux, sp.uz, sampleFootHalf, halfL);
    const baseY = gSpan + PLINTH_BASE_OFFSET;
    const deckY = gSpan + DECK_TOP_OFFSET;

    const fullCobbleStreet = sp.cobbleZone !== null && sp.rank <= 2;
    const avenueWithCobblePromenade = sp.cobbleZone !== null && sp.rank >= 3;

    if (fullCobbleStreet) {
      // Charming 3-tone staggered 3D stone cobble paving blocks (`石畳`) across historic Kyoto alleys & slopes
      emitExtrudedBox(
        out,
        deckCx,
        deckCz,
        sp.ux,
        sp.uz,
        effHalfW,
        halfL,
        baseY,
        deckY,
        VOXEL_PALETTE.cobble[2],
        VOXEL_PALETTE.curbShade,
        0.5,
        0.82,
      );

      const cols = Math.max(2, Math.min(3, Math.round(effWidth / 2.6)));
      const rows = Math.max(2, Math.round(sp.len / 3.6));
      const colW = effWidth / cols;
      const rowL = sp.len / rows;

      for (let rIdx = 0; rIdx < rows; rIdx++) {
        const localAlong = -halfL + (rIdx + 0.5) * rowL;
        const stagger = (rIdx & 1) === 1 ? 0.18 * colW : -0.18 * colW;
        for (let cIdx = 0; cIdx < cols; cIdx++) {
          const rawAcross = -effHalfW + (cIdx + 0.5) * colW + stagger;
          const clampedAcross = Math.max(-effHalfW + colW * 0.42, Math.min(effHalfW - colW * 0.42, rawAcross));
          const px = deckCx + sp.ux * localAlong + rx * clampedAcross;
          const pz = deckCz + sp.uz * localAlong + rz * clampedAcross;
          const seed = hash1(((Math.round(px * 2) * 73856093) ^ (Math.round(pz * 2) * 19349663)) | 0);
          const toneIdx = seed < 0.36 ? 0 : seed < 0.74 ? 1 : 2;
          const relief = 0.032 + (toneIdx === 0 ? 0.024 : toneIdx === 1 ? 0.012 : 0.0);
          const cobbleRgb = VOXEL_PALETTE.cobble[toneIdx];
          emitExtrudedBox(
            out,
            px,
            pz,
            sp.ux,
            sp.uz,
            colW * 0.45,
            rowL * 0.45,
            deckY,
            deckY + relief,
            cobbleRgb,
            VOXEL_PALETTE.cobble[2],
            0.45,
            0.78,
          );
        }
      }
    } else if (!inJunction && sp.rank >= 2) {
      // Crisp dark voxel asphalt carriageway deck for major avenues (strictly clamped inside building facades).
      // Encode exact centerline-relative lateral metres + rank band (0 = 6-lane, 100 = 4-lane, 200 = 2-lane)
      // in u so winter snow slush & tire ruts align accurately to true car lanes without touching medians/sidewalks.
      const rankLaneBand = sp.rank >= 4 ? 0.0 : sp.rank === 3 ? 100.0 : 200.0;
      emitExtrudedBox(
        out,
        deckCx,
        deckCz,
        sp.ux,
        sp.uz,
        effHalfW,
        halfL,
        baseY,
        deckY,
        VOXEL_PALETTE.asphalt,
        VOXEL_PALETTE.asphaltWet,
        1.0,
        0.85,
        0,
        rankLaneBand - sp.halfLeft,
      );
    }

    // 3. Raised 3D Lane Markings (`白線・中央線`: +0.05 m dashed white/amber blocks along avenues rank >= 2)
    if (sp.rank >= 2 && !fullCobbleStreet && !isInsideJunction(sp.mx, sp.mz, 2.2)) {
      const dashPeriod = 8.0;
      const alongStart = sp.alongOffset - halfL;
      const alongEnd = sp.alongOffset + halfL;
      const firstDash = Math.ceil((alongStart + 1.5) / dashPeriod) * dashPeriod;

      if (sp.rank >= 3) {
        // Skip amber center divider inside Kyoto Randen Sanjo-dori shared-road tramway corridor (`嵐電 併用軌道`)
        const inRandenSanjo = sp.mx >= -3710 && sp.mx <= -2528 && sp.mz >= -544 && sp.mz <= -506;
        // Continuous raised amber center median bar on wide 4-6 lane avenues (skip zebra median clearance zone!)
        if (!inRandenSanjo && sp.halfLeft >= 2.4 && sp.halfRight >= 2.4 && !isInsideJunction(sp.mx, sp.mz, 7.6)) {
          emitExtrudedBox(
            out,
            sp.mx,
            sp.mz,
            sp.ux,
            sp.uz,
            0.11,
            halfL * 0.96,
            deckY,
            deckY + 0.05,
            LANE_AMBER_RGB,
            LANE_AMBER_RGB,
            0.45,
            0.82,
          );
        }
        // Exact 8.0 m world-spaced dashed white lane dividers strictly inside each side's clear carriageway
        const laneOff = sp.rank >= 4 ? [3.6, 7.2] : [3.5];
        for (let d = firstDash; d <= alongEnd - 1.5; d += dashPeriod) {
          const localU = d - sp.alongOffset;
          const dxCenter = sp.mx + sp.ux * localU;
          const dzCenter = sp.mz + sp.uz * localU;
          if (isInsideJunction(dxCenter, dzCenter, 2.0)) continue;
          for (let li = 0; li < laneOff.length; li++) {
            const off = laneOff[li];
            for (const side of [-1, 1] as const) {
              const sideClear = side < 0 ? sp.halfLeft : sp.halfRight;
              if (off >= sideClear - 1.45) continue;
              emitExtrudedBox(
                out,
                dxCenter + rx * (side * off),
                dzCenter + rz * (side * off),
                sp.ux,
                sp.uz,
                0.10,
                1.55,
                deckY,
                deckY + 0.05,
                VOXEL_PALETTE.laneMark,
                VOXEL_PALETTE.laneMark,
                0.45,
                0.82,
              );
            }
          }
        }
      } else if (sp.halfLeft >= 1.8 && sp.halfRight >= 1.8) {
        // 2-lane street (rank === 2): exact 8.0 m world-spaced dashed raised white center line
        for (let d = firstDash; d <= alongEnd - 1.5; d += dashPeriod) {
          const localU = d - sp.alongOffset;
          const dxCenter = sp.mx + sp.ux * localU;
          const dzCenter = sp.mz + sp.uz * localU;
          if (isInsideJunction(dxCenter, dzCenter, 2.0)) continue;
          emitExtrudedBox(
            out,
            dxCenter,
            dzCenter,
            sp.ux,
            sp.uz,
            0.10,
            1.45,
            deckY,
            deckY + 0.05,
            VOXEL_PALETTE.laneMark,
            VOXEL_PALETTE.laneMark,
            0.45,
            0.82,
          );
        }
      }
    }

    // 4. Raised 3D Curbs & Sidewalks (`縁石・歩道`: +0.15 m stone curb blocks flanking avenues & historic streets)
    const needsCurbs = (sp.rank >= 2 || sp.cobbleZone !== null) && !surfMid.elevated;
    if (needsCurbs && !isInsideJunction(sp.mx, sp.mz, 1.8)) {
      const curbW = sp.rank >= 2 ? 0.44 : 0.34;
      const curbHeight = 0.15;

      for (const side of [-1, 1] as const) {
        const sideHalf = side < 0 ? sp.halfLeft : sp.halfRight;
        const sideCurb = side < 0 ? sp.curbLeft : sp.curbRight;
        const walkW = side < 0 ? sp.walkLeft : sp.walkRight;
        if (!sideCurb || sideHalf < 1.0) continue;

        const curbOff = side * (sideHalf + curbW * 0.5);
        const curbX = sp.mx + rx * curbOff;
        const curbZ = sp.mz + rz * curbOff;
        // Break curbs cleanly at minor cross-street mouths so side alleys aren't walled off
        if (isNearCrossStreet(curbX, curbZ) || isBuilding?.(curbX, curbZ)) continue;

        const gCurb = maxFootprintGroundY(hf, roadHeight, curbX, curbZ, sp.ux, sp.uz, curbW * 0.5, halfL);
        const curbDeckY = Math.max(deckY, gCurb + DECK_TOP_OFFSET);
        const curbBaseY = gCurb + PLINTH_BASE_OFFSET;

        emitExtrudedBox(
          out,
          curbX,
          curbZ,
          sp.ux,
          sp.uz,
          curbW * 0.5,
          halfL,
          curbBaseY,
          curbDeckY + curbHeight,
          VOXEL_PALETTE.curbTop,
          VOXEL_PALETTE.curbShade,
          0.60,
          0.74,
        );

        if (walkW >= 0.35) {
          const walkOff = side * (sideHalf + curbW + walkW * 0.5);
          const walkX = sp.mx + rx * walkOff;
          const walkZ = sp.mz + rz * walkOff;
          const gWalk = maxFootprintGroundY(hf, roadHeight, walkX, walkZ, sp.ux, sp.uz, walkW * 0.5, halfL);
          const walkDeckY = Math.max(curbDeckY, gWalk + DECK_TOP_OFFSET);
          const walkBaseY = gWalk + PLINTH_BASE_OFFSET;

          if (avenueWithCobblePromenade) {
            // 3-tone stone cobble promenade sidewalks along Shijo, Sanjo & Gion avenues
            const rows = Math.max(2, Math.round(sp.len / 4.2));
            const rowL = sp.len / rows;
            for (let rIdx = 0; rIdx < rows; rIdx++) {
              const along = -halfL + (rIdx + 0.5) * rowL;
              const px = walkX + sp.ux * along;
              const pz = walkZ + sp.uz * along;
              const seed = hash1(((Math.round(px) * 73856093) ^ (Math.round(pz) * 19349663) ^ 17) | 0);
              const tone = seed < 0.35 ? 0 : seed < 0.72 ? 1 : 2;
              const extra = tone === 0 ? 0.015 : 0;
              emitExtrudedBox(
                out,
                px,
                pz,
                sp.ux,
                sp.uz,
                walkW * 0.48,
                rowL * 0.47,
                walkBaseY,
                walkDeckY + 0.13 + extra,
                VOXEL_PALETTE.cobble[tone],
                VOXEL_PALETTE.curbShade,
                0.50,
                0.78,
              );
            }
          } else {
            emitExtrudedBox(
              out,
              walkX,
              walkZ,
              sp.ux,
              sp.uz,
              walkW * 0.5,
              halfL,
              walkBaseY,
              walkDeckY + 0.125,
              VOXEL_PALETTE.sidewalkTile,
              VOXEL_PALETTE.curbShade,
              0.75,
              0.78,
            );
          }
        }
      }
    }
  }

  return finalizeCollector(out);
}

export interface BuildVoxelRoadsOptions {
  /**
   * Maximum unbuilt road tiles meshed per `update(camPos)` call (nearest unbuilt tile first).
   * Defaults to `1` in browser runtimes (prevents multi-tile frame spikes) and `Infinity` in headless Node.
   */
  maxBuildsPerFrame?: number;
  /**
   * Maximum cached 400 m road tile geometries kept in memory (`0` disables 3D road tiles
   * and skips indexing spatial road maps when initialized disabled). Defaults to `64`.
   */
  maxCachedTiles?: number;
  /**
   * Optional initial quality tier (`0` -> disabled/0, `1` -> 20, `2` -> 36, `3+` -> 64).
   * Overridden by explicit `maxCachedTiles` when both are provided.
   */
  tier?: number;
  /**
   * Optional exact building-footprint predicate so 3D road decks, lane dashes, curbs, sidewalks,
   * junction pads, and crosswalks clamp flush outside real building facades instead of penetrating them.
   */
  isBuilding?: BuildingFootprintFn;
}

export interface BuildVoxelRoadsAsyncOptions extends BuildVoxelRoadsOptions {
  yieldSlice?: () => Promise<void>;
}

function resolveInitialRoadTileCap(options?: BuildVoxelRoadsOptions): number {
  if (options?.maxCachedTiles !== undefined) {
    return Number.isFinite(options.maxCachedTiles)
      ? Math.max(0, Math.floor(options.maxCachedTiles))
      : MAX_CACHED_ROAD_TILES;
  }
  if (options?.tier !== undefined) return roadTileCacheCapForTier(options.tier);
  return MAX_CACHED_ROAD_TILES;
}

export interface VoxelRoadsController {
  group: THREE.Group;
  /** Shared voxel road ShaderMaterial (for inspection or external warmup). */
  readonly material: THREE.ShaderMaterial;
  /** Invisible 1-triangle warmup proxy attached to `group` so `prepare(vRoads.group)` compiles `'voxel-roads-3d'` upfront. */
  readonly warmupMesh: THREE.Mesh;
  update(camPos: THREE.Vector3, maxBuildsOverride?: number): void;
  /** Dynamically adjust the tile geometry cache cap (`0` hides group and evicts all tiles immediately). */
  setMaxCachedTiles(cap: number): void;
  /** Dynamically configure the tile cache cap from an adaptive quality tier (`0` -> 0/hidden, `1` -> 20, `2` -> 36, `3+` -> 64). */
  setQualityTier(tier: number): void;
  dispose(): void;
  /** Detected major road intersections (`rank >= 2`) for inspection and testing. */
  readonly intersections: readonly RoadIntersection[];
  /** Number of 400 m spatial tiles indexed across the road network. */
  readonly tileCount: number;
  /** Currently visible tile count after `update(camPos)`. */
  readonly activeTileCount: number;
  /** Currently resident built tile count in cache. */
  readonly cachedTileCount: number;
  /** Active tile geometry cache cap (`0` when disabled on Tier 0). */
  readonly maxCachedTiles: number;
  /** Total triangles across currently visible road tiles. */
  readonly activeTriangleCount: number;
  /** True when additional in-range tiles are queued to build on subsequent frames. */
  readonly hasPendingBuilds: boolean;
}

export type VoxelRoadsResult = VoxelRoadsController;

function createRoadWarmupMesh(material: THREE.ShaderMaterial): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0, 0.01]), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]), 3));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0]), 4));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = 'voxel-roads-warmup-proxy';
  mesh.visible = false;
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * Raised 3D Voxel Roads, Crosswalks, Lane Markings, Curbs & Historic Kyoto Stone Paving (`石畳`):
 * - Indexes `lines` (`LINE.road`) and major intersections into 400 m spatial tiles.
 * - Lazily builds at most 1 unbuilt tile per frame in browser (nearest first), hides above 260 m AGL,
 *   early-outs on < 20 m camera moves with zero per-frame allocations, and never casts sun shadows.
 * - Includes an invisible 1-tri warmup proxy inside `group` so `prepare(vRoads.group)` links `'voxel-roads-3d'` before mount.
 */
export function buildVoxelRoads(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  lines: LineFeature[],
  roadHeight?: RoadHeightFn,
  options?: BuildVoxelRoadsOptions,
): VoxelRoadsController {
  const group = new THREE.Group();
  group.name = 'voxel-roads-3d';

  const material = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.012,
    seamStrength: 0.22,
    stripeFade: true,
    cacheKey: 'voxel-roads-3d',
  });
  const warmupMesh = createRoadWarmupMesh(material);
  group.add(warmupMesh);

  const defaultMaxBuildsPerFrame =
    options?.maxBuildsPerFrame !== undefined
      ? Math.max(1, Math.floor(options.maxBuildsPerFrame))
      : typeof window !== 'undefined'
        ? 1
        : Infinity;

  const initialMaxCachedTiles = resolveInitialRoadTileCap(options);
  if (initialMaxCachedTiles === 0) {
    group.visible = false;
    return createVoxelRoadsController(
      group,
      material,
      warmupMesh,
      hf,
      roadHeight,
      defaultMaxBuildsPerFrame,
      [],
      new Map(),
      () => false,
      () => false,
      0,
    );
  }

  const intersections = detectRoadIntersections(lines, hf, roadHeight);

  // Spatial lookup (`32 m` grid) for fast junction clearance checks during curb & lane-marking generation
  const jCell = 32;
  const junctionGrid = new Map<string, RoadIntersection[]>();
  for (let i = 0; i < intersections.length; i++) {
    const j = intersections[i];
    const r = j.clearRadius + 4;
    const x0 = Math.floor((j.x - r) / jCell);
    const x1 = Math.floor((j.x + r) / jCell);
    const z0 = Math.floor((j.z - r) / jCell);
    const z1 = Math.floor((j.z + r) / jCell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        let list = junctionGrid.get(key);
        if (!list) {
          list = [];
          junctionGrid.set(key, list);
        }
        list.push(j);
      }
    }
  }

  const isInsideJunction = (x: number, z: number, extraMargin = 0): boolean => {
    const list = junctionGrid.get(`${Math.floor(x / jCell)},${Math.floor(z / jCell)}`);
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const j = list[i];
      const rad = j.clearRadius + extraMargin;
      if ((x - j.x) ** 2 + (z - j.z) ** 2 <= rad * rad) return true;
    }
    return false;
  };

  // Record minor side-street endpoints (`rank < 2`) so avenue curbs leave clean openings at side-alley mouths
  const minorGrid = new Map<string, MinorNodePoint[]>();
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank >= 2 || rank >= VOXEL_ROAD_WIDTH.length) continue;
    const pts = f.pts;
    if (pts.length < 4) continue;
    const rad = VOXEL_ROAD_WIDTH[rank] * 0.5 + 1.1;
    for (const idx of [0, pts.length - 2]) {
      const px = pts[idx];
      const pz = pts[idx + 1];
      const key = `${Math.floor(px / jCell)},${Math.floor(pz / jCell)}`;
      let list = minorGrid.get(key);
      if (!list) {
        list = [];
        minorGrid.set(key, list);
      }
      list.push({ x: px, z: pz, radius: rad });
    }
  }

  const isNearCrossStreet = (x: number, z: number): boolean => {
    const gx = Math.floor(x / jCell);
    const gz = Math.floor(z / jCell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = minorGrid.get(`${gx + dx},${gz + dz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          if ((x - m.x) ** 2 + (z - m.z) ** 2 <= m.radius * m.radius) return true;
        }
      }
    }
    return false;
  };

  // Bucket road sub-spans (~7 m chunks) and crosswalk arms into 400 m spatial tiles (integer keys = zero GC on update)
  const tiles = new Map<number, RoadTileData>();
  const getOrCreateTile = (wx: number, wz: number): RoadTileData => {
    const tx = Math.floor(wx / ROAD_TILE_SIZE);
    const tz = Math.floor(wz / ROAD_TILE_SIZE);
    const key = roadTileKey(tx, tz);
    let tile = tiles.get(key);
    if (!tile) {
      tile = {
        tx,
        tz,
        minX: tx * ROAD_TILE_SIZE,
        minZ: tz * ROAD_TILE_SIZE,
        maxX: (tx + 1) * ROAD_TILE_SIZE,
        maxZ: (tz + 1) * ROAD_TILE_SIZE,
        spans: [],
        crosswalkArms: [],
        junctionPads: [],
        mesh: null,
        triangleCount: 0,
        lastUsedSeq: 0,
      };
      tiles.set(key, tile);
    }
    return tile;
  };

  for (let i = 0; i < intersections.length; i++) {
    const j = intersections[i];
    getOrCreateTile(j.x, j.z).junctionPads.push(j);
    for (let a = 0; a < j.arms.length; a++) {
      const arm = j.arms[a];
      getOrCreateTile(arm.crosswalkX, arm.crosswalkZ).crosswalkArms.push({
        junctionX: j.x,
        junctionZ: j.z,
        arm,
      });
    }
  }

  const isBuilding = options?.isBuilding;
  for (let fIdx = 0; fIdx < lines.length; fIdx++) {
    const f = lines[fIdx];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank >= VOXEL_ROAD_WIDTH.length) continue;
    const motorway = (f.attr >> 4) === 3;
    if (motorway) continue;

    const width = VOXEL_ROAD_WIDTH[rank];
    const nominalHalfW = width * 0.5;
    const nominalWalkW = rank >= 3 ? 2.2 : rank === 2 ? 1.5 : 0;
    const pts = f.pts;
    let cumulative = 0;
    const featureSpans: RoadSpanRecord[] = [];

    for (let i = 0; i < pts.length - 2; i += 2) {
      const ax = pts[i];
      const az = pts[i + 1];
      const bx = pts[i + 2];
      const bz = pts[i + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const segLen = Math.hypot(dx, dz);
      if (segLen < 0.8) continue;

      // Include all major avenues (rank >= 2) plus historic Kyoto cobble streets (rank === 1 inside cobble zones)
      if (rank === 0) {
        cumulative += segLen;
        continue;
      }
      if (rank === 1) {
        const midCobble = getHistoricCobbleZone(0.5 * (ax + bx), 0.5 * (az + bz));
        if (!midCobble) {
          cumulative += segLen;
          continue;
        }
      }

      const ux = dx / segLen;
      const uz = dz / segLen;
      const chunkTarget = rank === 1 ? 8.0 : 12.0;
      const subCount = Math.max(1, Math.ceil(segLen / chunkTarget));
      const subLen = segLen / subCount;

      for (let k = 0; k < subCount; k++) {
        const t0 = k / subCount;
        const t1 = (k + 1) / subCount;
        const sAx = ax + dx * t0;
        const sAz = az + dz * t0;
        const sBx = ax + dx * t1;
        const sBz = az + dz * t1;
        const mx = 0.5 * (sAx + sBx);
        const mz = 0.5 * (sAz + sBz);
        const cobbleZone = getHistoricCobbleZone(mx, mz);

        if (rank < 2 && !cobbleZone) continue;

        featureSpans.push({
          ax: sAx,
          az: sAz,
          bx: sBx,
          bz: sBz,
          mx,
          mz,
          ux,
          uz,
          len: subLen,
          rank,
          width,
          halfLeft: nominalHalfW,
          halfRight: nominalHalfW,
          walkLeft: nominalWalkW,
          walkRight: nominalWalkW,
          curbLeft: true,
          curbRight: true,
          cobbleZone,
          alongOffset: cumulative + (k + 0.5) * subLen,
        });
      }
      cumulative += segLen;
    }

    if (isBuilding && featureSpans.length > 0) {
      for (let k = 0; k < featureSpans.length; k++) {
        const sp = featureSpans[k];
        sp.polySpans = featureSpans;
        sp.polyIndex = k;
        sp.clamped = false;
      }
    }
    for (let k = 0; k < featureSpans.length; k++) {
      const sp = featureSpans[k];
      getOrCreateTile(sp.mx, sp.mz).spans.push(sp);
    }
  }

  return createVoxelRoadsController(
    group,
    material,
    warmupMesh,
    hf,
    roadHeight,
    defaultMaxBuildsPerFrame,
    intersections,
    tiles,
    isInsideJunction,
    isNearCrossStreet,
    initialMaxCachedTiles,
    () => {
      junctionGrid.clear();
      minorGrid.clear();
      tiles.clear();
    },
    isBuilding,
  );
}

function createVoxelRoadsController(
  group: THREE.Group,
  material: THREE.ShaderMaterial,
  warmupMesh: THREE.Mesh,
  hf: Heightfield,
  roadHeight: RoadHeightFn | undefined,
  defaultMaxBuildsPerFrame: number,
  intersections: RoadIntersection[],
  tiles: Map<number, RoadTileData>,
  isInsideJunction: (x: number, z: number, extraMargin?: number) => boolean,
  isNearCrossStreet: (x: number, z: number) => boolean,
  initialMaxCachedTiles = MAX_CACHED_ROAD_TILES,
  releaseIndexMaps?: () => void,
  isBuilding?: BuildingFootprintFn,
): VoxelRoadsController {
  let activeTiles: RoadTileData[] = [];
  let scratchNextActive: RoadTileData[] = [];
  const pendingUnbuilt: RoadTileData[] = [];
  const pendingDistSq: number[] = [];
  const builtCache: RoadTileData[] = [];
  const activeSet = new Set<RoadTileData>();
  const moveThreshSq = ROAD_TILE_UPDATE_THRESHOLD * ROAD_TILE_UPDATE_THRESHOLD;
  let maxCachedTiles = Math.max(0, Math.floor(initialMaxCachedTiles));
  let useSeq = 0;
  let lastCamX = NaN;
  let lastCamZ = NaN;
  let highAltitudeHidden = false;
  let pendingBuildsRemaining = false;
  let disposed = false;

  if (maxCachedTiles <= 0) {
    group.visible = false;
  }

  const disposeTileMesh = (tile: RoadTileData) => {
    if (tile.mesh) {
      group.remove(tile.mesh);
      tile.mesh.geometry.dispose();
      tile.mesh = null;
      tile.triangleCount = 0;
    }
  };

  const evictExcessTiles = (refX: number, refZ: number) => {
    if (maxCachedTiles <= 0) {
      for (let i = 0; i < builtCache.length; i++) {
        disposeTileMesh(builtCache[i]);
      }
      builtCache.length = 0;
      activeTiles.length = 0;
      pendingBuildsRemaining = false;
      return;
    }
    if (builtCache.length <= maxCachedTiles) return;

    activeSet.clear();
    for (let i = 0; i < activeTiles.length; i++) activeSet.add(activeTiles[i]);
    const hasRef = Number.isFinite(refX) && Number.isFinite(refZ);
    builtCache.sort((a, b) => {
      const aVis = activeSet.has(a) ? 0 : 1;
      const bVis = activeSet.has(b) ? 0 : 1;
      if (aVis !== bVis) return aVis - bVis;
      if (hasRef) {
        const da = (a.minX + 200 - refX) ** 2 + (a.minZ + 200 - refZ) ** 2;
        const db = (b.minX + 200 - refX) ** 2 + (b.minZ + 200 - refZ) ** 2;
        if (da !== db) return da - db;
      }
      return b.lastUsedSeq - a.lastUsedSeq;
    });

    let activeEvicted = false;
    while (builtCache.length > maxCachedTiles) {
      const victim = builtCache.pop()!;
      disposeTileMesh(victim);
      if (activeSet.delete(victim)) activeEvicted = true;
    }
    if (activeEvicted) {
      let w = 0;
      for (let i = 0; i < activeTiles.length; i++) {
        if (activeSet.has(activeTiles[i])) activeTiles[w++] = activeTiles[i];
      }
      activeTiles.length = w;
    }
    activeSet.clear();
  };

  const ensureSpanClamped = (sp: RoadSpanRecord) => {
    if (!isBuilding || sp.clamped || !sp.polySpans || sp.polyIndex === undefined) return;
    const poly = sp.polySpans;
    const idx = sp.polyIndex;
    const rank = sp.rank;
    const nominalHalfW = sp.width * 0.5;
    const curbW = rank >= 2 ? 0.44 : 0.34;
    const nominalWalkW = rank >= 3 ? 2.2 : rank === 2 ? 1.5 : 0;
    const maxProbe = nominalHalfW + curbW + nominalWalkW + 0.4;
    const lo = Math.max(0, idx - 2);
    const hi = Math.min(poly.length - 1, idx + 2);
    const ensureRaw = (s: RoadSpanRecord) => {
      if (s.rawClearL === undefined) {
        s.rawClearL = probeSpanSideClearance(s.mx, s.mz, s.ux, s.uz, s.len, -1, maxProbe, isBuilding);
        s.rawClearR = probeSpanSideClearance(s.mx, s.mz, s.ux, s.uz, s.len, 1, maxProbe, isBuilding);
      }
    };
    ensureRaw(sp);
    let envL = sp.rawClearL!;
    let envR = sp.rawClearR!;
    for (let j = lo; j <= hi; j++) {
      if (j === idx) continue;
      const nb = poly[j];
      if (nb.ux * sp.ux + nb.uz * sp.uz <= 0.85) continue;
      ensureRaw(nb);
      if (nb.rawClearL! < envL) envL = nb.rawClearL!;
      if (nb.rawClearR! < envR) envR = nb.rawClearR!;
    }
    const clL = resolveClampedSideClearance(envL, rank, nominalHalfW, curbW, nominalWalkW);
    const clR = resolveClampedSideClearance(envR, rank, nominalHalfW, curbW, nominalWalkW);
    sp.halfLeft = clL.half;
    sp.curbLeft = clL.curb;
    sp.walkLeft = clL.walk;
    sp.halfRight = clR.half;
    sp.curbRight = clR.curb;
    sp.walkRight = clR.walk;
    sp.clamped = true;
  };

  const buildSingleTile = (tile: RoadTileData) => {
    if (isBuilding) {
      for (let i = 0; i < tile.spans.length; i++) ensureSpanClamped(tile.spans[i]);
    }
    const raw = buildRoadTileGeometry(tile, hf, roadHeight, isInsideJunction, isNearCrossStreet, isBuilding);
    const geo = voxelMeshToGeometry(raw);
    releaseGeometryOnUpload(geo);
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = `voxel-road-tile-${tile.tx}_${tile.tz}`;
    // Flat 5-15 cm road markings never cast sun shadows (no SHADOW_LAYER).
    mesh.visible = raw.quadCount > 0;
    tile.mesh = mesh;
    tile.triangleCount = raw.triangleCount;
    tile.lastUsedSeq = ++useSeq;
    group.add(mesh);
    builtCache.push(tile);
  };

  const setMaxCachedTiles = (cap: number) => {
    if (disposed) return;
    const next = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : MAX_CACHED_ROAD_TILES;
    const prev = maxCachedTiles;
    maxCachedTiles = next;
    if (next <= 0) {
      group.visible = false;
      evictExcessTiles(lastCamX, lastCamZ);
      lastCamX = NaN;
      lastCamZ = NaN;
      highAltitudeHidden = false;
      return;
    }
    if (prev <= 0) {
      group.visible = true;
      lastCamX = NaN;
      lastCamZ = NaN;
    }
    if (builtCache.length > maxCachedTiles) {
      evictExcessTiles(lastCamX, lastCamZ);
    }
  };

  const setQualityTier = (tier: number) => {
    setMaxCachedTiles(roadTileCacheCapForTier(tier));
  };

  const update = (camPos: THREE.Vector3, maxBuildsOverride?: number) => {
    if (disposed || maxCachedTiles <= 0 || tiles.size === 0) return;

    // Hide/defer 5-15 cm road marks at high flight altitude (> 260 m AGL, hysteresis 235 m)
    const groundY = hf.height(camPos.x, camPos.z);
    const agl = camPos.y - (Number.isFinite(groundY) ? groundY : 0);
    const nextHigh = highAltitudeHidden
      ? agl > ROAD_HIGH_ALTITUDE_HIDE_AGL - 25
      : agl > ROAD_HIGH_ALTITUDE_HIDE_AGL;
    if (nextHigh) {
      if (!highAltitudeHidden) {
        highAltitudeHidden = true;
        for (let i = 0; i < activeTiles.length; i++) {
          if (activeTiles[i].mesh) activeTiles[i].mesh!.visible = false;
        }
        activeTiles.length = 0;
        pendingBuildsRemaining = false;
      }
      return;
    }
    if (highAltitudeHidden) {
      highAltitudeHidden = false;
      lastCamX = NaN;
    }

    // Zero-allocation early-out when camera moved < 20 m and all nearby tiles are already built
    const dxMove = camPos.x - lastCamX;
    const dzMove = camPos.z - lastCamZ;
    if (!pendingBuildsRemaining && dxMove * dxMove + dzMove * dzMove < moveThreshSq) return;
    lastCamX = camPos.x;
    lastCamZ = camPos.z;

    const r = ROAD_TILE_VISIBLE_RADIUS;
    const r2 = r * r;
    const minTx = Math.floor((camPos.x - r) / ROAD_TILE_SIZE);
    const maxTx = Math.floor((camPos.x + r) / ROAD_TILE_SIZE);
    const minTz = Math.floor((camPos.z - r) / ROAD_TILE_SIZE);
    const maxTz = Math.floor((camPos.z + r) / ROAD_TILE_SIZE);

    for (let i = 0; i < activeTiles.length; i++) {
      if (activeTiles[i].mesh) activeTiles[i].mesh!.visible = false;
    }
    scratchNextActive.length = 0;
    pendingUnbuilt.length = 0;
    pendingDistSq.length = 0;

    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let tz = minTz; tz <= maxTz; tz++) {
        const tile = tiles.get(roadTileKey(tx, tz));
        if (!tile) continue;
        const dxBox = Math.max(tile.minX - camPos.x, 0, camPos.x - tile.maxX);
        const dzBox = Math.max(tile.minZ - camPos.z, 0, camPos.z - tile.maxZ);
        if (dxBox * dxBox + dzBox * dzBox > r2) continue;

        if (!tile.mesh) {
          const cx = tile.minX + ROAD_TILE_SIZE * 0.5 - camPos.x;
          const cz = tile.minZ + ROAD_TILE_SIZE * 0.5 - camPos.z;
          pendingUnbuilt.push(tile);
          pendingDistSq.push(cx * cx + cz * cz);
        } else {
          tile.mesh.visible = tile.triangleCount > 0;
          tile.lastUsedSeq = ++useSeq;
          scratchNextActive.push(tile);
        }
      }
    }

    const budget =
      maxBuildsOverride !== undefined ? Math.max(0, Math.floor(maxBuildsOverride)) : defaultMaxBuildsPerFrame;
    const maxNew = Math.max(0, maxCachedTiles - scratchNextActive.length);
    const toBuild = Math.min(budget, pendingUnbuilt.length, maxNew);
    for (let b = 0; b < toBuild; b++) {
      // Select nearest unbuilt tile first via O(k) linear scan (k <= ~9 tiles, zero allocations)
      let bestIdx = b;
      let bestD = pendingDistSq[b];
      for (let k = b + 1; k < pendingUnbuilt.length; k++) {
        if (pendingDistSq[k] < bestD) {
          bestD = pendingDistSq[k];
          bestIdx = k;
        }
      }
      if (bestIdx !== b) {
        const tmpTile = pendingUnbuilt[b];
        pendingUnbuilt[b] = pendingUnbuilt[bestIdx];
        pendingUnbuilt[bestIdx] = tmpTile;
        const tmpD = pendingDistSq[b];
        pendingDistSq[b] = pendingDistSq[bestIdx];
        pendingDistSq[bestIdx] = tmpD;
      }
      const chosen = pendingUnbuilt[b];
      buildSingleTile(chosen);
      scratchNextActive.push(chosen);
    }
    pendingBuildsRemaining = pendingUnbuilt.length > toBuild && scratchNextActive.length < maxCachedTiles;
    pendingUnbuilt.length = 0;
    pendingDistSq.length = 0;

    // Swap active tile lists without allocating a new array
    const prevActive = activeTiles;
    activeTiles = scratchNextActive;
    scratchNextActive = prevActive;
    scratchNextActive.length = 0;

    // Bound off-screen tile geometry cache during long cross-basin flights
    if (builtCache.length > maxCachedTiles) {
      evictExcessTiles(camPos.x, camPos.z);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (let i = 0; i < builtCache.length; i++) {
      disposeTileMesh(builtCache[i]);
    }
    group.remove(warmupMesh);
    warmupMesh.geometry.dispose();
    builtCache.length = 0;
    activeTiles.length = 0;
    scratchNextActive.length = 0;
    pendingUnbuilt.length = 0;
    pendingDistSq.length = 0;
    pendingBuildsRemaining = false;
    releaseIndexMaps?.();
    material.dispose();
  };

  return {
    group,
    material,
    warmupMesh,
    update,
    setMaxCachedTiles,
    setQualityTier,
    dispose,
    intersections,
    get tileCount() {
      return tiles.size;
    },
    get activeTileCount() {
      return activeTiles.length;
    },
    get cachedTileCount() {
      return builtCache.length;
    },
    get maxCachedTiles() {
      return maxCachedTiles;
    },
    get activeTriangleCount() {
      let sum = 0;
      for (let i = 0; i < activeTiles.length; i++) sum += activeTiles[i].triangleCount;
      return sum;
    },
    get hasPendingBuilds() {
      return pendingBuildsRemaining;
    },
  };
}

/**
 * Cooperative async version of `buildVoxelRoads` that slices intersection detection,
 * spatial grid indexing (`junctionGrid` / `minorGrid`), and 400 m tile bucketing into
 * `<= 3 ms` chunks via `yieldSlice`, producing output 100% identical to `buildVoxelRoads`.
 */
export async function buildVoxelRoadsAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  lines: LineFeature[],
  roadHeight?: RoadHeightFn,
  options?: BuildVoxelRoadsAsyncOptions,
): Promise<VoxelRoadsResult> {
  const yieldSlice = options?.yieldSlice ?? (() => yieldFrameWork(3));

  const group = new THREE.Group();
  group.name = 'voxel-roads-3d';

  const material = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.012,
    seamStrength: 0.22,
    stripeFade: true,
    cacheKey: 'voxel-roads-3d',
  });
  const warmupMesh = createRoadWarmupMesh(material);
  group.add(warmupMesh);

  const defaultMaxBuildsPerFrame =
    options?.maxBuildsPerFrame !== undefined
      ? Math.max(1, Math.floor(options.maxBuildsPerFrame))
      : typeof window !== 'undefined'
        ? 1
        : Infinity;

  const initialMaxCachedTiles = resolveInitialRoadTileCap(options);
  if (initialMaxCachedTiles === 0) {
    group.visible = false;
    return createVoxelRoadsController(
      group,
      material,
      warmupMesh,
      hf,
      roadHeight,
      defaultMaxBuildsPerFrame,
      [],
      new Map(),
      () => false,
      () => false,
      0,
    );
  }

  const detected = await detectRoadIntersectionsAsync(lines, hf, roadHeight, yieldSlice);
  const intersections = detected.intersections;
  let yielded = detected.yielded;
  let sliceStart = detected.sliceStart;
  if ((!yielded && lines.length > 0) || shouldYieldRoadSlice(sliceStart)) {
    await yieldSlice();
    yielded = true;
    sliceStart = performance.now();
  }
  const jCell = 32;
  const junctionGrid = new Map<string, RoadIntersection[]>();
  for (let i = 0; i < intersections.length; i++) {
    const j = intersections[i];
    const r = j.clearRadius + 4;
    const x0 = Math.floor((j.x - r) / jCell);
    const x1 = Math.floor((j.x + r) / jCell);
    const z0 = Math.floor((j.z - r) / jCell);
    const z1 = Math.floor((j.z + r) / jCell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        let list = junctionGrid.get(key);
        if (!list) {
          list = [];
          junctionGrid.set(key, list);
        }
        list.push(j);
      }
    }
    if ((i & 127) === 127 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const isInsideJunction = (x: number, z: number, extraMargin = 0): boolean => {
    const list = junctionGrid.get(`${Math.floor(x / jCell)},${Math.floor(z / jCell)}`);
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const j = list[i];
      const rad = j.clearRadius + extraMargin;
      if ((x - j.x) ** 2 + (z - j.z) ** 2 <= rad * rad) return true;
    }
    return false;
  };

  const minorGrid = new Map<string, MinorNodePoint[]>();
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind === LINE.road) {
      const rank = f.attr & 15;
      if (rank < 2 && rank < VOXEL_ROAD_WIDTH.length && f.pts.length >= 4) {
        const pts = f.pts;
        const rad = VOXEL_ROAD_WIDTH[rank] * 0.5 + 1.1;
        for (const idx of [0, pts.length - 2]) {
          const px = pts[idx];
          const pz = pts[idx + 1];
          const key = `${Math.floor(px / jCell)},${Math.floor(pz / jCell)}`;
          let list = minorGrid.get(key);
          if (!list) {
            list = [];
            minorGrid.set(key, list);
          }
          list.push({ x: px, z: pz, radius: rad });
        }
      }
    }
    if ((i & 255) === 255 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const isNearCrossStreet = (x: number, z: number): boolean => {
    const gx = Math.floor(x / jCell);
    const gz = Math.floor(z / jCell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = minorGrid.get(`${gx + dx},${gz + dz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          if ((x - m.x) ** 2 + (z - m.z) ** 2 <= m.radius * m.radius) return true;
        }
      }
    }
    return false;
  };

  const tiles = new Map<number, RoadTileData>();
  const getOrCreateTile = (wx: number, wz: number): RoadTileData => {
    const tx = Math.floor(wx / ROAD_TILE_SIZE);
    const tz = Math.floor(wz / ROAD_TILE_SIZE);
    const key = roadTileKey(tx, tz);
    let tile = tiles.get(key);
    if (!tile) {
      tile = {
        tx,
        tz,
        minX: tx * ROAD_TILE_SIZE,
        minZ: tz * ROAD_TILE_SIZE,
        maxX: (tx + 1) * ROAD_TILE_SIZE,
        maxZ: (tz + 1) * ROAD_TILE_SIZE,
        spans: [],
        crosswalkArms: [],
        junctionPads: [],
        mesh: null,
        triangleCount: 0,
        lastUsedSeq: 0,
      };
      tiles.set(key, tile);
    }
    return tile;
  };

  for (let i = 0; i < intersections.length; i++) {
    const j = intersections[i];
    getOrCreateTile(j.x, j.z).junctionPads.push(j);
    for (let a = 0; a < j.arms.length; a++) {
      const arm = j.arms[a];
      getOrCreateTile(arm.crosswalkX, arm.crosswalkZ).crosswalkArms.push({
        junctionX: j.x,
        junctionZ: j.z,
        arm,
      });
    }
    if ((i & 127) === 127 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const isBuilding = options?.isBuilding;
  let spanSteps = 0;
  for (let fIdx = 0; fIdx < lines.length; fIdx++) {
    const f = lines[fIdx];
    if (f.kind === LINE.road) {
      const rank = f.attr & 15;
      const motorway = (f.attr >> 4) === 3;
      if (rank < VOXEL_ROAD_WIDTH.length && !motorway) {
        const width = VOXEL_ROAD_WIDTH[rank];
        const nominalHalfW = width * 0.5;
        const nominalWalkW = rank >= 3 ? 2.2 : rank === 2 ? 1.5 : 0;
        const pts = f.pts;
        let cumulative = 0;
        const featureSpans: RoadSpanRecord[] = [];

        for (let i = 0; i < pts.length - 2; i += 2) {
          const ax = pts[i];
          const az = pts[i + 1];
          const bx = pts[i + 2];
          const bz = pts[i + 3];
          const dx = bx - ax;
          const dz = bz - az;
          const segLen = Math.hypot(dx, dz);
          if (segLen < 0.8) continue;

          if (rank === 0) {
            cumulative += segLen;
            continue;
          }
          if (rank === 1) {
            const midCobble = getHistoricCobbleZone(0.5 * (ax + bx), 0.5 * (az + bz));
            if (!midCobble) {
              cumulative += segLen;
              continue;
            }
          }

          const ux = dx / segLen;
          const uz = dz / segLen;
          const chunkTarget = rank === 1 ? 8.0 : 12.0;
          const subCount = Math.max(1, Math.ceil(segLen / chunkTarget));
          const subLen = segLen / subCount;

          for (let k = 0; k < subCount; k++) {
            const t0 = k / subCount;
            const t1 = (k + 1) / subCount;
            const sAx = ax + dx * t0;
            const sAz = az + dz * t0;
            const sBx = ax + dx * t1;
            const sBz = az + dz * t1;
            const mx = 0.5 * (sAx + sBx);
            const mz = 0.5 * (sAz + sBz);
            const cobbleZone = getHistoricCobbleZone(mx, mz);

            if (rank < 2 && !cobbleZone) continue;

            featureSpans.push({
              ax: sAx,
              az: sAz,
              bx: sBx,
              bz: sBz,
              mx,
              mz,
              ux,
              uz,
              len: subLen,
              rank,
              width,
              halfLeft: nominalHalfW,
              halfRight: nominalHalfW,
              walkLeft: nominalWalkW,
              walkRight: nominalWalkW,
              curbLeft: true,
              curbRight: true,
              cobbleZone,
              alongOffset: cumulative + (k + 0.5) * subLen,
            });
            if ((++spanSteps & 255) === 0 && shouldYieldRoadSlice(sliceStart)) {
              await yieldSlice();
              yielded = true;
              sliceStart = performance.now();
            }
          }
          cumulative += segLen;
        }

        if (isBuilding && featureSpans.length > 0) {
          for (let k = 0; k < featureSpans.length; k++) {
            const sp = featureSpans[k];
            sp.polySpans = featureSpans;
            sp.polyIndex = k;
            sp.clamped = false;
          }
        }
        for (let k = 0; k < featureSpans.length; k++) {
          const sp = featureSpans[k];
          getOrCreateTile(sp.mx, sp.mz).spans.push(sp);
        }
      }
    }
    if ((fIdx & 31) === 31 && shouldYieldRoadSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  return createVoxelRoadsController(
    group,
    material,
    warmupMesh,
    hf,
    roadHeight,
    defaultMaxBuildsPerFrame,
    intersections,
    tiles,
    isInsideJunction,
    isNearCrossStreet,
    initialMaxCachedTiles,
    () => {
      junctionGrid.clear();
      minorGrid.clear();
      tiles.clear();
    },
    isBuilding,
  );
}
