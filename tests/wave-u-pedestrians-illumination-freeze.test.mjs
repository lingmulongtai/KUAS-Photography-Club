import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';

import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import { VALLEY_MIST_GLSL } from '../src/scripts/hero/valley-mist-glsl.ts';
import {
  buildStreetPedestriansAsync,
  PED_ROAD_WIDTH,
  PED_TIME_PERIOD,
  PEDESTRIAN_FS,
  PEDESTRIAN_VS,
  pedestrianBudgetForTier,
  pedestrianSidewalkOffsetForAttr,
} from '../src/scripts/hero/street-pedestrians.ts';
import {
  buildSeasonalIllumination,
  LED_POINTS_FS,
  LED_POINTS_VS,
  seasonalIlluminationBudgetForTier,
  UPLIGHT_BOX_FS,
  UPLIGHT_BOX_VS,
} from '../src/scripts/hero/seasonal-illumination.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';

function extractDeclaredUniforms(glsl) {
  const names = new Set();
  for (const m of glsl.matchAll(/\buniform\s+(?:highp|mediump|lowp\s+)?\w+\s+(\w+)\s*(?:\[\s*\d+\s*\])?\s*;/g)) {
    names.add(m[1]);
  }
  return names;
}

test('Wave U GLSL contracts: real createEnv() uniforms, 3-arg applyHaze, modelMatrix floating-origin, and zero undeclared u* symbols', () => {
  const env = createEnv();
  const envKeys = new Set(Object.keys(env));

  // Both vertex shaders mounted under kansaiRoot must apply modelMatrix for floating-origin safety
  assert.match(PEDESTRIAN_VS, /modelMatrix\s*\*\s*vec4\(basePos,\s*1\.0\)/);
  assert.match(PEDESTRIAN_VS, /modelMatrix\s*\*\s*vec4\(localPos,\s*1\.0\)/);
  assert.match(UPLIGHT_BOX_VS, /modelMatrix\s*\*\s*vec4\(aBoxPos,\s*1\.0\)/);
  assert.match(UPLIGHT_BOX_VS, /modelMatrix\s*\*\s*vec4\(aBoxPos \+ position,\s*1\.0\)/);
  assert.match(LED_POINTS_VS, /modelMatrix\s*\*\s*vec4\(position,\s*1\.0\)/);

  // Every applyHaze call in fragment shaders (excluding the ENV_GLSL definition) must pass 3 arguments (lit, emit, wp)
  for (const fsSrc of [PEDESTRIAN_FS, UPLIGHT_BOX_FS]) {
    const body = fsSrc.slice(fsSrc.indexOf('void main()'));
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
      assert.equal(commas, 2, `applyHaze(${body.slice(start, i - 1)}) must take exactly 3 arguments`);
      idx = i;
    }
    assert.ok(found >= 1, 'shader main() must call applyHaze');
  }

  // Never reference non-existent uSkyCol / uGroundCol in shaders
  for (const glsl of [PEDESTRIAN_VS, PEDESTRIAN_FS, LED_POINTS_VS, LED_POINTS_FS, UPLIGHT_BOX_VS, UPLIGHT_BOX_FS]) {
    assert.doesNotMatch(glsl, /\buSkyCol\b|\buGroundCol\b/);
  }

  // Verify every custom uniform declared in VS/FS exists in createEnv() or material-local uniforms
  const envAndMistDeclared = new Set([
    ...extractDeclaredUniforms(ENV_GLSL),
    ...extractDeclaredUniforms(VALLEY_MIST_GLSL),
  ]);
  for (const [label, glsl, extraUniforms] of [
    ['PEDESTRIAN_VS', PEDESTRIAN_VS, ['uPedTime', 'uUmbrella', 'uPedMaxDist']],
    ['PEDESTRIAN_FS', PEDESTRIAN_FS, []],
    ['LED_POINTS_VS', LED_POINTS_VS, ['uIllumMaxDist', 'uDpr']],
    ['LED_POINTS_FS', LED_POINTS_FS, ['uIllumTime']],
    ['UPLIGHT_BOX_VS', UPLIGHT_BOX_VS, ['uIllumMaxDist']],
    ['UPLIGHT_BOX_FS', UPLIGHT_BOX_FS, []],
  ]) {
    const declared = extractDeclaredUniforms(glsl);
    for (const name of declared) {
      if (extraUniforms.includes(name)) continue;
      assert.ok(
        envKeys.has(name) || envAndMistDeclared.has(name),
        `${label} references uniform ${name} not provided by createEnv()`,
      );
    }
  }
});

