import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import * as THREE from 'three';
import { decodeElevationGrid } from '../src/scripts/hero/data.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { STATION_CENTER } from '../src/scripts/hero/kyoto-station.ts';
import {
  buildVoxelDeferredLandmarksAsync,
  buildVoxelHeianTorii,
  buildVoxelKyotoTower,
  buildVoxelOpeningLandmarksAsync,
  loadVoxelStationFarAsync,
  transformRawVoxelMesh,
} from '../src/scripts/hero/voxel/voxel-landmarks.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  decodeVxb,
  decompressGzipBrowser,
  encodeVxb,
} from '../src/scripts/hero/voxel/vxm-codec.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');

function assertStrictCardinalNormals(normals, label) {
  assert.ok(normals.length >= 12 && normals.length % 3 === 0, `${label}: expected non-empty normals`);
  const scale = normals instanceof Int8Array ? 1 / 127 : 1;
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i] * scale;
    const ny = normals[i + 1] * scale;
    const nz = normals[i + 2] * scale;
    const ax = Math.abs(nx);
    const ay = Math.abs(ny);
    const az = Math.abs(nz);
    const isCardinal =
      (Math.abs(ax - 1) < 1e-5 && ay < 1e-5 && az < 1e-5) ||
      (ax < 1e-5 && Math.abs(ay - 1) < 1e-5 && az < 1e-5) ||
      (ax < 1e-5 && ay < 1e-5 && Math.abs(az - 1) < 1e-5);
    assert.ok(isCardinal, `${label}: non-cardinal normal (${nx}, ${ny}, ${nz}) at vertex ${i / 3}`);
  }
}

function assertNoSlopedNormals(normals, label) {
  assert.ok(normals.length >= 12 && normals.length % 3 === 0, `${label}: expected non-empty normals`);
  const scale = normals instanceof Int8Array ? 1 / 127 : 1;
  const lenTol = normals instanceof Int8Array ? 1e-2 : 1e-3;
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i] * scale;
    const ny = normals[i + 1] * scale;
    const nz = normals[i + 2] * scale;
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < lenTol, `${label}: non-unit normal length ${len}`);
    const ay = Math.abs(ny);
    assert.ok(ay < 1e-4 || Math.abs(ay - 1) < 1e-4, `${label}: sloped normal ny=${ny} at vertex ${i / 3}`);
  }
}

async function loadLocalGrid(gridMeta) {
  let bytes = new Uint8Array(readFileSync(resolve(KYOTO_DIR, gridMeta.file)));
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = new Uint8Array(gunzipSync(bytes));
  }
  const h = await decodeElevationGrid(bytes, gridMeta.nx, gridMeta.nz);
  return new Grid(gridMeta, h);
}

async function loadRealKyotoHeightfield({ includeArashiyama = false } = {}) {
  const terrainMeta = JSON.parse(readFileSync(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));
  const [far, near, ara] = await Promise.all([
    loadLocalGrid(terrainMeta.far),
    loadLocalGrid(terrainMeta.near),
    includeArashiyama && terrainMeta.arashiyama
      ? loadLocalGrid(terrainMeta.arashiyama.elevation)
      : Promise.resolve(undefined),
  ]);
  return new Heightfield(far, near, ara);
}

function disposeGroup(group) {
  const mats = new Set();
  for (const child of group.children) {
    if (child instanceof THREE.Mesh) {
      child.geometry.dispose();
      if (child.material) mats.add(child.material);
    }
  }
  for (const m of mats) m.dispose();
}

