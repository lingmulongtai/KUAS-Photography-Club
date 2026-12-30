import type { BoxBuilding, PolyBuilding } from './buildings-data';
import { yieldFrameWork } from './task-yield.ts';

const CELL_SIZE = 128;
const INV_CELL_SIZE = 1 / CELL_SIZE;
const CELL_KEY_STRIDE = 65536;
const MIN_DENSE_CZ = -32768;
const MAX_DENSE_CZ = 32767;
const MAX_DENSE_CELLS = 262144;
const MIN_INT32 = -2147483648;
const MAX_INT32 = 2147483647;
const ASYNC_SLICE_MS = 3;

// Bit-exact lookup table for the 256 quantized building angles produced by buildings-data.ts;
// arbitrary angles fall back to Math.cos / Math.sin via strict float64 equality check.
const QUANT_N = 256;
const QUANT_INV = QUANT_N / Math.PI;
const QUANT_ANG = new Float64Array(QUANT_N + 1);
const QUANT_COS = new Float32Array(QUANT_N + 1);
const QUANT_SIN = new Float32Array(QUANT_N + 1);
for (let i = 0; i <= QUANT_N; i++) {
  const a = (i / QUANT_N) * Math.PI;
  QUANT_ANG[i] = a;
  QUANT_COS[i] = Math.cos(a);
  QUANT_SIN[i] = Math.sin(a);
}

/** Flat CSR typed-array snapshot of a spatial building exclusion mask (Worker-transferable). */
export interface BuildingMaskCsr {
  /** Sorted 128 m spatial cell keys (`cx * 65536 + cz`). */
  cellKeys: Float64Array;
  /** CSR offsets into `cellEntries`, length = `cellKeys.length + 1`. */
  cellOffsets: Uint32Array;
  /** Flattened cell entries (`>= 0` box index, `< 0` polygon index `-(i + 1)`). */
  cellEntries: Int32Array;
  /** Flat box footprints: 6 floats per box `[x, z, cos, sin, hw, hd]`. */
  boxData: Float32Array;
  /** Flat polygon AABBs (padded 5 m): 4 floats per poly `[minX, minZ, maxX, maxZ]`. */
  polyBounds: Float32Array;
  /** CSR offsets into `polyRingCoords` (in float elements), length = `polyCount + 1`. */
  polyRingOffsets: Uint32Array;
  /** Flattened `(x, z)` vertex coordinates for all polygon rings. */
  polyRingCoords: Float32Array;
}

export type BuildingMaskFn = ((x: number, z: number) => boolean) & {
  /** Export this spatial lookup as flat CSR typed arrays for Web Workers. */
  toCsr: () => BuildingMaskCsr;
};

interface CellRange {
  minCx: number;
  maxCx: number;
  minCz: number;
  maxCz: number;
  hasBounds: boolean;
}

function packSparseCells(cells: Map<number, number[]>) {
  const keys = Array.from(cells.keys()).sort((a, b) => a - b);
  const cellCount = keys.length;
  const cellKeys = new Float64Array(cellCount);
  const cellOffsets = new Uint32Array(cellCount + 1);
  let totalEntries = 0;
  for (let i = 0; i < cellCount; i++) {
    const k = keys[i];
    cellKeys[i] = k;
    cellOffsets[i] = totalEntries;
    totalEntries += cells.get(k)!.length;
  }
  cellOffsets[cellCount] = totalEntries;
  const cellEntries = new Int32Array(totalEntries);
  let cursor = 0;
  for (let i = 0; i < cellCount; i++) {
    const list = cells.get(keys[i])!;
    for (let j = 0; j < list.length; j++) cellEntries[cursor++] = list[j];
  }
  return { cellKeys, cellOffsets, cellEntries };
}

