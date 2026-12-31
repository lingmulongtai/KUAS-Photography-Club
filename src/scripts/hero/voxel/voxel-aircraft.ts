import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { computeWingtipTrailIntensity, type BirdFlightState } from '../bird-flight.ts';
import { AIRLINER_GEAR_HEIGHT, type AirlinerFlightState } from '../airliner-flight.ts';
import type { BirdRig } from '../bird-model.ts';
import type { PlayerAirlinerRig } from '../airliner-model.ts';
import { DenseVoxelGrid, VoxelPalette, meshVoxelGrid, voxelMeshToGeometry } from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { VOXEL_SHADE_GLSL, VoxelLightRig, createVoxelMaterial } from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

function buildVoxelMesh(
  grid: DenseVoxelGrid,
  palette: VoxelPalette,
  voxelSize: number,
  origin: readonly [number, number, number],
  material: THREE.ShaderMaterial,
  name: string,
  geometries: THREE.BufferGeometry[],
): THREE.Mesh {
  const raw = meshVoxelGrid(grid, palette, {
    voxelSize,
    origin,
    emitBottomAtZero: true,
    greedy: true,
  });
  const geo = voxelMeshToGeometry(raw);
  geometries.push(geo);
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  return mesh;
}

// ═══════════════════════════════════════════════════════════════════════════
//  TASK A: Rigid-Bone Articulated Voxel Golden Eagle (イヌワシ)
// ═══════════════════════════════════════════════════════════════════════════

const EAGLE_VOXEL = 0.07; // 7 cm crisp voxel cubes

// Bind-pose joint pivots (eagle local space: -Z forward, +Y up, +X right)
const EAGLE_PIVOT_HEAD = new THREE.Vector3(0, 0.085, -0.50);
const EAGLE_PIVOT_L_SHLD = new THREE.Vector3(-0.175, 0.065, -0.09);
const EAGLE_PIVOT_R_SHLD = new THREE.Vector3(0.175, 0.065, -0.09);
const EAGLE_PIVOT_L_WRST = new THREE.Vector3(-0.56, 0.03, 0.0); // relative to left shoulder -> -0.735 world X
const EAGLE_PIVOT_R_WRST = new THREE.Vector3(0.56, 0.03, 0.0);  // relative to right shoulder -> +0.735 world X
const EAGLE_PIVOT_TAIL = new THREE.Vector3(0, 0.035, 0.42);
const EAGLE_PIVOT_LEGS = new THREE.Vector3(0, -0.105, 0.04);

interface EagleIds {
  body: number;
  mantle: number;
  chestnut: number;
  buff: number;
  underwingBuff: number;
  goldenNape: number;
  goldenCrown: number;
  primary: number;
  tailBase: number;
  beak: number;
  beakTip: number;
  foot: number;
  eyeAmber: number;
  eyePupil: number;
}

function makeEaglePalette(): { palette: VoxelPalette; ids: EagleIds } {
  const palette = new VoxelPalette();
  const mixRgb = (a: LinearRGB, b: LinearRGB, t: number): LinearRGB => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
  const ids: EagleIds = {
    body: palette.add({ rgb: VOXEL_PALETTE.eagleBody }),
    mantle: palette.add({ rgb: VOXEL_PALETTE.eagleMantle }),
    chestnut: palette.add({ rgb: mixRgb(VOXEL_PALETTE.eagleMantle, VOXEL_PALETTE.eagleGoldenNape, 0.30) }),
    buff: palette.add({ rgb: [0.24, 0.175, 0.115] }),
    underwingBuff: palette.add({ rgb: [0.31, 0.23, 0.155] }),
    goldenNape: palette.add({ rgb: VOXEL_PALETTE.eagleGoldenNape }),
    goldenCrown: palette.add({ rgb: mixRgb(VOXEL_PALETTE.eagleGoldenNape, VOXEL_PALETTE.eagleMantle, 0.25) }),
    primary: palette.add({ rgb: VOXEL_PALETTE.eaglePrimary }),
    tailBase: palette.add({ rgb: [0.30, 0.24, 0.18] }),
    beak: palette.add({ rgb: VOXEL_PALETTE.eagleBeak }),
    beakTip: palette.add({ rgb: VOXEL_PALETTE.eagleBeakTip }),
    foot: palette.add({ rgb: VOXEL_PALETTE.eagleFoot }),
    eyeAmber: palette.add({ rgb: [0.76, 0.44, 0.05] }),
    eyePupil: palette.add({ rgb: [0.012, 0.012, 0.015] }),
  };
  return { palette, ids };
}

/** Streamlined dark umber & chestnut torso with pale buff breast accents & golden neck collar. */
function buildEagleBodyGrid(ids: EagleIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 7, ny = 6, nz = 15;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  // Ellipsoid body centered at (3.5, 3.0, 7.5)
  grid.fillEllipsoid(3.5, 3.0, 7.4, 3.25, 2.85, 7.4, (x, y, z) => {
    // Taper tail root slightly and flatten belly subtly
    if (z <= 1 && (y < 2 || y > 4 || x < 2 || x > 4)) return 0;
    if (z >= 13 && (y < 2 || y > 4 || x < 2 || x > 4)) return 0;
    // Neck collar golden nape ruff
    if (z <= 3 && y >= 3) return ids.goldenNape;
    // Upper mantle / back
    if (y >= 4) return (x === 3 && z >= 4 && z <= 10) ? ids.mantle : ids.chestnut;
    // Breast keel with pale buff accents
    if (y <= 1 && z >= 3 && z <= 7 && x >= 2 && x <= 4) return ids.buff;
    if (z >= 11 && y <= 2) return ids.buff;
    return (z + x + y) % 3 === 0 ? ids.mantle : ids.body;
  });
  // Slight shoulder bulk connecting cleanly into wing roots
  grid.fillBox(0, 3, 4, 6, 4, 8, ids.mantle);
  grid.fillBox(1, 2, 3, 5, 3, 10, ids.body);
  // Re-apply golden nape dorsal collar and chest buff accents
  grid.fillBox(2, 4, 1, 4, 5, 3, ids.goldenNape);
  grid.fillBox(2, 0, 4, 4, 0, 7, ids.buff);
  grid.set(3, 1, 3, ids.buff);
  grid.set(2, 1, 4, ids.buff);
  grid.set(4, 1, 4, ids.buff);
  // Tail root rump fairing
  grid.fillBox(2, 3, 12, 4, 4, 14, ids.mantle);
  grid.hollow();
  return {
    grid,
    origin: [-nx * 0.5 * EAGLE_VOXEL, -ny * 0.5 * EAGLE_VOXEL, -nz * 0.5 * EAGLE_VOXEL],
  };
}

/** Articulated eagle head with iconic golden nape hackles, amber eyes, and hooked yellow beak. */
function buildEagleHeadGrid(ids: EagleIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 5, ny = 5, nz = 8; // z=0 is beak tip (-Z), z=7 connects into neck (+Z)
  const grid = new DenseVoxelGrid(nx, ny, nz);
  // Golden nape neck ruff
  grid.fillBox(1, 1, 5, 3, 4, 7, ids.goldenNape);
  grid.fillBox(0, 2, 5, 4, 3, 6, ids.goldenNape);
  // Cranium & crown
  grid.fillBox(1, 1, 3, 3, 4, 5, ids.goldenCrown);
  grid.fillBox(0, 2, 3, 4, 3, 4, ids.body);
  // Darker cheeks/face mask around eyes
  grid.fillBox(1, 1, 2, 3, 2, 3, ids.body);
  // Fierce supraorbital brow ridge over amber eyes
  grid.set(0, 3, 3, ids.goldenCrown);
  grid.set(4, 3, 3, ids.goldenCrown);
  grid.set(0, 2, 3, ids.eyeAmber);
  grid.set(4, 2, 3, ids.eyeAmber);
  grid.set(0, 2, 2, ids.eyePupil);
  grid.set(4, 2, 2, ids.eyePupil);
  // Bright yellow cere + culmen bridge
  grid.set(2, 2, 2, ids.beak);
  grid.set(2, 1, 2, ids.beak);
  grid.set(2, 2, 1, ids.beak);
  // Downward-hooked dark horn beak tip
  grid.set(2, 1, 0, ids.beakTip);
  grid.set(2, 0, 0, ids.beakTip);
  grid.set(2, 1, 1, ids.beakTip);
  return {
    grid,
    origin: [-nx * 0.5 * EAGLE_VOXEL, -2.2 * EAGLE_VOXEL, -(nz - 1) * EAGLE_VOXEL],
  };
}

/**
 * Inner arm wing (shoulder -> wrist). Built for `side = -1` (left, extending toward -X)
 * or `side = +1` (right, extending toward +X).
 */
function buildEagleInnerWingGrid(ids: EagleIds, side: -1 | 1): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 9; // 9 * 0.07 = 0.63 m (includes 1 voxel overlap at shoulder & wrist)
  const ny = 2; // subtle cambered soaring airfoil thickness
  const nz = 9; // ~0.63 m broad soaring chord
  const grid = new DenseVoxelGrid(nx, ny, nz);

  for (let i = 0; i < nx; i++) {
    // u = 0 at shoulder root, 1 at carpal wrist
    const u = i / (nx - 1);
    const zLead = u < 0.35 ? 0 : u < 0.75 ? 1 : 1;
    const zTrail = u < 0.85 ? 8 : 7;
    const xIdx = side > 0 ? i : nx - 1 - i;

    for (let z = zLead; z <= zTrail; z++) {
      // Lower surface (y=0)
      const isTrailing = z === zTrail;
      const isLeading = z === zLead;
      let botCol = ids.buff;
      if (isTrailing) botCol = ids.primary;
      else if (z >= zTrail - 2) botCol = ids.body;
      else if (u > 0.6 && z <= zLead + 1) botCol = ids.mantle;
      grid.set(xIdx, 0, z, botCol);

      // Upper cambered covert layer (y=1) on leading & mid wing chord
      if (z <= zTrail - 2 && !(u > 0.72 && z === zTrail - 2)) {
        let topCol = ids.mantle;
        if (isLeading) topCol = ids.body;
        else if (u >= 0.18 && u <= 0.68 && z >= zLead + 2 && z <= zLead + 4) topCol = ids.chestnut;
        grid.set(xIdx, 1, z, topCol);
      }
    }
  }

  const originX = side > 0 ? -1 * EAGLE_VOXEL : -(nx - 1) * EAGLE_VOXEL;
  return {
    grid,
    origin: [originX, -0.5 * EAGLE_VOXEL, -3.5 * EAGLE_VOXEL],
  };
}

/**
 * Outer hand wing (wrist -> separated slotted dark primary finger feathers!).
 * Side = -1 extends toward -X, side = +1 extends toward +X.
 */
function buildEagleOuterWingGrid(ids: EagleIds, side: -1 | 1): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 11; // 11 * 0.07 = 0.77 m -> total tip reach ~ ±1.44 m (matching bird-model.ts!)
  const ny = 3;  // y=0 base, y=1 mid camber, y=2 upturned slotted primary tips!
  const nz = 10;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const put = (spanX: number, y: number, z: number, mat: number) => {
    const xIdx = side > 0 ? spanX : nx - 1 - spanX;
    grid.set(xIdx, y, z, mat);
  };

  // Solid hand/alula base connecting cleanly onto carpal wrist (spanX = 0..4)
  for (let i = 0; i <= 4; i++) {
    const zLead = i < 2 ? 1 : 2;
    const zTrail = i < 2 ? 8 : i < 4 ? 7 : 6;
    for (let z = zLead; z <= zTrail; z++) {
      put(i, 0, z, z >= zTrail - 1 ? ids.primary : ids.body);
      if (i <= 2 && z <= zTrail - 2) {
        put(i, 1, z, z === zLead ? ids.body : ids.mantle);
      }
    }
  }

  // 5 separated slotted primary "eagle finger" feathers with open air gaps & upturned tips!
  const fingers: readonly { zStart: number; zEnd: number; len: number; yLift: number }[] = [
    { zStart: 1, zEnd: 1, len: 9, yLift: 2 },   // P1 leading outer finger (longest, curled up!)
    { zStart: 2, zEnd: 3, len: 10, yLift: 2 },  // P2 longest primary
    { zStart: 4, zEnd: 5, len: 9, yLift: 1 },   // P3 mid primary
    { zStart: 6, zEnd: 7, len: 8, yLift: 1 },   // P4 trailing primary
    { zStart: 8, zEnd: 9, len: 6, yLift: 0 },   // P5 innermost slotted finger
  ];

  for (const f of fingers) {
    for (let s = 4; s <= f.len; s++) {
      const t = (s - 4) / Math.max(1, f.len - 4);
      const z = Math.round(lerp(f.zStart, f.zEnd, t));
      const y = s >= f.len - 1 ? f.yLift : s >= f.len - 3 && f.yLift >= 1 ? 1 : 0;
      put(s, y, z, s >= 6 ? ids.primary : ids.body);
    }
  }

  // Ensure crisp wrist overlap
  put(0, 1, 2, ids.mantle);
  put(0, 1, 3, ids.mantle);
  put(0, 1, 4, ids.chestnut);

  const originX = side > 0 ? -1 * EAGLE_VOXEL : -(nx - 1) * EAGLE_VOXEL;
  return {
    grid,
    origin: [originX, -0.5 * EAGLE_VOXEL, -3.5 * EAGLE_VOXEL],
  };
}

