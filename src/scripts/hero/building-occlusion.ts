import * as THREE from 'three';
import type { BoxBuilding, PolyBuilding } from './buildings-data';
import type { Box } from './geo';

/**
 * Building footprints rasterised once into a single-channel texture with mipmaps. Sampled at a
 * coarse mip level it gives how built-up the neighbourhood is, which the ground and the lower
 * walls use as ambient occlusion: alleys between dense houses fall into shade instead of
 * showing the sunlit roofs that the aerial photo carries under the 3D buildings.
 */
export function buildOcclusion(data: { boxes: BoxBuilding[]; polys: PolyBuilding[] }, box: Box, size: number, core?: THREE.DataTexture) {
  const [minX, minZ, maxX, maxZ] = box;
  // coverage counted on a 2×2 grid of samples per texel (0..4)
  const hits = new Uint8Array(size * size);
  const sub = 2 * size;
  const mx = (maxX - minX) / sub;
  const mz = (maxZ - minZ) / sub;
  /** Mark the samples inside a footprint, given its bounds and a point test in metres. */
  const fill = (x0: number, z0: number, x1: number, z1: number, inside: (x: number, z: number) => boolean) => {
    const i0 = Math.max(0, Math.ceil((x0 - minX) / mx - .5)), i1 = Math.min(sub - 1, Math.floor((x1 - minX) / mx - .5));
    const j0 = Math.max(0, Math.ceil((z0 - minZ) / mz - .5)), j1 = Math.min(sub - 1, Math.floor((z1 - minZ) / mz - .5));
    for (let j = j0; j <= j1; j++) {
      const z = minZ + (j + .5) * mz;
      for (let i = i0; i <= i1; i++) {
        if (inside(minX + (i + .5) * mx, z)) hits[(j >> 1) * size + (i >> 1)]++;
      }
    }
  };
  for (const b of data.boxes) {
    const c = Math.cos(b.angle), s = Math.sin(b.angle);
    const hw = b.w / 2, hd = b.d / 2;
    const r = Math.abs(hw * c) + Math.abs(hd * s), q = Math.abs(hw * s) + Math.abs(hd * c);
    fill(b.x - r, b.z - q, b.x + r, b.z + q, (x, z) => {
      const dx = x - b.x, dz = z - b.z;
      return Math.abs(dx * c + dz * s) <= hw && Math.abs(-dx * s + dz * c) <= hd;
    });
  }
  for (const { ring } of data.polys) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      x0 = Math.min(x0, ring[i]); x1 = Math.max(x1, ring[i]);
      z0 = Math.min(z0, ring[i + 1]); z1 = Math.max(z1, ring[i + 1]);
    }
    fill(x0, z0, x1, z1, (x, z) => {
      let inside = false;
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
        if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
      }
      return inside;
    });
  }
  for (let i = 0; i < hits.length; i++) hits[i] = Math.min(4, hits[i]) * 63.75;
  return occlusionTexture(hits, size, core);
}

export function occlusionFile(file: string, size: number) {
  return 'occlusion/' + file.replace(/\.bin$/, '-' + size + '.bin');
}

