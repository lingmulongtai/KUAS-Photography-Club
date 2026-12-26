/**
 * Dedicated Web Worker & pure voxel sculpt engine for Nationwide Japan Landmarks (20 iconic monuments).
 *
 * - Runs heavy DenseVoxelGrid sculpting + `hollow()` + Greedy Meshing off the main thread
 *   and transfers flat Float32Array / Uint32Array buffers zero-copy back to `nationwide-landmarks.ts`.
 * - Safely exports `buildNationwideLandmarkRaw()` & `collectRawVoxelMeshTransferables()` as pure
 *   functions for Node.js unit tests and synchronous fallback when `Worker` is unavailable.
 */

import {
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  mergeRawVoxelMeshes,
} from './voxel/voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel/voxel-palette.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel/voxel-types.ts';

export type NationwideLandmarkId =
  | 'tokyo-skytree'
  | 'tokyo-tower'
  | 'rainbow-bridge'
  | 'yokohama-landmark'
  | 'nagoya-castle'
  | 'sapporo-tv-tower'
  | 'sendai-trust-tower'
  | 'itsukushima-torii'
  | 'fukuoka-tower'
  | 'shuri-castle'
  | 'shibuya-scramble'
  | 'cosmo-clock-21'
  | 'fuji-tv-odaiba'
  | 'goryokaku-tower'
  | 'itsukushima-shrine'
  | 'chureito-pagoda'
  | 'kawaguchiko-lawson'
  | 'hakone-heiwa-torii'
  | 'fuji-honcho-street'
  | 'fuji-shinkansen-viaduct';

export type NationwideLandmarkWorkerRequest = {
  type: 'build';
  reqId: number;
  id: NationwideLandmarkId;
};

export type NationwideLandmarkWorkerResponse =
  | {
      type: 'result';
      reqId: number;
      id: NationwideLandmarkId;
      mesh: RawVoxelMesh;
    }
  | {
      type: 'error';
      reqId: number;
      id: NationwideLandmarkId;
      error: string;
    };

// ---------------------------------------------------------------------------
// Shared Voxel Sculpting Helpers (strictly orthogonal Option-B faces)
// ---------------------------------------------------------------------------

const SQRT3_OVER_2 = Math.sqrt(3) * 0.5;
const TWO_PI = Math.PI * 2;

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

function smoothstep01(t: number): number {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
}

/** Normalized equilateral-triangle distance ratio (`<= 1` inside, vertex pointing `-Z`). */
function equilateralTriRatio(dx: number, dz: number, circumR: number): number {
  const inR = Math.max(0.5, circumR * 0.5);
  const d0 = dz;
  const d1 = SQRT3_OVER_2 * dx - 0.5 * dz;
  const d2 = -SQRT3_OVER_2 * dx - 0.5 * dz;
  return Math.max(d0, d1, d2) / inR;
}

/** Normalized regular-pentagon distance ratio (`<= 1` inside, vertex pointing `-Z`). */
function pentagonRatio(dx: number, dz: number, circumR: number): number {
  const inR = Math.max(0.5, circumR * Math.cos(Math.PI / 5));
  let maxD = -Infinity;
  for (let i = 0; i < 5; i++) {
    // Outward face normals of a pentagon with apex at (0, -R)
    const ang = -Math.PI * 0.5 + (i + 0.5) * (TWO_PI / 5);
    const d = dx * Math.cos(ang) + dz * Math.sin(ang);
    if (d > maxD) maxD = d;
  }
  return maxD / inR;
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
  // Straight-edge interpolation in polar radius between inner valley and outer tip
  const limitR = innerR + (outerR - innerR) * Math.pow(u, 1.25);
  return r / Math.max(0.5, limitR);
}

/** Deterministic integer hash in `[0, 1)` for subtle window patterns without noisy voxel fragmentation. */
function hash2i(a: number, b: number): number {
  let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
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
  opts?: { ridgeLenRatio?: number; skipRidge?: boolean; cornerFlare?: number; shrinkEnd?: number },
): void {
  const count = Math.max(2, Math.round(layers));
  const ridgeLenRatio = opts?.ridgeLenRatio ?? 0.42;
  const skipRidge = opts?.skipRidge ?? false;
  const cornerFlare = opts?.cornerFlare ?? 1;
  const shrinkEnd = opts?.shrinkEnd ?? (skipRidge ? 0.36 : 0.88);

  for (let l = 0; l < count; l++) {
    const t = l / Math.max(1, count - 1);
    const shrink = 1 - Math.pow(t, 0.85) * shrinkEnd;
    const rx = Math.max(skipRidge ? 1 : Math.max(1, halfW * ridgeLenRatio), halfW * Math.max(ridgeLenRatio, shrink));
    const rz = Math.max(0.8, halfD * shrink);
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    // Highlight hip ridges along the 4 diagonal corners
    if (l > 0) {
      grid.set(x0, y, z0, ridgeMat);
      grid.set(x1, y, z0, ridgeMat);
      grid.set(x0, y, z1, ridgeMat);
      grid.set(x1, y, z1, ridgeMat);
    }

    // Face-connected horizontal corner eave kick-outs on lowest course
    if (cornerFlare > 0 && l === 0) {
      for (const [sx, dx] of [[x0, -1], [x1, 1]] as const) {
        for (const [sz, dz] of [[z0, -1], [z1, 1]] as const) {
          grid.set(sx + dx, y, sz, roofMat);
          grid.set(sx, y, sz + dz, roofMat);
          grid.set(sx + dx, y, sz + dz, ridgeMat);
        }
      }
    }
  }

  if (skipRidge) return;
  const topY = yBase + count;
  const ridgeHalfX = Math.max(1, Math.round(halfW * ridgeLenRatio));
  const rx0 = Math.round(cx - ridgeHalfX);
  const rx1 = Math.round(cx + ridgeHalfX);
  const rzc = Math.round(cz);
  grid.fillBox(rx0, topY, rzc, rx1, topY, rzc, ridgeMat);
}

/** Draw a stepped 3D line between two voxel centers using a `radius` cube brush (0 = 1x1x1 voxel). */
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

// ---------------------------------------------------------------------------
// Landmark Palette Colors (HDR-calibrated linear RGB for ENV_GLSL / ACES)
// ---------------------------------------------------------------------------

const COL = {
  // Tokyo Skytree "Skytree White" (aijiro pale indigo-porcelain tint)
  skytreeWhite: [0.47, 0.51, 0.56] as LinearRGB,
  skytreeSteel: [0.27, 0.31, 0.37] as LinearRGB,
  skytreeDark: [0.11, 0.13, 0.17] as LinearRGB,
  skytreeIkiCyan: [0.16, 0.80, 1.0] as LinearRGB,
  skytreeMiyabiPurple: [0.60, 0.24, 1.0] as LinearRGB,
  skytreeCrownWhite: [0.82, 0.92, 1.0] as LinearRGB,

  // Tokyo Tower International Orange & White + Landmark Light Amber
  intlOrange: [0.68, 0.125, 0.022] as LinearRGB,
  intlOrangeShade: [0.48, 0.08, 0.014] as LinearRGB,
  towerWhite: [0.54, 0.54, 0.52] as LinearRGB,
  towerWarmGlow: [1.0, 0.50, 0.12] as LinearRGB,

  // Rainbow Bridge
  bridgeWhite: [0.52, 0.53, 0.55] as LinearRGB,
  bridgeSteel: [0.28, 0.30, 0.34] as LinearRGB,
  bridgeCable: [0.38, 0.40, 0.44] as LinearRGB,
  bridgeGlowCyan: [0.38, 0.86, 1.0] as LinearRGB,
  bridgeGlowCoral: [1.0, 0.36, 0.28] as LinearRGB,
  bridgeGlowEmerald: [0.20, 0.92, 0.58] as LinearRGB,
  bridgeFloodWhite: [0.92, 0.95, 1.0] as LinearRGB,

  // Yokohama Landmark & Sendai Trust Tower
  graniteLight: [0.45, 0.43, 0.39] as LinearRGB,
  graniteMid: [0.31, 0.295, 0.27] as LinearRGB,
  sandstoneWarm: [0.47, 0.41, 0.33] as LinearRGB,
  sandstoneTrim: [0.34, 0.29, 0.23] as LinearRGB,
  curtainGlass: [0.048, 0.078, 0.12] as LinearRGB,
  crownGlow: [0.85, 0.91, 1.0] as LinearRGB,

  // Nagoya Castle
  ishigakiLight: [0.28, 0.275, 0.26] as LinearRGB,
  ishigakiDark: [0.17, 0.168, 0.16] as LinearRGB,
  verdigrisCopper: [0.085, 0.245, 0.185] as LinearRGB,
  verdigrisLight: [0.13, 0.33, 0.245] as LinearRGB,
  shachihokoGold: [0.78, 0.56, 0.10] as LinearRGB,
  shachihokoGlow: [1.0, 0.76, 0.18] as LinearRGB,

  // Sapporo TV Tower
  sapporoRed: [0.58, 0.075, 0.028] as LinearRGB,
  sapporoGreen: [0.075, 0.19, 0.13] as LinearRGB,
  clockGreen: [0.08, 0.95, 0.34] as LinearRGB,
  clockWhite: [0.96, 0.99, 1.0] as LinearRGB,

  // Fukuoka Tower
  fukuokaBlue: [0.12, 0.28, 0.47] as LinearRGB,
  fukuokaSilver: [0.24, 0.39, 0.54] as LinearRGB,
  fukuokaFrame: [0.46, 0.50, 0.55] as LinearRGB,
  fukuokaChevronPrimary: [0.14, 0.78, 1.0] as LinearRGB,
  fukuokaChevronSecondary: [1.0, 0.74, 0.22] as LinearRGB,

  // Shuri Castle Seiden
  ryukyuLimestone: [0.52, 0.48, 0.40] as LinearRGB,
  ryukyuLimestoneShade: [0.39, 0.36, 0.29] as LinearRGB,
  ryukyuVermilion: [0.60, 0.062, 0.022] as LinearRGB,
  ryukyuCrimson: [0.34, 0.032, 0.016] as LinearRGB,
  ryukyuTile: [0.50, 0.135, 0.058] as LinearRGB,
  ryukyuMortar: [0.58, 0.56, 0.52] as LinearRGB,

  // Shibuya Scramble + SHIBUYA 109 & QFRONT
  shibuyaSilver: [0.48, 0.50, 0.54] as LinearRGB,
  shibuyaCharcoal: [0.075, 0.082, 0.098] as LinearRGB,
  shibuya109Red: [0.96, 0.14, 0.28] as LinearRGB,
  neonCyan: [0.10, 0.85, 1.0] as LinearRGB,
  neonMagenta: [1.0, 0.18, 0.62] as LinearRGB,
  neonGold: [1.0, 0.74, 0.16] as LinearRGB,
  neonEmerald: [0.12, 0.94, 0.48] as LinearRGB,
  neonWhite: [0.92, 0.96, 1.0] as LinearRGB,

  // Cosmo Clock 21 & Fuji TV & Goryokaku
  wheelWhite: [0.56, 0.58, 0.61] as LinearRGB,
  wheelRimGlow: [0.18, 0.86, 1.0] as LinearRGB,
  wheelSpokeGlow: [0.92, 0.32, 1.0] as LinearRGB,
  gondolaBlue: [0.10, 0.34, 0.62] as LinearRGB,
  gondolaCoral: [0.62, 0.14, 0.12] as LinearRGB,
  gondolaYellow: [0.66, 0.52, 0.08] as LinearRGB,
  gondolaMint: [0.12, 0.46, 0.36] as LinearRGB,
  titaniumLight: [0.46, 0.49, 0.53] as LinearRGB,
  titaniumMid: [0.30, 0.33, 0.37] as LinearRGB,
  titaniumDark: [0.16, 0.19, 0.23] as LinearRGB,
  goryokakuWhite: [0.56, 0.57, 0.58] as LinearRGB,
  goryokakuTrim: [0.38, 0.41, 0.45] as LinearRGB,
  sorinBronze: [0.56, 0.42, 0.14] as LinearRGB,
} as const;

// ---------------------------------------------------------------------------
// 1. Tokyo Skytree (634 m, voxelSize = 3.0 m)
// ---------------------------------------------------------------------------

function buildTokyoSkytreeRaw(): RawVoxelMesh {
  const s = 3.0;
  const skirtV = 2; // -6.0 m foundation skirt
  const nx = 31; // 93 m
  const nz = 31;
  const topV = skirtV + Math.round(634 / s) - 1; // 211 * 3.0 = 633.0 m (-0.16%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const white = pal.add({ rgb: COL.skytreeWhite });
  const steel = pal.add({ rgb: COL.skytreeSteel });
  const dark = pal.add({ rgb: COL.skytreeDark });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const podium = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  // Core Iki/Miyabi illumination channels (dynamically cross-faded by shader fxMode = 1!)
  const ikiGlow = pal.add({ rgb: COL.skytreeIkiCyan, emit: 1.75 });
  const miyabiGlow = pal.add({ rgb: COL.skytreeMiyabiPurple, emit: 1.70 });
  const crownGlow = pal.add({ rgb: COL.skytreeCrownWhite, emit: 1.95 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Foundation skirt & Solamachi tripod podium (-6..15 m)
  const podTop = toY(15);
  for (let y = 0; y <= podTop; y++) {
    const isSkirt = y < skirtV;
    const radV = (isSkirt ? 36 : 34.5) / s;
    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        if (equilateralTriRatio(dx, dz, radV) <= 1.0) {
          grid.set(x, y, z, isSkirt ? concrete : y === podTop ? white : podium);
        }
      }
    }
  }

  // 2. Main lattice shaft morphing from equilateral triangle (15 m) to circle (336 m)
  // Full-core Iki/Miyabi vertical luminous ribs + collar bands for breathtaking nighttime identity.
  const shaftY0 = podTop + 1;
  const deck1Y0 = toY(336);
  const archTopY = toY(57);
  for (let y = shaftY0; y < deck1Y0; y++) {
    const stepY = shaftY0 + Math.floor((y - shaftY0) / 6) * 6;
    const hM = (stepY - skirtV) * s;
    const t = clamp01((hM - 15) / (336 - 15));
    const morph = smoothstep01(clamp01((hM - 24) / 285));
    const triR = (35.5 - 23.0 * Math.pow(t, 0.68)) / s;
    const circR = (25.0 - 13.5 * Math.pow(t, 0.72)) / s;
    const coreR = (9.5 - 3.2 * t) / s;
    const isRing = (y - shaftY0) % 12 === 0;
    const isAccentGlow = (y - shaftY0) % 12 === 6 && hM > 36 && hM < 330;

    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        const rTri = equilateralTriRatio(dx, dz, triR);
        const rCirc = Math.hypot(dx, dz) / circR;
        const ratio = rTri * (1 - morph) + rCirc * morph;
        if (ratio > 1.0) continue;

        const distCore = Math.hypot(dx, dz);
        // Carve dramatic arched tripod openings between the 3 legs in the lower 57 m around luminous central core
        if (y <= archTopY) {
          const archFrac = (y - shaftY0) / Math.max(1, archTopY - shaftY0);
          const inCore = distCore <= coreR;
          const nearVertex =
            Math.hypot(dx, dz + triR * 0.65) < triR * (0.48 - 0.08 * archFrac) ||
            Math.hypot(dx - triR * 0.56, dz - triR * 0.32) < triR * (0.48 - 0.08 * archFrac) ||
            Math.hypot(dx + triR * 0.56, dz - triR * 0.32) < triR * (0.48 - 0.08 * archFrac);
          if (!inCore && !nearVertex && ratio > 0.55 && archFrac < 0.85) continue;
          if (inCore && distCore >= coreR - 1.2) {
            // Iconic central Shimbashira core illuminated vividly at night!
            grid.set(x, y, z, ikiGlow);
            continue;
          }
        }

        const isShell = ratio > 0.76;
        if (!isShell) {
          grid.set(x, y, z, dark);
        } else if (isAccentGlow) {
          grid.set(x, y, z, Math.floor(y / 12) % 2 === 0 ? ikiGlow : miyabiGlow);
        } else if (isRing) {
          grid.set(x, y, z, steel);
        } else {
          // Bold continuous vertical luminous core spine visible on all 3 faces (quantized for clean greedy quads)
          const onVertSpine = (Math.abs(dx) < 1.25 && dz > 0) || (Math.abs(dz) < 1.25 && hM > 60);
          grid.set(x, y, z, onVertSpine && hM > 45 ? ikiGlow : white);
        }
      }
    }
  }

  // 3. Tembo Deck (336..363 m) — cantilevered 3-tier glowing cyan/warm observation drum
  const deck1Y1 = toY(363);
  for (let y = deck1Y0; y <= deck1Y1; y++) {
    const t = (y - deck1Y0) / Math.max(1, deck1Y1 - deck1Y0);
    let radM = 20.5;
    let matMode: 'cap' | 'glass' | 'ring' = 'glass';
    if (t < 0.24) {
      radM = 13.0 + (20.5 - 13.0) * (t / 0.24);
      matMode = 'cap';
    } else if (t > 0.80) {
      radM = 20.5 - (20.5 - 13.0) * ((t - 0.80) / 0.20);
      matMode = 'cap';
    } else if (y === Math.round((deck1Y0 + deck1Y1) * 0.5)) {
      matMode = 'ring';
    }
    const radV = radM / s;
    const ax = Math.max(1, Math.floor(cx - radV - 1));
    const bx = Math.min(nx - 2, Math.ceil(cx + radV + 1));
    const az = Math.max(1, Math.floor(cz - radV - 1));
    const bz = Math.min(nz - 2, Math.ceil(cz + radV + 1));
    for (let z = az; z <= bz; z++) {
      const dz = z + 0.5 - cz;
      for (let x = ax; x <= bx; x++) {
        const dx = x + 0.5 - cx;
        const d = Math.hypot(dx, dz);
        if (d > radV) continue;
        if (matMode === 'cap' || d < radV - 1.35) {
          grid.set(x, y, z, matMode === 'cap' ? white : steel);
        } else if (matMode === 'ring') {
          grid.set(x, y, z, ikiGlow);
        } else {
          const seg = Math.floor(((Math.atan2(dz, dx) + Math.PI) / TWO_PI) * 12);
          grid.set(x, y, z, seg % 4 === 0 ? white : y <= Math.round((deck1Y0 + deck1Y1) * 0.5) ? ikiGlow : deckWarm);
        }
      }
    }
  }

  // 4. Mid-upper cylindrical shaft (363..441 m) with continuous Iki/Miyabi luminous bands
  const deck2Y0 = toY(441);
  for (let y = deck1Y1 + 1; y < deck2Y0; y++) {
    const stepT = (Math.floor((y - deck1Y1) / 4) * 4) / Math.max(1, deck2Y0 - deck1Y1);
    const radV = (11.8 - 2.3 * stepT) / s;
    const isBand = (y - deck1Y1) % 6 === 0;
    const isGlow = (y - deck1Y1) % 6 === 2 || (y - deck1Y1) % 6 === 3;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, isGlow ? miyabiGlow : isBand ? white : steel);
  }

  // 5. Tembo Galleria (441..459 m) — iconic glowing helical glass tube collar
  const deck2Y1 = toY(459);
  for (let y = deck2Y0; y <= deck2Y1; y++) {
    const isCap = y === deck2Y0 || y === deck2Y1;
    const radV = (isCap ? 12.0 : 14.4) / s;
    const ax = Math.max(1, Math.floor(cx - radV - 1));
    const bx = Math.min(nx - 2, Math.ceil(cx + radV + 1));
    const az = Math.max(1, Math.floor(cz - radV - 1));
    const bz = Math.min(nz - 2, Math.ceil(cz + radV + 1));
    for (let z = az; z <= bz; z++) {
      const dz = z + 0.5 - cz;
      for (let x = ax; x <= bx; x++) {
        const dx = x + 0.5 - cx;
        const d = Math.hypot(dx, dz);
        if (d > radV) continue;
        if (isCap || d < radV - 1.35) {
          grid.set(x, y, z, white);
        } else {
          const spiral = Math.floor(((Math.atan2(dz, dx) + Math.PI) / TWO_PI) * 6 + (y - deck2Y0));
          grid.set(x, y, z, spiral % 3 === 0 ? miyabiGlow : ikiGlow);
        }
      }
    }
  }

  // 6. Upper structural collar, animated searchlight crown & gain tower base (459..498 m)
  const gainY0 = toY(498);
  for (let y = deck2Y1 + 1; y <= gainY0; y++) {
    const stepT = (Math.floor((y - deck2Y1) / 3) * 3) / Math.max(1, gainY0 - deck2Y1);
    const radV = (9.2 - 4.4 * stepT) / s;
    const isSearchlightRing = y === gainY0 - 2 || y === gainY0 - 1;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, isSearchlightRing ? crownGlow : y % 3 === 0 ? white : steel);
  }
  grid.set(icx - 2, gainY0, icz, beaconRed);
  grid.set(icx + 2, gainY0, icz, beaconRed);
  grid.set(icx, gainY0, icz - 2, beaconRed);
  grid.set(icx, gainY0, icz + 2, beaconRed);

  // 7. Digital broadcast gain antenna spire (498..633 m) — concentric 3x3 -> 1x1
  const spireMid = toY(570);
  for (let y = gainY0 + 1; y <= topV; y++) {
    if (y <= spireMid) {
      const isCollar = (y - gainY0) % 6 === 0;
      const isGlowCollar = (y - gainY0) % 12 === 6;
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, isGlowCollar ? crownGlow : isCollar ? white : steel);
      if (y === toY(564)) {
        grid.set(icx - 1, y, icz, beaconRed);
        grid.set(icx + 1, y, icz, beaconRed);
      }
    } else {
      grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : y % 4 === 0 ? steel : white);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 2. Tokyo Tower (333 m, voxelSize = 3.0 m)
