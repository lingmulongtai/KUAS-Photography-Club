import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  SHINKANSEN_CORRIDORS,
  createNationwideLiving,
  sampleNationwideParkWoodland,
} from '../src/scripts/hero/nationwide-living.ts';
import {
  createAudioEnvContext,
  updateAudioEnvContext,
} from '../src/scripts/hero/hero-audio-context.ts';
import {
  adjustSeasonsForLocation,
  computeAmbientAudioParams,
  computeSeasonalAudioParams,
  createHeroAudio,
} from '../src/scripts/hero/hero-audio.ts';
import { audioSeasonProfile, seasonWeights } from '../src/scripts/hero/seasons.ts';

test('sampleAudioSources enforces zero-work OFF gate and zero-GC snapshot reuse at Tokyo-Shinagawa', () => {
  const env = createEnv();
  const living = createNationwideLiving(env, () => 12, () => []);
  try {
    const lpTokyoShinagawa = toLocal(35.655, 139.752);
    const origin = { ox: lpTokyoShinagawa.x, oz: lpTokyoShinagawa.z, sx: 1, sy: 1 };
    living.update(0.016, lpTokyoShinagawa.x, lpTokyoShinagawa.z, 3, false, origin);

    // Sound OFF -> immediate null return with zero work
    assert.equal(living.sampleAudioSources(lpTokyoShinagawa.x, lpTokyoShinagawa.z, false), null);

    // Sound ON -> preallocated snapshot reused in-place across calls (zero GC)
    const snapA = living.sampleAudioSources(lpTokyoShinagawa.x, lpTokyoShinagawa.z, true);
    const snapB = living.sampleAudioSources(lpTokyoShinagawa.x, lpTokyoShinagawa.z, true);
    assert.ok(snapA !== null);
    assert.strictEqual(snapA, snapB, 'snapshot struct must be preallocated and reused');
    assert.strictEqual(snapA.trafficProbe, snapB.trafficProbe);
    assert.strictEqual(snapA.trainFleet, snapB.trainFleet);

    // Active Shinkansen consists exist near Tokyo-Shinagawa with 'shinkansen-' routeIds and elevated viaduct state
    assert.ok(snapA.trainFleet.serviceCount > 0, 'Tokyo-Shinagawa must expose live Shinkansen consists');
    for (let i = 0; i < snapA.trainFleet.serviceCount; i++) {
      const routeId = snapA.trainFleet.routeIds[snapA.trainFleet.svcRoute[i]];
      assert.ok(routeId.startsWith('shinkansen-'), `expected shinkansen- prefix, got ${routeId}`);
      assert.equal(snapA.trainFleet.svcVisible[i], 1);
      assert.equal(snapA.trainFleet.svcState[i], 1, 'Shinkansen runs on elevated viaducts');
      assert.ok(snapA.trainFleet.svcSpeed[i] >= 60);
      assert.ok(snapA.trainFleet.svcHalfSpan[i] > 0);
    }

    // Verify rendered Shinkansen mesh instance positions match audio consist positions 1:1
    const shinkMesh = living.group.getObjectByName('nationwide-living-shinkansen');
    assert.ok(shinkMesh);
    const iPos = shinkMesh.geometry.getAttribute('iPos');
    const anchorX = origin.ox + living.group.position.x;
    const anchorZ = origin.oz + living.group.position.z;
    let matchedAnyConsist = false;
    for (let s = 0; s < snapA.trainFleet.serviceCount; s++) {
      const sx = snapA.trainFleet.svcX[s];
      const sy = snapA.trainFleet.svcY[s];
      const sz = snapA.trainFleet.svcZ[s];
      let minDist = Infinity;
      for (let k = 0; k < shinkMesh.geometry.instanceCount; k++) {
        const rx = anchorX + iPos.getX(k);
        const ry = iPos.getY(k);
        const rz = anchorZ + iPos.getZ(k);
        const d = Math.hypot(rx - sx, ry - sy, rz - sz);
        if (d < minDist) minDist = d;
      }
      // Midpoint of an even 8-car consist sits exactly 12.5 m (half a 25 m car pitch) from its two middle cars
      assert.ok(
        minDist <= 14.0,
        `audio consist ${s} must lie directly on its rendered Shinkansen cars (nearest car dist=${minDist.toFixed(2)} m)`,
      );
      matchedAnyConsist = true;
    }
    assert.ok(matchedAnyConsist);

    // Verify rendered traffic headlights/taillights match nearest audio traffic probe 1:1
    const trafficMesh = living.group.getObjectByName('nationwide-living-traffic');
    assert.ok(trafficMesh);
    assert.equal(snapA.trafficProbe.hasNearest, true, 'Tokyo-Shinagawa must expose nearest live road vehicle');
    assert.ok(snapA.trafficProbe.flowDensity > 0);
    const tPos = trafficMesh.geometry.getAttribute('position');
    const lightCount = trafficMesh.geometry.drawRange.count;
    let minCarErr = Infinity;
    for (let v = 0; v + 1 < lightCount; v += 2) {
      const mx = anchorX + (tPos.getX(v) + tPos.getX(v + 1)) * 0.5;
      const my = (tPos.getY(v) + tPos.getY(v + 1)) * 0.5;
      const mz = anchorZ + (tPos.getZ(v) + tPos.getZ(v + 1)) * 0.5;
      const err = Math.hypot(
        mx - snapA.trafficProbe.carX,
        my - snapA.trafficProbe.carY,
        mz - snapA.trafficProbe.carZ,
      );
      if (err < minCarErr) minCarErr = err;
    }
    assert.ok(minCarErr < 0.05, `nearest audio vehicle must match rendered headlight/taillight midpoint (err=${minCarErr})`);
  } finally {
    living.dispose();
  }
});

