import earcut from 'earcut';
import type { Heightfield } from '../heightfield.ts';
import { CLASS, USAGE, type BoxBuilding, type PolyBuilding } from '../buildings-data.ts';
import { hash1 } from '../util.ts';
import { inCampus } from '../geo.ts';
import { panoramaHouses, type PlacedHouse } from '../panorama-blocks.ts';
import { classifyPolyForFarLod, simplifyFootprintRing } from '../building-lod.ts';

/** Chunk span in metres for batched instanced/extruded city geometry. */
export const VOXEL_CITY_CHUNK = 1500;
/** Size of the tiles facade details are modelled and shown in. */
export const VOXEL_DETAIL_TILE = 400;
/** Walls run this far below the ground so buildings on slopes never float. */
export const VOXEL_FOOTING = 6;
/** Orientation quantization increment in radians (0.5 degrees). */
export const ANGLE_QUANT_RAD = Math.PI / 360;

/**
 * Sanitize corrupted PLATEAU LiDAR height spikes on wooden buildings (`CLASS.wooden`),
 * where steep foothills (e.g. Arashiyama / Sagano) can misattribute canopy/terrain jumps as
 * 40–92 m narrow wooden slabs while leaving legitimate sturdy towers and sacred halls intact.
 */
export function sanitizeBuildingHeight(h: number, w: number, d: number, kind: number): number {
  if (!Number.isFinite(h) || h <= 11.5) return h;
  if ((kind & 3) !== CLASS.wooden) return h;
  const use = kind >> 2;
  const minSide = Math.min(w, d);
  const area = w * d;
  if (use === USAGE.public && area >= 220 && minSide >= 9) {
    return Math.min(h, 22);
  }
  if (minSide < 7) {
    return Math.min(h, 11.5);
  }
  return Math.min(h, 13.5);
}

/** Sanitize wooden height outliers for polygon footprints using ring bounding dimensions. */
export function sanitizePolyBuildingHeight(h: number, ring: ArrayLike<number>, kind: number): number {
  if (!Number.isFinite(h) || h <= 11.5) return h;
  if ((kind & 3) !== CLASS.wooden) return h;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i], z = ring[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const w = Math.max(1, maxX - minX);
  const d = Math.max(1, maxZ - minZ);
  return sanitizeBuildingHeight(h, w, d, kind);
}

/** Bit flags for packed box inputs. */
export const BOX_FLAG_DRESSED = 1 << 0;
export const BOX_FLAG_REPLACEABLE = 1 << 1;
export const BOX_FLAG_HAS_ROOF = 1 << 2;

/** Bit flags for packed polygon inputs. */
export const POLY_FLAG_DRESSED = 1 << 0;
export const POLY_FLAG_REPLACEABLE = 1 << 1;

export type HeightfieldSnapshot = ReturnType<Heightfield['snapshot']>;
export type PanoramaEye = { x: number; z: number };

/** Quantize building orientation to 0.5 degree increments (Option B local-orthogonal voxels). */
export function quantizeBuildingAngle(angle: number): number {
  return Math.round(angle / ANGLE_QUANT_RAD) * ANGLE_QUANT_RAD;
}

/** Inlined campus detailed-building predicate (matches campus.ts without extensionless imports). */
export function isDetailedCampus(kind: number, h: number, x: number, z: number): boolean {
  const futureCenter = h >= 7 && x < -3838 && z < -759;
  return inCampus(x, z) && (futureCenter || ((kind & 3) === CLASS.sturdy && h >= 9 && x < -3680));
}

/** Tiny per-building lift & inset so overlapping neighbouring rectangles never z-fight. */
export function buildingSeparation(seed: number): { lift: number; inset: number } {
  return {
    lift: 0.06 + 0.42 * ((seed * 97.13) % 1),
    inset: 0.04 + 0.22 * ((seed * 57.71) % 1),
  };
}

/**
 * Determine authentic Kyoto voxel roof family and ridge height:
 * - Large wooden halls (area > 260 m^2): tall hipped kawara roof.
 * - Wooden houses (area <= 260 m^2): ~38% hipped on near-square footprints (w/d < 1.38),
 *   gabled (26.6 deg 5-sun pitch) on rectangular machiya/houses (keeping w=12, d=8 gabled).
 * - Low-rise sturdy houses (USAGE.house, h <= 10, area <= 180): ~38% hipped, ~34% gabled, ~28% modern flat.
 * - Other sturdy/concrete/tall/shed buildings: flat roof.
 */
export function voxelRoofFor(b: BoxBuilding): { type: 0 | 1 | 2; rh: number } {
  if (b.roof) return b.roof;
  const cls = b.kind & 3;
  const use = b.kind >> 2;
  const area = b.w * b.d;
  const aspect = b.d > 0 ? b.w / b.d : 99;
  const roofKey =
    Math.imul(Math.round(b.x * 4), 73856093) ^
    Math.imul(Math.round(b.z * 4), 19349663) ^
    Math.imul(Math.round(b.w * 4), 83492791) ^
    Math.imul(Math.round(b.d * 4), 2971215073);
  const roofHash = hash1(roofKey);

  if (cls === CLASS.wooden && b.h <= 16) {
    if (area > 260) {
      return { type: 2, rh: Math.min(b.h * 0.55, b.d * 0.42) };
    }
    if (aspect < 1.38 && roofHash < 0.38) {
      return { type: 2, rh: Math.min(Math.max(b.d * 0.24, 1.4), b.h * 0.42) };
    }
    // 0.25 * d ridge height over 0.50 * d half-span = exact 0.25/0.50 (26.565 deg 5-sun Kyoto pitch)
    return { type: 1, rh: Math.min(Math.max(b.d * 0.25, 1.5), b.h * 0.45) };
  }

  if (cls === CLASS.sturdy && use === USAGE.house && b.h <= 10 && area <= 180) {
    if (roofHash < 0.38) {
      return { type: 2, rh: Math.min(Math.max(b.d * 0.23, 1.4), b.h * 0.42) };
    }
    if (roofHash < 0.72) {
      return { type: 1, rh: Math.min(Math.max(b.d * 0.24, 1.4), b.h * 0.42) };
    }
    return { type: 0, rh: 0 };
  }

  return { type: 0, rh: 0 };
}

