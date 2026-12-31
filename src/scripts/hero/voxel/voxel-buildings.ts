import * as THREE from 'three';
import { hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { CLASS, USAGE, type BoxBuilding, type PolyBuilding } from '../buildings-data.ts';
import { hash1 } from '../util.ts';
import { inCampus, type Box } from '../geo.ts';
import { panoramaHouses, type PlacedHouse } from '../panorama-blocks.ts';
import { BUILT_GLSL, CITY_HEIGHT_GLSL } from '../building-occlusion.ts';
import { DetailList, WALL_GLSL, PART, boxDetails, detailMesh, polyDetails } from '../building-details.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from '../geometry-memory.ts';
import type { QualityTier } from '../adaptive-quality.ts';
import { SHADOW_LAYER } from '../shadow.ts';
import {
  DEFAULT_FOCAL_PIXELS,
  buildingLodBudgetForTier,
  classifyPolyForFarLod,
  selectChunkFarLod,
  selectDetailRadiiSq,
  selectRoofLod,
  simplifyFootprintRing,
  type RoofLod,
} from '../building-lod.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VOXEL_SHADE_GLSL, type VoxelLightRig } from './voxel-shader.ts';
import type { LinearRGB } from './voxel-types.ts';
import {
  ANGLE_QUANT_RAD,
  BOX_FLAG_DRESSED,
  BOX_FLAG_HAS_ROOF,
  BOX_FLAG_REPLACEABLE,
  POLY_FLAG_DRESSED,
  POLY_FLAG_REPLACEABLE,
  VOXEL_CITY_CHUNK,
  VOXEL_DETAIL_TILE,
  VOXEL_FOOTING,
  buildingSeparation,
  collectPackedInputTransferables,
  isDetailedCampus,
  packExtrudedSteps,
  quantizeBuildingAngle,
  sanitizeBuildingHeight,
  sanitizePolyBuildingHeight,
  voxelRoofFor,
  type HeightfieldSnapshot,
  type PackedCityInput,
  type PackedDetailTileStore,
  type PackedExtrudedBuffers,
  type PackedInstancedBuffers,
  type PackedVoxelCityResult,
  type PanoramaEye,
  type VoxelCityWorkerRequest,
  type VoxelCityWorkerResponse,
} from './voxel-city-pack.ts';

export { ANGLE_QUANT_RAD, quantizeBuildingAngle, voxelRoofFor, type PanoramaEye };

/*
 * Option B Local-Orthogonal MagicaVoxel City:
 * - Preserves each building's real Kyoto street orientation (quantized to 0.5 deg) so diagonal
 *   streets never turn into jagged staircases, while every wall, eave, roof step, ridge cap,
 *   parapet, penthouse, and AC block is 100% strictly axis-aligned orthogonal voxels.
 * - Zero sloped roof triangles at ANY visual LOD:
 *     Near/Mid pitched: 5-step half-height kawara roof (0.35 m steps, 26.6 deg Kyoto 5-sun pitch)
 *     Far pitched:      2-step orthogonal kawara roof (34 tris, zero sloped triangles)
 *     Ultra-far box:    merged orthogonal block
 *     Flat/commercial:  watertight parapet roofline, shader-framed terrace, penthouse & AC block
 * - Dedicated Layer-1 shadow proxies (10-tri flat box, 14-tri pitched prism, far merged boxes/polys)
 *   sharing instance buffers for zero duplicate VRAM and -85..95% shadow pass triangles.
 * - Unified VOXEL_SHADE_GLSL shading + VoxelLightRig nocturnal pseudo-GI bounce + 0.50 m facade grid.
 */

const CHUNK = VOXEL_CITY_CHUNK;
/** Edge of one facade voxel block in metres (0.50 m). */
export const VOXEL_FACADE_STEP = 0.5;
/** Near/Mid pitched kawara step count (5 half-height steps, ~0.35 m treads). */
export const NEAR_ROOF_STEPS = 5;
/** Far pitched kawara step count (2 orthogonal steps, 34 tris, zero sloped triangles). */
export const FAR_ROOF_STEPS = 2;
/** Default max materialized 400 m facade-detail tiles kept resident in GPU memory. */
export const DEFAULT_MAX_BUILT_DETAIL_TILES = 16;
/** Default distance (metres) beyond which resident detail tiles are eligible for LRU eviction. */
export const DEFAULT_DETAIL_EVICT_DISTANCE = 1500;
/** Duration (seconds) of the screen-door dithered cross-fade between chunk LOD levels. */
const LOD_FADE_SECONDS = 0.28;
// The flat shape starts with four walls and a deck. Cut the draw before
// the mechanical blocks on Tier 0, preserving the shader parapet and UVs.
const FLAT_SHELL_INDICES = 10 * 3;
/** Size of the tiles facade details are modelled and shown in. */
const DETAIL_TILE = VOXEL_DETAIL_TILE;
/** Walls run this far below the ground so buildings on slopes never float. */
const FOOTING = VOXEL_FOOTING;
/** Minimum building count to offload CPU geometry packing into `voxel-city.worker.ts`. */
const WORKER_MIN_BUILDINGS = 2000;

export interface VoxelCityLodOptions {
  tier?: QualityTier;
  focalPixels?: number;
  groundY?: number;
  dt?: number;
}

export interface VoxelCityBuildOptions {
  /**
   * Drop the lazy 400 m facade-detail tile store immediately and never materialize
   * per-tile detail meshes (recommended on mobile / low-memory devices).
   */
  disableDetailStore?: boolean;
  /**
   * Maximum number of materialized 400 m detail tiles kept resident in GPU memory.
   * Distant tiles (> `detailEvictDistance`) are evicted LRU-first when over budget.
   * Defaults to 16 (or 0 when `disableDetailStore` is true).
   */
  maxBuiltDetailTiles?: number;
  /**
   * Distance (metres) beyond which a materialized detail tile becomes eligible for
   * LRU eviction when over `maxBuiltDetailTiles`. Defaults to 1500.
   */
  detailEvictDistance?: number;
  /**
   * When true, `updateLod` snaps LOD visibility on steady opaque materials without
   * switching to Bayer `fadeMaterial` until `enableFadeMaterials()` is called,
   * preventing synchronous shader-compile stalls on Frames 1-3 before deferred fade
   * shaders finish compiling post-open. Defaults to `false`.
   */
  deferFadeUntilEnabled?: boolean;
}

export type VoxelCityData = { boxes: BoxBuilding[]; polys: PolyBuilding[] };
export type VoxelCityPredicate = (b: BoxBuilding | PolyBuilding) => boolean;
export type VoxelCityHeightfield = Pick<Heightfield, 'height'> & {
  snapshot?: () => HeightfieldSnapshot;
};

const separation = buildingSeparation;

/** Format a linear RGB tuple as a GLSL vec3 literal. */
function glVec3(c: LinearRGB): string {
  return `vec3(${c[0].toFixed(4)}, ${c[1].toFixed(4)}, ${c[2].toFixed(4)})`;
}

/* ---------- strictly axis-aligned voxel unit shapes ---------- */

type AxisNormal = readonly [1, 0, 0] | readonly [-1, 0, 0] | readonly [0, 1, 0] | readonly [0, -1, 0] | readonly [0, 0, 1] | readonly [0, 0, -1];

interface VoxelUnitFace {
  pts: readonly (readonly [number, number, number])[];
  n: AxisNormal;
  /**
   * Architectural role:
   * 0 = main facade wall
   * 1 = stepped kawara roof tile (tread or riser)
   * 2 = stepped gable wall / hip step end
   * 3 = flat rooftop recessed terrace floor
   * 4 = dark kawara ridge cap block (tileRidge)
   * 5 = wooden eaves soffit / gable fascia trim
   * 6 = concrete parapet / penthouse / cornice ledge
   * 7 = rooftop voxel AC unit block
   */
  role: number;
  /** Coded half-width or rim marker (default 0.5). */
  level?: number;
  /** Sub-part decoder flag for vertex shader (0 = outer, 1 = inner/eaves, 2 = ridge/penthouse, 3/4 = AC, 5 = cornice). */
  part?: number;
  /** Discrete roof course index `0..N-1` (used for alternating +/-6% kawara course brightness). */
  step?: number;
}

/**
 * Assemble an instanced unit shape from strictly axis-aligned quads.
 * Every triangle is wound counter-clockwise around its exact orthogonal face normal.
 */
function buildVoxelUnitShape(faces: readonly VoxelUnitFace[]): THREE.InstancedBufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const role: number[] = [];
  const level: number[] = [];
  const part: number[] = [];
  const step: number[] = [];
  const indices: number[] = [];

  for (const f of faces) {
    const l = f.level ?? 0.5;
    const pt = f.part ?? 0;
    const st = f.step ?? 0;
    const corners = new Map<readonly [number, number, number], number>();
    const emitTri = (
      a: readonly [number, number, number],
      b: readonly [number, number, number],
      c: readonly [number, number, number],
    ) => {
      const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
      const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
      const cx = aby * acz - abz * acy;
      const cy = abz * acx - abx * acz;
      const cz = abx * acy - aby * acx;
      const flip = cx * f.n[0] + cy * f.n[1] + cz * f.n[2] < 0;
      const ordered = flip ? [a, c, b] : [a, b, c];
      for (const p of ordered) {
        const idx = corners.get(p);
        if (idx !== undefined) {
          indices.push(idx);
          continue;
        }
        const nextIdx = role.length;
        corners.set(p, nextIdx);
        indices.push(nextIdx);
        pos.push(p[0], p[1], p[2]);
        nrm.push(f.n[0], f.n[1], f.n[2]);
        role.push(f.role);
        level.push(l);
        part.push(pt);
        step.push(st);
      }
    };
    emitTri(f.pts[0], f.pts[1], f.pts[2]);
    if (f.pts.length === 4) emitTri(f.pts[0], f.pts[2], f.pts[3]);
  }

  const g = new THREE.InstancedBufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('aRole', new THREE.Float32BufferAttribute(role, 1));
  g.setAttribute('aLevel', new THREE.Float32BufferAttribute(level, 1));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setAttribute('aStep', new THREE.Float32BufferAttribute(step, 1));
  return g;
}

const WALL_FACES: readonly VoxelUnitFace[] = [
  { pts: [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, 0, 1], role: 0 },
  { pts: [[0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, -0.5], [0.5, 1, -0.5]], n: [0, 0, -1], role: 0 },
  { pts: [[0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5]], n: [1, 0, 0], role: 0 },
  { pts: [[-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0.5], [-0.5, 1, -0.5]], n: [-1, 0, 0], role: 0 },
];

/** Helper: append the 5 exposed orthogonal faces of an axis-aligned rooftop block (top + 4 sides). */
function pushTopBlockFaces(
  out: VoxelUnitFace[],
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  role: number,
  part: number,
  step = 0,
): void {
  out.push(
    { pts: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], n: [0, 1, 0], role, part, step },
    { pts: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], n: [0, 0, 1], role, part, step },
    { pts: [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]], n: [0, 0, -1], role, part, step },
    { pts: [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]], n: [1, 0, 0], role, part, step },
    { pts: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], n: [-1, 0, 0], role, part, step },
  );
}

/**
 * Flat/modern/commercial voxel building unit shape (30 triangles, strictly axis-aligned):
 * - 4 outer walls rising to the parapet roofline (8 tris)
 * - Watertight rooftop deck with anti-aliased fragment parapet coping & recessed terrace (2 tris)
 * - Rooftop mechanical penthouse block (10 tris) + 1 voxel AC unit block (10 tris) on tall non-houses
 */
export function createVoxelFlatShape(): THREE.InstancedBufferGeometry {
  const faces: VoxelUnitFace[] = [...WALL_FACES];

  // Watertight top roof deck at parapet top (step = 1 flags FS parapet coping rim + inner shadow)
  faces.push({
    pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]],
    n: [0, 1, 0],
    role: 3,
    part: 1,
    step: 1,
  });

  // Rooftop mechanical penthouse block (unit cube in [-0.5..0.5] x [0..1] x [-0.5..0.5], decoded in VS via aPart = 2)
  pushTopBlockFaces(faces, -0.5, 0.5, 0, 1, -0.5, 0.5, 6, 2);

  // Single voxel AC unit block sitting on the terrace (decoded in VS via aPart = 3)
  pushTopBlockFaces(faces, -0.5, 0.5, 0, 1, -0.5, 0.5, 7, 3);

  return buildVoxelUnitShape(faces);
}

/**
 * Stepped orthogonal kawara voxel roof unit shape (ZERO sloped faces!).
 * - `steps = 5` (`NEAR_ROOF_STEPS`): crisp 5-step half-height Kyoto kawara roof (152 tris;
 *   merges top step, keeps lower eave bargeboard soffits/lips, eave soffits & ridge cap while
 *   omitting unseen upper-step undersides/lips)
 * - `steps = 2` (`FAR_ROOF_STEPS`): compact 2-step mid-range roof (34 tris; strips sub-pixel
 *   bargeboards, downward eave soffits & 0.26 m ridge cap while keeping orthogonal stepped silhouette)
 */
export function createVoxelPitchedShape(steps: number): THREE.InstancedBufferGeometry {
  const N = Math.max(2, Math.floor(steps));
  const includeNearTrim = N > FAR_ROOF_STEPS;
  const faces: VoxelUnitFace[] = [...WALL_FACES];

  for (let k = 0; k < N; k++) {
    const w = 0.5 * (1 - k / N);
    const inner = k < N - 1 ? 0.5 * (1 - (k + 1) / N) : 0;
    const y0 = 1 + k / N;
    const y1 = 1 + (k + 1) / N;

    // Long-side horizontal treads (+Z and -Z; top step inner === 0 merges into one contiguous quad)
    if (inner > 0) {
      faces.push({ pts: [[-0.5, y1, inner], [0.5, y1, inner], [0.5, y1, w], [-0.5, y1, w]], n: [0, 1, 0], role: 1, level: w, step: k });
      faces.push({ pts: [[-0.5, y1, -w], [0.5, y1, -w], [0.5, y1, -inner], [-0.5, y1, -inner]], n: [0, 1, 0], role: 1, level: w, step: k });
    } else {
      faces.push({ pts: [[-0.5, y1, -w], [0.5, y1, -w], [0.5, y1, w], [-0.5, y1, w]], n: [0, 1, 0], role: 1, level: w, step: k });
    }

    // Hip-end treads (collapse cleanly to zero width on gable roofs when hip == 0)
    if (inner > 0) {
      faces.push({ pts: [[0.5, y1, -inner], [0.5, y1, inner], [0.25, y1, inner], [0.25, y1, -inner]], n: [0, 1, 0], role: 1, level: w, step: k });
      faces.push({ pts: [[-0.25, y1, -inner], [-0.25, y1, inner], [-0.5, y1, inner], [-0.5, y1, -inner]], n: [0, 1, 0], role: 1, level: w, step: k });
    }

    // Long-side vertical risers (+Z and -Z)
    faces.push({ pts: [[-0.5, y0, w], [0.5, y0, w], [0.5, y1, w], [-0.5, y1, w]], n: [0, 0, 1], role: 1, level: w, step: k });
    faces.push({ pts: [[0.5, y0, -w], [-0.5, y0, -w], [-0.5, y1, -w], [0.5, y1, -w]], n: [0, 0, -1], role: 1, level: w, step: k });

    // Gable wall / hip end risers (+X and -X)
    faces.push({ pts: [[0.5, y0, w], [0.5, y0, -w], [0.5, y1, -w], [0.5, y1, w]], n: [1, 0, 0], role: 2, level: w, step: k });
    faces.push({ pts: [[-0.5, y0, -w], [-0.5, y0, w], [-0.5, y1, w], [-0.5, y1, -w]], n: [-1, 0, 0], role: 2, level: w, step: k });

    // Near stepped gable bargeboard overhang (けらば, role = 5, part = 3; collapsed on hip roofs, stripped on far 2-step):
    if (includeNearTrim) {
      // Outer X fascia caps at x = ±0.55 (decoded in VS to ±(w/2 + ohX); top step merges into 2 quads)
      if (inner > 0) {
        faces.push({ pts: [[0.55, y0, w], [0.55, y0, inner], [0.55, y1, inner], [0.55, y1, w]], n: [1, 0, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[0.55, y0, -inner], [0.55, y0, -w], [0.55, y1, -w], [0.55, y1, -inner]], n: [1, 0, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[-0.55, y0, inner], [-0.55, y0, w], [-0.55, y1, w], [-0.55, y1, inner]], n: [-1, 0, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[-0.55, y0, -w], [-0.55, y0, -inner], [-0.55, y1, -inner], [-0.55, y1, -w]], n: [-1, 0, 0], role: 5, level: w, part: 3, step: k });
      } else {
        faces.push({ pts: [[0.55, y0, w], [0.55, y0, -w], [0.55, y1, -w], [0.55, y1, w]], n: [1, 0, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[-0.55, y0, -w], [-0.55, y0, w], [-0.55, y1, w], [-0.55, y1, -w]], n: [-1, 0, 0], role: 5, level: w, part: 3, step: k });
      }

      // Lowest eave step (k === 0) protrudes past ±d/2: keep underside soffits & inner Z lips there,
      // while omitting unseen underside soffits & interior Z lips on upper steps backed directly by the gable wall.
      if (k === 0) {
        faces.push({ pts: [[0.5, y0, inner], [0.55, y0, inner], [0.55, y0, w], [0.5, y0, w]], n: [0, -1, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[0.5, y0, -w], [0.55, y0, -w], [0.55, y0, -inner], [0.5, y0, -inner]], n: [0, -1, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[-0.55, y0, inner], [-0.5, y0, inner], [-0.5, y0, w], [-0.55, y0, w]], n: [0, -1, 0], role: 5, level: w, part: 3, step: k });
        faces.push({ pts: [[-0.55, y0, -w], [-0.5, y0, -w], [-0.5, y0, -inner], [-0.55, y0, -inner]], n: [0, -1, 0], role: 5, level: w, part: 3, step: k });

        if (inner > 0) {
          faces.push({ pts: [[0.55, y0, inner], [0.5, y0, inner], [0.5, y1, inner], [0.55, y1, inner]], n: [0, 0, -1], role: 5, level: w, part: 3, step: k });
          faces.push({ pts: [[0.5, y0, -inner], [0.55, y0, -inner], [0.55, y1, -inner], [0.5, y1, -inner]], n: [0, 0, 1], role: 5, level: w, part: 3, step: k });
          faces.push({ pts: [[-0.5, y0, inner], [-0.55, y0, inner], [-0.55, y1, inner], [-0.5, y1, inner]], n: [0, 0, -1], role: 5, level: w, part: 3, step: k });
          faces.push({ pts: [[-0.55, y0, -inner], [-0.5, y0, -inner], [-0.5, y1, -inner], [-0.55, y1, -inner]], n: [0, 0, 1], role: 5, level: w, part: 3, step: k });
        }
      }
    }
  }

  // Near-LOD eave soffit undersides & raised kawara ridge cap (sub-pixel at mid/far range, stripped on 2-step far LOD)
  if (includeNearTrim) {
    // ±Z eave soffits (part = 1): span z from wall edge (±0.45 -> ±d/2) to eave tip (±0.50 -> ±(d/2 + ohZ))
    faces.push(
      { pts: [[-0.5, 1, 0.45], [0.5, 1, 0.45], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, -1, 0], role: 5, level: 0.5, part: 1, step: 0 },
      { pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, -0.45], [-0.5, 1, -0.45]], n: [0, -1, 0], role: 5, level: 0.5, part: 1, step: 0 },
    );
    // ±X hip eave soffits (part = 4; active on near hip roofs only)
    faces.push(
      { pts: [[0.45, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [0.45, 1, 0.5]], n: [0, -1, 0], role: 5, level: 0.5, part: 4, step: 0 },
      { pts: [[-0.5, 1, -0.5], [-0.45, 1, -0.5], [-0.45, 1, 0.5], [-0.5, 1, 0.5]], n: [0, -1, 0], role: 5, level: 0.5, part: 4, step: 0 },
    );
    // Raised dark kawara ridge cap block (棟瓦, role = 4, part = 2) sitting crisply atop the apex
    pushTopBlockFaces(faces, -0.5, 0.5, 2.0, 2.15, -0.5, 0.5, 4, 2, N);
  }

  return buildVoxelUnitShape(faces);
}

/** Lightweight 10-triangle watertight flat box shadow proxy for SHADOW_LAYER only (4 walls + flat top). */
export function createVoxelFlatShadowShape(): THREE.InstancedBufferGeometry {
  return buildVoxelUnitShape([
    ...WALL_FACES,
    { pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, 1, 0], role: 3, part: 1 },
  ]);
}

/**
 * Lightweight 14-triangle watertight pitched prism shadow proxy for SHADOW_LAYER only:
 * 4 vertical walls (8 tris) + 2 pitched roof planes (4 tris) + 2 gable/hip end triangles (2 tris).
 * Decoded in `VOXEL_INST_VS` via `uShadowPrism` to match exact gable & hip silhouettes without roof-step cost.
 */
export function createVoxelPitchedShadowShape(): THREE.InstancedBufferGeometry {
  return buildVoxelUnitShape([
    ...WALL_FACES,
    { pts: [[-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 2, 0], [-0.5, 2, 0]], n: [0, 0, 1], role: 1 },
    { pts: [[0.5, 1, -0.5], [-0.5, 1, -0.5], [-0.5, 2, 0], [0.5, 2, 0]], n: [0, 0, -1], role: 1 },
    { pts: [[0.5, 1, 0.5], [0.5, 1, -0.5], [0.5, 2, 0]], n: [1, 0, 0], role: 2 },
    { pts: [[-0.5, 1, -0.5], [-0.5, 1, 0.5], [-0.5, 2, 0]], n: [-1, 0, 0], role: 2 },
  ]);
}

/** Compact 6-triangle orthogonal box shape for ultra-far merged blocks (2 camera-facing walls + flat top). */
export function createVoxelFarBoxShape(): THREE.InstancedBufferGeometry {
  const facingWalls = WALL_FACES.filter(f => f.n[0] > 0 || f.n[2] > 0);
  return buildVoxelUnitShape([
    ...facingWalls,
    { pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, 1, 0], role: 3 },
  ]);
}

/* ---------- shaders ---------- */

const EMPTY_NEARBY_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();
const EMPTY_DETAIL_BOX = new THREE.Vector4();

interface VoxelBuildingUniformOverrides {
  roofSteps?: number;
  flatShape?: boolean;
  shadowPrism?: boolean;
  blockOverview?: boolean;
  blockOverviewShadow?: boolean;
  farBox?: boolean;
  districtHouses?: boolean;
  regionalOverview?: boolean;
  nearby?: THREE.DataTexture;
  detail?: { value: THREE.Vector4 };
  detailBox?: { value: THREE.Vector4 };
}

function voxelBuildingUniforms(
  env: Env,
  voxelLights: VoxelLightRig,
  overrides: VoxelBuildingUniformOverrides = {},
) {
  return {
    ...env,
    ...voxelLights.uniforms,
    uVoxelToneAmp: { value: 0.038 },
    uVoxelHueAmp: { value: 0.015 },
    uVoxelSeamStrength: { value: 0.76 },
    uVoxelSnowEnable: { value: 1 },
    uVoxelStripeFade: { value: 0 },
    uAerialTintTex: { value: EMPTY_NEARBY_TEX },
    uAerialTintBox: { value: new THREE.Vector4(0, 0, 0, 0) },
    uHasAerialTint: { value: 0 },
    uAerialCityTex: { value: EMPTY_NEARBY_TEX },
    uAerialCityBox: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAerialCityUv: { value: new THREE.Vector4(0, 0, 1, 1) },
    uHasAerialCity: { value: 0 },
    uRoofSteps: { value: overrides.roofSteps ?? 0 },
    uFlatShape: { value: overrides.flatShape ? 1 : 0 },
    uShadowPrism: { value: overrides.shadowPrism ? 1 : 0 },
    uBlockOverview: { value: overrides.blockOverview ? 1 : 0 },
    uBlockOverviewShadow: { value: overrides.blockOverviewShadow ? 1 : 0 },
    uFarBox: { value: overrides.farBox ? 1 : 0 },
    uDistrictHouses: { value: overrides.districtHouses ? 1 : 0 },
    uRegionalOverview: { value: overrides.regionalOverview ? 1 : 0 },
    uLodCut: { value: 0 },
    uNearby: { value: overrides.nearby ?? EMPTY_NEARBY_TEX },
    uDetail: overrides.detail ?? { value: EMPTY_DETAIL_BOX },
    uDetailBox: overrides.detailBox ?? { value: EMPTY_DETAIL_BOX },
  };
}

/** Borrow the terrain texture without fetching or taking ownership. Pass null to clear. */
function aerialTintSetter(materials: (THREE.Material | null)[]) {
  const targets = materials.flatMap(m => m instanceof THREE.ShaderMaterial && m.uniforms.uHasAerialTint ? [m.uniforms] : []);
  return (texture: THREE.Texture | null, box?: THREE.Vector4 | Box) => {
    for (const u of targets) {
      const bounds: THREE.Vector4 = u.uAerialTintBox.value;
      if (Array.isArray(box)) bounds.fromArray(box);
      else if (box) bounds.copy(box);
      else bounds.set(0, 0, 0, 0);
      u.uAerialTintTex.value = texture ?? EMPTY_NEARBY_TEX;
      u.uHasAerialTint.value = texture && bounds.z > bounds.x && bounds.w > bounds.y ? 1 : 0;
    }
  };
}

/** Borrow the high-res city orthophoto sheet (or regional photo) without taking ownership. Pass null to clear. */
function aerialCityTintSetter(materials: (THREE.Material | null)[]) {
  const targets = materials.flatMap(m => m instanceof THREE.ShaderMaterial && m.uniforms.uHasAerialCity ? [m.uniforms] : []);
  return (texture: THREE.Texture | null, box?: THREE.Vector4 | Box, uv?: THREE.Vector4 | Box) => {
    for (const u of targets) {
      const bounds: THREE.Vector4 = u.uAerialCityBox.value;
      if (Array.isArray(box)) bounds.fromArray(box);
      else if (box) bounds.copy(box);
      else bounds.set(0, 0, 0, 0);
      const uvRect: THREE.Vector4 = u.uAerialCityUv.value;
      if (Array.isArray(uv)) uvRect.fromArray(uv);
      else if (uv) uvRect.copy(uv);
      else uvRect.set(0, 0, 1, 1);
      u.uAerialCityTex.value = texture ?? EMPTY_NEARBY_TEX;
      u.uHasAerialCity.value = texture && bounds.z > bounds.x && bounds.w > bounds.y ? 1 : 0;
    }
  };
}

const AERIAL_SAMPLE_GLSL = /* glsl */ `
  uniform sampler2D uAerialTintTex;
  uniform vec4 uAerialTintBox;
  uniform float uHasAerialTint;
  uniform sampler2D uAerialCityTex;
  uniform vec4 uAerialCityBox;
  uniform vec4 uAerialCityUv;
  uniform float uHasAerialCity;

  vec4 sampleAerial(vec2 p) {
    vec3 rgb = vec3(0.);
    bool sampled = false;
    if (uHasAerialCity > .5) {
      vec2 cu = (p - uAerialCityBox.xy) / max(uAerialCityBox.zw - uAerialCityBox.xy, vec2(.001));
      if (all(greaterThanEqual(cu, vec2(0.))) && all(lessThanEqual(cu, vec2(1.)))) {
        vec2 uv = mix(uAerialCityUv.xy, uAerialCityUv.zw, vec2(cu.x, 1. - cu.y));
        rgb = textureLod(uAerialCityTex, uv, 0.).rgb;
        sampled = true;
      }
    }
    if (!sampled && uHasAerialTint > .5) {
      vec2 uv = (p - uAerialTintBox.xy) / max(uAerialTintBox.zw - uAerialTintBox.xy, vec2(.001));
      if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
        uv.y = 1. - uv.y;
        rgb = textureLod(uAerialTintTex, uv, 0.).rgb;
        sampled = true;
      }
    }
    if (!sampled) return vec4(0.);
    float luma = dot(rgb, vec3(.2126, .7152, .0722));
    float greenExcess = rgb.g - max(rgb.r, rgb.b);
    // Reject deep cast shadows, blown highlights, and dark olive tree canopy while keeping
    // real cyan-green / sage Japanese waterproofed roofs and painted metal roofs intact.
    if (luma < .055 || luma > .86 || (greenExcess > .045 && rgb.b < rgb.g * .62 && luma < .21)) return vec4(0.);
    // Strip satellite atmospheric grey-veil haze, restore true roof/facade chroma, and cap washed-out luma.
    vec3 dehazed = max(rgb - vec3(.011, .012, .015) * smoothstep(.03, .22, luma), vec3(0.));
    float dLuma = max(dot(dehazed, vec3(.2126, .7152, .0722)), .001);
    vec3 lifted = max(vec3(0.), mix(vec3(dLuma), dehazed, 1.62));
    float targetLuma = clamp(dLuma * .84, .052, .44);
    return vec4(lifted * (targetLuma / dLuma), 1.);
  }
`;

const AERIAL_TINT_VS = /* glsl */ `
  ${AERIAL_SAMPLE_GLSL}
  varying vec4 vAerialRgb;
`;

/**
 * Instanced Option B local-orthogonal vertex shader.
 * Preserves strictly orthogonal local normals (`vNormalL = face`, rotated around Y only by `iRot`).
 */
