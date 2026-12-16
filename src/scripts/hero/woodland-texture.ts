import * as THREE from 'three';
import type { Box } from './geo';
import type { TreeCover } from './tree-cover';
import type { Woodland } from './woodland';
import { hasFrameBudget, yieldFrameWork } from './task-yield.ts';

export interface WoodlandDensityGrid {
  box: Box;
  step: number;
  width: number;
  height: number;
  cells: Uint8Array;
}

const WOODLAND_MAGIC = 0x4b574431; // 'KWD1'

/** Decode a pre-baked KWD1 combined tree-cover + woodland density grid. */
export function decodeWoodlandDensity(bytes: Uint8Array): WoodlandDensityGrid {
  if (bytes.byteLength < 24) throw new Error('Invalid woodland density header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== WOODLAND_MAGIC) throw new Error('Invalid woodland density magic');
  const x = view.getInt32(4, true);
  const z = view.getInt32(8, true);
  const step = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  const height = view.getUint32(20, true);
  if (!step || !width || !height || bytes.byteLength !== 24 + width * height) {
    throw new Error('Invalid woodland density grid');
  }
  return {
    box: [x, z, x + step * width, z + step * height],
    step,
    width,
    height,
    cells: bytes.subarray(24),
  };
}

/** Wrap a pre-baked density grid directly into a DataTexture + CPU sampler with zero canvas work. */
export function buildWoodlandTextureFromDensity(grid: WoodlandDensityGrid, textureLimit: number) {
  const { box, width, height, cells: density } = grid;
  const sx = width / (box[2] - box[0]);
  const sz = height / (box[3] - box[1]);
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / textureLimit));
  const w = Math.ceil(width / stride);
  const h = Math.ceil(height / stride);
  let ground = density;
  if (stride > 1) {
    ground = new Uint8Array(w * h);
    for (let z = 0; z < h; z++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let count = 0;
        for (let j = z * stride; j < Math.min((z + 1) * stride, height); j++) {
          for (let i = x * stride; i < Math.min((x + 1) * stride, width); i++) {
            sum += density[j * width + i];
            count++;
          }
        }
        ground[z * w + x] = Math.round(sum / count);
      }
    }
  }
  const texture = new THREE.DataTexture(ground, w, h, THREE.RedFormat);
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  const sample = (x: number, z: number) => {
    const ix = Math.floor((x - box[0]) * sx);
    const iz = Math.floor((z - box[1]) * sz);
    return ix >= 0 && iz >= 0 && ix < width && iz < height ? density[iz * width + ix] / 255 : 0;
  };
  return { texture, box, sample };
}

/** Trees and terrain share the same coverage, including the holes in mapped woods. */
export function buildWoodlandTexture(polygons: Woodland[], fallbackBox: Box, cover: TreeCover | null, textureLimit: number) {
  const box = cover?.box ?? fallbackBox;
  const width = cover?.width ?? 2048, height = cover?.height ?? 2048;
  const sx = width / (box[2] - box[0]), sz = height / (box[3] - box[1]);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.setTransform(sx, 0, 0, sz, -box[0] * sx, -box[1] * sz);
  ctx.fillStyle = 'white';
  for (const polygon of polygons) {
    ctx.beginPath();
    for (const ring of [...polygon.outer, ...polygon.holes]) {
      ctx.moveTo(...ring[0]);
      for (let j = 1; j < ring.length; j++) ctx.lineTo(...ring[j]);
      ctx.closePath();
    }
    ctx.fill('evenodd');
  }
  const density = new Uint8Array(width * height);
  // Only one strip of temporary RGBA pixels is needed for the polygon edges.
  for (let row = 0; row < height; row += 128) {
    const pixels = ctx.getImageData(0, row, width, Math.min(128, height - row)).data;
    const offset = row * width;
    for (let j = 0; j < pixels.length / 4; j++) {
      const satellite = cover?.cells[offset + j] ?? 0;
      const mapped = pixels[j * 4 + 3];
      density[offset + j] = satellite === 16 ? 0 : Math.max(satellite * 17, mapped * .8);
    }
  }
  // WebGL2 guarantees 2048 texels. Keep the full CPU planting grid on smaller GPUs too.
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / textureLimit));
  const w = Math.ceil(width / stride), h = Math.ceil(height / stride);
  let ground = density;
  if (stride > 1) {
    ground = new Uint8Array(w * h);
    for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) {
      let sum = 0, count = 0;
      for (let j = z * stride; j < Math.min((z + 1) * stride, height); j++) {
        for (let i = x * stride; i < Math.min((x + 1) * stride, width); i++) {
          sum += density[j * width + i];
          count++;
        }
      }
      ground[z * w + x] = Math.round(sum / count);
    }
  }
  const texture = new THREE.DataTexture(ground, w, h, THREE.RedFormat);
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  const sample = (x: number, z: number) => {
    const ix = Math.floor((x - box[0]) * sx), iz = Math.floor((z - box[1]) * sz);
    return ix >= 0 && iz >= 0 && ix < width && iz < height ? density[iz * width + ix] / 255 : 0;
  };
  return { texture, box, sample };
}

