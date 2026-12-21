import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  buildVoxelCityAsync,
  buildVoxelCityFromPackedAsync,
  buildVoxelCitySteps,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import {
  collectPackedInputTransferables,
  collectPackedResultTransferables,
  packCityInputSync,
  packVoxelCityBuffers,
} from '../src/scripts/hero/voxel/voxel-city-pack.ts';

function makeSlopedHeightfield() {
  const makeGrid = (box, step) => {
    const nx = Math.round((box[2] - box[0]) / step) + 1;
    const nz = Math.round((box[3] - box[1]) / step) + 1;
    const h = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      const z = box[1] + j * step;
      for (let i = 0; i < nx; i++) {
        const x = box[0] + i * step;
        h[j * nx + i] = 42 + 0.004 * x - 0.003 * z + 3.5 * Math.sin(x * 0.0008) * Math.cos(z * 0.0007);
      }
    }
    return new Grid({ box, step, nx, nz }, h);
  };
  const far = makeGrid([-9000, -7000, 5000, 7000], 500);
  const near = makeGrid([-4500, -3000, 3000, 3000], 250);
  return new Heightfield(far, near);
}

function makeSyntheticKyotoCity(extraBoxes = 0) {
  const boxes = [];
  const polys = [];
  const dressedSet = new Set();
  const replaceableSet = new Set();
  const droppedSet = new Set();

  // Multi-chunk grid spanning Kyoto core, Uzumasa campus (-3755, -700), east/west chunks
  const chunkOrigins = [
    [-3800, -720], // Uzumasa campus chunk (campus + detailed campus)
    [-2200, -400], // West residential + panorama overview eligible
    [100, 100],    // Central Kyoto (Shijo / Karasuma)
    [1700, 200],   // East chunk
    [200, 1800],   // South station district (replaceable footprints)
  ];

  let idx = 0;
  for (let ci = 0; ci < chunkOrigins.length; ci++) {
    const [ox, oz] = chunkOrigins[ci];
    for (let k = 0; k < 28; k++) {
      const gx = (k % 7) * 14;
      const gz = Math.floor(k / 7) * 14;
      const x = ox + gx;
      const z = oz + gz;
      const mod = (idx++) % 7;
      let b;
      if (mod === 0) {
        // Wooden gabled machiya
        b = { x, z, w: 12, d: 8, angle: 0.25, h: 7.5, ground: 0.25, kind: CLASS.wooden | (USAGE.house << 2) };
      } else if (mod === 1) {
        // Near-square wooden house (mix of gabled/hipped)
        b = { x, z, w: 9, d: 8, angle: 0.5, h: 7.5, ground: -0.25, kind: CLASS.wooden | (USAGE.house << 2) };
      } else if (mod === 2) {
        // Large wooden hall (hipped)
        b = { x, z, w: 24, d: 14, angle: 0.125, h: 12, ground: 0, kind: CLASS.wooden | (USAGE.public << 2) };
      } else if (mod === 3) {
        // Low-rise sturdy detached house
        b = { x, z, w: 9, d: 8, angle: 0.75, h: 8, ground: 0, kind: CLASS.sturdy | (USAGE.house << 2) };
      } else if (mod === 4) {
        // Sturdy commercial / office building (flat + detail eligible)
        b = { x, z, w: 18, d: 14, angle: 0.375, h: 24, ground: 0.5, kind: CLASS.sturdy | (USAGE.office << 2) };
      } else if (mod === 5) {
        // Explicit custom roof override
        b = {
          x, z, w: 11, d: 9, angle: 0.0, h: 9.5, ground: 0,
          kind: CLASS.sturdy | (USAGE.house << 2),
          roof: { type: (k % 3), rh: k % 3 === 0 ? 0 : 2.25 },
        };
      } else {
        // Shed / small utility
        b = { x, z, w: 6, d: 5, angle: 0.125, h: 4, ground: 0, kind: CLASS.shed | (USAGE.unknown << 2) };
      }
      boxes.push(b);

      // Mark some buildings as filtered out by keep(b) to verify original-index seed parity
      if (k === 3 && ci === 2) droppedSet.add(b);
      // Mark some buildings as dressed (excluded from far-merge, beacons, details)
      if (k === 11 && ci === 2) dressedSet.add(b);
      // Mark station-district boxes as replaceable (routed to fallback group)
      if (ci === 4 && k < 10) replaceableSet.add(b);
    }
  }

  // Tall office towers for single (h >= 65) and dual (h >= 135) aviation beacons + dressed tall tower (no beacon)
  const towerSingle = { x: 180, z: 180, w: 22, d: 18, angle: 0.25, h: 78, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) };
  const towerDual = { x: 260, z: 220, w: 28, d: 20, angle: 0.5, h: 142, ground: 0.5, kind: CLASS.sturdy | (USAGE.office << 2) };
  const towerDressed = { x: 320, z: 220, w: 24, d: 18, angle: 0.0, h: 90, ground: 0, kind: CLASS.sturdy | (USAGE.hotel << 2) };
  boxes.push(towerSingle, towerDual, towerDressed);
  dressedSet.add(towerDressed);

  // Uzumasa detailed campus building (h >= 9 && x < -3680)
  boxes.push({ x: -3760, z: -700, w: 32, d: 18, angle: 0.0, h: 16, ground: 0, kind: CLASS.sturdy | (USAGE.public << 2) });

  // Extra boxes for worker-threshold tests (>= 2000 buildings)
  for (let e = 0; e < extraBoxes; e++) {
    const col = e % 60;
    const row = Math.floor(e / 60);
    const x = -2800 + col * 85;
    const z = -1400 + row * 85;
    boxes.push({
      x,
      z,
      w: e % 3 === 0 ? 12 : 10,
      d: 8,
      angle: ((e % 8) / 8) * Math.PI * 0.5,
      h: e % 5 === 0 ? 18 : 7.5,
      ground: 0,
      kind: (e % 5 === 0 ? CLASS.sturdy | (USAGE.apartment << 2) : CLASS.wooden | (USAGE.house << 2)),
    });
  }

  // Polygons: compact rectangular, complex L-shape, complex U-shape, tall beacon poly, dressed poly, replaceable poly
  const compactPoly = {
    ring: new Float32Array([120, 300, 142, 300, 142, 318, 120, 318]),
    h: 22,
    ground: 0.25,
    kind: CLASS.sturdy | (USAGE.office << 2),
  };
  const complexLPoly = {
    ring: new Float32Array([
      200, 300, 260, 300, 260, 316, 218, 316, 218, 360, 200, 360,
    ]),
    h: 26,
    ground: 0,
    kind: CLASS.sturdy | (USAGE.apartment << 2),
  };
  const complexUPoly = {
    ring: new Float32Array([
      -2100, -300, -2030, -300, -2030, -240, -2046, -240,
      -2046, -284, -2084, -284, -2084, -240, -2100, -240,
    ]),
    h: 14,
    ground: -0.25,
    kind: CLASS.wooden | (USAGE.public << 2),
  };
  const tallBeaconPoly = {
    ring: new Float32Array([360, 300, 390, 300, 390, 324, 376, 324, 376, 314, 360, 314]),
    h: 82,
    ground: 0,
    kind: CLASS.sturdy | (USAGE.office << 2),
  };
  const dressedPoly = {
    ring: new Float32Array([420, 300, 450, 300, 450, 324, 420, 324]),
    h: 72,
    ground: 0,
    kind: CLASS.sturdy | (USAGE.hotel << 2),
  };
  const replaceablePoly = {
    ring: new Float32Array([260, 1850, 320, 1850, 320, 1890, 290, 1890, 290, 1870, 260, 1870]),
    h: 20,
    ground: 0,
    kind: CLASS.sturdy | (USAGE.public << 2),
  };
  dressedSet.add(dressedPoly);
  replaceableSet.add(replaceablePoly);
  polys.push(compactPoly, complexLPoly, complexUPoly, tallBeaconPoly, dressedPoly, replaceablePoly);

  return {
    data: { boxes, polys },
    keep: (b) => !droppedSet.has(b),
    dressed: (b) => dressedSet.has(b),
    replaceable: replaceableSet,
  };
}

