import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

const require = createRequire(import.meta.url);

function withGlobals(mocks, fn) {
  const restore = [];
  for (const [key, val] of Object.entries(mocks)) {
    const had = Object.prototype.hasOwnProperty.call(globalThis, key);
    const prev = globalThis[key];
    restore.push(() => {
      if (had) globalThis[key] = prev;
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, { value: val, configurable: true, writable: true });
  }
  try {
    return fn();
  } finally {
    while (restore.length) restore.pop()();
  }
}

function loadModule(entryPath, mocks = {}) {
  const compiled = buildSync({
    entryPoints: [entryPath],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three', 'cesium'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  return withGlobals(mocks, () => {
    new Function('require', 'module', 'exports', compiled)(
      (id) => (id === 'three' ? THREE : require(id)),
      mod,
      mod.exports,
    );
    return mod.exports;
  });
}

function makeCesiumEvent() {
  const listeners = new Set();
  return {
    addEventListener(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    raise() {
      for (const fn of [...listeners]) fn();
    },
    count: () => listeners.size,
  };
}

function makeMockWindow(initialDpr = 1) {
  const listeners = new Map();
  return {
    devicePixelRatio: initialDpr,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

test('Cesium dynamic Retina resolutionScale computes full/move scales and cleans up listeners', () => {
  const { cesiumResolutionScale, attachDynamicResolution } = loadModule(
    'src/scripts/kansai/viewer.ts',
    { window: { Cesium: {} } },
  );

  assert.deepEqual(cesiumResolutionScale(1), { fullScale: 1, moveScale: 1 });
  assert.deepEqual(cesiumResolutionScale(1.5), { fullScale: 1.5, moveScale: 1.25 });
  assert.deepEqual(cesiumResolutionScale(2), { fullScale: 2, moveScale: 1.44 });
  assert.deepEqual(cesiumResolutionScale(3), { fullScale: 2, moveScale: 1.44 });
  assert.deepEqual(cesiumResolutionScale(0), { fullScale: 1, moveScale: 1 });
  assert.deepEqual(cesiumResolutionScale(Number.NaN), { fullScale: 1, moveScale: 1 });

  const moveStart = makeCesiumEvent();
  const moveEnd = makeCesiumEvent();
  let renderRequests = 0;
  let destroyed = false;
  let baseDestroyed = 0;
  const widget = {
    resolutionScale: 1,
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      baseDestroyed++;
    },
    scene: {
      camera: { moveStart, moveEnd },
      requestRender() {
        renderRequests++;
      },
    },
  };
  const win = makeMockWindow(3);

  attachDynamicResolution(widget, win);
  assert.equal(widget.resolutionScale, 2);
  assert.equal(win.listenerCount('resize'), 1);
  assert.equal(moveStart.count(), 1);
  assert.equal(moveEnd.count(), 1);

  moveStart.raise();
  assert.equal(widget.resolutionScale, 1.44);

  moveEnd.raise();
  assert.equal(widget.resolutionScale, 2);
  assert.equal(renderRequests, 1);

  // Resize to 1.5x DPR while resting updates fullScale immediately.
  win.devicePixelRatio = 1.5;
  win.emit('resize');
  assert.equal(widget.resolutionScale, 1.5);
  assert.equal(renderRequests, 2);

  // Resize while moving applies new moveScale and restores fullScale on moveEnd.
  moveStart.raise();
  assert.equal(widget.resolutionScale, 1.25);
  win.devicePixelRatio = 2;
  win.emit('resize');
  assert.equal(widget.resolutionScale, 1.44);
  moveEnd.raise();
  assert.equal(widget.resolutionScale, 2);

  // Destroying the widget cleans up resize + camera listeners.
  widget.destroy();
  assert.equal(baseDestroyed, 1);
  assert.equal(win.listenerCount('resize'), 0);
  assert.equal(moveStart.count(), 0);
  assert.equal(moveEnd.count(), 0);

  win.devicePixelRatio = 1;
  win.emit('resize');
  assert.equal(widget.resolutionScale, 2);
});

test('kansai/viewer.ts configures CesiumWidget with useBrowserRecommendedResolution: true and FXAA', () => {
  const source = readFileSync('src/scripts/kansai/viewer.ts', 'utf8');
  assert.match(source, /useBrowserRecommendedResolution\s*:\s*true/);
  assert.match(source, /scene\.postProcessStages\.fxaa\.enabled\s*=\s*true/);
});

test('Studio DOF bypass and tight maxCoc bound math skips stopped-down shots and exits early on moderate apertures', () => {
  const { computeDofSettings } = loadModule('src/scripts/studio/pipeline.ts');
  const SENSOR_H = 0.024;
  const cocScaleFor = (mm, N, focus, halfH) => {
    const f = mm / 1000;
    const cocDiameter = (f * f) / (N * (focus - f)) / SENSOR_H;
    return 0.5 * cocDiameter * halfH;
  };

  // Stopped-down 24mm f/11 @ 3m on mobile (halfH = 260) and desktop (halfH = 540) bypasses DOF.
  const mobileWide = computeDofSettings(cocScaleFor(24, 11, 3, 260), 260, 18);
  assert.equal(mobileWide.useDof, false);
  assert.ok(mobileWide.effectiveMaxCoc < 0.45);

  const desktopWide = computeDofSettings(cocScaleFor(24, 11, 3, 540), 540, 22);
  assert.equal(desktopWide.useDof, false);
  assert.ok(desktopWide.effectiveMaxCoc < 0.45);

  // Stopped-down 50mm f/11 @ 5m on mobile (halfH = 260) also bypasses DOF.
  const mobileNormalShut = computeDofSettings(cocScaleFor(50, 11, 5, 260), 260, 18);
  assert.equal(mobileNormalShut.useDof, false);

  // Moderate aperture 50mm f/4 @ 1.6m runs DOF with tight maxCoc (< 18) for early spiral exit.
  const moderate = computeDofSettings(cocScaleFor(50, 4, 1.6, 400), 400, 18);
  assert.equal(moderate.useDof, true);
  assert.ok(moderate.maxCoc > 1 && moderate.maxCoc < 10);

  // Wide open 85mm f/1.4 @ 1.4m clamps cleanly to scaled limit (18 on mobile, 22 on desktop).
  const wideOpenMobile = computeDofSettings(cocScaleFor(85, 1.4, 1.4, 540), 540, 18);
  assert.equal(wideOpenMobile.useDof, true);
  assert.equal(wideOpenMobile.maxCoc, 18);

  const wideOpenDesktop = computeDofSettings(cocScaleFor(85, 1.4, 1.4, 540), 540, 22);
  assert.equal(wideOpenDesktop.useDof, true);
  assert.equal(wideOpenDesktop.maxCoc, 22);
});

test('Studio Pipeline uses 4x MSAA with TBDR depth flags on low-power devices and skips DOF pass when effectiveMaxCoc < 0.45', () => {
  const lowPowerGlobals = {
    window: {},
    matchMedia: () => ({ matches: true }),
    navigator: { hardwareConcurrency: 2 },
  };
  const { Pipeline } = loadModule('src/scripts/studio/pipeline.ts');

  const renderedTargets = [];
  const renderer = {
    autoClear: true,
    shadowMap: { autoUpdate: true, needsUpdate: false },
    getPixelRatio: () => 2,
    getSize: (v) => v.set(800, 520),
    setRenderTarget(rt) {
      this.currentTarget = rt;
    },
    render() {
      renderedTargets.push(this.currentTarget);
    },
    setViewport() {},
    setScissor() {},
    setScissorTest() {},
  };

  const pipeline = withGlobals(lowPowerGlobals, () => new Pipeline(renderer));
  try {
    // Verify 4x MSAA on ALL devices, mobile maxCoc raised to 18, and TBDR depth flags.
    assert.equal(pipeline.opts.maxCoc, 18);
    assert.equal(pipeline.rtScene.samples, 4);
    assert.equal(pipeline.rtScene.storeMultisampledDepthBuffer, false);
    assert.equal(pipeline.rtScene.resolveDepthBuffer, true);
    assert.ok(pipeline.rtScene.depthTexture);
    assert.equal(pipeline.rtAccum.storeMultisampledDepthBuffer, false);
    assert.equal(pipeline.rtAccum.resolveDepthBuffer, false);
    assert.equal(pipeline.rtDof.storeMultisampledDepthBuffer, false);
    assert.equal(pipeline.rtDof.resolveDepthBuffer, false);

    assert.match(pipeline.compose.fragmentShader, /if\s*\(useDof\s*>=\s*\.5\)/);
    assert.match(pipeline.final.fragmentShader, /if\s*\(useDof\s*>=\s*\.5\)/);
    assert.doesNotMatch(pipeline.compose.fragmentShader, /\breturn\s*;/);
    const finalSrc = pipeline.final.fragmentShader;
    const baseFn = finalSrc.match(/vec3 base\(vec2 uv\)\{[\s\S]*?\n\}/)?.[0] ?? '';
    const softenedFn = finalSrc.match(/vec3 softened\(vec2 uv, vec2 off\)\{[\s\S]*?\n\}/)?.[0] ?? '';
    const lensFn = finalSrc.match(/vec3 lens\(vec2 uv\)\{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.equal((baseFn.match(/\breturn\b/g) ?? []).length, 1);
    assert.equal((softenedFn.match(/\breturn\b/g) ?? []).length, 1);
    assert.equal((lensFn.match(/\breturn\b/g) ?? []).length, 1);
    assert.match(lensFn, /if\s*\(ca\s*<=\s*0\.\)\s*\{\s*c\s*=\s*softened\(uv,\s*off\);/);

    pipeline.setSize(800, 520); // rtDof becomes 400x260 (halfH = 260)
    const world = { scene: new THREE.Scene(), ev: 13, gain: 1, moving: false, step() {} };
    const camera = new THREE.PerspectiveCamera(40, 800 / 520, 0.02, 400);

    // 1. Stopped-down shot: DOF pass is skipped completely and useDof = 0.
    renderedTargets.length = 0;
    pipeline.render(world, camera, { mm: 24, N: 11, t: 1 / 125, iso: 100, focus: 3 }, 0);
    assert.equal(renderedTargets.includes(pipeline.rtDof), false);
    assert.equal(pipeline.compose.uniforms.useDof.value, 0);
    assert.equal(pipeline.final.uniforms.useDof.value, 0);

    // 2. Shallow DOF shot: DOF pass runs with tight maxCoc and useDof = 1.
    renderedTargets.length = 0;
    pipeline.render(world, camera, { mm: 50, N: 2.8, t: 1 / 250, iso: 100, focus: 1.6 }, 0);
    assert.equal(renderedTargets.includes(pipeline.rtDof), true);
    assert.equal(pipeline.compose.uniforms.useDof.value, 1);
    assert.equal(pipeline.final.uniforms.useDof.value, 1);
    assert.ok(pipeline.dof.uniforms.maxCoc.value > 1 && pipeline.dof.uniforms.maxCoc.value < 12);
  } finally {
    pipeline.dispose();
  }
});

test('Film strip reuses pooled 4x MSAA WebGLRenderTarget across resizes without reallocating', () => {
  const ctx2d = {
    setTransform() {},
    clearRect() {},
    fillRect() {},
    fillText() {},
    beginPath() {},
    moveTo() {},
    arcTo() {},
    closePath() {},
    fill() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    transform() {},
    drawImage() {},
    createLinearGradient: () => ({ addColorStop() {} }),
  };
  const domMocks = {
    document: {
      createElement: () => ({ width: 0, height: 0, getContext: () => ctx2d }),
      fonts: null,
    },
    Image: class {
      set src(_v) {}
    },
  };
  const { createFilmStrip } = loadModule('src/scripts/demos/film.ts');

  const el = {
    querySelector: () => null,
    addEventListener() {},
  };
  const targets = [];
  const renderer = {
    capabilities: { getMaxAnisotropy: () => 8, maxTextureSize: 4096 },
    setRenderTarget(rt) {
      if (rt) targets.push(rt);
    },
    render() {},
  };

  const demo = withGlobals(domMocks, () => createFilmStrip(renderer, el, [[{ src: '/a.jpg', stamp: "'26 05 01" }]]));

  demo.resize(400, 300, 1.5);
  demo.render(6, 0);
  const firstRt = targets.at(-1);
  assert.ok(firstRt);
  assert.equal(firstRt.width, 600);
  assert.equal(firstRt.height, 450);
  assert.equal(firstRt.samples, 4);
  assert.equal(firstRt.depthBuffer, true);
  assert.equal(firstRt.stencilBuffer, false);
  assert.equal(firstRt.storeMultisampledDepthBuffer, false);

  let disposed = 0;
  let setSizeCalls = 0;
  let inSetSize = false;
  const origSetSize = firstRt.setSize.bind(firstRt);
  const origDispose = firstRt.dispose.bind(firstRt);
  firstRt.dispose = () => {
    if (!inSetSize) disposed++;
    return origDispose();
  };
  firstRt.setSize = (w, h, d) => {
    setSizeCalls++;
    inSetSize = true;
    try {
      return origSetSize(w, h, d);
    } finally {
      inSetSize = false;
    }
  };

  // Identical backing size does not reallocate or call setSize.
  demo.resize(400, 300, 1.5);
  assert.equal(setSizeCalls, 0);
  assert.equal(disposed, 0);

  // Changed size reuses the exact same WebGLRenderTarget via setSize without manual dispose.
  demo.resize(600, 400, 2);
  demo.render(6.1, 0.1);
  const secondRt = targets.at(-1);
  assert.equal(secondRt, firstRt);
  assert.equal(setSizeCalls, 1);
  assert.equal(disposed, 0);
  assert.equal(secondRt.width, 1200);
  assert.equal(secondRt.height, 800);
  assert.equal(secondRt.samples, 4);
});

test('Stage options and Studio world mobile sharpness/VRAM configuration match spec', () => {
  const studioMain = readFileSync('src/scripts/studio/main.ts', 'utf8');
  const darkroom = readFileSync('src/scripts/demos/darkroom.ts', 'utf8');
  const filmStrip = readFileSync('src/components/FilmStrip.astro', 'utf8');
  const studioWorld = readFileSync('src/scripts/studio/world.ts', 'utf8');

  assert.match(studioMain, /\{\s*maxDpr:\s*2,\s*antialias:\s*false\s*\}/);
  assert.match(darkroom, /\{\s*maxDpr:\s*2,\s*antialias:\s*false\s*\}/);
  assert.match(filmStrip, /\{\s*maxDpr:\s*2,\s*antialias:\s*false\s*\}/);
  assert.match(studioWorld, /\(max-width:\s*900px\)/);
  assert.match(studioWorld, /new FlowerField\(.*hardwareConcurrency.*<=\s*2/);
});
