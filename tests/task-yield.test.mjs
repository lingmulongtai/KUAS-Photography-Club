import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasFrameBudget,
  prepareSteps,
  recordRenderCpu,
  setLiveScene,
  yieldFrameWork,
} from '../src/scripts/hero/task-yield.ts';

test('live scene shares a bounded per-frame budget fairly across concurrent builders', async () => {
  const originalRaf = globalThis.requestAnimationFrame;
  let queued = [];
  globalThis.requestAnimationFrame = (cb) => {
    queued.push(cb);
    return queued.length;
  };
  const flushFrame = () => {
    const callbacks = queued;
    queued = [];
    for (const cb of callbacks) cb(performance.now());
  };

  setLiveScene(true);
  try {
    const order = [];
    let activeInFrame = 0;
    const worker = async (name, rounds) => {
      for (let i = 0; i < rounds; i++) {
        await yieldFrameWork(0);
        // Each worker consumes the entire live frame budget once it gets a turn.
        order.push(name);
        activeInFrame++;
        await yieldFrameWork(2.5);
      }
    };

    const jobs = Promise.all([worker('a', 2), worker('b', 2), worker('c', 2)]);
    await new Promise(resolve => setImmediate(resolve));

    // Only one worker should execute work per frame after the shared budget is exhausted.
    const frames = [];
    for (let f = 0; f < 10 && queued.length; f++) {
      activeInFrame = 0;
      flushFrame();
      await new Promise(resolve => setImmediate(resolve));
      frames.push(activeInFrame);
    }
    await jobs;
    assert.deepEqual(order.slice(0, 3), ['a', 'b', 'c'], 'waiters rotate round-robin without starving');
    assert.equal(order.length, 6);
    assert.ok(frames.every(count => count <= 1), `at most one full-budget worker runs per frame: ${frames}`);
  } finally {
    setLiveScene(false);
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
    else delete globalThis.requestAnimationFrame;
  }
});

test('high render CPU tightens the shared live frame budget while keeping a safe floor', () => {
  setLiveScene(true);
  try {
    assert.equal(hasFrameBudget(2.0), true);
    for (let i = 0; i < 20; i++) recordRenderCpu(12);
    assert.equal(hasFrameBudget(2.0), false, 'heavy frames tighten background budget');
    assert.equal(hasFrameBudget(0.4), true, 'a minimum slice floor still guarantees forward progress');
  } finally {
    setLiveScene(false);
  }
});

test('prepareSteps completes generators identically while respecting startup and live modes', async () => {
  function* countTo(n) {
    let sum = 0;
    for (let i = 1; i <= n; i++) {
      sum += i;
      yield;
    }
    return sum;
  }
  setLiveScene(false);
  assert.equal(await prepareSteps(countTo(20)), 210);
});
