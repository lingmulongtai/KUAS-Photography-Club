import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { createEnv, EMPTY_PLANAR_TEX } from '../src/scripts/hero/env.ts';
import {
  createBuildingMask,
  createBuildingMaskAsync,
  createBuildingMaskFromCsr,
  serializeBuildingMask,
} from '../src/scripts/hero/vegetation-mask.ts';
import { createWaterReflection } from '../src/scripts/hero/water-reflection.ts';

function makeMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Independent brute-force geometric oracle (zero spatial indexing). */
function bruteForceBuildingMask(boxes, polys, x, z) {
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    const dx = x - Math.fround(b.x);
    const dz = z - Math.fround(b.z);
    const c = Math.fround(Math.cos(b.angle));
    const s = Math.fround(Math.sin(b.angle));
    const hw = Math.fround(b.w * 0.5 + 5);
    const hd = Math.fround(b.d * 0.5 + 5);
    if (Math.abs(dx * c + dz * s) < hw && Math.abs(-dx * s + dz * c) < hd) return true;
  }
  for (let p = 0; p < polys.length; p++) {
    const ring = polys[p].ring;
    if (ring.length < 2) continue;
    let x0 = Infinity;
    let z0 = Infinity;
    let x1 = -Infinity;
    let z1 = -Infinity;
    for (let k = 0; k < ring.length; k += 2) {
      const rx = ring[k];
      const rz = ring[k + 1];
      if (rx < x0) x0 = rx;
      if (rx > x1) x1 = rx;
      if (rz < z0) z0 = rz;
      if (rz > z1) z1 = rz;
    }
    if (
      x < Math.fround(x0 - 5) ||
      x > Math.fround(x1 + 5) ||
      z < Math.fround(z0 - 5) ||
      z > Math.fround(z1 + 5)
    ) {
      continue;
    }
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const ax = ring[j];
      const az = ring[j + 1];
      const bx = ring[i];
      const bz = ring[i + 1];
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
      const dx = bx - ax;
      const dz = bz - az;
      const lenSq = dx * dx + dz * dz;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (lenSq > 1e-8 ? lenSq : 1e-8)));
      const px = x - ax - t * dx;
      const pz = z - az - t * dz;
      if (px * px + pz * pz < 25) return true;
    }
    if (inside) return true;
  }
  return false;
}

function assertStrictlyAscending(arr, label) {
  for (let i = 1; i < arr.length; i++) {
    assert.ok(arr[i] > arr[i - 1], `${label}[${i}] (${arr[i]}) must be > ${label}[${i - 1}] (${arr[i - 1]})`);
  }
}

function assertCsrEqual(a, b, label) {
  assert.deepEqual(Array.from(a.cellKeys), Array.from(b.cellKeys), `${label}: cellKeys mismatch`);
  assert.deepEqual(Array.from(a.cellOffsets), Array.from(b.cellOffsets), `${label}: cellOffsets mismatch`);
  assert.deepEqual(Array.from(a.cellEntries), Array.from(b.cellEntries), `${label}: cellEntries mismatch`);
  assert.deepEqual(Array.from(a.boxData), Array.from(b.boxData), `${label}: boxData mismatch`);
  assert.deepEqual(Array.from(a.polyBounds), Array.from(b.polyBounds), `${label}: polyBounds mismatch`);
  assert.deepEqual(Array.from(a.polyRingOffsets), Array.from(b.polyRingOffsets), `${label}: polyRingOffsets mismatch`);
  assert.deepEqual(Array.from(a.polyRingCoords), Array.from(b.polyRingCoords), `${label}: polyRingCoords mismatch`);
}

