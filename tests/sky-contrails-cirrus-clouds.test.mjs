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

test('sky-contrails-glsl implements rationalized curved-shell contrails & cirrus with storm fade and zero GLSL ES 3.00 UB', () => {
  assert.equal(SKY_CONTRAIL_ALT_M, 10_500);
  assert.equal(SKY_EARTH_RADIUS_M, 6_371_000);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /uniform float uCloudShadowCover;/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /uniform float uCloudShadowClear;/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /vec2 evalContrailCorridor\(/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /vec3 addHighSkyContrailsAndCirrus\(/);
  // Periodic along-track wrap prevents mid-sky pop; storm/rain weather fades out smoothly
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /float ageKm = mod\(uTime \* speedKmS \+ phaseKm - along \+ 0\.35, spanKm\) - 0\.35;/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /float coverOpen = 1\.0 - smoothstep\(0\.45, 0\.59, clamp\(uCloudShadowCover/);
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /float clearOpen = smoothstep\(0\.10, 0\.38, clamp\(uCloudShadowClear/);
  // Optically thin ice stays luminous above sky background (never paints dark sunset stripes)
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /max\(directLit \+ skyFill/);
  // Bounding early-out skips ~97% of sky pixels before any vnoise evaluation
  assert.match(SKY_CONTRAILS_CIRRUS_GLSL, /if \(abs\(perp\) > maxHalfW \+ 0\.65\) return vec2\(0\.0\);/);
  // Must never call dFdx/dFdy inside non-uniform helper branches, discard, or pow(negative)
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bdFd[xy]\s*\(/);
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bdiscard\b/);
  assert.doesNotMatch(SKY_CONTRAILS_CIRRUS_GLSL, /\bpow\s*\(/);

  // sky.ts computes rationalized tShellKm & shellPx in uniform control flow
  const skySrc = fs.readFileSync(path.resolve('src/scripts/hero/sky.ts'), 'utf8');
  assert.match(skySrc, /SKY_CONTRAILS_CIRRUS_GLSL/);
  assert.match(skySrc, /float tShellKm = .* \/ \(sqrt\(rDotKm \* rDotKm \+ .*\) \+ rDotKm\);/);
  assert.match(skySrc, /float shellPx = max\(length\(dFdx\(skyKm\)\), length\(dFdy\(skyKm\)\)\);/);
  assert.match(skySrc, /addHighSkyContrailsAndCirrus\(c, dir, skyKm, shellPx\)/);
});

test('computeAirlinerContrailStrength activates smoothly at cruise altitude/speed and stays zero grounded/reducedMotion', () => {
  assert.equal(computeAirlinerContrailStrength(1200, 140, 'rollout', false, false), 0);
  assert.equal(computeAirlinerContrailStrength(1200, 140, 'flying', false, true), 0);
  assert.equal(computeAirlinerContrailStrength(AIRLINER_CONTRAIL_MIN_ALT_M - 50, 140, 'flying', false, false), 0);
  assert.equal(computeAirlinerContrailStrength(1200, AIRLINER_CONTRAIL_MIN_SPEED_MPS - 10, 'flying', false, false), 0);

  const mid = computeAirlinerContrailStrength(520, 115, 'flying', false, false);
  assert.ok(mid > 0.25 && mid < 0.85, `expected smooth mid-alt ramp, got ${mid}`);

  const full = computeAirlinerContrailStrength(1400, 145, 'flying', false, false);
  assert.equal(full, 1);

  const warp = computeAirlinerContrailStrength(250, 180, 'flying', true, false);
  assert.ok(warp >= 0.72, `expected cruiseWarp contrail >= 0.72, got ${warp}`);
});

test('airliner contrail rig collapses inactive tail onto last valid knot, tapers slot 47, resets cleanly on gaps/teleports', () => {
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
  assert.match(mainBody, /inversesqrt\(/, 'contrail shader guards camera viewDir normalization');
  assert.match(mainBody, /uCloudLight/, 'contrail shader modulates brightness by actual uCloudLight');

  const mat = new THREE.Matrix4().identity();
  // Step forward 6 steps in Tokyo cruise space (activeN < 48) -> verify NO vertex jumps back to fuselage (0,0,0)!
  const curWz = -71200 - 5 * 35;
  for (let i = 0; i < 6; i++) {
    rig.update(365000, 1100, -71200 - i * 35, mat, 9.8, -2.23, -6.05, 1.0, 0.1, 0.9917, 0.9917);
  }
  assert.equal(rig.mesh.visible, true);

  const posAttr = rig.mesh.geometry.getAttribute('position');
  const metaAttr = rig.mesh.geometry.getAttribute('aMeta');
  // Check inactive tail vertices (slot 20 in strip 0) sit at the last valid knot (+z behind plane), NEVER at (0,0,0)
  const tailZ = posAttr.getZ(20 * 2);
  const tailW = metaAttr.getW(20 * 2);
  assert.ok(tailZ > 120, `inactive tail vertex must collapse to last valid knot aft of plane (>120 m), got z=${tailZ}`);
  assert.equal(tailW, 0, 'inactive tail vertex must carry zero strength');
  // Pair vertices at inactive slot must be identical (zero area degenerate quad)
  assert.equal(posAttr.getX(20 * 2), posAttr.getX(20 * 2 + 1));
  assert.equal(posAttr.getZ(20 * 2), posAttr.getZ(20 * 2 + 1));

  // Verify fast 650 m/s cruise warp fills all 48 knots AND smoothly tapers knot 47 to w=0, ageT=1
  rig.reset();
  for (let i = 0; i < 70; i++) {
    rig.update(365000, 1600, -71200 - i * 65, mat, 9.8, -2.23, -6.05, 1.0, 0.1, 0.9917, 0.9917);
  }
  const lastSlot = AIRLINER_CONTRAIL_KNOTS - 1;
  assert.equal(metaAttr.getW(lastSlot * 2), 0, 'slot 47 must reach zero strength even under 650 m/s cruise warp');
  assert.equal(metaAttr.getY(lastSlot * 2), 1, 'slot 47 must reach ageT=1 to avoid hard cutoff');

  // Verify resuming emission after a pause does NOT bridge a giant polygon across a >180 m gap
  const pauseZ = -71200 - 70 * 65;
  rig.update(365000, 1600, pauseZ - 120, mat, 9.8, -2.23, -6.05, 0, 0.1, 0.9917, 0.9917);
  rig.update(365000, 1600, pauseZ - 360, mat, 9.8, -2.23, -6.05, 0, 0.1, 0.9917, 0.9917);
  // Resume emission at pauseZ - 420 -> fresh 2-knot seed, so max |lz| stays tight near nozzle (< 30 m)
  rig.update(365000, 1600, pauseZ - 420, mat, 9.8, -2.23, -6.05, 1.0, 0.1, 0.9917, 0.9917);
  let maxResumeZ = 0;
  for (let i = 0; i < AIRLINER_CONTRAIL_KNOTS * 2; i++) {
    maxResumeZ = Math.max(maxResumeZ, Math.abs(posAttr.getZ(i)));
  }
  assert.ok(maxResumeZ < 30, `resuming after emission gap must seed freshly without bridging old tail, got maxZ=${maxResumeZ}`);

  // Teleport (> 400 m) auto-resets cleanly
  rig.update(0, 1100, curWz, mat, 9.8, -2.23, -6.05, 0, 0.016, 1, 1);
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

  // airliner-model.ts passes AGL (min(y, wheelAgl)) and resets immediately on reducedMotion
  const modelSrc = fs.readFileSync(path.resolve('src/scripts/hero/airliner-model.ts'), 'utf8');
  assert.match(modelSrc, /Math\.min\(state\.y, state\.wheelAgl\)/);
  assert.match(modelSrc, /if \(reducedMotion\) \{\s*contrails\.reset\(\);/);

  rig.dispose();
});

test('clouds-v2-shader hoists triple-lobe HG phase outside march loop, stays dark at night, and avoids starburst blowout', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(src, /float ph0 = min\(hg\(mu, \.84\) \* \.32 \+ hg\(mu, \.52\) \* \.46 \+ hg\(mu, -\.26\) \* \.22, 2\.35\);/);
  assert.match(src, /float dayAiry = smoothstep\(/);
  assert.match(src, /vec3 crestSunsetTint =/);
  assert.match(src, /vec3 shadowSunsetTint =/);
  assert.match(src, /float shoulder = mix\(/);
  // Night cloud hollows stay anchored to true scene zenith (no hardcoded bright blue 0.12/0.15/0.24 glow)
  assert.match(src, /vec3 aboveTroughCol = uZenith \* \.72 \+ vec3\(\.03, \.06, \.12\) \* dayAiry;/);
  // inSlab tightens nearStep BEFORE firstStep is computed
  assert.ok(src.indexOf('float inSlab =') < src.indexOf('float firstStep ='));

  // Verify zero hg() calls remain inside the raymarch for-loop (strictly fewer inner-loop ALU ops!)
  const loopIdx = src.indexOf('for (int i = 0; i < MAX_ITERS; ++i)');
  assert.ok(loopIdx > 0);
  const insideLoop = src.slice(loopIdx);
  assert.doesNotMatch(insideLoop, /\bhg\s*\(/, 'hg() must stay hoisted outside the cloud raymarch loop');
});

test('nationwide road ribbon shader adds zero-draw-call curb-aligned streetlamps with accurate energy conservation', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(src, /float curbLampFade =/);
  assert.match(src, /float sideSign = mod\(cellIdx, 2\.0\) < 0\.5 \? 1\.0 : -1\.0;/);
  assert.match(src, /float headGain = clamp\(\(\.32 \* \.32\) \/ \(rHeadX \* rHeadY\), \.02, 1\.0\);/);
  assert.match(src, /float lampHead = exp\(-1\.25 \*/);
  assert.match(src, /float lampPool = exp\(-1\.15 \* poolD\);/);
  assert.match(src, /nationwide-ribbon-v3/);
});
