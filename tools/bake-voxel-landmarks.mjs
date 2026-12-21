#!/usr/bin/env node
/**
 * Offline Pre-baker for Static Kyoto Voxel Landmarks (`tools/bake-voxel-landmarks.mjs`).
 *
 * Loads Kyoto's static DEM (`public/kyoto/terrain.json`, `terrain-far.bin`, `terrain-near.bin`),
 * runs the exact procedural voxel landmark builders (`buildVoxelOpeningLandmarksAsync` and
 * `buildVoxelDeferredLandmarksAsync`), packs the resulting clustered meshes + positions + lights
 * + DEM heightCheck points into compact gzip-compressed `VXB1` bundles:
 *   - `public/kyoto/voxel-landmarks-opening.vxb.gz`
 *   - `public/kyoto/voxel-landmarks-deferred.vxb.gz`
 *   - `public/kyoto/voxel-kyoto-station-far.vxb.gz`
 *
 * Usage:
 *   node --experimental-strip-types tools/bake-voxel-landmarks.mjs
 */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import * as THREE from 'three';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { BYODOIN_CENTER } from '../src/scripts/hero/byodoin.ts';
import { loadBuildings } from '../src/scripts/hero/buildings-data.ts';
import { decodeElevationGrid } from '../src/scripts/hero/data.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { INARI_BUILDINGS } from '../src/scripts/hero/fushimi-inari.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { plazaSurface, STATION_CENTER } from '../src/scripts/hero/kyoto-station.ts';
import {
  buildVoxelDeferredLandmarksAsync,
  buildVoxelOpeningLandmarksAsync,
  voxelizeParts,
  voxelizeThreeObject,
} from '../src/scripts/hero/voxel/voxel-landmarks.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { decodeVxb, decompressGzipBrowser, encodeVxb } from '../src/scripts/hero/voxel/vxm-codec.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');

class CapturingLightRig extends VoxelLightRig {
  captured = new Map();

  setSource(key, lights) {
    this.captured.set(
      key,
      lights.map((l) => ({
        x: l.x,
        y: l.y,
        z: l.z,
        radius: l.radius,
        color: [l.color[0], l.color[1], l.color[2]],
        r0: l.r0,
      })),
    );
    super.setSource(key, lights);
  }
}

async function loadKyotoGrid(gridMeta) {
  let bytes = new Uint8Array(await readFile(resolve(KYOTO_DIR, gridMeta.file)));
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = new Uint8Array(gunzipSync(bytes));
  }
  const h = await decodeElevationGrid(bytes, gridMeta.nx, gridMeta.nz);
  return new Grid(gridMeta, h);
}

async function loadKyotoHeightfield() {
  const terrainMeta = JSON.parse(await readFile(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));
  const [far, near] = await Promise.all([
    loadKyotoGrid(terrainMeta.far),
    loadKyotoGrid(terrainMeta.near),
  ]);
  return new Heightfield(far, near);
}

function installLocalKyotoFetch() {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const clean = rawUrl.split('?')[0];
    const rel = clean.replace(/^\/?kyoto\//, '').replace(/^\//, '');
    const filePath = resolve(KYOTO_DIR, rel);
    const data = await readFile(filePath);
    return new Response(data, { status: 200 });
  };
  return () => {
    globalThis.fetch = origFetch;
  };
}

async function loadKyotoBuildings() {
  const restoreFetch = installLocalKyotoFetch();
  try {
    return await loadBuildings();
  } finally {
    restoreFetch();
  }
}

