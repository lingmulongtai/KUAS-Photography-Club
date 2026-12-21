/**
 * Browser-safe binary codec for pre-baked Kyoto aerial forest-tint pyramids (`FTA1`).
 *
 * Strictly zero Node-only imports so Vite bundles this cleanly for browser clients, while
 * Node offline bakers and tests can import the exact same encoder/decoder directly.
 *
 * Binary layout (`FTA1`, little-endian):
 *   Header (12 bytes):
 *     - bytes 0..3:  ASCII 'FTA1' (0x46, 0x54, 0x41, 0x31)
 *     - bytes 4..7:  version (u32 = 1)
 *     - bytes 8..11: layerCount (u32)
 *   Per layer (20 + width * height * 3 bytes):
 *     - box:    4 x f32 [west, north, east, south]
 *     - width:  u16
 *     - height: u16
 *     - rgb:    width * height * 3 u8 bytes (row 0 = north `box[1]`, col 0 = west `box[0]`)
 */

import type { Box } from '../geo.ts';
import { decompressGzipBrowser } from './vxm-codec.ts';

const FTA_MAGIC0 = 0x46; // 'F'
const FTA_MAGIC1 = 0x54; // 'T'
const FTA_MAGIC2 = 0x41; // 'A'
const FTA_MAGIC3 = 0x31; // '1'
const FTA_VERSION = 1;
const FTA_HEADER_BYTES = 12;
const FTA_LAYER_HEADER_BYTES = 20;

export interface ForestTintLayer {
  /** RGBA pixel data (`width * height * 4`), row 0 = north (`box[1]`), col 0 = west (`box[0]`). */
  pixels: Uint8Array;
  width: number;
  height: number;
  box: Box;
}

/**
 * Encode RGBA `ForestTintLayer` pyramids into uncompressed `FTA1` binary bytes.
 * Strips the constant alpha channel (storing RGB only) to save 25% wire size.
 */
export function encodeForestTintBinary(layers: readonly ForestTintLayer[]): Uint8Array {
  let totalBytes = FTA_HEADER_BYTES;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (
      !Number.isInteger(layer.width) ||
      !Number.isInteger(layer.height) ||
      layer.width <= 0 ||
      layer.width > 65535 ||
      layer.height <= 0 ||
      layer.height > 65535
    ) {
      throw new Error(`Invalid FTA1 layer[${i}] dimensions: ${layer.width}x${layer.height}`);
    }
    const pixelCount = layer.width * layer.height;
    if (layer.pixels.byteLength < pixelCount * 4) {
      throw new Error(
        `Invalid FTA1 layer[${i}] pixel buffer: expected at least ${pixelCount * 4} RGBA bytes, got ${layer.pixels.byteLength}`,
      );
    }
    totalBytes += FTA_LAYER_HEADER_BYTES + pixelCount * 3;
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = FTA_MAGIC0;
  out[1] = FTA_MAGIC1;
  out[2] = FTA_MAGIC2;
  out[3] = FTA_MAGIC3;
  dv.setUint32(4, FTA_VERSION, true);
  dv.setUint32(8, layers.length, true);

  let off = FTA_HEADER_BYTES;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    const [x0, z0, x1, z1] = layer.box;
    dv.setFloat32(off, x0, true);
    dv.setFloat32(off + 4, z0, true);
    dv.setFloat32(off + 8, x1, true);
    dv.setFloat32(off + 12, z1, true);
    dv.setUint16(off + 16, layer.width, true);
    dv.setUint16(off + 18, layer.height, true);
    off += FTA_LAYER_HEADER_BYTES;

    const src = layer.pixels;
    const pixelCount = layer.width * layer.height;
    for (let p = 0; p < pixelCount; p++) {
      const s = p * 4;
      out[off++] = src[s];
      out[off++] = src[s + 1];
      out[off++] = src[s + 2];
    }
  }

  return out;
}

/**
 * Decode an `FTA1` (optionally gzip-compressed) binary payload into RGBA `ForestTintLayer` entries.
 * Expands stored RGB bytes to RGBA with alpha = 255 for direct use by `createVoxelForest` and workers.
 */
export async function decodeForestTintBinary(bytes: Uint8Array): Promise<ForestTintLayer[]> {
  const raw = await decompressGzipBrowser(bytes);
  if (raw.byteLength < FTA_HEADER_BYTES) {
    throw new Error(`Invalid FTA1 payload: too short (${raw.byteLength} bytes)`);
  }
  if (
    raw[0] !== FTA_MAGIC0 ||
    raw[1] !== FTA_MAGIC1 ||
    raw[2] !== FTA_MAGIC2 ||
    raw[3] !== FTA_MAGIC3
  ) {
    throw new Error('Invalid FTA1 payload: bad magic header');
  }

  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== FTA_VERSION) {
    throw new Error(`Unsupported FTA1 version: ${version}`);
  }
  const layerCount = dv.getUint32(8, true);

  let off = FTA_HEADER_BYTES;
  const layers: ForestTintLayer[] = new Array(layerCount);
  for (let i = 0; i < layerCount; i++) {
    if (off + FTA_LAYER_HEADER_BYTES > raw.byteLength) {
      throw new Error(`Invalid FTA1 payload: truncated header for layer ${i}`);
    }
    const box: Box = [
      dv.getFloat32(off, true),
      dv.getFloat32(off + 4, true),
      dv.getFloat32(off + 8, true),
      dv.getFloat32(off + 12, true),
    ];
    const width = dv.getUint16(off + 16, true);
    const height = dv.getUint16(off + 18, true);
    off += FTA_LAYER_HEADER_BYTES;

    if (width === 0 || height === 0) {
      throw new Error(`Invalid FTA1 payload: zero dimension on layer ${i}`);
    }
    const pixelCount = width * height;
    const rgbBytes = pixelCount * 3;
    if (off + rgbBytes > raw.byteLength) {
      throw new Error(`Invalid FTA1 payload: truncated pixel data for layer ${i}`);
    }

    const pixels = new Uint8Array(pixelCount * 4);
    for (let p = 0; p < pixelCount; p++) {
      const d = p * 4;
      pixels[d] = raw[off++];
      pixels[d + 1] = raw[off++];
      pixels[d + 2] = raw[off++];
      pixels[d + 3] = 255;
    }

    layers[i] = { pixels, width, height, box };
  }

  return layers;
}