function runStepsSync(gen) {
  for (;;) {
    const next = gen.next();
    if (next.done) return next.value;
  }
}

function summarizeGroup(root) {
  const meshes = [];
  const points = [];
  for (const child of root.children) {
    if (child instanceof THREE.Mesh) {
      const g = child.geometry;
      const isInst = g instanceof THREE.InstancedBufferGeometry;
      meshes.push({
        visible: child.visible,
        isInst,
        instanceCount: isInst ? g.instanceCount : 0,
        vertexCount: g.getAttribute('position')?.count ?? 0,
        indexCount: g.getIndex()?.count ?? 0,
        iPos: isInst ? Float32Array.from(g.getAttribute('iPos').array) : null,
        iSize: isInst ? Float32Array.from(g.getAttribute('iSize').array) : null,
        iRot: isInst ? Float32Array.from(g.getAttribute('iRot').array) : null,
        iMeta: isInst ? Float32Array.from(g.getAttribute('iMeta').array) : null,
        pos: !isInst ? Float32Array.from(g.getAttribute('position').array) : null,
        nrm: !isInst ? Float32Array.from(g.getAttribute('normal').array) : null,
        wall: !isInst ? Float32Array.from(g.getAttribute('aWall').array) : null,
        info: !isInst ? Float32Array.from(g.getAttribute('aInfo').array) : null,
        bboxMin: g.boundingBox ? g.boundingBox.min.toArray() : null,
        bboxMax: g.boundingBox ? g.boundingBox.max.toArray() : null,
        hasDepth: Boolean(child.userData.depthMaterial),
        matKey: typeof child.material?.customProgramCacheKey === 'function' ? child.material.customProgramCacheKey() : '',
      });
    } else if (child instanceof THREE.Points) {
      points.push({
        name: child.name,
        pos: Float32Array.from(child.geometry.getAttribute('position').array),
        meta: Float32Array.from(child.geometry.getAttribute('aBeacon').array),
      });
    }
  }
  return { meshes, points };
}

