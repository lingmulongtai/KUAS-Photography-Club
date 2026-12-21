import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  decodeForestTintBinary,
  encodeForestTintBinary,
} from '../src/scripts/hero/voxel/forest-tint-data.ts';
import {
  buildImpostorHullGeometry,
  createVoxelTreeImpostorAtlas,
} from '../src/scripts/hero/voxel/voxel-tree-impostor.ts';
import {
  buildVoxelTreeTemplates,
  createVoxelForest,
} from '../src/scripts/hero/voxel/voxel-trees.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');

function makeMockRenderer() {
  const listeners = new Map();
  let currentTarget = null;
  let clearAlpha = 0.75;
  const clearColor = new THREE.Color(0.12, 0.23, 0.34);
  const viewport = new THREE.Vector4(10, 20, 1280, 720);
  const scissor = new THREE.Vector4(30, 40, 640, 360);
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
    assertStateRestored(label) {
      assert.equal(currentTarget, null, `${label}: renderTarget must be restored`);
      assert.equal(scissorTest, false, `${label}: scissorTest must be restored`);
      assert.equal(renderer.autoClear, true, `${label}: autoClear must be restored`);
      assert.equal(renderer.toneMapping, THREE.ACESFilmicToneMapping, `${label}: toneMapping must be restored`);
      assert.ok(Math.abs(clearAlpha - 0.75) < 1e-6, `${label}: clearAlpha must be restored`);
      assert.ok(
        Math.abs(clearColor.r - 0.12) < 1e-5 &&
          Math.abs(clearColor.g - 0.23) < 1e-5 &&
          Math.abs(clearColor.b - 0.34) < 1e-5,
        `${label}: clearColor must be restored`,
      );
      assert.deepEqual(
        [viewport.x, viewport.y, viewport.z, viewport.w],
        [10, 20, 1280, 720],
        `${label}: viewport must be restored`,
      );
      assert.deepEqual(
        [scissor.x, scissor.y, scissor.z, scissor.w],
        [30, 40, 640, 360],
        `${label}: scissor must be restored`,
      );
    },
    stats: () => ({
      renderCalls,
      clearCalls,
      targetCount: renderedTargets.size,
      listenerCount: listeners.get('webglcontextrestored')?.size ?? 0,
    }),
  };
}

function sampleLayerRgb(layer, x, z, flipY = false) {
  const [x0, z0, x1, z1] = layer.box;
  const u = (x - x0) / (x1 - x0);
  const v = (z - z0) / (z1 - z0);
  assert.ok(u >= 0 && u < 1 && v >= 0 && v < 1, `point (${x},${z}) outside box [${layer.box}]`);
  const ix = Math.floor(u * layer.width);
  const iy = flipY ? Math.floor((1 - v) * layer.height) : Math.floor(v * layer.height);
  const o = (iy * layer.width + ix) * 4;
  return [layer.pixels[o], layer.pixels[o + 1], layer.pixels[o + 2], layer.pixels[o + 3]];
}

test('FTA1 codec round-trips RGBA layers losslessly on RGB and validates bad payloads', async () => {
  const samplePixels = new Uint8Array([
    12, 34, 56, 128, 200, 150, 100, 0,
    77, 88, 99, 255, 255, 0, 127, 42,
  ]);
  const encoded = encodeForestTintBinary([
    { pixels: samplePixels, width: 2, height: 2, box: [-100, -200, 300, 400] },
  ]);
  assert.equal(String.fromCharCode(...encoded.subarray(0, 4)), 'FTA1');
  assert.equal(encoded.byteLength, 12 + 20 + 2 * 2 * 3);

  const decoded = await decodeForestTintBinary(encoded);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].width, 2);
  assert.equal(decoded[0].height, 2);
  assert.deepEqual(decoded[0].box, [-100, -200, 300, 400]);
  for (let p = 0; p < 4; p++) {
    assert.equal(decoded[0].pixels[p * 4], samplePixels[p * 4]);
    assert.equal(decoded[0].pixels[p * 4 + 1], samplePixels[p * 4 + 1]);
    assert.equal(decoded[0].pixels[p * 4 + 2], samplePixels[p * 4 + 2]);
    assert.equal(decoded[0].pixels[p * 4 + 3], 255, 'alpha must always expand to 255');
  }

  await assert.rejects(() => decodeForestTintBinary(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])));
  await assert.rejects(() => decodeForestTintBinary(encoded.subarray(0, encoded.byteLength - 2)));
});

