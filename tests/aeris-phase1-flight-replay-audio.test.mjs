import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AIRLINER_CAMERA_MODES,
  computeAirlinerAudioObserver,
  createAirlinerChaseCamera,
  createAirlinerCruiseState,
  createItamiApproachState,
  evaluateRunwayGuidance,
  getRunwayFrame,
  nextAirlinerCameraMode,
  orbitAirlinerChaseCamera,
  resetAirlinerChaseOrbit,
  stepAirlinerChaseCamera,
  stepAirlinerFlight,
  zoomAirlinerChaseCamera,
} from '../src/scripts/hero/airliner-flight.ts';
import {
  AIRLINER_REPLAY_MAX_SEC,
  createAirlinerReplayRecorder,
} from '../src/scripts/hero/airliner-replay.ts';
import { computeAirlinerAudioParams } from '../src/scripts/hero/hero-audio.ts';

const flatGround = () => 12;
const kansaiBounds = [-65000, -30000, 35000, 75000];

test('Phase 1-A: 2nd-order roll/pitch inertia, adverse sideslip, and separated flare flight-path vector', () => {
  const plane = createAirlinerCruiseState({ x: 0, y: 800, z: 0 }, 0, 0, flatGround, kansaiBounds, true);
  // Step 1 frame of full right aileron -> roll rate starts building gradually (not instant snap)
  stepAirlinerFlight(plane, { steerX: 1, steerY: 0, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
  const earlyBank = plane.bankDeg;
  const earlyRollRate = plane.rollRateDeg ?? 0;
  assert.ok(earlyBank < 1.5, `roll should accelerate with inertia, got bank=${earlyBank.toFixed(2)}`);
  assert.ok(earlyRollRate > 0, `rollRate should become positive, got ${earlyRollRate}`);

  // Hold roll for 0.4 s -> builds genuine bank & adverse left sideslip
  let minSlip = 0;
  for (let i = 0; i < 24; i++) {
    stepAirlinerFlight(plane, { steerX: 1, steerY: 0, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
    minSlip = Math.min(minSlip, plane.sideslipDeg ?? 0);
  }
  assert.ok(plane.bankDeg > 8 && plane.bankDeg <= 35, `expected weighty bank buildup, got ${plane.bankDeg.toFixed(2)}`);
  assert.ok(minSlip < -0.05, `expected adverse yaw sideslip on roll initiation, got minSlip=${minSlip.toFixed(3)}`);

  // Release stick -> roll momentum carries slightly before smoothly leveling (never snaps to 0 in 1 frame)
  const bankAtRelease = plane.bankDeg;
  stepAirlinerFlight(plane, { steerX: 0, steerY: 0, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
  assert.ok(Math.abs(plane.bankDeg - bankAtRelease) < 2.0, 'releasing stick must coast smoothly without snapping');

  // Separated nose attitude vs inertial flight path angle during landing flare pull-up
  const app = createItamiApproachState(flatGround, 'itm-32L', 1200, true);
  const initialPathPitch = app.flightPathPitchDeg ?? -3;
  const initialNosePitch = app.pitchDeg;
  for (let i = 0; i < 15; i++) {
    stepAirlinerFlight(app, { steerX: 0, steerY: 0.75, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
  }
  const noseRise = app.pitchDeg - initialNosePitch;
  const pathRise = (app.flightPathPitchDeg ?? 0) - initialPathPitch;
  assert.ok(noseRise > 1.5, `expected nose pitch rise on pull-up, got ${noseRise.toFixed(2)}°`);
  assert.ok(
    noseRise > pathRise + 0.4,
    `nose must lead inertial flight path during flare (noseRise=${noseRise.toFixed(2)}°, pathRise=${pathRise.toFixed(2)}°)`,
  );
  assert.ok((app.aoaDeg ?? 0) > 4.2, `AoA must increase during flare pull-up, got ${(app.aoaDeg ?? 0).toFixed(2)}°`);
});

test('Phase 1-A: all 5 camera modes (chase/cockpit/wing/flyby/spotter) and 360-deg orbit + zoom + Home reset', () => {
  assert.deepEqual(AIRLINER_CAMERA_MODES, ['chase', 'cockpit', 'wing', 'flyby', 'spotter']);
  let m = AIRLINER_CAMERA_MODES[0];
  for (let i = 0; i < AIRLINER_CAMERA_MODES.length; i++) {
    m = nextAirlinerCameraMode(m);
  }
  assert.equal(m, 'chase', 'nextAirlinerCameraMode cycles cleanly back to chase');

  const plane = createItamiApproachState(flatGround, 'itm-32L', 1500, true);
  const rwy = getRunwayFrame('itm-32L');
  const guidance = evaluateRunwayGuidance(plane, rwy, flatGround);
  const cam = createAirlinerChaseCamera(
    { x: plane.x, y: plane.y, z: plane.z },
    { x: plane.vx, y: plane.vy, z: plane.vz },
    { vx: plane.vx, vy: plane.vy, vz: plane.vz },
    plane,
    flatGround,
    true,
  );

  // 1. 360-deg free chase orbit & zoom
  orbitAirlinerChaseCamera(cam, 120, 18);
  zoomAirlinerChaseCamera(cam, 0.7);
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false, flatGround, undefined, guidance);
  assert.ok(Math.abs((cam.orbitYawDeg ?? 0) - 120) < 0.1);
  assert.ok((cam.orbitDistScale ?? 1) < 0.75 && (cam.orbitDistScale ?? 1) >= 0.55);

  // Home smoothly springs orbit back toward (0, 0, 1)
  resetAirlinerChaseOrbit(cam);
  for (let i = 0; i < 90; i++) {
    stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false, flatGround, undefined, guidance);
  }
  assert.ok(Math.abs(cam.orbitYawDeg ?? 0) < 0.2, `orbitYaw should return to 0, got ${cam.orbitYawDeg}`);
  assert.ok(Math.abs((cam.orbitDistScale ?? 1) - 1) < 0.02, `orbitDistScale should return to 1, got ${cam.orbitDistScale}`);

  // 2. Wing window seat sits cleanly outside starboard fuselage skin (> 3.2 m lateral clearance)
  plane.cameraMode = 'wing';
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false, flatGround, undefined, guidance);
  const wingDist = Math.hypot((cam.x - plane.x) * rwy.sx, cam.y - plane.y, (cam.z - plane.z) * rwy.sy);
  assert.ok(wingDist > 11 && wingDist < 13.5, `wing eye should sit at Row 12K outside skin, dist=${wingDist.toFixed(2)}m`);

  // 3. Spotter near Itami 32L (< 1.4 km final) anchors at unobstructed threshold embankment perch (~75 m before threshold)
  const shortFinal = createItamiApproachState(flatGround, 'itm-32L', 950, true);
  const shortGuidance = evaluateRunwayGuidance(shortFinal, rwy, flatGround);
  shortFinal.cameraMode = 'spotter';
  stepAirlinerChaseCamera(cam, shortFinal, 1 / 60, flatGround, false, flatGround, undefined, shortGuidance);
  const spotAlong = (cam.x - rwy.startX) * rwy.sx * rwy.ux + (cam.z - rwy.startZ) * rwy.sy * rwy.uz;
  const spotAcross = (cam.x - rwy.startX) * rwy.sx * rwy.rx + (cam.z - rwy.startZ) * rwy.sy * rwy.rz;
  assert.ok(spotAlong < -50 && spotAlong > -110, `spotter should anchor near threshold embankment, along=${spotAlong.toFixed(1)}m`);
  assert.ok(spotAcross > 30 && spotAcross < 65, `spotter should sit cleanly off runway shoulder, across=${spotAcross.toFixed(1)}m`);
  assert.ok(cam.y >= flatGround() + 5, `spotter must stay safely above ground, y=${cam.y}`);

  // On long final (3.2 km out), spotter uses unobstructed elevated air-to-air telephoto perch close to the jet
  const longFinal = createItamiApproachState(flatGround, 'itm-32L', 3200, true);
  const longGuidance = evaluateRunwayGuidance(longFinal, rwy, flatGround);
  longFinal.cameraMode = 'spotter';
  stepAirlinerChaseCamera(cam, longFinal, 1 / 60, flatGround, false, flatGround, undefined, longGuidance);
  const longSpotDist = Math.hypot((cam.x - longFinal.x) * rwy.sx, cam.y - longFinal.y, (cam.z - longFinal.z) * rwy.sy);
  assert.ok(longSpotDist < 320, `long-final spotter must frame jet closely without distant building occlusion, dist=${longSpotDist.toFixed(1)}m`);

  // 4. Flyby from chase transition: stationary observer has cam.v = 0 so approaching jet yields clean negative radialVel (zero teleport inversion!)
  plane.cameraMode = 'chase';
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false, flatGround, undefined, guidance);
  plane.cameraMode = 'flyby';
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false, flatGround, undefined, guidance);
  assert.equal(cam.vx, 0, 'stationary flyby observer must zero cam.vx even on anchor/leap frame');
  const obsApproach = computeAirlinerAudioObserver(plane, cam);
  assert.ok(obsApproach.observerDistM > 80 && obsApproach.observerDistM < 320, `flyby dist=${obsApproach.observerDistM.toFixed(1)}m`);
  assert.ok(
    obsApproach.radialVelMps < -20 && obsApproach.radialVelMps > -150,
    `chase->flyby must yield realistic approaching Doppler radialVel, got ${obsApproach.radialVelMps.toFixed(1)}`,
  );
});

test('Phase 1-B: 30s replay ring buffer prunes window, preserves touchdown event, Slerps slow-mo, and restores -30s retry', () => {
  const rec = createAirlinerReplayRecorder(AIRLINER_REPLAY_MAX_SEC, 30);
  const plane = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
  rec.record(plane, 0);

  let tdRecorded = false;
  for (let i = 0; i < 2400; i++) {
    const brake = plane.phase === 'rollout';
    stepAirlinerFlight(plane, { steerX: 0, steerY: 0, brake, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
    rec.record(plane, 1 / 60);
    if (plane.justTouchedDown) tdRecorded = true;
    if (plane.phase === 'stopped') break;
  }
  assert.ok(tdRecorded, 'test flight must touch down');

  const range = rec.getRange();
  assert.ok(range.durationSec > 15 && range.durationSec <= AIRLINER_REPLAY_MAX_SEC + 0.1, `duration=${range.durationSec.toFixed(2)}s`);
  assert.ok(range.latestTouchdownTime !== null, 'touchdown keyframe timestamp must be captured');

  // Playback across touchdown at 0.25x slow-motion detects crossing once and smoothly interpolates position/quat
  const out = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
  out.cameraMode = 'spotter';
  out.cameraShake = 0.85;
  out.collisionBump = 0.9;
  let crossedCount = 0;
  const tStart = Math.max(range.startTime, range.latestTouchdownTime - 1.5);
  const tEnd = Math.min(range.endTime, range.latestTouchdownTime + 1.5);
  let prevT = tStart;
  for (let t = tStart; t <= tEnd; t += 1 / 120) {
    const res = rec.sampleAt(t, out, prevT);
    if (res.crossedTouchdown) crossedCount++;
    assert.equal(out.cameraMode, 'spotter', 'replay sampling must preserve user-chosen replay camera');
    assert.equal(out.cameraShake, 0, 'replay sampling must clear cameraShake so paused viewfinder never shakes');
    assert.equal(out.collisionBump, 0, 'replay sampling must clear collisionBump');
    const qLen = Math.hypot(...(out.quat ?? [0, 0, 0, 1]));
    assert.ok(Math.abs(qLen - 1) < 1e-3, 'Slerped quaternion must remain unit length');
    prevT = t;
  }
  assert.equal(crossedCount, 1, 'touchdown event must fire exactly once during forward slow-mo playback');

  // -30s Retry restores an airborne pre-touchdown state with touchdown cleared
  const retry = rec.buildRetryState(30, { cameraMode: 'chase', assistEnabled: true });
  assert.ok(retry !== null, 'retry state should be built from buffer');
  assert.equal(retry.phase, 'flying', 'rewinding 30s from rollout/stop should return to airborne final approach');
  assert.equal(retry.touchdown, null, 'retry state must clear old touchdown scorecard');
  assert.equal(retry.cameraMode, 'chase');
});

test('Phase 1-C: spatial Doppler shift, rear exhaust crackle, wing cabin buzzsaw, runway joints & lazy loading', () => {
  const approaching = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.85, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'flyby', cloudVeil: 0,
    observerDistM: 90, radialVelMps: -95, exhaustCone: 0.1,
  });
  const receding = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.85, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'flyby', cloudVeil: 0,
    observerDistM: 90, radialVelMps: +95, exhaustCone: 0.95,
  });
  assert.ok(approaching.whineFreq > receding.whineFreq * 1.25, 'approaching flyby must Doppler-shift pitch higher');
  assert.ok(approaching.whineGain > receding.whineGain, 'approaching front intake must emphasize compressor whine');
  assert.ok(receding.crackleGain > approaching.crackleGain * 1.8, 'receding rear exhaust cone must spike crackle roar');
  assert.ok(receding.subJetGain > approaching.subJetGain, 'receding rear exhaust cone must boost deep sub-bass wash');

  const chase = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.85, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'chase', cloudVeil: 0,
  });
  const wing = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.85, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'wing', cloudVeil: 0,
  });
  assert.ok(wing.humGain > chase.humGain, 'wing window seat emphasizes warm GEnx fan buzzsaw growl');
  assert.ok(wing.airGain < chase.airGain, 'wing cabin damps external fuselage slipstream vs exterior chase');

  const rollout = computeAirlinerAudioParams({
    active: true, phase: 'rollout', speed: 55, engineN1: 0.45, bankDeg: 0,
    spoilers: 1, reverser: 0.8, cameraMode: 'cockpit', cloudVeil: 0, rolloutRumble: 0.7,
  });
  assert.ok(rollout.runwayJointGain > 0.02 && rollout.runwayJointIntervalSec > 0.15 && rollout.runwayJointIntervalSec < 0.5);
  assert.equal(chase.runwayJointGain, 0, 'airborne flight has zero runway slab joints');

  const paused = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.85, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'spotter', cloudVeil: 0, replaySpeed: 0,
  });
  assert.ok(paused.subJetGain < 0.015 && paused.crackleGain < 0.01, 'paused replay quiets continuous jet roar for photo framing');

  // Strict lazy-loading & sketch UI wiring checks
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\}\s+from\s+['"]\.\/airliner-replay['"]/);
  assert.match(sceneSrc, /import\(['"]\.\/airliner-replay['"]\)/);
  assert.match(sceneSrc, /computeAirlinerAudioObserver/);
});

test('B787 photoreal overhaul: camera-mode switch resets chase orbit, zero-gap Fowler shroud & livery atlas hygiene', () => {
  const plane = createItamiApproachState(flatGround, 'itm-32L', 1800, true, 'chase');
  const cam = createAirlinerChaseCamera(
    { x: plane.x, y: plane.y, z: plane.z },
    { x: 0, y: 0, z: -1 },
    { vx: plane.vx, vy: plane.vy, vz: plane.vz },
    plane,
    flatGround,
    false,
  );
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  orbitAirlinerChaseCamera(cam, -120, 22, 'chase');
  zoomAirlinerChaseCamera(cam, 0.65);
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  assert.ok(Math.abs(cam.orbitYawDeg) > 100 && Math.abs(cam.orbitPitchDeg) > 15, 'chase orbit must apply before switch');

  // Switching from orbited chase to wing window must reset orbit angles/zoom so wing stays framed
  plane.cameraMode = 'wing';
  stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
  assert.equal(cam.orbitYawDeg, 0, 'switching chase -> wing must reset orbitYawDeg');
  assert.equal(cam.orbitPitchDeg, 0, 'switching chase -> wing must reset orbitPitchDeg');
  assert.equal(cam.orbitDistScale, 1, 'switching chase -> wing must reset orbitDistScale');

  // Static & runtime checks on photoreal B787-8 upgrades (watertight Fowler shroud, uniform derivatives, lazy fallback texture)
  const modelSrc = readFileSync(new URL('../src/scripts/hero/airliner-model.ts', import.meta.url), 'utf8');
  assert.match(modelSrc, /buildAirlinerLiveryTexture/);
  assert.match(modelSrc, /MAT_NACELLE\s*=\s*10/);
  assert.match(modelSrc, /liveryTex\.dispose\(\)/);
  assert.match(modelSrc, /SHROUD_END\s*=\s*0\.785/);
  assert.match(modelSrc, /float locGrad\s*=\s*max\(length\(dFdx\(vLocal\)\)/);
  assert.match(modelSrc, /winX - winShift\.x/);
  const sceneSrc2 = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc2, /applyAirlinerCameraSwitch/);
  assert.match(sceneSrc2, /el\.classList\.remove\('is-dragging'\)/);
});
