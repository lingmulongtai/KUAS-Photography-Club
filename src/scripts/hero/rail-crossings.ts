import type { LineFeature } from './lines-data.ts';
import type { RailwayRoute } from './railway-path.ts';
import type { TransportSpan } from './transport-spans.ts';
import { yieldFrameWork } from './task-yield.ts';

/** Matches `LINE.road` in `lines-data.ts` without pulling in Three.js-bearing loaders. */
const LINE_ROAD = 0;

/** Spatial hash cell sizes (metres) and exact IEEE-754 reciprocals. */
const ROAD_CELL_M = 128;
const INV_ROAD_CELL_M = 1 / ROAD_CELL_M;
const SPAN_CELL_M = 64;
const INV_SPAN_CELL_M = 1 / SPAN_CELL_M;

/**
 * Collision-free numeric cell hash:
 * - Fast 30-bit V8 SMI path for cells in [-16384, +16383] (±1,048 km at 64 m; zero HeapNumber allocs).
 * - Disjoint safe-integer fallback beyond ±1,048 km.
 */
const SMI_HALF = 16384;
const SMI_LIMIT = 1073741824;
const BIG_OFFSET = 1048576;
const BIG_STRIDE = 2097152;
function cellKey(ci: number, cj: number): number {
  if (ci >= -SMI_HALF && ci < SMI_HALF && cj >= -SMI_HALF && cj < SMI_HALF) {
    return ((ci + SMI_HALF) << 15) | (cj + SMI_HALF);
  }
  return SMI_LIMIT + (ci + BIG_OFFSET) * BIG_STRIDE + (cj + BIG_OFFSET);
}

/** Max |cos(angle)| between rail and road tangents (~>34.9° crossing angle). */
const MAX_PARALLEL_COS = 0.82;

/** Distance (m) around heavy-rail stations excluded as station interiors. */
const STATION_EXCLUSION_M = 35;

/** Multi-lane / dual-carriageway hits within this along-route distance (m) merge into one crossing. */
const CLUSTER_MERGE_M = 32;

/** Extra horizontal clearance (m) beyond half span width for elevated bridge/viaduct rejection. */
const SPAN_MARGIN_EXTRA_M = 10;

/** Height above ground (m) at which a mapped road deck is treated as a bridge/overpass. */
const BRIDGE_HEIGHT_MARGIN_M = 1.0;

/** Train crossing activation parameters (metres / seconds). */
const APPROACH_TIME_S = 10;
const MIN_APPROACH_M = 140;
const MAX_APPROACH_M = 220;
const CLEAR_MARGIN_M = 14;
const DEFAULT_RIDER_HALF_SPAN_M = 28;
const INTENSITY_NEAR_M = 22;
const INTENSITY_FAR_M = 340;
const PAN_SOFTEN_M = 12;
const MAX_PAN = 0.88;

const DEFAULT_YIELD_SLICE = (): Promise<void> => yieldFrameWork(3);

/**
 * Compact flat Structure-of-Arrays (SoA) table of verified surface grade crossings (踏切)
 * indexed in route order for zero-GC per-frame evaluation.
 */
export interface GradeCrossingTable {
  readonly count: number;
  readonly routeCount: number;
  readonly routeIds: readonly string[];
  readonly routeStart: Int32Array;
  readonly routeCountByRoute: Int32Array;
  readonly routeIndex: Int16Array;
  readonly alongDist: Float32Array;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly z: Float32Array;
  readonly roadRank: Uint8Array;
  readonly isTram: Uint8Array;
}

/**
 * Structural subset matching `LiveTrainFleet` from `voxel-vehicles.ts`
 * so `rail-crossings.ts` stays completely decoupled from Three.js.
 */
export interface TrainFleetLike {
  readonly routeCount: number;
  readonly serviceCount: number;
  readonly routeIds: readonly string[];
  readonly routeServiceStart: ArrayLike<number>;
  readonly routeServiceCount: ArrayLike<number>;
  readonly svcRoute: ArrayLike<number>;
  readonly svcX: ArrayLike<number>;
  readonly svcY: ArrayLike<number>;
  readonly svcZ: ArrayLike<number>;
  readonly svcDist: ArrayLike<number>;
  readonly svcHalfSpan: ArrayLike<number>;
  readonly svcSpeed: ArrayLike<number>;
  readonly svcDir: ArrayLike<number>;
  readonly svcVisible: ArrayLike<number>;
  readonly svcState: ArrayLike<number>;
}