test('vxm-codec encodeVxb / decodeVxb round-trip fidelity (cardinal + rotated normals, colors, UV/AO/emit, indices, gzip)', async () => {
  const tower = buildVoxelKyotoTower(0.6);
  const rotatedTorii = transformRawVoxelMesh(
    buildVoxelHeianTorii(0.5),
    -7461.4,
    34.5,
    -1028.6,
    (-5.8 * Math.PI) / 180,
  );

  const bundleIn = {
    meta: {
      heightCheck: [
        { x: -16.2, z: 1779.8, y: 30.0 },
        { x: 2116.2, z: -994.7, y: 48.095 },
      ],
      positions: {
        kyotoTower: [-16.2, 30.0, 1779.8],
        rotatedTorii: [-7461.4, 34.5, -1028.6],
      },
      lights: [
        { x: -16.2, y: 46.0, z: 1799.8, radius: 55, color: [1.6, 0.92, 0.42], r0: 6 },
        { x: -7461.4, y: 40.5, z: -1028.6, radius: 48, color: [1.35, 0.78, 0.34], r0: 6 },
      ],
      meshNames: ['tower-cardinal', 'torii-rotated'],
    },
    meshes: [
      { name: 'tower-cardinal', raw: tower },
      { name: 'torii-rotated', raw: rotatedTorii },
    ],
  };

  const rawVxb = encodeVxb(bundleIn);
  assert.equal(String.fromCharCode(...rawVxb.subarray(0, 4)), 'VXB1');

  // Verify browser-safe gzip decompression & pass-through on already-unpacked bytes
  const gzVxb = new Uint8Array(gzipSync(rawVxb, { level: 9 }));
  assert.equal(gzVxb[0], 0x1f);
  assert.equal(gzVxb[1], 0x8b);
  const unpacked = await decompressGzipBrowser(gzVxb);
  assert.deepEqual(unpacked, rawVxb);
  const passthrough = await decompressGzipBrowser(rawVxb);
  assert.strictEqual(passthrough, rawVxb);

  // Also test unaligned Uint8Array slice (byteOffset % 4 !== 0)
  const unalignedBuf = new Uint8Array(rawVxb.byteLength + 1);
  unalignedBuf.set(rawVxb, 1);
  const decoded = decodeVxb(unalignedBuf.subarray(1));

  assert.deepEqual(decoded.meta, bundleIn.meta);
  assert.equal(decoded.meshes.length, 2);
  assert.equal(decoded.meshes[0].name, 'tower-cardinal');
  assert.equal(decoded.meshes[1].name, 'torii-rotated');

  // 1. Cardinal mesh (quad-packed path): bit-exact cardinal normals, exact UV, exact indices, alwaysLit + night emit
  const dTower = decoded.meshes[0].raw;
  assert.equal(dTower.voxelCount, tower.voxelCount);
  assert.equal(dTower.quadCount, tower.quadCount);
  assert.equal(dTower.triangleCount, tower.triangleCount);
  assertStrictCardinalNormals(dTower.normals, 'decoded cardinal tower');
  for (let i = 0; i < tower.indices.length; i++) assert.equal(dTower.indices[i], tower.indices[i]);
  for (let i = 0; i < tower.positions.length; i++) {
    assert.ok(Math.abs(dTower.positions[i] - tower.positions[i]) < 3e-3, `tower pos[${i}]`);
  }
  for (let i = 0; i < tower.colors.length; i++) {
    assert.ok(Math.abs(dTower.colors[i] - tower.colors[i]) < 1e-4, `tower col[${i}]`);
  }
  let sawAlwaysLit = false;
  let sawNightEmit = false;
  for (let i = 0; i < tower.voxels.length; i += 4) {
    assert.equal(dTower.voxels[i], tower.voxels[i], 'exact U');
    assert.equal(dTower.voxels[i + 1], tower.voxels[i + 1], 'exact V');
    assert.ok(Math.abs(dTower.voxels[i + 2] - tower.voxels[i + 2]) < 1e-4, 'AO');
    assert.ok(Math.abs(dTower.voxels[i + 3] - tower.voxels[i + 3]) < 2e-3, 'emit');
    if (dTower.voxels[i + 3] < -2.0) sawAlwaysLit = true;
    if (dTower.voxels[i + 3] > 0.5) sawNightEmit = true;
  }
  assert.ok(sawAlwaysLit, 'alwaysLit beacon preserved');
  assert.ok(sawNightEmit, 'night window emit preserved');

  // 2. Rotated mesh (Int8 normal vertex-level path): preserves non-cardinal unit horizontal normals
  const dTorii = decoded.meshes[1].raw;
  assert.equal(dTorii.voxelCount, rotatedTorii.voxelCount);
  assert.equal(dTorii.quadCount, rotatedTorii.quadCount);
  assertNoSlopedNormals(dTorii.normals, 'decoded rotated torii');
  let sawRotatedNormal = false;
  for (let i = 0; i < rotatedTorii.normals.length; i += 3) {
    const dx = Math.abs(dTorii.normals[i] - rotatedTorii.normals[i]);
    const dy = Math.abs(dTorii.normals[i + 1] - rotatedTorii.normals[i + 1]);
    const dz = Math.abs(dTorii.normals[i + 2] - rotatedTorii.normals[i + 2]);
    assert.ok(dx < 0.01 && dy < 0.01 && dz < 0.01, `rotated normal mismatch at ${i / 3}`);
    if (Math.abs(dTorii.normals[i]) > 0.05 && Math.abs(dTorii.normals[i + 2]) > 0.05) {
      sawRotatedNormal = true;
    }
  }
  assert.ok(sawRotatedNormal, 'rotated horizontal normals preserved cleanly');
  for (let i = 0; i < rotatedTorii.indices.length; i++) assert.equal(dTorii.indices[i], rotatedTorii.indices[i]);
  for (let i = 0; i < rotatedTorii.positions.length; i++) {
    assert.ok(Math.abs(dTorii.positions[i] - rotatedTorii.positions[i]) < 2e-3, `torii pos[${i}]`);
  }
  for (let i = 0; i < rotatedTorii.colors.length; i++) {
    assert.ok(Math.abs(dTorii.colors[i] - rotatedTorii.colors[i]) < 1e-4, `torii col[${i}]`);
  }
  for (let i = 0; i < rotatedTorii.voxels.length; i += 4) {
    assert.equal(dTorii.voxels[i], rotatedTorii.voxels[i]);
    assert.equal(dTorii.voxels[i + 1], rotatedTorii.voxels[i + 1]);
    assert.ok(Math.abs(dTorii.voxels[i + 2] - rotatedTorii.voxels[i + 2]) < 1e-4);
    assert.ok(Math.abs(dTorii.voxels[i + 3] - rotatedTorii.voxels[i + 3]) < 2e-3);
  }

  // 3. Rejects invalid magic / truncated payloads cleanly
  assert.throws(() => decodeVxb(new Uint8Array([0, 1, 2, 3])), /too short|bad magic/i);
  assert.throws(() => decodeVxb(new Uint8Array(32)), /bad magic/i);
});