function loadKyotoBuildings() {
  const meta = JSON.parse(readFileSync(new URL('../public/kyoto/buildings.json', import.meta.url), 'utf8'));
  const raw = readFileSync(new URL('../public/kyoto/buildings.bin', import.meta.url));
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nb = dv.getUint32(0, true);
  const np = dv.getUint32(4, true);
  const npts = dv.getUint32(8, true);
  let o = 12;
  const u16 = (n) => {
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = bytes[o + i] | (bytes[o + n + i] << 8);
    o += 2 * n;
    return out;
  };
  const u8 = (n) => {
    const out = bytes.subarray(o, o + n);
    o += n;
    return out;
  };
  const i8 = (n) => {
    const out = new Int8Array(bytes.buffer, bytes.byteOffset + o, n);
    o += n;
    return out;
  };
  const dx = u16(nb);
  const dz = u16(nb);
  const w = u8(nb);
  const d = u8(nb);
  const ang = u8(nb);
  const h = u8(nb);
  const g = i8(nb);
  const kind = u8(nb);
  const pn = u8(np);
  const ph = u8(np);
  const pk = u8(np);
  const pg = i8(np);
  const pdx = u16(npts);
  const pdz = u16(npts);

  const q = meta.q;
  const [minX, minZ] = meta.box;
  const boxes = new Array(nb);
  let x = 0;
  let z = 0;
  for (let i = 0; i < nb; i++) {
    x = (x + dx[i]) & 0xffff;
    z = (z + dz[i]) & 0xffff;
    boxes[i] = {
      x: minX + x * q,
      z: minZ + z * q,
      w: w[i] * q,
      d: d[i] * q,
      angle: (ang[i] / 256) * Math.PI,
      h: h[i] * 0.5,
      ground: g[i] * q,
      kind: kind[i],
    };
  }
  const polys = new Array(np);
  x = 0;
  z = 0;
  let k = 0;
  for (let i = 0; i < np; i++) {
    const ring = new Float32Array(pn[i] * 2);
    for (let j = 0; j < pn[i]; j++, k++) {
      x = (x + pdx[k]) & 0xffff;
      z = (z + pdz[k]) & 0xffff;
      ring[j * 2] = minX + x * q;
      ring[j * 2 + 1] = minZ + z * q;
    }
    polys[i] = { ring, h: ph[i] * 0.5, ground: pg[i] * q, kind: pk[i] };
  }
  return { boxes, polys, meta };
}

