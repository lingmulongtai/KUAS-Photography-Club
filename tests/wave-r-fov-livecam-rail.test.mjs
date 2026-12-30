import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
  KYOTO_DMO_LIVE_CHANNEL_URL,
  PHOTO_VANTAGES,
  findVantageForSpot,
  getVantageForView,
  resolvePinFovVantage,
} from '../src/data/livecams.ts';
import {
  computeFovBasis,
  createPhotoFovCone,
  focalMmToHorizontalFovDeg,
  focalMmToVerticalFovDeg,
  normalizeFovConeInput,
} from '../src/scripts/hero/photo-fov-cone.ts';
import {
  computeTrainFollowCameraPose,
  getTrainRouteMeta,
  getTrainServiceSnapshot,
  pickTrainAtScreenPoint,
  pointToSegmentDistPx,
} from '../src/scripts/hero/train-spotting.ts';
import { createSyncPipController } from '../src/scripts/hero/livecam-panel.ts';

test('35mm full-frame focal length to horizontal & vertical FOV math', () => {
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(24) - 73.7398) < 0.01);
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(35) - 54.4322) < 0.01);
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(50) - 39.5978) < 0.01);
  assert.ok(Math.abs(focalMmToVerticalFovDeg(50) - 26.9915) < 0.01);
  assert.ok(focalMmToHorizontalFovDeg(200) < focalMmToHorizontalFovDeg(85));
  assert.ok(focalMmToHorizontalFovDeg(85) < focalMmToHorizontalFovDeg(24));
  assert.equal(focalMmToHorizontalFovDeg(NaN), focalMmToHorizontalFovDeg(35));
  assert.equal(focalMmToHorizontalFovDeg(1), focalMmToHorizontalFovDeg(12));
  assert.equal(focalMmToHorizontalFovDeg(9999), focalMmToHorizontalFovDeg(600));
});

test('computeFovBasis produces right-handed orthonormal vectors aligned with compass bearings', () => {
  for (const bearing of [0, 45, 90, 180, 270, 315]) {
    for (const pitch of [-30, 0, 15]) {
      const { fwd, right, up } = computeFovBasis(bearing, pitch);
      assert.ok(Math.abs(Math.hypot(fwd.x, fwd.y, fwd.z) - 1) < 1e-6);
      assert.ok(Math.abs(Math.hypot(right.x, right.y, right.z) - 1) < 1e-6);
      assert.ok(Math.abs(Math.hypot(up.x, up.y, up.z) - 1) < 1e-6);
      assert.ok(Math.abs(fwd.x * right.x + fwd.y * right.y + fwd.z * right.z) < 1e-6);
      assert.ok(Math.abs(fwd.x * up.x + fwd.y * up.y + fwd.z * up.z) < 1e-6);
      assert.ok(Math.abs(right.x * up.x + right.y * up.y + right.z * up.z) < 1e-6);
      assert.ok(up.y > 0.5);
    }
  }
  const north = computeFovBasis(0, 0);
  assert.ok(Math.abs(north.fwd.z + 1) < 1e-6);
  assert.ok(Math.abs(north.right.x - 1) < 1e-6);
  const east = computeFovBasis(90, 0);
  assert.ok(Math.abs(east.fwd.x - 1) < 1e-6);
  assert.ok(Math.abs(east.right.z - 1) < 1e-6);
});

