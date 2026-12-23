import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIRD_BASE_SPEED,
  BIRD_CEILING,
  BIRD_MIN_CLEARANCE,
  BIRD_UNLOADED_MIN_ALTITUDE,
  computeEagleStreamFocus,
  computeResumedEagleSpawn,
  createInitialBirdState,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';
import {
  AIRLINER_CEILING,
  AIRLINER_CRUISE_SPEED,
  AIRLINER_GEAR_HEIGHT,
  AIRLINER_MIN_CLEARANCE,
  NATIONWIDE_AIRLINER_BOUNDS,
  beginAirlinerTakeoff,
  computeAirlinerStreamFocus,
  computeResumedAirlinerSpawn,
  createAirlinerCruiseState,
  createRunwayApproachState,
  evaluateFlightPlan,
  evaluateRunwayGuidance,
  findBestRunwayGuidance,
  getRunwayFrame,
  resolveRunwayGroundElevation,
  stepAirlinerFlight,
} from '../src/scripts/hero/airliner-flight.ts';
import { AIRPORTS_CATALOG, metricScaleAtLat } from '../src/scripts/hero/airports-data.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { JAPAN_BOUNDS } from '../src/scripts/hero/render-origin.ts';

const kyotoGround = () => 40;
const testBounds = [-8000, -8000, 8000, 8000];

