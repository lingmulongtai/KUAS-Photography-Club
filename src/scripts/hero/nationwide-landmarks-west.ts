/**
 * Central, West & South Japan Bespoke Orthogonal Voxel Landmarks (9 Pure Builders).
 *
 * Pure TypeScript (no DOM / WebGL side effects) intended for import by
 * `nationwide-landmarks.worker.ts` and direct Node.js verification tests.
 *
 * All builders obey:
 * - Strictly orthogonal cardinal normals (`|nx| + |ny| + |nz| === 1`)
 * - Below-zero foundation/water skirt (`minY <= -3.0 m`)
 * - True-metric height (`topY` within +-10% of surveyed `heightM`)
 * - Greedy-meshed triangle budget `< 13,500` tris (`< 13,000` for Miyajima & PayPay Dome)
 * - HDR-calibrated linear RGB albedos + rich night-modulated emissive lighting (`aVoxel.w > 0.5`)
 * - Green-dominant seasonal tree foliage (`rgb.g > max(r, b) * 1.6`) for shared `fxMode = 5` seasons
 */

import {
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  mergeRawVoxelMeshes,
} from './voxel/voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel/voxel-palette.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel/voxel-types.ts';

// ---------------------------------------------------------------------------
// Shared Pure Voxel Sculpting Helpers
// ---------------------------------------------------------------------------

function hash2i(a: number, b: number): number {
  let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Draw a stepped 3D line between two voxel centers using a cube brush (`halfThick = 0` -> 1x1x1). */
function drawStrut(
  grid: DenseVoxelGrid,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  halfThick: number,
  matId: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) * 1.6));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const vx = Math.round(x0 + dx * t);
    const vy = Math.round(y0 + dy * t);
    const vz = Math.round(z0 + dz * t);
    if (halfThick <= 0) {
      grid.set(vx, vy, vz, matId);
    } else {
      grid.fillBox(
        vx - halfThick,
        vy - halfThick,
        vz - halfThick,
        vx + halfThick,
        vy + halfThick,
        vz + halfThick,
        matId,
      );
    }
  }
}

/**
 * Stepped traditional Japanese hip-and-gable (`irimoya`) or hipped roof with upturned corner eaves
 * and crisp ridge beam, supporting ridge orientation along either `x` (default) or `z`.
 */
function fillSteppedJapaneseRoof(
  grid: DenseVoxelGrid,
  cx: number,
  cz: number,
  yBase: number,
  halfW: number,
  halfD: number,
  layers: number,
  roofMat: number,
  ridgeMat: number,
  opts?: {
    ridgeAxis?: 'x' | 'z';
    ridgeLenRatio?: number;
    skipRidge?: boolean;
    cornerFlare?: number;
    shrinkEnd?: number;
  },
): void {
  const count = Math.max(2, Math.round(layers));
  const ridgeAxis = opts?.ridgeAxis ?? 'x';
  const ridgeLenRatio = opts?.ridgeLenRatio ?? 0.42;
  const skipRidge = opts?.skipRidge ?? false;
  const cornerFlare = opts?.cornerFlare ?? 1;
  const shrinkEnd = opts?.shrinkEnd ?? (skipRidge ? 0.36 : 0.88);

  for (let l = 0; l < count; l++) {
    const t = l / Math.max(1, count - 1);
    const shrink = 1 - Math.pow(t, 0.85) * shrinkEnd;
    let rx: number;
    let rz: number;
    if (ridgeAxis === 'x') {
      rx = Math.max(
        skipRidge ? 1 : Math.max(1, halfW * ridgeLenRatio),
        halfW * Math.max(ridgeLenRatio, shrink),
      );
      rz = Math.max(0.8, halfD * shrink);
    } else {
      rx = Math.max(0.8, halfW * shrink);
      rz = Math.max(
        skipRidge ? 1 : Math.max(1, halfD * ridgeLenRatio),
        halfD * Math.max(ridgeLenRatio, shrink),
      );
    }
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    if (l > 0) {
      grid.set(x0, y, z0, ridgeMat);
      grid.set(x1, y, z0, ridgeMat);
      grid.set(x0, y, z1, ridgeMat);
      grid.set(x1, y, z1, ridgeMat);
    }

    if (cornerFlare > 0 && l === 0) {
      for (const [sx, dx] of [
        [x0, -1],
        [x1, 1],
      ] as const) {
        for (const [sz, dz] of [
          [z0, -1],
          [z1, 1],
        ] as const) {
          grid.set(sx + dx, y, sz, roofMat);
          grid.set(sx, y, sz + dz, roofMat);
          grid.set(sx + dx, y, sz + dz, ridgeMat);
        }
      }
    }
  }

  if (skipRidge) return;
  const topY = yBase + count;
  if (ridgeAxis === 'x') {
    const ridgeHalf = Math.max(1, Math.round(halfW * ridgeLenRatio));
    grid.fillBox(Math.round(cx - ridgeHalf), topY, Math.round(cz), Math.round(cx + ridgeHalf), topY, Math.round(cz), ridgeMat);
  } else {
    const ridgeHalf = Math.max(1, Math.round(halfD * ridgeLenRatio));
    grid.fillBox(Math.round(cx), topY, Math.round(cz - ridgeHalf), Math.round(cx), topY, Math.round(cz + ridgeHalf), ridgeMat);
  }
}

/** Add a triangular `chidori-hafu` dormer gable projecting on the `+Z` or `-Z` (or `±X`) side of a roof. */
function fillDormerGable(
  grid: DenseVoxelGrid,
  cx: number,
  cz: number,
  yBase: number,
  halfSpan: number,
  depth: number,
  axis: 'x' | 'z',
  side: -1 | 1,
  wallMat: number,
  trimMat: number,
  accentMat?: number,
): void {
  const rows = Math.max(2, halfSpan);
  for (let row = 0; row <= rows; row++) {
    const span = Math.max(0, halfSpan - row);
    const y = yBase + row;
    if (axis === 'z') {
      const zFace = cz;
      const zBack = cz - side * depth;
      grid.fillBox(cx - span, y, Math.min(zFace, zBack), cx + span, y, Math.max(zFace, zBack), wallMat);
      grid.set(cx - span, y, zFace, trimMat);
      grid.set(cx + span, y, zFace, trimMat);
      if (row === rows) {
        grid.fillBox(cx - 1, y + 1, Math.min(zFace, zBack), cx + 1, y + 1, Math.max(zFace, zBack), trimMat);
      }
    } else {
      const xFace = cx;
      const xBack = cx - side * depth;
      grid.fillBox(Math.min(xFace, xBack), y, cz - span, Math.max(xFace, xBack), y, cz + span, wallMat);
      grid.set(xFace, y, cz - span, trimMat);
      grid.set(xFace, y, cz + span, trimMat);
      if (row === rows) {
        grid.fillBox(Math.min(xFace, xBack), y + 1, cz - 1, Math.max(xFace, xBack), y + 1, cz + 1, trimMat);
      }
    }
  }
  if (accentMat !== undefined) {
    grid.set(cx, yBase + 1, cz, accentMat);
  }
}

/** Plant a clean multi-tiered seasonal deciduous tree (uses green-dominant foliage for `fxMode = 5`). */
function plantSeasonalTree(
  grid: DenseVoxelGrid,
  tx: number,
  baseY: number,
  tz: number,
  trunkH: number,
  crownR: number,
  crownH: number,
  barkMat: number,
  leafDark: number,
  leafMid: number,
  leafLight: number,
): void {
  grid.fillBox(tx, baseY, tz, tx, baseY + trunkH, tz, barkMat);
  const cy = baseY + trunkH + Math.max(1, Math.round(crownH * 0.55));
  grid.fillEllipsoid(tx + 0.5, cy, tz + 0.5, crownR, crownH, crownR, (_x, y, _z, d2) => {
    if (y > cy + crownH * 0.25) return leafLight;
    if (d2 > 0.72 && y < cy - crownH * 0.15) return leafDark;
    return leafMid;
  });
}

// ---------------------------------------------------------------------------
// Shared Linear-RGB Palette Constants (HDR-safe for ENV_GLSL / ACES)
// ---------------------------------------------------------------------------

const COL = {
  // Stonework & water
  ishigakiLight: [0.28, 0.275, 0.26] as LinearRGB,
  ishigakiDark: [0.17, 0.168, 0.16] as LinearRGB,
  ishigakiCream: [0.42, 0.40, 0.36] as LinearRGB,
  canalWater: [0.020, 0.044, 0.058] as LinearRGB,
  pondWater: [0.016, 0.040, 0.054] as LinearRGB,
  paddyWater: [0.026, 0.046, 0.054] as LinearRGB,
  earthDark: [0.095, 0.072, 0.048] as LinearRGB,
  grassMuted: [0.055, 0.088, 0.058] as LinearRGB, // g/b = 1.51 < 1.6 (stays lawn, never turns pink)

  // Seasonal deciduous foliage (strictly green-dominant: g > max(r, b) * 1.6 for fxMode = 5)
  seasonLeafDark: [0.055, 0.17, 0.038] as LinearRGB,
  seasonLeafMid: [0.105, 0.29, 0.060] as LinearRGB,
  seasonLeafLight: [0.19, 0.40, 0.095] as LinearRGB,

  // Evergreen Japanese pine (g/max(r,b) <= 1.50 -> stays rich pine evergreen year-round)
  pineDark: [0.022, 0.058, 0.040] as LinearRGB,
  pineMid: [0.036, 0.092, 0.062] as LinearRGB,
  pineLight: [0.054, 0.128, 0.086] as LinearRGB,

  // Shirakawa-go thatch & timber
  thatchMain: [0.245, 0.172, 0.096] as LinearRGB,
  thatchDark: [0.155, 0.106, 0.058] as LinearRGB,
  thatchLight: [0.335, 0.248, 0.142] as LinearRGB,

  // Matsumoto Crow Castle
  crowBlack: [0.026, 0.028, 0.034] as LinearRGB,
  vermilionBright: [0.64, 0.078, 0.024] as LinearRGB,

  // Kanazawa Kenrokuen & Ishikawa-mon
  yukitsuriRope: [0.62, 0.46, 0.15] as LinearRGB,
  bambooPole: [0.38, 0.30, 0.14] as LinearRGB,
  leadTileWhite: [0.56, 0.585, 0.61] as LinearRGB,
  leadTileRidge: [0.67, 0.695, 0.72] as LinearRGB,

  // Hiroshima Genbaku Dome
  brickTerracotta: [0.39, 0.142, 0.086] as LinearRGB,
  brickAged: [0.23, 0.092, 0.058] as LinearRGB,
  domePlaster: [0.47, 0.445, 0.40] as LinearRGB,
  domeCopperRib: [0.11, 0.245, 0.195] as LinearRGB, // g/b = 1.25 < 1.6
  domeSteelDark: [0.115, 0.135, 0.145] as LinearRGB,

  // Dogo Onsen Honkan
  shinrokakuRed: [0.95, 0.085, 0.075] as LinearRGB,
  shirasagiWhite: [0.88, 0.87, 0.84] as LinearRGB,
  verdigrisCopper: [0.085, 0.245, 0.185] as LinearRGB,
  verdigrisLight: [0.13, 0.33, 0.245] as LinearRGB,

  // PayPay Dome
  titaniumBright: [0.54, 0.57, 0.61] as LinearRGB,
  titaniumLight: [0.45, 0.48, 0.52] as LinearRGB,
  titaniumMid: [0.32, 0.35, 0.39] as LinearRGB,
  titaniumDark: [0.18, 0.21, 0.25] as LinearRGB,
  domeCyanGlow: [0.16, 0.82, 1.0] as LinearRGB,
  domeWarmWhite: [0.95, 0.94, 0.88] as LinearRGB,

  // Shuri Castle Gusuku
  ryukyuLimestone: [0.52, 0.48, 0.40] as LinearRGB,
  ryukyuLimestoneShade: [0.39, 0.36, 0.29] as LinearRGB,
  ryukyuVermilion: [0.60, 0.062, 0.022] as LinearRGB,
  ryukyuCrimson: [0.34, 0.032, 0.016] as LinearRGB,
  ryukyuTile: [0.50, 0.135, 0.058] as LinearRGB,
  ryukyuMortar: [0.58, 0.56, 0.52] as LinearRGB,
  unaStripeRed: [0.44, 0.125, 0.065] as LinearRGB,
  unaStripeWhite: [0.56, 0.535, 0.475] as LinearRGB,
  palmDark: [0.045, 0.115, 0.076] as LinearRGB,
  palmLight: [0.078, 0.175, 0.115] as LinearRGB,

  // Metals & Finials
  shachihokoGold: [0.78, 0.56, 0.10] as LinearRGB,
  shachihokoGlow: [1.0, 0.76, 0.18] as LinearRGB,
  sorinBronze: [0.56, 0.42, 0.14] as LinearRGB,
} as const;

// ---------------------------------------------------------------------------
// 1. Shirakawa-go UNESCO Gassho-zukuri Village (14 m, voxelSize = 0.55 m)
// ---------------------------------------------------------------------------

