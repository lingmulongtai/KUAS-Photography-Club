import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  MIST_ZONES,
  computeAuroraIntensity,
  computeMistZoneWeights,
  createVolumetricAtmosphere,
} from '../src/scripts/hero/volumetric-atmosphere.ts';

function createMockRenderer() {
  let currentTarget = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1;
  const calls = {
    setRenderTarget: [],
    render: [],
    clear: 0,
    checkFramebufferStatus: 0,
  };
  const gl = {
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    checkFramebufferStatus() {
      calls.checkFramebufferStatus++;
      return 0x8cd5;
    },
  };
  const renderer = {
    autoClear: true,
    debug: { checkShaderErrors: true, onShaderError: null },
    getRenderTarget() {
      return currentTarget;
    },
    setRenderTarget(target) {
      currentTarget = target;
      calls.setRenderTarget.push(target);
    },
    getClearColor(out) {
      return out.copy(clearColor);
    },
    getClearAlpha() {
      return clearAlpha;
    },
    setClearColor(color, alpha = 1) {
      clearColor.set(color);
      clearAlpha = alpha;
    },
    clear() {
      calls.clear++;
    },
    render(scene, camera) {
      calls.render.push({ scene, camera, target: currentTarget });
    },
    getContext() {
      return gl;
    },
  };
  return { renderer, calls, gl };
}

function makeCamera(x = 0, y = 260, z = 0) {
  const cam = new THREE.PerspectiveCamera(50, 16 / 9, 1, 200000);
  cam.position.set(x, y, z);
  cam.lookAt(x, y - 20, z - 1000);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  return cam;
}

test('MIST_ZONES exposes exact 5 geographic mist zones with valid coordinates and slabs', () => {
  assert.equal(MIST_ZONES.length, 5);
  const byId = Object.fromEntries(MIST_ZONES.map((z) => [z.id, z]));

  assert.equal(byId.kameoka.x, -17100);
  assert.equal(byId.kameoka.z, -1550);
  assert.equal(byId.kameoka.yawDeg, -34);
  assert.equal(byId.kameoka.semiX, 6600);
  assert.equal(byId.kameoka.semiZ, 4200);
  assert.equal(byId.kameoka.slabMinY, 92);
  assert.equal(byId.kameoka.slabMaxY, 238);
  assert.equal(byId.kameoka.density, 0.00128);
  assert.equal(byId.kameoka.maxOpacity, 0.56);
  assert.equal(byId.kameoka.radius, 34000);
  assert.equal(byId.kameoka.inKansai, true);
  assert.equal(byId.kameoka.duskRiver, false);

  assert.equal(byId.sonobe.x, -23400);
  assert.equal(byId.sonobe.z, -9100);
  assert.equal(byId.sonobe.yawDeg, -42);
  assert.equal(byId.sonobe.semiX, 5600);
  assert.equal(byId.sonobe.semiZ, 3200);
  assert.equal(byId.sonobe.slabMinY, 115);
  assert.equal(byId.sonobe.slabMaxY, 248);
  assert.equal(byId.sonobe.density, 0.00118);
  assert.equal(byId.sonobe.maxOpacity, 0.52);
  assert.equal(byId.sonobe.radius, 38000);
  assert.equal(byId.sonobe.inKansai, true);
  assert.equal(byId.sonobe.duskRiver, false);

  assert.equal(byId.hozukyo.x, -10100);
  assert.equal(byId.hozukyo.z, -1350);
  assert.equal(byId.hozukyo.yawDeg, 14);
  assert.equal(byId.hozukyo.semiX, 3200);
  assert.equal(byId.hozukyo.semiZ, 950);
  assert.equal(byId.hozukyo.slabMinY, 42);
  assert.equal(byId.hozukyo.slabMaxY, 152);
  assert.equal(byId.hozukyo.density, 0.0011);
  assert.equal(byId.hozukyo.maxOpacity, 0.48);
  assert.equal(byId.hozukyo.radius, 18000);
  assert.equal(byId.hozukyo.inKansai, true);
  assert.equal(byId.hozukyo.duskRiver, true);

  assert.equal(byId.kamo.x, 1050);
  assert.equal(byId.kamo.z, -750);
  assert.equal(byId.kamo.yawDeg, 0);
  assert.equal(byId.kamo.semiX, 520);
  assert.equal(byId.kamo.semiZ, 3400);
  assert.equal(byId.kamo.slabMinY, 30);
  assert.equal(byId.kamo.slabMaxY, 90);
  assert.equal(byId.kamo.density, 0.00085);
  assert.equal(byId.kamo.maxOpacity, 0.34);
  assert.equal(byId.kamo.radius, 14000);
  assert.equal(byId.kamo.inKansai, true);
  assert.equal(byId.kamo.duskRiver, true);

  const expectedFuji = toLocal(35.506, 138.755);
  assert.ok(Math.abs(byId.kawaguchiko.x - expectedFuji.x) < 1e-6);
  assert.ok(Math.abs(byId.kawaguchiko.z - expectedFuji.z) < 1e-6);
  assert.equal(byId.kawaguchiko.yawDeg, -18);
  assert.equal(byId.kawaguchiko.semiX, 4600);
  assert.equal(byId.kawaguchiko.semiZ, 2600);
  assert.equal(byId.kawaguchiko.slabMinY, 790);
  assert.equal(byId.kawaguchiko.slabMaxY, 880);
  assert.equal(byId.kawaguchiko.density, 0.00105);
  assert.equal(byId.kawaguchiko.maxOpacity, 0.44);
  assert.equal(byId.kawaguchiko.radius, 36000);
  assert.equal(byId.kawaguchiko.inKansai, false);
  assert.equal(byId.kawaguchiko.duskRiver, false);
});

