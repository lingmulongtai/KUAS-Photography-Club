import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

function loadExports(entry, names) {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { ${names.join(', ')} } from '${entry}';`,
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
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

test('updateNeighborhoodMask returns false when mask contents are unchanged and true only on diffs', () => {
  const { updateNeighborhoodMask } = loadExports('./src/scripts/hero/regional-neighborhoods.ts', [
    'updateNeighborhoodMask',
  ]);
  const buf = new Uint8Array(256);
  const empty = new Set();
  assert.equal(updateNeighborhoodMask(buf, 10, 20, empty), false, 'all-zero initial mask does not re-upload');

  const nearA = new Set(['16/160/320', '16/163/322']);
  assert.equal(updateNeighborhoodMask(buf, 10, 20, nearA), true, 'new near tiles flip bytes to 255');
  assert.equal(buf[0], 255);
  assert.equal(buf[2 * 16 + 3], 255);
  assert.equal(updateNeighborhoodMask(buf, 10, 20, nearA), false, 'identical near set skips redundant upload');

  const nearB = new Set(['16/160/320']);
  assert.equal(updateNeighborhoodMask(buf, 10, 20, nearB), true, 'removed near tile clears byte back to 0');
  assert.equal(buf[2 * 16 + 3], 0);
  assert.equal(updateNeighborhoodMask(buf, 10, 20, nearB), false);
});

test('selectRegionalPhotoSchedule throttles sheet rebuilds during bird flight and keeps prefetch immediate', () => {
  const { selectRegionalPhotoSchedule } = loadExports('./src/scripts/hero/regional-photo.ts', [
    'selectRegionalPhotoSchedule',
  ]);

  assert.deepEqual(selectRegionalPhotoSchedule({ prefetch: true, birdFlying: true, altitudeM: 400 }), {
    debounceSec: 0.12,
    minIntervalSec: 0,
    skipClose: false,
  });

  const lowBird = selectRegionalPhotoSchedule({ birdFlying: true, altitudeM: 120 });
  assert.ok(lowBird.debounceSec >= 0.5);
  assert.ok(lowBird.minIntervalSec >= 1.5);
  assert.equal(lowBird.skipClose, false, 'low-altitude bird flight keeps close sheets');

  const highBird = selectRegionalPhotoSchedule({ birdFlying: true, altitudeM: 260 });
  assert.equal(highBird.skipClose, true, 'high-altitude bird flight avoids close-sheet churn');

  const approach = selectRegionalPhotoSchedule({ birdFlying: true, approach: true, altitudeM: 260 });
  assert.equal(approach.skipClose, false, 'airliner runway approach keeps close-up orthophotos active');
  assert.ok(approach.debounceSec <= 0.25 && approach.minIntervalSec <= 1.0);

  const fastPan = selectRegionalPhotoSchedule({ birdFlying: false, speedMps: 40, altitudeM: 100 });
  assert.ok(fastPan.debounceSec > 0.12);
  assert.ok(fastPan.minIntervalSec > 0);
  assert.equal(fastPan.skipClose, false);

  const walk = selectRegionalPhotoSchedule({ birdFlying: false, speedMps: 5, altitudeM: 40 });
  assert.deepEqual(walk, { debounceSec: 0.12, minIntervalSec: 0, skipClose: false });
});

test('uploadPhoto uses 512x512 default slices, dynamic flight sizing, and renderer-wide slice pacing', async () => {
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
  const prevBitmap = globalThis.ImageBitmap;
  const prevRaf = globalThis.requestAnimationFrame;
  let rafCount = 0;
  globalThis.ImageBitmap = FakeImageBitmap;
  globalThis.requestAnimationFrame = (cb) => {
    rafCount++;
    setTimeout(() => cb(performance.now()), 5);
    return rafCount;
  };
  try {
    const { uploadPhoto } = loadExports('./src/scripts/hero/upload-photo.ts', ['uploadPhoto']);
    const slices = [];
    const renderer = {
      initTexture() {},
      copyTextureToTexture(_src, _dst, region) {
        slices.push({ rows: region.max.y - region.min.y, t: performance.now() });
      },
    };
    const tex = new THREE.Texture(new FakeImageBitmap(1024, 1024));
    tex.flipY = false;
    await uploadPhoto(renderer, tex, () => true, { paceFrames: 2 });
    assert.equal(slices.length, 4, '1024x1024 uploads in 4 slices of 512x512 px');
    assert.equal(rafCount, 8, 'paceFrames=2 yields 2 frames per slice');

    // Concurrent uploads on the same renderer share the global minSliceIntervalMs gate
    const renderer2 = {
      initTexture() {},
      copyTextureToTexture(_src, _dst, region) {
        times.push({ rows: region.max.y - region.min.y, t: performance.now() });
      },
    };
    const times = [];
    let flying = false;
    const texA = new THREE.Texture(new FakeImageBitmap(1024, 512));
    const texB = new THREE.Texture(new FakeImageBitmap(1024, 512));
    texA.flipY = false;
    texB.flipY = false;
    const opts = {
      paceFrames: () => (flying ? 2 : 1),
      minSliceIntervalMs: () => (flying ? 30 : 0),
      slicePixels: () => (flying ? 512 * 256 : 512 * 512),
    };
    flying = true;
    await Promise.all([
      uploadPhoto(renderer2, texA, () => true, opts),
      uploadPhoto(renderer2, texB, () => true, opts),
    ]);
    // Each 1024x512 texture at 512*256 slicePixels = 4 slices (128 rows each) => 8 slices total
    assert.equal(times.length, 8);
    assert.ok(times.every((s) => s.rows === 128), 'dynamic flight slicePixels caps slice height to 128 rows');
    for (let i = 1; i < times.length; i++) {
      assert.ok(
        times[i].t - times[i - 1].t >= 25,
        `shared renderer gate spaces concurrent slices (${(times[i].t - times[i - 1].t).toFixed(1)} ms)`,
      );
    }
  } finally {
    if (prevBitmap === undefined) delete globalThis.ImageBitmap;
    else globalThis.ImageBitmap = prevBitmap;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
});
