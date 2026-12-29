import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

import {
  AIRPORT_RUNWAYS,
  parseRunwayDesignators,
} from '../src/scripts/hero/airports-data.ts';
import {
  createItamiApproachState,
  evaluateAirlinerWind,
  stepAirlinerFlight,
} from '../src/scripts/hero/airliner-flight.ts';
import { computeAirlinerAudioParams } from '../src/scripts/hero/hero-audio.ts';

const flatGround = () => 12;

let cachedBundlePromise = null;
async function loadBundledWaveB() {
  if (!cachedBundlePromise) {
    cachedBundlePromise = (async () => {
      const cacheRoot = join(process.cwd(), 'node_modules', '.cache');
      mkdirSync(cacheRoot, { recursive: true });
      const dir = mkdtempSync(join(cacheRoot, 'aeris-wave-b-'));
      const outfile = join(dir, 'wave-b.mjs');
      await esbuild.build({
        stdin: {
          contents: [
            'export { buildPlayerAirlinerRig, createAirlinerGroundShadow } from "./src/scripts/hero/airliner-model.ts";',
            'export { createEnv } from "./src/scripts/hero/env.ts";',
          ].join('\n'),
          resolveDir: process.cwd(),
          loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        packages: 'external',
        outfile,
      });
      const mod = await import(pathToFileURL(outfile).href);
      rmSync(dir, { recursive: true, force: true });
      return mod;
    })();
  }
  return cachedBundlePromise;
}

test('Wave B (Runway Designators): parseRunwayDesignators derives accurate ICAO reciprocals across all Japan airports', () => {
  assert.deepEqual(parseRunwayDesignators('itm-32L'), ['32L', '14R']);
  assert.deepEqual(parseRunwayDesignators('itm-32R'), ['32R', '14L']);
  assert.deepEqual(parseRunwayDesignators('kix-06R'), ['06R', '24L']);
  assert.deepEqual(parseRunwayDesignators('kix-06L'), ['06L', '24R']);
  assert.deepEqual(parseRunwayDesignators('ukb-09'), ['09', '27']);
  assert.deepEqual(parseRunwayDesignators('ngo-36'), ['36', '18']);
  assert.deepEqual(parseRunwayDesignators('cts-01L'), ['01L', '19R']);
  assert.deepEqual(parseRunwayDesignators('hnd-34R'), ['34R', '16L']);
  assert.deepEqual(parseRunwayDesignators('hnd-05'), ['05', '23']);
  assert.deepEqual(parseRunwayDesignators('oka-36R'), ['36R', '18L']);
  assert.deepEqual(parseRunwayDesignators('foo-18C'), ['18C', '36C']);

  // Every surveyed runway in AIRPORT_RUNWAYS resolves to valid 2-digit [01..36] + optional L/R/C
  for (const rwy of AIRPORT_RUNWAYS) {
    const [a, b] = parseRunwayDesignators(rwy.id);
    assert.match(a, /^(0[1-9]|[12]\d|3[0-6])[LRC]?$/, `invalid start designator ${a} for ${rwy.id}`);
    assert.match(b, /^(0[1-9]|[12]\d|3[0-6])[LRC]?$/, `invalid reciprocal designator ${b} for ${rwy.id}`);
    assert.notEqual(a.slice(0, 2), b.slice(0, 2), `reciprocal must differ by 180 deg for ${rwy.id}`);
  }

  // Verify airports.ts wires painted designators and double-faced non-taxiway-side signs with 0 extra draw calls
  const src = readFileSync(new URL('../src/scripts/hero/airports.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('pushRunwayDesignator'), 'airports.ts must paint ICAO runway designators');
  assert.ok(src.includes('RUNWAY_GLYPHS'), 'airports.ts must define non-overlapping ICAO glyph strokes');
  assert.ok(src.includes('const signSide = -(opts?.ilsFurnitureSide ?? 1);'), 'distance-remaining signs must sit on opposite side from taxiway connectors');
  assert.ok(src.includes('along - 0.27') && src.includes('along + 0.27'), 'distance-remaining signs must expose illuminated faces on both ±along approaches');
});

test('Wave B (Ground Contact Shadow): analytical 787-8 shadow hides above 160m AGL, hugs runway & preserves <=18 rig draws', async () => {
  const { buildPlayerAirlinerRig, createAirlinerGroundShadow, createEnv } = await loadBundledWaveB();
  const env = createEnv();
  const rig = buildPlayerAirlinerRig(env);
  const shadow = createAirlinerGroundShadow(env);

  try {
    // Rig itself still obeys <= 18 draw calls and <= 20,000 tris invariants
    let rigDraws = 0;
    let rigTris = 0;
    rig.group.traverse((o) => {
      if (o.isMesh && o.geometry) {
        rigDraws++;
        rigTris += o.geometry.getAttribute('position').count / 3;
      } else if (o.isPoints) {
        rigDraws++;
      }
    });
    assert.ok(rigDraws <= 18, `rig drawCalls=${rigDraws} must remain <= 18`);
    assert.ok(rigTris <= 20000, `rig tris=${rigTris} must remain <= 20000`);

    assert.equal(shadow.mesh.name, 'player-airliner-ground-shadow');
    assert.equal(shadow.mesh.material.customProgramCacheKey?.(), 'airliner-contact-shadow-v1');
    assert.equal(shadow.mesh.visible, false, 'ground shadow starts hidden');
    assert.ok(shadow.mesh.material.polygonOffsetUnits <= -4, 'contact shadow polygonOffset must beat runway (-3)');
    // Verify EVERY shader uniform is genuinely defined (prevents missing env.* uniform crashes like uSunElev)
    for (const [k, u] of Object.entries(shadow.mesh.material.uniforms)) {
      assert.ok(u && 'value' in u && u.value !== undefined, `shadow uniform ${k} must be defined with a real value`);
    }

    const state = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
    state.wheelAgl = 220;
    shadow.update(state, 12.45, 0, 0);
    assert.equal(shadow.mesh.visible, false, 'ground shadow must hide above 160 m AGL (0 GPU cost in cruise)');

    // On short final flare (wheelAgl = 12 m) with daytime sun, shadow shifts cleanly in true-metre render space
    env.uSunDir.value.set(0.6, 0.5, 0.62).normalize();
    state.wheelAgl = 12;
    state.bankDeg = 4;
    shadow.update(state, 12.45, 100, -200);
    assert.equal(shadow.mesh.visible, true, 'ground shadow must appear during approach/flare');
    assert.ok(Math.abs(shadow.mesh.position.y - (12.45 + 0.24)) < 1e-4, 'shadow must hug runway deck elevation');
    assert.equal(shadow.mesh.material.uniforms.uAglM.value, 12);
    assert.ok(shadow.mesh.position.x < 100 && shadow.mesh.position.z < -200, 'sun from +X/+Z projects shadow toward -X/-Z');

    // At touchdown (wheelAgl = 0), shadow snaps directly under aircraft wheels with zero sun drift
    state.wheelAgl = 0;
    shadow.update(state, 12.45, 100, -200);
    assert.ok(Math.abs(shadow.mesh.position.x - 100) < 1e-4 && Math.abs(shadow.mesh.position.z - -200) < 1e-4);

    // GLSL hygiene: no reversed numeric smoothstep + yaw-projected touchdown smoke lateral velocity
    const src = readFileSync(new URL('../src/scripts/hero/airliner-model.ts', import.meta.url), 'utf8');
    assert.ok(src.includes('rightX * lateralV') && src.includes('rightZ * lateralV'), 'touchdown smoke must expand laterally along aircraft wing axis');
    const re = /smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      assert.ok(Number(m[1]) < Number(m[2]), `reversed smoothstep(${m[1]}, ${m[2]}) in airliner-model.ts`);
    }
  } finally {
    shadow.dispose();
    rig.dispose();
  }
});

test('Wave B (Atmospheric Wind & Crosswind): altitude shear, storm gusts, live cockpit state & Assist-OFF crosswind drift', () => {
  const calmLow = evaluateAirlinerWind(0, 60, 0, 10, 0, 0, 0);
  const calmHigh = evaluateAirlinerWind(0, 3800, 0, 10, 0, 0, 0);
  const stormLow = evaluateAirlinerWind(0, 60, 0, 10, 0.9, 0, 0.7);

  assert.ok(calmLow.speedKt >= 2 && calmLow.speedKt <= 15, `calmLow=${calmLow.speedKt.toFixed(1)} kt`);
  assert.ok(calmHigh.speedKt > calmLow.speedKt + 10, `aloft wind (${calmHigh.speedKt.toFixed(1)}) must exceed surface wind (${calmLow.speedKt.toFixed(1)})`);
  assert.ok(stormLow.speedKt > calmLow.speedKt + 6, `storm wind (${stormLow.speedKt.toFixed(1)}) must exceed calm wind (${calmLow.speedKt.toFixed(1)})`);
  assert.ok(stormLow.turbLevel > calmLow.turbLevel + 0.35, `storm turbulence (${stormLow.turbLevel.toFixed(2)}) must exceed calm (${calmLow.turbLevel.toFixed(2)})`);

  // NaN input resilience
  const safe = evaluateAirlinerWind(Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN);
  assert.ok(Number.isFinite(safe.dirDeg) && Number.isFinite(safe.speedKt) && Number.isFinite(safe.turbLevel));

  // Stepping flight populates live windDirDeg, windSpeedKt, crosswindKt, turbulenceLevel on AirlinerFlightState
  const plane = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
  stepAirlinerFlight(
    plane,
    { steerX: 0, steerY: 0, assist: true, weatherRain: 0.6, cloudVeil: 0.4 },
    1 / 60,
    flatGround,
    flatGround,
  );
  assert.ok(Number.isFinite(plane.windDirDeg) && plane.windDirDeg >= 0 && plane.windDirDeg < 360);
  assert.ok(Number.isFinite(plane.windSpeedKt) && plane.windSpeedKt > 5);
  assert.ok(Number.isFinite(plane.crosswindKt));
  assert.ok(Number.isFinite(plane.turbulenceLevel) && plane.turbulenceLevel > 0.3);

  // Assist-OFF experiences real crosswind lateral drift vs calm air, while Assist-ON still lands safely in heavy rain!
  const manualCalm = createItamiApproachState(flatGround, 'itm-32L', 2500, false);
  const manualStorm = createItamiApproachState(flatGround, 'itm-32L', 2500, false);
  for (let i = 0; i < 180; i++) {
    stepAirlinerFlight(manualCalm, { steerX: 0, steerY: 0, assist: false, weatherRain: 0 }, 1 / 60, flatGround, flatGround);
    stepAirlinerFlight(manualStorm, { steerX: 0, steerY: 0, assist: false, weatherRain: 1, cloudVeil: 0.8 }, 1 / 60, flatGround, flatGround);
  }
  const driftDelta = Math.hypot(manualStorm.x - manualCalm.x, manualStorm.z - manualCalm.z);
  assert.ok(driftDelta > 2.5, `Assist-OFF storm crosswind must visibly advect flight path (${driftDelta.toFixed(2)} m)`);

  const assistStorm = createItamiApproachState(flatGround, 'itm-32L', 1600, true);
  let landed = false;
  for (let i = 0; i < 3600; i++) {
    stepAirlinerFlight(assistStorm, { steerX: 0, steerY: 0, assist: true, weatherRain: 0.9, cloudVeil: 0.5 }, 1 / 60, flatGround, flatGround);
    if (assistStorm.justTouchedDown || assistStorm.phase === 'rollout') {
      landed = true;
      break;
    }
  }
  assert.equal(landed, true, 'Assist-ON landing must remain reliable even in stormy rain');
});

test('Wave B (Flight-Deck Cabin Packs & Wind Shear Audio): cockpit/wing ECS packs active, external muted, wind boosts aero shear', () => {
  const cockpitStopped = computeAirlinerAudioParams({
    active: true, phase: 'stopped', speed: 0, engineN1: 0.2, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 1, cameraMode: 'cockpit', cloudVeil: 0,
  });
  const wingStopped = computeAirlinerAudioParams({
    active: true, phase: 'stopped', speed: 0, engineN1: 0.2, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 1, cameraMode: 'wing', cloudVeil: 0,
  });
  const chaseStopped = computeAirlinerAudioParams({
    active: true, phase: 'stopped', speed: 0, engineN1: 0.2, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 1, cameraMode: 'chase', cloudVeil: 0,
  });

  assert.ok(cockpitStopped.cabinPackGain > 0.015, 'cockpit view must play subtle Boeing 787 ECS pack & avionics cooling hush');
  assert.ok(wingStopped.cabinPackGain > 0.012, 'wing cabin view must play subtle cabin ECS pack hush');
  assert.equal(chaseStopped.cabinPackGain, 0, 'external chase view must mute interior cabin ECS packs');

  const calmFlight = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.65, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'cockpit', cloudVeil: 0, windTurbulence: 0,
  });
  const gustyFlight = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 120, engineN1: 0.65, bankDeg: 0,
    spoilers: 0, reverser: 0, gearDeploy: 0, cameraMode: 'cockpit', cloudVeil: 0, windTurbulence: 0.9,
  });
  assert.ok(gustyFlight.airGain > calmFlight.airGain, 'gusty wind turbulence must raise aerodynamic slipstream shear');
  assert.ok(gustyFlight.hissGain > calmFlight.hissGain, 'gusty wind turbulence must raise windshield hiss');
});