function loadKatsuraStation() {
  const code = buildSync({
    entryPoints: [resolve(REPO_ROOT, 'src/scripts/hero/katsura-station.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const req = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', code)(
    (id) => (id === 'three' ? THREE : req(id)),
    mod,
    mod.exports,
  );
  return mod.exports.katsuraStation;
}

function meshToRawVoxelMesh(mesh) {
  const geo = mesh.geometry;
  const posAttr = geo.getAttribute('position');
  const nrmAttr = geo.getAttribute('normal');
  const colAttr = geo.getAttribute('aColor');
  const voxAttr = geo.getAttribute('aVoxel');
  const idxAttr = geo.getIndex();
  assert.ok(posAttr && nrmAttr && colAttr && voxAttr && idxAttr, `Missing voxel attributes on ${mesh.name}`);

  const positions =
    posAttr.array instanceof Float32Array ? posAttr.array : Float32Array.from(posAttr.array);
  const normals =
    nrmAttr.array instanceof Float32Array ? nrmAttr.array : Float32Array.from(nrmAttr.array);
  const colors =
    colAttr.array instanceof Float32Array ? colAttr.array : Float32Array.from(colAttr.array);
  const voxels =
    voxAttr.array instanceof Float32Array ? voxAttr.array : Float32Array.from(voxAttr.array);
  const indices =
    idxAttr.array instanceof Uint32Array ? idxAttr.array : Uint32Array.from(idxAttr.array);

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }

  const quadCount = Math.floor(indices.length / 6);
  const voxelCount =
    typeof mesh.userData?.voxelCount === 'number' && mesh.userData.voxelCount > 0
      ? mesh.userData.voxelCount
      : Math.max(1, quadCount);

  return {
    positions,
    normals,
    colors,
    voxels,
    indices,
    voxelCount,
    quadCount,
    triangleCount: Math.floor(indices.length / 3),
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

function serializePositions(positions) {
  const out = {};
  for (const [k, v] of Object.entries(positions)) {
    out[k] = [v.x, v.y, v.z];
  }
  return out;
}

function extractGroupMeshes(group) {
  const entries = [];
  for (const child of group.children) {
    if (!(child instanceof THREE.Mesh)) continue;
    entries.push({ name: child.name, raw: meshToRawVoxelMesh(child) });
  }
  return entries;
}

function disposeGroup(group) {
  const mats = new Set();
  group.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.geometry?.dispose();
      if (Array.isArray(child.material)) {
        for (const m of child.material) mats.add(m);
      } else if (child.material) {
        mats.add(child.material);
      }
    }
  });
  for (const m of mats) m.dispose();
}

/**
 * Strip embedded textures/images from a GLB buffer in memory so Three.js `GLTFLoader` parses
 * geometry + Meshopt + quantization + material names cleanly in Node without DOM/`ImageBitmap`,
 * while recording which materials originally had `baseColorTexture` (`uStationFlags.x`).
 */
function stripGlbTexturesForNode(glbBytes) {
  const dv = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  assert.equal(dv.getUint32(0, true), 0x46546c67, 'Invalid GLB magic');
  const jsonLen = dv.getUint32(12, true);
  assert.equal(dv.getUint32(16, true), 0x4e4f534a, 'Expected JSON chunk in GLB');
  const gltf = JSON.parse(Buffer.from(glbBytes.buffer, glbBytes.byteOffset + 20, jsonLen).toString('utf8'));
  const binChunk = glbBytes.subarray(20 + jsonLen);

  const hasTexByMatName = new Map();
  for (const mat of gltf.materials ?? []) {
    hasTexByMatName.set(mat.name, Boolean(mat.pbrMetallicRoughness?.baseColorTexture));
    if (mat.pbrMetallicRoughness?.baseColorTexture) {
      delete mat.pbrMetallicRoughness.baseColorTexture;
    }
  }
  delete gltf.textures;
  delete gltf.images;
  delete gltf.samplers;
  const dropExt = (ext) => ext !== 'EXT_texture_webp' && ext !== 'KHR_texture_transform';
  if (Array.isArray(gltf.extensionsUsed)) gltf.extensionsUsed = gltf.extensionsUsed.filter(dropExt);
  if (Array.isArray(gltf.extensionsRequired)) gltf.extensionsRequired = gltf.extensionsRequired.filter(dropExt);

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  if (pad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);

  const totalLen = 12 + 8 + jsonBuf.length + binChunk.byteLength;
  const out = new Uint8Array(totalLen);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, 0x46546c67, true);
  outDv.setUint32(4, 2, true);
  outDv.setUint32(8, totalLen, true);
  outDv.setUint32(12, jsonBuf.length, true);
  outDv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBuf, 20);
  out.set(binChunk, 20 + jsonBuf.length);
  return { arrayBuffer: out.buffer, hasTexByMatName };
}