/** Time-sliced variant of buildWoodlandTexture that yields between 128-row raster strips. */
export async function buildWoodlandTextureAsync(
  polygons: Woodland[],
  fallbackBox: Box,
  cover: TreeCover | null,
  textureLimit: number,
) {
  const box = cover?.box ?? fallbackBox;
  const width = cover?.width ?? 2048, height = cover?.height ?? 2048;
  const sx = width / (box[2] - box[0]), sz = height / (box[3] - box[1]);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.setTransform(sx, 0, 0, sz, -box[0] * sx, -box[1] * sz);
  ctx.fillStyle = 'white';
  let sliceStart = performance.now();
  for (let p = 0; p < polygons.length; p++) {
    const polygon = polygons[p];
    ctx.beginPath();
    for (const ring of [...polygon.outer, ...polygon.holes]) {
      ctx.moveTo(...ring[0]);
      for (let j = 1; j < ring.length; j++) ctx.lineTo(...ring[j]);
      ctx.closePath();
    }
    ctx.fill('evenodd');
    if ((p & 31) === 31) {
      const elapsed = performance.now() - sliceStart;
      if (!hasFrameBudget(elapsed)) {
        await yieldFrameWork(elapsed);
        sliceStart = performance.now();
      }
    }
  }
  const density = new Uint8Array(width * height);
  for (let row = 0; row < height; row += 128) {
    const pixels = ctx.getImageData(0, row, width, Math.min(128, height - row)).data;
    const offset = row * width;
    for (let j = 0; j < pixels.length / 4; j++) {
      const satellite = cover?.cells[offset + j] ?? 0;
      const mapped = pixels[j * 4 + 3];
      density[offset + j] = satellite === 16 ? 0 : Math.max(satellite * 17, mapped * .8);
    }
    const elapsed = performance.now() - sliceStart;
    if (!hasFrameBudget(elapsed)) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
  }
  canvas.width = canvas.height = 0;
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / textureLimit));
  const w = Math.ceil(width / stride), h = Math.ceil(height / stride);
  let ground = density;
  if (stride > 1) {
    ground = new Uint8Array(w * h);
    for (let z = 0; z < h; z++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let j = z * stride; j < Math.min((z + 1) * stride, height); j++) {
          for (let i = x * stride; i < Math.min((x + 1) * stride, width); i++) {
            sum += density[j * width + i];
            count++;
          }
        }
        ground[z * w + x] = Math.round(sum / count);
      }
      if ((z & 63) === 63) {
        const elapsed = performance.now() - sliceStart;
        if (!hasFrameBudget(elapsed)) {
          await yieldFrameWork(elapsed);
          sliceStart = performance.now();
        }
      }
    }
  }
  const texture = new THREE.DataTexture(ground, w, h, THREE.RedFormat);
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  const sample = (x: number, z: number) => {
    const ix = Math.floor((x - box[0]) * sx), iz = Math.floor((z - box[1]) * sz);
    return ix >= 0 && iz >= 0 && ix < width && iz < height ? density[iz * width + ix] / 255 : 0;
  };
  return { texture, box, sample };
}