test('Wave U pedestrians: masks attr bitfield, excludes motorways/alleys/blocked zones, quantizes cycle speed, unfolds umbrellas, and stays reflection-safe', async () => {
  const b0 = pedestrianBudgetForTier(0);
  const b1 = pedestrianBudgetForTier(1);
  const b3 = pedestrianBudgetForTier(3);
  assert.equal(b0.maxCount, 0);
  assert.ok(b1.maxCount > 0 && b3.maxCount > b1.maxCount);
  assert.ok(b3.maxDist > b1.maxDist);

  // Bitfield masking & canonical sidewalk strip offsets (outside driving lanes, inside right-of-way clear of building facades)
  const roadsSrc = fs.readFileSync(path.resolve('src/scripts/hero/roads.ts'), 'utf8');
  assert.match(roadsSrc, /ROAD_WIDTH\s*=\s*\[\s*3\s*,\s*4\.5\s*,\s*9\s*,\s*16\s*,\s*24\s*\]/);
  assert.equal(pedestrianSidewalkOffsetForAttr(0), null, 'rank 0 narrow alley excluded');
  assert.equal(pedestrianSidewalkOffsetForAttr((3 << 4) | 3), null, 'category 3 motorway excluded');
  const offRank3 = pedestrianSidewalkOffsetForAttr((1 << 4) | 3);
  assert.ok(
    offRank3 > 6.4 && offRank3 < PED_ROAD_WIDTH[3] * 0.5,
    'prefectural rank-3 road places walkers on sidewalk strip outside 4 driving lanes & clear of walls',
  );
  const offRank4 = pedestrianSidewalkOffsetForAttr(4);
  assert.ok(
    offRank4 > 9.6 && offRank4 < PED_ROAD_WIDTH[4] * 0.5,
    'rank-4 avenue places walkers on sidewalk strip outside 6 driving lanes & clear of walls',
  );

  const env = createEnv();
  const hf = { height: () => 42 };
  const lines = [
    // Central Shijo-dori (rank 3, category 1 -> attr = (1 << 4) | 3 = 19)
    { kind: LINE.road, attr: (1 << 4) | 3, pts: new Float32Array([100, 0, 260, 0, 420, 0]) },
    // Motorway (category 3) must be completely skipped
    { kind: LINE.road, attr: (3 << 4) | 4, pts: new Float32Array([100, 200, 420, 200]) },
    // Water segment excluded
    { kind: LINE.water, attr: 1, pts: new Float32Array([1080, -200, 1080, 200]) },
  ];

  // Empty / fully blocked yields count === 0 safely
  const emptyPeds = await buildStreetPedestriansAsync(env, hf, lines, undefined, {
    tier: 2,
    isBlocked: () => true,
  });
  assert.equal(emptyPeds.count, 0);
  emptyPeds.update(new THREE.Vector3(0, 45, 0), 0.1, 1);
  emptyPeds.dispose();

  const peds = await buildStreetPedestriansAsync(env, hf, lines, undefined, { tier: 2 });
  assert.ok(peds.count > 0, 'places walkers on central Kyoto sidewalks');
  const mesh = peds.group.getObjectByName('kyoto-street-pedestrians-mesh');
  assert.ok(mesh, 'single instanced mesh must exist');

  // Verify every pedestrian's quantized speed makes an exact integer number of cycles over PED_TIME_PERIOD (zero wrap teleport)
  const metas = mesh.geometry.getAttribute('aMeta');
  for (let i = 0; i < metas.count; i++) {
    const cycles = metas.getX(i) * PED_TIME_PERIOD;
    assert.ok(Math.abs(cycles - Math.round(cycles)) < 1e-4, `speed must wrap cleanly over ${PED_TIME_PERIOD}s`);
  }

  // Advance with rain -> uPedTime advances and umbrella unfolds smoothly; NaN dt safe
  const mat = mesh.material;
  peds.update(new THREE.Vector3(200, 45, 0), Number.NaN, 1.0);
  assert.equal(mat.uniforms.uPedTime.value, 0, 'NaN dt must not poison uPedTime');
  peds.update(new THREE.Vector3(200, 45, 0), 0.1, 1.0);
  const t1 = mat.uniforms.uPedTime.value;
  const u1 = mat.uniforms.uUmbrella.value;
  assert.ok(t1 > 0 && u1 > 0.1 && u1 < 1.0);

  // Freeze frame holds uPedTime; snap=true snaps umbrella immediately even at dt=0 (reducedMotion / frozen weather switch)
  peds.update(new THREE.Vector3(200, 45, 0), 0, 0.35, true);
  assert.equal(mat.uniforms.uPedTime.value, t1);
  assert.equal(mat.uniforms.uUmbrella.value, 0.35);

  // setUserVisible(false) hides child mesh without mutating reflection-owned group.visible
  peds.setUserVisible(false);
  assert.equal(peds.group.visible, true);
  assert.equal(mesh.visible, false);
  peds.setQualityTier(3);
  assert.equal(mesh.visible, false);
  peds.setUserVisible(true);
  assert.equal(mesh.visible, true);
  peds.setQualityTier(0);
  assert.equal(mesh.visible, false);

  peds.dispose();
});

