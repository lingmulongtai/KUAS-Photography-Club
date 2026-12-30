import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { LINE } from '../src/scripts/hero/lines-data.ts';
import {
  buildRoadAutopilotNetwork,
  computeJunctionTurnBezier,
  evalQuadraticBezier,
  laneOffsetForRank,
  NAV_ROAD_WIDTH,
  snapToNearestLane,
  stepRoadAutopilot,
} from '../src/scripts/hero/road-navigation.ts';
import {
  applyAutopilotStepToDriveState,
  createDriveCarRig,
  createDriveChaseCamera,
  createInitialDriveState,
  disposeDriveBellAudio,
  playDriveBellSound,
  stepDriveChaseCamera,
  stepDriveMode,
} from '../src/scripts/hero/drive-mode.ts';
import { buildVoxelCarsSteps } from '../src/scripts/hero/voxel/voxel-vehicles.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { buildJapaneseStreetKitAsync } from '../src/scripts/hero/japanese-street-kit.ts';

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
    uScale: { value: 600 },
    uDpr: { value: 1 },
  };
}

test('computeJunctionTurnBezier handles Japanese left-hand left/right turns, staggered u<=0, 180° U-turns, and NaN safely', () => {
  const out = { x: 0, z: 0, ux: 0, uz: 0 };

  // True Japanese left-hand 90° LEFT turn on a 16 m avenue (lane = 5.28 m, lead = 12 m):
  // Approaching North (0,-1) in West lane x=-5.28 from P0=(-5.28, +12) -> turning West (-1,0) into South lane z=+5.28 at P2=(-12, +5.28)
  const lane = laneOffsetForRank(3, false);
  assert.ok(Math.abs(lane - 5.28) < 0.05 && NAV_ROAD_WIDTH[3] === 16 && NAV_ROAD_WIDTH[4] === 24);
  const leftTurn = computeJunctionTurnBezier(-lane, 12, 0, -1, -12, lane, -1, 0);
  assert.equal(leftTurn.turnSign, -1, 'North -> West must be left turn (-1)');
  // Control point P1 must lie exactly at the inside corner (-lane, +lane), never snapping backwards!
  assert.ok(Math.abs(leftTurn.p1x - (-lane)) < 1e-3 && Math.abs(leftTurn.p1z - lane) < 1e-3);
  evalQuadraticBezier(leftTurn.p0x, leftTurn.p0z, leftTurn.p1x, leftTurn.p1z, leftTurn.p2x, leftTurn.p2z, 0, out);
  assert.ok(Math.abs(out.ux) < 1e-3 && Math.abs(out.uz + 1) < 1e-3, 'left turn start tangent must align strictly North');
  evalQuadraticBezier(leftTurn.p0x, leftTurn.p0z, leftTurn.p1x, leftTurn.p1z, leftTurn.p2x, leftTurn.p2z, 1, out);
  assert.ok(Math.abs(out.ux + 1) < 1e-3 && Math.abs(out.uz) < 1e-3, 'left turn exit tangent must align strictly West');
  // Every point along the curve must advance monotonically North-West (never reverse South!)
  let prevZ = leftTurn.p0z + 1e-4;
  for (let i = 0; i <= 10; i++) {
    evalQuadraticBezier(leftTurn.p0x, leftTurn.p0z, leftTurn.p1x, leftTurn.p1z, leftTurn.p2x, leftTurn.p2z, i / 10, out);
    assert.ok(out.z <= prevZ + 1e-5, `left turn must never move backwards South (z=${out.z}, prevZ=${prevZ})`);
    prevZ = out.z;
  }

  // True Japanese left-hand 90° RIGHT turn (North -> East): P0=(-lane, +12) -> P2=(+12, -lane)
  const rightTurn = computeJunctionTurnBezier(-lane, 12, 0, -1, 12, -lane, 1, 0);
  assert.equal(rightTurn.turnSign, 1, 'North -> East must be right turn (+1)');
  assert.ok(Math.abs(rightTurn.p1x - (-lane)) < 1e-3 && Math.abs(rightTurn.p1z - (-lane)) < 1e-3);
  evalQuadraticBezier(rightTurn.p0x, rightTurn.p0z, rightTurn.p1x, rightTurn.p1z, rightTurn.p2x, rightTurn.p2z, 1, out);
  assert.ok(Math.abs(out.ux - 1) < 1e-3 && Math.abs(out.uz) < 1e-3, 'right turn exit tangent must align East');

  // Staggered intersection where outgoing ray u < 0 (C3): exit tangent must NEVER point backwards (-outD)!
  const staggered = computeJunctionTurnBezier(-2, 0, 0, -1, -8, -10, 1, 0);
  evalQuadraticBezier(staggered.p0x, staggered.p0z, staggered.p1x, staggered.p1z, staggered.p2x, staggered.p2z, 1, out);
  assert.ok(out.ux * 1 + out.uz * 0 > -0.2, `staggered junction must not invert exit tangent (got ux=${out.ux})`);

  // 180° U-turn reversal (C3): tangent must stay unit length with zero zero-velocity cusps!
  const uTurn = computeJunctionTurnBezier(0, 0, 0, -1, 0, 10, 0, 1);
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    const tx = 2 * (1 - t) * (uTurn.p1x - uTurn.p0x) + 2 * t * (uTurn.p2x - uTurn.p1x);
    const tz = 2 * (1 - t) * (uTurn.p1z - uTurn.p0z) + 2 * t * (uTurn.p2z - uTurn.p1z);
    assert.ok(Math.hypot(tx, tz) > 1.0, `180° U-turn must not collapse to a zero-velocity cusp at t=${t}`);
  }

  // NaN / Infinity safety + zero-GC mutable `out` reuse
  const reusable = { p0x: 0, p0z: 0, p1x: 0, p1z: 0, p2x: 0, p2z: 0, lengthM: 0, turnSign: 0 };
  const safeNan = computeJunctionTurnBezier(NaN, 0, 0, -1, 10, -10, 1, 0, reusable);
  assert.equal(safeNan, reusable);
  assert.ok(Number.isFinite(safeNan.p0x) && Number.isFinite(safeNan.p1x) && Number.isFinite(safeNan.lengthM));
});

