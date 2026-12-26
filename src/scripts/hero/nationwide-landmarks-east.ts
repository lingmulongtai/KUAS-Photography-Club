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

  const red109 = pal.add({ rgb: COL_EAST.shibuya109Red, emit: 2.1 });
  const neonCyan = pal.add({ rgb: COL_EAST.neonCyan, emit: 1.92 });
  const neonMagenta = pal.add({ rgb: COL_EAST.neonMagenta, emit: 1.92 });
  const neonGold = pal.add({ rgb: COL_EAST.neonGold, emit: 1.88 });
  const neonEmerald = pal.add({ rgb: COL_EAST.neonEmerald, emit: 1.88 });
  const neonWhite = pal.add({ rgb: COL_EAST.neonWhite, emit: 2.0 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.48 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.15 });
  const headlight = pal.add({ rgb: VOXEL_PALETTE.headlight, emit: 2.1 });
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
