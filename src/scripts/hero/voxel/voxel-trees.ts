import * as THREE from 'three';
import { freezeStaticObject } from '../static-scene.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { toLocal, type Box } from '../geo.ts';
import { rng } from '../util.ts';
import {
  chunkBounds,
  forestFineStep,
  forestLevels,
  woodland,
  seasonalWoodland,
  type ForestLevel,
} from '../forest-layout.ts';
import { fillTreeProfile, standDensity, type TreeProfile } from '../tree-profile.ts';
import { SHADOW_LAYER } from '../shadow.ts';
import { cherryPick, cherryShare } from '../cherry-groves.ts';
import { hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { releaseAttributeOnUpload } from '../geometry-memory.ts';
import {
  DEFAULT_VOXEL_AO_CURVE,
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  voxelMeshToGeometry,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VOXEL_SHADE_GLSL, VoxelLightRig } from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';

const RAD = Math.PI / 180;
const BYTES_PER_INSTANCE = 24; // 12 (iPos f32x3) + 4 (iSize u16x2) + 8 (iTint u8x4 + iShape u8x4)
const EMPTY_CHUNK_BYTES = 64;
const SCALE_XZ_MAX = 32;
const SCALE_Y_MAX = 16;
const INV_SCALE_XZ = 1 / SCALE_XZ_MAX;
const INV_SCALE_Y = 1 / SCALE_Y_MAX;
const SHADOW_MARGIN = 180;

// Stand-level conifer radius widens toward broadleaf footprint because each far
// instance represents an entire grove rather than a single narrow cedar trunk.
const CEDAR_BASE_RADIUS = [2.6, 2.6, 3.2, 3.8, 4.0, 4.1, 4.2] as const;
const LEVEL_HEIGHT_SCALE = [1, 1, 1.06, 1.16, 1.28, 1.42, 1.55] as const;

export type ForestPhotoSource =
  | { photo: HTMLImageElement | ImageBitmap; box: Box; uv?: Box }
  | { pixels: Uint8Array | Uint8ClampedArray; width: number; height: number; box: Box };

export type VoxelTreeSpecies = 'sakura' | 'sakuraWeeping' | 'broadleaf' | 'cedar' | 'bamboo';

export type VoxelTreeTemplateName =
  | 'sakuraNear'
  | 'sakuraWeepingNear'
  | 'broadleafNear'
  | 'cedarNear'
  | 'bambooNear'
  | 'sakuraMid'
  | 'broadleafMid'
  | 'cedarMid'
  | 'bambooMid'
  | 'sakuraStand'
  | 'broadleafStand'
  | 'cedarStand'
  | 'bambooStand'
  | 'broadleafClump'
  | 'cedarClump'
  | 'broadleafFar'
  | 'cedarFar'
  | 'horizonNear'
  | 'horizonFar';

export interface VoxelTreeTemplate {
  name: VoxelTreeTemplateName;
  species: VoxelTreeSpecies;
  lod: number;
  voxelSize: number;
  origin: readonly [number, number, number];
  grid: DenseVoxelGrid;
  palette: VoxelPalette;
  raw: RawVoxelMesh;
  geometry: THREE.BufferGeometry;
  naturalRadius: number;
  naturalHeight: number;
}

type ShaderMode = 'near' | 'far' | 'sakura' | 'cedar' | 'bamboo';

// Bamboo grove zones in Kyoto (Arashiyama/Sagano, Muko/Rakusai, Fushimi, Kodai-ji).
const BAMBOO_GROVES: readonly [lat: number, lon: number, radius: number, share: number][] = [
  [35.0170, 135.6713, 420, 0.78], // 嵐山・嵯峨野竹林の小径
  [35.0220, 135.6675, 550, 0.48], // 嵯峨鳥居本・化野周辺
  [34.9610, 135.6815, 650, 0.62], // 洛西竹林公園・向日西山
  [34.9675, 135.7785, 260, 0.32], // 伏見稲荷・深草竹林
  [35.0006, 135.7815, 140, 0.35], // 高台寺竹林
];

const bambooGroves = BAMBOO_GROVES.map(([lat, lon, radius, share]) => ({
  ...toLocal(lat, lon),
  radius,
  radiusSq: radius * radius,
  invFeather: 1 / (radius * 0.4),
  share,
}));

/** Probability [0..0.78] that a woodland tree at `(x, z)` belongs to a Kyoto bamboo grove. */
export function bambooShare(x: number, z: number): number {
  let share = 0;
  for (let i = 0; i < bambooGroves.length; i++) {
    const g = bambooGroves[i];
    const dx = x - g.x;
    if (dx >= g.radius || dx <= -g.radius) continue;
    const dz = z - g.z;
    if (dz >= g.radius || dz <= -g.radius) continue;
    const dSq = dx * dx + dz * dz;
    if (dSq >= g.radiusSq) continue;
    const d = Math.sqrt(dSq);
    const t = Math.min(1, Math.max(0, (g.radius - d) * g.invFeather));
    const v = g.share * t * t * (3 - 2 * t);
    if (v > share) share = v;
  }
  return share;
}

/** Deterministic per-tree bamboo selection independent of chunk planting order. */
export function isBambooTree(x: number, z: number): boolean {
  const share = bambooShare(x, z);
  if (share <= 0) return false;
  const s = Math.sin(x * 19.137 + z * 91.513) * 43758.5453;
  return s - Math.floor(s) < share;
}

function weepingPick(x: number, z: number): number {
  const s = Math.sin(x * 23.719 + z * 57.331) * 43758.5453;
  return s - Math.floor(s);
}

function chunkKey(level: number, cx: number, cz: number): string {
  return `${level}:${cx}:${cz}`;
}

function boxDistNear(x: number, z: number, b: Box): number {
  const dx = x < b[0] ? b[0] - x : x > b[2] ? x - b[2] : 0;
  const dz = z < b[1] ? b[1] - z : z > b[3] ? z - b[3] : 0;
  return Math.hypot(dx, dz);
}

function boxDistFar(x: number, z: number, b: Box): number {
  const dx = Math.max(Math.abs(x - b[0]), Math.abs(x - b[2]));
  const dz = Math.max(Math.abs(z - b[1]), Math.abs(z - b[3]));
  return Math.hypot(dx, dz);
}

function boxesOverlap(a: Box, b: Box, pad = 0): boolean {
  return a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
}

function clampU16(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
}

function clampU8(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}

function hashCell(x: number, z: number, salt: number): number {
  let n = Math.imul(x, 0x1f1f1f1f) ^ Math.imul(z, 0x6c8e9cf5) ^ salt;
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

function rgbMatches(r: number, g: number, b: number, target: LinearRGB): boolean {
  return (
    Math.abs(r - target[0]) < 1e-3 &&
    Math.abs(g - target[1]) < 1e-3 &&
    Math.abs(b - target[2]) < 1e-3
  );
}

function finalizeTemplate(
  name: VoxelTreeTemplateName,
  species: VoxelTreeSpecies,
  lod: number,
  grid: DenseVoxelGrid,
  palette: VoxelPalette,
  voxelSize: number,
  origin: readonly [number, number, number],
  barkColors: readonly LinearRGB[],
  petalColors: readonly LinearRGB[],
): VoxelTreeTemplate {
  const raw = meshVoxelGrid(grid, palette, {
    voxelSize,
    origin,
    aoCurve: DEFAULT_VOXEL_AO_CURVE,
    emitBottomAtZero: false,
    greedy: true,
  });
  const geometry = voxelMeshToGeometry(raw);

  // Add per-vertex part tag (0 = foliage, 1 = bark, 2 = fallen sakura petal) and
  // continuous local voxel cell coordinates so the fragment shader maps every face
  // of a given voxel cube to the exact same integer `(ix, iy, iz)` cell.
  const vertCount = raw.positions.length / 3;
  const parts = new Float32Array(vertCount);
  const cells = new Float32Array(vertCount * 3);
  const invStep = 1 / voxelSize;
  const ox = origin[0];
  const oy = origin[1];
  const oz = origin[2];

  // Track crown bounds excluding fallen ground petals so scale normalization tracks canopy width.
  let crownMinX = Infinity;
  let crownMaxX = -Infinity;
  let crownMinZ = Infinity;
  let crownMaxZ = -Infinity;
  let maxY = 0;

  for (let i = 0; i < vertCount; i++) {
    const i3 = i * 3;
    const r = raw.colors[i3];
    const g = raw.colors[i3 + 1];
    const b = raw.colors[i3 + 2];
    let part = 0;
    for (let k = 0; k < petalColors.length; k++) {
      if (rgbMatches(r, g, b, petalColors[k])) {
        part = 2;
        break;
      }
    }
    if (part === 0) {
      for (let k = 0; k < barkColors.length; k++) {
        if (rgbMatches(r, g, b, barkColors[k])) {
          part = 1;
          break;
        }
      }
    }
    parts[i] = part;

    const px = raw.positions[i3];
    const py = raw.positions[i3 + 1];
    const pz = raw.positions[i3 + 2];
    cells[i3] = (px - ox) * invStep;
    cells[i3 + 1] = (py - oy) * invStep;
    cells[i3 + 2] = (pz - oz) * invStep;

    if (part !== 2) {
      if (px < crownMinX) crownMinX = px;
      if (px > crownMaxX) crownMaxX = px;
      if (pz < crownMinZ) crownMinZ = pz;
      if (pz > crownMaxZ) crownMaxZ = pz;
      if (py > maxY) maxY = py;
    }
  }

  geometry.setAttribute('aPart', new THREE.BufferAttribute(parts, 1));
  geometry.setAttribute('aCell', new THREE.BufferAttribute(cells, 3));

  const spanX = Number.isFinite(crownMinX) ? crownMaxX - crownMinX : raw.bounds.max[0] - raw.bounds.min[0];
  const spanZ = Number.isFinite(crownMinZ) ? crownMaxZ - crownMinZ : raw.bounds.max[2] - raw.bounds.min[2];
  const naturalRadius = Math.max(0.5, Math.max(spanX, spanZ) * 0.5);
  const naturalHeight = Math.max(0.5, maxY > 0 ? maxY : raw.bounds.max[1] - raw.bounds.min[1]);

  return {
    name,
    species,
    lod,
    voxelSize,
    origin,
    grid,
    palette,
    raw,
    geometry,
    naturalRadius,
    naturalHeight,
  };
}

/** Paint a crisp MagicaVoxel stepped cube-cluster cloud in 5 sakura shades (dark underside -> luminous upper tuft). */
function paintSakuraBoxCluster(
  grid: DenseVoxelGrid,
  cx: number,
  y0: number,
  cz: number,
  rx: number,
  h: number,
  rz: number,
  shades: readonly [number, number, number, number, number],
  sunTier: 0 | 1 | 2,
): void {
  const x0 = cx - rx;
  const x1 = cx + rx;
  const z0 = cz - rz;
  const z1 = cz + rz;
  // Underside shadowed band + mid blossom body share outer walls for tight greedy merging
  grid.fillBox(x0, y0, z0, x1, y0, z1, shades[sunTier === 0 ? 0 : 1]);
  const midTop = y0 + Math.max(1, h - 2);
  grid.fillBox(x0, y0 + 1, z0, x1, midTop, z1, shades[sunTier === 0 ? 1 : 2]);
  // Sunlit upper shoulder flush on sunlit (+X, -Z) corner
  if (h >= 3) {
    grid.fillBox(x0 + 1, midTop + 1, z0, x1, y0 + h - 1, z1 - 1, shades[sunTier >= 2 ? 4 : 3]);
  }
  // Luminous upper crest tuft
  if (sunTier >= 2 && rx >= 2 && rz >= 2) {
    grid.fillBox(cx, y0 + h, z0, x1, y0 + h, cz + 1, shades[4]);
  }
}

/** Paint a crisp 3-shade broadleaf/maple stepped cube-cluster cloud (deep AO crevices + strong greedy merging). */
function paintBroadleafBoxCluster(
  grid: DenseVoxelGrid,
  cx: number,
  y0: number,
  cz: number,
  rx: number,
  h: number,
  rz: number,
  shades: readonly [number, number, number],
  highSun: boolean,
): void {
  const x0 = cx - rx;
  const x1 = cx + rx;
  const z0 = cz - rz;
  const z1 = cz + rz;
  grid.fillBox(x0, y0, z0, x1, y0 + 1, z1, shades[0]);
  const midTop = y0 + Math.max(2, h - 1);
  grid.fillBox(x0, y0 + 2, z0, x1, midTop, z1, shades[highSun ? 1 : 0]);
  if (highSun && rx >= 2 && rz >= 2) {
    grid.fillBox(x0 + 1, midTop + 1, z0, x1, midTop + 1, z1 - 1, shades[2]);
  }
}

/** Upright Sakura (0.35m voxels): dark crooked bark, 5-shade layered cube-cluster clouds, fallen petals at base. */
function buildSakuraNear(): VoxelTreeTemplate {
  const voxelSize = 0.35;
  const nx = 22;
  const ny = 25;
  const nz = 22;
  const cx = 11;
  const cz = 11;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const s0 = palette.add({ rgb: VOXEL_PALETTE.sakura[0] });
  const s1 = palette.add({ rgb: VOXEL_PALETTE.sakura[1] });
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s3 = palette.add({ rgb: VOXEL_PALETTE.sakura[3] });
  const s4 = palette.add({ rgb: VOXEL_PALETTE.sakura[4] });
  const petal = palette.add({ rgb: VOXEL_PALETTE.sakuraPetal });
  const shades = [s0, s1, s2, s3, s4] as const;

  // Root flare & crooked dark cherry trunk + orthogonal spreading branches
  grid.fillBox(cx - 1, 0, cz - 1, cx, 7, cz, bark);
  grid.fillBox(cx, 6, cz - 1, cx + 1, 12, cz, bark); // subtle trunk crook
  grid.fillBox(cx - 5, 11, cz - 1, cx, 12, cz, bark);
  grid.fillBox(cx + 1, 11, cz, cx + 5, 12, cz + 1, bark);
  grid.fillBox(cx, 12, cz - 4, cx + 1, 13, cz + 4, bark);

  // Multi-layered irregular voxel canopy clusters using all 5 pink shades
  paintSakuraBoxCluster(grid, cx - 5, 13, cz - 1, 4, 4, 4, shades, 0);
  paintSakuraBoxCluster(grid, cx + 5, 14, cz + 1, 4, 4, 4, shades, 1);
  paintSakuraBoxCluster(grid, cx, 13, cz - 4, 4, 4, 3, shades, 0);
  paintSakuraBoxCluster(grid, cx, 16, cz + 1, 5, 5, 5, shades, 2);
  paintSakuraBoxCluster(grid, cx + 2, 20, cz - 1, 3, 3, 3, shades, 2);

  // Scattered fallen sakura petal voxel blocks around the trunk base (shown when uSpring > 0.1)
  const petalCoords: readonly [number, number][] = [
    [cx - 5, cz - 3], [cx - 4, cz + 4], [cx - 7, cz + 1],
    [cx + 4, cz - 5], [cx + 6, cz - 1], [cx + 5, cz + 4],
    [cx - 1, cz - 6], [cx + 1, cz + 6], [cx - 6, cz - 5],
    [cx + 7, cz + 2], [cx - 3, cz - 5], [cx + 2, cz - 4],
  ];
  for (let i = 0; i < petalCoords.length; i++) {
    const [px, pz] = petalCoords[i];
    if (grid.get(px, 0, pz) === 0) grid.set(px, 0, pz, petal);
  }

  return finalizeTemplate(
    'sakuraNear',
    'sakura',
    0,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.sakuraBark],
    [VOXEL_PALETTE.sakuraPetal],
  );
}

/** Weeping Sakura / Shidarezakura (0.35m voxels): wide umbrella crown + cascading voxel curtains + petals. */
function buildSakuraWeepingNear(): VoxelTreeTemplate {
  const voxelSize = 0.35;
  const nx = 24;
  const ny = 24;
  const nz = 24;
  const cx = 12;
  const cz = 12;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const s0 = palette.add({ rgb: VOXEL_PALETTE.sakura[0] });
  const s1 = palette.add({ rgb: VOXEL_PALETTE.sakura[1] });
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s3 = palette.add({ rgb: VOXEL_PALETTE.sakura[3] });
  const s4 = palette.add({ rgb: VOXEL_PALETTE.sakura[4] });
  const petal = palette.add({ rgb: VOXEL_PALETTE.sakuraPetal });
  const shades = [s0, s1, s2, s3, s4] as const;

  // Trunk & wide arched umbrella boughs
  grid.fillBox(cx - 1, 0, cz - 1, cx, 12, cz, bark);
  grid.fillBox(cx - 6, 12, cz - 1, cx + 6, 13, cz, bark);
  grid.fillBox(cx - 1, 12, cz - 6, cx, 13, cz + 6, bark);

  // Broad domed sakura umbrella crown (5 shades)
  paintSakuraBoxCluster(grid, cx, 13, cz, 8, 5, 8, shades, 1);
  paintSakuraBoxCluster(grid, cx + 1, 18, cz - 1, 5, 4, 5, shades, 2);

  // Cascading weeping voxel blossom curtains hanging around the outer umbrella skirt
  const curtains: readonly [number, number, number, number][] = [
    [-8, -2, 6, 14], [-5, 6, 5, 14], [3, 8, 6, 14], [8, 2, 5, 14],
    [6, -5, 6, 14], [-3, -8, 5, 14],
  ];
  for (let i = 0; i < curtains.length; i++) {
    const [ox, oz, y0, y1] = curtains[i];
    const x = cx + ox;
    const z = cz + oz;
    const mid = Math.floor((y0 + y1) * 0.5);
    grid.fillBox(x, y0, z, x, mid, z, i % 2 === 0 ? s0 : s1);
    grid.fillBox(x, mid + 1, z, x, y1, z, i % 2 === 0 ? s2 : s3);
  }

  // Scattered fallen sakura petals under the weeping skirt
  const petalCoords: readonly [number, number][] = [
    [cx - 7, cz - 2], [cx - 6, cz + 4], [cx - 3, cz + 7], [cx + 3, cz + 7],
    [cx + 7, cz + 3], [cx + 7, cz - 3], [cx + 4, cz - 7], [cx - 3, cz - 7],
    [cx - 4, cz - 4], [cx + 5, cz - 1], [cx - 1, cz + 5], [cx + 2, cz - 5],
  ];
  for (let i = 0; i < petalCoords.length; i++) {
    const [px, pz] = petalCoords[i];
    if (grid.get(px, 0, pz) === 0) grid.set(px, 0, pz, petal);
  }

  return finalizeTemplate(
    'sakuraWeepingNear',
    'sakuraWeeping',
    0,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.sakuraBark],
    [VOXEL_PALETTE.sakuraPetal],
  );
}

