import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createDriveCarRig,
  createDriveChaseCamera,
  createInitialDriveState,
  findClearDriveSpot,
  orbitDriveChaseCamera,
  resetDriveChaseCameraOrbit,
  stepDriveChaseCamera,
  stepDriveMode,
  zoomDriveChaseCamera,
} from '../src/scripts/hero/drive-mode.ts';
import {
  TRAVEL_SAVE_STORAGE_KEY,
  TRAVEL_SAVE_TTL_MS,
  clearTravelSave,
  createTravelAutoSaver,
  formatSavedTripLabel,
  loadTravelSave,
  validateSavedTravelState,
  writeTravelSave,
} from '../src/scripts/hero/travel-save.ts';
import { createEnv } from '../src/scripts/hero/env.ts';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    size() { return map.size; },
  };
}

function makeWallCollider(wallX = 4) {
  return {
    resolveSphere(pos, radius) {
      if (pos.x + radius > wallX && pos.x - radius < wallX + 6) {
        pos.x = wallX - radius;
        return { hit: true, hitSide: true, hitTop: false, hitBottom: false, nx: -1, ny: 0, nz: 0, penetration: radius, pushX: -radius, pushY: 0, pushZ: 0, roofY: -Infinity };
      }
      return { hit: false, hitSide: false, hitTop: false, hitBottom: false, nx: 0, ny: 0, nz: 0, penetration: 0, pushX: 0, pushY: 0, pushZ: 0, roofY: -Infinity };
    },
    raycastSpringArm(from, to) {
      if ((from.x < wallX && to.x >= wallX) || (from.x >= wallX && to.x < wallX)) {
        const t = Math.max(0, Math.min(1, (wallX - from.x) / (to.x - from.x)));
        return { hit: true, t, x: wallX, y: from.y, z: from.z, nx: -1, ny: 0, nz: 0 };
      }
      return { hit: false, t: 1, x: to.x, y: to.y, z: to.z, nx: 0, ny: 0, nz: 0 };
    },
  };
}

test('Wave N Drive physics: Ackermann steering, accel/brake/reverse, auto-cruise, and slope hugging', () => {
  const slopedGround = (x, z) => 50 + (-z) * 0.12 + x * 0.06;
  const st = createInitialDriveState({ x: 0, z: 0 }, 0, slopedGround);
  assert.equal(st.speed, 0);
  assert.equal(st.cameraMode, 'chase');

  // Accelerate straight ahead (-Z) up the slope
  for (let i = 0; i < 40; i++) {
    stepDriveMode(st, { throttle: 1, steer: 0, boost: false, brake: false, cityNight: 0.0 }, 0.05, slopedGround);
  }
  assert.ok(st.speed > 12, `expected forward speed > 12 m/s, got ${st.speed}`);
  assert.ok(st.z < -15, `expected forward travel along -Z, got z=${st.z}`);
  assert.ok(st.pitchDeg > 2, `expected upward slope pitch > 2 deg, got ${st.pitchDeg}`);
  assert.ok(Math.abs(st.rollDeg) > 0.5, `expected terrain camber roll, got ${st.rollDeg}`);
  assert.equal(st.headlightsLit, false, 'daytime auto headlights stay off');

  // Steer right -> Ackermann turns yaw clockwise & enables right turn signal
  const yawBefore = st.yawDeg;
  for (let i = 0; i < 16; i++) {
    stepDriveMode(st, { throttle: 0.4, steer: 1, boost: false, brake: false, cityNight: 0.8 }, 0.05, slopedGround);
  }
  assert.ok(st.yawDeg > yawBefore + 10, `expected clockwise turn from ${yawBefore}, got ${st.yawDeg}`);
  assert.equal(st.turnSignal, 1);
  assert.equal(st.headlightsLit, true, 'nighttime auto headlights turn on');

  // Enable auto-cruise, release throttle -> maintains steady cruise speed
  st.cruiseOn = true;
  for (let i = 0; i < 30; i++) {
    stepDriveMode(st, { throttle: 0, steer: 0, boost: false, brake: false, cityNight: 0.8 }, 0.05, slopedGround);
  }
  assert.ok(st.cruiseOn);
  assert.ok(st.speed > 10 && st.speed < 20, `expected steady cruise speed, got ${st.speed}`);

  // Manual brake cancels auto-cruise and triggers brake lights
  stepDriveMode(st, { throttle: 0, steer: 0, boost: false, brake: true, cityNight: 0.8 }, 0.05, slopedGround);
  assert.equal(st.cruiseOn, false);
  assert.equal(st.braking, true);

  // Stop & reverse
  for (let i = 0; i < 40; i++) {
    stepDriveMode(st, { throttle: -1, steer: 0, boost: false, brake: false, cityNight: 0 }, 0.05, slopedGround);
  }
  assert.ok(st.speed < -2, `expected reverse speed < -2, got ${st.speed}`);
  assert.equal(st.reversing, true);
});

