import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  KAMO_BRIDGES,
  buildVoxelBridges,
  buildVoxelBiwaBridges,
  buildVoxelTransportSpans,
} from '../src/scripts/hero/voxel/voxel-bridges.ts';
import {
  VOXEL_VEHICLE_TYPES,
  VOXEL_TRAIN_LIVERIES,
  VOXEL_VEHICLE_VS,
  buildVoxelVehicleRaw,
  buildVoxelVehicleGeometry,
  buildVoxelTrainCarRaw,
  buildVoxelTrainCarGeometry,
  buildVoxelCarsSteps,
  buildVoxelRailways,
  buildVoxelRailwaysAsync,
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
} from '../src/scripts/hero/voxel/voxel-vehicles.ts';
import {
  createTrafficAudioProbe as worldCreateTrafficAudioProbe,
  resetTrafficAudioProbe as worldResetTrafficAudioProbe,
} from '../src/scripts/hero/voxel/voxel-world.ts';

function assertOrthogonalNormals(raw, label) {
  const nrm = raw.normals;
  assert.ok(nrm.length > 0, `${label}: normals should be non-empty`);
  for (let i = 0; i < nrm.length; i += 3) {
    const nx = nrm[i];
    const ny = nrm[i + 1];
    const nz = nrm[i + 2];
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-4, `${label}: normal #${i / 3} not unit (${nx},${ny},${nz})`);
    const manhattan = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    assert.ok(
      Math.abs(manhattan - 1) < 1e-4,
      `${label}: normal #${i / 3} not strictly orthogonal (${nx},${ny},${nz})`,
    );
  }
}

function assertAoRange(voxels, label) {
  assert.ok(voxels.length > 0, `${label}: aVoxel should be non-empty`);
  let minAo = Infinity;
  let maxAo = -Infinity;
  for (let i = 0; i < voxels.length; i += 4) {
    const ao = voxels[i + 2];
    assert.ok(ao >= 0.38 - 1e-5 && ao <= 1.0 + 1e-5, `${label}: AO out of [0.38, 1.0]: ${ao}`);
    if (ao < minAo) minAo = ao;
    if (ao > maxAo) maxAo = ao;
  }
  return { minAo, maxAo };
}

function assertZeroSlopedFaces(geometry, label) {
  const nAttr = geometry.getAttribute('normal');
  assert.ok(nAttr && nAttr.count > 0, `${label}: geometry missing normals`);
  for (let i = 0; i < nAttr.count; i++) {
    const nx = nAttr.getX(i);
    const ny = nAttr.getY(i);
    const nz = nAttr.getZ(i);
    const len = Math.hypot(nx, ny, nz);
    const lenTol = nAttr.normalized ? 1e-2 : 1e-3;
    assert.ok(Math.abs(len - 1) < lenTol, `${label}: non-unit normal (${nx},${ny},${nz})`);
    const absY = Math.abs(ny);
    assert.ok(
      absY < 1e-4 || absY > 0.999,
      `${label}: sloped face detected at vertex ${i} (ny=${ny.toFixed(5)})`,
    );
  }
}

function emissiveStats(raw) {
  let maxEmit = 0;
  let hasHeadlight = false;
  let hasTaillight = false;
  let hasWarmWindowOrLantern = false;
  const { colors, voxels } = raw;
  for (let i = 0; i < voxels.length / 4; i++) {
    const e = Math.abs(voxels[i * 4 + 3]);
    if (e <= 0.01) continue;
    if (e > maxEmit) maxEmit = e;
    const r = colors[i * 3];
    const g = colors[i * 3 + 1];
    const b = colors[i * 3 + 2];
    if (e >= 3.0 && r > 0.9 && g > 0.8 && b > 0.6) hasHeadlight = true;
    if (e >= 1.5 && r > 0.9 && g < 0.1 && b < 0.1) hasTaillight = true;
    if (e >= 1.0 && r > 0.9 && g > 0.35 && b < 0.3) hasWarmWindowOrLantern = true;
  }
  return { maxEmit, hasHeadlight, hasTaillight, hasWarmWindowOrLantern };
}

test('all 5 voxel vehicle models have orthogonal normals, valid AO, and emissive lights', () => {
  for (const type of VOXEL_VEHICLE_TYPES) {
    const raw = buildVoxelVehicleRaw(type);
    const { geometry } = buildVoxelVehicleGeometry(type);
    assert.ok(raw.triangleCount > 0, `${type}: must have triangles`);
    assertOrthogonalNormals(raw, `vehicle:${type}`);
    const { minAo, maxAo } = assertAoRange(raw.voxels, `vehicle:${type}`);
    assert.ok(minAo < maxAo, `${type}: should bake AO contrast (min=${minAo}, max=${maxAo})`);

    const emit = emissiveStats(raw);
    assert.ok(emit.hasHeadlight, `${type}: missing emissive headlights`);
    assert.ok(emit.hasTaillight, `${type}: missing emissive taillights`);
    if (type === 'taxi' || type === 'bus') {
      assert.ok(emit.hasWarmWindowOrLantern, `${type}: missing emissive warm windows/roof lantern`);
    }

    assert.ok(geometry.getAttribute('aPaint'), `${type}: geometry should carry aPaint attribute`);
    console.log(
      `[vehicle:${type}] voxels=${raw.voxelCount} quads=${raw.quadCount} tris=${raw.triangleCount} ao=[${minAo.toFixed(2)},${maxAo.toFixed(2)}] maxEmit=${emit.maxEmit.toFixed(2)}`,
    );
    geometry.dispose();
  }
});

