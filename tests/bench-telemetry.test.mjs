import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import {
  bytesToMB,
  computePercentiles,
  estimateCompressedMipBytes,
  estimateGeometryBytes,
  estimateObjectGpuBytes,
  estimateTextureBytes,
  evaluateRoundTripGrowth,
  readJsHeapUsedMB,
} from '../src/scripts/hero/gpu-budget.ts';
import { releaseGeometryOnUpload } from '../src/scripts/hero/geometry-memory.ts';
import { releaseCompressedMipmapsOnUpload } from '../src/scripts/hero/ktx2-textures.ts';
import { createFrameMeter } from '../src/scripts/hero/frame-meter.ts';
import { createFrameRecording } from '../src/scripts/hero/frame-recording.ts';
import {
  LOOPING_ROUTES,
  ROUND_TRIP_WAYPOINTS,
  createBenchCollector,
  evaluateLapGrowth,
  parseBenchArgs,
  summarizeDualWindow,
} from '../tools/perf/bench.mjs';

const BENCH_PATH = fileURLToPath(new URL('../tools/perf/bench.mjs', import.meta.url));

test('estimateGeometryBytes deduplicates shared ArrayBuffers across geometries, interleaved attributes, and instancing', () => {
  const sharedPosBuffer = new ArrayBuffer(12 * 4); // 48 bytes
  const sharedPos = new THREE.BufferAttribute(new Float32Array(sharedPosBuffer), 3);
  const sharedIdx = new THREE.BufferAttribute(new Uint16Array(6), 1); // 12 bytes
  const instanceAttr = new THREE.InstancedBufferAttribute(new Float32Array(16), 4); // 64 bytes

  const geoA = new THREE.InstancedBufferGeometry();
  geoA.setAttribute('position', sharedPos);
  geoA.setAttribute('iOffset', instanceAttr);
  geoA.setIndex(sharedIdx);

  const geoB = new THREE.BufferGeometry();
  geoB.setAttribute('position', sharedPos); // same backing ArrayBuffer
  geoB.setIndex(sharedIdx); // same index ArrayBuffer
  const uniqueNormal = new THREE.BufferAttribute(new Float32Array(12), 3); // 48 bytes
  geoB.setAttribute('normal', uniqueNormal);

  const seen = new Set();
  const bytesA = estimateGeometryBytes(geoA, seen);
  const bytesB = estimateGeometryBytes(geoB, seen);
  assert.equal(bytesA, 48 + 12 + 64);
  assert.equal(bytesB, 48, 'shared position + index ArrayBuffers must not be double-counted');

  // InterleavedBuffer shared by two attributes inside one geometry is counted once.
  const interleaved = new THREE.InterleavedBuffer(new Float32Array(4 * 6), 6); // 96 bytes
  const geoInterleaved = new THREE.BufferGeometry();
  geoInterleaved.setAttribute('position', new THREE.InterleavedBufferAttribute(interleaved, 3, 0));
  geoInterleaved.setAttribute('normal', new THREE.InterleavedBufferAttribute(interleaved, 3, 3));
  assert.equal(estimateGeometryBytes(geoInterleaved), 96);

  geoA.dispose();
  geoB.dispose();
  geoInterleaved.dispose();
});

test('estimateGeometryBytes preserves GPU footprint estimate after releaseGeometryOnUpload frees CPU TypedArrays', () => {
  const geo = new THREE.BufferGeometry();
  // >= 4096 bytes so releaseAttributeOnUpload activates.
  const positions = new Float32Array(1500 * 3); // 18,000 bytes
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const before = estimateGeometryBytes(geo);
  assert.equal(before, 18000);

  releaseGeometryOnUpload(geo);
  const posAttr = geo.getAttribute('position');
  posAttr.onUploadCallback?.();
  assert.equal(posAttr.array.byteLength, 0, 'CPU TypedArray should be replaced with zero-length sentinel');

  const after = estimateGeometryBytes(geo);
  assert.equal(after, 18000, 'GPU VBO estimate remains intact using count * itemSize * BYTES_PER_ELEMENT');
  geo.dispose();
});

