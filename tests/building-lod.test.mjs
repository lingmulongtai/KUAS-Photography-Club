import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import * as THREE from 'three';
import {
  DEFAULT_FOCAL_PIXELS,
  buildingLodBudgetForTier,
  classifyPolyForFarLod,
  effectiveFarDistance,
  effectiveSteppedRadius,
  mergeFarBlockHouses,
  selectChunkFarLod,
  selectDetailRadiiSq,
  selectRoofLod,
  selectSacredFarLod,
  simplifyFootprintRing,
} from '../src/scripts/hero/building-lod.ts';
import { SACRED, buildSacredGeometry, buildSacredLodSteps, sacredMaterial } from '../src/scripts/kansai/sacred-models.ts';
import { finishSteps } from '../src/scripts/hero/task-yield.ts';

function loadHeroBuilders() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { buildCity } from './src/scripts/hero/buildings.ts';
        export { buildTiledOverview, overviewBatch } from './src/scripts/hero/south-overview.ts';
        export { buildLandmarks } from './src/scripts/hero/landmarks.ts';
        export { buildOsakaLandmarks } from './src/scripts/hero/osaka-landmarks.ts';
        export { createEnv } from './src/scripts/hero/env.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

test('buildingLodBudgetForTier grows monotonically across tiers 0..4', () => {
  const tiers = [0, 1, 2, 3, 4].map((t) => buildingLodBudgetForTier(t));
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(tiers[i].steppedNear > tiers[i - 1].steppedNear, `tier ${i} steppedNear grows`);
    assert.ok(tiers[i].steppedMaxAlt > tiers[i - 1].steppedMaxAlt, `tier ${i} steppedMaxAlt grows`);
    assert.ok(tiers[i].farDistance > tiers[i - 1].farDistance, `tier ${i} farDistance grows`);
    assert.ok(tiers[i].sacredNear > tiers[i - 1].sacredNear, `tier ${i} sacredNear grows`);
    assert.ok(tiers[i].detailMid >= tiers[i - 1].detailMid, `tier ${i} detailMid non-decreasing`);
    assert.ok(tiers[i].detailNear >= tiers[i - 1].detailNear, `tier ${i} detailNear non-decreasing`);
    assert.ok(tiers[i].neighborhoodFarTiles > tiers[i - 1].neighborhoodFarTiles, `tier ${i} neighborhoodFarTiles grows`);
  }
  assert.ok(tiers[0].steppedMaxAlt < 120, 'tier 0 drops sub-pixel stepped roofs at bird flight altitude');
  assert.equal(tiers[4].steppedNear, 1050, 'tier 4 keeps crisp stepped near radius without sub-pixel blowup');
});

