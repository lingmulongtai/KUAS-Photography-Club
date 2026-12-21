import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { LINE, RAIL } from '../src/scripts/hero/lines-data.ts';
import { prepareSteps } from '../src/scripts/hero/task-yield.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  buildVoxelTreeTemplates,
  prewarmVoxelTreeTemplatesAsync,
} from '../src/scripts/hero/voxel/voxel-trees.ts';
import {
  VOXEL_TRAIN_LIVERIES,
  VOXEL_VEHICLE_TYPES,
  buildVoxelCarsSteps,
  buildVoxelRailways,
  buildVoxelRailwaysAsync,
  buildVoxelTrainCarGeometry,
  buildVoxelVehicleGeometry,
} from '../src/scripts/hero/voxel/voxel-vehicles.ts';

function disposeGroup(group) {
  const mats = new Set();
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      if (Array.isArray(obj.material)) {
        for (const m of obj.material) mats.add(m);
      } else if (obj.material) {
        mats.add(obj.material);
      }
    }
  });
  for (const m of mats) m.dispose();
}

function summarizeRailways(rails) {
  const meshes = rails.group.children.filter((c) => c instanceof THREE.Mesh);
  const trains = meshes.filter((c) => c instanceof THREE.InstancedMesh);
  return {
    childCount: rails.group.children.length,
    meshCount: meshes.length,
    trainBatchCount: trains.length,
    meshes: meshes.map((m) => ({
      name: m.name,
      isInstanced: m instanceof THREE.InstancedMesh,
      count: m instanceof THREE.InstancedMesh ? m.count : 1,
      slots: m instanceof THREE.InstancedMesh ? m.instanceMatrix.count : 1,
      vertCount: m.geometry.getAttribute('position').count,
      indexCount: m.geometry.index ? m.geometry.index.count : 0,
    })),
  };
}

test('prewarmVoxelTreeTemplatesAsync yields cooperatively and matches cold buildVoxelTreeTemplates() across all 19 templates', async () => {
  let yields = 0;
  const yieldSlice = async () => {
    yields++;
    await Promise.resolve();
  };

  // Concurrent calls share the single cooperative prewarm pass
  const p1 = prewarmVoxelTreeTemplatesAsync(yieldSlice);
  const p2 = prewarmVoxelTreeTemplatesAsync(yieldSlice);
  await Promise.all([p1, p2]);

  // 19 templates with explicit yieldSlice yields at least once every 2 templates (>= 9 yields)
  assert.ok(yields >= 9, `expected >= 9 cooperative yields across 19 templates, got ${yields}`);

  // Repeat prewarm once warm skips all 19 already-cached templates with 0 yields
  let warmYields = 0;
  await prewarmVoxelTreeTemplatesAsync(async () => {
    warmYields++;
  });
  assert.equal(warmYields, 0, 'warm prewarm must skip all already-cached templates');

  const warmed = buildVoxelTreeTemplates();
  // Import an isolated cold module instance to compare against cold synchronous construction
  const coldMod = await import('../src/scripts/hero/voxel/voxel-trees.ts?cold-sync-reference');
  const syncCold = coldMod.buildVoxelTreeTemplates();

  const warmedNames = Object.keys(warmed);
  const coldNames = Object.keys(syncCold);
  assert.equal(warmedNames.length, 19, `expected 19 templates, got ${warmedNames.length}`);
  assert.deepEqual(warmedNames, coldNames, 'template keys and order must match exactly');

  for (const name of warmedNames) {
    const w = warmed[name];
    const c = syncCold[name];
    assert.equal(
      w.geometry.getAttribute('position').count,
      c.geometry.getAttribute('position').count,
      `${name}: vertex count mismatch`,
    );
    assert.equal(
      w.geometry.index.count,
      c.geometry.index.count,
      `${name}: index count mismatch`,
    );
    assert.equal(w.naturalRadius, c.naturalRadius, `${name}: naturalRadius mismatch`);
    assert.equal(w.naturalHeight, c.naturalHeight, `${name}: naturalHeight mismatch`);
    assert.equal(w.raw.triangleCount, c.raw.triangleCount, `${name}: triangleCount mismatch`);
  }

  // Disposal safety: disposing all warmed geometries leaves cache intact for subsequent builds
  for (const tpl of Object.values(warmed)) tpl.geometry.dispose();
  const rebuilt = buildVoxelTreeTemplates();
  for (const name of warmedNames) {
    assert.notStrictEqual(rebuilt[name].geometry, warmed[name].geometry);
    assert.equal(
      rebuilt[name].geometry.getAttribute('position').count,
      syncCold[name].geometry.getAttribute('position').count,
      `${name}: rebuilt vertex count mismatch after dispose`,
    );
    assert.equal(
      rebuilt[name].geometry.index.count,
      syncCold[name].geometry.index.count,
      `${name}: rebuilt index count mismatch after dispose`,
    );
    rebuilt[name].geometry.dispose();
    syncCold[name].geometry.dispose();
  }
});