const VOXEL_INST_VS = /* glsl */ `
  ${AERIAL_TINT_VS}
  attribute float iSlot;
  uniform sampler2D uNearby;
  uniform vec4 uDetail;
  uniform vec3 uSunDir;
  uniform float uRoofSteps;
  uniform float uFlatShape;
  uniform float uShadowPrism;
  uniform float uBlockOverview;
  uniform float uBlockOverviewShadow;
  uniform float uFarBox;
  uniform float uDistrictHouses;
  uniform float uCampusDetail;
  attribute float aRole;
  attribute float aLevel;
  attribute float aPart;
  attribute float aStep;
  attribute vec3 iPos;    // x, ground, z
  attribute vec3 iSize;   // long side, height, short side
  attribute float iRot;
  attribute vec4 iMeta;   // kind, seed, roof (0 flat, 1 gable, 2 hip), roof height
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vMacroN;
  varying vec2 vWall;
  varying vec4 vAux;      // x: centered localU (xz.y on gable/X, xz.x on Z), y: aoHint, z: heightAboveGround, w: halfSpan
  flat varying vec4 vBuild; // x: eave height, y: roof course step, z: archMode (0 urban/shed, 1 machiya, 2 modern house), w: isLongFace + 2*roof
  flat varying vec4 vInfo;

  void main() {
    if (iMeta.x > 767.5 && uCampusDetail > .5) {
      gl_Position = vec4(2., 2., 2., 1.);
      return;
    }
    if (uDistrictHouses > .5) {
      vec2 uv = (vec2(mod(iSlot, 16.), floor(iSlot / 16.)) + .5) / 16.;
      if (texture2D(uNearby, uv).r > .5 || (all(greaterThanEqual(iPos.xz, uDetail.xy)) && all(lessThan(iPos.xz, uDetail.zw)))) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
    }

    vec3 p = position;
    vec3 face = normal;
    float c = cos(iRot), s = sin(iRot);
    if (uBlockOverview > .5 && aRole < .5) {
      vec2 eye = uBlockOverviewShadow > .5 ? uSunDir.xz : cameraPosition.xz - iPos.xz;
      vec2 axis = face.x > .5 ? vec2(c, s) : vec2(-s, c);
      if (dot(eye, axis) < 0.) { p.xz = -p.xz; face.xz = -face.xz; }
    }

    float w = iSize.x, h = iSize.y, d = iSize.z;
    float code = floor(iMeta.x + .5);
    float kind = mod(code, 256.);
    float cls = mod(kind, 4.);
    float use = floor(kind / 4. + .01);
    float seed = iMeta.y;
    float roof = iMeta.z;
    float rh = iMeta.w;
    float hip = step(1.5, roof);
    float eave = roof > .5 ? h - rh * .5 : h;
    float y = 0.;
    vec2 xz = p.xz * vec2(w, d);
    float aoHint = 1.;
    float role = aRole;
    float halfSpan = abs(face.x) > .5 ? d * .5 : w * .5;

    // Deterministic Kyoto architectural archetype:
    // 0 = urban / apartment / commercial / office / shed
    // 1 = Historic Kyomachiya / traditional wooden hall
    // 2 = Modern Japanese detached house (一軒家・戸建て)
    bool isWooden = cls < .5;
    bool isShed = cls > 2.5;
    bool isHouseUse = abs(use - 1.) < .5;
    float archMode = 0.;
    if (isWooden) {
      float area = w * d;
      if (abs(use - 6.) < .5 || area > 260.) {
        archMode = 1.;
      } else {
        bool inCore = abs(iPos.x) < 2800. && abs(iPos.z) < 2400.;
        bool narrowPlot = (w / max(d, 1.)) > 1.55 && d < 8.5;
        float machiyaProb = inCore ? (narrowPlot ? .68 : .55) : (narrowPlot ? .26 : .18);
        if (hip > .5) machiyaProb *= .25;
        archMode = fract(seed * 53.71) < machiyaProb ? 1. : 2.;
      }
    } else if (!isShed && isHouseUse && h <= 10.5) {
      archMode = 2.;
    }

    if (uRoofSteps > .5) {
      // Strictly orthogonal N-step kawara / slate roof (N = 5 near/mid, N = 2 compact mid-range far)
      float ohZ = min(.46, d * .072);
      float ohHip = min(ohZ, w * .072);
      float ohX = min(.34, d * .052) * (1. - hip) * step(3.5, uRoofSteps);
      float spanZ = d * .5 + ohZ;
      float spanX = w * .5 + ohHip;
      float hipSpanMin = min(spanX, spanZ);

      if (aRole > 3.5 && aRole < 4.5) {
        // Raised dark kawara ridge cap (role = 4, part = 2) matched to full gable roof edge (w*0.5 + ohX)
        float topHipX = max(spanX - (1. - 1. / uRoofSteps) * hipSpanMin, .35);
        float hipRidgeX = min(max(spanX - spanZ + .28, .35), topHipX);
        float halfRidgeX = mix(w * .5 + ohX, hipRidgeX, hip);
        float halfRidgeZ = min(.25, max(.16, d * .042));
        xz.x = sign(p.x) * halfRidgeX;
        xz.y = sign(p.z) * halfRidgeZ;
        y = eave + rh + (p.y > 2.05 ? .26 : 0.);
      } else if (aRole > 4.5 && aRole < 5.5) {
        if (aPart > 2.5 && aPart < 3.5) {
          // Stepped gable bargeboard overhang (けらば): collapsed on hip roofs
          if (hip > .5) {
            xz = vec2(0.);
            y = eave;
          } else {
            float bx = abs(p.x) > .52 ? (w * .5 + ohX) : (w * .5);
            xz.x = sign(p.x) * bx;
            xz.y = p.z * 2. * spanZ;
            y = eave + max(p.y - 1., 0.) * rh;
            aoHint = face.y < -.5 ? .58 : .86;
          }
        } else if (aPart > 3.5) {
          // ±X hip eave soffit strips (active on hip roofs only)
          if (hip < .5) {
            xz = vec2(0.);
            y = eave;
          } else {
            xz.x = abs(p.x) > .475 ? sign(p.x) * spanX : sign(p.x) * (w * .5);
            xz.y = sign(p.z) * (d * .5);
            y = eave;
            aoHint = .58;
          }
        } else {
          // ±Z main eave soffit strips (part = 1): zero overlap with gable bargeboard or hip ±X soffit
          xz.x = sign(p.x) * (w * .5 + ohHip * hip);
          xz.y = abs(p.z) > .475 ? sign(p.z) * spanZ : sign(p.z) * (d * .5);
          y = eave;
          aoHint = .58;
        }
      } else if (aRole > .5) {
        y = eave + max(p.y - 1., 0.) * rh;
        float lv = aLevel - (abs(p.x) < .4 ? .5 / uRoofSteps : 0.);
        float hipHalfX = max(spanX - (1. - 2. * lv) * hipSpanMin, 2. * lv * hipSpanMin);
        if (aRole > 1.5 && aRole < 2.5) {
          if (hip > .5) {
            role = 1.;
            xz.x = sign(p.x) * hipHalfX;
            xz.y = p.z * 2. * spanZ;
          } else {
            // Gable end wall stays strictly flush with ±w/2 (zero Tudor jettying!)
            xz.x = sign(p.x) * (w * .5);
            float gableHalfZ = min(d * .5, aLevel * 2. * spanZ);
            xz.y = sign(p.z) * gableHalfZ;
            halfSpan = gableHalfZ;
          }
        } else {
          // Long-side treads, hip-end treads, and long-side risers: smooth equal-width descending steps
          xz.x = sign(p.x) * mix(w * .5 + ohX, hipHalfX, hip);
          xz.y = p.z * 2. * spanZ;
        }
      } else {
        // Vertical walls below eaves
        y = p.y < .5 ? -${FOOTING.toFixed(1)} : eave;
      }
    } else if (uFlatShape > .5) {
      // Flat/modern/commercial building: watertight parapet deck, penthouse & AC block on non-house >= 9 m
      bool isHouseOrShed = isHouseUse || isShed;
      float hasParapet = step(4.8, h) * step(3.5, min(w, d));
      float parapetH = (isShed ? .15 : (isHouseUse ? .35 : .50)) * hasParapet;
      float insetW = min(.50, w * .18);
      float insetD = min(.50, d * .18);
      float allowRoofEquip = step(9.0, h) * (isHouseOrShed ? 0. : 1.);

      if (aPart < .5) {
        // Outer walls rise to parapet top
        y = p.y < .5 ? -${FOOTING.toFixed(1)} : (h + parapetH);
      } else if (aPart < 1.5) {
        // Watertight roof deck at parapet top (parapet coping rim & terrace shaded cleanly in FS)
        y = h + parapetH;
        aoHint = .86;
      } else if (aPart < 2.5) {
        // Mechanical rooftop penthouse block (non-house/non-shed >= 9 m only)
        float showPH = allowRoofEquip * step(6.0, w) * step(5.0, d) * step(.28, fract(seed * 17.3));
        float pw = clamp(floor(w * .28 * 2.) * .5, 1.5, 5.0) * showPH;
        float pd = clamp(floor(d * .28 * 2.) * .5, 1.5, 4.5) * showPH;
        float ph = (1.5 + floor(fract(seed * 41.7) * 3.) * .5) * showPH;
        float ox = (fract(seed * 23.1) - .5) * max(0., w - insetW * 2. - pw - 1.2);
        float oz = (fract(seed * 59.3) - .5) * max(0., d - insetD * 2. - pd - 1.2);
        xz = vec2(ox + p.x * pw, oz + p.z * pd);
        y = h + parapetH + p.y * ph;
      } else {
        // Built-in rooftop chiller / HVAC unit block on the terrace (non-house/non-shed >= 9 m; visible even beyond detailMid)
        float idx = aPart > 3.5 ? 1. : 0.;
        float showAC = allowRoofEquip * step(5.0, w) * step(4.0, d) * step(.20, fract(seed * 31.7 + idx * .41));
        float aw = 1.6 * showAC;
        float ad = 0.85 * showAC;
        float ah = 0.95 * showAC;
        float ox = (fract(seed * 67.1 + idx * .37) - .5) * max(0., w - insetW * 2. - 2.4);
        float oz = (fract(seed * 83.9 + idx * .53) - .5) * max(0., d - insetD * 2. - 1.8);
        xz = vec2(ox + p.x * aw, oz + p.z * ad);
        y = h + parapetH + p.y * ah;
      }
    } else if (uShadowPrism > .5) {
      // Lightweight 14-tri watertight pitched prism shadow proxy (SHADOW_LAYER only)
      if (aRole > .5) {
        if (p.y > 1.5) {
          float hipRidgeX = max(w * .5 - d * .5, 0.);
          xz.x = sign(p.x) * mix(w * .5, hipRidgeX, hip);
          xz.y = 0.;
          y = eave + rh;
        } else {
          float ohZ = min(.46, d * .072);
          xz.x = sign(p.x) * (w * .5);
          xz.y = sign(p.z) * (d * .5 + ohZ);
          y = eave;
        }
      } else {
        y = p.y < .5 ? -${FOOTING.toFixed(1)} : eave;
      }
    } else if (uFarBox > .5) {
      // Compact 6-triangle distant orthogonal building box
      float topY = roof > .5 ? eave + rh * .55 : h;
      y = p.y < .5 ? -${FOOTING.toFixed(1)} : topY;
      if (aRole > 2.5 && roof > .5) role = 1.;
    } else {
      y = p.y < .5 ? -${FOOTING.toFixed(1)} : h;
    }

    mat2 R = mat2(c, s, -s, c);
    vec2 wxz = R * xz;
    vec2 wn = R * face.xz;
    vec3 world = vec3(iPos.x + wxz.x, iPos.y + y, iPos.z + wxz.y);
    vec4 wp = modelMatrix * vec4(world, 1.);
    vWorld = wp.xyz;
    vec4 aerialSample = sampleAerial(iPos.xz);
    if (aerialSample.a < .5 && max(w, d) > 10.) {
      aerialSample = sampleAerial(iPos.xz + R * vec2(w * .22, d * .22));
    }
    vAerialRgb = aerialSample;
    vNormalL = face;
    vNormalW = normalize(vec3(wn.x, face.y, wn.y));
    if (role > .5 && role < 1.5 && uRoofSteps > .5) {
      // Exact macroscopic 5-sun pitched roof slope normal (26.6 deg) shared by every tread & riser
      // on the same roof slope so oblique views converge cleanly with zero tread-vs-riser moire beating.
      bool isHipEnd = hip > .5 && (abs(face.x) > .5 || (aRole > 1.5 && aRole < 2.5) || (face.y > .5 && abs(p.x) > .24 && abs(p.z) < aLevel - .01));
      vec2 slopeDirL = isHipEnd ? vec2(sign(p.x), 0.) : vec2(0., p.z >= 0. ? 1. : -1.);
      vec2 slopeDirW = R * slopeDirL;
      vMacroN = normalize(vec3(slopeDirW.x * .4472, .8944, slopeDirW.y * .4472));
    } else {
      vMacroN = vNormalW;
    }

    float along = abs(face.x) > .5 ? xz.y + 31. * sign(face.x) : xz.x + 17. * sign(face.z);
    vWall = abs(face.y) > .5 ? xz : vec2(along, y);
    float localU = abs(face.x) > .5 ? xz.y : xz.x;
    float isLongFace = roof > .5
      ? step(.5, abs(face.z))
      : (w >= d * .98 ? step(.5, abs(face.z)) : step(.5, abs(face.x)));
    vAux = (role > 2.5 && role < 3.5)
      ? vec4(d * .5, aoHint, y, w * .5)
      : vec4(localU, aoHint, y, halfSpan);
    float deck = role == 3. && archMode < .5 && !isShed ? 1. : aStep;
    vBuild = vec4(eave, deck, archMode, isLongFace + 2. * roof);
    vInfo = vec4(iMeta.x, seed, h, role);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

/** Extruded outlines: orthogonal vertical walls + flat roof in world metres. */
const VOXEL_POLY_VS = /* glsl */ `
  ${AERIAL_TINT_VS}
  uniform float uCampusDetail;
  attribute vec2 aWall;
  attribute vec4 aInfo;   // unnormalized ushort: kind, seed high, height * 64, seed low
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vMacroN;
  varying vec2 vWall;
  varying vec4 vAux;
  flat varying vec4 vBuild;
  flat varying vec4 vInfo;

  void projectPoly(vec4 aInfo) {
    if (aInfo.x > 767.5 && uCampusDetail > .5) {
      gl_Position = vec4(2., 2., 2., 1.);
      return;
    }
    vec4 wp = modelMatrix * vec4(position, 1.);
    vWorld = wp.xyz;
    vNormalW = normalize(normal);
    vMacroN = vNormalW;
    // Map horizontal poly normals onto crisp local orthogonal face contrast
    vec3 nLoc = abs(normal.y) > .5 ? vec3(0., sign(normal.y), 0.) : (abs(normal.x) >= abs(normal.z) ? vec3(sign(normal.x), 0., 0.) : vec3(0., 0., sign(normal.z)));
    vNormalL = nLoc;
    vWall = aWall;
    float aboveGround = abs(normal.y) > .5 ? aInfo.z : aWall.y;

    float code = floor(aInfo.x + .5);
    float kind = mod(code, 256.);
    float cls = mod(kind, 4.);
    float use = floor(kind / 4. + .01);
    float seed = aInfo.y;
    float h = aInfo.z;
    bool isWooden = cls < .5;
    bool isShed = cls > 2.5;
    bool isHouseUse = abs(use - 1.) < .5;
    float archMode = 0.;
    if (isWooden) {
      if (h > 13.8) {
        archMode = 0.;
      } else if (abs(use - 6.) < .5) {
        archMode = 1.;
      } else {
        bool inCore = abs(position.x) < 2800. && abs(position.z) < 2400.;
        archMode = fract(seed * 53.71) < (inCore ? .55 : .18) ? 1. : 2.;
      }
    } else if (!isShed && isHouseUse && h <= 10.5) {
      archMode = 2.;
    }
    // Alternate primary streetfront axis by building seed so East/West-facing Kyoto street facades
    // (e.g. Sanjo-dori, Nishioji, Karasuma) receive realistic windows & architectural articulation too.
    float polyLong = fract(seed * 17.31) < .5 ? (abs(nLoc.z) > .5 ? 1. : 0.) : (abs(nLoc.x) > .5 ? 1. : 0.);

    // Step slightly inward from perimeter walls so polygon walls sample their own roof footprint instead of adjacent roads.
    vec2 polyAerialPt = abs(normal.y) > .5 ? position.xz : position.xz - normal.xz * 1.8;
    vAerialRgb = sampleAerial(polyAerialPt);
    vAux = vec4(0., 1., aboveGround, 99.);
    vBuild = vec4(h, 0., archMode, polyLong);
    vInfo = aInfo;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }

  void main() {
    float seed = (aInfo.y + aInfo.w / 65536.) / 65536.;
    projectPoly(vec4(aInfo.x, seed, aInfo.z / 64., normal.y > .5 ? 3. : 0.));
  }
`;

/**
 * Unified MagicaVoxel Building Fragment Shader builder:
 * - `allowDiscard = false` (`VOXEL_BUILDING_STEADY_FS`): pure opaque Early-Z shader with ZERO `discard;`,
 *   used on 100% of steady-state Kyoto core chunks and all non-straddling resident chunks.
 * - `allowDiscard = true` (`VOXEL_BUILDING_FS`): temporary fade/cutout variant with `uRegionalOverview`/`uDetailBox`
 *   cutout and `uLodCut` Bayer dither, strictly keeping `fwidth()` and `sunShadow()` in uniform control flow before
 *   any `discard;`. Campus exclusion is handled in the vertex shader via clip-collapse (no fragment discard).
 */
function makeVoxelBuildingFragmentShader(allowDiscard: boolean): string {
  return /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${BUILT_GLSL}
  ${CITY_HEIGHT_GLSL}
  ${VOXEL_SHADE_GLSL}
  uniform sampler2D uSignTex;
  uniform float uSignTexOn;
${allowDiscard ? `
  uniform float uRegionalOverview;
  uniform vec4 uDetailBox;
  uniform float uLodCut;
` : ''}
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vMacroN;
  varying vec2 vWall;
  varying vec4 vAux;
  flat varying vec4 vBuild;
  flat varying vec4 vInfo;

  ${AERIAL_SAMPLE_GLSL}
  varying vec4 vAerialRgb;
  ${WALL_GLSL}

  void main() {
    // 1. Uniform-control-flow derivatives and shadow sampling BEFORE any discard or branch.
    vec3 n = normalize(vNormalW);
    vec3 nLoc = normalize(vNormalL);
    vec2 voxelUv = vWall / ${VOXEL_FACADE_STEP.toFixed(2)};
    vec2 fwWall = fwidth(vWall);
    vec3 dWorldX = dFdx(vWorld);
    vec3 dWorldY = dFdy(vWorld);
    float dWallUx = dFdx(vWall.x);
    float dWallUy = dFdy(vWall.x);
    vec2 fwv = fwWall / ${VOXEL_FACADE_STEP.toFixed(2)};
    float fw = max(fwv.x, fwv.y);
    float sh = sunShadow(vWorld, n);
${allowDiscard ? `
    if (uRegionalOverview > .5 && all(greaterThanEqual(vWorld.xz, uDetailBox.xy)) && all(lessThan(vWorld.xz, uDetailBox.zw))) discard;
    if (uLodCut != 0.) {
      vec2 bp = mod(floor(gl_FragCoord.xy), 4.);
      int bi = int(bp.y) * 4 + int(bp.x);
      float bayer = (bi == 0 ? .5 : bi == 1 ? 8.5 : bi == 2 ? 2.5 : bi == 3 ? 10.5
                   : bi == 4 ? 12.5 : bi == 5 ? 4.5 : bi == 6 ? 14.5 : bi == 7 ? 6.5
                   : bi == 8 ? 3.5 : bi == 9 ? 11.5 : bi == 10 ? 1.5 : bi == 11 ? 9.5
                   : bi == 12 ? 15.5 : bi == 13 ? 7.5 : bi == 14 ? 13.5 : 5.5) / 16.;
      if (uLodCut > 0. ? bayer > 1. - uLodCut : bayer <= -uLodCut) discard;
    }