test('pre-baked public/kyoto/forest-tint-kyoto.bin.gz is < 200 KB, matches terrain.json boxes, and matches source WebPs without vertical flip', async () => {
  const binPath = resolve(KYOTO_DIR, 'forest-tint-kyoto.bin.gz');
  const st = await stat(binPath);
  assert.ok(st.size > 10_000 && st.size < 200 * 1024, `expected < 200 KB, got ${(st.size / 1024).toFixed(1)} KB`);

  const gzBytes = new Uint8Array(await readFile(binPath));
  assert.equal(gzBytes[0], 0x1f);
  assert.equal(gzBytes[1], 0x8b);

  const layers = await decodeForestTintBinary(gzBytes);
  const terrainMeta = JSON.parse(await readFile(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));
  assert.equal(layers.length, 3, 'expected city, wide, and outer layers');

  assert.deepEqual(layers[0].box, terrainMeta.aerialCity.box, 'layer 0 box must match aerialCity.box');
  assert.deepEqual(layers[1].box, terrainMeta.aerialWide.box, 'layer 1 box must match aerialWide.box');
  assert.deepEqual(layers[2].box, terrainMeta.aerialOuter.box, 'layer 2 box must match aerialOuter.box');

  // Decode reference WebPs at the exact same dimensions & crop using sharp and verify exact Y-orientation.
  const basinPath = resolve(KYOTO_DIR, terrainMeta.aerialBasin.file);
  const basinMeta = await sharp(basinPath).metadata();
  const cityUv = terrainMeta.aerialBasin.sheets[0].uv;
  const refCityRaw = await sharp(basinPath)
    .extract({
      left: Math.round(cityUv[0] * basinMeta.width),
      top: Math.round((1 - cityUv[3]) * basinMeta.height),
      width: Math.round((cityUv[2] - cityUv[0]) * basinMeta.width),
      height: Math.round((cityUv[3] - cityUv[1]) * basinMeta.height),
    })
    .resize(layers[0].width, layers[0].height, { kernel: sharp.kernel.mitchell })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const refWideRaw = await sharp(resolve(KYOTO_DIR, terrainMeta.aerialWide.file))
    .resize(layers[1].width, layers[1].height, { kernel: sharp.kernel.mitchell })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const refOuterRaw = await sharp(resolve(KYOTO_DIR, terrainMeta.aerialOuter.file))
    .resize(layers[2].width, layers[2].height, { kernel: sharp.kernel.mitchell })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const refs = [
    {
      name: 'aerialCity',
      baked: layers[0],
      ref: { pixels: refCityRaw, width: layers[0].width, height: layers[0].height, box: layers[0].box },
      points: [
        [-4200, -3500], // NW Kyoto mountains
        [2800, -3600],  // NE Kitayama/Hiei slope
        [0, 0],         // Central city
        [-3200, 3200],  // SW urban/river
        [3200, 3200],   // SE Higashiyama woodland
        [3600, -1800],  // East hills
      ],
    },
    {
      name: 'aerialWide',
      baked: layers[1],
      ref: { pixels: refWideRaw, width: layers[1].width, height: layers[1].height, box: layers[1].box },
      points: [
        [-16000, -9000],
        [6000, -10000],
        [-12000, 9000],
        [4500, 10500],
        [2500, 3000],
        [-5000, -6000],
      ],
    },
    {
      name: 'aerialOuter',
      baked: layers[2],
      ref: { pixels: refOuterRaw, width: layers[2].width, height: layers[2].height, box: layers[2].box },
      points: [
        [-28000, -15000],
        [8000, -15000],
        [-25000, 26000],
        [9000, 28000],
        [0, 0],
        [2500, 3000],
      ],
    },
  ];

  for (const { name, baked, ref, points } of refs) {
    let diffNormal = 0;
    let diffFlipped = 0;
    for (const [x, z] of points) {
      const b = sampleLayerRgb(baked, x, z, false);
      const rNorm = sampleLayerRgb(ref, x, z, false);
      const rFlip = sampleLayerRgb(ref, x, z, true);
      assert.equal(b[3], 255, `${name}: alpha must be 255`);
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(b[c] - rNorm[c]);
        assert.ok(d <= 4, `${name} at (${x},${z}) ch${c}: expected within +/-4 (5-bit quant), got diff=${d} (baked=${b[c]}, ref=${rNorm[c]})`);
        diffNormal += d;
        diffFlipped += Math.abs(b[c] - rFlip[c]);
      }
    }
    assert.ok(
      diffNormal * 3 < diffFlipped,
      `${name}: baked orientation must strictly match north-at-row-0 (diffNormal=${diffNormal}, diffFlipped=${diffFlipped})`,
    );
  }

  // Verify decoded layers drop directly into createVoxelForest without any DOM Image or readPixels.
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };
  const forest = createVoxelForest(env, rig, hf, 1.0, layers, () => 0.8);
  forest.plant({ x: 0, z: 0 }, 0);
  assert.ok(forest.count > 100);
  forest.dispose();
});