test('buildVoxelCarsSteps yields cleanly across vehicle archetypes and preserves cached vehicle meshes across dispose + rebuild', async () => {
  // 1. Cold step-level generator yields across all 5 vehicle archetypes + prepareSteps + dispose + rebuild
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const lines = [
    { kind: LINE.road, attr: 3, pts: new Float32Array([0, 0, 400, 0, 800, 0, 1200, 0]) },
    { kind: LINE.road, attr: 4, pts: new Float32Array([0, 60, 600, 60, 1200, 60]) },
  ];

  const gen = buildVoxelCarsSteps(env, rig, hf, lines, 0.8);
  let yieldCount = 0;
  let step = gen.next();
  while (!step.done) {
    yieldCount++;
    step = gen.next();
  }
  const cars1 = step.value;
  // Minimum yields: junctions (2) + before batches (1) + 5 archetypes (5) + after batches (1) + after update(0) (1) = 10+
  assert.ok(yieldCount >= 9, `expected >= 9 generator yields across vehicle archetypes, got ${yieldCount}`);

  const meshes1 = cars1.group.children.filter((c) => c instanceof THREE.InstancedMesh);
  assert.equal(meshes1.length, 5);
  const sig1 = meshes1.map((m) => ({
    name: m.name,
    verts: m.geometry.getAttribute('position').count,
    indices: m.geometry.index.count,
    paintSum: m.geometry.getAttribute('aPaint').array.reduce((a, b) => a + b, 0),
  }));

  cars1.update(1 / 60);
  cars1.dispose();

  // Rebuild cooperatively via prepareSteps after dispose()
  const cars2 = await prepareSteps(buildVoxelCarsSteps(env, rig, hf, lines, 0.8), async () => {
    await Promise.resolve();
  });
  const meshes2 = cars2.group.children.filter((c) => c instanceof THREE.InstancedMesh);
  assert.equal(meshes2.length, 5);
  assert.equal(cars2.count, cars1.count);
  const sig2 = meshes2.map((m) => ({
    name: m.name,
    verts: m.geometry.getAttribute('position').count,
    indices: m.geometry.index.count,
    paintSum: m.geometry.getAttribute('aPaint').array.reduce((a, b) => a + b, 0),
  }));
  assert.deepEqual(sig2, sig1, 'rebuilt voxel car geometries & paint masks must match after dispose()');
  cars2.update(1 / 60);
  cars2.dispose();

  // 2. Direct vehicle raw cache & disposal safety (including PAINT_SENTINEL -> aPaint immutability)
  for (const type of VOXEL_VEHICLE_TYPES) {
    const first = buildVoxelVehicleGeometry(type);
    const second = buildVoxelVehicleGeometry(type);
    assert.strictEqual(first.raw, second.raw, `${type}: RawVoxelMesh must be cached at module scope`);
    assert.notStrictEqual(first.geometry, second.geometry, `${type}: geometry wrapper must be fresh`);

    const paint1 = Array.from(first.geometry.getAttribute('aPaint').array);
    const col1 = Array.from(first.geometry.getAttribute('aColor').array);
    const paintedVerts = paint1.filter((v) => v > 0.5).length;
    if (type !== 'bus') {
      assert.ok(paintedVerts > 0, `${type}: expected painted body vertices in aPaint`);
    }

    first.geometry.dispose();

    const third = buildVoxelVehicleGeometry(type);
    assert.strictEqual(third.raw, first.raw, `${type}: cache entry must survive dispose()`);
    assert.equal(
      third.geometry.getAttribute('position').count,
      second.geometry.getAttribute('position').count,
      `${type}: vertex count must survive dispose()`,
    );
    assert.equal(
      third.geometry.index.count,
      second.geometry.index.count,
      `${type}: index count must survive dispose()`,
    );
    assert.deepEqual(
      Array.from(third.geometry.getAttribute('aPaint').array),
      paint1,
      `${type}: aPaint mask must remain intact after cache reuse + dispose()`,
    );
    assert.deepEqual(
      Array.from(third.geometry.getAttribute('aColor').array),
      col1,
      `${type}: aColor must remain intact after cache reuse + dispose()`,
    );
    second.geometry.dispose();
    third.geometry.dispose();
  }
});

