/**
 * Central, West & South Japan Bespoke Orthogonal Voxel Landmarks (19 Pure Builders).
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

  // Ise Jingu Ujibashi (Hinoki Cypress, Clear Isuzu River & Ancient Ise Sugi Cedars)
  hinokiPale: [0.64, 0.50, 0.31] as LinearRGB,
  hinokiMid: [0.50, 0.37, 0.21] as LinearRGB,
  hinokiShade: [0.34, 0.24, 0.13] as LinearRGB,
  isuzuRiverClear: [0.022, 0.125, 0.155] as LinearRGB,   // g/b = 0.81 < 1.6
  isuzuRiverShallow: [0.048, 0.185, 0.175] as LinearRGB, // g/b = 1.06 < 1.6
  iseSugiDark: [0.020, 0.052, 0.036] as LinearRGB,       // g/b = 1.44 <= 1.50 (evergreen)
  iseSugiMid: [0.032, 0.082, 0.056] as LinearRGB,        // g/b = 1.46 <= 1.50
  iseSugiLight: [0.048, 0.118, 0.080] as LinearRGB,      // g/b = 1.48 <= 1.50

  // Kurashiki Bikan Quarter (Lime Plaster, Granite, Canal & Classic Emerald Willows)
  plasterWhite: [0.70, 0.69, 0.66] as LinearRGB,
  graniteLight: [0.46, 0.46, 0.45] as LinearRGB,
  graniteDark: [0.22, 0.225, 0.23] as LinearRGB,
  kurashikiCanal: [0.018, 0.056, 0.062] as LinearRGB,    // g/b = 0.90 < 1.6
  willowDark: [0.052, 0.078, 0.032] as LinearRGB,        // g/r = 1.50 <= 1.50 (year-round willow green)
  willowMid: [0.092, 0.136, 0.044] as LinearRGB,         // g/r = 1.48 <= 1.50
  willowLight: [0.145, 0.214, 0.058] as LinearRGB,       // g/r = 1.48 <= 1.50

  // Izumo Taisha Kaguraden (Hiwadabuki Bark Roof, Patinated Bronze & Great Shimenawa)
  hiwadabukiDark: [0.068, 0.046, 0.032] as LinearRGB,
  hiwadabukiMid: [0.118, 0.080, 0.052] as LinearRGB,
  hiwadabukiEdge: [0.36, 0.28, 0.19] as LinearRGB,
  bronzeDark: [0.055, 0.068, 0.058] as LinearRGB,        // g/b = 1.17 < 1.6
  bronzePatina: [0.085, 0.135, 0.105] as LinearRGB,      // g/b = 1.29 < 1.6
  shimenawaGold: [0.64, 0.46, 0.15] as LinearRGB,
  shimenawaOchre: [0.45, 0.31, 0.10] as LinearRGB,
  shimenawaShadow: [0.28, 0.19, 0.065] as LinearRGB,
  sacredGravel: [0.49, 0.47, 0.42] as LinearRGB,

  // Kumamoto Castle (Curved Basalt Musha-gaeshi Ramparts)
  basaltDark: [0.072, 0.074, 0.078] as LinearRGB,
  basaltMid: [0.135, 0.138, 0.145] as LinearRGB,
  basaltQuoin: [0.23, 0.235, 0.242] as LinearRGB,

  // Tsunoshima Ohashi (Crisp Coastal Concrete & Vivid Emerald-Turquoise Sandbar)
  bridgeWhite: [0.68, 0.695, 0.705] as LinearRGB,
  bridgeGirder: [0.50, 0.52, 0.54] as LinearRGB,
  seaTurquoiseShallow: [0.028, 0.285, 0.245] as LinearRGB, // g/b = 1.16 < 1.6
  seaEmeraldMid: [0.018, 0.195, 0.215] as LinearRGB,       // g/b = 0.91 < 1.6
  seaDeepTeal: [0.014, 0.095, 0.155] as LinearRGB,         // g/b = 0.61 < 1.6
  sandPale: [0.58, 0.54, 0.42] as LinearRGB,

  // Wave 4 — Takayama Sanmachi, Nachi Falls, Seto Ohashi, Takachiho Gorge & Cape Manzamo
  takayamaCedar: [0.072, 0.044, 0.028] as LinearRGB,
  nakabashiVermilion: [0.66, 0.072, 0.022] as LinearRGB,
  norenCream: [0.64, 0.60, 0.50] as LinearRGB,
  sugidamaGreen: [0.068, 0.142, 0.095] as LinearRGB,       // g/b = 1.49 <= 1.50 (evergreen cedar ball)
  sugidamaBrown: [0.22, 0.135, 0.062] as LinearRGB,
  waterfallFoam: [0.64, 0.84, 0.96] as LinearRGB,          // fxMode=7 live waterfall: b>0.56, b>=r*1.06, g>=r*1.02
  waterfallCore: [0.46, 0.72, 0.88] as LinearRGB,          // fxMode=7 live waterfall translucent core
  splashWhite: [0.76, 0.78, 0.80] as LinearRGB,            // horizontal aerated plunge foam (b < r*1.06)
  shideWhite: [0.76, 0.75, 0.72] as LinearRGB,             // sacred white paper streamers (b < r)
  kumanoCliffDark: [0.068, 0.070, 0.074] as LinearRGB,
  kumanoCliffMid: [0.128, 0.132, 0.138] as LinearRGB,
  kumanoCliffMoss: [0.058, 0.095, 0.068] as LinearRGB,     // g/b = 1.40 <= 1.50 (evergreen moss rock)
  setoSteelLight: [0.55, 0.57, 0.58] as LinearRGB,
  setoSteelMid: [0.36, 0.38, 0.40] as LinearRGB,
  setoSteelDark: [0.19, 0.21, 0.23] as LinearRGB,
  setoCable: [0.46, 0.48, 0.51] as LinearRGB,
  setoTowerBlueGlow: [0.36, 0.68, 0.96] as LinearRGB,
  gokaseJade: [0.018, 0.145, 0.142] as LinearRGB,          // isWaterSurface-safe: r<=0.055, b<=0.25, g/b=1.02
  gokaseTurquoise: [0.028, 0.215, 0.195] as LinearRGB,     // isWaterSurface-safe: r<=0.055, b<=0.25, g/b=1.10
  columnarBasaltDark: [0.062, 0.064, 0.068] as LinearRGB,
  columnarBasaltMid: [0.125, 0.128, 0.134] as LinearRGB,
  columnarBasaltMoss: [0.054, 0.090, 0.062] as LinearRGB,  // g/b = 1.45 <= 1.50
  gorgeBridgeStone: [0.46, 0.44, 0.40] as LinearRGB,
  coralLimestoneLight: [0.52, 0.48, 0.39] as LinearRGB,
  coralLimestoneMid: [0.36, 0.33, 0.26] as LinearRGB,
  coralLimestoneWet: [0.18, 0.17, 0.14] as LinearRGB,
  manzamoGrassLight: [0.088, 0.135, 0.088] as LinearRGB,   // g/max(r,b) = 1.53 < 1.60 (evergreen meadow)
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

// ---------------------------------------------------------------------------
// 10. Ise Jingu Naiku — Uji Bridge & Grand Hinoki Shinmei Torii (16 m, voxelSize = 0.75 m)
// ---------------------------------------------------------------------------

export function buildIseJinguUjibashiRaw(): RawVoxelMesh {
  const s = 0.75;
  const skirtV = 5; // -3.75 m riverbed & stone bank skirt
  const nx = 69; // 51.75 m E-W river channel width
  const nz = 149; // 111.75 m N-S bridge + twin torii sanctuaries
  const topV = skirtV + Math.round(16 / s) - 1; // 21 * 0.75 = 15.75 m (-1.6%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2); // 34
  const icz = Math.floor(nz / 2); // 74
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const riverClear = pal.add({ rgb: COL.isuzuRiverClear });
  const riverShallow = pal.add({ rgb: COL.isuzuRiverShallow });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const gravel = pal.add({ rgb: COL.sacredGravel });
  const pebble = pal.add({ rgb: VOXEL_PALETTE.riverStoneLight });
  const earth = pal.add({ rgb: COL.earthDark });
  const moss = pal.add({ rgb: COL.grassMuted });
  const hinokiPale = pal.add({ rgb: COL.hinokiPale });
  const hinokiMid = pal.add({ rgb: COL.hinokiMid });
  const hinokiShade = pal.add({ rgb: COL.hinokiShade });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const giboshiBronze = pal.add({ rgb: COL.sorinBronze });
  const giboshiGold = pal.add({ rgb: COL.shachihokoGold });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.65 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sugiDark = pal.add({ rgb: COL.iseSugiDark });
  const sugiMid = pal.add({ rgb: COL.iseSugiMid });
  const sugiLight = pal.add({ rgb: COL.iseSugiLight });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const bankY = skirtV + 3; // +2.25 m above Isuzu River waterline

  // 1. Clear Blue-Teal Isuzu River Channel, Pebble Riverbars & Stone Revetment Banks
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, riverClear);

  // Sunlit shallow crystal-teal water shelves & natural pebble bars along upstream/downstream edges
  grid.fillBox(0, skirtV, 24, 15, skirtV, 44, riverShallow);
  grid.fillBox(0, skirtV, 26, 10, skirtV, 36, pebble);
  grid.fillBox(nx - 18, skirtV, 84, nx - 1, skirtV, 118, riverShallow);
  grid.fillBox(nx - 12, skirtV, 94, nx - 1, skirtV, 112, pebble);
  grid.fillBox(4, skirtV, 104, 19, skirtV, 122, riverShallow);
  grid.fillBox(nx - 16, skirtV, 26, nx - 1, skirtV, 42, riverShallow);

  // Inner Sacred Naiku Forest Bank (-Z: z = 0..22)
  grid.fillBox(0, skirtV, 0, nx - 1, bankY - 1, 20, earth);
  grid.fillBox(0, bankY, 0, nx - 1, bankY, 20, moss);
  // Gently terraced sanctuary forest floor rising at the far -Z edge
  grid.fillBox(0, bankY + 1, 0, icx - 10, bankY + 1, 9, moss);
  grid.fillBox(icx + 10, bankY + 1, 0, nx - 1, bankY + 1, 9, moss);
  // Natural battered stone revetment facing the Isuzu River (z = 20..23)
  grid.fillBox(0, skirtV, 21, nx - 1, bankY - 1, 22, stoneDark);
  grid.fillBox(0, bankY - 1, 20, nx - 1, bankY, 21, stoneLight);
  grid.fillBox(0, skirtV, 23, nx - 1, skirtV + 1, 23, stoneDark);
  // Pale sacred raked gravel approach path (-Z sanctuary side)
  grid.fillBox(icx - 7, bankY, 0, icx + 7, bankY, 21, gravel);
  grid.fillBox(icx - 8, bankY, 0, icx - 8, bankY, 21, stoneLight);
  grid.fillBox(icx + 8, bankY, 0, icx + 8, bankY, 21, stoneLight);

  // Outer Public Oharaimachi Plaza Bank (+Z: z = 126..148)
  grid.fillBox(0, skirtV, 128, nx - 1, bankY - 1, nz - 1, earth);
  grid.fillBox(0, bankY, 128, nx - 1, bankY, nz - 1, gravel);
  // Subtle green moss planters along outer plaza edges
  grid.fillBox(0, bankY, 130, 14, bankY, nz - 1, moss);
  grid.fillBox(nx - 15, bankY, 130, nx - 1, bankY, nz - 1, moss);
  // Natural stone revetment facing the river (z = 125..128)
  grid.fillBox(0, skirtV, 126, nx - 1, bankY - 1, 127, stoneDark);
  grid.fillBox(0, bankY - 1, 127, nx - 1, bankY, 128, stoneLight);
  grid.fillBox(0, skirtV, 125, nx - 1, skirtV + 1, 125, stoneDark);

  // Stone bridge abutments projecting cleanly into the river edges
  grid.fillBox(icx - 6, skirtV, 18, icx + 6, bankY, 22, stoneLight);
  grid.fillBox(icx - 6, skirtV, 126, icx + 6, bankY, 130, stoneLight);

  // 2. Gracefully Arched 100 m Unpainted Pale Hinoki Cypress Uji Bridge (z = 18..130)
  const bridgeZ0 = 18;
  const bridgeZ1 = 130;
  const halfSpan = (bridgeZ1 - bridgeZ0) * 0.5; // 56 voxels
  const bridgeDeckY = (z: number): number => {
    const u = (z - icz) / halfSpan;
    const arch = Math.max(0, 1 - u * u);
    return bankY + Math.round(4 * arch);
  };

  // Timber trestle river piers & iconic upstream triangular Kiyoke flood-breakers (-X upstream side)
  const pierZs = [34, 50, 66, 82, 98, 114] as const;
  for (const pz of pierZs) {
    const dy = bridgeDeckY(pz);
    // 3 heavy cypress timber pier legs descending into riverbed beneath bridge
    for (const px of [icx - 4, icx, icx + 4]) {
      grid.fillBox(px, 0, pz, px, dy - 1, pz + 1, woodAged);
    }
    // Cross-beam pier cap & mid-water sway brace
    grid.fillBox(icx - 5, dy - 1, pz, icx + 5, dy - 1, pz + 1, hinokiShade);
    grid.fillBox(icx - 4, skirtV + 2, pz, icx + 4, skirtV + 2, pz, woodAged);

    // Traditional upstream triangular wooden `kiyoke` (flood-breaker pilings protecting each pier!)
    const kxApex = icx - 14;
    const kxRear = icx - 10;
    const kTop = skirtV + 4;
    grid.fillBox(kxApex, 0, pz, kxApex, kTop, pz, woodAged);
    grid.fillBox(kxRear, 0, pz - 2, kxRear, kTop, pz - 2, woodAged);
    grid.fillBox(kxRear, 0, pz + 2, kxRear, kTop, pz + 2, woodAged);
    // Horizontal & angled timber flood-deflector beams binding the kiyoke triangle
    drawStrut(grid, kxApex, kTop - 1, pz, kxRear, kTop, pz - 2, 0, hinokiShade);
    drawStrut(grid, kxApex, kTop - 1, pz, kxRear, kTop, pz + 2, 0, hinokiShade);
    drawStrut(grid, kxApex, skirtV + 1, pz, kxRear, skirtV + 2, pz - 2, 0, woodAged);
    drawStrut(grid, kxApex, skirtV + 1, pz, kxRear, skirtV + 2, pz + 2, 0, woodAged);
  }

  // Arched pale blond hinoki deck, timber stringers, open balustrades & golden-bronze Giboshi finials
  for (let z = bridgeZ0; z <= bridgeZ1; z++) {
    const dy = bridgeDeckY(z);
    // Under-deck timber stringer beam
    grid.fillBox(icx - 5, dy - 1, z, icx + 5, dy - 1, z, hinokiShade);
    // Pale unpainted hinoki cypress plank deck (11 voxels = 8.25 m wide)
    grid.fillBox(icx - 4, dy, z, icx + 4, dy, z, hinokiPale);
    grid.set(icx - 5, dy, z, hinokiMid);
    grid.set(icx + 5, dy, z, hinokiMid);
    // Open traditional hinoki balustrade (`rankan`) — continuous upper rail + crisp posts every 8 voxels
    for (const side of [-5, 5]) {
      grid.set(icx + side, dy + 2, z, hinokiPale); // top handrail
      if ((z - bridgeZ0) % 8 === 0) {
        grid.set(icx + side, dy + 1, z, hinokiMid); // vertical balustrade stanchion
      }
    }
  }

  // Rhythmic main balustrade posts crowned with gleaming golden-bronze Giboshi finials (8 per side = 16 total)
  const giboshiZs = [18, 34, 50, 66, 82, 98, 114, 130] as const;
  for (const gz of giboshiZs) {
    const dy = bridgeDeckY(gz);
    for (const side of [-5, 5]) {
      grid.fillBox(icx + side, dy, gz, icx + side, dy + 2, gz, hinokiMid);
      grid.set(icx + side, dy + 3, gz, giboshiBronze);
      if (gz === 18 || gz === 130 || gz === 66 || gz === 82) {
        grid.set(icx + side, dy + 4, gz, giboshiGold);
      }
    }
  }

  // 3. Twin Monumental Shinmei-zukuri Grand Hinoki Torii Gates (+Z outer & -Z inner sanctuary!)
  const buildShinmeiTorii = (tz: number) => {
    const ty0 = bankY + 1;
    const postH = 10; // ~7.5 m tall above plaza
    // Dark weathered granite column bases
    grid.fillBox(icx - 6, ty0, tz, icx - 5, ty0, tz + 1, stoneDark);
    grid.fillBox(icx + 5, ty0, tz, icx + 6, ty0, tz + 1, stoneDark);
    // Straight square unpainted pale hinoki pillars (2x2 voxels)
    grid.fillBox(icx - 6, ty0 + 1, tz, icx - 5, ty0 + postH - 1, tz + 1, hinokiPale);
    grid.fillBox(icx + 5, ty0 + 1, tz, icx + 6, ty0 + postH - 1, tz + 1, hinokiPale);
    // Straight `nuki` tie-beam passing cleanly through both posts
    grid.fillBox(icx - 9, ty0 + postH - 3, tz, icx + 9, ty0 + postH - 3, tz + 1, hinokiMid);
    // Central `gakuzuka` timber strut between nuki and kasagi
    grid.fillBox(icx, ty0 + postH - 2, tz, icx, ty0 + postH - 1, tz + 1, hinokiMid);
    // Straight overhanging Shinmei-zukuri `kasagi` top lintel (strictly straight, zero curve!)
    grid.fillBox(icx - 10, ty0 + postH - 1, tz, icx + 10, ty0 + postH - 1, tz + 1, hinokiMid);
    grid.fillBox(icx - 11, ty0 + postH, tz, icx + 11, ty0 + postH, tz + 1, hinokiPale);
  };
  buildShinmeiTorii(135); // Outer +Z Grand Torii Gate (photographer looks -Z right through this!)
  buildShinmeiTorii(12);  // Inner -Z Naiku Sacred Sanctuary Torii Gate

  // 4. Warm Stone Approach Lanterns (`Toro`, emit: 1.65) along the Gravel Plaza & Inner Approach
  const placeStoneLantern = (lx: number, lz: number) => {
    grid.fillBox(lx, bankY + 1, lz, lx, bankY + 2, lz, stoneDark);
    grid.set(lx, bankY + 3, lz, lanternWarm);
    grid.fillBox(lx - 1, bankY + 4, lz - 1, lx + 1, bankY + 4, lz + 1, stoneLight);
  };
  for (const [lx, lz] of [
    [icx - 9, 139],
    [icx + 9, 139],
    [icx - 9, 145],
    [icx + 9, 145],
    [icx - 9, 17],
    [icx + 9, 17],
  ] as const) {
    placeStoneLantern(lx, lz);
  }

  // 5. Towering Ancient Dark-Green Ise Sugi Cedars (up to topV = 15.75 m, evergreen-safe) + Seasonal Accents
  const plantIseSugi = (tx: number, baseY: number, tz: number, totalH: number, baseR: number) => {
    const crownTop = Math.min(topV, baseY + totalH);
    const trunkTop = Math.min(crownTop - 3, baseY + Math.max(4, Math.round(totalH * 0.42)));
    // Sturdy ancient cedar trunk
    grid.fillBox(tx, baseY, tz, tx + 1, trunkTop, tz + 1, bark);
    // Multi-tiered towering cedar canopy (clean layered blocks keep greedy triangles lean!)
    const layers = Math.max(4, Math.floor((crownTop - trunkTop + 2) / 2));
    for (let li = 0; li < layers; li++) {
      const y0 = trunkTop - 1 + li * 2;
      const y1 = Math.min(crownTop, y0 + 1);
      if (y0 > crownTop) break;
      const t = li / Math.max(1, layers - 1);
      const r = Math.max(1, Math.round(baseR * (1 - t * 0.78)));
      const mat = t > 0.65 ? sugiLight : t < 0.25 ? sugiDark : sugiMid;
      grid.fillBox(tx - r + 1, y0, tz - r + 1, tx + r, y1, tz + r, mat);
    }
    grid.set(tx, crownTop, tz, sugiLight);
  };

  // Dense ancient sacred cedar backdrop framing the -Z Naiku sanctuary bank (leaving center view open)
  const backCedars: readonly [number, number, number, number][] = [
    [6, 5, 16, 5],
    [15, 4, 17, 5],
    [22, 7, 15, 4],
    [45, 7, 15, 4],
    [53, 4, 17, 5],
    [62, 5, 16, 5],
    [8, 15, 13, 4],
    [18, 16, 12, 4],
    [49, 16, 12, 4],
    [60, 15, 13, 4],
    [30, 3, 17, 4],
    [38, 3, 17, 4],
  ];
  for (const [tx, tz, h, r] of backCedars) {
    plantIseSugi(tx, bankY + 1, tz, h, r);
  }
  // Framing cedars on the outer edges of the +Z Oharaimachi plaza (clear of the Torii sightline)
  plantIseSugi(6, bankY + 1, 134, 12, 4);
  plantIseSugi(62, bankY + 1, 135, 13, 4);
  plantIseSugi(7, bankY + 1, 144, 11, 4);
  plantIseSugi(61, bankY + 1, 144, 11, 4);

  // Subtle seasonal broadleaf / maple foliage accents (g > max(r, b) * 1.65 for fxMode = 5)
  plantSeasonalTree(grid, 14, bankY + 1, 137, 4, 3.0, 2.4, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 55, bankY + 1, 138, 4, 3.0, 2.4, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 13, bankY + 1, 11, 5, 3.2, 2.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 56, bankY + 1, 11, 5, 3.2, 2.6, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 11. Kurashiki Bikan Historical Canal Quarter (14 m, voxelSize = 0.7 m)
// ---------------------------------------------------------------------------

export function buildKurashikiBikanRaw(): RawVoxelMesh {
  const s = 0.7;
  const skirtV = 5; // -3.50 m canal bed & quay wall skirt
  const nx = 77; // 53.90 m E-W
  const nz = 129; // 90.30 m N-S canal corridor
  const topV = skirtV + Math.round(14 / s) - 1; // 20 * 0.7 = 14.00 m (exact)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2); // 38
  const icz = Math.floor(nz / 2); // 64
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const canalWater = pal.add({ rgb: COL.kurashikiCanal });
  const graniteLight = pal.add({ rgb: COL.graniteLight });
  const graniteDark = pal.add({ rgb: COL.graniteDark });
  const cobble = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const plasterWhite = pal.add({ rgb: COL.plasterWhite });
  const namakoBlack = pal.add({ rgb: COL.crowBlack });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodPale = pal.add({ rgb: COL.hinokiPale });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const norenIndigo = pal.add({ rgb: VOXEL_PALETTE.norenIndigo });
  const norenRed = pal.add({ rgb: VOXEL_PALETTE.norenRed });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.9 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const willowDark = pal.add({ rgb: COL.willowDark });
  const willowMid = pal.add({ rgb: COL.willowMid });
  const willowLight = pal.add({ rgb: COL.willowLight });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const bankY = skirtV + 3; // +2.10 m above canal waterline
  const canalHalfW = 8; // 17 voxels = 11.9 m wide canal (icx - 8..icx + 8)

  // 1. Cut-Granite Kurashiki Canal Channel, Quay Walls, Promenade & Landing Steps
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, graniteDark);
  grid.fillBox(0, skirtV, 0, nx - 1, bankY - 1, nz - 1, graniteDark);
  grid.fillBox(0, bankY, 0, nx - 1, bankY, nz - 1, cobble);

  // Carve central canal channel along local Z
  grid.fillBox(icx - canalHalfW, skirtV + 1, 0, icx + canalHalfW, bankY, nz - 1, 0);
  grid.fillBox(icx - canalHalfW, skirtV, 0, icx + canalHalfW, skirtV, nz - 1, canalWater);

  // Crisp cut-granite canal embankments & riverside flagstone promenades on BOTH banks
  grid.fillBox(icx - canalHalfW - 2, skirtV, 0, icx - canalHalfW - 1, bankY, nz - 1, graniteDark);
  grid.fillBox(icx + canalHalfW + 1, skirtV, 0, icx + canalHalfW + 2, bankY, nz - 1, graniteDark);
  grid.fillBox(icx - canalHalfW - 1, bankY, 0, icx - canalHalfW - 1, bankY, nz - 1, graniteLight);
  grid.fillBox(icx + canalHalfW + 1, bankY, 0, icx + canalHalfW + 1, bankY, nz - 1, graniteLight);
  // Wide stone flagstone promenades flanking the canal
  grid.fillBox(icx - canalHalfW - 8, bankY, 0, icx - canalHalfW - 2, bankY, nz - 1, graniteLight);
  grid.fillBox(icx + canalHalfW + 2, bankY, 0, icx + canalHalfW + 8, bankY, nz - 1, graniteLight);

  // Traditional granite landing steps (`ganki`) descending cleanly to the water on both banks
  for (let step = 0; step < 3; step++) {
    // West bank landing steps (+Z of bridge)
    grid.fillBox(icx - canalHalfW - 3 + step, bankY - step, icz + 18, icx - canalHalfW - 1, bankY, icz + 25, 0);
    grid.fillBox(icx - canalHalfW - 3 + step, bankY - step - 1, icz + 18, icx - canalHalfW - 1, bankY - step - 1, icz + 25, graniteLight);
    // East bank landing steps (-Z of bridge)
    grid.fillBox(icx + canalHalfW + 1, bankY - step, icz - 24, icx + canalHalfW + 3 - step, bankY, icz - 17, 0);
    grid.fillBox(icx + canalHalfW + 1, bankY - step - 1, icz - 24, icx + canalHalfW + 3 - step, bankY - step - 1, icz - 17, graniteLight);
  }

  // 2. Two Traditional Wooden Kawabune Sightseeing Punting Boats on the Canal
  const placeKawabune = (bx: number, bz: number, dirZ: 1 | -1) => {
    // Dark aged timber hull gliding at waterline (3 wide x 11 long)
    grid.fillBox(bx - 1, skirtV, bz - 4, bx + 1, skirtV, bz + 4, woodAged);
    grid.set(bx, skirtV + 1, bz - 5, woodAged); // raised prow
    grid.set(bx, skirtV + 1, bz + 5, woodAged); // raised stern
    // Pale tatami seating floor & low woven-reed passenger bench
    grid.fillBox(bx, skirtV + 1, bz - 2, bx, skirtV + 1, bz + 2, woodPale);
    // Warm paper bow lantern & slim punting pole at stern
    grid.set(bx, skirtV + 2, bz + dirZ * 4, lanternWarm);
    grid.fillBox(bx + 1, skirtV + 1, bz - dirZ * 3, bx + 1, skirtV + 4, bz - dirZ * 3, woodPale);
  };
  placeKawabune(icx - 3, icz + 30, -1);
  placeKawabune(icx + 3, icz - 26, 1);

  // 3. Iconic Curved Granite-Arch Naka-bashi Bridge spanning the middle of the canal
  const bridgeZ = icz + 4; // foreground-midground when looking -Z from +Z
  const bHalfZ = 3; // 7 voxels = 4.9 m wide stone arch bridge
  for (let x = icx - canalHalfW - 4; x <= icx + canalHalfW + 4; x++) {
    const u = (x - icx) / (canalHalfW + 4);
    const archH = Math.round(3 * Math.max(0, 1 - u * u));
    const deckY = bankY + archH;
    // Solid granite bridge arch masonry with clear curved canal tunnel beneath!
    const archUnderY = Math.abs(x - icx) <= canalHalfW - 1 ? deckY - 1 : skirtV + 1;
    grid.fillBox(x, archUnderY, bridgeZ - bHalfZ, x, deckY - 1, bridgeZ + bHalfZ, graniteDark);
    grid.fillBox(x, deckY, bridgeZ - bHalfZ, x, deckY, bridgeZ + bHalfZ, graniteLight);
    // Carved granite bridge balustrades along both sides
    for (const side of [-bHalfZ, bHalfZ]) {
      grid.set(x, deckY + 1, bridgeZ + side, graniteLight);
      if (Math.abs(x - icx) % 4 === 0) {
        grid.set(x, deckY + 2, bridgeZ + side, graniteDark);
      }
    }
  }
  // 4 Warm Dusk Bridge Lanterns crowning the Naka-bashi entrance pillars
  for (const lx of [icx - canalHalfW - 3, icx + canalHalfW + 3]) {
    for (const lz of [bridgeZ - bHalfZ, bridgeZ + bHalfZ]) {
      grid.set(lx, bankY + 2, lz, graniteDark);
      grid.set(lx, bankY + 3, lz, lanternWarm);
      grid.set(lx, bankY + 4, lz, graniteLight);
    }
  }

  // 4. Eight Authentic Edo-Period Kurashiki Kura Storehouses & Machiya Townhouses (4 West, 4 East)
  const buildKurashikiBuilding = (opts: {
    x0: number;
    x1: number;
    z0: number;
    z1: number;
    wallH: number;
    roofL: number;
    canalFaceX: number;
    ridgeAxis: 'x' | 'z';
    isKura: boolean;
    norenMat?: number;
  }) => {
    const { x0, x1, z0, z1, wallH, roofL, canalFaceX, ridgeAxis, isKura, norenMat } = opts;
    const wy0 = bankY + 1;
    const wy1 = Math.min(topV - roofL, wy0 + wallH - 1);
    const midY = wy0 + Math.max(3, Math.floor((wy1 - wy0 + 1) * 0.48));
    const faceDir = canalFaceX === x1 ? 1 : -1;

    // Main gleaming white lime-plaster storehouse/townhouse mass
    grid.fillBox(x0, wy0, z0, x1, wy1, z1, plasterWhite);

    if (isKura) {
      // Unmistakable Kurashiki Namako-kabe lower wainscoting (crisp black tile + raised white lime mortar grid!)
      grid.fillBox(x0, wy0, z0, x1, midY, z1, namakoBlack);
      for (let y = wy0; y <= midY; y += 2) {
        grid.fillBox(x0, y, z0, x1, y, z1, plasterWhite);
      }
      for (let z = z0 + 1; z <= z1 - 1; z += 3) {
        grid.fillBox(canalFaceX, wy0, z, canalFaceX, midY, z, plasterWhite);
      }
      for (let x = x0 + 1; x <= x1 - 1; x += 3) {
        grid.fillBox(x, wy0, z0, x, midY, z0, plasterWhite);
        grid.fillBox(x, wy0, z1, x, midY, z1, plasterWhite);
      }
      // Small barred Edo kura upper lattice windows glowing softly at dusk
      for (let z = z0 + 4; z <= z1 - 4; z += 6) {
        grid.fillBox(canalFaceX, midY + 2, z, canalFaceX, midY + 3, z + 1, woodCharred);
        grid.set(canalFaceX, midY + 2, z, winWarm);
      }
    } else {
      // Edo Machiya townhouse with dark timber lattice (`koushi`) storefront & warm glowing shoji!
      grid.fillBox(x0, wy0, z0, x1, midY, z1, woodCharred);
      for (let z = z0 + 2; z <= z1 - 2; z += 3) {
        grid.fillBox(canalFaceX, wy0 + 1, z, canalFaceX, midY - 1, z + 1, winWarm);
      }
      // Upper lattice frieze & warm amber shoji bay
      for (let z = z0 + 3; z <= z1 - 3; z += 5) {
        grid.fillBox(canalFaceX, midY + 2, z, canalFaceX, wy1 - 1, z + 2, woodAged);
        grid.fillBox(canalFaceX, midY + 2, z + 1, canalFaceX, midY + 3, z + 1, winWarm);
      }
      // Hanging traditional shop noren curtain beside entrance
      if (norenMat !== undefined) {
        const mz = Math.round((z0 + z1) * 0.5);
        grid.fillBox(canalFaceX + faceDir, wy0 + 2, mz - 2, canalFaceX + faceDir, wy0 + 3, mz + 1, norenMat);
      }
    }

    // Projecting dark kawara `hisashi` ground-floor eave overhang + warm glowing paper `chochin` lanterns!
    const eaveX = canalFaceX + faceDir;
    grid.fillBox(eaveX, midY + 1, z0, eaveX, midY + 1, z1, tileBase);
    grid.fillBox(eaveX + faceDir, midY, z0, eaveX + faceDir, midY, z1, tileHigh);
    grid.set(eaveX + faceDir, midY - 1, z0 + 4, lanternWarm);
    grid.set(eaveX + faceDir, midY - 1, z1 - 4, lanternWarm);

    // Deep charcoal Kawara tiled gabled roof with crisp white lime-plaster ridge beam (`shikkui`)
    const rcx = (x0 + x1) * 0.5;
    const rcz = (z0 + z1) * 0.5;
    const halfW = (x1 - x0) * 0.5 + 1.4;
    const halfD = (z1 - z0) * 0.5 + 1.4;
    fillSteppedJapaneseRoof(grid, rcx + 0.5, rcz + 0.5, wy1, halfW, halfD, roofL, tileBase, plasterWhite, {
      ridgeAxis,
      ridgeLenRatio: 0.72,
      cornerFlare: 0,
      shrinkEnd: 0.9,
    });
    // Crisp white plaster gable end accents when gable faces the canal (`ridgeAxis === 'x'`)
    if (ridgeAxis === 'x') {
      const gz0 = Math.round(rcz - halfD * 0.45);
      const gz1 = Math.round(rcz + halfD * 0.45);
      grid.fillBox(canalFaceX, wy1 + 1, gz0, canalFaceX, wy1 + Math.max(1, roofL - 2), gz1, plasterWhite);
    }
  };

  // West Bank 4 Storehouses & Townhouses (x = 2..20, canal facade at x = 20)
  buildKurashikiBuilding({ x0: 2, x1: 20, z0: 6, z1: 30, wallH: 11, roofL: 5, canalFaceX: 20, ridgeAxis: 'z', isKura: true }); // Flagship 14.0 m Kura!
  buildKurashikiBuilding({ x0: 4, x1: 20, z0: 34, z1: 57, wallH: 7, roofL: 4, canalFaceX: 20, ridgeAxis: 'z', isKura: false, norenMat: norenIndigo });
  buildKurashikiBuilding({ x0: 2, x1: 20, z0: 61, z1: 87, wallH: 9, roofL: 5, canalFaceX: 20, ridgeAxis: 'x', isKura: true });
  buildKurashikiBuilding({ x0: 3, x1: 20, z0: 92, z1: 120, wallH: 8, roofL: 4, canalFaceX: 20, ridgeAxis: 'z', isKura: true });

  // East Bank 4 Storehouses & Townhouses (x = 56..74, canal facade at x = 56)
  buildKurashikiBuilding({ x0: 56, x1: 74, z0: 8, z1: 32, wallH: 8, roofL: 4, canalFaceX: 56, ridgeAxis: 'x', isKura: true });
  buildKurashikiBuilding({ x0: 56, x1: 72, z0: 36, z1: 60, wallH: 7, roofL: 4, canalFaceX: 56, ridgeAxis: 'z', isKura: false, norenMat: norenRed });
  buildKurashikiBuilding({ x0: 56, x1: 74, z0: 64, z1: 91, wallH: 11, roofL: 5, canalFaceX: 56, ridgeAxis: 'z', isKura: true }); // Flagship 14.0 m Hon-Kura!
  buildKurashikiBuilding({ x0: 56, x1: 73, z0: 96, z1: 122, wallH: 8, roofL: 4, canalFaceX: 56, ridgeAxis: 'z', isKura: false, norenMat: norenIndigo });

  // 5. Graceful Rows of Weeping Willows (`Yanagi`) Leaning Over BOTH Granite Embankments
  const plantCanalWillow = (wx: number, wz: number, leanDirX: 1 | -1) => {
    const by = bankY + 1;
    // Trunk leaning gently over the Kurashiki Canal water
    drawStrut(grid, wx, by, wz, wx + leanDirX * 2, by + 5, wz, 0, bark);
    const cxW = wx + leanDirX * 2;
    const cyW = by + 7;
    grid.fillEllipsoid(cxW + 0.5, cyW, wz + 0.5, 3.6, 2.4, 3.8, (_x, y, _z, d2) =>
      y > cyW + 0.6 ? willowLight : d2 > 0.72 && y < cyW - 0.5 ? willowDark : willowMid,
    );
    // Slender weeping willow curtains draping gracefully toward the water
    for (const [dx, dz, len] of [
      [leanDirX * 2, -2, 5],
      [leanDirX * 3, 0, 6],
      [leanDirX * 2, 2, 5],
      [0, -3, 4],
      [0, 3, 4],
    ] as const) {
      grid.fillBox(cxW + dx, cyW - len, wz + dz, cxW + dx, cyW - 1, wz + dz, willowMid);
    }
  };
  for (const wz of [16, 44, 88, 114]) {
    plantCanalWillow(icx - canalHalfW - 2, wz, 1);
    plantCanalWillow(icx + canalHalfW + 2, wz, -1);
  }

  // Subtle seasonal courtyard deciduous accents tucked in side alleys (fxMode = 5)
  plantSeasonalTree(grid, 17, bankY + 1, 32, 3, 2.6, 2.2, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 59, bankY + 1, 93, 3, 2.6, 2.2, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 12. Izumo Taisha Kaguraden Hall & Great Sacred Shimenawa (24 m, voxelSize = 0.65 m)
// ---------------------------------------------------------------------------

export function buildIzumoTaishaRaw(): RawVoxelMesh {
  const s = 0.65;
  const skirtV = 5; // -3.25 m sacred precinct stone skirt
  const nx = 83; // 53.95 m E-W
  const nz = 97; // 63.05 m N-S
  const topV = skirtV + Math.round(24 / s) - 1; // 37 * 0.65 = 24.05 m (+0.2%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2); // 41
  const icz = Math.floor(nz / 2); // 48
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const gravel = pal.add({ rgb: COL.sacredGravel });
  const stoneLight = pal.add({ rgb: COL.graniteLight });
  const stoneDark = pal.add({ rgb: COL.graniteDark });
  const waterClear = pal.add({ rgb: COL.isuzuRiverClear });
  const hinokiPale = pal.add({ rgb: COL.hinokiPale });
  const hinokiMid = pal.add({ rgb: COL.hinokiMid });
  const hinokiShade = pal.add({ rgb: COL.hinokiShade });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const plasterWhite = pal.add({ rgb: COL.plasterWhite });
  const barkDark = pal.add({ rgb: COL.hiwadabukiDark });
  const barkMid = pal.add({ rgb: COL.hiwadabukiMid });
  const barkEdge = pal.add({ rgb: COL.hiwadabukiEdge });
  const bronzeDark = pal.add({ rgb: COL.bronzeDark });
  const bronzePatina = pal.add({ rgb: COL.bronzePatina });
  const bronzeGold = pal.add({ rgb: COL.sorinBronze });
  const ropeGold = pal.add({ rgb: COL.shimenawaGold });
  const ropeOchre = pal.add({ rgb: COL.shimenawaOchre });
  const ropeShadow = pal.add({ rgb: COL.shimenawaShadow });
  const shojiWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.5 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.65 });
  const treeBark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });
  const pineLight = pal.add({ rgb: COL.pineLight });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Pale Raked Gravel Sacred Courtyard, Flagstone Sando, Akagane Torii & Chozuya
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, gravel);

  // Granite flagstone central approach path (`sando`) leading north to the Kaguraden steps
  grid.fillBox(icx - 5, skirtV, 52, icx + 5, skirtV, nz - 1, stoneLight);
  grid.fillBox(icx - 6, skirtV, 52, icx - 6, skirtV, nz - 1, stoneDark);
  grid.fillBox(icx + 6, skirtV, 52, icx + 6, skirtV, nz - 1, stoneDark);

  // Low timber & white-plaster sacred courtyard enclosure (`tamagaki`) on outer flanks
  for (const fx of [13, nx - 14]) {
    grid.fillBox(fx, skirtV + 1, 56, fx, skirtV + 3, 88, plasterWhite);
    grid.fillBox(fx, skirtV + 4, 56, fx, skirtV + 4, 88, barkDark);
  }

  // Weathered Dark-Bronze `Akagane Torii` standing proudly across the south approach (z = 87)
  const toriiZ = 87;
  const toriiTop = skirtV + 13; // ~8.5 m tall
  grid.fillBox(icx - 7, skirtV + 1, toriiZ, icx - 6, skirtV + 2, toriiZ + 1, stoneDark);
  grid.fillBox(icx + 6, skirtV + 1, toriiZ, icx + 7, skirtV + 2, toriiZ + 1, stoneDark);
  grid.fillBox(icx - 7, skirtV + 3, toriiZ, icx - 6, toriiTop - 1, toriiZ + 1, bronzeDark);
  grid.fillBox(icx + 6, skirtV + 3, toriiZ, icx + 7, toriiTop - 1, toriiZ + 1, bronzeDark);
  grid.fillBox(icx - 10, toriiTop - 3, toriiZ, icx + 10, toriiTop - 3, toriiZ + 1, bronzePatina);
  grid.fillBox(icx - 1, toriiTop - 2, toriiZ, icx + 1, toriiTop - 1, toriiZ + 1, bronzeGold); // central plaque
  grid.fillBox(icx - 11, toriiTop - 1, toriiZ, icx + 11, toriiTop, toriiZ + 1, bronzeDark);
  // Subtle upturned Myojin bronze tips
  grid.fillBox(icx - 12, toriiTop, toriiZ, icx - 11, toriiTop + 1, toriiZ + 1, bronzePatina);
  grid.fillBox(icx + 11, toriiTop, toriiZ, icx + 12, toriiTop + 1, toriiZ + 1, bronzePatina);

  // Traditional Wooden Purification Basin Pavilion (`Chozuya`) on East Courtyard Flank
  const chx = icx + 20;
  const chz = 74;
  grid.fillBox(chx - 4, skirtV + 1, chz - 3, chx + 4, skirtV + 1, chz + 3, stoneLight);
  for (const dx of [-3, 3]) {
    for (const dz of [-2, 2]) {
      grid.fillBox(chx + dx, skirtV + 2, chz + dz, chx + dx, skirtV + 6, chz + dz, hinokiMid);
    }
  }
  // Carved granite water trough filled with clear spring water
  grid.fillBox(chx - 2, skirtV + 2, chz - 1, chx + 2, skirtV + 3, chz + 1, stoneDark);
  grid.fillBox(chx - 1, skirtV + 3, chz, chx + 1, skirtV + 3, chz, waterClear);
  fillSteppedJapaneseRoof(grid, chx + 0.5, chz + 0.5, skirtV + 6, 5.2, 4.2, 3, barkDark, barkEdge, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // Warm Stone Approach Lanterns (`Toro`, emit: 1.65)
  for (const [lx, lz] of [
    [icx - 8, 63],
    [icx + 8, 63],
    [icx - 8, 74],
    [icx + 8, 74],
    [icx - 8, 83],
    [icx + 8, 83],
  ] as const) {
    grid.fillBox(lx, skirtV + 1, lz, lx, skirtV + 3, lz, stoneDark);
    grid.set(lx, skirtV + 4, lz, lanternWarm);
    grid.fillBox(lx - 1, skirtV + 5, lz - 1, lx + 1, skirtV + 5, lz + 1, stoneLight);
  }

  // 2. Monumental Kaguraden Hall (Taisha-zukuri Sanctuary, z = 14..54, up to 24.05 m!)
  const hallZ = 33; // center Z of main sanctuary roof
  const podTop = skirtV + 3; // +1.95 m granite podium
  const floorY = podTop + 1; // +2.60 m elevated hinoki veranda
  const eaveY = toY(10.8); // ~10.8 m deep portico & main eave line

  // Elevated carved granite stone podium & broad central south staircase
  grid.fillBox(icx - 24, skirtV + 1, 16, icx + 24, podTop, 52, stoneLight);
  grid.fillBox(icx - 24, skirtV + 1, 16, icx + 24, skirtV + 1, 52, stoneDark);
  for (let step = 0; step < 4; step++) {
    grid.fillBox(icx - 9, skirtV + 1, 53 + step, icx + 9, podTop - step, 53 + step, stoneLight);
  }
  grid.fillBox(icx - 10, skirtV + 1, 53, icx - 10, podTop + 1, 56, hinokiMid);
  grid.fillBox(icx + 10, skirtV + 1, 53, icx + 10, podTop + 1, 56, hinokiMid);

  // Wrap-around elevated hinoki wooden veranda (`engawa`) & traditional railings (`koran`)
  grid.fillBox(icx - 23, floorY, 17, icx + 23, floorY, 51, hinokiMid);
  for (let x = icx - 23; x <= icx + 23; x++) {
    if (Math.abs(x - icx) > 10) {
      grid.fillBox(x, floorY + 1, 51, x, floorY + 2, 51, hinokiPale);
    }
    grid.fillBox(x, floorY + 1, 17, x, floorY + 2, 17, hinokiPale);
  }
  for (let z = 17; z <= 51; z++) {
    grid.fillBox(icx - 23, floorY + 1, z, icx - 23, floorY + 2, z, hinokiPale);
    grid.fillBox(icx + 23, floorY + 1, z, icx + 23, floorY + 2, z, hinokiPale);
  }

  // Massive unpainted natural Hinoki Cypress portico & colonnade columns (2x2 monumental posts!)
  for (const px of [icx - 22, icx - 12, icx + 11, icx + 21]) {
    grid.fillBox(px, floorY, 49, px + 1, eaveY, 50, hinokiPale);
    grid.fillBox(px, floorY, 18, px + 1, eaveY, 19, hinokiPale);
  }
  for (const pz of [28, 39]) {
    grid.fillBox(icx - 22, floorY, pz, icx - 21, eaveY, pz + 1, hinokiPale);
    grid.fillBox(icx + 21, floorY, pz, icx + 22, eaveY, pz + 1, hinokiPale);
  }
  // Heavy horizontal portico lintel beam carrying the Great Shimenawa
  grid.fillBox(icx - 22, eaveY - 2, 49, icx + 22, eaveY, 50, hinokiMid);

  // Recessed sanctuary core walls with warm softly illuminated Shoji inner sanctum screens (emit: 1.5)
  grid.fillBox(icx - 19, floorY + 1, 20, icx + 19, eaveY, 45, woodCedar);
  grid.fillBox(icx - 19, eaveY - 2, 20, icx + 19, eaveY, 45, plasterWhite);
  // Warm softly illuminated inner sanctum shoji bays across the grand front portico
  for (let x = icx - 16; x <= icx + 14; x += 5) {
    grid.fillBox(x, floorY + 2, 45, x + 3, eaveY - 4, 45, shojiWarm);
  }
  for (let z = 24; z <= 40; z += 5) {
    grid.fillBox(icx - 19, floorY + 2, z, icx - 19, eaveY - 5, z + 2, shojiWarm);
    grid.fillBox(icx + 19, floorY + 2, z, icx + 19, eaveY - 5, z + 2, shojiWarm);
  }

  // 3. Sweeping Steeply Curved Hiwadabuki (Cypress-Bark) Main Roof with Pale-Edged Eaves
  const roofBaseY = eaveY;
  const ridgeBaseY = toY(20.6); // ridge beam starts ~20.6 m
  const roofLayers = ridgeBaseY - roofBaseY;
  for (let l = 0; l < roofLayers; l++) {
    const t = l / Math.max(1, roofLayers - 1);
    // Concave Taisha-zukuri steepening curve: wide sweeping eaves flaring gracefully outward
    const curve = Math.pow(1 - t, 1.38);
    const rx = Math.round(17 + 12 * curve);
    const rz = Math.max(2, Math.round(2 + 20 * curve));
    const y = roofBaseY + l;
    const mat = l % 3 === 0 ? barkMid : barkDark;
    grid.fillBox(icx - rx, y, hallZ - rz, icx + rx, y, hallZ + rz, mat);
    // Crisp thick pale-edged stacked cypress-bark eave trim (signature Izumo Taisha detail!)
    if (l <= 1) {
      grid.fillBox(icx - rx, y, hallZ + rz, icx + rx, y, hallZ + rz, barkEdge);
      grid.fillBox(icx - rx, y, hallZ - rz, icx + rx, y, hallZ - rz, barkEdge);
      grid.fillBox(icx - rx, y, hallZ - rz, icx - rx, y, hallZ + rz, barkEdge);
      grid.fillBox(icx + rx, y, hallZ - rz, icx + rx, y, hallZ + rz, barkEdge);
    }
    // Gable rake white/pale bark edge on ±X gable ends
    grid.set(icx - rx, y, hallZ - rz, barkEdge);
    grid.set(icx - rx, y, hallZ + rz, barkEdge);
    grid.set(icx + rx, y, hallZ - rz, barkEdge);
    grid.set(icx + rx, y, hallZ + rz, barkEdge);
  }

  // Monumental Projecting Front Entrance Gable (`Chidori-hafu` / Grand Portico Gable facing +Z!)
  const gableBaseY = eaveY;
  const gableLayers = Math.max(8, Math.round(roofLayers * 0.78));
  for (let l = 0; l < gableLayers; l++) {
    const t = l / Math.max(1, gableLayers - 1);
    const halfSpan = Math.max(1, Math.round(16 * (1 - t * 0.92)));
    const y = gableBaseY + l;
    // Projecting front gable roof mass (z = 44..55)
    grid.fillBox(icx - halfSpan, y, 44, icx + halfSpan, y, 55, l % 2 === 0 ? barkDark : barkMid);
    // Recessed warm hinoki & white-plaster gable tympanum inside the front triangle
    if (halfSpan >= 3 && l >= 1 && l <= gableLayers - 3) {
      grid.fillBox(icx - halfSpan + 2, y, 53, icx + halfSpan - 2, y, 54, l % 2 === 0 ? hinokiMid : plasterWhite);
    }
    // Crisp thick pale-edged stacked bark rake boards framing the iconic front triangle!
    grid.fillBox(icx - halfSpan, y, 54, icx - halfSpan + 1, y, 55, barkEdge);
    grid.fillBox(icx + halfSpan - 1, y, 54, icx + halfSpan, y, 55, barkEdge);
  }
  // Front portico ridge beam extending back into the main roof
  grid.fillBox(icx - 1, gableBaseY + gableLayers, 38, icx + 1, gableBaseY + gableLayers + 1, 56, bronzeDark);
  grid.set(icx, gableBaseY + gableLayers + 1, 56, bronzeGold);

  // Heavy Main Ridge Box (`Mune`) with Bronze Cap
  grid.fillBox(icx - 17, ridgeBaseY, hallZ - 1, icx + 17, ridgeBaseY + 1, hallZ + 1, hinokiShade);
  grid.fillBox(icx - 18, ridgeBaseY + 2, hallZ - 1, icx + 18, ridgeBaseY + 2, hallZ + 1, bronzeDark);

  // 4. Towering Iconic Crossed `Chigi` (X-shaped Roof Finials soaring to 24.05 m!) & 3 Cylindrical `Katsuogi`
  for (const chigiX of [icx - 15, icx + 15]) {
    // Dramatic crossed X-shaped hinoki Chigi timber blades rising cleanly to topV (24.05 m exact!)
    drawStrut(grid, chigiX, ridgeBaseY - 4, hallZ - 5, chigiX, topV, hallZ + 4, 0, hinokiPale);
    drawStrut(grid, chigiX, ridgeBaseY - 4, hallZ + 5, chigiX, topV, hallZ - 4, 0, hinokiPale);
    // Thicken inner face & bronze decorative collar caps at the soaring tips
    drawStrut(grid, chigiX + (chigiX < icx ? 1 : -1), ridgeBaseY - 3, hallZ - 4, chigiX + (chigiX < icx ? 1 : -1), topV - 1, hallZ + 3, 0, hinokiMid);
    drawStrut(grid, chigiX + (chigiX < icx ? 1 : -1), ridgeBaseY - 3, hallZ + 4, chigiX + (chigiX < icx ? 1 : -1), topV - 1, hallZ - 3, 0, hinokiMid);
    grid.set(chigiX, topV, hallZ + 4, bronzeGold);
    grid.set(chigiX, topV, hallZ - 4, bronzeGold);
  }

  // Three thick horizontal cylindrical `Katsuogi` roof logs aligned transversely along the ridge
  for (const kx of [icx - 7, icx, icx + 7]) {
    grid.fillBox(kx - 1, ridgeBaseY + 3, hallZ - 3, kx + 1, ridgeBaseY + 4, hallZ + 3, hinokiPale);
    // Dark bronze end-caps & center collar band
    grid.fillBox(kx - 1, ridgeBaseY + 3, hallZ - 3, kx + 1, ridgeBaseY + 4, hallZ - 3, bronzeDark);
    grid.fillBox(kx - 1, ridgeBaseY + 3, hallZ + 3, kx + 1, ridgeBaseY + 4, hallZ + 3, bronzeDark);
    grid.fillBox(kx - 1, ridgeBaseY + 4, hallZ, kx + 1, ridgeBaseY + 4, hallZ, bronzeGold);
  }

  // 5. The Legendary Great Shimenawa (~14 m Wide Braided Golden-Straw Sacred Rope across Front Portico!)
  const shimHalfW = 11; // 23 voxels = 14.95 m wide across the central portico bay!
  const shimBaseY = eaveY - 4; // suspended cleanly beneath the grand portico gable
  const shimZ = 51;
  for (let dx = -shimHalfW; dx <= shimHalfW; dx++) {
    const u = dx / shimHalfW; // -1..+1
    const thickness = Math.max(0, Math.round(1.6 * (1 - 0.55 * u * u))); // thickest at center (3-4 voxels!)
    const sag = Math.round(1.4 * (1 - u * u));
    const cyR = shimBaseY - sag;
    const x = icx + dx;
    for (let dy = -thickness; dy <= thickness; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (Math.abs(dy) === thickness && Math.abs(dz) === 1 && thickness >= 1) continue;
        // Diagonal golden-straw braid twist texture
        const twist = ((dx + dy * 2 + dz + 64) % 4);
        const mat = dy < 0 ? ropeShadow : twist === 0 ? ropeOchre : ropeGold;
        grid.set(x, cyR + dy, shimZ + dz, mat);
      }
    }
  }
  // 3 Dramatic Hanging Twisted Rope Tassels (`shime-no-ko`) beneath the Great Shimenawa
  for (const tdx of [-6, 0, 6]) {
    const tx = icx + tdx;
    const tyTop = shimBaseY - (tdx === 0 ? 3 : 2);
    grid.fillBox(tx - 1, tyTop - 1, shimZ, tx + 1, tyTop, shimZ + 1, ropeOchre);
    grid.fillBox(tx, tyTop - 3, shimZ, tx, tyTop - 1, shimZ + 1, ropeGold);
    grid.set(tx, tyTop - 4, shimZ + 1, ropeShadow);
  }
  // 4 Crisp White Zigzag Paper `Shide` Pendants hanging boldly in front of the golden rope
  for (const sdx of [-9, -3, 3, 9]) {
    const sx = icx + sdx;
    const syTop = shimBaseY - (Math.abs(sdx) <= 3 ? 2 : 1);
    grid.set(sx, syTop, shimZ + 2, plasterWhite);
    grid.set(sx + 1, syTop - 1, shimZ + 2, plasterWhite);
    grid.set(sx, syTop - 2, shimZ + 2, plasterWhite);
    grid.set(sx + 1, syTop - 3, shimZ + 2, plasterWhite);
  }

  // 6. Lush Ancient Coastal Black Pines (layered evergreen kuromatsu pads) & Seasonal Accents (fxMode = 5)
  const plantCoastalPine = (px: number, pz: number, trunkH: number, crownR: number) => {
    const by = skirtV + 1;
    grid.fillBox(px, by, pz, px + 1, by + trunkH, pz + 1, treeBark);
    const r0 = Math.max(3, Math.round(crownR));
    const r1 = Math.max(2, r0 - 1);
    const r2 = Math.max(1, r0 - 2);
    const cy = by + trunkH;
    // Layered flat-topped Japanese coastal black pine (`kuromatsu`) bough tiers (greedy-friendly & iconic!)
    grid.fillBox(px - r0 + 1, cy - 1, pz - r0 + 1, px + r0, cy, pz + r0, pineDark);
    grid.fillBox(px - r0 + 2, cy + 1, pz - r0 + 2, px + r0 - 1, cy + 2, pz + r0 - 1, pineMid);
    grid.fillBox(px - r1 + 1, cy + 3, pz - r1 + 1, px + r1, cy + 4, pz + r1, pineMid);
    grid.fillBox(px - r2 + 1, cy + 5, pz - r2 + 1, px + r2, cy + 6, pz + r2, pineLight);
  };
  for (const [px, pz, h, r] of [
    [8, 6, 13, 5],
    [22, 5, 14, 5],
    [40, 4, 15, 5],
    [58, 5, 14, 5],
    [73, 6, 13, 5],
    [6, 28, 12, 4],
    [75, 28, 12, 4],
    [6, 48, 11, 4],
    [75, 48, 11, 4],
  ] as const) {
    plantCoastalPine(px, pz, h, r);
  }

  // Seasonal Sakura / Maple Trees flanking the front gravel sanctuary plaza (fxMode = 5)
  for (const [sx, sz] of [
    [9, 64],
    [73, 64],
    [10, 82],
    [72, 82],
  ] as const) {
    plantSeasonalTree(grid, sx, skirtV + 1, sz, 5, 3.6, 2.8, treeBark, leafDark, leafMid, leafLight);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 13. Kumamoto Castle Main Keep, Small Keep & Musha-gaeshi Ramparts (46 m, voxelSize = 0.85 m)
// ---------------------------------------------------------------------------

export function buildKumamotoCastleRaw(): RawVoxelMesh {
  const s = 0.85;
  const skirtV = 4; // -3.40 m deep basalt rampart foundation skirt
  const nx = 93; // 79.05 m E-W
  const nz = 87; // 73.95 m N-S
  const topV = skirtV + Math.round(46 / s) - 1; // 54 * 0.85 = 45.90 m (-0.2%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2); // 46
  const icz = Math.floor(nz / 2); // 43
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL.basaltDark });
  const basaltMid = pal.add({ rgb: COL.basaltMid });
  const basaltQuoin = pal.add({ rgb: COL.basaltQuoin });
  const gravel = pal.add({ rgb: COL.sacredGravel });
  const cobble = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const crowBlack = pal.add({ rgb: COL.crowBlack });
  const plasterWhite = pal.add({ rgb: COL.plasterWhite });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const gold = pal.add({ rgb: COL.shachihokoGold });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.75 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const uplightWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.65 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });
  const pineLight = pal.add({ rgb: COL.pineLight });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. South Plaza Foundation & Curved Dark-Basalt `Musha-gaeshi` ("Warrior-Repelling") Stone Ramparts
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, basaltDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, gravel);

  /**
   * Authentic concave fan-curve `musha-gaeshi` (ogi-no-kobai) dark basalt stone bastion
   * flaring gracefully outward near the base and steepening nearly vertical toward the parapet,
   * framed with crisp interlocking pale-charcoal corner quoins (`sangi-zumi`).
   */
  const fillMushaGaeshi = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    yStart: number,
    yEnd: number,
    maxFlare: number,
  ) => {
    for (let y = yStart; y <= yEnd; y++) {
      const t = (y - yStart) / Math.max(1, yEnd - yStart);
      const inset = Math.round(maxFlare * (1 - Math.pow(1 - t, 2.25)));
      const ax = x0 + inset;
      const bx = x1 - inset;
      const az = z0 + inset;
      const bz = z1 - inset;
      if (ax >= bx || az >= bz) continue;
      const courseMat = y % 3 === 0 ? basaltDark : basaltMid;
      grid.fillBox(ax, y, az, bx, y, bz, courseMat);

      // Interlocking `sangi-zumi` corner quoins alternating long/short arms at all 4 bastion corners
      const longX = y % 2 === 0 ? 2 : 1;
      const longZ = y % 2 === 0 ? 1 : 2;
      for (const [cxQ, sx] of [
        [ax, 1],
        [bx, -1],
      ] as const) {
        for (const [czQ, sz] of [
          [az, 1],
          [bz, -1],
        ] as const) {
          grid.fillBox(cxQ, y, czQ, cxQ + sx * longX, y, czQ, basaltQuoin);
          grid.fillBox(cxQ, y, czQ, cxQ, y, czQ + sz * longZ, basaltQuoin);
        }
      }
    }
  };

  // Outer Bailey Lower Musha-gaeshi Terrace (~6.8 m high) framing the south approach courtyard
  const baileyTop = toY(6.8);
  fillMushaGaeshi(5, 6, nx - 6, icz + 22, skirtV, baileyTop, 4);
  grid.fillBox(10, baileyTop, 11, nx - 11, baileyTop, icz + 17, cobble);

  // Grand stone approach ramp & fortified stair cutting up the front south bailey wall (+Z)
  for (let step = 0; step <= baileyTop - skirtV; step++) {
    const zStep = icz + 26 - step;
    grid.fillBox(icx - 5, skirtV, zStep, icx + 5, skirtV + step, zStep + 1, cobble);
    grid.fillBox(icx - 6, skirtV, zStep, icx - 6, skirtV + step + 1, zStep + 1, basaltQuoin);
    grid.fillBox(icx + 6, skirtV, zStep, icx + 6, skirtV + step + 1, zStep + 1, basaltQuoin);
  }

  // Monumental Main Keep Musha-gaeshi Bastion (~15.3 m tall, slightly right +X!)
  const kx = icx + 11; // 57
  const kz = icz - 5;  // 38
  const mainBaseTop = toY(15.3);
  fillMushaGaeshi(kx - 21, kz - 19, kx + 21, kz + 19, skirtV, mainBaseTop, 7);

  // Small Keep (`Sho-tenshu`) Musha-gaeshi Bastion (~14.4 m tall, slightly left -X!)
  const skx = icx - 16; // 30
  const skz = icz - 8;  // 35
  const smallBaseTop = toY(14.4);
  fillMushaGaeshi(skx - 15, skz - 14, skx + 15, skz + 14, skirtV, smallBaseTop, 6);

  // Warm architectural uplight fixtures tucked neatly along the monumental curved basalt ramparts
  for (const [ux, uy, uz] of [
    [kx - 15, baileyTop + 1, kz + 18],
    [kx, baileyTop + 1, kz + 18],
    [kx + 15, baileyTop + 1, kz + 18],
    [skx - 9, baileyTop + 1, skz + 13],
    [skx + 6, baileyTop + 1, skz + 13],
    [16, skirtV + 1, icz + 22],
    [nx - 17, skirtV + 1, icz + 22],
  ] as const) {
    grid.set(ux, uy, uz, uplightWarm);
  }

  // Helper to sculpt one Kumamoto black-armored tier (charred cedar clapboard + crisp white eaves/window trim)
  const fillKumamotoTier = (
    cxT: number,
    czT: number,
    y0: number,
    y1: number,
    hx: number,
    hz: number,
    allWhiteWatchtower: boolean,
    litWindows: boolean,
  ) => {
    if (allWhiteWatchtower) {
      // Gleaming white lime-plaster upper watchtower tier (`tenboshitsu`)
      grid.fillBox(cxT - hx, y0, czT - hz, cxT + hx, y1, czT + hz, plasterWhite);
      grid.fillBox(cxT - hx, y0, czT - hz, cxT + hx, y0, czT + hz, woodCharred);
      const wy = Math.min(y1 - 1, y0 + 2);
      for (let dx = -hx + 2; dx <= hx - 2; dx += 2) {
        grid.fillBox(cxT + dx, wy, czT + hz, cxT + dx, wy + 1, czT + hz, litWindows ? winWarm : crowBlack);
        grid.fillBox(cxT + dx, wy, czT - hz, cxT + dx, wy + 1, czT - hz, litWindows ? winWarm : crowBlack);
      }
      for (let dz = -hz + 2; dz <= hz - 2; dz += 2) {
        grid.fillBox(cxT - hx, wy, czT + dz, cxT - hx, wy + 1, czT + dz, litWindows ? winWarm : crowBlack);
        grid.fillBox(cxT + hx, wy, czT + dz, cxT + hx, wy + 1, czT + dz, litWindows ? winWarm : crowBlack);
      }
      return;
    }

    // Bold black charred-cedar clapboard lower story + crisp white lime-plaster top frieze
    grid.fillBox(cxT - hx, y0, czT - hz, cxT + hx, y1, czT + hz, crowBlack);
    grid.fillBox(cxT - hx, y1, czT - hz, cxT + hx, y1, czT + hz, plasterWhite);
    const winY = Math.max(y0 + 1, y1 - 2);
    for (let dx = -hx + 2; dx <= hx - 2; dx += 3) {
      grid.set(cxT + dx, winY, czT + hz, litWindows ? winWarm : plasterWhite);
      grid.set(cxT + dx, winY, czT - hz, litWindows ? winWarm : plasterWhite);
    }
    for (let dz = -hz + 2; dz <= hz - 2; dz += 3) {
      grid.set(cxT - hx, winY, czT + dz, litWindows ? winWarm : plasterWhite);
      grid.set(cxT + hx, winY, czT + dz, litWindows ? winWarm : plasterWhite);
    }
  };

  // 2. Iconic Black-Armored Main Keep (`Dai-tenshu`, rising from 15.3 m to 45.90 m!)
  // Signature overhanging `ishi-otoshi` black timber collar around the top of the basalt rampart
  grid.fillBox(kx - 15, mainBaseTop + 1, kz - 13, kx + 15, mainBaseTop + 2, kz + 13, woodCharred);

  const mainTiers = [
    { y0: 15.3, y1: 20.6, hx: 14, hz: 12, eaveX: 17.6, eaveZ: 15.6, roofL: 3, white: false, lit: false, karahafu: true, chidori: false },
    { y0: 20.6, y1: 25.4, hx: 12, hz: 10, eaveX: 15.4, eaveZ: 13.4, roofL: 3, white: false, lit: false, karahafu: false, chidori: true },
    { y0: 25.4, y1: 29.8, hx: 10, hz: 8, eaveX: 13.2, eaveZ: 11.2, roofL: 3, white: false, lit: true, karahafu: false, chidori: true },
    { y0: 29.8, y1: 33.8, hx: 8, hz: 7, eaveX: 11.0, eaveZ: 9.8, roofL: 2, white: false, lit: true, karahafu: false, chidori: false },
    { y0: 33.8, y1: 39.0, hx: 7, hz: 6, eaveX: 9.8, eaveZ: 8.6, roofL: 0, white: true, lit: true, karahafu: false, chidori: false },
  ] as const;

  for (const tr of mainTiers) {
    const vy0 = toY(tr.y0);
    const vy1 = toY(tr.y1);
    fillKumamotoTier(kx, kz, vy0, vy1, tr.hx, tr.hz, tr.white, tr.lit);
    if (tr.roofL > 0) {
      fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, vy1 - 1, tr.eaveX, tr.eaveZ, tr.roofL, tileBase, plasterWhite, {
        skipRidge: true,
        cornerFlare: 1,
        shrinkEnd: 0.28,
      });
    }
    // Projecting curved cusped `Karahafu` gable over the main south entrance facade
    if (tr.karahafu) {
      const ky = vy1;
      grid.fillBox(kx - 5, ky, kz + tr.hz + 1, kx + 5, ky + 1, kz + tr.hz + 3, plasterWhite);
      grid.fillBox(kx - 6, ky + 1, kz + tr.hz + 2, kx + 6, ky + 1, kz + tr.hz + 4, tileBase);
      grid.fillBox(kx - 4, ky + 2, kz + tr.hz + 1, kx + 4, ky + 2, kz + tr.hz + 4, tileHigh);
      grid.fillBox(kx - 2, ky + 3, kz + tr.hz + 1, kx + 2, ky + 3, kz + tr.hz + 4, plasterWhite);
      grid.set(kx, ky + 1, kz + tr.hz + 3, gold);
    }
    // Bold projecting triangular `Chidori-hafu` dormer gables on south, north & east faces
    if (tr.chidori) {
      const span = Math.max(3, Math.round(tr.hx * 0.44));
      fillDormerGable(grid, kx, kz + tr.hz + 2, vy1, span, 2, 'z', 1, plasterWhite, tileHigh, gold);
      fillDormerGable(grid, kx, kz - tr.hz - 2, vy1, span, 2, 'z', -1, plasterWhite, tileHigh);
      fillDormerGable(grid, kx + tr.hx + 2, kz, vy1, Math.max(3, span - 1), 2, 'x', 1, plasterWhite, tileHigh);
    }
  }

  // Grand top sweeping dark kawara hip-and-gable roof + crisp white ridge + golden Shachihoko reaching topV (45.90 m!)
  const topRoofY = toY(38.8);
  const topRoofL = 5;
  fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, topRoofY, 10.2, 8.6, topRoofL, tileBase, plasterWhite, {
    ridgeLenRatio: 0.5,
    cornerFlare: 1,
    shrinkEnd: 0.88,
  });
  const ridgeY = topRoofY + topRoofL;
  const ridgeHalf = Math.max(4, Math.round(10.2 * 0.5));
  grid.fillBox(kx - ridgeHalf, ridgeY, kz, kx + ridgeHalf, ridgeY, kz, plasterWhite);
  for (const side of [-1, 1]) {
    const sx = kx + side * ridgeHalf;
    for (let y = ridgeY + 1; y <= topV; y++) {
      grid.set(sx, y, kz, y >= topV - 1 ? goldGlow : gold);
    }
    if (ridgeY + 2 <= topV) grid.set(sx + side, ridgeY + 2, kz, goldGlow);
  }

  // 3. Connected Small Keep (`Sho-tenshu`, ~34.0 m total) + Fortified Connecting Corridor
  // White-and-black fortified bridge-corridor (`watari-yagura`) linking Small Keep & Main Keep
  grid.fillBox(skx + 8, smallBaseTop - 2, kz - 4, kx - 13, smallBaseTop, kz + 2, basaltMid);
  grid.fillBox(skx + 8, smallBaseTop + 1, kz - 3, kx - 13, smallBaseTop + 4, kz + 1, crowBlack);
  grid.fillBox(skx + 8, smallBaseTop + 4, kz - 3, kx - 13, smallBaseTop + 4, kz + 1, plasterWhite);
  grid.fillBox(skx + 8, smallBaseTop + 5, kz - 4, kx - 13, smallBaseTop + 5, kz + 2, tileBase);
  grid.fillBox(skx + 8, smallBaseTop + 6, kz - 1, kx - 13, smallBaseTop + 6, kz - 1, plasterWhite);

  const smallTiers = [
    { y0: 14.4, y1: 19.6, hx: 9, hz: 8, eaveX: 11.8, eaveZ: 10.8, roofL: 3, white: false, lit: false },
    { y0: 19.6, y1: 24.4, hx: 7, hz: 6, eaveX: 9.8, eaveZ: 8.8, roofL: 2, white: false, lit: true },
    { y0: 24.4, y1: 29.2, hx: 6, hz: 5, eaveX: 8.4, eaveZ: 7.4, roofL: 0, white: true, lit: true },
  ] as const;
  for (let i = 0; i < smallTiers.length; i++) {
    const tr = smallTiers[i];
    const vy0 = toY(tr.y0);
    const vy1 = toY(tr.y1);
    fillKumamotoTier(skx, skz, vy0, vy1, tr.hx, tr.hz, tr.white, tr.lit);
    if (tr.roofL > 0) {
      fillSteppedJapaneseRoof(grid, skx + 0.5, skz + 0.5, vy1 - 1, tr.eaveX, tr.eaveZ, tr.roofL, tileBase, plasterWhite, {
        skipRidge: true,
        cornerFlare: 1,
        shrinkEnd: 0.28,
      });
    }
    if (i === 0) {
      fillDormerGable(grid, skx, skz + tr.hz + 2, vy1, 3, 2, 'z', 1, plasterWhite, tileHigh);
    }
  }
  const skTopRoofY = toY(29.0);
  fillSteppedJapaneseRoof(grid, skx + 0.5, skz + 0.5, skTopRoofY, 8.6, 7.4, 4, tileBase, plasterWhite, {
    ridgeLenRatio: 0.48,
    cornerFlare: 1,
  });
  grid.set(skx - 4, skTopRoofY + 5, skz, gold);
  grid.set(skx + 4, skTopRoofY + 5, skz, gold);

  // 4. Flanking Fortified Bailey Wall (`Dobei`) & Front-West Multi-Tier `Uto-style Yagura` Turret (~22 m)
  const wallZ = icz + 17;
  // Fortified black-and-white castle wall along the south rampart edge (broken cleanly for the central stair)
  for (const [wx0, wx1] of [
    [11, icx - 7],
    [icx + 7, nx - 12],
  ] as const) {
    grid.fillBox(wx0, baileyTop + 1, wallZ, wx1, baileyTop + 2, wallZ, crowBlack);
    grid.fillBox(wx0, baileyTop + 3, wallZ, wx1, baileyTop + 3, wallZ, plasterWhite);
    grid.fillBox(wx0, baileyTop + 4, wallZ - 1, wx1, baileyTop + 4, wallZ + 1, tileBase);
  }
  // Iconic 2-tier Corner Yagura Turret anchoring the front-west bailey corner
  const yx = 17;
  const yz = icz + 13;
  const y1Top = baileyTop + 6;
  const y2Top = baileyTop + 11;
  fillKumamotoTier(yx, yz, baileyTop + 1, y1Top, 6, 5, false, false);
  fillSteppedJapaneseRoof(grid, yx + 0.5, yz + 0.5, y1Top - 1, 8.2, 7.2, 2, tileBase, plasterWhite, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.25,
  });
  fillKumamotoTier(yx, yz, y1Top + 1, y2Top, 4, 4, true, true);
  fillSteppedJapaneseRoof(grid, yx + 0.5, yz + 0.5, y2Top, 6.2, 5.8, 3, tileBase, plasterWhite, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });

  // 5. Lush Seasonal Sakura / Autumn Trees (fxMode = 5) & Castle Pines framing the South Plaza
  for (const [tx, tz] of [
    [12, icz + 31],
    [26, icz + 33],
    [icx + 14, icz + 31],
    [nx - 14, icz + 29],
    [nx - 11, icz + 8],
    [10, icz - 12],
  ] as const) {
    plantSeasonalTree(grid, tx, skirtV + 1, tz, 4, 3.8, 3.0, bark, leafDark, leafMid, leafLight);
  }
  // Two dark evergreen castle pines flanking the inner south courtyard
  for (const [px, pz] of [
    [nx - 16, icz + 11],
    [32, icz + 11],
  ] as const) {
    grid.fillBox(px, baileyTop + 1, pz, px, baileyTop + 5, pz, bark);
    grid.fillEllipsoid(px + 0.5, baileyTop + 7, pz + 0.5, 3.4, 2.2, 3.4, (_x, y, _z, d2) =>
      y > baileyTop + 7.5 ? pineLight : d2 > 0.7 ? pineDark : pineMid,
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
// 14. Tsunoshima Ohashi Scenic Emerald Sea Bridge & Hatoshima Islet (28 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

export function buildTsunoshimaBridgeRaw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 4; // -8.00 m marine pier seabed plunge
  const nx = 341; // 682 m long hero emerald-sea bridge!
  const nz = 45;  // 90 m wide coastal corridor
  const topV = skirtV + Math.round(28 / s) - 1; // 14 * 2.0 = 28.00 m exact!
  const ny = topV + 2; // 19
  const icx = Math.floor(nx / 2); // 170
  const icz = Math.floor(nz / 2); // 22
  const cx = icx + 0.5;
  const cz = icz + 0.5;
  const bridgeZ = 17; // shifted slightly north (-Z) to showcase Hatoshima Islet on +Z!

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const bridgeWhite = pal.add({ rgb: COL.bridgeWhite });
  const bridgeGirder = pal.add({ rgb: COL.bridgeGirder });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const asphalt = pal.add({ rgb: VOXEL_PALETTE.asphalt });
  const laneMark = pal.add({ rgb: VOXEL_PALETTE.laneMark });
  const graniteLight = pal.add({ rgb: COL.graniteLight });
  const basaltDark = pal.add({ rgb: COL.basaltDark });
  const basaltMid = pal.add({ rgb: COL.basaltMid });
  const sandPale = pal.add({ rgb: COL.sandPale });
  const lampGlow = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 1.85 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const pineDark = pal.add({ rgb: COL.pineDark });
  const pineMid = pal.add({ rgb: COL.pineMid });
  const pineLight = pal.add({ rgb: COL.pineLight });

  // Smooth central shipping-channel arch profile: 8 m ends -> 22 m central arch (28 m top of light masts!)
  const deckYAtX = (x: number): number => {
    const u = (x - icx) / 88;
    if (Math.abs(u) >= 1) return skirtV + 3; // y = 7 -> +8.0 m deck top
    const arch = Math.pow(0.5 * (1 + Math.cos(Math.PI * u)), 1.35);
    return skirtV + 3 + Math.round(7 * arch); // peaks at y = 14 -> +22.0 m deck top!
  };

  // 1. Rocky Hatoshima Islet (+Z side) rising directly out of the animated planar-reflective sea
  // (avoid placing a coplanar voxel water slab at Y = 0.0 m which Z-fights with the ocean & reflection plane).
  const hatoX = icx + 62; // 232
  const hatoZ = bridgeZ + 14; // 31
  // Submerged basalt shelf beneath Hatoshima Islet (-8 m..-2 m) so the island anchors solidly into the seabed
  grid.fillEllipsoid(hatoX, skirtV - 2.2, hatoZ, 15.5, 2.0, 8.2, basaltDark);

  // Sculpted Rocky Hatoshima Islet rising out of the emerald strait (+Z beside bridge)
  // Pale coral-sand beach pocket facing the bridge channel
  grid.fillEllipsoid(hatoX - 4, skirtV + 0.4, hatoZ - 3, 13, 0.8, 5.5, sandPale);
  // Sculpted coastal dark basalt crags rising up to +8 m
  grid.fillEllipsoid(hatoX + 1, skirtV + 1.5, hatoZ + 1, 12.5, 3.2, 6.2, (_x, y) =>
    y <= skirtV + 1 ? basaltDark : basaltMid,
  );
  grid.fillEllipsoid(hatoX - 5, skirtV + 1.0, hatoZ + 2, 6.5, 2.2, 4.2, basaltMid);
  // Small basalt sea-stack rock emerging in the turquoise shoal west of Hatoshima
  grid.fillEllipsoid(hatoX - 24, skirtV + 0.6, hatoZ + 2, 3.2, 1.5, 2.4, basaltDark);

  // Windswept coastal green pines crowning Hatoshima Islet (up to 16 m tall, evergreen-safe!)
  const plantSeaPine = (px: number, by: number, pz: number, h: number, r: number) => {
    grid.fillBox(px, by, pz, px, by + h - 2, pz, bark);
    const cy = by + h - 1;
    grid.fillEllipsoid(px + 0.5, cy, pz + 0.5, r, 1.7, r * 0.9, (_x, y, _z, d2) =>
      y > cy + 0.5 ? pineLight : d2 > 0.68 ? pineDark : pineMid,
    );
  };
  plantSeaPine(hatoX - 5, skirtV + 3, hatoZ + 1, 4, 3.2);
  plantSeaPine(hatoX + 1, skirtV + 4, hatoZ + 1, 4, 3.8); // reaches y = skirtV + 7 -> +16 m!
  plantSeaPine(hatoX + 7, skirtV + 3, hatoZ + 1, 3, 3.0);

  // 2. Mainland Abutment Headland & Scenic Coastal Overlook Plaza (+X end: x = 324..340)
  const endDeckY = skirtV + 3; // y = 7 (+8.0 m)
  grid.fillBox(325, 0, bridgeZ - 6, nx - 1, endDeckY - 1, bridgeZ + 14, basaltDark);
  grid.fillBox(327, 0, bridgeZ - 5, nx - 1, endDeckY, bridgeZ + 13, basaltMid);
  // Scenic Overlook Plaza projecting on the +Z side of the mainland bridgehead
  grid.fillBox(327, endDeckY, bridgeZ + 3, nx - 1, endDeckY, bridgeZ + 13, graniteLight);
  // Crisp white coastal scenic overlook guardrail
  grid.fillBox(327, endDeckY + 1, bridgeZ + 13, nx - 1, endDeckY + 1, bridgeZ + 13, bridgeWhite);
  grid.fillBox(327, endDeckY + 1, bridgeZ + 3, 327, endDeckY + 1, bridgeZ + 13, bridgeWhite);
  // Warm coastal overlook lamps + windswept coastal pines on headland flank
  grid.fillBox(331, endDeckY + 1, bridgeZ + 12, 331, endDeckY + 2, bridgeZ + 12, bridgeGirder);
  grid.set(331, endDeckY + 3, bridgeZ + 12, lampGlow);
  grid.fillBox(338, endDeckY + 1, bridgeZ + 12, 338, endDeckY + 2, bridgeZ + 12, bridgeGirder);
  grid.set(338, endDeckY + 3, bridgeZ + 12, lampGlow);
  plantSeaPine(334, endDeckY + 1, bridgeZ - 4, 3, 2.6);
  plantSeaPine(338, endDeckY + 1, bridgeZ + 7, 3, 2.4);

  // West Tsunoshima Island Abutment Headland (-X end: x = 0..10)
  grid.fillBox(0, 0, bridgeZ - 5, 9, endDeckY - 1, bridgeZ + 5, basaltDark);
  grid.fillBox(0, endDeckY, bridgeZ - 4, 8, endDeckY, bridgeZ + 4, basaltMid);
  plantSeaPine(4, endDeckY + 1, bridgeZ + 3, 3, 2.4);

  // 3. Fourteen Slender Tapered White Concrete Marine Piers plunging -8 m deep into the seabed
  const pierXs = [16, 38, 60, 82, 104, 126, 148, 192, 214, 236, 258, 280, 302, 322] as const;
  for (const px of pierXs) {
    const dy = deckYAtX(px);
    // Submerged seabed pile-cap & waterline cutwater footing (-8 m..0 m)
    grid.fillBox(px - 1, 0, bridgeZ - 2, px + 1, skirtV, bridgeZ + 2, concreteMid);
    // Slender tapered white concrete pier shaft rising cleanly out of the emerald sea
    grid.fillBox(px, skirtV + 1, bridgeZ - 1, px + 1, dy - 2, bridgeZ + 1, bridgeWhite);
    // Flared prestressed concrete pier hammerhead cap supporting the box girder
    grid.fillBox(px - 1, dy - 2, bridgeZ - 2, px + 1, dy - 2, bridgeZ + 2, bridgeGirder);
  }

  // 4. Gleaming White Concrete Coastal Bridge Deck, Roadway, Guardrails & Streetlights (682 m span)
  for (let x = 0; x < nx; x++) {
    const dy = deckYAtX(x);
    // White-grey prestressed concrete box-girder soffit (haunched slightly deeper near the central channel piers)
    const haunch = (x >= 144 && x <= 152) || (x >= 188 && x <= 196) ? 2 : 1;
    grid.fillBox(x, dy - haunch, bridgeZ - 2, x, dy - 1, bridgeZ + 2, bridgeGirder);
    // Clean white concrete deck curbs & dark asphalt 2-lane coastal highway with crisp dashed centerline
    grid.set(x, dy, bridgeZ - 2, bridgeWhite);
    grid.set(x, dy, bridgeZ + 2, bridgeWhite);
    grid.fillBox(x, dy, bridgeZ - 1, x, dy, bridgeZ + 1, asphalt);
    if (Math.floor(x / 4) % 2 === 0) {
      grid.set(x, dy, bridgeZ, laneMark);
    }
    // Crisp white concrete coastal guardrails along both roadway edges
    grid.set(x, dy + 1, bridgeZ - 2, bridgeWhite);
    grid.set(x, dy + 1, bridgeZ + 2, bridgeWhite);
  }

  // Coastal streetlight poles spaced cleanly across the entire bridge (arch apex reaches exact topV = 28.0 m!)
  for (let lx = 16; lx <= 324; lx += 22) {
    const dy = deckYAtX(lx);
    const topLampY = Math.min(topV, dy + 3);
    grid.fillBox(lx, dy + 1, bridgeZ + 2, lx, topLampY - 1, bridgeZ + 2, bridgeGirder);
    grid.set(lx, topLampY, bridgeZ + 2, lampGlow);
    grid.set(lx, topLampY, bridgeZ + 1, lampGlow);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 15. Hida Takayama Sanmachi Edo Merchant Street & Nakabashi Bridge (14 m, voxelSize = 0.6 m)
// ---------------------------------------------------------------------------

export function buildTakayamaSanmachiRaw(): RawVoxelMesh {
  const s = 0.6;
  const skirtV = 6; // -3.60 m granite riverbank & riverbed skirt
  const nx = 93; // 55.80 m E-W (Miyagawa River + promenades + both Sanmachi machiya rows)
  const nz = 115; // 69.00 m N-S along the emerald Miyagawa River
  const topV = skirtV + Math.round(14 / s) - 1; // 23 * 0.6 = 13.80 m (-1.4%)
  const ny = topV + 2; // 30
  const icx = Math.floor(nx / 2); // 46
  const icz = Math.floor(nz / 2); // 57
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const riverClear = pal.add({ rgb: COL.isuzuRiverClear });
  const riverShallow = pal.add({ rgb: COL.isuzuRiverShallow });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const cobble = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const pebble = pal.add({ rgb: VOXEL_PALETTE.riverStoneLight });
  const hidaCedar = pal.add({ rgb: COL.takayamaCedar });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const plasterWhite = pal.add({ rgb: COL.plasterWhite });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const vermilion = pal.add({ rgb: COL.nakabashiVermilion });
  const giboshiBrass = pal.add({ rgb: COL.shachihokoGold });
  const norenIndigo = pal.add({ rgb: VOXEL_PALETTE.norenIndigo });
  const norenCream = pal.add({ rgb: COL.norenCream });
  const sugidamaGreen = pal.add({ rgb: COL.sugidamaGreen });
  const sugidamaBrown = pal.add({ rgb: COL.sugidamaBrown });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.90 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const bankY = skirtV + 3; // +2.40 m above Miyagawa River surface
  const riverHalfW = 10; // 21 voxels = 12.6 m wide clear Miyagawa channel

  // 1. Emerald-Clear Miyagawa River Channel, Cut-Granite Embankments & Sanmachi Lanes
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, stoneDark);
  grid.fillBox(0, skirtV, 0, nx - 1, bankY - 1, nz - 1, stoneDark);
  grid.fillBox(0, bankY, 0, nx - 1, bankY, nz - 1, cobble);

  // Carve central Miyagawa River channel running along Z
  grid.fillBox(icx - riverHalfW, skirtV + 1, 0, icx + riverHalfW, bankY, nz - 1, 0);
  grid.fillBox(icx - riverHalfW, skirtV, 0, icx + riverHalfW, skirtV, nz - 1, riverClear);

  // Sunlit shallow crystal-teal shelves & smooth river-pebble shoals hugging both banks
  grid.fillBox(icx - riverHalfW, skirtV, 6, icx - riverHalfW + 3, skirtV, 38, riverShallow);
  grid.fillBox(icx - riverHalfW, skirtV, 12, icx - riverHalfW + 1, skirtV, 26, pebble);
  grid.fillBox(icx + riverHalfW - 3, skirtV, 24, icx + riverHalfW, skirtV, 60, riverShallow);
  grid.fillBox(icx - riverHalfW, skirtV, 76, icx - riverHalfW + 3, skirtV, 106, riverShallow);
  grid.fillBox(icx + riverHalfW - 2, skirtV, 84, icx + riverHalfW, skirtV, 108, riverShallow);
  grid.fillBox(icx + riverHalfW - 1, skirtV, 92, icx + riverHalfW, skirtV, 102, pebble);

  // Cut-granite stepped river embankments & stone riverside promenades on BOTH banks
  grid.fillBox(icx - riverHalfW - 2, skirtV, 0, icx - riverHalfW - 1, bankY, nz - 1, stoneDark);
  grid.fillBox(icx + riverHalfW + 1, skirtV, 0, icx + riverHalfW + 2, bankY, nz - 1, stoneDark);
  grid.fillBox(icx - riverHalfW - 1, bankY, 0, icx - riverHalfW - 1, bankY, nz - 1, stoneLight);
  grid.fillBox(icx + riverHalfW + 1, bankY, 0, icx + riverHalfW + 1, bankY, nz - 1, stoneLight);
  // Wide stone-paved Sanmachi riverside walkways flanking both merchant rows
  grid.fillBox(icx - riverHalfW - 9, bankY, 0, icx - riverHalfW - 2, bankY, nz - 1, stoneLight);
  grid.fillBox(icx + riverHalfW + 2, bankY, 0, icx + riverHalfW + 9, bankY, nz - 1, stoneLight);
  // Traditional granite river access steps descending toward the Miyagawa on West & East banks
  for (let step = 0; step < 3; step++) {
    grid.fillBox(icx - riverHalfW - 3 + step, bankY - step, 24, icx - riverHalfW - 1, bankY, 31, 0);
    grid.fillBox(icx - riverHalfW - 3 + step, bankY - step - 1, 24, icx - riverHalfW - 1, bankY - step - 1, 31, stoneLight);
    grid.fillBox(icx + riverHalfW + 1, bankY - step, 86, icx + riverHalfW + 3 - step, bankY, 93, 0);
    grid.fillBox(icx + riverHalfW + 1, bankY - step - 1, 86, icx + riverHalfW + 3 - step, bankY - step - 1, 93, stoneLight);
  }

  // 2. Iconic Vermilion Arched `Nakabashi` Bridge (`中橋`) spanning X in foreground-midground
  const bridgeZ = icz + 12; // z = 69 (hero foreground-midground when camera looks -Z from +Z)
  const bHalfZ = 4; // 9 voxels = 5.4 m wide pedestrian bridge
  const bHalfX = riverHalfW + 4; // 14 voxels half-span (17.4 m curved arch span)
  // Cut-granite bridge abutments seated solidly into both embankments
  grid.fillBox(icx - bHalfX - 1, skirtV, bridgeZ - bHalfZ - 1, icx - riverHalfW - 1, bankY, bridgeZ + bHalfZ + 1, stoneLight);
  grid.fillBox(icx + riverHalfW + 1, skirtV, bridgeZ - bHalfZ - 1, icx + bHalfX + 1, bankY, bridgeZ + bHalfZ + 1, stoneLight);

  const nakabashiDeckY = (x: number): number => {
    const u = (x - icx) / bHalfX;
    const arch = Math.max(0, 1 - u * u);
    return bankY + Math.round(4 * arch);
  };

  for (let x = icx - bHalfX; x <= icx + bHalfX; x++) {
    const dy = nakabashiDeckY(x);
    const dist = Math.abs(x - icx);
    // Curved vermilion outer arch fascia ribs & dark cedar under-deck stringers
    grid.fillBox(x, dy - 1, bridgeZ - bHalfZ + 1, x, dy - 1, bridgeZ + bHalfZ - 1, woodCharred);
    grid.fillBox(x, dy - 1, bridgeZ - bHalfZ, x, dy, bridgeZ - bHalfZ, vermilion);
    grid.fillBox(x, dy - 1, bridgeZ + bHalfZ, x, dy, bridgeZ + bHalfZ, vermilion);
    // Dark cedar timber plank walkway flanked by crisp timber wheel-curbs
    grid.fillBox(x, dy, bridgeZ - bHalfZ + 1, x, dy, bridgeZ + bHalfZ - 1, woodAged);
    grid.set(x, dy, bridgeZ - bHalfZ + 1, woodCharred);
    grid.set(x, dy, bridgeZ + bHalfZ - 1, woodCharred);

    // Sweeping curved vermilion pedestrian railings (`rankan`): top rail + mid balusters
    for (const side of [-bHalfZ, bHalfZ]) {
      grid.set(x, dy + 2, bridgeZ + side, vermilion);
      if (dist % 3 === 0) {
        grid.set(x, dy + 1, bridgeZ + side, vermilion);
      }
    }
    // Main Nakabashi vermilion balustrade posts crowned with gleaming brass `giboshi` finials!
    if (dist === 0 || dist === 7 || dist === bHalfX) {
      for (const side of [-bHalfZ, bHalfZ]) {
        grid.fillBox(x, dy, bridgeZ + side, x, dy + 2, bridgeZ + side, vermilion);
        grid.set(x, dy + 3, bridgeZ + side, giboshiBrass);
      }
    }
  }
  // 4 Warm Dusk Bridge-Approach Lanterns framing both ends of Nakabashi
  for (const lx of [icx - bHalfX - 2, icx + bHalfX + 2]) {
    for (const lz of [bridgeZ - bHalfZ - 1, bridgeZ + bHalfZ + 1]) {
      grid.fillBox(lx, bankY + 1, lz, lx, bankY + 3, lz, woodCharred);
      grid.set(lx, bankY + 4, lz, lanternWarm);
      grid.set(lx, bankY + 5, lz, tileBase);
    }
  }

  // 3. Authentic Hida Takayama `Sanmachi` Dark-Cedar Edo Machiya Merchant Rows (4 West + 4 East)
  interface MachiyaSpec {
    x0: number;
    x1: number;
    z0: number;
    z1: number;
    faceX: number;
    wallH: number;
    roofL: number;
    isKuraAccent?: boolean;
    norenMat: number;
    sugidamaMat?: number;
  }

  const buildSanmachiMachiya = (m: MachiyaSpec) => {
    const wy0 = bankY + 1;
    const wy1 = Math.min(topV - m.roofL, wy0 + m.wallH - 1);
    const f1Top = wy0 + 4; // 1F height = 5 voxels (3.0 m)
    const dir = m.faceX === m.x1 ? 1 : -1; // +1 for west bank facing river, -1 for east bank
    const midZ = Math.round((m.z0 + m.z1) * 0.5);

    // Core dark-stained Hida cedar timber townhouse volume
    grid.fillBox(m.x0, wy0, m.z0, m.x1, wy1, m.z1, hidaCedar);
    // Crisp dark-stone plinth along the ground floor street edge
    grid.fillBox(m.x0, wy0, m.z0, m.x1, wy0, m.z1, stoneDark);

    if (m.isKuraAccent) {
      // Crisp white lime-plaster Edo `kura` storehouse upper story & fire-wall gable accents
      grid.fillBox(m.x0, f1Top + 1, m.z0, m.x1, wy1, m.z1, plasterWhite);
      // Dark cedar timber corner posts & recessed barred kura attic windows glowing warmly
      for (const tz of [m.z0, m.z1]) {
        grid.fillBox(m.faceX, f1Top + 1, tz, m.faceX, wy1, tz, woodCharred);
      }
      for (let z = m.z0 + 4; z <= m.z1 - 4; z += 6) {
        grid.fillBox(m.faceX, f1Top + 3, z, m.faceX, Math.min(wy1 - 1, f1Top + 4), z + 1, woodCharred);
        grid.set(m.faceX, f1Top + 3, z, winWarm);
      }
    } else {
      // 2F dark-stained Hida timber lattice (`koushi`) + projecting wooden `degoshi` bay windows!
      for (let z = m.z0 + 3; z <= m.z1 - 4; z += 6) {
        // Projecting 1-voxel wooden `degoshi` lattice bay box on 2F
        grid.fillBox(m.faceX + dir, f1Top + 2, z, m.faceX + dir, Math.min(wy1 - 1, f1Top + 4), z + 3, hidaCedar);
        grid.fillBox(m.faceX + dir, f1Top + 3, z + 1, m.faceX + dir, f1Top + 3, z + 2, winWarm);
        // Dark timber corner mullions framing the bay
        grid.fillBox(m.faceX, f1Top + 1, z - 1, m.faceX, wy1, z - 1, woodCharred);
      }
    }

    // 1F warm glowing shoji storefront lattice (`senbon-goshi`), projecting `degoshi` bay & entrance
    for (let z = m.z0 + 2; z <= m.z1 - 3; z += 4) {
      if (Math.abs(z - midZ) <= 2) continue;
      grid.fillBox(m.faceX, wy0 + 1, z, m.faceX, f1Top - 1, z + 1, winWarm);
      grid.fillBox(m.faceX, wy0 + 1, z + 2, m.faceX, f1Top, z + 2, woodCharred);
    }
    // Ground-floor projecting wooden `degoshi` lattice bay next to entrance
    const bayZ0 = m.z0 + 3;
    grid.fillBox(m.faceX + dir, wy0 + 1, bayZ0, m.faceX + dir, f1Top - 1, bayZ0 + 3, woodAged);
    grid.fillBox(m.faceX + dir, wy0 + 2, bayZ0 + 1, m.faceX + dir, wy0 + 2, bayZ0 + 2, winWarm);

    // Warm recessed doorway + hanging indigo/cream `noren` doorway curtain
    grid.fillBox(m.faceX, wy0 + 1, midZ - 2, m.faceX, f1Top - 1, midZ + 1, winWarm);
    grid.fillBox(m.faceX + dir, wy0 + 2, midZ - 2, m.faceX + dir, wy0 + 3, midZ + 1, m.norenMat);

    // Deep projecting dark-tile 1F `hisashi` eave overhang + hanging paper lanterns
    const eaveX = m.faceX + dir;
    grid.fillBox(eaveX, f1Top + 1, m.z0, eaveX, f1Top + 1, m.z1, tileBase);
    grid.fillBox(eaveX + dir, f1Top, m.z0, eaveX + dir, f1Top, m.z1, tileHigh);
    grid.set(eaveX + dir, f1Top - 1, m.z0 + 3, lanternWarm);
    grid.set(eaveX + dir, f1Top - 1, m.z1 - 3, lanternWarm);

    // Iconic round hanging `sugidama` cedar ball over Hida sake brewery entrances!
    if (m.sugidamaMat !== undefined) {
      const sx = eaveX + dir;
      const sz = midZ + 2;
      grid.fillBox(sx, f1Top - 2, sz, sx + dir, f1Top - 1, sz + 1, m.sugidamaMat);
      grid.set(sx, f1Top, sz, woodCharred); // hanging cord
    }

    // Deep overhanging dark-tile `kawara` gabled roof + crisp white plaster fire-wing `udatsu` walls
    const rcx = (m.x0 + m.x1) * 0.5;
    const rcz = (m.z0 + m.z1) * 0.5;
    const halfW = (m.x1 - m.x0) * 0.5 + 2.0;
    const halfD = (m.z1 - m.z0) * 0.5 + 1.0;
    fillSteppedJapaneseRoof(grid, rcx + 0.5, rcz + 0.5, wy1, halfW, halfD, m.roofL, tileBase, tileHigh, {
      ridgeAxis: 'z',
      ridgeLenRatio: 0.84,
      cornerFlare: 0,
      shrinkEnd: 0.90,
    });
    // Crisp white-plaster side firebreak gable wall (`udatsu`) separating Edo merchant townhouses
    grid.fillBox(m.faceX + dir, f1Top + 1, m.z0, m.faceX + dir, wy1, m.z0, plasterWhite);
    grid.fillBox(m.faceX + dir, wy1 + 1, m.z0, m.faceX + dir, wy1 + 1, m.z0, tileBase);
  };

  // West Bank 4 Hida Sanmachi Townhouses & Sake Breweries (x = 4..26, facade at x = 26)
  buildSanmachiMachiya({ x0: 4, x1: 26, z0: 5, z1: 28, faceX: 26, wallH: 13, roofL: 6, isKuraAccent: true, norenMat: norenCream, sugidamaMat: sugidamaBrown }); // Flagship 13.80 m Sake Kura!
  buildSanmachiMachiya({ x0: 6, x1: 26, z0: 31, z1: 54, faceX: 26, wallH: 10, roofL: 5, norenMat: norenIndigo, sugidamaMat: sugidamaGreen });
  buildSanmachiMachiya({ x0: 5, x1: 26, z0: 57, z1: 81, faceX: 26, wallH: 11, roofL: 5, norenMat: norenCream });
  buildSanmachiMachiya({ x0: 6, x1: 26, z0: 84, z1: 109, faceX: 26, wallH: 10, roofL: 5, norenMat: norenIndigo, sugidamaMat: sugidamaBrown });

  // East Bank 4 Hida Sanmachi Townhouses & Sake Breweries (x = 66..88, facade at x = 66)
  buildSanmachiMachiya({ x0: 66, x1: 87, z0: 6, z1: 29, faceX: 66, wallH: 10, roofL: 5, norenMat: norenIndigo });
  buildSanmachiMachiya({ x0: 66, x1: 88, z0: 32, z1: 56, faceX: 66, wallH: 13, roofL: 6, isKuraAccent: true, norenMat: norenCream, sugidamaMat: sugidamaGreen }); // Flagship 13.80 m East Kura!
  buildSanmachiMachiya({ x0: 66, x1: 87, z0: 59, z1: 83, faceX: 66, wallH: 11, roofL: 5, norenMat: norenIndigo, sugidamaMat: sugidamaBrown });
  buildSanmachiMachiya({ x0: 66, x1: 86, z0: 86, z1: 109, faceX: 66, wallH: 10, roofL: 5, norenMat: norenCream });

  // 4. Graceful Weeping Cherry & Autumn Maple Trees (fxMode = 5) leaning over Nakabashi Bridge!
  const plantWeepingBankTree = (tx: number, tz: number, leanDirX: 1 | -1, crownH: number) => {
    const by = bankY + 1;
    // Trunk arching gracefully toward the emerald Miyagawa River & crimson Nakabashi railing
    drawStrut(grid, tx, by, tz, tx + leanDirX * 3, by + 6, tz, 0, bark);
    const cxT = tx + leanDirX * 3;
    const cyT = Math.min(topV - 3, by + 8);
    // Clean stepped painterly voxel foliage pads (keeps greedy triangles crisp & lean!)
    grid.fillBox(cxT - 3, cyT - 1, tz - 3, cxT + 3, cyT, tz + 3, leafDark);
    grid.fillBox(cxT - 4, cyT, tz - 3, cxT + 4, cyT + 1, tz + 3, leafMid);
    grid.fillBox(cxT - 2, cyT + 2, tz - 2, cxT + 2, Math.min(topV - 1, cyT + Math.round(crownH)), tz + 2, leafLight);
    // Graceful draping weeping sakura / maple curtain tips cascading above the vermilion bridge
    for (const [dx, dz, drop] of [
      [leanDirX * 3, -2, 4],
      [leanDirX * 4, 0, 5],
      [leanDirX * 3, 2, 4],
      [leanDirX, -3, 3],
      [leanDirX, 3, 3],
    ] as const) {
      grid.fillBox(cxT + dx, cyT - drop, tz + dz, cxT + dx, cyT - 1, tz + dz, leafMid);
    }
  };
  // Four signature weeping cherry/maple trees framing the vermilion Nakabashi Bridge on both banks
  plantWeepingBankTree(icx - riverHalfW - 2, bridgeZ - 10, 1, 2.4);
  plantWeepingBankTree(icx + riverHalfW + 2, bridgeZ - 10, -1, 2.4);
  plantWeepingBankTree(icx - riverHalfW - 2, bridgeZ + 11, 1, 2.2);
  plantWeepingBankTree(icx + riverHalfW + 2, bridgeZ + 11, -1, 2.2);
  // Upstream seasonal riverbank trees framing the distant Miyagawa corridor
  for (const [tx, tz] of [
    [icx - riverHalfW - 2, 16],
    [icx + riverHalfW + 2, 20],
    [icx - riverHalfW - 2, 102],
  ] as const) {
    const by = bankY + 1;
    grid.fillBox(tx, by, tz, tx, by + 4, tz, bark);
    grid.fillBox(tx - 3, by + 4, tz - 3, tx + 3, by + 6, tz + 3, leafMid);
    grid.fillBox(tx - 2, by + 7, tz - 2, tx + 2, by + 8, tz + 2, leafLight);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 16. Nachi Falls (133 m) & Seiganto-ji Vermilion 3-Story Pagoda (133 m, voxelSize = 1.4 m)
// ---------------------------------------------------------------------------

export function buildNachiFallsPagodaRaw(): RawVoxelMesh {
  const s = 1.4;
  const skirtV = 4; // -5.60 m deep Kii mountain hillside skirt
  const nx = 97; // 135.80 m E-W
  const nz = 77; // 107.80 m N-S
  const topV = skirtV + Math.round(133 / s) - 1; // 95 * 1.4 = 133.00 m exact!
  const ny = topV + 2; // 100
  const icx = Math.floor(nx / 2); // 48
  const icz = Math.floor(nz / 2); // 38
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const cliffDark = pal.add({ rgb: COL.kumanoCliffDark });
  const cliffMid = pal.add({ rgb: COL.kumanoCliffMid });
  const cliffMoss = pal.add({ rgb: COL.kumanoCliffMoss });
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const gravel = pal.add({ rgb: COL.sacredGravel });
  const waterfallFoam = pal.add({ rgb: COL.waterfallFoam });
  const waterfallCore = pal.add({ rgb: COL.waterfallCore });
  const splashWhite = pal.add({ rgb: COL.splashWhite });
  const poolJade = pal.add({ rgb: COL.gokaseJade });
  const poolTurquoise = pal.add({ rgb: COL.gokaseTurquoise });
  const shimenawaGold = pal.add({ rgb: COL.shimenawaGold });
  const shideWhite = pal.add({ rgb: COL.shideWhite });
  const vermilion = pal.add({ rgb: COL.vermilionBright });
  const plasterWhite = pal.add({ rgb: COL.plasterWhite });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileHigh = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const sorinBronze = pal.add({ rgb: COL.sorinBronze });
  const sorinGold = pal.add({ rgb: COL.shachihokoGold });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.85 });
  const uplightWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sugiDark = pal.add({ rgb: COL.iseSugiDark });
  const sugiMid = pal.add({ rgb: COL.iseSugiMid });
  const sugiLight = pal.add({ rgb: COL.iseSugiLight });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const fallX = icx + 15; // 63 (+X right-center rear)
  const cliffFaceZ = 22;  // sheer basalt waterfall cliff face facing +Z camera!
  const poolY = skirtV + 3; // +5.6 m plunge pool surface

  // 1. Deep Mountain Base Skirt, Plunge Basin Floor & Sloping Kumano Mountain Massif
  grid.fillBox(2, 0, 2, nx - 3, skirtV - 1, nz - 3, cliffDark);
  grid.fillBox(2, skirtV, 2, nx - 3, poolY - 1, nz - 3, cliffDark);

  // Towering Sheer Dark-Basalt Kumano Cliff Massif (rear -Z, rising to exact topV = 133.00 m!)
  // Sculpted in broad geological strata buttresses so greedy meshing stays crisp and lean.
  const buttresses: readonly [number, number, number, number, number][] = [
    // [x0, x1, zBack, zFront, topY]
    [4, 24, 3, 25, topV - 14],
    [22, 42, 3, 24, topV - 6],
    [40, fallX - 5, 3, cliffFaceZ + 2, topV],      // Left sheer flanking crag (133.0 m crest!)
    [fallX - 5, fallX + 5, 3, cliffFaceZ - 2, topV - 3], // Recessed central waterfall cliff chasm
    [fallX + 5, 82, 3, cliffFaceZ + 3, topV],      // Right sheer flanking crag (133.0 m crest!)
    [80, nx - 4, 3, 28, topV - 10],
    // Forward stepped basalt shoulder buttresses framing the plunge gorge
    [40, 52, cliffFaceZ + 2, 33, toY(64)],
    [74, nx - 4, cliffFaceZ + 3, 38, toY(72)],
    [80, nx - 4, 38, 52, toY(42)],
  ];
  for (const [bx0, bx1, bz0, bz1, bTop] of buttresses) {
    for (let y = poolY; y <= bTop; y++) {
      // Subtle geological strata bands every 9 voxels (keeps vertical greedy runs huge!)
      const band = Math.floor(y / 9) % 2 === 0 ? cliffDark : cliffMid;
      grid.fillBox(bx0, y, bz0, bx1, y, bz1, band);
    }
    // Mossy damp basalt shelf cap
    grid.fillBox(bx0, bTop, bz0, bx1, bTop, bz1, cliffMoss);
  }

  // Stepped Kumano Mountain Gorge Slopes ascending on the left (-X) toward the Seiganto-ji Sanctuary
  const terrTop = toY(47.6); // 38 voxels -> +47.6 m elevated stone sanctuary terrace (pagoda sorin peaks ~78.4 m!)
  const px = icx - 24; // 24 (-X left foreground)
  const pz = icz + 16; // 54 (+Z foreground)
  for (let tier = 0; tier < 6; tier++) {
    const ty0 = poolY + tier * 6;
    const ty1 = Math.min(terrTop - 4, ty0 + 5);
    const x1 = Math.max(px + 13, 52 - tier * 3);
    const z0 = Math.min(pz - 14, 22 + tier * 3);
    const z1 = Math.min(nz - 4, nz - 4 - tier);
    grid.fillBox(3, ty0, z0, x1, ty1, z1, tier % 2 === 0 ? cliffDark : cliffMid);
    grid.fillBox(3, ty1, z0, x1, ty1, z1, cliffMoss);
  }

  // 2. Dramatic 133 m Single-Drop Nachi Waterfall (`那智の滝`), Shimenawa & Turbulent Plunge Pool
  // Upper cliff notch spillway lip + plunging sheer ribbon (from ~130 m all the way into the pool!)
  const fallTopY = topV - 2; // 130.2 m spillway lip
  // Recessed dark wet basalt chute immediately behind the falling water
  grid.fillBox(fallX - 4, poolY, cliffFaceZ - 2, fallX + 4, fallTopY, cliffFaceZ - 1, cliffDark);
  // Wide translucent cool-cyan waterfall sheet (`waterfallCore`, matches fxMode=7 predicate!)
  grid.fillBox(fallX - 3, poolY + 1, cliffFaceZ, fallX + 3, fallTopY, cliffFaceZ, waterfallCore);
  // Sparkling bright white-cyan aerated core ribbon (`waterfallFoam`, exact [0.64, 0.84, 0.96]!)
  grid.fillBox(fallX - 2, poolY + 1, cliffFaceZ + 1, fallX + 2, fallTopY, cliffFaceZ + 1, waterfallFoam);
  // Upper spillway crest lip curling forward out of the basalt cleft
  grid.fillBox(fallX - 3, fallTopY, cliffFaceZ - 3, fallX + 3, fallTopY, cliffFaceZ + 1, waterfallFoam);
  // Lower cascading mist apron broadening slightly as the 133 m drop slams into the plunge basin
  grid.fillBox(fallX - 4, poolY + 1, cliffFaceZ + 1, fallX + 4, poolY + 8, cliffFaceZ + 2, waterfallFoam);

  // Sacred Golden `Shimenawa` Rope & White `Shide` Paper Streamers strung across the top waterfall notch!
  const ropeY = topV - 1;
  for (let x = fallX - 6; x <= fallX + 6; x++) {
    const u = (x - fallX) / 6;
    const sag = Math.round((1 - u * u) * 2);
    const ry = ropeY - sag;
    grid.set(x, ry, cliffFaceZ + 2, shimenawaGold);
    if (Math.abs(x - fallX) <= 4 && Math.abs(x - fallX) % 2 === 0) {
      grid.fillBox(x, ry - 2, cliffFaceZ + 2, x, ry - 1, cliffFaceZ + 2, shideWhite);
    }
  }

  // Turbulent White/Turquoise Foaming Plunge Pool & Downstream Gorge Stream
  grid.fillBox(fallX - 13, poolY, cliffFaceZ + 1, fallX + 12, poolY, 48, poolJade);
  grid.fillBox(fallX - 6, poolY, 48, fallX + 5, poolY, nz - 4, poolJade);
  // Swirling luminous turquoise surge around the plunge basin
  grid.fillEllipsoid(fallX + 0.5, poolY, cliffFaceZ + 6.5, 9.5, 0.8, 7.5, poolTurquoise);
  // Turbulent churning white circular foam ring where the 133 m falls hit the basin
  grid.fillEllipsoid(fallX + 0.5, poolY, cliffFaceZ + 3.5, 6.2, 0.9, 4.2, splashWhite);
  grid.fillBox(fallX - 4, poolY + 1, cliffFaceZ + 2, fallX + 4, poolY + 1, cliffFaceZ + 4, splashWhite);

  // Sacred Hirou Shrine viewing platform & vermilion torii + warm night floodlights at the falls base
  const viewX0 = fallX - 15;
  const viewZ0 = 49;
  grid.fillBox(viewX0, poolY, viewZ0, fallX - 7, poolY + 3, viewZ0 + 10, stoneDark);
  grid.fillBox(viewX0, poolY + 3, viewZ0, fallX - 7, poolY + 3, viewZ0 + 10, gravel);
  // Small vermilion shrine torii facing the waterfall
  const txTorii = viewX0 + 4;
  const tzTorii = viewZ0 + 3;
  grid.fillBox(txTorii - 2, poolY + 4, tzTorii, txTorii - 2, poolY + 8, tzTorii, vermilion);
  grid.fillBox(txTorii + 2, poolY + 4, tzTorii, txTorii + 2, poolY + 8, tzTorii, vermilion);
  grid.fillBox(txTorii - 3, poolY + 7, tzTorii, txTorii + 3, poolY + 7, tzTorii, vermilion);
  grid.fillBox(txTorii - 4, poolY + 9, tzTorii, txTorii + 4, poolY + 9, tzTorii, vermilion);
  // Warm amber waterfall night uplights + shrine stone lanterns (guarantees night illumination!)
  grid.set(fallX - 10, poolY + 4, viewZ0 + 1, uplightWarm);
  grid.set(fallX - 8, poolY + 4, viewZ0 + 1, uplightWarm);
  grid.set(fallX + 11, poolY + 2, cliffFaceZ + 12, uplightWarm);
  grid.fillBox(txTorii - 3, poolY + 4, tzTorii + 3, txTorii - 3, poolY + 5, tzTorii + 3, stoneDark);
  grid.set(txTorii - 3, poolY + 6, tzTorii + 3, lanternWarm);
  grid.fillBox(txTorii + 3, poolY + 4, tzTorii + 3, txTorii + 3, poolY + 5, tzTorii + 3, stoneDark);
  grid.set(txTorii + 3, poolY + 6, tzTorii + 3, lanternWarm);

  // 3. Left Foreground Elevated Stone Sanctuary Terrace & Vermilion Seiganto-ji 3-Story Pagoda (`~79 m`)
  // Battered cut-stone sanctuary retaining bastion rising cleanly up to `terrTop` (50.4 m!)
  for (let y = terrTop - 8; y <= terrTop; y++) {
    const t = (y - (terrTop - 8)) / 8;
    const inset = Math.round(t * 2);
    grid.fillBox(
      px - 14 + inset,
      y,
      pz - 13 + inset,
      px + 14 - inset,
      y,
      pz + 13 - inset,
      y % 2 === 0 ? stoneLight : stoneDark,
    );
  }
  grid.fillBox(px - 11, terrTop, pz - 10, px + 11, terrTop, pz + 10, gravel);
  // Low stone sanctuary parapet & 4 warm glowing stone lanterns along the terrace edge
  grid.fillBox(px - 12, terrTop + 1, pz + 11, px + 12, terrTop + 1, pz + 11, stoneLight);
  grid.fillBox(px + 12, terrTop + 1, pz - 11, px + 12, terrTop + 1, pz + 11, stoneLight);
  for (const [lx, lz] of [
    [px - 9, pz + 9],
    [px + 9, pz + 9],
    [px + 9, pz - 8],
    [px - 9, pz - 8],
  ] as const) {
    grid.fillBox(lx, terrTop + 1, lz, lx, terrTop + 2, lz, stoneDark);
    grid.set(lx, terrTop + 3, lz, lanternWarm);
    grid.set(lx, terrTop + 4, lz, stoneLight);
  }

  // Stone podium (`kidan`) beneath Seiganto-ji Pagoda
  grid.fillBox(px - 6, terrTop + 1, pz - 6, px + 6, terrTop + 1, pz + 6, stoneLight);

  // Unmistakable Vermilion Seiganto-ji 3-Story Pagoda (`青岸渡寺三重塔`) — 3 tapering tiers + sorin to ~79 m!
  const pagodaTiers = [
    { y0: terrTop + 2, h: 4, half: 5, eave: 8.6, roofL: 3, lit: true },
    { y0: terrTop + 8, h: 3, half: 4, eave: 7.4, roofL: 3, lit: false },
    { y0: terrTop + 13, h: 3, half: 3, eave: 6.4, roofL: 4, lit: true },
  ] as const;

  for (let ti = 0; ti < pagodaTiers.length; ti++) {
    const t = pagodaTiers[ti];
    const vy0 = t.y0;
    const vy1 = vy0 + t.h - 1;
    // Crisp white lime-plaster upper wall core framed by vibrant vermilion columns & tie-beams
    grid.fillBox(px - t.half, vy0, pz - t.half, px + t.half, vy1, pz + t.half, plasterWhite);
    grid.fillBox(px - t.half, vy0, pz - t.half, px + t.half, vy0, pz + t.half, vermilion);
    grid.fillBox(px - t.half, vy1, pz - t.half, px + t.half, vy1, pz + t.half, vermilion);
    for (const sx of [-t.half, t.half]) {
      for (const sz of [-t.half, t.half]) {
        grid.fillBox(px + sx, vy0, pz + sz, px + sx, vy1, pz + sz, vermilion);
      }
    }
    // Sanctuary doorways (warm glowing on 1st and 3rd stories!)
    const doorMat = t.lit ? lanternWarm : woodDark;
    grid.fillBox(px - 1, vy0 + 1, pz + t.half, px + 1, Math.max(vy0 + 1, vy1 - 1), pz + t.half, doorMat);
    grid.fillBox(px - 1, vy0 + 1, pz - t.half, px + 1, Math.max(vy0 + 1, vy1 - 1), pz - t.half, doorMat);
    grid.fillBox(px + t.half, vy0 + 1, pz - 1, px + t.half, Math.max(vy0 + 1, vy1 - 1), pz + 1, doorMat);
    grid.fillBox(px - t.half, vy0 + 1, pz - 1, px - t.half, Math.max(vy0 + 1, vy1 - 1), pz + 1, doorMat);

    // Vermilion wrap-around balcony railing on upper tiers
    if (ti > 0) {
      const b = t.half + 1;
      grid.fillBox(px - b, vy0, pz - b, px + b, vy0, pz + b, vermilion);
    }

    // Sweeping upturned dark-tile `kawara` roof with crisp white plaster eave-ridge trim
    const isTop = ti === pagodaTiers.length - 1;
    fillSteppedJapaneseRoof(grid, px + 0.5, pz + 0.5, vy1 + 1, t.eave, t.eave, t.roofL, tileBase, plasterWhite, {
      skipRidge: !isTop,
      ridgeLenRatio: 0.16,
      cornerFlare: 1,
      shrinkEnd: isTop ? 0.86 : 0.34,
    });
    // Crisp white plaster underside trim visible beneath sweeping upturned vermilion pagoda eaves
    const trimR = Math.round(t.eave) - 1;
    grid.fillBox(px - trimR, vy1 + 1, pz + trimR, px + trimR, vy1 + 1, pz + trimR, tileHigh);
  }

  // Bronze & Gold `Sorin` Spire rising cleanly above the 3rd tier roof to ~78.4 m (`y = 59`)
  const sorinBase = terrTop + 18; // 56 -> sorin spans 56..59, top face at (60 - 4) * 1.4 = 78.4 m!
  grid.fillBox(px - 1, sorinBase - 1, pz - 1, px + 1, sorinBase - 1, pz + 1, sorinBronze);
  grid.fillBox(px, sorinBase, pz, px, sorinBase + 3, pz, sorinBronze);
  grid.set(px, sorinBase + 1, pz, sorinGold);
  grid.set(px, sorinBase + 3, pz, sorinGold);

  // 4. Dense Ancient Dark Kumano Sugi Cedars (evergreen-safe!) clothing the sheer crags + Seasonal Accents
  const plantKumanoCedar = (tx: number, baseY: number, tz: number, h: number, baseR: number) => {
    const crownTop = Math.min(topV, baseY + h);
    const trunkTop = Math.min(crownTop - 3, baseY + Math.max(3, Math.round(h * 0.35)));
    grid.fillBox(tx, baseY, tz, tx, trunkTop, tz, bark);
    const steps = 4;
    for (let i = 0; i < steps; i++) {
      const y0 = trunkTop + Math.round(((crownTop - trunkTop) * i) / steps);
      const y1 = Math.min(crownTop, trunkTop + Math.round(((crownTop - trunkTop) * (i + 1)) / steps));
      const r = Math.max(1, Math.round(baseR * (1 - i * 0.24)));
      const mat = i === 0 ? sugiDark : i === steps - 1 ? sugiLight : sugiMid;
      grid.fillBox(tx - r, y0, tz - r, tx + r, y1, tz + r, mat);
    }
  };

  // Tall ancient Kumano sugi cedars flanking the cliff shoulders & mid-crags (clear of waterfall ribbon!)
  const kumanoCedars: readonly [number, number, number, number, number][] = [
    [12, toY(64), 16, 16, 4],
    [28, toY(72), 14, 18, 4],
    [45, toY(64), 29, 18, 4],
    [47, topV - 14, 14, 14, 4],
    [77, topV - 14, 15, 14, 4],
    [87, toY(72), 31, 18, 4],
    [86, toY(42), 45, 16, 4],
    [79, poolY + 1, 56, 15, 4],
    [46, poolY + 1, 44, 15, 4],
    [8, toY(36), 36, 16, 4],
    [14, toY(44), 68, 13, 3],
  ];
  for (const [tx, by, tz, h, r] of kumanoCedars) {
    plantKumanoCedar(tx, by, tz, h, r);
  }

  // Seasonal Sakura / Autumn Maple Trees (COL.seasonLeafDark/Mid/Light -> fxMode = 7!) framing Seiganto-ji Pagoda
  plantSeasonalTree(grid, px - 12, terrTop + 1, pz + 3, 4, 3.6, 3.0, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, px + 11, terrTop + 1, pz + 7, 3, 3.2, 2.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, px - 9, terrTop + 1, pz - 11, 4, 3.4, 2.8, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, px + 14, toY(36), pz + 14, 4, 3.8, 3.0, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, fallX - 18, poolY + 1, 62, 4, 3.6, 3.0, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 17. Seto Ohashi Double-Deck Road-Rail Suspension Bridge (194 m, voxelSize = 2.2 m)
// ---------------------------------------------------------------------------

export function buildSetoOhashiRaw(): RawVoxelMesh {
  const s = 2.2;
  const skirtV = 4; // -8.80 m seabed marine caisson plunge
  const nx = 347; // 763.4 m total double-deck suspension span along X!
  const nz = 23; // 50.6 m width (30.8 m tower leg center spacing)
  const topV = skirtV + Math.round(194 / s) - 1; // 88 * 2.2 = 193.60 m (-0.21%)
  const ny = topV + 2; // 93
  const icx = Math.floor(nx / 2); // 173
  const icz = Math.floor(nz / 2); // 11
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const steelLight = pal.add({ rgb: COL.setoSteelLight });
  const steelMid = pal.add({ rgb: COL.setoSteelMid });
  const steelDark = pal.add({ rgb: COL.setoSteelDark });
  const cableMat = pal.add({ rgb: COL.setoCable });
  const concreteLight = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const asphalt = pal.add({ rgb: VOXEL_PALETTE.asphalt });
  const laneMark = pal.add({ rgb: VOXEL_PALETTE.laneMark });
  const railSilver = pal.add({ rgb: VOXEL_PALETTE.jrSilver });
  const deckLamp = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 1.95 });
  const towerBlueGlow = pal.add({ rgb: COL.setoTowerBlueGlow, emit: 1.55 });
  const towerWarmGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.50 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const halfSpanV = Math.round(376 / s); // 171 voxels -> +-376.2 m anchorages (752.4 m span)
  const pylonOffV = Math.round(210 / s); // 95 voxels -> +-209.0 m twin suspension towers!
  const legZOff = 7; // 14 voxels = 30.8 m between tower leg centers
  const trussHalfZ = 5; // 11 voxels = 24.2 m wide massive double-deck stiffening truss

  /** Gentle navigation-channel camber: 57 m at anchorages rising cleanly to 61.4 m at midspan. */
  const deckBaseYAtX = (x: number): number => {
    const u = Math.min(1, Math.abs(x - icx) / Math.max(1, halfSpanV));
    return toY(57.0 + 4.4 * (1 - u * u));
  };

  /** Sweeping twin catenary suspension cables (4-voxel horizontal runs stay graceful at 763 m while staying greedy-lean). */
  const cableYAtX = (x: number): number => {
    const ax = Math.floor(Math.abs(x - icx) / 4) * 4;
    const saddleM = 191.4;
    if (ax <= pylonOffV) {
      const u = ax / pylonOffV;
      return toY(72.0 + (saddleM - 72.0) * (u * u));
    }
    const sideU = Math.min(1, (ax - pylonOffV) / Math.max(1, halfSpanV - pylonOffV));
    return toY(saddleM - (saddleM - 58.0) * Math.pow(sideU, 1.38));
  };

  // IMPORTANT: Never place a flat water voxel slab at Y = 0.0 m (real Seto Inland Sea + planar reflection renders there).

  // 1. Massive Marine Concrete Anchorages at +-376 m plunging -8.8 m into seabed
  for (const side of [-1, 1]) {
    const ax0 = side < 0 ? Math.max(0, icx - halfSpanV - 2) : icx + halfSpanV - 6;
    const ax1 = side < 0 ? icx - halfSpanV + 6 : Math.min(nx - 1, icx + halfSpanV + 2);
    // Submerged seabed footing + marine splash block
    grid.fillBox(ax0, 0, icz - legZOff - 2, ax1, toY(12), icz + legZOff + 2, concreteDark);
    // Tapered monumental concrete anchorage body rising to deck level
    grid.fillBox(ax0 + 1, toY(12), icz - legZOff - 1, ax1 - 1, toY(58), icz + legZOff + 1, concreteMid);
    // Crisp concrete cable-splay saddle parapet & top cap
    grid.fillBox(ax0 + 1, toY(58), icz - legZOff - 1, ax1 - 1, toY(64), icz + legZOff + 1, concreteLight);
    // Subtle warm architectural uplight accents on anchorage marine faces
    const midA = Math.round((ax0 + ax1) * 0.5);
    grid.fillBox(midA - 1, toY(36), icz + legZOff + 1, midA + 1, toY(36), icz + legZOff + 1, towerWarmGlow);
    grid.fillBox(midA - 1, toY(36), icz - legZOff - 1, midA + 1, toY(36), icz - legZOff - 1, towerWarmGlow);
  }

  // 2. Twin Monumental 194 m Pale-Silver Steel H-Frame Suspension Towers at +-210 m
  const strutYs = [toY(46), toY(92), toY(138), toY(184)] as const;
  for (const side of [-1, 1]) {
    const px = icx + side * pylonOffV;
    // Heavy marine seabed caisson pier (-8.8 m .. +13.2 m)
    grid.fillBox(px - 4, 0, icz - legZOff - 3, px + 4, toY(8), icz + legZOff + 3, concreteDark);
    grid.fillBox(px - 3, toY(8), icz - legZOff - 2, px + 3, toY(14), icz + legZOff + 2, concreteMid);

    // Twin pale-silver steel tower legs tapering cleanly toward the 191.4 m cable saddles
    for (const zs of [-1, 1]) {
      const lz = icz + zs * legZOff;
      // Lower massive steel leg section (14 m .. 108 m): 5 x 3 voxels
      grid.fillBox(px - 2, toY(14), lz - 1, px + 2, toY(108), lz + 1, steelLight);
      // Upper tapered steel leg section (108 m .. 191.4 m): 3 x 3 voxels
      grid.fillBox(px - 1, toY(108), lz - 1, px + 1, topV - 1, lz + 1, steelLight);
      // Continuous vertical architectural tower uplight ribbons (warm lower + cool-blue upper!)
      grid.fillBox(px, toY(22), lz + zs, px, toY(90), lz + zs, towerWarmGlow);
      grid.fillBox(px, toY(112), lz + zs, px, topV - 5, lz + zs, towerBlueGlow);
    }

    // Multi-tier horizontal H-frame cross-struts + illuminated architectural crossbeam bars
    for (let si = 0; si < strutYs.length; si++) {
      const sy = strutYs[si];
      const halfThickX = si === 0 ? 2 : 1;
      const beamH = si === strutYs.length - 1 ? 2 : 1;
      grid.fillBox(px - halfThickX, sy, icz - legZOff + 1, px + halfThickX, sy + beamH, icz + legZOff - 1, steelLight);
      grid.fillBox(px, sy, icz - legZOff + 2, px, sy, icz + legZOff - 2, si >= 2 ? towerBlueGlow : towerWarmGlow);
    }

    // Signature Seto Ohashi double-bay diagonal X-bracing between upper cross-struts (clean 5-step blocks!)
    const zMinB = icz - legZOff + 2;
    const zMaxB = icz + legZOff - 2;
    const xSteps = 5;
    for (const [yBot, yTop] of [
      [strutYs[1] + 2, strutYs[2] - 1],
      [strutYs[2] + 2, strutYs[3] - 1],
    ] as const) {
      for (let k = 0; k < xSteps; k++) {
        const y0 = yBot + Math.floor(((yTop - yBot + 1) * k) / xSteps);
        const y1 = yBot + Math.floor(((yTop - yBot + 1) * (k + 1)) / xSteps) - 1;
        const za0 = zMinB + Math.floor(((zMaxB - zMinB + 1) * k) / xSteps);
        const za1 = Math.min(zMaxB, zMinB + Math.floor(((zMaxB - zMinB + 1) * (k + 1)) / xSteps));
        const zb1 = zMaxB - Math.floor(((zMaxB - zMinB + 1) * k) / xSteps);
        const zb0 = Math.max(zMinB, zMaxB - Math.floor(((zMaxB - zMinB + 1) * (k + 1)) / xSteps));
        grid.fillBox(px, y0, za0, px, Math.max(y0, y1), za1, steelMid);
        grid.fillBox(px, y0, zb0, px, Math.max(y0, y1), zb1, steelMid);
      }
    }
  }

  // 3. Massive Double-Deck Warren-Truss Stiffening Girder (~763 m, clearance ~56..65 m)
  // Harmonic 12/24-voxel alignment keeps truss piers, highway lamps, rail lights & hangers crisp and greedy-lean!
  const trussH = 4; // 8.8 m deep double-deck stiffening truss (lower JR rail + upper 4-lane expressway)
  for (let x = 0; x < nx; x++) {
    const dy = deckBaseYAtX(x);
    const distMid = Math.abs(x - icx);

    // Lower Deck: JR Seto-Ohashi Line double-track railway floorbeam & gleaming silver rail tracks
    grid.fillBox(x, dy, icz - trussHalfZ, x, dy, icz + trussHalfZ, steelDark);
    grid.set(x, dy, icz - 2, railSilver);
    grid.set(x, dy, icz + 2, railSilver);
    grid.set(x, dy, icz - trussHalfZ, steelMid);
    grid.set(x, dy, icz + trussHalfZ, steelMid);

    // Upper Deck: 4-lane Seto-Chuo Expressway asphalt deck, continuous white median & steel crash barriers
    const roadY = dy + trussH;
    grid.fillBox(x, roadY, icz - trussHalfZ + 1, x, roadY, icz + trussHalfZ - 1, asphalt);
    grid.set(x, roadY, icz, laneMark);
    grid.set(x, roadY, icz - trussHalfZ, steelLight);
    grid.set(x, roadY, icz + trussHalfZ, steelLight);
    grid.set(x, roadY + 1, icz - trussHalfZ, steelLight);
    grid.set(x, roadY + 1, icz + trussHalfZ, steelLight);

    // Crisp open Warren-truss stiffening girder panels + lamps + hangers aligned on one 20-voxel (~44.0 m) harmonic grid!
    if (distMid % 20 === 0) {
      grid.fillBox(x, dy + 1, icz - trussHalfZ, x, roadY - 1, icz - trussHalfZ, steelLight);
      grid.fillBox(x, dy + 1, icz + trussHalfZ, x, roadY - 1, icz + trussHalfZ, steelLight);
      if (distMid < halfSpanV - 4) {
        grid.set(x, roadY + 2, icz - trussHalfZ, deckLamp);
        grid.set(x, roadY + 2, icz + trussHalfZ, deckLamp);
        grid.set(x, dy + 1, icz - trussHalfZ + 1, towerWarmGlow);
        grid.set(x, dy + 1, icz + trussHalfZ - 1, towerWarmGlow);
      }
    }
  }

  // 4. Sweeping Twin Catenary Main Suspension Cables & Crisp Vertical Steel Suspender Hangers
  for (const zs of [-1, 1]) {
    const czCable = icz + zs * legZOff;
    let prevY = cableYAtX(icx - halfSpanV);
    for (let x = icx - halfSpanV; x <= icx + halfSpanV; x++) {
      const cy = cableYAtX(x);
      const yMin = Math.min(prevY, cy);
      const yMax = Math.max(prevY, cy);
      grid.fillBox(x, yMin, czCable, x, yMax, czCable, cableMat);
      prevY = cy;

      // Crisp vertical steel suspender hangers aligned harmonically every 20 voxels (~44.0 m, matching Rainbow Bridge)!
      const distMid = Math.abs(x - icx);
      if (distMid % 20 === 0 && distMid < halfSpanV - 6 && Math.abs(distMid - pylonOffV) > 6) {
        const trussTop = deckBaseYAtX(x) + trussH;
        if (cy > trussTop + 1) {
          grid.fillBox(x, trussTop + 1, czCable, x, cy - 1, czCable, steelMid);
          // Outrigger steel tie-bracket linking hanger plane (legZOff=7) into truss outer chord (trussHalfZ=5)
          grid.fillBox(x, trussTop, Math.min(czCable, icz + zs * trussHalfZ), x, trussTop, Math.max(czCable, icz + zs * trussHalfZ), steelMid);
        }
      }
    }
  }

  // 5. Place Always-Lit Ruby Aviation Beacons (emit: 3.4, alwaysLit -> signedEmit = -3.4) atop both 194 m towers!
  for (const side of [-1, 1]) {
    const px = icx + side * pylonOffV;
    for (const zs of [-1, 1]) {
      grid.set(px, topV, icz + zs * legZOff, beaconRed);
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
// 18. Takachiho Gorge, Manai Falls & Emerald Rowboats (34 m, voxelSize = 0.7 m)
// ---------------------------------------------------------------------------

export function buildTakachihoGorgeRaw(): RawVoxelMesh {
  const s = 0.7;
  const skirtV = 8; // -5.60 m deep volcanic gorge riverbed skirt (anchors cleanly below +4.5 m valley DEM lift)
  const nx = 75; // 52.50 m E-W narrow V-shaped columnar-basalt canyon
  const nz = 113; // 79.10 m N-S winding emerald Gokase River canyon
  const topV = skirtV + Math.round(34 / s) - 1; // 49 * 0.7 = 34.30 m (+0.88%)
  const ny = topV + 2; // 58
  const icx = Math.floor(nx / 2); // 37
  const icz = Math.floor(nz / 2); // 56
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL.columnarBasaltDark });
  const basaltMid = pal.add({ rgb: COL.columnarBasaltMid });
  const basaltMoss = pal.add({ rgb: COL.columnarBasaltMoss });
  const gokaseJade = pal.add({ rgb: COL.gokaseJade });
  const gokaseTurquoise = pal.add({ rgb: COL.gokaseTurquoise });
  const waterfallFoam = pal.add({ rgb: COL.waterfallFoam });
  const waterfallCore = pal.add({ rgb: COL.waterfallCore });
  const splashWhite = pal.add({ rgb: COL.splashWhite });
  const bridgeStone = pal.add({ rgb: COL.gorgeBridgeStone });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const boatVermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const boatCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const boatCream = pal.add({ rgb: COL.norenCream });
  const boatPine = pal.add({ rgb: COL.pineMid });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.85 });
  const uplightWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL.seasonLeafDark });
  const leafMid = pal.add({ rgb: COL.seasonLeafMid });
  const leafLight = pal.add({ rgb: COL.seasonLeafLight });

  const toY = (m: number) => skirtV + Math.round(m / s);

  /** Gentle natural canyon river meander centerline along Z (4-voxel segments keep basalt walls crisp). */
  const riverCenterX = (z: number): number => {
    const zq = Math.floor(z / 4) * 4;
    return icx + Math.round(3.0 * Math.sin((zq - icz) * 0.042));
  };
  const riverHalfW = 9; // 19 voxels = 13.3 m wide narrow emerald gorge pool

  // 1. Subterranean Basalt Foundation & Calm Glowing Jade-Emerald Gokase River Pool
  grid.fillBox(0, 0, 0, nx - 1, skirtV - 1, nz - 1, basaltDark);
  grid.fillBox(0, skirtV, 0, nx - 1, skirtV, nz - 1, gokaseJade);

  // 2. Towering Vertical Fluted Columnar-Basalt Volcanic Cliffs (28..34 m high on -X and +X!)
  const fallsZCenter = icz + 2; // z = 58 (hero focal point along the -X cliff!)
  const fallsLedgeY = toY(17.5); // 17.5 m tall iconic Manai Falls drop!

  for (let z = 0; z < nz; z++) {
    const rcx = riverCenterX(z);
    const zBlock = Math.floor(z / 8) * 8;
    // Authentic 1.4 m (2-voxel) wide vertical Aso columnar-basalt flutes with 1-voxel recesses!
    const fluteW = Math.floor(z / 2) % 2 === 0 ? 1 : 0;
    const fluteE = Math.floor((z + 2) / 2) % 2 === 0 ? 1 : 0;
    const inFallsNotch = z >= fallsZCenter - 4 && z <= fallsZCenter + 4;

    // West (-X) towering columnar basalt cliff wall
    const wEdge = Math.max(8, rcx - riverHalfW - fluteW);
    const wRimY = toY(27.5 + 2.2 * Math.cos(zBlock * 0.065));
    const wFrontY = inFallsNotch ? fallsLedgeY : wRimY;
    grid.fillBox(0, skirtV, z, wEdge, wFrontY, z, fluteW ? basaltDark : basaltMid);
    // Upper recessed cliff behind the 17.5 m Manai Falls spillway ledge
    if (inFallsNotch) {
      grid.fillBox(0, fallsLedgeY + 1, z, Math.max(6, wEdge - 5), wRimY, z, basaltDark);
      grid.fillBox(0, wRimY, z, Math.max(6, wEdge - 5), wRimY, z, basaltMoss);
    }
    // V-shaped widening step-back on upper outer rim + mossy volcanic cliff cap
    grid.fillBox(0, wRimY, z, Math.max(4, wEdge - 2), wRimY, z, basaltMoss);
    grid.fillBox(0, wRimY + 1, z, Math.max(3, wEdge - 6), Math.min(topV - 4, wRimY + 4), z, basaltDark);
    grid.fillBox(0, Math.min(topV - 4, wRimY + 4), z, Math.max(3, wEdge - 6), Math.min(topV - 4, wRimY + 4), z, basaltMoss);

    // East (+X) towering columnar basalt cliff wall
    const eEdge = Math.min(nx - 9, rcx + riverHalfW + fluteE);
    const eRimY = toY(28.0 + 2.4 * Math.sin(zBlock * 0.055 + 0.8));
    grid.fillBox(eEdge, skirtV, z, nx - 1, eRimY, z, fluteE ? basaltDark : basaltMid);
    grid.fillBox(Math.min(nx - 5, eEdge + 2), eRimY, z, nx - 1, eRimY, z, basaltMoss);
    grid.fillBox(Math.min(nx - 4, eEdge + 6), eRimY + 1, z, nx - 1, Math.min(topV - 4, eRimY + 4), z, basaltDark);
    grid.fillBox(Math.min(nx - 4, eEdge + 6), Math.min(topV - 4, eRimY + 4), z, nx - 1, Math.min(topV - 4, eRimY + 4), z, basaltMoss);

    // Ensure glowing jade-emerald river stays unobstructed cleanly between both basalt walls
    grid.fillBox(wEdge + 1, skirtV, z, eEdge - 1, skirtV, z, gokaseJade);
  }

  // 3. Iconic 17 m Manai Falls (`真名井の滝`) pouring off the -X basalt ledge + White Splash Ring!
  const fallsWallX = riverCenterX(fallsZCenter) - riverHalfW;
  const plungeX = fallsWallX + 3; // waterfall leaps gracefully 3 voxels into the emerald pool!
  // Upper feeder stream emerging through the mossy ledge notch at 17.5 m
  grid.fillBox(fallsWallX - 4, fallsLedgeY, fallsZCenter - 2, fallsWallX + 1, fallsLedgeY, fallsZCenter + 2, waterfallCore);
  grid.fillBox(fallsWallX - 2, fallsLedgeY + 1, fallsZCenter - 1, fallsWallX + 2, fallsLedgeY + 1, fallsZCenter + 1, waterfallFoam);
  // Plunging curved vertical cascade sheet (`waterfallFoam` [0.64,0.84,0.96] + `waterfallCore` for fxMode=7!)
  for (let y = skirtV + 1; y <= fallsLedgeY; y++) {
    const t = (fallsLedgeY - y) / Math.max(1, fallsLedgeY - skirtV);
    const arcX = Math.round(fallsWallX + 1 + 2.2 * Math.pow(t, 0.55));
    grid.fillBox(arcX - 1, y, fallsZCenter - 2, arcX, y, fallsZCenter + 2, waterfallCore);
    grid.fillBox(arcX, y, fallsZCenter - 1, arcX, y, fallsZCenter + 1, waterfallFoam);
  }
  // Luminous turquoise surge & crisp white circular splash foam ring in the Gokase emerald pool!
  grid.fillEllipsoid(plungeX + 1.5, skirtV, fallsZCenter + 0.5, 6.2, 0.7, 7.2, gokaseTurquoise);
  // Circular splash foam ring + churning bright plunge core
  for (let dz = -4; dz <= 4; dz++) {
    for (let dx = -3; dx <= 4; dx++) {
      const r = Math.hypot(dx - 0.5, dz);
      if (r <= 1.8 || (r >= 2.8 && r <= 3.9)) {
        const sx = plungeX + dx;
        const sz = fallsZCenter + dz;
        if (sx > fallsWallX && sx < riverCenterX(sz) + riverHalfW - 1) {
          grid.set(sx, skirtV, sz, splashWhite);
        }
      }
    }
  }
  grid.fillBox(plungeX - 1, skirtV + 1, fallsZCenter - 1, plungeX + 1, skirtV + 1, fallsZCenter + 1, splashWhite);
  // Subtle turquoise downstream current ribbon drifting toward +Z
  for (let z = fallsZCenter + 8; z <= nz - 10; z += 1) {
    const rcx = riverCenterX(z);
    const sw = Math.round(2 * Math.sin(z * 0.16));
    grid.fillBox(rcx + sw - 1, skirtV, z, rcx + sw + 1, skirtV, z, gokaseTurquoise);
  }

  // 4. Four Small Colorful Wooden Rowboats (vermilion, cedar, cream, pine) on the Calm Emerald Pool!
  const placeRowboat = (bx: number, bz: number, hullMat: number, withOars: boolean) => {
    // 3x6 wooden rowboat hull floating peacefully at water level (`skirtV + 1`)
    grid.fillBox(bx - 1, skirtV + 1, bz - 2, bx + 1, skirtV + 1, bz + 2, hullMat);
    grid.set(bx, skirtV + 1, bz - 3, hullMat); // tapered bow
    grid.set(bx, skirtV + 1, bz + 3, hullMat); // tapered stern
    // Open interior seating floor + wooden thwart bench
    grid.fillBox(bx, skirtV + 1, bz - 1, bx, skirtV + 1, bz + 1, woodAged);
    grid.set(bx, skirtV + 2, bz, woodAged);
    if (withOars) {
      grid.set(bx - 2, skirtV + 1, bz, woodAged);
      grid.set(bx + 2, skirtV + 1, bz, woodAged);
    }
  };
  placeRowboat(riverCenterX(74) + 3, 74, boatVermilion, true);
  placeRowboat(riverCenterX(86) - 3, 86, boatCedar, true);
  placeRowboat(riverCenterX(96) + 2, 96, boatCream, false);
  placeRowboat(riverCenterX(40) + 1, 40, boatPine, true);

  // 5. High Arched Gorge Stone/Concrete Viewing Bridge framing the far -Z canyon end (`z = 12..18`)
  const brZ0 = 12;
  const brZ1 = 18;
  const brDeckY = toY(25.2);
  const brCenterX = riverCenterX(15);
  const brHalfSpan = riverHalfW + 6;
  for (let x = brCenterX - brHalfSpan; x <= brCenterX + brHalfSpan; x++) {
    const u = (x - brCenterX) / brHalfSpan;
    const archY = toY(14.0 + 10.2 * Math.max(0, 1 - u * u));
    // Sweeping stone/concrete arch rib springing from both basalt walls
    grid.fillBox(x, archY - 1, brZ0, x, archY, brZ1, bridgeStone);
    // Clean vertical spandrel columns transferring deck load to the arch rib
    if (Math.abs(x - brCenterX) % 4 === 0 && brDeckY - 1 > archY) {
      grid.fillBox(x, archY + 1, brZ0, x, brDeckY - 1, brZ0, stoneDark);
      grid.fillBox(x, archY + 1, brZ1, x, brDeckY - 1, brZ1, stoneDark);
    }
    // Flat viewing bridge deck + crisp stone railings
    grid.fillBox(x, brDeckY, brZ0, x, brDeckY, brZ1, bridgeStone);
    grid.set(x, brDeckY + 1, brZ0, bridgeStone);
    grid.set(x, brDeckY + 1, brZ1, bridgeStone);
  }
  // 4 Warm Dusk Bridge Viewing Lanterns + Subtle Manai Falls Night Illumination Spotlights
  for (const lx of [brCenterX - 7, brCenterX + 7]) {
    for (const lz of [brZ0, brZ1]) {
      grid.set(lx, brDeckY + 2, lz, stoneDark);
      grid.set(lx, brDeckY + 3, lz, lanternWarm);
    }
  }
  // Subtle Takachiho Gorge summer-night illumination lamps tucked along the opposite basalt rim & dock ledge
  const eastFallsX = riverCenterX(fallsZCenter) + riverHalfW;
  grid.set(eastFallsX, skirtV + 2, fallsZCenter - 3, uplightWarm);
  grid.set(eastFallsX, skirtV + 2, fallsZCenter + 3, uplightWarm);
  grid.set(eastFallsX, skirtV + 2, fallsZCenter + 14, lanternWarm);

  // 6. Lush Overhanging Canyon Maples & Ferns (COL.seasonLeafDark/Mid/Light -> fxMode = 7) along BOTH rims!
  const plantRimMaple = (tx: number, baseY: number, tz: number, leanDirX: 1 | -1, crownR: number, crownH: number) => {
    const trunkTop = Math.min(topV - 4, baseY + 3);
    drawStrut(grid, tx, baseY, tz, tx + leanDirX * 2, trunkTop, tz, 0, bark);
    const cxM = tx + leanDirX * 2;
    const r = Math.round(crownR);
    const h = Math.round(crownH);
    const y0 = Math.min(topV - h - 1, trunkTop);
    // Crisp layered voxel maple canopy pads overhanging the columnar-basalt rim
    grid.fillBox(cxM - r, y0, tz - r, cxM + r, y0 + 1, tz + r, leafDark);
    grid.fillBox(cxM - r + 1, y0 + 1, tz - r + 1, cxM + r - 1, Math.min(topV - 1, y0 + h - 1), tz + r - 1, leafMid);
    grid.fillBox(cxM - r + 2, Math.min(topV - 1, y0 + h - 1), tz - r + 2, cxM + r - 2, Math.min(topV, y0 + h), tz + r - 2, leafLight);
    // Overhanging canyon fern/branch spray projecting inward over the gorge
    grid.fillBox(cxM + leanDirX * (r - 1), y0 - 1, tz - 1, cxM + leanDirX * (r + 1), y0, tz + 1, leafMid);
  };

  // West rim overhanging canyon maples (crowns reaching exact topV = 54 -> 34.30 m!)
  for (const [tz, r, h] of [
    [10, 4, 3],
    [28, 4, 4],
    [45, 4, 3],
    [68, 4, 4],
    [88, 4, 3],
    [104, 4, 3],
  ] as const) {
    const wx = Math.max(8, riverCenterX(tz) - riverHalfW - 4);
    const zBlock = Math.floor(tz / 8) * 8;
    const wy = toY(27.5 + 2.2 * Math.cos(zBlock * 0.065)) + 1;
    plantRimMaple(wx, wy, tz, 1, r, h);
  }
  // East rim overhanging canyon maples (framing the chasm opposite Manai Falls!)
  for (const [tz, r, h] of [
    [14, 4, 3],
    [34, 4, 4],
    [54, 5, 4],
    [74, 4, 4],
    [94, 4, 3],
    [106, 4, 3],
  ] as const) {
    const ex = Math.min(nx - 9, riverCenterX(tz) + riverHalfW + 4);
    const zBlock = Math.floor(tz / 8) * 8;
    const ey = toY(28.0 + 2.4 * Math.sin(zBlock * 0.055 + 0.8)) + 1;
    plantRimMaple(ex, ey, tz, -1, r, h);
  }
  // Ensure the tallest crown peak touches exact topV = 54 (34.30 m)
  const apexX = Math.min(nx - 9, riverCenterX(54) + riverHalfW + 2);
  grid.fillBox(apexX - 1, topV - 1, 53, apexX + 1, topV, 55, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 19. Cape Manzamo Elephant-Trunk Ryukyu Coral Cliff & Tobira-iwa (22 m, voxelSize = 0.85 m)
// ---------------------------------------------------------------------------

export function buildCapeManzamoRaw(): RawVoxelMesh {
  const s = 0.85;
  const skirtV = 8; // -6.80 m submerged coral reef base skirt (<= -6.0 m)
  const nx = 109; // 92.65 m E-W (meadow headland + elephant-trunk sea arch + Tobira-iwa stacks)
  const nz = 73; // 62.05 m N-S
  const topV = skirtV + Math.round(22 / s) - 1; // 26 * 0.85 = 22.10 m (+0.45%)
  const ny = topV + 2; // 35
  const icx = Math.floor(nx / 2); // 54
  const icz = Math.floor(nz / 2); // 36
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const coralLight = pal.add({ rgb: COL.coralLimestoneLight });
  const coralMid = pal.add({ rgb: COL.coralLimestoneMid });
  const coralWet = pal.add({ rgb: COL.coralLimestoneWet });
  const grassMuted = pal.add({ rgb: COL.grassMuted });
  const grassLight = pal.add({ rgb: COL.manzamoGrassLight });
  const pathSand = pal.add({ rgb: COL.sandPale });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const palmDark = pal.add({ rgb: COL.palmDark });
  const palmLight = pal.add({ rgb: COL.palmLight });
  const shimenawaGold = pal.add({ rgb: COL.shimenawaGold });
  const shideWhite = pal.add({ rgb: COL.shideWhite });
  const lampWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.75 });

  // IMPORTANT: Never place a flat water voxel slab at Y = 0.0 m (real East China Sea + planar reflection renders there).
  // Submerged coral seabed shelf strictly stops at y <= skirtV - 3 (top face = -1.70 m!).
  const seabedTopY = skirtV - 3; // y = 5 -> top face at -1.70 m
  const plateauY = skirtV + 22; // y = 30 -> top face at 23 * 0.85 = 19.55 m (flat 20 m meadow plateau!)

  // 1. Submerged Ryukyu Coral Seabed Shelf (-6.80 m .. -1.70 m) anchoring headland, arch & sea-stacks
  // Clean tiered reef plinths stop strictly at `seabedTopY = skirtV - 3` (top face = -1.70 m, zero Y=0 slab!).
  grid.fillBox(4, 0, 12, 62, seabedTopY, 60, coralWet);
  grid.fillBox(62, 0, 26, 86, seabedTopY, 46, coralWet);
  grid.fillBox(88, 0, 22, 106, seabedTopY, 43, coralWet);

  // 2. Sheer Undercut Ryukyu Coral-Limestone Headland (`万座毛`, -X to center, rising to 19.55 m)
  // Sculpted in 4 crisp geological Ryukyu coral-limestone strata tiers (tidal undercut -> overhanging meadow!)
  // Keeping tidal notch constant through y = skirtV-2..skirtV+3 guarantees ZERO coplanar ledge at Y = 0.0 m!
  const cliffStrata: readonly { y0: number; y1: number; shrink: number; mat: number }[] = [
    { y0: 0, y1: seabedTopY, shrink: 0, mat: coralWet },
    { y0: seabedTopY + 1, y1: skirtV + 3, shrink: 4, mat: coralWet },  // deep wave-carved tidal undercut notch!
    { y0: skirtV + 4, y1: skirtV + 13, shrink: 2, mat: coralMid },    // weathered honeycombed coral mid-cliff
    { y0: skirtV + 14, y1: plateauY - 1, shrink: 0, mat: coralLight }, // overhanging sunlit upper coral rim
    { y0: plateauY, y1: plateauY, shrink: 0, mat: grassMuted },       // broad emerald grassy meadow plateau
  ];
  for (const st of cliffStrata) {
    const rx = 28 - st.shrink;
    const rz = 22 - st.shrink;
    // 2-voxel coast contour steps create crisp geological limestone headlands with huge greedy savings!
    for (let z = icz - rz; z <= icz + rz; z += 2) {
      const dz = (z - icz) / Math.max(1, rz);
      const spanX = Math.floor(rx * Math.sqrt(Math.max(0, 1 - dz * dz)));
      const x0 = Math.max(4, 34 - spanX);
      const x1 = Math.min(62 - st.shrink, 34 + spanX);
      const zEnd = Math.min(icz + rz, z + 1);
      if (x0 <= x1) {
        grid.fillBox(x0, st.y0, z, x1, st.y1, zEnd, st.mat);
      }
    }
  }

  // Broad Flat Emerald-Green Grassy Meadow Swathes + Crushed-Coral Coastal Promenade Path (`y = plateauY`)
  grid.fillBox(14, plateauY, icz - 13, 50, plateauY, icz + 13, grassLight);
  grid.fillBox(26, plateauY, icz - 16, 48, plateauY, icz - 7, grassMuted);
  // Crisp crushed-coral coastal promenade walkway & rustic timber fence overlooking the elephant trunk
  grid.fillBox(50, plateauY, icz - 12, 52, plateauY, icz + 12, pathSand);
  grid.fillBox(16, plateauY, icz + 13, 52, plateauY, icz + 15, pathSand);
  grid.fillBox(53, plateauY + 2, icz - 12, 53, plateauY + 2, icz + 15, woodCedar);
  for (let z = icz - 12; z <= icz + 15; z += 4) {
    grid.fillBox(53, plateauY + 1, z, 53, plateauY + 2, z, woodAged);
  }
  grid.fillBox(16, plateauY + 2, icz + 16, 53, plateauY + 2, icz + 16, woodCedar);
  for (let x = 16; x <= 52; x += 4) {
    grid.fillBox(x, plateauY + 1, icz + 16, x, plateauY + 2, icz + 16, woodAged);
  }
  // Warm low dusk coastal bollard walkway lamps along the scenic promenade (guarantees nightVerts > 0!)
  for (const [lx, lz] of [
    [49, icz - 10],
    [49, icz - 2],
    [49, icz + 6],
    [49, icz + 12],
    [38, icz + 12],
    [24, icz + 12],
  ] as const) {
    grid.set(lx, plateauY + 1, lz, woodAged);
    grid.set(lx, plateauY + 2, lz, lampWarm);
  }

  // 3. Unmistakable Elephant-Trunk Coral-Limestone Sea Cliff (`象の鼻`) with TRUE OPEN HOLLOW SEA-ARCH!
  const trunkZ0 = icz - 6; // 30
  const trunkZ1 = icz + 6; // 42 (13 voxels = 11.05 m thick dramatic coral-limestone promontory!)

  // 3a. Upper Elephant Brow & Arch Bridge extending boldly eastward from headland (x = 54..81)
  grid.fillBox(54, plateauY - 6, trunkZ0 + 1, 78, plateauY - 4, trunkZ1 - 1, coralMid);
  grid.fillBox(54, plateauY - 3, trunkZ0, 80, plateauY - 1, trunkZ1, coralLight);
  grid.fillBox(54, plateauY, trunkZ0, 81, plateauY, trunkZ1, grassMuted);
  grid.fillBox(56, plateauY, trunkZ0 + 2, 75, plateauY, trunkZ1 - 2, grassLight);

  // 3b. Sculpted Sweeping Elephant-Trunk Sea Pillar descending cleanly into the East China Sea (x = 75..85)
  // Stratified clean tiers prevent any Y=0 horizontal top face while preserving the curved trunk silhouette!
  grid.fillBox(78, 0, icz - 4, 84, skirtV + 3, icz + 4, coralWet);       // wave-washed trunk tip plunging into sea
  grid.fillBox(77, skirtV + 4, icz - 5, 84, skirtV + 13, icz + 5, coralMid); // sweeping mid-trunk coral pillar
  grid.fillBox(76, skirtV + 14, icz - 5, 83, plateauY - 1, icz + 5, coralLight); // upper trunk curve joining brow

  // 3c. Carve TRUE OPEN HOLLOW SEA-ARCH WINDOW punched ALL THE WAY THROUGH along Z!
  // Arch opening spans x = 62..76 (~12.75 m wide) and y = seabedTopY+1 .. plateauY-4 (~16 m tall open sky & sea!)
  const archCx = 69;
  const archRx = 7.0;
  const archTopY = plateauY - 4; // 26 (overhanging 3.4 m thick coral arch bridge above!)
  const archSpringY = skirtV + 11; // 19
  for (let x = 62; x <= 76; x += 2) {
    const u = (x + 0.5 - archCx) / archRx;
    if (Math.abs(u) >= 1) continue;
    const vaultY = Math.round(archSpringY + (archTopY - archSpringY) * Math.sqrt(Math.max(0, 1 - u * u)));
    // Punch completely hollow all the way along Z so sunset sky & East China Sea shine directly through!
    grid.fillBox(x, seabedTopY + 1, trunkZ0 - 2, Math.min(76, x + 1), vaultY, trunkZ1 + 2, 0);
  }

  // 4. Low Ryukyu Coastal Shrubs & Screwpines (`Adan`, evergreen-safe!) crowning the meadow rim (peaking at topV = 22.10 m!)
  const plantCoastalShrub = (sx: number, sz: number, r: number, h: number) => {
    grid.fillBox(sx - r, plateauY + 1, sz - r, sx + r, plateauY + 1, sz + r, palmDark);
    grid.fillBox(sx - r + 1, plateauY + 2, sz - r + 1, sx + r - 1, Math.min(topV, plateauY + h), sz + r - 1, palmLight);
  };
  for (const [sx, sz, r, h] of [
    [16, icz - 11, 3, 2],
    [22, icz + 9, 3, 2],
    [31, icz - 14, 4, 2],
    [40, icz + 9, 3, 2],
    [12, icz + 1, 4, 3], // reaches exact topV = 33 -> 22.10 m!
    [47, icz - 11, 3, 2],
    [62, icz - 2, 2, 2],
  ] as const) {
    plantCoastalShrub(sx, sz, r, h);
  }

  // 5. Flanking Offshore Coral Sea-Stacks (`Tobira-iwa / 夫婦岩`) joined by a Golden `Shimenawa` Rope!
  const buildCoralSeaStack = (sx: number, sz: number, hVoxels: number, capR: number) => {
    const stackTop = skirtV + hVoxels;
    const waistR = Math.max(2, capR - 2);
    // Clean mushroom-undercut Ryukyu sea-stack strata (narrow wave-cut waist -> broad flat top, zero Y=0 shelf!)
    grid.fillBox(sx - waistR, 0, sz - waistR, sx + waistR, skirtV + 3, sz + waistR, coralWet);
    grid.fillBox(sx - capR + 1, skirtV + 4, sz - capR + 1, sx + capR - 1, skirtV + 8, sz + capR - 1, coralMid);
    grid.fillBox(sx - capR, skirtV + 9, sz - capR, sx + capR, stackTop, sz + capR, coralLight);
    // Tiny evergreen coastal scrub crowning the offshore limestone sea-stack
    const sR = Math.max(1, capR - 2);
    grid.fillBox(sx - sR, stackTop + 1, sz - sR, sx + sR, stackTop + 1, sz + sR, palmDark);
    return stackTop;
  };
  const stack1X = 94;
  const stack1Z = icz - 6;
  const stack1Top = buildCoralSeaStack(stack1X, stack1Z, 13, 4); // ~11.9 m tall husband stack
  const stack2X = 102;
  const stack2Z = icz + 1;
  const stack2Top = buildCoralSeaStack(stack2X, stack2Z, 10, 3); // ~9.3 m tall wife stack

  // Delicate golden sacred `shimenawa` rope & white `shide` streamers bridging the twin sea-stacks!
  const ropeSteps = 10;
  for (let i = 0; i <= ropeSteps; i++) {
    const t = i / ropeSteps;
    const rx = Math.round(stack1X + (stack2X - stack1X) * t);
    const rz = Math.round(stack1Z + (stack2Z - stack1Z) * t);
    const sag = Math.sin(t * Math.PI) * 2.2;
    const ry = Math.round(stack1Top + (stack2Top - stack1Top) * t - sag);
    grid.set(rx, ry, rz, shimenawaGold);
    if (i === 3 || i === 5 || i === 7) {
      grid.set(rx, ry - 1, rz, shideWhite);
    }
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}