test('selectRoofLod and selectChunkFarLod respond to altitude, focal length, and hysteresis without oscillation', () => {
  const t0 = buildingLodBudgetForTier(0);
  const t4 = buildingLodBudgetForTier(4);

  // Low walk on tier 0 keeps stepped roofs close up, switches to pitched at mid range, far beyond farDistance.
  assert.equal(selectRoofLod('pitched', 180, 180, 10, DEFAULT_FOCAL_PIXELS, t0), 'stepped');
  assert.equal(selectRoofLod('pitched', 900, 900, 10, DEFAULT_FOCAL_PIXELS, t0), 'pitched');
  assert.equal(selectRoofLod('pitched', 2200, 2200, 10, DEFAULT_FOCAL_PIXELS, t0), 'far');

  // At bird altitude (130 m AGL) on tier 0, stepped detail is sub-pixel even directly below.
  assert.equal(effectiveSteppedRadius(130, DEFAULT_FOCAL_PIXELS, t0, false), 0);
  assert.equal(selectRoofLod('pitched', 100, 164, 130, DEFAULT_FOCAL_PIXELS, t0), 'pitched');

  // Tier 4 still keeps stepped detail at 130 m AGL directly below.
  assert.ok(effectiveSteppedRadius(130, DEFAULT_FOCAL_PIXELS, t4, false) > 850);
  assert.equal(selectRoofLod('pitched', 100, 164, 130, DEFAULT_FOCAL_PIXELS, t4), 'stepped');

  // Zooming in (2x focalPixels) pushes both stepped and far thresholds outward.
  assert.ok(
    effectiveFarDistance(100, 2000, t0, false) > effectiveFarDistance(100, 1000, t0, false),
    'zoomed camera keeps higher LOD farther out',
  );

  // Hysteresis band prevents flip-flopping around the far threshold.
  const enterFar = effectiveFarDistance(120, DEFAULT_FOCAL_PIXELS, t0, false);
  const exitFar = effectiveFarDistance(120, DEFAULT_FOCAL_PIXELS, t0, true);
  assert.ok(exitFar < enterFar * 0.9, 'far threshold has a clean hysteresis band');
  const midBand = (enterFar + exitFar) * 0.5;
  assert.equal(selectChunkFarLod(false, midBand, 120, DEFAULT_FOCAL_PIXELS, t0), false);
  assert.equal(selectChunkFarLod(true, midBand, 120, DEFAULT_FOCAL_PIXELS, t0), true);
  assert.equal(selectChunkFarLod(false, enterFar + 10, 120, DEFAULT_FOCAL_PIXELS, t0), true);
  assert.equal(selectChunkFarLod(true, exitFar - 10, 120, DEFAULT_FOCAL_PIXELS, t0), false);
});

test('selectDetailRadiiSq and selectSacredFarLod attenuate cleanly at bird altitude on tier 0', () => {
  const t0 = buildingLodBudgetForTier(0);
  const t3 = buildingLodBudgetForTier(3);

  const walkDetail = selectDetailRadiiSq(10, DEFAULT_FOCAL_PIXELS, t0, 0.85);
  const birdDetail = selectDetailRadiiSq(140, DEFAULT_FOCAL_PIXELS, t0, 0.85);
  assert.ok(walkDetail.nearSq > 150 * 150, 'walk keeps nearby balconies');
  assert.equal(birdDetail.nearSq, 0, 'tier 0 hides sub-pixel balconies from 140 m bird altitude');
  assert.ok(birdDetail.midSq < walkDetail.midSq * 0.5, 'mid rooftop clutter shrinks substantially at altitude');

  const highGpuBird = selectDetailRadiiSq(140, DEFAULT_FOCAL_PIXELS, t3, 1.0);
  assert.ok(highGpuBird.nearSq > 0 && highGpuBird.midSq > birdDetail.midSq, 'tier 3 preserves far more aerial detail');

  assert.equal(selectSacredFarLod(false, 380, 10, DEFAULT_FOCAL_PIXELS, t0), false);
  assert.equal(selectSacredFarLod(false, 380, 140, DEFAULT_FOCAL_PIXELS, t0), true);
  assert.equal(selectSacredFarLod(false, 380, 140, DEFAULT_FOCAL_PIXELS, t3), false);
});

test('mergeFarBlockHouses chain-merges adjoining row houses while keeping streets and protected buildings intact', () => {
  const make = (x, z, props = {}) => ({
    b: { x, z, w: 10, d: 7, h: 7, ground: 0, kind: 0, angle: 0, ...props },
    y: 50,
    seed: (x + 100) / 1000,
  });
  // Three adjoining machiya in a row (1 m alley between each) + one across a 6 m street.
  const row = [make(0, 0), make(11, 0), make(22, 0), make(38, 0)];
  const merged = mergeFarBlockHouses(row, () => false);
  assert.equal(merged.length, 2, 'three touching houses merge into one block while 6 m street stays open');
  assert.ok(merged[0].b.w >= 30 && merged[0].b.w <= 34);

  // Protected facades are never merged away.
  const protectedRes = mergeFarBlockHouses([make(0, 0), make(11, 0)], (b) => b.x === 0);
  assert.equal(protectedRes.length, 2);
});