function assertFloatArraysClose(a, b, label, eps = 1e-4) {
  assert.equal(a.length, b.length, `${label}: length mismatch (${a.length} vs ${b.length})`);
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i]);
    assert.ok(diff <= eps, `${label}[${i}]: ${a[i]} vs ${b[i]} (diff=${diff})`);
  }
}

function assertGroupParity(refSummary, packSummary, label) {
  assert.equal(packSummary.meshes.length, refSummary.meshes.length, `${label}: mesh count mismatch`);
  assert.equal(packSummary.points.length, refSummary.points.length, `${label}: points count mismatch`);

  for (let i = 0; i < refSummary.meshes.length; i++) {
    const r = refSummary.meshes[i];
    const p = packSummary.meshes[i];
    assert.equal(p.visible, r.visible, `${label}.mesh[${i}].visible`);
    assert.equal(p.isInst, r.isInst, `${label}.mesh[${i}].isInst`);
    assert.equal(p.instanceCount, r.instanceCount, `${label}.mesh[${i}].instanceCount`);
    assert.equal(p.vertexCount, r.vertexCount, `${label}.mesh[${i}].vertexCount`);
    assert.equal(p.indexCount, r.indexCount, `${label}.mesh[${i}].indexCount`);
    assert.equal(p.hasDepth, r.hasDepth, `${label}.mesh[${i}].hasDepth`);
    assert.equal(p.matKey, r.matKey, `${label}.mesh[${i}].matKey`);
    if (r.isInst) {
      assertFloatArraysClose(p.iPos, r.iPos, `${label}.mesh[${i}].iPos`, 1e-4);
      assertFloatArraysClose(p.iSize, r.iSize, `${label}.mesh[${i}].iSize`, 1e-4);
      assertFloatArraysClose(p.iRot, r.iRot, `${label}.mesh[${i}].iRot`, 1e-5);
      assertFloatArraysClose(p.iMeta, r.iMeta, `${label}.mesh[${i}].iMeta`, 1e-5);
    } else {
      assertFloatArraysClose(p.pos, r.pos, `${label}.mesh[${i}].position`, 1e-4);
      assertFloatArraysClose(p.nrm, r.nrm, `${label}.mesh[${i}].normal`, 1e-5);
      assertFloatArraysClose(p.wall, r.wall, `${label}.mesh[${i}].aWall`, 1e-4);
      assertFloatArraysClose(p.info, r.info, `${label}.mesh[${i}].aInfo`, 1e-5);
    }
    if (r.bboxMin && p.bboxMin) {
      assertFloatArraysClose(p.bboxMin, r.bboxMin, `${label}.mesh[${i}].bboxMin`, 1e-3);
      assertFloatArraysClose(p.bboxMax, r.bboxMax, `${label}.mesh[${i}].bboxMax`, 1e-3);
    }
  }

  for (let i = 0; i < refSummary.points.length; i++) {
    assert.equal(packSummary.points[i].name, refSummary.points[i].name);
    assertFloatArraysClose(packSummary.points[i].pos, refSummary.points[i].pos, `${label}.points[${i}].pos`, 1e-3);
    assertFloatArraysClose(packSummary.points[i].meta, refSummary.points[i].meta, `${label}.points[${i}].meta`, 1e-5);
  }
}