test('Tokyo-Shinagawa live Shinkansen spatializes left-to-right stereo pan, Doppler shift, and strictly zero crossing bells', () => {
  const env = createEnv();
  const living = createNationwideLiving(env, () => 10, () => []);
  const ctx = createAudioEnvContext();

  try {
    // Listener near Tokyo-Shinagawa Tokaido Shinkansen corridor (35.655, 139.752) and trackside at Hamamatsucho
    const lpShinagawa = toLocal(35.655, 139.752);
    const origin = { ox: lpShinagawa.x, oz: lpShinagawa.z, sx: 1, sy: 1 };

    // Also test right beside the Tokaido Shinkansen Hamamatsucho-Shinagawa straightaway so we watch a full
    // approach -> abeam -> recede pass-by along the live corridor with camera facing East (right = +Z South).
    const tokaido = SHINKANSEN_CORRIDORS.find((c) => c.id === 'tokaido-tokyo-yokohama');
    assert.ok(tokaido);
    // Point 35 m west of the Hamamatsucho waypoint [35.6555, 139.7570]
    const wpHama = toLocal(35.6555, 139.7570);
    const tracksideX = wpHama.x - 35;
    const tracksideZ = wpHama.z;

    let sawShinagawaPresence = false;
    let sawApproachingLeft = false;
    let sawAbeam = false;
    let sawRecedingRight = false;
    let prevSignPan = null;
    let sawSmoothFlip = false;

    // Step simulation in 0.25 s increments over 180 s (covers full loop spacing of 62 m/s Tokaido consists)
    const dt = 0.25;
    const steps = 720;
    for (let i = 0; i < steps; i++) {
      living.update(dt, lpShinagawa.x, lpShinagawa.z, 3, false, origin);

      // A. Check exact prompt coordinate (35.655, 139.752)
      const snapShinagawa = living.sampleAudioSources(lpShinagawa.x, lpShinagawa.z, true);
      assert.ok(snapShinagawa !== null);
      updateAudioEnvContext(
        {
          camX: lpShinagawa.x,
          camY: 25,
          camZ: lpShinagawa.z,
          rx: 0,
          ry: 0,
          rz: 1, // Looking east (+X) -> right ear points south (+Z)
          groundY: 10,
          aglM: 15,
          inKansai: false,
          nationwideUrbanDensity: () => 0.78,
          trafficProbe: snapShinagawa.trafficProbe,
          trainFleet: snapShinagawa.trainFleet,
          crossingResult: null,
        },
        ctx,
      );
      assert.equal(ctx.crossingActive, false, 'crossingActive must ALWAYS be false outside Kansai');
      assert.equal(ctx.crossingIntensity, 0, 'crossingIntensity must ALWAYS be 0 outside Kansai');
      if (ctx.trainPresence > 0) {
        sawShinagawaPresence = true;
        assert.equal(ctx.trainKind, 'shinkansen');
        assert.equal(ctx.trainElevated, true);
        assert.equal(ctx.trainSpeedMps, tokaido.speedMps);
      }

      // B. Watch a single southbound Shinkansen pass trackside (pan: left < 0 -> abeam ~0 -> right > 0, Doppler + -> -)
      const snapTrack = living.sampleAudioSources(tracksideX, tracksideZ, true);
      assert.ok(snapTrack !== null);
      updateAudioEnvContext(
        {
          camX: tracksideX,
          camY: 22,
          camZ: tracksideZ,
          rx: 0,
          ry: 0,
          rz: 1, // Facing east (+X) -> north is left (-), south is right (+)
          groundY: 10,
          aglM: 12,
          inKansai: false,
          trafficProbe: snapTrack.trafficProbe,
          trainFleet: snapTrack.trainFleet,
          // Even if a stale Kansai crossing result were accidentally left populated, !inKansai must force it silent!
          crossingResult: { active: true, intensity: 0.95, distM: 10, pan: 0, crossingId: 9, isTram: false },
        },
        ctx,
      );
      assert.equal(ctx.crossingActive, false, 'Shinkansen / !inKansai must NEVER ring a crossing bell');
      assert.equal(ctx.crossingIntensity, 0, 'Shinkansen / !inKansai crossingIntensity must stay strictly 0');

      if (ctx.trainPresence > 0.25) {
        assert.equal(ctx.trainKind, 'shinkansen');
        assert.equal(ctx.trainElevated, true);
        if (ctx.trainPan < -0.35 && ctx.trainRadialVel > 25) {
          sawApproachingLeft = true;
        }
        if (sawApproachingLeft && Math.abs(ctx.trainPan) < 0.25 && ctx.trainDistM < 65) {
          sawAbeam = true;
        }
        if (sawAbeam && ctx.trainPan > 0.35 && ctx.trainRadialVel < -25) {
          sawRecedingRight = true;
        }
        if (prevSignPan !== null && prevSignPan < -0.15 && ctx.trainPan > -0.15 && ctx.trainPan < 0.45) {
          sawSmoothFlip = true;
        }
        prevSignPan = ctx.trainPan;
      } else {
        prevSignPan = null;
      }
    }

    assert.ok(sawShinagawaPresence, 'Tokaido Shinkansen must be audible at Tokyo-Shinagawa (35.655, 139.752)');
    assert.ok(sawApproachingLeft, 'approaching southbound Shinkansen must pan left with positive Doppler radialVel');
    assert.ok(sawAbeam, 'passing Shinkansen must center pan near 0 when abeam of listener');
    assert.ok(sawRecedingRight, 'receding southbound Shinkansen must pan right with negative Doppler radialVel');
    assert.ok(sawSmoothFlip, 'stereo pan must cross smoothly through zero from left to right');
  } finally {
    living.dispose();
  }
});