` : ''}

    // Palette constants synchronized with VOXEL_PALETTE
    const vec3 C_WOOD_PALE      = ${glVec3(VOXEL_PALETTE.woodPale)};
    const vec3 C_WOOD_CEDAR     = ${glVec3(VOXEL_PALETTE.woodCedar)};
    const vec3 C_WOOD_AGED      = ${glVec3(VOXEL_PALETTE.woodAged)};
    const vec3 C_WOOD_CHARRED   = ${glVec3(VOXEL_PALETTE.woodCharred)};
    const vec3 C_TILE_HI        = ${glVec3(VOXEL_PALETTE.tileHighlight)};
    const vec3 C_TILE_BASE      = ${glVec3(VOXEL_PALETTE.tileBase)};
    const vec3 C_TILE_BLUE      = ${glVec3(VOXEL_PALETTE.tileBlue)};
    const vec3 C_TILE_RIDGE     = ${glVec3(VOXEL_PALETTE.tileRidge)};
    const vec3 C_SLATE_ROOF     = ${glVec3(VOXEL_PALETTE.slateRoof)};
    const vec3 C_ROOF_UMBER     = ${glVec3(VOXEL_PALETTE.roofUmber)};
    const vec3 C_BARK_ROOF      = ${glVec3(VOXEL_PALETTE.barkRoof)};
    const vec3 C_PLASTER        = ${glVec3(VOXEL_PALETTE.plaster)};
    const vec3 C_PLASTER_AGED   = ${glVec3(VOXEL_PALETTE.plasterAged)};
    const vec3 C_JURAKU         = ${glVec3(VOXEL_PALETTE.jurakuWall)};
    const vec3 C_SIDING_IVORY   = ${glVec3(VOXEL_PALETTE.sidingIvory)};
    const vec3 C_SIDING_WARM    = ${glVec3(VOXEL_PALETTE.sidingWarm)};
    const vec3 C_SIDING_GREIGE  = ${glVec3(VOXEL_PALETTE.sidingGreige)};
    const vec3 C_SIDING_CHAR    = ${glVec3(VOXEL_PALETTE.sidingCharcoal)};
    const vec3 C_FOUNDATION     = ${glVec3(VOXEL_PALETTE.foundationConcrete)};
    const vec3 C_CONC_LIGHT     = ${glVec3(VOXEL_PALETTE.concreteLight)};
    const vec3 C_CONC_MID       = ${glVec3(VOXEL_PALETTE.concreteMid)};
    const vec3 C_CONC_DARK      = ${glVec3(VOXEL_PALETTE.concreteDark)};
    const vec3 C_WIN_DAY        = ${glVec3(VOXEL_PALETTE.windowGlassDay)};
    const vec3 C_WIN_WARM       = ${glVec3(VOXEL_PALETTE.windowWarm)};

    float campus = step(255.5, vInfo.x) * uHighlight;
    float code = floor(vInfo.x + .5);
    float kind = mod(code, 256.);
    float cls = mod(kind, 4.);
    float use = floor(kind / 4. + .01);
    float seed = vInfo.y;
    float H = vInfo.z;
    float role = floor(vInfo.w + .5);

    float eave = vBuild.x;
    float stepIdx = vBuild.y;
    float archMode = floor(vBuild.z + .5);
    float faceBits = floor(vBuild.w + .5);
    bool isLongFace = mod(faceBits, 2.) > .5;

    float r1 = fract(seed * 13.17);
    float r2 = fract(seed * 71.31);
    float r3 = fract(seed * 29.53);
    float r4 = fract(seed * 43.17);
    bool wooden = cls < .5;
    bool isShed = cls > 2.5;
    bool isHouseUse = abs(use - 1.) < .5;
    bool isMachiya = archMode > .5 && archMode < 1.5;
    bool isModernHouse = archMode > 1.5;

    vec2 vcell = floor(voxelUv);
    vec2 shadeUv = voxelUv;
    vec2 shadeFwv = fwv;
    float shadeFw = fw;
    float ao = vAux.y;
    float signedEmit = 0.;
    vec3 signNightEmit = vec3(0.);
    float glassSpecMask = 0.;
    float paneWobbleSeed = 0.;
    float curtain = 0.;
    vec3 albedo = C_PLASTER;

    // Alley ambient occlusion based on actual height above ground (vAux.z, never roof local-Z)
    float alleyOcc = smoothstep(.15, .65, builtAt(vWorld.xz, 30.)) * (1. - smoothstep(1., 11., vAux.z));
    ao *= 1. - .34 * alleyOcc;
    float cityAglY = max(vAux.z, 0.);
    ao *= cityHeightAO(vec3(vWorld.x, cityAglY, vWorld.z));

    // Archetype-calibrated wall palette harmonized with real GSI orthophoto building tones
    bool urban = !isShed && !isMachiya && !isModernHouse;
    vec3 aerialCol = vAerialRgb.a > .001 ? (vAerialRgb.rgb / vAerialRgb.a) : vec3(0.);
    float aerialConf = vAerialRgb.a;
    // For irregular extruded polygon roofs (vAux.w > 90), sample high-res orthophoto per fragment
    // so multi-wing schools, hospitals, and malls preserve exact real rooftop color zones.
    if (role > 2.5 && role < 3.5 && vAux.w > 90.) {
      vec4 fragAerial = sampleAerial(vWorld.xz);
      if (fragAerial.a > .5) {
        aerialCol = fragAerial.rgb;
        aerialConf = 1.;
      }
    }
    float aerialLuma = dot(aerialCol, vec3(.2126, .7152, .0722));
    float aerialChroma = max(max(aerialCol.r, aerialCol.g), aerialCol.b) - min(min(aerialCol.r, aerialCol.g), aerialCol.b);
    vec3 baseWall;
    if (isShed) {
      baseWall = pick4(r1, C_CONC_MID, C_SIDING_GREIGE * .78, mix(C_CONC_DARK, C_SLATE_ROOF, .5), C_WOOD_AGED * 1.15);
      baseWall *= .94 + .12 * r2;
      if (aerialConf > .001) {
        baseWall = mix(baseWall, clamp(aerialCol, vec3(.08), vec3(.72)), .46 * aerialConf);
      }
    } else if (isMachiya) {
      vec3 machiyaTone = r1 < .30 ? C_PLASTER
                       : r1 < .58 ? C_PLASTER_AGED
                       : r1 < .84 ? C_JURAKU
                       : (r3 > .50 ? C_PLASTER_AGED : mix(C_WOOD_CHARRED, C_WOOD_AGED, .38));
      baseWall = machiyaTone * (.94 + .12 * r2);
    } else if (isModernHouse) {
      vec3 sidingTone = r1 < .34 ? C_SIDING_IVORY
                      : r1 < .62 ? C_SIDING_WARM
                      : r1 < .84 ? C_SIDING_GREIGE
                      : (r2 > .52 ? C_PLASTER : mix(C_SIDING_CHAR, C_SIDING_GREIGE, .28));
      baseWall = sidingTone * (.95 + .10 * r2);
      if (aerialConf > .001 && role < .5) {
        vec3 targetTone = mix(vec3(clamp(aerialLuma * 1.25, .18, .66)), clamp(aerialCol * 1.15, vec3(.14), vec3(.74)), .55);
        baseWall = mix(baseWall, targetTone, .22 * aerialConf);
      }
    } else {
      baseWall = wallColor(kind, seed, H);
      if (role != 3. && aerialConf > .001) {
        float baseLuma = dot(baseWall, vec3(.2126, .7152, .0722));
        float targetLuma = mix(baseLuma, clamp(aerialLuma * 1.04, .12, .56), .34);
        vec3 tinted = aerialChroma > .018
          ? aerialCol * (targetLuma / max(.08, aerialLuma))
          : baseWall * (targetLuma / max(.08, baseLuma));
        baseWall = mix(baseWall, clamp(tinted, vec3(.10), vec3(.68)), (.18 + .10 * r2) * aerialConf);
      }
    }

    // Subtle horizontal lap-siding flag for modern detached houses (shared with gable triangle)
    bool hasLapSiding = isModernHouse && fract(seed * 61.73) < .65;
    float lapFade = 1. - smoothstep(.12, .28, fwWall.y / .32);
    float lapWave = hasLapSiding ? sin(vAux.z * 19.635) * .022 * lapFade : 0.;

    float skyHint = smoothstep(-.1, .5, uSunDir.y) * (1. - uCity);
    float nightOn = smoothstep(.04, .28, uCity);

    vec3 shadeNormalW = n;
    vec3 shadeNormalL = nLoc;

    if (role > .5 && role < 1.5) {
      // Stepped kawara / modern Japanese slate roof tiles:
      // Pre-filter course bands, tile ribs, and 90-degree tread-vs-riser normal jumps below Nyquist
      // so oblique roofs never form synchronized moire waves while orbiting.
      vec3 tileCol = isModernHouse
        ? pick4(r1, C_SLATE_ROOF, C_TILE_BASE, C_ROOF_UMBER, mix(C_SLATE_ROOF, C_TILE_HI, .32))
        : pick4(r1, C_TILE_BASE, C_TILE_BLUE, mix(C_TILE_BASE, C_TILE_HI, .48), mix(C_TILE_BASE, C_BARK_ROOF, .35));
      tileCol *= .95 + .10 * r2;
      if (aerialConf > .001) {
        // Real satellite roof colors: terracotta, blue/slate, sage-green, charcoal kawara (keep Kyoto dark depth!)
        float roofWeight = isModernHouse ? .46 : .34;
        vec3 aerialRoof = clamp(aerialCol * (isModernHouse ? .68 : .56), vec3(.032), vec3(.42));
        tileCol = mix(tileCol, aerialRoof, roofWeight * aerialConf);
      }
      float courseFade = 1. - smoothstep(.10, .26, fw);
      float courseOdd = mod(floor(stepIdx + .5), 2.);
      float courseAmp = isModernHouse ? .026 : .036;
      float courseShift = mix(1., courseOdd > .5 ? (1. + courseAmp) : (1. - courseAmp), courseFade);
      float ribFade = 1. - smoothstep(.08, .22, fwv.x);
      float ribAmp = isModernHouse ? .014 : .030;
      float rib = mix(1., mod(vcell.x, 2.) > .5 ? (1. + ribAmp) : (1. - ribAmp), ribFade * .65);
      albedo = tileCol * courseShift * rib;
      // Converge tread/riser normals & AO smoothly toward the exact macroscopic 5-sun roof slope normal
      // as individual steps approach sub-pixel width, keeping sun-vs-shade roof faces crisp with zero beating.
      float stepFilter = smoothstep(.12, .36, fw);
      float baseRoofAo = nLoc.y > .5 ? 1.0 : .84;
      ao *= mix(baseRoofAo, .94, stepFilter);
      vec3 macroSlopeW = normalize(vMacroN);
      shadeNormalW = normalize(mix(n, macroSlopeW, stepFilter));
      shadeNormalL = normalize(mix(nLoc, vec3(0., 1., 0.), stepFilter));
      shadeFw = max(fw, .24 * stepFilter);
    } else if (role > 3.5 && role < 4.5) {
      // Dark kawara / slate ridge cap block (棟瓦)
      albedo = isModernHouse ? mix(C_TILE_RIDGE, C_SLATE_ROOF, .35) : C_TILE_RIDGE;
      ao *= nLoc.y > .5 ? 1.0 : .88;
    } else if (role > 4.5 && role < 5.5) {
      // Eaves soffit undersides (軒裏) & stepped gable bargeboard fascia edges (破風板)
      if (nLoc.y < -.5) {
        albedo = isModernHouse
          ? mix(C_SIDING_GREIGE, C_CONC_MID, .45)
          : (r3 > .45 ? C_WOOD_CHARRED : C_WOOD_AGED);
        ao *= isModernHouse ? .64 : .58;
      } else {
        albedo = isModernHouse
          ? mix(C_SLATE_ROOF, C_WOOD_CHARRED, .35)
          : (r3 > .42 ? C_WOOD_CHARRED : C_WOOD_AGED);
        ao *= .86;
      }
    } else if (role > 2.5 && role < 3.5) {
      // Flat roof: wooden PolyBuildings receive authentic kawara shading; concrete buildings get terrace floor
      if (wooden) {
        vec3 tileCol = isModernHouse
          ? pick4(r1, C_SLATE_ROOF, C_TILE_BASE, C_ROOF_UMBER, mix(C_SLATE_ROOF, C_TILE_HI, .32))
          : pick4(r1, C_TILE_BASE, C_TILE_BLUE, mix(C_TILE_BASE, C_TILE_HI, .48), mix(C_TILE_BASE, C_BARK_ROOF, .35));
        tileCol *= .95 + .10 * r2;
        if (aerialConf > .001) {
          float roofWeight = isModernHouse ? .46 : .36;
          tileCol = mix(tileCol, clamp(aerialCol * .64, vec3(.032), vec3(.42)), roofWeight * aerialConf);
        }
        float rowFade = 1. - smoothstep(.08, .22, fwv.y);
        float ribFade = 1. - smoothstep(.08, .22, fwv.x);
        float rowBand = mix(1., mod(vcell.y, 2.) > .5 ? 1.032 : 0.968, rowFade * .7);
        float ribBand = mix(1., mod(vcell.x, 2.) > .5 ? 1.022 : 0.978, ribFade * .55);
        albedo = tileCol * rowBand * ribBand;
        ao *= .96;
      } else {
        vec3 roofBase = pick4(r1, C_CONC_MID, C_CONC_DARK, mix(C_CONC_MID, C_PLASTER_AGED, .35), mix(C_CONC_MID, C_TILE_BASE, .3));
        if (urban) {
          roofBase = terraceColor(seed, H, 4. * vAux.w * vAux.x);
        }
        if (aerialConf > .001) {
          float weight = urban ? (.48 + .08 * r3) : .44;
          roofBase = mix(roofBase, clamp(aerialCol * .78, vec3(.045), vec3(.48)), weight * aerialConf);
        }
        // Weathered Japanese urethane/asphalt waterproof membrane roll seams (~1.25 m) + drainage grime mottling
        float roofFine = 1. - smoothstep(.18, .58, max(fwWall.x, fwWall.y));
        float roofMacroN = vnoise(vWorld.xz * .13 + seed * 37.1);
        float roofGrainN = vnoise(vWorld.xz * .82 + seed * 11.3);
        float rollCoord = abs(fract(vWall.x / 1.25) * 2. - 1.);
        float rollAA = clamp(fwWall.x * .45, .02, .18);
        float memSeam = smoothstep(.86 - rollAA, .95 + rollAA, rollCoord) * roofFine;
        float tileGrid = mod(vcell.x + vcell.y, 2.) > .5 ? 1.032 : 0.968;
        albedo = roofBase
               * mix(1., tileGrid, (1. - smoothstep(.08, .24, fw)) * .65)
               * (.85 + .22 * roofMacroN + .10 * (roofGrainN - .5) * roofFine)
               * (1. - .09 * memSeam);
        ao *= .80;
        if (urban && H >= 9. && stepIdx > .5 && vAux.w >= 3. && vAux.x >= 2.5 && fract(seed * 17.3) >= .28) {
          // Match the penthouse placement in the vertex shader, including the Tier 0 shell.
          vec2 size = 2. * vAux.wx;
          vec2 pad = clamp(floor(size * .56) * .5, vec2(1.5), vec2(5., 4.5));
          vec2 center = (fract(seed * vec2(23.1, 59.3)) - .5) * max(vec2(0.), size - pad - 2.2);
          vec2 delta = abs(vWall - center) - pad * .5;
          float shadow = 1. - smoothstep(-.10, .46 + max(fwWall.x, fwWall.y), max(delta.x, delta.y));
          ao *= 1. - .38 * shadow * (1. - smoothstep(.8, 3.0, max(fwWall.x, fwWall.y)));
        }
        if (stepIdx > .5) {
          // Crisp anti-aliased 0.50 m concrete parapet coping border + deep inner recessed terrace shadow
          float hasPar = step(4.8, H) * step(1.75, min(vAux.w, vAux.x));
          float insetX = min(.52, vAux.w * .34);
          float insetZ = min(.52, vAux.x * .34);
          float edgeX = vAux.w - abs(vWall.x);
          float edgeZ = vAux.x - abs(vWall.y);
          float rimX = 1. - smoothstep(insetX - fwWall.x, insetX + fwWall.x, edgeX);
          float rimZ = 1. - smoothstep(insetZ - fwWall.y, insetZ + fwWall.y, edgeZ);
          float resolved = urban ? 1. - smoothstep(.65, 3.2, max(fwWall.x, fwWall.y)) : 1.;
          float rim = clamp(max(rimX, rimZ), 0., 1.) * hasPar * resolved;
          // Recessed parapet inner moat shadow + weathered drainage channel along roof perimeter
          float innerSh = clamp(
            (1. - smoothstep(insetX + .35 - fwWall.x, insetX + .92 + fwWall.x, edgeX))
            + (1. - smoothstep(insetZ + .35 - fwWall.y, insetZ + .92 + fwWall.y, edgeZ)),
            0., 1.
          ) * hasPar * resolved;
          // Subtle metallic rooftop access hatch / equipment plinth on medium/large flat terraces
          if (vAux.w >= 3.2 && vAux.x >= 2.8 && roofFine > .05) {
            vec2 hatchCenter = (fract(seed * vec2(41.7, 19.3)) - .5) * vec2(vAux.w * .65, vAux.x * .65);
            vec2 hDelta = abs(vWall - hatchCenter) - vec2(.85, .65);
            float hDist = max(hDelta.x, hDelta.y);
            float hatchFill = (1. - smoothstep(-.05, .08 + max(fwWall.x, fwWall.y), hDist)) * roofFine;
            float hatchShadow = (1. - smoothstep(.04, .34 + max(fwWall.x, fwWall.y), hDist)) * (1. - hatchFill) * roofFine;
            albedo = mix(albedo, mix(C_CONC_LIGHT, C_CONC_MID, .45), hatchFill * .72);
            ao *= 1. - .26 * hatchShadow;
          }
          vec3 parCol = (isModernHouse ? mix(baseWall, C_SIDING_GREIGE, .20) : mix(baseWall, C_CONC_LIGHT, .48)) * 1.16;
          albedo = mix(albedo * (1. - .10 * innerSh), parCol, rim);
          ao = mix(ao * (1. - .40 * innerSh), 1., rim);
        }
      }
    } else if (role > 5.5 && role < 6.5) {
      // Flat roof parapet wall, mechanical penthouse, and cornice ledges
      albedo = isModernHouse ? mix(baseWall, C_SIDING_GREIGE, .20) : mix(baseWall, C_CONC_LIGHT, .35);
      if (nLoc.y > .5) albedo *= 1.06;
    } else if (role > 6.5) {
      // Rooftop voxel AC unit blocks
      albedo = mix(C_PLASTER, C_CONC_LIGHT, .5);
      if (abs(nLoc.z) > .5 && mod(vcell.x, 2.) < .5) {
        albedo = C_CONC_DARK;
        ao *= .72;
      }
    } else if (role > 1.5 && role < 2.5) {
      // Stepped gable end wall: fragment-computed thin outer fascia rim (~0.25-0.34 m 破風) around clean baseWall
      float edgeDist = max(0., vAux.w - abs(vAux.x));
      float rimAA = min(.10, fwWall.x * .55);
      float rimFade = 1. - smoothstep(1.2, 2.8, fw);
      float gableRim = (1. - smoothstep(.25 - rimAA, .33 + rimAA, edgeDist)) * rimFade;
      float hNorm = clamp(vAux.z / max(H, 4.), 0., 1.);
      vec3 gableWall = baseWall * mix(.94, 1.04, hNorm) * (1. + lapWave);
      vec3 fascia = isModernHouse
        ? mix(C_SLATE_ROOF, C_WOOD_CHARRED, .35)
        : (r3 > .42 ? C_WOOD_CHARRED : C_WOOD_AGED);
      albedo = mix(gableWall, fascia, gableRim);
      ao *= mix(.96, .78, gableRim);
      // Soften heavy 50 cm vertical tile seams on plaster/siding gable triangles
      if (isMachiya || isModernHouse) {
        shadeUv = vec2(voxelUv.x * .20, voxelUv.y);
        shadeFwv = vec2(fwv.x * .20, fwv.y);
        shadeFw = max(fw, .38);
      }
    } else {
      // Main facade walls (role == 0)
      float vy = vAux.z;
      float edgeMargin = vAux.w - abs(vAux.x);
      float cornerKeep = smoothstep(.24, .40, edgeMargin);
      float hNorm = clamp(vy / max(H, 4.), 0., 1.);
      // Aligned horizontal wall tangent & procedural architectural micro-normal relief (Nyquist-filtered)
      vec2 wtMain = vec2(-n.z, n.x);
      float wtMainLen = length(wtMain);
      vec3 wallT = wtMainLen > 1e-4 ? vec3(wtMain.x, 0., wtMain.y) / wtMainLen : vec3(1., 0., 0.);
      float tAlign = dot(dWorldX, wallT) * dWallUx + dot(dWorldY, wallT) * dWallUy;
      if (tAlign < 0.) wallT = -wallT;
      float reliefY = 0.;
      float reliefX = 0.;
      float wallDetailFade = 1. - smoothstep(.18, .52, max(fwWall.x, fwWall.y));
      // Subtle grounded street-level contact shadow & splash-zone darkening (0..0.75 m)
      ao *= mix(.84, 1., smoothstep(0., .75, vy));

      if (isShed) {
        // Corrugated metal / utility workshop / garage with micro-normal ribs, roller shutter & clerestory windows
        float shedWeather = .91 + .14 * vnoise(vec2(vWall.x * .35, vy * .45) + seed * 17.3);
        albedo = baseWall * mix(.86, 1.04, hNorm) * shedWeather;
        float ribFw = fwWall.x / .24;
        float ribFade = 1. - smoothstep(.12, .30, ribFw);
        float ribPhase = vWall.x * 26.1799;
        albedo *= 1. + sin(ribPhase) * .065 * ribFade;
        reliefX += cos(ribPhase) * .20 * ribFade;
        // Dark steel roof fascia trim + cast shadow lip near top
        float fasciaBand = smoothstep(H - .38 - fwWall.y, H - .30 + fwWall.y, vy) * wallDetailFade;
        float fasciaSh = smoothstep(H - .64 - fwWall.y, H - .42 + fwWall.y, vy) * (1. - fasciaBand) * wallDetailFade;
        albedo = mix(albedo, C_CONC_DARK * 1.05, fasciaBand * .78);
        ao *= 1. - .22 * fasciaSh;
        reliefY -= .18 * fasciaSh;
        float curb = 1. - smoothstep(.24 - fwWall.y, .32 + fwWall.y, vy);
        albedo = mix(albedo, C_FOUNDATION, curb * .88);
        // Ground-floor corrugated steel roller shutter (シャッター) on select bays so low sheds never look blank
        if (H >= 2.8) {
          float shBayW = 3.8;
          float shFx = fract(vWall.x / shBayW);
          float shId = floor(vWall.x / shBayW);
          float shHas = step(.42, hash12(vec2(shId, seed * 11.3)));
          float shX = smoothstep(.16 - fwWall.x / shBayW, .16 + fwWall.x / shBayW, shFx)
                    * (1. - smoothstep(.84 - fwWall.x / shBayW, .84 + fwWall.x / shBayW, shFx));
          float shY = smoothstep(.04 - fwWall.y, .10 + fwWall.y, vy)
                    * (1. - smoothstep(2.22 - fwWall.y, 2.30 + fwWall.y, vy));
          float shMask = shX * shY * shHas * cornerKeep * wallDetailFade;
          if (shMask > .01) {
            float slatFade = 1. - smoothstep(.12, .28, fwWall.y / .11);
            float slatWave = sin(vy * 57.12);
            vec3 shutterCol = mix(C_CONC_MID, C_SIDING_GREIGE, .52) * (.86 + .09 * slatWave * slatFade);
            float boxTop = smoothstep(2.04 - fwWall.y, 2.16 + fwWall.y, vy);
            shutterCol = mix(shutterCol, C_CONC_DARK, boxTop * .42);
            albedo = mix(albedo, shutterCol, shMask);
            ao *= mix(1., mix(.76, .52, boxTop), shMask);
            reliefY += cos(vy * 57.12) * .12 * slatFade * shMask - .24 * boxTop * shMask;
          }
        }
        if (H >= 4.0) {
          float clY0 = H - 1.45;
          float clY1 = H - .62;
          float clFwY = max(fwWall.y, .02);
          float clY = smoothstep(clY0 - clFwY, clY0 + clFwY, vy)
                    * (1. - smoothstep(clY1 - clFwY, clY1 + clFwY, vy));
          float clFx = fract(vWall.x / 3.4);
          float clX = smoothstep(.14, .22, clFx) * (1. - smoothstep(.78, .86, clFx));
          float clMask = clY * mix(clX, .65, smoothstep(.20, .50, fwWall.x / 3.4)) * cornerKeep;
          vec3 clGlass = mix(C_WIN_DAY * 1.35, mix(uHorizon, uZenith, .35) * .42, .45 * skyHint);
          albedo = mix(albedo, clGlass, clMask);
          glassSpecMask = max(glassSpecMask, clMask * .65);
          ao *= mix(1., .52, clMask);
        }
      } else if (isMachiya) {
        // Historic Kyomachiya (京町家): organic plaster/juraku upper story, fine 1F koshi, hisashi micro-relief
        float plasterGrain = .94 + .12 * vnoise(vec2(vWall.x * .65, vy * .75) + seed * 23.1);
        vec3 upperWall = baseWall * mix(1., plasterGrain, wallDetailFade);
        albedo = upperWall * mix(.94, 1.04, hNorm);
        vec3 timber = r3 > .42 ? C_WOOD_CHARRED : C_WOOD_AGED;
        vec3 slatWood = mix(C_WOOD_AGED, C_WOOD_CEDAR, .36);

        // Soften 50 cm vertical tile seams on smooth Kyoto plaster / earthen walls
        shadeUv = vec2(voxelUv.x * .20, voxelUv.y);
        shadeFwv = vec2(fwv.x * .20, fwv.y);
        shadeFw = max(fw, .38);

        // Subtle stone base plinth (基礎石, 0.26 m) + timber corner pillar accent (通し柱)
        float stonePlinth = 1. - smoothstep(.22 - fwWall.y, .28 + fwWall.y, vy);
        albedo = mix(albedo, mix(C_FOUNDATION, C_CONC_DARK, .42), stonePlinth);
        float cornerPost = (1. - smoothstep(.14, .22 + fwWall.x * .5, edgeMargin)) * step(.26, vy) * wallDetailFade;
        albedo = mix(albedo, timber, cornerPost * .62);

        float has2F = step(4.2, eave);
        float in1F = smoothstep(.22 - fwWall.y, .28 + fwWall.y, vy) * (1. - smoothstep(2.52 - fwWall.y, 2.62 + fwWall.y, vy));

        if (isLongFace) {
          // 1F traditional timber facade with delicate high-frequency vertical koshi (格子) lattice
          if (in1F > .001) {
            vec3 groundCol = timber;
            float groundAo = .92;
            float bayW = 2.60;
            float gx = vWall.x / bayW;
            float bxId = floor(gx);
            float fx = fract(gx);
            float fwx = fwWall.x / bayW;
            float tinyX = smoothstep(.18, .50, fwx);
            float tinyY = smoothstep(.18, .50, fwWall.y / 2.2);

            float bayHash = hash12(vec2(bxId, seed * 19.3));
            bool isDoorBay = bayHash < .24;
            float yLow = isDoorBay ? .30 : .58;
            float kX = smoothstep(.09 - fwx, .09 + fwx, fx) * (1. - smoothstep(.91 - fwx, .91 + fwx, fx));
            float kY = smoothstep(yLow - fwWall.y, yLow + fwWall.y, vy) * (1. - smoothstep(2.26 - fwWall.y, 2.34 + fwWall.y, vy));
            float koshiMask = mix(kX, .78, tinyX) * mix(kY, .66, tinyY) * cornerKeep;

            // Fine 0.16 m vertical wooden lattice slats (delicate 千本格子, never 50 cm barcode stripes!)
            float slatFw = fwWall.x / .16;
            float slatTiny = smoothstep(.12, .28, slatFw);
            float sf = fract(vWall.x / .16);
            float bar = smoothstep(.22 - slatFw, .22 + slatFw, sf) * (1. - smoothstep(.78 - slatFw, .78 + slatFw, sf));
            bar = mix(bar, .56, slatTiny);

            // Lower timber kick-panel on entrance door bays
            float kick = isDoorBay ? (1. - smoothstep(.82 - fwWall.y, .88 + fwWall.y, vy)) : 0.;
            vec3 recessCol = mix(C_WOOD_CHARRED * .42, C_WIN_DAY * .85, .35);
            vec3 koshiCol = mix(recessCol, slatWood, max(bar, kick));
            float litShop = step(.42, bayHash) * step(.15, max(uLit, .28));
            float openGap = (1. - max(bar, kick)) * koshiMask * in1F;
            if (uCity > .02 && litShop > .5 && openGap > .22) {
              vec3 shojiGlow = C_WIN_WARM * .88;
              koshiCol = mix(koshiCol, shojiGlow, smoothstep(.05, .40, uCity) * (1. - max(bar, kick)));
              signedEmit = litShop * openGap * .85 * nightOn;
            }
            groundCol = mix(timber, koshiCol, koshiMask);
            groundAo = mix(.92, mix(.58, .86, max(bar, kick)), koshiMask);
            albedo = mix(albedo, groundCol, in1F);
            ao *= mix(1., groundAo, in1F);
            reliefX += (sf - .5) * .28 * (1. - slatTiny) * koshiMask * in1F;
          }

          // Thin projecting / shaded eaves band (下屋庇) between 1F and 2F (y ≈ 2.55–2.86 m) with micro-normal slope
          if (has2F > .5) {
            float hisashiFade = 1. - smoothstep(.25, .75, fwWall.y / .30);
            float hisashiRoof = smoothstep(2.60 - fwWall.y, 2.66 + fwWall.y, vy)
                              * (1. - smoothstep(2.84 - fwWall.y, 2.90 + fwWall.y, vy)) * hisashiFade;
            float hisashiShade = smoothstep(2.30 - fwWall.y, 2.46 + fwWall.y, vy)
                               * (1. - smoothstep(2.58 - fwWall.y, 2.64 + fwWall.y, vy)) * hisashiFade;
            albedo = mix(albedo, mix(C_TILE_BASE, C_TILE_RIDGE, .42), hisashiRoof);
            ao *= 1. - .34 * hisashiShade;
            reliefY += .32 * hisashiRoof - .30 * hisashiShade;
          }
        } else {
          // Side / party walls: plaster + charred-wood wainscot skirt (腰板) + vertical board joints
          if (r4 < .58) {
            float skirt = smoothstep(.24 - fwWall.y, .30 + fwWall.y, vy) * (1. - smoothstep(1.85 - fwWall.y, 1.95 + fwWall.y, vy));
            float plankFade = 1. - smoothstep(.12, .28, fwWall.x / .22);
            float plankS = 1. + sin(vWall.x * 28.56) * .055 * plankFade;
            albedo = mix(albedo, timber * plankS, skirt * .92);
            reliefX += cos(vWall.x * 28.56) * .14 * plankFade * skirt;
          }
        }

        // Upper story (2F): quiet horizontal 虫籠窓 (mushiko-mado) or dark-framed horizontal shoji sliding windows
        float upperH = eave - 2.92;
        if (upperH >= 1.25) {
          float winY0 = 2.92 + clamp(upperH * .24, .30, .80);
          float winY1 = min(eave - .36, winY0 + clamp(upperH * .44, .68, .98));
          if (winY1 - winY0 >= .52) {
            float bayW = 2.85;
            float gx = vWall.x / bayW;
            float bxId = floor(gx);
            float fx = fract(gx);
            float fwx = fwWall.x / bayW;
            float fwy = fwWall.y / max(winY1 - winY0, .5);
            float tinyX = smoothstep(.18, .48, fwx);
            float tinyY = smoothstep(.18, .48, fwy);

            float wx = smoothstep(.17 - fwx, .17 + fwx, fx) * (1. - smoothstep(.83 - fwx, .83 + fwx, fx));
            float wy = smoothstep(winY0 - fwWall.y, winY0 + fwWall.y, vy) * (1. - smoothstep(winY1 - fwWall.y, winY1 + fwWall.y, vy));
            float bayExists = step(isLongFace ? .32 : .56, hash12(vec2(bxId, 1.) + seed * 7.3));
            float winMask = mix(wx, .58, tinyX) * wy * mix(bayExists, isLongFace ? .60 : .36, max(tinyX, tinyY)) * cornerKeep;

            if (winMask > .001) {
              bool isMushiko = fract(seed * 37.3) < .46;
              float winNormY = clamp((vy - winY0) / max(winY1 - winY0, .01), 0., 1.);
              float paneJitter = .90 + .20 * hash12(vec2(bxId, 1.) + seed * 19.3);
              vec3 skyTintM = mix(uHorizon * .32 + vec3(.04, .055, .075), mix(uHorizon, uZenith, .35) * .45 + vec3(.035, .06, .095), smoothstep(.15, .90, winNormY));
              vec3 dayPane = mix(C_WIN_DAY * 1.4, skyTintM, .48 * skyHint) * paneJitter + mix(uHorizon, uMid, .45) * (.04 * skyHint);
              vec3 paneCol = dayPane;
              float frameCov = 0.;

              if (isMushiko) {
                // Traditional horizontal mushiko-mado vertical plaster/wood bars
                float mFw = fwWall.x / .18;
                float mTiny = smoothstep(.12, .28, mFw);
                float mf = fract(vWall.x / .18);
                float mBar = smoothstep(.28 - mFw, .28 + mFw, mf) * (1. - smoothstep(.72 - mFw, .72 + mFw, mf));
                mBar = mix(mBar, .45, mTiny);
                paneCol = mix(C_WOOD_CHARRED * .45, mix(upperWall, C_WOOD_AGED, .45), mBar);
                frameCov = mBar;
              } else {
                // Dark timber horizontal sliding frame + center mullion
                float borderX = (1. - smoothstep(.21 - fwx, .21 + fwx, fx)) + smoothstep(.79 - fwx, .79 + fwx, fx);
                float borderY = (1. - smoothstep(.12 - fwy, .12 + fwy, winNormY)) + smoothstep(.88 - fwy, .88 + fwy, winNormY);
                float mull = (1. - smoothstep(.022 - fwx, .022 + fwx, abs(fx - .5))) * (1. - tinyX);
                frameCov = clamp(max(max(borderX, borderY) * (1. - max(tinyX, tinyY)), mull), 0., 1.);
                paneCol = mix(dayPane, timber, frameCov);
              }

              float awake = step(.16, fract(seed * 5.31));
              float rate = max(uLit, .22) * .44 * awake;
              float litRoom = step(hash12(vec2(bxId, 1.) * vec2(1.7, 3.1) + seed * 31.3), rate);
              float glassCov = winMask * (1. - frameCov);
              if (!isMushiko) glassSpecMask = glassCov * .85;
              if (uCity > .02 && litRoom > .5 && (glassCov > .30 || (max(tinyX, tinyY) > .30 && uCity > .24))) {
                paneCol = mix(paneCol, C_WIN_WARM * .92, smoothstep(.05, .40, uCity) * (1. - frameCov));
                signedEmit = litRoom * glassCov * .92 * (max(tinyX, tinyY) > .30 ? smoothstep(.24, .52, uCity) : nightOn);
              }
              albedo = mix(albedo, paneCol, winMask);
              ao *= mix(1., winNormY > .74 ? .44 : .62, winMask);
              reliefY += (winNormY < .14 ? .22 : (winNormY > .84 ? -.24 : 0.)) * winMask * (1. - tinyY);
            }
          }
        }
      } else if (isModernHouse) {
        // Modern Japanese Detached House (現代の一軒家・戸建て): tactile KMEW siding / Galvalume / stucco + recessed windows
        shadeUv = vec2(voxelUv.x * .38, voxelUv.y);
        shadeFwv = vec2(fwv.x * .38, fwv.y);
        shadeFw = max(fw, .26);

        // Two-tone option (~34% of light-walled 2F+ houses): darker 1F charcoal/greige + light 2F ivory/warm
        bool isTwoTone = r1 < .84 && r4 < .34 && eave > 4.4;
        vec3 lowerWall = isTwoTone ? mix(C_SIDING_CHAR, C_SIDING_GREIGE, r3 * .48) : baseWall;
        float split2F = smoothstep(2.62 - fwWall.y, 2.70 + fwWall.y, vy);
        float houseWeather = .94 + .12 * vnoise(vec2(vWall.x * .42, vy * .55) + seed * 19.7);
        vec3 wallCol = mix(lowerWall, baseWall, split2F) * mix(.93, 1.04, hNorm) * mix(1., houseWeather, wallDetailFade);

        // Distinct Japanese modern exterior cladding with micro-normal relief (Nyquist-filtered)
        float cladType = fract(seed * 61.73);
        if (cladType < .58) {
          // Horizontal KMEW ceramic siding courses (0.36 m) + vertical panel joints (1.82 m)
          float sidFwY = fwWall.y / .36;
          float sidFadeY = 1. - smoothstep(.14, .34, sidFwY);
          float sidF = fract(vy / .36);
          float courseGroove = (1. - smoothstep(.05, .14 + sidFwY, sidF)) * sidFadeY;
          float panelJointX = (1. - smoothstep(.02, .05 + fwWall.x / 1.82, min(fract(vWall.x / 1.82), 1. - fract(vWall.x / 1.82))))
                            * (1. - smoothstep(.14, .38, fwWall.x / 1.82));
          wallCol *= (1. + lapWave - .09 * courseGroove - .06 * panelJointX);
          reliefY += (smoothstep(.04, .16, sidF) * (1. - smoothstep(.16, .30, sidF)) * .22 - courseGroove * .18) * sidFadeY;
        } else if (cladType < .82) {
          // Vertical Galvalume standing-seam steel cladding (0.36 m ribs)
          float galvFw = fwWall.x / .36;
          float galvFade = 1. - smoothstep(.12, .32, galvFw);
          float galvP = vWall.x * 17.453;
          wallCol *= 1. + sin(galvP) * .055 * galvFade;
          reliefX += cos(galvP) * .18 * galvFade;
        } else {
          // Textured matte mortar/stucco with subtle vertical rainwater weathering under eaves
          float stuccoN = vnoise(vec2(vWall.x * 1.6, vy * 1.6) + seed * 7.1);
          wallCol *= 1. + (stuccoN - .5) * .07 * wallDetailFade;
        }

        // Crisp eave overhang cast shadow ONLY on pitched eaves (hipped walls or gabled long eaves, never flat roofs or flush gable ends)
        float roofType = floor(faceBits * .5 + .01);
        float hasEaveOverhang = step(1.5, roofType) + step(.5, roofType) * (1. - step(1.5, roofType)) * (isLongFace ? 1. : 0.);
        float eaveShadow = smoothstep(eave - .58 - fwWall.y, eave - .04 + fwWall.y, vy) * step(vy, eave + .1) * hasEaveOverhang;
        ao *= 1. - .38 * eaveShadow;
        reliefY -= .20 * eaveShadow;

        // Subtle horizontal trim strip (幕板) at two-tone transition with micro-normal lip & cast shadow
        if (isTwoTone) {
          float trimFade = 1. - smoothstep(.25, .70, fwWall.y / .14);
          float trimBand = smoothstep(2.58 - fwWall.y, 2.63 + fwWall.y, vy)
                         * (1. - smoothstep(2.69 - fwWall.y, 2.74 + fwWall.y, vy)) * trimFade;
          float trimSh = smoothstep(2.46 - fwWall.y, 2.54 + fwWall.y, vy)
                       * (1. - smoothstep(2.57 - fwWall.y, 2.61 + fwWall.y, vy)) * trimFade;
          wallCol = mix(wallCol, mix(C_SIDING_CHAR, C_CONC_MID, .45), trimBand * .78);
          ao *= 1. - .20 * trimSh;
          reliefY += .24 * trimBand - .18 * trimSh;
        }

        // Concrete foundation plinth (基礎, bottom 0.48 m) + crisp water-drip flashing (水切り)
        float foundMask = 1. - smoothstep(.46 - fwWall.y, .50 + fwWall.y, vy);
        vec3 foundCol = C_FOUNDATION * mix(.86, 1.0, smoothstep(0., .28, vy));
        albedo = mix(wallCol, foundCol, foundMask);
        float dripLine = smoothstep(.44 - fwWall.y, .48 + fwWall.y, vy) * (1. - smoothstep(.50 - fwWall.y, .55 + fwWall.y, vy));
        ao *= 1. - .18 * dripLine * (1. - smoothstep(.20, .60, fwWall.y / .12));
        reliefY += .16 * dripLine * wallDetailFade;

        // Story grid checked strictly against ACTUAL eave height (eave = H - rh * 0.5)
        float storyH = 2.65;
        float yRel = vy - .48;
        float fi = floor(max(0., yRel) / storyH);
        float fyM = mod(max(0., yRel), storyH);

        // 2F recessed balcony (ベランダ) on front long facade (supports both BoxBuilding & PolyBuilding houses!)
        bool hasBalcony = isLongFace && (vAux.w > 60. || nLoc.z > .5) && fract(seed * 89.31) < .46 && eave >= 5.10;
        float balCoordX = vAux.w < 60. ? vAux.x : (fract(vWall.x / 6.4) - .5) * 6.4;
        float balHalfW = vAux.w < 60. ? min(max(vAux.w - .65, 0.), 2.15) : 2.05;
        float balTop = min(2.04, eave - (.48 + storyH) - .24);
        float balMask = 0.;
        if (hasBalcony && balHalfW > .95 && balTop > 1.65 && abs(fi - 1.) < .5) {
          float balX = smoothstep(-balHalfW - fwWall.x, -balHalfW + fwWall.x, balCoordX)
                     * (1. - smoothstep(balHalfW - fwWall.x, balHalfW + fwWall.x, balCoordX)) * cornerKeep;
          float balY = smoothstep(.02 - fwWall.y, .08 + fwWall.y, fyM)
                     * (1. - smoothstep(balTop - .06 - fwWall.y, balTop + fwWall.y, fyM));
          balMask = balX * balY;
          if (balMask > .001) {
            float wallPanel = 1. - smoothstep(1.06 - fwWall.y, 1.12 + fwWall.y, fyM);
            float coping = smoothstep(1.04 - fwWall.y, 1.09 + fwWall.y, fyM)
                         * (1. - smoothstep(1.13 - fwWall.y, 1.18 + fwWall.y, fyM));
            float alcTopSh = smoothstep(balTop - .36 - fwWall.y, balTop - .06 + fwWall.y, fyM) * (1. - wallPanel);
            vec3 panelCol = mix(baseWall, r3 > .5 ? C_SIDING_CHAR : C_SIDING_IVORY, .32);
            vec3 alcoveGlass = mix(C_WIN_DAY * 1.2, mix(uHorizon, uZenith, .35) * .42, .45 * skyHint);
            float awakeB = step(.16, fract(seed * 5.31));
            float litB = step(hash12(vec2(3.7, 1.3) + seed * 31.3), max(uLit, .22) * .45 * awakeB);
            float alcoveCov = balMask * (1. - wallPanel) * (1. - coping);
            glassSpecMask = alcoveCov * .78;
            if (uCity > .02 && litB > .5 && alcoveCov > .30) {
              alcoveGlass = mix(alcoveGlass, C_WIN_WARM, smoothstep(.05, .40, uCity));
              signedEmit = litB * alcoveCov * .88 * nightOn;
            }
            vec3 balCol = mix(alcoveGlass, panelCol, wallPanel);
            balCol = mix(balCol, C_CONC_LIGHT * .92, coping * (1. - smoothstep(.18, .55, fwWall.y / .12)));
            albedo = mix(albedo, balCol, balMask);
            ao *= mix(1., mix(mix(.48, .32, alcTopSh), .92, wallPanel), balMask);
            reliefY += (coping * .32 - alcTopSh * .28) * balMask * wallDetailFade;
          }
        }

        // Japanese horizontal sliding windows (引き違い窓): framed aluminum sash + lintel overhang shadow + bright sunlit sill
        if (vy >= .48 && balMask < .5) {
          float bayW = 2.90;
          float gx = vWall.x / bayW;
          float bxId = floor(gx);
          float fx = fract(gx);
          float fwx = fwWall.x / bayW;
          float fwy = fwWall.y / storyH;
          float tinyX = smoothstep(.18, .48, fwx);
          float tinyY = smoothstep(.18, .48, fwy);
          vec2 bayId = vec2(bxId, fi);
          float bayRand = hash12(bayId + seed * 7.3);

          // Patio full-height sliding window (掃き出し窓) on select 1F long-facade bays; standard horizontal sliding elsewhere
          bool isPatio = isLongFace && fi < .5 && fract(bayRand * 19.7) < .26;
          float wHalf = isLongFace ? .270 : .215; // 1.57 m wide on long facade, 1.25 m wide on side wall
          float yLo = isPatio ? .22 : .70;
          float yHi = isPatio ? 1.80 : (isLongFace ? 1.78 : 1.66);
          float winHeadAbs = .48 + fi * storyH + yHi;
          float fitsUnderEave = step(winHeadAbs + .20, eave);

          float wx = smoothstep((.5 - wHalf) - fwx, (.5 - wHalf) + fwx, fx)
                   * (1. - smoothstep((.5 + wHalf) - fwx, (.5 + wHalf) + fwx, fx));
          float wy = smoothstep(yLo - fwWall.y, yLo + fwWall.y, fyM)
                   * (1. - smoothstep(yHi - fwWall.y, yHi + fwWall.y, fyM));
          float bayProb = isLongFace ? .82 : .64;
          float bayHasWin = step(1. - bayProb, bayRand);
          float winAvgX = isLongFace ? .55 : .44;
          float winAvgY = isLongFace ? .43 : .39;
          float bayPresent = mix(bayHasWin, bayProb, max(tinyX, tinyY)) * fitsUnderEave * cornerKeep * (1. - balMask);
          float winMask = mix(wx, winAvgX, tinyX) * mix(wy, winAvgY, tinyY) * bayPresent;

          // Subtle architectural exterior sill ledge & under-sill shadow right below each house window
          if (bayPresent > .1 && tinyY < .55) {
            float sillLip = smoothstep(yLo - .10 - fwWall.y, yLo - .06 + fwWall.y, fyM)
                          * (1. - smoothstep(yLo - .01 - fwWall.y, yLo + .02 + fwWall.y, fyM)) * wx * bayPresent * (1. - tinyY);
            float sillDrop = smoothstep(yLo - .19 - fwWall.y, yLo - .12 + fwWall.y, fyM)
                           * (1. - smoothstep(yLo - .10 - fwWall.y, yLo - .06 + fwWall.y, fyM)) * wx * bayPresent * (1. - tinyY);
            albedo = mix(albedo, mix(C_CONC_LIGHT, C_SIDING_IVORY, .45), sillLip * .65);
            ao *= 1. - .20 * sillDrop;
            reliefY += .28 * sillLip - .14 * sillDrop;
          }

          if (winMask > .001) {
            float winNormY = clamp((fyM - yLo) / max(yHi - yLo, .01), 0., 1.);
            float fwWinY = fwWall.y / max(yHi - yLo, .5);
            float sashW = .032; // crisp architectural anodized aluminum sash frame
            float sashH = .078;
            float borderX = (1. - smoothstep((.5 - wHalf + sashW) - fwx, (.5 - wHalf + sashW) + fwx, fx))
                          + smoothstep((.5 + wHalf - sashW) - fwx, (.5 + wHalf - sashW) + fwx, fx);
            float borderY = (1. - smoothstep(sashH - fwWinY, sashH + fwWinY, winNormY))
                          + smoothstep((1. - sashH) - fwWinY, (1. - sashH) + fwWinY, winNormY);
            float mull = (1. - smoothstep(.018 - fwx, .018 + fwx, abs(fx - .5))) * (1. - tinyX);
            float frameCov = clamp(max(max(borderX, borderY) * (1. - max(tinyX, tinyY)), mull), 0., 1.);

            vec3 sashCol = r1 >= .72 && r2 <= .55
              ? C_CONC_DARK * 1.15
              : mix(C_CONC_LIGHT, C_SIDING_GREIGE, .48);
            float paneJitter = .88 + .24 * hash12(bayId + seed * 19.3);
            vec3 skyTintH = mix(uHorizon * .32 + vec3(.045, .062, .085), mix(uHorizon, uZenith, .38) * .48 + vec3(.04, .072, .118), smoothstep(.12, .92, winNormY));
            vec3 dayGlass = mix(C_WIN_DAY * 1.45, skyTintH, .56 * skyHint) * paneJitter + mix(uHorizon, uMid, .45) * (.044 * skyHint);
            // Subtle drawn curtain / interior shade on select daytime house windows
            float hasCurtain = step(.56, fract(bayRand * 31.1)) * (1. - max(tinyX, tinyY));
            dayGlass = mix(dayGlass, mix(vec3(.24, .23, .21), vec3(.32, .30, .27), fract(bayRand * 7.7)), hasCurtain * .36 * smoothstep(.20, .85, abs(fx - .5) / max(wHalf, .05)));

            float awake = step(.16, fract(seed * 5.31));
            float rate = max(uLit, .22) * .46 * awake;
            float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
            vec2 k0 = vec2(exp2(floor(lod)), 1.);
            float litRoom = step(hash12(floor(bayId / k0) * vec2(1.7, 3.1) + seed * 31.3), rate);
            vec3 glassCol = dayGlass;
            float glassCov = winMask * (1. - frameCov);
            glassSpecMask = glassCov * .92;
            if (uCity > .02 && litRoom > .5 && (glassCov > .32 || (max(tinyX, tinyY) > .30 && uCity > .24))) {
              glassCol = mix(dayGlass, C_WIN_WARM, smoothstep(.05, .40, uCity));
              signedEmit = litRoom * glassCov * .95 * (max(tinyX, tinyY) > .30 ? smoothstep(.24, .52, uCity) : nightOn);
            }

            vec3 winFinal = mix(glassCol, sashCol, frameCov);
            float lintelSh = smoothstep(.74, .96, winNormY) * (1. - frameCov);
            albedo = mix(albedo, winFinal, winMask);
            ao *= mix(1., mix(mix(.58, .34, lintelSh), .84, frameCov), winMask);
            reliefY -= .26 * lintelSh * winMask * (1. - tinyY);
          }
        }
      } else {
        // Urban concrete / apartment / shop / office / hotel facades (architectural materials + micro-normals + recessed balconies & framed glass)
        curtain = curtainWall(use, seed, H);
        float ribbon = (1. - curtain) * step(.46, fract(seed * 41.9));
        float podiumH = min(H * .44, 4.0 + 1.8 * r3);
        // Compact architectural roof parapet (0.75-1.40 m) so 3-4 story buildings keep upper-story windows instead of giant blank slabs
        float crownH = min(H * .11, .75 + .65 * r4);
        float aa = clamp(.5 * fwWall.y, .04, 1.5);
        float podium = 1. - smoothstep(podiumH - aa, podiumH + aa, vy);
        float crown = smoothstep(H - crownH - aa, H - crownH + aa, vy);
        float recess = smoothstep(H - crownH - .42 - aa, H - crownH - .24 + aa, vy) * (1. - crown);
        albedo = baseWall * mix(.88, 1.09, hNorm) * (1. - .24 * podium - .30 * recess);
        albedo = mix(albedo, mix(baseWall, C_CONC_LIGHT, .40) * 1.12, crown);

        // 4 Authentic Japanese urban facade finishes (Nyquist-filtered via fwWall so zero distant shimmer)
        if (curtain < .5 && wallDetailFade > .01) {
          float matPick = fract(seed * 67.19);
          float weatherN = vnoise(vec2(vWall.x * .30, vy * .42) + seed * 31.3);
          // Subtle parapet & cornice rainwater weathering streak (雨だれ)
          float rainStreak = smoothstep(.32, .82, vnoise(vec2(vWall.x * 1.15, vy * .12) + seed * 9.7))
                           * smoothstep(H - crownH - 1.6, H - crownH, vy) * (1. - crown);
          albedo *= (.93 + .14 * weatherN) * (1. - .11 * rainStreak * wallDetailFade);
          if (matPick < .40) {
            // (1) Japanese 2-cho-gake ceramic facade tile grid (外壁タイル) with staggered brick bond & mortar joints
            float tileH = .15;
            float tileW = .42;
            float tFwX = fwWall.x / tileW;
            float tFwY = fwWall.y / tileH;
            float tFade = (1. - smoothstep(.14, .36, tFwX)) * (1. - smoothstep(.14, .36, tFwY));
            if (tFade > .01) {
              float tRow = floor(vy / tileH);
              float tX = vWall.x / tileW + mod(tRow, 2.) * .5;
              float tCol = floor(tX);
              vec2 tF = vec2(fract(tX), fract(vy / tileH));
              float mortarX = 1. - smoothstep(.04, .11 + tFwX, min(tF.x, 1. - tF.x));
              float mortarY = 1. - smoothstep(.07, .17 + tFwY, min(tF.y, 1. - tF.y));
              float mortar = max(mortarX, mortarY) * tFade;
              float tVar = (hash12(vec2(tCol, tRow) + seed * 13.7) - .5) * .12 * tFade;
              albedo = mix(albedo * (1. + tVar), mix(albedo, C_CONC_DARK, .46), mortar * .72);
              reliefY += (tF.y < .16 ? .16 : (tF.y > .84 ? -.14 : 0.)) * tFade;
            }
          } else if (matPick < .70) {
            // (2) Architectural exposed RC formwork panels (打ち放しコンクリート / PCaパネル) + P-cone tie dots
            float pW = 1.80;
            float pH = .90;
            float pFwX = fwWall.x / pW;
            float pFwY = fwWall.y / pH;
            float pFade = (1. - smoothstep(.14, .38, pFwX)) * (1. - smoothstep(.14, .38, pFwY));
            if (pFade > .01) {
              vec2 pId = floor(vec2(vWall.x / pW, vy / pH));
              vec2 pF = fract(vec2(vWall.x / pW, vy / pH));
              float jX = 1. - smoothstep(.014, .038 + pFwX, min(pF.x, 1. - pF.x));
              float jY = 1. - smoothstep(.022, .052 + pFwY, min(pF.y, 1. - pF.y));
              float joint = max(jX, jY) * pFade;
              float panelShift = (hash12(pId + seed * 29.1) - .5) * .09 * pFade;
              // Subtle formwork P-cone tie holes at (0.25, 0.5) and (0.75, 0.5)
              vec2 tieD = vec2(abs(fract(pF.x * 2.) - .5) * (pW * .5), (pF.y - .5) * pH);
              float tieHole = (1. - smoothstep(.032, .062 + max(fwWall.x, fwWall.y), length(tieD))) * pFade;
              albedo = mix(albedo * (1. + panelShift), C_CONC_DARK, clamp(joint * .52 + tieHole * .42, 0., .65));
              reliefY += (pF.y < .06 ? .16 : (pF.y > .94 ? -.14 : 0.)) * pFade;
              reliefX += (pF.x < .04 ? .12 : (pF.x > .96 ? -.12 : 0.)) * pFade;
            }
          } else if (matPick < .88) {
            // (3) Vertical ALC / architectural stone panel cladding (0.60 m modules)
            float aW = .60;
            float aFw = fwWall.x / aW;
            float aFade = 1. - smoothstep(.14, .38, aFw);
            if (aFade > .01) {
              float aId = floor(vWall.x / aW);
              float aF = fract(vWall.x / aW);
              float aJoint = (1. - smoothstep(.025, .065 + aFw, min(aF, 1. - aF))) * aFade;
              float aShift = (hash12(vec2(aId, seed * 41.3)) - .5) * .08 * aFade;
              albedo = mix(albedo * (1. + aShift), C_CONC_DARK, aJoint * .45);
              reliefX += (aF < .08 ? .15 : (aF > .92 ? -.15 : 0.)) * aFade;
            }
          } else {
            // (4) Matte spray-textured stucco (吹付リシン) mineral grain
            float gNoise = vnoise(vec2(vWall.x * 1.4, vy * 1.4) + seed * 17.3);
            albedo *= 1. + (gNoise - .5) * .08 * wallDetailFade;
          }
        }
        // Subtle sunlit coping bevel on top of roof parapet + shadow beneath parapet lip
        reliefY += (smoothstep(H - .16, H - .04, vy) * .22 - recess * .26) * wallDetailFade;

        float bayW = abs(use - 2.) < .5 ? 3.0 : 2.5;
        float floorH = (abs(use - 4.) < .5 || H > 26.) ? 3.5 : 3.0;
        vec2 g = vec2(vWall.x / bayW, max(0., vy) / floorH);
        vec2 bayId = floor(g);
        vec2 f = fract(g);
        vec2 fwB = max(vec2(.0001), fwWall / vec2(bayW, floorH));
        float tinyX = smoothstep(.18, .48, fwB.x);
        float tinyY = smoothstep(.18, .48, fwB.y);

        // Strictly restrict commercial/lobby storefronts to shop (3), office (4), hotel (5), or tall unknown urban buildings (>= 12 m)
        // NEVER USAGE.house (1) or USAGE.apartment (2)!
        bool isShopOrHotel = abs(use - 3.) < .5 || abs(use - 4.) < .5 || abs(use - 5.) < .5;
        bool isUnknownTall = use < .5 && H >= 12.;
        bool commercialFront = !isHouseUse && abs(use - 2.) > .5 && (isShopOrHotel || (isUnknownTall && fract(seed * 11.37) > .34));

        // Sculptural horizontal concrete floor spandrel ledge + dark underside cast shadow + beveled vertical pilasters
        float slabLine = (1. - smoothstep(.07 - fwB.y, .14 + fwB.y, f.y)) * step(1.5, vy) * (1. - tinyY);
        float slabUnderSh = smoothstep(.86 - fwB.y, .96 + fwB.y, f.y) * step(1.5, vy) * (1. - crown) * (1. - tinyY);
        float pilaster = (1. - smoothstep(.045 - fwB.x, .085 + fwB.x, min(f.x, 1. - f.x)))
                       * step(.5, mod(bayId.x, 2.)) * (1. - tinyX) * (1. - curtain);
        albedo = mix(albedo, mix(albedo, C_CONC_LIGHT, .36), slabLine * .72);
        albedo = mix(albedo, mix(albedo, C_CONC_LIGHT, .24), pilaster * .58);
        ao *= 1. - .12 * slabLine - .26 * slabUnderSh - .08 * pilaster;
        reliefY += .26 * slabLine - .24 * slabUnderSh;
        reliefX += (f.x < .10 ? .18 : (f.x > .90 ? -.18 : 0.)) * pilaster;

        bool isGroundFloor = vy >= 0. && vy < floorH;
        bool hasUrbanBalcony = (curtain < .5) && !isGroundFloor && H >= 7.2 && H <= 28.
                             && (abs(use - 2.) < .5 || (!isShopOrHotel && fract(seed * 59.13) < .52) || (isShopOrHotel && H <= 18. && fract(seed * 59.13) < .24));

        if (commercialFront && isGroundFloor) {
          // 1F Japanese commercial storefront: high-res uSignTex horizontal fascia (y = 2.4..3.5 m) + striped awning overhang
          float fasciaY0 = floorH > 3.25 ? 2.48 : 2.42;
          float fasciaY1 = min(floorH - .04, 3.46);
          float awningY0 = fasciaY0 - .30;
          float awningY1 = fasciaY0;
          float fasciaX = smoothstep(.06 - fwB.x, .08 + fwB.x, f.x) * (1. - smoothstep(.92 - fwB.x, .94 + fwB.x, f.x));
          float fasciaY = smoothstep(fasciaY0 - fwWall.y, fasciaY0 + .02 + fwWall.y, vy)
                        * (1. - smoothstep(fasciaY1 - .02 - fwWall.y, fasciaY1 + fwWall.y, vy));
          float fasciaMask = fasciaX * fasciaY * (1. - tinyY);
          float awningX = smoothstep(.04 - fwB.x, .06 + fwB.x, f.x) * (1. - smoothstep(.94 - fwB.x, .96 + fwB.x, f.x));
          float awningMask = awningX
                           * smoothstep(awningY0 - fwWall.y, awningY0 + .02 + fwWall.y, vy)
                           * (1. - smoothstep(awningY1 - .02 - fwWall.y, awningY1 + fwWall.y, vy)) * (1. - tinyY);
          float awnUnderSh = awningX
                           * smoothstep(awningY0 - .46 - fwWall.y, awningY0 - .04 + fwWall.y, vy)
                           * (1. - smoothstep(awningY0 - .02, awningY0 + .04 + fwWall.y, vy)) * (1. - tinyY);
          float shopTopF = awningY0 / floorH;
          float shopX = smoothstep(.10 - fwB.x, .10 + fwB.x, f.x) * (1. - smoothstep(.90 - fwB.x, .90 + fwB.x, f.x));
          float shopY = smoothstep(.12 - fwB.y, .12 + fwB.y, f.y) * (1. - smoothstep(shopTopF - fwB.y, shopTopF + fwB.y, f.y));
          float shopGlass = mix(shopX, .76, tinyX) * mix(shopY, .64, tinyY);

          vec3 shopFrame = mix(C_CONC_DARK, C_WOOD_AGED, .15);
          albedo = shopFrame;
          ao *= mix(1., .64, awnUnderSh);
          reliefY += (.26 * awningMask - .24 * awnUnderSh) * (1. - tinyY);

          if (awningMask > .005) {
            float awnSeed = fract(seed * 29.3 + bayId.x * .17);
            vec3 awnBase =
              awnSeed < .22 ? vec3(.068, .122, .235) :
              awnSeed < .44 ? vec3(.315, .072, .080) :
              awnSeed < .66 ? vec3(.064, .185, .108) :
              awnSeed < .84 ? vec3(.385, .185, .072) :
                              vec3(.110, .112, .120);
            bool stripedAwn = fract(seed * 53.7 + bayId.x * .23) < .58;
            float stripeF = fract(vWall.x / .24);
            float stripeFade = 1. - smoothstep(.06, .20, fwWall.x);
            float stripe = stripedAwn ? smoothstep(.42, .52 + fwWall.x * 3.5, stripeF) * stripeFade : 0.;
            vec3 awnCol = mix(awnBase, vec3(.60, .57, .50), stripe * .72);
            float hem = 1. - smoothstep(awningY0, awningY0 + .08 + fwWall.y, vy);
            albedo = mix(albedo, awnCol * (1. - .18 * hem), awningMask);
            ao *= mix(1., .86, awningMask);
          }

          if (fasciaMask > .005) {
            vec3 signCol = fasciaColor(seed);
            float camDistSign = length(vWorld - cameraPosition);
            float signFade = uSignTexOn
                           * (1. - smoothstep(140., 265., camDistSign))
                           * (1. - smoothstep(.10, .28, max(fwB.x, fwB.y)));
            if (signFade > .01) {
              float tileIdx = floor(fract(seed * 23.7 + bayId.x * .37) * 8.0);
              float colIdx = mod(tileIdx, 4.0);
              float rowIdx = floor(tileIdx / 4.0);
              vec2 locUv = vec2(
                clamp((f.x - .07) / .86, .04, .96),
                clamp((vy - fasciaY0) / max(fasciaY1 - fasciaY0, .12), .05, .95)
              );
              vec2 atlasUv = vec2((colIdx + locUv.x) * .25, 1.0 - (rowIdx + (1.0 - locUv.y)) * .25);
              float signMip = clamp(log2(max(max(fwWall.x, fwWall.y) * 28.0, 1.0)), 0.0, 3.0);
              vec3 texSign = textureLod(uSignTex, atlasUv, signMip).rgb;
              signCol = mix(signCol, texSign, signFade * .94);
            }
            albedo = mix(albedo, signCol, fasciaMask);
            ao *= mix(1., .92, fasciaMask);
            if (uCity > .14) {
              float signLit = step(.24, fract(seed * 19.1 + bayId.x * .31));
              float signNight = smoothstep(.14, .52, uCity) * signLit;
              float signPeak = max(max(signCol.r, signCol.g), max(signCol.b, .25));
              float signEmitGain = min(1.18, 1.38 / signPeak);
              // Emit signboard post-shade so diffuse albedo never pops to dark dayEmitBase glass at twilight
              signNightEmit = signCol * (fasciaMask * signEmitGain * signNight * uCity);
            }
          }
          if (shopGlass > .001) {
            float shopOn = step(.22, fract(seed * 17.7 + bayId.x * .13));
            float lobbyDepth = clamp((f.y - .12) / max(shopTopF - .12, .12), 0., 1.);
            float lobbyU = clamp((f.x - .10) / .80, 0., 1.);
            // Warm recessed 1F storefront / office lobby interior with vertical entrance mullions & warm overhead cove
            float entryMull = (1. - smoothstep(.016, .034 + fwB.x, abs(lobbyU - .5))) * (1. - tinyX);
            vec3 interiorShop = mix(vec3(.095, .078, .062), mix(C_WIN_DAY * 1.1, vec3(.24, .22, .19), smoothstep(.58, .95, lobbyDepth)), smoothstep(.18, .85, lobbyDepth));
            vec3 glassCol = mix(interiorShop + mix(uHorizon, uMid, .45) * (.085 * skyHint), shopFrame, entryMull * .75);
            glassSpecMask = shopGlass * (1.20 - .65 * entryMull);
            if (uCity > .02 && shopOn > .5 && (shopGlass > .32 || (max(tinyX, tinyY) > .30 && uCity > .24))) {
              float shopCeil = mix(.82, 1.24, smoothstep(.42, .92, lobbyDepth));
              glassCol = mix(glassCol, C_WIN_WARM * shopCeil, smoothstep(.05, .40, uCity) * (1. - entryMull * .7));
              signedEmit = max(signedEmit, shopOn * shopGlass * (1. - entryMull * .7) * 1.15 * mix(.86, 1.14, lobbyDepth) * (max(tinyX, tinyY) > .30 ? smoothstep(.24, .52, uCity) : nightOn));
            }
            albedo = mix(albedo, glassCol, shopGlass);
            ao *= mix(1., f.y > .60 ? .44 : .60, shopGlass);
          }
        } else if (hasUrbanBalcony && crown < .5 && recess < .5) {
          // Recessed Japanese RC Apartment / Mansion Balconies (ベランダ・バルコニー):
          // Concrete floor slab edge + frosted-glass or solid parapet balustrade + deeply shaded recessed patio alcove
          float validB = step(.45, vy) * (1. - crown) * (1. - recess);
          float balX = smoothstep(.06 - fwB.x, .10 + fwB.x, f.x) * (1. - smoothstep(.90 - fwB.x, .94 + fwB.x, f.x));
          float balBay = mix(balX, .82, tinyX) * validB;
          float slabLip = (1. - smoothstep(.11 - fwB.y, .15 + fwB.y, f.y)) * (1. - tinyY);
          float railZone = smoothstep(.12 - fwB.y, .16 + fwB.y, f.y) * (1. - smoothstep(.43 - fwB.y, .47 + fwB.y, f.y));
          float handrail = smoothstep(.42 - fwB.y, .45 + fwB.y, f.y) * (1. - smoothstep(.47 - fwB.y, .50 + fwB.y, f.y)) * (1. - tinyY);
          float alcoveZone = smoothstep(.46 - fwB.y, .50 + fwB.y, f.y) * (1. - smoothstep(.90 - fwB.y, .94 + fwB.y, f.y));
          float soffitZone = smoothstep(.88 - fwB.y, .93 + fwB.y, f.y);

          if (balBay > .001) {
            bool frostedGlassRail = fract(seed * 47.31) < .46;
            // Balustrade: solid contrasting architectural parapet OR translucent frosted-glass panels with stanchions
            vec3 solidRailCol = mix(albedo, C_CONC_LIGHT, .28);
            float stanchion = (1. - smoothstep(.016, .034 + fwB.x, min(abs(f.x - .33), abs(f.x - .67)))) * (1. - tinyX);
            vec3 frostCol = mix(mix(C_CONC_MID * .72, vec3(.22, .30, .38), .52) + uHorizon * (.08 * skyHint), C_CONC_DARK, stanchion * .82);
            vec3 railCol = frostedGlassRail ? frostCol : solidRailCol;
            if (frostedGlassRail) glassSpecMask = max(glassSpecMask, railZone * balBay * (1. - stanchion) * .58);

            // Deeply shaded recessed alcove with aluminum sliding patio doors
            float roomHash = hash12(bayId + seed * 19.3);
            paneWobbleSeed = roomHash;
            float patioMull = (1. - smoothstep(.016, .034 + fwB.x, abs(f.x - .5))) * (1. - tinyX);
            float patioTopFrame = smoothstep(.84 - fwB.y, .89 + fwB.y, f.y) * (1. - tinyY);
            float patioFrame = clamp(max(patioMull, patioTopFrame), 0., 1.);
            float alcNormY = clamp((f.y - .46) / .44, 0., 1.);
            vec3 alcSky = mix(uHorizon * .24 + vec3(.03, .042, .058), mix(uHorizon, uZenith, .35) * .38 + vec3(.035, .058, .092), alcNormY);
            vec3 alcGlass = mix(C_WIN_DAY * 1.1, alcSky, .48 * skyHint) * (.90 + .20 * roomHash);

            float awake = step(.16, fract(seed * 5.31));
            float effLit = max(uLit, .22);
            float rate = effLit * .56 * awake;
            float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
            vec2 k0 = vec2(exp2(floor(lod)), 1.);
            float litRoom = step(hash12(floor(bayId / k0) * vec2(1.7, 3.1) + seed * 31.3), rate);
            float tempVar = fract(roomHash * 3.71);
            vec3 warmB = mix(vec3(.96, .42, .12), mix(C_WIN_WARM, vec3(.92, .70, .42), smoothstep(.40, .92, tempVar)), smoothstep(.08, .42, tempVar));
            float alcGlassCov = alcoveZone * balBay * (1. - patioFrame);
            glassSpecMask = max(glassSpecMask, alcGlassCov * .85);
            if (uCity > .02 && litRoom > .5 && (alcGlassCov > .24 || (max(tinyX, tinyY) > .30 && uCity > .24))) {
              alcGlass = mix(alcGlass, warmB, smoothstep(.05, .40, uCity));
              signedEmit = litRoom * alcGlassCov * 1.02 * (.86 + .24 * fract(roomHash * 9.37)) * (max(tinyX, tinyY) > .30 ? smoothstep(.24, .52, uCity) : nightOn);
            }
            vec3 alcoveCol = mix(alcGlass, C_CONC_DARK * 1.1, patioFrame);

            // Composite balcony layers cleanly over wall pier
            albedo = mix(albedo, mix(albedo, C_CONC_LIGHT, .44), slabLip * balBay);
            albedo = mix(albedo, railCol, railZone * balBay);
            albedo = mix(albedo, C_CONC_LIGHT * 1.12, handrail * balBay);
            albedo = mix(albedo, alcoveCol, alcoveZone * balBay);
            // Deep recessed overhang shadow inside balcony alcove & under slab soffit
            ao *= mix(1., .88, railZone * balBay);
            ao *= mix(1., mix(.48, .32, smoothstep(.58, .92, f.y)), alcoveZone * balBay);
            ao *= mix(1., .46, soffitZone * balBay);
            reliefY += (.28 * slabLip + .30 * handrail - .32 * soffitZone) * balBay * (1. - tinyY);
          }
        } else {
          // Three shaft types: glazed curtain-wall grid, continuous ribbon and punched masonry — ALL with real architectural framing & depth
          float inset = .17 - .135 * curtain - .095 * ribbon;
          float sill = .28 - .13 * curtain - .04 * ribbon;
          float head = .84 + .11 * curtain;
          float wx = smoothstep(inset - fwB.x, inset + fwB.x, f.x) * (1. - smoothstep(1. - inset - fwB.x, 1. - inset + fwB.x, f.x));
          float wy = smoothstep(sill - fwB.y, sill + fwB.y, f.y) * (1. - smoothstep(head - fwB.y, head + fwB.y, f.y));
          float valid = step(.45, vy) * (1. - crown) * (1. - recess);
          float rawWinMask = mix(wx, 1. - 2. * inset, tinyX) * mix(wy, head - sill, tinyY);

          // Exterior architectural concrete/aluminum sill ledge + cast shadow below sill + top lintel reveal shadow (non-curtain)
          if (curtain < .5 && valid > .5 && tinyY < .65) {
            float sillLedge = smoothstep(sill - .07 - fwB.y, sill - .04 + fwB.y, f.y)
                            * (1. - smoothstep(sill - .005 - fwB.y, sill + .015 + fwB.y, f.y)) * wx * (1. - tinyY);
            float sillCast = smoothstep(sill - .13 - fwB.y, sill - .08 + fwB.y, f.y)
                           * (1. - smoothstep(sill - .06 - fwB.y, sill - .03 + fwB.y, f.y)) * wx * (1. - tinyY);
            float lintelLip = smoothstep(head - .01 - fwB.y, head + .02 + fwB.y, f.y)
                            * (1. - smoothstep(head + .05 - fwB.y, head + .08 + fwB.y, f.y)) * wx * (1. - tinyY);
            albedo = mix(albedo, mix(albedo, C_CONC_LIGHT, .52), sillLedge * .78);
            ao *= 1. - .22 * sillCast - .20 * lintelLip;
            reliefY += .30 * sillLedge - .16 * sillCast - .24 * lintelLip;
          }

          // Crisp architectural mullions & transoms on BOTH curtain walls AND punched/ribbon windows!
          float winMask = rawWinMask;
          float mullion = (1. - smoothstep(.009, .023 + fwB.x, abs(f.x - .5))) * (1. - tinyX) * mix(.85, 1.0, curtain);
          float cwTransom = (1. - smoothstep(.016, .034 + fwB.y, abs(f.y - (curtain > .5 ? (sill + .02) : mix(sill, head, .68))))) * (1. - tinyY) * mix(.65, 1.0, curtain);
          // Thin anodized aluminum outer sash border inside punched/ribbon window bays
          float sashBx = (1. - smoothstep(inset + .028 - fwB.x, inset + .044 + fwB.x, f.x))
                       + smoothstep(1. - inset - .044 - fwB.x, 1. - inset - .028 + fwB.x, f.x);
          float sashBy = (1. - smoothstep(sill + .034 - fwB.y, sill + .052 + fwB.y, f.y))
                       + smoothstep(head - .052 - fwB.y, head - .034 + fwB.y, f.y);
          float sashFrame = clamp(max(sashBx, sashBy), 0., 1.) * (1. - max(tinyX, tinyY)) * (1. - curtain);
          float frameMetal = clamp(max(max(mullion, cwTransom * .85), sashFrame), 0., 1.);
          // Paint subtle metallic sash tone on window frame bars before applying glass interior
          if (rawWinMask * frameMetal * valid > .01) {
            vec3 aluFrameCol = mix(C_CONC_DARK * 1.15, C_CONC_MID, .45);
            albedo = mix(albedo, aluFrameCol, rawWinMask * frameMetal * valid * .82);
          }
          winMask *= 1. - .86 * frameMetal;
          float midMask = smoothstep(.30, .95, max(tinyX, tinyY));
          if (midMask > 0.) {
            vec2 macro = macroFacade(g, fwB, curtain);
            winMask = mix(winMask, macro.x, midMask * .82);
            albedo *= mix(1., macro.y, midMask * valid);
          }
          winMask *= valid;

          if (winMask > .001) {
            float roomHash = hash12(bayId + seed * 19.3);
            paneWobbleSeed = roomHash;
            float paneJitter = 1. + (.26 * roomHash - .13) * (1. - midMask);
            float winNormX = clamp((f.x - inset) / max(1. - 2. * inset, .01), 0., 1.);
            float winNormY = clamp((f.y - sill) / max(head - sill, .01), 0., 1.);

            // Analytic 2.5D Ray-Box Interior Mapping (0 extra textures / 0 extra draw calls):
            // Projects camera ray into each legible window cell to render 3D room ceiling troffers,
            // floor slabs, back wall depth, side partitions & venetian blinds with live horizontal parallax.
            float roomDetail = (1. - midMask) * (1. - max(tinyX, tinyY));
            float blindDrop = step(.44, fract(roomHash * 7.13)) * mix(.22, .68, fract(roomHash * 13.9));
            float inBlind = smoothstep(1. - blindDrop - .04, 1. - blindDrop + .02, winNormY) * step(.01, blindDrop) * roomDetail;
            float ceilBand = 0.;
            float floorShade = 0.;
            float sideShade = 0.;
            float trofferGlow = 0.;
            if (roomDetail > .02) {
              vec3 vDelta = vWorld - cameraPosition;
              vec3 vDirW = vDelta / max(length(vDelta), 1e-4);
              float rvx = dot(vDirW, wallT);
              float rvy = vDirW.y;
              float rvz = max(-dot(vDirW, n), .14);
              float roomDepth = mix(.68, .88, fract(roomHash * 5.17));
              float tBack = roomDepth / rvz;
              float tY = abs(rvy) > 1e-4 ? ((rvy > 0. ? (1. - winNormY) : -winNormY) / rvy) : 99.;
              float tX = abs(rvx) > 1e-4 ? ((rvx > 0. ? (1. - winNormX) : -winNormX) / rvx) : 99.;
              float tHit = min(tBack, min(tY, tX));
              float hitX = clamp(winNormX + rvx * tHit, 0., 1.);
              float hitY = clamp(winNormY + rvy * tHit, 0., 1.);
              float hitZ = clamp((rvz * tHit) / roomDepth, 0., 1.);
              bool hitCeil = tY <= tBack && tY <= tX && rvy > 0.;
              bool hitFloor = tY <= tBack && tY <= tX && rvy < 0.;
              bool hitSide = tX < tBack && tX < tY;
              ceilBand = (hitCeil ? 1. : smoothstep(.78, .98, hitY) * .45) * roomDetail;
              floorShade = (hitFloor ? (1. - .35 * hitZ) : (1. - smoothstep(.04, .26, hitY)) * .6) * roomDetail;
              sideShade = (hitSide ? (.55 + .45 * hitZ) : 0.) * roomDetail;
              // Recessed office ceiling LED troffer light bar visible inside rooms
              float stripX = smoothstep(.18, .28, hitX) * (1. - smoothstep(.72, .82, hitX));
              float stripZ = smoothstep(.20, .34, hitZ) * (1. - smoothstep(.74, .88, hitZ));
              trofferGlow = (hitCeil ? (stripX * stripZ) : 0.) * roomDetail;
            }

            // Realistic daytime sky-reflecting low-E / architectural glass gradient (never flat black stickers!)
            vec3 skyWinGrad = mix(
              uHorizon * .32 + vec3(.042, .056, .076),
              mix(uHorizon, uZenith, .38) * .50 + vec3(.038, .070, .118),
              smoothstep(.12, .94, winNormY)
            );
            vec3 baseGlassDay = mix(C_WIN_DAY * 1.45, skyWinGrad, .56 * skyHint);
            vec3 dayGlass = mix(baseGlassDay, mix(baseWall * .34, skyWinGrad, .40 * skyHint), curtain) * paneJitter
                          + mix(uHorizon, uMid, .45) * (.048 * skyHint);
            // Daytime room interior: pale drawn blinds, recessed ceiling panels, shaded floors & side partitions
            vec3 blindTone = mix(vec3(.22, .23, .25), vec3(.34, .32, .29), fract(roomHash * 11.7));
            vec3 roomDayTint = dayGlass * (1. - .26 * floorShade - .18 * sideShade + .20 * ceilBand + .28 * trofferGlow);
            dayGlass = mix(roomDayTint, blindTone, inBlind * mix(.46, .30, curtain));

            float awake = step(.16, fract(seed * 5.31));
            float urbanTall = smoothstep(14., 38., H);
            float effLit = max(uLit, .22);
            float rate = effLit * (.54 + .20 * urbanTall) * (abs(use - 4.) < .5 ? 1.15 : 1.) * awake;
            float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
            vec2 k0 = vec2(exp2(floor(lod)), 1.);
            float litRoom = step(hash12(floor(bayId / k0) * vec2(1.7, 3.1) + seed * 31.3), rate);
            float coolOffice = ((abs(use - 4.) < .5 || urbanTall > .5) && hash12(bayId + seed * 4.7) > .48) ? 1. : 0.;
            float tempVar = fract(roomHash * 3.71);
            vec3 warmSpec = mix(vec3(.96, .42, .12), mix(C_WIN_WARM, vec3(.92, .70, .42), smoothstep(.40, .92, tempVar)), smoothstep(.08, .42, tempVar));
            vec3 coolSpec = mix(vec3(.80, .80, .74), vec3(.74, .82, .90), smoothstep(.45, .92, tempVar));
            vec3 glowCol = mix(warmSpec, coolSpec, coolOffice * .82);
            // Lit 2.5D room interior parallax: keep emitted brightness linear with roomLum
            // (voxel-shader.ts multiplies baseAlbedo * signedEmit, so apply roomLum only to signedEmit, never glassCol).
            float roomBright = .84 + .28 * fract(roomHash * 9.37);
            float roomLum = mix(1.0, clamp(.78 + .26 * ceilBand + .28 * trofferGlow - .22 * floorShade - .16 * sideShade, .38, 1.30) * (1. - .38 * inBlind), roomDetail);
            vec3 glassCol = dayGlass;
            glassSpecMask = winMask * mix(.96, 1.28, urbanTall) * (1. + .48 * curtain) * (1. - .32 * inBlind);
            if (uCity > .02 && litRoom > .5 && (winMask > .32 || (max(tinyX, tinyY) > .30 && uCity > .24))) {
              glassCol = mix(dayGlass, glowCol, smoothstep(.05, .40, uCity));
              signedEmit = litRoom * winMask * 1.06 * roomLum * roomBright * (max(tinyX, tinyY) > .30 ? smoothstep(.24, .52, uCity) : nightOn);
            }
            // Recessed lintel overhang & side jamb depth shadows inside punched/ribbon windows
            float lintelRecess = smoothstep(.74, .97, winNormY) * (1. - curtain) * (1. - tinyY);
            float jambRecess = (1. - smoothstep(.02, .12, min(winNormX, 1. - winNormX))) * (1. - curtain) * (1. - tinyX);
            albedo = mix(albedo, glassCol, winMask);
            ao *= mix(1., mix(mix(mix(.58, .32, lintelRecess) * (1. - .16 * jambRecess), .52, tinyY), .78, curtain), winMask);
          }
          // Subtle warm horizontal cornice / terrace cove accent strip on select tall commercial complexes at night
          if (
            uCity > .05 &&
            H >= 14. &&
            (abs(use - 3.) < .5 || abs(use - 4.) < .5 || abs(use - 5.) < .5) &&
            fract(seed * 23.7) > .52
          ) {
            float coveFade = (1. - smoothstep(.04, .12, fwB.y)) * (1. - winMask);
            if (coveFade > .01) {
              float coveAA = max(fwB.y * .6, .015);
              float terraceCove = smoothstep(.03 - coveAA, .03 + coveAA, f.y)
                * (1. - smoothstep(.095 - coveAA, .095 + coveAA, f.y))
                * coveFade * valid;
              if (terraceCove > .02) {
                albedo = mix(albedo, vec3(.94, .66, .34), terraceCove * smoothstep(.05, .38, uCity) * .62);
                signedEmit = max(signedEmit, terraceCove * .34 * nightOn);
              }
            }
          }
        }
      }

      // Apply band-limited architectural micro-normal perturbation (sunlit sills/ledges, shaded lintels/overhangs, masonry joints)
      if (abs(reliefY) > .001 || abs(reliefX) > .001) {
        shadeNormalW = normalize(shadeNormalW + vec3(0., clamp(reliefY, -.42, .42), 0.) + wallT * clamp(reliefX, -.34, .34));
      }
    }

    // Campus focus highlight (fades out once close-up detailed campus is active; restrained HDR avoids starburst glare)
    if (campus > 0.) {
      float campusFar = campus * clamp(1.0 - uCampusDetail, 0.0, 1.0);
      albedo = mix(albedo, vec3(.62, .66, .66), campusFar * .55);
      float roofline = smoothstep(H - 1.2, H - .2, vAux.z) * (role < .5 ? 1. : 0.);
      if (roofline > .25 && campusFar > .001) {
        albedo = vec3(.39, .86, .90);
        signedEmit = -(0.22 + 0.22 * uCity) * campusFar;
      }
    }

    // Attenuate distant building window emission so dense Kyoto skylines sparkle crisply without bloom fog,
    // while keeping sparser Tamba basin towns (Kameoka / Yagi / Sonobe) warmly visible through morning mist.
    if (signedEmit > .001) {
      float camDist = length(vWorld - cameraPosition);
      float inTamba = 1. - smoothstep(-13500., -10500., vWorld.x);
      signedEmit *= mix(1.0, mix(.56, 1.05, inTamba), smoothstep(420., 2600., camDist)) * (1. + .40 * inTamba);
    }

    sh *= cityHeightShadow(vec3(vWorld.x + n.x * 3.0, cityAglY, vWorld.z + n.z * 3.0), uSunDir);
    vec3 col = shadeVoxelSurface(albedo, vWorld, shadeNormalW, shadeNormalL, shadeUv, ao, signedEmit, sh, shadeFw, shadeFwv);
    if (dot(signNightEmit, signNightEmit) > 1e-6) {
      float signDist = length(vWorld - cameraPosition);
      float signTamba = 1. - smoothstep(-13500., -10500., vWorld.x);
      float signScale = mix(1.0, mix(.56, 1.05, signTamba), smoothstep(420., 2600., signDist)) * (1. + .40 * signTamba);
      float signShimmer = mix(1., cityLightShimmer(vWorld), smoothstep(900., 2400., signDist));
      float trSign = hazeTransmittance(vWorld) * mix(valleyMistTransmittance(vWorld), 1., .34);
      col += signNightEmit * (signScale * signShimmer * trSign);
    }
    if (glassSpecMask > .001) {
      vec3 vDeltaG = vWorld - cameraPosition;
      float vDistG = length(vDeltaG);
      vec3 viewW = vDeltaG / max(vDistG, 1e-4);
      // Subtle per-pane glass normal wobble (~0.8-1.6 deg) breaks flat mirror slabs into architectural curtain-wall panes
      vec3 nRefl = n;
      float wobbleFade = (1. - smoothstep(260., 960., vDistG)) * (1. - abs(n.y));
      float wSeed = paneWobbleSeed > .0001 ? paneWobbleSeed : (!isMachiya ? hash12(floor(vWall / vec2(2.6, 3.2)) + seed * 19.3) : 0.);
      if (wobbleFade > .01 && wSeed > .0001) {
        vec2 wtG = vec2(-n.z, n.x);
        float wtGLen = length(wtG);
        vec3 tanG = wtGLen > 1e-4 ? vec3(wtG.x, 0., wtG.y) / wtGLen : vec3(1., 0., 0.);
        float tiltU = (fract(wSeed * 17.3) - .5) * mix(.026, .048, curtain) * wobbleFade;
        float tiltV = (fract(wSeed * 31.7) - .5) * mix(.020, .036, curtain) * wobbleFade;
        nRefl = normalize(n + tanG * tiltU + vec3(0., tiltV, 0.));
      }
      float ndotv = clamp(dot(-viewW, nRefl), 0., 1.);
      float omv = 1. - ndotv;
      float omv2 = omv * omv;
      float omv5 = omv2 * omv2 * omv;
      float f0 = mix(.06, .18, curtain);
      float fres = f0 + (mix(.54, .92, curtain) - f0) * omv5;
      vec3 reflDir = reflect(viewW, nRefl);
      float reflElev = reflDir.y;
      vec3 rNorm = normalize(reflDir);
      vec3 skyDir = normalize(vec3(reflDir.x, clamp(reflElev + .025, .004, 1.), reflDir.z));
      vec3 skyRefl = reflectSkyAndClouds(skyDir, vWorld, mix(.22, .06, curtain));
      float dayKeep = 1. - uCity;
      // Procedural opposite-skyline silhouettes, warm sunset glass-to-glass bounce & night window glints below horizon
      if (reflElev < .18) {
        vec2 rxz = length(rNorm.xz) > 1e-4 ? rNorm.xz : vec2(1., 0.);
        float azRefl = atan(rxz.y, rxz.x);
        float cityCol1 = floor(azRefl * 18.0 + 3.1);
        float cityCol2 = floor(azRefl * 42.0 + 11.7);
        float skyLineH = -0.02 + 0.11 * hash12(vec2(cityCol1, 4.7)) * step(0.28, hash12(vec2(cityCol1, 9.2)))
                               + 0.06 * hash12(vec2(cityCol2, 2.3));
        float inOppTower = 1.0 - smoothstep(skyLineH - 0.02, skyLineH + 0.02, reflElev);
        vec2 sunXz = length(uSunDir.xz) > 1e-4 ? normalize(uSunDir.xz) : vec2(1., 0.);
        float oppSunSide = clamp(dot(normalize(rxz), sunXz) * 0.5 + 0.5, 0.0, 1.0);
        float goldenRefl = smoothstep(-0.06, 0.04, uSunDir.y) * (1.0 - smoothstep(0.16, 0.44, uSunDir.y));
        vec3 oppBase = mix(uZenith * 0.18 + vec3(0.018, 0.022, 0.030), uHorizon * 0.42 + uSunLight * (0.14 + 0.12 * goldenRefl), oppSunSide * 0.72 * dayKeep);
        float oppBand = smoothstep(0.35, 0.75, fract(reflElev * 52.0 + hash12(vec2(cityCol2, 7.1))));
        float oppWin = step(0.55, hash12(vec2(cityCol2, floor(reflElev * 52.0))));
        vec3 oppBounce = uSunLight * vec3(1.08, 0.84, 0.54) * oppBand * oppWin * oppSunSide * 0.16 * goldenRefl * dayKeep;
        vec3 oppNight = vec3(0.95, 0.62, 0.28) * oppBand * oppWin * 0.34 * uCity;
        float oppDepth = mix(0.66, 1.0, smoothstep(-0.40, -0.02, reflElev));
        vec3 oppCol = oppBase * (0.72 + 0.28 * oppBand) * oppDepth + oppBounce + oppNight;
        skyRefl = mix(skyRefl, oppCol, inOppTower * 0.88);
      }
      float sunDotRaw = clamp(dot(rNorm, uSunDir), 0., 1.);
      float sunDot = max(sunDotRaw, 1e-4);
      float sunCore = (sunDotRaw > 1e-4 ? pow(sunDot, 160.) : 0.) * (.45 + 1.25 * curtain);
      float sunSheen = (sunDotRaw > 1e-4 ? pow(sunDot, 28.) : 0.) * (.12 + .34 * curtain);
      vec3 sunGlint = dayKeep > .01 ? uSunLight * (sunCore + sunSheen) * sh * dayKeep : vec3(0.);
      float moonDot = clamp(dot(rNorm, uMoonDir), 0., 1.);
      float moonGlint = (uCity > .01 && moonDot > 1e-4)
                      ? pow(max(moonDot, 1e-4), 60.) * (.95 + 1.15 * curtain) * uCity
                      : 0.;
      float tr = hazeTransmittance(vWorld) * valleyMistTransmittance(vWorld);
      float reflGain = mix(.12, .24, dayKeep) * mix(.85, 2.35, curtain);
      col += (skyRefl * fres * reflGain + sunGlint + uMoonLight * moonGlint) * glassSpecMask * tr;
    }
    gl_FragColor = vec4(col, 1.);
  }
`;
}

