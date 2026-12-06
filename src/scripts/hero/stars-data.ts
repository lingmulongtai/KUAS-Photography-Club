import * as THREE from 'three';

const SPECTRAL_TINTS: readonly [number, number, number][] = [
  [0.64, 0.78, 1.0],  // 0: O - hot blue
  [0.72, 0.84, 1.0],  // 1: B - blue-white
  [0.86, 0.92, 1.0],  // 2: A - white with cool hint
  [0.98, 0.97, 0.94], // 3: F - crisp white
  [1.0, 0.94, 0.82],  // 4: G - solar warm white
  [1.0, 0.80, 0.56],  // 5: K - amber
  [1.0, 0.66, 0.42],  // 6: M - orange-red
  [0.96, 0.96, 0.94], // 7: unknown
];

/**
 * Convert a star's Johnson B-V color index (or MK spectral class fallback) to linear-friendly RGB.
 * Temperatures use Ballesteros' approximation, kept gently balanced so bright stars preserve hue
 * without clipping harshly under additive blending + bloom.
 */
export function bvToLinearRgb(bv: number | null, spectral = 7): [number, number, number] {
  if (bv === null || !Number.isFinite(bv)) {
    const fallback = SPECTRAL_TINTS[spectral >= 0 && spectral < SPECTRAL_TINTS.length ? spectral : 7];
    return [...fallback];
  }
  const c = Math.max(-0.4, Math.min(2.0, bv));
  const teff = 4600 * (1 / (0.92 * c + 1.7) + 1 / (0.92 * c + 0.62));
  // Smooth Kelvin-to-RGB fit centered around D65 (~6500K)
  const k = teff / 100;
  let r: number;
  let g: number;
  let b: number;
  if (k <= 66) {
    r = 1;
    g = Math.max(0.15, Math.min(1, (99.4708 * Math.log(k) - 161.1195) / 255));
    b = k <= 19 ? 0.15 : Math.max(0.15, Math.min(1, (138.5177 * Math.log(k - 10) - 305.0448) / 255));
  } else {
    r = Math.max(0.55, Math.min(1, (329.6987 * Math.pow(k - 60, -0.1332)) / 255));
    g = Math.max(0.65, Math.min(1, (288.1221 * Math.pow(k - 60, -0.0755)) / 255));
    b = 1;
  }
  // Lift minimum saturation gently into linear space for natural astrophotography tones
  const lin = (x: number) => Math.pow(0.22 + 0.78 * x, 1.8);
  return [lin(r), lin(g), lin(b)];
}

export interface StarCatalogBuffers {
  count: number;
  positions: Float32Array;
  colors: Float32Array;
  magnitudes: Float32Array;
  faint: Float32Array;
}

/**
 * Decode public/kyoto/stars.bin written by tools/kyoto-data/build-stars.mjs into Three.js star buffers.
 * Entries are sorted brightest-first, so clamping `maxStars` drops only the faintest tail.
 */
export function parseStarCatalog(bytes: Uint8Array, radius: number, maxStars?: number): StarCatalogBuffers {
  if (bytes.byteLength < 8) throw new Error('Star catalog truncated');
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'STAR') throw new Error(`Invalid star catalog header: ${magic}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== 1) throw new Error(`Unsupported star catalog version: ${version}`);
  const total = view.getUint16(6, true);
  if (bytes.byteLength < 8 + total * 12) throw new Error('Star catalog payload incomplete');

  const count = maxStars ? Math.min(total, Math.max(1, Math.floor(maxStars))) : total;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const magnitudes = new Float32Array(count);
  const faint = new Float32Array(count);

  let off = 8;
  for (let i = 0; i < count; i++) {
    const rx = view.getInt16(off, true);
    const ry = view.getInt16(off + 2, true);
    const rz = view.getInt16(off + 4, true);
    const len = Math.hypot(rx, ry, rz) || 1;
    const x = (rx / len) * radius;
    const y = (ry / len) * radius;
    const z = (rz / len) * radius;
    const vmag = view.getInt16(off + 6, true) / 100;
    const bvRaw = view.getInt16(off + 8, true);
    const sp = view.getUint16(off + 10, true);
    off += 12;

    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const bv = bvRaw === 9999 ? null : bvRaw / 100;
    const rgb = bvToLinearRgb(bv, sp);
    colors[i * 3] = rgb[0];
    colors[i * 3 + 1] = rgb[1];
    colors[i * 3 + 2] = rgb[2];

    const magNorm = THREE.MathUtils.clamp((6.3 - vmag) / 7.8, 0.04, 1);
    magnitudes[i] = Math.pow(magNorm, 1.35);
    faint[i] = vmag > 4.25 ? 1 : 0;
  }

  return { count, positions, colors, magnitudes, faint };
}