/** Reconstruct a fast, zero-allocation building exclusion predicate from a flat CSR snapshot. */
export function createBuildingMaskFromCsr(csr: BuildingMaskCsr): (x: number, z: number) => boolean {
  const { cellKeys, cellOffsets, cellEntries, boxData, polyBounds, polyRingOffsets, polyRingCoords } = csr;
  const nCells = cellKeys.length;
  const minKey = nCells > 0 ? cellKeys[0] : 0;
  const maxKey = nCells > 0 ? cellKeys[nCells - 1] : -1;
  return (x: number, z: number) => {
    if (nCells === 0) return false;
    const key = Math.floor(x * INV_CELL_SIZE) * CELL_KEY_STRIDE + Math.floor(z * INV_CELL_SIZE);
    if (key < minKey || key > maxKey) return false;
    let lo = 0;
    let hi = nCells - 1;
    let cellIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const mk = cellKeys[mid];
      if (mk === key) {
        cellIdx = mid;
        break;
      }
      if (mk < key) lo = mid + 1;
      else hi = mid - 1;
    }
    if (cellIdx < 0) return false;
    const start = cellOffsets[cellIdx];
    const end = cellOffsets[cellIdx + 1];
    for (let h = start; h < end; h++) {
      const entry = cellEntries[h];
      if (entry >= 0) {
        const o = entry * 6;
        const dx = x - boxData[o], dz = z - boxData[o + 1];
        const c = boxData[o + 2], s = boxData[o + 3];
        if (Math.abs(dx * c + dz * s) < boxData[o + 4] && Math.abs(-dx * s + dz * c) < boxData[o + 5]) return true;
      } else {
        const p = -entry - 1;
        const bo = p * 4;
        if (x < polyBounds[bo] || x > polyBounds[bo + 2] || z < polyBounds[bo + 1] || z > polyBounds[bo + 3]) continue;
        const rStart = polyRingOffsets[p];
        const rEnd = polyRingOffsets[p + 1];
        if (rEnd - rStart < 2) continue;
        let inside = false;
        for (let i = rStart, j = rEnd - 2; i < rEnd; j = i, i += 2) {
          const ax = polyRingCoords[j], az = polyRingCoords[j + 1];
          const bx = polyRingCoords[i], bz = polyRingCoords[i + 1];
          if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
          const dx = bx - ax, dz = bz - az;
          const lenSq = dx * dx + dz * dz;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (lenSq > 1e-8 ? lenSq : 1e-8)));
          const px = x - ax - t * dx, pz = z - az - t * dz;
          if (px * px + pz * pz < 25) return true;
        }
        if (inside) return true;
      }
    }
    return false;
  };
}

/**
 * Create an exact (or custom-margin) building-footprint predicate from an existing `BuildingMaskCsr`
 * snapshot with zero extra spatial indexing and zero per-query allocations.
 * Unlike `createBuildingMaskFromCsr()` (which carries a 5 m tree-canopy exclusion buffer), this
 * strips the 5 m padding down to `margin` (default `0.25 m`) so road decks, lane dashes, curbs,
 * sidewalks, and street furniture stop flush outside real PLATEAU building walls.
 */
