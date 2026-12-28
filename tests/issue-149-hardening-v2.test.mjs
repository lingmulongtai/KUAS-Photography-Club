import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { buildVoxelTransportSpans } from '../src/scripts/hero/voxel/voxel-bridges.ts';
import { packCityInputSync, packVoxelCityBuffers } from '../src/scripts/hero/voxel/voxel-city-pack.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';
import { forestLevelsForTier } from '../src/scripts/hero/forest-layout.ts';
import { buildingLodBudgetForTier, effectiveFarDistance } from '../src/scripts/hero/building-lod.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('compact poly VBO packing uses Int8 normals, Uint16 info, indexed geometry, and tallest-first farBoxes', () => {
  const boxes = [
    { x: 10, z: 10, w: 6, d: 6, h: 6, angle: 0, kind: 0, usage: 0 },
    { x: 30, z: 10, w: 28, d: 24, h: 48, angle: 0, kind: 1, usage: 2 },
    { x: 55, z: 10, w: 12, d: 10, h: 14, angle: 0, kind: 1, usage: 1 },
  ];
  const polys = [
    {
      ring: [80, 10, 102, 10, 102, 28, 92, 28, 92, 22, 80, 22],
      h: 36,
      kind: 1,
      usage: 2,
    },
  ];
  const input = packCityInputSync({ boxes, polys });
  const packed = packVoxelCityBuffers({ height: () => 40 }, input, { emitBeacons: false });
  assert.ok(packed.chunks.length > 0, 'expected packed city chunks');
  const ch = packed.chunks[0];
  assert.ok(ch.poly, 'expected packed extruded poly chunk');
  assert.ok(ch.poly.normal instanceof Int8Array, 'poly normals must be Int8Array');
  assert.ok(ch.poly.aInfo instanceof Uint16Array, 'poly aInfo must be Uint16Array');
  assert.ok(ch.poly.index instanceof Uint16Array || ch.poly.index instanceof Uint32Array, 'poly geometry must be indexed');

  assert.ok(ch.farBox && ch.farBox.count >= 3, 'expected farBox instances');
  // Tallest / largest footprint building (h=48, w=28) must be ordered before small low-rise houses (h=6, w=6)
  // so Tier 0/1 distance thinning preserves 100% of commercial towers & skyline landmarks.
  const firstH = ch.farBox.iSize[1];
  const lastH = ch.farBox.iSize[(ch.farBox.count - 1) * 3 + 1];
  assert.ok(firstH >= lastH, `expected tallest-first farBox ordering (${firstH} >= ${lastH})`);
});

test('commercial towers ship aerial tint uniforms and Tier 0/1 LOD floors', () => {
  const vb = readSrc('src/scripts/hero/voxel/voxel-buildings.ts');
  assert.match(vb, /uAerialTintTex\b/, 'uAerialTintTex uniform present in voxel-buildings.ts');
  assert.match(vb, /uAerialTintBox\b/, 'uAerialTintBox uniform present in voxel-buildings.ts');
  assert.match(vb, /setAerialTint/, 'setAerialTint API exposed on voxel city controller');
  assert.match(vb, /FLAT_SHELL_INDICES/, 'Tier 0 flat roof shell index cap present');

  const t0 = buildingLodBudgetForTier(0);
  assert.ok(t0.farDistance <= 360, `Tier 0 farDistance should be <= 360m, got ${t0.farDistance}`);
  const eff1000 = effectiveFarDistance(0, 1000, t0);
  const eff2000 = effectiveFarDistance(0, 2000, t0);
  assert.ok(eff1000 < eff2000, `Tier 0 effectiveFarDistance should scale with focal length (${eff1000} < ${eff2000})`);
});

test('buildVoxelTransportSpans uses packed TypedArray attributes and honors coarse mobile options', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const ground = () => 30;
  const spans = [
    { kind: 'road', width: 12, level: 1, points: [[0, 0], [320, 0]] },
    { kind: 'rail', width: 7, level: 1, points: [[0, 60], [320, 60]] },
  ];

  const desktop = await buildVoxelTransportSpans(env, rig, spans, ground, []);
  const mobile = await buildVoxelTransportSpans(env, rig, spans, ground, [], {
    stepMetres: 65,
    pierInterval: 65,
  });

  const countTrisAndCheckPacked = (group) => {
    let tris = 0;
    group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const g = obj.geometry;
      assert.ok(g.getAttribute('normal').array instanceof Int8Array, 'transport-span normals must be packed Int8Array');
      assert.ok(g.getAttribute('aColor').array instanceof Uint8Array, 'transport-span colors must be packed Uint8Array');
      tris += g.index ? g.index.count / 3 : g.getAttribute('position').count / 3;
      g.dispose();
    });
    return tris;
  };

  const desktopTris = countTrisAndCheckPacked(desktop.group);
  const mobileTris = countTrisAndCheckPacked(mobile.group);
  assert.ok(desktopTris > 0 && mobileTris > 0, 'both span builds should produce geometry');
  assert.ok(mobileTris < desktopTris, `coarse mobile spans (${mobileTris}) should have fewer tris than desktop (${desktopTris})`);
  assert.ok(mobile.heightAt(160, 0, 1, 0) > 33, 'mobile road deck heightAt remains accurate');
});