/* ---------- worker transfer contracts ---------- */

/**
 * Compact flat TypedArray payload representing kept boxes + all polys for zero-copy
 * transfer into `voxel-city.worker.ts` (avoids structured-cloning 260k+ JS objects).
 */
export interface PackedCityInput {
  boxCount: number;
  /** Stride-6 Float32Array per kept box: [x, z, w, d, h, ground]. */
  boxGeom: Float32Array;
  /** Building orientation in radians (Float64 preserves bit-exact far-merge cos/sin tie thresholds). */
  boxAngle: Float64Array;
  /** Building kind bitfield per kept box. */
  boxKind: Uint16Array;
  /** Bit flags per kept box: bit0=dressed, bit1=replaceable, bit2=hasCustomRoof. */
  boxFlags: Uint8Array;
  /** Original index in `data.boxes` so `hash1(origIdx * 7 + 3)` stays bit-exact after `keep(b)` filtering. */
  boxOrigIndex: Uint32Array;
  /** Optional custom roof type (0|1|2) per kept box (allocated only when any box carries `b.roof`). */
  boxRoofType: Uint8Array | null;
  /** Optional custom roof ridge height per kept box (allocated only when any box carries `b.roof`). */
  boxRoofRh: Float32Array | null;

  polyCount: number;
  /** Concatenated ring coordinates [x0, z0, x1, z1, ...] across all polys. */
  polyRingCoords: Float32Array;
  /** Length `polyCount + 1`: float offset of poly `i`'s ring in `polyRingCoords`. */
  polyRingOffsets: Uint32Array;
  /** Height per poly. */
  polyH: Float32Array;
  /** Ground elevation offset per poly. */
  polyGround: Float32Array;
  /** Kind bitfield per poly. */
  polyKind: Uint16Array;
  /** Bit flags per poly: bit0=dressed, bit1=replaceable. */
  polyFlags: Uint8Array;
}

export interface PackedInstancedBuffers {
  count: number;
  iPos: Float32Array;
  iSize: Float32Array;
  iRot: Float32Array;
  iMeta: Float32Array;
  /** Axis-aligned bounding box [minX, minY, minZ, maxX, maxY, maxZ]. */
  bounds: [number, number, number, number, number, number];
}

export interface PackedExtrudedBuffers {
  vertexCount: number;
  position: Float32Array;
  normal: Int8Array;
  aWall: Float32Array;
  aInfo: Uint16Array;
  index: Uint16Array | Uint32Array;
  /** Axis-aligned bounding box [minX, minY, minZ, maxX, maxY, maxZ], or null when empty. */
  bounds: [number, number, number, number, number, number] | null;
}

export interface PackedOverviewBlock {
  distance: number;
  /** 'share' = reuse chunk's flat instance attributes with farBoxShape; otherwise dedicated packed buffers. */
  flat: 'share' | PackedInstancedBuffers | null;
  /** 'share' = reuse chunk's pitched instance attributes with farSteppedShape; otherwise dedicated packed buffers. */
  pitched: 'share' | PackedInstancedBuffers | null;
}

export interface PackedCityChunk {
  /** True when this chunk belongs to the `fallback` group (replaceable footprints). */
  isFallback: boolean;
  /** Chunk LOD center matching `buildVoxelCitySteps` precedence (flat -> poly -> pitched). */
  centerX: number;
  centerY: number;
  centerZ: number;
  flat: PackedInstancedBuffers | null;
  poly: PackedExtrudedBuffers | null;
  /** Shared instance buffers for BOTH 3-step `pitchedMesh` and 7-step `steppedMesh`. */
  pitched: PackedInstancedBuffers | null;
  farBox: PackedInstancedBuffers | null;
  farPoly: PackedExtrudedBuffers | null;
  overviewBlock: PackedOverviewBlock | null;
}

export interface PackedDetailTileEntry {
  x: number;
  y: number;
  z: number;
  isFallback: boolean;
  flatStart: number;
  flatCount: number;
  polyStart: number;
  polyCount: number;
}

/**
 * Contiguous flat store for lazy 400 m detail tiles (8 ArrayBuffers total for the whole city).
 * Only sturdy, non-campus, non-dressed, non-low-rise-house buildings eligible for `boxDetails`/`polyDetails`
 * are stored, preserving exact chunk iteration order for bit-exact detail generation on camera approach.
 */
export interface PackedDetailTileStore {
  tiles: PackedDetailTileEntry[];
  /** Stride-7 Float32Array per eligible flat box: [x, z, w, d, angle, h, y]. */
  flatGeom: Float32Array;
  flatKind: Uint16Array;
  flatOrigIndex: Uint32Array;
  polyRingCoords: Float32Array;
  polyRingOffsets: Uint32Array;
  /** Stride-2 Float32Array per eligible poly: [h, y]. */
  polyHY: Float32Array;
  polyKind: Uint16Array;
  polyOrigIndex: Uint32Array;
}

export interface PackedVoxelCityResult {
  chunks: PackedCityChunk[];
  detailStore: PackedDetailTileStore;
  beaconPos: Float32Array;
  beaconMeta: Float32Array;
}

export interface PackVoxelCityOptions {
  panoramaEye?: PanoramaEye;
  emitBeacons?: boolean;
}

export interface VoxelCityWorkerRequest {
  heightfieldSnapshot: HeightfieldSnapshot;
  input: PackedCityInput;
  panoramaEye?: PanoramaEye;
  emitBeacons: boolean;
}

export type VoxelCityWorkerResponse =
  | { type: 'progress'; fraction: number }
  | { type: 'result'; result: PackedVoxelCityResult }
  | { type: 'error'; message: string };

/* ---------- transferable helpers ---------- */

function pushTransferBuffer(
  seen: Set<ArrayBuffer>,
  out: Transferable[],
  view: ArrayBufferView | null | undefined,
): void {
  if (!view || view.byteLength === 0) return;
  const buf = view.buffer;
  if (buf instanceof ArrayBuffer && !seen.has(buf)) {
    seen.add(buf);
    out.push(buf);
  }
}