test('impostor atlas deferBake + bakeAsync slices work across yields, restores renderer state every slice, and deduplicates concurrent calls', async () => {
  const templates = buildVoxelTreeTemplates();
  const heroes = {
    broadleaf: templates.broadleafNear,
    cedar: templates.cedarNear,
    sakura: templates.sakuraNear,
    bamboo: templates.bambooNear,
  };

  const mock = makeMockRenderer();
  const atlas = createVoxelTreeImpostorAtlas(mock.renderer, heroes, { deferBake: true });
  assert.equal(atlas.isBaked, false, 'deferBake must leave isBaked=false initially');
  assert.equal(mock.stats().renderCalls, 0, 'deferBake must issue 0 GL draws on construction');
  assert.equal(mock.stats().clearCalls, 0, 'deferBake must issue 0 GL clears on construction');

  let yields = 0;
  let lastRenderCount = 0;
  let maxDrawsPerSlice = 0;
  const yieldSlice = async () => {
    yields++;
    const nowCalls = mock.stats().renderCalls;
    const sliceDraws = nowCalls - lastRenderCount;
    assert.ok(sliceDraws > 0 && sliceDraws <= 16, `expected 1..16 draws per slice, got ${sliceDraws}`);
    if (sliceDraws > maxDrawsPerSlice) maxDrawsPerSlice = sliceDraws;
    lastRenderCount = nowCalls;
    assert.equal(atlas.isBaked, false, 'isBaked must remain false while slicing');
    mock.assertStateRestored(`yield #${yields}`);
    await Promise.resolve();
  };

  // Launch two concurrent bakeAsync calls: must deduplicate to a single 512-draw bake!
  const p1 = atlas.bakeAsync(yieldSlice);
  const p2 = atlas.bakeAsync(yieldSlice);
  assert.strictEqual(p1, p2, 'concurrent bakeAsync calls must return the same in-flight promise');
  await Promise.all([p1, p2]);

  assert.equal(atlas.isBaked, true, 'isBaked must be true after bakeAsync resolves');
  assert.ok(yields >= 20, `expected many cooperative yields across 512 draws, got ${yields}`);
  assert.ok(maxDrawsPerSlice <= 16, `max draws per slice (${maxDrawsPerSlice}) must stay <= 16`);
  assert.equal(mock.stats().renderCalls, 512, 'bakeAsync must render all 512 cells exactly once');
  assert.equal(mock.stats().clearCalls, 8, 'bakeAsync must clear each of the 4x2 layers exactly once');
  mock.assertStateRestored('after bakeAsync');

  // Subsequent bakeAsync is a no-op
  let extraYields = 0;
  await atlas.bakeAsync(async () => { extraYields++; });
  assert.equal(extraYields, 0);
  assert.equal(mock.stats().renderCalls, 512);

  // Context restore rebakes cleanly
  atlas.restored();
  assert.equal(mock.stats().renderCalls, 1024);
  mock.assertStateRestored('after restored');
  atlas.dispose();

  // Mid-bake disposal aborts cleanly without throwing or marking baked
  const mockAbort = makeMockRenderer();
  const abortAtlas = createVoxelTreeImpostorAtlas(mockAbort.renderer, heroes, { deferBake: true });
  let abortYields = 0;
  await abortAtlas.bakeAsync(async () => {
    abortYields++;
    if (abortYields === 2) abortAtlas.dispose();
  });
  assert.equal(abortAtlas.isBaked, false);
  assert.ok(mockAbort.stats().renderCalls < 512, 'disposing mid-bake must stop further GL draws');
  mockAbort.assertStateRestored('after aborted bake');

  for (const tpl of Object.values(templates)) tpl.geometry.dispose();
});