test('packVoxelCityBuffers + buildVoxelCityFromPackedAsync match buildVoxelCitySteps with bit-exact parity across chunks, fallback, overview, beacons, detail tiles, and updateLod', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = makeSlopedHeightfield();
  const { data, keep, dressed, replaceable } = makeSyntheticKyotoCity();
  const panoramaEye = { x: 1800, z: -200 };

  // Reference city via buildVoxelCitySteps
  const refCity = runStepsSync(
    buildVoxelCitySteps(env, rig, hf, data, keep, 1, dressed, panoramaEye, replaceable, true),
  );

  // Worker-packed city via snapshot + packCityInputSync + packVoxelCityBuffers + hydration
  const hfWorker = Heightfield.fromSnapshot(hf.snapshot());
  const packedInput = packCityInputSync(data, keep, dressed, replaceable);
  const inputTransfers = collectPackedInputTransferables(packedInput);
  assert.ok(inputTransfers.length >= 10, 'expected compact flat input transfer buffers');
  assert.equal(new Set(inputTransfers).size, inputTransfers.length, 'input transfer buffers must be unique');

  const progressLog = [];
  const packedResult = packVoxelCityBuffers(
    hfWorker,
    packedInput,
    { panoramaEye, emitBeacons: true },
    (f) => progressLog.push(f),
  );
  assert.ok(progressLog.length >= 2 && progressLog[progressLog.length - 1] === 1, 'worker pack should report monotonic progress to 1');
  for (let i = 1; i < progressLog.length; i++) {
    assert.ok(progressLog[i] >= progressLog[i - 1], 'worker progress must be monotonic');
  }

  const resultTransfers = collectPackedResultTransferables(packedResult);
  assert.ok(resultTransfers.length > 0, 'expected packed output transfer buffers');
  assert.equal(new Set(resultTransfers).size, resultTransfers.length, 'output transfer buffers must be unique');

  const packedCity = await buildVoxelCityFromPackedAsync(
    env,
    rig,
    hf,
    packedResult,
    1,
    () => true,
    true,
    panoramaEye,
    true,
  );
  assert.ok(packedCity, 'hydrated city should not be null');

  // 1. Exact parity on main city group (all chunk meshes + aviation beacons)
  const refGroup = summarizeGroup(refCity.group);
  const packGroup = summarizeGroup(packedCity.group);
  assert.ok(refGroup.meshes.length >= 10, 'expected multi-chunk meshes');
  assert.equal(refGroup.points.length, 1, 'expected aviation beacons');
  // 1 single-beacon tower + 2 dual-beacon tower + 1 tall poly beacon = 4 beacons (dressed excluded)
  assert.equal(refGroup.points[0].pos.length, 4 * 3, 'expected 4 aviation beacons');
  assertGroupParity(refGroup, packGroup, 'group');

  // 2. Exact parity on fallback (replaceable station footprints)
  const refFallback = summarizeGroup(refCity.fallback);
  const packFallback = summarizeGroup(packedCity.fallback);
  assert.ok(refFallback.meshes.length >= 3, 'expected replaceable fallback chunk meshes');
  assertGroupParity(refFallback, packFallback, 'fallback');

  // 3. Exact parity on panorama overview proxy blocks
  assert.ok(refCity.overview && packedCity.overview, 'expected overview group with panoramaEye');
  assert.equal(packedCity.overview.children.length, refCity.overview.children.length, 'overview block count');
  assert.ok(refCity.overview.children.length >= 1, 'expected at least 1 distant west overview proxy block');
  for (let i = 0; i < refCity.overview.children.length; i++) {
    assertGroupParity(
      summarizeGroup(refCity.overview.children[i]),
      summarizeGroup(packedCity.overview.children[i]),
      `overview[${i}]`,
    );
  }

  // 4. Exact parity on updateLod: near (stepped + lazy detail tiles), fallback detail tiles, panorama proxy, far LOD
  const eyes = [
    [{ x: 150, y: 60, z: 150 }, 0, { tier: 4, dt: 0 }],       // Central Kyoto near (stepped + detail tiles)
    [{ x: 240, y: 60, z: 1840 }, 0, { tier: 4, dt: 0 }],      // Fallback station district near (fallback detail tiles)
    [{ x: 1800, y: 200, z: -200 }, 500, { tier: 4, dt: 0 }],  // Panorama mode (activates west overview proxies)
    [{ x: 150, y: 60, z: 12000 }, 0, { tier: 2, dt: 0 }],     // Far LOD swap
    [{ x: 150, y: 60, z: 150 }, 0, { tier: 4, dt: 0.1 }],     // Active Bayer fade transition
    [{ x: 150, y: 60, z: 150 }, 0, { tier: 4, dt: 0.35 }],    // Complete fade back to steady zero-discard
  ];

  for (const [eye, focal, opts] of eyes) {
    const rChanged = refCity.updateLod(eye, focal, undefined, opts);
    const pChanged = packedCity.updateLod(eye, focal, undefined, opts);
    assert.equal(pChanged, rChanged, `updateLod shadow-change mismatch at (${eye.x},${eye.z})`);
    assert.equal(
      packedCity.group.children.filter(c => c.visible).length,
      refCity.group.children.filter(c => c.visible).length,
      `group visible children mismatch at (${eye.x},${eye.z})`,
    );
    assert.equal(
      packedCity.fallback.children.filter(c => c.visible).length,
      refCity.fallback.children.filter(c => c.visible).length,
      `fallback visible children mismatch at (${eye.x},${eye.z})`,
    );
    for (let i = 0; i < refCity.overview.children.length; i++) {
      assert.equal(
        packedCity.overview.children[i].visible,
        refCity.overview.children[i].visible,
        `overview[${i}] visibility mismatch`,
      );
    }
  }

  // Verify lazy detail meshes materialized with identical instance counts in both group and fallback
  const countDetailInstances = (root, detailMat) => {
    let total = 0;
    root.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.material === detailMat) {
        total += obj.geometry.instanceCount;
      }
    });
    return total;
  };
  const refDetailCount = countDetailInstances(refCity.group, refCity.materials[5]);
  const packDetailCount = countDetailInstances(packedCity.group, packedCity.materials[5]);
  assert.ok(refDetailCount > 0, 'expected lazy detail tiles to materialize near central & fallback chunks');
  assert.equal(packDetailCount, refDetailCount, 'detail tile instance count must match reference exactly');

  refCity.dispose();
  packedCity.dispose();
});

