import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  createRideController,
  createRideSession,
  evaluateRideCamera,
  RIDE_ROUTES,
} from '../src/scripts/hero/ride-mode.ts';

const CJK = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

const railwaysData = JSON.parse(
  gunzipSync(readFileSync(new URL('../public/kyoto/railways.json.gz', import.meta.url))),
);
const routeMap = new Map(railwaysData.routes.map((r) => [r.id, r]));

test('all curated Kyoto rail routes match real railways.json.gz routes and have zero CJK in EN labels', () => {
  const railRoutes = RIDE_ROUTES.filter((r) => r.kind === 'rail');
  assert.ok(railRoutes.length >= 7);
  for (const r of RIDE_ROUTES) {
    assert.equal(CJK.test(r.en), false, `EN route title contains CJK: ${r.en}`);
    assert.ok(r.defaultSpeedMps > 5);
    if (r.kind === 'rail') {
      assert.ok(routeMap.has(r.id), `Missing real railway route ${r.id} in railways.json.gz`);
    }
  }
});

test('scenic-flight loops smoothly, clears terrain +60 m, and stays under cloud base -80 m', () => {
  const ground = (x, z) => 45 + 30 * Math.sin(x * 0.0005) * Math.cos(z * 0.0005);
  const cloudBase = 1200;
  const meta = RIDE_ROUTES.find((r) => r.id === 'scenic-flight');
  const session = createRideSession(meta, ground, { cloudBase });
  assert.ok(session && session.lengthM > 10000);

  const s0 = session.sample(0);
  const sEnd = session.sample(0.9999);
  assert.ok(Math.hypot(s0.x - sEnd.x, s0.z - sEnd.z) < 25, 'closed flight spline wraps smoothly');

  for (let i = 0; i < 120; i++) {
    const s = session.sample(i / 120);
    const gY = ground(s.x, s.z);
    assert.ok(s.y >= gY + 59.9, `flight altitude ${s.y} clears terrain ${gY} + 60`);
    assert.ok(s.y <= cloudBase - 79.9, `flight altitude ${s.y} stays below cloud deck`);
    assert.ok(Math.abs(Math.hypot(s.dx, s.dz) - 1) < 1e-4, 'unit horizontal tangent');
    assert.equal(CJK.test(s.calloutEn), false, `EN callout contains CJK: ${s.calloutEn}`);
  }
});

test('rail rides keep cab/window seats above track & trains and smoothly elevate above tunnels', () => {
  const ground = (x) => 50 + 0.01 * Math.abs(x);
  for (const id of ['randen-main', 'jr-sagano', 'jr-shinkansen']) {
    const meta = RIDE_ROUTES.find((r) => r.id === id);
    const raw = routeMap.get(id);
    const session = createRideSession(meta, ground, { railwayRoute: raw });
    assert.ok(session);

    let sawTunnel = false;
    for (let i = 0; i <= 100; i++) {
      const s = session.sample(i / 100);
      if (s.inTunnel) sawTunnel = true;
      const poseFront = evaluateRideCamera(s, 'front', 0, 0, ground);
      const poseLeft = evaluateRideCamera(s, 'left', 0, 0, ground);
      const poseRight = evaluateRideCamera(s, 'right', 0, 0, ground);

      assert.ok(poseFront.pos.y >= ground(poseFront.pos.x, poseFront.pos.z) + 6.9);
      if (s.inTunnel) {
        assert.ok(poseFront.pos.y >= ground(poseFront.pos.x, poseFront.pos.z) + 37.9, 'tunnel passes overhead cleanly');
      }
      // Left window looks -68 deg relative to front; right window looks +68 deg relative to front
      const deltaL = ((poseLeft.headingDeg - poseFront.headingDeg + 540) % 360) - 180;
      const deltaR = ((poseRight.headingDeg - poseFront.headingDeg + 540) % 360) - 180;
      assert.ok(Math.abs(deltaL + 68) < 1.5, `left window angle delta=${deltaL}`);
      assert.ok(Math.abs(deltaR - 68) < 1.5, `right window angle delta=${deltaR}`);
    }
    if (id !== 'randen-main') assert.ok(sawTunnel, `${id} exercises tunnel transition`);
  }
});

test('createRideController handles advance, seek, pause, speed, and reduced-motion cleanly', () => {
  const ground = () => 40;
  const meta = RIDE_ROUTES.find((r) => r.id === 'randen-main');
  const session = createRideSession(meta, ground, { railwayRoute: routeMap.get('randen-main') });
  const ctrl = createRideController();
  ctrl.start('randen-main');
  ctrl.setSpeedMult(2);
  ctrl.step(session, 1, 0, 0, ground, false);
  const pAfterRun = ctrl.progress;
  assert.ok(pAfterRun > 0);

  ctrl.step(session, 1, 0, 0, ground, true);
  assert.equal(ctrl.progress, pAfterRun, 'reducedMotion freezes automatic movement');

  ctrl.setPaused(true);
  const stepPaused = ctrl.step(session, 1, 0, 0, ground, false);
  assert.equal(stepPaused.snapshot.speedKmh, 0);

  ctrl.setProgress(0.5);
  assert.ok(Math.abs(ctrl.progress - 0.5) < 1e-6);
});

test('scene.ts, KyotoHero.astro, and home.ts wire Ride HUD, near plane restoration, and Esc/mutual exclusion', () => {
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /const DEFAULT_NEAR\s*=\s*20;/);
  assert.match(sceneSrc, /const RAIL_RIDE_NEAR\s*=\s*4;/);
  assert.match(sceneSrc, /setNearPlane\(DEFAULT_NEAR\)/);
  assert.match(sceneSrc, /env\.uHighlight\.value = mode === 'campus' \? 1 : 0;/);

  const heroSrc = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  assert.match(heroSrc, /data-ride-hud/);
  assert.match(heroSrc, /data-ride-route/);
  assert.match(heroSrc, /data-ride-seat="front"/);
  assert.match(heroSrc, /\.no-3d \.ride-toggle/);

  const homeSrc = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  assert.match(homeSrc, /data-ride-toggle/);
  assert.match(homeSrc, /stopRideUI\(false, false, false\)/);
  assert.match(homeSrc, /ridePlayBtn\.disabled = motion\.matches/);
  assert.match(homeSrc, /rideActive && e\.key === 'Escape'/);
});
