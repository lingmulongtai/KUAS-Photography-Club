#!/usr/bin/env node
/**
 * Pre-bake compact binary startup grids for fast initial hero view without runtime
 * 2450x2800 2D canvas polygon rasterization or downloading full 49x56 km outer grids before ready.
 *
 * Outputs (gzip-compressed, matching public/kyoto/*.bin convention):
 *  - public/kyoto/woodland-density.bin       (KWD1 full 49x56 km combined tree-cover + woodland density)
 *  - public/kyoto/woodland-density-near.bin  (KWD1 near Kyoto basin [-11000,-8000,9000,10000] crop)
 *  - public/kyoto/forest-biome-near.bin      (KFB1 near Kyoto basin [-11000,-8000,9000,10000] crop)
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const KYOTO_DIR = path.resolve('public/kyoto');
// Covers Kyoto basin, Higashiyama, Arashiyama, Mt. Hiei, Yamashina, Fushimi & northern Uji.
export const NEAR_FOREST_BOX = [-11000, -8000, 9000, 10000];

function readMaybeGz(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
}

/**
 * Scanline-rasterize even-odd woodland polygons onto a (width x height) byte mask,
 * matching Canvas 2D fill('evenodd') at cell centers.
 */
function rasterizeWoodland(polygons, box, width, height) {
  const mask = new Uint8Array(width * height);
  const [x0, z0, x1, z1] = box;
  const sx = width / (x1 - x0);
  const sz = height / (z1 - z0);
  const xs = [];

  for (const poly of polygons) {
    const rings = [...poly.outer, ...poly.holes];
    let minZ = Infinity;
    let maxZ = -Infinity;
    const edges = [];
    for (const ring of rings) {
      const n = ring.length;
      if (n < 3) continue;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax = (ring[j][0] - x0) * sx;
        const ay = (ring[j][1] - z0) * sz;
        const bx = (ring[i][0] - x0) * sx;
        const by = (ring[i][1] - z0) * sz;
        if (ay === by) continue;
        const yLo = ay < by ? ay : by;
        const yHi = ay < by ? by : ay;
        if (yLo < minZ) minZ = yLo;
        if (yHi > maxZ) maxZ = yHi;
        edges.push(ax, ay, bx, by);
      }
    }
    if (!edges.length) continue;
    const rowStart = Math.max(0, Math.floor(minZ));
    const rowEnd = Math.min(height - 1, Math.ceil(maxZ));
    for (let row = rowStart; row <= rowEnd; row++) {
      const py = row + 0.5;
      xs.length = 0;
      for (let e = 0; e < edges.length; e += 4) {
        const ay = edges[e + 1];
        const by = edges[e + 3];
        if ((ay <= py && by > py) || (by <= py && ay > py)) {
          const ax = edges[e];
          const bx = edges[e + 2];
          xs.push(ax + ((py - ay) * (bx - ax)) / (by - ay));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      const base = row * width;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const cStart = Math.max(0, Math.ceil(xs[k] - 0.5));
        const cEnd = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5));
        for (let c = cStart; c <= cEnd; c++) mask[base + c] = 255;
      }
    }
  }
  return mask;
}

function encodeGrid(magicStr, x0, z0, step, width, height, cells) {
  const out = new Uint8Array(24 + width * height);
  out.set(Buffer.from(magicStr, 'ascii'), 0);
  const dv = new DataView(out.buffer);
  dv.setInt32(4, x0, true);
  dv.setInt32(8, z0, true);
  dv.setUint32(12, step, true);
  dv.setUint32(16, width, true);
  dv.setUint32(20, height, true);
  out.set(cells, 24);
  return out;
}

function cropCells(cells, fullBox, step, fullW, cropBox) {
  const c0 = Math.round((cropBox[0] - fullBox[0]) / step);
  const r0 = Math.round((cropBox[1] - fullBox[1]) / step);
  const cw = Math.round((cropBox[2] - cropBox[0]) / step);
  const ch = Math.round((cropBox[3] - cropBox[1]) / step);
  const out = new Uint8Array(cw * ch);
  for (let r = 0; r < ch; r++) {
    const srcOff = (r0 + r) * fullW + c0;
    out.set(cells.subarray(srcOff, srcOff + cw), r * cw);
  }
  return { cw, ch, cells: out };
}

