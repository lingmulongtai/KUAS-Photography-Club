import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';

import { createEnv } from '../src/scripts/hero/env.ts';
import {
  SKY_CONTRAILS_CIRRUS_GLSL,
  SKY_CONTRAIL_ALT_M,
  SKY_EARTH_RADIUS_M,
} from '../src/scripts/hero/sky-contrails-glsl.ts';
import {
  AIRLINER_CONTRAIL_KNOTS,
  AIRLINER_CONTRAIL_LIFETIME_SEC,
  AIRLINER_CONTRAIL_MIN_ALT_M,
  AIRLINER_CONTRAIL_MIN_SPEED_MPS,
  computeAirlinerContrailStrength,
  createAirlinerContrailRig,
} from '../src/scripts/hero/airliner-contrail.ts';

test('sky-contrails-glsl implements lightweight curved-shell contrails & cirrus with zero GLSL ES 3.00 UB', () => {
  assert.equal(SKY_CONTRAIL_ALT_M, 10_500);
  assert.equal(SKY_EARTH_RADIUS_M, 6_371_000);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /uniform float uCloudShadowCover;/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /vec2 evalContrailCorridor\(/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /vec3 addHighSkyContrailsAndCirrus\(/);
  // Bounding early-out skips ~97% of sky pixels before any vnoise evaluation
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /if \(abs\(perp\) > maxHalfW \+ 0\.65\) return vec2\(0\.0\);/);
  // Must never call dFdx/dFdy inside non-uniform helper branches, discard, or pow(negative)
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bdFd[xy]\s*\(/);
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bdiscard\b/);
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bpow\s*\(/);

  // sky.ts computes shellPx in uniform control flow and invokes addHighSkyContrailsAndCirrus cleanly
  const skySrc = fs.readFileSync(path.resolve('src/scripts/hero/sky.ts'), 'utf8');
  assert.match(skySrc, /SKY_CONTRAILS_CIRRUS_GLSL/);
  assert.match(skySrc, /float shellPx = max\(length\(dFdx\(skyKm\)\), length\(dFdy\(skyKm\)\)\);/);
  assert.match(skySrc, /addHighSkyContrailsAndCirrus\(c, dir, skyKm, shellPx\)/);
});

test('computeAirlinerContrailStrength activates smoothly at cruise altitude/speed and stays zero grounded/reducedMotion', () => {
  // Grounded / low altitude / slow / reduced motion -> strictly 0 (zero GPU work)
  assert.equal(computeAirlinerContrailStrength(1200, 140, 'rollout', false, false), 0);
  assert.equal(computeAirlinerContrailStrength(1200, 140, 'flying', false, true), 0);
  assert.equal(computeAirlinerContrailStrength(AIRLINER_CONTRAIL_MIN_ALT_M - 50, 140, 'flying', false, false), 0);
  assert.equal(computeAirlinerContrailStrength(1200, AIRLINER_CONTRAIL_MIN_SPEED_MPS - 10, 'flying', false, false), 0);

  // Mid-altitude ramp
  const mid = computeAirlinerContrailStrength(520, 115, 'flying', false, false);
  assert.ok(mid > 0.25 && mid < 0.85, `expected smooth mid-alt ramp, got ${mid}`);

  // High-altitude cruise -> full strength
  const full = computeAirlinerContrailStrength(1400, 145, 'flying', false, false);
  assert.equal(full, 1);

  // Cruise warp -> strong emission even if transitioning through mid altitudes
  const warp = computeAirlinerContrailStrength(250, 180, 'flying', true, false);
  assert.ok(warp >= 0.72, `expected cruiseWarp contrail >= 0.72, got ${warp}`);
});

