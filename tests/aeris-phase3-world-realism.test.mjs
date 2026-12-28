import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeTouchdownRubberLayout } from '../src/scripts/hero/airports-data.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Phase 3 water shaders share identical Bruneton slope-variance glitter & SSS across water.ts, regional-ground.ts, and nationwide-ground.ts', () => {
  const waterSrc = read('src/scripts/hero/water.ts');
  const regSrc = read('src/scripts/hero/regional-ground.ts');
  const nwSrc = read('src/scripts/hero/nationwide-ground.ts');

  for (const [name, src] of [
    ['water.ts', waterSrc],
    ['regional-ground.ts', regSrc],
    ['nationwide-ground.ts', nwSrc],
  ]) {
    assert.match(src, /brunetonSun/, `${name} must compute Bruneton slope-variance solar glitter`);
    assert.match(src, /brunetonMoon/, `${name} must compute Bruneton slope-variance lunar glitter`);
    assert.match(src, /hSunLen\s*>\s*1e-4/, `${name} must guard normalize(uSunDir - view) against zero length`);
    assert.match(src, /hMoonLen\s*>\s*1e-4/, `${name} must guard normalize(uMoonDir - view) against zero length`);
    assert.match(src, /:\s*vec3\(0\.0?\)/, `${name} must fall back to vec3(0.) on degenerate half-vector`);
    assert.match(src, /seaSss/, `${name} must compute wave-crest subsurface sun scatter`);
    assert.match(src, /smoothstep\(0?\.03,\s*0?\.34,\s*uSunDir\.y\)/, `${name} must share exact lowSun upper edge 0.34`);
    assert.match(src, /0?\.92\s*\+\s*1\.18\s*\*\s*lowSun/, `${name} must share exact 0.92 + 1.18 * lowSun glitter gain`);
  }

  assert.match(nwSrc, /seaGlitUnresolved/, 'nationwide-ground.ts must align open-sea unresolved glitter ratio with Kansai');
  // Legacy tensho contract preserved
  assert.match(waterSrc, /float glitterPath =/, 'water.ts must retain glitterPath variable');
  assert.match(waterSrc, /water-tidal-sea/, 'water.ts must preserve water-tidal-sea cache key');
  assert.match(regSrc, /regional-ground-v1/, 'regional-ground.ts must preserve regional-ground-v1 cache key');
});

test('Phase 3 regional-ground adds steep-slope triplanar rock strata with safe smoothstep edges & guarded tangent normalize', () => {
  const regSrc = read('src/scripts/hero/regional-ground.ts');
  assert.match(regSrc, /cliffSlope/, 'regional-ground.ts must compute steep-slope cliff factor');
  assert.match(regSrc, /strataBroad/, 'regional-ground.ts must compute broad rock strata');
  assert.match(regSrc, /basaltCol/, 'regional-ground.ts must adapt rock palette at high elevation');
  assert.match(regSrc, /tanLen\s*>\s*1e-4/, 'regional-ground.ts must guard tangent vector normalize');
  assert.match(regSrc, /bitanDir/, 'regional-ground.ts must perturb horizontal strata along slope bitangent');
  assert.match(regSrc, /max\(photoGreen,mappedForest\)/, 'regional-ground.ts must respect canopy map on forested slopes');

  // Verify zero reversed numeric smoothstep(hi, lo, ...) inside the new cliff block
  const cliffIdx = regSrc.indexOf('cliffSlope=');
  assert.ok(cliffIdx > 0);
  const cliffBlock = regSrc.slice(cliffIdx, cliffIdx + 1700);
  const re = /smoothstep\(\s*(-?\d*(?:\.\d+)?)\s*,\s*(-?\d*(?:\.\d+)?)\s*,/g;
  let m;
  while ((m = re.exec(cliffBlock)) !== null) {
    const e0 = Number(m[1]);
    const e1 = Number(m[2]);
    assert.ok(e0 < e1, `reversed GLSL smoothstep(${e0}, ${e1}, ...) in regional-ground cliff block`);
  }
});

test('Phase 3 airports.ts uses single-height feathered touchdown rubber that never overlaps on short runways', () => {
  const src = read('src/scripts/hero/airports.ts');
  assert.match(src, /runwayRubber:\s*7/, 'SURF must define runwayRubber: 7');
  assert.match(src, /function pushTopQuad\(/, 'airports.ts must enforce upward CCW quad winding');
  assert.match(src, /function pushColoredTopQuad\(/, 'airports.ts must build vertex-colored feathered touchdown rubber');
  assert.match(src, /function pushTouchdownRubberZone\(/, 'airports.ts must emit single-height non-overlapping rubber mesh');
  assert.match(src, /function pushBlastChevron\(/, 'airports.ts must generate V-shaped ICAO blast-pad chevrons');
  assert.match(src, /sf\s*==\s*7\./, 'createAirportSolidMaterial must shade SURF.runwayRubber');
  assert.match(src, /uSnow\s*\*\s*uSnowLatScale/, 'runway winter sheen suppression must respect latitude snow scale');
  assert.match(src, /customProgramCacheKey\s*=\s*\(\)\s*=>\s*'airport-solid-v2'/, 'airport solid shader cache key stays intact');

  for (const [label, len, wid] of [
    ['ITM 32L (3000m)', 3000, 60],
    ['SDJ 12 (1197m)', 1197, 45],
    ['Short regional (900m)', 900, 30],
  ]) {
    const layout = computeTouchdownRubberLayout(len, wid);
    assert.ok(layout.lengthM > 0, `${label} must produce non-empty touchdown zone`);
    assert.ok(layout.startFromCenter >= 35, `${label} must keep >= 35 m clearance from runway center (got ${layout.startFromCenter})`);
    assert.ok(layout.endFromCenter <= len * 0.5 - 35, `${label} must stay >= 35 m inside runway threshold`);
    assert.ok(layout.startFromCenter < layout.endFromCenter, `${label} start < end`);
  }

  // Check zero reversed numeric smoothstep inside createAirportSolidMaterial
  const matIdx = src.indexOf('function createAirportSolidMaterial');
  const matEnd = src.indexOf('function createAirportApronGlowMaterial');
  const matBlock = src.slice(matIdx, matEnd);
  const re = /smoothstep\(\s*(-?\d*(?:\.\d+)?)\s*,\s*(-?\d*(?:\.\d+)?)\s*,/g;
  let m;
  while ((m = re.exec(matBlock)) !== null) {
    const e0 = Number(m[1]);
    const e1 = Number(m[2]);
    assert.ok(e0 < e1, `reversed GLSL smoothstep(${e0}, ${e1}, ...) in createAirportSolidMaterial`);
  }
});

test('Phase 3 voxel-buildings.ts adds calibrated linear-HDR multi-temperature night windows with zero extra draw calls', () => {
  const src = read('src/scripts/hero/voxel/voxel-buildings.ts');
  assert.match(src, /vec3 warmSpec =/, 'voxel-buildings.ts must vary warm tungsten-to-neutral interior light');
  assert.match(src, /vec3 coolSpec =/, 'voxel-buildings.ts must vary cool office/commercial interior light');
  assert.match(src, /float roomBright =/, 'voxel-buildings.ts must add per-room luminance diversity');
  assert.match(src, /1\.06\s*\*\s*roomLum\s*\*\s*roomBright/, 'roomBright must scale signedEmit linearly, not quadratically via glassCol');
});