function writeGz(filePath, raw) {
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(filePath, gz);
  return gz.length;
}

function main() {
  // 1. Read tree-cover.bin (KTC1)
  const tcRaw = readMaybeGz(path.join(KYOTO_DIR, 'tree-cover.bin'));
  const tcView = new DataView(tcRaw.buffer, tcRaw.byteOffset, tcRaw.byteLength);
  if (tcView.getUint32(0, false) !== 0x4b544331) throw new Error('Invalid tree-cover.bin magic');
  const tcX = tcView.getInt32(4, true);
  const tcZ = tcView.getInt32(8, true);
  const tcStep = tcView.getUint32(12, true);
  const tcW = tcView.getUint32(16, true);
  const tcH = tcView.getUint32(20, true);
  const tcCells = new Uint8Array(tcRaw.buffer, tcRaw.byteOffset + 24, tcW * tcH);
  const tcBox = [tcX, tcZ, tcX + tcStep * tcW, tcZ + tcStep * tcH];

  // 2. Rasterize woodland.json.gz polygons and combine with satellite tree cover (identical formula to woodland-texture.ts)
  const wlJson = JSON.parse(readMaybeGz(path.join(KYOTO_DIR, 'woodland.json.gz')).toString('utf8'));
  const mappedMask = rasterizeWoodland(wlJson.polygons, tcBox, tcW, tcH);
  const density = new Uint8Array(tcW * tcH);
  for (let i = 0; i < density.length; i++) {
    const satellite = tcCells[i];
    const mapped = mappedMask[i];
    density[i] = satellite === 16 ? 0 : Math.max(satellite * 17, Math.round(mapped * 0.8));
  }

  const fullWoodlandRaw = encodeGrid('KWD1', tcX, tcZ, tcStep, tcW, tcH, density);
  const fullWoodlandGz = writeGz(path.join(KYOTO_DIR, 'woodland-density.bin'), fullWoodlandRaw);

  const nearWoodland = cropCells(density, tcBox, tcStep, tcW, NEAR_FOREST_BOX);
  const nearWoodlandRaw = encodeGrid('KWD1', NEAR_FOREST_BOX[0], NEAR_FOREST_BOX[1], tcStep, nearWoodland.cw, nearWoodland.ch, nearWoodland.cells);
  const nearWoodlandGz = writeGz(path.join(KYOTO_DIR, 'woodland-density-near.bin'), nearWoodlandRaw);

  // 3. Crop forest-biome.bin (KFB1) to the same near Kyoto basin box
  const fbRaw = readMaybeGz(path.join(KYOTO_DIR, 'forest-biome.bin'));
  const fbView = new DataView(fbRaw.buffer, fbRaw.byteOffset, fbRaw.byteLength);
  if (fbView.getUint32(0, false) !== 0x4b464231) throw new Error('Invalid forest-biome.bin magic');
  const fbX = fbView.getInt32(4, true);
  const fbZ = fbView.getInt32(8, true);
  const fbStep = fbView.getUint32(12, true);
  const fbW = fbView.getUint32(16, true);
  const fbH = fbView.getUint32(20, true);
  const fbCells = new Uint8Array(fbRaw.buffer, fbRaw.byteOffset + 24, fbW * fbH);
  const fbBox = [fbX, fbZ, fbX + fbStep * fbW, fbZ + fbStep * fbH];

  const nearBiome = cropCells(fbCells, fbBox, fbStep, fbW, NEAR_FOREST_BOX);
  const nearBiomeRaw = encodeGrid('KFB1', NEAR_FOREST_BOX[0], NEAR_FOREST_BOX[1], fbStep, nearBiome.cw, nearBiome.ch, nearBiome.cells);
  const nearBiomeGz = writeGz(path.join(KYOTO_DIR, 'forest-biome-near.bin'), nearBiomeRaw);

  console.log('Baked startup forest grids:', {
    'woodland-density.bin': `${(fullWoodlandGz / 1024).toFixed(1)} KB`,
    'woodland-density-near.bin': `${(nearWoodlandGz / 1024).toFixed(1)} KB`,
    'forest-biome-near.bin': `${(nearBiomeGz / 1024).toFixed(1)} KB`,
  });
}

main();
