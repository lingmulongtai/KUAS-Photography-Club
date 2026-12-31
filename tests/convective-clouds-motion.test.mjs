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

function makeMockRenderer() {
  const originalTarget = { id: 'default' };
  let activeTarget = originalTarget;
  let drawCalls = 0;
  const gl = {
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    checkFramebufferStatus: () => 0x8cd5,
    framebufferTextureLayer() {},
  };
  const renderer = {
    debug: { onShaderError: null, checkShaderErrors: true },
    getContext: () => gl,
    getRenderTarget: () => activeTarget,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    setRenderTarget(target) {
      activeTarget = target;
    },
    render() {
      drawCalls++;
    },
  };
  return { renderer, draws: () => drawCalls };
}

test('uWindDir, uConvectPhase & uAtmoThermo exist only in v2 uniforms, sync cleanly, and keep legacy SHA-256 byte-identical', () => {
  const { createEnv, buildClouds } = loadCloudModules();

  const legacyHi = buildClouds(createEnv(), 777, 1, 'spring', false);
  const legacyLo = buildClouds(createEnv(), 777, 0.5, 'spring', false);
  for (const key of ['uWindDir', 'uConvectPhase', 'uAtmoThermo']) {
    assert.equal(key in legacyHi.uniforms, false, `legacy v2=false must not add ${key} to baseUniforms`);
    assert.equal(key in legacyLo.uniforms, false, `legacy v2=false low detail must not add ${key}`);
  }
  assert.equal(sha256(legacyHi.mesh.material.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_2);
  assert.equal(sha256(legacyLo.mesh.material.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_1);
  // Calling setAtmosphereDynamics on legacy v2=false must remain safe and never inject v2 uniforms
  legacyHi.setAtmosphereDynamics([0, 1], 12.5, [0.2, 1.1, 0.1, 0.6]);
  assert.equal('uConvectPhase' in legacyHi.uniforms, false);
  assert.equal('uAtmoThermo' in legacyHi.uniforms, false);
  legacyHi.dispose();
  legacyLo.dispose();

  const v2 = buildClouds(createEnv(), 777, 1, 'spring', true);
  assert.ok('uWindDir' in v2.uniforms, 'v2 uniforms must expose uWindDir');
  assert.ok('uConvectPhase' in v2.uniforms, 'v2 uniforms must expose uConvectPhase');
  assert.ok('uAtmoThermo' in v2.uniforms, 'v2 uniforms must expose uAtmoThermo');
  assert.equal(v2.uniforms.uConvectPhase.value, 0);
  assert.deepEqual(v2.uniforms.uAtmoThermo.value.toArray(), [0, 1, 0.25, 0.3]);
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

test('setAtmosphereDynamics updates v2/env uniforms without mutating clouds.weather and throttles column rebakes to <= 4 Hz', () => {
  const { createEnv, buildClouds } = loadCloudModules();
  const env = createEnv();
  const clouds = buildClouds(env, 777, 1, 'spring', true);
  clouds.setQualityTier(1); // skip GPU 3D noise slice draws so draw count reflects column bakes only
  const { renderer, draws } = makeMockRenderer();
  const eye = new THREE.Vector3(0, 120, 0);

  const orig = { ...clouds.weather };
  // Initial bake (2 passes: columns + ceilings)
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 2);

  // Uniform-only update without slab
  clouds.setAtmosphereDynamics([-3, 4], 42.5, [0.45, 1.18, 0.15, 0.72]);
  assert.ok(Math.abs(clouds.uniforms.uWindDir.value.x - (-0.6)) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uWindDir.value.y - 0.8) < 1e-6);
  assert.equal(clouds.uniforms.uConvectPhase.value, 42.5);
  assert.deepEqual(
    clouds.uniforms.uAtmoThermo.value.toArray().map((v) => Number(v.toFixed(4))),
    [0.45, 1.18, 0.15, 0.72],
  );
  // Zero windDir falls back cleanly to (1, 0)
  clouds.setAtmosphereDynamics([0, 0], 43.0, [0, 1, 0.25, 0]);
  assert.equal(clouds.uniforms.uWindDir.value.x, 1);
  assert.equal(clouds.uniforms.uWindDir.value.y, 0);

  // Tiny slab delta below thresholds (0.024 cover / 0.032 clear) updates uniforms smoothly WITHOUT rebaking
  clouds.setAtmosphereDynamics([1, 0], 44.0, [0.1, 1.05, 0.2, 0.4], {
    baseOffsetM: -80,
    depthScale: 1.15,
    coverDelta: 0.01,
    clearDelta: -0.01,
    cirrusDelta: 0.12,
    altoDelta: 0.08,
  }, 0.016);
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 2, 'sub-threshold slab deltas must not trigger column rebake');
  assert.equal(clouds.weather.base, orig.base, 'clouds.weather must never be mutated by slab dynamics');
  assert.equal(clouds.weather.cover, orig.cover);
  assert.equal(clouds.weather.clear, orig.clear);

  // First significant slab shift after applyWeather rebakes immediately (even with dt = 0)
  clouds.setAtmosphereDynamics([1, 0], 45.0, [0.5, 1.2, 0.1, 0.6], {
    baseOffsetM: -150,
    depthScale: 1.25,
    coverDelta: 0.08,
    clearDelta: -0.08,
    cirrusDelta: 0.15,
    altoDelta: 0.1,
  }, 0);
  const expBase = Math.max(850, Math.min(2100, orig.base - 150));
  const expTop = Math.min(8500, expBase + Math.max(420, (orig.top - orig.base) * 1.25));
  const expCover = Math.max(0.03, Math.min(0.64, orig.cover + 0.08));
  const expClear = Math.max(0.06, Math.min(0.94, orig.clear - 0.08));
  const expCirrus = orig.style === 5 ? 0 : Math.max(0, Math.min(1, orig.cirrus + 0.15));
  const expAlto = orig.style === 5 ? 0 : Math.max(0, Math.min(1, orig.alto + 0.1));
  assert.ok(Math.abs(clouds.uniforms.uBase.value - expBase) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uTop.value - expTop) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uCover.value - expCover) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uClear.value - expClear) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uCirrus.value - expCirrus) < 1e-6);
  assert.ok(Math.abs(clouds.uniforms.uAlto.value - expAlto) < 1e-6);
  assert.ok(Math.abs(env.uCloudShadowBase.value - expBase) < 1e-6);
  assert.ok(Math.abs(env.uCloudShadowTop.value - expTop) < 1e-6);
  assert.ok(Math.abs(env.uCloudShadowCover.value - expCover) < 1e-6);
  assert.ok(Math.abs(env.uCloudShadowClear.value - expClear) < 1e-6);
  assert.ok(Math.abs(env.uCloudShadowAlto.value - expAlto) < 1e-6);
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 4, 'first significant slab shift after applyWeather should bake once');

  // Rapid slider drag over 0.20s (< 0.25s) must update uniforms smoothly without rebaking
  for (let i = 1; i <= 4; i++) {
    clouds.setAtmosphereDynamics([1, 0], 45.0 + i, [0.5, 1.2, 0.1, 0.6], {
      baseOffsetM: -150,
      depthScale: 1.25,
      coverDelta: 0.08 + i * 0.03,
      clearDelta: -0.08 - i * 0.03,
      cirrusDelta: 0.15,
      altoDelta: 0.1,
    }, 0.05);
    clouds.prepareField(renderer, eye, true);
  }
  assert.equal(draws(), 4, 'column rebakes must be throttled while dynamicBakeAccum < 0.25s');

  // Crossing 0.25s triggers exactly one rebake (<= 4 Hz)
  clouds.setAtmosphereDynamics([1, 0], 50.0, [0.5, 1.2, 0.1, 0.6], {
    baseOffsetM: -150,
    depthScale: 1.25,
    coverDelta: 0.22,
    clearDelta: -0.22,
    cirrusDelta: 0.15,
    altoDelta: 0.1,
  }, 0.05);
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 6, 'crossing 0.25s should trigger exactly one throttled rebake');

  // Snow deck (style === 5) clamps cirrus & alto to 0 even with positive deltas, and applyWeather resets first-bake flag
  const snow = manualCloudWeather('snow', 42, 'winter');
  clouds.setLiveWeather(snow, true);
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 8);
  clouds.setAtmosphereDynamics([1, 0], 51.0, [-0.3, 0.8, 0.5, 0.2], {
    baseOffsetM: -500,
    depthScale: 0.1,
    coverDelta: -0.2,
    clearDelta: 0.2,
    cirrusDelta: 0.8,
    altoDelta: 0.8,
  }, 0);
  assert.equal(clouds.uniforms.uBase.value, 850, 'effBase must clamp at 850 m floor');
  assert.equal(clouds.uniforms.uTop.value, 850 + 420, 'effDepth must clamp at 420 m minimum');
  assert.equal(clouds.uniforms.uCirrus.value, 0, 'style === 5 snow deck keeps effCirrus === 0');
  assert.equal(clouds.uniforms.uAlto.value, 0, 'style === 5 snow deck keeps effAlto === 0');
  clouds.prepareField(renderer, eye, true);
  assert.equal(draws(), 10, 'applyWeather reset allows immediate first dynamic rebake');

  clouds.dispose();
});