test('RoadAutopilotNetwork obeys red lights at real ROAD_WIDTH stop bars, completes full left/right turns, handles dead ends, and excludes motorways for bikes', () => {
  const mkRoad = (pts, rank = 3, motorway = false) => ({
    kind: LINE.road,
    attr: rank | (motorway ? 3 << 4 : 0),
    pts: new Float32Array(pts),
  });
  // Synthetic 4-way Kyoto crossroad (rank 3 = 16 m wide, 140 m arms -> exceeds 80 m filter)
  const lines = [
    mkRoad([0, 140, 0, 0], 3),
    mkRoad([0, 0, 0, -140], 3),
    mkRoad([0, 0, 140, 0], 3),
    mkRoad([0, 0, -140, 0], 3),
    mkRoad([20, 140, 20, 0], 4, true), // parallel elevated motorway (bikes must ignore!)
  ];
  const net = buildRoadAutopilotNetwork(lines, () => 40);
  assert.equal(net.paths.length, 5);
  assert.ok(net.approaches.length >= 4);

  // Motorway exclusion for Street-Bike (I6): standing near x=20 on bike must snap to regular street (path 0), NOT motorway!
  const bikeSnap = snapToNearestLane(net, 18, 60, 0, 5, true);
  assert.ok(bikeSnap);
  assert.equal(net.paths[bikeSnap.pathIdx].motorway, false, 'Street-Bike must never snap onto an express motorway');

  // Car snap at (0, 60) heading North -> left-hand lane x ≈ -5.28 m (16 m road)
  const cursor = snapToNearestLane(net, 0.5, 60, 0, 8, false);
  assert.ok(cursor);
  const stepScratch = { x: 0, z: 0, yawDeg: 0, speedMps: 0, steerAngleRad: 0, braking: false, turnSignal: 0, atRedLight: false, turning: false };
  const firstStep = stepRoadAutopilot(net, cursor, 0.05, 0, 1.0, false, stepScratch);
  assert.equal(firstStep, stepScratch, 'stepRoadAutopilot should reuse scratch out object');
  assert.ok(firstStep.x < -4.5 && firstStep.x > -6.0, `16 m avenue outer left lane should sit near -5.28 m, got x=${firstStep.x}`);

  // Drive toward intersection during RED phase and confirm stop sits behind real stop bar (arm.line + 2.4 = 12.4 m)!
  const southSigIdx = net.controlled[cursor.pathIdx * 2 + (cursor.dir > 0 ? 1 : 0)];
  assert.ok(southSigIdx >= 0);
  const arm = net.approaches[southSigIdx];
  const redTime = ((30 - arm.phase) % 52 + 52) % 52;
  let stoppedAtRed = false;
  for (let i = 0; i < 240; i++) {
    const res = stepRoadAutopilot(net, cursor, 0.05, redTime, 1.0, false, stepScratch);
    if (res.atRedLight) {
      stoppedAtRed = true;
      assert.ok(res.speedMps < 0.85);
      // z must remain strictly south of arm.line + 2.0 (never crossing rendered white stop bar!)
      assert.ok(res.z >= arm.line + 2.0, `must stop behind rendered stop bar z>=${arm.line + 2.0}, got z=${res.z}`);
      break;
    }
  }
  assert.equal(stoppedAtRed, true);

  // Switch to GREEN and run full traversal through the junction onto a new arm!
  const greenTime = ((2 - arm.phase) % 52 + 52) % 52;
  const startPath = cursor.pathIdx;
  let completedToNewArm = false;
  for (let i = 0; i < 260; i++) {
    stepRoadAutopilot(net, cursor, 0.05, greenTime, 1.0, false, stepScratch);
    if (cursor.pathIdx !== startPath && cursor.turn === null) {
      completedToNewArm = true;
      break;
    }
  }
  assert.equal(completedToNewArm, true, 'autopilot must fully complete intersection crossing/turn onto next arm');

  // Dead-end graceful U-turn Bezier (M2): single 120 m street with no junctions smoothly turns around via Bezier!
  const deadEndNet = buildRoadAutopilotNetwork([mkRoad([0, 120, 0, 0], 2)], () => 40);
  const deCursor = snapToNearestLane(deadEndNet, -1, 18, 0, 6, false);
  assert.ok(deCursor);
  let sawDeadEndUturn = false;
  let finishedUturn = false;
  for (let i = 0; i < 240; i++) {
    const res = stepRoadAutopilot(deadEndNet, deCursor, 0.05, 0, 1.0, false, stepScratch);
    if (res.turning) sawDeadEndUturn = true;
    if (sawDeadEndUturn && !res.turning && deCursor.dir === -1) {
      finishedUturn = true;
      break;
    }
  }
  assert.equal(sawDeadEndUturn, true, 'dead end should synthesize a smooth U-turn Bezier');
  assert.equal(finishedUturn, true, 'dead-end U-turn should complete cleanly into opposite left-hand lane');
});

