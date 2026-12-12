import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIRD_BANK_MAX_DEG,
  BIRD_BASE_SPEED,
  BIRD_BOOST_FOV_DEG,
  BIRD_BOOST_MULT,
  BIRD_BOUNDS_MARGIN,
  BIRD_CEILING,
  BIRD_MIN_CLEARANCE,
  BIRD_PITCH_MAX_DEG,
  BIRD_PITCH_MIN_DEG,
  BIRD_SPEED_DEFAULT,
  BIRD_SPEED_MAX,
  BIRD_SPEED_MIN,
  clampBirdSpeed,
  computeBirdChaseTarget,
  createBirdChaseCamera,
  createInitialBirdState,
  stepBirdChaseCamera,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';
import { EXPLORE_CEILING } from '../src/scripts/hero/free-explore.ts';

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

test('pitch is clamped to +-35 deg and bank drives yaw turn rate', () => {
  const climb = createInitialBirdState({ x: 0, y: 300, z: 0 }, 0, 0, flatGround, testBounds);
  const dive = createInitialBirdState({ x: 0, y: 800, z: 0 }, 0, 0, flatGround, testBounds);

  for (let i = 0; i < 240; i++) {
    stepBirdFlight(climb, { steerX: 1, steerY: 1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
    stepBirdFlight(dive, { steerX: -1, steerY: -1, boost: false, speedMult: 1 }, 1 / 60, flatGround, testBounds);
  }

  assert.ok(climb.pitchDeg <= BIRD_PITCH_MAX_DEG + 1e-6 && climb.pitchDeg > 33, `climb pitch=${climb.pitchDeg}`);
  assert.ok(dive.pitchDeg >= BIRD_PITCH_MIN_DEG - 1e-6 && dive.pitchDeg < -33, `dive pitch=${dive.pitchDeg}`);
  assert.ok(climb.bankDeg > 40 && climb.bankDeg <= BIRD_BANK_MAX_DEG + 1e-6);
  assert.ok(dive.bankDeg < -40 && dive.bankDeg >= -BIRD_BANK_MAX_DEG - 1e-6);
  // Right bank turned clockwise (+yaw), left bank turned counter-clockwise (-yaw).
  assert.ok(climb.yawDeg > 100 && climb.yawDeg < 260, `expected right turn yaw, got ${climb.yawDeg}`);
  assert.ok(dive.yawDeg > 100 && dive.yawDeg < 260, `expected left turn wrapped yaw, got ${dive.yawDeg}`);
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

test('altitude never exceeds EXPLORE_CEILING even under sustained full climb and boost', () => {
  assert.equal(BIRD_CEILING, EXPLORE_CEILING);
  const state = createInitialBirdState({ x: 0, y: EXPLORE_CEILING - 120, z: 0 }, 0, 10, flatGround, testBounds);
  state.y = EXPLORE_CEILING - 60;

  let maxY = -Infinity;
  for (let i = 0; i < 300; i++) {
    stepBirdFlight(state, { steerX: 0, steerY: 1, boost: true, speedMult: 3 }, 1 / 60, flatGround, testBounds);
    if (state.y > maxY) maxY = state.y;
  }

  assert.ok(maxY <= EXPLORE_CEILING + 1e-6, `expected y <= ${EXPLORE_CEILING}, got ${maxY}`);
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