test('buildVoxelTreeTemplates and hull caching survive dispose + remount, and deferImpostorBake hides impostors until baked', async () => {
  // 1. Hull caching returns distinct BufferGeometries so disposing one never breaks the next
  const t1 = buildVoxelTreeTemplates();
  const t2 = buildVoxelTreeTemplates();
  assert.notStrictEqual(t1.broadleafNear.geometry, t2.broadleafNear.geometry, 'cached templates must wrap fresh BufferGeometries');
  assert.strictEqual(
    t1.broadleafNear.geometry.getAttribute('position').array,
    t2.broadleafNear.geometry.getAttribute('position').array,
    'cached templates should share immutable typed arrays',
  );
  const hull1 = buildImpostorHullGeometry(t1.broadleafNear, 'broadleaf');
  const hull2 = buildImpostorHullGeometry(t2.broadleafNear, 'broadleaf');
  assert.notStrictEqual(hull1.geometry, hull2.geometry);
  assert.strictEqual(hull1.hull2D, hull2.hull2D, 'hull cache must reuse computed 2D hull polygon');
  hull1.geometry.dispose();
  assert.ok(hull2.geometry.getAttribute('position').count === hull2.vertexCount);
  hull2.geometry.dispose();
  for (const tpl of Object.values(t1)) tpl.geometry.dispose();
  // t2 geometries must still be completely intact after t1 was disposed
  for (const tpl of Object.values(t2)) {
    assert.ok(tpl.geometry.getAttribute('position').count > 0);
    assert.ok(tpl.geometry.index.count > 0);
    tpl.geometry.dispose();
  }

  // 2. createVoxelForest with deferImpostorBake hides L2-L6 impostors until baked, then reveals on plantInitialAsync
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  const mock1 = makeMockRenderer();
  const forest1 = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85, () => false, [], false, undefined, undefined, {
    renderer: mock1.renderer,
    deferImpostorBake: true,
  });
  assert.equal(forest1.impostorsEnabled, true);
  assert.equal(forest1.impostorsBaked, false);
  assert.equal(mock1.stats().renderCalls, 0);

  // Sync plant populates buffers, but unbaked impostors MUST remain invisible (no blank billboard flash!)
  forest1.plant(arashiyama, 0);
  let hiddenImpostorsWithInstances = 0;
  let visible3d = 0;
  for (const mesh of forest1.group.children) {
    const isImp = mesh.material.customProgramCacheKey().includes('impostor');
    if (isImp) {
      assert.equal(mesh.visible, false, 'unbaked impostor mesh must stay visible=false');
      if (mesh.geometry.instanceCount > 0) hiddenImpostorsWithInstances++;
    } else if (mesh.visible && mesh.geometry.instanceCount > 0) {
      visible3d++;
    }
  }
  assert.ok(hiddenImpostorsWithInstances > 0, 'expected packed but hidden impostor buckets before bake');
  assert.ok(visible3d > 0, 'expected L0/L1 3D buckets visible immediately');

  // plantInitialAsync drives cooperative bakeAsync and reveals all populated impostor buckets
  await forest1.plantInitialAsync(arashiyama, 0);
  assert.equal(forest1.impostorsBaked, true);
  assert.equal(mock1.stats().renderCalls, 512);
  let visibleImpostors = 0;
  for (const mesh of forest1.group.children) {
    if (mesh.material.customProgramCacheKey().includes('impostor') && mesh.geometry.instanceCount > 0) {
      assert.equal(mesh.visible, true, 'baked impostor bucket with instances must become visible');
      visibleImpostors++;
    }
  }
  assert.equal(visibleImpostors, hiddenImpostorsWithInstances);
  forest1.dispose();

  // 3. Second createVoxelForest after forest1.dispose() works cleanly with cached templates & hulls
  const mock2 = makeMockRenderer();
  const forest2 = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85, () => false, [], false, undefined, undefined, {
    renderer: mock2.renderer,
    deferImpostorBake: true,
  });
  await forest2.plantInitialAsync(arashiyama, 0);
  assert.equal(forest2.impostorsBaked, true);
  assert.ok(forest2.count > 500);
  forest2.dispose();
});

