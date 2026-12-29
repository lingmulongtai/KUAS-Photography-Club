import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import {
  DRIFT_MAX_INSTANCES,
  DRIFT_MID_BOX,
  DRIFT_NEAR_BOX,
  DRIFT_ORIGIN_PERIOD_M,
  SEASONAL_DRIFT_FS,
  SEASONAL_DRIFT_VS,
  buildSeasonalDrift,
  computeSeasonalDriftState,
  seasonalDriftCountForTier,
} from '../src/scripts/hero/seasonal-drift.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('seasonalDriftCountForTier scales monotonically, handles fractional tiers safely, and disables cleanly at tier 0', () => {
  assert.equal(seasonalDriftCountForTier(0), 0);
  assert.equal(seasonalDriftCountForTier(-1), 0);
  assert.equal(seasonalDriftCountForTier(NaN), 0);
  assert.equal(seasonalDriftCountForTier(0.4), 0);
  assert.equal(seasonalDriftCountForTier(1.4), seasonalDriftCountForTier(1));
  const t1 = seasonalDriftCountForTier(1);
  const t2 = seasonalDriftCountForTier(2);
  const t3 = seasonalDriftCountForTier(3);
  const t4 = seasonalDriftCountForTier(4);
  assert.ok(t1 > 0 && t1 < t2 && t2 < t3 && t3 < t4 && t4 === DRIFT_MAX_INSTANCES);
});

test('computeSeasonalDriftState switches between spring sakura & autumn momiji, hides in summer/winter/rain/high-alt/reducedMotion, and reuses out', () => {
  const out = { active: false, mode: 0, density: 0, instanceCount: 0 };

  // Spring sakura at campus altitude
  const spring = computeSeasonalDriftState(
    { spring: 1, autumn: 0, snow: 0, rainIntensity: 0, stormIntensity: 0, camAgl: 65, tier: 4, reducedMotion: false },
    out,
  );
  assert.equal(spring, out, 'must reuse caller out object for 0 alloc/frame');
  assert.equal(spring.active, true);
  assert.equal(spring.mode, 0);
  assert.equal(spring.density, 1);
  assert.equal(spring.instanceCount, DRIFT_MAX_INSTANCES);

  // Autumn momiji at temple altitude
  const autumn = computeSeasonalDriftState({
    spring: 0,
    autumn: 0.9,
    snow: 0,
    rainIntensity: 0,
    stormIntensity: 0,
    camAgl: 140,
    tier: 3,
    reducedMotion: false,
  });
  assert.equal(autumn.active, true);
  assert.equal(autumn.mode, 1);
  assert.equal(autumn.density, 1);
  assert.equal(autumn.instanceCount, seasonalDriftCountForTier(3));

  // Summer & Winter hide cleanly (0 draw calls)
  const summer = computeSeasonalDriftState({
    spring: 0,
    autumn: 0,
    snow: 0,
    rainIntensity: 0,
    stormIntensity: 0,
    camAgl: 45,
    tier: 4,
    reducedMotion: false,
  });
  assert.equal(summer.active, false);
  assert.equal(summer.instanceCount, 0);

  const winter = computeSeasonalDriftState({
    spring: 0,
    autumn: 0,
    snow: 1,
    rainIntensity: 0,
    stormIntensity: 0,
    camAgl: 45,
    tier: 4,
    reducedMotion: false,
  });
  assert.equal(winter.active, false);

  // High-altitude flight (airliner cruise) hides cleanly
  const highAlt = computeSeasonalDriftState({
    spring: 1,
    autumn: 0,
    snow: 0,
    rainIntensity: 0,
    stormIntensity: 0,
    camAgl: 900,
    tier: 4,
    reducedMotion: false,
  });
  assert.equal(highAlt.active, false);

  // Heavy rain & storm & reducedMotion & tier 0 all disable cleanly
  assert.equal(
    computeSeasonalDriftState({
      spring: 1,
      autumn: 0,
      snow: 0,
      rainIntensity: 0.8,
      stormIntensity: 0,
      camAgl: 40,
      tier: 4,
      reducedMotion: false,
    }).active,
    false,
  );
  assert.equal(
    computeSeasonalDriftState({
      spring: 1,
      autumn: 0,
      snow: 0,
      rainIntensity: 0,
      stormIntensity: 0.6,
      camAgl: 40,
      tier: 4,
      reducedMotion: false,
    }).active,
    false,
  );
  assert.equal(
    computeSeasonalDriftState({
      spring: 1,
      autumn: 0,
      snow: 0,
      rainIntensity: 0,
      stormIntensity: 0,
      camAgl: 40,
      tier: 4,
      reducedMotion: true,
    }).active,
    false,
  );
  assert.equal(
    computeSeasonalDriftState({
      spring: 1,
      autumn: 0,
      snow: 0,
      rainIntensity: 0,
      stormIntensity: 0,
      camAgl: 40,
      tier: 0,
      reducedMotion: false,
    }).active,
    false,
  );

  assert.equal(
    computeSeasonalDriftState({
      spring: 1,
      autumn: 0,
      snow: 0,
      rainIntensity: 0,
      stormIntensity: 0,
      camAgl: 40,
      tier: 4,
      reducedMotion: false,
      suppressed: true,
    }).active,
    false,
    'enclosed cockpit / pre-warmup suppression must keep drift hidden',
  );

  // Non-finite inputs never produce NaN
  const nanRes = computeSeasonalDriftState({
    spring: NaN,
    autumn: Infinity,
    snow: NaN,
    rainIntensity: NaN,
    stormIntensity: NaN,
    camAgl: NaN,
    tier: NaN,
    reducedMotion: false,
  });
  assert.equal(nanRes.active, false);
  assert.ok(Number.isFinite(nanRes.density));
});