test('all 5 Kyoto voxel train liveries have orthogonal normals, valid AO, emissive windows/lamps, and Shinkansen stepped nose', () => {
  for (const livery of VOXEL_TRAIN_LIVERIES) {
    const roles = livery === 'randen' ? ['front'] : ['front', 'middle', 'rear'];
    for (const role of roles) {
      const { raw, geometry, baseLength } = buildVoxelTrainCarGeometry(livery, role);
      assert.ok(baseLength > 10, `${livery}:${role}: invalid baseLength ${baseLength}`);
      assertOrthogonalNormals(raw, `train:${livery}:${role}`);
      const { minAo, maxAo } = assertAoRange(raw.voxels, `train:${livery}:${role}`);
      const emit = emissiveStats(raw);
      assert.ok(emit.hasWarmWindowOrLantern, `${livery}:${role}: missing warm passenger windows`);
      if (role === 'front') assert.ok(emit.hasHeadlight, `${livery}:${role}: missing front headlights`);
      if (role === 'rear' || livery === 'randen') assert.ok(emit.hasTaillight, `${livery}:${role}: missing rear taillights`);
      console.log(
        `[train:${livery}:${role}] voxels=${raw.voxelCount} quads=${raw.quadCount} tris=${raw.triangleCount} ao=[${minAo.toFixed(2)},${maxAo.toFixed(2)}]`,
      );
      geometry.dispose();
    }
  }

  // Verify N700 Shinkansen front nose actually steps downward toward +Z tip
  const shinkFront = buildVoxelTrainCarRaw('shinkansen', 'front');
  let maxYMid = -Infinity;
  let maxYTip = -Infinity;
  for (let i = 0; i < shinkFront.positions.length; i += 3) {
    const y = shinkFront.positions[i + 1];
    const z = shinkFront.positions[i + 2];
    if (z > -2 && z < 2 && y > maxYMid) maxYMid = y;
    if (z > shinkFront.bounds.max[2] - 0.8 && y > maxYTip) maxYTip = y;
  }
  assert.ok(
    maxYTip < maxYMid - 1.0,
    `shinkansen nose tip (${maxYTip.toFixed(2)}m) should taper sharply below body height (${maxYMid.toFixed(2)}m)`,
  );
});

test('buildVoxelBridges has zero sloped faces, accurate stepped heightAt/deckAt, and registers lantern lights', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    height: (x, z) => 40 + Math.sin(x * 0.002) * 1.2 + Math.cos(z * 0.002) * 0.8,
  };
  const channel = {
    inBounds: () => false,
    contains: () => false,
    level: () => 36.5,
  };

  const result = buildVoxelBridges(env, rig, hf, [], channel);
  assert.equal(result.bridges.length, KAMO_BRIDGES.length);
  assert.ok(result.lights.length > 0, 'bridges should emit lantern VoxelPointLights');
  assert.equal(rig.lightCount, result.lights.length, 'voxelLights should receive bridges source');

  const geo = result.mesh.geometry;
  assertZeroSlopedFaces(geo, 'voxel-bridges');
  const vAttr = geo.getAttribute('aVoxel');
  const { minAo, maxAo } = assertAoRange(vAttr.array, 'voxel-bridges');

  // Verify deckAt / heightAt across Sanjo bridge deck and both stepped approach ramps
  const sanjo = result.bridges.find((b) => b.id === 'sanjo');
  assert.ok(sanjo, 'Sanjo bridge must be present');
  const a = (sanjo.angle * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);

  assert.equal(result.deckAt(sanjo.x, sanjo.z), sanjo.deck);
  assert.equal(result.heightAt(sanjo.x, sanjo.z), sanjo.deck);
  // Perpendicular traffic heading should NOT snap onto bridge deck
  assert.equal(result.deckAt(sanjo.x, sanjo.z, -s, c), -Infinity);
  // Aligned heading SHOULD snap onto bridge deck
  assert.equal(result.deckAt(sanjo.x, sanjo.z, c, s), sanjo.deck);

  // Sample stepped ramp on +end
  const rampSamples = [];
  for (let d = 0; d <= 7.9; d += 0.5) {
    const along = sanjo.length / 2 + d;
    rampSamples.push(result.deckAt(sanjo.x + c * along, sanjo.z + s * along));
  }
  assert.equal(rampSamples[0], sanjo.deck, 'ramp step closest to bridge matches deck');
  assert.ok(Math.abs(rampSamples.at(-1) - sanjo.ramps[1]) < 0.05, 'far ramp step meets ground target');
  // At least 2 distinct flat step plateaus prove horizontal stepping rather than a smooth slope
  const uniqueSteps = new Set(rampSamples.map((v) => v.toFixed(4)));
  assert.ok(uniqueSteps.size >= 4, `expected >=4 stepped ramp levels, got ${uniqueSteps.size}`);
  // Outside footprint returns -Infinity and falls back to heightfield
  assert.equal(result.deckAt(0, 0), -Infinity);
  assert.equal(result.heightAt(0, 0), hf.height(0, 0));

  const triCount = geo.index ? geo.index.count / 3 : geo.getAttribute('position').count / 3;
  console.log(
    `[voxel-bridges] bridges=${result.bridges.length} lights=${result.lights.length} tris=${triCount} ao=[${minAo.toFixed(2)},${maxAo.toFixed(2)}] sanjoRampSteps=${uniqueSteps.size}`,
  );
  geo.dispose();
});

