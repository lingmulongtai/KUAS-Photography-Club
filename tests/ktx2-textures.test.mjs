import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import {
  detectCompressedTextureSupport,
  releaseCompressedMipmapsOnUpload,
  resetKtx2StateForTests,
  resolveKtx2File,
  tryLoadKtx2Texture,
} from '../src/scripts/hero/ktx2-textures.ts';
import { KYOTO_KTX2_FILES } from '../src/scripts/hero/ktx2-manifest.ts';
import { hasReleasedStaticBuffers } from '../src/scripts/hero/geometry-memory.ts';
import {
  STREAM_SLICE_PIXELS,
  computeUploadSliceRows,
  hasValidSource,
  uploadPhoto,
} from '../src/scripts/hero/upload-photo.ts';
import { roundMultipleOf4, shouldCompressKyotoTexture } from '../tools/kyoto-data/build_ktx2_textures.mjs';

function loadTerrainHelpers() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: "export { packLocalNormals } from './src/scripts/hero/terrain.ts';",
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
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

test('detectCompressedTextureSupport maps WebGL extensions to hardware compression availability', () => {
  const none = detectCompressedTextureSupport({ has: () => false });
  assert.equal(none.any, false);
  assert.equal(none.astc, false);
  assert.equal(none.etc2, false);
  assert.equal(none.bptc, false);

  const adreno = detectCompressedTextureSupport({
    has: (ext) => ext === 'WEBGL_compressed_texture_astc' || ext === 'WEBGL_compressed_texture_etc',
  });
  assert.equal(adreno.astc, true);
  assert.equal(adreno.etc2, true);
  assert.equal(adreno.bptc, false);
  assert.equal(adreno.any, true);

  const desktop = detectCompressedTextureSupport({
    has: (ext) => ext === 'EXT_texture_compression_bptc' || ext === 'WEBGL_compressed_texture_s3tc',
  });
  assert.equal(desktop.bptc, true);
  assert.equal(desktop.s3tc, true);
  assert.equal(desktop.astc, false);
  assert.equal(desktop.any, true);

  const nullSafe = detectCompressedTextureSupport(null);
  assert.equal(nullSafe.any, false);
});

test('resolveKtx2File selects companion .ktx2 only when supported and present in manifest', () => {
  const manifest = new Set(['aerial-basin-mobile.webp', 'kansai/basin.webp']);
  const supported = { any: true };
  const unsupported = { any: false };

  assert.equal(resolveKtx2File('aerial-basin-mobile.webp', manifest, supported), 'aerial-basin-mobile.ktx2');
  assert.equal(resolveKtx2File('kansai/basin.webp', manifest, supported), 'kansai/basin.ktx2');
  assert.equal(resolveKtx2File('missing.webp', manifest, supported), null);
  assert.equal(resolveKtx2File('aerial-basin-mobile.png', manifest, supported), null);
  assert.equal(resolveKtx2File('aerial-basin-mobile.webp', manifest, unsupported), null);
  assert.equal(resolveKtx2File('aerial-basin-mobile.webp', manifest, null), null);
});

test('tryLoadKtx2Texture transcodes off-thread, sets sRGB/mip filters, and releases CPU mipmaps on upload', async () => {
  resetKtx2StateForTests();
  const seenFetch = [];
  const fakeMip0 = { data: new Uint8Array(64), width: 8, height: 8 };
  const fakeMip1 = { data: new Uint8Array(16), width: 4, height: 4 };
  const fakeLoader = {
    parse(buffer, onLoad) {
      assert.equal(buffer.byteLength, 12);
      const tex = new THREE.CompressedTexture([fakeMip0, fakeMip1], 8, 8, THREE.RGB_ETC2_Format);
      onLoad(tex);
    },
  };
  const fetchImpl = async (url, init) => {
    seenFetch.push({ url, init });
    return new Response(new Uint8Array(12), { status: 200 });
  };

  const texture = await tryLoadKtx2Texture('/kyoto/', 'aerial-wide.webp', 8, 'low', {
    loader: fakeLoader,
    support: { any: true },
    manifest: new Set(['aerial-wide.webp']),
    fetchImpl,
  });

  assert.ok(texture);
  assert.deepEqual(seenFetch, [{ url: '/kyoto/aerial-wide.ktx2', init: { priority: 'low' } }]);
  assert.equal(texture.isCompressedTexture, true);
  assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
  assert.equal(texture.anisotropy, 8);
  assert.equal(texture.minFilter, THREE.LinearMipmapLinearFilter);
  assert.equal(texture.generateMipmaps, false);
  assert.equal(hasValidSource(texture), true);

  // While dataReady is false (storage pre-allocation only), mipmap buffers remain intact.
  texture.source.dataReady = false;
  texture.onUpdate?.(texture);
  assert.equal(texture.mipmaps[0].data.byteLength, 64);

  // Once uploaded with dataReady=true, CPU mipmap buffers are freed to reduce JS heap.
  texture.source.dataReady = true;
  texture.onUpdate?.(texture);
  assert.equal(texture.mipmaps[0].data.byteLength, 0);
  assert.equal(texture.mipmaps[1].data.byteLength, 0);
  assert.equal(hasReleasedStaticBuffers(), true);
  assert.equal(hasValidSource(texture), false);
  texture.dispose();
});

