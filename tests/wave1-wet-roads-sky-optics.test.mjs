import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import {
  WET_ROAD_GLSL,
  createWetnessState,
  stepWetnessAndRainbow,
} from '../src/scripts/hero/wet-road-glsl.ts';
import { NATIONWIDE_HIGHWAY_TRAFFIC_GLSL } from '../src/scripts/hero/nationwide-highway-traffic-glsl.ts';
import { SKY_OPTICS_GLSL } from '../src/scripts/hero/sky-optics-glsl.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('stepWetnessAndRainbow models fast wet-up, slow drying, fog damp, and post-rain / sunshower rainbow window', () => {
  const s = createWetnessState();
  assert.deepEqual(s, { wetness: 0, rainIntensity: 0, rainbow: 0 });

  // Active rain wets roads rapidly (~5.5 s tau)
  for (let i = 0; i < 40; i++) {
    stepWetnessAndRainbow(s, 0.78, 7.4e-5, 0.30, 0.88, 0, 0.25, false);
  }
  assert.ok(s.wetness > 0.72, `expected rain to wet roads quickly (>0.72), got ${s.wetness}`);
  assert.ok(s.rainIntensity > 0.72, `expected rain intensity ramp, got ${s.rainIntensity}`);
  // Thick overcast rain suppresses rainbow
  assert.ok(s.rainbow < 0.05, `heavy overcast rain should suppress rainbow, got ${s.rainbow}`);

  // Sun emerges after rain (clear sky, low-to-mid sun ~18 deg -> sin=0.31): roads dry slowly while double rainbow blooms!
  for (let i = 0; i < 24; i++) {
    stepWetnessAndRainbow(s, 0, 3.6e-5, 0.31, 0.22, 0, 0.25, false);
  }
  assert.ok(s.wetness > 0.45 && s.wetness < 0.85, `expected slow drying after 6 s, got ${s.wetness}`);
  assert.ok(s.rainbow > 0.55, `expected strong post-rain double rainbow when sun emerges, got ${s.rainbow}`);

  // High zenith sun (>45 deg, sin=0.78) or night (sunY < 0) fades rainbow cleanly to zero
  stepWetnessAndRainbow(s, 0, 3.6e-5, 0.78, 0.15, 0, 0.25, true);
  assert.equal(s.rainbow, 0, 'rainbow must vanish when sun elevation exceeds ~42 deg');

  // Active sunshower (light rain + broken clouds + low sun) produces rainbow
  stepWetnessAndRainbow(s, 0.35, 5.0e-5, 0.28, 0.42, 0, 0.25, true);
  assert.ok(s.rainbow > 0.4, `expected sunshower rainbow > 0.4, got ${s.rainbow}`);

  // Heavy thunderstorm suppresses rainbow even at low sun
  stepWetnessAndRainbow(s, 1.0, 9.0e-5, 0.28, 0.92, 1.0, 0.25, true);
  assert.equal(s.rainbow, 0, 'thunderstorm must suppress rainbow');

  // Heavy fog gently dampens pavement (~0.22)
  stepWetnessAndRainbow(s, 0, 8.5e-5, 0.20, 0.5, 0, 0.25, true);
  assert.ok(s.wetness > 0.18 && s.wetness <= 0.24, `expected mist damp ~0.22, got ${s.wetness}`);

  // Non-finite inputs never produce NaN
  stepWetnessAndRainbow(s, NaN, Infinity, NaN, NaN, NaN, NaN, true);
  assert.ok(Number.isFinite(s.wetness) && Number.isFinite(s.rainIntensity) && Number.isFinite(s.rainbow));
});

test('Wave 1 GLSL shaders obey strict WebGL2 ES 3.00 hygiene (zero dFdx/dFdy, discard, pow) and keep ENV_GLSL untouched', () => {
  // ENV_GLSL must stay untouched so legacy clouds.ts SHA-256 lock never drifts
  assert.doesNotMatch(ENV_GLSL, /uWetness|uRainIntensity|uRainbow/, 'ENV_GLSL must remain untouched for legacy cloud hash lock');
  const env = createEnv();
  assert.equal(env.uWetness.value, 0);
  assert.equal(env.uRainIntensity.value, 0);
  assert.equal(env.uRainbow.value, 0);

  for (const [name, src] of [
    ['WET_ROAD_GLSL', WET_ROAD_GLSL],
    ['NATIONWIDE_HIGHWAY_TRAFFIC_GLSL', NATIONWIDE_HIGHWAY_TRAFFIC_GLSL],
    ['SKY_OPTICS_GLSL', SKY_OPTICS_GLSL],
  ]) {
    assert.doesNotMatch(src, /\bdFd[xy]\s*\(/, `${name} must not call dFdx/dFdy inside non-uniform helper branches`);
    assert.doesNotMatch(src, /\bdiscard\b/, `${name} must never discard pixels`);
    assert.doesNotMatch(src, /\bpow\s*\(/, `${name} must avoid negative-base pow() UB`);
  }

  // Wet road shader has dry-day early-out & snow suppression
  assert.match(WET_ROAD_GLSL, /if \(wet <= 0\.004\) return litCol;/);
  assert.match(WET_ROAD_GLSL, /1\.0 - smoothstep\(0\.18, 0\.72, uSnow\)/);
  assert.match(WET_ROAD_GLSL, /vec2 rainRippleGrad\(/);

  // Nationwide highway traffic obeys Japanese left-hand traffic (+across = -along, -across = +along) & Nyquist blur
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /float signedAlong = side < 0\.0 \? along : -along;/);
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /float blurY = smoothstep\(2\.2, 11\.0, fwRib\.y\);/);
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /if \(halfW < 3\.8 \|\| camDist > 7600\.0\) return vec3\(0\.0\);/);

  // Sky optics has cosine early-outs for 22 deg halo & 42/51 deg double rainbow + Alexander dark band
  assert.match(SKY_OPTICS_GLSL, /if \(cosSun > 0\.870 && cosSun < 0\.954\)/);
  assert.match(SKY_OPTICS_GLSL, /if \(cosAnti > 0\.555 && cosAnti < 0\.835\)/);
  assert.match(SKY_OPTICS_GLSL, /float t1 = \(0\.743 - phi\) \/ 0\.038;/);
  assert.match(SKY_OPTICS_GLSL, /float t2 = \(phi - 0\.864\) \/ 0\.058;/);
  assert.match(SKY_OPTICS_GLSL, /float darkBand =/);
});

test('Wave 1 shaders are wired cleanly across Kyoto terrain, voxel roads, nationwide MVT ribbons, sky dome, and scene', () => {
  const terrainSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  const voxelSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/voxel/voxel-shader.ts'), 'utf8');
  const nwSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/nationwide-city.ts'), 'utf8');
  const skySrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/sky.ts'), 'utf8');
  const sceneSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/scene.ts'), 'utf8');

  assert.match(terrainSrc, /applyWetRoadShading\(/);
  assert.match(voxelSrc, /uVoxelStripeFade > \.5 && uWetness > \.004/);
  assert.match(nwSrc, /evalNationwideHighwayTraffic\(/);
  assert.match(nwSrc, /applyWetRoadShading\(/);
  assert.match(skySrc, /addSkyAtmosphericOptics\(c, dir, skyKm, uCloudShadowCover, uCloudShadowClear\)/);
  assert.match(sceneSrc, /stepWetnessAndRainbow\(/);
  assert.match(sceneSrc, /env\.uWetness\.value = wetnessState\.wetness;/);
  assert.match(sceneSrc, /env\.uRainbow\.value = wetnessState\.rainbow;/);
});
