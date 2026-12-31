import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

import { CLOUD_STYLES, cloudWeather, manualCloudWeather } from '../src/scripts/hero/cloud-weather.ts';
import { HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from '../src/scripts/hero/high-clouds.ts';

const LEGACY_FRAGMENT_HASH_DETAIL_2 = '469ddea9221e9b228c3339f5d333e8db788fee136dd28d9c2fbed3896dfdb58b';
const LEGACY_FRAGMENT_HASH_DETAIL_1 = 'fecfd1c2d64789abd9611295f3fa2b0149e1c8dafdcff608e5dd917f1bf78a1d';

function loadCloudModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { buildClouds } from './src/scripts/hero/clouds.ts';
      `,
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

function sha256(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

function isExactInteger(value) {
  return Math.abs(value - Math.round(value)) < 1e-9;
}

test('uWindDir exists only in v2 uniforms, syncs normalized wind with zero-wind fallback, and keeps legacy SHA-256 byte-identical', () => {
  const { createEnv, buildClouds } = loadCloudModules();

  const legacyHi = buildClouds(createEnv(), 777, 1, 'spring', false);
  const legacyLo = buildClouds(createEnv(), 777, 0.5, 'spring', false);
  assert.equal('uWindDir' in legacyHi.uniforms, false, 'legacy v2=false must not add uWindDir to baseUniforms');
  assert.equal('uWindDir' in legacyLo.uniforms, false, 'legacy v2=false low detail must not add uWindDir');
  assert.equal(sha256(legacyHi.mesh.material.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_2);
  assert.equal(sha256(legacyLo.mesh.material.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_1);
  legacyHi.dispose();
  legacyLo.dispose();

  const v2 = buildClouds(createEnv(), 777, 1, 'spring', true);
  assert.ok('uWindDir' in v2.uniforms, 'v2 uniforms must expose uWindDir');
  const [wx, wz] = v2.weather.wind;
  const wLen = Math.hypot(wx, wz);
  assert.ok(wLen > 1e-9);
  assert.ok(Math.abs(v2.uniforms.uWindDir.value.x - wx / wLen) < 1e-6);
  assert.ok(Math.abs(v2.uniforms.uWindDir.value.y - wz / wLen) < 1e-6);
  assert.ok(Math.abs(v2.uniforms.uWindDir.value.length() - 1) < 1e-6);

  // Updating weather via setLiveWeather updates uWindDir immediately to normalized wind vector
  const customSouthWest = {
    ...v2.weather,
    wind: [-0.0006, 0.0008],
  };
  v2.setLiveWeather(customSouthWest, true);
  assert.ok(Math.abs(v2.uniforms.uWindDir.value.x - (-0.6)) < 1e-6);
  assert.ok(Math.abs(v2.uniforms.uWindDir.value.y - 0.8) < 1e-6);

  // Zero-speed wind falls back cleanly to (1, 0) without NaN
  v2.setLiveWeather({ ...v2.weather, wind: [0, 0] }, true);
  assert.equal(v2.uniforms.uWindDir.value.x, 1);
  assert.equal(v2.uniforms.uWindDir.value.y, 0);

  v2.dispose();
});

test('v2 convective shader uses signed uWindDir displacement, exact integer UV wraps, zero uTime, effTopH lighting, and safe smoothstep', () => {
  const v2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');

  // uWindDir declaration and removal of windM-derived direction snapping / backward V-kinks
  assert.match(v2Fs, /uniform vec2 uWindDir;/);
  assert.doesNotMatch(v2Fs, /\bcloudWindDir\s*\(/, 'legacy cloudWindDir(windM) must be replaced by uWindDir');
  assert.doesNotMatch(v2Fs, /length\(uWind\s*\/\s*K\)/, 'signed displacement must replace length(uWind / K)');
  assert.match(v2Fs, /vec2 wDir = length\(uWindDir\) > 1e-3 \? normalize\(uWindDir\) : vec2\(1\., 0\.\);/);
  assert.match(v2Fs, /float signedWindM = dot\(uWind \/ K, wDir\);/);

  // Style-gated macro rise wrapped at exact 200.0 (integer across all v2 and 0.85 legacy noise scales)
  assert.match(
    v2Fs,
    /float riseRate = isStyle\(4\.\) \? \.34 : isStyle\(3\.\) \? \.30 : isStyle\(5\.\) \? \.08 : isStyle\(2\.\) \? \.14 : \.22;/,
  );
  assert.match(v2Fs, /float macroRiseUV = mod\(signedWindM \* invCell \* riseRate, 200\.0\);/);
  for (const mult of [1.0, 3.2, 3.9, 7.6, 8.8, 1.35, 0.85 * 3.2, 0.85 * 3.9, 0.85 * 7.6, 0.85 * 8.8]) {
    assert.ok(isExactInteger(200.0 * mult), `200.0 * ${mult} must be an exact integer`);
  }

  // Convective boilPhase wrapped at exact 320.0 (exact integer on v2-gpu and 0.85 legacy fallback, exact 2*pi wave period)
  assert.match(v2Fs, /float boilPhase = mod\(signedWindM \* \.0095, 320\.0\);/);
  assert.ok(isExactInteger(320.0 * 0.0625));
  assert.ok(isExactInteger(320.0 * 0.0625 * 0.85));
  assert.ok(isExactInteger(320.0 * 0.125 * 0.85));
  assert.ok(isExactInteger((320.0 * 0.39269908169872414) / (2 * Math.PI)));

  // Thermal cell lifecycle clock wrapped at exact 4000.0 (4000 * 0.25 = 1000) with balanced cumulus duty cycle
  assert.match(v2Fs, /float lifeClock = mod\(signedWindM \* \.00020, 4000\.0\);/);
  assert.ok(isExactInteger(4000.0 * 0.25));
  assert.match(v2Fs, /float rise = smoothstep\(\.06, \.36, ph\);/);
  assert.match(v2Fs, /float fall = 1\. - smoothstep\(\.64, \.96, ph\);/);
  assert.match(v2Fs, /float decay = smoothstep\(\.60, \.88, ph\) \* \(1\. - smoothstep\(\.94, 1\., ph\)\);/);
  assert.match(v2Fs, /float growth = clamp\(max\(primary\.x, secondary\.x \* \.92\) \* \.74 \+ \(primary\.x \+ secondary\.x\) \* \.22, 0\., 1\.\);/);

  // Stratocumulus damped thermal breathing + concave-width/convex-height cumulus growth (zero cones/spikes/hollow tubes) + organic LCL base
  assert.match(v2Fs, /bool isSnowDeck = isStyle\(5\.\);/);
  assert.match(v2Fs, /if \(!isSnowDeck && deckFill < \.95\)/);
  assert.match(v2Fs, /float lifeW = \(1\. - deckFill \* \.88\) \* \(isStyle\(2\.\) \? \.28 : tower \? \.26 : \.82\);/);
  assert.match(v2Fs, /float widthLife = smoothstep\(\.02, \.45, cellGrowth\);/);
  assert.match(v2Fs, /float topLife = smoothstep\(\.18, \.92, cellGrowth\);/);
  assert.match(v2Fs, /effCol\.r = min\(col\.r, col\.r \* mix\(1\., mix\(\.24, 1\., topLife\), lifeW\)\);/);
  assert.match(v2Fs, /baseLift \+= decayAmt \* \(\(isStyle\(3\.\) \|\| isStyle\(4\.\)\) \? \.06 : \.12\);/);
  assert.match(v2Fs, /float flankTaper = \(isStyle\(3\.\) \|\| isStyle\(4\.\)\) \? mix\(1\.0, \.74, smoothstep\(\.32, \.92, hn\)\) : 1\.0;/);

  // densityV2 outputs effTopH and primary march feeds effTopH into hn for rising baby cumulus crowns
  assert.match(v2Fs, /float densityV2\(vec3 pos, float dist, vec3 col, int detailLevel, out float effTopH\)/);
  assert.match(v2Fs, /float effTopH = colData\.r;\s*float d = densityV2\(pos, sampleDist, colData, 2, effTopH\);/);
  assert.match(v2Fs, /float hn = clamp\(h \/ max\(effTopH, \.08\), 0\., 1\.\);/);

  // Zero uTime anywhere inside convective coordinate, lifecycle, or boil code
  const coordToMain = v2Fs.slice(v2Fs.indexOf('vec3 cloudCoordV2'), v2Fs.indexOf('void main()'));
  assert.doesNotMatch(coordToMain, /\buTime\b/, 'convective motion/lifecycle/boil must never depend on uTime');

  // Zero inverted numeric smoothstep(edge0, edge1, x) bounds across both v2 shaders
  for (const [label, glsl] of [
    ['clouds-v2-shader.ts', v2Fs],
    ['HIGH_CLOUD_V2_GLSL', HIGH_CLOUD_V2_GLSL],
  ]) {
    for (const m of glsl.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
      assert.ok(Number(m[1]) < Number(m[2]), `${label}: inverted smoothstep(${m[1]}, ${m[2]})`);
    }
  }
});

test('HIGH_CLOUD_V2_GLSL locks directional selfShade and w0 morphing to shearDrift while legacy HIGH_CLOUD_GLSL stays frozen', () => {
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 pW0 = p \+ shearDrift \* \.22;/);
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 pShade = p \+ shearDrift \* \.35;\s*float wSun = vnoise\(\(pShade \+ uSunDir\.xz \* \.032\) \* 2\.1 \+ w0 \* \.6\);\s*float wHere = vnoise\(pShade \* 2\.1 \+ w0 \* \.6\);/);
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 pShade = p \+ shearDrift \* \.45;\s*float fSun = vnoise\(\(pShade \+ uSunDir\.xz \* \.022\) \* 3\.4 \+ w0 \* \.5\);\s*float fHere = vnoise\(pShade \* 3\.4 \+ w0 \* \.5\);/);
  assert.doesNotMatch(HIGH_CLOUD_GLSL, /shearDrift/, 'legacy HIGH_CLOUD_GLSL must stay untouched');
  assert.doesNotMatch(HIGH_CLOUD_GLSL, /selfShade/, 'legacy HIGH_CLOUD_GLSL must stay untouched');
});

test('cloud-weather vertical relief & upper cross-shear upgrades keep depth ordering and rain/snow cirrus=0 invariants', () => {
  const clear = manualCloudWeather('clear', 42, 'spring');
  const partly = manualCloudWeather('partly-cloudy', 42, 'spring');
  const cloudy = manualCloudWeather('cloudy', 42, 'spring');
  const rain = manualCloudWeather('rain', 42, 'spring');
  const snow = manualCloudWeather('snow', 42, 'winter');
  const storm = manualCloudWeather('storm', 42, 'summer');

  assert.ok(clear.top - clear.base >= 520 && clear.top - clear.base <= 820);
  assert.ok(partly.top - partly.base >= 720 && partly.top - partly.base <= 1020);
  assert.equal(partly.cirrus, 0.42);
  assert.equal(partly.alto, 0.28);
  assert.ok(cloudy.top - cloudy.base >= 620 && cloudy.top - cloudy.base <= 920);
  assert.equal(cloudy.cirrus, 0.22);
  assert.equal(cloudy.alto, 0.48);
  assert.equal(rain.cirrus, 0);
  assert.equal(snow.cirrus, 0);
  assert.equal(storm.cirrus, 0.45);
  assert.equal(storm.alto, 0.30);

  // Summer tower cirrus probability (0.62) yields both cirrus > 0 and cirrus === 0 across seeds
  const summerTowers = Array.from({ length: 200 }, (_, i) => cloudWeather(i * 7919 + 1, 'summer'))
    .filter((w) => w.style >= 3);
  const cirrusRate = summerTowers.filter((w) => w.cirrus > 0).length / summerTowers.length;
  assert.ok(cirrusRate > 0.45 && cirrusRate < 0.80, `expected summer tower cirrus rate around 0.62, got ${cirrusRate.toFixed(2)}`);
  assert.ok(summerTowers.some((w) => w.cirrus === 0));

  // Stratocumulus max depth stays strictly below congestus min depth
  const springVisits = Array.from({ length: 300 }, (_, i) => cloudWeather(i * 7919 + 1, 'spring'));
  const stratoDepths = springVisits.filter((w) => w.style === CLOUD_STYLES.indexOf('stratocumulus')).map((w) => w.top - w.base);
  const congestusDepths = springVisits.filter((w) => w.style === CLOUD_STYLES.indexOf('congestus')).map((w) => w.top - w.base);
  assert.ok(Math.min(...stratoDepths) >= 580 && Math.max(...stratoDepths) <= 900);
  assert.ok(Math.max(...stratoDepths) < Math.min(...congestusDepths));
});
