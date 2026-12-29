import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  STREETLIFE_ATLAS_CELLS,
  STREETLIFE_FRAGMENT_GLSL,
  STREETLIFE_VERTEX_GLSL,
  buildStreetlifeAtlasAsync,
  computeStreetlifePlacements,
  createStreetlifeAtlasTexture,
  streetlifeBudgetForTier,
} from '../src/scripts/hero/streetlife-atlas.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { USAGE, CLASS } from '../src/scripts/hero/buildings-data.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';

test('Wave M: streetlifeBudgetForTier disables at tier 0 and scales monotonically up to tier 4', () => {
  const t0 = streetlifeBudgetForTier(0);
  const t1 = streetlifeBudgetForTier(1);
  const t2 = streetlifeBudgetForTier(2);
  const t3 = streetlifeBudgetForTier(3);
  const t4 = streetlifeBudgetForTier(4);

  assert.equal(t0.maxInstances, 0);
  assert.equal(t0.maxRadius, 0);
  assert.ok(t1.maxInstances > 0 && t1.maxRadius > 0);
  assert.ok(t2.maxInstances > t1.maxInstances && t2.maxRadius > t1.maxRadius);
  assert.ok(t3.maxInstances > t2.maxInstances && t3.maxRadius > t2.maxRadius);
  assert.ok(t4.maxInstances > t3.maxInstances && t4.maxRadius > t3.maxRadius);
  assert.equal(streetlifeBudgetForTier(NaN).maxInstances, t4.maxInstances);
});

test('Wave M: placements generate signs & road-facing parking bays, exclude rivers/cross-roads, and interleave tiers 1-2', () => {
  const center = toLocal(35.0038, 135.7685); // Shijo-Kawaramachi downtown focus
  const hf = { height: () => 42 };
  const boxes = [];
  for (let i = 0; i < 60; i++) {
    boxes.push({
      x: center.x + (i % 10) * 18 - 90,
      z: center.z + Math.floor(i / 10) * 20 - 60,
      w: 10,
      d: 10,
      h: 14,
      angle: 0,
      ground: 0.4,
      kind: (USAGE.shop << 2) | CLASS.sturdy,
    });
  }
  const lines = [];
  for (let i = 0; i < 20; i++) {
    const z = center.z + 180 + i * 36;
    lines.push({
      kind: LINE.road,
      attr: 3,
      pts: new Float32Array([
        center.x - 160, z,
        center.x - 80, z,
        center.x, z,
        center.x + 80, z,
        center.x + 160, z,
      ]),
    });
  }
  // Add a river polygon covering x in [center.x - 200, center.x + 200], z in [center.z + 500, center.z + 620]
  lines.push({
    kind: LINE.water,
    attr: 0,
    pts: new Float32Array([
      center.x - 200, center.z + 500,
      center.x + 200, center.z + 500,
      center.x + 200, center.z + 620,
      center.x - 200, center.z + 620,
    ]),
  });

  const placed = computeStreetlifePlacements(hf, boxes, lines, 500);
  assert.ok(placed.length > 0, 'should place streetlife props');
  assert.ok(placed.some((p) => p.kind === 'sign'), 'should place commercial projecting signs');
  assert.ok(placed.some((p) => p.kind === 'parkingBay'), 'should place asphalt parking bays');
  assert.ok(placed.some((p) => p.kind === 'parkingSign'), 'should place illuminated coin-parking P-signs');

  // Verify interleaved ordering: even a small Tier-1 prefix contains both signs and parking lots
  const prefix = placed.slice(0, Math.min(20, placed.length));
  assert.ok(prefix.some((p) => p.kind === 'sign'), 'prefix includes signs');
  assert.ok(prefix.some((p) => p.kind === 'parkingBay'), 'prefix includes parking bays');

  for (const p of placed) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
    assert.ok(p.cellIndex >= 0 && p.cellIndex < STREETLIFE_ATLAS_CELLS.length);
    if (p.kind === 'sign') {
      assert.ok(p.y >= 45 && p.y <= 55.5, `sign mounted cleanly below roof eaves with b.ground (y=${p.y})`);
      assert.ok(p.emissive > 1.0, 'shop signs glow at night');
    } else if (p.kind === 'parkingBay') {
      assert.equal(p.emissive, 0, 'asphalt parking bays do not self-emit');
      assert.ok(Math.abs(p.y - 42.045) < 0.05, 'parking bays hug flat ground');
      // Must never fall inside river polygon
      const inRiver = p.z >= center.z + 500 && p.z <= center.z + 620;
      assert.equal(inRiver, false, `parking bay must not spawn inside river (z=${p.z})`);
    }
  }
});