/** Pure Early-Z opaque fragment shader (ZERO `discard;`) used on steady-state building chunks. */
export const VOXEL_BUILDING_STEADY_FS = makeVoxelBuildingFragmentShader(false);
/** Temporary LOD cross-fade / regional detail-box cutout fragment shader variant. */
export const VOXEL_BUILDING_FS = makeVoxelBuildingFragmentShader(true);

/** Pure Early-Z shadow depth fragment shader (ZERO `discard;`; campus exclusion runs in VS). */
export const VOXEL_DEPTH_FS = /* glsl */ `
  #include <packing>
  void main() {
    gl_FragColor = packDepthToRGBA(gl_FragCoord.z);
  }
`;

/* ---------- voxel detail material (for concrete balconies, pillars, roof clutter) ---------- */

const VOXEL_DETAIL_VS = /* glsl */ `
  attribute vec3 iCenter;
  attribute vec3 iSize;
  attribute float iRot;
  attribute vec4 iMeta;   // parent kind, parent seed, part, parent height
  attribute float iBase;  // parent ground
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec2 vFace;
  varying float vAbove;
  flat varying vec4 vInfo;

  void main() {
    vec3 lp = position * iSize;
    float c = cos(iRot), s = sin(iRot);
    mat2 R = mat2(c, s, -s, c);
    vec2 wxz = R * lp.xz;
    vec2 wn = R * normal.xz;
    vec3 world = iCenter + vec3(wxz.x, lp.y, wxz.y);
    vec4 wp = modelMatrix * vec4(world, 1.);
    vWorld = wp.xyz;
    vNormalL = normal;
    vNormalW = normalize(vec3(wn.x, normal.y, wn.y));
    vFace = abs(normal.y) > .5 ? lp.xz : abs(normal.x) > .5 ? vec2(lp.z, world.y) : vec2(lp.x, world.y);
    vAbove = world.y - iBase;
    vInfo = iMeta;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const VOXEL_DETAIL_FS = /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${BUILT_GLSL}
  ${CITY_HEIGHT_GLSL}
  ${VOXEL_SHADE_GLSL}

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  ${WALL_GLSL}
  varying vec2 vFace;
  varying float vAbove;
  flat varying vec4 vInfo;

  void main() {
    vec3 n = normalize(vNormalW);
    vec3 nLoc = normalize(vNormalL);
    vec2 voxelUv = vFace / ${VOXEL_FACADE_STEP.toFixed(2)};
    vec2 fwv = fwidth(voxelUv);
    float fw = max(fwv.x, fwv.y);
    float sh = sunShadow(vWorld, n);

    float seed = vInfo.y;
    float part = floor(vInfo.z + .5);
    vec3 wall = wallColor(mod(floor(vInfo.x + .5), 256.), seed, vInfo.w);

    vec3 albedo = wall;
    float signedEmit = 0.;
    float ao = nLoc.y < -.5 ? .58 : 1.;

    if (part > 4.5 && part < 5.5) {
      // Rooftop aviation beacon block (blinking red at night)
      albedo = ${glVec3(VOXEL_PALETTE.navRed)};
      signedEmit = (.35 + 2.2 * step(.55, fract(uTime * .5 + seed * 3.)));
    } else if (part > 1.5 && part < 2.5) {
      // Outdoor AC unit (室外機): crisp off-white casing with subtle dark louver/fan face up close
      albedo = mix(${glVec3(VOXEL_PALETTE.carWhite)}, ${glVec3(VOXEL_PALETTE.concreteLight)}, .28);
      float louverFade = 1. - smoothstep(.18, .42, fw);
      if (abs(nLoc.z) > .5 && louverFade > .01) {
        vec2 lf = fract(voxelUv);
        float fanHole = smoothstep(.16, .26, lf.x) * (1. - smoothstep(.74, .84, lf.x))
                      * smoothstep(.20, .30, lf.y) * (1. - smoothstep(.72, .82, lf.y));
        albedo = mix(albedo, ${glVec3(VOXEL_PALETTE.concreteDark)}, fanHole * .58 * louverFade);
      }
    } else if (part > 2.5 && part < 3.5) {
      // Elevated FRP rooftop water tank (高架水槽)
      albedo = ${glVec3(VOXEL_PALETTE.vendingWhite)};
    } else if (part > 7.5) {
      // Galvanized steel refrigerant piping duct (配管ダクト)
      albedo = ${glVec3(VOXEL_PALETTE.concreteLight)};
    } else if (part > 6.5) {
      // Electrical substation cubicle cabinet (キュービクル)
      albedo = ${glVec3(VOXEL_PALETTE.concreteMid)};
    } else if (part > .5 && part < 1.5) {
      // Balcony parapet
      albedo = mix(wall, ${glVec3(VOXEL_PALETTE.plaster)}, .45);
    }

    float alley = smoothstep(.15, .65, builtAt(vWorld.xz, 30.)) * (1. - smoothstep(1., 11., vAbove));
    ao *= 1. - .34 * alley;
    float cityAglY = max(vAbove, 0.);
    ao *= cityHeightAO(vec3(vWorld.x, cityAglY, vWorld.z));
    sh *= cityHeightShadow(vec3(vWorld.x + n.x * 3.0, cityAglY, vWorld.z + n.z * 3.0), uSunDir);

    // Attenuate distant building window emission so dense Kyoto skylines sparkle crisply without bloom fog,
    // while keeping sparser Tamba basin towns (Kameoka / Yagi / Sonobe) warmly visible through morning mist.
    if (signedEmit > .001) {
      float camDist = length(vWorld - cameraPosition);
      float inTamba = 1. - smoothstep(-13500., -10500., vWorld.x);
      signedEmit *= mix(1.0, mix(.56, 1.05, inTamba), smoothstep(420., 2600., camDist)) * (1. + .40 * inTamba);
    }

    vec3 col = shadeVoxelSurface(albedo, vWorld, n, nLoc, voxelUv, ao, signedEmit, sh, fw, fwv);
    gl_FragColor = vec4(col, 1.);
  }
`;

