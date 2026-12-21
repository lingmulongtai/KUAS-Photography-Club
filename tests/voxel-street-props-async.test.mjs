import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import * as THREE from 'three';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import { decodeElevationGrid } from '../src/scripts/hero/data.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import { buildVoxelRoads, buildVoxelRoadsAsync } from '../src/scripts/hero/voxel/voxel-roads.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  STREET_PROP_KINDS,
  buildVoxelStreetProps,
  buildVoxelStreetPropsAsync,
  computeVoxelStreetPropPlacements,
  decodeVoxelStreetPropsVsp,
  encodeVoxelStreetPropsVsp,
} from '../src/scripts/hero/voxel/voxel-street-props.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');
const VSP_PATH = resolve(KYOTO_DIR, 'voxel-street-props.vsp.gz');

let extractorPromise;
function loadMeshColliderExtractor() {
  extractorPromise ??= build({
    entryPoints: [resolve(REPO_ROOT, 'src/scripts/hero/mesh-collider-extract.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['three'],
    write: false,
  }).then((res) => {
    const mod = { exports: {} };
    new Function('exports', 'require', 'module', res.outputFiles[0].text)(
      mod.exports,
      createRequire(import.meta.url),
      mod,
    );
    return mod.exports;
  });
  return extractorPromise;
}

async function loadLocalGrid(gridMeta) {
  let bytes = new Uint8Array(readFileSync(resolve(KYOTO_DIR, gridMeta.file)));
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = new Uint8Array(gunzipSync(bytes));
  }
  const h = await decodeElevationGrid(bytes, gridMeta.nx, gridMeta.nz);
  return new Grid(gridMeta, h);
}

async function loadRealKyotoHeightfield() {
  const terrainMeta = JSON.parse(readFileSync(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));
  const [far, near] = await Promise.all([
    loadLocalGrid(terrainMeta.far),
    loadLocalGrid(terrainMeta.near),
  ]);
  return new Heightfield(far, near);
}

function summarizeStreetPropsResult(res) {
  const countsByKind = Object.fromEntries(STREET_PROP_KINDS.map((k) => [k, 0]));
  let totalInstances = 0;
  let instMeshCount = 0;
  res.group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      instMeshCount++;
      totalInstances += obj.count;
      const kind = obj.name.replace(/^voxel-prop-/, '');
      if (kind in countsByKind) countsByKind[kind] += obj.count;
    }
  });
  return {
    tileCount: res.group.children.length,
    instMeshCount,
    totalInstances,
    countsByKind,
    lightCount: res.lights.length,
  };
}

function makeSyntheticKyotoNeighborhood() {
  const gion = toLocal(35.0036, 135.7752);
  const shijo = toLocal(35.0036, 135.7595);
  const lines = [];
  const boxes = [];

  // Create a multi-block street grid across Shijo & Gion with major & minor roads
  for (let row = -6; row <= 6; row++) {
    const z = shijo.z + row * 48;
    const rank = row % 3 === 0 ? 3 : 2;
    lines.push({
      kind: LINE.road,
      attr: rank,
      pts: new Float32Array([shijo.x - 420, z, gion.x + 320, z]),
    });
  }
  for (let col = -5; col <= 8; col++) {
    const x = shijo.x + col * 120;
    const rank = col % 2 === 0 ? 3 : 2;
    lines.push({
      kind: LINE.road,
      attr: rank,
      pts: new Float32Array([x, shijo.z - 320, x, shijo.z + 320]),
    });
  }
  // Historic rank-1 Gion alleyways
  for (let i = 0; i < 6; i++) {
    const x = gion.x - 160 + i * 55;
    lines.push({
      kind: LINE.road,
      attr: 1,
      pts: new Float32Array([x, gion.z - 160, x, gion.z + 160]),
    });
  }

  // Dense blocks of shops & machiya houses tucked inside road blocks
  for (let row = -5; row <= 5; row++) {
    for (let col = -4; col <= 7; col++) {
      const bx = shijo.x + col * 120 + 26;
      const bz = shijo.z + row * 48 + 22;
      boxes.push({
        x: bx,
        z: bz,
        w: 14,
        d: 10,
        angle: (row + col) % 2 === 0 ? 0 : Math.PI * 0.5,
        h: 12,
        ground: 0,
        kind: (USAGE.shop << 2) | CLASS.wooden,
      });
      boxes.push({
        x: bx + 28,
        z: bz,
        w: 16,
        d: 12,
        angle: 0,
        h: 18,
        ground: 0,
        kind: (USAGE.office << 2) | CLASS.sturdy,
      });
    }
  }

  const hf = {
    height: (x, z) => 42 + Math.sin(x * 0.002) * 1.5 + Math.cos(z * 0.002) * 1.2,
  };
  return { hf, lines, buildings: { boxes, polys: [] }, center: shijo };
}