test('PHOTO_VANTAGES registry has valid coordinates, optics, >=12m AGL, unique IDs, and https links', () => {
  assert.ok(PHOTO_VANTAGES.length >= 12);
  const ids = new Set();
  for (const v of PHOTO_VANTAGES) {
    assert.ok(!ids.has(v.id), `duplicate vantage id: ${v.id}`);
    ids.add(v.id);
    assert.ok(v.lat >= 24 && v.lat <= 46, `invalid Japan lat: ${v.id}`);
    assert.ok(v.lon >= 122 && v.lon <= 146, `invalid Japan lon: ${v.id}`);
    assert.ok(v.aglM >= 12 && v.aglM <= 400, `aglM must match exploreFloor >= 12m: ${v.id}`);
    assert.ok(v.focalMm >= 14 && v.focalMm <= 300);
    assert.ok(v.rangeM >= 100 && v.rangeM <= 1200);
    if (v.liveUrl) {
      assert.ok(v.liveUrl.startsWith('https://'), `liveUrl must use https: ${v.id}`);
    }
  }
  assert.equal(findVantageForSpot('arashiyama')?.liveUrl, KYOTO_DMO_LIVE_CHANNEL_URL);
  assert.equal(getVantageForView('togetsukyo')?.spotId, 'arashiyama');
  assert.equal(getVantageForView('campus')?.spotId, 'kuas');
  assert.equal(getVantageForView('region-senrigawa')?.spotId, 'senrigawa');

  const synth = resolvePinFovVantage(
    { id: 'custom-spot', ja: 'テスト', en: 'Test', lat: 35.01, lon: 135.75, above: 30 },
    { x: 0, z: 1000 },
  );
  assert.equal(synth.focalMm, 35);
  assert.ok(Number.isFinite(synth.bearingDeg));
});

test('createPhotoFovCone drapes over slopes, re-drapes on DEM upgrades, supports floating origin & night dimming', () => {
  let demOffset = 0;
  const groundSlope = (wx, wz) => 40 + demOffset + (wx - 350000) * 0.04 - (wz - 80000) * 0.02;
  const scratch = { x: 0, z: 0 };
  const floatingW2R = (wx, wz) => {
    scratch.x = (wx - 350000) * 0.985;
    scratch.z = (wz - 80000) * 0.992;
    return scratch;
  };

  const cone = createPhotoFovCone(groundSlope);
  assert.equal(cone.group.visible, false);
  assert.equal(cone.active, false);
  assert.equal(cone.animating, false);

  const ok = cone.show(
    { x: 350100, z: 79800, aglM: 20, bearingDeg: 90, pitchDeg: -6, focalMm: 35, rangeM: 300 },
    { lock: true, pulse: true },
  );
  assert.equal(ok, true);
  assert.equal(cone.locked, true);
  assert.equal(cone.animating, true);

  for (let i = 0; i < 40; i++) cone.update(0.05, floatingW2R, groundSlope, undefined, 0.90);
  assert.equal(cone.group.visible, true);
  assert.ok(cone.opacity > 0.99);
  assert.equal(cone.animating, false, 'steady locked cone must not report animating=true (preserves 15Hz idle pacing)');

  const wedgeMesh = cone.group.getObjectByName('photo-fov-wedge');
  assert.ok(wedgeMesh instanceof THREE.Mesh);
  assert.equal(wedgeMesh.frustumCulled, true);
  assert.ok(wedgeMesh.geometry.boundingSphere && wedgeMesh.geometry.boundingSphere.radius > 50);

  const posAttr = wedgeMesh.geometry.getAttribute('position');
  const apexBefore = posAttr.getY(0);
  // Simulate DEM tile streaming in +25m elevation upgrade
  demOffset = 25;
  cone.update(0.05, floatingW2R, groundSlope, undefined, 0.13);
  const apexAfter = posAttr.getY(0);
  assert.ok(Math.abs(apexAfter - (apexBefore + 25)) < 0.1, 'cone must re-drape when DEM elevation upgrades');

  // Verify night brightness clamp keeps shader & line luminance below night bloom threshold
  assert.equal(wedgeMesh.material.uniforms.uBrightness.value, 0.13);

  // Verify near-camera fade hides cone cleanly when camera flies into the vantage apex
  const originRender = { x: (350100 - 350000) * 0.985, z: (79800 - 80000) * 0.992 };
  const apexEyeY = groundSlope(350100, 79800) + 20;
  cone.update(0.05, floatingW2R, groundSlope, { x: originRender.x, y: apexEyeY, z: originRender.z }, 0.90);
  assert.equal(cone.group.visible, false, 'cone should hide when camera stands inside apex');
  cone.update(0.05, floatingW2R, groundSlope, { x: originRender.x + 150, y: apexEyeY + 80, z: originRender.z }, 0.90);
  assert.equal(cone.group.visible, true, 'cone should reappear once camera pulls back out');

  // Locked cone ignores soft hover hide(), unlocks on hide(true)
  cone.hide(false);
  assert.equal(cone.locked, true);
  cone.hide(true);
  assert.equal(cone.locked, false);
  for (let i = 0; i < 40; i++) cone.update(0.05, floatingW2R, groundSlope);
  assert.equal(cone.group.visible, false);
  assert.equal(cone.opacity, 0);

  assert.equal(normalizeFovConeInput({ aglM: 10, bearingDeg: 0, pitchDeg: 0, focalMm: 35, rangeM: 200 }), null);
  cone.dispose();
  assert.equal(cone.show({ x: 0, z: 0, aglM: 10, bearingDeg: 0, pitchDeg: 0, focalMm: 35, rangeM: 200 }), false);
});

