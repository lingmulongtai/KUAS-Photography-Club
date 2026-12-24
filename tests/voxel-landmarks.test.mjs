import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import { CM } from '../src/scripts/hero/campus-architecture.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { finishSteps } from '../src/scripts/hero/task-yield.ts';
import { voxelMeshToGeometry } from '../src/scripts/hero/voxel/voxel-mesher.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  buildVoxelCampusSteps,
  buildVoxelDeferredLandmarksAsync,
  buildVoxelHeianTorii,
  buildVoxelKinkakuji,
  buildVoxelKiyomizuHall,
  buildVoxelKyotoTower,
  buildVoxelOpeningLandmarksAsync,
  buildVoxelPagoda,
  voxelizeParts,
  voxelizeThreeObject,
} from '../src/scripts/hero/voxel/voxel-landmarks.ts';
import { buildVoxelSacredLocal, buildVoxelSacredLodSteps } from '../src/scripts/hero/voxel/voxel-sacred.ts';
import { SACRED } from '../src/scripts/kansai/sacred-models.ts';
import {
  buildSampleGlb,
  decodeVxm,
  encodeVxm,
  parseGlb,
  parseJsonGeometry,
  runSelfTest,
  voxelizeGlbBuffer,
  voxelizeInputsToRawMesh,
} from '../tools/voxelize-landmarks.mjs';

function assertStrictCardinalNormals(normals, label) {
  assert.ok(normals.length >= 12 && normals.length % 3 === 0, `${label}: expected non-empty normals`);
  const scale = normals instanceof Int8Array ? 1 / 127 : 1;
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i] * scale;
    const ny = normals[i + 1] * scale;
    const nz = normals[i + 2] * scale;
    assert.ok(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz), `${label}: finite normal`);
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

function assertValidRawVoxelMesh(raw, label) {
  assert.ok(raw.voxelCount > 0, `${label}: expected occupied voxels`);
  assert.ok(raw.quadCount > 0, `${label}: expected visible quads`);
  assert.equal(raw.triangleCount, raw.quadCount * 2, `${label}: triangleCount === quadCount * 2`);
  assert.equal(raw.indices.length, raw.triangleCount * 3, `${label}: index count matches triangles`);
  const vertCount = raw.positions.length / 3;
  assert.equal(raw.normals.length, vertCount * 3);
  assert.equal(raw.colors.length, vertCount * 3);
  assert.equal(raw.voxels.length, vertCount * 4);
  for (let i = 0; i < raw.positions.length; i++) {
    assert.ok(Number.isFinite(raw.positions[i]), `${label}: finite position at ${i}`);
  }
  for (let i = 0; i < raw.indices.length; i++) {
    assert.ok(raw.indices[i] < vertCount, `${label}: index out of range`);
  }
  assertStrictCardinalNormals(raw.normals, label);
}

test('tools/voxelize-landmarks.mjs encodeVxm / decodeVxm lossless round-trip and GLB/JSON parsing', () => {
  // 1. Built-in CLI self-test
  const stats = runSelfTest();
  assert.ok(stats.voxels > 0 && stats.quads > 0 && stats.vxmGzBytes > 0);

  // 2. Round-trip Kyoto Tower through VXM1 (both gzipped and raw)
  const tower = buildVoxelKyotoTower(0.6);
  const gzBytes = encodeVxm(tower, { compress: true });
  assert.equal(gzBytes[0], 0x1f);
  assert.equal(gzBytes[1], 0x8b);
  const rawBytes = encodeVxm(tower, { compress: false });
  assert.equal(String.fromCharCode(...rawBytes.subarray(0, 4)), 'VXM1');

  const decoded = decodeVxm(gzBytes);
  assert.equal(decoded.voxelCount, tower.voxelCount);
  assert.equal(decoded.quadCount, tower.quadCount);
  assert.equal(decoded.triangleCount, tower.triangleCount);
  assert.equal(decoded.indices.length, tower.indices.length);
  for (let i = 0; i < tower.indices.length; i++) assert.equal(decoded.indices[i], tower.indices[i]);
  assertStrictCardinalNormals(decoded.normals, 'decoded Kyoto Tower');

  let sawNegativeEmit = false;
  let sawPositiveEmit = false;
  for (let i = 0; i < tower.voxels.length; i += 4) {
    assert.equal(decoded.voxels[i], tower.voxels[i]);
    assert.equal(decoded.voxels[i + 1], tower.voxels[i + 1]);
    assert.ok(Math.abs(decoded.voxels[i + 2] - tower.voxels[i + 2]) < 1e-4);
    assert.ok(Math.abs(decoded.voxels[i + 3] - tower.voxels[i + 3]) < 2e-3);
    if (decoded.voxels[i + 3] < -1) sawNegativeEmit = true;
    if (decoded.voxels[i + 3] > 0.5) sawPositiveEmit = true;
  }
  assert.ok(sawNegativeEmit, 'alwaysLit beacon survives VXM1 round-trip');
  assert.ok(sawPositiveEmit, 'night window emit survives VXM1 round-trip');

  // 3. GLB & JSON geometry inputs
  const glb = buildSampleGlb();
  const glbInputs = parseGlb(glb);
  assert.equal(glbInputs.length, 2);
  const fromGlb = voxelizeGlbBuffer(glb, { voxelSize: 0.5 });
  assertValidRawVoxelMesh(fromGlb, 'sample GLB');

  const jsonInputs = parseJsonGeometry({
    meshes: [{ positions: [0, 0, 0, 3, 0, 0, 1.5, 2.5, 3], color: [0.4, 0.2, 0.1], emit: 0 }],
  });
  const fromJson = voxelizeInputsToRawMesh(jsonInputs, { voxelSize: 0.5, hollow: false });
  assertValidRawVoxelMesh(fromJson, 'sample JSON');
});

