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

test('Mobile OLED quality pipeline configures 0.85 quality, 2.0x DPR, 3072px tight orbit shadows, and full steady clouds', () => {
  const mobileQuality = detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390 });
  assert.equal(mobileQuality, 0.85);
  const range = detectQualityRange({ cores: 8, memoryGb: 8, coarse: true, width: 390, quality: mobileQuality });
  assert.deepEqual(range, { initial: 1, max: 2 });
  assert.equal(regionalBudgetForTier(range.initial).photoMaxZoom, 17);

  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: true, width: 390, quality: mobileQuality },
    2.0,
  );
  assert.equal(aq.pixelRatio, 2.0);

  const home = read('src/scripts/hero/home.ts');
  assert.match(home, /detectHeroQuality\(\{\s*coarse,\s*cores,/);
  assert.match(home, /maxDpr:\s*quality\s*<\s*0\.75\s*\?\s*1\.5\s*:\s*coarse\s*\?\s*2\.0\s*:\s*2\.25/);
  assert.match(home, /demo\?\.invalidateLabels\?\.\(\)/);
  assert.match(home, /requestAnimationFrame\(\(\)\s*=>\s*\{[\s\S]*?demo\?\.invalidateLabels\?\.\(\)/);

  const scene = read('src/scripts/hero/scene.ts');
  assert.match(scene, /opts\.quality\s*<\s*0\.75\s*\?\s*1\.5\s*:\s*coarse\s*\?\s*2\.0\s*:\s*2\.25/);
  assert.match(scene, /opts\.quality\s*>=\s*0\.95\s*\?\s*4096\s*:\s*opts\.quality\s*>\s*0\.75\s*\?\s*3072\s*:\s*2048/);
  assert.match(scene, /opts\.quality\s*>=\s*0\.95\s*\?\s*640\s*:\s*opts\.quality\s*>\s*0\.75\s*\?\s*576\s*:\s*400/);
  assert.match(scene, /opts\.quality\s*>=\s*0\.95\s*&&\s*maxTextureSize\s*>=\s*4096\s*\?\s*atlas\s*:\s*opts\.quality\s*>\s*0\.75\s*&&\s*maxTextureSize\s*>=\s*4096\s*\?\s*atlas\.compact\s*:\s*atlas\.mobile/);
  assert.match(scene, /terrain\.setAerialCity\(full,\s*targetBasinVariant\.sheets\);\s*basin\.texture\.dispose\(\);/);
  assert.match(scene, /terrain\.setAerialWide\(full\);\s*wide\.dispose\(\);/);
  assert.match(scene, /const fullPanorama\s*=\s*steadySky\s*&&\s*!exploring;/);
  assert.match(scene, /invalidateLabels\(\)\s*\{\s*labels\?\.invalidateLayout\(\);/);
  assert.match(scene, /if\s*\(v\.orbit\s*&&\s*!isExploring\)\s*\{[\s\S]*?Math\.max\(2200,\s*Math\.round\(orbitRadius\s*\*\s*5\.5\)\)[\s\S]*?750/);
});