export function collectPackedInputTransferables(input: PackedCityInput): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  pushTransferBuffer(seen, out, input.boxGeom);
  pushTransferBuffer(seen, out, input.boxAngle);
  pushTransferBuffer(seen, out, input.boxKind);
  pushTransferBuffer(seen, out, input.boxFlags);
  pushTransferBuffer(seen, out, input.boxOrigIndex);
  pushTransferBuffer(seen, out, input.boxRoofType);
  pushTransferBuffer(seen, out, input.boxRoofRh);
  pushTransferBuffer(seen, out, input.polyRingCoords);
  pushTransferBuffer(seen, out, input.polyRingOffsets);
  pushTransferBuffer(seen, out, input.polyH);
  pushTransferBuffer(seen, out, input.polyGround);
  pushTransferBuffer(seen, out, input.polyKind);
  pushTransferBuffer(seen, out, input.polyFlags);
  return out;
}

function pushInstancedTransferables(
  seen: Set<ArrayBuffer>,
  out: Transferable[],
  buf: PackedInstancedBuffers | 'share' | null,
): void {
  if (!buf || buf === 'share') return;
  pushTransferBuffer(seen, out, buf.iPos);
  pushTransferBuffer(seen, out, buf.iSize);
  pushTransferBuffer(seen, out, buf.iRot);
  pushTransferBuffer(seen, out, buf.iMeta);
}

function pushExtrudedTransferables(
  seen: Set<ArrayBuffer>,
  out: Transferable[],
  buf: PackedExtrudedBuffers | null,
): void {
  if (!buf) return;
  pushTransferBuffer(seen, out, buf.position);
  pushTransferBuffer(seen, out, buf.normal);
  pushTransferBuffer(seen, out, buf.aWall);
  pushTransferBuffer(seen, out, buf.aInfo);
  pushTransferBuffer(seen, out, buf.index);
}

export function collectPackedResultTransferables(result: PackedVoxelCityResult): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  for (let i = 0; i < result.chunks.length; i++) {
    const ch = result.chunks[i];
    pushInstancedTransferables(seen, out, ch.flat);
    pushExtrudedTransferables(seen, out, ch.poly);
    pushInstancedTransferables(seen, out, ch.pitched);
    pushInstancedTransferables(seen, out, ch.farBox);
    pushExtrudedTransferables(seen, out, ch.farPoly);
    if (ch.overviewBlock) {
      pushInstancedTransferables(seen, out, ch.overviewBlock.flat);
      pushInstancedTransferables(seen, out, ch.overviewBlock.pitched);
    }
  }
  const ds = result.detailStore;
  pushTransferBuffer(seen, out, ds.flatGeom);
  pushTransferBuffer(seen, out, ds.flatKind);
  pushTransferBuffer(seen, out, ds.flatOrigIndex);
  pushTransferBuffer(seen, out, ds.polyRingCoords);
  pushTransferBuffer(seen, out, ds.polyRingOffsets);
  pushTransferBuffer(seen, out, ds.polyHY);
  pushTransferBuffer(seen, out, ds.polyKind);
  pushTransferBuffer(seen, out, ds.polyOrigIndex);
  pushTransferBuffer(seen, out, result.beaconPos);
  pushTransferBuffer(seen, out, result.beaconMeta);
  return out;
}

/**
 * Synchronous helper that packs raw `BoxBuilding[]` + `PolyBuilding[]` into a zero-copy
 * `PackedCityInput` without mutating caller arrays (used directly in tests & benchmarks).
 */
export function packCityInputSync(
  data: { boxes: readonly BoxBuilding[]; polys: readonly PolyBuilding[] },
  keep: (b: BoxBuilding) => boolean = () => true,
  dressed: (b: BoxBuilding | PolyBuilding) => boolean = () => false,
  replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
): PackedCityInput {
  const boxes = data.boxes;
  const nb = boxes.length;
  const boxGeom = new Float32Array(nb * 6);
  const boxAngle = new Float64Array(nb);
  const boxKind = new Uint16Array(nb);
  const boxFlags = new Uint8Array(nb);
  const boxOrigIndex = new Uint32Array(nb);
  let boxRoofType: Uint8Array | null = null;
  let boxRoofRh: Float32Array | null = null;

  let kept = 0;
  for (let i = 0; i < nb; i++) {
    const b = boxes[i];
    if (!keep(b)) continue;
    const o6 = kept * 6;
    boxGeom[o6] = b.x;
    boxGeom[o6 + 1] = b.z;
    boxGeom[o6 + 2] = b.w;
    boxGeom[o6 + 3] = b.d;
    boxGeom[o6 + 4] = b.h;
    boxGeom[o6 + 5] = b.ground;
    boxAngle[kept] = b.angle;
    boxKind[kept] = b.kind;
    let flags = 0;
    if (dressed(b)) flags |= BOX_FLAG_DRESSED;
    if (replaceable?.has(b)) flags |= BOX_FLAG_REPLACEABLE;
    if (b.roof) {
      flags |= BOX_FLAG_HAS_ROOF;
      if (!boxRoofType) {
        boxRoofType = new Uint8Array(nb);
        boxRoofRh = new Float32Array(nb);
      }
      boxRoofType[kept] = b.roof.type;
      boxRoofRh![kept] = b.roof.rh;
    }
    boxFlags[kept] = flags;
    boxOrigIndex[kept] = i;
    kept++;
  }

  const polys = data.polys;
  const np = polys.length;
  let totalRingFloats = 0;
  for (let i = 0; i < np; i++) totalRingFloats += polys[i].ring.length;

  const polyRingCoords = new Float32Array(totalRingFloats);
  const polyRingOffsets = new Uint32Array(np + 1);
  const polyH = new Float32Array(np);
  const polyGround = new Float32Array(np);
  const polyKind = new Uint16Array(np);
  const polyFlags = new Uint8Array(np);

  let ringCursor = 0;
  for (let i = 0; i < np; i++) {
    const p = polys[i];
    polyRingOffsets[i] = ringCursor;
    polyRingCoords.set(p.ring, ringCursor);
    ringCursor += p.ring.length;
    polyH[i] = p.h;
    polyGround[i] = p.ground;
    polyKind[i] = p.kind;
    let flags = 0;
    if (dressed(p)) flags |= POLY_FLAG_DRESSED;
    if (replaceable?.has(p)) flags |= POLY_FLAG_REPLACEABLE;
    polyFlags[i] = flags;
  }
  polyRingOffsets[np] = ringCursor;

  return {
    boxCount: kept,
    boxGeom,
    boxAngle,
    boxKind,
    boxFlags,
    boxOrigIndex,
    boxRoofType,
    boxRoofRh,
    polyCount: np,
    polyRingCoords,
    polyRingOffsets,
    polyH,
    polyGround,
    polyKind,
    polyFlags,
  };
}

