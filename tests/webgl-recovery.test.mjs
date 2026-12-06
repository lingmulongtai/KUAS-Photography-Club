import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

function loadScenePixelHelpers() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { MAX_RENDER_PIXELS, capDprForPixels } from './src/scripts/hero/scene.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    define: { 'import.meta.env.PROD': 'false' },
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

function makeEl(classes = []) {
  const set = new Set(classes);
  const listeners = new Map();
  return {
    listeners,
    classList: {
      add: (...c) => c.forEach((n) => set.add(n)),
      remove: (...c) => c.forEach((n) => set.delete(n)),
      contains: (n) => set.has(n),
    },
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    addEventListener: (ev, cb) => listeners.set(ev, cb),
    querySelector: () => null,
  };
}

function withPatchedGlobals(patches, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(patches)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  try {
    return fn();
  } finally {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
}

const { MAX_RENDER_PIXELS, capDprForPixels } = loadScenePixelHelpers();

test('mountStage pauses loop on webglcontextlost and re-fits + re-renders on webglcontextrestored', () => {
  const calls = { lost: 0, restored: 0, resize: 0, render: 0, rafs: [], cancelled: [] };
  let nextRafId = 1;

  class MockRenderer {
    setPixelRatio() {}
    setSize() {}
    dispose() {}
  }
  // Bundle stage.ts directly with MockRenderer so WebGLRenderer constructor uses MockRenderer cleanly.
  const stageCompiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { mountStage } from './src/scripts/gl/stage.ts';`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', stageCompiled)(
    (id) => (id === 'three' ? { ...THREE, WebGLRenderer: MockRenderer } : require(id)),
    mod,
    mod.exports,
  );

  withPatchedGlobals(
    {
      window: { devicePixelRatio: 1.5, addEventListener: () => {} },
      document: { hidden: false, addEventListener: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      ResizeObserver: class { observe() {} },
      IntersectionObserver: class { observe() {} },
      requestAnimationFrame: (cb) => {
        const id = nextRafId++;
        calls.rafs.push({ id, cb });
        return id;
      },
      cancelAnimationFrame: (id) => {
        calls.cancelled.push(id);
      },
    },
    () => {
      const canvas = makeEl();
      const stageEl = makeEl();
      stageEl.querySelector = (sel) => (sel === 'canvas' ? canvas : null);

      const demo = mod.exports.mountStage(
        stageEl,
        () => ({
          t0: 0,
          resize() { calls.resize++; },
          render() { calls.render++; },
          onContextLost() { calls.lost++; },
          onContextRestored() { calls.restored++; },
        }),
        { alwaysOn: true, maxDpr: 2 },
      );

      assert.ok(demo);
      assert.equal(calls.resize, 1);
      assert.equal(calls.render, 1);
      assert.equal(calls.rafs.length, 1);

      let prevented = false;
      const onLost = canvas.listeners.get('webglcontextlost');
      assert.ok(onLost);
      onLost({ preventDefault: () => { prevented = true; } });
      assert.equal(prevented, true);
      assert.equal(calls.lost, 1);
      assert.equal(stageEl.classList.contains('is-context-lost'), true);
      assert.ok(calls.cancelled.includes(calls.rafs[0].id));

      // Even if a resize occurs while lost, render does not run until restored.
      const rendersWhileLost = calls.render;
      const onRestored = canvas.listeners.get('webglcontextrestored');
      assert.ok(onRestored);
      onRestored();
      assert.equal(calls.restored, 1);
      assert.equal(stageEl.classList.contains('is-context-lost'), false);
      assert.equal(calls.resize, 2, 'forced resize ran on restore even at unchanged CSS dimensions');
      assert.equal(calls.render, rendersWhileLost + 1, 'forced immediate paint ran on restore');
      assert.equal(calls.rafs.length, 2, 'animation loop restarted on restore');
    },
  );
});

test('mountStage caps DPR before allocating a 5K buffer and capDprForPixels enforces MAX_RENDER_PIXELS through 8K', () => {
  assert.equal(MAX_RENDER_PIXELS, 6_220_800);
  assert.equal(capDprForPixels(430, 932, 2.0), 2.0);
  assert.equal(capDprForPixels(1920, 1080, 1.5), 1.5);

  const dpr5k = capDprForPixels(2560, 1440, 2.25);
  assert.ok(dpr5k < 2.25);
  assert.ok(2560 * 1440 * dpr5k * dpr5k <= MAX_RENDER_PIXELS + 1);

  const dpr6k = capDprForPixels(3008, 1692, 2.0);
  assert.ok(dpr6k < 2.0);
  assert.ok(3008 * 1692 * dpr6k * dpr6k <= MAX_RENDER_PIXELS + 1);

  const dpr8k = capDprForPixels(7680, 4320, 1.0);
  assert.ok(dpr8k < 1.0);
  assert.ok(7680 * 4320 * dpr8k * dpr8k <= MAX_RENDER_PIXELS + 1);

  const pixelRatioCalls = [];
  class Mock5kRenderer {
    setPixelRatio(d) { pixelRatioCalls.push(d); }
    setSize() {}
    dispose() {}
  }
  const stageCompiled = buildSync({
    stdin: { resolveDir: process.cwd(), contents: `export { mountStage } from './src/scripts/gl/stage.ts';` },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', stageCompiled)(
    (id) => (id === 'three' ? { ...THREE, WebGLRenderer: Mock5kRenderer } : require(id)),
    mod,
    mod.exports,
  );
  withPatchedGlobals(
    {
      window: { devicePixelRatio: 2.25, addEventListener: () => {} },
      document: { hidden: false, addEventListener: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      ResizeObserver: class { observe() {} },
      IntersectionObserver: class { observe() {} },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
    () => {
      const canvas = makeEl();
      const stageEl = makeEl();
      stageEl.getBoundingClientRect = () => ({ width: 2560, height: 1440 });
      stageEl.querySelector = (sel) => (sel === 'canvas' ? canvas : null);
      const demo = mod.exports.mountStage(
        stageEl,
        () => ({ t0: 0, resize() {}, render() {} }),
        { alwaysOn: true, maxDpr: 2.25 },
      );
      assert.ok(demo);
      assert.ok(pixelRatioCalls.length >= 1);
      for (const ratio of pixelRatioCalls) {
        assert.ok(2560 * 1440 * ratio * ratio <= MAX_RENDER_PIXELS + 1, `unexpected spike DPR ${ratio}`);
      }
    },
  );
});
