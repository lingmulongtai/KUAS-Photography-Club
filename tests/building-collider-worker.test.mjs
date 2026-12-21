import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import {
  collectBoxGridInputTransferables,
  collectBoxGridResultTransferables,
  packBoxGridInputSync,
  packBoxGridSource,
} from '../src/scripts/hero/building-collider-pack.ts';

function makeSlopedHeightfield() {
  const makeGrid = (box, step) => {
    const nx = Math.round((box[2] - box[0]) / step) + 1;
    const nz = Math.round((box[3] - box[1]) / step) + 1;
    const h = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      const z = box[1] + j * step;
      for (let i = 0; i < nx; i++) {
        const x = box[0] + i * step;
        h[j * nx + i] = 44 + 0.005 * x - 0.0035 * z + 4.2 * Math.sin(x * 0.0012) * Math.cos(z * 0.0011);
      }
    }
    return new Grid({ box, step, nx, nz }, h);
  };
  const far = makeGrid([-9000, -7000, 5000, 7000], 500);
  const near = makeGrid([-2400, -2400, 2400, 2400], 200);
  return new Heightfield(far, near);
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Quantize to 0.25 m steps (matching buildings.bin q=0.25) so Float32Array input is exact. */
const q25 = (v) => Math.round(v * 4) * 0.25;
const q50 = (v) => Math.round(v * 2) * 0.5;

function makeRealisticDataset(boxCount = 420, polyCount = 48) {
  const rand = makeRng(20261221);
  const bounds = [-1200, -1200, 1200, 1200];
  const boxes = [];
  const polys = [];

  for (let i = 0; i < boxCount; i++) {
    const col = i % 24;
    const row = Math.floor(i / 24);
    const x = q25(-1050 + col * 92 + (rand() - 0.5) * 28);
    const z = q25(-1050 + row * 92 + (rand() - 0.5) * 28);
    // Span multiple 64 m cells on large warehouses/blocks
    const large = i % 17 === 0;
    const w = q25(large ? 72 + rand() * 30 : 8 + rand() * 22);
    const d = q25(large ? 56 + rand() * 24 : 6 + rand() * 18);
    // Include negative, >PI, and arbitrary angles
    const angle = (rand() - 0.25) * Math.PI * 2.5;
    const h = q50(6 + rand() * 54);
    const ground = q25((rand() - 0.5) * 3);
    const roof =
      i % 9 === 0
        ? { type: (i % 3), rh: q25(1.5 + rand() * 4) }
        : undefined;
    boxes.push({ x, z, w, d, angle, h, ground, kind: i & 3, ...(roof ? { roof } : {}) });
  }

  // Add degenerate boxes that must be ignored identically by both sync and packed paths
  boxes.push(
    { x: 0, z: 0, w: 10, d: 10, angle: 0, h: 0.3, ground: 0, kind: 1 },
    { x: 20, z: 20, w: 0.25, d: 10, angle: 0, h: 12, ground: 0, kind: 1 },
    { x: 40, z: 40, w: 10, d: 0.4, angle: 0, h: 12, ground: 0, kind: 1 },
  );

  for (let i = 0; i < polyCount; i++) {
    const ox = q25(-900 + (i % 8) * 240);
    const oz = q25(-900 + Math.floor(i / 8) * 240);
    const h = q50(10 + rand() * 44);
    const ground = q25((rand() - 0.5) * 2);
    let ring;
    if (i % 3 === 0) {
      // Concave L-shape spanning a 64 m cell boundary
      ring = new Float32Array([
        ox, oz,
        ox + 76, oz,
        ox + 76, oz + 26,
        ox + 28, oz + 26,
        ox + 28, oz + 74,
        ox, oz + 74,
      ]);
    } else if (i % 3 === 1) {
      // Concave U-shape with open inner courtyard
      ring = new Float32Array([
        ox, oz,
        ox + 68, oz,
        ox + 68, oz + 58,
        ox + 48, oz + 58,
        ox + 48, oz + 20,
        ox + 20, oz + 20,
        ox + 20, oz + 58,
        ox, oz + 58,
      ]);
    } else {
      // Irregular 6-vertex notched footprint
      ring = new Float32Array([
        ox + 4, oz,
        ox + 52, oz + 6,
        ox + 48, oz + 44,
        ox + 24, oz + 34,
        ox + 12, oz + 50,
        ox, oz + 22,
      ]);
    }
    polys.push({ ring, h, ground, kind: 1 });
  }

  // Degenerate polygons that must be skipped identically
  polys.push(
    { ring: new Float32Array([0, 0, 10, 0, 10, 10]), h: 0.3, ground: 0, kind: 1 },
    { ring: new Float32Array([0, 0, 10, 0]), h: 20, ground: 0, kind: 1 },
  );

  const options = {
    // Filter out ~20% of boxes (e.g. replaced landmark zone + modular exclusion)
    boxFilter: (b) => !(b.x > -180 && b.x < 180 && b.z > -180 && b.z < 180) && Math.abs(Math.round(b.x)) % 11 !== 0,
    // Filter polygons using centroid (cx, cz)
    polyFilter: (_p, cx, cz) => cx + cz > -1400,
  };

  return { bounds, boxes, polys, options };
}

