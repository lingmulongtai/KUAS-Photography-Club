import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { LINE } from '../src/scripts/hero/lines-data.ts';
import {
  buildRoadAutopilotNetwork,
  computeJunctionTurnBezier,
  evalQuadraticBezier,
  snapToNearestLane,
  stepRoadAutopilot,
} from '../src/scripts/hero/road-navigation.ts';
import {
  applyAutopilotStepToDriveState,
  createDriveCarRig,
  createDriveChaseCamera,
  createInitialDriveState,
  stepDriveChaseCamera,
  stepDriveMode,
} from '../src/scripts/hero/drive-mode.ts';

function createMockEnv() {
  return {
    uTime: { value: 0 },
    uCity: { value: 0 },
    uLit: { value: 1 },
    uClock: { value: 0.5 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, -0.5).normalize() },
    uSunCol: { value: new THREE.Color(1, 0.96, 0.9) },
    uSkyCol: { value: new THREE.Color(0.55, 0.72, 0.92) },
    uGroundCol: { value: new THREE.Color(0.25, 0.28, 0.30) },
    uHorizon: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uZenith: { value: new THREE.Color(0.2, 0.45, 0.8) },
    uHaze: { value: 0.0001 },
    uFogCol: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uSpring: { value: 0 },
    uSummer: { value: 1 },
    uAutumn: { value: 0 },
    uSnow: { value: 0 },
    uSnowLatScale: { value: 1 },
    uSnowAltFloor: { value: 90 },
    uWetness: { value: 0 },
    uValleyMist: { value: 0 },
    uValleyMistColor: { value: new THREE.Color(0.7, 0.8, 0.9) },
    uValleyMistCeiling: { value: 80 },
    uValleyMistBase: { value: 20 },
    uValleyMistDensity: { value: 0 },
    uCloudShadowCover: { value: 0 },
    uCloudShadowWind: { value: new THREE.Vector2(0, 0) },
    uCloudShadowSun: { value: new THREE.Vector3(0, 1, 0) },
    uCloudShadowBlur: { value: new THREE.Vector2(0, 0) },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowOn: { value: 0 },
    uShadowSoft: { value: 1 },
    uShadowRegion: { value: new THREE.Vector4(-1000, -1000, 1000, 1000) },
    uReflectPass: { value: 0 },
    uAurora: { value: 0 },
    uHighlight: { value: 1 },
    uCampusDetail: { value: 0 },
    uBuilt: { value: null },
    uBuiltBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRegionBuilt: { value: null },
    uRegionBuiltBox: { value: new THREE.Vector4(0, 0, 1, 1) },
  };
}

test('computeJunctionTurnBezier and evalQuadraticBezier produce smooth, well-conditioned left & right turns', () => {
  // Heading North (0, -1) turning right to East (+1, 0)
  const rightTurn = computeJunctionTurnBezier(-2, 0, 0, -1, 10, -10, 1, 0);
  assert.equal(rightTurn.turnSign, 1, 'North -> East must be right turn (+1)');
  assert.ok(rightTurn.lengthM > 12 && rightTurn.lengthM < 24);
  const out = { x: 0, z: 0, ux: 0, uz: 0 };
  evalQuadraticBezier(rightTurn.p0x, rightTurn.p0z, rightTurn.p1x, rightTurn.p1z, rightTurn.p2x, rightTurn.p2z, 0, out);
  assert.ok(Math.abs(out.x - rightTurn.p0x) < 1e-5 && Math.abs(out.z - rightTurn.p0z) < 1e-5);
  assert.ok(Math.abs(out.uz + 1) < 0.05, 'start tangent should align North');

  evalQuadraticBezier(rightTurn.p0x, rightTurn.p0z, rightTurn.p1x, rightTurn.p1z, rightTurn.p2x, rightTurn.p2z, 1, out);
  assert.ok(Math.abs(out.x - rightTurn.p2x) < 1e-5 && Math.abs(out.z - rightTurn.p2z) < 1e-5);
  assert.ok(Math.abs(out.ux - 1) < 0.05, 'end tangent should align East');

  // Heading North (0, -1) turning left to West (-1, 0)
  const leftTurn = computeJunctionTurnBezier(-2, 0, 0, -1, -10, -10, -1, 0);
  assert.equal(leftTurn.turnSign, -1, 'North -> West must be left turn (-1)');
  for (let i = 0; i <= 10; i++) {
    evalQuadraticBezier(leftTurn.p0x, leftTurn.p0z, leftTurn.p1x, leftTurn.p1z, leftTurn.p2x, leftTurn.p2z, i / 10, out);
    assert.ok(Number.isFinite(out.x) && Number.isFinite(out.z));
    assert.ok(Math.abs(Math.hypot(out.ux, out.uz) - 1) < 1e-5);
  }

  // Degenerate zero-chord or parallel rays never produce NaN
  const shallow = computeJunctionTurnBezier(0, 0, 0, -1, 0.01, -0.02, 0, -1);
  assert.ok(Number.isFinite(shallow.p1x) && Number.isFinite(shallow.p1z) && shallow.lengthM >= 0.5);
});

