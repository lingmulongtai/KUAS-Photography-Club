import type { BoxBuilding, PolyBuilding } from './buildings-data';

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

function packMaskCsr(
  cells: Map<number, number[]>,
  boxData: Float32Array,
  polyRings: Float32Array[],
  polyBounds: Float32Array,
): BuildingMaskCsr {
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

  const np = polyRings.length;
  const polyRingOffsets = new Uint32Array(np + 1);
  let totalCoords = 0;
  for (let i = 0; i < np; i++) {
    polyRingOffsets[i] = totalCoords;
    totalCoords += polyRings[i].length;
  }
  polyRingOffsets[np] = totalCoords;
  const polyRingCoords = new Float32Array(totalCoords);
  let coordOff = 0;
  for (let i = 0; i < np; i++) {
    const ring = polyRings[i];
    polyRingCoords.set(ring, coordOff);
    coordOff += ring.length;
  }

  return {
    cellKeys,
    cellOffsets,
    cellEntries,
    boxData,
    polyBounds,
    polyRingOffsets,
    polyRingCoords,
  };
}

/** Reconstruct a fast, zero-allocation building exclusion predicate from a flat CSR snapshot. */
export function createBuildingMaskFromCsr(csr: BuildingMaskCsr): (x: number, z: number) => boolean {
  const { cellKeys, cellOffsets, cellEntries, boxData, polyBounds, polyRingOffsets, polyRingCoords } = csr;
  const nCells = cellKeys.length;
  return (x: number, z: number) => {
    if (nCells === 0) return false;
    const key = Math.floor(x / 128) * 65536 + Math.floor(z / 128);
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

/** Spatial footprint lookup using flat typed arrays (zero per-building closures). */
function* buildMask(boxes: BoxBuilding[], polys: PolyBuilding[]) {
  const cells = new Map<number, number[]>();
  const cellKey = (cx: number, cz: number) => cx * 65536 + cz;
  const add = (x0: number, z0: number, x1: number, z1: number, entry: number) => {
    const cx0 = Math.floor(x0 / 128), cx1 = Math.floor(x1 / 128);
    const cz0 = Math.floor(z0 / 128), cz1 = Math.floor(z1 / 128);
    for (let x = cx0; x <= cx1; x++) {
      for (let z = cz0; z <= cz1; z++) {
        const key = cellKey(x, z);
        let list = cells.get(key);
        if (!list) { list = []; cells.set(key, list); }
        list.push(entry);
      }
    }
  };
  const nb = boxes.length;
  const boxData = new Float32Array(nb * 6);
  let count = 0;
  for (let i = 0; i < nb; i++) {
    if (++count % 512 === 0) yield;
    const b = boxes[i];
    const c = Math.cos(b.angle), s = Math.sin(b.angle);
    const hw = b.w * 0.5 + 5, hd = b.d * 0.5 + 5;
    const o = i * 6;
    boxData[o] = b.x;
    boxData[o + 1] = b.z;
    boxData[o + 2] = c;
    boxData[o + 3] = s;
    boxData[o + 4] = hw;
    boxData[o + 5] = hd;
    const radius = Math.hypot(b.w, b.d) * 0.5 + 6;
    add(b.x - radius, b.z - radius, b.x + radius, b.z + radius, i);
  }
  const np = polys.length;
  const polyRings: Float32Array[] = new Array(np);
  const polyBounds = new Float32Array(np * 4);
  for (let i = 0; i < np; i++) {
    if (++count % 256 === 0) yield;
    const ring = polys[i].ring;
    polyRings[i] = ring;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < ring.length; k += 2) {
      const rx = ring[k], rz = ring[k + 1];
      if (rx < x0) x0 = rx;
      if (rx > x1) x1 = rx;
      if (rz < z0) z0 = rz;
      if (rz > z1) z1 = rz;
    }
    const o = i * 4;
    polyBounds[o] = x0 - 5;
    polyBounds[o + 1] = z0 - 5;
    polyBounds[o + 2] = x1 + 5;
    polyBounds[o + 3] = z1 + 5;
    add(x0 - 5, z0 - 5, x1 + 5, z1 + 5, -(i + 1));
  }
  const fn = ((x: number, z: number) => {
    const hits = cells.get(cellKey(Math.floor(x / 128), Math.floor(z / 128)));
    if (!hits) return false;
    for (let h = 0; h < hits.length; h++) {
      const entry = hits[h];
      if (entry >= 0) {
        const o = entry * 6;
        const dx = x - boxData[o], dz = z - boxData[o + 1];
        const c = boxData[o + 2], s = boxData[o + 3];
        if (Math.abs(dx * c + dz * s) < boxData[o + 4] && Math.abs(-dx * s + dz * c) < boxData[o + 5]) return true;
      } else {
        const p = -entry - 1;
        const bo = p * 4;
        if (x < polyBounds[bo] || x > polyBounds[bo + 2] || z < polyBounds[bo + 1] || z > polyBounds[bo + 3]) continue;
        const ring = polyRings[p];
        let inside = false;
        for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
          const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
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
  }) as BuildingMaskFn;
  fn.toCsr = () => packMaskCsr(cells, boxData, polyRings, polyBounds);
  return fn;
}

export function serializeBuildingMask(boxes: BoxBuilding[], polys: PolyBuilding[]): BuildingMaskCsr {
  return createBuildingMask(boxes, polys).toCsr();
}

export function createBuildingMask(boxes: BoxBuilding[], polys: PolyBuilding[]): BuildingMaskFn {
  const work=buildMask(boxes,polys);
  for(;;){const step=work.next();if(step.done)return step.value;}
}

export async function createBuildingMaskAsync(boxes:BoxBuilding[],polys:PolyBuilding[],pause:()=>Promise<void>): Promise<BuildingMaskFn>{
  const work=buildMask(boxes,polys);
  for(;;){
    const deadline=performance.now()+3;
    do{const step=work.next();if(step.done)return step.value;}while(performance.now()<deadline);
    await pause();
  }
}
