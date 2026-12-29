import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  STRATOSPHERIC_MIN_DIST_M,
  computeStratosphericDurationSec,
  computeStratosphericPeakAltM,
  createStratosphericArc,
  createStratosphericSample,
  sampleStratosphericArc,
  shouldUseStratosphericArc,
} from '../src/scripts/hero/stratospheric-travel.ts';
import { computeUnifiedSpeedLines } from '../src/scripts/hero/speed-lines.ts';
import {
  DEFAULT_GAMEPAD_SETTINGS,
  GAMEPAD_SETTINGS_STORAGE_KEY,
  ZERO_GAMEPAD_FRAME,
  createGamepadInput,
  isStandardGamepad,
  loadGamepadSettings,
  sanitizeGamepadSettings,
  saveGamepadSettings,
  shapeStick2D,
} from '../src/scripts/hero/gamepad-input.ts';
import {
  PHOTO_QUESTS,
  PHOTO_QUESTS_STORAGE_KEY,
  evaluatePhotoQuests,
  haversineDistanceM,
  loadPhotoQuestProgress,
  matchesPhotoQuest,
  matchesQuestTimeWindow,
  resetPhotoQuestProgress,
  savePhotoQuestProgress,
} from '../src/scripts/hero/photo-quests.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('stratospheric travel threshold, peak altitude, monotonic progress, and NaN safety', () => {
  assert.equal(shouldUseStratosphericArc(12_000), false);
  assert.equal(shouldUseStratosphericArc(STRATOSPHERIC_MIN_DIST_M - 1), false);
  assert.equal(shouldUseStratosphericArc(STRATOSPHERIC_MIN_DIST_M), true);
  assert.equal(shouldUseStratosphericArc(365_000, { reducedMotion: true }), false);
  assert.equal(shouldUseStratosphericArc(365_000, { instant: true }), false);
  assert.equal(shouldUseStratosphericArc(NaN), false);

  const shortDur = computeStratosphericDurationSec(40_000);
  const longDur = computeStratosphericDurationSec(900_000);
  assert.ok(shortDur >= 2.0 && shortDur <= 3.2);
  assert.ok(longDur > shortDur && longDur <= 3.2);

  const shortPeak = computeStratosphericPeakAltM(40_000, 100);
  const longPeak = computeStratosphericPeakAltM(400_000, 100);
  assert.ok(shortPeak >= 3_800);
  assert.ok(longPeak > shortPeak && longPeak <= 12_500);

  const arc = createStratosphericArc({
    fromPos: { x: 0, y: 180, z: 0 },
    fromLook: { x: 0, y: 60, z: -400 },
    toPos: { x: 365_000, y: 240, z: -80_000 },
    toLook: { x: 365_000, y: 15, z: -80_300 },
    distanceM: 373_000,
    labelJa: '東京湾',
    labelEn: 'Tokyo Bay',
  });

  const out = createStratosphericSample();
  let prevX = -Infinity;
  let prevRemaining = Infinity;
  let maxY = 0;
  let sawClimb = false;
  let sawCruise = false;
  let sawDescent = false;
  let maxStreaks = 0;

  for (let i = 0; i <= 20; i++) {
    const t = (i / 20) * arc.durationSec;
    const s = sampleStratosphericArc(arc, t, out);
    assert.equal(s, out, 'reuses output struct without allocating');
    assert.ok(Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.z));
    assert.ok(Number.isFinite(s.lookX) && Number.isFinite(s.lookY) && Number.isFinite(s.lookZ));
    assert.ok(s.x >= prevX - 1e-6, 'x progresses monotonically toward destination');
    assert.ok(s.remainingKm <= prevRemaining + 1e-6, 'remainingKm decreases monotonically');
    prevX = s.x;
    prevRemaining = s.remainingKm;
    maxY = Math.max(maxY, s.y);
    maxStreaks = Math.max(maxStreaks, s.speedLineIntensity);
    if (s.phase === 'climb') sawClimb = true;
    if (s.phase === 'cruise') sawCruise = true;
    if (s.phase === 'descent') sawDescent = true;
  }

  assert.ok(sawClimb && sawCruise && sawDescent, 'traverses all 3 stratospheric phases');
  assert.ok(maxY >= arc.peakAltM, 'reaches stratospheric peak altitude');
  assert.ok(maxStreaks > 0.35 && maxStreaks <= 0.5, 'drives refined speed lines smoothly');
  assert.equal(out.done, true);
  assert.ok(Math.abs(out.x - arc.toX) < 1e-4 && Math.abs(out.y - arc.toY) < 1e-4 && Math.abs(out.z - arc.toZ) < 1e-4);
  assert.equal(out.speedLineIntensity, 0, 'speed lines taper back to zero on arrival');
});