test('all 5 sculpted Kyoto hero landmarks have orthogonal normals, realistic dimensions, skirts and key features', () => {
  // 1. Kyoto Tower (131 m above ground + -3 m foundation skirt, centered spire, night windows + alwaysLit red beacon)
  const tower = buildVoxelKyotoTower(0.6);
  assertValidRawVoxelMesh(tower, 'Kyoto Tower');
  assert.ok(tower.bounds.min[1] <= -2.5, `Kyoto Tower should have -3 m foundation skirt, got minY=${tower.bounds.min[1]}`);
  assert.ok(tower.bounds.max[1] >= 129.5 && tower.bounds.max[1] <= 132.5, `Kyoto Tower summit expected ~131 m, got ${tower.bounds.max[1]}`);
  // Verify upper spire (>125 m) stays centered on x=0, z=0 with zero leaning jog
  let spireMinX = Infinity, spireMaxX = -Infinity, spireMinZ = Infinity, spireMaxZ = -Infinity;
  for (let i = 0; i < tower.positions.length; i += 3) {
    if (tower.positions[i + 1] > 126) {
      spireMinX = Math.min(spireMinX, tower.positions[i]);
      spireMaxX = Math.max(spireMaxX, tower.positions[i]);
      spireMinZ = Math.min(spireMinZ, tower.positions[i + 2]);
      spireMaxZ = Math.max(spireMaxZ, tower.positions[i + 2]);
    }
  }
  assert.ok(Math.abs((spireMinX + spireMaxX) * 0.5) < 0.05, 'Kyoto Tower spire must be centered in X');
  assert.ok(Math.abs((spireMinZ + spireMaxZ) * 0.5) < 0.05, 'Kyoto Tower spire must be centered in Z');
  let towerNightEmit = 0;
  let towerAlwaysLit = 0;
  for (let i = 0; i < tower.voxels.length; i += 4) {
    if (tower.voxels[i + 3] > 0.5) towerNightEmit++;
    if (tower.voxels[i + 3] < -2.0) towerAlwaysLit++;
  }
  assert.ok(towerNightEmit > 100, `expected glowing hotel/deck windows, got ${towerNightEmit}`);
  assert.ok(towerAlwaysLit >= 4, `expected alwaysLit aviation beacon, got ${towerAlwaysLit}`);

  // 2. Heian Shrine Great Torii (24 m height x 33.9 m kasagi + -3 m skirt, open flyable archway)
  const torii = buildVoxelHeianTorii(0.5);
  assertValidRawVoxelMesh(torii, 'Heian Torii');
  const toriiW = torii.bounds.max[0] - torii.bounds.min[0];
  assert.ok(toriiW >= 32.5 && toriiW <= 36.5, `Heian Torii width expected ~34 m, got ${toriiW}`);
  assert.ok(torii.bounds.min[1] <= -2.5, `Heian Torii should have -3 m ground skirt, got minY=${torii.bounds.min[1]}`);
  assert.ok(torii.bounds.max[1] >= 23 && torii.bounds.max[1] <= 26.5, `Heian Torii height expected ~24.5 m, got ${torii.bounds.max[1]}`);
  const toriiGeo = voxelMeshToGeometry(torii);
  const toriiMesh = new THREE.Mesh(toriiGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const archRay = new THREE.Raycaster(new THREE.Vector3(0, 8, -10), new THREE.Vector3(0, 0, 1), 0, 20);
  assert.equal(archRay.intersectObject(toriiMesh).length, 0, 'Heian Torii central archway must remain completely open');
  toriiGeo.dispose();

  // 3. Kinkaku-ji (Golden Pavilion + -2.5 m pond footing skirt)
  const kinkaku = buildVoxelKinkakuji(0.4);
  assertValidRawVoxelMesh(kinkaku, 'Kinkaku-ji');
  assert.ok(kinkaku.bounds.min[1] <= -2.0, `Kinkaku-ji should have -2.5 m pond skirt, got minY=${kinkaku.bounds.min[1]}`);
  assert.ok(kinkaku.bounds.max[1] >= 12.8 && kinkaku.bounds.max[1] <= 15.0, `Kinkaku-ji summit expected ~13.5-14.4 m, got ${kinkaku.bounds.max[1]}`);

  // 4. Five-Story Pagodas (Toji 54.8 m & Yasaka 46 m + -6 m hillside foundation skirt)
  const toji = buildVoxelPagoda({ storeys: 5, baseWidth: 9.5, topWidth: 6.6, height: 54.8, spireHeight: 12 });
  assertValidRawVoxelMesh(toji, 'Toji Pagoda');
  assert.ok(toji.bounds.min[1] <= -5.5, `Toji Pagoda should have -6 m skirt, got minY=${toji.bounds.min[1]}`);
  assert.ok(toji.bounds.max[1] >= 53.5 && toji.bounds.max[1] <= 56.5, `Toji summit expected ~54.8 m, got ${toji.bounds.max[1]}`);

  const yasaka = buildVoxelPagoda({ storeys: 5, baseWidth: 6.4, topWidth: 4.6, height: 46, spireHeight: 9.5 });
  assertValidRawVoxelMesh(yasaka, 'Yasaka Pagoda');
  assert.ok(yasaka.bounds.min[1] <= -5.5, `Yasaka Pagoda should have -6 m skirt, got minY=${yasaka.bounds.min[1]}`);
  assert.ok(yasaka.bounds.max[1] >= 44.5 && yasaka.bounds.max[1] <= 47.5, `Yasaka summit expected ~46 m, got ${yasaka.bounds.max[1]}`);

  // 5. Kiyomizu-dera Main Hall & Stage (-10 m cliff stilt skirt + open stilts + attached warm lanterns)
  const kiyomizu = buildVoxelKiyomizuHall(0.45);
  assertValidRawVoxelMesh(kiyomizu, 'Kiyomizu Hall');
  assert.ok(kiyomizu.bounds.min[1] <= -9.5, `Kiyomizu Hall should have -10 m cliff skirt, got minY=${kiyomizu.bounds.min[1]}`);
  assert.ok(kiyomizu.bounds.max[1] >= 24 && kiyomizu.bounds.max[1] <= 28.5, `Kiyomizu summit expected ~26 m, got ${kiyomizu.bounds.max[1]}`);
  let lanternVerts = 0;
  for (let i = 0; i < kiyomizu.voxels.length; i += 4) {
    if (kiyomizu.voxels[i + 3] > 1.5) lanternVerts++;
  }
  assert.ok(lanternVerts >= 16, `expected warm nocturnal lanterns on Kiyomizu, got ${lanternVerts}`);
});

test('voxelizeParts and voxelizeThreeObject eliminate all sloped/curved surfaces cleanly', () => {
  const cone = new THREE.ConeGeometry(4, 6, 16);
  cone.translate(0, 3, 0);
  const rawFromParts = voxelizeParts([{ geo: cone, color: [0.55, 0.12, 0.06], glow: 0.2 }], 0.5);
  cone.dispose();
  assertValidRawVoxelMesh(rawFromParts, 'voxelizeParts cone');

  const env = createEnv();
  const rig = new VoxelLightRig();
  const srcGroup = new THREE.Group();
  srcGroup.name = 'test-station';
  const cyl = new THREE.Mesh(
    new THREE.CylinderGeometry(2.5, 4, 10, 14),
    new THREE.MeshStandardMaterial({ color: new THREE.Color(0.3, 0.45, 0.65) }),
  );
  cyl.position.set(12, 5, -8);
  cyl.rotation.y = 0.4;
  srcGroup.add(cyl);

  const voxelGroup = voxelizeThreeObject(srcGroup, env, rig, 0.6);
  assert.equal(voxelGroup.children.length, 1);
  const vMesh = voxelGroup.children[0];
  assert.ok(vMesh instanceof THREE.Mesh);
  assertStrictCardinalNormals(vMesh.geometry.getAttribute('normal').array, 'voxelizeThreeObject cylinder');
  vMesh.geometry.dispose();
  vMesh.material.dispose();
  cyl.geometry.dispose();
  cyl.material.dispose();
});

test('opening landmarks, deferred landmarks, and campus voxel builders match drop-in contracts', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const mockHf = { height: () => 35 };

  const opening = await buildVoxelOpeningLandmarksAsync(env, rig, mockHf);
  assert.ok(opening.mesh instanceof THREE.Group);
  assert.ok(opening.mesh.children.length >= 1);
  assert.ok(opening.positions.kyotoTower instanceof THREE.Vector3);
  assert.ok(opening.positions.heianTorii instanceof THREE.Vector3);
  assert.ok(opening.positions.goldenPavilion instanceof THREE.Vector3);
  assert.ok(opening.positions.kiyomizuHall instanceof THREE.Vector3);
  assert.ok(opening.lights.length >= 6, 'expected landmark floodlights');
  assert.equal(rig.lightCount, opening.lights.length, 'lights registered in VoxelLightRig');
  for (const child of opening.mesh.children) {
    assert.ok(child instanceof THREE.Mesh);
    assert.ok(child.geometry.getAttribute('aVoxel'));
    assert.ok(child.geometry.getAttribute('aColor'));
    assertStrictCardinalNormals(child.geometry.getAttribute('normal').array, child.name);
    child.geometry.dispose();
  }

  // Deferred builder with a synthetic extraPart
  const extraBox = new THREE.BoxGeometry(8, 12, 6);
  extraBox.translate(200, 41, -150);
  const deferred = await buildVoxelDeferredLandmarksAsync(
    env,
    rig,
    mockHf,
    [{ geo: extraBox, color: [0.4, 0.35, 0.3], glow: 0.2 }],
    1.25,
  );
  extraBox.dispose();
  assert.ok(deferred.mesh instanceof THREE.Group);
  assert.ok(deferred.mesh.children.length >= 1);
  assert.ok(deferred.positions['ninomaru-tozamurai'] instanceof THREE.Vector3, 'Nijo Castle Ninomaru present');
  assert.ok(deferred.positions.eastOteGate instanceof THREE.Vector3, 'Nijo Castle Otemon present');
  assert.ok(deferred.positions.southwestTurret instanceof THREE.Vector3, 'Nijo Castle southwest turret present');
  assert.ok(rig.lightCount > opening.lights.length, 'deferred Kyoto compounds register warm VoxelPointLights');
  assert.equal(typeof deferred.setFadeStart, 'function');
  deferred.setFadeStart(4.5);
  for (const child of deferred.mesh.children) {
    assert.ok(child instanceof THREE.Mesh);
    assert.equal(child.material.uniforms.uFadeStart.value, 4.5);
    child.geometry.dispose();
  }

  // Campus generator builder
  const campus = finishSteps(buildVoxelCampusSteps(env, rig, mockHf));
  assert.ok(campus.mesh instanceof THREE.Mesh);
  assert.equal(campus.mesh.visible, false);
  assert.ok(campus.mesh.geometry.getAttribute('position').count > 100);
  assertStrictCardinalNormals(campus.mesh.geometry.getAttribute('normal').array, 'KUAS campus');
  campus.mesh.geometry.dispose();
  campus.mesh.material.dispose();
});

