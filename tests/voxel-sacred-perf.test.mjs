import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { BUILDINGS_BOX } from '../src/scripts/hero/geo.ts';
import { finishSteps } from '../src/scripts/hero/task-yield.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { buildVoxelSacredLodSteps } from '../src/scripts/hero/voxel/voxel-sacred.ts';
import { tileXY } from '../src/scripts/kansai/coordinates.ts';
import { SACRED } from '../src/scripts/kansai/sacred-models.ts';
import { decodeSacredTile } from '../src/scripts/kansai/sacred-sites.ts';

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

function assertOutwardWinding(geometry, label) {
  const pos = geometry.getAttribute('position').array;
  const nrm = geometry.getAttribute('normal').array;
  const idx = geometry.getIndex().array;
  assert.ok(idx.length >= 3 && idx.length % 3 === 0, `${label}: expected indexed triangles`);
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const c = idx[i + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const dot = cx * nrm[a] + cy * nrm[a + 1] + cz * nrm[a + 2];
    assert.ok(dot > 0, `${label}: inverted or degenerate triangle at tri ${i / 3} (dot=${dot})`);
  }
}

function loadRealOrSyntheticKyotoSacred() {
  const indexUrl = new URL('../public/kansai/sacred/index.json', import.meta.url);
  if (existsSync(indexUrl)) {
    const idx = JSON.parse(readFileSync(indexUrl, 'utf8'));
    const west = 135.7595 + BUILDINGS_BOX[0] / 91284.17129262601;
    const east = 135.7595 + BUILDINGS_BOX[2] / 91284.17129262601;
    const north = 35.0036 - BUILDINGS_BOX[1] / 110940.6404266756;
    const south = 35.0036 - BUILDINGS_BOX[3] / 110940.6404266756;
    const [x0, y0] = tileXY(west, north, 12).map(Math.floor);
    const [x1, y1] = tileXY(east, south, 12).map(Math.floor);
    const out = [];
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const key = `${tx}/${ty}`;
        if (!idx.tiles?.[key]) continue;
        const gzUrl = new URL(`../public/kansai/sacred/${tx}-${ty}.json.gz`, import.meta.url);
        if (!existsSync(gzUrl)) continue;
        const rows = JSON.parse(gunzipSync(readFileSync(gzUrl)).toString('utf8'));
        for (const s of decodeSacredTile(tx, ty, rows)) {
          if (
            s.x >= BUILDINGS_BOX[0] &&
            s.x <= BUILDINGS_BOX[2] &&
            s.z >= BUILDINGS_BOX[1] &&
            s.z <= BUILDINGS_BOX[3]
          ) {
            out.push(s);
          }
        }
      }
    }
    if (out.length > 0) return { source: 'public/kansai/sacred', sites: out };
  }

  // Deterministic 3,851-site Kyoto fallback spanning BUILDINGS_BOX
  const sites = [];
  const kinds = [
    SACRED.temple,
    SACRED.temple,
    SACRED.temple,
    SACRED.temple,
    SACRED.shrine,
    SACRED.shrineVermilion,
    SACRED.pagoda,
    SACRED.gate,
    SACRED.torii,
    SACRED.toriiStone,
  ];
  for (let i = 0; i < 3851; i++) {
    const u = ((i * 733) % 10000) / 10000;
    const v = ((i * 1999) % 10000) / 10000;
    const kind = kinds[i % kinds.length];
    const isTorii = kind === SACRED.torii || kind === SACRED.toriiStone;
    const isPagoda = kind === SACRED.pagoda;
    sites.push({
      x: BUILDINGS_BOX[0] + u * (BUILDINGS_BOX[2] - BUILDINGS_BOX[0]),
      z: BUILDINGS_BOX[1] + v * (BUILDINGS_BOX[3] - BUILDINGS_BOX[1]),
      w: isTorii ? 6.5 : isPagoda ? 8.5 : 8 + (i % 20),
      d: isTorii ? 1.4 : isPagoda ? 8.5 : 6 + (i % 14),
      angle: ((i * 37) % 314) / 100,
      h: isTorii ? 6.5 : isPagoda ? (i % 2 === 0 ? 28 : 16) : 6 + (i % 12),
      kind,
      seed: ((i * 71.31) % 1000) / 1000,
    });
  }
  return { source: 'synthetic-3851', sites };
}

