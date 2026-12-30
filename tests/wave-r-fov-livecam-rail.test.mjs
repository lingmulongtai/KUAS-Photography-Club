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

test('35mm full-frame focal length to horizontal & vertical FOV math', () => {
  // Exact 35mm full-frame optics: 2 * atan(36 / (2*f)) and 2 * atan(24 / (2*f))
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(24) - 73.7398) < 0.01);
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(35) - 54.4322) < 0.01);
  assert.ok(Math.abs(focalMmToHorizontalFovDeg(50) - 39.5978) < 0.01);
  assert.ok(Math.abs(focalMmToVerticalFovDeg(50) - 26.9915) < 0.01);
  assert.ok(focalMmToHorizontalFovDeg(200) < focalMmToHorizontalFovDeg(85));
  assert.ok(focalMmToHorizontalFovDeg(85) < focalMmToHorizontalFovDeg(24));
  // Safe clamping on invalid/extreme inputs
  assert.equal(focalMmToHorizontalFovDeg(NaN), focalMmToHorizontalFovDeg(35));
  assert.equal(focalMmToHorizontalFovDeg(1), focalMmToHorizontalFovDeg(12));
  assert.equal(focalMmToHorizontalFovDeg(9999), focalMmToHorizontalFovDeg(600));
});

test('computeFovBasis produces right-handed orthonormal vectors aligned with compass bearings', () => {
  for (const bearing of [0, 45, 90, 180, 270, 315]) {
    for (const pitch of [-30, 0, 15]) {
      const { fwd, right, up } = computeFovBasis(bearing, pitch);
      const lenF = Math.hypot(fwd.x, fwd.y, fwd.z);
      const lenR = Math.hypot(right.x, right.y, right.z);
      const lenU = Math.hypot(up.x, up.y, up.z);
      assert.ok(Math.abs(lenF - 1) < 1e-6);
      assert.ok(Math.abs(lenR - 1) < 1e-6);
      assert.ok(Math.abs(lenU - 1) < 1e-6);
      const dotFR = fwd.x * right.x + fwd.y * right.y + fwd.z * right.z;
      const dotFU = fwd.x * up.x + fwd.y * up.y + fwd.z * up.z;
      const dotRU = right.x * up.x + right.y * up.y + right.z * up.z;
      assert.ok(Math.abs(dotFR) < 1e-6);
      assert.ok(Math.abs(dotFU) < 1e-6);
      assert.ok(Math.abs(dotRU) < 1e-6);
      assert.ok(up.y > 0.5, 'up vector should point upward');
    }
  }
  const north = computeFovBasis(0, 0);
  assert.ok(Math.abs(north.fwd.z + 1) < 1e-6);
  assert.ok(Math.abs(north.right.x - 1) < 1e-6);
  const east = computeFovBasis(90, 0);
  assert.ok(Math.abs(east.fwd.x - 1) < 1e-6);
  assert.ok(Math.abs(east.right.z - 1) < 1e-6);
});

