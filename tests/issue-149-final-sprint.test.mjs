import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  classifyDemHeights,
  WATER_MASK_LAND,
  WATER_MASK_LAKE,
} from '../src/scripts/hero/nationwide-dem-math.ts';
import {
  buildNationwideLandmarkRaw,
} from '../src/scripts/hero/nationwide-landmarks.worker.ts';
import {
  buildNationwideLandmarkColliders,
  getNationwideLandmarkSpec,
  isNearNationwideLandmark,
} from '../src/scripts/hero/nationwide-landmarks.ts';
import { createFujiSeaOfClouds } from '../src/scripts/hero/fuji-sea-of-clouds.ts';
import {
  ATLAS_MAX_SPAN_M,
  ATLAS_MIN_SPAN_M,
  ATLAS_REGION_PRESETS,
  ATLAS_SPOT_MARKERS,
  DEFAULT_MINIMAP_MARKERS,
  panAtlasViewportBy,
  worldToMinimap,
  minimapToWorld,
  zoomAtlasViewportAt,
} from '../src/scripts/hero/minimap.ts';
import {
  HERO_SPOT_GROUPS,
  NATIONWIDE_VIEW_MARKERS,
  VIEWS,
} from '../src/scripts/hero/views.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { effectBudgetForTier } from '../src/scripts/hero/adaptive-quality.ts';

function readHero(relPath) {
  return readFileSync(new URL(`../src/scripts/hero/${relPath}`, import.meta.url), 'utf8');
}

test('classifyDemHeights detects basin-bordered constant-elevation inland lakes without false positives', () => {
  const size = 128;

  // 1. Elevated inland lake basin (e.g. Lake Motosu 900.0 m surrounded by rising crater slopes)
  const lakeGrid = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - 64;
      const dy = y - 64;
      const r = Math.hypot(dx, dy);
      lakeGrid[y * size + x] = r <= 24 ? 900.0 : 900.0 + (r - 24) * 3.5;
    }
  }
  const lakeRes = classifyDemHeights(lakeGrid, size);
  assert.equal(lakeRes.hasWater, true, 'Basin-bordered elevated lake sets hasWater');
  assert.equal(lakeRes.waterMask[64 * size + 64], WATER_MASK_LAKE, 'Lake center marked WATER_MASK_LAKE');
  assert.equal(lakeRes.waterMask[4 * size + 4], WATER_MASK_LAND, 'Surrounding slope remains WATER_MASK_LAND');

  // 2. Lowland flat alluvial plain (< 15 m) stays land
  const lowland = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - 64, y - 64);
      lowland[y * size + x] = r <= 24 ? 8.0 : 8.0 + (r - 24) * 1.5;
    }
  }
  const lowRes = classifyDemHeights(lowland, size);
  assert.equal(lowRes.waterMask[64 * size + 64], WATER_MASK_LAND, 'Lowland flat plain stays WATER_MASK_LAND');

  // 3. Entire constant-elevation synthetic grid (no shoreline border) stays land
  const constantTile = new Float32Array(size * size).fill(724.5);
  const constRes = classifyDemHeights(constantTile, size);
  assert.equal(constRes.waterMask[64 * size + 64], WATER_MASK_LAND, 'Uniform synthetic grid stays WATER_MASK_LAND');

  // 4. Elevated flat mesa surrounded by dropping terrain (borderHigher < 60%) stays land
  const mesa = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - 64, y - 64);
      mesa[y * size + x] = r <= 24 ? 500.0 : Math.max(50, 500.0 - (r - 24) * 4.0);
    }
  }
  const mesaRes = classifyDemHeights(mesa, size);
  assert.equal(mesaRes.waterMask[64 * size + 64], WATER_MASK_LAND, 'Elevated mesa stays WATER_MASK_LAND');
});

test('all 4 new Mt. Fuji landmarks build within triangle budget, provide colliders, and exclude meadow/camera zones', () => {
  const fujiIds = [
    'kawaguchiko-lawson',
    'hakone-heiwa-torii',
    'fuji-honcho-street',
    'fuji-shinkansen-viaduct',
  ];
  for (const id of fujiIds) {
    const spec = getNationwideLandmarkSpec(id);
    assert.ok(spec, `spec exists for ${id}`);
    const raw = buildNationwideLandmarkRaw(id);
    const tris = raw.indices.length / 3;
    assert.ok(tris > 100 && tris < 14000, `${id} triangle count ${tris} within (100, 14000)`);
    const colliders = buildNationwideLandmarkColliders(id, 500);
    assert.ok(colliders.length >= 1, `${id} emits colliders`);
    assert.equal(isNearNationwideLandmark(spec.wx, spec.wz), true, `${id} center excluded from MVT`);
  }

  // Verify fuji-shinkansen-viaduct south-side cosmos meadow & camera zone (42 m south) is excluded
  const shinkSpec = getNationwideLandmarkSpec('fuji-shinkansen-viaduct');
  assert.equal(
    isNearNationwideLandmark(shinkSpec.wx, shinkSpec.wz + 42),
    true,
    'Shinkansen cosmos meadow & camera spot 42 m south must be excluded from MVT buildings/viaducts',
  );
  assert.equal(
    isNearNationwideLandmark(shinkSpec.wx, shinkSpec.wz + 75),
    true,
    'Shinkansen south camera buffer (75 m south) must be excluded',
  );
});

