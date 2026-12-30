import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { createItamiApproachState } from '../src/scripts/hero/airliner-flight.ts';
import { drawCockpitAtlas, extractCockpitDisplaySnapshot } from '../src/scripts/hero/cockpit-displays.ts';

let cachedBundlePromise = null;
async function loadSkyHaulModules() {
  if (!cachedBundlePromise) {
    cachedBundlePromise = (async () => {
      const cacheRoot = join(process.cwd(), 'node_modules', '.cache');
      mkdirSync(cacheRoot, { recursive: true });
      const dir = mkdtempSync(join(cacheRoot, 'skyhaul-wave-'));
      const outfile = join(dir, 'bundle.mjs');
      await esbuild.build({
        stdin: {
          contents: [
            'export { COCKPIT_PANELS, buildPlayerAirlinerRig } from "./src/scripts/hero/airliner-model.ts";',
            'export { buildKansaiAirports } from "./src/scripts/hero/airports.ts";',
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

test('SkyHaul 787 Dreamliner cabin window seat is lazy, stays past wing near plane, toggles cleanly and disposes', async () => {
  const { buildPlayerAirlinerRig, createEnv } = await loadSkyHaulModules();
  const env = createEnv();
  const rig = buildPlayerAirlinerRig(env);
  try {
    // Must stay strictly unallocated before entering wing camera mode (preserves <=18 rig draw calls)
    assert.equal(rig.group.getObjectByName('airliner-cabin-window'), undefined);

    const state = createItamiApproachState(() => 12, 'itm-32L', 2000, true);
    state.cameraMode = 'chase';
    rig.setVisible(true);
    rig.update(state, 1 / 60, false);
    assert.equal(rig.group.getObjectByName('airliner-cabin-window'), undefined);

    // Entering wing camera lazily mounts the sculpted 3D oval window frame & rain/reflection acrylic glass
    state.cameraMode = 'wing';
    rig.update(state, 1 / 60, false);
    const cabinWin = rig.group.getObjectByName('airliner-cabin-window');
    const frameMesh = rig.group.getObjectByName('airliner-cabin-window-frame');
    const glassMesh = rig.group.getObjectByName('airliner-cabin-window-glass');
    assert.ok(cabinWin && cabinWin.visible, 'cabin window group mounts visible in wing mode');
    assert.ok(frameMesh && frameMesh.isMesh, 'sculpted oval cabin window frame mesh exists');
    assert.ok(glassMesh && glassMesh.isMesh && glassMesh.material.transparent, 'transparent oval glass pane exists');
    assert.equal(frameMesh.material.customProgramCacheKey?.(), 'airliner-cabin-window-v1');
    assert.equal(glassMesh.material.customProgramCacheKey?.(), 'airliner-cabin-glass-v1');

    // Every vertex must sit strictly beyond wing camera near plane (0.62 m -> z <= -1.0 m)
    const fPos = frameMesh.geometry.getAttribute('position');
    assert.ok(fPos.count >= 200, `expected smooth 36-seg sculpted window shroud, got ${fPos.count} verts`);
    for (let i = 0; i < fPos.count; i++) {
      assert.ok(fPos.getZ(i) <= -1.0, `cabin window frame vertex z=${fPos.getZ(i)} must stay beyond 0.62 m near plane`);
    }
    // Verify true tall vertical portrait Dreamliner window opening (height > width!)
    const gPos = glassMesh.geometry.getAttribute('position');
    let maxGx = 0, maxGy = 0;
    for (let i = 0; i < gPos.count; i++) {
      maxGx = Math.max(maxGx, Math.abs(gPos.getX(i)));
      maxGy = Math.max(maxGy, Math.abs(gPos.getY(i)));
    }
    assert.ok(maxGy > maxGx * 1.25, `787 cabin window must be tall vertical portrait (ry=${maxGy.toFixed(3)} > 1.25*rx=${maxGx.toFixed(3)})`);

    // Switching back to chase hides the cabin window cleanly
    state.cameraMode = 'chase';
    rig.update(state, 1 / 60, false);
    assert.equal(cabinWin.visible, false);
  } finally {
    rig.dispose();
  }
  assert.equal(rig.group.getObjectByName('airliner-cabin-window'), undefined, 'dispose removes cabin window group');
});

test('SkyHaul Captain Left-Seat layout has exact 1:1 display aspect parity (zero stretch) and asymmetric center post', async () => {
  const { COCKPIT_PANELS } = await loadSkyHaulModules();
  const byId = Object.fromEntries(COCKPIT_PANELS.map((p) => [p.id, p]));
  // Captain's Left Seat: PFD centered ahead of Captain, ND/EICAS & MCP shifted right, EFB on close left sill
  assert.ok(Math.abs(byId.pfd.cx) <= 0.08, `Captain PFD must sit directly ahead of Captain (cx=${byId.pfd.cx})`);
  assert.ok(byId['nd-eicas'].cx > 0.30, `Inboard ND/EICAS must sit to Captain's right (cx=${byId['nd-eicas'].cx})`);
  assert.ok(byId.mcp.cx > 0.20, `MCP must sit shifted right of Captain (cx=${byId.mcp.cx})`);
  assert.ok(byId.efb.cx < -0.55, `Captain EFB must sit on left window sill (cx=${byId.efb.cx})`);

  // Exact 1:1 pixel-to-3D aspect ratio parity across all 4 display quads (<= 3% tolerance, zero horizontal stretch!)
  for (const p of COCKPIT_PANELS) {
    const quadAspect = p.w / p.h;
    const texPxW = (p.u1 - p.u0) * 1024;
    const texPxH = (p.v1 - p.v0) * 512;
    const texAspect = texPxW / texPxH;
    const ratio = quadAspect / texAspect;
    assert.ok(
      ratio >= 0.97 && ratio <= 1.03,
      `panel '${p.id}' must match 1:1 aspect ratio (quad=${quadAspect.toFixed(3)}, tex=${texAspect.toFixed(3)}, ratio=${ratio.toFixed(3)})`,
    );
  }
});

test('SkyHaul rebuilt 787 cockpit & PFD draw sky-arc roll scale, compass readout, warm floodlight & star-burst wingtip lights', () => {
  const airlinerSrc = readFileSync('src/scripts/hero/airliner-model.ts', 'utf8');
  assert.match(airlinerSrc, /glareOverhang/, 'rebuilt 787 cockpit includes contoured glareshield overhang');
  assert.match(airlinerSrc, /yokeTrimPlate/, 'rebuilt 787 yoke includes brushed-aluminum aileron trim scale');
  assert.match(airlinerSrc, /compassPod/, 'rebuilt 787 cockpit includes overhead standby compass housing');
  assert.match(airlinerSrc, /starH = exp\(-abs\(d\.y\) \* 34\.0\)/, 'exterior lights render crisp 4-point star-burst optical flare');
  assert.match(airlinerSrc, /float panelProx = smoothstep/, 'cockpit material applies warm under-glareshield night floodlight');

  const state = createItamiApproachState(() => 12, 'itm-32L', 2000, true);
  state.yawDeg = 278;
  state.bankDeg = 15;
  const snap = extractCockpitDisplaySnapshot(state, { runwayLabel: 'ITM 32L', locDots: null });
  const texts = [];
  const noop = () => {};
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    rect: noop,
    clip: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    translate: noop,
    rotate: noop,
    setLineDash: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    fillText(t) { texts.push(String(t)); },
  };
  drawCockpitAtlas(ctx, snap);
  assert.ok(texts.includes('278°'), 'PFD bottom compass strip draws live heading when outside ILS localizer');
});

test('SkyHaul airports differentiate winter plowed wet runways from snowy infields, add warm night concourses & curved taxiway fillets', async () => {
  const src = readFileSync('src/scripts/hero/airports.ts', 'utf8');
  assert.match(src, /float plowedWet = 0\.;/, 'airports shader differentiates plowed winter runways from snowy grass infield');
  assert.match(src, /vec3 warmConcourse = vec3\(1\.0, \.74, \.34\);/, 'night terminal glass renders warm golden-amber concourse bands');
  assert.match(src, /const pushTaxiFilletCurves =/, 'taxiway junctions generate smooth Bezier curved yellow lead-in/lead-out fillets');
  assert.match(src, /const holdRedPaint: RGB =/, 'runway holding positions include ICAO red painted asphalt warning boxes');

  // Verify Kansai airport cluster still merges cleanly with 0 extra draw calls & finite apron glow pools
  const { buildKansaiAirports, createEnv } = await loadSkyHaulModules();
  const env = createEnv();
  const grp = buildKansaiAirports(env, () => 12);
  let meshCount = 0;
  let hasGlowPools = false;
  grp.traverse((obj) => {
    if (obj.isMesh) {
      meshCount++;
      if (obj.material?.customProgramCacheKey?.() === 'airport-apron-glow-v1') {
        const p = obj.geometry.getAttribute('position');
        assert.ok(p && p.count > 120, `expected runway centerline + apron floodlight pools, got ${p?.count} verts`);
        hasGlowPools = true;
      }
    }
  });
  assert.ok(meshCount <= 12, `Kansai airport mesh count must stay <= 12 (0 extra draw calls), got ${meshCount}`);
  assert.equal(hasGlowPools, true, 'airport-apron-glow-v1 batched pool mesh must exist');
});