export function buildShirakawagoVillageRaw(): RawVoxelMesh {
  const s = 0.55;
  const skirtV = 8; // -4.40 m hillside foundation skirt
  const nx = 85; // 46.75 m
  const nz = 77; // 42.35 m
  const topV = skirtV + Math.round(14 / s) - 1; // 25 * 0.55 = 13.75 m (-1.8%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const earth = pal.add({ rgb: COL.earthDark });
  const grass = pal.add({ rgb: COL.grassMuted });
  const gravel = pal.add({ rgb: VOXEL_PALETTE.riverGravel });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const canalWater = pal.add({ rgb: COL.canalWater });
  const paddyWater = pal.add({ rgb: COL.paddyWater });
  const timberDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const timberAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const timberCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const thatchMain = pal.add({ rgb: COL.thatchMain });
  const thatchDark = pal.add({ rgb: COL.thatchDark });
  const thatchLight = pal.add({ rgb: COL.thatchLight });
  const shojiWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.7 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.1 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });

  // 1. Terraced Mountain Village Ground, Wet Rice Paddies & Stone-Lined Canal (-4.4..+1.65 m)
  // Rear hillside (-Z) steps up 2 voxels above the front valley terrace (+Z).
  const terraceYAtZ = (z: number): number => {
    if (z < icz - 12) return skirtV + 2;
    if (z < icz + 12) return skirtV + 1;
    return skirtV;
  };

  for (let z = 0; z < nz; z++) {
    const ty = terraceYAtZ(z);
    grid.fillBox(0, 0, z, nx - 1, ty - 1, z, earth);
    grid.fillBox(0, ty, z, nx - 1, ty, z, grass);
  }

  // Stone retaining terrace step edges separating upper, middle, and lower village bands
  for (const stepZ of [icz - 12, icz + 12]) {
    const ty = terraceYAtZ(stepZ - 1);
    grid.fillBox(2, ty - 1, stepZ, nx - 3, ty, stepZ, stoneDark);
    grid.fillBox(2, ty, stepZ, nx - 3, ty, stepZ, stoneLight);
  }

  // Winding gravel village lane across the middle terrace (x: 4..nx-5)
  grid.fillBox(2, skirtV + 1, icz + 6, nx - 3, skirtV + 1, icz + 10, gravel);
  grid.fillBox(icx - 3, skirtV + 1, icz - 11, icx + 3, skirtV + 1, icz + 11, gravel);

  // Dark wet terraced rice paddies (`tanbo`) in the front-left & front-right lower valley
  const carvePaddy = (x0: number, z0: number, x1: number, z1: number, py: number) => {
    grid.fillBox(x0, py, z0, x1, py, z1, grass); // outer earthen bund (aze)
    grid.fillBox(x0 + 2, py, z0 + 2, x1 - 2, py, z1 - 2, paddyWater);
  };
  carvePaddy(4, icz + 15, icx - 14, nz - 4, skirtV);
  carvePaddy(icx + 14, icz + 15, nx - 5, nz - 4, skirtV);
  carvePaddy(icx - 11, icz + 22, icx + 11, nz - 4, skirtV);

  // Stone-lined irrigation canal (`yosuiro`) flowing along the front-center lane edge
  const canalZ = icz + 13;
  grid.fillBox(2, skirtV - 1, canalZ - 1, nx - 3, skirtV, canalZ + 3, stoneDark);
  grid.fillBox(2, skirtV, canalZ, nx - 3, skirtV, canalZ + 2, canalWater);
  // Small timber footbridge crossing the canal
  grid.fillBox(icx - 3, skirtV + 1, canalZ - 1, icx + 3, skirtV + 1, canalZ + 3, timberAged);
  grid.fillBox(icx - 3, skirtV + 2, canalZ - 1, icx - 3, skirtV + 2, canalZ + 3, timberDark);
  grid.fillBox(icx + 3, skirtV + 2, canalZ - 1, icx + 3, skirtV + 2, canalZ + 3, timberDark);

  // Rustic wooden waterwheel (`suisha`) & small mill shed beside the canal
  const millX = icx - 16;
  const millZ = canalZ - 4;
  const millY = skirtV + 1;
  grid.fillBox(millX - 3, millY, millZ - 2, millX + 3, millY + 4, millZ + 2, timberAged);
  grid.fillBox(millX - 2, millY + 1, millZ + 2, millX + 2, millY + 2, millZ + 2, shojiWarm);
  fillSteppedJapaneseRoof(grid, millX + 0.5, millZ + 0.5, millY + 4, 4.2, 3.2, 3, thatchDark, timberDark, {
    ridgeLenRatio: 0.55,
    cornerFlare: 0,
  });
  // Spoked timber waterwheel dipping into canal on +Z side of mill
  const wx = millX + 4;
  const wyc = millY + 2;
  const wzc = canalZ + 1;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dz = -3; dz <= 3; dz++) {
      const r = Math.hypot(dy, dz);
      if (r >= 2.2 && r <= 3.3) {
        grid.set(wx, wyc + dy, wzc + dz, timberCedar);
      } else if (r < 2.2 && (dy === 0 || dz === 0 || Math.abs(dy) === Math.abs(dz))) {
        grid.set(wx, wyc + dy, wzc + dz, timberDark);
      }
    }
  }
  grid.fillBox(millX + 3, wyc, wzc, wx + 1, wyc, wzc, timberDark); // axle

  // 2. Reusable Authentic 60-Degree A-Frame Gassho-zukuri Farmhouse Builder
  const buildGasshoHouse = (opts: {
    hx: number;
    hz: number;
    baseY: number;
    halfLen: number;
    halfSpan: number;
    wallH: number;
    roofH: number;
    ridgeAxis: 'x' | 'z';
    grand?: boolean;
  }) => {
    const { hx, hz, baseY, halfLen, halfSpan, wallH, roofH, ridgeAxis, grand } = opts;
    const wX = ridgeAxis === 'x' ? halfLen : halfSpan;
    const wZ = ridgeAxis === 'x' ? halfSpan : halfLen;

    // Stone plinth foundation (`ishizue`)
    grid.fillBox(hx - wX - 1, baseY, hz - wZ - 1, hx + wX + 1, baseY + 1, hz + wZ + 1, stoneDark);
    grid.fillBox(hx - wX, baseY + 1, hz - wZ, hx + wX, baseY + 1, hz + wZ, stoneLight);

    // Timber-framed ground story with white plaster panels & warm shoji windows
    const fy0 = baseY + 2;
    const fy1 = fy0 + wallH - 1;
    grid.fillBox(hx - wX, fy0, hz - wZ, hx + wX, fy1, hz + wZ, timberAged);
    // Horizontal white plaster infill on upper half of ground floor
    grid.fillBox(hx - wX, fy0 + 2, hz - wZ, hx + wX, fy1 - 1, hz + wZ, plaster);
    // Dark structural timber corner columns & sill/lintel beams
    for (const sx of [-wX, wX]) {
      for (const sz of [-wZ, wZ]) {
        grid.fillBox(hx + sx, fy0, hz + sz, hx + sx, fy1, hz + sz, timberDark);
      }
    }
    grid.fillBox(hx - wX, fy0, hz - wZ, hx + wX, fy0, hz + wZ, timberDark);
    grid.fillBox(hx - wX, fy1, hz - wZ, hx + wX, fy1, hz + wZ, timberDark);

    // Warm glowing shoji paper window bays along walls
    for (let dx = -wX + 2; dx <= wX - 2; dx += 3) {
      grid.fillBox(hx + dx, fy0 + 1, hz + wZ, hx + dx + 1, fy1 - 1, hz + wZ, shojiWarm);
      grid.fillBox(hx + dx, fy0 + 1, hz - wZ, hx + dx + 1, fy1 - 1, hz - wZ, shojiWarm);
    }
    for (let dz = -wZ + 2; dz <= wZ - 2; dz += 3) {
      grid.fillBox(hx - wX, fy0 + 1, hz + dz, hx - wX, fy1 - 1, hz + dz + 1, shojiWarm);
      grid.fillBox(hx + wX, fy0 + 1, hz + dz, hx + wX, fy1 - 1, hz + dz + 1, shojiWarm);
    }

    // Side veranda & entrance porch awning (`hisashi`) on grand/medium houses with warm lantern
    if (grand) {
      const porchZ = hz + wZ + 1;
      grid.fillBox(hx - 4, fy0, porchZ, hx + 4, fy0, porchZ + 2, timberCedar);
      grid.fillBox(hx - 4, fy1, porchZ, hx + 4, fy1, porchZ + 2, thatchDark);
      grid.set(hx - 3, fy1 - 1, porchZ + 2, lanternWarm);
      grid.set(hx + 3, fy1 - 1, porchZ + 2, lanternWarm);
    } else {
      grid.set(hx, fy1 - 1, hz + wZ + 1, lanternWarm);
    }

    // Steep 60-degree A-frame thatched roof (`kayabuki`) + white plaster gables + attic shoji windows
    const eaveOverhang = 2;
    const slopeBaseY = fy1;
    const ridgeTopY = slopeBaseY + roofH;

    for (let dy = 0; dy <= roofH; dy++) {
      const t = dy / Math.max(1, roofH);
      // Slight gentle curve near eaves for thick weathered reed thatch profile
      const spanOuter = Math.max(1, Math.round((halfSpan + eaveOverhang) * (1 - Math.pow(t, 0.94))));
      const lenOuter = Math.round(halfLen + 2 - t * 1.4);
      const y = slopeBaseY + dy;

      // Horizontal reed layering: dark cut-edge trim at eaves, sun-bleached near ridge
      const thatchMat =
        dy <= 1 ? thatchDark : dy >= roofH - 2 ? thatchLight : dy % 4 === 0 ? thatchDark : thatchMain;

      if (ridgeAxis === 'x') {
        // Inner white-plaster triangular gable body recessed 1 voxel behind the projecting thatch verges
        const gableSpan = Math.max(0, spanOuter - 2);
        if (gableSpan >= 1) {
          grid.fillBox(hx - halfLen, y, hz - gableSpan, hx + halfLen, y, hz + gableSpan, plaster);
        }
        // Thick overhanging thatched roof slopes on +Z and -Z faces
        const z0 = hz - spanOuter;
        const z1 = hz + spanOuter;
        const thick = dy < roofH - 1 ? 2 : 1;
        grid.fillBox(hx - lenOuter, y, z0, hx + lenOuter, y, z0 + thick - 1, thatchMat);
        grid.fillBox(hx - lenOuter, y, z1 - thick + 1, hx + lenOuter, y, z1, thatchMat);
        // Dark timber bargeboards along the steep gable edge
        grid.set(hx - lenOuter, y, z0, timberDark);
        grid.set(hx - lenOuter, y, z1, timberDark);
        grid.set(hx + lenOuter, y, z0, timberDark);
        grid.set(hx + lenOuter, y, z1, timberDark);

        // Multi-level attic silkworm-loft windows on both triangular gable faces (+X and -X)
        if (gableSpan >= 2 && (dy === 3 || dy === 4 || (grand && (dy === 8 || dy === 9)) || (grand && dy === 13))) {
          const winW = Math.min(gableSpan - 1, dy <= 4 ? 3 : 2);
          for (let dz = -winW; dz <= winW; dz += 2) {
            const wMat = dy <= 9 ? shojiWarm : timberDark;
            grid.set(hx - halfLen, y, hz + dz, wMat);
            grid.set(hx + halfLen, y, hz + dz, wMat);
          }
        }
        // Horizontal dark timber gable tie-beams separating attic floors
        if (gableSpan >= 2 && (dy === 5 || (grand && dy === 10))) {
          grid.fillBox(hx - halfLen, y, hz - gableSpan, hx - halfLen, y, hz + gableSpan, timberDark);
          grid.fillBox(hx + halfLen, y, hz - gableSpan, hx + halfLen, y, hz + gableSpan, timberDark);
        }
      } else {
        const gableSpan = Math.max(0, spanOuter - 2);
        if (gableSpan >= 1) {
          grid.fillBox(hx - gableSpan, y, hz - halfLen, hx + gableSpan, y, hz + halfLen, plaster);
        }
        const x0 = hx - spanOuter;
        const x1 = hx + spanOuter;
        const thick = dy < roofH - 1 ? 2 : 1;
        grid.fillBox(x0, y, hz - lenOuter, x0 + thick - 1, y, hz + lenOuter, thatchMat);
        grid.fillBox(x1 - thick + 1, y, hz - lenOuter, x1, y, hz + lenOuter, thatchMat);
        grid.set(x0, y, hz - lenOuter, timberDark);
        grid.set(x1, y, hz - lenOuter, timberDark);
        grid.set(x0, y, hz + lenOuter, timberDark);
        grid.set(x1, y, hz + lenOuter, timberDark);

        if (gableSpan >= 2 && (dy === 3 || dy === 4 || (dy === 8 && roofH >= 12))) {
          const winW = Math.min(gableSpan - 1, 2);
          for (let dx = -winW; dx <= winW; dx += 2) {
            grid.set(hx + dx, y, hz - halfLen, shojiWarm);
            grid.set(hx + dx, y, hz + halfLen, shojiWarm);
          }
        }
      }
    }

    // Heavy ridge logs (`umauki`) & crossed `chigi` finial timbers crowning the steep thatch ridge
    const ridgeLen = Math.max(2, halfLen + 1);
    if (ridgeAxis === 'x') {
      grid.fillBox(hx - ridgeLen, ridgeTopY, hz - 1, hx + ridgeLen, ridgeTopY, hz + 1, thatchLight);
      grid.fillBox(hx - ridgeLen - 1, ridgeTopY + 1, hz, hx + ridgeLen + 1, ridgeTopY + 1, hz, timberDark);
      for (const sx of [-ridgeLen + 1, 0, ridgeLen - 1]) {
        grid.set(hx + sx, ridgeTopY + 2, hz, timberDark);
      }
    } else {
      grid.fillBox(hx - 1, ridgeTopY, hz - ridgeLen, hx + 1, ridgeTopY, hz + ridgeLen, thatchLight);
      grid.fillBox(hx, ridgeTopY + 1, hz - ridgeLen - 1, hx, ridgeTopY + 1, hz + ridgeLen + 1, timberDark);
      for (const sz of [-ridgeLen + 1, 0, ridgeLen - 1]) {
        grid.set(hx, ridgeTopY + 2, hz + sz, timberDark);
      }
    }
  };

  // Centerpiece Wada House (~13.75 m peak = topV 32): baseY=10 -> fy1=16 -> roofH=14 -> ridgeTopY+2 = 32 exact!
  buildGasshoHouse({
    hx: icx - 2,
    hz: icz - 21,
    baseY: skirtV + 2,
    halfLen: 12,
    halfSpan: 8,
    wallH: 5,
    roofH: topV - (skirtV + 2 + 2 + 5 - 1) - 2, // lands ridgeTopY + 2 exactly at topV!
    ridgeAxis: 'x',
    grand: true,
  });

  // Companion House 2 (West-middle terrace, N-S ridge)
  buildGasshoHouse({
    hx: icx - 26,
    hz: icz - 4,
    baseY: skirtV + 1,
    halfLen: 9,
    halfSpan: 6,
    wallH: 4,
    roofH: 11,
    ridgeAxis: 'z',
  });

  // Companion House 3 (East-upper terrace, E-W ridge)
  buildGasshoHouse({
    hx: icx + 24,
    hz: icz - 20,
    baseY: skirtV + 2,
    halfLen: 9,
    halfSpan: 6,
    wallH: 4,
    roofH: 10,
    ridgeAxis: 'x',
  });

  // Companion House 4 (East-middle terrace, N-S ridge)
  buildGasshoHouse({
    hx: icx + 22,
    hz: icz - 1,
    baseY: skirtV + 1,
    halfLen: 8,
    halfSpan: 6,
    wallH: 4,
    roofH: 10,
    ridgeAxis: 'z',
  });

  // Companion House 5 (Front-center-right cozy cottage beside lane & paddies)
  buildGasshoHouse({
    hx: icx + 2,
    hz: icz + 19,
    baseY: skirtV,
    halfLen: 7,
    halfSpan: 5,
    wallH: 3,
    roofH: 8,
    ridgeAxis: 'x',
  });

  // Warm dusk village lane wooden lantern posts
  for (const [lx, lz] of [
    [icx - 10, icz + 6],
    [icx + 8, icz + 6],
    [icx - 2, icz - 7],
    [icx + 14, icz + 12],
  ] as const) {
    const ly = terraceYAtZ(lz) + 1;
    grid.fillBox(lx, ly, lz, lx, ly + 2, lz, timberDark);
    grid.set(lx, ly + 3, lz, lanternWarm);
    grid.set(lx, ly + 4, lz, timberDark);
  }

  // 3. Seasonal Deciduous Trees (fxMode = 5 green-dominant) + Hillside Cedars
  const seasonalSpecs: readonly [number, number, number, number, number][] = [
    [icx - 33, icz - 27, 5, 4.4, 3.6],
    [icx - 20, icz - 29, 5, 4.0, 3.4],
    [icx + 13, icz - 31, 6, 4.6, 3.8],
    [icx + 35, icz - 28, 5, 4.2, 3.4],
    [icx - 34, icz + 10, 4, 3.6, 3.0],
    [icx + 35, icz + 9, 4, 3.8, 3.2],
  ];
  for (const [tx, tz, th, cr, ch] of seasonalSpecs) {
    plantSeasonalTree(grid, tx, terraceYAtZ(tz) + 1, tz, th, cr, ch, bark, leafDark, leafMid, leafLight);
  }

  // Two dark evergreen Japanese cedars (`sugi`) behind Wada House for winter contrast
  for (const [tx, tz, h] of [
    [icx - 8, icz - 34, 15],
    [icx + 34, icz - 11, 13],
  ] as const) {
    const by = terraceYAtZ(tz) + 1;
    grid.fillBox(tx, by, tz, tx, by + h - 2, tz, bark);
    for (let dy = 3; dy <= h; dy++) {
      const r = Math.max(1, Math.round(3.4 * (1 - (dy - 3) / Math.max(1, h - 2))));
      grid.fillBox(tx - r, by + dy, tz - r, tx + r, by + dy, tz + r, dy > h - 4 ? pineMid : pineDark);
    }
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 2. Matsumoto Castle — "Crow Castle" (30 m, voxelSize = 0.65 m)
// ---------------------------------------------------------------------------

export function buildMatsumotoCastleRaw(): RawVoxelMesh {
  const s = 0.65;
  const skirtV = 6; // -3.90 m moat & stone skirt
  const nx = 77; // 50.05 m
  const nz = 81; // 52.65 m
  const topV = skirtV + Math.round(30 / s) - 1; // 46 * 0.65 = 29.90 m (-0.3%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const moatWater = pal.add({ rgb: COL.canalWater });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const crowBlack = pal.add({ rgb: COL.crowBlack });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const vermilion = pal.add({ rgb: COL.vermilionBright });
  const gold = pal.add({ rgb: COL.shachihokoGold });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.7 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.05 });
  const grass = pal.add({ rgb: COL.grassMuted });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Moat Basin, Outer Garden Bank & Battered Stone Ishigaki Foundation (-3.9..+5.2 m)
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, moatWater);

  // Outer southwest garden shore receiving the vermilion Uzumibashi bridge
  grid.fillBox(0, skirtV, nz - 15, 19, skirtV + 2, nz - 1, stoneDark);
  grid.fillBox(0, skirtV + 2, nz - 14, 18, skirtV + 2, nz - 1, grass);

  // Main Keep & Compound Ishigaki Fortress Island rising cleanly out of the moat
  const ishiTop = toY(5.2);
  const fillBatteredIshigaki = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    yEnd: number,
    taper: number,
  ) => {
    for (let y = skirtV; y <= yEnd; y++) {
      const t = (y - skirtV) / Math.max(1, yEnd - skirtV);
      const inset = Math.round(t * taper);
      const courseMat = y % 3 === 0 ? stoneDark : stoneLight;
      grid.fillBox(x0 + inset, y, z0 + inset, x1 - inset, y, z1 - inset, courseMat);
    }
  };

  // Center coordinates for the castle ensemble (Main Keep slightly east-of-center to leave moat room for Uzumibashi on -X/+Z)
  const kx = icx + 5;
  const kz = icz - 1;
  // Main Keep + North Kotenshu + South Tsukimi-yagura stone island
  fillBatteredIshigaki(kx - 16, kz - 30, kx + 18, kz + 20, ishiTop, 2.2);

  // Warm stone-wall floodlight markers along the moat waterline
  for (const [fx, fz] of [
    [kx - 14, kz + 18],
    [kx + 16, kz + 18],
    [kx - 14, kz - 28],
    [kx + 16, kz - 28],
    [kx + 16, kz],
  ] as const) {
    grid.set(fx, ishiTop + 1, fz, lanternWarm);
  }

  // Helper to build one Crow-Castle keep tier: jet-black lower clapboard + crisp white upper plaster
  const fillCrowTier = (
    cxT: number,
    czT: number,
    y0: number,
    y1: number,
    hx: number,
    hz: number,
    lit: boolean,
  ) => {
    const h = Math.max(2, y1 - y0 + 1);
    const blackTop = y0 + Math.max(1, Math.floor(h * 0.52)) - 1;
    // Lower band: iconic Matsumoto jet-black timber clapboard (`shitami-ita`)
    grid.fillBox(cxT - hx, y0, czT - hz, cxT + hx, blackTop, czT + hz, crowBlack);
    // Upper band: crisp white lime plaster (`shikkui`)
    if (blackTop < y1) {
      grid.fillBox(cxT - hx, blackTop + 1, czT - hz, cxT + hx, y1, czT + hz, plaster);
    }
    // Dark timber cornice trim & barred windows
    const winY = Math.min(y1 - 1, blackTop + 1);
    for (let dx = -hx + 2; dx <= hx - 2; dx += 3) {
      grid.set(cxT + dx, winY, czT - hz, lit ? winWarm : crowBlack);
      grid.set(cxT + dx, winY, czT + hz, lit ? winWarm : crowBlack);
    }
    for (let dz = -hz + 2; dz <= hz - 2; dz += 3) {
      grid.set(cxT - hx, winY, czT + dz, lit ? winWarm : crowBlack);
      grid.set(cxT + hx, winY, czT + dz, lit ? winWarm : crowBlack);
    }
  };

  // 2. Five-Tier / Six-Story Main Keep (`Daitenshu`, 5.2..29.9 m)
  const mainTiers = [
    { y0: 5.2, y1: 10.0, hx: 12, hz: 11, eaveX: 15.2, eaveZ: 14.2, roofL: 3, dormer: false, lit: false },
    { y0: 10.0, y1: 14.2, hx: 10, hz: 9, eaveX: 13.4, eaveZ: 12.2, roofL: 3, dormer: true, lit: false },
    { y0: 14.2, y1: 17.8, hx: 9, hz: 8, eaveX: 11.8, eaveZ: 10.6, roofL: 2, dormer: true, lit: true },
    { y0: 17.8, y1: 21.4, hx: 7, hz: 6, eaveX: 10.2, eaveZ: 9.0, roofL: 2, dormer: false, lit: true },
    { y0: 21.4, y1: 24.8, hx: 6, hz: 5, eaveX: 9.2, eaveZ: 8.0, roofL: 0, dormer: false, lit: true },
  ] as const;

  for (const tr of mainTiers) {
    const vy0 = toY(tr.y0);
    const vy1 = toY(tr.y1);
    fillCrowTier(kx, kz, vy0, vy1, tr.hx, tr.hz, tr.lit);
    if (tr.roofL > 0) {
      fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, vy1 - 1, tr.eaveX, tr.eaveZ, tr.roofL, tileBase, tileHigh, {
        skipRidge: true,
        cornerFlare: 1,
        shrinkEnd: 0.28,
      });
    }
    if (tr.dormer) {
      const span = Math.max(3, Math.round(tr.hx * 0.44));
      fillDormerGable(grid, kx, kz + tr.hz + 2, vy1, span, 2, 'z', 1, plaster, tileHigh, goldGlow);
      fillDormerGable(grid, kx, kz - tr.hz - 2, vy1, span, 2, 'z', -1, plaster, tileHigh);
    }
  }

  // Grand top hip-and-gable roof + blazing golden Shachihoko finials reaching topV (29.9 m)
  const topRoofY = toY(24.5);
  const topRoofL = 5;
  fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, topRoofY, 9.2, 7.8, topRoofL, tileBase, tileHigh, {
    ridgeLenRatio: 0.48,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  const ridgeY = topRoofY + topRoofL;
  const ridgeHalf = Math.max(4, Math.round(9.2 * 0.48));
  grid.fillBox(kx - ridgeHalf, ridgeY, kz, kx + ridgeHalf, ridgeY, kz, plaster);
  for (const side of [-1, 1]) {
    const sx = kx + side * ridgeHalf;
    grid.fillBox(sx - side, ridgeY + 1, kz, sx, ridgeY + 1, kz, gold);
    for (let y = ridgeY + 2; y <= topV; y++) {
      grid.set(sx, y, kz, y >= topV - 1 ? goldGlow : gold);
    }
  }

  // 3. Connected North `Inui Kotenshu` (Small Keep) & `Watari-yagura` Corridor (`-Z`)
  const watZ0 = kz - 16;
  const watZ1 = kz - 11;
  fillCrowTier(kx - 2, Math.round((watZ0 + watZ1) * 0.5), ishiTop + 1, toY(11.4), 5, 3, true);
  fillSteppedJapaneseRoof(grid, kx - 1.5, (watZ0 + watZ1) * 0.5 + 0.5, toY(11.2), 6.5, 4.5, 3, tileBase, tileHigh, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.6,
    cornerFlare: 0,
  });

  const kotX = kx - 2;
  const kotZ = kz - 22;
  fillCrowTier(kotX, kotZ, ishiTop + 1, toY(9.8), 7, 6, false);
  fillSteppedJapaneseRoof(grid, kotX + 0.5, kotZ + 0.5, toY(9.5), 9.2, 8.2, 2, tileBase, tileHigh, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.25,
  });
  fillCrowTier(kotX, kotZ, toY(10.8), toY(14.6), 5, 5, true);
  fillSteppedJapaneseRoof(grid, kotX + 0.5, kotZ + 0.5, toY(14.3), 7.2, 6.8, 2, tileBase, tileHigh, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.25,
  });
  fillCrowTier(kotX, kotZ, toY(15.4), toY(18.2), 4, 4, true);
  fillSteppedJapaneseRoof(grid, kotX + 0.5, kotZ + 0.5, toY(18.0), 6.0, 5.5, 4, tileBase, tileHigh, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // 4. South `Tatsumi Tsukeyagura` + Open Vermilion-Balustraded `Tsukimi-yagura` (Moon-Viewing Pavilion)
  const tatX = kx + 5;
  const tatZ = kz + 13;
  fillCrowTier(tatX, tatZ, ishiTop + 1, toY(10.0), 6, 5, true);
  fillSteppedJapaneseRoof(grid, tatX + 0.5, tatZ + 0.5, toY(9.8), 8.0, 7.0, 2, tileBase, tileHigh, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.26,
  });
  fillCrowTier(tatX, tatZ, toY(11.0), toY(14.2), 5, 4, true);
  fillSteppedJapaneseRoof(grid, tatX + 0.5, tatZ + 0.5, toY(14.0), 6.8, 5.8, 3, tileBase, tileHigh, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // Iconic open-sided `Tsukimi-yagura` extending east/south over the moat with bright vermilion balustrade!
  const moonX = kx + 12;
  const moonZ = kz + 13;
  const moonY0 = ishiTop + 1;
  const moonY1 = toY(9.6);
  // Recessed glowing open moon-viewing interior core
  grid.fillBox(moonX - 3, moonY0, moonZ - 4, moonX + 3, moonY1 - 1, moonZ + 4, woodDark);
  grid.fillBox(moonX - 2, moonY0 + 2, moonZ - 3, moonX + 2, moonY1 - 2, moonZ + 3, winWarm);
  // Corner timber posts & upper white frieze
  for (const sx of [-4, 4]) {
    for (const sz of [-5, 5]) {
      grid.fillBox(moonX + sx, moonY0, moonZ + sz, moonX + sx, moonY1, moonZ + sz, woodDark);
    }
  }
  grid.fillBox(moonX - 4, moonY1 - 1, moonZ - 5, moonX + 4, moonY1, moonZ + 5, plaster);
  // Unmistakable wrap-around vermilion lacquered Moon-Viewing Balcony (`kōran`) on +X, +Z, -Z sides!
  const balY = moonY0 + 1;
  grid.fillBox(moonX - 4, balY, moonZ - 6, moonX + 5, balY, moonZ + 6, woodDark);
  grid.fillBox(moonX + 5, balY + 1, moonZ - 6, moonX + 5, balY + 2, moonZ + 6, vermilion);
  grid.fillBox(moonX - 4, balY + 1, moonZ + 6, moonX + 5, balY + 2, moonZ + 6, vermilion);
  grid.fillBox(moonX - 4, balY + 1, moonZ - 6, moonX + 5, balY + 2, moonZ - 6, vermilion);
  // Graceful low tiled roof over Tsukimi-yagura
  fillSteppedJapaneseRoof(grid, moonX + 0.5, moonZ + 0.5, moonY1, 7.2, 7.8, 3, tileBase, tileHigh, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // 5. Iconic Vermilion Arched `Uzumibashi` Bridge spanning the West Moat
  const brX0 = 14;
  const brX1 = kx - 15;
  const brZ = kz + 13;
  const brSpan = Math.max(1, brX1 - brX0);
  // Stone abutments at both ends
  grid.fillBox(brX0 - 2, skirtV, brZ - 3, brX0 + 1, skirtV + 3, brZ + 3, stoneLight);
  grid.fillBox(brX1 - 1, skirtV, brZ - 3, brX1 + 2, skirtV + 3, brZ + 3, stoneLight);
  // Curved arched wooden deck & vivid vermilion railings with golden giboshi post caps
  for (let x = brX0; x <= brX1; x++) {
    const u = (x - brX0) / brSpan;
    const archH = Math.round(Math.sin(u * Math.PI) * 3.6);
    const dy = skirtV + 3 + archH;
    // Wooden piers under quarter points
    if (x === brX0 + Math.round(brSpan * 0.28) || x === brX0 + Math.round(brSpan * 0.72)) {
      grid.fillBox(x, skirtV, brZ - 2, x, dy - 1, brZ - 2, woodDark);
      grid.fillBox(x, skirtV, brZ + 2, x, dy - 1, brZ + 2, woodDark);
    }
    grid.fillBox(x, dy, brZ - 2, x, dy, brZ + 2, woodDark);
    // Vermilion arch beams & handrails
    grid.fillBox(x, dy + 1, brZ - 2, x, dy + 2, brZ - 2, vermilion);
    grid.fillBox(x, dy + 1, brZ + 2, x, dy + 2, brZ + 2, vermilion);
    if ((x - brX0) % 5 === 0 || x === brX1) {
      grid.set(x, dy + 3, brZ - 2, gold);
      grid.set(x, dy + 3, brZ + 2, gold);
    }
  }
  // Warm bridge approach lanterns on the west bank
  grid.fillBox(brX0 - 2, skirtV + 4, brZ - 3, brX0 - 2, skirtV + 5, brZ - 3, lanternWarm);
  grid.fillBox(brX0 - 2, skirtV + 4, brZ + 3, brX0 - 2, skirtV + 5, brZ + 3, lanternWarm);

  // 6. Seasonal Sakura / Maple Trees framing the outer moat embankment (fxMode = 5)
  plantSeasonalTree(grid, 7, skirtV + 3, nz - 7, 4, 4.2, 3.3, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 14, skirtV + 3, nz - 5, 3, 3.4, 2.8, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, kx - 12, ishiTop + 1, kz - 27, 4, 3.8, 3.0, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 3. Kanazawa Kenrokuen & Ishikawa-mon Gate (16 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

export function buildKanazawaKenrokuenRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 7; // -3.50 m foundation skirt
  const nx = 77; // 38.5 m
  const nz = 69; // 34.5 m
  const topV = skirtV + Math.round(16 / s) - 1; // 32 * 0.5 = 16.00 m exact!
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const pondWater = pal.add({ rgb: COL.pondWater });
  const earth = pal.add({ rgb: COL.earthDark });
  const grass = pal.add({ rgb: COL.grassMuted });
  const gravel = pal.add({ rgb: VOXEL_PALETTE.riverGravel });
  const stoneLight = pal.add({ rgb: COL.ishigakiCream });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const leadTile = pal.add({ rgb: COL.leadTileWhite });
  const leadRidge = pal.add({ rgb: COL.leadTileRidge });
  const teaRoof = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const yukitsuri = pal.add({ rgb: COL.yukitsuriRope });
  const bamboo = pal.add({ rgb: COL.bambooPole });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });
  const pineLight = pal.add({ rgb: COL.pineLight });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });
  const shojiWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.75 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.2 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Kasumigaike Pond Basin, Gravel Stroll Paths & Sculpted Garden Shore (-3.5..+1.5 m)
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, earth);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV + 1, nz - 1, grass);

  // Carve organic Kasumigaike Pond across the front (+Z) half of the garden
  for (let z = icz - 4; z < nz - 4; z++) {
    for (let x = 5; x < nx - 5; x++) {
      const dx1 = (x - (icx - 2)) / 27;
      const dz1 = (z - (icz + 13)) / 14;
      const dx2 = (x - (icx + 15)) / 15;
      const dz2 = (z - (icz + 10)) / 10;
      const inPond = dx1 * dx1 + dz1 * dz1 <= 1.0 || dx2 * dx2 + dz2 * dz2 <= 1.0;
      // Leave rocky Kotojitoro promontory jutting from the north shore into the pond
      const dxProm = (x - (icx - 2)) / 6.5;
      const dzProm = (z - (icz + 4)) / 6.5;
      const inPromontory = dxProm * dxProm + dzProm * dzProm <= 1.0;
      if (inPond && !inPromontory) {
        grid.set(x, skirtV + 1, z, 0);
        grid.set(x, skirtV, z, pondWater);
      }
    }
  }
  // Sculpted shoreline garden boulders edging the promontory & pond bank
  for (const [bx, bz, bh] of [
    [icx - 7, icz + 5, 2],
    [icx + 3, icz + 6, 2],
    [icx - 18, icz + 23, 2],
    [icx + 18, icz + 21, 2],
    [icx + 25, icz + 11, 2],
  ] as const) {
    grid.fillBox(bx - 1, skirtV + 1, bz - 1, bx + 1, skirtV + bh, bz + 1, stoneDark);
  }
  // Gravel stroll path curving between the pond and Ishikawa-mon Gate
  grid.fillBox(4, skirtV + 1, icz - 8, nx - 5, skirtV + 1, icz - 4, gravel);
  grid.fillBox(icx - 5, skirtV + 1, icz - 14, icx + 5, skirtV + 1, icz - 3, gravel);

  // 2. Unmistakable Two-Legged `Kotojitoro` Stone Lantern arching over the pond edge
  const kx = icx - 1;
  const kz = icz + 9;
  const ky = skirtV + 1;
  // Two splayed curved legs (one on promontory shore, one stepping down into Kasumigaike Pond!)
  drawStrut(grid, kx - 2, ky, kz - 1, kx - 1, ky + 3, kz, 0, stoneLight);
  drawStrut(grid, kx + 2, ky - 1, kz + 1, kx + 1, ky + 3, kz, 0, stoneLight);
  grid.fillBox(kx - 1, ky + 3, kz - 1, kx + 1, ky + 3, kz + 1, stoneLight); // platform
  // Glowing lantern firebox (`hibukuro`)
  grid.fillBox(kx - 1, ky + 4, kz - 1, kx + 1, ky + 5, kz + 1, lanternWarm);
  grid.set(kx - 1, ky + 4, kz - 1, stoneDark);
  grid.set(kx + 1, ky + 4, kz + 1, stoneDark);
  // Sweeping hexagonal stone umbrella cap (`kasa`) & jewel finial
  grid.fillBox(kx - 2, ky + 6, kz - 2, kx + 2, ky + 6, kz + 2, stoneLight);
  grid.fillBox(kx - 1, ky + 7, kz - 1, kx + 1, ky + 7, kz + 1, stoneLight);
  grid.set(kx, ky + 8, kz, stoneDark);

  // 3. Uchihashi-tei Tea Pavilion on Stone Stilts over Kasumigaike Pond (`-X` pond shore)
  const tx = icx - 20;
  const tz = icz + 12;
  const deckY = skirtV + 3;
  // Stone pillar piers rising directly out of the pond water
  for (const dx of [-5, 0, 5]) {
    for (const dz of [-4, 4]) {
      grid.fillBox(tx + dx, skirtV, tz + dz, tx + dx, deckY - 1, tz + dz, stoneDark);
    }
  }
  // Dark cedar tea deck (`engawa`), warm glowing shoji tea room & sweeping hip-and-gable roof
  grid.fillBox(tx - 6, deckY, tz - 5, tx + 6, deckY, tz + 5, woodDark);
  grid.fillBox(tx - 5, deckY + 1, tz - 4, tx + 5, deckY + 5, tz + 4, woodAged);
  grid.fillBox(tx - 4, deckY + 2, tz - 4, tx + 4, deckY + 4, tz + 4, shojiWarm);
  // Dark timber corner columns & central mullions breaking the glowing shoji into refined bays
  for (const dx of [-5, -2, 2, 5]) {
    grid.fillBox(tx + dx, deckY + 1, tz + 4, tx + dx, deckY + 5, tz + 4, woodDark);
    grid.fillBox(tx + dx, deckY + 1, tz - 4, tx + dx, deckY + 5, tz - 4, woodDark);
  }
  for (const dz of [-4, 0, 4]) {
    grid.fillBox(tx + 5, deckY + 1, tz + dz, tx + 5, deckY + 5, tz + dz, woodDark);
    grid.fillBox(tx - 5, deckY + 1, tz + dz, tx - 5, deckY + 5, tz + dz, woodDark);
  }
  fillSteppedJapaneseRoof(grid, tx + 0.5, tz + 0.5, deckY + 6, 8.2, 6.8, 4, teaRoof, woodDark, {
    ridgeLenRatio: 0.48,
    cornerFlare: 1,
  });

  // 4. Arched Garden Bridge spanning the eastern neck of the pond
  const bx0 = icx + 5;
  const bx1 = icx + 17;
  const bzc = icz + 13;
  for (let x = bx0; x <= bx1; x++) {
    const u = (x - bx0) / Math.max(1, bx1 - bx0);
    const by = skirtV + 1 + Math.round(Math.sin(u * Math.PI) * 2.6);
    grid.fillBox(x, by, bzc - 2, x, by, bzc + 2, stoneLight);
    grid.set(x, by + 1, bzc - 2, woodDark);
    grid.set(x, by + 1, bzc + 2, woodDark);
  }

  // 5. Sculpted Japanese Black Pines Crowned with Conical Golden-Straw `Yukitsuri` Snow Ropes!
  const plantYukitsuriPine = (px: number, pz: number, poleH: number, canopyR: number) => {
    const by = skirtV + 2;
    // Leaning gnarled trunk + warm garden uplight at base
    drawStrut(grid, px, by, pz, px + 1, by + 6, pz + 1, 0, bark);
    grid.set(px - 2, by, pz + 1, lanternWarm);
    // Layered evergreen pine boughs (non-green-dominant so pines stay evergreen!)
    for (const [ox, oy, oz, rx, ry, rz] of [
      [0, 6, 0, canopyR * 0.82, 2.0, canopyR * 0.82],
      [-3, 5, 2, canopyR * 0.55, 1.6, canopyR * 0.55],
      [3, 5, -1, canopyR * 0.55, 1.6, canopyR * 0.55],
      [1, 8, 1, canopyR * 0.52, 1.6, canopyR * 0.52],
    ] as const) {
      grid.fillEllipsoid(px + ox + 0.5, by + oy, pz + oz + 0.5, rx, ry, rz, (_x, y, _z, d2) =>
        y > by + oy + 0.5 ? pineLight : d2 > 0.65 ? pineDark : pineMid,
      );
    }
    // Central tall bamboo pole (`shinbashira`) & conical golden-straw `yukitsuri` ropes radiating to branch tips!
    const poleTop = by + poleH;
    grid.fillBox(px, by + 1, pz, px, poleTop, pz, bamboo);
    grid.fillBox(px - 1, poleTop - 1, pz - 1, px + 1, poleTop, pz + 1, yukitsuri); // straw cap (`warabocchi`)
    const numRopes = 8;
    for (let i = 0; i < numRopes; i++) {
      const ang = (i / numRopes) * Math.PI * 2;
      const ex = Math.round(px + Math.cos(ang) * (canopyR + 1.5));
      const ez = Math.round(pz + Math.sin(ang) * (canopyR + 1.5));
      drawStrut(grid, px, poleTop - 1, pz, ex, by + 5, ez, 0, yukitsuri);
    }
  };
  plantYukitsuriPine(icx + 21, icz + 21, 17, 6.2);
  plantYukitsuriPine(icx - 14, icz + 24, 15, 5.4);

  // 6. White Lead-Tiled `Ishikawa-mon` Castle Gate (16.0 m) rising on Battered Stone Walls (`-Z`)
  const gateZ = icz - 19;
  const wallTopY = toY(5.0);
  // Battered cream-grey Kanazawa stone citadel wall (`ishigaki`) with open central gateway passage
  for (let y = skirtV; y <= wallTopY; y++) {
    const t = (y - skirtV) / Math.max(1, wallTopY - skirtV);
    const inset = Math.round(t * 2.0);
    const sMat = y % 3 === 0 ? stoneDark : stoneLight;
    // Left & right monumental stone bastions flanking the open central portal
    grid.fillBox(4 + inset, y, gateZ - 8 + inset, icx - 6, y, gateZ + 8 - inset, sMat);
    grid.fillBox(icx + 6, y, gateZ - 8 + inset, nx - 5 - inset, y, gateZ + 8 - inset, sMat);
  }
  // Open timber-beamed gateway portal ceiling & flanking warm gate lanterns
  grid.fillBox(icx - 6, wallTopY - 1, gateZ - 6, icx + 6, wallTopY, gateZ + 6, woodDark);
  grid.fillBox(icx - 5, skirtV + 1, gateZ - 7, icx + 5, skirtV + 1, gateZ + 7, gravel);
  grid.set(icx - 6, skirtV + 3, gateZ + 8, lanternWarm);
  grid.set(icx + 6, skirtV + 3, gateZ + 8, lanternWarm);

  // Central Gatehouse Gallery (`Yaguramon`) bridging over the open portal
  const monY0 = wallTopY + 1;
  const monY1 = toY(9.4);
  grid.fillBox(icx - 17, monY0, gateZ - 5, icx + 17, monY1, gateZ + 5, plaster);
  // Iconic Kanazawa `namako-kabe` dark-tile lower wainscoting band
  grid.fillBox(icx - 17, monY0, gateZ - 5, icx + 17, monY0 + 2, gateZ + 5, woodDark);
  for (let dx = -15; dx <= 15; dx += 4) {
    grid.fillBox(icx + dx, monY0 + 4, gateZ + 5, icx + dx + 1, monY1 - 2, gateZ + 5, shojiWarm);
    grid.fillBox(icx + dx, monY0 + 4, gateZ - 5, icx + dx + 1, monY1 - 2, gateZ - 5, shojiWarm);
  }
  // Sweeping snowy-white lead-tiled roof (`namari-gawara`) over the gatehouse gallery
  fillSteppedJapaneseRoof(grid, icx + 0.5, gateZ + 0.5, monY1, 20.5, 7.8, 4, leadTile, leadRidge, {
    ridgeLenRatio: 0.72,
    cornerFlare: 1,
  });

  // Flanking East 2-Story `Tsuzuki-yagura` White Lead-Tiled Corner Turret rising to exact 16.0 m (`topV = 38`)
  const turX = icx + 22;
  const turZ = gateZ;
  grid.fillBox(turX - 7, monY0, turZ - 6, turX + 7, toY(9.6), turZ + 6, plaster);
  grid.fillBox(turX - 7, monY0, turZ - 6, turX + 7, monY0 + 2, turZ + 6, woodDark);
  for (let dx = -4; dx <= 4; dx += 4) {
    grid.fillBox(turX + dx, monY0 + 4, turZ + 6, turX + dx + 1, monY0 + 6, turZ + 6, shojiWarm);
  }
  fillSteppedJapaneseRoof(grid, turX + 0.5, turZ + 0.5, toY(9.2), 9.2, 8.2, 3, leadTile, leadRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.25,
  });
  // Upper turret story (10.5..13.0 m) + snowy lead-tile roof + white-metal shachihoko to exact topV (16.0 m)
  const turUp0 = toY(10.5);
  const turUp1 = toY(12.8);
  grid.fillBox(turX - 5, turUp0, turZ - 5, turX + 5, turUp1, turZ + 5, plaster);
  for (const dx of [-2, 2]) {
    grid.set(turX + dx, turUp0 + 2, turZ + 5, shojiWarm);
    grid.set(turX + dx, turUp0 + 2, turZ - 5, shojiWarm);
  }
  const turRoofL = 4;
  fillSteppedJapaneseRoof(grid, turX + 0.5, turZ + 0.5, turUp1, 7.6, 6.8, turRoofL, leadTile, leadRidge, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  const turRidgeY = turUp1 + turRoofL;
  const turRidgeH = Math.max(3, Math.round(7.6 * 0.45));
  for (const side of [-1, 1]) {
    const sx = turX + side * turRidgeH;
    for (let y = turRidgeY + 1; y <= topV; y++) {
      grid.set(sx, y, turZ, y === topV ? lanternWarm : leadRidge);
    }
  }

  // 7. Green-Dominant Seasonal Maple / Sakura Trees in Kenrokuen (fxMode = 5)
  plantSeasonalTree(grid, icx - 29, skirtV + 2, icz - 3, 5, 4.4, 3.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, icx + 28, skirtV + 2, icz + 2, 5, 4.4, 3.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, icx - 29, skirtV + 2, icz + 22, 4, 3.8, 3.2, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 4. Hiroshima Atomic Bomb Dome & Motoyasu Riverbank (25 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

export function buildHiroshimaGenbakuDomeRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 8; // -4.00 m river embankment foundation skirt
  const nx = 73; // 36.5 m
  const nz = 61; // 30.5 m
  const topV = skirtV + Math.round(25 / s) - 1; // 50 * 0.5 = 25.00 m exact!
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const riverWater = pal.add({ rgb: COL.canalWater });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const plazaTile = pal.add({ rgb: VOXEL_PALETTE.sidewalkTile });
  const grass = pal.add({ rgb: COL.grassMuted });
  const brick = pal.add({ rgb: COL.brickTerracotta });
  const brickAged = pal.add({ rgb: COL.brickAged });
  const plaster = pal.add({ rgb: COL.domePlaster });
  const copperRib = pal.add({ rgb: COL.domeCopperRib });
  const steelDark = pal.add({ rgb: COL.domeSteelDark });
  const memorialGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.5 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.8 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const willowDark = pal.add({ rgb: COL.seasonLeafDark });
  const willowMid = pal.add({ rgb: COL.seasonLeafMid });
  const willowLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Motoyasu River, Stone Embankment Wall & Memorial Plaza (-4.0..+1.5 m)
  const plazaY = toY(1.5);
  const bankZ = icz + 16; // +Z is Motoyasu Riverfront
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  // Motoyasu River channel on +Z side
  grid.fillBox(0, skirtV, bankZ + 1, nx - 1, skirtV, nz - 1, riverWater);
  // Battered granite riverbank retaining wall & riverside promenade
  for (let y = skirtV; y <= plazaY; y++) {
    const inset = y >= plazaY - 1 ? 1 : 0;
    grid.fillBox(0, y, 0, nx - 1, y, bankZ - inset, y % 2 === 0 ? stoneLight : stoneDark);
  }
  grid.fillBox(0, plazaY, 0, nx - 1, plazaY, bankZ - 1, plazaTile);
  // Subtle green memorial lawn buffer around the ruin perimeter
  grid.fillBox(3, plazaY, 3, nx - 4, plazaY, bankZ - 7, grass);
  // Low stone riverbank parapet + quiet warm memorial park bollards
  grid.fillBox(0, plazaY + 1, bankZ - 2, nx - 1, plazaY + 1, bankZ - 2, stoneLight);
  for (let lx = 8; lx <= nx - 9; lx += 14) {
    grid.fillBox(lx, plazaY + 1, bankZ - 4, lx, plazaY + 2, bankZ - 4, stoneDark);
    grid.set(lx, plazaY + 3, bankZ - 4, lanternWarm);
  }

  // 2. Symmetrical 3-Story Neo-Baroque Weathered Brick & Pale-Plaster Ruin Facade (1.5..14.0 m)
  const bcz = icz - 4; // building center Z
  const wingHx = 24;
  const wingHz = 11;
  const story1Y = toY(5.5);
  const story2Y = toY(9.5);
  const story3Y = toY(13.5);

  // Ruin interior rubble mound floor (dignified low masonry foundation)
  grid.fillBox(icx - wingHx + 2, plazaY + 1, bcz - wingHz + 2, icx + wingHx - 2, plazaY + 2, bcz + wingHz - 2, brickAged);

  // Build authentic hollow 3-story Neo-Baroque wing walls with symmetrical arched windows & weathered ruin top edge
  const buildFacadeWall = (x0: number, z0: number, x1: number, z1: number, wallTopY: number) => {
    const alongX = Math.abs(x1 - x0) >= Math.abs(z1 - z0);
    for (let y = plazaY + 1; y <= wallTopY; y++) {
      // Horizontal classical plaster cornice & belt bands between stories
      const isBelt = y === plazaY + 1 || y === story1Y || y === story2Y || y === story3Y;
      for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) {
        for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) {
          const coord = alongX ? x - icx : z - bcz;
          // Dignified weathered masonry ruin skyline in 2-voxel stone blocks along outer wings
          const ruinDrop = Math.floor(hash2i(Math.floor(x / 2), Math.floor(z / 2)) * 3.5);
          if (y > wallTopY - ruinDrop && Math.abs(coord) > 10 && Math.abs(coord) < wingHx - 3) continue;

          // Symmetrical arched window bays on each story (leaving openings authentically hollow!)
          const inStory1 = y >= plazaY + 3 && y <= story1Y - 2;
          const inStory2 = y >= story1Y + 2 && y <= story2Y - 2;
          const inStory3 = y >= story2Y + 2 && y <= story3Y - 2;
          const isWinBand = inStory1 || inStory2 || inStory3;
          const bayMod = ((Math.abs(coord) % 6) + 6) % 6;
          const isArchTop = y === story1Y - 2 || y === story2Y - 2 || y === story3Y - 2;
          const isWindowOpen =
            isWinBand &&
            Math.abs(coord) > 3 &&
            Math.abs(coord) < (alongX ? wingHx - 2 : wingHz - 2) &&
            (isArchTop ? bayMod === 2 : bayMod >= 1 && bayMod <= 3);

          if (isWindowOpen) continue;

          const mat = isBelt
            ? plaster
            : bayMod === 0 || bayMod === 5
              ? plaster
              : y <= plazaY + 3 || y === story1Y - 1 || y === story2Y - 1
                ? brickAged
                : brick;
          grid.set(x, y, z, mat);
        }
      }
    }
  };

  // Front (+Z), rear (-Z), and side (-X, +X) 3-story Neo-Baroque walls (2 voxels thick for crisp window reveals)
  buildFacadeWall(icx - wingHx, bcz + wingHz - 1, icx + wingHx, bcz + wingHz, story3Y);
  buildFacadeWall(icx - wingHx, bcz - wingHz, icx + wingHx, bcz - wingHz + 1, story3Y - 2);
  buildFacadeWall(icx - wingHx, bcz - wingHz, icx - wingHx + 1, bcz + wingHz, story3Y - 1);
  buildFacadeWall(icx + wingHx - 1, bcz - wingHz, icx + wingHx, bcz + wingHz, story3Y - 1);

  // Projecting corner pavilions (`risalits`) framing the symmetrical Neo-Baroque riverside facade
  for (const sx of [-1, 1]) {
    const rx0 = sx < 0 ? icx - wingHx - 1 : icx + wingHx - 5;
    const rx1 = sx < 0 ? icx - wingHx + 5 : icx + wingHx + 1;
    buildFacadeWall(rx0, bcz + wingHz + 1, rx1, bcz + wingHz + 2, story3Y + 1);
    grid.fillBox(rx0, story3Y + 1, bcz + wingHz, rx1, story3Y + 2, bcz + wingHz + 2, plaster);
  }

  // Quiet warm memorial uplights nestled along the riverside base of the ruin
  for (const ux of [-18, -10, -4, 4, 10, 18]) {
    grid.set(icx + ux, plazaY + 1, bcz + wingHz + 3, memorialGlow);
  }

  // 3. Central Curved Elliptical Rotunda Drum (1.5..17.5 m)
  const rotRx = 11.2;
  const rotRz = 8.4;
  const drumTopY = toY(17.5);
  const rotCenterZ = bcz + 3;

  // Clear interior of central rotunda so arched gallery bays & dome ribs read cleanly against sky
  for (let y = plazaY + 3; y <= drumTopY; y++) {
    for (let z = Math.floor(rotCenterZ - rotRz) - 1; z <= Math.ceil(rotCenterZ + rotRz) + 1; z++) {
      for (let x = Math.floor(icx - rotRx) - 1; x <= Math.ceil(icx + rotRx) + 1; x++) {
        const dx = (x - icx) / rotRx;
        const dz = (z - rotCenterZ) / rotRz;
        const r = Math.hypot(dx, dz);
        if (r < 0.80) grid.set(x, y, z, 0);
      }
    }
  }

  for (let y = plazaY + 1; y <= drumTopY; y++) {
    const isCornice = y === plazaY + 1 || y === story1Y || y === story2Y || y === story3Y || y === drumTopY;
    const inDrumGallery = y > story3Y + 1 && y < drumTopY - 1;
    for (let z = Math.floor(rotCenterZ - rotRz) - 1; z <= Math.ceil(rotCenterZ + rotRz) + 1; z++) {
      for (let x = Math.floor(icx - rotRx) - 1; x <= Math.ceil(icx + rotRx) + 1; x++) {
        const dx = (x - icx) / rotRx;
        const dz = (z - rotCenterZ) / rotRz;
        const r = Math.hypot(dx, dz);
        if (r < 0.82 || r > 1.03) continue;

        const ang = Math.atan2(dz, dx);
        const sector = ((ang / (Math.PI * 2) + 1) * 12) % 1;
        // Arched openings around the elliptical rotunda drum (12 classical bays)
        const inLowerWin =
          (y >= plazaY + 3 && y <= story1Y - 2) ||
          (y >= story1Y + 2 && y <= story2Y - 2) ||
          (y >= story2Y + 2 && y <= story3Y - 2);
        if ((inLowerWin || inDrumGallery) && sector > 0.24 && sector < 0.76) continue;

        const mat = isCornice ? plaster : sector <= 0.16 || sector >= 0.84 ? plaster : brick;
        grid.set(x, y, z, mat);
      }
    }
  }
  // Subtle warm uplight ring inside the rotunda cornice illuminating the exposed dome ribs at night
  for (let i = 0; i < 12; i++) {
    const ang = (i / 12) * Math.PI * 2;
    const lx = Math.round(icx + Math.cos(ang) * (rotRx - 1.5));
    const lz = Math.round(rotCenterZ + Math.sin(ang) * (rotRz - 1.5));
    grid.set(lx, drumTopY, lz, memorialGlow);
  }

  // 4. Unmistakable Exposed Elliptical Copper-Verdigris Ribbed Steel Dome Skeleton (17.5..25.0 m)
  const domeBaseY = drumTopY + 1;
  const domeCrownY = topV - 2;
  const domeH = domeCrownY - domeBaseY;
  const numRibs = 8;

  // 8 crisp radial meridional steel/verdigris ribs (cardinal + 45-deg axes) converging on crown oculus
  for (let i = 0; i < numRibs; i++) {
    const ang = (i / numRibs) * Math.PI * 2;
    const steps = 14;
    for (let st = 0; st < steps; st++) {
      const phi0 = (st / steps) * (Math.PI * 0.46);
      const phi1 = ((st + 1) / steps) * (Math.PI * 0.46);
      const r0 = Math.cos(phi0);
      const r1 = Math.cos(phi1);
      const x0 = icx + Math.cos(ang) * rotRx * 0.94 * r0;
      const z0 = rotCenterZ + Math.sin(ang) * rotRz * 0.94 * r0;
      const y0 = domeBaseY + Math.sin(phi0) * domeH;
      const x1 = icx + Math.cos(ang) * rotRx * 0.94 * r1;
      const z1 = rotCenterZ + Math.sin(ang) * rotRz * 0.94 * r1;
      const y1 = domeBaseY + Math.sin(phi1) * domeH;
      drawStrut(grid, x0, y0, z0, x1, y1, z1, 0, i % 2 === 0 ? copperRib : steelDark);
    }
  }

  // 3 horizontal elliptical purlin rings tying the exposed dome ribs together
  for (const frac of [0.28, 0.60, 0.90]) {
    const phi = frac * (Math.PI * 0.46);
    const ry = Math.round(domeBaseY + Math.sin(phi) * domeH);
    const radScale = Math.cos(phi) * 0.94;
    const ringPts = 40;
    for (let p = 0; p < ringPts; p++) {
      const a = (p / ringPts) * Math.PI * 2;
      const rx = Math.round(icx + Math.cos(a) * rotRx * radScale);
      const rz = Math.round(rotCenterZ + Math.sin(a) * rotRz * radScale);
      grid.set(rx, ry, rz, frac > 0.7 ? copperRib : steelDark);
    }
  }
  // Open elliptical lantern cupola skeleton crowning the dome apex at topV = 57 (25.0 m exact)
  for (const [ox, oz] of [
    [-2, 0],
    [2, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    grid.fillBox(icx + ox, domeCrownY, rotCenterZ + oz, icx + ox, topV - 1, rotCenterZ + oz, copperRib);
  }
  grid.fillBox(icx - 2, topV - 1, rotCenterZ - 1, icx + 2, topV - 1, rotCenterZ + 1, copperRib);
  grid.set(icx, topV, rotCenterZ, copperRib);

  // Small weathered copper-verdigris cladding remnant along the lower northeast dome rim (authentic detail)
  for (let y = domeBaseY; y <= domeBaseY + 3; y++) {
    const phi = ((y - domeBaseY) / Math.max(1, domeH)) * (Math.PI * 0.46);
    const rs = Math.cos(phi) * 0.94;
    for (let deg = -55; deg <= -15; deg += 4) {
      const a = (deg * Math.PI) / 180;
      grid.set(Math.round(icx + Math.cos(a) * rotRx * rs), y, Math.round(rotCenterZ + Math.sin(a) * rotRz * rs), copperRib);
    }
  }

  // 5. Green-Dominant Weeping Willows (`Yanagi`) along the Motoyasu Riverbank (fxMode = 5)
  const plantWeepingWillow = (wx: number, wz: number) => {
    const by = plazaY + 1;
    // Slightly curved trunk leaning gently toward the Motoyasu River
    drawStrut(grid, wx, by, wz, wx, by + 5, wz + 1, 0, bark);
    const cy = by + 7;
    grid.fillEllipsoid(wx + 0.5, cy, wz + 1.5, 4.2, 2.8, 4.0, (_x, y, _z, d2) =>
      y > cy + 0.6 ? willowLight : d2 > 0.72 && y < cy - 0.5 ? willowDark : willowMid,
    );
    // Cascading weeping willow curtains draping gracefully toward the water
    for (const [dx, dz, len] of [
      [-3, 0, 5],
      [-1, 2, 6],
      [1, 2, 6],
      [3, 0, 5],
      [0, -2, 4],
    ] as const) {
      grid.fillBox(wx + dx, cy - len, wz + 1 + dz, wx + dx, cy - 1, wz + 1 + dz, willowMid);
    }
  };
  plantWeepingWillow(11, bankZ - 5);
  plantWeepingWillow(nx - 12, bankZ - 5);
  plantWeepingWillow(nx - 24, bankZ - 5);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 5. Miyajima Five-Story Pagoda (Gojunoto) & Senjokaku Hall (28 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

export function buildMiyajimaPagodaRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 8; // -4.00 m hillside retaining skirt
  const nx = 79; // 39.5 m
  const nz = 53; // 26.5 m
  const bodyTopV = skirtV + Math.round(22.5 / s); // 22.5 m body top; half-pitch sorin reaches 28.0 m exact!
  const ny = bodyTopV + 4;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const gravel = pal.add({ rgb: VOXEL_PALETTE.riverGravel });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const barkRoof = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const barkRidge = pal.add({ rgb: [0.135, 0.102, 0.075] });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const bronze = pal.add({ rgb: COL.sorinBronze });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.55 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.0 });
  const hallWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Hillside Stone Retaining Terrace & Approach Steps (-4.0..+3.5 m)
  const terrTop = toY(3.5);
  for (let y = 0; y <= terrTop; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, terrTop - skirtV);
    const inset = Math.round(t * 2.0);
    grid.fillBox(2 + inset, y, 3 + inset, nx - 3 - inset, y, nz - 4 - inset, y % 2 === 0 ? stoneLight : stoneDark);
  }
  grid.fillBox(5, terrTop, 6, nx - 6, terrTop, nz - 7, gravel);
  // Stone staircase descending the hillside on +Z front
  for (let step = 0; step < 7; step++) {
    const sz = nz - 5 + Math.min(3, Math.floor((6 - step) / 2));
    grid.fillBox(icx - 5, skirtV, sz - 2, icx + 5, skirtV + step, sz, stoneLight);
  }
  // Warm temple stone lanterns (`ishidoro`) along the hilltop balustrade
  for (const [lx, lz] of [
    [icx - 24, nz - 8],
    [icx - 8, nz - 8],
    [icx + 8, nz - 8],
    [icx + 26, nz - 8],
  ] as const) {
    grid.fillBox(lx, terrTop + 1, lz, lx, terrTop + 3, lz, stoneDark);
    grid.set(lx, terrTop + 4, lz, lanternWarm);
    grid.fillBox(lx - 1, terrTop + 5, lz - 1, lx + 1, terrTop + 5, lz + 1, stoneLight);
  }

  // 2. Towering Vermilion Five-Story Pagoda (`Gojunoto`, West Side, 3.5..28.0 m)
  const px = icx - 16;
  const pz = icz - 1;
  // Stone podium (`kidan`)
  grid.fillBox(px - 8, terrTop + 1, pz - 8, px + 8, terrTop + 2, pz + 8, stoneLight);

  const stories = [
    { y0: 4.5, y1: 7.4, h: 6, eave: 11.2, roofL: 3, lit: true },
    { y0: 8.2, y1: 10.6, h: 5, eave: 10.0, roofL: 3, lit: false },
    { y0: 11.4, y1: 13.8, h: 5, eave: 9.0, roofL: 3, lit: false },
    { y0: 14.6, y1: 17.0, h: 4, eave: 8.0, roofL: 3, lit: false },
    { y0: 17.8, y1: 20.2, h: 4, eave: 7.2, roofL: 5, lit: true },
  ] as const;

  for (let si = 0; si < stories.length; si++) {
    const st = stories[si];
    const vy0 = toY(st.y0);
    const vy1 = toY(st.y1);
    const h = st.h;

    // Vermilion structural frame + white plaster upper panels
    grid.fillBox(px - h, vy0, pz - h, px + h, vy1, pz + h, vermilion);
    grid.fillBox(px - h, vy0 + 1, pz - h, px + h, vy1 - 1, pz + h, plaster);
    for (const sx of [-h, h]) {
      for (const sz of [-h, h]) {
        grid.fillBox(px + sx, vy0, pz + sz, px + sx, vy1, pz + sz, vermilion);
      }
    }
    // Central sanctuary lattice doors (warm lit on ground & top stories)
    const doorMat = st.lit ? lanternWarm : woodDark;
    grid.fillBox(px - 1, vy0 + 1, pz + h, px + 1, vy1 - 1, pz + h, doorMat);
    grid.fillBox(px - 1, vy0 + 1, pz - h, px + 1, vy1 - 1, pz - h, doorMat);
    grid.fillBox(px - h, vy0 + 1, pz - 1, px - h, vy1 - 1, pz + 1, si === 0 ? lanternWarm : woodDark);
    grid.fillBox(px + h, vy0 + 1, pz - 1, px + h, vy1 - 1, pz + 1, si === 0 ? lanternWarm : woodDark);

    // Vermilion wrap-around balconies (`kōran`) on upper stories
    if (si > 0) {
      const b = h + 2;
      grid.fillBox(px - b, vy0, pz - b, px + b, vy0, pz + b, vermilion);
      for (const dx of [-b, b]) {
        for (const dz of [-b, b]) {
          grid.set(px + dx, vy0 + 1, pz + dz, vermilion);
        }
      }
    }

    // Sweeping dark cypress-bark (`hiwadabuki`) roofs with upturned corner eaves
    const isTop = si === stories.length - 1;
    fillSteppedJapaneseRoof(grid, px + 0.5, pz + 0.5, vy1, st.eave, st.eave, st.roofL, barkRoof, barkRidge, {
      skipRidge: !isTop,
      ridgeLenRatio: 0.14,
      cornerFlare: 1,
      shrinkEnd: isTop ? 0.86 : 0.34,
    });

    // Corner bronze wind-bells (`futaku`) & projecting vermilion bracket clusters
    const edge = Math.round(st.eave);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        grid.set(px + sx * edge, vy1 - 1, pz + sz * edge, bronze);
        grid.set(px + sx * edge, vy1 - 2, pz + sz * edge, goldGlow);
      }
    }
  }

  // Half-pitch (0.25 m) Bronze 9-Ring `Sorin` Finial rising from 22.5 m to exact 28.0 m (22 sub-voxels!)
  const spire = new DenseVoxelGrid(5, 22, 5);
  spire.fillBox(0, 0, 0, 4, 1, 4, bronze); // square roban base & fukubachi bowl
  spire.fillBox(2, 2, 2, 2, 21, 2, bronze); // central shaft
  for (let i = 0; i < 9; i++) {
    const y = 2 + 2 * i;
    const r = i < 3 ? 2 : 1;
    spire.fillBox(2 - r, y, 2 - r, 2 + r, y, 2 + r, i % 3 === 2 ? goldGlow : bronze);
  }
  // Lacy flame ornament (`suien`) & crowning `hoju` jewel
  spire.set(1, 20, 2, goldGlow);
  spire.set(3, 20, 2, goldGlow);
  spire.set(2, 21, 2, goldGlow);

  // 3. Adjacent Open-Pillared Timber `Senjokaku` Hall (East Side, 3.5..15.5 m)
  const sx = icx + 15;
  const sz = icz;
  const hallFloorY = terrTop + 3;
  const hallEaveY = toY(10.0);
  // Massive stone piers & timber under-deck stilts
  for (let dx = -12; dx <= 12; dx += 6) {
    for (let dz = -8; dz <= 8; dz += 8) {
      grid.fillBox(sx + dx, terrTop + 1, sz + dz, sx + dx, hallFloorY - 1, sz + dz, stoneDark);
    }
  }
  // Open timber floor deck + warm interior wood-plank pavilion glow
  grid.fillBox(sx - 13, hallFloorY, sz - 9, sx + 13, hallFloorY, sz + 9, woodCedar);
  // Open-air colonnade of heavy aged-cedar pillars (genuinely open bays between columns!)
  for (let dx = -12; dx <= 12; dx += 6) {
    for (const dz of [-8, 8]) {
      grid.fillBox(sx + dx, hallFloorY + 1, sz + dz, sx + dx, hallEaveY, sz + dz, woodAged);
    }
  }
  for (const dx of [-12, 12]) {
    grid.fillBox(sx + dx, hallFloorY + 1, sz, sx + dx, hallEaveY, sz, woodAged);
  }
  // Inner sanctuary shrine altar & warm glowing hanging hall lanterns visible through open colonnade
  grid.fillBox(sx - 4, hallFloorY + 1, sz - 3, sx + 4, hallEaveY - 2, sz + 3, woodDark);
  grid.fillBox(sx - 3, hallFloorY + 2, sz + 3, sx + 3, hallEaveY - 3, sz + 3, hallWarm);
  for (const dx of [-9, -3, 3, 9]) {
    grid.set(sx + dx, hallEaveY - 1, sz + 7, lanternWarm);
    grid.set(sx + dx, hallEaveY - 1, sz - 7, lanternWarm);
  }
  // Massive tie-beam lintel & grand sweeping dark-tile `irimoya` roof over Senjokaku
  grid.fillBox(sx - 13, hallEaveY, sz - 9, sx + 13, hallEaveY, sz + 9, woodDark);
  fillSteppedJapaneseRoof(grid, sx + 0.5, sz + 0.5, hallEaveY + 1, 16.5, 12.2, 8, tileBase, tileHigh, {
    ridgeLenRatio: 0.54,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  // Crisp white gable triangle infill on both ends of the grand Senjokaku roof
  for (const side of [-1, 1]) {
    const gx = sx + side * 10;
    for (let dy = 0; dy <= 3; dy++) {
      const span = 4 - dy;
      grid.fillBox(gx, hallEaveY + 4 + dy, sz - span, gx, hallEaveY + 4 + dy, sz + span, plaster);
    }
  }

  // 4. Green-Dominant Miyajima Maple & Cherry Trees (`fxMode = 5`)
  plantSeasonalTree(grid, icx - 31, terrTop + 1, icz + 12, 5, 4.4, 3.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, icx - 30, terrTop + 1, icz - 14, 5, 4.2, 3.4, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, icx + 31, terrTop + 1, icz + 14, 5, 4.4, 3.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, icx + 30, terrTop + 1, icz - 14, 4, 3.8, 3.2, bark, leafDark, leafMid, leafLight);

  const spireOriginX = (px - cx + 0.5) * s - 2.5 * (s / 2);
  const spireOriginZ = (pz - cz + 0.5) * s - 2.5 * (s / 2);
  return mergeRawVoxelMeshes([
    meshVoxelGrid(grid, pal, {
      voxelSize: s,
      origin: [-cx * s, -skirtV * s, -cz * s],
      emitBottomAtZero: false,
      greedy: true,
    }),
    meshVoxelGrid(spire, pal, {
      voxelSize: s / 2,
      origin: [spireOriginX, 22.5, spireOriginZ],
      emitBottomAtZero: false,
      greedy: true,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// 6. Dogo Onsen Honkan & Matsuyama Castle Accent (24 m, voxelSize = 0.55 m)
// ---------------------------------------------------------------------------

export function buildMatsuyamaDogoRaw(): RawVoxelMesh {
  const s = 0.55;
  const skirtV = 7; // -3.85 m stone plaza skirt
  const nx = 67; // 36.85 m
  const nz = 59; // 32.45 m
  const topV = skirtV + Math.round(24 / s) - 1; // 44 * 0.55 = 24.20 m (+0.8%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const cobble = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const norenIndigo = pal.add({ rgb: VOXEL_PALETTE.norenIndigo });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const verdigris = pal.add({ rgb: COL.verdigrisCopper });
  const verdigrisLight = pal.add({ rgb: COL.verdigrisLight });
  const shojiWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.75 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.1 });
  const shinrokakuRed = pal.add({ rgb: COL.shinrokakuRed, emit: 2.2 });
  const shirasagiWhite = pal.add({ rgb: COL.shirasagiWhite, emit: 1.35 });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.65 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Cobblestone Onsen Forecourt & Rear Castle-Town Stone Embankment (-3.85..+1.1 m)
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, cobble);
  // Subtle stone plaza border & entrance steps
  grid.fillBox(4, skirtV + 1, 6, nx - 5, skirtV + 1, nz - 11, stoneLight);
  grid.fillBox(icx - 7, skirtV + 1, nz - 10, icx + 7, skirtV + 1, nz - 6, stoneLight);

  // Matsuyama Castle stone bastion & white parapet accent along the rear-east edge
  grid.fillBox(nx - 16, skirtV + 1, 3, nx - 3, toY(4.4), 17, stoneDark);
  grid.fillBox(nx - 15, toY(4.4), 4, nx - 4, toY(4.4), 16, stoneLight);
  grid.fillBox(nx - 14, toY(4.4) + 1, 5, nx - 5, toY(7.7), 15, plaster);
  grid.fillBox(nx - 14, toY(4.4) + 1, 5, nx - 5, toY(5.2), 15, woodDark);
  grid.fillBox(nx - 11, toY(6.0), 15, nx - 8, toY(6.6), 15, shojiWarm);
  fillSteppedJapaneseRoof(grid, nx - 9.5, 10.5, toY(7.7), 6.8, 6.8, 3, tileBase, tileHigh, {
    ridgeLenRatio: 0.42,
    cornerFlare: 1,
  });

  // 2. Historic 3-Story Meiji-Era Dark-Timber Bathhouse (`Honkan`, 1.1..14.0 m)
  const hx = icx - 3;
  const hz = icz + 2;

  // Story 1 (1.1..5.2 m): dark Meiji cedar timber facade, shoji bathhouse windows & Yushinden entrance
  const y1a = skirtV + 2;
  const y1b = toY(5.2);
  const w1x = 20;
  const w1z = 13;
  grid.fillBox(hx - w1x, y1a, hz - w1z, hx + w1x, y1b, hz + w1z, woodAged);
  grid.fillBox(hx - w1x, y1a, hz - w1z, hx + w1x, y1a, hz + w1z, stoneDark);
  // Warm glowing shoji lattice windows across all 4 walls
  for (let dx = -w1x + 3; dx <= w1x - 3; dx += 4) {
    if (Math.abs(dx) <= 4) continue; // preserve main entrance bay on +Z
    grid.fillBox(hx + dx, y1a + 2, hz + w1z, hx + dx + 2, y1b - 1, hz + w1z, shojiWarm);
    grid.fillBox(hx + dx, y1a + 2, hz - w1z, hx + dx + 2, y1b - 1, hz - w1z, shojiWarm);
  }
  for (let dz = -w1z + 3; dz <= w1z - 3; dz += 4) {
    grid.fillBox(hx - w1x, y1a + 2, hz + dz, hx - w1x, y1b - 1, hz + dz + 2, shojiWarm);
    grid.fillBox(hx + w1x, y1a + 2, hz + dz, hx + w1x, y1b - 1, hz + dz + 2, shojiWarm);
  }
  // Grand central entrance doorway with indigo noren curtain & glowing interior lobby
  grid.fillBox(hx - 4, y1a + 1, hz + w1z, hx + 4, y1b - 1, hz + w1z, shojiWarm);
  grid.fillBox(hx - 3, y1b - 2, hz + w1z, hx + 3, y1b - 1, hz + w1z, norenIndigo);

  // Projecting curved `Karahafu` Entrance Porch (`Yushinden` porch on +Z)
  const pZ0 = hz + w1z + 1;
  const pZ1 = hz + w1z + 5;
  grid.fillBox(hx - 6, y1a, pZ1, hx - 6, y1b, pZ1, woodDark);
  grid.fillBox(hx + 6, y1a, pZ1, hx + 6, y1b, pZ1, woodDark);
  grid.fillBox(hx - 7, y1b, pZ0, hx + 7, y1b, pZ1 + 1, tileBase);
  grid.fillBox(hx - 5, y1b + 1, pZ0, hx + 5, y1b + 1, pZ1, plaster);
  grid.fillBox(hx - 3, y1b + 2, pZ0, hx + 3, y1b + 2, pZ1, plaster);
  grid.fillBox(hx - 5, y1b + 2, pZ1, hx - 4, y1b + 2, pZ1, tileHigh);
  grid.fillBox(hx + 4, y1b + 2, pZ1, hx + 5, y1b + 2, pZ1, tileHigh);
  grid.fillBox(hx - 3, y1b + 3, pZ0, hx + 3, y1b + 3, pZ1, tileHigh);
  // Glowing warm entrance lanterns flanking the Karahafu porch
  grid.fillBox(hx - 7, y1a + 2, pZ1 + 1, hx - 7, y1a + 3, pZ1 + 1, lanternWarm);
  grid.fillBox(hx + 7, y1a + 2, pZ1 + 1, hx + 7, y1a + 3, pZ1 + 1, lanternWarm);

  // Sweeping first-floor eave roof wrapping the bathhouse
  fillSteppedJapaneseRoof(grid, hx + 0.5, hz + 0.5, y1b, w1x + 2.4, w1z + 2.2, 2, tileBase, tileHigh, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.16,
  });

  // Asymmetric West Imperial Bath Wing (`Yushinden` annex on `-X`) with curved Karahafu entry roof
  const annexX = hx - w1x - 4;
  const annexZ = hz - 3;
  grid.fillBox(annexX - 5, y1a, annexZ - 8, annexX + 4, y1b + 3, annexZ + 8, woodAged);
  grid.fillBox(annexX - 5, y1a, annexZ - 8, annexX + 4, y1a, annexZ + 8, stoneDark);
  grid.fillBox(annexX - 5, y1b + 1, annexZ - 8, annexX + 4, y1b + 3, annexZ + 8, plaster);
  for (let dz = -5; dz <= 5; dz += 3) {
    grid.fillBox(annexX - 5, y1a + 2, annexZ + dz, annexX - 5, y1b - 1, annexZ + dz + 1, shojiWarm);
  }
  grid.fillBox(annexX - 3, y1a + 2, annexZ + 8, annexX + 1, y1b - 1, annexZ + 8, shojiWarm);
  fillSteppedJapaneseRoof(grid, annexX, annexZ + 0.5, y1b + 3, 6.8, 10.2, 4, tileBase, tileHigh, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.55,
    cornerFlare: 1,
  });
  fillDormerGable(grid, annexX - 5, annexZ, y1b + 4, 3, 2, 'x', -1, plaster, tileHigh, goldGlow);

  // Story 2 (5.8..9.6 m): timber balcony galleries + glowing continuous shoji ribbon
  const y2a = toY(5.8);
  const y2b = toY(9.6);
  const w2x = 17;
  const w2z = 11;
  grid.fillBox(hx - w2x, y2a, hz - w2z, hx + w2x, y2b, hz + w2z, woodDark);
  // Crisp white plaster spandrel + glowing golden Meiji shoji bands
  grid.fillBox(hx - w2x, y2a + 1, hz - w2z, hx + w2x, y2b - 2, hz + w2z, shojiWarm);
  grid.fillBox(hx - w2x, y2b - 1, hz - w2z, hx + w2x, y2b, hz + w2z, plaster);
  // Vertical cedar mullions every 3 voxels for authentic Japanese bathhouse rhythm
  for (let dx = -w2x; dx <= w2x; dx += 3) {
    grid.fillBox(hx + dx, y2a, hz + w2z, hx + dx, y2b, hz + w2z, woodDark);
    grid.fillBox(hx + dx, y2a, hz - w2z, hx + dx, y2b, hz - w2z, woodDark);
  }
  for (let dz = -w2z; dz <= w2z; dz += 3) {
    grid.fillBox(hx - w2x, y2a, hz + dz, hx - w2x, y2b, hz + dz, woodDark);
    grid.fillBox(hx + w2x, y2a, hz + dz, hx + w2x, y2b, hz + dz, woodDark);
  }
  // Projecting dark-cedar balcony railing (`kōran`) along +Z front
  grid.fillBox(hx - w2x - 1, y2a, hz + w2z + 1, hx + w2x + 1, y2a + 1, hz + w2z + 1, woodCedar);
  fillSteppedJapaneseRoof(grid, hx + 0.5, hz + 0.5, y2b, w2x + 2.8, w2z + 2.5, 2, tileBase, tileHigh, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.2,
  });

  // Story 3 (10.2..13.8 m): upper bathhouse pavilion crowned with layered verdigris & charcoal roof
  const y3a = toY(10.2);
  const y3b = toY(13.8);
  const w3x = 13;
  const w3z = 9;
  grid.fillBox(hx - w3x, y3a, hz - w3z, hx + w3x, y3b, hz + w3z, plaster);
  grid.fillBox(hx - w3x, y3a, hz - w3z, hx + w3x, y3a, hz + w3z, woodDark);
  for (let dx = -w3x + 2; dx <= w3x - 2; dx += 3) {
    grid.fillBox(hx + dx, y3a + 1, hz + w3z, hx + dx + 1, y3b - 1, hz + w3z, shojiWarm);
    grid.fillBox(hx + dx, y3a + 1, hz - w3z, hx + dx + 1, y3b - 1, hz - w3z, shojiWarm);
  }
  for (let dz = -w3z + 2; dz <= w3z - 2; dz += 3) {
    grid.fillBox(hx - w3x, y3a + 1, hz + dz, hx - w3x, y3b - 1, hz + dz + 1, shojiWarm);
    grid.fillBox(hx + w3x, y3a + 1, hz + dz, hx + w3x, y3b - 1, hz + dz + 1, shojiWarm);
  }
  // Grand sweeping main Honkan roof with layered verdigris-copper & charcoal courses + triple dormers
  fillSteppedJapaneseRoof(grid, hx + 0.5, hz + 0.5, y3b, w3x + 3.2, w3z + 2.8, 5, verdigris, verdigrisLight, {
    ridgeLenRatio: 0.55,
    cornerFlare: 1,
    shrinkEnd: 0.72,
  });
  fillDormerGable(grid, hx, hz + w3z + 2, y3b + 1, 5, 2, 'z', 1, plaster, tileHigh, goldGlow);
  fillDormerGable(grid, hx, hz - w3z - 2, y3b + 1, 4, 2, 'z', -1, plaster, tileHigh);
  fillDormerGable(grid, hx + w3x + 2, hz, y3b + 1, 4, 2, 'x', 1, plaster, tileHigh, goldGlow);

  // 3. Unmistakable Rooftop Red-Stained-Glass `Shinrokaku` Drum Pavilion (15.8..21.5 m)
  const srBaseY = y3b + 4;
  const srWinY0 = srBaseY + 2;
  const srWinY1 = srWinY0 + 4;
  // White plaster & dark timber base drum
  grid.fillBox(hx - 6, srBaseY, hz - 5, hx + 6, srBaseY + 1, hz + 5, plaster);
  grid.fillBox(hx - 5, srWinY0 - 1, hz - 4, hx + 5, srWinY0 - 1, hz + 4, woodDark);
  // Iconic glowing ruby-red stained-glass `Giyaman` drum pavilion!
  grid.fillBox(hx - 5, srWinY0, hz - 4, hx + 5, srWinY1, hz + 4, shinrokakuRed);
  // Crisp white/dark Meiji corner pillars & center window mullions framing the glowing red glass
  for (const sx of [-5, -2, 2, 5]) {
    grid.fillBox(hx + sx, srWinY0, hz + 4, hx + sx, srWinY1, hz + 4, plaster);
    grid.fillBox(hx + sx, srWinY0, hz - 4, hx + sx, srWinY1, hz - 4, plaster);
  }
  for (const sz of [-4, 0, 4]) {
    grid.fillBox(hx - 5, srWinY0, hz + sz, hx - 5, srWinY1, hz + sz, plaster);
    grid.fillBox(hx + 5, srWinY0, hz + sz, hx + 5, srWinY1, hz + sz, plaster);
  }
  grid.fillBox(hx - 6, srWinY1 + 1, hz - 5, hx + 6, srWinY1 + 1, hz + 5, woodDark);

  // Curved Shinrokaku pavilion roof (verdigris-charcoal) crowning the red-glass drum
  const srRoofY = srWinY1 + 2;
  const srRoofL = Math.max(3, topV - srRoofY - 4);
  fillSteppedJapaneseRoof(grid, hx + 0.5, hz + 0.5, srRoofY, 7.8, 6.8, srRoofL, verdigris, verdigrisLight, {
    ridgeLenRatio: 0.2,
    cornerFlare: 1,
    shrinkEnd: 0.85,
  });

  // 4. Crowning White/Golden `Shirasagi` (White Egret) Finial reaching exact topV (24.2 m)
  const egretBaseY = Math.min(topV - 3, srRoofY + srRoofL + 1);
  grid.fillBox(hx - 1, egretBaseY, hz - 1, hx + 1, egretBaseY, hz + 1, goldGlow); // golden orb base
  // Sculpted white egret body, spread wings & upright neck reaching topV exact
  grid.fillBox(hx - 1, egretBaseY + 1, hz, hx + 1, Math.min(topV - 1, egretBaseY + 2), hz, shirasagiWhite);
  grid.fillBox(hx - 3, Math.min(topV - 1, egretBaseY + 2), hz, hx + 3, Math.min(topV - 1, egretBaseY + 2), hz, shirasagiWhite);
  for (let y = egretBaseY + 1; y <= topV; y++) {
    grid.set(hx, y, hz, shirasagiWhite);
  }
  grid.set(hx, topV, hz + 1, goldGlow); // golden beak facing front

  // 5. Courtyard Pines & Plaza Lantern Posts
  for (const [lx, lz] of [
    [hx - 20, nz - 7],
    [hx + 20, nz - 7],
    [hx - 12, nz - 5],
    [hx + 12, nz - 5],
  ] as const) {
    grid.fillBox(lx, skirtV + 1, lz, lx, skirtV + 3, lz, woodDark);
    grid.set(lx, skirtV + 4, lz, lanternWarm);
    grid.set(lx, skirtV + 5, lz, tileBase);
  }
  for (const [px, pz] of [
    [8, nz - 10],
    [nx - 9, nz - 10],
  ] as const) {
    grid.fillBox(px, skirtV + 1, pz, px, skirtV + 5, pz, bark);
    grid.fillEllipsoid(px + 0.5, skirtV + 6.5, pz + 0.5, 3.6, 2.4, 3.6, (_x, y) =>
      y > skirtV + 7 ? pineMid : pineDark,
    );
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 7. Mizuho PayPay Dome Fukuoka (68 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

export function buildFukuokaMomochiRaw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 2; // -4.00 m waterfront foundation skirt
  const nx = 77; // 154 m
  const nz = 77; // 154 m
  const topV = skirtV + Math.round(68 / s) - 1; // 34 * 2.0 = 68.00 m exact!
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteWhite = pal.add({ rgb: [0.58, 0.59, 0.60] });
  const concreteLight = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const titaniumBright = pal.add({ rgb: COL.titaniumBright });
  const titaniumLight = pal.add({ rgb: COL.titaniumLight });
  const titaniumMid = pal.add({ rgb: COL.titaniumMid });
  const titaniumDark = pal.add({ rgb: COL.titaniumDark });
  const cyanGlow = pal.add({ rgb: COL.domeCyanGlow, emit: 1.85 });
  const warmGlow = pal.add({ rgb: COL.domeWarmWhite, emit: 1.7 });
  const concourseWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.6 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  const deckTopY = toY(10.0); // y = 7
  const drumTopY = toY(26.0); // y = 15
  const domeApexY = topV - 2; // 64 m dome peak; mast & aviation beacon reach 68.0 m exact!

  // 1. Sweeping Circular White-Concrete Concourse Deck & Foundation Skirt (-4..10 m)
  const deckR = 33.2;
  for (let z = 1; z < nz - 1; z++) {
    const dz = z + 0.5 - cz;
    for (let x = 1; x < nx - 1; x++) {
      const dx = x + 0.5 - cx;
      const r = Math.hypot(dx, dz);
      if (r > deckR) continue;
      for (let y = 0; y < skirtV; y++) grid.set(x, y, z, concreteDark);
      for (let y = skirtV; y <= deckTopY; y++) {
        const isEdge = r > deckR - 1.4;
        const mat =
          y === deckTopY
            ? concreteLight
            : isEdge && y === deckTopY - 1
              ? concourseWarm // illuminated circular pedestrian concourse band
              : concreteMid;
        grid.set(x, y, z, mat);
      }
    }
  }

  // Grand radial approach stairways on 4 cardinal directions leading onto the concourse deck
  for (const [sx, sz] of [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ] as const) {
    for (let step = 0; step < 5; step++) {
      const sy = skirtV + step;
      const dist = Math.round(deckR) - step;
      if (sz !== 0) {
        grid.fillBox(icx - 5, skirtV, icz + sz * dist, icx + 5, sy, icz + sz * dist, concreteWhite);
      } else {
        grid.fillBox(icx + sx * dist, skirtV, icz - 5, icx + sx * dist, sy, icz + 5, concreteWhite);
      }
    }
  }

  // 2. Cylindrical White-Concrete Stadium Drum with 16 Radial Facade Buttresses & Cyan/Warm Rim (10..26 m)
  const drumR = 28.8;
  const buttressR = 30.8;
  const numButtresses = 16;

  for (let z = 3; z < nz - 3; z++) {
    const dz = z + 0.5 - cz;
    for (let x = 3; x < nx - 3; x++) {
      const dx = x + 0.5 - cx;
      const r = Math.hypot(dx, dz);
      if (r > buttressR) continue;

      const ang = Math.atan2(dz, dx);
      const bPhase = (((ang / (Math.PI * 2) + 1) * numButtresses) % 1);
      const isButtress = bPhase < 0.22 || bPhase > 0.78;
      if (r > drumR && !isButtress) continue;

      for (let y = deckTopY + 1; y <= drumTopY; y++) {
        let mat = concreteWhite;
        if (y === drumTopY) {
          mat = r > drumR - 1.5 ? cyanGlow : titaniumDark; // iconic cyan rim illumination
        } else if (y === drumTopY - 1) {
          mat = r > drumR - 1.5 ? warmGlow : concreteWhite; // warm-white rim collar
        } else if (r > drumR) {
          mat = concreteLight; // bold radial facade buttresses
        }
        grid.set(x, y, z, mat);
      }
    }
  }

  // 3. Iconic Ribbed Silver-Titanium 3-Panel Retractable Dome (26..64 m)
  // Smoothly sculpted in 6 clean architectural spherical tiers + 3-panel retractable overlap steps!
  const domeR = 28.6;
  const domeRise = domeApexY - drumTopY; // 18 voxels = 36 m rise

  for (let z = 5; z < nz - 5; z++) {
    const dz = z + 0.5 - cz;
    for (let x = 5; x < nx - 5; x++) {
      const dx = x + 0.5 - cx;
      const r = Math.hypot(dx, dz);
      if (r > domeR) continue;

      const nr = r / domeR;
      const capFrac = Math.sqrt(Math.max(0, 1 - nr * nr * 0.96));
      // 6 smooth sweeping circular dome tiers (3-voxel risers on flanks, fine apex) keep tris well below 13k
      const steppedH = Math.min(domeRise, Math.max(2, Math.round(capFrac * 6) * 3));

      // 3 unmistakable overlapping retractable titanium panels partitioned cleanly across the dome
      const ang = Math.atan2(dz, dx);
      let panelTier = 0; // 0: base fixed panel, 1: mid retractable panel, 2: upper crown retractable panel
      if (ang >= -Math.PI / 3 && ang < Math.PI / 3) {
        panelTier = 2;
      } else if (ang >= Math.PI / 3 || ang < -Math.PI * 0.85) {
        panelTier = 1;
      }
      const panelLift = nr > 0.20 && nr < 0.92 ? panelTier : 0;
      const topDomeY = Math.min(domeApexY, drumTopY + steppedH + panelLift);

      let roofMat = panelTier === 2 ? titaniumBright : panelTier === 1 ? titaniumLight : titaniumMid;
      if (nr < 0.19 && nr > 0.11) {
        roofMat = cyanGlow; // illuminated cyan crown apex ring
      }

      for (let y = drumTopY + 1; y <= topDomeY; y++) {
        // Dark titanium structural rib shadow along retractable tier risers
        const mat = y === topDomeY ? roofMat : y === topDomeY - 1 && panelTier > 0 ? titaniumDark : titaniumMid;
        grid.set(x, y, z, mat);
      }
    }
  }

  // 4. Rooftop Crown Mast & Always-Lit Red Aviation Warning Beacons reaching exact topV (68.0 m)
  grid.fillBox(icx - 1, domeApexY, icz - 1, icx + 1, domeApexY + 1, icz + 1, titaniumDark);
  grid.set(icx, topV, icz, beaconRed);
  for (const [bx, bz] of [
    [icx + 17, icz],
    [icx - 17, icz],
    [icx, icz + 17],
    [icx, icz - 17],
  ] as const) {
    grid.set(bx, drumTopY + 15, bz, beaconRed);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 8. Complete Shuri Castle Gusuku Ensemble (16 m, voxelSize = 0.6 m)
// ---------------------------------------------------------------------------

export function buildShuriCastleUpgradedRaw(): RawVoxelMesh {
  const s = 0.6;
  const skirtV = 6; // -3.60 m limestone hillside skirt
  const nx = 91; // 54.6 m
  const nz = 95; // 57.0 m
  const topV = skirtV + Math.round(16 / s) - 1; // 27 * 0.6 = 16.20 m (+1.25%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const limestone = pal.add({ rgb: COL.ryukyuLimestone });
  const limestoneShade = pal.add({ rgb: COL.ryukyuLimestoneShade });
  const unaRed = pal.add({ rgb: COL.unaStripeRed });
  const unaWhite = pal.add({ rgb: COL.unaStripeWhite });
  const vermilion = pal.add({ rgb: COL.ryukyuVermilion });
  const crimson = pal.add({ rgb: COL.ryukyuCrimson });
  const terracotta = pal.add({ rgb: COL.ryukyuTile });
  const mortar = pal.add({ rgb: COL.ryukyuMortar });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const slateTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.55 });
  const palaceGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.7 });
  const lanternGlow = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.0 });
  const palmTrunk = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const palmDark = pal.add({ rgb: COL.palmDark });
  const palmLight = pal.add({ rgb: COL.palmLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Sweeping Curved Ryukyu Cream-Limestone Gusuku Fortress Walls & Hilltop Platform (-3.6..+3.0 m)
  const platTop = toY(3.0); // y = 11
  const gusukuInside = (x: number, z: number, pad = 0): boolean => {
    const dx = x - icx;
    const dz = z - icz;
    // Rounded-corner sweeping Okinawan gusuku fortress silhouette with subtle organic curve
    const hx = 37 - pad + Math.sin(dz * 0.08) * 2.2;
    const hz = 39 - pad + Math.cos(dx * 0.07) * 1.8;
    const cornerR = 11;
    const ax = Math.max(0, Math.abs(dx) - (hx - cornerR));
    const az = Math.max(0, Math.abs(dz) - (hz - cornerR));
    return ax * ax + az * az <= cornerR * cornerR;
  };

  for (let y = 0; y <= platTop; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, platTop - skirtV);
    const pad = t * 2.2;
    const wallMat = y % 2 === 0 ? limestone : limestoneShade;
    for (let z = 2; z < nz - 2; z++) {
      for (let x = 2; x < nx - 2; x++) {
        if (gusukuInside(x, z, pad)) {
          grid.set(x, y, z, wallMat);
        }
      }
    }
  }
  // Curved outer limestone gusuku parapet rampart rising 2 voxels above courtyard perimeter
  for (let z = 3; z < nz - 3; z++) {
    for (let x = 3; x < nx - 3; x++) {
      const inOuter = gusukuInside(x, z, 2.2);
      const inInner = gusukuInside(x, z, 4.4);
      if (inOuter && !inInner && !(z > icz + 26 && Math.abs(x - icx) <= 8)) {
        grid.fillBox(x, platTop + 1, z, x, platTop + 2, z, limestone);
      }
    }
  }

  // 2. Iconic Red-and-White Striped `Una` Ceremonial Courtyard (御庭)
  const unaX0 = icx - 19;
  const unaX1 = icx + 19;
  const unaZ0 = icz - 7;
  const unaZ1 = icz + 23;
  for (let x = unaX0; x <= unaX1; x++) {
    const dx = Math.abs(x - icx);
    // Wide central royal walkway (`ukimichi`) + parallel red-and-white ceramic-tile stripes
    const mat = dx <= 2 ? unaRed : Math.floor((dx - 3) / 2) % 2 === 0 ? unaWhite : unaRed;
    grid.fillBox(x, platTop, unaZ0, x, platTop, unaZ1, mat);
  }
  // Courtyard lantern beacons framing Una corners
  for (const sx of [-16, 16]) {
    for (const sz of [-4, 19]) {
      grid.fillBox(icx + sx, platTop + 1, icz + sz, icx + sx, platTop + 2, icz + sz, limestoneShade);
      grid.set(icx + sx, platTop + 3, icz + sz, lanternGlow);
    }
  }

  // 3. Grand 3-Story Vermilion `Seiden` Main Hall (`-Z` side, 3.0..16.2 m = exact topV)
  const scz = icz - 20;
  const terrTop = toY(4.8);
  // Elevated Seiden royal stone dais (`kidan`) & grand ceremonial stairs with twin dragon pedestals (`ryuchu`)
  grid.fillBox(icx - 20, platTop + 1, scz - 11, icx + 20, terrTop, scz + 11, limestone);
  for (let step = 0; step < 3; step++) {
    grid.fillBox(icx - 5, platTop + 1, scz + 11 + (2 - step), icx + 5, platTop + 1 + step, scz + 11 + (2 - step), limestone);
  }
  for (const sx of [-6, 6]) {
    grid.fillBox(icx + sx, platTop + 1, scz + 11, icx + sx, terrTop + 2, scz + 14, limestone);
    grid.set(icx + sx, terrTop + 3, scz + 13, goldGlow);
  }

  // Lower 1st/2nd stories of Seiden
  const palHx = 17;
  const palHz = 9;
  const lowTop = toY(8.4);
  grid.fillBox(icx - palHx, terrTop + 1, scz - palHz, icx + palHx, lowTop, scz + palHz, vermilion);
  for (let dx = -palHx + 2; dx <= palHx - 2; dx += 4) {
    const pMat = Math.abs(dx) <= 6 ? gold : crimson;
    grid.fillBox(icx + dx, terrTop + 1, scz + palHz, icx + dx, lowTop, scz + palHz, pMat);
    grid.fillBox(icx + dx, terrTop + 1, scz - palHz, icx + dx, lowTop, scz - palHz, crimson);
  }
  for (let dx = -4; dx <= 4; dx += 2) {
    if (Math.abs(dx) === 2) continue;
    grid.fillBox(icx + dx, terrTop + 2, scz + palHz, icx + dx, lowTop - 1, scz + palHz, palaceGlow);
  }

  // Lower Ryukyu red-tile roof + projecting royal Karahafu entrance canopy with golden dragon crest
  fillSteppedJapaneseRoof(grid, icx + 0.5, scz + 0.5, lowTop, palHx + 3.2, palHz + 2.6, 3, terracotta, mortar, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.22,
  });
  const porchZ0 = scz + palHz + 1;
  const porchZ1 = scz + palHz + 4;
  grid.fillBox(icx - 6, lowTop + 1, porchZ0, icx + 6, lowTop + 1, porchZ1, terracotta);
  grid.fillBox(icx - 4, lowTop + 2, porchZ0, icx + 4, lowTop + 2, porchZ1 - 1, vermilion);
  grid.fillBox(icx - 2, lowTop + 3, porchZ0, icx + 2, lowTop + 3, porchZ1 - 1, goldGlow);
  grid.fillBox(icx - 3, lowTop + 4, porchZ0, icx + 3, lowTop + 4, porchZ1 - 1, mortar);

  // Upper 3rd story of Seiden + sweeping curved Ryukyu-kawara roof + golden dragon finials to exact topV (16.2 m)
  const upTop = toY(11.6);
  grid.fillBox(icx - 14, lowTop + 2, scz - 7, icx + 14, upTop, scz + 7, vermilion);
  grid.fillBox(icx - 14, upTop, scz - 7, icx + 14, upTop, scz + 7, gold);
  for (let dx = -10; dx <= 10; dx += 4) {
    grid.fillBox(icx + dx, lowTop + 3, scz + 7, icx + dx + 1, upTop - 1, scz + 7, palaceGlow);
    grid.fillBox(icx + dx, lowTop + 3, scz - 7, icx + dx + 1, upTop - 1, scz - 7, palaceGlow);
  }
  const seidenRoofL = topV - upTop - 2;
  fillSteppedJapaneseRoof(grid, icx + 0.5, scz + 0.5, upTop, 17.4, 10.2, seidenRoofL, terracotta, mortar, {
    ridgeLenRatio: 0.56,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  const sRidgeY = upTop + seidenRoofL;
  const sRidgeH = Math.max(7, Math.round(17.4 * 0.56));
  grid.fillBox(icx - sRidgeH, sRidgeY, scz, icx + sRidgeH, sRidgeY, scz, mortar);
  grid.fillBox(icx - 1, sRidgeY + 1, scz, icx + 1, sRidgeY + 1, scz, goldGlow);
  grid.set(icx, topV, scz, goldGlow);
  for (const side of [-1, 1]) {
    const rx = icx + side * sRidgeH;
    grid.fillBox(rx - side, sRidgeY + 1, scz, rx, sRidgeY + 1, scz, gold);
    grid.set(rx, topV, scz, goldGlow);
  }

  // 4. Flanking `Hokuden` (North Hall, `-X`) & `Nanden` (South Hall, `+X`) facing the Una courtyard
  const sideZ = icz + 7;
  // Hokuden (`-X` Chinese-influenced vermilion banquet hall with red Ryukyu roof)
  const hokuX = icx - 26;
  const hallTop = toY(7.6);
  grid.fillBox(hokuX - 5, platTop + 1, sideZ - 14, hokuX + 5, hallTop, sideZ + 14, vermilion);
  grid.fillBox(hokuX - 5, platTop + 1, sideZ - 14, hokuX + 5, platTop + 1, sideZ + 14, limestoneShade);
  for (let dz = -11; dz <= 11; dz += 4) {
    grid.fillBox(hokuX + 5, platTop + 3, sideZ + dz, hokuX + 5, hallTop - 2, sideZ + dz + 1, palaceGlow);
  }
  fillSteppedJapaneseRoof(grid, hokuX + 0.5, sideZ + 0.5, hallTop, 7.6, 16.5, 4, terracotta, mortar, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.62,
    cornerFlare: 1,
  });

  // Nanden (`+X` Japanese-style cedar & white-plaster reception hall with dark slate-tile roof)
  const nanX = icx + 26;
  const nanTop = toY(7.2);
  grid.fillBox(nanX - 5, platTop + 1, sideZ - 14, nanX + 5, nanTop, sideZ + 14, plaster);
  grid.fillBox(nanX - 5, platTop + 1, sideZ - 14, nanX + 5, platTop + 3, sideZ + 14, woodCedar);
  grid.fillBox(nanX - 5, nanTop, sideZ - 14, nanX + 5, nanTop, sideZ + 14, woodDark);
  for (let dz = -11; dz <= 11; dz += 4) {
    grid.fillBox(nanX - 5, platTop + 3, sideZ + dz, nanX - 5, nanTop - 2, sideZ + dz + 1, palaceGlow);
  }
  fillSteppedJapaneseRoof(grid, nanX + 0.5, sideZ + 0.5, nanTop, 7.6, 16.5, 4, slateTile, plaster, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.62,
    cornerFlare: 1,
  });

  // 5. Front `Hoshinmon` Gate (奉神門) enclosing Una on `+Z` with 3 Open Ceremonial Portals
  const gateZ = icz + 27;
  const gateTop = toY(7.0);
  // Gatehouse piers leaving 3 genuine open portals (center royal arch + 2 flanking doors)
  for (const [gx0, gx1] of [
    [-19, -12],
    [-8, -4],
    [4, 8],
    [12, 19],
  ] as const) {
    grid.fillBox(icx + gx0, platTop + 1, gateZ - 4, icx + gx1, gateTop, gateZ + 4, vermilion);
    grid.fillBox(icx + gx0, platTop + 1, gateZ - 4, icx + gx1, platTop + 2, gateZ + 4, limestone);
  }
  // Upper lintel frieze spanning continuously above all 3 open doorways
  grid.fillBox(icx - 19, gateTop - 2, gateZ - 4, icx + 19, gateTop, gateZ + 4, vermilion);
  grid.fillBox(icx - 18, gateTop - 1, gateZ + 4, icx + 18, gateTop - 1, gateZ + 4, gold);
  grid.set(icx - 4, gateTop - 3, gateZ + 5, lanternGlow);
  grid.set(icx + 4, gateTop - 3, gateZ + 5, lanternGlow);
  fillSteppedJapaneseRoof(grid, icx + 0.5, gateZ + 0.5, gateTop, 21.5, 6.8, 4, terracotta, mortar, {
    ridgeLenRatio: 0.68,
    cornerFlare: 1,
  });
  // Outer ceremonial limestone approach stairs descending outside Hoshinmon Gate
  for (let step = 0; step < 5; step++) {
    const sz = gateZ + 6 + (4 - step);
    grid.fillBox(icx - 7, skirtV, sz, icx + 7, skirtV + step, sz, limestone);
  }

  // 6. Okinawa Tropical Palm Accents framing the outer curved Gusuku ramparts
  const plantPalm = (px: number, pz: number, h: number, leanX: number, leanZ: number) => {
    const by = skirtV;
    const topX = px + leanX;
    const topZ = pz + leanZ;
    const topY = by + h;
    drawStrut(grid, px, by, pz, topX, topY, topZ, 0, palmTrunk);
    // 6 graceful arched palm fronds radiating from the crown
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.3;
      const mx = topX + Math.cos(a) * 2.5;
      const mz = topZ + Math.sin(a) * 2.5;
      const ex = topX + Math.cos(a) * 5.0;
      const ez = topZ + Math.sin(a) * 5.0;
      drawStrut(grid, topX, topY, topZ, mx, topY + 1.5, mz, 0, palmLight);
      drawStrut(grid, mx, topY + 1.5, mz, ex, topY - 1.2, ez, 0, palmDark);
    }
    grid.set(topX, topY + 1, topZ, palmLight);
  };
  plantPalm(8, icz + 35, 11, -1, 1);
  plantPalm(nx - 9, icz + 35, 12, 1, 1);
  plantPalm(7, icz - 32, 12, -1, -1);
  plantPalm(nx - 8, icz - 32, 11, 1, -1);
  plantPalm(6, icz + 2, 10, -2, 0);
  plantPalm(nx - 7, icz + 2, 10, 2, 0);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 9. Complete Nagoya Castle Compound (48 m, voxelSize = 0.85 m)