test('Wave M: sign rejects faces clipped by adjacent building and parking bay faces toward the road', () => {
  const center = toLocal(35.0038, 135.7685);
  const hf = { height: () => 40 };
  // Host building surrounded closely on 3 sides (0.5 m gap), open only on +X side
  const host = { x: center.x, z: center.z, w: 8, d: 8, h: 12, angle: 0, kind: (USAGE.shop << 2) | CLASS.sturdy };
  const blockers = [
    { x: center.x, z: center.z + 8.4, w: 12, d: 8, h: 12, angle: 0, kind: (USAGE.shop << 2) | CLASS.sturdy },
    { x: center.x, z: center.z - 8.4, w: 12, d: 8, h: 12, angle: 0, kind: (USAGE.shop << 2) | CLASS.sturdy },
    { x: center.x - 8.4, z: center.z, w: 8, d: 12, h: 12, angle: 0, kind: (USAGE.shop << 2) | CLASS.sturdy },
  ];
  const signsOnly = computeStreetlifePlacements(hf, [host, ...blockers], [], { signHostBoxes: [host], maxInstances: 50 });
  for (const s of signsOnly) {
    assert.ok(s.x > center.x + 3.5, `sign should pick open +X wall, got x=${s.x} vs host.x=${center.x}`);
  }

  // Horizontal east-west road at z = center.z; parking bays must orient local +Z toward road (center.z)
  const roadLines = Array.from({ length: 12 }, (_, idx) => ({
    kind: LINE.road,
    attr: 3,
    pts: new Float32Array([center.x - 100, center.z + idx * 40, center.x + 100, center.z + idx * 40]),
  }));
  const parkPlaced = computeStreetlifePlacements(hf, [], roadLines, 100);
  const bays = parkPlaced.filter((p) => p.kind === 'parkingBay');
  assert.ok(bays.length > 0, 'expected parking bays alongside road');
  for (const b of bays) {
    const roadZ = center.z + Math.round((b.z - center.z) / 40) * 40;
    const toRoadZ = Math.sign(roadZ - b.z);
    // Local +Z rotated by yaw around Y is (sin(yaw), cos(yaw))
    const openFaceZ = Math.cos(b.yaw);
    assert.ok(openFaceZ * toRoadZ > 0.9, `parking bay open entrance (+Z) must face road (openFaceZ=${openFaceZ}, toRoadZ=${toRoadZ})`);
  }

  // PolyBuilding commercial storefronts get projecting blade signs even when mixed with many western boxes
  const poly = {
    ring: new Float32Array([
      center.x - 10, center.z - 8,
      center.x + 10, center.z - 8,
      center.x + 10, center.z + 8,
      center.x - 10, center.z + 8,
    ]),
    h: 18,
    ground: 0,
    kind: (USAGE.shop << 2) | CLASS.sturdy,
  };
  const polyPlaced = computeStreetlifePlacements(hf, [], [], { signHostBoxes: [], signHostPolys: [poly], maxInstances: 20 });
  assert.ok(polyPlaced.length >= 1, 'commercial PolyBuilding should host a projecting blade sign');
});

test('Wave M: GLSL shaders have single NOISE definition, valid sunShadow, zero discard, and valid smoothstep bounds', () => {
  assert.doesNotMatch(STREETLIFE_VERTEX_GLSL, /\bdiscard\b/);
  assert.doesNotMatch(STREETLIFE_FRAGMENT_GLSL, /\bdiscard\b/);
  assert.match(STREETLIFE_VERTEX_GLSL, /uCullDist/);
  assert.match(STREETLIFE_VERTEX_GLSL, /modelMatrix \* instanceMatrix/);
  assert.match(STREETLIFE_FRAGMENT_GLSL, /sunShadow\(/);
  assert.doesNotMatch(STREETLIFE_FRAGMENT_GLSL, /shadowAt\(/, 'must call sunShadow from SHADOW_GLSL, not undefined shadowAt');
  assert.match(STREETLIFE_FRAGMENT_GLSL, /applyHaze/);
  assert.match(STREETLIFE_FRAGMENT_GLSL, /applyValleyMistEmit/);
  assert.match(STREETLIFE_FRAGMENT_GLSL, /applySurfaceRainWeather/);
  assert.match(STREETLIFE_FRAGMENT_GLSL, /uCity/);

  const hash12Matches = STREETLIFE_FRAGMENT_GLSL.match(/float\s+hash12\s*\(/g) ?? [];
  assert.equal(hash12Matches.length, 1, `hash12 must be defined exactly once (found ${hash12Matches.length})`);

  for (const src of [STREETLIFE_VERTEX_GLSL, STREETLIFE_FRAGMENT_GLSL]) {
    for (const m of src.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      assert.ok(a < b, `smoothstep bounds must be strictly increasing: smoothstep(${a}, ${b}, ...)`);
    }
  }
});

test('Wave M: buildStreetlifeAtlasAsync yields 1 single InstancedMesh, respects tier & altitude culling, and disposes cleanly', async () => {
  const env = createEnv();
  const center = toLocal(35.0038, 135.7685);
  const hf = { height: () => 40 };
  const boxes = Array.from({ length: 24 }, (_, i) => ({
    x: center.x + (i % 6) * 20,
    z: center.z + Math.floor(i / 6) * 20,
    w: 9,
    d: 9,
    h: 12,
    angle: 0,
    kind: (USAGE.shop << 2) | CLASS.sturdy,
  }));

  const res = await buildStreetlifeAtlasAsync(env, hf, boxes, [], 4, async () => {});
  assert.ok(res.mesh, 'builds a single InstancedMesh');
  assert.equal(res.group.children.length, 1, 'exactly 1 draw call in group');
  assert.ok(res.count > 0);

  res.update({ x: center.x, y: 46, z: center.z });
  assert.equal(res.mesh.visible, true);

  res.update({ x: center.x, y: 340, z: center.z });
  assert.equal(res.mesh.visible, false);

  res.setQualityTier(0);
  assert.equal(res.mesh.count, 0);
  assert.equal(res.mesh.visible, false);

  const tex = createStreetlifeAtlasTexture();
  assert.ok(tex);
  tex.dispose();
  res.dispose();
  res.dispose();
});

test('Wave M: scene.ts gates collider release, supports Tier 0->2+ upgrade via ensureStreetlife, and wires disposal', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /buildStreetlifeAtlasAsync/);
  assert.match(sceneSrc, /ensureStreetlife/);
  assert.match(sceneSrc, /maybeClearCoreColliderBuffers/);
  assert.match(sceneSrc, /streetlifeHandle\?\.dispose\(\)/);
  assert.match(sceneSrc, /streetlifeHandle\?\.setQualityTier/);
});