export function createExactBuildingFootprintFromCsr(
  csr: BuildingMaskCsr,
  margin = 0.25,
): (x: number, z: number) => boolean {
  const { cellKeys, cellOffsets, cellEntries, boxData, polyBounds, polyRingOffsets, polyRingCoords } = csr;
  const nCells = cellKeys.length;
  const minKey = nCells > 0 ? cellKeys[0] : 0;
  const maxKey = nCells > 0 ? cellKeys[nCells - 1] : -1;
  const clampedMargin = Math.max(0, Math.min(5, Number.isFinite(margin) ? margin : 0.25));
  const padDelta = 5 - clampedMargin;
  const marginSq = clampedMargin * clampedMargin;

  return (x: number, z: number) => {
    if (nCells === 0) return false;
    const key = Math.floor(x * INV_CELL_SIZE) * CELL_KEY_STRIDE + Math.floor(z * INV_CELL_SIZE);
    if (key < minKey || key > maxKey) return false;
    let lo = 0;
    let hi = nCells - 1;
    let cellIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const mk = cellKeys[mid];
      if (mk === key) {
        cellIdx = mid;
        break;
      }
      if (mk < key) lo = mid + 1;
      else hi = mid - 1;
    }
    if (cellIdx < 0) return false;
    const start = cellOffsets[cellIdx];
    const end = cellOffsets[cellIdx + 1];
    for (let h = start; h < end; h++) {
      const entry = cellEntries[h];
      if (entry >= 0) {
        const o = entry * 6;
        const dx = x - boxData[o];
        const dz = z - boxData[o + 1];
        const c = boxData[o + 2];
        const s = boxData[o + 3];
        const hw = Math.max(0.05, boxData[o + 4] - padDelta);
        const hd = Math.max(0.05, boxData[o + 5] - padDelta);
        if (Math.abs(dx * c + dz * s) < hw && Math.abs(-dx * s + dz * c) < hd) return true;
      } else {
        const p = -entry - 1;
        const bo = p * 4;
        if (x < polyBounds[bo] || x > polyBounds[bo + 2] || z < polyBounds[bo + 1] || z > polyBounds[bo + 3]) continue;
        const rStart = polyRingOffsets[p];
        const rEnd = polyRingOffsets[p + 1];
        if (rEnd - rStart < 2) continue;
        let inside = false;
        for (let i = rStart, j = rEnd - 2; i < rEnd; j = i, i += 2) {
          const ax = polyRingCoords[j];
          const az = polyRingCoords[j + 1];
          const bx = polyRingCoords[i];
          const bz = polyRingCoords[i + 1];
          if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
          if (marginSq > 0) {
            const dx = bx - ax;
            const dz = bz - az;
            const lenSq = dx * dx + dz * dz;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (lenSq > 1e-8 ? lenSq : 1e-8)));
            const px = x - ax - t * dx;
            const pz = z - az - t * dz;
            if (px * px + pz * pz < marginSq) return true;
          }
        }
        if (inside) return true;
      }
    }
    return false;
  };
}

function wrapMaskCsr(csr: BuildingMaskCsr): BuildingMaskFn {
  const fn = createBuildingMaskFromCsr(csr) as BuildingMaskFn;
  fn.toCsr = () => csr;
  return fn;
}

function pass1BoxesChunk(
  boxes: BoxBuilding[],
  start: number,
  end: number,
  boxData: Float32Array,
  boxCells: Int32Array,
  range: CellRange,
) {
  let { minCx, maxCx, minCz, maxCz, hasBounds } = range;
  for (let i = start; i < end; i++) {
    const b = boxes[i];
    const bx = b.x;
    const bz = b.z;
    const bw = b.w;
    const bd = b.d;
    const angle = b.angle;
    const o = i * 6;
    boxData[o] = bx;
    boxData[o + 1] = bz;
    const qi = Math.round(angle * QUANT_INV);
    if (qi >= 0 && qi <= QUANT_N && QUANT_ANG[qi] === angle) {
      boxData[o + 2] = QUANT_COS[qi];
      boxData[o + 3] = QUANT_SIN[qi];
    } else {
      boxData[o + 2] = Math.cos(angle);
      boxData[o + 3] = Math.sin(angle);
    }
    boxData[o + 4] = bw * 0.5 + 5;
    boxData[o + 5] = bd * 0.5 + 5;
    const sumSq = bw * bw + bd * bd;
    const radius = (sumSq < 1e300 ? Math.sqrt(sumSq) : Math.hypot(bw, bd)) * 0.5 + 6;
    const cx0 = Math.floor((bx - radius) * INV_CELL_SIZE);
    const cx1 = Math.floor((bx + radius) * INV_CELL_SIZE);
    const cz0 = Math.floor((bz - radius) * INV_CELL_SIZE);
    const cz1 = Math.floor((bz + radius) * INV_CELL_SIZE);
    const co = i * 4;
    if (
      Number.isFinite(cx0) &&
      Number.isFinite(cx1) &&
      Number.isFinite(cz0) &&
      Number.isFinite(cz1) &&
      cx0 <= cx1 &&
      cz0 <= cz1
    ) {
      if (cx0 < minCx) minCx = cx0;
      if (cx1 > maxCx) maxCx = cx1;
      if (cz0 < minCz) minCz = cz0;
      if (cz1 > maxCz) maxCz = cz1;
      hasBounds = true;
      boxCells[co] = cx0;
      boxCells[co + 1] = cx1;
      boxCells[co + 2] = cz0;
      boxCells[co + 3] = cz1;
    } else {
      boxCells[co] = 1;
      boxCells[co + 1] = 0;
      boxCells[co + 2] = 1;
      boxCells[co + 3] = 0;
    }
  }
  range.minCx = minCx;
  range.maxCx = maxCx;
  range.minCz = minCz;
  range.maxCz = maxCz;
  range.hasBounds = hasBounds;
}