test('tryLoadKtx2Texture gracefully returns null for WebP fallback on missing GPU support, HTTP error, or parse failure', async () => {
  resetKtx2StateForTests();
  let fetchCalls = 0;
  const manifest = new Set(['aerial-wide.webp']);

  // Unsupported GPU: skips network fetch entirely.
  const noGpu = await tryLoadKtx2Texture('/kyoto/', 'aerial-wide.webp', 4, undefined, {
    loader: { parse() { throw new Error('should not run'); } },
    support: { any: false },
    manifest,
    fetchImpl: async () => { fetchCalls++; return new Response(); },
  });
  assert.equal(noGpu, null);
  assert.equal(fetchCalls, 0);

  // HTTP 404 on KTX2: falls back cleanly without throwing.
  const http404 = await tryLoadKtx2Texture('/kyoto/', 'aerial-wide.webp', 4, undefined, {
    loader: { parse() { throw new Error('should not run'); } },
    support: { any: true },
    manifest,
    fetchImpl: async () => new Response(null, { status: 404 }),
  });
  assert.equal(http404, null);

  // Worker / transcoder error: falls back cleanly without throwing.
  const parseFail = await tryLoadKtx2Texture('/kyoto/', 'aerial-wide.webp', 4, undefined, {
    loader: { parse(_buf, _onLoad, onError) { onError?.(new Error('WASM transcode error')); } },
    support: { any: true },
    manifest,
    fetchImpl: async () => new Response(new Uint8Array(16), { status: 200 }),
  });
  assert.equal(parseFail, null);
});

test('uploadPhoto uploads CompressedTexture via initTexture without copyTextureToTexture and slices large bitmaps by budget', async () => {
  const mip = { data: new Uint8Array(16), width: 4, height: 4 };
  const tex = new THREE.CompressedTexture([mip], 4, 4, THREE.RGBA_ASTC_4x4_Format);
  releaseCompressedMipmapsOnUpload(tex);

  let initCalls = 0;
  let copyCalls = 0;
  const renderer = {
    initTexture(t) {
      initCalls++;
      t.onUpdate?.(t);
    },
    copyTextureToTexture() {
      copyCalls++;
    },
  };

  await uploadPhoto(renderer, tex, () => true);
  assert.equal(initCalls, 1);
  assert.equal(copyCalls, 0);
  assert.equal(tex.mipmaps[0].data.byteLength, 0);
  tex.dispose();

  // Per-frame slice rows stay bounded under STREAM_SLICE_PIXELS for flight streaming.
  assert.equal(computeUploadSliceRows(2048), Math.floor(STREAM_SLICE_PIXELS / 2048));
  assert.equal(computeUploadSliceRows(4096), Math.floor(STREAM_SLICE_PIXELS / 4096));
  assert.equal(computeUploadSliceRows(0), 1);
});

