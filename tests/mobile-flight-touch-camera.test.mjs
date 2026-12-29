import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FLIGHT_LOOK_ZONE_RATIO,
  classifyFlightTouchZone,
  computeFlightOrbitSensitivity,
  computePinchZoomRatio,
  isFlightDoubleTap,
} from '../src/scripts/hero/flight-touch.ts';
import {
  BIRD_CHASE_DIST,
  createBirdChaseCamera,
  createInitialBirdState,
  orbitBirdChaseCamera,
  resetBirdChaseOrbit,
  stepBirdChaseCamera,
  zoomBirdChaseCamera,
} from '../src/scripts/hero/bird-flight.ts';
import {
  AIRLINER_CHASE_DIST,
  computeAirlinerCameraTarget,
  createAirlinerChaseCamera,
  createAirlinerCruiseState,
  orbitAirlinerChaseCamera,
  resetAirlinerChaseOrbit,
  stepAirlinerChaseCamera,
  zoomAirlinerChaseCamera,
} from '../src/scripts/hero/airliner-flight.ts';
import {
  createCatChaseCamera,
  createInitialCatState,
  orbitCatChaseCamera,
  resetCatChaseOrbit,
  stepCatChaseCamera,
  zoomCatChaseCamera,
} from '../src/scripts/hero/cat-walker.ts';
import { getAirlinerCameraHint } from '../src/scripts/hero/flight-hud-viewfinder.ts';

const flatGround = () => 40;

test('flight-touch: upper screen routes to camera look, lower screen keeps steering unchanged', () => {
  assert.equal(FLIGHT_LOOK_ZONE_RATIO, 0.48);
  assert.equal(classifyFlightTouchZone(120, 0, 844), 'look');
  assert.equal(classifyFlightTouchZone(400, 0, 844), 'look');
  assert.equal(classifyFlightTouchZone(410, 0, 844), 'steer');
  assert.equal(classifyFlightTouchZone(720, 0, 844), 'steer');

  assert.equal(classifyFlightTouchZone(100 + 200, 100, 600), 'look');
  assert.equal(classifyFlightTouchZone(100 + 300, 100, 600), 'steer');

  assert.equal(classifyFlightTouchZone(100, 0, 0), 'steer');
  assert.equal(classifyFlightTouchZone(Number.NaN, 0, 800), 'steer');

  const phoneSens = computeFlightOrbitSensitivity(390, 844, true);
  const desktopSens = computeFlightOrbitSensitivity(1280, 720, false);
  assert.ok(phoneSens.yawDegPerPx > desktopSens.yawDegPerPx, 'touch drag should be responsive on narrow mobile screens');
  assert.ok(phoneSens.pitchDegPerPx >= 0.26 && phoneSens.pitchDegPerPx <= 0.42);
});

test('flight-touch: pinch ratio guards noise/spikes and double-tap resets accurately', () => {
  const spread = computePinchZoomRatio(100, 125);
  assert.ok(spread !== null && Math.abs(spread - 1.25) < 1e-6);
  const pinchIn = computePinchZoomRatio(125, 100);
  assert.ok(pinchIn !== null && Math.abs(pinchIn - 0.8) < 1e-6);

  assert.equal(computePinchZoomRatio(50, 200), 1.45);
  assert.equal(computePinchZoomRatio(200, 50), 0.7);
  assert.equal(computePinchZoomRatio(3, 50), null);
  assert.equal(computePinchZoomRatio(100, 100), null);
  assert.equal(computePinchZoomRatio(Number.NaN, 100), null);

  const firstTap = { x: 180, y: 150, atMs: 1000 };
  assert.equal(isFlightDoubleTap(firstTap, 190, 158, 1210), true);
  assert.equal(isFlightDoubleTap(firstTap, 185, 152, 1450), false, 'too slow');
  assert.equal(isFlightDoubleTap(firstTap, 240, 150, 1150), false, 'too far');
  assert.equal(isFlightDoubleTap(null, 180, 150, 1100), false);
});

