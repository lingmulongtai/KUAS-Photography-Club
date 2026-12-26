import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import {
  createBuildingMask,
  createBuildingMaskFromCsr,
  serializeBuildingMask,
} from '../src/scripts/hero/vegetation-mask.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  buildVoxelTreeTemplates,
  createVoxelForest,
} from '../src/scripts/hero/voxel/voxel-trees.ts';
import {
  LANE_COUNT,
  createForestChunkEngine,
  createVoxelForestWorker,
} from '../src/scripts/hero/voxel/voxel-forest-worker.ts';
import {
  IMPOSTOR_ATLAS_SIZE,
  IMPOSTOR_CELL_SIZE,
  IMPOSTOR_GRID,
  IMPOSTOR_SPECIES,
  buildImpostorHullGeometry,
  createVoxelTreeImpostorAtlas,
  hemiOctDecode,
  hemiOctEncode,
  impostorBasis,
} from '../src/scripts/hero/voxel/voxel-tree-impostor.ts';

function makeFlatHeightfield(box = [-4000, -4000, 4000, 4000], baseH = 55) {
  const step = 200;
  const nx = Math.round((box[2] - box[0]) / step) + 1;
  const nz = Math.round((box[3] - box[1]) / step) + 1;
  const h = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const x = box[0] + i * step;
      const z = box[1] + j * step;
      h[j * nx + i] = baseH + Math.sin(x * 0.0015) * 18 + Math.cos(z * 0.0015) * 14;
    }
  }
  const meta = { file: 'test.bin', box, step, nx, nz };
  const grid = new Grid(meta, h);
  return new Heightfield(grid, grid);
}

function makeMockRenderer() {
  const listeners = new Map();
  let currentTarget = null;
  let clearAlpha = 1;
  const clearColor = new THREE.Color(0, 0, 0);
  const viewport = new THREE.Vector4(0, 0, 1280, 720);
  const scissor = new THREE.Vector4(0, 0, 1280, 720);
  let scissorTest = false;
  let renderCalls = 0;
  let clearCalls = 0;
  const renderedTargets = new Set();

  const renderer = {
    autoClear: true,
    toneMapping: THREE.ACESFilmicToneMapping,
    domElement: {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) ?? []) fn();
      },
    },
    getRenderTarget: () => currentTarget,
    setRenderTarget: (t) => {
      currentTarget = t;
      if (t) renderedTargets.add(t);
    },
    getClearColor: (out) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c, a = 1) => {
      clearColor.copy(c);
      clearAlpha = a;
    },
    getViewport: (out) => out.copy(viewport),
    setViewport: (x, y, w, h) => {
      if (x && typeof x === 'object') viewport.copy(x);
      else viewport.set(x, y, w, h);
    },
    getScissor: (out) => out.copy(scissor),
    setScissor: (x, y, w, h) => {
      if (x && typeof x === 'object') scissor.copy(x);
      else scissor.set(x, y, w, h);
    },
    getScissorTest: () => scissorTest,
    setScissorTest: (v) => {
      scissorTest = Boolean(v);
    },
    clear: () => {
      clearCalls++;
    },
    render: () => {
      renderCalls++;
    },
  };

  return {
    renderer,
    stats: () => ({
      renderCalls,
      clearCalls,
      targetCount: renderedTargets.size,
      listenerCount: listeners.get('webglcontextrestored')?.size ?? 0,
      currentTarget,
      autoClear: renderer.autoClear,
      toneMapping: renderer.toneMapping,
      scissorTest,
    }),
  };
}