test('buildVoxelSacredLodSteps builds orthogonal near and far voxel LODs across all 7 SACRED kinds', () => {
  const ground = () => 42;
  const env = createEnv();
  const rig = new VoxelLightRig();

  const allKinds = Object.entries(SACRED);
  const sites = [];

  for (let idx = 0; idx < allKinds.length; idx++) {
    const [name, kind] = allKinds[idx];
    const isTorii = kind === SACRED.torii || kind === SACRED.toriiStone;
    const isPagoda = kind === SACRED.pagoda;
    const h = isPagoda ? 28 : isTorii ? 7.5 : 11;
    const site = {
      x: 100 + idx * 40,
      z: -200,
      w: isPagoda ? 9 : isTorii ? 8 : 18,
      d: isPagoda ? 9 : isTorii ? 1.4 : 13,
      angle: 0.45,
      h,
      kind,
      seed: 0.37,
    };
    sites.push(site);

    // Check individual local near & far meshes directly for strict cardinal normals & height parity
    const nearLocal = buildVoxelSacredLocal(site, 'full');
    const farLocal = buildVoxelSacredLocal(site, 'far');
    assertValidRawVoxelMesh(nearLocal, `sacred near ${name}`);
    assertValidRawVoxelMesh(farLocal, `sacred far ${name}`);
    assert.ok(nearLocal.bounds.min[1] < -1.5, `${name} near should have below-ground slope skirt`);
    assert.ok(nearLocal.bounds.max[1] > h * 0.85, `${name} near should reach target height`);
    const heightDiff = Math.abs(farLocal.bounds.max[1] - nearLocal.bounds.max[1]) / nearLocal.bounds.max[1];
    assert.ok(
      heightDiff <= 0.15,
      `${name} far LOD height (${farLocal.bounds.max[1].toFixed(2)}) must stay within 15% of near (${nearLocal.bounds.max[1].toFixed(2)})`,
    );
    assert.ok(farLocal.triangleCount < nearLocal.triangleCount, `${name} far LOD should cut triangles`);
    if (!isTorii) {
      let hasSanctuaryGlow = false;
      for (let i = 3; i < nearLocal.voxels.length; i += 4) {
        if (nearLocal.voxels[i] >= 0.35 && nearLocal.voxels[i] <= 0.65) {
          hasSanctuaryGlow = true;
          break;
        }
      }
      if (kind !== SACRED.gate || h >= 8.5) {
        assert.ok(hasSanctuaryGlow, `${name} near should carry subtle nocturnal sanctuary glow`);
      }
    }
  }

  // Extra edge-case parity check: wide-low temple, small shrine, 3-story pagoda, small torii
  for (const edge of [
    { label: 'wide-low temple', w: 24, d: 16, h: 6.0, kind: SACRED.temple },
    { label: 'small shrine', w: 4.5, d: 3.8, h: 4.5, kind: SACRED.shrine },
    { label: '3-story pagoda', w: 6.5, d: 6.5, h: 16.0, kind: SACRED.pagoda },
    { label: 'small torii', w: 3.5, d: 1.0, h: 3.8, kind: SACRED.torii },
  ]) {
    const rec = { x: 0, z: 0, angle: 0, seed: 0.4, ...edge };
    const nearE = buildVoxelSacredLocal(rec, 'full');
    const farE = buildVoxelSacredLocal(rec, 'far');
    const ratio = Math.abs(farE.bounds.max[1] - nearE.bounds.max[1]) / nearE.bounds.max[1];
    assert.ok(
      ratio <= 0.15,
      `${edge.label}: farH=${farE.bounds.max[1].toFixed(2)} vs nearH=${nearE.bounds.max[1].toFixed(2)} (${(ratio * 100).toFixed(1)}%)`,
    );
  }

  const lod = finishSteps(buildVoxelSacredLodSteps(sites, ground, env, rig));
  assert.ok(lod.group instanceof THREE.Group);
  // All 7 sites sit inside one 1km block -> 1 near mesh + 1 far mesh
  assert.equal(lod.group.children.length, 2);
  const [nearMesh, farMesh] = lod.group.children;
  assert.ok(nearMesh instanceof THREE.Mesh && farMesh instanceof THREE.Mesh);
  assert.ok(nearMesh.geometry.getAttribute('aVoxel'));
  assert.ok(farMesh.geometry.getAttribute('aVoxel'));
  assertNoSlopedNormals(nearMesh.geometry.getAttribute('normal').array, 'sacred block near');
  assertNoSlopedNormals(farMesh.geometry.getAttribute('normal').array, 'sacred block far');

  // Far mesh should have significantly fewer triangles than near mesh
  const nearTris = nearMesh.geometry.getIndex().count / 3;
  const farTris = farMesh.geometry.getIndex().count / 3;
  assert.ok(farTris < nearTris * 0.5, `expected farTris (${farTris}) < 50% of nearTris (${nearTris})`);

  // updateLod toggles near when close, far when distant
  assert.equal(nearMesh.visible, false);
  assert.equal(farMesh.visible, true);
  const switchedNear = lod.updateLod({ x: 200, y: 70, z: -200 }, { tier: 4, groundY: 42 });
  assert.equal(switchedNear, true);
  assert.equal(nearMesh.visible, true);
  assert.equal(farMesh.visible, false);

  const switchedFar = lod.updateLod({ x: 6500, y: 600, z: 6500 }, { tier: 4, groundY: 42 });
  assert.equal(switchedFar, true);
  assert.equal(nearMesh.visible, false);
  assert.equal(farMesh.visible, true);

  lod.dispose();
  assert.equal(lod.group.children.length, 0);
});

