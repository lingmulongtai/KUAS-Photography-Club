import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FLIGHT_LOOK_ZONE_RATIO,
  FLIGHT_LOOK_ZONE_RATIO_LANDSCAPE,
  FLIGHT_STEER_DEADZONE_PX,
  FLIGHT_STEER_VISUAL_RADIUS_PX,
  classifyFlightTouchZone,
  computeFlightSteerVector,
  createFlightOrbitInertia,
  recordFlightOrbitSample,
  releaseFlightOrbitInertia,
  resetFlightOrbitInertia,
  resolveFlightLookZoneRatio,
  stepFlightOrbitInertia,
} from '../src/scripts/hero/flight-touch.ts';

test('Wave H: resolveFlightLookZoneRatio adapts cleanly between portrait and landscape phones', () => {
  assert.equal(resolveFlightLookZoneRatio(390, 844), FLIGHT_LOOK_ZONE_RATIO);
  assert.equal(resolveFlightLookZoneRatio(844, 390), FLIGHT_LOOK_ZONE_RATIO_LANDSCAPE);
  assert.equal(resolveFlightLookZoneRatio(1280, 720), FLIGHT_LOOK_ZONE_RATIO);
  assert.equal(resolveFlightLookZoneRatio(Number.NaN, 0), FLIGHT_LOOK_ZONE_RATIO);

  const ratio = resolveFlightLookZoneRatio(844, 390);
  assert.equal(classifyFlightTouchZone(390 * 0.40, 0, 390, ratio), 'look');
  assert.equal(classifyFlightTouchZone(390 * 0.46, 0, 390, ratio), 'steer');
});

test('Wave H: computeFlightSteerVector applies circular radial deadzone, smooth precision curve & visual knob clamp', () => {
  const inside = computeFlightSteerVector(6, 6, 90);
  assert.equal(inside.steerX, 0);
  assert.equal(inside.steerY, 0);
  assert.equal(inside.activeMag, 0);
  assert.equal(inside.knobX, 6);
  assert.equal(inside.knobY, 6);

  const mid = computeFlightSteerVector(FLIGHT_STEER_DEADZONE_PX + 40.5, 0, 90);
  assert.ok(mid.steerX > 0.38 && mid.steerX < 0.45, `expected progressive half deflection ~0.41, got ${mid.steerX}`);
  assert.equal(mid.steerY, 0);

  const diag = computeFlightSteerVector(180, -180, 90);
  assert.ok(Math.abs(Math.hypot(diag.steerX, diag.steerY) - 1) < 1e-6);
  assert.ok(diag.steerX > 0.7 && diag.steerY > 0.7);
  assert.ok(Math.abs(Math.hypot(diag.knobX, diag.knobY) - FLIGHT_STEER_VISUAL_RADIUS_PX) < 1e-5);

  const bad = computeFlightSteerVector(Number.NaN, 10, 0);
  assert.deepEqual(bad, { steerX: 0, steerY: 0, activeMag: 0, knobX: 0, knobY: 0 });
});

test('Wave H: flightOrbitInertia handles coalesced sub-ms bursts, smooth pause decay & reducedMotion', () => {
  const inertia = createFlightOrbitInertia();
  const out = { dx: 0, dy: 0, active: false };

  // Coalesced same-timestamp pointermove events (Safari 1ms rounding / high-Hz pen) must accumulate, never drop!
  recordFlightOrbitSample(inertia, 0, 0, 1000);
  recordFlightOrbitSample(inertia, 6, 0, 1000.4);
  recordFlightOrbitSample(inertia, 6, 0, 1000.8);
  recordFlightOrbitSample(inertia, 8, -2, 1016);
  recordFlightOrbitSample(inertia, 22, -4, 1032);
  assert.equal(releaseFlightOrbitInertia(inertia, 1038, false), true, 'coalesced burst flick arms inertia');

  let totalDx = 0;
  let steps = 0;
  while (inertia.active && steps < 120) {
    stepFlightOrbitInertia(inertia, 1 / 60, false, out);
    totalDx += out.dx;
    steps += 1;
  }
  assert.equal(inertia.active, false);
  assert.ok(totalDx > 60 && totalDx < 350, `expected smooth finite coast distance, got ${totalDx.toFixed(1)} px`);

  // Short 50 ms pre-lift hesitation smoothly attenuates velocity vs immediate lift (no step cliff)
  const fast = createFlightOrbitInertia();
  const hes = createFlightOrbitInertia();
  for (const s of [fast, hes]) {
    recordFlightOrbitSample(s, 0, 0, 2000);
    recordFlightOrbitSample(s, 24, 0, 2016);
  }
  assert.equal(releaseFlightOrbitInertia(fast, 2018, false), true);
  assert.equal(releaseFlightOrbitInertia(hes, 2070, false), true);
  assert.ok(hes.vxPxPerSec < fast.vxPxPerSec * 0.85, 'hesitation decays release impulse smoothly');

  // Stale pause (> 95 ms) -> zero coast
  resetFlightOrbitInertia(inertia);
  recordFlightOrbitSample(inertia, 0, 0, 3000);
  recordFlightOrbitSample(inertia, 30, 0, 3016);
  assert.equal(releaseFlightOrbitInertia(inertia, 3150, false), false);

  // reducedMotion -> zero coast
  resetFlightOrbitInertia(inertia);
  recordFlightOrbitSample(inertia, 0, 0, 4000);
  recordFlightOrbitSample(inertia, 30, 0, 4016);
  assert.equal(releaseFlightOrbitInertia(inertia, 4020, true), false);
});

test('Wave H: KyotoHero.astro and scene.ts enforce landscape cascade order, camera/context cleanup & Home reset', () => {
  const astro = fs.readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  assert.match(astro, /data-flight-touch-stick/);
  assert.match(astro, /data-flight-touch-knob/);
  assert.match(astro, /\.hero\.is-camera\s+\.flight-touch-stick/);
  const idx500 = astro.indexOf('@media (max-height: 500px)');
  const idx480 = astro.indexOf('@media (max-height: 480px) and (min-width: 540px)');
  assert.ok(idx500 > 0 && idx480 > idx500, 'landscape 480px media block must follow max-height: 500px for clean cascade');

  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /computeFlightSteerVector/);
  assert.match(sceneSrc, /stepFlightOrbitInertia/);
  assert.match(sceneSrc, /onPageHide\s*=\s*\(\)\s*=>\s*\{[\s\S]{0,80}clearFlightPointerState\(false\)/);
  assert.match(sceneSrc, /onContextLost\(\)\s*\{[\s\S]{0,80}clearFlightPointerState\(false\)/);
  assert.match(sceneSrc, /setCameraFocalLength\(mm\)\s*\{[\s\S]{0,80}clearFlightPointerState\(false\)/);
});
