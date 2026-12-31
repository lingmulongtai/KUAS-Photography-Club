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

/** Default full-scale height (metres) encoded by byte 255 in the R8 city heightmap texture. */
export const CITY_HEIGHT_MAX_M = 180;

export interface CityHeightmapOptions {
  /** Clamp PLATEAU wooden LiDAR outlier spikes (class 0) to realistic Kyoto heights (11.5–22 m). */
  sanitizeWoodenSpikes?: boolean;
}

/**
 * Rasterise building heights (AGL, metres) from `boxes` + `polys` over `box` into a compact
 * `size × size` `R8` buffer encoding `Math.round(clamp(heightM / maxHeightM, 0, 1) * 255)`.
 * Uses max-height pooling per texel and guarantees every building marks at least its center texel
 * so slender tall towers never slip between grid samples.
 */
export function buildCityHeightmap(
  data: { boxes: readonly BoxBuilding[]; polys: readonly PolyBuilding[] },
  box: Box,
  size = 512,
  maxHeightM = CITY_HEIGHT_MAX_M,
  options?: CityHeightmapOptions,
): Uint8Array<ArrayBuffer> {
  const [minX, minZ, maxX, maxZ] = box;
  if (!Number.isFinite(size) || size <= 0) return new Uint8Array(0);
  const gridSize = Math.floor(size);
  if (gridSize <= 0) return new Uint8Array(0);
  const heights = new Uint8Array(gridSize * gridSize);
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxZ) ||
    !Number.isFinite(spanX) ||
    !Number.isFinite(spanZ) ||
    !Number.isFinite(maxHeightM) ||
    spanX <= 0 ||
    spanZ <= 0 ||
    maxHeightM <= 0
  ) {
    return heights;
  }

  const dx = spanX / gridSize;
  const dz = spanZ / gridSize;
  const invDx = 1 / dx;
  const invDz = 1 / dz;
  const invMaxH = 255 / maxHeightM;
  const sanitizeWood = Boolean(options?.sanitizeWoodenSpikes);

  const encodeByte = (h: number): number => {
    if (!Number.isFinite(h) || h <= 0) return 0;
    const v = Math.round(h * invMaxH);
    return v <= 0 ? 0 : v >= 255 ? 255 : v;
  };

  for (let idx = 0; idx < data.boxes.length; idx++) {
    const b = data.boxes[idx];
    if (
      !Number.isFinite(b.x) ||
      !Number.isFinite(b.z) ||
      !Number.isFinite(b.w) ||
      !Number.isFinite(b.d) ||
      !Number.isFinite(b.h) ||
      !Number.isFinite(b.angle) ||
      b.w <= 0 ||
      b.d <= 0 ||
      b.h <= 0
    ) {
      continue;
    }
    let h = b.h;
    if (sanitizeWood && (b.kind & 3) === 0) {
      const area = b.w * b.d;
      const minSide = Math.min(b.w, b.d);
      const cap = area >= 220 ? 22 : minSide < 5.5 ? 11.5 : 13.5;
      if (h > cap) h = cap;
    }
    const hByte = encodeByte(h);
    if (hByte === 0) continue;

    const hw = b.w * 0.5;
    const hd = b.d * 0.5;
    const rMax = hw + hd;
    const bx = b.x;
    const bz = b.z;
    if (bx + rMax < minX || bx - rMax > maxX || bz + rMax < minZ || bz - rMax > maxZ) continue;

    // Always mark the building center texel so narrow footprints never drop between samples.
    const ci = Math.floor((bx - minX) * invDx);
    const cj = Math.floor((bz - minZ) * invDz);
    if (ci >= 0 && ci < gridSize && cj >= 0 && cj < gridSize) {
      const p = cj * gridSize + ci;
      if (hByte > heights[p]) heights[p] = hByte;
      // Fast path: most residential footprints sit strictly inside one texel -> skip trig & loops!
      if (
        bx - rMax >= minX + ci * dx &&
        bx + rMax <= minX + (ci + 1) * dx &&
        bz - rMax >= minZ + cj * dz &&
        bz + rMax <= minZ + (cj + 1) * dz
      ) {
        continue;
      }
    }

    const ang = b.angle;
    const c = ang === 0 ? 1 : Math.cos(ang);
    const s = ang === 0 ? 0 : Math.sin(ang);
    const rx = Math.abs(hw * c) + Math.abs(hd * s);
    const rz = Math.abs(hw * s) + Math.abs(hd * c);
    if (bx + rx < minX || bx - rx > maxX || bz + rz < minZ || bz - rz > maxZ) continue;

    const i0 = Math.max(0, Math.ceil((bx - rx - minX) * invDx - 0.5));
    const i1 = Math.min(gridSize - 1, Math.floor((bx + rx - minX) * invDx - 0.5));
    const j0 = Math.max(0, Math.ceil((bz - rz - minZ) * invDz - 0.5));
    const j1 = Math.min(gridSize - 1, Math.floor((bz + rz - minZ) * invDz - 0.5));
    if (i0 > i1 || j0 > j1) continue;
    if (i0 === i1 && j0 === j1 && i0 === ci && j0 === cj) continue;

    for (let j = j0; j <= j1; j++) {
      const z = minZ + (j + 0.5) * dz;
      const offZ = z - bz;
      const row = j * gridSize;
      for (let i = i0; i <= i1; i++) {
        const p = row + i;
        if (hByte <= heights[p]) continue;
        const offX = minX + (i + 0.5) * dx - bx;
        if (Math.abs(offX * c + offZ * s) <= hw && Math.abs(-offX * s + offZ * c) <= hd) {
          heights[p] = hByte;
        }
      }
    }
  }

  for (let idx = 0; idx < data.polys.length; idx++) {
    const poly = data.polys[idx];
    const ring = poly.ring;
    const nVerts = ring.length >> 1;
    if (nVerts < 3 || !Number.isFinite(poly.h) || poly.h <= 0) continue;

    let x0 = Infinity;
    let z0 = Infinity;
    let x1 = -Infinity;
    let z1 = -Infinity;
    let sx = 0;
    let sz = 0;
    let finiteRing = true;
    for (let i = 0; i < ring.length; i += 2) {
      const vx = ring[i];
      const vz = ring[i + 1];
      if (!Number.isFinite(vx) || !Number.isFinite(vz)) {
        finiteRing = false;
        break;
      }
      sx += vx;
      sz += vz;
      if (vx < x0) x0 = vx;
      if (vx > x1) x1 = vx;
      if (vz < z0) z0 = vz;
      if (vz > z1) z1 = vz;
    }
    if (!finiteRing || x1 < minX || x0 > maxX || z1 < minZ || z0 > maxZ) continue;

    let h = poly.h;
    if (sanitizeWood && (poly.kind & 3) === 0) {
      let area2 = 0;
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        area2 += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
      }
      const area = Math.abs(area2) * 0.5;
      const cap = area >= 220 ? 22 : area < 85 ? 11.5 : 13.5;
      if (h > cap) h = cap;
    }
    const hByte = encodeByte(h);
    if (hByte === 0) continue;

    const ci = Math.floor((sx / nVerts - minX) * invDx);
    const cj = Math.floor((sz / nVerts - minZ) * invDz);
    if (ci >= 0 && ci < gridSize && cj >= 0 && cj < gridSize) {
      const p = cj * gridSize + ci;
      if (hByte > heights[p]) heights[p] = hByte;
    }

    const i0 = Math.max(0, Math.ceil((x0 - minX) * invDx - 0.5));
    const i1 = Math.min(gridSize - 1, Math.floor((x1 - minX) * invDx - 0.5));
    const j0 = Math.max(0, Math.ceil((z0 - minZ) * invDz - 0.5));
    const j1 = Math.min(gridSize - 1, Math.floor((z1 - minZ) * invDz - 0.5));
    if (i0 > i1 || j0 > j1) continue;

    for (let j = j0; j <= j1; j++) {
      const z = minZ + (j + 0.5) * dz;
      const row = j * gridSize;
      for (let i = i0; i <= i1; i++) {
        const p = row + i;
        if (hByte <= heights[p]) continue;
        const x = minX + (i + 0.5) * dx;
        let inside = false;
        for (let a = 0, b = ring.length - 2; a < ring.length; b = a, a += 2) {
          const ax = ring[b];
          const az = ring[b + 1];
          const bx = ring[a];
          const bz = ring[a + 1];
          if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
        }
        if (inside) heights[p] = hByte;
      }
    }
  }

  return heights;
}