test('computeEagleStreamFocus: straight vs curved left/right bank turns, low-turn priority, and WGS84 metric accuracy at 43N vs 26N', () => {
  // 1. Straight high cruise -> 'cruise' priority along exact forward heading
  const straight = createInitialBirdState({ x: 0, y: 280, z: 0 }, 0, 0, kyotoGround, testBounds);
  straight.y = 280;
  straight.yawDeg = 0; // North (-Z)
  straight.bankDeg = 0;
  straight.pitchDeg = 0;
  straight.speed = 30;
  const fStraight = computeEagleStreamFocus(straight, 2.6, 40);
  assert.equal(fStraight.priority, 'cruise');
  assert.ok(Math.abs(fStraight.fwdX) < 1e-6, `expected straight North fwdX≈0, got ${fStraight.fwdX}`);
  assert.ok(Math.abs(fStraight.fwdZ - -1) < 1e-6, `expected straight North fwdZ≈-1, got ${fStraight.fwdZ}`);
  assert.ok(Math.abs(fStraight.lookaheadM - 30 * 2.6) < 0.1, `expected lookaheadM≈78, got ${fStraight.lookaheadM}`);
  assert.ok(Math.abs(fStraight.focusWx - straight.x) < 1e-6);
  assert.ok(fStraight.focusWz < straight.z - 70);

  // 2. Sharp right bank (+42 deg) heading North -> curved arc leads EAST (+X), NOT straight tangent (0)
  const rightTurn = { ...straight, bankDeg: 42 };
  const fRight = computeEagleStreamFocus(rightTurn, 2.6, 40);
  assert.equal(fRight.priority, 'low-turn', 'bank > 10 deg must switch to low-turn priority');
  assert.ok(fRight.focusWx > rightTurn.x + 10, `expected right-turn focus to curve East (+X), dx=${fRight.focusWx - rightTurn.x}`);
  assert.ok(fRight.focusWz < rightTurn.z, 'turning arc must still lead forward (North)');
  assert.ok(fRight.fwdX > 0.3 && fRight.fwdZ < 0, `expected unit vector curved East+North, got (${fRight.fwdX}, ${fRight.fwdZ})`);
  assert.ok(Math.abs(Math.hypot(fRight.fwdX, fRight.fwdZ) - 1) < 1e-6, 'fwd must be unit length');
  assert.ok(fRight.lookaheadM < fStraight.lookaheadM, 'low-turn should bias focus closer along the turning arc');

  // 3. Sharp left bank (-42 deg) heading North -> exact mirror curving WEST (-X)
  const leftTurn = { ...straight, bankDeg: -42 };
  const fLeft = computeEagleStreamFocus(leftTurn, 2.6, 40);
  assert.equal(fLeft.priority, 'low-turn');
  assert.ok(fLeft.focusWx < leftTurn.x - 10, `expected left-turn focus to curve West (-X), dx=${fLeft.focusWx - leftTurn.x}`);
  assert.ok(Math.abs((fLeft.focusWx - leftTurn.x) + (fRight.focusWx - rightTurn.x)) < 1e-6, 'left/right turns must be symmetric');
  assert.ok(Math.abs(fLeft.focusWz - fRight.focusWz) < 1e-6);
  assert.ok(Math.abs(fLeft.lookaheadM - fRight.lookaheadM) < 1e-6);

  // 4. Low altitude (AGL <= 120 m) even with 0 bank -> 'low-turn' priority & closer bias
  const lowStraight = { ...straight, y: 85, bankDeg: 0 };
  const fLow = computeEagleStreamFocus(lowStraight, 2.6, 40);
  assert.equal(fLow.priority, 'low-turn');
  assert.ok(fLow.lookaheadM < fStraight.lookaheadM, 'low AGL must pull focus closer for rooftops/colliders');

  // 5. Extreme max bank (68 deg) at full boost still leads forward into turn (never curls behind the eagle)
  const extremeCarve = { ...straight, bankDeg: 68, speed: 55, boostBlend: 1 };
  const fCarve = computeEagleStreamFocus(extremeCarve, 2.6, 40);
  assert.equal(fCarve.priority, 'low-turn');
  assert.ok(fCarve.fwdX > 0.5 && fCarve.fwdZ < -0.3, `max carve must stay forward-right, got (${fCarve.fwdX}, ${fCarve.fwdZ})`);

  // 6. True WGS84 metric accuracy at Hokkaido (43N) vs Okinawa (26N) flying East (yaw = 90)
  for (const site of [
    { name: 'Hokkaido 43N', lat: 43.06, lon: 141.35 },
    { name: 'Okinawa 26N', lat: 26.2, lon: 127.68 },
  ]) {
    const p = toLocal(site.lat, site.lon);
    const { sx, sy } = metricScaleAtLat(site.lat);
    const eastBird = createInitialBirdState({ x: p.x, y: 280, z: p.z }, 90, 0, () => 10, JAPAN_BOUNDS);
    eastBird.x = p.x;
    eastBird.y = 280;
    eastBird.z = p.z;
    eastBird.yawDeg = 90;
    eastBird.bankDeg = 0;
    eastBird.pitchDeg = 0;
    eastBird.speed = 40;

    const focus = computeEagleStreamFocus(eastBird, 2.6, 10);
    const trueDistM = Math.hypot((focus.focusWx - eastBird.x) * sx, (focus.focusWz - eastBird.z) * sy);
    assert.ok(
      Math.abs(trueDistM - focus.lookaheadM) < 0.25,
      `${site.name}: trueDist=${trueDistM.toFixed(2)} m vs lookaheadM=${focus.lookaheadM.toFixed(2)} m`,
    );
    assert.ok(
      Math.abs(trueDistM - 40 * 2.6) < 0.25,
      `${site.name}: expected 104 m true East lookahead, got ${trueDistM.toFixed(2)} m`,
    );

    // Also verify curved right turn at extreme latitudes stays true-metric
    eastBird.bankDeg = 36;
    const focusTurn = computeEagleStreamFocus(eastBird, 2.6, 10);
    const trueTurnDistM = Math.hypot((focusTurn.focusWx - eastBird.x) * sx, (focusTurn.focusWz - eastBird.z) * sy);
    assert.ok(
      Math.abs(trueTurnDistM - focusTurn.lookaheadM) < 0.25,
      `${site.name} curved turn: trueDist=${trueTurnDistM.toFixed(2)} m vs lookaheadM=${focusTurn.lookaheadM.toFixed(2)} m`,
    );
    assert.ok(focusTurn.focusWz > eastBird.z + 5, `${site.name}: right turn from East must curve South (+Z)`);
  }
});