test('voxelizeThreeObject skips Kyoto Station plaza slab while preserving facades and translucent atrium matrix', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();

  // Build a multi-material mesh mimicking station-detail.ts (uStationFlags + uPlaza + uGroundY)
  const boxA = new THREE.BoxGeometry(8, 12, 8);
  const boxB = new THREE.BoxGeometry(8, 2, 8);
  boxB.translate(16, 1, 0);
  const boxC = new THREE.BoxGeometry(10, 8, 2);
  boxC.translate(0, 14, 10);

  const posA = boxA.getAttribute('position');
  const posB = boxB.getAttribute('position');
  const posC = boxC.getAttribute('position');
  const totalVerts = posA.count + posB.count + posC.count;
  const mergedPos = new Float32Array(totalVerts * 3);
  mergedPos.set(posA.array, 0);
  mergedPos.set(posB.array, posA.count * 3);
  mergedPos.set(posC.array, (posA.count + posB.count) * 3);

  const idxA = boxA.getIndex().array;
  const idxB = boxB.getIndex().array;
  const idxC = boxC.getIndex().array;
  const mergedIdx = new Uint32Array(idxA.length + idxB.length + idxC.length);
  mergedIdx.set(idxA, 0);
  for (let i = 0; i < idxB.length; i++) mergedIdx[idxA.length + i] = idxB[i] + posA.count;
  for (let i = 0; i < idxC.length; i++) mergedIdx[idxA.length + idxB.length + i] = idxC[i] + posA.count + posB.count;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
  geo.setIndex(new THREE.BufferAttribute(mergedIdx, 1));
  geo.addGroup(0, idxA.length, 0);
  geo.addGroup(idxA.length, idxB.length, 1);
  geo.addGroup(idxA.length + idxB.length, idxC.length, 2);

  const matDistrict = new THREE.ShaderMaterial({
    uniforms: {
      uGroundY: { value: 26 },
      uStationFlags: { value: new THREE.Vector4(1, 0, 1, 1) },
      uPlaza: { value: 0 },
    },
  });
  const matPlazaGreen = new THREE.ShaderMaterial({
    uniforms: {
      uGroundY: { value: 26 },
      uStationFlags: { value: new THREE.Vector4(0, 0, 0, 0) },
      uPlaza: { value: 3 },
    },
  });
  const matAtrium = new THREE.ShaderMaterial({
    uniforms: {
      uGroundY: { value: 26 },
      uStationFlags: { value: new THREE.Vector4(0, 1, 0, 0) },
      uPlaza: { value: 0 },
    },
  });

  const src = new THREE.Mesh(geo, [matDistrict, matPlazaGreen, matAtrium]);
  src.name = 'station';
  const voxelGroup = voxelizeThreeObject(src, env, rig, 1.0, { name: 'voxel-kyoto-station-test' });
  assert.equal(voxelGroup.children.length, 2, 'should skip plaza slab and output facade + atrium meshes only');

  const plazaMesh = voxelGroup.children.find((m) => m.name === 'voxel-station');
  const facadeMesh = voxelGroup.children.find((m) => m.name === 'voxel-station-facade');
  const atriumMesh = voxelGroup.children.find((m) => m.name === 'voxel-station-atrium');
  assert.equal(plazaMesh, undefined, 'plaza mesh must be skipped so roads/crosswalks/props remain unburied');
  assert.ok(facadeMesh instanceof THREE.Mesh, 'facade mesh created');
  assert.ok(atriumMesh instanceof THREE.Mesh, 'atrium mesh created');

  // Facade uses dedicated window shader and casts shadows
  assert.equal(facadeMesh.material.customProgramCacheKey(), 'voxel-station-facade');
  assert.ok(facadeMesh.layers.isEnabled(1), 'facade casts shadows on SHADOW_LAYER');

  // Atrium uses translucent steel-matrix glass shader and does not occlude sun shadow
  assert.equal(atriumMesh.material.customProgramCacheKey(), 'voxel-station-atrium');
  assert.equal(atriumMesh.material.transparent, true);
  assert.equal(atriumMesh.layers.isEnabled(1), false, 'atrium glazing should not cast solid shadow');

  for (const m of [facadeMesh, atriumMesh]) {
    assertStrictCardinalNormals(m.geometry.getAttribute('normal').array, m.name);
    m.geometry.dispose();
    m.material.dispose();
  }
  boxA.dispose();
  boxB.dispose();
  boxC.dispose();
  geo.dispose();
  matDistrict.dispose();
  matPlazaGreen.dispose();
  matAtrium.dispose();
});

