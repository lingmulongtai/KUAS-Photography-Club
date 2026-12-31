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

test('Phase 3 voxel-trees.ts: organic billowing silhouette, metric domed crownDir, NaN-proof leafN, softened foliageAo & guarded rim with Early-Z intact', () => {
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

      // Watertight organic silhouette rounding (+/-0.24m) & leaf flutter + metric-balanced domed canopy direction
      assert.match(vs, /vec3 organicCanopyLobe\(/);
      assert.match(vs, /wX \* \.24, wY \* \.20, wZ \* \.24/);
      assert.match(vs, /vec3 organicLeafFlutter\(/);
      assert.match(vs, /smoothstep\(\.15, \.85, localY\)/);
      assert.match(vs, /1\. - farness \* \.7/);
      assert.match(vs, /varying vec3 vCrownDir;/);
      assert.match(vs, /vec3 crownRaw = vec3\(position\.x, \(aLocalY - \.48\) \* 3\.4, position\.z\);/);
      assert.match(vs, /vec3 crownDir = crownLen > 1e-4 \? crownRaw \/ crownLen : vec3\(0\., 1\., 0\.\);/);
      assert.match(vs, /crownDir\.xz = rot90XZ\(crownDir\.xz, iShape\.x\);/);
      assert.doesNotMatch(vs, /max\(position\.y - \.35/, `${key} must not treat metric position.y as normalized [0..1]`);

      // Early-Z lock & NaN-proof organic foliage shading + softened cube-corner AO
      assert.doesNotMatch(fs, /\bdiscard\s*;/, `${key} must have ZERO discard in steady-state color shader`);
      assert.match(fs, /fwidth\(vVoxel\.xy\)/);
      assert.match(fs, /sunShadow\(vWorld, n\)/);
      assert.match(fs, /vec3 crownN = length\(vCrownDir\) > 1e-4 \? normalize\(vCrownDir\) : n;/);
      assert.match(fs, /vec3 baseLeafN = mix\(n, crownN, \.78\);/);
      assert.match(fs, /baseLeafN = dot\(baseLeafN, baseLeafN\) > 1e-4 \? normalize\(baseLeafN\) : crownN;/);
      assert.match(fs, /leafN = normalize\(baseLeafN \+ leafPerturb \* \.82\);/);
      assert.match(fs, /float foliageAo = vPart < \.5 \? mix\(1\.0, vVoxel\.z, \.30\) : vVoxel\.z;/);
      assert.match(fs, /vnoise\(vWorld\.xz \* 2\.2 \+ vWorld\.y \* 1\.8\)/);
      assert.match(fs, /vnoise\(vWorld\.zy \* 5\.2 - vWorld\.x \* 4\.4\)/);
      assert.match(fs, /float pocketShade = mix\(\.68, 1\.16,/);
      assert.match(fs, /float barkSeamMask = step\(\.5, vPart\);/);
      assert.match(fs, /vec3 shadeNLoc = vPart < \.5 \? vec3\(0\., 1\., 0\.\) : nLoc;/);

      // No pow(0.0, y) NaN hazard on rim & bloom shoulder below 1.05
      assert.match(fs, /float leafRim = rimBase > 1e-4 \? pow\(max\(rimBase, 1e-4\), 2\.5\) : 0\.;/);
      assert.doesNotMatch(fs, /pow\s*\(\s*max\s*\(\s*1\.0\s*-\s*abs\(/, `${key} must guard pow(0, y)`);
      assert.match(fs, /(?:folLuma > \.92|sakLuma > \.88)/, `${key} must apply soft highlight shoulder below 1.05`);
    }

    const dMat = mesh.userData.depthMaterial;
    if (dMat) {
      checkedDepth++;
      assert.match(dMat.vertexShader, /organicCanopyLobe\(/, 'depth vertex shader must match organic silhouette rounding');
      assert.match(dMat.vertexShader, /wX \* \.24, wY \* \.20, wZ \* \.24/, 'depth vertex shader must mirror +/-0.24m billowing');
      assert.match(dMat.vertexShader, /organicLeafFlutter\(/, 'depth vertex shader must match leaf wind flutter');
    }
  }

  assert.ok(checkedColor >= 4, `expected >= 4 voxel tree color materials, got ${checkedColor}`);
  assert.ok(checkedDepth >= 4, `expected >= 4 voxel tree depth materials, got ${checkedDepth}`);
  forest.dispose();
});

test('Phase 3 numerical invariants: metric crownDir orientation, NaN-proof leafPerturb bound & 1.04 bloom shoulder', () => {
  const evalCrownDir = (px, localY, pz) => {
    const rx = px;
    const ry = (localY - 0.48) * 3.4;
    const rz = pz;
    const len = Math.hypot(rx, ry, rz);
    return len > 1e-4 ? [rx / len, ry / len, rz / len] : [0, 1, 0];
  };

  // Vertical mid-side canopy wall (radius ~3.2 m, aLocalY = 0.65) must point cleanly outward horizontally (never >= 0.70 snow threshold!)
  const sideDir = evalCrownDir(3.2, 0.65, 0);
  assert.ok(sideDir[1] >= 0 && sideDir[1] <= 0.35, `expected side crownDir.y in [0..0.35], got ${sideDir[1]}`);
  assert.ok(sideDir[0] > 0.90, `expected strong horizontal outward component, got ${sideDir[0]}`);

  // Crown top (radius ~0.6 m, aLocalY = 1.0) must point cleanly upward (>= 0.70 so winter snow sits on tops)
  const topDir = evalCrownDir(0.6, 1.0, 0);
  assert.ok(topDir[1] >= 0.85, `expected top crownDir.y >= 0.85, got ${topDir[1]}`);

  // Crown underside (aLocalY = 0.35) must point gently downward
  const underDir = evalCrownDir(2.0, 0.35, 0);
  assert.ok(underDir[1] < 0, `expected underside crownDir.y < 0, got ${underDir[1]}`);

  // Degenerate center fallback must be unit upward and finite
  const centerDir = evalCrownDir(0, 0.48, 0);
  assert.deepEqual(centerDir, [0, 1, 0]);

  // Worst-case |leafPerturb * 0.82| strictly < 0.75 < 1.0 => normalize(baseLeafN + leafPerturb * 0.82) is 100% NaN-proof
  const maxX = 0.5 * (0.68 + 0.36);
  const maxY = 0.5 * (0.42 + 0.22);
  const maxZ = 0.5 * (0.68 + 0.36);
  const maxScaledPerturb = Math.hypot(maxX, maxY, maxZ) * 0.82;
  assert.ok(maxScaledPerturb < 0.75, `expected |leafPerturb * 0.82| < 0.75, got ${maxScaledPerturb}`);

  // Bloom shoulder parity: caps strictly below 1.05 daytime bloom threshold even for extreme input luminance
  for (const luma of [0.95, 1.5, 5.0, 100.0]) {
    const soft = 0.92 + (0.12 * (luma - 0.92)) / (0.12 + (luma - 0.92));
    assert.ok(soft > 0.92 && soft < 1.045, `expected shoulder(${luma}) in (0.92, 1.045), got ${soft}`);
  }
});

test('Phase 3 voxel-tree-impostor.ts: metric domed normal bake, NaN-proof normals, guarded rim & 1.04 bloom-shoulder parity', () => {
  const src = read('src/scripts/hero/voxel/voxel-tree-impostor.ts');
  assertNoInvertedNumericSmoothstep(src, 'voxel-tree-impostor.ts');

  // Preserved impostor projection & horizon contracts
  assert.match(src, /float uScale = length\(uTpl \* instScale\);/);
  assert.match(src, /float dScale = length\(viewDirW \* instScale\);/);
  assert.match(src, /uniform float uGroundFar;/);
  assert.match(src, /smoothstep\(uGroundFar \* \.84, uGroundFar, radialDist\)/);

  // Metric-balanced domed bake normal matching voxel-trees.ts (no metric position.y - .35 bug)
  assert.match(src, /in float aLocalY;/);
  assert.match(src, /vec3 crownRaw = vec3\(position\.x, \(aLocalY - \.48\) \* 3\.4, position\.z\);/);
  assert.match(src, /vec3 blendedN = mix\(normal, crownDir, \.78\);/);
  assert.match(src, /dot\(blendedN, blendedN\) > 1e-4 \? normalize\(blendedN\) : crownDir/);
  assert.doesNotMatch(src, /max\(position\.y - \.35/, 'impostor bake shader must not treat metric position.y as [0..1]');

  // Seamless L0/L1 matching: leaf-cluster pockets, guarded rim pow, and 1.04 bloom shoulder parity
  assert.match(src, /float impCluster = vnoise\(surfPos\.xz \* \.38 \+ surfPos\.y \* \.28\)/);
  assert.match(src, /float impPocket = mix\(\.80, 1\.12,/);
  assert.match(src, /float leafRim = rimBase > 1e-4 \? pow\(max\(rimBase, 1e-4\), 2\.5\) : 0\.;/);
  assert.doesNotMatch(src, /pow\s*\(\s*max\s*\(\s*1\.0\s*-\s*abs\(/, 'impostor shader must guard pow(0, y)');
  assert.match(src, /vec3 rimGlow =/);
  assert.match(src, /if \(fLuma > \.92\) \{/);
  assert.match(src, /float softF = \.92 \+ \(\.12 \* \(fLuma - \.92\)\) \/ \(\.12 \+ \(fLuma - \.92\)\);/);
});

test('Phase 3 trees.ts: NaN-proof domed normals, guarded pow(0, y) & 1.04 bloom-shoulder parity', () => {
  const src = read('src/scripts/hero/trees.ts');
  assertNoInvertedNumericSmoothstep(src, 'trees.ts');

  assert.doesNotMatch(src, /step\(vVox,\s*0\.\)/, 'leaf-clump micro-normals must not be dead-gated off for vVox > 0');
  assert.match(src, /varying vec3 vCrownDir;/);
  assert.match(src, /vec3 crownRaw = vec3\(position\.x, \(position\.y - \.50\) \* \.85, position\.z\);/);
  assert.match(src, /vec3 crownN = length\(vCrownDir\) > 1e-4 \? normalize\(vCrownDir\) : n;/);
  assert.match(src, /vec3 baseN = mix\(n, crownN, \.72\);/);
  assert.match(src, /n = dot\(baseN, baseN\) > 1e-4 \? normalize\(baseN\) : crownN;/);
  assert.match(src, /n = dot\(nClump, nClump\) > 1e-4 \? normalize\(nClump\) : n;/);
  assert.match(src, /if \(vVox > 0\.\) alb \*= \.90 \+ \.22 \* vVox;/);

  // Zero pow(0, y) NaN hazards + bloom-shoulder parity below 1.05
  assert.match(src, /vec3 alb = pow\(max\(vTint, vec3\(1e-4\)\), vec3\(2\.2\)\) \* 1\.05;/);
  assert.match(src, /float back = \(backDot > 1e-4 \? pow\(max\(backDot, 1e-4\), 3\.5\) : 0\.\) \* \(1\. - vBark\);/);
  assert.match(src, /float rim = \(rimBase > 1e-4 \? pow\(max\(rimBase, 1e-4\), 2\.5\) : 0\.\) \* \(1\. - vBark\)/);
  assert.doesNotMatch(src, /pow\s*\(\s*backDot\s*,/, 'trees.ts must guard pow(0, 3.5)');
  assert.doesNotMatch(src, /pow\s*\(\s*max\s*\(\s*1\.0\s*-\s*abs\(/, 'trees.ts must guard pow(0, 2.5)');
  assert.match(src, /if \(fLuma > \.92\) \{/);
  assert.match(src, /float softF = \.92 \+ \(\.12 \* \(fLuma - \.92\)\) \/ \(\.12 \+ \(fLuma - \.92\)\);/);
});

test('Phase 3 voxel-terrain.ts: smooth parkLawnMask, whisper-subtle velvet grass sheen (no pow 3.0) & all terrain contracts intact', () => {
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

  // Preserved contracts
  assert.match(opaqueFs, /float mosaicWeight = 0\.0;/);
  assert.match(opaqueFs, /exp2\(octHi\)/);
  assert.match(opaqueFs, /terraceBand/);
  assert.match(opaqueFs, /voxelGridLine/);
  assert.match(opaqueFs, /sunShadow\(vWorld, n\)/);
  assert.match(opaqueFs, /vec3 roadLampEmit = emit;/);
  assert.match(opaqueFs, /applyWetRoadShading\(/);

  // Smooth chroma-feathered parkLawnMask + exact zero-NaN g3 velvet sheen (never bright yellow)
  assert.match(opaqueFs, /float lawnChroma =/);
  assert.match(opaqueFs, /float parkLawnMask = smoothstep\(\.05, \.72, grassPresence\)/);
  assert.match(opaqueFs, /vnoise\(p \* \.045/);
  assert.match(opaqueFs, /1\. - smoothstep\(\.18, \.85, fwWorld\)/);
  assert.match(opaqueFs, /vnoise\(p \* 1\.65/);
  assert.match(opaqueFs, /vnoise\(p \* 4\.2/);
  assert.match(opaqueFs, /float g3 = g \* g \* g;/);
  assert.match(opaqueFs, /float grassGrazing = g3 \* sDot3;/);
  assert.match(opaqueFs, /vec3 turfSheenCol = vec3\(\.82, \.78, \.42\) \* min\(albedo\.g \* 2\.5, \.45\);/);
  assert.match(opaqueFs, /\* 0\.14 \* \(\.58 \+ \.42 \* goldenLow\);/);
  assert.doesNotMatch(opaqueFs, /pow\([^;]+,\s*3\.0\)/, 'voxel-terrain.ts must not use pow(..., 3.0)');

  terrain.dispose();
});

test('Phase 3 terrain.ts & regional-ground.ts: smooth chroma-feathered parkLawnMask & whisper-subtle olive-gold velvet sheen (zero pow 3.0)', () => {
  const terrainSrc = read('src/scripts/hero/terrain.ts');
  const regSrc = read('src/scripts/hero/regional-ground.ts');

  assertNoInvertedNumericSmoothstep(terrainSrc, 'terrain.ts');
  assertNoInvertedNumericSmoothstep(regSrc, 'regional-ground.ts');

  // terrain.ts contracts + smooth parkLawnMask + zero-NaN velvet grass sheen
  assert.match(terrainSrc, /if \(river\.r > \.5 \|\| bayDiscard\) discard;/);
  assert.match(terrainSrc, /float lawnChroma =/);
  assert.match(terrainSrc, /float parkLawnMask = smoothstep\(\.05, \.72, grassPresence\)/);
  assert.match(terrainSrc, /vnoise\(p \* \.045/);
  assert.match(terrainSrc, /1\. - smoothstep\(\.18, \.85, fp\)/);
  assert.match(terrainSrc, /vnoise\(p \* 1\.65/);
  assert.match(terrainSrc, /vnoise\(p \* 4\.2/);
  assert.match(terrainSrc, /float g3 = g \* g \* g;/);
  assert.match(terrainSrc, /float grassGrazing = g3 \* sDot3;/);
  assert.match(terrainSrc, /vec3 turfSheenCol = vec3\(\.82, \.78, \.42\) \* min\(albedo\.g \* 2\.5, \.45\);/);
  assert.match(terrainSrc, /\* 0\.14 \* \(\.58 \+ \.42 \* goldenLow\);/);
  assert.doesNotMatch(terrainSrc, /pow\([^;]+,\s*3\.0\)/, 'terrain.ts must not use pow(..., 3.0)');

  // regional-ground.ts contracts + smooth Grand Green Osaka / Kansai parkLawnMask + zero-NaN velvet grass sheen
  assert.match(regSrc, /regional-ground-v1/);
  assert.match(regSrc, /float lawnChroma=/);
  assert.match(regSrc, /float parkLawnMask=/);
  assert.match(regSrc, /:smoothstep\(\.05,\.72,lawnGreen\)/);
  assert.match(regSrc, /vnoise\(vGeo\*\.045/);
  assert.match(regSrc, /1\.-smoothstep\(\.18,\.85,groundFp\)/);
  assert.match(regSrc, /vnoise\(vGeo\*1\.65/);
  assert.match(regSrc, /vnoise\(vGeo\*4\.2/);
  assert.match(regSrc, /float g3=g\*g\*g;/);
  assert.match(regSrc, /float grassGrazing=g3\*sDot3;/);
  assert.match(regSrc, /vec3 turfSheenCol=vec3\(\.82,\.78,\.42\)\*min\(albedo\.g\*2\.5,\.45\);/);
  assert.match(regSrc, /\*0\.14\*\(\.58\+\.42\*goldenLow\);/);
  assert.doesNotMatch(regSrc, /pow\([^;]+,\s*3\.0\)/, 'regional-ground.ts must not use pow(..., 3.0)');
});