test('v2 convective shader uses uConvectPhase & uAtmoThermo, wind-proportional shear, exact integer UV wraps, zero uTime, effTopH lighting, and safe smoothstep', () => {
  const v2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');

  // Uniform declarations & wind direction / speed normalization
  assert.match(v2Fs, /uniform vec2 uWindDir;\s*uniform float uConvectPhase;\s*uniform vec4 uAtmoThermo;/);
  assert.doesNotMatch(v2Fs, /\bcloudWindDir\s*\(/, 'legacy cloudWindDir(windM) must be replaced by uWindDir');
  assert.doesNotMatch(v2Fs, /length\(uWind\s*\/\s*K\)/, 'never derive convective phase from length(uWind / K)');
  assert.match(v2Fs, /vec2 wDir = length\(uWindDir\) > 1e-3 \? normalize\(uWindDir\) : vec2\(1\., 0\.\);/);
  assert.match(v2Fs, /float windNorm = clamp\(uAtmoThermo\.w, 0\., 1\.\);/);

  // Calm, wind-speed-proportional shear matched across cloudCoordV2 and lookupColumnV2
  assert.match(
    v2Fs,
    /float shearSlope = \(isStyle\(4\.\) \? \.20 : isStyle\(3\.\) \? \.18 : isStyle\(5\.\) \? \.05 : \.12\) \* mix\(\.25, 1\.15, windNorm\);/,
  );
  assert.match(v2Fs, /xz -= wDir \* \(\(pos\.y - uBase\) \* \.18 \* mix\(\.25, 1\.15, windNorm\)\);/);

  // Independent uConvectPhase macro rise wrapped at exact 200.0 (integer across all v2 and 0.85 legacy noise scales)
  assert.match(
    v2Fs,
    /float riseRate = isStyle\(4\.\) \? \.34 : isStyle\(3\.\) \? \.30 : isStyle\(5\.\) \? \.08 : isStyle\(2\.\) \? \.14 : \.22;/,
  );
  assert.match(v2Fs, /float macroRiseUV = mod\(uConvectPhase \* invCell \* riseRate \* 2\.6, 200\.0\);/);
  for (const mult of [1.0, 3.2, 3.9, 7.6, 8.8, 1.35, 0.85 * 3.2, 0.85 * 3.9, 0.85 * 7.6, 0.85 * 8.8]) {
    assert.ok(isExactInteger(200.0 * mult), `200.0 * ${mult} must be an exact integer`);
  }

  // Independent uConvectPhase boilPhase wrapped at exact 320.0 (exact integer on v2-gpu and 0.85 legacy fallback, exact 2*pi wave period)
  assert.match(v2Fs, /float boilPhase = mod\(uConvectPhase \* \.036, 320\.0\);/);
  assert.ok(isExactInteger(320.0 * 0.0625));
  assert.ok(isExactInteger(320.0 * 0.0625 * 0.85));
  assert.ok(isExactInteger(320.0 * 0.125 * 0.85));
  assert.ok(isExactInteger((320.0 * 0.39269908169872414) / (2 * Math.PI)));

  // Independent uConvectPhase thermal cell lifecycle clock wrapped at exact 4000.0 (4000 * 0.25 = 1000)
  assert.match(v2Fs, /float lifeClock = mod\(uConvectPhase \* \.0055, 4000\.0\);/);
  assert.ok(isExactInteger(4000.0 * 0.25));
  assert.match(v2Fs, /float rise = smoothstep\(\.06, \.36, ph\);/);
  assert.match(v2Fs, /float fall = 1\. - smoothstep\(\.64, \.96, ph\);/);
  assert.match(v2Fs, /float decay = smoothstep\(\.60, \.88, ph\) \* \(1\. - smoothstep\(\.94, 1\., ph\)\);/);
  assert.match(v2Fs, /float growth = clamp\(max\(primary\.x, secondary\.x \* \.92\) \* \.74 \+ \(primary\.x \+ secondary\.x\) \* \.22, 0\., 1\.\);/);

  // Pressure & humidity driven formation, vertical growth & wispy dissolution + conservative effCol.r <= col.r
  assert.match(v2Fs, /float formBias = clamp\(uAtmoThermo\.x, -1\., 1\.\);/);
  assert.match(v2Fs, /float vertGrowth = clamp\(uAtmoThermo\.y, \.25, 1\.30\);/);
  assert.match(v2Fs, /float evapRate = clamp\(uAtmoThermo\.z, 0\., 1\.\);/);
  assert.match(v2Fs, /bool isSnowDeck = isStyle\(5\.\);/);
  assert.match(v2Fs, /if \(!isSnowDeck && deckFill < \.95\)/);
  assert.match(v2Fs, /float lifeW = \(1\. - deckFill \* \.88\) \* \(isStyle\(2\.\) \? \.28 : tower \? \.26 : \.82\);/);
  assert.match(v2Fs, /float effGrowth = clamp\(cellGrowth \+ formBias \* \.28 \* smoothstep\(\.02, \.38, cellGrowth \+ \.24\), 0\., 1\.\);/);
  assert.match(v2Fs, /float widthLife = smoothstep\(\.04, \.46, effGrowth\);/);
  assert.match(v2Fs, /float topLife = clamp\(smoothstep\(\.16, \.92, effGrowth\) \* vertGrowth, 0\., 1\.\);/);
  assert.match(v2Fs, /effCov = clamp\(effCov \* mix\(1\., mix\(tower \? \.42 : 0\., 1\.16, widthLife\), lifeW\), 0\., 1\.\);/);
  assert.match(v2Fs, /effCol\.r = min\(col\.r, col\.r \* mix\(1\., mix\(\.20, 1\., topLife\), lifeW\)\);/);
  assert.match(v2Fs, /float decayShred = 1\. \+ decayAmt \* \(\.38 \+ \.42 \* evapRate\) \+ evapRate \* \.18;/);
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

test('HIGH_CLOUD_V2_GLSL uses realistic jet-stream upperWind & shearDrift selfShade while legacy HIGH_CLOUD_GLSL stays frozen', () => {
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 upperWind = cirrus \? \(mat2\(\.848, -\.530, \.530, \.848\) \* uWind \* 1\.18\) : \(uWind \* \.88\);/);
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
