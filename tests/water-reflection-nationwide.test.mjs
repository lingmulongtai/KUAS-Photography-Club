import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv, EMPTY_PLANAR_TEX } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  createRenderOrigin,
  updateRenderOrigin,
  worldToRenderX,
  worldToRenderZ,
} from '../src/scripts/hero/render-origin.ts';
import {
  computeTerrainSunVisibility,
  createWaterReflection,
  isReflectionSiteInFrustum,
  pickReflectionSite,
  REFLECTION_SITES,
} from '../src/scripts/hero/water-reflection.ts';

const RAD = Math.PI / 180;

function ahead(p, bearingDeg, distM) {
  return {
    x: p.x + Math.sin(bearingDeg * RAD) * distM,
    z: p.z - Math.cos(bearingDeg * RAD) * distM,
  };
}

function makeOriginAt(wx, wz) {
  const state = createRenderOrigin();
  updateRenderOrigin(state, wx, wz);
  return state;
}

function makeCameraInRenderSpace(eyeWorld, eyeY, bearingDeg, pitchDeg, origin, fov = 40, aspect = 16 / 9) {
  const cam = new THREE.PerspectiveCamera(fov, aspect, 20, 280000);
  const rx = worldToRenderX(origin, eyeWorld.x);
  const rz = worldToRenderZ(origin, eyeWorld.z);
  cam.position.set(rx, eyeY, rz);
  const cp = Math.cos(pitchDeg * RAD);
  const dir = new THREE.Vector3(
    Math.sin(bearingDeg * RAD) * cp,
    Math.sin(pitchDeg * RAD),
    -Math.cos(bearingDeg * RAD) * cp,
  );
  cam.lookAt(rx + dir.x * 1000, eyeY + dir.y * 1000, rz + dir.z * 1000);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return { cam, dir };
}

function makeMockRenderer(onRender) {
  let currentTarget = null;
  const renderer = {
    shadowMap: { enabled: true },
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => { currentTarget = rt; },
    render: (scene, camera) => { onRender?.(scene, camera); },
  };
  return { renderer, getCurrentTarget: () => currentTarget };
}

test('REFLECTION_SITES tags 5 Kansai sites and 16 nationwide sites cleanly with real elevations and bounds', () => {
  const kansaiIds = REFLECTION_SITES.filter((s) => s.kansai).map((s) => s.id);
  const nationwideIds = REFLECTION_SITES.filter((s) => !s.kansai).map((s) => s.id);

  assert.deepEqual(kansaiIds, ['yogo', 'biwaSouth', 'biwaNorth', 'osakaBay', 'kamo']);
  assert.deepEqual(nationwideIds, [
    'kawaguchiko',
    'motosuko',
    'ashinoko',
    'tokyoBay',
    'yokohamaPort',
    'miyajima',
    'hakataBay',
    'hakodateBay',
    'hiroshimaRiver',
    'kagoshimaBay',
    'tsunoshimaSea',
    'otaruHarbor',
    'matsushimaBay',
    'enoshimaSagamiBay',
    'setoInlandSea',
    'manzamoReef',
  ]);

  const kawaguchi = REFLECTION_SITES.find((s) => s.id === 'kawaguchiko');
  assert.ok(kawaguchi);
  assert.equal(kawaguchi.y, 830.5);
  assert.equal(kawaguchi.kansai, false);
  const kwSize = new THREE.Vector3();
  kawaguchi.bounds.getSize(kwSize);
  assert.ok(kwSize.x >= 4000 && kwSize.z >= 2000, `Kawaguchiko bounds size = ${kwSize.x}x${kwSize.z}`);

  for (const id of ['tokyoBay', 'yokohamaPort', 'miyajima', 'hakataBay', 'hakodateBay']) {
    const site = REFLECTION_SITES.find((s) => s.id === id);
    assert.ok(site, `missing site ${id}`);
    assert.equal(site.y, 0.0);
    assert.equal(site.kansai, false);
  }
});