function pass1PolysChunk(
  polys: PolyBuilding[],
  start: number,
  end: number,
  polyBounds: Float32Array,
  polyCells: Int32Array,
  polyRingOffsets: Uint32Array,
  polyRingCoords: Float32Array,
  range: CellRange,
) {
  let { minCx, maxCx, minCz, maxCz, hasBounds } = range;
  for (let i = start; i < end; i++) {
    const ring = polys[i].ring;
    const rLen = ring.length;
    const rOff = polyRingOffsets[i];
    let x0 = Infinity;
    let z0 = Infinity;
    let x1 = -Infinity;
    let z1 = -Infinity;
    const pairEnd = rLen & ~1;
    for (let k = 0; k < pairEnd; k += 2) {
      const rx = ring[k];
      const rz = ring[k + 1];
      polyRingCoords[rOff + k] = rx;
      polyRingCoords[rOff + k + 1] = rz;
      if (rx < x0) x0 = rx;
      if (rx > x1) x1 = rx;
      if (rz < z0) z0 = rz;
      if (rz > z1) z1 = rz;
    }
    if (pairEnd < rLen) polyRingCoords[rOff + pairEnd] = ring[pairEnd];
    const bo = i * 4;
    const px0 = x0 - 5;
    const pz0 = z0 - 5;
    const px1 = x1 + 5;
    const pz1 = z1 + 5;
    polyBounds[bo] = px0;
    polyBounds[bo + 1] = pz0;
    polyBounds[bo + 2] = px1;
    polyBounds[bo + 3] = pz1;
    if (rLen >= 2) {
      const cx0 = Math.floor(px0 * INV_CELL_SIZE);
      const cx1 = Math.floor(px1 * INV_CELL_SIZE);
      const cz0 = Math.floor(pz0 * INV_CELL_SIZE);
      const cz1 = Math.floor(pz1 * INV_CELL_SIZE);
      if (
        Number.isFinite(cx0) &&
        Number.isFinite(cx1) &&
        Number.isFinite(cz0) &&
        Number.isFinite(cz1) &&
        cx0 <= cx1 &&
        cz0 <= cz1
      ) {
        if (cx0 < minCx) minCx = cx0;
        if (cx1 > maxCx) maxCx = cx1;
        if (cz0 < minCz) minCz = cz0;
        if (cz1 > maxCz) maxCz = cz1;
        hasBounds = true;
        polyCells[bo] = cx0;
        polyCells[bo + 1] = cx1;
        polyCells[bo + 2] = cz0;
        polyCells[bo + 3] = cz1;
        continue;
      }
    }
    polyCells[bo] = 1;
    polyCells[bo + 1] = 0;
    polyCells[bo + 2] = 1;
    polyCells[bo + 3] = 0;
  }
  range.minCx = minCx;
  range.maxCx = maxCx;
  range.minCz = minCz;
  range.maxCz = maxCz;
  range.hasBounds = hasBounds;
}