test('estimateTextureBytes accounts for compressed mipmaps (populated and post-upload released) and uncompressed textures', () => {
  // 1) CompressedTexture with populated mip arrays sums exact mip.data.byteLength.
  const astcMip0 = { data: new Uint8Array(256), width: 16, height: 16 }; // 4x4 blocks * 16B = 256
  const astcMip1 = { data: new Uint8Array(64), width: 8, height: 8 };   // 2x2 blocks * 16B = 64
  const astcMip2 = { data: new Uint8Array(16), width: 4, height: 4 };   // 1x1 block  * 16B = 16
  const astcTex = new THREE.CompressedTexture(
    [astcMip0, astcMip1, astcMip2],
    16,
    16,
    THREE.RGBA_ASTC_4x4_Format,
  );
  assert.equal(estimateTextureBytes(astcTex), 256 + 64 + 16);

  // 2) After releaseCompressedMipmapsOnUpload clears CPU mip.data, GPU block estimate matches!
  releaseCompressedMipmapsOnUpload(astcTex);
  astcTex.source.dataReady = true;
  astcTex.onUpdate?.(astcTex);
  assert.equal(astcTex.mipmaps[0].data.byteLength, 0);
  assert.equal(estimateTextureBytes(astcTex), 256 + 64 + 16);

  // 3) ETC2 RGB (4x4 block = 8 bytes) with released CPU mips.
  const etc2Tex = new THREE.CompressedTexture(
    [
      { data: new Uint8Array(0), width: 16, height: 16 }, // 16 blocks * 8B = 128
      { data: new Uint8Array(0), width: 8, height: 8 },   // 4 blocks  * 8B = 32
      { data: new Uint8Array(0), width: 4, height: 4 },   // 1 block   * 8B = 8
    ],
    16,
    16,
    THREE.RGB_ETC2_Format,
  );
  assert.equal(estimateTextureBytes(etc2Tex), 128 + 32 + 8);
  assert.equal(estimateCompressedMipBytes(16, 16, THREE.RGBA_BPTC_Format), 256);
  assert.equal(estimateCompressedMipBytes(16, 16, THREE.RGB_S3TC_DXT1_Format), 128);

  // 4) Uncompressed RGBA8 without mipmaps vs with mipmaps + seenTextures deduplication.
  const rawRgba = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64, THREE.RGBAFormat);
  rawRgba.generateMipmaps = false;
  assert.equal(estimateTextureBytes(rawRgba), 64 * 64 * 4);

  const mipRed = new THREE.DataTexture(new Uint8Array(64 * 64), 64, 64, THREE.RedFormat);
  mipRed.generateMipmaps = true;
  assert.equal(estimateTextureBytes(mipRed), Math.round(64 * 64 * 1 * (4 / 3)));

  const halfFloatRg = new THREE.DataTexture(
    new Uint16Array(32 * 32 * 2),
    32,
    32,
    THREE.RGFormat,
    THREE.HalfFloatType,
  );
  halfFloatRg.generateMipmaps = false;
  assert.equal(estimateTextureBytes(halfFloatRg), 32 * 32 * 4);

  const seenTex = new Set();
  assert.equal(estimateTextureBytes(rawRgba, seenTex), 16384);
  assert.equal(estimateTextureBytes(rawRgba, seenTex), 0, 'duplicate texture must not be double-counted');

  // 5) estimateObjectGpuBytes deduplicates shared geometry & texture across sibling meshes.
  const group = new THREE.Group();
  const sharedGeo = new THREE.BoxGeometry(1, 1, 1);
  const sharedMat = new THREE.MeshBasicMaterial({ map: rawRgba });
  const m1 = new THREE.Mesh(sharedGeo, sharedMat);
  const m2 = new THREE.Mesh(sharedGeo, sharedMat);
  group.add(m1, m2);
  const summary = estimateObjectGpuBytes(group);
  assert.equal(summary.meshCount, 2);
  assert.equal(summary.textureCount, 1);
  assert.equal(summary.geometryBytes, estimateGeometryBytes(sharedGeo));
  assert.equal(summary.textureBytes, 16384);
  assert.equal(summary.totalBytes, summary.geometryBytes + summary.textureBytes);

  astcTex.dispose();
  etc2Tex.dispose();
  rawRgba.dispose();
  mipRed.dispose();
  halfFloatRg.dispose();
  sharedGeo.dispose();
  sharedMat.dispose();
});