test('bird-flight: 360-deg orbit, pinch zoom out/in, damped horizon roll, first-person look & reset', () => {
  const bird = createInitialBirdState({ x: 0, y: 200, z: 0 }, 0, 0, flatGround);
  const cam = createBirdChaseCamera({ x: 0, y: 202, z: BIRD_CHASE_DIST }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, bird, flatGround);

  for (let i = 0; i < 120; i++) stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  const baseDist = Math.hypot(cam.x - bird.x, cam.y - bird.y, cam.z - bird.z);

  zoomBirdChaseCamera(cam, 1.8);
  assert.ok((cam.orbitDistScale ?? 1) > 1.75 && (cam.orbitDistScale ?? 1) <= 2.6);
  stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  const zoomedOutDist = Math.hypot(cam.x - bird.x, cam.y - bird.y, cam.z - bird.z);
  assert.ok(zoomedOutDist > baseDist * 1.5);

  // Orbiting 160 deg while eagle banks hard should damp camera horizon roll cleanly toward 0
  bird.bankDeg = 45;
  orbitBirdChaseCamera(cam, 160, 20, 'chase');
  for (let i = 0; i < 120; i++) stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  assert.ok(Math.abs((cam.orbitYawDeg ?? 0) - 160) < 0.1);
  assert.ok(Math.abs(cam.rollDeg) < 0.5, `orbit horizon roll should damp near 0, got ${cam.rollDeg}`);

  resetBirdChaseOrbit(cam);
  for (let i = 0; i < 150; i++) stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  assert.ok(Math.abs(cam.orbitYawDeg ?? 0) < 0.2);
  assert.ok(Math.abs((cam.orbitDistScale ?? 1) - 1) < 0.02);

  orbitBirdChaseCamera(cam, 95, 15, 'chase');
  bird.cameraMode = 'first-person';
  stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  assert.equal(cam.orbitYawDeg, 0, 'switching chase -> first-person must reset orbit');
  orbitBirdChaseCamera(cam, 90, 40, 'first-person');
  assert.equal(cam.orbitYawDeg, 58);
  assert.equal(cam.orbitPitchDeg, 26);
});

test('airliner-flight: cockpit head-look clamps inside 3D frame, keeps Assist-OFF up continuity & 2.5x zoom', () => {
  const plane = createAirlinerCruiseState({ x: 0, y: 600, z: 0 }, 0, 0, flatGround, undefined, false);
  const cam = createAirlinerChaseCamera({ x: 0, y: 615, z: AIRLINER_CHASE_DIST }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, plane, flatGround, true);

  zoomAirlinerChaseCamera(cam, 3.0);
  assert.equal(cam.orbitDistScale, 2.5);
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  const farDist = Math.hypot(cam.x - plane.x, cam.z - plane.z);
  assert.ok(farDist > AIRLINER_CHASE_DIST * 2.1);

  // Cockpit head-look clamps inside 3D windshield frame (±22 deg yaw, -10..+14 deg pitch)
  plane.cameraMode = 'cockpit';
  plane.bankDeg = 75;
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  const centerTarget = computeAirlinerCameraTarget(plane, flatGround, plane.yawDeg, 0, AIRLINER_CHASE_DIST, 0, 0, 1);
  orbitAirlinerChaseCamera(cam, -60, 30, 'cockpit');
  assert.equal(cam.orbitYawDeg, -22);
  assert.equal(cam.orbitPitchDeg, 14);
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  // Assist-OFF cockpit preserves continuous 3D up vector (never drops to undefined on head-look)
  assert.ok(typeof cam.upX === 'number' && Number.isFinite(cam.upX) && typeof cam.upY === 'number' && Number.isFinite(cam.upY));

  const turnedTarget = computeAirlinerCameraTarget(plane, flatGround, plane.yawDeg, 0, AIRLINER_CHASE_DIST, cam.orbitYawDeg, cam.orbitPitchDeg, 1);
  assert.ok(Math.abs(turnedTarget.posX - centerTarget.posX) < 1e-4);
  assert.ok(Math.hypot(turnedTarget.lookX - centerTarget.lookX, turnedTarget.lookY - centerTarget.lookY) > 60);

  resetAirlinerChaseOrbit(cam);
  for (let i = 0; i < 150; i++) stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  assert.ok(Math.abs(cam.orbitYawDeg ?? 0) < 0.2);
});

