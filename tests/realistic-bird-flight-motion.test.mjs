import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import * as THREE from 'three';

import {
  createInitialBirdState,
  createBirdChaseCamera,
  stepBirdChaseCamera,
} from '../src/scripts/hero/bird-flight.ts';

async function loadBundledBirdModel() {
  const bundled = await build({
    stdin: {
      contents: `
        export { buildBirdRig } from './src/scripts/hero/bird-model.ts';
        export { createEnv } from './src/scripts/hero/env.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
  });
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', bundled.outputFiles[0].text)(
    mod.exports,
    createRequire(import.meta.url),
    mod,
  );
  return mod.exports;
}

test('FinishShader removes manga concentration lines and applies depth-aware linear-HDR optical shutter blur before overlay', () => {
  const postSrc = fs.readFileSync(path.resolve('src/scripts/hero/post.ts'), 'utf8');
  const finishStart = postSrc.indexOf('const FinishShader = {');
  const finishEnd = postSrc.indexOf('class FusedFinalPass');
  assert.ok(finishStart > 0 && finishEnd > finishStart, 'FinishShader block exists');
  const finishBlock = postSrc.slice(finishStart, finishEnd);

  // Must NOT draw cartoon 54-sector white radial speed lines on screen
  assert.doesNotMatch(finishBlock, /float sectors\s*=\s*54/, 'cartoon radial sector concentration lines must be removed');
  assert.doesNotMatch(finishBlock, /mix\(c,\s*vec3\(\.95,\s*\.97,\s*1\.\)/, 'white cartoon streak overlay must be removed');

  // Must apply depth-aware linear-HDR peripheral optical shutter motion blur BEFORE overlay composite (step 4)
  const motionBlurIdx = finishBlock.indexOf('depthParallax');
  const overlayCompositeIdx = finishBlock.indexOf('// 4. Composite premultiplied cloud + bird overlay');
  const agxIdx = finishBlock.indexOf('// 8. Exact Three.js AgXToneMapping');
  assert.ok(motionBlurIdx > 0, 'FinishShader computes depth-modulated optical parallax');
  assert.ok(
    motionBlurIdx < overlayCompositeIdx && overlayCompositeIdx < agxIdx,
    'optical motion blur runs in linear HDR before bird/cloud overlay so eagle stays tack-sharp',
  );
  assert.match(finishBlock, /rawDepth < 0\.99999/, 'sky pixels at infinity skip translational radial blur');
  assert.match(finishBlock, /tapDepth >= 0\.99999/, 'depth guard prevents bright sky bleed into foreground roofs/trees');
  assert.match(finishBlock, /sanitizeHDR\(textureLod\(tScene,\s*tapUv,\s*0\.0\)\.rgb\)/, 'every motion blur tap is NaN/Inf-sanitized');
});

test('bird-model replaces loud chalk wingtip lines with whisper-subtle air-wake and airspeed feather slipstream flutter', async () => {
  const birdSrc = fs.readFileSync(path.resolve('src/scripts/hero/bird-model.ts'), 'utf8');
  const voxelSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-aircraft.ts'), 'utf8');

  // Realistic low-alpha whisper wake in both photorealistic and voxel rigs (no thick white ribbons)
  assert.match(birdSrc, /float outA = clamp\(a,\s*0\.0,\s*0\.11\);/, 'photorealistic wingtip wake stays whisper-subtle');
  assert.match(voxelSrc, /gl_FragColor = vec4\(col,\s*clamp\(a,\s*0\.0,\s*0\.11\)\);/, 'voxel wingtip wake stays whisper-subtle');
  assert.match(birdSrc, /const TRAIL_MAX_AGE = 0\.14;/, 'compact realistic wake tail age');
  assert.match(voxelSrc, /const TRAIL_MAX_AGE = 0\.14;/, 'compact realistic voxel wake tail age');
  assert.match(birdSrc, /uniform float uAirspeed;/, 'eagle shader drives feather slipstream flutter from airspeed');

  const { buildBirdRig, createEnv } = await loadBundledBirdModel();
  const env = createEnv();
  const rig = buildBirdRig(env);
  rig.setVisible(true);

  const eagleMesh = rig.group.getObjectByName('player-eagle');
  assert.ok(eagleMesh && eagleMesh.material && eagleMesh.material.uniforms.uAirspeed, 'uAirspeed uniform wired');

  const flat = () => 40;
  const state = createInitialBirdState({ x: 0, y: 260, z: 0 }, 35, 0, flat);
  const camPos = new THREE.Vector3(0, 263, 12);

  // Calm cruise -> uAirspeed stays 0
  state.speed = 22;
  state.boostBlend = 0;
  rig.update(state, 1 / 60, flat, false, camPos, 1, 1, 1);
  assert.equal(eagleMesh.material.uniforms.uAirspeed.value, 0, 'calm cruise keeps feather slipstream flutter idle');

  // High-speed boost -> uAirspeed rises smoothly to drive feather slipstream flutter
  state.speed = 56;
  state.boostBlend = 0.9;
  rig.update(state, 1 / 60, flat, false, camPos, 1, 1, 1);
  assert.ok(eagleMesh.material.uniforms.uAirspeed.value > 0.75, 'high airspeed drives feather slipstream flutter');

  // Perched -> uAirspeed resets to 0
  state.phase = 'landed';
  state.perchBlend = 1;
  state.speed = 0;
  rig.update(state, 1 / 60, flat, false, camPos, 1, 1, 1);
  assert.equal(eagleMesh.material.uniforms.uAirspeed.value, 0, 'perched eagle has zero slipstream flutter');

  rig.dispose();
});

test('bird chase camera applies subtle organic airspeed buffet at high speed and stays strictly zero under reducedMotion', () => {
  const flat = () => 40;
  const bird = createInitialBirdState({ x: 0, y: 180, z: 0 }, 0, 0, flat);
  bird.speed = 58;
  bird.boostBlend = 0.9;
  bird.diveTuck = 0.2;

  const camNormal = createBirdChaseCamera({ x: 0, y: 182, z: 11.5 }, { x: 0, y: 0, z: -1 }, undefined, bird, flat);
  const camReduced = createBirdChaseCamera({ x: 0, y: 182, z: 11.5 }, { x: 0, y: 0, z: -1 }, undefined, bird, flat);

  let maxDiff = 0;
  for (let i = 0; i < 40; i++) {
    stepBirdChaseCamera(camNormal, bird, 1 / 60, flat, false, 0);
    stepBirdChaseCamera(camReduced, bird, 1 / 60, flat, true, 0);
    const dx = camNormal.x - camReduced.x;
    const dy = camNormal.y - camReduced.y;
    const dz = camNormal.z - camReduced.z;
    maxDiff = Math.max(maxDiff, Math.abs(dx));
    assert.ok(Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz));
  }
  assert.ok(maxDiff > 0.002 && maxDiff <= 0.05, `airspeed wind buffet should be subtle & bounded, got lateral diff=${maxDiff.toFixed(4)}m`);
  assert.equal(camReduced.shakeAmount, 0, 'reducedMotion must suppress camera shake completely');
});
