import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeForestBiome, sampleForestBiome } from '../src/scripts/hero/forest-biome.ts';
import { evergreenShare, treeProfile } from '../src/scripts/hero/tree-profile.ts';

function encodeKfb1(x0, z0, step, width, height, cells) {
  const buf = new ArrayBuffer(24 + width * height);
  const out = new Uint8Array(buf);
  out.set(new TextEncoder().encode('KFB1'), 0);
  const view = new DataView(buf);
  view.setInt32(4, x0, true);
  view.setInt32(8, z0, true);
  view.setUint32(12, step, true);
  view.setUint32(16, width, true);
  view.setUint32(20, height, true);
  out.set(cells, 24);
  return out;
}

test('decodeForestBiome and sampleForestBiome handle KFB1 grids, unknown cells, and malformed headers', () => {
  const bytes = encodeKfb1(-100, -200, 20, 3, 2, [0, 125, 250, 255, 50, 200]);
  const biome = decodeForestBiome(bytes);
  assert.deepEqual(biome.box, [-100, -200, -40, -160]);
  assert.equal(sampleForestBiome(biome, -90, -190), 0);
  assert.equal(sampleForestBiome(biome, -70, -190), 0.5);
  assert.equal(sampleForestBiome(biome, -50, -190), 1);
  assert.equal(sampleForestBiome(biome, -90, -170), null, '255 represents non-forest / unknown');
  assert.equal(sampleForestBiome(biome, -39.9, -190), null, 'outside bounds');
  assert.equal(sampleForestBiome(null, 0, 0), null);

  assert.throws(() => decodeForestBiome(bytes.subarray(0, 12)), /header/);
  assert.throws(() => decodeForestBiome(bytes.subarray(0, bytes.length - 1)), /grid/);
  const badMagic = bytes.slice();
  badMagic[0] = 0;
  assert.throws(() => decodeForestBiome(badMagic), /magic/);
});

test('evergreenShare respects mapped JAXA ratio, ridge elevation, and north-facing aspect', () => {
  const lowSouth = evergreenShare(1200, -800, 60, 0.96, 0.45);
  const highNorth = evergreenShare(1200, -800, 560, 0.72, -0.5);
  assert.ok(highNorth > lowSouth + 0.3, `expected alpine north ridge (${highNorth}) > low south (${lowSouth})`);

  const mappedConifer = evergreenShare(0, 0, 80, 0.95, 0.2, 1);
  const mappedDeciduous = evergreenShare(0, 0, 550, 0.75, -0.4, 0);
  assert.ok(mappedConifer > 0.8 && mappedDeciduous < 0.25);

  const p = treeProfile(500, -900, { elevation: 520, normalY: 0.78, normalZ: -0.35, evergreen: 0 });
  assert.equal(p.cedar, false);
  assert.ok(p.deciduous >= 0.75 && p.deciduous <= 1);
});

test('trees.ts and terrain.ts shaders include seasonal evergreen/deciduous differentiation', () => {
  const treesSrc = readFileSync(new URL('../src/scripts/hero/trees.ts', import.meta.url), 'utf8');
  assert.match(treesSrc, /uniform float uSnow;/);
  assert.match(treesSrc, /varying float vDeciduous;/);
  assert.match(treesSrc, /bareTwig/);

  const terrainSrc = readFileSync(new URL('../src/scripts/hero/terrain.ts', import.meta.url), 'utf8');
  assert.match(terrainSrc, /float forestEvergreenMask\(/);
  assert.match(terrainSrc, /float evgCached = -1\.;/);
  assert.doesNotMatch(terrainSrc, /smoothstep\(\.18,\s*-\.32/, 'terrain shader must use ascending smoothstep bounds');

  // Verify Python <4s KFB1 byte layout [0x4b, 0x46, 0x42, 0x31] is decoded identically.
  const pyBytes = encodeKfb1(0, 0, 20, 1, 1, [250]);
  assert.deepEqual([...pyBytes.subarray(0, 4)], [0x4b, 0x46, 0x42, 0x31]);
  assert.equal(sampleForestBiome(decodeForestBiome(pyBytes), 5, 5), 1);
});

test('shipped public/kyoto/forest-biome.bin matches terrain.json and classifies Kyoto woodlands', () => {
  const gz = readFileSync(new URL('../public/kyoto/forest-biome.bin', import.meta.url));
  const terrainMeta = JSON.parse(readFileSync(new URL('../public/kyoto/terrain.json', import.meta.url), 'utf8'));
  assert.equal(terrainMeta.forestBiome?.file, 'forest-biome.bin');
  assert.equal(terrainMeta.forestBiome?.bytes, gz.byteLength);

  const raw = gunzipSync(gz);
  const biome = decodeForestBiome(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  assert.equal(biome.step, 20);
  assert.equal(sampleForestBiome(biome, 0, 0), null, 'downtown Shijo-Karasuma is non-forest');
  assert.equal(sampleForestBiome(biome, 6950, -7600), 1, 'Mt. Hiei ridge is evergreen conifer woodland');
  assert.equal(sampleForestBiome(biome, -8000, -100), 1, 'Arashiyama south slopes are evergreen woodland');

  let deciduousRich = 0;
  let evergreenRich = 0;
  for (let i = 0; i < biome.cells.length; i++) {
    const c = biome.cells[i];
    if (c <= 250) {
      if (c <= 100) deciduousRich++;
      if (c >= 175) evergreenRich++;
    }
  }
  assert.ok(deciduousRich > 500_000, `expected >500k deciduous-rich cells, got ${deciduousRich}`);
  assert.ok(evergreenRich > 1_000_000, `expected >1M evergreen-rich cells, got ${evergreenRich}`);
});