test('RoadAutopilotNetwork snaps to Japanese left-hand lane, obeys red lights, and turns smoothly via Bezier', () => {
  // Synthetic 4-way Kyoto crossroad at (0, 0): North-South & East-West avenues (rank 3, 9.6 m wide)
  const mkRoad = (pts) => ({ kind: LINE.road, attr: 3, pts: new Float32Array(pts) });
  const lines = [
    mkRoad([0, 140, 0, 0]),   // South arm ending at (0, 0)
    mkRoad([0, 0, 0, -140]),  // North arm starting at (0, 0)
    mkRoad([0, 0, 140, 0]),   // East arm starting at (0, 0)
    mkRoad([0, 0, -140, 0]),  // West arm starting at (0, 0)
  ];
  const net = buildRoadAutopilotNetwork(lines, () => 40);
  assert.equal(net.paths.length, 4);
  assert.ok(net.approaches.length >= 4, '4-way crossroad should have signal approaches');

  // Snap car at (0, 60) heading North (yaw 0°) -> should snap to South arm heading toward (0, 0) in LEFT (West, x < 0) lane!
  const cursor = snapToNearestLane(net, 0.5, 60, 0, 8, false);
  assert.ok(cursor);
  const firstStep = stepRoadAutopilot(net, cursor, 0.05, 0, 1.0, false);
  assert.ok(firstStep.x < -1.0, `Japanese left-hand drive heading North must sit on West side (x < -1), got x=${firstStep.x}`);

  // Drive toward intersection during RED phase of the south arm and verify clean stop before stop bar!
  const southSigIdx = net.controlled[cursor.pathIdx * 2 + (cursor.dir > 0 ? 1 : 0)];
  assert.ok(southSigIdx >= 0);
  const phase = net.approaches[southSigIdx].phase;
  // signalAspect(timeSec, phase) is RED (2) when (timeSec + phase) % 52 >= 24; pick t so (t + phase) % 52 === 30
  const redTime = ((30 - phase) % 52 + 52) % 52;
  let stoppedAtRed = false;
  for (let i = 0; i < 240; i++) {
    const res = stepRoadAutopilot(net, cursor, 0.05, redTime, 1.0, false);
    if (res.atRedLight) {
      stoppedAtRed = true;
      assert.ok(res.speedMps < 0.85, 'must come to near-complete stop at red light');
      break;
    }
  }
  assert.equal(stoppedAtRed, true, 'autopilot must stop cleanly at red traffic signal');

  // Switch signal to GREEN ((t + phase) % 52 === 2) and drive cleanly through the junction!
  const greenTime = ((2 - phase) % 52 + 52) % 52;
  let clearedIntersection = false;
  let sawMoving = false;
  const startPath = cursor.pathIdx;
  for (let i = 0; i < 200; i++) {
    const res = stepRoadAutopilot(net, cursor, 0.05, greenTime, 1.0, false);
    if (res.speedMps > 3.5) sawMoving = true;
    if (cursor.pathIdx !== startPath || res.turning) {
      clearedIntersection = true;
      break;
    }
  }
  assert.equal(sawMoving, true, 'autopilot must accelerate smoothly on green');
  assert.equal(clearedIntersection, true, 'autopilot must cross/turn through intersection on green');
});

