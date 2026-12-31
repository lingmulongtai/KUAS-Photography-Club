import * as THREE from 'three';
import { freezeStaticObject } from '../static-scene.ts';
import { releaseGeometryOnUpload } from '../geometry-memory.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import type { Box } from '../geo.ts';
import type { ForestBiome } from '../forest-biome.ts';
import type { BuildingMaskCsr } from '../vegetation-mask.ts';
import { rng } from '../util.ts';
import {
  chunkBounds,
  forestFineStep,
  forestLevels,
  forestLevelsForTier,
  woodland,
  seasonalWoodland,
  type ForestLevel,
} from '../forest-layout.ts';
import { fillTreeProfile, standDensity, type TreeProfile } from '../tree-profile.ts';
import { SHADOW_LAYER } from '../shadow.ts';
import { cherryPick, cherryShare } from '../cherry-groves.ts';
import { hasFrameBudget, isLiveScene, yieldFrameWork } from '../task-yield.ts';
import {
  DEFAULT_VOXEL_AO_CURVE,
  DenseVoxelGrid,
  VoxelPalette,
  voxelCornerOcclusion,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VOXEL_SHADE_GLSL, VoxelLightRig } from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';
import {
  BYTES_PER_INSTANCE,
  CEDAR_BASE_RADIUS,
  INV_SCALE_XZ,
  INV_SCALE_Y,
  LANE_COUNT,
  LEVEL_HEIGHT_SCALE,
  SCALE_XZ_MAX,
  SCALE_Y_MAX,
  bambooShare,
  clampU16,
  clampU8,
  createVoxelForestWorker,
  hashCell,
  isBambooTree,
  weepingPick,
  type HeightfieldSnapshot,
  type VoxelForestWorkerClient,
  type VoxelForestWorkerInputs,
  type WorkerChunkResult,
  type WorkerLandmarkSite,
  type WorkerPhotoPixels,
  type WorkerRoadsAndWater,
  type WorkerTemplateMetric,
  type WorkerWoodlandGrid,
} from './voxel-forest-worker.ts';
import {
  createImpostorColorMaterial,
  createImpostorDepthMaterial,
  createVoxelTreeImpostorAtlas,
  type ImpostorSpecies,
  type VoxelTreeImpostorAtlas,
} from './voxel-tree-impostor.ts';

export { bambooShare, isBambooTree };
export type {
  HeightfieldSnapshot,
  VoxelForestWorkerInputs,
  WorkerLandmarkSite,
  WorkerPhotoPixels,
  WorkerRoadsAndWater,
  WorkerWoodlandGrid,
};

const RAD = Math.PI / 180;
const EMPTY_CHUNK_BYTES = 64;
const SHADOW_MARGIN = 180;
const CHUNK_META_SLOTS = 512; // Persistent RGBA32F DataTexture: .x = childMask, .y = fadeStart, .z/.w = reserved
const MAX_WORKER_IN_FLIGHT = 3;
const VIEW_CONE_MOVE_DIST = 64;
const VIEW_CONE_FAR_MOVE_DIST = 192;
const VIEW_CONE_TURN_COS = Math.cos(18 * RAD);
const VIEW_CONE_PAD_RAD = 22 * RAD;
const VIEW_CONE_STALE_SLACK = 0.10;
const VIEW_CONE_FAR_STALE_SLACK = 0.20;
const HYSTERESIS_RETENTION_PAD_M = 64;
const BUCKET_SHRINK_MIN_CAP = 512;
const BUCKET_SHRINK_RATIO = 0.30;
const BUCKET_SHRINK_HOLD_MS = 10_000;
const BUCKET_SHRINK_SWEEP_MS = 2_000;
const EXTRA_NEAR_OUTER_DESKTOP = 180;
const EXTRA_NEAR_OUTER_MOBILE = 90;
const EXTRA_REPACK_MOVE_DIST = 32;
const FAST_FLIGHT_SPEED_MPS = 95;
const FAST_FLIGHT_AGL_M = 240;
const HIGH_AGL_SKIP_NEAR_ENTER_M = 350;
const HIGH_AGL_SKIP_NEAR_EXIT_M = 320;
const FAST_FLIGHT_STEP_DIST = 200;
const FAST_FLIGHT_VIEW_CONE_MOVE_DIST = 250;
const FAST_FLIGHT_VIEW_CONE_FAR_MOVE_DIST = 600;
const FAST_FLIGHT_EXTRA_REPACK_MOVE_DIST = 180;
const FLUSH_BUDGET_MS = 2.5;
const FLUSH_MAX_BUCKETS = 2;
const SAME_FRAME_WINDOW_MS = 8;
// Aligned with adaptive-quality.ts `forestCacheBytes` so initial setup and dynamic tier changes match.
const TIER_CACHE_BYTES = [
  6_000_000,  // Tier 0 (Lowest)
  10_000_000, // Tier 1 (Low)
  16_000_000, // Tier 2 (Medium)
  24_000_000, // Tier 3 (High)
  36_000_000, // Tier 4 (Ultra)
] as const;

const STATIC_GEO_ATTRS = [
  'position',
  'normal',
  'uv',
  'aColor',
  'aVoxel',
  'aPart',
  'aCell',
  'aLocalY',
] as const;

export interface ForestFlightHint {
  /** Current ground/air speed in m/s (fast flight activates above 95 m/s). */
  speed?: number;
  /** Current height above ground in metres (fast flight activates above 240 m; L0–L1 3D skip above 350 m). */
  agl?: number;
  /** Explicit fast-flight override. */
  fastFlight?: boolean;
}

export interface CreateVoxelForestOptions {
  /** Optional WebGLRenderer to bake 8x8 upper-hemisphere octahedral impostors for L2–L6 (and L1 shadows). */
  renderer?: THREE.WebGLRenderer;
  /** Defer impostor atlas GPU baking to cooperative `bakeAsync()` slices during `plantInitialAsync`. */
  deferImpostorBake?: boolean;
  /**
   * Opt-in post-ready impostor deferral: `plantInitialAsync` only plants foreground `l <= 1` 3D chunks
   * and skips baking impostors until the caller invokes `bakeImpostorsAsync()` after `hero:ready`.
   * Also keeps impostor meshes detached from `group` until baked so opening `prepare(scene)` skips their shaders.
   */
  deferImpostorBakeAfterReady?: boolean;
  /** Use compact 256×256×4 impostor atlas (4x VRAM savings) for mobile Tier 0–1. */
  lite?: boolean;
  /** Mobile-safe coarse mode: uses 12 m fine step, tighter mobile ring radii, and disables 3D tree shadows. */
  coarse?: boolean;
  /** Explicit square impostor atlas resolution in pixels (default `lite ? 256 : 512`). */
  atlasSize?: number;
  /** Optional serializable snapshots to offload chunk scanning & 24B packing to `voxel-forest.worker.ts`. */
  workerInputs?: VoxelForestWorkerInputs;
}

export interface PrewarmVoxelTreeTemplatesOptions {
  /** Only prewarm the 9 L0–L1 near/mid templates needed when octahedral impostors render L2–L6. */
  nearOnly?: boolean;
  /** Optional cooperative slice yield callback. */
  yieldSlice?: () => Promise<void>;
}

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

function boxContainedIn(inner: Box, outer: Box): boolean {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

function rgbMatches(r: number, g: number, b: number, target: LinearRGB): boolean {
  return (
    Math.abs(r - target[0]) < 1e-3 &&
    Math.abs(g - target[1]) < 1e-3 &&
    Math.abs(b - target[2]) < 1e-3
  );
}

/**
 * Greedy orthogonal mesher tailored for instanced voxel trees:
 * merges maximal coplanar same-material rectangles (optionally isolating deep 3-neighbor AO pockets
 * on close hero trees) while baking continuous, exact 4-neighbor corner AO in `[0.38, 1.0]`,
 * strict cardinal unit normals, outward CCW winding, and anisotropy-free quad diagonals.
 */
function meshTreeVoxelGrid(
  grid: DenseVoxelGrid,
  palette: VoxelPalette,
  voxelSize: number,
  origin: readonly [number, number, number],
  splitDeepCrevice: boolean,
  bridgeCrownTops: boolean,
): RawVoxelMesh {
  const entries = palette.entries;
  const dims = [grid.nx, grid.ny, grid.nz] as const;
  const occ = (x: number, y: number, z: number): boolean => grid.get(x, y, z) !== 0;

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const voxels: number[] = [];
  const indices: number[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let quadCount = 0;

  const p = [0, 0, 0];
  const q = [0, 0, 0];

  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3;
    const v = (d + 2) % 3;
    const dimD = dims[d];
    const dimU = dims[u];
    const dimV = dims[v];
    const mask = new Int32Array(dimU * dimV);

    for (const dir of [1, -1] as const) {
      const normalX = d === 0 ? dir : 0;
      const normalY = d === 1 ? dir : 0;
      const normalZ = d === 2 ? dir : 0;

      for (let slice = 0; slice < dimD; slice++) {
        if (d === 1 && dir === -1 && slice === 0) continue;

        mask.fill(0);
        let anyVisible = false;
        const ns = slice + dir;

        for (let j = 0; j < dimV; j++) {
          const rowOff = j * dimU;
          for (let i = 0; i < dimU; i++) {
            p[d] = slice;
            p[u] = i;
            p[v] = j;
            const matId = grid.get(p[0], p[1], p[2]);
            if (matId === 0) continue;

            q[d] = ns;
            q[u] = i;
            q[v] = j;
            const adjacent = grid.get(q[0], q[1], q[2]);
            // A mid crown narrows at each palette change. Span the inset with one
            // top quad instead of four strips. Its covered centre stays inside
            // the next tier. Keep the trunk joint and all hero faces unchanged.
            if (adjacent !== 0 && !(bridgeCrownTops && d === 1 && dir === 1 &&
              adjacent !== matId && matId !== 1)) continue;

            let creviceBit = 0;
            if (splitDeepCrevice) {
              const sa = (du: number, dv: number): boolean => {
                q[d] = ns;
                q[u] = i + du;
                q[v] = j + dv;
                return occ(q[0], q[1], q[2]);
              };
              const sNegU = sa(-1, 0);
              const sPosU = sa(1, 0);
              const sNegV = sa(0, -1);
              const sPosV = sa(0, 1);
              const mx = Math.max(
                voxelCornerOcclusion(sNegU, sNegV, sa(-1, -1)),
                voxelCornerOcclusion(sPosU, sNegV, sa(1, -1)),
                voxelCornerOcclusion(sPosU, sPosV, sa(1, 1)),
                voxelCornerOcclusion(sNegU, sPosV, sa(-1, 1)),
              );
              if (mx >= 3) creviceBit = 1;
            }
            mask[rowOff + i] = (matId << 1) | creviceBit;
            anyVisible = true;
          }
        }

        if (!anyVisible) continue;

        const planeCoord = slice + (dir === 1 ? 1 : 0);
        const air = (uu: number, vv: number): boolean => {
          q[d] = ns;
          q[u] = uu;
          q[v] = vv;
          return occ(q[0], q[1], q[2]);
        };

        for (let j = 0; j < dimV; j++) {
          for (let i = 0; i < dimU; ) {
            const key = mask[j * dimU + i];
            if (key === 0) {
              i++;
              continue;
            }
            let w = 1;
            let h = 1;
            while (i + w < dimU && mask[j * dimU + i + w] === key) w++;
            outer: while (j + h < dimV) {
              const row = (j + h) * dimU + i;
              for (let k = 0; k < w; k++) {
                if (mask[row + k] !== key) break outer;
              }
              h++;
            }

            for (let dy = 0; dy < h; dy++) {
              const row = (j + dy) * dimU + i;
              for (let dx = 0; dx < w; dx++) mask[row + dx] = 0;
            }

            const matId = key >>> 1;
            const mat = entries[matId] ?? entries[0];
            const ao00 = DEFAULT_VOXEL_AO_CURVE[
              voxelCornerOcclusion(air(i - 1, j), air(i, j - 1), air(i - 1, j - 1))
            ];
            const ao10 = DEFAULT_VOXEL_AO_CURVE[
              voxelCornerOcclusion(air(i + w, j), air(i + w - 1, j - 1), air(i + w, j - 1))
            ];
            const ao11 = DEFAULT_VOXEL_AO_CURVE[
              voxelCornerOcclusion(air(i + w, j + h - 1), air(i + w - 1, j + h), air(i + w, j + h))
            ];
            const ao01 = DEFAULT_VOXEL_AO_CURVE[
              voxelCornerOcclusion(air(i - 1, j + h - 1), air(i, j + h), air(i - 1, j + h))
            ];

            const emitMag = mat.emit ?? 0;
            const signedEmit = emitMag > 0 ? (mat.alwaysLit ? -emitMag : emitMag) : 0;

            const baseVertex = positions.length / 3;
            const corners: readonly [number, number, number][] = [
              [i, j, ao00],
              [i + w, j, ao10],
              [i + w, j + h, ao11],
              [i, j + h, ao01],
            ];
            for (let c = 0; c < 4; c++) {
              const [cu, cv, cao] = corners[c];
              p[d] = planeCoord;
              p[u] = cu;
              p[v] = cv;
              const wx = origin[0] + p[0] * voxelSize;
              const wy = origin[1] + p[1] * voxelSize;
              const wz = origin[2] + p[2] * voxelSize;
              positions.push(wx, wy, wz);
              normals.push(normalX, normalY, normalZ);
              colors.push(mat.rgb[0], mat.rgb[1], mat.rgb[2]);
              voxels.push(cu, cv, cao, signedEmit);
              if (wx < minX) minX = wx;
              if (wy < minY) minY = wy;
              if (wz < minZ) minZ = wz;
              if (wx > maxX) maxX = wx;
              if (wy > maxY) maxY = wy;
              if (wz > maxZ) maxZ = wz;
            }

            const flipDiag = ao00 + ao11 < ao10 + ao01;
            if (dir === 1) {
              if (!flipDiag) {
                indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex, baseVertex + 2, baseVertex + 3);
              } else {
                indices.push(baseVertex + 1, baseVertex + 2, baseVertex + 3, baseVertex + 1, baseVertex + 3, baseVertex);
              }
            } else {
              if (!flipDiag) {
                indices.push(baseVertex, baseVertex + 2, baseVertex + 1, baseVertex, baseVertex + 3, baseVertex + 2);
              } else {
                indices.push(baseVertex + 1, baseVertex + 3, baseVertex + 2, baseVertex + 1, baseVertex, baseVertex + 3);
              }
            }
            quadCount++;
            i += w;
          }
        }
      }
    }
  }

  if (quadCount === 0) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    voxels: new Float32Array(voxels),
    indices: new Uint32Array(indices),
    voxelCount: grid.countOccupied(),
    quadCount,
    triangleCount: quadCount * 2,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

interface CachedVoxelTreeTemplateData {
  name: VoxelTreeTemplateName;
  species: VoxelTreeSpecies;
  lod: number;
  voxelSize: number;
  origin: readonly [number, number, number];
  grid: DenseVoxelGrid;
  palette: VoxelPalette;
  raw: RawVoxelMesh;
  parts: Float32Array;
  cells: Float32Array;
  localY: Float32Array;
  indices: Uint16Array | Uint32Array;
  boundingBox: THREE.Box3;
  boundingSphere: THREE.Sphere;
  naturalRadius: number;
  naturalHeight: number;
}

const cachedTemplateData: Partial<Record<VoxelTreeTemplateName, CachedVoxelTreeTemplateData>> = {};

function materializeTemplate(cached: CachedVoxelTreeTemplateData): VoxelTreeTemplate {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(cached.raw.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(cached.raw.normals, 3));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(cached.raw.colors, 3));
  geometry.setAttribute('aVoxel', new THREE.BufferAttribute(cached.raw.voxels, 4));
  geometry.setAttribute('aPart', new THREE.BufferAttribute(cached.parts, 1));
  geometry.setAttribute('aCell', new THREE.BufferAttribute(cached.cells, 3));
  geometry.setAttribute('aLocalY', new THREE.BufferAttribute(cached.localY, 1));
  geometry.setIndex(new THREE.BufferAttribute(cached.indices, 1));
  geometry.boundingBox = cached.boundingBox.clone();
  geometry.boundingSphere = cached.boundingSphere.clone();

  return {
    name: cached.name,
    species: cached.species,
    lod: cached.lod,
    voxelSize: cached.voxelSize,
    origin: cached.origin,
    grid: cached.grid,
    palette: cached.palette,
    raw: cached.raw,
    geometry,
    naturalRadius: cached.naturalRadius,
    naturalHeight: cached.naturalHeight,
  };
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
): CachedVoxelTreeTemplateData {
  const raw = meshTreeVoxelGrid(grid, palette, voxelSize, origin, false, lod === 1);

  // Add per-vertex part tag (0 = foliage, 1 = bark, 2 = fallen sakura petal),
  // continuous local voxel cell coordinates, and normalized above-ground canopy height [0..1].
  const vertCount = raw.positions.length / 3;
  const parts = new Float32Array(vertCount);
  const cells = new Float32Array(vertCount * 3);
  const localY = new Float32Array(vertCount);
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

  const spanX = Number.isFinite(crownMinX) ? crownMaxX - crownMinX : raw.bounds.max[0] - raw.bounds.min[0];
  const spanZ = Number.isFinite(crownMinZ) ? crownMaxZ - crownMinZ : raw.bounds.max[2] - raw.bounds.min[2];
  const naturalRadius = Math.max(0.5, Math.max(spanX, spanZ) * 0.5);
  const naturalHeight = Math.max(0.5, maxY > 0 ? maxY : raw.bounds.max[1] - raw.bounds.min[1]);
  const invNatH = 1 / naturalHeight;
  for (let i = 0; i < vertCount; i++) {
    const py = raw.positions[i * 3 + 1];
    localY[i] = py <= 0 ? 0 : py >= naturalHeight ? 1 : py * invNatH;
  }

  const indices = vertCount <= 65535 ? new Uint16Array(raw.indices) : raw.indices;
  const boundingBox = new THREE.Box3(
    new THREE.Vector3(raw.bounds.min[0], raw.bounds.min[1], raw.bounds.min[2]),
    new THREE.Vector3(raw.bounds.max[0], raw.bounds.max[1], raw.bounds.max[2]),
  );
  const boundingSphere = new THREE.Sphere();
  boundingBox.getBoundingSphere(boundingSphere);

  return {
    name,
    species,
    lod,
    voxelSize,
    origin,
    grid,
    palette,
    raw,
    parts,
    cells,
    localY,
    indices,
    boundingBox,
    boundingSphere,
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
function buildSakuraNear(): CachedVoxelTreeTemplateData {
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
function buildSakuraWeepingNear(): CachedVoxelTreeTemplateData {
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
function buildBroadleafNear(): CachedVoxelTreeTemplateData {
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
function buildCedarNear(): CachedVoxelTreeTemplateData {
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
function buildBambooNear(): CachedVoxelTreeTemplateData {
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

/** L1 cherry: low, wide blossom tiers with a slightly offset crown. */
function buildSakuraMid(): CachedVoxelTreeTemplateData {
  const voxelSize = 0.66;
  const nx = 10;
  const ny = 13;
  const nz = 10;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.sakuraBark });
  const s1 = palette.add({ rgb: VOXEL_PALETTE.sakura[1] });
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s4 = palette.add({ rgb: VOXEL_PALETTE.sakura[4] });

  grid.fillBox(4, 0, 4, 5, 4, 5, bark);
  grid.fillBox(0, 5, 0, 9, 7, 9, s1);
  grid.fillBox(1, 8, 1, 8, 10, 8, s2);
  grid.fillBox(2, 11, 3, 6, 12, 7, s4);

  return finalizeTemplate(
    'sakuraMid',
    'sakura',
    1,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, 0, -nz * 0.5 * voxelSize],
    [VOXEL_PALETTE.sakuraBark],
    [],
  );
}

/** L1 broadleaf: rounded three-step canopy. */
function buildBroadleafMid(): CachedVoxelTreeTemplateData {
  const voxelSize = 0.72;
  const nx = 9;
  const ny = 12;
  const nz = 9;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodAged });
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Slim centered trunk
  grid.fillBox(4, 0, 4, 4, 4, 4, bark);
  grid.fillBox(0, 5, 0, 8, 7, 8, g0);
  grid.fillBox(1, 8, 1, 7, 9, 7, g1);
  grid.fillBox(3, 10, 2, 6, 11, 5, g2);

  return finalizeTemplate(
    'broadleafMid',
    'broadleaf',
    1,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, 0, -nz * 0.5 * voxelSize],
    [VOXEL_PALETTE.woodAged],
    [],
  );
}

/** L1 Kitayama cedar: long tapered tiers and a narrow spire. */
function buildCedarMid(): CachedVoxelTreeTemplateData {
  const voxelSize = 0.84;
  const nx = 7;
  const ny = 17;
  const nz = 7;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const bark = palette.add({ rgb: VOXEL_PALETTE.woodCedar });
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  // Centered Kitayama Sugi trunk
  grid.fillBox(3, 0, 3, 3, 2, 3, bark);
  grid.fillBox(0, 3, 0, 6, 7, 6, c0);
  grid.fillBox(1, 8, 1, 5, 12, 5, c1);
  grid.fillBox(2, 13, 2, 4, 16, 4, c2);

  return finalizeTemplate(
    'cedarMid',
    'cedar',
    1,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, 0, -nz * 0.5 * voxelSize],
    [VOXEL_PALETTE.woodCedar],
    [],
  );
}