test('VSP1 binary codec round-trip fidelity (raw + gzipped + unaligned + validation)', async () => {
  const sample = {
    heightCheck: [
      { x: 0, z: 0, y: 41.25 },
      { x: 1450.5, z: -220.25, y: 46.8 },
    ],
    props: [
      { kind: 'lantern', x: 100.25, y: 42.5, z: -30.75, yaw: -Math.PI, scale: 1.0 },
      { kind: 'vending', x: -240.1, y: 39.2, z: 810.4, yaw: Math.PI, scale: 1.05 },
      { kind: 'stall', x: 1220.0, y: 48.1, z: -55.0, yaw: 1.2345, scale: 0.95 },
      { kind: 'bench', x: 1110.5, y: 44.0, z: -600.2, yaw: -0.7854, scale: 1.0 },
      { kind: 'bicycle', x: 312.4, y: 40.3, z: 45.6, yaw: 0, scale: 1.1234 },
      { kind: 'streetlamp', x: -12.3, y: 31.8, z: 1780.9, yaw: 2.5, scale: 1.0 },
    ],
  };

  const raw = encodeVoxelStreetPropsVsp(sample);
  assert.equal(String.fromCharCode(...raw.subarray(0, 4)), 'VSP1');

  // Unaligned slice (byteOffset % 4 !== 0)
  const padded = new Uint8Array(raw.byteLength + 3);
  padded.set(raw, 3);
  const decRaw = await decodeVoxelStreetPropsVsp(padded.subarray(3));
  assert.equal(decRaw.heightCheck.length, sample.heightCheck.length);
  assert.equal(decRaw.props.length, sample.props.length);

  // Gzipped payload
  const gz = new Uint8Array(gzipSync(raw, { level: 9 }));
  const decGz = await decodeVoxelStreetPropsVsp(gz);
  assert.equal(decGz.props.length, sample.props.length);

  for (let i = 0; i < sample.props.length; i++) {
    const s = sample.props[i];
    const d = decGz.props[i];
    assert.equal(d.kind, s.kind);
    assert.ok(Math.abs(d.x - s.x) < 1e-3);
    assert.ok(Math.abs(d.y - s.y) < 1e-3);
    assert.ok(Math.abs(d.z - s.z) < 1e-3);
    let dyaw = Math.abs(d.yaw - s.yaw);
    if (dyaw > Math.PI) dyaw = Math.abs(dyaw - Math.PI * 2);
    assert.ok(dyaw < 2e-4, `yaw diff ${dyaw}`);
    assert.ok(Math.abs(d.scale - s.scale) < 1e-4);
  }

  await assert.rejects(() => decodeVoxelStreetPropsVsp(new Uint8Array([1, 2, 3, 4])), /too short|bad magic/i);
  await assert.rejects(() => decodeVoxelStreetPropsVsp(new Uint8Array(32)), /bad magic/i);
});

