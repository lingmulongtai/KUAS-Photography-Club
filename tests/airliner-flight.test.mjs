import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import {
  AIRLINER_APPROACH_SPEED,
  AIRLINER_GEAR_HEIGHT,
  AIRLINER_MIN_CLEARANCE,
  AIRLINER_STALL_CLEAN,
  AIRLINER_STALL_FLAPS15,
  AIRLINER_STALL_FLAPS30,
  airlinerStallSpeed,
  beginAirlinerTakeoff,
  classifyTouchdown,
  computePapiLights,
  createAirlinerChaseCamera,
  createAirlinerCruiseState,
  createItamiApproachState,
  evaluateRunwayGuidance,
  findBestRunwayGuidance,
  getRunwayFrame,
  mpsToKnots,
  stepAirlinerChaseCamera,
  stepAirlinerFlight,
} from '../src/scripts/hero/airliner-flight.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';

const itamiGround = () => 12;
const kansaiBounds = [-65000, -30000, 35000, 75000];

test('Itami 32L and 32R approach frames match surveyed northwest runway headings and lengths', () => {
  const r32L = getRunwayFrame('itm-32L');
  const r32R = getRunwayFrame('itm-32R');
  assert.equal(r32L.airportId, 'itami');
  assert.equal(r32L.label, 'ITM 32L');
  assert.ok(r32L.length > 2950 && r32L.length < 3300, `32L length=${r32L.length}`);
  assert.ok(r32L.headingDeg > 312 && r32L.headingDeg < 318, `32L heading=${r32L.headingDeg}`);
  assert.ok(r32R.length > 1800 && r32R.length < 2350, `32R length=${r32R.length}`);
  assert.ok(r32R.headingDeg > 312 && r32R.headingDeg < 318, `32R heading=${r32R.headingDeg}`);
});

test('ICAO PAPI light pattern transitions accurately across all five glideslope bands', () => {
  // Left-to-right from pilot seat: outer-most (2.50°) -> inner-most (3.50°), true = white, false = red
  assert.deepEqual(computePapiLights(3.8), [true, true, true, true]);    // Too high: W W W W
  assert.deepEqual(computePapiLights(3.3), [true, true, true, false]);   // Slightly high: W W W R
  assert.deepEqual(computePapiLights(3.0), [true, true, false, false]);  // On 3.0° glideslope: W W R R
  assert.deepEqual(computePapiLights(2.7), [true, false, false, false]); // Slightly low: W R R R
  assert.deepEqual(computePapiLights(2.2), [false, false, false, false]); // Too low: R R R R
});

test('flaps lower stall speed and low airspeed triggers stall warning and nose-drop recovery', () => {
  assert.equal(airlinerStallSpeed(0), AIRLINER_STALL_CLEAN);
  assert.equal(airlinerStallSpeed(0.5), AIRLINER_STALL_FLAPS15);
  assert.equal(airlinerStallSpeed(1), AIRLINER_STALL_FLAPS30);
  assert.ok(AIRLINER_STALL_CLEAN > AIRLINER_STALL_FLAPS15 && AIRLINER_STALL_FLAPS15 > AIRLINER_STALL_FLAPS30);

  const plane = createAirlinerCruiseState({ x: 0, y: 600, z: 0 }, 0, 0, itamiGround, kansaiBounds, false);
  plane.speed = AIRLINER_STALL_CLEAN - 6;
  plane.throttle = 0;
  plane.engineN1 = 0.2;
  plane.pitchDeg = 12;

  for (let i = 0; i < 60; i++) {
    stepAirlinerFlight(plane, { steerX: 0, steerY: 0 }, 1 / 60, itamiGround, itamiGround, kansaiBounds);
  }
  assert.equal(plane.stallWarning, true, 'expected stall warning below 1.12 × Vs');
  assert.ok(plane.pitchDeg < 10, `expected stall pitch-down recovery, got pitch=${plane.pitchDeg}`);
});

