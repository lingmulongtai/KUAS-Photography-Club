#!/usr/bin/env node
/**
 * Offline Triangle-Mesh-to-Voxel Pipeline (`tools/voxelize-landmarks.mjs`).
 *
 * Reads binary glTF 2.0 (`.glb`) files or JSON triangle definitions, conservatively voxelizes
 * every mesh at `--voxel-size` (default 0.6 m), hollows enclosed interiors, runs Greedy Meshing
 * with 4-neighbor vertex AO, and writes a compact gzip-compressed custom binary `.vxm.gz` file.
 *
 * Usage:
 *   node tools/voxelize-landmarks.mjs --input model.glb --output model.vxm.gz --voxel-size 0.6
 *   node tools/voxelize-landmarks.mjs --self-test
 */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { meshVoxelGrid, voxelizeTriangles } from '../src/scripts/hero/voxel/voxel-mesher.ts';

const VXM_MAGIC = [0x56, 0x58, 0x4d, 0x31]; // 'VXM1'
const VXM_HEADER_BYTES = 48;
const VXM_FLAG_U32_INDICES = 1 << 0;
const EMIT_SCALE = 1024;
const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a; // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942; // 'BIN\0'

const CARDINAL_NORMALS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

function encodeNormalCode(nx, ny, nz) {
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) return nx >= 0 ? 0 : 1;
  if (ay >= ax && ay >= az) return ny >= 0 ? 2 : 3;
  return nz >= 0 ? 4 : 5;
}

/**
 * Encode a `RawVoxelMesh` into compact binary `VXM1` format (gzip-compressed by default).
 *
 * Binary layout (little-endian, before gzip):
 * - Header (48 bytes):
 *   - [0..3]   magic `'VXM1'`
 *   - [4..7]   uint32 vertCount
 *   - [8..11]  uint32 idxCount
 *   - [12..15] uint32 voxelCount
 *   - [16..19] uint32 quadCount
 *   - [20..23] uint32 flags (bit 0: uint32 indices vs uint16 indices)
 *   - [24..47] 6 × float32 bounds `[minX, minY, minZ, maxX, maxY, maxZ]`
 * - Quantized payload buffers:
 *   - `positions`: Uint16Array(vertCount * 3) mapped linearly over `[min..max]`
 *   - `normals`:   Uint8Array(vertCount) cardinal normal index `0..5` (exact for voxel meshes)
 *   - `colors`:    Uint16Array(vertCount * 3) linear RGB `[0..1] -> [0..65535]`
 *   - `voxelUv`:   Int16Array(vertCount * 2) exact integer face-local `(u, v)` coordinates
 *   - `voxelAo`:   Uint16Array(vertCount) `[0..1] -> [0..65535]`
 *   - `voxelEmit`: Int16Array(vertCount) `signedEmit * 1024` (range `[-31.99..+31.99]`)
 *   - `indices`:   Uint16Array(idxCount) or Uint32Array(idxCount)
 */
