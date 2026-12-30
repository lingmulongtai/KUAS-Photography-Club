import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import { isLowPower } from '../src/scripts/gl/low-power.ts';
import {
  createAdaptiveQuality,
  detectHeroQuality,
  detectQualityRange,
  regionalBudgetForTier,
} from '../src/scripts/hero/adaptive-quality.ts';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

function withPatchedGlobals(patches, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(patches)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, desc] of previous.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  }
}

async function withPatchedGlobalsAsync(patches, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(patches)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of previous.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  }
}

function loadBundled(entry, exportList, threeImpl = THREE) {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { ${exportList.join(', ')} } from '${entry}';`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? threeImpl : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

function createStubDom() {
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name);
        else set.delete(name);
        return next;
      },
      contains: (name) => set.has(name),
    };
  };

  let offsetReadCount = 0;
  const makeEl = (tag = 'div') => {
    const children = [];
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      classList: makeClassList(),
      dataset: {},
      style: { setProperty: () => {} },
      children,
      hidden: false,
      inert: false,
      tabIndex: 0,
      textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      append: (...nodes) => children.push(...nodes),
      appendChild: (node) => {
        children.push(node);
        return node;
      },
      contains: () => false,
      closest: () => null,
      get offsetWidth() {
        offsetReadCount++;
        return 72;
      },
      get offsetHeight() {
        offsetReadCount++;
        return 22;
      },
      set innerHTML(_v) {
        const dot = makeEl('span');
        dot.className = 'pin-dot';
        const text = makeEl('span');
        text.className = 'pin-text';
        children.length = 0;
        children.push(dot, text);
      },
      querySelector: (sel) => {
        if (sel === '.pin-text') return children.find((c) => c.className === 'pin-text') ?? null;
        return null;
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844, right: 390, bottom: 844 }),
    };
    return el;
  };

  return { makeEl, getOffsetReadCount: () => offsetReadCount };
}

test('isLowPower only flags truly constrained hardware, never modern multi-core phones', () => {
  // SSR environment
  assert.equal(withPatchedGlobals({ window: undefined }, () => isLowPower()), false);

  const run = ({ narrow, cores, memoryGb }) =>
    withPatchedGlobals(
      {
        window: {},
        navigator: memoryGb === undefined ? { hardwareConcurrency: cores } : { hardwareConcurrency: cores, deviceMemory: memoryGb },
        matchMedia: (q) => ({ matches: q.includes('720px') ? narrow : false }),
      },
      () => isLowPower(),
    );

  // Modern phones (6-core Safari / 8-core Android / 4-core 6GB) stay high-res.
  assert.equal(run({ narrow: true, cores: 6, memoryGb: undefined }), false);
  assert.equal(run({ narrow: true, cores: 8, memoryGb: 4 }), false);
  assert.equal(run({ narrow: true, cores: 4, memoryGb: 6 }), false);

  // Constrained devices still drop to low-power mode.
  assert.equal(run({ narrow: true, cores: 4, memoryGb: undefined }), true);
  assert.equal(run({ narrow: true, cores: 4, memoryGb: 4 }), true);
  assert.equal(run({ narrow: false, cores: 8, memoryGb: 2 }), true);
  assert.equal(run({ narrow: false, cores: 2, memoryGb: 8 }), true);
});

test('mountStage defaults maxDpr to 2 and re-renders when live devicePixelRatio changes even at fixed CSS size', () => {
  const { makeEl } = createStubDom();
  const calls = { setPixelRatio: [], setSize: [], resize: [], render: [] };
  const listeners = new Map();
  let dprListener = null;

  class MockRenderer {
    setPixelRatio(d) { calls.setPixelRatio.push(d); }
    setSize(w, h, updateStyle) { calls.setSize.push([w, h, updateStyle]); }
    dispose() {}
  }

  const fakeWindow = {
    devicePixelRatio: 3,
    addEventListener: (ev, cb) => listeners.set(ev, cb),
  };

  withPatchedGlobals(
    {
      window: fakeWindow,
      document: {
        hidden: false,
        addEventListener: () => {},
      },
      matchMedia: (query) => {
        if (query.includes('dppx')) {
          return {
            matches: true,
            addEventListener: (_ev, cb) => { dprListener = cb; },
            removeEventListener: () => {},
          };
        }
        return { matches: false, addEventListener: () => {} };
      },
      ResizeObserver: class { observe() {} },
      IntersectionObserver: class { observe() {} },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
    () => {
      const { mountStage } = loadBundled('./src/scripts/gl/stage.ts', ['mountStage'], {
        WebGLRenderer: MockRenderer,
      });

      const canvas = makeEl('canvas');
      const stageEl = makeEl('div');
      stageEl.querySelector = (sel) => (sel === 'canvas' ? canvas : null);

      const demo = mountStage(stageEl, () => ({
        t0: 0,
        resize(w, h, d) { calls.resize.push([w, h, d]); },
        render(t, dt) { calls.render.push([t, dt]); },
      }));

      assert.ok(demo);
      // Initial mount with 3x display uses default maxDpr = 2.
      assert.deepEqual(calls.resize, [[390, 844, 2]]);
      assert.equal(calls.render.length, 1);

      // Same CSS size & same DPR -> no-op when resize fires.
      listeners.get('resize')?.();
      assert.equal(calls.resize.length, 1);
      assert.equal(calls.render.length, 1);

      // Zoom / monitor DPI changes to 1.5 without CSS size changing -> updates pixelRatio & re-renders.
      fakeWindow.devicePixelRatio = 1.5;
      dprListener?.();
      assert.deepEqual(calls.resize.at(-1), [390, 844, 1.5]);
      assert.deepEqual(calls.setPixelRatio.at(-1), 1.5);
      assert.deepEqual(calls.setSize.at(-1), [390, 844, false]);
      assert.equal(calls.render.length, 2);

      // Monitor switches to 1.0 via window resize -> updates cleanly again.
      fakeWindow.devicePixelRatio = 1.0;
      listeners.get('resize')?.();
      assert.deepEqual(calls.resize.at(-1), [390, 844, 1.0]);
      assert.equal(calls.render.length, 3);
    },
  );
});

test('createLabels eliminates periodic avoid() reflows and short-circuits steady camera frames in O(1)', () => {
  const { makeEl, getOffsetReadCount } = createStubDom();
  const winListeners = new Map();

  withPatchedGlobals(
    {
      window: {
        innerWidth: 390,
        addEventListener: (ev, cb) => winListeners.set(ev, cb),
      },
      document: {
        activeElement: null,
        createElement: (tag) => makeEl(tag),
        createTextNode: (data) => ({ data }),
      },
      matchMedia: () => ({ matches: false }),
      ResizeObserver: undefined,
    },
    () => {
      const { createLabels } = loadBundled('./src/scripts/hero/labels.ts', ['createLabels']);
      const stageEl = makeEl('div');
      const hf = { bounds: [-5000, -5000, 5000, 5000], height: () => 50 };
      let avoidCalls = 0;
      const avoid = () => {
        avoidCalls++;
        return [{ x: 0, y: 0, w: 200, h: 80 }];
      };
      const labels = createLabels(stageEl, hf, () => {}, avoid, [], 'ja');
      const camera = new THREE.PerspectiveCamera(40, 390 / 844, 20, 150000);
      camera.position.set(2200, 260, 0);
      camera.lookAt(0, 50, 0);
      camera.updateMatrixWorld();

      // First update measures labels and runs avoid() once.
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 1);
      const readsAfterInit = getOffsetReadCount();

      // 60 steady frames must NEVER poll avoid() every 20 frames or re-read DOM offsets!
      for (let i = 0; i < 60; i++) {
        labels.update(camera, 390, 844);
      }
      assert.equal(avoidCalls, 1, 'steady frames never trigger periodic avoid() polling');
      assert.equal(getOffsetReadCount(), readsAfterInit, 'steady camera takes O(1) early return without measuring DOM');

      // Micro camera jitter below threshold (< 0.04 sq distance, < 0.0004 rad) stays cached.
      camera.position.x += 0.05;
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 1);
      assert.equal(getOffsetReadCount(), readsAfterInit);

      // Real camera turn updates pins WITHOUT re-running avoid().
      camera.position.set(2000, 260, 400);
      camera.lookAt(0, 50, 0);
      camera.updateMatrixWorld();
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 1, 'camera movement alone does not force HUD reflow');

      // Explicit invalidation (scroll, language, filter, setGround, invalidateLayout) recomputes avoid() once.
      labels.invalidateLayout();
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 2);

      labels.setLanguage('en');
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 3);

      labels.filter(['tower']);
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 4);

      labels.setGround(() => 55, [-5000, -5000, 5000, 5000]);
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 5);

      winListeners.get('scroll')?.();
      labels.update(camera, 390, 844);
      assert.equal(avoidCalls, 6);
    },
  );
});

test('Mobile auto quality pipeline uses 0.72 mobile-atlas auto, 1.5x DPR, tight tier 0/1 bounds, and full steady clouds', () => {
  const mobileQuality = detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390 });
  assert.equal(mobileQuality, 0.72);
  const range = detectQualityRange({ cores: 8, memoryGb: 8, coarse: true, width: 390, quality: mobileQuality });
  assert.deepEqual(range, { initial: 0, max: 1 });
  assert.equal(regionalBudgetForTier(range.initial).photoMaxZoom, 16);

  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: true, width: 390, quality: mobileQuality },
    1.5,
  );
  assert.equal(aq.pixelRatio, 1.5);

  const home = read('src/scripts/hero/home.ts');
  assert.match(home, /detectHeroQuality\(\{\s*coarse,\s*cores,/);
  assert.match(home, /maxDpr:\s*(?:oomSafeLite\s*\?\s*1\.25\s*:\s*)?quality\s*<\s*0\.75\s*\?\s*1\.5\s*:\s*coarse\s*\?\s*2\.0\s*:\s*2\.25/);
  assert.match(home, /demo\?\.invalidateLabels\?\.\(\)/);
  assert.match(home, /requestAnimationFrame\(\(\)\s*=>\s*\{[\s\S]*?demo\?\.invalidateLabels\?\.\(\)/);

  const scene = read('src/scripts/hero/scene.ts');
  assert.match(scene, /opts\.quality\s*<\s*0\.75\s*\?\s*1\.5\s*:\s*coarse\s*\?\s*2\.0\s*:\s*2\.25/);
  assert.match(scene, /createSunShadow\(renderer,\s*scene,\s*env,\s*adaptiveQuality\.effects\.shadowSize(?:,\s*sharedShaderWarmup)?\)/);
  assert.match(scene, /opts\.quality\s*>=\s*0\.95\s*\?\s*512\s*:\s*opts\.quality\s*>\s*0\.75\s*\?\s*448\s*:\s*384/);
  assert.match(scene, /opts\.quality\s*>=\s*0\.95\s*&&\s*maxTextureSize\s*>=\s*4096\s*\?\s*atlas\s*:\s*opts\.quality\s*>\s*0\.75\s*&&\s*maxTextureSize\s*>=\s*4096\s*\?\s*atlas\.compact\s*:\s*atlas\.mobile/);
  assert.match(scene, /terrain\.setAerialCity\(full,\s*targetBasinVariant\.sheets\);/);
  assert.doesNotMatch(scene, /basin\.texture\.dispose\(\)/);
  assert.match(scene, /terrain\.setAerialWide\(full\);/);
  assert.doesNotMatch(scene, /wide\.dispose\(\)/);
  assert.doesNotMatch(scene, /outer\.dispose\(\)/);
  assert.match(scene, /const fullPanorama\s*=\s*steadySky\s*&&\s*!exploring;/);
  assert.match(scene, /invalidateLabels\(\)\s*\{\s*labels\?\.invalidateLayout\(\);/);
  assert.match(scene, /if\s*\(v\.orbit\s*&&\s*!isExploring\)\s*\{[\s\S]*?Math\.max\(2200,\s*Math\.round\(orbitRadius\s*\*\s*5\.5\)\)[\s\S]*?750/);
  assert.match(scene, /const MAX_CLOUD_HISTORY_PIXELS\s*=\s*2_140_000;/);
  assert.match(scene, /cloudHistory\.render\(cloudW,\s*cloudH,/);

  // Verify cloudHistory sizing math keeps Mobile 2x & 1080p native while clamping 2880x1800 within MAX_CLOUD_HISTORY_PIXELS.
  const fitCloudDims = (w, h, ratio) => {
    const MAX_CLOUD_HISTORY_PIXELS = 2_140_000;
    const rawCloudW = w * ratio;
    const rawCloudH = h * ratio;
    const cloudFit = rawCloudW * rawCloudH > MAX_CLOUD_HISTORY_PIXELS
      ? Math.sqrt(MAX_CLOUD_HISTORY_PIXELS / (rawCloudW * rawCloudH))
      : 1;
    return {
      cloudFit,
      cloudW: Math.max(1, Math.floor(rawCloudW * cloudFit)),
      cloudH: Math.max(1, Math.floor(rawCloudH * cloudFit)),
    };
  };
  const mobile = fitCloudDims(390, 693, 2);
  assert.equal(mobile.cloudFit, 1);
  assert.deepEqual([mobile.cloudW, mobile.cloudH], [780, 1386]);
  const fhd = fitCloudDims(1920, 1080, 1);
  assert.equal(fhd.cloudFit, 1);
  assert.deepEqual([fhd.cloudW, fhd.cloudH], [1920, 1080]);
  const desktopRetina = fitCloudDims(1440, 900, 2);
  assert.ok(desktopRetina.cloudFit < 1);
  assert.ok(desktopRetina.cloudW * desktopRetina.cloudH <= 2_140_000);
});

test('uploadPhoto and uploadObjectTextures skip invalid/render-target sources and abort cleanly on mid-stripe dispose', async () => {
  class FakeImageBitmap {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    close() {
      this.width = 0;
      this.height = 0;
    }
  }

  await withPatchedGlobalsAsync({ ImageBitmap: FakeImageBitmap }, async () => {
    const { hasValidSource, uploadPhoto, uploadObjectTextures } = loadBundled(
      './src/scripts/hero/upload-photo.ts',
      ['hasValidSource', 'uploadPhoto', 'uploadObjectTextures'],
    );

    const initCalls = [];
    const copyCalls = [];
    let throwOnCopy = false;
    const renderer = {
      initTexture(tex) { initCalls.push(tex); },
      copyTextureToTexture(src, dst, region, offset) {
        copyCalls.push({ src, dst, region: region.clone(), offset: offset.clone() });
        if (throwOnCopy) throw new Error('driver copy failure');
      },
    };

    const emptyTex = new THREE.Texture();
    const closedBitmap = new FakeImageBitmap(0, 0);
    const closedTex = new THREE.Texture(closedBitmap);
    const rt = new THREE.WebGLRenderTarget(64, 64);
    const validDataTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);

    assert.equal(hasValidSource(emptyTex), false);
    assert.equal(hasValidSource(closedTex), false);
    assert.equal(hasValidSource(rt.texture), false);
    assert.equal(hasValidSource(validDataTex), true);

    await uploadPhoto(renderer, emptyTex, () => true);
    await uploadPhoto(renderer, closedTex, () => true);
    await uploadPhoto(renderer, rt.texture, () => true);
    assert.equal(initCalls.length, 0);
    assert.equal(copyCalls.length, 0);

    // Chunked bitmap (> 512x512) that is disposed mid-stripe during nextAnimationFrame must abort without fallback initTexture.
    const bigBitmap = new FakeImageBitmap(1024, 1024);
    const chunkedTex = new THREE.Texture(bigBitmap);
    chunkedTex.flipY = false;
    chunkedTex.addEventListener('dispose', () => bigBitmap.close());

    const uploadJob = uploadPhoto(renderer, chunkedTex, () => true);
    // Pre-alloc initTexture runs synchronously before first nextAnimationFrame; dispose before stripe 0 runs.
    assert.equal(initCalls.length, 1);
    chunkedTex.dispose();
    await uploadJob;
    assert.equal(copyCalls.length, 0, 'disposed chunked texture never runs copyTextureToTexture');
    assert.equal(initCalls.length, 1, 'disposed chunked texture never falls back to initTexture');

    // Also verify if copyTextureToTexture throws after dispose event, catch path skips fallback initTexture.
    const bigBitmap2 = new FakeImageBitmap(1024, 1024);
    const chunkedTex2 = new THREE.Texture(bigBitmap2);
    chunkedTex2.flipY = false;
    chunkedTex2.addEventListener('dispose', () => bigBitmap2.close());
    throwOnCopy = true;
    const rendererThrowsAndDisposes = {
      initTexture(tex) { initCalls.push(tex); },
      copyTextureToTexture() {
        chunkedTex2.dispose();
        throw new Error('detached source');
      },
    };
    await uploadPhoto(rendererThrowsAndDisposes, chunkedTex2, () => true);
    assert.equal(initCalls.length, 2, 'only pre-alloc initTexture ran, never catch fallback initTexture');

    // uploadObjectTextures filters invalid/RT textures and skips textures disposed while yielding.
    initCalls.length = 0;
    const validBitmapA = new FakeImageBitmap(64, 64);
    const validTexA = new THREE.Texture(validBitmapA);
    const validBitmapB = new FakeImageBitmap(64, 64);
    const validTexB = new THREE.Texture(validBitmapB);
    validTexB.addEventListener('dispose', () => validBitmapB.close());

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uEmpty: { value: emptyTex },
        uClosed: { value: closedTex },
        uRt: { value: rt.texture },
        uValidA: { value: validTexA },
        uValidB: { value: validTexB },
      },
    });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    const objJob = uploadObjectTextures(renderer, mesh, () => true);
    validTexB.dispose();
    await objJob;
    assert.deepEqual(initCalls, [validTexA]);
    rt.dispose();
  });
});

test('campus.ts builds guardrail ShaderMaterial directly without cloning env render-target uniforms', () => {
  const campusSrc = read('src/scripts/hero/campus.ts');
  assert.doesNotMatch(campusSrc, /material\.clone\(\)/);
  assert.match(campusSrc, /const guardrail\s*=\s*new THREE\.ShaderMaterial\(\{\s*uniforms:\s*env,/);

  const { createCampusMesh } = loadBundled('./src/scripts/hero/campus.ts', ['createCampusMesh']);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 1, 0, 1, 2, 0], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  geo.setAttribute('aMat', new THREE.Float32BufferAttribute([1, 1, 1, 8, 8, 8], 1));
  geo.setAttribute('aCell', new THREE.Float32BufferAttribute(new Array(12).fill(0), 2));

  const rt = new THREE.WebGLRenderTarget(16, 16);
  const env = { uCloudShadowColumns: { value: rt.texture } };
  const mesh = createCampusMesh(env, geo);
  assert.ok(Array.isArray(mesh.material) && mesh.material.length === 2);
  const [opaqueMat, guardrailMat] = mesh.material;
  assert.equal(opaqueMat.uniforms, env);
  assert.equal(guardrailMat.uniforms, env);
  assert.equal(guardrailMat.uniforms.uCloudShadowColumns.value, rt.texture);
  assert.equal(guardrailMat.transparent, true);
  assert.equal(guardrailMat.depthWrite, false);
  assert.equal(guardrailMat.side, THREE.DoubleSide);
  assert.equal(guardrailMat.forceSinglePass, true);
  rt.dispose();
  geo.dispose();
  opaqueMat.dispose();
  guardrailMat.dispose();
});
