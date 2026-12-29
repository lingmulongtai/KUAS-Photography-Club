import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  NATIONWIDE_TRAFFIC_COUNT,
  NATIONWIDE_TRAFFIC_CYCLE_SEC,
  NATIONWIDE_TRAFFIC_SLOTS,
  createNationwideTrafficPose,
  evalNationwideTrafficPose,
  resolveSlotRunwayIndex,
} from '../src/scripts/hero/nationwide-air-traffic.ts';

const SAMPLE_TRACK = {
  midX: 10000,
  midZ: -5000,
  sx: 1.0,
  sy: 1.0,
  uxM: 0,
  uzM: -1, // Heading North (360 deg)
  rxM: 1,
  rzM: 0,  // East is right
  halfLenM: 1500, // 3,000 m runway
  deckOffset: 0.45,
  minGround: 0,
  patternSide: 1, // Pattern turns East; terminal/taxiway on West (-1)
};

test('Wave G: landing cycle flies 3-deg approach, flares, touches exact runway deck, brakes & exits onto taxiway', () => {
  const landSlot = NATIONWIDE_TRAFFIC_SLOTS.find((s) => s.kind === 'landing');
  assert.ok(landSlot, 'expected landing slot');
  const pose = createNationwideTrafficPose();
  const deckY = 12.45;
  const tForPhase = (targetP) => ((targetP - landSlot.phaseOffset + 1) % 1) * landSlot.cycleSec;

  // 1. Mid-final approach (p=0.25): airborne on glideslope, landing lights ON, ahead of threshold (alongM < 0)
  evalNationwideTrafficPose(SAMPLE_TRACK, landSlot, tForPhase(0.25), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'approach');
  assert.equal(pose.onGround, false);
  assert.ok(pose.altM > 80 && pose.altM < 260, `expected glideslope altitude ~150m, got ${pose.altM}`);
  assert.ok(pose.alongM < 0, `expected negative alongM before threshold, got ${pose.alongM}`);
  assert.equal(pose.landingLights, 1);

  // 2. Final flare just before touchdown (p=0.54 -> +2.0° nose-up, p=0.555 -> +4.5° full flare)
  evalNationwideTrafficPose(SAMPLE_TRACK, landSlot, tForPhase(0.54), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'flare');
  assert.ok(pose.altM > 0 && pose.altM < 18, `expected low flare altitude, got ${pose.altM}`);
  assert.ok(pose.pitchRad > 0.025, `expected positive flare pitch, got ${pose.pitchRad}`);
  evalNationwideTrafficPose(SAMPLE_TRACK, landSlot, tForPhase(0.555), deckY, 1, 1, null, pose);
  assert.ok(pose.pitchRad > 0.05, `expected deeper pre-touchdown flare pitch, got ${pose.pitchRad}`);

  // 3. Touchdown rollout (p=0.70): wheels cleanly on runway deck (alt=0), bank=0, on centerline
  evalNationwideTrafficPose(SAMPLE_TRACK, landSlot, tForPhase(0.70), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'rollout');
  assert.equal(pose.onGround, true);
  assert.equal(pose.altM, 0);
  assert.equal(pose.bankRad, 0);
  assert.equal(pose.acrossM, 0);

  // 4. Rapid taxiway exit (p=0.98): turns cleanly toward taxiSide (-patternSide = -1) and fades out
  evalNationwideTrafficPose(SAMPLE_TRACK, landSlot, tForPhase(0.98), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'taxi-exit');
  assert.equal(pose.onGround, true);
  assert.ok(pose.acrossM < -40, `expected exit onto taxiway side (-1), got acrossM=${pose.acrossM}`);
  assert.ok(pose.opacity < 0.45 && pose.opacity >= 0, `expected smooth taxi-exit fade, got ${pose.opacity}`);
});