/** Wrap a raw `size × size` R8 city building heightfield buffer into a mipmapped `DataTexture`. */
export function cityHeightmapTexture(raw: Uint8Array<ArrayBuffer>, size = 512): THREE.DataTexture {
  if (raw.length !== size * size) throw new Error('Unexpected city heightmap dimensions');
  // Rows run from north (minZ) to south (v = 0 -> 1 in shader): no flip
  const texture = new THREE.DataTexture(raw, size, size, THREE.RedFormat, THREE.UnsignedByteType);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Mipmapped city-wide urban heightfield AO & 6-tap directional shadow sweep GLSL helpers.
 * Kept separate from `BUILT_GLSL` because `terrain.ts` and `voxel-terrain.ts` already occupy
 * all 16 WebGL2 fragment texture units; building shaders (`voxel-buildings.ts`, `buildings.ts`)
 * include both `BUILT_GLSL` and `CITY_HEIGHT_GLSL` cleanly within the 16-sampler budget.
 * Strictly `textureLod`-only (zero implicit derivatives; safe inside any control flow).
 */
export const CITY_HEIGHT_GLSL = /* glsl */ `
uniform sampler2D uCityHeight;
uniform vec4 uCityHeightBox;
uniform float uCityHeightOn;
uniform float uCityHeightMaxH;

/* Mipmapped urban-canyon ambient occlusion in [0.58, 1.0]: deepens narrow alleys & lower walls while rooftops stay 1.0.
 * Expects wp.xz = world XZ (metres) and wp.y = height above local ground (metres). */
float cityHeightAO(vec3 wp){
  if (uCityHeightOn < .5) return 1.;
  vec2 span = max(uCityHeightBox.zw - uCityHeightBox.xy, vec2(1.));
  vec2 uv = (wp.xz - uCityHeightBox.xy) / span;
  float edge = smoothstep(0., .02, uv.x) * (1. - smoothstep(.98, 1., uv.x))
             * smoothstep(0., .02, uv.y) * (1. - smoothstep(.98, 1., uv.y));
  if (edge <= .001) return 1.;
  float canopyH = textureLod(uCityHeight, clamp(uv, vec2(.001), vec2(.999)), 2.8).r * uCityHeightMaxH;
  float depth = max(0., canopyH - wp.y);
  float occ = smoothstep(1.5, 24.0, depth);
  return mix(1., mix(1., .58, occ), edge);
}

/* Fast 6-tap directional heightmap sweep along sunDir.xz (texel-scaled start -> ~240 m) returning soft city-wide
 * building shadow transmittance in [0.18, 1.0] with +4.5 m self-shadow bias.
 * Expects wp.xz = world XZ (metres) and wp.y = height above local ground (metres). */
float cityHeightShadow(vec3 wp, vec3 sunDir){
  if (uCityHeightOn < .5 || sunDir.y <= .015) return 1.;
  vec2 span = max(uCityHeightBox.zw - uCityHeightBox.xy, vec2(1.));
  vec2 uv0 = (wp.xz - uCityHeightBox.xy) / span;
  float edge = smoothstep(0., .02, uv0.x) * (1. - smoothstep(.98, 1., uv0.x))
             * smoothstep(0., .02, uv0.y) * (1. - smoothstep(.98, 1., uv0.y));
  if (edge <= .001) return 1.;
  float horizLen = max(length(sunDir.xz), .05);
  vec2 stepDir = (sunDir.xz / horizLen) / span;
  float tanSun = sunDir.y / horizLen;
  float texelM = max(span.x, span.y) / 512.0;
  float baseY = wp.y + 4.5;
  float occ = 0.;

  float d0 = max(24.0, texelM * 0.95);
  float dMax = max(240.0, d0 + 180.0);
  float dSpan = dMax - d0;

  vec2 uv = uv0 + stepDir * d0;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h0 = textureLod(uCityHeight, uv, 0.).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 6.5, h0 - (baseY + d0 * tanSun)) * .72);
  }
  float d1 = d0 + dSpan * 0.13;
  uv = uv0 + stepDir * d1;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h1 = textureLod(uCityHeight, uv, 0.).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 7.0, h1 - (baseY + d1 * tanSun)) * .92);
  }
  float d2 = d0 + dSpan * 0.29;
  uv = uv0 + stepDir * d2;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h2 = textureLod(uCityHeight, uv, .25).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 8.0, h2 - (baseY + d2 * tanSun)));
  }
  float d3 = d0 + dSpan * 0.49;
  uv = uv0 + stepDir * d3;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h3 = textureLod(uCityHeight, uv, .5).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 9.5, h3 - (baseY + d3 * tanSun)) * .95);
  }
  float d4 = d0 + dSpan * 0.73;
  uv = uv0 + stepDir * d4;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h4 = textureLod(uCityHeight, uv, .75).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 11.5, h4 - (baseY + d4 * tanSun)) * .86);
  }
  float d5 = dMax;
  uv = uv0 + stepDir * d5;
  if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
    float h5 = textureLod(uCityHeight, uv, 1.0).r * uCityHeightMaxH;
    occ = max(occ, smoothstep(0., 14.0, h5 - (baseY + d5 * tanSun)) * .74);
  }

  float sunFade = smoothstep(.015, .075, sunDir.y);
  return mix(1., clamp(1. - occ * .82, .18, 1.), edge * sunFade);
}
`;