test('createItamiApproachState places the 787 stabilized on 3.0 deg final for Itami 32L', () => {
  const plane = createItamiApproachState(itamiGround, 'itm-32L', 3500, true);
  const g = evaluateRunwayGuidance(plane, getRunwayFrame('itm-32L'), itamiGround);

  assert.equal(plane.phase, 'flying');
  assert.equal(plane.gearDown, true);
  assert.equal(plane.flaps, 30);
  assert.ok(Math.abs(plane.speed - AIRLINER_APPROACH_SPEED) < 0.5);
  assert.ok(Math.abs(mpsToKnots(plane.speed) - 140) < 3);
  assert.equal(g.inApproachCone, true);
  assert.ok(Math.abs(g.localizerDots) < 0.05, `expected on centerline, loc=${g.localizerDots}`);
  assert.ok(Math.abs(g.glideSlopeDots) < 0.35, `expected on 3.0 deg glideslope, gs=${g.glideSlopeDots}`);
  assert.deepEqual(g.papiWhiteLeftToRight, [true, true, false, false]);
});

test('assisted Itami 32L approach flies down glideslope, touches down cleanly, brakes to stop, and takes off again', () => {
  const plane = createItamiApproachState(itamiGround, 'itm-32L', 1800, true);
  const cam = createAirlinerChaseCamera(
    { x: plane.x, y: plane.y, z: plane.z },
    { x: plane.vx, y: plane.vy, z: plane.vz },
    { vx: plane.vx, vy: plane.vy, vz: plane.vz },
    plane,
    itamiGround,
    true,
  );

  let touched = false;
  let sawRollout = false;
  let maxCamJump = 0;

  for (let i = 0; i < 4200; i++) {
    const prevX = cam.x, prevY = cam.y, prevZ = cam.z;
    const brake = plane.phase === 'rollout';
    stepAirlinerFlight(
      plane,
      { steerX: 0, steerY: 0, brake, assist: true },
      1 / 60,
      itamiGround,
      itamiGround,
      kansaiBounds,
    );
    stepAirlinerChaseCamera(cam, plane, 1 / 60, itamiGround, false);
    if (i > 5) {
      const distMoved = Math.hypot(cam.x - prevX, cam.y - prevY, cam.z - prevZ);
      maxCamJump = Math.max(maxCamJump, distMoved);
    }
    if (plane.justTouchedDown) touched = true;
    if (plane.phase === 'rollout') sawRollout = true;
    if (plane.phase === 'stopped') break;
  }

  assert.ok(touched, 'expected touchdown event on Itami 32L');
  assert.ok(sawRollout, 'expected rollout phase after touchdown');
  assert.equal(plane.phase, 'stopped', `expected full stop on runway, got ${plane.phase}`);
  assert.ok(plane.touchdown, 'expected touchdown scorecard');
  assert.ok(
    plane.touchdown.grade === 'butter' || plane.touchdown.grade === 'good',
    `expected smooth assisted touchdown, got ${plane.touchdown.grade} (${plane.touchdown.sinkMps.toFixed(2)} m/s)`,
  );
  assert.ok(plane.touchdown.centerlineErrM < 12, `expected centerline error < 12 m, got ${plane.touchdown.centerlineErrM}`);
  assert.ok(plane.runwayRemainingM > 200, `expected stop with runway remaining, left=${plane.runwayRemainingM}`);
  assert.ok(maxCamJump < 5.0, `expected smooth chase camera without jumps, maxStep=${maxCamJump.toFixed(2)} m`);

  // Take off again from Itami 32L
  beginAirlinerTakeoff(plane, itamiGround);
  assert.equal(plane.phase, 'takeoff');
  for (let i = 0; i < 2400; i++) {
    const pullUp = plane.speed >= 70 ? 0.8 : 0;
    stepAirlinerFlight(
      plane,
      { steerX: 0, steerY: pullUp, throttleUp: true, assist: true },
      1 / 60,
      itamiGround,
      itamiGround,
      kansaiBounds,
    );
    if (plane.phase === 'flying' && plane.wheelAgl > 60) break;
  }
  assert.equal(plane.phase, 'flying', `expected liftoff to flying, got ${plane.phase}`);
  assert.ok(plane.wheelAgl > 50, `expected climb after takeoff, wheelAgl=${plane.wheelAgl}`);
});