export function encodeVxm(rawMesh, { compress = true } = {}) {
  const vertCount = Math.floor(rawMesh.positions.length / 3);
  const idxCount = rawMesh.indices.length;
  const voxelCount = rawMesh.voxelCount ?? 0;
  const quadCount = rawMesh.quadCount ?? Math.floor(idxCount / 6);
  const useU32Idx = vertCount > 65535;
  const flags = useU32Idx ? VXM_FLAG_U32_INDICES : 0;

  const min = rawMesh.bounds?.min ?? [0, 0, 0];
  const max = rawMesh.bounds?.max ?? [0, 0, 0];
  const spanX = max[0] - min[0];
  const spanY = max[1] - min[1];
  const spanZ = max[2] - min[2];

  const posBytes = vertCount * 3 * 2;
  const nrmBytes = vertCount;
  const nrmPad = (2 - (nrmBytes % 2)) % 2;
  const colBytes = vertCount * 3 * 2;
  const uvBytes = vertCount * 2 * 2;
  const aoBytes = vertCount * 2;
  const emitBytes = vertCount * 2;
  const idxAlignBase = VXM_HEADER_BYTES + posBytes + nrmBytes + nrmPad + colBytes + uvBytes + aoBytes + emitBytes;
  const idxPad = useU32Idx ? (4 - (idxAlignBase % 4)) % 4 : 0;
  const idxBytes = idxCount * (useU32Idx ? 4 : 2);
  const totalBytes = idxAlignBase + idxPad + idxBytes;

  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  u8[0] = VXM_MAGIC[0];
  u8[1] = VXM_MAGIC[1];
  u8[2] = VXM_MAGIC[2];
  u8[3] = VXM_MAGIC[3];
  dv.setUint32(4, vertCount, true);
  dv.setUint32(8, idxCount, true);
  dv.setUint32(12, voxelCount, true);
  dv.setUint32(16, quadCount, true);
  dv.setUint32(20, flags, true);
  dv.setFloat32(24, min[0], true);
  dv.setFloat32(28, min[1], true);
  dv.setFloat32(32, min[2], true);
  dv.setFloat32(36, max[0], true);
  dv.setFloat32(40, max[1], true);
  dv.setFloat32(44, max[2], true);

  let off = VXM_HEADER_BYTES;
  const qPos = new Uint16Array(buf, off, vertCount * 3);
  off += posBytes;
  const invX = spanX > 1e-9 ? 65535 / spanX : 0;
  const invY = spanY > 1e-9 ? 65535 / spanY : 0;
  const invZ = spanZ > 1e-9 ? 65535 / spanZ : 0;
  for (let i = 0; i < vertCount; i++) {
    const o3 = i * 3;
    qPos[o3] = Math.max(0, Math.min(65535, Math.round((rawMesh.positions[o3] - min[0]) * invX)));
    qPos[o3 + 1] = Math.max(0, Math.min(65535, Math.round((rawMesh.positions[o3 + 1] - min[1]) * invY)));
    qPos[o3 + 2] = Math.max(0, Math.min(65535, Math.round((rawMesh.positions[o3 + 2] - min[2]) * invZ)));
  }

  const qNrm = new Uint8Array(buf, off, vertCount);
  off += nrmBytes + nrmPad;
  for (let i = 0; i < vertCount; i++) {
    const o3 = i * 3;
    qNrm[i] = encodeNormalCode(rawMesh.normals[o3], rawMesh.normals[o3 + 1], rawMesh.normals[o3 + 2]);
  }

  const qCol = new Uint16Array(buf, off, vertCount * 3);
  off += colBytes;
  for (let i = 0; i < vertCount * 3; i++) {
    qCol[i] = Math.max(0, Math.min(65535, Math.round(rawMesh.colors[i] * 65535)));
  }

  const qUv = new Int16Array(buf, off, vertCount * 2);
  off += uvBytes;
  const qAo = new Uint16Array(buf, off, vertCount);
  off += aoBytes;
  const qEmit = new Int16Array(buf, off, vertCount);
  off += emitBytes + idxPad;

  for (let i = 0; i < vertCount; i++) {
    const o4 = i * 4;
    qUv[i * 2] = Math.max(-32768, Math.min(32767, Math.round(rawMesh.voxels[o4])));
    qUv[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(rawMesh.voxels[o4 + 1])));
    qAo[i] = Math.max(0, Math.min(65535, Math.round(rawMesh.voxels[o4 + 2] * 65535)));
    qEmit[i] = Math.max(-32768, Math.min(32767, Math.round(rawMesh.voxels[o4 + 3] * EMIT_SCALE)));
  }

  if (useU32Idx) {
    const qIdx = new Uint32Array(buf, off, idxCount);
    qIdx.set(rawMesh.indices);
  } else {
    const qIdx = new Uint16Array(buf, off, idxCount);
    for (let i = 0; i < idxCount; i++) qIdx[i] = rawMesh.indices[i];
  }

  return compress ? new Uint8Array(gzipSync(u8, { level: 9 })) : u8;
}

/**
 * Decode binary `VXM1` (or gzip-compressed `.vxm.gz`) bytes back into a `RawVoxelMesh`.
 */
