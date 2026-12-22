import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import {
  BIRD_BANK_MAX_DEG,
  BIRD_BASE_SPEED,
  BIRD_BOOST_FOV_DEG,
  BIRD_BOOST_MULT,
  BIRD_BOUNDS_MARGIN,
  BIRD_CAM_BANK_MAX_DEG,
  BIRD_CEILING,
  BIRD_CHASE_DIST,
  BIRD_ENTER_MAX_AGL,
  BIRD_ENTER_SOFT_AGL,
  BIRD_MAX_FOV_OFFSET_DEG,
  BIRD_MIN_CLEARANCE,
  BIRD_PITCH_MAX_DEG,
  BIRD_PITCH_MIN_DEG,
  BIRD_ROLL_DURATION_SEC,
  BIRD_SPEED_DEFAULT,
  BIRD_SPEED_MAX,
  BIRD_SPEED_MIN,
  BIRD_YAW_RATE_DEG,
  EAGLE_PERCH_HEIGHT,
  clampBirdSpeed,
  computeBirdBankRollDeg,
  computeBirdChaseTarget,
  computeBirdFovOffset,
  computeEagleThermalLift,
  computeEagleYawRateDeg,
  computeLowAltitudeRush,
  computeWindStreakIntensity,
  computeWingtipTrailIntensity,
  createBirdChaseCamera,
  createInitialBirdState,
  stepBirdBankRoll,
  stepBirdChaseCamera,
  stepBirdFlight,
  triggerBirdBarrelRoll,
} from '../src/scripts/hero/bird-flight.ts';
import { metricScaleAtLat } from '../src/scripts/hero/airports-data.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { JAPAN_BOUNDS } from '../src/scripts/hero/render-origin.ts';
import { EXPLORE_CEILING } from '../src/scripts/hero/free-explore.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';

const flatGround = () => 40;
const testBounds = [-4000, -4000, 4000, 4000];