test('real baked Kyoto .vxb.gz assets load quickly (< 600 ms) with full positions, lights, cardinal normals, and steady swap', async () => {
  const openPath = resolve(KYOTO_DIR, 'voxel-landmarks-opening.vxb.gz');
  const defPath = resolve(KYOTO_DIR, 'voxel-landmarks-deferred.vxb.gz');
  assert.ok(existsSync(openPath), 'public/kyoto/voxel-landmarks-opening.vxb.gz exists');
  assert.ok(existsSync(defPath), 'public/kyoto/voxel-landmarks-deferred.vxb.gz exists');

  const openSizeKb = statSync(openPath).size / 1024;
  const defSizeKb = statSync(defPath).size / 1024;
  assert.ok(openSizeKb > 50 && openSizeKb < 1024, `opening.vxb.gz should be compact, got ${openSizeKb.toFixed(1)} KB`);
  assert.ok(defSizeKb > 50 && defSizeKb < 1024, `deferred.vxb.gz should be compact, got ${defSizeKb.toFixed(1)} KB`);

  const hf = await loadRealKyotoHeightfield();
  const env = createEnv();
  const rig = new VoxelLightRig();

  // Pre-read raw gzip bytes from disk (testing DecompressionStream + decodeVxb + geometry build speed)
  const fileBytes = new Map([
    ['voxel-landmarks-opening.vxb.gz', new Uint8Array(readFileSync(openPath))],
    ['voxel-landmarks-deferred.vxb.gz', new Uint8Array(readFileSync(defPath))],
  ]);
  const calls = [];
  const loadBinary = async (file, priority) => {
    calls.push({ file, priority });
    const bytes = fileBytes.get(file);
    if (!bytes) throw new Error(`Missing test asset: ${file}`);
    return bytes;
  };

  env.uTime.value = 5.0;
  const t0 = performance.now();
  const opening = await buildVoxelOpeningLandmarksAsync(env, rig, hf, { loadBinary });
  const t1 = performance.now();
  const deferred = await buildVoxelDeferredLandmarksAsync(env, rig, hf, [], 5.0, { loadBinary });
  const t2 = performance.now();
  const totalMs = t2 - t0;

  assert.deepEqual(calls, [
    { file: 'voxel-landmarks-opening.vxb.gz', priority: 'high' },
    { file: 'voxel-landmarks-deferred.vxb.gz', priority: 'low' },
  ]);
  assert.ok(
    totalMs < 600,
    `Expected < 600 ms total baked decode + geometry build, got ${totalMs.toFixed(1)} ms (open=${(t1 - t0).toFixed(1)} ms, def=${(t2 - t1).toFixed(1)} ms)`,
  );

  // Opening landmark contract checks
  assert.ok(opening.mesh instanceof THREE.Group);
  assert.equal(opening.mesh.name, 'voxel-landmarks-opening');
  assert.ok(opening.mesh.children.length >= 4);
  for (const key of ['kyotoTower', 'heianTorii', 'goldenPavilion', 'kiyomizuHall']) {
    const pos = opening.positions[key];
    assert.ok(pos instanceof THREE.Vector3, `opening.positions.${key} should be Vector3`);
    assert.ok(Math.abs(pos.y - hf.height(pos.x, pos.z)) < 0.01, `${key} height matches DEM`);
  }
  assert.ok(opening.lights.length >= 10, `expected opening floodlights, got ${opening.lights.length}`);
  for (const child of opening.mesh.children) {
    assert.ok(child instanceof THREE.Mesh);
    assert.ok(child.geometry.getAttribute('aVoxel'));
    assert.ok(child.geometry.getAttribute('aColor'));
    assertStrictCardinalNormals(child.geometry.getAttribute('normal').array, child.name);
  }

  // Deferred landmark contract checks + fade/steady swap
  assert.ok(deferred.mesh instanceof THREE.Group);
  assert.equal(deferred.mesh.name, 'voxel-landmarks-deferred');
  assert.ok(deferred.mesh.children.length >= 4);
  for (const key of ['ninomaru-tozamurai', 'eastOteGate', 'southwestTurret', 'togetsukyo']) {
    const pos = deferred.positions[key];
    assert.ok(pos instanceof THREE.Vector3, `deferred.positions.${key} should be Vector3`);
    assert.ok(Math.abs(pos.y - hf.height(pos.x, pos.z)) < 0.01, `${key} height matches DEM`);
  }
  assert.ok(rig.lightCount > opening.lights.length, 'deferred landmarks registered VoxelPointLights');

  deferred.setFadeStart(5.0);
  const firstChild = deferred.mesh.children[0];
  const fadeMat = firstChild.material;
  assert.match(fadeMat.fragmentShader, /\bdiscard\s*;/, 'deferred landmark starts on fade mat');
  assert.equal(Object.prototype.hasOwnProperty.call(firstChild, 'onBeforeRender'), true);

  // Shadow depth pass must NOT prematurely clear fade swap
  env.uTime.value = 6.0;
  const dummyDepth = new THREE.MeshDepthMaterial();
  firstChild.onBeforeRender(null, null, null, firstChild.geometry, dummyDepth, null);
  assert.strictEqual(firstChild.material, fadeMat);
  dummyDepth.dispose();

  // Color pass after 0.46 s swaps to steady zero-discard mat sharing opening program cache key
  for (const child of deferred.mesh.children) {
    assertNoSlopedNormals(child.geometry.getAttribute('normal').array, child.name);
    child.onBeforeRender(null, null, null, child.geometry, fadeMat, null);
    assert.doesNotMatch(child.material.fragmentShader, /\bdiscard\s*;/);
    assert.equal(child.material.customProgramCacheKey(), 'voxel-std-static-opaque');
    assert.equal(Object.prototype.hasOwnProperty.call(child, 'onBeforeRender'), false);
  }

  disposeGroup(opening.mesh);
  disposeGroup(deferred.mesh);

  // Verify dynamic extraParts (e.g. Katsura station) + Arashiyama 10 m DEM vertical re-seating
  const hfAra = await loadRealKyotoHeightfield({ includeArashiyama: true });
  const extraBox = new THREE.BoxGeometry(8, 12, 6);
  extraBox.translate(-3500, 40, 2200);
  const rigAra = new VoxelLightRig();
  const tAra0 = performance.now();
  const deferredAra = await buildVoxelDeferredLandmarksAsync(
    env,
    rigAra,
    hfAra,
    [{ geo: extraBox, color: [0.4, 0.35, 0.3], glow: 0.2 }],
    -10,
    { loadBinary },
  );
  const tAraMs = performance.now() - tAra0;
  extraBox.dispose();

  assert.ok(tAraMs < 450, `deferred + extraParts + Arashiyama DEM should stay fast (<450 ms), got ${tAraMs.toFixed(1)} ms`);
  assert.ok(
    deferredAra.mesh.children.some((c) => c.name === 'voxel-landmarks-deferred-extra'),
    'extraParts voxelized and appended alongside baked deferred clusters',
  );
  const tp = deferredAra.positions.togetsukyo;
  assert.ok(
    Math.abs(tp.y - hfAra.height(tp.x, tp.z)) < 1e-3,
    `Togetsukyo re-seated to Arashiyama 10 m DEM (${hfAra.height(tp.x, tp.z).toFixed(2)} m), got ${tp.y.toFixed(2)} m`,
  );
  disposeGroup(deferredAra.mesh);
});

