import type { Box } from './geo.ts';
import type { BoxBuilding, PolyBuilding } from './buildings-data.ts';
import type { Heightfield } from './heightfield.ts';
import { sanitizeBuildingHeight, sanitizePolyBuildingHeight } from './voxel/voxel-city-pack.ts';

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Spatial grid cell edge length in metres (shared by sync/async/worker CSR builders). */
export const COLLIDER_CELL_SIZE = 64;

/** 256-entry quantized angle cosine/sine lookup tables across [0, PI). */
export const COLLIDER_COS_LUT = new Float32Array(256);
export const COLLIDER_SIN_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const a = (i / 256) * Math.PI;
  COLLIDER_COS_LUT[i] = Math.cos(a);
  COLLIDER_SIN_LUT[i] = Math.sin(a);
}

export type HeightfieldSnapshot = ReturnType<Heightfield['snapshot']>;

export interface BoxGridPackFilterOptions {
  boxFilter?: (b: BoxBuilding) => boolean;
  polyFilter?: (p: PolyBuilding, cx: number, cz: number) => boolean;
  /** When true, treat `ground` as absolute elevation rather than offset above `heightFn(x, z)`. */
  absoluteBase?: boolean;
}

/**
 * Compact flat TypedArray input for zero-copy transfer into `building-collider.worker.ts`.
 * Built cooperatively on the main thread while evaluating `boxFilter`/`polyFilter` so
 * 260k+ JS building objects never undergo structured cloning.
 */
export interface PackedBoxGridInput {
  bounds: Box;
  /** Number of kept boxes stored in the leading entries of `boxGeom` / `boxAngle`. */
  boxCount: number;
  /** Stride-6 Float32Array per kept box: [x, z, w, d, h, ground]. */
  boxGeom: Float32Array;
  /** Building orientation in radians (Float64 preserves bit-exact LUT rounding). */
  boxAngle: Float64Array | Float32Array;
  /** Optional roof ridge offset per kept box (allocated only when any box carries `b.roof`). */
  boxRoofRidge?: Float32Array | null;

  /** Number of kept polygons stored in `polyRingOffsets` / `polyH` / `polyGround`. */
  polyCount: number;
  /** Concatenated ring coordinates [x0, z0, x1, z1, ...] across kept polygons. */
  polyRingCoords: Float32Array;
  /** Length `polyCount + 1`: float offset of polygon `i`'s ring inside `polyRingCoords`. */
  polyRingOffsets: Uint32Array;
  /** Polygon extrusion height (m). */
  polyH: Float32Array;
  /** Polygon ground elevation offset (m). */
  polyGround: Float32Array;

  /** When true, treat `ground` as absolute elevation rather than offset above `heightFn(x, z)`. */
  absoluteBase?: boolean;
  /** Heightfield snapshot for worker reconstruction (structured-cloned, NEVER transferred). */
  heightfieldSnapshot?: HeightfieldSnapshot;
}

/**
 * Exact internal flat CSR + quantized primitive layout consumed directly by `BoxGridColliderSource`
 * in `building-collider.ts`, allowing O(1) (< 0.1 ms) zero-copy attachment on the main thread.
 */
export interface PackedBoxGridSource {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  maxY: number;
  cols: number;
  rows: number;
  spanX: number;
  spanZ: number;
  boxCount: number;
  qx: Uint16Array;
  qz: Uint16Array;
  qhx: Uint16Array;
  qhz: Uint16Array;
  qBase: Int16Array;
  qTop: Int16Array;
  qAng: Uint8Array;
  boxCellStart: Uint32Array;
  boxCellItems: Uint32Array;
  polyCount: number;
  polyRingStart: Uint32Array;
  polyRingLen: Uint16Array;
  polyCoords: Float32Array;
  polyMinX: Float32Array;
  polyMinZ: Float32Array;
  polyMaxX: Float32Array;
  polyMaxZ: Float32Array;
  polyBase: Float32Array;
  polyTop: Float32Array;
  polyCellStart: Uint32Array;
  polyCellItems: Uint32Array;
}

