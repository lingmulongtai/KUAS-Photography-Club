import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import {
  STARBURST_AXES_6,
  STARBURST_AXES_8,
  createStarburst,
  projectSunScreenUv,
  starburstTierConfig,
} from '../src/scripts/hero/starburst.ts';
import { createEnv } from '../src/scripts/hero/env.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readHero = (name) => fs.readFileSync(path.join(repoRoot, 'src/scripts/hero', name), 'utf8');

test('starburst tier config scales cleanly across quality tiers 0..4', () => {
  const t0 = starburstTierConfig(0);
  const t1 = starburstTierConfig(1);
  const t2 = starburstTierConfig(2);
  const t3 = starburstTierConfig(3);
  const t4 = starburstTierConfig(4);

  assert.equal(t0.axes, STARBURST_AXES_6);
  assert.equal(t0.passes, 2);
  assert.equal(t1.axes, STARBURST_AXES_6);
  assert.equal(t1.passes, 3);
  assert.equal(t2.axes, STARBURST_AXES_8);
  assert.equal(t3.axes, STARBURST_AXES_8);
  assert.equal(t4.axes, STARBURST_AXES_8);
  assert.ok(t0.maxWidth < t1.maxWidth && t1.maxWidth < t2.maxWidth && t2.maxWidth < t3.maxWidth);
});

test('projectSunScreenUv maps sun in front, off-screen fade, and behind camera accurately', () => {
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 1, 100000);
  cam.position.set(0, 100, 0);
  cam.lookAt(0, 100, -1000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const uv = new THREE.Vector2();
  const center = projectSunScreenUv(cam, new THREE.Vector3(0, 0, -1), uv);
  assert.equal(center.inFront, true);
  assert.ok(Math.abs(uv.x - 0.5) < 1e-3 && Math.abs(uv.y - 0.5) < 1e-3);
  assert.equal(center.edgeFade, 1);

  const behind = projectSunScreenUv(cam, new THREE.Vector3(0, 0, 1), uv);
  assert.equal(behind.inFront, false);
  assert.equal(behind.edgeFade, 0);
});

test('createStarburst exposes extractPass, compositePass, 5 warmup meshes with unique cache keys, and clean dispose', () => {
  const env = createEnv();
  const cam = new THREE.PerspectiveCamera(45, 1.6, 1, 100000);
  const sb = createStarburst(env, cam, 1);

  assert.ok(sb.extractPass && sb.compositePass);
  assert.equal(sb.extractPass.needsSwap, false);
  assert.equal(sb.compositePass.needsSwap, false);
  assert.equal(sb.warmupMeshes.length, 5);

  const keys = new Set(
    sb.warmupMeshes.map((m) => {
      const mat = m.material;
      assert.equal(typeof mat.customProgramCacheKey, 'function');
      return mat.customProgramCacheKey();
    }),
  );
  assert.equal(keys.size, 5, 'each starburst shader pass must have a distinct customProgramCacheKey');

  // Verify sun probe uses exact sky depth threshold matching sun-rays / clouds-v2 (>= 0.99999)
  const probeFrag = sb.warmupMeshes[0].material.fragmentShader;
  assert.match(probeFrag, /step\(\s*0\.99999\s*,\s*d\s*\)/);

  sb.setDepthTexture(null);
  sb.setQualityTier(0);
  sb.setQualityTier(3);
  sb.setEnabled(false);
  sb.setEnabled(true);
  sb.restored();
  sb.dispose();
});

test('cloud-blur eliminates 4-corner allSky shortcut and clamps Catmull-Rom history to local envelope', () => {
  const src = readHero('cloud-blur.ts');
  assert.doesNotMatch(src, /bool allSky\s*=/, '4-corner allSky shortcut must stay removed so small foreground birds cannot punch holes in clouds');
  assert.match(src, /vec4 envMin = min\(/, 'Catmull-Rom history lookup must clamp against its 5-tap envelope to prevent bright ringing halos');
  assert.match(src, /vec4 envMax = max\(/);
  assert.match(src, /bool hasEdgeContrast = !hasNearOccluder &&/);
});

test('bird-model supports scene depth occlusion and premultiplied alpha for post-cloud overlay', () => {
  const src = readHero('bird-model.ts');
  assert.match(src, /occludedBySceneDepth\(\)/);
  assert.match(src, /setSceneDepth\s*\(/);
  assert.match(src, /blendSrc:\s*THREE\.OneFactor/);
  assert.match(src, /blendDst:\s*THREE\.OneMinusSrcAlphaFactor/);
  assert.match(src, /gl_FragColor = vec4\(outCol \* vOpacity, vOpacity\)/);
});

test('post.ts wires BirdOverlayPass after CloudOverlayPass and brackets UnrealBloomPass with starburst', () => {
  const src = readHero('post.ts');
  const cloudIdx = src.indexOf('new CloudOverlayPass');
  const birdIdx = src.indexOf('new BirdOverlayPass');
  const extractIdx = src.indexOf('composer.addPass(starburst.extractPass)');
  const bloomIdx = src.indexOf('composer.addPass(bloom)');
  const compIdx = src.indexOf('composer.addPass(starburst.compositePass)');
  const outputIdx = src.indexOf('composer.addPass(outputPass)');

  assert.ok(cloudIdx > 0 && birdIdx > cloudIdx, 'BirdOverlayPass must run after CloudOverlayPass');
  assert.ok(extractIdx > birdIdx && bloomIdx > extractIdx, 'starburst.extractPass must run before UnrealBloomPass');
  assert.ok(compIdx > bloomIdx && outputIdx > compIdx, 'starburst.compositePass must run after UnrealBloomPass and before OutputPass');
  assert.match(src, /setBirdOverlay\s*\(/);
});

test('scene.ts uses published realistic eagle rig for both / and /voxel/ and mounts it in BirdOverlayPass', () => {
  const src = readHero('scene.ts');
  assert.doesNotMatch(src, /voxelWorldPromise\.then\(\(v\) => v!\.buildBirdRig/);
  assert.match(src, /post\.setBirdOverlay\(rig\.group\)/);
  assert.match(src, /createStarburst\(env, camera, opts\.quality\)/);
  assert.match(src, /\.\.\.starburst\.warmupMeshes/);
  assert.match(src, /birdRig\?\.setSceneDepth\?\.\(post\.depthTexture, post\.width, post\.height\)/);
});