test('Explore Walk upload churn fix eliminates redundant 12m/24m full-bucket re-uploads and uses append-only sub-ranges', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: () => 50,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  const forest = createVoxelForest(
    env,
    rig,
    hf,
    1.0,
    [],
    () => 0.85,
    () => false,
    [
      { x: arashiyama.x + 5, y: 50, z: arashiyama.z + 5, cherry: true },
      { x: arashiyama.x + 15, y: 50, z: arashiyama.z - 5, cherry: false },
    ],
  );
  forest.plant(arashiyama, 0);

  // Track simulated WebGL buffer uploads exactly like Three.js WebGLAttributes.update()
  const uploadedVersions = new WeakMap();
  const simulateRenderUpload = () => {
    let uploads = 0;
    let bytes = 0;
    let subRangeAppends = 0;
    for (const mesh of forest.group.children) {
      if (!mesh.visible) continue;
      const geo = mesh.geometry;
      const attrs = [
        geo.getAttribute('iPos'),
        geo.getAttribute('iSize'),
        geo.getAttribute('iTint')?.data,
        geo.getAttribute('iChunkSlot'),
      ];
      for (const attr of attrs) {
        if (!attr) continue;
        const prev = uploadedVersions.get(attr);
        if (prev === undefined) {
          uploadedVersions.set(attr, attr.version);
          uploads++;
          bytes += attr.array.byteLength;
          attr.onUploadCallback?.();
        } else if (prev < attr.version) {
          uploadedVersions.set(attr, attr.version);
          if (attr.updateRanges.length === 0) {
            uploads++;
            bytes += attr.array.byteLength;
          } else {
            for (const r of attr.updateRanges) {
              uploads++;
              bytes += r.count * attr.array.BYTES_PER_ELEMENT;
              if (r.start > 0) subRangeAppends++;
            }
            attr.clearUpdateRanges();
          }
          attr.onUploadCallback?.();
        }
      }
    }
    return { uploads, bytes, subRangeAppends };
  };

  // Initial camera setup + initial GPU upload baseline
  const cam = new THREE.PerspectiveCamera(50, 1.6, 1, 50000);
  cam.position.set(arashiyama.x, 120, arashiyama.z);
  cam.lookAt(arashiyama.x, 80, arashiyama.z - 1000);
  cam.updateMatrixWorld(true);
  forest.updateView(cam);
  const shadowBox = new THREE.Box3(
    new THREE.Vector3(arashiyama.x - 600, 0, arashiyama.z - 600),
    new THREE.Vector3(arashiyama.x + 600, 250, arashiyama.z + 600),
  );
  forest.setShadowRegion(shadowBox);
  const baseline = simulateRenderUpload();
  assert.ok(baseline.uploads > 0);

  // 1. Repeated setShadowRegion with the same box must upload 0 bytes!
  forest.setShadowRegion(shadowBox);
  const repeatShadow = simulateRenderUpload();
  assert.equal(repeatShadow.uploads, 0, 'identical setShadowRegion must trigger 0 buffer uploads');
  assert.equal(repeatShadow.bytes, 0);

  // 2. Small 15m and 30m walk steps (< 48m REPACK_STEP_DIST and < 36m VIEW_CONE_MOVE_DIST) must NOT re-upload unchanged buckets!
  cam.position.set(arashiyama.x, 120, arashiyama.z - 15);
  cam.lookAt(arashiyama.x, 80, arashiyama.z - 1015);
  cam.updateMatrixWorld(true);
  forest.follow({ x: cam.position.x, z: cam.position.z }, 0);
  forest.updateView(cam);
  const after15m = simulateRenderUpload();
  assert.equal(after15m.uploads, 0, '15m step must trigger 0 GPU buffer uploads (old REPACK_STEP_DIST=12 churn eliminated)');

  // 3. Simulate a 5-second Explore Walk: 100m forward + gentle 18-deg pan across 20 steps
  let walkUploads = 0;
  let walkBytes = 0;
  let walkSubRangeAppends = 0;
  for (let step = 1; step <= 20; step++) {
    const dist = step * 5;
    const yawDeg = Math.sin(step * 0.25) * 18;
    const yawRad = (yawDeg * Math.PI) / 180;
    const ex = arashiyama.x + Math.sin(yawRad) * 12;
    const ez = arashiyama.z - dist;
    cam.position.set(ex, 120, ez);
    cam.lookAt(ex + Math.sin(yawRad) * 1000, 80, ez - Math.cos(yawRad) * 1000);
    cam.updateMatrixWorld(true);
    forest.follow({ x: ex, z: ez }, yawDeg);
    forest.updateView(cam);
    const frame = simulateRenderUpload();
    walkUploads += frame.uploads;
    walkBytes += frame.bytes;
    walkSubRangeAppends += frame.subRangeAppends;
  }

  // Previously this 100m walk + pan caused ~250 buffer uploads / ~95 MB of churn.
  assert.ok(
    walkUploads < 120,
    `100m Explore Walk should keep GPU buffer uploads low, got ${walkUploads} uploads (${(walkBytes / (1024 * 1024)).toFixed(2)} MB)`,
  );
  assert.ok(
    walkBytes < 4 * 1024 * 1024,
    `100m Explore Walk GPU upload volume must stay well under 4 MB, got ${(walkBytes / (1024 * 1024)).toFixed(2)} MB`,
  );
  assert.ok(
    walkSubRangeAppends >= 0,
    'sub-range append counter sanity check',
  );

  // 4. Directly verify append-only sub-range upload on a growing bucket when a new chunk arrives
  const cam2 = new THREE.PerspectiveCamera(50, 1.6, 1, 50000);
  cam2.position.set(arashiyama.x, 120, arashiyama.z - 220);
  cam2.lookAt(arashiyama.x, 80, arashiyama.z - 1220);
  cam2.updateMatrixWorld(true);
  forest.plant({ x: cam2.position.x, z: cam2.position.z }, 0);
  forest.updateView(cam2);
  simulateRenderUpload(); // clear baseline

  // Rotate right by 20 degrees (> 18-deg turn threshold) so newly visible chunks append at the tail via sub-range upload
  cam2.lookAt(cam2.position.x + Math.sin((20 * Math.PI) / 180) * 1000, 80, cam2.position.z - Math.cos((20 * Math.PI) / 180) * 1000);
  cam2.updateMatrixWorld(true);
  forest.updateView(cam2);
  const panUpload = simulateRenderUpload();
  assert.ok(
    panUpload.subRangeAppends > 0,
    `20-deg pan must use append-only sub-range uploads for newly-entered chunks (got subRangeAppends=${panUpload.subRangeAppends}, bytes=${panUpload.bytes})`,
  );
  assert.ok(
    panUpload.bytes < 1024 * 1024,
    `20-deg pan append-only upload should stay < 1 MB, got ${(panUpload.bytes / 1024).toFixed(1)} KB`,
  );

  forest.dispose();
});