test('buildVoxelBiwaBridges returns a THREE.Group with strictly orthogonal faces', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const group = buildVoxelBiwaBridges(env, rig);
  assert.ok(group instanceof THREE.Group);
  let totalTris = 0;
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      assertZeroSlopedFaces(obj.geometry, 'voxel-biwa-bridges');
      assertAoRange(obj.geometry.getAttribute('aVoxel').array, 'voxel-biwa-bridges');
      totalTris += obj.geometry.index ? obj.geometry.index.count / 3 : obj.geometry.getAttribute('position').count / 3;
      obj.geometry.dispose();
    }
  });
  assert.ok(totalTris > 0);
  console.log(`[voxel-biwa-bridges] tris=${totalTris}`);
});

test('buildVoxelTransportSpans builds orthogonal stepped decks and accurate heightAt', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const ground = () => 30;
  const { group, heightAt } = await buildVoxelTransportSpans(
    env,
    rig,
    [
      {
        kind: 'road',
        width: 10,
        level: 1,
        points: [[0, 0], [160, 0]],
      },
      {
        kind: 'rail',
        width: 6,
        level: 1,
        points: [[0, 40], [120, 40]],
      },
    ],
    ground,
    [],
  );
  assert.ok(group instanceof THREE.Group);
  let totalTris = 0;
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      assertZeroSlopedFaces(obj.geometry, 'voxel-transport-spans');
      assertAoRange(obj.geometry.getAttribute('aVoxel').array, 'voxel-transport-spans');
      totalTris += obj.geometry.index ? obj.geometry.index.count / 3 : obj.geometry.getAttribute('position').count / 3;
      obj.geometry.dispose();
    }
  });
  assert.ok(totalTris > 0);
  // Road deck elevated at midpoint when heading east, ignored heading north
  const midY = heightAt(80, 0, 1, 0);
  assert.ok(midY > 33, `expected elevated deck height > 33, got ${midY}`);
  assert.equal(heightAt(80, 0, 0, 1), -Infinity);
  console.log(`[voxel-transport-spans] tris=${totalTris} midDeckY=${midY.toFixed(2)}`);
});

test('buildVoxelCarsSteps and buildVoxelRailways match drop-in APIs and update cleanly', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const lines = [
    {
      kind: 0,
      attr: 3, // rank 3 road
      pts: new Float32Array([0, 0, 400, 0, 800, 0, 1200, 0]),
    },
    {
      kind: 0,
      attr: 4, // rank 4 avenue
      pts: new Float32Array([0, 60, 600, 60, 1200, 60]),
    },
  ];

  const gen = buildVoxelCarsSteps(env, rig, hf, lines, 0.8);
  let step = gen.next();
  while (!step.done) step = gen.next();
  const cars = step.value;
  assert.ok(cars.group instanceof THREE.Group);
  assert.equal(typeof cars.update, 'function');
  assert.equal(typeof cars.setActiveFraction, 'function');
  assert.equal(typeof cars.setFadeStart, 'function');
  assert.equal(typeof cars.dispose, 'function');
  assert.ok(cars.uniforms.uScale && cars.uniforms.uDpr);
  assert.ok(cars.count > 0);
  const instNames = cars.group.children.filter((c) => c instanceof THREE.InstancedMesh).map((c) => c.name);
  assert.equal(instNames.length, 5, `expected 5 vehicle InstancedMeshes, got ${instNames.join(',')}`);
  cars.setActiveFraction(0.5);
  cars.setFadeStart(1.0);
  env.uCity.value = 1.0;
  cars.update(1 / 60);
  cars.dispose();

  const rails = buildVoxelRailways(
    env,
    rig,
    () => 40,
    [
      {
        id: 'hankyu-kyoto',
        points: [[0, 0], [500, 0], [1000, 0], [1500, 0]],
        states: [1, 1, 0, 0],
        tracks: [2, 2, 2, 2],
        stations: [{ code: 'hankyu-1', distance: 700 }],
        color: '#6b1b24',
        cars: 4,
        carLength: 18,
      },
      {
        id: 'jr-shinkansen',
        points: [[0, 80], [800, 80], [1600, 80]],
        states: [1, 1, 1],
        tracks: [2, 2, 2],
        stations: [],
        color: '#0b2b8a',
        cars: 4,
        carLength: 24,
        viaduct: { start: 0, end: 2, width: 10, piers: [[200, -3.5, 3.5], [600, -3.5, 3.5]] },
      },
      {
        id: 'randen-arashiyama',
        points: [[0, -60], [600, -60], [1200, -60]],
        states: [0, 0, 0],
        tracks: [1, 1, 1],
        stations: [{ code: 'randen-1', distance: 400 }],
        color: '#5c2d73',
        cars: 1,
        carLength: 14,
      },
    ],
  );
  assert.ok(rails.group instanceof THREE.Group);
  assert.equal(typeof rails.update, 'function');
  rails.update(1.5);
  assert.ok(rig.lightCount > 0, 'rail station canopy lights should be registered in voxelLights');
});