export function decodeVxm(bytes) {
  let raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    raw = new Uint8Array(gunzipSync(raw));
  }
  if (raw.length < VXM_HEADER_BYTES) {
    throw new Error(`Invalid VXM payload: too short (${raw.length} bytes)`);
  }
  if (
    raw[0] !== VXM_MAGIC[0] ||
    raw[1] !== VXM_MAGIC[1] ||
    raw[2] !== VXM_MAGIC[2] ||
    raw[3] !== VXM_MAGIC[3]
  ) {
    throw new Error('Invalid VXM payload: missing VXM1 magic header');
  }

  // Copy to an aligned ArrayBuffer so typed array views work regardless of input byteOffset
  const aligned = new Uint8Array(raw.byteLength);
  aligned.set(raw);
  const buf = aligned.buffer;
  const dv = new DataView(buf);

  const vertCount = dv.getUint32(4, true);
  const idxCount = dv.getUint32(8, true);
  const voxelCount = dv.getUint32(12, true);
  const quadCount = dv.getUint32(16, true);
  const flags = dv.getUint32(20, true);
  const useU32Idx = (flags & VXM_FLAG_U32_INDICES) !== 0;

  const min = [dv.getFloat32(24, true), dv.getFloat32(28, true), dv.getFloat32(32, true)];
  const max = [dv.getFloat32(36, true), dv.getFloat32(40, true), dv.getFloat32(44, true)];
  const spanX = max[0] - min[0];
  const spanY = max[1] - min[1];
  const spanZ = max[2] - min[2];

  const posBytes = vertCount * 3 * 2;
  const nrmBytes = vertCount;
  const nrmPad = (2 - (nrmBytes % 2)) % 2;
  const colBytes = vertCount * 3 * 2;
  const uvBytes = vertCount * 2 * 2;
  const aoBytes = vertCount * 2;
  const emitBytes = vertCount * 2;
  const idxAlignBase = VXM_HEADER_BYTES + posBytes + nrmBytes + nrmPad + colBytes + uvBytes + aoBytes + emitBytes;
  const idxPad = useU32Idx ? (4 - (idxAlignBase % 4)) % 4 : 0;
  const idxBytes = idxCount * (useU32Idx ? 4 : 2);
  if (buf.byteLength < idxAlignBase + idxPad + idxBytes) {
    throw new Error('Invalid VXM payload: truncated buffers');
  }

  let off = VXM_HEADER_BYTES;
  const qPos = new Uint16Array(buf, off, vertCount * 3);
  off += posBytes;
  const qNrm = new Uint8Array(buf, off, vertCount);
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

  const scaleX = spanX / 65535;
  const scaleY = spanY / 65535;
  const scaleZ = spanZ / 65535;

  for (let i = 0; i < vertCount; i++) {
    const o3 = i * 3;
    positions[o3] = min[0] + qPos[o3] * scaleX;
    positions[o3 + 1] = min[1] + qPos[o3 + 1] * scaleY;
    positions[o3 + 2] = min[2] + qPos[o3 + 2] * scaleZ;

    const n = CARDINAL_NORMALS[qNrm[i]] ?? CARDINAL_NORMALS[2];
    normals[o3] = n[0];
    normals[o3 + 1] = n[1];
    normals[o3 + 2] = n[2];

    colors[o3] = qCol[o3] / 65535;
    colors[o3 + 1] = qCol[o3 + 1] / 65535;
    colors[o3 + 2] = qCol[o3 + 2] / 65535;

    const o4 = i * 4;
    voxels[o4] = qUv[i * 2];
    voxels[o4 + 1] = qUv[i * 2 + 1];
    voxels[o4 + 2] = qAo[i] / 65535;
    voxels[o4 + 3] = qEmit[i] / EMIT_SCALE;
  }

  if (useU32Idx) {
    indices.set(new Uint32Array(buf, off, idxCount));
  } else {
    const u16 = new Uint16Array(buf, off, idxCount);
    for (let i = 0; i < idxCount; i++) indices[i] = u16[i];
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
    bounds: { min, max },
  };
}

