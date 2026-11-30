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

/** The generators give each accessor a tightly packed view. Keep images and unselected attributes verbatim. */
export function packLandmark(doc, binary, selectedAttributes) {
  const raw = glb(doc, binary);
  const byView = new Map();
  function select(index, mode) {
    const {bufferView, count, componentType, type} = doc.accessors[index];
    const components = {SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4}[type];
    const width = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}[componentType];
    const byteStride = components * width;
    if (mode === 'INDICES' ? ![2, 4].includes(byteStride) : !byteStride || byteStride % 4) return;
    byView.set(bufferView, {count, mode, byteStride});
  }
  for (const mesh of doc.meshes) {
    for (const primitive of mesh.primitives) {
      if (primitive.indices !== undefined) select(primitive.indices, 'INDICES');
      for (const [name, index] of Object.entries(primitive.attributes)) {
        if (!selectedAttributes || selectedAttributes.has(name)) select(index, 'ATTRIBUTES');
      }
    }
  }
  const extensionName = 'EXT_meshopt_compression';
  const chunks = [];
  let length = 0;
  let decodedLength = 0;
  const bufferViews = doc.bufferViews.map((view, i) => {
    const start = view.byteOffset ?? 0;
    const source = binary.subarray(start, start + view.byteLength);
    const stream = byView.get(i);
    let payload = source;
    let result = {...view, byteOffset: length};
    if (stream) {
      const {count, mode, byteStride} = stream;
      // Trimesh includes alignment padding in a view with an odd number of 16-bit indices.
      const byteLength = count * byteStride;
      payload = MeshoptEncoder.encodeGltfBuffer(source.subarray(0, byteLength), count, byteStride, mode);
      const extension = {buffer: 0, byteOffset: length, byteLength: payload.length, byteStride, count, mode};
      result = {...view, buffer: 1, byteOffset: decodedLength, byteLength, extensions: {[extensionName]: extension}};
      decodedLength += (byteLength + 3) & ~3;
    }
    const padding = Buffer.alloc((-payload.length) & 3);
    chunks.push(payload, padding);
    length += payload.length + padding.length;
    return result;
  });
  const packed = glb({...doc, bufferViews,
    extensionsUsed: [...(doc.extensionsUsed ?? []), extensionName],
    extensionsRequired: [...(doc.extensionsRequired ?? []), extensionName],
    buffers: [{byteLength: length}, {byteLength: decodedLength, extensions: {[extensionName]: {fallback: true}}}],
  }, Buffer.concat(chunks));

  // Repetitive façades can already be smaller with ordinary HTTP compression.
  if (packed.length >= raw.length || gzipSync(packed).length >= gzipSync(raw).length) return raw;
  const options = {params: {[constants.BROTLI_PARAM_QUALITY]: 6}};
  return brotliCompressSync(packed, options).length < brotliCompressSync(raw, options).length ? packed : raw;
}
