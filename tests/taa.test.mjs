import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';

import {
  HALTON_2_3_8,
  applyProjectionJitter,
  createTaaPass,
  parseTaaMode,
  resolveTaaConfig,
  restoreProjectionJitter,
} from '../src/scripts/hero/taa.ts';

test('parseTaaMode & resolveTaaConfig pick TAA 1.0x on desktop Tier 2-4, TSR-lite on mobile/Tier 1, and off on Tier 0 / reducedMotion', () => {
  assert.equal(parseTaaMode(null), 'auto');
  assert.equal(parseTaaMode('off'), 'off');
  assert.equal(parseTaaMode('0'), 'off');
  assert.equal(parseTaaMode('taa'), 'taa');
  assert.equal(parseTaaMode('tsr'), 'tsr');
  assert.equal(parseTaaMode('upscale'), 'tsr');

  // Reduced motion always disables sub-pixel jitter
  assert.equal(resolveTaaConfig('auto', 4, false, true).enabled, false);
  assert.equal(resolveTaaConfig('taa', 4, false, true).enabled, false);
  assert.equal(resolveTaaConfig('tsr', 3, true, true).enabled, false);

  // Explicit off
  assert.equal(resolveTaaConfig('off', 3, false, false).enabled, false);

  // Desktop auto policy
  assert.equal(resolveTaaConfig('auto', 0, false, false).enabled, false);
  const deskLow = resolveTaaConfig('auto', 1, false, false);
  assert.equal(deskLow.enabled, true);
  assert.ok(deskLow.renderScale < 0.9, 'desktop Tier 1 uses TSR-lite upscale');
  const deskHigh = resolveTaaConfig('auto', 3, false, false);
  assert.equal(deskHigh.enabled, true);
  assert.equal(deskHigh.renderScale, 1.0);
  const deskUltra = resolveTaaConfig('auto', 4, false, false);
  assert.equal(deskUltra.enabled, true);
  assert.equal(deskUltra.renderScale, 1.0);

  // Mobile auto policy -> TSR-lite upscale (saves ~36% shaded pixels)
  const mobHigh = resolveTaaConfig('auto', 3, true, false);
  assert.equal(mobHigh.enabled, true);
  assert.equal(mobHigh.renderScale, 0.8);
  assert.equal(resolveTaaConfig('auto', 0, true, false).enabled, false);
});

test('HALTON_2_3_8 and applyProjectionJitter shift UV by exact (+jx/W, +jy/H) and restore bit-identically', () => {
  assert.equal(HALTON_2_3_8.length, 8);
  for (const [jx, jy] of HALTON_2_3_8) {
    assert.ok(jx >= -0.5 && jx < 0.5, `jx out of [-0.5, 0.5): ${jx}`);
    assert.ok(jy >= -0.5 && jy < 0.5, `jy out of [-0.5, 0.5): ${jy}`);
  }

  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 200000);
  cam.position.set(120, 80, 400);
  cam.lookAt(0, 40, -600);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const origElems = Array.from(cam.projectionMatrix.elements);
  const worldPt = new THREE.Vector3(64, 52, -420);
  const baseNdc = worldPt.clone().project(cam);
  const baseUvX = baseNdc.x * 0.5 + 0.5;
  const baseUvY = baseNdc.y * 0.5 + 0.5;

  const inW = 1024;
  const inH = 576;
  const [jx, jy] = HALTON_2_3_8[3];
  const [m20, m21] = applyProjectionJitter(cam.projectionMatrix, jx, jy, inW, inH);
  const jitNdc = worldPt.clone().project(cam);
  const jitUvX = jitNdc.x * 0.5 + 0.5;
  const jitUvY = jitNdc.y * 0.5 + 0.5;

  assert.ok(Math.abs((jitUvX - baseUvX) - jx / inW) < 1e-6, 'UV X shift matches +jx/inW');
  assert.ok(Math.abs((jitUvY - baseUvY) - jy / inH) < 1e-6, 'UV Y shift matches +jy/inH');

  restoreProjectionJitter(cam.projectionMatrix, m20, m21);
  assert.deepEqual(Array.from(cam.projectionMatrix.elements), origElems, 'projectionMatrix restores bit-identically');
});