test('auto-levelling smoothly returns bank and pitch toward zero with no input', () => {
  const state = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround, testBounds);
  state.bankDeg = 38;
  state.pitchDeg = -28;

  for (let i = 0; i < 180; i++) {
    stepBirdFlight(state, { steerX: 0, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }

  assert.ok(Math.abs(state.bankDeg) < 0.25, `expected bank to auto-level near 0, got ${state.bankDeg}`);
  assert.ok(Math.abs(state.pitchDeg) < 0.5, `expected pitch to auto-level near 0, got ${state.pitchDeg}`);
});

test('pitch and bank reach acrobatic limits and drive crisp yaw turn rate', () => {
  const climb = createInitialBirdState({ x: 0, y: 300, z: 0 }, 0, 0, flatGround, testBounds);
  const dive = createInitialBirdState({ x: 0, y: 800, z: 0 }, 0, 0, flatGround, testBounds);

  for (let i = 0; i < 120; i++) {
    stepBirdFlight(climb, { steerX: 1, steerY: 1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
    stepBirdFlight(dive, { steerX: -1, steerY: -1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }

  assert.ok(climb.pitchDeg <= BIRD_PITCH_MAX_DEG + 1e-6 && climb.pitchDeg > BIRD_PITCH_MAX_DEG - 2, `climb pitch=${climb.pitchDeg}`);
  assert.ok(dive.pitchDeg >= BIRD_PITCH_MIN_DEG - 1e-6 && dive.pitchDeg < BIRD_PITCH_MIN_DEG + 2, `dive pitch=${dive.pitchDeg}`);
  assert.ok(climb.bankDeg > BIRD_BANK_MAX_DEG - 2 && climb.bankDeg <= BIRD_BANK_MAX_DEG + 1e-6);
  assert.ok(dive.bankDeg < -(BIRD_BANK_MAX_DEG - 2) && dive.bankDeg >= -BIRD_BANK_MAX_DEG - 1e-6);
  // Over 2 s of full-bank carving (~86 deg/s), right turns clockwise (~150 deg) and left turns counter-clockwise (~210 deg wrapped).
  assert.ok(climb.yawDeg > 110 && climb.yawDeg < 210, `expected right turn yaw, got ${climb.yawDeg}`);
  assert.ok(dive.yawDeg > 150 && dive.yawDeg < 250, `expected left turn wrapped yaw, got ${dive.yawDeg}`);
});

test('clearance never drops below 12 m over a raised ground / building ridge and pushes up softly', () => {
  // Raised plateau / mountain wall starting at z = -120 m rising sharply to 260 m.
  const ridgeGround = (_x, z) => {
    if (z < -120) return 260;
    if (z < -60) return 40 + ((z + 60) / -60) * 220;
    return 40;
  };
  const state = createInitialBirdState({ x: 0, y: 90, z: 40 }, 0, 0, ridgeGround, testBounds);
  state.y = ridgeGround(state.x, state.z) + 22;

  let minAgl = Infinity;
  let sawSoftLiftBeforeWall = false;
  for (let i = 0; i < 360; i++) {
    // Deliberately hold dive (steerY = -1) straight into the rising ridge!
    stepBirdFlight(state, { steerX: 0, steerY: -1, boost: true, speedMult: 1.5 }, 1 / 60, ridgeGround, testBounds);
    const agl = state.y - ridgeGround(state.x, state.z);
    if (agl < minAgl) minAgl = agl;
    if (state.z > -60 && state.z < 0 && state.pitchDeg > -10) sawSoftLiftBeforeWall = true;
  }

  assert.ok(minAgl >= BIRD_MIN_CLEARANCE - 1e-6, `expected AGL >= ${BIRD_MIN_CLEARANCE} m, got ${minAgl}`);
  assert.ok(state.z < -120, 'expected bird to fly over the ridge rather than stopping dead');
  assert.ok(sawSoftLiftBeforeWall, 'expected anticipatory soft push-up before hitting the ridge');
});

test('altitude never exceeds BIRD_CEILING even under sustained full climb and boost', () => {
  assert.equal(BIRD_CEILING, 5200);
  assert.ok(BIRD_CEILING <= EXPLORE_CEILING);
  const state = createInitialBirdState({ x: 0, y: BIRD_CEILING - 120, z: 0 }, 0, 10, flatGround, testBounds);
  state.y = BIRD_CEILING - 60;

  let maxY = -Infinity;
  for (let i = 0; i < 300; i++) {
    stepBirdFlight(state, { steerX: 0, steerY: 1, boost: true, speedMult: 3 }, 1 / 60, flatGround, testBounds);
    if (state.y > maxY) maxY = state.y;
  }

  assert.ok(maxY <= BIRD_CEILING + 1e-6, `expected y <= ${BIRD_CEILING}, got ${maxY}`);
  assert.ok(state.pitchDeg <= 1, `expected pitch to level near ceiling, got ${state.pitchDeg}`);
});

test('bounds turn-back steers the bird smoothly back inside travelBounds', () => {
  const smallBounds = [-2000, -2000, 2000, 2000];
  const minX = smallBounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = smallBounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = smallBounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = smallBounds[3] - BIRD_BOUNDS_MARGIN;

  // Start near the east edge heading straight east (yaw = 90).
  const state = createInitialBirdState({ x: maxX - 300, y: 200, z: 0 }, 90, 0, flatGround, smallBounds);
  state.x = maxX - 280;
  state.yawDeg = 90;

  let everEscaped = false;
  for (let i = 0; i < 480; i++) {
    stepBirdFlight(state, { steerX: 0, steerY: 0, boost: false, speedMult: 1.5 }, 1 / 60, flatGround, smallBounds);
    if (state.x < minX - 1e-6 || state.x > maxX + 1e-6 || state.z < minZ - 1e-6 || state.z > maxZ + 1e-6) {
      everEscaped = true;
    }
  }

  assert.equal(everEscaped, false, 'bird must never leave inner travelBounds');
  // Heading should have turned away from east (+X) back toward the interior (west, ~270 deg).
  const fwdX = Math.sin((state.yawDeg * Math.PI) / 180);
  assert.ok(fwdX < -0.2, `expected bird to turn back inward (fwdX < -0.2), got yaw=${state.yawDeg}, fwdX=${fwdX}`);
});

test('boost multiplier reaches x2.5 cruise speed and speeds up flapping', () => {
  const cruise = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround, testBounds);
  const boosted = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround, testBounds);

  for (let i = 0; i < 180; i++) {
    stepBirdFlight(cruise, { steerX: 0, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
    stepBirdFlight(boosted, { steerX: 0, steerY: 0, boost: true, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }

  assert.ok(Math.abs(cruise.speed - BIRD_BASE_SPEED) < 0.2, `expected cruise ~${BIRD_BASE_SPEED}, got ${cruise.speed}`);
  assert.ok(
    Math.abs(boosted.speed - BIRD_BASE_SPEED * BIRD_BOOST_MULT) < 0.5,
    `expected boost ~${BIRD_BASE_SPEED * BIRD_BOOST_MULT}, got ${boosted.speed}`,
  );
  assert.ok(
    Math.abs(boosted.speed / cruise.speed - BIRD_BOOST_MULT) < 0.03,
    `expected boost ratio ~${BIRD_BOOST_MULT}, got ${boosted.speed / cruise.speed}`,
  );
  assert.ok(boosted.flapAmp > 0.8 && cruise.flapAmp < 0.05, 'boost should flap vigorously while level cruise glides');
});

test('slider range clamp constrains values to [0.5, 3.0] and handles non-finite inputs', () => {
  assert.equal(clampBirdSpeed(0.1), BIRD_SPEED_MIN);
  assert.equal(clampBirdSpeed(-5), BIRD_SPEED_MIN);
  assert.equal(clampBirdSpeed(0.5), 0.5);
  assert.equal(clampBirdSpeed(1.0), 1.0);
  assert.equal(clampBirdSpeed(2.2), 2.2);
  assert.equal(clampBirdSpeed(3.0), 3.0);
  assert.equal(clampBirdSpeed(9.9), BIRD_SPEED_MAX);
  assert.equal(clampBirdSpeed(Number.NaN), BIRD_SPEED_DEFAULT);
  assert.equal(clampBirdSpeed(Number.POSITIVE_INFINITY), BIRD_SPEED_DEFAULT);
});

test('chase camera smoothly widens FOV on boost and suppresses FOV breathing under reduced motion', () => {
  const bird = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround, testBounds);
  const camNormal = createBirdChaseCamera({ x: 0, y: 200, z: 0 }, { x: 0, y: 0, z: -1 });
  const camReduced = createBirdChaseCamera({ x: 0, y: 200, z: 0 }, { x: 0, y: 0, z: -1 });

  for (let i = 0; i < 180; i++) {
    stepBirdFlight(bird, { steerX: 0, steerY: 0, boost: true, speedMult: 1 }, 1 / 60, flatGround, testBounds);
    stepBirdChaseCamera(camNormal, bird, 1 / 60, flatGround, false);
    stepBirdChaseCamera(camReduced, bird, 1 / 60, flatGround, true);
  }

  assert.ok(
    Math.abs(camNormal.fovOffset - BIRD_BOOST_FOV_DEG) < 0.25,
    `expected boost FOV offset ~${BIRD_BOOST_FOV_DEG}, got ${camNormal.fovOffset}`,
  );
  assert.equal(camReduced.fovOffset, 0, 'reduced motion must suppress FOV breathing');
  assert.equal(camReduced.rollDeg, 0, 'reduced motion must suppress camera roll');
});

test('angular chase camera keeps the bird centered at stable distance even during x3 boost full-bank turns', () => {
  const bird = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround, testBounds, 3.0);
  const cam = createBirdChaseCamera({ x: 0, y: 200, z: 0 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, bird, flatGround);

  let maxDistErr = 0;
  for (let i = 0; i < 240; i++) {
    stepBirdFlight(bird, { steerX: 1, steerY: 0, boost: true, speedMult: 3.0 }, 1 / 60, flatGround, testBounds);
    stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
    if (i > 60) {
      const dist = Math.hypot(bird.x - cam.x, bird.y - cam.y, bird.z - cam.z);
      maxDistErr = Math.max(maxDistErr, Math.abs(dist - 13.15));
    }
  }

  assert.ok(maxDistErr < 1.2, `expected stable chase distance during full-boost turn, maxErr=${maxDistErr}`);
});

test('chase camera keeps the horizon in view while climbing', () => {
  const bird = createInitialBirdState({ x: 0, y: 400, z: 0 }, 0, 0, () => 0);
  bird.pitchDeg = 35;
  const t = computeBirdChaseTarget(bird, () => 0);
  const dy = t.lookY - t.posY;
  const flat = Math.hypot(t.lookX - t.posX, t.lookZ - t.posZ);
  const upDeg = (Math.atan2(dy, flat) * 180) / Math.PI;
  assert.ok(upDeg < 15, `camera looks ${upDeg.toFixed(1)}° up on a full climb`);
});

test('computeBirdFovOffset scales smoothly with speed, boost, low-altitude rush, and cloud fly-through', () => {
  const cruise = computeBirdFovOffset({ speed: BIRD_BASE_SPEED, boostBlend: 0, agl: 140 });
  const fastCruise = computeBirdFovOffset({ speed: 44, boostBlend: 0, agl: 140 });
  const boost1x = computeBirdFovOffset({ speed: BIRD_BASE_SPEED * BIRD_BOOST_MULT, boostBlend: 1, agl: 140 });
  const boost3x = computeBirdFovOffset({ speed: BIRD_BASE_SPEED * BIRD_BOOST_MULT * 3, boostBlend: 1, agl: 140 });
  const lowAlt = computeBirdFovOffset({ speed: 40, boostBlend: 0, agl: 20 });
  const highAlt = computeBirdFovOffset({ speed: 40, boostBlend: 0, agl: 140 });
  const cloud = computeBirdFovOffset({ speed: 40, boostBlend: 0, agl: 140, cloudRush: 1 });

  assert.equal(cruise, 0);
  assert.ok(fastCruise > cruise && fastCruise < boost1x, `fastCruise=${fastCruise}`);
  assert.ok(Math.abs(boost1x - BIRD_BOOST_FOV_DEG) < 0.05, `boost1x=${boost1x}`);
  assert.ok(boost3x > boost1x && boost3x <= BIRD_MAX_FOV_OFFSET_DEG, `boost3x=${boost3x}`);
  assert.ok(lowAlt > highAlt + 1.5, `low-altitude rush should raise FOV: low=${lowAlt} high=${highAlt}`);
  assert.ok(cloud > highAlt + 1.0, `cloud fly-through should raise FOV: cloud=${cloud} high=${highAlt}`);
});

test('stepBirdBankRoll lags smoothly behind turn rate and zeroes under reduced motion', () => {
  const target = computeBirdBankRollDeg(BIRD_YAW_RATE_DEG, 45);
  assert.ok(target > 8 && target <= BIRD_CAM_BANK_MAX_DEG * 1.15, `target=${target}`);

  let roll = 0;
  let vel = 0;
  // First 0.15 s should lag behind full target (smooth ease-in, no snap).
  for (let i = 0; i < 9; i++) {
    const next = stepBirdBankRoll(roll, vel, BIRD_YAW_RATE_DEG, 45, 1 / 60, false);
    roll = next.rollDeg;
    vel = next.rollVel;
  }
  assert.ok(roll > 0.2 && roll < target * 0.5, `expected smooth roll lag early in turn, got ${roll} vs ${target}`);

  // Sustained turn settles smoothly near target without overshoot.
  for (let i = 0; i < 180; i++) {
    const next = stepBirdBankRoll(roll, vel, BIRD_YAW_RATE_DEG, 45, 1 / 60, false);
    roll = next.rollDeg;
    vel = next.rollVel;
  }
  assert.ok(Math.abs(roll - target) < 0.15, `expected settled roll ~${target}, got ${roll}`);

  // Reduced motion snaps to 0.
  const rm = stepBirdBankRoll(roll, vel, BIRD_YAW_RATE_DEG, 45, 1 / 60, true);
  assert.deepEqual(rm, { rollDeg: 0, rollVel: 0 });
});

test('dive swoop builds speed and trades stored energy for climb height on pull-up', () => {
  const swooper = createInitialBirdState({ x: 0, y: 500, z: 0 }, 0, 0, flatGround, testBounds);
  swooper.y = 500;
  for (let i = 0; i < 90; i++) {
    stepBirdFlight(swooper, { steerX: 0, steerY: -1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }
  assert.ok(swooper.swoopSpeed > 6, `diving should accumulate swoopSpeed, got ${swooper.swoopSpeed}`);
  assert.ok(swooper.speed > BIRD_BASE_SPEED * 1.35, `dive speed should exceed cruise, got ${swooper.speed}`);

  // Compare pulling up from identical altitude & pitch: the swooper carries dive energy into climb height.
  const plain = createInitialBirdState({ x: 0, y: swooper.y, z: 0 }, 0, 0, flatGround, testBounds);
  plain.y = swooper.y;
  plain.pitchDeg = swooper.pitchDeg;
  const startY = swooper.y;
  for (let i = 0; i < 90; i++) {
    stepBirdFlight(swooper, { steerX: 0, steerY: 1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
    stepBirdFlight(plain, { steerX: 0, steerY: 1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }
  assert.ok(
    swooper.y - startY > plain.y - startY + 3,
    `swoop pull-up should climb higher than no-swoop climb: swoop=${(swooper.y - startY).toFixed(1)} vs plain=${(plain.y - startY).toFixed(1)}`,
  );
  assert.ok(swooper.swoopSpeed < 3, `pull-up should spend stored swoop energy, remaining=${swooper.swoopSpeed}`);
});

test('wind streaks, low-altitude rush, and wingtip trails stay off at calm cruise and ramp smoothly', () => {
  assert.equal(computeWindStreakIntensity({ speed: BIRD_BASE_SPEED, boostBlend: 0, agl: 140 }), 0);
  const fastStreaks = computeWindStreakIntensity({ speed: 65, boostBlend: 1, agl: 140 });
  const lowStreaks = computeWindStreakIntensity({ speed: 36, boostBlend: 0, agl: 20 });
  const highStreaks = computeWindStreakIntensity({ speed: 36, boostBlend: 0, agl: 140 });
  assert.ok(fastStreaks > 0.5 && fastStreaks <= 1);
  assert.ok(lowStreaks > highStreaks + 0.15, `low-altitude rush should amplify streaks: low=${lowStreaks} high=${highStreaks}`);
  assert.ok(computeLowAltitudeRush(20, 40) > 0.6 && computeLowAltitudeRush(120, 40) === 0);

  assert.equal(computeWingtipTrailIntensity({ bankDeg: 5, boostBlend: 0, speed: BIRD_BASE_SPEED }), 0);
  assert.ok(computeWingtipTrailIntensity({ bankDeg: 38, boostBlend: 0, speed: 36 }) > 0.7);
  assert.ok(computeWingtipTrailIntensity({ bankDeg: 0, boostBlend: 1, speed: 55 }) > 0.7);
});

test('eagle soaring experiences gentle glide sink on flat ground and ridge lift near steep slopes', () => {
  const flat = createInitialBirdState({ x: 0, y: 220, z: 0 }, 0, 0, flatGround, testBounds);
  flat.y = 220;
  const startY = flat.y;
  for (let i = 0; i < 180; i++) {
    stepBirdFlight(flat, { steerX: 0, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }
  assert.ok(flat.y < startY - 1.2 && flat.y > startY - 5.5, `expected gentle glide sink, lost ${(startY - flat.y).toFixed(2)} m`);

  // Steep mountain slope (grade 0.45) produces positive ridge lift
  const ridge = (x, _z) => 40 + Math.max(0, x) * 0.45;
  const lift = computeEagleThermalLift(200, ridge(200, 0) + 90, 0, 20, ridge);
  assert.ok(lift > 1.2, `expected ridge lift > 1.2 m/s over mountain slope, got ${lift}`);
  assert.equal(computeEagleThermalLift(0, 140, 0, 0, flatGround), 0);
});

test('steep eagle bank induces slight nose-down tendency and reactive wing/tail posture', () => {
  const banking = createInitialBirdState({ x: 0, y: 260, z: 0 }, 0, 0, flatGround, testBounds);
  for (let i = 0; i < 120; i++) {
    stepBirdFlight(banking, { steerX: 1, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }
  assert.ok(banking.pitchDeg < -1.0 && banking.pitchDeg > -4.0, `expected subtle nose-down in steep bank, got ${banking.pitchDeg}`);
  assert.ok(banking.tailFan > 0.55, `expected fanned tail in steep turn, got ${banking.tailFan}`);
  assert.ok(Math.abs(computeEagleYawRateDeg(BIRD_BANK_MAX_DEG) - BIRD_YAW_RATE_DEG) < 1e-6);

  const diving = createInitialBirdState({ x: 0, y: 600, z: 0 }, 0, 0, flatGround, testBounds);
  for (let i = 0; i < 90; i++) {
    stepBirdFlight(diving, { steerX: 0, steerY: -1, boost: false, speedMult: 1.5 }, 1 / 60, flatGround, testBounds);
  }
  assert.ok(diving.diveTuck > 0.75, `expected tucked wings in dive, got ${diving.diveTuck}`);
});

test('eagle flares, lands onto ground/rooftop without clipping, stands perched, and takes off on flap', () => {
  const rooftop = (x, z) => (Math.abs(x) < 60 && Math.abs(z) < 180 ? 75 : 40);
  const eagle = createInitialBirdState({ x: 0, y: 100, z: 120 }, 0, 0, rooftop, testBounds);
  eagle.x = 0;
  eagle.z = 110;
  eagle.y = rooftop(0, 110) + 18;
  const cam = createBirdChaseCamera({ x: 0, y: eagle.y + 2, z: eagle.z + 12 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, eagle, rooftop);

  let sawFlare = false;
  let maxCamStep = 0;
  for (let i = 0; i < 600; i++) {
    const prevCamX = cam.x, prevCamY = cam.y, prevCamZ = cam.z;
    stepBirdFlight(eagle, { steerX: 0, steerY: 0, boost: false, brake: true, speedMult: 1 }, 1 / 60, rooftop, testBounds);
    stepBirdChaseCamera(cam, eagle, 1 / 60, rooftop, false);
    if (i > 10) {
      maxCamStep = Math.max(maxCamStep, Math.hypot(cam.x - prevCamX, cam.y - prevCamY, cam.z - prevCamZ));
    }
    if (eagle.phase === 'flaring') sawFlare = true;
    const surf = rooftop(eagle.x, eagle.z);
    assert.ok(eagle.y >= surf + EAGLE_PERCH_HEIGHT - 1e-4, `eagle clipped surface: y=${eagle.y} vs surf=${surf}`);
    if (eagle.phase === 'landed' && eagle.perchBlend > 0.9) break;
  }

  assert.ok(sawFlare, 'expected eagle to enter flaring phase before touchdown');
  assert.equal(eagle.phase, 'landed', `expected eagle to land, got ${eagle.phase}`);
  assert.equal(eagle.speed, 0);
  assert.ok(eagle.perchBlend > 0.85, `expected perched wing fold, got ${eagle.perchBlend}`);
  assert.ok(maxCamStep < 1.2, `expected smooth chase camera during landing transition, maxStep=${maxCamStep.toFixed(2)}`);

  // Trigger takeoff via boost/flap and verify return to flying above clearance
  for (let i = 0; i < 240; i++) {
    stepBirdFlight(eagle, { steerX: 0, steerY: 0, boost: i < 90, brake: false, speedMult: 1 }, 1 / 60, rooftop, testBounds);
  }
  assert.equal(eagle.phase, 'flying', `expected eagle to resume flying after takeoff, got ${eagle.phase}`);
  assert.ok(eagle.y - rooftop(eagle.x, eagle.z) >= BIRD_MIN_CLEARANCE, 'expected eagle safely above clearance after takeoff');
});

test('entering bird flight preserves normal viewing height and gently compresses very high overlooks', () => {
  const ground = () => 40;
  // Normal viewpoint (180 m AGL): stays right at viewing height without plummeting.
  const mid = createInitialBirdState({ x: 0, y: 220, z: 0 }, 0, -5, ground, testBounds, 1, ground);
  assert.ok(Math.abs((mid.y - 40) - 178) < 2, `expected ~178 m AGL, got ${(mid.y - 40).toFixed(1)}`);

  // High scenic overlook (Daimonji ~834 m AGL): compresses smoothly to ~420 m AGL instead of dropping to 120 m.
  const daimonji = createInitialBirdState({ x: 0, y: 40 + 834, z: 0 }, 250, -8, ground, testBounds, 1, ground);
  const daimonjiAgl = daimonji.y - 40;
  assert.ok(
    daimonjiAgl > BIRD_ENTER_SOFT_AGL + 80 && daimonjiAgl < BIRD_ENTER_MAX_AGL,
    `expected smooth high overlook AGL in (${BIRD_ENTER_SOFT_AGL + 80}..${BIRD_ENTER_MAX_AGL}), got ${daimonjiAgl.toFixed(1)}`,
  );

  // Extreme aerial height (1800 m AGL): stays capped comfortably below BIRD_ENTER_MAX_AGL.
  const extreme = createInitialBirdState({ x: 0, y: 40 + 1800, z: 0 }, 0, -15, ground, testBounds, 1, ground);
  const extremeAgl = extreme.y - 40;
  assert.ok(
    extremeAgl > BIRD_ENTER_MAX_AGL - 15 && extremeAgl <= BIRD_ENTER_MAX_AGL + 0.1,
    `expected extreme height capped near ${BIRD_ENTER_MAX_AGL} m AGL, got ${extremeAgl.toFixed(1)}`,
  );
});

test('low-altitude flight over choppy city buildings and streets glides smoothly without vertical bouncing', () => {
  const terrain = () => 40;
  // Sawtooth city skyline: alternating 28 m buildings and 0 m streets every 25 m.
  const citySurface = (_x, z) => (Math.floor(Math.abs(z) / 25) % 2 === 0 ? 68 : 40);

  const bird = createInitialBirdState({ x: 0, y: 78, z: 0 }, 0, 0, citySurface, testBounds, 1.2, terrain);
  bird.y = 74; // Low skimming right above 28 m rooftops!
  const cam = createBirdChaseCamera({ x: 0, y: 76, z: 12 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, bird, citySurface);

  let maxBirdYDelta = 0;
  let maxCamYDelta = 0;
  let maxPitchJump = 0;
  for (let i = 0; i < 240; i++) {
    const prevBirdY = bird.y;
    const prevCamY = cam.y;
    const prevPitch = bird.pitchDeg;
    stepBirdFlight(bird, { steerX: 0, steerY: 0, boost: false, speedMult: 1.2 }, 1 / 60, citySurface, testBounds, terrain);
    stepBirdChaseCamera(cam, bird, 1 / 60, citySurface, false, 0, terrain);
    if (i > 15) {
      maxBirdYDelta = Math.max(maxBirdYDelta, Math.abs(bird.y - prevBirdY));
      maxCamYDelta = Math.max(maxCamYDelta, Math.abs(cam.y - prevCamY));
      maxPitchJump = Math.max(maxPitchJump, Math.abs(bird.pitchDeg - prevPitch));
    }
    assert.ok(bird.y >= terrain(bird.x, bird.z) + BIRD_MIN_CLEARANCE - 1e-4);
  }

  assert.ok(maxBirdYDelta < 0.25, `bird should not bounce over buildings, maxBirdYDelta=${maxBirdYDelta.toFixed(3)}`);
  assert.ok(maxCamYDelta < 0.25, `camera should not snap over buildings, maxCamYDelta=${maxCamYDelta.toFixed(3)}`);
  assert.ok(maxPitchJump < 0.5, `pitch should stay steady over rooftops, maxPitchJump=${maxPitchJump.toFixed(3)}`);
});

test('acrobatic barrel roll completes a smooth 360-deg spin with speed surge and wingtip vapour', () => {
  assert.ok(BIRD_BANK_MAX_DEG >= 65 && BIRD_PITCH_MAX_DEG >= 50 && BIRD_PITCH_MIN_DEG <= -55);
  const bird = createInitialBirdState({ x: 0, y: 260, z: 0 }, 0, 0, flatGround, testBounds, 1, flatGround);
  const cam = createBirdChaseCamera({ x: 0, y: 262, z: 12 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, bird, flatGround);

  assert.equal(triggerBirdBarrelRoll(bird, 1), true);
  assert.equal(triggerBirdBarrelRoll(bird, -1), false, 'ignore duplicate trigger while mid-roll');
  assert.ok(bird.swoopSpeed > 5, 'barrel roll should give a crisp aerodynamic speed kick');

  let peakVisualRoll = 0;
  let peakCamRoll = 0;
  const totalSteps = Math.ceil(BIRD_ROLL_DURATION_SEC * 60) + 12;
  for (let i = 0; i < totalSteps; i++) {
    stepBirdFlight(bird, { steerX: 0, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds, flatGround);
    stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false, 0, flatGround);
    peakVisualRoll = Math.max(peakVisualRoll, Math.abs(bird.visualRollDeg));
    peakCamRoll = Math.max(peakCamRoll, Math.abs(cam.rollDeg));
  }

  assert.ok(peakVisualRoll > 320, `expected full 360-deg barrel roll spin, peak=${peakVisualRoll.toFixed(1)}`);
  assert.equal(bird.rollDir, 0, 'roll should finish cleanly and reset rollDir');
  assert.equal(bird.visualRollDeg, 0, 'visualRollDeg should settle back to 0');
  assert.ok(peakCamRoll > 2 && peakCamRoll < 22, `camera should roll sympathetically without disorienting, peak=${peakCamRoll.toFixed(1)}`);
  assert.ok(computeWingtipTrailIntensity({ bankDeg: 0, boostBlend: 0, speed: 24, rollActive: 1 }) > 0.85);
});

test('3D building collider blocks skyscraper walls, slides smoothly without rooftop bounce, and pulls chase camera clear', () => {
  const world = createBuildingColliderWorld();
  const terrain = () => 40;
  // Tall 120 m skyscraper sitting at z in [-120, -80], x in [-20, 20] (top at y = 160 m)
  // Plus a street of 25 m rooftops on both sides of an open avenue along x = 60.
  world.registerPrimitiveSource('downtown', [
    { kind: 'aabb', minX: -20, maxX: 20, minZ: -120, maxZ: -80, minY: 38, maxY: 160 },
    { kind: 'aabb', minX: 28, maxX: 48, minZ: -260, maxZ: 20, minY: 38, maxY: 65 },
    { kind: 'aabb', minX: 72, maxX: 92, minZ: -260, maxZ: 20, minY: 38, maxY: 65 },
  ]);

  // 1. Flying straight into the 120 m skyscraper wall at y = 90 m must deflect cleanly, never penetrate inside!
  const hitBird = createInitialBirdState({ x: 0, y: 90, z: -40 }, 0, 0, terrain, testBounds, 1.5, terrain, world);
  hitBird.x = 0; hitBird.y = 90; hitBird.z = -45;
  const hitCam = createBirdChaseCamera({ x: 0, y: 92, z: -33 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, hitBird, terrain);
  let sawBump = false;
  for (let i = 0; i < 180; i++) {
    stepBirdFlight(hitBird, { steerX: 0, steerY: 0, boost: true, speedMult: 1.5 }, 1 / 60, terrain, testBounds, terrain, world);
    stepBirdChaseCamera(hitCam, hitBird, 1 / 60, terrain, false, 0, terrain, world);
    if ((hitBird.collisionBump ?? 0) > 0.1) sawBump = true;
    const insideBuilding =
      hitBird.x > -18.5 && hitBird.x < 18.5 &&
      hitBird.z > -118.5 && hitBird.z < -81.5 &&
      hitBird.y < 159.2;
    assert.equal(insideBuilding, false, `eagle penetrated skyscraper at (${hitBird.x.toFixed(1)}, ${hitBird.y.toFixed(1)}, ${hitBird.z.toFixed(1)})`);
    const camInside =
      hitCam.x > -19.2 && hitCam.x < 19.2 &&
      hitCam.z > -119.2 && hitCam.z < -80.8 &&
      hitCam.y < 159.3;
    assert.equal(camInside, false, `chase camera clipped inside skyscraper at (${hitCam.x.toFixed(1)}, ${hitCam.y.toFixed(1)}, ${hitCam.z.toFixed(1)})`);
  }
  assert.ok(sawBump, 'expected tactile collisionBump when glancing off skyscraper wall');
  assert.ok(Math.abs(hitBird.y - 90) < 18, `side collision should slide around wall instead of warping to roof (y=${hitBird.y.toFixed(1)})`);

  // 2. Flying down an open avenue (x = 60, y = 85 m, well clear of terrain cushion) between 110 m high-rises
  // and skimming 3 m over alternating 42 m rooftops glides smoothly with zero vertical bouncing!
  world.registerPrimitiveSource('avenue-towers', [
    { kind: 'aabb', minX: 28, maxX: 48, minZ: -260, maxZ: 20, minY: 38, maxY: 110 },
    { kind: 'aabb', minX: 72, maxX: 92, minZ: -260, maxZ: 20, minY: 38, maxY: 110 },
    { kind: 'aabb', minX: 50, maxX: 70, minZ: -60, maxZ: -35, minY: 38, maxY: 82 },
    { kind: 'aabb', minX: 50, maxX: 70, minZ: -120, maxZ: -95, minY: 38, maxY: 82 },
  ]);
  const aveBird = createInitialBirdState({ x: 60, y: 85, z: 10 }, 0, 0, terrain, testBounds, 1, terrain, world);
  aveBird.x = 60; aveBird.y = 85.5; aveBird.z = 10;
  let maxAveYDelta = 0;
  for (let i = 0; i < 120; i++) {
    const py = aveBird.y;
    stepBirdFlight(aveBird, { steerX: 0, steerY: 0, boost: false, speedMult: 1 }, 1 / 60, terrain, testBounds, terrain, world);
    maxAveYDelta = Math.max(maxAveYDelta, Math.abs(aveBird.y - py));
  }
  assert.ok(maxAveYDelta < 0.05, `flying through canyon and skimming 3 m over rooftops must not bounce, maxYDelta=${maxAveYDelta.toFixed(4)}`);

  // 3. Flaring over the exact skyscraper rooftop perches cleanly at roofY + EAGLE_PERCH_HEIGHT (160.72 m)!
  const roofBird = createInitialBirdState({ x: 0, y: 168, z: -82 }, 0, 0, terrain, testBounds, 1, terrain, world);
  roofBird.x = 0; roofBird.y = 166; roofBird.z = -82;
  roofBird.speed = 11;
  for (let i = 0; i < 420; i++) {
    stepBirdFlight(roofBird, { steerX: 0, steerY: 0, boost: false, brake: true, speedMult: 1 }, 1 / 60, terrain, testBounds, terrain, world);
    if (roofBird.phase === 'landed') break;
  }
  assert.equal(roofBird.phase, 'landed', 'expected eagle to perch cleanly on skyscraper rooftop');
  assert.ok(Math.abs(roofBird.y - (160 + EAGLE_PERCH_HEIGHT)) < 0.25, `expected exact rooftop perch at 160.72 m, got ${roofBird.y.toFixed(2)}`);
});

test('eagle E-W vs N-S true-metric speed and chase distance are 100% symmetric at 26N (Okinawa), 35N (Kyoto), and 43N (Sapporo)', () => {
  const sites = [
    { name: 'Okinawa 26N', lat: 26.2, lon: 127.68 },
    { name: 'Kyoto 35N', lat: 35.0036, lon: 135.7595 },
    { name: 'Sapporo 43N', lat: 43.06, lon: 141.35 },
  ];
  const seaLevel = () => 10;

  for (const site of sites) {
    const p0 = toLocal(site.lat, site.lon);
    const { sx, sy } = metricScaleAtLat(site.lat);

    const flyTrueDist = (yawDeg) => {
      const bird = createInitialBirdState({ x: p0.x, y: 260, z: p0.z }, yawDeg, 0, seaLevel, JAPAN_BOUNDS, 1.0, seaLevel);
      const startX = bird.x;
      const startZ = bird.z;
      for (let i = 0; i < 120; i++) {
        stepBirdFlight(bird, { steerX: 0, steerY: 0, boost: false, speedMult: 1.0 }, 1 / 60, seaLevel, JAPAN_BOUNDS, seaLevel);
      }
      return Math.hypot((bird.x - startX) * sx, (bird.z - startZ) * sy);
    };

    const distNorth = flyTrueDist(0);
    const distEast = flyTrueDist(90);
    const distSouth = flyTrueDist(180);
    const distWest = flyTrueDist(270);
    const expected = BIRD_BASE_SPEED * 2.0;

    for (const [dir, d] of [['N', distNorth], ['E', distEast], ['S', distSouth], ['W', distWest]]) {
      assert.ok(
        Math.abs(d - expected) / expected < 0.015,
        `${site.name} ${dir} true distance=${d.toFixed(2)} m deviates from ${expected} m`,
      );
    }
    const ewNsRatio = distEast / distNorth;
    assert.ok(
      Math.abs(ewNsRatio - 1) < 0.005,
      `${site.name} E-W vs N-S speed asymmetry: ratio=${ewNsRatio.toFixed(5)} (E=${distEast.toFixed(2)}, N=${distNorth.toFixed(2)})`,
    );

    // Chase camera horizontal distance in true metres is identical facing North vs East
    const birdN = createInitialBirdState({ x: p0.x, y: 260, z: p0.z }, 0, 0, seaLevel, JAPAN_BOUNDS, 1.0, seaLevel);
    const birdE = createInitialBirdState({ x: p0.x, y: 260, z: p0.z }, 90, 0, seaLevel, JAPAN_BOUNDS, 1.0, seaLevel);
    const camN = computeBirdChaseTarget(birdN, seaLevel);
    const camE = computeBirdChaseTarget(birdE, seaLevel);
    const chaseN = Math.hypot((birdN.x - camN.posX) * sx, (birdN.z - camN.posZ) * sy);
    const chaseE = Math.hypot((birdE.x - camE.posX) * sx, (birdE.z - camE.posZ) * sy);
    assert.ok(Math.abs(chaseN - BIRD_CHASE_DIST) < 0.1, `${site.name} N chaseDist=${chaseN.toFixed(2)}`);
    assert.ok(Math.abs(chaseE - BIRD_CHASE_DIST) < 0.1, `${site.name} E chaseDist=${chaseE.toFixed(2)}`);
  }
});

test('high-mountain Mt. Fuji alpine thermals exceed 2.6 m/s (up to 4.5 m/s), extend to 900 m AGL, and use 120 m wide ridge probe', () => {
  const fujiSlope = (x, _z) => 2200 + Math.max(-400, x) * 0.45;
  const groundAt0 = fujiSlope(0, 0);

  // 1. High-mountain slope lift exceeds legacy 2.6 m/s cap and reaches up to 4.5 m/s when circling
  const straightLift = computeEagleThermalLift(0, groundAt0 + 180, 0, 0, fujiSlope);
  const circlingLift = computeEagleThermalLift(0, groundAt0 + 180, 0, 35, fujiSlope);
  assert.ok(straightLift > 2.6 && straightLift <= 4.5, `expected Fuji straight ridge lift > 2.6 m/s, got ${straightLift.toFixed(2)}`);
  assert.ok(circlingLift > straightLift && circlingLift <= 4.5, `expected Fuji circling lift near 4.5 m/s, got ${circlingLift.toFixed(2)}`);

  // 2. Effective AGL ceiling extends up to 900 m (well above Kyoto's 420 m ceiling)
  const highAglLift = computeEagleThermalLift(0, groundAt0 + 750, 0, 30, fujiSlope);
  const aboveCeilingLift = computeEagleThermalLift(0, groundAt0 + 910, 0, 30, fujiSlope);
  assert.ok(highAglLift > 0.8, `expected strong alpine thermal lift at 750 m AGL, got ${highAglLift.toFixed(2)}`);
  assert.equal(aboveCeilingLift, 0, 'alpine thermal lift must drop to 0 above 900 m AGL');

  // 3. Secondary 120 m wide probe catches broad massif slopes even across a flat 80 m local terrace
  const terracedMountain = (x, _z) => (Math.abs(x) < 45 ? 2400 : 2400 + x * 0.42);
  const wideProbeLift = computeEagleThermalLift(0, 2400 + 200, 0, 0, terracedMountain);
  assert.ok(wideProbeLift > 2.0, `expected 120 m secondary ridge probe to lift over terraced massif, got ${wideProbeLift.toFixed(2)}`);

  // 4. Low Kyoto hills (groundY <= 800 m) preserve legacy 420 m ceiling & 2.6 m/s cap
  const kyotoHill = (x, _z) => 400 + Math.max(0, x) * 0.55;
  assert.equal(computeEagleThermalLift(200, kyotoHill(200, 0) + 430, 0, 35, kyotoHill), 0);
  assert.ok(computeEagleThermalLift(200, kyotoHill(200, 0) + 120, 0, 35, kyotoHill) <= 2.6 + 1e-6);
});

test('bird-model thermal shimmer activates above 0.35 lift and wingtip trails stay latitude-anchored at 43N', async () => {
  const bundled = await build({
    stdin: {
      contents: `
        export { buildBirdRig } from './src/scripts/hero/bird-model.ts';
        export { createEnv } from './src/scripts/hero/env.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
  });
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', bundled.outputFiles[0].text)(mod.exports, createRequire(import.meta.url), mod);
  const env = mod.exports.createEnv();
  const rig = mod.exports.buildBirdRig(env);
  rig.setVisible(true);

  const pSapporo = toLocal(43.06, 141.35);
  const { sx, sy } = metricScaleAtLat(43.06);
  const bird = createInitialBirdState({ x: pSapporo.x, y: 400, z: pSapporo.z }, 90, 0, () => 25, JAPAN_BOUNDS);
  bird.boostBlend = 1.0;
  bird.speed = 55;
  bird.thermalLift = 0.2;

  const thermalPts = rig.group.getObjectByName('bird-thermal-shimmer');
  assert.ok(thermalPts, 'expected bird-thermal-shimmer Points object');

  // Below 0.35 thermalLift -> shimmer stays hidden
  rig.update(bird, 1 / 60, () => 25, false, undefined, 1, sx, sy);
  assert.equal(thermalPts.visible, false, 'thermal shimmer must stay hidden when thermalLift <= 0.35');

  // Above 0.35 thermalLift -> shimmer activates cleanly
  bird.thermalLift = 2.4;
  for (let i = 0; i < 8; i++) {
    bird.x += (bird.speed * (1 / 60)) / sx;
    rig.update(bird, 1 / 60, () => 25, false, undefined, 1, sx, sy);
  }
  assert.equal(thermalPts.visible, true, 'thermal shimmer must activate when thermalLift > 0.35');

  // Wingtip trail ribbon width & tail sample distance in true metres stays locked behind the bird at 43N
  const trailMesh = rig.group.getObjectByName('bird-wingtip-trails');
  assert.ok(trailMesh && trailMesh.visible, 'expected wingtip trails visible at boost speed');
  const pos = trailMesh.geometry.getAttribute('position');
  // Tail vertex s=4 should be ~4 frames (~3.67 m) west of bird.x in scaled local space (NOT 4.1 m unscaled!)
  const headX = pos.getX(0);
  const tailX = pos.getX(4 * 2);
  const spanM = headX - tailX;
  const expectedM = bird.speed * (4 / 60);
  assert.ok(
    Math.abs(spanM - expectedM) < 0.8,
    `expected latitude-scaled trail span ~${expectedM.toFixed(2)} m at 43N, got ${spanM.toFixed(2)} m`,
  );

  rig.dispose();
});