function createVoxelDetailMaterial(env: Env, voxelLights: VoxelLightRig): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      uVoxelToneAmp: { value: 0.04 },
      uVoxelHueAmp: { value: 0.015 },
      uVoxelSeamStrength: { value: 0.72 },
      uVoxelSnowEnable: { value: 1 },
      uVoxelStripeFade: { value: 0 },
    },
    vertexShader: VOXEL_DETAIL_VS,
    fragmentShader: VOXEL_DETAIL_FS,
  });
  mat.customProgramCacheKey = () => 'voxel-building-detail-color';
  return mat;
}

/* ---------- aviation beacons (matches buildings.ts) ---------- */

function createVoxelBeaconMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      attribute vec2 aBeacon;
      varying float vPower;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 mv = viewMatrix * wp;
        float dist = max(35., -mv.z);
        float night = smoothstep(.18, .68, uCity);
        bool isMedium = aBeacon.y > .5;
        float pulse = isMedium
          ? (.12 + .88 * pow(.5 + .5 * sin(uTime * 3.1 + aBeacon.x * 6.28318), 3.0))
          : (.86 + .14 * sin(uTime * 1.4 + aBeacon.x * 12.566));
        float farFade = isMedium ? (1. - smoothstep(3800., 11500., dist)) : (1. - smoothstep(1800., 5200., dist));
        vPower = night * pulse * farFade * (isMedium ? .68 : .42);
        float basePx = isMedium ? 680. : 420.;
        gl_PointSize = isMedium ? clamp(basePx / dist + 1.2, 1.5, 4.6) : clamp(basePx / dist + 1.0, 1.3, 3.4);
        gl_Position = vPower > .015 ? projectionMatrix * mv : vec4(2., 2., 2., 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vPower;
      void main() {
        vec2 d = gl_PointCoord - .5;
        float r2 = dot(d, d);
        if (r2 > .25) discard;
        float core = exp(-r2 * 34.);
        float halo = exp(-r2 * 9.0) * .18;
        vec3 red = mix(vec3(1.0, .07, .03), vec3(1.0, .34, .18), core * .55);
        gl_FragColor = vec4(red * (core * 1.15 + halo) * vPower, 1.);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'voxel-aviation-beacons';
  return mat;
}

function makeAviationBeaconPoints(
  positions: Float32Array,
  meta: Float32Array,
  material: THREE.ShaderMaterial,
): THREE.Points | null {
  if (!positions.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aBeacon', new THREE.BufferAttribute(meta, 2));
  geo.computeBoundingSphere();
  const pts = new THREE.Points(geo, material);
  pts.name = 'voxel-aviation-beacons';
  return pts;
}

/* ---------- instanced & extruded mesh builders ---------- */

function* instancedSteps(
  shape: THREE.InstancedBufferGeometry,
  list: PlacedHouse[],
  pitched: boolean,
  releaseBuffers = true,
) {
  const n = list.length;
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(shape.index);
  for (const name of ['position', 'normal', 'aRole', 'aLevel', 'aPart', 'aStep']) {
    const attr = shape.getAttribute(name);
    if (attr) geo.setAttribute(name, attr);
  }
  const pos = new Float32Array(n * 3);
  const size = new Float32Array(n * 3);
  const rot = new Float32Array(n);
  const meta = new Float32Array(n * 4);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxY = -Infinity, minY = Infinity;
  for (let i = 0; i < n; i++) {
    if (i && (i & 255) === 0) yield;
    const { b, y, seed, roofSource } = list[i];
    const r = pitched ? voxelRoofFor(roofSource ?? b) : { type: 0, rh: 0 };
    const { lift, inset } = separation(seed);
    const o3 = i * 3, o4 = i * 4;
    pos[o3] = b.x;
    pos[o3 + 1] = y;
    pos[o3 + 2] = b.z;
    size[o3] = Math.max(1, b.w - 2 * inset);
    size[o3 + 1] = b.h + lift;
    size[o3 + 2] = Math.max(1, b.d - 2 * inset);
    // Option B: quantize street angle to 0.5 degrees
    rot[i] = quantizeBuildingAngle(b.angle);
    const campus = inCampus(b.x, b.z) ? 256 + (isDetailedCampus(b.kind, b.h, b.x, b.z) ? 512 : 0) : 0;
    meta[o4] = b.kind + campus;
    meta[o4 + 1] = seed;
    meta[o4 + 2] = r.type;
    meta[o4 + 3] = r.rh;
    if (b.x < minX) minX = b.x;
    if (b.x > maxX) maxX = b.x;
    if (b.z < minZ) minZ = b.z;
    if (b.z > maxZ) maxZ = b.z;
    const bottom = y - FOOTING;
    const top = y + b.h + r.rh + 3.0;
    if (bottom < minY) minY = bottom;
    if (top > maxY) maxY = top;
  }
  geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(pos, 3));
  geo.setAttribute('iSize', new THREE.InstancedBufferAttribute(size, 3));
  geo.setAttribute('iRot', new THREE.InstancedBufferAttribute(rot, 1));
  geo.setAttribute('iMeta', new THREE.InstancedBufferAttribute(meta, 4));
  geo.instanceCount = n;
  const box = new THREE.Box3(
    new THREE.Vector3(minX - 40, minY, minZ - 40),
    new THREE.Vector3(maxX + 40, maxY, maxZ + 40),
  );
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  if (releaseBuffers) {
    releaseAttributeOnUpload(geo.getAttribute('iPos') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iSize') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iRot') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iMeta') as THREE.BufferAttribute);
  }
  return geo;
}

function instanceShape(shape: THREE.InstancedBufferGeometry, source: THREE.InstancedBufferGeometry) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(shape.index);
  for (const name of ['position', 'normal', 'aRole', 'aLevel', 'aPart', 'aStep']) {
    const attr = shape.getAttribute(name);
    if (attr) geometry.setAttribute(name, attr);
  }
  for (const name of ['iPos', 'iSize', 'iRot', 'iMeta']) {
    geometry.setAttribute(name, source.getAttribute(name));
  }
  geometry.instanceCount = source.instanceCount;
  geometry.boundingBox = source.boundingBox;
  geometry.boundingSphere = source.boundingSphere;
  return geometry;
}