test('createFujiSeaOfClouds tracks altitude/distance visibility, isolates warmup geometry, and disposes cleanly', () => {
  const env = createEnv();
  env.uSunDir.value.set(0.85, 0.08, 0.52).normalize();
  const clouds = createFujiSeaOfClouds(env);
  assert.equal(clouds.group.visible, false, 'starts hidden before update');

  const origin = { ox: 0, oz: 0, sx: 1, sy: 1 };
  const gotembaHigh = toLocal(35.345, 138.955);

  // Low altitude near Fuji -> hidden
  clouds.update(gotembaHigh.x, gotembaHigh.z, 900, origin);
  assert.equal(clouds.group.visible, false, 'hidden below 1420 m');

  // High altitude near Fuji -> visible
  clouds.update(gotembaHigh.x, gotembaHigh.z, 1780, origin);
  assert.equal(clouds.group.visible, true, 'visible above 1660 m near Mt. Fuji');

  // Forced intensity override
  clouds.setForcedIntensity(0.95);
  clouds.update(gotembaHigh.x, gotembaHigh.z, 1780, origin);
  assert.equal(clouds.group.visible, true);
  clouds.setForcedIntensity(0);
  clouds.update(gotembaHigh.x, gotembaHigh.z, 1780, origin);
  assert.equal(clouds.group.visible, false);
  clouds.setForcedIntensity(null);

  // Warmup group uses its own disposable plane geometry without harming live ring geometry
  const warmup = clouds.getWarmupGroup();
  const liveMesh = clouds.group.children[0];
  const warmMesh = warmup.children[0];
  assert.notEqual(warmMesh.geometry, liveMesh.geometry, 'warmup geometry must not alias live ring geometry');
  warmMesh.geometry.dispose();
  assert.ok(liveMesh.geometry.attributes.position.count > 100, 'live ring geometry survives warmup dispose');

  clouds.dispose();
  assert.equal(clouds.group.visible, false);
  assert.equal(clouds.group.children.length, 0);
});