/** Single rigid voxel tail rectrix feather (mottled pale buff base + bold dark terminal band). */
function buildEagleTailFeatherGrid(ids: EagleIds, lengthVoxels: number): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 2;
  const ny = 1;
  const nz = lengthVoxels;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  for (let z = 0; z < nz; z++) {
    const t = z / Math.max(1, nz - 1);
    const mat = t > 0.56 ? ids.primary : t > 0.24 ? ids.tailBase : ids.mantle;
    grid.set(0, 0, z, mat);
    if (z >= 1 && z < nz - 1) {
      grid.set(1, 0, z, mat);
    } else if (z === nz - 1) {
      grid.set(1, 0, z, ids.primary);
    }
  }
  return {
    grid,
    origin: [-nx * 0.5 * EAGLE_VOXEL, -0.5 * EAGLE_VOXEL, 0],
  };
}

/** Booted eagle trousers (feathered tarsi) + vivid yellow feet + curved dark talons. */
function buildEagleLegsGrid(ids: EagleIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 5, ny = 9, nz = 5;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  // Two legs at x = 0 and x = 4 (symmetric around x = 2)
  for (const x of [0, 4] as const) {
    // Feathered upper thigh ("booted eagle trousers")
    grid.set(x, 8, 2, ids.mantle);
    grid.set(x, 7, 2, ids.mantle);
    grid.set(x, 6, 2, ids.body);
    grid.set(x, 5, 2, ids.chestnut);
    // Lower yellow scaly tarsus & ankle
    grid.set(x, 4, 2, ids.foot);
    grid.set(x, 3, 2, ids.foot);
    grid.set(x, 2, 2, ids.foot);
    grid.set(x, 1, 2, ids.foot);
    // Forward toes & rear hallux + dark talons touching bottom y=0 (world y ≈ -0.715 when perched)
    grid.set(x, 0, 2, ids.foot);
    grid.set(x, 0, 1, ids.foot);
    grid.set(x, 0, 0, ids.beakTip);
    grid.set(x, 0, 3, ids.foot);
    grid.set(x, 0, 4, ids.beakTip);
  }
  // Connect top hips softly back to inner thighs
  grid.set(1, 8, 2, ids.mantle);
  grid.set(3, 8, 2, ids.mantle);

  return {
    grid,
    // Bottom of talons at y = -9 * 0.07 = -0.63 relative to leg pivot (-0.105) -> -0.735 standing height
    origin: [-nx * 0.5 * EAGLE_VOXEL, -(ny - 0.15) * EAGLE_VOXEL, -2.5 * EAGLE_VOXEL],
  };
}

// Fine-resolution rigid-bone articulated companion Golden Eagle (1 draw call via per-vertex `aBone`)
const FLOCK_VOXEL = 0.105; // 10.5 cm crisp voxels -> 2.63 m unscaled span (25 cols), 1.79 m length
const FLOCK_SHLD_X = 1.5 * FLOCK_VOXEL;  // ±0.1575 m shoulder hinge
const FLOCK_SHLD_Y = 0.5 * FLOCK_VOXEL;  // +0.0525 m mid-wing vertical hinge
const FLOCK_SHLD_Z = -0.5 * FLOCK_VOXEL; // -0.0525 m wing spar hinge
const FLOCK_WRST_X = 6.0 * FLOCK_VOXEL;  // ±0.6300 m carpal wrist hinge
const FLOCK_WRST_Y = 0.5 * FLOCK_VOXEL;
const FLOCK_WRST_Z = -0.5 * FLOCK_VOXEL;

export interface AmbientVoxelEaglePart {
  name: 'body' | 'left-inner-wing' | 'left-outer-wing' | 'right-inner-wing' | 'right-outer-wing';
  bone: 0 | 1 | 2 | 3 | 4;
  grid: DenseVoxelGrid;
  /** Integer voxel offset relative to canonical body grid `(0, 0, 0)` in bind pose. */
  gridOffset: readonly [number, number, number];
  origin: readonly [number, number, number];
}

function buildFlockBodyGrid(ids: EagleIds): DenseVoxelGrid {
  const nx = 5, ny = 4, nz = 17; // x=2 exact centerline; z=0 beak tip (-Z), z=16 tail tip (+Z)
  const grid = new DenseVoxelGrid(nx, ny, nz);

  // Curved downward-hooked dark beak tip + bright yellow cere/culmen (strictly face-connected)
  grid.set(2, 0, 0, ids.beakTip);
  grid.set(2, 1, 0, ids.beakTip);
  grid.set(2, 1, 1, ids.beak);
  grid.set(2, 2, 1, ids.beak);

  // Sleek raptor head & golden crown/nape hackles
  grid.set(2, 1, 2, ids.body);
  grid.set(2, 2, 2, ids.goldenCrown);
  grid.fillBox(1, 1, 3, 3, 1, 3, ids.body);
  grid.fillBox(1, 2, 3, 3, 2, 3, ids.goldenCrown);
  grid.set(2, 2, 3, ids.goldenNape);

  // Golden nape neck collar & pale buff upper chest
  grid.fillBox(1, 1, 4, 3, 1, 4, ids.body);
  grid.set(2, 1, 4, ids.underwingBuff);
  grid.fillBox(1, 2, 4, 3, 2, 4, ids.goldenNape);

  // Tapered streamlined torso: mantle/chestnut back + warm pale buff breast/belly keel
  grid.fillBox(1, 1, 5, 3, 2, 10, ids.body);
  // Dorsal mantle & chestnut shoulders
  grid.fillBox(1, 2, 5, 3, 2, 9, ids.mantle);
  grid.fillBox(1, 2, 6, 3, 2, 8, ids.chestnut);
  grid.set(2, 2, 6, ids.mantle);
  grid.set(2, 2, 7, ids.mantle);
  grid.set(2, 2, 10, ids.mantle);
  // Subtle arched dorsal spine ridge
  grid.fillBox(2, 3, 6, 2, 3, 8, ids.mantle);
  grid.set(2, 3, 7, ids.chestnut);
  // Warm luminous pale buff breast & belly keel (reads cleanly from below against bright sky!)
  grid.set(2, 0, 5, ids.underwingBuff);
  grid.fillBox(1, 0, 6, 3, 0, 8, ids.underwingBuff);
  grid.set(2, 0, 9, ids.underwingBuff);
  grid.fillBox(1, 1, 9, 3, 1, 10, ids.buff);
  grid.set(2, 1, 10, ids.underwingBuff);

  // Tail root rump fairing + undertail coverts
  grid.fillBox(1, 1, 11, 3, 1, 11, ids.underwingBuff);
  grid.set(2, 2, 11, ids.mantle);

  // Graceful wedged/fanned Golden Eagle tail: cream-white tailBase band + dark primary terminal wedge
  grid.fillBox(1, 1, 12, 3, 1, 13, ids.tailBase);
  grid.set(2, 2, 12, ids.mantle);
  grid.fillBox(0, 1, 14, 4, 1, 14, ids.primary);
  grid.fillBox(1, 1, 14, 3, 1, 14, ids.tailBase);
  grid.fillBox(0, 1, 15, 4, 1, 15, ids.primary);
  grid.fillBox(1, 1, 16, 3, 1, 16, ids.primary);

  return grid;
}

function buildFlockInnerWingGrid(ids: EagleIds, side: -1 | 1): DenseVoxelGrid {
  const nx = 6, ny = 2, nz = 6; // i=0 overlaps torso shoulder, i=1..5 reaches carpal wrist (±0.68 m)
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const put = (i: number, y: number, z: number, mat: number) => {
    grid.set(side > 0 ? i : nx - 1 - i, y, z, mat);
  };

  // Shoulder overlap stub tucked cleanly inside torso shoulder (zero crack during upstroke/downstroke)
  for (let z = 1; z <= 4; z++) {
    put(0, 0, z, z <= 2 ? ids.underwingBuff : ids.mantle);
    if (z <= 2) put(0, 1, z, ids.mantle);
  }

  // Broad soaring inner arm airfoil (cambered 2-voxel leading half, sleek 1-voxel feathered trailing half)
  for (let i = 1; i < nx; i++) {
    for (let z = 0; z < nz; z++) {
      // Lower surface (y=0): warm buff underwing coverts framed by chestnut/mantle & dark primary trailing edge
      const botMat =
        z === 5 ? ids.primary :
        z === 4 ? ids.mantle :
        z === 3 ? ids.chestnut :
        ids.underwingBuff;
      put(i, 0, z, botMat);

      // Upper cambered coverts (y=1) on forward half only -> sleek airfoil taper, not a thick slab
      if (z <= 2) {
        const topMat =
          z === 0 ? ids.body :
          (z === 2 && i >= 1 && i <= 4) ? ids.chestnut :
          ids.mantle;
        put(i, 1, z, topMat);
      }
    }
  }
  return grid;
}

function buildFlockOuterWingGrid(ids: EagleIds, side: -1 | 1): DenseVoxelGrid {
  const nx = 7, ny = 2, nz = 6; // s=0 overlaps carpal wrist, s=1..6 sweeps to slotted upturned primary tips (±1.31 m)
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const put = (s: number, y: number, z: number, mat: number) => {
    grid.set(side > 0 ? s : nx - 1 - s, y, z, mat);
  };

  // Wrist overlap (s=0) & carpal base (s=1) with tapering upper camber
  for (let z = 0; z < nz; z++) {
    const bot0 = z === 5 ? ids.primary : z === 4 ? ids.mantle : z === 3 ? ids.chestnut : ids.underwingBuff;
    put(0, 0, z, bot0);
    if (z <= 2) put(0, 1, z, z === 0 ? ids.body : ids.mantle);

    const bot1 = z >= 4 ? ids.primary : z === 3 ? ids.mantle : z === 2 ? ids.chestnut : ids.underwingBuff;
    put(1, 0, z, bot1);
    if (z <= 1) put(1, 1, z, z === 0 ? ids.body : ids.mantle);
  }

  // Swept sleek 1-voxel-thin outer hand palm (s=2..3)
  for (let z = 1; z <= 5; z++) {
    put(2, 0, z, z >= 3 ? ids.primary : z === 2 ? ids.mantle : ids.buff);
    put(3, 0, z, z >= 3 ? ids.primary : ids.mantle);
  }

  // 3 strictly face-connected slotted primary "eagle finger" feathers with open air gaps (z=2, z=4)
  // Finger 1 (z=1, leading primary) & Finger 2 (z=3, longest mid primary): upturned tips bridged vertically at s=5!
  for (const zFinger of [1, 3] as const) {
    put(4, 0, zFinger, ids.primary);
    put(5, 0, zFinger, ids.primary);
    put(5, 1, zFinger, ids.primary); // vertical face-connected step bridge (ZERO floating diagonal cubes!)
    put(6, 1, zFinger, ids.primary); // upturned wingtip primary feather
  }
  // Finger 3 (z=5, swept trailing primary)
  put(4, 0, 5, ids.primary);
  put(5, 0, 5, ids.primary);

  return grid;
}

/** Build the 5 strictly face-connected rigid voxel bone grids of a companion Golden Eagle. */
export function buildAmbientVoxelEagleParts(): { parts: AmbientVoxelEaglePart[]; palette: VoxelPalette } {
  const { palette, ids } = makeEaglePalette();
  const vs = FLOCK_VOXEL;
  // Tiny ±4 mm Y offset on nested joint overlaps prevents coplanar z-fighting even if a stroke crosses 0 rad.
  const parts: AmbientVoxelEaglePart[] = [
    {
      name: 'body',
      bone: 0,
      grid: buildFlockBodyGrid(ids),
      gridOffset: [0, 0, 0],
      origin: [-2.5 * vs, -1.5 * vs, -7.5 * vs],
    },
    {
      name: 'left-inner-wing',
      bone: 1,
      grid: buildFlockInnerWingGrid(ids, -1),
      gridOffset: [-4, 1, 5],
      origin: [-6.5 * vs, -0.5 * vs + 0.004, -2.5 * vs],
    },
    {
      name: 'left-outer-wing',
      bone: 2,
      grid: buildFlockOuterWingGrid(ids, -1),
      gridOffset: [-10, 1, 5],
      origin: [-12.5 * vs, -0.5 * vs - 0.004, -2.5 * vs],
    },
    {
      name: 'right-inner-wing',
      bone: 3,
      grid: buildFlockInnerWingGrid(ids, 1),
      gridOffset: [3, 1, 5],
      origin: [0.5 * vs, -0.5 * vs + 0.004, -2.5 * vs],
    },
    {
      name: 'right-outer-wing',
      bone: 4,
      grid: buildFlockOuterWingGrid(ids, 1),
      gridOffset: [8, 1, 5],
      origin: [5.5 * vs, -0.5 * vs - 0.004, -2.5 * vs],
    },
  ];
  return { parts, palette };
}