test('voxel cars use 24 B/car compact attributes, steady non-discard body mat after fade, and frustum-culled trains', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const lines = [
    { kind: 0, attr: 3, pts: new Float32Array([0, 0, 400, 0, 800, 0, 1200, 0]) },
    { kind: 0, attr: 4, pts: new Float32Array([0, 60, 600, 60, 1200, 60]) },
  ];

  // Verify compact yaw reconstruction in VOXEL_VEHICLE_VS (exact match to +X -> (dx,0,dz), +Z -> (-dz,0,dx))
  assert.match(VOXEL_VEHICLE_VS, /attribute vec3 iPos;/);
  assert.match(VOXEL_VEHICLE_VS, /attribute vec2 iDir;/);
  assert.match(VOXEL_VEHICLE_VS, /attribute vec4 iColor;/);
  assert.doesNotMatch(VOXEL_VEHICLE_VS, /instanceMatrix/);
  assert.match(VOXEL_VEHICLE_VS, /vec2 side = vec2\(-f\.y, f\.x\);/);

  const gen = buildVoxelCarsSteps(env, rig, hf, lines, 0.8);
  let step = gen.next();
  while (!step.done) step = gen.next();
  const cars = step.value;

  const carMeshes = cars.group.children.filter((c) => c instanceof THREE.InstancedMesh);
  assert.equal(carMeshes.length, 5);

  // 1. Verify 24 B/car compact attributes (12 B iPos + 8 B iDir + 4 B normalized Uint8 iColor) and unused instanceMatrix/instanceColor
  for (const m of carMeshes) {
    assert.ok(m.geometry instanceof THREE.InstancedBufferGeometry, `${m.name}: must use InstancedBufferGeometry`);
    const iPos = m.geometry.getAttribute('iPos');
    const iDir = m.geometry.getAttribute('iDir');
    const iColor = m.geometry.getAttribute('iColor');
    assert.ok(iPos instanceof THREE.InstancedBufferAttribute && iPos.array instanceof Float32Array && iPos.itemSize === 3);
    assert.ok(iDir instanceof THREE.InstancedBufferAttribute && iDir.array instanceof Float32Array && iDir.itemSize === 2);
    assert.ok(iColor instanceof THREE.InstancedBufferAttribute && iColor.array instanceof Uint8Array && iColor.itemSize === 4 && iColor.normalized === true);
    const bytesPerCar = iPos.itemSize * iPos.array.BYTES_PER_ELEMENT + iDir.itemSize * iDir.array.BYTES_PER_ELEMENT + iColor.itemSize * iColor.array.BYTES_PER_ELEMENT;
    assert.equal(bytesPerCar, 24, `${m.name}: expected exact 24 B/car, got ${bytesPerCar}`);
    assert.equal(m.instanceColor, null, `${m.name}: legacy 12 B/car instanceColor must not be allocated`);
    assert.equal(m.instanceMatrix.count, 1, `${m.name}: legacy 64 B/car instanceMatrix must stay 1-slot dummy`);
    assert.equal(m.instanceMatrix.version, 0, `${m.name}: instanceMatrix must never be uploaded per frame`);
    // Starts on steady zero-discard material before setFadeStart
    assert.doesNotMatch(m.material.fragmentShader, /\bdiscard\s*;/, `${m.name}: steady body mat must have ZERO discard`);
  }

  // 2. Verify setFadeStart activates fade material during 0.45 s window and swaps back to zero-discard steady mat at +0.46 s
  env.uTime.value = 10.0;
  cars.setFadeStart(10.0);
  for (const m of carMeshes) {
    assert.match(m.material.fragmentShader, /\bdiscard\s*;/, `${m.name}: fade mat active immediately after setFadeStart`);
    assert.equal(m.material.customProgramCacheKey(), 'voxel-vehicles-body-fade');
  }
  env.uTime.value = 10.2;
  cars.update(1 / 60);
  for (const m of carMeshes) {
    assert.equal(m.material.customProgramCacheKey(), 'voxel-vehicles-body-fade', 'still fading at +0.20 s');
  }
  env.uTime.value = 10.5;
  cars.update(1 / 60);
  for (const m of carMeshes) {
    assert.doesNotMatch(m.material.fragmentShader, /\bdiscard\s*;/, `${m.name}: must swap back to zero-discard steady mat after 0.46 s`);
    assert.equal(m.material.customProgramCacheKey(), 'voxel-vehicles-body-steady');
  }

  // 3. Verify update ranges only upload active count
  for (const m of carMeshes) {
    if (m.count > 0) {
      const iPos = m.geometry.getAttribute('iPos');
      assert.equal(iPos.updateRanges.length, 1);
      assert.equal(iPos.updateRanges[0].start, 0);
      assert.equal(iPos.updateRanges[0].count, m.count * 3);
    }
  }
  cars.dispose();

  // 4. Verify buildVoxelRailways enables frustum culling with tight finite boundingSpheres & runs zero-GC updates
  const rails = buildVoxelRailways(
    env,
    rig,
    () => 40,
    [
      {
        id: 'hankyu-kyoto',
        points: [[0, 0], [500, 0], [1000, 0], [1500, 0]],
        states: [1, 1, 0, 0],
        tracks: [2, 2, 2, 2],
        stations: [],
        color: '#6b1b24',
        cars: 4,
        carLength: 18,
      },
      {
        id: 'jr-shinkansen',
        points: [[0, 80], [800, 80], [1600, 80]],
        states: [1, 1, 1],
        tracks: [2, 2, 2],
        stations: [],
        color: '#0b2b8a',
        cars: 4,
        carLength: 24,
      },
    ],
  );
  const trainMeshes = rails.group.children.filter((c) => c instanceof THREE.InstancedMesh);
  assert.ok(trainMeshes.length >= 4, 'expected train InstancedMesh batches');
  for (let stepIdx = 0; stepIdx < 10; stepIdx++) rails.update(0.25);
  for (const tm of trainMeshes) {
    assert.equal(tm.frustumCulled, true, `${tm.name}: train batch must enable frustum culling`);
    assert.ok(tm.boundingSphere instanceof THREE.Sphere, `${tm.name}: train batch must have a boundingSphere`);
    assert.ok(Number.isFinite(tm.boundingSphere.radius) && tm.boundingSphere.radius > 0, `${tm.name}: boundingSphere radius must be finite positive`);
    assert.ok(Number.isFinite(tm.boundingSphere.center.x) && Number.isFinite(tm.boundingSphere.center.z));
  }
});