test('createTaaPass computes exact camera-relative uReprojMatrix for stationary/moving cameras and auto-resets on teleport/FOV change', () => {
  const dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  const taa = createTaaPass(dummyTex, dummyTex);
  taa.setConfig({ enabled: true, renderScale: 0.8, sharpness: 0.34 });
  taa.setSize(1280, 720);

  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 250000);
  cam.position.set(365000, 1200, -71200);
  cam.lookAt(365000, 900, -73200);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const fakeRenderer = {
    _rt: null,
    autoClear: true,
    getRenderTarget() { return this._rt; },
    setRenderTarget(rt) { this._rt = rt; },
    render() {},
  };
  const fakeSceneRt = new THREE.WebGLRenderTarget(1024, 576, { type: THREE.HalfFloatType });

  // Frame 0 (reset): no jitter applied, uReset === 1, allocates 2 history targets at 1280x720
  const saved0 = taa.beginSceneJitter(cam, 1024, 576);
  assert.equal(saved0.applied, false, 'seed frame 0 uses zero jitter');
  taa.endSceneJitter(cam, saved0);
  taa.resolve(fakeRenderer, fakeSceneRt, 0);
  assert.equal(taa.material.uniforms.uReset.value, 1);
  assert.equal(taa.getRenderTargetBytes(), 1280 * 720 * 8 * 2);

  // Frame 1 (stationary camera at far=250,000 m): jitter applied, uReprojMatrix === Identity to 1e-6
  const saved1 = taa.beginSceneJitter(cam, 1024, 576);
  assert.equal(saved1.applied, true);
  taa.endSceneJitter(cam, saved1);
  taa.resolve(fakeRenderer, fakeSceneRt, 0);
  assert.equal(taa.material.uniforms.uReset.value, 0);
  const idMat = taa.material.uniforms.uReprojMatrix.value;
  for (let i = 0; i < 16; i++) {
    const expected = i % 5 === 0 ? 1 : 0;
    assert.ok(Math.abs(idMat.elements[i] - expected) < 1e-6, `stationary reproj[${i}] expected ${expected}, got ${idMat.elements[i]}`);
  }

  // Frame 2 (camera translates + rotates smoothly): verify 3D point reprojects from currClip -> prevClip accurately!
  const testPt = new THREE.Vector3(365180, 980, -72100);
  const prevNdc = testPt.clone().project(cam);

  cam.position.set(365008, 1202, -71212);
  cam.lookAt(365025, 895, -73210);
  cam.updateMatrixWorld(true);
  const currNdc = testPt.clone().project(cam);

  const saved2 = taa.beginSceneJitter(cam, 1024, 576);
  taa.endSceneJitter(cam, saved2);
  taa.resolve(fakeRenderer, fakeSceneRt, 0.4);
  assert.equal(taa.material.uniforms.uReset.value, 0);

  const reproj = taa.material.uniforms.uReprojMatrix.value;
  const clip4 = new THREE.Vector4(currNdc.x, currNdc.y, currNdc.z, 1.0).applyMatrix4(reproj);
  const outX = clip4.x / clip4.w;
  const outY = clip4.y / clip4.w;
  assert.ok(Math.abs(outX - prevNdc.x) < 1e-5, `reprojected X mismatch: ${outX} vs ${prevNdc.x}`);
  assert.ok(Math.abs(outY - prevNdc.y) < 1e-5, `reprojected Y mismatch: ${outY} vs ${prevNdc.y}`);

  // Frame 3 (camera teleport > 250 m): auto-resets cleanly with zero jitter
  cam.position.set(0, 220, 0);
  cam.updateMatrixWorld(true);
  const saved3 = taa.beginSceneJitter(cam, 1024, 576);
  assert.equal(saved3.applied, false, 'teleport auto-resets without jitter');
  taa.endSceneJitter(cam, saved3);
  taa.resolve(fakeRenderer, fakeSceneRt, 0);
  assert.equal(taa.material.uniforms.uReset.value, 1);

  // Frame 4 (FOV switch 45 -> 20 deg): auto-resets cleanly
  cam.fov = 20;
  cam.updateProjectionMatrix();
  const saved4 = taa.beginSceneJitter(cam, 1024, 576);
  assert.equal(saved4.applied, false, 'FOV change auto-resets cleanly');
  taa.endSceneJitter(cam, saved4);
  taa.resolve(fakeRenderer, fakeSceneRt, 0);
  assert.equal(taa.material.uniforms.uReset.value, 1);

  // Disabling TAA immediately disposes both history targets (0 B VRAM)
  taa.setConfig({ enabled: false, renderScale: 1.0, sharpness: 0.18 });
  assert.equal(taa.getRenderTargetBytes(), 0);
  assert.equal(taa.outputTexture, null);

  fakeSceneRt.dispose();
  taa.dispose();
  dummyTex.dispose();
});

test('taa.ts & post.ts shader hygiene and display-resolution uDepthRes contract hold cleanly', () => {
  const taaSrc = fs.readFileSync(path.resolve('src/scripts/hero/taa.ts'), 'utf8');
  const shaderStart = taaSrc.indexOf('fragmentShader:');
  const shaderBody = taaSrc.slice(shaderStart).replace(/\/\/[^\n]*/g, '');
  assert.match(shaderBody, /vec3 karisCompress\(/);
  assert.match(shaderBody, /vec3 clipAabb\(/);
  assert.match(shaderBody, /vec3 sampleHistoryCatmullRom\(/);
  assert.match(shaderBody, /unjitteredDepthUv = \(vec2\(bestTc\) \+ 0\.5 - uCurrJitterPx\)/);
  assert.doesNotMatch(shaderBody, /\bdFd[xy]\s*\(/);
  assert.doesNotMatch(shaderBody, /\bdiscard\b/);
  assert.doesNotMatch(shaderBody, /\bpow\s*\(/);

  // post.ts keeps width/height pinned to displayW/displayH so clouds & bird uDepthRes normalize gl_FragCoord accurately under TSR-lite
  const postSrc = fs.readFileSync(path.resolve('src/scripts/hero/post.ts'), 'utf8');
  assert.match(postSrc, /get width\(\) \{ return displayW; \}/);
  assert.match(postSrc, /get height\(\) \{ return displayH; \}/);
  assert.match(postSrc, /pushOffscreen\(taa\.mesh\);/);
  assert.match(postSrc, /taa\.endSceneJitter\(camera, savedJitter\);/);
});