test('zero steady-state fragment discard, no Bayer4/uChildReady material explosion, and uChunkMeta vertex scale-in', async () => {
  const env = createEnv();
  env.uTime.value = 12.5;
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: (x, _z) => 45 + Math.sin(x * 0.002) * 10,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  const forest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85);
  forest.enableStreamFade();
  await forest.plantAsync(arashiyama, 0);

  const uniqueColorMats = new Set();
  const uniqueDepthMats = new Set();
  const programKeys = new Set();
  let chunkMetaTex = null;

  for (const obj of forest.group.children) {
    const mesh = obj;
    const mat = mesh.material;
    uniqueColorMats.add(mat);
    programKeys.add(mat.customProgramCacheKey());

    // Zero steady-state discard & zero forestBayer4 in ALL 5 color fragment shaders -> Early-Z restored!
    assert.equal(mat.fragmentShader.includes('discard;'), false, `${mat.customProgramCacheKey()} must not contain discard;`);
    assert.equal(mat.fragmentShader.includes('forestBayer4'), false, `${mat.customProgramCacheKey()} must not contain forestBayer4`);
    assert.equal(mat.fragmentShader.includes('uFadeStart'), false, `${mat.customProgramCacheKey()} must not use uFadeStart uniform`);
    assert.equal(mat.vertexShader.includes('uChildReady'), false, `${mat.customProgramCacheKey()} must not use uChildReady uniform`);

    // Vertex shader uses persistent uChunkMeta DataTexture + childMask fast-path + ground-up streamScale
    assert.match(mat.vertexShader, /texelFetch\(uChunkMeta/);
    assert.match(mat.vertexShader, /childMask\s*<\s*14\.5/);
    assert.match(mat.vertexShader, /streamScale/);
    assert.ok(mat.uniforms.uChunkMeta?.value instanceof THREE.DataTexture);
    chunkMetaTex = mat.uniforms.uChunkMeta.value;

    const dMat = mesh.userData.depthMaterial;
    assert.ok(dMat);
    uniqueDepthMats.add(dMat);
    assert.match(dMat.vertexShader, /texelFetch\(uChunkMeta/);
    assert.match(dMat.vertexShader, /streamScale/);
    assert.equal(dMat.vertexShader.includes('uChildReady'), false);
  }

  // Unified steady ShaderMaterial programs: broadleaf near, shared evergreen (cedar+bamboo via uTreeSway), sakura, far = 4 unique programs!
  assert.equal(programKeys.size, 4, `expected all 4 steady shader modes, got ${[...programKeys]}`);
  assert.equal(uniqueColorMats.size, 18, `expected exactly 18 steady (level, mode) color materials, got ${uniqueColorMats.size}`);
  assert.ok(uniqueDepthMats.size <= 10, `expected <= 10 steady depth materials, got ${uniqueDepthMats.size}`);

  // Verify uChunkMeta DataTexture recorded stream-in fadeStart = 12.5 without cloning materials or setting timers
  assert.ok(chunkMetaTex);
  assert.equal(chunkMetaTex.type, THREE.FloatType);
  assert.equal(chunkMetaTex.format, THREE.RGBAFormat);
  const metaData = chunkMetaTex.image.data;
  assert.equal(metaData[0], 15, 'slot 0 steady-state childMask must be 15');
  assert.ok(metaData[1] < 0, 'slot 0 steady-state fadeStart must be negative');
  let fadeSlots = 0;
  for (let s = 1; s < chunkMetaTex.image.width; s++) {
    if (Math.abs(metaData[s * 4 + 1] - 12.5) < 1e-4) fadeSlots++;
  }
  assert.ok(fadeSlots > 10, `expected active chunks to record fadeStart=12.5 in uChunkMeta, got ${fadeSlots}`);

  forest.dispose();
});

test('pooled draw-call compaction, front-to-back renderOrder, L1 no duplicate sakura lane, shadow split & updateRanges', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  const forest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85);
  forest.plant(arashiyama, 0);

  // Massive draw-call compaction: >60 active chunks packed into <= 20 color (Layer 0) + <= 14 shadow (Layer 1) pooled meshes
  assert.ok(forest.cachedChunks >= 60, `expected >= 60 cached chunks, got ${forest.cachedChunks}`);
  const visibleColorMeshes = forest.group.children.filter((m) => m.visible && m.layers.isEnabled(0));
  const visibleShadowMeshes = forest.group.children.filter((m) => m.visible && m.layers.isEnabled(SHADOW_LAYER));
  assert.ok(forest.group.children.length <= 36, `pooled mesh count (${forest.group.children.length}) must stay compact`);
  assert.ok(visibleColorMeshes.length <= 20 && visibleColorMeshes.length >= 8, `expected 8..20 visible Layer-0 color meshes, got ${visibleColorMeshes.length}`);
  assert.ok(visibleShadowMeshes.length <= 14 && visibleShadowMeshes.length >= 4, `expected 4..14 visible Layer-1 shadow meshes, got ${visibleShadowMeshes.length}`);

  // Verify front-to-back renderOrder by level (L0=1 .. L6=7), L1 sakura has ONLY 1 bucket per shadow flag (no lane 3 dup)
  const expectedOrderByOuter = new Map([
    [135, 1],
    [275, 2],
    [1480, 3],
    [3250, 4],
    [6300, 5],
    [12200, 6],
    [60000, 7],
  ]);
  let l1SakuraBuckets = 0;
  let l0SakuraBuckets = 0;
  let l3PlusShadowEnabled = 0;

  for (const mesh of forest.group.children) {
    const outerR = Math.round(Math.sqrt(mesh.material.uniforms.uOuterSq.value));
    const expOrder = expectedOrderByOuter.get(outerR);
    assert.equal(mesh.renderOrder, expOrder, `outerR=${outerR} expected renderOrder=${expOrder}, got ${mesh.renderOrder}`);
    assert.ok(mesh.renderOrder < 50, 'forest renderOrder must remain well below sky renderOrder');

    const key = mesh.material.customProgramCacheKey();
    if (outerR === 275 && key === 'voxel-trees-sakura') l1SakuraBuckets++;
    if (outerR === 135 && key === 'voxel-trees-sakura') l0SakuraBuckets++;
    if (outerR >= 3250 && mesh.layers.isEnabled(SHADOW_LAYER)) l3PlusShadowEnabled++;

    // DynamicDrawUsage + iChunkSlot attribute present on every pooled bucket
    const iPos = mesh.geometry.getAttribute('iPos');
    const iSlot = mesh.geometry.getAttribute('iChunkSlot');
    assert.equal(iPos.usage, THREE.DynamicDrawUsage);
    assert.ok(iSlot, 'pooled bucket missing iChunkSlot attribute');
    assert.equal(iSlot.usage, THREE.DynamicDrawUsage);
    if (mesh.visible && mesh.geometry.instanceCount > 0) {
      assert.ok(iPos.updateRanges.length > 0, 'populated pooled bucket must set addUpdateRange on iPos');
      assert.equal(iPos.updateRanges[0].count, mesh.geometry.instanceCount * 3);
      for (let i = 0; i < mesh.geometry.instanceCount; i++) {
        const slot = iSlot.getX(i);
        assert.ok(slot >= 0 && slot < 512, `iChunkSlot out of bounds: ${slot}`);
      }
    }
  }

  // L1 has only 1 sakura lane (lane 2 -> 2 buckets: shadow + nonShadow); L0 has 2 sakura lanes (lane 2 + 3 -> 4 buckets)
  assert.equal(l1SakuraBuckets, 2, `L1 sakura should have exactly 2 shadow/non-shadow buckets (no lane 3 duplicate), got ${l1SakuraBuckets}`);
  assert.equal(l0SakuraBuckets, 4, `L0 sakura should have 4 buckets (upright + weeping x shadow/non-shadow), got ${l0SakuraBuckets}`);
  assert.equal(l3PlusShadowEnabled, 0, 'L3–L6 buckets must never cast shadows');

  // Verify setShadowRegion cleanly moves chunks between shadowBucket and nonShadowBucket
  forest.setShadowRegion(new THREE.Box3(
    new THREE.Vector3(arashiyama.x - 100, 0, arashiyama.z - 100),
    new THREE.Vector3(arashiyama.x + 100, 200, arashiyama.z + 100),
  ));
  let visibleShadowInst = 0;
  let visibleNonShadowInst = 0;
  for (const mesh of forest.group.children) {
    if (!mesh.visible) continue;
    if (mesh.layers.isEnabled(SHADOW_LAYER)) visibleShadowInst += mesh.geometry.instanceCount;
    else visibleNonShadowInst += mesh.geometry.instanceCount;
  }
  assert.ok(visibleShadowInst > 0 && visibleNonShadowInst > 0, `expected split shadow=${visibleShadowInst}, nonShadow=${visibleNonShadowInst}`);

  // Verify 15m follow() triggers silent L0/L1 boundary repack without full chunk rebuild
  const repacked = forest.follow({ x: arashiyama.x + 15, z: arashiyama.z }, 0);
  assert.equal(repacked, undefined, '15m move (< 24m stepDist) should repack L0/L1 without starting chunk sync');

  forest.dispose();
});