test('nationwide ground shader hoists masks to VS, avoids Voronoi loops, uses Gaussian lamps, and calls applyHaze once', () => {
  const src = readSrc('src/scripts/hero/nationwide-ground.ts');
  assert.match(src, /varying\s+float\s+vMetroGlow;/, 'vMetroGlow hoisted to vertex shader');
  assert.match(src, /varying\s+float\s+vAirportMask;/, 'vAirportMask hoisted to vertex shader');
  assert.doesNotMatch(src, /for\s*\(\s*int\s+dy\s*=\s*-1/, '3x3 Voronoi nested loop must stay eliminated for fast FXC compile');

  for (const [label, fsSrc] of [
    ['earlyZ', NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER],
    ['masked', NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER],
  ]) {
    const hazeCalls = (fsSrc.match(/\bapplyHaze\s*\(/g) || []).length;
    const horizonCalls = (fsSrc.match(/\bfadeHorizon\s*\(/g) || []).length;
    // 1 definition inside ENV_GLSL + 1 single call in main() = 2 occurrences
    assert.equal(hazeCalls, 2, `${label} fragment shader should define & call applyHaze() once (got ${hazeCalls})`);
    // 1 definition + 1 single call in main() = 2 occurrences
    assert.equal(horizonCalls, 2, `${label} fragment shader should define & call fadeHorizon() once (got ${horizonCalls})`);
    assert.match(fsSrc, /float\s+cityRamp\s*=\s*smoothstep\(/, `${label} must gate ground lights during dawn/twilight`);
    assert.match(fsSrc, /vec3\s+evalStreetLampsPeriodic\s*\(/, `${label} must include Jacobian-filtered periodic streetlamps`);
    assert.match(fsSrc, /evalStreetLampsPeriodic\s*\(\s*q\s*,/, `${label} must evaluate periodic 2-octave streetlamps`);
  }
});

test('all 5 nationwide subsystems expose getWarmupGroup, airports expose ensureAirportAsync, and minimap fills sea', () => {
  for (const rel of [
    'src/scripts/hero/nationwide-ground.ts',
    'src/scripts/hero/nationwide-city.ts',
    'src/scripts/hero/nationwide-landmarks.ts',
    'src/scripts/hero/airports.ts',
    'src/scripts/hero/nationwide-living.ts',
  ]) {
    assert.match(readSrc(rel), /getWarmupGroup\s*\(/, `${rel} must expose getWarmupGroup()`);
  }
  assert.match(readSrc('src/scripts/hero/airports.ts'), /ensureAirportAsync\s*\(/, 'airports.ts must expose cooperative ensureAirportAsync()');
  assert.match(readSrc('src/scripts/hero/minimap.ts'), /seaFill/, 'minimap.ts must draw ocean/bay seaFill');
  assert.match(readSrc('src/scripts/hero/nationwide-city.ts'), /sampleAerialRgb/, 'nationwide-city.ts must support sampleAerialRgb aerial color matching');
});

test('mobile Tier 0 forest, BirdOverlayPass 2-light warmup, and scene zero-crash & anti-freeze guards stay intact', () => {
  const mobileTier0 = forestLevelsForTier(0.68, 0, true);
  assert.ok(mobileTier0[0].outer <= 45, `Mobile Tier 0 L0 outer should be <= 45m, got ${mobileTier0[0].outer}`);
  assert.ok(mobileTier0[1].outer <= 90, `Mobile Tier 0 L1 outer should be <= 90m, got ${mobileTier0[1].outer}`);

  const postSrc = readSrc('src/scripts/hero/post.ts');
  assert.match(postSrc, /prepareBirdOverlay\s*\(/, 'post.ts must expose prepareBirdOverlay()');

  const shadowSrc = readSrc('src/scripts/hero/shadow.ts');
  assert.match(shadowSrc, /setFastFlight\s*\(/, 'shadow.ts must expose setFastFlight()');

  const sceneSrc = readSrc('src/scripts/hero/scene.ts');
  assert.match(sceneSrc, /adaptiveQuality\.tier\s*===\s*0\s*\?\s*256/, 'Tier 0 must use 256-segment terrain grid');
  assert.match(sceneSrc, /Do NOT prefetch multi-megabyte surrounding resident surveys before Frame 1/, 'boot must never eagerly prefetch surrounding resident surveys before Frame 1');
  assert.match(sceneSrc, /nearLocalTravelEdge/, 'regional ground must unlock when approaching any edge of local travelBounds (including 9 km east border)');
  assert.match(sceneSrc, /nwWarmupComplete\s*&&\s*\(nwZoneActive\s*\|\|\s*nwHasResident\)/, 'per-frame visibility must respect nwWarmupComplete while shaders compile');
  assert.match(sceneSrc, /boxFilter:\s*\(b:[^)]+\)\s*=>\s*cityKeep\(b\)/, 'core Kyoto building colliders must match rendered cityKeep filter');
  assert.match(sceneSrc, /warmupLeaves/, 'nationwide shader warmup must stagger leaves across frames');
  assert.match(sceneSrc, /setTimeout\(r,\s*45000\)/, 'nationwide reveal must wait for warmupReady instead of 12s early stall');

  const airportsSrc = readSrc('src/scripts/hero/airports.ts');
  assert.match(airportsSrc, /tolerance\s*=\s*firstDem\s*\?\s*0\.75\s*:\s*onApproach/, 'airports.ts must reconcile provisional firstDem at 0.75m even while onApproach');

  const rnSrc = readSrc('src/scripts/hero/regional-neighborhoods.ts');
  assert.match(rnSrc, /function clear\(\)/, 'regional-neighborhoods.ts must expose explicit clear() for Kyoto dormancy');

  const homeSrc = readSrc('src/scripts/hero/home.ts');
  assert.match(homeSrc, /\$\{(?:loading|active)Meta\.airport\.ja\}と周辺の地形・街並みを読み込み中…/, 'home.ts loading pill must reflect selected airport dynamically');
});