test('buildVoxelOpeningLandmarksAsync and buildVoxelDeferredLandmarksAsync fall back cleanly when heightCheck fails', async () => {
  const openBytes = new Uint8Array(readFileSync(resolve(KYOTO_DIR, 'voxel-landmarks-opening.vxb.gz')));
  const defBytes = new Uint8Array(readFileSync(resolve(KYOTO_DIR, 'voxel-landmarks-deferred.vxb.gz')));
  const loadBinary = async (file) => (file.includes('opening') ? openBytes : defBytes);

  const env = createEnv();
  const rig = new VoxelLightRig();
  const mockHf = { height: () => 35 };

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let opening;
  let deferred;
  try {
    opening = await buildVoxelOpeningLandmarksAsync(env, rig, mockHf, { loadBinary });
    deferred = await buildVoxelDeferredLandmarksAsync(env, rig, mockHf, [], -10, { loadBinary });
  } finally {
    console.warn = origWarn;
  }

  assert.equal(warnings.length, 2, 'expected console.warn on heightCheck mismatch for both opening and deferred');
  assert.ok(warnings[0].includes('falling back'), `unexpected opening warning: ${warnings[0]}`);
  assert.ok(warnings[1].includes('falling back'), `unexpected deferred warning: ${warnings[1]}`);

  // Procedural fallback seated landmarks onto mockHf (y === 35), NOT baked Kyoto DEM (y !== 35)
  assert.equal(opening.positions.kyotoTower.y, 35);
  assert.equal(opening.positions.kiyomizuHall.y, 35);
  assert.equal(deferred.positions['ninomaru-tozamurai'].y, 35);
  assert.equal(deferred.positions.togetsukyo.y, 35);
  assert.ok(opening.lights.length >= 6);
  assert.ok(rig.lightCount > opening.lights.length);

  disposeGroup(opening.mesh);
  disposeGroup(deferred.mesh);
});

