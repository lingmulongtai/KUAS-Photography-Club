/**
 * Bespoke Option-B orthogonal voxel landmark builders for East & North Japan
 * (Tokyo, Yokohama, Sendai, Sapporo, and Hakodate).
 *
 * Pure TypeScript (no DOM/WebGL side effects) suitable for Web Worker execution
 * and direct Node.js unit verification. All faces are strictly orthogonal cardinal
 * quads with baked 4-neighbor AO and HDR-calibrated linear RGB colors for ACES.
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
// Shared Pure Sculpting Helpers
// ---------------------------------------------------------------------------

const TWO_PI = Math.PI * 2;

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/** Deterministic integer hash in `[0, 1)` for realistic architectural lighting patterns. */
function hash2i(a: number, b: number): number {
  let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Normalized 5-pointed star distance ratio (`<= 1` inside, apex pointing `-Z`, crisp Goryokaku silhouette). */
function star5Ratio(dx: number, dz: number, outerR: number, innerR: number): number {
  const r = Math.hypot(dx, dz);
  if (r < 1e-4) return 0;
  const ang = Math.atan2(dz, dx) + Math.PI * 0.5;
  const sector = TWO_PI / 5;
  const wrapped = ((ang % sector) + sector) % sector;
  const half = sector * 0.5;
  const u = Math.abs(wrapped - half) / half; // 0 at valley, 1 at tip
  const limitR = innerR + (outerR - innerR) * Math.pow(u, 1.25);
  return r / Math.max(0.5, limitR);
}

/** Octagonal vertical voxel column centered at `(cx, cz)` across `[y0..y1]`. */
function fillOctagonY(
  grid: DenseVoxelGrid,
  cx: number,
  y0: number,
  y1: number,
  cz: number,
  r: number,
  matId: number,
): void {
  const ay = Math.max(0, Math.floor(Math.min(y0, y1)));
  const by = Math.min(grid.ny - 1, Math.floor(Math.max(y0, y1)));
  const ax = Math.max(0, Math.floor(cx - r));
  const bx = Math.min(grid.nx - 1, Math.ceil(cx + r));
  const az = Math.max(0, Math.floor(cz - r));
  const bz = Math.min(grid.nz - 1, Math.ceil(cz + r));
  const diagLim = r * 1.42;
  for (let z = az; z <= bz; z++) {
    const dz = Math.abs(z + 0.5 - cz);
    if (dz > r) continue;
    for (let x = ax; x <= bx; x++) {
      const dx = Math.abs(x + 0.5 - cx);
      if (dx > r || dx + dz > diagLim) continue;
      for (let y = ay; y <= by; y++) grid.set(x, y, z, matId);
    }
  }
}

/** Stepped traditional Japanese hip-and-gable roof with upturned corner eaves and crisp ridge beam. */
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
  opts?: { ridgeLenRatio?: number; skipRidge?: boolean; cornerFlare?: number; shrinkEnd?: number; ridgeAxis?: 'x' | 'z' },
): void {
  const count = Math.max(2, Math.round(layers));
  const ridgeLenRatio = opts?.ridgeLenRatio ?? 0.42;
  const skipRidge = opts?.skipRidge ?? false;
  const cornerFlare = opts?.cornerFlare ?? 1;
  const shrinkEnd = opts?.shrinkEnd ?? (skipRidge ? 0.36 : 0.88);
  const ridgeAxis = opts?.ridgeAxis ?? 'x';

  for (let l = 0; l < count; l++) {
    const t = l / Math.max(1, count - 1);
    const shrink = 1 - Math.pow(t, 0.85) * shrinkEnd;
    const rx =
      ridgeAxis === 'x'
        ? Math.max(skipRidge ? 1 : Math.max(1, halfW * ridgeLenRatio), halfW * Math.max(ridgeLenRatio, shrink))
        : Math.max(0.8, halfW * shrink);
    const rz =
      ridgeAxis === 'z'
        ? Math.max(skipRidge ? 1 : Math.max(1, halfD * ridgeLenRatio), halfD * Math.max(ridgeLenRatio, shrink))
        : Math.max(0.8, halfD * shrink);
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
    const ridgeHalfX = Math.max(1, Math.round(halfW * ridgeLenRatio));
    grid.fillBox(Math.round(cx - ridgeHalfX), topY, Math.round(cz), Math.round(cx + ridgeHalfX), topY, Math.round(cz), ridgeMat);
  } else {
    const ridgeHalfZ = Math.max(1, Math.round(halfD * ridgeLenRatio));
    grid.fillBox(Math.round(cx), topY, Math.round(cz - ridgeHalfZ), Math.round(cx), topY, Math.round(cz + ridgeHalfZ), ridgeMat);
  }
}

/** Draw a stepped 3D line between two voxel centers using a `halfThick` cube brush (0 = 1x1x1 voxel). */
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
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) * 1.5));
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

/** Plant a seasonal broadleaf/sakura tree using green-dominant foliage (`g > max(r,b)*1.6` for `fxMode = 5`). */
function plantSeasonalTree(
  grid: DenseVoxelGrid,
  tx: number,
  baseY: number,
  tz: number,
  trunkH: number,
  rx: number,
  ry: number,
  rz: number,
  barkMat: number,
  leafDark: number,
  leafMid: number,
  leafLight: number,
  lanternMat?: number,
): void {
  grid.fillBox(tx, baseY, tz, tx, baseY + trunkH, tz, barkMat);
  const cy = baseY + trunkH + Math.max(1, Math.round(ry * 0.55));
  grid.fillEllipsoid(tx + 0.5, cy + 0.5, tz + 0.5, rx, ry, rz, (x, y, z, d2) => {
    if (lanternMat && d2 > 0.65 && y === Math.round(cy - ry * 0.3) && (Math.abs(x - tx) + Math.abs(z - tz)) % 3 === 0) {
      return lanternMat;
    }
    if (y >= cy + ry * 0.25) return leafLight;
    return d2 > 0.55 && y < cy ? leafDark : leafMid;
  });
}

// ---------------------------------------------------------------------------
// HDR-Calibrated Linear RGB Palette Constants for East & North Japan
// ---------------------------------------------------------------------------

const COL_EAST = {
  // Shibuya Scramble & Yamanote Line
  shibuyaSilver: [0.48, 0.50, 0.54] as LinearRGB,
  shibuyaCharcoal: [0.075, 0.082, 0.098] as LinearRGB,
  shibuya109Red: [0.96, 0.14, 0.28] as LinearRGB,
  curtainGlass: [0.045, 0.075, 0.118] as LinearRGB,
  neonCyan: [0.10, 0.85, 1.0] as LinearRGB,
  neonMagenta: [1.0, 0.18, 0.62] as LinearRGB,
  neonGold: [1.0, 0.74, 0.16] as LinearRGB,
  neonEmerald: [0.12, 0.94, 0.48] as LinearRGB,
  neonWhite: [0.92, 0.96, 1.0] as LinearRGB,
  videoBlue: [0.14, 0.56, 1.0] as LinearRGB,
  videoCoral: [1.0, 0.30, 0.42] as LinearRGB,
  videoLime: [0.28, 0.95, 0.52] as LinearRGB,
  yamanoteGreen: [0.16, 0.54, 0.08] as LinearRGB,
  bridgeSteel: [0.22, 0.25, 0.29] as LinearRGB,
  bronzeStatue: [0.14, 0.11, 0.07] as LinearRGB,
  bronzeHighlight: [0.25, 0.20, 0.12] as LinearRGB,

  // Yokohama Red Brick & Sapporo Red Brick
  brickRed: [0.43, 0.112, 0.064] as LinearRGB,
  brickDark: [0.29, 0.074, 0.042] as LinearRGB,
  brickPlaza: [0.26, 0.13, 0.092] as LinearRGB,
  graniteCream: [0.56, 0.525, 0.445] as LinearRGB,
  granitePlinth: [0.32, 0.31, 0.285] as LinearRGB,
  ironDark: [0.055, 0.062, 0.072] as LinearRGB,

  // Yokohama InterContinental Hotel
  sailWhite: [0.58, 0.60, 0.63] as LinearRGB,
  sailSilver: [0.42, 0.45, 0.49] as LinearRGB,
  sailShadow: [0.26, 0.29, 0.34] as LinearRGB,
  hotelGlass: [0.042, 0.072, 0.116] as LinearRGB,
  crownGlow: [0.85, 0.92, 1.0] as LinearRGB,
  crownCyan: [0.28, 0.84, 1.0] as LinearRGB,
  winAmber: [0.98, 0.62, 0.24] as LinearRGB,

  // Asakusa Senso-ji & Historic Temples/Castles
  chochinCrimson: [0.98, 0.10, 0.035] as LinearRGB,
  titaniumRoof: [0.135, 0.148, 0.168] as LinearRGB,
  titaniumRidge: [0.22, 0.235, 0.255] as LinearRGB,
  sorinBronze: [0.54, 0.40, 0.13] as LinearRGB,
  goldGlow: [1.0, 0.76, 0.18] as LinearRGB,
  flagstoneLight: [0.42, 0.40, 0.37] as LinearRGB,
  flagstoneMid: [0.30, 0.285, 0.265] as LinearRGB,

  // Sendai Aoba Castle & Date Masamune
  ishigakiLight: [0.30, 0.292, 0.272] as LinearRGB,
  ishigakiMid: [0.22, 0.215, 0.202] as LinearRGB,
  ishigakiDark: [0.145, 0.142, 0.135] as LinearRGB,
  masamuneBronze: [0.072, 0.064, 0.052] as LinearRGB,
  masamuneHighlight: [0.16, 0.135, 0.095] as LinearRGB,
  masamuneCrescent: [0.95, 0.72, 0.14] as LinearRGB,

  // Sapporo Copper Dome & Ice Pavilion (verdigris kept teal g/b <= 1.35 so fxMode=5 never tints it pink!)
  verdigrisDark: [0.068, 0.195, 0.158] as LinearRGB,
  verdigrisMid: [0.098, 0.265, 0.212] as LinearRGB,
  verdigrisLight: [0.145, 0.345, 0.275] as LinearRGB,
  hokkaidoStarRed: [0.92, 0.12, 0.08] as LinearRGB,
  iceCrystal: [0.46, 0.64, 0.74] as LinearRGB,
  iceGlow: [0.42, 0.86, 1.0] as LinearRGB,
  fountainWater: [0.036, 0.115, 0.185] as LinearRGB,
  fountainJet: [0.76, 0.94, 1.0] as LinearRGB,
  // Non-trigger lawn turf (g <= max(r,b)*1.50) so grass stays natural while trees bloom in fxMode=5
  parkLawn: [0.088, 0.122, 0.062] as LinearRGB,
  parkLawnShade: [0.065, 0.092, 0.048] as LinearRGB,

  // Goryokaku Moat & Ramparts
  moatDeep: [0.026, 0.076, 0.148] as LinearRGB,
  moatEdge: [0.042, 0.118, 0.195] as LinearRGB,
  earthRampart: [0.155, 0.142, 0.092] as LinearRGB,
  gravelPath: [0.39, 0.365, 0.32] as LinearRGB,

  // Seasonal green-dominant foliage (strictly rgb.g > max(r,b)*1.6 for fxMode=5 sakura/autumn shader)
  foliageDark: [0.055, 0.17, 0.038] as LinearRGB,
  foliageMid: [0.105, 0.29, 0.06] as LinearRGB,
  foliageLight: [0.19, 0.40, 0.095] as LinearRGB,

  // Mt. Hakodate Basalt & Observatory
  basaltDark: [0.095, 0.098, 0.106] as LinearRGB,
  basaltMid: [0.155, 0.158, 0.165] as LinearRGB,
  gondolaBlue: [0.06, 0.26, 0.58] as LinearRGB,

  // Kamakura Daibutsu verdigris bronze (strictly g <= max(r,b)*1.4 so fxMode=5 never tints bronze!)
  daibutsuCrease: [0.058, 0.098, 0.084] as LinearRGB,
  daibutsuDark: [0.082, 0.138, 0.118] as LinearRGB,
  daibutsuMid: [0.12, 0.20, 0.17] as LinearRGB,
  daibutsuLight: [0.18, 0.28, 0.24] as LinearRGB,
  urnaPaleGold: [0.88, 0.80, 0.52] as LinearRGB,

  // Nikko Sugi evergreen cedars & mossy stone (strictly g <= max(r,b)*1.4 so cedars stay evergreen!)
  sugiDark: [0.036, 0.052, 0.038] as LinearRGB,
  sugiMid: [0.056, 0.080, 0.058] as LinearRGB,
  sugiLight: [0.082, 0.116, 0.084] as LinearRGB,
  mossStone: [0.155, 0.188, 0.138] as LinearRGB,
  copperBlack: [0.064, 0.072, 0.082] as LinearRGB,

  // Otaru Canal & Ginzan Onsen stone masonry, waters & Taisho lighting
  tuffCream: [0.50, 0.468, 0.402] as LinearRGB,
  sandstoneWarm: [0.415, 0.335, 0.238] as LinearRGB,
  brickCharcoal: [0.165, 0.162, 0.172] as LinearRGB,
  terracottaRoof: [0.34, 0.108, 0.068] as LinearRGB,
  canalDeep: [0.020, 0.052, 0.105] as LinearRGB,
  canalEdge: [0.032, 0.082, 0.145] as LinearRGB,
  streamTeal: [0.028, 0.092, 0.125] as LinearRGB,
  foamWhite: [0.68, 0.72, 0.76] as LinearRGB,
  gasAmber: [1.0, 0.64, 0.22] as LinearRGB,
  shojiWarm: [1.0, 0.56, 0.20] as LinearRGB,
  lanternRed: [0.98, 0.24, 0.08] as LinearRGB,

  // Wave 4: Matsushima, Hirosaki, Biei Blue Pond, Enoshima Sea Candle & Kamikochi
  // Coastal red/black pines (strictly g <= max(r,b)*1.45 so they stay evergreen in fxMode = 5)
  pineDark: [0.024, 0.060, 0.042] as LinearRGB,
  pineMid: [0.040, 0.095, 0.066] as LinearRGB,
  pineLight: [0.062, 0.138, 0.096] as LinearRGB,
  matsushimaTuffLight: [0.46, 0.445, 0.405] as LinearRGB,
  matsushimaTuffMid: [0.33, 0.320, 0.295] as LinearRGB,
  matsushimaTuffDark: [0.185, 0.182, 0.172] as LinearRGB,
  // Biei Shirogane Blue Pond mineral turquoise (strictly isWaterSurface: r<=0.055, b<=0.25, g/b in [0.82..0.93])
  bieiWaterCenter: [0.022, 0.195, 0.238] as LinearRGB,
  bieiWaterEdge: [0.032, 0.228, 0.246] as LinearRGB,
  bieiSpotCool: [0.30, 0.76, 1.0] as LinearRGB,
  // Enoshima Sea Candle Shonan-no-Hoseki LED strands & rotating beacon lens
  seaCandleLed: [0.18, 0.72, 1.0] as LinearRGB,
  seaCandleBeacon: [1.0, 0.94, 0.76] as LinearRGB,
  // Kamikochi glacial Azusa River (strictly isWaterSurface: r<=0.055, b<=0.25, g/b in [0.75..1.15])
  azusaRiverCenter: [0.024, 0.182, 0.192] as LinearRGB,
  azusaRiverEdge: [0.036, 0.218, 0.212] as LinearRGB,
  alpineGraniteLight: [0.49, 0.485, 0.470] as LinearRGB,
  alpineGraniteMid: [0.34, 0.335, 0.325] as LinearRGB,
} as const;

// ---------------------------------------------------------------------------
// 1. Upgraded Shibuya Scramble Crossing (48 m, voxelSize = 1.25 m)
// ---------------------------------------------------------------------------

export function buildShibuyaScrambleUpgradedRaw(): RawVoxelMesh {
  const s = 1.25;
  const skirtV = 3; // -3.75 m foundation skirt
  const nx = 73; // 91.25 m E-W
  const nz = 73; // 91.25 m N-S
  const topV = skirtV + Math.round(48 / s) - 1; // 38 * 1.25 = 47.50 m (-1.04%)
  const ny = topV + 2; // 42
  const icx = Math.floor(nx / 2); // 36
  const icz = Math.floor(nz / 2); // 36
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const asphalt = pal.add({ rgb: VOXEL_PALETTE.asphaltWet });
  const crosswalk = pal.add({ rgb: VOXEL_PALETTE.crosswalk });
  const laneMark = pal.add({ rgb: VOXEL_PALETTE.laneMark });
  const sidewalk = pal.add({ rgb: VOXEL_PALETTE.sidewalkTile });
  const curbTop = pal.add({ rgb: VOXEL_PALETTE.curbTop });
  const silver = pal.add({ rgb: COL_EAST.shibuyaSilver });
  const charcoal = pal.add({ rgb: COL_EAST.shibuyaCharcoal });
  const glass = pal.add({ rgb: COL_EAST.curtainGlass });
  const steel = pal.add({ rgb: COL_EAST.bridgeSteel });
  const jrSilver = pal.add({ rgb: VOXEL_PALETTE.jrSilver });
  const yamanoteGreen = pal.add({ rgb: COL_EAST.yamanoteGreen });
  const graniteLight = pal.add({ rgb: COL_EAST.graniteCream });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const bronze = pal.add({ rgb: COL_EAST.bronzeStatue });
  const bronzeHi = pal.add({ rgb: COL_EAST.bronzeHighlight });
  const greenery = pal.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const taxiYellow = pal.add({ rgb: VOXEL_PALETTE.carTaxiYellow });
  const carWhite = pal.add({ rgb: VOXEL_PALETTE.carWhite });
  const carBlack = pal.add({ rgb: VOXEL_PALETTE.carBlack });

  // Emissives: QFRONT video screen uses emit: 2.2 so fragment shader fxMode=4 animates video billboard!
  const qVideoCyan = pal.add({ rgb: COL_EAST.neonCyan, emit: 2.2 });
  const qVideoMagenta = pal.add({ rgb: COL_EAST.videoCoral, emit: 2.2 });
  const qVideoGold = pal.add({ rgb: COL_EAST.neonGold, emit: 2.2 });
  const qVideoBlue = pal.add({ rgb: COL_EAST.videoBlue, emit: 2.2 });
  const qVideoWhite = pal.add({ rgb: COL_EAST.neonWhite, emit: 2.2 });
  const qVideoLime = pal.add({ rgb: COL_EAST.videoLime, emit: 2.2 });

  const red109 = pal.add({ rgb: COL_EAST.shibuya109Red, emit: 2.0 });
  const neonCyan = pal.add({ rgb: COL_EAST.neonCyan, emit: 1.92 });
  const neonMagenta = pal.add({ rgb: COL_EAST.neonMagenta, emit: 1.92 });
  const neonGold = pal.add({ rgb: COL_EAST.neonGold, emit: 1.88 });
  const neonEmerald = pal.add({ rgb: COL_EAST.neonEmerald, emit: 1.88 });
  const neonWhite = pal.add({ rgb: COL_EAST.neonWhite, emit: 2.0 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.48 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.0 });
  const headlight = pal.add({ rgb: VOXEL_PALETTE.headlight, emit: 2.0 });
  const taillight = pal.add({ rgb: VOXEL_PALETTE.taillight, emit: 1.65 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const roadY = skirtV;

  // 1. Subterranean foundation skirt + full intersection asphalt surface
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, roadY, 1, nx - 2, roadY, nz - 2, asphalt);

  // Corner sidewalk quadrants leaving wide 5-way crossing avenues (~27.5 m clear)
  const plazaHalf = 11;
  const corners: readonly [number, number, number, number][] = [
    [1, 1, icx - plazaHalf, icz - plazaHalf], // NW (SHIBUYA 109)
    [icx + plazaHalf, 1, nx - 2, icz - plazaHalf], // NE (QFRONT + JR flank)
    [1, icz + plazaHalf, icx - plazaHalf, nz - 2], // SW (Center-Gai / Mark City)
    [icx + plazaHalf, icz + plazaHalf, nx - 2, nz - 2], // SE (Hachiko Square + Station flank)
  ];
  for (const [x0, z0, x1, z1] of corners) {
    grid.fillBox(x0, roadY, z0, x1, roadY + 1, z1, sidewalk);
  }
  // Crisp granite curb trim lining the 4 crossing corners & small triangular center curb islands
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const cx0 = icx + sx * plazaHalf;
      const cz0 = icz + sz * plazaHalf;
      grid.fillBox(cx0, roadY + 1, cz0, cx0 + sx * 4, roadY + 1, cz0, curbTop);
      grid.fillBox(cx0, roadY + 1, cz0, cx0, roadY + 1, cz0 + sz * 4, curbTop);
      // Corner streetlamp pole + overhanging luminaire arm
      grid.fillBox(cx0 + sx, roadY + 2, cz0 + sz, cx0 + sx, roadY + 6, cz0 + sz, charcoal);
      grid.set(cx0, roadY + 6, cz0 + sz, charcoal);
      grid.set(cx0, roadY + 5, cz0 + sz, lampLed);
    }
  }
  // Median refuge curb islands on North & West avenues
  grid.fillBox(icx - 1, roadY + 1, 2, icx + 1, roadY + 1, icz - plazaHalf - 5, curbTop);
  grid.fillBox(2, roadY + 1, icz - 1, icx - plazaHalf - 5, roadY + 1, icz + 1, curbTop);

  // 2. Iconic Zebra & Diagonal X Shibuya Scramble Crosswalks + Stop Lines
  for (let dx = -plazaHalf + 2; dx <= plazaHalf - 2; dx += 2) {
    grid.fillBox(icx + dx, roadY, icz - plazaHalf - 2, icx + dx, roadY, icz - plazaHalf + 2, crosswalk);
    grid.fillBox(icx + dx, roadY, icz + plazaHalf - 2, icx + dx, roadY, icz + plazaHalf + 2, crosswalk);
  }
  for (let dz = -plazaHalf + 2; dz <= plazaHalf - 2; dz += 2) {
    grid.fillBox(icx - plazaHalf - 2, roadY, icz + dz, icx - plazaHalf + 2, roadY, icz + dz, crosswalk);
    grid.fillBox(icx + plazaHalf - 2, roadY, icz + dz, icx + plazaHalf + 2, roadY, icz + dz, crosswalk);
  }
  // Bold diagonal X scramble crosswalks cutting straight through the heart of the intersection
  for (let d = -plazaHalf + 2; d <= plazaHalf - 2; d++) {
    if (Math.abs(d) % 2 === 0) {
      grid.fillBox(icx + d - 1, roadY, icz + d, icx + d + 1, roadY, icz + d, crosswalk);
      grid.fillBox(icx + d - 1, roadY, icz - d, icx + d + 1, roadY, icz - d, crosswalk);
    }
  }
  // Crisp white stop lines on approaches
  grid.fillBox(icx - plazaHalf + 2, roadY, icz + plazaHalf + 4, icx - 2, roadY, icz + plazaHalf + 4, laneMark);
  grid.fillBox(icx + 2, roadY, icz - plazaHalf - 4, icx + plazaHalf - 2, roadY, icz - plazaHalf - 4, laneMark);
  grid.fillBox(icx - plazaHalf - 4, roadY, icz + 2, icx - plazaHalf - 4, roadY, icz + plazaHalf - 2, laneMark);

  // Waiting Tokyo taxis & cars at the stop lines for scale and nocturnal headlight glow
  const placeCarZ = (x: number, z: number, bodyMat: number, dirZ: 1 | -1) => {
    grid.fillBox(x, roadY + 1, z - 1, x + 1, roadY + 1, z + 1, bodyMat);
    grid.fillBox(x, roadY + 2, z, x + 1, roadY + 2, z, glass);
    grid.set(x, roadY + 1, z + dirZ, headlight);
    grid.set(x + 1, roadY + 1, z + dirZ, headlight);
    grid.set(x, roadY + 1, z - dirZ, taillight);
  };
  placeCarZ(icx - 7, icz + plazaHalf + 7, taxiYellow, -1);
  placeCarZ(icx - 4, icz + plazaHalf + 9, carWhite, -1);
  placeCarZ(icx + 4, icz - plazaHalf - 7, taxiYellow, 1);
  placeCarZ(icx + 7, icz - plazaHalf - 10, carBlack, 1);

  // 3. Hachiko Square & Bronze Hachiko Statue on Stone Pedestal (SE Plaza)
  const hx = icx + plazaHalf + 5; // 52
  const hz = icz + plazaHalf + 5; // 52
  // Landscaped Hachiko plaza planter bed
  grid.fillBox(hx - 4, roadY + 2, hz - 4, hx + 4, roadY + 2, hz + 4, graniteBase);
  grid.fillBox(hx - 3, roadY + 2, hz - 3, hx + 3, roadY + 2, hz + 3, greenery);
  // Stepped stone pedestal
  grid.fillBox(hx - 2, roadY + 2, hz - 2, hx + 2, roadY + 3, hz + 2, graniteBase);
  grid.fillBox(hx - 1, roadY + 4, hz - 1, hx + 1, roadY + 5, hz + 1, graniteLight);
  // Uplights at pedestal corners
  grid.set(hx - 2, roadY + 3, hz - 2, lampLed);
  grid.set(hx + 2, roadY + 3, hz - 2, lampLed);
  // Sculpted Bronze Hachiko Akita Silhouette (seated facing NW toward the crossing!)
  grid.fillBox(hx, roadY + 6, hz, hx + 1, roadY + 6, hz + 1, bronze); // seated haunches
  grid.fillBox(hx - 1, roadY + 6, hz - 1, hx, roadY + 7, hz, bronze); // upright chest & front paws
  grid.set(hx - 1, roadY + 8, hz - 1, bronzeHi); // alert head looking toward Shibuya Station / crossing
  grid.set(hx + 1, roadY + 7, hz + 1, bronzeHi); // curled Akita tail

  // 4. Elevated JR Yamanote Line Railway Bridge & Train along East Flank
  const railX0 = nx - 10; // 63
  const railX1 = nx - 4;  // 69
  const deckY = roadY + 6; // +7.5 m elevated viaduct deck
  // Steel bridge piers flanking the east avenue (keeping crossing road open beneath!)
  for (const pz of [5, 16, icz - plazaHalf - 1, icz + plazaHalf + 1, 56, nz - 6]) {
    grid.fillBox(railX0, roadY + 1, pz, railX0 + 1, deckY - 1, pz + 1, steel);
    grid.fillBox(railX1 - 1, roadY + 1, pz, railX1, deckY - 1, pz + 1, steel);
  }
  // Box girder railway deck spanning full N-S east flank with JR green fascia stripe
  grid.fillBox(railX0, deckY, 2, railX1, deckY + 1, nz - 3, steel);
  grid.fillBox(railX0, deckY + 1, 2, railX0, deckY + 1, nz - 3, yamanoteGreen);
  grid.fillBox(railX1, deckY + 1, 2, railX1, deckY + 1, nz - 3, yamanoteGreen);
  // Track ballast bed & parapet walls
  grid.fillBox(railX0 + 1, deckY + 1, 2, railX1 - 1, deckY + 1, nz - 3, concreteDark);
  // Overhead catenary portal masts
  for (let z = 8; z <= nz - 8; z += 14) {
    grid.fillBox(railX0, deckY + 2, z, railX0, deckY + 6, z, silver);
    grid.fillBox(railX1, deckY + 2, z, railX1, deckY + 6, z, silver);
    grid.fillBox(railX0, deckY + 6, z, railX1, deckY + 6, z, silver);
  }
  // Sleek Twin JR Yamanote Line E235 Trains on parallel tracks crossing the viaduct!
  for (const [tx, czList, headZ] of [
    [railX0 + 1, [[10, 22], [24, 36], [38, 50]] as const, 50],
    [railX0 + 4, [[18, 30], [32, 44], [46, 58]] as const, 18],
  ] as const) {
    for (const [cz0, cz1] of czList) {
      grid.fillBox(tx, deckY + 2, cz0, tx + 1, deckY + 4, cz1, jrSilver);
      grid.fillBox(tx, deckY + 2, cz0, tx + 1, deckY + 2, cz1, yamanoteGreen);
      for (let z = cz0 + 1; z <= cz1 - 1; z += 2) {
        grid.set(tx, deckY + 3, z, winWarm);
        grid.set(tx + 1, deckY + 3, z, winWarm);
      }
    }
    grid.fillBox(tx, deckY + 2, headZ, tx + 1, deckY + 4, headZ, yamanoteGreen);
    grid.set(tx, deckY + 2, headZ, headlight);
    grid.set(tx + 1, deckY + 2, headZ, headlight);
  }
  // Pedestrian walk-signal poles framing all 4 scramble crossing corners
  for (const [px, pz] of [
    [icx - plazaHalf + 1, icz - plazaHalf + 1],
    [icx + plazaHalf - 1, icz - plazaHalf + 1],
    [icx - plazaHalf + 1, icz + plazaHalf - 1],
    [icx + plazaHalf - 1, icz + plazaHalf - 1],
  ] as const) {
    grid.fillBox(px, roadY + 1, pz, px, roadY + 4, pz, charcoal);
    grid.set(px, roadY + 4, pz, neonEmerald);
    grid.set(px, roadY + 3, pz, red109);
  }

  // 5. Iconic Cylindrical SHIBUYA 109 Tower (NW Corner, exact height 47.5 m)
  const c109x = icx - 21; // 15
  const c109z = icz - 20; // 16
  const r109 = 9.0;
  const y109Top = topV - 3;
  for (let y = roadY + 2; y <= y109Top; y++) {
    const hM = (y - skirtV) * s;
    const isMarquee = hM >= 34 && hM <= 41.5;
    const isLobby = hM <= 8.5;
    const isBand = (y - roadY) % 4 === 0;
    const ax = Math.max(2, Math.floor(c109x - r109 - 1));
    const bx = Math.min(nx - 3, Math.ceil(c109x + r109 + 1));
    const az = Math.max(2, Math.floor(c109z - r109 - 1));
    const bz = Math.min(nz - 3, Math.ceil(c109z + r109 + 1));
    for (let z = az; z <= bz; z++) {
      const dz = z - c109z;
      for (let x = ax; x <= bx; x++) {
        const dx = x - c109x;
        const d = Math.hypot(dx, dz);
        if (d > r109) continue;
        if (d < r109 - 1.35) {
          grid.set(x, y, z, concreteMid);
          continue;
        }
        const facingCrossing = dx > -1.5 && dz > -1.5;
        if (isMarquee && facingCrossing) {
          // Iconic glowing red crown band with white "109" graphic motif
          const stripe = (Math.floor(dx + dz) + y) % 4 === 0;
          grid.set(x, y, z, stripe ? neonWhite : red109);
        } else if (isLobby) {
          grid.set(x, y, z, facingCrossing && (Math.abs(dx - dz) < 4 || y >= roadY + 4) ? winWarm : glass);
        } else if (isBand) {
          grid.set(x, y, z, silver);
        } else {
          const angSeg = Math.floor(((Math.atan2(dz, dx) + Math.PI) / TWO_PI) * 16);
          grid.set(x, y, z, angSeg % 4 === 0 ? silver : angSeg % 4 === 2 && facingCrossing ? neonMagenta : glass);
        }
      }
    }
  }
  // SHIBUYA 109 vertical neon sign blade on the SE crossing flank
  grid.fillBox(c109x + 8, roadY + 8, c109z + 5, c109x + 9, y109Top - 4, c109z + 6, red109);
  grid.fillBox(c109x + 9, roadY + 10, c109z + 6, c109x + 9, y109Top - 6, c109z + 6, neonWhite);
  // Glowing red rooftop drum crown & always-lit red beacon at topV
  grid.fillCylinderY(c109x + 0.5, y109Top + 1, topV - 1, c109z + 0.5, 5.6, 5.6, red109);
  grid.fillCylinderY(c109x + 0.5, topV - 1, topV - 1, c109z + 0.5, 3.6, 3.6, silver);
  grid.set(c109x, topV, c109z, beaconRed);

  // 6. QFRONT Curved Media Building (North side overlooking crossing, emit: 2.2 giant video screen!)
  const qx0 = icx - 4;  // 32
  const qx1 = icx + 21; // 57
  const qz0 = 4;
  const qz1 = icz - plazaHalf - 2; // 23
  const qTop = toY(43);
  const qScreenPalette = [qVideoCyan, qVideoMagenta, qVideoGold, qVideoBlue, qVideoWhite, qVideoLime] as const;

  for (let z = qz0; z <= qz1; z++) {
    for (let x = qx0; x <= qx1; x++) {
      // Gently curved convex media facade bowing south (+Z) over the crossing
      const u = (x - (qx0 + qx1) * 0.5) / ((qx1 - qx0) * 0.5);
      const curvedFrontZ = Math.round(qz1 - 2.2 * u * u);
      if (z > curvedFrontZ) continue;
      for (let y = roadY + 2; y <= qTop; y++) {
        const isFront = z === curvedFrontZ;
        const isWest = x === qx0;
        const isEast = x === qx1;
        if (y <= roadY + 5 && (isFront || isWest)) {
          // 2F Starbucks panoramic warm-lit glass wrap overlooking Shibuya Scramble!
          const isMullion = (x - qx0) % 4 === 0 || y === roadY + 2 || y === roadY + 5;
          grid.set(x, y, z, isMullion ? charcoal : winWarm);
        } else if (isFront && y >= roadY + 7 && y <= qTop - 3 && x >= qx0 + 2 && x <= qx1 - 2) {
          // Massive QFRONT high-emit (emit: 2.2) video screen facade for fxMode = 4!
          const band = (Math.floor((x - qx0) / 4) + Math.floor((y - roadY) / 4)) % qScreenPalette.length;
          grid.set(x, y, z, qScreenPalette[band]);
        } else if (isWest && y >= roadY + 8 && y <= qTop - 4 && z >= qz0 + 4 && z <= curvedFrontZ - 1) {
          // Secondary SW return LED video panel
          const band = (Math.floor((z - qz0) / 3) + Math.floor((y - roadY) / 4) + 2) % qScreenPalette.length;
          grid.set(x, y, z, qScreenPalette[band]);
        } else if ((isEast || z === qz0) && y % 4 === 0) {
          grid.set(x, y, z, silver);
        } else {
          grid.set(x, y, z, charcoal);
        }
      }
    }
  }
  // QFRONT illuminated rooftop media sign crest & parapet
  grid.fillBox(qx0 + 2, qTop + 1, qz0 + 2, qx1 - 2, qTop + 2, qz1 - 4, silver);
  grid.fillBox(qx0 + 5, qTop + 1, qz1 - 3, qx1 - 5, qTop + 2, qz1 - 3, neonWhite);

  // 7. Framing Commercial Neon Towers & Vertical Billboards (SW Center-Gai & S-SE Station Block)
  const fillCommercialTower = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    topM: number,
    faceX: number,
    faceZ: number,
    seed: number,
  ) => {
    const ty = toY(topM);
    grid.fillBox(x0, roadY + 2, z0, x1, ty, z1, seed === 0 ? concreteMid : charcoal);
    // Warm retail arcade & office bands
    for (let y = roadY + 3; y <= ty - 2; y += 3) {
      const m = (y + seed) % 2 === 0 ? winWarm : glass;
      grid.fillBox(x0 + 1, y, faceZ, x1 - 1, y + 1, faceZ, m);
      grid.fillBox(faceX, y, z0 + 1, faceX, y + 1, z1 - 1, m);
    }
    // Iconic Shibuya glowing rooftop billboard + vertical Japanese neon blade signs
    const signs = [neonCyan, neonGold, neonMagenta, neonEmerald] as const;
    grid.fillBox(faceX, roadY + 6, faceZ, faceX, ty - 1, faceZ, signs[seed % signs.length]);
    const innerX = faceX === x1 ? x1 - 4 : x0 + 4;
    grid.fillBox(innerX, roadY + 8, faceZ, innerX + 1, ty - 2, faceZ, signs[(seed + 1) % signs.length]);
    const innerZ = faceZ === z1 ? z1 - 4 : z0 + 4;
    grid.fillBox(faceX, roadY + 9, innerZ, faceX, ty - 3, innerZ + 1, signs[(seed + 2) % signs.length]);
    // Rooftop LED crown billboard
    grid.fillBox(x0 + 2, ty + 1, faceZ, x1 - 2, ty + 3, faceZ, signs[(seed + 3) % signs.length]);
  };

  // SW Center-Gai / Mark City commercial neon block
  fillCommercialTower(3, icz + plazaHalf + 2, icx - plazaHalf - 2, nz - 4, 37, icx - plazaHalf - 2, icz + plazaHalf + 2, 0);
  // Center-Gai illuminated overhead neon entrance arch spanning west street flank
  grid.fillBox(icx - plazaHalf - 1, roadY + 7, icz + 5, icx - plazaHalf - 1, roadY + 8, icz + 10, neonMagenta);
  grid.fillBox(icx - plazaHalf - 1, roadY + 2, icz + 5, icx - plazaHalf - 1, roadY + 6, icz + 5, silver);
  grid.fillBox(icx - plazaHalf - 1, roadY + 2, icz + 10, icx - plazaHalf - 1, roadY + 6, icz + 10, silver);

  // S-SE Station-side commercial block tucked cleanly south of Hachiko Square & west of JR Yamanote bridge
  fillCommercialTower(icx + plazaHalf + 1, icz + plazaHalf + 11, railX0 - 3, nz - 3, 35, icx + plazaHalf + 1, icz + plazaHalf + 11, 1);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 2. Yokohama Red Brick Warehouses — Twin Buildings 1 & 2 + Plaza (16 m, voxelSize = 0.6 m)
// ---------------------------------------------------------------------------