/** Resample a single-channel (or R-channel of RG) square occlusion grid to `targetSize x targetSize`. */
function resampleOcclusionChannel(
  src: ArrayLike<number>,
  srcSize: number,
  srcStride: number,
  targetSize: number,
): Uint8Array {
  const out = new Uint8Array(targetSize * targetSize);
  if (srcSize === targetSize) {
    for (let i = 0; i < out.length; i++) out[i] = src[i * srcStride] ?? 0;
    return out;
  }
  const scale = srcSize / targetSize;
  if (srcSize > targetSize && Number.isInteger(scale)) {
    const inv = 1 / (scale * scale);
    for (let y = 0; y < targetSize; y++) {
      const sy0 = y * scale;
      for (let x = 0; x < targetSize; x++) {
        const sx0 = x * scale;
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) {
          const row = (sy0 + dy) * srcSize;
          for (let dx = 0; dx < scale; dx++) {
            sum += src[(row + sx0 + dx) * srcStride] ?? 0;
          }
        }
        out[y * targetSize + x] = Math.round(sum * inv);
      }
    }
    return out;
  }
  // Bilinear sample for upsampling (e.g. 1024 -> 2048) or non-integer scale ratios.
  for (let y = 0; y < targetSize; y++) {
    const fy = ((y + 0.5) * srcSize) / targetSize - 0.5;
    const y0 = Math.max(0, Math.min(srcSize - 1, Math.floor(fy)));
    const y1 = Math.min(srcSize - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const row0 = y0 * srcSize;
    const row1 = y1 * srcSize;
    for (let x = 0; x < targetSize; x++) {
      const fx = ((x + 0.5) * srcSize) / targetSize - 0.5;
      const x0 = Math.max(0, Math.min(srcSize - 1, Math.floor(fx)));
      const x1 = Math.min(srcSize - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const c00 = src[(row0 + x0) * srcStride] ?? 0;
      const c10 = src[(row0 + x1) * srcStride] ?? 0;
      const c01 = src[(row1 + x0) * srcStride] ?? 0;
      const c11 = src[(row1 + x1) * srcStride] ?? 0;
      const top = c00 + (c10 - c00) * wx;
      const bot = c01 + (c11 - c01) * wx;
      out[y * targetSize + x] = Math.round(top + (bot - top) * wy);
    }
  }
  return out;
}

/** Regional green and city red share one mipmapped texture on the ground material. */
export function occlusionTexture(coverage: Uint8Array<ArrayBuffer>, size: number, core?: THREE.DataTexture) {
  if (coverage.length !== size * size) throw new Error('Unexpected building coverage dimensions');
  const corePixels = core?.image?.data as ArrayLike<number> | undefined;
  let pixels = coverage;
  if (corePixels && corePixels.length > 0) {
    const coreStride = core!.format === THREE.RGFormat ? 2 : 1;
    const coreTexels = Math.floor(corePixels.length / coreStride);
    const coreSize = Math.round(Math.sqrt(coreTexels));
    if (coreSize * coreSize !== coreTexels || coreSize <= 0) {
      throw new Error('Incompatible city coverage dimensions');
    }
    const alignedCore =
      coreSize === size && coreStride === 1
        ? corePixels
        : resampleOcclusionChannel(corePixels, coreSize, coreStride, size);
    pixels = new Uint8Array(coverage.length * 2);
    for (let i = 0; i < coverage.length; i++) {
      pixels[2 * i] = alignedCore[i] ?? 0;
      pixels[2 * i + 1] = coverage[i];
    }
  }
  // rows run from north (minZ) to south, which is v = 0 → 1 in the shader: no flip
  const texture = new THREE.DataTexture(pixels, size, size, corePixels ? THREE.RGFormat : THREE.RedFormat, THREE.UnsignedByteType);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/**
 * GLSL to read the occlusion: declares uBuilt / uBuiltBox and builtAt(p, metres), the share of
 * the ground within about `metres` that is covered by buildings (0 open, 1 inside a footprint).
 * Uses explicit levels, so it is safe inside branches.
 */
export const BUILT_GLSL = /* glsl */ `
uniform sampler2D uBuilt;
uniform vec4 uBuiltBox;
uniform float uBuiltOn;
uniform float uBuiltTexel;
uniform vec4 uRegionBuiltBox;
uniform float uRegionBuiltTexel;
float builtAt(vec2 p, float metres){
  bool regional = uRegionBuiltTexel > 0. && all(greaterThanEqual(p,uRegionBuiltBox.xy)) && all(lessThan(p,uRegionBuiltBox.zw));
  vec4 box = regional ? uRegionBuiltBox : uBuiltBox;
  float texel = regional ? uRegionBuiltTexel : uBuiltTexel;
  vec2 uv = (p - box.xy) / (box.zw - box.xy);
  float edge = step(0., uv.x) * step(uv.x, 1.) * step(0., uv.y) * step(uv.y, 1.);
  vec2 coverage = textureLod(uBuilt, uv, max(log2(metres / texel), 0.)).rg;
  return (regional ? coverage.g : coverage.r) * edge * uBuiltOn;
}
`;