export interface BuildingColliderWorkerRequest extends PackedBoxGridInput {
  heightfieldSnapshot: HeightfieldSnapshot;
}

export type BuildingColliderWorkerResponse =
  | { ok: true; result: PackedBoxGridSource }
  | { ok: false; error: string };

function pushTransferBuffer(
  seen: Set<ArrayBuffer>,
  out: ArrayBuffer[],
  view: ArrayBufferView | null | undefined,
): void {
  if (!view || view.byteLength === 0) return;
  const buf = view.buffer;
  if (buf instanceof ArrayBuffer && !seen.has(buf)) {
    seen.add(buf);
    out.push(buf);
  }
}

/**
 * Collect deduplicated transferable `ArrayBuffer`s for worker input.
 * Deliberately excludes `heightfieldSnapshot` so the live terrain on the main thread is never detached.
 */
export function collectBoxGridInputTransferables(input: PackedBoxGridInput): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  pushTransferBuffer(seen, out, input.boxGeom);
  pushTransferBuffer(seen, out, input.boxAngle);
  pushTransferBuffer(seen, out, input.boxRoofRidge);
  pushTransferBuffer(seen, out, input.polyRingCoords);
  pushTransferBuffer(seen, out, input.polyRingOffsets);
  pushTransferBuffer(seen, out, input.polyH);
  pushTransferBuffer(seen, out, input.polyGround);
  return out;
}

/** Collect deduplicated transferable `ArrayBuffer`s for the packed CSR result posted back from the worker. */
export function collectBoxGridResultTransferables(res: PackedBoxGridSource): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  pushTransferBuffer(seen, out, res.qx);
  pushTransferBuffer(seen, out, res.qz);
  pushTransferBuffer(seen, out, res.qhx);
  pushTransferBuffer(seen, out, res.qhz);
  pushTransferBuffer(seen, out, res.qBase);
  pushTransferBuffer(seen, out, res.qTop);
  pushTransferBuffer(seen, out, res.qAng);
  pushTransferBuffer(seen, out, res.boxCellStart);
  pushTransferBuffer(seen, out, res.boxCellItems);
  pushTransferBuffer(seen, out, res.polyRingStart);
  pushTransferBuffer(seen, out, res.polyRingLen);
  pushTransferBuffer(seen, out, res.polyCoords);
  pushTransferBuffer(seen, out, res.polyMinX);
  pushTransferBuffer(seen, out, res.polyMinZ);
  pushTransferBuffer(seen, out, res.polyMaxX);
  pushTransferBuffer(seen, out, res.polyMaxZ);
  pushTransferBuffer(seen, out, res.polyBase);
  pushTransferBuffer(seen, out, res.polyTop);
  pushTransferBuffer(seen, out, res.polyCellStart);
  pushTransferBuffer(seen, out, res.polyCellItems);
  return out;
}

/**
 * Synchronously pack raw `BoxBuilding[]` + `PolyBuilding[]` into flat TypedArrays without mutating
 * caller arrays (primarily used by unit tests and offline benchmarks).
 */