test('baked voxel-kyoto-station-far.vxb.gz loads via loadVoxelStationFarAsync quickly (< 250 ms) with facade + atrium roles and heightCheck fallback', async () => {
  const stationPath = resolve(KYOTO_DIR, 'voxel-kyoto-station-far.vxb.gz');
  assert.ok(existsSync(stationPath), 'public/kyoto/voxel-kyoto-station-far.vxb.gz exists');

  const sizeKb = statSync(stationPath).size / 1024;
  assert.ok(sizeKb > 10 && sizeKb < 1024, `voxel-kyoto-station-far.vxb.gz should be compact, got ${sizeKb.toFixed(1)} KB`);

  const hf = await loadRealKyotoHeightfield();
  const env = createEnv();
  const rig = new VoxelLightRig();
  const stationY = hf.height(STATION_CENTER.x, STATION_CENTER.z);
  const station = new THREE.Vector3(STATION_CENTER.x, stationY, STATION_CENTER.z);

  const rawAsset = new Uint8Array(readFileSync(stationPath));
  const calls = [];
  const loadBinary = async (file, priority) => {
    calls.push({ file, priority });
    assert.equal(file, 'voxel-kyoto-station-far.vxb.gz');
    return rawAsset;
  };

  const t0 = performance.now();
  const baked = await loadVoxelStationFarAsync(env, rig, hf, station, loadBinary);
  const decodeMs = performance.now() - t0;

  assert.ok(baked, 'expected loadVoxelStationFarAsync to succeed on real Kyoto DEM');
  assert.deepEqual(calls, [{ file: 'voxel-kyoto-station-far.vxb.gz', priority: 'low' }]);
  assert.ok(decodeMs < 250, `Expected < 250 ms decode + geometry build for station-far, got ${decodeMs.toFixed(1)} ms`);

  assert.ok(baked.group instanceof THREE.Group);
  assert.equal(baked.group.name, 'voxel-kyoto-station-far');
  assert.ok(
    baked.group.children.length >= 2 && baked.group.children.length <= 3,
    `Expected 2-3 station meshes (facade + atrium [+ generic]), got ${baked.group.children.length}`,
  );

  const facadeMesh = baked.group.children.find((m) => m.name.endsWith('-facade'));
  const atriumMesh = baked.group.children.find((m) => m.name.endsWith('-atrium'));
  assert.ok(facadeMesh instanceof THREE.Mesh, 'expected -facade mesh');
  assert.ok(atriumMesh instanceof THREE.Mesh, 'expected -atrium mesh');

  assert.equal(facadeMesh.material.customProgramCacheKey(), 'voxel-station-facade');
  assert.equal(facadeMesh.layers.isEnabled(1), true, 'station facade casts shadows on SHADOW_LAYER');
  assert.equal(atriumMesh.material.customProgramCacheKey(), 'voxel-station-atrium');
  assert.equal(atriumMesh.material.transparent, true, 'station atrium glazing stays transparent');
  assert.equal(atriumMesh.layers.isEnabled(1), false, 'station atrium does not cast solid shadow');

  const bounds = new THREE.Box3();
  for (const child of baked.group.children) {
    assert.ok(child instanceof THREE.Mesh);
    assert.ok(child.geometry.getAttribute('aVoxel'), `${child.name} has aVoxel`);
    assert.ok(child.geometry.getAttribute('aColor'), `${child.name} has aColor`);
    assertStrictCardinalNormals(child.geometry.getAttribute('normal').array, child.name);
    child.geometry.computeBoundingBox();
    bounds.union(child.geometry.boundingBox);
  }
  const center = bounds.getCenter(new THREE.Vector3());
  assert.ok(
    Math.hypot(center.x - STATION_CENTER.x, center.z - STATION_CENTER.z) < 400,
    `Baked station center (${center.x.toFixed(1)}, ${center.z.toFixed(1)}) should sit at Kyoto Station`,
  );

  baked.dispose();

  // Mismatched DEM must trigger heightCheck warning and return null cleanly for glTF fallback
  const mockHf = { height: () => 999 };
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let fallbackResult;
  try {
    fallbackResult = await loadVoxelStationFarAsync(env, rig, mockHf, station, loadBinary);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(fallbackResult, null, 'expected null on heightCheck mismatch');
  assert.equal(warnings.length, 1, 'expected console.warn on heightCheck mismatch');
  assert.ok(warnings[0].includes('falling back'), `unexpected warning: ${warnings[0]}`);
});