function pass1bCountChunk(
  cells: Int32Array,
  start: number,
  end: number,
  minCx: number,
  minCz: number,
  gridH: number,
  counts: Uint32Array,
) {
  for (let i = start; i < end; i++) {
    const o = i * 4;
    const cx0 = cells[o];
    const cx1 = cells[o + 1];
    if (cx0 > cx1) continue;
    const lcx0 = cx0 - minCx;
    const lcx1 = cx1 - minCx;
    const lcz0 = cells[o + 2] - minCz;
    const lcz1 = cells[o + 3] - minCz;
    if (lcx0 === lcx1 && lcz0 === lcz1) {
      counts[lcx0 * gridH + lcz0]++;
      continue;
    }
    for (let lx = lcx0; lx <= lcx1; lx++) {
      const row = lx * gridH;
      for (let lz = lcz0; lz <= lcz1; lz++) counts[row + lz]++;
    }
  }
}

function buildDenseHeader(
  counts: Uint32Array,
  gridW: number,
  gridH: number,
  minCx: number,
  minCz: number,
) {
  const gridSize = counts.length;
  let nonEmpty = 0;
  for (let i = 0; i < gridSize; i++) {
    if (counts[i] !== 0) nonEmpty++;
  }
  // Iterating cx outer, cz inner guarantees strictly ascending `cx * 65536 + cz` keys (since cz in [-32768, 32767]).
  const cellKeys = new Float64Array(nonEmpty);
  const cellOffsets = new Uint32Array(nonEmpty + 1);
  let cellIdx = 0;
  let totalEntries = 0;
  for (let lx = 0; lx < gridW; lx++) {
    const cxKeyBase = (minCx + lx) * CELL_KEY_STRIDE;
    const row = lx * gridH;
    for (let lz = 0; lz < gridH; lz++) {
      const idx = row + lz;
      const c = counts[idx];
      if (c !== 0) {
        cellKeys[cellIdx] = cxKeyBase + (minCz + lz);
        cellOffsets[cellIdx] = totalEntries;
        counts[idx] = totalEntries; // Reuse counts buffer in-place as cellWriteCursor.
        totalEntries += c;
        cellIdx++;
      }
    }
  }
  cellOffsets[nonEmpty] = totalEntries;
  return {
    cellKeys,
    cellOffsets,
    cellWriteCursor: counts,
    cellEntries: new Int32Array(totalEntries),
  };
}

function pass2ScatterBoxesChunk(
  boxCells: Int32Array,
  start: number,
  end: number,
  minCx: number,
  minCz: number,
  gridH: number,
  cellWriteCursor: Uint32Array,
  cellEntries: Int32Array,
) {
  for (let i = start; i < end; i++) {
    const o = i * 4;
    const cx0 = boxCells[o];
    const cx1 = boxCells[o + 1];
    if (cx0 > cx1) continue;
    const lcx0 = cx0 - minCx;
    const lcx1 = cx1 - minCx;
    const lcz0 = boxCells[o + 2] - minCz;
    const lcz1 = boxCells[o + 3] - minCz;
    if (lcx0 === lcx1 && lcz0 === lcz1) {
      cellEntries[cellWriteCursor[lcx0 * gridH + lcz0]++] = i;
      continue;
    }
    for (let lx = lcx0; lx <= lcx1; lx++) {
      const row = lx * gridH;
      for (let lz = lcz0; lz <= lcz1; lz++) {
        cellEntries[cellWriteCursor[row + lz]++] = i;
      }
    }
  }
}