async function bakeKyotoStationFar(env, hf) {
  const t0 = performance.now();
  const glbBytes = new Uint8Array(await readFile(resolve(KYOTO_DIR, 'kyoto-station-district-far.glb')));
  const { arrayBuffer, hasTexByMatName } = stripGlbTexturesForNode(glbBytes);

  await MeshoptDecoder.ready;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const { scene: group } = await loader.parseAsync(arrayBuffer, '');

  const stationY = hf.height(STATION_CENTER.x, STATION_CENTER.z);
  const station = new THREE.Vector3(STATION_CENTER.x, stationY, STATION_CENTER.z);
  const swappedMats = new Map();
  const sourceMats = new Set();

  group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const source = obj.material;
    let mat = swappedMats.get(source);
    if (!mat) {
      sourceMats.add(source);
      const hasPhoto = hasTexByMatName.get(source.name) ?? false;
      const glazing = source.name === 'Atrium glazing';
      const district = source.name.startsWith('District ');
      const envelope = source.name === 'KYcb0061_org.001' || district;
      const plaza = plazaSurface(source) || 0;
      mat = new THREE.ShaderMaterial({
        side: source.side,
        transparent: glazing,
        depthWrite: !glazing,
        uniforms: {
          uTint: { value: source.color.clone() },
          uGroundY: { value: stationY },
          uStationFlags: {
            value: new THREE.Vector4(hasPhoto ? 1 : 0, glazing ? 1 : 0, envelope ? 1 : 0, district ? 1 : 0),
          },
          uPlaza: { value: plaza },
        },
      });
      swappedMats.set(source, mat);
    }
    obj.material = mat;
  });
  for (const s of sourceMats) s.dispose();

  group.position.copy(station);
  const rig = new CapturingLightRig();
  const voxelGroup = voxelizeThreeObject(group, env, rig, 1.4, {
    maxDim: 192,
    chunkSpan: 140,
    name: 'voxel-kyoto-station-far',
  });
  const buildMs = performance.now() - t0;

  // Normalize mesh names strictly by shader role (`-facade`, `-atrium`, or base generic).
  const stationMeshes = [];
  for (const child of voxelGroup.children) {
    if (!(child instanceof THREE.Mesh)) continue;
    const key = typeof child.material?.customProgramCacheKey === 'function'
      ? child.material.customProgramCacheKey()
      : '';
    const roleName =
      key === 'voxel-station-facade' || child.name.endsWith('-facade')
        ? 'voxel-kyoto-station-far-facade'
        : key === 'voxel-station-atrium' || child.name.endsWith('-atrium')
          ? 'voxel-kyoto-station-far-atrium'
          : 'voxel-kyoto-station-far';
    stationMeshes.push({ name: roleName, raw: meshToRawVoxelMesh(child) });
  }
  assert.ok(stationMeshes.length >= 2 && stationMeshes.length <= 3, `Expected 2-3 station meshes, got ${stationMeshes.length}`);
  assert.ok(stationMeshes.some((m) => m.name.endsWith('-facade')), 'Expected station facade mesh');
  assert.ok(stationMeshes.some((m) => m.name.endsWith('-atrium')), 'Expected station atrium mesh');

  const stationBundle = {
    meta: {
      heightCheck: [{ x: STATION_CENTER.x, z: STATION_CENTER.z, y: stationY }],
      positions: { station: [STATION_CENTER.x, stationY, STATION_CENTER.z] },
      lights: [],
      meshNames: stationMeshes.map((m) => m.name),
    },
    meshes: stationMeshes,
  };

  await encodeWriteAndVerify(
    `station-far (voxelize ${buildMs.toFixed(0)} ms)`,
    resolve(KYOTO_DIR, 'voxel-kyoto-station-far.vxb.gz'),
    stationBundle,
  );
  disposeGroup(voxelGroup);
  disposeGroup(group);
}

