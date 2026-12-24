import { toLocal, type Box } from '../geo.ts';
import type { Heightfield } from '../heightfield.ts';
import type { KamoChannel } from '../kamo-channel.ts';
import type { LineFeature } from '../lines-data.ts';
import { smoothstep } from '../util.ts';
import type { RawVoxelMesh } from './voxel-types.ts';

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

export type TerraceRingSpec = TerraceRingConfig;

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

export interface RoadCellBitfield {
  readonly minGx: number;
  readonly minGz: number;
  readonly cols: number;
  readonly rows: number;
  readonly bits: Uint8Array;
  readonly count: number;
}

export type RoadCellLookup = RoadCellBitfield | ReadonlySet<number>;

/** O(1) bounds-checked bit test for a 4 m road grid cell `(gx, gz)` in a compact `RoadCellBitfield`. */
export function hasRoadCell(cells: RoadCellBitfield | null | undefined, gx: number, gz: number): boolean {
  if (!cells || cells.count === 0) return false;
  const lx = gx - cells.minGx;
  const lz = gz - cells.minGz;
  if (lx < 0 || lx >= cells.cols || lz < 0 || lz >= cells.rows) return false;
  const bit = lz * cells.cols + lx;
  return (cells.bits[bit >>> 3] & (1 << (bit & 7))) !== 0;
}

/** Optional CPU woodland coverage sampler extracted from `setWoodland(texture, box)` when backing pixels exist. */
export interface WoodlandCpuSampler {
  box: Box;
  width: number;
  height: number;
  stride: number;
  data: Uint8Array;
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