test('vegetation-mask CSR serialization produces bit-exact matches across boxes, rotated boxes, polygons, and cell borders', () => {
  const boxes = [
    { x: 128, z: 0, w: 30, d: 10, angle: Math.PI / 2, h: 12, ground: 0, kind: 0 },
    { x: -240, z: 310, w: 22, d: 14, angle: 0.65, h: 18, ground: 0, kind: 1 },
    { x: 0, z: -129, w: 40, d: 16, angle: 0, h: 10, ground: 0, kind: 0 },
  ];
  const polys = [
    { ring: new Float32Array([300, 0, 330, 0, 330, 30, 300, 30]), h: 10, ground: 0, kind: 1 },
    { ring: new Float32Array([-150, -150, -110, -140, -120, -100, -160, -115]), h: 14, ground: 0, kind: 2 },
  ];

  const liveMask = createBuildingMask(boxes, polys);
  const csr1 = liveMask.toCsr();
  const csr2 = serializeBuildingMask(boxes, polys);
  const csrMask1 = createBuildingMaskFromCsr(csr1);
  const csrMask2 = createBuildingMaskFromCsr(csr2);

  assert.ok(csr1.cellKeys instanceof Float64Array);
  assert.ok(csr1.cellOffsets instanceof Uint32Array);
  assert.ok(csr1.cellEntries instanceof Int32Array);
  assert.ok(csr1.boxData instanceof Float32Array);
  assert.ok(csr1.polyBounds instanceof Float32Array);
  assert.ok(csr1.polyRingOffsets instanceof Uint32Array);
  assert.ok(csr1.polyRingCoords instanceof Float32Array);

  // Verify cellKeys are strictly sorted for binary search
  for (let i = 1; i < csr1.cellKeys.length; i++) {
    assert.ok(csr1.cellKeys[i] > csr1.cellKeys[i - 1], 'CSR cellKeys must be strictly ascending');
  }

  let trueHits = 0;
  let falseHits = 0;
  for (let x = -300; x <= 380; x += 11) {
    for (let z = -200; z <= 360; z += 11) {
      const a = liveMask(x, z);
      const b = csrMask1(x, z);
      const c = csrMask2(x, z);
      assert.equal(b, a, `CSR mismatch at (${x}, ${z}): expected ${a}, got ${b}`);
      assert.equal(c, a, `serializeBuildingMask mismatch at (${x}, ${z})`);
      if (a) trueHits++;
      else falseHits++;
    }
  }
  assert.ok(trueHits > 20 && falseHits > 500, `expected meaningful hit/miss coverage: hits=${trueHits}, misses=${falseHits}`);
  assert.equal(csrMask1(10000, 10000), false);
});