test('computeUnifiedSpeedLines obeys reducedMotion, quality tier, and zero-cost idle', () => {
  assert.equal(computeUnifiedSpeedLines({ reducedMotion: true, qualityTier: 3, stratosphericIntensity: 0.8 }), 0);
  assert.equal(computeUnifiedSpeedLines({ reducedMotion: false, qualityTier: 0, stratosphericIntensity: 0.8 }), 0);
  assert.equal(computeUnifiedSpeedLines({ reducedMotion: false, qualityTier: 3, vehicle: 'none' }), 0);

  // Airliner: 0 at normal cruise/ground, active during warp or high-speed dive, attenuated in cockpit
  assert.equal(
    computeUnifiedSpeedLines({
      reducedMotion: false,
      qualityTier: 3,
      vehicle: 'airliner',
      airliner: { speedMps: 110, sinkRateMps: 3, cruiseWarp: false, onGround: false, cockpitView: false },
    }),
    0,
  );
  const warpChase = computeUnifiedSpeedLines({
    reducedMotion: false,
    qualityTier: 3,
    vehicle: 'airliner',
    airliner: { speedMps: 210, sinkRateMps: 0, cruiseWarp: true, onGround: false, cockpitView: false },
  });
  const warpCockpit = computeUnifiedSpeedLines({
    reducedMotion: false,
    qualityTier: 3,
    vehicle: 'airliner',
    airliner: { speedMps: 210, sinkRateMps: 0, cruiseWarp: true, onGround: false, cockpitView: true },
  });
  assert.ok(warpChase > 0.45 && warpCockpit > 0 && warpCockpit < warpChase);
  assert.equal(
    computeUnifiedSpeedLines({
      reducedMotion: false,
      qualityTier: 3,
      vehicle: 'airliner',
      airliner: { speedMps: 200, sinkRateMps: 0, cruiseWarp: true, onGround: true, cockpitView: false },
    }),
    0,
  );

  // Drive mode: 0 at city cruise, active during highway boost
  assert.equal(
    computeUnifiedSpeedLines({
      reducedMotion: false,
      qualityTier: 3,
      vehicle: 'car',
      drive: { speedMps: 18, boosting: false, hoodView: false },
    }),
    0,
  );
  const driveBoost = computeUnifiedSpeedLines({
    reducedMotion: false,
    qualityTier: 3,
    vehicle: 'car',
    drive: { speedMps: 38, boosting: true, hoodView: false },
  });
  assert.ok(driveBoost > 0.25 && driveBoost <= 0.45);
});