/** Optional live state of the user's rail-ride train so crossings activate for the rider's train too. */
export interface RiderTrainHint {
  routeId: string;
  alongDist: number;
  speedMps: number;
  inTunnel: boolean;
  halfSpanM?: number;
}

/** Reusable mutable evaluation output struct (allocate once with `createCrossingEvalResult`). */
export interface CrossingEvalResult {
  active: boolean;
  intensity: number;
  distM: number;
  pan: number;
  crossingId: number;
  isTram: boolean;
}

export interface BuildGradeCrossingsOptions {
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number;
  transportSpans?: readonly TransportSpan[];
  yieldSlice?: () => Promise<void>;
}

export function createCrossingEvalResult(): CrossingEvalResult {
  return {
    active: false,
    intensity: 0,
    distM: Infinity,
    pan: 0,
    crossingId: -1,
    isTram: false,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(x: number, edge0: number, edge1: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

interface SpanSeg {
  ax: number;
  az: number;
  vx: number;
  vz: number;
  invLenSq: number;
  marginSq: number;
}

interface RawCrossingHit {
  alongDist: number;
  x: number;
  y: number;
  z: number;
  roadRank: number;
}

function isNearTransportSpan(
  spanGrid: Map<number, SpanSeg[]>,
  hx: number,
  hz: number,
): boolean {
  const list = spanGrid.get(cellKey(Math.floor(hx / SPAN_CELL_M), Math.floor(hz / SPAN_CELL_M)));
  if (!list) return false;
  for (let i = 0; i < list.length; i++) {
    const seg = list[i];
    const rx = hx - seg.ax;
    const rz = hz - seg.az;
    const t = seg.invLenSq > 0 ? clamp((rx * seg.vx + rz * seg.vz) * seg.invLenSq, 0, 1) : 0;
    const dx = rx - seg.vx * t;
    const dz = rz - seg.vz * t;
    if (dx * dx + dz * dz <= seg.marginSq) return true;
  }
  return false;
}

function isNearStation(
  stations: readonly { code: string; distance: number }[],
  alongDist: number,
): boolean {
  for (let k = 0; k < stations.length; k++) {
    if (Math.abs(alongDist - stations[k].distance) <= STATION_EXCLUSION_M) return true;
  }
  return false;
}

function* buildGradeCrossingsSteps(
  routes: readonly RailwayRoute[],
  lines: readonly LineFeature[],
  ground: (x: number, z: number) => number,
  opts?: BuildGradeCrossingsOptions,
): Generator<void, GradeCrossingTable> {
  const routeCount = routes.length;
  const routeIds: string[] = new Array(routeCount);
  const routeStart = new Int32Array(routeCount);
  const routeCountByRoute = new Int32Array(routeCount);
  for (let r = 0; r < routeCount; r++) {
    routeIds[r] = routes[r].id;
  }

  if (routeCount === 0 || lines.length === 0) {
    return {
      count: 0,
      routeCount,
      routeIds,
      routeStart,
      routeCountByRoute,
      routeIndex: new Int16Array(0),
      alongDist: new Float32Array(0),
      x: new Float32Array(0),
      y: new Float32Array(0),
      z: new Float32Array(0),
      roadRank: new Uint8Array(0),
      isTram: new Uint8Array(0),
    };
  }

  // 0. Pre-seed spatial hash grids ONLY with cells actually touched by eligible surface rail segments.
  // Any road/span segment outside these cells cannot geometrically intersect or shelter a crossing,
  // skipping ~95% of city-wide road geometry while producing bit-for-bit identical crossings.
  const spans = opts?.transportSpans;
  const hasSpans = spans !== undefined && spans.length > 0;
  const roadGrid = new Map<number, number[]>();
  const spanGrid = hasSpans ? new Map<number, SpanSeg[]>() : null;
  const railCellCi: number[] = [];
  const railCellCj: number[] = [];
  let railMinX = Infinity;
  let railMaxX = -Infinity;
  let railMinZ = Infinity;
  let railMaxZ = -Infinity;

  for (let r = 0; r < routeCount; r++) {
    const route = routes[r];
    if (route.id === 'jr-shinkansen' || !route.points || route.points.length < 2) continue;
    const pts = route.points;
    const states = route.states;
    const hasStates = Array.isArray(states) && states.length > 0;
    const segCount = pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      if ((i & 511) === 511) yield;
      if (hasStates) {
        const sIdx = i < states.length ? i : states.length - 1;
        const cur = states[sIdx];
        const prev = sIdx > 0 ? states[sIdx - 1] : cur;
        const next = sIdx + 1 < states.length ? states[sIdx + 1] : cur;
        if (cur !== 0 || prev !== 0 || next !== 0) continue;
      }
      const ax = pts[i][0];
      const az = pts[i][1];
      const bx = pts[i + 1][0];
      const bz = pts[i + 1][1];
      const minX = ax < bx ? ax : bx;
      const maxX = ax > bx ? ax : bx;
      const minZ = az < bz ? az : bz;
      const maxZ = az > bz ? az : bz;
      if (minX < railMinX) railMinX = minX;
      if (maxX > railMaxX) railMaxX = maxX;
      if (minZ < railMinZ) railMinZ = minZ;
      if (maxZ > railMaxZ) railMaxZ = maxZ;

      const minCi = Math.floor(minX * INV_ROAD_CELL_M);
      const maxCi = Math.floor(maxX * INV_ROAD_CELL_M);
      const minCj = Math.floor(minZ * INV_ROAD_CELL_M);
      const maxCj = Math.floor(maxZ * INV_ROAD_CELL_M);
      for (let ci = minCi; ci <= maxCi; ci++) {
        for (let cj = minCj; cj <= maxCj; cj++) {
          const key = cellKey(ci, cj);
          if (!roadGrid.has(key)) {
            roadGrid.set(key, []);
            railCellCi.push(ci);
            railCellCj.push(cj);
          }
        }
      }

      if (spanGrid) {
        const sMinCi = Math.floor(minX * INV_SPAN_CELL_M);
        const sMaxCi = Math.floor(maxX * INV_SPAN_CELL_M);
        const sMinCj = Math.floor(minZ * INV_SPAN_CELL_M);
        const sMaxCj = Math.floor(maxZ * INV_SPAN_CELL_M);
        for (let ci = sMinCi; ci <= sMaxCi; ci++) {
          for (let cj = sMinCj; cj <= sMaxCj; cj++) {
            const key = cellKey(ci, cj);
            if (!spanGrid.has(key)) spanGrid.set(key, []);
          }
        }
      }
    }
  }

  if (roadGrid.size === 0) {
    return {
      count: 0,
      routeCount,
      routeIds,
      routeStart,
      routeCountByRoute,
      routeIndex: new Int16Array(0),
      alongDist: new Float32Array(0),
      x: new Float32Array(0),
      y: new Float32Array(0),
      z: new Float32Array(0),
      roadRank: new Uint8Array(0),
      isTram: new Uint8Array(0),
    };
  }

  // Optional dense 1-byte occupancy mask for O(1) road-segment pre-rejection without Map hashing.
  const baseCi = Math.floor(railMinX * INV_ROAD_CELL_M);
  const endCi = Math.floor(railMaxX * INV_ROAD_CELL_M);
  const baseCj = Math.floor(railMinZ * INV_ROAD_CELL_M);
  const endCj = Math.floor(railMaxZ * INV_ROAD_CELL_M);
  const maskW = endCi - baseCi + 1;
  const maskH = endCj - baseCj + 1;
  const maskSize = maskW * maskH;
  let railCellMask: Uint8Array | null = null;
  if (maskW > 0 && maskH > 0 && maskSize <= 262144) {
    railCellMask = new Uint8Array(maskSize);
    for (let i = 0; i < railCellCi.length; i++) {
      railCellMask[(railCellCi[i] - baseCi) * maskH + (railCellCj[i] - baseCj)] = 1;
    }
  }

  yield;
  // 1. Populate the 64 m elevated transport-span grid ONLY for cells touched by surface rail.
  if (spanGrid && spans) {
    for (let s = 0; s < spans.length; s++) {
      if ((s & 255) === 255) yield;
      const span = spans[s];
      const pts = span.points;
      if (!pts || pts.length < 2) continue;
      const margin = span.width * 0.5 + SPAN_MARGIN_EXTRA_M;
      const marginSq = margin * margin;
      const boundMinX = railMinX - margin;
      const boundMaxX = railMaxX + margin;
      const boundMinZ = railMinZ - margin;
      const boundMaxZ = railMaxZ + margin;

      for (let i = 1; i < pts.length; i++) {
        const ax = pts[i - 1][0];
        const az = pts[i - 1][1];
        const bx = pts[i][0];
        const bz = pts[i][1];
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        if (maxX < boundMinX || minX > boundMaxX) continue;
        const minZ = az < bz ? az : bz;
        const maxZ = az > bz ? az : bz;
        if (maxZ < boundMinZ || minZ > boundMaxZ) continue;

        const minCi = Math.floor((minX - margin) * INV_SPAN_CELL_M);
        const maxCi = Math.floor((maxX + margin) * INV_SPAN_CELL_M);
        const minCj = Math.floor((minZ - margin) * INV_SPAN_CELL_M);
        const maxCj = Math.floor((maxZ + margin) * INV_SPAN_CELL_M);
        let seg: SpanSeg | null = null;
        for (let ci = minCi; ci <= maxCi; ci++) {
          for (let cj = minCj; cj <= maxCj; cj++) {
            const bucket = spanGrid.get(cellKey(ci, cj));
            if (!bucket) continue;
            if (!seg) {
              const vx = bx - ax;
              const vz = bz - az;
              const lenSq = vx * vx + vz * vz;
              seg = {
                ax,
                az,
                vx,
                vz,
                invLenSq: lenSq > 1e-8 ? 1 / lenSq : 0,
                marginSq,
              };
            }
            bucket.push(seg);
          }
        }
      }
    }
  }

  yield;

  // 2. Single-pass index of eligible surface non-expressway road segments touching rail cells.
  const rAx: number[] = [];
  const rAz: number[] = [];
  const rBx: number[] = [];
  const rBz: number[] = [];
  const rDx: number[] = [];
  const rDz: number[] = [];
  const rRank: number[] = [];
  let roadSegCount = 0;

  for (let i = 0; i < lines.length; i++) {
    if ((i & 1023) === 1023) yield;
    const f = lines[i];
    if (f.kind !== LINE_ROAD) continue;
    const rank = f.attr & 15;
    const category = f.attr >> 4;
    if (rank < 1 || category === 3) continue;
    const pts = f.pts;
    for (let p = 2; p < pts.length; p += 2) {
      const ax = pts[p - 2];
      const az = pts[p - 1];
      const bx = pts[p];
      const bz = pts[p + 1];
      const minX = ax < bx ? ax : bx;
      const maxX = ax > bx ? ax : bx;
      if (maxX < railMinX || minX > railMaxX) continue;
      const minZ = az < bz ? az : bz;
      const maxZ = az > bz ? az : bz;
      if (maxZ < railMinZ || minZ > railMaxZ) continue;

      const minCi = Math.floor(minX * INV_ROAD_CELL_M);
      const maxCi = Math.floor(maxX * INV_ROAD_CELL_M);
      const minCj = Math.floor(minZ * INV_ROAD_CELL_M);
      const maxCj = Math.floor(maxZ * INV_ROAD_CELL_M);

      if (minCi === maxCi && minCj === maxCj) {
        if (railCellMask !== null && railCellMask[(minCi - baseCi) * maskH + (minCj - baseCj)] === 0) {
          continue;
        }
        const bucket = roadGrid.get(cellKey(minCi, minCj));
        if (!bucket) continue;
        const sx = bx - ax;
        const sz = bz - az;
        const sLen = Math.hypot(sx, sz);
        if (sLen < 1e-4) continue;
        const segId = roadSegCount++;
        rAx.push(ax);
        rAz.push(az);
        rBx.push(bx);
        rBz.push(bz);
        rDx.push(sx / sLen);
        rDz.push(sz / sLen);
        rRank.push(rank);
        bucket.push(segId);
      } else {
        let segId = -1;
        multiCell: for (let ci = minCi; ci <= maxCi; ci++) {
          for (let cj = minCj; cj <= maxCj; cj++) {
            const bucket = roadGrid.get(cellKey(ci, cj));
            if (!bucket) continue;
            if (segId < 0) {
              const sx = bx - ax;
              const sz = bz - az;
              const sLen = Math.hypot(sx, sz);
              if (sLen < 1e-4) break multiCell;
              segId = roadSegCount++;
              rAx.push(ax);
              rAz.push(az);
              rBx.push(bx);
              rBz.push(bz);
              rDx.push(sx / sLen);
              rDz.push(sz / sLen);
              rRank.push(rank);
            }
            bucket.push(segId);
          }
        }
      }
    }
  }

  yield;

  const roadHeight = opts?.roadHeight;
  const seenStamp = new Int32Array(roadSegCount);
  let stamp = 0;

  // Flat output builders accumulated route by route.
  const outRouteIndex: number[] = [];
  const outAlongDist: number[] = [];
  const outX: number[] = [];
  const outY: number[] = [];
  const outZ: number[] = [];
  const outRoadRank: number[] = [];
  const outIsTram: number[] = [];

  for (let r = 0; r < routeCount; r++) {
    routeStart[r] = outAlongDist.length;
    const route = routes[r];
    if (route.id === 'jr-shinkansen' || !route.points || route.points.length < 2) {
      routeCountByRoute[r] = 0;
      continue;
    }

    const pts = route.points;
    const states = route.states;
    const hasStates = Array.isArray(states) && states.length > 0;
    const stations = route.stations;
    const isTram = route.id.startsWith('randen');
    const checkStations = !isTram && Array.isArray(stations) && stations.length > 0;

    const hits: RawCrossingHit[] = [];
    let cumDist = 0;
    const segCount = pts.length - 1;

    for (let i = 0; i < segCount; i++) {
      if ((i & 127) === 127) yield;
      const ax = pts[i][0];
      const az = pts[i][1];
      const bx = pts[i + 1][0];
      const bz = pts[i + 1][1];
      const rx = bx - ax;
      const rz = bz - az;
      const rLen = Math.hypot(rx, rz);
      const segStartDist = cumDist;
      cumDist += rLen;
      if (rLen < 1e-4) continue;

      // Rule 2: strictly surface rail with no adjacent viaduct/tunnel/underground portal.
      if (hasStates) {
        const sIdx = i < states.length ? i : states.length - 1;
        const cur = states[sIdx];
        const prev = sIdx > 0 ? states[sIdx - 1] : cur;
        const next = sIdx + 1 < states.length ? states[sIdx + 1] : cur;
        if (cur !== 0 || prev !== 0 || next !== 0) continue;
      }

      const rux = rx / rLen;
      const ruz = rz / rLen;
      const rMinX = ax < bx ? ax : bx;
      const rMaxX = ax > bx ? ax : bx;
      const rMinZ = az < bz ? az : bz;
      const rMaxZ = az > bz ? az : bz;

      const minCi = Math.floor(rMinX / ROAD_CELL_M);
      const maxCi = Math.floor(rMaxX / ROAD_CELL_M);
      const minCj = Math.floor(rMinZ / ROAD_CELL_M);
      const maxCj = Math.floor(rMaxZ / ROAD_CELL_M);

      stamp++;
      for (let ci = minCi; ci <= maxCi; ci++) {
        for (let cj = minCj; cj <= maxCj; cj++) {
          const bucket = roadGrid.get(cellKey(ci, cj));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const segId = bucket[k];
            if (seenStamp[segId] === stamp) continue;
            seenStamp[segId] = stamp;

            const cx = rAx[segId];
            const cz = rAz[segId];
            const dx = rBx[segId];
            const dz = rBz[segId];

            // Fast AABB reject before dot/cross math.
            if (
              rMaxX < (cx < dx ? cx : dx) ||
              rMinX > (cx > dx ? cx : dx) ||
              rMaxZ < (cz < dz ? cz : dz) ||
              rMinZ > (cz > dz ? cz : dz)
            ) {
              continue;
            }

            // Rule 4: reject parallel / street-running overlap (require ~>35° crossing angle).
            const rdx = rDx[segId];
            const rdz = rDz[segId];
            if (Math.abs(rux * rdx + ruz * rdz) > MAX_PARALLEL_COS) continue;

            // Exact 2D segment-segment intersection.
            const sx = dx - cx;
            const sz = dz - cz;
            const denom = rx * sz - rz * sx;
            if (Math.abs(denom) < 1e-9) continue;

            const qpx = cx - ax;
            const qpz = cz - az;
            const t = (qpx * sz - qpz * sx) / denom;
            if (t < -1e-6 || t > 1 + 1e-6) continue;
            const u = (qpx * rz - qpz * rx) / denom;
            if (u < -1e-6 || u > 1 + 1e-6) continue;

            const tc = t < 0 ? 0 : t > 1 ? 1 : t;
            const hx = ax + rx * tc;
            const hz = az + rz * tc;
            const hitDist = segStartDist + rLen * tc;

            // Rule 6: exclude heavy-rail station interiors.
            if (checkStations && isNearStation(stations, hitDist)) continue;

            // Rule 5b: reject hits near elevated transport spans (bridges & viaducts).
            if (spanGrid && isNearTransportSpan(spanGrid, hx, hz)) continue;

            // Rule 5a: reject hits where road deck is elevated above ground.
            const gy = ground(hx, hz);
            if (roadHeight && roadHeight(hx, hz, rdx, rdz) > gy + BRIDGE_HEIGHT_MARGIN_M) {
              continue;
            }

            hits.push({
              alongDist: hitDist,
              x: hx,
              y: gy,
              z: hz,
              roadRank: rRank[segId],
            });
          }
        }
      }
    }

    // Rule 8: cluster multi-lane hits along each route within 32 m (keeping highest roadRank).
    if (hits.length > 0) {
      hits.sort((a, b) => a.alongDist - b.alongDist || b.roadRank - a.roadRank);
      const tramFlag = isTram ? 1 : 0;
      let clusterStart = hits[0].alongDist;
      let lastUniqueDist = hits[0].alongDist;
      let sumDist = hits[0].alongDist;
      let sumX = hits[0].x;
      let sumZ = hits[0].z;
      let firstY = hits[0].y;
      let maxRank = hits[0].roadRank;
      let clusterCount = 1;

      const flushCluster = () => {
        const inv = 1 / clusterCount;
        const cx = sumX * inv;
        const cz = sumZ * inv;
        const cy = clusterCount === 1 ? firstY : ground(cx, cz);
        outRouteIndex.push(r);
        outAlongDist.push(sumDist * inv);
        outX.push(cx);
        outY.push(cy);
        outZ.push(cz);
        outRoadRank.push(maxRank);
        outIsTram.push(tramFlag);
      };

      for (let h = 1; h < hits.length; h++) {
        const hit = hits[h];
        if (hit.alongDist - clusterStart <= CLUSTER_MERGE_M) {
          if (hit.roadRank > maxRank) maxRank = hit.roadRank;
          // Deduplicate coincident shared-vertex hits so polyline vertices never skew the centroid.
          if (hit.alongDist - lastUniqueDist >= 0.1) {
            lastUniqueDist = hit.alongDist;
            sumDist += hit.alongDist;
            sumX += hit.x;
            sumZ += hit.z;
            clusterCount++;
          }
        } else {
          flushCluster();
          clusterStart = hit.alongDist;
          lastUniqueDist = hit.alongDist;
          sumDist = hit.alongDist;
          sumX = hit.x;
          sumZ = hit.z;
          firstY = hit.y;
          maxRank = hit.roadRank;
          clusterCount = 1;
        }
      }
      flushCluster();
    }

    routeCountByRoute[r] = outAlongDist.length - routeStart[r];
    yield;
  }

  return {
    count: outAlongDist.length,
    routeCount,
    routeIds,
    routeStart,
    routeCountByRoute,
    routeIndex: Int16Array.from(outRouteIndex),
    alongDist: Float32Array.from(outAlongDist),
    x: Float32Array.from(outX),
    y: Float32Array.from(outY),
    z: Float32Array.from(outZ),
    roadRank: Uint8Array.from(outRoadRank),
    isTram: Uint8Array.from(outIsTram),
  };
}

/**
 * Synchronously detect verified Kyoto surface grade crossings from railway routes and road lines.
 */
export function buildGradeCrossings(
  routes: readonly RailwayRoute[],
  lines: readonly LineFeature[],
  ground: (x: number, z: number) => number,
  opts?: BuildGradeCrossingsOptions,
): GradeCrossingTable {
  const steps = buildGradeCrossingsSteps(routes, lines, ground, opts);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Cooperatively build the grade crossing table in <= 3 ms slices so main-thread input/paint never stalls.
 */
export async function buildGradeCrossingsAsync(
  routes: readonly RailwayRoute[],
  lines: readonly LineFeature[],
  ground: (x: number, z: number) => number,
  opts?: BuildGradeCrossingsOptions,
): Promise<GradeCrossingTable> {
  const yieldSlice = opts?.yieldSlice ?? DEFAULT_YIELD_SLICE;
  const steps = buildGradeCrossingsSteps(routes, lines, ground, opts);
  let sliceStart = performance.now();
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      if (performance.now() - sliceStart >= 3) {
        await yieldSlice();
        sliceStart = performance.now();
      }
    }
  } finally {
    steps.return(undefined as unknown as GradeCrossingTable);
  }
}