test('computeAuroraIntensity enforces strict Hokkaido winter clear-night geographic and atmospheric gates', () => {
  // Strictly 0 south of Hokkaido even under ideal clear winter night conditions.
  for (const [city, lat] of [
    ['Kyoto', 35.0],
    ['Osaka', 34.7],
    ['Tokyo', 35.7],
    ['Sendai', 38.3],
    ['Okinawa', 26.2],
    ['Aomori border', 41.19],
  ]) {
    assert.equal(
      computeAuroraIntensity(lat, 0.9, 1.0, 0.05),
      0,
      `${city} (${lat}N) must never show aurora`,
    );
  }

  // Strictly 0 in Sapporo/Hakodate during daytime, summer, or overcast skies.
  for (const lat of [41.76, 42.78, 43.06]) {
    assert.equal(computeAuroraIntensity(lat, 0.8, 0.0, 0.1), 0, 'daytime uStars=0');
    assert.equal(computeAuroraIntensity(lat, 0.8, 0.65, 0.1), 0, 'twilight boundary uStars=0.65');
    assert.equal(computeAuroraIntensity(lat, 0.0, 0.95, 0.1), 0, 'summer uSnow=0');
    assert.equal(computeAuroraIntensity(lat, 0.25, 0.95, 0.1), 0, 'snow boundary uSnow=0.25');
    assert.equal(computeAuroraIntensity(lat, 0.8, 0.95, 0.6), 0, 'overcast cloudCover=0.6');
    assert.equal(computeAuroraIntensity(lat, 0.8, 0.95, 0.45), 0, 'cloud boundary cloudCover=0.45');
  }

  // Strictly positive in Hokkaido on clear winter nights with expected latitudinal ramp.
  const hakodate = computeAuroraIntensity(41.76, 0.8, 0.95, 0.1);
  const chitose = computeAuroraIntensity(42.78, 0.8, 0.95, 0.1);
  const sapporo = computeAuroraIntensity(43.06, 0.8, 0.95, 0.1);
  assert.ok(hakodate > 0.7 && hakodate < 0.85, `Hakodate expected ~0.784, got ${hakodate}`);
  assert.ok(Math.abs(hakodate - 0.784) < 0.01, `Hakodate latGate ~0.784, got ${hakodate}`);
  assert.equal(chitose, 1.0, 'New Chitose reaches full aurora intensity');
  assert.equal(sapporo, 1.0, 'Sapporo reaches full aurora intensity');

  // Non-finite safety.
  assert.equal(computeAuroraIntensity(NaN, 0.8, 0.95, 0.1), 0);
  assert.equal(computeAuroraIntensity(43.06, Infinity, 0.95, 0.1), 0);
});