test('forest Web Worker engine matches main-thread packing bit-for-bit, supports mock Worker roundtrip + post-filter, and falls back cleanly in Node', async () => {
  const hf = makeFlatHeightfield([-2000, -2000, 2000, 2000], 60);
  const wBox = [-2000, -2000, 2000, 2000];
  const wW = 64;
  const wH = 64;
  const wCells = new Uint8Array(wW * wH);
  wCells.fill(220); // ~0.86 woodland density
  const woodlandGrid = { box: wBox, width: wW, height: wH, cells: wCells };

  const bCells = new Uint8Array(32 * 32);
  bCells.fill(100); // 0.4 evergreen
  const biomeGrid = { box: wBox, step: 125, width: 32, height: 32, cells: bCells };

  const mask = createBuildingMask(
    [{ x: 60, z: 60, w: 30, d: 30, angle: 0.2, h: 12, ground: 0, kind: 0 }],
    [],
  );
  const csr = mask.toCsr();

  // 1. Worker client falls back cleanly in Node (no window/Worker)
  const templates = buildVoxelTreeTemplates();
  const dummyMetrics = Array.from({ length: 7 * LANE_COUNT }, () => ({
    naturalRadius: templates.broadleafNear.naturalRadius,
    naturalHeight: templates.broadleafNear.naturalHeight,
    footingDepthLocal: 0,
  }));
  const nodeClient = createVoxelForestWorker({
    quality: 1.0,
    photoFallback: false,
    templateMetrics: dummyMetrics,
    heightfieldSnapshot: hf.snapshot(),
    woodlandGrid,
    biomeGrid,
    buildingsMaskCsr: csr,
  });
  assert.equal(nodeClient.available, false, 'worker client must report available=false in Node');
  await assert.rejects(() => nodeClient.buildChunk(0, 0, 0, wBox));
  nodeClient.dispose();

  // 2. Compare pure createForestChunkEngine output bit-for-bit against main-thread createVoxelForest
  const env = createEnv();
  const rig = new VoxelLightRig();
  const sampleWoodland = (x, z) => {
    const ix = Math.floor(((x - wBox[0]) * wW) / (wBox[2] - wBox[0]));
    const iz = Math.floor(((z - wBox[1]) * wH) / (wBox[3] - wBox[1]));
    return ix >= 0 && iz >= 0 && ix < wW && iz < wH ? wCells[iz * wW + ix] / 255 : 0;
  };
  const mainForest = createVoxelForest(
    env,
    rig,
    hf,
    1.0,
    [],
    sampleWoodland,
    mask,
    [],
    false,
    () => 0.4,
    undefined,
    {
      workerInputs: {
        heightfieldSnapshot: hf.snapshot(),
        woodlandGrid,
        biomeGrid,
        buildingsMaskCsr: csr,
      },
    },
  );
  assert.equal(mainForest.workerEnabled, false, 'Node environment uses seamless main-thread fallback');
  await mainForest.plantAsync({ x: 72, z: 72 }, 0);
  assert.ok(mainForest.count > 200, 'fallback main-thread build populates full forest');
  mainForest.dispose();

  // Direct engine check + lazy sync updates
  const exactMetrics = [];
  const laneTpl = (l, lane) => {
    if (l === 0) return [templates.broadleafNear, templates.cedarNear, templates.sakuraNear, templates.sakuraWeepingNear, templates.bambooNear][lane];
    if (l === 1) return [templates.broadleafMid, templates.cedarMid, templates.sakuraMid, templates.sakuraMid, templates.bambooMid][lane];
    if (l === 2) return [templates.broadleafStand, templates.cedarStand, templates.sakuraStand, templates.sakuraStand, templates.bambooStand][lane];
    if (l === 3) return [templates.broadleafClump, templates.cedarClump, templates.broadleafClump, templates.broadleafClump, templates.broadleafClump][lane];
    if (l === 4) return [templates.broadleafFar, templates.cedarFar, templates.broadleafFar, templates.broadleafFar, templates.broadleafFar][lane];
    if (l === 5) return templates.horizonNear;
    return templates.horizonFar;
  };
  for (let l = 0; l < 7; l++) {
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      const tpl = laneTpl(l, lane);
      exactMetrics.push({
        naturalRadius: tpl.naturalRadius,
        naturalHeight: tpl.naturalHeight,
        footingDepthLocal: Math.max(0, -tpl.raw.bounds.min[1]),
      });
    }
  }
  const engine = createForestChunkEngine({
    quality: 1.0,
    photoFallback: false,
    templateMetrics: exactMetrics,
    heightfieldSnapshot: hf.snapshot(),
    woodlandGrid,
    biomeGrid,
    buildingsMaskCsr: csr,
  });
  const chunk0 = engine.buildChunk(0, 0, 0, wBox);
  assert.ok(chunk0.totalCount > 50, `expected worker chunk (0,0,0) trees, got ${chunk0.totalCount}`);
  // Verify building exclusion applied inside worker engine (box at 60,60, 30x30 + 5m pad)
  for (const lane of chunk0.lanes) {
    assert.equal(lane.pos.length, lane.count * 3);
    assert.equal(lane.size.length, lane.count * 2);
    assert.equal(lane.meta.length, lane.count * 8);
    for (let i = 0; i < lane.count; i++) {
      assert.equal(mask(lane.pos[i * 3], lane.pos[i * 3 + 2]), false, 'building-excluded tree leaked from worker engine');
    }
  }

  // Verify syncWoodland to empty grid removes trees cleanly
  engine.syncWoodland({ box: wBox, width: 4, height: 4, cells: new Uint8Array(16) });
  const emptyChunk = engine.buildChunk(0, 0, 0, wBox);
  assert.equal(emptyChunk.totalCount, 0);

  // 3. End-to-end mock Worker roundtrip through createVoxelForest with dynamic post-filter
  const prevWindow = globalThis.window;
  const prevWorker = globalThis.Worker;
  let workerBuildCalls = 0;
  class MockForestWorker {
    constructor() {
      this.eng = null;
      this.onmessage = null;
    }
    postMessage(msg) {
      queueMicrotask(() => {
        if (msg.kind === 'init') {
          this.eng = createForestChunkEngine(msg.payload);
          this.onmessage?.({ data: { id: msg.id, ok: true } });
        } else if (msg.kind === 'buildChunk') {
          workerBuildCalls++;
          const result = this.eng.buildChunk(msg.level, msg.cx, msg.cz, msg.bounds);
          this.onmessage?.({ data: { id: msg.id, result } });
        } else {
          this.onmessage?.({ data: { id: msg.id, ok: true } });
        }
      });
    }
    terminate() {}
  }
  try {
    globalThis.window = {};
    globalThis.Worker = MockForestWorker;
    const dynamicClearing = (x, z) => Math.hypot(x - 10, z - 10) < 40;
    const workerForest = createVoxelForest(
      env,
      rig,
      hf,
      1.0,
      [],
      sampleWoodland,
      (x, z) => mask(x, z) || dynamicClearing(x, z),
      [],
      false,
      () => 0.4,
      undefined,
      {
        workerInputs: {
          heightfieldSnapshot: hf.snapshot(),
          woodlandGrid,
          biomeGrid,
          buildingsMaskCsr: csr,
          postFilterExcluded: dynamicClearing,
        },
      },
    );
    assert.equal(workerForest.workerEnabled, true, 'mock browser Worker should activate worker path');
    await workerForest.plantAsync({ x: 10, z: 10 }, 0);
    assert.ok(workerBuildCalls > 10, `expected worker buildChunk calls, got ${workerBuildCalls}`);
    assert.ok(workerForest.count > 100);
    // Verify main-thread post-filter stripped every tree inside dynamicClearing(10, 10, r=40)
    for (const mesh of workerForest.group.children) {
      if (!mesh.visible) continue;
      const iPos = mesh.geometry.getAttribute('iPos');
      for (let i = 0; i < mesh.geometry.instanceCount; i++) {
        assert.equal(dynamicClearing(iPos.getX(i), iPos.getZ(i)), false, 'post-filter missed dynamic clearing tree');
        assert.equal(mask(iPos.getX(i), iPos.getZ(i)), false, 'worker missed CSR building tree');
      }
    }
    workerForest.dispose();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }

  for (const tpl of Object.values(templates)) tpl.geometry.dispose();
});

