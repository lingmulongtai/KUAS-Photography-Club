import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  HORIZON_CITY_CELL_M,
  HORIZON_CITY_COV_HALF_SPAN_M,
  HORIZON_CITY_COV_SIZE,
  HORIZON_CITY_MAX_RADIUS_M,
  buildHorizonCityInstances,
  buildHorizonCityMesh,
  createHorizonCityMaterial,
  createHorizonCoverageTexture,
  horizonCityMaxInstancesForTier,
  updateHorizonCoverageTexture,
} from '../src/scripts/hero/nationwide-horizon-city.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';

const DEFAULT_KANSAI_BOX = [-72000, -34000, 38000, 72000];

test('Wave O Horizon City: expanded 21 km single-draw-call skyline band, sharper 64x64 coverage & tier scaling', () => {
  assert.ok(HORIZON_CITY_MAX_RADIUS_M >= 20_000, `expected >= 20 km horizon band, got ${HORIZON_CITY_MAX_RADIUS_M}`);
  assert.ok(HORIZON_CITY_COV_HALF_SPAN_M > HORIZON_CITY_MAX_RADIUS_M, 'coverage half-span must exceed max radius');
  assert.ok(HORIZON_CITY_CELL_M <= 170, `expected denser <= 170 m cell spacing, got ${HORIZON_CITY_CELL_M}`);
  assert.equal(HORIZON_CITY_COV_SIZE, 64);

  assert.equal(horizonCityMaxInstancesForTier(0), 0);
  assert.ok(horizonCityMaxInstancesForTier(1) >= 800);
  assert.ok(horizonCityMaxInstancesForTier(2) >= 2000);
  assert.ok(horizonCityMaxInstancesForTier(3) >= 4000);
  assert.ok(horizonCityMaxInstancesForTier(4) >= 5000);

  const skylinePath = path.resolve('public/japan/skyline-cores.json');
  const data = JSON.parse(fs.readFileSync(skylinePath, 'utf8'));
  const tokyo = toLocal(35.636564, 139.76315);

  const tier3 = buildHorizonCityInstances(data.cbds, tokyo.x, tokyo.z, () => 8, {
    tier: 3,
    kansaiBox: DEFAULT_KANSAI_BOX,
    sampleWater: (_wx, wz) => (wz > tokyo.z + 2000 ? 1 : 0),
  });
  assert.ok(tier3.count >= 1800 && tier3.count <= horizonCityMaxInstancesForTier(3), `unexpected tier3 count ${tier3.count}`);

  // Verify far-horizon coverage reaches well beyond the legacy 10.8 km cutoff
  let maxDist = 0;
  for (let i = 0; i < tier3.count; i++) {
    const d = Math.hypot(tier3.pos[i * 3], tier3.pos[i * 3 + 2]);
    if (d > maxDist) maxDist = d;
    assert.ok(tier3.size[i * 3 + 1] >= 9 && tier3.size[i * 3 + 1] <= 105);
  }
  assert.ok(maxDist > 14_000, `expected horizon blocks beyond 14 km, got maxDist=${Math.round(maxDist)} m`);

  // Verify coverage DataTexture stays 1.0 across all 4 corners of a resident z16 tile under bilinear sampling
  const covTex = createHorizonCoverageTexture();
  const offTile = { centerWx: tokyo.x + 248, centerWz: tokyo.z + 248 };
  updateHorizonCoverageTexture(covTex, tokyo.x, tokyo.z, [offTile]);
  const bytes = covTex.image.data;
  const invSpan = HORIZON_CITY_COV_SIZE / (HORIZON_CITY_COV_HALF_SPAN_M * 2);
  const sampleBilinear = (wx, wz) => {
    const u = (wx - (tokyo.x - HORIZON_CITY_COV_HALF_SPAN_M)) * invSpan - 0.5;
    const v = (wz - (tokyo.z - HORIZON_CITY_COV_HALF_SPAN_M)) * invSpan - 0.5;
    const x0 = Math.max(0, Math.min(HORIZON_CITY_COV_SIZE - 1, Math.floor(u)));
    const x1 = Math.max(0, Math.min(HORIZON_CITY_COV_SIZE - 1, x0 + 1));
    const y0 = Math.max(0, Math.min(HORIZON_CITY_COV_SIZE - 1, Math.floor(v)));
    const y1 = Math.max(0, Math.min(HORIZON_CITY_COV_SIZE - 1, y0 + 1));
    const fx = Math.max(0, Math.min(1, u - x0));
    const fy = Math.max(0, Math.min(1, v - y0));
    const c00 = bytes[y0 * HORIZON_CITY_COV_SIZE + x0] / 255;
    const c10 = bytes[y0 * HORIZON_CITY_COV_SIZE + x1] / 255;
    const c01 = bytes[y1 * HORIZON_CITY_COV_SIZE + x0] / 255;
    const c11 = bytes[y1 * HORIZON_CITY_COV_SIZE + x1] / 255;
    return (c00 * (1 - fx) + c10 * fx) * (1 - fy) + (c01 * (1 - fx) + c11 * fx) * fy;
  };
  for (const [ox, oz] of [[-260, -260], [260, -260], [-260, 260], [260, 260]]) {
    const cov = sampleBilinear(offTile.centerWx + ox, offTile.centerWz + oz);
    assert.ok(cov >= 0.99, `expected bilinear cov >= 0.99 at z16 corner (${ox},${oz}), got ${cov}`);
  }

  // Verify distant CBDs like Yokohama Minato Mirai (~28 km from Tokyo Station) are included when their halos enter 21 km
  const tokyoSt = toLocal(35.6812, 139.7671);
  const yokohamaOnly = data.cbds.filter((c) => c.id === 'yokohama-minatomirai');
  assert.equal(yokohamaOnly.length, 1);
  const fromTokyoSt = buildHorizonCityInstances(yokohamaOnly, tokyoSt.x, tokyoSt.z, () => 8, {
    tier: 3,
    kansaiBox: DEFAULT_KANSAI_BOX,
  });
  assert.ok(fromTokyoSt.count > 0, 'yokohama-minatomirai halo overlapping 21 km ring from Tokyo Station must not be dropped');

  const env = createEnv();
  const mat = createHorizonCityMaterial(env, {
    uCovTex: { value: covTex },
    uCovBounds: {
      value: new THREE.Vector4(
        -HORIZON_CITY_COV_HALF_SPAN_M,
        -HORIZON_CITY_COV_HALF_SPAN_M,
        1 / (HORIZON_CITY_COV_HALF_SPAN_M * 2),
        1 / (HORIZON_CITY_COV_HALF_SPAN_M * 2),
      ),
    },
  });
  assert.doesNotMatch(mat.fragmentShader, /\bdiscard\b/);
  assert.match(mat.vertexShader, /vRoofUv/);
  assert.match(mat.fragmentShader, /fwRoof/);
  assert.match(mat.fragmentShader, /parapet/);
  assert.match(mat.fragmentShader, /smoothstep\(16200\.0,\s*20800\.0/);
  const mesh = buildHorizonCityMesh(tier3, mat);
  assert.ok(mesh instanceof THREE.Mesh);
  assert.equal(mesh.geometry.instanceCount, tier3.count);

  mesh.geometry.dispose();
  mat.dispose();
  covTex.dispose();
});

test('Wave O Nationwide & Regional Ground: macro ridge relief, NaN-safe urban sheen, negated curvature & Early-Z hygiene', () => {
  for (const [label, fsSrc] of [
    ['earlyZ', NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER],
    ['masked', NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER],
  ]) {
    assert.match(fsSrc, /farRelief/, `${label} must include mid-to-far mountain ridge relief`);
    assert.match(fsSrc, /metroSheen/, `${label} must include distant metropolitan rooftop sheen`);
    assert.match(fsSrc, /halfLen2\s*>\s*1e-6/, `${label} must guard antisolar half-vector length against NaN`);
    assert.match(fsSrc, /directSun/, `${label} must gate Mie veil by direct sun strength`);
    assert.match(fsSrc, /sunMie/, `${label} must include sunward Mie horizon veil`);
  }
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/, 'Early-Z shader must never discard');

  const regionalSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  assert.match(regionalSrc, /ridgeReliefMask/, 'regional-ground uses vCurvature for zero-tap Kansai ridge relief');
  assert.match(regionalSrc, /clamp\(-vCurvature\s*\*\s*2\.4/, 'convex ridges (negative Laplacian curvature) must brighten, concave valleys darken');
  assert.match(regionalSrc, /directSun/, 'regional-ground gates Mie veil by direct sun strength');
});

test('Wave O Kyoto Voxel Terrain: softens distant forested hillsides & snow/autumn mottle to continuous canopy', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  assert.match(terrainSrc, /distantHillSmooth/, 'fades mosaic quantization on distant Kyoto forested mountains');
  assert.match(terrainSrc, /canopyBroad\s*=\s*vnoise\(p\s*\*\s*\.011/, 'replaces discrete 32m/64m canopy hash with smooth multi-scale vnoise');
  assert.match(terrainSrc, /canopyMidWeight/, 'Nyquist-filters canopyMid against grazing shimmer');
  assert.match(terrainSrc, /smoothSnowMottle/, 'replaces discrete checkerboard snow mottle with continuous vnoise');
  assert.match(terrainSrc, /smoothAutumnPatch/, 'replaces discrete checkerboard autumn mottle with continuous vnoise');
  assert.match(terrainSrc, /ridgeSunLift/, 'adds subtle sunlit ridge crown depth');
});
