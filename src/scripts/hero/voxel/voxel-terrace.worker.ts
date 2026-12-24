import { BAY_HANDOFF, toLocal, type Box } from '../geo.ts';
import { Heightfield } from '../heightfield.ts';
import { createKamoChannel, type KamoChannel } from '../kamo-channel.ts';
import { LINE, type LineFeature } from '../lines-data.ts';
import { hash1, smoothstep } from '../util.ts';
import { isHistoricCobbleZone, VOXEL_ROAD_WIDTH } from './voxel-roads.ts';
import { DEFAULT_VOXEL_AO_CURVE, VoxelPalette, voxelCornerOcclusion } from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';

/** Daimonji-yama fire-bed strokes in local Kyoto metres (matches `daimonji.ts`). */
export const DAIMONJI_CENTER = toLocal(35.0230738, 135.804312);
const DAIMONJI_OFFSETS = [
  [[5, -42], [5, 42]],
  [[45, -12], [3, 0]],
  [[3, 0], [-70, -72]],
  [[3, 4], [-105, 58]],
] as const;
export const DAIMONJI_STROKES = DAIMONJI_OFFSETS.map(
  ([a, b]) =>
    [
      DAIMONJI_CENTER.x + a[0],
      DAIMONJI_CENTER.z + a[1],
      DAIMONJI_CENTER.x + b[0],
      DAIMONJI_CENTER.z + b[1],
    ] as const,
);

export const KINKAKU_LOCAL = toLocal(35.0395092, 135.7284548);
export const KIYOMIZU_LOCAL = toLocal(34.9946668, 135.7849382);

export interface TerraceRingConfig {
  readonly index: 0 | 1 | 2;
  /** Horizontal cell size in metres (`4`, `8`, `16`). */
  readonly cellSize: number;
  /** Vertical terrace step height in metres (`0.75`, `1.5`, `2.5`). */
  readonly stepY: number;
  /** Inner square Chebyshev half-extent in metres (multiples of 16 m for zero-crack nesting). */
  readonly innerHalf: number;
  /** Outer half-extent in metres (`384`, `896`, `1552`). */
  readonly outerHalf: number;
  /** Whether to clip the outer boundary radially (`r <= outerRadius`). */
  readonly circularOuter: boolean;
  /** Start radius of smooth outer skirt blend to continuous base terrain (Ring 2 only). */
  readonly blendStart: number;
  /** End radius of smooth outer skirt blend to continuous base terrain (Ring 2 only). */
  readonly blendEnd: number;
  /** Protective downward vertical skirt depth at ring boundaries in metres. */
  readonly skirtDepth: number;
}

/**
 * 3-ring camera-following stepped voxel terrain shell out to ~1550 m:
 * - Ring 0 (`0..384 m`): 4 m cells, 0.75 m vertical steps
 * - Ring 1 (`384..896 m`): 8 m cells, 1.5 m vertical steps
 * - Ring 2 (`896..1552 m`): 16 m cells, 2.5 m vertical steps, smooth outer 180 m blend (`1370..1550 m`)
 */
export const TERRACE_RINGS: readonly [TerraceRingConfig, TerraceRingConfig, TerraceRingConfig] = [
  {
    index: 0,
    cellSize: 4,
    stepY: 0.75,
    innerHalf: 0,
    outerHalf: 384,
    circularOuter: false,
    blendStart: 1370,
    blendEnd: 1550,
    skirtDepth: 1.8,
  },
  {
    index: 1,
    cellSize: 8,
    stepY: 1.5,
    innerHalf: 384,
    outerHalf: 896,
    circularOuter: false,
    blendStart: 1370,
    blendEnd: 1550,
    skirtDepth: 2.8,
  },
  {
    index: 2,
    cellSize: 16,
    stepY: 2.5,
    innerHalf: 896,
    outerHalf: 1552,
    circularOuter: true,
    blendStart: 1370,
    blendEnd: 1550,
    skirtDepth: 3.8,
  },
] as const;

/**
 * Compact 2-ring stepped voxel terrain shell for Mobile Tier 0-1:
 * drops Ring 2 (896..1552 m) and uses coarser 8 m / 16 m cells for Ring 0/1,
 * cutting terrace mesh GPU VBO by ~65-75% while preserving a smooth outer skirt blend.
 */
export const TERRACE_RINGS_LITE: readonly [TerraceRingConfig, TerraceRingConfig] = [
  {
    index: 0,
    cellSize: 8,
    stepY: 1.5,
    innerHalf: 0,
    outerHalf: 384,
    circularOuter: false,
    blendStart: 750,
    blendEnd: 896,
    skirtDepth: 2.2,
  },
  {
    index: 1,
    cellSize: 16,
    stepY: 2.5,
    innerHalf: 384,
    outerHalf: 896,
    circularOuter: true,
    blendStart: 750,
    blendEnd: 896,
    skirtDepth: 3.2,
  },
] as const;

export function terraceRingsForMode(lite: boolean): readonly TerraceRingConfig[] {
  return lite ? TERRACE_RINGS_LITE : TERRACE_RINGS;
}

export type ChannelLike = Pick<KamoChannel, 'contains' | 'level'> &
  Partial<Pick<KamoChannel, 'surface' | 'inBounds' | 'box'>>;

export type HeightfieldLike = Pick<Heightfield, 'height' | 'bounds'>;

/** Snap camera eye `(x, z)` to the 16 m world grid so all 3 rings stay 100% world-locked without swimming. */
export function snapTerraceAnchor(x: number, z: number): { x: number; z: number } {
  return {
    x: Math.round(x / 16) * 16,
    z: Math.round(z / 16) * 16,
  };
}

/** Compute the radial elevation offset (`+0.12 m` near camera, tapering smoothly to `-0.15 m` at `1550 m`). */
export function terraceRadialOffset(radialDist: number, outerRadius = 1550): number {
  if (radialDist <= 384) return 0.12;
  if (radialDist >= outerRadius) return -0.15;
  const t = smoothstep(384, outerRadius, radialDist);
  return 0.12 + (-0.15 - 0.12) * t;
}

/** Constant level shelf offset per ring so coplanar treads merge cleanly with zero sub-millimetre micro-risers. */
export function ringShelfOffset(ring: Pick<TerraceRingConfig, 'cellSize'>): number {
  return ring.cellSize <= 4 ? 0.12 : ring.cellSize <= 8 ? 0.06 : 0.0;
}

export interface TerraceCellSample {
  height: number;
  baseY: number;
  wet: boolean;
}

/**
 * Evaluate the stepped 3D voxel terrace elevation for a cell centered at `(wx, wz)` with half-size `halfCell`.
 * - Depresses river cells (`channel.contains`) strictly below `channel.level(wz) - 0.8 m` (zero water z-fighting!).
 * - Quantizes dry land downward to `stepY` increments plus `ringShelfOffset(ring)`.
 * - Blends smoothly over Ring 2's outer 180 m skirt (`1370..1550 m`) back to `baseY - 0.15 m` (zero seam!).
 */
