import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

import {
  extractCockpitDisplaySnapshot,
  drawCockpitAtlas,
} from '../src/scripts/hero/cockpit-displays.ts';
import { createItamiApproachState, stepAirlinerFlight } from '../src/scripts/hero/airliner-flight.ts';

const flatGround = () => 12;

let cachedModelsPromise = null;
async function loadBundledModels() {
  if (!cachedModelsPromise) {
    cachedModelsPromise = (async () => {
      const cacheRoot = join(process.cwd(), 'node_modules', '.cache');
      mkdirSync(cacheRoot, { recursive: true });
      const dir = mkdtempSync(join(cacheRoot, 'aeris-wave-a-'));
      const outfile = join(dir, 'models.mjs');
      await esbuild.build({
        stdin: {
          contents: [
            'export { buildPlayerAirlinerRig } from "./src/scripts/hero/airliner-model.ts";',
            'export { createEnv } from "./src/scripts/hero/env.ts";',
            'export { SHADOW_LAYER } from "./src/scripts/hero/shadow.ts";',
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
  return cachedModelsPromise;
}

function makeMockCanvas2D() {
  const calls = [];
  const texts = [];
  const fillStyles = [];
  const makeGrad = () => ({
    addColorStop() {},
  });
  let currentFill = '';
  const ctx = {
    get fillStyle() { return currentFill; },
    set fillStyle(v) { currentFill = v; if (typeof v === 'string') fillStyles.push(v); },
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() { calls.push('save'); },
    restore() { calls.push('restore'); },
    beginPath() { calls.push('beginPath'); },
    closePath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    bezierCurveTo() {},
    arcTo() {},
    arc() {},
    ellipse() {},
    setLineDash() {},
    measureText(t) { return { width: String(t).length * 7 }; },
    fill() { calls.push('fill'); },
    stroke() { calls.push('stroke'); },
    fillRect() { calls.push('fillRect'); },
    strokeRect() { calls.push('strokeRect'); },
    translate() {},
    rotate() {},
    scale() {},
    transform() {},
    strokeText() {},
    createLinearGradient: makeGrad,
    createRadialGradient: makeGrad,
    fillText(t) { texts.push(String(t)); },
  };
  return { ctx, calls, texts, fillStyles };
}

test('Wave A (Cockpit Displays): snapshot sanitizes NaN/bounds and computes authentic B787 metrics', () => {
  const state = createItamiApproachState(flatGround, 'itm-32L', 2400, true);
  state.speed = 76; // ~147.7 kt
  state.y = 320;
  state.vy = -3.8;
  state.yawDeg = 322;
  state.pitchDeg = 2.5;
  state.bankDeg = -8.4;
  state.engineN1 = 0.61;
  state.flaps = 30;
  state.gearDown = true;
  state.gearDeploy = 1;
  state.gLoad = 1.08;

  const snap = extractCockpitDisplaySnapshot(state, {
    runwayLabel: 'ITM 32L',
    distKm: 2.4,
    locDots: -0.35,
    gsDots: 0.2,
    windDirDeg: 315,
    windKt: 9,
  });

  assert.ok(snap.speedKt > 146 && snap.speedKt < 149, `speedKt=${snap.speedKt}`);
  assert.ok(snap.mach > 0.21 && snap.mach < 0.24, `mach=${snap.mach}`);
  assert.ok(snap.altitudeFt >= 1040 && snap.altitudeFt <= 1060, `altitudeFt=${snap.altitudeFt}`);
  assert.ok(snap.verticalSpeedFpm < -700 && snap.verticalSpeedFpm > -780, `vs=${snap.verticalSpeedFpm}`);
  assert.equal(snap.headingDeg, 322);
  assert.equal(snap.runwayLabel, 'ITM 32L');
  assert.equal(snap.distKm, 2.4);
  assert.equal(snap.locDots, -0.35);
  assert.equal(snap.gsDots, 0.2);
  assert.equal(snap.windDirDeg, 315);
  assert.equal(snap.windKt, 9);
  assert.equal(snap.gLoad, 1.08);

  // NaN / undefined resilience
  const broken = {
    ...state,
    speed: Number.NaN,
    y: Number.NaN,
    vy: Number.NaN,
    yawDeg: Number.NaN,
    pitchDeg: Number.NaN,
    bankDeg: Number.NaN,
    engineN1: Number.NaN,
    flaps: Number.NaN,
    gLoad: undefined,
  };
  const safe = extractCockpitDisplaySnapshot(broken, {
    distKm: Number.NaN,
    locDots: 99,
    gsDots: -99,
    windDirDeg: Number.NaN,
    windKt: Number.NaN,
  });
  for (const k of ['speedKt', 'mach', 'altitudeFt', 'altitudeAglM', 'verticalSpeedFpm', 'headingDeg', 'pitchDeg', 'bankDeg', 'engineN1', 'gLoad', 'windDirDeg', 'windKt']) {
    assert.ok(Number.isFinite(safe[k]), `${k} must remain finite on NaN input, got ${safe[k]}`);
  }
  assert.equal(safe.verticalSpeedFpm, 0, 'NaN vertical speed must fall back to 0 FPM, not -6000');
  assert.equal(safe.pitchDeg, 0, 'NaN pitch must fall back to 0 deg, not -45');
  assert.equal(safe.bankDeg, 0, 'NaN bank must fall back to 0 deg, not -90');
  assert.equal(safe.flaps, 0, 'invalid flaps must sanitize to 0');
  assert.equal(safe.distKm, null);
  assert.equal(safe.locDots, 2.5);
  assert.equal(safe.gsDots, -2.5);
});

test('Wave A (Cockpit Displays): 1024x512 Glass-Cockpit Atlas renders PFD, ND/EICAS, MCP & KPC EFB without roundRect dependency', () => {
  const state = createItamiApproachState(flatGround, 'itm-32L', 1900, true);
  state.flaps = 30;
  state.gearDown = true;
  state.gearDeploy = 1;
  state.stallWarning = true;
  const snap = extractCockpitDisplaySnapshot(state, {
    runwayLabel: 'ITM 32L',
    distKm: 1.9,
    locDots: 0.15,
    gsDots: -0.1,
  });

  const { ctx, calls, texts, fillStyles } = makeMockCanvas2D();
  assert.equal(typeof ctx.roundRect, 'undefined', 'mock 2D ctx verifies fallback path without native roundRect');
  drawCockpitAtlas(ctx, snap);

  assert.ok(calls.length > 100, `expected rich canvas draw ops, got ${calls.length}`);
  assert.ok(texts.some((t) => t.includes('KPC 787-8')), 'left-pillar EFB must render KPC 787-8 header');
  assert.ok(texts.some((t) => t.includes('JA802K')), 'EFB must display JA802K registration');
  assert.ok(texts.some((t) => t.includes('ITM 32L')), 'displays must show active runway ITM 32L');
  assert.ok(texts.some((t) => t.includes('ENG 1')) && texts.some((t) => t.includes('ENG 2')), 'EICAS must display dual engine dials');
  assert.ok(texts.some((t) => t.includes('STALL') || t.includes('WARN')), 'MCP/PFD must show active stall warning');
  assert.ok(fillStyles.includes('#f3efe6'), 'daylight EFB must use warm Photography Club paper background');

  // Night mode switches EFB to Boeing dark night-chart theme to avoid night bloom glare
  const nightSnap = extractCockpitDisplaySnapshot(state, { runwayLabel: 'ITM 32L', nightMode: true });
  const nightMock = makeMockCanvas2D();
  drawCockpitAtlas(nightMock.ctx, nightSnap);
  assert.ok(nightMock.fillStyles.includes('#0d1822'), 'night EFB must switch to dark night-chart palette');

  // Stopped phase displays PARKED on FMA instead of cruise SPD · LNAV
  const parked = { ...state, phase: 'stopped', speed: 0 };
  const parkedMock = makeMockCanvas2D();
  drawCockpitAtlas(parkedMock.ctx, extractCockpitDisplaySnapshot(parked, { runwayLabel: 'ITM 32L' }));
  assert.ok(parkedMock.texts.includes('PARKED'), 'stopped aircraft must display PARKED on PFD FMA');
});

test('Wave A (3D Cockpit & B787 Craft): screens mesh UVs, lazy CanvasTexture allocation, dispose, and 3-band PBR IBL hygiene', async (t) => {
  const { buildPlayerAirlinerRig, createEnv, SHADOW_LAYER } = await loadBundledModels();
  const env = createEnv();

  let canvasCreated = 0;
  const { ctx } = makeMockCanvas2D();
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') {
        canvasCreated++;
        return {
          width: 0,
          height: 0,
          getContext() { return ctx; },
        };
      }
      return {};
    },
  };
  t.after(() => {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  });

  const rig = buildPlayerAirlinerRig(env);
  t.after(() => rig.dispose());

  // 1 canvas is created at rig build for the 2048x1024 livery atlas; cockpit 1024x512 atlas MUST stay lazy!
  const canvasesAfterBuild = canvasCreated;
  const cockpitGroup = rig.group.getObjectByName('airliner-cockpit');
  const cockpitScreens = rig.group.getObjectByName('airliner-cockpit-screens');
  assert.ok(cockpitGroup && cockpitScreens && cockpitScreens.isMesh, 'airliner-cockpit-screens mesh must exist inside cockpit group');
  assert.equal(cockpitScreens.material.customProgramCacheKey?.(), 'airliner-cockpit-screens-v1');

  // Verify 4 display quads (8 triangles, 24 vertices) with valid UV bounds [0, 1]
  const pos = cockpitScreens.geometry.getAttribute('position');
  const uv = cockpitScreens.geometry.getAttribute('uv');
  assert.equal(pos.count, 24, '4 cockpit display quads (PFD, ND/EICAS, MCP, EFB) = 24 vertices');
  assert.equal(uv.count, 24);
  for (let i = 0; i < uv.count; i++) {
    assert.ok(uv.getX(i) >= 0 && uv.getX(i) <= 1 && uv.getY(i) >= 0 && uv.getY(i) <= 1, 'screen UVs must stay in [0, 1]');
  }

  // Updating in chase mode must NOT allocate the cockpit CanvasTexture
  const state = createItamiApproachState(flatGround, 'itm-32L', 1800, true);
  state.cameraMode = 'chase';
  rig.update(state, 1 / 60, false);
  assert.equal(canvasCreated, canvasesAfterBuild, 'chase mode must keep cockpit CanvasTexture unallocated (0 VRAM/CPU cost)');

  // Entering cockpit mode lazily creates the 1024x512 CanvasTexture once and binds it to uScreenTex
  state.cameraMode = 'cockpit';
  rig.update(state, 1 / 60, false, 1, 1, 0, { runwayLabel: 'ITM 32L', distKm: 1.8, locDots: 0, gsDots: 0 });
  assert.equal(canvasCreated, canvasesAfterBuild + 1, 'entering cockpit mode must allocate 1024x512 cockpit canvas once');
  const boundTex = cockpitScreens.material.uniforms.uScreenTex.value;
  assert.ok(boundTex && boundTex.isCanvasTexture, 'uScreenTex must bind the lazy CanvasTexture on cockpit entry');
  assert.equal(boundTex.generateMipmaps, false, 'cockpit dynamic CanvasTexture must disable mipmap regeneration for zero upload stall');

  // Repeated cockpit updates must reuse the single CanvasTexture (never reallocate)
  for (let i = 0; i < 12; i++) {
    rig.update(state, 0.05, false, 1, 1, 0, { runwayLabel: 'ITM 32L', distKm: 1.5, locDots: 0, gsDots: 0 });
  }
  assert.equal(canvasCreated, canvasesAfterBuild + 1, 'cockpit updates must never reallocate CanvasTexture');

  // P1 #3: Paused replay seek / teleport (dt === 0) updates displays when state changes and skips redundant redraws when unchanged
  const verBeforeSeek = boundTex.version;
  rig.update(state, 0, false, 1, 1, 0, { runwayLabel: 'HND 34R', distKm: 4.2, locDots: 0, gsDots: 0 });
  assert.ok(boundTex.version > verBeforeSeek, 'dt=0 seek/airport jump must redraw 3D cockpit displays immediately');
  const verAfterSeek = boundTex.version;
  rig.update(state, 0, false, 1, 1, 0, { runwayLabel: 'HND 34R', distKm: 4.2, locDots: 0, gsDots: 0 });
  assert.equal(boundTex.version, verAfterSeek, 'dt=0 paused idle frame with unchanged state must not waste canvas redraws');

  // P1 #2: Even when state.quat is populated by stepAirlinerFlight, cockpit frame obeys reducedMotion and camRollDeg!
  const banked = createItamiApproachState(flatGround, 'itm-32L', 2000, true);
  for (let i = 0; i < 20; i++) {
    stepAirlinerFlight(banked, { steerX: 0.9, steerY: 0, throttleUp: false, throttleDown: false, brake: false, assist: true }, 1 / 60, flatGround);
  }
  banked.cameraMode = 'cockpit';
  banked.bankDeg = 28;
  assert.ok(Array.isArray(banked.quat) && banked.quat.length === 4, 'stepAirlinerFlight populates state.quat');
  rig.update(banked, 1 / 60, true, 1, 1, 0, { runwayLabel: 'ITM 32L' });
  assert.equal(cockpitGroup.rotation.z, 0, 'cockpit frame must stay level under reducedMotion even when state.quat exists');
  rig.update(banked, 1 / 60, false, 1, 1, 11.5, { runwayLabel: 'ITM 32L' });
  assert.ok(
    Math.abs(cockpitGroup.rotation.z - (-11.5 * Math.PI) / 180) < 1e-4,
    `cockpit frame must track camRollDeg (-11.5 deg) even with state.quat, got ${(cockpitGroup.rotation.z * 180 / Math.PI).toFixed(2)}`,
  );

  // P1 #4: Cockpit mode disables layer 0 on airliner-airframe (prevents portrait nose clip) while preserving SHADOW_LAYER
  const airframe = rig.group.getObjectByName('airliner-airframe');
  assert.equal(airframe.layers.isEnabled(0), false, 'cockpit view must hide airframe from main layer 0');
  assert.equal(airframe.layers.isEnabled(SHADOW_LAYER), true, 'cockpit view must keep SHADOW_LAYER enabled on airframe');
  banked.cameraMode = 'chase';
  rig.update(banked, 1 / 60, false, 1, 1, 0);
  assert.equal(airframe.layers.isEnabled(0), true, 'exiting cockpit must restore airframe on main layer 0');

  // P0 #1: Geometric ray-occlusion check from pilot eye (0,0,0) to all 4 display quads against airliner-cockpit-frame
  const cockpitFrame = rig.group.getObjectByName('airliner-cockpit-frame');
  const fPos = cockpitFrame.geometry.getAttribute('position');
  const rayHitsTriangleBefore = (dx, dy, dz, maxT) => {
    const eps = 1e-6;
    for (let i = 0; i < fPos.count; i += 3) {
      const ax = fPos.getX(i), ay = fPos.getY(i), az = fPos.getZ(i);
      const bx = fPos.getX(i + 1), by = fPos.getY(i + 1), bz = fPos.getZ(i + 1);
      const cx = fPos.getX(i + 2), cy = fPos.getY(i + 2), cz = fPos.getZ(i + 2);
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const hx = dy * e2z - dz * e2y;
      const hy = dz * e2x - dx * e2z;
      const hz = dx * e2y - dy * e2x;
      const a = e1x * hx + e1y * hy + e1z * hz;
      if (Math.abs(a) < eps) continue;
      const f = 1 / a;
      const sx = -ax, sy = -ay, sz = -az;
      const u = f * (sx * hx + sy * hy + sz * hz);
      if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y;
      const qy = sz * e1x - sx * e1z;
      const qz = sx * e1y - sy * e1x;
      const v = f * (dx * qx + dy * qy + dz * qz);
      if (v < 0 || u + v > 1) continue;
      const tHit = f * (e2x * qx + e2y * qy + e2z * qz);
      if (tHit > 1e-4 && tHit < maxT - 1e-3) return true;
    }
    return false;
  };
  // Test center + 4 inset corners of each of the 4 quads (6 verts per quad)
  for (let q = 0; q < 4; q++) {
    const base = q * 6;
    const p0 = [pos.getX(base), pos.getY(base), pos.getZ(base)];
    const p1 = [pos.getX(base + 1), pos.getY(base + 1), pos.getZ(base + 1)];
    const p2 = [pos.getX(base + 2), pos.getY(base + 2), pos.getZ(base + 2)];
    const p3 = [pos.getX(base + 5), pos.getY(base + 5), pos.getZ(base + 5)];
    const samples = [
      [0.5, 0.5],
      [0.08, 0.08],
      [0.92, 0.08],
      [0.92, 0.92],
      [0.08, 0.92],
    ];
    for (const [su, sv] of samples) {
      const tx = (1 - su) * (1 - sv) * p0[0] + su * (1 - sv) * p1[0] + su * sv * p2[0] + (1 - su) * sv * p3[0];
      const ty = (1 - su) * (1 - sv) * p0[1] + su * (1 - sv) * p1[1] + su * sv * p2[1] + (1 - su) * sv * p3[1];
      const tz = (1 - su) * (1 - sv) * p0[2] + su * (1 - sv) * p1[2] + su * sv * p2[2] + (1 - su) * sv * p3[2];
      assert.equal(
        rayHitsTriangleBefore(tx, ty, tz, 1.0),
        false,
        `cockpit display quad ${q} sample (${su},${sv}) must not be occluded by cockpit frame`,
      );
    }
  }

  // P2 #4: cockpitScreenMat stays lean (only uCity + uScreenTex, no full ENV_GLSL expansion)
  assert.deepEqual(Object.keys(cockpitScreens.material.uniforms).sort(), ['uCity', 'uScreenTex']);

  // Verify 3-band analytic Sky/Horizon/Ground PBR IBL & cockpit shader GLSL hygiene
  const src = readFileSync(new URL('../src/scripts/hero/airliner-model.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('horizBand') && src.includes('lowerGround'), 'airliner-pbr-v2 must include 3-band Sky/Horizon/Ground analytic IBL');
  assert.ok(src.includes('airliner-cockpit-screens-v1'), 'cockpit screen shader program cache key must be registered');
  assert.ok(!src.includes('normalize(vec3(0'), 'shader must never normalize zero vector');
});