/**
 * Swap a building chunk mesh onto its temporary fade ShaderMaterial and bind per-draw `uLodCut`
 * callbacks ONLY for the 0.28 s LOD transition. Steady-state meshes have zero JS render callbacks.
 */
function enterLodFade(mesh: THREE.Mesh, fadeValue: number) {
  const fadeMat = mesh.userData.fadeMaterial as THREE.ShaderMaterial | undefined;
  mesh.userData.lodFade = fadeValue;
  if (!fadeMat) return;
  if (mesh.material !== fadeMat) {
    mesh.material = fadeMat;
    mesh.onBeforeRender = (_r, _s, _c, _g, activeMat) => {
      if (activeMat !== fadeMat) return;
      const fade = (mesh.userData.lodFade as number | undefined) ?? 1;
      const cut = fade >= 0.999 ? 0 : fade >= 0 ? 1 - fade : fade;
      const u = fadeMat.uniforms.uLodCut;
      if (u && u.value !== cut) {
        u.value = cut;
        fadeMat.uniformsNeedUpdate = true;
      }
    };
    mesh.onAfterRender = (_r, _s, _c, _g, activeMat) => {
      if (activeMat !== fadeMat) return;
      const u = fadeMat.uniforms.uLodCut;
      if (u && u.value !== 0) {
        u.value = 0;
        fadeMat.uniformsNeedUpdate = true;
      }
    };
  }
}

/** Restore a chunk mesh back onto its Early-Z steady opaque material and detach JS render callbacks. */
function exitLodFade(mesh: THREE.Mesh) {
  const steadyMat = mesh.userData.steadyMaterial as THREE.ShaderMaterial | undefined;
  mesh.userData.lodFade = 1;
  if (steadyMat && mesh.material !== steadyMat) mesh.material = steadyMat;
  delete (mesh as { onBeforeRender?: unknown }).onBeforeRender;
  delete (mesh as { onAfterRender?: unknown }).onAfterRender;
}

function* splitPolysForFarLodSteps(
  polys: readonly { p: PolyBuilding; y: number; seed: number }[],
): Generator<void, { compactBoxes: PlacedHouse[]; complexPolys: { p: PolyBuilding; y: number; seed: number }[] }> {
  const compactBoxes: PlacedHouse[] = [];
  const complexPolys: { p: PolyBuilding; y: number; seed: number }[] = [];
  for (let i = 0; i < polys.length; i++) {
    if (i && (i & 127) === 0) yield;
    const entry = polys[i];
    const cls = classifyPolyForFarLod(entry.p.ring);
    if (cls.compact) {
      compactBoxes.push({
        b: {
          x: cls.cx,
          z: cls.cz,
          w: cls.w,
          d: cls.d,
          angle: cls.angle,
          h: entry.p.h,
          ground: entry.p.ground,
          kind: entry.p.kind,
          roof: { type: 0, rh: 0 },
        },
        y: entry.y,
        seed: entry.seed,
      });
    } else {
      const simplified = simplifyFootprintRing(entry.p.ring, 2.4);
      complexPolys.push({
        p: simplified === entry.p.ring ? entry.p : { ...entry.p, ring: simplified },
        y: entry.y,
        seed: entry.seed,
      });
    }
  }
  return { compactBoxes, complexPolys };
}

/**
 * Cooperative time-sliced equivalent of `mergeFarBlockHouses` (exact same clustering thresholds)
 * using numeric cell keys and yielding every 256 houses so large city chunks never stall > 8 ms.
 */
function* mergeFarBlockHousesSteps(
  houses: readonly PlacedHouse[],
  protectedBuilding: (house: BoxBuilding) => boolean,
): Generator<void, PlacedHouse[]> {
  const result: PlacedHouse[] = [];
  const cells = new Map<number, number[]>();
  for (let hi = 0; hi < houses.length; hi++) {
    if (hi && (hi & 255) === 0) yield;
    const house = houses[hi];
    const b = house.b;
    if (
      b.h > 14 ||
      b.w > 28 ||
      b.d > 18 ||
      b.w * b.d > 260 ||
      (b.kind >> 2) > 2 ||
      protectedBuilding(b)
    ) {
      result.push(house);
      continue;
    }
    const cx = Math.floor(b.x / 32);
    const cz = Math.floor(b.z / 32);
    let joined = false;
    outer: for (let dz = -1; dz <= 1; dz++) {
      const zKey = cz + dz + 32768;
      for (let dx = -1; dx <= 1; dx++) {
        const row = cells.get((cx + dx + 32768) * 65536 + zKey);
        if (!row) continue;
        for (let i = 0; i < row.length; i++) {
          const idx = row[i];
          const a = result[idx];
          const first = a.b;
          if (
            (first.kind & 3) !== (b.kind & 3) ||
            Math.abs(a.y - house.y) > 2.5 ||
            Math.abs(first.h - b.h) > 3.2
          ) {
            continue;
          }
          const diff = b.angle - first.angle;
          const par = Math.abs(Math.cos(diff));
          const sk = Math.abs(Math.sin(diff));
          if (par < 0.94 && sk < 0.94) continue;
          const cos = Math.cos(first.angle);
          const sin = Math.sin(first.angle);
          const rx = b.x - first.x;
          const rz = b.z - first.z;
          const along = rx * cos + rz * sin;
          const across = rz * cos - rx * sin;
          const hw = (b.w * par + b.d * sk) * 0.5;
          const hd = (b.d * par + b.w * sk) * 0.5;
          if (Math.abs(along) > first.w * 0.5 + hw + 2.6 || Math.abs(across) > first.d * 0.5 + hd + 2.6) {
            continue;
          }
          const left = Math.min(-first.w * 0.5, along - hw);
          const right = Math.max(first.w * 0.5, along + hw);
          const back = Math.min(-first.d * 0.5, across - hd);
          const front = Math.max(first.d * 0.5, across + hd);
          const nw = right - left;
          const nd = front - back;
          const area = first.w * first.d + b.w * b.d;
          if (nw > 48 || nd > 26 || nw * nd * 0.72 > area) continue;
          const ox = (left + right) * 0.5;
          const oz = (back + front) * 0.5;
          const wt = (b.w * b.d) / area;
          const swapped = nd > nw;
          result[idx] = {
            b: {
              ...first,
              x: first.x + ox * cos - oz * sin,
              z: first.z + ox * sin + oz * cos,
              w: swapped ? nd : nw,
              d: swapped ? nw : nd,
              angle: swapped ? first.angle + Math.PI * 0.5 : first.angle,
              h: first.h + (b.h - first.h) * wt,
            },
            y: a.y + (house.y - a.y) * wt,
            seed: a.seed,
            roofSource: a.roofSource ?? first,
          };
          if (Math.max(nw, nd) > 40) row.splice(i, 1);
          joined = true;
          break outer;
        }
      }
    }
    if (!joined) {
      const idx = result.push(house) - 1;
      const key = (cx + 32768) * 65536 + (cz + 32768);
      let row = cells.get(key);
      if (!row) cells.set(key, (row = []));
      row.push(idx);
    }
  }
  return result;
}

function* extrudedSteps(
  list: { p: PolyBuilding; y: number; seed: number }[],
  keepForPanorama = false,
) {
  return extrudedFromPacked(yield* packExtrudedSteps(list), keepForPanorama);
}

/* ---------- shared city materials, controller & worker hydration ---------- */

interface ChunkLod {
  x: number;
  y: number;
  z: number;
  flatMesh: THREE.Mesh | null;
  polyMesh: THREE.Mesh | null;
  pitchedMesh: THREE.Mesh | null;        // 2-step orthogonal far pitched LOD (Layer 0)
  steppedMesh: THREE.Mesh | null;        // 5-step orthogonal near/mid pitched LOD (Layer 0)
  farBoxMesh: THREE.Mesh | null;         // 6-tri orthogonal far box (Layer 0)
  farBoxCount: number;                   // full instanceCount of farBoxMesh (sorted tallest-first)
  farPolyMesh: THREE.Mesh | null;        // simplified far complex polys (Layer 0)
  flatShadowMesh: THREE.Mesh | null;     // 10-tri shadow proxy (Layer 1 only)
  polyShadowMesh: THREE.Mesh | null;     // extruded poly shadow proxy (Layer 1 only)
  pitchedShadowMesh: THREE.Mesh | null;  // 14-tri pitched prism shadow proxy (Layer 1 only)
  farBoxShadowMesh: THREE.Mesh | null;   // 6-tri merged far shadow proxy (Layer 1 only)
  farPolyShadowMesh: THREE.Mesh | null;  // simplified far complex poly shadow proxy (Layer 1 only)
  roofState: RoofLod;
  isFar: boolean;
  fadeT: number;
  fadeOut: THREE.Mesh[];
  fadeIn: THREE.Mesh[];
  reflSavedMask: number;
  reflSavedFarBoxMat: THREE.Material | null;
  reflSavedFarPolyMat: THREE.Material | null;
}

interface OverviewBlock {
  proxy: THREE.Group;
  originals: THREE.Mesh[];
  distance: number;
}

interface DetailTileBase {
  x: number;
  y: number;
  z: number;
  parent: THREE.Group;
  done: boolean;
  near: THREE.Mesh | null;
  mid: THREE.Mesh | null;
  lastUsed: number;
  reflSavedNearVis: boolean;
  reflSavedMidVis: boolean;
}

function appendNonRedundantFlatDetails(src: DetailList, dst: DetailList): void {
  for (let i = 0; i < src.count; i++) {
    const o3 = i * 3;
    const o4 = i * 4;
    const kind = src.meta[o4];
    const seed = src.meta[o4 + 1];
    const part = src.meta[o4 + 2];
    const h = src.meta[o4 + 3];
    const base = src.base[i];
    const sx = src.size[o3];
    const sy = src.size[o3 + 1];
    const sz = src.size[o3 + 2];
    // Skip thin perimeter parapet strips already rendered in createVoxelFlatShape's roof deck shader,
    // and skip duplicate PART.housing where createVoxelFlatShape already places a built-in penthouse (h >= 9 m).
    if (part === PART.structure && Math.min(sx, sz) < 0.35) continue;
    if (part === PART.housing && h >= 9.0 && ((seed * 17.3) % 1) >= 0.28) continue;

    // Lift rooftop equipment cleanly onto the watertight parapet deck (y = base + h + parapetH)
    // so outdoor AC unit rows, refrigerant ducts, water tanks, and cabinets sit proud on the roof instead of buried.
    let cy = src.center[o3 + 1];
    const isRooftopPart =
      part === PART.unit ||
      part === PART.duct ||
      part === PART.tank ||
      part === PART.cabinet ||
      part === PART.housing ||
      part === PART.beacon ||
      (part === PART.structure && cy >= base + h - 0.1);
    if (isRooftopPart && h >= 4.8) {
      const use = kind >> 2;
      const parapetH = use === USAGE.house ? 0.35 : 0.5;
      cy += parapetH;
    }

    dst.push(
      src.center[o3], cy, src.center[o3 + 2],
      sx, sy, sz,
      src.rot[i],
      kind, seed, part, h,
      base,
    );
  }
}

function createVoxelCityResources(
  env: Env,
  voxelLights: VoxelLightRig,
  emitBeacons: boolean,
  hasOverview: boolean,
) {
  const detailMat = createVoxelDetailMaterial(env, voxelLights);

  // Pure Early-Z opaque materials (ZERO discard;) used on 100% of steady-state Kyoto chunks
  const flatMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  flatMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const stepNearMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: NEAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  stepNearMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const stepFarMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  stepFarMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const farBoxMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  farBoxMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const polyMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  polyMat.customProgramCacheKey = () => 'voxel-building-poly-color';

  // Temporary Bayer-dither fade materials (swapped onto chunks ONLY during the 0.28 s LOD transition)
  const flatFadeMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  flatFadeMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const stepNearFadeMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: NEAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  stepNearFadeMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const stepFarFadeMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  stepFarFadeMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const farBoxFadeMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  farBoxFadeMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const polyFadeMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  polyFadeMat.customProgramCacheKey = () => 'voxel-building-poly-fade';

  const flatShadowDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  flatShadowDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

  const pitchedShadowDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { shadowPrism: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  pitchedShadowDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

  const farBoxDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, blockOverviewShadow: true, farBox: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  farBoxDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

  const polyDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  polyDepth.customProgramCacheKey = () => 'voxel-building-poly-depth';

  const beaconMat = emitBeacons ? createVoxelBeaconMaterial(env) : null;

  // Strictly orthogonal visual unit geometries + lightweight Layer-1 shadow-proxy shapes
  const flatShape = createVoxelFlatShape();
  const nearSteppedShape = createVoxelPitchedShape(NEAR_ROOF_STEPS);
  const farSteppedShape = createVoxelPitchedShape(FAR_ROOF_STEPS);
  const farBoxShape = createVoxelFarBoxShape();
  const flatShadowShape = createVoxelFlatShadowShape();
  const pitchedShadowShape = createVoxelPitchedShadowShape();

  const proxyFlatMat = hasOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_STEADY_FS,
      })
    : null;
  if (proxyFlatMat) proxyFlatMat.customProgramCacheKey = () => 'voxel-building-inst-color';
  const proxyStepMat = hasOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_STEADY_FS,
      })
    : null;
  if (proxyStepMat) proxyStepMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const steadyMaterials: THREE.Material[] = [
    flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat,
  ];
  const deferredMaterials: THREE.Material[] = [
    detailMat,
    flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
    ...(beaconMat ? [beaconMat] : []),
  ];
  const publicMaterials: THREE.Material[] = [
    flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat, detailMat,
    flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
  ];

  const disposeResources = (group: THREE.Group, overview: THREE.Group | null) => {
    const disposedGeos = new Set<THREE.BufferGeometry>();
    const disposeGeo = (geo: THREE.BufferGeometry) => {
      if (disposedGeos.has(geo)) return;
      disposedGeos.add(geo);
      geo.dispose();
    };
    group.traverse(object => {
      if (object instanceof THREE.Mesh || object instanceof THREE.Points) disposeGeo(object.geometry);
    });
    overview?.traverse(object => {
      if (object instanceof THREE.Mesh) disposeGeo(object.geometry);
    });
    for (const material of [
      flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat, detailMat,
      flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
      flatShadowDepth, pitchedShadowDepth, farBoxDepth, polyDepth,
      proxyFlatMat, proxyStepMat, beaconMat,
    ]) {
      material?.dispose();
    }
    flatShape.dispose();
    nearSteppedShape.dispose();
    farSteppedShape.dispose();
    farBoxShape.dispose();
    flatShadowShape.dispose();
    pitchedShadowShape.dispose();
  };

  return {
    detailMat,
    flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat,
    flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
    flatShadowDepth, pitchedShadowDepth, farBoxDepth, polyDepth,
    beaconMat, proxyFlatMat, proxyStepMat,
    flatShape, nearSteppedShape, farSteppedShape, farBoxShape,
    flatShadowShape, pitchedShadowShape,
    publicMaterials,
    steadyMaterials,
    deferredMaterials,
    disposeResources,
  };
}

function createVoxelCityController<T extends DetailTileBase>(params: {
  group: THREE.Group;
  overview: THREE.Group | null;
  fallback: THREE.Group;
  hasReplaceable: boolean;
  hf: Pick<Heightfield, 'height'>;
  quality: number;
  resources: ReturnType<typeof createVoxelCityResources>;
  chunkLods: ChunkLod[];
  blocks: OverviewBlock[];
  tileList: T[];
  modelDetails: (tile: T) => void;
  maxBuiltDetailTiles: number;
  detailEvictDistance: number;
  canRebuildDetailTiles: () => boolean;
  deferFadeUntilEnabled?: boolean;
  onDispose?: () => void;
}) {
  const {
    group,
    overview,
    fallback,
    hasReplaceable,
    hf,
    quality,
    resources,
    chunkLods,
    blocks,
    tileList,
    modelDetails,
    maxBuiltDetailTiles,
    detailEvictDistance,
    canRebuildDetailTiles,
    deferFadeUntilEnabled = false,
    onDispose,
  } = params;

  let fadeMaterialsEnabled = !deferFadeUntilEnabled;

  let lastPanoramaScale = 0;
  // Quantized integer LOD/tile keys (8 m cells) eliminate per-frame string churn and jitter rescans.
  let lastLodCellX = NaN, lastLodCellY = NaN, lastLodCellZ = NaN;
  let lastLodTier = -1, lastLodFocal = -1, lastLodAllowFar = -1;
  let lastTileCellX = NaN, lastTileCellY = NaN, lastTileCellZ = NaN;
  let lastTileTier = -1, lastTileFocal = -1;
  let lastGroupVis = false, lastFallbackVis = false;
  let hasPendingTile = maxBuiltDetailTiles > 0 && tileList.length > 0;
  let activeFades = 0;
  let reflectionMode = false;
  let disposed = false;
  let useTick = 0;
  let lastEyeX = 0, lastEyeY = 0, lastEyeZ = 0;
  const builtTiles: T[] = [];

  const disposeDetailMesh = (mesh: THREE.Mesh, parent: THREE.Group) => {
    parent.remove(mesh);
    const geo = mesh.geometry;
    // Detach shared unit-cube attributes from building-details.ts before disposing per-tile instance buffers.
    geo.setIndex(null);
    geo.deleteAttribute('position');
    geo.deleteAttribute('normal');
    geo.dispose();
  };

  const evictDistantDetailTiles = (ex: number, ey: number, ez: number) => {
    if (builtTiles.length <= maxBuiltDetailTiles) return;
    const evictDistSq = detailEvictDistance * detailEvictDistance;
    while (builtTiles.length > maxBuiltDetailTiles) {
      let victimIdx = -1;
      let victimLastUsed = Infinity;
      let victimDistSq = -1;
      for (let i = 0; i < builtTiles.length; i++) {
        const t = builtTiles[i];
        const dx = t.x - ex, dy = t.y - ey, dz = t.z - ez;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq <= evictDistSq) continue;
        if (
          t.lastUsed < victimLastUsed ||
          (t.lastUsed === victimLastUsed && distSq > victimDistSq)
        ) {
          victimIdx = i;
          victimLastUsed = t.lastUsed;
          victimDistSq = distSq;
        }
      }
      if (victimIdx < 0) break;
      const [victim] = builtTiles.splice(victimIdx, 1);
      if (victim.near) {
        disposeDetailMesh(victim.near, victim.parent);
        victim.near = null;
      }
      if (victim.mid) {
        disposeDetailMesh(victim.mid, victim.parent);
        victim.mid = null;
      }
      victim.reflSavedNearVis = false;
      victim.reflSavedMidVis = false;
      if (canRebuildDetailTiles()) {
        victim.done = false;
        hasPendingTile = true;
      }
    }
  };

  const activeMeshesOf = (l: ChunkLod, isFar: boolean, roof: RoofLod): THREE.Mesh[] => {
    const out: THREE.Mesh[] = [];
    if (isFar) {
      if (l.farBoxMesh) out.push(l.farBoxMesh);
      if (l.farPolyMesh) out.push(l.farPolyMesh);
    } else {
      if (l.flatMesh) out.push(l.flatMesh);
      if (l.polyMesh) out.push(l.polyMesh);
      if (l.pitchedMesh && l.steppedMesh) out.push(roof === 'stepped' ? l.steppedMesh : l.pitchedMesh);
    }
    return out;
  };

  const syncShadowVisibility = (l: ChunkLod, drawPoly: boolean) => {
    const nearVis = !l.isFar;
    if (l.flatShadowMesh) l.flatShadowMesh.visible = nearVis;
    if (l.polyShadowMesh) l.polyShadowMesh.visible = nearVis && drawPoly;
    if (l.pitchedShadowMesh) l.pitchedShadowMesh.visible = nearVis;
    if (l.farBoxShadowMesh) l.farBoxShadowMesh.visible = l.isFar;
    if (l.farPolyShadowMesh) l.farPolyShadowMesh.visible = l.isFar && drawPoly;
  };

  const finishFade = (l: ChunkLod) => {
    for (let j = 0; j < l.fadeOut.length; j++) {
      l.fadeOut[j].visible = false;
      exitLodFade(l.fadeOut[j]);
    }
    for (let j = 0; j < l.fadeIn.length; j++) {
      l.fadeIn[j].visible = true;
      exitLodFade(l.fadeIn[j]);
    }
    l.fadeOut.length = 0;
    l.fadeIn.length = 0;
    l.fadeT = 1;
  };

  const setReflectionMode = (active: boolean) => {
    if (active === reflectionMode) return;
    reflectionMode = active;
    if (active) {
      for (let i = 0; i < chunkLods.length; i++) {
        const l = chunkLods[i];
        if (!l.farBoxMesh && !l.farPolyMesh) continue;
        let mask = 0;
        if (l.flatMesh) {
          if (l.flatMesh.visible) mask |= 1;
          l.flatMesh.visible = false;
        }
        if (l.polyMesh) {
          if (l.polyMesh.visible) mask |= 2;
          l.polyMesh.visible = false;
        }
        if (l.pitchedMesh) {
          if (l.pitchedMesh.visible) mask |= 4;
          l.pitchedMesh.visible = false;
        }
        if (l.steppedMesh) {
          if (l.steppedMesh.visible) mask |= 8;
          l.steppedMesh.visible = false;
        }
        if (l.farBoxMesh) {
          if (l.farBoxMesh.visible) mask |= 16;
          l.farBoxMesh.visible = true;
          const steadyMat = l.farBoxMesh.userData.steadyMaterial as THREE.Material | undefined;
          if (steadyMat && l.farBoxMesh.material !== steadyMat) {
            l.reflSavedFarBoxMat = l.farBoxMesh.material as THREE.Material;
            l.farBoxMesh.material = steadyMat;
          }
        }
        if (l.farPolyMesh) {
          if (l.farPolyMesh.visible) mask |= 32;
          l.farPolyMesh.visible = true;
          const steadyMat = l.farPolyMesh.userData.steadyMaterial as THREE.Material | undefined;
          if (steadyMat && l.farPolyMesh.material !== steadyMat) {
            l.reflSavedFarPolyMat = l.farPolyMesh.material as THREE.Material;
            l.farPolyMesh.material = steadyMat;
          }
        }
        l.reflSavedMask = mask;
      }
      for (let i = 0; i < tileList.length; i++) {
        const t = tileList[i];
        t.reflSavedNearVis = Boolean(t.near?.visible);
        t.reflSavedMidVis = Boolean(t.mid?.visible);
        if (t.near) t.near.visible = false;
        if (t.mid) t.mid.visible = false;
      }
    } else {
      for (let i = 0; i < chunkLods.length; i++) {
        const l = chunkLods[i];
        if (!l.farBoxMesh && !l.farPolyMesh) continue;
        const mask = l.reflSavedMask;
        if (l.flatMesh) l.flatMesh.visible = (mask & 1) !== 0;
        if (l.polyMesh) l.polyMesh.visible = (mask & 2) !== 0;
        if (l.pitchedMesh) l.pitchedMesh.visible = (mask & 4) !== 0;
        if (l.steppedMesh) l.steppedMesh.visible = (mask & 8) !== 0;
        if (l.farBoxMesh) {
          l.farBoxMesh.visible = (mask & 16) !== 0;
          if (l.reflSavedFarBoxMat) {
            l.farBoxMesh.material = l.reflSavedFarBoxMat;
            l.reflSavedFarBoxMat = null;
          }
        }
        if (l.farPolyMesh) {
          l.farPolyMesh.visible = (mask & 32) !== 0;
          if (l.reflSavedFarPolyMat) {
            l.farPolyMesh.material = l.reflSavedFarPolyMat;
            l.reflSavedFarPolyMat = null;
          }
        }
      }
      for (let i = 0; i < tileList.length; i++) {
        const t = tileList[i];
        if (t.near) t.near.visible = t.reflSavedNearVis;
        if (t.mid) t.mid.visible = t.reflSavedMidVis;
      }
    }
  };

  return {
    group,
    overview,
    fallback,
    materials: resources.publicMaterials,
    setAerialTint: aerialTintSetter([...resources.publicMaterials, resources.proxyFlatMat, resources.proxyStepMat]),
    setAerialCityTint: aerialCityTintSetter([...resources.publicMaterials, resources.proxyFlatMat, resources.proxyStepMat]),
    steadyMaterials: resources.steadyMaterials,
    deferredMaterials: resources.deferredMaterials,
    enableFadeMaterials() {
      fadeMaterialsEnabled = true;
    },
    setReflectionMode,
    dispose() {
      disposed = true;
      for (let i = 0; i < builtTiles.length; i++) {
        const t = builtTiles[i];
        if (t.near) {
          disposeDetailMesh(t.near, t.parent);
          t.near = null;
        }
        if (t.mid) {
          disposeDetailMesh(t.mid, t.parent);
          t.mid = null;
        }
      }
      builtTiles.length = 0;
      tileList.length = 0;
      onDispose?.();
      resources.disposeResources(group, overview);
    },
    updateLod(
      eye: { x: number; y: number; z: number },
      panoramaFocalPixels = 0,
      scheduleDetail?: (distance: number, build: () => void) => void,
      options?: VoxelCityLodOptions,
    ) {
      const wasReflecting = reflectionMode;
      if (wasReflecting) setReflectionMode(false);
      try {
        let changed = false;
        lastEyeX = eye.x;
        lastEyeY = eye.y;
        lastEyeZ = eye.z;
        const tier: QualityTier = options?.tier ?? 4;
        const budget = buildingLodBudgetForTier(tier);
        const focalPixels = options?.focalPixels ?? (panoramaFocalPixels > 0 ? panoramaFocalPixels : DEFAULT_FOCAL_PIXELS);
        const groundY = options?.groundY ?? hf.height(eye.x, eye.z);
        const altitudeAgl = Math.max(0, eye.y - groundY);
        const dt = options?.dt ?? 0;
        const allowFar = panoramaFocalPixels <= 0 || blocks.length === 0;

        if (panoramaFocalPixels !== lastPanoramaScale) {
          lastPanoramaScale = panoramaFocalPixels;
          for (let i = 0; i < blocks.length; i++) {
            const block = blocks[i];
            const use = panoramaFocalPixels > 0 && block.distance > 1.5 * panoramaFocalPixels;
            if (use === block.proxy.visible) continue;
            block.proxy.visible = use;
            for (let j = 0; j < block.originals.length; j++) {
              const mesh = block.originals[j];
              if (use) mesh.layers.disable(0);
              else mesh.layers.enable(0);
            }
          }
        }

        if (activeFades > 0) {
          activeFades = 0;
          // Finish a pending high-tier fade immediately on downgrade so the
          // 152-triangle roof cannot linger alongside the compact representation.
          const step = tier !== 0 && dt > 0 ? dt / LOD_FADE_SECONDS : 1;
          for (let i = 0; i < chunkLods.length; i++) {
            const l = chunkLods[i];
            if (l.fadeT >= 1) continue;
            l.fadeT = Math.min(1, l.fadeT + step);
            if (l.fadeT >= 1) {
              finishFade(l);
            } else {
              for (let j = 0; j < l.fadeIn.length; j++) l.fadeIn[j].userData.lodFade = l.fadeT;
              for (let j = 0; j < l.fadeOut.length; j++) l.fadeOut[j].userData.lodFade = -l.fadeT;
              activeFades++;
            }
          }
        }

        const cellX = Math.round(eye.x / 8);
        const cellY = Math.round(eye.y / 8);
        const cellZ = Math.round(eye.z / 8);
        const roundedFocal = Math.round(focalPixels);
        const allowFarInt = allowFar ? 1 : 0;
        if (
          cellX !== lastLodCellX ||
          cellY !== lastLodCellY ||
          cellZ !== lastLodCellZ ||
          tier !== lastLodTier ||
          roundedFocal !== lastLodFocal ||
          allowFarInt !== lastLodAllowFar
        ) {
          lastLodCellX = cellX;
          lastLodCellY = cellY;
          lastLodCellZ = cellZ;
          lastLodTier = tier;
          lastLodFocal = roundedFocal;
          lastLodAllowFar = allowFarInt;
          for (let i = 0; i < chunkLods.length; i++) {
            const l = chunkLods[i];
            const dx = l.x - eye.x;
            const dy = l.y - eye.y;
            const dz = l.z - eye.z;
            const horizDist = Math.hypot(dx, dz);
            const dist3d = Math.hypot(horizDist, dy);
            l.flatMesh?.geometry.setDrawRange(0, tier === 0 ? FLAT_SHELL_INDICES : Infinity);
            if (l.farBoxMesh && l.farBoxCount > 0) {
              const farGeo = l.farBoxMesh.geometry as THREE.InstancedBufferGeometry;
              if (tier === 0) {
                // Keep 100% of tallest towers & nearby buildings; smoothly thin tiny sub-pixel sheds beyond 1.4 km.
                const t = Math.max(0, Math.min(1, (dist3d - 1400) / 3100));
                farGeo.instanceCount = Math.max(1, Math.round(l.farBoxCount * (1 - 0.70 * t)));
              } else if (tier === 1) {
                const t = Math.max(0, Math.min(1, (dist3d - 2600) / 3900));
                farGeo.instanceCount = Math.max(1, Math.round(l.farBoxCount * (1 - 0.45 * t)));
              } else if (farGeo.instanceCount !== l.farBoxCount) {
                farGeo.instanceCount = l.farBoxCount;
              }
            }
            const drawPolyShadow = tier !== 0 || dist3d <= 800;
            const polyShadow = l.isFar ? l.farPolyShadowMesh : l.polyShadowMesh;
            if (polyShadow && polyShadow.visible !== drawPolyShadow) {
              polyShadow.visible = drawPolyShadow;
              changed = true;
            }
            const canFar = allowFar && Boolean(l.farBoxMesh || l.farPolyMesh);
            const nextRoof = l.pitchedMesh
              ? selectRoofLod(l.roofState, horizDist, dist3d, altitudeAgl, focalPixels, budget, canFar, 'voxel')
              : 'pitched';
            const nextFar = l.pitchedMesh
              ? nextRoof === 'far'
              : selectChunkFarLod(l.isFar, dist3d, altitudeAgl, focalPixels, budget, canFar);
            if (nextFar === l.isFar && nextRoof === l.roofState) continue;

            if (l.fadeT < 1) finishFade(l);
            const prevFar = l.isFar;
            const prevActive = activeMeshesOf(l, prevFar, l.roofState);
            l.isFar = nextFar;
            l.roofState = nextRoof;
            const nextActive = activeMeshesOf(l, nextFar, nextRoof);
            const outMeshes = prevActive.filter(m => !nextActive.includes(m));
            const inMeshes = nextActive.filter(m => !prevActive.includes(m));

            if (tier !== 0 && fadeMaterialsEnabled && dt > 0 && outMeshes.length && inMeshes.length) {
              const startT = Math.min(0.95, Math.max(0.06, dt / LOD_FADE_SECONDS));
              l.fadeOut = outMeshes;
              l.fadeIn = inMeshes;
              l.fadeT = startT;
              for (let j = 0; j < inMeshes.length; j++) {
                inMeshes[j].visible = true;
                enterLodFade(inMeshes[j], startT);
              }
              for (let j = 0; j < outMeshes.length; j++) {
                outMeshes[j].visible = true;
                enterLodFade(outMeshes[j], -startT);
              }
              activeFades++;
            } else {
              for (let j = 0; j < outMeshes.length; j++) {
                outMeshes[j].visible = false;
                exitLodFade(outMeshes[j]);
              }
              for (let j = 0; j < inMeshes.length; j++) {
                inMeshes[j].visible = true;
                exitLodFade(inMeshes[j]);
              }
            }
            // Dedicated Layer-1 shadow proxies only swap between individual near/mid proxies and merged far boxes.
            if (nextFar !== prevFar) {
              syncShadowVisibility(l, drawPolyShadow);
              changed = true;
            }
          }
        }

        const groupVis = group.visible;
        const fallbackVis = !hasReplaceable || fallback.visible;
        if (
          maxBuiltDetailTiles > 0 &&
          tileList.length > 0 &&
          (
            cellX !== lastTileCellX ||
            cellY !== lastTileCellY ||
            cellZ !== lastTileCellZ ||
            tier !== lastTileTier ||
            roundedFocal !== lastTileFocal ||
            groupVis !== lastGroupVis ||
            fallbackVis !== lastFallbackVis ||
            hasPendingTile
          )
        ) {
          lastTileCellX = cellX;
          lastTileCellY = cellY;
          lastTileCellZ = cellZ;
          lastTileTier = tier;
          lastTileFocal = roundedFocal;
          lastGroupVis = groupVis;
          lastFallbackVis = fallbackVis;
          const { midSq: detailMidSq, nearSq: detailNearSq } = selectDetailRadiiSq(altitudeAgl, focalPixels, budget, quality);
          const tick = ++useTick;
          let next: T | null = null, nextDistanceSq = detailMidSq;
          for (let i = 0; i < tileList.length; i++) {
            const t = tileList[i];
            if (!t.parent.visible) continue;
            const dx = t.x - eye.x, dy = t.y - eye.y, dz = t.z - eye.z;
            const distanceSq = dx * dx + dy * dy + dz * dz;
            if (!t.done && distanceSq < nextDistanceSq) {
              next = t;
              nextDistanceSq = distanceSq;
            }
            const inMid = distanceSq < detailMidSq;
            if (inMid && (t.mid || t.near)) t.lastUsed = tick;
            if (t.mid) t.mid.visible = inMid;
            if (t.near) t.near.visible = distanceSq < detailNearSq;
          }
          hasPendingTile = next !== null;
          if (next) {
            const tile = next;
            const build = () => {
              if (disposed || tile.done) return;
              modelDetails(tile);
              if (tile.near || tile.mid) {
                tile.lastUsed = ++useTick;
                builtTiles.push(tile);
              }
              const dx = tile.x - lastEyeX, dy = tile.y - lastEyeY, dz = tile.z - lastEyeZ;
              const liveDistSq = dx * dx + dy * dy + dz * dz;
              if (reflectionMode) {
                tile.reflSavedMidVis = liveDistSq < detailMidSq;
                tile.reflSavedNearVis = liveDistSq < detailNearSq;
                if (tile.mid) tile.mid.visible = false;
                if (tile.near) tile.near.visible = false;
              } else {
                if (tile.mid) tile.mid.visible = liveDistSq < detailMidSq;
                if (tile.near) tile.near.visible = liveDistSq < detailNearSq;
              }
              evictDistantDetailTiles(lastEyeX, lastEyeY, lastEyeZ);
            };
            if (scheduleDetail) scheduleDetail(Math.sqrt(nextDistanceSq), build);
            else build();
          }
          evictDistantDetailTiles(eye.x, eye.y, eye.z);
        }
        return changed;
      } finally {
        if (wasReflecting) setReflectionMode(true);
      }
    },
  };
}

