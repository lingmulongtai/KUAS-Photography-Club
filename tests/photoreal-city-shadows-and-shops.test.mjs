import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

import {
  createEnv,
  EMPTY_CITY_HEIGHT,
  EMPTY_SIGN_TEX,
  ENV_GLSL,
  SHADOW_GLSL,
} from '../src/scripts/hero/env.ts';
import {
  BUILT_GLSL,
  CITY_HEIGHT_GLSL,
  CITY_HEIGHT_MAX_M,
  buildCityHeightmap,
  cityHeightmapTexture,
} from '../src/scripts/hero/building-occlusion.ts';
import {
  FACADE_SIGNAGE_GRID,
  FACADE_SIGNAGE_SIZE,
  FACADE_SIGNAGE_TILES,
  createFacadeSignageTexture,
} from '../src/scripts/hero/facade-signage.ts';
import {
  VOXEL_BUILDING_FS,
  VOXEL_BUILDING_STEADY_FS,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { CLASS, USAGE, loadBuildings } from '../src/scripts/hero/buildings-data.ts';
import { BUILDINGS_BOX, toLocal } from '../src/scripts/hero/geo.ts';

function loadBuildingsModule() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { BUILDING_FS } from './src/scripts/hero/buildings.ts';`,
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

const { BUILDING_FS } = loadBuildingsModule();

function stripComments(glsl) {
  return glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function countSamplers(glsl) {
  const code = stripComments(glsl);
  let count = 0;
  const re = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?sampler\w+\s+([^;]+);/g;
  for (const m of code.matchAll(re)) {
    count += m[1].split(',').map((v) => v.trim()).filter(Boolean).length;
  }
  return count;
}

function assertNoInvertedNumericSmoothstep(glsl, label) {
  const code = stripComments(glsl);
  const re = /\bsmoothstep\s*\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*,/gi;
  let count = 0;
  for (const m of code.matchAll(re)) {
    assert.ok(Number(m[1]) < Number(m[2]), `${label}: inverted smoothstep(${m[1]}, ${m[2]}, ...)`);
    count++;
  }
  assert.ok(count > 0, `${label}: expected at least one smoothstep call`);
}

test('createEnv initializes complete 1x1 dummy textures for uCityHeight & uSignTex without altering ENV_GLSL or SHADOW_GLSL', () => {
  const env = createEnv();
  assert.strictEqual(env.uCityHeight.value, EMPTY_CITY_HEIGHT);
  assert.equal(env.uCityHeight.value.format, THREE.RedFormat);
  assert.equal(env.uCityHeight.value.type, THREE.UnsignedByteType);
  assert.equal(env.uCityHeightOn.value, 0);
  assert.equal(env.uCityHeightMaxH.value, 180);
  assert.ok(env.uCityHeightBox.value instanceof THREE.Vector4);

  assert.strictEqual(env.uSignTex.value, EMPTY_SIGN_TEX);
  assert.equal(env.uSignTex.value.colorSpace, THREE.SRGBColorSpace);
  assert.equal(env.uSignTexOn.value, 0);

  // ENV_GLSL and SHADOW_GLSL must stay completely free of Phase 4 uniforms (SHA-256 & regex locks)
  assert.doesNotMatch(ENV_GLSL, /uCityHeight|uSignTex|cityHeightAO|cityHeightShadow/);
  assert.doesNotMatch(SHADOW_GLSL, /uCityHeight|uSignTex|cityHeightAO|cityHeightShadow/);
  // BUILT_GLSL must not add a sampler so 16-sampler terrain.ts / voxel-terrain.ts stay strictly <= 16
  assert.doesNotMatch(BUILT_GLSL, /uCityHeight/);
});

test('buildCityHeightmap & cityHeightmapTexture encode R8 heights (0..180 m), pool max height, keep slender towers, and sanitize spikes', () => {
  const box = [0, 0, 640, 640]; // 10 m / texel at size = 64
  const at = (raw, x, z) => raw[Math.floor(z / 10) * 64 + Math.floor(x / 10)];

  const raw = buildCityHeightmap(
    {
      boxes: [
        // 30x10 m tower, 90 m tall -> round(90/180 * 255) = 128
        { x: 105, z: 205, w: 30, d: 10, angle: 0, h: 90, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
        // Overlapping lower 18 m annex at same spot -> max pooling must preserve 90 m (128)
        { x: 105, z: 205, w: 20, d: 20, angle: 0, h: 18, ground: 0, kind: CLASS.sturdy | (USAGE.shop << 2) },
        // Slender 4x4 m tall spire (220 m > 180 m) -> clamped to 255 and captured at center texel
        { x: 302, z: 302, w: 4, d: 4, angle: 0, h: 220, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
        // Rotated 60x6 m building turned 90 deg (north-south), 36 m -> round(36/180 * 255) = 51
        { x: 405, z: 405, w: 60, d: 6, angle: Math.PI / 2, h: 36, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
      ],
      polys: [
        // Triangle polygon, 54 m -> round(54/180 * 255) = 77
        { ring: new Float32Array([100, 500, 160, 500, 100, 560]), h: 54, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
      ],
    },
    box,
    64,
  );

  assert.equal(raw.length, 64 * 64);
  assert.equal(at(raw, 105, 205), Math.round((90 / 180) * 255));
  assert.equal(at(raw, 95, 205), Math.round((90 / 180) * 255));
  assert.equal(at(raw, 115, 205), Math.round((90 / 180) * 255));
  assert.equal(at(raw, 105, 235), 0, 'open ground must remain 0');
  assert.equal(at(raw, 302, 302), 255, 'slender >180m spire clamped to 255 at center texel');
  assert.equal(at(raw, 405, 385), Math.round((36 / 180) * 255), 'rotated box north wing captured');
  assert.equal(at(raw, 425, 405), 0, 'rotated box clear east flank stays 0');
  assert.equal(at(raw, 105, 505), Math.round((54 / 180) * 255), 'polygon interior captured');
  assert.equal(at(raw, 155, 555), 0, 'polygon exterior stays 0');

  // Optional wooden LiDAR spike sanitization
  const spikeData = {
    boxes: [{ x: 105, z: 105, w: 20, d: 4, angle: 0, h: 72, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) }],
    polys: [],
  };
  const unsanitized = buildCityHeightmap(spikeData, box, 64);
  const sanitized = buildCityHeightmap(spikeData, box, 64, CITY_HEIGHT_MAX_M, { sanitizeWoodenSpikes: true });
  assert.equal(at(unsanitized, 105, 105), Math.round((72 / 180) * 255));
  assert.equal(at(sanitized, 105, 105), Math.round((11.5 / 180) * 255));

  // Non-finite inputs must never throw or pollute valid heightmap texels
  assert.equal(buildCityHeightmap({ boxes: [], polys: [] }, box, Number.NaN).length, 0);
  assert.equal(buildCityHeightmap({ boxes: [], polys: [] }, box, Number.POSITIVE_INFINITY).length, 0);
  assert.equal(buildCityHeightmap({ boxes: [], polys: [] }, box, -16).length, 0);
  const badSpan = buildCityHeightmap(spikeData, [0, 0, Number.NaN, 640], 16);
  assert.equal(badSpan.length, 16 * 16);
  assert.ok(badSpan.every((v) => v === 0));
  const badMaxH = buildCityHeightmap(spikeData, box, 16, Number.POSITIVE_INFINITY);
  assert.ok(badMaxH.every((v) => v === 0));
  const mixedFinite = buildCityHeightmap(
    {
      boxes: [
        { x: Number.NaN, z: 105, w: 20, d: 20, angle: 0, h: 50, ground: 0, kind: CLASS.sturdy },
        { x: 105, z: 105, w: Number.POSITIVE_INFINITY, d: 20, angle: 0, h: 50, ground: 0, kind: CLASS.sturdy },
        { x: 105, z: 105, w: 20, d: 20, angle: Number.NaN, h: 50, ground: 0, kind: CLASS.sturdy },
        { x: 205, z: 205, w: 20, d: 20, angle: 0, h: 36, ground: 0, kind: CLASS.sturdy },
      ],
      polys: [
        { ring: new Float32Array([100, Number.NaN, 160, 500, 100, 560]), h: 54, ground: 0, kind: CLASS.sturdy },
      ],
    },
    box,
    64,
  );
  assert.equal(at(mixedFinite, 105, 105), 0);
  assert.equal(at(mixedFinite, 205, 205), Math.round((36 / 180) * 255));

  // DataTexture wrapper checks
  const tex = cityHeightmapTexture(raw, 64);
  assert.equal(tex.format, THREE.RedFormat);
  assert.equal(tex.type, THREE.UnsignedByteType);
  assert.equal(tex.minFilter, THREE.LinearMipmapLinearFilter);
  assert.equal(tex.magFilter, THREE.LinearFilter);
  assert.equal(tex.generateMipmaps, true);
  assert.equal(tex.image.width, 64);
  assert.equal(tex.image.height, 64);
  assert.throws(() => cityHeightmapTexture(raw, 128), /Unexpected city heightmap dimensions/);
  tex.dispose();
});

test('buildCityHeightmap bakes real Kyoto public/kyoto/buildings.bin into 512x512 R8 cleanly and captures downtown skyline', async (t) => {
  const bldgBin = path.resolve('public/kyoto/buildings.bin');
  const bldgJson = path.resolve('public/kyoto/buildings.json');
  if (!fs.existsSync(bldgBin) || !fs.existsSync(bldgJson)) return;

  t.mock.method(globalThis, 'fetch', async (url) => {
    const rel = String(url).replace(/^\/+/, '');
    let bytes = fs.readFileSync(path.resolve('public', rel));
    if (rel.endsWith('.bin') && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes);
    return new Response(bytes);
  });

  const data = await loadBuildings();
  const t0 = performance.now();
  const raw = buildCityHeightmap(data, BUILDINGS_BOX, 512, CITY_HEIGHT_MAX_M, { sanitizeWoodenSpikes: true });
  const elapsedMs = performance.now() - t0;

  assert.equal(raw.length, 512 * 512);
  let nonZero = 0;
  let maxByte = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] > 0) nonZero++;
    if (raw[i] > maxByte) maxByte = raw[i];
  }
  assert.ok(nonZero > 40000, `expected dense Kyoto urban coverage (>40k texels), got ${nonZero}`);
  assert.ok(maxByte >= 60 && maxByte <= 255, `expected realistic peak Kyoto height byte, got ${maxByte}`);
  assert.ok(elapsedMs < 250, `expected fast CPU heightmap bake, took ${elapsedMs.toFixed(1)} ms`);

  // Shijo-Karasuma / Kyoto Station area must record substantial urban height
  const shijo = toLocal(35.0036, 135.7595);
  const si = Math.floor(((shijo.x - BUILDINGS_BOX[0]) / (BUILDINGS_BOX[2] - BUILDINGS_BOX[0])) * 512);
  const sj = Math.floor(((shijo.z - BUILDINGS_BOX[1]) / (BUILDINGS_BOX[3] - BUILDINGS_BOX[1])) * 512);
  let localPeak = 0;
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      localPeak = Math.max(localPeak, raw[(sj + dj) * 512 + (si + di)]);
    }
  }
  assert.ok(localPeak >= 35, `expected Shijo-Karasuma height byte >= 35 (~25m+), got ${localPeak}`);
});

test('CITY_HEIGHT_GLSL uses textureLod-only uniform-flow-safe AO [0.58,1.0] & 6-tap shadow sweep [0.18,1.0] with zero inverted smoothstep', () => {
  const code = stripComments(CITY_HEIGHT_GLSL);
  assert.match(code, /uniform\s+sampler2D\s+uCityHeight;/);
  assert.match(code, /uniform\s+vec4\s+uCityHeightBox;/);
  assert.match(code, /uniform\s+float\s+uCityHeightOn;/);
  assert.match(code, /uniform\s+float\s+uCityHeightMaxH;/);
  assert.match(code, /float\s+cityHeightAO\s*\(\s*vec3\s+wp\s*\)/);
  assert.match(code, /textureLod\s*\(\s*uCityHeight\s*,[^\n]+,\s*2\.8\s*\)/);
  assert.match(code, /mix\s*\(\s*1\.\s*,\s*\.58\s*,/);
  assert.match(code, /float\s+cityHeightShadow\s*\(\s*vec3\s+wp\s*,\s*vec3\s+sunDir\s*\)/);
  assert.match(code, /sunDir\.y\s*<=\s*\.015/);
  assert.match(code, /float\s+texelM\s*=\s*max\s*\(\s*span\.x\s*,\s*span\.y\s*\)\s*\/\s*512\.0\s*;/);
  assert.match(code, /wp\.y\s*\+\s*4\.5/);
  assert.match(code, /float\s+d0\s*=\s*max\s*\(\s*24\.0\s*,\s*texelM\s*\*\s*0\.95\s*\)\s*;/);
  assert.match(code, /clamp\s*\(\s*1\.\s*-\s*occ\s*\*\s*\.82\s*,\s*\.18\s*,\s*1\.\s*\)/);

  const lodCalls = code.match(/\btextureLod\s*\(\s*uCityHeight\b/g) ?? [];
  assert.equal(lodCalls.length, 7, 'expected 1 mip-2.8 AO tap + 6 directional shadow sweep taps');
  assert.doesNotMatch(code, /\btexture2D\s*\(|\btexture\s*\(|\bdFdx\b|\bdFdy\b|\bfwidth\b|\bdiscard\b/);
  assertNoInvertedNumericSmoothstep(CITY_HEIGHT_GLSL, 'CITY_HEIGHT_GLSL');
});

test('facade-signage.ts upgrades atlas to 512x512 (4x4 grid, 128x128 tiles) with 16 preserved specs and clean canvas/Node paths', () => {
  assert.equal(FACADE_SIGNAGE_GRID, 4);
  assert.equal(FACADE_SIGNAGE_SIZE, 512);
  assert.equal(FACADE_SIGNAGE_TILES.length, 16);
  assert.equal(FACADE_SIGNAGE_TILES.filter((t) => !t.vertical).length, 8);
  assert.equal(FACADE_SIGNAGE_TILES.filter((t) => t.vertical).length, 8);

  // Node fallback path
  const fallback = createFacadeSignageTexture(4);
  assert.ok(fallback instanceof THREE.Texture);
  assert.equal(fallback.colorSpace, THREE.SRGBColorSpace);
  fallback.dispose();

  // Mock DOM canvas path verifies 512x512 canvas sizing & drawing without throwing
  const prevDoc = globalThis.document;
  let createdCanvas = null;
  let textDrawCalls = 0;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      createdCanvas = {
        width: 0,
        height: 0,
        getContext(kind) {
          assert.equal(kind, '2d');
          return {
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            save() {},
            restore() {},
            beginPath() {},
            rect() {},
            clip() {},
            arc() {},
            fill() {},
            fillRect() {},
            strokeRect() {},
            fillText() { textDrawCalls++; },
            createLinearGradient() {
              return { addColorStop() {} };
            },
          };
        },
      };
      return createdCanvas;
    },
  };
  try {
    const tex = createFacadeSignageTexture(8);
    assert.equal(createdCanvas.width, 512);
    assert.equal(createdCanvas.height, 512);
    assert.ok(textDrawCalls >= 32, `expected sharp typography draw calls across 16 tiles, got ${textDrawCalls}`);
    assert.equal(tex.colorSpace, THREE.SRGBColorSpace);
    assert.equal(tex.anisotropy, 8);
    tex.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('voxel-buildings.ts and buildings.ts wire uSignTex 1F shopfronts, striped awnings, cityHeightAO & cityHeightShadow within 16 samplers', () => {
  assert.doesNotMatch(stripComments(VOXEL_BUILDING_STEADY_FS), /\bdiscard\s*;/, 'VOXEL_BUILDING_STEADY_FS stays Early-Z pure');

  for (const [label, fsSrc] of [
    ['VOXEL_BUILDING_STEADY_FS', VOXEL_BUILDING_STEADY_FS],
    ['VOXEL_BUILDING_FS', VOXEL_BUILDING_FS],
    ['BUILDING_FS', BUILDING_FS],
  ]) {
    const samplers = countSamplers(fsSrc);
    assert.ok(samplers <= 16, `${label}: uses ${samplers} samplers (limit 16)`);
    assert.equal(samplers, 7, `${label}: expected exact 7 samplers (5 base + uCityHeight + uSignTex), got ${samplers}`);
    assert.match(fsSrc, /uniform\s+sampler2D\s+uSignTex;/);
    assert.match(fsSrc, /uniform\s+float\s+uSignTexOn;/);
    assert.match(fsSrc, /textureLod\s*\(\s*uSignTex\s*,\s*atlasUv\s*,\s*signMip\s*\)/);
    assert.match(fsSrc, /smoothstep\s*\(\s*140\.\s*,\s*265\.\s*,\s*camDistSign\s*\)/);
    assert.match(fsSrc, /bool\s+stripedAwn\s*=/);
    assert.match(fsSrc, /cityHeightAO\s*\(/);
    assert.match(fsSrc, /cityHeightShadow\s*\(/);
    assert.match(fsSrc, /cityHeightShadow\s*\(\s*vec3\s*\(\s*vWorld\.x\s*\+\s*n\.x\s*\*\s*3\.0\s*,\s*cityAglY\s*,\s*vWorld\.z\s*\+\s*n\.z\s*\*\s*3\.0\s*\)/);
    assert.doesNotMatch(fsSrc, /n\.x\s*\*\s*14\./);
    assertNoInvertedNumericSmoothstep(fsSrc, label);
  }
  assert.match(VOXEL_BUILDING_STEADY_FS, /signNightEmit\s*=\s*signCol\s*\*/);
});

test('scene.ts initializes, binds, and disposes uSignTex and 512x512 uCityHeight cleanly', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /createFacadeSignageTexture\s*\(\s*aniso\s*\)/);
  assert.match(sceneSrc, /env\.uSignTex\.value\s*=\s*facadeSignTex;/);
  assert.match(sceneSrc, /env\.uSignTexOn\.value\s*=\s*1;/);
  assert.match(sceneSrc, /buildCityHeightmap\s*\(\s*buildings\s*,\s*BUILDINGS_BOX\s*,\s*512\s*,/);
  assert.match(sceneSrc, /cityHeightmapTexture\s*\(\s*cityHeightRaw\s*,\s*512\s*\)/);
  assert.match(sceneSrc, /env\.uCityHeight\.value\s*=\s*tex;/);
  assert.match(sceneSrc, /env\.uCityHeightOn\.value\s*=\s*1;/);
  assert.match(sceneSrc, /facadeSignTex\.dispose\s*\(\s*\)/);
  assert.match(sceneSrc, /coreCityHeightTex\.dispose\s*\(\s*\)/);
  assert.match(sceneSrc, /activeRegionCityHeight\.dispose\s*\(\s*\)/);
  assert.match(sceneSrc, /if\s*\(\s*!current\(\)\s*\|\|\s*pageHidden\s*\)/);
});
