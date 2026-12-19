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
  buildVoxelVehicleRaw,
  buildVoxelVehicleGeometry,
  buildVoxelTrainCarRaw,
  buildVoxelTrainCarGeometry,
  buildVoxelCarsSteps,
  buildVoxelRailways,
} from '../src/scripts/hero/voxel/voxel-vehicles.ts';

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
    assert.ok(Math.abs(len - 1) < 1e-3, `${label}: non-unit normal (${nx},${ny},${nz})`);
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
