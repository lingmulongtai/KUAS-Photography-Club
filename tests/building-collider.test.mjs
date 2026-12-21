import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import * as THREE from 'three';
import { ATC_TOWERS } from '../src/scripts/hero/airports-data.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';

let extractorPromise;
function loadExtractor() {
  extractorPromise ??= build({
    entryPoints: ['src/scripts/hero/mesh-collider-extract.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['three'],
    write: false,
  }).then((res) => {
    const mod = { exports: {} };
    new Function('exports', 'require', 'module', res.outputFiles[0].text)(mod.exports, createRequire(import.meta.url), mod);
    return mod.exports;
  });
  return extractorPromise;
}

test('rotated OBB building collides cleanly on walls and roof, and clears open streets', () => {
  const world = createBuildingColliderWorld();
  // Building rotated 45 deg: 20 m wide along u=(cos45,sin45), 10 m deep along v=(-sin45,cos45), height 40 m on ground 40 m.
  const angle = Math.PI / 4;
  world.registerPrimitiveSource('rotated', [
    { kind: 'obb', x: 100, z: 100, hx: 10, hz: 5, angle, yBase: 38, yTop: 80 },
  ]);

  // Point just outside the long face (along v = (-sin45, cos45), distance 5.5 m from center) with radius 1.8 m -> collides along +v!
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const pSide = { x: 100 - s * 5.5, y: 60, z: 100 + c * 5.5 };
  const sideRes = world.resolveSphere(pSide, 1.8, { verticalRadius: 1.0 });
  assert.equal(sideRes.hit, true);
  assert.equal(sideRes.hitSide, true);
  assert.equal(sideRes.hitTop, false);
  // Outward normal should point along +v = (-s, 0, c)
  assert.ok(sideRes.nx * -s + sideRes.nz * c > 0.98, `expected normal along +v, got (${sideRes.nx}, ${sideRes.nz})`);
  // After push-out, local v coordinate must be >= hz + radius = 6.8 m
  const postV = -(pSide.x - 100) * s + (pSide.z - 100) * c;
  assert.ok(postV >= 6.8 - 1e-3, `expected pushed outside face (>=6.8), got ${postV.toFixed(3)}`);
  // Elevation should stay level on side collision (no sudden jump onto roof!)
  assert.ok(Math.abs(pSide.y - 60) < 1e-4, `side hit must not warp Y: y=${pSide.y}`);

  // Point grazing top rooftop (y = 80.5 m with vertical radius 1.0 m) -> pushes cleanly upward to 81.0 m
  const pTop = { x: 100, y: 80.5, z: 100 };
  const topRes = world.resolveSphere(pTop, 1.8, { verticalRadius: 1.0 });
  assert.equal(topRes.hit, true);
  assert.equal(topRes.hitTop, true);
  assert.ok(pTop.y >= 81.0 - 1e-3, `expected roof clearance >=81, got ${pTop.y}`);
  assert.equal(topRes.roofY, 80);

  // Point flying over the roof by 2.5 m -> zero collision (zero bouncing!)
  const pClear = { x: 100, y: 82.5, z: 100 };
  const clearRes = world.resolveSphere(pClear, 1.8, { verticalRadius: 1.0 });
  assert.equal(clearRes.hit, false);
  assert.equal(pClear.y, 82.5);
});

test('concave L-shaped polygon building collides on walls while keeping inner courtyard clear', () => {
  const world = createBuildingColliderWorld();
  // L-shaped footprint: [0..40, 0..40] minus courtyard [20..40, 20..40]
  const ring = new Float32Array([0, 0, 40, 0, 40, 20, 20, 20, 20, 40, 0, 40]);
  world.registerPrimitiveSource('l-building', [
    { kind: 'poly', ring, yBase: 0, yTop: 50 },
  ]);

  // Inside the open courtyard (30, 30) -> completely clear!
  const courtyard = { x: 30, y: 20, z: 30 };
  assert.equal(world.resolveSphere(courtyard, 2.0).hit, false);
  assert.equal(world.roofHeightAt(30, 30, 0.5), null);

  // Inside solid west wing (10, 30) -> roof height is 50 and sphere collides!
  assert.equal(world.roofHeightAt(10, 30, 0.5), 50);
  const insideWall = { x: 19.2, y: 25, z: 30 };
  const res = world.resolveSphere(insideWall, 2.0);
  assert.equal(res.hit, true);
  assert.equal(res.hitSide, true);
  assert.ok(insideWall.x >= 22.0 - 1e-3, `expected push out into courtyard (x>=22), got ${insideWall.x}`);
});

test('cylinder tower and elevated torii gate allow flying under lintel while blocking pillars and beam', () => {
  const world = createBuildingColliderWorld();
  // Torii gate: two pillars at x=+-9.1, beam from y=16.5..24.2
  world.registerPrimitiveSource('torii', [
    { kind: 'cylinder', x: -9.1, z: 0, r: 2.0, yBase: 0, yTop: 22 },
    { kind: 'cylinder', x: 9.1, z: 0, r: 2.0, yBase: 0, yTop: 22 },
    { kind: 'aabb', minX: -17, maxX: 17, minZ: -1.8, maxZ: 1.8, minY: 16.5, maxY: 24.2, elevated: true },
  ]);

  // Flying right through center under lintel (x=0, y=10, z=0) -> clear!
  const under = { x: 0, y: 10, z: 0 };
  assert.equal(world.resolveSphere(under, 1.8, { verticalRadius: 1.0 }).hit, false);

  // Hitting the underside of the lintel (x=0, y=16.0) -> pushed downward!
  const hitBeam = { x: 0, y: 16.0, z: 0 };
  const beamRes = world.resolveSphere(hitBeam, 1.8, { verticalRadius: 1.0 });
  assert.equal(beamRes.hit, true);
  assert.equal(beamRes.hitBottom, true);
  assert.ok(hitBeam.y <= 15.5 + 1e-3, `expected push below lintel (<=15.5), got ${hitBeam.y}`);

  // Hitting right pillar (x=7.5, y=10, z=0) -> pushed radially left toward center!
  const hitPillar = { x: 7.5, y: 10, z: 0 };
  const pillarRes = world.resolveSphere(hitPillar, 1.8, { verticalRadius: 1.0 });
  assert.equal(pillarRes.hit, true);
  assert.equal(pillarRes.hitSide, true);
  assert.ok(hitPillar.x <= 9.1 - 2.0 - 1.8 + 1e-3, `expected pushed clear of pillar, got x=${hitPillar.x}`);
});

test('swept sphere prevents fast flight tunneling through thin skyscraper walls', () => {
  const world = createBuildingColliderWorld();
  // Thin 4 m wall at z = 0 (x in [-40, 40], y in [0, 120])
  world.registerPrimitiveSource('wall', [
    { kind: 'aabb', minX: -40, maxX: 40, minZ: -2, maxZ: 2, minY: 0, maxY: 120 },
  ]);

  // Fast 18 m single-frame jump straight through z = 0 from z = +9 to z = -9!
  const from = { x: 0, y: 50, z: 9 };
  const to = { x: 0, y: 50, z: -9 };
  const res = world.sweepSphere(from, to, 1.8, { verticalRadius: 1.0 });
  assert.equal(res.hit, true);
  assert.equal(res.hitSide, true);
  assert.ok(to.z >= 3.8 - 1e-3, `swept sphere must NOT tunnel through thin wall, got z=${to.z}`);
});

test('spring-arm raycast pulls chase camera in front of intervening building walls', () => {
  const world = createBuildingColliderWorld();
  // Wall sitting between eagle (z=0) and chase camera (z=12) at z = [5, 9]
  world.registerPrimitiveSource('wall', [
    { kind: 'aabb', minX: -20, maxX: 20, minZ: 5, maxZ: 9, minY: 0, maxY: 80 },
  ]);

  const hit = world.raycastSpringArm({ x: 0, y: 30, z: 0 }, { x: 0, y: 32, z: 12 }, 0.9);
  assert.equal(hit.hit, true);
  assert.ok(hit.z <= 4.15 && hit.z >= 3.9, `expected camera pulled cleanly in front of wall (~4.1), got z=${hit.z}`);
  assert.ok(hit.nz < -0.9, `expected outward normal pointing back toward eagle (-Z), got nz=${hit.nz}`);

  // When eagle & camera are above the wall (y=90), line of sight is unobstructed!
  const clear = world.raycastSpringArm({ x: 0, y: 90, z: 0 }, { x: 0, y: 92, z: 12 }, 0.9);
  assert.equal(clear.hit, false);
  assert.equal(clear.t, 1);
});

test('packed CSR box-grid source handles thousands of buildings accurately and unregisters cleanly', () => {
  const world = createBuildingColliderWorld();
  const boxes = [];
  // Build a 100 x 100 city block grid (10,000 houses) spaced 24 m apart with 12 m x 12 m footprints (12 m streets!)
  for (let gx = 0; gx < 100; gx++) {
    for (let gz = 0; gz < 100; gz++) {
      boxes.push({
        x: gx * 24,
        z: gz * 24,
        w: 12,
        d: 12,
        angle: 0,
        h: 25,
        ground: 0,
        kind: 1,
      });
    }
  }
  const t0 = performance.now();
  world.registerBoxGridSource('city-10k', [-20, -20, 2420, 2420], boxes, [], () => 40);
  const buildMs = performance.now() - t0;
  assert.ok(buildMs < 500, `building 10k CSR grid should be fast, took ${buildMs.toFixed(1)} ms`);

  // Middle of open 12 m street between x=240 (edge 246) and x=264 (edge 258) -> x=252 is completely clear!
  const street = { x: 252, y: 52, z: 240 };
  assert.equal(world.resolveSphere(street, 1.8).hit, false);
  assert.equal(world.roofHeightAt(252, 240, 0.5), null);

  // Hitting the building at (240, 240) (roof = 40 + 25 = 65 m)
  assert.ok(Math.abs(world.roofHeightAt(240, 240, 0.5) - 65) < 0.2);
  const hitHouse = { x: 245.5, y: 55, z: 240 };
  const hitRes = world.resolveSphere(hitHouse, 1.8);
  assert.equal(hitRes.hit, true);
  assert.ok(hitHouse.x >= 247.7, `expected pushed outside house wall (>=247.8), got ${hitHouse.x}`);

  // Unregister releases source cleanly
  world.unregisterSource('city-10k');
  assert.equal(world.sourceCount, 0);
  assert.equal(world.resolveSphere({ x: 240, y: 55, z: 240 }, 1.8).hit, false);
});

test('landmark colliders match Kyoto Tower, Heian Torii archway, Abeno Harukas 300 m, Tsutenkaku, and ATC towers', async () => {
  const {
    abenoHarukasColliders,
    atcTowerColliders,
    heianToriiColliders,
    kyotoTowerColliders,
    tsutenkakuColliders,
  } = await loadExtractor();
  const world = createBuildingColliderWorld();
  const flat = () => 20;

  world.registerPrimitiveSource('kyoto-tower', kyotoTowerColliders({ x: 0, y: 40, z: 0 }));
  // Hitting white shaft at y = 100 m (60 m above base, radius 6.4 m) blocks entry; flying outside at x = 12 m clears it!
  assert.equal(world.resolveSphere({ x: 6, y: 100, z: 0 }, 1.8).hit, true);
  assert.equal(world.resolveSphere({ x: 14, y: 100, z: 0 }, 1.8).hit, false);
  // Observation deck at y = 140 m (100 m above base, radius 12.8 m) hits at x = 12 m!
  assert.equal(world.resolveSphere({ x: 12, y: 140, z: 0 }, 1.8).hit, true);

  world.registerPrimitiveSource('heian-torii', heianToriiColliders({ x: 500, y: 50, z: 0 }));
  // Fly cleanly under the Heian Great Torii lintel (y = 58 m = 8 m above base), while hitting its pillars or upper beam!
  assert.equal(world.resolveSphere({ x: 500, y: 58, z: 0 }, 1.8, { verticalRadius: 1.0 }).hit, false);
  assert.equal(world.resolveSphere({ x: 509, y: 58, z: 0 }, 1.8, { verticalRadius: 1.0 }).hit, true);
  assert.equal(world.resolveSphere({ x: 500, y: 70, z: 0 }, 1.8, { verticalRadius: 1.0 }).hit, true);

  const harukas = abenoHarukasColliders(flat);
  assert.equal(harukas.length, 4);
  const maxHarukasTop = Math.max(...harukas.map((p) => ('yTop' in p ? p.yTop : p.maxY)));
  assert.ok(maxHarukasTop > 320, `expected Abeno Harukas top > 320 m (20 + 300), got ${maxHarukasTop}`);

  const tsutenkaku = tsutenkakuColliders(flat);
  assert.ok(tsutenkaku.length >= 8);
  const atc = atcTowerColliders(flat);
  assert.equal(atc.length, ATC_TOWERS.length);
});

test('mesh voxel extractor preserves twin-tower archways while blocking solid towers and skybridge', async () => {
  const { extractMeshVoxelColliders } = await loadExtractor();
  const group = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial();
  // Umeda Sky Building-like twin towers + elevated skybridge at y in [140, 155]
  const leftTower = new THREE.Mesh(new THREE.BoxGeometry(20, 155, 24), mat);
  leftTower.position.set(-28, 77.5, 0);
  const rightTower = new THREE.Mesh(new THREE.BoxGeometry(20, 155, 24), mat);
  rightTower.position.set(28, 77.5, 0);
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(76, 15, 24), mat);
  bridge.position.set(0, 147.5, 0);
  // Flat ground plaza that must be ignored
  const plaza = new THREE.Mesh(new THREE.BoxGeometry(120, 0.5, 120), mat);
  plaza.name = 'Plaza-ground';
  plaza.position.set(0, 0.25, 0);
  group.add(leftTower, rightTower, bridge, plaza);

  const world = createBuildingColliderWorld();
  const prims = extractMeshVoxelColliders(group, { cellXZ: 6, cellY: 6, skipNamePattern: /^Plaza-/i });
  assert.ok(prims.length > 0);
  world.registerPrimitiveSource('twin-towers', prims);

  // Flying right between the twin towers under the skybridge (x=0, y=70, z=0) -> completely open!
  assert.equal(world.resolveSphere({ x: 0, y: 70, z: 0 }, 1.8).hit, false);
  // Hitting the left tower wall (x=-20, y=70, z=0) -> solid hit!
  assert.equal(world.resolveSphere({ x: -20, y: 70, z: 0 }, 1.8).hit, true);
  // Hitting the elevated skybridge (x=0, y=148, z=0) -> solid hit!
  assert.equal(world.resolveSphere({ x: 0, y: 148, z: 0 }, 1.8).hit, true);
  // Above the roof (x=0, y=162, z=0) -> clear!
  assert.equal(world.resolveSphere({ x: 0, y: 162, z: 0 }, 1.8).hit, false);

  // Also test the voxelizer path directly with a merged high-tri twin-tower geometry (>16 tris)
  const mergedParts = [
    new THREE.BoxGeometry(20, 155, 24, 2, 2, 2).translate(-28, 77.5, 0),
    new THREE.BoxGeometry(20, 155, 24, 2, 2, 2).translate(28, 77.5, 0),
    new THREE.BoxGeometry(76, 15, 24, 2, 1, 2).translate(0, 147.5, 0),
  ];
  const mergedPositions = [];
  for (const g of mergedParts) {
    const nonIdx = g.index ? g.toNonIndexed() : g;
    const arr = nonIdx.getAttribute('position').array;
    for (let i = 0; i < arr.length; i++) mergedPositions.push(arr[i]);
  }
  const mergedGeo = new THREE.BufferGeometry();
  mergedGeo.setAttribute('position', new THREE.Float32BufferAttribute(mergedPositions, 3));
  const mergedGroup = new THREE.Group();
  mergedGroup.add(new THREE.Mesh(mergedGeo, mat));
  const voxelWorld = createBuildingColliderWorld();
  voxelWorld.registerPrimitiveSource('merged-twin', extractMeshVoxelColliders(mergedGroup, { cellXZ: 6, cellY: 6 }));
  assert.equal(voxelWorld.resolveSphere({ x: 0, y: 70, z: 0 }, 1.8).hit, false, 'merged archway must stay open');
  assert.equal(voxelWorld.resolveSphere({ x: -18.5, y: 70, z: 0 }, 1.8).hit, true, 'merged tower wall must block');
  assert.equal(voxelWorld.resolveSphere({ x: 0, y: 148, z: 0 }, 1.8).hit, true, 'merged skybridge must block');
});