/** Broadleaf / Japanese Maple (0.38m voxels): 3-shade lush stepped cube-cluster crown turning crimson/gold per-voxel in autumn. */
function buildBroadleafNear(): VoxelTreeTemplate {
  const voxelSize = 0.38;
  const nx = 21;
  const ny = 25;
  const nz = 21;
  const cx = 10;
  const cz = 10;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodAged });
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });
  const shades = [g0, g1, g2] as const;

  // Trunk & orthogonal forks
  grid.fillBox(cx - 1, 0, cz - 1, cx, 11, cz, bark);
  grid.fillBox(cx - 4, 10, cz, cx + 4, 11, cz + 1, bark);

  // Multi-cluster leafy voxel crown with deep sculptural AO pockets
  paintBroadleafBoxCluster(grid, cx - 4, 11, cz + 2, 4, 5, 4, shades, false);
  paintBroadleafBoxCluster(grid, cx + 4, 12, cz - 1, 4, 5, 4, shades, true);
  paintBroadleafBoxCluster(grid, cx, 12, cz - 4, 4, 4, 3, shades, false);
  paintBroadleafBoxCluster(grid, cx, 15, cz + 1, 5, 5, 5, shades, true);
  paintBroadleafBoxCluster(grid, cx + 1, 20, cz - 1, 3, 3, 3, shades, true);

  return finalizeTemplate(
    'broadleafNear',
    'broadleaf',
    0,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.woodAged],
    [],
  );
}

/** Kitayama Cedar / Cypress Conifer (0.48m voxels): crisp tiered orthogonal voxel needle layers — zero cones/pyramids. */
function buildCedarNear(): VoxelTreeTemplate {
  const voxelSize = 0.48;
  const nx = 13;
  const ny = 31;
  const nz = 13;
  const cx = 6;
  const cz = 6;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodCedar });
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  // Straight Kitayama Sugi trunk
  grid.fillBox(cx - 1, 0, cz - 1, cx, 6, cz, bark);

  // 5 crisp tiered orthogonal voxel needle platforms (flush-stepped square boughs + shadow eaves)
  const tiers: readonly { y0: number; y1: number; r: number; mat: number; topMat: number }[] = [
    { y0: 6, y1: 9, r: 5, mat: c0, topMat: c1 },
    { y0: 11, y1: 14, r: 4, mat: c0, topMat: c1 },
    { y0: 16, y1: 19, r: 3, mat: c1, topMat: c2 },
    { y0: 21, y1: 24, r: 2, mat: c1, topMat: c2 },
    { y0: 25, y1: 27, r: 1, mat: c2, topMat: c2 },
  ];

  for (let t = 0; t < tiers.length; t++) {
    const tier = tiers[t];
    grid.fillBox(cx - tier.r, tier.y0, cz - tier.r, cx + tier.r, tier.y1 - 1, cz + tier.r, tier.mat);
    grid.fillBox(cx - tier.r, tier.y1, cz - tier.r, cx + tier.r, tier.y1, cz + tier.r, tier.topMat);
    if (t < tiers.length - 1) {
      const bR = Math.max(1, tier.r - 2);
      grid.fillBox(cx - bR, tier.y1 + 1, cz - bR, cx + bR, tier.y1 + 1, cz + bR, c0);
    }
  }
  // Crisp orthogonal voxel spire tip
  grid.fillBox(cx, 28, cz, cx, 30, cz, c2);

  return finalizeTemplate(
    'cedarNear',
    'cedar',
    0,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.woodCedar],
    [],
  );
}

