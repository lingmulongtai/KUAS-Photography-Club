import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function assertNoReversedNumericSmoothstep(src, label) {
  const re = /smoothstep\s*\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    assert.ok(a < b, `reversed smoothstep(${m[1]}, ${m[2]}) in ${label}`);
  }
}

test('env.ts CLOUD_SHADOW_GLSL provides live cloud-deck reflection helper reflectSkyAndClouds with valid GLSL', () => {
  const envSrc = fs.readFileSync(path.resolve('src/scripts/hero/env.ts'), 'utf8');
  assert.match(envSrc, /vec3 reflectSkyAndClouds\(vec3 r, vec3 wp, float rough\)/);
  assert.match(envSrc, /cloudShadowColumn\(pCloud\)/);
  assert.match(envSrc, /cloudShadowColumn\(pCloud \+ clamp\(sunStep/);
  assert.match(envSrc, /vec3 nightCloud =/);
  assertNoReversedNumericSmoothstep(envSrc, 'env.ts');
});

test('regional-ground.ts, water.ts, nationwide-ground.ts & nationwide-city.ts use live cloud reflections, macro swells, wind-slicks & KIX surf foam', () => {
  const regSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  assert.match(regSrc, /vec3 sky=reflectSkyAndClouds\(rn,wp,surfRough\);/);
  assert.match(regSrc, /float windSlick=smoothstep\(/);
  assert.match(regSrc, /float macro=1\.-smoothstep\(8\.,62\.,fp\);/);
  assert.match(regSrc, /vec2 stokesWave\(/);
  assert.match(regSrc, /float dIsland=min\(dK1,min\(dK2,dUk\)\);/);
  assert.match(regSrc, /float surfFoam=/);
  assertNoReversedNumericSmoothstep(regSrc, 'regional-ground.ts');

  const waterSrc = fs.readFileSync(path.resolve('src/scripts/hero/water.ts'), 'utf8');
  assert.match(waterSrc, /reflectSkyAndClouds\(rn, vWorld/);
  assert.match(waterSrc, /reflectSkyAndClouds\(r, wp,/);
  assert.match(waterSrc, /float windSlick = smoothstep\(/);
  assertNoReversedNumericSmoothstep(waterSrc, 'water.ts');

  const nwSrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-ground.ts'), 'utf8');
  assert.match(nwSrc, /vec3 sky = reflectSkyAndClouds\(rn, wp, surfRough\);/);
  assert.match(nwSrc, /float windSlick = smoothstep\(/);
  assert.match(nwSrc, /float macro = \(1\.0 - smoothstep\(8\.0, 54\.0, fp\)\)/);
  assertNoReversedNumericSmoothstep(nwSrc, 'nationwide-ground.ts');

  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(nwCitySrc, /vec3 sky = reflectSkyAndClouds\(rn, vWorld/);
  assertNoReversedNumericSmoothstep(nwCitySrc, 'nationwide-city.ts');
});

test('airliner-model.ts injects real-time live scenery & cloud clearcoat reflection on GLB and procedural 787 with bloom-safe shoulder', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/airliner-model.ts'), 'utf8');
  assert.match(src, /airliner-glb-scenery-coat-v1:/);
  assert.match(src, /vec3 kpcSceneryRefl\(vec3 refl, vec3 wp, float rough\)/);
  assert.match(src, /kpcCloudCol\(pC\)/);
  assert.match(src, /float shoreBand = exp\(/);
  assert.match(src, /float horizRim = exp\(/);
  assert.match(src, /vec3 upperSky = reflectSkyAndClouds\(/);
  assert.match(src, /float kKnee = mix\(0\.76, 0\.93, kDayBright\);/);
  assert.match(src, /if \(kLuma > kKnee\)/);
  assert.match(src, /#include <opaque_fragment>/);
  assertNoReversedNumericSmoothstep(src, 'airliner-model.ts');
});

test('regional-ground.ts keeps single owner() lookup (zero cold FXC stall) and chamfered KIX seawall + winter snow', () => {
  const regSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  const noComments = regSrc.replace(/\/\/[^\n]*/g, '');
  const ownerCalls = [...noComments.matchAll(/\bowner\s*\(/g)];
  assert.equal(ownerCalls.length, 1, `regional-ground.ts must invoke owner() exactly once (got ${ownerCalls.length}) to avoid ANGLE FXC unroll stall`);
  assert.match(regSrc, /float k1MaxC=mix\(162\.,244\.,/);
  assert.match(regSrc, /float kixSnow=/);
});

test('airports.ts builds elevated offshore ALSF-II steel gantry trestle pier, wet runway live cloud reflection & high-contrast winter tarmac', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/airports.ts'), 'utf8');
  assert.match(src, /const gantryRed: RGB =/);
  assert.match(src, /const isDecisionBar = Math\.abs\(pd - 280\) < 28;/);
  assert.match(src, /reflectSkyAndClouds\(rAn, vWorld/);
  assert.match(src, /reflectSkyAndClouds\(rn, vWorld, \.14\)/);
  assertNoReversedNumericSmoothstep(src, 'airports.ts');
});