export function packBoxGridInputSync(
  bounds: Box,
  boxes: readonly BoxBuilding[],
  polys: readonly PolyBuilding[],
  options?: BoxGridPackFilterOptions,
  heightfieldSnapshot?: HeightfieldSnapshot,
): PackedBoxGridInput {
  const filterBox = options?.boxFilter;
  const filterPoly = options?.polyFilter;
  const absBase = Boolean(options?.absoluteBase);

  const rawNb = boxes.length;
  let boxGeom = new Float32Array(rawNb * 6);
  let boxAngle = new Float64Array(rawNb);
  let boxRoofRidge: Float32Array | null = null;
  let keptBoxes = 0;

  for (let i = 0; i < rawNb; i++) {
    const b = boxes[i];
    if (!b || b.h <= 0.4 || b.w <= 0.4 || b.d <= 0.4) continue;
    if (filterBox && !filterBox(b)) continue;
    const o6 = keptBoxes * 6;
    boxGeom[o6] = b.x;
    boxGeom[o6 + 1] = b.z;
    boxGeom[o6 + 2] = b.w;
    boxGeom[o6 + 3] = b.d;
    boxGeom[o6 + 4] = sanitizeBuildingHeight(b.h, b.w, b.d, b.kind);
    boxGeom[o6 + 5] = b.ground;
    boxAngle[keptBoxes] = b.angle;
    if (b.roof) {
      if (!boxRoofRidge) boxRoofRidge = new Float32Array(rawNb);
      boxRoofRidge[keptBoxes] = b.roof.type > 0 ? b.roof.rh * 0.5 : b.roof.rh;
    }
    keptBoxes++;
  }

  if (keptBoxes === 0) {
    boxGeom = new Float32Array(0);
    boxAngle = new Float64Array(0);
    boxRoofRidge = null;
  } else if (keptBoxes < rawNb * 0.75) {
    boxGeom = boxGeom.slice(0, keptBoxes * 6);
    boxAngle = boxAngle.slice(0, keptBoxes);
    if (boxRoofRidge) boxRoofRidge = boxRoofRidge.slice(0, keptBoxes);
  }

  const rawNp = polys.length;
  let polyRingOffsets = new Uint32Array(rawNp + 1);
  let polyH = new Float32Array(rawNp);
  let polyGround = new Float32Array(rawNp);
  let polyRingCoords = new Float32Array(rawNp > 0 ? Math.max(256, rawNp * 20) : 0);
  let keptPolys = 0;
  let ringCursor = 0;

  for (let i = 0; i < rawNp; i++) {
    const p = polys[i];
    if (!p || p.h <= 0.4 || p.ring.length < 6) continue;
    if (filterPoly) {
      const ring = p.ring;
      const verts = ring.length >> 1;
      let sx = 0;
      let sz = 0;
      for (let k = 0; k < ring.length; k += 2) {
        sx += ring[k];
        sz += ring[k + 1];
      }
      if (!filterPoly(p, sx / verts, sz / verts)) continue;
    }
    const len = p.ring.length;
    if (ringCursor + len > polyRingCoords.length) {
      let nextCap = Math.max(256, polyRingCoords.length * 2);
      while (nextCap < ringCursor + len) nextCap *= 2;
      const grown = new Float32Array(nextCap);
      grown.set(polyRingCoords.subarray(0, ringCursor));
      polyRingCoords = grown;
    }
    polyRingOffsets[keptPolys] = ringCursor;
    polyRingCoords.set(p.ring, ringCursor);
    ringCursor += len;
    polyH[keptPolys] = sanitizePolyBuildingHeight(p.h, p.ring, p.kind);
    polyGround[keptPolys] = p.ground;
    keptPolys++;
  }
  polyRingOffsets[keptPolys] = ringCursor;

  if (keptPolys === 0) {
    polyRingCoords = new Float32Array(0);
    polyRingOffsets = new Uint32Array(1);
    polyH = new Float32Array(0);
    polyGround = new Float32Array(0);
  } else {
    if (ringCursor !== polyRingCoords.length) polyRingCoords = polyRingCoords.slice(0, ringCursor);
    if (keptPolys < rawNp) {
      polyRingOffsets = polyRingOffsets.slice(0, keptPolys + 1);
      polyH = polyH.slice(0, keptPolys);
      polyGround = polyGround.slice(0, keptPolys);
    }
  }

  return {
    bounds,
    boxCount: keptBoxes,
    boxGeom,
    boxAngle,
    boxRoofRidge,
    polyCount: keptPolys,
    polyRingCoords,
    polyRingOffsets,
    polyH,
    polyGround,
    absoluteBase: absBase,
    heightfieldSnapshot,
  };
}

/**
 * Pure 2-pass flat TypedArray counting-sort CSR builder producing bit-exact parity with
 * `packBoxGridSteps` in `building-collider.ts` (zero Map, zero JS array GC).
 */