test('touchdown classifier separates butter, good, hard, and gear-up landings', () => {
  assert.equal(classifyTouchdown(0.9, 4, 340, 'ITM 32L', true).grade, 'butter');
  assert.equal(classifyTouchdown(2.1, 8, 360, 'ITM 32L', true).grade, 'good');
  assert.equal(classifyTouchdown(3.6, 10, 400, 'ITM 32L', true).grade, 'hard');
  assert.equal(classifyTouchdown(1.0, 2, 340, 'ITM 32L', false).grade, 'rough');
});

test('gear-up approach warns and refuses to clip through runway; off-runway stays above terrain', () => {
  const r32L = getRunwayFrame('itm-32L');
  const plane = createItamiApproachState(itamiGround, 'itm-32L', 450, false);
  plane.gearDown = false;
  plane.gearDeploy = 0;

  let sawGearWarn = false;
  for (let i = 0; i < 600; i++) {
    stepAirlinerFlight(plane, { steerX: 0, steerY: -0.35, assist: false }, 1 / 60, itamiGround, itamiGround, kansaiBounds);
    if (plane.gearWarning) sawGearWarn = true;
    const minY = itamiGround() + r32L.deckOffset + AIRLINER_GEAR_HEIGHT - 0.1;
    assert.ok(plane.y >= minY, `airliner clipped below runway deck: y=${plane.y} vs min=${minY}`);
  }
  assert.ok(sawGearWarn, 'expected gearWarning when low on final with gear up');

  // Off-runway dive never clips terrain/buildings
  const cruise = createAirlinerCruiseState({ x: 0, y: 120, z: 0 }, 0, 0, () => 80, kansaiBounds, false);
  for (let i = 0; i < 240; i++) {
    stepAirlinerFlight(cruise, { steerX: 0, steerY: -1, assist: false }, 1 / 60, () => 80, () => 80, kansaiBounds);
    assert.ok(cruise.y >= 80 + AIRLINER_MIN_CLEARANCE - 1e-4, `airliner clipped terrain: y=${cruise.y}`);
  }
});

test('cockpit camera sits cleanly ahead of fuselage above ground and finds guidance smoothly', () => {
  const plane = createItamiApproachState(itamiGround, 'itm-32L', 2000, false, 'cockpit');
  const cam = createAirlinerChaseCamera(
    { x: plane.x, y: plane.y, z: plane.z },
    { x: plane.vx, y: plane.vy, z: plane.vz },
    { vx: 0, vy: 0, vz: 0 },
    plane,
    itamiGround,
    true,
  );
  stepAirlinerChaseCamera(cam, plane, 1 / 60, itamiGround, false);
  const distFromCenter = Math.hypot(cam.x - plane.x, cam.y - plane.y, cam.z - plane.z);
  assert.ok(distFromCenter > 22 && distFromCenter < 27, `cockpit eye distance=${distFromCenter.toFixed(1)}`);
  const g = findBestRunwayGuidance(plane, itamiGround, null);
  assert.equal(g?.runway.runwayId, 'itm-32L');
});