test('classifyPolyForFarLod separates compact footprints from large concave complexes and simplifyFootprintRing trims collinear vertices', () => {
  // Compact 20x12 rotated rectangle with extra collinear edge points.
  const rect = new Float32Array([
    0, 0, 10, 0, 20, 0, 20, 6, 20, 12, 10, 12, 0, 12, 0, 6,
  ]);
  const clsRect = classifyPolyForFarLod(rect);
  assert.equal(clsRect.compact, true);
  assert.ok(Math.abs(clsRect.w - 20) < 0.01 && Math.abs(clsRect.d - 12) < 0.01);
  assert.ok(clsRect.fillRatio > 0.98);

  // Large U-shaped courtyard building (60x60 outer, 40x40 inner court removed -> fill ratio < 0.6).
  const uShape = new Float32Array([
    0, 0, 30, 0, 60, 0,
    60, 30, 60, 60,
    50, 60, 50, 20,
    10, 20, 10, 60,
    0, 60, 0, 30,
  ]);
  const clsU = classifyPolyForFarLod(uShape);
  assert.equal(clsU.compact, false, 'large U-shaped building keeps extruded courtyard silhouette');
  assert.ok(clsU.fillRatio < 0.68);

  const simplified = simplifyFootprintRing(uShape, 2.0);
  assert.ok(simplified.length < uShape.length, 'collinear mid-edge vertices removed');
  assert.ok(simplified.length >= 12, 'U-shape retains its courtyard corners');
});

test('sacred far silhouette LOD cuts >85% of triangles while preserving height, skirt, and palette', () => {
  const ground = () => 40;
  const samples = [
    { x: 0, z: 0, w: 24, d: 16, h: 16, angle: 0.2, kind: SACRED.temple, seed: 0.3 },
    { x: 40, z: 10, w: 14, d: 10, h: 11, angle: 0.5, kind: SACRED.shrineVermilion, seed: 0.4 },
    { x: 80, z: 20, w: 10, d: 10, h: 32, angle: 0, kind: SACRED.pagoda, seed: 0.6 },
    { x: 120, z: 0, w: 12, d: 6, h: 11, angle: 0.1, kind: SACRED.gate, seed: 0.7 },
    { x: 160, z: 0, w: 9, d: 1.5, h: 8, angle: 0, kind: SACRED.torii, seed: 0.2 },
  ];
  const full = buildSacredGeometry(samples, ground, 'full');
  const far = buildSacredGeometry(samples, ground, 'far');
  assert.ok(full && far);
  const fullTris = full.getAttribute('position').count / 3;
  const farTris = far.getAttribute('position').count / 3;
  assert.ok(farTris < fullTris * 0.15, `expected far tris (${farTris}) < 15% of full (${fullTris})`);

  const mat = sacredMaterial({});
  const lod = finishSteps(buildSacredLodSteps(samples, ground, mat));
  assert.equal(lod.group.children.length, 2, 'one near/far pair for single 1 km block');
  const [nearMesh, farMesh] = lod.group.children;
  // Close walk view activates full detail; distant view switches to far silhouette.
  lod.updateLod({ x: 80, y: 50, z: 10 }, { tier: 0, focalPixels: 1000, groundY: 40 });
  assert.equal(nearMesh.visible, true);
  assert.equal(farMesh.visible, false);
  lod.updateLod({ x: 2500, y: 180, z: 10 }, { tier: 0, focalPixels: 1000, groundY: 40 });
  assert.equal(nearMesh.visible, false);
  assert.equal(farMesh.visible, true);

  full.dispose();
  far.dispose();
  nearMesh.geometry.dispose();
  farMesh.geometry.dispose();
  mat.dispose();
});

