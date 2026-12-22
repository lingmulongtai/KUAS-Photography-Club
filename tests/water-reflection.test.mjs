import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import { createEnv as createLiveEnv, EMPTY_PLANAR_TEX } from '../src/scripts/hero/env.ts';
import {
  computeObliqueClipProjection,
  computeTerrainSunVisibility,
  createWaterReflection,
  pickReflectionSite,
  REFLECTION_SITES,
  shouldRenderPlanarReflection,
} from '../src/scripts/hero/water-reflection.ts';

function loadWaterModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { waterMaterial } from './src/scripts/hero/water.ts';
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

const { createEnv, waterMaterial } = loadWaterModules();

test('computeObliqueClipProjection maps water plane to near clip (-1) and clips submerged geometry', () => {
  const planeY = 85;
  const realCam = new THREE.PerspectiveCamera(40, 16 / 9, 20, 150000);
  realCam.position.set(15000, 180, -3200);
  realCam.lookAt(15000, 140, -6000);
  realCam.updateMatrixWorld(true);
  realCam.updateProjectionMatrix();

  const fwd = new THREE.Vector3();
  realCam.getWorldDirection(fwd);

  const virtCam = new THREE.PerspectiveCamera(40, 16 / 9, 20, 150000);
  virtCam.position.set(realCam.position.x, 2 * planeY - realCam.position.y, realCam.position.z);
  virtCam.up.set(0, 1, 0);
  virtCam.lookAt(virtCam.position.x + fwd.x, virtCam.position.y - fwd.y, virtCam.position.z + fwd.z);
  virtCam.updateMatrixWorld(true);
  virtCam.updateProjectionMatrix();

  const worldPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -planeY);
  const viewPlane = worldPlane.clone().applyMatrix4(virtCam.matrixWorldInverse);
  const oblique = computeObliqueClipProjection(
    virtCam.projectionMatrix,
    new THREE.Vector4(viewPlane.normal.x, viewPlane.normal.y, viewPlane.normal.z, viewPlane.constant),
  );
  const vp = new THREE.Matrix4().multiplyMatrices(oblique, virtCam.matrixWorldInverse);

  const projectZ = (worldPt) => {
    const c = new THREE.Vector4(worldPt.x, worldPt.y, worldPt.z, 1).applyMatrix4(vp);
    return c.z / c.w;
  };

  // Water plane ahead of camera lies cleanly on the oblique near plane (z_ndc = -1).
  const onWaterZ = projectZ(new THREE.Vector3(15000, planeY, -5500));
  assert.ok(Math.abs(onWaterZ + 1) < 1e-4, `water plane z_ndc = ${onWaterZ}`);

  // Mountain peak above water plane stays inside (-1, 1).
  const peakZ = projectZ(new THREE.Vector3(15000, planeY + 420, -6500));
  assert.ok(peakZ > -1 && peakZ < 1, `mountain peak z_ndc = ${peakZ}`);

  // Submerged point below water plane is clipped behind near plane (< -1).
  const submergedZ = projectZ(new THREE.Vector3(15000, planeY - 60, -5500));
  assert.ok(submergedZ < -1, `submerged point z_ndc = ${submergedZ}`);

  // Degenerate view plane behind frustum falls back safely to base projection.
  const fallback = computeObliqueClipProjection(virtCam.projectionMatrix, new THREE.Vector4(0, 0, 1, -1e9));
  assert.deepEqual(Array.from(fallback.elements), Array.from(virtCam.projectionMatrix.elements));
});