test('Wave N Drive collisions & camera: building slide deflection, clear spot search, chase/hood orbit & zoom', () => {
  const flatGround = () => 40;
  const wall = makeWallCollider(4);
  const spot = findClearDriveSpot(5, 0, 90, flatGround, wall);
  assert.ok(spot.x < 4 || spot.x > 10, `expected clear spawn outside wall [4..10], got x=${spot.x}`);

  // Driving directly into wall deflects cleanly without penetrating x >= 4
  const st = createInitialDriveState({ x: 0, z: 0 }, 90, flatGround);
  st.x = 2.4;
  st.yawDeg = 90;
  st.speed = 14;
  stepDriveMode(st, { throttle: 1, steer: 0, boost: false, brake: false }, 0.05, flatGround, [-34000, -19000, 13000, 20000], wall);
  assert.ok(st.x <= 4 - 1.1, `expected collider pushback <= 2.9, got x=${st.x}`);

  // Chase camera orbit, zoom, reset & hood camera switch
  const chase = createDriveChaseCamera(st, flatGround, wall);
  assert.ok(Number.isFinite(chase.x) && Number.isFinite(chase.y) && Number.isFinite(chase.z));
  orbitDriveChaseCamera(chase, 45, 18, 'chase');
  assert.equal(chase.orbitYawDeg, 45);
  assert.equal(chase.orbitPitchDeg, 18);
  zoomDriveChaseCamera(chase, 1.5);
  assert.ok(chase.orbitDistScale > 1.4);
  resetDriveChaseCameraOrbit(chase, true);
  assert.equal(chase.orbitYawDeg, 0);
  assert.equal(chase.orbitDistScale, 1);

  st.cameraMode = 'hood';
  stepDriveChaseCamera(chase, st, 0.016, flatGround, false);
  assert.ok(Math.abs(chase.y - (st.y + 1.48)) < 0.05, 'hood camera sits cleanly at eye height above bonnet');
  // Hood camera sits cleanly forward of windshield (z = -0.84..-0.93 in car frame)
  const fwdX = Math.sin((st.yawDeg * Math.PI) / 180);
  const fwdZ = -Math.cos((st.yawDeg * Math.PI) / 180);
  const hoodAlong = (chase.x - st.x) * fwdX + (chase.z - st.z) * fwdZ;
  assert.ok(hoodAlong >= 1.05, `expected hood eye >= 1.05m forward of car center, got ${hoodAlong}`);
});