test('train spotting handles forward & reverse (svcDir=-1) signed vectors, multi-car picks, tie-breaking, and fallbacks', () => {
  const allKyotoIds = [
    'randen-main',
    'randen-kitano',
    'hankyu-kyoto',
    'hankyu-arashiyama',
    'kintetsu',
    'jr-sagano',
    'jr-yamashina',
    'jr-kyoto',
    'jr-shinkansen',
  ];
  for (const id of allKyotoIds) {
    const meta = getTrainRouteMeta(id);
    assert.equal(meta.id, id);
    assert.ok(meta.colorHex.startsWith('#'));
    assert.ok(meta.lineJa.length > 0 && meta.lineEn.length > 0);
  }
  assert.equal(getTrainRouteMeta('jr-shinkansen').rideRouteId, 'jr-shinkansen');
  assert.equal(getTrainRouteMeta('kintetsu').rideRouteId, null);
  assert.equal(getTrainRouteMeta('unknown-test-line').lineEn, 'Kyoto Rail');

  assert.equal(pointToSegmentDistPx(50, 12, 0, 0, 100, 0), 12);
  assert.equal(pointToSegmentDistPx(-3, 4, 0, 0, 100, 0), 5);

  // LiveTrainFleet contract: svcDx/svcDz are ALREADY multiplied by dirSign!
  // [0]: visible eastbound Shinkansen (svcDir=+1, svcDx=+1, svcDz=0) -> heading 90° (East)
  // [1]: visible westbound Hankyu (svcDir=-1, svcDx=-1, svcDz=0) -> heading 270° (West), camera trails to East (+x)
  // [2]: tunnel train (state=2, ignored)
  // [3]: hidden train (visible=0, ignored)
  const fleet = {
    serviceCount: 4,
    routeIds: ['jr-shinkansen', 'hankyu-kyoto', 'kintetsu', 'randen-main'],
    svcRoute: new Int16Array([0, 1, 2, 3]),
    svcX: new Float32Array([0, 200, 0, 0]),
    svcY: new Float32Array([40, 40, 40, 40]),
    svcZ: new Float32Array([-300, -400, -250, -280]),
    svcDx: new Float32Array([1, -1, 1, 1]),
    svcDz: new Float32Array([0, 0, 0, 0]),
    svcHalfSpan: new Float32Array([80, 40, 40, 8]),
    svcSpeed: new Float32Array([38, 20, 18, 7]),
    svcDir: new Int8Array([1, -1, -1, 1]),
    svcVisible: new Uint8Array([1, 1, 1, 0]),
    svcState: new Uint8Array([1, 0, 2, 0]),
  };

  const cam = new THREE.PerspectiveCamera(45, 1280 / 720, 1, 5000);
  cam.position.set(0, 120, 0);
  cam.lookAt(0, 40, -300);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();

  // Click near the right end of the 8-car Shinkansen (x = +60m along consist)
  const endPt = new THREE.Vector3(60, 41.8, -300).project(cam);
  const picked = pickTrainAtScreenPoint(
    fleet,
    cam,
    1280,
    720,
    ((endPt.x + 1) * 0.5) * 1280,
    ((1 - endPt.y) * 0.5) * 720,
    { hitRadiusPx: 32 },
  );
  assert.ok(picked);
  assert.equal(picked.serviceIndex, 0);
  assert.equal(picked.headingDeg, 90);
  assert.equal(picked.speedKmh, Math.round(38 * 3.6));

  // Verify reverse-direction train [1] (svcDir=-1, moving West: svcDx=-1, svcDz=0)
  const revSnap = getTrainServiceSnapshot(fleet, 1, cam, 1280, 720);
  assert.ok(revSnap);
  assert.equal(revSnap.headingDeg, 270, 'reverse train moving West must report 270 deg heading, never double-negated');
  assert.equal(revSnap.directionJa, '大阪梅田方面');
  const revFollow = computeTrainFollowCameraPose(fleet, 1, () => 40, 0, 36, 72);
  assert.ok(revFollow);
  // Train is at x=200 moving West (-x), so trailing camera must sit BEHIND it at x > 200 looking West (target.x < 200)
  assert.ok(revFollow.pos.x > 250, `chase cam for Westbound train must trail East (x > 250), got ${revFollow.pos.x}`);
  assert.ok(revFollow.target.x < 200, `chase cam target must lead West (x < 200), got ${revFollow.target.x}`);
  assert.ok(Math.abs(revFollow.bearingDeg - 270) < 1, `chase bearing should look West (~270), got ${revFollow.bearingDeg}`);

  // Tunnel, hidden, and out-of-range indices must return null
  assert.equal(getTrainServiceSnapshot(fleet, 2, cam, 1280, 720), null);
  assert.equal(getTrainServiceSnapshot(fleet, 3, cam, 1280, 720), null);
  assert.equal(getTrainServiceSnapshot(fleet, 99, cam, 1280, 720), null);
  assert.equal(computeTrainFollowCameraPose(fleet, 2, () => 40), null);

  // Follow pose stays well above tall terrain
  const followHill = computeTrainFollowCameraPose(fleet, 0, () => 95);
  assert.ok(followHill && followHill.pos.y >= 95 + 14);
});

