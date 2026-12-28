import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import {
  AIRLINER_GEAR_HEIGHT,
  airlinerBasisFromQuat,
  createAirlinerChaseCamera,
  createAirlinerCruiseState,
  createItamiApproachState,
  stepAirlinerChaseCamera,
  stepAirlinerFlight,
} from '../src/scripts/hero/airliner-flight.ts';
import {
  clearUploadedTextures,
  isTextureAlreadyUploaded,
  uploadObjectTextures,
  uploadPhoto,
} from '../src/scripts/hero/upload-photo.ts';
import {
  CONTEXT_LOST_RELOAD_COOLDOWN_MS,
  clampBudgetForMobile,
  clampEffectsForMobile,
  clampNationwideBudgetForMobile,
  effectBudgetForTier,
  nationwideBudgetForTier,
  regionalBudgetForTier,
  shouldReloadAfterContextLoss,
} from '../src/scripts/hero/adaptive-quality.ts';
import * as THREE from 'three';
import {
  computeWingtipTrailIntensity,
  createBirdChaseCamera,
  createInitialBirdState,
  stepBirdChaseCamera,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';
import {
  MAX_ONE_SHOT_VOICES,
  computeAirlinerAudioParams,
  computeEagleAudioParams,
  createHeroAudio,
} from '../src/scripts/hero/hero-audio.ts';
import { projectCockpitHgs } from '../src/scripts/hero/flight-prefs.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';

const flatGround = () => 12;
const kansaiBounds = [-65000, -30000, 35000, 75000];

async function loadBundledModels() {
  const bundled = await build({
    stdin: {
      contents: `
        export { buildPlayerAirlinerRig } from './src/scripts/hero/airliner-model.ts';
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
  new Function('exports', 'require', 'module', bundled.outputFiles[0].text)(
    mod.exports,
    createRequire(import.meta.url),
    mod,
  );
  return mod.exports;
}

function makeFakeAudioContext() {
  const oscs = [];
  const buffers = [];
  const panners = [];
  const gains = [];
  const filters = [];
  let nowSec = 10;

  const makeParam = (initial = 0) => ({
    value: initial,
    events: [],
    setValueAtTime(v, t) {
      this.value = v;
      this.events.push(['set', v, t]);
      return this;
    },
    linearRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push(['lin', v, t]);
      return this;
    },
    exponentialRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push(['exp', v, t]);
      return this;
    },
    setTargetAtTime(v, t, tc) {
      this.value = v;
      this.events.push(['target', v, t, tc]);
      return this;
    },
    cancelScheduledValues(t) {
      this.events.push(['cancel', t]);
      return this;
    },
  });

  const makeNode = (kind) => ({
    kind,
    connectedTo: [],
    connect(dest) {
      this.connectedTo.push(dest);
      return dest;
    },
    disconnect() {
      this.connectedTo.length = 0;
    },
  });

  const ctx = {
    state: 'running',
    sampleRate: 44100,
    get currentTime() {
      return nowSec;
    },
    advance(dt) {
      nowSec += dt;
    },
    destination: makeNode('destination'),
    resume: () => Promise.resolve(),
    suspend: () => Promise.resolve(),
    close: () => Promise.resolve(),
    createGain() {
      const node = { ...makeNode('gain'), gain: makeParam(1) };
      gains.push(node);
      return node;
    },
    createBiquadFilter() {
      const node = {
        ...makeNode('filter'),
        type: 'lowpass',
        frequency: makeParam(350),
        Q: makeParam(1),
        gain: makeParam(0),
      };
      filters.push(node);
      return node;
    },
    createStereoPanner() {
      const node = { ...makeNode('panner'), pan: makeParam(0) };
      panners.push(node);
      return node;
    },
    createDynamicsCompressor() {
      return {
        ...makeNode('compressor'),
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      };
    },
    createOscillator() {
      const node = {
        ...makeNode('oscillator'),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        started: false,
        stopped: false,
        onended: null,
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
      };
      oscs.push(node);
      return node;
    },
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      const buf = { numberOfChannels: channels, length, sampleRate, getChannelData: (c) => data[c] };
      buffers.push(buf);
      return buf;
    },
    createBufferSource() {
      return {
        ...makeNode('bufferSource'),
        buffer: null,
        loop: false,
        playbackRate: makeParam(1),
        started: false,
        stopped: false,
        onended: null,
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
      };
    },
  };

  return { ctx, oscs, buffers, panners, gains, filters };
}

test('Pillar 4 (787 Model): smooth normals, PBR v2 + wing-flex depthMaterial, cockpit frame, and budget invariants', async () => {
  const { buildPlayerAirlinerRig, createEnv } = await loadBundledModels();
  const env = createEnv();
  const rig = buildPlayerAirlinerRig(env);
  rig.setVisible(true);

  let totalTris = 0;
  let drawCalls = 0;
  rig.group.traverse((obj) => {
    if (obj.isMesh && obj.geometry) {
      drawCalls++;
      const pos = obj.geometry.getAttribute('position');
      if (pos) totalTris += pos.count / 3;
    } else if (obj.isPoints) {
      drawCalls++;
    }
  });
  assert.ok(totalTris >= 2000 && totalTris <= 20000, `787 total tris=${totalTris} must stay in [2000, 20000]`);
  assert.ok(drawCalls <= 22, `787 drawCalls=${drawCalls} must stay <= 22`);

  const airframe = rig.group.getObjectByName('airliner-airframe');
  assert.ok(airframe && airframe.isMesh, 'airliner-airframe mesh must exist');
  assert.equal(airframe.material.customProgramCacheKey?.(), 'airliner-pbr-v2');
  assert.ok(airframe.material.uniforms?.uWingFlex, 'airframe must expose uWingFlex uniform');
  assert.ok(airframe.userData?.depthMaterial, 'airframe must provide flexing userData.depthMaterial');
  assert.equal(airframe.userData.depthMaterial.customProgramCacheKey?.(), 'airliner-depth-v1');
  assert.ok(airframe.layers.isEnabled(SHADOW_LAYER), 'airframe must cast sun shadow on SHADOW_LAYER');

  // Verify analytical smooth normals (vast majority of non-indexed airframe triangles have non-identical vertex normals)
  const norm = airframe.geometry.getAttribute('normal');
  assert.ok(norm && norm.count >= 9000, 'airframe normal attribute must exist');
  let smoothTris = 0;
  const triCount = norm.count / 3;
  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    const d01 = Math.hypot(
      norm.getX(i0) - norm.getX(i1),
      norm.getY(i0) - norm.getY(i1),
      norm.getZ(i0) - norm.getZ(i1),
    );
    const d12 = Math.hypot(
      norm.getX(i1) - norm.getX(i2),
      norm.getY(i1) - norm.getY(i2),
      norm.getZ(i1) - norm.getZ(i2),
    );
    if (d01 > 1e-4 || d12 > 1e-4) smoothTris++;
  }
  const smoothRatio = smoothTris / triCount;
  assert.ok(smoothRatio > 0.72, `expected smooth normals ratio > 0.72 on 787 airframe, got ${smoothRatio.toFixed(3)}`);

  // Cockpit glareshield/pillars hidden in chase, shown in cockpit; 40-puff tire/reverser smoke
  const cockpitGroup = rig.group.getObjectByName('airliner-cockpit');
  const gearDoors = rig.group.getObjectByName('airliner-gear-doors');
  const smokePts = rig.group.getObjectByName('player-airliner-smoke');
  const flapsMesh = rig.group.getObjectByName('airliner-flaps');
  const spoilersMesh = rig.group.getObjectByName('airliner-spoilers');
  const aileronsMesh = rig.group.getObjectByName('airliner-ailerons');
  const tailCtrlMesh = rig.group.getObjectByName('airliner-tail-controls');
  assert.ok(cockpitGroup && gearDoors && smokePts, 'cockpit frame, gear doors, and smoke points must exist');
  assert.ok(flapsMesh && spoilersMesh && aileronsMesh && tailCtrlMesh, 'swept flexing flaps, 6-panel spoilers, ailerons, and tail controls must exist');
  assert.ok(flapsMesh.layers.isEnabled(SHADOW_LAYER) && spoilersMesh.layers.isEnabled(SHADOW_LAYER), 'wing control surfaces must cast flexing shadows');
  assert.equal(smokePts.geometry.getAttribute('position').count, 40, 'tire smoke ring buffer must have 40 particles');
  assert.ok(drawCalls <= 18, `merged swept control surfaces keep draw calls lean (${drawCalls} <= 18)`);

  // Verify inner main-gear doors open in transit (g=0.5) and close flush when locked down (g=1.0) or retracted (g=0.0)
  const matUniforms = airframe.material.uniforms;
  const state = createAirlinerCruiseState({ x: 0, y: 300, z: 0 }, 0, 0, flatGround, kansaiBounds, false);
  state.gearDeploy = 0.0;
  rig.update(state, 1 / 60, false);
  assert.equal(matUniforms.uInnerGearDoor.value, 0, 'inner gear doors must stay closed when retracted');
  state.gearDeploy = 0.5;
  rig.update(state, 1 / 60, false);
  assert.ok(matUniforms.uInnerGearDoor.value > 0.8, 'inner gear doors must open during gear transit');
  state.gearDeploy = 1.0;
  rig.update(state, 1 / 60, false);
  assert.equal(matUniforms.uInnerGearDoor.value, 0, 'inner gear doors must close flush once gear locks down');

  // Verify asymmetric outboard roll-spoiler mixing in flight vs full 12-panel spoiler deployment on ground rollout
  state.phase = 'flying';
  state.spoilers = 0;
  state.aileron = 0.85;
  state.flapsDeploy = 1.0;
  rig.update(state, 1 / 60, false);
  assert.equal(matUniforms.uFlapDeploy.value, 1.0, 'uFlapDeploy uniform must follow flapsDeploy');
  assert.equal(matUniforms.uSpoilers.value.z, 0, 'inboard right spoilers stay stowed during flight roll turn');
  assert.ok(matUniforms.uSpoilers.value.w > 0.25, 'outboard right roll-spoilers must deploy on right banking turn');
  assert.equal(matUniforms.uSpoilers.value.y, 0, 'left spoilers stay stowed during right banking turn');
  state.phase = 'rollout';
  state.spoilers = 1.0;
  state.aileron = 0;
  rig.update(state, 1 / 60, false);
  assert.ok(
    matUniforms.uSpoilers.value.x > 0.95 &&
    matUniforms.uSpoilers.value.y > 0.95 &&
    matUniforms.uSpoilers.value.z > 0.95 &&
    matUniforms.uSpoilers.value.w > 0.95,
    'ground rollout spoilers must pop all inboard & outboard panels upward',
  );
  state.phase = 'flying';
  state.spoilers = 0;
  state.flapsDeploy = 0;

  // Verify unloaded main & nose tire bottoms match deckY + AIRLINER_GEAR_HEIGHT + 0.14 = 4.34 m (zero float or sink)
  const mainGearMesh = rig.group.getObjectByName('airliner-main-gear-l');
  const noseGearMesh = rig.group.getObjectByName('airliner-nose-gear');
  assert.ok(mainGearMesh && noseGearMesh, 'main and nose gear meshes must exist');
  const minLocalY = (mesh) => {
    const pos = mesh.geometry.getAttribute('position');
    let lo = Infinity;
    for (let i = 0; i < pos.count; i++) lo = Math.min(lo, pos.getY(i));
    return lo + mesh.parent.position.y;
  };
  assert.ok(Math.abs(minLocalY(mainGearMesh) - -(AIRLINER_GEAR_HEIGHT + 0.14)) < 0.01, `main tire bottom=${minLocalY(mainGearMesh).toFixed(3)} m`);
  assert.ok(Math.abs(minLocalY(noseGearMesh) - -(AIRLINER_GEAR_HEIGHT + 0.14)) < 0.01, `nose tire bottom=${minLocalY(noseGearMesh).toFixed(3)} m`);

  state.cameraMode = 'chase';
  rig.update(state, 1 / 60, false);
  assert.equal(cockpitGroup.visible, false, 'cockpit frame must stay hidden in chase view');
  state.cameraMode = 'cockpit';
  state.bankDeg = 28;
  rig.update(state, 1 / 60, true, 1, 1, 0);
  assert.equal(cockpitGroup.visible, true, 'cockpit frame must appear in cockpit view');
  assert.equal(cockpitGroup.rotation.z, 0, 'cockpit frame must stay level under reducedMotion');
  rig.update(state, 1 / 60, false, 1, 1, 12);
  assert.ok(Math.abs(cockpitGroup.rotation.z - (-12 * Math.PI) / 180) < 1e-4, 'cockpit frame roll must track actual camera roll');

  // Reverse-thrust mist activates smoke even after main touchdown has passed
  state.phase = 'rollout';
  state.speed = 46;
  state.reverser = 0.85;
  state.justTouchedDown = false;
  state.justNoseTouchedDown = true;
  rig.update(state, 1 / 60, false);
  assert.equal(smokePts.visible, true, 'nose touchdown + reverser mist must emit visible smoke');

  rig.dispose();
});

test('Pillar 4 (787 Flight Dynamics): 2nd-order oleo squat, zero bounce, reverse N1 spool, nose derotation, GPWS & shake', () => {
  const plane = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
  const cam = createAirlinerChaseCamera(
    { x: plane.x, y: plane.y, z: plane.z },
    { x: 0, y: 0, z: -1 },
    { vx: plane.vx, vy: plane.vy, vz: plane.vz },
    plane,
    flatGround,
    true,
  );

  const gpwsSeen = [];
  let touchedDown = false;
  let noseTouchdowns = 0;
  let maxRolloutVy = 0;
  let maxOleoPeak = 0;
  let minWingFlex = Infinity;
  let maxReverserN1 = 0;
  let maxShake = 0;

  for (let i = 0; i < 4800; i++) {
    stepAirlinerFlight(
      plane,
      { steerX: 0, steerY: 0, throttleUp: false, throttleDown: false, brake: touchedDown, assist: true },
      1 / 60,
      flatGround,
      flatGround,
      kansaiBounds,
    );
    if (typeof plane.gpwsCalloutM === 'number') gpwsSeen.push(plane.gpwsCalloutM);
    if (plane.justTouchedDown) touchedDown = true;
    if (plane.justNoseTouchedDown) noseTouchdowns++;
    if (plane.phase === 'rollout') {
      maxRolloutVy = Math.max(maxRolloutVy, plane.vy);
      maxOleoPeak = Math.max(maxOleoPeak, plane.gearSquat);
      if (plane.reverser > 0.3) maxReverserN1 = Math.max(maxReverserN1, plane.engineN1);
    }
    if (typeof plane.wingFlex === 'number') minWingFlex = Math.min(minWingFlex, plane.wingFlex);
    if (typeof plane.cameraShake === 'number') maxShake = Math.max(maxShake, plane.cameraShake);

    stepAirlinerChaseCamera(cam, plane, 1 / 60, flatGround, false);
    if (plane.phase === 'stopped') break;
  }

  assert.equal(touchedDown, true, 'assisted Itami 32L approach must touch down');
  assert.deepEqual(gpwsSeen, [30, 15, 9, 6, 3], `GPWS callouts must fire in exact order, got ${JSON.stringify(gpwsSeen)}`);
  assert.equal(noseTouchdowns, 1, 'nose gear derotation must fire exactly once');
  assert.ok(maxRolloutVy <= 0.1, `gear-down rollout must never bounce upward (maxRolloutVy=${maxRolloutVy})`);
  assert.ok(maxOleoPeak > 0.45, `oleo strut must visibly compress on touchdown (peak=${maxOleoPeak.toFixed(3)})`);
  assert.ok(minWingFlex < -0.2, `wings must droop negative on ground touchdown (minWingFlex=${minWingFlex.toFixed(3)})`);
  assert.ok(maxReverserN1 > 0.62, `reverse thrust must spool N1 up during rollout (maxReverserN1=${maxReverserN1.toFixed(3)})`);
  assert.ok(plane.engineN1 < 0.30, `N1 must taper back to idle when stopped (engineN1=${plane.engineN1.toFixed(3)})`);
  assert.ok(maxShake > 0.25, `touchdown/rollout must produce camera shake (maxShake=${maxShake.toFixed(3)})`);

  // Assist ON enforces ±35° bank envelope; Assist OFF unlocks continuous 360° manual rolls without camera snap
  const assistPlane = createAirlinerCruiseState({ x: 0, y: 1200, z: 0 }, 0, 0, flatGround, kansaiBounds, true);
  for (let i = 0; i < 240; i++) {
    stepAirlinerFlight(
      assistPlane,
      { steerX: 1, steerY: 0, throttleUp: false, throttleDown: false, brake: false, assist: true },
      1 / 60,
      flatGround,
      flatGround,
      kansaiBounds,
    );
  }
  assert.ok(assistPlane.bankDeg <= 35.05 && assistPlane.bankDeg > 30, `Assist ON must protect bank <= 35°, got ${assistPlane.bankDeg.toFixed(2)}`);

  const manualPlane = createAirlinerCruiseState({ x: 0, y: 1200, z: 0 }, 0, 0, flatGround, kansaiBounds, false);
  manualPlane.cameraMode = 'cockpit';
  const manualCam = createAirlinerChaseCamera(
    { x: manualPlane.x, y: manualPlane.y, z: manualPlane.z },
    { x: 0, y: 0, z: -1 },
    { vx: manualPlane.vx, vy: manualPlane.vy, vz: manualPlane.vz },
    manualPlane,
    flatGround,
    true,
  );
  let sawInverted = false;
  let wrapped360 = false;
  let prevBank = manualPlane.bankDeg;
  let prevCamRoll = manualCam.rollDeg;
  let maxCamRollStep = 0;
  let minManualG = Infinity;
  for (let i = 0; i < 480; i++) {
    stepAirlinerFlight(
      manualPlane,
      { steerX: 1, steerY: 0, throttleUp: false, throttleDown: false, brake: false, assist: false },
      1 / 60,
      flatGround,
      flatGround,
      kansaiBounds,
    );
    stepAirlinerChaseCamera(manualCam, manualPlane, 1 / 60, flatGround, false);
    if (Math.abs(manualPlane.bankDeg) > 155) sawInverted = true;
    if (prevBank > 120 && manualPlane.bankDeg < -120) wrapped360 = true;
    const camRollDelta = Math.abs(((((manualCam.rollDeg - prevCamRoll) + 180) % 360) + 360) % 360 - 180);
    maxCamRollStep = Math.max(maxCamRollStep, camRollDelta);
    minManualG = Math.min(minManualG, manualPlane.gLoad ?? 1);
    prevBank = manualPlane.bankDeg;
    prevCamRoll = manualCam.rollDeg;
    assert.ok(Number.isFinite(manualPlane.yawDeg) && Number.isFinite(manualPlane.bankDeg) && Number.isFinite(manualCam.rollDeg));
  }
  assert.equal(sawInverted, true, 'Assist OFF must roll cleanly past 155° inverted');
  assert.equal(wrapped360, true, 'Assist OFF must complete continuous 360° roll across ±180°');
  assert.ok(maxCamRollStep < 12, `cockpit camera must cross ±180° smoothly without spin snap (maxStep=${maxCamRollStep.toFixed(2)}°)`);
  assert.ok(minManualG < 0, `inverted manual roll should unload G negative (minG=${minManualG.toFixed(2)})`);

  // Re-enabling Assist while inverted smoothly rolls upright without snapping
  manualPlane.bankDeg = 165;
  for (let i = 0; i < 240; i++) {
    stepAirlinerFlight(
      manualPlane,
      { steerX: 0, steerY: 0, throttleUp: false, throttleDown: false, brake: false, assist: true },
      1 / 60,
      flatGround,
      flatGround,
      kansaiBounds,
    );
  }
  assert.ok(Math.abs(manualPlane.bankDeg) < 10, `re-enabling Assist from inverted must recover upright, got ${manualPlane.bankDeg.toFixed(2)}°`);

  // Cockpit eye distance stays inside (22, 27) m and reducedMotion produces zero shake deviation
  const rmPlane = createAirlinerCruiseState({ x: 0, y: 400, z: 0 }, 45, 3, flatGround, kansaiBounds, false);
  rmPlane.cameraMode = 'cockpit';
  rmPlane.cameraShake = 1.0;
  const rmCam = createAirlinerChaseCamera({ x: 0, y: 400, z: 0 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, rmPlane, flatGround, true);
  stepAirlinerChaseCamera(rmCam, rmPlane, 1 / 60, flatGround, true);
  const eyeDist = Math.hypot(rmCam.x - rmPlane.x, rmCam.y - rmPlane.y, rmCam.z - rmPlane.z);
  assert.ok(eyeDist > 22 && eyeDist < 27, `cockpit eye distance=${eyeDist.toFixed(3)} m must stay in (22, 27) m`);
});

test('Pillar 4 (Golden Eagle): G-load wing flex/vortex, first-person soaring, perch FX & reducedMotion hygiene', async () => {
  const { buildBirdRig, createEnv } = await loadBundledModels();
  const env = createEnv();
  const rig = buildBirdRig(env);
  rig.setVisible(true);

  let eagleTris = 0;
  let drawCalls = 0;
  rig.group.traverse((obj) => {
    if (obj.isMesh && obj.geometry) {
      drawCalls++;
      const pos = obj.geometry.getAttribute('position');
      if (pos) eagleTris += pos.count / 3;
    } else if (obj.isPoints) {
      drawCalls++;
    }
  });
  assert.ok(drawCalls <= 5, `eagle draw calls=${drawCalls} must stay <= 5`);
  assert.ok(eagleTris <= 3500, `eagle unique mesh tris=${eagleTris} must stay <= 3500`);

  const eagleMesh = rig.group.getObjectByName('player-eagle');
  const perchFx = rig.group.getObjectByName('bird-perch-fx');
  assert.ok(eagleMesh && perchFx, 'player-eagle mesh and bird-perch-fx points must exist');
  assert.equal(eagleMesh.material.customProgramCacheKey?.(), 'bird-eagle-pbr-v2');
  assert.equal(perchFx.material.customProgramCacheKey?.(), 'bird-perch-fx-v1');
  assert.equal(perchFx.visible, false, 'bird-perch-fx must stay hidden when idle');

  // Steep stoop dive -> abrupt pull-up produces real G-load > 2.5 G and boosts wingtip vortex
  const bird = createInitialBirdState({ x: 0, y: 600, z: 0 }, 0, -52, flatGround, kansaiBounds, 1);
  bird.speed = 54;
  let peakG = 1;
  let peakWingLoad = 0;
  for (let i = 0; i < 45; i++) {
    stepBirdFlight(bird, { steerX: 0, steerY: 1, boost: false, brake: false, takeoff: false, rollTrigger: 0, speedMult: 1 }, 1 / 60, flatGround, kansaiBounds);
    peakG = Math.max(peakG, bird.gLoad ?? 1);
    peakWingLoad = Math.max(peakWingLoad, bird.wingLoad);
  }
  assert.ok(peakG > 2.5, `pull-up from steep stoop must exceed 2.5G (peakG=${peakG.toFixed(2)})`);
  assert.ok(peakWingLoad > 0.55, `high-G pull-up must visibly flex wings (peakWingLoad=${peakWingLoad.toFixed(2)})`);
  const highGVortex = computeWingtipTrailIntensity({ speed: 46, bankDeg: 0, diveTuck: 0.1, spreadBrake: 0, gLoad: 3.4 });
  const calmVortex = computeWingtipTrailIntensity({ speed: 22, bankDeg: 0, diveTuck: 0, spreadBrake: 0, gLoad: 1.0 });
  assert.equal(calmVortex, 0, 'calm cruise must emit zero wingtip trails');
  assert.ok(highGVortex > 0.5, `high-G pull-up must emit wingtip trails (${highGVortex.toFixed(2)})`);

  // First-person soaring keeps eagle visible while sweeping over crown (> 1.35 m) and hides cleanly once near brow (< 1.25 m)
  bird.cameraMode = 'first-person';
  rig.update(bird, 1 / 60, flatGround, false, { x: bird.x, y: bird.y + 1.1, z: bird.z + 2.4 }, 1);
  assert.equal(eagleMesh.visible, true, 'eagle mesh must stay visible while camera sweeps over crown during entry');
  const cam = createBirdChaseCamera({ x: bird.x, y: bird.y, z: bird.z }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, bird, flatGround);
  for (let i = 0; i < 90; i++) {
    stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  }
  const fpDist = Math.hypot(cam.x - bird.x, cam.y - bird.y, cam.z - bird.z);
  assert.ok(fpDist < 1.25, `first-person eye offset=${fpDist.toFixed(3)} m must sit close to brow`);
  rig.update(bird, 1 / 60, flatGround, false, { x: cam.x, y: cam.y, z: cam.z }, 1);
  assert.equal(eagleMesh.visible, false, 'eagle mesh must hide cleanly in first-person soaring');

  // Mid-transition camera (~4.8 m behind bird at fpBlend=0.62) must still resolve 3D building collisions
  const wallWorld = createBuildingColliderWorld();
  wallWorld.registerPrimitiveSource('test-wall', [
    { kind: 'aabb', minX: bird.x - 6, maxX: bird.x + 6, minZ: bird.z + 2.3, maxZ: bird.z + 7.3, minY: 0, maxY: bird.y + 40 },
  ]);
  const midCam = createBirdChaseCamera(
    { x: bird.x, y: bird.y + 2, z: bird.z + 11.5 },
    { x: 0, y: 0, z: -1 },
    { vx: 0, vy: 0, vz: 0 },
    bird,
    flatGround,
  );
  midCam.fpBlend = 0.62;
  midCam.fpBlendVel = 0;
  midCam.entryOx = midCam.entryOy = midCam.entryOz = 0;
  stepBirdChaseCamera(midCam, bird, 1 / 60, flatGround, false, 0, flatGround, wallWorld);
  const insideWall = Math.abs(midCam.z - (bird.z + 4.8)) < 2.3 && Math.abs(midCam.x - bird.x) < 5.5;
  assert.equal(insideWall, false, `mid-transition camera must not clip inside wall (z=${midCam.z.toFixed(2)}, wallZ=${(bird.z + 4.8).toFixed(2)})`);

  // Switch back to chase -> eagle reappears; justLanded activates bird-perch-fx and fades back to hidden
  bird.cameraMode = 'chase';
  for (let i = 0; i < 90; i++) {
    stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, false);
  }
  bird.justLanded = true;
  rig.update(bird, 1 / 60, flatGround, false, { x: cam.x, y: cam.y, z: cam.z }, 1);
  assert.equal(eagleMesh.visible, true, 'eagle mesh must be visible in chase view');
  assert.equal(perchFx.visible, true, 'justLanded must trigger bird-perch-fx');
  bird.justLanded = false;
  for (let i = 0; i < 90; i++) {
    rig.update(bird, 1 / 60, flatGround, false, { x: cam.x, y: cam.y, z: cam.z }, 1);
  }
  assert.equal(perchFx.visible, false, 'bird-perch-fx must fade out cleanly after burst');

  // Reduced motion suppresses shake/roll/FOV completely
  bird.cameraShake = 1;
  bird.wingbeatImpulse = 1;
  stepBirdChaseCamera(cam, bird, 1 / 60, flatGround, true);
  assert.equal(cam.rollDeg, 0);
  assert.equal(cam.fovOffset, 0);
  assert.equal(cam.shakeAmount ?? 0, 0);

  rig.dispose();
});

test('Pillar 4 (3D Flight Audio): 4-osc airliner invariant, broadband jet bed, dynamic reverser sweep, GPWS/nose & eagle foley', async (t) => {
  // Pure parameter checks: broadband jet bed, dynamic reverser brake filter, gear cavity wind, eagle G-load shear
  const cruise = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.72, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'chase', cloudVeil: 0,
  });
  const gearDown = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 80, engineN1: 0.48, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 1, cameraMode: 'chase', cloudVeil: 0,
  });
  const rolloutRev = computeAirlinerAudioParams({
    active: true, phase: 'rollout', speed: 58, engineN1: 0.78, bankDeg: 0,
    spoilers: 1, reverser: 1, gearDeploy: 1, cameraMode: 'chase', cloudVeil: 0,
  });
  assert.ok(cruise.jetGain > 0.05 && cruise.jetFreq > 200, '787 cruise must drive broadband jet-core noise bed');
  assert.ok(rolloutRev.brakeFreq > 900 && rolloutRev.brakeFreq > gearDown.brakeFreq, 'reverser rollout must sweep brake filter upward');
  assert.ok(gearDown.brakeGain > 0.01, 'in-flight extended gear must add subtle gear-cavity wind rumble');

  const eagle1G = computeEagleAudioParams({
    active: true, phase: 'flying', speed: 45, vy: -8, bankDeg: 10,
    boostBlend: 0.4, diveTuck: 0.5, spreadBrake: 0, thermalLift: 0, cloudVeil: 0, gLoad: 1.0,
  });
  const eagleHighG = computeEagleAudioParams({
    active: true, phase: 'flying', speed: 45, vy: -8, bankDeg: 10,
    boostBlend: 0.4, diveTuck: 0.5, spreadBrake: 0, thermalLift: 0, cloudVeil: 0, gLoad: 3.6,
  });
  assert.ok(eagleHighG.windGain > eagle1G.windGain, 'high G-load must raise aerodynamic shear wind');
  assert.ok(eagleHighG.diveQ < eagle1G.diveQ, 'high G-load must widen dive filter resonance (lower Q)');

  // Runtime controller checks with fake AudioContext
  const fake = makeFakeAudioContext();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: function FakeAudioCtx() { return fake.ctx; } };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  // Must be strict no-ops before unlock()
  audio.playNoseTouchdown(55);
  audio.playGpwsCallout(15);
  assert.equal(fake.oscs.length, 0, 'playNoseTouchdown/playGpwsCallout must not unlock AudioContext implicitly');

  audio.unlock();
  // Wait for deferred click-frame hydration (AudioContext + pink/white noise buffers)
  const deadline = Date.now() + 2000;
  while (fake.buffers.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(fake.buffers.length >= 2, 'deferred audio hydration must synthesize base noise buffers');

  // Activate airliner branch and verify EXACTLY 4 persistent oscillators
  const oscsBeforeAirliner = fake.oscs.length;
  audio.update({
    dt: 0.05, aglM: 80, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0,
    urbanFactor: 0.4, forestFactor: 0, mountainFactor: 0, waterFactor: 0, roadProximity: 0,
    sunAltDeg: 35, clockHour: 13, flying: true, vehicle: 'airliner',
    airliner: {
      phase: 'flying', speed: 72, engineN1: 0.52, bankDeg: 5, spoilers: 0, reverser: 0,
      gearDeploy: 1, cameraMode: 'chase', stallWarning: false, gearWarning: false, cloudVeil: 0,
    },
  });
  assert.equal(fake.oscs.length - oscsBeforeAirliner, 4, 'lazy airliner branch must keep exact 4 persistent oscillators');

  // Fire nose touchdown & GPWS callouts and confirm strict concurrent voice cap (<= MAX_ONE_SHOT_VOICES)
  const oscsBeforeSfx = fake.oscs.length;
  audio.playNoseTouchdown(48);
  audio.playGpwsCallout(15);
  assert.ok(fake.oscs.length > oscsBeforeSfx, 'playNoseTouchdown + playGpwsCallout must synthesize voices when unlocked');
  const oscsBeforeFlood = fake.oscs.length;
  for (let i = 0; i < 30; i++) audio.playGpwsCallout(9);
  const floodCreatedOscs = fake.oscs.length - oscsBeforeFlood;
  assert.ok(
    floodCreatedOscs <= MAX_ONE_SHOT_VOICES * 2,
    `GPWS flood must stay strictly bounded by MAX_ONE_SHOT_VOICES (${MAX_ONE_SHOT_VOICES}), got ${floodCreatedOscs} oscs`,
  );

  // Eagle takeoff 175 ms secondary wingbeat timer cancels cleanly when switching to airliner within < 175 ms
  audio.update({
    dt: 0.05, aglM: 25, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0,
    urbanFactor: 0.2, forestFactor: 0.4, mountainFactor: 0.4, waterFactor: 0, roadProximity: 0,
    sunAltDeg: 35, clockHour: 13, flying: true, vehicle: 'eagle',
    eagle: {
      phase: 'flying', speed: 24, vy: 1, bankDeg: 15, boostBlend: 0, flapPhase: 0.8,
      flapAmp: 0.85, diveTuck: 0, spreadBrake: 0, thermalLift: 0, cloudVeil: 0, gLoad: 1.2,
    },
  });
  audio.playEagleEvent('takeoff');
  // Switch to airliner immediately -> pending eagle secondary wingbeat timer must be cancelled
  audio.update({
    dt: 0.05, aglM: 80, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0,
    urbanFactor: 0.4, forestFactor: 0, mountainFactor: 0, waterFactor: 0, roadProximity: 0,
    sunAltDeg: 35, clockHour: 13, flying: true, vehicle: 'airliner',
    airliner: {
      phase: 'flying', speed: 80, engineN1: 0.55, bankDeg: 0, spoilers: 0, reverser: 0,
      gearDeploy: 0, cameraMode: 'chase', stallWarning: false, gearWarning: false, cloudVeil: 0,
    },
  });
  const oscsAfterSwitch = fake.oscs.length;
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(fake.oscs.length, oscsAfterSwitch, 'cancelled eagle takeoff timer must not fire after switching to airliner');
  audio.playEagleEvent('land');
  audio.setMode('off');
  audio.dispose();
});

test('Pillar 4 (Collimated HGS Math, GLSL Hygiene & Integration): exact camera projection, no reversed smoothstep, and guards', () => {
  // 1. Exact collimated HGS projection at level flight and 30° right bank (camRoll=13.5°, camPitch=-2.6°, flightPath=-3°)
  const levelProj = projectCockpitHgs({
    camYawDeg: 315,
    camPitchDeg: -2.6,
    camRollDeg: 0,
    camFovDeg: 40,
    aircraftYawDeg: 315,
    flightPathDeg: -3.0,
    viewportHeightPx: 900,
    svgHeightPx: 375,
  });
  assert.equal(levelProj.horizonRollDeg, 0);
  assert.ok(levelProj.horizonShiftY < -35 && levelProj.horizonShiftY > -65, `horizonShiftY=${levelProj.horizonShiftY.toFixed(2)}`);
  assert.ok(Math.abs(levelProj.fpvX) < 1e-4, 'wings-level straight flight must center FPV horizontally');
  assert.ok(levelProj.fpvY > 4 && levelProj.fpvY < 12, `3° glide below -2.6° cam pitch puts FPV ~0.4° down (fpvY=${levelProj.fpvY.toFixed(2)})`);

  const bankedProj = projectCockpitHgs({
    camYawDeg: 315,
    camPitchDeg: -2.6,
    camRollDeg: 13.5,
    camFovDeg: 40,
    aircraftYawDeg: 315,
    flightPathDeg: -3.0,
    viewportHeightPx: 900,
    svgHeightPx: 375,
  });
  assert.equal(bankedProj.horizonRollDeg, -13.5, 'horizon roll must match actual camera roll exactly');
  assert.ok(bankedProj.fpvX > 1.0, `banked right descent must couple FPV laterally onto rotated glideslope (fpvX=${bankedProj.fpvX.toFixed(2)})`);

  // Inverted 165° roll in manual cockpit mode rotates HGS horizon past ±75° without clamping
  const invertedProj = projectCockpitHgs({
    camYawDeg: 315,
    camPitchDeg: -2.6,
    camRollDeg: 165,
    camFovDeg: 40,
    aircraftYawDeg: 315,
    flightPathDeg: -3.0,
    viewportHeightPx: 900,
    svgHeightPx: 375,
  });
  assert.equal(invertedProj.horizonRollDeg, -165, 'inverted cockpit roll must rotate collimated HGS horizon full 360°');

  // 2. Zero reversed numeric smoothstep(hi, lo, ...) in Pillar 4 shaders (undefined in GLSL ES spec)
  for (const rel of ['../src/scripts/hero/airliner-model.ts', '../src/scripts/hero/bird-model.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const re = /smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const e0 = Number(m[1]);
      const e1 = Number(m[2]);
      assert.ok(e0 < e1, `reversed GLSL smoothstep(${e0}, ${e1}, ...) in ${rel}`);
    }
  }

  // 3. UI & scene.ts contracts
  const astroSrc = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  const homeSrc = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  const hudViewSrc = readFileSync(new URL('../src/scripts/hero/flight-hud-viewfinder.ts', import.meta.url), 'utf8');
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');

  assert.match(astroSrc, /data-flight-pfd/, 'KyotoHero.astro must define collimated HGS/PFD overlay');
  assert.match(astroSrc, /data-pfd-rung="-3"/, 'KyotoHero.astro must define individually positioned pitch rungs');
  assert.match(astroSrc, /flight-dot-track--vertical/, 'G/S gauge must use true vertical glideslope track');
  assert.match(astroSrc, /--flight-approach-top/, 'KyotoHero.astro must position flight-approach-hud via dynamic --flight-approach-top');
  assert.match(astroSrc, /--flight-pfd-mobile-top/, 'KyotoHero.astro must position mobile PFD via --flight-pfd-mobile-top');
  assert.match(homeSrc, /--flight-approach-top/, 'home.ts must dynamically update --flight-approach-top to avoid UI overlaps');
  assert.match(homeSrc, /projectCockpitHgs\(/, 'home.ts must project HGS horizon & FPV from real camera pose');
  assert.match(homeSrc, /GEAR TR/, 'home.ts must distinguish in-transit gear from locked-down GEAR DN');
  assert.match(homeSrc + '\n' + hudViewSrc, /TDZ|接地位置/, 'landing scorecard must display touchdown zone distance');
  assert.match(homeSrc, /toggleFlightCamera/, 'home.ts camera toggle button must invoke toggleFlightCamera');

  assert.match(sceneSrc, /airlinerRigReady/, 'scene.ts ensureAirliner must guard concurrent calls until warmup completes');
  assert.match(sceneSrc, /toggleFlightCamera\(\)/, 'scene.ts must expose unified toggleFlightCamera()');
  assert.match(sceneSrc, /playNoseTouchdown\(/, 'scene.ts must fire playNoseTouchdown on nose gear derotation');
  assert.match(sceneSrc, /playGpwsCallout\(/, 'scene.ts must fire playGpwsCallout on radio-altimeter descent');
  assert.match(sceneSrc, /audioEagleArg\.gLoad\s*=/, 'scene.ts must pass eagle gLoad into heroAudio.update');
  assert.match(sceneSrc, /audioAirlinerArg\.gearDeploy\s*=/, 'scene.ts must pass airliner gearDeploy into heroAudio.update');
  assert.match(sceneSrc, /birdRig\?\.dispose\(\)/, 'scene.ts onPageHide must dispose birdRig');
  assert.match(sceneSrc, /airlinerRig\?\.dispose\(\)/, 'scene.ts onPageHide must dispose airlinerRig');
  assert.match(sceneSrc, /airlinerChase\.upX/, 'scene.ts must apply gimbal-lock-free 3D up vector from airlinerChase');
  assert.match(sceneSrc, /maxPatches:\s*4/, 'scene.ts Itami approach must preload surrounding regional ground patches');
  const regGroundSrc = readFileSync(new URL('../src/scripts/hero/regional-ground.ts', import.meta.url), 'utf8');
  assert.match(regGroundSrc, /regional-ground-v1/, 'regional-ground.ts must share compiled shader program across warmup & patches');
  assert.match(regGroundSrc, /primaryTargets/, 'regional-ground.ts preloadArea must mount dist===0 covering patch first');
});

test('Pillar 4 (360° Vertical Pitch Loops & Gimbal-Lock-Free Camera when Assist OFF)', () => {
  // Inside vertical loop (pulling up steerY=+1 with Assist OFF) must climb past +90°, fly inverted over the top, and complete 360° smoothly
  const loopPlane = createAirlinerCruiseState({ x: 0, y: 1800, z: 0 }, 0, 0, flatGround, kansaiBounds, false);
  loopPlane.speed = 155;
  loopPlane.throttle = 0.88;
  loopPlane.engineN1 = 0.88;
  const loopCam = createAirlinerChaseCamera(
    { x: loopPlane.x, y: loopPlane.y + 14, z: loopPlane.z + 68 },
    { x: 0, y: 0, z: -1 },
    { vx: 0, vy: 0, vz: -155 },
    loopPlane,
    flatGround,
    true,
  );

  let reachedVerticalClimb = false;
  let reachedInvertedTop = false;
  let reachedVerticalDive = false;
  let completedUprightReturn = false;
  let prevUp = { x: 0, y: 1, z: 0 };
  let maxUpStepDotDrop = 1;

  for (let i = 0; i < 480; i++) {
    stepAirlinerFlight(loopPlane, { steerX: 0, steerY: 1, assist: false }, 1 / 60, flatGround, flatGround, kansaiBounds);
    stepAirlinerChaseCamera(loopCam, loopPlane, 1 / 60, flatGround, false);
    assert.ok(Array.isArray(loopPlane.quat) && loopPlane.quat.length === 4, 'looping airliner must maintain unit quaternion');
    assert.ok(loopPlane.quat.every((n) => Number.isFinite(n)), 'quaternion components must stay finite through ±90° pitch');
    const basis = airlinerBasisFromQuat(loopPlane.quat);
    if (basis.forward.y > 0.92) reachedVerticalClimb = true;
    if (reachedVerticalClimb && basis.up.y < -0.82) reachedInvertedTop = true;
    if (reachedInvertedTop && basis.forward.y < -0.92) reachedVerticalDive = true;
    if (reachedVerticalDive && basis.up.y > 0.82 && Math.abs(basis.forward.y) < 0.35) {
      completedUprightReturn = true;
      break;
    }
    assert.ok(
      Number.isFinite(loopCam.upX) && Number.isFinite(loopCam.upY) && Number.isFinite(loopCam.upZ),
      'free-flight chase camera must publish finite 3D up vector',
    );
    const curUp = { x: loopCam.upX, y: loopCam.upY, z: loopCam.upZ };
    const stepDot = prevUp.x * curUp.x + prevUp.y * curUp.y + prevUp.z * curUp.z;
    if (i > 1) maxUpStepDotDrop = Math.min(maxUpStepDotDrop, stepDot);
    prevUp = curUp;
  }

  assert.equal(reachedVerticalClimb, true, 'Assist OFF pull-up must climb smoothly through +90° vertical');
  assert.equal(reachedInvertedTop, true, 'Assist OFF vertical loop must invert smoothly over the top (up.y < -0.82)');
  assert.equal(reachedVerticalDive, true, 'Assist OFF vertical loop must pull cleanly down through -90° dive');
  assert.equal(completedUprightReturn, true, 'Assist OFF vertical loop must complete a full 360° return to upright');
  assert.ok(maxUpStepDotDrop > 0.92, `chase camera up vector must never flip during 360° loop (min step dot=${maxUpStepDotDrop.toFixed(3)})`);

  // Outside vertical dive-loop (pushing nose down steerY=-1 with Assist OFF) must dive past -90° into inverted
  const outsidePlane = createAirlinerCruiseState({ x: 0, y: 2600, z: 0 }, 0, 0, flatGround, kansaiBounds, false);
  outsidePlane.speed = 155;
  outsidePlane.throttle = 0.85;
  outsidePlane.engineN1 = 0.85;
  let reachedOutsideDive = false;
  let reachedOutsideInverted = false;
  for (let i = 0; i < 300; i++) {
    stepAirlinerFlight(outsidePlane, { steerX: 0, steerY: -1, assist: false }, 1 / 60, flatGround, flatGround, kansaiBounds);
    const basis = airlinerBasisFromQuat(outsidePlane.quat);
    if (basis.forward.y < -0.92) reachedOutsideDive = true;
    if (reachedOutsideDive && basis.up.y < -0.75) {
      reachedOutsideInverted = true;
      break;
    }
  }
  assert.equal(reachedOutsideDive, true, 'Assist OFF nose-down push must dive smoothly through -90°');
  assert.equal(reachedOutsideInverted, true, 'Assist OFF outside loop must invert smoothly past -90°');

  // Re-enabling Assist while inverted at top of loop recovers upright smoothly within FBW limits
  for (let i = 0; i < 240; i++) {
    stepAirlinerFlight(outsidePlane, { steerX: 0, steerY: 0, assist: true }, 1 / 60, flatGround, flatGround, kansaiBounds);
  }
  const recoveredBasis = airlinerBasisFromQuat(outsidePlane.quat);
  assert.ok(recoveredBasis.up.y > 0.92, `re-enabling Assist must recover upright (up.y=${recoveredBasis.up.y.toFixed(3)})`);
  assert.ok(Math.abs(outsidePlane.bankDeg) <= 35.1 && outsidePlane.pitchDeg >= -18.5 && outsidePlane.pitchDeg <= 22.5);
});

test('Pillar 4 (Streaming GPU Upload Hygiene): uploadPhoto & uploadObjectTextures skip already-uploaded shared textures', async () => {
  const initCalls = [];
  const fakeRenderer = {
    initTexture(tex) {
      initCalls.push(tex);
    },
    copyTextureToTexture() {},
    properties: { get: () => undefined },
  };
  const sharedEnvTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const patchTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);

  await uploadPhoto(fakeRenderer, sharedEnvTex, () => true);
  assert.equal(initCalls.length, 1);
  assert.equal(isTextureAlreadyUploaded(fakeRenderer, sharedEnvTex), true);

  // Calling uploadPhoto again at the same texture version must be an immediate 0-op
  await uploadPhoto(fakeRenderer, sharedEnvTex, () => true);
  assert.equal(initCalls.length, 1, 'already-uploaded texture at same version must not re-upload');

  // Streaming a regional mesh referencing both sharedEnvTex (already uploaded) and patchTex (new) must only upload patchTex
  const mat = new THREE.ShaderMaterial({
    uniforms: { uEnvTex: { value: sharedEnvTex }, uPatchTex: { value: patchTex } },
  });
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
  await uploadObjectTextures(fakeRenderer, mesh, () => true);
  assert.equal(initCalls.length, 2, 'uploadObjectTextures must skip already-uploaded env texture and only upload new patchTex');
  assert.equal(initCalls[1], patchTex);

  // Re-running uploadObjectTextures on another tile sharing both textures must upload 0 textures immediately
  await uploadObjectTextures(fakeRenderer, mesh, () => true);
  assert.equal(initCalls.length, 2, 'second tile with already-uploaded textures must perform 0 uploads');

  // Incrementing version (needsUpdate = true) invalidates cache and uploads cleanly once more
  sharedEnvTex.needsUpdate = true;
  assert.equal(isTextureAlreadyUploaded(fakeRenderer, sharedEnvTex), false);
  await uploadPhoto(fakeRenderer, sharedEnvTex, () => true);
  assert.equal(initCalls.length, 3, 'mutated texture with incremented version must re-upload once');

  // Disposing texture clears cache entry cleanly
  patchTex.dispose();
  assert.equal(isTextureAlreadyUploaded(fakeRenderer, patchTex), false);
  // clearUploadedTextures resets renderer cache cleanly on WebGL context loss
  clearUploadedTextures(fakeRenderer);
  assert.equal(isTextureAlreadyUploaded(fakeRenderer, sharedEnvTex), false);
  mat.dispose();
  mesh.geometry.dispose();
  sharedEnvTex.dispose();
});

test('Pillar 4 (Mobile GPU VRAM Ceilings & Context-Loss Recovery): clamps mobile budgets & breaks reload loops', () => {
  const tier2Eff = effectBudgetForTier(2);
  const tier2Reg = regionalBudgetForTier(2);
  const tier2Nw = nationwideBudgetForTier(2);

  // Desktop stays untouched
  assert.equal(clampEffectsForMobile(tier2Eff, false, 'auto'), tier2Eff);
  assert.equal(clampBudgetForMobile(tier2Reg, false, 'auto'), tier2Reg);
  assert.equal(clampNationwideBudgetForMobile(tier2Nw, false, 'auto'), tier2Nw);

  // Mobile (coarse) clamps MSAA, water reflection, shadow/roadField RTs, render pixels, and patch radii
  const mobEff = clampEffectsForMobile(tier2Eff, true, 'auto');
  assert.equal(mobEff.msaaSamples, 0);
  assert.equal(mobEff.waterReflection, false);
  assert.ok(mobEff.shadowSize <= 1024);
  assert.ok(mobEff.roadFieldSize <= 1024);
  assert.ok(mobEff.maxRenderPixels <= 1_350_000);
  assert.ok(mobEff.cloudHistoryMaxPixels <= 380_000);

  const mobReg = clampBudgetForMobile(tier2Reg, true, 'auto');
  assert.ok(mobReg.groundUnload <= 54000, `mobile groundUnload must stay bounded (got ${mobReg.groundUnload})`);
  assert.ok(mobReg.groundLoad < mobReg.groundUnload);
  assert.ok(mobReg.photoRadius <= 2);

  const mobNw = clampNationwideBudgetForMobile(tier2Nw, true, 'auto');
  assert.ok(mobNw.maxTerrainTiles <= 44);
  assert.ok(mobNw.maxCityTiles <= 16);
  assert.equal(mobNw.maxUploadsPerFrame, 1);

  // Explicit Ultra preset on mobile honors power-user opt-in
  assert.equal(clampEffectsForMobile(effectBudgetForTier(4), true, 'ultra').msaaSamples, 4);

  // Context-loss reload circuit breaker: allows first reload, blocks rapid loop, re-allows after cooldown
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  const t0 = 1_700_000_000_000;
  assert.equal(shouldReloadAfterContextLoss(storage, t0), true);
  assert.equal(shouldReloadAfterContextLoss(storage, t0 + 10_000), false, 'rapid context-loss reload loop must be blocked');
  assert.equal(
    shouldReloadAfterContextLoss(storage, t0 + CONTEXT_LOST_RELOAD_COOLDOWN_MS + 1000),
    true,
    'reload allowed again after cooldown window elapses',
  );

  // Integration source guards in scene.ts
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /shouldReloadAfterContextLoss/);
  assert.match(sceneSrc, /clearUploadedTextures\(renderer\)/);
  assert.match(sceneSrc, /setMobileSafeMode/);
  const switchStart = sceneSrc.indexOf('async setFlightVehicle(nextVehicle)');
  const switchEnd = sceneSrc.indexOf('async startAirportApproach(', switchStart);
  assert.ok(switchStart > 0 && switchEnd > switchStart);
  const switchBody = sceneSrc.slice(switchStart, switchEnd);
  assert.doesNotMatch(switchBody, /ensureNationwide\(/, 'setFlightVehicle must not eagerly spawn nationwide bundle inside Kyoto');
});

test('Pillar 4 (Realistic GEnx-1B & Flight Audio Model): sub-bass exhaust dominance, G-load buffet, no arcade fifth/jingle', () => {
  const levelCruise = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 155, engineN1: 0.78, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'chase', cloudVeil: 0, gLoad: 1.0,
  });
  const highGPull = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 155, engineN1: 0.78, bankDeg: 35,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'chase', cloudVeil: 0, gLoad: 2.6,
  });
  const negGPush = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 175, engineN1: 1.0, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'chase', cloudVeil: 0, gLoad: -1.7,
  });
  const slowApproach = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 70, engineN1: 0.42, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'chase', cloudVeil: 0, gLoad: 1.0,
  });

  // Dominant broadband sub-bass turbofan exhaust wash outweighs tonal fan buzzsaw
  assert.ok(levelCruise.subJetGain > levelCruise.humGain * 2.0, 'broadband sub-bass exhaust must dominate tonal buzzsaw');
  assert.ok(levelCruise.subJetFreq >= 80 && levelCruise.subJetFreq <= 210);
  // High-speed windshield hiss scales strongly with speed
  assert.ok(levelCruise.hissGain > slowApproach.hissGain * 3.0);
  // High-G pull-up and negative-G pushover drive authentic aerodynamic wing buffet & shudder
  assert.ok(highGPull.airGain > levelCruise.airGain, 'positive high-G must increase aerodynamic buffet');
  assert.ok(highGPull.brakeGain > levelCruise.brakeGain, 'positive high-G must add structural buffet shudder');
  assert.ok(highGPull.airFreq < levelCruise.airFreq, 'high-G buffet must deepen airflow tone');
  assert.ok(negGPush.airGain > levelCruise.airGain && negGPush.brakeGain > 0.02);
  // Realistic high-bypass turbine whine sits in 1.2..2.6 kHz range at cruise/takeoff
  assert.ok(levelCruise.whineFreq > 1500 && levelCruise.whineGain <= 0.020);

  // Source guards: no musical fifth arcade chord or C-major-9th victory jingle on landing
  const audioSrc = readFileSync(new URL('../src/scripts/hero/hero-audio.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(audioSrc, /humFreq \* 1\.5/, 'must not synthesize arcade musical-fifth chord on GEnx engines');
  assert.doesNotMatch(audioSrc, /987\.77,\s*1174\.66/, 'must not play 5-note victory arpeggio on touchdown');
  assert.match(audioSrc, /planeHumOscA\.type\s*=\s*'sawtooth'/);
  assert.match(audioSrc, /planeSubJetFilterB/);
});