test('pre-baked public/kyoto/voxel-street-props.vsp.gz exists, is compact (<250 KB), has >5,000 placements, and matches Kyoto DEM heightCheck', async () => {
  assert.ok(existsSync(VSP_PATH), 'public/kyoto/voxel-street-props.vsp.gz must exist');
  const sizeBytes = statSync(VSP_PATH).size;
  const sizeKb = sizeBytes / 1024;
  assert.ok(sizeKb > 10 && sizeKb < 250, `Expected compact .vsp.gz (<250 KB), got ${sizeKb.toFixed(1)} KB`);

  const gzBytes = new Uint8Array(readFileSync(VSP_PATH));
  assert.equal(gzBytes[0], 0x1f, 'expected gzip magic byte 0');
  assert.equal(gzBytes[1], 0x8b, 'expected gzip magic byte 1');

  const decoded = await decodeVoxelStreetPropsVsp(gzBytes);
  assert.equal(decoded.heightCheck.length, 4, 'expected 4 central Kyoto heightCheck points');
  assert.ok(
    decoded.props.length > 5000,
    `expected > 5,000 baked Kyoto street props, got ${decoded.props.length}`,
  );

  // All 6 Kyoto prop archetypes must be present
  const kindCounts = Object.fromEntries(STREET_PROP_KINDS.map((k) => [k, 0]));
  for (const p of decoded.props) kindCounts[p.kind]++;
  for (const kind of STREET_PROP_KINDS) {
    assert.ok(kindCounts[kind] > 100, `expected >100 baked '${kind}' props, got ${kindCounts[kind]}`);
  }

  // Verify every heightCheck matches the real Kyoto DEM (terrain.json far + near) within 0.35 m
  const hf = await loadRealKyotoHeightfield();
  for (const hc of decoded.heightCheck) {
    const actualY = hf.height(hc.x, hc.z);
    assert.ok(Number.isFinite(actualY), `finite DEM height at (${hc.x}, ${hc.z})`);
    assert.ok(
      Math.abs(actualY - hc.y) < 0.35,
      `heightCheck mismatch at (${hc.x.toFixed(1)}, ${hc.z.toFixed(1)}): baked=${hc.y.toFixed(2)}, DEM=${actualY.toFixed(2)}`,
    );
  }

  // Load via buildVoxelStreetPropsAsync against real Kyoto DEM and verify cooperative yielding & runtime contract
  const env = createEnv();
  const rig = new VoxelLightRig();
  const loadCalls = [];
  let yieldCount = 0;

  const res = await buildVoxelStreetPropsAsync(
    env,
    rig,
    hf,
    [],
    { boxes: [], polys: [] },
    undefined,
    {
      loadBinary: async (file, priority) => {
        loadCalls.push({ file, priority });
        assert.equal(file, 'voxel-street-props.vsp.gz');
        return gzBytes;
      },
      yieldSlice: async () => {
        yieldCount++;
      },
    },
  );

  assert.deepEqual(loadCalls, [{ file: 'voxel-street-props.vsp.gz', priority: 'low' }]);
  assert.ok(yieldCount >= 1, `expected yieldSlice to be invoked during baked build, got ${yieldCount}`);

  const summary = summarizeStreetPropsResult(res);
  assert.equal(summary.totalInstances, decoded.props.length, 'instanced mesh counts match decoded props');
  assert.deepEqual(summary.countsByKind, kindCounts, 'per-kind instance counts match decoded props');
  assert.ok(summary.tileCount >= 4, `expected multiple 1000 m spatial tiles, got ${summary.tileCount}`);
  assert.ok(summary.lightCount > 3000, `expected nocturnal pseudo-GI lights, got ${summary.lightCount}`);
  assert.equal(rig.lightCount, summary.lightCount);

  // Verify culling update works cleanly at Shijo street level and high altitude
  const shijo = toLocal(35.0036, 135.7595);
  res.update(new THREE.Vector3(shijo.x, hf.height(shijo.x, shijo.z) + 12, shijo.z));
  assert.ok(res.group.children.some((g) => g.visible), 'nearby street prop tile visible at street level');
  res.update(new THREE.Vector3(shijo.x, hf.height(shijo.x, shijo.z) + 450, shijo.z));
  assert.ok(res.group.children.every((g) => !g.visible), 'all street prop tiles hidden above 300 m AGL');

  res.dispose();
  assert.equal(rig.lightCount, 0);
});