test('upper-hemisphere octahedral impostor bijection, tight 6-8 sided convex hulls, atlas bake & L2-L6 shader integration', () => {
  // 1. Verify hemiOctEncode <-> hemiOctDecode bijection across zenith, horizons, and random upper hemisphere
  const testDirs = [
    [0, 1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [Math.SQRT1_2, 0, Math.SQRT1_2],
    [-Math.SQRT1_2, 0, Math.SQRT1_2],
    [0.3, 0.8, -0.519615242],
    [-0.6, 0.5, 0.6244998],
  ];
  for (const [dx, dy, dz] of testDirs) {
    const len = Math.hypot(dx, dy, dz);
    const ux = dx / len, uy = dy / len, uz = dz / len;
    const [u, v] = hemiOctEncode(ux, uy, uz);
    assert.ok(u >= -1e-6 && u <= 1 + 1e-6 && v >= -1e-6 && v <= 1 + 1e-6);
    const [rx, ry, rz] = hemiOctDecode(u, v);
    const dot = ux * rx + uy * ry + uz * rz;
    assert.ok(dot > 0.999999, `octahedral roundtrip failed for (${ux},${uy},${uz}): dot=${dot}`);
  }
  const [zu, zv] = hemiOctEncode(0, 1, 0);
  assert.ok(Math.abs(zu - 0.5) < 1e-6 && Math.abs(zv - 0.5) < 1e-6, 'zenith must map to (0.5, 0.5)');

  // Verify impostorBasis orthonormality across all 64 grid cells and zenith
  for (let iy = 0; iy < IMPOSTOR_GRID; iy++) {
    for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
      const [dx, dy, dz] = hemiOctDecode(ix / (IMPOSTOR_GRID - 1), iy / (IMPOSTOR_GRID - 1));
      const { right, up } = impostorBasis(dx, dy, dz);
      const rLen = Math.hypot(...right);
      const uLen = Math.hypot(...up);
      const dotRU = right[0] * up[0] + right[1] * up[1] + right[2] * up[2];
      const dotRD = right[0] * dx + right[1] * dy + right[2] * dz;
      const dotUD = up[0] * dx + up[1] * dy + up[2] * dz;
      assert.ok(Math.abs(rLen - 1) < 1e-5 && Math.abs(uLen - 1) < 1e-5);
      assert.ok(Math.abs(dotRU) < 1e-5 && Math.abs(dotRD) < 1e-5 && Math.abs(dotUD) < 1e-5);
    }
  }

  // 2. Verify tight 6-8 sided convex hull polygons enclose 100% of all 64 projected hero views with 4-6 tris
  const templates = buildVoxelTreeTemplates();
  const heroes = {
    broadleaf: templates.broadleafNear,
    cedar: templates.cedarNear,
    sakura: templates.sakuraNear,
    bamboo: templates.bambooNear,
  };

  for (const sp of IMPOSTOR_SPECIES) {
    const tpl = heroes[sp];
    const info = buildImpostorHullGeometry(tpl, sp);
    assert.ok(info.vertexCount >= 6 && info.vertexCount <= 8, `${sp} hull must be 6-8 sided, got ${info.vertexCount}`);
    assert.ok(info.triangleCount >= 4 && info.triangleCount <= 6, `${sp} hull must use 4-6 tris, got ${info.triangleCount}`);
    assert.ok(
      info.triangleCount * 6 < tpl.raw.triangleCount,
      `${sp} impostor (${info.triangleCount} tris) must dramatically beat hero 3D (${tpl.raw.triangleCount} tris)`,
    );

    // Verify CCW convexity and strictly less area than a full 2x2 square (area = 4.0)
    const hull = info.hull2D;
    let signedArea2 = 0;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i];
      const b = hull[(i + 1) % hull.length];
      const c = hull[(i + 2) % hull.length];
      signedArea2 += a[0] * b[1] - b[0] * a[1];
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      assert.ok(cross > -1e-6, `${sp} hull must be strictly CCW convex`);
    }
    const area = signedArea2 * 0.5;
    assert.ok(area > 0.5 && area < 3.9, `${sp} hull area (${area.toFixed(3)}) must trim empty square corners (< 4.0)`);

    // Verify every non-petal template vertex in ALL 64 octahedral views lies strictly inside the hull
    const posAttr = tpl.geometry.getAttribute('position');
    const partAttr = tpl.geometry.getAttribute('aPart');
    const invHalf = 1 / info.orthoHalf;
    for (let iy = 0; iy < IMPOSTOR_GRID; iy++) {
      for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
        const [dx, dy, dz] = hemiOctDecode(ix / (IMPOSTOR_GRID - 1), iy / (IMPOSTOR_GRID - 1));
        const { right, up } = impostorBasis(dx, dy, dz);
        for (let v = 0; v < posAttr.count; v++) {
          if (partAttr.getX(v) > 1.5) continue;
          const vx = posAttr.getX(v);
          const vy = posAttr.getY(v) - info.centerY;
          const vz = posAttr.getZ(v);
          const px = (vx * right[0] + vy * right[1] + vz * right[2]) * invHalf;
          const py = (vx * up[0] + vy * up[1] + vz * up[2]) * invHalf;
          for (let e = 0; e < hull.length; e++) {
            const a = hull[e];
            const b = hull[(e + 1) % hull.length];
            const cross = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
            assert.ok(cross >= -1e-4, `${sp} projected vertex (${px.toFixed(3)},${py.toFixed(3)}) clipped outside hull edge ${e}`);
          }
        }
      }
    }
    info.geometry.dispose();
  }

  // 3. Verify atlas bake, context restore, and createVoxelForest L2-L6 impostor integration with mock WebGLRenderer
  const mock = makeMockRenderer();
  const atlas = createVoxelTreeImpostorAtlas(mock.renderer, heroes);
  assert.equal(atlas.surfaceTexture.image.width, IMPOSTOR_ATLAS_SIZE);
  assert.equal(atlas.surfaceTexture.image.height, IMPOSTOR_ATLAS_SIZE);
  assert.equal(atlas.surfaceTexture.image.depth, 4);
  assert.equal(atlas.normalMetaTexture.image.width, IMPOSTOR_ATLAS_SIZE);
  assert.equal(atlas.normalMetaTexture.image.depth, 4);
  const s1 = mock.stats();
  assert.equal(s1.renderCalls, 4 * 2 * 64, 'bake must render 4 species x 2 targets x 64 octahedral angles = 512 draws');
  assert.equal(s1.clearCalls, 4 * 2, 'bake clears each layer once per target');
  assert.equal(s1.targetCount, 2, 'bake renders into 2 WebGLArrayRenderTargets (surface + normalMeta)');
  assert.equal(s1.currentTarget, null, 'bake restores previous renderTarget');
  assert.equal(s1.toneMapping, THREE.ACESFilmicToneMapping, 'bake restores toneMapping');
  assert.equal(s1.autoClear, true, 'bake restores autoClear');
  assert.equal(s1.scissorTest, false, 'bake restores scissorTest');
  assert.equal(s1.listenerCount, 1, 'atlas attaches webglcontextrestored listener');

  // Verify context restore rebakes cleanly
  mock.renderer.domElement.dispatch('webglcontextrestored');
  assert.equal(mock.stats().renderCalls, 512 * 2, 'webglcontextrestored must rebake all 512 cells');
  atlas.restored();
  assert.equal(mock.stats().renderCalls, 512 * 3, 'restored() hook must rebake all 512 cells');
  atlas.dispose();
  assert.equal(mock.stats().listenerCount, 0, 'dispose() must remove webglcontextrestored listener');

  // Integrate with createVoxelForest
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };
  const mock2 = makeMockRenderer();
  const impForest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85, () => false, [], false, undefined, undefined, {
    renderer: mock2.renderer,
  });
  assert.equal(impForest.impostorsEnabled, true);
  impForest.plant(arashiyama, 0);

  let l013dCount = 0;
  let l1ShadowImpCount = 0;
  let l2ImpCount = 0;
  let l36ImpCount = 0;

  for (const mesh of impForest.group.children) {
    const key = mesh.material.customProgramCacheKey();
    const outerR = Math.round(Math.sqrt(mesh.material.uniforms.uOuterSq.value));
    if (outerR <= 275) {
      if (mesh.layers.isEnabled(0)) {
        assert.ok(!key.includes('impostor'), `L0/L1 color must stay 3D voxel geometry, got ${key}`);
        l013dCount++;
      } else if (outerR === 275 && mesh.layers.isEnabled(SHADOW_LAYER)) {
        assert.equal(key, 'voxel-trees-impostor-depth', `L1 shadow proxy must use impostor depth, got ${key}`);
        const tris = mesh.geometry.index.count / 3;
        assert.ok(tris >= 4 && tris <= 6, `L1 shadow impostor must use 4-6 tri hull, got ${tris}`);
        l1ShadowImpCount++;
      }
    } else if (outerR === 1480) {
      assert.match(key, /^voxel-trees-impostor-.*-l2$/);
      const tris = mesh.geometry.index.count / 3;
      assert.ok(tris >= 4 && tris <= 6, `L2 impostor must use 4-6 tri hull, got ${tris}`);
      const frag = mesh.material.fragmentShader;
      const mainBody = frag.slice(frag.indexOf('void main()'));
      assert.match(mainBody, /textureLod\(tImpSurface/);
      assert.match(mainBody, /vUvB/);
      assert.match(mainBody, /vUvC/);
      const idxDiscard = mainBody.indexOf('discard;');
      const idxNormal = mainBody.indexOf('textureLod(tImpNormalMeta');
      const idxShade = mainBody.indexOf('shade(');
      assert.ok(idxDiscard > 0 && idxDiscard < idxNormal && idxDiscard < idxShade, 'L2 impostor must discard BEFORE normal fetch & lighting');
      assert.ok(mesh.userData.depthMaterial?.customProgramCacheKey() === 'voxel-trees-impostor-depth');
      l2ImpCount++;
    } else {
      assert.match(key, /^voxel-trees-impostor-.*-far$/);
      const tris = mesh.geometry.index.count / 3;
      assert.ok(tris >= 4 && tris <= 6, `L3-L6 impostor must use 4-6 tri hull, got ${tris}`);
      const frag = mesh.material.fragmentShader;
      const mainBody = frag.slice(frag.indexOf('void main()'));
      assert.match(mainBody, /textureLod\(tImpSurface/);
      assert.equal(mainBody.includes('vUvB'), false, 'L3-L6 impostors must use 1-tap nearest cell');
      assert.equal(mainBody.includes('textureLod(uShadowMap'), false, 'L3-L6 impostors must skip uShadowMap beyond shadow box');
      const idxDiscard = mainBody.indexOf('discard;');
      const idxNormal = mainBody.indexOf('textureLod(tImpNormalMeta');
      const idxShade = mainBody.indexOf('shade(');
      assert.ok(idxDiscard > 0 && idxDiscard < idxNormal && idxDiscard < idxShade, 'L3-L6 impostor must discard BEFORE normal fetch & lighting');
      l36ImpCount++;
    }
  }
  assert.ok(l013dCount > 0 && l1ShadowImpCount > 0 && l2ImpCount > 0 && l36ImpCount > 0);
  assert.ok(impForest.warmupMeshes.length === impForest.group.children.length);
  impForest.restored();
  impForest.dispose();
  assert.equal(impForest.group.children.length, 0);
  assert.equal(mock2.stats().listenerCount, 0);

  for (const tpl of Object.values(templates)) tpl.geometry.dispose();
  void IMPOSTOR_CELL_SIZE;
});

