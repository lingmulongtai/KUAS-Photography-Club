/**
 * Browser-safe binary codec for pre-baked Kyoto voxel landmark bundles (`VXB1` / `VXM1`).
 *
 * Strictly zero Node-only imports so Vite bundles this cleanly for browser clients, while
 * Node 20+ offline bakers and unit tests can import the exact same encoder/decoder directly.
 */

import type { VoxelPointLight } from './voxel-shader.ts';
import type { RawVoxelMesh } from './voxel-types.ts';

const VXB_MAGIC0 = 0x56; // 'V'
const VXB_MAGIC1 = 0x58; // 'X'
const VXB_MAGIC2 = 0x42; // 'B'
const VXB_MAGIC3 = 0x31; // '1'
const VXB_VERSION = 1;
const VXB_HEADER_BYTES = 16;

const VXM_MAGIC0 = 0x56; // 'V'
const VXM_MAGIC1 = 0x58; // 'X'
const VXM_MAGIC2 = 0x4d; // 'M'
const VXM_MAGIC3 = 0x31; // '1'
const VXM_HEADER_BYTES = 48;
const VXM_FLAG_U32_INDICES = 1 << 0;
const VXM_FLAG_INT8_NORMALS = 1 << 1;
const VXM_FLAG_QUAD_PACKED = 1 << 2;
const EMIT_SCALE = 1024;
const INV_65535 = 1 / 65535;
const INV_EMIT_SCALE = 1 / EMIT_SCALE;

const CARDINAL_NORMALS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export interface VxbHeightCheck {
  x: number;
  z: number;
  y: number;
}

export interface VxbBundleMeta {
  heightCheck: VxbHeightCheck[];
  positions: Record<string, [number, number, number]>;
  lights: VoxelPointLight[];
  meshNames: string[];
}

export interface VxbMeshEntry {
  name: string;
  raw: RawVoxelMesh;
}