async function encodeWriteAndVerify(label, outPath, bundle) {
  const rawBytes = encodeVxb(bundle);
  const gzBytes = new Uint8Array(gzipSync(rawBytes, { level: 9 }));
  await writeFile(outPath, gzBytes);

  // Self-verify round-trip using the browser-safe decoder path.
  const t0 = performance.now();
  const unpacked = await decompressGzipBrowser(gzBytes);
  const decoded = decodeVxb(unpacked);
  const decodeMs = performance.now() - t0;

  assert.equal(decoded.meshes.length, bundle.meshes.length, `${label}: mesh count mismatch`);
  assert.equal(decoded.meta.lights.length, bundle.meta.lights.length, `${label}: light count mismatch`);
  assert.equal(decoded.meta.heightCheck.length, bundle.meta.heightCheck.length, `${label}: heightCheck mismatch`);
  assert.deepEqual(Object.keys(decoded.meta.positions), Object.keys(bundle.meta.positions), `${label}: position keys mismatch`);

  let totalVerts = 0;
  let totalTris = 0;
  for (let i = 0; i < bundle.meshes.length; i++) {
    const src = bundle.meshes[i];
    const dst = decoded.meshes[i];
    assert.equal(dst.name, src.name, `${label}: mesh[${i}] name mismatch`);
    assert.equal(dst.raw.positions.length, src.raw.positions.length, `${label}: mesh[${i}] pos len`);
    assert.equal(dst.raw.normals.length, src.raw.normals.length, `${label}: mesh[${i}] nrm len`);
    assert.equal(dst.raw.colors.length, src.raw.colors.length, `${label}: mesh[${i}] col len`);
    assert.equal(dst.raw.voxels.length, src.raw.voxels.length, `${label}: mesh[${i}] vox len`);
    assert.equal(dst.raw.indices.length, src.raw.indices.length, `${label}: mesh[${i}] idx len`);
    totalVerts += dst.raw.positions.length / 3;
    totalTris += dst.raw.triangleCount;
  }

  console.log(
    `[bake-voxel-landmarks] ${label}: ${(gzBytes.byteLength / 1024).toFixed(1)} KB gz (${(rawBytes.byteLength / 1024).toFixed(1)} KB raw) | ` +
      `${decoded.meshes.length} meshes | ${totalVerts.toLocaleString()} verts | ${totalTris.toLocaleString()} tris | ` +
      `${decoded.meta.lights.length} lights | round-trip decode ${decodeMs.toFixed(1)} ms`,
  );
  return { gzBytes: gzBytes.byteLength, rawBytes: rawBytes.byteLength, totalVerts, totalTris, decodeMs };
}