/* ---------- pure-math worker geometry packers ---------- */

interface WorkerBoxBuilding extends BoxBuilding {
  dressed: boolean;
  origIndex: number;
}

interface WorkerPlacedHouse extends PlacedHouse {
  b: BoxBuilding;
  dressed?: boolean;
  origIndex?: number;
}

interface WorkerPolyEntry {
  p: PolyBuilding;
  y: number;
  seed: number;
  dressed: boolean;
  origIndex: number;
}

function packInstanced(list: readonly PlacedHouse[], pitched: boolean): PackedInstancedBuffers {
  const n = list.length;
  const iPos = new Float32Array(n * 3);
  const iSize = new Float32Array(n * 3);
  const iRot = new Float32Array(n);
  const iMeta = new Float32Array(n * 4);
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  let maxY = -Infinity;
  let minY = Infinity;

  for (let i = 0; i < n; i++) {
    const { b, y, seed, roofSource } = list[i];
    const r = pitched ? voxelRoofFor(roofSource ?? b) : { type: 0, rh: 0 };
    const { lift, inset } = buildingSeparation(seed);
    const o3 = i * 3;
    const o4 = i * 4;
    iPos[o3] = b.x;
    iPos[o3 + 1] = y;
    iPos[o3 + 2] = b.z;
    iSize[o3] = Math.max(1, b.w - 2 * inset);
    iSize[o3 + 1] = b.h + lift;
    iSize[o3 + 2] = Math.max(1, b.d - 2 * inset);
    iRot[i] = quantizeBuildingAngle(b.angle);
    const campus = inCampus(b.x, b.z) ? 256 + (isDetailedCampus(b.kind, b.h, b.x, b.z) ? 512 : 0) : 0;
    iMeta[o4] = b.kind + campus;
    iMeta[o4 + 1] = seed;
    iMeta[o4 + 2] = r.type;
    iMeta[o4 + 3] = r.rh;

    if (b.x < minX) minX = b.x;
    if (b.x > maxX) maxX = b.x;
    if (b.z < minZ) minZ = b.z;
    if (b.z > maxZ) maxZ = b.z;
    const bottom = y - VOXEL_FOOTING;
    const top = y + b.h + r.rh + 3.0;
    if (bottom < minY) minY = bottom;
    if (top > maxY) maxY = top;
  }

  return {
    count: n,
    iPos,
    iSize,
    iRot,
    iMeta,
    bounds: [minX - 40, minY, minZ - 40, maxX + 40, maxY, maxZ + 40],
  };
}

type Extrusion = { p: PolyBuilding; y: number; seed: number };

function packExtruded(list: readonly Extrusion[]): PackedExtrudedBuffers {
  const steps = packExtrudedSteps(list);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Shared worker/main-thread packer. Keep world-space roof UVs and cumulative
 * wall distances at full precision even for kilometre-scale outlines. */
export function* packExtrudedSteps(list: readonly Extrusion[]): Generator<void, PackedExtrudedBuffers> {
  let capacity = 0, indexCapacity = 0;
  for (const { p } of list) {
    const m = p.ring.length / 2;
    capacity += 5 * m;
    indexCapacity += 6 * m + 3 * Math.max(0, m - 2);
  }
  const pos = new Float32Array(3 * capacity);
  const nrm = new Int8Array(3 * capacity);
  const wall = new Float32Array(2 * capacity);
  const info = new Uint16Array(4 * capacity);
  // WebGL2 reserves 0xffff for primitive restart.
  const index = capacity <= 65535 ? new Uint16Array(indexCapacity) : new Uint32Array(indexCapacity);
  let count = 0, cursor = 0, pointsSinceYield = 0;
  let code = 0, seedBits = 0, height64 = 0;
  const vertex = (x: number, y: number, z: number, u: number, v: number, nx: number, ny: number, nz: number) => {
    const o3 = count * 3, o2 = count * 2, o4 = count * 4;
    pos[o3] = x; pos[o3 + 1] = y; pos[o3 + 2] = z;
    nrm[o3] = nx; nrm[o3 + 1] = ny; nrm[o3 + 2] = nz;
    wall[o2] = u; wall[o2 + 1] = v;
    // hash1 is an exact multiple of 2^-32. Keep all bits for stable LOD window hashes.
    info[o4] = code; info[o4 + 1] = seedBits >>> 16;
    info[o4 + 2] = height64; info[o4 + 3] = seedBits & 65535;
    count++;
  };
  const triangle = (a: number, b: number, c: number, flip: boolean) => {
    index[cursor++] = a;
    index[cursor++] = flip ? c : b;
    index[cursor++] = flip ? b : c;
  };

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let li = 0; li < list.length; li++) {
    const { p, y, seed } = list[li];
    const r = p.ring;
    const m = r.length / 2;
    if (pointsSinceYield >= 96) { yield; pointsSinceYield = 0; }
    pointsSinceYield += m;
    if (m < 3) continue;
    const top = y + p.h + buildingSeparation(seed).lift;
    const bottom = y - VOXEL_FOOTING;
    let area = 0;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      area += r[i * 2] * r[j * 2 + 1] - r[j * 2] * r[i * 2 + 1];
    }
    const out = area >= 0 ? 1 : -1;
    let along = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < m; i++) {
      cx += r[i * 2];
      cz += r[i * 2 + 1];
    }
    cx /= m;
    cz /= m;
    const campus = inCampus(cx, cz) ? 256 + (isDetailedCampus(p.kind, p.h, cx, cz) ? 512 : 0) : 0;
    code = p.kind + campus;
    seedBits = Math.floor(seed * 4294967296);
    height64 = Math.min(65535, Math.round(p.h * 64)); // source heights use 0.5 m increments
    if (bottom < minY) minY = bottom;
    if (top > maxY) maxY = top;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ax = r[i * 2], az = r[i * 2 + 1], bx = r[j * 2], bz = r[j * 2 + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const nx = Math.round(127 * out * (bz - az) / len);
      const nz = Math.round(-127 * out * (bx - ax) / len);
      const u0 = along, u1 = along + len, a = count;
      vertex(ax, bottom, az, u0, -VOXEL_FOOTING, nx, 0, nz);
      vertex(bx, bottom, bz, u1, -VOXEL_FOOTING, nx, 0, nz);
      vertex(bx, top, bz, u1, p.h, nx, 0, nz);
      vertex(ax, top, az, u0, p.h, nx, 0, nz);
      triangle(a, a + 1, a + 2, out > 0);
      triangle(a, a + 2, a + 3, out > 0);
      along = u1;
      if (ax < minX) minX = ax;
      if (ax > maxX) maxX = ax;
      if (az < minZ) minZ = az;
      if (az > maxZ) maxZ = az;
    }
    // Roof triangulation via earcut (bit-exact with THREE.ShapeUtils.triangulateShape across all 21,960 Kyoto polys)
    let mEff = m;
    if (mEff > 2 && r[0] === r[(mEff - 1) * 2] && r[1] === r[(mEff - 1) * 2 + 1]) {
      mEff--;
    }
    const tris = earcut(mEff === m ? r : r.subarray(0, mEff * 2));
    const roof = count;
    for (let i = 0; i < mEff; i++) {
      const x = r[2 * i], z = r[2 * i + 1];
      vertex(x, top, z, x, z, 0, 127, 0);
    }
    for (let ti = 0; ti < tris.length; ti += 3) {
      const a = tris[ti], b = tris[ti + 1], c = tris[ti + 2];
      const ax = r[a * 2], az = r[a * 2 + 1];
      const crossY = (r[b * 2 + 1] - az) * (r[c * 2] - ax) - (r[b * 2] - ax) * (r[c * 2 + 1] - az);
      triangle(roof + a, roof + b, roof + c, crossY < 0);
    }
  }

  return {
    vertexCount: count,
    position: count === capacity ? pos : pos.slice(0, count * 3),
    normal: count === capacity ? nrm : nrm.slice(0, count * 3),
    aWall: count === capacity ? wall : wall.slice(0, count * 2),
    aInfo: count === capacity ? info : info.slice(0, count * 4),
    index: cursor === index.length ? index : index.slice(0, cursor),
    bounds: minX <= maxX ? [minX, minY, minZ, maxX, maxY, maxZ] : null,
  };
}