test('buildVoxelStreetPropsAsync matches sync buildVoxelStreetProps (both baked & DEM-mismatch procedural fallback) and invokes yieldSlice', async () => {
  const { hf, lines, buildings } = makeSyntheticKyotoNeighborhood();
  const env = createEnv();

  // 1. Sync baseline
  const syncRig = new VoxelLightRig();
  const syncRes = buildVoxelStreetProps(env, syncRig, hf, lines, buildings);
  const syncSummary = summarizeStreetPropsResult(syncRes);
  assert.ok(syncSummary.totalInstances > 50, `expected synthetic props > 50, got ${syncSummary.totalInstances}`);

  // 2. Baked async path from the same placements -> identical counts & lights
  const bakedPlacements = computeVoxelStreetPropPlacements(hf, lines, buildings);
  const bakedBytes = new Uint8Array(
    gzipSync(
      encodeVoxelStreetPropsVsp({
        heightCheck: [{ x: 0, z: 0, y: hf.height(0, 0) }],
        props: bakedPlacements,
      }),
    ),
  );
  const bakedRig = new VoxelLightRig();
  let bakedYields = 0;
  const bakedRes = await buildVoxelStreetPropsAsync(env, bakedRig, hf, [], { boxes: [], polys: [] }, undefined, {
    loadBinary: async () => bakedBytes,
    yieldSlice: async () => {
      bakedYields++;
    },
  });
  const bakedSummary = summarizeStreetPropsResult(bakedRes);
  assert.deepEqual(bakedSummary, syncSummary, 'baked async path matches sync counts & tiles identically');
  assert.ok(bakedYields >= 1, `expected baked async path to yield, got ${bakedYields}`);

  // 3. DEM mismatch triggers console.warn + procedural fallback cleanly with 100% identical output to sync!
  const realKyotoVsp = new Uint8Array(readFileSync(VSP_PATH));
  const mismatchHf = {
    height: (x, z) => hf.height(x, z) + 500, // guaranteed > 0.35 m mismatch against real Kyoto DEM
  };
  const syncMismatchRig = new VoxelLightRig();
  const syncMismatchRes = buildVoxelStreetProps(env, syncMismatchRig, mismatchHf, lines, buildings);
  const syncMismatchSummary = summarizeStreetPropsResult(syncMismatchRes);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let fallbackYields = 0;
  let fallbackRes;
  const fallbackRig = new VoxelLightRig();
  try {
    fallbackRes = await buildVoxelStreetPropsAsync(env, fallbackRig, mismatchHf, lines, buildings, undefined, {
      loadBinary: async () => realKyotoVsp,
      yieldSlice: async () => {
        fallbackYields++;
      },
    });
  } finally {
    console.warn = origWarn;
  }

  assert.equal(warnings.length, 1, 'expected single console.warn on DEM mismatch');
  assert.match(warnings[0], /falling back/i);
  assert.ok(fallbackYields >= 1, `expected procedural fallback to invoke yieldSlice, got ${fallbackYields}`);

  const fallbackSummary = summarizeStreetPropsResult(fallbackRes);
  assert.deepEqual(fallbackSummary, syncMismatchSummary, 'fallback async matches sync counts identically');
  assert.equal(fallbackRes.lights.length, syncMismatchRes.lights.length);
  for (let i = 0; i < syncMismatchRes.lights.length; i++) {
    const a = syncMismatchRes.lights[i];
    const b = fallbackRes.lights[i];
    assert.equal(b.x, a.x);
    assert.equal(b.y, a.y);
    assert.equal(b.z, a.z);
    assert.equal(b.radius, a.radius);
  }

  syncRes.dispose();
  bakedRes.dispose();
  syncMismatchRes.dispose();
  fallbackRes.dispose();
});