test('voxelizeParts preserves exterior trim & roofs over backing walls and Kameoka aMat / Osaka aStyle filters work', () => {
  // 1. Exterior vermilion pillar & dark roof must overwrite plain white backing wall (preferLater + priority)
  const wallGeo = new THREE.BoxGeometry(6, 4, 2);
  wallGeo.translate(0, 2, 0);
  const pillarGeo = new THREE.BoxGeometry(0.4, 4, 0.4);
  pillarGeo.translate(0, 2, 1.0);
  const roofGeo = new THREE.BoxGeometry(7, 0.4, 3);
  roofGeo.translate(0, 4.0, 0);
  const combined = voxelizeParts(
    [
      { geo: wallGeo, color: [0.58, 0.55, 0.45], glow: 0.12 },
      { geo: pillarGeo, color: [0.55, 0.065, 0.025], glow: 0.6 },
      { geo: roofGeo, color: [0.055, 0.06, 0.056], glow: 0.2 },
    ],
    0.5,
  );
  wallGeo.dispose();
  pillarGeo.dispose();
  roofGeo.dispose();
  assertValidRawVoxelMesh(combined, 'trim preservation');
  let sawVermilion = false;
  let sawDarkRoofTop = false;
  for (let i = 0; i < combined.colors.length; i += 3) {
    const r = combined.colors[i], g = combined.colors[i + 1], b = combined.colors[i + 2];
    if (r > 0.35 && g < 0.15) sawVermilion = true;
    if (combined.positions[i + 1] > 3.9 && r < 0.15 && g < 0.15 && b < 0.15) sawDarkRoofTop = true;
  }
  assert.ok(sawVermilion, 'vermilion pillar must overwrite white backing wall');
  assert.ok(sawDarkRoofTop, 'dark roof must not be overwritten by low-glow vermilion beam');

  // 2. Kameoka Campus aMat attribute maps brick/glass colors (not flat grey) and skips flat sportsGround sheets
  const env = createEnv();
  const rig = new VoxelLightRig();
  const brickBox = new THREE.BoxGeometry(6, 8, 6).toNonIndexed();
  brickBox.translate(0, 4, 0);
  const fieldGeo = new THREE.BoxGeometry(30, 0.1, 30).toNonIndexed();
  fieldGeo.translate(40, 0.05, 0);
  const nBrick = brickBox.getAttribute('position').count;
  const nField = fieldGeo.getAttribute('position').count;
  const posAll = new Float32Array((nBrick + nField) * 3);
  posAll.set(brickBox.getAttribute('position').array, 0);
  posAll.set(fieldGeo.getAttribute('position').array, nBrick * 3);
  const aMat = new Float32Array(nBrick + nField);
  aMat.fill(CM.brick, 0, nBrick);
  aMat.fill(CM.sportsGround, nBrick);
  const campusGeo = new THREE.BufferGeometry();
  campusGeo.setAttribute('position', new THREE.BufferAttribute(posAll, 3));
  campusGeo.setAttribute('aMat', new THREE.BufferAttribute(aMat, 1));
  const campusMesh = new THREE.Mesh(campusGeo, new THREE.ShaderMaterial());
  campusMesh.name = 'kameoka';
  const voxCampus = voxelizeThreeObject(campusMesh, env, rig, 0.8);
  assert.equal(voxCampus.children.length, 1);
  const vc = voxCampus.children[0];
  vc.geometry.computeBoundingBox();
  assert.ok(vc.geometry.boundingBox.max.x < 15, 'flat CM.sportsGround field must be skipped');
  const vcCol = vc.geometry.getAttribute('aColor');
  assert.ok(vcCol.getX(0) > vcCol.getY(0) * 1.5, 'CM.brick should produce warm Kyoto brick RGB, not flat grey');
  vc.geometry.dispose();
  vc.material.dispose();
  brickBox.dispose();
  fieldGeo.dispose();
  campusGeo.dispose();
  campusMesh.material.dispose();

  // 3. Osaka/Nara aStyle === 5 water triangles are filtered out before voxelizing
  const landBox = new THREE.BoxGeometry(6, 6, 6).toNonIndexed();
  landBox.translate(0, 3, 0);
  const waterBox = new THREE.BoxGeometry(20, 0.2, 20).toNonIndexed();
  waterBox.translate(30, 0.1, 0);
  const nLand = landBox.getAttribute('position').count;
  const nWater = waterBox.getAttribute('position').count;
  const osakaPos = new Float32Array((nLand + nWater) * 3);
  osakaPos.set(landBox.getAttribute('position').array, 0);
  osakaPos.set(waterBox.getAttribute('position').array, nLand * 3);
  const osakaCol = new Float32Array((nLand + nWater) * 3);
  for (let i = 0; i < nLand; i++) { osakaCol[i * 3] = 0.7; osakaCol[i * 3 + 1] = 0.2; osakaCol[i * 3 + 2] = 0.1; }
  for (let i = nLand; i < nLand + nWater; i++) { osakaCol[i * 3] = 0.1; osakaCol[i * 3 + 1] = 0.3; osakaCol[i * 3 + 2] = 0.8; }
  const osakaStyle = new Float32Array(nLand + nWater);
  osakaStyle.fill(4, 0, nLand);
  osakaStyle.fill(5, nLand);
  const osakaGeo = new THREE.BufferGeometry();
  osakaGeo.setAttribute('position', new THREE.BufferAttribute(osakaPos, 3));
  osakaGeo.setAttribute('aColor', new THREE.BufferAttribute(osakaCol, 3));
  osakaGeo.setAttribute('aStyle', new THREE.BufferAttribute(osakaStyle, 1));
  const osakaMesh = new THREE.Mesh(osakaGeo, new THREE.ShaderMaterial());
  osakaMesh.name = 'osaka-usj-meshes';
  const voxOsaka = voxelizeThreeObject(osakaMesh, env, rig, 1.0);
  assert.equal(voxOsaka.children.length, 1);
  const vo = voxOsaka.children[0];
  vo.geometry.computeBoundingBox();
  assert.ok(vo.geometry.boundingBox.max.x < 10, 'aStyle === 5 water lagoon must be filtered out');
  vo.geometry.dispose();
  vo.material.dispose();
  landBox.dispose();
  waterBox.dispose();
  osakaGeo.dispose();
  osakaMesh.material.dispose();

  // 4. Verify scene.ts integrates voxel world #1-#6 directly while keeping airliner & eagle realistic
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.ok(sceneSrc.includes("from './voxel/voxel-world'"), 'scene.ts integrates voxel world runtime directly for production /');
  assert.ok(!sceneSrc.includes('buildAirlinerRig'), 'airliner #7 must stay realistic in scene.ts');
  assert.ok(sceneSrc.includes('inHeianCompound'), 'scene.ts excludes Heian compound corridor overlaps');
  assert.ok(sceneSrc.includes('inKyotoStationStrayBox'), 'scene.ts excludes stray Kyoto Station boxes');
  assert.ok(sceneSrc.includes('polyOverlapsFn'), 'scene.ts checks polygon vertices & midpoints against sacred/catalog footprints');
  assert.ok(sceneSrc.includes('s.x >= -1270'), 'scene.ts Nijo sacred exclusion covers southwestTurret');
  assert.ok(sceneSrc.includes('(?:voxel-)?osaka-usj|(?:voxel-)?nara-heijo-palace'), 'scene.ts matches both smooth & voxel USJ/Heijo colliders');
});