test('pickReflectionSite and isReflectionSiteInFrustum select all 6 iconic nationwide waters and isolate Kansai vs Nationwide mode', () => {
  const cases = [
    {
      name: 'Sakasa-Fuji (Lake Kawaguchi north shore)',
      expectedId: 'kawaguchiko',
      eye: toLocal(35.5225, 138.7460),
      eyeY: 835 + 280,
      bearing: 185.4,
      pitch: 1.8,
    },
    {
      name: 'Tokyo Bay / Odaiba / Rainbow Bridge',
      expectedId: 'tokyoBay',
      eye: ahead(toLocal(35.636564, 139.763150), 152, 1450),
      eyeY: 290,
      bearing: 332,
      pitch: -10,
    },
    {
      name: 'Yokohama Port / Minato Mirai',
      expectedId: 'yokohamaPort',
      eye: ahead(toLocal(35.454954, 139.631386), 128, 1250),
      eyeY: 320,
      bearing: 308,
      pitch: -11,
    },
    {
      name: 'Miyajima / Itsukushima Floating Torii',
      expectedId: 'miyajima',
      eye: ahead(toLocal(34.295972, 132.319822), 325, 760),
      eyeY: 195,
      bearing: 145,
      pitch: -13,
    },
    {
      name: 'Hakata Bay / Fukuoka Tower',
      expectedId: 'hakataBay',
      eye: ahead(toLocal(33.593282, 130.351513), 330, 880),
      eyeY: 245,
      bearing: 150,
      pitch: -11,
    },
    {
      name: 'Hakodate Bay from Mt. Hakodate',
      expectedId: 'hakodateBay',
      eye: toLocal(41.759624, 140.703687),
      eyeY: 334 + 85,
      bearing: 44,
      pitch: -9,
    },
  ];

  for (const c of cases) {
    const origin = makeOriginAt(c.eye.x, c.eye.z);
    assert.equal(origin.inKansai, false, `${c.name} should be outside Kansai`);
    const { cam, dir } = makeCameraInRenderSpace(c.eye, c.eyeY, c.bearing, c.pitch, origin);

    const picked = pickReflectionSite(cam.position, dir.y, origin);
    assert.ok(picked, `expected site selection for ${c.name}`);
    assert.equal(picked.site.id, c.expectedId, `${c.name}: got ${picked.site.id}`);
    assert.ok(picked.weight > 0.7, `${c.name}: expected high weight, got ${picked.weight}`);
    assert.equal(
      isReflectionSiteInFrustum(cam, picked.site, origin),
      true,
      `${c.name}: site bounds should intersect camera frustum`,
    );

    // Looking directly away from the water body should fail frustum AABB culling.
    const { cam: awayCam } = makeCameraInRenderSpace(
      ahead(c.eye, (c.bearing + 180) % 360, 4500),
      c.eyeY,
      (c.bearing + 180) % 360,
      -5,
      origin,
    );
    assert.equal(
      isReflectionSiteInFrustum(awayCam, picked.site, origin),
      false,
      `${c.name}: behind-camera water should be frustum-culled`,
    );

    // Kansai mode (default / inKansai: true) must never pick a nationwide site.
    const kansaiModePick = pickReflectionSite({ x: c.eye.x, y: c.eyeY, z: c.eye.z }, dir.y);
    assert.equal(kansaiModePick, null, `${c.name}: Kansai mode must not pick nationwide site`);
  }

  // Nationwide mode (inKansai: false) must never accidentally pick a Kansai site even if positioned at Biwa.
  const biwa = REFLECTION_SITES.find((s) => s.id === 'biwaSouth');
  assert.ok(biwa);
  const nwOriginAtBiwa = { ox: 0, oz: 0, sx: 1, sy: 1, inKansai: false };
  assert.equal(pickReflectionSite({ x: biwa.x, y: biwa.y + 100, z: biwa.z }, -0.1, nwOriginAtBiwa), null);
});