function assert200PlusQueryParity(refWorld, testWorld, hf, boxes, polys, label) {
  const rand = makeRng(987654321);
  let resolveHits = 0;
  let sweepHits = 0;
  let rayHits = 0;
  let roofHits = 0;

  // 1. 70 resolveSphere queries (targeted at box walls, box roofs, poly walls/courtyards, and random open spots)
  for (let i = 0; i < 70; i++) {
    let x, y, z;
    if (i < 30) {
      const b = boxes[(i * 13) % Math.max(1, boxes.length - 3)];
      const gy = hf.height(b.x, b.z) + b.ground;
      const onRoof = i % 3 === 0;
      x = b.x + (onRoof ? 0 : (rand() - 0.5) * b.w * 1.1);
      z = b.z + (onRoof ? 0 : (rand() - 0.5) * b.d * 1.1);
      y = onRoof ? gy + b.h + 0.4 : gy + b.h * (0.2 + rand() * 0.7);
    } else if (i < 50 && polys.length > 2) {
      const p = polys[(i * 3) % (polys.length - 2)];
      const vx = p.ring[0];
      const vz = p.ring[1];
      const gy = hf.height(vx, vz) + p.ground;
      x = vx + rand() * 45;
      z = vz + rand() * 45;
      y = gy + p.h * (0.3 + rand() * 0.65);
    } else {
      x = -1100 + rand() * 2200;
      z = -1100 + rand() * 2200;
      y = hf.height(x, z) + 2 + rand() * 60;
    }
    const radius = 1.2 + rand() * 1.6;
    const opts = { verticalRadius: 0.9 + rand() * 0.6, maxIterations: 4 };

    const pRef = { x, y, z };
    const pTest = { x, y, z };
    const rRef = refWorld.resolveSphere(pRef, radius, opts);
    const rTest = testWorld.resolveSphere(pTest, radius, opts);

    if (rRef.hit) resolveHits++;
    assert.deepEqual(rTest, rRef, `${label}: resolveSphere[${i}] result mismatch`);
    assert.deepEqual(pTest, pRef, `${label}: resolveSphere[${i}] mutated pos mismatch`);
  }

  // 2. 60 sweepSphere queries (fast flights grazing/piercing boxes & concave polys)
  for (let i = 0; i < 60; i++) {
    let fx, fy, fz, tx, ty, tz;
    if (i < 40) {
      const b = boxes[(i * 11 + 5) % Math.max(1, boxes.length - 3)];
      const gy = hf.height(b.x, b.z) + b.ground;
      const ang = rand() * Math.PI * 2;
      const dist = Math.max(b.w, b.d) * 0.8 + 8;
      fx = b.x + Math.cos(ang) * dist;
      fz = b.z + Math.sin(ang) * dist;
      tx = b.x - Math.cos(ang) * dist;
      tz = b.z - Math.sin(ang) * dist;
      fy = gy + b.h * (0.25 + rand() * 0.6);
      ty = fy + (rand() - 0.5) * 6;
    } else {
      const p = polys[(i * 5) % Math.max(1, polys.length - 2)];
      const vx = p.ring[0];
      const vz = p.ring[1];
      const gy = hf.height(vx, vz) + p.ground;
      fx = vx - 15;
      fz = vz + 30;
      tx = vx + 85;
      tz = vz + 30;
      fy = gy + p.h * 0.5;
      ty = fy;
    }
    const radius = 1.5;
    const opts = { verticalRadius: 1.0 };

    const toRef = { x: tx, y: ty, z: tz };
    const toTest = { x: tx, y: ty, z: tz };
    const rRef = refWorld.sweepSphere({ x: fx, y: fy, z: fz }, toRef, radius, opts);
    const rTest = testWorld.sweepSphere({ x: fx, y: fy, z: fz }, toTest, radius, opts);

    if (rRef.hit) sweepHits++;
    assert.deepEqual(rTest, rRef, `${label}: sweepSphere[${i}] result mismatch`);
    assert.deepEqual(toTest, toRef, `${label}: sweepSphere[${i}] mutated to mismatch`);
  }

  // 3. 60 raycastSpringArm queries
  for (let i = 0; i < 60; i++) {
    let fx, fy, fz, tx, ty, tz;
    if (i < 40) {
      const b = boxes[(i * 9 + 2) % Math.max(1, boxes.length - 3)];
      const gy = hf.height(b.x, b.z) + b.ground;
      const ang = rand() * Math.PI * 2;
      const reach = Math.max(b.w, b.d) + 20;
      fx = b.x + Math.cos(ang) * reach;
      fz = b.z + Math.sin(ang) * reach;
      tx = b.x - Math.cos(ang) * reach;
      tz = b.z - Math.sin(ang) * reach;
      fy = gy + b.h * 0.45;
      ty = fy + 4;
    } else {
      const p = polys[(i * 7) % Math.max(1, polys.length - 2)];
      const vx = p.ring[0];
      const vz = p.ring[1];
      const gy = hf.height(vx, vz) + p.ground;
      fx = vx + 35;
      fz = vz - 18;
      tx = vx + 35;
      tz = vz + 88;
      fy = gy + p.h * 0.5;
      ty = fy + 2;
    }
    const probeRadius = 0.6 + rand() * 0.8;
    const rRef = refWorld.raycastSpringArm({ x: fx, y: fy, z: fz }, { x: tx, y: ty, z: tz }, probeRadius);
    const rTest = testWorld.raycastSpringArm({ x: fx, y: fy, z: fz }, { x: tx, y: ty, z: tz }, probeRadius);

    if (rRef.hit) rayHits++;
    assert.deepEqual(rTest, rRef, `${label}: raycastSpringArm[${i}] mismatch`);
  }

  // 4. 60 roofHeightAt queries
  for (let i = 0; i < 60; i++) {
    let x, z;
    if (i < 30) {
      const b = boxes[(i * 7) % Math.max(1, boxes.length - 3)];
      x = b.x + (rand() - 0.5) * b.w * 0.6;
      z = b.z + (rand() - 0.5) * b.d * 0.6;
    } else if (i < 48 && polys.length > 2) {
      const p = polys[(i * 2) % (polys.length - 2)];
      x = p.ring[0] + rand() * 65;
      z = p.ring[1] + rand() * 65;
    } else {
      x = -1100 + rand() * 2200;
      z = -1100 + rand() * 2200;
    }
    const radius = i % 4 === 0 ? 0 : 0.75 + rand() * 1.5;
    const maxRefY = i % 5 === 0 ? 90 : Infinity;
    const rRef = refWorld.roofHeightAt(x, z, radius, maxRefY);
    const rTest = testWorld.roofHeightAt(x, z, radius, maxRefY);

    if (rRef !== null) roofHits++;
    assert.equal(rTest, rRef, `${label}: roofHeightAt[${i}] mismatch`);
  }

  assert.ok(resolveHits >= 15, `${label}: expected >= 15 resolveSphere hits, got ${resolveHits}`);
  assert.ok(sweepHits >= 15, `${label}: expected >= 15 sweepSphere hits, got ${sweepHits}`);
  assert.ok(rayHits >= 15, `${label}: expected >= 15 raycastSpringArm hits, got ${rayHits}`);
  assert.ok(roofHits >= 15, `${label}: expected >= 15 roofHeightAt hits, got ${roofHits}`);
}