test('computeTerrainSunVisibility handles clear basins, blocked ridges, horizon, and grazing crests', () => {
  const origin = { x: 0, y: 85, z: 0 };
  const dir = new THREE.Vector3(1, 0.08, 0).normalize();

  assert.equal(computeTerrainSunVisibility(origin, dir, () => 40), 1);
  assert.equal(computeTerrainSunVisibility(origin, { x: 1, y: 0, z: 0 }, () => 40), 0);
  assert.equal(computeTerrainSunVisibility(origin, { x: 1, y: -0.1, z: 0 }, () => 40), 0);

  // High mountain at d = 3000 m blocks the low 4.6 deg sun.
  const blocked = computeTerrainSunVisibility(origin, dir, (x) => (x > 2500 && x < 4000 ? 600 : 40));
  assert.equal(blocked, 0);

  // Grazing crest just above the angular -0.008..0.02 transition yields partial visibility in (0, 1).
  const raySlope = dir.y / Math.hypot(dir.x, dir.z);
  const grazing = computeTerrainSunVisibility(origin, dir, (x) => origin.y + raySlope * x + 0.005 * x);
  assert.ok(grazing > 0 && grazing < 1, `expected partial grazing visibility, got ${grazing}`);
});

test('pickReflectionSite selects nearby water bodies only below ceiling and above surface', () => {
  const yogo = REFLECTION_SITES.find((s) => s.id === 'yogo');
  const kamo = REFLECTION_SITES.find((s) => s.id === 'kamo');
  assert.ok(yogo && kamo);

  const atYogo = pickReflectionSite({ x: yogo.x + 120, y: yogo.y + 45, z: yogo.z - 80 }, -0.1);
  assert.equal(atYogo?.site.id, 'yogo');
  assert.ok(atYogo && atYogo.weight > 0.9);

  const atKamo = pickReflectionSite({ x: kamo.x, y: kamo.y + 120, z: kamo.z }, -0.2);
  assert.equal(atKamo?.site.id, 'kamo');

  assert.equal(pickReflectionSite({ x: yogo.x, y: yogo.y + 0.2, z: yogo.z }, -0.1), null);
  assert.equal(pickReflectionSite({ x: yogo.x, y: yogo.y + yogo.maxAlt + 100, z: yogo.z }, -0.1), null);
  assert.equal(pickReflectionSite({ x: yogo.x, y: yogo.y + 100, z: yogo.z }, 0.6), null);
  assert.equal(pickReflectionSite({ x: 150000, y: 120, z: 150000 }, -0.1), null);
  // High ridge panoramas (e.g. Shogunzuka) stay outside the low/close kamo mirror envelope.
  assert.equal(pickReflectionSite({ x: 2400, y: 260, z: -200 }, -0.1), null);
});

test('shouldRenderPlanarReflection disables second-scene render during bird flight and camera flight', () => {
  assert.equal(
    shouldRenderPlanarReflection({ enabled: true, quality: 0.85, birdFlying: false, cameraFlight: false, hasSite: true }),
    true,
  );
  assert.equal(
    shouldRenderPlanarReflection({ enabled: true, quality: 1.0, birdFlying: true, cameraFlight: false, hasSite: true }),
    false,
    'bird flight falls back to procedural sky/shore reflection',
  );
  assert.equal(
    shouldRenderPlanarReflection({ enabled: true, quality: 1.0, birdFlying: false, cameraFlight: true, hasSite: true }),
    false,
  );
  assert.equal(
    shouldRenderPlanarReflection({ enabled: false, quality: 1.0, birdFlying: false, cameraFlight: false, hasSite: true }),
    false,
  );
  assert.equal(
    shouldRenderPlanarReflection({ enabled: true, quality: 0.68, birdFlying: false, cameraFlight: false, hasSite: true }),
    false,
    'lite quality skips planar reflection pass',
  );
  assert.equal(
    shouldRenderPlanarReflection({
      enabled: true,
      quality: 0.58,
      birdFlying: false,
      cameraFlight: false,
      hasSite: true,
      allowLiteOverride: true,
    }),
    true,
    'allowLiteOverride unlocks planar reflection pass for live preset upgrade from lite startup',
  );
  assert.equal(
    shouldRenderPlanarReflection({
      enabled: true,
      quality: 0.58,
      birdFlying: true,
      cameraFlight: false,
      hasSite: true,
      allowLiteOverride: true,
    }),
    false,
    'allowLiteOverride still defers to bird flight policy',
  );
  assert.equal(
    shouldRenderPlanarReflection({ enabled: true, quality: 1.0, birdFlying: false, cameraFlight: false, hasSite: false }),
    false,
  );
});