test('eagle and airliner models are strictly lazy-loaded, precompiled via prepare(), and stay within triangle budgets', async () => {
  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\}\s+from\s+['"]\.\/bird-model['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\}\s+from\s+['"]\.\/airliner-model['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\}\s+from\s+['"]\.\/airliner-flight['"]/);
  assert.match(sceneSrc, /import\(['"]\.\/bird-model['"]\)/);
  assert.match(sceneSrc, /import\(['"]\.\/airliner-model['"]\)/);
  assert.match(sceneSrc, /await prepareWithPriority\(rig\.group,\s*'high'\);\s*if \(airlinerRig === rig && !rig\.group\.parent\) scene\.add\(rig\.group\)/);
  assert.match(sceneSrc, /regional\.preloadArea\(/);
  assert.match(sceneSrc, /city\.preloadArea\(/);
  assert.match(sceneSrc, /if \(!airlinerLoadingItami\)/);

  const bundled = await build({
    stdin: {
      contents: `
        export { buildGoldenEagleGeometry, buildBirdRig } from './src/scripts/hero/bird-model.ts';
        export { buildPlayerAirlinerRig } from './src/scripts/hero/airliner-model.ts';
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

  const eagleGeo = mod.exports.buildGoldenEagleGeometry();
  const eagleTris = eagleGeo.getAttribute('position').count / 3;
  assert.ok(eagleTris >= 1200 && eagleTris <= 6000, `expected eagle tris in [1200, 6000], got ${eagleTris}`);

  const airlinerRig = mod.exports.buildPlayerAirlinerRig(env);
  let airlinerTris = 0;
  airlinerRig.group.traverse((o) => {
    if (o.isMesh && o.geometry?.getAttribute('position')) {
      airlinerTris += o.geometry.getAttribute('position').count / 3;
    }
  });
  assert.ok(airlinerTris >= 2000 && airlinerTris <= 20000, `expected airliner tris in [2000, 20000], got ${airlinerTris}`);
});

test('manual steep descent, slightly off-center approach, and parallel 32R approach land cleanly without bouncing up', () => {
  const r32L = getRunwayFrame('itm-32L');
  const r32R = getRunwayFrame('itm-32R');

  // 1. Steep manual descent onto Itami 32L with gear down must land into rollout (never bounce back up)
  const steep = createItamiApproachState(itamiGround, 'itm-32L', 900, false);
  let steepTouched = false;
  let steepMaxVyAfterLow = -Infinity;
  for (let i = 0; i < 1800; i++) {
    stepAirlinerFlight(
      steep,
      { steerX: 0, steerY: -0.45, brake: steep.phase === 'rollout', assist: false },
      1 / 60,
      itamiGround,
      itamiGround,
      kansaiBounds,
    );
    if (steep.phase === 'flying' && steep.wheelAgl < 20) {
      steepMaxVyAfterLow = Math.max(steepMaxVyAfterLow, steep.vy);
    }
    if (steep.justTouchedDown) steepTouched = true;
    if (steep.phase === 'stopped') break;
  }
  assert.ok(steepTouched, 'expected steep manual descent with gear down to touch down cleanly');
  assert.equal(steep.phase, 'stopped', `expected steep landing to roll out to stop, got ${steep.phase}`);
  assert.ok(steepMaxVyAfterLow <= 1.0, `expected no upward bounce before touchdown, maxVy=${steepMaxVyAfterLow}`);

  // 2. Slightly off-center (55 m lateral offset) onto 32L shoulder still lands instead of hitting a +24 m floor bounce
  const offset = createItamiApproachState(itamiGround, 'itm-32L', 700, false);
  offset.x += r32L.rx * 55;
  offset.z += r32L.rz * 55;
  let offsetTouched = false;
  for (let i = 0; i < 1800; i++) {
    stepAirlinerFlight(
      offset,
      { steerX: 0, steerY: -0.15, brake: offset.phase === 'rollout', assist: false },
      1 / 60,
      () => 28, // simulate nearby buildings outside runway edge
      itamiGround,
      kansaiBounds,
    );
    if (offset.justTouchedDown) offsetTouched = true;
    if (offset.phase === 'stopped') break;
  }
  assert.ok(offsetTouched, 'expected slightly off-center Itami approach to land cleanly');
  assert.equal(offset.phase, 'stopped', `expected off-center landing to stop, got ${offset.phase}`);

  // 3. Approaching parallel runway 32R while activeRunwayId started as 32L switches to 32R and lands cleanly
  const on32R = createItamiApproachState(itamiGround, 'itm-32R', 500, false);
  on32R.activeRunwayId = 'itm-32L';
  let touched32R = false;
  for (let i = 0; i < 1800; i++) {
    stepAirlinerFlight(
      on32R,
      { steerX: 0, steerY: -0.12, brake: on32R.phase === 'rollout', assist: false },
      1 / 60,
      itamiGround,
      itamiGround,
      kansaiBounds,
    );
    if (on32R.justTouchedDown) touched32R = true;
    if (on32R.phase === 'stopped') break;
  }
  assert.ok(touched32R, 'expected landing on parallel 32R even when activeRunwayId started on 32L');
  assert.equal(on32R.activeRunwayId, r32R.runwayId);
  assert.equal(on32R.phase, 'stopped');

  // 4. Assisted flare stays strictly descending (no upward float/climb over the runway)
  const assisted = createItamiApproachState(itamiGround, 'itm-32L', 1400, true);
  let maxFlareVy = -Infinity;
  for (let i = 0; i < 2400; i++) {
    stepAirlinerFlight(assisted, { steerX: 0, steerY: 0, assist: true }, 1 / 60, itamiGround, itamiGround, kansaiBounds);
    if (assisted.phase === 'flying' && assisted.wheelAgl < 16) {
      maxFlareVy = Math.max(maxFlareVy, assisted.vy);
    }
    if (assisted.phase === 'rollout') break;
  }
  assert.equal(assisted.phase, 'rollout', 'expected assisted approach to touch down smoothly');
  assert.ok(maxFlareVy <= 0.05, `expected assisted flare not to climb back up, maxFlareVy=${maxFlareVy.toFixed(2)}`);
});

test('airliner deflects cleanly around tall 3D skyscrapers without clipping fuselage or chase camera', () => {
  const world = createBuildingColliderWorld();
  const ground = () => 12;
  // 300 m supertall tower at z in [-600, -520], x in [-40, 40] (top 312 m)
  world.registerPrimitiveSource('supertall', [
    { kind: 'aabb', minX: -40, maxX: 40, minZ: -600, maxZ: -520, minY: 10, maxY: 312 },
  ]);

  const plane = createAirlinerCruiseState({ x: 0, y: 180, z: -260 }, 0, 0, ground, kansaiBounds, false);
  plane.x = 0; plane.y = 180; plane.z = -300;
  const cam = createAirlinerChaseCamera({ x: 0, y: 194, z: -232 }, { x: 0, y: 0, z: -1 }, { vx: 0, vy: 0, vz: 0 }, plane, ground, true);

  let sawBump = false;
  for (let i = 0; i < 240; i++) {
    stepAirlinerFlight(plane, { steerX: 0, steerY: 0, assist: false }, 1 / 60, ground, ground, kansaiBounds, world);
    stepAirlinerChaseCamera(cam, plane, 1 / 60, ground, false, ground, world);
    if ((plane.collisionBump ?? 0) > 0.1) sawBump = true;
    const inside =
      plane.x > -34 && plane.x < 34 &&
      plane.z > -594 && plane.z < -526 &&
      plane.y < 308;
    assert.equal(inside, false, `airliner clipped inside supertall at (${plane.x.toFixed(1)}, ${plane.y.toFixed(1)}, ${plane.z.toFixed(1)})`);
    const camInside =
      cam.x > -38.5 && cam.x < 38.5 &&
      cam.z > -598.5 && cam.z < -521.5 &&
      cam.y < 310.5;
    assert.equal(camInside, false, `airliner chase camera clipped inside supertall`);
  }
  assert.ok(sawBump, 'expected airliner collisionBump on skyscraper deflection');
});
