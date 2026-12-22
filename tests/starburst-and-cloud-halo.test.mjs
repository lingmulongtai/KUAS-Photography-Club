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
  assert.equal(t0.passes, 3);
  assert.equal(t1.axes, STARBURST_AXES_6);
  assert.equal(t1.passes, 3);
  assert.equal(t2.axes, STARBURST_AXES_8);
  assert.equal(t2.passes, 3);
  assert.equal(t3.axes, STARBURST_AXES_8);
  assert.equal(t3.passes, 3);
  assert.equal(t4.axes, STARBURST_AXES_8);
  assert.equal(t4.passes, 3);
  assert.equal(t4.maxWidth, 1120);
  assert.equal(t4.scale, 0.68);
  assert.ok(t0.maxWidth < t1.maxWidth && t1.maxWidth < t2.maxWidth && t2.maxWidth < t3.maxWidth && t3.maxWidth < t4.maxWidth);
  assert.ok(t0.scale < t1.scale && t1.scale < t2.scale && t2.scale < t3.scale && t3.scale < t4.scale);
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

test('createStarburst exposes extractPass, compositePass, 6 warmup meshes with unique cache keys, and clean dispose', () => {
  const env = createEnv();
  const cam = new THREE.PerspectiveCamera(45, 1.6, 1, 100000);
  const sb = createStarburst(env, cam, 1);

  assert.ok(sb.extractPass && sb.compositePass);
  assert.equal(sb.extractPass.needsSwap, false);
  assert.equal(sb.compositePass.needsSwap, false);
  assert.equal(sb.warmupMeshes.length, 6);

  const keys = new Set(
    sb.warmupMeshes.map((m) => {
      const mat = m.material;
      assert.equal(typeof mat.customProgramCacheKey, 'function');
      return mat.customProgramCacheKey();
    }),
  );
  assert.equal(keys.size, 6, 'each starburst shader pass must have a distinct customProgramCacheKey');
  assert.ok(keys.has('starburst-persist'), 'temporal persistence pass must be included in warmupMeshes');

  // Verify sun probe uses exact sky depth threshold matching sun-rays / clouds-v2 (>= 0.99999)
  const probeFrag = sb.warmupMeshes[0].material.fragmentShader;
  assert.match(probeFrag, /step\(\s*0\.99999\s*,\s*d\s*\)/);

  // Verify extract pass separates sky (stars/meteors + exact Moon-disc mask) from ground (streetlamps/city + distance fade)
  const extractFrag = sb.warmupMeshes[1].material.fragmentShader;
  assert.match(extractFrag, /uViewFromClip/);
  assert.match(extractFrag, /uMoonDirView/);
  assert.match(extractFrag, /uSceneDepth/);
  assert.match(extractFrag, /float orthoMin = min\(hi01, hi23\)/);
  assert.match(extractFrag, /smoothstep\(\s*2600\.0\s*,\s*6200\.0\s*,\s*eyeDist\s*\)/);
  assert.match(extractFrag, /mix\(\s*3\.40\s*,\s*0\.26\s*,\s*night\s*\)/);
  assert.match(extractFrag, /mix\(\s*3\.40\s*,\s*0\.98\s*,\s*night\s*\)/);

  // Verify temporal persistence pass gives instant zero-ghost meteor bursts, smooth star damping,
  // and ~0.80s attack / ~0.20s release on ground to suppress moving car flicker
  const persistFrag = sb.warmupMeshes[2].material.fragmentShader;
  assert.match(persistFrag, /uPrevViewProj/);
  assert.match(persistFrag, /uInvViewProj/);
  assert.match(persistFrag, /if\s*\(\s*isSky\s*\)/);
  assert.match(persistFrag, /isSteadyStar/);
  assert.match(persistFrag, /0\.55\s*\/\s*0\.80/);
  assert.match(persistFrag, /0\.55\s*\/\s*0\.20/);

  // Verify streak pass applies persistence ramp gating on pass 0
  const streakFrag = sb.warmupMeshes[3].material.fragmentShader;
  assert.match(streakFrag, /uApplyRamp/);
  assert.match(streakFrag, /smoothstep\(\s*0\.15\s*,\s*0\.55/);

  // Verify curated road streetlamps carry pinpoint filament cores in lights.ts
  const lightsSrc = readHero('lights.ts');
  assert.match(lightsSrc, /LAMP_SPRITE_FRAGMENT/);
  assert.match(lightsSrc, /varying vec3 vCoreColor/);
  assert.match(lightsSrc, /step\(0\.84,\s*lampHash\)/);
  assert.match(lightsSrc, /smoothstep\(1400\.,\s*3400\.,\s*dist\)/);

  sb.setDepthTexture(null);
  sb.setQualityTier(0);
  sb.setQualityTier(3);
  sb.setQualityTier(4);
  sb.setEnabled(false);
  sb.setEnabled(true);
  sb.restored();
  sb.dispose();
});

test('starburst source, landmark beacons, and campus highlight shaders prevent glare, far beacons, and flicker', () => {
  const sbSrc = readHero('starburst.ts');
  assert.match(sbSrc, /Math\.max\(screenW,\s*screenH\)/, 'ensureSizes must scale off maxDim so portrait phones keep crisp resolution');
  assert.match(sbSrc, /starburst-persist/);
  assert.match(sbSrc, /uViewFromClip/);
  assert.match(sbSrc, /uSceneDepth/);
  assert.match(sbSrc, /uPrevViewProj/);
  assert.match(sbSrc, /smoothstep\(\s*0\.15\s*,\s*0\.55/);

  const landmarksSrc = readHero('landmarks.ts');
  const beaconIdx = landmarksSrc.indexOf('export function buildBeacons');
  assert.ok(beaconIdx > 0);
  const beaconSrc = landmarksSrc.slice(beaconIdx);
  assert.match(beaconSrc, /ENV_GLSL/);
  assert.match(beaconSrc, /hazeTransmittance\(/);
  assert.match(beaconSrc, /smoothstep\(\s*1800\.\s*,\s*7500\.\s*,\s*dist\s*\)/);
  assert.match(beaconSrc, /mix\(\s*1\.8\s*,\s*3\.2/);
  assert.match(beaconSrc, /\*\s*2\.2/);

  const voxelBldSrc = readHero('voxel/voxel-buildings.ts');
  assert.match(voxelBldSrc, /campus\s*\*\s*clamp\(\s*1\.0\s*-\s*uCampusDetail/);
  assert.doesNotMatch(voxelBldSrc, /signedEmit\s*=\s*-\(1\.2\s*\+\s*1\.5\s*\*\s*uCity\)/);

  const bldSrc = readHero('buildings.ts');
  assert.match(bldSrc, /campus\s*\*\s*clamp\(\s*1\.0\s*-\s*uCampusDetail/);
  assert.doesNotMatch(bldSrc, /emit\s*\+=\s*teal\s*\*\s*roofline\s*\*\s*campus\s*\*\s*\(1\.2\s*\+\s*2\.\s*\*\s*uCity\)/);

  const voxelTerrainSrc = readHero('voxel/voxel-terrain.ts');
  assert.match(voxelTerrainSrc, /ring\s*\*\s*uHighlight\s*\*\s*0\.55/);
  assert.doesNotMatch(voxelTerrainSrc, /ring\s*\*\s*uHighlight\s*\*\s*2\.5/);

  const terrainSrc = readHero('terrain.ts');
  assert.match(terrainSrc, /ring\s*\*\s*uHighlight\s*\*\s*0\.55/);
  assert.doesNotMatch(terrainSrc, /ring\s*\*\s*uHighlight\s*\*\s*2\.5/);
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

test('post.ts wires fused pass chain (CloudOverlayPass -> BirdOverlayPass -> starburst.extractPass -> bloom -> sunRays -> FinishShader / FusedFinalPass)', () => {
  const src = readHero('post.ts');
  const cloudIdx = src.indexOf('new CloudOverlayPass');
  const birdIdx = src.indexOf('new BirdOverlayPass');
  const extractIdx = src.indexOf('composer.addPass(starburst.extractPass)');
  const bloomIdx = src.indexOf('composer.addPass(bloom)');
  const raysIdx = src.indexOf('if (sunRaysPass) composer.addPass(sunRaysPass)');
  const finalIdx = src.indexOf('composer.addPass(fusedFinalPass)');

  assert.ok(cloudIdx > 0 && birdIdx > cloudIdx, 'BirdOverlayPass must run after CloudOverlayPass');
  assert.ok(extractIdx > birdIdx && bloomIdx > extractIdx, 'starburst.extractPass must run before UnrealBloomPass');
  assert.ok(raysIdx > bloomIdx && finalIdx > raysIdx, 'sunRaysPass must sit between bloom and FusedFinalPass');
  assert.match(src, /const FinishShader\s*=/, 'FinishShader must define the fused final shader');
  assert.match(src, /starburst\?\.setFusedComposite\?\.\(true\)/, 'post.ts must enable fused composite on starburst');
  assert.doesNotMatch(src, /composer\.addPass\(starburst\.compositePass\)/, 'fused pipeline skips standalone starburst composite pass');
  assert.doesNotMatch(src, /\bSanitizeShader\b/, 'SanitizeShader full-res blit must be removed');
  assert.match(src, /setBirdOverlay\s*\(/);
});

test('starburst fused mode reads scene/overlay/volAtmo sources, skips compositePass draw, and exposes getFusedOutputs()', () => {
  const env = createEnv();
  env.uCity.value = 0.85;
  env.uStars.value = 0.9;
  env.uSunDir.value.set(0, 0.3, -1).normalize();
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 1, 100000);
  cam.position.set(0, 100, 0);
  cam.lookAt(0, 100, -1000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const sb = createStarburst(env, cam, 1);
  const sceneTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const overlayTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 128]), 1, 1);
  const volAtmoTex = new THREE.DataTexture(new Uint8Array([64, 192, 128, 64]), 1, 1);
  const dummyBuf = new THREE.WebGLRenderTarget(1, 1);

  sb.setSceneSources(sceneTex, overlayTex, volAtmoTex, 1);
  sb.setFusedComposite(true);
  sb.extractPass.setSize(1280, 720);

  let currentTarget = null;
  let clearColor = new THREE.Color();
  let clearAlpha = 1;
  let setTargetCalls = 0;
  let renderCalls = 0;
  const renderer = {
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget(rt) { currentTarget = rt; setTargetCalls++; },
    getClearColor: (out) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor(c, a = 1) { clearColor.set(c); clearAlpha = a; },
    clear() {},
    render() { renderCalls++; },
  };

  sb.extractPass.render(renderer, dummyBuf, dummyBuf, 0.016);
  assert.ok(renderCalls > 0, 'extractPass runs sub-res probe/extract/persist/streak/accum');
  const extractMat = sb.warmupMeshes[1].material;
  assert.equal(extractMat.uniforms.tScene.value, sceneTex, 'extract samples supplied tScene');
  assert.equal(extractMat.uniforms.tOverlay.value, overlayTex, 'extract samples supplied tOverlay');
  assert.equal(extractMat.uniforms.uHasOverlay.value, 1);
  assert.equal(extractMat.uniforms.tVolAtmo.value, volAtmoTex, 'extract samples supplied tVolAtmo');
  assert.equal(extractMat.uniforms.uHasVolAtmo.value, 1);
  assert.equal(extractMat.uniforms.uVolAtmoMode.value, 1);

  setTargetCalls = 0;
  renderCalls = 0;
  sb.compositePass.render(renderer, dummyBuf, dummyBuf);
  assert.equal(setTargetCalls, 0, 'fused compositePass binds 0 render targets');
  assert.equal(renderCalls, 0, 'fused compositePass issues 0 draws');

  const out = sb.getFusedOutputs();
  assert.equal(out.active, true);
  assert.ok(out.cityTex instanceof THREE.Texture);
  assert.ok(out.sunVisTex instanceof THREE.Texture);
  assert.ok(out.cityGain > 0.5);
  assert.ok(out.sunActive > 0.5);
  assert.ok(Math.abs(out.aspect - 16 / 9) < 1e-3);

  sb.setEnabled(false);
  assert.equal(sb.getFusedOutputs().active, false);
  assert.equal(sb.getFusedOutputs().cityGain, 0);
  assert.equal(sb.getFusedOutputs().sunActive, 0);

  sceneTex.dispose();
  overlayTex.dispose();
  volAtmoTex.dispose();
  dummyBuf.dispose();
  sb.dispose();
});

test('scene.ts uses published realistic eagle rig for both / and /voxel/ and mounts it in BirdOverlayPass', () => {
  const src = readHero('scene.ts');
  assert.doesNotMatch(src, /voxelWorldPromise\.then\(\(v\) => v!\.buildBirdRig/);
  assert.match(src, /post\.setBirdOverlay\(rig\.group\)/);
  assert.match(src, /createStarburst\(env, camera, opts\.quality\)/);
  assert.match(src, /\.\.\.starburst\.warmupMeshes/);
  assert.match(src, /birdRig\?\.setSceneDepth\?\.\(post\.depthTexture, post\.width, post\.height\)/);
});