test('computePercentiles returns exact p50/p95/p99/hitch counts and strictly null on empty input', () => {
  assert.deepEqual(computePercentiles([]), {
    count: 0,
    avgFps: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    over33ms: 0,
    over50ms: 0,
    over100ms: 0,
    over250ms: 0,
  });

  // 100 intervals: 1..100 ms except #99 = 120 ms, #100 = 300 ms
  const intervals = [];
  for (let i = 1; i <= 98; i++) intervals.push(i <= 90 ? 16 : 40);
  intervals.push(120, 300);

  const stats = computePercentiles(intervals);
  assert.equal(stats.count, 100);
  assert.equal(stats.p50Ms, 16);
  assert.equal(stats.p95Ms, 40);
  assert.equal(stats.p99Ms, 120);
  assert.equal(stats.maxMs, 300);
  assert.equal(stats.over33ms, 10);
  assert.equal(stats.over50ms, 2);
  assert.equal(stats.over100ms, 2);
  assert.equal(stats.over250ms, 1);
  const expectedSum = 90 * 16 + 8 * 40 + 120 + 300;
  assert.ok(Math.abs(stats.avgFps - (100 * 1000) / expectedSum) < 1e-9);

  // readJsHeapUsedMB returns null when performance.memory is missing.
  assert.equal(readJsHeapUsedMB({}), null);
  assert.equal(readJsHeapUsedMB(null), null);
  assert.equal(readJsHeapUsedMB({ memory: { usedJSHeapSize: 1048576 * 128 } }), 128);
  assert.equal(bytesToMB(1048576 * 64), 64);
});

test('evaluateRoundTripGrowth checks lap-2 to lap-5 growth against <=10% target and detects monotonic leaks', () => {
  // Stable residency within 10% (lap 1 warmup ignored in favor of lap 2 baseline)
  const stable = evaluateRoundTripGrowth([
    { lap: 1, estimatedGpuTotalMB: 120, jsHeapUsedMB: 90 },
    { lap: 2, estimatedGpuTotalMB: 200, jsHeapUsedMB: 150 },
    { lap: 3, estimatedGpuTotalMB: 208, jsHeapUsedMB: 154 },
    { lap: 4, estimatedGpuTotalMB: 204, jsHeapUsedMB: 151 },
    { lap: 5, estimatedGpuTotalMB: 214, jsHeapUsedMB: 156 },
  ]);
  assert.equal(stable.baselineLap, 2);
  assert.equal(stable.finalLap, 5);
  assert.equal(stable.gpuDeltaMB, 14);
  assert.equal(stable.gpuGrowthPercent, 7);
  assert.equal(stable.withinTarget, true);
  assert.equal(stable.monotonicGpuGrowth, false);
  assert.equal(stable.jsHeapGrowthPercent, 4);

  // Monotonic leak exceeding 10%
  const leaking = evaluateRoundTripGrowth([
    { lap: 1, estimatedGpuTotalMB: 150, jsHeapUsedMB: null },
    { lap: 2, estimatedGpuTotalMB: 200, jsHeapUsedMB: null },
    { lap: 3, estimatedGpuTotalMB: 215, jsHeapUsedMB: null },
    { lap: 4, estimatedGpuTotalMB: 230, jsHeapUsedMB: null },
    { lap: 5, estimatedGpuTotalMB: 245, jsHeapUsedMB: null },
  ]);
  assert.equal(leaking.baselineLap, 2);
  assert.equal(leaking.finalLap, 5);
  assert.equal(leaking.gpuDeltaMB, 45);
  assert.equal(leaking.gpuGrowthPercent, 22.5);
  assert.equal(leaking.withinTarget, false);
  assert.equal(leaking.monotonicGpuGrowth, true);
  assert.equal(leaking.jsHeapGrowthPercent, null, 'missing JS heap must remain strictly null');
  assert.equal(leaking.baselineJsHeapMB, null);

  // Insufficient laps (< 2) returns strictly null growth fields.
  const single = evaluateRoundTripGrowth([{ lap: 1, estimatedGpuTotalMB: 100, jsHeapUsedMB: 80 }]);
  assert.equal(single.withinTarget, null);
  assert.equal(single.gpuGrowthRatio, null);
  assert.equal(single.gpuDeltaMB, null);
});