test('Street-Bike physics, dynamic lean banking, 1st-person eye-level, autopilot blend, and dual Car/Bike rig disposal', () => {
  const ground = () => 40;
  const state = createInitialDriveState({ x: 0, z: 0 }, 0, ground);
  assert.equal(state.vehicleStyle, 'car');
  assert.equal(state.leanDeg, 0);

  // Switch to Street-Bike in-place & accelerate while steering right
  state.vehicleStyle = 'bike';
  state.cameraMode = 'hood';
  for (let i = 0; i < 60; i++) {
    stepDriveMode(state, { throttle: 1, steer: 0.7, boost: false, brake: false }, 0.04, ground);
  }
  assert.ok(state.speed > 5, 'bike should accelerate cleanly');
  assert.ok(state.leanDeg > 4 && state.leanDeg <= 16, `bike must bank right into right turn (got leanDeg=${state.leanDeg})`);

  // 1st-person chase camera banks gently & sits at ~1.48 m rider eye height
  const chase = createDriveChaseCamera(state, ground);
  for (let i = 0; i < 20; i++) {
    stepDriveChaseCamera(chase, state, 0.04, ground, false);
  }
  assert.ok(Math.abs(chase.y - (state.y + 1.48)) < 0.05, `bike 1st-person eye height should stay ~1.48m AGL, got ${chase.y - state.y}`);
  assert.ok(chase.rollDeg > 2 && chase.rollDeg <= 10.5, `bike 1st-person camera should bank gently, got rollDeg=${chase.rollDeg}`);

  // Reduced motion strictly zeros camera bank roll
  stepDriveChaseCamera(chase, state, 0.04, ground, true, undefined, 1, 1, true);
  assert.equal(chase.rollDeg, 0, 'reducedMotion must zero camera bank roll');

  // Autopilot step smoothly blends position, speed, red-light flag, and bike lean
  applyAutopilotStepToDriveState(
    state,
    { x: state.x + 2, z: state.z - 6, yawDeg: 25, speedMps: 7.5, steerAngleRad: 0.2, braking: false, turnSignal: 1, atRedLight: false, turning: true },
    0.04,
    ground,
  );
  assert.equal(state.speed, 7.5);
  assert.equal(state.turnSignal, 1);

  // Dual Car/Bike rig switches visible roots cleanly, hides rider in 1st-person hood view, and disposes cleanly
  const rig = createDriveCarRig(createMockEnv());
  rig.setVisible(true);
  rig.update(state, 0.04, false);
  const carRoot = rig.group.getObjectByName('kpc-car-root');
  const bikeRoot = rig.group.getObjectByName('kpc-street-bike-root');
  const riderMesh = rig.group.getObjectByName('kpc-bike-rider');
  assert.equal(carRoot?.visible, false);
  assert.equal(bikeRoot?.visible, true);
  assert.equal(riderMesh?.visible, false, 'rider silhouette must hide in 1st-person handlebar view');

  state.cameraMode = 'chase';
  rig.update(state, 0.04, false);
  assert.equal(riderMesh?.visible, true, 'rider silhouette must show in 3rd-person chase view');

  state.vehicleStyle = 'car';
  rig.update(state, 0.04, false);
  assert.equal(carRoot?.visible, true);
  assert.equal(bikeRoot?.visible, false);
  rig.dispose();
});