test('stepBirdFlight with groundLoaded=() => false prevents nose-diving to 0 m and blocks perching on unloaded terrain', () => {
  const zeroDem = () => 0;
  const unloaded = () => false;

  // 1. Sustained full dive + boost over unloaded DEM tile returning 0 m must hold safe altitude floor
  const diver = createInitialBirdState({ x: 0, y: 260, z: 0 }, 0, 0, zeroDem, testBounds, 1.5, zeroDem);
  diver.y = 260;
  let minDiveY = Infinity;
  for (let i = 0; i < 360; i++) {
    stepBirdFlight(
      diver,
      { steerX: 0, steerY: -1, boost: true, speedMult: 1.5 },
      1 / 60,
      zeroDem,
      testBounds,
      zeroDem,
      undefined,
      { groundLoaded: unloaded },
    );
    if (diver.y < minDiveY) minDiveY = diver.y;
  }
  assert.ok(
    minDiveY >= BIRD_UNLOADED_MIN_ALTITUDE - 1e-4,
    `eagle dived below safe unloaded floor (${BIRD_UNLOADED_MIN_ALTITUDE} m): minY=${minDiveY.toFixed(2)} m`,
  );
  assert.ok(diver.pitchDeg >= -2, `expected nose pull-up near unloaded floor, got pitch=${diver.pitchDeg.toFixed(2)}`);

  // 2. Starting low over unloaded terrain and holding Brake/Land must NOT flare, perch, or sink toward 0 m
  const lander = createInitialBirdState({ x: 0, y: 60, z: 0 }, 0, 0, zeroDem, testBounds, 0.7, zeroDem);
  lander.y = 42;
  lander.speed = 13;
  let everFlaredOrLanded = false;
  let minLandY = Infinity;
  for (let i = 0; i < 240; i++) {
    stepBirdFlight(
      lander,
      { steerX: 0, steerY: -0.5, boost: false, brake: true, speedMult: 0.7 },
      1 / 60,
      zeroDem,
      testBounds,
      zeroDem,
      undefined,
      unloaded, // function shorthand also supported
    );
    if (lander.phase === 'flaring' || lander.phase === 'landed') everFlaredOrLanded = true;
    if (lander.y < minLandY) minLandY = lander.y;
  }
  assert.equal(everFlaredOrLanded, false, 'eagle must never flare or perch on unloaded terrain');
  assert.equal(lander.phase, 'flying');
  assert.ok(minLandY >= 41.9, `eagle must not sink toward 0 m on unloaded terrain, minY=${minLandY.toFixed(2)}`);
  assert.ok(lander.y > 60, `eagle started below unloaded floor should climb safely upward, ended y=${lander.y.toFixed(2)}`);

  // 3. Crossing from loaded ground mid-flare onto an unloaded tile immediately aborts flare
  const borderEagle = createInitialBirdState({ x: 0, y: 30, z: 0 }, 0, 0, zeroDem, testBounds, 0.7, zeroDem);
  borderEagle.y = 22;
  borderEagle.phase = 'flaring';
  stepBirdFlight(
    borderEagle,
    { steerX: 0, steerY: 0, boost: false, brake: true, speedMult: 0.7 },
    1 / 60,
    zeroDem,
    testBounds,
    zeroDem,
    undefined,
    { groundLoaded: unloaded },
  );
  assert.equal(borderEagle.phase, 'flying', 'entering unloaded tile mid-flare must abort landing flare');
});