export function packBoxGridSource(
  input: PackedBoxGridInput,
  heightFn: (x: number, z: number) => number,
): PackedBoxGridSource {
  const [bx0, bz0, bx1, bz1] = input.bounds;
  const spanX = Math.max(1, bx1 - bx0);
  const spanZ = Math.max(1, bz1 - bz0);
  const cols = Math.max(1, Math.ceil(spanX / COLLIDER_CELL_SIZE));
  const rows = Math.max(1, Math.ceil(spanZ / COLLIDER_CELL_SIZE));
  const cellCount = cols * rows;
  const absBase = Boolean(input.absoluteBase);
  const maxCol = cols - 1;
  const maxRow = rows - 1;

  // Shared counting/cursor scratch buffer reused across both boxes and polygons.
  const counts = new Uint32Array(cellCount);
  let maxY = -Infinity;

  // ---- 1. Pack boxes via 2-pass flat TypedArray counting sort ----
  const rawNb = input.boxCount ?? Math.floor(input.boxGeom.length / 6);
  const boxGeom = input.boxGeom;
  const boxAngle = input.boxAngle;
  const boxRoofRidge = input.boxRoofRidge ?? null;

  let qx = new Uint16Array(rawNb);
  let qz = new Uint16Array(rawNb);
  let qhx = new Uint16Array(rawNb);
  let qhz = new Uint16Array(rawNb);
  let qBase = new Int16Array(rawNb);
  let qTop = new Int16Array(rawNb);
  let qAng = new Uint8Array(rawNb);

  // Cache [c0, c1, r0, r1] per box when grid indices fit in Uint16 to skip Pass-2 LUT/floor math.
  const canCacheBoxCells = rawNb > 0 && cols <= 65535 && rows <= 65535;
  const boxCellSpan = canCacheBoxCells ? new Uint16Array(rawNb * 4) : null;

  const invSpanX = 65535 / spanX;
  const invSpanZ = 65535 / spanZ;
  let nb = 0;

  for (let i = 0; i < rawNb; i++) {
    const o6 = i * 6;
    const x = boxGeom[o6];
    const z = boxGeom[o6 + 1];
    const w = boxGeom[o6 + 2];
    const d = boxGeom[o6 + 3];
    const h = boxGeom[o6 + 4];
    if (h <= 0.4 || w <= 0.4 || d <= 0.4) continue;
    const gOffset = boxGeom[o6 + 5];

    const hx = w * 0.5;
    const hz = d * 0.5;
    const groundBase = absBase ? gOffset : heightFn(x, z) + gOffset;
    const base = groundBase - 1.5;
    const ridge = boxRoofRidge ? boxRoofRidge[i] : 0;
    const top = groundBase + h + ridge;
    if (top > maxY) maxY = top;

    qx[nb] = clamp(Math.round((x - bx0) * invSpanX), 0, 65535);
    qz[nb] = clamp(Math.round((z - bz0) * invSpanZ), 0, 65535);
    qhx[nb] = clamp(Math.round(hx * 20), 1, 65535);
    qhz[nb] = clamp(Math.round(hz * 20), 1, 65535);
    qBase[nb] = clamp(Math.round(base * 10), -32768, 32767);
    qTop[nb] = clamp(Math.round(top * 10), -32768, 32767);

    const ang = boxAngle[i];
    const normAng = ((ang % Math.PI) + Math.PI) % Math.PI;
    const angIdx = Math.round((normAng / Math.PI) * 256) & 255;
    qAng[nb] = angIdx;

    const c = COLLIDER_COS_LUT[angIdx];
    const s = COLLIDER_SIN_LUT[angIdx];
    const ex = Math.abs(c) * hx + Math.abs(s) * hz;
    const ez = Math.abs(s) * hx + Math.abs(c) * hz;
    const c0 = clamp(Math.floor((x - ex - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const c1 = clamp(Math.floor((x + ex - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const r0 = clamp(Math.floor((z - ez - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
    const r1 = clamp(Math.floor((z + ez - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);

    if (boxCellSpan) {
      const o4 = nb * 4;
      boxCellSpan[o4] = c0;
      boxCellSpan[o4 + 1] = c1;
      boxCellSpan[o4 + 2] = r0;
      boxCellSpan[o4 + 3] = r1;
    }

    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) counts[baseIdx + col]++;
    }
    nb++;
  }

  // Only slice if caller supplied degenerate boxes in a manually-constructed input.
  if (nb < rawNb) {
    qx = qx.slice(0, nb);
    qz = qz.slice(0, nb);
    qhx = qhx.slice(0, nb);
    qhz = qhz.slice(0, nb);
    qBase = qBase.slice(0, nb);
    qTop = qTop.slice(0, nb);
    qAng = qAng.slice(0, nb);
  }

  const boxCellStart = new Uint32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i++) boxCellStart[i + 1] = boxCellStart[i] + counts[i];
  const boxCellItems = new Uint32Array(boxCellStart[cellCount]);
  // Reuse `counts` as write cursor for Pass 2.
  counts.set(boxCellStart.subarray(0, cellCount));

  if (boxCellSpan) {
    for (let i = 0; i < nb; i++) {
      const o4 = i * 4;
      const c0 = boxCellSpan[o4];
      const c1 = boxCellSpan[o4 + 1];
      const r0 = boxCellSpan[o4 + 2];
      const r1 = boxCellSpan[o4 + 3];
      for (let r = r0; r <= r1; r++) {
        const baseIdx = r * cols;
        for (let col = c0; col <= c1; col++) {
          boxCellItems[counts[baseIdx + col]++] = i;
        }
      }
    }
  } else if (nb > 0) {
    let outIdx = 0;
    for (let i = 0; i < rawNb; i++) {
      const o6 = i * 6;
      const w = boxGeom[o6 + 2];
      const d = boxGeom[o6 + 3];
      const h = boxGeom[o6 + 4];
      if (h <= 0.4 || w <= 0.4 || d <= 0.4) continue;
      const x = boxGeom[o6];
      const z = boxGeom[o6 + 1];
      const hx = w * 0.5;
      const hz = d * 0.5;
      const angIdx = qAng[outIdx];
      const c = COLLIDER_COS_LUT[angIdx];
      const s = COLLIDER_SIN_LUT[angIdx];
      const ex = Math.abs(c) * hx + Math.abs(s) * hz;
      const ez = Math.abs(s) * hx + Math.abs(c) * hz;
      const c0 = clamp(Math.floor((x - ex - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
      const c1 = clamp(Math.floor((x + ex - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
      const r0 = clamp(Math.floor((z - ez - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
      const r1 = clamp(Math.floor((z + ez - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
      for (let r = r0; r <= r1; r++) {
        const baseIdx = r * cols;
        for (let col = c0; col <= c1; col++) {
          boxCellItems[counts[baseIdx + col]++] = outIdx;
        }
      }
      outIdx++;
    }
  }

  // ---- 2. Pack polygons via 2-pass flat TypedArray counting sort ----
  const rawNp = input.polyCount ?? Math.max(0, input.polyRingOffsets.length - 1);
  const inRingCoords = input.polyRingCoords;
  const inRingOffsets = input.polyRingOffsets;
  const inPolyH = input.polyH;
  const inPolyGround = input.polyGround;

  counts.fill(0);

  let polyRingStart = new Uint32Array(rawNp);
  let polyRingLen = new Uint16Array(rawNp);
  let polyMinX = new Float32Array(rawNp);
  let polyMinZ = new Float32Array(rawNp);
  let polyMaxX = new Float32Array(rawNp);
  let polyMaxZ = new Float32Array(rawNp);
  let polyBase = new Float32Array(rawNp);
  let polyTop = new Float32Array(rawNp);

  let np = 0;
  let totalValidFloats = 0;
  let canReuseCoords =
    rawNp > 0 &&
    inRingOffsets.length > rawNp &&
    inRingOffsets[0] === 0 &&
    inRingOffsets[rawNp] === inRingCoords.length;

  for (let i = 0; i < rawNp; i++) {
    const rStart = inRingOffsets[i];
    const rEnd = inRingOffsets[i + 1];
    const ringLen = rEnd - rStart;
    const h = inPolyH[i];
    if (h <= 0.4 || ringLen < 6) {
      canReuseCoords = false;
      continue;
    }

    let pMinX = Infinity;
    let pMinZ = Infinity;
    let pMaxX = -Infinity;
    let pMaxZ = -Infinity;
    let sx = 0;
    let sz = 0;
    const verts = ringLen >> 1;
    for (let k = rStart; k < rEnd; k += 2) {
      const vx = inRingCoords[k];
      const vz = inRingCoords[k + 1];
      if (vx < pMinX) pMinX = vx;
      if (vx > pMaxX) pMaxX = vx;
      if (vz < pMinZ) pMinZ = vz;
      if (vz > pMaxZ) pMaxZ = vz;
      sx += vx;
      sz += vz;
    }

    if (rStart !== totalValidFloats) canReuseCoords = false;
    polyRingStart[np] = totalValidFloats;
    polyRingLen[np] = verts;
    totalValidFloats += ringLen;

    polyMinX[np] = pMinX;
    polyMinZ[np] = pMinZ;
    polyMaxX[np] = pMaxX;
    polyMaxZ[np] = pMaxZ;

    const gOffset = inPolyGround[i];
    const baseRef = absBase ? gOffset : heightFn(sx / verts, sz / verts) + gOffset;
    polyBase[np] = baseRef - 1.5;
    polyTop[np] = baseRef + h;
    if (polyTop[np] > maxY) maxY = polyTop[np];

    const c0 = clamp(Math.floor((pMinX - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const c1 = clamp(Math.floor((pMaxX - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const r0 = clamp(Math.floor((pMinZ - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
    const r1 = clamp(Math.floor((pMaxZ - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) counts[baseIdx + col]++;
    }
    np++;
  }

  let polyCoords: Float32Array;
  if (np === 0) {
    polyCoords = new Float32Array(0);
  } else if (canReuseCoords) {
    // Tight, contiguous, all-valid input ring coords: reuse zero-copy!
    polyCoords = inRingCoords;
  } else {
    polyCoords = new Float32Array(totalValidFloats);
    let cursor = 0;
    for (let i = 0; i < rawNp; i++) {
      const rStart = inRingOffsets[i];
      const rEnd = inRingOffsets[i + 1];
      const ringLen = rEnd - rStart;
      if (inPolyH[i] <= 0.4 || ringLen < 6) continue;
      polyCoords.set(inRingCoords.subarray(rStart, rEnd), cursor);
      cursor += ringLen;
    }
  }

  if (np < rawNp) {
    polyRingStart = polyRingStart.slice(0, np);
    polyRingLen = polyRingLen.slice(0, np);
    polyMinX = polyMinX.slice(0, np);
    polyMinZ = polyMinZ.slice(0, np);
    polyMaxX = polyMaxX.slice(0, np);
    polyMaxZ = polyMaxZ.slice(0, np);
    polyBase = polyBase.slice(0, np);
    polyTop = polyTop.slice(0, np);
  }

  const polyCellStart = new Uint32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i++) polyCellStart[i + 1] = polyCellStart[i] + counts[i];
  const polyCellItems = new Uint32Array(polyCellStart[cellCount]);
  counts.set(polyCellStart.subarray(0, cellCount));

  for (let i = 0; i < np; i++) {
    const c0 = clamp(Math.floor((polyMinX[i] - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const c1 = clamp(Math.floor((polyMaxX[i] - bx0) / COLLIDER_CELL_SIZE), 0, maxCol);
    const r0 = clamp(Math.floor((polyMinZ[i] - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
    const r1 = clamp(Math.floor((polyMaxZ[i] - bz0) / COLLIDER_CELL_SIZE), 0, maxRow);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) {
        polyCellItems[counts[baseIdx + col]++] = i;
      }
    }
  }

  return {
    minX: bx0,
    minZ: bz0,
    maxX: bx1,
    maxZ: bz1,
    maxY,
    cols,
    rows,
    spanX,
    spanZ,
    boxCount: nb,
    qx,
    qz,
    qhx,
    qhz,
    qBase,
    qTop,
    qAng,
    boxCellStart,
    boxCellItems,
    polyCount: np,
    polyRingStart,
    polyRingLen,
    polyCoords,
    polyMinX,
    polyMinZ,
    polyMaxX,
    polyMaxZ,
    polyBase,
    polyTop,
    polyCellStart,
    polyCellItems,
  };
}
