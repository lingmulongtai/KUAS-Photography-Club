import * as THREE from 'three';
import { finishSteps, hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { CLASS, type BoxBuilding, type PolyBuilding } from '../buildings-data.ts';
import { hash1 } from '../util.ts';
import { inCampus, type Box } from '../geo.ts';
import { panoramaHouses, type PlacedHouse } from '../panorama-blocks.ts';
import { BUILT_GLSL } from '../building-occlusion.ts';
import { DetailList, boxDetails, detailMesh, polyDetails } from '../building-details.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from '../geometry-memory.ts';
import type { QualityTier } from '../adaptive-quality.ts';
import { SHADOW_LAYER } from '../shadow.ts';
import {
  DEFAULT_FOCAL_PIXELS,
  buildingLodBudgetForTier,
  classifyPolyForFarLod,
  mergeFarBlockHouses,
  selectChunkFarLod,
  selectDetailRadiiSq,
  selectRoofLod,
  simplifyFootprintRing,
  type RoofLod,
} from '../building-lod.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VOXEL_SHADE_GLSL, type VoxelLightRig } from './voxel-shader.ts';
import type { LinearRGB } from './voxel-types.ts';

/*
 * Option B Local-Orthogonal MagicaVoxel City:
 * - Preserves each building's real Kyoto street orientation (quantized to 0.5 deg) so diagonal
 *   streets never turn into jagged staircases, while every wall, eave, roof step, ridge cap,
 *   parapet, penthouse, and AC block is 100% strictly axis-aligned orthogonal voxels.
 * - Zero sloped roof triangles at ANY LOD:
 *     Near/Mid pitched: 7-step half-height kawara roof (0.50 m x 0.25 m = 26.6 deg Kyoto 5-sun pitch)
 *     Far pitched:      3-step orthogonal kawara roof (never diagonal slopes)
 *     Ultra-far box:    merged orthogonal block
 *     Flat/commercial:  1-voxel parapet wall, recessed rooftop terrace, penthouse & AC blocks
 * - Unified VOXEL_SHADE_GLSL shading + VoxelLightRig nocturnal pseudo-GI bounce + 0.50 m facade grid.
 */

const CHUNK = 1500;
/** Edge of one facade voxel block in metres (0.50 m). */
export const VOXEL_FACADE_STEP = 0.5;
/** Near/Mid pitched kawara step count (7 half-height steps: 0.50 m x 0.25 m = 26.6 deg). */
export const NEAR_ROOF_STEPS = 7;
/** Far pitched kawara step count (3 orthogonal steps, zero sloped triangles). */
export const FAR_ROOF_STEPS = 3;
/** Orientation quantization increment in radians (0.5 degrees). */
export const ANGLE_QUANT_RAD = Math.PI / 360;
/** Duration (seconds) of the screen-door dithered cross-fade between chunk LOD levels. */
const LOD_FADE_SECONDS = 0.28;
/** Size of the tiles facade details are modelled and shown in. */
const DETAIL_TILE = 400;
/** Walls run this far below the ground so buildings on slopes never float. */
const FOOTING = 6;

export interface VoxelCityLodOptions {
  tier?: QualityTier;
  focalPixels?: number;
  groundY?: number;
  dt?: number;
}

export type VoxelCityData = { boxes: BoxBuilding[]; polys: PolyBuilding[] };
export type VoxelCityPredicate = (b: BoxBuilding | PolyBuilding) => boolean;
export type PanoramaEye = { x: number; z: number };

/** Quantize building orientation to 0.5 degree increments (Option B local-orthogonal voxels). */
export function quantizeBuildingAngle(angle: number): number {
  return Math.round(angle / ANGLE_QUANT_RAD) * ANGLE_QUANT_RAD;
}

/** Inlined campus detailed-building predicate (matches campus.ts without extensionless imports). */
function isDetailedCampus(kind: number, h: number, x: number, z: number): boolean {
  const futureCenter = h >= 7 && x < -3838 && z < -759;
  return inCampus(x, z) && (futureCenter || ((kind & 3) === CLASS.sturdy && h >= 9 && x < -3680));
}

/** Tiny per-building lift & inset so overlapping neighbouring rectangles never z-fight. */
const separation = (seed: number) => ({
  lift: 0.06 + 0.42 * ((seed * 97.13) % 1),
  inset: 0.04 + 0.22 * ((seed * 57.71) % 1),
});

/** Format a linear RGB tuple as a GLSL vec3 literal. */
function glVec3(c: LinearRGB): string {
  return `vec3(${c[0].toFixed(4)}, ${c[1].toFixed(4)}, ${c[2].toFixed(4)})`;
}

/**
 * Determine authentic Kyoto voxel roof family and ridge height:
 * - Wooden machiya & houses: 26.6 deg 5-sun pitch (rh = 0.25 * d over half-span 0.5 * d -> 0.25/0.50).
 * - Large wooden halls (area > 260 m^2): hipped kawara roof.
 * - Sturdy/concrete/tall buildings: flat roof with recessed terrace, parapet, penthouse & AC blocks.
 */
export function voxelRoofFor(b: BoxBuilding): { type: 0 | 1 | 2; rh: number } {
  if (b.roof) return b.roof;
  if ((b.kind & 3) !== CLASS.wooden || b.h > 16) return { type: 0, rh: 0 };
  const area = b.w * b.d;
  if (area > 260) {
    return { type: 2, rh: Math.min(b.h * 0.55, b.d * 0.42) };
  }
  // 0.25 * d ridge height over 0.50 * d half-span = exact 0.25/0.50 (26.565 deg 5-sun Kyoto pitch)
  return { type: 1, rh: Math.min(Math.max(b.d * 0.25, 1.5), b.h * 0.45) };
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
 * Flat/modern/commercial voxel building unit shape:
 * - 4 outer walls rising to a crisp 1-voxel parapet wall
 * - Recessed rooftop terrace floor inside the parapet
 * - Rooftop mechanical penthouse block + 2 voxel AC unit blocks
 * - Clean stepped roofline cornice band
 * Every single face is strictly axis-aligned.
 */
export function createVoxelFlatShape(): THREE.InstancedBufferGeometry {
  const faces: VoxelUnitFace[] = [...WALL_FACES];

  // Recessed rooftop terrace (y = 1.0, inset by 1 voxel in VS via aPart = 1 & inner coords +/-0.4)
  // Using inner coordinate +/-0.4 to distinguish inner parapet perimeter from outer perimeter (+/-0.5)
  const IN = 0.4;
  const PTOP = 1.08; // decoded in VS to h + parapetH (0.50 m)
  const TBASE = 1.0; // decoded in VS to h (recessed terrace floor)

  // Terrace floor
  faces.push({
    pts: [[-IN, TBASE, -IN], [IN, TBASE, -IN], [IN, TBASE, IN], [-IN, TBASE, IN]],
    n: [0, 1, 0],
    role: 3,
    part: 1,
  });

  // 4 parapet top cap strips (between outer +/-0.5 and inner +/-IN at y = PTOP)
  faces.push(
    { pts: [[-0.5, PTOP, IN], [0.5, PTOP, IN], [0.5, PTOP, 0.5], [-0.5, PTOP, 0.5]], n: [0, 1, 0], role: 6, part: 1 },
    { pts: [[-0.5, PTOP, -0.5], [0.5, PTOP, -0.5], [0.5, PTOP, -IN], [-0.5, PTOP, -IN]], n: [0, 1, 0], role: 6, part: 1 },
    { pts: [[IN, PTOP, -IN], [0.5, PTOP, -IN], [0.5, PTOP, IN], [IN, PTOP, IN]], n: [0, 1, 0], role: 6, part: 1 },
    { pts: [[-0.5, PTOP, -IN], [-IN, PTOP, -IN], [-IN, PTOP, IN], [-0.5, PTOP, IN]], n: [0, 1, 0], role: 6, part: 1 },
  );

  // 4 inner parapet walls facing inward across the recessed terrace
  faces.push(
    { pts: [[IN, TBASE, IN], [-IN, TBASE, IN], [-IN, PTOP, IN], [IN, PTOP, IN]], n: [0, 0, -1], role: 6, part: 1 },
    { pts: [[-IN, TBASE, -IN], [IN, TBASE, -IN], [IN, PTOP, -IN], [-IN, PTOP, -IN]], n: [0, 0, 1], role: 6, part: 1 },
    { pts: [[IN, TBASE, -IN], [IN, TBASE, IN], [IN, PTOP, IN], [IN, PTOP, -IN]], n: [-1, 0, 0], role: 6, part: 1 },
    { pts: [[-IN, TBASE, IN], [-IN, TBASE, -IN], [-IN, PTOP, -IN], [-IN, PTOP, IN]], n: [1, 0, 0], role: 6, part: 1 },
  );

  // Rooftop mechanical penthouse block (unit cube in [-0.5..0.5] x [0..1] x [-0.5..0.5], decoded in VS via aPart = 2)
  pushTopBlockFaces(faces, -0.5, 0.5, 0, 1, -0.5, 0.5, 6, 2);

  // Two voxel AC unit blocks sitting on the terrace (decoded in VS via aPart = 3 and aPart = 4)
  pushTopBlockFaces(faces, -0.5, 0.5, 0, 1, -0.5, 0.5, 7, 3);
  pushTopBlockFaces(faces, -0.5, 0.5, 0, 1, -0.5, 0.5, 7, 4);

  // Stepped cornice ledge band jutting slightly proud near top of walls (aPart = 5)
  const C0 = 0.96, C1 = 1.0;
  faces.push(
    { pts: [[-0.5, C0, 0.5], [0.5, C0, 0.5], [0.5, C1, 0.5], [-0.5, C1, 0.5]], n: [0, 0, 1], role: 6, part: 5 },
    { pts: [[0.5, C0, -0.5], [-0.5, C0, -0.5], [-0.5, C1, -0.5], [0.5, C1, -0.5]], n: [0, 0, -1], role: 6, part: 5 },
    { pts: [[0.5, C0, 0.5], [0.5, C0, -0.5], [0.5, C1, -0.5], [0.5, C1, 0.5]], n: [1, 0, 0], role: 6, part: 5 },
    { pts: [[-0.5, C0, -0.5], [-0.5, C0, 0.5], [-0.5, C1, 0.5], [-0.5, C1, -0.5]], n: [-1, 0, 0], role: 6, part: 5 },
  );

  return buildVoxelUnitShape(faces);
}

/**
 * Stepped orthogonal kawara voxel roof unit shape (ZERO sloped faces!).
 * - `steps = 7` (`NEAR_ROOF_STEPS`): authentic 7-step half-height Kyoto kawara roof (0.50 m x 0.25 m = 26.6 deg)
 * - `steps = 3` (`FAR_ROOF_STEPS`): crisp 3-step orthogonal far LOD roof
 * Includes overhanging eaves with dark wooden soffit, wooden gable fascia, and raised dark ridge cap (`tileRidge`).
 */
export function createVoxelPitchedShape(steps: number): THREE.InstancedBufferGeometry {
  const N = Math.max(2, Math.floor(steps));
  const faces: VoxelUnitFace[] = [...WALL_FACES];

  for (let k = 0; k < N; k++) {
    const w = 0.5 * (1 - k / N);
    const inner = k < N - 1 ? 0.5 * (1 - (k + 1) / N) : 0;
    const y0 = 1 + k / N;
    const y1 = 1 + (k + 1) / N;

    // Long-side horizontal treads (+Z and -Z)
    faces.push({ pts: [[-0.5, y1, inner], [0.5, y1, inner], [0.5, y1, w], [-0.5, y1, w]], n: [0, 1, 0], role: 1, level: w, step: k });
    faces.push({ pts: [[-0.5, y1, -w], [0.5, y1, -w], [0.5, y1, -inner], [-0.5, y1, -inner]], n: [0, 1, 0], role: 1, level: w, step: k });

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
  }

  // Overhanging eaves dark wooden soffit underside (closes bottom of k=0 eaves overhang watertightly)
  faces.push({
    pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]],
    n: [0, -1, 0],
    role: 5,
    level: 0.5,
    part: 1,
    step: 0,
  });

  // Raised dark kawara ridge cap block (棟瓦, role = 4, part = 2) sitting crisply atop the apex
  pushTopBlockFaces(faces, -0.5, 0.5, 2.0, 2.15, -0.5, 0.5, 4, 2, N);

  return buildVoxelUnitShape(faces);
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
    uVoxelToneAmp: { value: 0.048 },
    uVoxelHueAmp: { value: 0.018 },
    uVoxelSeamStrength: { value: 0.92 },
    uVoxelSnowEnable: { value: 1 },
    uRoofSteps: { value: overrides.roofSteps ?? 0 },
    uFlatShape: { value: overrides.flatShape ? 1 : 0 },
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

/**
 * Instanced Option B local-orthogonal vertex shader.
 * Preserves strictly orthogonal local normals (`vNormalL = face`, rotated around Y only by `iRot`).
 */
const VOXEL_INST_VS = /* glsl */ `
  attribute float iSlot;
  uniform sampler2D uNearby;
  uniform vec4 uDetail;
  uniform vec3 uSunDir;
  uniform float uRoofSteps;
  uniform float uFlatShape;
  uniform float uBlockOverview;
  uniform float uBlockOverviewShadow;
  uniform float uFarBox;
  uniform float uDistrictHouses;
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
  varying vec2 vWall;
  varying float vStep;
  varying vec4 vAux;      // x: localZ/halfD for gable fascia, y: block AO hint, z: localY, w: hip
  flat varying vec4 vInfo;

  void main() {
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
    float seed = iMeta.y;
    float roof = iMeta.z;
    float rh = iMeta.w;
    float hip = step(1.5, roof);
    float eave = roof > .5 ? h - rh * .5 : h;
    float y = 0.;
    vec2 xz = p.xz * vec2(w, d);
    float aoHint = 1.;
    float role = aRole;
    float gableRim = 0.;

    if (uRoofSteps > .5) {
      // Strictly orthogonal N-step kawara roof (N = 7 near/mid, N = 3 far)
      float ohZ = min(.50, d * .075);
      float ohX = min(.42, d * .06) * (1. - hip);
      if (aRole > 3.5 && aRole < 4.5) {
        // Raised dark kawara ridge cap (role = 4, part = 2)
        float halfRidgeX = max(w * .5 - hip * d * .42, .45) + ohX * .35;
        float halfRidgeZ = min(.25, max(.16, d * .045));
        xz.x = sign(p.x) * halfRidgeX;
        xz.y = sign(p.z) * halfRidgeZ;
        y = eave + rh + (p.y > 2.05 ? .28 : 0.);
      } else if (aRole > 4.5 && aRole < 5.5) {
        // Wooden eaves soffit underside (role = 5, part = 1)
        y = eave;
        xz.x = sign(p.x) * (w * .5 + ohX);
        xz.y = sign(p.z) * (d * .5 + ohZ);
        aoHint = .58;
      } else if (aRole > .5) {
        y = eave + max(p.y - 1., 0.) * rh;
        float lv = aLevel - (abs(p.x) < .4 ? .5 / uRoofSteps : 0.);
        float halfLen = max(w * .5 - hip * (.5 - lv) * d, min(w * .5, lv * d));
        xz.x = sign(p.x) * (halfLen + ohX);
        // Eaves course (k = 0) overhangs the walls on Z as well
        float isEaveCourse = step(.49, aLevel);
        xz.y += sign(p.z) * step(.49, abs(p.z)) * ohZ * isEaveCourse;
        if (aRole > 1.5 && aRole < 2.5) {
          if (hip > .5) {
            role = 1.;
          } else {
            // Distance from outer stepped edge of this gable course for wooden fascia trim
            float edgeDist = max(0., aLevel * d - abs(xz.y));
            gableRim = 1. - smoothstep(.22, .46, edgeDist);
          }
        }
      } else {
        // Vertical walls below eaves
        y = p.y < .5 ? -${FOOTING.toFixed(1)} : eave;
      }
    } else if (uFlatShape > .5) {
      // Flat/modern/commercial building: 1-voxel parapet, recessed terrace, penthouse & AC blocks
      float hasParapet = step(4.8, h) * step(3.5, min(w, d));
      float parapetH = .50 * hasParapet;
      float insetW = min(.50, w * .18);
      float insetD = min(.50, d * .18);

      if (aPart < .5) {
        // Outer walls rise to parapet top
        y = p.y < .5 ? -${FOOTING.toFixed(1)} : (h + parapetH);
      } else if (aPart < 1.5) {
        // Parapet top rim, inner parapet walls, and recessed terrace floor
        float ix = abs(p.x) < .45 ? sign(p.x) * max(.25, w * .5 - insetW) : sign(p.x) * (w * .5);
        float iz = abs(p.z) < .45 ? sign(p.z) * max(.25, d * .5 - insetD) : sign(p.z) * (d * .5);
        xz = vec2(ix, iz);
        y = p.y > 1.04 ? (h + parapetH) : h;
        if (aRole > 2.5 && aRole < 3.5) aoHint = .86;
      } else if (aPart < 2.5) {
        // Mechanical rooftop penthouse block
        float showPH = step(7.0, h) * step(6.0, w) * step(5.0, d) * step(.28, fract(seed * 17.3));
        float pw = clamp(floor(w * .28 * 2.) * .5, 1.5, 5.0) * showPH;
        float pd = clamp(floor(d * .28 * 2.) * .5, 1.5, 4.5) * showPH;
        float ph = (1.5 + floor(fract(seed * 41.7) * 3.) * .5) * showPH;
        float ox = (fract(seed * 23.1) - .5) * max(0., w - insetW * 2. - pw - 1.2);
        float oz = (fract(seed * 59.3) - .5) * max(0., d - insetD * 2. - pd - 1.2);
        xz = vec2(ox + p.x * pw, oz + p.z * pd);
        y = h + p.y * ph;
      } else if (aPart < 4.5) {
        // Two voxel AC unit blocks on the recessed terrace
        float idx = aPart > 3.5 ? 1. : 0.;
        float showAC = step(5.0, h) * step(5.0, w) * step(4.0, d) * step(.22, fract(seed * 31.7 + idx * .41));
        float aw = 1.0 * showAC;
        float ad = 0.5 * showAC;
        float ah = 0.5 * showAC;
        float ox = (fract(seed * 67.1 + idx * .37) - .5) * max(0., w - insetW * 2. - 2.0);
        float oz = (fract(seed * 83.9 + idx * .53) - .5) * max(0., d - insetD * 2. - 1.5);
        xz = vec2(ox + p.x * aw, oz + p.z * ad);
        y = h + p.y * ah;
      } else {
        // Clean stepped cornice rim near roofline (part = 5)
        float showCornice = hasParapet * step(8.5, h);
        float outOff = .22 * showCornice;
        xz = vec2(sign(p.x) * (w * .5 + outOff), sign(p.z) * (d * .5 + outOff));
        y = p.y > .98 ? (h + parapetH) : (h + parapetH - .45 * showCornice);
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
    vWorld = world;
    vNormalL = face;
    vNormalW = normalize(vec3(wn.x, face.y, wn.y));

    float along = abs(face.x) > .5 ? xz.y + 31. * sign(face.x) : xz.x + 17. * sign(face.z);
    vWall = abs(face.y) > .5 ? xz : vec2(along, y);
    vStep = aStep;
    vAux = vec4(gableRim, aoHint, y, hip);
    vInfo = vec4(iMeta.x, seed, h, role);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.);
  }
`;

/** Extruded outlines: orthogonal vertical walls + flat roof in world metres. */
const VOXEL_POLY_VS = /* glsl */ `
  attribute vec2 aWall;
  attribute vec4 aInfo;   // kind, seed, height, role
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec2 vWall;
  varying float vStep;
  varying vec4 vAux;
  flat varying vec4 vInfo;

  void main() {
    vWorld = position;
    vNormalW = normal;
    // Map horizontal poly normals onto crisp local orthogonal face contrast
    vNormalL = abs(normal.y) > .5 ? vec3(0., sign(normal.y), 0.) : (abs(normal.x) >= abs(normal.z) ? vec3(sign(normal.x), 0., 0.) : vec3(0., 0., sign(normal.z)));
    vWall = aWall;
    vStep = 0.;
    vAux = vec4(0., 1., aWall.y, 0.);
    vInfo = aInfo;
    gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.);
  }
`;

/**
 * Unified MagicaVoxel Building Fragment Shader:
 * - Quantizes walls to 0.50 m voxel cells with recessed 2x3 voxel window pockets
 * - Kyoto machiya wooden koshi lattice + plaster / juraku walls + glowing commercial shopfronts
 * - Alternating +/-6% kawara tile courses + dark ridge cap + wooden eaves/gable fascia
 * - Uses VOXEL_SHADE_GLSL (`shadeVoxelSurface`) + VoxelLightRig nocturnal pseudo-GI
 * - Strictly keeps fwidth() and sunShadow() in uniform control flow before any discard/branch!
 */
export const VOXEL_BUILDING_FS = /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${BUILT_GLSL}
  ${VOXEL_SHADE_GLSL}

  uniform float uRegionalOverview;
  uniform vec4 uDetailBox;
  uniform float uLodCut;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec2 vWall;
  varying float vStep;
  varying vec4 vAux;
  flat varying vec4 vInfo;

  vec3 vPick4(float r, vec3 a, vec3 b, vec3 c, vec3 d) {
    return r < .25 ? a : r < .5 ? b : r < .75 ? c : d;
  }

  void main() {
    // 1. Uniform-control-flow derivatives and shadow sampling BEFORE any discard or branch.
    vec3 n = normalize(vNormalW);
    vec3 nLoc = normalize(vNormalL);
    vec2 voxelUv = vWall / ${VOXEL_FACADE_STEP.toFixed(2)};
    vec2 fwv = fwidth(voxelUv);
    float fw = max(fwv.x, fwv.y);
    float sh = sunShadow(vWorld, n);

    if (uRegionalOverview > .5 && all(greaterThanEqual(vWorld.xz, uDetailBox.xy)) && all(lessThan(vWorld.xz, uDetailBox.zw))) discard;
    if (vInfo.x > 767.5 && uCampusDetail > .5) discard;
    if (uLodCut != 0.) {
      vec2 bp = mod(floor(gl_FragCoord.xy), 4.);
      int bi = int(bp.y) * 4 + int(bp.x);
      float bayer = (bi == 0 ? .5 : bi == 1 ? 8.5 : bi == 2 ? 2.5 : bi == 3 ? 10.5
                   : bi == 4 ? 12.5 : bi == 5 ? 4.5 : bi == 6 ? 14.5 : bi == 7 ? 6.5
                   : bi == 8 ? 3.5 : bi == 9 ? 11.5 : bi == 10 ? 1.5 : bi == 11 ? 9.5
                   : bi == 12 ? 15.5 : bi == 13 ? 7.5 : bi == 14 ? 13.5 : 5.5) / 16.;
      if (uLodCut > 0. ? bayer > 1. - uLodCut : bayer <= -uLodCut) discard;
    }

    // Palette constants synchronized with VOXEL_PALETTE
    const vec3 C_WOOD_PALE    = ${glVec3(VOXEL_PALETTE.woodPale)};
    const vec3 C_WOOD_CEDAR   = ${glVec3(VOXEL_PALETTE.woodCedar)};
    const vec3 C_WOOD_AGED    = ${glVec3(VOXEL_PALETTE.woodAged)};
    const vec3 C_WOOD_CHARRED = ${glVec3(VOXEL_PALETTE.woodCharred)};
    const vec3 C_TILE_HI      = ${glVec3(VOXEL_PALETTE.tileHighlight)};
    const vec3 C_TILE_BASE    = ${glVec3(VOXEL_PALETTE.tileBase)};
    const vec3 C_TILE_BLUE    = ${glVec3(VOXEL_PALETTE.tileBlue)};
    const vec3 C_TILE_RIDGE   = ${glVec3(VOXEL_PALETTE.tileRidge)};
    const vec3 C_BARK_ROOF    = ${glVec3(VOXEL_PALETTE.barkRoof)};
    const vec3 C_PLASTER      = ${glVec3(VOXEL_PALETTE.plaster)};
    const vec3 C_PLASTER_AGED = ${glVec3(VOXEL_PALETTE.plasterAged)};
    const vec3 C_JURAKU       = ${glVec3(VOXEL_PALETTE.jurakuWall)};
    const vec3 C_CONC_LIGHT   = ${glVec3(VOXEL_PALETTE.concreteLight)};
    const vec3 C_CONC_MID     = ${glVec3(VOXEL_PALETTE.concreteMid)};
    const vec3 C_CONC_DARK    = ${glVec3(VOXEL_PALETTE.concreteDark)};
    const vec3 C_WIN_DAY      = ${glVec3(VOXEL_PALETTE.windowGlassDay)};
    const vec3 C_WIN_WARM     = ${glVec3(VOXEL_PALETTE.windowWarm)};

    float campus = step(255.5, vInfo.x) * uHighlight;
    float code = floor(vInfo.x + .5);
    float kind = mod(code, 256.);
    float cls = mod(kind, 4.);
    float use = floor(kind / 4. + .01);
    float seed = vInfo.y;
    float H = vInfo.z;
    float role = floor(vInfo.w + .5);
    float r1 = fract(seed * 13.17);
    float r2 = fract(seed * 71.31);
    float r3 = fract(seed * 29.53);
    bool wooden = cls < .5;

    vec2 vcell = floor(voxelUv);
    float ao = vAux.y;
    float signedEmit = 0.;
    vec3 albedo = C_PLASTER;

    // Alley ambient occlusion at lower elevations
    float alleyOcc = smoothstep(.15, .65, builtAt(vWorld.xz, 30.)) * (1. - smoothstep(1., 11., vWall.y));
    ao *= 1. - .34 * alleyOcc;

    // Shared facade wall tone (reused for walls, gables, parapets, penthouses)
    vec3 baseWall = wooden
      ? vPick4(r1, C_PLASTER, C_PLASTER_AGED, C_JURAKU, C_WOOD_AGED)
      : vPick4(r1, C_CONC_LIGHT, C_PLASTER_AGED, C_CONC_MID, mix(C_CONC_DARK, C_CONC_MID, .55));
    baseWall *= .92 + .16 * r2;

    if (role > .5 && role < 1.5) {
      // Stepped kawara roof tiles with alternating +/-6% course brightness
      vec3 tileCol = vPick4(r1, C_TILE_BASE, C_TILE_BLUE, mix(C_TILE_BASE, C_TILE_HI, .55), mix(C_TILE_BASE, C_BARK_ROOF, .45));
      float courseOdd = mod(floor(vStep + .5), 2.);
      float courseShift = courseOdd > .5 ? 1.06 : 0.94;
      // Subtle tile rib banding along the eaves
      float ribFade = 1. - smoothstep(.35, 1.1, fw);
      float rib = mix(1., mod(vcell.x, 2.) > .5 ? 1.04 : 0.95, ribFade * .65);
      albedo = tileCol * courseShift * rib;
      // Risers tuck slightly darker beneath overhanging course lip for deep MagicaVoxel stair readability
      ao *= nLoc.y > .5 ? 1.0 : .78;
    } else if (role > 3.5 && role < 4.5) {
      // Dark kawara ridge cap block (tileRidge)
      albedo = C_TILE_RIDGE;
      ao *= nLoc.y > .5 ? 1.0 : .86;
    } else if (role > 4.5 && role < 5.5) {
      // Overhanging wooden eaves soffit
      albedo = r3 > .45 ? C_WOOD_CHARRED : C_WOOD_CEDAR;
      ao *= .58;
    } else if (role > 2.5 && role < 3.5) {
      // Recessed flat rooftop terrace floor
      vec3 roofBase = vPick4(r1, C_CONC_MID, C_CONC_DARK, mix(C_CONC_MID, C_PLASTER_AGED, .35), mix(C_CONC_MID, C_TILE_BASE, .3));
      float tileGrid = mod(vcell.x + vcell.y, 2.) > .5 ? 1.03 : 0.97;
      albedo = roofBase * mix(1., tileGrid, 1. - smoothstep(.4, 1.2, fw));
      ao *= .84;
    } else if (role > 5.5 && role < 6.5) {
      // Flat roof parapet wall, mechanical penthouse, and cornice ledges
      albedo = mix(baseWall, C_CONC_LIGHT, .35);
      if (nLoc.y > .5) albedo *= 1.06;
    } else if (role > 6.5) {
      // Rooftop voxel AC unit blocks
      albedo = mix(C_PLASTER, C_CONC_LIGHT, .5);
      if (abs(nLoc.z) > .5 && mod(vcell.x, 2.) < .5) {
        albedo = C_CONC_DARK;
        ao *= .72;
      }
    } else if (role > 1.5 && role < 2.5) {
      // Stepped gable end wall: dark wooden gable fascia rim around plaster/cedar triangle
      vec3 fascia = r3 > .42 ? C_WOOD_CHARRED : C_WOOD_CEDAR;
      albedo = mix(baseWall, fascia, vAux.x);
      ao *= mix(.96, .76, vAux.x);
    } else {
      // Main facade wall quantized strictly on 0.50 m voxel blocks (vcell = floor(vWall / 0.5))
      albedo = baseWall;
      float vy = vWall.y;

      // Vertical architectural massing: subtle plinth & upper brightness
      float hNorm = clamp(vy / max(H, 4.), 0., 1.);
      albedo *= mix(.86, 1.05, hNorm);

      // Quantized bay dimensions in 0.50 m voxel cells
      float bayW = wooden ? 4. : (use == 2. ? 6. : 5.);
      float floorCells = wooden ? 6. : (use == 4. || H > 26. ? 7. : 6.);
      vec2 bayId = floor(vec2(vcell.x / bayW, max(0., vcell.y) / floorCells));
      float bx = mod(vcell.x, bayW);
      if (bx < 0.) bx += bayW;
      float by = mod(max(0., vcell.y), floorCells);

      bool isGroundFloor = vy >= 0. && vy < (floorCells * ${VOXEL_FACADE_STEP.toFixed(2)});
      bool commercialFront = (use == 3. || use == 5.) || (!wooden && H >= 7. && fract(seed * 11.37) > .38);

      // Floor slab ledge stripe & structural corner/bay timber or concrete ribs
      float isSlabBand = step(by, .5) * step(1.5, vy);
      if (isSlabBand > .5) {
        albedo = wooden ? C_WOOD_AGED : mix(albedo, C_CONC_DARK, .25);
        ao *= .88;
      }

      if (wooden && isGroundFloor) {
        // Authentic Kyoto machiya ground floor: dark cedar/charred wood + vertical koshi (格子) lattice
        vec3 timber = r3 > .42 ? C_WOOD_CHARRED : C_WOOD_CEDAR;
        albedo = timber;
        bool inKoshiBand = by >= 1. && by <= 4. && bx >= 1. && bx <= (bayW - 1.5);
        if (inKoshiBand) {
          float slat = mod(vcell.x, 2.);
          if (slat < .5) {
            // Vertical cedar lattice bar
            albedo = mix(C_WOOD_CEDAR, C_WOOD_AGED, .45);
            ao *= .82;
          } else {
            // Recessed shoji / interior behind koshi lattice
            float litShop = step(.36, hash12(vec2(bayId.x, seed * 19.3))) * step(.15, max(uLit, .28));
            albedo = mix(C_WIN_DAY * .85, C_WIN_WARM, litShop * smoothstep(.05, .35, uCity));
            signedEmit = litShop * .92;
            ao *= .54;
          }
        }
      } else if (commercialFront && isGroundFloor) {
        // Urban commercial storefront: wide glowing shopfront window + crisp dark frame & awning lintel
        bool inShopGlass = by >= 1. && by <= 4. && bx >= 1. && bx < (bayW - .5);
        bool isAwning = by >= 5.;
        if (isAwning) {
          albedo = r3 > .5 ? C_WOOD_CEDAR : C_CONC_DARK;
          ao *= .74;
        } else if (inShopGlass) {
          float shopOn = step(.22, fract(seed * 17.7 + bayId.x * .13));
          albedo = mix(C_WIN_DAY, C_WIN_WARM, shopOn * smoothstep(.05, .35, uCity));
          signedEmit = shopOn * 1.15;
          ao *= by >= 3.5 ? .46 : .58;
        } else {
          albedo = mix(C_CONC_DARK, C_WOOD_AGED, wooden ? .7 : .15);
        }
      } else {
        // Standard floors: crisp recessed 2x3 voxel window pockets (1.0 m x 1.5 m)
        bool inWinX = bx >= 1. && bx <= 2.5;
        bool inWinY = by >= 2. && by <= 4.5;
        float topClear = step((bayId.y + 1.) * floorCells * ${VOXEL_FACADE_STEP.toFixed(2)}, H - .35);
        float winExists = topClear * step(.5, vy);
        if (wooden) {
          // Machiya upper floor: plaster/juraku infill with vertical timber pillars + selective windows
          if (bx < .5) albedo = C_WOOD_AGED;
          winExists *= step(.34, hash12(bayId + seed * 7.3));
        }

        if (inWinX && inWinY && winExists > .5) {
          // Recessed voxel window pocket: deep lintel shadow at top row (by == 4), dark reflective glass by day
          ao *= by >= 3.5 ? .45 : .58;
          float paneJitter = .88 + .24 * hash12(bayId + seed * 19.3);
          vec3 dayGlass = C_WIN_DAY * paneJitter;
          // Crisp sky tint on upper glass voxels by day
          float skyHint = smoothstep(-.1, .5, uSunDir.y) * (1. - uCity);
          dayGlass += mix(uHorizon, uMid, .45) * (.045 * skyHint);

          // Night window glow modulated by uCity & uLit (via shadeVoxelSurface signedEmit)
          float awake = step(.16, fract(seed * 5.31));
          float urbanTall = smoothstep(14., 38., H);
          float effLit = max(uLit, .22);
          float rate = effLit * (wooden ? .46 : (.54 + .20 * urbanTall)) * (use == 4. ? 1.15 : 1.) * awake;
          // Multi-scale window-cluster LOD so distant skylines sparkle cleanly without shimmer
          float lod = clamp(log2(max(fw * .45, 1.)), 0., 3.);
          vec2 k0 = vec2(exp2(floor(lod)), 1.);
          float litRoom = step(hash12(floor(bayId / k0) * vec2(1.7, 3.1) + seed * 31.3), rate);
          float coolOffice = (!wooden && (use == 4. || urbanTall > .5) && hash12(bayId + seed * 4.7) > .52) ? 1. : 0.;
          vec3 glowCol = mix(C_WIN_WARM, vec3(.95, .86, .74), coolOffice * .68);
          float nightBlend = smoothstep(.05, .40, uCity) * litRoom;
          albedo = mix(dayGlass, glowCol, nightBlend);
          signedEmit = litRoom * (wooden ? .98 : 1.05);
        }
      }
    }

    // Campus focus highlight (exact match with buildings.ts)
    if (campus > 0.) {
      albedo = mix(albedo, vec3(.62, .66, .66), campus * .55);
      float roofline = smoothstep(H - 1.2, H - .2, vWall.y) * (role < .5 ? 1. : 0.);
      if (roofline > .25) {
        albedo = vec3(.39, .86, .90);
        signedEmit = -(1.2 + 1.5 * uCity) * campus;
      }
    }

    // Attenuate distant building window emission so overview night skylines sparkle crisply without bloom fog.
    if (signedEmit > .001) {
      float camDist = length(vWorld - cameraPosition);
      signedEmit *= mix(1.0, .42, smoothstep(420., 2600., camDist));
    }

    vec3 col = shadeVoxelSurface(albedo, vWorld, n, nLoc, voxelUv, ao, signedEmit, sh, fw, fwv);
    gl_FragColor = vec4(col, 1.);
  }
`;

const VOXEL_DEPTH_FS = /* glsl */ `
  #include <packing>
  uniform float uCampusDetail;
  flat varying vec4 vInfo;
  void main() {
    if (vInfo.x > 767.5 && uCampusDetail > .5) discard;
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
    vWorld = world;
    vNormalL = normal;
    vNormalW = normalize(vec3(wn.x, normal.y, wn.y));
    vFace = abs(normal.y) > .5 ? lp.xz : abs(normal.x) > .5 ? vec2(lp.z, world.y) : vec2(lp.x, world.y);
    vAbove = world.y - iBase;
    vInfo = iMeta;
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.);
  }