/** Bamboo Grove (0.35m voxels): tall segmented culms with dark node rings + crisp overhanging orthogonal leaf tufts. */
function buildBambooNear(): VoxelTreeTemplate {
  const voxelSize = 0.35;
  const nx = 16;
  const ny = 36;
  const nz = 16;
  const cx = 8;
  const cz = 8;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const node = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const b0 = palette.add({ rgb: VOXEL_PALETTE.bamboo[0] });
  const b1 = palette.add({ rgb: VOXEL_PALETTE.bamboo[1] });
  const b2 = palette.add({ rgb: VOXEL_PALETTE.bamboo[2] });

  // 3 tall segmented Arashiyama bamboo culms with crisp node rings every 10 voxels
  const stalks: readonly { ox: number; oz: number; h: number; dirX: number; dirZ: number }[] = [
    { ox: -3, oz: -2, h: 33, dirX: -1, dirZ: 0 },
    { ox: 3, oz: -2, h: 30, dirX: 1, dirZ: -1 },
    { ox: 0, oz: 3, h: 35, dirX: 0, dirZ: 1 },
  ];

  for (let s = 0; s < stalks.length; s++) {
    const st = stalks[s];
    const sx = cx + st.ox;
    const sz = cz + st.oz;
    grid.fillBox(sx, 0, sz, sx, st.h - 1, sz, b1);
    grid.set(sx, 9, sz, node);
    grid.set(sx, 19, sz, node);

    // Crisp overhanging orthogonal voxel leaf tufts in the upper canopy
    const yLow = st.h - 8;
    const yHigh = st.h - 3;
    grid.fillBox(
      sx - 1 + Math.min(0, st.dirX * 2),
      yLow,
      sz - 1 + Math.min(0, st.dirZ * 2),
      sx + 1 + Math.max(0, st.dirX * 2),
      yLow + 1,
      sz + 1 + Math.max(0, st.dirZ * 2),
      b0,
    );
    grid.fillBox(sx - 2, yHigh, sz - 2, sx + 2, yHigh + 1, sz + 2, b1);
    grid.fillBox(sx - 1, yHigh + 2, sz - 2, sx + 2, yHigh + 2, sz + 1, b2);
  }

  return finalizeTemplate(
    'bambooNear',
    'bamboo',
    0,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [],
    [],
  );
}

/** Multi-tier orthogonal voxel Mid LOD (Level 1: 215..680m) for Sakura (3-shade organic stepped crown). */
function buildSakuraMid(): VoxelTreeTemplate {
  const voxelSize = 0.65;
  const nx = 10;
  const ny = 13;
  const nz = 10;
  const cx = 5;
  const cz = 5;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const s1 = palette.add({ rgb: VOXEL_PALETTE.sakura[1] });
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s4 = palette.add({ rgb: VOXEL_PALETTE.sakura[4] });

  grid.fillBox(cx - 1, 0, cz - 1, cx, 4, cz, bark);
  // 3 stepped overlapping tiers (organic rounded silhouette with tight greedy merging ~100 tris)
  grid.fillBox(1, 5, 1, 8, 7, 8, s1);
  grid.fillBox(0, 7, 2, 9, 9, 8, s2);
  grid.fillBox(2, 9, 1, 8, 11, 7, s4);
  grid.fillBox(3, 12, 2, 6, 12, 5, s4);

  return finalizeTemplate(
    'sakuraMid',
    'sakura',
    1,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.sakuraBark],
    [],
  );
}

/** Multi-tier orthogonal voxel Mid LOD (Level 1: 215..680m) for Broadleaf / Maple (3-shade organic stepped crown). */
function buildBroadleafMid(): VoxelTreeTemplate {
  const voxelSize = 0.70;
  const nx = 9;
  const ny = 13;
  const nz = 9;
  const cx = 4;
  const cz = 4;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodAged });
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  grid.fillBox(cx, 0, cz, cx, 4, cz, bark);
  grid.fillBox(0, 5, 0, 8, 7, 8, g0);
  grid.fillBox(1, 8, 0, 8, 9, 7, g1);
  grid.fillBox(2, 10, 0, 8, 11, 6, g2);

  return finalizeTemplate(
    'broadleafMid',
    'broadleaf',
    1,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.woodAged],
    [],
  );
}

/** 2x coarser orthogonal voxel Mid LOD (Level 1: 215..680m) for Cedar. */
function buildCedarMid(): VoxelTreeTemplate {
  const voxelSize = 0.96;
  const nx = 6;
  const ny = 16;
  const nz = 6;
  const cx = 3;
  const cz = 3;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodCedar });
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  grid.fillBox(2, 0, 2, 3, 2, 3, bark);
  grid.fillBox(0, 3, 0, 5, 8, 5, c0);
  grid.fillBox(1, 9, 0, 5, 13, 5, c1);
  grid.fillBox(2, 14, 0, 4, 15, 5, c2);

  return finalizeTemplate(
    'cedarMid',
    'cedar',
    1,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [VOXEL_PALETTE.woodCedar],
    [],
  );
}

/** 2x coarser orthogonal voxel Mid LOD (Level 1: 215..680m) for Bamboo. */
function buildBambooMid(): VoxelTreeTemplate {
  const voxelSize = 0.7;
  const nx = 7;
  const ny = 17;
  const nz = 7;
  const cx = 3;
  const cz = 3;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const b0 = palette.add({ rgb: VOXEL_PALETTE.bamboo[0] });
  const b1 = palette.add({ rgb: VOXEL_PALETTE.bamboo[1] });
  const b2 = palette.add({ rgb: VOXEL_PALETTE.bamboo[2] });

  grid.fillBox(2, 0, 2, 2, 11, 2, b0);
  grid.fillBox(4, 0, 4, 4, 11, 4, b0);
  grid.fillBox(0, 11, 0, 6, 14, 6, b1);
  grid.fillBox(2, 15, 0, 6, 16, 6, b2);

  return finalizeTemplate(
    'bambooMid',
    'bamboo',
    1,
    grid,
    palette,
    voxelSize,
    [-cx * voxelSize, 0, -cz * voxelSize],
    [],
    [],
  );
}