/** Resolve route index in `fleet` for crossing route index `r` (O(1) fast path, zero allocations). */
function resolveFleetRoute(
  tableRouteIds: readonly string[],
  fleet: TrainFleetLike,
  r: number,
): number {
  const id = tableRouteIds[r];
  if (r < fleet.routeCount && fleet.routeIds[r] === id) return r;
  const fleetCount = fleet.routeCount;
  for (let i = 0; i < fleetCount; i++) {
    if (fleet.routeIds[i] === id) return i;
  }
  return -1;
}

/**
 * Zero-allocation per-frame query returning the closest active grade crossing within `maxRangeM`
 * that has at least one visible surface train (or non-tunnel rider train) approaching or occupying it.
 *
 * Invariant: when NO eligible train is approaching or passing a nearby crossing,
 * `out.active` is strictly `false` and `out.intensity` is strictly `0`.
 */
export function evaluateNearestActiveCrossing(
  table: GradeCrossingTable,
  fleet: TrainFleetLike | null,
  camX: number,
  camY: number,
  camZ: number,
  rx: number,
  ry: number,
  rz: number,
  out: CrossingEvalResult,
  rider?: RiderTrainHint | null,
  maxRangeM = 380,
): CrossingEvalResult {
  out.active = false;
  out.intensity = 0;
  out.distM = Infinity;
  out.pan = 0;
  out.crossingId = -1;
  out.isTram = false;

  const count = table.count;
  const hasFleet = fleet !== null && fleet.serviceCount > 0;
  const riderSpeed =
    rider !== null && rider !== undefined && Number.isFinite(rider.speedMps) ? Math.abs(rider.speedMps) : 0;
  const hasRider = rider !== null && rider !== undefined && !rider.inTunnel && riderSpeed > 0.05;
  if (count === 0 || maxRangeM <= 0 || (!hasFleet && !hasRider)) {
    return out;
  }

  const maxRangeSq = maxRangeM * maxRangeM;
  const xs = table.x;
  const ys = table.y;
  const zs = table.z;
  const routeIndices = table.routeIndex;
  const alongDists = table.alongDist;
  const tableRouteIds = table.routeIds;

  const riderRouteId = hasRider ? rider!.routeId : '';
  const riderHalfSpan = hasRider ? (rider!.halfSpanM ?? DEFAULT_RIDER_HALF_SPAN_M) : 0;
  const riderDist = hasRider ? rider!.alongDist : 0;
  const riderApproachDist = hasRider ? clamp(riderSpeed * APPROACH_TIME_S, MIN_APPROACH_M, MAX_APPROACH_M) : 0;
  const riderNoseD = riderDist + riderHalfSpan;
  const riderTailD = riderDist - riderHalfSpan;

  let bestId = -1;
  let bestIntensity = 0;
  let bestDistSq = maxRangeSq + 1;
  let bestDist = Infinity;
  let bestDx = 0;
  let bestDy = 0;
  let bestDz = 0;

  for (let c = 0; c < count; c++) {
    const dx = xs[c] - camX;
    const dy = ys[c] - camY;
    const dz = zs[c] - camZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > maxRangeSq || distSq >= bestDistSq) continue;

    const dist3d = Math.sqrt(distSq);
    const intensity = 1 - smoothstep(dist3d, INTENSITY_NEAR_M, INTENSITY_FAR_M);
    if (intensity <= 0) continue;

    const r = routeIndices[c];
    const cDist = alongDists[c];
    let triggered = false;

    if (hasFleet) {
      const fr = resolveFleetRoute(tableRouteIds, fleet!, r);
      if (fr >= 0) {
        const start = fleet!.routeServiceStart[fr];
        const end = start + fleet!.routeServiceCount[fr];
        const svcVisible = fleet!.svcVisible;
        const svcState = fleet!.svcState;
        const svcDist = fleet!.svcDist;
        const svcHalfSpan = fleet!.svcHalfSpan;
        const svcSpeed = fleet!.svcSpeed;
        const svcDir = fleet!.svcDir;

        for (let s = start; s < end; s++) {
          if (svcVisible[s] !== 1 || svcState[s] !== 0) continue;
          const speed = svcSpeed[s];
          const absSpeed = Number.isFinite(speed) ? (speed < 0 ? -speed : speed) : 0;
          if (absSpeed <= 0.05) continue;
          const dir = svcDir[s] < 0 ? -1 : 1;
          const halfSpan = svcHalfSpan[s];
          const sDist = svcDist[s];
          const noseD = sDist + dir * halfSpan;
          const tailD = sDist - dir * halfSpan;
          const distAhead = (cDist - noseD) * dir;
          const tailPast = (tailD - cDist) * dir;
          const approachDist = clamp(
            absSpeed * APPROACH_TIME_S,
            MIN_APPROACH_M,
            MAX_APPROACH_M,
          );
          if (distAhead <= approachDist && tailPast <= CLEAR_MARGIN_M) {
            triggered = true;
            break;
          }
        }
      }
    }

    if (!triggered && hasRider && tableRouteIds[r] === riderRouteId) {
      const distAhead = cDist - riderNoseD;
      const tailPast = riderTailD - cDist;
      if (distAhead <= riderApproachDist && tailPast <= CLEAR_MARGIN_M) {
        triggered = true;
      }
    }

    if (!triggered) continue;

    if (intensity > bestIntensity || (intensity === bestIntensity && dist3d < bestDist)) {
      bestId = c;
      bestIntensity = intensity;
      bestDistSq = distSq;
      bestDist = dist3d;
      bestDx = dx;
      bestDy = dy;
      bestDz = dz;
    }
  }

  if (bestId >= 0) {
    const panDenom = Math.sqrt(
      bestDx * bestDx + bestDy * bestDy + bestDz * bestDz + PAN_SOFTEN_M * PAN_SOFTEN_M,
    );
    const pan = clamp((bestDx * rx + bestDy * ry + bestDz * rz) / panDenom, -MAX_PAN, MAX_PAN);
    out.active = true;
    out.intensity = bestIntensity;
    out.distM = bestDist;
    out.pan = pan;
    out.crossingId = bestId;
    out.isTram = table.isTram[bestId] === 1;
  }

  return out;
}