test('packBoxGridSource + registerPackedBoxGridSource match registerBoxGridSource bit-exactly across 250 queries on rotated OBBs, concave polys, filters, and sloped heightfield', () => {
  const hf = makeSlopedHeightfield();
  const { bounds, boxes, polys, options } = makeRealisticDataset(480, 56);

  const refWorld = createBuildingColliderWorld();
  refWorld.registerBoxGridSource('city', bounds, boxes, polys, (x, z) => hf.height(x, z), options);

  const snapshot = hf.snapshot();
  const workerHf = Heightfield.fromSnapshot(snapshot);
  const input = packBoxGridInputSync(bounds, boxes, polys, options, snapshot);

  // Verify input transferables are deduplicated ArrayBuffers and NEVER contain Heightfield grid buffers
  const inputTransfers = collectBoxGridInputTransferables(input);
  assert.ok(inputTransfers.length >= 6, `expected >= 6 input transferables, got ${inputTransfers.length}`);
  assert.equal(new Set(inputTransfers).size, inputTransfers.length, 'input transferables must be unique');
  for (const buf of inputTransfers) {
    assert.ok(buf instanceof ArrayBuffer, 'every input transferable must be an ArrayBuffer');
  }
  const hfBuffers = new Set(snapshot.filter(Boolean).map((g) => g.h.buffer));
  for (const buf of inputTransfers) {
    assert.equal(hfBuffers.has(buf), false, 'input transferables must NEVER detach live Heightfield buffers');
  }

  const packed = packBoxGridSource(input, (x, z) => workerHf.height(x, z));

  // Verify result transferables are deduplicated ArrayBuffers covering all 20 non-empty CSR TypedArrays
  const resultTransfers = collectBoxGridResultTransferables(packed);
  assert.equal(resultTransfers.length, 20, `expected all 20 CSR buffers, got ${resultTransfers.length}`);
  assert.equal(new Set(resultTransfers).size, resultTransfers.length, 'result transferables must be unique');
  for (const buf of resultTransfers) {
    assert.ok(buf instanceof ArrayBuffer, 'every result transferable must be an ArrayBuffer');
  }

  const packedWorld = createBuildingColliderWorld();
  const attachT0 = performance.now();
  packedWorld.registerPackedBoxGridSource('city', packed);
  const attachMs = performance.now() - attachT0;
  assert.ok(attachMs < 5, `O(1) registerPackedBoxGridSource should be instant, took ${attachMs.toFixed(3)} ms`);
  assert.equal(packedWorld.sourceCount, 1);

  assert200PlusQueryParity(refWorld, packedWorld, hf, boxes, polys, 'sloped-filtered');

  // Also verify absoluteBase: true parity
  const absOptions = { ...options, absoluteBase: true };
  const refAbs = createBuildingColliderWorld();
  refAbs.registerBoxGridSource('abs', bounds, boxes, polys, () => 9999, absOptions);
  const packedAbs = packBoxGridSource(packBoxGridInputSync(bounds, boxes, polys, absOptions), () => 9999);
  const worldAbs = createBuildingColliderWorld();
  worldAbs.registerPackedBoxGridSource('abs', packedAbs);
  assert200PlusQueryParity(refAbs, worldAbs, { height: () => 0 }, boxes, polys, 'absolute-base');
});

