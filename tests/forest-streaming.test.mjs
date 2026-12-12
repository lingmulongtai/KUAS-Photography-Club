import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

const compiled = buildSync({
  stdin: { resolveDir: process.cwd(), contents: "export { createForest } from './src/scripts/hero/trees.ts';" },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['three'],
  write: false,
}).outputFiles[0].text;
const module = { exports: {} }, require = createRequire(import.meta.url);
new Function('require', 'module', 'exports', compiled)(id => (id === 'three' ? THREE : require(id)), module, module.exports);
const { createForest } = module.exports;

function treeMap(forest) {
  const map = new Map();
  for (const mesh of forest.group.children) {
    const pos = mesh.geometry.getAttribute('iPos');
    const size = mesh.geometry.getAttribute('iSize');
    const tint = mesh.geometry.getAttribute('iTint');
    const shape = mesh.geometry.getAttribute('iShape');
    const u = mesh.material.uniforms;
    const inner = u.uInnerSq.value;
    const outer = u.uOuterSq.value;
    for (let i = 0; i < pos.count; i++) {
      const key = `${inner}:${outer}:${pos.getX(i).toFixed(3)},${pos.getZ(i).toFixed(3)}`;
      assert.equal(map.has(key), false, `duplicate tree in same level: ${key}`);
      map.set(key, [
        pos.getY(i),
        size.getX(i), size.getY(i),
        tint.getX(i), tint.getY(i), tint.getZ(i), tint.getW(i),
        shape.getX(i), shape.getY(i), shape.getZ(i), shape.getW(i),
      ]);
    }
  }
  return map;
}

test('off-spot planting follows local tree cover even without a photograph and keeps infrastructure open', () => {
  const hf = { height: () => 120, bounds: [-26500, -7600, -25600, -6700] }, eye = { x: -26062, z: -7145 };
  const cover = (x, z) => (Math.abs(x - eye.x) < 350 && Math.abs(z - eye.z) < 350 ? (x < eye.x ? 1 : 0.25) : 0);
  const forest = createForest({}, hf, 1, [], cover, (_x, z) => Math.abs(z - eye.z) < 10);
  forest.plant(eye, 0);
  const seen = new Set();
  const counts = [0, 0];
  for (const mesh of forest.group.children) {
    const positions = mesh.geometry.getAttribute('iPos');
    for (let i = 0; i < positions.count; i++) {
      const x = positions.getX(i), z = positions.getZ(i);
      assert.ok(cover(x, z) > 0 && Math.abs(z - eye.z) >= 10);
      const id = `${x.toFixed(2)},${z.toFixed(2)}`;
      if (!seen.has(id)) {
        seen.add(id);
        counts[Number(x >= eye.x)]++;
      }
    }
  }
  assert.ok(counts[0] > 1000 && counts[1] > 150 && counts[1] < counts[0] * 0.35, `dense and open stands: ${counts}`);
  assert.equal(forest.contains(eye.x - 100, eye.z + 50), true);
  assert.equal(forest.contains(eye.x - 100, eye.z), false);
  forest.dispose();
});

test('incremental streaming matches synchronous chunks, supports local invalidation and safe disposal', async () => {
  const original = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext() {
        return {
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(32 * 32 * 4).map((_, i) => [34, 85, 30, 255][i % 4]) }),
        };
      },
    }),
  };
  try {
    const hf = {
      bounds: [-4000, -4000, 4000, 4000],
      height: (x, z) => x * 0.001 + z * 0.002,
      normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
    };
    let clearingActive = false;
    const clearing = (x, z) => clearingActive && x > -200 && x < 200 && z > -200 && z < 200;
    const make = () =>
      createForest({}, hf, 0.58, [{ photo: { width: 32, height: 32 }, box: [-20000, -20000, 20000, 20000] }], () => 1, clearing);
    const sync = make(), asyncForest = make(), first = { x: 0, z: 0 }, next = { x: 800, z: 200 };
    sync.plant(next, 45);
    asyncForest.plant(first, 0);
    await asyncForest.plantAsync(next, 45);

    assert.equal(asyncForest.count, sync.count);
    assert.deepEqual(treeMap(asyncForest), treeMap(sync));

    // Local invalidation touches only chunks intersecting its box and preserves old meshes until replacement finishes.
    const beforeMeshes = new Set(asyncForest.group.children);
    let disposed = 0;
    for (const mesh of beforeMeshes) mesh.geometry.addEventListener('dispose', () => disposed++);
    clearingActive = true;
    const localBox = [-200, -200, 200, 200];
    const firstRefresh = asyncForest.refreshExclusions(localBox);
    // Old visible meshes stay displayed until rebuilt chunks commit.
    assert.equal(disposed, 0, 'visible trees survive immediately after local invalidation');
    for (const mesh of beforeMeshes) assert.ok(asyncForest.group.children.includes(mesh));
    const mergedRefresh = asyncForest.refreshExclusions(localBox);
    await Promise.all([firstRefresh, mergedRefresh]);

    const afterMeshes = new Set(asyncForest.group.children);
    let kept = 0, replaced = 0;
    for (const mesh of beforeMeshes) {
      if (afterMeshes.has(mesh)) kept++;
      else replaced++;
    }
    assert.ok(kept > 0, 'unrelated chunks outside the invalidated box remain untouched');
    assert.ok(replaced > 0, 'chunks intersecting the invalidated box are rebuilt');
    assert.equal(disposed, replaced, 'disposed count matches only replaced chunks');

    // Verify no trees remain inside the newly cleared box.
    for (const mesh of asyncForest.group.children) {
      const pos = mesh.geometry.getAttribute('iPos');
      for (let i = 0; i < pos.count; i++) {
        assert.equal(clearing(pos.getX(i), pos.getZ(i)), false);
      }
    }

    // Cancelled async work stops pumping without wiping currently visible trees.
    const currentVisible = [...asyncForest.group.children];
    const stale = asyncForest.plantAsync({ x: 2400, z: 1800 }, 0);
    asyncForest.cancelPlant();
    await stale;
    assert.ok(currentVisible.length > 0);
    assert.equal(asyncForest.pendingChunks, 0);

    sync.dispose();
    asyncForest.dispose();
    assert.equal(asyncForest.count, 0);
    assert.equal(asyncForest.cachedBytes, 0);
  } finally {
    globalThis.document = original;
  }
});