`;

const VOXEL_DETAIL_FS = /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${BUILT_GLSL}
  ${VOXEL_SHADE_GLSL}

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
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
    float r1 = fract(seed * 13.17);
    vec3 wall = r1 < .33 ? ${glVec3(VOXEL_PALETTE.concreteLight)} : r1 < .66 ? ${glVec3(VOXEL_PALETTE.plasterAged)} : ${glVec3(VOXEL_PALETTE.concreteMid)};

    vec3 albedo = wall;
    float signedEmit = 0.;
    float ao = nLoc.y < -.5 ? .58 : 1.;

    if (part > 4.5 && part < 5.5) {
      // Rooftop aviation beacon block (blinking red at night)
      albedo = ${glVec3(VOXEL_PALETTE.navRed)};
      signedEmit = (.35 + 2.2 * step(.55, fract(uTime * .5 + seed * 3.)));
    } else if (part > 1.5 && part < 2.5) {
      // AC unit
      albedo = ${glVec3(VOXEL_PALETTE.plaster)};
    } else if (part > 2.5 && part < 3.5) {
      // Water tank
      albedo = ${glVec3(VOXEL_PALETTE.vendingWhite)};
    } else if (part > 6.5) {
      // Steel cabinet / duct
      albedo = ${glVec3(VOXEL_PALETTE.concreteMid)};
    } else if (part > .5 && part < 1.5) {
      // Balcony parapet
      albedo = mix(wall, ${glVec3(VOXEL_PALETTE.plaster)}, .45);
    }

    float alley = smoothstep(.15, .65, builtAt(vWorld.xz, 30.)) * (1. - smoothstep(1., 11., vAbove));
    ao *= 1. - .34 * alley;

    // Attenuate distant building window emission so overview night skylines sparkle crisply without bloom fog.
    if (signedEmit > .001) {
      float camDist = length(vWorld - cameraPosition);
      signedEmit *= mix(1.0, .42, smoothstep(420., 2600., camDist));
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
      uVoxelSeamStrength: { value: 0.85 },
      uVoxelSnowEnable: { value: 1 },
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
    if (i && i % 512 === 0) yield;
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

function instanced(
  shape: THREE.InstancedBufferGeometry,
  list: PlacedHouse[],
  pitched: boolean,
  releaseBuffers = true,
) {
  return finishSteps(instancedSteps(shape, list, pitched, releaseBuffers));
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

function bindLodFade(mesh: THREE.Mesh, mat: THREE.ShaderMaterial) {
  mesh.userData.lodFade = 1;
  mesh.onBeforeRender = (_r, _s, _c, _g, activeMat) => {
    if (activeMat !== mat) return;
    const fade = (mesh.userData.lodFade as number | undefined) ?? 1;
    const cut = fade >= 0.999 ? 0 : fade >= 0 ? 1 - fade : fade;
    const u = mat.uniforms.uLodCut;
    if (u && u.value !== cut) {
      u.value = cut;
      mat.uniformsNeedUpdate = true;
    }
  };
  mesh.onAfterRender = (_r, _s, _c, _g, activeMat) => {
    if (activeMat !== mat) return;
    const u = mat.uniforms.uLodCut;
    if (u && u.value !== 0) {
      u.value = 0;
      mat.uniformsNeedUpdate = true;
    }
  };
}

function splitPolysForFarLod(
  polys: readonly { p: PolyBuilding; y: number; seed: number }[],
): { compactBoxes: PlacedHouse[]; complexPolys: { p: PolyBuilding; y: number; seed: number }[] } {
  const compactBoxes: PlacedHouse[] = [];
  const complexPolys: { p: PolyBuilding; y: number; seed: number }[] = [];
  for (const entry of polys) {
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

function* extrudedSteps(
  list: { p: PolyBuilding; y: number; seed: number }[],
  keepForPanorama = false,
) {
  const capacity = list.reduce((n, { p }) => n + (6 * p.ring.length) / 2 + 3 * Math.max(0, p.ring.length / 2 - 2), 0);
  const pos = new Float32Array(3 * capacity);
  const nrm = new Float32Array(3 * capacity);
  const wall = new Float32Array(2 * capacity);
  const info = new Float32Array(4 * capacity);
  let count = 0;
  let pointsSinceYield = 0;

  const tri = (
    ax: number, ay: number, az: number, au: number, av: number,
    bx: number, by: number, bz: number, bu: number, bv: number,
    cx: number, cy: number, cz: number, cu: number, cv: number,
    nx: number, ny: number, nz: number,
    i0: number, i1: number, i2: number, i3: number,
  ) => {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const dot = (aby * acz - abz * acy) * nx + (abz * acx - abx * acz) * ny + (abx * acy - aby * acx) * nz;
    const flip = dot < 0;
    const p1x = flip ? cx : bx, p1y = flip ? cy : by, p1z = flip ? cz : bz, p1u = flip ? cu : bu, p1v = flip ? cv : bv;
    const p2x = flip ? bx : cx, p2y = flip ? by : cy, p2z = flip ? bz : cz, p2u = flip ? bu : cu, p2v = flip ? bv : cv;
    const o3 = count * 3, o2 = count * 2, o4 = count * 4;
    pos[o3] = ax; pos[o3 + 1] = ay; pos[o3 + 2] = az;
    pos[o3 + 3] = p1x; pos[o3 + 4] = p1y; pos[o3 + 5] = p1z;
    pos[o3 + 6] = p2x; pos[o3 + 7] = p2y; pos[o3 + 8] = p2z;
    nrm[o3] = nx; nrm[o3 + 1] = ny; nrm[o3 + 2] = nz;
    nrm[o3 + 3] = nx; nrm[o3 + 4] = ny; nrm[o3 + 5] = nz;
    nrm[o3 + 6] = nx; nrm[o3 + 7] = ny; nrm[o3 + 8] = nz;
    wall[o2] = au; wall[o2 + 1] = av;
    wall[o2 + 2] = p1u; wall[o2 + 3] = p1v;
    wall[o2 + 4] = p2u; wall[o2 + 5] = p2v;
    info[o4] = i0; info[o4 + 1] = i1; info[o4 + 2] = i2; info[o4 + 3] = i3;
    info[o4 + 4] = i0; info[o4 + 5] = i1; info[o4 + 6] = i2; info[o4 + 7] = i3;
    info[o4 + 8] = i0; info[o4 + 9] = i1; info[o4 + 10] = i2; info[o4 + 11] = i3;
    count += 3;
  };

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const { p, y, seed } of list) {
    const r = p.ring;
    const m = r.length / 2;
    if (pointsSinceYield >= 256) { yield; pointsSinceYield = 0; }
    pointsSinceYield += m;
    const top = y + p.h + separation(seed).lift;
    const bottom = y - FOOTING;
    let area = 0;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      area += r[i * 2] * r[j * 2 + 1] - r[j * 2] * r[i * 2 + 1];
    }
    const out = area >= 0 ? 1 : -1;
    let along = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < m; i++) { cx += r[i * 2]; cz += r[i * 2 + 1]; }
    cx /= m; cz /= m;
    const campus = inCampus(cx, cz) ? 256 + (isDetailedCampus(p.kind, p.h, cx, cz) ? 512 : 0) : 0;
    const i0 = p.kind + campus, i1 = seed, i2 = p.h;
    if (bottom < minY) minY = bottom;
    if (top > maxY) maxY = top;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ax = r[i * 2], az = r[i * 2 + 1], bx = r[j * 2], bz = r[j * 2 + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const nx = (out * (bz - az)) / len, nz = (-out * (bx - ax)) / len;
      const u0 = along, u1 = along + len;
      tri(ax, bottom, az, u0, -FOOTING, bx, bottom, bz, u1, -FOOTING, bx, top, bz, u1, p.h, nx, 0, nz, i0, i1, i2, 0);
      tri(ax, bottom, az, u0, -FOOTING, bx, top, bz, u1, p.h, ax, top, az, u0, p.h, nx, 0, nz, i0, i1, i2, 0);
      along = u1;
      if (ax < minX) minX = ax; if (ax > maxX) maxX = ax;
      if (az < minZ) minZ = az; if (az > maxZ) maxZ = az;
    }
    const contour: THREE.Vector2[] = new Array(m);
    for (let i = 0; i < m; i++) contour[i] = new THREE.Vector2(r[i * 2], r[i * 2 + 1]);
    for (const t of THREE.ShapeUtils.triangulateShape(contour, [])) {
      const a = contour[t[0]], b = contour[t[1]], c = contour[t[2]];
      tri(a.x, top, a.y, a.x, a.y, b.x, top, b.y, b.x, b.y, c.x, top, c.y, c.x, c.y, 0, 1, 0, i0, i1, i2, 3);
    }
  }

  const box = minX <= maxX
    ? new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ))
    : new THREE.Box3();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos.slice(0, count * 3), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm.slice(0, count * 3), 3));
  geo.setAttribute('aWall', new THREE.BufferAttribute(wall.slice(0, count * 2), 2));
  geo.setAttribute('aInfo', new THREE.BufferAttribute(info.slice(0, count * 4), 4));
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  releaseGeometryOnUpload(geo, keepForPanorama ? { keep: ['position', 'aInfo'], skipBounds: true } : { skipBounds: true });
  return geo;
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
) {
  const group = new THREE.Group();
  group.name = 'voxel-city';
  const fallback = new THREE.Group();
  fallback.name = 'voxel-city-fallback';
  if (replaceable) group.add(fallback);

  const detailMat = createVoxelDetailMaterial(env, voxelLights);

  const flatMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  flatMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const stepNearMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: NEAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  stepNearMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const stepFarMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  stepFarMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const farBoxMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  farBoxMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const polyMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  polyMat.customProgramCacheKey = () => 'voxel-building-poly-color';

  const flatDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { flatShape: true }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  flatDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

  const stepNearDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: NEAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  stepNearDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

  const stepFarDepth = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_DEPTH_FS,
  });
  stepFarDepth.customProgramCacheKey = () => 'voxel-building-inst-depth';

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
  const beaconPos: number[] = [];
  const beaconMeta: number[] = [];

  // Strictly orthogonal unit geometries (zero sloped faces at any LOD)
  const flatShape = createVoxelFlatShape();
  const nearSteppedShape = createVoxelPitchedShape(NEAR_ROOF_STEPS);
  const farSteppedShape = createVoxelPitchedShape(FAR_ROOF_STEPS);
  const farBoxShape = createVoxelFarBoxShape();

  const overview = panoramaEye ? new THREE.Group() : null;
  const proxyFlatMat = overview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { blockOverview: true, farBox: true }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (proxyFlatMat) proxyFlatMat.customProgramCacheKey = () => 'voxel-building-inst-color';
  const proxyStepMat = overview
    ? new THREE.ShaderMaterial({
        uniforms: voxelBuildingUniforms(env, voxelLights, { roofSteps: FAR_ROOF_STEPS }),
        vertexShader: VOXEL_INST_VS,
        fragmentShader: VOXEL_BUILDING_FS,
      })
    : null;
  if (proxyStepMat) proxyStepMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const blocks: { proxy: THREE.Group; originals: THREE.Mesh[]; distance: number }[] = [];
  let complete = false;

  try {
    type ChunkLod = {
      x: number;
      y: number;
      z: number;
      flatMesh: THREE.Mesh | null;
      polyMesh: THREE.Mesh | null;
      pitchedMesh: THREE.Mesh | null;   // 3-step orthogonal far pitched LOD
      steppedMesh: THREE.Mesh | null;   // 7-step orthogonal near/mid pitched LOD
      farBoxMesh: THREE.Mesh | null;    // orthogonal far box
      farPolyMesh: THREE.Mesh | null;
      roofState: RoofLod;
      isFar: boolean;
      fadeT: number;
      fadeOut: THREE.Mesh[];
      fadeIn: THREE.Mesh[];
    };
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

    for (let i = 0; i < data.boxes.length; i++) {
      if (i && i % 512 === 0) yield;
      const b = data.boxes[i];
      if (!keep(b)) continue;
      const y = hf.height(b.x, b.z) + b.ground;
      const seed = hash1(i * 7 + 3);
      const c = chunkOf(b.x, b.z, b);
      if (voxelRoofFor(b).type > 0) c.pitched.push({ b, y, seed });
      else c.flat.push({ b, y, seed });

      if (emitBeacons && b.h >= 65 && b.w * b.d >= 180 && (b.kind & 3) !== CLASS.wooden && !dressed(b)) {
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

    for (let i = 0; i < data.polys.length; i++) {
      if (i && i % 512 === 0) yield;
      const p = data.polys[i];
      const cx = p.ring[0];
      const cz = p.ring[1];
      const y = hf.height(cx, cz) + p.ground;
      const seed = hash1(i * 13 + 5);
      chunkOf(cx, cz, p).polys.push({ p, y, seed });
      if (emitBeacons && p.h >= 65 && (p.kind & 3) !== CLASS.wooden && !dressed(p)) {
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

    // Streamed 400 m detail tiles for close-up concrete ledges, balconies & roof clutter
    type Tile = {
      x: number;
      y: number;
      z: number;
      parent: THREE.Group;
      flat: Chunk['flat'];
      polys: Chunk['polys'];
      done: boolean;
      near: THREE.Mesh | null;
      mid: THREE.Mesh | null;
    };
    const tiles = new Map<string, Tile>();
    const tileOf = (x: number, z: number, parent: THREE.Group) => {
      const kx = Math.floor(x / DETAIL_TILE), kz = Math.floor(z / DETAIL_TILE);
      const key = `${kx},${kz}${parent === fallback ? ':fallback' : ''}`;
      let t = tiles.get(key);
      if (!t) {
        const cx = (kx + 0.5) * DETAIL_TILE, cz = (kz + 0.5) * DETAIL_TILE;
        tiles.set(key, (t = { x: cx, y: hf.height(cx, cz), z: cz, parent, flat: [], polys: [], done: false, near: null, mid: null }));
      }
      return t;
    };
    let tiled = 0;
    for (const c of chunks.values()) {
      for (const e of c.flat) {
        if (++tiled % 512 === 0) yield;
        if (!inCampus(e.b.x, e.b.z) && !dressed(e.b)) tileOf(e.b.x, e.b.z, c.parent).flat.push(e);
      }
      for (const e of c.polys) {
        if (++tiled % 512 === 0) yield;
        if (!inCampus(e.p.ring[0], e.p.ring[1]) && !dressed(e.p)) tileOf(e.p.ring[0], e.p.ring[1], c.parent).polys.push(e);
      }
    }
    const tileList = Array.from(tiles.values());
    const modelDetails = (t: Tile) => {
      const lists = { near: new DetailList(), mid: new DetailList() };
      for (const { b, y, seed } of t.flat) {
        const { lift, inset } = separation(seed);
        const qb = { ...b, angle: quantizeBuildingAngle(b.angle) };
        boxDetails(lists, qb, Math.max(1, b.w - 2 * inset), Math.max(1, b.d - 2 * inset), b.h + lift, y, seed);
      }
      for (const { p, y, seed } of t.polys) {
        polyDetails(lists, p.ring, p.kind, p.h + separation(seed).lift, y, seed);
      }
      const makeMesh = (list: DetailList) => {
        if (!list.count) return null;
        const m = detailMesh(list, detailMat);
        m.visible = false;
        t.parent.add(m);
        return m;
      };
      t.near = makeMesh(lists.near);
      t.mid = makeMesh(lists.mid);
      t.flat.length = 0;
      t.polys.length = 0;
      t.done = true;
    };

    const keepForPanorama = Boolean(panoramaEye);
    const isProtected = (b: BoxBuilding) => dressed(b) || inCampus(b.x, b.z);
    const blockGeometry = (
      shape: THREE.InstancedBufferGeometry,
      full: THREE.InstancedBufferGeometry,
      houses: PlacedHouse[],
      hasRoofs: boolean,
    ) => {
      const compact = panoramaHouses(houses, isProtected);
      return compact.length === houses.length ? instanceShape(shape, full) : instanced(shape, compact, hasRoofs, !keepForPanorama);
    };

    for (const c of chunks.values()) {
      yield;
      const add = (geo: THREE.BufferGeometry, mat: THREE.ShaderMaterial, depth: THREE.ShaderMaterial) => {
        const mesh = new THREE.Mesh(geo, mat);
        mesh.userData.depthMaterial = depth;
        mesh.layers.enable(SHADOW_LAYER);
        bindLodFade(mesh, mat);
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
      let centerX = c.x;
      let centerY = hf.height(c.x, c.z);
      let centerZ = c.z;

      if (c.flat.length) {
        const full = instanced(flatShape, c.flat, false, !keepForPanorama);
        flatMesh = add(full, flatMat, flatDepth);
        if (full.boundingSphere) {
          centerX = full.boundingSphere.center.x;
          centerY = full.boundingSphere.center.y;
          centerZ = full.boundingSphere.center.z;
        }
        if (block && proxyFlatMat) {
          block.originals.push(flatMesh);
          block.proxy.add(new THREE.Mesh(blockGeometry(farBoxShape, full, c.flat, false), proxyFlatMat));
        }
      }

      if (c.polys.length) {
        const polyGeo = yield* extrudedSteps(c.polys, keepForPanorama);
        polyMesh = add(polyGeo, polyMat, polyDepth);
        if (!flatMesh && polyGeo.boundingSphere) {
          centerX = polyGeo.boundingSphere.center.x;
          centerY = polyGeo.boundingSphere.center.y;
          centerZ = polyGeo.boundingSphere.center.z;
        }
      }

      if (c.pitched.length) {
        // Far pitched LOD = 3-step orthogonal kawara; Near/Mid pitched LOD = 7-step orthogonal kawara
        const farStepGeo = instanced(farSteppedShape, c.pitched, true, !keepForPanorama);
        const nearStepGeo = instanceShape(nearSteppedShape, farStepGeo);
        const center = farStepGeo.boundingSphere!.center;
        centerX = center.x;
        centerY = center.y;
        centerZ = center.z;
        pitchedMesh = add(farStepGeo, stepFarMat, stepFarDepth);
        steppedMesh = add(nearStepGeo, stepNearMat, stepNearDepth);
        steppedMesh.visible = false;
        if (block && proxyStepMat) {
          block.originals.push(steppedMesh, pitchedMesh);
          block.proxy.add(new THREE.Mesh(blockGeometry(farSteppedShape, farStepGeo, c.pitched, true), proxyStepMat));
        }
      }

      const { compactBoxes, complexPolys } = c.polys.length
        ? splitPolysForFarLod(c.polys)
        : { compactBoxes: [], complexPolys: [] };
      const farHouses: PlacedHouse[] = [];
      if (c.flat.length) for (const h of mergeFarBlockHouses(c.flat, isProtected)) farHouses.push(h);
      if (c.pitched.length) for (const h of mergeFarBlockHouses(c.pitched, isProtected)) farHouses.push(h);
      for (const h of compactBoxes) farHouses.push(h);

      let farBoxMesh: THREE.Mesh | null = null;
      let farPolyMesh: THREE.Mesh | null = null;
      if (farHouses.length) {
        const farBoxGeo = instanced(farBoxShape, farHouses, true, true);
        farBoxMesh = add(farBoxGeo, farBoxMat, farBoxDepth);
        farBoxMesh.visible = false;
        if (block) block.originals.push(farBoxMesh);
      }
      if (complexPolys.length) {
        const farPolyGeo = yield* extrudedSteps(complexPolys, false);
        farPolyMesh = add(farPolyGeo, polyMat, polyDepth);
        farPolyMesh.visible = false;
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
          farPolyMesh,
          roofState: 'pitched',
          isFar: false,
          fadeT: 1,
          fadeOut: [],
          fadeIn: [],
        });
      }
    }

    if (beaconMat && beaconPos.length) {
      const beacons = makeAviationBeaconPoints(new Float32Array(beaconPos), new Float32Array(beaconMeta), beaconMat);
      if (beacons) group.add(beacons);
    }

    let lastPanoramaScale = 0;
    let lastLodKey = '';
    let lastTileKey = '';
    let lastGroupVis = false, lastFallbackVis = false, hasPendingTile = true;
    let activeFades = 0;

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

    const finishFade = (l: ChunkLod) => {
      for (let j = 0; j < l.fadeOut.length; j++) {
        l.fadeOut[j].visible = false;
        l.fadeOut[j].userData.lodFade = 1;
      }
      for (let j = 0; j < l.fadeIn.length; j++) {
        l.fadeIn[j].visible = true;
        l.fadeIn[j].userData.lodFade = 1;
      }
      l.fadeOut.length = 0;
      l.fadeIn.length = 0;
      l.fadeT = 1;
    };

    complete = true;
    return {
      group,
      overview,
      fallback,
      materials: [flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat, detailMat],
      dispose() {
        tileList.length = 0;
        tiles.clear();
        group.traverse(object => {
          if (object instanceof THREE.Mesh || object instanceof THREE.Points) object.geometry.dispose();
        });
        overview?.traverse(object => {
          if (object instanceof THREE.Mesh) object.geometry.dispose();
        });
        for (const material of [
          flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat, detailMat,
          flatDepth, stepNearDepth, stepFarDepth, farBoxDepth, polyDepth,
          proxyFlatMat, proxyStepMat, beaconMat,
        ]) {
          material?.dispose();
        }
        flatShape.dispose();
        nearSteppedShape.dispose();
        farSteppedShape.dispose();
        farBoxShape.dispose();
      },
      updateLod(
        eye: { x: number; y: number; z: number },
        panoramaFocalPixels = 0,
        scheduleDetail?: (distance: number, build: () => void) => void,
        options?: VoxelCityLodOptions,
      ) {
        let changed = false;
        const tier: QualityTier = options?.tier ?? 4;
        const budget = buildingLodBudgetForTier(tier);
        const focalPixels = options?.focalPixels ?? (panoramaFocalPixels > 0 ? panoramaFocalPixels : DEFAULT_FOCAL_PIXELS);
        const groundY = options?.groundY ?? hf.height(eye.x, eye.z);
        const altitudeAgl = Math.max(0, eye.y - groundY);
        const dt = options?.dt ?? 0;
        const allowFar = panoramaFocalPixels <= 0;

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
          const step = dt > 0 ? dt / LOD_FADE_SECONDS : 1;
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

        const lodKey = `${eye.x.toFixed(1)},${eye.y.toFixed(1)},${eye.z.toFixed(1)},${tier},${Math.round(focalPixels)},${allowFar ? 1 : 0}`;
        if (lodKey !== lastLodKey) {
          lastLodKey = lodKey;
          for (let i = 0; i < chunkLods.length; i++) {
            const l = chunkLods[i];
            const dx = l.x - eye.x;
            const dy = l.y - eye.y;
            const dz = l.z - eye.z;
            const horizDist = Math.hypot(dx, dz);
            const dist3d = Math.hypot(horizDist, dy);
            const canFar = allowFar && Boolean(l.farBoxMesh || l.farPolyMesh);
            const nextRoof = l.pitchedMesh
              ? selectRoofLod(l.roofState, horizDist, dist3d, altitudeAgl, focalPixels, budget, canFar)
              : 'pitched';
            const nextFar = l.pitchedMesh
              ? nextRoof === 'far'
              : selectChunkFarLod(l.isFar, dist3d, altitudeAgl, focalPixels, budget, canFar);
            if (nextFar === l.isFar && nextRoof === l.roofState) continue;

            if (l.fadeT < 1) finishFade(l);
            const prevActive = activeMeshesOf(l, l.isFar, l.roofState);
            l.isFar = nextFar;
            l.roofState = nextRoof;
            const nextActive = activeMeshesOf(l, nextFar, nextRoof);
            const outMeshes = prevActive.filter(m => !nextActive.includes(m));
            const inMeshes = nextActive.filter(m => !prevActive.includes(m));

            if (dt > 0 && outMeshes.length && inMeshes.length) {
              const startT = Math.min(0.95, Math.max(0.06, dt / LOD_FADE_SECONDS));
              l.fadeOut = outMeshes;
              l.fadeIn = inMeshes;
              l.fadeT = startT;
              for (let j = 0; j < inMeshes.length; j++) {
                inMeshes[j].visible = true;
                inMeshes[j].userData.lodFade = startT;
              }
              for (let j = 0; j < outMeshes.length; j++) {
                outMeshes[j].visible = true;
                outMeshes[j].userData.lodFade = -startT;
              }
              activeFades++;
            } else {
              for (let j = 0; j < outMeshes.length; j++) {
                outMeshes[j].visible = false;
                outMeshes[j].userData.lodFade = 1;
              }
              for (let j = 0; j < inMeshes.length; j++) {
                inMeshes[j].visible = true;
                inMeshes[j].userData.lodFade = 1;
              }
            }
            changed = true;
          }
        }

        const groupVis = group.visible;
        const fallbackVis = !replaceable || fallback.visible;
        const tileKey = `${eye.x.toFixed(1)},${eye.y.toFixed(1)},${eye.z.toFixed(1)},${tier},${Math.round(focalPixels)}`;
        if (tileKey !== lastTileKey || groupVis !== lastGroupVis || fallbackVis !== lastFallbackVis || hasPendingTile) {
          lastTileKey = tileKey;
          lastGroupVis = groupVis;
          lastFallbackVis = fallbackVis;
          const { midSq: detailMidSq, nearSq: detailNearSq } = selectDetailRadiiSq(altitudeAgl, focalPixels, budget, quality);
          let next: Tile | null = null, nextDistanceSq = detailMidSq;
          for (let i = 0; i < tileList.length; i++) {
            const t = tileList[i];
            if (!t.parent.visible) continue;
            const dx = t.x - eye.x, dy = t.y - eye.y, dz = t.z - eye.z;
            const distanceSq = dx * dx + dy * dy + dz * dz;
            if (!t.done && distanceSq < nextDistanceSq) {
              next = t;
              nextDistanceSq = distanceSq;
            }
            if (t.mid) t.mid.visible = distanceSq < detailMidSq;
            if (t.near) t.near.visible = distanceSq < detailNearSq;
          }
          hasPendingTile = next !== null;
          if (next) {
            const tile = next;
            const build = () => {
              modelDetails(tile);
              if (tile.mid) tile.mid.visible = true;
              if (tile.near) tile.near.visible = nextDistanceSq < detailNearSq;
            };
            if (scheduleDetail) scheduleDetail(Math.sqrt(nextDistanceSq), build);
            else build();
          }
        }
        return changed;
      },
    };
  } finally {
    if (!complete) {
      group.traverse(object => {
        if (object instanceof THREE.Mesh || object instanceof THREE.Points) object.geometry.dispose();
      });
      overview?.traverse(object => {
        if (object instanceof THREE.Mesh) object.geometry.dispose();
      });
      for (const material of [
        detailMat, flatMat, stepNearMat, stepFarMat, farBoxMat, polyMat,
        flatDepth, stepNearDepth, stepFarDepth, farBoxDepth, polyDepth,
        proxyFlatMat, proxyStepMat, beaconMat,
      ]) {
        material?.dispose();
      }
      flatShape.dispose();
      nearSteppedShape.dispose();
      farSteppedShape.dispose();
      farBoxShape.dispose();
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
) {
  const steps = buildVoxelCitySteps(env, voxelLights, hf, data, keep, quality, dressed);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function buildVoxelCityAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  data: VoxelCityData,
  keep: (b: BoxBuilding) => boolean,
  quality: number,
  current: () => boolean,
  dressed: VoxelCityPredicate = () => false,
  panoramaEye?: PanoramaEye,
  replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
  emitBeacons = true,
) {
  const steps = buildVoxelCitySteps(env, voxelLights, hf, data, keep, quality, dressed, panoramaEye, replaceable, emitBeacons);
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
 * Resident regional voxel skyline: uses 3-step orthogonal kawara roofs for pitched houses
 * and orthogonal far boxes (zero sloped triangles even in distant resident districts).
 */
export async function buildVoxelResidentCity(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  data: VoxelCityData,
  extent?: Box,
  step?: () => Promise<void>,
) {
  const mesh = new THREE.Group();
  mesh.name = 'voxel-resident-city';
  const lodMesh = new THREE.Group();
  lodMesh.name = 'voxel-resident-city-lod';
  const detailBox = { value: new THREE.Vector4() };
  const regionalOverview = Boolean(extent);

  const flatMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview, flatShape: true, detailBox }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  flatMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const pitchedMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview, roofSteps: FAR_ROOF_STEPS, detailBox }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  pitchedMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const farHousesMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview, blockOverview: true, farBox: true, detailBox }),
    vertexShader: VOXEL_INST_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  farHousesMat.customProgramCacheKey = () => 'voxel-building-inst-color';

  const polygonsMat = new THREE.ShaderMaterial({
    uniforms: voxelBuildingUniforms(env, voxelLights, { regionalOverview, detailBox }),
    vertexShader: VOXEL_POLY_VS,
    fragmentShader: VOXEL_BUILDING_FS,
  });
  polygonsMat.customProgramCacheKey = () => 'voxel-building-poly-color';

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

  for (const [i, b] of data.boxes.entries()) {
    const tile = tileAt(b.x, b.z);
    (voxelRoofFor(b).type ? tile.pitched : tile.flat).push({ b, y: hf.height(b.x, b.z) + b.ground, seed: hash1(i * 7 + 3) });
    if ((i & 127) === 127) await checkSlice();
  }
  for (const [i, p] of data.polys.entries()) {
    const x = p.ring[0], z = p.ring[1];
    tileAt(x, z).polys.push({ p, y: hf.height(x, z) + p.ground, seed: hash1(i * 13 + 5) });
    if ((i & 127) === 127) await checkSlice();
  }

  type ResidentTileLod = {
    x: number;
    y: number;
    z: number;
    near: THREE.Mesh[];
    far: THREE.Mesh[];
    bounds: THREE.Box3;
    clipped: boolean;
    isFar: boolean;
  };
  const tileLods: ResidentTileLod[] = [];

  for (const t of tiles.values()) {
    const near: THREE.Mesh[] = [];
    const far: THREE.Mesh[] = [];
    const bounds = new THREE.Box3();
    const recordNear = (m: THREE.Mesh, mat: THREE.ShaderMaterial) => {
      bindLodFade(m, mat);
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      if (m.geometry.boundingBox) bounds.union(m.geometry.boundingBox);
      near.push(m);
      mesh.add(m);
    };
    const recordFar = (m: THREE.Mesh, mat: THREE.ShaderMaterial) => {
      bindLodFade(m, mat);
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      m.visible = false;
      far.push(m);
      lodMesh.add(m);
    };

    if (t.flat.length) recordNear(new THREE.Mesh(instanced(flatShape, t.flat, false), flatMat), flatMat);
    if (t.pitched.length) recordNear(new THREE.Mesh(instanced(pitchedShape, t.pitched, true), pitchedMat), pitchedMat);
    if (t.polys.length) {
      const steps = extrudedSteps(t.polys);
      for (;;) {
        const next = steps.next();
        if (next.done) {
          recordNear(new THREE.Mesh(next.value, polygonsMat), polygonsMat);
          break;
        }
        await checkSlice();
      }
    }

    const { compactBoxes, complexPolys } = t.polys.length
      ? splitPolysForFarLod(t.polys)
      : { compactBoxes: [], complexPolys: [] };
    const farList: PlacedHouse[] = [];
    if (t.flat.length) for (const h of mergeFarBlockHouses(t.flat, () => false)) farList.push(h);
    if (t.pitched.length) for (const h of mergeFarBlockHouses(t.pitched, () => false)) farList.push(h);
    for (const h of compactBoxes) farList.push(h);
    if (farList.length) recordFar(new THREE.Mesh(instanced(farBoxShape, farList, true), farHousesMat), farHousesMat);
    if (complexPolys.length) {
      const steps = extrudedSteps(complexPolys);
      for (;;) {
        const next = steps.next();
        if (next.done) {
          recordFar(new THREE.Mesh(next.value, polygonsMat), polygonsMat);
          break;
        }
        await checkSlice();
      }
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
  let lastLodKey = '';
  const applyTileVisibility = (tl: ResidentTileLod) => {
    if (tl.clipped) {
      for (const m of tl.near) m.visible = false;
      for (const m of tl.far) m.visible = false;
      return;
    }
    const useFar = lodActive && tl.isFar && tl.far.length > 0;
    for (const m of tl.near) m.visible = !useFar;
    for (const m of tl.far) m.visible = useFar;
  };

  return {
    mesh,
    lodMesh,
    materials: [flatMat, pitchedMat, farHousesMat, polygonsMat],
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
          if (!lodActive) {
            for (const m of tl.near) {
              const bounds = m.geometry.boundingBox!;
              m.visible = !(
                box &&
                bounds.min.x >= box[0] &&
                bounds.min.z >= box[1] &&
                bounds.max.x < box[2] &&
                bounds.max.z < box[3]
              );
            }
          } else {
            applyTileVisibility(tl);
          }
        }
      }
    },
    updateLod(eye: { x: number; y: number; z: number }, options?: VoxelCityLodOptions) {
      if (!mesh.visible) return;
      lodActive = true;
      const tier: QualityTier = options?.tier ?? 4;
      const focalPixels = options?.focalPixels ?? DEFAULT_FOCAL_PIXELS;
      const key = `${Math.round(eye.x / 16)},${Math.round(eye.y / 16)},${Math.round(eye.z / 16)},${tier},${Math.round(focalPixels / 16)}`;
      if (key === lastLodKey) return;
      lastLodKey = key;
      const budget = buildingLodBudgetForTier(tier);
      const groundY = options?.groundY ?? hf.height(eye.x, eye.z);
      const alt = Math.max(0, eye.y - groundY);
      for (let i = 0; i < tileLods.length; i++) {
        const tl = tileLods[i];
        if (tl.clipped) continue;
        const dist3d = Math.hypot(tl.x - eye.x, tl.y - eye.y, tl.z - eye.z);
        tl.isFar = selectChunkFarLod(tl.isFar, dist3d, alt, focalPixels, budget, tl.far.length > 0);
        applyTileVisibility(tl);
      }
    },
    dispose() {
      mesh.traverse(o => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
      lodMesh.traverse(o => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
      for (const m of [flatMat, pitchedMat, farHousesMat, polygonsMat]) m.dispose();
    },
  };
}