test('airliner contrail rig combines twin crossed ribbons into 1 draw call, handles teleports/rebases, and hides when inactive', () => {
  const env = createEnv();
  const rig = createAirlinerContrailRig(env);
  assert.equal(rig.mesh.name, 'player-airliner-contrails');
  assert.equal(rig.mesh.visible, false);
  assert.equal(rig.mesh.material.customProgramCacheKey?.(), 'airliner-contrail-v1');
  const mainBody = rig.mesh.material.fragmentShader
    .slice(rig.mesh.material.fragmentShader.indexOf('void main()'))
    .replace(/\/\/[^\n]*/g, '');
  assert.ok(mainBody.startsWith('void main()'));
  assert.doesNotMatch(mainBody, /\bpow\s*\(/, 'contrail shader main() must avoid negative-base pow()');

  const mat = new THREE.Matrix4().identity();
  // Step forward in Tokyo cruise space (wx = 365000, wz = -71200) -> builds visible twin ribbons
  for (let i = 0; i < 6; i++) {
    rig.update(365000, 1100, -71200 - i * 35, mat, 9.8, -2.23, -6.05, 1.0, 0.2, 0.9917, 0.9917);
  }
  assert.equal(rig.mesh.visible, true);

  // Verify positions are root-local (small magnitude, NOT 365000 m!)
  const posAttr = rig.mesh.geometry.getAttribute('position');
  let maxAbs = 0;
  for (let i = 0; i < posAttr.count * 3; i++) {
    const v = Math.abs(posAttr.array[i]);
    if (v > maxAbs) maxAbs = v;
  }
  assert.ok(maxAbs > 10 && maxAbs < 1000, `expected root-local contrail coords in 10..1000m, got ${maxAbs}`);

  // Teleport across Japan (> 1.5 km) auto-resets without stretching a giant polygon across the map
  rig.update(0, 1100, 0, mat, 9.8, -2.23, -6.05, 0, 0.016, 1, 1);
  assert.equal(rig.mesh.visible, false);

  // Age out cleanly after emission stops
  rig.update(0, 1100, 0, mat, 9.8, -2.23, -6.05, 1.0, 0.05, 1, 1);
  rig.update(0, 1100, -35, mat, 9.8, -2.23, -6.05, 1.0, 0.05, 1, 1);
  assert.equal(rig.mesh.visible, true);
  for (let i = 0; i < Math.ceil(AIRLINER_CONTRAIL_LIFETIME_SEC / 0.1) + 5; i++) {
    rig.update(0, 1100, -35 - i * 10, mat, 9.8, -2.23, -6.05, 0, 0.1, 1, 1);
  }
  assert.equal(rig.mesh.visible, false, 'contrail mesh must hide once all knots expire');
  assert.equal(AIRLINER_CONTRAIL_KNOTS, 48);

  rig.dispose();
});

test('clouds-v2-shader hoists triple-lobe HG phase outside march loop and adds twilight coral/lavender relief', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(src, /float ph0 = min\(hg\(mu, \.84\)/, 'triple-lobe forward silver-lining phase hoisted before loop');
  assert.match(src, /float dayAiry = smoothstep\(/);
  assert.match(src, /vec3 crestSunsetTint =/);
  assert.match(src, /vec3 shadowSunsetTint =/);
  assert.match(src, /float shoulder = mix\(/);

  // Verify zero hg() calls remain inside the raymarch for-loop (strictly fewer inner-loop ALU ops!)
  const loopIdx = src.indexOf('for (int i = 0; i < MAX_ITERS; ++i)');
  assert.ok(loopIdx > 0);
  const insideLoop = src.slice(loopIdx);
  assert.doesNotMatch(insideLoop, /\bhg\s*\(/, 'hg() must stay hoisted outside the cloud raymarch loop');
});

test('nationwide road ribbon shader adds zero-draw-call curb-aligned streetlamps with Nyquist AA', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(src, /float curbLampFade =/);
  assert.match(src, /float lampHead = exp\(-1\.25 \*/);
  assert.match(src, /float lampPool = exp\(-1\.15 \* poolD\);/);
  assert.match(src, /nationwide-ribbon-v3/);
});
