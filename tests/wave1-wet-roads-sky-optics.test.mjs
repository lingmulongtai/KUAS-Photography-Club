import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import { atmosphereForWeather, manualCloudWeather } from '../src/scripts/hero/cloud-weather.ts';
import {
  WET_ROAD_GLSL,
  createWetnessState,
  stepWetnessAndRainbow,
} from '../src/scripts/hero/wet-road-glsl.ts';
import { NATIONWIDE_HIGHWAY_TRAFFIC_GLSL } from '../src/scripts/hero/nationwide-highway-traffic-glsl.ts';
import { RAINBOW_OPTICS_GLSL, SKY_OPTICS_GLSL } from '../src/scripts/hero/sky-optics-glsl.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('stepWetnessAndRainbow matches real cloud-weather presets (rain/storm stay rainbow-free, post-rain clearing blooms, dt-independent settle)', () => {
  const s = createWetnessState();
  assert.deepEqual(s, { wetness: 0, rainIntensity: 0, rainbow: 0, transitioning: false });

  // Test against ACTUAL cloud-weather.ts presets (`cover <= 0.64`)
  const rainAtmo = atmosphereForWeather('rain');
  const rainCloud = manualCloudWeather('rain', 42, 'spring');
  const stormAtmo = atmosphereForWeather('storm');
  const stormCloud = manualCloudWeather('storm', 42, 'spring');
  const clearAtmo = atmosphereForWeather('clear');
  const clearCloud = manualCloudWeather('clear', 42, 'spring');

  // Heavy overcast rain wets roads rapidly (~5.5 s tau) and MUST NOT spawn a rainbow
  for (let i = 0; i < 40; i++) {
    stepWetnessAndRainbow(s, rainAtmo.rainIntensity, rainAtmo.fogDensity, 0.30, rainCloud.cover, rainAtmo.stormIntensity, 0.25, false, rainAtmo.sunDim);
  }
  assert.ok(s.wetness > 0.72, `expected rain to wet roads quickly (>0.72), got ${s.wetness}`);
  assert.ok(s.rainIntensity > 0.72, `expected rain intensity ramp, got ${s.rainIntensity}`);
  assert.equal(s.rainbow, 0, `solid overcast rain preset must stay rainbow-free, got ${s.rainbow}`);

  // Sun emerges after rain (clear preset, sun ~18 deg -> sin=0.31): roads dry slowly while double rainbow blooms!
  for (let i = 0; i < 24; i++) {
    stepWetnessAndRainbow(s, clearAtmo.rainIntensity, clearAtmo.fogDensity, 0.31, clearCloud.cover, clearAtmo.stormIntensity, 0.25, false, clearAtmo.sunDim);
  }
  assert.ok(s.wetness > 0.45 && s.wetness < 0.85, `expected slow drying after 6 s, got ${s.wetness}`);
  assert.ok(s.rainbow > 0.55, `expected strong post-rain double rainbow when sun emerges, got ${s.rainbow}`);
  assert.equal(s.transitioning, true, 'must stay transitioning while drying');

  // Continue drying to completion: transitioning must converge to false cleanly without 60Hz<->15Hz oscillation
  for (let i = 0; i < 800; i++) {
    stepWetnessAndRainbow(s, clearAtmo.rainIntensity, clearAtmo.fogDensity, 0.31, clearCloud.cover, clearAtmo.stormIntensity, 0.25, false, clearAtmo.sunDim);
  }
  assert.equal(s.wetness, 0, 'wetness must snap cleanly to 0 once below SNAP_EPS');
  assert.equal(s.rainbow, 0, 'rainbow must snap cleanly to 0 once dry');
  assert.equal(s.transitioning, false, 'transitioning must stay false at steady state regardless of dt');
  // Switching from 60 Hz dt (1/60) to 15 Hz idle dt (1/15) must NEVER re-trigger transitioning
  stepWetnessAndRainbow(s, clearAtmo.rainIntensity, clearAtmo.fogDensity, 0.31, clearCloud.cover, clearAtmo.stormIntensity, 1 / 15, false, clearAtmo.sunDim);
  assert.equal(s.transitioning, false, '15 Hz idle dt must not bounce transitioning back to true');

  // High zenith sun (>45 deg, sin=0.78) fades rainbow cleanly to zero
  stepWetnessAndRainbow(s, 0, 3.6e-5, 0.78, 0.15, 0, 0.25, true, 1.0);
  assert.equal(s.rainbow, 0, 'rainbow must vanish when sun elevation exceeds ~42 deg');

  // Active light sunshower (broken clouds + light rain + direct sun) produces rainbow
  stepWetnessAndRainbow(s, 0.28, 5.0e-5, 0.28, 0.34, 0, 0.25, true, 0.85);
  assert.ok(s.rainbow > 0.4, `expected sunshower rainbow > 0.4, got ${s.rainbow}`);

  // Heavy thunderstorm preset suppresses rainbow even at low sun
  stepWetnessAndRainbow(s, stormAtmo.rainIntensity, stormAtmo.fogDensity, 0.28, stormCloud.cover, stormAtmo.stormIntensity, 0.25, true, stormAtmo.sunDim);
  assert.equal(s.rainbow, 0, 'thunderstorm must suppress rainbow');

  // Heavy fog gently dampens pavement (~0.22)
  stepWetnessAndRainbow(s, 0, 8.5e-5, 0.20, 0.5, 0, 0.25, true, 0.7);
  assert.ok(s.wetness > 0.18 && s.wetness <= 0.24, `expected mist damp ~0.22, got ${s.wetness}`);

  // Non-finite inputs never produce NaN
  stepWetnessAndRainbow(s, NaN, Infinity, NaN, NaN, NaN, NaN, true, NaN);
  assert.ok(Number.isFinite(s.wetness) && Number.isFinite(s.rainIntensity) && Number.isFinite(s.rainbow));
});