// ---------------------------------------------------------------------------
// Minimal standards-compliant GLB v2 (binary glTF 2.0) parser
// ---------------------------------------------------------------------------

function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Multiply(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function mat4FromNode(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return node.matrix.slice();
  }
  const t = node.translation ?? [0, 0, 0];
  const r = node.rotation ?? [0, 0, 0, 1];
  const s = node.scale ?? [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0],
    (xy + wz) * s[0],
    (xz - wy) * s[0],
    0,
    (xy - wz) * s[1],
    (1 - (xx + zz)) * s[1],
    (yz + wx) * s[1],
    0,
    (xz + wy) * s[2],
    (yz - wx) * s[2],
    (1 - (xx + yy)) * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

const ACCESSOR_TYPE_COMPONENTS = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function readAccessor(gltf, binChunk, accessorIndex) {
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc) throw new Error(`Missing glTF accessor ${accessorIndex}`);
  const compCount = ACCESSOR_TYPE_COMPONENTS[acc.type];
  if (!compCount) throw new Error(`Unsupported glTF accessor type ${acc.type}`);
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing glTF bufferView ${acc.bufferView}`);

  const compBytes =
    acc.componentType === 5120 || acc.componentType === 5121
      ? 1
      : acc.componentType === 5122 || acc.componentType === 5123
        ? 2
        : 4;
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compCount * compBytes;
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const out = new Float32Array(acc.count * compCount);
  const norm = Boolean(acc.normalized);

  for (let i = 0; i < acc.count; i++) {
    const elemOff = baseOffset + i * stride;
    for (let c = 0; c < compCount; c++) {
      const p = elemOff + c * compBytes;
      let val = 0;
      switch (acc.componentType) {
        case 5126: val = dv.getFloat32(p, true); break;
        case 5125: val = dv.getUint32(p, true); break;
        case 5123: val = norm ? dv.getUint16(p, true) / 65535 : dv.getUint16(p, true); break;
        case 5122: val = norm ? Math.max(-1, dv.getInt16(p, true) / 32767) : dv.getInt16(p, true); break;
        case 5121: val = norm ? dv.getUint8(p) / 255 : dv.getUint8(p); break;
        case 5120: val = norm ? Math.max(-1, dv.getInt8(p) / 127) : dv.getInt8(p); break;
        default: throw new Error(`Unsupported glTF componentType ${acc.componentType}`);
      }
      out[i * compCount + c] = val;
    }
  }
  return { data: out, count: acc.count, components: compCount };
}

function triangulatePrimitiveIndices(rawIndices, vertCount, mode) {
  const m = mode ?? 4;
  if (m === 4) {
    if (rawIndices) return Uint32Array.from(rawIndices);
    const seq = new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) seq[i] = i;
    return seq;
  }
  const srcLen = rawIndices ? rawIndices.length : vertCount;
  const at = (i) => (rawIndices ? rawIndices[i] : i);
  const out = [];
  if (m === 5) {
    // TRIANGLE_STRIP
    for (let i = 0; i + 2 < srcLen; i++) {
      if (i % 2 === 0) out.push(at(i), at(i + 1), at(i + 2));
      else out.push(at(i + 1), at(i), at(i + 2));
    }
  } else if (m === 6) {
    // TRIANGLE_FAN
    for (let i = 1; i + 1 < srcLen; i++) {
      out.push(at(0), at(i), at(i + 1));
    }
  }
  return Uint32Array.from(out);
}

/**
 * Parse a standard binary GLB v2 buffer into `VoxelTriangleInput[]` ready for `voxelizeTriangles()`.
 */
export function parseGlb(glbBytes) {
  const u8 = glbBytes instanceof Uint8Array ? glbBytes : new Uint8Array(glbBytes);
  if (u8.byteLength < 20) throw new Error('Invalid GLB: header shorter than 20 bytes');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error('Invalid GLB: bad magic header');
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error(`Unsupported GLB version ${version}`);

  let jsonChunk = null;
  let binChunk = new Uint8Array(0);
  let off = 12;
  while (off + 8 <= u8.byteLength) {
    const chunkLen = dv.getUint32(off, true);
    const chunkType = dv.getUint32(off + 4, true);
    off += 8;
    const slice = u8.subarray(off, off + chunkLen);
    if (chunkType === GLB_CHUNK_JSON) {
      jsonChunk = JSON.parse(new TextDecoder('utf-8').decode(slice));
    } else if (chunkType === GLB_CHUNK_BIN) {
      binChunk = slice;
    }
    off += chunkLen;
  }
  if (!jsonChunk) throw new Error('Invalid GLB: missing JSON chunk');

  const gltf = jsonChunk;
  const meshInstances = [];
  const nodes = gltf.nodes ?? [];

  function visitNode(nodeIdx, parentMat) {
    const node = nodes[nodeIdx];
    if (!node) return;
    const world = mat4Multiply(parentMat, mat4FromNode(node));
    if (node.mesh !== undefined) meshInstances.push({ meshIndex: node.mesh, matrix: world });
    if (Array.isArray(node.children)) {
      for (const child of node.children) visitNode(child, world);
    }
  }

  const scenes = gltf.scenes ?? [];
  const defaultScene = gltf.scene ?? 0;
  if (scenes[defaultScene]?.nodes?.length) {
    for (const rootIdx of scenes[defaultScene].nodes) visitNode(rootIdx, mat4Identity());
  } else if (nodes.length > 0) {
    const referenced = new Set();
    for (const n of nodes) for (const c of n.children ?? []) referenced.add(c);
    for (let i = 0; i < nodes.length; i++) {
      if (!referenced.has(i)) visitNode(i, mat4Identity());
    }
  } else {
    for (let i = 0; i < (gltf.meshes?.length ?? 0); i++) {
      meshInstances.push({ meshIndex: i, matrix: mat4Identity() });
    }
  }

  const inputs = [];
  for (const inst of meshInstances) {
    const mesh = gltf.meshes?.[inst.meshIndex];
    if (!mesh) continue;
    const m = inst.matrix;
    for (const prim of mesh.primitives ?? []) {
      if (prim.attributes?.POSITION === undefined) continue;
      const posAcc = readAccessor(gltf, binChunk, prim.attributes.POSITION);
      const positions = new Float32Array(posAcc.count * 3);
      for (let i = 0; i < posAcc.count; i++) {
        const x = posAcc.data[i * 3];
        const y = posAcc.data[i * 3 + 1];
        const z = posAcc.data[i * 3 + 2];
        positions[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
        positions[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        positions[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      }

      const rawIdx = prim.indices !== undefined ? readAccessor(gltf, binChunk, prim.indices).data : null;
      const indices = triangulatePrimitiveIndices(rawIdx, posAcc.count, prim.mode);
      if (indices.length < 3) continue;

      const mat = prim.material !== undefined ? gltf.materials?.[prim.material] : undefined;
      const baseFactor = mat?.pbrMetallicRoughness?.baseColorFactor ?? [0.65, 0.65, 0.65, 1];
      const emissiveFactor = mat?.emissiveFactor ?? [0, 0, 0];
      const emissiveStrength = mat?.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1.0;
      const maxEmit = Math.max(emissiveFactor[0] ?? 0, emissiveFactor[1] ?? 0, emissiveFactor[2] ?? 0);
      const emit = maxEmit * emissiveStrength;

      // If strongly emissive with dark baseColor, use normalized emissive hue as albedo so voxel shader blooms cleanly
      const useEmissiveTint = emit > 0.05 && baseFactor[0] + baseFactor[1] + baseFactor[2] < 0.15;
      const defaultColor = useEmissiveTint
        ? [emissiveFactor[0] / maxEmit, emissiveFactor[1] / maxEmit, emissiveFactor[2] / maxEmit]
        : [
            Math.max(0, Math.min(1, baseFactor[0])),
            Math.max(0, Math.min(1, baseFactor[1])),
            Math.max(0, Math.min(1, baseFactor[2])),
          ];

      let colors;
      if (prim.attributes.COLOR_0 !== undefined) {
        const colAcc = readAccessor(gltf, binChunk, prim.attributes.COLOR_0);
        colors = new Float32Array(posAcc.count * 3);
        for (let i = 0; i < posAcc.count; i++) {
          const src = i * colAcc.components;
          colors[i * 3] = Math.max(0, Math.min(1, colAcc.data[src] * defaultColor[0]));
          colors[i * 3 + 1] = Math.max(0, Math.min(1, colAcc.data[src + 1] * defaultColor[1]));
          colors[i * 3 + 2] = Math.max(0, Math.min(1, colAcc.data[src + 2] * defaultColor[2]));
        }
      }

      inputs.push({
        positions,
        indices,
        colors,
        defaultColor,
        defaultEmit: emit,
        alwaysLit: false,
      });
    }
  }
  return inputs;
}

/**
 * Parse a JSON geometry definition (`{ meshes: [...] }`, `{ parts: [...] }`, or single mesh object)
 * into `VoxelTriangleInput[]`.
 */
export function parseJsonGeometry(json) {
  const list = Array.isArray(json)
    ? json
    : Array.isArray(json?.meshes)
      ? json.meshes
      : Array.isArray(json?.parts)
        ? json.parts
        : [json];

  const inputs = [];
  for (const item of list) {
    if (!item?.positions || item.positions.length < 9) continue;
    inputs.push({
      positions: Float32Array.from(item.positions),
      indices: item.indices ? Uint32Array.from(item.indices) : undefined,
      colors: item.colors ? Float32Array.from(item.colors) : undefined,
      defaultColor: item.color ?? item.defaultColor ?? [0.55, 0.55, 0.55],
      emits: item.emits ? Float32Array.from(item.emits) : undefined,
      defaultEmit: item.emit ?? item.defaultEmit ?? 0,
      alwaysLit: Boolean(item.alwaysLit),
    });
  }
  return inputs;
}

/**
 * Voxelize triangle inputs, hollow enclosed interiors, and Greedy-Mesh into a `RawVoxelMesh`.
 */
export function voxelizeInputsToRawMesh(inputs, options = {}) {
  const voxelSize = options.voxelSize ?? 0.6;
  const maxDim = options.maxDim ?? 256;
  const hollow = options.hollow ?? true;
  const emitBottomAtZero = options.emitBottomAtZero ?? false;

  const { grid, palette, origin, voxelSize: actualSize } = voxelizeTriangles(inputs, {
    voxelSize,
    maxDim,
    hollow,
  });
  return meshVoxelGrid(grid, palette, {
    voxelSize: actualSize,
    origin,
    emitBottomAtZero,
    greedy: true,
  });
}

/**
 * End-to-end helper: parse a GLB buffer, voxelize it, greedy-mesh it, and optionally encode `.vxm.gz`.
 */
export function voxelizeGlbBuffer(glbBytes, options = {}) {
  const inputs = parseGlb(glbBytes);
  return voxelizeInputsToRawMesh(inputs, options);
}

/**
 * Build a minimal valid GLB v2 buffer in memory (used by `--self-test` and unit tests).
 */
export function buildSampleGlb() {
  // Unit box (2m × 3m × 2m) shifted by a node translation [1, 0, -1], warm emissive beacon on top
  const bodyPos = new Float32Array([
    // Front (+Z)
    -1, 0, 1, 1, 0, 1, 1, 3, 1, -1, 3, 1,
    // Back (-Z)
    1, 0, -1, -1, 0, -1, -1, 3, -1, 1, 3, -1,
    // Top (+Y)
    -1, 3, 1, 1, 3, 1, 1, 3, -1, -1, 3, -1,
    // Bottom (-Y)
    -1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1,
    // Right (+X)
    1, 0, 1, 1, 0, -1, 1, 3, -1, 1, 3, 1,
    // Left (-X)
    -1, 0, -1, -1, 0, 1, -1, 3, 1, -1, 3, -1,
  ]);
  const bodyIdx = new Uint16Array([
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
    12, 13, 14, 12, 14, 15,
    16, 17, 18, 16, 18, 19,
    20, 21, 22, 20, 22, 23,
  ]);
  const capPos = new Float32Array([
    -0.4, 3.0, 0.4, 0.4, 3.0, 0.4, 0.4, 3.8, 0.4, -0.4, 3.8, 0.4,
    0.4, 3.0, -0.4, -0.4, 3.0, -0.4, -0.4, 3.8, -0.4, 0.4, 3.8, -0.4,
    -0.4, 3.8, 0.4, 0.4, 3.8, 0.4, 0.4, 3.8, -0.4, -0.4, 3.8, -0.4,
  ]);
  const capIdx = new Uint16Array([
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
  ]);

  const parts = [
    new Uint8Array(bodyPos.buffer),
    new Uint8Array(bodyIdx.buffer),
    new Uint8Array(capPos.buffer),
    new Uint8Array(capIdx.buffer),
  ];
  const offsets = [];
  let binLen = 0;
  for (const p of parts) {
    const pad = (4 - (binLen % 4)) % 4;
    binLen += pad;
    offsets.push(binLen);
    binLen += p.byteLength;
  }
  const binPadded = binLen + ((4 - (binLen % 4)) % 4);
  const binBuf = new Uint8Array(binPadded);
  for (let i = 0; i < parts.length; i++) binBuf.set(parts[i], offsets[i]);

  const gltf = {
    asset: { version: '2.0', generator: 'voxelize-landmarks-self-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [1, 0, -1] }],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [0.58, 0.08, 0.03, 1.0] } },
      {
        pbrMetallicRoughness: { baseColorFactor: [0.05, 0.02, 0.01, 1.0] },
        emissiveFactor: [1.0, 0.5, 0.15],
        extensions: { KHR_materials_emissive_strength: { emissiveStrength: 1.8 } },
      },
    ],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0 }, indices: 1, material: 0 },
          { attributes: { POSITION: 2 }, indices: 3, material: 1 },
        ],
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: parts[0].byteLength },
      { buffer: 0, byteOffset: offsets[1], byteLength: parts[1].byteLength },
      { buffer: 0, byteOffset: offsets[2], byteLength: parts[2].byteLength },
      { buffer: 0, byteOffset: offsets[3], byteLength: parts[3].byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: 36, type: 'SCALAR' },
      { bufferView: 2, componentType: 5126, count: 12, type: 'VEC3' },
      { bufferView: 3, componentType: 5123, count: 18, type: 'SCALAR' },
    ],
    buffers: [{ byteLength: binBuf.byteLength }],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonChunkLen = jsonBytes.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binBuf.byteLength;

  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  dv.setUint32(12, jsonChunkLen, true);
  dv.setUint32(16, GLB_CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) out[20 + jsonBytes.byteLength + i] = 0x20;

  const binStart = 20 + jsonChunkLen;
  dv.setUint32(binStart, binBuf.byteLength, true);
  dv.setUint32(binStart + 4, GLB_CHUNK_BIN, true);
  out.set(binBuf, binStart + 8);
  return out;
}

/**
 * Verify GLB parsing, conservative voxelization, Greedy Meshing, and lossless VXM1 round-trip.
 */
export function runSelfTest() {
  const glb = buildSampleGlb();
  const raw = voxelizeGlbBuffer(glb, { voxelSize: 0.4, hollow: true });
  assert.ok(raw.quadCount > 0, 'expected non-empty voxel mesh from sample GLB');
  assert.equal(raw.triangleCount, raw.quadCount * 2);

  const encoded = encodeVxm(raw);
  const decoded = decodeVxm(encoded);

  assert.equal(decoded.positions.length, raw.positions.length);
  assert.equal(decoded.normals.length, raw.normals.length);
  assert.equal(decoded.colors.length, raw.colors.length);
  assert.equal(decoded.voxels.length, raw.voxels.length);
  assert.equal(decoded.indices.length, raw.indices.length);
  assert.equal(decoded.voxelCount, raw.voxelCount);
  assert.equal(decoded.quadCount, raw.quadCount);
  assert.equal(decoded.triangleCount, raw.triangleCount);

  for (let i = 0; i < raw.indices.length; i++) {
    assert.equal(decoded.indices[i], raw.indices[i]);
  }
  for (let i = 0; i < raw.normals.length; i++) {
    assert.equal(decoded.normals[i], raw.normals[i]);
  }
  for (let i = 0; i < raw.positions.length; i++) {
    assert.ok(Math.abs(decoded.positions[i] - raw.positions[i]) < 5e-4, `pos mismatch at ${i}`);
  }
  for (let i = 0; i < raw.colors.length; i++) {
    assert.ok(Math.abs(decoded.colors[i] - raw.colors[i]) < 1e-4, `color mismatch at ${i}`);
  }
  let sawEmit = false;
  for (let i = 0; i < raw.voxels.length; i += 4) {
    assert.equal(decoded.voxels[i], raw.voxels[i], 'exact voxel U mismatch');
    assert.equal(decoded.voxels[i + 1], raw.voxels[i + 1], 'exact voxel V mismatch');
    assert.ok(Math.abs(decoded.voxels[i + 2] - raw.voxels[i + 2]) < 1e-4, 'AO mismatch');
    assert.ok(Math.abs(decoded.voxels[i + 3] - raw.voxels[i + 3]) < 2e-3, 'emit mismatch');
    if (decoded.voxels[i + 3] > 0.5) sawEmit = true;
  }
  assert.ok(sawEmit, 'expected emissive top cap to survive GLB -> VXM1 round-trip');
  return {
    voxels: raw.voxelCount,
    quads: raw.quadCount,
    triangles: raw.triangleCount,
    vxmGzBytes: encoded.byteLength,
  };
}

function parseArgs(argv) {
  const args = {
    input: null,
    output: null,
    voxelSize: 0.6,
    maxDim: 256,
    hollow: true,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') args.selfTest = true;
    else if (a === '--input' || a === '-i') args.input = argv[++i];
    else if (a === '--output' || a === '-o') args.output = argv[++i];
    else if (a === '--voxel-size' || a === '-s') args.voxelSize = Number(argv[++i]);
    else if (a === '--max-dim') args.maxDim = Number(argv[++i]);
    else if (a === '--no-hollow') args.hollow = false;
    else if (!a.startsWith('-') && !args.input) args.input = a;
    else if (!a.startsWith('-') && !args.output) args.output = a;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    const stats = runSelfTest();
    console.log(
      `[voxelize-landmarks] self-test PASS: ${stats.voxels} voxels, ${stats.quads} quads (${stats.triangles} tris), ${stats.vxmGzBytes} bytes (.vxm.gz)`,
    );
    return;
  }
  if (!args.input) {
    console.error(
      'Usage: node tools/voxelize-landmarks.mjs --input <file.glb|file.json> [--output <out.vxm.gz>] [--voxel-size 0.6] [--self-test]',
    );
    process.exitCode = 1;
    return;
  }
  if (!(args.voxelSize > 0)) {
    throw new Error(`--voxel-size must be > 0 (got ${args.voxelSize})`);
  }

  const inPath = resolve(args.input);
  const outPath = resolve(args.output ?? `${inPath.replace(/\.(glb|json)$/i, '')}.vxm.gz`);
  const bytes = await readFile(inPath);
  const inputs = inPath.toLowerCase().endsWith('.json')
    ? parseJsonGeometry(JSON.parse(bytes.toString('utf8')))
    : parseGlb(bytes);

  const raw = voxelizeInputsToRawMesh(inputs, {
    voxelSize: args.voxelSize,
    maxDim: args.maxDim,
    hollow: args.hollow,
  });
  const encoded = encodeVxm(raw);
  await writeFile(outPath, encoded);
  console.log(
    `[voxelize-landmarks] wrote ${outPath} (${raw.voxelCount} voxels, ${raw.quadCount} quads, ${encoded.byteLength} bytes)`,
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error('[voxelize-landmarks] error:', err);
    process.exitCode = 1;
  });
}