// ---------------------------------------------------------------------------

function buildTokyoTowerRaw(): RawVoxelMesh {
  const s = 3.0;
  const skirtV = 2; // -6.0 m foundation skirt
  const nx = 33; // 99 m
  const nz = 33;
  const topV = skirtV + Math.round(333 / s) - 1; // 111 * 3.0 = 333.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const orange = pal.add({ rgb: COL.intlOrange });
  const orangeShade = pal.add({ rgb: COL.intlOrangeShade });
  const white = pal.add({ rgb: COL.towerWhite });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const glassDay = pal.add({ rgb: VOXEL_PALETTE.windowGlassDay });
  // Iconic warm amber-orange Tokyo Tower "Landmark Light" flooding all 4 legs & 7 lattice tiers
  const landmarkWarm = pal.add({ rgb: COL.towerWarmGlow, emit: 1.85 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.95 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  /** Real 7-band Japanese aviation paint schedule (alternating White / International Orange). */
  const bandColor = (hM: number): number => {
    if (hM < 70) return white;
    if (hM < 125) return orange;
    if (hM < 150) return white;
    if (hM < 205) return orange;
    if (hM < 250) return white;
    if (hM < 295) return orange;
    return hM < 318 ? white : orange;
  };

  /** Smooth Eiffel-style half-span (metres) of the 4 corner truss legs at elevation `hM`. */
  const legHalfSpanM = (hM: number): number => {
    if (hM <= 150) {
      const t = clamp01(hM / 150);
      return 39.0 - 28.5 * Math.pow(t, 0.58);
    }
    const t = clamp01((hM - 150) / 102);
    return 10.5 - 6.7 * Math.pow(t, 0.82);
  };

  // 1. FootTown 4-story visitor podium nestled between the 4 legs (-6..21 m)
  const podTop = toY(21);
  const podHalf = Math.round(21.0 / s);
  grid.fillBox(icx - podHalf, 0, icz - podHalf, icx + podHalf, skirtV - 1, icz + podHalf, concreteDark);
  grid.fillBox(icx - podHalf, skirtV, icz - podHalf, icx + podHalf, podTop, icz + podHalf, concrete);
  for (const wy of [toY(9), toY(15)]) {
    grid.fillBox(icx - podHalf + 1, wy, icz - podHalf, icx + podHalf - 1, wy, icz - podHalf, deckWarm);
    grid.fillBox(icx - podHalf + 1, wy, icz + podHalf, icx + podHalf - 1, wy, icz + podHalf, deckWarm);
    grid.fillBox(icx - podHalf, wy, icz - podHalf + 1, icx - podHalf, wy, icz + podHalf - 1, deckWarm);
    grid.fillBox(icx + podHalf, wy, icz - podHalf + 1, icx + podHalf, wy, icz + podHalf - 1, deckWarm);
  }

  // 2. Curved 4-leg Eiffel lattice tower (0..252 m) + concrete leg footings down to skirt
  const topDeckY0 = toY(246);
  const mainDeckY0 = toY(144);
  const mainDeckY1 = toY(159);
  const legBaseHalfV = Math.round(legHalfSpanM(0) / s);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const lx = icx + sx * legBaseHalfV;
      const lz = icz + sz * legBaseHalfV;
      grid.fillBox(lx - 1, 0, lz - 1, lx + 1, skirtV + 1, lz + 1, concreteDark);
    }
  }

  const tierHeightsM = [36, 66, 96, 123, 141, 180, 213, 243];
  const tierSet = new Set(tierHeightsM.map((m) => toY(m)));

  for (let y = skirtV; y <= topDeckY0; y++) {
    const hM = (y - skirtV) * s;
    const mat = bandColor(hM);
    const qH = Math.floor(hM / (s * 2)) * (s * 2);
    const ih = Math.max(2, Math.round(legHalfSpanM(qH) / s));
    const thick = hM < 120 ? 1 : 0;
    const isLegGlowRow = (y - skirtV) % 4 === 1 && hM >= 24 && hM <= 243;

    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const lx = icx + sx * ih;
        const lz = icz + sz * ih;
        if (thick > 0) {
          grid.fillBox(lx - thick, y, lz - thick, lx + thick, y, lz + thick, mat);
          // Warm Landmark Light uplight sconces nestled along inner corner of all 4 legs
          if (isLegGlowRow) {
            grid.set(lx - sx, y, lz - sz, landmarkWarm);
          }
        } else {
          grid.set(lx, y, lz, isLegGlowRow ? landmarkWarm : mat);
        }
      }
    }

    if (tierSet.has(y)) {
      grid.fillBox(icx - ih, y, icz - ih, icx + ih, y, icz - ih, mat);
      grid.fillBox(icx - ih, y, icz + ih, icx + ih, y, icz + ih, mat);
      grid.fillBox(icx - ih, y, icz - ih, icx - ih, y, icz + ih, mat);
      grid.fillBox(icx + ih, y, icz - ih, icx + ih, y, icz + ih, mat);
      if (hM >= 36 && hM <= 245 && ih >= 2) {
        // Landmark Light horizontal amber wash strips illuminating all 7 tiers
        grid.fillBox(icx - ih + 1, y, icz - ih + 1, icx + ih - 1, y, icz - ih + 1, landmarkWarm);
        grid.fillBox(icx - ih + 1, y, icz + ih - 1, icx + ih - 1, y, icz + ih - 1, landmarkWarm);
        grid.fillBox(icx - ih + 1, y, icz - ih + 1, icx - ih + 1, y, icz + ih - 1, landmarkWarm);
        grid.fillBox(icx + ih - 1, y, icz - ih + 1, icx + ih - 1, y, icz + ih - 1, landmarkWarm);
      }
    }

    // Iconic Eiffel open arch ribs spanning between the 4 legs at y = 36..57 m
    if (hM >= 36 && hM <= 57) {
      const u = (hM - 36) / 21;
      const archInner = Math.round(ih * (0.72 * Math.sqrt(Math.max(0, 1 - u * u))));
      for (let d = archInner; d <= ih; d++) {
        const ribMat = d === archInner && hM >= 42 ? landmarkWarm : orangeShade;
        for (const side of [-1, 1]) {
          grid.set(icx + side * d, y, icz - ih, ribMat);
          grid.set(icx + side * d, y, icz + ih, ribMat);
          grid.set(icx - ih, y, icz + side * d, ribMat);
          grid.set(icx + ih, y, icz + side * d, ribMat);
        }
      }
    }
  }

  // Open diagonal X-bracing across the 4 primary Eiffel lattice bays
  const bracePairs: readonly [number, number][] = [
    [66, 96],
    [96, 123],
    [162, 201],
    [201, 243],
  ];
  for (const [h0, h1] of bracePairs) {
    const y0 = toY(h0);
    const y1 = toY(h1);
    const ih0 = Math.max(2, Math.round(legHalfSpanM(h0) / s));
    const ih1 = Math.max(2, Math.round(legHalfSpanM(h1) / s));
    const mat = bandColor((h0 + h1) * 0.5);
    for (const side of [-1, 1]) {
      drawStrut(grid, icx - ih0, y0, icz + side * ih0, icx + ih1, y1, icz + side * ih1, 0, mat);
      drawStrut(grid, icx + ih0, y0, icz + side * ih0, icx - ih1, y1, icz + side * ih1, 0, mat);
      drawStrut(grid, icx + side * ih0, y0, icz - ih0, icx + side * ih1, y1, icz + ih1, 0, mat);
      drawStrut(grid, icx + side * ih0, y0, icz + ih0, icx + side * ih1, y1, icz - ih1, 0, mat);
    }
  }

  // Central elevator shaft rising from FootTown to Main Deck (lit warmly every 6 voxels)
  for (let y = podTop + 1; y <= mainDeckY0; y++) {
    const isCoreGlow = (y - podTop) % 6 === 3;
    grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, isCoreGlow ? landmarkWarm : orangeShade);
  }

  // 3. Main Deck (144..159 m) — wide overhanging 2-tier observation box (27 m x 27 m)
  const mdHalf = Math.round(14.0 / s);
  for (let y = mainDeckY0; y <= mainDeckY1; y++) {
    const isFloorOrRoof = y === mainDeckY0 || y === mainDeckY1 || y === Math.round((mainDeckY0 + mainDeckY1) * 0.5);
    const r = y === mainDeckY0 ? mdHalf - 1 : mdHalf;
    grid.fillBox(icx - r, y, icz - r, icx + r, y, icz + r, isFloorOrRoof ? white : glassDay);
    if (!isFloorOrRoof) {
      grid.fillBox(icx - r + 1, y, icz - r, icx + r - 1, y, icz - r, deckWarm);
      grid.fillBox(icx - r + 1, y, icz + r, icx + r - 1, y, icz + r, deckWarm);
      grid.fillBox(icx - r, y, icz - r + 1, icx - r, y, icz + r - 1, deckWarm);
      grid.fillBox(icx + r, y, icz - r + 1, icx + r, y, icz + r - 1, deckWarm);
      for (const sx of [-r, r]) {
        for (const sz of [-r, r]) grid.set(icx + sx, y, icz + sz, orange);
      }
    }
  }

  // 4. Top Deck (246..258 m) — compact overhanging observation box
  const topDeckY1 = toY(258);
  const tdHalf = 2;
  for (let y = topDeckY0; y <= topDeckY1; y++) {
    const isCap = y === topDeckY0 || y === topDeckY1;
    grid.fillBox(icx - tdHalf, y, icz - tdHalf, icx + tdHalf, y, icz + tdHalf, isCap ? white : deckWarm);
    if (!isCap) {
      for (const sx of [-tdHalf, tdHalf]) {
        for (const sz of [-tdHalf, tdHalf]) grid.set(icx + sx, y, icz + sz, orange);
      }
    }
  }
  grid.set(icx - tdHalf, topDeckY1 + 1, icz - tdHalf, beaconRed);
  grid.set(icx + tdHalf, topDeckY1 + 1, icz + tdHalf, beaconRed);

  // 5. Broadcast Antenna Spire (258..333 m) — alternating orange & white mast + warm spire glow + red beacon
  const mastWideY = toY(294);
  for (let y = topDeckY1 + 1; y <= topV; y++) {
    const hM = (y - skirtV) * s;
    const mat = bandColor(hM);
    if (y <= mastWideY) {
      const isSpireGlow = (y - topDeckY1) % 4 === 2;
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, isSpireGlow ? landmarkWarm : mat);
    } else {
      grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : y % 5 === 0 ? landmarkWarm : mat);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 3. Rainbow Bridge (798 m span, 126 m pylons, voxelSize = 3.0 m)
// ---------------------------------------------------------------------------