test('createFrameRecording supports multi-segment tagging (entry burst vs steady) while preserving CSV format', () => {
  const meter = createFrameMeter();
  const recording = createFrameRecording(1000);
  const submit = (t) => recording.frame(t, meter.frame(t), 1280, 720);

  // Initial anchor frame (interval === undefined, not recorded)
  submit(1000);

  // Segment 1: bird-entry-1500ms with a startup hitch
  recording.markSegment('bird-entry-1500ms', 1000);
  submit(1120); // 120ms (>100ms)
  submit(1400); // 280ms (>250ms)
  submit(1450); // 50ms

  // Segment 2: paused empty segment with zero submitted frames
  meter.pause();
  recording.markSegment('idle-paused', 1450);

  // Segment 3: bird-steady resumes smoothly at 50 fps (20ms intervals)
  recording.markSegment('bird-steady', 2000);
  submit(2000); // resume anchor (interval === undefined, not pushed as interval)
  for (let i = 1; i <= 10; i++) submit(2000 + i * 20);

  const segments = recording.summarizeSegments();
  assert.equal(segments.length, 3);

  assert.equal(segments[0].name, 'bird-entry-1500ms');
  assert.equal(segments[0].count, 3);
  assert.equal(segments[0].p50Ms, 120);
  assert.equal(segments[0].maxMs, 280);
  assert.equal(segments[0].over100ms, 2);
  assert.equal(segments[0].over250ms, 1);

  assert.equal(segments[1].name, 'idle-paused');
  assert.equal(segments[1].count, 0);
  assert.equal(segments[1].avgFps, null);
  assert.equal(segments[1].p95Ms, null);

  assert.equal(segments[2].name, 'bird-steady');
  assert.equal(segments[2].count, 10);
  assert.equal(segments[2].p50Ms, 20);
  assert.equal(segments[2].p95Ms, 20);
  assert.equal(segments[2].over100ms, 0);
  assert.equal(segments[2].over250ms, 0);

  // Overall summarize() combines all 13 submitted frame intervals
  const overall = recording.summarize();
  assert.equal(overall.count, 13);
  assert.equal(overall.maxMs, 280);
  assert.equal(overall.over100ms, 2);
  assert.equal(overall.over250ms, 1);

  // CSV stays 100% backwards-compatible (exact 9-column header and CRLF rows).
  const lines = recording.csv().trim().split('\r\n');
  assert.equal(lines[0], 'frame,elapsed_ms,active_ms,frame_time_ms,fps_1s,avg_fps,over_33_33_ms,width_px,height_px');
  assert.equal(lines.length, 1 + 13);
});

