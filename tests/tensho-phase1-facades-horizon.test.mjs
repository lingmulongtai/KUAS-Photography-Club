import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  VOXEL_BUILDING_FS,
  VOXEL_BUILDING_STEADY_FS,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import {
  FACADE_SIGNAGE_GRID,
  FACADE_SIGNAGE_SIZE,
  FACADE_SIGNAGE_TILES,
  createFacadeSignageTexture,
} from '../src/scripts/hero/facade-signage.ts';
import {
  HORIZON_CITY_COV_HALF_SPAN_M,
  HORIZON_CITY_COV_SIZE,
  buildHorizonCityInstances,
  buildHorizonCityMesh,
  createHorizonCityMaterial,
  createHorizonCoverageTexture,
  horizonCityMaxInstancesForTier,
  updateHorizonCoverageTexture,
} from '../src/scripts/hero/nationwide-horizon-city.ts';
import { DEFAULT_KANSAI_BOX } from '../src/scripts/hero/nationwide-city-math.ts';
import { createNationwideCity } from '../src/scripts/hero/nationwide-city.ts';

test('facade-signage atlas exports 16 horizontal/vertical Japanese tiles and safe Node DataTexture fallback', () => {
  assert.equal(FACADE_SIGNAGE_GRID, 4);
  assert.equal(FACADE_SIGNAGE_SIZE, 256);
  assert.equal(FACADE_SIGNAGE_TILES.length, 16);
  const horiz = FACADE_SIGNAGE_TILES.filter((t) => !t.vertical);
  const vert = FACADE_SIGNAGE_TILES.filter((t) => t.vertical);
  assert.equal(horiz.length, 8);
  assert.equal(vert.length, 8);
  const tex = createFacadeSignageTexture();
  assert.ok(tex instanceof THREE.Texture);
  tex.dispose();
});

test('Kyoto and Kansai facade shaders include interior parallax depth, blinds, and keep steady Early-Z pure', () => {
  // Steady Kyoto shader must keep zero fragment discard for Early-Z
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/);
  // Both steady and fade Kyoto shaders carry interior room depth + blinds + night/day glass reflection
  for (const fsSrc of [VOXEL_BUILDING_STEADY_FS, VOXEL_BUILDING_FS]) {
    assert.match(fsSrc, /float blindDrop =/);
    assert.match(fsSrc, /float ceilBand =/);
    assert.match(fsSrc, /float roomLum =/);
    assert.match(fsSrc, /moonGlint/);
  }
  // Kansai BUILDING_FS also includes interior room depth & blinds
  const buildingsSrc = fs.readFileSync(path.resolve('src/scripts/hero/buildings.ts'), 'utf8');
  assert.match(buildingsSrc, /float blindDrop =/);
  assert.match(buildingsSrc, /float roomLum =/);
});

test('nationwide building shader binds procedural signage atlas, interior depth, and warmup horizon proxy', () => {
  const env = createEnv();
  const city = createNationwideCity(env);
  const warmup = city.getWarmupGroup();
  assert.ok(warmup.children.length >= 5, 'expected building, ribbon, water, beacon, and horizon warmup meshes');

  const bldMesh = warmup.children[0];
  const bldMat = bldMesh.material;
  assert.ok(bldMat.uniforms.uSignTex?.value instanceof THREE.Texture, 'uSignTex must be bound');
  assert.match(bldMat.fragmentShader, /textureLod\(uSignTex,/);
  assert.match(bldMat.fragmentShader, /float blindDrop =/);
  assert.match(bldMat.fragmentShader, /float roomLum =/);

  const horMesh = warmup.children[warmup.children.length - 1];
  const horMat = horMesh.material;
  assert.equal(horMesh.name, 'nationwide-horizon-city');
  assert.doesNotMatch(horMat.fragmentShader, /\bdiscard\s*;/, 'horizon city shader must remain Early-Z pure');
  assert.match(horMat.vertexShader, /textureLod\(uCovTex,/);
  assert.match(horMat.vertexShader, /max\(0\.0, yPreSink\)/, 'vMeta.y must use pre-sink height so floor bands stay steady');

  // Verify horizon refresh schedules even on initial 0-count arrival and Kansai drain tracks horizon instances
  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.match(nwCitySrc, /horizonInstanceCount === 0/);
  assert.match(nwCitySrc, /signMip = clamp\(log2\(max\(fwS \* 16\.0, 1\.0\)\), 0\.0, 2\.0\)/);
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /cachedCityStats\.horizonInstances/);

  warmup.traverse((o) => {
    if (o instanceof THREE.Mesh || o instanceof THREE.Points) o.geometry.dispose();
  });
  city.dispose();
});

test('horizon city builder populates Tokyo Bay / metropolitan blocks while strictly excluding water, airports, and Kansai', () => {
  const skylinePath = path.resolve('public/japan/skyline-cores.json');
  const data = JSON.parse(fs.readFileSync(skylinePath, 'utf8'));
  const tokyo = toLocal(35.636564, 139.76315); // Odaiba / Rainbow Bridge

  // Tier 0 must stay strictly empty for low-end mobile performance
  assert.equal(horizonCityMaxInstancesForTier(0), 0);
  const tier0 = buildHorizonCityInstances(data.cbds, tokyo.x, tokyo.z, () => 4, {
    tier: 0,
    kansaiBox: DEFAULT_KANSAI_BOX,
  });
  assert.equal(tier0.count, 0);

  // Exclude a synthetic Tokyo Bay water half-plane (z > tokyo.z) and airport circle around (tokyo.x + 1500, tokyo.z - 1500)
  const airportWx = tokyo.x + 1500;
  const airportWz = tokyo.z - 1500;
  const tier2 = buildHorizonCityInstances(data.cbds, tokyo.x, tokyo.z, () => 6, {
    tier: 2,
    kansaiBox: DEFAULT_KANSAI_BOX,
    sampleWater: (_wx, wz) => (wz > tokyo.z ? 1 : 0),
    isExcluded: (wx, wz) => Math.hypot(wx - airportWx, wz - airportWz) < 900,
  });

  assert.ok(tier2.count >= 400 && tier2.count <= horizonCityMaxInstancesForTier(2), `unexpected count ${tier2.count}`);
  for (let i = 0; i < tier2.count; i++) {
    const wx = tokyo.x + tier2.pos[i * 3];
    const wz = tokyo.z + tier2.pos[i * 3 + 2];
    const h = tier2.size[i * 3 + 1];
    assert.ok(wz <= tokyo.z - 24, `building spawned in water band: wz=${wz}`);
    assert.ok(Math.hypot(wx - airportWx, wz - airportWz) >= 900, 'building spawned inside airport exclusion');
    assert.ok(h >= 9 && h <= 105, `unexpected horizon building height ${h}`);
  }

  // Coverage DataTexture correctly marks resident z16 tile centers for smooth underground sink-out
  const covTex = createHorizonCoverageTexture();
  updateHorizonCoverageTexture(covTex, tokyo.x, tokyo.z, [{ centerWx: tokyo.x, centerWz: tokyo.z }]);
  const bytes = covTex.image.data;
  const mid = Math.floor(HORIZON_CITY_COV_SIZE / 2);
  assert.equal(bytes[mid * HORIZON_CITY_COV_SIZE + mid], 255, 'center texel should be marked covered');
  assert.equal(bytes[0], 0, 'far corner texel should remain uncovered');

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
  const mesh = buildHorizonCityMesh(tier2, mat);
  assert.ok(mesh instanceof THREE.Mesh);
  mesh.geometry.dispose();
  mat.dispose();
  covTex.dispose();
});