function buildRainbowBridgeRaw(): RawVoxelMesh {
  const s = 3.0;
  const skirtV = 2; // -6.0 m underwater caisson piers
  const nx = 271; // 813 m (covers 798 m span cleanly)
  const nz = 15; // 45 m width
  const topV = skirtV + Math.round(126 / s) - 1; // 42 * 3.0 = 126.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const white = pal.add({ rgb: COL.bridgeWhite });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const asphalt = pal.add({ rgb: VOXEL_PALETTE.asphalt });
  const steel = pal.add({ rgb: COL.bridgeSteel });
  const cable = pal.add({ rgb: COL.bridgeCable });
  const deckLamp = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.05 });
  const pylonGlow = pal.add({ rgb: COL.bridgeFloodWhite, emit: 1.55 });
  const cableCyan = pal.add({ rgb: COL.bridgeGlowCyan, emit: 1.75 });
  const cableWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.75 });
  const cableCoral = pal.add({ rgb: COL.bridgeGlowCoral, emit: 1.70 });
  const cableEmerald = pal.add({ rgb: COL.bridgeGlowEmerald, emit: 1.70 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const halfSpanV = Math.round(399 / s); // 798 m total length
  const pylonOffV = Math.round(285 / s); // 570 m central suspension span
  const legZOff = 5; // 30 m between tower leg centers
  const deckHalfZ = legZOff - 1;

  /** Gentle roadway camber: 51 m at anchorages rising to 54 m at midspan. */
  const deckBaseYAtX = (x: number): number => {
    const u = Math.min(1, Math.abs(x - icx) / Math.max(1, halfSpanV));
    return toY(51.0 + 3.0 * (1 - u * u));
  };

  /** Parabolic suspension cable height (voxel Y) saddling cleanly beneath the 126 m pylon beacons. */
  const cableYAtX = (x: number): number => {
    const ax = Math.abs(x - icx);
    const pylonSaddleM = 120.0;
    if (ax <= pylonOffV) {
      const u = ax / pylonOffV;
      return toY(60.0 + (pylonSaddleM - 60.0) * (u * u));
    }
    const sideU = Math.min(1, (ax - pylonOffV) / Math.max(1, halfSpanV - pylonOffV));
    return toY(pylonSaddleM - (pylonSaddleM - 45.0) * Math.pow(sideU, 1.35));
  };

  // 1. Twin concrete anchorages at both ends (x = +-399 m)
  for (const side of [-1, 1]) {
    const ax0 = side < 0 ? icx - halfSpanV : icx + halfSpanV - 5;
    const ax1 = side < 0 ? icx - halfSpanV + 5 : icx + halfSpanV;
    grid.fillBox(ax0, 0, icz - legZOff - 1, ax1, skirtV + 1, icz + legZOff + 1, concreteDark);
    grid.fillBox(ax0, skirtV + 2, icz - legZOff, ax1, toY(54), icz + legZOff, concrete);
    grid.fillBox(ax0, toY(54), icz - legZOff, ax1, toY(57), icz + legZOff, white);
  }

  // 2. Twin Iconic Floodlit White H-Frame Suspension Pylons (x = +-285 m, height = 126 m)
  const lowerBeamY = toY(48);
  const midBeamY = toY(84);
  const topBeamY = toY(117);
  for (const side of [-1, 1]) {
    const px = icx + side * pylonOffV;
    grid.fillBox(px - 3, 0, icz - legZOff - 2, px + 3, toY(9), icz + legZOff + 2, concreteDark);
    grid.fillBox(px - 2, toY(9), icz - legZOff - 1, px + 2, toY(12), icz + legZOff + 1, concrete);

    for (const zs of [-1, 1]) {
      const lz = icz + zs * legZOff;
      grid.fillBox(px - 1, toY(12), lz - 1, px + 1, topV - 1, lz + 1, white);
      // Crisp white vertical floodlight strips along outer H-tower legs
      for (let gy = toY(24); gy <= topV - 3; gy += 4) {
        grid.set(px, gy, lz + zs, pylonGlow);
        grid.set(px - 1, gy, lz, pylonGlow);
        grid.set(px + 1, gy, lz, pylonGlow);
      }
    }

    // 3 horizontal H-frame crossbeams + illuminated white crossbeam accents
    grid.fillBox(px - 1, lowerBeamY, icz - legZOff, px + 1, lowerBeamY + 1, icz + legZOff, white);
    grid.fillBox(px - 1, midBeamY, icz - legZOff, px + 1, midBeamY + 1, icz + legZOff, white);
    grid.fillBox(px - 1, topBeamY, icz - legZOff, px + 1, topBeamY + 2, icz + legZOff, white);
    grid.fillBox(px, midBeamY, icz - legZOff + 2, px, midBeamY, icz + legZOff - 2, pylonGlow);
    grid.fillBox(px, topBeamY + 1, icz - legZOff + 2, px, topBeamY + 1, icz + legZOff - 2, pylonGlow);

    // Iconic X-bracing between mid and top crossbeams
    drawStrut(grid, px, midBeamY + 1, icz - legZOff + 1, px, topBeamY, icz + legZOff - 1, 0, white);
    drawStrut(grid, px, midBeamY + 1, icz + legZOff - 1, px, topBeamY, icz - legZOff + 1, 0, white);
  }

  // 3. Double-Deck Roadway Truss spanning -399..+399 m with continuous roadway illumination
  for (let x = icx - halfSpanV; x <= icx + halfSpanV; x++) {
    const dy = deckBaseYAtX(x);
    grid.fillBox(x, dy, icz - deckHalfZ, x, dy, icz + deckHalfZ, steel);
    grid.fillBox(x, dy + 2, icz - deckHalfZ, x, dy + 2, icz + deckHalfZ, asphalt);
    grid.fillBox(x, dy, icz - deckHalfZ, x, dy + 2, icz - deckHalfZ, white);
    grid.fillBox(x, dy, icz + deckHalfZ, x, dy + 2, icz + deckHalfZ, white);
    const distMid = Math.abs(x - icx);
    if (distMid % 6 === 0 && distMid < halfSpanV - 5) {
      grid.set(x, dy + 3, icz - deckHalfZ, deckLamp);
      grid.set(x, dy + 3, icz + deckHalfZ, deckLamp);
    }
    if (distMid % 12 === 6 && distMid < halfSpanV - 6) {
      // Lower deck tunnel underglow along roadway side truss
      grid.set(x, dy + 1, icz - deckHalfZ, cableWarm);
      grid.set(x, dy + 1, icz + deckHalfZ, cableWarm);
    }
  }

  // 4. Stepped Parabolic Main Suspension Cables + Continuous Sparkling Cable Necklace Lights + Hangers
  const cableLights = [pylonGlow, cableCyan, cableWarm, cableCoral, cableEmerald] as const;
  for (const zs of [-1, 1]) {
    const czCable = icz + zs * legZOff;
    let prevY = cableYAtX(icx - halfSpanV);
    for (let x = icx - halfSpanV; x <= icx + halfSpanV; x++) {
      const cy = cableYAtX(x);
      const yMin = Math.min(prevY, cy);
      const yMax = Math.max(prevY, cy);
      const distMid = Math.abs(x - icx);
      const isGlowNode = distMid % 5 === 0 && distMid < halfSpanV - 4;
      const cMat = isGlowNode ? cableLights[Math.floor(distMid / 5) % cableLights.length] : cable;
      grid.fillBox(x, yMin, czCable, x, yMax, czCable, cMat);
      prevY = cy;

      // Vertical steel suspender hangers every 42 m (14 voxels)
      if (distMid % 14 === 0 && distMid < halfSpanV - 8 && Math.abs(distMid - pylonOffV) > 7) {
        const deckTop = deckBaseYAtX(x) + 2;
        if (cy > deckTop + 1) {
          grid.fillBox(x, deckTop + 1, czCable, x, cy - 1, czCable, steel);
        }
      }
    }
  }

  // 5. Place always-lit red aviation beacons atop all 4 pylon legs at exact 126 m (after cables!)
  for (const side of [-1, 1]) {
    const px = icx + side * pylonOffV;
    for (const zs of [-1, 1]) {
      grid.set(px, topV, icz + zs * legZOff, beaconRed);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 4. Yokohama Landmark Tower (296 m, voxelSize = 2.5 m)
// ---------------------------------------------------------------------------

function buildYokohamaLandmarkRaw(): RawVoxelMesh {
  const s = 2.5;
  const skirtV = 2; // -5.0 m foundation skirt
  const nx = 33; // 82.5 m
  const nz = 33;
  const topV = skirtV + Math.round(296 / s) - 1; // 118 * 2.5 = 295.0 m (-0.34%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const granite = pal.add({ rgb: COL.graniteLight });
  const graniteMid = pal.add({ rgb: COL.graniteMid });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const glass = pal.add({ rgb: COL.curtainGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.3 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.2 });
  const skyGardenGlow = pal.add({ rgb: COL.crownGlow, emit: 1.95 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const crownBaseY = toY(275);
  const skyGardenY0 = toY(265);
  const skyGardenY1 = toY(271);

  // 1. Foundation skirt + clean terraced trapezoidal skyscraper shaft with inset corner notches (-5..275 m)
  for (let y = 0; y <= crownBaseY; y++) {
    const isSkirt = y < skirtV;
    const stepH = Math.floor(Math.max(0, y - skirtV) / 6) * 6 * s;
    const taperT = clamp01((stepH - 15) / (275 - 15));
    const halfM = 34.0 - 17.0 * taperT;
    const halfV = Math.max(7, Math.round(halfM / s));
    const notch = Math.max(2, Math.round(halfV * 0.2));
    const isSpandrel = !isSkirt && (y - skirtV) % 6 === 0;
    const isSkyGarden = y >= skyGardenY0 && y <= skyGardenY1;
    const isHotelZone = (y - skirtV) * s >= 205 && (y - skirtV) * s < 265;
    const bandIdx = Math.floor(Math.max(0, y - skirtV) / 6);

    for (let dz = -halfV; dz <= halfV; dz++) {
      const adz = Math.abs(dz);
      for (let dx = -halfV; dx <= halfV; dx++) {
        const adx = Math.abs(dx);
        if (adx > halfV - notch && adz > halfV - notch) continue;

        const x = icx + dx;
        const z = icz + dz;
        if (isSkirt) {
          grid.set(x, y, z, concreteDark);
          continue;
        }
        const onOuterX = adx === halfV;
        const onOuterZ = adz === halfV;
        const onNotchWall =
          (adx === halfV - notch && adz >= halfV - notch) ||
          (adz === halfV - notch && adx >= halfV - notch);
        if (!onOuterX && !onOuterZ && !onNotchWall) {
          grid.set(x, y, z, graniteMid);
          continue;
        }
        if (isSpandrel) {
          grid.set(x, y, z, granite);
          continue;
        }
        if (isSkyGarden) {
          const rib = (onOuterX ? adz : adx) % 3 === 0;
          grid.set(x, y, z, rib ? granite : skyGardenGlow);
          continue;
        }
        if (onNotchWall) {
          grid.set(x, y, z, (y - skirtV) % 6 === 3 ? skyGardenGlow : glass);
          continue;
        }
        const along = onOuterX ? dz : dx;
        const absAlong = Math.abs(along);
        if (absAlong >= halfV - notch - 1 || absAlong === 0) {
          grid.set(x, y, z, granite);
        } else {
          const r = hash2i(onOuterX ? (dx > 0 ? 11 : 23) : (dz > 0 ? 37 : 53), bandIdx);
          if (isHotelZone) {
            grid.set(x, y, z, r < 0.68 ? winWarm : glass);
          } else {
            grid.set(x, y, z, r < 0.42 ? winCool : r < 0.64 ? winWarm : glass);
          }
        }
      }
    }
  }

  // 2. Signature Sculptural Illuminated Crown Cornice (275..295 m)
  const crownHalf = 7;
  for (let y = crownBaseY + 1; y <= topV; y++) {
    const t = (y - crownBaseY) / Math.max(1, topV - crownBaseY);
    const outer = Math.max(5, Math.round(crownHalf - (2.0 * Math.floor(t * 2)) / 2));
    for (let d = -outer; d <= outer; d++) {
      const inCentralCutout = t > 0.42 && Math.abs(d) <= Math.round(outer * 0.42);
      const mat = y === topV - 1 || y === crownBaseY + 3 ? skyGardenGlow : granite;
      if (!inCentralCutout) {
        grid.set(icx + d, y, icz - outer, mat);
        grid.set(icx + d, y, icz + outer, mat);
        grid.set(icx - outer, y, icz + d, mat);
        grid.set(icx + outer, y, icz + d, mat);
      }
    }
    if (y === crownBaseY + 1) {
      grid.fillBox(icx - outer, y, icz - outer, icx + outer, y, icz + outer, graniteMid);
    }
  }
  for (const sx of [-5, 5]) {
    for (const sz of [-5, 5]) grid.set(icx + sx, topV, icz + sz, beaconRed);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 5. Nagoya Castle (48 m, voxelSize = 0.8 m)
// ---------------------------------------------------------------------------

function buildNagoyaCastleRaw(): RawVoxelMesh {
  const s = 0.8;
  const skirtV = 5; // -4.0 m foundation skirt
  const nx = 55; // 44.0 m
  const nz = 51; // 40.8 m
  const topV = skirtV + Math.round(48 / s) - 1; // 60 * 0.8 = 48.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const copper = pal.add({ rgb: COL.verdigrisCopper });
  const copperRidge = pal.add({ rgb: COL.verdigrisLight });
  const gold = pal.add({ rgb: COL.shachihokoGold });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.55 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.85 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Battered grey-granite Ishigaki fortress stone base (-4..12 m)
  const ishiTop = toY(12.0);
  for (let y = 0; y <= ishiTop; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, ishiTop - skirtV);
    const curve = Math.pow(t, 1.35);
    const hx = Math.round((20.0 - 4.0 * curve) / s);
    const hz = Math.round((18.0 - 3.6 * curve) / s);
    for (let z = icz - hz; z <= icz + hz; z++) {
      for (let x = icx - hx; x <= icx + hx; x++) {
        const onEdge = x === icx - hx || x === icx + hx || z === icz - hz || z === icz + hz;
        if (!onEdge) {
          grid.set(x, y, z, stoneDark);
          continue;
        }
        const nearCorner =
          Math.min(x - (icx - hx), icx + hx - x) <= 2 && Math.min(z - (icz - hz), icz + hz - z) <= 2;
        const course = (y + (nearCorner ? 1 : 0)) % 3 === 0;
        grid.set(x, y, z, nearCorner ? (y % 2 === 0 ? stoneLight : stoneDark) : course ? stoneDark : stoneLight);
      }
    }
  }
  // Warm fortress parapet lanterns at the 4 corners of the Ishigaki terrace
  const rimHx = Math.round(16.0 / s);
  const rimHz = Math.round(14.4 / s);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      grid.set(icx + sx * (rimHx - 1), ishiTop + 1, icz + sz * (rimHz - 1), lanternWarm);
    }
  }

  // 2. Five Stepped White-Plaster Tenshu Keep Tiers with Verdigris Green Copper Roofs (12..40.8 m)
  const tiers = [
    { y0: 12.0, y1: 18.0, hw: 14.5, hd: 12.8, eaveW: 17.6, eaveD: 15.8, roofLayers: 3, dormer: false },
    { y0: 18.0, y1: 24.0, hw: 12.2, hd: 10.6, eaveW: 15.4, eaveD: 13.6, roofLayers: 3, dormer: true },
    { y0: 24.0, y1: 29.6, hw: 10.0, hd: 8.6, eaveW: 13.2, eaveD: 11.4, roofLayers: 3, dormer: true },
    { y0: 29.6, y1: 35.2, hw: 8.2, hd: 7.0, eaveW: 11.2, eaveD: 9.8, roofLayers: 2, dormer: false },
    { y0: 35.2, y1: 40.4, hw: 6.8, hd: 5.6, eaveW: 10.0, eaveD: 8.4, roofLayers: 0, dormer: false },
  ] as const;

  for (let ti = 0; ti < tiers.length; ti++) {
    const tr = tiers[ti];
    const vy0 = toY(tr.y0);
    const vy1 = toY(tr.y1);
    const hx = Math.round(tr.hw / s);
    const hz = Math.round(tr.hd / s);

    grid.fillBox(icx - hx, vy0, icz - hz, icx + hx, vy1, icz + hz, plaster);
    grid.fillBox(icx - hx, vy0, icz - hz, icx + hx, vy0, icz + hz, woodDark);
    const winY = Math.round((vy0 + vy1) * 0.5);
    const isTopObs = ti === tiers.length - 1;
    const litTier = ti >= 3;
    for (let x = icx - hx + 2; x <= icx + hx - 2; x += 3) {
      grid.set(x, winY, icz - hz, litTier ? winWarm : woodDark);
      grid.set(x, winY, icz + hz, litTier ? winWarm : woodDark);
      if (isTopObs) {
        grid.set(x + 1, winY, icz - hz, winWarm);
        grid.set(x + 1, winY, icz + hz, winWarm);
      }
    }
    for (let z = icz - hz + 2; z <= icz + hz - 2; z += 3) {
      grid.set(icx - hx, winY, z, litTier ? winWarm : woodDark);
      grid.set(icx + hx, winY, z, litTier ? winWarm : woodDark);
    }

    if (tr.roofLayers > 0) {
      fillSteppedJapaneseRoof(
        grid,
        cx,
        cz,
        vy1 - 1,
        tr.eaveW / s,
        tr.eaveD / s,
        tr.roofLayers,
        copper,
        copperRidge,
        { skipRidge: true, cornerFlare: 1, shrinkEnd: 0.28 },
      );
    }

    if (tr.dormer) {
      const gw = Math.max(3, Math.round(hx * 0.42));
      for (const side of [-1, 1]) {
        const gz = icz + side * (hz + 2);
        for (let row = 0; row <= 3; row++) {
          const span = Math.max(0, gw - row);
          const gy = vy1 + row;
          grid.fillBox(icx - span, gy, gz - (side > 0 ? 1 : 0), icx + span, gy, gz + (side < 0 ? 1 : 0), plaster);
          grid.set(icx - span, gy, gz, copperRidge);
          grid.set(icx + span, gy, gz, copperRidge);
          if (row === 3) grid.fillBox(icx - 1, gy + 1, gz, icx + 1, gy + 1, gz, copperRidge);
        }
        grid.set(icx, vy1 + 1, gz, goldGlow);
      }
    }
  }

  // 3. Grand Irimoya Green Copper Top Roof (40.0..45.6 m)
  const topRoofBaseY = toY(40.0);
  const topRoofLayers = 6;
  fillSteppedJapaneseRoof(
    grid,
    cx,
    cz,
    topRoofBaseY,
    10.4 / s,
    8.6 / s,
    topRoofLayers,
    copper,
    copperRidge,
    { ridgeLenRatio: 0.48, cornerFlare: 1, shrinkEnd: 0.90 },
  );

  const ridgeY = topRoofBaseY + topRoofLayers;
  const ridgeHalfX = Math.max(4, Math.round((10.4 / s) * 0.48));
  grid.fillBox(icx - ridgeHalfX, ridgeY, icz, icx + ridgeHalfX, ridgeY, icz, plaster);

  // 4. Twin Gleaming Floodlit Golden Shachihoko Finials at both ridge ends (reaching exact 48.0 m = topV)
  for (const side of [-1, 1]) {
    const sx = icx + side * ridgeHalfX;
    grid.fillBox(sx - side, ridgeY + 1, icz, sx, ridgeY + 1, icz, gold);
    grid.set(sx, ridgeY + 2, icz, goldGlow);
    if (ridgeY + 3 <= topV) grid.set(sx + side, ridgeY + 3, icz, goldGlow);
    for (let y = ridgeY + 2; y <= topV; y++) {
      grid.set(sx, y, icz, y >= topV - 1 ? goldGlow : gold);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 6. Sapporo TV Tower (147 m, voxelSize = 1.5 m)
// ---------------------------------------------------------------------------

function buildSapporoTvTowerRaw(): RawVoxelMesh {
  const s = 1.5;
  const skirtV = 3; // -4.5 m foundation skirt
  const nx = 29; // 43.5 m
  const nz = 29;
  const topV = skirtV + Math.round(147 / s) - 1; // 98 * 1.5 = 147.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const red = pal.add({ rgb: COL.sapporoRed });
  const greenSteel = pal.add({ rgb: COL.sapporoGreen });
  const white = pal.add({ rgb: COL.towerWhite });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const darkFrame = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.45 });
  const latticeGlow = pal.add({ rgb: COL.towerWarmGlow, emit: 1.55 });
  // Always-lit iconic green & white Odori Park digital clock display
  const clockGreen = pal.add({ rgb: COL.clockGreen, emit: 1.95, alwaysLit: true });
  const clockWhite = pal.add({ rgb: COL.clockWhite, emit: 2.35, alwaysLit: true });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Odori Park base visitor building (-4.5..16.5 m)
  const podTop = toY(16.5);
  const podHalf = Math.round(16.0 / s);
  grid.fillBox(icx - podHalf, 0, icz - podHalf, icx + podHalf, skirtV - 1, icz + podHalf, concreteDark);
  grid.fillBox(icx - podHalf, skirtV, icz - podHalf, icx + podHalf, podTop, icz + podHalf, concrete);
  for (const wy of [toY(6), toY(12)]) {
    grid.fillBox(icx - podHalf + 2, wy, icz - podHalf, icx + podHalf - 2, wy, icz - podHalf, winWarm);
    grid.fillBox(icx - podHalf + 2, wy, icz + podHalf, icx + podHalf - 2, wy, icz + podHalf, winWarm);
    grid.fillBox(icx - podHalf, wy, icz - podHalf + 2, icx - podHalf, wy, icz + podHalf - 2, winWarm);
    grid.fillBox(icx + podHalf, wy, icz - podHalf + 2, icx + podHalf, wy, icz + podHalf - 2, winWarm);
  }

  // 2. Red-orange 4-leg lattice tower (16.5..87 m) + central green-steel elevator core
  const obsY0 = toY(87);
  const obsY1 = toY(99);
  const legHalfAtM = (hM: number): number => {
    const t = clamp01((hM - 16.5) / (87 - 16.5));
    return 14.0 - 7.8 * Math.pow(t, 0.72);
  };

  grid.fillBox(icx - 1, podTop + 1, icz - 1, icx + 1, obsY0, icz + 1, greenSteel);

  const ringHeightsM = [30, 46, 62, 76, 85];
  const ringSet = new Set(ringHeightsM.map((m) => toY(m)));

  for (let y = podTop + 1; y < obsY0; y++) {
    const hM = Math.floor(((y - skirtV) * s) / 3) * 3;
    const ih = Math.max(4, Math.round(legHalfAtM(hM) / s));
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const lx = icx + sx * ih;
        const lz = icz + sz * ih;
        grid.fillBox(lx - 1, y, lz - 1, lx + 1, y, lz + 1, red);
      }
    }
    if (ringSet.has(y)) {
      grid.fillBox(icx - ih, y, icz - ih, icx + ih, y, icz - ih, red);
      grid.fillBox(icx - ih, y, icz + ih, icx + ih, y, icz + ih, red);
      grid.fillBox(icx - ih, y, icz - ih, icx - ih, y, icz + ih, red);
      grid.fillBox(icx + ih, y, icz - ih, icx + ih, y, icz + ih, red);
      // Warm uplight glow inside lattice collars
      grid.fillBox(icx - ih + 1, y, icz - ih + 1, icx + ih - 1, y, icz - ih + 1, latticeGlow);
      grid.fillBox(icx - ih + 1, y, icz + ih - 1, icx + ih - 1, y, icz + ih - 1, latticeGlow);
    }
  }

  // Open X-braces on lower 3 bays (below clock band)
  for (let i = 0; i < 2; i++) {
    const h0 = ringHeightsM[i];
    const h1 = ringHeightsM[i + 1];
    const y0 = toY(h0);
    const y1 = toY(h1);
    const ih0 = Math.max(4, Math.round(legHalfAtM(h0) / s));
    const ih1 = Math.max(4, Math.round(legHalfAtM(h1) / s));
    for (const side of [-1, 1]) {
      drawStrut(grid, icx - ih0, y0, icz + side * ih0, icx + ih1, y1, icz + side * ih1, 0, red);
      drawStrut(grid, icx + ih0, y0, icz + side * ih0, icx - ih1, y1, icz + side * ih1, 0, red);
      drawStrut(grid, icx + side * ih0, y0, icz - ih0, icx + side * ih1, y1, icz + ih1, 0, red);
      drawStrut(grid, icx + side * ih0, y0, icz + ih0, icx + side * ih1, y1, icz - ih1, 0, red);
    }
  }

  // 3. Iconic Illuminated Green & White Digital Clock Face Band on ALL 4 Sides (63..75 m)
  const clkY0 = toY(63);
  const clkY1 = toY(75);
  const clkHalf = Math.max(5, Math.round(legHalfAtM(69) / s) + 1);
  grid.fillBox(icx - clkHalf, clkY0, icz - clkHalf, icx + clkHalf, clkY1, icz + clkHalf, darkFrame);
  for (let y = clkY0 + 1; y <= clkY1 - 1; y++) {
    const isDigitRow = y >= clkY0 + 2 && y <= clkY1 - 2;
    for (let k = -clkHalf + 1; k <= clkHalf - 1; k++) {
      const isWhiteDigit =
        isDigitRow &&
        (Math.abs(k) === 3 || Math.abs(k) === 1 || (k === 0 && (y === clkY0 + 3 || y === clkY1 - 3)));
      const mat = isWhiteDigit ? clockWhite : clockGreen;
      grid.set(icx + k, y, icz - clkHalf, mat);
      grid.set(icx + k, y, icz + clkHalf, mat);
      grid.set(icx - clkHalf, y, icz + k, mat);
      grid.set(icx + clkHalf, y, icz + k, mat);
    }
  }

  // 4. Cantilevered Observation Deck (87..99 m)
  const obsHalf = Math.round(9.2 / s);
  for (let y = obsY0; y <= obsY1; y++) {
    const isCap = y <= obsY0 + 1 || y >= obsY1 - 1;
    grid.fillBox(icx - obsHalf, y, icz - obsHalf, icx + obsHalf, y, icz + obsHalf, isCap ? red : darkFrame);
    if (!isCap) {
      grid.fillBox(icx - obsHalf + 1, y, icz - obsHalf, icx + obsHalf - 1, y, icz - obsHalf, winWarm);
      grid.fillBox(icx - obsHalf + 1, y, icz + obsHalf, icx + obsHalf - 1, y, icz + obsHalf, winCool);
      grid.fillBox(icx - obsHalf, y, icz - obsHalf + 1, icx - obsHalf, y, icz + obsHalf - 1, winWarm);
      grid.fillBox(icx + obsHalf, y, icz - obsHalf + 1, icx + obsHalf, y, icz + obsHalf - 1, winCool);
      for (const sx of [-obsHalf, obsHalf]) {
        for (const sz of [-obsHalf, obsHalf]) grid.set(icx + sx, y, icz + sz, white);
      }
    }
  }

  // 5. Upper Red Tapered Lattice (99..123 m) + Silver-White Broadcast Spire (123..147 m)
  const spireBaseY = toY(123);
  for (let y = obsY1 + 1; y <= spireBaseY; y++) {
    const t = Math.floor(((y - obsY1) / Math.max(1, spireBaseY - obsY1)) * 4) / 4;
    const ih = Math.max(1, Math.round(4.0 - 2.8 * t));
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) grid.set(icx + sx * ih, y, icz + sz * ih, red);
    }
    if ((y - obsY1) % 4 === 0) {
      const m = y === spireBaseY ? latticeGlow : red;
      grid.fillBox(icx - ih, y, icz - ih, icx + ih, y, icz - ih, m);
      grid.fillBox(icx - ih, y, icz + ih, icx + ih, y, icz + ih, m);
      grid.fillBox(icx - ih, y, icz - ih, icx - ih, y, icz + ih, m);
      grid.fillBox(icx + ih, y, icz - ih, icx + ih, y, icz + ih, m);
    }
  }
  const mastMidY = toY(135);
  for (let y = spireBaseY + 1; y <= topV; y++) {
    if (y <= mastMidY) {
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, y % 4 === 0 ? red : white);
    } else {
      grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : white);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 7. Sendai Trust Tower (180 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

function buildSendaiTrustTowerRaw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 2; // -4.0 m foundation skirt
  const nx = 29; // 58 m
  const nz = 23; // 46 m
  const topV = skirtV + Math.round(180 / s) - 1; // 90 * 2.0 = 180.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: COL.sandstoneWarm });
  const stoneTrim = pal.add({ rgb: COL.sandstoneTrim });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const glass = pal.add({ rgb: COL.curtainGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.3 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.2 });
  const crownGlow = pal.add({ rgb: COL.crownGlow, emit: 1.85 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  const fillTier = (
    y0: number,
    y1: number,
    hx: number,
    hz: number,
    opts: { isSkirt?: boolean; isHotel?: boolean; isCrown?: boolean },
  ) => {
    for (let y = y0; y <= y1; y++) {
      if (opts.isSkirt) {
        grid.fillBox(icx - hx, y, icz - hz, icx + hx, y, icz + hz, concreteDark);
        continue;
      }
      const isSpandrel = (y - y0) % 4 === 0 || y === y1;
      const floorIdx = Math.floor((y - skirtV) / 4);
      grid.fillBox(icx - hx, y, icz - hz, icx + hx, y, icz + hz, isSpandrel ? stone : stoneTrim);
      if (isSpandrel) continue;

      for (let dx = -hx + 2; dx <= hx - 2; dx++) {
        const isFin = Math.abs(dx) % 4 === 0;
        const bay = Math.floor((dx + 32) / 4);
        const rN = hash2i(bay + 13, floorIdx);
        const rS = hash2i(bay + 47, floorIdx);
        const mN = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rN < 0.62 ? winWarm : glass
              : rN < 0.42 ? winCool : rN < 0.58 ? winWarm : glass;
        const mS = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rS < 0.62 ? winWarm : glass
              : rS < 0.42 ? winCool : rS < 0.58 ? winWarm : glass;
        grid.set(icx + dx, y, icz - hz, mN);
        grid.set(icx + dx, y, icz + hz, mS);
      }
      for (let dz = -hz + 2; dz <= hz - 2; dz++) {
        const isFin = Math.abs(dz) % 4 === 0;
        const bay = Math.floor((dz + 32) / 4);
        const rW = hash2i(bay + 71, floorIdx);
        const rE = hash2i(bay + 97, floorIdx);
        const mW = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rW < 0.58 ? winWarm : glass
              : rW < 0.42 ? winCool : glass;
        const mE = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rE < 0.58 ? winWarm : glass
              : rE < 0.42 ? winCool : glass;
        grid.set(icx - hx, y, icz + dz, mW);
        grid.set(icx + hx, y, icz + dz, mE);
      }
    }
  };

  const podHx = Math.round(25.0 / s);
  const podHz = Math.round(20.0 / s);
  fillTier(0, skirtV - 1, podHx, podHz, { isSkirt: true });
  fillTier(skirtV, toY(22), podHx, podHz, {});

  const mainHx = Math.round(21.0 / s);
  const mainHz = Math.round(16.0 / s);
  fillTier(toY(22) + 1, toY(118), mainHx, mainHz, {});
  fillTier(toY(118) + 1, toY(148), mainHx, mainHz, { isHotel: true });

  const set1Hx = Math.round(17.5 / s);
  const set1Hz = Math.round(13.0 / s);
  fillTier(toY(148) + 1, toY(166), set1Hx, set1Hz, { isHotel: true });

  const crownY1 = toY(176);
  const crownHx = Math.round(13.0 / s);
  const crownHz = Math.round(9.5 / s);
  fillTier(toY(166) + 1, crownY1, crownHx, crownHz, { isCrown: true });

  grid.fillBox(icx - crownHx, crownY1 + 1, icz - crownHz, icx + crownHx, crownY1 + 1, icz + crownHz, stone);
  for (const sx of [-crownHx + 1, crownHx - 1]) {
    grid.fillBox(icx + sx, crownY1 + 1, icz, icx + sx, topV - 1, icz, stone);
    grid.set(icx + sx, topV, icz, beaconRed);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 8. Itsukushima Shrine Floating Torii (16.6 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

function buildItsukushimaToriiRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 7; // -3.5 m underwater camphor-wood footings
  const nx = 53; // 26.5 m (covers 24.2 m curved kasagi)
  const nz = 23; // 11.5 m (covers front & back chigo-bashira braces)
  const topV = skirtV + Math.round(16.6 / s) - 1; // 33 * 0.5 = 16.5 m (-0.6%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const wetBase = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const roofDark = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const roofTop = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const plaqueDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.45 });
  const eveningGlow = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.65 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  const mainColOff = 5.4 / s;
  const braceZOff = 3.1 / s;
  const mainTopY = toY(13.5);
  const braceTopY = toY(8.0);
  const wetTopY = toY(1.5);

  // 1. Twin thick main camphor-wood columns (shuhashira) + 4 stabilizing chigo-bashira brace columns
  for (const side of [-1, 1]) {
    const mx = cx + side * mainColOff;
    fillOctagonY(grid, mx, 0, wetTopY, cz, 1.15 / s, wetBase);
    fillOctagonY(grid, mx, wetTopY + 1, toY(7.5), cz, 1.02 / s, vermilion);
    fillOctagonY(grid, mx, toY(7.5) + 1, mainTopY, cz, 0.90 / s, vermilion);

    for (const zSide of [-1, 1]) {
      const bz = cz + zSide * braceZOff;
      fillOctagonY(grid, mx, 0, wetTopY, bz, 0.72 / s, wetBase);
      fillOctagonY(grid, mx, wetTopY + 1, braceTopY, bz, 0.62 / s, vermilion);

      const imx = Math.round(mx - 0.5);
      const ibz = Math.round(bz - 0.5);
      grid.fillBox(imx - 2, braceTopY + 1, ibz - 2, imx + 2, braceTopY + 1, ibz + 2, roofDark);
      grid.fillBox(imx - 2, braceTopY + 2, ibz - 1, imx + 2, braceTopY + 2, ibz + 1, roofTop);
      grid.fillBox(imx - 1, braceTopY + 3, ibz, imx + 1, braceTopY + 3, ibz, roofDark);

      const zMin = Math.min(icz, ibz);
      const zMax = Math.max(icz, ibz);
      for (const tieM of [3.8, 7.0]) {
        const ty = toY(tieM);
        grid.fillBox(imx - 1, ty, zMin, imx + 1, ty, zMax, vermilion);
      }
    }

    const imx = Math.round(mx - 0.5);
    grid.fillBox(imx - 2, mainTopY - 1, icz - 2, imx + 2, mainTopY, icz + 2, roofDark);
  }

  // 2. Main Horizontal Tie Beam (nuki, y = 10.0..11.0 m, leaving central sea archway open!)
  const nukiY0 = toY(10.0);
  const nukiY1 = toY(11.0);
  const nukiHalf = Math.round(9.8 / s);
  grid.fillBox(icx - nukiHalf, nukiY0, icz - 1, icx + nukiHalf, nukiY1, icz + 1, vermilion);
  for (const side of [-1, 1]) {
    const imx = Math.round(cx + side * mainColOff - 0.5);
    grid.fillBox(imx - 2, nukiY1 + 1, icz - 2, imx + 2, nukiY1 + 1, icz + 2, roofDark);
  }

  // 3. Upward-Curving Vermilion Shimaki + Dark Tiled Kasagi Roof (24.0 m span, tips hitting exact topV)
  const kasHalf = Math.round(12.0 / s);
  const shimHalf = Math.round(10.8 / s);
  const maxLiftV = 3; // 1.5 m graceful upward wing curve (sori)
  const kasBaseY = topV - maxLiftV - 2;
  const liftAtX = (x: number) => {
    const u = Math.min(1, Math.abs(x + 0.5 - cx) / Math.max(1, kasHalf));
    return Math.round(maxLiftV * Math.pow(u, 2.2));
  };

  for (let x = icx - shimHalf; x <= icx + shimHalf; x++) {
    const lift = liftAtX(x);
    const sy1 = kasBaseY + lift - 1;
    grid.fillBox(x, sy1 - 1, icz - 2, x, sy1, icz + 2, vermilion);
  }

  for (let x = icx - kasHalf; x <= icx + kasHalf; x++) {
    const lift = liftAtX(x);
    const y0 = kasBaseY + lift;
    grid.fillBox(x, y0, icz - 3, x, y0, icz + 3, roofDark);
    grid.fillBox(x, y0 + 1, icz - 2, x, y0 + 1, icz + 2, roofTop);
    grid.fillBox(x, y0 + 2, icz - 1, x, y0 + 2, icz + 1, roofDark);
  }
  // Golden sun & moon medallions on gable ends (gently gleaming at night)
  grid.set(icx - kasHalf, kasBaseY + maxLiftV + 1, icz, goldGlow);
  grid.set(icx + kasHalf, kasBaseY + maxLiftV + 1, icz, goldGlow);

  // 4. Central Golden-Framed Plaque (hengaku) between nuki & shimaki + warm evening uplight accents
  const plX0 = icx - 2;
  const plX1 = icx + 2;
  const plY0 = nukiY1 + 1;
  const plY1 = kasBaseY - 2;
  grid.fillBox(plX0, plY0, icz - 1, plX1, plY1, icz + 1, plaqueDark);
  for (const zf of [icz - 1, icz + 1]) {
    for (let x = plX0; x <= plX1; x++) {
      grid.set(x, plY0, zf, gold);
      grid.set(x, plY1, zf, gold);
    }
    for (let y = plY0; y <= plY1; y++) {
      grid.set(plX0, y, zf, gold);
      grid.set(plX1, y, zf, gold);
    }
    for (let y = plY0 + 1; y <= plY1 - 1; y += 2) {
      grid.set(icx, y, zf, goldGlow);
    }
  }
  for (const dx of [-6, -3, 3, 6]) {
    grid.set(icx + dx, nukiY0, icz - 1, eveningGlow);
    grid.set(icx + dx, nukiY0, icz + 1, eveningGlow);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 9. Fukuoka Tower (234 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

function buildFukuokaTowerRaw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 2; // -4.0 m foundation skirt
  const nx = 27; // 54 m
  const nz = 27;
  const topV = skirtV + Math.round(234 / s) - 1; // 117 * 2.0 = 234.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const blueGlass = pal.add({ rgb: COL.fukuokaBlue });
  const silverGlass = pal.add({ rgb: COL.fukuokaSilver });
  const frameSilver = pal.add({ rgb: COL.fukuokaFrame });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const obsWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.85 });
  // Seasonal facade LED channels (dynamically re-tinted by shader fxMode = 2 for Spring/Summer/Autumn/Winter!)
  const chevronPrimary = pal.add({ rgb: COL.fukuokaChevronPrimary, emit: 1.55 });
  const chevronSecondary = pal.add({ rgb: COL.fukuokaChevronSecondary, emit: 1.45 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const prismTopY = toY(158);
  const obsY0 = toY(116);
  const obsY1 = toY(126);

  // 1. Razor-sharp tapering equilateral triangular prism (-4..158 m)
  for (let y = 0; y <= prismTopY; y++) {
    const isSkirt = y < skirtV;
    const stepH = Math.floor(Math.max(0, y - skirtV) / 3) * 3 * s;
    const hM = Math.max(0, (y - skirtV) * s);
    const t = clamp01(stepH / 158);
    const circumV = (22.0 - 16.5 * t) / s;
    const isObs = y >= obsY0 && y <= obsY1;
    const isObsFrame = y === obsY0 || y === obsY1;
    const isFloorBand = !isSkirt && (y - skirtV) % 6 === 0;

    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        const r = equilateralTriRatio(dx, dz, circumV);
        if (r > 1.0) continue;

        if (isSkirt) {
          grid.set(x, y, z, concreteDark);
          continue;
        }
        if (r < 0.74) {
          grid.set(x, y, z, blueGlass);
          continue;
        }
        if (isObs) {
          grid.set(x, y, z, isObsFrame ? frameSilver : obsWarm);
          continue;
        }
        const cornerDist = Math.hypot(dx, dz) / circumV;
        if (cornerDist > 0.87 || isFloorBand) {
          grid.set(x, y, z, frameSilver);
          continue;
        }
        // Rich seasonal LED chevron motifs across all 3 triangular glass facets (2-voxel quantized for clean greedy quads)
        const chevronPhase = (Math.floor((y - skirtV) / 2) + Math.floor((Math.abs(dx) + Math.abs(dz)) / 2)) % 7;
        if (chevronPhase === 0 || chevronPhase === 1) {
          grid.set(x, y, z, chevronPrimary);
        } else if (chevronPhase === 4 && hM > 18 && hM < 150) {
          grid.set(x, y, z, chevronSecondary);
        } else {
          const facet = Math.floor((y - skirtV) / 3) % 2 === 0;
          grid.set(x, y, z, facet ? blueGlass : silverGlass);
        }
      }
    }
  }

  // Red aviation beacons at triangular prism crown (158 m)
  grid.set(icx, prismTopY + 1, icz - 2, beaconRed);
  grid.set(icx + 2, prismTopY + 1, icz + 1, beaconRed);
  grid.set(icx - 2, prismTopY + 1, icz + 1, beaconRed);

  // 2. Slender Silver-White Needle Broadcast Spire (158..234 m)
  const midSpireY = toY(198);
  for (let y = prismTopY + 1; y <= topV; y++) {
    if (y <= midSpireY) {
      const isCollar = (y - prismTopY) % 6 === 0;
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, isCollar ? frameSilver : silverGlass);
      if (y === midSpireY) {
        grid.set(icx - 1, y, icz, beaconRed);
        grid.set(icx + 1, y, icz, beaconRed);
      }
    } else {
      grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : frameSilver);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 10. Shuri Castle Seiden (16 m, voxelSize = 0.5 m)
// ---------------------------------------------------------------------------

function buildShuriCastleRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 8; // -4.0 m hilltop gusuku stone skirt
  const nx = 81; // 40.5 m
  const nz = 59; // 29.5 m
  const topV = skirtV + Math.round(16 / s) - 1; // 32 * 0.5 = 16.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const limestone = pal.add({ rgb: COL.ryukyuLimestone });
  const limestoneShade = pal.add({ rgb: COL.ryukyuLimestoneShade });
  const vermilion = pal.add({ rgb: COL.ryukyuVermilion });
  const crimson = pal.add({ rgb: COL.ryukyuCrimson });
  const terracotta = pal.add({ rgb: COL.ryukyuTile });
  const mortar = pal.add({ rgb: COL.ryukyuMortar });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.4 });
  const palaceGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const lanternGlow = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.9 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Ryukyu Limestone Gusuku Stone Terrace Walls & Grand Staircase (-4.0..3.5 m)
  const terrTopY = toY(3.5);
  const terrHx = Math.round(18.5 / s);
  const terrHz = Math.round(13.0 / s);
  for (let y = 0; y <= terrTopY; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, terrTopY - skirtV);
    const hx = terrHx - Math.round(t * 1.5);
    const hz = terrHz - Math.round(t * 1.2);
    const courseMat = y % 2 === 0 ? limestone : limestoneShade;
    grid.fillBox(icx - hx, y, icz - hz, icx + hx, y, icz + hz, courseMat);
  }
  // Low pale-limestone gusuku courtyard wing parapet walls framing the front Una plaza
  for (const sx of [-1, 1]) {
    const wx0 = sx < 0 ? icx - terrHx + 1 : icx + terrHx - 3;
    const wx1 = sx < 0 ? icx - terrHx + 3 : icx + terrHx - 1;
    grid.fillBox(wx0, terrTopY + 1, icz - terrHz + 2, wx1, terrTopY + 3, icz + terrHz - 1, limestone);
    // Warm Una plaza courtyard lanterns
    grid.set(sx < 0 ? wx1 : wx0, terrTopY + 4, icz + terrHz - 2, lanternGlow);
  }
  // Grand central ceremonial staircase (kidan) + twin stone dragon-pillar pedestals (ryuchu) on +Z front
  const stairHalf = 6;
  for (let step = 0; step < 6; step++) {
    const sy = skirtV + step;
    const sz = icz + terrHz - 1 + (5 - step);
    grid.fillBox(icx - stairHalf, skirtV, sz, icx + stairHalf, sy, sz, limestone);
  }
  for (const sx of [-stairHalf - 1, stairHalf + 1]) {
    grid.fillBox(icx + sx, skirtV, icz + terrHz - 1, icx + sx, terrTopY + 3, icz + terrHz + 4, limestone);
    grid.set(icx + sx, terrTopY + 4, icz + terrHz + 3, goldGlow);
  }

  // 2. Vermilion Pillared 3-Story Seiden Palace (3.5..11.0 m)
  const palHx = Math.round(14.0 / s);
  const palHz = Math.round(8.5 / s);
  const lowerTopY = toY(7.0);
  const upperTopY = toY(11.0);

  grid.fillBox(icx - palHx, terrTopY + 1, icz - palHz, icx + palHx, lowerTopY, icz + palHz, vermilion);
  for (let dx = -palHx + 2; dx <= palHx - 2; dx += 4) {
    const isGoldenPillar = Math.abs(dx) <= 6;
    const pMat = isGoldenPillar ? gold : crimson;
    grid.fillBox(icx + dx, terrTopY + 1, icz + palHz, icx + dx, lowerTopY, icz + palHz, pMat);
    grid.fillBox(icx + dx, terrTopY + 1, icz - palHz, icx + dx, lowerTopY, icz - palHz, crimson);
  }
  for (let dx = -5; dx <= 5; dx += 2) {
    if (Math.abs(dx) === 2 || Math.abs(dx) === 6) continue;
    grid.fillBox(icx + dx, terrTopY + 2, icz + palHz, icx + dx, terrTopY + 5, icz + palHz, palaceGlow);
  }

  fillSteppedJapaneseRoof(
    grid,
    cx,
    cz,
    lowerTopY,
    16.5 / s,
    11.0 / s,
    3,
    terracotta,
    mortar,
    { skipRidge: true, cornerFlare: 1, shrinkEnd: 0.24 },
  );

  // Projecting front Karahafu royal entrance gable canopy with illuminated golden dragon crest on +Z front
  const porchZ0 = icz + palHz + 1;
  const porchZ1 = icz + palHz + 5;
  grid.fillBox(icx - 7, lowerTopY + 1, porchZ0, icx + 7, lowerTopY + 1, porchZ1, terracotta);
  grid.fillBox(icx - 5, lowerTopY + 2, porchZ0, icx + 5, lowerTopY + 2, porchZ1 - 1, vermilion);
  grid.fillBox(icx - 3, lowerTopY + 3, porchZ0, icx + 3, lowerTopY + 3, porchZ1 - 1, goldGlow);
  grid.fillBox(icx - 4, lowerTopY + 4, porchZ0, icx + 4, lowerTopY + 4, porchZ1 - 1, mortar);

  // Upper 3rd story palace chamber (8.5..11.0 m)
  const upHx = Math.round(11.8 / s);
  const upHz = Math.round(6.8 / s);
  grid.fillBox(icx - upHx, lowerTopY + 2, icz - upHz, icx + upHx, upperTopY, icz + upHz, vermilion);
  grid.fillBox(icx - upHx, upperTopY, icz - upHz, icx + upHx, upperTopY, icz + upHz, gold);
  for (let dx = -upHx + 3; dx <= upHx - 3; dx += 4) {
    grid.fillBox(icx + dx, lowerTopY + 3, icz + upHz, icx + dx + 1, upperTopY - 1, icz + upHz, palaceGlow);
    grid.fillBox(icx + dx, lowerTopY + 3, icz - upHz, icx + dx + 1, upperTopY - 1, icz - upHz, palaceGlow);
  }

  // 3. Sweeping Red-Terracotta Ryukyu-Kawara Gabled Top Roof (11.0..15.0 m) with White Mortar Ribs
  const topRoofBaseY = upperTopY;
  const topRoofLayers = topV - topRoofBaseY - 2;
  fillSteppedJapaneseRoof(
    grid,
    cx,
    cz,
    topRoofBaseY,
    14.5 / s,
    9.4 / s,
    topRoofLayers,
    terracotta,
    mortar,
    { ridgeLenRatio: 0.56, cornerFlare: 1, shrinkEnd: 0.88 },
  );

  const ridgeY = topRoofBaseY + topRoofLayers;
  const ridgeHalfX = Math.max(6, Math.round((14.5 / s) * 0.56));
  grid.fillBox(icx - ridgeHalfX, ridgeY, icz, icx + ridgeHalfX, ridgeY, icz, mortar);
  // Central golden flame ornament (kaen-hoju) + glowing twin dragon-head finials (ryuto)
  grid.fillBox(icx - 1, ridgeY + 1, icz, icx + 1, ridgeY + 1, icz, goldGlow);
  grid.set(icx, topV, icz, goldGlow);
  for (const side of [-1, 1]) {
    const rx = icx + side * ridgeHalfX;
    grid.fillBox(rx - side, ridgeY + 1, icz, rx, ridgeY + 1, icz, gold);
    grid.set(rx, topV, icz, goldGlow);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 11. Shibuya Scramble Crossing + SHIBUYA 109 & QFRONT LED Vision (48 m, voxelSize = 1.5 m)
// ---------------------------------------------------------------------------

function buildShibuyaScrambleRaw(): RawVoxelMesh {
  const s = 1.5;
  const skirtV = 3; // -4.5 m foundation skirt
  const nx = 61; // 91.5 m
  const nz = 61; // 91.5 m
  const topV = skirtV + Math.round(48 / s) - 1; // 32 * 1.5 = 48.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const asphalt = pal.add({ rgb: VOXEL_PALETTE.asphaltWet });
  const crosswalk = pal.add({ rgb: VOXEL_PALETTE.crosswalk });
  const sidewalk = pal.add({ rgb: VOXEL_PALETTE.sidewalkTile });
  const silver = pal.add({ rgb: COL.shibuyaSilver });
  const charcoal = pal.add({ rgb: COL.shibuyaCharcoal });
  const glass = pal.add({ rgb: COL.curtainGlass });
  const concreteMid = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const greenery = pal.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const red109 = pal.add({ rgb: COL.shibuya109Red, emit: 2.1 });
  const neonCyan = pal.add({ rgb: COL.neonCyan, emit: 1.95 });
  const neonMagenta = pal.add({ rgb: COL.neonMagenta, emit: 1.95 });
  const neonGold = pal.add({ rgb: COL.neonGold, emit: 1.85 });
  const neonEmerald = pal.add({ rgb: COL.neonEmerald, emit: 1.85 });
  const neonWhite = pal.add({ rgb: COL.neonWhite, emit: 2.0 });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.45 });
  const lampLed = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 2.2 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const roadY = skirtV;

  // 1. Subterranean foundation skirt + full scramble crossing asphalt plaza
  grid.fillBox(1, 0, 1, nx - 2, skirtV - 1, nz - 2, concreteDark);
  grid.fillBox(1, roadY, 1, nx - 2, roadY, nz - 2, asphalt);

  // Corner sidewalks leaving wide open crossing avenues (width ~27 m)
  const plazaHalf = 9;
  const corners: readonly [number, number, number, number][] = [
    [1, 1, icx - plazaHalf, icz - plazaHalf], // NW (SHIBUYA 109)
    [icx + plazaHalf, 1, nx - 2, icz - plazaHalf], // NE (QFRONT)
    [1, icz + plazaHalf, icx - plazaHalf, nz - 2], // SW (Center-Gai / Mark City)
    [icx + plazaHalf, icz + plazaHalf, nx - 2, nz - 2], // SE (Hachiko Square)
  ];
  for (const [x0, z0, x1, z1] of corners) {
    grid.fillBox(x0, roadY, z0, x1, roadY + 1, z1, sidewalk);
  }

  // 2. Iconic 5-Way Shibuya Scramble Crosswalk (4 perimeter zebra stripes + bold diagonal X scramble!)
  // North & South zebra crosswalks
  for (let dx = -plazaHalf + 2; dx <= plazaHalf - 2; dx += 2) {
    grid.fillBox(icx + dx, roadY, icz - plazaHalf - 1, icx + dx, roadY, icz - plazaHalf + 2, crosswalk);
    grid.fillBox(icx + dx, roadY, icz + plazaHalf - 2, icx + dx, roadY, icz + plazaHalf + 1, crosswalk);
  }
  // West & East zebra crosswalks
  for (let dz = -plazaHalf + 2; dz <= plazaHalf - 2; dz += 2) {
    grid.fillBox(icx - plazaHalf - 1, roadY, icz + dz, icx - plazaHalf + 2, roadY, icz + dz, crosswalk);
    grid.fillBox(icx + plazaHalf - 2, roadY, icz + dz, icx + plazaHalf + 1, roadY, icz + dz, crosswalk);
  }
  // Famous diagonal X scramble crosswalks cutting straight across the heart of the intersection
  for (let d = -plazaHalf + 1; d <= plazaHalf - 1; d++) {
    if (Math.abs(d) % 2 === 0) {
      grid.fillBox(icx + d - 1, roadY, icz + d, icx + d + 1, roadY, icz + d, crosswalk);
      grid.fillBox(icx + d - 1, roadY, icz - d, icx + d + 1, roadY, icz - d, crosswalk);
    }
  }
  // Streetlamps & Hachiko Square corner greenery island
  for (const [lx, lz] of [
    [icx - plazaHalf, icz - plazaHalf],
    [icx + plazaHalf, icz - plazaHalf],
    [icx - plazaHalf, icz + plazaHalf],
    [icx + plazaHalf, icz + plazaHalf],
  ] as const) {
    grid.fillBox(lx, roadY + 2, lz, lx, roadY + 5, lz, charcoal);
    grid.set(lx, roadY + 6, lz, lampLed);
  }
  grid.fillBox(icx + plazaHalf + 1, roadY + 2, icz + plazaHalf + 1, icx + plazaHalf + 4, roadY + 3, icz + plazaHalf + 4, greenery);

  // 3. SHIBUYA 109 Iconic Cylindrical Tower (NW corner, height = 48.0 m = topV)
  const c109x = icx - 17;
  const c109z = icz - 16;
  const r109 = 8.2;
  const y109Top = topV - 2;
  for (let y = roadY + 2; y <= y109Top; y++) {
    const hM = (y - skirtV) * s;
    const isMarquee = hM >= 36 && hM <= 42;
    const isLobby = hM <= 9;
    const isBand = y % 4 === 0;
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
        const facingCrossing = dx > -1 && dz > -1;
        if (isMarquee && facingCrossing) {
          const stripe = (Math.floor(dx + dz) + y) % 3 === 0;
          grid.set(x, y, z, stripe ? neonWhite : red109);
        } else if (isLobby) {
          grid.set(x, y, z, Math.abs(dx + dz) % 2 === 0 ? winWarm : glass);
        } else if (isBand) {
          grid.set(x, y, z, silver);
        } else {
          // Iconic vertical silver ribs + glowing accent slits
          const angSeg = Math.floor(((Math.atan2(dz, dx) + Math.PI) / TWO_PI) * 16);
          grid.set(x, y, z, angSeg % 4 === 0 ? silver : angSeg % 4 === 2 && facingCrossing ? neonMagenta : glass);
        }
      }
    }
  }
  // SHIBUYA 109 glowing rooftop drum crown & red beacon at exact 48.0 m
  grid.fillCylinderY(c109x + 0.5, y109Top + 1, topV - 1, c109z + 0.5, 5.2, 5.2, red109);
  grid.fillCylinderY(c109x + 0.5, topV - 1, topV - 1, c109z + 0.5, 3.5, 3.5, silver);
  grid.set(c109x, topV, c109z, beaconRed);

  // 4. QFRONT Giant LED Vision Building (NE corner, height = 45 m)
  const qx0 = icx + 11;
  const qx1 = nx - 4;
  const qz0 = 4;
  const qz1 = icz - 11;
  const qTop = toY(45);
  grid.fillBox(qx0, roadY + 2, qz0, qx1, qTop, qz1, charcoal);
  // 2F Starbucks wrap-around glowing window overlooking the crossing
  grid.fillBox(qx0, roadY + 3, qz1, qx1 - 2, roadY + 5, qz1, winWarm);
  grid.fillBox(qx0, roadY + 3, qz0 + 2, qx0, roadY + 5, qz1, winWarm);
  // Massive 3-band Giant QFRONT LED Vision facing SW across the scramble crossing!
  const screenPalette = [neonCyan, neonMagenta, neonGold, neonWhite, neonEmerald] as const;
  for (let y = roadY + 7; y <= qTop - 3; y++) {
    for (let x = qx0 + 1; x <= qx1 - 2; x++) {
      const tile = (Math.floor((x - qx0) / 3) + Math.floor((y - roadY) / 3)) % screenPalette.length;
      grid.set(x, y, qz1, screenPalette[tile]);
    }
    for (let z = qz0 + 2; z <= qz1 - 1; z++) {
      const tile = (Math.floor((z - qz0) / 3) + Math.floor((y - roadY) / 3) + 2) % screenPalette.length;
      grid.set(qx0, y, z, screenPalette[tile]);
    }
  }
  grid.fillBox(qx0 + 2, qTop + 1, qz0 + 2, qx1 - 2, qTop + 1, qz1 - 2, silver);

  // 5. Framing Commercial Neon Towers (SW & SE corners, heights 36..39 m) with vertical Japanese neon blades
  const fillNeonBlock = (x0: number, z0: number, x1: number, z1: number, topH: number, faceX: number, faceZ: number, seed: number) => {
    const ty = toY(topH);
    grid.fillBox(x0, roadY + 2, z0, x1, ty, z1, seed === 0 ? concreteMid : charcoal);
    for (let y = roadY + 4; y <= ty - 2; y += 3) {
      grid.fillBox(x0 + 1, y, faceZ, x1 - 1, y + 1, faceZ, (y + seed) % 2 === 0 ? winWarm : glass);
      grid.fillBox(faceX, y, z0 + 1, faceX, y + 1, z1 - 1, (y + seed) % 2 === 1 ? winWarm : glass);
    }
    // Colorful vertical Shibuya neon signage strips facing the crossing
    const signMats = [neonCyan, neonGold, neonMagenta, neonEmerald] as const;
    grid.fillBox(faceX, roadY + 6, faceZ, faceX, ty - 2, faceZ, signMats[seed % signMats.length]);
    grid.fillBox(
      faceX === x1 ? x1 - 3 : x0 + 3,
      roadY + 8,
      faceZ,
      faceX === x1 ? x1 - 3 : x0 + 3,
      ty - 3,
      faceZ,
      signMats[(seed + 2) % signMats.length],
    );
  };

  fillNeonBlock(4, icz + 11, icx - 11, nz - 5, 36, icx - 11, icz + 11, 0);
  fillNeonBlock(icx + 12, icz + 12, nx - 5, nz - 5, 39, icx + 12, icz + 12, 1);

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 12. Yokohama Cosmo Clock 21 Giant Ferris Wheel (112.5 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

function buildCosmoClock21Raw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 2; // -4.0 m pier foundation skirt
  const nx = 59; // 118 m wide (fits 100 m wheel + gondolas cleanly)
  const nz = 17; // 34 m deep
  const topV = skirtV + Math.round(112.5 / s) - 1; // 56 * 2.0 = 112.0 m (-0.44%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const white = pal.add({ rgb: COL.wheelWhite });
  const steel = pal.add({ rgb: COL.bridgeSteel });
  const darkHub = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  // Continuous animated nighttime neon rim & spoke strips (shader fxMode = 3 sweeps rainbow kaleidoscope!)
  const rimNeon = pal.add({ rgb: COL.wheelRimGlow, emit: 1.95 });
  const spokeNeon = pal.add({ rgb: COL.wheelSpokeGlow, emit: 1.65 });
  // Always-lit iconic green & white giant Cosmo Clock digital display
  const clockGreen = pal.add({ rgb: COL.clockGreen, emit: 2.0, alwaysLit: true });
  const clockWhite = pal.add({ rgb: COL.clockWhite, emit: 2.4, alwaysLit: true });
  const gondolaWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const gondolaColors = [
    pal.add({ rgb: COL.wheelWhite }),
    pal.add({ rgb: COL.gondolaBlue }),
    pal.add({ rgb: COL.gondolaCoral }),
    pal.add({ rgb: COL.gondolaYellow }),
    pal.add({ rgb: COL.gondolaMint }),
  ] as const;
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Waterfront Concrete Pier & Boarding Pavilion (-4.0..10.0 m)
  const pierHalfX = 18;
  const pierHalfZ = 6;
  grid.fillBox(icx - pierHalfX, 0, icz - pierHalfZ, icx + pierHalfX, skirtV - 1, icz + pierHalfZ, concreteDark);
  grid.fillBox(icx - pierHalfX, skirtV, icz - pierHalfZ, icx + pierHalfX, skirtV + 1, icz + pierHalfZ, concrete);
  const boardTop = toY(10.0);
  grid.fillBox(icx - 8, skirtV + 2, icz - 3, icx + 8, boardTop, icz + 3, white);
  grid.fillBox(icx - 6, skirtV + 3, icz - 3, icx + 6, boardTop - 1, icz - 3, gondolaWarm);
  grid.fillBox(icx - 6, skirtV + 3, icz + 3, icx + 6, boardTop - 1, icz + 3, gondolaWarm);

  // 2. Sculpted White Steel A-Frame Support Legs (splayed base converging to hub at y = 62 m)
  const hubY = toY(62.0);
  const wheelR = 23.5; // 94 m rim diameter + gondolas = ~100 m outer wheel hitting topV cleanly!
  const rimZ = 2; // Dual parallel wheel rims at z = icz +- 2 (8 m rim spacing)
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      drawStrut(grid, icx + sx * 15, skirtV + 1, icz + sz * 5, icx, hubY, icz + sz * (rimZ + 1), 0, white);
      drawStrut(grid, icx + sx * 14, skirtV + 1, icz + sz * 5, icx, hubY, icz + sz * (rimZ + 1), 0, white);
    }
    drawStrut(grid, icx + sx * 8, toY(32), icz - 4, icx + sx * 8, toY(32), icz + 4, 0, steel);
  }
  grid.fillBox(icx - 2, hubY - 2, icz - rimZ - 1, icx + 2, hubY + 2, icz + rimZ + 1, white);

  // 3. Giant 100 m Ferris Wheel Dual Rims (continuous neon outer ring + crisp white inner ring)
  const rimSteps = 180;
  for (let i = 0; i < rimSteps; i++) {
    const ang = (i / rimSteps) * TWO_PI;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const rxOuter = Math.round(icx + ca * wheelR);
    const ryOuter = Math.round(hubY + sa * wheelR);
    const rxInner = Math.round(icx + ca * (wheelR - 1.8));
    const ryInner = Math.round(hubY + sa * (wheelR - 1.8));

    // Continuous outer neon rims + structural inner white rings (greedy-merges cleanly & sweeps smoothly!)
    grid.set(rxOuter, ryOuter, icz - rimZ, rimNeon);
    grid.set(rxOuter, ryOuter, icz + rimZ, rimNeon);
    grid.set(rxInner, ryInner, icz - rimZ + 1, white);
    grid.set(rxInner, ryInner, icz + rimZ - 1, white);
    if (i % 9 === 0) {
      grid.fillBox(rxOuter, ryOuter, icz - rimZ + 1, rxOuter, ryOuter, icz + rimZ - 1, white);
    }
  }

  // 4. 16 Crisp Radial Spokes + 20 Colorful Illuminated Passenger Gondolas
  const spokeCount = 16;
  for (let k = 0; k < spokeCount; k++) {
    const ang = (k / spokeCount) * TWO_PI;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const ex = icx + ca * (wheelR - 1.5);
    const ey = hubY + sa * (wheelR - 1.5);
    const sMat = k % 2 === 0 ? spokeNeon : white;
    drawStrut(grid, icx + ca * 4.5, hubY + sa * 4.5, icz, ex, ey, icz, 0, sMat);
  }

  const gondolaCount = 20;
  for (let k = 0; k < gondolaCount; k++) {
    const ang = (k / gondolaCount) * TWO_PI;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const gx = Math.round(icx + ca * wheelR);
    const gy = Math.min(topV - 1, Math.round(hubY + sa * wheelR));
    const podMat = gondolaColors[k % gondolaColors.length];
    grid.fillBox(gx, gy - 1, icz - 1, gx + (ca >= 0 ? 1 : -1), gy, icz + 1, podMat);
    grid.set(gx, gy, icz - 1, gondolaWarm);
    grid.set(gx, gy, icz + 1, gondolaWarm);
  }

  // 5. Iconic Giant Central Digital Clock Hub on BOTH Front & Back Faces (~16 m diameter)
  const hubR = 4;
  for (let dy = -hubR; dy <= hubR; dy++) {
    for (let dx = -hubR; dx <= hubR; dx++) {
      const d = Math.hypot(dx, dy);
      if (d > hubR + 0.35) continue;
      const isBezel = d > hubR - 0.9;
      const isDigit =
        !isBezel &&
        Math.abs(dy) <= 1 &&
        (Math.abs(dx) === 2 || (dx === 0 && dy === 0));
      const faceMat = isBezel ? darkHub : isDigit ? clockWhite : clockGreen;
      grid.fillBox(icx + dx, hubY + dy, icz - rimZ - 1, icx + dx, hubY + dy, icz + rimZ + 1, darkHub);
      grid.set(icx + dx, hubY + dy, icz - rimZ - 1, faceMat);
      grid.set(icx + dx, hubY + dy, icz + rimZ + 1, faceMat);
    }
  }

  // 6. Always-lit red aviation obstacle beacons at the 112.0 m wheel crown
  grid.set(icx, topV, icz - 1, beaconRed);
  grid.set(icx, topV, icz + 1, beaconRed);

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 13. Fuji TV Odaiba HQ — Kenzo Tange Megastructure & Hachitama Sphere (123 m, voxelSize = 2.0 m)
// ---------------------------------------------------------------------------

function buildFujiTvOdaibaRaw(): RawVoxelMesh {
  const s = 2.0;
  const skirtV = 2; // -4.0 m foundation skirt
  const nx = 109; // 218 m wide (covers real 211 m span!)
  const nz = 39; // 78 m deep
  const topV = skirtV + Math.round(123 / s) - 1; // 62 * 2.0 = 124.0 m (+0.8%)
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const titanium = pal.add({ rgb: COL.titaniumLight });
  const titaniumMid = pal.add({ rgb: COL.titaniumMid });
  const titaniumDark = pal.add({ rgb: COL.titaniumDark });
  const glass = pal.add({ rgb: COL.curtainGlass });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.35 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.30 });
  const sphereGlowCyan = pal.add({ rgb: COL.neonCyan, emit: 1.75 });
  const sphereGlowGold = pal.add({ rgb: COL.neonGold, emit: 1.65 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Monumental 7-Story Studio Podium Base (-4..22 m) + Grand Open-Air Front Staircase
  const podTop = toY(22);
  const podHx = Math.round(98 / s); // 49 voxels (196 m)
  const podHz = Math.round(28 / s); // 14 voxels (56 m)
  grid.fillBox(icx - podHx, 0, icz - podHz, icx + podHx, skirtV - 1, icz + podHz, concreteDark);
  grid.fillBox(icx - podHx, skirtV, icz - podHz, icx + podHx, podTop, icz + podHz, titaniumMid);
  // Crisp structural grid bands on podium facade
  for (let y = skirtV + 2; y <= podTop - 1; y += 3) {
    grid.fillBox(icx - podHx, y, icz + podHz, icx + podHx, y, icz + podHz, titanium);
    grid.fillBox(icx - podHx, y, icz - podHz, icx + podHx, y, icz - podHz, titanium);
    if (y === skirtV + 5) {
      grid.fillBox(icx - podHx + 3, y - 1, icz + podHz, icx + podHx - 3, y - 1, icz + podHz, winCool);
    }
  }
  // Iconic sweeping open-air front ceremonial staircase ascending to 7F rooftop garden
  for (let step = 0; step < 8; step++) {
    const sy = skirtV + step + 1;
    const sz = icz + podHz + (8 - step);
    grid.fillBox(icx - 8, skirtV, sz, icx + 8, sy, sz, titanium);
  }

  // 2. Twin Kenzo Tange Metallic Titanium Grid Towers (West & East wings, 22..122 m)
  const towerTop = topV - 1;
  const wingInner = 11; // 44 m wide open central atrium canyon!
  const wingOuter = 44; // 66 m wide each wing
  const wingHz = 11; // 44 m deep

  for (const side of [-1, 1]) {
    const x0 = side < 0 ? icx - wingOuter : icx + wingInner;
    const x1 = side < 0 ? icx - wingInner : icx + wingOuter;
    grid.fillBox(x0, podTop + 1, icz - wingHz, x1, towerTop, icz + wingHz, titaniumMid);

    // Signature Kenzo Tange bold structural grid frame + recessed illuminated office/studio windows
    for (let y = podTop + 1; y <= towerTop; y++) {
      const isHorizBeam = (y - podTop) % 5 === 0 || y === towerTop;
      const floorIdx = Math.floor((y - podTop) / 5);
      for (let x = x0; x <= x1; x++) {
        const isVertCol = (x - x0) % 6 === 0 || x === x0 || x === x1;
        if (isHorizBeam || isVertCol) {
          grid.set(x, y, icz - wingHz, titanium);
          grid.set(x, y, icz + wingHz, titanium);
        } else {
          const bay = Math.floor((x - x0) / 6);
          const rF = hash2i(bay + (side > 0 ? 31 : 7), floorIdx);
          const rB = hash2i(bay + (side > 0 ? 59 : 19), floorIdx);
          grid.set(x, y, icz + wingHz, rF < 0.45 ? winCool : rF < 0.65 ? winWarm : glass);
          grid.set(x, y, icz - wingHz, rB < 0.42 ? winCool : rB < 0.60 ? winWarm : glass);
        }
      }
      for (let z = icz - wingHz; z <= icz + wingHz; z++) {
        const isVertCol = (z - (icz - wingHz)) % 5 === 0 || z === icz - wingHz || z === icz + wingHz;
        const outerX = side < 0 ? x0 : x1;
        const innerX = side < 0 ? x1 : x0;
        if (isHorizBeam || isVertCol) {
          grid.set(outerX, y, z, titanium);
          grid.set(innerX, y, z, titanium);
        } else {
          const zBay = Math.floor((z - (icz - wingHz)) / 5);
          const r = hash2i(zBay + (side > 0 ? 73 : 29), floorIdx);
          const m = r < 0.44 ? winCool : r < 0.60 ? winWarm : glass;
          grid.set(outerX, y, z, m);
          grid.set(innerX, y, z, m);
        }
      }
    }

    // Rooftop broadcast accent & always-lit red aviation beacons at top corners
    grid.fillBox(x0 + 4, towerTop + 1, icz - 4, x1 - 4, towerTop + 1, icz + 4, titaniumDark);
    grid.set(x0 + 1, topV, icz - wingHz + 1, beaconRed);
    grid.set(x1 - 1, topV, icz + wingHz - 1, beaconRed);
  }

  // 3. Three Iconic Suspended Open-Air Sky Corridors linking West & East Towers across the open canyon
  const corridorHeightsM = [48, 76, 104];
  for (const chM of corridorHeightsM) {
    const cy0 = toY(chM);
    const cy1 = cy0 + 2;
    const cz0 = icz - 8;
    const cz1 = icz - 2;
    grid.fillBox(icx - wingInner, cy0, cz0, icx + wingInner, cy1, cz1, titanium);
    grid.fillBox(icx - wingInner + 1, cy0 + 1, cz0, icx + wingInner - 1, cy0 + 1, cz0, winCool);
    grid.fillBox(icx - wingInner + 1, cy0 + 1, cz1, icx + wingInner - 1, cy0 + 1, cz1, winCool);
  }

  // 4. Famous Suspended Titanium Observation Sphere — "Hachitama" (32 m diameter, r = 16 m = 8 voxels!)
  const sphY = toY(80);
  const sphZ = icz + 7; // Cantilevered dramatically forward toward Tokyo Bay & Rainbow Bridge
  const sphR = 8.0;

  // Steel diagonal cradle struts anchoring Hachitama into both twin grid towers
  for (const side of [-1, 1]) {
    drawStrut(grid, icx + side * wingInner, sphY - 7, icz + 4, icx + side * 4, sphY - 3, sphZ, 1, titanium);
    drawStrut(grid, icx + side * wingInner, sphY + 7, icz + 4, icx + side * 4, sphY + 3, sphZ, 1, titanium);
    drawStrut(grid, icx + side * wingInner, sphY, icz + 5, icx + side * 5, sphY, sphZ, 1, titanium);
  }

  grid.fillEllipsoid(cx, sphY + 0.5, sphZ + 0.5, sphR, sphR, sphR, (x, y, z, d2) => {
    if (d2 < 0.72) return titaniumDark;
    const dy = y - sphY;
    const dx = x - icx;
    const dz = z - sphZ;
    // Equatorial panoramic glass deck + luminous cyan/gold night rings around Hachitama
    if (Math.abs(dy) === 0) return sphereGlowCyan;
    if (Math.abs(dy) === 1 && dz > 0) return sphereGlowGold;
    // Crisp metallic titanium structural latitude/longitude grid ribs
    if (Math.abs(dy) % 3 === 0 || Math.abs(dx) % 4 === 0) return titanium;
    return titaniumMid;
  });

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 14. Goryokaku Tower — White Pentagonal Shaft & Star Observatory (107 m, voxelSize = 1.0 m)
// ---------------------------------------------------------------------------

function buildGoryokakuTowerRaw(): RawVoxelMesh {
  const s = 1.0;
  const skirtV = 4; // -4.0 m foundation skirt
  const nx = 37; // 37 m
  const nz = 37; // 37 m
  const topV = skirtV + Math.round(107 / s) - 1; // 107 * 1.0 = 107.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const white = pal.add({ rgb: COL.goryokakuWhite });
  const trim = pal.add({ rgb: COL.goryokakuTrim });
  const glass = pal.add({ rgb: COL.curtainGlass });
  const obsWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.75 });
  const obsCool = pal.add({ rgb: COL.crownGlow, emit: 1.65 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Star-Motif Glazed Base Atrium (-4..14 m)
  const atrTop = toY(14);
  for (let y = 0; y <= atrTop; y++) {
    const isSkirt = y < skirtV;
    const isCap = y === atrTop || y === atrTop - 1;
    const outerR = isSkirt ? 15.0 : 14.2;
    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        const r = pentagonRatio(dx, dz, outerR);
        if (r > 1.0) continue;
        if (isSkirt) {
          grid.set(x, y, z, concreteDark);
        } else if (isCap || r < 0.84) {
          grid.set(x, y, z, white);
        } else {
          const isMullion = (x + z) % 4 === 0 || y === skirtV;
          grid.set(x, y, z, isMullion ? white : obsWarm);
        }
      }
    }
  }

  // 2. Crisp Snow-White Pentagonal Structural Shaft (14..82 m)
  const deckY0 = toY(82);
  for (let y = atrTop + 1; y < deckY0; y++) {
    const isCollar = (y - atrTop) % 12 === 0;
    const shaftR = isCollar ? 6.4 : 6.0;
    for (let z = icx - 8; z <= icx + 8; z++) {
      const dz = z + 0.5 - cz;
      for (let x = icx - 8; x <= icx + 8; x++) {
        const dx = x + 0.5 - cx;
        const r = pentagonRatio(dx, dz, shaftR);
        if (r > 1.0) continue;
        if (r < 0.72) {
          grid.set(x, y, z, trim);
          continue;
        }
        // Narrow vertical elevator-view glass slit down front & back + crisp white pentagonal shell
        const isGlassSlit = !isCollar && Math.abs(dx) < 0.9 && dz < -3.0;
        const isNightRib = (y - atrTop) % 12 === 6 && Math.abs(dx) < 0.9 && dz > 3.0;
        grid.set(x, y, z, isGlassSlit ? glass : isNightRib ? obsCool : isCollar ? trim : white);
      }
    }
  }

  // 3. Iconic Cantilevered 5-Pointed Star Glass Observation Deck (82..96 m)
  const deckY1 = toY(96);
  for (let y = deckY0; y <= deckY1; y++) {
    const t = (y - deckY0) / Math.max(1, deckY1 - deckY0);
    let outerR = 16.5;
    let innerR = 9.8;
    let isCap = false;
    if (y <= deckY0 + 2) {
      const f = (y - deckY0) / 2;
      outerR = 7.5 + (16.5 - 7.5) * f;
      innerR = 6.2 + (9.8 - 6.2) * f;
      isCap = true;
    } else if (y >= deckY1 - 2) {
      const f = (y - (deckY1 - 2)) / 2;
      outerR = 16.5 - 3.0 * f;
      innerR = 9.8 - 1.5 * f;
      isCap = true;
    }
    const isMidBand = y === Math.round((deckY0 + deckY1) * 0.5);
    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        const sr = star5Ratio(dx, dz, outerR, innerR);
        if (sr > 1.0) continue;
        if (isCap || isMidBand || sr < 0.80) {
          grid.set(x, y, z, isMidBand ? trim : white);
        } else {
          // Crisp wrap-around panoramic observation glass glowing warmly across all 5 star points
          grid.set(x, y, z, t < 0.5 ? obsWarm : obsCool);
        }
      }
    }
  }

  // 4. White Crown Collar & Lightning Spire with Always-Lit Red Beacon (96..107 m)
  const spireBase = toY(100);
  for (let y = deckY1 + 1; y <= spireBase; y++) {
    const f = (y - deckY1) / Math.max(1, spireBase - deckY1);
    const r = 6.5 - 4.0 * f;
    grid.fillCylinderY(cx, y, y, cz, r, r, y === spireBase ? obsCool : white);
  }
  for (let y = spireBase + 1; y <= topV; y++) {
    grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : white);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 15. Itsukushima Shrine Main Pavilion & Sea Corridors (11 m, voxelSize = 0.5 m, waterLevel)