test('buildVoxelRoadsAsync produces identical intersections, tiles, and geometry to sync buildVoxelRoads and yields cleanly', async () => {
  const { hf, lines, center } = makeSyntheticKyotoNeighborhood();
  const env = createEnv();

  const syncRig = new VoxelLightRig();
  const syncRoads = buildVoxelRoads(env, syncRig, hf, lines);
  assert.ok(syncRoads.intersections.length >= 10, `expected >=10 intersections, got ${syncRoads.intersections.length}`);
  assert.ok(syncRoads.tileCount >= 2, `expected >=2 road tiles, got ${syncRoads.tileCount}`);

  const asyncRig = new VoxelLightRig();
  let yieldCount = 0;
  const asyncRoads = await buildVoxelRoadsAsync(env, asyncRig, hf, lines, undefined, {
    yieldSlice: async () => {
      yieldCount++;
    },
  });

  assert.ok(yieldCount >= 1, `expected buildVoxelRoadsAsync to invoke yieldSlice, got ${yieldCount}`);
  assert.equal(asyncRoads.tileCount, syncRoads.tileCount, 'tileCount must match sync identically');
  assert.deepEqual(asyncRoads.intersections, syncRoads.intersections, 'intersections must match sync identically');

  // Verify generated tile geometry matches identically when queried at street level
  const cam = new THREE.Vector3(center.x, hf.height(center.x, center.z) + 25, center.z);
  syncRoads.update(cam);
  asyncRoads.update(cam);
  assert.equal(asyncRoads.activeTileCount, syncRoads.activeTileCount, 'activeTileCount must match sync');
  assert.equal(asyncRoads.activeTriangleCount, syncRoads.activeTriangleCount, 'activeTriangleCount must match sync');
  assert.ok(asyncRoads.activeTriangleCount > 0, 'expected non-zero road triangles');

  syncRoads.dispose();
  asyncRoads.dispose();
});

test('extractMeshVoxelCollidersAsync produces bit-identical colliders to sync extractMeshVoxelColliders and yields cleanly', async () => {
  const { extractMeshVoxelColliders, extractMeshVoxelCollidersAsync } = await loadMeshColliderExtractor();

  const root = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial();

  // Direct-box sub-mesh (<= 16 tris) + skipped plaza + multi-subdivided voxelized twin-tower skybridge (> 16 tris)
  const simpleBox = new THREE.Mesh(new THREE.BoxGeometry(14, 48, 14), mat);
  simpleBox.position.set(-80, 24, 0);
  const plaza = new THREE.Mesh(new THREE.BoxGeometry(140, 0.5, 140), mat);
  plaza.name = 'Plaza-ground';
  plaza.position.set(0, 0.25, 0);

  const highResTowerA = new THREE.Mesh(new THREE.BoxGeometry(22, 140, 24, 6, 12, 6), mat);
  highResTowerA.position.set(-28, 70, 0);
  const highResTowerB = new THREE.Mesh(new THREE.BoxGeometry(22, 140, 24, 6, 12, 6), mat);
  highResTowerB.position.set(28, 70, 0);
  const highResBridge = new THREE.Mesh(new THREE.BoxGeometry(78, 16, 22, 8, 4, 4), mat);
  highResBridge.position.set(0, 132, 0);

  root.add(simpleBox, plaza, highResTowerA, highResTowerB, highResBridge);

  const opts = {
    cellXZ: 6,
    cellY: 6,
    skipNamePattern: /^Plaza-/i,
    excludePoint: (x, z) => Math.hypot(x - 500, z - 500) < 20,
  };

  const syncColliders = extractMeshVoxelColliders(root, opts);
  assert.ok(syncColliders.length > 10, `expected >10 colliders, got ${syncColliders.length}`);

  let yieldCount = 0;
  const asyncColliders = await extractMeshVoxelCollidersAsync(root, {
    ...opts,
    yieldSlice: async () => {
      yieldCount++;
    },
  });

  assert.ok(yieldCount >= 1, `expected extractMeshVoxelCollidersAsync to invoke yieldSlice, got ${yieldCount}`);
  assert.deepEqual(asyncColliders, syncColliders, 'async colliders must be 100% identical to sync');

  mat.dispose();
  for (const child of root.children) {
    if (child instanceof THREE.Mesh) child.geometry.dispose();
  }
});
