import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import {
  sanitizeBuildingHeight,
  sanitizePolyBuildingHeight,
} from '../src/scripts/hero/voxel/voxel-city-pack.ts';
import { VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS } from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { VOXEL_SHADE_GLSL } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { packBoxGridInputSync } from '../src/scripts/hero/building-collider-pack.ts';

test('Building realism: sanitizeBuildingHeight eliminates PLATEAU wooden LiDAR spikes while preserving sturdy towers & halls', () => {
  // Arashiyama 65 m x 4 m wooden spike -> capped at 11.5 m
  assert.equal(sanitizeBuildingHeight(65, 26.5, 4, CLASS.wooden | (USAGE.unknown << 2)), 11.5);
  // Typical wooden house spike (50 m x 10 m) -> capped at 13.5 m
  assert.equal(sanitizeBuildingHeight(50, 10.3, 9.8, CLASS.wooden | (USAGE.house << 2)), 13.5);
  // Large wooden public temple hall (24 m x 14 m, area >= 220) -> capped at 22 m (not 92.5 m)
  assert.equal(sanitizeBuildingHeight(92.5, 24, 14, CLASS.wooden | (USAGE.public << 2)), 22);
  // Normal wooden house (7.5 m) -> completely untouched
  assert.equal(sanitizeBuildingHeight(7.5, 10, 7, CLASS.wooden | (USAGE.house << 2)), 7.5);
  // Sturdy commercial tower (78 m) -> completely untouched
  assert.equal(sanitizeBuildingHeight(78, 22, 18, CLASS.sturdy | (USAGE.office << 2)), 78);

  // Polygon wooden spike
  const polyRing = new Float32Array([0, 0, 12, 0, 12, 6, 0, 6]);
  assert.equal(sanitizePolyBuildingHeight(40, polyRing, CLASS.wooden | (USAGE.works << 2)), 11.5);
  assert.equal(sanitizePolyBuildingHeight(43, polyRing, CLASS.sturdy | (USAGE.apartment << 2)), 43);
});

test('Building realism: real Kyoto buildings.bin has zero unsanitized >22m wooden spikes after sanitization', () => {
  const meta = JSON.parse(fs.readFileSync(path.resolve('public/kyoto/buildings.json'), 'utf8'));
  let bytes = fs.readFileSync(path.resolve('public/kyoto/buildings.bin'));
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nb = dv.getUint32(0, true);
  let o = 12 + 4 * nb; // skip dx, dz
  const w = bytes.subarray(o, o + nb); o += nb;
  const d = bytes.subarray(o, o + nb); o += nb;
  o += nb; // ang
  const h = bytes.subarray(o, o + nb); o += nb;
  o += nb; // g
  const kind = bytes.subarray(o, o + nb);
  let rawOutliers = 0;
  let maxCleanWood = 0;
  for (let i = 0; i < nb; i++) {
    const rawH = h[i] * 0.5;
    if ((kind[i] & 3) === CLASS.wooden && rawH > 22) rawOutliers++;
    const clean = sanitizeBuildingHeight(rawH, w[i] * meta.q, d[i] * meta.q, kind[i]);
    if ((kind[i] & 3) === CLASS.wooden && clean > maxCleanWood) maxCleanWood = clean;
  }
  assert.ok(rawOutliers > 100, `Expected real PLATEAU wooden spikes in buildings.bin, found ${rawOutliers}`);
  assert.ok(maxCleanWood <= 22, `Sanitized wooden max height must be <= 22 m, got ${maxCleanWood}`);
});

test('Building realism: shaders preserve crisp contrast, de-hazed aerial tint, restrained window wash, and anti-moire roof filter', () => {
  for (const fsSrc of [VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS]) {
    assert.match(fsSrc, /vec3 dehazed = max\(rgb - vec3/);
    assert.match(fsSrc, /float hasEaveOverhang = /);
    assert.match(fsSrc, /float clFwY = max\(fwWall\.y, \.02\);/);
    assert.match(fsSrc, /float pilaster = /);
    assert.match(fsSrc, /float reflGain = mix\(\.12, \.24, dayKeep\)/);
  }
  assert.match(VOXEL_SHADE_GLSL, /float wallMask = \(1\. - smoothstep\(\.35, \.65, abs\(nLoc\.y\)\)\) \* \(1\. - step\(\.5, uVoxelStripeFade\)\);/);
  assert.match(VOXEL_SHADE_GLSL, /float inDayShade = /);
  assert.match(VOXEL_SHADE_GLSL, /float compressed = \.94 \+ \.105/);

  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /kyotoDetailMatReady/);

  // Collider parity: wooden spike box is sanitized to 11.5 m in packed collider input too
  const packedCol = packBoxGridInputSync(
    [-100, -100, 100, 100],
    [{ x: 0, z: 0, w: 26.5, d: 4, angle: 0, h: 65, ground: 0, kind: CLASS.wooden | (USAGE.unknown << 2) }],
    [],
  );
  assert.equal(packedCol.boxGeom[4], 11.5);
});