test('absent corridors (Okinawa/Sapporo) and Kansai handoff produce zero nationwide train presence and zero crossing bells', () => {
  const env = createEnv();
  const living = createNationwideLiving(env, () => 20, () => []);
  const ctx = createAudioEnvContext();

  try {
    // 1. Okinawa: far from all Shinkansen corridors
    const lpOkinawa = toLocal(26.217, 127.719);
    living.update(0.016, lpOkinawa.x, lpOkinawa.z, 3, false, { ox: lpOkinawa.x, oz: lpOkinawa.z, sx: 1, sy: 1 });
    const okiSnap = living.sampleAudioSources(lpOkinawa.x, lpOkinawa.z, true);
    assert.ok(okiSnap !== null);
    assert.equal(okiSnap.trainFleet.serviceCount, 0);
    updateAudioEnvContext(
      {
        camX: lpOkinawa.x,
        camY: 45,
        camZ: lpOkinawa.z,
        rx: 1,
        ry: 0,
        rz: 0,
        groundY: 20,
        aglM: 25,
        inKansai: false,
        trafficProbe: okiSnap.trafficProbe,
        trainFleet: okiSnap.trainFleet,
        crossingResult: null,
      },
      ctx,
    );
    assert.equal(ctx.trainPresence, 0);
    assert.equal(ctx.trainDistM, Infinity);
    assert.equal(ctx.crossingActive, false);
    assert.equal(ctx.crossingIntensity, 0);

    // 2. Sapporo: no Shinkansen corridor within 35 km
    const lpSapporo = toLocal(43.061, 141.354);
    living.update(0.016, lpSapporo.x, lpSapporo.z, 3, false, { ox: lpSapporo.x, oz: lpSapporo.z, sx: 1, sy: 1 });
    const sapSnap = living.sampleAudioSources(lpSapporo.x, lpSapporo.z, true);
    assert.ok(sapSnap !== null);
    assert.equal(sapSnap.trainFleet.serviceCount, 0);
    updateAudioEnvContext(
      {
        camX: lpSapporo.x,
        camY: 45,
        camZ: lpSapporo.z,
        rx: 1,
        ry: 0,
        rz: 0,
        groundY: 20,
        aglM: 25,
        inKansai: false,
        trafficProbe: sapSnap.trafficProbe,
        trainFleet: sapSnap.trainFleet,
      },
      ctx,
    );
    assert.equal(ctx.trainPresence, 0);
    assert.equal(ctx.crossingActive, false);
    assert.equal(ctx.crossingIntensity, 0);

    // 3. Return to Kansai: nationwide living deactivates and clears audio snapshot cleanly
    living.update(0.016, 0, 0, 3, true);
    const kansaiSnap = living.sampleAudioSources(0, 0, true);
    assert.ok(kansaiSnap !== null);
    assert.equal(kansaiSnap.trainFleet.serviceCount, 0);
    assert.equal(kansaiSnap.trafficProbe.hasNearest, false);
    assert.equal(kansaiSnap.trafficProbe.flowDensity, 0);
  } finally {
    living.dispose();
  }
});