test('voxelizeThreeObject merges multi-mesh Kyoto Station by role (<=3 draw calls), deferred landmarks swap to steady non-discard, and sacred clusters at 2.2 km', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();

  // 1. Multi-mesh Kyoto Station hierarchy (5 facade + 2 atrium + 2 plaza + 2 generic = 11 source meshes -> 3 merged draw calls!)
  const stationRoot = new THREE.Group();
  stationRoot.name = 'kyoto-station-root';
  const matFacade = new THREE.ShaderMaterial({
    uniforms: { uGroundY: { value: 26 }, uStationFlags: { value: new THREE.Vector4(1, 0, 1, 1) }, uPlaza: { value: 0 } },
  });
  const matAtrium = new THREE.ShaderMaterial({
    uniforms: { uGroundY: { value: 26 }, uStationFlags: { value: new THREE.Vector4(0, 1, 0, 0) }, uPlaza: { value: 0 } },
  });
  const matPlaza = new THREE.ShaderMaterial({
    uniforms: { uGroundY: { value: 26 }, uStationFlags: { value: new THREE.Vector4(0, 0, 0, 0) }, uPlaza: { value: 2 } },
  });
  const matGeneric = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.4, 0.4, 0.38) });

  const disposables = [matFacade, matAtrium, matPlaza, matGeneric];
  for (let i = 0; i < 5; i++) {
    const g = new THREE.BoxGeometry(6, 10, 6);
    disposables.push(g);
    const m = new THREE.Mesh(g, matFacade);
    m.name = `District-${i}`;
    m.position.set(i * 12, 5, 0);
    stationRoot.add(m);
  }
  for (let i = 0; i < 2; i++) {
    const g = new THREE.BoxGeometry(8, 6, 4);
    disposables.push(g);
    const m = new THREE.Mesh(g, matAtrium);
    m.name = `Atrium-${i}`;
    m.position.set(i * 14, 14, 10);
    stationRoot.add(m);
  }
  for (let i = 0; i < 2; i++) {
    const g = new THREE.BoxGeometry(20, 1, 20);
    disposables.push(g);
    const m = new THREE.Mesh(g, matPlaza);
    m.name = `Plaza-${i}`;
    m.position.set(i * 22, 0.5, 0);
    stationRoot.add(m);
  }
  for (let i = 0; i < 2; i++) {
    const g = new THREE.BoxGeometry(4, 6, 4);
    disposables.push(g);
    const m = new THREE.Mesh(g, matGeneric);
    m.name = `Prop-${i}`;
    m.position.set(i * 10, 3, -12);
    stationRoot.add(m);
  }

  const merged = voxelizeThreeObject(stationRoot, env, rig, 1.0, { name: 'voxel-kyoto-station-merged' });
  assert.equal(merged.children.length, 3, `expected <=3 merged meshes (generic+facade+atrium), got ${merged.children.length}`);
  const facadeM = merged.children.find((m) => m.material.customProgramCacheKey() === 'voxel-station-facade');
  const atriumM = merged.children.find((m) => m.material.customProgramCacheKey() === 'voxel-station-atrium');
  const genericM = merged.children.find((m) => m.material.name === 'voxel-three-obj' && m.material.customProgramCacheKey() === 'voxel-std-static-opaque');
  assert.ok(facadeM && atriumM && genericM, 'expected all 3 shader roles merged cleanly');
  assert.equal(facadeM.layers.isEnabled(1), true, 'merged facade casts shadows');
  assert.equal(genericM.layers.isEnabled(1), true, 'merged generic casts shadows');
  assert.equal(atriumM.layers.isEnabled(1), false, 'merged atrium stays non-shadow-casting');
  assert.equal(atriumM.material.transparent, true, 'merged atrium stays translucent');
  for (const m of merged.children) {
    assertStrictCardinalNormals(m.geometry.getAttribute('normal').array, m.name);
    m.geometry.dispose();
    m.material.dispose();
  }
  for (const d of disposables) d.dispose();

  // 2. Deferred landmarks automatically swap from fade material to steady zero-discard material after 0.46 s
  const mockHf = { height: () => 35 };
  env.uTime.value = 5.0;
  const deferred = await buildVoxelDeferredLandmarksAsync(env, rig, mockHf, [], 5.0);
  deferred.setFadeStart(5.0);
  assert.ok(deferred.mesh.children.length >= 1);
  const firstChild = deferred.mesh.children[0];
  const fadeMat = firstChild.material;
  assert.match(fadeMat.fragmentShader, /\bdiscard\s*;/, 'deferred landmark starts on fade mat during 0.45 s mount');
  assert.equal(Object.prototype.hasOwnProperty.call(firstChild, 'onBeforeRender'), true);

  // Shadow pass (different activeMat) must NOT prematurely swap or detach onBeforeRender
  env.uTime.value = 6.0;
  const dummyDepth = new THREE.MeshDepthMaterial();
  firstChild.onBeforeRender(null, null, null, firstChild.geometry, dummyDepth, null);
  assert.strictEqual(firstChild.material, fadeMat, 'shadow depth pass must not prematurely clear fade swap');
  assert.equal(Object.prototype.hasOwnProperty.call(firstChild, 'onBeforeRender'), true);
  dummyDepth.dispose();

  // Color pass after fade completes (6.0 - 5.0 >= 0.46) swaps to steady zero-discard mat and clears onBeforeRender
  for (const child of deferred.mesh.children) {
    child.onBeforeRender(null, null, null, child.geometry, fadeMat, null);
    assert.doesNotMatch(child.material.fragmentShader, /\bdiscard\s*;/, 'steady deferred landmark must have ZERO discard');
    assert.equal(child.material.customProgramCacheKey(), 'voxel-std-static-opaque', 'shares unified static opaque voxel program');
    assert.equal(Object.prototype.hasOwnProperty.call(child, 'onBeforeRender'), false, 'steady deferred landmark clears onBeforeRender');
    child.geometry.dispose();
  }

  // 3. Sacred clustering uses compact 1.1 km spatial cells (sites within 1.1 km merge into 1 block = 2 meshes)
  const sacredSites = [
    { x: 200, z: 200, w: 14, d: 10, angle: 0, h: 10, kind: SACRED.temple, seed: 0.2 },
    { x: 900, z: 200, w: 12, d: 9, angle: 0.2, h: 9, kind: SACRED.shrine, seed: 0.5 },
  ];
  const sacredLod = finishSteps(buildVoxelSacredLodSteps(sacredSites, () => 42, env, rig));
  assert.equal(sacredLod.group.children.length, 2, 'two sites 700 m apart must cluster into one 1.1 km block (1 near + 1 far)');
  sacredLod.dispose();
});