// ---------------------------------------------------------------------------

function buildItsukushimaShrineRaw(): RawVoxelMesh {
  const s = 0.5;
  const skirtV = 7; // -3.5 m submerged tidal wooden stilt pilings
  const nx = 155; // 77.5 m east-west sea corridors
  const nz = 97; // 48.5 m north-south from Honden to Hirabutai sea stage
  const topV = skirtV + Math.round(11 / s) - 1; // 22 * 0.5 = 11.0 m exact
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const wetPiling = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const deckWood = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const barkRoof = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const barkRidge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.05 });
  const hallGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.55 });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const deckY = toY(1.5); // Raised 1.5 m above Miyajima sea level!

  /** Helper: raise submerged pilings beneath a rectangular platform `[x0..x1] x [z0..z1]`. */
  const supportPilings = (x0: number, z0: number, x1: number, z1: number, step: number) => {
    for (let z = z0; z <= z1; z += step) {
      for (let x = x0; x <= x1; x += step) {
        grid.fillBox(x, 0, z, x, deckY - 1, z, wetPiling);
      }
    }
  };

  // 1. Hirabutai Over-Water Ceremonial Stage Deck (-Z front projecting toward the Floating Torii!)
  const hiraHx = 18; // 18 m wide
  const hiraZ0 = icz - 42; // Projects 21 m seaward toward Torii
  const hiraZ1 = icz - 4;
  supportPilings(icx - hiraHx + 1, hiraZ0 + 1, icx + hiraHx - 1, hiraZ1, 9);
  grid.fillBox(icx - hiraHx, deckY, hiraZ0, icx + hiraHx, deckY, hiraZ1, deckWood);
  // Vermilion balustrade railings (koran) along Hirabutai outer edges
  grid.fillBox(icx - hiraHx, deckY + 1, hiraZ0, icx + hiraHx, deckY + 1, hiraZ0, vermilion);
  grid.fillBox(icx - hiraHx, deckY + 1, hiraZ0, icx - hiraHx, deckY + 1, hiraZ1, vermilion);
  grid.fillBox(icx + hiraHx, deckY + 1, hiraZ0, icx + hiraHx, deckY + 1, hiraZ1, vermilion);

  // Twin front sea-lantern pillars (hito-gata / toro) glowing warmly at the seaward stage corners
  for (const sx of [-hiraHx + 1, hiraHx - 1]) {
    grid.fillBox(icx + sx, deckY + 1, hiraZ0 + 1, icx + sx, deckY + 3, hiraZ0 + 1, wetPiling);
    grid.set(icx + sx, deckY + 4, hiraZ0 + 1, lanternWarm);
    grid.set(icx + sx, deckY + 5, hiraZ0 + 1, barkRidge);
  }

  // Raised Vermilion Takabutai Dance Stage centered on Hirabutai
  const takaHx = 8;
  const takaZ0 = icz - 28;
  const takaZ1 = icz - 16;
  grid.fillBox(icx - takaHx, deckY + 1, takaZ0, icx + takaHx, deckY + 2, takaZ1, vermilion);
  grid.fillBox(icx - takaHx + 1, deckY + 2, takaZ0 + 1, icx + takaHx - 1, deckY + 2, takaZ1 - 1, deckWood);

  // 2. Main Sanctuary — Haiden & Honden Pavilion (center-rear `+Z`, height = 11.0 m = topV)
  const mainHx = 24; // 24 m wide
  const mainZ0 = icz - 4;
  const mainZ1 = icz + 26;
  const mainWallTop = toY(5.5);
  supportPilings(icx - mainHx + 1, mainZ0 + 1, icx + mainHx - 1, mainZ1 - 1, 10);
  grid.fillBox(icx - mainHx, deckY, mainZ0, icx + mainHx, deckY, mainZ1, deckWood);

  // Sanctuary walls: crisp vermilion colonnade pillars + white plaster upper frieze + warm interior lantern glow
  grid.fillBox(icx - mainHx + 2, deckY + 1, mainZ0 + 2, icx + mainHx - 2, mainWallTop, mainZ1 - 2, plaster);
  for (let x = icx - mainHx + 2; x <= icx + mainHx - 2; x += 4) {
    grid.fillBox(x, deckY + 1, mainZ0 + 2, x, mainWallTop, mainZ0 + 2, vermilion);
    grid.fillBox(x, deckY + 1, mainZ1 - 2, x, mainWallTop, mainZ1 - 2, vermilion);
    if (Math.abs(x - icx) <= 14) {
      grid.fillBox(x + 1, deckY + 2, mainZ0 + 2, x + 2, deckY + 4, mainZ0 + 2, hallGlow);
      grid.set(x, mainWallTop - 1, mainZ0 + 1, lanternWarm);
    }
  }
  for (let z = mainZ0 + 2; z <= mainZ1 - 2; z += 4) {
    grid.fillBox(icx - mainHx + 2, deckY + 1, z, icx - mainHx + 2, mainWallTop, z, vermilion);
    grid.fillBox(icx + mainHx - 2, deckY + 1, z, icx + mainHx - 2, mainWallTop, z, vermilion);
  }
  // Sweeping Hiwada-buki cypress-bark Irimoya main roof hitting exact topV = 11.0 m
  const mainCenterZ = (mainZ0 + mainZ1) * 0.5 + 0.5;
  const roofLayers = topV - mainWallTop - 1;
  fillSteppedJapaneseRoof(
    grid,
    cx,
    mainCenterZ,
    mainWallTop,
    mainHx + 3,
    (mainZ1 - mainZ0) * 0.5 + 3,
    roofLayers,
    barkRoof,
    barkRidge,
    { ridgeLenRatio: 0.54, cornerFlare: 1, shrinkEnd: 0.88 },
  );
  // Gilded ridge finials at both gable ends
  const mainRidgeHalf = Math.max(4, Math.round((mainHx + 3) * 0.54));
  grid.set(icx - mainRidgeHalf, topV, Math.round(mainCenterZ - 0.5), gold);
  grid.set(icx + mainRidgeHalf, topV, Math.round(mainCenterZ - 0.5), gold);

  // 3. Symmetrical East & West Vermilion Sea Corridors (Kairo) wrapping around the tidal cove!
  const kairoWallTop = toY(4.5);
  const fillCorridorRun = (x0: number, z0: number, x1: number, z1: number, runAxis: 'x' | 'z') => {
    supportPilings(x0, z0, x1, z1, 8);
    grid.fillBox(x0, deckY, z0, x1, deckY, z1, deckWood);
    if (runAxis === 'x') {
      // Open vermilion pillar bays along X with hanging warm bronze lanterns
      for (let x = x0; x <= x1; x += 6) {
        grid.fillBox(x, deckY + 1, z0, x, kairoWallTop, z0, vermilion);
        grid.fillBox(x, deckY + 1, z1, x, kairoWallTop, z1, vermilion);
        if (x + 3 <= x1) grid.set(x + 3, kairoWallTop - 1, z0, lanternWarm);
      }
      // Horizontal vermilion eaves beams + pitched cypress-bark corridor roof
      grid.fillBox(x0, kairoWallTop, z0, x1, kairoWallTop, z0, vermilion);
      grid.fillBox(x0, kairoWallTop, z1, x1, kairoWallTop, z1, vermilion);
      const midZ = Math.round((z0 + z1) * 0.5);
      const halfZ = Math.max(2, Math.round((z1 - z0) * 0.5));
      for (let l = 0; l <= 3; l++) {
        const rz = Math.max(0, halfZ + 1 - l);
        grid.fillBox(x0 - 1, kairoWallTop + 1 + l, midZ - rz, x1 + 1, kairoWallTop + 1 + l, midZ + rz, l === 3 ? barkRidge : barkRoof);
      }
    } else {
      for (let z = z0; z <= z1; z += 6) {
        grid.fillBox(x0, deckY + 1, z, x0, kairoWallTop, z, vermilion);
        grid.fillBox(x1, deckY + 1, z, x1, kairoWallTop, z, vermilion);
        if (z + 3 <= z1) {
          const innerX = x0 < icx ? x1 : x0;
          grid.set(innerX, kairoWallTop - 1, z + 3, lanternWarm);
        }
      }
      grid.fillBox(x0, kairoWallTop, z0, x0, kairoWallTop, z1, vermilion);
      grid.fillBox(x1, kairoWallTop, z0, x1, kairoWallTop, z1, vermilion);
      const midX = Math.round((x0 + x1) * 0.5);
      const halfX = Math.max(2, Math.round((x1 - x0) * 0.5));
      for (let l = 0; l <= 3; l++) {
        const rx = Math.max(0, halfX + 1 - l);
        grid.fillBox(midX - rx, kairoWallTop + 1 + l, z0 - 1, midX + rx, kairoWallTop + 1 + l, z1 + 1, l === 3 ? barkRidge : barkRoof);
      }
    }
  };

  // West & East transverse sea corridors extending out from main pavilion
  const wingOuter = 72; // 36 m from center (72 m total width!)
  fillCorridorRun(icx - wingOuter, icz + 2, icx - mainHx + 1, icz + 10, 'x');
  fillCorridorRun(icx + mainHx - 1, icz + 2, icx + wingOuter, icz + 10, 'x');
  // Forward-turning East & West seaward return corridors framing the Hirabutai tidal cove
  fillCorridorRun(icx - wingOuter, icz - 28, icx - wingOuter + 8, icz + 10, 'z');
  fillCorridorRun(icx + wingOuter - 8, icz - 28, icx + wingOuter, icz + 10, 'z');

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// 16. Chureito Pagoda — Vermilion 5-Story Pagoda & Spring Sakura Accents (19.5 m, voxelSize = 0.4 m)
// ---------------------------------------------------------------------------