test('Wave U seasonal illumination: uses real cherryTrees, daytime 0 draw calls, scales uplights with Tier, syncs uDpr, and stays reflection-safe', () => {
  const b0 = seasonalIlluminationBudgetForTier(0);
  const b1 = seasonalIlluminationBudgetForTier(1);
  const b3 = seasonalIlluminationBudgetForTier(3);
  assert.equal(b0.ledFraction, 0);
  assert.ok(b1.ledFraction > 0 && b3.ledFraction === 1.0);

  const env = createEnv();
  env.uCity.value = 0.0;
  const hf = { height: () => 44 };
  const sampleCherries = Array.from({ length: 40 }, (_, i) => ({ x: 1040, y: 44, z: -400 - i * 14 }));
  const illum = buildSeasonalIllumination(env, hf, { tier: 2, cherryTrees: sampleCherries });
  assert.ok(illum.ledCount > 1000);
  assert.ok(illum.uplightCount >= 40);
  assert.ok(illum.festoonCount > 50);

  const leds = illum.group.getObjectByName('kyoto-seasonal-illumination-leds');
  const boxes = illum.group.getObjectByName('kyoto-seasonal-illumination-uplights');
  assert.equal(leds.visible, false, 'zero daytime draw calls for LEDs');
  assert.equal(boxes.visible, false, 'zero daytime draw calls for uplight boxes');

  // Switch to night -> Tier 1 scales BOTH LEDs and uplight boxes proportionally and keeps festoons in range
  env.uCity.value = 0.85;
  illum.setPixelRatio(2.0);
  assert.equal(leds.material.uniforms.uDpr.value, 2.0);
  illum.setQualityTier(1);
  illum.update(new THREE.Vector3(1040, 48, -300), 0.05);
  assert.equal(leds.visible, true);
  assert.equal(boxes.visible, true);
  assert.ok(leds.geometry.drawRange.start === 0 && leds.geometry.drawRange.count >= illum.festoonCount);
  assert.ok(boxes.geometry.instanceCount < illum.uplightCount, 'Tier 1 scales uplight boxes proportionally with active lit trees');

  // Night -> Day toggle hides cleanly again
  env.uCity.value = 0.0;
  illum.update(new THREE.Vector3(1040, 48, -300), 0.05);
  assert.equal(leds.visible, false);
  assert.equal(boxes.visible, false);

  // Tier 0 disables cleanly even at night
  env.uCity.value = 0.9;
  illum.setQualityTier(0);
  assert.equal(leds.visible, false);
  assert.equal(boxes.visible, false);

  // Reflection safety
  illum.setQualityTier(2);
  illum.setUserVisible(false);
  assert.equal(illum.group.visible, true);
  assert.equal(leds.visible, false);
  assert.equal(boxes.visible, false);

  illum.dispose();
});

test('Wave U World Freeze photo mode: snaps weather/wetness transitions, freezes world/fireworks/nationwide/audio, guards KeyP repeat, and resets on fallback', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  const homeSrc = fs.readFileSync(path.resolve('src/scripts/hero/home.ts'), 'utf8');
  const astroSrc = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');

  assert.match(sceneSrc, /const simDt = worldFrozen \? 0 : dt;/);
  assert.match(sceneSrc, /const snapTransitions = Boolean\(opts\.reducedMotion \|\| worldFrozen\);/);
  assert.match(sceneSrc, /updateFireworks\?\.\(camera,\s*simDt,\s*pxPerM\)/);
  assert.match(sceneSrc, /post\.compose\(simClockSec\)/);
  assert.match(sceneSrc, /setWorldFrozen\(frozen\)/);
  assert.match(astroSrc, /data-camera-freeze[^>]*aria-label=/);
  assert.match(astroSrc, /@media \(max-width: 960px\)/);
  assert.match(homeSrc, /if \(e\.repeat\) return;/);
  assert.match(homeSrc, /frozenClockSnapshot = null;/);
});
