import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import {
  collectWarmupEntries,
  createSlicedShaderWarmup,
  WARMUP_BUDGETS,
} from '../src/scripts/hero/shader-compile.ts';
import { prepareLandmarkNight } from '../src/scripts/hero/landmark-night.ts';
import { simulation } from '../src/scripts/kansai/firework-particles.ts';

function loadHeroBundle() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { buildCity, buildResidentCity, residentHouseBatch } from './src/scripts/hero/buildings.ts';
        export { surveyFacadeMaterial } from './src/scripts/hero/survey-facade.ts';
        export { createPost } from './src/scripts/hero/post.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three', 'three/*'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

const { createEnv, buildCity, buildResidentCity, residentHouseBatch, surveyFacadeMaterial, createPost } = loadHeroBundle();

test('collectWarmupEntries traverses invisible subtrees and deduplicates identical (material, variant) pairs', () => {
  const root = new THREE.Group();
  const hiddenGroup = new THREE.Group();
  hiddenGroup.visible = false;
  root.add(hiddenGroup);

  const sharedMat = new THREE.MeshBasicMaterial();
  const geoWithNormal = new THREE.BoxGeometry(1, 1, 1);
  const geoPosOnly = new THREE.BufferGeometry();
  geoPosOnly.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));

  const m1 = new THREE.Mesh(geoWithNormal, sharedMat);
  const m2 = new THREE.Mesh(geoWithNormal, sharedMat);
  const m3 = new THREE.Mesh(geoPosOnly, sharedMat);
  m3.visible = false;
  const inst = new THREE.InstancedMesh(geoWithNormal, sharedMat, 4);
  inst.visible = false;
  const matA = new THREE.MeshBasicMaterial();
  const matB = new THREE.MeshBasicMaterial();
  const multi = new THREE.Mesh(geoWithNormal, [matA, matB]);

  hiddenGroup.add(m1, m2, m3, inst, multi);

  try {
    const entries = collectWarmupEntries(root);
    // Expected: sharedMat+normal (m1/m2 deduped), sharedMat+posOnly (m3), sharedMat+instanced (inst), matA, matB
    assert.equal(entries.length, 5);
    assert.equal(entries.filter((e) => e.material === sharedMat).length, 3);
    assert.ok(entries.some((e) => e.kind === 'instanced'));
    assert.ok(entries.some((e) => e.material === matA));
    assert.ok(entries.some((e) => e.material === matB));
  } finally {
    geoWithNormal.dispose();
    geoPosOnly.dispose();
    sharedMat.dispose();
    matA.dispose();
    matB.dispose();
    inst.dispose();
  }
});

test('createSlicedShaderWarmup slices startup by budget and paces live compiles one program per frame with cooldown', async () => {
  let fakeNow = 0;
  let live = false;
  const events = [];
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mats = Array.from({ length: 5 }, (_, i) => {
    const m = new THREE.MeshBasicMaterial();
    m.name = `mat-${i}`;
    return m;
  });
  const group = new THREE.Group();
  for (const m of mats) group.add(new THREE.Mesh(geo, m));

  const rt = new THREE.WebGLRenderTarget(1, 1);
  let curTarget = null;
  let autoClear = true;
  const renderer = {
    domElement: new EventTarget(),
    get autoClear() { return autoClear; },
    set autoClear(v) { autoClear = v; },
    getContext: () => ({ isContextLost: () => false }),
    getRenderTarget: () => curTarget,
    setRenderTarget(t) { curTarget = t; },
    render(scratch) {
      const mesh = scratch.children.find((c) => c.isMesh);
      assert.equal(curTarget, rt, 'warmup target bound during force-link');
      assert.equal(autoClear, false, 'autoClear disabled during force-link');
      assert.equal(geo.drawRange.count, 3, 'draws at most one triangle per program');
      events.push(`render:${mesh.material.name}`);
      // Simulate 18 ms per shader compile; in startup (budget 28 ms) -> 2 shaders per slice (36 ms >= 28 ms),
      // in live mode -> 1 shader per frame, and >20 ms triggers 1 cooldown frame.
      fakeNow += live ? 35 : 18;
    },
  };

  const warmup = createSlicedShaderWarmup(renderer, {
    isLive: () => live,
    now: () => fakeNow,
    startupSliceMs: 28,
    startupMaxPerSlice: 4,
    liveCooldownMs: 20,
    forceRender: true,
    yieldStartup: async () => { events.push('yieldStartup'); },
    yieldLiveFrame: async () => { events.push('yieldLiveFrame'); },
    yieldAfterFrame: async () => { events.push('yieldAfterFrame'); },
  });

  const targetScene = new THREE.Scene();
  targetScene.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
  const camera = new THREE.PerspectiveCamera();
  const target = { tag: 'hdr-scene', getRenderTarget: () => rt };

  try {
    // Startup phase: 3 materials at 18 ms each with 28 ms slice budget -> 2 in slice 1, 1 in slice 2.
    const startupGroup = new THREE.Group();
    startupGroup.add(new THREE.Mesh(geo, mats[0]), new THREE.Mesh(geo, mats[1]), new THREE.Mesh(geo, mats[2]));
    await warmup.enqueue(startupGroup, { camera, targetScene, target });
    assert.deepEqual(events, [
      'yieldStartup',
      'render:mat-0',
      'render:mat-1',
      'yieldStartup',
      'render:mat-2',
    ]);
    assert.equal(geo.drawRange.count, Infinity, 'geometry drawRange restored after warmup');
    assert.equal(curTarget, null, 'previous render target restored');
    assert.equal(autoClear, true, 'autoClear restored');

    // Re-enqueueing already-finalized materials is a no-op.
    events.length = 0;
    await warmup.enqueue(startupGroup, { camera, targetScene, target });
    assert.deepEqual(events, [], 'already-finalized materials skip redundant force-links');

    // Live phase: remaining 2 materials compile 1 per frame, with a cooldown frame after the heavy 35 ms link.
    live = true;
    const liveGroup = new THREE.Group();
    liveGroup.add(new THREE.Mesh(geo, mats[3]), new THREE.Mesh(geo, mats[4]));
    await warmup.enqueue(liveGroup, { camera, targetScene, target });
    assert.deepEqual(events, [
      'yieldLiveFrame',
      'yieldAfterFrame',
      'render:mat-3',
      'yieldLiveFrame',
      'yieldLiveFrame', // extra cooldown frame after 35 ms > 20 ms
      'yieldAfterFrame',
      'render:mat-4',
    ]);

    // Context restore resets finalized cache so materials re-warm cleanly.
    events.length = 0;
    live = false;
    renderer.domElement.dispatchEvent(new Event('webglcontextrestored'));
    const single = new THREE.Mesh(geo, mats[0]);
    await warmup.enqueue(single, { camera, targetScene, target });
    assert.deepEqual(events, ['yieldStartup', 'render:mat-0']);
  } finally {
    warmup.dispose();
    rt.dispose();
    geo.dispose();
    for (const m of mats) m.dispose();
  }
});