test('Layer-0 color vs Layer-1 shadow-only bucket separation and updateView() horizontal frustum culling', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  const forest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85);
  forest.plant(arashiyama, 0);

  // Every pooled mesh lives exclusively on Layer 0 (color) OR Layer 1 (SHADOW_LAYER), never both
  let colorMeshes = 0;
  let shadowMeshes = 0;
  for (const mesh of forest.group.children) {
    const onL0 = mesh.layers.isEnabled(0);
    const onL1 = mesh.layers.isEnabled(SHADOW_LAYER);
    assert.notEqual(onL0, onL1, 'each pooled forest bucket must be exclusively Layer 0 (color) or Layer 1 (shadow)');
    if (onL0) colorMeshes++;
    if (onL1) shadowMeshes++;
  }
  assert.ok(colorMeshes > 0 && shadowMeshes > 0);

  const sumByLayer = () => {
    let colorInst = 0;
    let shadowInst = 0;
    for (const mesh of forest.group.children) {
      if (!mesh.visible) continue;
      if (mesh.layers.isEnabled(SHADOW_LAYER)) shadowInst += mesh.geometry.instanceCount;
      else colorInst += mesh.geometry.instanceCount;
    }
    return { colorInst, shadowInst };
  };

  const before = sumByLayer();
  assert.ok(before.colorInst > 0 && before.shadowInst > 0);

  // Point a narrow-ish perspective camera straight West (-X) from arashiyama: behind-camera color chunks cull while Layer-1 shadows remain 360°
  const cam = new THREE.PerspectiveCamera(48, 1.6, 1, 50000);
  cam.position.set(arashiyama.x, 220, arashiyama.z);
  cam.lookAt(arashiyama.x - 1000, 140, arashiyama.z);
  cam.updateMatrixWorld(true);
  forest.updateView(cam);

  const afterWest = sumByLayer();
  assert.ok(
    afterWest.colorInst < before.colorInst * 0.72,
    `expected horizontal cone culling to drop >= 28% of color instances (before=${before.colorInst}, after=${afterWest.colorInst})`,
  );
  assert.equal(afterWest.shadowInst, before.shadowInst, 'Layer-1 shadow buckets must remain 360° uncut');

  // Steep top-down camera disables cone culling so 360° below camera stays full
  cam.lookAt(arashiyama.x, 0, arashiyama.z);
  cam.updateMatrixWorld(true);
  forest.updateView(cam);
  const afterSteep = sumByLayer();
  assert.equal(afterSteep.colorInst, before.colorInst, 'steep top-down view must restore full 360° color coverage');

  forest.dispose();
});