test('Tokyo-Shinagawa live nationwide road traffic spatializes passing vehicles and attenuates cleanly with altitude', () => {
  const env = createEnv();
  const living = createNationwideLiving(env, () => 8, () => []);
  const ctx = createAudioEnvContext();

  try {
    const lpTokyo = toLocal(35.655, 139.752);
    const origin = { ox: lpTokyo.x, oz: lpTokyo.z, sx: 1, sy: 1 };

    let bestLowStrength = 0;
    let bestSnap = null;
    // Advance briefly so live Dai-ichi Keihin vehicles flow right past (35.655, 139.752)
    for (let i = 0; i < 40; i++) {
      living.update(0.25, lpTokyo.x, lpTokyo.z, 3, false, origin);
      const snap = living.sampleAudioSources(lpTokyo.x, lpTokyo.z, true);
      assert.ok(snap !== null);
      updateAudioEnvContext(
        {
          camX: lpTokyo.x,
          camY: 20,
          camZ: lpTokyo.z,
          rx: 1,
          ry: 0,
          rz: 0,
          groundY: 8,
          aglM: 12,
          inKansai: false,
          nationwideUrbanDensity: () => 0.75,
          trafficProbe: snap.trafficProbe,
          trainFleet: snap.trainFleet,
        },
        ctx,
      );
      if (ctx.carPassStrength > bestLowStrength) {
        bestLowStrength = ctx.carPassStrength;
        bestSnap = { ...snap.trafficProbe };
      }
    }

    assert.ok(bestLowStrength > 0.3, `expected audible live road pass-by near Tokyo-Shinagawa, got ${bestLowStrength}`);
    assert.ok(bestSnap && bestSnap.hasNearest && bestSnap.flowDensity > 0);

    // Low altitude (12 m AGL) vs mid altitude (90 m AGL) vs high altitude (150 m AGL)
    updateAudioEnvContext(
      {
        camX: lpTokyo.x,
        camY: 20,
        camZ: lpTokyo.z,
        rx: 1,
        ry: 0,
        rz: 0,
        groundY: 8,
        aglM: 12,
        inKansai: false,
        trafficProbe: bestSnap,
      },
      ctx,
    );
    const lowStr = ctx.carPassStrength;
    assert.ok(lowStr > 0.3);
    assert.ok(ctx.carPassSpeed > 10);
    assert.ok(ctx.roadProximity > 0);
    assert.ok(Math.abs(ctx.carPassPan) <= 0.88);

    updateAudioEnvContext(
      {
        camX: lpTokyo.x,
        camY: 98,
        camZ: lpTokyo.z,
        rx: 1,
        ry: 0,
        rz: 0,
        groundY: 8,
        aglM: 90,
        inKansai: false,
        trafficProbe: bestSnap,
      },
      ctx,
    );
    assert.ok(ctx.carPassStrength > 0 && ctx.carPassStrength < lowStr * 0.5, 'mid altitude attenuates passing traffic');

    updateAudioEnvContext(
      {
        camX: lpTokyo.x,
        camY: 158,
        camZ: lpTokyo.z,
        rx: 1,
        ry: 0,
        rz: 0,
        groundY: 8,
        aglM: 150,
        inKansai: false,
        trafficProbe: bestSnap,
      },
      ctx,
    );
    assert.equal(ctx.carPassStrength, 0, 'high altitude (>= 135 m AGL) silences individual passing cars');
    assert.equal(ctx.carPassPan, 0);
    assert.equal(ctx.carPassSpeed, 0);
    assert.equal(ctx.carIsBus, false);
  } finally {
    living.dispose();
  }
});