function mergeBoneVoxelMeshes(entries: readonly { raw: RawVoxelMesh; bone: number }[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const e of entries) {
    totalVerts += e.raw.positions.length / 3;
    totalIndices += e.raw.indices.length;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  const voxels = new Float32Array(totalVerts * 4);
  const bones = new Float32Array(totalVerts);
  const indices = new Uint16Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const e of entries) {
    const vCount = e.raw.positions.length / 3;
    positions.set(e.raw.positions, vOff * 3);
    normals.set(e.raw.normals, vOff * 3);
    colors.set(e.raw.colors, vOff * 3);
    voxels.set(e.raw.voxels, vOff * 4);
    bones.fill(e.bone, vOff, vOff + vCount);
    for (let k = 0; k < e.raw.indices.length; k++) {
      indices[iOff + k] = e.raw.indices[k] + vOff;
    }
    vOff += vCount;
    iOff += e.raw.indices.length;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(voxels, 4));
  geo.setAttribute('aBone', new THREE.BufferAttribute(bones, 1));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** Single-draw-call rigid-bone articulated companion voxel eagle geometry (`aBone` 0..4, zero cube shearing). */
function buildAmbientVoxelEagleGeometry(): THREE.BufferGeometry {
  const { parts, palette } = buildAmbientVoxelEagleParts();
  const meshed = parts.map((part) => ({
    bone: part.bone,
    raw: meshVoxelGrid(part.grid, palette, {
      voxelSize: FLOCK_VOXEL,
      origin: part.origin,
      emitBottomAtZero: true,
      greedy: true,
    }),
  }));
  return mergeBoneVoxelMeshes(meshed);
}

/**
 * Custom instanced voxel shader for companion soaring eagles:
 * - Rigid 2-joint wingbeat articulation (shoulder + wrist pivots) rotating BOTH positions and normals
 *   with pure orthonormal rotations (ZERO cube shearing!)
 * - Full MagicaVoxel `VOXEL_SHADE_GLSL` shading in strict uniform control flow
 * - Gentle sky/ground underside bounce (`uFlockSkyLift`) so overhead eagles show warm buff plumage
 * - Smooth per-instance `iOpacity` fade-in/out over thermal patrol cycles
 */
function createAmbientVoxelFlockMaterial(env: Env, voxelLights: VoxelLightRig): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = {
    ...env,
    ...voxelLights.uniforms,
    uVoxelToneAmp: { value: 0.03 },
    uVoxelHueAmp: { value: 0.012 },
    uVoxelSeamStrength: { value: 0.85 },
    uVoxelSnowEnable: { value: 0 },
    uFlockSkyLift: { value: 0.42 },
  };

  const vertexShader = /* glsl */ `
    attribute vec3 aColor;
    attribute vec4 aVoxel;
    attribute float aBone;
    attribute float iOpacity;
    attribute float iPhase;
    attribute float iFlap;

    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vColor;
    varying vec4 vVoxel;
    varying float vOpacity;

    vec3 rotX(vec3 v, float a) {
      float c = cos(a), s = sin(a);
      return vec3(v.x, v.y * c - v.z * s, v.y * s + v.z * c);
    }
    vec3 rotY(vec3 v, float a) {
      float c = cos(a), s = sin(a);
      return vec3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
    }
    vec3 rotZ(vec3 v, float a) {
      float c = cos(a), s = sin(a);
      return vec3(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
    }

    void main() {
      vec3 p = position;
      vec3 nRig = normal;
      float bone = floor(aBone + 0.5);

      if (bone > 0.5) {
        float side = bone > 2.5 ? 1.0 : -1.0;
        bool isOuter = (bone > 1.5 && bone < 2.5) || (bone > 3.5);
        float sinP = sin(iPhase);
        float cosP = cos(iPhase);
        float sinLag = sin(iPhase - 0.82);

        // Graceful soaring dihedral (+0.14 rad) during glides + fluid 2-joint S-curve wingbeats
        float shldZ = 0.14 + sinP * 0.52 * iFlap;
        float shldY = (1.0 - max(0.0, sinP)) * 0.07 * iFlap;
        float shldX = cosP * 0.14 * iFlap;
        float wristZ = -0.07 + sinLag * 0.44 * iFlap;

        vec3 shldPivot = vec3(side * ${FLOCK_SHLD_X.toFixed(6)}, ${FLOCK_SHLD_Y.toFixed(6)}, ${FLOCK_SHLD_Z.toFixed(6)});
        vec3 wrstPivot = vec3(side * ${FLOCK_WRST_X.toFixed(6)}, ${FLOCK_WRST_Y.toFixed(6)}, ${FLOCK_WRST_Z.toFixed(6)});

        if (isOuter) {
          p = rotZ(p - wrstPivot, side * wristZ) + wrstPivot;
          nRig = rotZ(nRig, side * wristZ);
        }
        p -= shldPivot;
        p = rotX(rotY(rotZ(p, side * shldZ), -side * shldY), shldX);
        p += shldPivot;
        nRig = rotX(rotY(rotZ(nRig, side * shldZ), -side * shldY), shldX);
      }

      vec4 worldPos = modelMatrix * (instanceMatrix * vec4(p, 1.0));
      vWorld = worldPos.xyz;
      vNormalW = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * nRig));
      vNormalL = normal;
      vColor = aColor;
      vVoxel = aVoxel;
      vOpacity = iOpacity;
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    ${ENV_GLSL}
    ${SHADOW_GLSL}
    ${VOXEL_SHADE_GLSL}
    uniform float uFlockSkyLift;
    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vColor;
    varying vec4 vVoxel;
    varying float vOpacity;

    void main() {
      // Derivatives and sunShadow MUST run in strict uniform control flow before any discard.
      vec2 fwv = fwidth(vVoxel.xy);
      float fw = max(fwv.x, fwv.y);
      vec3 n = normalize(vNormalW);
      float sh = sunShadow(vWorld, n);

      vec3 col = shadeVoxelSurface(
        vColor,
        vWorld,
        n,
        vNormalL,
        vVoxel.xy,
        vVoxel.z,
        vVoxel.w,
        sh,
        fw,
        fwv
      );

      // Soft sky/ground bounce & backlit feather rim on overhead soaring eagles so undersides
      // show warm buff coverts and pale tail markings instead of mud-black crosses.
      float underMask = clamp(-n.y, 0.0, 1.0);
      vec3 skyBounce = uHorizon * 0.42 + uMid * 0.22 + uSunLight * max(uSunDir.y, 0.0) * 0.16;
      vec3 viewDir = normalize(cameraPosition - vWorld);
      float fresnel = 1.0 - clamp(abs(dot(n, viewDir)), 0.0, 1.0);
      float rim = fresnel * fresnel * fresnel;
      float backDot = max(dot(-viewDir, uSunDir), 0.0);
      float backSun = backDot * backDot * backDot * max(uSunDir.y, 0.0);
      vec3 lift = vColor * (skyBounce * (0.24 + 0.76 * underMask) + uSunLight * backSun * 0.20) * uFlockSkyLift;
      lift += (skyBounce * 0.14 + uSunLight * 0.06) * rim * uFlockSkyLift;
      col += lift * hazeTransmittance(vWorld);

      if (vOpacity < 0.02) discard;
      gl_FragColor = vec4(col, clamp(vOpacity, 0.0, 1.0));
    }
  `;

  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    side: THREE.FrontSide,
    transparent: true,
    depthWrite: true,
  });
  mat.customProgramCacheKey = () => 'voxel-eagle-flock-articulated';
  return mat;
}

interface FlockMember {
  orbitAngle: number;
  orbitSpeed: number;
  orbitRadius: number;
  aheadOffset: number;
  heightOffset: number;
  scale: number;
  cyclePhase: number;
  cyclePeriod: number;
  flapPhase: number;
  flapRate: number;
  bank: number;
  pitch: number;
  initialized: boolean;
}

const AMBIENT_BIRD_COUNT = 5;
const TRAIL_SAMPLES = 18;
const TRAIL_MAX_AGE = 0.14;

function createWingtipTrailMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      attribute float aAcross;
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        vAlpha = aAlpha;
        vAcross = aAcross;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        if (vAlpha < 0.005) discard;
        float across = sin(clamp(vAcross, 0.0, 1.0) * 3.14159265);
        float a = across * across * vAlpha * 0.085;
        if (a < 0.004) discard;
        float dayMix = smoothstep(-0.05, 0.12, uSunDir.y);
        vec3 dayCol = mix(uHorizon, vec3(0.95, 0.96, 0.98), 0.36) * (0.90 + 0.25 * length(uSunLight));
        vec3 nightCol = skyLight(vec3(0.0, 1.0, 0.0)) * 1.25 + vec3(0.85, 0.72, 0.56) * (0.18 * uCity);
        vec3 col = clamp(mix(nightCol, dayCol, dayMix), 0.0, 2.2);
        gl_FragColor = vec4(col, clamp(a, 0.0, 0.11));
      }
    `,
  });
}

/**
 * Build a rigid-bone articulated MagicaVoxel-style Golden Eagle (`BirdRig`).
 * Every sub-part is Greedy-Meshed with 4-neighbor vertex AO and strictly orthogonal cube normals
 * — ZERO vertex skinning or cube shearing during flapping, diving, barrel rolls, or perching.
 */
export function buildVoxelBirdRig(env: Env, voxelLights: VoxelLightRig): BirdRig {
  const root = new THREE.Group();
  root.name = 'voxel-bird-flight-rig';
  root.visible = false;

  const geometries: THREE.BufferGeometry[] = [];
  const { palette, ids } = makeEaglePalette();
  const eagleMat = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.015,
    snow: false,
    cacheKey: 'voxel-eagle',
  });

  const birdRoot = new THREE.Group();
  birdRoot.name = 'player-bird';
  birdRoot.rotation.order = 'YXZ';
  root.add(birdRoot);

  // Rigid-bone hierarchy matching bird-model.ts pivots
  const bodyGroup = new THREE.Group();
  bodyGroup.name = 'eagle-body';
  birdRoot.add(bodyGroup);

  const bodyPart = buildEagleBodyGrid(ids);
  bodyGroup.add(buildVoxelMesh(bodyPart.grid, palette, EAGLE_VOXEL, bodyPart.origin, eagleMat, 'eagle-body-mesh', geometries));

  // Head pivot
  const headGroup = new THREE.Group();
  headGroup.name = 'eagle-head';
  headGroup.position.copy(EAGLE_PIVOT_HEAD);
  bodyGroup.add(headGroup);
  const headPart = buildEagleHeadGrid(ids);
  headGroup.add(buildVoxelMesh(headPart.grid, palette, EAGLE_VOXEL, headPart.origin, eagleMat, 'eagle-head-mesh', geometries));

  // Articulated 2-joint wings (shoulder + wrist rigid pivots)
  const lInnerGroup = new THREE.Group();
  lInnerGroup.name = 'eagle-left-inner-wing';
  lInnerGroup.position.copy(EAGLE_PIVOT_L_SHLD);
  bodyGroup.add(lInnerGroup);
  const lInnerPart = buildEagleInnerWingGrid(ids, -1);
  lInnerGroup.add(buildVoxelMesh(lInnerPart.grid, palette, EAGLE_VOXEL, lInnerPart.origin, eagleMat, 'eagle-left-inner-mesh', geometries));

  const lOuterGroup = new THREE.Group();
  lOuterGroup.name = 'eagle-left-outer-wing';
  lOuterGroup.position.copy(EAGLE_PIVOT_L_WRST);
  lInnerGroup.add(lOuterGroup);
  const lOuterPart = buildEagleOuterWingGrid(ids, -1);
  lOuterGroup.add(buildVoxelMesh(lOuterPart.grid, palette, EAGLE_VOXEL, lOuterPart.origin, eagleMat, 'eagle-left-outer-mesh', geometries));

  const rInnerGroup = new THREE.Group();
  rInnerGroup.name = 'eagle-right-inner-wing';
  rInnerGroup.position.copy(EAGLE_PIVOT_R_SHLD);
  bodyGroup.add(rInnerGroup);
  const rInnerPart = buildEagleInnerWingGrid(ids, 1);
  rInnerGroup.add(buildVoxelMesh(rInnerPart.grid, palette, EAGLE_VOXEL, rInnerPart.origin, eagleMat, 'eagle-right-inner-mesh', geometries));

  const rOuterGroup = new THREE.Group();
  rOuterGroup.name = 'eagle-right-outer-wing';
  rOuterGroup.position.copy(EAGLE_PIVOT_R_WRST);
  rInnerGroup.add(rOuterGroup);
  const rOuterPart = buildEagleOuterWingGrid(ids, 1);
  rOuterGroup.add(buildVoxelMesh(rOuterPart.grid, palette, EAGLE_VOXEL, rOuterPart.origin, eagleMat, 'eagle-right-outer-mesh', geometries));

  // Rigid-bone fanning tail (5 individual feather blades rotating around Y — zero cube stretching!)
  const tailGroup = new THREE.Group();
  tailGroup.name = 'eagle-tail';
  tailGroup.position.copy(EAGLE_PIVOT_TAIL);
  bodyGroup.add(tailGroup);

  const tailFeathers: { pivot: THREE.Group; slot: number }[] = [];
  const longFeatherPart = buildEagleTailFeatherGrid(ids, 9);
  const midFeatherPart = buildEagleTailFeatherGrid(ids, 8);
  const outerFeatherPart = buildEagleTailFeatherGrid(ids, 7);
  const longFeatherGeo = voxelMeshToGeometry(meshVoxelGrid(longFeatherPart.grid, palette, { voxelSize: EAGLE_VOXEL, origin: longFeatherPart.origin, emitBottomAtZero: true }));
  const midFeatherGeo = voxelMeshToGeometry(meshVoxelGrid(midFeatherPart.grid, palette, { voxelSize: EAGLE_VOXEL, origin: midFeatherPart.origin, emitBottomAtZero: true }));
  const outerFeatherGeo = voxelMeshToGeometry(meshVoxelGrid(outerFeatherPart.grid, palette, { voxelSize: EAGLE_VOXEL, origin: outerFeatherPart.origin, emitBottomAtZero: true }));
  geometries.push(longFeatherGeo, midFeatherGeo, outerFeatherGeo);

  for (let slot = -2; slot <= 2; slot++) {
    const absS = Math.abs(slot);
    const pivot = new THREE.Group();
    pivot.name = `eagle-tail-feather-${slot + 2}`;
    pivot.position.set(slot * 0.025, (2 - absS) * 0.012, 0);
    const geo = absS === 0 ? longFeatherGeo : absS === 1 ? midFeatherGeo : outerFeatherGeo;
    const mesh = new THREE.Mesh(geo, eagleMat);
    mesh.frustumCulled = false;
    pivot.add(mesh);
    tailGroup.add(pivot);
    tailFeathers.push({ pivot, slot });
  }

  // Articulated legs & talons
  const legsGroup = new THREE.Group();
  legsGroup.name = 'eagle-legs';
  legsGroup.position.copy(EAGLE_PIVOT_LEGS);
  bodyGroup.add(legsGroup);
  const legsPart = buildEagleLegsGrid(ids);
  legsGroup.add(buildVoxelMesh(legsPart.grid, palette, EAGLE_VOXEL, legsPart.origin, eagleMat, 'eagle-legs-mesh', geometries));

  // Lightweight 1-draw-call rigid-bone articulated instanced ambient voxel soaring companions
  const flockGeo = buildAmbientVoxelEagleGeometry();
  geometries.push(flockGeo);
  const flockOpacity = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockPhase = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockFlap = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  flockGeo.setAttribute('iOpacity', flockOpacity);
  flockGeo.setAttribute('iPhase', flockPhase);
  flockGeo.setAttribute('iFlap', flockFlap);
  const flockMat = createAmbientVoxelFlockMaterial(env, voxelLights);
  const flockMesh = new THREE.InstancedMesh(flockGeo, flockMat, AMBIENT_BIRD_COUNT);
  flockMesh.name = 'ambient-birds';
  flockMesh.frustumCulled = false;
  root.add(flockMesh);

  const members: FlockMember[] = [
    { orbitAngle: 0.4, orbitSpeed: 0.22, orbitRadius: 26, aheadOffset: 60, heightOffset: 10, scale: 0.68, cyclePhase: 0.0, cyclePeriod: 24, flapPhase: 0.3, flapRate: 6.1, bank: 0, pitch: 0, initialized: false },
    { orbitAngle: 1.9, orbitSpeed: -0.18, orbitRadius: 32, aheadOffset: 68, heightOffset: 16, scale: 0.63, cyclePhase: 5.2, cyclePeriod: 28, flapPhase: 1.8, flapRate: 5.5, bank: 0, pitch: 0, initialized: false },
    { orbitAngle: 3.3, orbitSpeed: 0.20, orbitRadius: 24, aheadOffset: 58, heightOffset: 7, scale: 0.58, cyclePhase: 11.5, cyclePeriod: 22, flapPhase: 3.1, flapRate: 6.6, bank: 0, pitch: 0, initialized: false },
    { orbitAngle: 4.7, orbitSpeed: -0.15, orbitRadius: 33, aheadOffset: 67, heightOffset: 19, scale: 0.74, cyclePhase: 17.5, cyclePeriod: 31, flapPhase: 4.2, flapRate: 5.1, bank: 0, pitch: 0, initialized: false },
    { orbitAngle: 5.6, orbitSpeed: 0.25, orbitRadius: 28, aheadOffset: 62, heightOffset: 13, scale: 0.62, cyclePhase: 21.8, cyclePeriod: 27, flapPhase: 5.4, flapRate: 5.9, bank: 0, pitch: 0, initialized: false },
  ];

  // Wingtip vapour ribbons (identical lightweight 1-draw-call ribbon effect as bird-model.ts)
  const vertsPerRibbon = TRAIL_SAMPLES * 2;
  const trisPerRibbon = (TRAIL_SAMPLES - 1) * 2;
  const trailPositions = new Float32Array(vertsPerRibbon * 2 * 3);
  const trailAlphas = new Float32Array(vertsPerRibbon * 2);
  const trailAcross = new Float32Array(vertsPerRibbon * 2);
  const trailIndices = new Uint16Array(trisPerRibbon * 2 * 3);
  for (let side = 0; side < 2; side++) {
    const vBase = side * vertsPerRibbon;
    const iBase = side * trisPerRibbon * 3;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      trailAcross[vBase + s * 2] = 0;
      trailAcross[vBase + s * 2 + 1] = 1;
    }
    for (let s = 0; s < TRAIL_SAMPLES - 1; s++) {
      const a = vBase + s * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      const idx = iBase + s * 6;
      trailIndices[idx] = a;
      trailIndices[idx + 1] = b;
      trailIndices[idx + 2] = c;
      trailIndices[idx + 3] = b;
      trailIndices[idx + 4] = d;
      trailIndices[idx + 5] = c;
    }
  }
  const trailGeo = new THREE.BufferGeometry();
  const trailPosAttr = new THREE.BufferAttribute(trailPositions, 3).setUsage(THREE.DynamicDrawUsage);
  const trailAlphaAttr = new THREE.BufferAttribute(trailAlphas, 1).setUsage(THREE.DynamicDrawUsage);
  trailGeo.setAttribute('position', trailPosAttr);
  trailGeo.setAttribute('aAlpha', trailAlphaAttr);
  trailGeo.setAttribute('aAcross', new THREE.BufferAttribute(trailAcross, 1));
  trailGeo.setIndex(new THREE.BufferAttribute(trailIndices, 1));
  geometries.push(trailGeo);
  const trailMat = createWingtipTrailMaterial(env);
  const trailMesh = new THREE.Mesh(trailGeo, trailMat);
  trailMesh.name = 'bird-wingtip-trails';
  trailMesh.frustumCulled = false;
  trailMesh.renderOrder = 3;
  trailMesh.visible = false;
  root.add(trailMesh);

  interface RibbonBuf {
    x: Float32Array;
    y: Float32Array;
    z: Float32Array;
    age: Float32Array;
    strength: Float32Array;
    count: number;
  }
  const makeRibbon = (): RibbonBuf => ({
    x: new Float32Array(TRAIL_SAMPLES),
    y: new Float32Array(TRAIL_SAMPLES),
    z: new Float32Array(TRAIL_SAMPLES),
    age: new Float32Array(TRAIL_SAMPLES),
    strength: new Float32Array(TRAIL_SAMPLES),
    count: 0,
  });
  const ribbons: [RibbonBuf, RibbonBuf] = [makeRibbon(), makeRibbon()];
  const resetTrails = () => {
    ribbons[0].count = 0;
    ribbons[1].count = 0;
    trailAlphas.fill(0);
    trailAlphaAttr.needsUpdate = true;
    trailMesh.visible = false;
  };

  const tipLocalL = new THREE.Vector3(-0.70, 0.10, 0.0);
  const tipLocalR = new THREE.Vector3(0.70, 0.10, 0.0);
  const tipWorld = new THREE.Vector3();
  const fallbackCam = new THREE.Vector3();
  const segDir = new THREE.Vector3();
  const toCam = new THREE.Vector3();
  const sideVec = new THREE.Vector3();
  const dummy = new THREE.Object3D();
  dummy.rotation.order = 'YXZ';
  let elapsed = 0;

  const updateRibbon = (
    rib: RibbonBuf,
    sideIndex: number,
    tip: THREE.Vector3,
    intensity: number,
    dt: number,
    cam: THREE.Vector3,
  ): boolean => {
    for (let i = 0; i < rib.count; i++) rib.age[i] += dt;
    while (rib.count > 0 && rib.age[rib.count - 1] >= TRAIL_MAX_AGE) rib.count--;

    const movedSq =
      rib.count > 0
        ? (tip.x - rib.x[0]) ** 2 + (tip.y - rib.y[0]) ** 2 + (tip.z - rib.z[0]) ** 2
        : Infinity;
    if (intensity > 0.02 || rib.count > 0) {
      if (rib.count === 0) {
        if (intensity > 0.02) {
          rib.x[0] = tip.x; rib.y[0] = tip.y; rib.z[0] = tip.z;
          rib.age[0] = 0; rib.strength[0] = intensity; rib.count = 1;
        }
      } else if (movedSq > 0.16) {
        const nextCount = Math.min(TRAIL_SAMPLES, rib.count + 1);
        for (let i = nextCount - 1; i >= 1; i--) {
          rib.x[i] = rib.x[i - 1]; rib.y[i] = rib.y[i - 1]; rib.z[i] = rib.z[i - 1];
          rib.age[i] = rib.age[i - 1]; rib.strength[i] = rib.strength[i - 1];
        }
        rib.x[0] = tip.x; rib.y[0] = tip.y; rib.z[0] = tip.z;
        rib.age[0] = 0; rib.strength[0] = intensity; rib.count = nextCount;
      } else {
        rib.x[0] = tip.x; rib.y[0] = tip.y; rib.z[0] = tip.z;
        rib.age[0] = 0; rib.strength[0] = intensity;
      }
    }

    const vBase = sideIndex * vertsPerRibbon;
    if (rib.count < 2) {
      for (let s = 0; s < TRAIL_SAMPLES; s++) {
        trailAlphas[vBase + s * 2] = 0;
        trailAlphas[vBase + s * 2 + 1] = 0;
      }
      return false;
    }

    let anyVisible = false;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      const idx = Math.min(s, rib.count - 1);
      const px = rib.x[idx], py = rib.y[idx], pz = rib.z[idx];
      const prevIdx = Math.max(0, idx - 1);
      const nextIdx = Math.min(rib.count - 1, idx + 1);
      segDir.set(rib.x[prevIdx] - rib.x[nextIdx], rib.y[prevIdx] - rib.y[nextIdx], rib.z[prevIdx] - rib.z[nextIdx]);
      if (segDir.lengthSq() < 1e-6) segDir.set(0, 0, -1); else segDir.normalize();

      toCam.set(cam.x - px, cam.y - py, cam.z - pz);
      if (toCam.lengthSq() < 1e-6) toCam.set(0, 1, 0); else toCam.normalize();

      sideVec.crossVectors(segDir, toCam);
      if (sideVec.lengthSq() < 1e-6) sideVec.set(1, 0, 0); else sideVec.normalize();

      const life = Math.max(0, 1 - rib.age[idx] / TRAIL_MAX_AGE);
      const tailFade = s < rib.count ? life * life * life : 0;
      const headFade = idx === 0 ? 0.25 : 1.0;
      const alpha = rib.strength[idx] * tailFade * headFade;
      if (alpha > 0.008) anyVisible = true;
      const halfW = 0.016 + (1 - life) * 0.044;

      const p0 = (vBase + s * 2) * 3;
      trailPositions[p0] = px - sideVec.x * halfW;
      trailPositions[p0 + 1] = py - sideVec.y * halfW;
      trailPositions[p0 + 2] = pz - sideVec.z * halfW;
      trailPositions[p0 + 3] = px + sideVec.x * halfW;
      trailPositions[p0 + 4] = py + sideVec.y * halfW;
      trailPositions[p0 + 5] = pz + sideVec.z * halfW;

      trailAlphas[vBase + s * 2] = alpha;
      trailAlphas[vBase + s * 2 + 1] = alpha;
    }
    return anyVisible;
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) resetTrails();
    },
    update(state: BirdFlightState, dtSec: number, surfaceHeight: (x: number, z: number) => number, reducedMotion: boolean, cameraPos?: THREE.Vector3, trailScale = 1) {
      const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
      elapsed += dt;

      const phaseStr = state.phase as string;
      const isPerchedPhase = phaseStr === 'landed' || phaseStr === 'perched';
      const perch = clamp(state.perchBlend ?? (isPerchedPhase ? 1 : 0), 0, 1);
      const diveTuck = clamp(state.diveTuck ?? 0, 0, 1);
      const spreadBrake = clamp(state.spreadBrake ?? 0, 0, 1);
      const tailFan = clamp(state.tailFan ?? 0.3, 0, 1);
      const tailPitch = clamp(state.tailPitch ?? 0, -1, 0.3);
      const wingLoad = clamp(state.wingLoad ?? 0.2, 0, 1);

      // Orient player eagle: -Z forward, +Y up, +X right (including 360° barrel roll spin)
      const totalRollDeg = state.bankDeg + (state.visualRollDeg ?? 0);
      birdRoot.position.set(state.x, state.y, state.z);
      birdRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -totalRollDeg * RAD);

      const amp = (state.flapAmp ?? 0) * (1 - perch);
      const phase = state.flapPhase ?? 0;
      const sinP = Math.sin(phase);
      const cosP = Math.cos(phase);
      const sinLag = Math.sin(phase - 0.82);

      // 1. Body upright perch posture + subtle wingbeat lift heave
      const heaveY = reducedMotion ? 0 : -sinP * 0.055 * amp + Math.sin(elapsed * 2.1) * 0.012 * perch;
      bodyGroup.position.set(0, heaveY - 0.04 * perch, 0);
      bodyGroup.rotation.set(0.56 * perch, 0, 0);

      // 2. Head: steady horizon gaze, looking into turns & calmly scanning when perched
      const perchScanYaw = reducedMotion ? 0 : Math.sin(elapsed * 0.62) * 0.40 * perch;
      headGroup.rotation.set(
        lerp(-state.pitchDeg * RAD * 0.20, -0.48, perch),
        lerp(-state.bankDeg * RAD * 0.28, perchScanYaw, perch),
        0,
      );

      // 3. Articulated 2-joint rigid-bone wings (smooth flap, soaring dihedral, dive tuck, flare spread, perched fold)
      const flyShldZ = 0.09 + wingLoad * 0.06 + sinP * 0.56 * amp - diveTuck * 0.14 + spreadBrake * 0.05;
      const flyWristZ = -0.08 + wingLoad * 0.04 + sinLag * 0.46 * amp - diveTuck * 0.12 - spreadBrake * 0.04;
      const flySweepY = diveTuck * 0.38 - spreadBrake * 0.16 + (1 - Math.max(0, sinP)) * 0.06 * amp;
      const flyTwistX = cosP * 0.16 * amp + spreadBrake * 0.24 - diveTuck * 0.06;

      const shldZ = lerp(flyShldZ, -0.78, perch);
      const shldY = lerp(flySweepY, 1.16, perch);
      const shldX = lerp(flyTwistX, 0.42, perch);
      const wristZ = lerp(flyWristZ, 0.56, perch);
      const wristY = lerp(diveTuck * 0.18 - spreadBrake * 0.08, -0.62, perch);

      rInnerGroup.rotation.set(shldX, -shldY, shldZ);
      lInnerGroup.rotation.set(shldX, shldY, -shldZ);
      rOuterGroup.rotation.set(0, -wristY, wristZ);
      lOuterGroup.rotation.set(0, wristY, -wristZ);

      // 4. Tail: pitches down as airbrake + rigidly fans 5 overlapping rectrix feathers!
      const tailRotX = lerp(tailPitch * 0.48 - state.pitchDeg * RAD * 0.12, -0.42, perch);
      const tailRotZ = lerp(-state.bankDeg * RAD * 0.22, 0, perch);
      tailGroup.rotation.set(tailRotX, 0, tailRotZ);
      const fanStep = lerp(0.055 + 0.19 * tailFan - diveTuck * 0.04, 0.04, perch);
      for (const tf of tailFeathers) {
        tf.pivot.rotation.y = tf.slot * fanStep;
      }

      // 5. Legs & talons: tucked in cruise/dive, reaching forward during landing flare, standing straight when perched
      const flareReach = phaseStr === 'flaring' ? 0.85 : spreadBrake * 0.45;
      const legPitch = lerp(lerp(-1.52, -0.18, flareReach), -0.56, perch);
      const tuckLift = (1 - perch) * (1 - flareReach);
      legsGroup.position.set(
        EAGLE_PIVOT_LEGS.x,
        EAGLE_PIVOT_LEGS.y + 0.08 * tuckLift,
        EAGLE_PIVOT_LEGS.z + 0.06 * tuckLift,
      );
      legsGroup.rotation.set(legPitch, 0, 0);

      // Update wingtip vapour trails
      if (reducedMotion || trailScale <= 0 || perch > 0.15) {
        if (trailMesh.visible || ribbons[0].count > 0 || ribbons[1].count > 0) resetTrails();
      } else {
        birdRoot.updateMatrixWorld(true);
        const cam = cameraPos ?? fallbackCam.set(state.x, state.y + 4, state.z + 12);
        const rollActive = state.rollDir ? Math.sin(Math.PI * clamp(state.rollProgress ?? 0, 0, 1)) : 0;
        const rawTrail =
          computeWingtipTrailIntensity({
            bankDeg: state.bankDeg,
            boostBlend: state.boostBlend,
            speed: state.speed,
            rollActive,
          }) * trailScale;

        tipWorld.copy(tipLocalL).applyMatrix4(lOuterGroup.matrixWorld);
        const visL = updateRibbon(ribbons[0], 0, tipWorld, rawTrail, dt, cam);
        tipWorld.copy(tipLocalR).applyMatrix4(rOuterGroup.matrixWorld);
        const visR = updateRibbon(ribbons[1], 1, tipWorld, rawTrail, dt, cam);
        const anyVis = visL || visR;
        trailMesh.visible = anyVis;
        if (anyVis) {
          trailPosAttr.needsUpdate = true;
          trailAlphaAttr.needsUpdate = true;
        }
      }

      // Update instanced rigid-bone ambient voxel companions (alternating glides, wingbeat bursts & thermal fade cycles)
      const yawRad = state.yawDeg * RAD;
      const sinY = Math.sin(yawRad);
      const cosY = Math.cos(yawRad);
      const rightX = cosY;
      const rightZ = sinY;
      const smoothK = dt > 0 ? 1 - Math.exp(-dt * 4.5) : 1;

      for (let i = 0; i < AMBIENT_BIRD_COUNT; i++) {
        const m = members[i];
        m.orbitAngle += m.orbitSpeed * dt;

        // Smooth fade-in/out thermal patrol cycle (22..31 s) matching bird-model.ts natural arrivals & departures
        const cycle = 0.5 + 0.5 * Math.sin(((elapsed + m.cyclePhase) / m.cyclePeriod) * Math.PI * 2);
        const opT = clamp((cycle - 0.22) / 0.35, 0, 1);
        const opacity = reducedMotion ? 0.55 : opT * opT * (3 - 2 * opT);

        // Realistic alternating soaring glides & active wingbeat bursts
        const rawBurst = Math.max(0, Math.sin(elapsed * 0.55 + m.cyclePhase) - 0.35) / 0.65;
        const burst = rawBurst * rawBurst * (3 - 2 * rawBurst);
        const flapAmp = reducedMotion ? 0 : 0.14 + burst * 0.72;
        m.flapPhase += m.flapRate * (0.45 + 0.55 * burst) * dt;

        const ca = Math.cos(m.orbitAngle);
        const sa = Math.sin(m.orbitAngle);
        const localRight = ca * m.orbitRadius;
        const localAhead = m.aheadOffset + sa * m.orbitRadius * 0.65;
        const wx = state.x + sinY * localAhead + rightX * localRight;
        const wz = state.z - cosY * localAhead + rightZ * localRight;
        const floor = surfaceHeight(wx, wz);

        const thermalY = Math.sin(m.orbitAngle * 1.5) * 3.8;
        const dThermalY = Math.cos(m.orbitAngle * 1.5) * 1.5 * m.orbitSpeed * 3.8;
        const rawWy = state.y + m.heightOffset + thermalY;
        const minWy = floor + 24;
        const clampedLow = rawWy < minWy;
        // Subtle vertical heave coupled strictly to active wingbeat downstrokes (zero artificial idle bobbing)
        const wingHeave = reducedMotion ? 0 : -Math.sin(m.flapPhase) * flapAmp * 0.18;
        const wy = Math.max(minWy, rawWy) + wingHeave;

        const dLocalRight = -sa * m.orbitRadius * m.orbitSpeed;
        const dLocalAhead = ca * m.orbitRadius * 0.65 * m.orbitSpeed;
        const vx = state.vx * 0.72 + sinY * dLocalAhead + rightX * dLocalRight;
        const vz = state.vz * 0.72 - cosY * dLocalAhead + rightZ * dLocalRight;
        const rawVy = state.vy * 0.55 + dThermalY;
        const effectiveVy = clampedLow ? Math.max(0, rawVy) : rawVy;

        const horizSpeed = Math.max(4.0, Math.hypot(vx, vz));
        const heading = Math.atan2(vx, -vz);

        // Dynamic bank angle derived from actual horizontal centripetal turning curvature
        const ddLocalRight = -ca * m.orbitRadius * m.orbitSpeed * m.orbitSpeed;
        const ddLocalAhead = -sa * m.orbitRadius * 0.65 * m.orbitSpeed * m.orbitSpeed;
        const ax = sinY * ddLocalAhead + rightX * ddLocalRight;
        const az = -cosY * ddLocalAhead + rightZ * ddLocalRight;
        const fx = vx / horizSpeed;
        const fz = vz / horizSpeed;
        const latAccel = ax * -fz + az * fx;
        const targetBank = clamp(Math.atan2(latAccel * 2.4, 9.81), -0.48, 0.48);
        const targetPitch = clamp(Math.atan2(effectiveVy, horizSpeed), -0.34, 0.34);

        m.bank = m.initialized ? lerp(m.bank, targetBank, smoothK) : targetBank;
        m.pitch = m.initialized ? lerp(m.pitch, targetPitch, smoothK) : targetPitch;
        m.initialized = true;

        dummy.position.set(wx, wy, wz);
        dummy.rotation.set(m.pitch, -heading, -m.bank);
        dummy.scale.setScalar(m.scale);
        dummy.updateMatrix();
        flockMesh.setMatrixAt(i, dummy.matrix);
        flockOpacity.setX(i, opacity);
        flockPhase.setX(i, m.flapPhase);
        flockFlap.setX(i, flapAmp);
      }
      flockMesh.instanceMatrix.needsUpdate = true;
      flockOpacity.needsUpdate = true;
      flockPhase.needsUpdate = true;
      flockFlap.needsUpdate = true;
    },
    dispose() {
      for (const g of geometries) g.dispose();
      eagleMat.dispose();
      flockMat.dispose();
      trailMat.dispose();
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  TASK B: Rigid-Bone Articulated Voxel Boeing 787-8 Dreamliner
// ═══════════════════════════════════════════════════════════════════════════

const B787_VOXEL = 0.68; // ~57.1 m length (84 voxels), ~59.8 m wingspan (88 voxels)

interface AirlinerIds {
  fuselage: number;
  belly: number;
  wing: number;
  leading: number;
  nacelle: number;
  navy: number;
  cyan: number;
  windowDay: number;
  cabinWindow: number; // subtle dark in day, warm amber glow at night via uCity
  exhaust: number;
  fanBlade: number;
  gearStrut: number;
  tire: number;
  spoiler: number;
  navRed: number;
  navGreen: number;
  beaconRed: number;
  strobeWhite: number;
  landingLight: number;
}

function makeAirlinerPalette(): { palette: VoxelPalette; ids: AirlinerIds } {
  const palette = new VoxelPalette();
  const ids: AirlinerIds = {
    fuselage: palette.add({ rgb: VOXEL_PALETTE.airlinerFuselage }),
    belly: palette.add({ rgb: VOXEL_PALETTE.airlinerBelly }),
    wing: palette.add({ rgb: VOXEL_PALETTE.airlinerWing }),
    leading: palette.add({ rgb: VOXEL_PALETTE.airlinerLeading }),
    nacelle: palette.add({ rgb: VOXEL_PALETTE.airlinerNacelle }),
    navy: palette.add({ rgb: VOXEL_PALETTE.airlinerLiveryNavy }),
    cyan: palette.add({ rgb: VOXEL_PALETTE.airlinerLiveryCyan }),
    windowDay: palette.add({ rgb: VOXEL_PALETTE.airlinerWindow }),
    // Cabin windows: warm glow at night scaled by uCity (signedEmit > 0)
    cabinWindow: palette.add({ rgb: [0.32, 0.24, 0.14], emit: 2.2, alwaysLit: false }),
    exhaust: palette.add({ rgb: [0.09, 0.10, 0.12] }),
    fanBlade: palette.add({ rgb: [0.05, 0.055, 0.068] }),
    gearStrut: palette.add({ rgb: [0.32, 0.34, 0.37] }),
    tire: palette.add({ rgb: VOXEL_PALETTE.tireBlack }),
    spoiler: palette.add({ rgb: [0.14, 0.16, 0.19] }),
    // Always-lit navigation & anti-collision lights (signedEmit < 0)
    navRed: palette.add({ rgb: VOXEL_PALETTE.navRed, emit: 2.5, alwaysLit: true }),
    navGreen: palette.add({ rgb: VOXEL_PALETTE.navGreen, emit: 2.5, alwaysLit: true }),
    beaconRed: palette.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.0, alwaysLit: true }),
    strobeWhite: palette.add({ rgb: [1.0, 0.98, 0.95], emit: 3.2, alwaysLit: true }),
    landingLight: palette.add({ rgb: VOXEL_PALETTE.headlight, emit: 3.5, alwaysLit: true }),
  };
  return { palette, ids };
}

/**
 * 8-voxel-wide octagonal cylindrical Dreamliner fuselage (z = -42..+41 -> 57.12 m),
 * stepped nose cone, dark wraparound cockpit glass, navy+cyan cheatline,
 * night-glowing passenger windows, wing-to-body belly fairing, satcom & antennas, APU tailcone.
 */
function buildAirlinerFuselageGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 10; // x = 1..8 is main 8-voxel fuselage; x = 0,9 hold belly fairing bulge
  const ny = 12; // y = 2..9 main 8-voxel tube; y = 0..1 belly fairing; y = 10..11 satcom/antennas
  const nz = 84; // 84 * 0.68 = 57.12 m (nose at z=0 -> -28.56 m, APU tail at z=83 -> +28.56 m)
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const cx = 5.0; // grid center X between 4 & 5 -> world X = 0
  for (let z = 0; z < nz; z++) {
    // World Z relative to fuselage center (-28.56 .. +28.56)
    const wz = (z - 41.5) * B787_VOXEL;

    // Cross-section radius & vertical center matching Boeing 787-8 double-bubble profile
    let rx = 4.05;
    let ry = 4.15;
    let cy = 6.0;
    if (wz < -27.2) { rx = 0.9; ry = 0.9; cy = 5.0; }
    else if (wz < -25.8) { rx = 1.9; ry = 1.85; cy = 5.15; }
    else if (wz < -24.0) { rx = 2.85; ry = 2.75; cy = 5.45; }
    else if (wz < -21.6) { rx = 3.55; ry = 3.55; cy = 5.75; }
    else if (wz < -18.4) { rx = 3.98; ry = 4.05; cy = 5.95; }
    else if (wz > 26.8) { rx = 0.85; ry = 0.85; cy = 8.0; }
    else if (wz > 24.4) { rx = 1.65; ry = 1.65; cy = 7.65; }
    else if (wz > 20.4) { rx = 2.65; ry = 2.65; cy = 7.15; }
    else if (wz > 15.0) { rx = 3.45; ry = 3.45; cy = 6.6; }
    else if (wz > 10.5) { rx = 3.90; ry = 3.95; cy = 6.2; }

    for (let y = 1; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        const dx = (x + 0.5 - cx) / rx;
        const dy = (y + 0.5 - cy) / ry;
        const d2 = dx * dx + dy * dy;
        // Octagonal-rounded chamfer rule: crisp 8-voxel silhouette!
        const l1 = Math.abs(dx) + Math.abs(dy);
        if (d2 > 1.04 || l1 > 1.38) continue;

        let mat = ids.fuselage;
        // Radome nose tip
        if (wz < -26.8) {
          mat = ids.leading;
        } else if (wz > 26.8) {
          mat = ids.exhaust; // APU exhaust cone
        } else if (wz > -25.6 && wz < -21.4 && y >= Math.round(cy + 0.8) && y <= Math.round(cy + 2.1)) {
          // Wraparound dark cockpit windshield
          mat = ids.windowDay;
        } else if (dy < -0.35) {
          // Lower fuselage belly
          mat = ids.belly;
        } else if (wz > -21.0 && wz < 17.5 && (x === 1 || x === 8)) {
          // Iconic livery cheatline + night-glowing passenger windows along fuselage sides
          if (y === 6) {
            mat = z % 2 === 0 ? ids.cabinWindow : ids.fuselage;
          } else if (y === 5) {
            mat = ids.navy;
          } else if (y === 4) {
            mat = ids.cyan;
          }
        }
        grid.set(x, y, z, mat);
      }
    }
  }

  // Wing-to-body belly fairing (wider sculpted canoe under center wing box)
  grid.fillEllipsoid(5.0, 2.0, 41.5, 4.9, 1.5, 13.5, ids.belly);

  // Dorsal Satcom radome hump & forward VHF blade antenna
  grid.fillBox(4, 10, 48, 5, 10, 53, ids.fuselage);
  grid.fillBox(4, 10, 26, 4, 11, 27, ids.fuselage);

  grid.hollow();
  return {
    grid,
    origin: [-cx * B787_VOXEL, -6.0 * B787_VOXEL, -42 * B787_VOXEL],
  };
}

/** Sleek 1-voxel-thick (0.68 m) swept vertical stabilizer fin centered at x = 0 with navy & cyan livery. */
function buildAirlinerVerticalFinGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 1, ny = 18, nz = 20;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  for (let y = 0; y < ny; y++) {
    const t = y / (ny - 1);
    const zLead = Math.round(lerp(0, 15, t));
    const zTrail = Math.round(lerp(12, 18, t));
    for (let z = zLead; z <= zTrail; z++) {
      // Crisp diagonal cyan stripe sweeping upward across deep navy fin
      const stripeCenter = zLead + (zTrail - zLead) * 0.34;
      const mat = Math.abs(z - stripeCenter) < 1.15 ? ids.cyan : z === zLead ? ids.leading : ids.navy;
      grid.set(0, y, z, mat);
    }
  }
  return {
    grid,
    // Starts at y = +1.36 m inside top tailcone up to y = +13.6 m (total height ~17.8 m above runway)
    origin: [-0.5 * B787_VOXEL, 2 * B787_VOXEL, 24 * B787_VOXEL],
  };
}

/** Swept tapered horizontal stabilizer (one side). */
function buildAirlinerHStabGrid(ids: AirlinerIds, side: -1 | 1): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 14; // 14 * 0.68 = 9.52 m per side -> ~20.4 m span with tailcone
  const ny = 2;
  const nz = 12;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  for (let i = 0; i < nx; i++) {
    const t = i / (nx - 1);
    const xIdx = side > 0 ? i : nx - 1 - i;
    const zLead = Math.round(lerp(0, 8, t));
    const zTrail = Math.round(lerp(7, 11, t));
    const yOff = t > 0.5 ? 1 : 0;
    for (let z = zLead; z <= zTrail; z++) {
      grid.set(xIdx, yOff, z, z === zLead ? ids.leading : ids.wing);
    }
  }
  const originX = side > 0 ? 0.68 : -0.68 - nx * B787_VOXEL;
  return {
    grid,
    origin: [originX, 1.15, 29 * B787_VOXEL],
  };
}

/**
 * Swept-back Boeing 787-8 wing with graceful upward flex, raked upward-curved wingtip,
 * flap track fairing canoes, and always-lit navigation light cube at the tip!
 */
function buildAirlinerWingGrid(ids: AirlinerIds, side: -1 | 1): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 41; // 41 * 0.68 = 27.88 m from root (x = ±2.04 m) -> total wingspan 59.84 m!
  const ny = 10; // upward curved dihedral + raked wingtip flex
  const nz = 28; // swept leading -> trailing edge
  const grid = new DenseVoxelGrid(nx, ny, nz);

  for (let i = 0; i < nx; i++) {
    const t = i / (nx - 1);
    const xIdx = side > 0 ? i : nx - 1 - i;
    // Signature 787 swept planform + raked tip
    const zLead = Math.round(lerp(0, 24, Math.pow(t, 1.06)));
    const zTrail = Math.round(lerp(16, 26, Math.pow(t, 0.92)));
    // Graceful upward wing flex curve (low at root, sweeping up dramatically toward tip)
    const yBase = Math.round(1 + 7.2 * Math.pow(t, 1.48));
    const thick = t < 0.25 ? 2 : 1;

    for (let z = zLead; z <= zTrail; z++) {
      const mat = z === zLead ? ids.leading : z === zTrail ? ids.belly : ids.wing;
      for (let h = 0; h < thick; h++) {
        grid.set(xIdx, Math.min(ny - 1, yBase + h), z, mat);
      }
    }
  }

  // Always-lit red (port -X) or green (starboard +X) wingtip navigation light voxel
  const tipX = side > 0 ? nx - 1 : 0;
  grid.set(tipX, 8, 25, side < 0 ? ids.navRed : ids.navGreen);
  grid.set(tipX, 8, 24, side < 0 ? ids.navRed : ids.navGreen);

  // 3 underwing flap track fairing canoes per wing
  for (const [spanIdx, zStart, zEnd] of [
    [6, 15, 20],
    [15, 17, 21],
    [24, 19, 22],
  ] as const) {
    const xIdx = side > 0 ? spanIdx : nx - 1 - spanIdx;
    const t = spanIdx / (nx - 1);
    const yUnder = Math.max(0, Math.round(1 + 7.2 * Math.pow(t, 1.48)) - 1);
    for (let z = zStart; z <= zEnd; z++) {
      grid.set(xIdx, yUnder, z, ids.belly);
    }
  }

  const originX = side > 0 ? 3 * B787_VOXEL : -3 * B787_VOXEL - nx * B787_VOXEL;
  return {
    grid,
    origin: [originX, -2.05, -11 * B787_VOXEL],
  };
}

/** Twin GEnx turbofan nacelle shell + wing pylon + open intake lip + exhaust nozzle/plug. */
function buildAirlinerNacelleGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 6, ny = 8, nz = 12;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  // Sculpted pylon rising to meet the wing underside
  grid.fillBox(2, 5, 3, 3, 7, 10, ids.wing);

  // Hollow octagonal turbofan cowling barrel (z = 0..7)
  const cx = 3.0, cy = 3.0;
  for (let z = 0; z <= 7; z++) {
    for (let y = 0; y <= 5; y++) {
      for (let x = 0; x <= 5; x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        const r = Math.hypot(dx, dy);
        if (r > 2.95 || r < 1.95) continue;
        // Intake metallic leading lip at front
        const mat = z === 0 ? ids.leading : z === 7 ? ids.exhaust : ids.nacelle;
        grid.set(x, y, z, mat);
      }
    }
  }

  // Dark inner backing wall behind spinning rotor (z = 3..4)
  for (let y = 1; y <= 4; y++) {
    for (let x = 1; x <= 4; x++) {
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) < 2.2) {
        grid.set(x, y, 4, ids.exhaust);
      }
    }
  }

  // Core exhaust nozzle & center metallic plug (z = 8..11)
  grid.fillBox(2, 2, 8, 3, 3, 10, ids.exhaust);
  grid.set(2, 2, 11, ids.leading);
  grid.set(3, 2, 11, ids.leading);
  grid.set(2, 3, 11, ids.leading);
  grid.set(3, 3, 11, ids.leading);

  return {
    grid,
    origin: [-cx * B787_VOXEL, -cy * B787_VOXEL, -4.5 * B787_VOXEL],
  };
}

/** Crisp spinning voxel turbofan rotor hub + radial blades inside engine intake. */
function buildTurbofanRotorGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const vs = 0.52;
  const n = 7;
  const grid = new DenseVoxelGrid(n, n, 2);
  // Center spinner nose cone
  grid.set(3, 3, 0, ids.fuselage);
  grid.set(3, 3, 1, ids.fanBlade);
  // 4 orthogonal + 4 diagonal radial fan blades forming crisp silhouette
  for (const [x, y] of [
    [3, 1], [3, 2], [3, 4], [3, 5],
    [1, 3], [2, 3], [4, 3], [5, 3],
    [2, 2], [4, 2], [2, 4], [4, 4],
    [1, 2], [5, 4], [4, 1], [2, 5],
  ] as const) {
    grid.set(x, y, 1, ids.fanBlade);
  }
  return {
    grid,
    origin: [-n * 0.5 * vs, -n * 0.5 * vs, -0.5 * vs],
  };
}

/** Sliding voxel thrust-reverser aft sleeve cowl. */
function buildReverserSleeveGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number] } {
  const nx = 6, ny = 6, nz = 3;
  const grid = new DenseVoxelGrid(nx, ny, nz);
  const cx = 3.0, cy = 3.0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const r = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (r > 2.95 || r < 2.05) continue;
        grid.set(x, y, z, z === 0 ? ids.exhaust : ids.nacelle);
      }
    }
  }
  return {
    grid,
    origin: [-cx * B787_VOXEL, -cy * B787_VOXEL, -nz * 0.5 * B787_VOXEL],
  };
}

/** Small voxel slab helper for flaps, spoilers, ailerons, elevators, rudder. */
function buildControlSlabGrid(
  nx: number,
  ny: number,
  nz: number,
  matId: number,
  vs: number,
  origin: readonly [number, number, number],
): { grid: DenseVoxelGrid; origin: [number, number, number]; vs: number } {
  const grid = new DenseVoxelGrid(nx, ny, nz);
  grid.fillBox(0, 0, 0, nx - 1, ny - 1, nz - 1, matId);
  return { grid, origin: [origin[0], origin[1], origin[2]], vs };
}

/**
 * Retractable twin-wheel nose gear strut calibrated so bottom of tires sits at exact
 * world `y = -AIRLINER_GEAR_HEIGHT (-4.20 m)` when pivot is at `(0, -2.02, -21.2)`.
 */
function buildNoseGearGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number]; vs: number } {
  const vs = 0.28; // fine crisp wheels & struts!
  const nx = 5, ny = 8, nz = 4; // height = 8 * 0.28 = 2.24 m -> matches -2.02 to -4.26 (~ -4.20)
  const grid = new DenseVoxelGrid(nx, ny, nz);
  // Oleo strut + brace
  for (let y = 2; y < ny; y++) grid.set(2, y, 2, ids.gearStrut);
  grid.set(2, 6, 1, ids.gearStrut);
  grid.set(2, 5, 1, ids.gearStrut);
  // Forward landing light voxel pair on nose gear strut
  grid.set(2, 4, 0, ids.landingLight);
  // Axle
  grid.fillBox(0, 1, 2, 4, 1, 2, ids.gearStrut);
  // Twin dark voxel tires (radius ~0.42 m -> 3×3 block minus corners, resting at y=0)
  for (const tx of [0, 4] as const) {
    grid.fillBox(tx, 0, 1, tx, 2, 3, ids.tire);
    grid.set(tx, 1, 2, ids.gearStrut); // wheel hub cap
  }
  return {
    grid,
    vs,
    // Bottom of tires placed at exact -2.18 m below pivot (-2.02) => exact -4.20 m (= -AIRLINER_GEAR_HEIGHT)!
    origin: [-nx * 0.5 * vs, -(AIRLINER_GEAR_HEIGHT - 2.02), -2.5 * vs],
  };
}

/**
 * Retractable heavy main landing gear strut + 4-wheel bogie truck calibrated so bottom
 * of tires sits at exact world `y = -AIRLINER_GEAR_HEIGHT (-4.20 m)` when pivot is at `(±4.85, -1.72, 1.6)`.
 */
function buildMainGearGrid(ids: AirlinerIds): { grid: DenseVoxelGrid; origin: [number, number, number]; vs: number } {
  const vs = 0.32;
  const nx = 5, ny = 8, nz = 7; // height = 8 * 0.32 = 2.56 m
  const grid = new DenseVoxelGrid(nx, ny, nz);
  // Heavy oleo strut column
  for (let y = 1; y < ny; y++) grid.set(2, y, 3, ids.gearStrut);
  // Bogie longitudinal beam + dual axles
  grid.fillBox(2, 1, 1, 2, 1, 5, ids.gearStrut);
  grid.fillBox(0, 1, 1, 4, 1, 1, ids.gearStrut);
  grid.fillBox(0, 1, 5, 4, 1, 5, ids.gearStrut);
  // 4-wheel bogie truck (2 front, 2 aft crisp dark voxel tires with silver hubs)
  for (const tx of [0, 4] as const) {
    for (const tz of [0, 4] as const) {
      grid.fillBox(tx, 0, tz, tx, 2, tz + 2, ids.tire);
      grid.set(tx, 1, tz + 1, ids.gearStrut); // silver rim hub
    }
  }
  return {
    grid,
    vs,
    // Bottom of tires placed at exact -2.48 m below pivot (-1.72) => exact -4.20 m (= -AIRLINER_GEAR_HEIGHT)!
    origin: [-nx * 0.5 * vs, -(AIRLINER_GEAR_HEIGHT - 1.72), -3.5 * vs],
  };
}

const SMOKE_COUNT = 16;

/**
 * Build a rigid-bone articulated MagicaVoxel-style Boeing 787-8 Dreamliner (`PlayerAirlinerRig`).
 * Matches exact dimensions (~57 m × ~60 m), exact runway contact (`AIRLINER_GEAR_HEIGHT = 4.2 m`),
 * animated flaps/spoilers/ailerons/elevators/rudder, spinning turbofan blades, sliding thrust reversers,
 * retractable 3-point gear with 4-wheel main bogies, always-lit voxel nav/beacon/landing lights,
 * and touchdown tire smoke puffs.
 */
export function buildVoxelAirlinerRig(env: Env, voxelLights: VoxelLightRig): PlayerAirlinerRig {
  const root = new THREE.Group();
  root.name = 'voxel-player-airliner-rig';
  root.visible = false;

  const geometries: THREE.BufferGeometry[] = [];
  const { palette, ids } = makeAirlinerPalette();
  const airlinerMat = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.028,
    hueAmp: 0.008,
    seamStrength: 1.35,
    snow: false,
    cacheKey: 'voxel-airliner',
  });

  const planeRoot = new THREE.Group();
  planeRoot.name = 'player-airliner';
  planeRoot.rotation.order = 'YXZ';
  root.add(planeRoot);

  // 1. Static airframe components (fuselage, vertical tail, horizontal stabilizers, swept wings, nacelles)
  const fusePart = buildAirlinerFuselageGrid(ids);
  planeRoot.add(buildVoxelMesh(fusePart.grid, palette, B787_VOXEL, fusePart.origin, airlinerMat, 'airliner-fuselage', geometries));

  const vFinPart = buildAirlinerVerticalFinGrid(ids);
  planeRoot.add(buildVoxelMesh(vFinPart.grid, palette, B787_VOXEL, vFinPart.origin, airlinerMat, 'airliner-vertical-tail', geometries));

  for (const side of [-1, 1] as const) {
    const hsPart = buildAirlinerHStabGrid(ids, side);
    planeRoot.add(buildVoxelMesh(hsPart.grid, palette, B787_VOXEL, hsPart.origin, airlinerMat, `airliner-hstab-${side < 0 ? 'l' : 'r'}`, geometries));

    const wPart = buildAirlinerWingGrid(ids, side);
    planeRoot.add(buildVoxelMesh(wPart.grid, palette, B787_VOXEL, wPart.origin, airlinerMat, `airliner-wing-${side < 0 ? 'l' : 'r'}`, geometries));
  }

  // Wing-root forward landing light voxels (toggle on when gear extended)
  const wingLightPart = buildControlSlabGrid(2, 1, 1, ids.landingLight, 0.45, [-0.45, -0.225, -0.225]);
  const wingLightGeo = voxelMeshToGeometry(meshVoxelGrid(wingLightPart.grid, palette, { voxelSize: wingLightPart.vs, origin: wingLightPart.origin, emitBottomAtZero: true }));
  geometries.push(wingLightGeo);
  const landingLightVoxels: THREE.Mesh[] = [];
  for (const side of [-1, 1] as const) {
    const lm = new THREE.Mesh(wingLightGeo, airlinerMat);
    lm.position.set(side * 4.2, -1.65, -7.8);
    lm.frustumCulled = false;
    planeRoot.add(lm);
    landingLightVoxels.push(lm);
  }

  // 2. Blinking anti-collision red beacon voxels (dorsal + ventral) & white strobe voxels (wingtips + tail)
  const beaconPart = buildControlSlabGrid(1, 1, 1, ids.beaconRed, 0.55, [-0.275, -0.275, -0.275]);
  const beaconGeo = voxelMeshToGeometry(meshVoxelGrid(beaconPart.grid, palette, { voxelSize: 0.55, origin: beaconPart.origin, emitBottomAtZero: true }));
  const strobePart = buildControlSlabGrid(1, 1, 1, ids.strobeWhite, 0.55, [-0.275, -0.275, -0.275]);
  const strobeGeo = voxelMeshToGeometry(meshVoxelGrid(strobePart.grid, palette, { voxelSize: 0.55, origin: strobePart.origin, emitBottomAtZero: true }));
  geometries.push(beaconGeo, strobeGeo);

  const beaconTop = new THREE.Mesh(beaconGeo, airlinerMat);
  beaconTop.position.set(0, 3.15, -2.0);
  const beaconBelly = new THREE.Mesh(beaconGeo, airlinerMat);
  beaconBelly.position.set(0, -3.45, 2.0);
  const strobeTail = new THREE.Mesh(strobeGeo, airlinerMat);
  strobeTail.position.set(0, 1.55, 28.6);
  const strobePort = new THREE.Mesh(strobeGeo, airlinerMat);
  strobePort.position.set(-29.7, 3.6, 10.6);
  const strobeStbd = new THREE.Mesh(strobeGeo, airlinerMat);
  strobeStbd.position.set(29.7, 3.6, 10.6);
  for (const m of [beaconTop, beaconBelly, strobeTail, strobePort, strobeStbd]) {
    m.frustumCulled = false;
    planeRoot.add(m);
  }

  // 3. Twin underwing GEnx turbofan nacelles + spinning voxel fan blades + sliding thrust reversers
  const nacPart = buildAirlinerNacelleGrid(ids);
  const nacGeo = voxelMeshToGeometry(meshVoxelGrid(nacPart.grid, palette, { voxelSize: B787_VOXEL, origin: nacPart.origin, emitBottomAtZero: true }));
  const fanPart = buildTurbofanRotorGrid(ids);
  const fanGeo = voxelMeshToGeometry(meshVoxelGrid(fanPart.grid, palette, { voxelSize: 0.52, origin: fanPart.origin, emitBottomAtZero: true }));
  const revPart = buildReverserSleeveGrid(ids);
  const revGeo = voxelMeshToGeometry(meshVoxelGrid(revPart.grid, palette, { voxelSize: B787_VOXEL, origin: revPart.origin, emitBottomAtZero: true }));
  geometries.push(nacGeo, fanGeo, revGeo);

  const fans: THREE.Mesh[] = [];
  const reversers: THREE.Mesh[] = [];
  for (const side of [-1, 1] as const) {
    const ex = side * 9.8, ey = -1.55, ez = -4.6;
    const nm = new THREE.Mesh(nacGeo, airlinerMat);
    nm.name = `airliner-nacelle-${side < 0 ? 'l' : 'r'}`;
    nm.position.set(ex, ey, ez);
    nm.frustumCulled = false;
    planeRoot.add(nm);

    const fm = new THREE.Mesh(fanGeo, airlinerMat);
    fm.name = `airliner-fan-${side < 0 ? 'l' : 'r'}`;
    fm.position.set(ex, ey, ez - 1.9);
    fm.frustumCulled = false;
    planeRoot.add(fm);
    fans.push(fm);

    const rm = new THREE.Mesh(revGeo, airlinerMat);
    rm.name = `airliner-reverser-${side < 0 ? 'l' : 'r'}`;
    rm.position.set(ex, ey, ez + 0.9);
    rm.frustumCulled = false;
    planeRoot.add(rm);
    reversers.push(rm);
  }

  // 4. Articulated voxel trailing-edge Fowler flaps, spoilers, and ailerons
  const flapPivots: { obj: THREE.Group; baseY: number; baseZ: number }[] = [];
  const spoilerPivots: THREE.Group[] = [];
  const aileronPivots: { obj: THREE.Group; side: -1 | 1 }[] = [];

  const flapPart = buildControlSlabGrid(18, 1, 3, ids.wing, 0.60, [-5.4, -0.3, 0]);
  const flapGeo = voxelMeshToGeometry(meshVoxelGrid(flapPart.grid, palette, { voxelSize: flapPart.vs, origin: flapPart.origin, emitBottomAtZero: true }));
  const spPart = buildControlSlabGrid(16, 1, 2, ids.spoiler, 0.56, [-4.48, 0, 0]);
  const spGeo = voxelMeshToGeometry(meshVoxelGrid(spPart.grid, palette, { voxelSize: spPart.vs, origin: spPart.origin, emitBottomAtZero: true }));
  const ailPart = buildControlSlabGrid(12, 1, 2, ids.wing, 0.56, [-3.36, -0.28, 0]);
  const ailGeo = voxelMeshToGeometry(meshVoxelGrid(ailPart.grid, palette, { voxelSize: ailPart.vs, origin: ailPart.origin, emitBottomAtZero: true }));
  geometries.push(flapGeo, spGeo, ailGeo);

  for (const side of [-1, 1] as const) {
    const fp = new THREE.Group();
    const baseY = -0.68, baseZ = 4.55;
    fp.position.set(side * 10.6, baseY, baseZ);
    fp.rotation.set(0, side * -0.18, side * 0.12);
    const fm = new THREE.Mesh(flapGeo, airlinerMat);
    fm.name = `airliner-flap-${side < 0 ? 'l' : 'r'}`;
    fm.frustumCulled = false;
    fp.add(fm);
    planeRoot.add(fp);
    flapPivots.push({ obj: fp, baseY, baseZ });

    const sp = new THREE.Group();
    sp.position.set(side * 11.4, 0.12, 2.75);
    sp.rotation.set(0, side * -0.22, side * 0.12);
    const sm = new THREE.Mesh(spGeo, airlinerMat);
    sm.name = `airliner-spoiler-${side < 0 ? 'l' : 'r'}`;
    sm.frustumCulled = false;
    sp.add(sm);
    planeRoot.add(sp);
    spoilerPivots.push(sp);

    const ap = new THREE.Group();
    ap.position.set(side * 22.4, 2.0, 7.6);
    ap.rotation.set(0, side * -0.34, side * 0.16);
    const am = new THREE.Mesh(ailGeo, airlinerMat);
    am.name = `airliner-aileron-${side < 0 ? 'l' : 'r'}`;
    am.frustumCulled = false;
    ap.add(am);
    planeRoot.add(ap);
    aileronPivots.push({ obj: ap, side });
  }

  // 5. Articulated voxel elevators & rudder
  const elevPart = buildControlSlabGrid(14, 1, 2, ids.wing, 0.58, [-4.06, -0.29, 0]);
  const elevGeo = voxelMeshToGeometry(meshVoxelGrid(elevPart.grid, palette, { voxelSize: elevPart.vs, origin: elevPart.origin, emitBottomAtZero: true }));
  geometries.push(elevGeo);
  const elevPivots: THREE.Group[] = [];
  for (const side of [-1, 1] as const) {
    const ep = new THREE.Group();
    ep.position.set(side * 5.2, 1.56, 25.8);
    ep.rotation.set(0, side * -0.28, side * 0.10);
    const em = new THREE.Mesh(elevGeo, airlinerMat);
    em.name = `airliner-elevator-${side < 0 ? 'l' : 'r'}`;
    em.frustumCulled = false;
    ep.add(em);
    planeRoot.add(ep);
    elevPivots.push(ep);
  }

  const rudPart = buildControlSlabGrid(1, 16, 3, ids.navy, 0.64, [-0.32, 0, 0]);
  const rudGeo = voxelMeshToGeometry(meshVoxelGrid(rudPart.grid, palette, { voxelSize: rudPart.vs, origin: rudPart.origin, emitBottomAtZero: true }));
  geometries.push(rudGeo);
  const rudderPivot = new THREE.Group();
  rudderPivot.name = 'airliner-rudder';
  rudderPivot.position.set(0, 2.5, 25.4);
  rudderPivot.rotation.x = 0.24;
  const rudMesh = new THREE.Mesh(rudGeo, airlinerMat);
  rudMesh.frustumCulled = false;
  rudderPivot.add(rudMesh);
  planeRoot.add(rudderPivot);

  // 6. Retractable 3-point voxel landing gear (calibrated to AIRLINER_GEAR_HEIGHT = 4.20 m!)
  const noseGearPivot = new THREE.Group();
  noseGearPivot.name = 'airliner-nose-gear';
  noseGearPivot.position.set(0, -2.02, -21.2);
  const nosePart = buildNoseGearGrid(ids);
  noseGearPivot.add(buildVoxelMesh(nosePart.grid, palette, nosePart.vs, nosePart.origin, airlinerMat, 'airliner-nose-gear-mesh', geometries));
  planeRoot.add(noseGearPivot);

  const mainGearPart = buildMainGearGrid(ids);
  const mainGearGeo = voxelMeshToGeometry(meshVoxelGrid(mainGearPart.grid, palette, { voxelSize: mainGearPart.vs, origin: mainGearPart.origin, emitBottomAtZero: true }));
  geometries.push(mainGearGeo);
  const mainGearPivots: { obj: THREE.Group; side: -1 | 1 }[] = [];
  for (const side of [-1, 1] as const) {
    const mp = new THREE.Group();
    mp.name = `airliner-main-gear-${side < 0 ? 'l' : 'r'}`;
    mp.position.set(side * 4.85, -1.72, 1.6);
    const mg = new THREE.Mesh(mainGearGeo, airlinerMat);
    mg.frustumCulled = false;
    mp.add(mg);
    planeRoot.add(mp);
    mainGearPivots.push({ obj: mp, side });
  }

  // 7. Distant-visible soft additive glow halos paired with the emissive voxel nav/beacon/landing lights
  const LIGHT_COUNT = 8;
  const lPos = new Float32Array(LIGHT_COUNT * 3);
  const lCol = new Float32Array(LIGHT_COUNT * 3);
  const lSize = new Float32Array(LIGHT_COUNT);
  const lAlpha = new Float32Array(LIGHT_COUNT);
  const lPosAttr = new THREE.BufferAttribute(lPos, 3).setUsage(THREE.DynamicDrawUsage);
  const lSizeAttr = new THREE.BufferAttribute(lSize, 1).setUsage(THREE.DynamicDrawUsage);
  const lAlphaAttr = new THREE.BufferAttribute(lAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  lCol.set([1.0, 0.14, 0.12], 0 * 3);
  lCol.set([0.14, 1.0, 0.34], 1 * 3);
  lCol.set([0.96, 0.98, 1.0], 2 * 3);
  lCol.set([0.96, 0.98, 1.0], 3 * 3);
  lCol.set([1.0, 0.16, 0.12], 4 * 3);
  lCol.set([1.0, 0.16, 0.12], 5 * 3);
  lCol.set([1.0, 0.97, 0.88], 6 * 3);
  lCol.set([1.0, 0.96, 0.86], 7 * 3);
  const lightGeo = new THREE.BufferGeometry();
  lightGeo.setAttribute('position', lPosAttr);
  lightGeo.setAttribute('aColor', new THREE.BufferAttribute(lCol, 3));
  lightGeo.setAttribute('aSize', lSizeAttr);
  lightGeo.setAttribute('aAlpha', lAlphaAttr);
  geometries.push(lightGeo);
  const lightMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aAlpha;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(8.0, -mv.z);
        vColor = aColor;
        vAlpha = aAlpha;
        gl_PointSize = clamp(aSize * 380.0 / dist, 2.0, 20.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float glow = exp(-r2 * 22.0) + 0.30 * exp(-r2 * 6.0);
        gl_FragColor = vec4(vColor * glow * 1.25, vAlpha);
      }
    `,
  });
  const lightPoints = new THREE.Points(lightGeo, lightMat);
  lightPoints.name = 'player-airliner-lights';
  lightPoints.frustumCulled = false;
  root.add(lightPoints);

  const lightLocalCoords: readonly [number, number, number][] = [
    [-29.7, 3.6, 10.0],   // Port red nav
    [29.7, 3.6, 10.0],    // Starboard green nav
    [-29.7, 3.6, 10.6],   // Port strobe
    [29.7, 3.6, 10.6],    // Starboard strobe
    [0, 3.15, -2.0],      // Top red beacon
    [0, -3.45, 2.0],      // Belly red beacon
    [0, -2.9, -21.8],     // Nose gear landing light
    [0, 1.55, 28.6],      // Tail white strobe
  ];

  // 8. Touchdown tire rubber smoke puffs (16 preallocated particles, 1 draw call)
  const sPos = new Float32Array(SMOKE_COUNT * 3);
  const sSize = new Float32Array(SMOKE_COUNT);
  const sAlpha = new Float32Array(SMOKE_COUNT);
  const sPosAttr = new THREE.BufferAttribute(sPos, 3).setUsage(THREE.DynamicDrawUsage);
  const sSizeAttr = new THREE.BufferAttribute(sSize, 1).setUsage(THREE.DynamicDrawUsage);
  const sAlphaAttr = new THREE.BufferAttribute(sAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  const smokeGeo = new THREE.BufferGeometry();
  smokeGeo.setAttribute('position', sPosAttr);
  smokeGeo.setAttribute('aSize', sSizeAttr);
  smokeGeo.setAttribute('aAlpha', sAlphaAttr);
  geometries.push(smokeGeo);
  const smokeMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aAlpha;
      varying float vAlpha;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(10.0, -mv.z);
        vAlpha = aAlpha;
        gl_PointSize = clamp(aSize * 750.0 / dist, 2.0, 88.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float soft = exp(-r2 * 10.5) * (1.0 - smoothstep(0.14, 0.25, r2));
        vec3 smokeCol = mix(uHorizon * 0.85, vec3(0.92, 0.93, 0.95), 0.68) * (0.45 + 0.55 * smoothstep(-0.08, 0.18, uSunDir.y));
        gl_FragColor = vec4(smokeCol, soft * vAlpha * 0.55);
      }
    `,
  });
  const smokePoints = new THREE.Points(smokeGeo, smokeMat);
  smokePoints.name = 'player-airliner-smoke';
  smokePoints.frustumCulled = false;
  smokePoints.visible = false;
  root.add(smokePoints);

  interface SmokePuff {
    x: number; y: number; z: number;
    vx: number; vy: number; vz: number;
    age: number; maxAge: number;
  }
  const puffs: SmokePuff[] = Array.from({ length: SMOKE_COUNT }, () => ({
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 99, maxAge: 1.6,
  }));
  let nextPuff = 0;
  const localVec = new THREE.Vector3();
  let elapsed = 0;

  const spawnTireSmoke = (state: AirlinerFlightState) => {
    planeRoot.updateMatrixWorld(true);
    for (let burst = 0; burst < 6; burst++) {
      const side = burst % 2 === 0 ? -1 : 1;
      localVec.set(side * 4.85, -3.9, 1.6 + (burst - 2.5) * 0.45).applyMatrix4(planeRoot.matrixWorld);
      const p = puffs[nextPuff++ % SMOKE_COUNT];
      p.x = localVec.x;
      p.y = localVec.y;
      p.z = localVec.z;
      p.vx = state.vx * 0.18 + side * (1.5 + burst * 0.35);
      p.vy = 1.8 + (burst % 3) * 0.65;
      p.vz = state.vz * 0.18;
      p.age = 0;
      p.maxAge = 1.45 + (burst % 3) * 0.25;
    }
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) {
        for (const p of puffs) p.age = 99;
        smokePoints.visible = false;
      }
    },
    update(state: AirlinerFlightState, dtSec: number, reducedMotion: boolean) {
      const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
      elapsed += dt;

      planeRoot.position.set(state.x, state.y, state.z);
      planeRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -state.bankDeg * RAD);

      // Turbofan blade rotation & sliding thrust-reverser aft cowls
      for (let i = 0; i < fans.length; i++) {
        fans[i].rotation.z = reducedMotion ? 0 : state.fanPhase;
        reversers[i].position.z = -4.6 + 0.9 + clamp(state.reverser, 0, 1) * 1.1;
      }

      // Trailing-edge Fowler flaps slide aft & down smoothly (0 / 15 / 30 deg)
      const f = clamp(state.flapsDeploy, 0, 1);
      for (const fp of flapPivots) {
        fp.obj.position.y = fp.baseY - f * 0.58;
        fp.obj.position.z = fp.baseZ + f * 1.15;
        fp.obj.rotation.x = -f * 0.56;
      }

      // Wing spoilers / speedbrakes hinge sharply upward on touchdown/braking
      const sp = clamp(state.spoilers, 0, 1);
      for (const s of spoilerPivots) {
        s.rotation.x = sp * 0.88;
      }

      // Ailerons, elevators, and rudder deflections
      for (const a of aileronPivots) {
        a.obj.rotation.x = a.side * state.aileron * 0.36;
      }
      for (const e of elevPivots) {
        e.rotation.x = state.elevator * 0.34;
      }
      rudderPivot.rotation.y = -state.rudder * 0.38;

      // Retractable landing gear + oleo compression squat on runway
      const g = clamp(state.gearDeploy, 0, 1);
      const gearVis = g > 0.02;
      noseGearPivot.visible = gearVis;
      if (gearVis) {
        noseGearPivot.rotation.x = (1 - g) * -1.55;
        noseGearPivot.rotation.y = state.phase === 'rollout' || state.phase === 'takeoff' ? -state.rudder * 0.42 : 0;
        noseGearPivot.position.y = -2.02 + state.gearSquat * 0.24;
      }
      for (const mp of mainGearPivots) {
        mp.obj.visible = gearVis;
        if (gearVis) {
          mp.obj.rotation.z = mp.side * (1 - g) * -1.48;
          mp.obj.position.y = -1.72 + state.gearSquat * 0.28;
        }
      }

      // Update voxel beacons, strobes, and wing-root landing lights
      const strobeWave = (elapsed * 1.1) % 1;
      const strobeOn = strobeWave < 0.08 || (strobeWave > 0.16 && strobeWave < 0.24);
      const beaconOn = Math.sin(elapsed * 3.8) > 0.62;
      const landingOn = g > 0.5 && state.phase !== 'stopped';
      beaconTop.visible = beaconOn;
      beaconBelly.visible = beaconOn;
      strobeTail.visible = strobeOn;
      strobePort.visible = strobeOn;
      strobeStbd.visible = strobeOn;
      for (const lm of landingLightVoxels) lm.visible = landingOn;

      // Update distant-visible additive glow halos
      planeRoot.updateMatrixWorld(true);
      const nightBoost = 0.42 + 0.58 * clamp(env.uCity.value * 1.5, 0, 1);
      const strobe = strobeOn ? 1.0 : 0.08;
      const beacon = beaconOn ? 1.0 : 0.1;
      const sizes = [3.6, 3.6, 4.6, 4.6, 4.2, 4.2, 6.8, 3.6];
      const alphas = [
        nightBoost,
        nightBoost,
        strobe * Math.max(0.55, nightBoost),
        strobe * Math.max(0.55, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        landingOn ? 1.0 : 0.0,
        strobe * 0.8 * nightBoost,
      ];
      for (let i = 0; i < LIGHT_COUNT; i++) {
        const c = lightLocalCoords[i];
        localVec.set(c[0], c[1], c[2]).applyMatrix4(planeRoot.matrixWorld);
        lPos[i * 3] = localVec.x;
        lPos[i * 3 + 1] = localVec.y;
        lPos[i * 3 + 2] = localVec.z;
        lSize[i] = sizes[i];
        lAlpha[i] = alphas[i];
      }
      lPosAttr.needsUpdate = true;
      lSizeAttr.needsUpdate = true;
      lAlphaAttr.needsUpdate = true;

      // Touchdown tire smoke puffs
      if (state.justTouchedDown && !reducedMotion) {
        spawnTireSmoke(state);
      }
      let anySmoke = false;
      for (let i = 0; i < SMOKE_COUNT; i++) {
        const p = puffs[i];
        if (p.age < p.maxAge) {
          p.age += dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.z += p.vz * dt;
          p.vx *= Math.exp(-1.5 * dt);
          p.vz *= Math.exp(-1.5 * dt);
          const life = clamp(1 - p.age / p.maxAge, 0, 1);
          sPos[i * 3] = p.x;
          sPos[i * 3 + 1] = p.y;
          sPos[i * 3 + 2] = p.z;
          sSize[i] = 2.4 + (1 - life) * 7.5;
          sAlpha[i] = life * life;
          if (sAlpha[i] > 0.01) anySmoke = true;
        } else {
          sAlpha[i] = 0;
        }
      }
      smokePoints.visible = anySmoke;
      if (anySmoke) {
        sPosAttr.needsUpdate = true;
        sSizeAttr.needsUpdate = true;
        sAlphaAttr.needsUpdate = true;
      }
    },
    dispose() {
      for (const g of geometries) g.dispose();
      airlinerMat.dispose();
      lightMat.dispose();
      smokeMat.dispose();
    },
  };
}