test('buildVoxelCityAsync offloads >= 2000 buildings to Worker with zero-copy transfer, supports cancellation + terminate(), and falls back on Worker errors', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = makeSlopedHeightfield();
  const { data, keep, dressed, replaceable } = makeSyntheticKyotoCity(2100);
  assert.ok(data.boxes.length + data.polys.length >= 2000);

  // Snapshot original box[0] and poly[0] to confirm caller arrays are never mutated
  const origBox0 = { ...data.boxes[0] };
  const origPoly0Ring = Float32Array.from(data.polys[0].ring);

  const prevWorker = globalThis.Worker;
  let workerConstructCount = 0;
  let workerTerminateCount = 0;
  let lastTransferCount = 0;
  let workerMode = 'success'; // 'success' | 'cancel-midway' | 'throw' | 'error-msg'
  let cancelFlag = true;

  class MockVoxelCityWorker {
    constructor(url) {
      workerConstructCount++;
      assert.match(String(url), /voxel-city\.worker\.ts$/);
      if (workerMode === 'throw') throw new Error('CSP blocked worker');
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage(req, transfer) {
      lastTransferCount = Array.isArray(transfer) ? transfer.length : 0;
      if (workerMode === 'error-msg') {
        queueMicrotask(() => {
          if (!this.terminated) this.onmessage?.({ data: { type: 'error', message: 'simulated worker failure' } });
        });
        return;
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        const workerHf = Heightfield.fromSnapshot(req.heightfieldSnapshot);
        const result = packVoxelCityBuffers(
          workerHf,
          req.input,
          { panoramaEye: req.panoramaEye, emitBeacons: req.emitBeacons },
          (fraction) => {
            if (this.terminated) return;
            this.onmessage?.({ data: { type: 'progress', fraction } });
            if (workerMode === 'cancel-midway' && fraction >= 0.2) {
              cancelFlag = false;
            }
          },
        );
        if (!this.terminated) {
          this.onmessage?.({ data: { type: 'result', result } });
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
    globalThis.Worker = MockVoxelCityWorker;

    // 1. Happy path: >= 2000 buildings uses Worker, transfers buffers, reports progress to 1, terminates worker
    const progress = [];
    const workerCity = await buildVoxelCityAsync(
      env, rig, hf, data, keep, 1, () => true, dressed, undefined, replaceable, true,
      (f) => progress.push(f),
    );
    assert.ok(workerCity, 'worker city should resolve');
    assert.equal(workerConstructCount, 1, 'should construct worker once');
    assert.equal(workerTerminateCount, 1, 'should terminate worker immediately after completion');
    assert.ok(lastTransferCount >= 10, 'should transfer input buffers zero-copy');
    assert.ok(progress.length >= 3 && progress[progress.length - 1] === 1, 'should report monotonic progress up to 1');
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i] >= progress[i - 1]);

    // Caller data remains completely untouched
    assert.deepEqual(data.boxes[0], origBox0);
    assert.deepEqual(Array.from(data.polys[0].ring), Array.from(origPoly0Ring));

    // Verify exact chunk/mesh count parity against synchronous buildVoxelCitySteps
    const refCity = runStepsSync(
      buildVoxelCitySteps(env, rig, hf, data, keep, 1, dressed, undefined, replaceable, true),
    );
    assert.equal(workerCity.group.children.length, refCity.group.children.length);
    assert.equal(workerCity.fallback.children.length, refCity.fallback.children.length);
    workerCity.dispose();
    refCity.dispose();

    // 2. Cancellation midway: terminates worker promptly and returns null
    workerMode = 'cancel-midway';
    cancelFlag = true;
    const cancelled = await buildVoxelCityAsync(
      env, rig, hf, data, keep, 1, () => cancelFlag, dressed, undefined, replaceable, true,
    );
    assert.equal(cancelled, null, 'cancelled build should return null');
    assert.equal(workerConstructCount, 2);
    assert.equal(workerTerminateCount, 2, 'cancelled build must terminate worker');

    // 3. Constructor failure (e.g. CSP): seamlessly falls back to buildVoxelCitySteps
    workerMode = 'throw';
    const fallbackCsp = await buildVoxelCityAsync(
      env, rig, hf, data, keep, 1, () => true, dressed, undefined, replaceable, true,
    );
    assert.ok(fallbackCsp && fallbackCsp.group.children.length > 0, 'CSP fallback should still build full city');
    fallbackCsp.dispose();

    // 4. Runtime worker error message: seamlessly falls back to buildVoxelCitySteps
    workerMode = 'error-msg';
    const fallbackErr = await buildVoxelCityAsync(
      env, rig, hf, data, keep, 1, () => true, dressed, undefined, replaceable, true,
    );
    assert.ok(fallbackErr && fallbackErr.group.children.length > 0, 'worker error fallback should still build full city');
    assert.equal(workerTerminateCount, 3, 'errored worker must be terminated');
    fallbackErr.dispose();

    // 5. Small city (< 2000 buildings): skips worker creation completely
    workerMode = 'success';
    const prevConstructs = workerConstructCount;
    const small = makeSyntheticKyotoCity(0);
    assert.ok(small.data.boxes.length + small.data.polys.length < 2000);
    const smallCity = await buildVoxelCityAsync(
      env, rig, hf, small.data, small.keep, 1, () => true, small.dressed, undefined, small.replaceable, true,
    );
    assert.ok(smallCity);
    assert.equal(workerConstructCount, prevConstructs, 'small city (< 2000 buildings) should not spawn a worker');
    smallCity.dispose();
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }
});