test('tools/perf/bench.mjs passes syntax check, --help, and CLI argument parsing for all presets & scenarios', () => {
  // Syntax check via node --check
  execFileSync(process.execPath, ['--check', BENCH_PATH], { stdio: 'pipe' });

  // --help exits 0 and prints usage
  const helpOut = execFileSync(process.execPath, [BENCH_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage:\s+node tools\/perf\/bench\.mjs/);
  assert.match(helpOut, /--round-trip=<laps>/);
  assert.match(helpOut, /--routes/);

  // All 6 presets + legacy light/standard aliases parse cleanly
  for (const preset of ['auto', 'lowest', 'low', 'medium', 'high', 'ultra']) {
    const parsed = parseBenchArgs(['http://localhost:4321/', 'phone', `--quality=${preset}`]);
    assert.equal(parsed.opts.quality, preset);
    assert.equal(parsed.opts.normalizedQuality, preset);
  }
  assert.equal(
    parseBenchArgs(['http://localhost:4321/', 'igpu', '--quality=light']).opts.normalizedQuality,
    'lowest',
  );
  assert.equal(
    parseBenchArgs(['http://localhost:4321/', 'igpu', '--quality=standard']).opts.normalizedQuality,
    'medium',
  );
  assert.throws(() => parseBenchArgs(['http://localhost:4321/', 'igpu', '--quality=bogus']), /Invalid --quality/);

  // --suite=full activates airliner, touch, round-trip=5, and routes
  const full = parseBenchArgs(['http://localhost:4321/', 'phone', '--suite=full']);
  assert.equal(full.opts.airliner, true);
  assert.equal(full.opts.touch, true);
  assert.equal(full.opts.roundTripLaps, 5);
  assert.equal(full.opts.routes, true);

  // Individual flags work standalone
  const custom = parseBenchArgs([
    'http://localhost:4321/',
    'rtx',
    '--airliner',
    '--touch',
    '--round-trip=2',
    '--routes',
    '--flight-sec=12',
    '--rest-sec=30',
  ]);
  assert.equal(custom.opts.airliner, true);
  assert.equal(custom.opts.touch, true);
  assert.equal(custom.opts.roundTripLaps, 2);
  assert.equal(custom.opts.routes, true);
  assert.equal(custom.opts.flightSec, 12);
  assert.equal(custom.opts.restSec, 30);

  // Verify required route & round-trip definitions
  assert.deepEqual(ROUND_TRIP_WAYPOINTS, ['shogunzuka', 'tokyoSkytree', 'sapporo', 'naha', 'shogunzuka']);
  assert.deepEqual(
    LOOPING_ROUTES.map((r) => `${r.from}->${r.to}`),
    [
      'nagoyaCastle->centrair',
      'sapporo->newChitose',
      'tokyoSkytree->yokohama',
      'tokyoSkytree->narita',
    ],
  );
});

test('bench collector never fabricates firstFrameMs from readyEventMs and separates rAF vs submitted WebGL frames', () => {
  let clock = 1000;
  const collector = createBenchCollector(() => clock);

  // Only hero:ready fires; hero:first-frame NEVER fires.
  clock = 2450;
  collector.onReady(clock);
  assert.equal(collector.getSnapshot().readyEventMs, 1450);
  assert.equal(
    collector.getSnapshot().firstFrameMs,
    null,
    'firstFrameMs must stay strictly null when hero:first-frame never fired',
  );
  assert.equal(collector.getSnapshot().destinationVisibleMs, null);

  // Window 1 without any frame-submitted hook: rAF ticks at 60Hz, submitted stays strictly null.
  collector.beginWindow('idle-unhooked', 3000);
  for (let i = 0; i < 10; i++) {
    collector.onRafTick(3000 + i * 16.67);
  }
  const rawUnhooked = collector.endWindow(3200);
  const dualUnhooked = summarizeDualWindow(rawUnhooked);
  assert.equal(dualUnhooked.raf.count, 9);
  assert.ok(dualUnhooked.raf.fps > 55);
  assert.equal(dualUnhooked.submitted.hooked, false);
  assert.equal(dualUnhooked.submitted.submittedFrames, null);
  assert.equal(dualUnhooked.submitted.fps, null);
  assert.equal(dualUnhooked.submitted.p95Ms, null);
  assert.equal(dualUnhooked.submitted.over100ms, null);

  // Window 2 with true submitted frames at half the rAF rate + synchronous hook/event deduplication.
  collector.beginWindow('bird-steady', 4000);
  for (let i = 0; i < 12; i++) {
    const t = 4000 + i * 16;
    collector.onRafTick(t);
    if (i % 2 === 0) {
      // Simulate both JS hook AND DOM event firing synchronously on the same frame.
      assert.equal(collector.onFrameSubmitted(t, 'telemetry-hook'), true);
      assert.equal(collector.onFrameSubmitted(t + 0.1, 'event'), false, 'same-frame event must deduplicate');
    }
  }
  const rawHooked = collector.endWindow(4200);
  const dualHooked = summarizeDualWindow(rawHooked);
  assert.equal(dualHooked.raf.count, 11);
  assert.equal(dualHooked.raf.p50Ms, 16);
  assert.equal(dualHooked.submitted.hooked, true);
  assert.equal(dualHooked.submitted.submittedFrames, 6);
  assert.equal(dualHooked.submitted.count, 5);
  assert.equal(dualHooked.submitted.p50Ms, 32);
  assert.ok(dualHooked.submitted.fps < dualHooked.raf.fps);

  // evaluateLapGrowth mirrors evaluateRoundTripGrowth behavior cleanly.
  const lapGrowth = evaluateLapGrowth([
    { lap: 2, estimatedGpuTotalMB: 100, jsHeapUsedMB: 100 },
    { lap: 3, estimatedGpuTotalMB: 104, jsHeapUsedMB: 102 },
    { lap: 4, estimatedGpuTotalMB: 108, jsHeapUsedMB: 104 },
  ]);
  assert.equal(lapGrowth.gpuGrowthPercent, 8);
  assert.equal(lapGrowth.withinTarget, true);
  assert.equal(lapGrowth.monotonicGpuGrowth, true);
});
