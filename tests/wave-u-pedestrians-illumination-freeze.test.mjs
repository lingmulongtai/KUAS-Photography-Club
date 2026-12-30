import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as THREE from 'three';

import {
  buildStreetPedestriansAsync,
  pedestrianBudgetForTier,
} from '../src/scripts/hero/street-pedestrians.ts';
import {
  buildSeasonalIllumination,
  seasonalIlluminationBudgetForTier,
} from '../src/scripts/hero/seasonal-illumination.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';

function createMockEnv(overrides = {}) {
  return {
    uTime: { value: 0 },
    uCity: { value: 0 },
    uLit: { value: 1 },
    uClock: { value: 0.5 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, -0.5).normalize() },
    uSunCol: { value: new THREE.Color(1, 0.96, 0.9) },
    uSunLight: { value: new THREE.Color(2.2, 2.1, 1.95) },
    uSkyCol: { value: new THREE.Color(0.55, 0.72, 0.92) },
    uGroundCol: { value: new THREE.Color(0.25, 0.28, 0.30) },
    uHorizon: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uZenith: { value: new THREE.Color(0.2, 0.45, 0.8) },
    uHaze: { value: 0.0001 },
    uFogCol: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uSpring: { value: 1 },
    uSummer: { value: 0 },
    uAutumn: { value: 0 },
    uSnow: { value: 0 },
    uSnowLatScale: { value: 1 },
    uSnowAltFloor: { value: 90 },
    uWetness: { value: 0 },
    uValleyMist: { value: 0 },
    uValleyMistColor: { value: new THREE.Color(0.7, 0.8, 0.9) },
    uValleyMistCeiling: { value: 80 },
    uValleyMistBase: { value: 20 },
    uValleyMistDensity: { value: 0 },
    uCloudShadowCover: { value: 0.2 },
    uCloudShadowWind: { value: new THREE.Vector2(0, 0) },
    uCloudShadowSun: { value: new THREE.Vector3(0, 1, 0) },
    uCloudShadowBlur: { value: new THREE.Vector2(0, 0) },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowOn: { value: 0 },
    uShadowSoft: { value: 1 },
    uShadowRegion: { value: new THREE.Vector4(-1000, -1000, 1000, 1000) },
    uReflectPass: { value: 0 },
    uAurora: { value: 0 },
    uHighlight: { value: 1 },
    uCampusDetail: { value: 0 },
    uScale: { value: 600 },
    uDpr: { value: 1 },
    ...overrides,
  };
}

test('Wave U pedestrians: budgets scale monotonically, build 1-draw-call GPU walkers, unfold umbrellas in rain, freeze on dt=0, and stay reflection-safe', async () => {
  const b0 = pedestrianBudgetForTier(0);
  const b1 = pedestrianBudgetForTier(1);
  const b3 = pedestrianBudgetForTier(3);
  assert.equal(b0.maxCount, 0);
  assert.ok(b1.maxCount > 0 && b3.maxCount > b1.maxCount);
  assert.ok(b3.maxDist > b1.maxDist);

  const env = createMockEnv();
  const hf = { height: () => 42 };
  const lines = [
    // Central Shijo-dori pedestrian corridor
    { kind: LINE.road, attr: 3, pts: new Float32Array([100, 0, 260, 0, 420, 0]) },
    { kind: LINE.road, attr: 2, pts: new Float32Array([870, -120, 870, 40]) },
    // Water segment that must exclude walkers on water
    { kind: LINE.water, attr: 1, pts: new Float32Array([1080, -200, 1080, 200]) },
  ];

  const peds = await buildStreetPedestriansAsync(env, hf, lines, undefined, { tier: 2 });
  assert.ok(peds.count > 0, 'should place walkers on central Kyoto sidewalks');
  const mesh = peds.group.getObjectByName('kyoto-street-pedestrians-mesh');
  assert.ok(mesh, 'single instanced mesh must exist');
  assert.equal(mesh.visible, true);

  // Advance with rain -> uPedTime advances and umbrella unfolds smoothly
  const mat = mesh.material;
  peds.update(new THREE.Vector3(200, 45, 0), 0.1, 1.0);
  const t1 = mat.uniforms.uPedTime.value;
  const u1 = mat.uniforms.uUmbrella.value;
  assert.ok(t1 > 0, 'uPedTime advances on positive dt');
  assert.ok(u1 > 0.1 && u1 < 1.0, 'uUmbrella smoothly opens in rain');

  // Freeze frame (dt = 0) holds both uPedTime and uUmbrella perfectly still
  peds.update(new THREE.Vector3(200, 45, 0), 0, 0);
  assert.equal(mat.uniforms.uPedTime.value, t1, 'uPedTime freezes at dt=0');
  assert.equal(mat.uniforms.uUmbrella.value, u1, 'uUmbrella holds steady while frozen');

  // setUserVisible(false) hides child mesh without mutating reflection-owned group.visible
  peds.setUserVisible(false);
  assert.equal(peds.group.visible, true, 'root group.visible stays owned by reflection pass');
  assert.equal(mesh.visible, false);
  peds.setQualityTier(3);
  assert.equal(mesh.visible, false, 'tier upgrade respects userVisible=false');
  peds.setUserVisible(true);
  assert.equal(mesh.visible, true);
  peds.setQualityTier(0);
  assert.equal(mesh.visible, false, 'tier 0 disables pedestrians cleanly');

  peds.dispose();
});