export function buildYokohamaAkarengaRaw(): RawVoxelMesh {
  const s = 0.6;
  const skirtV = 6; // -3.6 m harbor pier foundation skirt
  const nx = 125; // 75.0 m long along bayfront
  const nz = 93;  // 55.8 m across Buildings 1 & 2 + Event Plaza
  const topV = skirtV + Math.round(16 / s) - 1; // 27 * 0.6 = 16.20 m (+1.25%)
  const ny = topV + 2; // 34
  const icx = Math.floor(nx / 2); // 62
  const icz = Math.floor(nz / 2); // 46
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const graniteCream = pal.add({ rgb: COL_EAST.graniteCream });
  const brick = pal.add({ rgb: COL_EAST.brickRed });
  const brickDark = pal.add({ rgb: COL_EAST.brickDark });
  const plazaBrick = pal.add({ rgb: COL_EAST.brickPlaza });
  const slate = pal.add({ rgb: VOXEL_PALETTE.slateRoof });
  const slateHi = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const glass = pal.add({ rgb: COL_EAST.curtainGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.60 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.15 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.2 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const groundY = skirtV;

  // 1. Subterranean foundation skirt + brick event plaza paving
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, plazaBrick);
  // Crisp granite stone promenade borders & geometric plaza inlays between Buildings 1 & 2
  grid.fillBox(1, groundY, 1, nx - 2, groundY, 3, graniteBase);
  grid.fillBox(1, groundY, nz - 4, nx - 2, groundY, nz - 2, graniteBase);
  grid.fillBox(4, groundY, icz - 4, nx - 5, groundY, icz + 4, graniteBase);
  grid.fillBox(6, groundY, icz - 2, nx - 7, groundY, icz + 2, graniteCream);

  /** Build one Meiji-era Yokohama Red Brick Warehouse spanning `[x0..x1] x [z0..z1]`. */
  const buildWarehouse = (x0: number, x1: number, z0: number, z1: number, plazaFaceDir: 1 | -1, withIronBalcony: boolean) => {
    const wallY0 = groundY + 1;
    const wallTop = groundY + 17; // +10.2 m masonry eaves
    const roofBase = wallTop + 1;
    const roofLayers = 7; // +14.4 m roof ridge
    const midX = Math.round((x0 + x1) * 0.5);
    const midZ = Math.round((z0 + z1) * 0.5);
    const halfD = Math.floor((z1 - z0) * 0.5);

    // Granite plinth base + solid terracotta-red brick volume
    grid.fillBox(x0, wallY0, z0, x1, wallY0 + 1, z1, graniteBase);
    grid.fillBox(x0, wallY0 + 2, z0, x1, wallTop, z1, brick);

    // Cream granite horizontal belt courses (between 1F/2F, 2F/3F, and projecting eave cornice!)
    for (const by of [wallY0 + 6, wallY0 + 11, wallTop]) {
      grid.fillBox(x0, by, z0, x1, by, z1, graniteCream);
    }
    // Granite corner quoins (2-voxel architectural blocks for clean masonry & greedy merge)
    for (const qx of [x0, x1]) {
      for (const qz of [z0, z1]) {
        for (let y = wallY0 + 2; y < wallTop; y++) {
          if (((y - wallY0) >> 1) % 2 === 0) grid.set(qx, y, qz, graniteCream);
        }
      }
    }

    // Recessed warm-glowing arched windows along North & South long facades (10-voxel bay rhythm)
    for (let bx = x0 + 7; bx <= x1 - 7; bx += 10) {
      for (const [fz, inZ] of [
        [z0, z0 + 1],
        [z1, z1 - 1],
      ] as const) {
        // 1F wide arched cargo doorway / arcade window (recessed 1 voxel deep)
        grid.fillBox(bx - 1, wallY0 + 1, fz, bx + 1, wallY0 + 4, fz, 0);
        grid.fillBox(bx - 1, wallY0 + 1, inZ, bx + 1, wallY0 + 4, inZ, winWarm);
        grid.fillBox(bx - 1, wallY0 + 5, fz, bx + 1, wallY0 + 5, fz, graniteCream);
        // 2F & 3F recessed arched windows with crisp granite lintels
        for (const wy of [wallY0 + 7, wallY0 + 12]) {
          const isLit = hash2i(bx, wy + fz) > 0.22;
          grid.fillBox(bx - 1, wy, fz, bx + 1, wy + 2, fz, 0);
          grid.fillBox(bx - 1, wy, inZ, bx + 1, wy + 2, inZ, isLit ? winWarm : glass);
          grid.fillBox(bx - 1, wy + 3, fz, bx + 1, wy + 3, fz, graniteCream);
        }
      }
    }

    // End-wall gable windows (East & West facades)
    for (const [fx, inX] of [
      [x0, x0 + 1],
      [x1, x1 - 1],
    ] as const) {
      for (const bz of [midZ - 4, midZ + 4]) {
        for (const wy of [wallY0 + 7, wallY0 + 12]) {
          grid.fillBox(fx, wy, bz - 1, fx, wy + 2, bz + 1, 0);
          grid.fillBox(inX, wy, bz - 1, inX, wy + 2, bz + 1, winWarm);
          grid.set(fx, wy + 3, bz, graniteCream);
        }
      }
    }

    // Iconic Building 2 black-iron plaza-facing 2F exterior veranda gallery & warm canopy lamps
    if (withIronBalcony) {
      const balZ = plazaFaceDir < 0 ? z0 - 2 : z1 + 2;
      const bMinZ = Math.min(balZ, plazaFaceDir < 0 ? z0 - 1 : z1 + 1);
      const bMaxZ = Math.max(balZ, plazaFaceDir < 0 ? z0 - 1 : z1 + 1);
      grid.fillBox(x0 + 4, wallY0 + 6, bMinZ, x1 - 4, wallY0 + 6, bMaxZ, iron);
      for (let x = x0 + 4; x <= x1 - 4; x += 10) {
        grid.fillBox(x, wallY0 + 1, balZ, x, wallY0 + 8, balZ, iron);
        grid.set(x, wallY0 + 5, balZ, lanternWarm);
      }
      grid.fillBox(x0 + 4, wallY0 + 8, balZ, x1 - 4, wallY0 + 8, balZ, iron);
    }

    // Dark slate gabled roof with stone-trimmed end gables
    for (let l = 0; l < roofLayers; l++) {
      const rz = Math.max(1, halfD - Math.round((l / (roofLayers - 1)) * (halfD - 1)));
      const y = roofBase + l;
      grid.fillBox(x0 - 1, y, midZ - rz, x1 + 1, y, midZ + rz, l === roofLayers - 1 ? slateHi : slate);
      // Brick triangular gable infill at east & west ends
      if (rz > 1) {
        grid.fillBox(x0, y, midZ - rz + 1, x0, y, midZ + rz - 1, brick);
        grid.fillBox(x1, y, midZ - rz + 1, x1, y, midZ + rz - 1, brick);
        grid.set(x0, y, midZ - rz, graniteCream);
        grid.set(x0, y, midZ + rz, graniteCream);
        grid.set(x1, y, midZ - rz, graniteCream);
        grid.set(x1, y, midZ + rz, graniteCream);
      }
    }
    // Crisp ridge cap along roof peak
    grid.fillBox(x0, roofBase + roofLayers, midZ, x1, roofBase + roofLayers, midZ, slateHi);

    // Stepped brick central pediment & flanking pediments breaking the eave line
    for (const px of [midX, x0 + 22, x1 - 22]) {
      if (px <= x0 + 10 || px >= x1 - 10) continue;
      for (let l = 0; l < 4; l++) {
        const pw = 4 - l;
        const py = roofBase + l;
        grid.fillBox(px - pw, py, z0, px + pw, py, z0, brick);
        grid.fillBox(px - pw, py, z1, px + pw, py, z1, brick);
      }
      grid.fillBox(px - 1, roofBase + 4, z0, px + 1, roofBase + 4, z0, graniteCream);
      grid.fillBox(px - 1, roofBase + 4, z1, px + 1, roofBase + 4, z1, graniteCream);
    }

    // Decorative red-brick chimney accents flanking central monitor (below 16.2 m cupola crest)
    grid.fillBox(midX - 10, roofBase + roofLayers - 1, midZ - 1, midX - 9, roofBase + roofLayers + 1, midZ + 1, brickDark);
    grid.fillBox(midX + 9, roofBase + roofLayers - 1, midZ - 1, midX + 10, roofBase + roofLayers + 1, midZ + 1, brickDark);

    // Iconic rooftop dormer vents & central cupola monitors reaching exact topV (16.2 m)
    const monitorY0 = roofBase + roofLayers;
    for (const mx of [midX - 16, midX, midX + 16]) {
      if (mx <= x0 + 10 || mx >= x1 - 10) continue;
      const isMain = mx === midX;
      const mh = isMain ? topV : topV - 1;
      grid.fillBox(mx - 3, monitorY0 - 1, midZ - 2, mx + 3, mh - 1, midZ + 2, iron);
      grid.fillBox(mx - 2, monitorY0, midZ - 2, mx + 2, mh - 2, midZ + 2, winWarm);
      grid.fillBox(mx - 4, mh, midZ - 3, mx + 4, mh, midZ + 3, slateHi);
      if (isMain) grid.set(mx, topV, midZ, graniteCream);
    }
  };

  // Building 1 (North wing, slightly shorter historic facade)
  buildWarehouse(16, nx - 17, 6, 26, 1, false);
  // Building 2 (South flagship wing, longer facade with famous iron plaza veranda!)
  buildWarehouse(6, nx - 7, nz - 27, nz - 7, -1, true);

  // 2. Event Plaza Warm Lantern Trees (layered MagicaVoxel crowns for crisp greedy merge) & Promenade Lamps
  const plantPlazaLanternTree = (tx: number, tz: number) => {
    grid.fillBox(tx, groundY + 1, tz, tx, groundY + 4, tz, bark);
    grid.fillBox(tx - 3, groundY + 5, tz - 3, tx + 3, groundY + 6, tz + 3, leafDark);
    grid.fillBox(tx - 2, groundY + 7, tz - 2, tx + 2, groundY + 8, tz + 2, leafMid);
    grid.fillBox(tx - 1, groundY + 9, tz - 1, tx + 1, groundY + 9, tz + 1, leafLight);
    // Warm hanging plaza fairy lanterns suspended cleanly beneath the 4 tree canopy corners
    for (const [lx, lz] of [
      [tx - 2, tz - 2],
      [tx + 2, tz - 2],
      [tx - 2, tz + 2],
      [tx + 2, tz + 2],
    ] as const) {
      grid.set(lx, groundY + 4, lz, lanternWarm);
    }
  };
  for (const tx of [26, 62, 98]) {
    plantPlazaLanternTree(tx, icz - 9);
    plantPlazaLanternTree(tx, icz + 9);
  }
  for (let lx = 14; lx <= nx - 15; lx += 16) {
    for (const lz of [icz - 4, icz + 4]) {
      grid.fillBox(lx, groundY + 1, lz, lx, groundY + 5, lz, iron);
      grid.set(lx, groundY + 6, lz, lampLed);
    }
  }
  // Central harbor event kiosk / illuminated warm plaza pavilion bench centerpiece
  grid.fillBox(icx - 3, groundY + 1, icz - 1, icx + 3, groundY + 1, icz + 1, graniteCream);
  grid.set(icx - 3, groundY + 2, icz, lampLed);
  grid.set(icx + 3, groundY + 2, icz, lampLed);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 3. Yokohama Grand InterContinental Hotel — White Yacht-Sail Crescent (140 m, voxelSize = 1.6 m)
// ---------------------------------------------------------------------------

export function buildYokohamaIntercontinentalRaw(): RawVoxelMesh {
  const s = 1.6;
  const skirtV = 3; // -4.8 m harbor pier foundation skirt
  const nx = 55; // 88.0 m
  const nz = 43; // 68.8 m
  const topV = skirtV + Math.round(140 / s) - 1; // 88 * 1.6 = 140.80 m (+0.57%)
  const ny = topV + 2; // 92
  const icx = Math.floor(nx / 2); // 27
  const icz = Math.floor(nz / 2); // 21
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const sailWhite = pal.add({ rgb: COL_EAST.sailWhite });
  const sailSilver = pal.add({ rgb: COL_EAST.sailSilver });
  const sailShadow = pal.add({ rgb: COL_EAST.sailShadow });
  const hotelGlass = pal.add({ rgb: COL_EAST.hotelGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.85 });
  const winAmber = pal.add({ rgb: COL_EAST.winAmber, emit: 0.72 });
  const crownGlow = pal.add({ rgb: COL_EAST.crownGlow, emit: 1.15 });
  const crownCyan = pal.add({ rgb: COL_EAST.crownCyan, emit: 1.10 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 1.15 });
  const goldStatue = pal.add({ rgb: COL_EAST.goldGlow, emit: 1.10 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Harbor Seawall Foundation Skirt & Waterfront Podium Terrace (-4.8..16 m)
  const podTop = toY(16);
  const deckY = toY(6.4);
  for (let y = 0; y <= podTop; y++) {
    const isSkirt = y < skirtV;
    const rx = isSkirt ? 25.0 : y <= deckY ? 24.0 : 21.0;
    const rz = isSkirt ? 19.0 : y <= deckY ? 18.0 : 13.5;
    for (let z = 1; z < nz - 1; z++) {
      const dz = (z + 0.5 - cz) / rz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = (x + 0.5 - cx) / rx;
        // Rounded yacht-pier terrace footprint
        const d2 = dx * dx + dz * dz;
        if (d2 > 1.0) continue;
        if (isSkirt) {
          grid.set(x, y, z, concreteDark);
        } else if (y === skirtV) {
          grid.set(x, y, z, graniteBase);
        } else if (y === deckY || y === podTop) {
          grid.set(x, y, z, sailWhite);
        } else if (d2 > 0.80) {
          const isColumn = (x + z) % 4 === 0;
          grid.set(x, y, z, isColumn ? sailSilver : y % 2 === 0 ? winWarm : hotelGlass);
        } else {
          grid.set(x, y, z, sailShadow);
        }
      }
    }
  }
  // Waterfront promenade deck lamps around the curved bay terrace
  for (let a = 0; a < 12; a++) {
    const ang = (a / 12) * TWO_PI;
    const lx = Math.round(cx + Math.cos(ang) * 22.2);
    const lz = Math.round(cz + Math.sin(ang) * 16.2);
    grid.set(lx, deckY + 1, lz, sailSilver);
    grid.set(lx, deckY + 2, lz, lampLed);
  }

  // 2. Iconic White Yacht-Sail Crescent Tower (16..136 m)
  const sailY0 = podTop + 1;
  const crownY0 = toY(120);
  const sailY1 = toY(136);
  for (let y = sailY0; y <= sailY1; y++) {
    const t = clamp01((y - sailY0) / Math.max(1, sailY1 - sailY0));
    // Asymmetric billowing yacht-sail silhouette sweeping smoothly up to the pointed harbor peak
    const xLeft = -20.0 + 18.0 * Math.pow(t, 1.38);
    const xRight = 18.8 + 2.8 * Math.sin(t * Math.PI) - 18.8 * Math.pow(t, 1.28);
    const halfSpan = Math.max(1.5, (xRight - xLeft) * 0.5);
    const midX = (xLeft + xRight) * 0.5;
    const maxHalfZ = 8.4 - 4.4 * Math.pow(t, 0.85);

    const isCrown = y >= crownY0;
    const isFloorRib = (y - sailY0) % 2 === 0;
    const isMajorBand = (y - sailY0) % 10 === 0;

    const ax = Math.max(2, Math.floor(cx + xLeft - 1));
    const bx = Math.min(nx - 3, Math.ceil(cx + xRight + 1));
    const az = Math.max(2, Math.floor(cz - maxHalfZ - 1));
    const bz = Math.min(nz - 3, Math.ceil(cz + maxHalfZ + 1));

    for (let x = ax; x <= bx; x++) {
      const lx = x + 0.5 - cx;
      const u = (lx - midX) / halfSpan; // -1 (left prow) .. +1 (right sail edge)
      if (Math.abs(u) > 1.0) continue;
      // Sleek lenticular hull cross-section tapering sharply at the two white sail knife-edges
      const hullHalfZ = Math.max(1.1, maxHalfZ * Math.sqrt(Math.max(0, 1 - u * u * 0.90)));
      const nearKnifeEdge = Math.abs(u) > 0.84;

      for (let z = az; z <= bz; z++) {
        const lz = z + 0.5 - cz;
        const absZ = Math.abs(lz);
        if (absZ > hullHalfZ) continue;
        const isShell = absZ >= hullHalfZ - 1.25 || nearKnifeEdge;

        if (!isShell) {
          grid.set(x, y, z, sailShadow);
          continue;
        }
        if (nearKnifeEdge) {
          // Gleaming continuous white knife-edge prow ribs framing the crescent sail
          grid.set(x, y, z, isCrown && y >= sailY1 - 6 ? crownGlow : sailWhite);
          continue;
        }
        if (isCrown) {
          // Glowing translucent yacht-sail top crown crest
          if (y === crownY0 || y === sailY1 || isFloorRib) {
            grid.set(x, y, z, sailWhite);
          } else {
            grid.set(x, y, z, Math.abs(u) < 0.45 ? crownGlow : crownCyan);
          }
          continue;
        }
        if (isMajorBand) {
          grid.set(x, y, z, sailWhite);
        } else if (isFloorRib) {
          grid.set(x, y, z, sailSilver);
        } else {
          // Deep blue-gray hotel curtain glass with warm lit guest room clusters (2-voxel bays)
          const bay = Math.floor(x / 2);
          const floor = Math.floor(y / 2);
          const rnd = hash2i(bay * 13 + (lz > 0 ? 7 : 3), floor * 17);
          const isMullion = Math.abs(x - icx) % 5 === 0;
          if (isMullion) {
            grid.set(x, y, z, sailSilver);
          } else if (rnd > 0.58) {
            grid.set(x, y, z, rnd > 0.80 ? winWarm : winAmber);
          } else {
            grid.set(x, y, z, hotelGlass);
          }
        }
      }
    }
  }

  // 3. Peak Crest Finial ("Michibiki" golden goddess emblem) & Always-Lit Red Aviation Beacon at 140.8 m
  const apexX = Math.round(cx - 0.8);
  grid.fillBox(apexX - 1, sailY1 + 1, icz - 1, apexX + 1, sailY1 + 1, icz + 1, crownGlow);
  grid.set(apexX, topV - 1, icz, goldStatue);
  grid.set(apexX, topV, icz, beaconRed);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 4. Asakusa Senso-ji Complex — Kaminarimon + Nakamise + 5-Story Pagoda + Hondo (53 m, voxelSize = 0.75 m)
// ---------------------------------------------------------------------------

export function buildAsakusaSensojiRaw(): RawVoxelMesh {
  const s = 0.75;
  const skirtV = 5; // -3.75 m foundation skirt
  const nx = 93;  // 69.75 m E-W
  const nz = 127; // 95.25 m N-S ceremonial axis
  const topV = skirtV + Math.round(53 / s) - 1; // 71 * 0.75 = 53.25 m (+0.47%)
  const ny = topV + 2; // 77
  const icx = Math.floor(nx / 2); // 46
  const icz = Math.floor(nz / 2); // 63
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const flagLight = pal.add({ rgb: COL_EAST.flagstoneLight });
  const flagMid = pal.add({ rgb: COL_EAST.flagstoneMid });
  const stoneDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const titaniumRoof = pal.add({ rgb: COL_EAST.titaniumRoof });
  const titaniumRidge = pal.add({ rgb: COL_EAST.titaniumRidge });
  const bronze = pal.add({ rgb: COL_EAST.sorinBronze });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL_EAST.goldGlow, emit: 1.65 });
  const chochinRed = pal.add({ rgb: COL_EAST.chochinCrimson, emit: 2.15 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.20 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const groundY = skirtV;
  const axisX = icx + 8; // 54 (shifts N-S axis slightly east so 5-Story Pagoda sits proudly on west side!)

  // 1. Subterranean Foundation Skirt & Pale Flagstone Temple Precinct Ground
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, flagMid);
  // Crisp pale central stone flagstone carpet running straight from Kaminarimon -> Nakamise -> Hondo
  grid.fillBox(axisX - 6, groundY, 22, axisX + 6, groundY, nz - 4, flagLight);
  grid.fillBox(10, groundY, 20, nx - 8, groundY, 64, flagLight);

  // 2. Kaminarimon Gate (雷門) at South Entrance (z = 113, centered on axisX)
  const kz = 113;
  const kw = 14; // 21 m wide gate
  const kd = 5;  // 7.5 m deep
  const kWallTop = groundY + 9;
  // Stone gate base plinth (open central carriageway)
  grid.fillBox(axisX - kw, groundY + 1, kz - kd, axisX - 5, groundY + 1, kz + kd, stoneDark);
  grid.fillBox(axisX + 5, groundY + 1, kz - kd, axisX + kw, groundY + 1, kz + kd, stoneDark);
  // Flanking dark-wooden Fujin & Raijin Wind/Thunder deity niches with vermilion outer pillars
  for (const [nx0, nx1] of [
    [axisX - kw + 1, axisX - 6],
    [axisX + 6, axisX + kw - 1],
  ] as const) {
    grid.fillBox(nx0, groundY + 2, kz - kd + 1, nx1, kWallTop, kz + kd - 1, vermilion);
    // Recessed dark wooden statue bay facing south (+Z) with bronze deity silhouette & warm accent
    grid.fillBox(nx0 + 2, groundY + 3, kz + kd - 1, nx1 - 2, kWallTop - 2, kz + kd - 1, woodDark);
    const sx = Math.round((nx0 + nx1) * 0.5);
    grid.fillBox(sx, groundY + 3, kz + kd - 1, sx, groundY + 6, kz + kd - 1, bronze);
    grid.set(sx, groundY + 7, kz + kd - 1, winWarm);
  }
  // Massive vermilion gate columns & lintel beam spanning the central passage
  for (const cxCol of [axisX - kw + 1, axisX - 5, axisX + 5, axisX + kw - 1]) {
    for (const czCol of [kz - kd + 1, kz + kd - 1]) {
      grid.fillBox(cxCol, groundY + 2, czCol, cxCol, kWallTop + 1, czCol, vermilion);
    }
  }
  grid.fillBox(axisX - kw, kWallTop - 1, kz - kd + 1, axisX + kw, kWallTop + 1, kz + kd - 1, vermilion);
  // Iconic plaque above the central gateway ("金龍山")
  grid.fillBox(axisX - 2, kWallTop, kz + kd, axisX + 2, kWallTop + 2, kz + kd, woodDark);
  grid.set(axisX, kWallTop + 1, kz + kd, goldGlow);

  // Massive Hanging Glowing Crimson-Red Chochin Lantern inside Kaminarimon Arch!
  const lY0 = groundY + 3;
  const lY1 = kWallTop - 2;
  grid.fillBox(axisX - 2, lY1 + 1, kz - 2, axisX + 2, lY1 + 1, kz + 2, woodDark); // top black band
  grid.fillCylinderY(axisX + 0.5, lY0 + 1, lY1, kz + 0.5, 2.7, 2.7, chochinRed);
  // Warm glowing golden interior core visible at bottom rim & dark calligraphy stripe on south face
  grid.fillBox(axisX - 1, lY0, kz - 1, axisX + 1, lY0, kz + 1, woodDark); // bottom black band
  grid.set(axisX, lY0, kz, lanternWarm);
  grid.fillBox(axisX, lY0 + 2, kz + 3, axisX, lY1 - 1, kz + 3, woodDark); // bold "雷門" vertical kanji stroke
  grid.set(axisX - 1, lY0 + 3, kz + 3, lanternWarm);
  grid.set(axisX + 1, lY0 + 3, kz + 3, lanternWarm);

  // Sweeping dark-tiled Kaminarimon irimoya roof with golden ridge ornaments
  fillSteppedJapaneseRoof(grid, axisX + 0.5, kz + 0.5, kWallTop + 2, kw + 3, kd + 3, 6, roofTile, roofRidge, {
    ridgeLenRatio: 0.48,
    cornerFlare: 1,
  });
  grid.set(axisX - 7, kWallTop + 9, kz, goldGlow);
  grid.set(axisX + 7, kWallTop + 9, kz, goldGlow);

  // 3. Nakamise-dori Shopping Arcade (z = 69..103 flanking axisX)
  for (const side of [-1, 1]) {
    const sx0 = side < 0 ? axisX - 13 : axisX + 7;
    const sx1 = side < 0 ? axisX - 7 : axisX + 13;
    const faceX = side < 0 ? sx1 : sx0;
    // Continuous vermilion-pillar shopping row with sloped dark tiled roof
    grid.fillBox(sx0, groundY + 1, 69, sx1, groundY + 5, 103, plaster);
    for (let z = 69; z <= 103; z += 4) {
      grid.fillBox(faceX, groundY + 1, z, faceX, groundY + 5, z, vermilion);
      if (z + 2 <= 103) {
        // Warm glowing shopfronts & hanging paper lanterns under the eaves
        grid.fillBox(faceX, groundY + 2, z + 1, faceX, groundY + 3, z + 3, winWarm);
        grid.set(faceX - side, groundY + 5, z + 2, lanternWarm);
      }
    }
    // Sloped dark slate arcade roof overhanging the pedestrian street
    grid.fillBox(sx0 - 1, groundY + 6, 68, sx1 + 1, groundY + 6, 104, roofTile);
    grid.fillBox(sx0 + 1, groundY + 7, 68, sx1 - 1, groundY + 7, 104, roofRidge);
  }

  // 4. Senso-ji Main Hall — Hondo (North center, axisX = 54, z = 23, grand sweeping titanium-gray roof!)
  const hz = 23;
  const hHalfW = 20; // 30 m wide
  const hHalfD = 14; // 21 m deep
  const hPodiumY = groundY + 4;
  // Elevated granite temple terrace & grand south ceremonial staircase
  grid.fillBox(axisX - hHalfW - 2, groundY + 1, hz - hHalfD - 2, axisX + hHalfW + 2, hPodiumY, hz + hHalfD + 2, stoneDark);
  for (let step = 0; step < 4; step++) {
    grid.fillBox(axisX - 7, groundY + 1, hz + hHalfD + 3 + step, axisX + 7, hPodiumY - step, hz + hHalfD + 3 + step, flagLight);
  }
  // Hondo vermilion colonnade hall & warm glowing sanctuary interior bays
  const hWallTop = hPodiumY + 11;
  grid.fillBox(axisX - hHalfW, hPodiumY + 1, hz - hHalfD, axisX + hHalfW, hWallTop, hz + hHalfD, plaster);
  grid.fillBox(axisX - hHalfW, hPodiumY + 1, hz - hHalfD, axisX + hHalfW, hPodiumY + 2, hz + hHalfD, woodAged);
  // Perimeter vermilion structural columns & upper bracket frieze
  for (let x = axisX - hHalfW; x <= axisX + hHalfW; x += 4) {
    grid.fillBox(x, hPodiumY + 1, hz + hHalfD, x, hWallTop, hz + hHalfD, vermilion);
    grid.fillBox(x, hPodiumY + 1, hz - hHalfD, x, hWallTop, hz - hHalfD, vermilion);
  }
  for (let z = hz - hHalfD; z <= hz + hHalfD; z += 4) {
    grid.fillBox(axisX - hHalfW, hPodiumY + 1, z, axisX - hHalfW, hWallTop, z, vermilion);
    grid.fillBox(axisX + hHalfW, hPodiumY + 1, z, axisX + hHalfW, hWallTop, z, vermilion);
  }
  grid.fillBox(axisX - hHalfW - 1, hWallTop - 1, hz - hHalfD - 1, axisX + hHalfW + 1, hWallTop, hz + hHalfD + 1, vermilion);
  // Broad glowing sanctuary doorway & central Hondo hanging lantern on the south facade
  grid.fillBox(axisX - 6, hPodiumY + 2, hz + hHalfD, axisX + 6, hWallTop - 3, hz + hHalfD, winWarm);
  grid.fillBox(axisX - 1, hPodiumY + 5, hz + hHalfD + 1, axisX + 1, hWallTop - 3, hz + hHalfD + 1, chochinRed);
  grid.set(axisX, hPodiumY + 4, hz + hHalfD + 1, lanternWarm);
  // Sweeping grand titanium-gray tiled irimoya roof of Senso-ji Hondo!
  fillSteppedJapaneseRoof(grid, axisX + 0.5, hz + 0.5, hWallTop + 1, hHalfW + 6, hHalfD + 6, 13, titaniumRoof, titaniumRidge, {
    ridgeLenRatio: 0.45,
    cornerFlare: 1,
  });
  grid.set(axisX - 11, hWallTop + 15, hz, goldGlow);
  grid.set(axisX + 11, hWallTop + 15, hz, goldGlow);

  // Glowing Jokoro Incense Burner & Evening Courtyard Lanterns in front of Hondo
  const jz = hz + hHalfD + 12; // 49
  grid.fillBox(axisX - 2, groundY + 1, jz - 2, axisX + 2, groundY + 1, jz + 2, stoneDark);
  grid.fillBox(axisX - 1, groundY + 2, jz - 1, axisX + 1, groundY + 3, jz + 1, bronze);
  grid.set(axisX, groundY + 4, jz, lanternWarm); // glowing incense ember cauldron
  for (const [lx, lz] of [
    [axisX - 11, jz - 2],
    [axisX + 11, jz - 2],
    [axisX - 11, jz + 9],
    [axisX + 11, jz + 9],
  ] as const) {
    grid.fillBox(lx, groundY + 1, lz, lx, groundY + 4, lz, stoneDark);
    grid.set(lx, groundY + 5, lz, lanternWarm);
    grid.fillBox(lx - 1, groundY + 6, lz - 1, lx + 1, groundY + 6, lz + 1, roofTile);
  }

  // 5. Towering Five-Story Pagoda — Gojunoto (West side of courtyard, rising cleanly to 53.25 m!)
  const px = 19;
  const pz = 46;
  const pPlinthTop = toY(4.5);
  grid.fillBox(px - 8, groundY + 1, pz - 8, px + 8, pPlinthTop, pz + 8, stoneDark);
  grid.fillBox(px - 7, pPlinthTop, pz - 7, px + 7, pPlinthTop, pz + 7, flagLight);

  const pagodaStories = [
    { y0: 4.5, y1: 10.2, w: 6, eave: 10.4, layers: 3 },
    { y0: 11.8, y1: 16.6, w: 5, eave: 9.4, layers: 3 },
    { y0: 18.2, y1: 22.8, w: 5, eave: 8.6, layers: 3 },
    { y0: 24.4, y1: 28.8, w: 4, eave: 7.8, layers: 3 },
    { y0: 30.4, y1: 35.0, w: 4, eave: 7.0, layers: 5 },
  ] as const;

  for (let i = 0; i < pagodaStories.length; i++) {
    const st = pagodaStories[i];
    const vy0 = toY(st.y0);
    const vy1 = toY(st.y1);
    const w = st.w;
    // White plaster panels framed by vermilion structural pillars & corner columns
    grid.fillBox(px - w, vy0, pz - w, px + w, vy1, pz + w, vermilion);
    grid.fillBox(px - w, vy0 + 1, pz - w, px + w, vy1 - 1, pz + w, plaster);
    for (const sx of [-w, w]) {
      for (const sz of [-w, w]) {
        grid.fillBox(px + sx, vy0, pz + sz, px + sx, vy1, pz + sz, vermilion);
      }
    }
    // Glowing central doorway/balcony shrine niches on all 4 facades
    const doorMat = i === 0 || i === 2 || i === 4 ? lanternWarm : woodDark;
    grid.fillBox(px - 1, vy0 + 1, pz + w, px + 1, vy1 - 2, pz + w, doorMat);
    grid.fillBox(px - 1, vy0 + 1, pz - w, px + 1, vy1 - 2, pz - w, doorMat);
    grid.fillBox(px + w, vy0 + 1, pz - 1, px + w, vy1 - 2, pz + 1, doorMat);
    grid.fillBox(px - w, vy0 + 1, pz - 1, px - w, vy1 - 2, pz + 1, doorMat);

    const isTop = i === pagodaStories.length - 1;
    fillSteppedJapaneseRoof(grid, px + 0.5, pz + 0.5, vy1, st.eave, st.eave, st.layers, roofTile, roofRidge, {
      skipRidge: !isTop,
      ridgeLenRatio: 0.14,
      cornerFlare: 1,
      shrinkEnd: isTop ? 0.85 : 0.36,
    });
    // Corner golden wind bells (futaku) hanging under upturned eaves
    const edge = Math.round(st.eave);
    for (const sx of [-edge, edge]) {
      for (const sz of [-edge, edge]) {
        grid.set(px + sx, vy1 - 1, pz + sz, gold);
      }
    }
  }

  // Tall Bronze Sorin Finial Spire with 9 Rings reaching exact 53.25 m (topV = 75)
  const sorinBaseY = toY(39.0);
  grid.fillBox(px - 2, sorinBaseY, pz - 2, px + 2, sorinBaseY + 1, pz + 2, bronze);
  grid.fillBox(px, sorinBaseY + 2, pz, px, topV, pz, bronze);
  for (let rIdx = 0; rIdx < 9; rIdx++) {
    const ry = sorinBaseY + 3 + Math.round(rIdx * ((topV - 4 - (sorinBaseY + 3)) / 8));
    const rad = rIdx < 4 ? 1 : 1;
    grid.fillBox(px - rad, ry, pz - rad, px + rad, ry, pz + rad, rIdx % 3 === 1 ? goldGlow : bronze);
  }
  grid.set(px, topV - 1, pz, goldGlow);
  grid.set(px, topV, pz, goldGlow);

  // 6. Seasonal Green-Dominant Sakura / Autumn Trees (fxMode = 5)
  const treeSpots: readonly [number, number, number, number][] = [
    [13, 21, 5, 4.6],
    [25, 22, 4, 4.0],
    [14, 70, 5, 4.4],
    [26, 76, 4, 4.0],
    [82, 34, 5, 4.6],
    [82, 56, 5, 4.5],
    [24, 110, 4, 4.2],
    [81, 108, 4, 4.2],
  ];
  for (const [tx, tz, th, rad] of treeSpots) {
    plantSeasonalTree(grid, tx, groundY + 1, tz, th, rad, rad * 0.72, rad, bark, leafDark, leafMid, leafLight);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 5. Sendai Aoba Castle Ruins & Date Masamune Equestrian Statue (20 m, voxelSize = 0.45 m)
// ---------------------------------------------------------------------------

export function buildAobaCastleMasamuneRaw(): RawVoxelMesh {
  const s = 0.45;
  const skirtV = 10; // -4.50 m deep Mt. Aoba cliff foundation skirt
  const nx = 91; // 40.95 m E-W
  const nz = 83; // 37.35 m N-S
  const topV = skirtV + Math.round(20 / s) - 1; // 44 * 0.45 = 19.80 m (-1.00%)
  const ny = topV + 2; // 55
  const icx = Math.floor(nx / 2); // 45
  const icz = Math.floor(nz / 2); // 41
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stoneLight = pal.add({ rgb: COL_EAST.ishigakiLight });
  const stoneMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const stoneDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const graniteLight = pal.add({ rgb: COL_EAST.graniteCream });
  const flagstone = pal.add({ rgb: COL_EAST.flagstoneLight });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const bronzeDark = pal.add({ rgb: COL_EAST.masamuneBronze });
  const bronzeHi = pal.add({ rgb: COL_EAST.masamuneHighlight });
  const crescentGold = pal.add({ rgb: COL_EAST.masamuneCrescent, emit: 0.95 });
  const goldAccent = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.15 });
  const uplight = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.25 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  // 1. Dramatic Battered Ishigaki Cliff Walls with Corner Quoins (-4.5..+8.55 m)
  const terraceY = skirtV + 19; // +8.55 m overlook terrace
  for (let y = 0; y <= terraceY; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, terraceY - skirtV);
    // Authentic fan-curve (ogi-no-kobai) concave stone castle batter
    const inset = Math.round(Math.pow(t, 1.55) * 6.0);
    const x0 = 6 + inset;
    const x1 = nx - 7 - inset;
    const z0 = 6 + inset;
    const z1 = nz - 7 - inset;
    const courseMat = y % 3 === 0 ? stoneLight : y % 3 === 1 ? stoneMid : stoneDark;
    grid.fillBox(x0, y, z0, x1, y, z1, courseMat);

    // Crisp alternating sangi-zumi corner quoins along all 4 stone bastion corners
    const qLen = y % 2 === 0 ? 3 : 2;
    const qMat = y % 2 === 0 ? graniteLight : stoneDark;
    for (const [qx, dx] of [
      [x0, 1],
      [x1, -1],
    ] as const) {
      for (const [qz, dz] of [
        [z0, 1],
        [z1, -1],
      ] as const) {
        grid.fillBox(qx, y, qz, qx + dx * qLen, y, qz, qMat);
        grid.fillBox(qx, y, qz, qx, y, qz + dz * (qLen === 3 ? 2 : 3), qMat);
      }
    }
  }

  // Paved overlook terrace top + stone safety parapet overlooking Sendai (East +X & North -Z)
  const tx0 = 12;
  const tx1 = nx - 13; // 78
  const tz0 = 12;
  const tz1 = nz - 13; // 70
  grid.fillBox(tx0 + 1, terraceY, tz0 + 1, tx1 - 1, terraceY, tz1 - 1, flagstone);
  grid.fillBox(tx0, terraceY + 1, tz0, tx1, terraceY + 1, tz0, stoneLight);
  grid.fillBox(tx1, terraceY + 1, tz0, tx1, terraceY + 1, tz1, stoneLight);
  // Warm stone uplights recessed along the cliff bastion rim
  for (let z = tz0 + 6; z <= tz1 - 6; z += 12) {
    grid.set(tx1 - 1, terraceY + 1, z, uplight);
  }
  for (let x = tx0 + 10; x <= tx1 - 10; x += 14) {
    grid.set(x, terraceY + 1, tz0 + 1, uplight);
  }

  // 2. Heroic Bronze Date Masamune Equestrian Statue with Wide Golden Crescent Helmet (facing East +X)
  const sx = icx + 12; // 57 (prominently on the East overlook terrace)
  const sz = icz + 3;  // 44
  // Tall stepped granite pedestal (terraceY+1 .. terraceY+9 -> 8.55..12.60 m)
  grid.fillBox(sx - 6, terraceY + 1, sz - 5, sx + 6, terraceY + 2, sz + 5, stoneDark);
  grid.fillBox(sx - 5, terraceY + 3, sz - 4, sx + 5, terraceY + 8, sz + 4, graniteLight);
  grid.fillBox(sx - 6, terraceY + 9, sz - 5, sx + 6, terraceY + 9, sz + 5, stoneLight);
  // Bronze commemorative inscription plaques & warm statue uplights at all 4 pedestal corners
  grid.fillBox(sx + 5, terraceY + 4, sz - 2, sx + 5, terraceY + 7, sz + 2, bronzeDark);
  grid.fillBox(sx - 3, terraceY + 4, sz + 4, sx + 3, terraceY + 7, sz + 4, bronzeDark);
  for (const ux of [sx - 6, sx + 6]) {
    for (const uz of [sz - 5, sz + 5]) {
      grid.set(ux, terraceY + 3, uz, uplight);
    }
  }

  // Sculpted Dark-Bronze Warhorse (facing +X overlooking Sendai, y = terraceY+10 .. terraceY+18)
  const hy = terraceY + 10; // 39
  // Planted hind legs & left foreleg
  grid.fillBox(sx - 4, hy, sz - 2, sx - 3, hy + 4, sz - 1, bronzeDark);
  grid.fillBox(sx - 4, hy, sz + 1, sx - 3, hy + 4, sz + 2, bronzeDark);
  grid.fillBox(sx + 2, hy, sz - 2, sx + 3, hy + 4, sz - 1, bronzeDark);
  // Proudly raised right foreleg in heroic stride!
  grid.fillBox(sx + 2, hy + 3, sz + 1, sx + 4, hy + 4, sz + 2, bronzeDark);
  grid.fillBox(sx + 4, hy + 1, sz + 1, sx + 5, hy + 3, sz + 2, bronzeHi);
  // Muscular horse barrel torso, armored saddle & flowing tail swept back (-X)
  grid.fillBox(sx - 4, hy + 4, sz - 2, sx + 4, hy + 7, sz + 2, bronzeDark);
  grid.fillBox(sx - 2, hy + 5, sz - 3, sx + 2, hy + 7, sz + 3, bronzeHi); // armored saddle flank
  drawStrut(grid, sx - 4, hy + 6, sz, sx - 7, hy + 2, sz, 0, bronzeHi); // sweeping bronze tail
  // Arched horse neck, proud head & bridle
  grid.fillBox(sx + 3, hy + 7, sz - 1, sx + 6, hy + 10, sz + 1, bronzeDark);
  grid.fillBox(sx + 6, hy + 9, sz - 1, sx + 8, hy + 10, sz + 1, bronzeHi); // muzzle
  grid.set(sx + 5, hy + 11, sz - 1, bronzeHi); // ears
  grid.set(sx + 5, hy + 11, sz + 1, bronzeHi);

  // Armored Samurai Lord Date Masamune seated upright in saddle (y = hy+8 .. topV = 53 = 19.80 m!)
  const ry = hy + 8; // 47
  grid.fillBox(sx - 2, ry, sz - 2, sx + 1, ry + 3, sz + 2, bronzeDark); // cuirass & armored torso
  grid.fillBox(sx - 2, ry + 2, sz - 3, sx + 1, ry + 3, sz + 3, bronzeHi); // broad armored sode shoulder plates
  drawStrut(grid, sx + 1, ry + 2, sz + 2, sx + 5, hy + 9, sz + 1, 0, bronzeHi); // rein arm
  drawStrut(grid, sx - 2, ry, sz + 2, sx - 6, ry + 1, sz + 3, 0, bronzeHi); // katana scabbard angled behind hip
  // Samurai kabuto helmet
  grid.fillBox(sx - 1, ry + 4, sz - 1, sx + 1, ry + 5, sz + 1, bronzeDark);
  // UNMISTAKABLE WIDE GOLDEN CRESCENT-MOON (MIKAZUKI 三日月) HELMET CREST reaching topV (19.80 m)!
  grid.fillBox(sx + 1, ry + 5, sz - 2, sx + 1, ry + 5, sz + 2, crescentGold);
  drawStrut(grid, sx + 1, ry + 5, sz - 2, sx + 2, topV, sz - 6, 0, crescentGold); // sweeping north crescent tip
  drawStrut(grid, sx + 1, ry + 5, sz + 2, sx + 2, topV - 1, sz + 5, 0, crescentGold); // asymmetric south crescent tip
  grid.set(sx + 2, topV, sz - 6, crescentGold);

  // 3. Reconstructed White-Plaster Sumiyagura Watchtower Turret (NW Cliff Corner, y = terraceY+1 .. topV-2)
  const yx = tx0 + 13; // 25
  const yz = tz0 + 13; // 25
  const y1Top = terraceY + 8;
  // 1F turret body: dark charred base skirt + white shikkui plaster upper walls + warm lookout windows
  grid.fillBox(yx - 8, terraceY + 1, yz - 8, yx + 8, terraceY + 3, yz + 8, woodDark);
  grid.fillBox(yx - 8, terraceY + 4, yz - 8, yx + 8, y1Top, yz + 8, plaster);
  for (const offset of [-3, 3]) {
    grid.fillBox(yx + offset - 1, terraceY + 5, yz + 8, yx + offset + 1, terraceY + 6, yz + 8, winWarm);
    grid.fillBox(yx + offset - 1, terraceY + 5, yz - 8, yx + offset + 1, terraceY + 6, yz - 8, winWarm);
    grid.fillBox(yx + 8, terraceY + 5, yz + offset - 1, yx + 8, terraceY + 6, yz + offset + 1, winWarm);
    grid.fillBox(yx - 8, terraceY + 5, yz + offset - 1, yx - 8, terraceY + 6, yz + offset + 1, winWarm);
  }
  // 1F overhanging dark-tiled hip roof
  fillSteppedJapaneseRoof(grid, yx + 0.5, yz + 0.5, y1Top + 1, 11.2, 11.2, 4, roofTile, roofRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.32,
  });
  // 2F watchtower chamber & upper hip-and-gable roof (kept below Masamune's 19.80 m crescent peak!)
  const y2Base = y1Top + 4;
  const y2Top = y2Base + 5;
  grid.fillBox(yx - 6, y2Base, yz - 6, yx + 6, y2Top, yz + 6, plaster);
  grid.fillBox(yx - 6, y2Base, yz - 6, yx + 6, y2Base + 1, yz + 6, woodDark);
  grid.fillBox(yx - 2, y2Base + 2, yz + 6, yx + 2, y2Base + 3, yz + 6, winWarm);
  grid.fillBox(yx + 6, y2Base + 2, yz - 2, yx + 6, y2Base + 3, yz + 2, winWarm);
  grid.fillBox(yx - 2, y2Base + 2, yz - 6, yx + 2, y2Base + 3, yz - 6, winWarm);
  fillSteppedJapaneseRoof(grid, yx + 0.5, yz + 0.5, y2Top + 1, 9.5, 9.5, 5, roofTile, roofRidge, {
    ridgeLenRatio: 0.36,
    cornerFlare: 1,
  });
  grid.set(yx - 3, y2Top + 7, yz, goldAccent);
  grid.set(yx + 3, y2Top + 7, yz, goldAccent);
  // White-plaster castle dobei parapet wall with dark tiled cap flanking Sumiyagura along the North cliff
  grid.fillBox(yx + 9, terraceY + 1, tz0 + 1, sx - 9, terraceY + 4, tz0 + 2, plaster);
  grid.fillBox(yx + 9, terraceY + 5, tz0, sx - 9, terraceY + 5, tz0 + 3, roofTile);
  for (let wx = yx + 12; wx <= sx - 12; wx += 5) {
    grid.set(wx, terraceY + 3, tz0 + 1, woodDark);
  }
  // Stone entrance staircase ascending onto the west terrace edge
  for (let step = 0; step < 8; step++) {
    grid.fillBox(tx0 - 4 + Math.floor(step / 2), terraceY - 7 + step, icz - 4, tx0, terraceY - 7 + step, icz + 4, stoneLight);
  }

  // 4. Courtyard Stone Lanterns & Green-Dominant Castle Pines / Maples (fxMode = 5)
  for (const [lx, lz] of [
    [sx - 10, sz - 9],
    [sx - 10, sz + 9],
    [yx + 12, yz + 10],
  ] as const) {
    grid.fillBox(lx, terraceY + 1, lz, lx, terraceY + 4, lz, stoneDark);
    grid.set(lx, terraceY + 5, lz, lanternWarm);
    grid.fillBox(lx - 1, terraceY + 6, lz - 1, lx + 1, terraceY + 6, lz + 1, stoneLight);
  }
  plantSeasonalTree(grid, tx0 + 9, terraceY + 1, tz1 - 9, 6, 5.8, 4.4, 5.5, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, tx0 + 23, terraceY + 1, tz1 - 8, 5, 5.2, 3.8, 4.8, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, tx1 - 11, terraceY + 1, tz0 + 10, 5, 4.6, 3.5, 4.6, bark, leafDark, leafMid, leafLight);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 6. Sapporo Odori Ensemble — Former Hokkaido Red Brick Office + Park Fountain & Ice Pavilion (33 m, voxelSize = 0.65 m)
// ---------------------------------------------------------------------------

export function buildSapporoOdoriEnsembleRaw(): RawVoxelMesh {
  const s = 0.65;
  const skirtV = 6; // -3.90 m foundation skirt
  const nx = 109; // 70.85 m E-W
  const nz = 97;  // 63.05 m N-S
  const topV = skirtV + Math.round(33 / s) - 1; // 51 * 0.65 = 33.15 m (+0.45%)
  const ny = topV + 2; // 58
  const icx = Math.floor(nx / 2); // 54
  const icz = Math.floor(nz / 2); // 48
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const sandstone = pal.add({ rgb: COL_EAST.graniteCream });
  const brick = pal.add({ rgb: COL_EAST.brickRed });
  const brickDark = pal.add({ rgb: COL_EAST.brickDark });
  const slate = pal.add({ rgb: VOXEL_PALETTE.slateRoof });
  const slateHi = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const copperDark = pal.add({ rgb: COL_EAST.verdigrisDark });
  const copperMid = pal.add({ rgb: COL_EAST.verdigrisMid });
  const copperLight = pal.add({ rgb: COL_EAST.verdigrisLight });
  const parkLawn = pal.add({ rgb: COL_EAST.parkLawn });
  const parkLawnShade = pal.add({ rgb: COL_EAST.parkLawnShade });
  const walkStone = pal.add({ rgb: COL_EAST.flagstoneLight });
  const water = pal.add({ rgb: COL_EAST.fountainWater });
  const ice = pal.add({ rgb: COL_EAST.iceCrystal });
  const glass = pal.add({ rgb: COL_EAST.curtainGlass });
  const birchBark = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const starRed = pal.add({ rgb: COL_EAST.hokkaidoStarRed, emit: 1.75 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.15 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.2 });
  const fountainGlow = pal.add({ rgb: COL_EAST.fountainJet, emit: 1.95 });
  const iceGlow = pal.add({ rgb: COL_EAST.iceGlow, emit: 1.85 });

  const groundY = skirtV;

  // 1. Subterranean Foundation Skirt & Odori-Style Park Forecourt Ground
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, parkLawn);
  // Formal granite walkways leading from Odori forecourt to the Red Brick Office entrance
  grid.fillBox(icx - 8, groundY, 50, icx + 8, groundY, nz - 3, walkStone);
  grid.fillBox(6, groundY, 55, nx - 7, groundY, 61, walkStone);
  grid.fillBox(6, groundY, 86, nx - 7, groundY, 91, walkStone);
  // Subtle lawn border edging
  grid.fillBox(8, groundY, 63, icx - 10, groundY, 84, parkLawnShade);
  grid.fillBox(icx + 10, groundY, 63, nx - 9, groundY, 84, parkLawnShade);

  // 2. Former Hokkaido Government Red Brick Office (赤れんが庁舎, North Half z = 12..50)
  const bx0 = 12;
  const bx1 = nx - 13; // 96 (55 m wide)
  const bz0 = 14;
  const bz1 = 46;      // 21 m main depth
  const midZ = Math.round((bz0 + bz1) * 0.5); // 30
  const plinthTop = groundY + 3;
  const wallTop = groundY + 21; // +13.65 m eaves

  // Rusticated granite basement plinth + main red-brick palace mass
  grid.fillBox(bx0, groundY + 1, bz0, bx1, plinthTop, bz1, graniteBase);
  grid.fillBox(bx0, plinthTop + 1, bz0, bx1, wallTop, bz1, brick);
  // Projecting Neo-Baroque East & West pavilion wings
  for (const [wx0, wx1] of [
    [bx0, bx0 + 13],
    [bx1 - 13, bx1],
  ] as const) {
    grid.fillBox(wx0, groundY + 1, bz0 - 3, wx1, plinthTop, bz1 + 3, graniteBase);
    grid.fillBox(wx0, plinthTop + 1, bz0 - 3, wx1, wallTop + 1, bz1 + 3, brick);
    // White sandstone corner quoins & horizontal cornice bands on pavilion wings
    for (const qx of [wx0, wx1]) {
      for (const qz of [bz0 - 3, bz1 + 3]) {
        for (let y = plinthTop + 1; y <= wallTop; y += 2) grid.set(qx, y, qz, sandstone);
      }
    }
    grid.fillBox(wx0 - 1, wallTop + 1, bz0 - 4, wx1 + 1, wallTop + 1, bz1 + 4, sandstone);
  }
  // White sandstone horizontal belt course & upper cornice along main facade
  grid.fillBox(bx0, plinthTop + 9, bz0, bx1, plinthTop + 9, bz1, sandstone);
  grid.fillBox(bx0 - 1, wallTop, bz0 - 1, bx1 + 1, wallTop, bz1 + 1, sandstone);

  // Recessed glowing arched windows framed by white sandstone lintels along North & South facades
  for (let x = bx0 + 5; x <= bx1 - 5; x += 7) {
    if (Math.abs(x - icx) < 10) continue; // reserve center for grand portico
    const isWing = x <= bx0 + 13 || x >= bx1 - 13;
    const fzSouth = isWing ? bz1 + 3 : bz1;
    const fzNorth = isWing ? bz0 - 3 : bz0;
    for (const [fz, inZ] of [
      [fzSouth, fzSouth - 1],
      [fzNorth, fzNorth + 1],
    ] as const) {
      for (const wy of [plinthTop + 2, plinthTop + 11]) {
        const lit = hash2i(x, wy + fz) > 0.18;
        grid.fillBox(x - 1, wy, fz, x + 1, wy + 4, fz, 0);
        grid.fillBox(x - 1, wy, inZ, x + 1, wy + 4, inZ, lit ? winWarm : glass);
        grid.fillBox(x - 1, wy + 5, fz, x + 1, wy + 5, fz, sandstone); // sandstone arched lintel
        grid.fillBox(x - 1, wy - 1, fz, x + 1, wy - 1, fz, sandstone); // sill
      }
    }
  }
  // Side-elevation arched windows (East & West ends)
  for (const [fx, inX] of [
    [bx0, bx0 + 1],
    [bx1, bx1 - 1],
  ] as const) {
    for (let z = bz0 + 3; z <= bz1 - 3; z += 8) {
      for (const wy of [plinthTop + 2, plinthTop + 11]) {
        grid.fillBox(fx, wy, z - 1, fx, wy + 4, z + 1, 0);
        grid.fillBox(inX, wy, z - 1, inX, wy + 4, z + 1, winWarm);
        grid.fillBox(fx, wy + 5, z - 1, fx, wy + 5, z + 1, sandstone);
      }
    }
  }

  // Grand Central Neo-Baroque Entrance Portico (South front, x = icx-9..icx+9, z = bz1..bz1+6)
  const pZ1 = bz1 + 6; // 52
  grid.fillBox(icx - 9, groundY + 1, bz1, icx + 9, plinthTop, pZ1, graniteBase);
  // Broad ceremonial entry stairs
  for (let step = 0; step < 3; step++) {
    grid.fillBox(icx - 6, groundY + 1, pZ1 + 1 + step, icx + 6, plinthTop - step, pZ1 + 1 + step, walkStone);
  }
  // Portico columns, triple glowing entrance arches & 2F loggia balcony
  for (const colX of [icx - 8, icx - 4, icx + 4, icx + 8]) {
    grid.fillBox(colX, plinthTop + 1, pZ1, colX, wallTop, pZ1, sandstone);
  }
  grid.fillBox(icx - 9, plinthTop + 9, bz1, icx + 9, plinthTop + 10, pZ1, sandstone);
  grid.fillBox(icx - 6, plinthTop + 1, bz1, icx + 6, plinthTop + 8, bz1 + 1, winWarm);
  grid.fillBox(icx - 6, plinthTop + 11, bz1, icx + 6, wallTop - 2, bz1 + 1, winWarm);
  grid.fillBox(icx - 9, wallTop, bz1, icx + 9, wallTop + 1, pZ1 + 1, sandstone);
  // Triangular Classical Pediment bearing Hokkaido's Iconic Glowing Red 5-Point Star!
  for (let l = 0; l < 6; l++) {
    const pw = 9 - l * 1.4;
    const py = wallTop + 2 + l;
    grid.fillBox(Math.round(icx - pw), py, bz1, Math.round(icx + pw), py, pZ1, brick);
    grid.set(Math.round(icx - pw), py, pZ1, sandstone);
    grid.set(Math.round(icx + pw), py, pZ1, sandstone);
  }
  grid.fillBox(icx - 1, wallTop + 3, pZ1, icx + 1, wallTop + 5, pZ1, starRed);
  grid.set(icx, wallTop + 6, pZ1, starRed);

  // Steep Dark-Slate Mansard Roof with White-Framed Dormer Windows & Twin Side Roof Turrets
  const roofBase = wallTop + 2;
  const mansardH = 8;
  for (let l = 0; l < mansardH; l++) {
    const t = l / Math.max(1, mansardH - 1);
    const ix = Math.round(t * 7);
    const iz = Math.round(t * 8);
    const y = roofBase + l;
    grid.fillBox(bx0 + ix, y, bz0 + iz, bx1 - ix, y, bz1 - iz, l === mansardH - 1 ? slateHi : slate);
  }
  // Twin side wing pyramidal mansard roofs
  for (const [wx0, wx1] of [
    [bx0, bx0 + 13],
    [bx1 - 13, bx1],
  ] as const) {
    const wcx = Math.round((wx0 + wx1) * 0.5);
    for (let l = 0; l < mansardH + 1; l++) {
      const rx = Math.max(2, 7 - Math.round(l * 0.65));
      const rz = Math.max(4, 19 - Math.round(l * 1.4));
      grid.fillBox(wcx - rx, roofBase + l, midZ - rz, wcx + rx, roofBase + l, midZ + rz, l === mansardH ? slateHi : slate);
    }
    // Red-brick chimneys flanking roof wings
    grid.fillBox(wcx - 1, roofBase + mansardH, midZ - 6, wcx + 1, roofBase + mansardH + 3, midZ - 4, brickDark);
    grid.fillBox(wcx - 1, roofBase + mansardH, midZ + 4, wcx + 1, roofBase + mansardH + 3, midZ + 6, brickDark);
  }
  // Dormer windows along the front mansard slope
  for (const dx of [icx - 22, icx - 14, icx + 14, icx + 22]) {
    grid.fillBox(dx - 1, roofBase + 1, bz1 - 2, dx + 1, roofBase + 4, bz1 - 1, sandstone);
    grid.fillBox(dx, roofBase + 2, bz1 - 1, dx, roofBase + 3, bz1 - 1, winWarm);
  }

  // 3. Iconic Octagonal Green-Copper Cupola Dome & Lantern Spire (reaching exact topV = 56 = 33.15 m!)
  const cupolaBaseY = roofBase + mansardH - 1; // 35
  // Octagonal red-brick & sandstone drum base with warm arched cupola windows
  fillOctagonY(grid, cx, cupolaBaseY, cupolaBaseY + 5, midZ + 0.5, 7.2, brick);
  fillOctagonY(grid, cx, cupolaBaseY + 5, cupolaBaseY + 5, midZ + 0.5, 7.6, sandstone);
  for (const [ox, oz] of [
    [0, 7],
    [0, -7],
    [7, 0],
    [-7, 0],
    [5, 5],
    [-5, 5],
    [5, -5],
    [-5, -5],
  ] as const) {
    grid.fillBox(icx + ox, cupolaBaseY + 1, midZ + oz, icx + ox, cupolaBaseY + 4, midZ + oz, winWarm);
  }
  // Octagonal Verdigris Green-Copper Dome (teal-calibrated so fxMode=5 never tints it!)
  const domeY0 = cupolaBaseY + 6; // 41
  const domeH = 8; // 41..48
  for (let l = 0; l < domeH; l++) {
    const t = l / Math.max(1, domeH - 1);
    const rad = 7.4 * Math.cos(t * Math.PI * 0.44);
    const cMat = l < 2 ? copperDark : l < 5 ? copperMid : copperLight;
    fillOctagonY(grid, cx, domeY0 + l, domeY0 + l, midZ + 0.5, Math.max(2.2, rad), cMat);
  }
  // Illuminated Cupola Lantern Turret & Lightning Spire hitting exact 33.15 m (topV = 56)
  const lanY0 = domeY0 + domeH; // 49
  fillOctagonY(grid, cx, lanY0, lanY0 + 3, midZ + 0.5, 2.5, lanternWarm);
  for (const [lx, lz] of [
    [-2, 0],
    [2, 0],
    [0, -2],
    [0, 2],
  ] as const) {
    grid.fillBox(icx + lx, lanY0, midZ + lz, icx + lx, lanY0 + 3, midZ + lz, sandstone);
  }
  fillOctagonY(grid, cx, lanY0 + 4, lanY0 + 4, midZ + 0.5, 2.2, copperLight);
  grid.fillBox(icx, lanY0 + 5, midZ, icx, topV, midZ, copperLight);
  grid.set(icx, topV, midZ, lanternWarm);

  // 4. Illuminated Odori Park Fountain (South Center z = 74)
  const fz = 74;
  grid.fillCylinderY(cx, groundY + 1, groundY + 2, fz + 0.5, 7.8, 7.8, graniteBase);
  grid.fillCylinderY(cx, groundY + 2, groundY + 2, fz + 0.5, 6.8, 6.8, water);
  grid.fillCylinderY(cx, groundY + 2, groundY + 3, fz + 0.5, 3.2, 3.2, sandstone);
  grid.fillCylinderY(cx, groundY + 4, groundY + 4, fz + 0.5, 2.2, 2.2, fountainGlow);
  grid.fillBox(icx, groundY + 4, fz, icx, groundY + 8, fz, fountainGlow);
  // Radial luminous water spray arcs
  for (const [dx, dz] of [
    [4, 0],
    [-4, 0],
    [0, 4],
    [0, -4],
  ] as const) {
    drawStrut(grid, icx, groundY + 6, fz, icx + dx, groundY + 3, fz + dz, 0, fountainGlow);
  }

  // 5. Sculpted Glowing Sapporo Snow-Festival Ice Pavilion Accent (East Forecourt)
  const ix = nx - 20; // 89
  const iz = 74;
  grid.fillBox(ix - 7, groundY + 1, iz - 6, ix + 7, groundY + 2, iz + 6, ice);
  for (const px of [ix - 6, ix - 2, ix + 2, ix + 6]) {
    grid.fillBox(px, groundY + 3, iz - 5, px, groundY + 9, iz - 5, ice);
    grid.fillBox(px, groundY + 3, iz + 5, px, groundY + 9, iz + 5, ice);
  }
  grid.fillBox(ix - 5, groundY + 3, iz - 3, ix + 5, groundY + 7, iz + 3, iceGlow);
  grid.fillBox(ix - 7, groundY + 9, iz - 6, ix + 7, groundY + 10, iz + 6, ice);
  grid.fillBox(ix - 4, groundY + 11, iz - 3, ix + 4, groundY + 12, iz + 3, iceGlow);
  grid.fillBox(ix - 1, groundY + 13, iz - 1, ix + 1, groundY + 14, iz + 1, ice);

  // 6. Seasonal Green-Dominant Birch & Elm Trees (fxMode = 5) + Warm Odori Park Lamps
  for (const [tx, tz, th, rad] of [
    [18, 69, 6, 4.6],
    [32, 78, 5, 4.4],
    [16, 82, 5, 4.2],
    [72, 68, 6, 4.2],
    [95, 58, 5, 3.8],
    [14, 54, 5, 4.0],
  ] as const) {
    plantSeasonalTree(grid, tx, groundY + 1, tz, th, rad, rad * 0.78, rad, birchBark, leafDark, leafMid, leafLight);
  }
  for (const [lx, lz] of [
    [icx - 9, 60],
    [icx + 9, 60],
    [icx - 9, 86],
    [icx + 9, 86],
    [28, 58],
    [76, 58],
  ] as const) {
    grid.fillBox(lx, groundY + 1, lz, lx, groundY + 5, lz, graniteBase);
    grid.set(lx, groundY + 6, lz, lampLed);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 7. Hakodate Goryokaku Five-Pointed Star Fort + Hakodate Bugyosho (16 m, dual-pitch 2.0 m + 0.70 m)
// ---------------------------------------------------------------------------

export function buildGoryokakuStarFortRaw(): RawVoxelMesh {
  // Part A: Sweeping 220 m Five-Pointed Star Fort, Deep Blue Moat, Ramparts, Bridges & Sakura Ring (s = 2.0 m)
  const s = 2.0;
  const skirtV = 3; // -6.0 m subterranean fortress foundation skirt
  const nx = 109;   // 218 m E-W
  const nz = 109;   // 218 m N-S
  const ny = 10;    // -6..+14 m
  const icx = Math.floor(nx / 2); // 54
  const icz = Math.floor(nz / 2); // 54
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const fortGrid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const moatDeep = pal.add({ rgb: COL_EAST.moatDeep });
  const stoneWall = pal.add({ rgb: COL_EAST.ishigakiMid });
  const stoneLight = pal.add({ rgb: COL_EAST.ishigakiLight });
  const earthRampart = pal.add({ rgb: COL_EAST.earthRampart });
  const parkLawn = pal.add({ rgb: COL_EAST.parkLawn });
  const gravel = pal.add({ rgb: COL_EAST.gravelPath });
  const woodBridge = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const goldAccent = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.15 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.1 });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  // Outer star dimensions (outerR = 50 vox = 100 m radius -> ~200 m tip-to-tip!)
  const outerR = 50.0;
  const innerR = 28.0;
  const moatY = skirtV - 1; // y=2 occupies [-2.0, 0.0] m
  const plateauY = skirtV;  // y=3 occupies [0.0, +2.0] m (inner fortress lawn & outer rim)
  const rampartY = skirtV + 2; // y=5 occupies [+4.0, +6.0] m (star earthen rampart crest)

  for (let z = 1; z < nz - 1; z++) {
    const dz = z + 0.5 - cz;
    for (let x = 1; x < nx - 1; x++) {
      const dx = x + 0.5 - cx;
      const sr = star5Ratio(dx, dz, outerR, innerR);
      if (sr > 1.08) continue;

      // Solid foundation skirt beneath entire star footprint
      fortGrid.fillBox(x, 0, z, x, moatY - 1, z, concreteDark);

      if (sr > 1.0) {
        // Outer stone embankment framing the 5-pointed star moat cleanly
        fortGrid.fillBox(x, moatY, z, x, plateauY, z, stoneWall);
      } else if (sr > 0.77) {
        // Iconic Deep Reflective Blue Star Moat Water
        fortGrid.set(x, moatY, z, moatDeep);
      } else if (sr > 0.58) {
        // Steep Ishigaki Stone Retaining Wall + Earthen Rampart Wall framing all 5 star bastions!
        const isOuterFace = sr > 0.71;
        fortGrid.fillBox(x, moatY, z, x, plateauY + 1, z, isOuterFace ? stoneWall : earthRampart);
        fortGrid.set(x, rampartY, z, isOuterFace ? stoneLight : earthRampart);

        // Dense Green-Dominant Sakura Tree Canopy Crown along the entire 5-pointed star rampart!
        // Clean 2-tier continuous star ribbon keeps greedy tris lean while blooming full pink in fxMode = 5!
        if (sr > 0.61 && sr < 0.74) {
          fortGrid.set(x, rampartY + 1, z, leafMid);
          if (sr > 0.64 && sr < 0.70) {
            fortGrid.set(x, rampartY + 2, z, leafLight);
          }
        }
      } else {
        // Inner Star Fortress Courtyard Plateau (y = +2.0 m)
        const isMainPath = Math.abs(dx) <= 2.2 && dz >= -2.0;
        const isCrossPath = Math.abs(dz) <= 2.0 && Math.abs(dx) <= 26.0;
        fortGrid.fillBox(x, moatY, z, x, plateauY, z, isMainPath || isCrossPath ? gravel : parkLawn);
      }
    }
  }

  // Iconic Half-Moon Bastion (Hangetsu-ho) guarding the South (+Z) Main Entrance Bridge!
  const hbx = icx;
  const hbz = icz + 34;
  for (let z = hbz - 5; z <= hbz + 5; z++) {
    for (let x = hbx - 8; x <= hbx + 8; x++) {
      const d = Math.hypot((x - hbx) / 7.5, (z - hbz) / 4.8);
      if (d > 1.0) continue;
      fortGrid.fillBox(x, moatY, z, x, plateauY + 1, z, d > 0.78 ? stoneWall : earthRampart);
      if (d <= 0.72) fortGrid.set(x, plateauY + 2, z, leafMid);
    }
  }

  // Stone & Timber Entrance Bridges spanning cleanly across the 5-pointed star moat
  // South Main Entrance Bridge (Ichinohashi + Ninohashi through half-moon bastion)
  fortGrid.fillBox(icx - 2, plateauY, icz + 19, icx + 2, plateauY, icz + 49, woodBridge);
  fortGrid.fillBox(icx - 2, plateauY + 1, icz + 21, icx - 2, plateauY + 1, icz + 47, stoneLight);
  fortGrid.fillBox(icx + 2, plateauY + 1, icz + 21, icx + 2, plateauY + 1, icz + 47, stoneLight);
  // Carve rampart gate cut cleanly for the South main approach
  fortGrid.fillBox(icx - 2, plateauY + 1, icz + 17, icx + 2, rampartY + 2, icz + 24, 0);
  fortGrid.fillBox(icx - 2, plateauY, icz + 17, icx + 2, plateauY, icz + 24, gravel);
  // Warm lanterns lining the main bridge & gatehouse
  for (const lz of [icz + 22, icz + 30, icz + 38, icz + 46]) {
    fortGrid.set(icx - 2, plateauY + 2, lz, lanternWarm);
    fortGrid.set(icx + 2, plateauY + 2, lz, lanternWarm);
  }
  // West & East secondary footbridges spanning the moat
  for (const dirX of [-1, 1]) {
    const xStart = dirX < 0 ? icx - 36 : icx + 19;
    const xEnd = dirX < 0 ? icx - 19 : icx + 36;
    fortGrid.fillBox(xStart, plateauY, icz - 1, xEnd, plateauY, icz + 1, woodBridge);
    fortGrid.fillBox(xStart, plateauY + 1, icz - 1, xEnd, rampartY + 2, icz + 1, 0);
    fortGrid.fillBox(xStart, plateauY, icz - 1, xEnd, plateauY, icz + 1, woodBridge);
    fortGrid.set(dirX < 0 ? icx - 28 : icx + 28, plateauY + 1, icz - 1, lanternWarm);
    fortGrid.set(dirX < 0 ? icx - 28 : icx + 28, plateauY + 1, icz + 1, lanternWarm);
  }

  // Nighttime Star-Tip & Star-Valley Illumination Lanterns crowning the entire 5-pointed star!
  for (let i = 0; i < 5; i++) {
    const tipAng = -Math.PI * 0.5 + i * (TWO_PI / 5);
    const tipX = Math.round(cx + Math.cos(tipAng) * (outerR * 0.68));
    const tipZ = Math.round(cz + Math.sin(tipAng) * (outerR * 0.68));
    fortGrid.fillBox(tipX - 1, rampartY + 1, tipZ - 1, tipX + 1, rampartY + 1, tipZ + 1, stoneLight);
    fortGrid.set(tipX, rampartY + 2, tipZ, lampLed);
    const valAng = tipAng + Math.PI / 5;
    const vx = Math.round(cx + Math.cos(valAng) * (innerR * 0.68));
    const vz = Math.round(cz + Math.sin(valAng) * (innerR * 0.68));
    fortGrid.set(vx, rampartY + 2, vz, lanternWarm);
  }

  // Part B: Reconstructed Hakodate Bugyosho Timber Magistrate Hall & 16 m Drum Tower (s = 0.70 m, seated at y = +2.0 m!)
  const sb = 0.70;
  const bnx = 55; // 38.5 m wide
  const bnz = 41; // 28.7 m deep
  const bny = 21; // 20 voxels tall * 0.70 + 2.0 m plateau = 16.00 m EXACT!
  const bicx = Math.floor(bnx / 2); // 27
  const bicz = Math.floor(bnz / 2); // 20
  const bcx = bicx + 0.5;
  const bcz = bicz + 0.5;
  const bugyoGrid = new DenseVoxelGrid(bnx, bny, bnz);

  // Stone foundation plinth for Hakodate Bugyosho
  bugyoGrid.fillBox(6, 0, 8, bnx - 7, 1, bnz - 9, stoneWall);
  // Main timber magistrate hall (Edo charred cedar siding + warm glowing shoji corridor screens)
  const hallTop = 6;
  bugyoGrid.fillBox(7, 2, 9, bnx - 8, hallTop, bnz - 10, woodCharred);
  // Warm illuminated shoji bays around all 4 facades
  for (let x = 10; x <= bnx - 11; x += 4) {
    bugyoGrid.fillBox(x, 3, bnz - 10, x + 2, 5, bnz - 10, winWarm);
    bugyoGrid.fillBox(x, 3, 9, x + 2, 5, 9, winWarm);
  }
  for (let z = 12; z <= bnz - 13; z += 4) {
    bugyoGrid.fillBox(7, 3, z, 7, 5, z + 2, winWarm);
    bugyoGrid.fillBox(bnx - 8, 3, z, bnx - 8, 5, z + 2, winWarm);
  }
  // Formal South Entrance Porch (Genkan) jutting out toward the main bridge
  bugyoGrid.fillBox(bicx - 6, 0, bnz - 9, bicx + 6, 1, bnz - 4, stoneLight);
  bugyoGrid.fillBox(bicx - 5, 2, bnz - 9, bicx + 5, 5, bnz - 5, woodBridge);
  bugyoGrid.fillBox(bicx - 3, 2, bnz - 5, bicx + 3, 4, bnz - 5, winWarm);
  bugyoGrid.set(bicx - 5, 4, bnz - 4, lanternWarm);
  bugyoGrid.set(bicx + 5, 4, bnz - 4, lanternWarm);
  fillSteppedJapaneseRoof(bugyoGrid, bcx, bnz - 6.5, 6, 7.2, 4.2, 3, roofTile, roofRidge, {
    ridgeAxis: 'z',
    ridgeLenRatio: 0.4,
    cornerFlare: 0,
  });

  // Grand Sweeping Kawara-Tiled Main Magistrate Hall Roof
  fillSteppedJapaneseRoof(bugyoGrid, bcx, bcz, hallTop + 1, 22.5, 13.5, 5, roofTile, roofRidge, {
    ridgeLenRatio: 0.56,
    cornerFlare: 1,
  });

  // Iconic Central Tiered Drum Tower (Taikoro 太鼓櫓) rising straight out of the main ridge to exact 16.0 m!
  const tBase = 11;
  bugyoGrid.fillBox(bicx - 5, tBase, bicz - 4, bicx + 5, tBase + 3, bicz + 4, plaster);
  bugyoGrid.fillBox(bicx - 5, tBase, bicz - 4, bicx + 5, tBase, bicz + 4, woodCharred);
  // Warm glowing drum-tower watch windows on all 4 sides
  bugyoGrid.fillBox(bicx - 3, tBase + 1, bicz + 4, bicx + 3, tBase + 2, bicz + 4, lanternWarm);
  bugyoGrid.fillBox(bicx - 3, tBase + 1, bicz - 4, bicx + 3, tBase + 2, bicz - 4, lanternWarm);
  bugyoGrid.fillBox(bicx - 5, tBase + 1, bicz - 2, bicx - 5, tBase + 2, bicz + 2, lanternWarm);
  bugyoGrid.fillBox(bicx + 5, tBase + 1, bicz - 2, bicx + 5, tBase + 2, bicz + 2, lanternWarm);
  // Pyramidal Taikoro hip roof + golden roof finial crest at y = 19 -> topY = 20 * 0.70 + 2.0 = 16.00 m!
  fillSteppedJapaneseRoof(bugyoGrid, bcx, bcz, tBase + 4, 7.2, 6.2, 4, roofTile, roofRidge, {
    ridgeLenRatio: 0.28,
    cornerFlare: 1,
  });
  bugyoGrid.set(bicx, bny - 2, bicz, goldAccent);

  // Courtyard welcome lanterns flanking Hakodate Bugyosho
  for (const [lx, lz] of [
    [bicx - 10, bnz - 3],
    [bicx + 10, bnz - 3],
    [bicx - 14, bicz + 12],
    [bicx + 14, bicz + 12],
  ] as const) {
    bugyoGrid.fillBox(lx, 0, lz, lx, 2, lz, stoneWall);
    bugyoGrid.set(lx, 3, lz, lanternWarm);
  }

  return mergeRawVoxelMeshes([
    meshVoxelGrid(fortGrid, pal, {
      voxelSize: s,
      origin: [-cx * s, -skirtV * s, -cz * s],
      emitBottomAtZero: false,
      greedy: true,
    }),
    meshVoxelGrid(bugyoGrid, pal, {
      voxelSize: sb,
      origin: [-bcx * sb, 2.0, -bcz * sb],
      emitBottomAtZero: false,
      greedy: true,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// 8. Mt. Hakodate Summit Observatory & Ropeway Upper Station (18 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

export function buildHakodateSummitRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 12; // -6.0 m deep volcanic summit basalt skirt
  const nx = 77; // 38.5 m E-W
  const nz = 61; // 30.5 m N-S
  const topV = skirtV + Math.round(18 / s) - 1; // 36 * 0.5 = 18.00 m exact!
  const ny = topV + 2; // 49
  const icx = Math.floor(nx / 2); // 38
  const icz = Math.floor(nz / 2); // 30
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL_EAST.basaltDark });
  const basaltMid = pal.add({ rgb: COL_EAST.basaltMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteLight = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const white = pal.add({ rgb: COL_EAST.sailWhite });
  const steel = pal.add({ rgb: COL_EAST.bridgeSteel });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const glass = pal.add({ rgb: COL_EAST.hotelGlass });
  const gondolaBlue = pal.add({ rgb: COL_EAST.gondolaBlue });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const crownGlow = pal.add({ rgb: COL_EAST.crownGlow, emit: 1.85 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.15 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Volcanic Mt. Hakodate Summit Basalt Foundation Skirt & Sculpted Rock Outcrops (-6.0..+1.5 m)
  const baseTop = toY(1.5);
  for (let y = 0; y <= baseTop; y++) {
    const shrink = y < skirtV ? 0 : Math.round((y - skirtV) * 0.6);
    grid.fillBox(
      8 + shrink,
      y,
      6 + shrink,
      nx - 9 - shrink,
      y,
      nz - 7 - shrink,
      y < skirtV ? basaltDark : y === baseTop ? concreteMid : basaltMid,
    );
  }
  // Curved panoramic concrete viewing prow jutting north (-Z) over the Hakodate night-view cliff!
  for (let y = 0; y <= toY(5.5); y++) {
    const rad = y < skirtV ? 14.5 : 13.5;
    for (let z = 3; z <= 13; z++) {
      for (let x = icx - 14; x <= icx + 14; x++) {
        if (Math.hypot((x - icx) / rad, (z - 13) / 8.5) <= 1.0) {
          const isSlab = y === toY(5.5) || y === baseTop;
          grid.set(x, y, z, y < skirtV ? basaltDark : isSlab ? white : y > baseTop + 1 && y < toY(5.5) && (x + z) % 3 !== 0 ? winWarm : concreteLight);
        }
      }
    }
  }
  // Railing & warm night-view bollards along the curved north panoramic prow
  for (let x = icx - 12; x <= icx + 12; x += 2) {
    const dz = Math.round(8.2 * Math.sqrt(Math.max(0, 1 - Math.pow((x - icx) / 13.5, 2))));
    const rz = 13 - dz;
    grid.fillBox(x, toY(5.5) + 1, rz, x, toY(5.5) + 2, rz, steel);
    if (Math.abs(x - icx) % 6 === 0) grid.set(x, toY(5.5) + 2, rz, lampLed);
  }
  // South summit approach grand stairway & wind-swept mountain pines/birches
  for (let step = 0; step < 6; step++) {
    grid.fillBox(icx - 5, baseTop - 5 + step, nz - 11 + (5 - step), icx + 5, baseTop - 5 + step, nz - 11 + (5 - step), concreteLight);
  }
  plantSeasonalTree(grid, nx - 12, baseTop + 1, nz - 10, 3, 3.6, 2.6, 3.6, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 14, baseTop + 1, nz - 10, 3, 3.4, 2.5, 3.4, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, nx - 9, baseTop + 1, 13, 3, 3.5, 2.6, 3.5, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 13, baseTop + 1, 11, 3, 3.2, 2.4, 3.2, bark, leafDark, leafMid, leafLight);

  // 2. Tier 1 — Ropeway Upper Station & Lower Concourse Hall (+1.5..+5.5 m)
  const t1Y0 = baseTop + 1;
  const t1Y1 = toY(5.5);
  const bX0 = 15;
  const bX1 = nx - 12; // 65
  const bZ0 = 11;
  const bZ1 = nz - 11; // 50
  grid.fillBox(bX0, t1Y0, bZ0, bX1, t1Y1, bZ1, concreteLight);
  grid.fillBox(bX0 - 1, t1Y1, bZ0 - 1, bX1 + 1, t1Y1, bZ1 + 1, white);
  // Panoramic glowing station lobby windows on North (-Z), South (+Z), and East (+X) facades
  for (let x = bX0 + 4; x <= bX1 - 4; x += 4) {
    grid.fillBox(x, t1Y0 + 1, bZ0, x + 2, t1Y1 - 1, bZ0, winWarm);
    grid.fillBox(x, t1Y0 + 1, bZ1, x + 2, t1Y1 - 1, bZ1, (x / 4) % 2 === 0 ? winWarm : glass);
  }
  for (let z = bZ0 + 4; z <= bZ1 - 4; z += 4) {
    grid.fillBox(bX1, t1Y0 + 1, z, bX1, t1Y1 - 1, z + 2, winWarm);
  }

  // 3. Ropeway Cable Docking Bay & Dual Panoramic Gondolas on West Cliff Edge (-X flank)
  const bayX0 = 4;
  const bayX1 = bX0 + 2;
  const bayZ0 = icz - 8;
  const bayZ1 = icz + 8;
  // Heavy concrete docking piers & steel-truss cantilevered arrival bay roof
  grid.fillBox(bayX0, 0, bayZ0, bayX0 + 2, t1Y1, bayZ0 + 1, concreteDark);
  grid.fillBox(bayX0, 0, bayZ1 - 1, bayX0 + 2, t1Y1, bayZ1, concreteDark);
  grid.fillBox(bayX0, t1Y1 - 1, bayZ0, bayX1, t1Y1, bayZ1, concreteMid);
  // Steel overhead portal truss & bullwheel housing above the docking bay
  grid.fillBox(bayX0 + 1, t1Y1 + 1, bayZ0 + 1, bayX0 + 3, t1Y1 + 4, bayZ1 - 1, steel);
  grid.fillBox(bayX0 + 1, t1Y1 + 4, bayZ0 + 1, bayX1 - 1, t1Y1 + 4, bayZ1 - 1, white);
  // Overhead steel cable hanger beams & arrival guide rails extending out over the cliff
  grid.fillBox(bayX0 - 2, t1Y1 - 2, icz - 4, bayX1, t1Y1 - 2, icz - 4, steel);
  grid.fillBox(bayX0 - 2, t1Y1 - 2, icz + 4, bayX1, t1Y1 - 2, icz + 4, steel);
  // Descending steel ropeway traction cables angling down the mountain slope
  drawStrut(grid, bayX0 - 2, t1Y1 - 2, icz - 4, 1, t1Y0 - 4, icz - 4, 0, iron);
  drawStrut(grid, bayX0 - 2, t1Y1 - 2, icz + 4, 1, t1Y0 - 4, icz + 4, 0, iron);
  // Gondola 1: Docked Panoramic Glass Ropeway Cabin inside the upper bay
  grid.fillBox(bayX0 + 2, t1Y0 + 1, icz - 6, bayX0 + 9, t1Y0 + 4, icz - 2, white);
  grid.fillBox(bayX0 + 2, t1Y0 + 1, icz - 6, bayX0 + 9, t1Y0 + 1, icz - 2, gondolaBlue);
  grid.fillBox(bayX0 + 3, t1Y0 + 2, icz - 6, bayX0 + 8, t1Y0 + 3, icz - 6, winWarm);
  grid.fillBox(bayX0 + 3, t1Y0 + 2, icz - 2, bayX0 + 8, t1Y0 + 3, icz - 2, winWarm);
  grid.fillBox(bayX0 + 5, t1Y0 + 5, icz - 4, bayX0 + 5, t1Y1 - 2, icz - 4, steel);
  grid.set(bayX0 + 2, t1Y0 + 4, icz - 4, beaconRed);
  // Gondola 2: Departing cabin descending along the south traction cable!
  grid.fillBox(bayX0 - 2, t1Y0 - 2, icz + 2, bayX0 + 4, t1Y0 + 1, icz + 6, white);
  grid.fillBox(bayX0 - 2, t1Y0 - 2, icz + 2, bayX0 + 4, t1Y0 - 2, icz + 6, gondolaBlue);
  grid.fillBox(bayX0 - 1, t1Y0 - 1, icz + 2, bayX0 + 3, t1Y0, icz + 2, winWarm);
  grid.fillBox(bayX0 - 1, t1Y0 - 1, icz + 6, bayX0 + 3, t1Y0, icz + 6, winWarm);
  grid.fillBox(bayX0 + 1, t1Y0 + 2, icz + 4, bayX0 + 1, t1Y1 - 3, icz + 4, steel);
  grid.set(bayX0 - 2, t1Y0 + 1, icz + 4, beaconRed);

  // 4. Tier 2 — Panoramic Glass Observatory Restaurant & Outdoor Viewing Terrace (+5.5..+9.0 m)
  const t2Y0 = t1Y1 + 1;
  const t2Y1 = toY(9.0);
  const r2X0 = bX0 + 5;
  const r2X1 = bX1 - 6;
  const r2Z0 = bZ0 + 6;
  const r2Z1 = bZ1 - 5;
  // Recessed wrap-around panoramic observation glass walls glowing warmly at night
  grid.fillBox(r2X0, t2Y0, r2Z0, r2X1, t2Y1 - 1, r2Z1, concreteDark);
  for (let x = r2X0 + 1; x <= r2X1 - 1; x++) {
    const mullion = (x - r2X0) % 4 === 0;
    grid.fillBox(x, t2Y0, r2Z0, x, t2Y1 - 1, r2Z0, mullion ? iron : winWarm);
    grid.fillBox(x, t2Y0, r2Z1, x, t2Y1 - 1, r2Z1, mullion ? iron : winWarm);
  }
  for (let z = r2Z0 + 1; z <= r2Z1 - 1; z++) {
    const mullion = (z - r2Z0) % 4 === 0;
    grid.fillBox(r2X1, t2Y0, z, r2X1, t2Y1 - 1, z, mullion ? iron : winWarm);
    grid.fillBox(r2X0, t2Y0, z, r2X0, t2Y1 - 1, z, mullion ? iron : glass);
  }
  // Cantilevered white concrete viewing deck roof slab
  grid.fillBox(r2X0 - 2, t2Y1, r2Z0 - 2, r2X1 + 2, t2Y1, r2Z1 + 2, white);

  // Outdoor Tier 1 Perimeter Viewing Railings & Warm Promenade Deck Lights overlooking Hakodate Bay
  for (let x = bX0; x <= bX1; x += 3) {
    grid.fillBox(x, t1Y1 + 1, bZ0 - 1, x, t1Y1 + 2, bZ0 - 1, steel);
    if (x % 9 === 0) grid.set(x, t1Y1 + 2, bZ0 - 1, lampLed);
  }
  grid.fillBox(bX0, t1Y1 + 2, bZ0 - 1, bX1, t1Y1 + 2, bZ0 - 1, steel);
  for (let z = bZ0; z <= bZ1; z += 3) {
    grid.fillBox(bX1 + 1, t1Y1 + 1, z, bX1 + 1, t1Y1 + 2, z, steel);
    if (z % 9 === 0) grid.set(bX1 + 1, t1Y1 + 2, z, lampLed);
  }
  grid.fillBox(bX1 + 1, t1Y1 + 2, bZ0, bX1 + 1, t1Y1 + 2, bZ1, steel);

  // 5. Tier 3 — Panoramic Rooftop Sky Deck & Illuminated Crown Overlook (+9.0..+12.0 m)
  const t3Y0 = t2Y1 + 1;
  const t3Y1 = toY(12.0);
  // Open rooftop sky deck railings & illuminated perimeter viewing parapet
  grid.fillBox(r2X0 - 2, t3Y0, r2Z0 - 2, r2X1 + 2, t3Y0, r2Z0 - 2, crownGlow);
  grid.fillBox(r2X1 + 2, t3Y0, r2Z0 - 2, r2X1 + 2, t3Y0, r2Z1 + 2, crownGlow);
  grid.fillBox(r2X0 - 2, t3Y0 + 1, r2Z0 - 2, r2X1 + 2, t3Y0 + 1, r2Z0 - 2, steel);
  grid.fillBox(r2X1 + 2, t3Y0 + 1, r2Z0 - 2, r2X1 + 2, t3Y0 + 1, r2Z1 + 2, steel);
  // Stairwell & rooftop sky-gallery penthouse set back on SW side
  const pX0 = r2X0 + 2;
  const pX1 = icx + 5;
  const pZ0 = icz - 4;
  const pZ1 = r2Z1 - 1;
  grid.fillBox(pX0, t3Y0, pZ0, pX1, t3Y1, pZ1, concreteLight);
  grid.fillBox(pX0 + 2, t3Y0 + 1, pZ0, pX1 - 2, t3Y1 - 1, pZ0, winWarm);
  grid.fillBox(pX1, t3Y0 + 1, pZ0 + 2, pX1, t3Y1 - 1, pZ1 - 2, winWarm);
  grid.fillBox(pX0 - 1, t3Y1, pZ0 - 1, pX1 + 1, t3Y1, pZ1 + 1, white);
  // Panoramic rooftop viewing binocular posts & warm lamps
  for (const [bx, bz] of [
    [r2X1 - 2, r2Z0 + 1],
    [icx + 4, r2Z0 + 1],
    [r2X1 - 2, icz],
  ] as const) {
    grid.fillBox(bx, t3Y0, bz, bx, t3Y0 + 2, bz, iron);
    grid.set(bx, t3Y0 + 2, bz - 1, steel);
  }
  grid.set(r2X0, t3Y0 + 1, r2Z0, lampLed);
  grid.set(r2X1, t3Y0 + 1, r2Z0, lampLed);
  grid.set(r2X1, t3Y0 + 1, r2Z1, lampLed);

  // 6. Rooftop Communication & Broadcast Mast with Lattice Bracing & Microwave Dishes (exact 18.00 m = topV = 47)
  const mx = pX0 + 6;
  const mz = Math.round((pZ0 + pZ1) * 0.5);
  // Equipment penthouse base & steel lattice mast legs
  grid.fillBox(mx - 3, t3Y1 + 1, mz - 3, mx + 3, t3Y1 + 2, mz + 3, steel);
  for (const sx of [-2, 2]) {
    for (const sz of [-2, 2]) {
      drawStrut(grid, mx + sx, t3Y1 + 2, mz + sz, mx + Math.sign(sx), topV - 6, mz + Math.sign(sz), 0, white);
    }
  }
  grid.fillBox(mx - 1, t3Y1 + 3, mz - 1, mx + 1, topV - 5, mz + 1, steel);
  // Horizontal microwave dish platform rings + twin white parabolic radome dishes
  grid.fillBox(mx - 3, t3Y1 + 5, mz - 3, mx + 3, t3Y1 + 5, mz + 3, white);
  grid.fillBox(mx - 3, t3Y1 + 6, mz - 1, mx - 3, t3Y1 + 7, mz + 1, white);
  grid.fillBox(mx + 3, t3Y1 + 6, mz - 1, mx + 3, t3Y1 + 7, mz + 1, white);
  grid.fillBox(mx - 2, topV - 6, mz - 2, mx + 2, topV - 6, mz + 2, crownGlow);
  // Spire tip & always-lit red aviation warning beacon at exact 18.00 m!
  grid.fillBox(mx, topV - 4, mz, mx, topV - 1, mz, white);
  grid.set(mx, topV, mz, beaconRed);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 9. Tokyo Station Marunouchi Red Brick Building (46 m, voxelSize = 0.85 m)
// ---------------------------------------------------------------------------

export function buildTokyoStationRaw(): RawVoxelMesh {
  const s = 0.85;
  const skirtV = 4; // -3.40 m foundation skirt
  const nx = 69;    // 58.65 m E-W (Marunouchi plaza apron on -X, red-brick station on +X)
  const nz = 131;   // 111.35 m N-S facade span
  const topV = skirtV + Math.round(46 / s) - 1; // 54 * 0.85 = 45.90 m (-0.22%)
  const ny = topV + 2; // 59
  const icx = Math.floor(nx / 2); // 34
  const icz = Math.floor(nz / 2); // 65
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const graniteCream = pal.add({ rgb: COL_EAST.graniteCream });
  const flagLight = pal.add({ rgb: COL_EAST.flagstoneLight });
  const flagMid = pal.add({ rgb: COL_EAST.flagstoneMid });
  const brick = pal.add({ rgb: COL_EAST.brickRed });
  const brickDark = pal.add({ rgb: COL_EAST.brickDark });
  const slate = pal.add({ rgb: VOXEL_PALETTE.slateRoof });
  const slateHi = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const glass = pal.add({ rgb: COL_EAST.curtainGlass });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL_EAST.goldGlow, emit: 1.75 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const porticoGlow = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.70 });
  const bollardLamp = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.85 });
  const poolWater = pal.add({ rgb: COL_EAST.fountainWater });
  const poolJet = pal.add({ rgb: COL_EAST.fountainJet, emit: 1.35 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const groundY = skirtV; // 4

  // 1. Subterranean Foundation Skirt & White-Granite Marunouchi Station Square (-X apron)
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, flagMid);
  // Crisp white-granite ceremonial Marunouchi plaza & Gyoko-dori axial promenade facing -X
  grid.fillBox(2, groundY, 6, 39, groundY, nz - 7, flagLight);
  grid.fillBox(2, groundY, icz - 7, 39, groundY, icz + 7, graniteCream);
  // Dark granite road-curb bands framing the central ceremonial axis
  grid.fillBox(2, groundY, icz - 9, 36, groundY, icz - 8, graniteBase);
  grid.fillBox(2, groundY, icz + 8, 36, groundY, icz + 9, graniteBase);
  // Low granite plaza steps right along the station front drop-off curb
  grid.fillBox(34, groundY, 10, 36, groundY, nz - 11, graniteBase);

  // Two low illuminated reflecting pools / fountains on the -X Marunouchi Station Square
  for (const side of [-1, 1] as const) {
    const pz0 = side < 0 ? icz - 31 : icz + 15;
    const pz1 = side < 0 ? icz - 15 : icz + 31;
    const pmz = Math.round((pz0 + pz1) * 0.5);
    grid.fillBox(13, groundY, pz0, 24, groundY, pz1, graniteBase);
    grid.fillBox(14, groundY, pz0 + 1, 23, groundY, pz1 - 1, poolWater);
    // Low luminous fountain jet nozzles & warm corner plaza bollard lamps
    for (const jz of [pmz - 4, pmz, pmz + 4]) {
      grid.set(18, groundY + 1, jz, poolJet);
      grid.set(19, groundY + 1, jz, poolJet);
    }
    for (const [bx, bz] of [
      [12, pz0],
      [25, pz0],
      [12, pz1],
      [25, pz1],
    ] as const) {
      grid.fillBox(bx, groundY + 1, bz, bx, groundY + 2, bz, iron);
      grid.set(bx, groundY + 3, bz, bollardLamp);
    }
  }
  // Warm plaza bollard lamps lining the central Gyoko-dori approach toward Imperial Palace (-X)
  for (const lx of [6, 14, 22, 30]) {
    for (const lz of [icz - 8, icz + 8]) {
      grid.fillBox(lx, groundY + 1, lz, lx, groundY + 2, lz, iron);
      grid.set(lx, groundY + 3, lz, bollardLamp);
    }
  }
  // Layered seasonal ginkgo trees lining the western Gyoko-dori approach edge (-X)
  const plantGinkgo = (tx: number, tz: number) => {
    grid.fillBox(tx, groundY + 1, tz, tx, groundY + 4, tz, bark);
    grid.fillBox(tx - 2, groundY + 5, tz - 2, tx + 2, groundY + 7, tz + 2, leafDark);
    grid.fillBox(tx - 2, groundY + 8, tz - 2, tx + 2, groundY + 9, tz + 2, leafMid);
    grid.fillBox(tx - 1, groundY + 10, tz - 1, tx + 1, groundY + 11, tz + 1, leafLight);
  };
  for (const tz of [icz - 46, icz - 32, icz - 18, icz + 18, icz + 32, icz + 46]) {
    plantGinkgo(6, tz);
  }

  // 2. Main 3-Story Meiji/Taisho Red-Brick Station Body (long axis along Z: z = 11..119)
  const xFront = 40;
  const xBack = 58;
  const xMid = Math.round((xFront + xBack) * 0.5); // 49
  const wallY0 = groundY + 1; // 5
  const wallTop = groundY + 23; // 27 (~19.5 m eave)
  const wingZ0 = 11;
  const wingZ1 = 119;

  // Rusticated granite plinth + solid 3-story red-brick volume + rear platform annex hint
  grid.fillBox(xFront, wallY0, wingZ0, xBack, wallY0 + 2, wingZ1, graniteBase);
  grid.fillBox(xFront, wallY0 + 3, wingZ0, xBack, wallTop, wingZ1, brick);
  // Subtle lower glass/steel Marunouchi rear concourse apron on +X side
  grid.fillBox(xBack + 1, wallY0, wingZ0 + 6, xBack + 5, wallY0 + 10, wingZ1 - 6, graniteBase);
  grid.fillBox(xBack + 1, wallY0 + 11, wingZ0 + 6, xBack + 5, wallY0 + 11, wingZ1 - 6, slateHi);

  // Iconic Tatsuno-style horizontal cream-white granite belt courses & projecting eave cornice
  for (const by of [wallY0 + 3, wallY0 + 9, wallY0 + 15, wallY0 + 21, wallTop]) {
    grid.fillBox(xFront, by, wingZ0, xBack, by, wingZ1, graniteCream);
  }
  // Projecting granite eave cornice & parapet coping along front/rear facades
  grid.fillBox(xFront - 1, wallTop - 1, wingZ0, xBack + 1, wallTop - 1, wingZ1, graniteCream);

  // Rhythmic arched warm glowing windows along the long Marunouchi (-X) and East (+X) wings (6-voxel classical bay rhythm)
  const domeZNorth = icz - 44; // 21
  const domeZSouth = icz + 44; // 109
  for (let bz = wingZ0 + 5; bz <= wingZ1 - 5; bz += 6) {
    // Skip central Imperial Pavilion & twin dome corner footprints (sculpted separately below)
    if (Math.abs(bz - icz) <= 10) continue;
    if (Math.abs(bz - domeZNorth) <= 10 || Math.abs(bz - domeZSouth) <= 10) continue;

    // Front Marunouchi (-X) facade: richly recessed arched windows with crisp cream-granite keystones
    grid.fillBox(xFront, wallY0 + 4, bz - 1, xFront, wallY0 + 7, bz + 1, 0);
    grid.fillBox(xFront + 1, wallY0 + 4, bz - 1, xFront + 1, wallY0 + 7, bz + 1, winWarm);
    grid.set(xFront, wallY0 + 8, bz, graniteCream);

    const lit2 = hash2i(bz, xFront + 2) > 0.16;
    grid.fillBox(xFront, wallY0 + 10, bz - 1, xFront, wallY0 + 13, bz + 1, 0);
    grid.fillBox(xFront + 1, wallY0 + 10, bz - 1, xFront + 1, wallY0 + 13, bz + 1, lit2 ? winWarm : glass);
    grid.set(xFront, wallY0 + 14, bz, graniteCream);

    const lit3 = hash2i(bz + 7, xFront + 5) > 0.20;
    grid.fillBox(xFront, wallY0 + 16, bz - 1, xFront, wallY0 + 19, bz + 1, 0);
    grid.fillBox(xFront + 1, wallY0 + 16, bz - 1, xFront + 1, wallY0 + 19, bz + 1, lit3 ? winWarm : glass);
    grid.set(xFront, wallY0 + 20, bz, graniteCream);

    // Subtle dark-brick 1F rusticated pier accent between bays (leaves horizontal granite belt courses unbroken)
    grid.fillBox(xFront, wallY0 + 4, bz + 3, xFront, wallY0 + 8, bz + 3, brickDark);

    // Rear East (+X) facade: flush glowing windows for clean greedy meshing while staying warm at night
    grid.fillBox(xBack, wallY0 + 10, bz - 1, xBack, wallY0 + 13, bz + 1, lit2 ? winWarm : glass);
    grid.fillBox(xBack, wallY0 + 16, bz - 1, xBack, wallY0 + 19, bz + 1, lit3 ? winWarm : glass);
  }

  // Dark Slate Hip Roof over Main North & South Wings + Classical Dormer Windows
  const roofY0 = wallTop + 1; // 28
  const roofH = 8; // ridge at y = 35
  for (let l = 0; l < roofH; l++) {
    const rx = Math.max(1, 9 - l);
    const zInset = l;
    const y = roofY0 + l;
    grid.fillBox(xMid - rx, y, wingZ0 + zInset, xMid + rx, y, wingZ1 - zInset, l === roofH - 1 ? slateHi : slate);
  }
  grid.fillBox(xMid, roofY0 + roofH, wingZ0 + roofH, xMid, roofY0 + roofH, wingZ1 - roofH, slateHi);

  // Classical granite-framed dormer windows projecting along the Marunouchi (-X) wing slate roofs
  for (const dz of [icz - 29, icz - 19, icz + 19, icz + 29]) {
    const dx = xFront + 1;
    const dxIn = xFront + 3;
    grid.fillBox(dx, roofY0, dz - 2, dxIn, roofY0 + 3, dz + 2, brick);
    grid.fillBox(dx, roofY0 + 1, dz - 1, dx, roofY0 + 2, dz + 1, winWarm);
    grid.fillBox(dx, roofY0 + 3, dz - 2, dx, roofY0 + 3, dz + 2, graniteCream);
    grid.fillBox(dx, roofY0 + 4, dz - 1, dxIn, roofY0 + 4, dz + 1, slateHi);
  }

  // 3. Central Imperial Entrance Pavilion (皇室専用貴賓出入口) at (icx..xBack, icz) facing -X
  const cX0 = xFront - 3; // 37 (proudly projects westward into Marunouchi Square)
  const cX1 = xBack + 1;  // 59
  const cZ0 = icz - 10;   // 55
  const cZ1 = icz + 10;   // 75
  grid.fillBox(cX0, wallY0, cZ0, cX1, wallY0 + 2, cZ1, graniteBase);
  grid.fillBox(cX0, wallY0 + 3, cZ0, cX1, wallTop + 2, cZ1, brick);
  for (const by of [wallY0 + 3, wallY0 + 9, wallY0 + 15, wallY0 + 21, wallTop + 1, wallTop + 2]) {
    grid.fillBox(cX0, by, cZ0, cX1, by, cZ1, graniteCream);
  }
  // Monumental cream-granite engaged Corinthian pilasters across the central west facade
  for (const pz of [cZ0 + 1, cZ0 + 5, icz - 3, icz + 3, cZ1 - 5, cZ1 - 1]) {
    grid.fillBox(cX0 - 1, wallY0 + 10, pz, cX0 - 1, wallTop, pz, graniteCream);
  }
  // Grand arched imperial windows on 2F & 3F of the Central Pavilion
  for (const wz of [icz - 7, icz, icz + 7]) {
    const hw = wz === icz ? 2 : 1;
    for (const wy of [wallY0 + 10, wallY0 + 16]) {
      grid.fillBox(cX0, wy, wz - hw, cX0, wy + 3, wz + hw, 0);
      grid.fillBox(cX0 + 1, wy, wz - hw, cX0 + 1, wy + 3, wz + hw, winWarm);
      grid.fillBox(cX0, wy + 4, wz - hw, cX0, wy + 4, wz + hw, graniteCream);
    }
  }
  // Grand Arched Porte-Cochere (Carriage Portico) on -X with warm golden portico glow!
  const pX0 = cX0 - 5; // 32
  const pZ0 = icz - 6;
  const pZ1 = icz + 6;
  // Granite portico piers leaving open drive-through carriageway beneath
  for (const pz of [pZ0, pZ0 + 4, pZ1 - 4, pZ1]) {
    grid.fillBox(pX0, wallY0, pz, pX0 + 1, wallY0 + 8, pz, graniteCream);
  }
  // Portico entablature, balustrade & glowing golden coffered ceiling vault
  grid.fillBox(pX0, wallY0 + 8, pZ0, cX0, wallY0 + 9, pZ1, graniteCream);
  grid.fillBox(pX0 + 1, wallY0 + 7, pZ0 + 1, cX0 - 1, wallY0 + 7, pZ1 - 1, porticoGlow);
  grid.fillBox(pX0, wallY0 + 10, pZ0, pX0, wallY0 + 10, pZ1, graniteCream);
  // Glowing arched Imperial entrance vestibule doors inside the porte-cochere
  grid.fillBox(cX0, wallY0 + 1, icz - 4, cX0, wallY0 + 7, icz + 4, 0);
  grid.fillBox(cX0 + 1, wallY0 + 1, icz - 4, cX0 + 1, wallY0 + 7, icz + 4, porticoGlow);
  grid.set(pX0, wallY0 + 5, pZ0, bollardLamp);
  grid.set(pX0, wallY0 + 5, pZ1, bollardLamp);

  // Classical Triangular Pediment crowning the Central Pavilion + Elevated Pavilion Hip Roof
  for (let l = 0; l < 6; l++) {
    const halfZ = 8 - l;
    const py = wallTop + 3 + l;
    grid.fillBox(cX0 - 1, py, icz - halfZ, cX0, py, icz + halfZ, brick);
    grid.fillBox(cX0 - 1, py, icz - halfZ, cX0 - 1, py, icz - halfZ, graniteCream);
    grid.fillBox(cX0 - 1, py, icz + halfZ, cX0 - 1, py, icz + halfZ, graniteCream);
  }
  grid.fillBox(cX0 - 1, wallTop + 9, icz - 2, cX0 - 1, wallTop + 9, icz + 2, graniteCream);
  grid.fillBox(cX0 - 1, wallTop + 4, icz - 1, cX0 - 1, wallTop + 6, icz + 1, goldGlow); // imperial crest/clock glow
  // Stepped pyramidal dark-slate pavilion roof rising above the main wings
  for (let l = 0; l < 11; l++) {
    const rx = Math.max(1, 10 - Math.round(l * 0.85));
    const rz = Math.max(2, 10 - Math.round(l * 0.72));
    const py = wallTop + 3 + l;
    grid.fillBox(xMid - rx, py, icz - rz, xMid + rx, py, icz + rz, l === 10 ? slateHi : slate);
  }
  grid.fillBox(xMid, wallTop + 14, icz - 3, xMid, wallTop + 14, icz + 3, gold);
  grid.set(xMid, wallTop + 15, icz - 3, goldGlow);
  grid.set(xMid, wallTop + 15, icz + 3, goldGlow);

  // 4. Twin Iconic Octagonal North & South Domes (rising to exact 45.90 m = topV = 57!)
  const domeCx = xMid + 0.5; // 49.5
  for (const dz of [domeZNorth, domeZSouth] as const) {
    const domeCz = dz + 0.5;
    // Octagonal-cornered 3-story brick & granite rotunda base projecting boldly into plaza (-X)
    const dX0 = xFront - 3; // 37
    const dX1 = xBack + 2;  // 60
    const dZ0 = dz - 10;
    const dZ1 = dz + 10;
    grid.fillBox(dX0, wallY0, dZ0, dX1, wallY0 + 2, dZ1, graniteBase);
    grid.fillBox(dX0, wallY0 + 3, dZ0, dX1, wallTop + 1, dZ1, brick);
    for (const by of [wallY0 + 3, wallY0 + 9, wallY0 + 15, wallY0 + 21, wallTop, wallTop + 1]) {
      grid.fillBox(dX0, by, dZ0, dX1, by, dZ1, graniteCream);
    }
    // Grand arched Marunouchi North/South entrance portico on the -X face
    grid.fillBox(dX0, wallY0 + 1, dz - 3, dX0, wallY0 + 7, dz + 3, 0);
    grid.fillBox(dX0 + 1, wallY0 + 1, dz - 3, dX0 + 1, wallY0 + 7, dz + 3, porticoGlow);
    grid.fillBox(dX0 - 1, wallY0 + 8, dz - 4, dX0, wallY0 + 9, dz + 4, graniteCream);
    // Tall 2F/3F arched rotunda windows (recessed on -X plaza face, flush on +X/outer N/S faces)
    for (const wz of [dz - 6, dz, dz + 6]) {
      for (const wy of [wallY0 + 10, wallY0 + 16]) {
        grid.fillBox(dX0, wy, wz - 1, dX0, wy + 3, wz + 1, 0);
        grid.fillBox(dX0 + 1, wy, wz - 1, dX0 + 1, wy + 3, wz + 1, winWarm);
        grid.fillBox(dX1, wy, wz - 1, dX1, wy + 3, wz + 1, winWarm);
      }
    }
    const outerZ = dz < icz ? dZ0 : dZ1;
    for (const wx of [xMid - 5, xMid, xMid + 5]) {
      for (const wy of [wallY0 + 10, wallY0 + 16]) {
        grid.fillBox(wx - 1, wy, outerZ, wx + 1, wy + 3, outerZ, winWarm);
      }
    }

    // Octagonal Granite-Ringed Drum (y = 29..36, r = 8.6) with 8 flush arched clerestory windows
    const drumY0 = wallTop + 2; // 29
    const drumY1 = drumY0 + 7;  // 36
    fillOctagonY(grid, domeCx, drumY0, drumY0, domeCz, 9.2, graniteCream);
    fillOctagonY(grid, domeCx, drumY0 + 1, drumY1 - 1, domeCz, 8.6, brick);
    fillOctagonY(grid, domeCx, drumY1, drumY1, domeCz, 9.0, graniteCream);
    // 4 cardinal + 4 diagonal glowing clerestory windows flush on the octagonal drum faces
    for (const [dxW, dzW, isX] of [
      [-8, 0, true],
      [8, 0, true],
      [0, -8, false],
      [0, 8, false],
    ] as const) {
      if (isX) {
        grid.fillBox(xMid + dxW, drumY0 + 2, dz - 1, xMid + dxW, drumY1 - 2, dz + 1, winWarm);
      } else {
        grid.fillBox(xMid - 1, drumY0 + 2, dz + dzW, xMid + 1, drumY1 - 2, dz + dzW, winWarm);
      }
    }
    for (const sx of [-6, 6]) {
      for (const sz of [-6, 6]) {
        grid.fillBox(xMid + sx, drumY0 + 2, dz + sz, xMid + sx, drumY1 - 2, dz + sz, winWarm);
      }
    }

    // Steeply Ribbed Dark-Slate Octagonal Cupola Dome (y = 37..49) with flush white granite corner ribs!
    const cupolaY0 = drumY1 + 1; // 37
    const cupolaY1 = 49;
    const cupolaSteps: readonly [number, number, number][] = [
      [cupolaY0, cupolaY0 + 2, 8.2],
      [cupolaY0 + 3, cupolaY0 + 5, 7.2],
      [cupolaY0 + 6, cupolaY0 + 7, 6.2],
      [cupolaY0 + 8, cupolaY0 + 9, 5.1],
      [cupolaY0 + 10, cupolaY0 + 11, 3.9],
      [cupolaY0 + 12, cupolaY1, 2.8],
    ];
    for (const [yA, yB, rad] of cupolaSteps) {
      fillOctagonY(grid, domeCx, yA, yB, domeCz, rad, slate);
      // 8 flush white-granite cupola corner ribs tracing the octagonal hips cleanly
      const rInt = Math.floor(rad);
      const rCorner = Math.max(1, Math.round(rad * 0.42));
      for (const sgn of [-1, 1] as const) {
        grid.fillBox(xMid + sgn * rInt, yA, dz - rCorner, xMid + sgn * rInt, yB, dz - rCorner, graniteCream);
        grid.fillBox(xMid + sgn * rInt, yA, dz + rCorner, xMid + sgn * rInt, yB, dz + rCorner, graniteCream);
        grid.fillBox(xMid - rCorner, yA, dz + sgn * rInt, xMid - rCorner, yB, dz + sgn * rInt, graniteCream);
        grid.fillBox(xMid + rCorner, yA, dz + sgn * rInt, xMid + rCorner, yB, dz + sgn * rInt, graniteCream);
      }
    }
    // 4 crisp cardinal oculus dormer windows glowing softly on the lower cupola slope
    for (const [ox, oz] of [
      [-7, 0],
      [7, 0],
      [0, -7],
      [0, 7],
    ] as const) {
      grid.fillBox(xMid + ox, cupolaY0 + 3, dz + oz, xMid + ox, cupolaY0 + 4, dz + oz, winWarm);
      grid.set(xMid + ox, cupolaY0 + 5, dz + oz, graniteCream);
    }

    // Octagonal Belvedere Lantern, Slate Cap & Golden Finial Spire reaching exact 45.90 m (topV = 57)
    fillOctagonY(grid, domeCx, 50, 50, domeCz, 3.0, graniteCream);
    fillOctagonY(grid, domeCx, 51, 52, domeCz, 2.3, winWarm);
    for (const [ox, oz] of [
      [-2, 0],
      [2, 0],
      [0, -2],
      [0, 2],
    ] as const) {
      grid.fillBox(xMid + ox, 51, dz + oz, xMid + ox, 52, dz + oz, graniteCream);
    }
    fillOctagonY(grid, domeCx, 53, 53, domeCz, 2.6, slateHi);
    fillOctagonY(grid, domeCx, 54, 54, domeCz, 1.6, slate);
    grid.fillBox(xMid, 55, dz, xMid, topV - 1, dz, gold);
    grid.set(xMid, topV, dz, goldGlow);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 10. Kamakura Daibutsu — Kotoku-in Great Buddha (13.4 m, voxelSize = 0.4 m)
// ---------------------------------------------------------------------------

export function buildKamakuraDaibutsuRaw(): RawVoxelMesh {
  const s = 0.4;
  const skirtV = 8; // -3.20 m subterranean foundation skirt
  const nx = 81;    // 32.4 m E-W courtyard
  const nz = 91;    // 36.4 m N-S sanctuary axis
  const topV = skirtV + Math.round(13.4 / s) - 1; // 34 * 0.4 = 13.60 m (+1.49%)
  const ny = topV + 2; // 43
  const icx = Math.floor(nx / 2); // 40
  const icz = Math.floor(nz / 2); // 45
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const flagLight = pal.add({ rgb: COL_EAST.flagstoneLight });
  const flagMid = pal.add({ rgb: COL_EAST.flagstoneMid });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const graniteDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const bronzeDark = pal.add({ rgb: COL_EAST.bronzeStatue });
  const bronzeHi = pal.add({ rgb: COL_EAST.bronzeHighlight });
  // Verdigris bronze patina (strictly g <= max(r,b)*1.4 so fxMode=5 never tints Buddha!)
  const patinaCrease = pal.add({ rgb: COL_EAST.daibutsuCrease });
  const patinaDark = pal.add({ rgb: COL_EAST.daibutsuDark });
  const patinaMid = pal.add({ rgb: COL_EAST.daibutsuMid });
  const patinaLight = pal.add({ rgb: COL_EAST.daibutsuLight });
  const urnaGold = pal.add({ rgb: COL_EAST.urnaPaleGold, emit: 0.95 });
  const lanternWarm = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.70 });
  const emberGlow = pal.add({ rgb: COL_EAST.lanternRed, emit: 1.50 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sugiDark = pal.add({ rgb: COL_EAST.sugiDark });
  const sugiMid = pal.add({ rgb: COL_EAST.sugiMid });
  const sugiLight = pal.add({ rgb: COL_EAST.sugiLight });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const groundY = skirtV; // 8
  const bx = icx; // 40 (Buddha center X)
  const bz = 34;  // Buddha center Z (faces south +Z across the courtyard!)
  const bcx = bx + 0.5;
  const bcz = bz + 0.5;

  // 1. Subterranean Skirt & Stepped Kotoku-in Granite Courtyard
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, flagMid);
  // Crisp light-granite central ceremonial stone pavement approaching from Chumon (+Z)
  grid.fillBox(bx - 5, groundY, 50, bx + 5, groundY, nz - 3, flagLight);
  grid.fillBox(bx - 21, groundY, 16, bx + 21, groundY, 52, flagLight);
  // Subtle raised inner granite terrace around the Daibutsu pedestal (+0.4 m)
  grid.fillBox(bx - 19, groundY + 1, bz - 16, bx + 19, groundY + 1, bz + 17, flagLight);
  grid.fillBox(bx - 19, groundY + 1, bz + 17, bx + 19, groundY + 1, bz + 17, graniteBase);
  grid.fillBox(bx - 7, groundY + 1, bz + 18, bx + 7, groundY + 1, bz + 19, flagLight);

  // 2. Layered Carved Granite Pedestal (+0.8..+2.8 m -> y = 10..14)
  grid.fillBox(bx - 14, groundY + 2, bz - 12, bx + 14, groundY + 3, bz + 12, graniteDark);
  grid.fillBox(bx - 13, groundY + 3, bz - 11, bx + 13, groundY + 3, bz + 11, graniteBase);
  grid.fillBox(bx - 12, groundY + 4, bz - 10, bx + 12, groundY + 5, bz + 10, graniteDark);
  // Carved recessed granite panels on pedestal faces
  grid.fillBox(bx - 9, groundY + 4, bz + 10, bx + 9, groundY + 4, bz + 10, graniteBase);
  grid.fillBox(bx - 9, groundY + 4, bz - 10, bx + 9, groundY + 4, bz - 10, graniteBase);
  // Projecting granite lotus plinth coping at y = 14 (+2.8 m)
  grid.fillBox(bx - 13, groundY + 6, bz - 11, bx + 13, groundY + 6, bz + 11, flagLight);

  // 3. Sculpted Bronze Lotus Petal Seat (Rendai, +2.8..+3.6 m -> y = 15..16)
  const lotusY0 = groundY + 7; // 15
  grid.fillCylinderY(bcx, lotusY0, lotusY0, bcz, 11.4, 9.4, bronzeDark);
  grid.fillCylinderY(bcx, lotusY0 + 1, lotusY0 + 1, bcz, 12.2, 10.0, patinaDark);
  // Rhythmic carved upturned lotus petals encircling the bronze seat rim
  for (let k = 0; k < 20; k++) {
    const ang = (k / 20) * TWO_PI;
    const px = Math.round(bcx + Math.cos(ang) * 11.8);
    const pz = Math.round(bcz + Math.sin(ang) * 9.6);
    grid.set(px, lotusY0 + 1, pz, k % 2 === 0 ? patinaLight : bronzeHi);
  }

  // 4. Unmistakable 13.35 m Verdigris-Patina Bronze Amida Buddha (y = 17..41, faces +Z)
  const seatY = lotusY0 + 2; // 17 (+3.6 m)

  // (a) Wide Cross-Legged Seated Knees (~9.6 m across = 24 voxels) & Cascading Kasaya Lap Hem
  grid.fillEllipsoid(bcx, seatY + 2.0, bcz + 0.5, 12.2, 3.3, 8.2, (x, y, z) => {
    const dx = Math.abs(x + 0.5 - bcx);
    if (y >= seatY + 4 && dx > 4.2) return patinaLight;
    if (z > bcz + 5.8 && y === seatY) return patinaCrease;
    return y >= seatY + 3 ? patinaMid : patinaDark;
  });
  // Sculpted left & right knee caps projecting cleanly forward
  for (const side of [-1, 1] as const) {
    grid.fillEllipsoid(bcx + side * 8.4, seatY + 2.6, bcz + 3.6, 4.1, 2.8, 4.8, (_x, y) =>
      y >= seatY + 4 ? patinaLight : patinaMid,
    );
  }
  // Draped kasaya robe hem cascading gently over the front lotus rim
  grid.fillBox(bx - 5, seatY - 1, bz + 8, bx + 5, seatY + 1, bz + 9, patinaMid);
  grid.fillBox(bx - 3, seatY - 1, bz + 9, bx + 3, seatY, bz + 9, patinaLight);
  grid.fillBox(bx - 6, seatY, bz + 8, bx - 6, seatY + 1, bz + 8, patinaCrease);
  grid.fillBox(bx + 6, seatY, bz + 8, bx + 6, seatY + 1, bz + 8, patinaCrease);

  // (b) Broad Contemplative Torso, Shoulders & Draped Kasaya Robe Folds (y = 20..32)
  grid.fillEllipsoid(bcx, seatY + 9.2, bcz - 0.6, 7.6, 7.6, 5.6, (x, y, z) => {
    const lx = x + 0.5 - bcx;
    const ly = y - (seatY + 3);
    // Diagonal kasaya robe folds sweeping down from left shoulder (-X) across chest toward right hip (+X)
    if (z >= bcz + 1.8) {
      // Calm exposed upper-center chest V-zone
      if (ly >= 8.2 && Math.abs(lx) < 2.8) return patinaLight;
      const foldWave = Math.sin((lx * 0.45 + ly * 0.65) * 1.45);
      if (foldWave > 0.55) return patinaLight;
      if (foldWave < -0.55) return patinaCrease;
    }
    return y >= seatY + 12 ? patinaLight : y >= seatY + 6 ? patinaMid : patinaDark;
  });
  // Broad monumental shoulders (y = 29..32)
  for (const side of [-1, 1] as const) {
    grid.fillEllipsoid(bcx + side * 6.2, seatY + 12.6, bcz - 0.2, 3.2, 2.8, 3.8, (_x, y) =>
      y >= seatY + 14 ? patinaLight : patinaMid,
    );
    // Upper hanging arms & draped sleeves leading down to elbows
    grid.fillCylinderY(bcx + side * 7.6, seatY + 5, seatY + 12, bcz + 0.2, 2.3, 2.7, patinaMid);
    grid.fillEllipsoid(bcx + side * 7.4, seatY + 5.2, bcz + 1.8, 2.5, 2.2, 3.2, patinaDark);
    // Forearms angling inward to the central meditation hands
    grid.fillLine(bcx + side * 7.4, seatY + 4.8, bcz + 2.8, bcx + side * 2.2, seatY + 4.4, bcz + 6.4, 1.7, patinaMid);
  }
  // Central Dhyana Meditation Mudra Hands (Amida Jo-in, folded in lap with touching thumbs!)
  grid.fillEllipsoid(bcx, seatY + 4.4, bcz + 6.5, 3.4, 1.8, 2.2, patinaLight);
  grid.fillBox(bx - 1, seatY + 5, bz + 7, bx + 1, seatY + 5, bz + 7, patinaLight); // touching thumb arch
  grid.set(bx, seatY + 4, bz + 8, patinaCrease); // inner hand hollow shadow
  // Authentic Kotoku-in twin bronze back ventilation windows on the rear shoulders (-Z)
  grid.fillBox(bx - 4, seatY + 9, bz - 6, bx - 2, seatY + 11, bz - 5, patinaCrease);
  grid.fillBox(bx + 2, seatY + 9, bz - 6, bx + 4, seatY + 11, bz - 5, patinaCrease);

  // (c) Columnar Neck, Serene Forward-Tilted Head, Elongated Ears & Urna (y = 32..39)
  const neckY = seatY + 15; // 32
  grid.fillCylinderY(bcx, neckY, neckY + 1, bcz + 0.4, 2.7, 2.6, patinaDark);
  // Serene face & cranium tilted gently forward (+Z)
  const headCy = seatY + 19.2; // 36.2
  const headCz = bcz + 1.2;
  grid.fillEllipsoid(bcx, headCy, headCz, 3.5, 3.5, 3.8, (_x, y, z) => {
    if (z >= headCz + 2.2 && y <= headCy + 1.2) return patinaLight;
    return y >= headCy + 1.5 ? patinaMid : patinaDark;
  });
  // Sculpted brow ridge, half-closed meditative eyes, calm nose & chin on +Z face
  const faceZ = Math.round(headCz + 3.4); // bz + 5
  grid.fillBox(bx - 2, neckY + 5, faceZ, bx + 2, neckY + 5, faceZ, patinaLight);   // brow ridge
  grid.fillBox(bx - 2, neckY + 4, faceZ, bx - 1, neckY + 4, faceZ, patinaCrease);  // right meditative eye
  grid.fillBox(bx + 1, neckY + 4, faceZ, bx + 2, neckY + 4, faceZ, patinaCrease);  // left meditative eye
  grid.fillBox(bx, neckY + 3, faceZ + 1, bx, neckY + 4, faceZ + 1, patinaLight);   // nose bridge
  grid.fillBox(bx - 1, neckY + 2, faceZ, bx + 1, neckY + 2, faceZ, patinaCrease);  // calm mouth line
  grid.fillBox(bx - 1, neckY + 1, faceZ, bx + 1, neckY + 1, faceZ, patinaMid);     // serene chin
  // Luminous pale-gold Urna dot (白毫) centered on the forehead
  grid.set(bx, neckY + 5, faceZ + 1, urnaGold);
  // Iconic elongated hanging Buddha earlobes flanking the head
  for (const side of [-1, 1] as const) {
    grid.fillBox(bx + side * 4, neckY + 2, bz + 1, bx + side * 4, neckY + 5, bz + 2, patinaMid);
    grid.set(bx + side * 4, neckY + 1, bz + 1, patinaLight);
  }

  // (d) Snail-Curl Hairdome (Rahotsu) & Rounded Ushnisha peaking at exact topV = 41 (13.60 m!)
  grid.fillEllipsoid(bcx, headCy + 1.7, headCz - 0.3, 3.8, 2.4, 4.0, (x, y, z) => {
    if (y < neckY + 6 && z > headCz + 1.2) return 0; // preserve clear forehead on +Z
    return (x + y + z) % 2 === 0 ? patinaDark : patinaCrease;
  });
  // Rounded Ushnisha cranial dome reaching topV = 41
  grid.fillEllipsoid(bcx, topV - 0.7, headCz - 0.4, 2.2, 1.5, 2.2, patinaDark);
  grid.fillBox(bx - 1, topV, bz + 1, bx + 1, topV, bz + 1, patinaMid);

  // 5. Courtyard Furniture — Bronze Incense Burner (Jokoro), Stone Lanterns (Toro), Boundary Wall & Chumon Gate
  // Centered Bronze Incense Burner (Jokoro) at (bx, z = 63)
  const jz = 63;
  grid.fillBox(bx - 3, groundY + 1, jz - 3, bx + 3, groundY + 1, jz + 3, graniteDark);
  grid.fillBox(bx - 2, groundY + 2, jz - 2, bx + 2, groundY + 4, jz + 2, bronzeDark);
  grid.fillBox(bx - 3, groundY + 3, jz, bx + 3, groundY + 4, jz, bronzeHi); // side cauldron handles
  grid.fillBox(bx - 1, groundY + 4, jz - 1, bx + 1, groundY + 4, jz + 1, emberGlow);

  // Twin Pairs of Carved Stone Lanterns (Toro) flanking the courtyard & pedestal stairs
  const buildStoneLantern = (lx: number, lz: number) => {
    grid.fillBox(lx - 1, groundY + 1, lz - 1, lx + 1, groundY + 1, lz + 1, graniteDark);
    grid.fillBox(lx, groundY + 2, lz, lx, groundY + 5, lz, graniteBase);
    grid.set(lx, groundY + 6, lz, lanternWarm);
    grid.fillBox(lx - 1, groundY + 7, lz - 1, lx + 1, groundY + 7, lz + 1, graniteDark);
    grid.set(lx, groundY + 8, lz, graniteBase);
  };
  for (const [lx, lz] of [
    [bx - 13, 56],
    [bx + 13, 56],
    [bx - 11, 69],
    [bx + 11, 69],
  ] as const) {
    buildStoneLantern(lx, lz);
  }

  // Flanking Low Tiled Temple Boundary Walls along -X (x = 9), +X (x = 71), and -Z (z = 11)
  const wY0 = groundY + 1;
  const wTop = groundY + 6;
  // West & East walls
  for (const wx of [9, nx - 10]) {
    grid.fillBox(wx, wY0, 11, wx, wY0 + 1, 79, graniteDark);
    grid.fillBox(wx, wY0 + 2, 11, wx, wTop - 1, 79, plaster);
    for (let z = 11; z <= 79; z += 8) grid.fillBox(wx, wY0 + 2, z, wx, wTop - 1, z, woodAged);
    grid.fillBox(wx - 1, wTop, 10, wx + 1, wTop, 80, roofTile);
    grid.fillBox(wx, wTop + 1, 10, wx, wTop + 1, 80, roofRidge);
  }
  // North rear wall behind Buddha
  grid.fillBox(9, wY0, 11, nx - 10, wY0 + 1, 11, graniteDark);
  grid.fillBox(9, wY0 + 2, 11, nx - 10, wTop - 1, 11, plaster);
  grid.fillBox(8, wTop, 10, nx - 9, wTop, 12, roofTile);
  grid.fillBox(8, wTop + 1, 11, nx - 9, wTop + 1, 11, roofRidge);

  // Small Vermilion/Timber Chumon Inner Entrance Gate framing the southern foreground (z = 82)
  const gz = 82;
  // Flanking short wall wings linking to Chumon
  grid.fillBox(9, wY0, gz, bx - 12, wTop - 1, gz, plaster);
  grid.fillBox(bx + 12, wY0, gz, nx - 10, wTop - 1, gz, plaster);
  grid.fillBox(9, wTop, gz - 1, bx - 12, wTop, gz + 1, roofTile);
  grid.fillBox(bx + 12, wTop, gz - 1, nx - 10, wTop, gz + 1, roofTile);
  // Gate pillars & timber/vermilion lintel (open central walkway)
  for (const gx of [bx - 11, bx - 6, bx + 6, bx + 11]) {
    for (const dgz of [-2, 2]) {
      grid.fillBox(gx, wY0, gz + dgz, gx, wY0 + 7, gz + dgz, Math.abs(gx - bx) === 6 ? vermilion : woodAged);
    }
  }
  grid.fillBox(bx - 11, wY0 + 6, gz - 2, bx + 11, wY0 + 7, gz + 2, woodDark);
  grid.fillBox(bx - 11, wY0 + 7, gz - 2, bx + 11, wY0 + 7, gz + 2, vermilion);
  fillSteppedJapaneseRoof(grid, bcx, gz + 0.5, wY0 + 8, 14, 5, 4, roofTile, roofRidge, {
    ridgeLenRatio: 0.5,
    cornerFlare: 1,
  });

  // 6. Kotoku-in Hillside Evergreen Cedars & Seasonal Sakura/Maple Trees (-Z, -X, +X edges)
  const plantHillCedar = (tx: number, tz: number, h: number) => {
    grid.fillBox(tx, groundY + 1, tz, tx, groundY + h, tz, bark);
    grid.fillBox(tx - 3, groundY + h - 5, tz - 3, tx + 3, groundY + h - 2, tz + 3, sugiDark);
    grid.fillBox(tx - 2, groundY + h - 1, tz - 2, tx + 2, groundY + h + 2, tz + 2, sugiMid);
    grid.fillBox(tx - 1, groundY + h + 3, tz - 1, tx + 1, groundY + h + 4, tz + 1, sugiLight);
  };
  const plantCourtyardSeasonal = (tx: number, tz: number, trunkH: number) => {
    grid.fillBox(tx, groundY + 1, tz, tx, groundY + trunkH, tz, bark);
    grid.fillBox(tx - 4, groundY + trunkH + 1, tz - 4, tx + 4, groundY + trunkH + 3, tz + 4, leafDark);
    grid.fillBox(tx - 3, groundY + trunkH + 4, tz - 3, tx + 3, groundY + trunkH + 5, tz + 3, leafMid);
    grid.fillBox(tx - 2, groundY + trunkH + 6, tz - 2, tx + 2, groundY + trunkH + 6, tz + 2, leafLight);
  };
  for (const [cxT, czT, ch] of [
    [14, 5, 13],
    [28, 5, 15],
    [52, 5, 15],
    [66, 5, 13],
    [4, 24, 12],
    [76, 24, 12],
  ] as const) {
    plantHillCedar(cxT, czT, ch);
  }
  for (const [sxT, szT, th] of [
    [16, 17, 6],
    [64, 17, 6],
    [4, 46, 5],
    [76, 46, 5],
    [4, 68, 5],
    [76, 68, 5],
    [40, 5, 7],
  ] as const) {
    plantCourtyardSeasonal(sxT, szT, th);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 11. Nikko Toshogu — Yomeimon Gate, Kairo Cloisters & 5-Story Pagoda (36 m, voxelSize = 0.6 m)
// ---------------------------------------------------------------------------

export function buildNikkoToshoguRaw(): RawVoxelMesh {
  const s = 0.6;
  const skirtV = 6; // -3.60 m subterranean foundation skirt
  const nx = 109;   // 65.4 m E-W sanctuary ensemble
  const nz = 115;   // 69.0 m N-S pilgrimage axis
  const topV = skirtV + Math.round(36 / s) - 1; // 60 * 0.6 = 36.00 m (exact!)
  const ny = topV + 2; // 67
  const icx = Math.floor(nx / 2); // 54
  const icz = Math.floor(nz / 2); // 57
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const flagLight = pal.add({ rgb: COL_EAST.flagstoneLight });
  const flagMid = pal.add({ rgb: COL_EAST.flagstoneMid });
  const ishigakiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const ishigakiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const mossStone = pal.add({ rgb: COL_EAST.mossStone });
  const graniteTorii = pal.add({ rgb: COL_EAST.graniteCream });
  const whiteLacquer = pal.add({ rgb: COL_EAST.sailWhite });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const copperBlack = pal.add({ rgb: COL_EAST.copperBlack });
  const copperRidge = pal.add({ rgb: COL_EAST.titaniumRidge });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldAccent = pal.add({ rgb: COL_EAST.goldGlow, emit: 1.45 });
  const lanternWarm = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.70 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sugiDark = pal.add({ rgb: COL_EAST.sugiDark });
  const sugiMid = pal.add({ rgb: COL_EAST.sugiMid });
  const sugiLight = pal.add({ rgb: COL_EAST.sugiLight });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const groundY = skirtV; // 6
  const terraceY = groundY + 5; // 11 (+3.0 m elevated sanctuary terrace)
  const axisX = icx + 8; // 62 (shifts Yomeimon slightly east so 5-Story Pagoda towers cleanly behind/left at -X,-Z!)

  // 1. Subterranean Foundation Skirt, Mossy Granite Sanctuary Terrace & Central Staircase
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, groundY, 1, nx - 2, groundY, nz - 2, flagMid);
  // Subtle mossy granite borders flanking the southern approach forecourt
  grid.fillBox(2, groundY, 70, axisX - 13, groundY, nz - 3, mossStone);
  grid.fillBox(axisX + 13, groundY, 70, nx - 3, groundY, nz - 3, mossStone);
  // Crisp pale granite sando pilgrimage carpet leading straight up from Torii (+Z)
  grid.fillBox(axisX - 6, groundY, 69, axisX + 6, groundY, nz - 3, flagLight);

  // Elevated Upper Sanctuary Terrace (z = 2..63, y = 7..11) with battered ishigaki retaining wall
  grid.fillBox(2, groundY + 1, 2, nx - 3, terraceY, 62, ishigakiMid);
  grid.fillBox(3, terraceY, 3, nx - 4, terraceY, 61, flagLight);
  // Battered granite retaining wall face & stone parapet along z = 62..64
  grid.fillBox(2, groundY + 1, 63, nx - 3, terraceY - 2, 63, ishigakiDark);
  grid.fillBox(2, groundY + 1, 64, nx - 3, groundY + 2, 64, ishigakiDark);
  grid.fillBox(2, terraceY + 1, 62, axisX - 8, terraceY + 1, 62, ishigakiDark);
  grid.fillBox(axisX + 8, terraceY + 1, 62, nx - 3, terraceY + 1, 62, ishigakiDark);

  // Grand Central Stone Pilgrimage Staircase rising from z = 71 (groundY) to z = 63 (terraceY)
  for (let step = 0; step < 5; step++) {
    const sy = groundY + 1 + step;
    const sz = 71 - step * 2;
    grid.fillBox(axisX - 6, groundY + 1, sz - 1, axisX + 6, sy, sz, flagLight);
    grid.fillBox(axisX - 7, sy, sz - 1, axisX - 7, sy + 1, sz, ishigakiDark);
    grid.fillBox(axisX + 7, sy, sz - 1, axisX + 7, sy + 1, sz, ishigakiDark);
  }
  grid.fillBox(axisX - 6, terraceY, 48, axisX + 6, terraceY, 62, graniteTorii);

  // Twin Rows of Warm Glowing Carved Stone Lanterns (Ishidoro) lining the pilgrimage approach
  const buildIshidoro = (lx: number, baseY: number, lz: number) => {
    grid.fillBox(lx - 1, baseY + 1, lz - 1, lx + 1, baseY + 1, lz + 1, ishigakiDark);
    grid.fillBox(lx, baseY + 2, lz, lx, baseY + 4, lz, ishigakiMid);
    grid.set(lx, baseY + 5, lz, lanternWarm);
    grid.fillBox(lx - 1, baseY + 6, lz - 1, lx + 1, baseY + 6, lz + 1, ishigakiDark);
  };
  for (const lz of [75, 84, 93, 108]) {
    buildIshidoro(axisX - 10, groundY, lz);
    buildIshidoro(axisX + 10, groundY, lz);
  }
  buildIshidoro(axisX - 10, terraceY, 56);
  buildIshidoro(axisX + 10, terraceY, 56);

  // 2. Tall Pale Granite Myojin Torii at the Bottom of the Approach (z = 101, centered on axisX)
  const tz = 101;
  for (const side of [-1, 1] as const) {
    const tx = axisX + side * 8;
    grid.fillBox(tx - 1, groundY + 1, tz - 1, tx + 1, groundY + 2, tz + 1, ishigakiDark);
    grid.fillBox(tx, groundY + 3, tz, tx, groundY + 15, tz, graniteTorii);
  }
  // Lower tie-beam (nuki) + central golden shrine tablet + curved upturned upper kasagi lintel
  grid.fillBox(axisX - 11, groundY + 12, tz, axisX + 11, groundY + 12, tz, graniteTorii);
  grid.fillBox(axisX - 1, groundY + 13, tz, axisX + 1, groundY + 14, tz, woodDark);
  grid.set(axisX, groundY + 13, tz + 1, goldAccent);
  grid.fillBox(axisX - 12, groundY + 15, tz - 1, axisX + 12, groundY + 15, tz + 1, graniteTorii);
  grid.fillBox(axisX - 13, groundY + 16, tz - 1, axisX + 13, groundY + 16, tz + 1, copperBlack);
  grid.fillBox(axisX - 13, groundY + 17, tz, axisX - 12, groundY + 17, tz, copperRidge);
  grid.fillBox(axisX + 12, groundY + 17, tz, axisX + 13, groundY + 17, tz, copperRidge);

  // 3. Yomeimon Gate (陽明門) — Dazzling White-and-Gold Two-Story Sanctuary Gate (centered at axisX, z = 41)
  const yz = 41;
  const yHalfW = 11; // 13.8 m wide gate body
  const yHalfD = 5;  // 6.6 m deep
  const yBase = terraceY + 1; // 12

  // Stone base plinths flanking open central walkthrough archway (x = axisX - 3 .. axisX + 3)
  grid.fillBox(axisX - yHalfW, yBase, yz - yHalfD, axisX - 4, yBase, yz + yHalfD, ishigakiDark);
  grid.fillBox(axisX + 4, yBase, yz - yHalfD, axisX + yHalfW, yBase, yz + yHalfD, ishigakiDark);

  // Lower Story (y = 13..18): Pure White-Lacquered Columns & Rich Gold-Leaf Carved Friezes
  const yL1Top = yBase + 6; // 18
  for (const [wx0, wx1] of [
    [axisX - yHalfW + 1, axisX - 4],
    [axisX + 4, axisX + yHalfW - 1],
  ] as const) {
    grid.fillBox(wx0, yBase + 1, yz - yHalfD + 1, wx1, yL1Top, yz + yHalfD - 1, whiteLacquer);
    // Recessed dark-lacquered guardian niche with subtle warm gold highlight facing +Z
    const nxMid = Math.round((wx0 + wx1) * 0.5);
    grid.fillBox(nxMid - 1, yBase + 2, yz + yHalfD - 1, nxMid + 1, yL1Top - 2, yz + yHalfD - 1, woodDark);
    grid.set(nxMid, yBase + 3, yz + yHalfD - 1, goldAccent);
  }
  // 12 Iconic Pure-White Carved Columns + Open Central Archway Header
  for (const px of [axisX - yHalfW + 1, axisX - 4, axisX + 4, axisX + yHalfW - 1]) {
    for (const pz of [yz - yHalfD + 1, yz + yHalfD - 1]) {
      grid.fillBox(px, yBase + 1, pz, px, yL1Top + 1, pz, whiteLacquer);
    }
  }
  grid.fillBox(axisX - yHalfW, yL1Top - 1, yz - yHalfD + 1, axisX + yHalfW, yL1Top, yz + yHalfD - 1, gold);
  // Luminous gold-leaf carved bracket band (tokyō) encircling the entire lower eave!
  grid.fillBox(axisX - yHalfW - 1, yL1Top + 1, yz - yHalfD, axisX + yHalfW + 1, yL1Top + 1, yz + yHalfD, gold);
  for (let x = axisX - yHalfW; x <= axisX + yHalfW; x += 4) {
    grid.set(x, yL1Top + 1, yz + yHalfD, goldAccent);
    grid.set(x, yL1Top + 1, yz - yHalfD, goldAccent);
  }

  // Lower Tier Curved Charcoal-Black Copper-Tile Roof + Front/Back White-and-Gold Karahafu Gable Crest
  const yR1Base = yL1Top + 2; // 20
  fillSteppedJapaneseRoof(grid, axisX + 0.5, yz + 0.5, yR1Base, yHalfW + 3, yHalfD + 3, 3, copperBlack, copperRidge, {
    skipRidge: true,
    cornerFlare: 1,
    shrinkEnd: 0.28,
  });
  // Iconic curved Karahafu gable crest projecting over the central +Z and -Z gateway
  for (const side of [-1, 1] as const) {
    const kz = yz + side * (yHalfD + 3);
    grid.fillBox(axisX - 3, yR1Base, kz, axisX + 3, yR1Base + 1, kz, gold);
    grid.fillBox(axisX - 2, yR1Base + 1, kz, axisX + 2, yR1Base + 2, kz, whiteLacquer);
    grid.fillBox(axisX - 3, yR1Base + 2, kz, axisX + 3, yR1Base + 2, kz, copperRidge);
    grid.set(axisX, yR1Base + 1, kz + side, goldAccent);
  }

  // Upper Story Balcony (y = 23..27): Vermilion Balustrade + White-and-Gold Carved Upper Pavilion
  const yL2Base = yR1Base + 3; // 23
  const yL2Top = yL2Base + 4;  // 27
  // Vermilion lacquered balcony balustrade wrapping all 4 sides
  grid.fillBox(axisX - yHalfW + 1, yL2Base, yz - yHalfD + 1, axisX + yHalfW - 1, yL2Base + 1, yz + yHalfD - 1, vermilion);
  grid.fillBox(axisX - yHalfW + 2, yL2Base + 1, yz - yHalfD + 2, axisX + yHalfW - 2, yL2Base + 1, yz + yHalfD - 2, whiteLacquer);
  // Upper white-and-gold shrine core + gleaming imperial tablet ("東照大権現")
  grid.fillBox(axisX - yHalfW + 2, yL2Base + 1, yz - yHalfD + 2, axisX + yHalfW - 2, yL2Top, yz + yHalfD - 2, whiteLacquer);
  grid.fillBox(axisX - yHalfW + 1, yL2Top, yz - yHalfD + 1, axisX + yHalfW - 1, yL2Top, yz + yHalfD - 1, gold);
  grid.fillBox(axisX - 2, yL2Base + 2, yz + yHalfD - 1, axisX + 2, yL2Top - 1, yz + yHalfD - 1, woodDark);
  grid.fillBox(axisX - 1, yL2Base + 3, yz + yHalfD - 1, axisX + 1, yL2Top - 1, yz + yHalfD - 1, goldAccent);

  // Dramatic Upper Double-Tiered Curved Copper-Tile Irimoya Roof with Golden Ridge Finials (y = 28..34)
  fillSteppedJapaneseRoof(grid, axisX + 0.5, yz + 0.5, yL2Top + 1, yHalfW + 4, yHalfD + 4, 6, copperBlack, copperRidge, {
    ridgeLenRatio: 0.52,
    cornerFlare: 1,
  });
  // Gleaming golden roof ridge beam & twin upturned golden dragon/ridge finials
  grid.fillBox(axisX - 7, yL2Top + 7, yz, axisX + 7, yL2Top + 7, yz, gold);
  grid.set(axisX - 7, yL2Top + 8, yz, goldAccent);
  grid.set(axisX + 7, yL2Top + 8, yz, goldAccent);

  // 4. Flanking Vermilion Kairo Cloister Wings extending Left & Right from Yomeimon
  const buildKairoSegment = (x0: number, x1: number, z0: number, z1: number, alongX: boolean) => {
    grid.fillBox(x0, yBase, z0, x1, yBase, z1, ishigakiDark);
    grid.fillBox(x0, yBase + 1, z0, x1, yBase + 6, z1, vermilion);
    // White-and-gold carved wall frieze running cleanly along the upper cloister wall
    grid.fillBox(x0, yBase + 4, z0, x1, yBase + 4, z1, whiteLacquer);
    grid.fillBox(x0, yBase + 5, z0, x1, yBase + 5, z1, gold);
    if (alongX) {
      for (let x = x0 + 2; x <= x1 - 2; x += 4) {
        grid.fillBox(x, yBase + 1, z1, x, yBase + 3, z1, woodDark);
        grid.fillBox(x, yBase + 1, z0, x, yBase + 3, z0, woodDark);
      }
      grid.fillBox(x0 - 1, yBase + 7, z0 - 2, x1 + 1, yBase + 7, z1 + 2, copperBlack);
      grid.fillBox(x0, yBase + 8, z0 - 1, x1, yBase + 8, z1 + 1, copperBlack);
      grid.fillBox(x0, yBase + 9, Math.round((z0 + z1) * 0.5), x1, yBase + 9, Math.round((z0 + z1) * 0.5), copperRidge);
    } else {
      for (let z = z0 + 2; z <= z1 - 2; z += 4) {
        grid.fillBox(x0, yBase + 1, z, x0, yBase + 3, z, woodDark);
      }
      grid.fillBox(x0 - 2, yBase + 7, z0 - 1, x1 + 2, yBase + 7, z1 + 1, copperBlack);
      grid.fillBox(x0 - 1, yBase + 8, z0, x1 + 1, yBase + 8, z1, copperBlack);
      grid.fillBox(Math.round((x0 + x1) * 0.5), yBase + 9, z0, Math.round((x0 + x1) * 0.5), yBase + 9, z1, copperRidge);
    }
  };
  // Left Kairo wing (extending west toward pagoda precinct) & Right Kairo wing + East return gallery
  buildKairoSegment(39, axisX - yHalfW - 1, yz - 3, yz + 3, true);
  buildKairoSegment(axisX + yHalfW + 1, nx - 12, yz - 3, yz + 3, true);
  buildKairoSegment(nx - 17, nx - 12, 16, yz - 4, false);

  // Inner Sanctuary Haiden Roof Peek behind Yomeimon (-Z) for rich multi-layered depth
  const hz = 18;
  grid.fillBox(axisX - 15, yBase, hz - 7, axisX + 15, yBase + 7, hz + 7, vermilion);
  grid.fillBox(axisX - 15, yBase + 6, hz - 7, axisX + 15, yBase + 6, hz + 7, gold);
  grid.fillBox(axisX - 4, yBase + 1, hz + 7, axisX + 4, yBase + 5, hz + 7, goldAccent);
  fillSteppedJapaneseRoof(grid, axisX + 0.5, hz + 0.5, yBase + 8, 19, 11, 7, copperBlack, copperRidge, {
    ridgeLenRatio: 0.5,
    cornerFlare: 1,
  });

  // 5. Towering Five-Story Vermilion Pagoda (五重塔) offset behind/left (-X, -Z), reaching exact 36.00 m (topV = 65!)
  const px = 22;
  const pz = 27;
  // Carved granite podium on the upper terrace
  grid.fillBox(px - 9, yBase, pz - 9, px + 9, yBase + 2, pz + 9, ishigakiDark);
  grid.fillBox(px - 8, yBase + 2, pz - 8, px + 8, yBase + 2, pz + 8, flagLight);

  const pagodaTiers = [
    { y0: yBase + 3, h: 6, w: 6, eave: 11.2, layers: 3 },
    { y0: yBase + 11, h: 5, w: 5, eave: 10.2, layers: 3 },
    { y0: yBase + 18, h: 5, w: 5, eave: 9.2, layers: 3 },
    { y0: yBase + 25, h: 5, w: 4, eave: 8.2, layers: 3 },
    { y0: yBase + 32, h: 5, w: 4, eave: 7.4, layers: 5 },
  ] as const;

  for (let i = 0; i < pagodaTiers.length; i++) {
    const t = pagodaTiers[i];
    const vy0 = t.y0;
    const vy1 = t.y0 + t.h;
    const w = t.w;
    // Vivid vermilion pagoda core with gilded bracket frieze & corner columns
    grid.fillBox(px - w, vy0, pz - w, px + w, vy1, pz + w, vermilion);
    grid.fillBox(px - w, vy1 - 1, pz - w, px + w, vy1 - 1, pz + w, gold);
    // Warm shrine doors & white/gold accents on all 4 faces
    const doorMat = i === 0 || i === 2 || i === 4 ? goldAccent : woodDark;
    grid.fillBox(px - 1, vy0 + 1, pz + w, px + 1, vy1 - 2, pz + w, doorMat);
    grid.fillBox(px - 1, vy0 + 1, pz - w, px + 1, vy1 - 2, pz - w, doorMat);
    grid.fillBox(px + w, vy0 + 1, pz - 1, px + w, vy1 - 2, pz + 1, doorMat);
    grid.fillBox(px - w, vy0 + 1, pz - 1, px - w, vy1 - 2, pz + 1, doorMat);

    const isTop = i === pagodaTiers.length - 1;
    fillSteppedJapaneseRoof(grid, px + 0.5, pz + 0.5, vy1, t.eave, t.eave, t.layers, copperBlack, copperRidge, {
      skipRidge: !isTop,
      ridgeLenRatio: 0.14,
      cornerFlare: 1,
      shrinkEnd: isTop ? 0.85 : 0.36,
    });
    // Tiny golden corner wind bells under eaves
    const edge = Math.round(t.eave);
    for (const sx of [-edge, edge]) {
      for (const sz of [-edge, edge]) {
        grid.set(px + sx, vy1 - 1, pz + sz, gold);
      }
    }
  }

  // Gleaming Gold Sorin Spire rising from pagoda roof peak (y = 54) to exact 36.00 m (topV = 65!)
  const sorinY0 = yBase + 42; // 54
  grid.fillBox(px - 2, sorinY0, pz - 2, px + 2, sorinY0 + 1, pz + 2, gold);
  grid.fillBox(px, sorinY0 + 2, pz, px, topV, pz, gold);
  for (let r = 0; r < 4; r++) {
    const ry = sorinY0 + 3 + r * 2;
    grid.fillBox(px - 1, ry, pz - 1, px + 1, ry, pz + 1, r % 2 === 0 ? goldAccent : gold);
  }
  grid.set(px, topV - 1, pz, goldAccent);
  grid.set(px, topV, pz, goldAccent);

  // 6. Giant Ancient Nikko Sugi Cedars (evergreen-safe!) + Seasonal Maple/Sakura Trees (fxMode = 5)
  const plantAncientSugi = (tx: number, baseY: number, tz: number, trunkH: number) => {
    // Stout 2x2 ancient Nikko cedar trunk with tall tiered evergreen crown
    grid.fillBox(tx, baseY + 1, tz, tx + 1, baseY + trunkH, tz + 1, bark);
    const cy = baseY + trunkH;
    grid.fillBox(tx - 4, cy - 5, tz - 4, tx + 5, cy - 1, tz + 5, sugiDark);
    grid.fillBox(tx - 3, cy, tz - 3, tx + 4, cy + 4, tz + 4, sugiMid);
    grid.fillBox(tx - 2, cy + 5, tz - 2, tx + 3, cy + 8, tz + 3, sugiLight);
    grid.fillBox(tx, cy + 9, tz, tx + 1, cy + 10, tz + 1, sugiLight);
  };
  const plantNikkoSeasonal = (tx: number, baseY: number, tz: number, trunkH: number) => {
    grid.fillBox(tx, baseY + 1, tz, tx, baseY + trunkH, tz, bark);
    grid.fillBox(tx - 4, baseY + trunkH + 1, tz - 4, tx + 4, baseY + trunkH + 3, tz + 4, leafDark);
    grid.fillBox(tx - 3, baseY + trunkH + 4, tz - 3, tx + 3, baseY + trunkH + 5, tz + 3, leafMid);
    grid.fillBox(tx - 2, baseY + trunkH + 6, tz - 2, tx + 2, baseY + trunkH + 6, tz + 2, leafLight);
  };
  // Giant ancient Nikko Sugi framing the sacred mountain forest backdrop
  for (const [sxT, syBase, szT, th] of [
    [9, terraceY, 9, 17],
    [37, terraceY, 8, 19],
    [88, terraceY, 9, 18],
    [98, terraceY, 24, 16],
    [10, groundY, 82, 18],
    [12, groundY, 102, 16],
    [94, groundY, 84, 17],
    [96, groundY, 103, 15],
  ] as const) {
    plantAncientSugi(sxT, syBase, szT, th);
  }
  // Vibrant seasonal maple & sakura accents (bloom pink in spring, scarlet in autumn via fxMode = 5)
  for (const [mx, myBase, mz, th] of [
    [25, groundY, 76, 6],
    [35, groundY, 94, 5],
    [84, groundY, 75, 6],
    [82, groundY, 96, 5],
    [12, terraceY, 52, 6],
    [97, terraceY, 52, 6],
  ] as const) {
    plantNikkoSeasonal(mx, myBase, mz, th);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 12. Otaru Canal — Stone Warehouses, Gas-Lit Promenade & Asakusabashi (14 m, voxelSize = 0.75 m)
// ---------------------------------------------------------------------------

export function buildOtaruCanalRaw(): RawVoxelMesh {
  const s = 0.75;
  const skirtV = 5; // -3.75 m foundation skirt
  const nx = 81;    // 60.75 m wide E-W (West warehouses, central canal, East gas-lit promenade)
  const nz = 135;   // 101.25 m long N-S canal vista
  const topV = skirtV + Math.round(14 / s) - 1; // 19 * 0.75 = 14.25 m (+1.79%)
  const ny = topV + 2; // 25
  const icx = Math.floor(nx / 2); // 40
  const icz = Math.floor(nz / 2); // 67
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const graniteBase = pal.add({ rgb: COL_EAST.granitePlinth });
  const graniteCream = pal.add({ rgb: COL_EAST.graniteCream });
  const ishigakiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const ishigakiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const cobbleLight = pal.add({ rgb: VOXEL_PALETTE.cobble[0] });
  const cobbleMid = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const tuffCream = pal.add({ rgb: COL_EAST.tuffCream });
  const sandstone = pal.add({ rgb: COL_EAST.sandstoneWarm });
  const brickCharcoal = pal.add({ rgb: COL_EAST.brickCharcoal });
  const brickRed = pal.add({ rgb: COL_EAST.brickRed });
  const slate = pal.add({ rgb: VOXEL_PALETTE.slateRoof });
  const slateHi = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const terracotta = pal.add({ rgb: COL_EAST.terracottaRoof });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const snowFrost = pal.add({ rgb: COL_EAST.sailWhite });
  const canalDeep = pal.add({ rgb: COL_EAST.canalDeep });
  const canalEdge = pal.add({ rgb: COL_EAST.canalEdge });
  const glass = pal.add({ rgb: COL_EAST.curtainGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const gasGlow = pal.add({ rgb: COL_EAST.gasAmber, emit: 2.0 });

  const waterY = skirtV;      // 5 (recessed mirror canal surface)
  const quayY = skirtV + 2;   // 7 (+1.5 m stone quay deck above canal water)

  /** Gentle historic Otaru canal curve shift (+X toward far -Z end). */
  const canalShiftX = (z: number): number => {
    if (z >= 36) return 0;
    const t = (36 - z) / 36;
    return Math.round(t * t * 4);
  };

  // 1. Subterranean Foundation Skirt, Recessed Mirror Canal & Cut-Stone Quay Walls
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  // Fill full canal water bed at waterY first, then raise solid stone banks on West (-X) and East (+X)
  grid.fillBox(1, waterY, 1, nx - 2, waterY, nz - 2, canalDeep);

  for (let z = 1; z <= nz - 2; z++) {
    const sh = canalShiftX(z);
    const wEdge = 25 + sh; // West quay edge
    const eEdge = 54 + sh; // East quay edge
    // Subtle lighter water edge along stone quays
    grid.set(wEdge + 1, waterY, z, canalEdge);
    grid.set(eEdge - 1, waterY, z, canalEdge);
    // West bank stone quay & warehouse ground
    grid.fillBox(1, waterY, z, wEdge, quayY, z, ishigakiMid);
    grid.fillBox(wEdge, waterY + 1, z, wEdge, quayY, z, graniteBase);
    grid.fillBox(1, quayY, z, wEdge - 1, quayY, z, cobbleMid);
    // East bank cobblestone promenade & quay wall
    grid.fillBox(eEdge, waterY, z, nx - 2, quayY, z, ishigakiMid);
    grid.fillBox(eEdge, waterY + 1, z, eEdge, quayY, z, graniteBase);
    grid.fillBox(eEdge + 1, quayY, z, nx - 2, quayY, z, z % 6 < 3 ? cobbleLight : cobbleMid);
    // Crisp stone quay coping stripe along east promenade
    grid.set(eEdge + 1, quayY, z, graniteCream);
  }

  // 2. West Bank (-X): Continuous Picturesque Row of 6 Historic Otaru Stone-Masonry Warehouses
  interface WarehouseSpec {
    z0: number;
    z1: number;
    depth: number;
    wallH: number;
    roofH: number;
    wallMat: number;
    trimMat: number;
    roofMat: number;
    roofRidgeMat: number;
    withDormer: boolean;
    withTimberFrame?: boolean;
    steppedGable?: boolean;
  }
  const warehouses: readonly WarehouseSpec[] = [
    { z0: 4, z1: 22, depth: 18, wallH: 9, roofH: 5, wallMat: tuffCream, trimMat: graniteBase, roofMat: slate, roofRidgeMat: slateHi, withDormer: true },
    { z0: 23, z1: 42, depth: 19, wallH: 9, roofH: 5, wallMat: sandstone, trimMat: graniteCream, roofMat: terracotta, roofRidgeMat: brickRed, withDormer: true },
    { z0: 43, z1: 62, depth: 18, wallH: 10, roofH: 5, wallMat: brickCharcoal, trimMat: woodAged, roofMat: slate, roofRidgeMat: slateHi, withDormer: true, withTimberFrame: true },
    { z0: 63, z1: 83, depth: 20, wallH: 10, roofH: 6, wallMat: tuffCream, trimMat: graniteCream, roofMat: slate, roofRidgeMat: slateHi, withDormer: true, steppedGable: true },
    { z0: 84, z1: 102, depth: 18, wallH: 9, roofH: 5, wallMat: brickRed, trimMat: graniteCream, roofMat: slate, roofRidgeMat: slateHi, withDormer: true },
    { z0: 103, z1: 120, depth: 18, wallH: 9, roofH: 5, wallMat: sandstone, trimMat: graniteBase, roofMat: terracotta, roofRidgeMat: brickRed, withDormer: false },
  ];

  for (const w of warehouses) {
    const midZ = Math.round((w.z0 + w.z1) * 0.5);
    const sh = canalShiftX(midZ);
    const x1 = 23 + sh; // set back 2 voxels from water for narrow stone quay apron
    const x0 = Math.max(3, x1 - w.depth);
    const midX = Math.round((x0 + x1) * 0.5);
    const halfW = Math.floor((x1 - x0) * 0.5);
    const wallY0 = quayY + 1; // 8
    const wallTop = Math.min(topV - w.roofH, wallY0 + w.wallH - 1);

    // Cut-stone plinth + masonry warehouse body
    grid.fillBox(x0, wallY0, w.z0, x1, wallY0 + 1, w.z1, ishigakiDark);
    grid.fillBox(x0, wallY0 + 2, w.z0, x1, wallTop, w.z1, w.wallMat);
    // Horizontal stone belt course & cornice
    grid.fillBox(x0, wallY0 + 5, w.z0, x1, wallY0 + 5, w.z1, w.trimMat);
    grid.fillBox(x0, wallTop, w.z0, x1, wallTop, w.z1, w.trimMat);
    // Corner stone quoins / timber corner posts
    for (const qz of [w.z0, w.z1]) {
      grid.fillBox(x1, wallY0 + 2, qz, x1, wallTop, qz, w.trimMat);
      grid.fillBox(x0, wallY0 + 2, qz, x0, wallTop, qz, w.trimMat);
    }
    if (w.withTimberFrame) {
      for (let z = w.z0 + 4; z <= w.z1 - 4; z += 5) {
        grid.fillBox(x1, wallY0 + 2, z, x1, wallTop, z, woodDark);
      }
    }

    // Canal-facing (+X) cozy warm glowing cafe/bistro windows & wooden shutters
    for (let bz = w.z0 + 4; bz <= w.z1 - 4; bz += 5) {
      // 1F warm glowing bistro doorway / window
      grid.fillBox(x1, wallY0 + 1, bz - 1, x1, wallY0 + 3, bz + 1, 0);
      grid.fillBox(x1 - 1, wallY0 + 1, bz - 1, x1 - 1, wallY0 + 3, bz + 1, winWarm);
      grid.fillBox(x1, wallY0 + 4, bz - 1, x1, wallY0 + 4, bz + 1, w.trimMat);
      // 2F recessed warehouse windows flanked by dark wooden shutters
      const lit2 = hash2i(bz, w.z0) > 0.22;
      grid.fillBox(x1, wallY0 + 6, bz, x1, wallTop - 2, bz, 0);
      grid.fillBox(x1 - 1, wallY0 + 6, bz, x1 - 1, wallTop - 2, bz, lit2 ? winWarm : glass);
      grid.fillBox(x1, wallY0 + 6, bz - 1, x1, wallTop - 2, bz - 1, woodAged);
      grid.fillBox(x1, wallY0 + 6, bz + 1, x1, wallTop - 2, bz + 1, woodAged);
    }
    // Warm quay-side wall sconce lamp right above central entrance
    grid.set(x1 + 1, wallY0 + 4, midZ, gasGlow);

    // Pitched gabled roof running along Z
    const roofBase = wallTop + 1;
    for (let l = 0; l < w.roofH; l++) {
      const rx = Math.max(1, halfW - Math.round((l / Math.max(1, w.roofH - 1)) * (halfW - 1)));
      const y = roofBase + l;
      grid.fillBox(midX - rx, y, w.z0, midX + rx, y, w.z1, l === w.roofH - 1 ? w.roofRidgeMat : w.roofMat);
      if (rx > 1) {
        grid.fillBox(midX - rx + 1, y, w.z0, midX + rx - 1, y, w.z0, w.wallMat);
        grid.fillBox(midX - rx + 1, y, w.z1, midX + rx - 1, y, w.z1, w.wallMat);
      }
    }
    // Crisp ridge cap (tallest flagship brewery warehouse peaks at exact topV = 23 -> 14.25 m!)
    const ridgeY = Math.min(topV, roofBase + w.roofH);
    grid.fillBox(midX, ridgeY, w.z0, midX, ridgeY, w.z1, w.roofRidgeMat);

    // Triangular canal-facing roof dormer & warm attic window
    if (w.withDormer) {
      const dmH = w.steppedGable ? 4 : 3;
      for (let l = 0; l < dmH; l++) {
        const hw = dmH - l;
        grid.fillBox(midX, roofBase + l, midZ - hw, x1, roofBase + l, midZ + hw, w.wallMat);
        grid.fillBox(midX, roofBase + l, midZ - hw, x1 + 1, roofBase + l, midZ - hw, w.roofMat);
        grid.fillBox(midX, roofBase + l, midZ + hw, x1 + 1, roofBase + l, midZ + hw, w.roofMat);
      }
      grid.fillBox(x1, roofBase + 1, midZ - 1, x1, roofBase + 2, midZ + 1, winWarm);
      if (w.steppedGable) {
        // Iconic central brewery cupola/ridge chimney reaching exact topV = 23 (14.25 m!)
        grid.fillBox(midX - 1, ridgeY - 1, midZ - 1, midX + 1, topV, midZ + 1, w.trimMat);
        grid.set(midX, topV, midZ, snowFrost);
      }
    }
  }

  // 3. East Bank (+X): 10 Iconic Victorian Gas Lamps, Bollards, Snow-Dusted Benches & Brick Plaza Pavilions
  for (let i = 0; i < 10; i++) {
    const lz = 13 + i * 11; // 13..112 (10 iconic lamps evenly down the promenade!)
    const sh = canalShiftX(lz);
    const lx = 57 + sh;
    // Victorian dark-iron fluted gas lamp post + warm amber globe (emit: 2.0)
    grid.fillBox(lx, quayY + 1, lz, lx, quayY + 6, lz, iron);
    grid.set(lx, quayY + 7, lz, gasGlow);
    grid.set(lx, quayY + 8, lz, iron);
    // Low granite quay bollard right along the canal edge
    grid.fillBox(55 + sh, quayY + 1, lz + 4, 55 + sh, quayY + 2, lz + 4, graniteBase);
    // Snow-dusted timber promenade bench facing the canal every other bay
    if (i % 2 === 1) {
      grid.fillBox(lx + 4, quayY + 1, lz - 1, lx + 5, quayY + 1, lz + 2, woodAged);
      grid.fillBox(lx + 5, quayY + 2, lz - 1, lx + 5, quayY + 2, lz + 2, snowFrost);
    }
  }

  // Three low historic brick/stone canal plaza pavilions along the far East promenade edge (+X)
  for (const [pz0, pz1, pMat, rMat] of [
    [16, 36, brickRed, slate],
    [52, 74, tuffCream, terracotta],
    [88, 110, brickCharcoal, slate],
  ] as const) {
    const sh = canalShiftX(Math.round((pz0 + pz1) * 0.5));
    const px0 = 68 + sh;
    const px1 = Math.min(nx - 3, px0 + 9);
    if (px1 - px0 < 5) continue;
    const pmx = Math.round((px0 + px1) * 0.5);
    const pTop = quayY + 6;
    grid.fillBox(px0, quayY + 1, pz0, px1, pTop, pz1, pMat);
    grid.fillBox(px0, pTop, pz0, px1, pTop, pz1, graniteCream);
    for (let z = pz0 + 3; z <= pz1 - 3; z += 5) {
      grid.fillBox(px0, quayY + 2, z - 1, px0, quayY + 4, z + 1, winWarm);
    }
    for (let l = 0; l < 4; l++) {
      const rx = Math.max(1, Math.floor((px1 - px0) * 0.5) - l);
      grid.fillBox(pmx - rx, pTop + 1 + l, pz0 - 1, pmx + rx, pTop + 1 + l, pz1 + 1, l === 3 ? slateHi : rMat);
    }
  }

  // 4. Small Dark-Timber Canal Cruise Boat floating cleanly on the canal with warm cabin glow
  const boatX = 40;
  const boatZ0 = 78;
  const boatZ1 = 91;
  grid.fillBox(boatX - 2, waterY + 1, boatZ0 + 2, boatX + 2, waterY + 1, boatZ1 - 2, woodDark);
  grid.fillBox(boatX - 1, waterY + 1, boatZ0, boatX + 1, waterY + 1, boatZ1, woodAged);
  // Warm glowing low passenger cabin + crisp white canopy top
  grid.fillBox(boatX - 1, waterY + 2, boatZ0 + 3, boatX + 1, waterY + 2, boatZ1 - 3, winWarm);
  grid.fillBox(boatX - 2, waterY + 3, boatZ0 + 3, boatX + 2, waterY + 3, boatZ1 - 3, snowFrost);
  grid.set(boatX, waterY + 2, boatZ0 + 1, gasGlow); // warm bow lamp

  // 5. Foreground (+Z end, z = 123..133): Asakusabashi Stone Arch Bridge framing the vista cleanly!
  const brZ0 = 123;
  const brZ1 = 132;
  const deckY = quayY + 2; // 9 (gently arched stone road deck, low enough to never block elevated cameras!)
  // Stone abutments on both banks + arched span across the canal (x = 25..54)
  grid.fillBox(14, quayY + 1, brZ0, 27, deckY, brZ1, ishigakiMid);
  grid.fillBox(52, quayY + 1, brZ0, 68, deckY, brZ1, ishigakiMid);
  // Cut-stone bridge arch vault spanning x = 26..53 with open water clearance underneath
  for (let x = 26; x <= 53; x++) {
    const u = (x - 39.5) / 14; // -1 .. +1
    const archUnderY = waterY + 1 + Math.round((1 - u * u) * 2.2);
    grid.fillBox(x, archUnderY, brZ0, x, deckY, brZ1, graniteBase);
    // Crisp granite arch keystone trim on north (-Z) and south (+Z) bridge faces
    grid.set(x, archUnderY, brZ0, graniteCream);
    grid.set(x, archUnderY, brZ1, graniteCream);
  }
  // Smooth stone bridge roadway surface & low granite parapets (y = 10 -> only +3.75 m!)
  grid.fillBox(14, deckY, brZ0 + 1, 68, deckY, brZ1 - 1, cobbleLight);
  grid.fillBox(14, deckY + 1, brZ0, 68, deckY + 1, brZ0, graniteCream);
  grid.fillBox(14, deckY + 1, brZ1, 68, deckY + 1, brZ1, graniteCream);
  // Four stout corner granite bridge pillars crowned with glowing Victorian bridge globes!
  for (const bx of [24, 55]) {
    for (const bz of [brZ0, brZ1]) {
      grid.fillBox(bx - 1, deckY + 1, bz - 1, bx + 1, deckY + 2, bz + 1, graniteBase);
      grid.set(bx, deckY + 3, bz, iron);
      grid.set(bx, deckY + 4, bz, gasGlow);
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
// 13. Ginzan Onsen — Taisho-Era Ryokan Canyon, Bridges & Gas Lamps (18 m, voxelSize = 0.65 m)
// ---------------------------------------------------------------------------

export function buildGinzanOnsenRaw(): RawVoxelMesh {
  const s = 0.65;
  const skirtV = 5; // -3.25 m subterranean foundation skirt
  const nx = 69;    // 44.85 m wide E-W canyon
  const nz = 125;   // 81.25 m long N-S glowing ryokan canyon
  const topV = skirtV + Math.round(18 / s) - 1; // 28 * 0.65 = 18.20 m (+1.11%)
  const ny = topV + 2; // 34
  const icx = Math.floor(nx / 2); // 34
  const icz = Math.floor(nz / 2); // 62
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const ishigakiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const ishigakiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const cobbleLight = pal.add({ rgb: VOXEL_PALETTE.cobble[0] });
  const cobbleDark = pal.add({ rgb: VOXEL_PALETTE.cobble[2] });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const plasterAged = pal.add({ rgb: VOXEL_PALETTE.plasterAged });
  const graniteCream = pal.add({ rgb: COL_EAST.graniteCream });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const streamTeal = pal.add({ rgb: COL_EAST.streamTeal });
  const foamWhite = pal.add({ rgb: COL_EAST.foamWhite });
  const shojiWarm = pal.add({ rgb: COL_EAST.shojiWarm, emit: 1.60 });
  const notoyaGlow = pal.add({ rgb: COL_EAST.lanternRed, emit: 1.90 });
  const gasGlow = pal.add({ rgb: COL_EAST.gasAmber, emit: 2.0 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sugiDark = pal.add({ rgb: COL_EAST.sugiDark });
  const sugiMid = pal.add({ rgb: COL_EAST.sugiMid });
  const sugiLight = pal.add({ rgb: COL_EAST.sugiLight });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const streamX0 = icx - 5; // 29 (11 voxels = 7.15 m wide narrow mountain stream)
  const streamX1 = icx + 5; // 39
  const streetY = skirtV + 3; // 8 (cobbled walkways sit 1..3 voxels above cascading stream)

  // 1. Subterranean Foundation Skirt, Stone-Walled Cascading Ginzan Stream & Cobbled Walkways
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  // Raise both bank foundations & steep mountain canyon flanks
  grid.fillBox(1, skirtV, 1, streamX0 - 1, streetY, nz - 2, ishigakiMid);
  grid.fillBox(streamX1 + 1, skirtV, 1, nx - 2, streetY, nz - 2, ishigakiMid);
  // Crisp cut-stone stream retaining walls along both banks
  grid.fillBox(streamX0 - 1, skirtV, 1, streamX0 - 1, streetY, nz - 2, ishigakiDark);
  grid.fillBox(streamX1 + 1, skirtV, 1, streamX1 + 1, streetY, nz - 2, ishigakiDark);
  // Cobbled pedestrian walkways immediately flanking the stream (x = 24..28 and x = 40..44)
  for (let z = 1; z <= nz - 2; z++) {
    const cMat = z % 4 < 2 ? cobbleLight : cobbleDark;
    grid.fillBox(streamX0 - 5, streetY, z, streamX0 - 2, streetY, z, cMat);
    grid.fillBox(streamX1 + 2, streetY, z, streamX1 + 5, streetY, z, cMat);
  }

  // Cascading Mountain Stream with 3 Stone Weir Drops & White Foam Bars!
  // Steps cleanly down from -Z (upstream y = 7) to +Z (downstream y = 5)
  for (let z = 1; z <= nz - 2; z++) {
    const wy = z < 42 ? skirtV + 2 : z < 82 ? skirtV + 1 : skirtV;
    grid.fillBox(streamX0, skirtV, z, streamX1, wy, z, streamTeal);
  }
  // Apply stone weir lips and 2-row white rushing foam bars in a second pass so z+1 foam is never overwritten.
  for (const wz of [18, 42, 82]) {
    const wy = wz < 42 ? skirtV + 2 : wz < 82 ? skirtV + 1 : skirtV;
    grid.fillBox(streamX0, wy, wz - 1, streamX1, wy, wz - 1, ishigakiDark);
    grid.fillBox(streamX0, wy, wz, streamX1, wy, wz, foamWhite);
    grid.fillBox(streamX0 + 1, wy, wz + 1, streamX1 - 1, wy, wz + 1, foamWhite);
  }

  // Steep Mountain Hillside Embankments framing West (-X), East (+X), and far North (-Z) canyon top
  for (let h = 1; h <= 8; h++) {
    const wEdge = Math.max(2, 9 - Math.floor(h * 0.7));
    const eEdge = Math.min(nx - 3, nx - 10 + Math.floor(h * 0.7));
    grid.fillBox(1, streetY + h, 1, wEdge, streetY + h, nz - 2, ishigakiDark);
    grid.fillBox(eEdge, streetY + h, 1, nx - 2, streetY + h, nz - 2, ishigakiDark);
  }
  grid.fillBox(1, streetY + 1, 1, nx - 2, streetY + 6, 7, ishigakiDark);
  // Upstream mountain waterfall cliff notch at the far -Z canyon head
  grid.fillBox(streamX0 + 1, streetY, 6, streamX1 - 1, streetY + 5, 7, streamTeal);
  grid.fillBox(streamX0 + 2, streetY, 8, streamX1 - 2, streetY + 1, 9, foamWhite);

  // 2. Eight Richly Detailed 3-to-4-Story Taisho Wooden Ryokan tightly lining BOTH banks!
  interface RyokanSpec {
    bank: -1 | 1; // -1 = West (-X, faces +X), +1 = East (+X, faces -X)
    z0: number;
    z1: number;
    stories: 3 | 4;
    plasterMat: number;
    timberMat: number;
    isNotoya?: boolean;
  }
  const ryokans: readonly RyokanSpec[] = [
    // West Bank (-X, left side looking down canyon): includes iconic 4-story Notoya watchtower!
    { bank: -1, z0: 10, z1: 34, stories: 3, plasterMat: plaster, timberMat: woodDark },
    { bank: -1, z0: 36, z1: 63, stories: 4, plasterMat: plaster, timberMat: woodDark, isNotoya: true },
    { bank: -1, z0: 65, z1: 90, stories: 3, plasterMat: plasterAged, timberMat: woodAged },
    { bank: -1, z0: 92, z1: 117, stories: 3, plasterMat: plaster, timberMat: woodDark },
    // East Bank (+X, right side looking down canyon)
    { bank: 1, z0: 10, z1: 35, stories: 3, plasterMat: plasterAged, timberMat: woodDark },
    { bank: 1, z0: 37, z1: 62, stories: 4, plasterMat: plaster, timberMat: woodAged },
    { bank: 1, z0: 64, z1: 89, stories: 3, plasterMat: plaster, timberMat: woodDark },
    { bank: 1, z0: 91, z1: 117, stories: 3, plasterMat: plasterAged, timberMat: woodAged },
  ];

  for (const r of ryokans) {
    const faceX = r.bank < 0 ? streamX0 - 5 : streamX1 + 5; // 24 (west) or 44 (east)
    const backX = r.bank < 0 ? 9 : nx - 10; // 9 or 59 (16 voxels deep!)
    const x0 = Math.min(faceX, backX);
    const x1 = Math.max(faceX, backX);
    const midX = Math.round((x0 + x1) * 0.5);
    const midZ = Math.round((r.z0 + r.z1) * 0.5);
    const dir = -r.bank; // +1 for west bank (faces +X stream), -1 for east bank (faces -X stream)
    const storyH = 4;
    const baseWallH = r.isNotoya ? 3 * storyH : r.stories * storyH; // Notoya has 3 main floors + iconic 4F watchtower
    const wallY0 = streetY + 1; // 9
    const wallTop = wallY0 + baseWallH - 1;

    // Ground stone foundation + timber-framed white-plaster Taisho ryokan body
    grid.fillBox(x0, wallY0, r.z0, x1, wallY0, r.z1, ishigakiDark);
    grid.fillBox(x0, wallY0 + 1, r.z0, x1, wallTop, r.z1, r.plasterMat);
    // Warm aged-cedar 1F wainscoting along the street-facing ground floor
    grid.fillBox(faceX, wallY0 + 1, r.z0, faceX, wallY0 + 3, r.z1, woodCedar);

    // Crisp horizontal dark-timber floor stringcourses & vertical structural grid posts
    const numMainFloors = r.isNotoya ? 3 : r.stories;
    for (let fl = 0; fl < numMainFloors; fl++) {
      const fy0 = wallY0 + fl * storyH;
      const fyTop = fy0 + storyH - 1;
      grid.fillBox(x0, fyTop, r.z0, x1, fyTop, r.z1, r.timberMat);

      // Glowing shoji lattice windows across every floor facing the stream canyon
      for (let wz = r.z0 + 3; wz <= r.z1 - 3; wz += 4) {
        const isLit = fl === 0 || hash2i(wz + fl * 13, r.bank + r.z0) > 0.16;
        if (isLit) {
          grid.fillBox(faceX, fy0 + 1, wz - 1, faceX, fyTop - 1, wz + 1, shojiWarm);
        } else {
          grid.fillBox(faceX, fy0 + 1, wz - 1, faceX, fyTop - 1, wz + 1, woodAged);
        }
        // Dark timber structural mullion column separating shoji bays
        grid.fillBox(faceX, fy0 + 1, wz + 2, faceX, fyTop, wz + 2, r.timberMat);
      }

      // Protruding 2F & 3F wooden balconies with dark railings overhanging the cobbled street!
      if (fl === 1 || fl === 2) {
        const balX = faceX + dir;
        grid.fillBox(balX, fy0, r.z0 + 2, balX, fy0, r.z1 - 2, woodAged);
        grid.fillBox(balX, fy0 + 1, r.z0 + 2, balX, fy0 + 1, r.z1 - 2, r.timberMat);
      }
    }

    // Street-level arched timber entrance canopy & warm glowing red-orange ryokan lanterns
    grid.fillBox(faceX + dir, wallY0 + 3, midZ - 3, faceX + dir * 2, wallY0 + 3, midZ + 3, roofTile);
    grid.set(faceX + dir, wallY0 + 2, midZ - 2, notoyaGlow);
    grid.set(faceX + dir, wallY0 + 2, midZ + 2, notoyaGlow);
    grid.fillBox(faceX, wallY0 + 1, midZ - 1, faceX, wallY0 + 2, midZ + 1, shojiWarm);

    // Overhanging dark-tiled Japanese gabled roof projecting boldly over the street canyon
    const roofBase = wallTop + 1;
    const roofLayers = r.stories === 4 && !r.isNotoya ? 5 : 4;
    for (let l = 0; l < roofLayers; l++) {
      const halfSpanX = Math.max(1, Math.floor((x1 - x0) * 0.5) + 2 - l * 2);
      const y = roofBase + l;
      const rx0 = Math.max(x0 - 1, midX - halfSpanX);
      const rx1 = Math.min(x1 + 2, midX + halfSpanX);
      grid.fillBox(rx0, y, r.z0 - 1, rx1, y, r.z1 + 1, l === roofLayers - 1 ? roofRidge : roofTile);
    }
    grid.fillBox(midX, roofBase + roofLayers, r.z0, midX, roofBase + roofLayers, r.z1, roofRidge);

    // Iconic 4-Story Notoya-Style Watchtower Penthouse & Dormer rising to exact 18.20 m (topV = 32!)
    if (r.isNotoya) {
      // Sculpted cream-plaster Taisho relief frieze along the 3F front gable
      grid.fillBox(faceX + dir, wallTop - 1, midZ - 6, faceX + dir, wallTop, midZ + 6, graniteCream);
      // Iconic 4th-story timber-and-plaster watchtower cupola centered proudly toward the street
      const twX0 = faceX - 7;
      const twX1 = faceX + 1;
      const twZ0 = midZ - 5;
      const twZ1 = midZ + 5;
      const twY0 = roofBase + 2; // 23
      const twY1 = topV - 4;     // 28
      grid.fillBox(twX0, twY0, twZ0, twX1, twY1, twZ1, plaster);
      // Warm glowing red-orange & amber watchtower lantern gallery on all 4 sides!
      for (let wz = twZ0 + 1; wz <= twZ1 - 1; wz += 2) {
        grid.fillBox(twX1, twY0 + 1, wz, twX1, twY1 - 1, wz, notoyaGlow);
        grid.fillBox(twX1, twY0 + 1, wz + 1, twX1, twY1 - 1, wz + 1, woodDark);
      }
      grid.fillBox(twX0 + 1, twY0 + 1, twZ0, twX1 - 1, twY1 - 1, twZ0, shojiWarm);
      grid.fillBox(twX0 + 1, twY0 + 1, twZ1, twX1 - 1, twY1 - 1, twZ1, shojiWarm);
      // Corner watchtower timber columns & overhanging curved watchtower gable roof peaking at topV = 32!
      for (const tx of [twX0, twX1]) {
        for (const tz of [twZ0, twZ1]) {
          grid.fillBox(tx, twY0, tz, tx, twY1, tz, woodDark);
        }
      }
      fillSteppedJapaneseRoof(
        grid,
        (twX0 + twX1) * 0.5 + 0.5,
        midZ + 0.5,
        twY1 + 1,
        5.5,
        6.5,
        3,
        roofTile,
        roofRidge,
        { ridgeAxis: 'z', ridgeLenRatio: 0.55, cornerFlare: 1 },
      );
      // Crisp watchtower ridge crest touching exact topV = 32 (18.20 m!)
      grid.fillBox(Math.round((twX0 + twX1) * 0.5), topV, midZ - 3, Math.round((twX0 + twX1) * 0.5), topV, midZ + 3, roofRidge);
      grid.set(Math.round((twX0 + twX1) * 0.5), topV, midZ - 3, gold);
      grid.set(Math.round((twX0 + twX1) * 0.5), topV, midZ + 3, gold);
    }
  }

  // 3. Three Arched Wooden Pedestrian Bridges with Classic Vermilion Railings spanning the stream!
  for (const bz of [28, 63, 98] as const) {
    for (let x = streamX0 - 1; x <= streamX1 + 1; x++) {
      const dist = Math.abs(x - icx);
      const archLift = dist <= 3 ? 1 : 0;
      const deckY = streetY + archLift;
      // Wooden plank bridge deck (5 voxels wide along Z)
      grid.fillBox(x, deckY, bz - 2, x, deckY, bz + 2, woodCedar);
      // Classic vermilion-red lacquered pedestrian railings on north & south edges
      grid.set(x, deckY + 1, bz - 2, vermilion);
      grid.set(x, deckY + 1, bz + 2, vermilion);
      if (dist === 0 || dist === 5) {
        // Dark timber corner/crown posts with gleaming gold giboshi finials
        grid.fillBox(x, deckY + 1, bz - 2, x, deckY + 2, bz - 2, woodDark);
        grid.fillBox(x, deckY + 1, bz + 2, x, deckY + 2, bz + 2, woodDark);
        grid.set(x, deckY + 2, bz - 2, gold);
        grid.set(x, deckY + 2, bz + 2, gold);
      }
    }
  }

  // 4. Iconic Row of 14 Warm Amber Taisho Gas-Lamp Posts lining both cobbled walkways!
  const lampZs = [16, 35, 50, 70, 84, 105, 117] as const; // 7 per bank = 14 iconic Taisho gas lamps
  for (const lz of lampZs) {
    for (const lx of [streamX0 - 2, streamX1 + 2] as const) {
      grid.fillBox(lx, streetY + 1, lz, lx, streetY + 4, lz, iron);
      grid.set(lx, streetY + 5, lz, gasGlow);
      grid.set(lx, streetY + 6, lz, iron);
    }
  }

  // 5. Mountain Canyon Hillside Evergreen Cedars & Seasonal Autumn/Sakura Trees framing the ryokan roofs!
  const plantCanyonCedar = (tx: number, baseY: number, tz: number) => {
    grid.fillBox(tx, baseY + 1, tz, tx, baseY + 7, tz, bark);
    grid.fillBox(tx - 2, baseY + 5, tz - 2, tx + 2, baseY + 7, tz + 2, sugiDark);
    grid.fillBox(tx - 2, baseY + 8, tz - 2, tx + 2, baseY + 10, tz + 2, sugiMid);
    grid.fillBox(tx - 1, baseY + 11, tz - 1, tx + 1, baseY + 12, tz + 1, sugiLight);
  };
  const plantCanyonSeasonal = (tx: number, baseY: number, tz: number) => {
    grid.fillBox(tx, baseY + 1, tz, tx, baseY + 4, tz, bark);
    grid.fillBox(tx - 3, baseY + 5, tz - 3, tx + 3, baseY + 7, tz + 3, leafDark);
    grid.fillBox(tx - 2, baseY + 8, tz - 2, tx + 2, baseY + 9, tz + 2, leafMid);
    grid.fillBox(tx - 1, baseY + 10, tz - 1, tx + 1, baseY + 10, tz + 1, leafLight);
  };
  // Flanking hillside ridges & far upstream canyon backdrop (-Z)
  for (const [cxT, cyB, czT] of [
    [4, streetY + 7, 22],
    [4, streetY + 7, 56],
    [4, streetY + 7, 94],
    [nx - 5, streetY + 7, 24],
    [nx - 5, streetY + 7, 60],
    [nx - 5, streetY + 7, 96],
    [19, streetY + 6, 4],
    [nx - 20, streetY + 6, 4],
  ] as const) {
    plantCanyonCedar(cxT, cyB, czT);
  }
  for (const [sxT, syB, szT] of [
    [4, streetY + 7, 38],
    [4, streetY + 7, 76],
    [4, streetY + 7, 112],
    [nx - 5, streetY + 7, 42],
    [nx - 5, streetY + 7, 78],
    [nx - 5, streetY + 7, 112],
    [34, streetY + 6, 3],
  ] as const) {
    plantCanyonSeasonal(sxT, syB, szT);
  }

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 14. Matsushima Godaido Hall & Vermilion Sukashi-bashi Bridges (14 m, voxelSize = 0.60 m, waterLevel)
// ---------------------------------------------------------------------------

export function buildMatsushimaGodaidoRaw(): RawVoxelMesh {
  const s = 0.60;
  const skirtV = 6; // -3.60 m submerged Matsushima tuff bedrock footing (NO flat water slab at Y = 0!)
  const nx = 65;    // 39.0 m E-W coastal bay span
  const nz = 97;    // 58.2 m N-S (-Z mainland landing -> mid stepping rock -> +Z Godaido islet)
  const topV = skirtV + Math.round(14 / s) - 1; // 23 * 0.60 = 13.80 m (-1.43%)
  const ny = topV + 2; // 30
  const icx = Math.floor(nx / 2); // 32
  const icz = Math.floor(nz / 2); // 48
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const tuffDark = pal.add({ rgb: COL_EAST.matsushimaTuffDark });
  const tuffMid = pal.add({ rgb: COL_EAST.matsushimaTuffMid });
  const tuffLight = pal.add({ rgb: COL_EAST.matsushimaTuffLight });
  const stoneWall = pal.add({ rgb: COL_EAST.ishigakiMid });
  const gravel = pal.add({ rgb: COL_EAST.gravelPath });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodPale = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const bronze = pal.add({ rgb: COL_EAST.sorinBronze });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const hallGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const lanternGlow = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.95 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  // Strictly evergreen-safe coastal Matsushima red/black pines (g <= max(r,b)*1.45)
  const pineDark = pal.add({ rgb: COL_EAST.pineDark });
  const pineMid = pal.add({ rgb: COL_EAST.pineMid });
  const pineLight = pal.add({ rgb: COL_EAST.pineLight });

  /** Build a stratified pale-grey Matsushima tuff-rock islet plunging cleanly down to y = 0 (-3.6 m). */
  const buildTuffIslet = (
    ix: number,
    iz: number,
    rxBase: number,
    rzBase: number,
    topY: number,
    flatTop: boolean,
  ) => {
    // Wider submerged bedrock shelf ends safely at y = skirtV - 2 (-0.6 m) so ZERO faces sit coplanar with Y = 0!
    grid.fillCylinderY(ix + 0.5, 0, skirtV - 2, iz + 0.5, Math.max(1.6, rxBase * 1.06), Math.max(1.6, rzBase * 1.06), tuffDark);
    // Vertical tide-line cliff collar spans smoothly through Y = 0 (y = skirtV - 1..skirtV) with matching radius -> zero Y=0 shelf!
    grid.fillCylinderY(ix + 0.5, skirtV - 1, skirtV, iz + 0.5, Math.max(1.4, rxBase * 0.96), Math.max(1.4, rzBase * 0.96), tuffDark);
    // Crisp 2-voxel horizontal coastal sedimentary tuff strata rising cleanly above sea level
    for (let y = skirtV + 1; y <= topY; y++) {
      const stepLayer = Math.floor((y - (skirtV + 1)) / 2);
      const totalSteps = Math.max(1, Math.floor((topY - (skirtV + 1)) / 2));
      const t = stepLayer / totalSteps;
      const scale = flatTop ? 0.96 - t * 0.20 : 0.96 - Math.pow(t, 1.25) * 0.48;
      const mat = y >= topY - 1 ? tuffLight : tuffMid;
      grid.fillCylinderY(ix + 0.5, y, y, iz + 0.5, Math.max(1.4, rxBase * scale), Math.max(1.4, rzBase * scale), mat);
    }
  };

  /** Sculpt a windswept coastal Matsushima red/black pine using clean tiered evergreen pads. */
  const plantMatsushimaPine = (
    px: number,
    baseY: number,
    pz: number,
    trunkH: number,
    leanX: number,
    leanZ: number,
    padR: number,
  ) => {
    const topX = px + leanX;
    const topZ = pz + leanZ;
    drawStrut(grid, px, baseY, pz, topX, baseY + trunkH, topZ, 0, bark);
    const cy = baseY + trunkH + 1;
    // Lower cantilevered windswept bough pad + upper pine crown pad
    grid.fillEllipsoid(
      topX + 0.5 + leanX * 0.4,
      cy - 0.5,
      topZ + 0.5 + leanZ * 0.4,
      padR,
      1.35,
      padR * 0.88,
      (_x, y, _z, d2) => (y >= cy ? pineMid : d2 > 0.65 ? pineDark : pineMid),
    );
    grid.fillEllipsoid(
      topX + 0.5,
      cy + 1.1,
      topZ + 0.5,
      Math.max(1.8, padR * 0.72),
      1.2,
      Math.max(1.8, padR * 0.68),
      (_x, y) => (y >= cy + 1 ? pineLight : pineMid),
    );
  };

  // 1. Mainland Coastal Landing Quay (-Z, z = 4..18) plunging to -3.6 m
  const landTop = skirtV + 4; // y = 10 (+2.4 m above sea level)
  buildTuffIslet(icx, 10, 12.5, 8.0, landTop, true);
  grid.fillBox(icx - 9, skirtV, 3, icx + 9, landTop, 14, tuffMid);
  grid.fillBox(icx - 9, 0, 3, icx + 9, skirtV - 1, 14, tuffDark);
  grid.fillBox(icx - 8, landTop, 4, icx + 8, landTop, 15, gravel);
  // Cut-stone quay parapet & twin warm stone lanterns guarding Sukashi-bashi entrance
  grid.fillBox(icx - 8, landTop + 1, 15, icx - 4, landTop + 1, 15, stoneWall);
  grid.fillBox(icx + 4, landTop + 1, 15, icx + 8, landTop + 1, 15, stoneWall);
  for (const lx of [icx - 4, icx + 4]) {
    grid.fillBox(lx, landTop + 1, 15, lx, landTop + 2, 15, stoneWall);
    grid.set(lx, landTop + 3, 15, lanternGlow);
    grid.set(lx, landTop + 4, 15, tuffLight);
  }
  plantMatsushimaPine(icx - 7, landTop + 1, 8, 4, -1, 1, 3.0);
  plantMatsushimaPine(icx + 7, landTop + 1, 9, 3, 1, 0, 2.7);

  // 2. Mid Stepping Rock Islet (center-north, z = 34..44) plunging to -3.6 m
  const midZ = 39;
  const midTop = skirtV + 4; // y = 10 (+2.4 m)
  buildTuffIslet(icx, midZ, 8.5, 5.8, midTop, true);
  grid.fillBox(icx - 3, midTop, midZ - 4, icx + 3, midTop, midZ + 4, gravel);
  // Small coastal bonsai pine & warm stone lantern on mid stepping rock
  plantMatsushimaPine(icx - 5, midTop + 1, midZ, 3, -1, 0, 2.5);
  grid.fillBox(icx + 4, midTop + 1, midZ, icx + 4, midTop + 2, midZ, stoneWall);
  grid.set(icx + 4, midTop + 3, midZ, lanternGlow);

  // 3. Main Godaido Rock Islet (+Z, z = 54..86) rising to +3.6 m (y = 12)
  const gz = 69;
  const isleTop = skirtV + 6; // y = 12 (+3.6 m sculpted tuff summit terrace)
  buildTuffIslet(icx, gz, 16.5, 14.5, isleTop, true);
  // Secondary sculptural coastal rock shoulder on +X/+Z flank for organic Matsushima silhouette
  buildTuffIslet(icx + 11, gz + 7, 7.5, 6.2, isleTop - 2, false);
  buildTuffIslet(icx - 11, gz + 5, 7.0, 5.8, isleTop - 2, false);
  // Flat temple courtyard gravel paving atop Godaido islet
  grid.fillCylinderY(cx, isleTop, isleTop, gz + 0.5, 11.2, 10.2, gravel);
  // Stone stair steps rising from Bridge 2 landing (z = 56) up onto temple courtyard (z = 60)
  grid.fillBox(icx - 3, midTop, 56, icx + 3, midTop, 58, tuffLight);
  grid.fillBox(icx - 3, midTop + 1, 58, icx + 3, midTop + 1, 59, tuffLight);
  grid.fillBox(icx - 3, isleTop, 60, icx + 3, isleTop, 61, gravel);

  // 4. Two Iconic Vermilion Arched Sukashi-bashi Footbridges along Z!
  const buildSukashiBridge = (z0: number, z1: number, yStart: number, yEnd: number, archLift: number) => {
    const span = Math.max(1, z1 - z0);
    for (let z = z0; z <= z1; z++) {
      const u = (z - z0) / span;
      const baseDeck = yStart + (yEnd - yStart) * u;
      const dy = Math.round(baseDeck + Math.sin(u * Math.PI) * archLift);
      // Submerged dark-cedar timber pier bents at quarter points plunging down to y = 0 (-3.6 m)
      if (z === z0 + Math.round(span * 0.30) || z === z0 + Math.round(span * 0.70)) {
        grid.fillBox(icx - 2, 0, z, icx - 2, dy - 1, z, woodCharred);
        grid.fillBox(icx + 2, 0, z, icx + 2, dy - 1, z, woodCharred);
        grid.fillBox(icx - 2, dy - 1, z, icx + 2, dy - 1, z, woodAged);
      }
      // Warm wooden slatted bridge deck (`sukashi` alternating timber rhythm)
      const deckMat = (z - z0) % 2 === 0 ? woodCedar : woodPale;
      grid.fillBox(icx - 2, dy, z, icx + 2, dy, z, deckMat);
      // Iconic vermilion arched side stringers & crimson handrails
      grid.set(icx - 2, dy, z, vermilion);
      grid.set(icx + 2, dy, z, vermilion);
      grid.set(icx - 2, dy + 1, z, vermilion);
      grid.set(icx + 2, dy + 1, z, vermilion);
      // Bridge posts crowned with gleaming golden-bronze giboshi caps
      if (z === z0 || z === z1 || z === z0 + Math.round(span * 0.5)) {
        grid.fillBox(icx - 2, dy + 1, z, icx - 2, dy + 2, z, vermilion);
        grid.fillBox(icx + 2, dy + 1, z, icx + 2, dy + 2, z, vermilion);
        grid.set(icx - 2, dy + 2, z, gold);
        grid.set(icx + 2, dy + 2, z, gold);
      }
    }
  };
  // Bridge 1: Mainland (-Z) -> Mid stepping rock
  buildSukashiBridge(16, 34, landTop, midTop, 2.2);
  // Bridge 2: Mid stepping rock -> Godaido islet (+Z)
  buildSukashiBridge(44, 57, midTop, midTop + 1, 2.0);

  // 5. Historic Dark-Cedar Godaido Hall atop the Islet (y = 13..28 -> exact 13.80 m!)
  const hx = icx;
  const hz = gz + 1; // 70
  const podY = isleTop + 1; // 13
  // Stone podium (`kidan`) & elevated wooden veranda (`engawa`) with wrap-around railing
  grid.fillBox(hx - 7, podY, hz - 7, hx + 7, podY, hz + 7, stoneWall);
  const deckY = podY + 1; // 14
  grid.fillBox(hx - 8, deckY, hz - 8, hx + 8, deckY, hz + 8, woodAged);
  // Veranda perimeter railing (`kōran`) with open entrance doorway facing -Z (toward the bridges)
  grid.fillBox(hx - 8, deckY + 1, hz - 8, hx + 8, deckY + 1, hz - 8, woodCedar);
  grid.fillBox(hx - 8, deckY + 1, hz + 8, hx + 8, deckY + 1, hz + 8, woodCedar);
  grid.fillBox(hx - 8, deckY + 1, hz - 8, hx - 8, deckY + 1, hz + 8, woodCedar);
  grid.fillBox(hx + 8, deckY + 1, hz - 8, hx + 8, deckY + 1, hz + 8, woodCedar);
  grid.fillBox(hx - 2, deckY + 1, hz - 8, hx + 2, deckY + 1, hz - 8, 0); // open front entry steps
  grid.fillBox(hx - 2, podY, hz - 9, hx + 2, podY, hz - 8, woodCedar);
  // Veranda corner posts
  for (const sx of [-8, 8]) {
    for (const sz of [-8, 8]) {
      grid.fillBox(hx + sx, deckY, hz + sz, hx + sx, deckY + 2, hz + sz, woodCharred);
    }
  }

  // Dark weathered-cedar square sanctuary hall (`y = 15..19`, half-width = 6)
  const wallY0 = deckY + 1; // 15
  const wallTop = deckY + 5; // 19
  grid.fillBox(hx - 6, wallY0, hz - 6, hx + 6, wallTop, hz + 6, woodAged);
  // Deep dark-cedar structural corner & bay pillars
  for (const dx of [-6, -2, 2, 6]) {
    grid.fillBox(hx + dx, wallY0, hz - 6, hx + dx, wallTop, hz - 6, woodCharred);
    grid.fillBox(hx + dx, wallY0, hz + 6, hx + dx, wallTop, hz + 6, woodCharred);
  }
  for (const dz of [-2, 2]) {
    grid.fillBox(hx - 6, wallY0, hz + dz, hx - 6, wallTop, hz + dz, woodCharred);
    grid.fillBox(hx + 6, wallY0, hz + dz, hx + 6, wallTop, hz + dz, woodCharred);
  }
  // Carved transom accent band (famous 12-zodiac `kaerumata` frieze under eaves!)
  for (let dx = -5; dx <= 5; dx += 2) {
    grid.set(hx + dx, wallTop, hz - 6, woodPale);
    grid.set(hx + dx, wallTop, hz + 6, woodPale);
  }
  for (let dz = -5; dz <= 5; dz += 2) {
    grid.set(hx - 6, wallTop, hz + dz, woodPale);
    grid.set(hx + 6, wallTop, hz + dz, woodPale);
  }
  grid.set(hx, wallTop, hz - 6, gold); // front shrine plaque accent
  // Recessed glowing sanctuary doorway facing -Z (emit: 1.65 warm lantern glow!)
  grid.fillBox(hx - 1, wallY0, hz - 6, hx + 1, wallTop - 1, hz - 6, 0);
  grid.fillBox(hx - 1, wallY0, hz - 5, hx + 1, wallTop - 1, hz - 5, hallGlow);
  // Warm side lattice peek windows
  grid.fillBox(hx - 6, wallY0 + 1, hz - 1, hx - 6, wallY0 + 2, hz + 1, hallGlow);
  grid.fillBox(hx + 6, wallY0 + 1, hz - 1, hx + 6, wallY0 + 2, hz + 1, hallGlow);
  grid.set(hx - 3, wallTop - 1, hz - 7, lanternGlow);
  grid.set(hx + 3, wallTop - 1, hz - 7, lanternGlow);

  // Sweeping Upturned Dark-Tile Pyramidal `Hogyo-zukuri` Roof (`y = 20..25`)
  const roofY0 = wallTop + 1; // 20
  const roofLayers = 6;       // y = 20..25
  for (let l = 0; l < roofLayers; l++) {
    const t = l / (roofLayers - 1);
    const halfSpan = Math.max(1, Math.round(9.8 * Math.pow(1 - t, 0.92)));
    const y = roofY0 + l;
    grid.fillBox(hx - halfSpan, y, hz - halfSpan, hx + halfSpan, y, hz + halfSpan, roofTile);
    // Crisp dark hip ridges radiating along all 4 corners
    grid.set(hx - halfSpan, y, hz - halfSpan, roofRidge);
    grid.set(hx + halfSpan, y, hz - halfSpan, roofRidge);
    grid.set(hx - halfSpan, y, hz + halfSpan, roofRidge);
    grid.set(hx + halfSpan, y, hz + halfSpan, roofRidge);
    // Iconic upturned sweeping corner eaves on bottom roof course!
    if (l === 0) {
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          grid.set(hx + sx * (halfSpan + 1), y, hz + sz * halfSpan, roofTile);
          grid.set(hx + sx * halfSpan, y, hz + sz * (halfSpan + 1), roofTile);
          grid.set(hx + sx * (halfSpan + 1), y + 1, hz + sz * (halfSpan + 1), roofRidge);
        }
      }
    }
  }
  // Golden-Bronze `Hoju` Jewel Crown Finial reaching exact `topV = 28` (13.80 m!)
  grid.fillBox(hx - 1, roofY0 + roofLayers, hz - 1, hx + 1, roofY0 + roofLayers, hz + 1, bronze); // y = 26 roban
  grid.set(hx, roofY0 + roofLayers + 1, hz, bronze); // y = 27 lotus base
  grid.set(hx, topV, hz, gold);                      // y = 28 golden hoju finial (13.80 m!)

  // 6. Windswept Coastal Pines framing Godaido Islet + Two Flanking Bay Rock Outcrops with Bonsai Pines!
  plantMatsushimaPine(hx - 12, isleTop + 1, hz + 4, 5, -2, 1, 3.6);
  plantMatsushimaPine(hx + 12, isleTop + 1, hz + 5, 6, 2, 1, 3.8);
  plantMatsushimaPine(hx + 10, isleTop + 1, hz - 9, 4, 2, -1, 3.0);
  plantMatsushimaPine(hx - 10, isleTop + 1, hz - 9, 4, -2, -1, 2.8);

  // Flanking Matsushima Bay tuff sea-stack outcrops with miniature bonsai pines (plunging to -3.6 m!)
  buildTuffIslet(10, 52, 5.2, 4.4, skirtV + 3, false);
  plantMatsushimaPine(10, skirtV + 4, 52, 3, -1, 0, 2.4);
  buildTuffIslet(55, 42, 5.8, 4.6, skirtV + 4, false);
  plantMatsushimaPine(55, skirtV + 5, 42, 3, 1, 1, 2.6);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 15. Hirosaki Castle — Curved Basalt Ishigaki, 3-Tier Tenshukaku, Gejo-bashi & Sakura Moat (22 m, s = 0.70 m)
// ---------------------------------------------------------------------------

export function buildHirosakiCastleRaw(): RawVoxelMesh {
  const s = 0.70;
  const skirtV = 5; // -3.50 m moat & bastion bedrock skirt
  const nx = 79;    // 55.3 m E-W
  const nz = 85;    // 59.5 m N-S
  const topV = skirtV + Math.round(22 / s) - 1; // 31 * 0.70 = 21.70 m (-1.36%)
  const ny = topV + 2; // 37
  const icx = Math.floor(nx / 2); // 39
  const icz = Math.floor(nz / 2); // 42
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL_EAST.basaltDark });
  const basaltMid = pal.add({ rgb: COL_EAST.basaltMid });
  const ishiLight = pal.add({ rgb: COL_EAST.ishigakiLight });
  const ishiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const ishiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  // Outer moat strictly meets isWaterSurface (r<=0.055, b in [0.04,0.25], g/b in [0.45,1.30])
  const moatDeep = pal.add({ rgb: COL_EAST.moatDeep });
  const moatEdge = pal.add({ rgb: COL_EAST.moatEdge });
  const gravel = pal.add({ rgb: COL_EAST.gravelPath });
  const lawn = pal.add({ rgb: COL_EAST.parkLawn });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodCharred = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const copperRoof = pal.add({ rgb: COL_EAST.copperBlack });
  const copperPatina = pal.add({ rgb: COL_EAST.verdigrisDark });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL_EAST.goldGlow, emit: 1.65 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.60 });
  const lanternWarm = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.95 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  // Green-dominant Somei-Yoshino cherry foliage (g > max(r,b)*1.6 for fxMode = 5 sakura pink / autumn!)
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });

  const waterY = skirtV; // 5 (mirror outer moat surface at 0.0..+0.7 m)
  const bankY = skirtV + 2; // 7 (+1.4 m outer cherry park promenade)
  const ishiTop = skirtV + 9; // 14 (+6.3 m dramatic curved basalt ishigaki crest!)

  // 1. Subterranean Foundation Skirt & Wide Reflective Outer Moat
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, basaltDark);
  grid.fillBox(1, waterY, 1, nx - 2, waterY, nz - 2, moatDeep);

  // Outer South (+Z) & West (-X) Cherry-Blossom Park Embankments framing the outer moat
  grid.fillBox(1, waterY, 71, nx - 2, bankY, nz - 2, ishiDark);
  grid.fillBox(1, bankY, 72, nx - 2, bankY, nz - 2, lawn);
  grid.fillBox(4, bankY, 72, nx - 5, bankY, 76, gravel);
  grid.fillBox(1, waterY, 1, 13, bankY, nz - 2, ishiDark);
  grid.fillBox(1, bankY, 2, 12, bankY, nz - 2, lawn);
  grid.fillBox(9, bankY, 4, 12, bankY, 75, gravel);
  // Subtle shallow moat edge ribbon hugging outer stone quay walls
  grid.fillBox(14, waterY, 70, nx - 2, waterY, 70, moatEdge);
  grid.fillBox(14, waterY, 2, 14, waterY, 70, moatEdge);

  // 2. Dramatic Parabolic-Battered Basalt `Ishigaki` Bastion (+X / -Z quadrant, x = 31..77, z = 2..50)
  const bX0 = 31;
  const bX1 = nx - 2; // 77
  const bZ0 = 2;
  const bZ1 = 50;
  for (let y = waterY; y <= ishiTop; y++) {
    const t = (y - waterY) / Math.max(1, ishiTop - waterY);
    // Iconic Japanese `ogi-no-kobai` fan-slope curve: flares gracefully into the moat at base!
    const inset = Math.round(Math.pow(t, 0.72) * 3.8);
    const x0 = bX0 + inset;
    const z1 = bZ1 - inset;
    const courseMat = y <= waterY + 1 ? basaltDark : y % 3 === 0 ? basaltMid : ishiMid;
    grid.fillBox(x0, y, bZ0, bX1, y, z1, courseMat);
    // Crisp corner stone quoins (`sangi-zumi`) along the dramatic SW bastion prow (x0, z1)
    const quoinMat = y % 2 === 0 ? ishiLight : basaltDark;
    grid.fillBox(x0, y, z1 - 2, x0 + 2, y, z1, quoinMat);
  }
  // Moat water edge shimmer hugging the curved bastion foot
  grid.fillBox(bX0 - 1, waterY, bZ0, bX0 - 1, waterY, bZ1 + 1, moatEdge);
  grid.fillBox(bX0 - 1, waterY, bZ1 + 1, bX1, waterY, bZ1 + 1, moatEdge);

  // Honmaru castle terrace surface + white-plaster tiled fortress wall (`dobei`) along moat rim
  const topX0 = bX0 + 4; // 35
  const topZ1 = bZ1 - 4; // 46
  grid.fillBox(topX0 + 1, ishiTop, bZ0 + 1, bX1 - 1, ishiTop, topZ1 - 1, gravel);
  grid.fillBox(topX0 + 1, ishiTop, bZ0 + 1, topX0 + 10, ishiTop, topZ1 - 22, lawn);
  // White plaster parapet wall (`dobei`) with dark copper-tile coping along west & south rim (leaving Gejo-bashi gate open!)
  grid.fillBox(topX0, ishiTop + 1, bZ0 + 2, topX0, ishiTop + 2, topZ1, plaster);
  grid.fillBox(topX0, ishiTop + 3, bZ0 + 2, topX0, ishiTop + 3, topZ1, copperRoof);
  grid.fillBox(topX0, ishiTop + 1, topZ1, bX1 - 2, ishiTop + 2, topZ1, plaster);
  grid.fillBox(topX0, ishiTop + 3, topZ1, bX1 - 2, ishiTop + 3, topZ1, copperRoof);
  // Carve bastion ramp entrance opening for Gejo-bashi at x = 40..46
  const brX = 43;
  grid.fillBox(brX - 3, ishiTop + 1, topZ1, brX + 3, ishiTop + 3, topZ1, 0);
  // Stone ramp staircase ascending from Gejo-bashi landing (z = 51, bankY) up into the Honmaru gate
  for (let step = 0; step < 6; step++) {
    const sy = bankY + 1 + step;
    const sz = 51 - step;
    grid.fillBox(brX - 3, waterY + 1, sz, brX + 3, sy, sz, ishiMid);
    grid.fillBox(brX - 3, sy, sz, brX + 3, sy, sz, ishiLight);
  }

  /** Crisp triangular `chidori-hafu` or bowed `kara-hafu` castle dormer gable. */
  const addCastleGable = (
    gx: number,
    gz: number,
    yBase: number,
    halfSpan: number,
    height: number,
    axis: 'x' | 'z',
    dir: -1 | 1,
    curved: boolean,
  ) => {
    for (let dy = 0; dy < height; dy++) {
      const t = dy / Math.max(1, height - 1);
      const span = curved
        ? Math.max(1, Math.round(halfSpan * Math.cos(t * Math.PI * 0.44)))
        : Math.max(0, Math.round(halfSpan * (1 - t)));
      const y = yBase + dy;
      if (axis === 'z') {
        const zFace = gz + dir;
        if (span > 1) grid.fillBox(gx - (span - 1), y, gz, gx + (span - 1), y, zFace, plaster);
        grid.fillBox(gx - span, y, gz, gx - span, y, zFace, roofRidge);
        grid.fillBox(gx + span, y, gz, gx + span, y, zFace, roofRidge);
        if (dy === height - 1) grid.fillBox(gx - span, y + 1, gz, gx + span, y + 1, zFace, copperPatina);
      } else {
        const xFace = gx + dir;
        if (span > 1) grid.fillBox(gx, y, gz - (span - 1), xFace, y, gz + (span - 1), plaster);
        grid.fillBox(gx, y, gz - span, xFace, y, gz - span, roofRidge);
        grid.fillBox(gx, y, gz + span, xFace, y, gz + span, roofRidge);
        if (dy === height - 1) grid.fillBox(gx, y + 1, gz - span, xFace, y + 1, gz + span, copperPatina);
      }
    }
  };

  // 3. Authentic Edo-Original 3-Tier White Plaster Tenshukaku Keep (rising to exact 21.70 m = topV = 35!)
  const kx = 54;
  const kz = 33;
  // Raised dark-basalt Tenshu stone plinth directly atop the Honmaru bastion
  const keepBaseY = ishiTop + 1; // 15
  grid.fillBox(kx - 9, keepBaseY, kz - 8, kx + 9, keepBaseY, kz + 8, basaltMid);

  // Helper to sculpt one crisp white-plaster Hirosaki keep story with dark lattice windows & copper-charcoal roof
  const buildHirosakiTier = (
    y0: number,
    y1: number,
    hx: number,
    hz: number,
    eaveX: number,
    eaveZ: number,
    roofL: number,
    skipRidge: boolean,
    lit: boolean,
  ) => {
    grid.fillBox(kx - hx, y0, kz - hz, kx + hx, y1, kz + hz, plaster);
    // Crisp dark-timber structural sill & top frieze under the eaves
    grid.fillBox(kx - hx, y0, kz - hz, kx + hx, y0, kz + hz, woodCharred);
    // Dark lattice windows (`renji-mado`) with warm interior lantern glow at night
    const wy0 = y0 + 1;
    const wy1 = Math.max(wy0, y1 - 1);
    for (let dx = -hx + 2; dx <= hx - 2; dx += 3) {
      grid.fillBox(kx + dx, wy0, kz + hz, kx + dx, wy1, kz + hz, lit ? winWarm : woodCharred);
      grid.fillBox(kx + dx, wy0, kz - hz, kx + dx, wy1, kz - hz, lit ? winWarm : woodCharred);
      if (dx + 1 <= hx - 2) {
        grid.fillBox(kx + dx + 1, wy0, kz + hz, kx + dx + 1, wy1, kz + hz, woodAged);
      }
    }
    for (let dz = -hz + 2; dz <= hz - 2; dz += 3) {
      grid.fillBox(kx - hx, wy0, kz + dz, kx - hx, wy1, kz + dz, lit ? winWarm : woodCharred);
      grid.fillBox(kx + hx, wy0, kz + dz, kx + hx, wy1, kz + dz, lit ? winWarm : woodCharred);
    }
    fillSteppedJapaneseRoof(grid, kx + 0.5, kz + 0.5, y1, eaveX, eaveZ, roofL, copperRoof, copperPatina, {
      skipRidge,
      ridgeLenRatio: 0.48,
      cornerFlare: 1,
      shrinkEnd: skipRidge ? 0.30 : 0.86,
    });
  };

  // Tier 1 (y = 16..19): bold white plaster lower keep + sweeping copper-patina eaves + curved kara-hafu gables!
  buildHirosakiTier(16, 19, 8, 7, 11.4, 10.4, 3, true, true);
  addCastleGable(kx, kz + 9, 20, 4, 3, 'z', 1, true);   // curved kara-hafu facing Gejo-bashi (+Z)
  addCastleGable(kx - 10, kz, 20, 3, 3, 'x', -1, true); // curved kara-hafu overlooking west moat (-X)

  // Tier 2 (y = 22..25): middle keep + crisp triangular chidori-hafu dormers!
  buildHirosakiTier(22, 25, 6, 5, 9.4, 8.2, 3, true, true);
  addCastleGable(kx, kz + 7, 26, 3, 3, 'z', 1, false);   // triangular chidori-hafu (+Z)
  addCastleGable(kx - 8, kz, 26, 3, 3, 'x', -1, false);  // triangular chidori-hafu (-X)

  // Tier 3 (y = 28..30): top watch story + grand sweeping irimoya roof + golden shachihoko finials at 21.70 m!
  buildHirosakiTier(28, 30, 5, 4, 8.0, 6.8, 4, false, true);
  const ridgeY = 34; // y = 30 + 4 = 34
  const ridgeHalf = 4;
  grid.fillBox(kx - ridgeHalf, ridgeY, kz, kx + ridgeHalf, ridgeY, kz, plaster);
  grid.fillBox(kx - ridgeHalf, ridgeY, kz, kx - ridgeHalf, ridgeY, kz, roofRidge);
  grid.fillBox(kx + ridgeHalf, ridgeY, kz, kx + ridgeHalf, ridgeY, kz, roofRidge);
  // Gleaming golden Shachihoko finials crowning both ridge ends at exact `topV = 35` (21.70 m!)
  for (const side of [-1, 1]) {
    const sx = kx + side * ridgeHalf;
    grid.set(sx, topV, kz, goldGlow);
    grid.set(sx - side, ridgeY, kz, gold);
  }

  // Secondary northeast castle turret (`Tatsumi-yagura` accent) on the far bastion corner for authentic silhouette depth
  const yx = 69;
  const yz = 16;
  grid.fillBox(yx - 4, ishiTop + 1, yz - 4, yx + 4, ishiTop + 4, yz + 4, plaster);
  grid.fillBox(yx - 2, ishiTop + 2, yz + 4, yx + 2, ishiTop + 3, yz + 4, winWarm);
  fillSteppedJapaneseRoof(grid, yx + 0.5, yz + 0.5, ishiTop + 4, 6.0, 6.0, 3, copperRoof, copperPatina, {
    ridgeLenRatio: 0.42,
    cornerFlare: 1,
  });

  // 4. Iconic Vermilion Arched `Gejo-bashi` Bridge spanning across the South Moat (+Z side, z = 51..72)
  const brZ0 = 51;
  const brZ1 = 72;
  const brSpan = brZ1 - brZ0;
  // Stone abutments on both banks
  grid.fillBox(brX - 4, waterY, brZ1 - 1, brX + 4, bankY, brZ1 + 2, ishiMid);
  grid.fillBox(brX - 4, waterY, brZ0 - 1, brX + 4, bankY, brZ0 + 1, ishiMid);
  for (let z = brZ0; z <= brZ1; z++) {
    const u = (z - brZ0) / brSpan;
    const archH = Math.round(Math.sin(u * Math.PI) * 2.4);
    const dy = bankY + archH;
    // Submerged timber bridge piers at quarter points
    if (z === brZ0 + 6 || z === brZ1 - 6) {
      grid.fillBox(brX - 3, waterY, z, brX - 3, dy - 1, z, woodCharred);
      grid.fillBox(brX + 3, waterY, z, brX + 3, dy - 1, z, woodCharred);
      grid.fillBox(brX - 3, dy - 1, z, brX + 3, dy - 1, z, woodAged);
    }
    // Warm aged cedar bridge plank deck
    grid.fillBox(brX - 2, dy, z, brX + 2, dy, z, woodCedar);
    // Vivid vermilion side beams & lacquered railings
    grid.fillBox(brX - 3, dy, z, brX - 3, dy + 1, z, vermilion);
    grid.fillBox(brX + 3, dy, z, brX + 3, dy + 1, z, vermilion);
    // Brass/gold `giboshi` railing post finials along the arch
    if (z === brZ0 || z === brZ1 || z === brZ0 + 7 || z === brZ1 - 7) {
      grid.set(brX - 3, dy + 2, z, gold);
      grid.set(brX + 3, dy + 2, z, gold);
    }
  }
  // Warm stone castle lanterns (`ishidoro`) flanking both ends of Gejo-bashi & bastion rim
  for (const [lx, ly, lz] of [
    [brX - 5, bankY + 1, brZ1 + 1],
    [brX + 5, bankY + 1, brZ1 + 1],
    [brX - 5, ishiTop + 1, topZ1 - 1],
    [brX + 5, ishiTop + 1, topZ1 - 1],
    [topX0 + 2, ishiTop + 1, topZ1 - 2],
  ] as const) {
    grid.fillBox(lx, ly, lz, lx, ly + 1, lz, ishiDark);
    grid.set(lx, ly + 2, lz, lanternWarm);
    grid.set(lx, ly + 3, lz, ishiLight);
  }

  // 5. Lush Arching Somei-Yoshino Cherry Trees lining BOTH banks of the moat (fxMode = 5 sakura pink!)
  const plantHirosakiSakura = (
    tx: number,
    baseY: number,
    tz: number,
    trunkH: number,
    leanX: number,
    leanZ: number,
    rHoriz: number,
    rVert: number,
  ) => {
    const cxT = tx + leanX;
    const czT = tz + leanZ;
    drawStrut(grid, tx, baseY, tz, cxT, baseY + trunkH, czT, 0, bark);
    const cy = baseY + trunkH + Math.max(1, Math.round(rVert * 0.45));
    grid.fillEllipsoid(cxT + 0.5, cy + 0.5, czT + 0.5, rHoriz, rVert, rHoriz * 0.94, (_x, y, _z, d2) => {
      if (y >= cy + rVert * 0.25) return leafLight;
      return d2 > 0.62 && y < cy ? leafDark : leafMid;
    });
  };
  // Outer South (+Z) moat bank cherry promenade arching gracefully over the moat water!
  plantHirosakiSakura(20, bankY + 1, 74, 4, 1, -2, 4.4, 2.8);
  plantHirosakiSakura(32, bankY + 1, 74, 4, 0, -2, 4.2, 2.7);
  plantHirosakiSakura(56, bankY + 1, 74, 4, 0, -2, 4.6, 2.9);
  plantHirosakiSakura(69, bankY + 1, 74, 4, -1, -2, 4.4, 2.8);
  // Outer West (-X) moat bank sakura avenue overhanging the west moat
  plantHirosakiSakura(8, bankY + 1, 58, 4, 2, 0, 4.4, 2.8);
  plantHirosakiSakura(8, bankY + 1, 40, 5, 2, 0, 4.6, 3.0);
  plantHirosakiSakura(8, bankY + 1, 22, 4, 2, 0, 4.2, 2.7);
  // Castle Bastion top sakura cascading dramatically over the basalt ishigaki walls!
  plantHirosakiSakura(topX0 + 3, ishiTop + 1, 14, 4, -2, 0, 4.4, 2.8);
  plantHirosakiSakura(topX0 + 3, ishiTop + 1, 41, 4, -2, 1, 4.0, 2.6);
  plantHirosakiSakura(69, ishiTop + 1, 42, 4, 0, 2, 4.5, 2.8);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 16. Biei Shirogane Blue Pond — Mineral Turquoise Water, White Snags & Hokkaido Forest (15 m, s = 0.75 m)
// ---------------------------------------------------------------------------

export function buildBieiBluePondRaw(): RawVoxelMesh {
  const s = 0.75;
  const skirtV = 5; // -3.75 m subterranean volcanic pond bed skirt
  const nx = 73;    // 54.75 m E-W
  const nz = 85;    // 63.75 m N-S
  const topV = skirtV + Math.round(15 / s) - 1; // 20 * 0.75 = 15.00 m exact!
  const ny = topV + 2; // 26
  const icx = Math.floor(nx / 2); // 36
  const icz = Math.floor(nz / 2); // 42
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL_EAST.basaltDark });
  const ishiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const ishiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const gravel = pal.add({ rgb: COL_EAST.gravelPath });
  const earth = pal.add({ rgb: COL_EAST.earthRampart });
  const lawn = pal.add({ rgb: COL_EAST.parkLawn });
  // Luminous cobalt-turquoise mineral water (strictly isWaterSurface: r<=0.055, b<=0.25, g/b in [0.82..0.93])
  const waterCenter = pal.add({ rgb: COL_EAST.bieiWaterCenter });
  const waterEdge = pal.add({ rgb: COL_EAST.bieiWaterEdge });
  // Weathered bleached silver-birch / larch snags rising out of the pond
  const snagBase = pal.add({ rgb: COL_EAST.tuffCream });
  const snagWhite = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  // Subtle cool-blue & warm winter night spotlights aimed across the pond (emit: 1.5)
  const spotCool = pal.add({ rgb: COL_EAST.bieiSpotCool, emit: 1.50 });
  const spotWarm = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.50 });
  // Hokkaido birch/larch seasonal trees (fxMode = 5 golden autumn!) & evergreen Hokkaido spruces
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });
  const sugiDark = pal.add({ rgb: COL_EAST.sugiDark });
  const sugiMid = pal.add({ rgb: COL_EAST.sugiMid });
  const sugiLight = pal.add({ rgb: COL_EAST.sugiLight });

  const waterY = skirtV; // 5 (0.0..+0.75 m mirror mineral water surface)
  const shoreY = skirtV + 2; // 7 (+1.5 m rocky embankment & viewing boardwalk)

  // 1. Subterranean Foundation Skirt & Serene Shirogane Blue Pond Basin
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, basaltDark);

  /** Normalized pond basin radial distance (`< 1.0` inside turquoise water, smooth organic shoreline). */
  const pondDist = (x: number, z: number): number => {
    const warpX = Math.sin(z * 0.085) * 3.0;
    const warpZ = Math.cos(x * 0.095) * 2.2;
    const dx = (x - (icx + warpX)) / 24.5;
    const dz = (z - (39 + warpZ)) / 29.5;
    return Math.hypot(dx, dz);
  };

  for (let z = 1; z <= nz - 2; z++) {
    for (let x = 1; x <= nx - 2; x++) {
      const d = pondDist(x, z);
      if (d < 0.90) {
        grid.set(x, waterY, z, waterCenter);
      } else if (d < 1.0) {
        grid.set(x, waterY, z, waterEdge);
      } else if (d < 1.07) {
        // Low rocky water-edge riprap stones hugging the mineral shoreline
        grid.fillBox(x, waterY, z, x, waterY + 1, z, (x + z) % 3 === 0 ? ishiDark : ishiMid);
      } else {
        // Rocky volcanic embankment + forest floor (kept low at far -Z center to frame Mt. Tokachi!)
        const rearOpen = z < 16 && x > 22 && x < 50;
        const bankH = rearOpen ? waterY + 1 : shoreY;
        grid.fillBox(x, waterY, z, x, bankH - 1, z, ishiDark);
        const topMat = z >= 68 ? gravel : d < 1.20 ? earth : lawn;
        grid.set(x, bankH, z, topMat);
      }
    }
  }

  // Sculpted pale-grey river boulders resting naturally along the shoreline coves
  for (const [rx, rz] of [
    [16, 60],
    [22, 65],
    [52, 63],
    [58, 54],
    [14, 34],
    [58, 28],
    [24, 12],
    [48, 12],
  ] as const) {
    grid.fillBox(rx - 1, waterY + 1, rz - 1, rx + 1, waterY + 2, rz + 1, ishiMid);
    grid.set(rx, waterY + 2, rz, snagBase);
  }

  // 2. Twenty-Two Sculptural Pale-White Weathered Birch/Larch Snags rising right out of the turquoise water!
  const snags: readonly (readonly [number, number, number, number, number])[] = [
    // [x, z, heightVox (8..17 = 6..12.75 m), branchDirX, branchDirZ]
    [19, 55, 13, 1, -1],
    [24, 59, 10, -1, 0],
    [29, 52, 14, 1, 1],
    [21, 46, 15, 0, -1],
    [16, 41, 11, 1, 0],
    [26, 42, 16, -1, 1],
    [32, 47, 9, 1, -1],
    [39, 56, 12, -1, -1],
    [45, 51, 15, 1, 0],
    [51, 56, 13, -1, 1],
    [54, 46, 14, -1, -1],
    [48, 40, 17, 1, 1],
    [41, 43, 11, -1, 0],
    [35, 36, 12, 1, -1],
    [22, 32, 14, 1, 1],
    [28, 28, 16, -1, -1],
    [18, 25, 10, 1, 0],
    [46, 30, 15, -1, 1],
    [53, 34, 13, -1, -1],
    [42, 23, 11, 1, 0],
    [31, 20, 9, 0, 1],
    [49, 21, 12, -1, 0],
  ];

  for (let i = 0; i < snags.length; i++) {
    const [sx, sz, hVox, bdx, bdz] = snags[i];
    // Shallow pale turquoise mineral ring around submerged snag roots
    grid.set(sx - 1, waterY, sz, waterEdge);
    grid.set(sx + 1, waterY, sz, waterEdge);
    grid.set(sx, waterY, sz - 1, waterEdge);
    grid.set(sx, waterY, sz + 1, waterEdge);
    // Splayed weathered roots right at the waterline
    grid.set(sx, waterY + 1, sz, snagBase);
    if (bdx !== 0) grid.set(sx + bdx, waterY + 1, sz, snagBase);
    if (bdz !== 0) grid.set(sx, waterY + 1, sz + bdz, snagBase);
    if (i % 2 === 0) grid.set(sx - (bdx || 1), waterY + 1, sz, snagBase);
    // Slender vertical bleached pale-white trunk rising out of the pond
    const trunkTop = Math.min(topV - 2, waterY + hVox);
    grid.fillBox(sx, waterY + 2, sz, sx, waterY + 3, sz, snagBase);
    grid.fillBox(sx, waterY + 4, sz, sx, trunkTop, sz, snagWhite);
    // Sculptural forked bare deadwood limbs angled outward
    const fork1Y = waterY + Math.round(hVox * 0.56);
    const fx1 = bdx !== 0 ? bdx : 1;
    const fz1 = bdz;
    grid.set(sx + fx1, fork1Y, sz + fz1, snagWhite);
    grid.set(sx + fx1 * 2, fork1Y + 1, sz + fz1, snagWhite);
    if (hVox >= 12) {
      const fork2Y = waterY + Math.round(hVox * 0.78);
      const fx2 = -fx1;
      const fz2 = fz1 !== 0 ? -fz1 : 1;
      grid.set(sx + fx2, fork2Y, sz, snagWhite);
      grid.set(sx + fx2, fork2Y + 1, sz + fz2, snagWhite);
    }
  }

  // 3. Rustic Timber Lakeside Viewing Boardwalk, Railing & Night Spotlights along +Z Foreground Shoreline
  const deckY = shoreY + 1; // 8 (+2.25 m)
  // Main lakeside boardwalk trail (z = 72..76, x = 11..61)
  grid.fillBox(11, shoreY, 72, 61, shoreY, 76, woodDark);
  grid.fillBox(11, deckY, 72, 61, deckY, 76, woodCedar);
  // Cantilevered wooden photography viewing platform jutting gently over the southern shore (z = 67..72, x = 27..45)
  for (const px of [27, 33, 39, 45]) {
    grid.fillBox(px, waterY, 67, px, deckY - 1, 67, woodDark);
  }
  grid.fillBox(27, deckY, 67, 45, deckY, 72, woodAged);
  // Rustic timber railing posts & top handrail along the pondside boardwalk edge
  for (let rx = 11; rx <= 61; rx += 5) {
    const rz = rx >= 27 && rx <= 45 ? 67 : 72;
    grid.fillBox(rx, deckY + 1, rz, rx, deckY + 2, rz, woodDark);
  }
  grid.fillBox(11, deckY + 2, 72, 27, deckY + 2, 72, woodCedar);
  grid.fillBox(45, deckY + 2, 72, 61, deckY + 2, 72, woodCedar);
  grid.fillBox(27, deckY + 2, 67, 45, deckY + 2, 67, woodCedar);
  grid.fillBox(27, deckY + 2, 67, 27, deckY + 2, 72, woodCedar);
  grid.fillBox(45, deckY + 2, 67, 45, deckY + 2, 72, woodCedar);
  // Small timber trail signboard on the right side of the viewing deck
  grid.fillBox(50, deckY + 1, 75, 50, deckY + 3, 75, woodDark);
  grid.fillBox(53, deckY + 1, 75, 53, deckY + 3, 75, woodDark);
  grid.fillBox(50, deckY + 2, 75, 53, deckY + 3, 75, snagBase);

  // Subtle cool-blue & warm winter night spotlights mounted along the +Z viewing shore aimed across the pond!
  for (const [lx, lz, isCool] of [
    [16, 70, true],
    [25, 68, false],
    [31, 66, true],
    [36, 66, true],
    [41, 66, true],
    [47, 68, false],
    [56, 70, true],
    [36, 76, false],
  ] as const) {
    grid.fillBox(lx, shoreY + 1, lz, lx, shoreY + 2, lz, iron);
    grid.set(lx, shoreY + 2, lz - 1, isCool ? spotCool : spotWarm);
  }

  // 4. Lush Hokkaido Silver Birches, Karamatsu Larches (fxMode = 5) & Evergreen Spruces framing Left/Right/Rear Banks
  // (Center -Z corridor x = 22..50 kept completely open toward Mt. Tokachi!)
  const plantSilverBirch = (tx: number, tz: number, totalH: number, r: number) => {
    const trunkH = Math.max(4, totalH - 4);
    const baseY = shoreY + 1;
    for (let dy = 0; dy <= trunkH; dy++) {
      grid.set(tx, baseY + dy, tz, dy % 3 === 1 ? bark : snagWhite);
    }
    const cy = Math.min(topV - 2, baseY + trunkH);
    grid.fillEllipsoid(tx + 0.5, cy + 0.5, tz + 0.5, r, 3.0, r, (_x, y, _z, d2) => {
      if (y > topV) return 0;
      if (y >= cy + 1) return leafLight;
      return d2 > 0.60 && y < cy ? leafDark : leafMid;
    });
  };

  const plantHokkaidoSpruce = (tx: number, tz: number, totalH: number) => {
    const baseY = shoreY + 1;
    const peakY = Math.min(topV, baseY + totalH);
    grid.fillBox(tx, baseY, tz, tx, peakY - 2, tz, bark);
    for (let y = baseY + 3; y <= peakY; y++) {
      const t = (y - (baseY + 3)) / Math.max(1, peakY - (baseY + 3));
      const half = Math.max(0, Math.round((1 - t) * 2.6));
      const mat = y >= peakY - 2 ? sugiLight : y <= baseY + 5 ? sugiDark : sugiMid;
      grid.fillBox(tx - half, y, tz - half, tx + half, y, tz + half, mat);
    }
  };

  // West bank (-X) mixed silver birch / golden karamatsu larch + evergreen spruce forest
  plantSilverBirch(6, 62, 14, 3.5);
  plantHokkaidoSpruce(5, 50, 16); // hits exact topV = 24 (15.00 m!)
  plantSilverBirch(7, 38, 15, 3.8);
  plantHokkaidoSpruce(6, 26, 15);
  plantSilverBirch(9, 14, 14, 3.6);
  plantHokkaidoSpruce(15, 7, 15);

  // East bank (+X) mixed silver birch / golden karamatsu larch + evergreen spruce forest
  plantSilverBirch(66, 62, 14, 3.6);
  plantHokkaidoSpruce(67, 50, 16); // hits exact topV = 24 (15.00 m!)
  plantSilverBirch(65, 37, 15, 3.8);
  plantHokkaidoSpruce(66, 24, 15);
  plantSilverBirch(63, 13, 14, 3.5);
  plantHokkaidoSpruce(56, 7, 15);

  // Foreground outer corner accent birches (outside boardwalk viewing cone)
  plantSilverBirch(6, 77, 12, 3.2);
  plantSilverBirch(66, 77, 12, 3.2);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 17. Enoshima Sea Candle Lighthouse & Samuel Cocking Garden Terrace (60 m, voxelSize = 1.0 m)
// ---------------------------------------------------------------------------

export function buildEnoshimaSeaCandleRaw(): RawVoxelMesh {
  const s = 1.0;
  const skirtV = 4; // -4.00 m cliff plinth foundation skirt
  const nx = 49;    // 49 m E-W Samuel Cocking Garden octagonal cliff terrace
  const nz = 49;    // 49 m N-S
  const topV = skirtV + Math.round(60 / s) - 1; // 60 * 1.0 = 60.00 m exact!
  const ny = topV + 2; // 65
  const icx = Math.floor(nx / 2); // 24
  const icz = Math.floor(nz / 2); // 24
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL_EAST.basaltDark });
  const ishiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const graniteCream = pal.add({ rgb: COL_EAST.graniteCream });
  const white = pal.add({ rgb: COL_EAST.sailWhite });
  const silver = pal.add({ rgb: COL_EAST.sailSilver });
  const steel = pal.add({ rgb: COL_EAST.bridgeSteel });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const glass = pal.add({ rgb: COL_EAST.hotelGlass });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const lawn = pal.add({ rgb: COL_EAST.parkLawn });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const gardenGlow = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.85 });
  // Vivid cyan/violet-blue Shonan-no-Hoseki vertical LED light strands (emit: 1.85 for fxMode = 8!)
  const ledStrand = pal.add({ rgb: COL_EAST.seaCandleLed, emit: 1.85 });
  // Bright cool-white/gold rotating lighthouse beacon lens (emit: 2.3) + always-lit red aviation tip (-3.4)
  const beaconCore = pal.add({ rgb: COL_EAST.seaCandleBeacon, emit: 2.30 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });
  const pineDark = pal.add({ rgb: COL_EAST.pineDark });
  const pineMid = pal.add({ rgb: COL_EAST.pineMid });
  const pineLight = pal.add({ rgb: COL_EAST.pineLight });

  // Helper mapping world elevation m (top surface) to integer voxel index y: voxel y spans [y-4, y-3] m
  const toY = (m: number) => skirtV + Math.round(m) - 1;

  // 1. Octagonal Samuel Cocking Garden Stone & Timber Cliff Terrace (-4 m..+2 m -> y = 0..5)
  fillOctagonY(grid, cx, 0, skirtV - 1, cz, 22.0, basaltDark);       // -4..0 m subterranean cliff rock
  fillOctagonY(grid, cx, skirtV, skirtV, cz, 21.0, ishiMid);         // 0..+1 m cut-stone retaining wall
  fillOctagonY(grid, cx, skirtV + 1, skirtV + 1, cz, 20.5, graniteCream); // +1..+2 m terrace coping rim
  fillOctagonY(grid, cx, skirtV + 1, skirtV + 1, cz, 19.2, woodCedar);    // warm timber boardwalk terrace!
  // Raised inner octagonal lighthouse plaza podium (+2..+3 m -> y = 6) + garden planting beds
  fillOctagonY(grid, cx, toY(3), toY(3), cz, 11.2, graniteCream);
  grid.fillBox(7, toY(2), 7, 14, toY(2), 14, lawn);
  grid.fillBox(nx - 15, toY(2), 7, nx - 8, toY(2), 14, lawn);
  grid.fillBox(7, toY(2), nz - 15, 14, toY(2), nz - 8, lawn);

  // Samuel Cocking Garden Timber Pergola on the -X/+Z terrace flank
  const pgY0 = toY(3); // y = 6
  for (const px of [9, 13, 17]) {
    grid.fillBox(px, pgY0, 35, px, pgY0 + 3, 35, woodAged);
    grid.fillBox(px, pgY0, 40, px, pgY0 + 3, 40, woodAged);
    grid.fillBox(px, pgY0 + 3, 35, px, pgY0 + 3, 40, woodCedar);
  }
  grid.fillBox(9, pgY0 + 3, 35, 17, pgY0 + 3, 35, woodCedar);
  grid.fillBox(9, pgY0 + 3, 40, 17, pgY0 + 3, 40, woodCedar);
  grid.set(13, pgY0 + 2, 37, gardenGlow);

  // Iconic Vermilion Enoshima Shrine Torii Entrance on +X/+Z approach side
  const tx = 36;
  const tz = 37;
  grid.fillBox(tx - 3, pgY0, tz, tx - 3, pgY0 + 5, tz, vermilion);
  grid.fillBox(tx + 3, pgY0, tz, tx + 3, pgY0 + 5, tz, vermilion);
  grid.fillBox(tx - 4, pgY0 + 4, tz, tx + 4, pgY0 + 4, tz, vermilion); // nuki tie beam
  grid.fillBox(tx - 5, pgY0 + 6, tz, tx + 5, pgY0 + 6, tz, vermilion); // kasagi lintel
  grid.fillBox(tx - 5, pgY0 + 7, tz, tx + 5, pgY0 + 7, tz, iron);      // dark cap
  grid.set(tx - 5, pgY0 + 7, tz, vermilion);
  grid.set(tx + 5, pgY0 + 7, tz, vermilion);
  grid.set(tx, pgY0 + 5, tz, gardenGlow);
  // Warm garden lamps flanking the torii approach
  grid.fillBox(tx - 4, pgY0, tz + 2, tx - 4, pgY0 + 1, tz + 2, ishiMid);
  grid.set(tx - 4, pgY0 + 2, tz + 2, gardenGlow);
  grid.fillBox(tx + 4, pgY0, tz + 2, tx + 4, pgY0 + 1, tz + 2, ishiMid);
  grid.set(tx + 4, pgY0 + 2, tz + 2, gardenGlow);

  // Coastal garden trees (seasonal + evergreen coastal pines) framing the outer cliff terrace
  plantSeasonalTree(grid, 10, pgY0, 10, 3, 2.8, 2.2, 2.8, bark, leafDark, leafMid, leafLight);
  plantSeasonalTree(grid, 38, pgY0, 10, 3, 3.0, 2.3, 3.0, bark, leafDark, leafMid, leafLight);
  // Crisp tiered evergreen coastal pines on the outer terrace corners
  for (const [px, pz] of [
    [9, 24],
    [40, 23],
    [22, 9],
  ] as const) {
    grid.fillBox(px, pgY0, pz, px, pgY0 + 3, pz, bark);
    grid.fillBox(px - 2, pgY0 + 3, pz - 2, px + 2, pgY0 + 4, pz + 2, pineDark);
    grid.fillBox(px - 2, pgY0 + 5, pz - 2, px + 2, pgY0 + 5, pz + 2, pineMid);
    grid.fillBox(px - 1, pgY0 + 6, pz - 1, px + 1, pgY0 + 6, pz + 1, pineLight);
  }

  // Ground-level Glazed Entrance Lobby Pavilion (y = 7..10 -> +3..+7 m)
  grid.fillCylinderY(cx, toY(4), toY(7), cz, 6.2, 6.2, glass);
  grid.fillCylinderY(cx, toY(7), toY(7), cz, 6.8, 6.8, white);
  for (let i = 0; i < 8; i++) {
    const ang = (i * TWO_PI) / 8;
    const lx = Math.round(icx + Math.cos(ang) * 5.8);
    const lz = Math.round(icz + Math.sin(ang) * 5.8);
    grid.fillBox(lx, toY(4), lz, lx, toY(6), lz, i % 2 === 0 ? winWarm : steel);
  }

  // 2. Central Cylindrical Glass-Clad Elevator Shaft rising cleanly through the open lattice (y = 7..43)
  const deckY0 = toY(40); // y = 43 (bottom of flared observation deck at 40 m!)
  for (let y = toY(4); y < deckY0; y++) {
    const isRing = y % 6 === 0;
    grid.fillCylinderY(cx, y, y, cz, 2.3, 2.3, isRing ? steel : glass);
    // Warm vertical elevator core accent strips on cardinal faces
    if (y % 4 !== 0) {
      grid.set(icx, y, icz + 2, winWarm);
      grid.set(icx, y, icz - 2, winWarm);
    }
  }

  // 3. Sleek Inverted-Cone Open Steel-Lattice Outer Truss (r = 8 m at base -> 4.5 m at y=26 m -> 9 m at y=40 m!)
  const trussRadiusAtM = (m: number): number => {
    if (m <= 26) {
      const t = clamp01((m - 2) / 24);
      // Graceful inward concave taper from 8.0 m to 4.5 m waist
      return 8.0 - 3.5 * Math.sin(t * Math.PI * 0.5);
    }
    const t = clamp01((m - 26) / 14);
    // Dramatic signature Enoshima Sea Candle inverted-cone outward flare from 4.5 m to 9.0 m!
    return 4.5 + 4.5 * Math.pow(t, 1.35);
  };

  // Horizontal octagonal steel compression rings framing the open lattice cone
  const drawOctRing = (ry: number, rad: number, matId: number) => {
    for (let k = 0; k < 8; k++) {
      const a0 = (k * TWO_PI) / 8;
      const a1 = ((k + 1) * TWO_PI) / 8;
      drawStrut(
        grid,
        Math.round(icx + Math.cos(a0) * rad),
        ry,
        Math.round(icz + Math.sin(a0) * rad),
        Math.round(icx + Math.cos(a1) * rad),
        ry,
        Math.round(icz + Math.sin(a1) * rad),
        0,
        matId,
      );
    }
  };
  for (const rm of [14, 26, 34] as const) {
    drawOctRing(toY(rm), trussRadiusAtM(rm), silver);
  }

  // 8 sleek curved steel-lattice ribs + 3-bay alternating diagonal X-chords (authentic open inverted-cone diagrid!)
  const segMs = [2, 14, 26, 40] as const;
  for (let rib = 0; rib < 8; rib++) {
    const baseAng = (rib * TWO_PI) / 8;
    for (let si = 0; si < segMs.length - 1; si++) {
      const m0 = segMs[si];
      const m1 = segMs[si + 1];
      const r0 = trussRadiusAtM(m0);
      const r1 = trussRadiusAtM(m1);
      const y0 = toY(m0);
      const y1 = toY(m1);
      // Curved meridian steel chord
      drawStrut(
        grid,
        Math.round(icx + Math.cos(baseAng) * r0),
        y0,
        Math.round(icz + Math.sin(baseAng) * r0),
        Math.round(icx + Math.cos(baseAng) * r1),
        y1,
        Math.round(icz + Math.sin(baseAng) * r1),
        0,
        white,
      );
      // Alternating diagonal truss braces spanning cleanly between adjacent ribs
      if (rib % 2 === si % 2) {
        const nextAng = baseAng + TWO_PI / 8;
        drawStrut(
          grid,
          Math.round(icx + Math.cos(baseAng) * r0),
          y0,
          Math.round(icz + Math.sin(baseAng) * r0),
          Math.round(icx + Math.cos(nextAng) * r1),
          y1,
          Math.round(icz + Math.sin(nextAng) * r1),
          0,
          steel,
        );
      }
    }
  }

  // 4. Continuous Glowing Vertical Shonan-no-Hoseki LED Light Strands descending the Inverted Cone (emit: 1.85, fxMode = 8!)
  for (let st = 0; st < 8; st++) {
    const ang = ((st + 0.5) * TWO_PI) / 8;
    const xTop = Math.round(icx + Math.cos(ang) * 8.6);
    const zTop = Math.round(icz + Math.sin(ang) * 8.6);
    const xBot = Math.round(icx + Math.cos(ang) * 10.6);
    const zBot = Math.round(icz + Math.sin(ang) * 10.6);
    // Crisp continuous sloped Shonan Jewel illumination strands from flared observation rim down to terrace
    drawStrut(grid, xTop, deckY0, zTop, xBot, toY(3) + 1, zBot, 0, ledStrand);
  }

  // 5. Circular Panoramic Glass Observation Deck (y = 40..46 m -> yIdx = 43..49, r = 9.0 m) + Sky Deck Guardrail (47 m)
  const deckY1 = toY(46); // y = 49
  // Flared structural underside belly & glowing Shonan LED accent cornice
  grid.fillCylinderY(cx, deckY0, deckY0, cz, 8.2, 8.2, silver);
  grid.fillCylinderY(cx, deckY0 + 1, deckY0 + 1, cz, 9.2, 9.2, white);
  drawOctRing(deckY0 + 1, 9.1, ledStrand);
  // Panoramic 360-degree glass observation hall (y = 45..48 -> 42..45 m) with crisp warm interior band
  grid.fillCylinderY(cx, deckY0 + 2, deckY1 - 1, cz, 8.8, 8.8, glass);
  grid.fillCylinderY(cx, deckY0 + 3, deckY0 + 4, cz, 8.8, 8.8, winWarm);
  // Eight vertical dark-steel structural panoramic mullions evenly around the glass cylinder
  for (let k = 0; k < 8; k++) {
    const a = (k * TWO_PI) / 8;
    const rx = Math.round(icx + Math.cos(a) * 8.6);
    const rz = Math.round(icz + Math.sin(a) * 8.6);
    grid.fillBox(rx, deckY0 + 2, rz, rx, deckY1 - 1, rz, iron);
  }
  // Crisp white overhanging circular roof slab of the observation deck (46 m -> y = 49)
  grid.fillCylinderY(cx, deckY1, deckY1, cz, 9.4, 9.4, white);
  grid.fillCylinderY(cx, deckY1, deckY1, cz, 8.2, 8.2, woodCedar); // warm timber open-air Sky Deck floor!

  // Rooftop Open-Air Sky Deck Perimeter Guardrail (47 m -> y = 50)
  const railY = toY(47); // y = 50
  drawOctRing(railY, 9.0, silver);
  for (let k = 0; k < 8; k++) {
    const a = (k * TWO_PI) / 8;
    grid.set(Math.round(icx + Math.cos(a) * 9.0), railY, Math.round(icz + Math.sin(a) * 9.0), ledStrand);
  }

  // 6. Crisp White Lighthouse Lantern Room, Rotating Beacon Crown (48..59 m) & Red Aviation Tip (60.00 m!)
  // Cylindrical crisp-white lighthouse pedestal drum (48..52 m -> y = 51..55)
  grid.fillCylinderY(cx, toY(48), toY(52), cz, 3.8, 3.8, white);
  // Lighthouse exterior maintenance catwalk gallery ring at 53 m (y = 56)
  grid.fillCylinderY(cx, toY(53), toY(53), cz, 4.6, 4.6, silver);
  grid.fillCylinderY(cx, toY(53), toY(53), cz, 3.6, 3.6, white);
  // Brilliant Rotating Fresnel Beacon Lantern Room (54..57 m -> y = 57..60, emit: 2.3!)
  grid.fillCylinderY(cx, toY(54), toY(57), cz, 2.6, 2.6, beaconCore);
  // Crisp dark steel lantern-room vertical cage mullions framing the blazing beacon lens
  for (const [mx, mz] of [
    [-3, 0],
    [3, 0],
    [0, -3],
    [0, 3],
  ] as const) {
    grid.fillBox(icx + mx, toY(54), icz + mz, icx + mx, toY(57), icz + mz, iron);
  }
  // White domed lighthouse cupola cap (58..59 m -> y = 61..62)
  grid.fillCylinderY(cx, toY(58), toY(58), cz, 3.2, 3.2, white);
  grid.fillCylinderY(cx, toY(59), toY(59), cz, 1.8, 1.8, white);
  // Always-lit red aviation warning beacon crowning exact 60.00 m (topV = 63, signedEmit = -3.4!)
  grid.set(icx, topV, icz, beaconRed);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 18. Kamikochi Kappa-bashi Suspension Bridge, Azusa River & Karamatsu Groves (18 m, voxelSize = 0.65 m)
// ---------------------------------------------------------------------------

export function buildKamikochiKappaBridgeRaw(): RawVoxelMesh {
  const s = 0.65;
  const skirtV = 5; // -3.25 m glacial riverbed skirt
  const nx = 93;    // 60.45 m E-W along the glacial Azusa River
  const nz = 97;    // 63.05 m N-S across river & wooded banks (36 m Kappa-bashi span!)
  const topV = skirtV + Math.round(18 / s) - 1; // 28 * 0.65 = 18.20 m (+1.11%)
  const ny = topV + 2; // 34
  const icx = Math.floor(nx / 2); // 46
  const icz = Math.floor(nz / 2); // 48
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const basaltDark = pal.add({ rgb: COL_EAST.basaltDark });
  const ishiDark = pal.add({ rgb: COL_EAST.ishigakiDark });
  const ishiMid = pal.add({ rgb: COL_EAST.ishigakiMid });
  const graniteLight = pal.add({ rgb: COL_EAST.alpineGraniteLight });
  const graniteMid = pal.add({ rgb: COL_EAST.alpineGraniteMid });
  const gravel = pal.add({ rgb: COL_EAST.gravelPath });
  const earth = pal.add({ rgb: COL_EAST.earthRampart });
  const lawn = pal.add({ rgb: COL_EAST.parkLawn });
  // Crystal emerald-turquoise glacial Azusa River (strictly isWaterSurface: r<=0.055, b<=0.25, g/b in [0.75..1.15])
  const riverCenter = pal.add({ rgb: COL_EAST.azusaRiverCenter });
  const riverEdge = pal.add({ rgb: COL_EAST.azusaRiverEdge });
  // Pale larch suspension bridge & warm alpine Kamikochi lodges
  const woodPale = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const roofSlate = pal.add({ rgb: VOXEL_PALETTE.slateRoof });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const steel = pal.add({ rgb: COL_EAST.bridgeSteel });
  const iron = pal.add({ rgb: COL_EAST.ironDark });
  const shojiWarm = pal.add({ rgb: COL_EAST.shojiWarm, emit: 1.65 });
  const lodgeLamp = pal.add({ rgb: COL_EAST.gasAmber, emit: 1.90 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  // Golden Karamatsu larches (fxMode = 5 seasonal!) & evergreen subalpine spruces
  const leafDark = pal.add({ rgb: COL_EAST.foliageDark });
  const leafMid = pal.add({ rgb: COL_EAST.foliageMid });
  const leafLight = pal.add({ rgb: COL_EAST.foliageLight });
  const sugiDark = pal.add({ rgb: COL_EAST.sugiDark });
  const sugiMid = pal.add({ rgb: COL_EAST.sugiMid });
  const sugiLight = pal.add({ rgb: COL_EAST.sugiLight });

  const waterY = skirtV; // 5 (0.0..+0.65 m glacial Azusa River surface)
  const bankY = skirtV + 2; // 7 (+1.30 m alpine riverbank trails & lodge terraces)

  // 1. Subterranean Foundation Skirt, Curved Emerald-Turquoise Azusa River & Pale Alpine Granite Gravel Bars
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, basaltDark);

  const riverCenterZ = (x: number): number => icz + Math.sin((x - icx) * 0.055) * 4.2;
  const riverHalfW = (x: number): number => 17.5 + Math.cos((x - icx) * 0.07) * 2.2;

  for (let x = 1; x <= nx - 2; x++) {
    const rcz = riverCenterZ(x);
    const rhw = riverHalfW(x);
    for (let z = 1; z <= nz - 2; z++) {
      const dist = Math.abs(z - rcz);
      // Exposed pale alpine granite gravel braid bar upstream on -X side!
      const onGravelBar = Math.hypot((x - 22) / 11.5, (z - (rcz - 8)) / 3.8) < 1.0;
      if (dist < rhw - 3.0 && !onGravelBar) {
        grid.set(x, waterY, z, riverCenter);
      } else if (dist < rhw && !onGravelBar) {
        grid.set(x, waterY, z, riverEdge);
      } else if (onGravelBar || dist < rhw + 3.2) {
        // Pale alpine granite gravel beach & smooth riverbed cobbles
        const mat = (x + z) % 4 === 0 ? graniteMid : graniteLight;
        grid.set(x, waterY, z, mat);
        if (!onGravelBar && dist >= rhw + 1.5) {
          grid.set(x, waterY + 1, z, gravel);
        }
      } else {
        // Elevated wooded riverbank terrace (central -Z Hotaka sightline stays low & clear!)
        grid.fillBox(x, waterY, z, x, bankY - 1, z, ishiDark);
        const onTrail = dist < rhw + 8.5 || Math.abs(x - icx) <= 4;
        grid.set(x, bankY, z, onTrail ? gravel : dist < rhw + 11.5 ? earth : lawn);
      }
    }
  }

  // Scattered pale alpine granite river stones along both shores & upstream gravel bar
  for (const [rx, rz] of [
    [16, 39],
    [25, 42],
    [33, 33],
    [37, 65],
    [57, 32],
    [64, 61],
    [76, 37],
    [78, 60],
    [20, 62],
  ] as const) {
    grid.fillBox(rx - 1, waterY + 1, rz - 1, rx + 1, waterY + 1, rz + 1, graniteLight);
    grid.set(rx, waterY + 2, rz, graniteMid);
  }

  // 2. Iconic 36.6 m Pale-Larch Wooden Suspension Bridge (`Kappa-bashi`) spanning along Z!
  const brZ0 = 21; // North pylon/abutment bank
  const brZ1 = 75; // South pylon/abutment bank (55 voxels * 0.65 m = 35.75 m ~ 36.6 m!)
  const pylonZN = 23;
  const pylonZS = 73;
  const deckBaseY = bankY + 1; // 8 (+1.95 m above river)
  const pylonTopY = bankY + 12; // 19 (+9.10 m portal top!)

  // Cut-stone riverbank bridge abutments & cable anchor blocks
  grid.fillBox(icx - 4, waterY, brZ0 - 1, icx + 4, deckBaseY, brZ0 + 2, ishiMid);
  grid.fillBox(icx - 4, waterY, brZ1 - 2, icx + 4, deckBaseY, brZ1 + 1, ishiMid);
  // Concrete/stone backstay cable anchor blocks embedded in both banks
  for (const az of [pylonZN - 7, pylonZS + 7]) {
    grid.fillBox(icx - 4, bankY, az - 1, icx - 2, bankY + 2, az + 1, ishiMid);
    grid.fillBox(icx + 2, bankY, az - 1, icx + 4, bankY + 2, az + 1, ishiMid);
  }

  // Twin Pale-Larch H-Frame Portal Pylons on North & South Riverbanks!
  for (const pz of [pylonZN, pylonZS]) {
    // Main twin pale-timber portal columns (`x = icx - 3` and `icx + 3`)
    grid.fillBox(icx - 3, bankY, pz, icx - 3, pylonTopY, pz, woodPale);
    grid.fillBox(icx + 3, bankY, pz, icx + 3, pylonTopY, pz, woodPale);
    // Double horizontal pale-larch portal cross-beams + dark steel cable saddles
    grid.fillBox(icx - 3, pylonTopY - 3, pz, icx + 3, pylonTopY - 3, pz, woodPale);
    grid.fillBox(icx - 3, pylonTopY - 1, pz, icx + 3, pylonTopY - 1, pz, woodPale);
    grid.set(icx - 3, pylonTopY, pz, steel);
    grid.set(icx + 3, pylonTopY, pz, steel);
    // Subtle dark timber diagonal portal knee braces
    grid.set(icx - 2, pylonTopY - 4, pz, woodCedar);
    grid.set(icx + 2, pylonTopY - 4, pz, woodCedar);
    // Warm wooden bridgehead approach lanterns
    grid.fillBox(icx - 5, bankY + 1, pz, icx - 5, bankY + 3, pz, woodDark);
    grid.set(icx - 5, bankY + 4, pz, lodgeLamp);
    grid.fillBox(icx + 5, bankY + 1, pz, icx + 5, bankY + 3, pz, woodDark);
    grid.set(icx + 5, bankY + 4, pz, lodgeLamp);
  }

  // Cambered Pale-Larch Suspension Deck, Timber Railings, Catenary Steel Cables & Vertical Hanger Rods!
  const mainSpan = pylonZS - pylonZN; // 50 voxels
  for (let z = brZ0; z <= brZ1; z++) {
    const uDeck = clamp01((z - brZ0) / (brZ1 - brZ0));
    const camber = Math.round(Math.sin(uDeck * Math.PI) * 1.2);
    const dy = deckBaseY + camber;
    // Pale-larch wooden pedestrian plank deck
    grid.fillBox(icx - 2, dy, z, icx + 2, dy, z, woodPale);
    // Side timber curb stringers + wooden safety railings
    grid.set(icx - 3, dy, z, woodCedar);
    grid.set(icx + 3, dy, z, woodCedar);
    grid.set(icx - 3, dy + 1, z, woodPale);
    grid.set(icx + 3, dy + 1, z, woodPale);

    // Gracefully dipping catenary steel suspension cables between the twin portal pylons!
    if (z >= pylonZN && z <= pylonZS) {
      const u = (z - pylonZN) / mainSpan; // 0..1
      const c = 2 * u - 1;                // -1..+1
      // Authentic parabolic catenary dipping from pylonTopY (19) down to mid-span y = 12!
      const cableY = Math.round(12 + (pylonTopY - 12) * c * c);
      grid.set(icx - 3, cableY, z, iron);
      grid.set(icx + 3, cableY, z, iron);
      // Crisp vertical steel hanger rods connecting catenary cables cleanly to the deck every 5 voxels
      if ((z - pylonZN) % 5 === 0 && z > pylonZN && z < pylonZS) {
        for (let hy = dy + 2; hy < cableY; hy++) {
          grid.set(icx - 3, hy, z, steel);
          grid.set(icx + 3, hy, z, steel);
        }
      }
    }
  }
  // Angled steel backstay tension cables running from pylon saddles down into the riverbank anchor blocks
  for (const sx of [-3, 3]) {
    drawStrut(grid, icx + sx, pylonTopY, pylonZN, icx + sx, bankY + 2, pylonZN - 7, 0, iron);
    drawStrut(grid, icx + sx, pylonTopY, pylonZS, icx + sx, bankY + 2, pylonZS + 7, 0, iron);
  }

  // 3. Warm Alpine Wooden Kamikochi Lodges & Riverside Viewing Decks (strictly on FLANKS, clear of -Z peak sightline!)
  const buildAlpineLodge = (x0: number, x1: number, z0: number, z1: number, deckSide: -1 | 1) => {
    const wallY0 = bankY + 1; // 8
    const wallTop = wallY0 + 6; // 14 (cozy 2-story alpine lodge)
    const midZ = Math.round((z0 + z1) * 0.5);
    const halfD = Math.floor((z1 - z0) * 0.5);
    // Stone foundation + warm cedar-and-plaster mountain chalet walls
    grid.fillBox(x0, wallY0, z0, x1, wallY0, z1, ishiMid);
    grid.fillBox(x0, wallY0 + 1, z0, x1, wallY0 + 3, z1, woodCedar);
    grid.fillBox(x0, wallY0 + 4, z0, x1, wallTop, z1, plaster);
    // Horizontal dark-timber alpine beams & corner posts
    grid.fillBox(x0, wallY0 + 3, z0, x1, wallY0 + 3, z1, woodDark);
    grid.fillBox(x0, wallTop, z0, x1, wallTop, z1, woodDark);
    // Warm glowing lodge windows facing the river & bridge!
    const riverFaceZ = deckSide > 0 ? z1 : z0;
    for (let wx = x0 + 3; wx <= x1 - 3; wx += 4) {
      grid.fillBox(wx, wallY0 + 1, riverFaceZ, wx + 1, wallY0 + 2, riverFaceZ, shojiWarm);
      grid.fillBox(wx, wallY0 + 4, riverFaceZ, wx + 1, wallY0 + 5, riverFaceZ, shojiWarm);
    }
    // Warm cantilevered wooden riverside cafe viewing deck & warm lamps
    const dZ0 = deckSide > 0 ? z1 + 1 : z0 - 4;
    const dZ1 = deckSide > 0 ? z1 + 4 : z0 - 1;
    grid.fillBox(x0 - 1, bankY, dZ0, x1 + 1, bankY, dZ1, woodAged);
    const railZ = deckSide > 0 ? dZ1 : dZ0;
    grid.fillBox(x0 - 1, bankY + 1, railZ, x1 + 1, bankY + 1, railZ, woodPale);
    grid.set(x0, bankY + 2, railZ, lodgeLamp);
    grid.set(x1, bankY + 2, railZ, lodgeLamp);
    // Steeply pitched dark-shingle alpine gabled roof (ridge running along X)
    const roofBase = wallTop + 1;
    const roofH = 5;
    for (let l = 0; l < roofH; l++) {
      const rz = Math.max(1, halfD + 1 - Math.round((l / (roofH - 1)) * halfD));
      const y = roofBase + l;
      grid.fillBox(x0 - 1, y, midZ - rz, x1 + 1, y, midZ + rz, l === roofH - 1 ? roofRidge : roofSlate);
      if (rz > 1) {
        grid.fillBox(x0, y, midZ - rz + 1, x0, y, midZ + rz - 1, plaster);
        grid.fillBox(x1, y, midZ - rz + 1, x1, y, midZ + rz - 1, plaster);
      }
    }
    grid.fillBox(x0 - 1, roofBase + roofH, midZ, x1 + 1, roofBase + roofH, midZ, roofRidge);
    // Stone alpine hearth chimney
    grid.fillBox(x0 + 3, roofBase + 2, midZ - 1, x0 + 4, roofBase + roofH + 2, midZ, ishiMid);
  };

  // North-West Bank Alpine Lodge (facing +Z river, well west of central -Z Hotaka sightline!)
  buildAlpineLodge(13, 30, 8, 18, 1);
  // South-East Bank Alpine Lodge (facing -Z river & Hotaka peaks)
  buildAlpineLodge(61, 79, 79, 89, -1);

  // Rustic wooden riverside photographer's viewing deck on the South-West bank (facing Kappa-bashi & Hotaka!)
  grid.fillBox(18, bankY, 75, 34, bankY, 80, woodAged);
  grid.fillBox(18, bankY + 1, 75, 34, bankY + 1, 75, woodPale);
  grid.set(19, bankY + 2, 75, lodgeLamp);
  grid.set(33, bankY + 2, 75, lodgeLamp);

  // 4. Tall Golden Karamatsu Larch Groves (fxMode = 5) & Dark Subalpine Spruces framing the FLANKS!
  // (Central -Z corridor x = 33..59, z < 23 kept 100% OPEN so real-DEM Hotaka Peaks soar unobstructed!)
  const plantKaramatsuLarch = (tx: number, tz: number, peakY: number) => {
    const baseY = bankY + 1;
    const topL = Math.min(topV, peakY);
    grid.fillBox(tx, baseY, tz, tx, topL - 2, tz, bark);
    for (let y = baseY + 5; y <= topL; y++) {
      const t = (y - (baseY + 5)) / Math.max(1, topL - (baseY + 5));
      const half = Math.max(0, Math.round((1 - Math.pow(t, 0.85)) * 3.2));
      const mat = y >= topL - 3 ? leafLight : y <= baseY + 8 ? leafDark : leafMid;
      grid.fillBox(tx - half, y, tz - half, tx + half, y, tz + half, mat);
    }
  };

  const plantAlpineSpruce = (tx: number, tz: number, peakY: number) => {
    const baseY = bankY + 1;
    const topS = Math.min(topV, peakY);
    grid.fillBox(tx, baseY, tz, tx, topS - 2, tz, bark);
    for (let y = baseY + 4; y <= topS; y++) {
      const t = (y - (baseY + 4)) / Math.max(1, topS - (baseY + 4));
      const half = Math.max(0, Math.round((1 - t) * 2.8));
      const mat = y >= topS - 3 ? sugiLight : y <= baseY + 7 ? sugiDark : sugiMid;
      grid.fillBox(tx - half, y, tz - half, tx + half, y, tz + half, mat);
    }
  };

  // West bank (-X) tall golden Karamatsu larches & subalpine spruces (up to exact topV = 32 -> 18.20 m!)
  plantKaramatsuLarch(7, 14, topV);     // 18.20 m golden larch sentinel!
  plantAlpineSpruce(7, 26, topV - 2);
  plantKaramatsuLarch(26, 25, topV - 4);
  plantAlpineSpruce(8, 72, topV - 1);
  plantKaramatsuLarch(12, 86, topV - 2);
  plantKaramatsuLarch(28, 88, topV - 3);

  // East bank (+X) tall golden Karamatsu larches & subalpine spruces
  plantKaramatsuLarch(65, 11, topV);    // 18.20 m golden larch sentinel!
  plantAlpineSpruce(76, 13, topV - 2);
  plantKaramatsuLarch(84, 21, topV - 1);
  plantAlpineSpruce(68, 22, topV - 4);
  plantKaramatsuLarch(85, 72, topV - 2);
  plantAlpineSpruce(86, 86, topV - 1);
  plantKaramatsuLarch(55, 84, topV - 4);

  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 19. Tokyo Metropolitan Government Building No. 1 (東京都庁第一本庁舎, 243.4 m)
// ---------------------------------------------------------------------------

/**
 * Kenzo Tange's 1991 Postmodern Gothic-inspired twin towers in Nishi-Shinjuku:
 * - Stepped 7-story granite podium & Eastern Citizens' Plaza (`都民広場`) colonnade
 * - Microchip tartan pale-granite & charcoal-granite structural grid over reflective blue glass
 * - Dramatic 33F split into North & South cathedral towers framing a 20 m open sky canyon
 * - Illuminated 45F Panorama Observatory wrap-around galleries, stepped crowns & twin ruby beacons
 * Exact 244.0 m height (surveyed 243.4 m), strictly orthogonal greedy-meshed faces.
 */
export function buildTokyoMetroGovRaw(): RawVoxelMesh {
  const s = 2.0;
  const nx = 44;
  const ny = 128;
  const nz = 60;
  const skirtV = 4;
  const groundY = skirtV; // y = 4 -> 0 m local ground
  const cx = 20;
  const cz = 30;
  const topV = groundY + 121; // 125 -> top face at 244.0 m (surveyed: 243.4 m)

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();

  const granitePale = pal.add({ rgb: [0.46, 0.455, 0.435] });
  const graniteLight = pal.add({ rgb: [0.56, 0.55, 0.52] });
  const graniteDark = pal.add({ rgb: [0.145, 0.15, 0.165] });
  const granitePlaza = pal.add({ rgb: [0.34, 0.335, 0.32] });
  const plazaDark = pal.add({ rgb: [0.19, 0.195, 0.205] });
  const glassBlue = pal.add({ rgb: [0.042, 0.072, 0.118] });
  const winWarm = pal.add({ rgb: [1.0, 0.72, 0.34], emit: 1.55 });
  const winCool = pal.add({ rgb: [0.84, 0.90, 1.0], emit: 1.35 });
  const obsGlow = pal.add({ rgb: [1.0, 0.84, 0.54], emit: 1.85 });
  const crownUplight = pal.add({ rgb: [0.96, 0.82, 0.58], emit: 1.55 });
  const plazaLamp = pal.add({ rgb: [1.0, 0.78, 0.42], emit: 1.65 });
  const steelDark = pal.add({ rgb: [0.08, 0.088, 0.10] });
  const rubyBeacon = pal.add({ rgb: [1.0, 0.10, 0.08], emit: 3.4, alwaysLit: true });
  const bark = pal.add({ rgb: [0.15, 0.10, 0.06] });
  const leafMid = pal.add({ rgb: [0.10, 0.24, 0.07] });
  const leafLight = pal.add({ rgb: [0.16, 0.33, 0.10] });

  // 1. Buried granite skirt (-8 m) + Shinjuku Citizens' Plaza (`都民広場`, +X side)
  grid.fillBox(7, 0, 4, 31, groundY - 1, 55, graniteDark);
  grid.fillBox(5, groundY, 4, 41, groundY, 55, granitePlaza);
  // Subtle curved/stepped granite paving rings & eastern semi-circular plaza colonnade (+X)
  for (let z = 8; z <= 51; z++) {
    const dz = (z - cz) / 22;
    const arcX = Math.round(32 + Math.sqrt(Math.max(0, 1 - dz * dz)) * 9);
    grid.fillBox(31, groundY, z, arcX, groundY, z, plazaDark);
    if (z % 4 === 0 && arcX >= 36) {
      grid.fillBox(arcX, groundY + 1, z, arcX, groundY + 4, z, granitePale);
      if (z % 8 === 0) grid.set(arcX - 1, groundY + 2, z, plazaLamp);
    }
    if (arcX >= 35) {
      grid.set(arcX, groundY + 5, z, graniteLight);
    }
  }
  // Zelkova street trees bordering Shinjuku Central Park along the West avenue (-X)
  for (const tz of [8, 18, 28, 38, 48]) {
    grid.fillBox(5, groundY + 1, tz, 5, groundY + 2, tz, bark);
    grid.fillBox(4, groundY + 3, tz - 1, 6, groundY + 4, tz + 1, leafMid);
    grid.set(5, groundY + 5, tz, leafLight);
  }
  // Warm plaza entrance lamps
  for (const lz of [12, 23, 36, 47]) {
    grid.fillBox(30, groundY + 1, lz, 30, groundY + 2, lz, steelDark);
    grid.set(30, groundY + 3, lz, plazaLamp);
  }

  // Helper: carve Kenzo Tange's signature microchip tartan granite & glass facade onto a vertical box
  // Uses grouped 3-voxel vertical window bands and 4-voxel granite piers so greedy meshing stays lean (< 10k tris).
  const dressTangeFacade = (
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    y0: number,
    y1: number,
    obsY0 = -1,
    obsY1 = -1,
  ) => {
    grid.fillBox(x0, y0, z0, x1, y1, z1, granitePale);
    for (let y = y0; y <= y1; y++) {
      const relY = y - y0;
      const isBand = relY % 6 === 0;
      const bandRow = Math.floor(relY / 6);
      const isObs = y >= obsY0 && y <= obsY1;
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const onX = x === x0 || x === x1;
          const onZ = z === z0 || z === z1;
          if (!onX && !onZ) continue;
          // Bold vertical granite corner piers
          const cornerX = x <= x0 + 1 || x >= x1 - 1;
          const cornerZ = z <= z0 + 1 || z >= z1 - 1;
          if (cornerX && cornerZ) {
            grid.set(x, y, z, isBand ? graniteLight : granitePale);
            continue;
          }
          if (isObs) {
            const rib = (onX && (z - z0) % 4 === 0) || (onZ && (x - x0) % 4 === 0);
            grid.set(x, y, z, rib ? graniteDark : obsGlow);
            continue;
          }
          if (isBand) {
            grid.set(x, y, z, graniteDark);
            continue;
          }
          // Vertical microchip granite piers every 4 voxels (3-voxel wide continuous curtain glass bays!)
          const along = onX ? z - z0 : x - x0;
          const vRib = along % 4 === 0;
          if (vRib) {
            grid.set(x, y, z, graniteLight);
          } else {
            const bayIdx = Math.floor(along / 4);
            const h = hash2i(bayIdx * 11 + (onX ? x : z) * 5, bandRow);
            const mat =
              h > 0.78 ? winWarm :
              h > 0.62 ? winCool :
              glassBlue;
            grid.set(x, y, z, mat);
          }
        }
      }
    }
  };

  // 2. Monumental 7-Story Podium (y = 5..19, 0..30 m) with grand central glowing portal atrium
  dressTangeFacade(8, 29, 4, 55, groundY + 1, groundY + 15);
  // Central East-West ceremonial breezeway portal beneath the twin shaft
  grid.fillBox(8, groundY + 1, 26, 29, groundY + 8, 33, glassBlue);
  grid.fillBox(8, groundY + 1, 27, 29, groundY + 7, 32, obsGlow);
  grid.fillBox(8, groundY + 9, 25, 29, groundY + 10, 34, graniteLight);
  // Podium roof terrace cornice
  grid.fillBox(8, groundY + 16, 4, 29, groundY + 16, 55, graniteDark);

  // 3. Unified Core Shaft (y = 21..78, 32..148 m, 8F..32F) with classic Tange stepped setbacks
  dressTangeFacade(10, 27, 5, 54, groundY + 17, groundY + 42);
  grid.fillBox(10, groundY + 43, 5, 27, groundY + 43, 54, graniteDark);
  // Mid-shaft setback (20F..26F)
  dressTangeFacade(10, 27, 7, 52, groundY + 44, groundY + 62);
  grid.fillBox(10, groundY + 63, 7, 27, groundY + 63, 52, graniteDark);
  // Upper-unified bridge section (27F..32F) before twin split
  dressTangeFacade(11, 26, 8, 51, groundY + 64, groundY + 74);
  grid.fillBox(11, groundY + 75, 8, 26, groundY + 75, 51, graniteDark);

  // Signature central East/West vertical spine bay relief on the unified shaft (continuous greedy piers)
  grid.fillBox(9, groundY + 17, 27, 9, groundY + 74, 32, graniteLight);
  grid.fillBox(28, groundY + 17, 27, 28, groundY + 74, 32, graniteLight);
  for (let y = groundY + 17; y <= groundY + 74; y += 6) {
    grid.fillBox(9, y, 27, 9, y, 32, graniteDark);
    grid.fillBox(28, y, 27, 28, y, 32, graniteDark);
  }

  // 4. Twin Gothic-Inspired Cathedral Towers (y = 80..118, 150..228 m, 33F..48F)
  // Separated by an iconic open 20 m central sky canyon (z = 25..34)
  const buildTwinTower = (tz0: number, tz1: number) => {
    const tMidZ = Math.round((tz0 + tz1) * 0.5);
    const tMidX = 18;
    // Lower & mid twin shaft (33F..48F) with 45F Panorama Observatory ribbon at y = 104..107
    dressTangeFacade(11, 26, tz0, tz1, groundY + 76, groundY + 110, groundY + 100, groundY + 103);
    // Bold vertical Gothic granite corner buttresses flanking each twin tower
    for (const bx of [11, 26]) {
      for (const bz of [tz0, tz1]) {
        grid.fillBox(bx, groundY + 76, bz, bx, groundY + 112, bz, graniteLight);
      }
    }
    // Stepped Gothic crown turrets (y = 115..123, 222..238 m) + warm crown uplighting
    grid.fillBox(12, groundY + 111, tz0 + 1, 25, groundY + 114, tz1 - 1, granitePale);
    // Glowing architectural crown frieze just below stepped gable
    grid.fillBox(12, groundY + 112, tz0 + 1, 25, groundY + 112, tz1 - 1, crownUplight);
    grid.fillBox(13, groundY + 112, tz0 + 2, 24, groundY + 112, tz1 - 2, graniteDark);
    // Upper stepped cathedral crown tiers
    grid.fillBox(13, groundY + 115, tz0 + 2, 24, groundY + 117, tz1 - 2, graniteLight);
    grid.fillBox(14, groundY + 118, tz0 + 4, 23, groundY + 119, tz1 - 4, granitePale);
    grid.fillBox(16, groundY + 120, tMidZ - 2, 21, groundY + 120, tMidZ + 2, graniteDark);
    // Twin spire mast + ruby aviation beacon at exact 244.0 m (topV = 126)
    grid.fillBox(tMidX, groundY + 121, tMidZ, tMidX + 1, topV - 1, tMidZ, steelDark);
    grid.set(tMidX, topV, tMidZ, rubyBeacon);
    grid.set(tMidX + 1, topV, tMidZ, rubyBeacon);
  };

  buildTwinTower(8, 24);  // North Tower (北展望室)
  buildTwinTower(35, 51); // South Tower (南展望室)

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}