test('buildVoxelSacredLodSteps eager mode covers all 7 SACRED kinds, archetype variants, fixed skirt, and outward non-sloped normals', () => {
  const ground = () => 42;
  const env = createEnv();
  const rig = new VoxelLightRig();

  // Exercise every archetype combination across all 7 SACRED kinds
  const allArchetypeSites = [
    { x: 100, z: 100, w: 26, d: 18, angle: 0.3, h: 18, kind: SACRED.temple, seed: 0.2 },
    { x: 140, z: 100, w: 24, d: 16, angle: 1.1, h: 15, kind: SACRED.temple, seed: 0.85 },
    { x: 180, z: 100, w: 15, d: 11, angle: 0.0, h: 9.5, kind: SACRED.temple, seed: 0.4 },
    { x: 220, z: 100, w: 14, d: 10, angle: 2.2, h: 8.5, kind: SACRED.temple, seed: 0.78 },
    { x: 260, z: 100, w: 7.5, d: 7.5, angle: 0.6, h: 7.5, kind: SACRED.temple, seed: 0.15 },
    { x: 300, z: 100, w: 8.2, d: 8.0, angle: 1.7, h: 8.0, kind: SACRED.temple, seed: 0.9 },
    { x: 100, z: 160, w: 10, d: 8, angle: 0.25, h: 7.5, kind: SACRED.shrine, seed: 0.2 },
    { x: 140, z: 160, w: 11, d: 8.5, angle: 0.9, h: 8.0, kind: SACRED.shrine, seed: 0.52 },
    { x: 180, z: 160, w: 9.5, d: 7.5, angle: 1.4, h: 7.0, kind: SACRED.shrine, seed: 0.82 },
    { x: 220, z: 160, w: 12, d: 9, angle: 0.5, h: 8.5, kind: SACRED.shrineVermilion, seed: 0.3 },
    { x: 260, z: 160, w: 11, d: 8, angle: 2.4, h: 7.8, kind: SACRED.shrineVermilion, seed: 0.7 },
    { x: 100, z: 220, w: 9.5, d: 9.5, angle: 0.4, h: 30, kind: SACRED.pagoda, seed: 0.8 },
    { x: 140, z: 220, w: 9.0, d: 9.0, angle: 1.3, h: 26, kind: SACRED.pagoda, seed: 0.2 },
    { x: 180, z: 220, w: 6.5, d: 6.5, angle: 0.7, h: 17, kind: SACRED.pagoda, seed: 0.75 },
    { x: 220, z: 220, w: 6.0, d: 6.0, angle: 2.1, h: 15, kind: SACRED.pagoda, seed: 0.3 },
    { x: 100, z: 280, w: 13, d: 8, angle: 0.35, h: 12, kind: SACRED.gate, seed: 0.85 },
    { x: 140, z: 280, w: 12, d: 7.5, angle: 1.5, h: 10, kind: SACRED.gate, seed: 0.4 },
    { x: 180, z: 280, w: 8.5, d: 5.5, angle: 0.8, h: 6.5, kind: SACRED.gate, seed: 0.75 },
    { x: 220, z: 280, w: 7.5, d: 5.0, angle: 2.0, h: 6.0, kind: SACRED.gate, seed: 0.25 },
    { x: 260, z: 280, w: 7.5, d: 1.4, angle: 0.45, h: 7.5, kind: SACRED.torii, seed: 0.5 },
    { x: 300, z: 280, w: 6.0, d: 1.4, angle: 1.2, h: 6.0, kind: SACRED.toriiStone, seed: 0.5 },
  ];

  // Verify farTris < nearTris * 0.5 for EVERY individual SACRED kind
  for (const [kindName, kind] of Object.entries(SACRED)) {
    const subset = allArchetypeSites.filter((s) => s.kind === kind);
    assert.ok(subset.length > 0, `expected sample site for ${kindName}`);
    const lod = finishSteps(buildVoxelSacredLodSteps(subset, ground, env, rig, { lazyNear: false }));
    assert.equal(lod.group.children.length, 2, `${kindName}: expected 1 near + 1 far mesh`);
    const [nearMesh, farMesh] = lod.group.children;
    assertNoSlopedNormals(nearMesh.geometry.getAttribute('normal').array, `${kindName} near`);
    assertNoSlopedNormals(farMesh.geometry.getAttribute('normal').array, `${kindName} far`);
    assertOutwardWinding(nearMesh.geometry, `${kindName} near`);
    assertOutwardWinding(farMesh.geometry, `${kindName} far`);
    const nearTris = nearMesh.geometry.getIndex().count / 3;
    const farTris = farMesh.geometry.getIndex().count / 3;
    assert.ok(
      farTris < nearTris * 0.5,
      `${kindName}: expected farTris (${farTris}) < 50% of nearTris (${nearTris})`,
    );
    assert.ok(
      nearMesh.geometry.getIndex().array instanceof Uint16Array,
      `${kindName}: small block should use compact Uint16Array indices`,
    );
    lod.dispose();
  }

  // Verify fixed below-ground skirt invariance regardless of building height
  const shortTemple = { x: 0, z: 0, w: 14, d: 10, angle: 0.5, h: 5.0, kind: SACRED.temple, seed: 0.25 };
  const tallTemple = { x: 0, z: 0, w: 14, d: 10, angle: 0.5, h: 20.0, kind: SACRED.temple, seed: 0.25 };
  const lodShort = finishSteps(buildVoxelSacredLodSteps([shortTemple], ground, env, rig, { lazyNear: false }));
  const lodTall = finishSteps(buildVoxelSacredLodSteps([tallTemple], ground, env, rig, { lazyNear: false }));
  const shortBox = lodShort.group.children[0].geometry.boundingBox;
  const tallBox = lodTall.group.children[0].geometry.boundingBox;
  assert.ok(Math.abs(shortBox.min.y - tallBox.min.y) < 1e-4, 'below-ground skirt depth must not scale with building height');
  assert.ok(shortBox.min.y < 42 - 3.0, 'skirt must extend > 3 m below ground');
  assert.ok(Math.abs(shortBox.max.y - (42 + 5.0)) < 0.05, `short temple peak expected 47 m, got ${shortBox.max.y}`);
  assert.ok(Math.abs(tallBox.max.y - (42 + 20.0)) < 0.05, `tall temple peak expected 62 m, got ${tallBox.max.y}`);
  lodShort.dispose();
  lodTall.dispose();
});