test('createSlicedShaderWarmup respects priority order, protects screen target writes, and exits on context loss', async () => {
  const rendered = [];
  let lost = false;
  let colorWriteDuringDraw = true;
  let depthWriteDuringDraw = true;
  const geo = new THREE.PlaneGeometry(2, 2);
  const lowMat = new THREE.MeshBasicMaterial();
  lowMat.name = 'low';
  const highMat = new THREE.MeshBasicMaterial();
  highMat.name = 'high';

  const renderer = {
    domElement: new EventTarget(),
    autoClear: true,
    getContext: () => ({ isContextLost: () => lost }),
    getRenderTarget: () => null,
    setRenderTarget() {},
    render(scratch) {
      const m = scratch.children.find((c) => c.isMesh).material;
      colorWriteDuringDraw = m.colorWrite;
      depthWriteDuringDraw = m.depthWrite;
      rendered.push(m.name);
    },
  };

  const warmup = createSlicedShaderWarmup(renderer, {
    isLive: () => true,
    forceRender: true,
    yieldLiveFrame: async () => {},
    yieldAfterFrame: async () => {},
  });

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const screenTarget = { tag: 'screen-post', getRenderTarget: () => null };

  try {
    const pLow = warmup.enqueue(new THREE.Mesh(geo, lowMat), { camera, targetScene: scene, target: screenTarget, priority: 'idle' });
    const pHigh = warmup.enqueue(new THREE.Mesh(geo, highMat), { camera, targetScene: scene, target: screenTarget, priority: 'high' });
    await Promise.all([pLow, pHigh]);
    assert.deepEqual(rendered, ['high', 'low'], 'high-priority warmup preempts idle jobs');
    assert.equal(colorWriteDuringDraw, false, 'screen-target warmup disables colorWrite');
    assert.equal(depthWriteDuringDraw, false, 'screen-target warmup disables depthWrite');
    assert.equal(highMat.colorWrite, true, 'material colorWrite restored');
    assert.equal(highMat.depthWrite, true, 'material depthWrite restored');

    // Context loss resolves immediately without rendering.
    rendered.length = 0;
    lost = true;
    await warmup.enqueue(new THREE.Mesh(geo, new THREE.MeshBasicMaterial()), { camera, targetScene: scene, target: screenTarget });
    assert.deepEqual(rendered, []);
  } finally {
    warmup.dispose();
    geo.dispose();
    lowMat.dispose();
    highMat.dispose();
  }
});