test('Interactive Japan Atlas exports 79 spot markers, 8 presets, and cursor-anchored zoom/pan math', () => {
  assert.equal(DEFAULT_MINIMAP_MARKERS.length, 24, 'compact minimap preserves 24 markers');
  assert.equal(ATLAS_SPOT_MARKERS.length, 80, 'expanded Japan Atlas exposes 80 spot markers (56 nationwide + 21 Kansai + 3 Kansai airports)');
  const uniqueIds = new Set(ATLAS_SPOT_MARKERS.map((m) => m.id));
  assert.equal(uniqueIds.size, ATLAS_SPOT_MARKERS.length, 'Atlas marker IDs are unique');

  const spotlightViews = [
    'mtFuji',
    'kawaguchikoLawson',
    'fujiHoncho',
    'hakoneTorii',
    'fujiBenifuji',
    'fujiShinkansen',
    'fujiUnkai',
    'asakusa',
    'shirakawago',
    'matsumotoCastle',
    'kanazawa',
    'goryokaku',
    'hiroshimaDome',
    'matsuyama',
    'sakurajima',
    'tokyoStation',
    'kamakuraDaibutsu',
    'nikkoToshogu',
    'otaruCanal',
    'ginzanOnsen',
    'iseJingu',
    'kurashiki',
    'izumoTaisha',
    'kumamotoCastle',
    'tsunoshima',
    'matsushima',
    'hirosakiCastle',
    'bieiBluePond',
    'enoshima',
    'kamikochi',
    'takayama',
    'nachiFalls',
    'setoOhashi',
    'takachihoGorge',
    'capeManzamo',
  ];
  for (const key of spotlightViews) {
    assert.ok(VIEWS[key], `VIEWS includes ${key}`);
    assert.ok(NATIONWIDE_VIEW_MARKERS.some((m) => m.key === key), `NATIONWIDE_VIEW_MARKERS includes ${key}`);
    assert.ok(ATLAS_SPOT_MARKERS.some((m) => m.viewKey === key), `ATLAS_SPOT_MARKERS includes ${key}`);
    assert.ok(
      HERO_SPOT_GROUPS.some((g) => g.options.some((o) => o.value === key)),
      `HERO_SPOT_GROUPS includes ${key}`,
    );
  }

  for (const preset of ['japan', 'fuji', 'kanto', 'kansai', 'hokkaido', 'tohoku', 'chugoku', 'kyushu']) {
    assert.ok(ATLAS_REGION_PRESETS[preset], `ATLAS_REGION_PRESETS includes ${preset}`);
  }

  // Cursor-anchored zoom must keep the world point under (px, py) stationary
  const vp = {
    centerX: ATLAS_REGION_PRESETS.fuji.centerX,
    centerZ: ATLAS_REGION_PRESETS.fuji.centerZ,
    spanM: 120_000,
    width: 800,
    height: 600,
  };
  const anchorPx = 560;
  const anchorPy = 210;
  const worldBefore = minimapToWorld(anchorPx, anchorPy, vp);
  const zoomed = zoomAtlasViewportAt(vp, anchorPx, anchorPy, 0.5);
  assert.equal(zoomed.spanM, 60_000);
  const projectedAfter = worldToMinimap(worldBefore.x, worldBefore.z, zoomed);
  assert.ok(Math.abs(projectedAfter.px - anchorPx) < 1e-3, 'cursor X stays anchored after zoom');
  assert.ok(Math.abs(projectedAfter.py - anchorPy) < 1e-3, 'cursor Y stays anchored after zoom');

  // Span clamps strictly to [ATLAS_MIN_SPAN_M, ATLAS_MAX_SPAN_M]
  const minClamped = zoomAtlasViewportAt(vp, 400, 300, 1e-4);
  assert.equal(minClamped.spanM, ATLAS_MIN_SPAN_M);
  const maxClamped = zoomAtlasViewportAt(vp, 400, 300, 1e4);
  assert.equal(maxClamped.spanM, ATLAS_MAX_SPAN_M);

  // Pan shifts center opposite to drag vector
  const panned = panAtlasViewportBy(vp, 60, -30);
  assert.ok(panned.centerX < vp.centerX, 'dragging right shifts centerX west');
  assert.ok(panned.centerZ > vp.centerZ, 'dragging up shifts centerZ south');
});