test('Floating Origin transform invariance: pickReflectionSite, frustum test, uPlanarVP, and uWaterSunOrigin match across rebases & latitude scale', () => {
  const kwSite = REFLECTION_SITES.find((s) => s.id === 'kawaguchiko');
  assert.ok(kwSite);
  const eyeWorld = toLocal(35.5225, 138.7460);
  const eyeY = 830.5 + 260;
  const bearing = 185.4;
  const pitch = 1.8;

  // Two distinct floating origins (simulating a 16,384 m rebase) with realistic latitude scaling.
  const originA = makeOriginAt(eyeWorld.x, eyeWorld.z);
  const originB = {
    ox: originA.ox + 16384,
    oz: originA.oz - 16384,
    sx: originA.sx,
    sy: originA.sy,
    inKansai: false,
  };

  const { cam: camA, dir: dirA } = makeCameraInRenderSpace(eyeWorld, eyeY, bearing, pitch, originA);
  const { cam: camB, dir: dirB } = makeCameraInRenderSpace(eyeWorld, eyeY, bearing, pitch, originB);

  const pickA = pickReflectionSite(camA.position, dirA.y, originA);
  const pickB = pickReflectionSite(camB.position, dirB.y, originB);
  assert.ok(pickA && pickB);
  assert.equal(pickA.site.id, 'kawaguchiko');
  assert.equal(pickB.site.id, 'kawaguchiko');
  assert.ok(Math.abs(pickA.weight - pickB.weight) < 1e-12, `weights differed: ${pickA.weight} vs ${pickB.weight}`);
  assert.equal(
    isReflectionSiteInFrustum(camA, pickA.site, originA),
    isReflectionSiteInFrustum(camB, pickB.site, originB),
  );

  // Run full update() under both origins and compare uPlanarVP projection of world points in render space.
  const runUpdate = (cam, origin) => {
    const env = createEnv();
    env.uSunDir.value.set(0.3, 0.5, -0.8).normalize();
    const scene = new THREE.Scene();
    const sky = new THREE.Object3D();
    const celestial = new THREE.Object3D();
    let renders = 0;
    const { renderer } = makeMockRenderer(() => { renders++; });
    const refl = createWaterReflection(renderer, scene, env, 1.0, sky, celestial);
    refl.update(cam, 1280, 720, 1, () => 830.5, true, false, true, origin);
    assert.equal(renders, 1);
    return { env, refl, getRenders: () => renders };
  };

  const runA = runUpdate(camA, originA);
  const runB = runUpdate(camB, originB);

  const projectRenderPt = (vp, origin, wx, wy, wz) => {
    const rx = worldToRenderX(origin, wx);
    const rz = worldToRenderZ(origin, wz);
    const c = new THREE.Vector4(rx, wy, rz, 1).applyMatrix4(vp);
    return { x: c.x / c.w, y: c.y / c.w, z: c.z / c.w };
  };

  // Water point on Lake Kawaguchi south of camera lies on oblique near plane (z_ndc = -1) identically under both origins.
  const waterWorld = { x: kwSite.x - 200, y: kwSite.y, z: kwSite.z + 400 };
  const wNdcA = projectRenderPt(runA.env.uPlanarVP.value, originA, waterWorld.x, waterWorld.y, waterWorld.z);
  const wNdcB = projectRenderPt(runB.env.uPlanarVP.value, originB, waterWorld.x, waterWorld.y, waterWorld.z);
  assert.ok(Math.abs(wNdcA.z + 1) < 1e-4, `water plane z_ndc A = ${wNdcA.z}`);
  assert.ok(Math.abs(wNdcA.x - wNdcB.x) < 1e-4 && Math.abs(wNdcA.y - wNdcB.y) < 1e-4 && Math.abs(wNdcA.z - wNdcB.z) < 1e-4);

  // Mt. Fuji peak (3,776 m) projects identically inside frustum (-1, 1) under both origins.
  const fujiWorld = toLocal(35.3606, 138.7274);
  const fNdcA = projectRenderPt(runA.env.uPlanarVP.value, originA, fujiWorld.x, 3776, fujiWorld.z);
  const fNdcB = projectRenderPt(runB.env.uPlanarVP.value, originB, fujiWorld.x, 3776, fujiWorld.z);
  assert.ok(fNdcA.z > -1 && fNdcA.z < 1, `Mt. Fuji peak z_ndc = ${fNdcA.z}`);
  assert.ok(Math.abs(fNdcA.x - fNdcB.x) < 1e-4 && Math.abs(fNdcA.y - fNdcB.y) < 1e-4 && Math.abs(fNdcA.z - fNdcB.z) < 1e-4);

  // Submerged point below Lake Kawaguchi is clipped (< -1).
  const subNdc = projectRenderPt(runA.env.uPlanarVP.value, originA, waterWorld.x, kwSite.y - 50, waterWorld.z);
  assert.ok(subNdc.z < -1, `submerged point z_ndc = ${subNdc.z}`);

  // uWaterSunOrigin is stored in render space (matching wp.xz in nationwide-ground.ts).
  assert.ok(Math.abs(runA.env.uWaterSunOrigin.value.x - worldToRenderX(originA, kwSite.x)) < 1e-6);
  assert.ok(Math.abs(runA.env.uWaterSunOrigin.value.y - worldToRenderZ(originA, kwSite.z)) < 1e-6);
  assert.ok(Math.abs(runB.env.uWaterSunOrigin.value.x - worldToRenderX(originB, kwSite.x)) < 1e-6);
  assert.ok(Math.abs(runB.env.uWaterSunOrigin.value.y - worldToRenderZ(originB, kwSite.z)) < 1e-6);
  assert.equal(runA.env.uPlanarPlaneY.value, 830.5);

  // Mid-session origin scale shift forces a fresh reflection render even if camera stays near origin.
  const shiftedOrigin = { ...originA, sx: originA.sx * 0.98 };
  runA.refl.update(camA, 1280, 720, 1, () => 830.5, true, false, true, shiftedOrigin);
  assert.equal(runA.getRenders(), 2, 'origin scale shift must trigger fresh reflection pass');
});