test('computeMistZoneWeights peaks at dawn/dusk/rain hotspots and returns empty at clear Kyoto midday & midnight', () => {
  // 1. Kameoka Terrace autumn dawn (06:30): peaks strongly with kameoka nearest + hozukyo 2nd.
  const kameokaDawn = computeMistZoneWeights({
    camWorldX: -16200,
    camWorldZ: -1500,
    clockHour: 6.5,
    uAutumn: 1.0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.equal(kameokaDawn.length, 3);
  assert.equal(kameokaDawn[0].zone.id, 'kameoka');
  assert.equal(kameokaDawn[1].zone.id, 'hozukyo');
  assert.equal(kameokaDawn[2].zone.id, 'sonobe');
  assert.ok(kameokaDawn[0].weight >= 1.0 && kameokaDawn[0].weight <= 1.09, `autumn dawn kameoka weight ${kameokaDawn[0].weight}`);

  // 07:30 morning mist lifts gracefully relative to 06:30 peak.
  const kameokaMorning = computeMistZoneWeights({
    camWorldX: -16200,
    camWorldZ: -1500,
    clockHour: 7.5,
    uAutumn: 1.0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.ok(kameokaMorning[0].weight < kameokaDawn[0].weight * 0.72, `07:30 mist should lift gracefully: ${kameokaMorning[0].weight}`);

  // Summer dawn stays weaker than autumn dawn.
  const kameokaSummerDawn = computeMistZoneWeights({
    camWorldX: -16200,
    camWorldZ: -1500,
    clockHour: 6.5,
    uAutumn: 0,
    uSummer: 1.0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.ok(kameokaSummerDawn[0].weight < kameokaDawn[0].weight);

  // 2. Kamo River dawn (06:00) & dusk (18:15).
  const kamoDawn = computeMistZoneWeights({
    camWorldX: 1100,
    camWorldZ: -700,
    clockHour: 6.0,
    uAutumn: 0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.ok(kamoDawn.length >= 1 && kamoDawn.length <= 3);
  assert.equal(kamoDawn[0].zone.id, 'kamo');
  assert.ok(kamoDawn[0].weight >= 0.9);

  const kamoDusk = computeMistZoneWeights({
    camWorldX: 1100,
    camWorldZ: -700,
    clockHour: 18.25,
    uAutumn: 0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.ok(kamoDusk.length >= 1);
  assert.equal(kamoDusk[0].zone.id, 'kamo');
  assert.ok(kamoDusk[0].weight > 0.3 && kamoDusk[0].weight <= 0.4, `dusk river mist ${kamoDusk[0].weight}`);
  // Non-duskRiver kameoka must NOT activate at clear dusk even when standing inside Kameoka Basin.
  const kameokaDusk = computeMistZoneWeights({
    camWorldX: -16950,
    camWorldZ: -1450,
    clockHour: 18.25,
    uAutumn: 1.0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: true,
  });
  assert.ok(kameokaDusk.every((entry) => entry.zone.duskRiver), 'only duskRiver zones activate at clear dusk');

  // 3. Mt. Fuji / Kawaguchiko morning (06:30, inKansai: false).
  const fujiPos = toLocal(35.492, 138.768);
  const fujiMorning = computeMistZoneWeights({
    camWorldX: fujiPos.x + 1200,
    camWorldZ: fujiPos.z - 800,
    clockHour: 6.5,
    uAutumn: 0.5,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 4.5e-5,
    inKansai: false,
  });
  assert.equal(fujiMorning.length, 1);
  assert.equal(fujiMorning[0].zone.id, 'kawaguchiko');
  assert.ok(fujiMorning[0].weight >= 0.99);

  // 4. Rainy weather midday (fogDensity = 7.5e-5) activates mist zones.
  const rainyMidday = computeMistZoneWeights({
    camWorldX: -10000,
    camWorldZ: -1300,
    clockHour: 13.0,
    uAutumn: 0,
    uSummer: 0,
    uSnow: 0,
    fogDensity: 7.5e-5,
    inKansai: true,
  });
  assert.equal(rainyMidday.length, 3);
  assert.equal(rainyMidday[0].zone.id, 'hozukyo');
  assert.ok(rainyMidday[0].weight > 0.55);

  // 5. Kyoto clear midday (12..16) and clear midnight (22:00) MUST return empty list.
  for (const hour of [12.0, 13.0, 14.5, 16.0, 22.0, 1.5]) {
    const res = computeMistZoneWeights({
      camWorldX: 1050,
      camWorldZ: -750,
      clockHour: hour,
      uAutumn: 1.0,
      uSummer: 0,
      uSnow: 0.5,
      fogDensity: 4.5e-5,
      inKansai: true,
    });
    assert.equal(res.length, 0, `expected 0 active mist zones at clear ${hour}:00`);
  }
});

test('createVolumetricAtmosphere uses lazy FBO allocation, 0 overhead when inactive, clean restored(), and 3 warmup meshes', () => {
  const env = createEnv();
  const camera = makeCamera(1050, 220, -750);
  const { renderer, calls } = createMockRenderer();

  // Verify warmupMeshes before any rendering.
  const pass = createVolumetricAtmosphere(env, camera);
  assert.equal(pass.enabled, true);
  assert.equal(pass.active, false);
  assert.equal(pass.outputTexture, null);
  assert.equal(pass.warmupMeshes.length, 3);
  assert.equal(pass.mistWarmupMeshes.length, 2);
  assert.equal(pass.auroraWarmupMeshes.length, 1);
  assert.match(pass.warmupMeshes[0].material.fragmentShader, /localCap/);
  assert.match(pass.warmupMeshes[0].material.fragmentShader, /capSum \+= zp\.y \* sZ/);

  const cacheKeys = pass.warmupMeshes.map((mesh) => {
    assert.equal(mesh.frustumCulled, false);
    const mat = mesh.material;
    assert.ok(typeof mat.customProgramCacheKey === 'function');
    return mat.customProgramCacheKey();
  });
  assert.deepEqual(cacheKeys, ['vol-atmo-mist', 'vol-atmo-aurora', 'vol-atmo-blur']);
  // Dummy 1x1 textures bound at init so preparePasses() warms safely before any FBO exists.
  for (const mesh of pass.warmupMeshes) {
    assert.ok(mesh.material.uniforms.uSceneDepth.value instanceof THREE.Texture);
  }
  assert.ok(pass.warmupMeshes[2].material.uniforms.uSrc.value instanceof THREE.Texture);

  // Kyoto clear midday: inactive -> ZERO renderer calls and ZERO FBO allocations.
  pass.setSize(1920, 1080);
  pass.updateContext({
    camera,
    clockHour: 13.0,
    latDeg: 35.0,
    cloudCover: 0.15,
    cloudWindX: 0.2,
    cloudWindZ: 0.1,
    inKansai: true,
    originX: 0,
    originZ: 0,
    scaleX: 1,
    scaleZ: 1,
    time: 12.5,
    reducedMotion: false,
  });
  assert.equal(pass.active, false);
  assert.equal(pass.auroraIntensity, 0);
  assert.equal(pass.outputTexture, null);

  pass.render(renderer);
  assert.equal(calls.setRenderTarget.length, 0, 'no setRenderTarget when inactive');
  assert.equal(calls.render.length, 0, 'no draw calls when inactive');
  assert.equal(calls.clear, 0, 'no clear when inactive');
  assert.equal(pass.outputTexture, null);

  // Activate Mode 0 (Kameoka dawn mist, 2-pass blur -> 3 renders: mist + blurH + blurV).
  env.uAutumn.value = 1.0;
  pass.updateContext({
    camera,
    clockHour: 6.5,
    latDeg: 35.0,
    cloudCover: 0.1,
    cloudWindX: 0.5,
    cloudWindZ: -0.2,
    inKansai: true,
    originX: 0,
    originZ: 0,
    scaleX: 1,
    scaleZ: 1,
    time: 20.0,
    reducedMotion: false,
  });
  assert.equal(pass.active, true);
  assert.equal(pass.mode, 0);
  pass.render(renderer);
  assert.equal(calls.render.length, 3, '2-pass blur performs 1 raymarch + 2 blur passes');
  assert.ok(pass.outputTexture instanceof THREE.Texture);
  assert.ok(pass.outputRes.x > 1 && pass.outputRes.y > 1);
  assert.ok(pass.outputRes.x * pass.outputRes.y <= 385_000, 'bounded by volAtmoMaxPixels');

  // Inspect lazily allocated targets: HalfFloatType, LinearFilter, no depth/stencil.
  const firstTargets = [...new Set(calls.render.map((r) => r.target))];
  assert.equal(firstTargets.length, 2, 'exactly 2 lazy FBO targets (targetA, targetB)');
  for (const rt of firstTargets) {
    assert.ok(rt instanceof THREE.WebGLRenderTarget);
    assert.equal(rt.texture.type, THREE.HalfFloatType);
    assert.equal(rt.texture.minFilter, THREE.LinearFilter);
    assert.equal(rt.texture.magFilter, THREE.LinearFilter);
    assert.equal(rt.depthBuffer, false);
    assert.equal(rt.stencilBuffer, false);
  }

  // Track dispose calls on both lazily allocated targets when restored() runs later.
  let disposedOnRestore = 0;
  for (const rt of firstTargets) {
    const origDispose = rt.dispose.bind(rt);
    rt.dispose = () => {
      disposedOnRestore++;
      origDispose();
    };
  }

  // setSceneDepth binds depth texture cleanly and falls back to dummy texture on null.
  const depthTex = new THREE.DepthTexture(64, 64);
  pass.setSceneDepth(depthTex);
  for (const mesh of pass.warmupMeshes) {
    assert.equal(mesh.material.uniforms.uSceneDepth.value, depthTex);
    assert.equal(mesh.material.uniforms.uUseDepth.value, 1);
  }
  pass.setSceneDepth(null);
  for (const mesh of pass.warmupMeshes) {
    assert.ok(mesh.material.uniforms.uSceneDepth.value instanceof THREE.DataTexture);
    assert.equal(mesh.material.uniforms.uUseDepth.value, 0);
  }
  depthTex.dispose();

  // Switch to Tier 0 1-pass rotated tent blur -> 2 renders (raymarch + 1 tent blur).
  calls.render.length = 0;
  pass.setBudget({
    volAtmoScale: 0.35,
    volAtmoMaxPixels: 260_000,
    volAtmoMistSteps: 12,
    volAtmoAuroraSteps: 14,
    volAtmoBlurPasses: 1,
  });
  pass.render(renderer);
  assert.equal(calls.render.length, 2, '1-pass tent blur performs 1 raymarch + 1 blur pass');
  assert.ok(pass.outputTexture instanceof THREE.Texture);

  // Activate Mode 1 (Sapporo clear winter night aurora takes priority over mist).
  calls.render.length = 0;
  env.uSnow.value = 0.85;
  env.uStars.value = 0.96;
  pass.updateContext({
    camera,
    clockHour: 23.0,
    latDeg: 43.06,
    cloudCover: 0.08,
    cloudWindX: 0,
    cloudWindZ: 0,
    inKansai: false,
    originX: 0,
    originZ: 0,
    scaleX: 1,
    scaleZ: 1,
    time: 42.0,
    reducedMotion: false,
  });
  assert.equal(pass.active, true);
  assert.equal(pass.mode, 1);
  assert.equal(pass.auroraIntensity, 1.0);
  pass.render(renderer);
  assert.equal(calls.render.length, 2);
  assert.equal(pass.warmupMeshes[1].material.uniforms.uAnimTime.value, 42.0);

  // reducedMotion freezes animation time & mist drift.
  pass.updateContext({
    camera,
    clockHour: 23.0,
    latDeg: 43.06,
    cloudCover: 0.08,
    cloudWindX: 0.9,
    cloudWindZ: 0.9,
    inKansai: false,
    originX: 0,
    originZ: 0,
    scaleX: 1,
    scaleZ: 1,
    time: 99.0,
    reducedMotion: true,
  });
  assert.equal(pass.warmupMeshes[1].material.uniforms.uAnimTime.value, 0);

  // restored() disposes and nulls render targets so they reallocate lazily on next active render.
  const texBeforeRestore = pass.outputTexture;
  assert.ok(texBeforeRestore !== null);
  disposedOnRestore = 0;
  pass.restored();
  assert.equal(disposedOnRestore, 2, 'restored() disposes both targetA and targetB');
  assert.equal(pass.outputTexture, null, 'restored() releases targets cleanly');
  assert.ok(
    pass.warmupMeshes[2].material.uniforms.uSrc.value instanceof THREE.DataTexture,
    'blur sampler falls back to dummy texture after restored()',
  );

  // Re-render reallocates cleanly.
  pass.render(renderer);
  assert.ok(pass.outputTexture instanceof THREE.Texture);
  assert.notEqual(pass.outputTexture, texBeforeRestore, 'fresh target texture allocated after restored()');

  // Floating origin coordinate transform for Mt. Fuji / Kawaguchiko.
  env.uSnow.value = 0;
  env.uStars.value = 0;
  const fuji = toLocal(35.506, 138.755);
  const fujiCam = makeCamera(500, 1200, -400);
  const originX = fuji.x - 1000;
  const originZ = fuji.z + 600;
  const scaleX = 0.994;
  const scaleZ = 1.001;
  pass.updateContext({
    camera: fujiCam,
    clockHour: 6.5,
    latDeg: 35.506,
    cloudCover: 0.1,
    cloudWindX: 0.3,
    cloudWindZ: 0.1,
    inKansai: false,
    originX,
    originZ,
    scaleX,
    scaleZ,
    time: 10.0,
    reducedMotion: true,
  });
  assert.equal(pass.active, true);
  assert.equal(pass.mode, 0);
  const ca0 = pass.warmupMeshes[0].material.uniforms.uZoneCenterAxes.value[0];
  assert.ok(Math.abs(ca0.x - (fuji.x - originX) * scaleX) < 1e-3);
  assert.ok(Math.abs(ca0.y - (fuji.z - originZ) * scaleZ) < 1e-3);
  assert.ok(Math.abs(ca0.z - 1 / (4600 * scaleX)) < 1e-7);
  assert.ok(Math.abs(ca0.w - 1 / (2600 * scaleZ)) < 1e-7);
  assert.equal(pass.warmupMeshes[0].material.uniforms.uDrift.value.x, 0);
  assert.equal(pass.warmupMeshes[0].material.uniforms.uDrift.value.y, 0);

  // Zero-scale budget cleanly disables pass without errors.
  pass.setBudget({
    volAtmoScale: 0,
    volAtmoMaxPixels: 0,
    volAtmoMistSteps: 0,
    volAtmoAuroraSteps: 0,
    volAtmoBlurPasses: 1,
  });
  assert.equal(pass.enabled, false);
  assert.equal(pass.active, false);
  assert.equal(pass.outputTexture, null);

  pass.dispose();
  assert.equal(pass.enabled, false);
  assert.equal(pass.active, false);
  assert.equal(pass.outputTexture, null);
});

test('shader hygiene: zero inverted smoothstep bounds, static MAX_STEPS loops, textureLod safety, and finite NaN guards', () => {
  const env = createEnv();
  const camera = makeCamera();
  const pass = createVolumetricAtmosphere(env, camera);

  const [mistMesh, auroraMesh, blurMesh] = pass.warmupMeshes;
  const shaders = [
    ['vol-atmo-mist', mistMesh.material.fragmentShader],
    ['vol-atmo-aurora', auroraMesh.material.fragmentShader],
    ['vol-atmo-blur', blurMesh.material.fragmentShader],
  ];

  for (const [name, fs] of shaders) {
    // Strip line comments so comment text doesn't trigger false positives.
    const code = fs.replace(/\/\/.*$/gm, '');

    // 1. ZERO texture() / texture2D() calls anywhere — only explicit textureLod(..., 0.0).
    assert.equal(
      /\btexture2D\s*\(/.test(code),
      false,
      `${name}: must not use texture2D()`,
    );
    assert.equal(
      /\btexture\s*\(/.test(code),
      false,
      `${name}: must not use implicit-gradient texture()`,
    );
    assert.ok(
      code.includes('textureLod('),
      `${name}: uses explicit textureLod()`,
    );

    // 2. Check EVERY smoothstep(a, b, x) call with numeric literal edges has a < b.
    const smoothstepRe = /\bsmoothstep\s*\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,/g;
    let match;
    while ((match = smoothstepRe.exec(code)) !== null) {
      const aStr = match[1].trim();
      const bStr = match[2].trim();
      const aNum = Number(aStr);
      const bNum = Number(bStr);
      if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
        assert.ok(
          aNum < bNum,
          `${name}: inverted smoothstep(${aStr}, ${bStr}, ...) found!`,
        );
      }
    }

    // 3. Finite / NaN guard before gl_FragColor assignment.
    assert.ok(code.includes('isnan('), `${name}: includes isnan guard`);
    assert.ok(code.includes('1e20'), `${name}: includes finite magnitude guard`);
    assert.ok(code.includes('clamp('), `${name}: clamps final HDR output`);
  }

  // 4. Static MAX_STEPS = 24 loops with uniform early break in both raymarchers.
  for (const [name, fs] of shaders.slice(0, 2)) {
    assert.match(fs, /const\s+int\s+MAX_STEPS\s*=\s*24\s*;/, `${name}: static MAX_STEPS = 24`);
    assert.match(
      fs,
      /for\s*\(\s*int\s+i\s*=\s*0;\s*i\s*<\s*MAX_STEPS;\s*i\+\+\s*\)\s*\{\s*if\s*\(\s*i\s*>=\s*uSteps\s*\)\s*break;/,
      `${name}: static loop bound with uSteps early break`,
    );
    // Depth texture sampled strictly outside the raymarch loop.
    const loopStart = fs.indexOf('for (int i = 0; i < MAX_STEPS; i++)');
    const lastTexInRaymarch = fs.lastIndexOf('textureLod(');
    assert.ok(
      lastTexInRaymarch >= 0 && lastTexInRaymarch < loopStart,
      `${name}: all textureLod calls occur outside variable-iteration raymarch loop`,
    );
  }

  // 5. Aurora shader preserves hard depth occlusion and Hokkaido spectral bands.
  const auroraFs = auroraMesh.material.fragmentShader;
  assert.match(auroraFs, /rawDepth\s*<\s*0\.99999/);
  assert.ok(auroraFs.includes('63.71') && auroraFs.includes('64.71') && auroraFs.includes('66.91'));
  assert.ok(auroraFs.includes('0.03, 0.98, 0.46'), '557.7 nm emerald-teal curtain');
  assert.ok(auroraFs.includes('0.58, 0.12, 0.72'), 'violet-magenta transition');
  assert.ok(auroraFs.includes('0.98, 0.08, 0.32'), '630.0 nm crimson-rose upper pillars');

  // 6. Blur shader preserves bilateral depth weight exp(-abs(dS - d0) * 65.0) and aurora sky gate.
  const blurFs = blurMesh.material.fragmentShader;
  assert.ok(blurFs.includes('exp(-abs(dS - d0) * 65.0)'));
  assert.match(blurFs, /uMode\s*==\s*1\s*&&\s*raw0\s*<\s*0\.99999/);
  assert.match(blurFs, /rawS\s*>=\s*0\.99999/);

  pass.dispose();
});