test('Sprint perf, warmup, MVT viaduct exclusion, and nationwide planar reflection invariants hold in source', () => {
  const postSrc = readHero('post.ts');
  assert.match(postSrc, /hiddenNodes/, 'post.prepare reveals hidden descendants before compileAsync');

  const cityMatSrc = readHero('city-materials.ts');
  assert.match(cityMatSrc, /new THREE\.InstancedMesh/, 'city-materials wraps instanced fade materials in InstancedMesh for warmup');

  const waterSrc = readHero('water.ts');
  assert.match(waterSrc, /#ifdef WATER_TIDAL_SEA/, 'water.ts gates seaSurface behind WATER_TIDAL_SEA');

  const nwCitySrc = readHero('nationwide-city.ts');
  const waterMatIdx = nwCitySrc.indexOf('function createNationwideWaterMaterial');
  const beaconMatIdx = nwCitySrc.indexOf('function createSkylineBeaconMaterial');
  assert.ok(waterMatIdx > 0 && beaconMatIdx > waterMatIdx);
  const nwWaterSrc = nwCitySrc.slice(waterMatIdx, beaconMatIdx);
  assert.match(nwWaterSrc, /uReflectPass > 0\.5 \? vec4\(2\.0, 2\.0, 2\.0, 1\.0\)/, 'nationwide-city MVT water culls in vertex shader during reflection pass (Early-Z pure)');
  assert.doesNotMatch(nwWaterSrc, /\bdiscard\s*;/, 'nationwide-city MVT water preserves zero fragment discard');
  assert.match(nwWaterSrc, /textureLod\(uPlanarTex, pUv, 0\.0\)/, 'nationwide-city MVT water samples uPlanarTex planar reflection');

  const nwCityMathSrc = readHero('nationwide-city-math.ts');
  assert.match(nwCityMathSrc, /activeRoadExcluded &&\s*\(activeRoadExcluded\(info\.centerWx \+ \(sx0 \+ sx1\) \* 0\.5/, 'nationwide-city-math excludes MVT road/viaduct sub-steps inside landmark dioramas');
  assert.match(nwCityMathSrc, /let trafficExcluded = false;[\s\S]*for \(let s = 0; s < subSteps; s\+\+\)/, 'nationwide-city-math sub-samples MVT traffic headlight exclusions along long segments');
  assert.match(nwCityMathSrc, /overlapsBox/, 'nationwide-city-math provides O(1) tile-level AABB exclusion skip');

  const sceneSrc = readHero('scene.ts');
  assert.match(sceneSrc, /function needsFlightShadowShift/, 'scene.ts guards mid-flight shadow region shifts');
  assert.match(sceneSrc, /lastNwLandmarksKey/, 'scene.ts tracks mounted nationwide landmark IDs for reflection refresh');
  assert.match(sceneSrc, /waterReflection\.markDirty\(\)/, 'scene.ts refreshes reflection via lightweight markDirty() without FBO disposal churn');
  assert.match(sceneSrc, /suppressLowCumulusForUnkai/, 'scene.ts suppresses stray eye-level cumulus during fujiUnkai');
  assert.match(sceneSrc, /clouds\.withLowLayerSuppressed\(suppressLowCumulusForUnkai/, 'scene.ts suppresses low cumulus via clouds.withLowLayerSuppressed');
  const cloudsSrc = readHero('clouds.ts');
  assert.match(cloudsSrc, /columns\.uniforms\.uColumnsReady\.value = false/, 'clouds.withLowLayerSuppressed disables baked cloud columns on WebGL2 path');
  assert.match(sceneSrc, /awaitNationwideWarmup\(nwBundle\)/, 'scene.ts awaits nationwide shader warmup in startScenicFlightPlan');

  const homeSrc = readHero('home.ts');
  assert.match(homeSrc, /ATLAS_CATEGORY_LABELS/, 'home.ts translates Atlas category pills on dynamic language switch');
  assert.match(homeSrc, /ATLAS_PRESET_LABELS/, 'home.ts translates Atlas preset buttons on dynamic language switch');

  const labelsSrc = readHero('labels.ts');
  for (const key of ['kawaguchikoLawson', 'fujiHoncho', 'hakoneTorii', 'fujiBenifuji', 'fujiShinkansen', 'fujiUnkai']) {
    assert.ok(labelsSrc.includes(`${key}:`), `labels.ts NATIONWIDE_PIN_STYLE includes ${key}`);
  }

  // Tier 3 runs crisp native DPR without 2x MSAA resolve overhead while Ultra preserves 4x MSAA
  assert.equal(effectBudgetForTier(3).msaaSamples, 0);
  assert.equal(effectBudgetForTier(4).msaaSamples, 4);
});

test('Atlas spot return reopens saved map frame instead of snapping back to Kyoto, and worldJumpView anchors local exit', async () => {
  const { mountMinimap } = await import('../src/scripts/hero/minimap.ts');
  const attrs = new Map();
  const classes = new Set();
  const noop = () => {};
  const ctx = {
    setTransform: noop, clearRect: noop, fillRect: noop, strokeRect: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arc: noop,
    quadraticCurveTo: noop, fill: noop, stroke: noop, save: noop, restore: noop,
    translate: noop, rotate: noop, scale: noop, clip: noop, setLineDash: noop,
    measureText: (t) => ({ width: String(t).length * 7 }),
    fillText: noop, strokeText: noop, createPattern: () => null,
    createRadialGradient: () => ({ addColorStop: noop }),
  };
  const canvas = {
    width: 600, height: 420, style: {},
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 420 }),
    addEventListener: noop, removeEventListener: noop,
  };
  const toggleBtn = {
    tagName: 'DIV',
    getAttribute: (k) => (k === 'role' ? 'application' : attrs.get(k) ?? null),
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: noop, removeEventListener: noop,
    querySelector: (sel) => (sel === 'canvas' ? canvas : null),
    title: '',
  };
  const textEl = () => ({ textContent: '', hidden: false, dataset: {} });
  const container = {
    dataset: {},
    inert: false,
    classList: {
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, v),
    querySelector: (sel) => {
      if (sel === 'canvas') return canvas;
      if (sel === '[data-minimap-toggle]') return toggleBtn;
      if (sel === '[data-minimap-primary]' || sel === '[data-minimap-secondary]' || sel === '.minimap-place') return textEl();
      return null;
    },
  };
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const ctrl = mountMinimap(container, { expanded: true, initialMode: 'japan', reducedMotion: () => true });
  try {
    ctrl.setVisible(true);
    ctrl.focusPreset('fuji');
    const fujiVp = ctrl.getViewport();
    assert.ok(fujiVp.spanM < 120_000, 'Fuji preset zooms in before collapse');

    // Collapse Atlas, then reopen with preserveFrame: true -> restores saved Fuji viewport
    ctrl.setExpanded(false, { mode: 'local' });
    ctrl.setExpanded(true, { mode: 'japan', preserveFrame: true });
    const restoredVp = ctrl.getViewport();
    assert.ok(Math.abs(restoredVp.centerX - fujiVp.centerX) < 1, 'restored centerX matches saved Atlas frame');
    assert.ok(Math.abs(restoredVp.centerZ - fujiVp.centerZ) < 1, 'restored centerZ matches saved Atlas frame');
    assert.ok(Math.abs(restoredVp.spanM - fujiVp.spanM) < 1, 'restored spanM matches saved Atlas frame');

    // Reopen WITHOUT preserveFrame -> resets cleanly to full Japan view
    ctrl.setExpanded(false, { mode: 'local' });
    ctrl.setExpanded(true, { mode: 'japan' });
    const resetVp = ctrl.getViewport();
    assert.ok(resetVp.spanM > 1_000_000, 'opening without preserveFrame resets to full Japan extent');
  } finally {
    ctrl.destroy();
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  const homeSrc = readHero('home.ts');
  assert.match(homeSrc, /let enteredViaAtlas = false;/);
  assert.match(homeSrc, /const handleSpotReturn = \(\) => \{[\s\S]*enteredViaAtlas[\s\S]*setAtlasOpen\(true, false, \{ preserveFrame: true \}\)/);
  assert.match(homeSrc, /地図に戻る/);
  assert.match(homeSrc, /Back to map/);

  const sceneSrc = readHero('scene.ts');
  assert.match(sceneSrc, /let worldJumpView: ViewDef \| null = null;/);
  assert.match(sceneSrc, /const returnToCurrentVantage = \(preferLocalIfFar: boolean\)/);
  assert.match(sceneSrc, /if \(worldJumpView\) \{\s*settleWorldJumpView\(worldJumpView\);/);
  assert.match(sceneSrc, /if \(!exploring\) \{\s*settleWorldJumpView\(jumpView\);/);
  assert.match(sceneSrc, /get worldJumpLabel\(\)/);
});

test('Review hardening: Cosmo Clock 21 rigid rotor split, Shibuya fx/grounding, Yurikamome deck, road exclusions & HUD sync', async () => {
  const { buildCosmoClock21Parts } = await import('../src/scripts/hero/nationwide-landmarks.worker.ts');
  const { createNationwideLandmarks, getNationwideLandmarkSpec } = await import('../src/scripts/hero/nationwide-landmarks.ts');
  const { createExclusionMatcher } = await import('../src/scripts/hero/nationwide-city-math.ts');
  const { SHINKANSEN_CORRIDORS } = await import('../src/scripts/hero/nationwide-living.ts');
  const { toLocal } = await import('../src/scripts/hero/geo.ts');

  // 1. Cosmo Clock 21 split static + rigid rotor centered cleanly at 63.0 m
  const { staticMesh, rotorMesh, rotorPivotY } = buildCosmoClock21Parts();
  assert.equal(rotorPivotY, 63.0, 'Cosmo Clock 21 rotor pivot matches exact hub center 63.0 m');
  assert.ok(staticMesh.indices.length > 0 && rotorMesh.indices.length > 0, 'both static and rotor meshes have geometry');
  let rotorMinY = Infinity;
  let rotorMaxY = -Infinity;
  for (let i = 1; i < rotorMesh.positions.length; i += 3) {
    if (rotorMesh.positions[i] < rotorMinY) rotorMinY = rotorMesh.positions[i];
    if (rotorMesh.positions[i] > rotorMaxY) rotorMaxY = rotorMesh.positions[i];
  }
  assert.ok(rotorMaxY + rotorPivotY >= 110 && rotorMaxY + rotorPivotY <= 113, `rotor top reaches ~112 m (got ${rotorMaxY + rotorPivotY})`);
  assert.ok(Math.abs(rotorMinY + rotorMaxY) <= 4.0, `rotor is symmetric around pivot y=0 (min=${rotorMinY}, max=${rotorMaxY})`);

  // Mounted Cosmo Clock 21 attaches a rotating child rotor mesh with shadow layer enabled
  const env = {
    uTime: { value: 2.0 },
    uCity: { value: 1.0 },
    uLit: { value: 1.0 },
    uClock: { value: 0.8 },
    uSpring: { value: 0 },
    uSummer: { value: 1 },
    uAutumn: { value: 0 },
    uSnow: { value: 0 },
  };
  const nwLandmarks = createNationwideLandmarks(env, { disableWorker: true });
  try {
    const spec = getNationwideLandmarkSpec('cosmo-clock-21');
    const origin = { ox: spec.wx, oz: spec.wz, sx: 1, sy: 1 };
    // Run enough frames to mount nearby Yokohama landmarks including cosmo-clock-21
    for (let f = 0; f < 10; f++) {
      nwLandmarks.update(spec.wx, spec.wz, origin, () => 0, 120);
    }
    const cosmoObj = nwLandmarks.group.children.find((c) => c.name === 'nationwide-landmark-cosmo-clock-21');
    assert.ok(cosmoObj, 'cosmo-clock-21 mounts cleanly');
    const rotorObj = cosmoObj.children.find((c) => c.name === 'nationwide-landmark-cosmo-clock-21-rotor');
    assert.ok(rotorObj, 'cosmo-clock-21 mounts independent rotating rotor child mesh');
    assert.equal(rotorObj.position.y, 63.0);
    assert.equal(rotorObj.layers.isEnabled(1), true, 'rotor participates in sun shadow pass');
    const r0 = rotorObj.rotation.z;
    env.uTime.value = 12.0;
    nwLandmarks.update(spec.wx, spec.wz, origin, () => 0, 120);
    assert.ok(Math.abs(rotorObj.rotation.z - r0) > 0.5, 'rotor rotates smoothly as uTime advances');
  } finally {
    nwLandmarks.dispose();
  }

  // 2. Yurikamome runs strictly inside Rainbow Bridge 798 m span on lower deck with parabolic camber
  const yurikamome = SHINKANSEN_CORRIDORS.find((c) => c.id === 'yurikamome-rainbow-bridge');
  assert.ok(yurikamome, 'yurikamome corridor exists');
  assert.ok(yurikamome.fixedDeckY >= 54 && yurikamome.fixedDeckY <= 55.5, 'Yurikamome base deck aligns with lower truss floor');
  assert.ok((yurikamome.fixedDeckCamberM ?? 0) >= 2.5, 'Yurikamome follows Rainbow Bridge midspan camber');
  const yStart = toLocal(yurikamome.waypoints[0][0], yurikamome.waypoints[0][1]);
  const yEnd = toLocal(yurikamome.waypoints[yurikamome.waypoints.length - 1][0], yurikamome.waypoints[yurikamome.waypoints.length - 1][1]);
  const ySpanM = Math.hypot(yEnd.x - yStart.x, yEnd.z - yStart.z);
  assert.ok(ySpanM >= 650 && ySpanM <= 795, `Yurikamome stays inside 798 m bridge span (got ${ySpanM.toFixed(1)} m)`);

  // 3. Exclusion matcher tile-level AABB overlapsBox fast-skip
  const matcher = createExclusionMatcher([{ wx: 1000, wz: -2000, rSq: 50 * 50 }], []);
  assert.equal(typeof matcher.overlapsBox, 'function');
  assert.equal(matcher.overlapsBox(1000, -2000, 150, 150), true);
  assert.equal(matcher.overlapsBox(1180, -2000, 150, 150), true);
  assert.equal(matcher.overlapsBox(5000, -2000, 150, 150), false);

  // 4. Shibuya QFRONT fx selectivity, 1.25 m pedestrian grounding, Escape on sweep spots & onAction reset
  const nwLandmarksSrc = readHero('nationwide-landmarks.ts');
  assert.match(nwLandmarksSrc, /effEmit > 2\.16 && effEmit < 2\.6/, 'QFRONT billboard fx excludes 109/lamps/headlights and beacons');
  const nwLivingSrc = readHero('nationwide-living.ts');
  assert.match(nwLivingSrc, /shibuyaBaseY \+ 1\.25 \+ curbLift \+ bobY/, 'Shibuya pedestrians ground cleanly on 1.25 m voxel asphalt');
  const homeSrc = readHero('home.ts');
  assert.match(homeSrc, /e\.key === 'Escape' && currentAtSpot\) handleSpotReturn\(\)/, 'Escape returns from both orbit and sweep spots');
  assert.match(homeSrc, /onAction:\s*\(target\)\s*=>\s*\{[\s\S]*enteredViaAtlas = false;/, '3D pin click resets enteredViaAtlas');
  assert.match(homeSrc, /demo\?\.worldJumpLabel/, 'home.ts syncs HUD/spotCard with scene local worldJumpLabel');

  // 5. Floating-origin modelMatrix guard across Kansai shaders, addFrozen ordering & winter canal water selectivity
  for (const fname of [
    'lights.ts',
    'cars.ts',
    'traffic-signal-heads.ts',
    'daimonji.ts',
    'islands.ts',
    'railways.ts',
    'ground-relief.ts',
    'regional-fireworks.ts',
    'voxel/voxel-vehicles.ts',
    'voxel/voxel-buildings.ts',
    'voxel/voxel-trees.ts',
    'voxel/voxel-tree-impostor.ts',
  ]) {
    const src = readHero(fname);
    assert.match(src, /modelMatrix/, `${fname} transforms coordinates through modelMatrix for floating-origin safety`);
  }
  const sceneSrc2 = readHero('scene.ts');
  assert.match(sceneSrc2, /const addFrozen =/, 'scene.ts mounts static nodes to parent before freezeStaticObject');
  assert.match(sceneSrc2, /bonfirePoints\.visible = renderOrigin\.inKansai/, 'scene.ts hides Daimonji bonfires outside Kansai');
  assert.match(sceneSrc2, /if \(basinLodDetail\) basinLodDetail\.visible = false;/, 'scene.ts hides Kyoto basin detail outside Kansai');

  const voxelShaderSrc = readHero('voxel/voxel-shader.ts');
  assert.match(voxelShaderSrc, /float isWaterSurface =[\s\S]*step\(baseAlbedo\.r, \.055\)[\s\S]*step\(baseAlbedo\.b, \.25\)/, 'voxel-shader preserves unfrozen dark water in winter snow without hitting painted roofs/trains/signs');
  assert.doesNotMatch(voxelShaderSrc, /\buHoriz\b/, 'voxel-shader uses defined uHorizon uniform (never uHoriz typo)');

  // 6. Round 2 fixes: bridge roadRadiusM gapless coverage, Tokaido Shinkansen behind Tokyo Station, Tsunoshima alignment & flight Atlas state
  const rainbowSpec = getNationwideLandmarkSpec('rainbow-bridge');
  assert.ok(rainbowSpec.exclusionPoints?.every((p) => (p.roadRadiusM ?? 0) >= 55), 'Rainbow Bridge exclusionPoints cover full 95 m spacing without MVT road holes');
  const tsunoSpec = getNationwideLandmarkSpec('tsunoshima-bridge');
  assert.ok(tsunoSpec.exclusionPoints?.every((p) => (p.roadRadiusM ?? 0) >= 55), 'Tsunoshima Bridge exclusionPoints cover full 100 m spacing without MVT road holes');
  const tokaido = SHINKANSEN_CORRIDORS.find((c) => c.id === 'tokaido-tokyo-yokohama');
  assert.ok(tokaido && tokaido.waypoints[0][1] >= 139.7683, 'Tokaido Shinkansen starts on Yaesu tracks east of Tokyo Station Marunouchi facade');
  assert.match(homeSrc, /if \(birdActive\) \{\s*\/\/ Warping while flying[\s\S]*clearAtlasWorldJump\(\);/, 'Atlas warp during Flight Mode clears stale atlasWorldJumpActive');

  // 7. Wave 4 guards: live waterfall (fxMode=7), Enoshima lighthouse (fxMode=8), winter deciduous frost, Hirosaki hana-ikada & Seto Ohashi rail/exclusions
  assert.match(nwLandmarksSrc, /else if \(fxMode == 7\. && vColor\.b > \.56/, 'Wave 4 live cascading waterfall gated on original vColor in else-if branch so winter trees never trigger waterfall shader');
  assert.match(nwLandmarksSrc, /fxMode != 7\./, 'Wave 4 waterfall always-lit emission skips clock-face double attenuation');
  assert.match(nwLandmarksSrc, /fxMode == 8\. && nightBlend > \.01 && vLocal\.y > 46\./, 'Wave 4 Enoshima Sea Candle lighthouse sweep runs post-calibration with beacon modulation');
  assert.match(nwLandmarksSrc, /uSnow \* \.88/, 'Wave 4 winter deciduous frost transition suppresses bright summer green in winter snow');
  assert.match(nwLandmarksSrc, /uLandmarkFx\.y > \.5 && uSpring > \.05/, 'Wave 4 Hirosaki Castle spring hana-ikada cherry-petal moat shader wired');
  const setoSpec = getNationwideLandmarkSpec('seto-ohashi');
  assert.ok(setoSpec.exclusionPoints?.every((p) => (p.roadRadiusM ?? 0) >= 55), 'Seto Ohashi exclusionPoints cover full 95 m spacing without MVT road holes');
  const marineLiner = SHINKANSEN_CORRIDORS.find((c) => c.id === 'seto-ohashi-marine-liner');
  assert.ok(marineLiner && marineLiner.fixedDeckY >= 59.2 && marineLiner.fixedDeckY <= 60.0, 'JR Marine Liner rides cleanly atop Seto Ohashi lower rail deck surface (59.4 m)');
});

test('Japan Atlas preserves orange prefecture hover highlight continuously across wheel zoom without flicker', async () => {
  const { readFileSync } = await import('node:fs');
  const { mountMinimap, worldToMinimap } = await import('../src/scripts/hero/minimap.ts');
  const kansaiJson = JSON.parse(readFileSync(new URL('../public/kansai/minimap.json', import.meta.url), 'utf8'));
  const japanJson = JSON.parse(readFileSync(new URL('../public/japan/minimap-japan.json', import.meta.url), 'utf8'));

  const listeners = new Map();
  const hoverEvents = [];
  const fillCallsPerFrame = [];
  let frameFills = [];
  let pendingRaf = null;
  let fillStyle = '';
  const ctx = {
    setTransform() {},
    clearRect() { frameFills = []; },
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    arc() {},
    quadraticCurveTo() {},
    stroke() {},
    fill() { frameFills.push(fillStyle); },
    fillText() {},
    strokeText() {},
    measureText: (t) => ({ width: String(t).length * 6 }),
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    setLineDash() {},
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = String(v); },
  };
  const canvas = {
    width: 480,
    height: 360,
    style: {},
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 480, height: 360 }),
    addEventListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: () => {},
  };
  const attrs = new Map();
  const classes = new Set();
  const toggleBtn = {
    tagName: 'DIV',
    getAttribute: (k) => (k === 'role' ? 'application' : attrs.get(k) ?? null),
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (sel) => (sel === 'canvas' ? canvas : null),
    title: '',
  };
  const textEl = () => ({ textContent: '', hidden: false, dataset: {} });
  const container = {
    dataset: {},
    inert: false,
    classList: {
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, v),
    querySelector: (sel) => {
      if (sel === 'canvas') return canvas;
      if (sel === '[data-minimap-toggle]') return toggleBtn;
      if (sel === '[data-minimap-primary]' || sel === '[data-minimap-secondary]' || sel === '.minimap-place') return textEl();
      return null;
    },
  };

  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.requestAnimationFrame = (cb) => {
    pendingRaf = cb;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => { pendingRaf = null; };
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).includes('japan') ? japanJson : kansaiJson),
  });

  const flushRaf = (t) => {
    if (!pendingRaf) return;
    const cb = pendingRaf;
    pendingRaf = null;
    cb(t);
    fillCallsPerFrame.push([...frameFills]);
  };
  const dispatch = (type, ev) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  const ctrl = mountMinimap(container, {
    expanded: true,
    initialMode: 'japan',
    reducedMotion: () => true,
    onHover: (hit) => hoverEvents.push(hit),
  });
  try {
    ctrl.setVisible(true);
    await new Promise((r) => setTimeout(r, 10));
    flushRaf(16);

    // Focus Kansai & hover an open point inside Kyoto Prefecture (away from markers)
    ctrl.focusPreset('kansai');
    flushRaf(32);
    const vp0 = ctrl.getViewport();
    const { px, py } = worldToMinimap(-12_000, -18_000, vp0);
    dispatch('pointermove', { clientX: px, clientY: py, pointerType: 'mouse' });
    flushRaf(48);

    // Orange prefecture hover tint (light theme: mix(#fdfaf2, rgb(227,154,45), 0.16) = rgb(249, 235, 210))
    const hasPrefHoverFill = (fills) => fills.some((f) => f === 'rgb(249, 235, 210)');
    assert.ok(hasPrefHoverFill(fillCallsPerFrame.at(-1)), 'initial hover draws orange prefecture highlight');

    // Scroll 6 consecutive zoom-in ticks while hovering Kyoto (crossing FINE_LOD_MAX_SPAN_M!)
    const hoverBeforeWheel = hoverEvents.length;
    for (let i = 0; i < 6; i++) {
      dispatch('wheel', {
        clientX: px,
        clientY: py,
        deltaY: -180,
        deltaMode: 0,
        preventDefault() {},
      });
      flushRaf(64 + i * 16);
      assert.ok(
        hasPrefHoverFill(fillCallsPerFrame.at(-1)),
        `wheel zoom frame ${i} must keep orange prefecture highlight continuously without flashing off`,
      );
    }
    const nullHoverDuringZoom = hoverEvents.slice(hoverBeforeWheel).filter((h) => h === null);
    assert.equal(nullHoverDuringZoom.length, 0, 'wheel zoom must not emit spurious onHover(null) flashes');
  } finally {
    ctrl.destroy();
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancelRaf;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