export function sampleTerraceCellHeight(
  hf: Pick<Heightfield, 'height'>,
  wx: number,
  wz: number,
  radialDist: number,
  ring: Pick<TerraceRingConfig, 'cellSize' | 'stepY' | 'circularOuter' | 'blendStart' | 'blendEnd'>,
  channel?: ChannelLike,
): TerraceCellSample {
  const baseY = hf.height(wx, wz);
  const h = ring.cellSize * 0.65;
  let wet = false;
  if (channel) {
    const cBox = channel.box;
    const maybeInBox =
      !cBox ||
      (wx + h >= cBox[0] && wx - h <= cBox[2] && wz + h >= cBox[1] && wz - h <= cBox[3]);
    if (maybeInBox) {
      wet =
        channel.contains(wx, wz) ||
        channel.contains(wx - h, wz - h) ||
        channel.contains(wx + h, wz - h) ||
        channel.contains(wx - h, wz + h) ||
        channel.contains(wx + h, wz + h);
    }
  }

  if (wet && channel) {
    const levelY = channel.level(wz);
    const surfY = typeof channel.surface === 'function' ? Math.min(levelY, channel.surface(wx, wz, baseY)) : levelY;
    const waterCeil = Math.min(levelY, surfY) - 1.15;
    const steppedBed = Math.floor(waterCeil / ring.stepY) * ring.stepY;
    return {
      height: Math.min(steppedBed, waterCeil),
      baseY,
      wet: true,
    };
  }

  const offset = ringShelfOffset(ring);
  const steppedY = Math.floor(baseY / ring.stepY) * ring.stepY + offset;

  if (ring.circularOuter && radialDist > ring.blendStart) {
    const blend = smoothstep(ring.blendStart, ring.blendEnd, radialDist);
    const targetContinuous = baseY - 0.15;
    return {
      height: steppedY + (targetContinuous - steppedY) * blend,
      baseY,
      wet: false,
    };
  }

  return {
    height: steppedY,
    baseY,
    wet: false,
  };
}

/** Shared static palette for all 3D terraced terrain rings. */
interface TerrainShellPalette {
  readonly palette: VoxelPalette;
  readonly urbanDark: number;
  readonly urbanMid: number;
  readonly urbanWarm: number;
  readonly gardenMoss: number;
  readonly hillMoss: number;
  readonly broadleaf0: number;
  readonly broadleaf1: number;
  readonly cedar0: number;
  readonly cedar1: number;
  readonly cedar2: number;
  readonly fireBed: number;
  readonly riverStoneLight: number;
  readonly riverStoneDark: number;
  readonly riverMoss: number;
  readonly riverGravel: number;
  readonly cliffEarth: number;
  readonly cliffRock: number;
  readonly urbanRetaining: number;
  readonly asphalt: number;
  readonly cobbleRoad: number;
}

let cachedShellPalette: TerrainShellPalette | null = null;

function getTerrainShellPalette(): TerrainShellPalette {
  if (cachedShellPalette) return cachedShellPalette;
  const palette = new VoxelPalette();
  const add = (rgb: LinearRGB) => palette.add({ rgb, emit: 0 });
  cachedShellPalette = {
    palette,
    urbanDark: add([0.068, 0.065, 0.062]),
    urbanMid: add([0.088, 0.083, 0.076]),
    urbanWarm: add([0.112, 0.103, 0.091]),
    gardenMoss: add([0.056, 0.115, 0.042]),
    hillMoss: add([0.068, 0.145, 0.045]),
    broadleaf0: add(VOXEL_PALETTE.broadleaf[0]),
    broadleaf1: add(VOXEL_PALETTE.broadleaf[1]),
    cedar0: add(VOXEL_PALETTE.cedar[0]),
    cedar1: add(VOXEL_PALETTE.cedar[1]),
    cedar2: add(VOXEL_PALETTE.cedar[2]),
    fireBed: add([0.184, 0.152, 0.088]),
    riverStoneLight: add(VOXEL_PALETTE.riverStoneLight),
    riverStoneDark: add(VOXEL_PALETTE.riverStoneDark),
    riverMoss: add(VOXEL_PALETTE.riverMoss),
    riverGravel: add(VOXEL_PALETTE.riverGravel),
    cliffEarth: add([0.072, 0.054, 0.036]),
    cliffRock: add([0.118, 0.112, 0.102]),
    urbanRetaining: add([0.142, 0.136, 0.124]),
    asphalt: add(VOXEL_PALETTE.asphalt),
    cobbleRoad: add(VOXEL_PALETTE.cobble[1]),
  };
  return cachedShellPalette;
}

export interface RoadCellBitfield {
  readonly minGx: number;
  readonly minGz: number;
  readonly cols: number;
  readonly rows: number;
  readonly bits: Uint8Array;
  readonly count: number;
}

export type RoadCellLookup = RoadCellBitfield | ReadonlySet<number>;

const ROAD_CELL_METRES = 4;
const MAX_ROAD_BITFIELD_CELLS = 64_000_000;
const roadCellKey = (gx: number, gz: number): number => ((gx + 32768) << 16) ^ (gz + 32768);

/** O(1) bounds-checked bit test for a 4 m road grid cell `(gx, gz)` in a compact `RoadCellBitfield`. */
export function hasRoadCell(cells: RoadCellBitfield | null | undefined, gx: number, gz: number): boolean {
  if (!cells || cells.count === 0) return false;
  const lx = gx - cells.minGx;
  const lz = gz - cells.minGz;
  if (lx < 0 || lx >= cells.cols || lz < 0 || lz >= cells.rows) return false;
  const bit = lz * cells.cols + lx;
  return (cells.bits[bit >>> 3] & (1 << (bit & 7))) !== 0;
}

/**
 * Compact 4 m rasterized bitfield of Kyoto road corridors (~1.4 MB Uint8Array vs 30-80 MB JS Set)
 * for crisp dark voxel asphalt & unburied 3D crosswalks.
 */
export function buildRoadCellSet(lines: readonly LineFeature[]): RoadCellBitfield {
  let minGx = Infinity;
  let minGz = Infinity;
  let maxGx = -Infinity;
  let maxGz = -Infinity;

  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1 || rank >= VOXEL_ROAD_WIDTH.length) continue;
    const halfW = VOXEL_ROAD_WIDTH[rank] * 0.5 + 1.2;
    const radCells = Math.max(1, Math.ceil(halfW / ROAD_CELL_METRES));
    const pts = f.pts;
    for (let k = 0; k < pts.length - 1; k += 2) {
      const px = pts[k];
      const pz = pts[k + 1];
      if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;
      const gx = Math.floor(px / ROAD_CELL_METRES);
      const gz = Math.floor(pz / ROAD_CELL_METRES);
      if (gx - radCells < minGx) minGx = gx - radCells;
      if (gx + radCells > maxGx) maxGx = gx + radCells;
      if (gz - radCells < minGz) minGz = gz - radCells;
      if (gz + radCells > maxGz) maxGz = gz + radCells;
    }
  }

  if (!Number.isFinite(minGx) || minGx > maxGx || minGz > maxGz) {
    return { minGx: 0, minGz: 0, cols: 0, rows: 0, bits: new Uint8Array(0), count: 0 };
  }

  let cols = maxGx - minGx + 1;
  let rows = maxGz - minGz + 1;
  if (cols * rows > MAX_ROAD_BITFIELD_CELLS) {
    // Clamp extreme outlier coordinates to standard Kyoto road bounds [-9500..5000] x [-7500..6500].
    minGx = Math.floor(-9500 / ROAD_CELL_METRES);
    maxGx = Math.ceil(5000 / ROAD_CELL_METRES);
    minGz = Math.floor(-7500 / ROAD_CELL_METRES);
    maxGz = Math.ceil(6500 / ROAD_CELL_METRES);
    cols = maxGx - minGx + 1;
    rows = maxGz - minGz + 1;
  }

  const bits = new Uint8Array((cols * rows + 7) >>> 3);
  let count = 0;

  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1 || rank >= VOXEL_ROAD_WIDTH.length) continue;
    const halfW = VOXEL_ROAD_WIDTH[rank] * 0.5 + 1.2;
    const radCells = Math.max(1, Math.ceil(halfW / ROAD_CELL_METRES));
    const thresh2 = (halfW + 1.4) * (halfW + 1.4);
    const pts = f.pts;
    for (let k = 0; k < pts.length - 2; k += 2) {
      const ax = pts[k], az = pts[k + 1], bx = pts[k + 2], bz = pts[k + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5) continue;
      const steps = Math.max(1, Math.ceil(len / (ROAD_CELL_METRES * 0.65)));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const px = ax + (bx - ax) * t;
        const pz = az + (bz - az) * t;
        const cgx = Math.floor(px / ROAD_CELL_METRES);
        const cgz = Math.floor(pz / ROAD_CELL_METRES);
        for (let oz = -radCells; oz <= radCells; oz++) {
          const gz = cgz + oz;
          const lz = gz - minGz;
          if (lz < 0 || lz >= rows) continue;
          const cz = (gz + 0.5) * ROAD_CELL_METRES;
          const dz = cz - pz;
          const dz2 = dz * dz;
          if (dz2 > thresh2) continue;
          const rowBit = lz * cols;
          for (let ox = -radCells; ox <= radCells; ox++) {
            const gx = cgx + ox;
            const lx = gx - minGx;
            if (lx < 0 || lx >= cols) continue;
            const cx = (gx + 0.5) * ROAD_CELL_METRES;
            const dx = cx - px;
            if (dx * dx + dz2 <= thresh2) {
              const bit = rowBit + lx;
              const byteIdx = bit >>> 3;
              const mask = 1 << (bit & 7);
              if ((bits[byteIdx] & mask) === 0) {
                bits[byteIdx] |= mask;
                count++;
              }
            }
          }
        }
      }
    }
  }
  return { minGx, minGz, cols, rows, bits, count };
}