function pass2ScatterPolysChunk(
  polyCells: Int32Array,
  start: number,
  end: number,
  minCx: number,
  minCz: number,
  gridH: number,
  cellWriteCursor: Uint32Array,
  cellEntries: Int32Array,
) {
  for (let i = start; i < end; i++) {
    const o = i * 4;
    const cx0 = polyCells[o];
    const cx1 = polyCells[o + 1];
    if (cx0 > cx1) continue;
    const lcx0 = cx0 - minCx;
    const lcx1 = cx1 - minCx;
    const lcz0 = polyCells[o + 2] - minCz;
    const lcz1 = polyCells[o + 3] - minCz;
    const entry = -(i + 1);
    if (lcx0 === lcx1 && lcz0 === lcz1) {
      cellEntries[cellWriteCursor[lcx0 * gridH + lcz0]++] = entry;
      continue;
    }
    for (let lx = lcx0; lx <= lcx1; lx++) {
      const row = lx * gridH;
      for (let lz = lcz0; lz <= lcz1; lz++) {
        cellEntries[cellWriteCursor[row + lz]++] = entry;
      }
    }
  }
}

function addSparseBoxChunk(boxes: BoxBuilding[], start: number, end: number, cells: Map<number, number[]>) {
  for (let i = start; i < end; i++) {
    const b = boxes[i];
    const radius = Math.hypot(b.w, b.d) * 0.5 + 6;
    const cx0 = Math.floor((b.x - radius) * INV_CELL_SIZE);
    const cx1 = Math.floor((b.x + radius) * INV_CELL_SIZE);
    const cz0 = Math.floor((b.z - radius) * INV_CELL_SIZE);
    const cz1 = Math.floor((b.z + radius) * INV_CELL_SIZE);
    if (!Number.isFinite(cx0) || !Number.isFinite(cx1) || !Number.isFinite(cz0) || !Number.isFinite(cz1)) continue;
    for (let x = cx0; x <= cx1; x++) {
      const base = x * CELL_KEY_STRIDE;
      for (let z = cz0; z <= cz1; z++) {
        const key = base + z;
        let list = cells.get(key);
        if (!list) {
          list = [];
          cells.set(key, list);
        }
        list.push(i);
      }
    }
  }
}

function addSparsePolyChunk(polys: PolyBuilding[], start: number, end: number, cells: Map<number, number[]>) {
  for (let i = start; i < end; i++) {
    const ring = polys[i].ring;
    if (ring.length < 2) continue;
    let x0 = Infinity;
    let z0 = Infinity;
    let x1 = -Infinity;
    let z1 = -Infinity;
    for (let k = 0; k < ring.length; k += 2) {
      const rx = ring[k];
      const rz = ring[k + 1];
      if (rx < x0) x0 = rx;
      if (rx > x1) x1 = rx;
      if (rz < z0) z0 = rz;
      if (rz > z1) z1 = rz;
    }
    const cx0 = Math.floor((x0 - 5) * INV_CELL_SIZE);
    const cx1 = Math.floor((x1 + 5) * INV_CELL_SIZE);
    const cz0 = Math.floor((z0 - 5) * INV_CELL_SIZE);
    const cz1 = Math.floor((z1 + 5) * INV_CELL_SIZE);
    if (!Number.isFinite(cx0) || !Number.isFinite(cx1) || !Number.isFinite(cz0) || !Number.isFinite(cz1)) continue;
    const entry = -(i + 1);
    for (let x = cx0; x <= cx1; x++) {
      const base = x * CELL_KEY_STRIDE;
      for (let z = cz0; z <= cz1; z++) {
        const key = base + z;
        let list = cells.get(key);
        if (!list) {
          list = [];
          cells.set(key, list);
        }
        list.push(entry);
      }
    }
  }
}

function allocatePass1Buffers(boxes: BoxBuilding[], polys: PolyBuilding[]) {
  const nb = boxes.length;
  const np = polys.length;
  const boxData = new Float32Array(nb * 6);
  const boxCells = new Int32Array(nb * 4);
  const polyBounds = new Float32Array(np * 4);
  const polyCells = new Int32Array(np * 4);
  const polyRingOffsets = new Uint32Array(np + 1);
  let totalCoords = 0;
  for (let i = 0; i < np; i++) {
    polyRingOffsets[i] = totalCoords;
    totalCoords += polys[i].ring.length;
  }
  polyRingOffsets[np] = totalCoords;
  const polyRingCoords = new Float32Array(totalCoords);
  const range: CellRange = {
    minCx: Infinity,
    maxCx: -Infinity,
    minCz: Infinity,
    maxCz: -Infinity,
    hasBounds: false,
  };
  return { nb, np, boxData, boxCells, polyBounds, polyCells, polyRingOffsets, polyRingCoords, range };
}