test('onReflectPass(true/false) brackets reflection render cleanly even when renderer.render throws', () => {
  const env = createEnv();
  env.uSunDir.value.set(0.3, 0.5, -0.8).normalize();
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  const waterMesh = new THREE.Object3D();
  waterMesh.visible = true;
  const extraMesh = new THREE.Object3D();
  extraMesh.visible = true;

  const eyeWorld = toLocal(35.5225, 138.7460);
  const origin = makeOriginAt(eyeWorld.x, eyeWorld.z);
  const { cam } = makeCameraInRenderSpace(eyeWorld, 830.5 + 260, 185.4, 1.8, origin);
  sky.position.copy(cam.position);
  celestial.position.copy(cam.position);

  // 1. Normal render pass via createWaterReflection options callback.
  const events = [];
  let shouldThrow = false;
  const { renderer, getCurrentTarget } = makeMockRenderer(() => {
    events.push('render');
    assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX, 'reflection texture must be unbound during render to avoid WebGL2 feedback loop');
    assert.equal(env.uPlanarMix.value, 0);
    assert.equal(waterMesh.visible, false, 'registered waterObjects remain hidden during reflection pass');
    assert.equal(extraMesh.visible, false);
    if (shouldThrow) throw new Error('simulated WebGL render failure');
  });

  const refl = createWaterReflection(
    renderer,
    scene,
    env,
    1.0,
    sky,
    celestial,
    [extraMesh],
    { deferOpeningFrames: 0, onReflectPass: (active) => events.push(active) },
  );
  refl.registerWater(waterMesh);
  refl.update(cam, 1280, 720, 1, () => 830.5, true, false, true, origin);

  assert.deepEqual(events, [true, 'render', false]);
  assert.equal(waterMesh.visible, true);
  assert.equal(extraMesh.visible, true);
  assert.equal(getCurrentTarget(), null);
  assert.equal(renderer.shadowMap.enabled, true);
  assert.equal(renderer.autoClear, true);
  assert.ok(sky.position.equals(cam.position));
  assert.ok(celestial.position.equals(cam.position));
  assert.notEqual(env.uPlanarTex.value, EMPTY_PLANAR_TEX);
  assert.ok(env.uPlanarMix.value > 0.8);

  // 2. Per-call override via update options object when renderer.render throws -> finally still calls onReflectPass(false) and restores state.
  const throwEvents = [];
  shouldThrow = true;
  refl.invalidate();
  assert.throws(() => {
    refl.update(cam, 1280, 720, 1, () => 830.5, true, false, true, {
      origin,
      onReflectPass: (active) => throwEvents.push(active),
    });
  }, /simulated WebGL render failure/);

  assert.deepEqual(throwEvents, [true, false], 'onReflectPass(false) must run even when renderer.render throws');
  assert.equal(waterMesh.visible, true, 'waterObjects visibility must be restored after throw');
  assert.equal(extraMesh.visible, true, 'hideExtras visibility must be restored after throw');
  assert.equal(getCurrentTarget(), null, 'render target must be restored after throw');
  assert.equal(renderer.shadowMap.enabled, true, 'shadowMap state must be restored after throw');
  assert.equal(renderer.autoClear, true, 'autoClear state must be restored after throw');
  assert.ok(sky.position.equals(cam.position), 'sky position must be restored after throw');
  assert.ok(celestial.position.equals(cam.position), 'celestial position must be restored after throw');

  // 3. When reflection render is skipped (birdFlying = true), onReflectPass is not called.
  const skippedEvents = [];
  shouldThrow = false;
  refl.setOnReflectPass((active) => skippedEvents.push(active));
  refl.update(cam, 1280, 720, 1, () => 830.5, true, true, true, origin);
  assert.deepEqual(skippedEvents, []);
});

