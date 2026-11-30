import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';

const {MeshoptDecoder: reference} = await import(new URL('meshopt_decoder_reference.js', import.meta.resolve('meshoptimizer')));
const models = new URL('../public/studio/models/', import.meta.url);

// SHA-256 of the original, uncompressed buffer views in glTF order, including morph targets.
const originals = {
  Camera_01: '2d0da5ca02db684476ece2e848b4ca00f7a2cd16eeefcb6cf1362d32f870bade',
  chess_set: '90a68fad38b4b192b5d83c60de13ce23104deeda8ac78a56aa3f4c1a32bd6e01',
  food_apple_01: 'f14ff9647fdd9f5a59ef325f94154e91f1f14cc2563cd3fb572c4fe9ce5756ca',
  food_pomegranate_01: '29df7ac780b968c82958f881dba50837811c6d0b428db5099ba3f418969a1951',
  horse_statue_01: '5099dc5709aa5935031c1e9121e590ba3b0c09f58eef64bcbe390bb46c1aa8f4',
  marble_bust_01: '0bb757c1bd00bfe42005c84e7f76df98ce04a532e595a2ddda8a0335cd959e33',
  tea_set_01: '31a65fe9581c00296de58db6e9ed668d6a215b6009f3dbc52c26e90301fbdeda',
};

for (const [model, expected] of Object.entries(originals)) {
  test(model + ' preserves the studio geometry with either mesh decoder', async () => {
    const folder = new URL(model + '/', models);
    const doc = JSON.parse(await readFile(new URL(model + '_1k.gltf', folder), 'utf8'));
    const binary = await readFile(new URL(doc.buffers[0].uri, folder));
    assert.equal(binary.length, doc.buffers[0].byteLength);

    for (const decoder of [MeshoptDecoder, reference]) {
      await decoder.ready;
      const hash = createHash('sha256');
      for (const view of doc.bufferViews) {
        const encoding = view.extensions?.EXT_meshopt_compression;
        if (encoding) {
          const {byteOffset = 0, byteLength, count, byteStride, mode, filter} = encoding;
          const source = binary.subarray(byteOffset, byteOffset + byteLength);
          const decoded = await decoder.decodeGltfBufferAsync(count, byteStride, source, mode, filter);
          assert.equal(decoded.length, view.byteLength);
          hash.update(decoded);
        } else {
          const start = view.byteOffset ?? 0;
          hash.update(binary.subarray(start, start + view.byteLength));
        }
      }
      assert.equal(hash.digest('hex'), expected);
    }
  });
}
