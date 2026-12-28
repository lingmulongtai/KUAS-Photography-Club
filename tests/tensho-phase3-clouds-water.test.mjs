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

  // Early-Z purity preserved in nationwide ground
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /evalWaterWake\(wp\.xz, uTime\)/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /evalWaterWake\(wp\.xz, uTime\)/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /float glitterCol =/);

  const waterSrc = fs.readFileSync(path.resolve('src/scripts/hero/water.ts'), 'utf8');
  assert.match(waterSrc, /evalWaterWake\(q, uTime\)/);
  assert.match(waterSrc, /float glitterPath =/);

  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(nwCitySrc, /evalWaterWake\(vWorld\.xz, uTime\)/);
});