test('buildSeasonalDrift constructs 1-draw-call InstancedBufferGeometry, honors origin period divisibility, and disposes cleanly', () => {
  // Exact divisibility prevents phase pops on nationwide 16,384 m floating-origin rebases
  assert.equal(DRIFT_ORIGIN_PERIOD_M % DRIFT_NEAR_BOX[0], 0);
  assert.equal(DRIFT_ORIGIN_PERIOD_M % DRIFT_MID_BOX[0], 0);

  const env = createEnv();
  const ctrl = buildSeasonalDrift(env, 4);
  assert.equal(ctrl.mesh.visible, false);
  assert.equal(ctrl.state.instanceCount, 0);
  assert.equal(ctrl.mesh.frustumCulled, false);
  assert.equal(ctrl.mesh.geometry.getAttribute('position').count, 11);
  assert.equal(ctrl.mesh.geometry.getAttribute('aLeafPos').count, 11);
  assert.equal(ctrl.mesh.geometry.getAttribute('aSeed').count, DRIFT_MAX_INSTANCES);

  ctrl.update(
    { spring: 1, autumn: 0, snow: 0, rainIntensity: 0, stormIntensity: 0, camAgl: 50, tier: 4, reducedMotion: false },
    42,
    20,
    -14615.4,
    279.4,
  );
  assert.equal(ctrl.mesh.visible, true);
  assert.equal(ctrl.mesh.geometry.instanceCount, DRIFT_MAX_INSTANCES);
  assert.equal(ctrl.uniforms.uDriftMode.value, 0);
  assert.equal(ctrl.uniforms.uNear.value, 20);
  assert.ok(ctrl.uniforms.uDriftOrigin.value.x >= 0 && ctrl.uniforms.uDriftOrigin.value.x < DRIFT_ORIGIN_PERIOD_M);

  ctrl.update(
    { spring: 0, autumn: 0, snow: 0, rainIntensity: 0, stormIntensity: 0, camAgl: 50, tier: 4, reducedMotion: false },
    42,
    20,
    0,
    0,
  );
  assert.equal(ctrl.mesh.visible, false);
  assert.equal(ctrl.mesh.geometry.instanceCount, 0);

  ctrl.dispose();
});

test('Wave J shaders enforce strict WebGL2 ES 3.00 hygiene (zero discard, zero pow, zero dFdx/dFdy, no reversed smoothstep, no secular uTime blowup) and clean scene.ts wiring', () => {
  for (const [name, src] of [
    ['SEASONAL_DRIFT_VS', SEASONAL_DRIFT_VS],
    ['SEASONAL_DRIFT_FS_OWN', SEASONAL_DRIFT_FS.replace(ENV_GLSL, '')],
  ]) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(codeOnly, /\bdiscard\b/, `${name} must never discard pixels (sculpted petal/leaf geometry only)`);
    assert.doesNotMatch(codeOnly, /\bdFd[xy]\s*\(/, `${name} must not call screen derivatives`);
    assert.doesNotMatch(codeOnly, /\bpow\s*\(/, `${name} must avoid negative-base pow() UB`);
    // Verify no inverted numeric smoothstep(hi, lo, x)
    const smooths = codeOnly.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g);
    for (const m of smooths) {
      assert.ok(Number(m[1]) < Number(m[2]), `${name} has inverted smoothstep(${m[1]}, ${m[2]}, ...)`);
    }
  }

  assert.match(SEASONAL_DRIFT_VS, /gl_Position = vec4\(2\.0, 2\.0, 2\.0, 1\.0\);/);
  assert.match(SEASONAL_DRIFT_VS, /uniform float uNear;/);
  assert.match(SEASONAL_DRIFT_VS, /float minNear = max\(uNear \+ 1\.5, 4\.5\);/);
  assert.match(SEASONAL_DRIFT_VS, /float densityKey = fract\(/);
  assert.doesNotMatch(SEASONAL_DRIFT_VS, /breeze[XZ]\s*=.*uTime/, 'mean breeze velocity must stay constant (no secular sin(uTime)*uTime blowup)');
  assert.match(SEASONAL_DRIFT_FS, /applyValleyMist\(applyHaze\(/);

  const sceneSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /buildSeasonalDrift\(env, adaptiveQuality\.tier\)/);
  assert.match(sceneSrc, /computeSeasonalDriftState\(\{/);
  assert.match(sceneSrc, /seasonalDriftWarmed/);
  assert.match(sceneSrc, /\[meteors\.group, snow\.points, seasonalDrift\.mesh, precipitationHost\]/);
  assert.match(sceneSrc, /seasonalDrift\.dispose\(\);/);
  assert.match(sceneSrc, /seasonalDrift\.update\(/);
});