test('water.ts and regional-ground.ts keep sea shaders synchronized with textureLod, uWaterSunOrigin, and uPlanarTol', () => {
  const waterSrc = readFileSync(new URL('../src/scripts/hero/water.ts', import.meta.url), 'utf8');
  const groundSrc = readFileSync(new URL('../src/scripts/hero/regional-ground.ts', import.meta.url), 'utf8');
  assert.match(waterSrc, /textureLod\(uPlanarTex,/);
  assert.doesNotMatch(waterSrc, /texture2D\(uPlanarTex,/);
  assert.match(waterSrc, /uniform\s+vec2\s+uWaterSunOrigin;/);
  assert.match(waterSrc, /uniform\s+float\s+uPlanarTol;/);
  assert.match(groundSrc, /textureLod\(uPlanarTex,/);
  assert.match(groundSrc, /uWaterSunOrigin/);
  assert.match(groundSrc, /uWaterSunVis/);
  assert.match(groundSrc, /seaUnresolved/);
});

test('waterMaterial declares planar reflection/occlusion uniforms and samples derivatives before discard/branches', () => {
  const env = createEnv();
  const mat = waterMaterial(env, { uRoads: { value: null }, uRoadsOn: { value: 0 } }, 0.35, true);
  assert.ok(mat.uniforms.uWaterSunVis);
  assert.ok(mat.uniforms.uPlanarTex);
  assert.ok(mat.uniforms.uPlanarMix);
  assert.ok(mat.uniforms.uPlanarVP);
  assert.doesNotMatch(mat.vertexShader, /varying\s+vec4\s+vReflClip;/);
  assert.match(mat.fragmentShader, /uniform\s+mat4\s+uPlanarVP;/);
  assert.match(mat.fragmentShader, /uniform\s+float\s+uWaterSunVis;/);
  assert.match(mat.fragmentShader, /uniform\s+sampler2D\s+uPlanarTex;/);
  assert.match(mat.fragmentShader, /blendPlanarReflection\s*\(/);

  const mainIdx = mat.fragmentShader.indexOf('void main()');
  const mainBody = mat.fragmentShader.slice(mainIdx);
  const dFdxIdx = mainBody.indexOf('dFdx(');
  const dFdyIdx = mainBody.indexOf('dFdy(');
  const firstIfIdx = mainBody.indexOf('if (');
  const discardIdx = mainBody.indexOf('discard;');
  assert.ok(dFdxIdx > 0 && dFdyIdx > 0);
  assert.ok(dFdxIdx < firstIfIdx && dFdyIdx < firstIfIdx, 'derivatives precede any if branch in main()');
  assert.ok(dFdxIdx < discardIdx && dFdyIdx < discardIdx, 'derivatives precede discard in main()');
  mat.dispose();
});

test('waterReflection smoothly decays on Tier 0 setBudget(0, 0) without extra renders, preserves texture until faded, and ramps back in on Tier 1', () => {
  const env = createLiveEnv();
  env.uSunDir.value.set(0.3, 0.5, 0.8).normalize();
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  let renderCalls = 0;
  let currentTarget = null;
  const renderer = {
    shadowMap: { enabled: true },
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => { currentTarget = rt; },
    render: () => { renderCalls++; },
  };
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 150000);
  cam.position.set(15500, 180, -3200);
  cam.lookAt(15500, 140, -6000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const refl = createWaterReflection(renderer, scene, env, 1.0, sky, celestial);
  refl.setBudget(0.35, 640);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1);
  const liveTex = env.uPlanarTex.value;
  assert.notEqual(liveTex, EMPTY_PLANAR_TEX);
  const fullMix = env.uPlanarMix.value;
  assert.ok(fullMix > 0.7, `expected full planar mix at Biwa, got ${fullMix}`);

  // Drop Tier 1 -> Tier 0 via setBudget(0, 0): decays smoothly without rendering a new pass and preserves liveTex until <= 0.01.
  refl.setBudget(0, 0);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1, 'no reflection pass rendered when budget disabled');
  assert.ok(Math.abs(env.uPlanarMix.value - (fullMix - 0.12)) < 1e-6);
  assert.equal(env.uPlanarTex.value, liveTex, 'preserves existing reflection texture while fading out');

  // Continue fading with enabled=false (matching scene.ts Tier 0) until faded to 0.
  let prevMix = env.uPlanarMix.value;
  for (let i = 0; i < 8; i++) {
    refl.update(cam, 1280, 720, 1, () => 40, false, false);
    assert.ok(env.uPlanarMix.value <= prevMix);
    prevMix = env.uPlanarMix.value;
  }
  assert.equal(renderCalls, 1, 'zero extra renders across entire tier-0 fade-out');
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX, 'swaps to EMPTY_PLANAR_TEX once faded to 0');

  // Re-enable Tier 0 -> Tier 1: renders fresh reflection and smoothly ramps uPlanarMix back up instead of popping.
  refl.setBudget(0.35, 640);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 2, 'forces a fresh reflection render on re-enable');
  assert.equal(env.uPlanarTex.value, liveTex);
  assert.ok(Math.abs(env.uPlanarMix.value - 0.12) < 1e-6, `expected gradual fade-in, got ${env.uPlanarMix.value}`);

  for (let i = 0; i < 8; i++) {
    refl.update(cam, 1280, 720, 1, () => 40, true, false);
  }
  assert.ok(Math.abs(env.uPlanarMix.value - fullMix) < 1e-4);

  // Mid-fade invalidate() immediately clears mix and texture.
  refl.setBudget(0, 0);
  refl.update(cam, 1280, 720, 1, () => 40, false, false);
  assert.ok(env.uPlanarMix.value > 0.5);
  refl.invalidate();
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);
});

