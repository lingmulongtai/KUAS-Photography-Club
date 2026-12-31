import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { createVoxelForest } from '../src/scripts/hero/voxel/voxel-trees.ts';
import { buildVoxelTerrain } from '../src/scripts/hero/voxel/voxel-terrain.ts';
import * as THREE from 'three';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function assertNoInvertedNumericSmoothstep(src, label) {
  const re = /smoothstep\s*\(\s*(-?\d*(?:\.\d+)?)\s*,\s*(-?\d*(?:\.\d+)?)\s*,/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[1] === '' || m[2] === '') continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      assert.ok(a < b, `${label}: inverted numeric smoothstep(${m[1]}, ${m[2]})`);
    }
  }
}

function makeDummyTex() {
  const tex = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(128), 4, 4, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

test('Phase 3 voxel-trees.ts: organic billowing silhouette, domed leaf-cluster normals, seamless foliage & golden-hour rim with Early-Z intact', () => {
  const src = read('src/scripts/hero/voxel/voxel-trees.ts');
  assertNoInvertedNumericSmoothstep(src, 'voxel-trees.ts');

  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: () => 45,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };
  const forest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.85);
  forest.plant({ x: 0, z: 0 }, 0);

  let checkedColor = 0;
  let checkedDepth = 0;
  for (const mesh of forest.group.children) {
    const mat = mesh.material;
    const key = mat.customProgramCacheKey();
    if (key.startsWith('voxel-trees-') && !key.includes('depth')) {
      checkedColor++;
      const vs = mat.vertexShader;
      const fs = mat.fragmentShader;

      // Watertight organic silhouette rounding & leaf flutter + domed canopy direction
      assert.match(vs, /vec3 organicCanopyLobe\(/);
      assert.match(vs, /vec3 organicLeafFlutter\(/);
      assert.match(vs, /smoothstep\(\.15, \.85, localY\)/);
      assert.match(vs, /1\. - farness \* \.7/);
      assert.match(vs, /varying vec3 vCrownDir;/);
      assert.match(vs, /crownDir\.xz = rot90XZ\(crownDir\.xz, iShape\.x\);/);

      // Early-Z lock & organic foliage shading
      assert.doesNotMatch(fs, /\bdiscard\s*;/, `${key} must have ZERO discard in steady-state color shader`);
      assert.match(fs, /fwidth\(vVoxel\.xy\)/);
      assert.match(fs, /sunShadow\(vWorld, n\)/);
      assert.match(fs, /leafN = normalize\(mix\(n, crownN, \.56\) \+ leafPerturb\);/);
      assert.match(fs, /vnoise\(vWorld\.xz \* 2\.2 \+ vWorld\.y \* 1\.8\)/);
      assert.match(fs, /vnoise\(vWorld\.zy \* 5\.2 - vWorld\.x \* 4\.4\)/);
      assert.match(fs, /float pocketShade = mix\(\.68, 1\.16,/);
      assert.match(fs, /float barkSeamMask = step\(\.5, vPart\);/);
      assert.match(fs, /vec3 shadeNLoc = vPart < \.5 \? vec3\(0\., 1\., 0\.\) : nLoc;/);
      assert.match(fs, /pow\(max\(1\.0 - abs\(dot\(viewDir, leafN\)\), 0\.0\), 2\.5\)/);
    }

    const dMat = mesh.userData.depthMaterial;
    if (dMat) {
      checkedDepth++;
      assert.match(dMat.vertexShader, /organicCanopyLobe\(/, 'depth vertex shader must match organic silhouette rounding');
      assert.match(dMat.vertexShader, /organicLeafFlutter\(/, 'depth vertex shader must match leaf wind flutter');
    }
  }

  assert.ok(checkedColor >= 4, `expected >= 4 voxel tree color materials, got ${checkedColor}`);
  assert.ok(checkedDepth >= 4, `expected >= 4 voxel tree depth materials, got ${checkedDepth}`);
  forest.dispose();
});

test('Phase 3 voxel-tree-impostor.ts: domed normal bake, leaf-cluster tonal variation & sunset rim glow preserving all impostor contracts', () => {
  const src = read('src/scripts/hero/voxel/voxel-tree-impostor.ts');
  assertNoInvertedNumericSmoothstep(src, 'voxel-tree-impostor.ts');

  // Preserved impostor projection & horizon contracts
  assert.match(src, /float uScale = length\(uTpl \* instScale\);/);
  assert.match(src, /float dScale = length\(viewDirW \* instScale\);/);
  assert.match(src, /uniform float uGroundFar;/);
  assert.match(src, /smoothstep\(uGroundFar \* \.84, uGroundFar, radialDist\)/);

  // Seamless L0/L1 matching: domed bake normal, leaf-cluster pockets, golden-hour backlit & rim glow
  assert.match(src, /vNormalL = aPart < \.5 \? normalize\(mix\(normal, crownDir, \.56\)\) : normal;/);
  assert.match(src, /float impCluster = vnoise\(surfPos\.xz \* \.38 \+ surfPos\.y \* \.28\)/);
  assert.match(src, /float impPocket = mix\(\.80, 1\.12,/);
  assert.match(src, /float leafRim = pow\(max\(1\.0 - abs\(dot\(viewDir, n\)\), 0\.0\), 2\.5\);/);
  assert.match(src, /vec3 rimGlow =/);
});

test('Phase 3 trees.ts: unlocks leaf-clump micro-normals on vVox > 0, softens block contrast & enriches sunset rim translucency', () => {
  const src = read('src/scripts/hero/trees.ts');
  assertNoInvertedNumericSmoothstep(src, 'trees.ts');

  assert.doesNotMatch(src, /step\(vVox,\s*0\.\)/, 'leaf-clump micro-normals must not be dead-gated off for vVox > 0');
  assert.match(src, /varying vec3 vCrownDir;/);
  assert.match(src, /n = normalize\(mix\(n, normalize\(vCrownDir\), \.52\)\);/);
  assert.match(src, /if \(vVox > 0\.\) alb \*= \.90 \+ \.22 \* vVox;/);
  assert.match(src, /float rim = pow\(max\(1\.0 - abs\(dot\(-v, n\)\), 0\.0\), 2\.5\)/);
});

test('Phase 3 voxel-terrain.ts: removes 4-16m checkerboard mosaic quantization & adds Nyquist-guarded botanical park lawn micro-detail + golden grazing sheen', () => {
  const src = read('src/scripts/hero/voxel/voxel-terrain.ts');
  assertNoInvertedNumericSmoothstep(src, 'voxel-terrain.ts');

  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { bounds: [-2000, -2000, 2000, 2000], height: () => 45 };
  const tex = {
    aerialWide: makeDummyTex(),
    aerialWideBox: [-2000, -2000, 2000, 2000],
    aerialCity: makeDummyTex(),
    aerialCityBox: [-1000, -1000, 1000, 1000],
    normalFar: makeDummyTex(),
    normalFarBox: [-2000, -2000, 2000, 2000],
    normalNear: makeDummyTex(),
    normalNearBox: [-1000, -1000, 1000, 1000],
  };
  const terrain = buildVoxelTerrain(env, rig, hf, { x: 0, y: 60, z: 0 }, tex, 32);
  const opaqueFs = terrain.opaqueTerrainMaterial.fragmentShader;
  const cutoutFs = terrain.cutoutTerrainMaterial.fragmentShader;

  // Early-Z opaque shader stays discard-free; cutout keeps river/bay discard
  assert.doesNotMatch(opaqueFs, /\bdiscard\s*;/);
  assert.match(cutoutFs, /if \(river\.r > \.5 \|\| bayDiscard\) discard;/);

  // Coarse checkerboard quantization eliminated while preserving test contracts
  assert.match(opaqueFs, /float mosaicWeight = 0\.0;/);
  assert.match(opaqueFs, /exp2\(octHi\)/);
  assert.match(opaqueFs, /terraceBand/);
  assert.match(opaqueFs, /voxelGridLine/);
  assert.match(opaqueFs, /sunShadow\(vWorld, n\)/);
  assert.match(opaqueFs, /vec3 roadLampEmit = emit;/);

  // Botanical park lawn micro-detail & golden-hour grazing sheen
  assert.match(opaqueFs, /float parkLawnMask =/);
  assert.match(opaqueFs, /vnoise\(p \* \.045/);
  assert.match(opaqueFs, /1\. - smoothstep\(\.18, \.85, fwWorld\)/);
  assert.match(opaqueFs, /vnoise\(p \* 1\.65/);
  assert.match(opaqueFs, /vnoise\(p \* 4\.2/);
  assert.match(opaqueFs, /pow\(max\(1\.0 - max\(dot\(viewDir, n\), 0\.0\), 0\.0\), 3\.0\)/);
  assert.match(opaqueFs, /pow\(max\(dot\(-viewDir, uSunDir\), 0\.0\), 3\.0\)/);

  terrain.dispose();
});

test('Phase 3 terrain.ts & regional-ground.ts: botanical park lawn turf micro-detail & golden grazing sheen for Grand Green Osaka & Kansai parks', () => {
  const terrainSrc = read('src/scripts/hero/terrain.ts');
  const regSrc = read('src/scripts/hero/regional-ground.ts');

  assertNoInvertedNumericSmoothstep(terrainSrc, 'terrain.ts');
  assertNoInvertedNumericSmoothstep(regSrc, 'regional-ground.ts');

  // terrain.ts contracts + park lawn turf
  assert.match(terrainSrc, /if \(river\.r > \.5 \|\| bayDiscard\) discard;/);
  assert.match(terrainSrc, /float parkLawnMask =/);
  assert.match(terrainSrc, /vnoise\(p \* \.045/);
  assert.match(terrainSrc, /1\. - smoothstep\(\.18, \.85, fp\)/);
  assert.match(terrainSrc, /vnoise\(p \* 1\.65/);
  assert.match(terrainSrc, /vnoise\(p \* 4\.2/);
  assert.match(terrainSrc, /float grassGrazing = pow\(max\(1\.0 - max\(dot\(viewDir, n\), 0\.0\), 0\.0\), 3\.0\)/);

  // regional-ground.ts contracts + Grand Green Osaka / Kansai park lawn turf
  assert.match(regSrc, /regional-ground-v1/);
  assert.match(regSrc, /float parkLawnMask=/);
  assert.match(regSrc, /vnoise\(vGeo\*\.045/);
  assert.match(regSrc, /1\.-smoothstep\(\.18,\.85,groundFp\)/);
  assert.match(regSrc, /vnoise\(vGeo\*1\.65/);
  assert.match(regSrc, /vnoise\(vGeo\*4\.2/);
  assert.match(regSrc, /float grassGrazing=pow\(max\(1\.0-max\(dot\(viewDir,n\),0\.0\),0\.0\),3\.0\)/);
});