function canUseDenseGrid(range: CellRange): boolean {
  if (!range.hasBounds) return false;
  const { minCx, maxCx, minCz, maxCz } = range;
  if (!Number.isFinite(minCx) || !Number.isFinite(maxCx) || !Number.isFinite(minCz) || !Number.isFinite(maxCz)) {
    return false;
  }
  if (minCx < MIN_INT32 || maxCx > MAX_INT32 || minCz < MIN_DENSE_CZ || maxCz > MAX_DENSE_CZ) return false;
  const gridW = maxCx - minCx + 1;
  const gridH = maxCz - minCz + 1;
  return gridW > 0 && gridH > 0 && gridW * gridH <= MAX_DENSE_CELLS;
}

export function serializeBuildingMask(boxes: BoxBuilding[], polys: PolyBuilding[]): BuildingMaskCsr {
  return createBuildingMask(boxes, polys).toCsr();
}

/** Build a zero-GC flat TypedArray CSR building exclusion mask synchronously. */
export function createBuildingMask(boxes: BoxBuilding[], polys: PolyBuilding[]): BuildingMaskFn {
  const { nb, np, boxData, boxCells, polyBounds, polyCells, polyRingOffsets, polyRingCoords, range } =
    allocatePass1Buffers(boxes, polys);

  pass1BoxesChunk(boxes, 0, nb, boxData, boxCells, range);
  pass1PolysChunk(polys, 0, np, polyBounds, polyCells, polyRingOffsets, polyRingCoords, range);

  if (!range.hasBounds) {
    return wrapMaskCsr({
      cellKeys: new Float64Array(0),
      cellOffsets: new Uint32Array(1),
      cellEntries: new Int32Array(0),
      boxData,
      polyBounds,
      polyRingOffsets,
      polyRingCoords,
    });
  }

  if (canUseDenseGrid(range)) {
    const { minCx, maxCx, minCz, maxCz } = range;
    const gridW = maxCx - minCx + 1;
    const gridH = maxCz - minCz + 1;
    const counts = new Uint32Array(gridW * gridH);
    pass1bCountChunk(boxCells, 0, nb, minCx, minCz, gridH, counts);
    pass1bCountChunk(polyCells, 0, np, minCx, minCz, gridH, counts);
    const { cellKeys, cellOffsets, cellWriteCursor, cellEntries } = buildDenseHeader(counts, gridW, gridH, minCx, minCz);
    pass2ScatterBoxesChunk(boxCells, 0, nb, minCx, minCz, gridH, cellWriteCursor, cellEntries);
    pass2ScatterPolysChunk(polyCells, 0, np, minCx, minCz, gridH, cellWriteCursor, cellEntries);
    return wrapMaskCsr({
      cellKeys,
      cellOffsets,
      cellEntries,
      boxData,
      polyBounds,
      polyRingOffsets,
      polyRingCoords,
    });
  }

  const cells = new Map<number, number[]>();
  addSparseBoxChunk(boxes, 0, nb, cells);
  addSparsePolyChunk(polys, 0, np, cells);
  const { cellKeys, cellOffsets, cellEntries } = packSparseCells(cells);
  return wrapMaskCsr({
    cellKeys,
    cellOffsets,
    cellEntries,
    boxData,
    polyBounds,
    polyRingOffsets,
    polyRingCoords,
  });
}