function instancedFromPacked(
  shape: THREE.InstancedBufferGeometry,
  packed: PackedInstancedBuffers,
  releaseBuffers = true,
): THREE.InstancedBufferGeometry {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(shape.index);
  for (const name of ['position', 'normal', 'aRole', 'aLevel', 'aPart', 'aStep']) {
    const attr = shape.getAttribute(name);
    if (attr) geo.setAttribute(name, attr);
  }
  const iPos = new THREE.InstancedBufferAttribute(packed.iPos, 3);
  const iSize = new THREE.InstancedBufferAttribute(packed.iSize, 3);
  const iRot = new THREE.InstancedBufferAttribute(packed.iRot, 1);
  const iMeta = new THREE.InstancedBufferAttribute(packed.iMeta, 4);
  geo.setAttribute('iPos', iPos);
  geo.setAttribute('iSize', iSize);
  geo.setAttribute('iRot', iRot);
  geo.setAttribute('iMeta', iMeta);
  geo.instanceCount = packed.count;
  const [minX, minY, minZ, maxX, maxY, maxZ] = packed.bounds;
  const box = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  if (releaseBuffers) {
    releaseAttributeOnUpload(iPos);
    releaseAttributeOnUpload(iSize);
    releaseAttributeOnUpload(iRot);
    releaseAttributeOnUpload(iMeta);
  }
  return geo;
}

function extrudedFromPacked(
  packed: PackedExtrudedBuffers,
  keepForPanorama = false,
): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(packed.position, 3));
  geo.setIndex(new THREE.BufferAttribute(packed.index, 1));
  geo.setAttribute('normal', new THREE.BufferAttribute(packed.normal, 3, true));
  geo.setAttribute('aWall', new THREE.BufferAttribute(packed.aWall, 2));
  geo.setAttribute('aInfo', new THREE.BufferAttribute(packed.aInfo, 4));
  const box = packed.bounds
    ? new THREE.Box3(
        new THREE.Vector3(packed.bounds[0], packed.bounds[1], packed.bounds[2]),
        new THREE.Vector3(packed.bounds[3], packed.bounds[4], packed.bounds[5]),
      )
    : new THREE.Box3();
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  releaseGeometryOnUpload(geo, keepForPanorama ? { keep: ['position', 'aInfo'], skipBounds: true } : { skipBounds: true });
  return geo;
}

/**
 * Cooperatively wrap off-thread packed city buffers into Three.js geometries/meshes
 * (yielding in <= 4 ms slices) and return the identical `VoxelCity` runtime controller.
 */
export async function buildVoxelCityFromPackedAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  packed: PackedVoxelCityResult,
  quality: number,
  current: () => boolean,
  hasReplaceable = false,
  panoramaEye?: PanoramaEye,
  emitBeacons = true,
  onProgress?: (fraction: number) => void,
  options?: VoxelCityBuildOptions,
) {
  const disableDetailStore = Boolean(options?.disableDetailStore);
  const maxBuiltDetailTiles = disableDetailStore
    ? 0
    : Math.max(0, Math.floor(options?.maxBuiltDetailTiles ?? DEFAULT_MAX_BUILT_DETAIL_TILES));
  const detailEvictDistance = Math.max(0, options?.detailEvictDistance ?? DEFAULT_DETAIL_EVICT_DISTANCE);

  const group = new THREE.Group();
  group.name = 'voxel-city';
  const fallback = new THREE.Group();
  fallback.name = 'voxel-city-fallback';
  if (hasReplaceable) group.add(fallback);

  const overview = panoramaEye ? new THREE.Group() : null;
  const resources = createVoxelCityResources(env, voxelLights, emitBeacons, Boolean(overview));
  const {
    detailMat,
    flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat,
    flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
    flatShadowDepth, pitchedShadowDepth, farBoxDepth, polyDepth,
    beaconMat, proxyFlatMat, proxyStepMat,
    flatShape, nearSteppedShape, farSteppedShape, farBoxShape,
    flatShadowShape, pitchedShadowShape,
  } = resources;

  const blocks: OverviewBlock[] = [];
  const chunkLods: ChunkLod[] = [];
  let detailStore: PackedDetailTileStore | null = disableDetailStore ? null : packed.detailStore;
  let complete = false;

  try {
    const keepForPanorama = Boolean(panoramaEye);
    const totalChunks = Math.max(1, packed.chunks.length);
    let sliceStart = performance.now();

    for (let ci = 0; ci < packed.chunks.length; ci++) {
      if (ci > 0) {
        const elapsed = performance.now() - sliceStart;
        if (!hasFrameBudget(elapsed) || elapsed >= 4) {
          await yieldFrameWork(elapsed);
          if (!current()) return null;
          sliceStart = performance.now();
        }
      }

      const ch = packed.chunks[ci];
      const parent = ch.isFallback ? fallback : group;
      const addVisual = (
        geo: THREE.BufferGeometry,
        steadyMat: THREE.ShaderMaterial,
        fadeMat: THREE.ShaderMaterial,
      ) => {
        const mesh = new THREE.Mesh(geo, steadyMat);
        mesh.userData.steadyMaterial = steadyMat;
        mesh.userData.fadeMaterial = fadeMat;
        mesh.userData.lodFade = 1;
        mesh.userData.noShadowCast = true;
        mesh.layers.set(0);
        parent.add(mesh);
        return mesh;
      };
      const addShadowProxy = (
        geo: THREE.BufferGeometry,
        depth: THREE.ShaderMaterial,
        visible = true,
      ) => {
        const mesh = new THREE.Mesh(geo, depth);
        mesh.userData.depthMaterial = depth;
        mesh.customDepthMaterial = depth;
        mesh.userData.isShadowProxy = true;
        mesh.layers.set(SHADOW_LAYER);
        mesh.visible = visible;
        parent.add(mesh);
        return mesh;
      };

      let block: OverviewBlock | undefined;
      if (overview && ch.overviewBlock) {
        block = { proxy: new THREE.Group(), originals: [], distance: ch.overviewBlock.distance };
        block.proxy.visible = false;
        overview.add(block.proxy);
        blocks.push(block);
      }

      let flatMesh: THREE.Mesh | null = null;
      let polyMesh: THREE.Mesh | null = null;
      let pitchedMesh: THREE.Mesh | null = null;
      let steppedMesh: THREE.Mesh | null = null;
      let flatShadowMesh: THREE.Mesh | null = null;
      let polyShadowMesh: THREE.Mesh | null = null;
      let pitchedShadowMesh: THREE.Mesh | null = null;

      if (ch.flat) {
        const full = instancedFromPacked(flatShape, ch.flat, !keepForPanorama);
        flatMesh = addVisual(full, flatMat, flatFadeMat);
        flatShadowMesh = addShadowProxy(instanceShape(flatShadowShape, full), flatShadowDepth, true);
        if (block && proxyFlatMat && ch.overviewBlock?.flat) {
          block.originals.push(flatMesh);
          const proxyGeo =
            ch.overviewBlock.flat === 'share'
              ? instanceShape(farBoxShape, full)
              : instancedFromPacked(farBoxShape, ch.overviewBlock.flat, !keepForPanorama);
          block.proxy.add(new THREE.Mesh(proxyGeo, proxyFlatMat));
        }
      }

      if (ch.poly) {
        const polyGeo = extrudedFromPacked(ch.poly, keepForPanorama);
        polyMesh = addVisual(polyGeo, polyMat, polyFadeMat);
        polyShadowMesh = addShadowProxy(polyGeo, polyDepth, true);
      }

      if (ch.pitched) {
        const farStepGeo = instancedFromPacked(farSteppedShape, ch.pitched, !keepForPanorama);
        const nearStepGeo = instanceShape(nearSteppedShape, farStepGeo);
        pitchedMesh = addVisual(farStepGeo, stepFarMat, stepFarFadeMat);
        steppedMesh = addVisual(nearStepGeo, stepNearMat, stepNearFadeMat);
        steppedMesh.visible = false;
        pitchedShadowMesh = addShadowProxy(instanceShape(pitchedShadowShape, farStepGeo), pitchedShadowDepth, true);
        if (block && proxyStepMat && ch.overviewBlock?.pitched) {
          block.originals.push(steppedMesh, pitchedMesh);
          const proxyGeo =
            ch.overviewBlock.pitched === 'share'
              ? instanceShape(farSteppedShape, farStepGeo)
              : instancedFromPacked(farSteppedShape, ch.overviewBlock.pitched, !keepForPanorama);
          block.proxy.add(new THREE.Mesh(proxyGeo, proxyStepMat));
        }
      }

      let farBoxMesh: THREE.Mesh | null = null;
      let farBoxCount = 0;
      let farPolyMesh: THREE.Mesh | null = null;
      let farBoxShadowMesh: THREE.Mesh | null = null;
      let farPolyShadowMesh: THREE.Mesh | null = null;
      if (ch.farBox) {
        const farBoxGeo = instancedFromPacked(farBoxShape, ch.farBox, true);
        farBoxCount = farBoxGeo.instanceCount;
        farBoxMesh = addVisual(farBoxGeo, farBoxMat, farBoxFadeMat);
        farBoxMesh.visible = false;
        farBoxShadowMesh = addShadowProxy(farBoxGeo, farBoxDepth, false);
        if (block) block.originals.push(farBoxMesh);
      }
      if (ch.farPoly) {
        const farPolyGeo = extrudedFromPacked(ch.farPoly, false);
        farPolyMesh = addVisual(farPolyGeo, polyMat, polyFadeMat);
        farPolyMesh.visible = false;
        farPolyShadowMesh = addShadowProxy(farPolyGeo, polyDepth, false);
        if (block) block.originals.push(farPolyMesh);
      }

      if (flatMesh || polyMesh || pitchedMesh || farBoxMesh || farPolyMesh) {
        chunkLods.push({
          x: ch.centerX,
          y: ch.centerY,
          z: ch.centerZ,
          flatMesh,
          polyMesh,
          pitchedMesh,
          steppedMesh,
          farBoxMesh,
          farBoxCount,
          farPolyMesh,
          flatShadowMesh,
          polyShadowMesh,
          pitchedShadowMesh,
          farBoxShadowMesh,
          farPolyShadowMesh,
          roofState: 'pitched',
          isFar: false,
          fadeT: 1,
          fadeOut: [],
          fadeIn: [],
          reflSavedMask: 0,
          reflSavedFarBoxMat: null,
          reflSavedFarPolyMat: null,
        });
      }
      onProgress?.((ci + 1) / totalChunks);
    }

    if (!current()) return null;

    if (beaconMat && packed.beaconPos.length) {
      const beacons = makeAviationBeaconPoints(packed.beaconPos, packed.beaconMeta, beaconMat);
      if (beacons) group.add(beacons);
    }

    type PackedDetailTile = DetailTileBase & {
      flatStart: number;
      flatCount: number;
      polyStart: number;
      polyCount: number;
    };
    const tileList: PackedDetailTile[] = disableDetailStore
      ? []
      : packed.detailStore.tiles.map(t => ({
          x: t.x,
          y: t.y,
          z: t.z,
          parent: t.isFallback ? fallback : group,
          flatStart: t.flatStart,
          flatCount: t.flatCount,
          polyStart: t.polyStart,
          polyCount: t.polyCount,
          done: false,
          near: null,
          mid: null,
          lastUsed: 0,
          reflSavedNearVis: false,
          reflSavedMidVis: false,
        }));

    const canEvictDetailTiles = maxBuiltDetailTiles > 0 && tileList.length > maxBuiltDetailTiles;
    const boxArg = { x: 0, z: 0, angle: 0, kind: 0 };
    let remainingDetailTiles = tileList.length;
    const modelDetails = (t: PackedDetailTile) => {
      if (detailStore) {
        const lists = { near: new DetailList(), mid: new DetailList() };
        const flatTmp = { near: new DetailList(), mid: new DetailList() };
        const fg = detailStore.flatGeom;
        const fk = detailStore.flatKind;
        const fo = detailStore.flatOrigIndex;
        for (let i = t.flatStart, end = t.flatStart + t.flatCount; i < end; i++) {
          const kind = fk[i];
          const o7 = i * 7;
          const h = fg[o7 + 5];
          if ((kind >> 2) === USAGE.house && h <= 10.5) continue;
          const seed = hash1(fo[i] * 7 + 3);
          const { lift, inset } = separation(seed);
          boxArg.x = fg[o7];
          boxArg.z = fg[o7 + 1];
          boxArg.angle = quantizeBuildingAngle(fg[o7 + 4]);
          boxArg.kind = kind;
          boxDetails(
            flatTmp,
            boxArg,
            Math.max(1, fg[o7 + 2] - 2 * inset),
            Math.max(1, fg[o7 + 3] - 2 * inset),
            h + lift,
            fg[o7 + 6],
            seed,
          );
        }
        appendNonRedundantFlatDetails(flatTmp.near, lists.near);
        appendNonRedundantFlatDetails(flatTmp.mid, lists.mid);

        const prc = detailStore.polyRingCoords;
        const pro = detailStore.polyRingOffsets;
        const phy = detailStore.polyHY;
        const pk = detailStore.polyKind;
        const po = detailStore.polyOrigIndex;
        for (let i = t.polyStart, end = t.polyStart + t.polyCount; i < end; i++) {
          const kind = pk[i];
          const o2 = i * 2;
          const h = phy[o2];
          if ((kind >> 2) === USAGE.house && h <= 10.5) continue;
          const seed = hash1(po[i] * 13 + 5);
          const ring = prc.subarray(pro[i], pro[i + 1]);
          polyDetails(lists, ring, kind, h + separation(seed).lift, phy[o2 + 1], seed);
        }

        const makeMesh = (list: DetailList) => {
          if (!list.count) return null;
          const m = detailMesh(list, detailMat);
          m.visible = false;
          m.layers.set(0);
          m.userData.noShadowCast = true;
          t.parent.add(m);
          return m;
        };
        t.near = makeMesh(lists.near);
        t.mid = makeMesh(lists.mid);
      }
      t.done = true;
      if (!canEvictDetailTiles) {
        remainingDetailTiles--;
        if (remainingDetailTiles <= 0) detailStore = null;
      }
    };

    onProgress?.(1);
    complete = true;
    return createVoxelCityController({
      group,
      overview,
      fallback,
      hasReplaceable,
      hf,
      quality,
      resources,
      chunkLods,
      blocks,
      tileList,
      modelDetails,
      maxBuiltDetailTiles,
      detailEvictDistance,
      canRebuildDetailTiles: () => detailStore !== null,
      deferFadeUntilEnabled: Boolean(options?.deferFadeUntilEnabled),
      onDispose() {
        detailStore = null;
      },
    });
  } finally {
    if (!complete) {
      detailStore = null;
      resources.disposeResources(group, overview);
    }
  }
}

async function packVoxelCityInputCooperative(
  data: VoxelCityData,
  keep: (b: BoxBuilding) => boolean,
  dressed: VoxelCityPredicate,
  replaceable: ReadonlySet<BoxBuilding | PolyBuilding> | undefined,
  current: () => boolean,
  onProgress: (fraction: number) => void,
): Promise<PackedCityInput | null> {
  const boxes = data.boxes;
  const nb = boxes.length;
  const boxGeom = new Float32Array(nb * 6);
  const boxAngle = new Float64Array(nb);
  const boxKind = new Uint16Array(nb);
  const boxFlags = new Uint8Array(nb);
  const boxOrigIndex = new Uint32Array(nb);
  let boxRoofType: Uint8Array | null = null;
  let boxRoofRh: Float32Array | null = null;

  let kept = 0;
  let sliceStart = performance.now();
  const boxTotal = Math.max(1, nb);
  for (let i = 0; i < nb; i++) {
    if (i && (i & 511) === 0) {
      const elapsed = performance.now() - sliceStart;
      if (!hasFrameBudget(elapsed) || elapsed >= 4) {
        onProgress(0.09 * (i / boxTotal));
        await yieldFrameWork(elapsed);
        if (!current()) return null;
        sliceStart = performance.now();
      }
    }
    const b = boxes[i];
    if (!keep(b)) continue;
    const o6 = kept * 6;
    boxGeom[o6] = b.x;
    boxGeom[o6 + 1] = b.z;
    boxGeom[o6 + 2] = b.w;
    boxGeom[o6 + 3] = b.d;
    boxGeom[o6 + 4] = b.h;
    boxGeom[o6 + 5] = b.ground;
    boxAngle[kept] = b.angle;
    boxKind[kept] = b.kind;
    let flags = 0;
    if (dressed(b)) flags |= BOX_FLAG_DRESSED;
    if (replaceable?.has(b)) flags |= BOX_FLAG_REPLACEABLE;
    if (b.roof) {
      flags |= BOX_FLAG_HAS_ROOF;
      if (!boxRoofType) {
        boxRoofType = new Uint8Array(nb);
        boxRoofRh = new Float32Array(nb);
      }
      boxRoofType[kept] = b.roof.type;
      boxRoofRh![kept] = b.roof.rh;
    }
    boxFlags[kept] = flags;
    boxOrigIndex[kept] = i;
    kept++;
  }

  const polys = data.polys;
  const np = polys.length;
  let totalRingFloats = 0;
  for (let i = 0; i < np; i++) {
    if (i && (i & 4095) === 0) {
      const elapsed = performance.now() - sliceStart;
      if (!hasFrameBudget(elapsed) || elapsed >= 4) {
        await yieldFrameWork(elapsed);
        if (!current()) return null;
        sliceStart = performance.now();
      }
    }
    totalRingFloats += polys[i].ring.length;
  }

  const polyRingCoords = new Float32Array(totalRingFloats);
  const polyRingOffsets = new Uint32Array(np + 1);
  const polyH = new Float32Array(np);
  const polyGround = new Float32Array(np);
  const polyKind = new Uint16Array(np);
  const polyFlags = new Uint8Array(np);

  let ringCursor = 0;
  const polyTotal = Math.max(1, np);
  for (let i = 0; i < np; i++) {
    if (i && (i & 511) === 0) {
      const elapsed = performance.now() - sliceStart;
      if (!hasFrameBudget(elapsed) || elapsed >= 4) {
        onProgress(0.09 + 0.03 * (i / polyTotal));
        await yieldFrameWork(elapsed);
        if (!current()) return null;
        sliceStart = performance.now();
      }
    }
    const p = polys[i];
    polyRingOffsets[i] = ringCursor;
    polyRingCoords.set(p.ring, ringCursor);
    ringCursor += p.ring.length;
    polyH[i] = p.h;
    polyGround[i] = p.ground;
    polyKind[i] = p.kind;
    let flags = 0;
    if (dressed(p)) flags |= POLY_FLAG_DRESSED;
    if (replaceable?.has(p)) flags |= POLY_FLAG_REPLACEABLE;
    polyFlags[i] = flags;
  }
  polyRingOffsets[np] = ringCursor;
  onProgress(0.12);

  return {
    boxCount: kept,
    boxGeom,
    boxAngle,
    boxKind,
    boxFlags,
    boxOrigIndex,
    boxRoofType,
    boxRoofRh,
    polyCount: np,
    polyRingCoords,
    polyRingOffsets,
    polyH,
    polyGround,
    polyKind,
    polyFlags,
  };
}

type VoxelCityWorkerOutcome =
  | { status: 'ok'; result: PackedVoxelCityResult }
  | { status: 'cancelled' }
  | { status: 'failed' };

async function runVoxelCityWorker(
  heightfieldSnapshot: HeightfieldSnapshot,
  input: PackedCityInput,
  panoramaEye: PanoramaEye | undefined,
  emitBeacons: boolean,
  current: () => boolean,
  onWorkerProgress: (fraction: number) => void,
): Promise<VoxelCityWorkerOutcome> {
  if (!current()) return { status: 'cancelled' };
  let worker: Worker | null = null;
  let cancelTimer: ReturnType<typeof setInterval> | null = null;
  try {
    worker = new Worker(new URL('./voxel-city.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return { status: 'failed' };
  }

  try {
    return await new Promise<VoxelCityWorkerOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: VoxelCityWorkerOutcome) => {
        if (settled) return;
        settled = true;
        if (cancelTimer !== null) {
          clearInterval(cancelTimer);
          cancelTimer = null;
        }
        resolve(outcome);
      };

      worker!.onmessage = ({ data }: MessageEvent<VoxelCityWorkerResponse>) => {
        if (!current()) {
          settle({ status: 'cancelled' });
          return;
        }
        if (data.type === 'progress') {
          onWorkerProgress(data.fraction);
          return;
        }
        if (data.type === 'result') {
          settle({ status: 'ok', result: data.result });
          return;
        }
        settle({ status: 'failed' });
      };
      worker!.onerror = () => settle(current() ? { status: 'failed' } : { status: 'cancelled' });
      worker!.onmessageerror = () => settle(current() ? { status: 'failed' } : { status: 'cancelled' });

      cancelTimer = setInterval(() => {
        if (!current()) settle({ status: 'cancelled' });
      }, 50);

      try {
        const req: VoxelCityWorkerRequest = {
          heightfieldSnapshot,
          input,
          panoramaEye,
          emitBeacons,
        };
        const transfer = collectPackedInputTransferables(input);
        worker!.postMessage(req, transfer);
      } catch {
        settle({ status: 'failed' });
      }
    });
  } finally {
    if (cancelTimer !== null) {
      clearInterval(cancelTimer);
      cancelTimer = null;
    }
    worker?.terminate();
  }
}

/* ---------- public city builders ---------- */

