import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { BUILT_GLSL } from '../building-occlusion.ts';
import { RAIL_BALLAST } from '../rail-ballast.ts';
import { BAY_HANDOFF, toLocal, type Box } from '../geo.ts';
import type { Heightfield } from '../heightfield.ts';
import type { BasinSheet, GridMeta } from '../data.ts';
import type { KamoChannel } from '../kamo-channel.ts';
import { LINE, type LineFeature } from '../lines-data.ts';
import { terrainPositions, terrainPositionsAsync } from '../terrain-grid.ts';
import { terrainTiles } from '../terrain-tiles.ts';
import { yieldFrameWork } from '../task-yield.ts';
import { hash1, smoothstep } from '../util.ts';
import { isHistoricCobbleZone, VOXEL_ROAD_WIDTH } from './voxel-roads.ts';
import {
  DEFAULT_VOXEL_AO_CURVE,
  VoxelPalette,
  voxelCornerOcclusion,
  voxelMeshToGeometry,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import {
  MAX_VOXEL_LIGHTS,
  VOXEL_SHADE_GLSL,
  VoxelLightRig,
  createVoxelMaterial,
} from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';

/** Road field GLSL helper matching `roads.ts` without extensionless transitive imports on Node 26. */
const VOXEL_TERRAIN_ROAD_GLSL = /* glsl */ `
uniform highp sampler2DArray uRoads;
uniform vec4 uRoadBox;
uniform float uRoadsOn;
uniform sampler2D uRegionRoads;
uniform vec4 uRegionRoadBox;
uniform float uRegionRoadsOn;

struct Road { float edge; float avenue; float centre; float rail; };

Road roadAt(vec2 p){
  vec2 uv = (p - uRoadBox.xy) / (uRoadBox.zw - uRoadBox.xy);
  ivec3 grid = textureSize(uRoads, 0);
  float pages = float(grid.z), page = clamp(floor(uv.y * pages), 0., pages - 1.);
  float interior = grid.z > 1 ? 1. - 8. / float(grid.y) : 1.;
  vec2 st = vec2(uv.x, .5 + (.5 - (uv.y * pages - page)) * interior);
  vec2 scale = vec2(1., -pages * interior);
  vec4 f = textureGrad(uRoads, vec3(st, page), dFdx(uv) * scale, dFdy(uv) * scale);
  if (uRoadsOn < .5 || uv.x <= 0. || uv.x >= 1. || uv.y <= 0. || uv.y >= 1.) f = vec4(1.);
  if (uRegionRoadsOn > .5) {
    vec2 ru = (p - uRegionRoadBox.xy) / (uRegionRoadBox.zw - uRegionRoadBox.xy);
    vec4 rf = texture2D(uRegionRoads, vec2(ru.x, 1. - ru.y));
    if (ru.x > 0. && ru.x < 1. && ru.y > 0. && ru.y < 1.) f = min(f, rf);
  }
  Road r;
  r.edge = f.r * 40. - 8.;
  r.avenue = f.g * 40. - 8.;
  r.centre = f.b * 32.;
  r.rail = f.a * 40. - 8.;
  return r;
}
`;

/** Daimonji-yama fire-bed strokes in local Kyoto metres (matches `daimonji.ts`). */
const DAIMONJI_CENTER = toLocal(35.0230738, 135.804312);
const DAIMONJI_OFFSETS = [
  [[5, -42], [5, 42]],
  [[45, -12], [3, 0]],
  [[3, 0], [-70, -72]],
  [[3, 4], [-105, 58]],
] as const;
const DAIMONJI_STROKES = DAIMONJI_OFFSETS.map(
  ([a, b]) => [DAIMONJI_CENTER.x + a[0], DAIMONJI_CENTER.z + a[1], DAIMONJI_CENTER.x + b[0], DAIMONJI_CENTER.z + b[1]] as const,
);

const KINKAKU_LOCAL = toLocal(35.0395092, 135.7284548);
const KIYOMIZU_LOCAL = toLocal(34.9946668, 135.7849382);

export interface TerrainTextures {
  aerialWide: THREE.Texture;
  aerialWideBox: Box;
  aerialCity: THREE.Texture | null;
  aerialCityBox: Box;
  sheets?: BasinSheet[];
  normalFar: THREE.Texture;
  normalFarBox: Box;
  normalNear: THREE.Texture;
  normalNearBox: Box;
  regional?: { normal: THREE.Texture; box: Box };
  outer?: { normal: THREE.Texture; photo: THREE.Texture; box: Box };
  photos?: Box[];
}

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

export type ChannelLike = Pick<KamoChannel, 'contains' | 'level'> &
  Partial<Pick<KamoChannel, 'surface' | 'inBounds' | 'box'>>;

export type HeightfieldLike = Pick<Heightfield, 'height' | 'bounds'>;

const v4 = (b: Box) => new THREE.Vector4(b[0], b[1], b[2], b[3]);

function packLocalNormals(near: THREE.Texture, regional?: THREE.Texture): THREE.DataArrayTexture {
  const nearImg = near.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const w = Math.max(1, nearImg?.width ?? 1);
  const h = Math.max(1, nearImg?.height ?? 1);
  const layerBytes = w * h * 2;
  const bytes = new Uint8Array(layerBytes * 2);
  if (nearImg?.data && nearImg.data.length >= w * h * 4) {
    const src = nearImg.data;
    for (let p = 0, n = w * h; p < n; p++) {
      bytes[p * 2] = src[p * 4];
      bytes[p * 2 + 1] = src[p * 4 + 2];
    }
  } else {
    bytes.fill(128, 0, layerBytes);
  }
  const regImg = regional?.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const rw = regImg?.width ?? 0;
  const rh = regImg?.height ?? 0;
  if (regImg?.data && rw > 0 && rh > 0 && regImg.data.length >= rw * rh * 4) {
    const src = regImg.data;
    if (rw === w && rh === h) {
      for (let p = 0, n = w * h; p < n; p++) {
        bytes[layerBytes + p * 2] = src[p * 4];
        bytes[layerBytes + p * 2 + 1] = src[p * 4 + 2];
      }
    } else {
      for (let y = 0; y < h; y++) {
        const v = ((y + 0.5) / h) * rh - 0.5;
        const y0 = Math.max(0, Math.min(rh - 1, Math.floor(v)));
        const y1 = Math.max(0, Math.min(rh - 1, y0 + 1));
        const fy = Math.max(0, Math.min(1, v - y0));
        for (let x = 0; x < w; x++) {
          const u = ((x + 0.5) / w) * rw - 0.5;
          const x0 = Math.max(0, Math.min(rw - 1, Math.floor(u)));
          const x1 = Math.max(0, Math.min(rw - 1, x0 + 1));
          const fx = Math.max(0, Math.min(1, u - x0));
          const i00 = (y0 * rw + x0) * 4;
          const i10 = (y0 * rw + x1) * 4;
          const i01 = (y1 * rw + x0) * 4;
          const i11 = (y1 * rw + x1) * 4;
          const dst = layerBytes + (y * w + x) * 2;
          const topX = src[i00] + (src[i10] - src[i00]) * fx;
          const botX = src[i01] + (src[i11] - src[i01]) * fx;
          bytes[dst] = Math.round(topX + (botX - topX) * fy);
          const topZ = src[i00 + 2] + (src[i10 + 2] - src[i00 + 2]) * fx;
          const botZ = src[i01 + 2] + (src[i11 + 2] - src[i01 + 2]) * fx;
          bytes[dst + 1] = Math.round(topZ + (botZ - topZ) * fy);
        }
      }
    }
  } else {
    bytes.fill(128, layerBytes);
  }
  const tex = new THREE.DataArrayTexture(bytes, w, h, 2);
  tex.format = THREE.RGFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export function normalTexture(meta: GridMeta, data: Uint8Array): THREE.DataTexture {
  const { nx, nz } = meta;
  const tex = new THREE.DataTexture(data, nx, nz, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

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
 * - Quantizes dry land downward to `stepY` increments plus `terraceRadialOffset(r)` (`+0.12 m` -> `-0.15 m`).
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

const ROAD_CELL_METRES = 4;
const roadCellKey = (gx: number, gz: number): number => ((gx + 32768) << 16) ^ (gz + 32768);

/** Fast 4 m rasterized spatial set of Kyoto road corridors for crisp dark voxel asphalt & unburied 3D crosswalks. */
function buildRoadCellSet(lines: readonly LineFeature[]): Set<number> {
  const cells = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1 || rank >= VOXEL_ROAD_WIDTH.length) continue;
    const halfW = VOXEL_ROAD_WIDTH[rank] * 0.5 + 1.2;
    const pts = f.pts;
    for (let k = 0; k < pts.length - 2; k += 2) {
      const ax = pts[k], az = pts[k + 1], bx = pts[k + 2], bz = pts[k + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5) continue;
      const steps = Math.max(1, Math.ceil(len / (ROAD_CELL_METRES * 0.65)));
      const radCells = Math.max(1, Math.ceil(halfW / ROAD_CELL_METRES));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const px = ax + (bx - ax) * t;
        const pz = az + (bz - az) * t;
        const cgx = Math.floor(px / ROAD_CELL_METRES);
        const cgz = Math.floor(pz / ROAD_CELL_METRES);
        for (let oz = -radCells; oz <= radCells; oz++) {
          for (let ox = -radCells; ox <= radCells; ox++) {
            const cx = (cgx + ox + 0.5) * ROAD_CELL_METRES;
            const cz = (cgz + oz + 0.5) * ROAD_CELL_METRES;
            const dx = cx - px, dz = cz - pz;
            if (dx * dx + dz * dz <= (halfW + 1.4) * (halfW + 1.4)) {
              cells.add(roadCellKey(cgx + ox, cgz + oz));
            }
          }
        }
      }
    }
  }
  return cells;
}

function isRoadCellAt(roadCells: ReadonlySet<number> | null | undefined, wx: number, wz: number): boolean {
  if (!roadCells || roadCells.size === 0) return false;
  return roadCells.has(roadCellKey(Math.floor(wx / ROAD_CELL_METRES), Math.floor(wz / ROAD_CELL_METRES)));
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

/**Deterministic spatial biome noise on coarse 32 m patches so Greedy Meshing merges wide runs of treads. */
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
  roadCells?: ReadonlySet<number> | null;
  bayHandoff?: boolean;
  rings?: readonly TerraceRingConfig[];
}

export interface BuiltTerraceRing {
  ring: TerraceRingConfig;
  raw: RawVoxelMesh;
  activeCells: number;
}

export interface TerracedShellResult {
  anchor: { x: number; z: number };
  rings: BuiltTerraceRing[];
  totalTriangles: number;
  totalQuads: number;
}

/**
 * Build one ring of the 2.5D stepped voxel terrain shell with 2D greedy tread merging,
 * horizontal riser run merging, 4-neighbor corner AO, and boundary skirts.
 */
export function buildTerraceRingMesh(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts: BuildTerracedShellOptions = {},
): BuiltTerraceRing {
  const sp = getTerrainShellPalette();
  const entries = sp.palette.entries;
  const { cellSize, stepY, innerHalf, outerHalf, circularOuter, skirtDepth } = ring;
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

  let activeCells = 0;

  // 1. Sample cell heights across `[-1..N] x [-1..N]`
  const roadFlags = new Uint8Array(totalGrid);
  for (let j = -1; j <= N; j++) {
    const wz = originZ + (j + 0.5) * cellSize;
    const dz = wz - anchor.z;
    const rowOff = (j + 1) * stride;
    for (let i = -1; i <= N; i++) {
      const wx = originX + (i + 0.5) * cellSize;
      const dx = wx - anchor.x;
      const rad = Math.hypot(dx, dz);
      const idx = rowOff + (i + 1);

      const sample = sampleTerraceCellHeight(hf, wx, wz, rad, ring, channel);
      const onRoad = !sample.wet && cellSize <= 8 && isRoadCellAt(roadCells, wx, wz);
      if (onRoad) {
        // Quantize road deck cleanly to 0.05 m steps strictly below hf.height (-0.04 m) so raised 3D crosswalks,
        // lane lines, curbs, stone paving, street props, and voxel cars sit cleanly above the dark asphalt!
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
        const cheb = Math.max(Math.abs(dx), Math.abs(dz));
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

  if (activeCells === 0) {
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

  // 2. Classify tread & riser material IDs + quantized height key for greedy tread merging
  const treadMats = new Uint16Array(N * N);
  const riserMats = new Uint16Array(N * N);
  const aoPacked = new Uint8Array(N * N);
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

      // Bank proximity within ~16 m of the wet Kamo River channel (`1..maxBankCells` cells)
      let bankDist: 0 | 1 | 2 | 3 = 0;
      let waterLevelAboveBase = 0;
      if (!wet && channel) {
        const maxBankCells = Math.max(1, Math.min(4, Math.round(16 / cellSize)));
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
          for (let d = 2; d <= maxBankCells; d++) {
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
      if (!wet && !roadFlags[gIdx] && cellSize <= 4 && slope < 0.055 && bankDist === 0 && woodlandCov < 0.25 && heights[gIdx] > baseY - 0.02) {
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

      // 4-neighbor corner AO where adjacent terrace cells stand higher than `y`
      const eps = 0.08;
      const hW = heights[gIdx - 1] > y + eps;
      const hE = heights[gIdx + 1] > y + eps;
      const hN = heights[gIdx - stride] > y + eps;
      const hS = heights[gIdx + stride] > y + eps;
      const hNW = heights[gIdx - stride - 1] > y + eps;
      const hNE = heights[gIdx - stride + 1] > y + eps;
      const hSW = heights[gIdx + stride - 1] > y + eps;
      const hSE = heights[gIdx + stride + 1] > y + eps;

      // Corner order matching top quad: c0=(x0,z0)=NW, c1=(x0,z1)=SW, c2=(x1,z1)=SE, c3=(x1,z0)=NE
      const ao00 = voxelCornerOcclusion(hW, hN, hNW);
      const ao01 = voxelCornerOcclusion(hW, hS, hSW);
      const ao11 = voxelCornerOcclusion(hE, hS, hSE);
      const ao10 = voxelCornerOcclusion(hE, hN, hNE);
      aoPacked[localIdx] = (ao00 << 6) | (ao01 << 4) | (ao11 << 2) | ao10;
    }
  }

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

  const invCell = 1 / cellSize;
  const invStepY = 1 / stepY;

  const pushQuad = (
    c0x: number, c0y: number, c0z: number, u0: number, v0: number, a0: number,
    c1x: number, c1y: number, c1z: number, u1: number, v1: number, a1: number,
    c2x: number, c2y: number, c2z: number, u2: number, v2: number, a2: number,
    c3x: number, c3y: number, c3z: number, u3: number, v3: number, a3: number,
    nx: number, ny: number, nz: number,
    rgb: LinearRGB,
  ) => {
    const base = positions.length / 3;
    positions.push(c0x, c0y, c0z, c1x, c1y, c1z, c2x, c2y, c2z, c3x, c3y, c3z);
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    colors.push(
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
      rgb[0], rgb[1], rgb[2],
    );
    voxels.push(u0, v0, a0, 0, u1, v1, a1, 0, u2, v2, a2, 0, u3, v3, a3, 0);

    const flipDiag = a0 + a2 < a1 + a3;
    if (!flipDiag) {
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    } else {
      indices.push(base + 1, base + 2, base + 3, base + 1, base + 3, base);
    }
    quadCount++;

    const xs0 = Math.min(c0x, c2x);
    const xs1 = Math.max(c0x, c2x);
    const ys0 = Math.min(c0y, c1y, c2y, c3y);
    const ys1 = Math.max(c0y, c1y, c2y, c3y);
    const zs0 = Math.min(c0z, c2z);
    const zs1 = Math.max(c0z, c2z);
    if (xs0 < minX) minX = xs0;
    if (ys0 < minY) minY = ys0;
    if (zs0 < minZ) minZ = zs0;
    if (xs1 > maxX) maxX = xs1;
    if (ys1 > maxY) maxY = ys1;
    if (zs1 > maxZ) maxZ = zs1;
  };

  // 3. 2D Greedy Merge of Horizontal Top Treads (`+Y` normal)
  const consumed = new Uint8Array(N * N);
  const canMergeTread = (idxA: number, gA: number, idxB: number, gB: number): boolean => {
    if (consumed[idxB] || !activeFlags[gB]) return false;
    if (treadMats[idxA] !== treadMats[idxB] || aoPacked[idxA] !== aoPacked[idxB]) return false;
    return Math.abs(heights[gA] - heights[gB]) <= 1e-4;
  };

  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; ) {
      const lIdx = j * N + i;
      const gIdx = (j + 1) * stride + (i + 1);
      if (consumed[lIdx] || !activeFlags[gIdx]) {
        i++;
        continue;
      }
      let w = 1;
      while (i + w < N && canMergeTread(lIdx, gIdx, lIdx + w, gIdx + w)) w++;
      let h = 1;
      outer: while (j + h < N) {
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
      const rgb = entries[treadMats[lIdx]].rgb;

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
        0, 1, 0,
        rgb,
      );
      i += w;
    }
  }

  // 4. Vertical Cliff / Riser Faces (`+X, -X, +Z, -Z`) with collinear run merging & boundary skirts
  const evalRiserSpan = (gCurr: number, gNeigh: number): [number, number] | null => {
    const yTop = heights[gCurr];
    const yNeigh = heights[gNeigh];
    if (activeFlags[gNeigh]) {
      if (yTop <= yNeigh + 1e-3) return null;
      return [yNeigh, yTop];
    }
    // Ring boundary edge: emit full protective downward skirt so neighboring ring / base terrain has zero crack
    const yBot = Math.min(yNeigh, baseHeights[gCurr], yTop) - skirtDepth;
    if (yTop <= yBot + 1e-3) return null;
    return [yBot, yTop];
  };

  const aoTop = 1.0;
  const aoBot = 0.72;

  // +X and -X vertical risers (merge runs along Z)
  for (const dirX of [1, -1] as const) {
    for (let i = 0; i < N; i++) {
      const planeX = originX + (dirX === 1 ? i + 1 : i) * cellSize;
      for (let j = 0; j < N; ) {
        const gIdx = (j + 1) * stride + (i + 1);
        if (!activeFlags[gIdx]) {
          j++;
          continue;
        }
        const span = evalRiserSpan(gIdx, gIdx + dirX);
        if (!span) {
          j++;
          continue;
        }
        const [yBot, yTop] = span;
        const mat = riserMats[j * N + i];
        let run = 1;
        while (j + run < N) {
          const gNext = (j + 1 + run) * stride + (i + 1);
          if (!activeFlags[gNext] || riserMats[(j + run) * N + i] !== mat) break;
          const nextSpan = evalRiserSpan(gNext, gNext + dirX);
          if (!nextSpan || Math.abs(nextSpan[0] - yBot) > 1e-3 || Math.abs(nextSpan[1] - yTop) > 1e-3) break;
          run++;
        }

        const z0 = originZ + j * cellSize;
        const z1 = originZ + (j + run) * cellSize;
        const u0 = z0 * invCell;
        const u1 = z1 * invCell;
        const vBot = yBot * invStepY;
        const vTop = yTop * invStepY;
        const rgb = entries[mat].rgb;

        if (dirX === 1) {
          // +X normal: (x1, yBot, z1) -> (x1, yBot, z0) -> (x1, yTop, z0) -> (x1, yTop, z1)
          pushQuad(
            planeX, yBot, z1, u1, vBot, aoBot,
            planeX, yBot, z0, u0, vBot, aoBot,
            planeX, yTop, z0, u0, vTop, aoTop,
            planeX, yTop, z1, u1, vTop, aoTop,
            1, 0, 0,
            rgb,
          );
        } else {
          // -X normal: (x0, yBot, z0) -> (x0, yBot, z1) -> (x0, yTop, z1) -> (x0, yTop, z0)
          pushQuad(
            planeX, yBot, z0, u0, vBot, aoBot,
            planeX, yBot, z1, u1, vBot, aoBot,
            planeX, yTop, z1, u1, vTop, aoTop,
            planeX, yTop, z0, u0, vTop, aoTop,
            -1, 0, 0,
            rgb,
          );
        }
        j += run;
      }
    }
  }

  // +Z and -Z vertical risers (merge runs along X)
  for (const dirZ of [1, -1] as const) {
    for (let j = 0; j < N; j++) {
      const planeZ = originZ + (dirZ === 1 ? j + 1 : j) * cellSize;
      const gRow = (j + 1) * stride;
      const lRow = j * N;
      for (let i = 0; i < N; ) {
        const gIdx = gRow + (i + 1);
        if (!activeFlags[gIdx]) {
          i++;
          continue;
        }
        const span = evalRiserSpan(gIdx, gIdx + dirZ * stride);
        if (!span) {
          i++;
          continue;
        }
        const [yBot, yTop] = span;
        const mat = riserMats[lRow + i];
        let run = 1;
        while (i + run < N) {
          const gNext = gRow + (i + 1 + run);
          if (!activeFlags[gNext] || riserMats[lRow + i + run] !== mat) break;
          const nextSpan = evalRiserSpan(gNext, gNext + dirZ * stride);
          if (!nextSpan || Math.abs(nextSpan[0] - yBot) > 1e-3 || Math.abs(nextSpan[1] - yTop) > 1e-3) break;
          run++;
        }

        const x0 = originX + i * cellSize;
        const x1 = originX + (i + run) * cellSize;
        const u0 = x0 * invCell;
        const u1 = x1 * invCell;
        const vBot = yBot * invStepY;
        const vTop = yTop * invStepY;
        const rgb = entries[mat].rgb;

        if (dirZ === 1) {
          // +Z normal: (x0, yBot, z1) -> (x1, yBot, z1) -> (x1, yTop, z1) -> (x0, yTop, z1)
          pushQuad(
            x0, yBot, planeZ, u0, vBot, aoBot,
            x1, yBot, planeZ, u1, vBot, aoBot,
            x1, yTop, planeZ, u1, vTop, aoTop,
            x0, yTop, planeZ, u0, vTop, aoTop,
            0, 0, 1,
            rgb,
          );
        } else {
          // -Z normal: (x1, yBot, z0) -> (x0, yBot, z0) -> (x0, yTop, z0) -> (x1, yTop, z0)
          pushQuad(
            x1, yBot, planeZ, u1, vBot, aoBot,
            x0, yBot, planeZ, u0, vBot, aoBot,
            x0, yTop, planeZ, u0, vTop, aoTop,
            x1, yTop, planeZ, u1, vTop, aoTop,
            0, 0, -1,
            rgb,
          );
        }
        i += run;
      }
    }
  }

  if (quadCount === 0) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }

  return {
    ring,
    activeCells,
    raw: {
      positions: new Float32Array(positions),
      normals: new Float32Array(normals),
      colors: new Float32Array(colors),
      voxels: new Float32Array(voxels),
      indices: new Uint32Array(indices),
      voxelCount: activeCells,
      quadCount,
      triangleCount: quadCount * 2,
      bounds: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      },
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
  const ringConfigs = opts.rings ?? TERRACE_RINGS;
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

/**
 * Option 2 Voxel Terrain:
 * - Zero-shimmer adaptive power-of-two Voxel-Mosaic base terrain shader (preserving all `buildTerrain` hooks & uniforms)
 * - Genuine 3D Terraced Near Voxel Shell (`terraceGroup`, 3 rings out to ~1550 m, rebuilt when camera moves > 80 m)
 * - Depressed Kamo River channel bed + Kyoto stone masonry embankments (`VOXEL_PALETTE.riverStone*`) so realistic
 *   reflective water (`water.ts`) stays 100% unchanged with ZERO z-fighting.
 */
export function buildVoxelTerrain(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  initialEye: { x: number; y?: number; z: number },
  tex: TerrainTextures,
  segments = 640,
  initialPositions?: Float32Array,
) {
  let channel: KamoChannel | undefined;
  let woodlandSampler: WoodlandCpuSampler | null = null;
  let roadCells: Set<number> | null = null;
  let activeCenter = { x: initialEye.x, z: initialEye.z };
  let activeAnchored = false;
  const center = { x: initialEye.x, z: initialEye.z };

  const expectedLen = (segments + 1) * (segments + 1) * 3;
  const pos =
    initialPositions && initialPositions.length === expectedLen
      ? initialPositions
      : terrainPositions(hf, center, segments);

  let currentRegionalNormal: THREE.Texture | null = tex.regional?.normal ?? null;
  const localNormals = packLocalNormals(tex.normalNear, currentRegionalNormal ?? undefined);

  const sheets = tex.sheets ?? [{ id: 'city', box: tex.aerialCityBox, uv: [0, 0, 1, 1] as Box }];
  const initialAnchor = snapTerraceAnchor(initialEye.x, initialEye.z);

  const uniforms = {
    ...env,
    ...voxelLights.uniforms,
    uTerrainBounds: { value: v4(hf.bounds) },
    uSurveyOn: { value: 0 },
    uAerialWide: { value: tex.aerialWide },
    uAerialWideBox: { value: v4(tex.aerialWideBox) },
    uAerialCity: { value: tex.aerialCity ?? tex.aerialWide },
    uSheetBoxes: { value: sheets.map((sheet) => v4(sheet.box)) },
    uSheetUVs: { value: sheets.map((sheet) => v4(sheet.uv)) },
    uRegionClose: { value: 0 },
    uCityOn: { value: tex.aerialCity ? 1 : 0 },
    uWoodland: { value: tex.aerialWide },
    uWoodlandBox: { value: v4(tex.aerialWideBox) },
    uWoodlandOn: { value: 0 },
    uTempleGrounds: { value: new THREE.Vector4(KINKAKU_LOCAL.x, KINKAKU_LOCAL.z, KIYOMIZU_LOCAL.x, KIYOMIZU_LOCAL.z) },
    uNormalFar: { value: tex.normalFar },
    uNormalFarBox: { value: v4(tex.normalFarBox) },
    uLocalNormals: { value: localNormals },
    uNormalNearBox: { value: v4(tex.normalNearBox) },
    uRegionalBox: { value: v4(tex.regional?.box ?? tex.normalFarBox) },
    uRegionalOn: { value: tex.regional ? 1 : 0 },
    uOuterNormal: { value: tex.outer?.normal ?? tex.normalFar },
    uOuterPhoto: { value: tex.outer?.photo ?? tex.aerialWide },
    uOuterBox: { value: v4(tex.outer?.box ?? tex.normalFarBox) },
    uOuterOn: { value: tex.outer ? 1 : 0 },
    uOuterFadeStart: { value: -10 },
    uBayHandoff: { value: 0 },
    uKamoMask: { value: tex.aerialWide },
    uKamoBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uKamoOn: { value: 0 },
    uStrokes: { value: DAIMONJI_STROKES.map((s) => new THREE.Vector4(...s)) },
    uRoads: { value: null as THREE.Texture | null },
    uRoadBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRoadsOn: { value: 0 },
    uRegionRoads: { value: tex.aerialWide },
    uRegionRoadBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRegionRoadsOn: { value: 0 },
    /** `(anchorX, anchorZ, activeFlag)` so the smooth base mesh yields cleanly underneath the 3D terraced shell. */
    uTerraceAnchor: { value: new THREE.Vector3(initialAnchor.x, initialAnchor.z, 1) },
  };

  const photos = (tex.photos ?? []).map((box) => ({
    box: { value: v4(box) },
    map: { value: tex.aerialWide },
    on: { value: 0 },
    raw: { value: 0 },
  }));
  const photoUniforms = Object.fromEntries(
    photos.flatMap((u, i) => [
      [`uPhotoBox${i}`, u.box],
      [`uPhoto${i}`, u.map],
      [`uPhotoOn${i}`, u.on],
      [`uPhotoRaw${i}`, u.raw],
    ]),
  );
  const photoOrder = photos.length === 3 ? [0, 2, 1] : photos.map((_, i) => i);

  const material = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, ...photoUniforms },
    vertexShader: /* glsl */ `
      uniform vec3 uTerraceAnchor;
      varying vec3 vWorld;
      varying float vElevRaw;

      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vElevRaw = wp.y;
        // Yield slightly underneath the opaque 3D stepped near voxel shell (inside r < 1350 m, restoring smoothly
        // across Ring 2's 1370..1550 m blend skirt) so diagonal DEM triangles never slice across flat terrace treads.
        if (uTerraceAnchor.z > .5) {
          float rShell = length(wp.xz - uTerraceAnchor.xy);
          float shellYield = 2.65 * (1. - smoothstep(1340., 1515., rShell));
          wp.y -= shellYield;
        }
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      uniform vec4 uVLPos[${MAX_VOXEL_LIGHTS}];
      uniform vec4 uVLCol[${MAX_VOXEL_LIGHTS}];
      uniform int uVLN;
      uniform vec4 uTerrainBounds;
      uniform float uSurveyOn;
      uniform sampler2D uAerialWide;
      uniform vec4 uAerialWideBox;
      uniform sampler2D uAerialCity;
      uniform vec4 uSheetBoxes[${sheets.length}];
      uniform vec4 uSheetUVs[${sheets.length}];
      uniform float uRegionClose;
      uniform float uCityOn;
      uniform sampler2D uWoodland;
      uniform vec4 uWoodlandBox;
      uniform float uWoodlandOn;
      uniform vec4 uTempleGrounds;
      uniform sampler2D uNormalFar;
      uniform vec4 uNormalFarBox;
      uniform highp sampler2DArray uLocalNormals;
      uniform vec4 uNormalNearBox;
      uniform vec4 uRegionalBox;
      uniform float uRegionalOn;
      uniform sampler2D uOuterNormal;
      uniform sampler2D uOuterPhoto;
      uniform vec4 uOuterBox;
      uniform float uOuterOn;
      uniform float uOuterFadeStart;
      uniform float uBayHandoff;
      uniform sampler2D uKamoMask;
      uniform vec4 uKamoBox;
      uniform float uKamoOn;
      ${photos.map((_, i) => `uniform vec4 uPhotoBox${i}; uniform sampler2D uPhoto${i}; uniform float uPhotoOn${i}; uniform float uPhotoRaw${i};`).join('\n')}
      ${VOXEL_TERRAIN_ROAD_GLSL}
      ${BUILT_GLSL}
      uniform vec4 uStrokes[4];
      varying vec3 vWorld;
      varying float vElevRaw;

      vec2 boxUv(vec4 b, vec2 p){ return (p - b.xy) / (b.zw - b.xy); }
      vec4 blockPhotoSample(sampler2D image, vec4 box, vec2 p, vec2 dx, vec2 dy){
        vec2 scale = vec2(1., -1.) / (box.zw - box.xy);
        vec2 photoUv = boxUv(box, p) * vec2(1., -1.) + vec2(0., 1.);
        return textureGrad(image, photoUv, dx * scale, dy * scale);
      }
      vec3 blockPhoto(sampler2D image, vec4 box, vec2 p, vec2 dx, vec2 dy){
        return blockPhotoSample(image, box, p, dx, dy).rgb;
      }
      float segment(vec2 p, vec4 s){
        vec2 ab = s.zw - s.xy;
        return length(p - s.xy - ab * clamp(dot(p - s.xy, ab) / dot(ab, ab), 0., 1.));
      }
      float boxInset(vec4 b, vec2 p){
        vec2 d = min(p - b.xy, b.zw - p);
        return min(d.x, d.y);
      }
      float inside(vec4 b, vec2 p, float m){
        return smoothstep(0., m, boxInset(b, p));
      }
      float forestEvergreenMask(vec2 p, float elev, float nz){
        float grove = smoothstep(.30, .70, vnoise(p * .004545) * .72 + vnoise(p * .01333) * .28);
        float elevBias = smoothstep(180., 580., elev) * .34;
        float northBias = (1. - smoothstep(-.32, .18, nz)) * .16;
        return clamp(grove * .48 + elevBias + northBias, .06, .94);
      }
      vec3 unpackLocalNormal(vec2 rg){
        vec2 xz = rg * 2. - 1.;
        return vec3(xz.x, sqrt(max(1e-4, 1. - dot(xz, xz))), xz.y);
      }

      // Sample aerial ground & woodland at quantized voxel-mosaic cell center qp while preserving
      // continuous screen-space gradients (dx, dy) so mip selection never spikes or shimmers at cell edges.
      vec3 sampleMosaicAerial(vec2 qp, vec2 dx, vec2 dy, out float mappedForestOut, out vec3 surveyOut){
        vec3 photo = vec3(0.);
        float remaining = 1., coverage = 0.;
        for (int i = ${sheets.length - 1}; i >= 0; i--) {
          vec4 box = uSheetBoxes[i], rect = uSheetUVs[i];
          float weight = inside(box, qp, 160.) * uCityOn;
          if (weight > 0. && remaining > 0.) {
            vec2 uv = mix(rect.xy, rect.zw, boxUv(box, qp) * vec2(1., -1.) + vec2(0., 1.));
            vec2 scale = (rect.zw - rect.xy) / (box.zw - box.xy) * vec2(1., -1.);
            photo += remaining * weight * textureGrad(uAerialCity, uv, dx * scale, dy * scale).rgb;
            coverage = max(coverage, weight);
            remaining *= 1. - weight;
          }
        }
        if (remaining > 0.) {
          float outer = uOuterOn * (1. - inside(uAerialWideBox, qp, 300.));
          if (outer < 1.) photo += remaining * (1. - outer) * blockPhoto(uAerialWide, uAerialWideBox, qp, dx, dy);
          if (outer > 0.) {
            float mapped = max(uSurveyOn, inside(uOuterBox, qp, 1000.));
            vec3 background = vec3(.22, .25, .22);
            if (mapped > 0.) background = mix(background, blockPhoto(uOuterPhoto, uOuterBox, qp, dx, dy), mapped);
            photo += remaining * outer * background;
          }
        }
        vec2 forestUV = (qp - uWoodlandBox.xy) / (uWoodlandBox.zw - uWoodlandBox.xy);
        mappedForestOut = textureLod(uWoodland, clamp(forestUV, 0., 1.), 0.).r * uWoodlandOn * inside(uWoodlandBox, qp, 5.);

        vec3 baseLowPhoto = uOuterOn > .5 && inside(uAerialWideBox, qp, 300.) < .5
          ? textureGrad(uOuterPhoto, clamp(boxUv(uOuterBox, qp) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.012, 0.), vec2(0., .012)).rgb
          : textureGrad(uAerialWide, clamp(boxUv(uAerialWideBox, qp) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.018, 0.), vec2(0., .018)).rgb;
        ${photoOrder.map((i) => `
        if (uPhotoOn${i} > 0.) {
          vec2 pUv${i} = boxUv(uPhotoBox${i}, qp);
          bool inBox${i} = all(greaterThan(pUv${i}, vec2(0.))) && all(lessThan(pUv${i}, vec2(1.)));
          if (inBox${i}) {
            float k = uPhotoRaw${i} > .5
              ? smoothstep(0., .10, min(min(pUv${i}.x, 1. - pUv${i}.x), min(pUv${i}.y, 1. - pUv${i}.y)))
              : inside(uPhotoBox${i}, qp, 120.) ${i === 0 ? '* (1. - coverage * (1. - uRegionClose))' : ''};
            if (k > 0.) {
              vec4 samplePhoto = blockPhotoSample(uPhoto${i}, uPhotoBox${i}, qp, dx, dy);
              if (samplePhoto.a > .02) {
                vec3 sampleRgb = samplePhoto.a < .99 ? clamp(samplePhoto.rgb / samplePhoto.a, 0., 1.) : samplePhoto.rgb;
                if (uPhotoRaw${i} > .5) {
                  vec2 texUv${i} = vec2(pUv${i}.x, 1. - pUv${i}.y);
                  vec4 mapLow${i} = textureGrad(uPhoto${i}, texUv${i}, vec2(.026, 0.), vec2(0., .026));
                  float valid${i} = smoothstep(.82, .99, mapLow${i}.a);
                  vec3 gain${i} = mix(vec3(1.), clamp((baseLowPhoto + .05) / (mapLow${i}.rgb + .05), vec3(.62), vec3(1.56)), valid${i});
                  sampleRgb = clamp(sampleRgb * gain${i}, 0., 1.);
                }
                photo = mix(photo, sampleRgb, k * samplePhoto.a);
              }
            }
          }
        }`).join('')}
        surveyOut = photo;
        return photo;
      }

      void main(){
        // 1. Uniform-flow screen derivatives (MUST precede any discard)
        vec2 p = vWorld.xz;
        float dist = length(vWorld - cameraPosition);
        vec2 dx = dFdx(p), dy = dFdy(p);
        float fwWorld = max(length(dx), length(dy));
        float fwy = max(fwidth(vElevRaw), 1e-3);

        // Adaptive power-of-two voxel-mosaic cell sizes:
        // C = 16 * exp2(ceil(log2(max(fwWorld * 5.0, 4.0) / 16.0))) with C1-smooth octave crossfade
        float octTarget = log2(max(fwWorld * 5.0, 4.0) / 16.0);
        float octHi = ceil(octTarget);
        float octLo = octHi - 1.0;
        float C1 = 16.0 * exp2(octHi);
        float C0 = max(4.0, 16.0 * exp2(octLo));
        float octMix = C1 > C0 + 0.01 ? smoothstep(0.12, 0.88, 1.0 - (octHi - octTarget)) : 0.0;

        vec2 cell0 = floor(p / C0);
        vec2 cell1 = floor(p / C1);
        vec2 p0 = (cell0 + 0.5) * C0;
        vec2 p1 = (cell1 + 0.5) * C1;
        vec2 pMosaic = mix(p0, p1, octMix);

        bool bayDiscard = uBayHandoff > .5 && p.x < ${BAY_HANDOFF.x}. && p.y > ${BAY_HANDOFF.z}.;
        vec2 riverUv = boxUv(uKamoBox, p);
        vec2 river = texture2D(uKamoMask, riverUv).rg * inside(uKamoBox, p, 1.) * uKamoOn;

        // Quantized mosaic terrain normals across the two octaves via explicit LOD 0 (no mip-gradient corruption)
        vec4 basinSurface = textureLod(uNormalFar, boxUv(uNormalFarBox, pMosaic), 0.);
        vec4 outerSurface = textureLod(uOuterNormal, boxUv(uOuterBox, pMosaic), 0.);
        vec3 nf = basinSurface.xyz * 2. - 1.;
        vec3 nn = unpackLocalNormal(textureLod(uLocalNormals, vec3(boxUv(uNormalNearBox, pMosaic), 0.), 0.).rg);
        vec3 no = outerSurface.xyz * 2. - 1.;
        float basin = inside(uNormalFarBox, p, 300.);
        nf = mix(nf, mix(no, nf, basin), uOuterOn);
        vec3 n = normalize(mix(nf, nn, inside(uNormalNearBox, p, 300.)));
        float regional = inside(uRegionalBox, p, 120.) * uRegionalOn;
        vec3 nr = unpackLocalNormal(textureLod(uLocalNormals, vec3(boxUv(uRegionalBox, pMosaic), 1.), 0.).rg);
        n = normalize(mix(n, nr, regional));

        // Two-octave zero-shimmer voxel-mosaic aerial + woodland sampling
        float mf0 = 0., mf1 = 0.;
        vec3 sv0 = vec3(0.), sv1 = vec3(0.);
        vec3 photo0 = sampleMosaicAerial(p0, dx, dy, mf0, sv0);
        vec3 photo1 = octMix > .001 ? sampleMosaicAerial(p1, dx, dy, mf1, sv1) : photo0;

        // Subtle world-locked per-voxel block tone variation, crossfaded cleanly across octaves
        float tone0 = 1. + (hash12(cell0 + 19.7) * 2. - 1.) * .048;
        float tone1 = 1. + (hash12(cell1 + 19.7) * 2. - 1.) * .048;
        vec3 photo = mix(photo0 * tone0, photo1 * tone1, octMix);
        vec3 surveyPhoto = mix(sv0 * tone0, sv1 * tone1, octMix);
        float mappedForest = mix(mf0, mf1, octMix);

        float photoGreen = smoothstep(.0, .05, photo.g - max(photo.r, photo.b * .9)) * (1. - smoothstep(.05, .2, dot(photo, vec3(.33))));
        float green = max(photoGreen, mappedForest);
        // Harmonize woodland toward MagicaVoxel Kyoto cedar/moss greens
        photo = mix(photo, mix(photo, vec3(.105, .178, .068), mix(.65, .40, photoGreen)), mappedForest);

        vec3 albedo = photo * .68 * mix(vec3(1.), vec3(1.06, 1.02, .88), green);
        albedo = mix(vec3(dot(albedo, vec3(.3, .55, .15))), albedo, .94);

        // Kamo riverbank masonry/gravel fringe
        float bank = clamp((river.g - river.r) * 2.2, 0., .92);
        albedo = mix(albedo, vec3(.254, .223, .168), bank);

        float garden = max(
          1. - smoothstep(120., 240., length(p - uTempleGrounds.xy)),
          1. - smoothstep(100., 220., length(p - uTempleGrounds.zw))
        );
        float chroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
        float neutral = 1. - smoothstep(.025, .095, chroma);
        float luminance = dot(albedo, vec3(.3, .55, .15));
        albedo = mix(albedo, albedo / (1. + luminance * 2.8), neutral * garden);

        float dense = builtAt(pMosaic, 40.);
        float urban = smoothstep(.04, .3, dense);
        luminance = dot(albedo, vec3(.3, .55, .15));
        float squeeze = mix(2.6, 5.5, urban);
        albedo = mix(albedo, albedo / (1. + luminance * squeeze) * vec3(1.05, 1., .91), neutral);

        // Daimonji firebed mown strips
        float fireBed = 0.;
        if (length(p - uStrokes[0].xy) < 260.) {
          float bedDist = min(min(segment(p, uStrokes[0]), segment(p, uStrokes[1])), min(segment(p, uStrokes[2]), segment(p, uStrokes[3])));
          fireBed = 1. - smoothstep(4.5, 7.5 + fwWorld, bedDist);
          albedo = mix(albedo, vec3(.19, .16, .095), fireBed * .9);
        }

        // Streets & railways from distance field (uniform control flow for roadAt)
        Road rd = roadAt(p);
        float aa = max(fwWorld * .6, .12);
        float onRoad = 1. - smoothstep(-aa, aa, rd.edge);
        float onAve = 1. - smoothstep(-aa, aa, rd.avenue);
        float walk = (1. - smoothstep(-aa, aa, rd.avenue - 3.2)) * (1. - onAve);
        float railAA = clamp(fwidth(rd.rail) * .6, .12, 6.);
        float onRail = 1. - smoothstep(-railAA, railAA, rd.rail);
        float fine = 1. - smoothstep(.6, 2.5, fwWorld);

        vec3 asphalt = vec3(.048, .054, .068);
        asphalt = mix(asphalt, asphalt * 1.24, onAve);
        float halfW = max(rd.centre - rd.avenue, 1.);
        vec2 e = vec2(1.5, 0.);
        vec2 grad = vec2(roadAt(p + e.xy).centre - roadAt(p - e.xy).centre, roadAt(p + e.yx).centre - roadAt(p - e.yx).centre);
        vec2 along = normalize(vec2(-grad.y, grad.x) + 1e-5);
        if (along.x < 0. || (abs(along.x) < 1e-4 && along.y < 0.)) along = -along;
        if (abs(along.x) > .985) along = vec2(1., 0.);
        else if (abs(along.y) > .985) along = vec2(0., 1.);
        float straight = smoothstep(.75, .95, length(grad) / 3.);
        float s = dot(p, along);
        straight *= 1. - smoothstep(1.6, 3., fwidth(s) / max(fwWorld, .05));
        float dash = smoothstep(.45, .5, fract(s / 10.)) * (1. - smoothstep(.95, 1., fract(s / 10.)));
        float lane = abs(fract(rd.centre / 3.4 + .5) - .5) * 3.4;
        float mark = 0.;
        mark += 1. - smoothstep(.12 - aa, .12 + aa, rd.centre);
        mark += (1. - smoothstep(.08 - aa, .08 + aa, lane)) * dash * straight * step(2.5, rd.centre) * step(rd.centre, halfW - 2.);
        mark += 1. - smoothstep(.08 - aa, .08 + aa, abs(rd.avenue + .7));
        mark = clamp(mark, 0., 1.) * onAve * fine * min(1., .25 / aa);
        vec3 street = mix(asphalt, vec3(.62, .62, .57), mark);
        vec3 paving = mix(vec3(.262, .238, .216), vec3(.16, .145, .12), garden);
        albedo = mix(albedo, paving, walk * .85);
        albedo = mix(albedo, street, onRoad * .98);
        albedo = mix(albedo, vec3(${RAIL_BALLAST.join(',')}), onRail * .9);

        float contact = builtAt(pMosaic, 9.);
        albedo *= 1. - .46 * smoothstep(.05, .6, contact) - .20 * urban;

        // Seasonal MagicaVoxel hillside foliage palette
        float evgCached = -1.;
        if (uAutumn > .001 || uSummer > .001) {
          evgCached = forestEvergreenMask(pMosaic, vElevRaw, n.z);
          if (uAutumn > .001) {
            float decGreen = green * (1. - evgCached * .74);
            vec3 autumnHue = mix(vec3(1.62, .58, .28), vec3(1.82, .96, .38), hash12(cell0 * .27 + 5.1));
            albedo = mix(albedo, albedo * autumnHue, decGreen * uAutumn * .70);
          }
          if (uSummer > .001) {
            albedo = mix(albedo, albedo * mix(vec3(.82, 1.20, .78), vec3(.78, 1.05, .82), evgCached), green * uSummer * .72);
          }
        }

        float farForest = smoothstep(.18, .55, mappedForest)
          * (1. - max(max(onRoad, onRail), max(bank, fireBed)))
          * (1. - urban)
          * smoothstep(850., 3400., dist);
        vec3 farCanopyAlb = vec3(0.);
        float farCanopyWeight = 0.;
        if (farForest > .001) {
          if (evgCached < 0.) evgCached = forestEvergreenMask(pMosaic, vElevRaw, n.z);
          float patchTone = mix(hash12(floor(p0 / 32.) + 3.1), hash12(floor(p1 / 64.) + 3.1), octMix);
          vec3 conAlb = vec3(.022, .058, .022);
          vec3 decAlb = vec3(.048, .096, .024);
          if (uSpring > .001) decAlb = mix(decAlb, vec3(.092, .095, .052), uSpring * .45);
          if (uSummer > .001) {
            conAlb = mix(conAlb, vec3(.018, .068, .018), uSummer);
            decAlb = mix(decAlb, vec3(.036, .118, .018), uSummer);
          }
          if (uAutumn > .001) {
            conAlb = mix(conAlb, conAlb * vec3(1.04, .97, .88), uAutumn * .25);
            vec3 autDec = mix(vec3(.22, .042, .013), vec3(.34, .148, .023), patchTone);
            decAlb = mix(decAlb, autDec, uAutumn * .72);
          }
          conAlb = mix(conAlb, vec3(.015, .044, .016), uSnow);
          decAlb = mix(decAlb, mix(vec3(.038, .028, .020), vec3(.062, .046, .033), patchTone), uSnow);
          farCanopyAlb = mix(decAlb, conAlb, evgCached) * (.86 + .28 * patchTone);
          farCanopyWeight = farForest * mix(.48, .82, smoothstep(2400., 10500., dist));
          albedo = mix(albedo, farCanopyAlb, farCanopyWeight);
        }

        // Crisp 2 m elevation terrace contour shading (-6% step bands), anti-aliased cleanly by fwidth(height)
        float terraceStep = vElevRaw * 0.5;
        float duStep = clamp(fwy * 0.5, 0.012, 0.48);
        float slopeVis = smoothstep(0.004, 0.045, 1.0 - n.y) * (1.0 - onRoad * 0.85);
        float terraceVis = (1.0 - smoothstep(0.65, 1.85, fwy)) * slopeVis;
        float twoBand = fract(terraceStep * 0.5) * 2.0;
        float shelfParity = smoothstep(0.5 - duStep, 0.5 + duStep, twoBand)
                          * (1.0 - smoothstep(1.5 - duStep, 1.5 + duStep, twoBand));
        float riserCrease = 1.0 - smoothstep(0.15 - duStep, 0.15 + duStep, fract(terraceStep));
        float terraceBand = clamp(max(shelfParity, riserCrease * 0.85), 0.0, 1.0) * terraceVis;
        albedo *= 1.0 - 0.06 * terraceBand;

        // Subtle voxel-mosaic grid micro-lines (faded cleanly by fwidth across both octaves)
        vec2 g0 = fract(p / C0);
        vec2 e0 = min(g0, 1.0 - g0);
        float fw0 = fwWorld / C0;
        vec2 l0 = 1.0 - smoothstep(vec2(0.036) - fw0, vec2(0.036) + fw0, e0);
        float grid0 = max(l0.x, l0.y) * (1.0 - octMix) * (1.0 - smoothstep(0.18, 0.34, fw0));

        vec2 g1 = fract(p / C1);
        vec2 e1 = min(g1, 1.0 - g1);
        float fw1 = fwWorld / C1;
        vec2 l1 = 1.0 - smoothstep(vec2(0.036) - fw1, vec2(0.036) + fw1, e1);
        float grid1 = max(l1.x, l1.y) * octMix * (1.0 - smoothstep(0.18, 0.34, fw1));
        float voxelGridLine = clamp(grid0 + grid1, 0.0, 1.0) * (1.0 - onRoad * 0.65);

        // Snow cover
        float snowCover = 0.;
        float snowSheenCover = 0.;
        if (uSnow > .001) {
          float evgW = evgCached >= 0. ? evgCached : forestEvergreenMask(pMosaic, vElevRaw, n.z);
          albedo = mix(albedo, albedo * vec3(.86, .74, .68) + vec3(.018, .014, .012), green * (1. - evgW) * uSnow * .52);
          float cellMottle = mix(hash12(cell0 + 41.3), hash12(cell1 + 41.3), octMix);
          snowCover = snowCoverFrom(n, vec3(p.x, vElevRaw, p.y), 0., cellMottle)
                    * (1. - green * evgW * .26 * (1. - smoothstep(.78, .96, n.y)));
          snowCover *= mix(1., mix(.28, .11, evgW), farForest);
          snowSheenCover = snowCover * (1. - farForest * .78);
          albedo = snowMixAlbedo(albedo, vWorld, snowCover);
        }

        // Uniform-flow sun shadow evaluation
        float sh = sunShadow(vWorld, n);
        float litLift = 1. + .13 * smoothstep(.64, .96, sh) * uSunbreak;
        albedo *= litLift;
        vec3 col = shade(albedo, n, vWorld, sh);
        col *= 1.0 - 0.068 * voxelGridLine;
        if (uSnow > .001) col = applySnowShading(col, n, vWorld, sh, snowSheenCover);

        // Cool cyan-teal nocturnal shadow floor (#151A1C) + warm pseudo-GI bounce from voxelLights
        if (uCity > .01) {
          col += albedo * vec3(.020, .026, .040) * uCity;
          if (uVLN > 0) {
            vec3 bounce = vec3(0.);
            for (int i = 0; i < ${MAX_VOXEL_LIGHTS}; i++) {
              if (i >= uVLN) break;
              vec3 L = uVLPos[i].xyz - vWorld;
              float d2 = dot(L, L);
              float R = uVLPos[i].w;
              if (d2 >= R * R) continue;
              float wrap = clamp((dot(n, L * inversesqrt(max(d2, 1e-4))) + .42) / 1.42, 0., 1.);
              float win = 1. - d2 / (R * R);
              float r0 = uVLCol[i].w;
              bounce += uVLCol[i].rgb * wrap / (1. + d2 / (r0 * r0)) * (win * win);
            }
            col += albedo * bounce * uCity;
          }
        }

        vec3 emit = vec3(0.);
        if (uCity > .01) {
          float inKerb = max(-rd.avenue, 0.);
          float ph = fract(s / 28.) - .5;
          float pool = exp(-inKerb * inKerb / 14.) * exp(-ph * ph * 40.);
          pool = mix(.3, pool * 1.7, (1. - smoothstep(3., 9., fwWorld)) * straight);
          emit += vec3(1., .62, .32) * .03 * (onRoad - onAve * onRoad);
          emit += vec3(1., .80, .56) * onAve * (.012 + .1 * pool) * (1. + mark * .6);
          emit += vec3(1., .82, .60) * walk * (.01 + .05 * pool);
          float halo = smoothstep(900., 4000., dist);
          emit += vec3(1., .70, .42) * exp(-max(rd.avenue, 0.) / 14.) * (1. - smoothstep(16., 30., rd.avenue)) * halo * .18;

          float distantLight = (1. - basinSurface.a) * basin
            + (1. - outerSurface.a) * (1. - basin) * uOuterOn * inside(uOuterBox, p, 120.);
          float coreInset = boxInset(uBuiltBox, p);
          float core = uRoadsOn * smoothstep(0., 180., coreInset);
          float detailed = max(
            uRoadsOn * smoothstep(-30., 0., coreInset),
            uRegionRoadsOn * smoothstep(-30., 0., boxInset(uRegionRoadBox, p))
          );
          float resolved = 1. - smoothstep(30., 110., fwWorld);
          float closeDetail = detailed * resolved;
          emit *= mix(1., resolved, max(core, detailed));
          float overviewGain = mix(.08, 1., smoothstep(1200., 4000., dist));
          vec2 lampCell = p / 18.;
          float lampSeed = hash12(floor(lampCell));
          vec2 lampAt = fract(lampCell) - .5 - (vec2(lampSeed, fract(lampSeed * 7.13)) - .5) * .5;
          float lampAA = max(fwWorld / 18., .02);
          float lampDot = 1. - smoothstep(.22 - lampAA, .22 + lampAA, length(lampAt));
          float lamps = mix(lampDot * step(lampSeed, .7) / (.7 * 3.1416 * .22 * .22), 1., smoothstep(.35, 1., lampAA * 2.));
          float overview = distantLight * overviewGain * (1. - max(core * resolved, closeDetail));
          overview = (1. - exp(-overview * 1.6)) / 1.6 * .62;
          emit = max(emit, vec3(.68, .45, .24) * overview * lamps);
          emit *= uCity * cityLightShimmer(vWorld);
        }

        if (uHighlight > 0. && uCampusDetail < .5) {
          float d = length(p - uCampus);
          float wave = mod(uTime * 40., 160.);
          float r0 = (d - 175.) / 3.5;
          float r1 = (d - 175. - wave) / 6.;
          float ring = exp(-r0 * r0) + .5 * exp(-r1 * r1) * (1. - wave / 160.);
          emit += vec3(.39, .86, .9) * ring * uHighlight * 0.55;
        }

        if (river.r > .5 || bayDiscard) discard;

        if (uSurveyOn * uOuterOn > .5) {
          float outerBlend = 1. - inside(uAerialWideBox, p, 1200.);
          if (outerBlend > 0.) {
            vec3 baseOuter = surveyedGroundAlbedo(surveyPhoto);
            if (farCanopyWeight > .001) baseOuter = mix(baseOuter, farCanopyAlb, farCanopyWeight);
            baseOuter *= 1.0 - 0.06 * terraceBand;
            vec3 albedoOuter = (uSnow > .001 ? snowMixAlbedo(baseOuter, vWorld, snowCover) : baseOuter) * litLift;
            vec3 outerCol = shade(albedoOuter, n, vWorld, sh) * (1.0 - 0.068 * voxelGridLine);
            if (uSnow > .001) outerCol = applySnowShading(outerCol, n, vWorld, sh, snowSheenCover);
            if (uCity > .01) outerCol += albedoOuter * vec3(.020, .026, .040) * uCity;
            col = mix(col, outerCol, outerBlend);
          }
        }

        vec3 ground = applyHaze(col, emit, vWorld);
        float inset = boxInset(uTerrainBounds, p);
        float edgeWidth = clamp(dist * .08, 40., 1500.);
        float skyMix = inset < edgeWidth ? smoothstep(0., edgeWidth, inset) : 1.;
        if (uOuterFadeStart >= 0.) {
          float outerAlpha = clamp((uTime - uOuterFadeStart) / .65, 0., 1.);
          if (outerAlpha < .999) {
            float outsideFar = 1. - inside(uAerialWideBox, p, 300.);
            skyMix *= mix(1., outerAlpha, outsideFar);
          }
        }
        if (skyMix < .999) {
          ground = mix(skyBackground(normalize(vWorld - cameraPosition)), ground, skyMix);
        }
        gl_FragColor = vec4(ground, 1.);
      }
    `,
  });
  material.customProgramCacheKey = () => `voxel-mosaic-terrain-${sheets.length}-${photos.length}`;

  const { mesh, position, setPositions, patchBox, setDistant: baseSetDistant } = terrainTiles(pos, segments, material);
  mesh.renderOrder = 1;
  material.depthFunc = THREE.LessDepth;

  // 3D Terraced Near Voxel Shell (`terraceGroup` inside `mesh`, shaded with `VOXEL_SHADE_GLSL`)
  const terraceMaterial = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.045,
    hueAmp: 0.018,
    seamStrength: 0.85,
    snow: true,
    cacheKey: 'voxel-terrace-shell',
  });
  void VOXEL_SHADE_GLSL;

  const terraceGroup = new THREE.Group();
  terraceGroup.name = 'voxel-terrace-shell';
  const ringMeshes: THREE.Mesh[] = [];
  for (let r = 0; r < TERRACE_RINGS.length; r++) {
    const rm = new THREE.Mesh(new THREE.BufferGeometry(), terraceMaterial);
    rm.name = `voxel-terrace-ring-${r}`;
    rm.layers.enable(1); // SHADOW_LAYER
    ringMeshes.push(rm);
    terraceGroup.add(rm);
  }
  mesh.add(terraceGroup);

  let lastShellEyeX = initialEye.x;
  let lastShellEyeZ = initialEye.z;
  let distantActive = false;
  let highAltitudeHidden = false;
  let shellDirty = false;

  const rebuildShellAt = (ex: number, ez: number) => {
    lastShellEyeX = ex;
    lastShellEyeZ = ez;
    shellDirty = false;
    const shell = buildTerracedNearShell(
      hf,
      { x: ex, z: ez },
      {
        channel,
        woodland: woodlandSampler,
        roadCells,
        bayHandoff: uniforms.uBayHandoff.value > 0.5,
      },
    );
    let anyCells = false;
    for (let r = 0; r < TERRACE_RINGS.length; r++) {
      const prevGeo = ringMeshes[r].geometry;
      const builtRing = shell.rings[r];
      if (builtRing.raw.quadCount > 0) {
        ringMeshes[r].geometry = voxelMeshToGeometry(builtRing.raw);
        ringMeshes[r].visible = true;
        anyCells = true;
      } else {
        ringMeshes[r].geometry = new THREE.BufferGeometry();
        ringMeshes[r].visible = false;
      }
      prevGeo.dispose();
    }
    const active = anyCells && !distantActive && !highAltitudeHidden;
    terraceGroup.visible = active;
    uniforms.uTerraceAnchor.value.set(shell.anchor.x, shell.anchor.z, active ? 1 : 0);
  };

  rebuildShellAt(initialEye.x, initialEye.z);

  const updateVoxelCamera = (eye: THREE.Vector3 | { x: number; y?: number; z: number }) => {
    // At high flight altitude (e.g. 787-8 cruise/approach > 320 m AGL), hide the near terrace shell and skip
    // synchronous rebuilds every 80 m so fast flight stays completely hitch-free.
    const groundY = hf.height(eye.x, eye.z);
    const agl = eye.y !== undefined ? eye.y - groundY : 0;
    const nextHigh = highAltitudeHidden ? agl > 290 : agl > 320;
    if (nextHigh !== highAltitudeHidden) {
      highAltitudeHidden = nextHigh;
      const show = !distantActive && !highAltitudeHidden && ringMeshes.some((m) => m.visible);
      terraceGroup.visible = show;
      uniforms.uTerraceAnchor.value.z = show ? 1 : 0;
    }
    if (highAltitudeHidden || distantActive) return;

    const dx = eye.x - lastShellEyeX;
    const dz = eye.z - lastShellEyeZ;
    if (shellDirty || dx * dx + dz * dz > 80 * 80) {
      rebuildShellAt(eye.x, eye.z);
    }
  };

  const setDistant = (value: boolean) => {
    distantActive = value;
    baseSetDistant(value);
    const show = !value && !highAltitudeHidden && ringMeshes.some((m) => m.visible);
    terraceGroup.visible = show;
    uniforms.uTerraceAnchor.value.z = show ? 1 : 0;
  };

  // Base terrain viewpoint caching & streaming hooks (100% compatible with `buildTerrain`)
  const cache = new Map<string, Float32Array>([[`${center.x},${center.z}`, pos]]);
  let cacheLimit = segments <= 420 ? 2 : 3;
  const trimCache = () => {
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  };
  let generation = 0;
  const prepare = (c: { x: number; z: number }, anchored = false) => {
    const key = `${anchored ? 'travel:' : ''}${c.x},${c.z}`;
    const prepared = cache.get(key) ?? terrainPositions(hf, c, segments, channel, anchored);
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
    return prepared;
  };
  const recenter = (c: { x: number; z: number }, anchored = false) => {
    generation++;
    activeCenter = { ...c };
    activeAnchored = anchored;
    setPositions(prepare(c, anchored));
    updateVoxelCamera(c);
  };
  const recenterAsync = async (c: { x: number; z: number }, onReady: () => void, anchored = true) => {
    const request = ++generation;
    const target = { x: c.x, z: c.z };
    const key = `${anchored ? 'travel:' : ''}${target.x},${target.z}`;
    const prepared =
      cache.get(key) ??
      (await terrainPositionsAsync(
        hf,
        target,
        segments,
        channel,
        () => request === generation,
        (elapsed = 0) => yieldFrameWork(elapsed),
        anchored,
      ));
    if (!prepared || request !== generation) return;
    activeCenter = target;
    activeAnchored = anchored;
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
    setPositions(prepared);
    updateVoxelCamera(target);
    onReady();
  };
  let prefetchGen = 0;
  const cancelRecenter = () => {
    generation++;
    prefetchGen++;
  };
  const prefetchAsync = async (c: { x: number; z: number }, anchored = false) => {
    const target = { x: c.x, z: c.z };
    const key = `${anchored ? 'travel:' : ''}${target.x},${target.z}`;
    if (cache.has(key)) return;
    const request = ++prefetchGen;
    const startChannel = channel;
    const prepared = await terrainPositionsAsync(
      hf,
      target,
      segments,
      startChannel,
      () => request === prefetchGen && channel === startChannel,
      (elapsed = 0) => yieldFrameWork(elapsed),
      anchored,
    );
    if (!prepared || request !== prefetchGen || channel !== startChannel) return;
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
  };
  const setCacheLimit = (limit: number) => {
    cacheLimit = Math.max(1, Math.round(limit));
    trimCache();
  };

  let currentAerialWide = tex.aerialWide;
  const setAerialWide = (next: THREE.Texture) => {
    const prev = currentAerialWide;
    if (prev === next) return;
    currentAerialWide = next;
    uniforms.uAerialWide.value = next;
    if (uniforms.uAerialCity.value === prev) uniforms.uAerialCity.value = next;
    if (uniforms.uWoodland.value === prev) uniforms.uWoodland.value = next;
    if (uniforms.uOuterPhoto.value === prev) uniforms.uOuterPhoto.value = next;
    if (uniforms.uKamoMask.value === prev) uniforms.uKamoMask.value = next;
    if (uniforms.uRegionRoads.value === prev) uniforms.uRegionRoads.value = next;
    for (const p of photos) if (p.map.value === prev) p.map.value = next;
    prev.dispose();
  };
  const setAerialCity = (next: THREE.Texture, nextSheets?: BasinSheet[]) => {
    const prev = uniforms.uAerialCity.value;
    if (prev === next) return;
    if (nextSheets && nextSheets.length === sheets.length) {
      for (let i = 0; i < nextSheets.length; i++) {
        uniforms.uSheetBoxes.value[i].set(...nextSheets[i].box);
        uniforms.uSheetUVs.value[i].set(...nextSheets[i].uv);
      }
    }
    uniforms.uAerialCity.value = next;
    uniforms.uCityOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  const setOuterPhoto = (next: THREE.Texture) => {
    const prev = uniforms.uOuterPhoto.value;
    if (prev === next) return;
    uniforms.uOuterPhoto.value = next;
    uniforms.uOuterOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  const setOuterLayer = (normal: THREE.Texture, photo: THREE.Texture, box: Box, fadeStart = -10) => {
    const prevNormal = uniforms.uOuterNormal.value;
    const prevPhoto = uniforms.uOuterPhoto.value;
    uniforms.uOuterNormal.value = normal;
    uniforms.uOuterPhoto.value = photo;
    uniforms.uOuterBox.value.set(...box);
    uniforms.uOuterOn.value = 1;
    uniforms.uOuterFadeStart.value = fadeStart;
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
    shellDirty = true;
    if (prevNormal && prevNormal !== tex.normalFar && prevNormal !== normal) prevNormal.dispose();
    if (prevPhoto && prevPhoto !== currentAerialWide && prevPhoto !== photo) prevPhoto.dispose();
  };
  const setWoodland = (texture: THREE.Texture, box: Box) => {
    const prev = uniforms.uWoodland.value;
    uniforms.uWoodland.value = texture;
    uniforms.uWoodlandBox.value.set(...box);
    uniforms.uWoodlandOn.value = 1;
    const img = texture.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
    if (img?.data && img.width && img.height && img.data.length >= img.width * img.height) {
      const stride = Math.max(1, Math.floor(img.data.length / (img.width * img.height)));
      woodlandSampler = { box, width: img.width, height: img.height, stride, data: img.data };
      shellDirty = true;
    }
    if (prev && prev !== currentAerialWide && prev !== texture) prev.dispose();
  };
  const invalidateCache = () => {
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
    shellDirty = true;
  };
  const setPhoto = (i: number, photo: THREE.Texture | null, box?: Box, raw = false) => {
    if (!photos[i]) return;
    photos[i].map.value = photo ?? currentAerialWide;
    photos[i].on.value = photo ? 1 : 0;
    photos[i].raw.value = photo && raw ? 1 : 0;
    if (box) photos[i].box.value.set(...box);
  };
  const setRoadLines = (lines: readonly LineFeature[]) => {
    roadCells = buildRoadCellSet(lines);
    shellDirty = true;
  };
  const setChannel = (next: KamoChannel, mask: THREE.Texture) => {
    const hadChannel = channel !== undefined;
    channel = next;
    uniforms.uKamoMask.value = mask;
    uniforms.uKamoBox.value.set(...next.box);
    uniforms.uKamoOn.value = 1;
    cache.clear();
    patchBox(next.box, (x, z, currentY) => next.bed(x, z, hadChannel ? hf.height(x, z) : currentY));
    const key = `${activeAnchored ? 'travel:' : ''}${activeCenter.x},${activeCenter.z}`;
    cache.set(key, position.array as Float32Array);
    shellDirty = true;
  };
  const getRegionalNormal = () => ({
    normal: currentRegionalNormal,
    box: uniforms.uRegionalBox.value.clone(),
    on: uniforms.uRegionalOn.value,
  });
  const setRegionalNormal = (normal: THREE.Texture | null, box?: Box | THREE.Vector4, on = normal ? 1 : 0) => {
    currentRegionalNormal = normal;
    const prev = uniforms.uLocalNormals.value;
    const next = packLocalNormals(tex.normalNear, normal ?? undefined);
    uniforms.uLocalNormals.value = next;
    if (box) {
      if (Array.isArray(box)) uniforms.uRegionalBox.value.set(box[0], box[1], box[2], box[3]);
      else uniforms.uRegionalBox.value.copy(box);
    }
    uniforms.uRegionalOn.value = on;
    if (prev !== next) prev.dispose();
  };

  return {
    mesh,
    terraceGroup,
    updateVoxelCamera,
    position,
    setDistant,
    uniforms,
    recenter,
    recenterAsync,
    prefetchAsync,
    cancelRecenter,
    prepare,
    setCacheLimit,
    setPhoto,
    setAerialWide,
    setAerialCity,
    setOuterPhoto,
    setOuterLayer,
    setWoodland,
    invalidateCache,
    setChannel,
    setRoadLines,
    getRegionalNormal,
    setRegionalNormal,
  };
}