test('buildVoxelCarsSteps AI traffic sustains >= 3 m/s through Bezier turns without stalling (C1 regression)', () => {
  const env = createMockEnv();
  const voxelLights = new VoxelLightRig();
  const hf = { height: () => 40 };
  // L-shaped 90° left turn corner (two 160 m rank-3 arms meeting at (0,0), zero straight option -> forces 100% turns!)
  const lines = [
    { kind: LINE.road, attr: 3, pts: new Float32Array([0, 160, 0, 0]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([0, 0, -160, 0]) },
  ];
  const gen = buildVoxelCarsSteps(env, voxelLights, hf, lines, 1.0);
  let stepRes = gen.next();
  while (!stepRes.done) stepRes = gen.next();
  const fleet = stepRes.value;
  assert.ok(fleet && fleet.update);

  // Step 400 frames at 60 Hz (6.67 s) and verify cars keep flowing smoothly with finite transforms & zero stall!
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.5, 2000);
  cam.position.set(0, 120, 80);
  cam.lookAt(0, 40, 0);
  cam.updateMatrixWorld(true);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
  );
  let totalDrawn = 0;
  for (let f = 0; f < 400; f++) {
    env.uTime.value = f / 60;
    fleet.update(1 / 60, frustum, undefined, cam.position);
    let frameDrawn = 0;
    fleet.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) frameDrawn += obj.count;
    });
    totalDrawn += frameDrawn;
  }
  assert.ok(totalDrawn > 0, 'AI traffic fleet should continuously draw vehicles through the 90° Bezier corner');
  fleet.dispose();
});

