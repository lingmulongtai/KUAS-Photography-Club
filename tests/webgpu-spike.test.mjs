import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSpikeCameraPose,
  parseSpikeConfig,
  resolveRendererBackend,
  summarizeFrameSamples,
} from '../src/scripts/hero/webgpu-spike/spike-config.ts';

test('parseSpikeConfig parses query flags, defaults, and day-minute wrapping cleanly', () => {
  const def = parseSpikeConfig('', false);
  assert.equal(def.requestedRenderer, 'webgpu');
  assert.equal(def.compare, 'single');
  assert.equal(def.view, 'bird-low');
  assert.equal(def.minutes, 840);
  assert.equal(def.cloudSeed, 7);
  assert.equal(def.quality, 'desktop');
  assert.equal(def.useBundle, false);
  assert.equal(def.showCoreBoxes, true);

  const mobile = parseSpikeConfig('?renderer=webgl&compare=split&view=bird-high&t=-60&bundle=1&stepped=0', true);
  assert.equal(mobile.requestedRenderer, 'webgl');
  assert.equal(mobile.compare, 'split');
  assert.equal(mobile.view, 'bird-high');
  assert.equal(mobile.minutes, 1380);
  assert.equal(mobile.quality, 'phone');
  assert.equal(mobile.useBundle, true);
  assert.equal(mobile.showSteppedRoofs, false);
});

test('resolveRendererBackend selects WebGPU when available and falls back to WebGL2 automatically', () => {
  assert.deepEqual(
    resolveRendererBackend('webgpu', { hasWebGPUAdapter: true, hasWebGL2: true }),
    { mode: 'webgpu', fellBack: false, reason: null },
  );

  const fb = resolveRendererBackend('webgpu', { hasWebGPUAdapter: false, hasWebGL2: true });
  assert.equal(fb.mode, 'webgl');
  assert.equal(fb.fellBack, true);
  assert.ok(fb.reason && fb.reason.includes('WebGL2'));

  assert.deepEqual(
    resolveRendererBackend('webgpu-webgl', { hasWebGPUAdapter: true, hasWebGL2: true }),
    { mode: 'webgpu-webgl', fellBack: false, reason: null },
  );

  assert.throws(() => resolveRendererBackend('webgpu', { hasWebGPUAdapter: false, hasWebGL2: false }));
});

test('computeSpikeCameraPose produces continuous bird-tour flight without position or heading jumps', () => {
  const flatGround = () => 42;
  const home = computeSpikeCameraPose('shogunzuka', flatGround);
  assert.equal(home.fovDeg, 40);
  assert.equal(home.near, 20);

  const low = computeSpikeCameraPose('bird-low', flatGround);
  const high = computeSpikeCameraPose('bird-high', flatGround);
  assert.ok(high.eye.y > low.eye.y + 300, 'high bird view must sit well above low bird view');

  let prev = computeSpikeCameraPose('bird-tour', flatGround, 0);
  for (let t = 0.05; t <= 24.0; t += 0.05) {
    const cur = computeSpikeCameraPose('bird-tour', flatGround, t);
    const stepDist = Math.hypot(cur.eye.x - prev.eye.x, cur.eye.y - prev.eye.y, cur.eye.z - prev.eye.z);
    assert.ok(stepDist > 0.5 && stepDist < 30, `expected smooth flight step, got ${stepDist} m`);
    prev = cur;
  }
});

test('summarizeFrameSamples computes accurate FPS, percentiles, CPU/GPU timings, and null GPU fallback', () => {
  const summary = summarizeFrameSamples({
    frameDeltasMs: [16.5, 16.7, 16.6, 16.8, 33.2],
    cpuSubmitMs: [1.2, 1.4, 1.1, 1.3, 2.0],
    gpuFrameMs: [6.0, 6.2, 6.4, 6.1, 7.3],
    totalDurationMs: 100,
    callsPerFrame: 214.4,
    trisPerFrame: 2410987.6,
  });
  assert.equal(summary.frames, 5);
  assert.equal(summary.fps, 50);
  assert.equal(summary.p50Ms, 16.7);
  assert.equal(summary.worstMs, 33.2);
  assert.equal(summary.cpuP50Ms, 1.3);
  assert.equal(summary.gpuP50Ms, 6.2);
  assert.equal(summary.calls, 214);
  assert.equal(summary.tris, 2410988);

  const noGpu = summarizeFrameSamples({
    frameDeltasMs: [20, 20],
    cpuSubmitMs: [2, 2],
    gpuFrameMs: [],
    totalDurationMs: 40,
    callsPerFrame: 100,
    trisPerFrame: 500000,
  });
  assert.equal(noGpu.gpuMeanMs, null);
  assert.equal(noGpu.gpuP50Ms, null);
});
