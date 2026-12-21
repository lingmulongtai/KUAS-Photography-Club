import * as THREE from 'three';
import type { Env } from './env.ts';
import { toLocal } from './geo.ts';
import {
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  voxelMeshToGeometry,
} from './voxel/voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel/voxel-palette.ts';
import { VoxelLightRig, createVoxelMaterial } from './voxel/voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel/voxel-types.ts';

export type SceneEnv = Env;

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
  | 'shuri-castle';

export interface NationwideLandmarkSpec {
  id: NationwideLandmarkId;
  region: string;
  ja: string;
  en: string;
  lat: number;
  lon: number;
  wx: number;
  wz: number;
  heightM: number;
  exclusionRadiusM: number;
  waterLevel?: boolean;
}

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideLandmarksController {
  group: THREE.Group;
  update(
    camWx: number,
    camWz: number,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
  ): void;
  getMountedIds(): NationwideLandmarkId[];
  dispose(): void;
}

/** Sun-shadow caster layer matching `SHADOW_LAYER` in `shadow.ts`. */
const SHADOW_LAYER = 1;
/** Horizontal mount radius in metres (lazy mount when approaching within 48 km). */
const MOUNT_RADIUS_M = 48_000;
/** Horizontal dispose radius in metres (16 km hysteresis prevents thrashing). */
const UNMOUNT_RADIUS_M = 64_000;
/** Minimum ground elevation delta (metres) before re-seating a mounted landmark on higher-res DEM arrival. */
const GROUND_RESEAT_EPS_M = 0.5;

function makeSpec(
  id: NationwideLandmarkId,
  region: string,
  ja: string,
  en: string,
  lat: number,
  lon: number,
  heightM: number,
  exclusionRadiusM: number,
  waterLevel?: boolean,
): NationwideLandmarkSpec {
  const local = toLocal(lat, lon);
  return waterLevel
    ? { id, region, ja, en, lat, lon, wx: local.x, wz: local.z, heightM, exclusionRadiusM, waterLevel }
    : { id, region, ja, en, lat, lon, wx: local.x, wz: local.z, heightM, exclusionRadiusM };
}

export const NATIONWIDE_LANDMARK_SPECS: readonly NationwideLandmarkSpec[] = Object.freeze([
  makeSpec('tokyo-skytree', 'Kanto', '東京スカイツリー', 'Tokyo Skytree', 35.710063, 139.8107, 634, 130),
  makeSpec('tokyo-tower', 'Kanto', '東京タワー', 'Tokyo Tower', 35.658581, 139.745433, 333, 75),
  makeSpec('rainbow-bridge', 'Kanto', 'レインボーブリッジ', 'Rainbow Bridge', 35.636564, 139.763144, 126, 90, true),
  makeSpec('yokohama-landmark', 'Kanto', '横浜ランドマークタワー', 'Yokohama Landmark Tower', 35.454954, 139.631386, 296, 70),
  makeSpec('nagoya-castle', 'Chubu', '名古屋城', 'Nagoya Castle', 35.185588, 136.899064, 48, 65),
  makeSpec('sapporo-tv-tower', 'Hokkaido', 'さっぽろテレビ塔', 'Sapporo TV Tower', 43.061096, 141.356432, 147, 40),
  makeSpec('sendai-trust-tower', 'Tohoku', '仙台トラストタワー', 'Sendai Trust Tower', 38.256556, 140.876417, 180, 55),
  makeSpec('itsukushima-torii', 'Chugoku', '厳島神社 大鳥居', 'Itsukushima Floating Torii', 34.297789, 132.318075, 16.6, 35, true),
  makeSpec('fukuoka-tower', 'Kyushu', '福岡タワー', 'Fukuoka Tower', 33.593282, 130.35151, 234, 50),
  makeSpec('shuri-castle', 'Okinawa', '首里城 正殿', 'Shuri Castle Seiden', 26.217014, 127.719517, 16, 60),
]);

const SPEC_BY_ID = new Map<NationwideLandmarkId, NationwideLandmarkSpec>(
  NATIONWIDE_LANDMARK_SPECS.map((s) => [s.id, s]),
);

/** Geographic yaw orientation (radians, right-handed Y-up) applied at mesh mount so geometry keeps strict cardinal normals. */
const LANDMARK_YAW_RAD: Partial<Record<NationwideLandmarkId, number>> = {
  // Shibaura (NW) -> Daiba (SE) crossing across Tokyo Bay (~26.5 deg SE)
  'rainbow-bridge': -0.46,
  // Faces Miyajima strait / Seto Inland Sea approach (~35 deg NW-SE)
  'itsukushima-torii': 0.61,
  // Seiden palace terrace faces WSW over Naha (~15 deg)
  'shuri-castle': -0.26,
};