function splitPolysForFarLodFast(
  polys: readonly WorkerPolyEntry[],
): { compactBoxes: PlacedHouse[]; complexPolys: { p: PolyBuilding; y: number; seed: number }[] } {
  const compactBoxes: PlacedHouse[] = [];
  const complexPolys: { p: PolyBuilding; y: number; seed: number }[] = [];
  for (let i = 0; i < polys.length; i++) {
    const entry = polys[i];
    const cls = classifyPolyForFarLod(entry.p.ring);
    if (cls.compact) {
      compactBoxes.push({
        b: {
          x: cls.cx,
          z: cls.cz,
          w: cls.w,
          d: cls.d,
          angle: cls.angle,
          h: entry.p.h,
          ground: entry.p.ground,
          kind: entry.p.kind,
          roof: { type: 0, rh: 0 },
        },
        y: entry.y,
        seed: entry.seed,
      });
    } else {
      const simplified = simplifyFootprintRing(entry.p.ring, 2.4);
      complexPolys.push({
        p: simplified === entry.p.ring ? entry.p : { ...entry.p, ring: simplified },
        y: entry.y,
        seed: entry.seed,
      });
    }
  }
  return { compactBoxes, complexPolys };
}

function mergeFarBlockHousesFast(
  houses: readonly PlacedHouse[],
  protectedBuilding: (house: BoxBuilding) => boolean,
): PlacedHouse[] {
  const result: PlacedHouse[] = [];
  const cells = new Map<number, number[]>();
  for (let hi = 0; hi < houses.length; hi++) {
    const house = houses[hi];
    const b = house.b;
    if (
      b.h > 14 ||
      b.w > 28 ||
      b.d > 18 ||
      b.w * b.d > 260 ||
      (b.kind >> 2) > 2 ||
      protectedBuilding(b)
    ) {
      result.push(house);
      continue;
    }
    const cx = Math.floor(b.x / 32);
    const cz = Math.floor(b.z / 32);
    let joined = false;
    outer: for (let dz = -1; dz <= 1; dz++) {
      const zKey = cz + dz + 32768;
      for (let dx = -1; dx <= 1; dx++) {
        const row = cells.get((cx + dx + 32768) * 65536 + zKey);
        if (!row) continue;
        for (let i = 0; i < row.length; i++) {
          const idx = row[i];
          const a = result[idx];
          const first = a.b;
          if (
            (first.kind & 3) !== (b.kind & 3) ||
            Math.abs(a.y - house.y) > 2.5 ||
            Math.abs(first.h - b.h) > 3.2
          ) {
            continue;
          }
          const diff = b.angle - first.angle;
          const par = Math.abs(Math.cos(diff));
          const sk = Math.abs(Math.sin(diff));
          if (par < 0.94 && sk < 0.94) continue;
          const cos = Math.cos(first.angle);
          const sin = Math.sin(first.angle);
          const rx = b.x - first.x;
          const rz = b.z - first.z;
          const along = rx * cos + rz * sin;
          const across = rz * cos - rx * sin;
          const hw = (b.w * par + b.d * sk) * 0.5;
          const hd = (b.d * par + b.w * sk) * 0.5;
          if (Math.abs(along) > first.w * 0.5 + hw + 2.6 || Math.abs(across) > first.d * 0.5 + hd + 2.6) {
            continue;
          }
          const left = Math.min(-first.w * 0.5, along - hw);
          const right = Math.max(first.w * 0.5, along + hw);
          const back = Math.min(-first.d * 0.5, across - hd);
          const front = Math.max(first.d * 0.5, across + hd);
          const nw = right - left;
          const nd = front - back;
          const area = first.w * first.d + b.w * b.d;
          if (nw > 48 || nd > 26 || nw * nd * 0.72 > area) continue;
          const ox = (left + right) * 0.5;
          const oz = (back + front) * 0.5;
          const wt = (b.w * b.d) / area;
          const swapped = nd > nw;
          result[idx] = {
            b: {
              ...first,
              x: first.x + ox * cos - oz * sin,
              z: first.z + ox * sin + oz * cos,
              w: swapped ? nd : nw,
              d: swapped ? nw : nd,
              angle: swapped ? first.angle + Math.PI * 0.5 : first.angle,
              h: first.h + (b.h - first.h) * wt,
            },
            y: a.y + (house.y - a.y) * wt,
            seed: a.seed,
            roofSource: a.roofSource ?? first,
          };
          if (Math.max(nw, nd) > 40) row.splice(i, 1);
          joined = true;
          break outer;
        }
      }
    }
    if (!joined) {
      const idx = result.push(house) - 1;
      const key = (cx + 32768) * 65536 + (cz + 32768);
      let row = cells.get(key);
      if (!row) cells.set(key, (row = []));
      row.push(idx);
    }
  }
  return result;
}