test('building-collider-pack.ts has zero Three.js/DOM dependencies and building-collider.worker.ts posts { ok: true, result } with zero-copy transferables', async () => {
  const packSource = fs.readFileSync(path.resolve('src/scripts/hero/building-collider-pack.ts'), 'utf8');
  assert.doesNotMatch(packSource, /\bfrom\s+['"]three['"]/);
  assert.doesNotMatch(packSource, /\b(?:window|document|THREE)\b/);

  const hf = makeSlopedHeightfield();
  const { bounds, boxes, polys, options } = makeRealisticDataset(120, 16);
  const input = packBoxGridInputSync(bounds, boxes, polys, options, hf.snapshot());

  const prevSelf = globalThis.self;
  const posted = [];
  const mockSelf = {
    onmessage: null,
    postMessage(msg, transfer) {
      posted.push({ msg, transfer });
    },
  };
  globalThis.self = mockSelf;
  try {
    await import('../src/scripts/hero/building-collider.worker.ts');
    assert.equal(typeof mockSelf.onmessage, 'function', 'worker must register self.onmessage');

    // Happy path
    mockSelf.onmessage({ data: input });
    assert.equal(posted.length, 1);
    const { msg, transfer } = posted[0];
    assert.equal(msg.ok, true);
    assert.ok(Array.isArray(transfer) && transfer.length === 20, `expected 20 transfer buffers, got ${transfer?.length}`);
    assert.equal(new Set(transfer).size, transfer.length, 'worker response transferables must be deduplicated');

    const refWorld = createBuildingColliderWorld();
    refWorld.registerBoxGridSource('w', bounds, boxes, polys, (x, z) => hf.height(x, z), options);
    const workerOutWorld = createBuildingColliderWorld();
    workerOutWorld.registerPackedBoxGridSource('w', msg.result);
    assert200PlusQueryParity(refWorld, workerOutWorld, hf, boxes, polys, 'direct-worker-entry');

    // Error path
    mockSelf.onmessage({ data: null });
    assert.equal(posted.length, 2);
    assert.equal(posted[1].msg.ok, false);
    assert.equal(typeof posted[1].msg.error, 'string');
  } finally {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
});

test('registerBoxGridSourceWorkerAsync offloads >= 2000 buildings to Worker with zero-copy transfer, immediate termination, cancellation, error fallback, and no-Worker fallback', async () => {
  const hf = makeSlopedHeightfield();
  const { bounds, boxes, polys, options } = makeRealisticDataset(2200, 96);
  assert.ok(boxes.length + polys.length >= 2000);

  // Snapshot first box & poly to confirm caller arrays are never mutated
  const origBox0 = { ...boxes[0] };
  const origPoly0Ring = Float32Array.from(polys[0].ring);
  const origBoxLen = boxes.length;
  const origPolyLen = polys.length;

  // Reference world built synchronously
  const refWorld = createBuildingColliderWorld();
  refWorld.registerBoxGridSource('kyoto-core', bounds, boxes, polys, (x, z) => hf.height(x, z), options);

  const prevWorker = globalThis.Worker;
  let workerConstructCount = 0;
  let workerTerminateCount = 0;
  let lastTransferBuffers = [];
  let workerMode = 'success'; // 'success' | 'hang' | 'throw' | 'error-msg' | 'onerror'

  class MockColliderWorker {
    constructor(url, opts) {
      workerConstructCount++;
      assert.match(String(url), /building-collider\.worker\.ts$/);
      assert.equal(opts?.type, 'module');
      if (workerMode === 'throw') throw new Error('CSP blocked module worker');
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage(req, transfer) {
      lastTransferBuffers = Array.isArray(transfer) ? transfer : [];
      if (workerMode === 'hang') return;
      if (workerMode === 'error-msg') {
        queueMicrotask(() => {
          if (!this.terminated) this.onmessage?.({ data: { ok: false, error: 'simulated worker error' } });
        });
        return;
      }
      if (workerMode === 'onerror') {
        queueMicrotask(() => {
          if (!this.terminated) this.onerror?.(new Error('worker crashed'));
        });
        return;
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        const workerHf = Heightfield.fromSnapshot(req.heightfieldSnapshot);
        const result = packBoxGridSource(req, (x, z) => workerHf.height(x, z));
        const outTransfers = collectBoxGridResultTransferables(result);
        assert.equal(new Set(outTransfers).size, outTransfers.length);
        if (!this.terminated) {
          this.onmessage?.({ data: { ok: true, result } });
        }
      });
    }
    terminate() {
      if (!this.terminated) {
        this.terminated = true;
        workerTerminateCount++;
      }
    }
  }

  try {
    globalThis.Worker = MockColliderWorker;

    // 1. Happy path: >= 2000 buildings uses Worker, transfers buffers zero-copy, terminates immediately, matches sync 100%
    let boxFilterCalls = 0;
    let polyFilterCalls = 0;
    const countedOptions = {
      boxFilter: (b) => {
        boxFilterCalls++;
        return options.boxFilter(b);
      },
      polyFilter: (p, cx, cz) => {
        polyFilterCalls++;
        return options.polyFilter(p, cx, cz);
      },
    };
    const workerWorld = createBuildingColliderWorld();
    await workerWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      countedOptions,
      () => Promise.resolve(),
    );

    assert.equal(workerConstructCount, 1, 'should spawn worker once');
    assert.equal(workerTerminateCount, 1, 'should terminate worker immediately after completion');
    assert.ok(lastTransferBuffers.length >= 6, 'should transfer flat packed input buffers zero-copy');
    assert.equal(new Set(lastTransferBuffers).size, lastTransferBuffers.length, 'input transferables must be deduplicated');
    const liveHfBufs = new Set(hf.snapshot().filter(Boolean).map((g) => g.h.buffer));
    for (const buf of lastTransferBuffers) {
      assert.equal(liveHfBufs.has(buf), false, 'worker transfer must not detach live Heightfield buffers');
    }
    assert.ok(boxFilterCalls <= boxes.length, 'boxFilter must be evaluated at most once per box');
    assert.ok(polyFilterCalls <= polys.length, 'polyFilter must be evaluated at most once per poly');

    // Caller arrays remain untouched
    assert.equal(boxes.length, origBoxLen);
    assert.equal(polys.length, origPolyLen);
    assert.deepEqual(boxes[0], origBox0);
    assert.deepEqual(Array.from(polys[0].ring), Array.from(origPoly0Ring));

    // Bit-exact query parity on 250 queries
    assert200PlusQueryParity(refWorld, workerWorld, hf, boxes, polys, 'worker-happy-path');

    // 2. Cancellation via unregisterSource while Worker is in-flight terminates immediately without fallback
    workerMode = 'hang';
    const cancelWorld = createBuildingColliderWorld();
    const pendingUnreg = cancelWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    // Let cooperative packing complete and postMessage to hanging worker
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(workerConstructCount, 2);
    assert.equal(workerTerminateCount, 1);
    cancelWorld.unregisterSource('kyoto-core');
    assert.equal(workerTerminateCount, 2, 'unregisterSource must terminate in-flight worker immediately');
    await pendingUnreg;
    assert.equal(cancelWorld.sourceCount, 0, 'cancelled worker must not attach stale source');

    // 3. Cancellation via clear() while Worker is in-flight terminates immediately
    const pendingClear = cancelWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(workerConstructCount, 3);
    cancelWorld.clear();
    assert.equal(workerTerminateCount, 3, 'clear() must terminate in-flight worker immediately');
    await pendingClear;
    assert.equal(cancelWorld.sourceCount, 0);

    // 4. Worker constructor throws (CSP blocked): falls back cleanly to registerBoxGridSourceAsync
    workerMode = 'throw';
    const cspWorld = createBuildingColliderWorld();
    await cspWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    assert.equal(cspWorld.sourceCount, 1);
    assert200PlusQueryParity(refWorld, cspWorld, hf, boxes, polys, 'csp-fallback');

    // 5. Worker posts { ok: false }: terminates worker and falls back cleanly
    workerMode = 'error-msg';
    const errMsgWorld = createBuildingColliderWorld();
    const prevTerms = workerTerminateCount;
    await errMsgWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    assert.equal(workerTerminateCount, prevTerms + 1, 'errored worker must be terminated');
    assert.equal(errMsgWorld.sourceCount, 1);
    assert200PlusQueryParity(refWorld, errMsgWorld, hf, boxes, polys, 'error-msg-fallback');

    // 6. Worker fires onerror: terminates worker and falls back cleanly
    workerMode = 'onerror';
    const onErrWorld = createBuildingColliderWorld();
    const prevTerms2 = workerTerminateCount;
    await onErrWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    assert.equal(workerTerminateCount, prevTerms2 + 1, 'crashed worker must be terminated');
    assert.equal(onErrWorld.sourceCount, 1);

    // 7. Small dataset (< 2000 buildings): skips Worker completely and delegates to async path
    workerMode = 'success';
    const prevConstructs = workerConstructCount;
    const small = makeRealisticDataset(200, 20);
    const smallRef = createBuildingColliderWorld();
    smallRef.registerBoxGridSource('small', small.bounds, small.boxes, small.polys, (x, z) => hf.height(x, z), small.options);
    const smallWorld = createBuildingColliderWorld();
    await smallWorld.registerBoxGridSourceWorkerAsync(
      'small',
      small.bounds,
      small.boxes,
      small.polys,
      hf,
      small.options,
      () => Promise.resolve(),
    );
    assert.equal(workerConstructCount, prevConstructs, '< 2000 buildings must not spawn a Worker');
    assert200PlusQueryParity(smallRef, smallWorld, hf, small.boxes, small.polys, 'small-async-delegate');

    // 8. Heightfield without snapshot(): skips Worker and delegates to async path
    const noSnapWorld = createBuildingColliderWorld();
    await noSnapWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      { height: (x, z) => hf.height(x, z) },
      options,
      () => Promise.resolve(),
    );
    assert.equal(workerConstructCount, prevConstructs, 'hf without snapshot() must not spawn a Worker');
    assert200PlusQueryParity(refWorld, noSnapWorld, hf, boxes, polys, 'no-snapshot-fallback');

    // 9. No-Worker environment (Node without globalThis.Worker): delegates seamlessly
    delete globalThis.Worker;
    const noWorkerWorld = createBuildingColliderWorld();
    await noWorkerWorld.registerBoxGridSourceWorkerAsync(
      'kyoto-core',
      bounds,
      boxes,
      polys,
      hf,
      options,
      () => Promise.resolve(),
    );
    assert.equal(noWorkerWorld.sourceCount, 1);
    assert200PlusQueryParity(refWorld, noWorkerWorld, hf, boxes, polys, 'no-worker-fallback');
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }
});

test('real Kyoto buildings.bin (260k+ boxes & 21k+ polys) packs off-thread with bit-exact parity and < 1 ms main-thread attach', (t) => {
  const jsonPath = path.resolve('public/kyoto/buildings.json');
  const binPath = path.resolve('public/kyoto/buildings.bin');
  if (!fs.existsSync(jsonPath) || !fs.existsSync(binPath)) {
    t.skip('public/kyoto/buildings.{json,bin} not present');
    return;
  }

  const meta = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const compressed = fs.readFileSync(binPath);
  const raw =
    compressed[0] === 0x1f && compressed[1] === 0x8b
      ? zlib.gunzipSync(compressed)
      : compressed;
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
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

  const hf = makeSlopedHeightfield();
  const tSync0 = performance.now();
  const refWorld = createBuildingColliderWorld();
  refWorld.registerBoxGridSource('kyoto-core', meta.box, boxes, polys, (px, pz) => hf.height(px, pz));
  const syncMs = performance.now() - tSync0;

  const tInput0 = performance.now();
  const packedInput = packBoxGridInputSync(meta.box, boxes, polys, undefined, hf.snapshot());
  const inputMs = performance.now() - tInput0;

  const tWorker0 = performance.now();
  const workerHf = Heightfield.fromSnapshot(packedInput.heightfieldSnapshot);
  const packed = packBoxGridSource(packedInput, (px, pz) => workerHf.height(px, pz));
  const workerMs = performance.now() - tWorker0;

  const tAttach0 = performance.now();
  const packedWorld = createBuildingColliderWorld();
  packedWorld.registerPackedBoxGridSource('kyoto-core', packed);
  const attachMs = performance.now() - tAttach0;

  assert.equal(packed.boxCount > 250000, true, `expected >250k packed Kyoto boxes, got ${packed.boxCount}`);
  assert.equal(packed.polyCount > 20000, true, `expected >20k packed Kyoto polys, got ${packed.polyCount}`);
  assert.ok(attachMs < 1, `O(1) attach on real Kyoto dataset must be < 1 ms, took ${attachMs.toFixed(3)} ms`);

  // Verify bit-exact query parity across real Kyoto core buildings!
  assert200PlusQueryParity(refWorld, packedWorld, hf, boxes, polys, 'real-kyoto-core');

  t.diagnostic(
    `Kyoto buildings.bin (${nb} boxes + ${np} polys): sync=${syncMs.toFixed(1)}ms, packInput=${inputMs.toFixed(1)}ms, workerCSR=${workerMs.toFixed(1)}ms, attach=${attachMs.toFixed(3)}ms`,
  );
});