test('buildCity switches distant chunks to 6-tri farBox with smooth dithered cross-fade', () => {
  const { buildCity, createEnv } = loadHeroBuilders();
  const env = createEnv();
  const data = {
    boxes: [
      { x: 0, z: 0, w: 10, d: 7, h: 7, angle: 0, ground: 0, kind: 0 },
      { x: 11, z: 0, w: 10, d: 7, h: 7, angle: 0, ground: 0, kind: 0 },
      { x: 30, z: 0, w: 18, d: 14, h: 22, angle: 0, ground: 0, kind: 1 },
    ],
    polys: [
      { ring: new Float32Array([60, 0, 74, 0, 74, 12, 60, 12]), h: 15, ground: 0, kind: 1 },
    ],
  };
  const city = buildCity(env, { height: () => 0 }, data, () => true, 1);

  // Far away at tier 0 bird altitude with dt > 0 starts a complementary dithered cross-fade.
  const changed = city.updateLod({ x: 3000, y: 160, z: 0 }, 0, undefined, { tier: 0, focalPixels: 1000, groundY: 0, dt: 0.05 });
  assert.equal(changed, true);
  const fadingMeshes = city.group.children.filter((m) => m.isMesh && m.visible && m.userData.lodFade !== 1);
  assert.ok(fadingMeshes.some((m) => m.userData.lodFade > 0 && m.userData.lodFade < 1), 'incoming far mesh fades in');
  assert.ok(fadingMeshes.some((m) => m.userData.lodFade < 0 && m.userData.lodFade > -1), 'outgoing mid meshes fade out');

  // After fade completes, only the single 6-tri farBox mesh remains visible (flat + pitched + compact poly merged!).
  for (let i = 0; i < 8; i++) {
    city.updateLod({ x: 3000, y: 160, z: 0 }, 0, undefined, { tier: 0, focalPixels: 1000, groundY: 0, dt: 0.05 });
  }
  const visible = city.group.children.filter((m) => m.isMesh && m.visible);
  assert.equal(visible.length, 1, 'flat + pitched + compact poly collapse into 1 farBox draw call');
  assert.equal(visible[0].geometry.index.count / 3, 6, 'farBox renders 6 triangles per building');
  assert.equal(visible[0].userData.lodFade, 1, 'completed fade restores steady lodFade = 1');
  city.dispose();
});

test('tiled overviews and spatially clustered landmarks enable frustum culling and use compact facing boxes', async () => {
  const { buildTiledOverview, overviewBatch, buildLandmarks, buildOsakaLandmarks, createEnv } = loadHeroBuilders();
  const env = createEnv();

  // Single overviewBatch uses 6-triangle facing box instead of 12-triangle BoxGeometry.
  const single = overviewBatch(env, 1);
  assert.equal(single.mesh.geometry.getAttribute('position').count, 18, '6 triangles = 18 vertices per overview box');
  single.mesh.geometry.dispose();
  single.mesh.material.dispose();

  // Tiled overview splits distant regions into frustum-culled tiles sharing 1 material.
  const tiled = await buildTiledOverview(
    env,
    [
      [100, 100, 20, 15, 12, 0, 0],
      [14000, 14000, 20, 15, 12, 0, 0],
    ],
    () => 10,
    6000,
  );
  assert.equal(tiled.mesh.children.length, 2, 'distant regions split into separate spatial tiles');
  assert.equal(tiled.mesh.children[0].material, tiled.mesh.children[1].material, 'tiles share one material');
  assert.ok(tiled.mesh.children.every((c) => c.frustumCulled && c.boundingSphere));

  // Kyoto landmarks split into spatial clusters sharing one material.
  const kyotoLandmarks = buildLandmarks(env, { height: () => 40 });
  assert.ok(kyotoLandmarks.mesh.children.length >= 4, 'Kyoto landmarks split into multiple frustum-culled clusters');
  const firstMat = kyotoLandmarks.mesh.children[0].material;
  assert.ok(
    kyotoLandmarks.mesh.children.every((c) => c.frustumCulled && c.geometry.boundingSphere && c.material === firstMat),
  );

  // Osaka/Nara landmarks split by site with frustum culling enabled.
  const osaka = buildOsakaLandmarks(env, () => 10);
  const osakaMeshes = osaka.children.filter((c) => c.isMesh);
  assert.ok(osakaMeshes.length >= 3, 'Osaka/USJ/Heijo split into separate site meshes');
  assert.ok(osakaMeshes.every((c) => c.frustumCulled && c.geometry.boundingSphere));
});
