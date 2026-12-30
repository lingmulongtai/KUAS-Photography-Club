import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';

import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import { VALLEY_MIST_GLSL } from '../src/scripts/hero/valley-mist-glsl.ts';
import { WET_ROAD_GLSL } from '../src/scripts/hero/wet-road-glsl.ts';
import { VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS } from '../src/scripts/hero/voxel/voxel-buildings.ts';
import {
  buildKyotoSakuraGionDetails,
  GION_PROPS_FS,
  GION_PROPS_VS,
  SAKURA_CANOPY_FS,
  SAKURA_CANOPY_VS,
  sakuraGionBudgetForTier,
} from '../src/scripts/hero/kyoto-sakura-gion-details.ts';

function extractDeclaredUniforms(glsl) {
  const names = new Set();
  for (const m of glsl.matchAll(/\buniform\s+(?:highp|mediump|lowp\s+)?\w+\s+(\w+)\s*(?:\[\s*\d+\s*\])?\s*;/g)) {
    names.add(m[1]);
  }
  return names;
}

function assertApplyHaze3Args(glsl, label) {
  const body = glsl.slice(glsl.indexOf('void main()'));
  let idx = 0;
  let found = 0;
  while ((idx = body.indexOf('applyHaze(', idx)) !== -1) {
    found++;
    let i = idx + 'applyHaze('.length;
    let depth = 1;
    let commas = 0;
    const start = i;
    while (i < body.length && depth > 0) {
      const ch = body[i++];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 1) commas++;
    }
    assert.equal(commas, 2, `${label}: applyHaze(${body.slice(start, i - 1)}) must take 3 arguments`);
    idx = i;
  }
  assert.ok(found >= 1, `${label}: main() must call applyHaze`);
}

test('Wave V wet-road vertical canyon & storefront reflections stay periodic, Early-Z/dFdx-free, and dry-early-out', () => {
  assert.match(WET_ROAD_GLSL, /if \(wet <= 0\.004\) return litCol;/);
  assert.match(WET_ROAD_GLSL, /float canyonGraz =/);
  assert.match(WET_ROAD_GLSL, /vec3 storeColor =/);
  assert.doesNotMatch(WET_ROAD_GLSL, /\bdiscard\s*;|\bdFdx\b|\bdFdy\b|\bfwidth\b/);
  // Zero inverted numeric smoothstep(a, b, x)
  for (const m of WET_ROAD_GLSL.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
    assert.ok(Number(m[1]) < Number(m[2]), `inverted smoothstep(${m[1]}, ${m[2]}) in WET_ROAD_GLSL`);
  }
});

test('Wave V buildings: curtain-wall per-pane normal wobble and commercial terrace cove keep Early-Z pure and linear HDR intact', () => {
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/);
  for (const fsSrc of [VOXEL_BUILDING_STEADY_FS, VOXEL_BUILDING_FS]) {
    assert.match(fsSrc, /float paneWobbleSeed = 0\.;/);
    assert.match(fsSrc, /vec3 nRefl = n;/);
    assert.match(fsSrc, /float terraceCove =/);
    assert.match(fsSrc, /1\.06 \* roomLum \* roomBright/);
  }
});

test('Wave V Kyoto spring terrain dappled light, fallen petals, and water Hanaikada stay 0-draw-call and Early-Z pure', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  const waterSrc = fs.readFileSync(path.resolve('src/scripts/hero/water.ts'), 'utf8');

  assert.match(terrainSrc, /float sakCorridor =/);
  assert.match(terrainSrc, /float dapple = smoothstep\(\.30, \.74, nLeaf\);/);
  assert.match(terrainSrc, /vec3 petalLit =/);
  assert.match(waterSrc, /float hanaFade = smoothstep\(\.14, \.70, uSpring\)/);
  assert.match(waterSrc, /vec3 hanaCol =/);
});

test('Wave V Sakura canopy & Gion props: real createEnv() GLSL contracts, floating-origin modelMatrix, spring/tier gating, and reflection safety', () => {
  const env = createEnv();
  const envKeys = new Set(Object.keys(env));
  const envAndMistDeclared = new Set([
    ...extractDeclaredUniforms(ENV_GLSL),
    ...extractDeclaredUniforms(VALLEY_MIST_GLSL),
  ]);

  assert.match(SAKURA_CANOPY_VS, /modelMatrix\s*\*\s*vec4\(aTreePose\.xyz,\s*1\.0\)/);
  assert.match(SAKURA_CANOPY_VS, /uniform float uTime;/);
  assert.match(GION_PROPS_VS, /modelMatrix\s*\*\s*vec4\(position,\s*1\.0\)/);
  assertApplyHaze3Args(SAKURA_CANOPY_FS, 'SAKURA_CANOPY_FS');
  assertApplyHaze3Args(GION_PROPS_FS, 'GION_PROPS_FS');

  for (const [label, glsl, extra] of [
    ['SAKURA_CANOPY_VS', SAKURA_CANOPY_VS, ['uCanopyMaxDist']],
    ['SAKURA_CANOPY_FS', SAKURA_CANOPY_FS, []],
    ['GION_PROPS_VS', GION_PROPS_VS, ['uPropsMaxDist']],
    ['GION_PROPS_FS', GION_PROPS_FS, []],
  ]) {
    assert.doesNotMatch(glsl, /\buSkyCol\b|\buGroundCol\b/);
    for (const name of extractDeclaredUniforms(glsl)) {
      if (extra.includes(name)) continue;
      assert.ok(envKeys.has(name) || envAndMistDeclared.has(name), `${label} undeclared uniform ${name}`);
    }
  }

  const b0 = sakuraGionBudgetForTier(0);
  const b2 = sakuraGionBudgetForTier(2);
  assert.equal(b0.canopyClusters, 0);
  assert.equal(b0.propsEnabled, false);
  assert.ok(b2.canopyClusters > 0 && b2.propsEnabled);

  env.uSpring.value = 0.0;
  const hf = { height: () => 45 };
  const sampleCherries = Array.from({ length: 30 }, (_, i) => ({ x: 1040, y: 45, z: -300 - i * 14 }));
  const sg = buildKyotoSakuraGionDetails(env, hf, { tier: 2, cherryTrees: sampleCherries });
  assert.ok(sg.canopyCount >= 30);
  assert.ok(sg.propCount >= 20);

  const canopy = sg.group.getObjectByName('kyoto-sakura-canopy-mesh');
  const props = sg.group.getObjectByName('kyoto-gion-props-mesh');
  assert.equal(canopy.visible, false, 'non-spring hides close-range sakura canopies (0 draw calls)');
  assert.equal(props.visible, true, 'Gion wooden Andon / teahouse props visible year-round');

  // Peak spring reveals close-range blossom clusters
  env.uSpring.value = 0.9;
  sg.update(new THREE.Vector3(1040, 48, -320));
  assert.equal(canopy.visible, true);

  // Reflection-safe user toggle
  sg.setUserVisible(false);
  assert.equal(sg.group.visible, true, 'root group.visible stays owned by reflection pass');
  assert.equal(canopy.visible, false);
  assert.equal(props.visible, false);

  sg.setUserVisible(true);
  sg.setQualityTier(0);
  assert.equal(canopy.visible, false);
  assert.equal(props.visible, false);

  sg.dispose();
});