test('buildVoxelRailwaysAsync invokes yieldSlice, matches sync buildVoxelRailways counts, and survives dispose + rebuild', async () => {
  const routes = [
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
      id: 'keihan-main',
      points: [[0, 40], [500, 40], [1000, 40], [1500, 40]],
      states: [0, 0, 0, 0],
      tracks: [2, 2, 2, 2],
      stations: [{ code: 'keihan-1', distance: 650 }],
      color: '#1b6b3a',
      cars: 4,
      carLength: 18,
    },
    {
      id: 'jr-tokaido',
      points: [[0, 80], [600, 80], [1200, 80], [1800, 80]],
      states: [0, 1, 1, 0],
      tracks: [2, 2, 2, 2],
      stations: [{ code: 'jr-1', distance: 900 }],
      color: '#1256a3',
      cars: 4,
      carLength: 18,
    },
    {
      id: 'jr-shinkansen',
      points: [[0, 130], [800, 130], [1600, 130]],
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
  ];
  const network = [
    {
      kind: LINE.rail,
      attr: RAIL.siding | RAIL.standardGauge,
      pts: new Float32Array([100, -20, 400, -20, 700, -20]),
    },
  ];

  // 1. Cold buildVoxelRailwaysAsync yields across all 5 Kyoto liveries & matches sync buildVoxelRailways
  const envAsync = createEnv();
  const rigAsync = new VoxelLightRig();
  let asyncYields = 0;
  const asyncRails = await buildVoxelRailwaysAsync(
    envAsync,
    rigAsync,
    () => 40,
    routes,
    false,
    network,
    undefined,
    {
      yieldSlice: async () => {
        asyncYields++;
        await Promise.resolve();
      },
    },
  );
  assert.ok(asyncYields >= 5, `expected >= 5 yields across all 5 Kyoto train liveries, got ${asyncYields}`);

  const envSync = createEnv();
  const rigSync = new VoxelLightRig();
  const syncRails = buildVoxelRailways(envSync, rigSync, () => 40, routes, false, network);

  const summaryAsync = summarizeRailways(asyncRails);
  const summarySync = summarizeRailways(syncRails);
  assert.deepEqual(summaryAsync, summarySync, 'buildVoxelRailwaysAsync must match sync buildVoxelRailways identically');
  assert.equal(summaryAsync.trainBatchCount, 13, 'expected 4 liveries x 3 roles + 1 randen front = 13 train batches');
  assert.equal(rigAsync.lightCount, rigSync.lightCount, 'station point lights must match sync build');

  asyncRails.update(1.25);
  syncRails.update(1.25);
  assert.deepEqual(summarizeRailways(asyncRails), summarizeRailways(syncRails), 'post-update train counts must match');

  // Dispose both scenes completely and rebuild via buildVoxelRailwaysAsync to confirm cache integrity
  disposeGroup(asyncRails.group);
  disposeGroup(syncRails.group);

  const envRebuild = createEnv();
  const rigRebuild = new VoxelLightRig();
  let rebuildYields = 0;
  const rebuiltRails = await buildVoxelRailwaysAsync(
    envRebuild,
    rigRebuild,
    () => 40,
    routes,
    false,
    network,
    undefined,
    {
      yieldSlice: async () => {
        rebuildYields++;
        await Promise.resolve();
      },
    },
  );
  assert.ok(rebuildYields >= 5, `expected >= 5 yields on rebuilt railways, got ${rebuildYields}`);
  rebuiltRails.update(1.25);
  assert.deepEqual(
    summarizeRailways(rebuiltRails),
    summarizeRailways(syncRails),
    'rebuilt async railways after dispose() must match identically',
  );
  disposeGroup(rebuiltRails.group);

  // 2. Direct train car raw cache & disposal safety across all 5 Kyoto liveries
  for (const livery of VOXEL_TRAIN_LIVERIES) {
    const roles = livery === 'randen' ? ['front'] : ['front', 'middle', 'rear'];
    for (const role of roles) {
      const a = buildVoxelTrainCarGeometry(livery, role);
      const b = buildVoxelTrainCarGeometry(livery, role);
      assert.strictEqual(a.raw, b.raw, `${livery}:${role}: train RawVoxelMesh must be cached`);
      assert.notStrictEqual(a.geometry, b.geometry, `${livery}:${role}: geometry wrapper must be fresh`);
      const vertCount = a.geometry.getAttribute('position').count;
      const indexCount = a.geometry.index.count;
      a.geometry.dispose();

      const c = buildVoxelTrainCarGeometry(livery, role);
      assert.strictEqual(c.raw, a.raw, `${livery}:${role}: cache must survive dispose()`);
      assert.equal(c.geometry.getAttribute('position').count, vertCount);
      assert.equal(c.geometry.index.count, indexCount);
      b.geometry.dispose();
      c.geometry.dispose();
    }
  }
});