test('cat-walker: 360-deg orbit, chase pinch zoom & narrow alley spring-arm never clips walls', () => {
  const cat = createInitialCatState({ x: 0, z: 0 }, 0, flatGround);
  const chase = createCatChaseCamera(cat, flatGround);
  const baseDist = Math.hypot(chase.x - cat.x, chase.z - cat.z);

  zoomCatChaseCamera(chase, 2.5);
  orbitCatChaseCamera(chase, 90, 20, 'chase');
  stepCatChaseCamera(chase, cat, 1 / 60, flatGround, true, undefined, 1, 1, true);
  const zoomedDist = Math.hypot(chase.x - cat.x, chase.z - cat.z);
  assert.ok(zoomedDist > baseDist * 1.8);
  assert.ok(Math.abs(chase.x - cat.x) > 3.5);

  // Mock narrow alley wall 0.9 m behind cat: distance-based minPull must pull camera safely inside 0.9 m!
  const mockAlleyCollider = {
    raycastSpringArm(from, to) {
      const dist = Math.hypot(to.x - from.x, to.z - from.z);
      const t = Math.min(1, 0.9 / Math.max(1e-4, dist));
      return { hit: true, t };
    },
    resolveSphere() {
      return { hit: false, hitSide: false, hitTop: false, roofY: 0 };
    },
  };
  stepCatChaseCamera(chase, cat, 1 / 60, flatGround, true, mockAlleyCollider, 1, 1, true);
  const pulledDist = Math.hypot(chase.x - cat.x, chase.z - cat.z);
  assert.ok(pulledDist < 0.95, `narrow alley spring-arm at 2.5x zoom must pull camera inside wall, got ${pulledDist.toFixed(2)}m`);

  resetCatChaseOrbit(chase);
  stepCatChaseCamera(chase, cat, 1 / 60, flatGround, true, undefined, 1, 1, true);
  assert.equal(chase.orbitYawDeg, 0);
  assert.equal(chase.orbitDistScale, 1);
});

test('flight-hud-viewfinder: touch hints advertise mobile upper-drag & pinch controls cleanly', () => {
  const jaTouch = getAirlinerCameraHint('chase', false, true);
  const enTouch = getAirlinerCameraHint('chase', true, true);
  assert.match(jaTouch, /上半分ドラッグ/);
  assert.match(jaTouch, /ピンチ/);
  assert.doesNotMatch(jaTouch, /右ドラッグ|ホイール/);
  assert.match(enTouch, /Drag top/i);
  assert.match(enTouch, /Pinch/i);
  // Desktop default unchanged
  assert.match(getAirlinerCameraHint('chase', false), /右ドラッグ/);
});

test('scene.ts enforces FOV clamp, stage-contained overlay guard, synthetic dblclick guard & unified pointer reset', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(src, /THREE\.MathUtils\.clamp\(zoom\.fov\(Math\.max\(15,\s*baseFov \+ currentBirdFov\(\)\)\),\s*12,\s*105\)/);
  assert.match(src, /lastFlightTouchEndMs/);
  assert.match(src, /if \(!target \|\| !el\.contains\(target\)\) return;/);
  assert.match(src, /clearFlightPointerState/);
  assert.match(src, /const yawSign = airlinerState\.cameraMode === 'chase' \? 1 : -1;/);
});