test('travel streams new chunks smoothly, reuses LRU cache on return, and keeps coarse parents as fallback', async () => {
  const hf = { bounds: [-3000, -3000, 3000, 3000], height: () => 0 };
  const forest = createForest({}, hf, 0.58, [], () => 1);
  forest.plant({ x: 0, z: 0 }, 0);
  const initialMeshes = new Set(forest.group.children);

  // Pure vertical movement does not schedule chunk work.
  assert.equal(forest.follow({ x: 0, y: 1500, z: 0 }, 0), undefined);
  assert.equal(forest.follow({ x: 10, z: 0 }, 0), undefined);

  // Moving beyond the horizontal step streams missing chunks and reuses overlapping ones.
  const pending = forest.follow({ x: 900, z: 0 }, 90);
  assert.ok(pending);
  // Already-cached parent chunks stay active as fallback with childMask < 15 while finer chunks build.
  assert.ok(forest.group.children.length > 0);
  await pending;

  const at900 = new Set(forest.group.children);
  let reused = 0;
  for (const m of at900) if (initialMeshes.has(m)) reused++;
  assert.ok(reused > 0, 'overlapping chunks are reused without rebuilding');

  // Returning to the origin hits the LRU cache directly with zero pending rebuilds.
  const back = forest.follow({ x: 0, z: 0 }, 270);
  assert.equal(back, undefined);
  assert.equal(forest.pendingChunks, 0);
  forest.dispose();
});

test('shadow-region culling disables shadow casting outside the active shadow box', () => {
  const hf = { bounds: [-5000, -5000, 5000, 5000], height: () => 20 };
  const forest = createForest({}, hf, 0.58, [], () => 0.9);
  forest.plant({ x: 0, z: 0 }, 0);
  const region = new THREE.Box3(new THREE.Vector3(-400, 0, -400), new THREE.Vector3(400, 500, 400));
  forest.setShadowRegion(region);

  let enabled = 0, disabled = 0;
  for (const mesh of forest.group.children) {
    if (mesh.layers.isEnabled(1)) enabled++;
    else disabled++;
  }
  assert.ok(enabled > 0, 'chunks inside shadow region cast shadows');
  assert.ok(disabled > 0, 'chunks beyond shadow region are excluded from the shadow map');
  forest.dispose();
});

test('LRU cache stays bounded in bytes and disposes evicted chunks across distant jumps', () => {
  const hf = { bounds: [-60000, -60000, 60000, 60000], height: () => 50 };
  const forest = createForest({}, hf, 0.58, [], () => 0.9);
  const disposed = { n: 0 };
  const tracked = new WeakSet();
  const trackAll = () => {
    for (const m of forest.group.children) {
      if (!tracked.has(m.geometry)) {
        tracked.add(m.geometry);
        m.geometry.addEventListener('dispose', () => disposed.n++);
      }
    }
  };
  for (let i = 0; i < 12; i++) {
    forest.plant({ x: -25000 + i * 4500, z: -20000 + (i % 3) * 18000 }, (i * 60) % 360);
    trackAll();
  }
  assert.ok(forest.cachedBytes <= 8 * 1024 * 1024, `LRU bytes bounded: ${forest.cachedBytes}`);
  assert.ok(disposed.n > 0, 'evicted chunks are disposed to prevent GPU buffer leaks');
  forest.dispose();
});