test('createSyncPipController filters samples, caps at 8 photos, clamps overlay 0..0.7, switches lang, and disposes', () => {
  function makeEl(attrs = {}) {
    const listeners = new Map();
    const el = {
      hidden: false,
      textContent: '',
      value: '0',
      href: '',
      src: '',
      alt: '',
      style: {},
      _attrs: { ...attrs },
      _children: [],
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return k === 'src' ? (this.src || null) : (this._attrs[k] ?? null); },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      dispatch(ev) {
        for (const fn of listeners.get(ev) ?? []) fn();
      },
      querySelector(sel) {
        return this._map?.[sel] ?? null;
      },
    };
    return el;
  }

  const els = {
    '[data-sync-title]': makeEl(),
    '[data-sync-close]': makeEl(),
    '.sync-pip-tabs': makeEl(),
    '[data-sync-tab="photo"]': makeEl(),
    '[data-sync-tab="live"]': makeEl(),
    '[data-sync-pane="photo"]': makeEl(),
    '[data-sync-pane="live"]': makeEl(),
    '[data-sync-photo-stage]': makeEl(),
    '[data-sync-photo-img]': makeEl(),
    '[data-sync-photo-credit]': makeEl(),
    '[data-sync-photo-empty]': makeEl(),
    '[data-sync-photo-prev]': makeEl(),
    '[data-sync-photo-next]': makeEl(),
    '[data-sync-photo-counter]': makeEl(),
    '[data-sync-photo-nav]': makeEl(),
    '[data-sync-overlay-wrap]': makeEl(),
    '[data-sync-overlay-label]': makeEl(),
    '[data-sync-overlay-slider]': makeEl(),
    '[data-sync-overlay-value]': makeEl(),
    '[data-sync-live-name]': makeEl(),
    '[data-sync-live-meta]': makeEl(),
    '[data-sync-live-credit]': makeEl(),
    '[data-sync-match-btn]': makeEl(),
    '[data-sync-live-link]': makeEl(),
    '[data-sync-live-empty]': makeEl(),
  };
  const root = makeEl();
  root._map = els;
  const overlayImg = makeEl();
  const overlayRoot = makeEl();
  overlayRoot._map = { '[data-sync-overlay-img]': overlayImg };

  const events = { matched: 0, vis: [], locked: [] };
  const ctrl = createSyncPipController(root, overlayRoot, 'ja', {
    onMatch3dView: () => { events.matched++; },
    onVisibilityChange: (open) => { events.vis.push(open); },
    onFovLockChange: (v) => { events.locked.push(v ? v.id : null); },
  });

  const vantage = findVantageForSpot('arashiyama');
  const realPhotos = Array.from({ length: 10 }, (_, i) => ({
    src: `/p${i}.jpg`,
    alt: `Photo ${i}`,
    credit: `Member ${i}`,
  }));
  ctrl.setContext({
    spotId: 'arashiyama',
    spotJa: '嵐山',
    spotEn: 'Arashiyama',
    vantage,
    trips: [
      { spot: 'arashiyama', title: 'Sample', href: '/s', src: '/sample.jpg', alt: 'S', credit: '', sample: true },
      { spot: 'arashiyama', title: 'Real', href: '/r', src: '/r.jpg', alt: 'R', credit: 'C', sample: false, photos: realPhotos },
    ],
  });

  assert.equal(ctrl.hasContent(), true);
  assert.equal(ctrl.getState().photos.length, 8, 'must exclude sample trips and cap at 8 real photos');

  ctrl.open();
  assert.equal(ctrl.getState().open, true);
  assert.equal(root.hidden, false);
  assert.deepEqual(events.vis, [true]);
  assert.equal(events.locked.at(-1), vantage.id);

  // Carousel wrap-around
  els['[data-sync-photo-prev]'].dispatch('click');
  assert.equal(ctrl.getState().photoIndex, 7);
  els['[data-sync-photo-next]'].dispatch('click');
  assert.equal(ctrl.getState().photoIndex, 0);

  // Overlay slider clamps to 0.70 max
  els['[data-sync-overlay-slider]'].value = '95';
  els['[data-sync-overlay-slider]'].dispatch('input');
  assert.equal(ctrl.getState().overlayOpacity, 0.7);
  assert.equal(overlayRoot.hidden, false);

  // Language switch updates labels & aria-labels dynamically
  ctrl.setLanguage('en');
  assert.equal(els['[data-sync-overlay-label]'].textContent, '3D Overlay');
  assert.equal(els['[data-sync-close]'].getAttribute('aria-label'), 'Close comparison drawer');

  // Live tab + match 3D view callback
  els['[data-sync-tab="live"]'].dispatch('click');
  assert.equal(ctrl.getState().tab, 'live');
  els['[data-sync-match-btn]'].dispatch('click');
  assert.equal(events.matched, 1);

  // Empty context auto-closes drawer cleanly
  ctrl.setContext({ spotId: null, spotJa: '', spotEn: '', vantage: null, trips: [] });
  assert.equal(ctrl.getState().open, false);
  assert.equal(root.hidden, true);
  assert.equal(events.locked.at(-1), null);

  ctrl.dispose();
  els['[data-sync-match-btn]'].dispatch('click');
  assert.equal(events.matched, 1, 'disposed controller must ignore clicks');
});