test('waterReflection setBudget allowLiteOverride unlocks planar reflection live from lite startup and decays cleanly when cleared', () => {
  const env = createLiveEnv();
  env.uSunDir.value.set(0.3, 0.5, 0.8).normalize();
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  let renderCalls = 0;
  let currentTarget = null;
  const renderer = {
    shadowMap: { enabled: true },
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => { currentTarget = rt; },
    render: () => { renderCalls++; },
  };
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 150000);
  cam.position.set(15500, 180, -3200);
  cam.lookAt(15500, 140, -6000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  // Lite startup (quality = 0.58 < 0.75) skips planar reflection by default.
  const refl = createWaterReflection(renderer, scene, env, 0.58, sky, celestial);
  refl.setBudget(0.32, 512);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 0);
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);

  // Live preset upgrade sets allowLiteOverride = true -> unlocks planar reflection smoothly.
  refl.setBudget(0.42, 768, true);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1, 'renders planar reflection when allowLiteOverride is true');
  const liveTex = env.uPlanarTex.value;
  assert.notEqual(liveTex, EMPTY_PLANAR_TEX);
  assert.ok(Math.abs(env.uPlanarMix.value - 0.12) < 1e-6, 'ramps in smoothly after lite block');
  for (let i = 0; i < 8; i++) {
    refl.update(cam, 1280, 720, 1, () => 40, true, false);
  }
  const fullMix = env.uPlanarMix.value;
  assert.ok(fullMix > 0.7, `reaches full planar mix after live upgrade, got ${fullMix}`);

  // Bird flight still suspends planar reflection even with allowLiteOverride = true.
  const rendersBeforeFlight = renderCalls;
  refl.update(cam, 1280, 720, 1, () => 40, true, true);
  assert.equal(renderCalls, rendersBeforeFlight);
  assert.ok(env.uPlanarMix.value < fullMix);

  // Clearing allowLiteOverride smoothly decays back to procedural reflection without extra renders.
  refl.setBudget(0.32, 512, false);
  const rendersBeforeClear = renderCalls;
  for (let i = 0; i < 10; i++) {
    refl.update(cam, 1280, 720, 1, () => 40, true, false);
  }
  assert.equal(renderCalls, rendersBeforeClear);
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);
});