test('Wave G: takeoff cycle lines up, accelerates, rotates Vr & banks realistically into clear airspace', () => {
  const takeoffSlot = NATIONWIDE_TRAFFIC_SLOTS.find((s) => s.kind === 'takeoff');
  assert.ok(takeoffSlot, 'expected takeoff slot');
  const pose = createNationwideTrafficPose();
  const deckY = 6.45;
  const tForPhase = (targetP) => ((targetP - takeoffSlot.phaseOffset + 1) % 1) * takeoffSlot.cycleSec;

  evalNationwideTrafficPose(SAMPLE_TRACK, takeoffSlot, tForPhase(0.05), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'lineup');
  assert.equal(pose.onGround, true);
  assert.ok(pose.acrossM < 0, 'enters from taxiway side');

  evalNationwideTrafficPose(SAMPLE_TRACK, takeoffSlot, tForPhase(0.22), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'takeoff-roll');
  assert.equal(pose.onGround, true);
  assert.equal(pose.altM, 0);
  assert.equal(pose.acrossM, 0);

  evalNationwideTrafficPose(SAMPLE_TRACK, takeoffSlot, tForPhase(0.37), deckY, 1, 1, null, pose);
  assert.equal(pose.phase, 'rotate');
  assert.ok(pose.pitchRad > 0.12, `expected Vr nose-up rotation > +7 deg, got ${(pose.pitchRad * 180 / Math.PI).toFixed(1)} deg`);

  // Verify peak coordinated turn bank during departure turn reaches realistic airliner bank (> 8 deg, <= 24 deg)
  let maxBank = 0;
  for (let p = 0.45; p <= 0.90; p += 0.02) {
    evalNationwideTrafficPose(SAMPLE_TRACK, takeoffSlot, tForPhase(p), deckY, 1, 1, null, pose);
    if (pose.bankRad > maxBank) maxBank = pose.bankRad;
  }
  assert.ok(maxBank >= 0.14 && maxBank <= 0.43, `expected realistic departure turn bank 8..24 deg, got ${(maxBank * 180 / Math.PI).toFixed(1)} deg`);
});

test('Wave G: zero runway collisions across 1-, 2-, and 3-runway layouts over 600 s + short/long runways + NaN resilience', () => {
  assert.equal(NATIONWIDE_TRAFFIC_COUNT, 4);
  for (const s of NATIONWIDE_TRAFFIC_SLOTS) {
    assert.equal(s.cycleSec, NATIONWIDE_TRAFFIC_CYCLE_SEC, 'all slots share synchronized cycleSec (zero beat drift)');
  }

  for (const trackCount of [1, 2, 3]) {
    const tracks = Array.from({ length: trackCount }, (_, idx) => ({
      ...SAMPLE_TRACK,
      midX: SAMPLE_TRACK.midX + idx * 420, // Parallel runways separated by 420 m
      halfLenM: idx === 0 ? 1500 : 1250,
    }));
    const poses = Array.from({ length: NATIONWIDE_TRAFFIC_COUNT }, () => createNationwideTrafficPose());
    let minDist3D = Infinity;
    for (let t = 0; t <= 600; t += 1) {
      const active = [];
      for (let i = 0; i < NATIONWIDE_TRAFFIC_COUNT; i++) {
        const rwyIdx = resolveSlotRunwayIndex(i, trackCount);
        if (rwyIdx < 0) continue;
        evalNationwideTrafficPose(tracks[rwyIdx], NATIONWIDE_TRAFFIC_SLOTS[i], t, 10, 1, 1, null, poses[i]);
        if (poses[i].opacity > 0.05) active.push(poses[i]);
      }
      for (let a = 0; a < active.length; a++) {
        for (let b = a + 1; b < active.length; b++) {
          const d = Math.hypot(active[a].wx - active[b].wx, active[a].wy - active[b].wy, active[a].wz - active[b].wz);
          if (d < minDist3D) minDist3D = d;
        }
      }
    }
    assert.ok(minDist3D > 200, `expected > 200 m separation on ${trackCount}-runway airport, got ${minDist3D.toFixed(1)} m`);
  }

  // Short (1,828 m) & long (4,000 m) runways + NaN / negative tSec remain finite
  const pose = createNationwideTrafficPose();
  for (const halfLenM of [914, 2000]) {
    const tr = { ...SAMPLE_TRACK, halfLenM };
    for (const tVal of [Number.NaN, -45, 0, 56, 120]) {
      evalNationwideTrafficPose(tr, NATIONWIDE_TRAFFIC_SLOTS[0], tVal, 8, 1, 1, null, pose);
      assert.ok(Number.isFinite(pose.wx) && Number.isFinite(pose.wy) && Number.isFinite(pose.wz) && Number.isFinite(pose.bankRad));
    }
  }
});