test('flat-CSR createBuildingMask and createBuildingMaskAsync match brute-force oracle across 500+ random, interior, edge, and negative points', async () => {
  const rng = makeMulberry32(20261221);
  const boxes = [];
  // Deterministic boxes straddling negative/positive 128m cell boundaries with both quantized and arbitrary angles
  const fixedBoxes = [
    { x: -128, z: -128, w: 34, d: 14, angle: Math.PI / 4, h: 12, ground: 0, kind: 0 },
    { x: 0, z: 0, w: 26, d: 18, angle: (37 / 256) * Math.PI, h: 15, ground: 0, kind: 1 },
    { x: 128, z: -129, w: 40, d: 12, angle: 0.654321, h: 10, ground: 0, kind: 0 },
    { x: -512, z: 384, w: 22, d: 20, angle: -0.73, h: 18, ground: 0, kind: 1 },
    { x: 255.5, z: -0.5, w: 16, d: 10, angle: Math.PI / 2, h: 9, ground: 0, kind: 0 },
  ];
  boxes.push(...fixedBoxes);
  for (let i = 0; i < 120; i++) {
    const quantized = i % 2 === 0;
    boxes.push({
      x: (rng() - 0.5) * 2400,
      z: (rng() - 0.5) * 2400,
      w: 6 + rng() * 38,
      d: 5 + rng() * 24,
      angle: quantized ? (Math.floor(rng() * 256) / 256) * Math.PI : (rng() - 0.5) * Math.PI * 2,
      h: 8 + rng() * 25,
      ground: 0,
      kind: i & 3,
    });
  }

  const polys = [
    // Concave L-shape straddling negative X/Z boundary
    { ring: new Float32Array([-160, -160, -95, -160, -95, -135, -135, -135, -135, -90, -160, -90]), h: 16, ground: 0, kind: 1 },
    // Concave U-shape in positive X, negative Z
    { ring: new Float32Array([240, -320, 310, -320, 310, -250, 290, -250, 290, -295, 260, -295, 260, -250, 240, -250]), h: 14, ground: 0, kind: 2 },
    // Triangle in negative X, positive Z
    { ring: new Float32Array([-420, 210, -350, 225, -390, 285]), h: 11, ground: 0, kind: 0 },
    // Square straddling x=128 and z=128
    { ring: new Float32Array([112, 112, 144, 112, 144, 144, 112, 144]), h: 20, ground: 0, kind: 1 },
    // Empty degenerate ring (must not corrupt bounds or lookups)
    { ring: new Float32Array(0), h: 10, ground: 0, kind: 0 },
  ];

  const syncMask = createBuildingMask(boxes, polys);
  const asyncDefaultMask = await createBuildingMaskAsync(boxes, polys);
  let customYields = 0;
  const asyncCustomMask = await createBuildingMaskAsync(boxes, polys, async () => {
    customYields++;
    await Promise.resolve();
  });
  const csrSync = syncMask.toCsr();
  const csrAsync = asyncDefaultMask.toCsr();
  const csrSerialized = serializeBuildingMask(boxes, polys);
  const csrMask = createBuildingMaskFromCsr(csrSync);

  assertStrictlyAscending(csrSync.cellKeys, 'csrSync.cellKeys');
  assertCsrEqual(csrSync, csrAsync, 'sync vs asyncDefault');
  assertCsrEqual(csrSync, asyncCustomMask.toCsr(), 'sync vs asyncCustom');
  assertCsrEqual(csrSync, csrSerialized, 'sync vs serializeBuildingMask');
  assert.ok(customYields >= 0);

  // Build test points: 500 random + box interiors/edges + polygon interiors/edges/outer margins + negative boundaries
  const pts = [];
  for (let i = 0; i < 500; i++) {
    pts.push([(rng() - 0.5) * 2600, (rng() - 0.5) * 2600]);
  }
  for (const b of boxes) {
    const c = Math.cos(b.angle);
    const s = Math.sin(b.angle);
    pts.push([b.x, b.z]); // center
    pts.push([b.x + c * (b.w * 0.5 + 3), b.z + s * (b.w * 0.5 + 3)]); // inside 5m pad
    pts.push([b.x + c * (b.w * 0.5 + 7), b.z + s * (b.w * 0.5 + 7)]); // outside 5m pad
    pts.push([b.x - s * (b.d * 0.5 + 3), b.z + c * (b.d * 0.5 + 3)]); // side inside pad
  }
  // Polygon interior, edge-pad (+2.5m), outer-miss (+8m), and concave pocket points
  pts.push(
    [-148, -148], [-148, -110], [-110, -110], [-162.5, -145], [-168, -145],
    [250, -310], [275, -270], [312.5, -280], [318, -280],
    [-388, 238], [-385, 295],
    [128, 128], [109, 128], [105, 128],
    [-128, -128], [-0.01, -0.01], [0, 0], [10000, -10000], [-10000, 10000],
  );

  let hits = 0;
  let misses = 0;
  for (const [x, z] of pts) {
    const ref = bruteForceBuildingMask(boxes, polys, x, z);
    assert.equal(syncMask(x, z), ref, `syncMask mismatch at (${x}, ${z})`);
    assert.equal(asyncDefaultMask(x, z), ref, `asyncDefaultMask mismatch at (${x}, ${z})`);
    assert.equal(asyncCustomMask(x, z), ref, `asyncCustomMask mismatch at (${x}, ${z})`);
    assert.equal(csrMask(x, z), ref, `csrMask mismatch at (${x}, ${z})`);
    if (ref) hits++;
    else misses++;
  }
  assert.ok(hits > 250 && misses > 350, `expected balanced hit/miss coverage: hits=${hits}, misses=${misses}`);
});