/** Precomputed flat lookup for zero-allocation exclusion queries (`[wx, wz, r, r2]`). */
const EXCLUSION_TABLE = NATIONWIDE_LANDMARK_SPECS.map((s) => ({
  wx: s.wx,
  wz: s.wz,
  r: s.exclusionRadiusM,
  r2: s.exclusionRadiusM * s.exclusionRadiusM,
}));

/**
 * Fast spatial exclusion test so MVT buildings never clip through sculpted nationwide landmarks.
 */
export function isNearNationwideLandmark(wx: number, wz: number): boolean {
  for (let i = 0; i < EXCLUSION_TABLE.length; i++) {
    const e = EXCLUSION_TABLE[i];
    const dx = wx - e.wx;
    if (dx > e.r || dx < -e.r) continue;
    const dz = wz - e.wz;
    if (dz > e.r || dz < -e.r) continue;
    if (dx * dx + dz * dz <= e.r2) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Shared Voxel Sculpting Helpers (strictly orthogonal Option-B faces)
// ---------------------------------------------------------------------------

const SQRT3_OVER_2 = Math.sqrt(3) * 0.5;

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
  skytreeIkiCyan: [0.18, 0.78, 1.0] as LinearRGB,
  skytreeMiyabiPurple: [0.58, 0.24, 1.0] as LinearRGB,

  // Tokyo Tower International Orange & White
  intlOrange: [0.68, 0.125, 0.022] as LinearRGB,
  intlOrangeShade: [0.48, 0.08, 0.014] as LinearRGB,
  towerWhite: [0.54, 0.54, 0.52] as LinearRGB,
  towerWarmGlow: [1.0, 0.54, 0.16] as LinearRGB,

  // Rainbow Bridge
  bridgeWhite: [0.52, 0.53, 0.55] as LinearRGB,
  bridgeSteel: [0.28, 0.30, 0.34] as LinearRGB,
  bridgeCable: [0.38, 0.40, 0.44] as LinearRGB,
  bridgeGlowCyan: [0.45, 0.85, 1.0] as LinearRGB,

  // Yokohama Landmark & Sendai Trust Tower
  graniteLight: [0.45, 0.43, 0.39] as LinearRGB,
  graniteMid: [0.31, 0.295, 0.27] as LinearRGB,
  sandstoneWarm: [0.47, 0.41, 0.33] as LinearRGB,
  sandstoneTrim: [0.34, 0.29, 0.23] as LinearRGB,
  curtainGlass: [0.048, 0.078, 0.12] as LinearRGB,
  crownGlow: [0.85, 0.90, 1.0] as LinearRGB,

  // Nagoya Castle
  ishigakiLight: [0.28, 0.275, 0.26] as LinearRGB,
  ishigakiDark: [0.17, 0.168, 0.16] as LinearRGB,
  verdigrisCopper: [0.085, 0.245, 0.185] as LinearRGB,
  verdigrisLight: [0.13, 0.33, 0.245] as LinearRGB,
  shachihokoGold: [0.78, 0.56, 0.10] as LinearRGB,

  // Sapporo TV Tower
  sapporoRed: [0.58, 0.075, 0.028] as LinearRGB,
  sapporoGreen: [0.075, 0.19, 0.13] as LinearRGB,
  clockGreen: [0.10, 0.92, 0.34] as LinearRGB,
  clockWhite: [0.95, 0.98, 1.0] as LinearRGB,

  // Fukuoka Tower
  fukuokaBlue: [0.12, 0.28, 0.47] as LinearRGB,
  fukuokaSilver: [0.24, 0.39, 0.54] as LinearRGB,
  fukuokaFrame: [0.46, 0.50, 0.55] as LinearRGB,
  fukuokaChevronCyan: [0.16, 0.72, 1.0] as LinearRGB,
  fukuokaChevronGold: [1.0, 0.72, 0.24] as LinearRGB,

  // Shuri Castle Seiden
  ryukyuLimestone: [0.52, 0.48, 0.40] as LinearRGB,
  ryukyuLimestoneShade: [0.39, 0.36, 0.29] as LinearRGB,
  ryukyuVermilion: [0.60, 0.062, 0.022] as LinearRGB,
  ryukyuCrimson: [0.34, 0.032, 0.016] as LinearRGB,
  ryukyuTile: [0.50, 0.135, 0.058] as LinearRGB,
  ryukyuMortar: [0.58, 0.56, 0.52] as LinearRGB,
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
  const ikiGlow = pal.add({ rgb: COL.skytreeIkiCyan, emit: 1.55 });
  const miyabiGlow = pal.add({ rgb: COL.skytreeMiyabiPurple, emit: 1.5 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.4 });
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
  // Step profile cleanly every 6 voxels (18 m) aligned with structural collar rings so greedy meshing stays super light.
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
    const isAccentGlow = (y - shaftY0) % 24 === 6 && hM > 65 && hM < 320;

    for (let z = 1; z < nz - 1; z++) {
      const dz = z + 0.5 - cz;
      for (let x = 1; x < nx - 1; x++) {
        const dx = x + 0.5 - cx;
        const rTri = equilateralTriRatio(dx, dz, triR);
        const rCirc = Math.hypot(dx, dz) / circR;
        const ratio = rTri * (1 - morph) + rCirc * morph;
        if (ratio > 1.0) continue;

        // Carve dramatic arched tripod openings between the 3 legs in the lower 57 m around central core
        if (y <= archTopY) {
          const distCore = Math.hypot(dx, dz);
          const archFrac = (y - shaftY0) / Math.max(1, archTopY - shaftY0);
          const inCore = distCore <= coreR;
          const nearVertex =
            Math.hypot(dx, dz + triR * 0.65) < triR * (0.48 - 0.08 * archFrac) ||
            Math.hypot(dx - triR * 0.56, dz - triR * 0.32) < triR * (0.48 - 0.08 * archFrac) ||
            Math.hypot(dx + triR * 0.56, dz - triR * 0.32) < triR * (0.48 - 0.08 * archFrac);
          if (!inCore && !nearVertex && ratio > 0.55 && archFrac < 0.85) continue;
        }

        const isShell = ratio > 0.76;
        if (!isShell) {
          grid.set(x, y, z, dark);
        } else if (isAccentGlow) {
          grid.set(x, y, z, Math.floor(y / 24) % 2 === 0 ? ikiGlow : miyabiGlow);
        } else if (isRing) {
          grid.set(x, y, z, steel);
        } else {
          grid.set(x, y, z, white);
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
        if (matMode === 'cap' || matMode === 'ring' || d < radV - 1.35) {
          grid.set(x, y, z, matMode === 'cap' ? white : steel);
        } else {
          const seg = Math.floor(((Math.atan2(dz, dx) + Math.PI) / (Math.PI * 2)) * 12);
          grid.set(x, y, z, seg % 3 === 0 ? white : y <= Math.round((deck1Y0 + deck1Y1) * 0.5) ? ikiGlow : deckWarm);
        }
      }
    }
  }

  // 4. Mid-upper cylindrical shaft (363..441 m) with Edo-purple night bands
  const deck2Y0 = toY(441);
  for (let y = deck1Y1 + 1; y < deck2Y0; y++) {
    const stepT = Math.floor((y - deck1Y1) / 4) * 4 / Math.max(1, deck2Y0 - deck1Y1);
    const radV = (11.8 - 2.3 * stepT) / s;
    const isBand = (y - deck1Y1) % 6 === 0;
    const isGlow = (y - deck1Y1) % 9 === 3;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, isGlow ? miyabiGlow : isBand ? white : steel);
  }

  // 5. Tembo Galleria (441..459 m) — iconic glowing helical glass tube collar
  const deck2Y1 = toY(459);
  for (let y = deck2Y0; y <= deck2Y1; y++) {
    const isCap = y === deck2Y0 || y === deck2Y1;
    const radV = (isCap ? 12.0 : 14.2) / s;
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
          const spiral = Math.floor(((Math.atan2(dz, dx) + Math.PI) / (Math.PI * 2)) * 6 + (y - deck2Y0));
          grid.set(x, y, z, spiral % 3 === 0 ? miyabiGlow : ikiGlow);
        }
      }
    }
  }

  // 6. Upper structural collar & gain tower base (459..498 m)
  const gainY0 = toY(498);
  for (let y = deck2Y1 + 1; y <= gainY0; y++) {
    const stepT = Math.floor((y - deck2Y1) / 3) * 3 / Math.max(1, gainY0 - deck2Y1);
    const radV = (9.2 - 4.4 * stepT) / s;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, y % 3 === 0 ? white : steel);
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
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, isCollar ? white : steel);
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
  const landmarkWarm = pal.add({ rgb: COL.towerWarmGlow, emit: 1.55 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.75 });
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

    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const lx = icx + sx * ih;
        const lz = icz + sz * ih;
        if (thick > 0) {
          grid.fillBox(lx - thick, y, lz - thick, lx + thick, y, lz + thick, mat);
        } else {
          grid.set(lx, y, lz, mat);
        }
      }
    }

    if (tierSet.has(y)) {
      const glowBand = hM >= 55 && hM <= 245;
      grid.fillBox(icx - ih, y, icz - ih, icx + ih, y, icz - ih, mat);
      grid.fillBox(icx - ih, y, icz + ih, icx + ih, y, icz + ih, mat);
      grid.fillBox(icx - ih, y, icz - ih, icx - ih, y, icz + ih, mat);
      grid.fillBox(icx + ih, y, icz - ih, icx + ih, y, icz + ih, mat);
      if (glowBand && ih >= 3) {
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
        for (const side of [-1, 1]) {
          grid.set(icx + side * d, y, icz - ih, orangeShade);
          grid.set(icx + side * d, y, icz + ih, orangeShade);
          grid.set(icx - ih, y, icz + side * d, orangeShade);
          grid.set(icx + ih, y, icz + side * d, orangeShade);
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

  // Central elevator shaft rising from FootTown to Main Deck
  grid.fillBox(icx - 1, podTop + 1, icz - 1, icx + 1, mainDeckY0, icz + 1, orangeShade);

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

  // 5. Broadcast Antenna Spire (258..333 m) — alternating orange & white mast + red beacon
  const mastWideY = toY(294);
  for (let y = topDeckY1 + 1; y <= topV; y++) {
    const hM = (y - skirtV) * s;
    const mat = bandColor(hM);
    if (y <= mastWideY) {
      grid.fillBox(icx - 1, y, icz - 1, icx + 1, y, icz + 1, mat);
    } else {
      grid.set(icx, y, icz, y >= topV - 1 ? beaconRed : mat);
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
  const deckLamp = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 1.9 });
  const pylonGlow = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.05 });
  const cableCyan = pal.add({ rgb: COL.bridgeGlowCyan, emit: 1.45 });
  const cableWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.45 });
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

  // 2. Twin Iconic White H-Frame Suspension Pylons (x = +-285 m, height = 126 m)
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
      for (const gy of [toY(66), toY(99), toY(114)]) {
        grid.fillBox(px - 1, gy, lz + zs, px + 1, gy, lz + zs, pylonGlow);
      }
    }

    // 3 horizontal H-frame crossbeams
    grid.fillBox(px - 1, lowerBeamY, icz - legZOff, px + 1, lowerBeamY + 1, icz + legZOff, white);
    grid.fillBox(px - 1, midBeamY, icz - legZOff, px + 1, midBeamY + 1, icz + legZOff, white);
    grid.fillBox(px - 1, topBeamY, icz - legZOff, px + 1, topBeamY + 2, icz + legZOff, white);

    // Iconic X-bracing between mid and top crossbeams
    drawStrut(grid, px, midBeamY + 1, icz - legZOff + 1, px, topBeamY, icz + legZOff - 1, 0, white);
    drawStrut(grid, px, midBeamY + 1, icz + legZOff - 1, px, topBeamY, icz - legZOff + 1, 0, white);
  }

  // 3. Double-Deck Roadway Truss spanning -399..+399 m
  for (let x = icx - halfSpanV; x <= icx + halfSpanV; x++) {
    const dy = deckBaseYAtX(x);
    grid.fillBox(x, dy, icz - deckHalfZ, x, dy, icz + deckHalfZ, steel);
    grid.fillBox(x, dy + 2, icz - deckHalfZ, x, dy + 2, icz + deckHalfZ, asphalt);
    grid.fillBox(x, dy, icz - deckHalfZ, x, dy + 2, icz - deckHalfZ, white);
    grid.fillBox(x, dy, icz + deckHalfZ, x, dy + 2, icz + deckHalfZ, white);
    if (Math.abs(x - icx) % 10 === 0 && Math.abs(x - icx) < halfSpanV - 6) {
      grid.set(x, dy + 3, icz - deckHalfZ, deckLamp);
      grid.set(x, dy + 3, icz + deckHalfZ, deckLamp);
    }
  }

  // 4. Stepped Parabolic Main Suspension Cables + Vertical Hangers on both sides
  for (const zs of [-1, 1]) {
    const czCable = icz + zs * legZOff;
    let prevY = cableYAtX(icx - halfSpanV);
    for (let x = icx - halfSpanV; x <= icx + halfSpanV; x++) {
      const cy = cableYAtX(x);
      const yMin = Math.min(prevY, cy);
      const yMax = Math.max(prevY, cy);
      const distMid = Math.abs(x - icx);
      const isGlowNode = distMid % 14 === 0 && distMid < halfSpanV - 5;
      const cMat = isGlowNode ? (distMid % 28 === 0 ? cableCyan : cableWarm) : cable;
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
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.15 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.0 });
  const skyGardenGlow = pal.add({ rgb: COL.crownGlow, emit: 1.75 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const crownBaseY = toY(275);
  const skyGardenY0 = toY(265);
  const skyGardenY1 = toY(271);

  // 1. Foundation skirt + clean terraced trapezoidal skyscraper shaft with inset corner notches (-5..275 m)
  for (let y = 0; y <= crownBaseY; y++) {
    const isSkirt = y < skirtV;
    // Step taper cleanly every 6 voxels (15 m) aligned with horizontal spandrels for crisp setbacks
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
          grid.set(x, y, z, glass);
          continue;
        }
        const along = onOuterX ? dz : dx;
        const absAlong = Math.abs(along);
        if (absAlong >= halfV - notch - 1 || absAlong === 0) {
          grid.set(x, y, z, granite);
        } else {
          // Crisp horizontal harbor-facing window ribbons (cleanly merges across greedy quads!)
          const r = hash2i(onOuterX ? (dx > 0 ? 11 : 23) : (dz > 0 ? 37 : 53), bandIdx);
          if (isHotelZone) {
            grid.set(x, y, z, r < 0.62 ? winWarm : glass);
          } else {
            grid.set(x, y, z, r < 0.36 ? winCool : r < 0.56 ? winWarm : glass);
          }
        }
      }
    }
  }

  // 2. Signature Sculptural Crown Cornice (275..295 m) — twin stepped gateway wings flanking recessed terrace
  const crownHalf = 7;
  for (let y = crownBaseY + 1; y <= topV; y++) {
    const t = (y - crownBaseY) / Math.max(1, topV - crownBaseY);
    const outer = Math.max(5, Math.round(crownHalf - 2.0 * Math.floor(t * 2) / 2));
    for (let d = -outer; d <= outer; d++) {
      const inCentralCutout = t > 0.42 && Math.abs(d) <= Math.round(outer * 0.42);
      const mat = y === topV - 1 ? skyGardenGlow : granite;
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
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.35 });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Battered grey-granite Ishigaki fortress stone base (-4..12 m)
  const ishiTop = toY(12.0);
  for (let y = 0; y <= ishiTop; y++) {
    const t = y < skirtV ? 0 : (y - skirtV) / Math.max(1, ishiTop - skirtV);
    // Graceful concave Japanese castle stone-wall batter (ogi-no-kobai)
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
        // Sangi-zumi alternating interlocking corner stones + horizontal stone courses
        const nearCorner = Math.min(x - (icx - hx), (icx + hx) - x) <= 2 && Math.min(z - (icz - hz), (icz + hz) - z) <= 2;
        const course = (y + (nearCorner ? 1 : 0)) % 3 === 0;
        grid.set(x, y, z, nearCorner ? (y % 2 === 0 ? stoneLight : stoneDark) : course ? stoneDark : stoneLight);
      }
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

    // White plaster walls + dark timber lintel band + warm lattice windows
    grid.fillBox(icx - hx, vy0, icz - hz, icx + hx, vy1, icz + hz, plaster);
    // Dark horizontal timber floor trim at bottom & top of storey
    grid.fillBox(icx - hx, vy0, icz - hz, icx + hx, vy0, icz + hz, woodDark);
    const winY = Math.round((vy0 + vy1) * 0.5);
    const isTopObs = ti === tiers.length - 1;
    for (let x = icx - hx + 2; x <= icx + hx - 2; x += 3) {
      grid.set(x, winY, icz - hz, isTopObs ? winWarm : woodDark);
      grid.set(x, winY, icz + hz, isTopObs ? winWarm : woodDark);
      if (isTopObs) {
        grid.set(x + 1, winY, icz - hz, winWarm);
        grid.set(x + 1, winY, icz + hz, winWarm);
      }
    }
    for (let z = icz - hz + 2; z <= icz + hz - 2; z += 3) {
      grid.set(icx - hx, winY, z, isTopObs ? winWarm : woodDark);
      grid.set(icx + hx, winY, z, isTopObs ? winWarm : woodDark);
    }

    // Overhanging green-patina copper skirt roof between tiers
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

    // Iconic Chidori-hafu triangular gable dormers on front & back faces of tiers 2 & 3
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

  // Crisp white plaster main ridge beam (mune) along top roof
  const ridgeY = topRoofBaseY + topRoofLayers;
  const ridgeHalfX = Math.max(4, Math.round((10.4 / s) * 0.48));
  grid.fillBox(icx - ridgeHalfX, ridgeY, icz, icx + ridgeHalfX, ridgeY, icz, plaster);

  // 4. Twin Gleaming Golden Shachihoko Finials at both ridge ends (reaching exact 48.0 m = topV)
  for (const side of [-1, 1]) {
    const sx = icx + side * ridgeHalfX;
    // Curved tiger-fish silhouette: base body + arched tail rising to topV
    grid.fillBox(sx - side, ridgeY + 1, icz, sx, ridgeY + 1, icz, gold);
    grid.set(sx, ridgeY + 2, icz, gold);
    if (ridgeY + 3 <= topV) grid.set(sx + side, ridgeY + 3, icz, gold);
    for (let y = ridgeY + 2; y <= topV; y++) {
      grid.set(sx, y, icz, gold);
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
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.45 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.25 });
  // Always-lit iconic green & white Odori Park digital clock display
  const clockGreen = pal.add({ rgb: COL.clockGreen, emit: 1.75, alwaysLit: true });
  const clockWhite = pal.add({ rgb: COL.clockWhite, emit: 1.95, alwaysLit: true });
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

  // 3. Iconic Illuminated Green & White Clock Face Band on ALL 4 Sides (63..75 m)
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
      grid.fillBox(icx - ih, y, icz - ih, icx + ih, y, icz - ih, red);
      grid.fillBox(icx - ih, y, icz + ih, icx + ih, y, icz + ih, red);
      grid.fillBox(icx - ih, y, icz - ih, icx - ih, y, icz + ih, red);
      grid.fillBox(icx + ih, y, icz - ih, icx + ih, y, icz + ih, red);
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
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.15 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.0 });
  const crownGlow = pal.add({ rgb: COL.crownGlow, emit: 1.55 });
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
              ? rN < 0.55 ? winWarm : glass
              : rN < 0.35 ? winCool : rN < 0.5 ? winWarm : glass;
        const mS = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rS < 0.55 ? winWarm : glass
              : rS < 0.35 ? winCool : rS < 0.5 ? winWarm : glass;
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
              ? rW < 0.52 ? winWarm : glass
              : rW < 0.36 ? winCool : glass;
        const mE = isFin
          ? stone
          : opts.isCrown
            ? crownGlow
            : opts.isHotel
              ? rE < 0.52 ? winWarm : glass
              : rE < 0.36 ? winCool : glass;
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
  const eveningGlow = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 1.35 });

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

    // 2 stabilizing side brace columns (front & back = 4 total — signature ryobu-torii!)
    for (const zSide of [-1, 1]) {
      const bz = cz + zSide * braceZOff;
      fillOctagonY(grid, mx, 0, wetTopY, bz, 0.72 / s, wetBase);
      fillOctagonY(grid, mx, wetTopY + 1, braceTopY, bz, 0.62 / s, vermilion);

      // Mini pitched dark-bark roof cap (ko-yane) atop each chigo-bashira
      const imx = Math.round(mx - 0.5);
      const ibz = Math.round(bz - 0.5);
      grid.fillBox(imx - 2, braceTopY + 1, ibz - 2, imx + 2, braceTopY + 1, ibz + 2, roofDark);
      grid.fillBox(imx - 2, braceTopY + 2, ibz - 1, imx + 2, braceTopY + 2, ibz + 1, roofTop);
      grid.fillBox(imx - 1, braceTopY + 3, ibz, imx + 1, braceTopY + 3, ibz, roofDark);

      // Dual vermilion horizontal tie-beams locking brace column to main column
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
  const kasBaseY = topV - maxLiftV - 2; // tips hit kasBaseY + maxLiftV + 2 = topV exact!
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
  // Golden sun & moon medallions on gable ends
  grid.set(icx - kasHalf, kasBaseY + maxLiftV + 1, icz, gold);
  grid.set(icx + kasHalf, kasBaseY + maxLiftV + 1, icz, gold);

  // 4. Central Golden-Framed Plaque (hengaku) between nuki & shimaki + soft nocturnal lantern accent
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
      grid.set(icx, y, zf, gold);
    }
  }
  grid.set(icx - 4, nukiY0, icz - 1, eveningGlow);
  grid.set(icx + 4, nukiY0, icz - 1, eveningGlow);
  grid.set(icx - 4, nukiY0, icz + 1, eveningGlow);
  grid.set(icx + 4, nukiY0, icz + 1, eveningGlow);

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
  const obsWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.65 });
  const chevronCyan = pal.add({ rgb: COL.fukuokaChevronCyan, emit: 1.5 });
  const chevronGold = pal.add({ rgb: COL.fukuokaChevronGold, emit: 1.4 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const prismTopY = toY(158);
  const obsY0 = toY(116);
  const obsY1 = toY(126);

  // 1. Razor-sharp tapering equilateral triangular prism (-4..158 m)
  // Quantize circumradius every 3 vertical voxels (6 m) so reflective facets greedy-merge cleanly.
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
        // Bold seasonal night chevron bands across all 3 triangular glass facets (2-voxel quantized for clean greedy quads)
        const chevronPhase = (Math.floor((y - skirtV) / 2) + Math.floor((Math.abs(dx) + Math.abs(dz)) / 2)) % 9;
        if (chevronPhase === 0) {
          grid.set(x, y, z, chevronCyan);
        } else if (chevronPhase === 4 && hM > 24 && hM < 146) {
          grid.set(x, y, z, chevronGold);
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
  const palaceGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.4 });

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
    // Golden dragon crest atop each ryuchu pillar
    grid.set(icx + sx, terrTopY + 4, icz + terrHz + 3, gold);
  }

  // 2. Vermilion Pillared 3-Story Seiden Palace (3.5..11.0 m)
  const palHx = Math.round(14.0 / s);
  const palHz = Math.round(8.5 / s);
  const lowerTopY = toY(7.0);
  const upperTopY = toY(11.0);

  // Lower 1st/2nd story hall
  grid.fillBox(icx - palHx, terrTopY + 1, icz - palHz, icx + palHx, lowerTopY, icz + palHz, vermilion);
  // Colonade pillars + warm illuminated ceremonial doors + golden ornamental columns
  for (let dx = -palHx + 2; dx <= palHx - 2; dx += 4) {
    const isGoldenPillar = Math.abs(dx) <= 6;
    const pMat = isGoldenPillar ? gold : crimson;
    grid.fillBox(icx + dx, terrTopY + 1, icz + palHz, icx + dx, lowerTopY, icz + palHz, pMat);
    grid.fillBox(icx + dx, terrTopY + 1, icz - palHz, icx + dx, lowerTopY, icz - palHz, crimson);
  }
  // Warm interior glow through central palace doors
  for (let dx = -5; dx <= 5; dx += 2) {
    if (Math.abs(dx) === 2 || Math.abs(dx) === 6) continue;
    grid.fillBox(icx + dx, terrTopY + 2, icz + palHz, icx + dx, terrTopY + 5, icz + palHz, palaceGlow);
  }

  // Lower wrap-around red-terracotta ryukyu-kawara skirt eaves (7.0..8.5 m)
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

  // Projecting front Karahafu royal entrance gable canopy on +Z front
  const porchZ0 = icz + palHz + 1;
  const porchZ1 = icz + palHz + 5;
  grid.fillBox(icx - 7, lowerTopY + 1, porchZ0, icx + 7, lowerTopY + 1, porchZ1, terracotta);
  grid.fillBox(icx - 5, lowerTopY + 2, porchZ0, icx + 5, lowerTopY + 2, porchZ1 - 1, vermilion);
  grid.fillBox(icx - 3, lowerTopY + 3, porchZ0, icx + 3, lowerTopY + 3, porchZ1 - 1, gold);
  grid.fillBox(icx - 4, lowerTopY + 4, porchZ0, icx + 4, lowerTopY + 4, porchZ1 - 1, mortar);

  // Upper 3rd story palace chamber (8.5..11.0 m)
  const upHx = Math.round(11.8 / s);
  const upHz = Math.round(6.8 / s);
  grid.fillBox(icx - upHx, lowerTopY + 2, icz - upHz, icx + upHx, upperTopY, icz + upHz, vermilion);
  // Golden decorative frieze band & upper warm lantern windows
  grid.fillBox(icx - upHx, upperTopY, icz - upHz, icx + upHx, upperTopY, icz + upHz, gold);
  for (let dx = -upHx + 3; dx <= upHx - 3; dx += 4) {
    grid.fillBox(icx + dx, lowerTopY + 3, icz + upHz, icx + dx + 1, upperTopY - 1, icz + upHz, palaceGlow);
    grid.fillBox(icx + dx, lowerTopY + 3, icz - upHz, icx + dx + 1, upperTopY - 1, icz - upHz, palaceGlow);
  }

  // 3. Sweeping Red-Terracotta Ryukyu-Kawara Gabled Top Roof (11.0..15.0 m) with White Mortar Ribs
  const topRoofBaseY = upperTopY;
  const topRoofLayers = topV - topRoofBaseY - 2; // leaves 2 voxels for ridge + golden ryuto finials hitting exact topV!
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

  // Crisp white shikkui-mortar main ridge beam + twin gleaming golden dragon-head finials (ryuto) hitting exact 16.0 m
  const ridgeY = topRoofBaseY + topRoofLayers;
  const ridgeHalfX = Math.max(6, Math.round((14.5 / s) * 0.56));
  grid.fillBox(icx - ridgeHalfX, ridgeY, icz, icx + ridgeHalfX, ridgeY, icz, mortar);
  // Central golden flame ornament (kaen-hoju)
  grid.fillBox(icx - 1, ridgeY + 1, icz, icx + 1, ridgeY + 1, icz, gold);
  grid.set(icx, topV, icz, gold);
  // Twin gleaming golden ridge finials at both gable ends
  for (const side of [-1, 1]) {
    const rx = icx + side * ridgeHalfX;
    grid.fillBox(rx - side, ridgeY + 1, icz, rx, ridgeY + 1, icz, gold);
    grid.set(rx, topV, icz, gold);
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
// Public Pure Geometry Builder (Node-testable without WebGL)
// ---------------------------------------------------------------------------

function buildNationwideLandmarkRaw(id: NationwideLandmarkId): RawVoxelMesh {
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
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown nationwide landmark id: ${String(exhaustive)}`);
    }
  }
}

/**
 * Build a pure Three.js `BufferGeometry` for any of the 10 nationwide Japan voxel landmarks.
 * Uses strictly orthogonal faces from `voxel-mesher.ts` with per-vertex AO (`aVoxel`) and
 * linear RGB colors aliased on both `aColor` (for `createVoxelMaterial`) and `color`.
 */
export function buildNationwideLandmarkGeometry(id: NationwideLandmarkId): THREE.BufferGeometry {
  const raw = buildNationwideLandmarkRaw(id);
  const geo = voxelMeshToGeometry(raw);
  const aColor = geo.getAttribute('aColor');
  if (aColor) {
    // Expose standard `color` alias sharing the exact same Float32Array buffer (zero extra memory).
    geo.setAttribute('color', aColor);
  }
  return geo;
}

// ---------------------------------------------------------------------------
// Lazy Regional Mount / Hysteresis / DEM Re-seat Controller
// ---------------------------------------------------------------------------

interface MountedLandmark {
  spec: NationwideLandmarkSpec;
  mesh: THREE.Mesh;
  mountedGroundY: number;
}

/**
 * Creates a lazy-mounting controller for all 10 nationwide procedural voxel landmarks.
 * Mounts inside `trueMetricGroup` (scale `1,1,1`) within 48 km horizontal distance and
 * disposes geometries cleanly beyond 64 km (16 km hysteresis), re-seating Y automatically
 * when higher-resolution DEM tiles arrive.
 */
export function createNationwideLandmarks(env: SceneEnv): NationwideLandmarksController {
  const group = new THREE.Group();
  group.name = 'nationwide-voxel-landmarks';

  const voxelLights = new VoxelLightRig();
  const material = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.9,
    snow: true,
    cacheKey: 'nationwide-voxel-landmarks',
  });

  const mounted = new Map<NationwideLandmarkId, MountedLandmark>();
  let disposed = false;

  const resolveGroundY = (
    spec: NationwideLandmarkSpec,
    groundAt: (x: number, z: number) => number,
    fallback: number,
  ): number => {
    if (spec.waterLevel) return 0;
    const raw = groundAt(spec.wx, spec.wz);
    return Number.isFinite(raw) ? Math.max(0, raw) : fallback;
  };

  function update(
    camWx: number,
    camWz: number,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
  ): void {
    if (disposed) return;
    const sx = origin.sx || 1;
    const sy = origin.sy || 1;

    for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
      const spec = NATIONWIDE_LANDMARK_SPECS[i];
      const dx = (spec.wx - camWx) * sx;
      const dz = (spec.wz - camWz) * sy;
      const dist = Math.hypot(dx, dz);
      const existing = mounted.get(spec.id);

      if (existing) {
        if (dist > UNMOUNT_RADIUS_M) {
          group.remove(existing.mesh);
          existing.mesh.geometry.dispose();
          mounted.delete(spec.id);
          continue;
        }
        // Track floating render-origin rebases cleanly in true-metric coordinates
        existing.mesh.position.x = (spec.wx - origin.ox) * sx;
        existing.mesh.position.z = (spec.wz - origin.oz) * sy;
        // Re-seat elevation whenever a higher-resolution DEM tile shifts ground height > 0.5 m
        if (!spec.waterLevel) {
          const nextGroundY = resolveGroundY(spec, groundAt, existing.mountedGroundY);
          if (Math.abs(nextGroundY - existing.mountedGroundY) > GROUND_RESEAT_EPS_M) {
            existing.mountedGroundY = nextGroundY;
            existing.mesh.position.y = nextGroundY;
          }
        }
      } else if (dist <= MOUNT_RADIUS_M) {
        const geo = buildNationwideLandmarkGeometry(spec.id);
        const mesh = new THREE.Mesh(geo, material);
        mesh.name = `nationwide-landmark-${spec.id}`;
        mesh.scale.set(1, 1, 1);
        const baseY = resolveGroundY(spec, groundAt, 0);
        mesh.position.set(
          (spec.wx - origin.ox) * sx,
          baseY,
          (spec.wz - origin.oz) * sy,
        );
        const yaw = LANDMARK_YAW_RAD[spec.id];
        if (yaw !== undefined) mesh.rotation.y = yaw;
        mesh.layers.enable(SHADOW_LAYER);
        mesh.frustumCulled = true;
        group.add(mesh);
        mounted.set(spec.id, { spec, mesh, mountedGroundY: baseY });
      }
    }
  }

  function getMountedIds(): NationwideLandmarkId[] {
    return Array.from(mounted.keys());
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const entry of mounted.values()) {
      group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
    }
    mounted.clear();
    material.dispose();
  }

  return {
    group,
    update,
    getMountedIds,
    dispose,
  };
}

export function getNationwideLandmarkSpec(id: NationwideLandmarkId): NationwideLandmarkSpec {
  const spec = SPEC_BY_ID.get(id);
  if (!spec) throw new Error(`Unknown nationwide landmark id: ${String(id)}`);
  return spec;
}
