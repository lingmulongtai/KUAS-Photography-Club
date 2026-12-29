import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import * as THREE from 'three';
import { createAirlinerCruiseState } from '../src/scripts/hero/airliner-flight.ts';

let tempDir = null;
let cachedMods = null;

async function loadWaveCModules() {
  if (!cachedMods) {
    const cacheRoot = path.join(process.cwd(), 'node_modules', '.cache');
    fs.mkdirSync(cacheRoot, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(cacheRoot, 'aeris-wave-c-'));
    const outfile = path.join(tempDir, 'bundle.mjs');
    await esbuild.build({
      stdin: {
        contents: [
          'export { COCKPIT_PANELS, buildPlayerAirlinerRig } from "./src/scripts/hero/airliner-model.ts";',
          'export { createEnv } from "./src/scripts/hero/env.ts";',
          'export { buildKansaiAirports } from "./src/scripts/hero/airports.ts";',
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
    cachedMods = await import(pathToFileURL(outfile).href);
  }
  return cachedMods;
}

after(() => {
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    tempDir = null;
  }
});

function countGroupStats(group) {
  let tris = 0;
  let drawCalls = 0;
  group.traverse((obj) => {
    if (obj.isMesh || obj.isPoints) {
      drawCalls += 1;
      const geo = obj.geometry;
      if (geo) {
        if (geo.index) tris += geo.index.count / 3;
        else if (geo.attributes?.position && obj.isMesh) tris += geo.attributes.position.count / 3;
      }
    }
  });
  return { tris: Math.round(tris), drawCalls };
}

test('Wave C (Live 3D Cockpit Controls): respects <=20k tris, <=18 draw calls, Modes 16-19 & uniform sync', async () => {
  const { createEnv, buildPlayerAirlinerRig } = await loadWaveCModules();
  const env = createEnv();
  const rig = buildPlayerAirlinerRig(env);
  try {
    const stats = countGroupStats(rig.group);
    assert.ok(stats.tris >= 2000 && stats.tris <= 20000, `rig tris must stay <= 20000, got ${stats.tris}`);
    assert.ok(stats.drawCalls <= 18, `rig drawCalls must stay <= 18, got ${stats.drawCalls}`);

    const cockpitFrame = rig.group.getObjectByName('airliner-cockpit-frame');
    assert.ok(cockpitFrame && cockpitFrame.isMesh, 'airliner-cockpit-frame mesh must exist');

    const animAttr = cockpitFrame.geometry.getAttribute('aAnim');
    const posAttr = cockpitFrame.geometry.getAttribute('position');
    assert.ok(animAttr && posAttr, 'cockpit frame must carry position & aAnim attributes');
    const modesFound = new Set();
    let hasRevPaddle = false;
    let hasYokeCol = false;
    let hasYokeWheel = false;
    let maxSpeedbrakeY = -Infinity;
    let maxFlapsY = -Infinity;
    for (let i = 0; i < animAttr.count; i++) {
      const m = Math.round(animAttr.getX(i));
      modesFound.add(m);
      if (m === 16 && animAttr.getW(i) > 0.5) hasRevPaddle = true;
      if (m === 17) maxSpeedbrakeY = Math.max(maxSpeedbrakeY, posAttr.getY(i));
      if (m === 18) maxFlapsY = Math.max(maxFlapsY, posAttr.getY(i));
      if (m === 19) {
        if (animAttr.getW(i) > 0.5) hasYokeWheel = true;
        else hasYokeCol = true;
      }
    }
    for (const m of [16, 17, 18, 19]) {
      assert.ok(modesFound.has(m), `cockpit frame must contain vertex animation mode ${m}`);
    }
    assert.ok(hasRevPaddle, 'mode 16 must include piggyback reverse-thrust interlock paddles (aAnim.w > 0.5)');
    assert.ok(hasYokeCol && hasYokeWheel, 'mode 19 must separate pitch-only column (w=0) from banking wheel/horns (w=1)');
    assert.ok(maxSpeedbrakeY > -0.66, `speedbrake lever top (${maxSpeedbrakeY.toFixed(3)}) must emerge cleanly above pedestal top (-0.705)`);
    assert.ok(maxFlapsY > -0.66, `flaps lever top (${maxFlapsY.toFixed(3)}) must emerge cleanly above pedestal top (-0.705)`);

    const mat = cockpitFrame.material;
    assert.ok(mat.uniforms.uThrottle && mat.uniforms.uReverser, 'uThrottle and uReverser uniforms must exist');
    const state = createAirlinerCruiseState({ x: 0, y: 600, z: 0 }, 0, 0, () => 40);
    state.cameraMode = 'cockpit';
    state.throttle = 0.92;
    state.reverser = 0.75;
    state.aileron = 0.6;
    state.elevator = -0.4;
    state.flapsDeploy = 0.5;
    state.spoilers = 0.8;
    rig.setVisible(true);
    rig.update(state, 1 / 60, false);
    assert.ok(Math.abs(mat.uniforms.uThrottle.value - 0.92) < 1e-5);
    assert.ok(Math.abs(mat.uniforms.uReverser.value - 0.75) < 1e-5);
    assert.ok(Math.abs(mat.uniforms.uAileron.value - 0.6) < 1e-5);
    assert.ok(Math.abs(mat.uniforms.uElevator.value + 0.4) < 1e-5);
    assert.ok(Math.abs(mat.uniforms.uFlapDeploy.value - 0.5) < 1e-5);

    assert.match(mat.vertexShader, /mode == 16\.0/);
    assert.match(mat.vertexShader, /mode == 17\.0/);
    assert.match(mat.vertexShader, /mode == 18\.0/);
    assert.match(mat.vertexShader, /mode == 19\.0/);
    const wingFlexGuard = mat.vertexShader.match(/if\s*\(mode == 0\.0[^\n]+\)/)?.[0] ?? '';
    assert.doesNotMatch(wingFlexGuard, /16\.0|17\.0|18\.0|19\.0/, 'cockpit controls must stay rigidly attached to flight deck, never wing-flexed');
  } finally {
    rig.dispose();
  }
});

test('Wave C (Interactive 3D Cockpit Panels): analytical ray-quad hitTest picks all 4 panels and ignores misses/hidden', async () => {
  const { createEnv, buildPlayerAirlinerRig, COCKPIT_PANELS } = await loadWaveCModules();
  const env = createEnv();
  const rig = buildPlayerAirlinerRig(env);
  try {
    const state = createAirlinerCruiseState({ x: 0, y: 600, z: 0 }, 0, 0, () => 40);
    state.cameraMode = 'cockpit';
    state.yawDeg = 35;
    state.pitchDeg = -2;
    state.bankDeg = 0;

    rig.setVisible(false);
    rig.update(state, 1 / 60, true);
    const cam = new THREE.PerspectiveCamera(48, 16 / 9, 0.25, 20000);
    const cockpitGroup = rig.group.getObjectByName('airliner-cockpit');
    assert.ok(cockpitGroup);
    rig.group.updateMatrixWorld(true);
    const eyeWorld = new THREE.Vector3(0, 0, 0).applyMatrix4(cockpitGroup.matrixWorld);
    const fwdWorld = new THREE.Vector3(0, -0.05, -10).applyMatrix4(cockpitGroup.matrixWorld);
    cam.position.copy(eyeWorld);
    cam.lookAt(fwdWorld);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    assert.equal(rig.hitTestCockpitPanel(0, 0, cam), null, 'hidden rig must not hit any panel');

    rig.setVisible(true);
    rig.update(state, 1 / 60, true);
    rig.group.updateMatrixWorld(true);

    for (const panel of COCKPIT_PANELS) {
      const panelCenterWorld = new THREE.Vector3(panel.cx, panel.cy, panel.cz).applyMatrix4(cockpitGroup.matrixWorld);
      const proj = panelCenterWorld.clone().project(cam);
      const hit = rig.hitTestCockpitPanel(proj.x, proj.y, cam);
      assert.equal(hit, panel.id, `ray aimed at ${panel.id} center (${proj.x.toFixed(3)}, ${proj.y.toFixed(3)}) must hit '${panel.id}', got '${hit}'`);
    }

    const skyWorld = new THREE.Vector3(0, 0.25, -1.8).applyMatrix4(cockpitGroup.matrixWorld);
    const skyProj = skyWorld.project(cam);
    assert.equal(rig.hitTestCockpitPanel(skyProj.x, skyProj.y, cam), null, 'open windshield sky must miss all panels');

    // Ray coming from BEHIND the display quad must be rejected (front-face only!)
    const backCam = new THREE.PerspectiveCamera(48, 16 / 9, 0.25, 20000);
    const backPos = new THREE.Vector3(0, -0.388, -3.5).applyMatrix4(cockpitGroup.matrixWorld);
    const mcpPos = new THREE.Vector3(0, -0.388, -1.746).applyMatrix4(cockpitGroup.matrixWorld);
    backCam.position.copy(backPos);
    backCam.lookAt(mcpPos);
    backCam.updateMatrixWorld(true);
    backCam.updateProjectionMatrix();
    assert.equal(rig.hitTestCockpitPanel(0, 0, backCam), null, 'backface ray from behind MCP must not hit');

    state.cameraMode = 'chase';
    rig.update(state, 1 / 60, true);
    assert.equal(rig.hitTestCockpitPanel(0, -0.4, cam), null, 'chase mode must not hit cockpit panels');
  } finally {
    rig.dispose();
  }
});

test('Wave C (Living Airport Aprons): GSE & Kansai ITM/KIX/UKB gate stands merge with 0 extra draw calls & valid geometry', async () => {
  const { createEnv, buildKansaiAirports } = await loadWaveCModules();
  const env = createEnv();
  const airports = buildKansaiAirports(env, () => 12);
  let meshCount = 0;
  let totalTris = 0;
  airports.traverse((obj) => {
    if (obj.isMesh) {
      meshCount += 1;
      const pos = obj.geometry.getAttribute('position');
      assert.ok(pos && pos.count > 0);
      totalTris += pos.count / 3;
      for (let i = 0; i < Math.min(pos.count, 300); i++) {
        assert.ok(Number.isFinite(pos.getX(i)) && Number.isFinite(pos.getY(i)) && Number.isFinite(pos.getZ(i)));
      }
    }
  });
  assert.ok(meshCount > 0 && meshCount <= 12, `Kansai airport cluster mesh count must stay compact (0 extra draw calls), got ${meshCount}`);
  assert.ok(totalTris > 5000, `Kansai airports should include runways, markings, gate stands & GSE, got ${Math.round(totalTris)} tris`);

  const src = fs.readFileSync(path.resolve('src/scripts/hero/airports.ts'), 'utf8');
  assert.match(src, /function pushGateSupportEquipment\(/);
  assert.match(src, /function pushKansaiApronGateRow\(/);
  const kansaiCalls = src.match(/pushKansaiApronGateRow\(/g) ?? [];
  assert.ok(kansaiCalls.length >= 5, `expected declaration + 4 Kansai apron rows (KIX T1/T2, ITM, UKB), got ${kansaiCalls.length}`);
  const gseCalls = src.match(/pushGateSupportEquipment\(/g) ?? [];
  assert.ok(gseCalls.length >= 3, `expected declaration + Kansai & nationwide terminal calls, got ${gseCalls.length}`);
});

test('Wave C (Scene Wiring): clickable 3D cockpit panels, render-origin picker & hover hygiene in scene.ts', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(src, /hitTestCockpitPanelInRenderSpace/);
  assert.match(src, /tryActivateCockpitPanelAt/);
  assert.match(src, /airlinerEfbNightOverride/);
  assert.match(src, /setCockpitHoverCursor/);
  assert.match(src, /!prevSteer\.moved/);
  const airSrc = fs.readFileSync(path.resolve('src/scripts/hero/airports.ts'), 'utf8');
  assert.match(airSrc, /const apronF:\s*LocalFrame\s*=\s*\{\s*\.\.\.f,\s*cy:\s*0\.02\s*\}/);
});