test('buildVoxelSacredLodSteps lazyNear mode creates near on demand, fires callback, and evicts beyond 6000 m hysteresis', () => {
  const ground = () => 42;
  const env = createEnv();
  const rig = new VoxelLightRig();

  // Two distant 2.2 km blocks: Block A near (200, 200) containing all 7 SACRED kinds, Block B near (8000, 200)
  const blockASites = Object.values(SACRED).map((kind, i) => ({
    x: 150 + i * 35,
    z: 200,
    w: kind === SACRED.torii || kind === SACRED.toriiStone ? 7 : kind === SACRED.pagoda ? 9 : 14,
    d: kind === SACRED.torii || kind === SACRED.toriiStone ? 1.4 : kind === SACRED.pagoda ? 9 : 10,
    angle: 0.3 * i,
    h: kind === SACRED.pagoda ? 26 : kind === SACRED.torii || kind === SACRED.toriiStone ? 7 : 10,
    kind,
    seed: 0.35,
  }));
  const blockBSites = [
    { x: 8100, z: 200, w: 16, d: 12, angle: 0.4, h: 11, kind: SACRED.temple, seed: 0.8 },
    { x: 8150, z: 220, w: 10, d: 8, angle: 0.9, h: 8, kind: SACRED.shrineVermilion, seed: 0.2 },
  ];

  const createdNearMeshes = [];
  const lod = finishSteps(
    buildVoxelSacredLodSteps([...blockASites, ...blockBSites], ground, env, rig, {
      lazyNear: true,
      onNearMeshCreated: (mesh) => createdNearMeshes.push(mesh),
    }),
  );

  // 1. Initial state: ONLY 2 far meshes, ZERO near meshes
  assert.equal(lod.group.children.length, 2, 'lazyNear starts with far meshes only');
  assert.ok(lod.group.children.every((m) => m.name.includes('-far-') && m.visible === true));
  assert.equal(createdNearMeshes.length, 0);

  // 2. Distant eye (> 6000 m from both blocks): still zero near meshes created
  lod.updateLod({ x: 4000, y: 80, z: -9000 }, { tier: 4, groundY: 42 });
  assert.equal(lod.group.children.length, 2);
  assert.equal(createdNearMeshes.length, 0);

  // 3. Move close to Block A: materializes ONLY Block A near mesh and fires callback
  const switchedNearA = lod.updateLod({ x: 250, y: 70, z: 200 }, { tier: 4, groundY: 42 });
  assert.equal(switchedNearA, true);
  assert.equal(createdNearMeshes.length, 1, 'onNearMeshCreated fires once for Block A');
  assert.equal(lod.group.children.length, 3, '2 far meshes + 1 materialized near mesh');
  const nearA = createdNearMeshes[0];
  assert.ok(nearA instanceof THREE.Mesh);
  assert.equal(nearA.visible, true);
  const farA = lod.group.children.find((m) => m.name === nearA.name.replace('-near-', '-far-'));
  assert.ok(farA instanceof THREE.Mesh);
  assert.equal(farA.visible, false);
  assertNoSlopedNormals(nearA.geometry.getAttribute('normal').array, 'lazy near Block A');
  assertNoSlopedNormals(farA.geometry.getAttribute('normal').array, 'lazy far Block A');
  const nearATris = nearA.geometry.getIndex().count / 3;
  const farATris = farA.geometry.getIndex().count / 3;
  assert.ok(farATris < nearATris * 0.5, `lazy farTris (${farATris}) < 50% of nearTris (${nearATris})`);

  // 4. Intermediate distance (~2400 m from Block A, < 3200 m): switches to far WITHOUT evicting nearA
  const switchedMidFar = lod.updateLod({ x: 250, y: 70, z: 2600 }, { tier: 4, groundY: 42 });
  assert.equal(switchedMidFar, true);
  assert.equal(nearA.visible, false);
  assert.equal(farA.visible, true);
  assert.equal(lod.group.children.length, 3, 'near mesh stays cached within 3200 m hysteresis band');

  // Returning close reuses cached nearA without rebuilding or re-firing onNearMeshCreated
  const returnedNear = lod.updateLod({ x: 250, y: 70, z: 200 }, { tier: 4, groundY: 42 });
  assert.equal(returnedNear, true);
  assert.equal(createdNearMeshes.length, 1, 'cached near mesh reused without re-firing callback');
  assert.equal(nearA.visible, true);
  assert.equal(farA.visible, false);

  // 5. Move beyond 3200 m from Block A (first to intermediate 2400 m, then 3800 m): evicts & disposes nearA
  let nearADisposed = false;
  nearA.geometry.addEventListener('dispose', () => {
    nearADisposed = true;
  });
  lod.updateLod({ x: 250, y: 70, z: 2600 }, { tier: 4, groundY: 42 });
  assert.equal(nearADisposed, false, 'must not dispose before 3200 m');
  lod.updateLod({ x: 250, y: 70, z: 4000 }, { tier: 4, groundY: 42 });
  assert.equal(nearADisposed, true, 'must dispose near geometry beyond 3200 m');
  assert.equal(lod.group.children.length, 2, 'evicted near mesh removed from group');
  assert.equal(farA.visible, true);

  // 6. Flying back to Block A after eviction re-materializes near mesh cleanly
  const rebuiltNear = lod.updateLod({ x: 250, y: 70, z: 200 }, { tier: 4, groundY: 42 });
  assert.equal(rebuiltNear, true);
  assert.equal(createdNearMeshes.length, 2, 're-entering after eviction fires onNearMeshCreated again');
  assert.equal(lod.group.children.length, 3);

  // 7. dispose() cleans up all remaining meshes and renders subsequent updateLod a safe no-op
  lod.dispose();
  assert.equal(lod.group.children.length, 0);
  assert.equal(lod.updateLod({ x: 8100, y: 70, z: 200 }, { tier: 4, groundY: 42 }), false);
});