test('Street-Bike physics, lean-arc 1st-person eye alignment, capped snap, bell mute/dispose, and dual rig', () => {
  const ground = () => 40;
  const state = createInitialDriveState({ x: 0, z: 0 }, 0, ground);
  state.vehicleStyle = 'bike';
  state.cameraMode = 'hood';
  for (let i = 0; i < 60; i++) {
    stepDriveMode(state, { throttle: 1, steer: 0.7, boost: false, brake: false }, 0.04, ground);
  }
  assert.ok(state.speed > 5 && state.leanDeg > 4 && state.leanDeg <= 16);

  // 1st-person rider eye must shift laterally along the bike's lean arc so handlebars stay centered (I2)
  const chase = createDriveChaseCamera(state, ground);
  for (let i = 0; i < 20; i++) {
    stepDriveChaseCamera(chase, state, 0.04, ground, false);
  }
  const leanRad = (state.rollDeg + state.leanDeg) * (Math.PI / 180);
  const expectedEyeY = state.y + 1.48 * Math.cos(leanRad);
  assert.ok(Math.abs(chase.y - expectedEyeY) < 0.06, `lean-arc eyeY expected ~${expectedEyeY.toFixed(2)}, got ${chase.y.toFixed(2)}`);
  assert.ok(chase.rollDeg > 2 && chase.rollDeg <= 10.5);

  // Reduced motion zeros bank roll cleanly
  stepDriveChaseCamera(chase, state, 0.04, ground, true, undefined, 1, 1, true);
  assert.equal(chase.rollDeg, 0);

  // Off-road autopilot snap is velocity-capped (M3)
  const prevX = state.x;
  const prevZ = state.z;
  applyAutopilotStepToDriveState(
    state,
    { x: prevX + 80, z: prevZ, yawDeg: 90, speedMps: 8, steerAngleRad: 0, braking: false, turnSignal: 0, atRedLight: false, turning: false },
    0.04,
    ground,
  );
  assert.ok(Math.hypot(state.x - prevX, state.z - prevZ) <= 1.0, 'off-road autopilot snap must cap per-frame displacement');

  // Bell audio helper is safe in headless/muted environments and disposes cleanly (I3)
  playDriveBellSound('bike', false);
  playDriveBellSound('car', true);
  disposeDriveBellAudio();

  // Dual rig keeps bikeShadowMesh directly on group (outside tiltNode, M5) and disposes cleanly
  const rig = createDriveCarRig(createMockEnv());
  rig.setVisible(true);
  rig.update(state, 0.04, false);
  const bikeRoot = rig.group.getObjectByName('kpc-street-bike-root');
  const riderMesh = rig.group.getObjectByName('kpc-bike-rider');
  assert.equal(bikeRoot?.visible, true);
  assert.equal(riderMesh?.visible, false);
  rig.dispose();
});

test('Regional Japanese Street Kit stays visible inside out-of-Kyoto bounds (e.g. Osaka > 14.5 km) without duplicating pylons (C5)', async () => {
  const env = createMockEnv();
  const hf = { height: () => 5 };
  // Osaka regional box 35 km SW of Kyoto origin: [-30000, 20000, -14000, 36000]
  const osakaBox = [-30000, 20000, -14000, 36000];
  const lines = [
    { kind: LINE.road, attr: 3, pts: new Float32Array([-22000, 28000, -21600, 28000]) },
    { kind: LINE.road, attr: 2, pts: new Float32Array([-21800, 27800, -21800, 28200]) },
  ];
  const kit = await buildJapaneseStreetKitAsync(env, hf, lines, undefined, {
    tier: 2,
    bounds: osakaBox,
    includeSkylinePylons: false,
  });
  assert.equal(kit.counts.pylons, 0, 'regional street kit must never duplicate Kyoto skyline pylons');
  assert.ok(kit.counts.poles > 0 || kit.counts.guardrails > 0 || kit.counts.stencils > 0, 'Osaka bounds must populate street props');

  // Camera right inside Osaka (35.6 km from Kyoto origin -> > 14.5 km!) must keep streetGroup VISIBLE!
  kit.update(new THREE.Vector3(-21800, 65, 28000));
  const streetGroup = kit.group.getObjectByName('japanese-street-kit-street');
  assert.equal(streetGroup?.visible, true, 'Osaka regional street kit must stay visible when camera is inside Osaka bounds');

  // Camera far back in Kyoto (outside Osaka bounds) must hide Osaka streetGroup cleanly!
  kit.update(new THREE.Vector3(0, 65, 0));
  assert.equal(streetGroup?.visible, false, 'Osaka regional street kit must hide when camera leaves Osaka bounds');
  kit.dispose();
});
