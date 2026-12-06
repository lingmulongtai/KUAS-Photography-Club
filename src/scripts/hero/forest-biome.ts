import type { Box } from './geo';

export interface ForestBiome {
  box: Box;
  step: number;
  width: number;
  height: number;
  /** Evergreen share in [0..250] (fraction * 250), or 255 for unknown / non-forest. */
  cells: Uint8Array;
}

const MAGIC = 0x4b464231; // ASCII 'KFB1' (written with <4s in Python, checked big-endian)

/** Decode an optional offline-baked JAXA LULC evergreen/deciduous woodland biome grid. */
export function decodeForestBiome(bytes: Uint8Array): ForestBiome {
  if (bytes.byteLength < 24) throw new Error('Invalid forest biome header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== MAGIC) throw new Error('Invalid forest biome magic');
  const x = view.getInt32(4, true);
  const z = view.getInt32(8, true);
  const step = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  const height = view.getUint32(20, true);
  if (!step || !width || !height || bytes.byteLength !== 24 + width * height) {
    throw new Error('Invalid forest biome grid');
  }
  return {
    box: [x, z, x + step * width, z + step * height],
    step,
    width,
    height,
    cells: bytes.subarray(24),
  };
}

/** Sample evergreen share in [0, 1] at world (x, z), or null if outside/unknown. */
export function sampleForestBiome(biome: ForestBiome | null | undefined, x: number, z: number): number | null {
  if (!biome || !Number.isFinite(x) || !Number.isFinite(z)) return null;
  const col = Math.floor((x - biome.box[0]) / biome.step);
  const row = Math.floor((z - biome.box[1]) / biome.step);
  if (col < 0 || row < 0 || col >= biome.width || row >= biome.height) return null;
  const raw = biome.cells[row * biome.width + col];
  if (raw === 255 || raw > 250) return null;
  return raw / 250;
}
