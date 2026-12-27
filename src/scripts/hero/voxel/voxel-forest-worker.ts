import { Heightfield } from '../heightfield.ts';
import { toLocal, type Box } from '../geo.ts';
import {
  forestFineStep,
  forestLevels,
  woodland,
  seasonalWoodland,
  type ForestLevel,
} from '../forest-layout.ts';
import { fillTreeProfile, standDensity, type TreeProfile } from '../tree-profile.ts';
import { cherryPick, cherryShare } from '../cherry-groves.ts';
import { sampleForestBiome, type ForestBiome } from '../forest-biome.ts';
import { islandMask } from '../island-mask.ts';
import { landmarkClearings } from '../landmark-clearings.ts';
import { createBuildingMaskFromCsr, type BuildingMaskCsr } from '../vegetation-mask.ts';

export const LANE_COUNT = 5; // 0: broadleaf, 1: cedar, 2: sakura upright, 3: sakura weeping, 4: bamboo
export const BYTES_PER_INSTANCE = 24; // 12 (iPos f32x3) + 4 (iSize u16x2) + 8 (iTint u8x4 + iShape u8x4)
export const SCALE_XZ_MAX = 32;
export const SCALE_Y_MAX = 16;
export const INV_SCALE_XZ = 1 / SCALE_XZ_MAX;
export const INV_SCALE_Y = 1 / SCALE_Y_MAX;

// Stand-level conifer radius widens toward broadleaf footprint because each far
// instance represents an entire grove rather than a single narrow cedar trunk.
export const CEDAR_BASE_RADIUS = [2.6, 2.6, 3.0, 3.4, 3.6, 3.7, 3.8] as const;
export const LEVEL_HEIGHT_SCALE = [1.0, 1.02, 1.12, 1.32, 1.62, 2.05, 2.65] as const;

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

export function weepingPick(x: number, z: number): number {
  const s = Math.sin(x * 23.719 + z * 57.331) * 43758.5453;
  return s - Math.floor(s);
}

export function clampU16(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
}

export function clampU8(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}