test('deduplicated shaders share cache keys across building variants, bloom blur mips, survey facades, fireworks, and landmarks', async () => {
  const env = createEnv();
  const hf = { height: () => 10 };
  const sampleBox = { x: 10, z: 10, w: 12, d: 8, h: 12, angle: 0, ground: 0, kind: 0 };
  const samplePoly = { ring: [0, 0, 10, 0, 10, 10, 0, 10], h: 16, ground: 0, kind: 1 };

  const city = buildCity(env, hf, { boxes: [sampleBox], polys: [samplePoly] });
  const resident = await buildResidentCity(env, hf, { boxes: [sampleBox], polys: [samplePoly] }, [-100, -100, 100, 100]);
  const nearbyTex = new THREE.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
  const districtBatch = await residentHouseBatch(
    env,
    [{ b: sampleBox, y: 10, seed: 0.25 }],
    true,
    [0],
    nearbyTex,
    { value: new THREE.Vector4() },
  );

  try {
    const buildingColorKeys = new Set();
    const buildingDepthKeys = new Set();
    const inspect = (obj) => {
      obj.traverse((o) => {
        if (!o.isMesh) return;
        const m = o.material;
        if (m instanceof THREE.ShaderMaterial && m.customProgramCacheKey) {
          buildingColorKeys.add(m.customProgramCacheKey());
        }
        const dm = o.userData?.depthMaterial;
        if (dm instanceof THREE.ShaderMaterial && dm.customProgramCacheKey) {
          buildingDepthKeys.add(dm.customProgramCacheKey());
        }
      });
    };
    inspect(city.group);
    inspect(resident.mesh);
    inspect(districtBatch);

    assert.deepEqual([...buildingColorKeys].sort(), ['building-inst-color', 'building-poly-color']);
    assert.deepEqual([...buildingDepthKeys].sort(), ['building-inst-depth', 'building-poly-depth']);

    // Survey facade textured vs untextured share one cache key and have no SURVEY_PHOTO define split.
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const srcTextured = new THREE.MeshStandardMaterial({ map: tex });
    const srcPlain = new THREE.MeshStandardMaterial();
    const sfA = surveyFacadeMaterial(srcTextured, env, 0);
    const sfB = surveyFacadeMaterial(srcPlain, env, 0);
    assert.equal(sfA.customProgramCacheKey(), sfB.customProgramCacheKey());
    assert.equal(sfA.uniforms.uHasPhoto.value, 1);
    assert.equal(sfB.uniforms.uHasPhoto.value, 0);
    assert.ok(sfB.uniforms.uPhoto.value instanceof THREE.Texture);
    srcTextured.dispose();
    srcPlain.dispose();
    sfA.dispose();
    sfB.dispose();
    tex.dispose();

    // Fireworks uniform simulation avoids boolean shader specialization.
    const simGlsl = simulation('uniform');
    assert.match(simGlsl, /uWide\s*>\s*\.5/);

    // Landmark night assigns customProgramCacheKey and shares white fallback map across untextured PBR meshes.
    const uvGeo = new THREE.BoxGeometry(1, 1, 1);
    const noUvGeo = new THREE.BufferGeometry();
    noUvGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const lmMatWithUv = new THREE.MeshStandardMaterial({ name: 'Walls' });
    const lmMatNoUv = new THREE.MeshStandardMaterial({ name: 'Roof' });
    const lmGroup = new THREE.Group();
    lmGroup.add(new THREE.Mesh(uvGeo, lmMatWithUv), new THREE.Mesh(noUvGeo, lmMatNoUv));
    prepareLandmarkNight(lmGroup, 'osaka-keep', env, 10);
    assert.equal(lmMatWithUv.customProgramCacheKey(), 'landmark-night');
    assert.equal(lmMatNoUv.customProgramCacheKey(), 'landmark-night');
    assert.ok(lmMatWithUv.map?.userData?.sharedFallback, 'untextured PBR material receives shared fallback white map');
    assert.equal(lmMatNoUv.map, lmMatWithUv.map, 'non-UV untextured PBR material shares the same white map');
    uvGeo.dispose();
    noUvGeo.dispose();
    lmMatWithUv.dispose();
    lmMatNoUv.dispose();

    // Post bloom blur materials all share one program cache key and uniform uKernelPairs.
    const fakeRenderer = {
      toneMapping: THREE.NoToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      capabilities: { maxSamples: 4 },
      extensions: { has: () => false },
      domElement: new EventTarget(),
      getRenderTarget: () => null,
      setRenderTarget() {},
      getContext: () => ({ isContextLost: () => false }),
      getPixelRatio: () => 1,
      getSize: (v) => v.set(1, 1),
    };
    const post = createPost(fakeRenderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 0);
    const blurKeys = new Set(post.bloom.separableBlurMaterials.map((m) => m.customProgramCacheKey()));
    const blurDefines = new Set(post.bloom.separableBlurMaterials.map((m) => m.defines.KERNEL_PAIRS));
    assert.equal(blurKeys.size, 1, 'all 5 bloom separable blur mips share one program cache key');
    assert.equal(blurDefines.size, 1, 'all 5 bloom blur materials share the same KERNEL_PAIRS define');
    assert.ok(post.bloom.separableBlurMaterials.every((m) => typeof m.uniforms.uKernelPairs?.value === 'number'));
    assert.ok(WARMUP_BUDGETS.startupSliceMs <= 50 && WARMUP_BUDGETS.liveCooldownMs <= 50);
  } finally {
    city.dispose();
    nearbyTex.dispose();
    districtBatch.geometry.dispose();
    districtBatch.material.dispose();
  }
});