test('PHOTO_VANTAGES registry has valid coordinates, optics, unique IDs, and https links', () => {
  assert.ok(PHOTO_VANTAGES.length >= 12);
  const ids = new Set();
  for (const v of PHOTO_VANTAGES) {
    assert.ok(!ids.has(v.id), `duplicate vantage id: ${v.id}`);
    ids.add(v.id);
    assert.ok(v.lat >= 24 && v.lat <= 46, `invalid Japan lat: ${v.id}`);
    assert.ok(v.lon >= 122 && v.lon <= 146, `invalid Japan lon: ${v.id}`);
    assert.ok(v.aglM >= 4 && v.aglM <= 400);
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

test('createPhotoFovCone drapes polar grid over sloped ground, honors lock, and disposes cleanly', () => {
  const groundSlope = (wx, wz) => 40 + wx * 0.05 - wz * 0.02;
  const cone = createPhotoFovCone(groundSlope);
  assert.equal(cone.group.visible, false);
  assert.equal(cone.active, false);

  const ok = cone.show(
    { x: 100, z: -200, aglM: 20, bearingDeg: 90, pitchDeg: -6, focalMm: 35, rangeM: 300 },
    { lock: true, pulse: true },
  );
  assert.equal(ok, true);
  assert.equal(cone.locked, true);

  for (let i = 0; i < 30; i++) cone.update(0.05, undefined, groundSlope);
  assert.equal(cone.group.visible, true);
  assert.ok(cone.opacity > 0.95);

  // Verify ground-draped wedge vertices follow terrain height along the slope
  const wedgeMesh = cone.group.getObjectByName('photo-fov-wedge');
  assert.ok(wedgeMesh instanceof THREE.Mesh);
  const posAttr = wedgeMesh.geometry.getAttribute('position');
  let maxY = -Infinity;
  let minY = Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const y = posAttr.getY(i);
    assert.ok(Number.isFinite(y));
    if (y > maxY) maxY = y;
    if (y < minY) minY = y;
  }
  assert.ok(maxY - minY > 10, 'draped cone should rise along positive x terrain slope');

  // Verify near-camera fade hides cone cleanly when camera flies into the vantage apex
  const apexEyeY = groundSlope(100, -200) + 20;
  cone.update(0.05, undefined, groundSlope, { x: 100, y: apexEyeY, z: -200 });
  assert.equal(cone.group.visible, false, 'cone should hide when camera stands inside apex');
  cone.update(0.05, undefined, groundSlope, { x: 250, y: apexEyeY + 80, z: -200 });
  assert.equal(cone.group.visible, true, 'cone should reappear once camera pulls back out');

  // Locked cone ignores soft hover hide(), unlocks on hide(true)
  cone.hide(false);
  assert.equal(cone.locked, true);
  cone.hide(true);
  assert.equal(cone.locked, false);
  for (let i = 0; i < 40; i++) cone.update(0.05, undefined, groundSlope);
  assert.equal(cone.group.visible, false);
  assert.equal(cone.opacity, 0);

  assert.equal(normalizeFovConeInput({ aglM: 10, bearingDeg: 0, pitchDeg: 0, focalMm: 35, rangeM: 200 }), null);
  cone.dispose();
  assert.equal(cone.show({ x: 0, z: 0, aglM: 10, bearingDeg: 0, pitchDeg: 0, focalMm: 35, rangeM: 200 }), false);
});

test('train spotting maps all 9 Kyoto routes, picks multi-car segments, ignores tunnels, and builds safe follow pose', () => {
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

  assert.equal(pointToSegmentDistPx(50, 12, 0, 0, 100, 0), 12);
  assert.equal(pointToSegmentDistPx(-3, 4, 0, 0, 100, 0), 5);

  // Synthetic fleet with 3 trains: [0] visible surface Shinkansen, [1] tunnel Hankyu (ignored), [2] hidden Randen (ignored)
  const fleet = {
    serviceCount: 3,
    routeIds: ['jr-shinkansen', 'hankyu-kyoto', 'randen-main'],
    svcRoute: new Int16Array([0, 1, 2]),
    svcX: new Float32Array([0, 0, 0]),
    svcY: new Float32Array([40, 40, 40]),
    svcZ: new Float32Array([-300, -250, -280]),
    svcDx: new Float32Array([1, 1, 1]),
    svcDz: new Float32Array([0, 0, 0]),
    svcHalfSpan: new Float32Array([80, 40, 8]),
    svcSpeed: new Float32Array([38, 20, 7]),
    svcDir: new Int8Array([1, -1, 1]),
    svcVisible: new Uint8Array([1, 1, 0]),
    svcState: new Uint8Array([1, 2, 0]),
  };

  const cam = new THREE.PerspectiveCamera(45, 1280 / 720, 1, 5000);
  cam.position.set(0, 120, 0);
  cam.lookAt(0, 40, -300);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();

  // Click near the right end of the 8-car Shinkansen (x = +60m along consist), not just center!
  const endPt = new THREE.Vector3(60, 41.8, -300).project(cam);
  const sx = ((endPt.x + 1) * 0.5) * 1280;
  const sy = ((1 - endPt.y) * 0.5) * 720;

  const picked = pickTrainAtScreenPoint(fleet, cam, 1280, 720, sx, sy, { hitRadiusPx: 32 });
  assert.ok(picked, 'clicking a car away from consist center should pick the Shinkansen');
  assert.equal(picked.serviceIndex, 0);
  assert.equal(picked.routeId, 'jr-shinkansen');
  assert.equal(picked.elevated, true);
  assert.equal(picked.speedKmh, Math.round(38 * 3.6));
  assert.equal(picked.rideRouteId, 'jr-shinkansen');

  // Tunnel train [1] and invisible train [2] must return null on snapshot & follow pose
  assert.equal(getTrainServiceSnapshot(fleet, 1, cam, 1280, 720), null);
  assert.equal(getTrainServiceSnapshot(fleet, 2, cam, 1280, 720), null);
  assert.equal(computeTrainFollowCameraPose(fleet, 1, () => 40), null);

  // Follow pose for visible Shinkansen [0] stays well above terrain even on elevated hills
  const highHill = () => 95;
  const follow = computeTrainFollowCameraPose(fleet, 0, highHill);
  assert.ok(follow);
  assert.ok(follow.pos.y >= 95 + 14, 'follow camera must never clip into tall terrain');
  assert.ok(Number.isFinite(follow.bearingDeg) && Number.isFinite(follow.pitchDeg));
});