test('nationwide parks and rural nature cues outside Kansai drive woodland/nature factors smoothly', () => {
  const ctx = createAudioEnvContext();

  // Yoyogi Park & Meiji Jingu inside Tokyo: high park woodland density lifts forestFactor even amid urban surroundings
  const yoyogi = toLocal(35.6745, 139.6968);
  assert.ok(sampleNationwideParkWoodland(yoyogi.x, yoyogi.z) > 0.9);
  updateAudioEnvContext(
    {
      camX: yoyogi.x,
      camY: 50,
      camZ: yoyogi.z,
      rx: 1,
      ry: 0,
      rz: 0,
      groundY: 32,
      aglM: 18,
      inKansai: false,
      nationwideUrbanDensity: () => 0.45,
      sampleWoodland: sampleNationwideParkWoodland,
      waterSample: () => 0,
    },
    ctx,
  );
  assert.ok(ctx.forestFactor > 0.8, `expected Yoyogi Park forestFactor > 0.8, got ${ctx.forestFactor}`);
  assert.ok(ctx.ruralNatureFactor > 0.8);

  // Rural inland national-park lakeshore outside Kansai retains healthy ruralNatureFactor
  const kawaguchiko = toLocal(35.512, 138.755);
  updateAudioEnvContext(
    {
      camX: kawaguchiko.x,
      camY: 850,
      camZ: kawaguchiko.z,
      rx: 1,
      ry: 0,
      rz: 0,
      groundY: 830,
      aglM: 20,
      inKansai: false,
      nationwideUrbanDensity: () => 0.05,
      waterSample: () => 0.5,
    },
    ctx,
  );
  assert.equal(ctx.lakeFactor, 1);
  assert.ok(ctx.ruralNatureFactor > 0.55, 'rural inland lakeshore should remain nature-rich rather than flat');
});