export function* buildVoxelCitySteps(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  data: VoxelCityData,
  keep: (b: BoxBuilding) => boolean = () => true,
  quality = 1,
  dressed: VoxelCityPredicate = () => false,
  panoramaEye?: PanoramaEye,
  replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
  emitBeacons = true,
  onProgress?: (fraction: number) => void,
  options?: VoxelCityBuildOptions,
) {
  const disableDetailStore = Boolean(options?.disableDetailStore);
  const maxBuiltDetailTiles = disableDetailStore
    ? 0
    : Math.max(0, Math.floor(options?.maxBuiltDetailTiles ?? DEFAULT_MAX_BUILT_DETAIL_TILES));
  const detailEvictDistance = Math.max(0, options?.detailEvictDistance ?? DEFAULT_DETAIL_EVICT_DISTANCE);

  let lastProgress = 0;
  const reportProgress = (fraction: number) => {
    if (!onProgress) return;
    const clamped = Math.max(lastProgress, Math.min(1, fraction));
    if (clamped >= 1 ? lastProgress < 1 : clamped - lastProgress >= 0.05) {
      lastProgress = clamped;
      onProgress(clamped);
    }
  };
  const group = new THREE.Group();
  group.name = 'voxel-city';
  const fallback = new THREE.Group();
  fallback.name = 'voxel-city-fallback';
  if (replaceable) group.add(fallback);

  const overview = panoramaEye ? new THREE.Group() : null;
  const resources = createVoxelCityResources(env, voxelLights, emitBeacons, Boolean(overview));
  const {
    detailMat,
    flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat,
    flatFadeMat, stepNearFadeMat, stepFarFadeMat, farBoxFadeMat, polyFadeMat,
    flatShadowDepth, pitchedShadowDepth, farBoxDepth, polyDepth,
    beaconMat, proxyFlatMat, proxyStepMat,
    flatShape, nearSteppedShape, farSteppedShape, farBoxShape,
    flatShadowShape, pitchedShadowShape,
  } = resources;

  const beaconPos: number[] = [];
  const beaconMeta: number[] = [];
  const blocks: OverviewBlock[] = [];
  let complete = false;

  try {
    const chunkLods: ChunkLod[] = [];

    type Chunk = {
      x: number;
      z: number;
      parent: THREE.Group;
      flat: PlacedHouse[];
      pitched: PlacedHouse[];
      polys: { p: PolyBuilding; y: number; seed: number }[];
    };
    const chunks = new Map<string, Chunk>();
    const chunkOf = (x: number, z: number, building: BoxBuilding | PolyBuilding) => {
      const proxy = replaceable?.has(building);
      const key = `${Math.floor(x / CHUNK)},${Math.floor(z / CHUNK)}${proxy ? ':fallback' : ''}`;
      let c = chunks.get(key);
      if (!c) {
        chunks.set(
          key,
          (c = {
            x: (Math.floor(x / CHUNK) + 0.5) * CHUNK,
            z: (Math.floor(z / CHUNK) + 0.5) * CHUNK,
            parent: proxy ? fallback : group,
            flat: [],
            pitched: [],
            polys: [],
          }),
        );
      }
      return c;
    };

    const dressedClones = new WeakSet<BoxBuilding | PolyBuilding>();
    const isDressed = (item: BoxBuilding | PolyBuilding) => dressed(item) || dressedClones.has(item);

    const boxTotal = Math.max(1, data.boxes.length);
    for (let i = 0; i < data.boxes.length; i++) {
      if (i && (i & 255) === 0) {
        reportProgress(0.2 * (i / boxTotal));
        yield;
      }
      const rawB = data.boxes[i];
      if (!keep(rawB)) continue;
      const cleanH = sanitizeBuildingHeight(rawB.h, rawB.w, rawB.d, rawB.kind);
      const b = cleanH === rawB.h ? rawB : { ...rawB, h: cleanH };
      if (b !== rawB && dressed(rawB)) dressedClones.add(b);
      const y = hf.height(b.x, b.z) + b.ground;
      const seed = hash1(i * 7 + 3);
      const c = chunkOf(b.x, b.z, rawB);
      if (voxelRoofFor(b).type > 0) c.pitched.push({ b, y, seed });
      else c.flat.push({ b, y, seed });

      if (emitBeacons && b.h >= 65 && b.w * b.d >= 180 && (b.kind & 3) !== CLASS.wooden && !isDressed(b)) {
        const top = y + b.h + 1.9;
        const flash = b.h >= 115 ? 1 : 0;
        const ang = quantizeBuildingAngle(b.angle);
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const hw = b.w * 0.42, hd = b.d * 0.42;
        if (b.h >= 135) {
          beaconPos.push(b.x + ca * hw - sa * hd, top, b.z + sa * hw + ca * hd);
          beaconMeta.push(seed, flash);
          beaconPos.push(b.x - ca * hw + sa * hd, top, b.z - sa * hw - ca * hd);
          beaconMeta.push(seed, flash);
        } else {
          beaconPos.push(b.x, top, b.z);
          beaconMeta.push(seed, flash);
        }
      }
    }
    reportProgress(0.2);

    const polyTotal = Math.max(1, data.polys.length);
    for (let i = 0; i < data.polys.length; i++) {
      if (i && (i & 255) === 0) {
        reportProgress(0.2 + 0.05 * (i / polyTotal));
        yield;
      }
      const rawP = data.polys[i];
      const cleanPH = sanitizePolyBuildingHeight(rawP.h, rawP.ring, rawP.kind);
      const p = cleanPH === rawP.h ? rawP : { ...rawP, h: cleanPH };
      if (p !== rawP && dressed(rawP)) dressedClones.add(p);
      const cx = p.ring[0];
      const cz = p.ring[1];
      const y = hf.height(cx, cz) + p.ground;
      const seed = hash1(i * 13 + 5);
      chunkOf(cx, cz, rawP).polys.push({ p, y, seed });
      if (emitBeacons && p.h >= 65 && (p.kind & 3) !== CLASS.wooden && !isDressed(p)) {
        let mx = 0, mz = 0, area2 = 0;
        const m = p.ring.length / 2;
        for (let k = 0; k < m; k++) {
          const j = (k + 1) % m;
          mx += p.ring[k * 2]; mz += p.ring[k * 2 + 1];
          area2 += p.ring[k * 2] * p.ring[j * 2 + 1] - p.ring[j * 2] * p.ring[k * 2 + 1];
        }
        if (Math.abs(area2) * 0.5 >= 180) {
          beaconPos.push(mx / m, y + p.h + 1.9, mz / m);
          beaconMeta.push(seed, p.h >= 115 ? 1 : 0);
        }
      }
    }
    reportProgress(0.25);

    // Streamed 400 m detail tiles for close-up concrete ledges, balconies & roof clutter
    type Tile = DetailTileBase & {
      flat: Chunk['flat'];
      polys: Chunk['polys'];
    };
    const tiles = new Map<string, Tile>();
    if (!disableDetailStore) {
      const tileOf = (x: number, z: number, parent: THREE.Group) => {
        const kx = Math.floor(x / DETAIL_TILE), kz = Math.floor(z / DETAIL_TILE);
        const key = `${kx},${kz}${parent === fallback ? ':fallback' : ''}`;
        let t = tiles.get(key);
        if (!t) {
          const cx = (kx + 0.5) * DETAIL_TILE, cz = (kz + 0.5) * DETAIL_TILE;
          tiles.set(
            key,
            (t = {
              x: cx,
              y: hf.height(cx, cz),
              z: cz,
              parent,
              flat: [],
              polys: [],
              done: false,
              near: null,
              mid: null,
              lastUsed: 0,
              reflSavedNearVis: false,
              reflSavedMidVis: false,
            }),
          );
        }
        return t;
      };
      let tileItemsTotal = 0;
      for (const c of chunks.values()) tileItemsTotal += c.flat.length + c.polys.length;
      const tileTotalSafe = Math.max(1, tileItemsTotal);
      let tiled = 0;
      for (const c of chunks.values()) {
        for (const e of c.flat) {
          if (++tiled % 256 === 0) {
            reportProgress(0.25 + 0.1 * (tiled / tileTotalSafe));
            yield;
          }
          if (!inCampus(e.b.x, e.b.z) && !isDressed(e.b)) tileOf(e.b.x, e.b.z, c.parent).flat.push(e);
        }
        for (const e of c.polys) {
          if (++tiled % 256 === 0) {
            reportProgress(0.25 + 0.1 * (tiled / tileTotalSafe));
            yield;
          }
          if (!inCampus(e.p.ring[0], e.p.ring[1]) && !isDressed(e.p)) tileOf(e.p.ring[0], e.p.ring[1], c.parent).polys.push(e);
        }
      }
    }
    reportProgress(0.35);
    const tileList = Array.from(tiles.values());
    const canEvictDetailTiles = maxBuiltDetailTiles > 0 && tileList.length > maxBuiltDetailTiles;
    const modelDetails = (t: Tile) => {
      const lists = { near: new DetailList(), mid: new DetailList() };
      const flatTmp = { near: new DetailList(), mid: new DetailList() };
      for (const { b, y, seed } of t.flat) {
        // Keep low-rise detached houses free of apartment concrete balconies & commercial rooftop clutter
        if ((b.kind >> 2) === USAGE.house && b.h <= 10.5) continue;
        const { lift, inset } = separation(seed);
        const qb = { ...b, angle: quantizeBuildingAngle(b.angle) };
        boxDetails(flatTmp, qb, Math.max(1, b.w - 2 * inset), Math.max(1, b.d - 2 * inset), b.h + lift, y, seed);
      }
      appendNonRedundantFlatDetails(flatTmp.near, lists.near);
      appendNonRedundantFlatDetails(flatTmp.mid, lists.mid);
      for (const { p, y, seed } of t.polys) {
        if ((p.kind >> 2) === USAGE.house && p.h <= 10.5) continue;
        polyDetails(lists, p.ring, p.kind, p.h + separation(seed).lift, y, seed);
      }
      const makeMesh = (list: DetailList) => {
        if (!list.count) return null;
        const m = detailMesh(list, detailMat);
        m.visible = false;
        m.layers.set(0);
        m.userData.noShadowCast = true;
        t.parent.add(m);
        return m;
      };
      t.near = makeMesh(lists.near);
      t.mid = makeMesh(lists.mid);
      if (!canEvictDetailTiles) {
        t.flat.length = 0;
        t.polys.length = 0;
      }
      t.done = true;
    };

    const keepForPanorama = Boolean(panoramaEye);
    const isProtected = (b: BoxBuilding) => isDressed(b) || inCampus(b.x, b.z);
    function* blockGeometrySteps(
      shape: THREE.InstancedBufferGeometry,
      full: THREE.InstancedBufferGeometry,
      houses: PlacedHouse[],
      hasRoofs: boolean,
    ) {
      const compact = panoramaHouses(houses, isProtected);
      yield;
      return compact.length === houses.length
        ? instanceShape(shape, full)
        : yield* instancedSteps(shape, compact, hasRoofs, !keepForPanorama);
    }

    const totalChunks = Math.max(1, chunks.size);
    let chunkDone = 0;
    for (const c of chunks.values()) {
      yield;
      const addVisual = (
        geo: THREE.BufferGeometry,
        steadyMat: THREE.ShaderMaterial,
        fadeMat: THREE.ShaderMaterial,
      ) => {
        const mesh = new THREE.Mesh(geo, steadyMat);
        mesh.userData.steadyMaterial = steadyMat;
        mesh.userData.fadeMaterial = fadeMat;
        mesh.userData.lodFade = 1;
        mesh.userData.noShadowCast = true;
        mesh.layers.set(0);
        c.parent.add(mesh);
        return mesh;
      };
      const addShadowProxy = (
        geo: THREE.BufferGeometry,
        depth: THREE.ShaderMaterial,
        visible = true,
      ) => {
        const mesh = new THREE.Mesh(geo, depth);
        mesh.userData.depthMaterial = depth;
        mesh.customDepthMaterial = depth;
        mesh.userData.isShadowProxy = true;
        mesh.layers.set(SHADOW_LAYER);
        mesh.visible = visible;
        c.parent.add(mesh);
        return mesh;
      };

      let block: (typeof blocks)[number] | undefined;
      if (panoramaEye && overview && c.parent !== fallback && (c.flat.length || c.pitched.length)) {
        const west = panoramaEye.x - c.x, across = Math.abs(panoramaEye.z - c.z);
        const distance = Math.hypot(Math.max(0, west - CHUNK / 2), Math.max(0, across - CHUNK / 2));
        if (west > CHUNK / 2 && across < west * 1.25 && distance >= 850) {
          block = { proxy: new THREE.Group(), originals: [], distance };
          block.proxy.visible = false;
          overview.add(block.proxy);
          blocks.push(block);
        }
      }

      let flatMesh: THREE.Mesh | null = null;
      let polyMesh: THREE.Mesh | null = null;
      let pitchedMesh: THREE.Mesh | null = null;
      let steppedMesh: THREE.Mesh | null = null;
      let flatShadowMesh: THREE.Mesh | null = null;
      let polyShadowMesh: THREE.Mesh | null = null;
      let pitchedShadowMesh: THREE.Mesh | null = null;
      let centerX = c.x;
      let centerY = hf.height(c.x, c.z);
      let centerZ = c.z;

      if (c.flat.length) {
        const full = yield* instancedSteps(flatShape, c.flat, false, !keepForPanorama);
        flatMesh = addVisual(full, flatMat, flatFadeMat);
        flatShadowMesh = addShadowProxy(instanceShape(flatShadowShape, full), flatShadowDepth, true);
        if (full.boundingSphere) {
          centerX = full.boundingSphere.center.x;
          centerY = full.boundingSphere.center.y;
          centerZ = full.boundingSphere.center.z;
        }
        if (block && proxyFlatMat) {
          block.originals.push(flatMesh);
          block.proxy.add(new THREE.Mesh(yield* blockGeometrySteps(farBoxShape, full, c.flat, false), proxyFlatMat));
        }
      }

      if (c.polys.length) {
        const polyGeo = yield* extrudedSteps(c.polys, keepForPanorama);
        polyMesh = addVisual(polyGeo, polyMat, polyFadeMat);
        polyShadowMesh = addShadowProxy(polyGeo, polyDepth, true);
        if (!flatMesh && polyGeo.boundingSphere) {
          centerX = polyGeo.boundingSphere.center.x;
          centerY = polyGeo.boundingSphere.center.y;
          centerZ = polyGeo.boundingSphere.center.z;
        }
      }

      if (c.pitched.length) {
        // Far pitched LOD = 2-step orthogonal kawara; Near/Mid pitched LOD = 5-step orthogonal kawara
        const farStepGeo = yield* instancedSteps(farSteppedShape, c.pitched, true, !keepForPanorama);
        const nearStepGeo = instanceShape(nearSteppedShape, farStepGeo);
        const center = farStepGeo.boundingSphere!.center;
        centerX = center.x;
        centerY = center.y;
        centerZ = center.z;
        pitchedMesh = addVisual(farStepGeo, stepFarMat, stepFarFadeMat);
        steppedMesh = addVisual(nearStepGeo, stepNearMat, stepNearFadeMat);
        steppedMesh.visible = false;
        pitchedShadowMesh = addShadowProxy(instanceShape(pitchedShadowShape, farStepGeo), pitchedShadowDepth, true);
        if (block && proxyStepMat) {
          block.originals.push(steppedMesh, pitchedMesh);
          block.proxy.add(new THREE.Mesh(yield* blockGeometrySteps(farSteppedShape, farStepGeo, c.pitched, true), proxyStepMat));
        }
      }

      reportProgress(0.35 + 0.65 * ((chunkDone + 0.5) / totalChunks));

      const { compactBoxes, complexPolys } = c.polys.length
        ? yield* splitPolysForFarLodSteps(c.polys)
        : { compactBoxes: [], complexPolys: [] };
      const farHouses: PlacedHouse[] = [];
      if (c.flat.length) {
        const mergedFlat = yield* mergeFarBlockHousesSteps(c.flat, isProtected);
        for (const h of mergedFlat) farHouses.push(h);
      }
      if (c.pitched.length) {
        const mergedPitched = yield* mergeFarBlockHousesSteps(c.pitched, isProtected);
        for (const h of mergedPitched) farHouses.push(h);
      }
      for (const h of compactBoxes) farHouses.push(h);
      if (farHouses.length > 1) {
        farHouses.sort((a, b) => (b.b.h * Math.max(b.b.w, b.b.d)) - (a.b.h * Math.max(a.b.w, a.b.d)));
      }

      let farBoxMesh: THREE.Mesh | null = null;
      let farBoxCount = 0;
      let farPolyMesh: THREE.Mesh | null = null;
      let farBoxShadowMesh: THREE.Mesh | null = null;
      let farPolyShadowMesh: THREE.Mesh | null = null;
      if (farHouses.length) {
        const farBoxGeo = yield* instancedSteps(farBoxShape, farHouses, true, true);
        farBoxCount = farBoxGeo.instanceCount;
        farBoxMesh = addVisual(farBoxGeo, farBoxMat, farBoxFadeMat);
        farBoxMesh.visible = false;
        farBoxShadowMesh = addShadowProxy(farBoxGeo, farBoxDepth, false);
        if (block) block.originals.push(farBoxMesh);
      }
      if (complexPolys.length) {
        const farPolyGeo = yield* extrudedSteps(complexPolys, false);
        farPolyMesh = addVisual(farPolyGeo, polyMat, polyFadeMat);
        farPolyMesh.visible = false;
        farPolyShadowMesh = addShadowProxy(farPolyGeo, polyDepth, false);
        if (block) block.originals.push(farPolyMesh);
      }

      if (flatMesh || polyMesh || pitchedMesh || farBoxMesh || farPolyMesh) {
        chunkLods.push({
          x: centerX,
          y: centerY,
          z: centerZ,
          flatMesh,
          polyMesh,
          pitchedMesh,
          steppedMesh,
          farBoxMesh,
          farBoxCount,
          farPolyMesh,
          flatShadowMesh,
          polyShadowMesh,
          pitchedShadowMesh,
          farBoxShadowMesh,
          farPolyShadowMesh,
          roofState: 'pitched',
          isFar: false,
          fadeT: 1,
          fadeOut: [],
          fadeIn: [],
          reflSavedMask: 0,
          reflSavedFarBoxMat: null,
          reflSavedFarPolyMat: null,
        });
      }
      chunkDone++;
      reportProgress(0.35 + 0.65 * (chunkDone / totalChunks));
    }

    if (beaconMat && beaconPos.length) {
      const beacons = makeAviationBeaconPoints(new Float32Array(beaconPos), new Float32Array(beaconMeta), beaconMat);
      if (beacons) group.add(beacons);
    }
    reportProgress(1);

    complete = true;
    return createVoxelCityController({
      group,
      overview,
      fallback,
      hasReplaceable: Boolean(replaceable),
      hf,
      quality,
      resources,
      chunkLods,
      blocks,
      tileList,
      modelDetails,
      maxBuiltDetailTiles,
      detailEvictDistance,
      canRebuildDetailTiles: () => !disableDetailStore && canEvictDetailTiles,
      deferFadeUntilEnabled: Boolean(options?.deferFadeUntilEnabled),
      onDispose() {
        for (const t of tiles.values()) {
          t.flat.length = 0;
          t.polys.length = 0;
        }
        tiles.clear();
      },
    });
  } finally {
    if (!complete) {
      resources.disposeResources(group, overview);
    }
  }
}

export function buildVoxelCity(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  data: VoxelCityData,
  keep: (b: BoxBuilding) => boolean = () => true,
  quality = 1,
  dressed: VoxelCityPredicate = () => false,
  options?: VoxelCityBuildOptions,
) {
  const steps = buildVoxelCitySteps(env, voxelLights, hf, data, keep, quality, dressed, undefined, undefined, true, undefined, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function buildVoxelCityAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: VoxelCityHeightfield,
  data: VoxelCityData,
  keep: (b: BoxBuilding) => boolean,
  quality: number,
  current: () => boolean,
  dressed: VoxelCityPredicate = () => false,
  panoramaEye?: PanoramaEye,
  replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
  emitBeacons = true,
  onProgress?: (fraction: number) => void,
  options?: VoxelCityBuildOptions,
) {
  if (!current()) return null;

  let lastProgress = 0;
  const reportProgress = (fraction: number) => {
    if (!onProgress) return;
    const clamped = Math.max(lastProgress, Math.min(1, fraction));
    if (clamped >= 1 ? lastProgress < 1 : clamped - lastProgress >= 0.05) {
      lastProgress = clamped;
      onProgress(clamped);
    }
  };

  if (
    typeof Worker === 'function' &&
    typeof hf.snapshot === 'function' &&
    data.boxes.length + data.polys.length >= WORKER_MIN_BUILDINGS
  ) {
    const packedInput = await packVoxelCityInputCooperative(
      data,
      keep,
      dressed,
      replaceable,
      current,
      reportProgress,
    );
    if (!packedInput || !current()) return null;

    const outcome = await runVoxelCityWorker(
      hf.snapshot(),
      packedInput,
      panoramaEye,
      emitBeacons,
      current,
      (workerFraction) => reportProgress(0.12 + 0.76 * workerFraction),
    );
    if (outcome.status === 'cancelled') return null;
    if (outcome.status === 'ok') {
      return buildVoxelCityFromPackedAsync(
        env,
        voxelLights,
        hf,
        outcome.result,
        quality,
        current,
        Boolean(replaceable),
        panoramaEye,
        emitBeacons,
        (hydrateFraction) => reportProgress(0.88 + 0.12 * hydrateFraction),
        options,
      );
    }
    // Worker construction or execution failed: fall through seamlessly to buildVoxelCitySteps
    if (!current()) return null;
  }

  const steps = buildVoxelCitySteps(
    env,
    voxelLights,
    hf,
    data,
    keep,
    quality,
    dressed,
    panoramaEye,
    replaceable,
    emitBeacons,
    reportProgress,
    options,
  );
  try {
    while (current()) {
      const start = performance.now();
      do {
        const step = steps.next();
        if (step.done) return step.value;
      } while (current() && hasFrameBudget(performance.now() - start));
      await yieldFrameWork(performance.now() - start);
    }
    return null;
  } finally {
    steps.return(undefined as never);
  }
}

/**
 * Resident regional voxel skyline: uses 2-step orthogonal kawara roofs for pitched houses
 * and orthogonal far boxes (zero sloped triangles even in distant resident districts).
 */
export async function buildVoxelResidentCity(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  data: VoxelCityData,
  extent?: Box,
  step?: () => Promise<void>,
  _options?: VoxelCityBuildOptions,
) {
  const mesh = new THREE.Group();
  mesh.name = 'voxel-resident-city';
  const lodMesh = new THREE.Group();
  lodMesh.name = 'voxel-resident-city-lod';
  const detailBox = { value: new THREE.Vector4() };
  const regionalOverview = Boolean(extent);

  // Pure Early-Z opaque steady materials (ZERO discard;) used on ~95-100% of resident chunks
  const flatMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  flatMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const pitchedMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  pitchedMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const farHousesMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  farHousesMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const polygonsMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_BUILDING_STEADY_FS,
  });
  polygonsMat.customProgramCacheKey = () => 'voxel-building-poly-color';

  // Cutout variants created ONLY when a regional detail box can punch a hole; assigned solely to straddling chunks.
  const flatCutMat = regionalOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview: true, flatShape: true, detailBox }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (flatCutMat) flatCutMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const pitchedCutMat = regionalOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview: true, roofSteps: FAR_ROOF_STEPS, detailBox }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (pitchedCutMat) pitchedCutMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const farHousesCutMat = regionalOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview: true, blockOverview: true, farBox: true, detailBox }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (farHousesCutMat) farHousesCutMat.customProgramCacheKey = () => 'voxel-building-inst-fade';

  const polygonsCutMat = regionalOverview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview: true, detailBox }),
        vertexShader: VOXEL_POLY_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (polygonsCutMat) polygonsCutMat.customProgramCacheKey = () => 'voxel-building-poly-fade';

  const flatShape = createVoxelFlatShape();
  const pitchedShape = createVoxelPitchedShape(FAR_ROOF_STEPS);
  const farBoxShape = createVoxelFarBoxShape();

  type Tile = { x: number; z: number; flat: PlacedHouse[]; pitched: PlacedHouse[]; polys: { p: PolyBuilding; y: number; seed: number }[] };
  const tiles = new Map<string, Tile>();
  const tileAt = (x: number, z: number) => {
    const kx = Math.floor(x / CHUNK), kz = Math.floor(z / CHUNK);
    const key = `${kx},${kz}`;
    let t = tiles.get(key);
    if (!t) {
      t = { x: (kx + 0.5) * CHUNK, z: (kz + 0.5) * CHUNK, flat: [], pitched: [], polys: [] };
      tiles.set(key, t);
    }
    return t;
  };

  let sliceStart = performance.now();
  const checkSlice = async () => {
    const elapsed = performance.now() - sliceStart;
    if (!hasFrameBudget(elapsed)) {
      await yieldFrameWork(elapsed, step);
      sliceStart = performance.now();
    }
  };

  for (const [i, rawB] of data.boxes.entries()) {
    const cleanH = sanitizeBuildingHeight(rawB.h, rawB.w, rawB.d, rawB.kind);
    const b = cleanH === rawB.h ? rawB : { ...rawB, h: cleanH };
    const tile = tileAt(b.x, b.z);
    (voxelRoofFor(b).type ? tile.pitched : tile.flat).push({ b, y: hf.height(b.x, b.z) + b.ground, seed: hash1(i * 7 + 3) });
    if ((i & 127) === 127) await checkSlice();
  }
  for (const [i, rawP] of data.polys.entries()) {
    const cleanH = sanitizePolyBuildingHeight(rawP.h, rawP.ring, rawP.kind);
    const p = cleanH === rawP.h ? rawP : { ...rawP, h: cleanH };
    const x = p.ring[0], z = p.ring[1];
    tileAt(x, z).polys.push({ p, y: hf.height(x, z) + p.ground, seed: hash1(i * 13 + 5) });
    if ((i & 127) === 127) await checkSlice();
  }

  type ResidentMeshEntry = {
    mesh: THREE.Mesh;
    steady: THREE.ShaderMaterial;
    cutout: THREE.ShaderMaterial | null;
    insideBox: boolean;
  };
  type ResidentTileLod = {
    x: number;
    y: number;
    z: number;
    near: ResidentMeshEntry[];
    far: ResidentMeshEntry[];
    bounds: THREE.Box3;
    clipped: boolean;
    isFar: boolean;
  };
  const tileLods: ResidentTileLod[] = [];

  const drainSteps = async <T>(gen: Generator<void, T>): Promise<T> => {
    try {
      for (;;) {
        const next = gen.next();
        if (next.done) return next.value;
        await checkSlice();
      }
    } finally {
      gen.return(undefined as never);
    }
  };

  for (const t of tiles.values()) {
    const near: ResidentMeshEntry[] = [];
    const far: ResidentMeshEntry[] = [];
    const bounds = new THREE.Box3();
    const recordNear = (m: THREE.Mesh, steady: THREE.ShaderMaterial, cutout: THREE.ShaderMaterial | null) => {
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      if (m.geometry.boundingBox) bounds.union(m.geometry.boundingBox);
      near.push({ mesh: m, steady, cutout, insideBox: false });
      mesh.add(m);
    };
    const recordFar = (m: THREE.Mesh, steady: THREE.ShaderMaterial, cutout: THREE.ShaderMaterial | null) => {
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      m.visible = false;
      far.push({ mesh: m, steady, cutout, insideBox: false });
      lodMesh.add(m);
    };

    if (t.flat.length) {
      const flatGeo = await drainSteps(instancedSteps(flatShape, t.flat, false));
      recordNear(new THREE.Mesh(flatGeo, flatMat), flatMat, flatCutMat);
    }
    if (t.pitched.length) {
      const pitchedGeo = await drainSteps(instancedSteps(pitchedShape, t.pitched, true));
      recordNear(new THREE.Mesh(pitchedGeo, pitchedMat), pitchedMat, pitchedCutMat);
    }
    if (t.polys.length) {
      const polyGeo = await drainSteps(extrudedSteps(t.polys));
      recordNear(new THREE.Mesh(polyGeo, polygonsMat), polygonsMat, polygonsCutMat);
    }

    const { compactBoxes, complexPolys } = t.polys.length
      ? await drainSteps(splitPolysForFarLodSteps(t.polys))
      : { compactBoxes: [], complexPolys: [] };
    const farList: PlacedHouse[] = [];
    if (t.flat.length) {
      const mergedFlat = await drainSteps(mergeFarBlockHousesSteps(t.flat, () => false));
      for (const h of mergedFlat) farList.push(h);
    }
    if (t.pitched.length) {
      const mergedPitched = await drainSteps(mergeFarBlockHousesSteps(t.pitched, () => false));
      for (const h of mergedPitched) farList.push(h);
    }
    for (const h of compactBoxes) farList.push(h);
    if (farList.length) {
      const farGeo = await drainSteps(instancedSteps(farBoxShape, farList, true));
      recordFar(new THREE.Mesh(farGeo, farHousesMat), farHousesMat, farHousesCutMat);
    }
    if (complexPolys.length) {
      const farPolyGeo = await drainSteps(extrudedSteps(complexPolys));
      recordFar(new THREE.Mesh(farPolyGeo, polygonsMat), polygonsMat, polygonsCutMat);
    }
    if (near.length) {
      tileLods.push({ x: t.x, y: hf.height(t.x, t.z), z: t.z, near, far, bounds, clipped: false, isFar: false });
    }
    await checkSlice();
  }

  flatShape.dispose();
  pitchedShape.dispose();
  farBoxShape.dispose();

  let lodActive = false;
  let reflectionMode = false;
  let lastResCellX = NaN, lastResCellY = NaN, lastResCellZ = NaN;
  let lastResTier = -1, lastResFocal = -1;

  const updateCutoutMaterial = (entry: ResidentMeshEntry, box: Box | null) => {
    const b = entry.mesh.geometry.boundingBox!;
    if (!box) {
      entry.insideBox = false;
      entry.mesh.material = entry.steady;
      return;
    }
    const inside = b.min.x >= box[0] && b.min.z >= box[1] && b.max.x < box[2] && b.max.z < box[3];
    entry.insideBox = inside;
    if (inside) {
      entry.mesh.material = entry.steady;
      return;
    }
    const disjoint = b.max.x <= box[0] || b.min.x >= box[2] || b.max.z <= box[1] || b.min.z >= box[3];
    entry.mesh.material = !disjoint && entry.cutout ? entry.cutout : entry.steady;
  };

  const applyTileVisibility = (tl: ResidentTileLod) => {
    if (tl.clipped) {
      for (const e of tl.near) e.mesh.visible = false;
      for (const e of tl.far) e.mesh.visible = false;
      return;
    }
    const useFar = (reflectionMode || (lodActive && tl.isFar)) && tl.far.length > 0;
    for (const e of tl.near) e.mesh.visible = !useFar && !e.insideBox;
    for (const e of tl.far) e.mesh.visible = useFar && !e.insideBox;
  };

  const steadyResidentMaterials: THREE.Material[] = [
    flatMat, pitchedMat, farHousesMat, polygonsMat,
  ];
  const deferredResidentMaterials: THREE.Material[] =
    flatCutMat && pitchedCutMat && farHousesCutMat && polygonsCutMat
      ? [flatCutMat, pitchedCutMat, farHousesCutMat, polygonsCutMat]
      : [];
  const allResidentMaterials: THREE.Material[] = [
    ...steadyResidentMaterials,
    ...deferredResidentMaterials,
  ];

  return {
    mesh,
    lodMesh,
    materials: allResidentMaterials,
    setAerialTint: aerialTintSetter(allResidentMaterials),
    setAerialCityTint: aerialCityTintSetter(allResidentMaterials),
    steadyMaterials: steadyResidentMaterials,
    deferredMaterials: deferredResidentMaterials,
    setReflectionMode(active: boolean) {
      if (active === reflectionMode) return;
      reflectionMode = active;
      if (!mesh.visible) return;
      for (let i = 0; i < tileLods.length; i++) applyTileVisibility(tileLods[i]);
    },
    setDetailBox(box: Box | null) {
      detailBox.value.fromArray(box ?? [0, 0, 0, 0]);
      const vis = !(box && extent && box[0] <= extent[0] && box[1] <= extent[1] && box[2] >= extent[2] && box[3] >= extent[3]);
      mesh.visible = vis;
      lodMesh.visible = vis;
      if (vis) {
        for (const tl of tileLods) {
          tl.clipped = Boolean(
            box &&
              tl.bounds.min.x >= box[0] &&
              tl.bounds.min.z >= box[1] &&
              tl.bounds.max.x < box[2] &&
              tl.bounds.max.z < box[3],
          );
          for (const e of tl.near) updateCutoutMaterial(e, box);
          for (const e of tl.far) updateCutoutMaterial(e, box);
          applyTileVisibility(tl);
        }
      }
    },
    updateLod(eye: { x: number; y: number; z: number }, options?: VoxelCityLodOptions) {
      if (!mesh.visible) return;
      lodActive = true;
      const tier: QualityTier = options?.tier ?? 4;
      const focalPixels = options?.focalPixels ?? DEFAULT_FOCAL_PIXELS;
      const cx = Math.round(eye.x / 16);
      const cy = Math.round(eye.y / 16);
      const cz = Math.round(eye.z / 16);
      const rf = Math.round(focalPixels / 16);
      if (cx === lastResCellX && cy === lastResCellY && cz === lastResCellZ && tier === lastResTier && rf === lastResFocal) return;
      lastResCellX = cx;
      lastResCellY = cy;
      lastResCellZ = cz;
      lastResTier = tier;
      lastResFocal = rf;
      const budget = buildingLodBudgetForTier(tier);
      const groundY = options?.groundY ?? hf.height(eye.x, eye.z);
      const alt = Math.max(0, eye.y - groundY);
      for (let i = 0; i < tileLods.length; i++) {
        const tl = tileLods[i];
        const flat = tl.near[0];
        if (flat?.steady === flatMat) flat.mesh.geometry.setDrawRange(0, tier === 0 ? FLAT_SHELL_INDICES : Infinity);
        if (tl.clipped) continue;
        const dist3d = Math.hypot(tl.x - eye.x, tl.y - eye.y, tl.z - eye.z);
        tl.isFar = selectChunkFarLod(tl.isFar, dist3d, alt, focalPixels, budget, tl.far.length > 0);
        applyTileVisibility(tl);
      }
    },
    dispose() {
      mesh.traverse(o => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
      lodMesh.traverse(o => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
      for (const m of allResidentMaterials) m.dispose();
    },
  };
}
