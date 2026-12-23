import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameMeter } from '../src/scripts/hero/frame-meter.ts';

test('submitted frame intervals provide a rolling FPS and a time-weighted average', () => {
  const meter = createFrameMeter();
  for (let t = 0; t <= 1000; t += 20) meter.frame(t);
  assert.deepEqual(meter.read(1000), { fps: 50, averageFps: 50, p95Ms: 20, overBudgetPercent: 0 });
  for (let t = 1050; t <= 2000; t += 50) meter.frame(t);
  const result = meter.read(2000);
  assert.equal(result.fps, 20);
  assert.equal(result.averageFps, 35);
  assert.equal(result.p95Ms, 50);
  assert.equal(result.overBudgetPercent, 20 * 100 / 70);
  assert.equal(meter.read(3500).fps, 0);
});

test('hidden time does not become a long frame, while a visible stall does', () => {
  const meter = createFrameMeter();
  meter.frame(0);
  assert.equal(meter.read(0).averageFps, null);
  meter.frame(20);
  meter.pause();
  assert.equal(meter.read(5000).fps, null);
  meter.frame(5000);
  meter.frame(5020);
  assert.equal(meter.read(5020).averageFps, 50);
  meter.frame(5520);
  assert.equal(meter.read(5520).p95Ms, 500);
});

test('getSummary exposes null metrics before intervals exist and tracks hitch buckets without affecting read()', () => {
  const meter = createFrameMeter();
  assert.deepEqual(meter.getSummary(), {
    submittedFrames: 0,
    intervals: 0,
    rollingFps: null,
    averageFps: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    over33ms: 0,
    over50ms: 0,
    over100ms: 0,
    over250ms: 0,
    overBudgetPercent: null,
  });

  // 10 intervals: eight 16ms frames, one 60ms hitch (>50ms), one 300ms stall (>250ms).
  let t = 100;
  meter.frame(t);
  for (let i = 0; i < 8; i++) {
    t += 16;
    meter.frame(t);
  }
  t += 60;
  meter.frame(t);
  t += 300;
  meter.frame(t);

  const summary = meter.getSummary(t);
  assert.equal(summary.submittedFrames, 11);
  assert.equal(summary.intervals, 10);
  assert.equal(summary.p50Ms, 16);
  assert.equal(summary.p95Ms, 300);
  assert.equal(summary.p99Ms, 300);
  assert.equal(summary.maxMs, 300);
  assert.equal(summary.over33ms, 2);
  assert.equal(summary.over50ms, 2);
  assert.equal(summary.over100ms, 1);
  assert.equal(summary.over250ms, 1);
  assert.equal(summary.overBudgetPercent, 20);
  assert.equal(typeof summary.rollingFps, 'number');

  // Existing read() shape stays strictly 4 properties.
  assert.deepEqual(Object.keys(meter.read(t)).sort(), ['averageFps', 'fps', 'overBudgetPercent', 'p95Ms']);
});