async function main() {
  const tStart = performance.now();
  const hf = await loadKyotoHeightfield();
  const env = createEnv();

  // 1. Opening landmarks
  const openingRig = new CapturingLightRig();
  const tOpen0 = performance.now();
  const opening = await buildVoxelOpeningLandmarksAsync(env, openingRig, hf);
  const openBuildMs = performance.now() - tOpen0;
  const openingLights = openingRig.captured.get('landmarks') ?? opening.lights;
  const openingCheckKeys = ['kyotoTower', 'heianTorii', 'goldenPavilion', 'kiyomizuHall', 'toji'];
  const openingHeightCheck = openingCheckKeys.map((k) => {
    const p = opening.positions[k];
    assert.ok(p, `Missing opening heightCheck landmark ${k}`);
    return { x: p.x, z: p.z, y: hf.height(p.x, p.z) };
  });
  const openingMeshes = extractGroupMeshes(opening.mesh);
  const openingBundle = {
    meta: {
      heightCheck: openingHeightCheck,
      positions: serializePositions(opening.positions),
      lights: openingLights,
      meshNames: openingMeshes.map((m) => m.name),
    },
    meshes: openingMeshes,
  };
  await encodeWriteAndVerify(
    `opening (procedural ${openBuildMs.toFixed(0)} ms)`,
    resolve(KYOTO_DIR, 'voxel-landmarks-opening.vxb.gz'),
    openingBundle,
  );
  disposeGroup(opening.mesh);

  // 2. Deferred landmarks (including pre-baked Katsura Station under 'voxel-landmarks-deferred-extra')
  const deferredRig = new CapturingLightRig();
  const tDef0 = performance.now();
  const deferred = await buildVoxelDeferredLandmarksAsync(env, deferredRig, hf, [], -10);
  const buildings = await loadKyotoBuildings();
  const katsuraStation = loadKatsuraStation();
  const tKat0 = performance.now();
  const katsura = katsuraStation(buildings.polys, (x, z) => hf.height(x, z));
  assert.ok(katsura.complete, 'Expected all 4 surveyed Katsura Station footprints');
  assert.ok(katsura.parts.length > 0, 'Expected Katsura Station geometry parts');
  const katsuraRaw = voxelizeParts(katsura.parts, 0.65, { maxDim: 256, chunkSpan: 100 });
  for (const part of katsura.parts) part.geo.dispose();
  assert.ok(katsuraRaw.quadCount > 0, 'Expected non-empty voxelized Katsura Station mesh');
  const katsuraMs = performance.now() - tKat0;
  const defBuildMs = performance.now() - tDef0;
  const deferredLights = deferredRig.captured.get('landmarks-deferred') ?? [];
  // Sample static far/near DEM checkpoints (Togetsukyo adjusts dynamically if Arashiyama 10m DEM is attached).
  const inariRomon = INARI_BUILDINGS[0];
  const deferredCheckPoints = [
    deferred.positions['ninomaru-tozamurai'],
    deferred.positions.eastOteGate,
    deferred.positions.seiryoden,
    { x: BYODOIN_CENTER.x, z: BYODOIN_CENTER.z },
    { x: inariRomon.x, z: inariRomon.z },
    { x: -5148, z: 2687 },
  ];
  const deferredHeightCheck = deferredCheckPoints.map((p, idx) => {
    assert.ok(p, `Missing deferred heightCheck point #${idx}`);
    return { x: p.x, z: p.z, y: hf.height(p.x, p.z) };
  });
  const deferredMeshes = [
    ...extractGroupMeshes(deferred.mesh),
    { name: 'voxel-landmarks-deferred-extra', raw: katsuraRaw },
  ];
  const deferredBundle = {
    meta: {
      heightCheck: deferredHeightCheck,
      positions: serializePositions(deferred.positions),
      lights: deferredLights,
      meshNames: deferredMeshes.map((m) => m.name),
    },
    meshes: deferredMeshes,
  };
  await encodeWriteAndVerify(
    `deferred (procedural ${defBuildMs.toFixed(0)} ms, katsura ${katsuraMs.toFixed(0)} ms)`,
    resolve(KYOTO_DIR, 'voxel-landmarks-deferred.vxb.gz'),
    deferredBundle,
  );
  disposeGroup(deferred.mesh);

  // 3. Distant Kyoto Station (`kyoto-station-district-far.glb` -> `voxel-kyoto-station-far.vxb.gz`)
  await bakeKyotoStationFar(env, hf);

  console.log(`[bake-voxel-landmarks] done in ${((performance.now() - tStart) / 1000).toFixed(2)} s`);
}

await main();