test('packLocalNormals packs near and regional terrain normals into RG8 and preserves unit-normal reconstruction', () => {
  const { packLocalNormals } = loadTerrainHelpers();
  const w = 4, h = 4;
  const nearBytes = new Uint8Array(w * h * 4);
  const regBytes = new Uint8Array(2 * 2 * 4);

  const encode = (nx, nz) => {
    const len = Math.hypot(nx, 1, nz);
    return [
      Math.round(((nx / len) * 0.5 + 0.5) * 255),
      Math.round(((1 / len) * 0.5 + 0.5) * 255),
      Math.round(((nz / len) * 0.5 + 0.5) * 255),
      255,
    ];
  };

  const slopes = [
    [0, 0],
    [0.5, -0.25],
    [-1.2, 0.8],
    [0.15, 1.5],
  ];
  for (let i = 0; i < w * h; i++) {
    const [nx, nz] = slopes[i % slopes.length];
    nearBytes.set(encode(nx, nz), i * 4);
  }
  for (let i = 0; i < 4; i++) {
    regBytes.set(encode(-0.6, 0.4), i * 4);
  }

  const nearTex = new THREE.DataTexture(nearBytes, w, h, THREE.RGBAFormat);
  const regTex = new THREE.DataTexture(regBytes, 2, 2, THREE.RGBAFormat);
  const packed = packLocalNormals(nearTex, regTex);

  assert.equal(packed.format, THREE.RGFormat);
  assert.equal(packed.image.width, w);
  assert.equal(packed.image.height, h);
  assert.equal(packed.image.depth, 2);
  assert.equal(packed.image.data.byteLength, w * h * 2 * 2, 'halved from RGBA8 to RG8');

  for (let i = 0; i < w * h; i++) {
    const rx = (packed.image.data[i * 2] / 255) * 2 - 1;
    const rz = (packed.image.data[i * 2 + 1] / 255) * 2 - 1;
    const ry = Math.sqrt(Math.max(1e-4, 1 - rx * rx - rz * rz));
    const expectedY = (nearBytes[i * 4 + 1] / 255) * 2 - 1;
    assert.ok(Math.abs(ry - expectedY) < 0.015, `reconstructed ny=${ry} close to expected=${expectedY}`);
  }

  nearTex.dispose();
  regTex.dispose();
  packed.dispose();
});

test('KTX2 build policy excludes alpha-bearing coastline tiles and rounds dimensions to multiples of 4', () => {
  assert.equal(shouldCompressKyotoTexture('aerial-basin-mobile.webp', false), true);
  assert.equal(shouldCompressKyotoTexture('kansai/ground-2-2.webp', false), true);
  assert.equal(shouldCompressKyotoTexture('kansai/ground-0-0.webp', true), false);
  assert.equal(roundMultipleOf4(1843), 1844);
  assert.equal(roundMultipleOf4(3687), 3688);
  assert.equal(roundMultipleOf4(1469), 1468);
  assert.equal(roundMultipleOf4(2048), 2048);
  assert.equal(roundMultipleOf4(2), 4);
});

test('every manifest entry has a valid KTX2 header and multiple-of-4 dimensions on disk', () => {
  const kyotoDir = fileURLToPath(new URL('../public/kyoto/', import.meta.url));
  assert.ok(KYOTO_KTX2_FILES.size >= 40, 'expected core and regional KTX2 assets in manifest');
  const ktx2Magic = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const rel of KYOTO_KTX2_FILES) {
    assert.ok(rel.endsWith('.webp'), `manifest key should be source .webp path: ${rel}`);
    const ktxPath = kyotoDir + rel.replace(/\.webp$/, '.ktx2');
    assert.ok(fs.existsSync(ktxPath), `missing KTX2 asset: ${ktxPath}`);
    const header = Buffer.alloc(48);
    const fd = fs.openSync(ktxPath, 'r');
    try {
      fs.readSync(fd, header, 0, 48, 0);
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(header.subarray(0, 12).equals(ktx2Magic), `invalid KTX2 magic in ${rel}`);
    const pixelWidth = header.readUInt32LE(20);
    const pixelHeight = header.readUInt32LE(24);
    const levelCount = header.readUInt32LE(40);
    assert.equal(pixelWidth % 4, 0, `${rel} width ${pixelWidth} must be multiple of 4`);
    assert.equal(pixelHeight % 4, 0, `${rel} height ${pixelHeight} must be multiple of 4`);
    assert.ok(levelCount > 1, `${rel} must include precomputed mipmaps`);
  }
});
