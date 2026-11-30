import {brotliCompressSync, constants, gzipSync} from 'node:zlib';
import {MeshoptEncoder} from 'meshoptimizer';

await MeshoptEncoder.ready;

function glb(doc, binary) {
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((-json.length) & 3, 32);
  const jsonLength = json.length + padding.length;
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + jsonLength + binary.length, 8);
  header.writeUInt32LE(jsonLength, 12);
  header.write('JSON', 16);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(binary.length);
  chunk.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, padding, chunk, binary]);
}

/** Each landmark accessor owns one tightly packed buffer view. Preserve every attribute and triangle index. */
export function packLandmark(doc, binary) {
  const raw = glb(doc, binary);
  const chunks = [];
  let length = 0;
  const bufferViews = doc.bufferViews.map((view, i) => {
    const {count, type} = doc.accessors[i];
    const byteStride = view.byteLength / count;
    const mode = type === 'SCALAR' ? 'INDICES' : 'ATTRIBUTES';
    const source = binary.subarray(view.byteOffset, view.byteOffset + view.byteLength);
    const encoded = MeshoptEncoder.encodeGltfBuffer(source, count, byteStride, mode);
    const extension = {buffer: 0, byteOffset: length, byteLength: encoded.length, byteStride, count, mode};
    const padding = Buffer.alloc((-encoded.length) & 3);
    chunks.push(encoded, padding);
    length += encoded.length + padding.length;
    return {...view, buffer: 1, extensions: {EXT_meshopt_compression: extension}};
  });
  const extensionName = 'EXT_meshopt_compression';
  const packed = glb({...doc, bufferViews, extensionsUsed: [extensionName], extensionsRequired: [extensionName],
    buffers: [{byteLength: length}, {byteLength: binary.length, extensions: {EXT_meshopt_compression: {fallback: true}}}],
  }, Buffer.concat(chunks));

  // Repetitive façades can already be smaller with ordinary HTTP compression.
  if (packed.length >= raw.length || gzipSync(packed).length >= gzipSync(raw).length) return raw;
  const options = {params: {[constants.BROTLI_PARAM_QUALITY]: 6}};
  return brotliCompressSync(packed, options).length < brotliCompressSync(raw, options).length ? packed : raw;
}