test('May fresh-green audio profile and all-zero visual weights both yield natural May birdsong & breeze in hero-audio', () => {
  const base = {
    aglM: 30,
    nightFactor: 0,
    sunAltDeg: 24,
    clockHour: 8,
    rainIntensity: 0,
    snowIntensity: 0,
    forestFactor: 0.8,
    mountainFactor: 0.35,
    urbanFactor: 0.1,
    flying: false,
    vehicle: 'eagle',
    groundY: 50,
    latDeg: 35.01,
  };

  // 1. Explicit audioSeasonProfile('auto', 5)
  const mayProfile = audioSeasonProfile('auto', 5);
  const mayExplicit = computeSeasonalAudioParams({ ...base, ...mayProfile });
  assert.ok(mayExplicit.uguisuWeight > 0.3, `expected May uguisuWeight > 0.3, got ${mayExplicit.uguisuWeight}`);
  assert.ok(mayExplicit.springBirdWeight > 0.4, `expected May springBirdWeight > 0.4, got ${mayExplicit.springBirdWeight}`);
  assert.ok(mayExplicit.leafGain > 0.02, 'May forests should have fresh-green leaf rustle');
  assert.ok(mayExplicit.dayCicadaWeight < 0.05, 'May fresh-green must suppress midsummer daytime cicadas');
  assert.ok(mayExplicit.cicadaBedGain < 0.002, 'May fresh-green must suppress midsummer cicada drone');
  assert.equal(mayExplicit.autumnInsectWeight, 0);
  assert.equal(mayExplicit.winterHush, 0);

  // 2. Backwards-compatible visual May weights (all 4 visual weights === 0, freshGreen omitted)
  const visualMay = seasonWeights('auto', 5);
  assert.deepEqual(visualMay, { spring: 0, summer: 0, autumn: 0, snow: 0 });
  const mayZeroVisual = computeSeasonalAudioParams({
    ...base,
    spring: visualMay.spring,
    summer: visualMay.summer,
    autumn: visualMay.autumn,
    winter: visualMay.snow,
  });
  assert.ok(mayZeroVisual.uguisuWeight > 0.3, 'all-zero May visual weights must still trigger natural May uguisu');
  assert.ok(mayZeroVisual.springBirdWeight > 0.4, 'all-zero May visual weights must still trigger May songbirds');
  assert.ok(mayZeroVisual.leafGain > 0.02);
  assert.ok(
    mayZeroVisual.leafCutoff >= 700 && mayZeroVisual.leafCutoff <= 980,
    `May fresh-green leaf cutoff should stay in spring/early-summer band, got ${mayZeroVisual.leafCutoff}`,
  );
  assert.equal(mayZeroVisual.winterHush, 0);

  // 3. Ambient gentle fresh-green breeze lift in May
  const ambNeutral = computeAmbientAudioParams({
    aglM: 30, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.1, forestFactor: 0.8, mountainFactor: 0.35,
    flying: false, vehicle: 'eagle', freshGreenFactor: 0,
  });
  const ambMay = computeAmbientAudioParams({
    aglM: 30, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.1, forestFactor: 0.8, mountainFactor: 0.35,
    flying: false, vehicle: 'eagle', freshGreenFactor: mayProfile.freshGreen,
  });
  assert.ok(ambMay.breezeGain > ambNeutral.breezeGain, 'May freshGreenFactor adds gentle breeze lift');

  // 4. High alpine Mt. Fuji summit still suppresses lowland May birds & freshGreen cleanly
  const fujiMaySeasons = adjustSeasonsForLocation(mayProfile, 35.36, 3776);
  assert.equal(fujiMaySeasons.freshGreen, 0);
  const fujiMay = computeSeasonalAudioParams({ ...base, ...mayProfile, groundY: 3776, latDeg: 35.36, forestFactor: 0 });
  assert.equal(fujiMay.uguisuWeight, 0);
  assert.equal(fujiMay.springBirdWeight, 0);
  assert.equal(fujiMay.leafGain, 0);
});