test('computeResumedEagleSpawn & computeResumedAirlinerSpawn preserve heading, speed, cameraMode, assistEnabled, and safe clearance at Mt. Fuji & Sapporo', () => {
  const fuji = toLocal(35.3606, 138.7274);
  const sapporo = toLocal(43.0618, 141.3545);

  // Eagle resume at Mt. Fuji (3776 m) preserving heading, soaring speed, and cameraMode
  const eagleFuji = computeResumedEagleSpawn(
    fuji.x,
    fuji.z,
    3776,
    { yawDeg: 215, speed: 38, cameraMode: 'first-person' },
    160,
  );
  assert.equal(eagleFuji.phase, 'flying');
  assert.equal(eagleFuji.x, fuji.x);
  assert.equal(eagleFuji.z, fuji.z);
  assert.equal(eagleFuji.yawDeg, 215);
  assert.equal(eagleFuji.speed, 38);
  assert.equal(eagleFuji.cameraMode, 'first-person');
  assert.ok(eagleFuji.y >= 3776 + 159 && eagleFuji.y <= BIRD_CEILING, `Mt. Fuji eagle y=${eagleFuji.y}`);
  assert.equal(eagleFuji.bankDeg, 0);
  assert.equal(eagleFuji.pitchDeg, 0);

  // Eagle resume from perched (speed = 0) at Sapporo with tiny aglM still guarantees safe clearance & airborne speed
  const eagleSapporo = computeResumedEagleSpawn(
    sapporo.x,
    sapporo.z,
    25,
    { yawDeg: -30, speed: 0, cameraMode: 'chase' },
    5,
  );
  assert.equal(eagleSapporo.yawDeg, 330);
  assert.equal(eagleSapporo.speed, BIRD_BASE_SPEED);
  assert.equal(eagleSapporo.cameraMode, 'chase');
  assert.ok(eagleSapporo.y >= 25 + BIRD_MIN_CLEARANCE + 18, `Sapporo eagle safe floor y=${eagleSapporo.y}`);
  // Verify latitude-scaled velocity magnitude at 43N equals speed in true metres/s
  const { sx: sapSx, sy: sapSy } = metricScaleAtLat(43.0618);
  const eagleTrueSpd = Math.hypot(eagleSapporo.vx * sapSx, eagleSapporo.vz * sapSy);
  assert.ok(Math.abs(eagleTrueSpd - BIRD_BASE_SPEED) < 0.05, `Sapporo eagle true speed=${eagleTrueSpd.toFixed(2)}`);

  // Airliner resume at Mt. Fuji (3776 m) preserving cockpit mode & assistEnabled
  const jetFuji = computeResumedAirlinerSpawn(
    fuji.x,
    fuji.z,
    3776,
    { cameraMode: 'cockpit', assistEnabled: true },
    270,
  );
  assert.equal(jetFuji.phase, 'flying');
  assert.equal(jetFuji.cameraMode, 'cockpit');
  assert.equal(jetFuji.assistEnabled, true);
  assert.equal(jetFuji.yawDeg, 270);
  assert.equal(jetFuji.gearDown, false);
  assert.equal(jetFuji.flaps, 0);
  assert.equal(jetFuji.speed, AIRLINER_CRUISE_SPEED);
  assert.ok(
    jetFuji.y >= 3776 + AIRLINER_MIN_CLEARANCE + 200 && jetFuji.y <= AIRLINER_CEILING,
    `Mt. Fuji airliner y=${jetFuji.y}`,
  );

  // Airliner resume at Sapporo (25 m) preserving chase mode & assistEnabled=false
  const jetSapporo = computeResumedAirlinerSpawn(
    sapporo.x,
    sapporo.z,
    25,
    { cameraMode: 'chase', assistEnabled: false },
    45,
  );
  assert.equal(jetSapporo.cameraMode, 'chase');
  assert.equal(jetSapporo.assistEnabled, false);
  assert.equal(jetSapporo.yawDeg, 45);
  assert.ok(jetSapporo.y >= 25 + 600, `Sapporo airliner y=${jetSapporo.y}`);
  const jetTrueSpd = Math.hypot(jetSapporo.vx * sapSx, jetSapporo.vz * sapSy);
  assert.ok(Math.abs(jetTrueSpd - AIRLINER_CRUISE_SPEED) < 0.1, `Sapporo jet true speed=${jetTrueSpd.toFixed(2)}`);
});