test('gamepad-input excludes SpaceMouse, incurs zero idle polling, and shapes sticks + edges', (t) => {
  assert.equal(isStandardGamepad({ id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', axes: [0, 0, 0, 0], connected: true }), true);
  assert.equal(isStandardGamepad({ id: 'DualSense Wireless Controller', axes: [0, 0, 0, 0], connected: true }), true);
  assert.equal(
    isStandardGamepad({ id: '3Dconnexion SpaceMouse Compact (Vendor: 256f Product: c635)', axes: [0, 0, 0, 0, 0, 0], connected: true }),
    false,
  );
  assert.equal(
    isStandardGamepad({ id: 'SpaceNavigator (Vendor: 046d Product: c626)', axes: [0, 0, 0, 0, 0, 0], connected: true }),
    false,
  );
  // Also rejects 3Dconnexion / CadMouse / 0x256f / legacy 046d:c603 endpoints with < 6 axes
  assert.equal(
    isStandardGamepad({ id: '3Dconnexion CadMouse Pro (Vendor: 0x256f Product: c656)', axes: [0, 0], connected: true }),
    false,
  );
  assert.equal(
    isStandardGamepad({ id: 'SpaceMouse Virtual (046d:c603)', axes: [0, 0, 0], connected: true }),
    false,
  );

  assert.deepEqual(shapeStick2D(0.05, -0.05, 0.14, 1.0), { x: 0, y: 0 });
  const rim = shapeStick2D(1, 0, 0.14, 1.0);
  assert.ok(Math.abs(rim.x - 1) < 1e-6 && Math.abs(rim.y) < 1e-6);

  const store = memoryStorage();
  saveGamepadSettings({ sensitivity: 1.75, deadzone: 0.2, invertY: true }, store);
  assert.deepEqual(loadGamepadSettings(store), { sensitivity: 1.75, deadzone: 0.2, invertY: true });
  store.setItem(GAMEPAD_SETTINGS_STORAGE_KEY, '{"sensitivity":999,"deadzone":-1,"invertY":"nope"}');
  const clamped = loadGamepadSettings(store);
  assert.equal(clamped.sensitivity, 2.5);
  assert.equal(clamped.deadzone, 0.06);
  assert.equal(clamped.invertY, DEFAULT_GAMEPAD_SETTINGS.invertY);
  assert.deepEqual(sanitizeGamepadSettings({ sensitivity: NaN, deadzone: Infinity }), {
    sensitivity: 0.25,
    deadzone: 0.06,
    invertY: false,
  });

  // Mock browser window + navigator.getGamepads to verify 0 idle calls when disconnected
  const oldNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldWin = globalThis.window;
  const listeners = new Map();
  let getGamepadsCalls = 0;
  let activePad = null;

  globalThis.window = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      getGamepads() {
        getGamepadsCalls++;
        return activePad ? [activePad] : [];
      },
    },
  });
  t.after(() => {
    if (oldNavDesc) Object.defineProperty(globalThis, 'navigator', oldNavDesc);
    globalThis.window = oldWin;
  });

  const statuses = [];
  const pad = createGamepadInput({ onStatus: (s) => statuses.push(s) });
  const initialCalls = getGamepadsCalls;
  // Poll 5 times while disconnected -> zero navigator.getGamepads() calls!
  for (let i = 0; i < 5; i++) {
    assert.equal(pad.poll(), ZERO_GAMEPAD_FRAME);
  }
  assert.equal(getGamepadsCalls, initialCalls, 'zero idle getGamepads() calls when disconnected');

  // Connect SpaceMouse via gamepadconnected -> ignored!
  listeners.get('gamepadconnected')({
    gamepad: { index: 0, id: '3Dconnexion SpaceMouse Compact', axes: [1, 0, 0, 0, 0, 0], connected: true },
  });
  assert.equal(pad.poll(), ZERO_GAMEPAD_FRAME);
  assert.equal(getGamepadsCalls, initialCalls, 'SpaceMouse connect does not wake standard gamepad poller');

  // Connect standard Xbox pad
  activePad = {
    index: 0,
    id: 'Xbox Wireless Controller',
    connected: true,
    axes: [0.8, -0.6, 0.5, -0.5],
    buttons: [
      { pressed: true, value: 1 }, // A
      { pressed: false, value: 0 },
      { pressed: false, value: 0 },
      { pressed: false, value: 0 },
      { pressed: false, value: 0 },
      { pressed: false, value: 0 },
      { pressed: false, value: 0.2 }, // LT
      { pressed: true, value: 0.9 }, // RT
    ],
  };
  listeners.get('gamepadconnected')({ gamepad: activePad });

  const f1 = pad.poll();
  assert.equal(f1.connected, true);
  assert.equal(f1.active, true);
  assert.ok(f1.axes.lx > 0.4 && f1.axes.ly > 0.3, 'left stick Y is normalized Y-up');
  assert.ok(f1.axes.rt > 0.8 && f1.axes.lt > 0.1);
  assert.equal(f1.pressed.a, true, 'rising edge fires on first frame');
  const prevRy = f1.axes.ry;

  const f2 = pad.poll();
  assert.equal(f2.held.a, true);
  assert.equal(f2.pressed.a, false, 'rising edge does not repeat while held');

  // Invert Y flips right stick Y cleanly
  const fInv = pad.poll({ invertY: true });
  assert.ok(Math.abs(fInv.axes.ry + prevRy) < 1e-6);

  // Disconnect resets cleanly and stops polling
  listeners.get('gamepaddisconnected')({ gamepad: activePad });
  activePad = null;
  const callsAfterDisconnect = getGamepadsCalls;
  assert.equal(pad.poll(), ZERO_GAMEPAD_FRAME);
  assert.equal(getGamepadsCalls, callsAfterDisconnect);
  pad.destroy();
  assert.equal(listeners.size, 0, 'destroy removes window event listeners');
});