function buildChureitoPagodaRaw(): RawVoxelMesh {
  const s = 0.4;
  const skirtV = 15; // -6.0 m deep hillside retaining wall skirt for Arakurayama ridge
  const nx = 45; // 18.0 m
  const nz = 45; // 18.0 m
  const topV = skirtV + Math.round(19.5 / s) - 1;
  const ny = topV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stoneLight = pal.add({ rgb: COL.ishigakiLight });
  const stoneDark = pal.add({ rgb: COL.ishigakiDark });
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const roofTile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const bronze = pal.add({ rgb: COL.sorinBronze });
  const goldGlow = pal.add({ rgb: COL.shachihokoGlow, emit: 1.45 });
  const lanternWarm = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.0 });
  const bark = pal.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const sakuraDark = pal.add({ rgb: [0.055, 0.17, 0.038] });
  const sakuraMid = pal.add({ rgb: [0.105, 0.29, 0.06] });
  const sakuraLight = pal.add({ rgb: [0.19, 0.4, 0.095] });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Arakurayama Stone Retaining Terrace & Ceremonial Approach Steps (-6.0..2.0 m)
  const terrTop = toY(2.0);
  const terrHalf = 17; // 13.6 m x 13.6 m stone plaza
  for (let y = 0; y <= terrTop; y++) {
    const isSkirt = y < skirtV;
    const t = isSkirt ? 0 : (y - skirtV) / Math.max(1, terrTop - skirtV);
    const h = terrHalf - Math.round(t * 1.2);
    grid.fillBox(icx - h, y, icz - h, icx + h, y, icz + h, y % 2 === 0 ? stoneLight : stoneDark);
  }
  // Front stone approach steps on +Z side + flanking stone lanterns (ishidoro)
  for (let step = 0; step < 5; step++) {
    grid.fillBox(icx - 4, skirtV, icz + terrHalf - 1 + (4 - step), icx + 4, skirtV + step, icz + terrHalf - 1 + (4 - step), stoneLight);
  }
  for (const sx of [-7, 7]) {
    const lx = icx + sx;
    const lz = icz + terrHalf - 3;
    grid.fillBox(lx, terrTop + 1, lz, lx, terrTop + 3, lz, stoneDark);
    grid.set(lx, terrTop + 4, lz, lanternWarm);
    grid.fillBox(lx - 1, terrTop + 5, lz - 1, lx + 1, terrTop + 5, lz + 1, stoneLight);
  }

  // Observation deck and open timber guard rail on the downhill edge.
  grid.fillBox(icx - 16, terrTop, icz - 17, icx + 16, terrTop, icz - 12, woodDark);
  for (let x = -16; x <= 16; x += 4) {
    grid.fillBox(icx + x, terrTop + 1, icz - 16, icx + x, terrTop + 2, icz - 16, woodDark);
  }
  grid.fillBox(icx - 16, terrTop + 3, icz - 16, icx + 16, terrTop + 3, icz - 16, bark);

  // 2. Iconic Vermilion Five-Story Pagoda (2.0..15.8 m)
  const stories = [
    { y0: 2.4, y1: 4.4, wallH: 6, eaveH: 10.6, roofLayers: 2 },
    { y0: 5.2, y1: 6.8, wallH: 5, eaveH: 9.6, roofLayers: 2 },
    { y0: 7.6, y1: 9.2, wallH: 5, eaveH: 8.6, roofLayers: 2 },
    { y0: 10.0, y1: 11.6, wallH: 4, eaveH: 7.6, roofLayers: 2 },
    { y0: 12.4, y1: 14.0, wallH: 4, eaveH: 6.8, roofLayers: 4 },
  ] as const;

  for (let si = 0; si < stories.length; si++) {
    const st = stories[si];
    const vy0 = toY(st.y0);
    const vy1 = toY(st.y1);
    const h = st.wallH;

    // Vermilion structural walls + crisp white plaster upper band + dark timber lintel
    grid.fillBox(icx - h, vy0, icz - h, icx + h, vy1, icz + h, vermilion);
    grid.fillBox(icx - h, vy0 + 1, icz - h, icx + h, vy1 - 1, icz + h, plaster);
    // Corner red columns framing the white upper panels
    for (const sx of [-h, h]) {
      for (const sz of [-h, h]) {
        grid.fillBox(icx + sx, vy0, icz + sz, icx + sx, vy1, icz + sz, vermilion);
      }
    }
    // Warm glowing central lattice doors on all 4 facades
    const doorTop = Math.max(vy0 + 1, vy1 - 2);
    grid.fillBox(icx - 1, vy0 + 1, icz - h, icx + 1, doorTop, icz - h, si === 0 || si === 4 ? lanternWarm : woodDark);
    grid.fillBox(icx - 1, vy0 + 1, icz + h, icx + 1, doorTop, icz + h, si === 0 || si === 4 ? lanternWarm : woodDark);
    grid.fillBox(icx - h, vy0 + 1, icz - 1, icx - h, doorTop, icz + 1, si === 0 ? lanternWarm : woodDark);
    grid.fillBox(icx + h, vy0 + 1, icz - 1, icx + h, doorTop, icz + 1, si === 0 ? lanternWarm : woodDark);
    // Projecting vermilion galleries with short balusters at each corner.
    if (si > 0) {
      const b = h + 2;
      grid.fillBox(icx - b, vy0, icz - b, icx + b, vy0, icz + b, vermilion);
      for (const dx of [-b, b]) for (const dz of [-b, b]) {
        grid.set(icx + dx, vy0 + 1, icz + dz, vermilion);
      }
    }

    // Sweeping dark-slate kawara tiled roof with upturned corner eaves
    const isTopRoof = si === stories.length - 1;
    fillSteppedJapaneseRoof(
      grid,
      cx,
      cz,
      vy1,
      st.eaveH,
      st.eaveH,
      st.roofLayers,
      roofTile,
      roofRidge,
      { skipRidge: !isTopRoof, ridgeLenRatio: 0.16, cornerFlare: 1, shrinkEnd: isTopRoof ? 0.85 : 0.34 },
    );

    // Projecting tokyō brackets, exposed rafter tails and corner fūtaku.
    const edge = Math.round(st.eaveH);
    for (const side of [-1, 1]) {
      for (let d = -edge + 2; d <= edge - 2; d += 3) {
        grid.set(icx + d, vy1 - 1, icz + side * (edge - 1), vermilion);
        grid.set(icx + side * (edge - 1), vy1 - 1, icz + d, vermilion);
      }
      for (const cross of [-1, 1]) {
        const x = icx + side * edge;
        const z = icz + cross * edge;
        grid.fillBox(x - side, vy1 + 1, z, x, vy1 + 1, z, roofRidge);
        grid.set(x, vy1 - 1, z, bronze);
        grid.set(x, vy1 - 2, z, goldGlow);
        grid.fillBox(icx + side * h, vy1 - 1, icz + cross * h,
          icx + side * (h + 1), vy1 - 1, icz + cross * (h + 1), vermilion);
      }
    }
  }

  // Half-pitch finial keeps nine distinct bronze rings in the last four metres.
  const spire = new DenseVoxelGrid(5, 20, 5);
  spire.fillBox(0, 0, 0, 4, 0, 4, bronze);
  spire.fillBox(2, 1, 2, 2, 19, 2, bronze);
  for (let i = 0; i < 9; i++) {
    const y = 1 + 2 * i;
    const r = i < 3 ? 2 : 1;
    spire.fillBox(2 - r, y, 2 - r, 2 + r, y, 2 + r, i % 3 === 2 ? goldGlow : bronze);
  }
  spire.set(2, 19, 2, goldGlow);

  // 4. Subtle Sculpted Spring Sakura Cherry Tree Accents flanking the stone terrace
  const plantSakura = (tx: number, tz: number, crownH: number) => {
    grid.fillBox(tx, terrTop + 1, tz, tx, terrTop + crownH, tz, bark);
    drawStrut(grid, tx, terrTop + crownH - 2, tz, tx + (tx < icx ? -2 : 2), terrTop + crownH + 1, tz + 1, 0, bark);
    const cyCrown = terrTop + crownH + 2;
    grid.fillEllipsoid(tx + 0.5, cyCrown, tz + 0.5, 4.4, 3.0, 4.2, (x, y, _z, d2) => {
      if (y > cyCrown + 0.8) return sakuraLight;
      return (x + y) % 2 === 0 && d2 > 0.45 ? sakuraDark : sakuraMid;
    });
  };
  plantSakura(icx - 13, icz + 11, 5);
  plantSakura(icx + 13, icz + 10, 6);

  return mergeRawVoxelMeshes([
    meshVoxelGrid(grid, pal, { voxelSize: s, origin: [-cx * s, -skirtV * s, -cz * s] }),
    meshVoxelGrid(spire, pal, { voxelSize: s / 2, origin: [-0.5, 15.6, -0.5] }),
  ]);
}