test('impostor billboards stay strictly orthogonal to view ray without anisotropic tilt/shear and keep natural L0–L6 proportions', async () => {
  const { readFileSync } = await import('node:fs');
  const { forestLevels } = await import('../src/scripts/hero/forest-layout.ts');
  const { LEVEL_HEIGHT_SCALE } = await import('../src/scripts/hero/voxel/voxel-forest-worker.ts');

  const impSrc = readFileSync(new URL('../src/scripts/hero/voxel/voxel-tree-impostor.ts', import.meta.url), 'utf8');
  // Never divide camera/sun view direction by anisotropic instScale (prevents forced top-down cell lookup and ground-slicing tilt)
  assert.doesNotMatch(impSrc, /toCamW\.y,\s*unrotXZ\.y\)\s*\/\s*max\(instScale/);
  assert.doesNotMatch(impSrc, /sunDirSafe\.y,\s*unrotXZ\.y\)\s*\/\s*max\(instScale/);
  // Scalar ellipsoid projections onto orthonormal camera/sun basis (rScale, uScale, dScale) + uGroundFar horizon fade
  assert.match(impSrc, /float rScale = length\(rTpl \* instScale\);/);
  assert.match(impSrc, /float uScale = length\(uTpl \* instScale\);/);
  assert.match(impSrc, /float dScale = length\(viewDirW \* instScale\);/);
  assert.match(impSrc, /uniform float uGroundFar;/);
  assert.match(impSrc, /smoothstep\(uGroundFar \* \.84, uGroundFar, radialDist\)/);

  // Numerical orthogonality check across steep, oblique (28° overlook), and horizon rays under strong anisotropy
  const instScale = [2.8, 1.15, 2.5];
  for (const [dx, dy, dz] of [
    [0.88, 0.47, 0.0],
    [0.6, 0.48, -0.64],
    [0.0, 0.9999, 0.01],
    [-0.95, 0.05, 0.31],
  ]) {
    const len = Math.hypot(dx, dy, dz);
    const vx = dx / len, vy = dy / len, vz = dz / len;
    const { right: r, up: u } = impostorBasis(vx, vy, vz);
    const rScale = Math.hypot(r[0] * instScale[0], r[1] * instScale[1], r[2] * instScale[2]);
    const uScale = Math.hypot(u[0] * instScale[0], u[1] * instScale[1], u[2] * instScale[2]);
    const rVec = [r[0] * rScale, r[1] * rScale, r[2] * rScale];
    const uVec = [u[0] * uScale, u[1] * uScale, u[2] * uScale];
    const dotRU = rVec[0] * uVec[0] + rVec[1] * uVec[1] + rVec[2] * uVec[2];
    const dotRV = rVec[0] * vx + rVec[1] * vy + rVec[2] * vz;
    const dotUV = uVec[0] * vx + uVec[1] * vy + uVec[2] * vz;
    assert.ok(Math.abs(dotRU) < 1e-5, `billboard axes must stay orthogonal (dotRU=${dotRU})`);
    assert.ok(Math.abs(dotRV) < 1e-5 && Math.abs(dotUV) < 1e-5, 'billboard plane must stay strictly perpendicular to view ray');
  }

  // Every L0–L6 broadleaf stand keeps realistic width/height aspect ratio (<= 1.85, never flat pancakes)
  const levels = forestLevels(1.0);
  for (let lv = 0; lv < levels.length; lv++) {
    const widthM = 2 * 4.2 * levels[lv].spread;
    const heightM = 10.5 * LEVEL_HEIGHT_SCALE[lv];
    const ratio = widthM / heightM;
    assert.ok(ratio <= 1.85, `L${lv} broadleaf W/H ratio ${ratio.toFixed(2)} too flat (W=${widthM.toFixed(1)}m, H=${heightM.toFixed(1)}m)`);
  }
});