test('Wave 1 GLSL shaders obey strict WebGL2 ES 3.00 hygiene, periodic tiling, seamless 3D sky optics, and keep ENV_GLSL untouched', () => {
  // ENV_GLSL must stay untouched so legacy clouds.ts SHA-256 lock never drifts
  assert.doesNotMatch(ENV_GLSL, /uWetness|uRainIntensity|uRainbow|uCirrus/, 'ENV_GLSL must remain untouched for legacy cloud hash lock');
  const env = createEnv();
  assert.equal(env.uWetness.value, 0);
  assert.equal(env.uRainIntensity.value, 0);
  assert.equal(env.uRainbow.value, 0);
  assert.equal(env.uCirrus.value, 0);

  for (const [name, src] of [
    ['WET_ROAD_GLSL', WET_ROAD_GLSL],
    ['NATIONWIDE_HIGHWAY_TRAFFIC_GLSL', NATIONWIDE_HIGHWAY_TRAFFIC_GLSL],
    ['RAINBOW_OPTICS_GLSL', RAINBOW_OPTICS_GLSL],
    ['SKY_OPTICS_GLSL', SKY_OPTICS_GLSL],
  ]) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(codeOnly, /\bdFd[xy]\s*\(/, `${name} must not call dFdx/dFdy inside non-uniform helper branches`);
    assert.doesNotMatch(codeOnly, /\bdiscard\b/, `${name} must never discard pixels`);
    assert.doesNotMatch(codeOnly, /\bpow\s*\(/, `${name} must avoid negative-base pow() UB`);
  }

  // Wet road shader: dry early-out, latitude-aware snow guard (Okinawa winter rain), periodic tiling, guarded half-vector, bounded ripples
  assert.match(WET_ROAD_GLSL, /if \(wet <= 0\.004\) return litCol;/);
  assert.match(WET_ROAD_GLSL, /uSnow \* uSnowLatScale/);
  assert.match(WET_ROAD_GLSL, /float wetPeriodicNoise\(/);
  assert.match(WET_ROAD_GLSL, /if \(hv2 > 1e-6\)/, 'solar specular half-vector must guard normalize(0)');
  assert.match(WET_ROAD_GLSL, /vec2 rainRippleGrad\(/);

  // Nationwide highway traffic: Japanese left-hand traffic, 3-cell neighborhood (no beam chopping), Nyquist blur
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /float signedAlong = side < 0\.0 \? along : -along;/);
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /for \(int ci = -1; ci <= 1; ci\+\+\)/);
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /float blurY = smoothstep\(2\.2, 11\.0, fwRib\.y\);/);
  assert.match(NATIONWIDE_HIGHWAY_TRAFFIC_GLSL, /if \(halfW < 3\.8 \|\| camDist > 7600\.0\) return vec3\(0\.0\);/);

  // Sky optics & Airy physical rainbow: real uCirrus gate, zero atan() due-North seam, full interior scatter (no inner cutoff),
  // wavelength-exact Descartes angles (42.25 deg primary, 50.28..52.68 deg reversed secondary), supernumerary fringes & dark band
  const skyOpticsCode = SKY_OPTICS_GLSL.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.match(skyOpticsCode, /uniform float uCirrus;/);
  assert.doesNotMatch(skyOpticsCode, /\batan\s*\(/, 'SKY_OPTICS_GLSL must avoid atan() due-North branch-cut seam');
  assert.match(skyOpticsCode, /if \(cosSun > 0\.870 && cosSun < 0\.954\)/);
  assert.match(skyOpticsCode, /if \(cosAnti <= 0\.500\) return baseCol;/, 'rainbow outer cutoff cleanly encloses 58 deg secondary feather with no inner cutoff');
  assert.match(skyOpticsCode, /float secOuterFeather = 1\.0 - smoothstep\(0\.945, 1\.010, phi\);/, 'secondary rainbow feathers smoothly to exact 0 before branch cutoff');
  assert.match(skyOpticsCode, /dir\.y \* 1\.35 \+ tSec \* 0\.006/, 'rain curtain streaks fall downward (+tSec along +dir.y)');
  assert.match(skyOpticsCode, /float rainbowAiryLobe\(/);
  assert.match(skyOpticsCode, /rainbowAiryLobe\(0\.7374 - phi,/);
  assert.match(skyOpticsCode, /rainbowAiryLobe\(phi - 0\.8775,/);
  assert.match(skyOpticsCode, /float uSup = max\(0\.0, 0\.7045 - phi\);/, 'primary bow includes subtle supernumerary interference fringes');
  assert.match(skyOpticsCode, /float darkBand =/);
});

test('Wave 1 shaders are wired cleanly without shimmer on moving traffic or double uCity attenuation', () => {
  const terrainSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  const voxelSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/voxel/voxel-shader.ts'), 'utf8');
  const nwSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/nationwide-city.ts'), 'utf8');
  const skySrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/sky.ts'), 'utf8');
  const postSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/post.ts'), 'utf8');
  const waterReflSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/water-reflection.ts'), 'utf8');
  const sceneSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/scene.ts'), 'utf8');

  assert.match(terrainSrc, /vec3 roadLampEmit = emit;/);
  assert.match(terrainSrc, /applyWetRoadShading\(col, n, vWorld, p, sh, fwWorld, clamp\(onRoad \+ walk \* \.68, 0\., 1\.\), wetCurb, roadLampEmit\)/);
  assert.match(voxelSrc, /float worldFp = max\(length\(dFdx\(vWorld\.xz\)\), length\(dFdy\(vWorld\.xz\)\)\);/);
  assert.ok(voxelSrc.indexOf('float compressed =') < voxelSrc.indexOf('applyWetRoadShading('), 'wet road specular must run after diffuse highlight compression');
  assert.match(nwSrc, /emit = staticLamps \+ trafficLamps \* uCity;/, 'moving car lights must not be multiplied by static cityLightShimmer');
  assert.match(nwSrc, /applyWetRoadShading\(col, n, vWorld, lampQ, sh, fp, 1\.0, wetCurb, emit\)/, 'nationwide wet roads must use unscaled canonical lampQ');
  assert.match(skySrc, /addSkyAtmosphericOptics\(c, dir, skyKm, uCloudShadowCover, uCloudShadowClear\)/);
  assert.match(postSrc, /float fgMask = mix\(fgDistMask, uRainbowCloudGain, ov\.a\);/, 'opaque clouds & flying eagle use unified continuous mask over sky and mountains');
  assert.match(postSrc, /uViewFromClip \* vec4\(vUv \* 2\.0 - 1\.0, -1\.0, 1\.0\)/, 'near-plane unprojection avoids far-plane FP32 cancellation');
  assert.match(postSrc, /applyPhysicalRainbow\(hdr, wDir, uSunDir, uSunLight, uRainbow, uTime, fgMask, 0\.0\)/);
  assert.match(postSrc, /birdOverlayPass\.hasVisibleGroup\(\) \? 0\.0 : 0\.45/);
  assert.match(waterReflSrc, /reflRainbowChanged/, 'planar water reflections refresh as post-rain rainbows bloom or fade');
  assert.match(sceneSrc, /env\.uCirrus\.value = clouds\.weather\.cirrus;/);
  assert.match(sceneSrc, /post\.rainbow\.value = wetnessState\.rainbow;/);
  assert.match(sceneSrc, /wetnessState\.transitioning/);
});