test('KUAS Photo Quests catalog, matching rules, and localStorage persistence', () => {
  assert.equal(PHOTO_QUESTS.length, 7);
  const ids = new Set(PHOTO_QUESTS.map((q) => q.id));
  assert.equal(ids.size, 7);

  assert.ok(haversineDistanceM(35.0, 135.75, 35.0, 135.75) < 1);
  const kyotoTokyoM = haversineDistanceM(35.0116, 135.7681, 35.6762, 139.6503);
  assert.ok(kyotoTokyoM > 350_000 && kyotoTokyoM < 390_000);

  assert.equal(matchesQuestTimeWindow(6.5, 'morning'), true);
  assert.equal(matchesQuestTimeWindow(14.0, 'morning'), false);
  assert.equal(matchesQuestTimeWindow(17.5, 'magic'), true);
  assert.equal(matchesQuestTimeWindow(22.0, 'night'), true);
  assert.equal(matchesQuestTimeWindow(2.0, 'night'), true);
  assert.equal(matchesQuestTimeWindow(12.0, 'night'), false);

  // Shijo night quest matches at Shijo 20:30, NOT at noon
  const shijoQuest = PHOTO_QUESTS.find((q) => q.id === 'shijo-night-street');
  assert.ok(shijoQuest);
  assert.equal(matchesPhotoQuest(shijoQuest, { lat: 35.0038, lon: 135.7695, hour: 20.5, vehicle: null }), true);
  assert.equal(matchesPhotoQuest(shijoQuest, { lat: 35.0038, lon: 135.7695, hour: 12.0, vehicle: null }), false);

  // B787 quest matches while flying airliner even over Kyoto
  const itamiQuest = PHOTO_QUESTS.find((q) => q.id === 'itami-b787');
  assert.ok(itamiQuest);
  assert.equal(matchesPhotoQuest(itamiQuest, { lat: 35.01, lon: 135.76, hour: 15.0, vehicle: 'airliner' }), true);

  // Evaluate + persist + sanitize invalid keys
  const store = memoryStorage();
  let prog = loadPhotoQuestProgress(store);
  const res1 = evaluatePhotoQuests({ lat: 35.0038, lon: 135.7695, hour: 21.0, vehicle: null }, prog, 1_700_000_000_000);
  assert.equal(res1.newlyCompleted.length, 1);
  assert.equal(res1.newlyCompleted[0].id, 'shijo-night-street');
  savePhotoQuestProgress(res1.progress, store);
  assert.equal(loadPhotoQuestProgress(store).completed['shijo-night-street'], 1_700_000_000_000);

  // Re-evaluating the same spot does not re-emit already completed quest
  const res2 = evaluatePhotoQuests({ lat: 35.0038, lon: 135.7695, hour: 21.0, vehicle: null }, res1.progress);
  assert.equal(res2.newlyCompleted.length, 0);

  // Non-positive timestamps fall back cleanly to valid positive Date.now()
  const resZeroTs = evaluatePhotoQuests({ lat: 35.64, lon: 139.765, hour: 17.5, vehicle: null }, res1.progress, 0);
  assert.equal(resZeroTs.newlyCompleted.length, 1);
  assert.equal(resZeroTs.newlyCompleted[0].id, 'tokyo-bay-skyline');
  assert.ok(resZeroTs.progress.completed['tokyo-bay-skyline'] > 0);

  // Unknown quest IDs and invalid timestamps are stripped on load
  store.setItem(PHOTO_QUESTS_STORAGE_KEY, JSON.stringify({ completed: { 'bogus-id': 123, 'fuji-vista': -5, 'arashiyama-snap': 999 } }));
  const sanitized = loadPhotoQuestProgress(store);
  assert.deepEqual(sanitized.completed, { 'arashiyama-snap': 999 });

  const cleared = resetPhotoQuestProgress(store);
  assert.deepEqual(cleared.completed, {});
  assert.deepEqual(loadPhotoQuestProgress(store).completed, {});
});

test('Wave P UI & scene integration contracts preserve SpaceMouse hooks and add unified tabs, strat HUD, and quests', () => {
  const astroSrc = readFileSync(resolve('src/components/KyotoHero.astro'), 'utf8');
  const sceneSrc = readFileSync(resolve('src/scripts/hero/scene.ts'), 'utf8');
  const homeSrc = readFileSync(resolve('src/scripts/hero/home.ts'), 'utf8');

  // Existing SpaceMouse attributes stay intact while unified with Gamepad tabs
  for (const attr of ['data-sm-toggle', 'data-sm-panel', 'data-sm-connect-driver', 'data-sm-connect-usb', 'data-ctrl-tab="gamepad"', 'data-ctrl-tab="spacemouse"', 'data-gp-sens', 'data-gp-deadzone', 'data-gp-invert-y']) {
    assert.ok(astroSrc.includes(attr), `KyotoHero.astro includes ${attr}`);
  }
  assert.ok(astroSrc.includes('data-strat-hud') && astroSrc.includes('data-strat-skip'), 'Stratospheric HUD wired');
  assert.ok(astroSrc.includes('data-photo-quests') && astroSrc.includes('data-quests-drawer'), 'Photo Quests tucked inside Pro Viewfinder');

  assert.ok(sceneSrc.includes('createGamepadInput(') && sceneSrc.includes('gamepadInput.destroy()'), 'scene.ts wires & destroys gamepad');
  assert.ok(sceneSrc.includes('computeUnifiedSpeedLines('), 'scene.ts uses unified zero-extra-DC speed lines');
  assert.ok(sceneSrc.includes('createStratosphericArc(') && sceneSrc.includes('cancelStratosphericTravel()'), 'scene.ts wires stratospheric travel');
  assert.ok(homeSrc.includes('evaluatePhotoQuests(') && homeSrc.includes('onStratosphericTravel'), 'home.ts wires photo quests & strat HUD');
});