// Metric dioramas use signed, inclusive cell coordinates around the surveyed
// centre. Keep solids filled so the greedy mesher never emits internal walls.
function diorama(step: number, halfX: number, minZ: number, maxZ: number, depth: number, height: number) {
  const grid = new DenseVoxelGrid(2 * halfX + 1, depth + height, maxZ - minZ + 1);
  const palette = new VoxelPalette();
  const paint = (rgb: LinearRGB, emit = 0, alwaysLit = false) => palette.add({ rgb, emit, alwaysLit });
  const box = (x: number, y: number, z: number, X: number, Y: number, Z: number, m: number) =>
    grid.fillBox(x + halfX, y + depth, z - minZ, X + halfX, Y + depth, Z - minZ, m);
  const dot = (x: number, y: number, z: number, m: number) => grid.set(x + halfX, y + depth, z - minZ, m);
  const finish = () => meshVoxelGrid(grid, palette, {
    voxelSize: step, origin: [-(halfX + 0.5) * step, -depth * step, (minZ - 0.5) * step], greedy: true,
  });
  return { box, dot, paint, finish };
}

// Front (+Z) is the street side. Recess the shop displays behind the mullions
// so the shelves and luminous ceiling are visible through the open window bays.
function buildKawaguchikoLawsonRaw(): RawVoxelMesh {
  const { box, dot, paint, finish } = diorama(0.25, 58, -25, 90, 16, 19);
  const white = paint([0.86, 0.89, 0.93]);
  // Backlit convenience-store fascia & interior ceiling stay crisp even on the north-facing shaded facade.
  const blue = paint([0.02, 0.25, 0.88], 0.38, true);
  const logoBlue = paint([0.008, 0.14, 0.70], 0.16, true);
  const pink = paint([0.95, 0.18, 0.40], 0.32, true);
  const light = paint([1, 0.90, 0.68], 2.1);
  const sign = paint([0.96, 0.98, 1.0], 0.58, true);
  const steel = paint([0.48, 0.55, 0.62]);
  const glass = paint([0.09, 0.21, 0.29], 0.45);
  const asphalt = paint([0.083, 0.091, 0.105]);
  const products = [pink, blue, paint([0.96, 0.53, 0.08], 0.65, true), paint([0.07, 0.5, 0.29], 0.55, true), light];
  box(-58, -16, -25, 58, 0, 90, asphalt);
  box(-44, 1, -24, 44, 13, 21, white);
  box(-45, 1, 22, 45, 1, 31, steel);
  box(-36, 2, 15, 36, 12, 21, 0);
  box(-36, 2, 14, 36, 12, 14, glass);
  for (const y of [3, 6, 9]) {
    box(-36, y, 15, 36, y, 16, white);
    for (let x = -36; x < 36; x += 2) {
      box(x, y + 1, 15, x + 1, y + 1, 15, products[Math.floor(hash2i(x, y) * products.length)]);
    }
  }
  for (const z of [16, 20]) box(-36, 12, z, 36, 12, z, light);
  for (let x = -36; x <= 36; x += 9) box(x, 2, 21, x, 12, 21, steel);
  box(-36, 10, 21, 36, 10, 21, glass);
  for (const x of [-33, -15, 12, 30]) {
    box(x, 4, 21, x + 3, 8, 21, sign);
    box(x, 6, 21, x + 3, 7, 21, x < 0 ? pink : blue);
  }
  box(-45, 13, -25, 45, 18, 24, blue);
  for (const [y, m] of [[13, pink], [14, sign], [18, white]]) box(-45, y, -25, 45, y, 24, m);
  box(-14, 12, 25, 14, 18, 25, sign);
  // LAWSON block lettering and milk churn, drawn in the voxel grid itself.
  const letters = [
    [3, 4, 4, 4, 4, 7], [3, 2, 5, 7, 5, 5], [5, 17, 17, 21, 21, 10],
    [3, 7, 4, 7, 1, 7], [3, 7, 5, 5, 5, 7], [4, 9, 13, 15, 11, 9],
  ];
  let left = -12;
  for (const [width, ...rows] of letters) {
    for (let j = 0; j < 5; j++) for (let i = 0; i < width; i++) {
      if (rows[j] & (1 << (width - 1 - i))) dot(left + i, 17 - j, 25, logoBlue);
    }
    left += width + 1;
  }
  box(-44, 4, 22, -37, 11, 22, blue);
  box(-42, 5, 22, -39, 8, 22, sign);
  box(-41, 9, 22, -40, 9, 22, sign);
  box(-42, 10, 22, -39, 10, 22, sign);
  for (const x of [-37, -20, 12, 29]) {
    box(x, 2, 30, x, 5, 30, steel);
    box(x + 8, 2, 30, x + 8, 5, 30, steel);
    box(x, 5, 30, x + 8, 5, 30, steel);
  }
  for (let x = -54; x <= 54; x += 12) {
    box(x, 0, 33, x, 0, 53, white);
    if (x < 54) box(x + 3, 1, 36, x + 9, 1, 36, steel);
  }
  box(-58, 0, 64, 58, 0, 64, white);
  for (let x = -23; x <= 23; x += 4) box(x, 0, 68, x + 1, 0, 86, white);
  return finish();
}