test('createHeroAudio plays May fresh-green birdsong on all-zero visual weights and never rings crossing bells for nationwide Shinkansen', async (t) => {
  const createdOscs = [];
  const createdSources = [];
  let activeCtx = null;
  const makeParam = (v = 0) => ({
    value: v,
    setValueAtTime(val) { this.value = val; },
    linearRampToValueAtTime(val) { this.value = val; },
    exponentialRampToValueAtTime(val) { this.value = val; },
    setTargetAtTime(val) { this.value = val; },
  });
  class MockAudioContext {
    sampleRate = 48000;
    currentTime = 1;
    state = 'running';
    destination = {};
    constructor() { activeCtx = this; }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createGain() { return { gain: makeParam(0), connect() {}, disconnect() {} }; }
    createBiquadFilter() { return { type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), connect() {}, disconnect() {} }; }
    createDynamicsCompressor() {
      return {
        threshold: makeParam(-10), knee: makeParam(14), ratio: makeParam(6),
        attack: makeParam(0.005), release: makeParam(0.14), connect() {},
      };
    }
    createStereoPanner() { return { pan: makeParam(0), connect() {}, disconnect() {} }; }
    createBuffer(_ch, len) {
      const arr = new Float32Array(len);
      return { duration: len / this.sampleRate, getChannelData: () => arr };
    }
    createBufferSource() {
      const node = { buffer: null, loop: false, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      createdSources.push(node);
      return node;
    }
    createOscillator() {
      const node = { type: 'sine', frequency: makeParam(440), onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      createdOscs.push(node);
      return node;
    }
  }

  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: MockAudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && createdSources.length < 4) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(createdSources.length >= 4);

  // 1. Live nationwide Shinkansen pass-by with crossing.active = false -> wires train branch with 0 clacks and 0 crossing bells
  const sourcesBeforeTrain = createdSources.length;
  audio.update({
    dt: 0.016,
    aglM: 18,
    nightFactor: 0,
    rainIntensity: 0,
    snowIntensity: 0,
    stormFlash: 0,
    urbanFactor: 0.7,
    forestFactor: 0,
    mountainFactor: 0,
    sunAltDeg: 30,
    clockHour: 13,
    seasons: { spring: 0, summer: 0, autumn: 0, winter: 1 },
    train: { presence: 0.9, distM: 45, speedMps: 62, pan: -0.3, kind: 'shinkansen', elevated: true, radialVel: -52 },
    crossing: { active: false, intensity: 0, distM: 0, pan: 0, isTram: false },
    flying: false,
    vehicle: 'eagle',
  });
  assert.equal(createdOscs.length, 1, 'only the single lazy train traction oscillator should be created (zero crossing bells)');
  assert.equal(createdSources.length - sourcesBeforeTrain, 2, 'Shinkansen adds rumble + aero noise beds only (zero clacks)');

  // 2. May fresh-green morning forest with all-zero visual weights triggers natural birdsong (never dead silent!)
  const oscsBeforeMay = createdOscs.length;
  audio.update({
    dt: 0.016,
    aglM: 25,
    nightFactor: 0,
    rainIntensity: 0,
    snowIntensity: 0,
    stormFlash: 0,
    urbanFactor: 0.05,
    forestFactor: 0.85,
    mountainFactor: 0.35,
    sunAltDeg: 24,
    clockHour: 7.5,
    seasons: { spring: 0, summer: 0, autumn: 0, winter: 0 },
    flying: false,
    vehicle: 'eagle',
  });
  activeCtx.currentTime += 12;
  audio.update({
    dt: 0.016,
    aglM: 25,
    nightFactor: 0,
    rainIntensity: 0,
    snowIntensity: 0,
    stormFlash: 0,
    urbanFactor: 0.05,
    forestFactor: 0.85,
    mountainFactor: 0.35,
    sunAltDeg: 24,
    clockHour: 7.5,
    seasons: { spring: 0, summer: 0, autumn: 0, winter: 0 },
    flying: false,
    vehicle: 'eagle',
  });
  assert.ok(
    createdOscs.length - oscsBeforeMay >= 2,
    'May with all-zero visual weights must still trigger natural spring birdsong/uguisu',
  );
});