test('LiveTrainFleet exposes zero-GC typed arrays, advances cleanly with zero NaNs, and tracks surface/viaduct/tunnel/underground states', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const ground = () => 40;
  const hankyuPoints = [];
  const hankyuStates = [];
  const hankyuTracks = [];
  for (let i = 0; i <= 30; i++) {
    hankyuPoints.push([i * 100, 0]);
    hankyuStates.push(i < 10 ? 0 : i < 20 ? 1 : 2);
    hankyuTracks.push(2);
  }
  const routes = [
    {
      // Spans 3000 m across surface (0..1000), viaduct (1000..2000), tunnel (2000..3000)
      id: 'hankyu-kyoto',
      points: hankyuPoints,
      states: hankyuStates,
      tracks: hankyuTracks,
      stations: [{ code: 'h-1', distance: 400 }],
      color: '#6b1b24',
      cars: 4,
      carLength: 18,
    },
    {
      // Underground line (state = 3)
      id: 'keihan-main',
      points: [[0, 120], [900, 120], [1800, 120]],
      states: [3, 3, 3],
      tracks: [2, 2, 2],
      stations: [],
      color: '#006837',
      cars: 4,
      carLength: 18,
    },
    {
      // High-speed Shinkansen (6500 m -> multiple services, speed = 38 m/s)
      id: 'jr-shinkansen',
      points: [[0, 240], [3250, 240], [6500, 240]],
      states: [1, 1, 1],
      tracks: [2, 2, 2],
      stations: [],
      color: '#0b2b8a',
      cars: 4,
      carLength: 24,
    },
    {
      // Single-track Randen tram (speed = 7 m/s, zero lateral track offset)
      id: 'randen-arashiyama',
      points: [[0, -80], [600, -80], [1200, -80]],
      states: [0, 0, 0],
      tracks: [1, 1, 1],
      stations: [],
      color: '#5c2d73',
      cars: 1,
      carLength: 14,
    },
  ];

  const syncRails = buildVoxelRailways(env, rig, ground, routes);
  const asyncRails = await buildVoxelRailwaysAsync(env, rig, ground, routes, false, [], undefined, {
    yieldSlice: async () => Promise.resolve(),
  });

  const fleet = syncRails.fleet;
  assert.ok(fleet, 'buildVoxelRailways must return fleet');
  assert.ok(asyncRails.fleet, 'buildVoxelRailwaysAsync must return fleet');
  assert.equal(fleet.routeCount, routes.length);
  assert.deepEqual(Array.from(fleet.routeIds), ['hankyu-kyoto', 'keihan-main', 'jr-shinkansen', 'randen-arashiyama']);
  assert.deepEqual(Array.from(fleet.routeLiveries), ['hankyu', 'keihan', 'shinkansen', 'randen']);

  // Verify exact TypedArray types
  assert.ok(fleet.routeServiceStart instanceof Int32Array);
  assert.ok(fleet.routeServiceCount instanceof Int32Array);
  assert.ok(fleet.routeLengths instanceof Float64Array);
  assert.ok(fleet.svcRoute instanceof Int16Array);
  assert.ok(fleet.svcX instanceof Float32Array);
  assert.ok(fleet.svcY instanceof Float32Array);
  assert.ok(fleet.svcZ instanceof Float32Array);
  assert.ok(fleet.svcDx instanceof Float32Array);
  assert.ok(fleet.svcDz instanceof Float32Array);
  assert.ok(fleet.svcDist instanceof Float64Array);
  assert.ok(fleet.svcHalfSpan instanceof Float32Array);
  assert.ok(fleet.svcSpeed instanceof Float32Array);
  assert.ok(fleet.svcDir instanceof Int8Array);
  assert.ok(fleet.svcVisible instanceof Uint8Array);
  assert.ok(fleet.svcState instanceof Uint8Array);

  let expectedServices = 0;
  for (let r = 0; r < fleet.routeCount; r++) {
    assert.equal(fleet.routeServiceStart[r], expectedServices);
    assert.ok(fleet.routeServiceCount[r] >= 1);
    assert.ok(fleet.routeLengths[r] > 0);
    expectedServices += fleet.routeServiceCount[r];
  }
  assert.equal(fleet.serviceCount, expectedServices);
  assert.ok(fleet.routeServiceCount[2] >= 2, '6500 m Shinkansen route should spawn >= 2 services');

  const assertAllFinite = (f, label) => {
    for (let s = 0; s < f.serviceCount; s++) {
      assert.ok(Number.isFinite(f.svcX[s]), `${label}: svcX[${s}] finite`);
      assert.ok(Number.isFinite(f.svcY[s]), `${label}: svcY[${s}] finite`);
      assert.ok(Number.isFinite(f.svcZ[s]), `${label}: svcZ[${s}] finite`);
      assert.ok(Number.isFinite(f.svcDx[s]), `${label}: svcDx[${s}] finite`);
      assert.ok(Number.isFinite(f.svcDz[s]), `${label}: svcDz[${s}] finite`);
      assert.ok(Number.isFinite(f.svcDist[s]), `${label}: svcDist[${s}] finite`);
      assert.ok(Number.isFinite(f.svcHalfSpan[s]) && f.svcHalfSpan[s] > 0, `${label}: svcHalfSpan[${s}] > 0`);
      assert.ok(Number.isFinite(f.svcSpeed[s]) && f.svcSpeed[s] > 0, `${label}: svcSpeed[${s}] > 0`);
      assert.ok(f.svcDir[s] === 1 || f.svcDir[s] === -1, `${label}: svcDir[${s}] in {-1, 1}`);
      assert.ok(f.svcVisible[s] === 0 || f.svcVisible[s] === 1, `${label}: svcVisible[${s}] in {0, 1}`);
      assert.ok(f.svcState[s] >= 0 && f.svcState[s] <= 3, `${label}: svcState[${s}] in 0..3`);
      const dirLen = Math.hypot(f.svcDx[s], f.svcDz[s]);
      assert.ok(Math.abs(dirLen - 1) < 1e-4, `${label}: unit heading for svc ${s}, got ${dirLen}`);
    }
  };

  // Initial state before any dt > 0 tick must already be populated and match sync vs async
  assertAllFinite(fleet, 'initial-sync');
  assertAllFinite(asyncRails.fleet, 'initial-async');
  assert.deepEqual(Array.from(asyncRails.fleet.svcX), Array.from(fleet.svcX));
  assert.deepEqual(Array.from(asyncRails.fleet.svcY), Array.from(fleet.svcY));
  assert.deepEqual(Array.from(asyncRails.fleet.svcZ), Array.from(fleet.svcZ));
  assert.deepEqual(Array.from(asyncRails.fleet.svcDist), Array.from(fleet.svcDist));

  // Verify lateral offset, halfSpan, and speed metadata
  const hankyuIdx = fleet.routeServiceStart[0];
  const keihanIdx = fleet.routeServiceStart[1];
  const shinkIdx = fleet.routeServiceStart[2];
  const randenIdx = fleet.routeServiceStart[3];
  assert.equal(fleet.svcHalfSpan[hankyuIdx], (4 * 19) * 0.5);
  assert.equal(fleet.svcSpeed[hankyuIdx], 20);
  assert.equal(fleet.svcSpeed[shinkIdx], 38);
  assert.equal(fleet.svcSpeed[randenIdx], 7);
  assert.ok(Math.abs(fleet.svcZ[hankyuIdx] - 1.45 * fleet.svcDir[hankyuIdx]) < 1e-3, 'double-track lateral offset');
  assert.ok(Math.abs(fleet.svcZ[randenIdx] - -80) < 1e-3, 'single-track zero lateral offset');
  assert.equal(fleet.svcState[keihanIdx], 3, 'keihan underground route must report svcState === 3');

  // Snapshot typed array references to confirm zero per-frame reallocations
  const refs = {
    x: fleet.svcX,
    y: fleet.svcY,
    z: fleet.svcZ,
    dx: fleet.svcDx,
    dz: fleet.svcDz,
    dist: fleet.svcDist,
    vis: fleet.svcVisible,
    state: fleet.svcState,
  };

  // Advance across full route cycle and verify motion + state transitions (surface=0, viaduct=1, tunnel=2)
  const seenHankyuStates = new Set();
  let surfaceY = NaN;
  let viaductY = NaN;
  let movedCount = 0;

  for (let stepIdx = 0; stepIdx < 120; stepIdx++) {
    const prevDist = fleet.svcDist[hankyuIdx];
    const prevX = fleet.svcX[hankyuIdx];
    syncRails.update(1.5);
    assertAllFinite(fleet, `tick-${stepIdx}`);
    assert.strictEqual(fleet.svcX, refs.x);
    assert.strictEqual(fleet.svcDist, refs.dist);
    assert.strictEqual(fleet.svcState, refs.state);

    const nextDist = fleet.svcDist[hankyuIdx];
    const nextX = fleet.svcX[hankyuIdx];
    if (Math.abs(nextDist - prevDist) > 1 && Math.abs(nextDist - prevDist) < 100) {
      assert.ok(Math.abs((nextDist - prevDist) - fleet.svcSpeed[hankyuIdx] * 1.5 * fleet.svcDir[hankyuIdx]) < 1e-3);
      assert.ok(Math.abs((nextX - prevX) - fleet.svcSpeed[hankyuIdx] * 1.5 * fleet.svcDx[hankyuIdx]) < 1e-2);
      movedCount++;
    }
    const st = fleet.svcState[hankyuIdx];
    seenHankyuStates.add(st);
    if (st === 0 && fleet.svcDist[hankyuIdx] < 400) surfaceY = fleet.svcY[hankyuIdx];
    if (st === 1 && fleet.svcDist[hankyuIdx] > 1250 && fleet.svcDist[hankyuIdx] < 1750) viaductY = fleet.svcY[hankyuIdx];
  }

  assert.ok(movedCount > 20, `expected train to advance steadily, movedCount=${movedCount}`);
  assert.ok(seenHankyuStates.has(0), 'must visit surface state (0)');
  assert.ok(seenHankyuStates.has(1), 'must visit elevated viaduct state (1)');
  assert.ok(seenHankyuStates.has(2), 'must visit tunnel state (2)');
  assert.ok(viaductY > surfaceY + 3, `viaduct Y (${viaductY}) should be elevated above surface Y (${surfaceY})`);

  // NaN / Infinity dt guard: fleet must never produce NaNs
  syncRails.update(Number.NaN);
  syncRails.update(Number.POSITIVE_INFINITY);
  assertAllFinite(fleet, 'after-non-finite-dt');
});