function buildHakoneHeiwaToriiRaw(): RawVoxelMesh {
  const { box, dot, paint, finish } = diorama(0.25, 36, -14, 14, 24, 49);
  const red = paint(VOXEL_PALETTE.vermilion);
  const lacquer = paint([0.36, 0.023, 0.011]);
  const ink = paint([0.018, 0.024, 0.028]);
  const tile = paint([0.064, 0.087, 0.105]);
  const stone = paint(COL.ishigakiDark);
  const rim = paint(COL.ishigakiLight);
  const gold = paint(COL.shachihokoGlow, 0.75);
  const lantern = paint(VOXEL_PALETTE.lanternCore, 2.2);
  for (const x of [-19, 19]) {
    for (const z of [-10, 0, 10]) {
      const r = z === 0 ? 4 : 3;
      box(x - r, -24, z - r, x + r, 0, z + r, stone);
      box(x - r, 1, z - r, x + r, 1, z + r, rim);
      const p = z === 0 ? 2 : 1;
      box(x - p, 2, z - p, x + p, 4, z + p, ink);
      box(x - p, 5, z - p, x + p, z === 0 ? 42 : 18, z + p, red);
      if (z !== 0) {
        box(x - 2, 19, z - 2, x + 2, 19, z + 2, ink);
        box(x - 1, 20, z - 1, x + 1, 21, z + 1, lantern);
        box(x - 2, 22, z - 2, x + 2, 22, z + 2, tile);
        dot(x, 23, z, gold);
      }
    }
    for (const y of [8, 16]) box(x - 1, y, -13, x + 1, y + 1, 13, red);
    box(x - 3, 39, -3, x + 3, 40, 3, lacquer);
  }
  box(-29, 31, -1, 29, 33, 1, red);
  box(-3, 34, -1, 3, 41, 1, gold);
  box(-2, 34, 2, 2, 41, 2, ink);
  for (const y of [35, 37, 39]) box(-1, y, 2, 1, y, 2, gold);
  for (let x = -35; x <= 35; x++) {
    const lift = Math.round(4 * Math.pow(Math.abs(x) / 35, 3));
    if (Math.abs(x) <= 33) box(x, 41 + lift, -2, x, 42 + lift, 2, red);
    box(x, 43 + lift, -3, x, 44 + lift, 3, ink);
    box(x, 44 + lift, -1, x, 44 + lift, 1, tile);
  }
  return finish();
}