function isRoadCellAt(roadCells: RoadCellLookup | null | undefined, wx: number, wz: number): boolean {
  if (!roadCells) return false;
  const gx = Math.floor(wx / ROAD_CELL_METRES);
  const gz = Math.floor(wz / ROAD_CELL_METRES);
  if ('bits' in roadCells) {
    return hasRoadCell(roadCells, gx, gz);
  }
  if (roadCells.size === 0) return false;
  return roadCells.has(roadCellKey(gx, gz));
}

function pointToSegmentDistSq(px: number, pz: number, s: readonly [number, number, number, number]): number {
  const dx = s[2] - s[0];
  const dz = s[3] - s[1];
  const len2 = dx * dx + dz * dz;
  if (len2 <= 1e-6) return (px - s[0]) ** 2 + (pz - s[1]) ** 2;
  const t = Math.max(0, Math.min(1, ((px - s[0]) * dx + (pz - s[1]) * dz) / len2));
  const qx = s[0] + dx * t;
  const qz = s[1] + dz * t;
  return (px - qx) ** 2 + (pz - qz) ** 2;
}

function inDaimonjiStroke(wx: number, wz: number): boolean {
  if (Math.abs(wx - DAIMONJI_CENTER.x) > 160 || Math.abs(wz - DAIMONJI_CENTER.z) > 160) return false;
  for (let i = 0; i < DAIMONJI_STROKES.length; i++) {
    if (pointToSegmentDistSq(wx, wz, DAIMONJI_STROKES[i]) <= 49) return true;
  }
  return false;
}

/** Optional CPU woodland coverage sampler extracted from `setWoodland(texture, box)` when backing pixels exist. */
export interface WoodlandCpuSampler {
  box: Box;
  width: number;
  height: number;
  stride: number;
  data: Uint8Array;
}

function sampleWoodlandCpu(sampler: WoodlandCpuSampler | null | undefined, wx: number, wz: number): number {
  if (!sampler) return -1;
  const [x0, z0, x1, z1] = sampler.box;
  if (wx <= x0 || wx >= x1 || wz <= z0 || wz >= z1) return 0;
  const u = (wx - x0) / (x1 - x0);
  const v = (wz - z0) / (z1 - z0);
  const ix = Math.max(0, Math.min(sampler.width - 1, Math.floor(u * sampler.width)));
  const iy = Math.max(0, Math.min(sampler.height - 1, Math.floor(v * sampler.height)));
  return sampler.data[(iy * sampler.width + ix) * sampler.stride] / 255;
}

/** Deterministic spatial biome noise on coarse 32 m patches so Greedy Meshing merges wide runs of treads. */
function patchNoise(wx: number, wz: number, scaleMeters: number, seedOffset: number): number {
  const gx = Math.floor(wx / scaleMeters);
  const gz = Math.floor(wz / scaleMeters);
  return hash1(((gx * 73856093) ^ (gz * 19349663) ^ seedOffset) | 0);
}

function classifyTerraceMaterials(
  sp: TerrainShellPalette,
  wx: number,
  wz: number,
  baseY: number,
  slope: number,
  wet: boolean,
  bankDist: 0 | 1 | 2 | 3,
  waterLevelAboveBase: number,
  woodlandCov: number,
): { treadMat: number; riserMat: number } {
  // 1. Kamo River submerged bed & flanking Kyoto stone masonry embankments
  if (wet) {
    const h = patchNoise(wx, wz, 8, 911);
    const mat = h < 0.35 ? sp.riverMoss : sp.riverStoneDark;
    return { treadMat: mat, riserMat: sp.riverStoneDark };
  }
  if (bankDist >= 1 && bankDist <= 4) {
    const aboveWater = -waterLevelAboveBase;
    const courseParity = (Math.floor(wx / 8) + Math.floor(wz / 8)) & 1;
    const stoneTread = courseParity === 0 ? sp.riverStoneLight : sp.riverStoneDark;
    const stoneRiser = courseParity === 0 ? sp.riverStoneDark : sp.riverStoneLight;
    if (bankDist === 1 && aboveWater < 0.75) {
      return { treadMat: sp.riverGravel, riserMat: stoneRiser };
    }
    if (bankDist === 1 && aboveWater < 1.15) {
      return { treadMat: sp.riverMoss, riserMat: stoneRiser };
    }
    return { treadMat: stoneTread, riserMat: stoneRiser };
  }

  // 2. Iconic Daimonji fire-bed mown grass strips
  if (inDaimonjiStroke(wx, wz)) {
    return { treadMat: sp.fireBed, riserMat: sp.cliffEarth };
  }

  // 3. Temple garden moss grounds (Kinkaku-ji, Kiyomizu-dera precincts)
  const nearTemple =
    (wx - KINKAKU_LOCAL.x) ** 2 + (wz - KINKAKU_LOCAL.z) ** 2 < 210 * 210 ||
    (wx - KIYOMIZU_LOCAL.x) ** 2 + (wz - KIYOMIZU_LOCAL.z) ** 2 < 190 * 190;
  if (nearTemple && slope < 0.22) {
    return { treadMat: sp.gardenMoss, riserMat: sp.riverStoneDark };
  }

  // 4. Forested hillsides & mountains vs Kyoto urban basin
  const isWooded =
    woodlandCov >= 0
      ? woodlandCov > 0.28 || (baseY > 98 && slope > 0.11)
      : baseY > 82 || slope > 0.115 || (baseY > 64 && slope > 0.065);

  if (isWooded) {
    const grove = patchNoise(wx, wz, 48, 313);
    const fine = patchNoise(wx, wz, 24, 733);
    const riser = slope > 0.42 ? sp.cliffRock : sp.cliffEarth;
    if (baseY > 210 || grove > 0.58) {
      // Kitayama / Higashiyama cedar stands
      const tread = fine < 0.34 ? sp.cedar0 : fine < 0.74 ? sp.cedar1 : sp.cedar2;
      return { treadMat: tread, riserMat: riser };
    }
    // Lower mossy broadleaf slopes
    const tread = fine < 0.32 ? sp.gardenMoss : fine < 0.68 ? sp.broadleaf0 : sp.broadleaf1;
    return { treadMat: tread, riserMat: riser };
  }

  // Foothill transition / parks
  if (slope > 0.055 || baseY > 68) {
    const n = patchNoise(wx, wz, 32, 557);
    return {
      treadMat: n < 0.55 ? sp.hillMoss : sp.urbanWarm,
      riserMat: sp.urbanRetaining,
    };
  }

  // Flat Kyoto urban basin floor: calm dark-neutral earth/courtyard blocks
  const blockHash = patchNoise(wx, wz, 32, 109);
  const tread = blockHash < 0.40 ? sp.urbanDark : blockHash < 0.78 ? sp.urbanMid : sp.urbanWarm;
  return { treadMat: tread, riserMat: sp.urbanRetaining };
}

