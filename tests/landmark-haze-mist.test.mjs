import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import {
  createLandmarkNightWarmupGroup,
  createLandmarkShaderMaterial,
  prepareLandmarkNight,
} from '../src/scripts/hero/landmark-night.ts';
import { surveyFacadeMaterial } from '../src/scripts/hero/survey-facade.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/**
 * Verify every numeric-literal smoothstep(lo, hi, x) call satisfies lo < hi (GLSL ES 3.00 UB guard).
 */
function assertNoInvertedSmoothstep(glsl, label) {
  const codeOnly = glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const literalRe = /\bsmoothstep\s*\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,/gi;
  let checked = 0;
  for (const m of codeOnly.matchAll(literalRe)) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    assert.ok(lo < hi, `${label}: inverted or degenerate smoothstep(${m[1]}, ${m[2]}, ...)`);
    checked++;
  }
  assert.ok(checked > 0, `${label}: expected at least one smoothstep call to audit`);
}

test('prepareLandmarkNight converts high-metalness PLATEAU & untextured non-UV meshes into unified atmospheric ShaderMaterial', () => {
  const env = createEnv();

  // Textured high-metalness PLATEAU material (like kyoto-aquarium / kyoto-old-office / Expo tiles)
  const photoTex = new THREE.DataTexture(new Uint8Array([180, 160, 140, 255]), 1, 1);
  photoTex.colorSpace = THREE.SRGBColorSpace;
  let photoDisposed = false;
  photoTex.addEventListener('dispose', () => { photoDisposed = true; });

  const plateauTextured = new THREE.MeshStandardMaterial({
    name: 'Walls',
    map: photoTex,
    color: new THREE.Color(0.9, 0.85, 0.8),
    metalness: 1.0,
    roughness: 0.2,
    side: THREE.FrontSide,
  });
  let plateauTexturedDisposed = false;
  plateauTextured.addEventListener('dispose', () => { plateauTexturedDisposed = true; });

  // Untextured submesh without UV attribute (PLATEAU primitive 0 pattern)
  const plateauUntextured = new THREE.MeshStandardMaterial({
    name: 'Roof',
    color: new THREE.Color(0.5, 0.5, 0.52),
    metalness: 1.0,
    roughness: 0.1,
    side: THREE.DoubleSide,
  });
  let plateauUntexturedDisposed = false;
  plateauUntextured.addEventListener('dispose', () => { plateauUntexturedDisposed = true; });

  // Also test MeshLambertMaterial and MeshPhysicalMaterial conversion
  const lambertMat = new THREE.MeshLambertMaterial({ name: 'Cladding', color: new THREE.Color(0.7, 0.6, 0.5) });
  const physMat = new THREE.MeshPhysicalMaterial({ name: 'Glazing', color: new THREE.Color(0.6, 0.75, 0.76), transparent: true, opacity: 0.45, depthWrite: false });

  const uvGeo = new THREE.BoxGeometry(2, 4, 2);
  const noUvGeo = new THREE.BufferGeometry();
  noUvGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 2, 0, 0, 0, 2, 0], 3));
  noUvGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));

  const texturedMesh = new THREE.Mesh(uvGeo, plateauTextured);
  const noUvMesh = new THREE.Mesh(noUvGeo, plateauUntextured);
  const multiMesh = new THREE.Mesh(uvGeo, [lambertMat, physMat]);
  const root = new THREE.Group();
  root.add(texturedMesh, noUvMesh, multiMesh);

  try {
    prepareLandmarkNight(root, 'kyoto-aquarium', env, 24);

    assert.equal(plateauTexturedDisposed, true, 'replaced textured source material is disposed');
    assert.equal(plateauUntexturedDisposed, true, 'replaced untextured source material is disposed');
    assert.equal(photoDisposed, false, 'transferred map texture is NOT disposed');

    assert.ok(texturedMesh.material instanceof THREE.ShaderMaterial, 'textured mesh uses custom ShaderMaterial');
    assert.ok(noUvMesh.material instanceof THREE.ShaderMaterial, 'non-UV untextured mesh uses custom ShaderMaterial');
    assert.ok(multiMesh.material[0] instanceof THREE.ShaderMaterial, 'MeshLambertMaterial converted');
    assert.ok(multiMesh.material[1] instanceof THREE.ShaderMaterial, 'MeshPhysicalMaterial converted');

    const matTex = texturedMesh.material;
    const matNoUv = noUvMesh.material;
    const matGlass = multiMesh.material[1];

    // Both textured and untextured non-UV primitives share one program cache key
    assert.equal(matTex.customProgramCacheKey(), 'landmark-night');
    assert.equal(matNoUv.customProgramCacheKey(), 'landmark-night');
    assert.equal(matTex.uniforms.uMap.value, photoTex);
    assert.equal(matTex.uniforms.uHasMap.value, 1);
    assert.equal(matTex._ownedMap, photoTex, 'owned map exposed for 3d-tiles-renderer cleanup');
    assert.equal(matNoUv.uniforms.uHasMap.value, 0);
    assert.equal(matNoUv.uniforms.uMap.value.userData?.sharedFallback, true);
    assert.equal(matNoUv._ownedMap, undefined, 'shared fallback texture must never be exposed for disposal');
    assert.equal(matGlass.transparent, true);
    assert.equal(matGlass.depthWrite, false);
    assert.equal(matGlass.uniforms.uOpacity.value, 0.45);
    assert.equal(matTex.defines?.USE_ALPHA_TEST, undefined, 'opaque landmark omits USE_ALPHA_TEST to preserve Early-Z');

    // Full atmospheric, lighting, weather, and night shader wiring
    const fs = matTex.fragmentShader;
    assert.match(fs, /\bshade\s*\(/);
    assert.match(fs, /\bsunShadow\s*\(/);
    assert.match(fs, /\bapplyHaze\s*\(/);
    assert.match(fs, /\bapplyValleyMistEmit\s*\(\s*applyHaze\s*\(/);
    assert.match(fs, /\bsnowCoverAt\s*\(/);
    assert.match(fs, /\bsnowMixAlbedo\s*\(/);
    assert.match(fs, /\bapplySnowShading\s*\(/);
    assert.match(fs, /\bapplySurfaceRainWeather\s*\(/);
    assert.match(fs, /\blandmarkNight\s*\(/);
    assert.match(fs, /if\s*\(\s*!gl_FrontFacing\s*\)\s*n\s*=\s*-n;/);
    assert.match(fs, /max\s*\(\s*fwidth\s*\(\s*nightCell\s*\)\s*,\s*vec2\s*\(/);
    // WebGL2 hardware sRGB decode: never double-gamma-decode uMap
    assert.doesNotMatch(fs, /pow\s*\(\s*tex\.rgb/);
    assertNoInvertedSmoothstep(fs, 'landmark-night fragmentShader');
  } finally {
    uvGeo.dispose();
    noUvGeo.dispose();
    photoTex.dispose();
    if (texturedMesh.material instanceof THREE.Material) texturedMesh.material.dispose();
    if (noUvMesh.material instanceof THREE.Material) noUvMesh.material.dispose();
    for (const m of multiMesh.material) m.dispose();
  }
});

test('prepareLandmarkNight handles vertexColors safely, supports alphaTest & emissive, and builds valid warmup group', () => {
  const env = createEnv();

  // Geometry WITH COLOR_0 vs WITHOUT COLOR_0 sharing a vertexColors:true material
  const vcGeo = new THREE.BufferGeometry();
  vcGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  vcGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  vcGeo.setAttribute('color', new THREE.Float32BufferAttribute([1, 0.2, 0.1, 1, 1, 0.2, 0.1, 1, 1, 0.2, 0.1, 1], 4));

  const noVcGeo = new THREE.BufferGeometry();
  noVcGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  noVcGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));

  const sharedVcSrc = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const vcMesh = new THREE.Mesh(vcGeo, sharedVcSrc);
  const noVcMesh = new THREE.Mesh(noVcGeo, sharedVcSrc);
  const g = new THREE.Group();
  g.add(vcMesh, noVcMesh);

  // Emissive + alphaTest direct createLandmarkShaderMaterial check
  const emTex = new THREE.DataTexture(new Uint8Array([255, 180, 90, 255]), 1, 1);
  emTex.colorSpace = THREE.SRGBColorSpace;
  const emSrc = new THREE.MeshStandardMaterial({
    emissive: new THREE.Color(0.8, 0.5, 0.2),
    emissiveMap: emTex,
    emissiveIntensity: 1.5,
    alphaTest: 0.5,
  });
  const emMat = createLandmarkShaderMaterial(emSrc, env, { id: 'expo-2025', groundY: 7.5 });
  const strippedMat = createLandmarkShaderMaterial(emSrc, env, { id: 'osaka-keep', groundY: 12, stripSourceEmissive: true });
  const warmup = createLandmarkNightWarmupGroup(env);

  try {
    prepareLandmarkNight(g, 'kobe-port-tower', env, 5);
    assert.equal(vcMesh.material.vertexColors, true, 'mesh with COLOR_0 enables vertexColors');
    assert.equal(vcMesh.material.customProgramCacheKey(), 'landmark-night-vc');
    assert.equal(noVcMesh.material.vertexColors, false, 'mesh lacking COLOR_0 disables vertexColors to avoid black unbound attr');
    assert.equal(noVcMesh.material.customProgramCacheKey(), 'landmark-night');

    // Emissive & alphaTest uniforms
    assert.equal(emMat.defines?.USE_ALPHA_TEST, 1);
    assert.equal(emMat.customProgramCacheKey(), 'landmark-night-alpha');
    assert.equal(emMat.uniforms.uAlphaTest.value, 0.5);
    assert.equal(emMat.uniforms.uHasEmissiveMap.value, 1);
    assert.equal(emMat.uniforms.uEmissiveMap.value, emTex);
    assert.ok(Math.abs(emMat.uniforms.uEmissive.value.r - 1.2) < 1e-5);
    assert.equal(emMat._ownedEmissiveMap, emTex);

    // Stripped legacy GLB emissive (osaka-keep) zeroes uEmissive and disables uHasEmissiveMap
    assert.equal(strippedMat.uniforms.uHasEmissiveMap.value, 0);
    assert.equal(strippedMat.uniforms.uEmissive.value.r, 0);
    assert.equal(strippedMat.uniforms.uEmissive.value.g, 0);
    assert.equal(strippedMat.uniforms.uEmissive.value.b, 0);

    // Alpha-test discard must occur strictly after sunShadow() and fwidth()
    const fs = emMat.fragmentShader;
    const discardIdx = fs.indexOf('discard;');
    assert.ok(discardIdx > fs.indexOf('sunShadow('), 'alpha-test discard runs after sunShadow()');
    assert.ok(discardIdx > fs.indexOf('fwidth('), 'alpha-test discard runs after fwidth()');

    // Warmup group uses live converted ShaderMaterials across FrontSide/DoubleSide and non-VC/VC
    const warmupMeshes = [];
    warmup.group.traverse(o => { if (o instanceof THREE.Mesh) warmupMeshes.push(o); });
    assert.equal(warmupMeshes.length, 4);
    assert.equal(warmup.materials.length, 4);
    for (let i = 0; i < warmupMeshes.length; i++) {
      assert.ok(warmupMeshes[i].material instanceof THREE.ShaderMaterial);
      assert.equal(warmupMeshes[i].material, warmup.materials[i]);
    }
    const keys = new Set(warmup.materials.map(m => m.customProgramCacheKey()));
    assert.deepEqual([...keys].sort(), ['landmark-night', 'landmark-night-vc']);
    assert.ok(warmup.materials.some(m => m.side === THREE.FrontSide));
    assert.ok(warmup.materials.some(m => m.side === THREE.DoubleSide));
  } finally {
    vcGeo.dispose();
    noVcGeo.dispose();
    emTex.dispose();
    emSrc.dispose();
    emMat.dispose();
    strippedMat.dispose();
    vcMesh.material.dispose();
    noVcMesh.material.dispose();
    warmup.disposeGeometry();
    for (const m of warmup.materials) m.dispose();
  }
});

test('regional-expo.ts (enhanceTile & buildGrandRingTimber) and survey-facade.ts wire haze, valley mist, weather, and clean smoothsteps', () => {
  const env = createEnv();

  // 1. regional-expo.ts checks
  const expoSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/regional-expo.ts'), 'utf8');
  assert.match(expoSrc, /import\s*\{[^}]*VALLEY_MIST_GLSL[^}]*\}\s*from\s*['"]\.\/valley-mist-glsl(?:\.ts)?['"]/);
  assert.match(expoSrc, /import\s*\{[^}]*prepareLandmarkNight[^}]*\}\s*from\s*['"]\.\/landmark-night(?:\.ts)?['"]/);
  assert.match(expoSrc, /prepareLandmarkNight\s*\(\s*model\s*,\s*['"]expo-2025['"]\s*,\s*env\s*,/);
  assert.match(expoSrc, /side:\s*THREE\.DoubleSide/);
  assert.match(expoSrc, /anisotropy:\s*aniso/);
  assert.match(expoSrc, /\$\{VALLEY_MIST_GLSL\}/);
  assert.match(expoSrc, /applyValleyMistEmit\s*\(\s*applyHaze\s*\(\s*lit\s*,\s*emit\s*,\s*vWorld\s*\)\s*,\s*emit\s*,\s*vWorld\s*\)/);
  // Audit any smoothstep inside regional-expo.ts GLSL
  const expoFragMatch = expoSrc.match(/fragmentShader:\s*\/\*\s*glsl\s*\*\/\s*`([\s\S]*?)`/);
  assert.ok(expoFragMatch, 'found buildGrandRingTimber fragmentShader');
  const timberFs = expoFragMatch[1];
  assert.match(timberFs, /applyValleyMistEmit\s*\(\s*applyHaze\s*\(/);
  assert.match(timberFs, /applySurfaceRainWeather\s*\(/);
  if (/\bsmoothstep\s*\(/.test(timberFs)) {
    assertNoInvertedSmoothstep(timberFs, 'regional-expo buildGrandRingTimber');
  }

  // 2. survey-facade.ts runtime check
  const photoTex = new THREE.DataTexture(new Uint8Array([160, 170, 190, 255]), 1, 1);
  photoTex.colorSpace = THREE.SRGBColorSpace;
  const srcWithPhoto = new THREE.MeshStandardMaterial({ map: photoTex });
  const srcNoPhoto = new THREE.MeshStandardMaterial();
  const sfPhoto = surveyFacadeMaterial(srcWithPhoto, env, 8);
  const sfPlain = surveyFacadeMaterial(srcNoPhoto, env, 8);
  try {
    assert.equal(sfPhoto.customProgramCacheKey(), 'survey-facade');
    assert.equal(sfPlain.customProgramCacheKey(), 'survey-facade');
    const fs = sfPhoto.fragmentShader;
    assert.match(fs, /\bapplyHaze\s*\(/);
    assert.match(fs, /\bapplyValleyMistEmit\s*\(\s*applyHaze\s*\(/);
    assert.match(fs, /\bapplySurfaceRainWeather\s*\(/);
    assert.match(fs, /\bsnowCoverAt\s*\(/);
    assert.match(fs, /\bapplySnowShading\s*\(/);
    assertNoInvertedSmoothstep(fs, 'survey-facade fragmentShader');
  } finally {
    photoTex.dispose();
    srcWithPhoto.dispose();
    srcNoPhoto.dispose();
    sfPhoto.dispose();
    sfPlain.dispose();
  }

  // 3. build_surveyed_sites.py normalizes PLATEAU PBR factors to matte architecture
  const pySrc = fs.readFileSync(path.join(ROOT, 'tools/kansai-data/build_surveyed_sites.py'), 'utf8');
  assert.match(pySrc, /pbr\['metallicFactor'\]\s*=\s*0\.0/);
  assert.match(pySrc, /pbr\['roughnessFactor'\]\s*=\s*0\.88/);
});