test('Wave U seasonal illumination: daytime uses 0 draw calls, night enables festoons + tree LEDs + uplight boxes, and reflection visibility is preserved', () => {
  const b0 = seasonalIlluminationBudgetForTier(0);
  const b1 = seasonalIlluminationBudgetForTier(1);
  const b3 = seasonalIlluminationBudgetForTier(3);
  assert.equal(b0.ledFraction, 0);
  assert.ok(b1.ledFraction > 0 && b3.ledFraction === 1.0);

  const env = createMockEnv({ uCity: { value: 0.0 } });
  const hf = { height: () => 44 };
  const illum = buildSeasonalIllumination(env, hf, { tier: 2 });
  assert.ok(illum.ledCount > 1000, 'builds spiralling tree LEDs + festoons');
  assert.ok(illum.uplightCount > 50, 'builds sakura/momiji ground uplight floodlight boxes');
  assert.ok(illum.festoonCount > 50, 'builds Hanamikoji/Pontocho/Teramachi overhead festoons');

  const leds = illum.group.getObjectByName('kyoto-seasonal-illumination-leds');
  const boxes = illum.group.getObjectByName('kyoto-seasonal-illumination-uplights');
  assert.equal(leds.visible, false, 'zero daytime draw calls for LEDs');
  assert.equal(boxes.visible, false, 'zero daytime draw calls for uplight boxes');

  // Switch to night -> immediately visible and festoons remain inside Tier 1 draw range
  env.uCity.value = 0.85;
  illum.setQualityTier(1);
  illum.update(new THREE.Vector3(1040, 48, -300), 0.05);
  assert.equal(leds.visible, true);
  assert.equal(boxes.visible, true);
  assert.ok(
    leds.geometry.drawRange.count >= illum.festoonCount,
    'Tier 1 drawRange must still include overhead festoon lanterns',
  );

  // Freeze frame holds uIllumTime still
  const tBefore = leds.material.uniforms.uIllumTime.value;
  illum.update(new THREE.Vector3(1040, 48, -300), 0);
  assert.equal(leds.material.uniforms.uIllumTime.value, tBefore);

  // setUserVisible(false) hides children without touching group.visible
  illum.setUserVisible(false);
  assert.equal(illum.group.visible, true);
  assert.equal(leds.visible, false);
  assert.equal(boxes.visible, false);

  illum.dispose();
});

test('Wave U World Freeze photo mode: scene routes simDt cleanly, keeps camera live, and viewfinder wires Freeze pill + KeyP + auto-resume', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  const homeSrc = fs.readFileSync(path.resolve('src/scripts/hero/home.ts'), 'utf8');
  const astroSrc = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');

  assert.match(sceneSrc, /const simDt = worldFrozen \? 0 : dt;/);
  assert.match(sceneSrc, /applyTime\(date, simClockSec, simDt\);/);
  assert.match(sceneSrc, /placeCamera\(dt\);/);
  assert.match(sceneSrc, /setWorldFrozen\(frozen\)/);
  assert.match(astroSrc, /data-camera-freeze/);
  assert.match(homeSrc, /cameraActive && !e\.shiftKey && e\.code === 'KeyP'/);
  assert.match(homeSrc, /if \(worldFrozen\) applyWorldFrozen\(false\);/);
});