test('Wave G: airborne player go-around avoids smoothly without lifting ground jets; GLB bakes to real 58 m span & CC BY 4.0 credit', async () => {
  const slot0 = NATIONWIDE_TRAFFIC_SLOTS[0];
  const pClear = createNationwideTrafficPose();
  const pAvoid = createNationwideTrafficPose();
  // Airborne at t=8 s: lifts smoothly >= 160 m with zero lateral teleport when directly overhead
  evalNationwideTrafficPose(SAMPLE_TRACK, slot0, 8.0, 6.45, 1, 1, null, pClear);
  assert.equal(pClear.onGround, false);
  evalNationwideTrafficPose(SAMPLE_TRACK, slot0, 8.0, 6.45, 1, 1, { x: pClear.wx, y: pClear.wy, z: pClear.wz }, pAvoid);
  assert.ok(pAvoid.wy >= pClear.wy + 160, `expected airborne go-around lift >= 160 m, got ${(pAvoid.wy - pClear.wy).toFixed(1)} m`);
  assert.ok(Math.hypot(pAvoid.wx - pClear.wx, pAvoid.wz - pClear.wz) < 1, 'directly overhead player causes zero lateral jump');

  // On-ground jet at rollout (p=0.70) does NOT magically levitate into the sky
  const tRoll = ((0.70 - slot0.phaseOffset + 1) % 1) * slot0.cycleSec;
  evalNationwideTrafficPose(SAMPLE_TRACK, slot0, tRoll, 6.45, 1, 1, null, pClear);
  assert.equal(pClear.onGround, true);
  evalNationwideTrafficPose(SAMPLE_TRACK, slot0, tRoll, 6.45, 1, 1, { x: pClear.wx, y: pClear.wy, z: pClear.wz }, pAvoid);
  assert.equal(pAvoid.wy, pClear.wy, 'on-ground jet must stay grounded');

  // Decode actual compressed public/models/ai-airliner-a350.glb via GLTFLoader + MeshoptDecoder and run bakeAiAirlinerGlbGeometry!
  const glbPath = new URL('../public/models/ai-airliner-a350.glb', import.meta.url);
  const buf = fs.readFileSync(glbPath);
  assert.ok(buf.byteLength > 10_000 && buf.byteLength < 90_000, `expected compact AI GLB (< 90 KB), got ${buf.byteLength} B`);

  const bundleDir = path.resolve('node_modules/.cache/wave-g-test');
  fs.mkdirSync(bundleDir, { recursive: true });
  const bundleFile = path.join(bundleDir, 'airports-bake.cjs');
  const esbuildPath = path.resolve('node_modules/.bin/esbuild' + (process.platform === 'win32' ? '.cmd' : ''));
  execSync(
    `"${esbuildPath}" --bundle --platform=node --format=cjs --outfile="${bundleFile}"`,
    {
      input: `
        export { bakeAiAirlinerGlbGeometry } from './src/scripts/hero/airports.ts';
        export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
        export { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
      `,
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  const req = createRequire(import.meta.url);
  const { bakeAiAirlinerGlbGeometry, GLTFLoader, MeshoptDecoder } = req(bundleFile);
  await MeshoptDecoder.ready;
  const prevSelf = globalThis.self;
  const prevCreateBitmap = globalThis.createImageBitmap;
  let gltf;
  try {
    globalThis.self = globalThis;
    globalThis.createImageBitmap = async () => ({ width: 512, height: 512, close() {} });
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    gltf = await loader.parseAsync(ab, '');
  } finally {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
    if (prevCreateBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = prevCreateBitmap;
  }
  const baked = bakeAiAirlinerGlbGeometry(gltf.scene);
  assert.ok(baked && baked.geometry, 'expected baked geometry from ai-airliner-a350.glb');
  const box = baked.geometry.boundingBox;
  const spanX = box.max.x - box.min.x;
  const lenZ = box.max.z - box.min.z;
  assert.ok(spanX >= 56 && spanX <= 60, `expected true baked wingspan ~58 m after KHR_mesh_quantization bake, got ${spanX.toFixed(2)} m`);
  assert.ok(lenZ >= 55 && lenZ <= 61, `expected true baked fuselage length ~58 m, got ${lenZ.toFixed(2)} m`);
  assert.ok(box.min.y >= 0.4 && box.min.y <= 1.0, `expected runway clearance minY ~0.65 m, got ${box.min.y.toFixed(2)} m`);
  assert.ok(baked.geometry.getAttribute('normal') && baked.geometry.getAttribute('uv') && baked.geometry.getAttribute('aLivery'));
  baked.geometry.dispose();

  // Verify bilingual CC BY 4.0 attribution & single-gamma WebGL2 shader hygiene
  const credits = fs.readFileSync(new URL('../src/components/MapSources.astro', import.meta.url), 'utf8');
  assert.match(credits, /amvlab\/aircraft-models/);
  const airportsSrc = fs.readFileSync(new URL('../src/scripts/hero/airports.ts', import.meta.url), 'utf8');
  assert.match(airportsSrc, /airport-ambient-jet-v2/);
  assert.match(airportsSrc, /vec3 texLin = mix\(vColor, texel\.rgb, uUseTex\)/, 'no double-gamma pow(2.2) on SRGBColorSpace WebGL2 texture');
});