test('real Kyoto sacred performance regression (3,851 sites): lazyNear < 750 ms and eager < 1500 ms', (t) => {
  const { source, sites } = loadRealOrSyntheticKyotoSacred();
  assert.ok(sites.length >= 3000, `expected >= 3000 Kyoto sacred sites, got ${sites.length}`);

  const ground = () => 42;
  const env = createEnv();
  const rig = new VoxelLightRig();

  // Measure lazyNear: true
  const memLazy0 = process.memoryUsage();
  let lazyCreated = 0;
  const tLazy0 = performance.now();
  const lodLazy = finishSteps(
    buildVoxelSacredLodSteps(sites, ground, env, rig, {
      lazyNear: true,
      onNearMeshCreated: () => lazyCreated++,
    }),
  );
  const lazyMs = performance.now() - tLazy0;
  const memLazy1 = process.memoryUsage();

  const blockCount = lodLazy.group.children.length;
  assert.ok(blockCount >= 20, `expected >= 20 spatial blocks across Kyoto, got ${blockCount}`);
  assert.ok(lazyMs < 750, `lazyNear: true took ${lazyMs.toFixed(1)} ms (budget < 750 ms)`);

  let lazyFarTris = 0;
  for (const child of lodLazy.group.children) {
    lazyFarTris += child.geometry.getIndex().count / 3;
  }

  // Verify on-demand near materialization & >6000 m eviction on real Kyoto blocks
  const tMat0 = performance.now();
  lodLazy.updateLod({ x: 0, y: 70, z: 0 }, { tier: 4, groundY: 42 });
  const materializeMs = performance.now() - tMat0;
  assert.ok(lazyCreated > 0 && lazyCreated < blockCount, `expected partial lazy near materialization (${lazyCreated}/${blockCount})`);
  assert.equal(lodLazy.group.children.length, blockCount + lazyCreated);

  lodLazy.updateLod({ x: 30000, y: 70, z: 30000 }, { tier: 4, groundY: 42 });
  assert.equal(lodLazy.group.children.length, blockCount, 'flying > 6000 m away must evict all lazy near blocks');
  lodLazy.dispose();

  // Measure lazyNear: false (eager)
  const tEager0 = performance.now();
  const lodEager = finishSteps(buildVoxelSacredLodSteps(sites, ground, env, rig, { lazyNear: false }));
  const eagerMs = performance.now() - tEager0;

  assert.equal(lodEager.group.children.length, blockCount * 2);
  assert.ok(eagerMs < 1500, `lazyNear: false took ${eagerMs.toFixed(1)} ms (budget < 1500 ms)`);

  let eagerNearTris = 0;
  let eagerFarTris = 0;
  for (const child of lodEager.group.children) {
    const tris = child.geometry.getIndex().count / 3;
    if (child.name.includes('-near-')) eagerNearTris += tris;
    else eagerFarTris += tris;
  }
  assert.equal(eagerFarTris, lazyFarTris);
  assert.ok(
    eagerFarTris < eagerNearTris * 0.5,
    `Kyoto farTris (${eagerFarTris}) must be < 50% of nearTris (${eagerNearTris})`,
  );
  lodEager.dispose();

  const abMB = ((memLazy1.arrayBuffers - memLazy0.arrayBuffers) / 1048576).toFixed(1);
  t.diagnostic(
    `[${source}] ${sites.length} sites / ${blockCount} blocks | lazyNear:true=${lazyMs.toFixed(1)}ms (abDelta=${abMB}MB, materialize=${materializeMs.toFixed(1)}ms for ${lazyCreated} blocks) | lazyNear:false=${eagerMs.toFixed(1)}ms | farTris=${eagerFarTris} nearTris=${eagerNearTris} (${((eagerFarTris / eagerNearTris) * 100).toFixed(1)}%)`,
  );
});