/** L1 bamboo: staggered culms and an airy two-step tuft. */
function buildBambooMid(): CachedVoxelTreeTemplateData {
  const voxelSize = 0.72;
  const nx = 7;
  const ny = 17;
  const nz = 7;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const b0 = palette.add({ rgb: VOXEL_PALETTE.bamboo[0] });
  const b1 = palette.add({ rgb: VOXEL_PALETTE.bamboo[1] });
  const b2 = palette.add({ rgb: VOXEL_PALETTE.bamboo[2] });

  grid.fillBox(1, 0, 2, 1, 9, 2, b0);
  grid.fillBox(5, 0, 4, 5, 9, 4, b0);
  grid.fillBox(0, 10, 1, 6, 13, 5, b1);
  grid.fillBox(1, 14, 2, 4, 16, 4, b2);

  return finalizeTemplate(
    'bambooMid',
    'bamboo',
    1,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, 0, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 2 (680..1480m) Sakura Stand: centered 3-tier twin-dome blossom cluster + dark downward slope footing skirt. */
function buildSakuraStand(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.2;
  const nx = 6;
  const ny = 8;
  const nz = 6;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const s1 = palette.add({ rgb: VOXEL_PALETTE.sakura[1] });
  const s2 = palette.add({ rgb: VOXEL_PALETTE.sakura[2] });
  const s4 = palette.add({ rgb: VOXEL_PALETTE.sakura[4] });

  // Dark lower blossom mass + underground slope footing skirt (y=0..1 buried on flat ground)
  grid.fillBox(0, 0, 0, 5, 3, 5, s1);
  // Tapered mid dome on all 4 sides
  grid.fillBox(1, 4, 1, 4, 5, 4, s2);
  // Twin offset sunlit upper blossom peaks
  grid.fillBox(1, 6, 2, 2, 7, 3, s4);
  grid.fillBox(3, 6, 1, 4, 6, 2, s4);

  return finalizeTemplate(
    'sakuraStand',
    'sakura',
    2,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 2 (680..1480m) Broadleaf Stand: centered 3-tier twin-dome canopy + dark downward slope footing skirt. */
function buildBroadleafStand(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.2;
  const nx = 6;
  const ny = 8;
  const nz = 6;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Wide dark-shaded lower foliage mass + downward slope footing skirt
  grid.fillBox(0, 0, 0, 5, 3, 5, g0);
  // Mid dome tapered inward on all 4 sides
  grid.fillBox(1, 4, 1, 4, 5, 4, g1);
  // Twin asymmetric sunlit crown peaks
  grid.fillBox(1, 6, 1, 2, 7, 2, g2);
  grid.fillBox(3, 6, 3, 4, 6, 4, g2);

  return finalizeTemplate(
    'broadleafStand',
    'broadleaf',
    2,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 2 (680..1480m) Cedar Stand: centered 3-peak stepped conifer ridge grove + dark downward slope footing skirt. */
function buildCedarStand(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.35;
  const nx = 6;
  const ny = 10;
  const nz = 6;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  // Dark conifer base + downward slope footing skirt
  grid.fillBox(0, 0, 0, 5, 3, 5, c0);
  // Tapered mid conifer stand mass on all 4 sides
  grid.fillBox(1, 4, 1, 4, 6, 4, c1);
  // 3 staggered conical stepped voxel peaks at varied heights
  grid.fillBox(1, 7, 1, 1, 9, 1, c2);
  grid.fillBox(4, 7, 3, 4, 8, 3, c2);
  grid.fillBox(2, 7, 4, 2, 7, 4, c2);

  return finalizeTemplate(
    'cedarStand',
    'cedar',
    2,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 2 (680..1480m) Bamboo Stand: 3 staggered culms rooted with downward slope footing + tapered multi-tier canopy. */
function buildBambooStand(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.25;
  const nx = 5;
  const ny = 11;
  const nz = 5;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const b0 = palette.add({ rgb: VOXEL_PALETTE.bamboo[0] });
  const b1 = palette.add({ rgb: VOXEL_PALETTE.bamboo[1] });
  const b2 = palette.add({ rgb: VOXEL_PALETTE.bamboo[2] });

  // 3 staggered slender culms extending below y=0 into slope footing
  grid.fillBox(1, 0, 1, 1, 5, 1, b0);
  grid.fillBox(3, 0, 1, 3, 5, 1, b0);
  grid.fillBox(2, 0, 3, 2, 5, 3, b0);
  // Multi-tier asymmetric bamboo canopy tapered in BOTH X and Z
  grid.fillBox(0, 6, 0, 4, 7, 4, b1);
  grid.fillBox(1, 8, 1, 3, 9, 3, b2);
  grid.fillBox(1, 10, 2, 2, 10, 3, b2);

  return finalizeTemplate(
    'bambooStand',
    'bamboo',
    2,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 3 (1480..3250m) Broadleaf Clump: strictly centered 3-shade 4-side-tapered stepped dome + slope footing skirt. */
function buildBroadleafClump(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.4;
  const nx = 6;
  const ny = 6;
  const nz = 6;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Dark base + slope footing skirt
  grid.fillBox(0, 0, 0, 5, 2, 5, g0);
  // Mid body tapered inward on all 4 sides
  grid.fillBox(1, 3, 1, 4, 4, 4, g1);
  // Smaller offset sunlit top cap (strictly inset on all 4 sides from base)
  grid.fillBox(1, 5, 2, 2, 5, 3, g2);

  return finalizeTemplate(
    'broadleafClump',
    'broadleaf',
    3,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 3 (1480..3250m) Cedar Clump: strictly centered 3-shade 2-peak tapered conifer silhouette + slope footing skirt. */
function buildCedarClump(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.6;
  const nx = 5;
  const ny = 8;
  const nz = 5;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  // Dark base + slope footing skirt
  grid.fillBox(0, 0, 0, 4, 2, 4, c0);
  // Mid conifer tier tapered inward on all 4 sides
  grid.fillBox(1, 3, 1, 3, 4, 3, c1);
  // 2 separated staggered sunlit conifer spires (clear twin-peak silhouette from both X and Z views)
  grid.fillBox(1, 5, 1, 1, 7, 1, c2);
  grid.fillBox(3, 5, 3, 3, 6, 3, c2);

  return finalizeTemplate(
    'cedarClump',
    'cedar',
    3,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 4 (3250..6300m) Broadleaf Far: strictly centered 3-shade 4-side-tapered stepped dome + slope footing skirt. */
function buildBroadleafFar(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.8;
  const nx = 4;
  const ny = 5;
  const nz = 4;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g1 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[1] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Dark lower base + downward slope footing skirt
  grid.fillBox(0, 0, 0, 3, 2, 3, g0);
  // Mid foliage body
  grid.fillBox(0, 3, 0, 3, 3, 3, g1);
  // Centered sunlit upper cap tapered inward on all 4 sides
  grid.fillBox(1, 4, 1, 2, 4, 2, g2);

  return finalizeTemplate(
    'broadleafFar',
    'broadleaf',
    4,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 4 (3250..6300m) Cedar Far: strictly centered 3-shade 2-peak tapered conifer silhouette + slope footing skirt. */
function buildCedarFar(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.8;
  const nx = 5;
  const ny = 7;
  const nz = 5;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const c0 = palette.add({ rgb: VOXEL_PALETTE.cedar[0] });
  const c1 = palette.add({ rgb: VOXEL_PALETTE.cedar[1] });
  const c2 = palette.add({ rgb: VOXEL_PALETTE.cedar[2] });

  // Dark base + downward slope footing skirt
  grid.fillBox(0, 0, 0, 4, 2, 4, c0);
  // Mid tier tapered inward on all 4 sides
  grid.fillBox(1, 3, 1, 3, 4, 3, c1);
  // 2 separated staggered sunlit conifer spires (clear twin-peak silhouette from both X and Z views)
  grid.fillBox(1, 5, 1, 1, 6, 1, c2);
  grid.fillBox(3, 5, 3, 3, 5, 3, c2);

  return finalizeTemplate(
    'cedarFar',
    'cedar',
    4,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

/** Level 5 & Level 6 (6.3km..60km) centered 2-tier 4-side-tapered organic forest mounds + dark slope footing skirts. */
function buildHorizonNear(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.6;
  const nx = 4;
  const ny = 4;
  const nz = 4;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Wide dark-shaded base tier + downward slope footing skirt
  grid.fillBox(0, 0, 0, 3, 2, 3, g0);
  // Smaller centered sunlit upper crown cap tapered inward on all 4 sides
  grid.fillBox(1, 3, 1, 2, 3, 2, g2);

  return finalizeTemplate(
    'horizonNear',
    'broadleaf',
    5,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

function buildHorizonFar(): CachedVoxelTreeTemplateData {
  const voxelSize = 1.9;
  const nx = 4;
  const ny = 4;
  const nz = 4;
  const footing = 2;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const g0 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[0] });
  const g2 = palette.add({ rgb: VOXEL_PALETTE.broadleaf[2] });

  // Wide dark-shaded base tier + downward slope footing skirt
  grid.fillBox(0, 0, 0, 3, 2, 3, g0);
  // Smaller centered sunlit upper crown cap tapered inward on all 4 sides
  grid.fillBox(1, 3, 1, 2, 3, 2, g2);

  return finalizeTemplate(
    'horizonFar',
    'broadleaf',
    5,
    grid,
    palette,
    voxelSize,
    [-nx * 0.5 * voxelSize, -footing * voxelSize, -nz * 0.5 * voxelSize],
    [],
    [],
  );
}

const NEAR_VOXEL_TREE_TEMPLATE_BUILDERS: readonly (readonly [
  VoxelTreeTemplateName,
  () => CachedVoxelTreeTemplateData,
])[] = [
  ['sakuraNear', buildSakuraNear],
  ['sakuraWeepingNear', buildSakuraWeepingNear],
  ['broadleafNear', buildBroadleafNear],
  ['cedarNear', buildCedarNear],
  ['bambooNear', buildBambooNear],
  ['sakuraMid', buildSakuraMid],
  ['broadleafMid', buildBroadleafMid],
  ['cedarMid', buildCedarMid],
  ['bambooMid', buildBambooMid],
];

const FAR_VOXEL_TREE_TEMPLATE_BUILDERS: readonly (readonly [
  VoxelTreeTemplateName,
  () => CachedVoxelTreeTemplateData,
])[] = [
  ['sakuraStand', buildSakuraStand],
  ['broadleafStand', buildBroadleafStand],
  ['cedarStand', buildCedarStand],
  ['bambooStand', buildBambooStand],
  ['broadleafClump', buildBroadleafClump],
  ['cedarClump', buildCedarClump],
  ['broadleafFar', buildBroadleafFar],
  ['cedarFar', buildCedarFar],
  ['horizonNear', buildHorizonNear],
  ['horizonFar', buildHorizonFar],
];

const VOXEL_TREE_TEMPLATE_BUILDERS: readonly (readonly [
  VoxelTreeTemplateName,
  () => CachedVoxelTreeTemplateData,
])[] = [
  ...NEAR_VOXEL_TREE_TEMPLATE_BUILDERS,
  ...FAR_VOXEL_TREE_TEMPLATE_BUILDERS,
];

const DEFAULT_TEMPLATE_PREWARM_YIELD = (): Promise<void> => yieldFrameWork(3);
let prewarmNearInFlight: Promise<void> | null = null;
let prewarmAllInFlight: Promise<void> | null = null;

async function runTemplatePrewarm(
  builders: readonly (readonly [VoxelTreeTemplateName, () => CachedVoxelTreeTemplateData])[],
  yieldSlice: () => Promise<void>,
  explicitYield: boolean,
): Promise<void> {
  let sliceStart = performance.now();
  let builtInSlice = 0;

  for (let i = 0; i < builders.length; i++) {
    const [name, build] = builders[i];
    if (cachedTemplateData[name]) continue;

    cachedTemplateData[name] = build();
    builtInSlice++;

    if (performance.now() - sliceStart >= 3 || (explicitYield && builtInSlice >= 2)) {
      await yieldSlice();
      sliceStart = performance.now();
      builtInSlice = 0;
    }
  }
}

/**
 * Cooperatively build and cache procedural voxel tree templates into module-scope
 * raw buffers so subsequent `buildVoxelTreeTemplates()` / `createVoxelForest()` calls do not
 * trigger a synchronous 450+ ms Long Task on slow mobile CPUs.
 *
 * Pass `{ nearOnly: true }` to only prewarm the 9 L0–L1 near/mid templates on the critical path
 * (far L2–L6 templates are unused when octahedral impostors are active and lazy-build on demand otherwise).
 */
export async function prewarmVoxelTreeTemplatesAsync(
  yieldOrOptions?: (() => Promise<void>) | PrewarmVoxelTreeTemplatesOptions,
  maybeOptions?: { nearOnly?: boolean },
): Promise<void> {
  let yieldSlice: () => Promise<void> = DEFAULT_TEMPLATE_PREWARM_YIELD;
  let nearOnly = false;
  if (typeof yieldOrOptions === 'function') {
    yieldSlice = yieldOrOptions;
    nearOnly = Boolean(maybeOptions?.nearOnly);
  } else if (yieldOrOptions && typeof yieldOrOptions === 'object') {
    if (typeof yieldOrOptions.yieldSlice === 'function') {
      yieldSlice = yieldOrOptions.yieldSlice;
    }
    nearOnly = Boolean(yieldOrOptions.nearOnly);
  }

  const explicitYield = yieldSlice !== DEFAULT_TEMPLATE_PREWARM_YIELD;

  if (nearOnly) {
    if (prewarmNearInFlight) return prewarmNearInFlight;
    if (prewarmAllInFlight) return prewarmAllInFlight;
    const run = runTemplatePrewarm(NEAR_VOXEL_TREE_TEMPLATE_BUILDERS, yieldSlice, explicitYield);
    prewarmNearInFlight = run;
    try {
      await run;
    } finally {
      if (prewarmNearInFlight === run) {
        prewarmNearInFlight = null;
      }
    }
    return;
  }

  if (prewarmAllInFlight) return prewarmAllInFlight;
  const run = (async () => {
    if (prewarmNearInFlight) await prewarmNearInFlight;
    await runTemplatePrewarm(VOXEL_TREE_TEMPLATE_BUILDERS, yieldSlice, explicitYield);
  })();

  prewarmAllInFlight = run;
  try {
    await run;
  } finally {
    if (prewarmAllInFlight === run) {
      prewarmAllInFlight = null;
    }
  }
}

export { prewarmVoxelTreeTemplatesAsync as prewarmTreeTemplatesAsync };

function buildNearVoxelTreeTemplates(): Partial<Record<VoxelTreeTemplateName, VoxelTreeTemplate>> {
  const out: Partial<Record<VoxelTreeTemplateName, VoxelTreeTemplate>> = {};
  for (let i = 0; i < NEAR_VOXEL_TREE_TEMPLATE_BUILDERS.length; i++) {
    const [name, build] = NEAR_VOXEL_TREE_TEMPLATE_BUILDERS[i];
    if (!cachedTemplateData[name]) {
      cachedTemplateData[name] = build();
    }
    out[name] = materializeTemplate(cachedTemplateData[name]!);
  }
  return out;
}

/**
 * Build the complete set of fine & coarse MagicaVoxel tree templates (strictly orthogonal, greedy-meshed).
 * Meshing and attribute arrays are cached at module scope; each call returns fresh lightweight
 * `BufferGeometry` wrappers referencing the shared typed arrays so `dispose()` never corrupts the cache.
 */
export function buildVoxelTreeTemplates(): Record<VoxelTreeTemplateName, VoxelTreeTemplate> {
  for (let i = 0; i < VOXEL_TREE_TEMPLATE_BUILDERS.length; i++) {
    const [name, build] = VOXEL_TREE_TEMPLATE_BUILDERS[i];
    if (!cachedTemplateData[name]) {
      cachedTemplateData[name] = build();
    }
  }
  const out = {} as Record<VoxelTreeTemplateName, VoxelTreeTemplate>;
  for (let i = 0; i < VOXEL_TREE_TEMPLATE_BUILDERS.length; i++) {
    const name = VOXEL_TREE_TEMPLATE_BUILDERS[i][0];
    out[name] = materializeTemplate(cachedTemplateData[name]!);
  }
  return out;
}

/**
 * Release module-scope cached CPU `DenseVoxelGrid` and `RawVoxelMesh` buffers once template
 * geometries and impostors have been baked/uploaded. Future `buildVoxelTreeTemplates()` calls
 * cleanly rebuild on demand if ever invoked again.
 */
export function releaseVoxelTreeTemplateCache(): void {
  for (let i = 0; i < VOXEL_TREE_TEMPLATE_BUILDERS.length; i++) {
    delete cachedTemplateData[VOXEL_TREE_TEMPLATE_BUILDERS[i][0]];
  }
}

/**
 * Compact 12-triangle closed axis-aligned shadow crown proxy for L1 fallback shadows when
 * octahedral impostors are unavailable (84 tris -> 12 tris per instance).
 */
function buildL1ShadowCrownGeometry(
  naturalRadius: number,
  naturalHeight: number,
  taperXZ = 0.88,
): THREE.BufferGeometry {
  const rx = naturalRadius * taperXZ;
  const rz = naturalRadius * taperXZ;
  const y0 = naturalHeight * 0.22;
  const y1 = naturalHeight;
  const x0 = -rx, x1 = rx;
  const z0 = -rz, z1 = rz;

  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const colors = new Float32Array(24 * 3);
  const voxels = new Float32Array(24 * 4);
  const parts = new Float32Array(24);
  const cells = new Float32Array(24 * 3);
  const localY = new Float32Array(24);
  const indices = new Uint16Array(36);

  const faces: readonly {
    n: readonly [number, number, number];
    verts: readonly (readonly [number, number, number, number, number])[];
  }[] = [
    { n: [1, 0, 0], verts: [[x1, y0, z1, 0, 0], [x1, y0, z0, 1, 0], [x1, y1, z0, 1, 1], [x1, y1, z1, 0, 1]] },
    { n: [-1, 0, 0], verts: [[x0, y0, z0, 0, 0], [x0, y0, z1, 1, 0], [x0, y1, z1, 1, 1], [x0, y1, z0, 0, 1]] },
    { n: [0, 1, 0], verts: [[x0, y1, z1, 0, 0], [x1, y1, z1, 1, 0], [x1, y1, z0, 1, 1], [x0, y1, z0, 0, 1]] },
    { n: [0, -1, 0], verts: [[x0, y0, z0, 0, 0], [x1, y0, z0, 1, 0], [x1, y0, z1, 1, 1], [x0, y0, z1, 0, 1]] },
    { n: [0, 0, 1], verts: [[x0, y0, z1, 0, 0], [x1, y0, z1, 1, 0], [x1, y1, z1, 1, 1], [x0, y1, z1, 0, 1]] },
    { n: [0, 0, -1], verts: [[x1, y0, z0, 0, 0], [x0, y0, z0, 1, 0], [x0, y1, z0, 1, 1], [x1, y1, z0, 0, 1]] },
  ];

  const invH = 1 / Math.max(0.5, naturalHeight);
  for (let f = 0; f < 6; f++) {
    const face = faces[f];
    const base = f * 4;
    for (let c = 0; c < 4; c++) {
      const vi = base + c;
      const v3 = vi * 3;
      const v4 = vi * 4;
      const [px, py, pz, u, v] = face.verts[c];
      positions[v3] = px;
      positions[v3 + 1] = py;
      positions[v3 + 2] = pz;
      normals[v3] = face.n[0];
      normals[v3 + 1] = face.n[1];
      normals[v3 + 2] = face.n[2];
      colors[v3] = 0.062;
      colors[v3 + 1] = 0.128;
      colors[v3 + 2] = 0.030;
      voxels[v4] = u;
      voxels[v4 + 1] = v;
      voxels[v4 + 2] = 1.0;
      voxels[v4 + 3] = 0.0;
      parts[vi] = 0;
      cells[v3] = px;
      cells[v3 + 1] = py;
      cells[v3 + 2] = pz;
      localY[vi] = py * invH;
    }
    const i6 = f * 6;
    indices[i6] = base;
    indices[i6 + 1] = base + 1;
    indices[i6 + 2] = base + 2;
    indices[i6 + 3] = base;
    indices[i6 + 4] = base + 2;
    indices[i6 + 5] = base + 3;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(voxels, 4));
  geo.setAttribute('aPart', new THREE.BufferAttribute(parts, 1));
  geo.setAttribute('aCell', new THREE.BufferAttribute(cells, 3));
  geo.setAttribute('aLocalY', new THREE.BufferAttribute(localY, 1));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
  geo.boundingSphere = new THREE.Sphere();
  geo.boundingBox.getBoundingSphere(geo.boundingSphere);
  return geo;
}

interface ChunkLaneData {
  lane: number;
  pos: Float32Array;
  size: Uint16Array;
  meta: Uint8Array;
  bounds: THREE.Box3;
  count: number;
}

interface ChunkRecord {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  lanes: ChunkLaneData[];
  count: number;
  bytes: number;
  dirty: boolean;
  active: boolean;
  childMask: number;
  fadeStart: number;
  chunkSlot: number;
}

interface WantedChunk {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  priority: number;
}

interface PooledBucket {
  level: number;
  lane: number;
  isShadow: boolean;
  isImpostor: boolean;
  shapeGeo: THREE.BufferGeometry;
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  pos: Float32Array;
  size: Uint16Array;
  meta: Uint8Array;
  slot: Uint16Array;
  iPosAttr: THREE.InstancedBufferAttribute;
  iSizeAttr: THREE.InstancedBufferAttribute;
  metaBuf: THREE.InstancedInterleavedBuffer;
  iSlotAttr: THREE.InstancedBufferAttribute;
  bounds: THREE.Box3;
  sphere: THREE.Sphere;
  capacity: number;
  count: number;
  underutilizedSinceMs: number;
  dirty: boolean;
  packedChunks: ChunkRecord[];
  packedSlots: number[];
  packedCounts: number[];
  packedExtraSig: string;
}

interface ExtraTile {
  lane: number;
  pos: Float32Array;
  size: Uint16Array;
  meta: Uint8Array;
  bounds: THREE.Box3;
  box: Box;
  count: number;
}

const BUCKET_LANES_BY_LEVEL: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4], // L0: broadleaf, cedar, sakura upright, sakura weeping, bamboo
  [0, 1, 2, 4],    // L1: broadleaf, cedar, sakura mid (no duplicate lane 3!), bamboo
  [0, 1, 2, 4],    // L2: broadleaf, cedar, sakura stand, bamboo
  [0, 1],          // L3: broadleaf, cedar clump
  [0, 1],          // L4: broadleaf, cedar far
  [0],             // L5: horizon near
  [0],             // L6: horizon far
];

const laneToImpostorSpecies = (lane: number): ImpostorSpecies =>
  lane === 1 ? 'cedar' : lane === 2 || lane === 3 ? 'sakura' : lane === 4 ? 'bamboo' : 'broadleaf';

/**
 * MagicaVoxel-style instanced 3D voxel forest with drop-in `createForest` streaming API.
 * Uses fine greedy-meshed `DenseVoxelGrid` cube clusters with baked 4-neighbor AO, strict 90° Y rotations,
 * per-voxel autumn maple transitions, 5-shade spring sakura + fallen petals, tiered Kitayama cedar,
 * Arashiyama bamboo groves, warm nocturnal pseudo-GI bounce from `VoxelLightRig`, pooled frustum-compacted
 * instanced buckets, zero steady-state fragment `discard`, optional Web Worker chunk building, and optional
 * 8×8 upper-hemisphere octahedral impostors for L2–L6.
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
  options?: CreateVoxelForestOptions,
) {
  let mobileSafe = Boolean(options?.coarse);
  let levels: readonly ForestLevel[] = forestLevels(quality, mobileSafe);
  let fine = forestFineStep(quality, mobileSafe);
  let maxCacheBytes = quality >= 0.95 ? 24 * 1024 * 1024 : quality > 0.75 ? 12 * 1024 * 1024 : 8 * 1024 * 1024;
  let currentQualityTier: number | null = null;
  let maxShadowLevel = mobileSafe ? -2 : 2; // Default: L0 + L1 + L2 (+ extra -1); Tier 1 -> L0 only (0), Tier 0 or mobileSafe -> disabled (-2)
  let reflectionModeActive = false;
  let activeFastFlight = false;
  let highAglSkipNear = false;
  let followFastFlight = false;
  let followHighAgl = false;
  let extraNearOuter = mobileSafe ? EXTRA_NEAR_OUTER_MOBILE : EXTRA_NEAR_OUTER_DESKTOP;
  let extraPackEyeX = 0;
  let extraPackEyeZ = 0;
  let extraEyeInitialized = false;
  const shadowLevelAllowed = (level: number): boolean => level <= maxShadowLevel;

  const resolveFlightHint = (
    flight?: ForestFlightHint | boolean,
    prevHighAgl = false,
  ): { fastFlight: boolean; highAgl: boolean } => {
    if (!flight) return { fastFlight: false, highAgl: false };
    if (typeof flight === 'boolean') return { fastFlight: flight, highAgl: false };
    const speed = typeof flight.speed === 'number' && Number.isFinite(flight.speed) ? flight.speed : 0;
    const hasAgl = typeof flight.agl === 'number' && Number.isFinite(flight.agl);
    const agl = hasAgl ? (flight.agl as number) : 0;
    const fastFlight = Boolean(flight.fastFlight) || speed > FAST_FLIGHT_SPEED_MPS || agl > FAST_FLIGHT_AGL_M;
    const highAgl = hasAgl
      ? (prevHighAgl ? agl > HIGH_AGL_SKIP_NEAR_EXIT_M : agl > HIGH_AGL_SKIP_NEAR_ENTER_M)
      : false;
    return { fastFlight, highAgl };
  };

  let coverageFn = coverage;
  let evergreenFn = evergreenAt;
  let photoFallbackFlag = photoFallback;

  const pickTemplateSpec = (level: number, lane: number): { name: VoxelTreeTemplateName; mode: ShaderMode } => {
    if (level <= 0) {
      if (lane === 2) return { name: 'sakuraNear', mode: 'sakura' };
      if (lane === 3) return { name: 'sakuraWeepingNear', mode: 'sakura' };
      if (lane === 4) return { name: 'bambooNear', mode: 'bamboo' };
      if (lane === 1) return { name: 'cedarNear', mode: 'cedar' };
      return { name: 'broadleafNear', mode: 'near' };
    }
    if (level === 1) {
      if (lane === 2 || lane === 3) return { name: 'sakuraMid', mode: 'sakura' };
      if (lane === 4) return { name: 'bambooMid', mode: 'bamboo' };
      if (lane === 1) return { name: 'cedarMid', mode: 'cedar' };
      return { name: 'broadleafMid', mode: 'near' };
    }
    if (level === 2) {
      if (lane === 2 || lane === 3) return { name: 'sakuraStand', mode: 'sakura' };
      if (lane === 4) return { name: 'bambooStand', mode: 'bamboo' };
      if (lane === 1) return { name: 'cedarStand', mode: 'cedar' };
      return { name: 'broadleafStand', mode: 'far' };
    }
    if (level === 3) {
      if (lane === 1) return { name: 'cedarClump', mode: 'cedar' };
      return { name: 'broadleafClump', mode: 'far' };
    }
    if (level === 4) {
      if (lane === 1) return { name: 'cedarFar', mode: 'cedar' };
      return { name: 'broadleafFar', mode: 'far' };
    }
    if (level === 5) {
      return { name: 'horizonNear', mode: 'far' };
    }
    return { name: 'horizonFar', mode: 'far' };
  };

  // Extract lightweight metrics and only the BufferGeometries actually rendered so closures never
  // retain DenseVoxelGrid / RawVoxelMesh CPU buffers after setup & impostor baking.
  const templateMetrics = {} as Record<VoxelTreeTemplateName, WorkerTemplateMetric>;
  const templateGeos: Partial<Record<VoxelTreeTemplateName, THREE.BufferGeometry>> = {};
  const l1ShadowCrownGeos = new Map<number, THREE.BufferGeometry>();
  const deferImpostorBakeAfterReady = Boolean(options?.deferImpostorBakeAfterReady);
  let impostorAtlas: VoxelTreeImpostorAtlas | null = null;

  const releaseUsedTemplateGeometries = () => {
    for (const geo of Object.values(templateGeos)) {
      if (geo) releaseGeometryOnUpload(geo, { skipBounds: true });
    }
    for (const geo of l1ShadowCrownGeos.values()) {
      releaseGeometryOnUpload(geo, { skipBounds: true });
    }
  };

  {
    const useImpostors = Boolean(options?.renderer);
    // When impostors render L2–L6, avoid building the 10 unused far 3D templates on the critical path.
    const rawTemplates = useImpostors ? buildNearVoxelTreeTemplates() : buildVoxelTreeTemplates();
    for (const [rawName, tpl] of Object.entries(rawTemplates) as [VoxelTreeTemplateName, VoxelTreeTemplate][]) {
      templateMetrics[rawName] = {
        naturalRadius: tpl.naturalRadius,
        naturalHeight: tpl.naturalHeight,
        footingDepthLocal: Math.max(0, -tpl.raw.bounds.min[1]),
      };
      templateGeos[rawName] = tpl.geometry;
    }

    if (options?.renderer) {
      impostorAtlas = createVoxelTreeImpostorAtlas(
        options.renderer,
        {
          broadleaf: rawTemplates.broadleafNear!,
          cedar: rawTemplates.cedarNear!,
          sakura: rawTemplates.sakuraNear!,
          bamboo: rawTemplates.bambooNear!,
        },
        {
          deferBake: Boolean(options.deferImpostorBake || deferImpostorBakeAfterReady),
          lite: options.lite,
          atlasSize: options.atlasSize,
          onHullsReady: releaseUsedTemplateGeometries,
        },
      );
      if (impostorAtlas.isBaked) {
        releaseVoxelTreeTemplateCache();
      }
    } else {
      // Fallback 12-tri closed shadow crown proxies for L1 shadow buckets when impostors are unavailable.
      for (const [lane, name, taper] of [
        [0, 'broadleafMid', 0.90],
        [1, 'cedarMid', 0.80],
        [2, 'sakuraMid', 0.90],
        [4, 'bambooMid', 0.86],
      ] as const) {
        const m = templateMetrics[name];
        l1ShadowCrownGeos.set(lane, buildL1ShadowCrownGeometry(m.naturalRadius, m.naturalHeight, taper));
      }
      releaseUsedTemplateGeometries();
    }
  }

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

  // Shared GLSL vertex visibility, uChunkMeta ground-up scale-in, & exact 90-deg orthogonal rotation.
  const vertexPreamble = /* glsl */ `
    attribute vec3 iPos;
    attribute vec2 iSize;
    attribute vec4 iTint;
    attribute vec4 iShape;
    attribute float iChunkSlot;
    attribute vec3 aColor;
    attribute vec4 aVoxel;
    attribute float aPart;
    attribute vec3 aCell;
    attribute float aLocalY;
    uniform float uTime;
    uniform float uSpring;
    uniform float uTreeFarness;
    uniform vec2 uForestEye;
    uniform float uInnerSq;
    uniform float uOuterSq;
    uniform float uFallbackInnerSq;
    uniform float uChunkSize;
    uniform sampler2D uChunkMeta;

    float forestHash12(vec2 p){
      vec3 p3 = fract(vec3(p.xyx) * .1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    bool treeVisible(vec2 xz, float childMask){
      vec2 dEye = xz - uForestEye;
      float distSq = dot(dEye, dEye);
      float tr = .9 + .2 * forestHash12(xz);
      float trSq = tr * tr;
      float effInnerSq = uInnerSq;
      if (uChunkSize > 0. && childMask < 14.5) {
        vec2 q = clamp(floor(mod(xz, uChunkSize) / (uChunkSize * .5)), 0., 1.);
        int bit = int(q.y + .5) * 2 + int(q.x + .5);
        float ready = float((int(childMask + .5) >> bit) & 1);
        effInnerSq = mix(uFallbackInnerSq, uInnerSq, ready);
      }
      return distSq >= effInnerSq * trSq && distSq < uOuterSq * trSq;
    }
    float streamScale(float fadeStart, float seed){
      if (fadeStart < 0.) return 1.;
      float t = clamp((uTime - fadeStart - seed * .12) / .36, 0., 1.);
      float inv = 1. - t;
      return 1. - inv * inv * inv;
    }
    vec2 rot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(-v.y, v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(v.y, -v.x);
    }
    vec2 aspectScaleXZ(float z){
      float q = floor(z * 6. + .5) / 6.;
      return vec2(mix(.92, 1.08, q), mix(1.08, .92, q));
    }
    vec3 organicCanopyLobe(vec3 posLocal, float localY, float part, float seed, float farness){
      if (part >= .5) return vec3(0.);
      float canopyMask = smoothstep(.15, .85, localY);
      float nearW = 1. - farness * .7;
      float ph = seed * 6.283185;
      // Watertight 3D billowing lobes + outer cube-corner rounding (pure function of posLocal -> zero cracks)
      vec3 q = posLocal * 1.15 + vec3(ph, ph * .73, ph * 1.31);
      float wX = sin(q.y * 1.35 + q.z * 1.10) * .58 + sin(q.z * 2.15 - q.x * 1.65) * .42;
      float wY = sin(q.x * 1.25 - q.z * 1.30) * .55 + sin(q.x * 2.05 + q.y * 1.55) * .45;
      float wZ = sin(q.x * 1.30 + q.y * 1.15) * .58 + sin(q.y * 2.10 + q.z * 1.60) * .42;
      vec2 absXZ = abs(posLocal.xz);
      float rMax = max(absXZ.x, absXZ.y);
      float rLen = length(posLocal.xz);
      float cornerness = rMax > .05 ? clamp((rLen / rMax - 1.) * 2.414, 0., 1.) : 0.;
      vec2 radialDir = rLen > 1e-4 ? (posLocal.xz / rLen) : vec2(0.);
      vec3 lobe = vec3(wX * .24, wY * .20, wZ * .24) - vec3(radialDir.x, -.06, radialDir.y) * (cornerness * .26);
      return lobe * (canopyMask * nearW);
    }
    vec3 organicLeafFlutter(vec3 posLocal, float localY, float part, vec2 instXZ, float farness, float swayAmp){
      if (part >= .5) return vec3(0.);
      float flutterMask = smoothstep(.15, .85, localY) * (1. - farness * .7);
      float tW = mod(uTime, 6283.1853);
      float fl1 = sin(tW * 2.4 + instXZ.x * .13 + instXZ.y * .11 + posLocal.x * 1.4 + posLocal.y * .9);
      float fl2 = sin(tW * 3.7 - instXZ.y * .17 + posLocal.z * 1.7 - posLocal.y * 1.2);
      return vec3(fl1 * .055, fl2 * .026, (fl1 * .5 - fl2 * .5) * .048) * (swayAmp / .06) * flutterMask;
    }
  `;

  const colorVertexShader = /* glsl */ `
    ${vertexPreamble}
    uniform float uTreeSway;
    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vCrownDir;
    varying vec3 vColor;
    varying vec4 vVoxel;
    varying vec3 vCell;
    varying float vPart;
    varying vec3 vTint;
    varying float vBlossom;
    varying vec4 vTreeMeta;

    void main(){
      vec4 chunkMeta = texelFetch(uChunkMeta, ivec2(int(iChunkSlot + .5), 0), 0);
      if (!treeVisible(iPos.xz, chunkMeta.x)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      // Fallen sakura petal voxels at trunk base only appear in spring (uSpring > 0.1).
      if (aPart > 1.5 && uSpring <= .1) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      float grow = streamScale(chunkMeta.y, iShape.y);
      if (grow <= .001) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      vec2 sc = iSize * vec2(${SCALE_XZ_MAX.toFixed(1)}, ${SCALE_Y_MAX.toFixed(1)});
      sc.x *= mix(.35, 1., grow);
      sc.y *= grow;
      vec2 xzAspect = aspectScaleXZ(iShape.z);
      vec3 p = vec3(position.x * sc.x * xzAspect.x, position.y * sc.y, position.z * sc.x * xzAspect.y);
      vec3 lobeScale = vec3(clamp(sc.x, .65, 1.45), clamp(sc.y, .65, 1.45), clamp(sc.x, .65, 1.45)) * grow;
      p += organicCanopyLobe(position, aLocalY, aPart, iShape.y, uTreeFarness) * lobeScale;
      p.xz = rot90XZ(p.xz, iShape.x);

      // Gentle canopy breath of wind + multi-frequency leaf flutter (zero on grounded base, footing skirt, and fallen petals).
      float swayMask = smoothstep(.6, 8., p.y) * step(aPart, 1.5);
      p.x += sin(mod(uTime, 6283.1853) * 1.35 + iPos.x * .07 + iShape.y * 6.283) * uTreeSway * swayMask;
      p += organicLeafFlutter(position, aLocalY, aPart, iPos.xz, uTreeFarness, uTreeSway) * grow;

      vec3 wp = iPos + p;
      // Strict cardinal axis-aligned normals are preserved under positive axis-aligned scaling + exact 90-deg rotation.
      vec3 wn = vec3(normal.x, normal.y, normal.z);
      wn.xz = rot90XZ(wn.xz, iShape.x);
      // Metric-balanced outward domed canopy direction (position is in metres, aLocalY in [0..1])
      vec3 crownRaw = vec3(position.x, (aLocalY - .48) * 3.4, position.z);
      float crownLen = length(crownRaw);
      vec3 crownDir = crownLen > 1e-4 ? crownRaw / crownLen : vec3(0., 1., 0.);
      crownDir.xz = rot90XZ(crownDir.xz, iShape.x);

      // Spatially coherent hillside autumn hue band blended with per-tree variation.
      float groveBand = sin(iPos.x * .0042 + sin(iPos.z * .0031) * 1.9) * .25
                      + sin(iPos.z * .0053 - iPos.x * .0027) * .25 + .5;
      float treeHue = clamp(mix(groveBand, iShape.y, .55), 0., 1.);

      vec4 wpR = modelMatrix * vec4(wp, 1.);
      vWorld = wpR.xyz;
      vNormalW = wn;
      vNormalL = normal;
      vCrownDir = crownDir;
      vColor = aColor;
      vVoxel = aVoxel;
      vCell = aCell;
      vPart = aPart;
      vTint = iTint.rgb;
      vBlossom = iTint.a;
      vTreeMeta = vec4(iShape.y, iShape.w, aLocalY, treeHue);
      gl_Position = projectionMatrix * viewMatrix * wpR;
    }
  `;

  const makeColorFragmentShader = (mode: ShaderMode): string => {
    const seasonalBlock =
      mode === 'sakura'
        ? /* glsl */ `
          if (vPart < .5) {
            // 5-shade sakura pink in spring -> deciduous cherry-leaf green/autumn/winter off-season.
            float shadeLevel = clamp((alb.r - .320) / .380, 0., 1.);
            vec3 summerLeaf = shadeLevel < .45
              ? mix(vec3(.034, .078, .021), vec3(.062, .128, .030), shadeLevel / .45)
              : mix(vec3(.062, .128, .030), vec3(.112, .195, .048), (shadeLevel - .45) / .55);
            vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
            float tierScale = mix(.62, 1.40, shadeLevel);
            summerLeaf = mix(summerLeaf, linTint * tierScale * 1.12, mix(.38, .55, uTreeFarness));
            summerLeaf = mix(summerLeaf, summerLeaf * vec3(.90, 1.12, .86), uSummer * .55);
            vec3 offSeason = summerLeaf;
            if (uAutumn > .001) {
              vec3 clusterCell = floor(voxelCell * .35);
              float ch = hash13(clusterCell + vec3(vSeed * 19.3, vSeed * 37.1, 5.3));
              float treeProg = uAutumn * (.72 + .45 * vSeed);
              float crownBias = (vLocalY - .45) * .28 + (ch - .5) * .16;
              float turn = smoothstep(.18, .62, treeProg + crownBias) * smoothstep(.02, .18, uAutumn);
              float hSel = clamp(mix(.25, .82, vTreeHue) + (ch - .5) * .16 + (vLocalY - .5) * .12, 0., 1.);
              vec3 autHue = hSel < .33
                ? mix(vec3(.240, .016, .014), vec3(.440, .048, .014), hSel / .33)
                : (hSel < .66
                  ? mix(vec3(.440, .048, .014), vec3(.560, .145, .020), (hSel - .33) / .33)
                  : mix(vec3(.560, .145, .020), vec3(.620, .310, .034), (hSel - .66) / .34));
              offSeason = mix(offSeason, autHue * mix(.58, 1.22, shadeLevel), turn);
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
              float shadeLevel = clamp((alb.g - uLeafTint.x) / uLeafTint.y, 0., 1.);
              vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
              float tierScale = mix(uLeafTint.z, uLeafTint.w, shadeLevel);
              float tintWeight = mix(.42, uLeafSummer.w, uTreeFarness);
              alb = mix(alb, linTint * tierScale * uLeafGain.x, tintWeight * uLeafGain.y);
              alb = mix(alb, alb * uLeafSummer.rgb, uSummer * uLeafGain.z);
              alb = mix(alb, alb * vec3(1.04, .98, .92), uAutumn * .18);
              alb = mix(alb, alb * uLeafSnow.rgb, uSnow * uLeafSnow.w);
            }
          `
            : /* glsl */ `
              if (vPart < .5) {
                float shadeLevel = clamp((alb.g - .078) / .117, 0., 1.);
                vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
                float tierScale = mix(.62, 1.42, shadeLevel);
                float tintMix = ${mode === 'far' ? 'mix(.56, .66, uTreeFarness)' : 'mix(.42, .50, uTreeFarness)'};
                alb = mix(alb, linTint * tierScale * 1.15, tintMix);
                alb = mix(alb, alb * vec3(.88, 1.12, .86), uSummer * (.5 + .5 * vDeciduous));

                // Cohesive per-tree + branch-cluster autumn maple transition (crimson, vermilion, burnt orange, amber).
                vec3 clusterCell = floor(voxelCell * .35);
                float ch = hash13(clusterCell + vec3(vSeed * 19.3, vSeed * 37.1, 5.3));
                if (uAutumn > .001) {
                  float treeProg = uAutumn * vDeciduous * (.72 + .48 * vSeed);
                  float crownBias = (vLocalY - .45) * .28 + (ch - .5) * .16;
                  float turn = smoothstep(.18, .62, treeProg + crownBias) * smoothstep(.02, .18, uAutumn * vDeciduous);
                  float hSel = clamp(vTreeHue + (ch - .5) * .18 + (vLocalY - .5) * .14, 0., 1.);
                  vec3 autHue = hSel < .33
                    ? mix(vec3(.240, .016, .014), vec3(.440, .048, .014), hSel / .33)
                    : (hSel < .66
                      ? mix(vec3(.440, .048, .014), vec3(.560, .145, .020), (hSel - .33) / .33)
                      : mix(vec3(.560, .145, .020), vec3(.620, .310, .034), (hSel - .66) / .34));
                  vec3 mapleCol = autHue * mix(.58, 1.24, shadeLevel);
                  alb = mix(alb, mapleCol, turn);
                  alb = mix(alb, alb * vec3(1.03, .98, .92), uAutumn * (1. - vDeciduous) * .25);
                }
                if (uSnow > .001) {
                  vec3 winterTwig = mix(vec3(.082, .062, .052), vec3(.142, .114, .095), shadeLevel);
                  alb = mix(alb, mix(alb * vec3(.82, .94, .90), winterTwig, vDeciduous * .82), uSnow);
                }
                ${mode === 'far' ? `
                // Far stands bloom with soft pastel cherry-blossom clusters on spring hillsides.
                if (uSpring > .01 && vBlossom > .01) {
                  float sakHash = hash13(clusterCell + vec3(vSeed * 13.7, 3.1, vSeed * 29.3));
                  float blossomTurn = smoothstep(vBlossom * 1.15, vBlossom * .25, sakHash)
                                    * smoothstep(.05, .75, uSpring)
                                    * smoothstep(.02, .18, vBlossom);
                  vec3 sakCol = shadeLevel < .35 ? vec3(.420, .145, .220)
                    : (shadeLevel < .7 ? vec3(.560, .255, .335) : vec3(.645, .395, .465));
                  alb = mix(alb, sakCol, blossomTurn);
                }
                ` : ''}
              }
            `;

    return /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      uniform float uTreeFarness;
      ${mode === 'cedar' || mode === 'bamboo' ? `
      uniform vec4 uLeafTint;
      uniform vec4 uLeafSummer;
      uniform vec4 uLeafSnow;
      uniform vec3 uLeafGain;
      ` : ''}
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vCrownDir;
      varying vec3 vColor;
      varying vec4 vVoxel;
      varying vec3 vCell;
      varying float vPart;
      varying vec3 vTint;
      varying float vBlossom;
      varying vec4 vTreeMeta;

      void main(){
        // Zero fragment discard in all steady-state color shaders -> full GPU Early-Z / Hi-Z.
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        float worldFp = max(length(dFdx(vWorld)), length(dFdy(vWorld)));
        vec3 n = normalize(vNormalW);
        vec3 nLoc = normalize(vNormalL);
        float sh = sunShadow(vWorld, n);

        vec3 voxelCell = floor(vCell - nLoc * .02);
        float vSeed = vTreeMeta.x;
        float vDeciduous = vTreeMeta.y;
        float vLocalY = vTreeMeta.z;
        float vTreeHue = vTreeMeta.w;
        vec3 alb = vColor;
        ${seasonalBlock}

        // Organic domed canopy normal + 2-octave Nyquist-faded 3D botanical leaf-cluster micro-detail
        vec3 leafN = n;
        if (vPart < .5) {
          vec3 crownN = length(vCrownDir) > 1e-4 ? normalize(vCrownDir) : n;
          float leafFade1 = (1. - smoothstep(.16, .52, fw)) * (1. - smoothstep(.28, .95, worldFp));
          float leafFade2 = (1. - smoothstep(.08, .30, fw)) * (1. - smoothstep(.12, .45, worldFp));
          float lf1a = leafFade1 > .005 ? vnoise(vWorld.xz * 2.2 + vWorld.y * 1.8) : .5;
          float lf1b = leafFade1 > .005 ? vnoise(vWorld.zy * 2.2 - vWorld.x * 1.8 + 7.3) : .5;
          float lf2a = leafFade2 > .005 ? vnoise(vWorld.zy * 5.2 - vWorld.x * 4.4) : .5;
          float lf2b = leafFade2 > .005 ? vnoise(vWorld.xz * 5.2 + vWorld.y * 4.4 + 13.7) : .5;
          vec3 leafPerturb = vec3(
            (lf1a - .5) * .68 * leafFade1 + (lf2a - .5) * .36 * leafFade2,
            ((lf1a + lf1b) * .5 - .5) * .42 * leafFade1 + (lf2b - .5) * .22 * leafFade2,
            (lf1b - .5) * .68 * leafFade1 + (lf2b - .5) * .36 * leafFade2
          );
          vec3 baseLeafN = mix(n, crownN, .78);
          baseLeafN = dot(baseLeafN, baseLeafN) > 1e-4 ? normalize(baseLeafN) : crownN;
          // |leafPerturb * .82| <= 0.66 < 1.0 while |baseLeafN| == 1.0 => strictly non-zero, 100% NaN-proof
          leafN = normalize(baseLeafN + leafPerturb * .82);

          // Dappled canopy leaf-pocket occlusion (cool-olive pockets -> sunlit warm tips)
          float leafCluster = mix(.5, lf1a * .65 + lf1b * .35, leafFade1);
          float leafMicro = mix(.5, lf2a * .60 + lf2b * .40, leafFade2);
          float leafDensity = leafCluster * .72 + leafMicro * .28;
          float pocketShade = mix(.68, 1.16, clamp(leafDensity * .74 + vLocalY * .34 - .06, 0., 1.));
          alb *= mix(1., pocketShade, 1. - uTreeFarness * .45);
          vec3 coolPocketTint = vec3(.86, .98, .92);
          vec3 warmTipTint = ${mode === 'sakura'
            ? 'mix(vec3(1.10, 1.06, .84), vec3(1.06, 1.00, 1.02), smoothstep(.05, .75, uSpring))'
            : 'vec3(1.10, 1.06, .84)'};
          alb *= mix(coolPocketTint, warmTipTint, smoothstep(.38, .88, leafDensity * .60 + vLocalY * .55));
        }

        // Vertical canopy self-occlusion gives stacked forest hills rich 3D depth separation.
        float vertOcc = vPart < .5
          ? mix(.56, 1., smoothstep(0., .95, vLocalY))
          : (vPart < 1.5 ? mix(.76, 1., vLocalY) : 1.);
        alb *= vertOcc;

        // Attenuated winter snow dusting on distant hillside/conifer stands (when hard voxel snow caps are off).
        float treeSnowCov = 0.;
        if (uSnow > .001 && vPart < .5 && uVoxelSnowEnable < .5) {
          float mottle = vnoise(vWorld.xz * .018) * .62 + vnoise(vWorld.xz * .095 + 17.3) * .38;
          float rawS = snowCoverFrom(leafN, vWorld, 0., mottle);
          float speciesKeep = mix(.34, .68, vDeciduous);
          float farAtten = mix(.85, .52, uTreeFarness);
          float crownTop = smoothstep(.42, .95, vLocalY) * step(.70, leafN.y);
          treeSnowCov = rawS * speciesKeep * farAtten * crownTop;
          if (treeSnowCov > .01) alb = snowMixAlbedo(alb, vWorld, treeSnowCov);
        }

        // Disable dark voxel block seams & hard compass cube faceK waffle on foliage (vPart < 0.5);
        // bark (vPart >= 0.5) keeps subtle organic texture via uVoxelSeamStrength * step(.5, vPart).
        float barkSeamMask = step(.5, vPart);
        vec2 shadeVoxUv = mix(floor(vVoxel.xy) + vec2(.5), vVoxel.xy, barkSeamMask);
        vec2 shadeFwv = mix(max(fwv, vec2(.55)), fwv, barkSeamMask);
        float shadeFw = mix(max(fw, .65), fw, barkSeamMask);
        vec3 shadeN = vPart < .5 ? leafN : n;
        vec3 shadeNLoc = vPart < .5 ? vec3(0., 1., 0.) : nLoc;
        // Soften 4-neighbor cube-corner AO on foliage so concave 90-deg horizontal step creases dissolve organically
        float foliageAo = vPart < .5 ? mix(1.0, vVoxel.z, .30) : vVoxel.z;

        vec3 col = shadeVoxelSurfaceSnow(
          alb,
          vWorld,
          shadeN,
          shadeNLoc,
          shadeVoxUv,
          foliageAo,
          0.,
          sh,
          shadeFw,
          shadeFwv,
          treeSnowCov
        );

        // Enriched golden-hour backlit subsurface leaf translucency + warm rim grazing light
        if (vPart < .5) {
          vec3 viewDelta = cameraPosition - vWorld;
          vec3 viewDir = viewDelta / max(length(viewDelta), 1e-4);
          float backDot = max(dot(-viewDir, uSunDir), 0.);
          float back = backDot * backDot * backDot;
          float crownThin = smoothstep(.18, .92, vLocalY);
          float trans = hazeTransmittance(vWorld) * valleyMistTransmittance(vWorld);
          float goldenSun = smoothstep(-.03, .08, uSunDir.y) * (1. - smoothstep(.18, .55, uSunDir.y));
          float rimBase = max(1.0 - abs(dot(viewDir, leafN)), 0.0);
          float leafRim = rimBase > 1e-4 ? pow(max(rimBase, 1e-4), 2.5) : 0.;
          float rimSunAlign = .28 + .72 * backDot * .75 + .25 * max(dot(leafN, uSunDir), 0.);
          float rimGate = smoothstep(.22, .94, vLocalY) * (.32 + .68 * sh) * (1. - uCity * .85) * (1. - uSnow * .75 * vDeciduous);
          ${mode === 'sakura'
            ? `float springSss = smoothstep(.05, .75, uSpring);
          vec3 sssTint = mix(mix(vec3(.96, 1.18, .42), vec3(1.22, 1.04, .36), goldenSun), vec3(1.12, .93, 1.00), springSss);
          float petalRim = leafRim * smoothstep(.38, .96, vLocalY) * mix(.45 + .55 * goldenSun, 1.0, springSss) * (.35 + .65 * backDot);
          float sssVis = (.28 + .72 * sh) * (.46 + .28 * uSummer + .18 * springSss + .18 * goldenSun) * (1. - uSnow * .80 * vDeciduous);
          vec3 dayBacklit = uSunLight * alb * sssTint * (back * crownThin * .48 + petalRim * (.22 + .14 * goldenSun)) * sssVis;
          col += dayBacklit * trans;
          // Soft highlight shoulder keeps midday backlit sakura luminous pearl-pink without exceeding the 1.05 bloom threshold.
          float sakLuma = dot(col, vec3(.2126, .7152, .0722));
          if (sakLuma > .88) {
            float softSak = .88 + (.16 * (sakLuma - .88)) / (.16 + (sakLuma - .88));
            col *= softSak / max(sakLuma, 1e-4);
          }
          // Soft warm yozakura (夜桜) ground-uplight glow on spring cherry undersides at night (strictly below bloom threshold)
          float yozakura = springSss * smoothstep(.18, .85, uCity) * (1. - smoothstep(.12, .88, vLocalY)) * (1. - uSnow * .85);
          vec3 uplight = alb * vec3(.34, .18, .16) * yozakura * (1. - .68 * uTreeFarness);
          col += uplight * trans;`
            : `vec3 sssTint = mix(vec3(.96, 1.18, .42), vec3(1.22, 1.04, .36), goldenSun);
          float sssVis = (.28 + .72 * sh) * (.48 + .28 * uSummer + .22 * goldenSun) * (1. - uSnow * .80 * vDeciduous);
          vec3 backlit = uSunLight * alb * sssTint * back * crownThin * sssVis * .62;
          vec3 rimGlow = uSunLight * mix(alb, alb * vec3(1.18, 1.12, .52), .65) * leafRim * rimSunAlign * rimGate * (.18 + .26 * goldenSun);
          col += (backlit + rimGlow) * trans;
          float folLuma = dot(col, vec3(.2126, .7152, .0722));
          if (folLuma > .92) {
            float softFol = .92 + (.12 * (folLuma - .92)) / (.12 + (folLuma - .92));
            col *= softFol / max(folLuma, 1e-4);
          }`}
        }

        gl_FragColor = vec4(col, 1.);
      }
    `;
  };

  const depthVertexShader = /* glsl */ `
    ${vertexPreamble}
    void main(){
      vec4 chunkMeta = texelFetch(uChunkMeta, ivec2(int(iChunkSlot + .5), 0), 0);
      if (!treeVisible(iPos.xz, chunkMeta.x)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      if (aPart > 1.5 && uSpring <= .1) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      float grow = streamScale(chunkMeta.y, iShape.y);
      if (grow <= .001) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      vec2 sc = iSize * vec2(${SCALE_XZ_MAX.toFixed(1)}, ${SCALE_Y_MAX.toFixed(1)});
      sc.x *= mix(.35, 1., grow);
      sc.y *= grow;
      vec2 xzAspect = aspectScaleXZ(iShape.z);
      vec3 p = vec3(position.x * sc.x * xzAspect.x, position.y * sc.y, position.z * sc.x * xzAspect.y);
      vec3 lobeScale = vec3(clamp(sc.x, .65, 1.45), clamp(sc.y, .65, 1.45), clamp(sc.x, .65, 1.45)) * grow;
      p += organicCanopyLobe(position, aLocalY, aPart, iShape.y, uTreeFarness) * lobeScale;
      p.xz = rot90XZ(p.xz, iShape.x);
      float swayMask = smoothstep(.6, 8., p.y) * step(aPart, 1.5);
      p.x += sin(mod(uTime, 6283.1853) * 1.35 + iPos.x * .07 + iShape.y * 6.283) * .06 * swayMask;
      p += organicLeafFlutter(position, aLocalY, aPart, iPos.xz, uTreeFarness, .06) * grow;
      vec3 wp = iPos + p;
      gl_Position = projectionMatrix * viewMatrix * (modelMatrix * vec4(wp, 1.));
    }
  `;

  const depthFragmentShader = /* glsl */ `
    #include <packing>
    void main(){ gl_FragColor = packDepthToRGBA(gl_FragCoord.z); }
  `;

  // Cedar and bamboo use one program with per-material palette and sway.
  // aPart > 1.5 identifies fallen petals on sakura only, including in depth.
  const evergreenFragment = makeColorFragmentShader('cedar');
  const colorFragSources: Record<ShaderMode, string> = {
    near: makeColorFragmentShader('near'),
    far: makeColorFragmentShader('far'),
    sakura: makeColorFragmentShader('sakura'),
    cedar: evergreenFragment,
    bamboo: evergreenFragment,
  };
  const cacheKeyFor = (mode: ShaderMode): string =>
    mode === 'cedar' || mode === 'bamboo' ? 'voxel-trees-evergreen' : `voxel-trees-${mode}`;

  const uForestEye = { value: new THREE.Vector2(0, 0) };

  // Persistent per-chunk metadata DataTexture (512×1 RGBA32F: .x = childMask, .y = fadeStart, .z/.w = reserved).
  // Slot 0 is the permanent steady-state fallback (childMask=15, fadeStart=-100) used by static extra trees.
  const chunkMetaData = new Float32Array(CHUNK_META_SLOTS * 4);
  chunkMetaData[0] = 15;
  chunkMetaData[1] = -100;
  const freeChunkSlots: number[] = [];
  for (let s = CHUNK_META_SLOTS - 1; s >= 1; s--) freeChunkSlots.push(s);

  const chunkMetaTex = new THREE.DataTexture(
    chunkMetaData,
    CHUNK_META_SLOTS,
    1,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  chunkMetaTex.minFilter = THREE.NearestFilter;
  chunkMetaTex.magFilter = THREE.NearestFilter;
  chunkMetaTex.generateMipmaps = false;
  chunkMetaTex.unpackAlignment = 1;
  chunkMetaTex.needsUpdate = true;
  const uChunkMeta = { value: chunkMetaTex };

  const allocChunkSlot = (childMask: number, fadeStart: number): number => {
    const slot = freeChunkSlots.pop();
    if (slot === undefined) return 0;
    const o = slot * 4;
    chunkMetaData[o] = childMask;
    chunkMetaData[o + 1] = fadeStart;
    chunkMetaData[o + 2] = 0;
    chunkMetaData[o + 3] = 0;
    chunkMetaTex.needsUpdate = true;
    return slot;
  };

  const updateChunkSlot = (slot: number, childMask: number, fadeStart: number) => {
    if (slot <= 0) return;
    const o = slot * 4;
    if (chunkMetaData[o] === childMask && chunkMetaData[o + 1] === fadeStart) return;
    chunkMetaData[o] = childMask;
    chunkMetaData[o + 1] = fadeStart;
    chunkMetaTex.needsUpdate = true;
  };

  const freeChunkSlot = (slot: number) => {
    if (slot <= 0) return;
    const o = slot * 4;
    chunkMetaData[o] = 15;
    chunkMetaData[o + 1] = -100;
    freeChunkSlots.push(slot);
  };

  let disposed = false;

  const bucketCanShow = (bucket: PooledBucket): boolean => {
    if (bucket.isImpostor && !impostorAtlas?.isBaked) return false;
    if (bucket.isShadow && !shadowLevelAllowed(bucket.level)) return false;
    if (reflectionModeActive && !bucket.isShadow && !bucket.isImpostor && bucket.level <= 1) return false;
    if (highAglSkipNear && !bucket.isImpostor && bucket.level <= 1) return false;
    return true;
  };

  const pickMetrics = (level: number, lane: number): WorkerTemplateMetric => {
    if (impostorAtlas && level >= 2) {
      const sp = laneToImpostorSpecies(lane);
      const info = impostorAtlas.species[sp];
      return {
        naturalRadius: info.naturalRadius,
        naturalHeight: info.naturalHeight,
        footingDepthLocal: 0,
      };
    }
    const { name } = pickTemplateSpec(level, lane);
    return templateMetrics[name];
  };

  // 1 steady ShaderMaterial per (level, mode) — zero 4-bit childMask explosion & zero fade cloning!
  const colorMaterials = new Map<string, THREE.ShaderMaterial>();
  const depthMaterials = new Map<number, THREE.ShaderMaterial>();
  const impostorColorMaterials = new Map<string, THREE.ShaderMaterial>();
  const impostorDepthMaterials = new Map<string, THREE.ShaderMaterial>();
  const levelMaterials: THREE.ShaderMaterial[][] = Array.from({ length: levels.length }, () => []);
  const extra3dMaterials: THREE.ShaderMaterial[] = [];
  const extraImpostorMaterials: THREE.ShaderMaterial[] = [];
  const registerLevelMaterial = (level: number, mat: THREE.ShaderMaterial) => {
    if (level >= 0 && level < levelMaterials.length) {
      levelMaterials[level].push(mat);
    }
  };

  const makeLevelUniforms = (level: number, mode: ShaderMode) => {
    const seamStrength = level >= 2 ? 0.0 : level === 1 ? 0.30 : 0.95;
    const farness =
      level <= 0 ? 0.0 : level === 1 ? 0.30 : level === 2 ? 0.68 : level === 3 ? 0.85 : 1.0;
    const hardSnowCap = level >= 3 || (mode === 'cedar' && level >= 2) ? 0 : 1;
    const base = {
      ...env,
      ...voxelLights.uniforms,
      uForestEye,
      uChunkMeta,
      uTreeFarness: { value: farness },
      uVoxelToneAmp: { value: level >= 2 ? 0.025 : level === 1 ? 0.035 : 0.045 },
      uVoxelHueAmp: { value: level >= 2 ? 0.010 : level === 1 ? 0.014 : 0.018 },
      uVoxelSeamStrength: { value: seamStrength },
      uVoxelSnowEnable: { value: hardSnowCap },
    };
    if (level < 0) {
      return {
        ...base,
        uInnerSq: { value: 0 },
        uOuterSq: { value: impostorAtlas ? extraNearOuter * extraNearOuter : 1e14 },
        uFallbackInnerSq: { value: 0 },
        uChunkSize: { value: 0 },
      };
    }
    const lv = levels[level];
    return {
      ...base,
      uInnerSq: { value: lv.inner * lv.inner },
      uOuterSq: { value: lv.outer * lv.outer },
      uFallbackInnerSq: { value: lv.fallbackInner * lv.fallbackInner },
      uChunkSize: { value: level === 0 ? 0 : lv.chunkSize },
    };
  };

  const getColorMaterial = (level: number, mode: ShaderMode): THREE.ShaderMaterial => {
    const k = `${mode}:${level < 0 ? -1 : level}`;
    let m = colorMaterials.get(k);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: {
          ...makeLevelUniforms(level, mode),
          uTreeSway: { value: mode === 'bamboo' ? 0.11 : 0.06 },
          ...(mode === 'bamboo' || mode === 'cedar' ? {
            uLeafTint: { value: mode === 'bamboo' ? [0.145, 0.140, 0.72, 1.28] : [0.050, 0.098, 0.66, 1.38] },
            uLeafSummer: { value: mode === 'bamboo' ? [0.92, 1.09, 0.90, 0.56] : [0.92, 1.08, 0.90, 0.60] },
            uLeafSnow: { value: mode === 'bamboo' ? [0.82, 0.94, 0.90, 0.38] : [0.80, 0.93, 0.90, 0.42] },
            uLeafGain: { value: mode === 'bamboo' ? [1.35, 0.45, 0.42] : [1.12, 1, 0.40] },
          } : {}),
        },
        vertexShader: colorVertexShader,
        fragmentShader: colorFragSources[mode],
      });
      const programKey = cacheKeyFor(mode);
      m.customProgramCacheKey = () => programKey;
      colorMaterials.set(k, m);
      registerLevelMaterial(level, m);
      if (level < 0) extra3dMaterials.push(m);
    }
    return m;
  };

  const getDepthMaterial = (level: number): THREE.ShaderMaterial => {
    let m = depthMaterials.get(level);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: makeLevelUniforms(level, 'near'),
        vertexShader: depthVertexShader,
        fragmentShader: depthFragmentShader,
      });
      m.customProgramCacheKey = () => 'voxel-trees-depth';
      depthMaterials.set(level, m);
      registerLevelMaterial(level, m);
      if (level < 0) extra3dMaterials.push(m);
    }
    return m;
  };

  const makeImpostorOpts = (level: number, sp: ImpostorSpecies, forL1Mid = false) => {
    const lv = levels[level];
    const info = impostorAtlas!.species[sp];
    const farness = level <= 1 ? 0.30 : level === 2 ? 0.68 : level === 3 ? 0.85 : 1.0;
    let scaleRatio: readonly [number, number] | undefined;
    if (forL1Mid) {
      const midLane = sp === 'cedar' ? 1 : sp === 'sakura' ? 2 : sp === 'bamboo' ? 4 : 0;
      const midMetric = templateMetrics[pickTemplateSpec(1, midLane).name];
      scaleRatio = [
        midMetric.naturalRadius / info.naturalRadius,
        midMetric.naturalHeight / info.naturalHeight,
      ];
    }
    return {
      species: sp,
      highDetail: level === 2,
      allowFarBlossom: level >= 3 && sp === 'broadleaf',
      level,
      farness,
      innerSq: lv.inner * lv.inner,
      outerSq: lv.outer * lv.outer,
      fallbackInnerSq: lv.fallbackInner * lv.fallbackInner,
      chunkSize: lv.chunkSize,
      centerY: info.centerY,
      orthoHalf: info.orthoHalf,
      scaleXZMax: SCALE_XZ_MAX,
      scaleYMax: SCALE_Y_MAX,
      atlasSize: impostorAtlas!.atlasSize,
      scaleRatio,
    };
  };

  const getImpostorColorMaterial = (level: number, sp: ImpostorSpecies): THREE.ShaderMaterial => {
    const k = `${sp}:${level}`;
    let m = impostorColorMaterials.get(k);
    if (!m) {
      m = createImpostorColorMaterial(
        env,
        uForestEye,
        uChunkMeta,
        impostorAtlas!.surfaceTexture,
        impostorAtlas!.normalMetaTexture,
        makeImpostorOpts(level, sp),
      );
      impostorColorMaterials.set(k, m);
      registerLevelMaterial(level, m);
    }
    return m;
  };

  const getExtraImpostorColorMaterial = (sp: ImpostorSpecies): THREE.ShaderMaterial => {
    const k = `${sp}:extra`;
    let m = impostorColorMaterials.get(k);
    if (!m) {
      const info = impostorAtlas!.species[sp];
      const farOuter = levels[levels.length - 1].outer;
      m = createImpostorColorMaterial(
        env,
        uForestEye,
        uChunkMeta,
        impostorAtlas!.surfaceTexture,
        impostorAtlas!.normalMetaTexture,
        {
          species: sp,
          highDetail: true,
          allowFarBlossom: false,
          level: -1,
          farness: 0.35,
          innerSq: reflectionModeActive ? 0 : extraNearOuter * extraNearOuter,
          outerSq: farOuter * farOuter,
          fallbackInnerSq: 0,
          chunkSize: 0,
          centerY: info.centerY,
          orthoHalf: info.orthoHalf,
          scaleXZMax: SCALE_XZ_MAX,
          scaleYMax: SCALE_Y_MAX,
          atlasSize: impostorAtlas!.atlasSize,
        },
      );
      impostorColorMaterials.set(k, m);
      extraImpostorMaterials.push(m);
    }
    return m;
  };

  const getImpostorDepthMaterial = (level: number, sp: ImpostorSpecies): THREE.ShaderMaterial => {
    const k = `${sp}:${level}`;
    let m = impostorDepthMaterials.get(k);
    if (!m) {
      m = createImpostorDepthMaterial(
        env,
        uForestEye,
        uChunkMeta,
        impostorAtlas!.surfaceTexture,
        makeImpostorOpts(level, sp, level === 1),
      );
      impostorDepthMaterials.set(k, m);
      registerLevelMaterial(level, m);
    }
    return m;
  };

  const group = freezeStaticObject(new THREE.Group());
  let shadowBox: Box | null = null;
  const boxInShadow = (box: Box): boolean => !shadowBox || boxesOverlap(box, shadowBox, SHADOW_MARGIN);

  const attachStaticAttrs = (geo: THREE.InstancedBufferGeometry, shape: THREE.BufferGeometry) => {
    geo.setIndex(shape.index);
    for (let i = 0; i < STATIC_GEO_ATTRS.length; i++) {
      const name = STATIC_GEO_ATTRS[i];
      const attr = shape.getAttribute(name);
      if (attr) geo.setAttribute(name, attr);
    }
  };

  const disposePooledGeo = (geo: THREE.InstancedBufferGeometry) => {
    // Detach shared template static attributes so Three.js only deletes this bucket's VAO and dynamic VBOs.
    geo.setIndex(null);
    for (let i = 0; i < STATIC_GEO_ATTRS.length; i++) {
      if (geo.getAttribute(STATIC_GEO_ATTRS[i])) geo.deleteAttribute(STATIC_GEO_ATTRS[i]);
    }
    geo.dispose();
  };

  const clearRangesOnUpload = function (
    this: THREE.BufferAttribute | THREE.InstancedInterleavedBuffer,
  ) {
    this.clearUpdateRanges();
  };

  const markSubRangeDirty = (
    attr: THREE.BufferAttribute | THREE.InstancedInterleavedBuffer,
    start: number,
    count: number,
  ) => {
    if (count <= 0) return;
    const ranges = attr.updateRanges;
    const last = ranges.length > 0 ? ranges[ranges.length - 1] : null;
    if (last && last.start + last.count === start) {
      last.count += count;
    } else {
      attr.addUpdateRange(start, count);
    }
    attr.needsUpdate = true;
  };

  const allocateBucketGeometry = (shapeGeo: THREE.BufferGeometry, capacity: number) => {
    const geo = new THREE.InstancedBufferGeometry();
    attachStaticAttrs(geo, shapeGeo);
    const pos = new Float32Array(capacity * 3);
    const size = new Uint16Array(capacity * 2);
    const meta = new Uint8Array(capacity * 8);
    const slot = new Uint16Array(capacity);

    const iPosAttr = new THREE.InstancedBufferAttribute(pos, 3);
    iPosAttr.setUsage(THREE.DynamicDrawUsage);
    iPosAttr.onUpload(clearRangesOnUpload);
    const iSizeAttr = new THREE.InstancedBufferAttribute(size, 2, true);
    iSizeAttr.setUsage(THREE.DynamicDrawUsage);
    iSizeAttr.onUpload(clearRangesOnUpload);
    const metaBuf = new THREE.InstancedInterleavedBuffer(meta, 8);
    metaBuf.setUsage(THREE.DynamicDrawUsage);
    metaBuf.onUpload(clearRangesOnUpload);
    const iTint = new THREE.InterleavedBufferAttribute(metaBuf, 4, 0, true);
    const iShape = new THREE.InterleavedBufferAttribute(metaBuf, 4, 4, true);
    const iSlotAttr = new THREE.InstancedBufferAttribute(slot, 1, false);
    iSlotAttr.setUsage(THREE.DynamicDrawUsage);
    iSlotAttr.onUpload(clearRangesOnUpload);

    geo.setAttribute('iPos', iPosAttr);
    geo.setAttribute('iSize', iSizeAttr);
    geo.setAttribute('iTint', iTint);
    geo.setAttribute('iShape', iShape);
    geo.setAttribute('iChunkSlot', iSlotAttr);
    geo.instanceCount = 0;

    return { geo, pos, size, meta, slot, iPosAttr, iSizeAttr, metaBuf, iSlotAttr };
  };

  const reallocateBucketGeometry = (bucket: PooledBucket, nextCap: number, copyCount = 0) => {
    const next = allocateBucketGeometry(bucket.shapeGeo, nextCap);
    const prevGeo = bucket.geo;
    if (copyCount > 0) {
      next.pos.set(bucket.pos.subarray(0, copyCount * 3));
      next.size.set(bucket.size.subarray(0, copyCount * 2));
      next.meta.set(bucket.meta.subarray(0, copyCount * 8));
      next.slot.set(bucket.slot.subarray(0, copyCount));
      next.geo.instanceCount = copyCount;
      next.geo.boundingBox = bucket.bounds;
      next.geo.boundingSphere = bucket.sphere;
      next.iPosAttr.addUpdateRange(0, copyCount * 3);
      next.iPosAttr.needsUpdate = true;
      next.iSizeAttr.addUpdateRange(0, copyCount * 2);
      next.iSizeAttr.needsUpdate = true;
      next.metaBuf.addUpdateRange(0, copyCount * 8);
      next.metaBuf.needsUpdate = true;
      next.iSlotAttr.addUpdateRange(0, copyCount);
      next.iSlotAttr.needsUpdate = true;
    }
    bucket.geo = next.geo;
    bucket.pos = next.pos;
    bucket.size = next.size;
    bucket.meta = next.meta;
    bucket.slot = next.slot;
    bucket.iPosAttr = next.iPosAttr;
    bucket.iSizeAttr = next.iSizeAttr;
    bucket.metaBuf = next.metaBuf;
    bucket.iSlotAttr = next.iSlotAttr;
    bucket.capacity = nextCap;
    bucket.mesh.geometry = next.geo;
    disposePooledGeo(prevGeo);
  };

  const ensureBucketCapacity = (bucket: PooledBucket, needed: number) => {
    if (needed <= bucket.capacity) return;
    // Leave 25% headroom above `needed` so incremental chunk arrivals append in-place without reallocating.
    const nextCap = Math.max(Math.ceil(needed * 1.25), Math.ceil(bucket.capacity * 1.5), 128);
    bucket.underutilizedSinceMs = 0;
    reallocateBucketGeometry(bucket, nextCap);
  };

  const shouldShrinkBucket = (bucket: PooledBucket, activeCount: number, nowMs: number): number => {
    if (bucket.capacity <= BUCKET_SHRINK_MIN_CAP || activeCount >= bucket.capacity * BUCKET_SHRINK_RATIO) {
      bucket.underutilizedSinceMs = 0;
      return 0;
    }
    if (bucket.underutilizedSinceMs === 0) {
      bucket.underutilizedSinceMs = nowMs;
      return 0;
    }
    if (nowMs - bucket.underutilizedSinceMs <= BUCKET_SHRINK_HOLD_MS) {
      return 0;
    }
    const targetCap = Math.max(256, Math.ceil(activeCount * 1.4));
    if (targetCap >= bucket.capacity) {
      bucket.underutilizedSinceMs = 0;
      return 0;
    }
    return targetCap;
  };

  let lastShrinkSweepMs = 0;
  const maybeShrinkUnderutilizedBuckets = (nowMs = performance.now()) => {
    if (nowMs - lastShrinkSweepMs < BUCKET_SHRINK_SWEEP_MS) return;
    lastShrinkSweepMs = nowMs;
    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      const targetCap = shouldShrinkBucket(b, b.count, nowMs);
      if (targetCap > 0) {
        b.underutilizedSinceMs = 0;
        reallocateBucketGeometry(b, targetCap, b.count);
      }
    }
    for (let i = 0; i < extraBuckets.length; i++) {
      const b = extraBuckets[i];
      const targetCap = shouldShrinkBucket(b, b.count, nowMs);
      if (targetCap > 0) {
        b.underutilizedSinceMs = 0;
        reallocateBucketGeometry(b, targetCap, b.count);
      }
    }
  };

  const createPooledBucket = (
    level: number,
    lane: number,
    isShadow: boolean,
    forceImpostor = false,
  ): PooledBucket => {
    const useL1ShadowImpostor = Boolean(impostorAtlas && level === 1 && isShadow);
    const useFarImpostor = Boolean(impostorAtlas && (level >= 2 || forceImpostor));
    const useImpostor = useL1ShadowImpostor || useFarImpostor;
    let shapeGeo: THREE.BufferGeometry;
    let colorMat: THREE.ShaderMaterial;
    let depthMat: THREE.ShaderMaterial | undefined;

    if (useL1ShadowImpostor) {
      // L1 shadow pass uses 4–6 tri octahedral impostor hull + alpha-tested depth shader (84 -> 5 tris!).
      const sp = laneToImpostorSpecies(lane);
      shapeGeo = impostorAtlas!.species[sp].geometry;
      depthMat = getImpostorDepthMaterial(1, sp);
      colorMat = depthMat;
    } else if (useFarImpostor) {
      const sp = laneToImpostorSpecies(lane);
      shapeGeo = impostorAtlas!.species[sp].geometry;
      colorMat = level < 0 ? getExtraImpostorColorMaterial(sp) : getImpostorColorMaterial(level, sp);
      if (level === 2) depthMat = getImpostorDepthMaterial(level, sp);
    } else if (level === 1 && isShadow) {
      // Fallback when impostors are unavailable: 12-tri closed canopy crown instead of 84-tri 3D Mid mesh.
      const { name, mode } = pickTemplateSpec(1, lane);
      shapeGeo = l1ShadowCrownGeos.get(lane === 3 ? 2 : lane) ?? templateGeos[name]!;
      colorMat = getColorMaterial(1, mode);
      depthMat = getDepthMaterial(1);
    } else {
      const { name, mode } = pickTemplateSpec(level, lane);
      shapeGeo = templateGeos[name]!;
      colorMat = getColorMaterial(level, mode);
      depthMat = getDepthMaterial(level);
    }

    const alloc = allocateBucketGeometry(shapeGeo, 1);
    const mesh = new THREE.Mesh(alloc.geo, colorMat);
    if (depthMat) mesh.userData.depthMaterial = depthMat;
    // Separate color (Layer 0) and shadow-only (Layer 1) buckets: halves main-pass forest draws
    // and lets Layer-0 color buckets frustum-cull behind-camera chunks while Layer-1 shadows stay 360°.
    if (isShadow) mesh.layers.set(SHADOW_LAYER);
    else mesh.layers.set(0);
    // Front-to-back renderOrder (L0/3D-extra: 1, L1: 2, L2/impostor-extra: 3, L3: 4 .. L6: 7) maximizes GPU Early-Z.
    mesh.renderOrder = level < 0 && useImpostor ? 3 : level <= 0 ? 1 : level + 1;
    mesh.visible = false;
    freezeStaticObject(mesh);
    if (!useImpostor || !deferImpostorBakeAfterReady) {
      group.add(mesh);
    }

    return {
      level,
      lane,
      isShadow,
      isImpostor: useImpostor,
      shapeGeo,
      mesh,
      ...alloc,
      bounds: new THREE.Box3(),
      sphere: new THREE.Sphere(),
      capacity: 1,
      count: 0,
      underutilizedSinceMs: 0,
      dirty: false,
      packedChunks: [],
      packedSlots: [],
      packedCounts: [],
      packedExtraSig: '',
    };
  };

  const levelBuckets: PooledBucket[] = [];
  const bucketLookup = new Map<string, PooledBucket>();
  const bucketKey = (level: number, lane: number, isShadow: boolean) => `${level}:${lane}:${isShadow ? 1 : 0}`;
  const allWarmupMeshes: THREE.Mesh[] = [];

  for (let l = 0; l < levels.length; l++) {
    const lanes = BUCKET_LANES_BY_LEVEL[l] ?? [0];
    const shadowEligible = l <= 2;
    for (let li = 0; li < lanes.length; li++) {
      const lane = lanes[li];
      if (shadowEligible) {
        const sb = createPooledBucket(l, lane, true);
        levelBuckets.push(sb);
        bucketLookup.set(bucketKey(l, lane, true), sb);
        allWarmupMeshes.push(sb.mesh);
      }
      const nsb = createPooledBucket(l, lane, false);
      levelBuckets.push(nsb);
      bucketLookup.set(bucketKey(l, lane, false), nsb);
      allWarmupMeshes.push(nsb.mesh);
    }
  }

  const markLevelLaneDirty = (level: number, lane: number) => {
    const sb = bucketLookup.get(bucketKey(level, lane, true));
    if (sb) sb.dirty = true;
    const nsb = bucketLookup.get(bucketKey(level, lane, false));
    if (nsb) nsb.dirty = true;
  };

  const markRecordDirty = (rec: ChunkRecord) => {
    for (let i = 0; i < rec.lanes.length; i++) {
      markLevelLaneDirty(rec.level, rec.lanes[i].lane);
    }
  };

  // Scratch buffers for building one chunk at a time across 5 species lanes without per-tree allocations.
  // Worker-only runs never need the main-thread packing arrays.
  const scratchPos: Float32Array[] = [];
  const scratchSize: Uint16Array[] = [];
  const scratchMeta: Uint8Array[] = [];
  const releaseScratch = () => {
    scratchPos.length = scratchSize.length = scratchMeta.length = 0;
  };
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
    footingDepthLocal: number,
    tr: number,
    tg: number,
    tb: number,
    blossom: number,
    rot90Index: number,
    seed: number,
    aspectNorm: number,
    deciduous: number,
  ) => {
    const idx = scratchCount[lane]++;
    if (!scratchPos[lane]) {
      // Largest populated chunk is 288 m across at the finest sample spacing.
      const capacity = (288 / fine) ** 2;
      scratchPos[lane] = new Float32Array(capacity * 3);
      scratchSize[lane] = new Uint16Array(capacity * 2);
      scratchMeta[lane] = new Uint8Array(capacity * 8);
    }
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
    // Subtle quantized X/Z aspect ratio in [0.84..1.18] breaks square hillside waffles while preserving cardinal normals.
    const quantAspect = Math.round(Math.max(0, Math.min(1, aspectNorm)) * 6) / 6;
    m[m8 + 6] = clampU8(quantAspect);
    m[m8 + 7] = clampU8(deciduous);

    const bounds = scratchBounds[lane];
    const extent = targetRadius * 1.45;
    const minY = y - footingDepthLocal * scaleY;
    const min = bounds.min;
    const max = bounds.max;
    if (x - extent < min.x) min.x = x - extent;
    if (minY < min.y) min.y = minY;
    if (z - extent < min.z) min.z = z - extent;
    if (x + extent > max.x) max.x = x + extent;
    if (y + targetHeight * 1.25 > max.y) max.y = y + targetHeight * 1.25;
    if (z + extent > max.z) max.z = z + extent;
  };

  // Build static campus/promenade extra trees into pooled (lane, isShadow) + optional far-impostor buckets.
  const extraTiles: ExtraTile[] = [];
  const extraBuckets: PooledBucket[] = [];
  let extraCount = 0;

  type ExtraPackSlice = {
    tile: ExtraTile;
    indices: number[] | null;
  };

  const repackExtraBuckets = (moveDist = EXTRA_REPACK_MOVE_DIST) => {
    const nowMs = performance.now();
    const useNearDistanceCull = impostorAtlas !== null;
    // Include max 1.1x transition stagger + active repack move hysteresis + safety pad so trees enter 3D before crossing handoff.
    const nearCullDist = extraNearOuter * 1.1 + Math.max(EXTRA_REPACK_MOVE_DIST, moveDist) + 16;
    const nearCullDistSq = nearCullDist * nearCullDist;

    for (let bi = 0; bi < extraBuckets.length; bi++) {
      const bucket = extraBuckets[bi];
      const slices: ExtraPackSlice[] = [];
      let needed = 0;
      let sig = '';

      if (bucket.isImpostor) {
        const targetSpecies = laneToImpostorSpecies(bucket.lane);
        for (let i = 0; i < extraTiles.length; i++) {
          const tile = extraTiles[i];
          if (laneToImpostorSpecies(tile.lane) !== targetSpecies) continue;
          slices.push({ tile, indices: null });
          needed += tile.count;
          sig += `${i}:a|`;
        }
      } else if (!bucket.isShadow || shadowLevelAllowed(bucket.level)) {
        for (let i = 0; i < extraTiles.length; i++) {
          const tile = extraTiles[i];
          if (tile.lane !== bucket.lane) continue;
          if (bucket.isShadow && !boxInShadow(tile.box)) continue;
          if (useNearDistanceCull) {
            const dNear = boxDistNear(extraPackEyeX, extraPackEyeZ, tile.box);
            if (dNear > nearCullDist) continue;
            const dFar = boxDistFar(extraPackEyeX, extraPackEyeZ, tile.box);
            if (dFar <= nearCullDist) {
              slices.push({ tile, indices: null });
              needed += tile.count;
              sig += `${i}:a|`;
            } else {
              const picked: number[] = [];
              const tPos = tile.pos;
              for (let k = 0; k < tile.count; k++) {
                const dx = tPos[k * 3] - extraPackEyeX;
                const dz = tPos[k * 3 + 2] - extraPackEyeZ;
                if (dx * dx + dz * dz <= nearCullDistSq) picked.push(k);
              }
              if (picked.length > 0) {
                if (picked.length === tile.count) {
                  slices.push({ tile, indices: null });
                  sig += `${i}:a|`;
                } else {
                  slices.push({ tile, indices: picked });
                  sig += `${i}:${picked.join(',')}|`;
                }
                needed += picked.length;
              }
            }
          } else {
            slices.push({ tile, indices: null });
            needed += tile.count;
            sig += `${i}:a|`;
          }
        }
      }

      // Skip GPU re-upload when the exact same extra instances remain active in this bucket.
      if (
        bucket.packedExtraSig === sig &&
        (needed === 0 ? bucket.count === 0 : bucket.count === needed)
      ) {
        bucket.mesh.visible = bucket.count > 0 && bucketCanShow(bucket);
        continue;
      }

      bucket.packedExtraSig = sig;
      if (needed === 0) {
        bucket.count = 0;
        bucket.geo.instanceCount = 0;
        bucket.mesh.visible = false;
        const shrinkCap = shouldShrinkBucket(bucket, 0, nowMs);
        if (shrinkCap > 0) {
          bucket.underutilizedSinceMs = 0;
          reallocateBucketGeometry(bucket, shrinkCap);
        }
        continue;
      }
      if (needed > bucket.capacity) {
        ensureBucketCapacity(bucket, needed);
      } else {
        const shrinkCap = shouldShrinkBucket(bucket, needed, nowMs);
        if (shrinkCap > 0) {
          bucket.underutilizedSinceMs = 0;
          reallocateBucketGeometry(bucket, shrinkCap);
        }
      }
      bucket.bounds.makeEmpty();
      let write = 0;
      for (let i = 0; i < slices.length; i++) {
        const { tile, indices } = slices[i];
        if (indices === null) {
          bucket.pos.set(tile.pos, write * 3);
          if (bucket.isImpostor && impostorAtlas) {
            const srcMetric = templateMetrics[pickTemplateSpec(-1, tile.lane).name];
            const impInfo = impostorAtlas.species[laneToImpostorSpecies(tile.lane)];
            const ratioXZ = srcMetric.naturalRadius / impInfo.naturalRadius;
            const ratioY = srcMetric.naturalHeight / impInfo.naturalHeight;
            if (Math.abs(ratioXZ - 1) > 1e-4 || Math.abs(ratioY - 1) > 1e-4) {
              for (let k = 0; k < tile.count; k++) {
                const s2 = k * 2;
                const d2 = (write + k) * 2;
                bucket.size[d2] = Math.max(0, Math.min(65535, Math.round(tile.size[s2] * ratioXZ)));
                bucket.size[d2 + 1] = Math.max(0, Math.min(65535, Math.round(tile.size[s2 + 1] * ratioY)));
              }
            } else {
              bucket.size.set(tile.size, write * 2);
            }
          } else {
            bucket.size.set(tile.size, write * 2);
          }
          bucket.meta.set(tile.meta, write * 8);
          bucket.slot.fill(0, write, write + tile.count);
          bucket.bounds.union(tile.bounds);
          write += tile.count;
        } else {
          const srcMetric = templateMetrics[pickTemplateSpec(-1, tile.lane).name];
          const min = bucket.bounds.min;
          const max = bucket.bounds.max;
          for (let j = 0; j < indices.length; j++) {
            const k = indices[j];
            const s3 = k * 3;
            const d3 = write * 3;
            const x = tile.pos[s3];
            const y = tile.pos[s3 + 1];
            const z = tile.pos[s3 + 2];
            bucket.pos[d3] = x;
            bucket.pos[d3 + 1] = y;
            bucket.pos[d3 + 2] = z;

            const s2 = k * 2;
            const d2 = write * 2;
            const uXZ = tile.size[s2];
            const uY = tile.size[s2 + 1];
            bucket.size[d2] = uXZ;
            bucket.size[d2 + 1] = uY;

            const s8 = k * 8;
            const d8 = write * 8;
            for (let b = 0; b < 8; b++) bucket.meta[d8 + b] = tile.meta[s8 + b];
            bucket.slot[write] = 0;

            const extent = (uXZ / 65535) * SCALE_XZ_MAX * srcMetric.naturalRadius * 1.45;
            const h = (uY / 65535) * SCALE_Y_MAX * srcMetric.naturalHeight;
            if (x - extent < min.x) min.x = x - extent;
            if (y < min.y) min.y = y;
            if (z - extent < min.z) min.z = z - extent;
            if (x + extent > max.x) max.x = x + extent;
            if (y + h * 1.25 > max.y) max.y = y + h * 1.25;
            if (z + extent > max.z) max.z = z + extent;
            write++;
          }
        }
      }
      bucket.count = write;
      bucket.geo.instanceCount = write;
      bucket.mesh.visible = write > 0 && bucketCanShow(bucket);
      bucket.geo.boundingBox = bucket.bounds;
      bucket.geo.boundingSphere = bucket.bounds.getBoundingSphere(bucket.sphere);
      bucket.iPosAttr.clearUpdateRanges();
      bucket.iPosAttr.addUpdateRange(0, write * 3);
      bucket.iPosAttr.needsUpdate = true;
      bucket.iSizeAttr.clearUpdateRanges();
      bucket.iSizeAttr.addUpdateRange(0, write * 2);
      bucket.iSizeAttr.needsUpdate = true;
      bucket.metaBuf.clearUpdateRanges();
      bucket.metaBuf.addUpdateRange(0, write * 8);
      bucket.metaBuf.needsUpdate = true;
      bucket.iSlotAttr.clearUpdateRanges();
      bucket.iSlotAttr.addUpdateRange(0, write);
      bucket.iSlotAttr.needsUpdate = true;
    }
  };

  const maybeRepackExtraForEye = (x: number, z: number, moveDist = EXTRA_REPACK_MOVE_DIST) => {
    if (!impostorAtlas || extraBuckets.length === 0) return;
    if (highAglSkipNear) return;
    if (
      extraEyeInitialized &&
      Math.hypot(x - extraPackEyeX, z - extraPackEyeZ) <= moveDist
    ) {
      return;
    }
    extraPackEyeX = x;
    extraPackEyeZ = z;
    extraEyeInitialized = true;
    repackExtraBuckets(moveDist);
  };

  if (extra.length > 0) {
    const r = rng(4242);
    const tileW = 192;
    const tileMap = new Map<
      string,
      { lane: number; pos: number[]; size: number[]; meta: number[]; bounds: THREE.Box3; count: number }
    >();
    const usedLanes = new Set<number>();
    for (let i = 0; i < extra.length; i++) {
      const t = extra[i];
      const s = 0.78 + r() * 0.32;
      fillTreeProfile(t.x, t.z, undefined, undefined, undefined, null, scratchProfile);
      const lane = t.cherry
        ? (weepingPick(t.x, t.z) < 0.28 ? 3 : 2)
        : (isBambooTree(t.x, t.z) ? 4 : 0);
      usedLanes.add(lane);
      const extraMetric = templateMetrics[pickTemplateSpec(-1, lane).name];
      const targetRadius = (lane === 4 ? 2.8 : 3.7) * s;
      const targetHeight = (lane === 4 ? 11.5 : 9.2) * s;
      const scaleXZ = targetRadius / extraMetric.naturalRadius;
      const scaleY = targetHeight / extraMetric.naturalHeight;
      const rotIdx = Math.floor(r() * 4) & 3;
      const treeSeed = r();

      const key = `${lane}:${Math.floor(t.x / tileW)},${Math.floor(t.z / tileW)}`;
      let b = tileMap.get(key);
      if (!b) {
        b = { lane, pos: [], size: [], meta: [], bounds: new THREE.Box3(), count: 0 };
        tileMap.set(key, b);
      }
      const aspectNorm = (scratchProfile.aspect - 0.78) / 0.46;
      const quantAspect = Math.round(Math.max(0, Math.min(1, aspectNorm)) * 6) / 6;
      b.pos.push(t.x, t.y - 0.15, t.z);
      b.size.push(clampU16(scaleXZ * INV_SCALE_XZ), clampU16(scaleY * INV_SCALE_Y));
      b.meta.push(
        clampU8(0.24), clampU8(0.36), clampU8(0.16), clampU8(t.cherry ? 1 : 0),
        rotIdx * 64,
        clampU8(treeSeed),
        clampU8(quantAspect),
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
    for (const b of tileMap.values()) {
      extraTiles.push({
        lane: b.lane,
        pos: new Float32Array(b.pos),
        size: new Uint16Array(b.size),
        meta: new Uint8Array(b.meta),
        bounds: b.bounds,
        box: [b.bounds.min.x, b.bounds.min.z, b.bounds.max.x, b.bounds.max.z],
        count: b.count,
      });
      extraCount += b.count;
    }
    for (const lane of usedLanes) {
      const sb = createPooledBucket(-1, lane, true);
      const nsb = createPooledBucket(-1, lane, false);
      extraBuckets.push(sb, nsb);
      allWarmupMeshes.push(sb.mesh, nsb.mesh);
    }
    if (impostorAtlas) {
      const usedImpostorLanes = new Set<number>();
      for (const lane of usedLanes) {
        usedImpostorLanes.add(lane === 3 ? 2 : lane);
      }
      for (const impLane of usedImpostorLanes) {
        const ib = createPooledBucket(-1, impLane, false, true);
        extraBuckets.push(ib);
        allWarmupMeshes.push(ib.mesh);
      }
    }
    repackExtraBuckets();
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
      // Only L0 has dedicated weeping sakura template (fix L1 duplicate lane).
      lane = lv.level === 0 && weepingPick(x, z) < 0.28 ? 3 : 2;
    } else if (lv.splitSpecies && cedar) {
      lane = 1;
    }

    const baseR = (lane === 1 ? CEDAR_BASE_RADIUS[lv.level] : lane === 4 ? 3.2 : 4.2) * scratchProfile.width;
    let cluster = lv.spread;
    if (lv.level >= 2) {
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
      tr = pt[0] * 0.68 + Math.min(sampleRgb[0], 0.45) * 0.32;
      tg = pt[1] * 0.68 + Math.min(sampleRgb[1], 0.45) * 0.32;
      tb = pt[2] * 0.68 + Math.min(sampleRgb[2], 0.45) * 0.32;
    } else {
      tr = pt[0];
      tg = pt[1];
      tb = pt[2];
    }

    const metric = pickMetrics(lv.level, lane);
    const targetRadius = baseR * cluster;
    const baseH = lane === 1 ? 15 : lane === 4 ? 13 : 10.5;
    const targetHeight = baseH * scratchProfile.height * LEVEL_HEIGHT_SCALE[lv.level];
    const baseSink =
      lv.level === 0
        ? 0.15
        : lv.level === 1
          ? 0.45
          : Math.min(targetRadius * 0.22, targetHeight * 0.34);
    const aspectNorm = (scratchProfile.aspect - 0.78) / 0.46;

    pushInstance(
      lane,
      x,
      y - baseSink,
      z,
      targetRadius,
      targetHeight,
      metric.naturalRadius,
      metric.naturalHeight,
      metric.footingDepthLocal,
      tr,
      tg,
      tb,
      blossom,
      rotIdx,
      seed,
      aspectNorm,
      lane === 1 || lane === 4 ? 0 : scratchProfile.deciduous,
    );
  };

  const finalizeScratchChunk = (lv: ForestLevel, cx: number, cz: number, box: Box): ChunkRecord => {
    const lanes: ChunkLaneData[] = [];
    let total = 0;
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      const n = scratchCount[lane];
      if (n === 0) continue;
      lanes.push({
        lane,
        pos: scratchPos[lane].slice(0, n * 3),
        size: scratchSize[lane].slice(0, n * 2),
        meta: scratchMeta[lane].slice(0, n * 8),
        bounds: scratchBounds[lane].clone(),
        count: n,
      });
      total += n;
    }
    return {
      key: chunkKey(lv.level, cx, cz),
      level: lv.level,
      cx,
      cz,
      box,
      lanes,
      count: total,
      bytes: total > 0 ? total * BYTES_PER_INSTANCE : EMPTY_CHUNK_BYTES,
      dirty: false,
      active: false,
      childMask: 15,
      fadeStart: -100,
      chunkSlot: 0,
    };
  };

  const postFilterExcludedFn = options?.workerInputs?.postFilterExcluded ?? excluded;

  const finalizeWorkerChunk = (res: WorkerChunkResult, box: Box): ChunkRecord => {
    const lanes: ChunkLaneData[] = [];
    let total = 0;
    for (let i = 0; i < res.lanes.length; i++) {
      const src = res.lanes[i];
      const pos = src.pos;
      const size = src.size;
      const meta = src.meta;
      let write = 0;
      let filtered = false;
      for (let k = 0; k < src.count; k++) {
        const p3 = k * 3;
        if (postFilterExcludedFn(pos[p3], pos[p3 + 2])) {
          filtered = true;
          continue;
        }
        if (write !== k) {
          const w3 = write * 3;
          pos[w3] = pos[p3];
          pos[w3 + 1] = pos[p3 + 1];
          pos[w3 + 2] = pos[p3 + 2];
          const w2 = write * 2;
          const k2 = k * 2;
          size[w2] = size[k2];
          size[w2 + 1] = size[k2 + 1];
          const w8 = write * 8;
          const k8 = k * 8;
          for (let b = 0; b < 8; b++) meta[w8 + b] = meta[k8 + b];
        }
        write++;
      }
      if (write === 0) continue;
      const outPos = filtered ? pos.subarray(0, write * 3) : pos;
      const outSize = filtered ? size.subarray(0, write * 2) : size;
      const outMeta = filtered ? meta.subarray(0, write * 8) : meta;
      const bounds = new THREE.Box3();
      if (!filtered) {
        bounds.min.set(src.minX, src.minY, src.minZ);
        bounds.max.set(src.maxX, src.maxY, src.maxZ);
      } else {
        const metric = pickMetrics(res.level, src.lane);
        for (let k = 0; k < write; k++) {
          const p3 = k * 3;
          const x = outPos[p3];
          const y = outPos[p3 + 1];
          const z = outPos[p3 + 2];
          const sXZ = (outSize[k * 2] / 65535) * SCALE_XZ_MAX;
          const sY = (outSize[k * 2 + 1] / 65535) * SCALE_Y_MAX;
          const extent = sXZ * metric.naturalRadius * 1.45;
          const h = sY * metric.naturalHeight;
          const minY = y - metric.footingDepthLocal * sY;
          if (x - extent < bounds.min.x) bounds.min.x = x - extent;
          if (minY < bounds.min.y) bounds.min.y = minY;
          if (z - extent < bounds.min.z) bounds.min.z = z - extent;
          if (x + extent > bounds.max.x) bounds.max.x = x + extent;
          if (y + h * 1.25 > bounds.max.y) bounds.max.y = y + h * 1.25;
          if (z + extent > bounds.max.z) bounds.max.z = z + extent;
        }
      }
      lanes.push({
        lane: src.lane,
        pos: outPos,
        size: outSize,
        meta: outMeta,
        bounds,
        count: write,
      });
      total += write;
    }
    return {
      key: chunkKey(res.level, res.cx, res.cz),
      level: res.level,
      cx: res.cx,
      cz: res.cz,
      box,
      lanes,
      count: total,
      bytes: total > 0 ? total * BYTES_PER_INSTANCE : EMPTY_CHUNK_BYTES,
      dirty: false,
      active: false,
      childMask: 15,
      fadeStart: -100,
      chunkSlot: 0,
    };
  };

  // Optional dedicated forest Web Worker (offloads chunk cell scanning + packing when available in browser).
  let workerWoodlandBox: Box | null = options?.workerInputs?.woodlandGrid?.box ?? null;
  let workerClient: VoxelForestWorkerClient | null = null;
  const workerQuality = mobileSafe ? Math.min(quality, 0.7) : quality;
  const workerFine = forestFineStep(workerQuality);
  if (options?.workerInputs) {
    const wi = options.workerInputs;
    const templateMetrics: WorkerTemplateMetric[] = [];
    for (let l = 0; l < levels.length; l++) {
      for (let lane = 0; lane < LANE_COUNT; lane++) {
        templateMetrics.push(pickMetrics(l, lane));
      }
    }
    const initPhotos: WorkerPhotoPixels[] = wi.forestPhotos
      ? wi.forestPhotos.slice()
      : samplers.map((s) => ({
          pixels: s.px,
          width: s.W,
          height: s.H,
          box: [s.x0, s.z0, s.x0 + 1 / s.invW, s.z0 + 1 / s.invH] as Box,
        }));
    workerClient = createVoxelForestWorker({
      quality: workerQuality,
      photoFallback: photoFallbackFlag,
      templateMetrics,
      heightfieldSnapshot: wi.heightfieldSnapshot,
      bounds: wi.bounds,
      woodlandGrid: wi.woodlandGrid,
      buildingsBox: wi.buildingsBox,
      biomeGrid: wi.biomeGrid,
      roadsAndWater: wi.roadsAndWater,
      buildingsMaskCsr: wi.buildingsMaskCsr,
      forestPhotos: initPhotos,
      islandRings: wi.islandRings,
      landmarkClearings: wi.landmarkClearings,
    });
  }

  const workerCanBuild = (box: Box): boolean => {
    if (!workerClient?.available || workerFine !== fine) return false;
    if (photoFallbackFlag) return true;
    return workerWoodlandBox !== null && boxContainedIn(box, workerWoodlandBox);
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

  const evictLru = () => {
    if (cachedBytes <= maxCacheBytes) return;
    for (const [key, rec] of cache) {
      if (cachedBytes <= maxCacheBytes) break;
      if (rec.active) continue;
      cachedBytes -= rec.bytes;
      cache.delete(key);
    }
  };

  const setRecordChildMask = (rec: ChunkRecord, mask: number) => {
    if (rec.childMask === mask) return;
    rec.childMask = mask;
    if (rec.active && rec.chunkSlot > 0) {
      updateChunkSlot(rec.chunkSlot, mask, rec.fadeStart);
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

  // Horizontal camera-cone state for Layer-0 color bucket culling (Layer-1 shadow buckets stay 360°).
  let viewConeActive = false;
  let viewEyeX = 0;
  let viewEyeZ = 0;
  let viewFarEyeX = 0;
  let viewFarEyeZ = 0;
  let viewFwdX = 0;
  let viewFwdZ = -1;
  let viewSinA = 0.85;
  let viewCosA = 0.52;
  let viewSteep = false;
  const viewTmpDir = new THREE.Vector3();

  const chunkInViewCone = (box: Box): boolean => {
    if (!viewConeActive || viewSteep) return true;
    const cx = (box[0] + box[2]) * 0.5;
    const cz = (box[1] + box[3]) * 0.5;
    const R = Math.hypot((box[2] - box[0]) * 0.5, (box[3] - box[1]) * 0.5) + 28;
    const dx = cx - viewEyeX;
    const dz = cz - viewEyeZ;
    const d = Math.hypot(dx, dz);
    if (d <= R + VIEW_CONE_MOVE_DIST) return true;
    const proj = dx * viewFwdX + dz * viewFwdZ;
    const perp = Math.abs(-dx * viewFwdZ + dz * viewFwdX);
    if (proj * viewCosA + perp * viewSinA >= 0) {
      return perp * viewCosA - proj * viewSinA <= R;
    }
    return d <= R;
  };

  const chunkMatchesBucketShadow = (rec: ChunkRecord, isShadow: boolean): boolean => {
    if (isShadow) return shadowLevelAllowed(rec.level) && boxInShadow(rec.box);
    return chunkInViewCone(rec.box);
  };

  const findChunkLane = (rec: ChunkRecord, lane: number): ChunkLaneData | undefined => {
    for (let i = 0; i < rec.lanes.length; i++) {
      if (rec.lanes[i].lane === lane) return rec.lanes[i];
    }
    return undefined;
  };

  // The vertex shader clips exact LOD boundaries, but a submitted 288 m
  // chunk still pays for every vertex. Compact just the costly 3D rings,
  // leaving a full movement step plus slack for the budgeted upload queue.
  let nearPackX = Infinity;
  let nearPackZ = Infinity;
  const updateNearPacking = (x: number, z: number, force = false) => {
    if (!force && Math.hypot(x - nearPackX, z - nearPackZ) < VIEW_CONE_MOVE_DIST) return;
    nearPackX = x;
    nearPackZ = z;
    for (const b of levelBuckets) {
      if (b.level > 1 || b.isImpostor) continue;
      b.packedChunks.length = 0;
      b.dirty = true;
    }
  };

  const copyChunkIntoBucket = (
    bucket: PooledBucket,
    rec: ChunkRecord,
    ld: ChunkLaneData,
    write: number,
  ): number => {
    if (rec.level <= 1 && !bucket.isImpostor) {
      const limit = levels[rec.level].outer * 1.1 + VIEW_CONE_MOVE_DIST + 16;
      if (boxDistNear(nearPackX, nearPackZ, rec.box) > limit) return 0;
      if (boxDistFar(nearPackX, nearPackZ, rec.box) > limit) {
        const start = write;
        for (let i = 0; i < ld.count; i++) {
          const dx = ld.pos[i * 3] - nearPackX;
          const dz = ld.pos[i * 3 + 2] - nearPackZ;
          if (dx * dx + dz * dz > limit * limit) continue;
          for (let j = 0; j < 3; j++) bucket.pos[write * 3 + j] = ld.pos[i * 3 + j];
          bucket.size[write * 2] = ld.size[i * 2];
          bucket.size[write * 2 + 1] = ld.size[i * 2 + 1];
          for (let j = 0; j < 8; j++) bucket.meta[write * 8 + j] = ld.meta[i * 8 + j];
          bucket.slot[write++] = rec.chunkSlot;
        }
        if (write > start) bucket.bounds.union(ld.bounds);
        return write - start;
      }
    }
    // Whole chunks, including every L2-L6 impostor, keep the bulk copy path.
    bucket.pos.set(ld.pos, write * 3);
    bucket.size.set(ld.size, write * 2);
    bucket.meta.set(ld.meta, write * 8);
    bucket.slot.fill(rec.chunkSlot, write, write + ld.count);
    bucket.bounds.union(ld.bounds);
    return ld.count;
  };

  const repackBucket = (bucket: PooledBucket) => {
    bucket.dirty = false;
    if (highAglSkipNear && !bucket.isImpostor && bucket.level <= 1) {
      bucket.mesh.visible = false;
      return;
    }
    const nowMs = performance.now();
    const level = bucket.level;
    const lane = bucket.lane;
    const isShadow = bucket.isShadow;

    const eligibleRecs: ChunkRecord[] = [];
    const eligibleLanes: ChunkLaneData[] = [];
    const eligibleSet = new Set<ChunkRecord>();
    let maxNeeded = 0;
    if (!isShadow || shadowLevelAllowed(level)) {
      for (const rec of activeChunks.values()) {
        if (rec.level !== level) continue;
        if (!chunkMatchesBucketShadow(rec, isShadow)) continue;
        const ld = findChunkLane(rec, lane);
        if (!ld || ld.count === 0) continue;
        eligibleRecs.push(rec);
        eligibleLanes.push(ld);
        eligibleSet.add(rec);
        maxNeeded += ld.count;
      }
    }

    // Check whether existing GPU-resident prefix can be preserved (zero-change skip or append-only upload).
    const prevChunks = bucket.packedChunks;
    if (prevChunks.length > 0 && (!isShadow || shadowLevelAllowed(level))) {
      let prefixValid = true;
      let staleConeInst = 0;
      const packedSet = new Set<ChunkRecord>();
      for (let i = 0; i < prevChunks.length; i++) {
        const rec = prevChunks[i];
        // Any evicted/rebuilt chunk or chunkSlot reassignment requires compact repack.
        if (
          !rec.active ||
          activeChunks.get(rec.key) !== rec ||
          rec.chunkSlot !== bucket.packedSlots[i]
        ) {
          prefixValid = false;
          break;
        }
        if (!eligibleSet.has(rec)) {
          if (isShadow) {
            prefixValid = false;
            break;
          }
          staleConeInst += bucket.packedCounts[i];
        }
        packedSet.add(rec);
      }

      const staleSlack = level <= 1 ? VIEW_CONE_STALE_SLACK : VIEW_CONE_FAR_STALE_SLACK;
      if (prefixValid && staleConeInst <= bucket.count * staleSlack) {
        let appendCapNeeded = 0;
        const appendIndices: number[] = [];
        for (let i = 0; i < eligibleRecs.length; i++) {
          const rec = eligibleRecs[i];
          if (packedSet.has(rec)) continue;
          appendIndices.push(i);
          appendCapNeeded += eligibleLanes[i].count;
        }

        const projectedCount = bucket.count + appendCapNeeded;
        const shrinkCap = shouldShrinkBucket(bucket, projectedCount, nowMs);
        if (shrinkCap === 0) {
          if (appendIndices.length === 0) {
            // Zero-change fast path: GPU buffers already hold the exact instance data.
            bucket.mesh.visible = bucket.count > 0 && bucketCanShow(bucket);
            return;
          }

          if (projectedCount <= bucket.capacity) {
            // Append-only fast path: copy & bufferSubData ONLY the newly entered/arrived chunks at the tail.
            const prevCount = bucket.count;
            let write = prevCount;
            for (let j = 0; j < appendIndices.length; j++) {
              const idx = appendIndices[j];
              const rec = eligibleRecs[idx];
              const ld = eligibleLanes[idx];
              const added = copyChunkIntoBucket(bucket, rec, ld, write);
              bucket.packedChunks.push(rec);
              bucket.packedSlots.push(rec.chunkSlot);
              bucket.packedCounts.push(added);
              write += added;
            }
            const totalAdded = write - prevCount;
            bucket.count = write;
            bucket.geo.instanceCount = write;
            bucket.mesh.visible = write > 0 && bucketCanShow(bucket);
            if (totalAdded > 0) {
              bucket.geo.boundingBox = bucket.bounds;
              bucket.geo.boundingSphere = bucket.bounds.getBoundingSphere(bucket.sphere);
              markSubRangeDirty(bucket.iPosAttr, prevCount * 3, totalAdded * 3);
              markSubRangeDirty(bucket.iSizeAttr, prevCount * 2, totalAdded * 2);
              markSubRangeDirty(bucket.metaBuf, prevCount * 8, totalAdded * 8);
              markSubRangeDirty(bucket.iSlotAttr, prevCount, totalAdded);
            }
            return;
          }
        }
      }
    }

    if (maxNeeded === 0) {
      bucket.packedChunks.length = 0;
      bucket.packedSlots.length = 0;
      bucket.packedCounts.length = 0;
      bucket.count = 0;
      bucket.geo.instanceCount = 0;
      bucket.mesh.visible = false;
      const shrinkCap = shouldShrinkBucket(bucket, 0, nowMs);
      if (shrinkCap > 0) {
        bucket.underutilizedSinceMs = 0;
        reallocateBucketGeometry(bucket, shrinkCap);
      }
      return;
    }

    if (maxNeeded > bucket.capacity) {
      ensureBucketCapacity(bucket, maxNeeded);
    } else {
      const shrinkCap = shouldShrinkBucket(bucket, maxNeeded, nowMs);
      if (shrinkCap > 0) {
        bucket.underutilizedSinceMs = 0;
        reallocateBucketGeometry(bucket, shrinkCap);
      }
    }
    bucket.bounds.makeEmpty();
    bucket.packedChunks.length = 0;
    bucket.packedSlots.length = 0;
    bucket.packedCounts.length = 0;

    let write = 0;
    for (let i = 0; i < eligibleRecs.length; i++) {
      const rec = eligibleRecs[i];
      const ld = eligibleLanes[i];
      const added = copyChunkIntoBucket(bucket, rec, ld, write);
      bucket.packedChunks.push(rec);
      bucket.packedSlots.push(rec.chunkSlot);
      bucket.packedCounts.push(added);
      write += added;
    }

    bucket.count = write;
    bucket.geo.instanceCount = write;
    bucket.mesh.visible = write > 0 && bucketCanShow(bucket);
    if (write > 0) {
      bucket.geo.boundingBox = bucket.bounds;
      bucket.geo.boundingSphere = bucket.bounds.getBoundingSphere(bucket.sphere);
      bucket.iPosAttr.clearUpdateRanges();
      bucket.iPosAttr.addUpdateRange(0, write * 3);
      bucket.iPosAttr.needsUpdate = true;
      bucket.iSizeAttr.clearUpdateRanges();
      bucket.iSizeAttr.addUpdateRange(0, write * 2);
      bucket.iSizeAttr.needsUpdate = true;
      bucket.metaBuf.clearUpdateRanges();
      bucket.metaBuf.addUpdateRange(0, write * 8);
      bucket.metaBuf.needsUpdate = true;
      bucket.iSlotAttr.clearUpdateRanges();
      bucket.iSlotAttr.addUpdateRange(0, write);
      bucket.iSlotAttr.needsUpdate = true;
    }
  };

  let dirtyFlushScheduled = false;
  let dirtyFlushRaf = 0;
  let flushCursor = 0;
  let lastFrameFlushAt = -Infinity;
  let frameFlushedCount = 0;
  let frameFlushMs = 0;

  const hasDirtyBuckets = (): boolean => {
    for (let i = 0; i < levelBuckets.length; i++) {
      if (levelBuckets[i].dirty) return true;
    }
    return false;
  };

  const armLiveDirtyRaf = () => {
    if (dirtyFlushRaf !== 0 || disposed || typeof requestAnimationFrame !== 'function') return;
    dirtyFlushRaf = requestAnimationFrame(() => {
      dirtyFlushRaf = 0;
      if (disposed || !dirtyFlushScheduled) return;
      flushDirtyBuckets(true);
    });
  };

  const flushDirtyBuckets = (budgeted = false) => {
    dirtyFlushScheduled = false;
    const len = levelBuckets.length;
    if (len === 0) return;
    if (!budgeted) {
      for (let i = 0; i < len; i++) {
        if (levelBuckets[i].dirty) repackBucket(levelBuckets[i]);
      }
      return;
    }
    const startMs = performance.now();
    if (startMs - lastFrameFlushAt >= SAME_FRAME_WINDOW_MS) {
      frameFlushedCount = 0;
      frameFlushMs = 0;
    }
    if (frameFlushedCount >= FLUSH_MAX_BUCKETS || frameFlushMs >= FLUSH_BUDGET_MS) {
      if (hasDirtyBuckets()) {
        dirtyFlushScheduled = true;
        armLiveDirtyRaf();
      }
      return;
    }
    let spent = frameFlushMs;
    for (let step = 0; step < len; step++) {
      const idx = (flushCursor + step) % len;
      const b = levelBuckets[idx];
      if (!b.dirty) continue;
      if (highAglSkipNear && !b.isImpostor && b.level <= 1) {
        b.dirty = false;
        b.mesh.visible = false;
        continue;
      }
      const bStart = performance.now();
      repackBucket(b);
      spent += performance.now() - bStart;
      frameFlushedCount++;
      flushCursor = (idx + 1) % len;
      if (frameFlushedCount >= FLUSH_MAX_BUCKETS || spent >= FLUSH_BUDGET_MS) {
        break;
      }
    }
    frameFlushMs = spent;
    lastFrameFlushAt = performance.now();
    if (hasDirtyBuckets()) {
      dirtyFlushScheduled = true;
      armLiveDirtyRaf();
    }
  };

  const scheduleDirtyFlush = () => {
    if (dirtyFlushScheduled || disposed) return;
    dirtyFlushScheduled = true;
    if (isLiveScene() || activeFastFlight) {
      armLiveDirtyRaf();
      return;
    }
    queueMicrotask(() => {
      if (!dirtyFlushScheduled || disposed) return;
      flushDirtyBuckets(false);
    });
  };

  const revealBakedImpostorBuckets = (applyStreamFade = false) => {
    if (disposed || !impostorAtlas?.isBaked) return;
    if (applyStreamFade && env.uTime) {
      const now = env.uTime.value;
      for (const rec of activeChunks.values()) {
        if (rec.level >= 2 && rec.chunkSlot > 0) {
          rec.fadeStart = now;
          updateChunkSlot(rec.chunkSlot, rec.childMask, now);
        }
      }
    }
    let shadowTouched = false;
    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      if (!b.isImpostor) continue;
      if (b.mesh.parent !== group) group.add(b.mesh);
      const shouldShow = b.count > 0 && bucketCanShow(b);
      if (b.mesh.visible !== shouldShow) {
        b.mesh.visible = shouldShow;
        if (b.isShadow && shouldShow) shadowTouched = true;
      }
    }
    for (let i = 0; i < extraBuckets.length; i++) {
      const b = extraBuckets[i];
      if (!b.isImpostor) continue;
      if (b.mesh.parent !== group) group.add(b.mesh);
      b.mesh.visible = b.count > 0 && bucketCanShow(b);
    }
    if (shadowTouched) {
      pendingShadowNotify = true;
      flushShadowCommit(true);
    }
  };

  let impostorBakeWork: Promise<void> | null = null;
  const ensureImpostorBaked = (
    applyStreamFade = false,
    yieldSlice?: () => Promise<void>,
  ): Promise<void> | null => {
    if (disposed || !impostorAtlas || impostorAtlas.isBaked) return null;
    if (impostorBakeWork) return impostorBakeWork;
    const run = impostorAtlas
      .bakeAsync(yieldSlice ?? (() => yieldFrameWork(4)))
      .then(() => {
        if (impostorAtlas?.isBaked) {
          releaseVoxelTreeTemplateCache();
        }
        revealBakedImpostorBuckets(applyStreamFade || streamFadeEnabled);
      })
      .finally(() => {
        if (impostorBakeWork === run) impostorBakeWork = null;
      });
    impostorBakeWork = run;
    return run;
  };

  function bakeImpostorsAsync(yieldSlice?: () => Promise<void>): Promise<void> {
    if (disposed || !impostorAtlas || impostorAtlas.isBaked) {
      return Promise.resolve();
    }
    return ensureImpostorBaked(true, yieldSlice) ?? Promise.resolve();
  }

  /** Foreground 3D color/depth meshes needed for Frame 1 shader warmup (excludes all impostor & bake shaders). */
  function getOpeningWarmupMeshes(): THREE.Object3D[] {
    if (disposed) return [];
    const out: THREE.Object3D[] = [];
    const seenColor = new Set<string>();
    const seenDepth = new Set<string>();
    const visit = (buckets: readonly PooledBucket[]) => {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (b.isImpostor || (b.isShadow && !shadowLevelAllowed(b.level))) continue;
        const mat = b.mesh.material as THREE.ShaderMaterial;
        const colorKey = mat.customProgramCacheKey?.() ?? mat.uuid;
        const depthMat = b.mesh.userData.depthMaterial as THREE.ShaderMaterial | undefined;
        const depthKey = depthMat ? (depthMat.customProgramCacheKey?.() ?? depthMat.uuid) : '';
        if (b.isShadow) {
          if (depthKey && !seenDepth.has(depthKey)) {
            seenDepth.add(depthKey);
            out.push(b.mesh);
          }
        } else if (!seenColor.has(colorKey)) {
          seenColor.add(colorKey);
          out.push(b.mesh);
        }
      }
    };
    visit(levelBuckets);
    visit(extraBuckets);
    return out;
  }

  /** Impostor color/depth meshes plus the two atlas bake meshes for deferred post-open shader precompilation. */
  function getImpostorWarmupMeshes(): THREE.Object3D[] {
    if (disposed || !impostorAtlas) return [];
    const out: THREE.Object3D[] = [];
    const seenColor = new Set<string>();
    const seenDepth = new Set<string>();
    const shadowCandidates: PooledBucket[] = [];
    const visit = (buckets: readonly PooledBucket[]) => {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (!b.isImpostor) continue;
        if (b.isShadow) {
          if (shadowLevelAllowed(b.level)) shadowCandidates.push(b);
          continue;
        }
        const mat = b.mesh.material as THREE.ShaderMaterial;
        const colorKey = mat.customProgramCacheKey?.() ?? mat.uuid;
        if (!seenColor.has(colorKey)) {
          seenColor.add(colorKey);
          out.push(b.mesh);
        }
      }
    };
    visit(levelBuckets);
    visit(extraBuckets);
    // Prefer L2 shadow buckets (whose `.material` is an impostor color shader and `.userData.depthMaterial`
    // is the impostor depth shader) over L1 shadow buckets (whose `.material` is the depth shader itself).
    shadowCandidates.sort((a, b) => b.level - a.level);
    for (let i = 0; i < shadowCandidates.length; i++) {
      const b = shadowCandidates[i];
      const depthMat = (b.mesh.userData.depthMaterial ?? b.mesh.material) as THREE.ShaderMaterial | undefined;
      const depthKey = depthMat ? (depthMat.customProgramCacheKey?.() ?? depthMat.uuid) : '';
      if (depthKey && !seenDepth.has(depthKey)) {
        seenDepth.add(depthKey);
        out.push(b.mesh);
      }
    }
    const bakeMeshes = impostorAtlas.getBakeWarmupMeshes?.() ?? [];
    for (let i = 0; i < bakeMeshes.length; i++) {
      out.push(bakeMeshes[i]);
    }
    return out;
  }

  const removeActiveRecord = (rec: ChunkRecord) => {
    if (!rec.active) return;
    rec.active = false;
    freeChunkSlot(rec.chunkSlot);
    rec.chunkSlot = 0;
    count -= rec.count;
    activeChunks.delete(rec.key);
    markRecordDirty(rec);
  };

  const addActiveRecord = (rec: ChunkRecord): boolean => {
    let shadowTouched = false;
    if (!rec.active) {
      rec.active = true;
      rec.chunkSlot = allocChunkSlot(rec.childMask, rec.fadeStart);
      if (shadowLevelAllowed(rec.level) && boxInShadow(rec.box) && rec.count > 0) shadowTouched = true;
      count += rec.count;
      activeChunks.set(rec.key, rec);
      markRecordDirty(rec);
    }
    cache.delete(rec.key);
    cache.set(rec.key, rec);
    return shadowTouched;
  };

  const syncActive = (
    eye: { x: number; z: number },
    bearing: number,
    deferFlush = false,
    skipHysteresis = false,
    budgetedFlush = false,
  ) => {
    uForestEye.value.set(eye.x, eye.z);
    maybeRepackExtraForEye(
      eye.x,
      eye.z,
      activeFastFlight ? FAST_FLIGHT_EXTRA_REPACK_MOVE_DIST : EXTRA_REPACK_MOVE_DIST,
    );
    updateNearPacking(eye.x, eye.z);
    syncEye = { x: eye.x, z: eye.z };
    syncBearing = bearing;
    const bounds = hf.bounds;
    const fwdX = Math.sin(bearing * RAD);
    const fwdZ = -Math.cos(bearing * RAD);
    const nextWanted = new Map<string, WantedChunk>();

    for (let l = 0; l < levels.length; l++) {
      if (highAglSkipNear && l <= 1) continue;
      const lv = levels[l];
      const S = lv.chunkSize;
      const rOutMax = lv.outer * 1.1;
      const rInMin = (highAglSkipNear && l === 2) ? 0 : lv.inner * 0.9;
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

    // Retain recently-active clean chunks within a small hysteresis band outside the strict ring so
    // smooth walking appends newly-entered forward chunks without constantly compact-reuploading trailing ones.
    // The vertex shader still enforces exact per-tree inner/outer distance bounds with zero visual overlap.
    if (!skipHysteresis && freeChunkSlots.length >= 64) {
      for (const rec of activeChunks.values()) {
        if (nextActive.has(rec.key) || rec.dirty || !cache.has(rec.key)) continue;
        if (highAglSkipNear && rec.level <= 1) continue;
        const lv = levels[rec.level];
        const keepPad = Math.min(lv.chunkSize * 0.5, HYSTERESIS_RETENTION_PAD_M);
        const dNear = boxDistNear(eye.x, eye.z, rec.box);
        if (dNear >= lv.outer * 1.1 + keepPad) continue;
        const effInner = highAglSkipNear && rec.level === 2 ? 0 : lv.inner;
        const dFar = boxDistFar(eye.x, eye.z, rec.box);
        if (dFar < Math.max(0, effInner * 0.9 - keepPad)) continue;
        nextActive.set(rec.key, rec);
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
    if (!deferFlush) flushDirtyBuckets(budgetedFlush);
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

  const commitChunk = (rec: ChunkRecord, deferFlush = false, coalesceFlush = false) => {
    const prev = cache.get(rec.key);
    if (prev) {
      if (prev.active) removeActiveRecord(prev);
      cachedBytes -= prev.bytes;
      cache.delete(rec.key);
    }
    cache.set(rec.key, rec);
    cachedBytes += rec.bytes;

    let shadowTouched = false;
    if (wantedChunks.has(rec.key)) {
      rec.childMask = computeChildMask(rec);
      rec.fadeStart = !prev && streamFadeEnabled && env.uTime ? env.uTime.value : -100;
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
    if (!deferFlush) {
      if (coalesceFlush) scheduleDirtyFlush();
      else flushDirtyBuckets();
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
  const inFlightChunks = new Map<string, WantedChunk>();
  const invalidatedInFlight = new Set<string>();
  let wakePump: (() => void) | null = null;
  const notifyPump = () => {
    const fn = wakePump;
    wakePump = null;
    fn?.();
  };

  const initialWaiters: { maxPriority: number; resolve: () => void }[] = [];

  const checkInitialWaiters = () => {
    for (let i = initialWaiters.length - 1; i >= 0; i--) {
      const waiter = initialWaiters[i];
      let stillPending =
        (buildingChunk !== null && buildingChunk.priority < waiter.maxPriority) ||
        buildQueue.some((w) => w.priority < waiter.maxPriority);
      if (!stillPending && inFlightChunks.size > 0) {
        for (const w of inFlightChunks.values()) {
          if (w.priority < waiter.maxPriority) {
            stillPending = true;
            break;
          }
        }
      }
      if (!stillPending) {
        if (!disposed) flushDirtyBuckets();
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
    if (buildQueue.length === 0 && inFlightChunks.size === 0) return Promise.resolve();
    const runId = ++pumpRunId;
    let finished = false;
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        await yieldFrameWork(0, undefined, true);
        let sliceStart = performance.now();
        let hadNear = buildQueue.some((w) => w.level <= 1 && w.priority < 2000);

        const hasNearRemaining = () => {
          if (buildQueue.some((w) => w.level <= 1 && w.priority < 2000)) return true;
          for (const w of inFlightChunks.values()) {
            if (w.level <= 1 && w.priority < 2000) return true;
          }
          return false;
        };

        while (runId === pumpRunId && (buildQueue.length > 0 || inFlightChunks.size > 0)) {
          // 1. Dispatch up to MAX_WORKER_IN_FLIGHT (3) concurrent worker jobs for worker-eligible chunks.
          while (workerClient?.available && inFlightChunks.size < MAX_WORKER_IN_FLIGHT && buildQueue.length > 0) {
            let pickIdx = -1;
            for (let i = 0; i < buildQueue.length; i++) {
              const cand = buildQueue[i];
              if (inFlightChunks.has(cand.key)) continue;
              const existing = cache.get(cand.key);
              if (existing && !existing.dirty) continue;
              if (!wantedChunks.has(cand.key)) continue;
              if (workerCanBuild(cand.box)) {
                pickIdx = i;
                break;
              }
            }
            if (pickIdx < 0) break;
            const item = buildQueue.splice(pickIdx, 1)[0];
            inFlightChunks.set(item.key, item);
            const boundsSnap: Box = [...hf.bounds];
            void workerClient
              .buildChunk(item.level, item.cx, item.cz, boundsSnap)
              .then((res) => {
                inFlightChunks.delete(item.key);
                const wasInv = invalidatedInFlight.delete(item.key);
                if (runId !== pumpRunId) {
                  notifyPump();
                  return;
                }
                if (wasInv) {
                  if (wantedChunks.has(item.key)) buildQueue.unshift(item);
                  notifyPump();
                  return;
                }
                if (wantedChunks.has(item.key)) {
                  const rec = finalizeWorkerChunk(res, item.box);
                  commitChunk(rec, false, true);
                  checkInitialWaiters();
                  if (hadNear && !hasNearRemaining()) {
                    hadNear = false;
                    flushShadowCommit(true);
                  }
                }
                notifyPump();
              })
              .catch(() => {
                inFlightChunks.delete(item.key);
                invalidatedInFlight.delete(item.key);
                if (runId === pumpRunId && wantedChunks.has(item.key)) {
                  buildQueue.unshift(item);
                }
                notifyPump();
              });
          }

          // 2. Find next main-thread chunk (either worker unavailable, or chunk outside worker woodland box).
          let nextMainIdx = -1;
          for (let i = 0; i < buildQueue.length; i++) {
            const cand = buildQueue[i];
            if (inFlightChunks.has(cand.key)) continue;
            const existing = cache.get(cand.key);
            if ((existing && !existing.dirty) || !wantedChunks.has(cand.key)) {
              buildQueue.splice(i, 1);
              i--;
              continue;
            }
            if (!workerCanBuild(cand.box)) {
              nextMainIdx = i;
              break;
            }
          }

          if (nextMainIdx < 0) {
            if (inFlightChunks.size === 0) break;
            await new Promise<void>((resolve) => {
              wakePump = resolve;
            });
            sliceStart = performance.now();
            continue;
          }

          const item = buildQueue.splice(nextMainIdx, 1)[0];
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
          commitChunk(rec, false, true);
          checkInitialWaiters();
          if (hadNear && !hasNearRemaining()) {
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
        if (runId === pumpRunId && (mobileSafe || currentQualityTier === 0)) releaseScratch();
        finished = true;
        buildingChunk = null;
        buildingInvalidated = false;
        if (!disposed) flushDirtyBuckets(isLiveScene() || activeFastFlight);
        resolveAllInitialWaiters();
        if (pumpPromise === work) pumpPromise = null;
        if (!disposed && !pumpPromise && (buildQueue.length > 0 || inFlightChunks.size > 0)) {
          void ensurePump();
        }
      }
    })();
    if (!finished) pumpPromise = work;
    return work;
  };

  const applyHighAglSkip = (next: boolean, resync = true) => {
    if (next === highAglSkipNear) return;
    highAglSkipNear = next;
    const l2Mats = levelMaterials[2];
    if (l2Mats && levels[2]) {
      const l2InnerSq = highAglSkipNear ? 0 : levels[2].inner * levels[2].inner;
      for (let i = 0; i < l2Mats.length; i++) {
        const u = l2Mats[i].uniforms;
        if (u.uInnerSq) u.uInnerSq.value = l2InnerSq;
      }
    }
    const extraImpInnerSq = reflectionModeActive || highAglSkipNear ? 0 : extraNearOuter * extraNearOuter;
    for (let i = 0; i < extraImpostorMaterials.length; i++) {
      extraImpostorMaterials[i].uniforms.uInnerSq.value = extraImpInnerSq;
    }
    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      if (b.isImpostor || b.level > 1) continue;
      if (highAglSkipNear) {
        b.mesh.visible = false;
        b.dirty = false;
      } else {
        b.mesh.visible = b.count > 0 && bucketCanShow(b);
      }
    }
    for (let i = 0; i < extraBuckets.length; i++) {
      const b = extraBuckets[i];
      if (b.isImpostor) {
        b.mesh.visible = b.count > 0 && bucketCanShow(b);
      } else {
        b.mesh.visible = highAglSkipNear ? false : (b.count > 0 && bucketCanShow(b));
      }
    }
    if (resync && planted) {
      syncActive(planted.eye, planted.bearing, false, false, isLiveScene() || activeFastFlight);
      if (buildQueue.length > 0 || inFlightChunks.size > 0) void ensurePump();
    }
  };

  function plant(eye: { x: number; z: number }, bearing: number) {
    activeFastFlight = false;
    followFastFlight = false;
    followHighAgl = false;
    applyHighAglSkip(false, false);
    pumpRunId++;
    inFlightChunks.clear();
    invalidatedInFlight.clear();
    notifyPump();
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing, true);
    const bounds = hf.bounds;
    while (buildQueue.length > 0) {
      const item = buildQueue.shift()!;
      const existing = cache.get(item.key);
      if (existing && !existing.dirty) continue;
      const rec = buildChunkSync(levels[item.level], item.cx, item.cz, item.box, bounds);
      commitChunk(rec, true);
    }
    if (mobileSafe || currentQualityTier === 0) releaseScratch();
    flushDirtyBuckets(false);
  }

  function plantAsync(eye: { x: number; z: number }, bearing: number): Promise<void> {
    activeFastFlight = false;
    followFastFlight = false;
    followHighAgl = false;
    applyHighAglSkip(false, false);
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const pumpWork = ensurePump();
    const bakeWork = deferImpostorBakeAfterReady ? null : ensureImpostorBaked();
    if (!bakeWork) return pumpWork;
    return Promise.all([pumpWork, bakeWork]).then(() => {});
  }

  function plantInitialAsync(eye: { x: number; z: number }, bearing: number, maxPriority = 4500): Promise<void> {
    activeFastFlight = false;
    followFastFlight = false;
    followHighAgl = false;
    applyHighAglSkip(false, false);
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const effectiveMaxPriority = deferImpostorBakeAfterReady ? Math.min(maxPriority, 2000) : maxPriority;
    const bakeWork = deferImpostorBakeAfterReady ? null : ensureImpostorBaked();
    let hasPendingNear =
      (buildingChunk !== null && buildingChunk.priority < effectiveMaxPriority) ||
      buildQueue.some((w) => w.priority < effectiveMaxPriority);
    if (!hasPendingNear && inFlightChunks.size > 0) {
      for (const w of inFlightChunks.values()) {
        if (w.priority < effectiveMaxPriority) {
          hasPendingNear = true;
          break;
        }
      }
    }
    const work = ensurePump();
    if (!hasPendingNear) {
      return bakeWork ?? Promise.resolve();
    }
    const nearWork = new Promise<void>((resolve) => {
      initialWaiters.push({ maxPriority: effectiveMaxPriority, resolve });
      void work.then(() => checkInitialWaiters());
    });
    if (!bakeWork) return nearWork;
    return Promise.all([nearWork, bakeWork]).then(() => {});
  }

  const cancelPlant = () => {
    pumpRunId++;
    pumpPromise = null;
    buildQueue = [];
    inFlightChunks.clear();
    invalidatedInFlight.clear();
    notifyPump();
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
    const entry = box
      ? makePhotoSampler({ photo: photoOrSource as HTMLImageElement | ImageBitmap, box, uv })
      : makePhotoSampler(photoOrSource as ForestPhotoSource);
    samplers.push(entry);
    if (workerClient?.available) {
      workerClient.syncPhoto({
        pixels: entry.px,
        width: entry.W,
        height: entry.H,
        box: [entry.x0, entry.z0, entry.x0 + 1 / entry.invW, entry.z0 + 1 / entry.invH],
      });
    }
  };

  const syncWorkerHeightfield = (snapshot: HeightfieldSnapshot, bounds?: Box) => {
    workerClient?.syncHeightfield(snapshot, bounds);
  };

  const syncWorkerWoodland = (
    woodlandGrid: WorkerWoodlandGrid | null,
    nextPhotoFallback?: boolean,
    buildingsBox?: Box | null,
  ) => {
    workerWoodlandBox = woodlandGrid ? woodlandGrid.box : null;
    workerClient?.syncWoodland(woodlandGrid, nextPhotoFallback, buildingsBox);
  };

  const syncWorkerBiome = (biomeGrid: ForestBiome | null) => {
    workerClient?.syncBiome(biomeGrid);
  };

  const syncWorkerPhoto = (photo: ForestPhotoSource) => {
    const entry = makePhotoSampler(photo);
    workerClient?.syncPhoto({
      pixels: entry.px,
      width: entry.W,
      height: entry.H,
      box: [entry.x0, entry.z0, entry.x0 + 1 / entry.invW, entry.z0 + 1 / entry.invH],
    });
  };

  const syncWorkerLandmarks = (sites: readonly WorkerLandmarkSite[]) => {
    workerClient?.syncLandmarks(sites);
  };

  const syncWorkerBuildings = (csr: BuildingMaskCsr | null) => {
    workerClient?.syncBuildings(csr);
  };

  const syncWorkerRoadsAndWater = (roadsAndWater: WorkerRoadsAndWater | null) => {
    workerClient?.syncRoadsAndWater(roadsAndWater);
  };

  const updateCoverage = (
    nextCoverage: (x: number, z: number) => number,
    nextEvergreenAt?: (x: number, z: number) => number | null,
    nextPhotoFallback?: boolean,
    untouchedBox?: Box,
    workerUpdate?: {
      woodlandGrid?: WorkerWoodlandGrid | null;
      biomeGrid?: ForestBiome | null;
      buildingsBox?: Box | null;
    },
  ): Promise<void> => {
    coverageFn = nextCoverage;
    if (nextEvergreenAt !== undefined) evergreenFn = nextEvergreenAt;
    if (nextPhotoFallback !== undefined) photoFallbackFlag = nextPhotoFallback;
    if (workerUpdate) {
      if (workerUpdate.woodlandGrid !== undefined) {
        syncWorkerWoodland(workerUpdate.woodlandGrid, photoFallbackFlag, workerUpdate.buildingsBox);
      }
      if (workerUpdate.biomeGrid !== undefined) {
        syncWorkerBiome(workerUpdate.biomeGrid);
      }
    }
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
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && !isInsideUntouched(buildingChunk.box)) {
      buildingInvalidated = true;
    }
    for (const [key, item] of inFlightChunks) {
      if (!isInsideUntouched(item.box)) invalidatedInFlight.add(key);
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  };

  function follow(
    eye: { x: number; z: number },
    bearing: number,
    flight?: ForestFlightHint | boolean,
  ): Promise<void> | undefined {
    const hint = resolveFlightHint(flight, followHighAgl);
    followFastFlight = hint.fastFlight;
    followHighAgl = hint.highAgl;
    activeFastFlight = hint.fastFlight;
    const prevHighAgl = highAglSkipNear;
    applyHighAglSkip(hint.highAgl, false);

    uForestEye.value.set(eye.x, eye.z);
    maybeRepackExtraForEye(
      eye.x,
      eye.z,
      activeFastFlight ? FAST_FLIGHT_EXTRA_REPACK_MOVE_DIST : EXTRA_REPACK_MOVE_DIST,
    );
    if (!deferImpostorBakeAfterReady && impostorAtlas && !impostorAtlas.isBaked) {
      void ensureImpostorBaked();
    }
    maybeShrinkUnderutilizedBuckets();
    const stepDist = activeFastFlight ? FAST_FLIGHT_STEP_DIST : (quality > 0.75 ? 24 : 32);
    const moved = !syncEye || Math.hypot(eye.x - syncEye.x, eye.z - syncEye.z) >= stepDist;
    const deltaBearing = Math.abs((((bearing - syncBearing) % 360) + 540) % 360 - 180);
    const turned = buildQueue.length > 0 && deltaBearing >= 25;
    if (!moved && !turned && prevHighAgl === highAglSkipNear) {
      if (!highAglSkipNear && Math.hypot(eye.x - nearPackX, eye.z - nearPackZ) >= VIEW_CONE_MOVE_DIST) {
        updateNearPacking(eye.x, eye.z);
        flushDirtyBuckets(isLiveScene() || activeFastFlight);
      }
      return undefined;
    }
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing, false, false, isLiveScene() || activeFastFlight);
    return buildQueue.length > 0 || inFlightChunks.size > 0 ? ensurePump() : undefined;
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
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && touches(buildingChunk.box, buildingChunk.level)) {
      buildingInvalidated = true;
    }
    for (const [key, item] of inFlightChunks) {
      if (touches(item.box, item.level)) invalidatedInFlight.add(key);
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  }

  const applyTierAndMobileConfig = (clamped: number, cacheBytes?: number) => {
    const nextFine = forestFineStep(quality, mobileSafe);
    const fineChanged = nextFine !== fine;
    fine = nextFine;
    levels = forestLevelsForTier(quality, clamped, mobileSafe);
    updateNearPacking(uForestEye.value.x, uForestEye.value.y, true);
    for (let l = 0; l < levels.length; l++) {
      const lv = levels[l];
      const innerSq = (highAglSkipNear && l === 2) ? 0 : lv.inner * lv.inner;
      const outerSq = lv.outer * lv.outer;
      const fallbackInnerSq = lv.fallbackInner * lv.fallbackInner;
      const mats = levelMaterials[l];
      for (let i = 0; i < mats.length; i++) {
        const u = mats[i].uniforms;
        if (u.uInnerSq) u.uInnerSq.value = innerSq;
        if (u.uOuterSq) u.uOuterSq.value = outerSq;
        if (u.uFallbackInnerSq) u.uFallbackInnerSq.value = fallbackInnerSq;
      }
    }

    const nextExtraNearOuter = (mobileSafe || clamped <= 1) ? EXTRA_NEAR_OUTER_MOBILE : EXTRA_NEAR_OUTER_DESKTOP;
    const extraCutoffChanged = nextExtraNearOuter !== extraNearOuter;
    extraNearOuter = nextExtraNearOuter;
    if (impostorAtlas) {
      const extraNearOuterSq = extraNearOuter * extraNearOuter;
      const farOuter = levels[levels.length - 1].outer;
      const farOuterSq = farOuter * farOuter;
      for (let i = 0; i < extra3dMaterials.length; i++) {
        extra3dMaterials[i].uniforms.uOuterSq.value = extraNearOuterSq;
      }
      for (let i = 0; i < extraImpostorMaterials.length; i++) {
        const u = extraImpostorMaterials[i].uniforms;
        u.uInnerSq.value = (reflectionModeActive || highAglSkipNear) ? 0 : extraNearOuterSq;
        u.uOuterSq.value = farOuterSq;
      }
    }

    // Mobile-safe & Tier 0: zero tree shadows; Tier 1: L0 (+ extra close trees) only; Tier 2+: L0 + L1-impostor + L2-impostor.
    const nextMaxShadowLevel = mobileSafe ? -2 : (clamped === 0 ? -2 : clamped === 1 ? 0 : 2);
    const shadowTierChanged = nextMaxShadowLevel !== maxShadowLevel;
    maxShadowLevel = nextMaxShadowLevel;

    maxCacheBytes =
      typeof cacheBytes === 'number' && Number.isFinite(cacheBytes)
        ? Math.max(2 * 1024 * 1024, Math.round(cacheBytes))
        : TIER_CACHE_BYTES[clamped];

    if (fineChanged) {
      releaseScratch();
      pumpRunId++;
      inFlightChunks.clear();
      invalidatedInFlight.clear();
      notifyPump();
      for (const rec of [...activeChunks.values()]) removeActiveRecord(rec);
      cache.clear();
      cachedBytes = 0;
    }

    const extraShadowChanged = Boolean(impostorAtlas && extraCutoffChanged && shadowLevelAllowed(-1));
    if (shadowTierChanged) {
      for (let i = 0; i < levelBuckets.length; i++) {
        if (levelBuckets[i].isShadow) levelBuckets[i].dirty = true;
      }
      pendingShadowNotify = true;
    } else if (extraShadowChanged && extraBuckets.length > 0) {
      pendingShadowNotify = true;
    }
    if (extraBuckets.length > 0 && (shadowTierChanged || (impostorAtlas !== null && extraCutoffChanged))) {
      repackExtraBuckets();
    }

    if (planted) {
      syncActive(planted.eye, planted.bearing, false, true, isLiveScene() || activeFastFlight);
      if (buildQueue.length > 0 || inFlightChunks.size > 0) {
        void ensurePump();
      }
    } else {
      flushDirtyBuckets(false);
      evictLru();
    }

    if (shadowTierChanged || (extraShadowChanged && extraBuckets.length > 0)) {
      flushShadowCommit(true);
    }
    maybeShrinkUnderutilizedBuckets();
  };

  /**
   * Dynamically adapt LOD ring radii, tree shadow casting tier, and chunk cache memory limit
   * to the active adaptive quality tier (0..4) without rebuilding cached chunks.
   */
  function setQualityTier(tier: number, cacheBytes?: number) {
    const clamped = Math.max(0, Math.min(4, Math.round(tier)));
    if (clamped === currentQualityTier) return;
    currentQualityTier = clamped;
    applyTierAndMobileConfig(clamped, cacheBytes);
  }

  /**
   * Toggle mobile-safe forest mode: keeps 3D tree shadows disabled (`maxShadowLevel = -2`),
   * uses mobile-tight ring radii (`MOBILE_TIER_OUTERS`), and switches to a 12 m fine grid.
   */
  function setMobileSafeMode(coarse: boolean) {
    const next = Boolean(coarse);
    if (next === mobileSafe) return;
    mobileSafe = next;
    const effectiveTier = currentQualityTier ?? (quality >= 0.95 ? 3 : quality > 0.75 ? 2 : 1);
    applyTierAndMobileConfig(effectiveTier);
  }

  /**
   * Zero-allocation planar water reflection toggle: hides heavy L0/L1 and 3D extra tree buckets
   * during planar reflection passes while leaving lightweight 4–6 tri L2–L6 and extra impostors visible.
   */
  function setReflectionMode(active: boolean) {
    if (active === reflectionModeActive) return;
    reflectionModeActive = active;
    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      if (b.isShadow || b.level > 1) continue;
      b.mesh.visible = active ? false : b.count > 0 && bucketCanShow(b);
    }
    const extraImpInnerSq = (active || highAglSkipNear) ? 0 : extraNearOuter * extraNearOuter;
    for (let i = 0; i < extraImpostorMaterials.length; i++) {
      extraImpostorMaterials[i].uniforms.uInnerSq.value = extraImpInnerSq;
    }
    for (let i = 0; i < extraBuckets.length; i++) {
      const b = extraBuckets[i];
      if (b.isShadow) continue;
      if (b.isImpostor) {
        b.mesh.visible = b.count > 0 && bucketCanShow(b);
      } else {
        b.mesh.visible = active ? false : b.count > 0 && bucketCanShow(b);
      }
    }
  }

  function setShadowRegion(box: THREE.Box3) {
    shadowBox = [box.min.x, box.min.z, box.max.x, box.max.z];
    for (let i = 0; i < levelBuckets.length; i++) {
      if (levelBuckets[i].isShadow) levelBuckets[i].dirty = true;
    }
    flushDirtyBuckets();
    if (extraBuckets.length > 0) repackExtraBuckets();
  }

  /**
   * Update horizontal frustum-cone culling for Layer-0 color buckets before scene render.
   * Re-checks buckets only when the camera turns > 18°, moves > 48 m (near L0–L2) / > 192 m (far L3–L6),
   * changes FOV, or tilts steep, skipping unchanged buckets and appending newly-entered chunks without full re-uploads.
   * Layer-1 shadow buckets are never cone-culled so off-screen trees continue casting sun shadows into view.
   */
  function updateView(camera: THREE.PerspectiveCamera, flight?: ForestFlightHint | boolean) {
    const hint =
      flight !== undefined
        ? resolveFlightHint(flight, highAglSkipNear)
        : { fastFlight: followFastFlight, highAgl: followHighAgl };
    activeFastFlight = hint.fastFlight;
    applyHighAglSkip(hint.highAgl, true);
    const budgeted = isLiveScene() || hint.fastFlight;

    if (dirtyFlushScheduled) {
      flushDirtyBuckets(budgeted);
    }
    maybeRepackExtraForEye(
      uForestEye.value.x,
      uForestEye.value.y,
      hint.fastFlight ? FAST_FLIGHT_EXTRA_REPACK_MOVE_DIST : EXTRA_REPACK_MOVE_DIST,
    );
    maybeShrinkUnderutilizedBuckets();
    camera.getWorldDirection(viewTmpDir);
    const steep = Math.abs(viewTmpDir.y) > 0.78;
    const hLen = Math.hypot(viewTmpDir.x, viewTmpDir.z);
    const fx = hLen > 1e-4 ? viewTmpDir.x / hLen : viewFwdX;
    const fz = hLen > 1e-4 ? viewTmpDir.z / hLen : viewFwdZ;
    const halfV = (camera.fov * RAD) * 0.5;
    const halfH = Math.atan(Math.tan(halfV) * Math.max(0.5, camera.aspect || 1.6));
    const alpha = Math.min(Math.PI * 0.48, halfH + VIEW_CONE_PAD_RAD);
    const nextSin = Math.sin(alpha);
    const nextCos = Math.cos(alpha);
    const nextX = camera.position.x;
    const nextZ = camera.position.z;
    const nearMoveDist = hint.fastFlight ? FAST_FLIGHT_VIEW_CONE_MOVE_DIST : VIEW_CONE_MOVE_DIST;
    const farMoveDist = hint.fastFlight ? FAST_FLIGHT_VIEW_CONE_FAR_MOVE_DIST : VIEW_CONE_FAR_MOVE_DIST;
    const movedNear = !viewConeActive || Math.hypot(nextX - viewEyeX, nextZ - viewEyeZ) >= nearMoveDist;
    const movedFar = !viewConeActive || Math.hypot(nextX - viewFarEyeX, nextZ - viewFarEyeZ) >= farMoveDist;
    const turned = !viewConeActive || fx * viewFwdX + fz * viewFwdZ < VIEW_CONE_TURN_COS;
    const fovChanged = !viewConeActive || Math.abs(nextCos - viewCosA) > 0.05;
    const steepChanged = !viewConeActive || steep !== viewSteep;
    if (!movedNear && !movedFar && !turned && !fovChanged && !steepChanged) return;
    const updateFar = movedFar || turned || fovChanged || steepChanged;
    viewConeActive = true;
    viewEyeX = nextX;
    viewEyeZ = nextZ;
    if (updateFar) {
      viewFarEyeX = nextX;
      viewFarEyeZ = nextZ;
      viewFwdX = fx;
      viewFwdZ = fz;
      viewSinA = nextSin;
      viewCosA = nextCos;
      viewSteep = steep;
    }
    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      if (highAglSkipNear && !b.isImpostor && b.level <= 1) continue;
      if (!b.isShadow && (updateFar || b.level <= 2)) b.dirty = true;
    }
    flushDirtyBuckets(budgeted);
  }

  function restored() {
    impostorAtlas?.restored();
    chunkMetaTex.needsUpdate = true;
  }

  function dispose() {
    disposed = true;
    dirtyFlushScheduled = false;
    if (dirtyFlushRaf !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(dirtyFlushRaf);
      dirtyFlushRaf = 0;
    }
    cancelPlant();
    releaseScratch();
    workerClient?.dispose();
    workerClient = null;
    for (const rec of cache.values()) {
      if (rec.active) {
        freeChunkSlot(rec.chunkSlot);
        rec.chunkSlot = 0;
        rec.active = false;
      }
    }
    cache.clear();
    activeChunks.clear();
    cachedBytes = 0;

    for (let i = 0; i < levelBuckets.length; i++) {
      const b = levelBuckets[i];
      group.remove(b.mesh);
      disposePooledGeo(b.geo);
    }
    levelBuckets.length = 0;
    bucketLookup.clear();

    for (let i = 0; i < extraBuckets.length; i++) {
      const b = extraBuckets[i];
      group.remove(b.mesh);
      disposePooledGeo(b.geo);
    }
    extraBuckets.length = 0;
    extraTiles.length = 0;
    allWarmupMeshes.length = 0;

    count = 0;
    impostorAtlas?.dispose();
    chunkMetaTex.dispose();
    for (const geo of Object.values(templateGeos)) geo?.dispose();
    for (const geo of l1ShadowCrownGeos.values()) geo.dispose();
    l1ShadowCrownGeos.clear();
    for (const m of colorMaterials.values()) m.dispose();
    for (const m of depthMaterials.values()) m.dispose();
    for (const m of impostorColorMaterials.values()) m.dispose();
    for (const m of impostorDepthMaterials.values()) m.dispose();
    colorMaterials.clear();
    depthMaterials.clear();
    impostorColorMaterials.clear();
    impostorDepthMaterials.clear();
    for (let l = 0; l < levelMaterials.length; l++) levelMaterials[l].length = 0;
    extra3dMaterials.length = 0;
    extraImpostorMaterials.length = 0;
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
    setQualityTier,
    setMobileSafeMode,
    setReflectionMode,
    setShadowRegion,
    updateView,
    setCacheLimit(bytes: number) {
      maxCacheBytes = Math.max(2 * 1024 * 1024, Math.round(bytes));
      evictLru();
    },
    syncWorkerHeightfield,
    syncWorkerWoodland,
    syncWorkerBiome,
    syncWorkerPhoto,
    syncWorkerLandmarks,
    syncWorkerBuildings,
    syncWorkerRoadsAndWater,
    restored,
    dispose,
    getOpeningWarmupMeshes,
    getImpostorWarmupMeshes,
    bakeImpostorsAsync,
    get warmupMeshes(): readonly THREE.Mesh[] { return allWarmupMeshes; },
    get impostorsEnabled() { return impostorAtlas !== null; },
    get impostorsBaked() { return !impostorAtlas || impostorAtlas.isBaked; },
    get workerEnabled() { return Boolean(workerClient?.available); },
    get count() { return count; },
    get cachedBytes() { return cachedBytes; },
    get cachedChunks() { return cache.size; },
    get pendingChunks() { return buildQueue.length + (buildingChunk ? 1 : 0) + inFlightChunks.size; },
  };
}

export type VoxelForestController = ReturnType<typeof createVoxelForest>;