export function hashCell(x: number, z: number, salt: number): number {
  let n = Math.imul(x, 0x1f1f1f1f) ^ Math.imul(z, 0x6c8e9cf5) ^ salt;
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

export type HeightfieldSnapshot = ReturnType<Heightfield['snapshot']>;

export interface WorkerWoodlandGrid {
  box: Box;
  width: number;
  height: number;
  cells: Uint8Array;
}

export interface WorkerRoadsAndWater {
  /** Bitmask bytes (either raw `size*size/8` or baked `4 + size*size/8` with header). */
  bits: Uint8Array;
  box: Box;
  /** Bitmask resolution (default 2048). */
  size?: number;
}

export interface WorkerPhotoPixels {
  pixels: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  box: Box;
}

export interface WorkerLandmarkSite {
  rings: [number, number][][];
  approaches?: [number, number][][];
}

export interface WorkerTemplateMetric {
  naturalRadius: number;
  naturalHeight: number;
  footingDepthLocal: number;
}

export interface VoxelForestWorkerInputs {
  heightfieldSnapshot: HeightfieldSnapshot;
  /** Optional explicit world bounds override (e.g. regional terrain bounds). */
  bounds?: Box;
  woodlandGrid?: WorkerWoodlandGrid | null;
  /** Optional core buildings box where garden island rings supply coverage = 1. */
  buildingsBox?: Box | null;
  biomeGrid?: ForestBiome | null;
  roadsAndWater?: WorkerRoadsAndWater | null;
  buildingsMaskCsr?: BuildingMaskCsr | null;
  forestPhotos?: readonly WorkerPhotoPixels[];
  islandRings?: readonly Float32Array[];
  landmarkClearings?: readonly WorkerLandmarkSite[];
  /**
   * Optional lightweight main-thread post-filter run on surviving trees returned by the worker
   * (e.g. dynamic runtime closures like `cultivated`, `outerExcluded`, `regionalCity`).
   * If omitted, the full `excluded` predicate passed to `createVoxelForest` is used.
   */
  postFilterExcluded?: (x: number, z: number) => boolean;
}

export interface WorkerInitPayload {
  quality: number;
  photoFallback: boolean;
  templateMetrics: readonly WorkerTemplateMetric[];
  heightfieldSnapshot: HeightfieldSnapshot;
  bounds?: Box;
  woodlandGrid?: WorkerWoodlandGrid | null;
  buildingsBox?: Box | null;
  biomeGrid?: ForestBiome | null;
  roadsAndWater?: WorkerRoadsAndWater | null;
  buildingsMaskCsr?: BuildingMaskCsr | null;
  forestPhotos?: readonly WorkerPhotoPixels[];
  islandRings?: readonly Float32Array[];
  landmarkClearings?: readonly WorkerLandmarkSite[];
}

export interface WorkerChunkLaneResult {
  lane: number;
  pos: Float32Array;
  size: Uint16Array;
  meta: Uint8Array;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

export interface WorkerChunkResult {
  level: number;
  cx: number;
  cz: number;
  lanes: WorkerChunkLaneResult[];
  totalCount: number;
}

export type ForestWorkerRequest =
  | { id: number; kind: 'init'; payload: WorkerInitPayload }
  | { id: number; kind: 'syncHeightfield'; snapshot: HeightfieldSnapshot; bounds?: Box }
  | { id: number; kind: 'syncWoodland'; woodlandGrid: WorkerWoodlandGrid | null; photoFallback?: boolean; buildingsBox?: Box | null }
  | { id: number; kind: 'syncBiome'; biomeGrid: ForestBiome | null }
  | { id: number; kind: 'syncPhoto'; photo: WorkerPhotoPixels }
  | { id: number; kind: 'syncLandmarks'; sites: readonly WorkerLandmarkSite[] }
  | { id: number; kind: 'syncBuildings'; csr: BuildingMaskCsr | null }
  | { id: number; kind: 'syncRoadsAndWater'; roadsAndWater: WorkerRoadsAndWater | null }
  | { id: number; kind: 'buildChunk'; level: number; cx: number; cz: number; bounds: Box };

export type ForestWorkerResponse =
  | { id: number; ok: true }
  | { id: number; result: WorkerChunkResult }
  | { id: number; error: string };

interface PhotoSamplerEntry {
  px: Uint8Array | Uint8ClampedArray;
  W: number;
  H: number;
  x0: number;
  z0: number;
  invW: number;
  invH: number;
}

function makeRoadsWaterPredicate(rw: WorkerRoadsAndWater | null | undefined): ((x: number, z: number) => boolean) | null {
  if (!rw || !rw.bits || rw.bits.length === 0) return null;
  const size = rw.size ?? 2048;
  const expected = (size * size) >>> 3;
  const bits = rw.bits.length === expected + 4 ? rw.bits.subarray(4) : rw.bits;
  if (bits.length < expected) return null;
  const [x0, z0, x1, z1] = rw.box;
  const sx = size / (x1 - x0);
  const sz = size / (z1 - z0);
  return (x: number, z: number) => {
    const ix = Math.floor((x - x0) * sx);
    const iz = Math.floor((z - z0) * sz);
    if (ix < 0 || iz < 0 || ix >= size || iz >= size) return false;
    const bit = iz * size + ix;
    return Boolean(bits[bit >>> 3] & (1 << (bit & 7)));
  };
}

/**
 * Pure, DOM-free forest chunk builder engine shared between `voxel-forest.worker.ts` and Node tests.
 * Produces bit-exact 24-byte/instance buffers matching the main-thread builder in `voxel-trees.ts`.
 */
export function createForestChunkEngine(init: WorkerInitPayload) {
  let hf = Heightfield.fromSnapshot(init.heightfieldSnapshot);
  let boundsOverride: Box | undefined = init.bounds;
  const levels = forestLevels(init.quality);
  const fine = forestFineStep(init.quality);
  const metrics = init.templateMetrics;
  let photoFallbackFlag = init.photoFallback;

  let woodlandGrid: WorkerWoodlandGrid | null = init.woodlandGrid ?? null;
  let buildingsBox: Box | null = init.buildingsBox ?? null;
  let biomeGrid: ForestBiome | null = init.biomeGrid ?? null;
  let roadsWaterFn = makeRoadsWaterPredicate(init.roadsAndWater);
  let buildingsFn = init.buildingsMaskCsr ? createBuildingMaskFromCsr(init.buildingsMaskCsr) : null;
  let islandFn = init.islandRings?.length ? islandMask(init.islandRings as Float32Array[]) : null;
  let landmarksFn = init.landmarkClearings?.length
    ? landmarkClearings(init.landmarkClearings as { rings: [number, number][][]; approaches?: [number, number][][] }[])
    : null;

  const samplers: PhotoSamplerEntry[] = [];
  const pushPhoto = (entry: WorkerPhotoPixels) => {
    const b = entry.box;
    samplers.push({
      px: entry.pixels,
      W: entry.width,
      H: entry.height,
      x0: b[0],
      z0: b[1],
      invW: 1 / (b[2] - b[0]),
      invH: 1 / (b[3] - b[1]),
    });
  };
  if (init.forestPhotos) {
    for (let i = 0; i < init.forestPhotos.length; i++) pushPhoto(init.forestPhotos[i]);
  }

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
  const fallbackRgb = [0, 0, 0];

  const sampleWoodland = (x: number, z: number): number => {
    if (!woodlandGrid) return 0;
    const b = woodlandGrid.box;
    if (x >= b[0] && x < b[2] && z >= b[1] && z < b[3]) {
      const ix = Math.floor(((x - b[0]) * woodlandGrid.width) / (b[2] - b[0]));
      const iz = Math.floor(((z - b[1]) * woodlandGrid.height) / (b[3] - b[1]));
      if (ix >= 0 && iz >= 0 && ix < woodlandGrid.width && iz < woodlandGrid.height) {
        const w = woodlandGrid.cells[iz * woodlandGrid.width + ix] / 255;
        if (w > 0) return w;
      }
      if (
        buildingsBox &&
        islandFn &&
        x >= buildingsBox[0] &&
        x <= buildingsBox[2] &&
        z >= buildingsBox[1] &&
        z <= buildingsBox[3] &&
        islandFn(x, z)
      ) {
        return 1;
      }
    }
    return 0;
  };

  const density = (x: number, z: number): number => {
    const mapped = sampleWoodland(x, z);
    if (mapped || !photoFallbackFlag) return mapped;
    if (!sampleInto(x, z)) return 0;
    fallbackRgb[0] = sampleRgb[0];
    fallbackRgb[1] = sampleRgb[1];
    fallbackRgb[2] = sampleRgb[2];
    const ny = hf.normal(x, z, 10, slopeNormal).y;
    return woodland(fallbackRgb) || seasonalWoodland(fallbackRgb, ny) ? 0.75 : 0;
  };

  const excludedStatic = (x: number, z: number): boolean => {
    if (roadsWaterFn && roadsWaterFn(x, z) && !(islandFn && islandFn(x, z))) return true;
    if (buildingsFn && buildingsFn(x, z)) return true;
    if (landmarksFn && landmarksFn(x, z)) return true;
    return false;
  };

  const MAX_CHUNK_CELLS = 36 * 36;
  const scratchPos = Array.from({ length: LANE_COUNT }, () => new Float32Array(MAX_CHUNK_CELLS * 3));
  const scratchSize = Array.from({ length: LANE_COUNT }, () => new Uint16Array(MAX_CHUNK_CELLS * 2));
  const scratchMeta = Array.from({ length: LANE_COUNT }, () => new Uint8Array(MAX_CHUNK_CELLS * 8));
  const scratchCount = new Int32Array(LANE_COUNT);
  const scratchMinX = new Float64Array(LANE_COUNT);
  const scratchMinY = new Float64Array(LANE_COUNT);
  const scratchMinZ = new Float64Array(LANE_COUNT);
  const scratchMaxX = new Float64Array(LANE_COUNT);
  const scratchMaxY = new Float64Array(LANE_COUNT);
  const scratchMaxZ = new Float64Array(LANE_COUNT);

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

  const populateCell = (x: number, z: number, seed: number, rotIdx: number, lv: ForestLevel) => {
    const cover = density(x, z);
    if (seed >= cover || seed >= cover * (0.55 + 0.45 * standDensity(x, z)) || excludedStatic(x, z)) return;
    const y = hf.height(x, z);
    const evg = biomeGrid ? sampleForestBiome(biomeGrid, x, z) : null;
    let ny = 1;
    let nz = 0;
    if (evg === null) {
      const sn = hf.normal(x, z, 10, slopeNormal);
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

    const metric = metrics[lv.level * LANE_COUNT + lane];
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

    const idx = scratchCount[lane]++;
    const p = scratchPos[lane];
    const p3 = idx * 3;
    const py = y - baseSink;
    p[p3] = x;
    p[p3 + 1] = py;
    p[p3 + 2] = z;

    const scaleXZ = targetRadius / metric.naturalRadius;
    const scaleY = targetHeight / metric.naturalHeight;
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
    m[m8 + 4] = (rotIdx & 3) * 64;
    m[m8 + 5] = clampU8(seed);
    const quantAspect = Math.round(Math.max(0, Math.min(1, aspectNorm)) * 6) / 6;
    m[m8 + 6] = clampU8(quantAspect);
    m[m8 + 7] = clampU8(lane === 1 || lane === 4 ? 0 : scratchProfile.deciduous);

    const extent = targetRadius * 1.45;
    const minY = py - metric.footingDepthLocal * scaleY;
    const maxY = py + targetHeight * 1.25;
    if (x - extent < scratchMinX[lane]) scratchMinX[lane] = x - extent;
    if (minY < scratchMinY[lane]) scratchMinY[lane] = minY;
    if (z - extent < scratchMinZ[lane]) scratchMinZ[lane] = z - extent;
    if (x + extent > scratchMaxX[lane]) scratchMaxX[lane] = x + extent;
    if (maxY > scratchMaxY[lane]) scratchMaxY[lane] = maxY;
    if (z + extent > scratchMaxZ[lane]) scratchMaxZ[lane] = z + extent;
  };

  return {
    syncHeightfield(snapshot: HeightfieldSnapshot, bounds?: Box) {
      hf = Heightfield.fromSnapshot(snapshot);
      if (bounds) boundsOverride = bounds;
    },
    syncWoodland(nextGrid: WorkerWoodlandGrid | null, nextPhotoFallback?: boolean, nextBuildingsBox?: Box | null) {
      woodlandGrid = nextGrid;
      if (nextPhotoFallback !== undefined) photoFallbackFlag = nextPhotoFallback;
      if (nextBuildingsBox !== undefined) buildingsBox = nextBuildingsBox;
    },
    syncBiome(nextBiome: ForestBiome | null) {
      biomeGrid = nextBiome;
    },
    syncPhoto(photo: WorkerPhotoPixels) {
      pushPhoto(photo);
    },
    syncLandmarks(sites: readonly WorkerLandmarkSite[]) {
      landmarksFn = sites.length
        ? landmarkClearings(sites as { rings: [number, number][][]; approaches?: [number, number][][] }[])
        : null;
    },
    syncBuildings(csr: BuildingMaskCsr | null) {
      buildingsFn = csr ? createBuildingMaskFromCsr(csr) : null;
    },
    syncRoadsAndWater(rw: WorkerRoadsAndWater | null) {
      roadsWaterFn = makeRoadsWaterPredicate(rw);
    },
    buildChunk(level: number, cx: number, cz: number, bounds?: Box): WorkerChunkResult {
      for (let lane = 0; lane < LANE_COUNT; lane++) {
        scratchCount[lane] = 0;
        scratchMinX[lane] = Infinity;
        scratchMinY[lane] = Infinity;
        scratchMinZ[lane] = Infinity;
        scratchMaxX[lane] = -Infinity;
        scratchMaxY[lane] = -Infinity;
        scratchMaxZ[lane] = -Infinity;
      }
      const lv = levels[level];
      const b = bounds ?? boundsOverride ?? hf.bounds;
      const b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3];
      const cellsPerSide = Math.round(lv.chunkSize / lv.step);
      const i0 = cx * cellsPerSide;
      const j0 = cz * cellsPerSide;
      const i1 = i0 + cellsPerSide;
      const j1 = j0 + cellsPerSide;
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

      const lanes: WorkerChunkLaneResult[] = [];
      let totalCount = 0;
      for (let lane = 0; lane < LANE_COUNT; lane++) {
        const n = scratchCount[lane];
        if (n === 0) continue;
        lanes.push({
          lane,
          pos: scratchPos[lane].slice(0, n * 3),
          size: scratchSize[lane].slice(0, n * 2),
          meta: scratchMeta[lane].slice(0, n * 8),
          minX: scratchMinX[lane],
          minY: scratchMinY[lane],
          minZ: scratchMinZ[lane],
          maxX: scratchMaxX[lane],
          maxY: scratchMaxY[lane],
          maxZ: scratchMaxZ[lane],
          count: n,
        });
        totalCount += n;
      }
      return { level, cx, cz, lanes, totalCount };
    },
  };
}

type PendingJob = { resolve: (value: unknown) => void; reject: (err: Error) => void };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ForestWorkerCall = DistributiveOmit<ForestWorkerRequest, 'id'>;

export interface VoxelForestWorkerClient {
  readonly available: boolean;
  syncHeightfield(snapshot: HeightfieldSnapshot, bounds?: Box): void;
  syncWoodland(woodlandGrid: WorkerWoodlandGrid | null, photoFallback?: boolean, buildingsBox?: Box | null): void;
  syncBiome(biomeGrid: ForestBiome | null): void;
  syncPhoto(photo: WorkerPhotoPixels): void;
  syncLandmarks(sites: readonly WorkerLandmarkSite[]): void;
  syncBuildings(csr: BuildingMaskCsr | null): void;
  syncRoadsAndWater(roadsAndWater: WorkerRoadsAndWater | null): void;
  buildChunk(level: number, cx: number, cz: number, bounds: Box): Promise<WorkerChunkResult>;
  dispose(): void;
}

/**
 * Main-thread client for `voxel-forest.worker.ts`, following the `startup-geometry.ts` pattern.
 * Gracefully reports `available === false` when `Worker` is unavailable (e.g. Node `--test`).
 */
export function createVoxelForestWorker(init: WorkerInitPayload): VoxelForestWorkerClient {
  let worker: Worker | null = null;
  let nextId = 0;
  const pending = new Map<number, PendingJob>();

  const failAll = (reason: string) => {
    worker?.terminate();
    worker = null;
    for (const job of pending.values()) job.reject(new Error(reason));
    pending.clear();
  };

  if (typeof window !== 'undefined' && typeof Worker === 'function') {
    try {
      worker = new Worker(new URL('./voxel-forest.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<ForestWorkerResponse>) => {
        const job = pending.get(data.id);
        if (!job) return;
        pending.delete(data.id);
        if ('error' in data) job.reject(new Error(data.error));
        else if ('result' in data) job.resolve(data.result);
        else job.resolve(data.ok);
      };
      worker.onerror = () => failAll('Voxel forest worker error');
      worker.onmessageerror = () => failAll('Voxel forest worker message error');
      const initId = ++nextId;
      pending.set(initId, { resolve: () => {}, reject: () => {} });
      worker.postMessage({ id: initId, kind: 'init', payload: init } satisfies ForestWorkerRequest);
    } catch {
      worker = null;
    }
  }

  const call = <T>(req: ForestWorkerCall): Promise<T> => {
    if (!worker) return Promise.reject(new Error('Voxel forest worker unavailable'));
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        worker!.postMessage({ ...req, id });
      } catch (err) {
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const fire = (req: ForestWorkerCall) => {
    if (!worker) return;
    void call(req).catch(() => {});
  };

  return {
    get available() {
      return worker !== null;
    },
    syncHeightfield(snapshot, bounds) {
      fire({ kind: 'syncHeightfield', snapshot, bounds });
    },
    syncWoodland(woodlandGrid, photoFallback, buildingsBox) {
      fire({ kind: 'syncWoodland', woodlandGrid, photoFallback, buildingsBox });
    },
    syncBiome(biomeGrid) {
      fire({ kind: 'syncBiome', biomeGrid });
    },
    syncPhoto(photo) {
      fire({ kind: 'syncPhoto', photo });
    },
    syncLandmarks(sites) {
      fire({ kind: 'syncLandmarks', sites });
    },
    syncBuildings(csr) {
      fire({ kind: 'syncBuildings', csr });
    },
    syncRoadsAndWater(roadsAndWater) {
      fire({ kind: 'syncRoadsAndWater', roadsAndWater });
    },
    buildChunk(level, cx, cz, bounds) {
      return call<WorkerChunkResult>({ kind: 'buildChunk', level, cx, cz, bounds });
    },
    dispose() {
      failAll('Voxel forest worker disposed');
    },
  };
}