test('computeAirlinerStreamFocus: high-altitude cruise projects far ahead, pre-descent & approach target runway before touchdown', () => {
  const hnd = AIRPORTS_CATALOG.find((a) => a.id === 'haneda');
  const hndLocal = toLocal(hnd.lat, hnd.lon);

  // 1. High-altitude cruise (FL280, 240 m/s, level, no active approach) -> 'cruise' priority far ahead
  const cruise = createAirlinerCruiseState(
    { x: hndLocal.x, y: 8500, z: hndLocal.z },
    260,
    0,
    () => 6,
    NATIONWIDE_AIRLINER_BOUNDS,
    false,
  );
  cruise.y = 8500;
  cruise.wheelAgl = 8490;
  cruise.speed = 240;
  cruise.verticalSpeedMps = 0;
  cruise.vy = 0;
  cruise.pitchDeg = 0;
  cruise.bankDeg = 0;
  cruise.activeRunwayId = null;

  const fCruise = computeAirlinerStreamFocus(cruise, 3.5);
  assert.equal(fCruise.priority, 'cruise');
  assert.ok(Math.abs(fCruise.lookaheadM - 240 * 3.5) < 1, `expected cruise lookahead=840 m, got ${fCruise.lookaheadM}`);
  assert.ok(Math.abs(Math.hypot(fCruise.fwdX, fCruise.fwdZ) - 1) < 1e-6);

  // High-speed warp cruise clamps cleanly inside [800, 14000]
  const fWarp = computeAirlinerStreamFocus({ ...cruise, speed: 650 }, 10);
  assert.equal(fWarp.priority, 'cruise');
  assert.ok(Math.abs(fWarp.lookaheadM - 6500) < 1, `expected warp lookahead=6500 m, got ${fWarp.lookaheadM}`);
  const fClamped = computeAirlinerStreamFocus({ ...cruise, speed: 650 }, 25);
  assert.equal(fClamped.lookaheadM, 14000, 'lookaheadM must cap at 14,000 m');

  // 2. Final approach to Itami 32L -> 'descent-runway' focused directly on runway threshold & touchdown zone BEFORE touchdown
  const itmRwy = getRunwayFrame('itm-32L');
  const finalPlane = createRunwayApproachState(() => 12, 'itm-32L', 3500, true);
  const fFinal = computeAirlinerStreamFocus(finalPlane, 3.5);
  assert.equal(fFinal.priority, 'descent-runway');
  const thresholdFocusX = itmRwy.startX + (itmRwy.ux * 250) / itmRwy.sx;
  const thresholdFocusZ = itmRwy.startZ + (itmRwy.uz * 250) / itmRwy.sy;
  const errToThresholdM = Math.hypot(
    (fFinal.focusWx - thresholdFocusX) * itmRwy.sx,
    (fFinal.focusWz - thresholdFocusZ) * itmRwy.sy,
  );
  assert.ok(
    errToThresholdM < 100,
    `final approach focus should lock onto ITM 32L threshold zone (<100 m), err=${errToThresholdM.toFixed(1)} m`,
  );

  // 3. Pre-descent 11 km out from Hiroshima (HIJ 10) at 1400 m AGL while descending (BEFORE final descent!)
  const hijRwy = getRunwayFrame('hij-10');
  const preDescent = createAirlinerCruiseState(
    {
      x: hijRwy.startX - (hijRwy.ux * 11000) / hijRwy.sx,
      y: 331 + 1400,
      z: hijRwy.startZ - (hijRwy.uz * 11000) / hijRwy.sy,
    },
    hijRwy.headingDeg,
    -3.5,
    () => 331,
    NATIONWIDE_AIRLINER_BOUNDS,
    false,
  );
  preDescent.x = hijRwy.startX - (hijRwy.ux * 11000) / hijRwy.sx;
  preDescent.z = hijRwy.startZ - (hijRwy.uz * 11000) / hijRwy.sy;
  preDescent.y = 331 + 1400;
  preDescent.wheelAgl = 1400;
  preDescent.speed = 135;
  preDescent.verticalSpeedMps = -7.5;
  preDescent.vy = -7.5;
  preDescent.activeRunwayId = 'hij-10';

  const plan = evaluateFlightPlan(preDescent, 'HIJ', 'hij-10');
  const fPre = computeAirlinerStreamFocus(preDescent, 3.5, { flightPlan: plan, groundY: 331 });
  assert.equal(fPre.priority, 'descent-runway', 'pre-descent at 11 km out must already enter descent-runway priority');
  const hijThreshX = hijRwy.startX + (hijRwy.ux * 250) / hijRwy.sx;
  const hijThreshZ = hijRwy.startZ + (hijRwy.uz * 250) / hijRwy.sy;
  const distPreFocusToRunwayM = Math.hypot(
    (fPre.focusWx - hijThreshX) * hijRwy.sx,
    (fPre.focusWz - hijThreshZ) * hijRwy.sy,
  );
  assert.ok(
    distPreFocusToRunwayM < 2500,
    `pre-descent 11 km out should pull focus strongly toward HIJ threshold before final, dist=${distPreFocusToRunwayM.toFixed(1)} m`,
  );
  assert.ok(fPre.lookaheadM > 8000 && fPre.lookaheadM <= 14000, `pre-descent lookaheadM=${fPre.lookaheadM.toFixed(1)}`);
});

