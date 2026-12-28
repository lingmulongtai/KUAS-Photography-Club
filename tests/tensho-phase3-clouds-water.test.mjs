import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createEnv } from '../src/scripts/hero/env.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';
import {
  WATER_SKIM_MAX_AGL_M,
  WATER_WAKE_GLSL,
  WATER_WAKE_LIFETIME_SEC,
  WATER_WAKE_POINTS,
  createWaterWakeTracker,
} from '../src/scripts/hero/water-wake.ts';

test('cloud-sea above lighting and breakthrough immersion are wired in clouds-v2, fuji sea-of-clouds, and post veil', () => {
  const v2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(v2Fs, /float aboveSea = smoothstep\(/);
  assert.match(v2Fs, /float sunlitCrest =/);
  assert.match(v2Fs, /float silverRim =/);
  assert.match(v2Fs, /float inSlab =/);
  // No reversed smoothstep(edge0 > edge1) in GLSL ES 3.00
  assert.doesNotMatch(v2Fs, /smoothstep\(\s*\.06\s*,\s*-\.10/);
  assert.doesNotMatch(v2Fs, /smoothstep\(\s*\.76\s*,\s*\.06/);

  const fujiSrc = fs.readFileSync(path.resolve('src/scripts/hero/fuji-sea-of-clouds.ts'), 'utf8');
  assert.match(fujiSrc, /float ridgePuff =/);
  assert.match(fujiSrc, /float hollow =/);

  const postSrc = fs.readFileSync(path.resolve('src/scripts/hero/post.ts'), 'utf8');
  assert.match(postSrc, /float coreSun =/);
});

test('water-wake tracker stamps knots when skimming low over water, compensates origin shift, ages out cleanly, and resets to zero cost', () => {
  const env = createEnv();
  assert.equal(env.uWaterWakeActive.value, 0);
  assert.equal(env.uWaterWake.value.length, WATER_WAKE_POINTS);

  const tracker = createWaterWakeTracker(env);

  // Flying high above water -> stays completely inactive (zero fragment shader work)
  assert.equal(tracker.update(0, 0, 120, 0, 45, true, 0.016), 0);
  assert.equal(env.uWaterWakeActive.value, 0);

  // Flying low over land -> stays inactive
  assert.equal(tracker.update(0, 0, 8, 0, 45, false, 0.016), 0);
  assert.equal(env.uWaterWakeActive.value, 0);

  // Skimming 6 m AGL over Tokyo Bay at 38 m/s -> activates wake and stamps knots every >= 5.5 m
  const s1 = tracker.update(10, 20, 6, 0, 38, true, 0.016);
  assert.ok(s1 > 0.3 && s1 <= 1.0, `expected strong skim strength, got ${s1}`);
  assert.equal(env.uWaterWakeActive.value, 1);
  assert.equal(env.uWaterWake.value[0].x, 10);
  assert.equal(env.uWaterWake.value[0].y, 20);
  assert.equal(env.uWaterWake.value[0].z, 0);

  // Advance 12 m with a floating-origin rebase of (+500, -300): old knot shifts cleanly
  tracker.update(22 - 500, 20 + 300, 6, 0, 38, true, 0.25, 500, -300);
  assert.equal(env.uWaterWake.value[0].x, 10 - 500);
  assert.equal(env.uWaterWake.value[0].y, 20 + 300);
  assert.ok(env.uWaterWake.value[1].w > 0.3);

  // Canonical world-space coordinates outside Kansai (Tokyo Bay ox=360448, sx=0.9917) project accurately via syncRenderOrigin()
  tracker.reset();
  const tokyoWx = 365000;
  const tokyoWz = -71200;
  tracker.update(tokyoWx, tokyoWz, 5, 0, 42, true, 0.016);
  tracker.syncRenderOrigin({ ox: 360448, oz: -73728, sx: 0.9917, sy: 0.9917 });
  assert.ok(Math.abs(env.uWaterSkim.value.x - (tokyoWx - 360448) * 0.9917) < 1e-3);
  assert.ok(Math.abs(env.uWaterSkim.value.y - (tokyoWz - -73728) * 0.9917) < 1e-3);
  assert.ok(Math.abs(env.uWaterWake.value[0].x - (tokyoWx - 360448) * 0.9917) < 1e-3);

  // NaN agl never poisons uWaterSkim.z
  tracker.update(tokyoWx, tokyoWz, NaN, 0, 42, true, 0.016);
  assert.ok(Number.isFinite(env.uWaterSkim.value.z));

  // Climb above WATER_SKIM_MAX_AGL_M and let knots expire past WATER_WAKE_LIFETIME_SEC
  for (let i = 0; i < 20; i++) {
    tracker.update(100, 100, WATER_SKIM_MAX_AGL_M + 20, 0, 40, true, 0.25);
  }
  assert.equal(env.uWaterWakeActive.value, 0, 'wake must deactivate cleanly after lifetime expires');
  assert.ok(WATER_WAKE_LIFETIME_SEC > 2);

  // Explicit reset clears immediately
  tracker.update(0, 0, 5, 0, 30, true, 0.016);
  assert.equal(env.uWaterWakeActive.value, 1);
  tracker.reset();
  assert.equal(env.uWaterWakeActive.value, 0);
});

test('WATER_WAKE_GLSL and sunrise glitter path are integrated cleanly into water.ts, nationwide-ground.ts, and nationwide-city.ts', () => {
  assert.match(WATER_WAKE_GLSL, /if \(uWaterWakeActive < 0\.005\) return vec3\(0\.0\);/);
  assert.doesNotMatch(WATER_WAKE_GLSL, /\bdiscard\b/);
  // Must use explicit squares instead of pow(negative, 2.0) to avoid GLSL ES 3.00 NaN bloom corruption
  assert.doesNotMatch(WATER_WAKE_GLSL, /pow\(/);

  // Early-Z purity preserved in nationwide ground & no reversed smoothstep
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /smoothstep\(\s*0\.36\s*,\s*0\.03/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /evalWaterWake\(wp\.xz, uTime\)/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /evalWaterWake\(wp\.xz, uTime\)/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /float glitterCol =/);

  const waterSrc = fs.readFileSync(path.resolve('src/scripts/hero/water.ts'), 'utf8');
  assert.match(waterSrc, /evalWaterWake\(q, uTime\)/);
  assert.match(waterSrc, /float glitterPath =/);
  assert.doesNotMatch(waterSrc, /smoothstep\(\s*\.34\s*,\s*\.03/);

  const regionalSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  assert.match(regionalSrc, /WATER_WAKE_GLSL/);
  assert.match(regionalSrc, /evalWaterWake\(q,uTime\)/);

  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(nwCitySrc, /evalWaterWake\(vWorld\.xz, uTime\)/);
});