export interface BuildTerracedShellOptions {
  channel?: ChannelLike;
  woodland?: WoodlandCpuSampler | null;
  roadCells?: RoadCellLookup | null;
  bayHandoff?: boolean;
  lite?: boolean;
  rings?: readonly TerraceRingConfig[];
}

export interface PackedTerraceMesh {
  positions: Float32Array;
  /** Cardinal normals packed as signed normalized bytes (`-127 | 0 | 127`). */
  normals: Int8Array;
  /** Linear RGB colors packed as unsigned normalized bytes (`0..255`). */
  colors: Uint8Array;
  voxels: Float32Array;
  indices: Uint16Array | Uint32Array;
  quadCount: number;
  triangleCount: number;
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

export interface BuiltTerraceRing {
  ring: TerraceRingConfig;
  raw: RawVoxelMesh;
  activeCells: number;
}

export interface BuiltTerraceQuadrantRing {
  ring: TerraceRingConfig;
  activeCells: number;
  /** 4 frustum-cullable quadrants: `[NW, NE, SW, SE]`. */
  quadrants: [PackedTerraceMesh, PackedTerraceMesh, PackedTerraceMesh, PackedTerraceMesh];
}

export interface TerracedShellResult {
  anchor: { x: number; z: number };
  rings: BuiltTerraceRing[];
  totalTriangles: number;
  totalQuads: number;
}

export interface TerracedShellQuadrantsResult {
  anchor: { x: number; z: number };
  rings: BuiltTerraceQuadrantRing[];
  totalTriangles: number;
  totalQuads: number;
}

interface PreparedTerraceGrid {
  ring: TerraceRingConfig;
  sp: TerrainShellPalette;
  N: number;
  halfCells: number;
  stride: number;
  originX: number;
  originZ: number;
  heights: Float32Array;
  baseHeights: Float32Array;
  activeFlags: Uint8Array;
  treadMats: Uint16Array;
  riserMats: Uint16Array;
  aoPacked: Uint8Array;
  activeCells: number;
}

function emptyPackedTerraceMesh(): PackedTerraceMesh {
  return {
    positions: new Float32Array(0),
    normals: new Int8Array(0),
    colors: new Uint8Array(0),
    voxels: new Float32Array(0),
    indices: new Uint16Array(0),
    quadCount: 0,
    triangleCount: 0,
    bounds: { min: [0, 0, 0], max: [0, 0, 0] },
  };
}

function prepareTerraceGrid(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts: BuildTerracedShellOptions = {},
): PreparedTerraceGrid {
  const sp = getTerrainShellPalette();
  const { cellSize, innerHalf, outerHalf, circularOuter } = ring;
  const halfCells = Math.round(outerHalf / cellSize);
  const N = halfCells * 2;
  const stride = N + 2; // 1-cell border on all 4 sides (`i, j in -1..N`)
  const totalGrid = stride * stride;

  const heights = new Float32Array(totalGrid);
  const baseHeights = new Float32Array(totalGrid);
  const wetFlags = new Uint8Array(totalGrid);
  const activeFlags = new Uint8Array(totalGrid);

  const bounds = hf.bounds;
  const channel = opts.channel;
  const roadCells = opts.roadCells ?? null;
  const bayHandoff = opts.bayHandoff ?? false;
  const originX = anchor.x - outerHalf;
  const originZ = anchor.z - outerHalf;

  // Dead-cell stencil margin: skip heightfield sampling for cells strictly outside the active ring + neighbor halo.
  const bankCells = channel ? Math.max(1, Math.min(4, Math.round(16 / cellSize))) : 1;
  const stencilHalo = (bankCells + 1) * cellSize;
  const minSampleCheb = innerHalf > 0 ? innerHalf - stencilHalo : -1;
  const maxSampleRadSq = circularOuter ? (outerHalf + stencilHalo) ** 2 : Infinity;

  let activeCells = 0;

  // 1. Sample cell heights across `[-1..N] x [-1..N]`
  const roadFlags = new Uint8Array(totalGrid);
  for (let j = -1; j <= N; j++) {
    const wz = originZ + (j + 0.5) * cellSize;
    const dz = wz - anchor.z;
    const absDz = Math.abs(dz);
    const dz2 = dz * dz;
    const rowOff = (j + 1) * stride;
    for (let i = -1; i <= N; i++) {
      const wx = originX + (i + 0.5) * cellSize;
      const dx = wx - anchor.x;
      const absDx = Math.abs(dx);
      const cheb = absDx > absDz ? absDx : absDz;
      if (minSampleCheb > 0 && cheb < minSampleCheb) continue;
      const rad2 = dx * dx + dz2;
      if (rad2 > maxSampleRadSq) continue;

      const rad = Math.sqrt(rad2);
      const idx = rowOff + (i + 1);

      const sample = sampleTerraceCellHeight(hf, wx, wz, rad, ring, channel);
      const onRoad = !sample.wet && cellSize <= 8 && isRoadCellAt(roadCells, wx, wz);
      if (onRoad) {
        heights[idx] = Math.floor((sample.baseY - 0.04) / 0.05) * 0.05;
        roadFlags[idx] = 1;
      } else {
        heights[idx] = sample.height;
      }
      baseHeights[idx] = sample.baseY;
      wetFlags[idx] = sample.wet ? 1 : 0;

      if (i >= 0 && i < N && j >= 0 && j < N) {
        const inBounds = wx >= bounds[0] && wx <= bounds[2] && wz >= bounds[1] && wz <= bounds[3];
        const bayCut = bayHandoff && wx < BAY_HANDOFF.x && wz > BAY_HANDOFF.z;
        const inRing =
          inBounds &&
          !bayCut &&
          cheb >= innerHalf &&
          cheb < outerHalf &&
          (!circularOuter || rad <= outerHalf);
        if (inRing) {
          activeFlags[idx] = 1;
          activeCells++;
        }
      }
    }
  }

  const treadMats = new Uint16Array(N * N);
  const riserMats = new Uint16Array(N * N);
  const aoPacked = new Uint8Array(N * N);

  if (activeCells > 0) {
    // 2. Classify tread & riser material IDs + 4-neighbor corner AO
    const invSpan = 1 / (2 * cellSize);
    for (let j = 0; j < N; j++) {
      const gRow = (j + 1) * stride;
      const wz = originZ + (j + 0.5) * cellSize;
      for (let i = 0; i < N; i++) {
        const gIdx = gRow + (i + 1);
        if (!activeFlags[gIdx]) continue;
        const wx = originX + (i + 0.5) * cellSize;
        const y = heights[gIdx];
        const baseY = baseHeights[gIdx];
        const wet = wetFlags[gIdx] === 1;

        let bankDist: 0 | 1 | 2 | 3 = 0;
        let waterLevelAboveBase = 0;
        if (!wet && channel) {
          const adj1 =
            wetFlags[gIdx - 1] |
            wetFlags[gIdx + 1] |
            wetFlags[gIdx - stride] |
            wetFlags[gIdx + stride] |
            wetFlags[gIdx - stride - 1] |
            wetFlags[gIdx - stride + 1] |
            wetFlags[gIdx + stride - 1] |
            wetFlags[gIdx + stride + 1];
          if (adj1) {
            bankDist = 1;
            waterLevelAboveBase = channel.level(wz) - baseY;
          } else {
            for (let d = 2; d <= bankCells; d++) {
              const hit =
                (i + 1 - d >= 0 && wetFlags[gIdx - d]) ||
                (i + 1 + d < stride && wetFlags[gIdx + d]) ||
                (j + 1 - d >= 0 && wetFlags[gIdx - d * stride]) ||
                (j + 1 + d < stride && wetFlags[gIdx + d * stride]);
              if (hit) {
                bankDist = (d <= 3 ? d : 3) as 2 | 3;
                waterLevelAboveBase = channel.level(wz) - baseY;
                break;
              }
            }
          }
        }

        const dhx = (baseHeights[gIdx + 1] - baseHeights[gIdx - 1]) * invSpan;
        const dhz = (baseHeights[gIdx + stride] - baseHeights[gIdx - stride]) * invSpan;
        const slope = Math.hypot(dhx, dhz);
        const woodlandCov = sampleWoodlandCpu(opts.woodland, wx, wz);

        // Keep flat urban sidewalks/aprons (Ring 0) <= baseY - 0.02 so street-life props & curbs never sink.
        if (
          !wet &&
          !roadFlags[gIdx] &&
          cellSize <= 4 &&
          slope < 0.055 &&
          bankDist === 0 &&
          woodlandCov < 0.25 &&
          heights[gIdx] > baseY - 0.02
        ) {
          heights[gIdx] = Math.floor((baseY - 0.02) / 0.15) * 0.15;
        }

        const { treadMat, riserMat } = roadFlags[gIdx]
          ? {
              treadMat: isHistoricCobbleZone(wx, wz) ? sp.cobbleRoad : sp.asphalt,
              riserMat: sp.urbanRetaining,
            }
          : classifyTerraceMaterials(
              sp,
              wx,
              wz,
              baseY,
              slope,
              wet,
              bankDist,
              waterLevelAboveBase,
              woodlandCov,
            );
        const localIdx = j * N + i;
        treadMats[localIdx] = treadMat;
        riserMats[localIdx] = riserMat;

        const eps = 0.08;
        const hW = heights[gIdx - 1] > y + eps;
        const hE = heights[gIdx + 1] > y + eps;
        const hN = heights[gIdx - stride] > y + eps;
        const hS = heights[gIdx + stride] > y + eps;
        const hNW = heights[gIdx - stride - 1] > y + eps;
        const hNE = heights[gIdx - stride + 1] > y + eps;
        const hSW = heights[gIdx + stride - 1] > y + eps;
        const hSE = heights[gIdx + stride + 1] > y + eps;

        const ao00 = voxelCornerOcclusion(hW, hN, hNW);
        const ao01 = voxelCornerOcclusion(hW, hS, hSW);
        const ao11 = voxelCornerOcclusion(hE, hS, hSE);
        const ao10 = voxelCornerOcclusion(hE, hN, hNE);
        aoPacked[localIdx] = (ao00 << 6) | (ao01 << 4) | (ao11 << 2) | ao10;
      }
    }
  }

  return {
    ring,
    sp,
    N,
    halfCells,
    stride,
    originX,
    originZ,
    heights,
    baseHeights,
    activeFlags,
    treadMats,
    riserMats,
    aoPacked,
    activeCells,
  };
}

/**
 * Emit greedy treads + collinear risers for cell sub-rectangle `[iStart, iEnd) × [jStart, jEnd)`
 * into a compact `PackedTerraceMesh` (`Int8` normalized normals, `Uint8` normalized RGB, `Uint16` indices when <= 65535 verts).
 */
function emitTerracePackedRegion(
  g: PreparedTerraceGrid,
  consumed: Uint8Array,
  iStart: number,
  iEnd: number,
  jStart: number,
  jEnd: number,
): PackedTerraceMesh {
  const { ring, sp, N, stride, originX, originZ, heights, baseHeights, activeFlags, treadMats, riserMats, aoPacked } = g;
  const entries = sp.palette.entries;
  const { cellSize, stepY, skirtDepth } = ring;

  // Pre-encoded Uint8 RGB table (1x per call, zero per-vertex float->int math)
  const entryR = new Uint8Array(entries.length);
  const entryG = new Uint8Array(entries.length);
  const entryB = new Uint8Array(entries.length);
  for (let m = 0; m < entries.length; m++) {
    const rgb = entries[m].rgb;
    entryR[m] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
    entryG[m] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
    entryB[m] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
  }

  const estCells = Math.max(256, Math.min(65536, Math.ceil((g.activeCells >> 2) * 1.25)));
  let vertCap = Math.min(65536, Math.max(1024, estCells * 4));
  let idxCap = (vertCap >> 2) * 6;
  let positions = new Float32Array(vertCap * 3);
  let normals = new Int8Array(vertCap * 3);
  let colors = new Uint8Array(vertCap * 3);
  let voxels = new Float32Array(vertCap * 4);
  let indices = new Uint32Array(idxCap);
  let vertCount = 0;
  let idxCount = 0;

  const ensureCapacity = () => {
    if (vertCount + 4 > vertCap) {
      vertCap *= 2;
      const nPos = new Float32Array(vertCap * 3);
      nPos.set(positions);
      positions = nPos;
      const nNrm = new Int8Array(vertCap * 3);
      nNrm.set(normals);
      normals = nNrm;
      const nCol = new Uint8Array(vertCap * 3);
      nCol.set(colors);
      colors = nCol;
      const nVox = new Float32Array(vertCap * 4);
      nVox.set(voxels);
      voxels = nVox;
    }
    if (idxCount + 6 > idxCap) {
      idxCap *= 2;
      const nIdx = new Uint32Array(idxCap);
      nIdx.set(indices);
      indices = nIdx;
    }
  };

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let quadCount = 0;

  const invCell = 1 / cellSize;
  const invStepY = 1 / stepY;

  const pushQuad = (
    c0x: number, c0y: number, c0z: number, u0: number, v0: number, a0: number,
    c1x: number, c1y: number, c1z: number, u1: number, v1: number, a1: number,
    c2x: number, c2y: number, c2z: number, u2: number, v2: number, a2: number,
    c3x: number, c3y: number, c3z: number, u3: number, v3: number, a3: number,
    nxByte: number, nyByte: number, nzByte: number,
    rByte: number, gByte: number, bByte: number,
  ) => {
    ensureCapacity();
    const base = vertCount;
    const p3 = base * 3;
    const p4 = base * 4;

    positions[p3] = c0x; positions[p3 + 1] = c0y; positions[p3 + 2] = c0z;
    positions[p3 + 3] = c1x; positions[p3 + 4] = c1y; positions[p3 + 5] = c1z;
    positions[p3 + 6] = c2x; positions[p3 + 7] = c2y; positions[p3 + 8] = c2z;
    positions[p3 + 9] = c3x; positions[p3 + 10] = c3y; positions[p3 + 11] = c3z;

    normals[p3] = nxByte; normals[p3 + 1] = nyByte; normals[p3 + 2] = nzByte;
    normals[p3 + 3] = nxByte; normals[p3 + 4] = nyByte; normals[p3 + 5] = nzByte;
    normals[p3 + 6] = nxByte; normals[p3 + 7] = nyByte; normals[p3 + 8] = nzByte;
    normals[p3 + 9] = nxByte; normals[p3 + 10] = nyByte; normals[p3 + 11] = nzByte;

    colors[p3] = rByte; colors[p3 + 1] = gByte; colors[p3 + 2] = bByte;
    colors[p3 + 3] = rByte; colors[p3 + 4] = gByte; colors[p3 + 5] = bByte;
    colors[p3 + 6] = rByte; colors[p3 + 7] = gByte; colors[p3 + 8] = bByte;
    colors[p3 + 9] = rByte; colors[p3 + 10] = gByte; colors[p3 + 11] = bByte;

    voxels[p4] = u0; voxels[p4 + 1] = v0; voxels[p4 + 2] = a0; voxels[p4 + 3] = 0;
    voxels[p4 + 4] = u1; voxels[p4 + 5] = v1; voxels[p4 + 6] = a1; voxels[p4 + 7] = 0;
    voxels[p4 + 8] = u2; voxels[p4 + 9] = v2; voxels[p4 + 10] = a2; voxels[p4 + 11] = 0;
    voxels[p4 + 12] = u3; voxels[p4 + 13] = v3; voxels[p4 + 14] = a3; voxels[p4 + 15] = 0;

    if (a0 + a2 >= a1 + a3) {
      indices[idxCount] = base;
      indices[idxCount + 1] = base + 1;
      indices[idxCount + 2] = base + 2;
      indices[idxCount + 3] = base;
      indices[idxCount + 4] = base + 2;
      indices[idxCount + 5] = base + 3;
    } else {
      indices[idxCount] = base + 1;
      indices[idxCount + 1] = base + 2;
      indices[idxCount + 2] = base + 3;
      indices[idxCount + 3] = base + 1;
      indices[idxCount + 4] = base + 3;
      indices[idxCount + 5] = base;
    }

    vertCount += 4;
    idxCount += 6;
    quadCount++;

    const xs0 = c0x < c2x ? c0x : c2x;
    const xs1 = c0x > c2x ? c0x : c2x;
    const ys0 = Math.min(c0y, c1y, c2y, c3y);
    const ys1 = Math.max(c0y, c1y, c2y, c3y);
    const zs0 = c0z < c2z ? c0z : c2z;
    const zs1 = c0z > c2z ? c0z : c2z;
    if (xs0 < minX) minX = xs0;
    if (ys0 < minY) minY = ys0;
    if (zs0 < minZ) minZ = zs0;
    if (xs1 > maxX) maxX = xs1;
    if (ys1 > maxY) maxY = ys1;
    if (zs1 > maxZ) maxZ = zs1;
  };

  // 3. 2D Greedy Merge of Horizontal Top Treads (`+Y` normal) bounded to this quadrant
  const canMergeTread = (idxA: number, gA: number, idxB: number, gB: number): boolean => {
    if (consumed[idxB] || !activeFlags[gB]) return false;
    if (treadMats[idxA] !== treadMats[idxB] || aoPacked[idxA] !== aoPacked[idxB]) return false;
    return Math.abs(heights[gA] - heights[gB]) <= 1e-4;
  };

  for (let j = jStart; j < jEnd; j++) {
    for (let i = iStart; i < iEnd; ) {
      const lIdx = j * N + i;
      const gIdx = (j + 1) * stride + (i + 1);
      if (consumed[lIdx] || !activeFlags[gIdx]) {
        i++;
        continue;
      }
      let w = 1;
      while (i + w < iEnd && canMergeTread(lIdx, gIdx, lIdx + w, gIdx + w)) w++;
      let h = 1;
      outer: while (j + h < jEnd) {
        const lRow = (j + h) * N + i;
        const gRow = (j + 1 + h) * stride + (i + 1);
        for (let k = 0; k < w; k++) {
          if (!canMergeTread(lIdx, gIdx, lRow + k, gRow + k)) break outer;
        }
        h++;
      }
      for (let dj = 0; dj < h; dj++) {
        const row = (j + dj) * N + i;
        for (let di = 0; di < w; di++) consumed[row + di] = 1;
      }

      const x0 = originX + i * cellSize;
      const x1 = originX + (i + w) * cellSize;
      const z0 = originZ + j * cellSize;
      const z1 = originZ + (j + h) * cellSize;
      const y = heights[gIdx];
      const ao = aoPacked[lIdx];
      const a0 = DEFAULT_VOXEL_AO_CURVE[(ao >>> 6) & 3];
      const a1 = DEFAULT_VOXEL_AO_CURVE[(ao >>> 4) & 3];
      const a2 = DEFAULT_VOXEL_AO_CURVE[(ao >>> 2) & 3];
      const a3 = DEFAULT_VOXEL_AO_CURVE[ao & 3];
      const m = treadMats[lIdx];

      const u0 = x0 * invCell;
      const u1 = x1 * invCell;
      const v0 = z0 * invCell;
      const v1 = z1 * invCell;

      // CCW upward (+Y): NW -> SW -> SE -> NE
      pushQuad(
        x0, y, z0, u0, v0, a0,
        x0, y, z1, u0, v1, a1,
        x1, y, z1, u1, v1, a2,
        x1, y, z0, u1, v0, a3,
        0, 127, 0,
        entryR[m], entryG[m], entryB[m],
      );
      i += w;
    }
  }

  // 4. Vertical Cliff / Riser Faces (`+X, -X, +Z, -Z`) using full-ring neighbor grid for watertight quadrant seams
  let spanBot = 0;
  let spanTop = 0;
  const evalRiserSpan = (gCurr: number, gNeigh: number): boolean => {
    const yTop = heights[gCurr];
    const yNeigh = heights[gNeigh];
    if (activeFlags[gNeigh]) {
      if (yTop <= yNeigh + 1e-3) return false;
      spanBot = yNeigh;
      spanTop = yTop;
      return true;
    }
    const yBot = Math.min(yNeigh, baseHeights[gCurr], yTop) - skirtDepth;
    if (yTop <= yBot + 1e-3) return false;
    spanBot = yBot;
    spanTop = yTop;
    return true;
  };

  const aoTop = 1.0;
  const aoBot = 0.72;

  for (const dirX of [1, -1] as const) {
    const nxByte = dirX === 1 ? 127 : -127;
    for (let i = iStart; i < iEnd; i++) {
      const planeX = originX + (dirX === 1 ? i + 1 : i) * cellSize;
      for (let j = jStart; j < jEnd; ) {
        const gIdx = (j + 1) * stride + (i + 1);
        if (!activeFlags[gIdx] || !evalRiserSpan(gIdx, gIdx + dirX)) {
          j++;
          continue;
        }
        const yBot = spanBot;
        const yTop = spanTop;
        const mat = riserMats[j * N + i];
        let run = 1;
        while (j + run < jEnd) {
          const gNext = (j + 1 + run) * stride + (i + 1);
          if (!activeFlags[gNext] || riserMats[(j + run) * N + i] !== mat) break;
          if (!evalRiserSpan(gNext, gNext + dirX) || Math.abs(spanBot - yBot) > 1e-3 || Math.abs(spanTop - yTop) > 1e-3) {
            break;
          }
          run++;
        }

        const z0 = originZ + j * cellSize;
        const z1 = originZ + (j + run) * cellSize;
        const u0 = z0 * invCell;
        const u1 = z1 * invCell;
        const vBot = yBot * invStepY;
        const vTop = yTop * invStepY;

        if (dirX === 1) {
          pushQuad(
            planeX, yBot, z1, u1, vBot, aoBot,
            planeX, yBot, z0, u0, vBot, aoBot,
            planeX, yTop, z0, u0, vTop, aoTop,
            planeX, yTop, z1, u1, vTop, aoTop,
            nxByte, 0, 0,
            entryR[mat], entryG[mat], entryB[mat],
          );
        } else {
          pushQuad(
            planeX, yBot, z0, u0, vBot, aoBot,
            planeX, yBot, z1, u1, vBot, aoBot,
            planeX, yTop, z1, u1, vTop, aoTop,
            planeX, yTop, z0, u0, vTop, aoTop,
            nxByte, 0, 0,
            entryR[mat], entryG[mat], entryB[mat],
          );
        }
        j += run;
      }
    }
  }

  for (const dirZ of [1, -1] as const) {
    const nzByte = dirZ === 1 ? 127 : -127;
    for (let j = jStart; j < jEnd; j++) {
      const planeZ = originZ + (dirZ === 1 ? j + 1 : j) * cellSize;
      const gRow = (j + 1) * stride;
      const lRow = j * N;
      for (let i = iStart; i < iEnd; ) {
        const gIdx = gRow + (i + 1);
        if (!activeFlags[gIdx] || !evalRiserSpan(gIdx, gIdx + dirZ * stride)) {
          i++;
          continue;
        }
        const yBot = spanBot;
        const yTop = spanTop;
        const mat = riserMats[lRow + i];
        let run = 1;
        while (i + run < iEnd) {
          const gNext = gRow + (i + 1 + run);
          if (!activeFlags[gNext] || riserMats[lRow + i + run] !== mat) break;
          if (
            !evalRiserSpan(gNext, gNext + dirZ * stride) ||
            Math.abs(spanBot - yBot) > 1e-3 ||
            Math.abs(spanTop - yTop) > 1e-3
          ) {
            break;
          }
          run++;
        }

        const x0 = originX + i * cellSize;
        const x1 = originX + (i + run) * cellSize;
        const u0 = x0 * invCell;
        const u1 = x1 * invCell;
        const vBot = yBot * invStepY;
        const vTop = yTop * invStepY;

        if (dirZ === 1) {
          pushQuad(
            x0, yBot, planeZ, u0, vBot, aoBot,
            x1, yBot, planeZ, u1, vBot, aoBot,
            x1, yTop, planeZ, u1, vTop, aoTop,
            x0, yTop, planeZ, u0, vTop, aoTop,
            0, 0, nzByte,
            entryR[mat], entryG[mat], entryB[mat],
          );
        } else {
          pushQuad(
            x1, yBot, planeZ, u1, vBot, aoBot,
            x0, yBot, planeZ, u0, vBot, aoBot,
            x0, yTop, planeZ, u0, vTop, aoTop,
            x1, yTop, planeZ, u1, vTop, aoTop,
            0, 0, nzByte,
            entryR[mat], entryG[mat], entryB[mat],
          );
        }
        i += run;
      }
    }
  }

  if (quadCount === 0) return emptyPackedTerraceMesh();

  // Narrow indices to Uint16Array whenever vertCount <= 65535 (halves index upload & VRAM).
  let outIndices: Uint16Array | Uint32Array;
  if (vertCount <= 65535) {
    const u16 = new Uint16Array(idxCount);
    for (let k = 0; k < idxCount; k++) u16[k] = indices[k];
    outIndices = u16;
  } else {
    outIndices = indices.slice(0, idxCount);
  }

  return {
    positions: positions.slice(0, vertCount * 3),
    normals: normals.slice(0, vertCount * 3),
    colors: colors.slice(0, vertCount * 3),
    voxels: voxels.slice(0, vertCount * 4),
    indices: outIndices,
    quadCount,
    triangleCount: quadCount * 2,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/**
 * Build one ring of the 2.5D stepped voxel terrain shell as 4 frustum-cullable quadrants
 * (`NW`, `NE`, `SW`, `SE`) with compact vertex packing (`Int8` normals, `Uint8` colors, `Uint16` indices).
 */
export function buildTerraceRingQuadrants(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts: BuildTerracedShellOptions = {},
): BuiltTerraceQuadrantRing {
  const g = prepareTerraceGrid(hf, anchor, ring, opts);
  if (g.activeCells === 0) {
    return {
      ring,
      activeCells: 0,
      quadrants: [
        emptyPackedTerraceMesh(),
        emptyPackedTerraceMesh(),
        emptyPackedTerraceMesh(),
        emptyPackedTerraceMesh(),
      ],
    };
  }
  const consumed = new Uint8Array(g.N * g.N);
  const h = g.halfCells;
  const N = g.N;
  const q0 = emitTerracePackedRegion(g, consumed, 0, h, 0, h); // NW
  const q1 = emitTerracePackedRegion(g, consumed, h, N, 0, h); // NE
  const q2 = emitTerracePackedRegion(g, consumed, 0, h, h, N); // SW
  const q3 = emitTerracePackedRegion(g, consumed, h, N, h, N); // SE
  return {
    ring,
    activeCells: g.activeCells,
    quadrants: [q0, q1, q2, q3],
  };
}

/**
 * Build the complete 3-ring camera-following stepped voxel terrain shell split into 12 frustum-cullable
 * quadrant meshes (`3 rings × 4 quadrants`) with compact vertex packing.
 */
export function buildTerracedNearShellQuadrants(
  hf: HeightfieldLike,
  eye: { x: number; z: number },
  opts: BuildTerracedShellOptions = {},
): TerracedShellQuadrantsResult {
  const anchor = snapTerraceAnchor(eye.x, eye.z);
  const ringConfigs = opts.rings ?? terraceRingsForMode(Boolean(opts.lite));
  const rings: BuiltTerraceQuadrantRing[] = [];
  let totalTriangles = 0;
  let totalQuads = 0;
  for (let r = 0; r < ringConfigs.length; r++) {
    const built = buildTerraceRingQuadrants(hf, anchor, ringConfigs[r], opts);
    rings.push(built);
    for (let q = 0; q < 4; q++) {
      totalTriangles += built.quadrants[q].triangleCount;
      totalQuads += built.quadrants[q].quadCount;
    }
  }
  return { anchor, rings, totalTriangles, totalQuads };
}

/**
 * Build one ring of the 2.5D stepped voxel terrain shell with 2D greedy tread merging,
 * horizontal riser run merging, 4-neighbor corner AO, and boundary skirts (Float32 RawVoxelMesh API).
 */
export function buildTerraceRingMesh(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts: BuildTerracedShellOptions = {},
): BuiltTerraceRing {
  const g = prepareTerraceGrid(hf, anchor, ring, opts);
  if (g.activeCells === 0) {
    return {
      ring,
      activeCells: 0,
      raw: {
        positions: new Float32Array(0),
        normals: new Float32Array(0),
        colors: new Float32Array(0),
        voxels: new Float32Array(0),
        indices: new Uint32Array(0),
        voxelCount: 0,
        quadCount: 0,
        triangleCount: 0,
        bounds: { min: [0, 0, 0], max: [0, 0, 0] },
      },
    };
  }
  const consumed = new Uint8Array(g.N * g.N);
  const packed = emitTerracePackedRegion(g, consumed, 0, g.N, 0, g.N);
  const nLen = packed.normals.length;
  const fNormals = new Float32Array(nLen);
  const fColors = new Float32Array(nLen);
  const inv255 = 1 / 255;
  for (let k = 0; k < nLen; k++) {
    const nb = packed.normals[k];
    fNormals[k] = nb > 0 ? 1 : nb < 0 ? -1 : 0;
    fColors[k] = packed.colors[k] * inv255;
  }
  const u32Idx =
    packed.indices instanceof Uint32Array ? packed.indices : new Uint32Array(packed.indices);
  return {
    ring,
    activeCells: g.activeCells,
    raw: {
      positions: packed.positions,
      normals: fNormals,
      colors: fColors,
      voxels: packed.voxels,
      indices: u32Idx,
      voxelCount: g.activeCells,
      quadCount: packed.quadCount,
      triangleCount: packed.triangleCount,
      bounds: packed.bounds,
    },
  };
}

/**
 * Build the complete 3-ring camera-following stepped voxel terrain shell around `eye`.
 * Keeps total triangles well under 0.6M via 2D greedy tread & riser run merging.
 */
export function buildTerracedNearShell(
  hf: HeightfieldLike,
  eye: { x: number; z: number },
  opts: BuildTerracedShellOptions = {},
): TerracedShellResult {
  const anchor = snapTerraceAnchor(eye.x, eye.z);
  const ringConfigs = opts.rings ?? terraceRingsForMode(Boolean(opts.lite));
  const rings: BuiltTerraceRing[] = [];
  let totalTriangles = 0;
  let totalQuads = 0;

  for (let r = 0; r < ringConfigs.length; r++) {
    const built = buildTerraceRingMesh(hf, anchor, ringConfigs[r], opts);
    rings.push(built);
    totalTriangles += built.raw.triangleCount;
    totalQuads += built.raw.quadCount;
  }

  return {
    anchor,
    rings,
    totalTriangles,
    totalQuads,
  };
}

/* ---------- Dedicated Web Worker Message Protocol ---------- */

export interface PackedTerraceRoadLines {
  pts: Float32Array;
  offsets: Uint32Array;
  attrs: Uint8Array;
}

export type TerraceWorkerReq =
  | { id: number; kind: 'init'; terrain: ReturnType<Heightfield['snapshot']>; lite?: boolean }
  | { id: number; kind: 'channel'; waterLines: LineFeature[] }
  | { id: number; kind: 'woodland'; sampler: WoodlandCpuSampler | null }
  | { id: number; kind: 'roads'; lines?: LineFeature[]; packed?: PackedTerraceRoadLines }
  | { id: number; kind: 'build'; eyeX: number; eyeZ: number; bayHandoff: boolean; lite?: boolean };

export interface SerializedTerraceRing {
  ringIndex: 0 | 1 | 2;
  activeCells: number;
  quadrants: [PackedTerraceMesh, PackedTerraceMesh, PackedTerraceMesh, PackedTerraceMesh];
}

export type TerraceWorkerRes =
  | { id: number; kind: 'ack' }
  | {
      id: number;
      kind: 'built';
      anchor: { x: number; z: number };
      rings: SerializedTerraceRing[];
      totalTriangles: number;
      totalQuads: number;
      lite: boolean;
      outerRadius: number;
    }
  | { id: number; kind: 'error'; error: string };

const isDedicatedWorker =
  typeof self !== 'undefined' &&
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === 'function' &&
  self instanceof (globalThis as unknown as { WorkerGlobalScope: new (...args: unknown[]) => unknown }).WorkerGlobalScope;

if (isDedicatedWorker) {
  let workerTerrain: Heightfield | null = null;
  let workerWaterLines: LineFeature[] | null = null;
  let workerChannel: KamoChannel | undefined;
  let workerWoodland: WoodlandCpuSampler | null = null;
  let workerRoadCells: RoadCellBitfield | null = null;
  let workerLite = false;

  const post = (msg: TerraceWorkerRes, transfer?: Transferable[]) => {
    const scope = self as unknown as {
      postMessage: (message: TerraceWorkerRes, options?: { transfer?: Transferable[] }) => void;
    };
    if (transfer && transfer.length > 0) scope.postMessage(msg, { transfer });
    else scope.postMessage(msg);
  };

  self.onmessage = ({ data }: MessageEvent<TerraceWorkerReq>) => {
    try {
      if (data.kind === 'init') {
        if (typeof data.lite === 'boolean') workerLite = data.lite;
        workerTerrain = Heightfield.fromSnapshot(data.terrain);
        if (workerWaterLines && workerWaterLines.length > 0) {
          workerChannel = createKamoChannel(workerWaterLines, (x, z) => workerTerrain!.height(x, z));
        }
        post({ id: data.id, kind: 'ack' });
        return;
      }
      if (data.kind === 'channel') {
        workerWaterLines = data.waterLines;
        workerChannel =
          workerTerrain && data.waterLines.length > 0
            ? createKamoChannel(data.waterLines, (x, z) => workerTerrain!.height(x, z))
            : undefined;
        post({ id: data.id, kind: 'ack' });
        return;
      }
      if (data.kind === 'woodland') {
        workerWoodland = data.sampler;
        post({ id: data.id, kind: 'ack' });
        return;
      }
      if (data.kind === 'roads') {
        if (data.packed) {
          const { pts, offsets, attrs } = data.packed;
          const count = attrs.length;
          const unpacked: LineFeature[] = new Array(count);
          for (let i = 0; i < count; i++) {
            unpacked[i] = { kind: LINE.road, attr: attrs[i], pts: pts.subarray(offsets[i], offsets[i + 1]) };
          }
          workerRoadCells = count > 0 ? buildRoadCellSet(unpacked) : null;
        } else {
          workerRoadCells = data.lines && data.lines.length > 0 ? buildRoadCellSet(data.lines) : null;
        }
        post({ id: data.id, kind: 'ack' });
        return;
      }
      if (data.kind === 'build') {
        if (!workerTerrain) throw new Error('Terrace worker terrain uninitialized');
        if (typeof data.lite === 'boolean') workerLite = data.lite;
        const ringConfigs = terraceRingsForMode(workerLite);
        const outerRadius = ringConfigs[ringConfigs.length - 1]?.blendEnd ?? 1550;
        const shell = buildTerracedNearShellQuadrants(
          workerTerrain,
          { x: data.eyeX, z: data.eyeZ },
          {
            channel: workerChannel,
            woodland: workerWoodland,
            roadCells: workerRoadCells,
            bayHandoff: data.bayHandoff,
            lite: workerLite,
            rings: ringConfigs,
          },
        );
        const transfers: Transferable[] = [];
        const rings: SerializedTerraceRing[] = [];
        for (let r = 0; r < shell.rings.length; r++) {
          const built = shell.rings[r];
          for (let q = 0; q < 4; q++) {
            const p = built.quadrants[q];
            if (p.positions.byteLength > 0) {
              transfers.push(
                p.positions.buffer,
                p.normals.buffer,
                p.colors.buffer,
                p.voxels.buffer,
                p.indices.buffer,
              );
            }
          }
          rings.push({
            ringIndex: built.ring.index,
            activeCells: built.activeCells,
            quadrants: built.quadrants,
          });
        }
        post(
          {
            id: data.id,
            kind: 'built',
            anchor: shell.anchor,
            rings,
            totalTriangles: shell.totalTriangles,
            totalQuads: shell.totalQuads,
            lite: workerLite,
            outerRadius,
          },
          transfers,
        );
      }
    } catch (error) {
      post({ id: data.id, kind: 'error', error: String(error) });
    }
  };
}