test('Hiroshima Airport (HIJ, 331 m) delayed-DEM simulation: anchors cleanly at 331 m while unloaded and reconciles jump-free on DEM arrival', () => {
  const hijFrame = getRunwayFrame('hij-10');
  assert.equal(hijFrame.airportId, 'hiroshima');
  assert.equal(hijFrame.elevationM, 331);

  let demLoaded = false;
  let demElevationM = 0;
  const delayedGround = () => demElevationM;
  const elevOpts = { groundLoaded: () => demLoaded };

  // 1. Direct elevation resolution while DEM is unloaded returns 331 m (never 0 m), both with and without groundLoaded
  const resWithFlag = resolveRunwayGroundElevation(hijFrame.startX, hijFrame.startZ, hijFrame, delayedGround, elevOpts);
  assert.equal(resWithFlag.elevationM, 331);
  assert.equal(resWithFlag.fromLedger, true);

  const resInferred = resolveRunwayGroundElevation(hijFrame.startX, hijFrame.startZ, hijFrame, delayedGround);
  assert.equal(resInferred.elevationM, 331, 'inland high-elevation HIJ returning 0 m DEM must infer 331 m ledger even without groundLoaded');
  assert.equal(resInferred.fromLedger, true);

  // 2. Spawning on final approach to HIJ 10 while DEM returns 0 m anchors at 331 m + deckOffset (NEVER 0 m!)
  const plane = createRunwayApproachState(delayedGround, 'hij-10', 2200, true, 'chase', elevOpts);
  const gInit = evaluateRunwayGuidance(plane, hijFrame, delayedGround, elevOpts);
  assert.ok(Math.abs(gInit.deckY - (331 + hijFrame.deckOffset)) < 1e-4, `expected HIJ deckY=331.45, got ${gInit.deckY}`);
  assert.ok(plane.y > 440 && plane.y < 490, `expected HIJ 2.2 km final altitude ~469 m ASL (not ~138 m!), got ${plane.y.toFixed(1)}`);
  assert.deepEqual(gInit.papiWhiteLeftToRight, [true, true, false, false], 'expected 2W 2R PAPI on 3-deg glideslope at 331 m');

  const bestBefore = findBestRunwayGuidance(plane, delayedGround, null, elevOpts);
  assert.equal(bestBefore?.runway.runwayId, 'hij-10');
  assert.ok(Math.abs(bestBefore.deckY - 331.45) < 1e-4);

  // 3. Fly approach while DEM is still unloaded -> aircraft never drops toward 0 m
  for (let i = 0; i < 180; i++) {
    const res = stepAirlinerFlight(
      plane,
      { steerX: 0, steerY: 0, assist: true },
      1 / 60,
      delayedGround,
      delayedGround,
      NATIONWIDE_AIRLINER_BOUNDS,
      undefined,
      elevOpts,
    );
    assert.ok(res.guidance && Math.abs(res.guidance.deckY - 331.45) < 0.05, `HIJ deck drifted while unloaded: ${res.guidance?.deckY}`);
    assert.ok(plane.y > 335, `aircraft must stay well above 331 m plateau while unloaded, y=${plane.y.toFixed(1)}`);
  }

  // 4. Delayed DEM arrives with real surveyed plateau height 336 m (+5 m offset from 331 m AIP ledger)
  // Verify jump-free smooth reconciliation on both guidance deckY and aircraft attitude/position!
  demLoaded = true;
  demElevationM = 336;
  let prevDeckY = plane.anchoredDeckY;
  let maxDeckStepPerFrame = 0;
  for (let i = 0; i < 180; i++) {
    const res = stepAirlinerFlight(
      plane,
      { steerX: 0, steerY: 0, assist: true },
      1 / 60,
      delayedGround,
      delayedGround,
      NATIONWIDE_AIRLINER_BOUNDS,
      undefined,
      elevOpts,
    );
    const curDeckY = res.guidance?.deckY ?? prevDeckY;
    maxDeckStepPerFrame = Math.max(maxDeckStepPerFrame, Math.abs(curDeckY - prevDeckY));
    prevDeckY = curDeckY;
  }
  assert.ok(
    maxDeckStepPerFrame <= 0.12,
    `expected smooth jump-free DEM reconciliation (<= 0.12 m/frame), got maxStep=${maxDeckStepPerFrame.toFixed(3)} m`,
  );
  assert.ok(
    Math.abs(prevDeckY - (336 + hijFrame.deckOffset)) < 0.15,
    `expected deckY to converge cleanly to real DEM 336.45 m, got ${prevDeckY.toFixed(2)} m`,
  );

  // 5. Also verify touchdown & rollout while unloaded followed by late DEM arrival (+6 m) has zero single-frame altitude jump!
  demLoaded = false;
  demElevationM = 0;
  const landingJet = createRunwayApproachState(delayedGround, 'hij-10', 1200, true, 'chase', elevOpts);
  let touched = false;
  for (let i = 0; i < 2400; i++) {
    stepAirlinerFlight(
      landingJet,
      { steerX: 0, steerY: 0, brake: landingJet.phase === 'rollout', assist: true },
      1 / 60,
      delayedGround,
      delayedGround,
      NATIONWIDE_AIRLINER_BOUNDS,
      undefined,
      elevOpts,
    );
    if (landingJet.justTouchedDown) touched = true;
    if (landingJet.phase === 'rollout' && i > 10) break;
  }
  assert.ok(touched && landingJet.phase === 'rollout', 'expected clean HIJ touchdown anchored at 331 m while unloaded');
  assert.ok(
    landingJet.y > 334 && landingJet.y < 338,
    `expected HIJ touchdown elevation ~335.6 m ASL, got ${landingJet.y.toFixed(2)} m`,
  );

  // Now DEM arrives mid-rollout at 337 m (+6 m) -> aircraft Y must transition smoothly without teleporting!
  demLoaded = true;
  demElevationM = 337;
  let maxRollYJump = 0;
  for (let i = 0; i < 180; i++) {
    const py = landingJet.y;
    stepAirlinerFlight(
      landingJet,
      { steerX: 0, steerY: 0, brake: true, assist: true },
      1 / 60,
      delayedGround,
      delayedGround,
      NATIONWIDE_AIRLINER_BOUNDS,
      undefined,
      elevOpts,
    );
    maxRollYJump = Math.max(maxRollYJump, Math.abs(landingJet.y - py));
  }
  assert.ok(
    maxRollYJump <= 0.15,
    `expected zero altitude jump during rollout when HIJ DEM arrives, maxRollYJump=${maxRollYJump.toFixed(3)} m`,
  );
  assert.ok(
    Math.abs(landingJet.y - (337 + hijFrame.deckOffset + AIRLINER_GEAR_HEIGHT)) < 0.35,
    `expected rollout/stopped jet settled smoothly on 337 m DEM, y=${landingJet.y.toFixed(2)} m`,
  );

  // 6. Takeoff lineup on unloaded HIJ also anchors at 331 m (never 0 m)
  demLoaded = false;
  demElevationM = 0;
  landingJet.runwayRemainingM = 200;
  landingJet.x = hijFrame.startX + (hijFrame.ux * (hijFrame.length - 200)) / hijFrame.sx;
  landingJet.z = hijFrame.startZ + (hijFrame.uz * (hijFrame.length - 200)) / hijFrame.sy;
  beginAirlinerTakeoff(landingJet, delayedGround, elevOpts);
  assert.ok(
    Math.abs(landingJet.y - (331 + hijFrame.deckOffset + AIRLINER_GEAR_HEIGHT)) < 0.1,
    `expected HIJ takeoff lineup at 335.65 m while unloaded, got ${landingJet.y.toFixed(2)} m`,
  );
});
