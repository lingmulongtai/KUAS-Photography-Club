#!/usr/bin/env node
/**
 * Offline Pre-baker for Kyoto Forest Aerial Tint Pyramid (`tools/bake-forest-tint.mjs`).
 *
 * Reads `public/kyoto/terrain.json`, decodes the aerial orthophoto WebPs for:
 *   1. `aerialCity`  (`aerialBasin.sheets[0]` cropped via WebGL UV, fallback `aerialCity.file`) -> width 256
 *   2. `aerialWide`  (`aerialWide.file`)                                                          -> width 160
 *   3. `aerialOuter` (`aerialOuter.file`, if present)                                             -> width 128
 *
 * Orientation matches `voxel-trees.ts` / `sampleCompressedTextureBatch` exactly:
 *   - row 0 = north (`box[1]`), row H-1 = south (`box[3]`)
 *   - col 0 = west  (`box[0]`), col W-1 = east  (`box[2]`)
 *
 * Applies gentle 5-bit channel rounding (max +/-4/255 -> +/-1.3/255 after the 0.32 forest tint
 * blend) before encoding as `FTA1` and gzip-compressing at level 9 into:
 *   `public/kyoto/forest-tint-kyoto.bin.gz` (~95 KB).
 *
 * Usage:
 *   node --experimental-strip-types tools/bake-forest-tint.mjs
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import {
  decodeForestTintBinary,
  encodeForestTintBinary,
} from '../src/scripts/hero/voxel/forest-tint-data.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');
const OUTPUT_PATH = resolve(KYOTO_DIR, 'forest-tint-kyoto.bin.gz');

const QUANT_STEP = 8; // 5-bit RGB rounding: max +/-4/255 (<1.3/255 in final 0.32-weighted forest tint)

function quantizeChannel(v) {
  const q = Math.round(v / QUANT_STEP) * QUANT_STEP;
  return q > 255 ? 255 : q;
}

/**
 * Decode an aerial WebP (with optional WebGL bottom-up UV crop `[u0, v0, u1, v1]`)
 * into a north-at-row-0 RGBA `ForestTintLayer` resized to `targetWidth` preserving aspect ratio.
 */
async function decodeLayer(filePath, box, targetWidth, uv) {
  let pipeline = sharp(filePath);
  if (uv) {
    const meta = await pipeline.metadata();
    assert.ok(meta.width && meta.height, `Missing dimensions for ${filePath}`);
    // WebGL UV has v=1 at image top (north) and v=0 at image bottom (south); sharp extract is top-down.
    const left = Math.round(uv[0] * meta.width);
    const top = Math.round((1 - uv[3]) * meta.height);
    const width = Math.round((uv[2] - uv[0]) * meta.width);
    const height = Math.round((uv[3] - uv[1]) * meta.height);
    pipeline = pipeline.extract({ left, top, width, height });
  }

  const { data, info } = await pipeline
    .resize(targetWidth, null, { kernel: sharp.kernel.mitchell })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixelCount = info.width * info.height;
  const rgba = new Uint8Array(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const s = p * 3;
    const d = p * 4;
    rgba[d] = quantizeChannel(data[s]);
    rgba[d + 1] = quantizeChannel(data[s + 1]);
    rgba[d + 2] = quantizeChannel(data[s + 2]);
    rgba[d + 3] = 255;
  }

  return {
    pixels: rgba,
    width: info.width,
    height: info.height,
    box: [box[0], box[1], box[2], box[3]],
  };
}

async function main() {
  const t0 = performance.now();
  const terrainMeta = JSON.parse(await readFile(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));

  const specs = [];

  // 1. City core: match scene.ts (`aerialBasin.sheets[0]` cropped by UV, fallback `aerialCity.file`).
  const basinSheet0 = terrainMeta.aerialBasin?.sheets?.[0];
  const basinPath = terrainMeta.aerialBasin?.file ? resolve(KYOTO_DIR, terrainMeta.aerialBasin.file) : null;
  if (basinSheet0 && basinPath && existsSync(basinPath)) {
    specs.push({
      label: 'aerialCity (basin sheet[0])',
      filePath: basinPath,
      box: terrainMeta.aerialCity.box,
      targetWidth: 256,
      uv: basinSheet0.uv,
    });
  } else {
    specs.push({
      label: 'aerialCity',
      filePath: resolve(KYOTO_DIR, terrainMeta.aerialCity.file),
      box: terrainMeta.aerialCity.box,
      targetWidth: 256,
      uv: undefined,
    });
  }

  // 2. Wide Kyoto mountains & basin
  specs.push({
    label: 'aerialWide',
    filePath: resolve(KYOTO_DIR, terrainMeta.aerialWide.file),
    box: terrainMeta.aerialWide.box,
    targetWidth: 160,
    uv: undefined,
  });

  // 3. Outer Kansai envelope (if present in terrain.json)
  if (terrainMeta.aerialOuter?.file) {
    const outerPath = resolve(KYOTO_DIR, terrainMeta.aerialOuter.file);
    if (existsSync(outerPath)) {
      specs.push({
        label: 'aerialOuter',
        filePath: outerPath,
        box: terrainMeta.aerialOuter.box,
        targetWidth: 128,
        uv: undefined,
      });
    }
  }

  const layers = [];
  for (const spec of specs) {
    const layer = await decodeLayer(spec.filePath, spec.box, spec.targetWidth, spec.uv);
    layers.push(layer);
    console.log(
      `[bake-forest-tint] ${spec.label}: ${layer.width}x${layer.height} box=[${layer.box.join(', ')}]`,
    );
  }

  const rawBytes = encodeForestTintBinary(layers);
  const gzBytes = new Uint8Array(gzipSync(rawBytes, { level: 9 }));
  await writeFile(OUTPUT_PATH, gzBytes);

  // Self-verify round-trip via browser-safe decoder.
  const tDec0 = performance.now();
  const decoded = await decodeForestTintBinary(gzBytes);
  const decodeMs = performance.now() - tDec0;

  assert.equal(decoded.length, layers.length, 'Layer count mismatch');
  for (let i = 0; i < layers.length; i++) {
    assert.equal(decoded[i].width, layers[i].width, `Layer ${i} width mismatch`);
    assert.equal(decoded[i].height, layers[i].height, `Layer ${i} height mismatch`);
    assert.deepEqual(decoded[i].box, layers[i].box, `Layer ${i} box mismatch`);
    assert.equal(decoded[i].pixels.length, layers[i].pixels.length, `Layer ${i} pixel byteLength mismatch`);
    for (let k = 0; k < layers[i].pixels.length; k++) {
      assert.equal(decoded[i].pixels[k], layers[i].pixels[k], `Layer ${i} pixel[${k}] mismatch`);
    }
  }

  console.log(
    `[bake-forest-tint] wrote ${OUTPUT_PATH}: ${(gzBytes.byteLength / 1024).toFixed(1)} KB gz ` +
      `(${(rawBytes.byteLength / 1024).toFixed(1)} KB raw) | round-trip decode ${decodeMs.toFixed(1)} ms | ` +
      `total ${(performance.now() - t0).toFixed(0)} ms`,
  );
}

await main();