export interface VxbBundle {
  meta: VxbBundleMeta;
  meshes: VxbMeshEntry[];
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function exactCardinalCode(nx: number, ny: number, nz: number): number {
  if (nx === 1 && ny === 0 && nz === 0) return 0;
  if (nx === -1 && ny === 0 && nz === 0) return 1;
  if (nx === 0 && ny === 1 && nz === 0) return 2;
  if (nx === 0 && ny === -1 && nz === 0) return 3;
  if (nx === 0 && ny === 0 && nz === 1) return 4;
  if (nx === 0 && ny === 0 && nz === -1) return 5;
  return -1;
}

function measureMeshBounds(rawMesh: RawVoxelMesh, vertCount: number): [number, number, number, number, number, number] {
  if (vertCount === 0) {
    return [
      rawMesh.bounds?.min[0] ?? 0,
      rawMesh.bounds?.min[1] ?? 0,
      rawMesh.bounds?.min[2] ?? 0,
      rawMesh.bounds?.max[0] ?? 0,
      rawMesh.bounds?.max[1] ?? 0,
      rawMesh.bounds?.max[2] ?? 0,
    ];
  }
  const pos = rawMesh.positions;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertCount * 3; i += 3) {
    const x = pos[i];
    const y = pos[i + 1];
    const z = pos[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

/**
 * Attempt lossless planar per-quad encoding for standard axis-aligned voxel meshes (`meshVoxelGrid`).
 * Returns `null` if any quad is non-cardinal (e.g. Y-rotated), non-rectangular, has >4 AO levels,
 * or has UVs outside `[0..255]`, in which case `encodeVxmRaw` falls back to general vertex-level `VXM1`.
 */
function tryEncodeVxmQuadPacked(
  rawMesh: RawVoxelMesh,
  vertCount: number,
  idxCount: number,
  voxelCount: number,
  quadCount: number,
  bounds: readonly [number, number, number, number, number, number],
): Uint8Array | null {
  if (quadCount <= 0 || vertCount !== quadCount * 4 || idxCount !== quadCount * 6) return null;

  const fMinX = Math.fround(bounds[0]);
  const fMinY = Math.fround(bounds[1]);
  const fMinZ = Math.fround(bounds[2]);
  const fMaxX = Math.fround(bounds[3]);
  const fMaxY = Math.fround(bounds[4]);
  const fMaxZ = Math.fround(bounds[5]);
  const spanX = fMaxX - fMinX;
  const spanY = fMaxY - fMinY;
  const spanZ = fMaxZ - fMinZ;
  const invX = spanX > 1e-9 ? 65535 / spanX : 0;
  const invY = spanY > 1e-9 ? 65535 / spanY : 0;
  const invZ = spanZ > 1e-9 ? 65535 / spanZ : 0;

  const srcPos = rawMesh.positions;
  const srcNrm = rawMesh.normals;
  const srcCol = rawMesh.colors;
  const srcVox = rawMesh.voxels;
  const srcIdx = rawMesh.indices;

  const x0Arr = new Uint16Array(quadCount);
  const y0Arr = new Uint16Array(quadCount);
  const z0Arr = new Uint16Array(quadCount);
  const duArr = new Uint16Array(quadCount);
  const dvArr = new Uint16Array(quadCount);
  const matIdxTmp = new Uint16Array(quadCount);
  const u0Arr = new Uint8Array(quadCount);
  const v0Arr = new Uint8Array(quadCount);
  const wArr = new Uint8Array(quadCount);
  const hArr = new Uint8Array(quadCount);
  const aoPackedArr = new Uint8Array(quadCount);
  const nrmPatArr = new Uint8Array(quadCount);

  const matMap = new Map<string, number>();
  const matR: number[] = [];
  const matG: number[] = [];
  const matB: number[] = [];
  const matE: number[] = [];

  const aoMap = new Map<number, number>();
  const aoTable = new Uint16Array(4);

  const clampU16 = (v: number) => (v < 0 ? 0 : v > 65535 ? 65535 : v);
  const clampI16 = (v: number) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

  for (let q = 0; q < quadCount; q++) {
    const b = q * 4;
    const b3 = b * 3;
    const dirCode = exactCardinalCode(srcNrm[b3], srcNrm[b3 + 1], srcNrm[b3 + 2]);
    if (dirCode < 0) return null;
    for (let c = 1; c < 4; c++) {
      const o3 = (b + c) * 3;
      if (srcNrm[o3] !== srcNrm[b3] || srcNrm[o3 + 1] !== srcNrm[b3 + 1] || srcNrm[o3 + 2] !== srcNrm[b3 + 2]) {
        return null;
      }
    }

    const qx0 = clampU16(Math.round((srcPos[b3] - fMinX) * invX));
    const qy0 = clampU16(Math.round((srcPos[b3 + 1] - fMinY) * invY));
    const qz0 = clampU16(Math.round((srcPos[b3 + 2] - fMinZ) * invZ));
    const qx1 = clampU16(Math.round((srcPos[b3 + 3] - fMinX) * invX));
    const qy1 = clampU16(Math.round((srcPos[b3 + 4] - fMinY) * invY));
    const qz1 = clampU16(Math.round((srcPos[b3 + 5] - fMinZ) * invZ));
    const qx2 = clampU16(Math.round((srcPos[b3 + 6] - fMinX) * invX));
    const qy2 = clampU16(Math.round((srcPos[b3 + 7] - fMinY) * invY));
    const qz2 = clampU16(Math.round((srcPos[b3 + 8] - fMinZ) * invZ));
    const qx3 = clampU16(Math.round((srcPos[b3 + 9] - fMinX) * invX));
    const qy3 = clampU16(Math.round((srcPos[b3 + 10] - fMinY) * invY));
    const qz3 = clampU16(Math.round((srcPos[b3 + 11] - fMinZ) * invZ));

    let du = 0;
    let dv = 0;
    const axis = dirCode >>> 1; // 0: X (u=Y,v=Z), 1: Y (u=Z,v=X), 2: Z (u=X,v=Y)
    if (axis === 0) {
      if (
        qx1 !== qx0 || qx2 !== qx0 || qx3 !== qx0 ||
        qz1 !== qz0 || qy3 !== qy0 || qy2 !== qy1 || qz2 !== qz3 ||
        qy1 < qy0 || qz3 < qz0
      ) return null;
      du = qy1 - qy0;
      dv = qz3 - qz0;
    } else if (axis === 1) {
      if (
        qy1 !== qy0 || qy2 !== qy0 || qy3 !== qy0 ||
        qx1 !== qx0 || qz3 !== qz0 || qz2 !== qz1 || qx2 !== qx3 ||
        qz1 < qz0 || qx3 < qx0
      ) return null;
      du = qz1 - qz0;
      dv = qx3 - qx0;
    } else {
      if (
        qz1 !== qz0 || qz2 !== qz0 || qz3 !== qz0 ||
        qy1 !== qy0 || qx3 !== qx0 || qx2 !== qx1 || qy2 !== qy3 ||
        qx1 < qx0 || qy3 < qy0
      ) return null;
      du = qx1 - qx0;
      dv = qy3 - qy0;
    }

    const b4 = b * 4;
    const u0 = srcVox[b4];
    const v0 = srcVox[b4 + 1];
    const u1 = srcVox[b4 + 4];
    const v1 = srcVox[b4 + 5];
    const u2 = srcVox[b4 + 8];
    const v2 = srcVox[b4 + 9];
    const u3 = srcVox[b4 + 12];
    const v3 = srcVox[b4 + 13];
    const w = u1 - u0;
    const h = v3 - v0;
    if (
      !Number.isInteger(u0) || !Number.isInteger(v0) || !Number.isInteger(w) || !Number.isInteger(h) ||
      v1 !== v0 || u2 !== u0 + w || v2 !== v0 + h || u3 !== u0 ||
      u0 < 0 || u0 > 255 || v0 < 0 || v0 > 255 || w < 0 || w > 255 || h < 0 || h > 255
    ) {
      return null;
    }

    const r0 = clampU16(Math.round(srcCol[b3] * 65535));
    const g0 = clampU16(Math.round(srcCol[b3 + 1] * 65535));
    const bl0 = clampU16(Math.round(srcCol[b3 + 2] * 65535));
    const e0 = clampI16(Math.round(srcVox[b4 + 3] * EMIT_SCALE));
    for (let c = 1; c < 4; c++) {
      const o3 = (b + c) * 3;
      const o4 = (b + c) * 4;
      if (
        clampU16(Math.round(srcCol[o3] * 65535)) !== r0 ||
        clampU16(Math.round(srcCol[o3 + 1] * 65535)) !== g0 ||
        clampU16(Math.round(srcCol[o3 + 2] * 65535)) !== bl0 ||
        clampI16(Math.round(srcVox[o4 + 3] * EMIT_SCALE)) !== e0
      ) {
        return null;
      }
    }
    const matKey = `${r0},${g0},${bl0},${e0}`;
    let mi = matMap.get(matKey);
    if (mi === undefined) {
      mi = matR.length;
      if (mi > 65535) return null;
      matMap.set(matKey, mi);
      matR.push(r0);
      matG.push(g0);
      matB.push(bl0);
      matE.push(e0);
    }

    let aoPacked = 0;
    for (let c = 0; c < 4; c++) {
      const qa = clampU16(Math.round(srcVox[(b + c) * 4 + 2] * 65535));
      let ai = aoMap.get(qa);
      if (ai === undefined) {
        ai = aoMap.size;
        if (ai >= 4) return null;
        aoMap.set(qa, ai);
        aoTable[ai] = qa;
      }
      aoPacked |= ai << (c * 2);
    }

    const qi = q * 6;
    const i0 = srcIdx[qi];
    const i1 = srcIdx[qi + 1];
    const i2 = srcIdx[qi + 2];
    const i3 = srcIdx[qi + 3];
    const i4 = srcIdx[qi + 4];
    const i5 = srcIdx[qi + 5];
    let pat = -1;
    if (i0 === b && i1 === b + 1 && i2 === b + 2 && i3 === b && i4 === b + 2 && i5 === b + 3) pat = 0;
    else if (i0 === b + 1 && i1 === b + 2 && i2 === b + 3 && i3 === b + 1 && i4 === b + 3 && i5 === b) pat = 1;
    else if (i0 === b && i1 === b + 2 && i2 === b + 1 && i3 === b && i4 === b + 3 && i5 === b + 2) pat = 2;
    else if (i0 === b + 1 && i1 === b + 3 && i2 === b + 2 && i3 === b + 1 && i4 === b && i5 === b + 3) pat = 3;
    else return null;

    x0Arr[q] = qx0;
    y0Arr[q] = qy0;
    z0Arr[q] = qz0;
    duArr[q] = du;
    dvArr[q] = dv;
    matIdxTmp[q] = mi;
    u0Arr[q] = u0;
    v0Arr[q] = v0;
    wArr[q] = w;
    hArr[q] = h;
    aoPackedArr[q] = aoPacked;
    nrmPatArr[q] = dirCode | (pat << 3);
  }

  const matCount = matR.length;
  const aoCount = aoMap.size;
  const matU8 = matCount <= 256;
  const matTableBytes = matCount * 8;
  const matIdxBytes = quadCount * (matU8 ? 1 : 2);
  const totalBytes =
    VXM_HEADER_BYTES +
    4 + // mini header: matCount (u16), aoCount (u8), reserved (u8)
    8 + // aoTable (4 x u16)
    matTableBytes +
    quadCount * 2 * 5 + // x0, y0, z0, du, dv (u16 each)
    matIdxBytes +
    quadCount * 6; // u0, v0, w, h, aoPacked, nrmPat (u8 each)

  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dvOut = new DataView(buf);
  const flags = VXM_FLAG_QUAD_PACKED | (vertCount > 65535 ? VXM_FLAG_U32_INDICES : 0);

  u8[0] = VXM_MAGIC0;
  u8[1] = VXM_MAGIC1;
  u8[2] = VXM_MAGIC2;
  u8[3] = VXM_MAGIC3;
  dvOut.setUint32(4, vertCount, true);
  dvOut.setUint32(8, idxCount, true);
  dvOut.setUint32(12, voxelCount, true);
  dvOut.setUint32(16, quadCount, true);
  dvOut.setUint32(20, flags, true);
  dvOut.setFloat32(24, fMinX, true);
  dvOut.setFloat32(28, fMinY, true);
  dvOut.setFloat32(32, fMinZ, true);
  dvOut.setFloat32(36, fMaxX, true);
  dvOut.setFloat32(40, fMaxY, true);
  dvOut.setFloat32(44, fMaxZ, true);

  let off = VXM_HEADER_BYTES;
  dvOut.setUint16(off, matCount, true);
  u8[off + 2] = aoCount;
  u8[off + 3] = 0;
  off += 4;

  new Uint16Array(buf, off, 4).set(aoTable);
  off += 8;

  for (let m = 0; m < matCount; m++) {
    dvOut.setUint16(off, matR[m], true);
    dvOut.setUint16(off + 2, matG[m], true);
    dvOut.setUint16(off + 4, matB[m], true);
    dvOut.setInt16(off + 6, matE[m], true);
    off += 8;
  }

  new Uint16Array(buf, off, quadCount).set(x0Arr); off += quadCount * 2;
  new Uint16Array(buf, off, quadCount).set(y0Arr); off += quadCount * 2;
  new Uint16Array(buf, off, quadCount).set(z0Arr); off += quadCount * 2;
  new Uint16Array(buf, off, quadCount).set(duArr); off += quadCount * 2;
  new Uint16Array(buf, off, quadCount).set(dvArr); off += quadCount * 2;

  if (!matU8) {
    new Uint16Array(buf, off, quadCount).set(matIdxTmp);
    off += quadCount * 2;
  } else {
    const outMat = new Uint8Array(buf, off, quadCount);
    for (let q = 0; q < quadCount; q++) outMat[q] = matIdxTmp[q];
    off += quadCount;
  }

  new Uint8Array(buf, off, quadCount).set(u0Arr); off += quadCount;
  new Uint8Array(buf, off, quadCount).set(v0Arr); off += quadCount;
  new Uint8Array(buf, off, quadCount).set(wArr); off += quadCount;
  new Uint8Array(buf, off, quadCount).set(hArr); off += quadCount;
  new Uint8Array(buf, off, quadCount).set(aoPackedArr); off += quadCount;
  new Uint8Array(buf, off, quadCount).set(nrmPatArr);

  return u8;
}

/**
 * Encode a single `RawVoxelMesh` into uncompressed `VXM1` binary bytes.
 *
 * Uses ultra-compact lossless quad-packed layout (`VXM_FLAG_QUAD_PACKED`) for standard
 * axis-aligned voxel meshes (cutting `.vxb.gz` wire size ~7x and decode time ~5x), and
 * seamlessly falls back to vertex-level `VXM1` with `Int8Array(vertCount * 3)` normals
 * (`Math.round(n * 127)`) for arbitrary or Y-rotated voxel meshes.
 */
export function encodeVxmRaw(rawMesh: RawVoxelMesh): Uint8Array {
  const vertCount = Math.floor(rawMesh.positions.length / 3);
  const idxCount = rawMesh.indices.length;
  const voxelCount = rawMesh.voxelCount ?? 0;
  const quadCount = rawMesh.quadCount ?? Math.floor(idxCount / 6);
  const bounds = measureMeshBounds(rawMesh, vertCount);

  const quadPacked = tryEncodeVxmQuadPacked(rawMesh, vertCount, idxCount, voxelCount, quadCount, bounds);
  if (quadPacked) return quadPacked;

  const useU32Idx = vertCount > 65535;
  const flags = VXM_FLAG_INT8_NORMALS | (useU32Idx ? VXM_FLAG_U32_INDICES : 0);

  const posBytes = vertCount * 3 * 2;
  const nrmBytes = vertCount * 3;
  const nrmPad = (2 - (nrmBytes % 2)) % 2;
  const colBytes = vertCount * 3 * 2;
  const uvBytes = vertCount * 2 * 2;
  const aoBytes = vertCount * 2;
  const emitBytes = vertCount * 2;
  const idxAlignBase =
    VXM_HEADER_BYTES + posBytes + nrmBytes + nrmPad + colBytes + uvBytes + aoBytes + emitBytes;
  const idxPad = useU32Idx ? (4 - (idxAlignBase % 4)) % 4 : 0;
  const idxBytes = idxCount * (useU32Idx ? 4 : 2);
  const totalBytes = idxAlignBase + idxPad + idxBytes;

  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  u8[0] = VXM_MAGIC0;
  u8[1] = VXM_MAGIC1;
  u8[2] = VXM_MAGIC2;
  u8[3] = VXM_MAGIC3;
  dv.setUint32(4, vertCount, true);
  dv.setUint32(8, idxCount, true);
  dv.setUint32(12, voxelCount, true);
  dv.setUint32(16, quadCount, true);
  dv.setUint32(20, flags, true);
  dv.setFloat32(24, bounds[0], true);
  dv.setFloat32(28, bounds[1], true);
  dv.setFloat32(32, bounds[2], true);
  dv.setFloat32(36, bounds[3], true);
  dv.setFloat32(40, bounds[4], true);
  dv.setFloat32(44, bounds[5], true);

  const fMinX = dv.getFloat32(24, true);
  const fMinY = dv.getFloat32(28, true);
  const fMinZ = dv.getFloat32(32, true);
  const fMaxX = dv.getFloat32(36, true);
  const fMaxY = dv.getFloat32(40, true);
  const fMaxZ = dv.getFloat32(44, true);
  const spanX = fMaxX - fMinX;
  const spanY = fMaxY - fMinY;
  const spanZ = fMaxZ - fMinZ;
  const invX = spanX > 1e-9 ? 65535 / spanX : 0;
  const invY = spanY > 1e-9 ? 65535 / spanY : 0;
  const invZ = spanZ > 1e-9 ? 65535 / spanZ : 0;

  let off = VXM_HEADER_BYTES;
  const qPos = new Uint16Array(buf, off, vertCount * 3);
  off += posBytes;
  const srcPos = rawMesh.positions;
  for (let i = 0; i < vertCount; i++) {
    const o3 = i * 3;
    const qx = Math.round((srcPos[o3] - fMinX) * invX);
    const qy = Math.round((srcPos[o3 + 1] - fMinY) * invY);
    const qz = Math.round((srcPos[o3 + 2] - fMinZ) * invZ);
    qPos[o3] = qx < 0 ? 0 : qx > 65535 ? 65535 : qx;
    qPos[o3 + 1] = qy < 0 ? 0 : qy > 65535 ? 65535 : qy;
    qPos[o3 + 2] = qz < 0 ? 0 : qz > 65535 ? 65535 : qz;
  }

  const qNrm = new Int8Array(buf, off, vertCount * 3);
  off += nrmBytes + nrmPad;
  const srcNrm = rawMesh.normals;
  for (let i = 0; i < vertCount * 3; i++) {
    const q = Math.round(srcNrm[i] * 127);
    qNrm[i] = q < -127 ? -127 : q > 127 ? 127 : q;
  }

  const qCol = new Uint16Array(buf, off, vertCount * 3);
  off += colBytes;
  const srcCol = rawMesh.colors;
  for (let i = 0; i < vertCount * 3; i++) {
    const q = Math.round(srcCol[i] * 65535);
    qCol[i] = q < 0 ? 0 : q > 65535 ? 65535 : q;
  }

  const qUv = new Int16Array(buf, off, vertCount * 2);
  off += uvBytes;
  const qAo = new Uint16Array(buf, off, vertCount);
  off += aoBytes;
  const qEmit = new Int16Array(buf, off, vertCount);
  off += emitBytes + idxPad;

  const srcVox = rawMesh.voxels;
  for (let i = 0; i < vertCount; i++) {
    const o4 = i * 4;
    const qu = Math.round(srcVox[o4]);
    const qv = Math.round(srcVox[o4 + 1]);
    const qa = Math.round(srcVox[o4 + 2] * 65535);
    const qe = Math.round(srcVox[o4 + 3] * EMIT_SCALE);
    qUv[i * 2] = qu < -32768 ? -32768 : qu > 32767 ? 32767 : qu;
    qUv[i * 2 + 1] = qv < -32768 ? -32768 : qv > 32767 ? 32767 : qv;
    qAo[i] = qa < 0 ? 0 : qa > 65535 ? 65535 : qa;
    qEmit[i] = qe < -32768 ? -32768 : qe > 32767 ? 32767 : qe;
  }

  if (useU32Idx) {
    new Uint32Array(buf, off, idxCount).set(rawMesh.indices);
  } else {
    const qIdx = new Uint16Array(buf, off, idxCount);
    const srcIdx = rawMesh.indices;
    for (let i = 0; i < idxCount; i++) qIdx[i] = srcIdx[i];
  }

  return u8;
}

function decodeVxmQuadPacked(
  buf: ArrayBufferLike,
  baseOff: number,
  byteLength: number,
  dv: DataView,
  vertCount: number,
  idxCount: number,
  voxelCount: number,
  quadCount: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): RawVoxelMesh {
  if (vertCount !== quadCount * 4 || idxCount !== quadCount * 6) {
    throw new Error('Invalid quad-packed VXM1 payload: vertex/index count mismatch');
  }
  if (byteLength < VXM_HEADER_BYTES + 12) {
    throw new Error('Invalid quad-packed VXM1 payload: truncated table header');
  }

  let rel = VXM_HEADER_BYTES;
  const matCount = dv.getUint16(rel, true);
  rel += 4;

  const aoLut = new Float32Array(4);
  for (let i = 0; i < 4; i++) {
    aoLut[i] = dv.getUint16(rel + i * 2, true) * INV_65535;
  }
  rel += 8;

  const matU8 = matCount <= 256;
  const matTableBytes = matCount * 8;
  const matIdxBytes = quadCount * (matU8 ? 1 : 2);
  const expectedBytes = rel + matTableBytes + quadCount * 10 + matIdxBytes + quadCount * 6;
  if (byteLength < expectedBytes) {
    throw new Error('Invalid quad-packed VXM1 payload: truncated quad buffers');
  }

  const matR = new Float32Array(matCount);
  const matG = new Float32Array(matCount);
  const matB = new Float32Array(matCount);
  const matE = new Float32Array(matCount);
  for (let m = 0; m < matCount; m++) {
    matR[m] = dv.getUint16(rel, true) * INV_65535;
    matG[m] = dv.getUint16(rel + 2, true) * INV_65535;
    matB[m] = dv.getUint16(rel + 4, true) * INV_65535;
    matE[m] = dv.getInt16(rel + 6, true) * INV_EMIT_SCALE;
    rel += 8;
  }

  let off = baseOff + rel;
  const x0Arr = new Uint16Array(buf, off, quadCount); off += quadCount * 2;
  const y0Arr = new Uint16Array(buf, off, quadCount); off += quadCount * 2;
  const z0Arr = new Uint16Array(buf, off, quadCount); off += quadCount * 2;
  const duArr = new Uint16Array(buf, off, quadCount); off += quadCount * 2;
  const dvArr = new Uint16Array(buf, off, quadCount); off += quadCount * 2;
  const matIdxArr = matU8
    ? new Uint8Array(buf, off, quadCount)
    : new Uint16Array(buf, off, quadCount);
  off += matIdxBytes;
  const u0Arr = new Uint8Array(buf, off, quadCount); off += quadCount;
  const v0Arr = new Uint8Array(buf, off, quadCount); off += quadCount;
  const wArr = new Uint8Array(buf, off, quadCount); off += quadCount;
  const hArr = new Uint8Array(buf, off, quadCount); off += quadCount;
  const aoPackedArr = new Uint8Array(buf, off, quadCount); off += quadCount;
  const nrmPatArr = new Uint8Array(buf, off, quadCount);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const voxels = new Float32Array(vertCount * 4);
  const indices = new Uint32Array(idxCount);

  const scaleX = (maxX - minX) * INV_65535;
  const scaleY = (maxY - minY) * INV_65535;
  const scaleZ = (maxZ - minZ) * INV_65535;

  const ao0 = aoLut[0];
  const ao1 = aoLut[1];
  const ao2 = aoLut[2];
  const ao3 = aoLut[3];

  for (let q = 0; q < quadCount; q++) {
    const b = q * 4;
    const pOff = b * 3;
    const vOff = b * 4;
    const iOff = q * 6;

    const meta = nrmPatArr[q];
    const dirCode = meta & 7;
    const pat = meta >>> 3;

    const x0 = x0Arr[q];
    const y0 = y0Arr[q];
    const z0 = z0Arr[q];
    const px0 = minX + x0 * scaleX;
    const py0 = minY + y0 * scaleY;
    const pz0 = minZ + z0 * scaleZ;

    let nx = 0;
    let ny = 0;
    let nz = 0;
    if (dirCode <= 1) {
      // ±X face: u = Y, v = Z
      nx = dirCode === 0 ? 1 : -1;
      const py1 = minY + (y0 + duArr[q]) * scaleY;
      const pz1 = minZ + (z0 + dvArr[q]) * scaleZ;
      positions[pOff] = px0; positions[pOff + 1] = py0; positions[pOff + 2] = pz0;
      positions[pOff + 3] = px0; positions[pOff + 4] = py1; positions[pOff + 5] = pz0;
      positions[pOff + 6] = px0; positions[pOff + 7] = py1; positions[pOff + 8] = pz1;
      positions[pOff + 9] = px0; positions[pOff + 10] = py0; positions[pOff + 11] = pz1;
    } else if (dirCode <= 3) {
      // ±Y face: u = Z, v = X
      ny = dirCode === 2 ? 1 : -1;
      const pz1 = minZ + (z0 + duArr[q]) * scaleZ;
      const px1 = minX + (x0 + dvArr[q]) * scaleX;
      positions[pOff] = px0; positions[pOff + 1] = py0; positions[pOff + 2] = pz0;
      positions[pOff + 3] = px0; positions[pOff + 4] = py0; positions[pOff + 5] = pz1;
      positions[pOff + 6] = px1; positions[pOff + 7] = py0; positions[pOff + 8] = pz1;
      positions[pOff + 9] = px1; positions[pOff + 10] = py0; positions[pOff + 11] = pz0;
    } else {
      // ±Z face: u = X, v = Y
      nz = dirCode === 4 ? 1 : -1;
      const px1 = minX + (x0 + duArr[q]) * scaleX;
      const py1 = minY + (y0 + dvArr[q]) * scaleY;
      positions[pOff] = px0; positions[pOff + 1] = py0; positions[pOff + 2] = pz0;
      positions[pOff + 3] = px1; positions[pOff + 4] = py0; positions[pOff + 5] = pz0;
      positions[pOff + 6] = px1; positions[pOff + 7] = py1; positions[pOff + 8] = pz0;
      positions[pOff + 9] = px0; positions[pOff + 10] = py1; positions[pOff + 11] = pz0;
    }

    normals[pOff] = nx; normals[pOff + 1] = ny; normals[pOff + 2] = nz;
    normals[pOff + 3] = nx; normals[pOff + 4] = ny; normals[pOff + 5] = nz;
    normals[pOff + 6] = nx; normals[pOff + 7] = ny; normals[pOff + 8] = nz;
    normals[pOff + 9] = nx; normals[pOff + 10] = ny; normals[pOff + 11] = nz;

    const mi = matIdxArr[q];
    const r = matR[mi];
    const g = matG[mi];
    const bl = matB[mi];
    const em = matE[mi];
    colors[pOff] = r; colors[pOff + 1] = g; colors[pOff + 2] = bl;
    colors[pOff + 3] = r; colors[pOff + 4] = g; colors[pOff + 5] = bl;
    colors[pOff + 6] = r; colors[pOff + 7] = g; colors[pOff + 8] = bl;
    colors[pOff + 9] = r; colors[pOff + 10] = g; colors[pOff + 11] = bl;

    const u0 = u0Arr[q];
    const v0 = v0Arr[q];
    const u1 = u0 + wArr[q];
    const v1 = v0 + hArr[q];
    const aoP = aoPackedArr[q];
    const c0 = aoP & 3;
    const c1 = (aoP >>> 2) & 3;
    const c2 = (aoP >>> 4) & 3;
    const c3 = aoP >>> 6;

    voxels[vOff] = u0; voxels[vOff + 1] = v0;
    voxels[vOff + 2] = c0 === 0 ? ao0 : c0 === 1 ? ao1 : c0 === 2 ? ao2 : ao3;
    voxels[vOff + 3] = em;

    voxels[vOff + 4] = u1; voxels[vOff + 5] = v0;
    voxels[vOff + 6] = c1 === 0 ? ao0 : c1 === 1 ? ao1 : c1 === 2 ? ao2 : ao3;
    voxels[vOff + 7] = em;

    voxels[vOff + 8] = u1; voxels[vOff + 9] = v1;
    voxels[vOff + 10] = c2 === 0 ? ao0 : c2 === 1 ? ao1 : c2 === 2 ? ao2 : ao3;
    voxels[vOff + 11] = em;

    voxels[vOff + 12] = u0; voxels[vOff + 13] = v1;
    voxels[vOff + 14] = c3 === 0 ? ao0 : c3 === 1 ? ao1 : c3 === 2 ? ao2 : ao3;
    voxels[vOff + 15] = em;

    if (pat === 0) {
      indices[iOff] = b; indices[iOff + 1] = b + 1; indices[iOff + 2] = b + 2;
      indices[iOff + 3] = b; indices[iOff + 4] = b + 2; indices[iOff + 5] = b + 3;
    } else if (pat === 1) {
      indices[iOff] = b + 1; indices[iOff + 1] = b + 2; indices[iOff + 2] = b + 3;
      indices[iOff + 3] = b + 1; indices[iOff + 4] = b + 3; indices[iOff + 5] = b;
    } else if (pat === 2) {
      indices[iOff] = b; indices[iOff + 1] = b + 2; indices[iOff + 2] = b + 1;
      indices[iOff + 3] = b; indices[iOff + 4] = b + 3; indices[iOff + 5] = b + 2;
    } else {
      indices[iOff] = b + 1; indices[iOff + 1] = b + 3; indices[iOff + 2] = b + 2;
      indices[iOff + 3] = b + 1; indices[iOff + 4] = b; indices[iOff + 5] = b + 3;
    }
  }

  return {
    positions,
    normals,
    colors,
    voxels,
    indices,
    voxelCount,
    quadCount,
    triangleCount: quadCount * 2,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/**
 * Decode an uncompressed `VXM1` payload slice into a `RawVoxelMesh`.
 * Zero-copy over the input `ArrayBuffer` whenever `bytes.byteOffset` is 4-byte aligned.
 */
export function decodeVxmRaw(bytes: Uint8Array): RawVoxelMesh {
  if (bytes.byteLength < VXM_HEADER_BYTES) {
    throw new Error(`Invalid VXM1 payload: too short (${bytes.byteLength} bytes)`);
  }
  if (
    bytes[0] !== VXM_MAGIC0 ||
    bytes[1] !== VXM_MAGIC1 ||
    bytes[2] !== VXM_MAGIC2 ||
    bytes[3] !== VXM_MAGIC3
  ) {
    throw new Error('Invalid VXM1 payload: bad magic header');
  }

  let view = bytes;
  if ((bytes.byteOffset & 3) !== 0) {
    const aligned = new Uint8Array(bytes.byteLength);
    aligned.set(bytes);
    view = aligned;
  }

  const buf = view.buffer;
  const baseOff = view.byteOffset;
  const dv = new DataView(buf, baseOff, view.byteLength);

  const vertCount = dv.getUint32(4, true);
  const idxCount = dv.getUint32(8, true);
  const voxelCount = dv.getUint32(12, true);
  const quadCount = dv.getUint32(16, true);
  const flags = dv.getUint32(20, true);

  const minX = dv.getFloat32(24, true);
  const minY = dv.getFloat32(28, true);
  const minZ = dv.getFloat32(32, true);
  const maxX = dv.getFloat32(36, true);
  const maxY = dv.getFloat32(40, true);
  const maxZ = dv.getFloat32(44, true);

  if ((flags & VXM_FLAG_QUAD_PACKED) !== 0) {
    return decodeVxmQuadPacked(
      buf,
      baseOff,
      view.byteLength,
      dv,
      vertCount,
      idxCount,
      voxelCount,
      quadCount,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
    );
  }

  const useU32Idx = (flags & VXM_FLAG_U32_INDICES) !== 0;
  const useInt8Nrm = (flags & VXM_FLAG_INT8_NORMALS) !== 0;

  const posBytes = vertCount * 3 * 2;
  const nrmBytes = useInt8Nrm ? vertCount * 3 : vertCount;
  const nrmPad = (2 - (nrmBytes % 2)) % 2;
  const colBytes = vertCount * 3 * 2;
  const uvBytes = vertCount * 2 * 2;
  const aoBytes = vertCount * 2;
  const emitBytes = vertCount * 2;
  const idxAlignBase =
    VXM_HEADER_BYTES + posBytes + nrmBytes + nrmPad + colBytes + uvBytes + aoBytes + emitBytes;
  const idxPad = useU32Idx ? (4 - (idxAlignBase % 4)) % 4 : 0;
  const idxBytes = idxCount * (useU32Idx ? 4 : 2);
  if (view.byteLength < idxAlignBase + idxPad + idxBytes) {
    throw new Error('Invalid VXM1 payload: truncated buffers');
  }

  let off = baseOff + VXM_HEADER_BYTES;
  const qPos = new Uint16Array(buf, off, vertCount * 3);
  off += posBytes;

  const qNrmInt8 = useInt8Nrm ? new Int8Array(buf, off, vertCount * 3) : null;
  const qNrmCode = useInt8Nrm ? null : new Uint8Array(buf, off, vertCount);
  off += nrmBytes + nrmPad;

  const qCol = new Uint16Array(buf, off, vertCount * 3);
  off += colBytes;
  const qUv = new Int16Array(buf, off, vertCount * 2);
  off += uvBytes;
  const qAo = new Uint16Array(buf, off, vertCount);
  off += aoBytes;
  const qEmit = new Int16Array(buf, off, vertCount);
  off += emitBytes + idxPad;

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const voxels = new Float32Array(vertCount * 4);
  const indices = new Uint32Array(idxCount);

  const scaleX = (maxX - minX) * INV_65535;
  const scaleY = (maxY - minY) * INV_65535;
  const scaleZ = (maxZ - minZ) * INV_65535;

  if (qNrmInt8) {
    for (let i = 0; i < vertCount; i++) {
      const o3 = i * 3;
      positions[o3] = minX + qPos[o3] * scaleX;
      positions[o3 + 1] = minY + qPos[o3 + 1] * scaleY;
      positions[o3 + 2] = minZ + qPos[o3 + 2] * scaleZ;

      const ix = qNrmInt8[o3];
      const iy = qNrmInt8[o3 + 1];
      const iz = qNrmInt8[o3 + 2];
      const ax = ix < 0 ? -ix : ix;
      const ay = iy < 0 ? -iy : iy;
      const az = iz < 0 ? -iz : iz;
      if (ax + ay + az === 127 && (ax === 127 || ay === 127 || az === 127)) {
        // Exact cardinal voxel face normal: zero float drift, zero Math.hypot cost.
        normals[o3] = ix === 127 ? 1 : ix === -127 ? -1 : 0;
        normals[o3 + 1] = iy === 127 ? 1 : iy === -127 ? -1 : 0;
        normals[o3 + 2] = iz === 127 ? 1 : iz === -127 ? -1 : 0;
      } else {
        const len = Math.hypot(ix, iy, iz);
        if (len > 0) {
          const inv = 1 / len;
          normals[o3] = ix * inv;
          normals[o3 + 1] = iy * inv;
          normals[o3 + 2] = iz * inv;
        } else {
          normals[o3] = 0;
          normals[o3 + 1] = 1;
          normals[o3 + 2] = 0;
        }
      }

      colors[o3] = qCol[o3] * INV_65535;
      colors[o3 + 1] = qCol[o3 + 1] * INV_65535;
      colors[o3 + 2] = qCol[o3 + 2] * INV_65535;

      const o4 = i * 4;
      const o2 = i * 2;
      voxels[o4] = qUv[o2];
      voxels[o4 + 1] = qUv[o2 + 1];
      voxels[o4 + 2] = qAo[i] * INV_65535;
      voxels[o4 + 3] = qEmit[i] * INV_EMIT_SCALE;
    }
  } else {
    const codes = qNrmCode!;
    for (let i = 0; i < vertCount; i++) {
      const o3 = i * 3;
      positions[o3] = minX + qPos[o3] * scaleX;
      positions[o3 + 1] = minY + qPos[o3 + 1] * scaleY;
      positions[o3 + 2] = minZ + qPos[o3 + 2] * scaleZ;

      const n = CARDINAL_NORMALS[codes[i]] ?? CARDINAL_NORMALS[2];
      normals[o3] = n[0];
      normals[o3 + 1] = n[1];
      normals[o3 + 2] = n[2];

      colors[o3] = qCol[o3] * INV_65535;
      colors[o3 + 1] = qCol[o3 + 1] * INV_65535;
      colors[o3 + 2] = qCol[o3 + 2] * INV_65535;

      const o4 = i * 4;
      const o2 = i * 2;
      voxels[o4] = qUv[o2];
      voxels[o4 + 1] = qUv[o2 + 1];
      voxels[o4 + 2] = qAo[i] * INV_65535;
      voxels[o4 + 3] = qEmit[i] * INV_EMIT_SCALE;
    }
  }

  if (useU32Idx) {
    indices.set(new Uint32Array(buf, off, idxCount));
  } else {
    indices.set(new Uint16Array(buf, off, idxCount));
  }

  return {
    positions,
    normals,
    colors,
    voxels,
    indices,
    voxelCount,
    quadCount,
    triangleCount: Math.floor(idxCount / 3),
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/**
 * Encode a multi-mesh voxel landmark bundle into uncompressed `VXB1` bytes.
 * Offline Node scripts typically gzip-compress the result at level 9 (`.vxb.gz`).
 */
export function encodeVxb(bundle: VxbBundle): Uint8Array {
  const meshCount = bundle.meshes.length;
  const metaOut: VxbBundleMeta = {
    heightCheck: bundle.meta.heightCheck,
    positions: bundle.meta.positions,
    lights: bundle.meta.lights,
    meshNames: bundle.meshes.map((m) => m.name),
  };
  const metaBytes = new TextEncoder().encode(JSON.stringify(metaOut));
  const metaPadded = align4(metaBytes.byteLength);

  const encodedMeshes: Uint8Array[] = new Array(meshCount);
  let totalBytes = VXB_HEADER_BYTES + metaPadded;
  for (let i = 0; i < meshCount; i++) {
    const chunk = encodeVxmRaw(bundle.meshes[i].raw);
    encodedMeshes[i] = chunk;
    totalBytes += 4 + align4(chunk.byteLength);
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = VXB_MAGIC0;
  out[1] = VXB_MAGIC1;
  out[2] = VXB_MAGIC2;
  out[3] = VXB_MAGIC3;
  dv.setUint32(4, VXB_VERSION, true);
  dv.setUint32(8, metaBytes.byteLength, true);
  dv.setUint32(12, meshCount, true);

  out.set(metaBytes, VXB_HEADER_BYTES);
  let off = VXB_HEADER_BYTES + metaPadded;
  for (let i = 0; i < meshCount; i++) {
    const chunk = encodedMeshes[i];
    dv.setUint32(off, chunk.byteLength, true);
    off += 4;
    out.set(chunk, off);
    off += align4(chunk.byteLength);
  }

  return out;
}

/**
 * Decompress gzip bytes using standard browser/Node 20+ `DecompressionStream('gzip')`.
 * Returns `bytes` unchanged if not gzip-prefixed (`0x1f 0x8b`), e.g. when already unpacked
 * by `loadBinary()` or HTTP `Content-Encoding: gzip`.
 */
export async function decompressGzipBrowser(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes;
  }
  if (
    typeof DecompressionStream !== 'function' ||
    typeof Blob !== 'function' ||
    typeof Response !== 'function'
  ) {
    throw new Error('DecompressionStream is unavailable in this environment');
  }
  const safe: Uint8Array<ArrayBuffer> =
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const stream = new Blob([safe]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decode an uncompressed `VXB1` bundle back into metadata and `RawVoxelMesh` entries.
 */
export function decodeVxb(rawBytes: Uint8Array): VxbBundle {
  if (rawBytes.byteLength < VXB_HEADER_BYTES) {
    throw new Error(`Invalid VXB1 payload: too short (${rawBytes.byteLength} bytes)`);
  }
  if (
    rawBytes[0] !== VXB_MAGIC0 ||
    rawBytes[1] !== VXB_MAGIC1 ||
    rawBytes[2] !== VXB_MAGIC2 ||
    rawBytes[3] !== VXB_MAGIC3
  ) {
    throw new Error('Invalid VXB1 payload: bad magic header');
  }

  let view = rawBytes;
  if ((rawBytes.byteOffset & 3) !== 0) {
    const aligned = new Uint8Array(rawBytes.byteLength);
    aligned.set(rawBytes);
    view = aligned;
  }

  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== VXB_VERSION) {
    throw new Error(`Unsupported VXB version: ${version}`);
  }
  const metaLen = dv.getUint32(8, true);
  const meshCount = dv.getUint32(12, true);
  const metaEnd = VXB_HEADER_BYTES + metaLen;
  if (metaEnd > view.byteLength) {
    throw new Error('Invalid VXB1 payload: truncated metadata');
  }

  const metaJson = new TextDecoder('utf-8').decode(view.subarray(VXB_HEADER_BYTES, metaEnd));
  const meta = JSON.parse(metaJson) as VxbBundleMeta;
  if (
    !meta ||
    !Array.isArray(meta.heightCheck) ||
    !meta.positions ||
    typeof meta.positions !== 'object' ||
    !Array.isArray(meta.lights) ||
    !Array.isArray(meta.meshNames)
  ) {
    throw new Error('Invalid VXB1 payload: malformed metadata');
  }

  let off = VXB_HEADER_BYTES + align4(metaLen);
  const meshes: VxbMeshEntry[] = new Array(meshCount);
  for (let i = 0; i < meshCount; i++) {
    if (off + 4 > view.byteLength) {
      throw new Error(`Invalid VXB1 payload: truncated mesh header at index ${i}`);
    }
    const byteLength = dv.getUint32(off, true);
    off += 4;
    if (off + byteLength > view.byteLength) {
      throw new Error(`Invalid VXB1 payload: truncated mesh body at index ${i}`);
    }
    const raw = decodeVxmRaw(view.subarray(off, off + byteLength));
    meshes[i] = {
      name: meta.meshNames[i] ?? `mesh-${i}`,
      raw,
    };
    off += align4(byteLength);
  }

  return { meta, meshes };
}