/**
 * Pure, DOM/WebGL/Three-free city geometry packer executed off-thread inside `voxel-city.worker.ts`
 * (and callable directly in Node unit tests). Produces bit-exact buffers matching `buildVoxelCitySteps`.
 */
export function packVoxelCityBuffers(
  hf: Pick<Heightfield, 'height'>,
  input: PackedCityInput,
  options: PackVoxelCityOptions = {},
  onProgress?: (fraction: number) => void,
): PackedVoxelCityResult {
  const panoramaEye = options.panoramaEye;
  const emitBeacons = options.emitBeacons ?? true;

  let lastProgress = 0;
  const reportProgress = (fraction: number) => {
    if (!onProgress) return;
    const clamped = Math.max(lastProgress, Math.min(1, fraction));
    if (clamped >= 1 ? lastProgress < 1 : clamped - lastProgress >= 0.05) {
      lastProgress = clamped;
      onProgress(clamped);
    }
  };

  type ChunkBucket = {
    x: number;
    z: number;
    isFallback: boolean;
    flat: WorkerPlacedHouse[];
    pitched: WorkerPlacedHouse[];
    polys: WorkerPolyEntry[];
  };
  const chunks = new Map<string, ChunkBucket>();
  const chunkOf = (x: number, z: number, isFallback: boolean) => {
    const cx = Math.floor(x / VOXEL_CITY_CHUNK);
    const cz = Math.floor(z / VOXEL_CITY_CHUNK);
    const key = `${cx},${cz}${isFallback ? ':fallback' : ''}`;
    let c = chunks.get(key);
    if (!c) {
      c = {
        x: (cx + 0.5) * VOXEL_CITY_CHUNK,
        z: (cz + 0.5) * VOXEL_CITY_CHUNK,
        isFallback,
        flat: [],
        pitched: [],
        polys: [],
      };
      chunks.set(key, c);
    }
    return c;
  };

  const beaconPos: number[] = [];
  const beaconMeta: number[] = [];

  // 1. Bucket boxes & collect tall-box aviation beacons
  const { boxCount, boxGeom, boxAngle, boxKind, boxFlags, boxOrigIndex, boxRoofType, boxRoofRh } = input;
  const boxTotal = Math.max(1, boxCount);
  for (let k = 0; k < boxCount; k++) {
    if (k && (k & 4095) === 0) reportProgress(0.2 * (k / boxTotal));
    const o6 = k * 6;
    const x = boxGeom[o6];
    const z = boxGeom[o6 + 1];
    const w = boxGeom[o6 + 2];
    const d = boxGeom[o6 + 3];
    const kind = boxKind[k];
    const h = sanitizeBuildingHeight(boxGeom[o6 + 4], w, d, kind);
    const ground = boxGeom[o6 + 5];
    const angle = boxAngle[k];
    const flags = boxFlags[k];
    const origIndex = boxOrigIndex[k];
    const isDressed = (flags & BOX_FLAG_DRESSED) !== 0;
    const isReplaceable = (flags & BOX_FLAG_REPLACEABLE) !== 0;
    const hasRoof = (flags & BOX_FLAG_HAS_ROOF) !== 0;
    const roof =
      hasRoof && boxRoofType && boxRoofRh
        ? { type: boxRoofType[k] as 0 | 1 | 2, rh: boxRoofRh[k] }
        : undefined;

    const b: WorkerBoxBuilding = { x, z, w, d, angle, h, ground, kind, roof, dressed: isDressed, origIndex };
    const y = hf.height(x, z) + ground;
    const seed = hash1(origIndex * 7 + 3);
    const c = chunkOf(x, z, isReplaceable);
    const entry: WorkerPlacedHouse = { b, y, seed, dressed: isDressed, origIndex };
    if (voxelRoofFor(b).type > 0) c.pitched.push(entry);
    else c.flat.push(entry);

    if (emitBeacons && h >= 65 && w * d >= 180 && (kind & 3) !== CLASS.wooden && !isDressed) {
      const top = y + h + 1.9;
      const flash = h >= 115 ? 1 : 0;
      const ang = quantizeBuildingAngle(angle);
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const hw = w * 0.42, hd = d * 0.42;
      if (h >= 135) {
        beaconPos.push(x + ca * hw - sa * hd, top, z + sa * hw + ca * hd);
        beaconMeta.push(seed, flash);
        beaconPos.push(x - ca * hw + sa * hd, top, z - sa * hw - ca * hd);
        beaconMeta.push(seed, flash);
      } else {
        beaconPos.push(x, top, z);
        beaconMeta.push(seed, flash);
      }
    }
  }
  reportProgress(0.2);

  // 2. Bucket polys & collect tall-poly aviation beacons
  const { polyCount, polyRingCoords, polyRingOffsets, polyH, polyGround, polyKind, polyFlags } = input;
  const polyTotal = Math.max(1, polyCount);
  for (let i = 0; i < polyCount; i++) {
    if (i && (i & 1023) === 0) reportProgress(0.2 + 0.05 * (i / polyTotal));
    const start = polyRingOffsets[i];
    const end = polyRingOffsets[i + 1];
    const ring = polyRingCoords.subarray(start, end);
    const cx = ring[0];
    const cz = ring[1];
    const kind = polyKind[i];
    const h = sanitizePolyBuildingHeight(polyH[i], ring, kind);
    const ground = polyGround[i];
    const flags = polyFlags[i];
    const isDressed = (flags & POLY_FLAG_DRESSED) !== 0;
    const isReplaceable = (flags & POLY_FLAG_REPLACEABLE) !== 0;
    const y = hf.height(cx, cz) + ground;
    const seed = hash1(i * 13 + 5);
    const p: PolyBuilding = { ring, h, ground, kind };
    chunkOf(cx, cz, isReplaceable).polys.push({ p, y, seed, dressed: isDressed, origIndex: i });

    if (emitBeacons && h >= 65 && (kind & 3) !== CLASS.wooden && !isDressed) {
      let mx = 0, mz = 0, area2 = 0;
      const m = ring.length / 2;
      for (let k = 0; k < m; k++) {
        const j = (k + 1) % m;
        mx += ring[k * 2];
        mz += ring[k * 2 + 1];
        area2 += ring[k * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[k * 2 + 1];
      }
      if (Math.abs(area2) * 0.5 >= 180) {
        beaconPos.push(mx / m, y + h + 1.9, mz / m);
        beaconMeta.push(seed, h >= 115 ? 1 : 0);
      }
    }
  }
  reportProgress(0.25);

  // 3. Bucket eligible 400 m lazy detail tiles (preserving exact chunk iteration order)
  type DetailTileAccum = {
    x: number;
    y: number;
    z: number;
    isFallback: boolean;
    flat: WorkerPlacedHouse[];
    polys: WorkerPolyEntry[];
  };
  const detailTilesMap = new Map<string, DetailTileAccum>();
  const tileOf = (x: number, z: number, isFallback: boolean) => {
    const kx = Math.floor(x / VOXEL_DETAIL_TILE);
    const kz = Math.floor(z / VOXEL_DETAIL_TILE);
    const key = `${kx},${kz}${isFallback ? ':fallback' : ''}`;
    let t = detailTilesMap.get(key);
    if (!t) {
      const cx = (kx + 0.5) * VOXEL_DETAIL_TILE;
      const cz = (kz + 0.5) * VOXEL_DETAIL_TILE;
      t = { x: cx, y: hf.height(cx, cz), z: cz, isFallback, flat: [], polys: [] };
      detailTilesMap.set(key, t);
    }
    return t;
  };

  for (const c of chunks.values()) {
    for (let i = 0; i < c.flat.length; i++) {
      const e = c.flat[i];
      const b = e.b;
      if (
        !e.dressed &&
        !inCampus(b.x, b.z) &&
        (b.kind & 3) === CLASS.sturdy &&
        !((b.kind >> 2) === USAGE.house && b.h <= 10.5) &&
        b.h + buildingSeparation(e.seed).lift >= 5
      ) {
        tileOf(b.x, b.z, c.isFallback).flat.push(e);
      }
    }
    for (let i = 0; i < c.polys.length; i++) {
      const e = c.polys[i];
      const p = e.p;
      if (
        !e.dressed &&
        !inCampus(p.ring[0], p.ring[1]) &&
        (p.kind & 3) === CLASS.sturdy &&
        !((p.kind >> 2) === USAGE.house && p.h <= 10.5) &&
        p.h + buildingSeparation(e.seed).lift >= 5
      ) {
        tileOf(p.ring[0], p.ring[1], c.isFallback).polys.push(e);
      }
    }
  }

  // Pack all eligible detail tiles into 8 flat TypedArrays for minimal zero-copy IPC overhead
  let totalDetailFlat = 0;
  let totalDetailPolys = 0;
  let totalDetailRingFloats = 0;
  for (const t of detailTilesMap.values()) {
    totalDetailFlat += t.flat.length;
    totalDetailPolys += t.polys.length;
    for (let i = 0; i < t.polys.length; i++) {
      totalDetailRingFloats += t.polys[i].p.ring.length;
    }
  }

  const dtFlatGeom = new Float32Array(totalDetailFlat * 7);
  const dtFlatKind = new Uint16Array(totalDetailFlat);
  const dtFlatOrigIndex = new Uint32Array(totalDetailFlat);
  const dtPolyRingCoords = new Float32Array(totalDetailRingFloats);
  const dtPolyRingOffsets = new Uint32Array(totalDetailPolys + 1);
  const dtPolyHY = new Float32Array(totalDetailPolys * 2);
  const dtPolyKind = new Uint16Array(totalDetailPolys);
  const dtPolyOrigIndex = new Uint32Array(totalDetailPolys);
  const detailTileEntries: PackedDetailTileEntry[] = [];

  let dtFlatCursor = 0;
  let dtPolyCursor = 0;
  let dtRingCursor = 0;
  for (const t of detailTilesMap.values()) {
    const flatStart = dtFlatCursor;
    const flatCount = t.flat.length;
    for (let i = 0; i < flatCount; i++) {
      const e = t.flat[i];
      const b = e.b;
      const o7 = dtFlatCursor * 7;
      dtFlatGeom[o7] = b.x;
      dtFlatGeom[o7 + 1] = b.z;
      dtFlatGeom[o7 + 2] = b.w;
      dtFlatGeom[o7 + 3] = b.d;
      dtFlatGeom[o7 + 4] = b.angle;
      dtFlatGeom[o7 + 5] = b.h;
      dtFlatGeom[o7 + 6] = e.y;
      dtFlatKind[dtFlatCursor] = b.kind;
      dtFlatOrigIndex[dtFlatCursor] = e.origIndex ?? 0;
      dtFlatCursor++;
    }
    const polyStart = dtPolyCursor;
    const polyCount = t.polys.length;
    for (let i = 0; i < polyCount; i++) {
      const e = t.polys[i];
      const p = e.p;
      dtPolyRingOffsets[dtPolyCursor] = dtRingCursor;
      dtPolyRingCoords.set(p.ring, dtRingCursor);
      dtRingCursor += p.ring.length;
      const o2 = dtPolyCursor * 2;
      dtPolyHY[o2] = p.h;
      dtPolyHY[o2 + 1] = e.y;
      dtPolyKind[dtPolyCursor] = p.kind;
      dtPolyOrigIndex[dtPolyCursor] = e.origIndex;
      dtPolyCursor++;
    }
    detailTileEntries.push({
      x: t.x,
      y: t.y,
      z: t.z,
      isFallback: t.isFallback,
      flatStart,
      flatCount,
      polyStart,
      polyCount,
    });
  }
  dtPolyRingOffsets[dtPolyCursor] = dtRingCursor;
  reportProgress(0.35);

  // 4. Pack per-chunk instanced, extruded, far-LOD, and panorama overview buffers
  const isProtected = (b: BoxBuilding) => Boolean((b as WorkerBoxBuilding).dressed) || inCampus(b.x, b.z);
  const packedChunks: PackedCityChunk[] = [];
  const totalChunks = Math.max(1, chunks.size);
  let chunkDone = 0;

  for (const c of chunks.values()) {
    let overviewDistance: number | null = null;
    if (panoramaEye && !c.isFallback && (c.flat.length || c.pitched.length)) {
      const west = panoramaEye.x - c.x;
      const across = Math.abs(panoramaEye.z - c.z);
      const distance = Math.hypot(Math.max(0, west - VOXEL_CITY_CHUNK / 2), Math.max(0, across - VOXEL_CITY_CHUNK / 2));
      if (west > VOXEL_CITY_CHUNK / 2 && across < west * 1.25 && distance >= 850) {
        overviewDistance = distance;
      }
    }

    let flat: PackedInstancedBuffers | null = null;
    let poly: PackedExtrudedBuffers | null = null;
    let pitched: PackedInstancedBuffers | null = null;
    let overviewFlat: 'share' | PackedInstancedBuffers | null = null;
    let overviewPitched: 'share' | PackedInstancedBuffers | null = null;

    let centerX = c.x;
    let centerY = hf.height(c.x, c.z);
    let centerZ = c.z;

    if (c.flat.length) {
      flat = packInstanced(c.flat, false);
      centerX = (flat.bounds[0] + flat.bounds[3]) * 0.5;
      centerY = (flat.bounds[1] + flat.bounds[4]) * 0.5;
      centerZ = (flat.bounds[2] + flat.bounds[5]) * 0.5;
      if (overviewDistance !== null) {
        const compact = panoramaHouses(c.flat, isProtected);
        overviewFlat = compact.length === c.flat.length ? 'share' : packInstanced(compact, false);
      }
    }

    if (c.polys.length) {
      poly = packExtruded(c.polys);
      if (!flat) {
        if (poly.bounds) {
          centerX = (poly.bounds[0] + poly.bounds[3]) * 0.5;
          centerY = (poly.bounds[1] + poly.bounds[4]) * 0.5;
          centerZ = (poly.bounds[2] + poly.bounds[5]) * 0.5;
        } else {
          centerX = 0;
          centerY = 0;
          centerZ = 0;
        }
      }
    }

    if (c.pitched.length) {
      pitched = packInstanced(c.pitched, true);
      centerX = (pitched.bounds[0] + pitched.bounds[3]) * 0.5;
      centerY = (pitched.bounds[1] + pitched.bounds[4]) * 0.5;
      centerZ = (pitched.bounds[2] + pitched.bounds[5]) * 0.5;
      if (overviewDistance !== null) {
        const compact = panoramaHouses(c.pitched, isProtected);
        overviewPitched = compact.length === c.pitched.length ? 'share' : packInstanced(compact, true);
      }
    }

    reportProgress(0.35 + 0.65 * ((chunkDone + 0.5) / totalChunks));

    const { compactBoxes, complexPolys } = c.polys.length
      ? splitPolysForFarLodFast(c.polys)
      : { compactBoxes: [], complexPolys: [] };
    const farHouses: PlacedHouse[] = [];
    if (c.flat.length) {
      const mergedFlat = mergeFarBlockHousesFast(c.flat, isProtected);
      for (let i = 0; i < mergedFlat.length; i++) farHouses.push(mergedFlat[i]);
    }
    if (c.pitched.length) {
      const mergedPitched = mergeFarBlockHousesFast(c.pitched, isProtected);
      for (let i = 0; i < mergedPitched.length; i++) farHouses.push(mergedPitched[i]);
    }
    for (let i = 0; i < compactBoxes.length; i++) farHouses.push(compactBoxes[i]);
    if (farHouses.length > 1) {
      // Order tallest / largest footprints first so mobile Tier 0/1 distance thinning keeps 100% of skyline towers.
      farHouses.sort((a, b) => (b.b.h * Math.max(b.b.w, b.b.d)) - (a.b.h * Math.max(a.b.w, a.b.d)));
    }

    const farBox = farHouses.length ? packInstanced(farHouses, true) : null;
    const farPoly = complexPolys.length ? packExtruded(complexPolys) : null;

    if (flat || poly || pitched || farBox || farPoly) {
      packedChunks.push({
        isFallback: c.isFallback,
        centerX,
        centerY,
        centerZ,
        flat,
        poly,
        pitched,
        farBox,
        farPoly,
        overviewBlock:
          overviewDistance !== null
            ? { distance: overviewDistance, flat: overviewFlat, pitched: overviewPitched }
            : null,
      });
    }

    chunkDone++;
    reportProgress(0.35 + 0.65 * (chunkDone / totalChunks));
  }

  reportProgress(1);

  return {
    chunks: packedChunks,
    detailStore: {
      tiles: detailTileEntries,
      flatGeom: dtFlatGeom,
      flatKind: dtFlatKind,
      flatOrigIndex: dtFlatOrigIndex,
      polyRingCoords: dtPolyRingCoords,
      polyRingOffsets: dtPolyRingOffsets,
      polyHY: dtPolyHY,
      polyKind: dtPolyKind,
      polyOrigIndex: dtPolyOrigIndex,
    },
    beaconPos: new Float32Array(beaconPos),
    beaconMeta: new Float32Array(beaconMeta),
  };
}