// A thin one-cell strip keeps the utility wires from becoming 50 cm beams.
// The strips merge with the street or viaduct into the same draw call.
function overheadWire(x: number, y: number, z: number, length: number, eastWest: boolean): RawVoxelMesh {
  const cells = Math.round(length / 0.1);
  const nx = eastWest ? cells : 1;
  const nz = eastWest ? 1 : cells;
  const grid = new DenseVoxelGrid(nx, 1, nz);
  const pal = new VoxelPalette();
  grid.fillBox(0, 0, 0, nx - 1, 0, nz - 1, pal.add({ rgb: [0.06, 0.07, 0.085] }));
  return meshVoxelGrid(grid, pal, {
    origin: [x - nx * 0.05, y, z - nz * 0.05], voxelSize: 0.1, emitBottomAtZero: true,
  });
}

// The directional board uses a finer cell pitch than the street so the
// 市役所 glyphs stay legible without subdividing a whole city block.
function buildHonchoSign(): RawVoxelMesh {
  const grid = new DenseVoxelGrid(39, 15, 1);
  const palette = new VoxelPalette();
  const blue = palette.add({ rgb: [0.008, 0.08, 0.42] });
  const white = palette.add({ rgb: [0.92, 0.95, 1], emit: 0.75 });
  grid.fillBox(0, 0, 0, 38, 14, 0, white);
  grid.fillBox(1, 1, 0, 37, 13, 0, blue);
  const glyphs = [
    [8, 127, 8, 62, 42, 46, 8],
    [36, 74, 53, 94, 42, 36, 42],
    [57, 38, 63, 42, 58, 34, 66],
  ];
  glyphs.forEach((rows, i) => rows.forEach((bits, j) => {
    for (let x = 0; x < 7; x++) if (bits & (64 >> x)) grid.set(4 + i * 8 + x, 11 - j, 0, white);
  }));
  for (let x = 4; x <= 25; x += 3) grid.fillBox(x, 3, 0, x + 1, 3, 0, white);
  grid.fillBox(31, 3, 0, 32, 11, 0, white);
  for (let i = 1; i <= 3; i++) {
    grid.set(31 - i, 11 - i, 0, white);
    grid.set(32 + i, 11 - i, 0, white);
  }
  return meshVoxelGrid(grid, palette, { voxelSize: 0.15, origin: [-7.75, 6.0, 13.75] });
}

function buildFujiHonchoStreetRaw(): RawVoxelMesh {
  const { box, dot, paint, finish } = diorama(0.5, 36, -109, 109, 10, 56);
  const asphalt = paint([0.075, 0.083, 0.094]);
  const white = paint([0.82, 0.84, 0.83]);
  const orange = paint([0.98, 0.32, 0.018]);
  const steel = paint([0.32, 0.345, 0.37]);
  const concrete = paint([0.51, 0.48, 0.43]);
  const wire = paint([0.033, 0.034, 0.041]);
  const glass = paint([0.053, 0.103, 0.15]);
  const warm = paint([0.96, 0.64, 0.34], 1.6);
  const lamp = paint([1, 0.92, 0.73], 2.3);
  const red = paint([0.74, 0.045, 0.032]);
  const blue = paint([0.03, 0.16, 0.35]);
  const green = paint([0.015, 0.92, 0.42], 2, true);
  const stop = paint([1, 0.02, 0.01], 2, true);
  const walls = [white, paint([0.67, 0.54, 0.42]), concrete, paint([0.46, 0.34, 0.26])];
  const awnings = [red, blue, paint([0.065, 0.33, 0.24]), orange];
  box(-36, -10, -109, 36, 0, 109, asphalt);
  box(0, 0, -109, 0, 0, 109, orange);
  for (const side of [-1, 1]) {
    box(side * 12, 0, -109, side * 12, 0, 109, white);
    box(side * 13, 1, -109, side * 36, 1, 109, concrete);
    for (let z = -108; z < 107; z += 13) box(side * 8, 0, z, side * 8, 0, z + 4, white);
    for (let i = 0; i < 9; i++) {
      const z = -108 + i * 24;
      const apt = side > 0 && (i === 4 || i === 5);
      const floors = apt ? 8 : 2 + (i % 2);
      const h = floors * 6 + 3;
      const x = side * 19;
      const style = (i + side + 1) % 4;
      box(x, 2, z, side * 36, h, z + 22, walls[style]);
      box(x - side, h, z, side * 36, h, z + 22, white);
      box(side * 26, h + 1, z + 5, side * 32, h + (apt ? 4 : 2), z + 11, steel);
      for (let f = 0; f < floors; f++) {
        const y = f * 6 + 3;
        for (let j = 0; j < 3; j++) {
          const k = z + 2 + j * 7;
          const lit = f === 0 || hash2i(i * 10 + f, j) > 0.69;
          box(x, y, k, x, y + 2, k + 4, lit ? warm : glass);
          if (!apt) box(x, y, k + 2, x, y + 2, k + 2, steel);
        }
        if (apt) {
          box(16, y - 1, z, 19, y - 1, z + 22, white);
          box(16, y, z, 16, y + 1, z + 22, concrete);
          box(16, y, z + 22, 18, y + 1, z + 22, concrete);
        }
      }
      if (!apt) {
        box(side * 16, 6, z, x, 6, z + 22, awnings[style]);
        box(x, 6, z + 20, side * 17, 13, z + 21, awnings[style]);
        for (let y = 7; y <= 12; y += 2) box(side * 17, y, z + 21, x, y, z + 21, lamp);
      }
    }
    const p = side * 14;
    for (let z = -99; z <= 101; z += 40) {
      box(p, 2, z, p, 24, z, steel);
      box(p - 3, 22, z, p + 3, 22, z, wire);
      box(p, 17, z - 1, p + side, 20, z + 1, steel);
      box(p, 12, z, side * 11, 12, z, steel);
      box(side * 10, 12, z, side * 11, 12, z, lamp);
    }
  }
  for (let x = -11; x <= 11; x += 2) box(x, 0, -36, x, 0, -30, white);
  box(-11, 0, -25, 0, 0, -25, white);
  // Longitudinally stretch the speed limit numerals for a driver's perspective.
  [0b1110111, 0b1000101, 0b1110101, 0b0010101, 0b1110111].forEach((bits, j) => {
    for (let i = 0; i < 7; i++) if (bits & (64 >> i)) box(i - 8, 0, 40 + 3 * j, i - 8, 0, 42 + 3 * j, orange);
  });
  box(-15, 2, 27, -15, 15, 27, steel);
  box(-15, 14, 27, -4, 14, 27, steel);
  for (const side of [-1, 1]) {
    box(13 * side, 2, -40, 13 * side, 13, -40, steel);
    box(13 * side, 13, -40, 6 * side, 13, -40, steel);
    box(4 * side, 12, -40, 8 * side, 12, -40, wire);
    dot(side < 0 ? -7 : 7, 12, -40, side < 0 ? green : stop);
  }
  for (const [x, z, body, truck] of [[10, 39, white, 1], [-10, 7, blue, 0], [10, 84, steel, 0]]) {
    const d = truck ? 6 : 3;
    const w = truck ? 2 : 1;
    box(x - w, 1, z - d, x + w, 2, z + d, body);
    box(x - w, 3, z - d + 1, x + w, 3, z + d - 1, glass);
    box(x - w, 4, z - d + 1, x + w, 4, z + d - 1, body);
    if (truck) box(x - w, 2, z - d, x + w, 6, z + 1, white);
    for (const dx of [-w, w]) {
      for (const dz of [-d + 1, d - 1]) dot(x + dx, 1, z + dz, wire);
      dot(x + dx, 2, z + d, x > 0 ? lamp : stop);
    }
  }
  // Mesh the two driving lanes separately to leave intact asphalt below the
  // moving cars. The vertex shader translates these inner-lane cells as units.
  const cars = new DenseVoxelGrid(13, 4, 7);
  const carPalette = new VoxelPalette();
  const tyres = carPalette.add({ rgb: [0.02, 0.024, 0.027] });
  const window = carPalette.add({ rgb: [0.048, 0.095, 0.14] });
  const headlight = carPalette.add({ rgb: [1, 0.92, 0.73], emit: 2.3 });
  const tail = carPalette.add({ rgb: [0.88, 0.015, 0.012], emit: 1.8 });
  for (const x of [1, 11]) {
    const body = carPalette.add({ rgb: x === 1 ? [0.84, 0.86, 0.89] : [0.72, 0.028, 0.023] });
    cars.fillBox(x - 1, 0, 0, x + 1, 1, 6, body);
    cars.fillBox(x - 1, 2, 1, x + 1, 2, 5, window);
    cars.fillBox(x - 1, 3, 1, x + 1, 3, 5, body);
    for (const side of [-1, 1]) {
      for (const z of [1, 5]) cars.set(x + side, 0, z, tyres);
      cars.set(x + side, 1, 6, x === 1 ? tail : headlight);
      cars.set(x + side, 1, 0, x === 1 ? headlight : tail);
    }
  }
  return mergeRawVoxelMeshes([
    meshVoxelGrid(cars, carPalette, { voxelSize: 0.5, origin: [-3.25, 0.52, -1.75] }),
    finish(), buildHonchoSign(), ...[-8, -6, 6, 8].map(x => overheadWire(x, 11.5, 0, 109.5, false)),
  ]);
}

function buildFujiShinkansenViaductRaw(): RawVoxelMesh {
  // Low Tokaido Shinkansen embankment (railhead 3.5 m) + silver safety fence + dense cosmos meadow
  // extending 50 m south so passing N700S trains frame cleanly below Mt. Fuji's snow cone.
  const { box, dot, paint, finish } = diorama(0.5, 160, -13, 102, 10, 19);
  const stone = paint([0.42, 0.43, 0.415]);
  const cap = paint([0.64, 0.65, 0.63]);
  const ballast = paint([0.30, 0.31, 0.30]);
  const rail = paint([0.16, 0.18, 0.21]);
  const silver = paint([0.52, 0.57, 0.62]);
  const lamp = paint([0.74, 0.88, 1], 1.9);
  const leaves = [paint([0.085, 0.22, 0.045]), paint([0.14, 0.34, 0.055]), paint([0.21, 0.42, 0.075])];
  const petals = [
    paint([0.96, 0.19, 0.48]),
    paint([0.82, 0.06, 0.32]),
    paint([1.0, 0.46, 0.68]),
    paint([0.99, 0.93, 0.88]),
    paint([0.94, 0.30, 0.58]),
  ];
  // Embankment deck & concrete trackbed (y = 0..6 -> 0..3.5 m railhead)
  box(-160, -10, -11, 160, 4, 11, stone);
  box(-160, 5, -11, 160, 5, 11, cap);
  box(-160, 6, -9, 160, 6, 9, ballast);
  for (let x = -120; x <= 120; x += 48) {
    for (const z of [-10, 10]) {
      box(x, 6, z, x, 16, z, silver);
      dot(x, 14, z + Math.sign(z), lamp);
    }
    box(x, 16, -10, x, 16, 10, silver);
  }
  for (const side of [-1, 1]) {
    // Twin rail pairs centred at +/-2.25 m. Railheads are 3.5 m above datum (cell y = 6 -> top 3.5 m).
    for (const z of [3, 6]) box(-160, 6, side * z, 160, 6, side * z, rail);
    box(-160, 6, side * 11, 160, side > 0 ? 6 : 8, side * 11, cap);
  }
  // Low concrete retaining lip + green grass verge + silver mesh fence (z = 12..17)
  box(-160, -10, 12, 160, 2, 16, leaves[1]);
  box(-160, -10, 17, 160, 1, 18, stone);
  for (let x = -160; x <= 160; x += 6) box(x, 2, 17, x, 4, 17, silver);
  box(-160, 4, 17, 160, 4, 17, silver);
  box(-160, 3, 17, 160, 3, 17, silver);
  // Lush autumn pink/magenta/white cosmos meadow across the full foreground (z = 19..102 -> 9.5..51 m south).
  // Keep the base grass plane unbroken at y = 0 so greedy meshing stays well below the 14k-triangle budget,
  // and scatter rich 2x1 / 2x2 multi-tone cosmos clusters (with raised y = 2 petal crests) inside the view cone.
  box(-150, -10, 19, 150, 0, 102, leaves[0]);
  box(-150, 0, 32, 150, 0, 56, leaves[1]);
  box(-150, 0, 70, 150, 0, 92, leaves[1]);
  for (let z = 21; z <= 97; z += 5) {
    const rowShift = ((z * 3) & 3);
    const nearCamera = z >= 58;
    const xStep = nearCamera ? 6 : 7;
    for (let x = -46 + rowShift; x <= 44; x += xStep) {
      const h = hash2i(x, z);
      if (h <= 0.28) continue;
      const ox = Math.floor(hash2i(x + 17, z) * 3);
      const oz = Math.floor(hash2i(x, z + 29) * 2);
      const bx = x + ox;
      const bz = z + oz;
      const colA = petals[Math.floor(hash2i(z * 3 + 7, x * 5 + 11) * petals.length)];
      const colB = petals[Math.floor(hash2i(x * 7 + 3, z * 11 + 5) * petals.length)];
      if (nearCamera) {
        // Finer 0.5 m single-voxel cosmos blossoms in the near foreground so blooms look delicate, not blocky.
        dot(bx, 1, bz, colA);
        if (h > 0.62) dot(bx + 2, 1, bz + 1, colB);
      } else {
        const wide = h > 0.58 ? 1 : 0;
        box(bx, 1, bz, bx + 1, 1, bz + wide, colA);
        if (h > 0.74) dot(bx + (h > 0.86 ? 1 : 0), 2, bz, colB);
      }
    }
  }
  for (let z = 25; z <= 93; z += 12) {
    for (const side of [-1, 1]) {
      for (let ax = 56; ax < 140; ax += 22) {
        const x = side * ax;
        const h = hash2i(x, z);
        if (h > 0.40) {
          const x0 = Math.min(x, x + side * 5);
          const x1 = Math.max(x, x + side * 5);
          box(x0, 1, z, x1, 1, z + 2, petals[Math.floor(hash2i(z, x) * petals.length)]);
        }
      }
    }
  }
  return mergeRawVoxelMeshes([
    finish(), ...[-2.25, 2.25].map(z => overheadWire(0, 7.9, z, 160.5, true)),
  ]);
}

// ---------------------------------------------------------------------------
// Public Pure Voxel Mesh Builder & Transferables Collector
// ---------------------------------------------------------------------------

export function buildNationwideLandmarkRaw(id: NationwideLandmarkId): RawVoxelMesh {
  switch (id) {
    case 'tokyo-skytree':
      return buildTokyoSkytreeRaw();
    case 'tokyo-tower':
      return buildTokyoTowerRaw();
    case 'rainbow-bridge':
      return buildRainbowBridgeRaw();
    case 'yokohama-landmark':
      return buildYokohamaLandmarkRaw();
    case 'nagoya-castle':
      return buildNagoyaCastleRaw();
    case 'sapporo-tv-tower':
      return buildSapporoTvTowerRaw();
    case 'sendai-trust-tower':
      return buildSendaiTrustTowerRaw();
    case 'itsukushima-torii':
      return buildItsukushimaToriiRaw();
    case 'fukuoka-tower':
      return buildFukuokaTowerRaw();
    case 'shuri-castle':
      return buildShuriCastleRaw();
    case 'shibuya-scramble':
      return buildShibuyaScrambleRaw();
    case 'cosmo-clock-21':
      return buildCosmoClock21Raw();
    case 'fuji-tv-odaiba':
      return buildFujiTvOdaibaRaw();
    case 'goryokaku-tower':
      return buildGoryokakuTowerRaw();
    case 'itsukushima-shrine':
      return buildItsukushimaShrineRaw();
    case 'chureito-pagoda':
      return buildChureitoPagodaRaw();
    case 'kawaguchiko-lawson':
      return buildKawaguchikoLawsonRaw();
    case 'hakone-heiwa-torii':
      return buildHakoneHeiwaToriiRaw();
    case 'fuji-honcho-street':
      return buildFujiHonchoStreetRaw();
    case 'fuji-shinkansen-viaduct':
      return buildFujiShinkansenViaductRaw();
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown nationwide landmark id: ${String(exhaustive)}`);
    }
  }
}

export function collectRawVoxelMeshTransferables(mesh: RawVoxelMesh): Transferable[] {
  const seen = new Set<ArrayBufferLike>();
  const out: Transferable[] = [];
  const add = (buf: ArrayBufferLike) => {
    if (buf.byteLength > 0 && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf as ArrayBuffer);
    }
  };
  add(mesh.positions.buffer);
  add(mesh.normals.buffer);
  add(mesh.colors.buffer);
  add(mesh.voxels.buffer);
  add(mesh.indices.buffer);
  return out;
}

// ---------------------------------------------------------------------------
// Dedicated Web Worker Message Handler (never runs on main thread or Node)
// ---------------------------------------------------------------------------

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<NationwideLandmarkWorkerRequest>) => void) | null;
  postMessage: (message: NationwideLandmarkWorkerResponse, transfer?: Transferable[]) => void;
}

const isDedicatedWorker =
  typeof window === 'undefined' &&
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function';

if (isDedicatedWorker) {
  const scope = self as unknown as WorkerScopeLike;
  scope.onmessage = ({ data }: MessageEvent<NationwideLandmarkWorkerRequest>) => {
    if (!data || data.type !== 'build') return;
    try {
      const mesh = buildNationwideLandmarkRaw(data.id);
      const transfer = collectRawVoxelMeshTransferables(mesh);
      scope.postMessage({ type: 'result', reqId: data.reqId, id: data.id, mesh }, transfer);
    } catch (err) {
      scope.postMessage({
        type: 'error',
        reqId: data.reqId,
        id: data.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
