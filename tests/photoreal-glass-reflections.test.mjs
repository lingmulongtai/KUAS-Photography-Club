import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

import { createEnv } from '../src/scripts/hero/env.ts';
import { surveyFacadeMaterial } from '../src/scripts/hero/survey-facade.ts';
import {
  VOXEL_BUILDING_FS,
  VOXEL_BUILDING_STEADY_FS,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { createNationwideCity } from '../src/scripts/hero/nationwide-city.ts';

function loadExtensionlessHeroModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { BUILDING_FS } from './src/scripts/hero/buildings.ts';
        export { createLandmarkBuilder, finalizeLandmarkGroup, pushQuad } from './src/scripts/hero/landmark-builder.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
    logLevel: 'silent',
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

const { BUILDING_FS, createLandmarkBuilder, finalizeLandmarkGroup, pushQuad } = loadExtensionlessHeroModules();

function stripComments(glsl) {
  return glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function assertNoInvertedNumericSmoothstep(glsl, label) {
  const code = stripComments(glsl);
  const re = /\bsmoothstep\s*\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,/gi;
  let checked = 0;
  for (const m of code.matchAll(re)) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    assert.ok(lo < hi, `${label}: inverted or degenerate smoothstep(${m[1]}, ${m[2]}, ...)`);
    checked++;
  }
  assert.ok(checked > 0, `${label}: expected at least one smoothstep call to audit`);
}

function countSamplers(glsl) {
  const code = stripComments(glsl);
  let count = 0;
  const re = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?sampler\w+\s+([^;]+);/g;
  for (const m of code.matchAll(re)) {
    const vars = m[1].split(',').map((v) => v.trim()).filter(Boolean);
    count += vars.length;
  }
  return count;
}

function assertPhotorealGlassBlock(glsl, label) {
  const code = stripComments(glsl);
  // 1. Live sky & clouds reflection via reflectSkyAndClouds
  assert.match(code, /reflectSkyAndClouds\s*\(\s*skyDir\s*,\s*vWorld\s*,/, `${label}: must use reflectSkyAndClouds`);
  // 2. Guarded atan & opposite-skyline procedural mirror below horizon
  assert.match(code, /length\s*\(\s*(?:rNorm|rn)\.xz\s*\)\s*>\s*1e-4/, `${label}: must guard atan/normalize xz against zero-length`);
  assert.match(code, /float\s+azRefl\s*=\s*atan\s*\(\s*rxz\.y\s*,\s*rxz\.x\s*\)/, `${label}: must compute guarded azRefl`);
  assert.match(code, /float\s+skyLineH\s*=/, `${label}: must compute procedural opposite-skyline height`);
  assert.match(code, /float\s+inOppTower\s*=\s*1\.0\s*-\s*smoothstep\s*\(\s*skyLineH\s*-\s*0\.02\s*,\s*skyLineH\s*\+\s*0\.02\s*,\s*reflElev\s*\)/, `${label}: must blend opposite skyline smoothly`);
  assert.match(code, /length\s*\(\s*uSunDir\.xz\s*\)\s*>\s*1e-4/, `${label}: must guard uSunDir.xz normalize`);
  assert.match(code, /vec3\s+oppBounce\s*=/, `${label}: must include warm sunset glass-to-glass bounce`);
  assert.match(code, /vec3\s+oppNight\s*=/, `${label}: must include night city window glints on opposite towers`);
  // 3. Per-pane micro-tilt glass normal wobble out to skyline viewing distance (~960-980 m)
  assert.match(code, /vec3\s+nRefl\s*=\s*n\s*;/, `${label}: must initialize nRefl`);
  assert.match(code, /smoothstep\s*\(\s*(?:260|280)\.\s*,\s*(?:960|980)\.\s*,/, `${label}: wobbleFade must reach skyline viewing distance`);
  assert.match(code, /float\s+tiltU\s*=/, `${label}: must perturb reflection normal horizontally per pane`);
  assert.match(code, /float\s+tiltV\s*=/, `${label}: must perturb reflection normal vertically per pane`);
  // 4. True Schlick 5th-power grazing Fresnel
  assert.match(code, /float\s+omv5\s*=\s*omv2\s*\*\s*omv2\s*\*\s*omv\s*;/, `${label}: must use true 5th-power Schlick Fresnel`);
  // 5. Dual-lobe golden sunset solar strip specular + lunar glint
  assert.match(code, /pow\s*\(\s*sunDot\s*,\s*160\.\s*\)/, `${label}: must compute tight blazing solar core specular`);
  assert.match(code, /pow\s*\(\s*sunDot\s*,\s*28\.\s*\)/, `${label}: must compute warm broad solar sheen`);
  assert.match(code, /moonGlint/, `${label}: must compute lunar glass glint`);
  // 6. WebGL2 sampler budget & smoothstep safety
  const samplers = countSamplers(glsl);
  assert.ok(samplers <= 16, `${label}: uses ${samplers} samplers (WebGL2 min limit 16)`);
  assertNoInvertedNumericSmoothstep(glsl, label);
}

test('survey-facade.ts overhauls Umeda Sky & Osaka Station curtain walls with architectural glazing overlay & full mirror reflections', () => {
  const env = createEnv();
  const photoTex = new THREE.DataTexture(new Uint8Array([140, 145, 155, 255]), 1, 1);
  photoTex.colorSpace = THREE.SRGBColorSpace;
  const srcPhoto = new THREE.MeshStandardMaterial({ map: photoTex });
  const srcPlain = new THREE.MeshStandardMaterial();
  const matPhoto = surveyFacadeMaterial(srcPhoto, env, 6);
  const matPlain = surveyFacadeMaterial(srcPlain, env, 6);

  try {
    assert.equal(matPhoto.customProgramCacheKey(), 'survey-facade');
    assert.equal(matPlain.customProgramCacheKey(), 'survey-facade');
    const fs = matPhoto.fragmentShader;

    assertPhotorealGlassBlock(fs, 'survey-facade.ts');
    // Early-Z pure (zero fragment discard)
    assert.doesNotMatch(stripComments(fs), /\bdiscard\s*;/, 'survey-facade.ts must keep zero discard');
    // Tall glass tower detection & neutral curtain-wall glazing detection (not just pure blue chroma)
    assert.match(fs, /float\s+tallGlass\s*=\s*vertical\s*\*\s*smoothstep\s*\(\s*10\.\s*,\s*28\.\s*,\s*height\s*\)/);
    assert.match(fs, /float\s+neutralCurtain\s*=/);
    assert.match(fs, /float\s+warmStone\s*=/);
    assert.match(fs, /vec3\s+archFacade\s*=/);
    assert.match(fs, /float\s+mullion\s*=/);
    assert.match(fs, /float\s+spandrel\s*=/);
    assert.match(fs, /float\s+winPane\s*;/);
    // Atmospheric & weather contracts preserved
    assert.match(fs, /\bapplyHaze\s*\(/);
    assert.match(fs, /\bapplyValleyMistEmit\s*\(\s*applyHaze\s*\(/);
    assert.match(fs, /\bapplySurfaceRainWeather\s*\(/);
    assert.match(fs, /\bsnowCoverAt\s*\(/);
    assert.match(fs, /\bapplySnowShading\s*\(/);
  } finally {
    photoTex.dispose();
    srcPhoto.dispose();
    srcPlain.dispose();
    matPhoto.dispose();
    matPlain.dispose();
  }
});

test('voxel-buildings.ts upgrades curtain-wall reflections while preserving Early-Z purity, Kyoto machiya matte look, and verbatim test anchors', () => {
  assert.doesNotMatch(stripComments(VOXEL_BUILDING_STEADY_FS), /\bdiscard\s*;/, 'VOXEL_BUILDING_STEADY_FS must have zero discard');
  for (const [label, fs] of [
    ['VOXEL_BUILDING_STEADY_FS', VOXEL_BUILDING_STEADY_FS],
    ['VOXEL_BUILDING_FS', VOXEL_BUILDING_FS],
  ]) {
    assertPhotorealGlassBlock(fs, label);
    assert.match(fs, /float reflGain = mix\(\.12, \.24, dayKeep\)/);
    assert.match(fs, /float paneWobbleSeed = 0\.;/);
    assert.match(fs, /vec3 nRefl = n;/);
    assert.match(fs, /!isMachiya/, `${label}: Kyoto wooden machiya must stay excluded from curtain-wall wobble`);
    assert.match(fs, /shadeVoxelSurface\(/);
    assert.match(fs, /valleyMistTransmittance\(vWorld\)/);
    assert.match(fs, /campus \* clamp\(1\.0 - uCampusDetail/);
  }
});

test('buildings.ts, landmark-builder.ts, and nationwide-city.ts share unified photorealistic glass reflections within WebGL2 budgets', () => {
  // 1. buildings.ts (Kansai BUILDING_FS)
  assertPhotorealGlassBlock(BUILDING_FS, 'buildings.ts BUILDING_FS');
  const firstDiscard = BUILDING_FS.indexOf('discard;');
  assert.ok(firstDiscard > BUILDING_FS.indexOf('sunShadow(vWorld, n)'));
  assert.ok(firstDiscard > BUILDING_FS.indexOf('fwidth(vWall)'));
  assert.ok(firstDiscard > BUILDING_FS.indexOf('dFdx(vWorld)'));
  assert.ok(BUILDING_FS.includes('if (paneCoverage > .001)'));
  assert.ok(BUILDING_FS.includes('if (uCity > .001)'));
  assert.match(BUILDING_FS, /wooden \? 0\. : 1\./, 'buildings.ts keeps wooden houses free of curtain-wall wobble');

  const env = createEnv();

  // 2. landmark-builder.ts (Abeno Harukas / Kansai skyscraper landmarks)
  const lb = createLandmarkBuilder();
  pushQuad(lb, [0, 0, 0], [10, 0, 0], [10, 40, 0], [0, 40, 0], [0, 0, 1], [0.2, 0.3, 0.45], 0.8, 0.9, 1);
  const lmGroup = finalizeLandmarkGroup(lb, env, 'test-tower');
  const lmMesh = lmGroup.children.find((c) => c instanceof THREE.Mesh);
  assert.ok(lmMesh && lmMesh.material instanceof THREE.ShaderMaterial);
  assertPhotorealGlassBlock(lmMesh.material.fragmentShader, 'landmark-builder.ts');
  assert.doesNotMatch(stripComments(lmMesh.material.fragmentShader), /\bdiscard\s*;/, 'landmark-builder.ts stays Early-Z pure');

  // 3. nationwide-city.ts (Tokyo/Osaka/regional MVT & skyline skyscrapers)
  const nwCity = createNationwideCity(env);
  const warmup = nwCity.getWarmupGroup();
  const bldMesh = warmup.children[0];
  assert.ok(bldMesh instanceof THREE.Mesh && bldMesh.material instanceof THREE.ShaderMaterial);
  assertPhotorealGlassBlock(bldMesh.material.fragmentShader, 'nationwide-city.ts');
  assert.doesNotMatch(stripComments(bldMesh.material.fragmentShader), /\bdiscard\s*;/, 'nationwide-city.ts building shader stays Early-Z pure');

  // Cleanup
  lmMesh.geometry.dispose();
  lmMesh.material.dispose();
  warmup.traverse((o) => {
    if (o instanceof THREE.Mesh || o instanceof THREE.Points) o.geometry.dispose();
  });
  nwCity.dispose();
});