test('Wave N KPC Field Car rig: builds sculpted rig, uniform scale nationwide, slope roll sign, beam UV falloff & clean dispose', () => {
  const env = createEnv();
  const rig = createDriveCarRig(env);
  assert.equal(rig.group.visible, false);
  rig.setVisible(true);
  assert.equal(rig.group.visible, true);

  const st = createInitialDriveState({ x: 100, z: -200 }, 35, () => 45);
  st.speed = 15;
  st.steerAngleRad = 0.28;
  st.pitchDeg = 6;
  st.rollDeg = 8; // left higher than right -> tiltNode.rotation.z must be NEGATIVE
  st.turnSignal = 1;
  st.braking = true;
  st.headlightsLit = true;
  env.uCity.value = 0.9;
  rig.update(st, 0.032, false, 0.892, 1.0); // Hokkaido sx != 1

  assert.equal(rig.group.scale.x, 1, 'car rig stays true-metric (1,1,1) outside Kansai');
  assert.equal(rig.group.scale.y, 1);
  assert.equal(rig.group.scale.z, 1);
  const tiltNode = rig.group.children[0];
  assert.ok(tiltNode.rotation.z < 0, `positive rollDeg (left high) must rotate Z negatively, got ${tiltNode.rotation.z}`);

  const meshes = [];
  rig.group.traverse((obj) => {
    if (obj.isMesh) meshes.push(obj);
  });
  assert.ok(meshes.length >= 10, `expected body + contact shadow + 4 wheels + headlamps + beams + taillights + signals, got ${meshes.length}`);
  const bodyMesh = meshes.find((m) => m.name === 'kpc-car-body');
  assert.ok(bodyMesh?.layers.isEnabled(1), 'car body casts directional shadow on layer 1');

  const mats = new Set(meshes.map((m) => m.material));
  let sawBeamFalloff = false;
  for (const mat of mats) {
    if (mat.fragmentShader) {
      assert.doesNotMatch(mat.fragmentShader, /\bdiscard\b/, 'drive car shaders avoid discard');
      const hashDefs = mat.fragmentShader.match(/float\s+hash12\s*\(/g) ?? [];
      assert.ok(hashDefs.length <= 1, `duplicate hash12 in drive car shader (${hashDefs.length})`);
      assert.doesNotMatch(mat.fragmentShader, /shadowAt\s*\(/, 'must use sunShadow, not undefined shadowAt');
      if (mat.fragmentShader.includes('uBeamAlpha')) {
        assert.match(mat.fragmentShader, /smoothstep\(1\.0,\s*0\.08,\s*vUv\.y\)/, 'headlight beam must peak at lens (vUv.y=0) and fade forward (vUv.y=1)');
        sawBeamFalloff = true;
      }
    }
  }
  assert.ok(sawBeamFalloff, 'headlight beam shader verified');

  rig.dispose();
  assert.equal(rig.group.parent, null);
});

test('Wave N Travel auto-save: schema validation, TTL expiry, throttled saver, flush & labels', () => {
  const storage = makeMemoryStorage();
  const t0 = 1_800_000_000_000;

  assert.equal(loadTravelSave(storage, t0), null);
  const written = writeTravelSave(
    {
      lat: 35.0038123,
      lon: 135.7689123,
      altM: 48.24,
      headingDeg: 405,
      pitchDeg: -8.36,
      mode: 'car',
      placeName: '四条河原町',
    },
    storage,
    t0,
  );
  assert.ok(written);
  assert.equal(written.headingDeg, 45);
  assert.equal(written.mode, 'car');
  assert.equal(written.placeName, '四条河原町');

  const loaded = loadTravelSave(storage, t0 + 5_000);
  assert.deepEqual(loaded, written);
  assert.equal(formatSavedTripLabel(loaded, false), '前回の続きから · 四条河原町');
  assert.equal(formatSavedTripLabel(loaded, true), 'Resume · 四条河原町');

  // Expired after 30 days
  assert.equal(loadTravelSave(storage, t0 + TRAVEL_SAVE_TTL_MS + 1000), null);

  // Rejects out-of-Japan coordinates, invalid modes, and NaN
  assert.equal(validateSavedTravelState({ v: 1, lat: 10, lon: 135, altM: 50, headingDeg: 0, pitchDeg: 0, mode: 'car', placeName: '', savedAtMs: t0 }, t0), null);
  assert.equal(validateSavedTravelState({ v: 1, lat: 35, lon: 135, altM: Number.NaN, headingDeg: 0, pitchDeg: 0, mode: 'car', placeName: '', savedAtMs: t0 }, t0), null);
  assert.equal(validateSavedTravelState({ v: 1, lat: 35, lon: 135, altM: 50, headingDeg: 0, pitchDeg: 0, mode: 'submarine', placeName: '', savedAtMs: t0 }, t0), null);

  // Throttled auto-saver: writes immediately on first sample, skips tiny/too-soon updates, writes on mode switch & flush
  const saverStorage = makeMemoryStorage();
  const saver = createTravelAutoSaver({ minIntervalMs: 3000, storage: saverStorage });
  assert.equal(
    saver.record({ lat: 35.0, lon: 135.75, altM: 45, headingDeg: 90, pitchDeg: 0, mode: 'free', placeName: '京都' }, t0),
    true,
  );
  assert.equal(
    saver.record({ lat: 35.00001, lon: 135.75001, altM: 45, headingDeg: 92, pitchDeg: 0, mode: 'free', placeName: '京都' }, t0 + 500),
    false,
  );
  assert.equal(
    saver.record({ lat: 35.00002, lon: 135.75002, altM: 45, headingDeg: 95, pitchDeg: 0, mode: 'car', placeName: '京都' }, t0 + 800),
    true,
    'mode transition saves immediately',
  );
  assert.equal(
    saver.record({ lat: 35.001, lon: 135.751, altM: 45, headingDeg: 100, pitchDeg: 0, mode: 'car', placeName: '祇園' }, t0 + 1200),
    false,
    'throttled within 3 s interval',
  );
  assert.equal(saver.flush(t0 + 1300), true, 'flush commits latest pending sample on pagehide');
  const flushed = loadTravelSave(saverStorage, t0 + 1300);
  assert.equal(flushed?.placeName, '祇園');

  clearTravelSave(saverStorage);
  assert.equal(saverStorage.getItem(TRAVEL_SAVE_STORAGE_KEY), null);
});

test('Wave N Integration contracts: lazy drive import, no eager nationwide load, 4th vehicle button & resume chip', () => {
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  const homeSrc = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  const astroSrc = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');

  assert.match(sceneSrc, /export type FlightVehicle = 'eagle' \| 'airliner' \| 'cat' \| 'car';/);
  assert.match(sceneSrc, /import\('\.\/drive-mode'\)/, 'drive-mode must be lazily loaded');
  assert.match(sceneSrc, /toggleDriveCruise\s*\(/);
  assert.match(sceneSrc, /toggleDriveHeadlights\s*\(/);
  assert.match(sceneSrc, /resumeSavedTrip\s*\(/);
  assert.match(sceneSrc, /flightVehicle === 'car'\s*\?\s*driveState/, 'getShareState must include driveState');

  // Confirm setFlightVehicle still does NOT eagerly call ensureNationwide(
  const switchStart = sceneSrc.indexOf('async setFlightVehicle(nextVehicle)');
  const switchEnd = sceneSrc.indexOf('async startAirportApproach(', switchStart);
  assert.ok(switchStart > 0 && switchEnd > switchStart);
  assert.doesNotMatch(sceneSrc.slice(switchStart, switchEnd), /ensureNationwide\(/);

  assert.match(astroSrc, /data-flight-vehicle="car"/);
  assert.match(astroSrc, /data-drive-lights-btn/);
  assert.match(astroSrc, /data-resume-trip/);
  assert.match(astroSrc, /:not\(\[data-vehicle='cat'\]\):not\(\[data-vehicle='car'\]\)\s*\[data-eagle-land-btn\]/, 'mobile auto-cruise button must remain visible in car mode');
  assert.match(homeSrc, /createTravelAutoSaver/);
  assert.match(homeSrc, /resumeSavedTrip/);
});