test('TrafficAudioProbe captures off-frustum moving cars, ignores stationary/distant cars, tracks bus vs car, and merges cleanly', () => {
  assert.strictEqual(worldCreateTrafficAudioProbe, createTrafficAudioProbe, 'voxel-world must re-export createTrafficAudioProbe');
  assert.strictEqual(worldResetTrafficAudioProbe, resetTrafficAudioProbe, 'voxel-world must re-export resetTrafficAudioProbe');

  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };

  const buildCars = (lines, quality = 1.0) => {
    const gen = buildVoxelCarsSteps(env, rig, hf, lines, quality);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  };

  // 1. Off-frustum moving cars near audioAnchor are captured while rendered mesh counts stay 0
  const roadLines = [
    { kind: 0, attr: 4, pts: new Float32Array([0, 0, 400, 0, 800, 0, 1200, 0]) },
    { kind: 0, attr: 4, pts: new Float32Array([0, 14, 400, 14, 800, 14, 1200, 14]) },
  ];
  const cars = buildCars(roadLines, 1.0);
  const rejectFrustum = { intersectsSphere: () => false };
  const probe = createTrafficAudioProbe();

  cars.update(1 / 60, rejectFrustum, () => false, { x: 600, y: 40, z: 0 }, probe);
  const carMeshes = cars.group.children.filter((c) => c instanceof THREE.InstancedMesh);
  for (const m of carMeshes) {
    assert.equal(m.count, 0, `${m.name}: must remain frustum-culled when inHorizontalView returns false`);
  }
  assert.equal(probe.hasNearest, true, 'must detect nearby moving car even when completely outside view frustum');
  assert.ok(probe.flowDensity > 0 && probe.flowDensity <= 1, `flowDensity out of (0,1]: ${probe.flowDensity}`);
  assert.ok(probe.nearestDistSq >= 0 && probe.nearestDistSq < 180 * 180);
  assert.ok(probe.carSpeed > 1.5, `nearest car must be moving (> 1.5 m/s), got ${probe.carSpeed}`);
  assert.ok(Math.abs(Math.hypot(probe.carVx, probe.carVz) - probe.carSpeed) < 1e-4, 'velocity vector magnitude matches carSpeed');
  assert.ok(Number.isFinite(probe.carX) && Number.isFinite(probe.carY) && Number.isFinite(probe.carZ));

  // Verify dt === 0 with unchanged culling STILL populates probe via audioOnly path
  const prevDistSq = probe.nearestDistSq;
  const prevFlow = probe.flowDensity;
  resetTrafficAudioProbe(probe);
  assert.equal(probe.hasNearest, false);
  assert.equal(probe.nearestDistSq, Infinity);
  assert.equal(probe.flowDensity, 0);
  cars.update(0, rejectFrustum, () => false, { x: 600, y: 40, z: 0 }, probe);
  assert.equal(probe.hasNearest, true, 'dt=0 unchanged culling must still fill TrafficAudioProbe');
  assert.ok(Math.abs(probe.nearestDistSq - prevDistSq) < 1e-6);
  assert.ok(Math.abs(probe.flowDensity - prevFlow) < 1e-6);

  // 2. Cars outside 180 m (both horizontally far and high altitude) are ignored
  resetTrafficAudioProbe(probe);
  cars.update(0, undefined, undefined, { x: 5000, y: 40, z: 5000 }, probe);
  assert.equal(probe.hasNearest, false);
  assert.equal(probe.flowDensity, 0);
  assert.equal(probe.nearestDistSq, Infinity);

  resetTrafficAudioProbe(probe);
  cars.update(0, undefined, undefined, { x: 600, y: 300, z: 0 }, probe);
  assert.equal(probe.hasNearest, false, 'cars 260 m below elevated camera must be outside 180 m 3D radius');
  assert.equal(probe.flowDensity, 0);

  // 3. Accurate bus vs non-bus detection using exact rendered positions from voxel-cars-bus and voxel-cars-sedan
  cars.update(1 / 60);
  const busMesh = carMeshes.find((m) => m.name === 'voxel-cars-bus');
  const sedanMesh = carMeshes.find((m) => m.name === 'voxel-cars-sedan');
  assert.ok(busMesh && busMesh.count > 0, 'expected at least 1 moving bus on rank-4 avenue');
  assert.ok(sedanMesh && sedanMesh.count > 0, 'expected at least 1 moving sedan on rank-4 avenue');

  const busPos = busMesh.geometry.getAttribute('iPos').array;
  const busAnchor = { x: busPos[0], y: busPos[1], z: busPos[2] };
  resetTrafficAudioProbe(probe);
  cars.update(0, rejectFrustum, () => false, busAnchor, probe);
  assert.equal(probe.hasNearest, true);
  assert.equal(probe.carIsBus, true, 'anchor directly on a moving bus must set carIsBus = true');
  assert.ok(probe.nearestDistSq < 1e-4, `expected ~0 distSq on bus, got ${probe.nearestDistSq}`);

  const sedanPos = sedanMesh.geometry.getAttribute('iPos').array;
  const sedanAnchor = { x: sedanPos[0], y: sedanPos[1], z: sedanPos[2] };
  resetTrafficAudioProbe(probe);
  cars.update(0, rejectFrustum, () => false, sedanAnchor, probe);
  assert.equal(probe.hasNearest, true);
  assert.equal(probe.carIsBus, false, 'anchor directly on a moving sedan must set carIsBus = false');
  assert.ok(probe.nearestDistSq < 1e-4, `expected ~0 distSq on sedan, got ${probe.nearestDistSq}`);
  cars.dispose();

  // 4. Stationary cars queued at a red signal (velocity <= 1.5 m/s) are ignored
  const crossEnv = createEnv();
  crossEnv.uTime.value = 25; // All-red clearance interval for cross at (0, 0) (phase 0 & 26 both red at t=25)
  const crossLines = [
    { kind: 0, attr: 4, pts: new Float32Array([-500, 0, 0, 0]) },
    { kind: 0, attr: 4, pts: new Float32Array([0, 0, 500, 0]) },
    { kind: 0, attr: 4, pts: new Float32Array([0, -500, 0, 0]) },
    { kind: 0, attr: 4, pts: new Float32Array([0, 0, 0, 500]) },
  ];
  const crossGen = buildVoxelCarsSteps(crossEnv, rig, hf, crossLines, 1.0);
  let crossStep = crossGen.next();
  while (!crossStep.done) crossStep = crossGen.next();
  const crossCars = crossStep.value;

  // Step while holding red signal so inbound vehicles queue behind stop lines at v = 0
  for (let k = 0; k < 100; k++) crossCars.update(0.1);
  const snapshotAll = () => {
    const pts = [];
    for (const m of crossCars.group.children) {
      if (!(m instanceof THREE.InstancedMesh)) continue;
      const arr = m.geometry.getAttribute('iPos').array;
      for (let i = 0; i < m.count; i++) {
        pts.push([arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]]);
      }
    }
    return pts;
  };
  const beforePts = snapshotAll();
  crossCars.update(0.1);
  const afterPts = snapshotAll();
  // Find a confirmed stationary car (displacement < 0.01 m over 0.1 s => velocity < 0.1 m/s)
  let stoppedCar = null;
  for (const a of afterPts) {
    if (Math.hypot(a[0], a[2]) > 80) continue;
    const matched = beforePts.some((b) => Math.hypot(a[0] - b[0], a[2] - b[2]) < 0.01);
    if (matched) {
      stoppedCar = a;
      break;
    }
  }
  assert.ok(stoppedCar, 'expected at least one vehicle queued stationary at the red signal');

  resetTrafficAudioProbe(probe);
  crossCars.update(0, rejectFrustum, () => false, { x: stoppedCar[0], y: stoppedCar[1], z: stoppedCar[2] }, probe);
  if (probe.hasNearest) {
    assert.ok(probe.carSpeed > 1.5, 'any reported car must be moving > 1.5 m/s');
    const distFromStopped = Math.hypot(probe.carX - stoppedCar[0], probe.carZ - stoppedCar[2]);
    assert.ok(
      distFromStopped > 1.0,
      `stationary car at anchor must be ignored, but probe matched at dist=${distFromStopped.toFixed(3)} m`,
    );
  }
  crossCars.dispose();

  // 5. Merging core + regional traffic systems into a single shared TrafficAudioProbe
  const coreCars = buildCars([{ kind: 0, attr: 4, pts: new Float32Array([0, 0, 600, 0, 1200, 0]) }], 0.8);
  const regionalCars = buildCars([{ kind: 0, attr: 4, pts: new Float32Array([0, 100, 600, 100, 1200, 100]) }], 0.8);
  coreCars.update(1 / 60);
  regionalCars.update(1 / 60);

  const sharedAnchor = { x: 600, y: 40, z: 85 }; // closer to regional (z=100) while core (z=0) is ~85 m away
  const probeCore = createTrafficAudioProbe();
  const probeRegional = createTrafficAudioProbe();
  const probeMergedAB = createTrafficAudioProbe();
  const probeMergedBA = createTrafficAudioProbe();

  coreCars.update(0, rejectFrustum, () => false, sharedAnchor, probeCore);
  regionalCars.update(0, rejectFrustum, () => false, sharedAnchor, probeRegional);
  assert.equal(probeCore.hasNearest, true);
  assert.equal(probeRegional.hasNearest, true);
  assert.ok(probeRegional.nearestDistSq < probeCore.nearestDistSq, 'regional should be closer to sharedAnchor');

  // Order A -> B (farther core first, then closer regional replaces nearest)
  coreCars.update(0, rejectFrustum, () => false, sharedAnchor, probeMergedAB);
  regionalCars.update(0, rejectFrustum, () => false, sharedAnchor, probeMergedAB);
  assert.ok(Math.abs(probeMergedAB.flowDensity - Math.min(1, probeCore.flowDensity + probeRegional.flowDensity)) < 1e-9);
  assert.equal(probeMergedAB.nearestDistSq, probeRegional.nearestDistSq);
  assert.equal(probeMergedAB.carX, probeRegional.carX);
  assert.equal(probeMergedAB.carZ, probeRegional.carZ);

  // Order B -> A (closer regional first, then farther core merges flow but preserves closer nearest)
  regionalCars.update(0, rejectFrustum, () => false, sharedAnchor, probeMergedBA);
  coreCars.update(0, rejectFrustum, () => false, sharedAnchor, probeMergedBA);
  assert.ok(Math.abs(probeMergedBA.flowDensity - Math.min(1, probeCore.flowDensity + probeRegional.flowDensity)) < 1e-9);
  assert.equal(probeMergedBA.nearestDistSq, probeRegional.nearestDistSq);
  assert.equal(probeMergedBA.carX, probeRegional.carX);
  assert.equal(probeMergedBA.carZ, probeRegional.carZ);

  coreCars.dispose();
  regionalCars.dispose();
});