/** Level 2 (680..1480m) Stand orthogonal voxel clusters (flush-corner 2-tier blocks -> tight greedy tris). */
function buildSakuraStand(): VoxelTreeTemplate {
  const voxelSize = 1.4;
  const grid = new DenseVoxelGrid(5, 6, 5);
  const palette = new VoxelPalette();
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s3 = palette.add({ rgb: VOXEL_PALETTE.sakura[3] });
  grid.fillBox(0, 0, 0, 4, 3, 4, s2);
  grid.fillBox(0, 4, 0, 2, 5, 4, s3);
  return finalizeTemplate('sakuraStand', 'sakura', 2, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

function buildBroadleafStand(): VoxelTreeTemplate {
  const voxelSize = 1.4;
  const grid = new DenseVoxelGrid(5, 6, 5);
  const palette = new VoxelPalette();
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });
  grid.fillBox(0, 0, 0, 4, 3, 4, g1);
  grid.fillBox(0, 4, 0, 2, 5, 4, g2);
  return finalizeTemplate('broadleafStand', 'broadleaf', 2, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

function buildCedarStand(): VoxelTreeTemplate {
  const voxelSize = 1.5;
  const grid = new DenseVoxelGrid(4, 8, 4);
  const palette = new VoxelPalette();
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  grid.fillBox(0, 0, 0, 3, 4, 3, c0);
  grid.fillBox(0, 5, 0, 1, 7, 3, c1);
  return finalizeTemplate('cedarStand', 'cedar', 2, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

function buildBambooStand(): VoxelTreeTemplate {
  const voxelSize = 1.3;
  const grid = new DenseVoxelGrid(4, 9, 4);
  const palette = new VoxelPalette();
  const b0 = palette.add({ rgb: VOXEL_PALETTE.bamboo[0] });
  const b1 = palette.add({ rgb: VOXEL_PALETTE.bamboo[1] });
  grid.fillBox(1, 0, 1, 2, 5, 2, b0);
  grid.fillBox(0, 6, 0, 3, 8, 3, b1);
  return finalizeTemplate('bambooStand', 'bamboo', 2, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

/** Level 3 (1480..3250m) orthogonal voxel clump clusters (flush-stepped 2-tier blocks, zero pyramids). */
function buildBroadleafClump(): VoxelTreeTemplate {
  const voxelSize = 1.8;
  const grid = new DenseVoxelGrid(4, 4, 4);
  const palette = new VoxelPalette();
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  grid.fillBox(0, 0, 0, 3, 2, 3, g1);
  grid.fillBox(0, 3, 0, 1, 3, 3, g1);
  return finalizeTemplate('broadleafClump', 'broadleaf', 3, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

function buildCedarClump(): VoxelTreeTemplate {
  const voxelSize = 2.0;
  const grid = new DenseVoxelGrid(4, 6, 4);
  const palette = new VoxelPalette();
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  grid.fillBox(0, 0, 0, 3, 3, 3, c1);
  grid.fillBox(0, 4, 0, 1, 5, 3, c1);
  return finalizeTemplate('cedarClump', 'cedar', 3, grid, palette, voxelSize, [-2 * voxelSize, 0, -2 * voxelSize], [], []);
}

/** Level 4 (3250..6300m) far orthogonal voxel stand clusters. */
function buildBroadleafFar(): VoxelTreeTemplate {
  const voxelSize = 2.2;
  const grid = new DenseVoxelGrid(3, 3, 3);
  const palette = new VoxelPalette();
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  grid.fillBox(0, 0, 0, 2, 1, 2, g1);
  grid.fillBox(0, 2, 0, 1, 2, 2, g1);
  return finalizeTemplate('broadleafFar', 'broadleaf', 4, grid, palette, voxelSize, [-1 * voxelSize, 0, -1 * voxelSize], [], []);
}

function buildCedarFar(): VoxelTreeTemplate {
  const voxelSize = 2.4;
  const grid = new DenseVoxelGrid(3, 5, 3);
  const palette = new VoxelPalette();
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  grid.fillBox(0, 0, 0, 2, 2, 2, c1);
  grid.fillBox(0, 3, 0, 1, 4, 2, c1);
  return finalizeTemplate('cedarFar', 'cedar', 4, grid, palette, voxelSize, [-1 * voxelSize, 0, -1 * voxelSize], [], []);
}

/** Level 5 & Level 6 (6.3km..60km) ultra-light greedy-meshed orthogonal voxel silhouettes. */
function buildHorizonNear(): VoxelTreeTemplate {
  const voxelSize = 2.6;
  const grid = new DenseVoxelGrid(2, 2, 2);
  const palette = new VoxelPalette();
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  grid.fillBox(0, 0, 0, 1, 1, 1, g1);
  return finalizeTemplate('horizonNear', 'broadleaf', 5, grid, palette, voxelSize, [-1 * voxelSize, 0, -1 * voxelSize], [], []);
}

function buildHorizonFar(): VoxelTreeTemplate {
  const voxelSize = 3.0;
  const grid = new DenseVoxelGrid(2, 2, 2);
  const palette = new VoxelPalette();
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  grid.fillBox(0, 0, 0, 1, 1, 1, g1);
  return finalizeTemplate('horizonFar', 'broadleaf', 5, grid, palette, voxelSize, [-1 * voxelSize, 0, -1 * voxelSize], [], []);
}

/** Build the complete set of fine & coarse MagicaVoxel tree templates (strictly orthogonal, greedy-meshed). */
export function buildVoxelTreeTemplates(): Record<VoxelTreeTemplateName, VoxelTreeTemplate> {
  return {
    sakuraNear: buildSakuraNear(),
    sakuraWeepingNear: buildSakuraWeepingNear(),
    broadleafNear: buildBroadleafNear(),
    cedarNear: buildCedarNear(),
    bambooNear: buildBambooNear(),
    sakuraMid: buildSakuraMid(),
    broadleafMid: buildBroadleafMid(),
    cedarMid: buildCedarMid(),
    bambooMid: buildBambooMid(),
    sakuraStand: buildSakuraStand(),
    broadleafStand: buildBroadleafStand(),
    cedarStand: buildCedarStand(),
    bambooStand: buildBambooStand(),
    broadleafClump: buildBroadleafClump(),
    cedarClump: buildCedarClump(),
    broadleafFar: buildBroadleafFar(),
    cedarFar: buildCedarFar(),
    horizonNear: buildHorizonNear(),
    horizonFar: buildHorizonFar(),
  };
}

interface ChunkRecord {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  meshes: THREE.Mesh[];
  modes: ShaderMode[];
  count: number;
  bytes: number;
  dirty: boolean;
  active: boolean;
  childMask: number;
  fadeMats?: THREE.ShaderMaterial[];
  fadeTimer?: ReturnType<typeof setTimeout>;
}

interface WantedChunk {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  priority: number;
}

const LANE_COUNT = 5; // 0: broadleaf, 1: cedar, 2: sakura upright, 3: sakura weeping, 4: bamboo

/**
 * MagicaVoxel-style instanced 3D voxel forest with drop-in `createForest` streaming API.
 * Uses fine greedy-meshed `DenseVoxelGrid` cube clusters with baked 4-neighbor AO, strict 90° Y rotations,
 * per-voxel autumn maple transitions, 5-shade spring sakura + fallen petals, tiered Kitayama cedar,
 * Arashiyama bamboo groves, and warm nocturnal pseudo-GI bounce from `VoxelLightRig`.
 */
export function createVoxelForest(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height' | 'bounds'> & Partial<Pick<Heightfield, 'normal'>>,
  quality: number,
  photos: ForestPhotoSource[],
  coverage: (x: number, z: number) => number,
  excluded: (x: number, z: number) => boolean = () => false,
  extra: { x: number; y: number; z: number; cherry?: boolean }[] = [],
  photoFallback = false,
  evergreenAt?: (x: number, z: number) => number | null,
  onCommit?: (shadowTouched: boolean) => void,
) {
  const levels = forestLevels(quality);
  const fine = forestFineStep(quality);
  let maxCacheBytes = quality >= 0.95 ? 24 * 1024 * 1024 : quality > 0.75 ? 12 * 1024 * 1024 : 8 * 1024 * 1024;

  let coverageFn = coverage;
  let evergreenFn = evergreenAt;
  let photoFallbackFlag = photoFallback;

  const templates = buildVoxelTreeTemplates();

  const pickTemplate = (level: number, lane: number): { template: VoxelTreeTemplate; mode: ShaderMode } => {
    if (level < 0) {
      if (lane === 2) return { template: templates.sakuraNear, mode: 'sakura' };
      if (lane === 3) return { template: templates.sakuraWeepingNear, mode: 'sakura' };
      if (lane === 4) return { template: templates.bambooNear, mode: 'bamboo' };
      if (lane === 1) return { template: templates.cedarNear, mode: 'cedar' };
      return { template: templates.broadleafNear, mode: 'near' };
    }
    if (level === 0) {
      if (lane === 2) return { template: templates.sakuraNear, mode: 'sakura' };
      if (lane === 3) return { template: templates.sakuraWeepingNear, mode: 'sakura' };
      if (lane === 4) return { template: templates.bambooNear, mode: 'bamboo' };
      if (lane === 1) return { template: templates.cedarNear, mode: 'cedar' };
      return { template: templates.broadleafNear, mode: 'near' };
    }
    if (level === 1) {
      if (lane === 2 || lane === 3) return { template: templates.sakuraMid, mode: 'sakura' };
      if (lane === 4) return { template: templates.bambooMid, mode: 'bamboo' };
      if (lane === 1) return { template: templates.cedarMid, mode: 'cedar' };
      return { template: templates.broadleafMid, mode: 'near' };
    }
    if (level === 2) {
      if (lane === 2 || lane === 3) return { template: templates.sakuraStand, mode: 'sakura' };
      if (lane === 4) return { template: templates.bambooStand, mode: 'bamboo' };
      if (lane === 1) return { template: templates.cedarStand, mode: 'cedar' };
      return { template: templates.broadleafStand, mode: 'far' };
    }
    if (level === 3) {
      if (lane === 1) return { template: templates.cedarClump, mode: 'cedar' };
      return { template: templates.broadleafClump, mode: 'far' };
    }
    if (level === 4) {
      if (lane === 1) return { template: templates.cedarFar, mode: 'cedar' };
      return { template: templates.broadleafFar, mode: 'far' };
    }
    if (level === 5) {
      return { template: templates.horizonNear, mode: 'far' };
    }
    return { template: templates.horizonFar, mode: 'far' };
  };

  const makePhotoSampler = (entry: ForestPhotoSource) => {
    const { box: photoBox } = entry;
    const invW = 1 / (photoBox[2] - photoBox[0]);
    const invH = 1 / (photoBox[3] - photoBox[1]);
    if ('pixels' in entry) {
      return { px: entry.pixels, W: entry.width, H: entry.height, x0: photoBox[0], z0: photoBox[1], invW, invH };
    }
    const { photo, uv = [0, 0, 1, 1] } = entry;
    const sw = Math.round((uv[2] - uv[0]) * photo.width);
    const sh = Math.round((uv[3] - uv[1]) * photo.height);
    const W = Math.min(photoFallbackFlag ? (quality > 0.75 ? 1024 : 512) : 512, sw);
    const H = Math.round((sh * W) / sw);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(photo, uv[0] * photo.width, (1 - uv[3]) * photo.height, sw, sh, 0, 0, W, H);
    const px = g.getImageData(0, 0, W, H).data;
    return { px, W, H, x0: photoBox[0], z0: photoBox[1], invW, invH };
  };
  const samplers = photos.map(makePhotoSampler);

  const sampleRgb = new Float32Array(3);
  const sampleInto = (x: number, z: number): boolean => {
    for (let i = 0; i < samplers.length; i++) {
      const s = samplers[i];
      const u = (x - s.x0) * s.invW;
      const v = (z - s.z0) * s.invH;
      if (u < 0 || v < 0 || u >= 1 || v >= 1) continue;
      const o = (Math.floor(v * s.H) * s.W + Math.floor(u * s.W)) * 4;
      sampleRgb[0] = s.px[o] / 255;
      sampleRgb[1] = s.px[o + 1] / 255;
      sampleRgb[2] = s.px[o + 2] / 255;
      return true;
    }
    return false;
  };

  const slopeNormal = { x: 0, y: 1, z: 0 };
  const hasNormal = typeof hf.normal === 'function';
  const fallbackRgb = [0, 0, 0];
  const density = (x: number, z: number): number => {
    const mapped = coverageFn(x, z);
    if (mapped || !photoFallbackFlag) return mapped;
    if (!sampleInto(x, z)) return 0;
    fallbackRgb[0] = sampleRgb[0];
    fallbackRgb[1] = sampleRgb[1];
    fallbackRgb[2] = sampleRgb[2];
    const ny = hasNormal ? hf.normal!(x, z, 10, slopeNormal).y : 1;
    return woodland(fallbackRgb) || seasonalWoodland(fallbackRgb, ny) ? 0.75 : 0;
  };
  const contains = (x: number, z: number) => density(x, z) > 0.25 && !excluded(x, z);

  // Shared GLSL vertex visibility & exact 90-degree orthogonal rotation (ZERO shear, ZERO arbitrary yaw).
  const vertexPreamble = /* glsl */ `
    attribute vec3 iPos;
    attribute vec2 iSize;
    attribute vec4 iTint;
    attribute vec4 iShape;
    attribute vec3 aColor;
    attribute vec4 aVoxel;
    attribute float aPart;
    attribute vec3 aCell;
    uniform float uTime;
    uniform float uSpring;
    uniform vec2 uForestEye;
    uniform float uInnerSq;
    uniform float uOuterSq;
    uniform float uFallbackInnerSq;
    uniform float uChunkSize;
    uniform vec4 uChildReady;

    float forestHash12(vec2 p){
      vec3 p3 = fract(vec3(p.xyx) * .1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    bool treeVisible(vec2 xz){
      vec2 dEye = xz - uForestEye;
      float distSq = dot(dEye, dEye);
      float tr = .9 + .2 * forestHash12(xz);
      float trSq = tr * tr;
      float effInnerSq = uInnerSq;
      if (uChunkSize > 0.) {
        vec2 q = clamp(floor(mod(xz, uChunkSize) / (uChunkSize * .5)), 0., 1.);
        float ready = q.y < .5
          ? (q.x < .5 ? uChildReady.x : uChildReady.y)
          : (q.x < .5 ? uChildReady.z : uChildReady.w);
        effInnerSq = mix(uFallbackInnerSq, uInnerSq, ready);
      }
      return distSq >= effInnerSq * trSq && distSq < uOuterSq * trSq;
    }
    vec2 rot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(-v.y, v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(v.y, -v.x);
    }
  `;

  const makeColorVertexShader = (mode: ShaderMode): string => /* glsl */ `
    ${vertexPreamble}
    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vColor;
    varying vec4 vVoxel;
    varying vec3 vCell;
    varying float vPart;
    varying vec3 vTint;
    varying float vBlossom;
    varying float vSeed;
    varying float vDeciduous;

    void main(){
      if (!treeVisible(iPos.xz)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      ${mode === 'sakura' ? `
      // Fallen sakura petal voxels at trunk base only appear in spring (uSpring > 0.1).
      if (aPart > 1.5 && uSpring <= .1) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      ` : ''}
      vec2 sc = iSize * vec2(${SCALE_XZ_MAX.toFixed(1)}, ${SCALE_Y_MAX.toFixed(1)});
      vec3 p = vec3(position.x * sc.x, position.y * sc.y, position.z * sc.x);
      p.xz = rot90XZ(p.xz, iShape.x);

      // Gentle canopy breath of wind (zero on grounded base and fallen petals).
      float swayMask = smoothstep(.6, 8., p.y) * step(aPart, 1.5);
      float swayAmp = ${mode === 'bamboo' ? '.11' : '.06'};
      p.x += sin(uTime * 1.35 + iPos.x * .07 + iShape.y * 6.283) * swayAmp * swayMask;

      vec3 wp = iPos + p;
      // Strict axis-aligned normals preserved under isotropic XZ scale + exact 90-deg rotation.
      vec3 wn = vec3(normal.x, normal.y, normal.z);
      wn.xz = rot90XZ(wn.xz, iShape.x);

      vWorld = wp;
      vNormalW = wn;
      vNormalL = normal;
      vColor = aColor;
      vVoxel = aVoxel;
      vCell = aCell;
      vPart = aPart;
      vTint = iTint.rgb;
      vBlossom = iTint.a;
      vSeed = iShape.y;
      vDeciduous = iShape.w;
      gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
    }
  `;

  const makeColorFragmentShader = (mode: ShaderMode): string => {
    const seasonalBlock =
      mode === 'sakura'
        ? /* glsl */ `
          if (vPart < .5) {
            // 5-shade sakura pink in spring -> deciduous cherry-leaf green/maple/winter off-season.
            float shadeLevel = clamp((alb.r - .456) / .544, 0., 1.);
            vec3 summerLeaf = shadeLevel < .45
              ? mix(vec3(.042, .122, .030), vec3(.102, .238, .042), shadeLevel / .45)
              : mix(vec3(.102, .238, .042), vec3(.246, .392, .084), (shadeLevel - .45) / .55);
            summerLeaf = mix(summerLeaf, summerLeaf * vec3(.90, 1.12, .86), uSummer * .6);
            vec3 offSeason = summerLeaf;
            if (uAutumn > .001) {
              float vh = hash13(voxelCell + vec3(vSeed * 19.3, vSeed * 37.1, 5.3));
              float vh2 = hash13(voxelCell * 1.37 + vec3(7.1, vSeed * 23.9, 11.7));
              float turn = step(vh, uAutumn * (.55 + .55 * vSeed));
              float mSel = clamp(shadeLevel * .55 + vh2 * .45, 0., 1.);
              vec3 mapleCol = mSel < .25 ? vec3(.270, .013, .013)
                : (mSel < .52 ? vec3(.578, .032, .013)
                : (mSel < .78 ? vec3(.807, .162, .023) : vec3(.871, .434, .032)));
              offSeason = mix(offSeason, mapleCol, turn);
            }
            if (uSnow > .001) {
              vec3 twig = mix(vec3(.078, .058, .048), vec3(.135, .108, .090), shadeLevel);
              offSeason = mix(offSeason, twig, uSnow * .82);
            }
            float springBloom = smoothstep(.05, .75, uSpring);
            alb = mix(offSeason, alb, springBloom);
          }
        `
        : mode === 'cedar' || mode === 'bamboo'
          ? /* glsl */ `
            if (vPart < .5) {
              vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
              alb = mix(alb, alb * mix(vec3(.88), vec3(1.12), clamp(linTint * 3.5, 0., 1.)), .18);
              alb = mix(alb, alb * vec3(.92, 1.09, .90), uSummer * .45);
              alb = mix(alb, alb * vec3(1.04, .98, .92), uAutumn * .18);
              alb = mix(alb, alb * vec3(.80, .93, .90), uSnow * .42);
            }
          `
          : /* glsl */ `
            if (vPart < .5) {
              float shadeLevel = clamp((alb.g - .122) / .270, 0., 1.);
              vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
              alb = mix(alb, mix(alb, linTint * 1.15, .35), .22);
              alb = mix(alb, alb * vec3(.88, 1.13, .85), uSummer * (.5 + .5 * vDeciduous));

              // Per-voxel stepped autumn maple transition via hash13 so individual voxel cubes
              // turn crimson, scarlet, orange, and amber-gold cleanly.
              float vh = hash13(voxelCell + vec3(vSeed * 19.3, vSeed * 37.1, 5.3));
              if (uAutumn > .001) {
                float vh2 = hash13(voxelCell * 1.37 + vec3(7.1, vSeed * 23.9, 11.7));
                float turn = step(vh, uAutumn * vDeciduous * (.58 + .62 * vSeed));
                float mSel = clamp(shadeLevel * .55 + vh2 * .45, 0., 1.);
                vec3 mapleCol = mSel < .25 ? vec3(.270, .013, .013)
                  : (mSel < .52 ? vec3(.578, .032, .013)
                  : (mSel < .78 ? vec3(.807, .162, .023) : vec3(.871, .434, .032)));
                alb = mix(alb, mapleCol, turn);
                alb = mix(alb, alb * vec3(1.03, .98, .92), uAutumn * (1. - vDeciduous) * .25);
              }
              if (uSnow > .001) {
                vec3 winterTwig = mix(vec3(.082, .062, .052), vec3(.142, .114, .095), shadeLevel);
                alb = mix(alb, mix(alb * vec3(.82, .94, .90), winterTwig, vDeciduous * .82), uSnow);
              }
              ${mode === 'far' ? `
              // Far stands sparkle with per-voxel cherry blossom tufts in spring hillsides.
              if (uSpring > .01 && vBlossom > .01) {
                float blossomTurn = step(vh, vBlossom * 1.05) * smoothstep(.05, .75, uSpring);
                vec3 sakCol = shadeLevel < .35 ? vec3(.694, .195, .323)
                  : (shadeLevel < .7 ? vec3(.871, .352, .479) : vec3(.939, .552, .644));
                alb = mix(alb, sakCol, blossomTurn);
              }
              ` : ''}
            }
          `;

    return /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      uniform float uFadeStart;
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;
      varying vec3 vCell;
      varying float vPart;
      varying vec3 vTint;
      varying float vBlossom;
      varying float vSeed;
      varying float vDeciduous;

      float forestBayer4(vec2 p){
        vec2 q = mod(floor(p), 4.0);
        int idx = int(q.y) * 4 + int(q.x);
        float m = 0.0;
        if (idx == 1) m = 8.0; else if (idx == 2) m = 2.0; else if (idx == 3) m = 10.0;
        else if (idx == 4) m = 12.0; else if (idx == 5) m = 4.0; else if (idx == 6) m = 14.0; else if (idx == 7) m = 6.0;
        else if (idx == 8) m = 3.0; else if (idx == 9) m = 11.0; else if (idx == 10) m = 1.0; else if (idx == 11) m = 9.0;
        else if (idx == 12) m = 15.0; else if (idx == 13) m = 7.0; else if (idx == 14) m = 13.0; else if (idx == 15) m = 5.0;
        return (m + 0.5) / 16.0;
      }

      void main(){
        // Keep fwidth() and sunShadow() in strictly uniform control flow before any discard/branch.
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        vec3 n = normalize(vNormalW);
        vec3 nLoc = normalize(vNormalL);
        float sh = sunShadow(vWorld, n);

        if (uFadeStart >= 0.) {
          float fade = clamp((uTime - uFadeStart) / .45, 0., 1.);
          if (fade < .999 && forestBayer4(gl_FragCoord.xy) > fade) discard;
        }

        vec3 voxelCell = floor(vCell - nLoc * .02);
        vec3 alb = vColor;
        ${seasonalBlock}

        vec3 col = shadeVoxelSurface(
          alb,
          vWorld,
          n,
          nLoc,
          vVoxel.xy,
          vVoxel.z,
          0.,
          sh,
          fw,
          fwv
        );
        gl_FragColor = vec4(col, 1.);
      }
    `;
  };

  const makeDepthVertexShader = (sakura: boolean): string => /* glsl */ `
    ${vertexPreamble}
    void main(){
      if (!treeVisible(iPos.xz)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      ${sakura ? `
      if (aPart > 1.5 && uSpring <= .1) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      ` : ''}
      vec2 sc = iSize * vec2(${SCALE_XZ_MAX.toFixed(1)}, ${SCALE_Y_MAX.toFixed(1)});
      vec3 p = vec3(position.x * sc.x, position.y * sc.y, position.z * sc.x);
      p.xz = rot90XZ(p.xz, iShape.x);
      float swayMask = smoothstep(.6, 8., p.y) * step(aPart, 1.5);
      p.x += sin(uTime * 1.35 + iPos.x * .07 + iShape.y * 6.283) * .06 * swayMask;
      vec3 wp = iPos + p;
      gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
    }
  `;

  const depthFragmentShader = /* glsl */ `
    #include <packing>
    void main(){ gl_FragColor = packDepthToRGBA(gl_FragCoord.z); }
  `;

  const colorVertSources: Record<ShaderMode, string> = {
    near: makeColorVertexShader('near'),
    far: makeColorVertexShader('far'),
    sakura: makeColorVertexShader('sakura'),
    cedar: makeColorVertexShader('cedar'),
    bamboo: makeColorVertexShader('bamboo'),
  };
  const colorFragSources: Record<ShaderMode, string> = {
    near: makeColorFragmentShader('near'),
    far: makeColorFragmentShader('far'),
    sakura: makeColorFragmentShader('sakura'),
    cedar: makeColorFragmentShader('cedar'),
    bamboo: makeColorFragmentShader('bamboo'),
  };
  const depthVertStd = makeDepthVertexShader(false);
  const depthVertSakura = makeDepthVertexShader(true);

  const cacheKeyFor = (mode: ShaderMode): string => `voxel-trees-${mode}`;

  const uForestEye = { value: new THREE.Vector2(0, 0) };
  const colorMaterials = new Map<string, THREE.ShaderMaterial>();
  const depthMaterials = new Map<string, THREE.ShaderMaterial>();

  const makeLevelUniforms = (level: number, mask: number, mode: ShaderMode) => {
    const isFar = mode === 'far';
    const base = {
      ...env,
      ...voxelLights.uniforms,
      uForestEye,
      uFadeStart: { value: -10 },
      uVoxelToneAmp: { value: isFar ? 0.035 : 0.045 },
      uVoxelHueAmp: { value: isFar ? 0.015 : 0.018 },
      uVoxelSeamStrength: { value: isFar ? 0.65 : 0.95 },
      uVoxelSnowEnable: { value: 1 },
    };
    if (level < 0) {
      return {
        ...base,
        uInnerSq: { value: 0 },
        uOuterSq: { value: 1e14 },
        uFallbackInnerSq: { value: 0 },
        uChunkSize: { value: 0 },
        uChildReady: { value: new THREE.Vector4(1, 1, 1, 1) },
      };
    }
    const lv = levels[level];
    return {
      ...base,
      uInnerSq: { value: lv.inner * lv.inner },
      uOuterSq: { value: lv.outer * lv.outer },
      uFallbackInnerSq: { value: lv.fallbackInner * lv.fallbackInner },
      uChunkSize: { value: level === 0 ? 0 : lv.chunkSize },
      uChildReady: {
        value: new THREE.Vector4(
          mask & 1 ? 1 : 0,
          mask & 2 ? 1 : 0,
          mask & 4 ? 1 : 0,
          mask & 8 ? 1 : 0,
        ),
      },
    };
  };

  const getColorMaterial = (level: number, mask: number, mode: ShaderMode): THREE.ShaderMaterial => {
    const k = `${mode}:${level < 0 ? -1 : level * 16 + mask}`;
    let m = colorMaterials.get(k);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: makeLevelUniforms(level, mask, mode),
        vertexShader: colorVertSources[mode],
        fragmentShader: colorFragSources[mode],
      });
      const programKey = cacheKeyFor(mode);
      m.customProgramCacheKey = () => programKey;
      colorMaterials.set(k, m);
    }
    return m;
  };

  const getDepthMaterial = (level: number, mask: number, sakura: boolean): THREE.ShaderMaterial => {
    const k = `${sakura ? 'sakura' : 'std'}:${level < 0 ? -1 : level * 16 + mask}`;
    let m = depthMaterials.get(k);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: makeLevelUniforms(level, mask, sakura ? 'sakura' : 'near'),
        vertexShader: sakura ? depthVertSakura : depthVertStd,
        fragmentShader: depthFragmentShader,
      });
      const programKey = sakura ? 'voxel-trees-sakura-depth' : 'voxel-trees-depth';
      m.customProgramCacheKey = () => programKey;
      depthMaterials.set(k, m);
    }
    return m;
  };

  const group = freezeStaticObject(new THREE.Group());
  let shadowBox: Box | null = null;
  const applyShadowLayer = (mesh: THREE.Mesh, box: Box) => {
    if (!shadowBox || boxesOverlap(box, shadowBox, SHADOW_MARGIN)) {
      mesh.layers.enable(SHADOW_LAYER);
      return true;
    }
    mesh.layers.disable(SHADOW_LAYER);
    return false;
  };

  // Scratch buffers for building one chunk at a time across 5 species lanes without per-tree allocations.
  const MAX_CHUNK_CELLS = 36 * 36;
  const scratchPos = Array.from({ length: LANE_COUNT }, () => new Float32Array(MAX_CHUNK_CELLS * 3));
  const scratchSize = Array.from({ length: LANE_COUNT }, () => new Uint16Array(MAX_CHUNK_CELLS * 2));
  const scratchMeta = Array.from({ length: LANE_COUNT }, () => new Uint8Array(MAX_CHUNK_CELLS * 8));
  const scratchBounds = Array.from({ length: LANE_COUNT }, () => new THREE.Box3());
  const scratchCount = new Int32Array(LANE_COUNT);
  const scratchProfile: TreeProfile = {
    cedar: false,
    deciduous: 0,
    width: 1,
    height: 1,
    aspect: 1,
    lean: 0,
    crown: 1,
    tint: [0.2, 0.3, 0.15],
  };

  const resetScratch = () => {
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      scratchCount[lane] = 0;
      scratchBounds[lane].makeEmpty();
    }
  };

  const pushInstance = (
    lane: number,
    x: number,
    y: number,
    z: number,
    targetRadius: number,
    targetHeight: number,
    natRadius: number,
    natHeight: number,
    tr: number,
    tg: number,
    tb: number,
    blossom: number,
    rot90Index: number,
    seed: number,
    deciduous: number,
  ) => {
    const idx = scratchCount[lane]++;
    const p = scratchPos[lane];
    const p3 = idx * 3;
    p[p3] = x;
    p[p3 + 1] = y;
    p[p3 + 2] = z;

    const scaleXZ = targetRadius / natRadius;
    const scaleY = targetHeight / natHeight;
    const s = scratchSize[lane];
    const s2 = idx * 2;
    s[s2] = clampU16(scaleXZ * INV_SCALE_XZ);
    s[s2 + 1] = clampU16(scaleY * INV_SCALE_Y);

    const m = scratchMeta[lane];
    const m8 = idx * 8;
    m[m8] = clampU8(tr);
    m[m8 + 1] = clampU8(tg);
    m[m8 + 2] = clampU8(tb);
    m[m8 + 3] = clampU8(blossom);
    // Exact 90-deg rotation index (0, 1, 2, 3 -> 0, 64, 128, 192 out of 255)
    m[m8 + 4] = (rot90Index & 3) * 64;
    m[m8 + 5] = clampU8(seed);
    m[m8 + 6] = lane * 50;
    m[m8 + 7] = clampU8(deciduous);

    const bounds = scratchBounds[lane];
    const extent = targetRadius * 1.45;
    const min = bounds.min;
    const max = bounds.max;
    if (x - extent < min.x) min.x = x - extent;
    if (y < min.y) min.y = y;
    if (z - extent < min.z) min.z = z - extent;
    if (x + extent > max.x) max.x = x + extent;
    if (y + targetHeight * 1.25 > max.y) max.y = y + targetHeight * 1.25;
    if (z + extent > max.z) max.z = z + extent;
  };

  const buildMeshFromBuffers = (
    shape: THREE.BufferGeometry,
    pos: Float32Array,
    size: Uint16Array,
    meta: Uint8Array,
    instanceCount: number,
    bounds: THREE.Box3,
    level: number,
    mask: number,
    mode: ShaderMode,
  ): THREE.Mesh => {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(shape.index);
    geo.setAttribute('position', shape.getAttribute('position'));
    geo.setAttribute('normal', shape.getAttribute('normal'));
    geo.setAttribute('aColor', shape.getAttribute('aColor'));
    geo.setAttribute('aVoxel', shape.getAttribute('aVoxel'));
    geo.setAttribute('aPart', shape.getAttribute('aPart'));
    geo.setAttribute('aCell', shape.getAttribute('aCell'));

    const iPos = new THREE.InstancedBufferAttribute(pos, 3);
    const iSize = new THREE.InstancedBufferAttribute(size, 2, true);
    const metaBuf = new THREE.InstancedInterleavedBuffer(meta, 8);
    const iTint = new THREE.InterleavedBufferAttribute(metaBuf, 4, 0, true);
    const iShape = new THREE.InterleavedBufferAttribute(metaBuf, 4, 4, true);
    releaseAttributeOnUpload(iPos);
    releaseAttributeOnUpload(iSize);
    releaseAttributeOnUpload(iTint);
    geo.setAttribute('iPos', iPos);
    geo.setAttribute('iSize', iSize);
    geo.setAttribute('iTint', iTint);
    geo.setAttribute('iShape', iShape);
    geo.instanceCount = instanceCount;
    geo.boundingBox = bounds;
    geo.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());

    const mesh = new THREE.Mesh(geo, getColorMaterial(level, mask, mode));
    mesh.userData.depthMaterial = getDepthMaterial(level, mask, mode === 'sakura');
    return mesh;
  };

  // Build static campus/promenade extra trees once; cherry trees use dedicated Sakura (upright + weeping) templates.
  const extraMeshes: { mesh: THREE.Mesh; box: Box }[] = [];
  let extraCount = 0;
  if (extra.length > 0) {
    const r = rng(4242);
    const tileW = 192;
    const buckets = new Map<
      string,
      { lane: number; pos: number[]; size: number[]; meta: number[]; bounds: THREE.Box3; count: number }
    >();
    for (let i = 0; i < extra.length; i++) {
      const t = extra[i];
      const s = 0.78 + r() * 0.32;
      fillTreeProfile(t.x, t.z, undefined, undefined, undefined, null, scratchProfile);
      const lane = t.cherry
        ? (weepingPick(t.x, t.z) < 0.28 ? 3 : 2)
        : (isBambooTree(t.x, t.z) ? 4 : 0);
      const { template } = pickTemplate(-1, lane);
      const targetRadius = (lane === 4 ? 2.8 : 3.7) * s;
      const targetHeight = (lane === 4 ? 11.5 : 9.2) * s;
      const scaleXZ = targetRadius / template.naturalRadius;
      const scaleY = targetHeight / template.naturalHeight;
      const rotIdx = Math.floor(r() * 4) & 3;
      const treeSeed = r();

      const key = `${lane}:${Math.floor(t.x / tileW)},${Math.floor(t.z / tileW)}`;
      let b = buckets.get(key);
      if (!b) {
        b = { lane, pos: [], size: [], meta: [], bounds: new THREE.Box3(), count: 0 };
        buckets.set(key, b);
      }
      b.pos.push(t.x, t.y - 0.15, t.z);
      b.size.push(clampU16(scaleXZ * INV_SCALE_XZ), clampU16(scaleY * INV_SCALE_Y));
      b.meta.push(
        clampU8(0.2), clampU8(0.3), clampU8(0.15), clampU8(t.cherry ? 1 : 0),
        rotIdx * 64,
        clampU8(treeSeed),
        lane * 50,
        clampU8(t.cherry ? 1 : scratchProfile.deciduous),
      );
      const extent = targetRadius * 1.45;
      b.bounds.min.x = Math.min(b.bounds.min.x, t.x - extent);
      b.bounds.min.y = Math.min(b.bounds.min.y, t.y - 0.15);
      b.bounds.min.z = Math.min(b.bounds.min.z, t.z - extent);
      b.bounds.max.x = Math.max(b.bounds.max.x, t.x + extent);
      b.bounds.max.y = Math.max(b.bounds.max.y, t.y - 0.15 + targetHeight * 1.25);
      b.bounds.max.z = Math.max(b.bounds.max.z, t.z + extent);
      b.count++;
    }
    for (const b of buckets.values()) {
      const { template, mode } = pickTemplate(-1, b.lane);
      const mesh = buildMeshFromBuffers(
        template.geometry,
        new Float32Array(b.pos),
        new Uint16Array(b.size),
        new Uint8Array(b.meta),
        b.count,
        b.bounds,
        -1,
        15,
        mode,
      );
      const box: Box = [b.bounds.min.x, b.bounds.min.z, b.bounds.max.x, b.bounds.max.z];
      applyShadowLayer(mesh, box);
      extraMeshes.push({ mesh, box });
      extraCount += b.count;
      group.add(freezeStaticObject(mesh));
    }
  }

  const populateCell = (x: number, z: number, seed: number, rotIdx: number, lv: ForestLevel) => {
    const cover = density(x, z);
    if (seed >= cover || seed >= cover * (0.55 + 0.45 * standDensity(x, z)) || excluded(x, z)) return;
    const y = hf.height(x, z);
    const evg = evergreenFn ? evergreenFn(x, z) : null;
    let ny = 1;
    let nz = 0;
    if (evg === null && hasNormal) {
      const sn = hf.normal!(x, z, 10, slopeNormal);
      ny = sn.y;
      nz = sn.z;
    }
    fillTreeProfile(x, z, y, ny, nz, evg, scratchProfile);
    const cedar = scratchProfile.cedar;
    const bamboo = lv.level <= 2 && isBambooTree(x, z);

    let blossom = 0;
    if (!cedar && !bamboo) {
      const share = lv.lod >= 4 ? 0.1 : cherryShare(x, z);
      blossom = lv.level >= 3 ? share : cherryPick(x, z) < share ? 1 : 0;
    }

    let lane = 0;
    if (bamboo) {
      lane = 4;
    } else if (lv.level <= 2 && blossom > 0.5) {
      lane = lv.level <= 1 && weepingPick(x, z) < 0.28 ? 3 : 2;
    } else if (lv.splitSpecies && cedar) {
      lane = 1;
    }

    const baseR = (lane === 1 ? CEDAR_BASE_RADIUS[lv.level] : lane === 4 ? 3.2 : 4.2) * scratchProfile.width;
    let cluster = lv.spread;
    if (lv.lod >= 2) {
      const edge = baseR * cluster;
      if (
        density(x - edge, z) < 0.3 ||
        density(x + edge, z) < 0.3 ||
        density(x, z - edge) < 0.3 ||
        density(x, z + edge) < 0.3
      ) {
        cluster = 1;
      }
    }

    const pt = scratchProfile.tint;
    let tr: number;
    let tg: number;
    let tb: number;
    if (sampleInto(x, z)) {
      tr = pt[0] * 0.8 + Math.min(sampleRgb[0], 0.45) * 0.2;
      tg = pt[1] * 0.8 + Math.min(sampleRgb[1], 0.45) * 0.2;
      tb = pt[2] * 0.8 + Math.min(sampleRgb[2], 0.45) * 0.2;
    } else {
      tr = pt[0] * 0.8 + Math.min(pt[0], 0.45) * 0.2;
      tg = pt[1] * 0.8 + Math.min(pt[1], 0.45) * 0.2;
      tb = pt[2] * 0.8 + Math.min(pt[2], 0.45) * 0.2;
    }

    const { template } = pickTemplate(lv.level, lane);
    const targetRadius = baseR * cluster;
    const baseH = lane === 1 ? 15 : lane === 4 ? 13 : 10.5;
    const targetHeight = baseH * scratchProfile.height * LEVEL_HEIGHT_SCALE[lv.level];

    pushInstance(
      lane,
      x,
      y - (lv.level === 0 ? 0.15 : 0.45),
      z,
      targetRadius,
      targetHeight,
      template.naturalRadius,
      template.naturalHeight,
      tr,
      tg,
      tb,
      blossom,
      rotIdx,
      seed,
      lane === 1 || lane === 4 ? 0 : scratchProfile.deciduous,
    );
  };

  const finalizeScratchChunk = (lv: ForestLevel, cx: number, cz: number, box: Box): ChunkRecord => {
    const meshes: THREE.Mesh[] = [];
    const modes: ShaderMode[] = [];
    let total = 0;
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      const n = scratchCount[lane];
      if (n === 0) continue;
      const { template, mode } = pickTemplate(lv.level, lane);
      const mesh = buildMeshFromBuffers(
        template.geometry,
        scratchPos[lane].slice(0, n * 3),
        scratchSize[lane].slice(0, n * 2),
        scratchMeta[lane].slice(0, n * 8),
        n,
        scratchBounds[lane].clone(),
        lv.level,
        15,
        mode,
      );
      meshes.push(mesh);
      modes.push(mode);
      total += n;
    }
    return {
      key: chunkKey(lv.level, cx, cz),
      level: lv.level,
      cx,
      cz,
      box,
      meshes,
      modes,
      count: total,
      bytes: total > 0 ? total * BYTES_PER_INSTANCE : EMPTY_CHUNK_BYTES,
      dirty: false,
      active: false,
      childMask: 15,
    };
  };

  function buildChunkSync(lv: ForestLevel, cx: number, cz: number, box: Box, bounds: Box): ChunkRecord {
    resetScratch();
    const cellsPerSide = Math.round(lv.chunkSize / lv.step);
    const i0 = cx * cellsPerSide;
    const j0 = cz * cellsPerSide;
    const i1 = i0 + cellsPerSide;
    const j1 = j0 + cellsPerSide;
    const b0 = bounds[0];
    const b1 = bounds[1];
    const b2 = bounds[2];
    const b3 = bounds[3];
    const treeDepth = lv.treeDepth;
    for (let i = i0; i < i1; i++) {
      for (let j = j0; j < j1; j++) {
        let ix = i;
        let iz = j;
        for (let depth = treeDepth; depth > 0; depth--) {
          const child = hashCell(ix, iz, depth) & 3;
          ix = 2 * ix + (child & 1);
          iz = 2 * iz + (child >>> 1);
        }
        const jitter = hashCell(ix, iz, 41);
        const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
        const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
        if (x < b0 || x >= b2 || z < b1 || z >= b3) continue;
        const rotIdx = hashCell(ix, iz, 911) & 3;
        populateCell(x, z, hashCell(ix, iz, 173) / 4294967296, rotIdx, lv);
      }
    }
    return finalizeScratchChunk(lv, cx, cz, box);
  }

  // LRU cache of built chunks (insertion order = least recently used first).
  const cache = new Map<string, ChunkRecord>();
  let cachedBytes = 0;
  let count = extraCount;
  const activeChunks = new Map<string, ChunkRecord>();
  let wantedChunks = new Map<string, WantedChunk>();
  let buildQueue: WantedChunk[] = [];
  let planted: { eye: { x: number; z: number }; bearing: number } | undefined;
  let syncEye: { x: number; z: number } | undefined;
  let syncBearing = 0;

  let streamFadeEnabled = false;
  const clearFadeMaterial = (rec: ChunkRecord) => {
    if (rec.fadeTimer !== undefined) {
      clearTimeout(rec.fadeTimer);
      rec.fadeTimer = undefined;
    }
    if (rec.fadeMats) {
      for (let i = 0; i < rec.fadeMats.length; i++) rec.fadeMats[i].dispose();
      rec.fadeMats = undefined;
    }
  };

  const applyStreamFade = (rec: ChunkRecord) => {
    if (!streamFadeEnabled || rec.meshes.length === 0 || !env.uTime) return;
    clearFadeMaterial(rec);
    const mats: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < rec.meshes.length; i++) {
      const mode = rec.modes[i];
      const baseMat = getColorMaterial(rec.level, rec.childMask, mode);
      const fm = new THREE.ShaderMaterial({
        uniforms: { ...baseMat.uniforms, uFadeStart: { value: env.uTime.value } },
        vertexShader: colorVertSources[mode],
        fragmentShader: colorFragSources[mode],
      });
      const programKey = cacheKeyFor(mode);
      fm.customProgramCacheKey = () => programKey;
      mats.push(fm);
      rec.meshes[i].material = fm;
    }
    rec.fadeMats = mats;
    rec.fadeTimer = setTimeout(() => {
      rec.fadeTimer = undefined;
      if (rec.fadeMats !== mats) return;
      for (let i = 0; i < rec.meshes.length; i++) {
        rec.meshes[i].material = getColorMaterial(rec.level, rec.childMask, rec.modes[i]);
      }
      rec.fadeMats = undefined;
      for (let i = 0; i < mats.length; i++) mats[i].dispose();
    }, 550);
  };

  const disposeRecord = (rec: ChunkRecord) => {
    clearFadeMaterial(rec);
    for (let i = 0; i < rec.meshes.length; i++) {
      rec.meshes[i].geometry.dispose();
    }
  };

  const evictLru = () => {
    if (cachedBytes <= maxCacheBytes) return;
    for (const [key, rec] of cache) {
      if (cachedBytes <= maxCacheBytes) break;
      if (rec.active) continue;
      disposeRecord(rec);
      cachedBytes -= rec.bytes;
      cache.delete(key);
    }
  };

  const setRecordChildMask = (rec: ChunkRecord, mask: number) => {
    if (rec.childMask === mask) return;
    rec.childMask = mask;
    for (let i = 0; i < rec.meshes.length; i++) {
      const mode = rec.modes[i];
      const mat = getColorMaterial(rec.level, mask, mode);
      const dmat = getDepthMaterial(rec.level, mask, mode === 'sakura');
      if (rec.fadeMats && rec.fadeMats[i]) {
        rec.fadeMats[i].uniforms.uChildReady = mat.uniforms.uChildReady;
        rec.meshes[i].material = rec.fadeMats[i];
      } else {
        rec.meshes[i].material = mat;
      }
      rec.meshes[i].userData.depthMaterial = dmat;
    }
  };

  const computeChildMask = (rec: ChunkRecord): number => {
    if (rec.level === 0) return 15;
    let mask = 0;
    const childLevel = rec.level - 1;
    const baseCx = rec.cx * 2;
    const baseCz = rec.cz * 2;
    for (let qz = 0; qz < 2; qz++) {
      for (let qx = 0; qx < 2; qx++) {
        const cKey = chunkKey(childLevel, baseCx + qx, baseCz + qz);
        if (cache.has(cKey) || !wantedChunks.has(cKey)) {
          mask |= 1 << (qz * 2 + qx);
        }
      }
    }
    return mask;
  };

  const removeActiveRecord = (rec: ChunkRecord) => {
    if (!rec.active) return;
    rec.active = false;
    for (let i = 0; i < rec.meshes.length; i++) group.remove(rec.meshes[i]);
    count -= rec.count;
    activeChunks.delete(rec.key);
  };

  const addActiveRecord = (rec: ChunkRecord): boolean => {
    let shadowTouched = false;
    if (!rec.active) {
      rec.active = true;
      for (let i = 0; i < rec.meshes.length; i++) {
        if (applyShadowLayer(rec.meshes[i], rec.box)) shadowTouched = true;
        group.add(freezeStaticObject(rec.meshes[i]));
      }
      count += rec.count;
      activeChunks.set(rec.key, rec);
    }
    cache.delete(rec.key);
    cache.set(rec.key, rec);
    return shadowTouched;
  };

  const syncActive = (eye: { x: number; z: number }, bearing: number) => {
    uForestEye.value.set(eye.x, eye.z);
    syncEye = { x: eye.x, z: eye.z };
    syncBearing = bearing;
    const bounds = hf.bounds;
    const fwdX = Math.sin(bearing * RAD);
    const fwdZ = -Math.cos(bearing * RAD);
    const nextWanted = new Map<string, WantedChunk>();

    for (let l = 0; l < levels.length; l++) {
      const lv = levels[l];
      const S = lv.chunkSize;
      const rOutMax = lv.outer * 1.1;
      const rInMin = lv.inner * 0.9;
      const minX = Math.max(eye.x - rOutMax, bounds[0]);
      const maxX = Math.min(eye.x + rOutMax, bounds[2]);
      const minZ = Math.max(eye.z - rOutMax, bounds[1]);
      const maxZ = Math.min(eye.z + rOutMax, bounds[3]);
      if (minX >= maxX || minZ >= maxZ) continue;
      const cx0 = Math.floor(minX / S);
      const cx1 = Math.floor((maxX - 1e-6) / S);
      const cz0 = Math.floor(minZ / S);
      const cz1 = Math.floor((maxZ - 1e-6) / S);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cz = cz0; cz <= cz1; cz++) {
          const box = chunkBounds(S, cx, cz);
          const dNear = boxDistNear(eye.x, eye.z, box);
          if (dNear >= rOutMax) continue;
          const dFar = boxDistFar(eye.x, eye.z, box);
          if (dFar < rInMin) continue;
          const mx = (box[0] + box[2]) * 0.5 - eye.x;
          const mz = (box[1] + box[3]) * 0.5 - eye.z;
          const dCenter = Math.hypot(mx, mz);
          const fwdDot = mx * fwdX + mz * fwdZ;
          const cosA = dCenter > 1 ? fwdDot / dCenter : 1;
          const rHalf = S * 0.7071;
          const inView = dCenter <= rHalf || fwdDot + rHalf >= dCenter * 0.67;
          let priority: number;
          if (inView && l <= 1) {
            priority = dNear * (1.2 - 0.8 * Math.max(0, cosA));
          } else if (inView) {
            priority = 2000 + dNear * (1.15 - 0.55 * Math.max(0, cosA));
          } else {
            priority = 100000 + dNear * (1.5 - 0.5 * cosA);
          }
          const key = chunkKey(l, cx, cz);
          nextWanted.set(key, { key, level: l, cx, cz, box, priority });
        }
      }
    }

    wantedChunks = nextWanted;
    const nextActive = new Map<string, ChunkRecord>();
    const missing: WantedChunk[] = [];

    for (const w of nextWanted.values()) {
      const rec = cache.get(w.key);
      if (rec) {
        nextActive.set(w.key, rec);
        if (rec.dirty) {
          missing.push({ ...w, priority: w.priority + 500 });
        }
      } else {
        missing.push(w);
        if (w.level + 1 < levels.length) {
          const pLevel = w.level + 1;
          const pKey = chunkKey(pLevel, Math.floor(w.cx / 2), Math.floor(w.cz / 2));
          const parent = cache.get(pKey);
          if (parent && boxDistFar(eye.x, eye.z, parent.box) >= levels[pLevel].fallbackInner * 0.9) {
            nextActive.set(pKey, parent);
          }
        }
      }
    }

    for (const rec of [...activeChunks.values()]) {
      if (!nextActive.has(rec.key)) removeActiveRecord(rec);
    }
    let shadowTouched = false;
    for (const rec of nextActive.values()) {
      setRecordChildMask(rec, computeChildMask(rec));
      if (addActiveRecord(rec)) shadowTouched = true;
    }
    evictLru();

    missing.sort((a, b) => a.priority - b.priority);
    buildQueue = missing;
    if (shadowTouched) {
      pendingShadowNotify = true;
      flushShadowCommit(false);
    }
  };

  let lastShadowNotify = 0;
  let pendingShadowNotify = false;
  const flushShadowCommit = (force: boolean) => {
    if (!pendingShadowNotify) return;
    const now = performance.now();
    if (!force && now - lastShadowNotify < 1200) return;
    pendingShadowNotify = false;
    lastShadowNotify = now;
    onCommit?.(true);
  };

  const commitChunk = (rec: ChunkRecord) => {
    const prev = cache.get(rec.key);
    if (prev) {
      if (prev.active) removeActiveRecord(prev);
      disposeRecord(prev);
      cachedBytes -= prev.bytes;
      cache.delete(rec.key);
    }
    cache.set(rec.key, rec);
    cachedBytes += rec.bytes;

    let shadowTouched = false;
    if (wantedChunks.has(rec.key)) {
      setRecordChildMask(rec, computeChildMask(rec));
      if (!prev) applyStreamFade(rec);
      shadowTouched = addActiveRecord(rec);
    }
    if (rec.level + 1 < levels.length) {
      const pKey = chunkKey(rec.level + 1, Math.floor(rec.cx / 2), Math.floor(rec.cz / 2));
      const parent = activeChunks.get(pKey);
      if (parent) {
        const nextMask = computeChildMask(parent);
        setRecordChildMask(parent, nextMask);
        if (nextMask === 15 && !wantedChunks.has(pKey)) {
          removeActiveRecord(parent);
        }
      }
    }
    evictLru();
    if (shadowTouched) {
      pendingShadowNotify = true;
      flushShadowCommit(false);
    }
  };

  let pumpRunId = 0;
  let pumpPromise: Promise<void> | null = null;
  let buildingChunk: WantedChunk | null = null;
  let buildingInvalidated = false;
  const initialWaiters: { maxPriority: number; resolve: () => void }[] = [];

  const checkInitialWaiters = () => {
    for (let i = initialWaiters.length - 1; i >= 0; i--) {
      const waiter = initialWaiters[i];
      const stillPending =
        (buildingChunk !== null && buildingChunk.priority < waiter.maxPriority) ||
        buildQueue.some((w) => w.priority < waiter.maxPriority);
      if (!stillPending) {
        initialWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  const resolveAllInitialWaiters = () => {
    while (initialWaiters.length > 0) initialWaiters.pop()!.resolve();
  };

  const ensurePump = (): Promise<void> => {
    if (pumpPromise) return pumpPromise;
    if (buildQueue.length === 0) return Promise.resolve();
    const runId = ++pumpRunId;
    let finished = false;
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        await yieldFrameWork(0, undefined, true);
        let sliceStart = performance.now();
        let hadNear = buildQueue.some((w) => w.level <= 1 && w.priority < 2000);
        while (runId === pumpRunId && buildQueue.length > 0) {
          const item = buildQueue.shift()!;
          const existing = cache.get(item.key);
          if (existing && !existing.dirty) continue;
          if (!wantedChunks.has(item.key)) continue;

          buildingChunk = item;
          buildingInvalidated = false;
          const lv = levels[item.level];
          const bounds = hf.bounds;
          const cellsPerSide = Math.round(lv.chunkSize / lv.step);
          const i0 = item.cx * cellsPerSide;
          const j0 = item.cz * cellsPerSide;
          const i1 = i0 + cellsPerSide;
          const j1 = j0 + cellsPerSide;
          const b0 = bounds[0];
          const b1 = bounds[1];
          const b2 = bounds[2];
          const b3 = bounds[3];
          const treeDepth = lv.treeDepth;
          const highPriority = item.priority < 100000;

          resetScratch();
          let scanned = 0;
          let aborted = false;

          outer: for (let i = i0; i < i1; i++) {
            for (let j = j0; j < j1; j++) {
              if (++scanned % 64 === 0) {
                const elapsed = performance.now() - sliceStart;
                if (!hasFrameBudget(elapsed)) {
                  await yieldFrameWork(elapsed, undefined, highPriority);
                  sliceStart = performance.now();
                  if (runId !== pumpRunId || !wantedChunks.has(item.key) || buildingInvalidated) {
                    aborted = true;
                    break outer;
                  }
                }
              }
              let ix = i;
              let iz = j;
              for (let depth = treeDepth; depth > 0; depth--) {
                const child = hashCell(ix, iz, depth) & 3;
                ix = 2 * ix + (child & 1);
                iz = 2 * iz + (child >>> 1);
              }
              const jitter = hashCell(ix, iz, 41);
              const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
              const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
              if (x < b0 || x >= b2 || z < b1 || z >= b3) continue;
              const rotIdx = hashCell(ix, iz, 911) & 3;
              populateCell(x, z, hashCell(ix, iz, 173) / 4294967296, rotIdx, lv);
            }
          }

          const wasInvalidated = buildingInvalidated;
          buildingChunk = null;
          buildingInvalidated = false;

          if (runId !== pumpRunId) return;
          if (aborted) {
            if (wasInvalidated && wantedChunks.has(item.key)) {
              buildQueue.unshift(item);
            }
            continue;
          }
          const rec = finalizeScratchChunk(lv, item.cx, item.cz, item.box);
          commitChunk(rec);
          checkInitialWaiters();
          if (hadNear && !buildQueue.some((w) => w.level <= 1 && w.priority < 2000)) {
            hadNear = false;
            flushShadowCommit(true);
          }

          const elapsed = performance.now() - sliceStart;
          if (!hasFrameBudget(elapsed) && buildQueue.length > 0) {
            await yieldFrameWork(elapsed, undefined, buildQueue[0].priority < 100000);
            sliceStart = performance.now();
          }
        }
        flushShadowCommit(true);
      } finally {
        finished = true;
        buildingChunk = null;
        buildingInvalidated = false;
        resolveAllInitialWaiters();
        if (pumpPromise === work) pumpPromise = null;
      }
    })();
    if (!finished) pumpPromise = work;
    return work;
  };

  function plant(eye: { x: number; z: number }, bearing: number) {
    pumpRunId++;
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const bounds = hf.bounds;
    while (buildQueue.length > 0) {
      const item = buildQueue.shift()!;
      const existing = cache.get(item.key);
      if (existing && !existing.dirty) continue;
      const rec = buildChunkSync(levels[item.level], item.cx, item.cz, item.box, bounds);
      commitChunk(rec);
    }
  }

  function plantAsync(eye: { x: number; z: number }, bearing: number): Promise<void> {
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    return ensurePump();
  }

  function plantInitialAsync(eye: { x: number; z: number }, bearing: number, maxPriority = 4500): Promise<void> {
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const hasPendingNear =
      (buildingChunk !== null && buildingChunk.priority < maxPriority) ||
      buildQueue.some((w) => w.priority < maxPriority);
    const work = ensurePump();
    if (!hasPendingNear) return Promise.resolve();
    return new Promise<void>((resolve) => {
      initialWaiters.push({ maxPriority, resolve });
      void work.then(() => checkInitialWaiters());
    });
  }

  const cancelPlant = () => {
    pumpRunId++;
    pumpPromise = null;
    buildQueue = [];
    resolveAllInitialWaiters();
  };

  const enableStreamFade = () => {
    streamFadeEnabled = true;
  };

  const addPhotoSampler = (
    photoOrSource: HTMLImageElement | ImageBitmap | ForestPhotoSource,
    box?: Box,
    uv?: Box,
  ) => {
    if (box) {
      samplers.push(makePhotoSampler({ photo: photoOrSource as HTMLImageElement | ImageBitmap, box, uv }));
    } else {
      samplers.push(makePhotoSampler(photoOrSource as ForestPhotoSource));
    }
  };

  const updateCoverage = (
    nextCoverage: (x: number, z: number) => number,
    nextEvergreenAt?: (x: number, z: number) => number | null,
    nextPhotoFallback?: boolean,
    untouchedBox?: Box,
  ): Promise<void> => {
    coverageFn = nextCoverage;
    if (nextEvergreenAt !== undefined) evergreenFn = nextEvergreenAt;
    if (nextPhotoFallback !== undefined) photoFallbackFlag = nextPhotoFallback;
    const isInsideUntouched = (b: Box) =>
      untouchedBox !== undefined &&
      b[0] >= untouchedBox[0] &&
      b[1] >= untouchedBox[1] &&
      b[2] <= untouchedBox[2] &&
      b[3] <= untouchedBox[3];
    for (const [key, rec] of [...cache]) {
      if (isInsideUntouched(rec.box)) continue;
      if (rec.active) {
        rec.dirty = true;
      } else {
        disposeRecord(rec);
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && !isInsideUntouched(buildingChunk.box)) {
      buildingInvalidated = true;
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  };

  function follow(eye: { x: number; z: number }, bearing: number): Promise<void> | undefined {
    uForestEye.value.set(eye.x, eye.z);
    const stepDist = quality > 0.75 ? 24 : 32;
    const moved = !syncEye || Math.hypot(eye.x - syncEye.x, eye.z - syncEye.z) >= stepDist;
    const deltaBearing = Math.abs((((bearing - syncBearing) % 360) + 540) % 360 - 180);
    const turned = buildQueue.length > 0 && deltaBearing >= 25;
    if (!moved && !turned) return undefined;
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    return buildQueue.length > 0 ? ensurePump() : undefined;
  }

  function refreshExclusions(region?: Box | Box[]): Promise<void> {
    const boxes = !region ? null : Array.isArray(region[0]) ? (region as Box[]) : [region as Box];
    const touches = (chunkBox: Box, level: number): boolean => {
      if (!boxes) return true;
      const pad = level >= 3 ? 64 : 16;
      for (let i = 0; i < boxes.length; i++) {
        if (boxesOverlap(chunkBox, boxes[i], pad)) return true;
      }
      return false;
    };

    for (const [key, rec] of [...cache]) {
      if (!touches(rec.box, rec.level)) continue;
      if (rec.active) {
        rec.dirty = true;
      } else {
        disposeRecord(rec);
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && touches(buildingChunk.box, buildingChunk.level)) {
      buildingInvalidated = true;
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  }

  function setShadowRegion(box: THREE.Box3) {
    shadowBox = [box.min.x, box.min.z, box.max.x, box.max.z];
    for (const rec of activeChunks.values()) {
      for (let i = 0; i < rec.meshes.length; i++) {
        applyShadowLayer(rec.meshes[i], rec.box);
      }
    }
    for (let i = 0; i < extraMeshes.length; i++) {
      applyShadowLayer(extraMeshes[i].mesh, extraMeshes[i].box);
    }
  }

  function dispose() {
    cancelPlant();
    for (const rec of cache.values()) {
      if (rec.active) {
        for (let i = 0; i < rec.meshes.length; i++) group.remove(rec.meshes[i]);
      }
      disposeRecord(rec);
    }
    cache.clear();
    activeChunks.clear();
    cachedBytes = 0;
    for (let i = 0; i < extraMeshes.length; i++) {
      group.remove(extraMeshes[i].mesh);
      extraMeshes[i].mesh.geometry.dispose();
    }
    extraMeshes.length = 0;
    count = 0;
    for (const tpl of Object.values(templates)) tpl.geometry.dispose();
    for (const m of colorMaterials.values()) m.dispose();
    for (const m of depthMaterials.values()) m.dispose();
    colorMaterials.clear();
    depthMaterials.clear();
  }

  return {
    group,
    plant,
    plantAsync,
    plantInitialAsync,
    enableStreamFade,
    addPhotoSampler,
    updateCoverage,
    follow,
    cancelPlant,
    contains,
    refreshExclusions,
    setShadowRegion,
    setCacheLimit(bytes: number) {
      maxCacheBytes = Math.max(2 * 1024 * 1024, Math.round(bytes));
      evictLru();
    },
    dispose,
    get count() { return count; },
    get cachedBytes() { return cachedBytes; },
    get cachedChunks() { return cache.size; },
    get pendingChunks() { return buildQueue.length + (buildingChunk ? 1 : 0); },
  };
}