// ---------------------------------------------------------------------------

export function buildNagoyaCastleUpgradedRaw(): RawVoxelMesh {
  const s = 0.85;
  const skirtV = 5; // -4.25 m citadel foundation skirt
  const nx = 93; // 79.05 m
  const nz = 93; // 79.05 m
  const topV = skirtV + Math.round(48 / s) - 1; // 56 * 0.85 = 47.60 m (-0.83%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const gravel = pal.add({ rgb: VOXEL_PALETTE.riverGravel });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const copper = pal.add({ rgb: COL.verdigrisCopper });
  const copperRidge = pal.add({ rgb: COL.verdigrisLight });
  const palaceRoof = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const palaceRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const gold = pal.add({ rgb: COL.shachihokoGold });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.75 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.6 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.0 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Monumental Honmaru Citadel Platform & Battered Outer Ishigaki Walls (-4.25..+7.65 m)
  const courtTop = toY(7.65); // Honmaru courtyard elevation
  for (let y = 0; y <= courtTop; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, courtTop - skirtV);
    const inset = Math.round(t * 3.0);
    const courseMat = y % 3 === 0 ? stoneDark : stoneLight;
    grid.fillBox(2 + inset, y, 2 + inset, nx - 3 - inset, y, nz - 3 - inset, courseMat);
  }
  grid.fillBox(7, courtTop, 7, nx - 8, courtTop, nz - 8, gravel);

  // White-plaster Honmaru perimeter defensive wall (`hei`) with dark tile coping along outer parapet
  const wallX0 = 6;
  const wallX1 = nx - 7;
  const wallZ0 = 6;
  const wallZ1 = nz - 7;
  for (const zEdge of [wallZ0, wallZ1]) {
    grid.fillBox(wallX0, courtTop + 1, zEdge, wallX1, courtTop + 3, zEdge, plaster);
    grid.fillBox(wallX0, courtTop + 4, zEdge, wallX1, courtTop + 4, zEdge, copper);
  }
  for (const xEdge of [wallX0, wallX1]) {
    grid.fillBox(xEdge, courtTop + 1, wallZ0, xEdge, courtTop + 3, wallZ1, plaster);
    grid.fillBox(xEdge, courtTop + 4, wallZ0, xEdge, courtTop + 4, wallZ1, copper);
  }

  // 2. Monumental Battered Keep Stone Base (`Tenshudai`) + 5-Tier Main Keep (`Daitenshu`, 47.6 m)
  const kx = icx - 16;
  const kz = icz - 14;
  const keepBaseTop = toY(13.6);
  for (let y = courtTop + 1; y <= keepBaseTop; y++) {
    const t = (y - courtTop) / Math.max(1, keepBaseTop - courtTop);
    const hx = Math.round(19 - t * 3.0);
    const hz = Math.round(17 - t * 2.6);
    grid.fillBox(kx - hx, y, kz - hz, kx + hx, y, kz + hz, y % 3 === 0 ? stoneDark : stoneLight);
  }
  // Corner fortress parapet floodlights around the Main Keep stone deck
  for (const sx of [-15, 15]) {
    for (const sz of [-13, 13]) {
      grid.set(kx + sx, keepBaseTop + 1, kz + sz, lanternWarm);
    }
  }

  const mainTiers = [
    { y0: 13.6, y1: 19.2, hw: 13.8, hd: 12.2, eaveW: 16.8, eaveD: 15.0, roofL: 3, dormer: false },
    { y0: 19.2, y1: 24.8, hw: 11.6, hd: 10.0, eaveW: 14.6, eaveD: 12.8, roofL: 3, dormer: true },
    { y0: 24.8, y1: 30.2, hw: 9.6, hd: 8.2, eaveW: 12.4, eaveD: 10.8, roofL: 3, dormer: true },
    { y0: 30.2, y1: 35.6, hw: 7.8, hd: 6.6, eaveW: 10.6, eaveD: 9.2, roofL: 2, dormer: false },
    { y0: 35.6, y1: 40.4, hw: 6.4, hd: 5.4, eaveW: 9.6, eaveD: 8.2, roofL: 0, dormer: false },
  ] as const;

  for (let ti = 0; ti < mainTiers.length; ti++) {
    const tr = mainTiers[ti];
    const vy0 = toY(tr.y0);
    const vy1 = toY(tr.y1);
    const hx = Math.round(tr.hw / s);
    const hz = Math.round(tr.hd / s);
    grid.fillBox(kx - hx, vy0, kz - hz, kx + hx, vy1, kz + hz, plaster);
    grid.fillBox(kx - hx, vy0, kz - hz, kx + hx, vy0, kz + hz, woodDark);
    const winY = Math.round((vy0 + vy1) * 0.5);
    const lit = ti >= 2;
    for (let x = kx - hx + 2; x <= kx + hx - 2; x += 3) {
      grid.set(x, winY, kz - hz, lit ? winWarm : woodDark);
      grid.set(x, winY, kz + hz, lit ? winWarm : woodDark);
    }
    for (let z = kz - hz + 2; z <= kz + hz - 2; z += 3) {
      grid.set(kx - hx, winY, z, lit ? winWarm : woodDark);
      grid.set(kx + hx, winY, z, lit ? winWarm : woodDark);
    }
    if (tr.roofL > 0) {
      fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, vy1 - 1, tr.eaveW / s, tr.eaveD / s, tr.roofL, copper, copperRidge, {
        skipRidge: true,
        cornerFlare: 1,
        shrinkEnd: 0.28,
      });
    }
    if (tr.dormer) {
      const gw = Math.max(3, Math.round(hx * 0.42));
      fillDormerGable(grid, kx, kz + hz + 2, vy1, gw, 2, 'z', 1, plaster, copperRidge, goldGlow);
      fillDormerGable(grid, kx, kz - hz - 2, vy1, gw, 2, 'z', -1, plaster, copperRidge, goldGlow);
    }
  }

  // Grand top verdigris-copper Irimoya roof + blazing floodlit Golden Shachihoko finials reaching topV (47.6 m)
  const topRoofBaseY = toY(40.2);
  const topRoofL = 5;
  fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, topRoofBaseY, 10.0 / s, 8.4 / s, topRoofL, copper, copperRidge, {
    ridgeLenRatio: 0.48,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  const ridgeY = topRoofBaseY + topRoofL;
  const ridgeHalf = Math.max(4, Math.round((10.0 / s) * 0.48));
  grid.fillBox(kx - ridgeHalf, ridgeY, kz, kx + ridgeHalf, ridgeY, kz, plaster);
  for (const side of [-1, 1]) {
    const sx = kx + side * ridgeHalf;
    grid.fillBox(sx - side, ridgeY + 1, kz, sx, ridgeY + 1, kz, gold);
    grid.set(sx, ridgeY + 2, kz, goldGlow);
    for (let y = ridgeY + 2; y <= topV; y++) {
      grid.set(sx, y, kz, y >= topV - 2 ? goldGlow : gold);
    }
    if (ridgeY + 3 <= topV) grid.set(sx + side, ridgeY + 3, kz, goldGlow);
  }

  // 3. Connected `Shotenshu` (Small Keep, ~27 m) linked via Iconic Stone Bridge-Wall (`Hashidai`)
  const skx = kx;
  const skz = icz + 20;
  const skBaseTop = toY(12.2);
  // Stone bridge-wall (`hashidai`) & covered white-plaster connecting corridor linking Main Keep & Small Keep
  grid.fillBox(kx - 4, courtTop + 1, kz + 14, kx + 4, skBaseTop, skz - 9, stoneLight);
  grid.fillBox(kx - 3, skBaseTop + 1, kz + 14, kx + 3, skBaseTop + 4, skz - 9, plaster);
  grid.fillBox(kx - 4, skBaseTop + 5, kz + 14, kx + 4, skBaseTop + 5, skz - 9, copper);
  grid.fillBox(kx - 2, skBaseTop + 6, kz + 14, kx + 2, skBaseTop + 6, skz - 9, copperRidge);
  grid.set(kx + 3, skBaseTop + 3, Math.round((kz + 14 + skz - 9) * 0.5), winWarm);

  // Shotenshu battered stone bastion
  for (let y = courtTop + 1; y <= skBaseTop; y++) {
    const t = (y - courtTop) / Math.max(1, skBaseTop - courtTop);
    const h = Math.round(12 - t * 2.0);
    grid.fillBox(skx - h, y, skz - h, skx + h, y, skz + h, y % 3 === 0 ? stoneDark : stoneLight);
  }
  // 2-tier white-plaster Shotenshu keep with verdigris roofs
  const sk1Top = toY(17.6);
  grid.fillBox(skx - 9, skBaseTop + 1, skz - 8, skx + 9, sk1Top, skz + 8, plaster);
  grid.fillBox(skx - 9, skBaseTop + 1, skz - 8, skx + 9, skBaseTop + 1, skz + 8, woodDark);
  for (let x = skx - 6; x <= skx + 6; x += 3) {
    grid.set(x, skBaseTop + 4, skz + 8, winWarm);
    grid.set(x, skBaseTop + 4, skz - 8, winWarm);
  }
  fillSteppedJapaneseRoof(grid, skx + 0.5, skz + 0.5, sk1Top - 1, 11.4, 10.4, 3, copper, copperRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.28,
  });
  const sk2Top = toY(22.4);
  grid.fillBox(skx - 7, sk1Top + 1, skz - 6, skx + 7, sk2Top, skz + 6, plaster);
  for (let x = skx - 4; x <= skx + 4; x += 4) {
    grid.set(x, sk1Top + 3, skz + 6, winWarm);
    grid.set(x, sk1Top + 3, skz - 6, winWarm);
  }
  fillSteppedJapaneseRoof(grid, skx + 0.5, skz + 0.5, sk2Top, 9.2, 8.2, 4, copper, copperRidge, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // 4. Timber-and-Gold `Honmaru Palace` (`本丸御殿`) Staggered Shoin-zukuri Wings in East Courtyard
  const buildPalaceWing = (wx: number, wz: number, hx: number, hz: number, ridgeAxis: 'x' | 'z') => {
    const wy0 = courtTop + 1;
    const wy1 = courtTop + 5;
    grid.fillBox(wx - hx, wy0, wz - hz, wx + hx, wy1, wz + hz, plaster);
    grid.fillBox(wx - hx, wy0, wz - hz, wx + hx, wy0 + 1, wz + hz, woodCedar);
    // Warm golden screen shoji bays evoking Honmaru Palace's gilded Kano-school interior
    for (let dx = -hx + 2; dx <= hx - 2; dx += 3) {
      grid.fillBox(wx + dx, wy0 + 2, wz + hz, wx + dx + 1, wy1 - 1, wz + hz, winWarm);
      grid.fillBox(wx + dx, wy0 + 2, wz - hz, wx + dx + 1, wy1 - 1, wz - hz, winWarm);
    }
    for (let dz = -hz + 2; dz <= hz - 2; dz += 3) {
      grid.fillBox(wx + hx, wy0 + 2, wz + dz, wx + hx, wy1 - 1, wz + dz + 1, winWarm);
      grid.fillBox(wx - hx, wy0 + 2, wz + dz, wx - hx, wy1 - 1, wz + dz + 1, winWarm);
    }
    // Sweeping low-pitched cypress-bark roof with gilded gable accent
    fillSteppedJapaneseRoof(grid, wx + 0.5, wz + 0.5, wy1, hx + 2.4, hz + 2.4, 4, palaceRoof, palaceRidge, {
      ridgeAxis,
      ridgeLenRatio: 0.56,
      cornerFlare: 1,
    });
    grid.set(wx, wy1 + 4, wz, gold);
  };
  // Staggered echelon Honmaru Palace layout (Omote Shoin, Jorakuden, Genkan entrance wing)
  buildPalaceWing(icx + 17, icz - 18, 12, 8, 'x');
  buildPalaceWing(icx + 21, icz - 3, 10, 9, 'z');
  buildPalaceWing(icx + 11, icz + 7, 8, 6, 'x');
  // Gilded Karahafu palace entrance porch facing the courtyard
  grid.fillBox(icx + 11 - 3, courtTop + 5, icz + 14, icx + 11 + 3, courtTop + 6, icz + 16, palaceRoof);
  grid.fillBox(icx + 11 - 1, courtTop + 6, icz + 16, icx + 11 + 1, courtTop + 6, icz + 16, goldGlow);

  // 5. White Corner `Sumiyagura` Watchtower Turret anchoring the SE Citadel Corner (~23 m)
  const syx = wallX1 - 6;
  const syz = wallZ1 - 6;
  const sy1Top = courtTop + 6;
  const sy2Top = courtTop + 11;
  const sy3Top = courtTop + 15;
  grid.fillBox(syx - 7, courtTop + 1, syz - 7, syx + 7, sy1Top, syz + 7, plaster);
  grid.fillBox(syx - 7, courtTop + 1, syz - 7, syx + 7, courtTop + 2, syz + 7, woodDark);
  fillSteppedJapaneseRoof(grid, syx + 0.5, syz + 0.5, sy1Top - 1, 9.0, 9.0, 2, copper, copperRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.22,
  });
  grid.fillBox(syx - 5, sy1Top + 1, syz - 5, syx + 5, sy2Top, syz + 5, plaster);
  for (const d of [-2, 2]) {
    grid.set(syx + d, sy1Top + 3, syz + 5, winWarm);
    grid.set(syx + 5, sy1Top + 3, syz + d, winWarm);
  }
  fillSteppedJapaneseRoof(grid, syx + 0.5, syz + 0.5, sy2Top - 1, 7.2, 7.2, 2, copper, copperRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.24,
  });
  grid.fillBox(syx - 4, sy2Top + 1, syz - 4, syx + 4, sy3Top, syz + 4, plaster);
  grid.set(syx, sy2Top + 3, syz + 4, winWarm);
  grid.set(syx + 4, sy2Top + 3, syz, winWarm);
  fillSteppedJapaneseRoof(grid, syx + 0.5, syz + 0.5, sy3Top, 6.0, 6.0, 3, copper, copperRidge, {
    ridgeLenRatio: 0.42,
    cornerFlare: 1,
  });
  // Warm corner turret parapet lanterns
  grid.set(wallX1 - 1, courtTop + 5, wallZ1 - 1, lanternWarm);
  grid.set(wallX0 + 1, courtTop + 5, wallZ1 - 1, lanternWarm);
  grid.set(wallX1 - 1, courtTop + 5, wallZ0 + 1, lanternWarm);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}