test('computeTerrainSunVisibility occludes Lake Kawaguchi sun glare behind Mt. Fuji and respects latitude scale nationwide', () => {
  const kwSite = REFLECTION_SITES.find((s) => s.id === 'kawaguchiko');
  assert.ok(kwSite);
  const fuji = toLocal(35.3606, 138.7274);

  // Synthetic conical Mt. Fuji (3,776 m peak, ~14 km base radius) over an 830.5 m Lake Kawaguchi plateau.
  const fujiGround = (wx, wz) => {
    const r = Math.hypot(wx - fuji.x, wz - fuji.z);
    if (r < 14000) {
      return Math.max(830.5, 3776 - (3776 - 830.5) * (r / 14000));
    }
    return 830.5;
  };

  // Vector from Lake Kawaguchi toward Mt. Fuji summit (~17.3 km south-southwest).
  const toFujiX = fuji.x - kwSite.x;
  const toFujiZ = fuji.z - kwSite.z;
  const toFujiDist = Math.hypot(toFujiX, toFujiZ);

  // Low sun (6 deg altitude) directly behind Mt. Fuji (~9.6 deg peak elevation) -> fully occluded.
  const sunAltLow = 6 * RAD;
  const sunBehindFuji = new THREE.Vector3(
    (toFujiX / toFujiDist) * Math.cos(sunAltLow),
    Math.sin(sunAltLow),
    (toFujiZ / toFujiDist) * Math.cos(sunAltLow),
  ).normalize();
  const visBlocked = computeTerrainSunVisibility(
    { x: kwSite.x, y: kwSite.y, z: kwSite.z },
    sunBehindFuji,
    fujiGround,
  );
  assert.equal(visBlocked, 0, `Mt. Fuji must occlude 6 deg sun over Lake Kawaguchi, got ${visBlocked}`);

  // High sun (15 deg altitude) clearing Mt. Fuji summit -> fully visible.
  const sunAltHigh = 15 * RAD;
  const sunAboveFuji = new THREE.Vector3(
    (toFujiX / toFujiDist) * Math.cos(sunAltHigh),
    Math.sin(sunAltHigh),
    (toFujiZ / toFujiDist) * Math.cos(sunAltHigh),
  ).normalize();
  const visClearAbove = computeTerrainSunVisibility(
    { x: kwSite.x, y: kwSite.y, z: kwSite.z },
    sunAboveFuji,
    fujiGround,
  );
  assert.equal(visClearAbove, 1, `15 deg sun clears Mt. Fuji summit, got ${visClearAbove}`);

  // Low sun in the open eastern sky (away from Mt. Fuji) -> unobstructed.
  const sunEast = new THREE.Vector3(Math.cos(sunAltLow), Math.sin(sunAltLow), 0).normalize();
  const visClearEast = computeTerrainSunVisibility(
    { x: kwSite.x, y: kwSite.y, z: kwSite.z },
    sunEast,
    fujiGround,
  );
  assert.equal(visClearEast, 1, `open eastern sun should be unobstructed, got ${visClearEast}`);

  // End-to-end via createWaterReflection.update() under Floating Origin at Lake Kawaguchi sets uWaterSunVis = 0 behind Mt. Fuji.
  const env = createEnv();
  env.uSunDir.value.copy(sunBehindFuji);
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  const { renderer } = makeMockRenderer();
  const refl = createWaterReflection(renderer, scene, env, 1.0, sky, celestial);

  const eyeWorld = toLocal(35.5225, 138.7460);
  const origin = makeOriginAt(eyeWorld.x, eyeWorld.z);
  const { cam } = makeCameraInRenderSpace(eyeWorld, 830.5 + 260, 185.4, 1.8, origin);
  refl.update(cam, 1280, 720, 1, fujiGround, true, false, true, origin);
  assert.equal(env.uWaterSunVis.value, 0, 'update() must write occluded uWaterSunVis behind Mt. Fuji');

  // Latitude scale (sx < 1 at Hakodate 41.77 deg N): a narrow peak 3,000 true metres east sits at wx = originX + 3000 / sx.
  const hakodate = toLocal(41.770, 140.715);
  const hakodateOrigin = makeOriginAt(hakodate.x, hakodate.z);
  assert.ok(hakodateOrigin.sx < 0.93, `expected Hakodate sx < 0.93, got ${hakodateOrigin.sx}`);
  const peakWorldX = hakodate.x + 3000 / hakodateOrigin.sx;
  const hakodateRidge = (wx) => (Math.abs(wx - peakWorldX) < 120 ? 500 : 0);
  const lowEastSun = new THREE.Vector3(1, 0.08, 0).normalize();

  const visWithScale = computeTerrainSunVisibility(
    { x: hakodate.x, y: 0, z: hakodate.z },
    lowEastSun,
    hakodateRidge,
    28000,
    hakodateOrigin,
  );
  assert.equal(visWithScale, 0, 'latitude-scaled ray march must hit ridge at true-metre distance 3,000 m');
  const visWithoutScale = computeTerrainSunVisibility(
    { x: hakodate.x, y: 0, z: hakodate.z },
    lowEastSun,
    hakodateRidge,
    28000,
  );
  assert.equal(visWithoutScale, 1, 'unscaled ray march misses the latitude-stretched ridge, proving sx scaling takes effect');

  // Unpicked nationwide location (e.g. open coast away from the 6 planar sites) still runs terrain sun visibility in world space.
  const coastWorld = toLocal(41.770, 141.15);
  const coastOrigin = makeOriginAt(coastWorld.x, coastWorld.z);
  const { cam: coastCam } = makeCameraInRenderSpace(coastWorld, 150, 90, -10, coastOrigin);
  env.uSunDir.value.copy(lowEastSun);
  const coastRidgeX = coastWorld.x + 3000 / coastOrigin.sx;
  refl.update(
    coastCam,
    1280,
    720,
    1,
    (wx) => (Math.abs(wx - coastRidgeX) < 250 ? 600 : 0),
    true,
    false,
    true,
    coastOrigin,
  );
  assert.equal(env.uPlanarMix.value, 0, 'no planar site at distant coast');
  assert.equal(env.uWaterSunVis.value, 0, 'terrain sun visibility still occludes unpicked nationwide waters');
  assert.ok(Math.abs(env.uWaterSunOrigin.value.x - coastCam.position.x) < 1e-6);
  assert.ok(Math.abs(env.uWaterSunOrigin.value.y - coastCam.position.z) < 1e-6);
});