/** Build a zero-GC flat TypedArray CSR building exclusion mask cooperatively in ~3 ms slices. */
export async function createBuildingMaskAsync(
  boxes: BoxBuilding[],
  polys: PolyBuilding[],
  pause: () => Promise<void> = () => yieldFrameWork(ASYNC_SLICE_MS),
): Promise<BuildingMaskFn> {
  const { nb, np, boxData, boxCells, polyBounds, polyCells, polyRingOffsets, polyRingCoords, range } =
    allocatePass1Buffers(boxes, polys);

  let deadline = performance.now() + ASYNC_SLICE_MS;
  const maybeYield = async () => {
    if (performance.now() >= deadline) {
      await pause();
      deadline = performance.now() + ASYNC_SLICE_MS;
    }
  };

  for (let i = 0; i < nb; i += 1024) {
    pass1BoxesChunk(boxes, i, Math.min(nb, i + 1024), boxData, boxCells, range);
    if (i + 1024 < nb) await maybeYield();
  }
  if (np > 0) await maybeYield();
  for (let i = 0; i < np; i += 256) {
    pass1PolysChunk(polys, i, Math.min(np, i + 256), polyBounds, polyCells, polyRingOffsets, polyRingCoords, range);
    if (i + 256 < np) await maybeYield();
  }

  if (!range.hasBounds) {
    return wrapMaskCsr({
      cellKeys: new Float64Array(0),
      cellOffsets: new Uint32Array(1),
      cellEntries: new Int32Array(0),
      boxData,
      polyBounds,
      polyRingOffsets,
      polyRingCoords,
    });
  }

  if (canUseDenseGrid(range)) {
    const { minCx, maxCx, minCz, maxCz } = range;
    const gridW = maxCx - minCx + 1;
    const gridH = maxCz - minCz + 1;
    const counts = new Uint32Array(gridW * gridH);

    await maybeYield();
    for (let i = 0; i < nb; i += 2048) {
      pass1bCountChunk(boxCells, i, Math.min(nb, i + 2048), minCx, minCz, gridH, counts);
      if (i + 2048 < nb) await maybeYield();
    }
    for (let i = 0; i < np; i += 512) {
      pass1bCountChunk(polyCells, i, Math.min(np, i + 512), minCx, minCz, gridH, counts);
      if (i + 512 < np) await maybeYield();
    }

    await maybeYield();
    const { cellKeys, cellOffsets, cellWriteCursor, cellEntries } = buildDenseHeader(counts, gridW, gridH, minCx, minCz);

    await maybeYield();
    for (let i = 0; i < nb; i += 2048) {
      pass2ScatterBoxesChunk(boxCells, i, Math.min(nb, i + 2048), minCx, minCz, gridH, cellWriteCursor, cellEntries);
      if (i + 2048 < nb) await maybeYield();
    }
    for (let i = 0; i < np; i += 512) {
      pass2ScatterPolysChunk(polyCells, i, Math.min(np, i + 512), minCx, minCz, gridH, cellWriteCursor, cellEntries);
      if (i + 512 < np) await maybeYield();
    }

    return wrapMaskCsr({
      cellKeys,
      cellOffsets,
      cellEntries,
      boxData,
      polyBounds,
      polyRingOffsets,
      polyRingCoords,
    });
  }

  const cells = new Map<number, number[]>();
  await maybeYield();
  for (let i = 0; i < nb; i += 1024) {
    addSparseBoxChunk(boxes, i, Math.min(nb, i + 1024), cells);
    if (i + 1024 < nb) await maybeYield();
  }
  for (let i = 0; i < np; i += 256) {
    addSparsePolyChunk(polys, i, Math.min(np, i + 256), cells);
    if (i + 256 < np) await maybeYield();
  }
  const { cellKeys, cellOffsets, cellEntries } = packSparseCells(cells);
  return wrapMaskCsr({
    cellKeys,
    cellOffsets,
    cellEntries,
    boxData,
    polyBounds,
    polyRingOffsets,
    polyRingCoords,
  });
}