test('dense grid handles negative cx/cz boundaries with strictly ascending cellKeys, empty inputs, and <1ms O(1) toCsr()', async () => {
  // Empty masks
  const emptySync = createBuildingMask([], []);
  const emptyAsync = await createBuildingMaskAsync([], []);
  assert.equal(emptySync(0, 0), false);
  assert.equal(emptyAsync(-500, 500), false);
  assert.equal(emptySync.toCsr().cellKeys.length, 0);
  assert.deepEqual(Array.from(emptySync.toCsr().cellOffsets), [0]);
  assertCsrEqual(emptySync.toCsr(), emptyAsync.toCsr(), 'empty sync vs async');

  // Extreme negative & positive cz right on dense bounds [-32768, 32767] across cx = -2..-1 (gridW=2, gridH=65536 => 131,072 <= 262,144)
  const boundaryBoxes = [
    { x: -200, z: -32767 * 128, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
    { x: -200, z: 32766 * 128, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
    { x: -64, z: -32767 * 128, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
    { x: -64, z: -1, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
    { x: -64, z: 1, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
    { x: -64, z: 32766 * 128, w: 10, d: 10, angle: 0, h: 10, ground: 0, kind: 0 },
  ];
  const boundaryMask = createBuildingMask(boundaryBoxes, []);
  const bCsr = boundaryMask.toCsr();
  assertStrictlyAscending(bCsr.cellKeys, 'boundary dense cellKeys');
  for (const b of boundaryBoxes) {
    assert.equal(boundaryMask(b.x, b.z), true, `missed boundary box at (${b.x}, ${b.z})`);
    assert.equal(boundaryMask(b.x + 25, b.z + 25), false);
  }

  // O(1) toCsr() check on 10,000 buildings: must return the exact same CSR in < 1 ms
  const manyBoxes = [];
  for (let i = 0; i < 10000; i++) {
    manyBoxes.push({
      x: -4000 + (i % 100) * 80,
      z: -4000 + Math.floor(i / 100) * 80,
      w: 12,
      d: 10,
      angle: ((i & 255) / 256) * Math.PI,
      h: 12,
      ground: 0,
      kind: 0,
    });
  }
  const bigMask = await createBuildingMaskAsync(manyBoxes, []);
  const t0 = performance.now();
  const csr1 = bigMask.toCsr();
  const t1 = performance.now();
  const csr2 = bigMask.toCsr();
  assert.equal(csr1, csr2, 'toCsr() must return the pre-built CSR snapshot in O(1)');
  assert.ok(t1 - t0 < 1, `expected toCsr() < 1 ms, got ${(t1 - t0).toFixed(4)} ms`);
  assertStrictlyAscending(csr1.cellKeys, '10k box cellKeys');
});

test('sparse and out-of-range coordinates trigger the Map fallback cleanly with identical results', async () => {
  // Case 1: gridW * gridH > 262,144 (ultra-sparse diagonal coordinates)
  const sparseBoxes = [
    { x: -120000, z: -120000, w: 20, d: 12, angle: 0.4, h: 15, ground: 0, kind: 0 },
    { x: 120000, z: 120000, w: 24, d: 16, angle: 1.1, h: 18, ground: 0, kind: 1 },
  ];
  const sparsePolys = [
    { ring: new Float32Array([-119900, 119900, -119860, 119900, -119860, 119940, -119900, 119940]), h: 12, ground: 0, kind: 1 },
  ];

  // Case 2: cz outside [-32768, 32767] (> 4,194 km in Z)
  const farZBoxes = [
    { x: 0, z: 5_000_000, w: 30, d: 14, angle: 0.25, h: 12, ground: 0, kind: 0 },
    { x: -128, z: -5_000_000, w: 18, d: 18, angle: 0.9, h: 14, ground: 0, kind: 0 },
  ];
  const farZPolys = [
    { ring: new Float32Array([50, 5_000_100, 90, 5_000_100, 90, 5_000_140, 50, 5_000_140]), h: 10, ground: 0, kind: 1 },
  ];

  for (const [label, boxes, polys, checks] of [
    [
      'sparse >262k grid',
      sparseBoxes,
      sparsePolys,
      [
        [-120000, -120000, true],
        [-120030, -120030, false],
        [120000, 120000, true],
        [0, 0, false],
        [-119880, 119920, true],
        [-119903, 119920, true],
        [-119910, 119920, false],
      ],
    ],
    [
      'out-of-range cz',
      farZBoxes,
      farZPolys,
      [
        [0, 5_000_000, true],
        [40, 5_000_000, false],
        [-128, -5_000_000, true],
        [-128, -5_000_040, false],
        [70, 5_000_120, true],
        [47, 5_000_120, true],
        [30, 5_000_120, false],
      ],
    ],
  ]) {
    const syncM = createBuildingMask(boxes, polys);
    const asyncM = await createBuildingMaskAsync(boxes, polys);
    const csr = syncM.toCsr();
    assertStrictlyAscending(csr.cellKeys, `${label} cellKeys`);
    assertCsrEqual(csr, asyncM.toCsr(), `${label} sync vs async`);
    for (const [x, z, expected] of checks) {
      assert.equal(bruteForceBuildingMask(boxes, polys, x, z), expected, `${label} oracle sanity at (${x}, ${z})`);
      assert.equal(syncM(x, z), expected, `${label} sync mismatch at (${x}, ${z})`);
      assert.equal(asyncM(x, z), expected, `${label} async mismatch at (${x}, ${z})`);
    }
  }
});

test('real Kyoto buildings.bin builds flat CSR with strictly ascending keys, <1ms toCsr(), and exact oracle parity', async () => {
  const { boxes, polys } = loadKyotoBuildings();
  assert.ok(boxes.length > 200000 && polys.length > 15000);

  const mask = await createBuildingMaskAsync(boxes, polys);
  const t0 = performance.now();
  const csr = mask.toCsr();
  const toCsrMs = performance.now() - t0;

  assert.ok(toCsrMs < 1, `Kyoto toCsr() must be O(1) < 1 ms, got ${toCsrMs.toFixed(4)} ms`);
  assertStrictlyAscending(csr.cellKeys, 'Kyoto cellKeys');
  assert.ok(csr.cellKeys.length > 5000 && csr.cellEntries.length > 350000);

  // Check 40 representative points across Kyoto against the brute-force oracle
  const rng = makeMulberry32(350036);
  let hits = 0;
  let misses = 0;
  for (let i = 0; i < 40; i++) {
    const b = i < 15 ? boxes[Math.floor(rng() * boxes.length)] : null;
    const x = b ? b.x + (rng() - 0.5) * 14 : -9000 + rng() * 13600;
    const z = b ? b.z + (rng() - 0.5) * 14 : -7000 + rng() * 13200;
    const ref = bruteForceBuildingMask(boxes, polys, x, z);
    const got = mask(x, z);
    assert.equal(got, ref, `Kyoto parity mismatch at (${x.toFixed(2)}, ${z.toFixed(2)})`);
    if (ref) hits++;
    else misses++;
  }
  assert.ok(hits > 10 && misses > 10, `expected Kyoto hit/miss mix, got hits=${hits}, misses=${misses}`);
});

test('createWaterReflection deferOpeningFrames skips opening planar renders and fades in smoothly afterward', () => {
  const env = createEnv();
  env.uSunDir.value.set(0.3, 0.5, 0.8).normalize();
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  let renderCalls = 0;
  let currentTarget = null;
  const renderer = {
    shadowMap: { enabled: true },
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => {
      currentTarget = rt;
    },
    render: () => {
      renderCalls++;
    },
  };
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 150000);
  cam.position.set(15500, 180, -3200);
  cam.lookAt(15500, 140, -6000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const refl = createWaterReflection(renderer, scene, env, 1.0, sky, celestial, [], 2);
  refl.setBudget(0.35, 640);

  // Frame 1 & Frame 2: deferred -> zero second-scene renders, procedural sky fallback (uPlanarMix = 0), uWaterSunVis updated
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 0, 'frame 1 must skip opening planar reflection render');
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);
  assert.equal(env.uWaterSunVis.value, 1);

  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 0, 'frame 2 must still defer planar reflection render');
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);

  // Frame 3: renders planar reflection and starts smooth fade-in (0.12) instead of popping
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1, 'frame 3 must render deferred planar reflection');
  assert.notEqual(env.uPlanarTex.value, EMPTY_PLANAR_TEX);
  assert.ok(Math.abs(env.uPlanarMix.value - 0.12) < 1e-6, `expected smooth fade-in mix=0.12, got ${env.uPlanarMix.value}`);

  // Subsequent frames ramp smoothly to full target mix
  let prev = env.uPlanarMix.value;
  for (let i = 0; i < 8; i++) {
    refl.update(cam, 1280, 720, 1, () => 40, true, false);
    assert.ok(env.uPlanarMix.value >= prev);
    prev = env.uPlanarMix.value;
  }
  assert.ok(env.uPlanarMix.value > 0.7, `expected full planar mix after fade-in, got ${env.uPlanarMix.value}`);
  refl.invalidate();
});
