import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { VALLEY_MIST_GLSL } from '../valley-mist-glsl.ts';
import type { Heightfield } from '../heightfield.ts';
import { LINE, RAIL, type LineFeature } from '../lines-data.ts';
import { finishSteps, yieldFrameWork } from '../task-yield.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from '../geometry-memory.ts';
import { rng } from '../util.ts';
import { trafficSegments, trafficLaneFraction } from '../traffic-access.ts';
import { trafficJunctions, chooseConnection } from '../traffic-junctions.ts';
import { computeJunctionTurnBezier, evalQuadraticBezier } from '../road-navigation.ts';
import {
  AMBER_SECONDS,
  GREEN_SECONDS,
  HALF_CYCLE,
  remainingAfterSignal,
  signalApproaches,
  signalAspect,
  type Approach,
} from '../traffic-signals.ts';
import { lightSpriteGeometry, LIGHT_SPRITE_FRAGMENT, LIGHT_SPRITE_VERTEX } from '../light-sprites.ts';
import {
  createRailGradeIndex,
  railwayPath,
  trainSections,
  type RailwayRoute,
} from '../railway-path.ts';
import { RAIL_BALLAST } from '../rail-ballast.ts';
import type { Box } from '../geo.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';
import {
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  packVoxelColors,
  packVoxelNormals,
  voxelMeshToGeometry,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import {
  VOXEL_SHADE_GLSL,
  createVoxelMaterial,
  type VoxelLightRig,
  type VoxelPointLight,
} from './voxel-shader.ts';

/** Road widths in metres for each GSI width rank (mirrors roads.ts without extensionless imports). */
const ROAD_WIDTH = [3, 4.5, 9, 16, 24] as const;

export const VOXEL_VEHICLE_TYPES = ['sedan', 'kei', 'taxi', 'bus', 'van'] as const;
export type VoxelVehicleType = (typeof VOXEL_VEHICLE_TYPES)[number];

export const VOXEL_TRAIN_LIVERIES = ['hankyu', 'keihan', 'jr', 'shinkansen', 'randen'] as const;
export type VoxelTrainLivery = (typeof VOXEL_TRAIN_LIVERIES)[number];
export type VoxelTrainCarRole = 'front' | 'middle' | 'rear';

export const VEHICLE_VOXEL_SIZE = 0.22;
export const TRAIN_VOXEL_SIZE = 0.25;

import {
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type TrafficAudioProbe,
} from './voxel-traffic-probe.ts';

export {
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type TrafficAudioProbe,
};

/** Pre-allocated typed-array snapshot of every active Kyoto train service, updated in place with zero GC. */
export interface LiveTrainFleet {
  readonly routeCount: number;
  readonly serviceCount: number;
  readonly routeIds: readonly string[];
  readonly routeLiveries: readonly VoxelTrainLivery[];
  readonly routeServiceStart: Int32Array;
  readonly routeServiceCount: Int32Array;
  readonly routeLengths: Float64Array;
  readonly svcRoute: Int16Array;
  readonly svcX: Float32Array;
  readonly svcY: Float32Array;
  readonly svcZ: Float32Array;
  readonly svcDx: Float32Array;
  readonly svcDz: Float32Array;
  readonly svcDist: Float64Array;
  readonly svcHalfSpan: Float32Array;
  readonly svcSpeed: Float32Array;
  readonly svcDir: Int8Array;
  readonly svcVisible: Uint8Array;
  /** 0 = surface, 1 = elevated viaduct, 2 = tunnel, 3 = underground */
  readonly svcState: Uint8Array;
}

const TRAFFIC_PROBE_RADIUS = 180;
const TRAFFIC_PROBE_RADIUS_SQ = TRAFFIC_PROBE_RADIUS * TRAFFIC_PROBE_RADIUS;
const TRAFFIC_PROBE_INV_RADIUS_SQ = 1 / TRAFFIC_PROBE_RADIUS_SQ;
const TRAFFIC_PROBE_MIN_SPEED = 1.5;
const TRAFFIC_PROBE_FLOW_SCALE = 1 / 8;

// Distinct sentinel RGB used in vehicle grids so Greedy Meshing keeps paintable body voxels
// cleanly separated from fixed trim, windows, wheels, stripes, and lights.
const PAINT_SENTINEL: LinearRGB = [0.992, 0.992, 0.992];

function isSentinel(r: number, g: number, b: number): boolean {
  return (
    Math.abs(r - PAINT_SENTINEL[0]) < 0.004 &&
    Math.abs(g - PAINT_SENTINEL[1]) < 0.004 &&
    Math.abs(b - PAINT_SENTINEL[2]) < 0.004
  );
}

const vehicleRawCache = new Map<VoxelVehicleType, RawVoxelMesh>();
const trainCarRawCache = new Map<string, RawVoxelMesh>();

/** Convert a `RawVoxelMesh` into a Three.js `BufferGeometry` with `aPaint` mask for instanced body colors. */
function vehicleRawToGeometry(raw: RawVoxelMesh): THREE.BufferGeometry {
  const geo = voxelMeshToGeometry(raw);
  const vCount = raw.positions.length / 3;
  const paint = new Float32Array(vCount);
  // Clone colors before clearing PAINT_SENTINEL so the module-cached RawVoxelMesh stays immutable.
  const colors = new Float32Array(raw.colors);
  for (let i = 0; i < vCount; i++) {
    const i3 = i * 3;
    if (isSentinel(colors[i3], colors[i3 + 1], colors[i3 + 2])) {
      paint[i] = 1.0;
      colors[i3] = 1.0;
      colors[i3 + 1] = 1.0;
      colors[i3 + 2] = 1.0;
    }
  }
  const packedColors = packVoxelColors(colors);
  geo.setAttribute(
    'aColor',
    new THREE.BufferAttribute(packedColors, 3, packedColors instanceof Uint8Array),
  );
  geo.setAttribute('aPaint', new THREE.BufferAttribute(paint, 1));
  releaseGeometryOnUpload(geo);
  return geo;
}

/** Helper to sculpt recessed tires inside dark wheel arches at the given front/rear X indices. */
function carveWheelArches(
  grid: DenseVoxelGrid,
  xs: readonly [number, number],
  zMax: number,
  mTire: number,
  mRim: number,
  mVoid: number,
): void {
  for (const ax of xs) {
    // Carve outer wheel well corner voxels and place recessed dark tires
    for (const sideZ of [0, zMax]) {
      const innerZ = sideZ === 0 ? 1 : zMax - 1;
      grid.clear(ax - 1, 1, sideZ);
      grid.clear(ax, 1, sideZ);
      grid.clear(ax + 1, 1, sideZ);
      grid.clear(ax - 1, 0, sideZ);
      grid.clear(ax, 0, sideZ);
      grid.clear(ax + 1, 0, sideZ);
      // Tire tread + alloy hub center
      grid.set(ax - 1, 0, sideZ, mTire);
      grid.set(ax, 0, sideZ, mTire);
      grid.set(ax + 1, 0, sideZ, mTire);
      grid.set(ax - 1, 1, sideZ, mTire);
      grid.set(ax, 1, sideZ, mRim);
      grid.set(ax + 1, 1, sideZ, mTire);
      // Dark wheel well backing
      grid.fillBox(ax - 1, 0, innerZ, ax + 1, 1, innerZ, mVoid);
    }
  }
}

/**
 * Build one of 5 distinct multi-part Greedy-Meshed Japanese voxel vehicles (`0.22 m` cubes, AO baked).
 * Local coordinate convention: `+X` forward, `+Y` up (tires resting at `y = 0`), `+Z` across.
 */
export function buildVoxelVehicleRaw(type: VoxelVehicleType): RawVoxelMesh {
  const cached = vehicleRawCache.get(type);
  if (cached) return cached;

  const vs = VEHICLE_VOXEL_SIZE;
  const palette = new VoxelPalette();
  const mPaint = palette.add({ rgb: PAINT_SENTINEL });
  const mGlass = palette.add({ rgb: VOXEL_PALETTE.carGlass });
  const mTire = palette.add({ rgb: VOXEL_PALETTE.tireBlack });
  const mRim = palette.add({ rgb: VOXEL_PALETTE.concreteLight });
  const mBumper = palette.add({ rgb: [0.055, 0.058, 0.064] });
  const mGrille = palette.add({ rgb: [0.022, 0.024, 0.028] });
  const mPlate = palette.add({ rgb: [0.72, 0.72, 0.66] });
  const mHead = palette.add({ rgb: VOXEL_PALETTE.headlight, emit: 3.5 });
  const mTail = palette.add({ rgb: VOXEL_PALETTE.taillight, emit: 1.6 });
  const mLantern = palette.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 3.0 });
  const mWinWarm = palette.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.05 });
  const mBusLight = palette.add({ rgb: VOXEL_PALETTE.busLightGreen });
  const mBusDark = palette.add({ rgb: VOXEL_PALETTE.busDarkGreen });
  const mBusCream = palette.add({ rgb: VOXEL_PALETTE.busCream });
  const mRoofGray = palette.add({ rgb: VOXEL_PALETTE.concreteMid });
  const mAcPod = palette.add({ rgb: VOXEL_PALETTE.concreteLight });
  const mVanWhite = palette.add({ rgb: VOXEL_PALETTE.carWhite });
  const mVoid = palette.add({ rgb: [0.015, 0.016, 0.018] });

  let grid: DenseVoxelGrid;

  if (type === 'sedan' || type === 'taxi') {
    const ny = type === 'taxi' ? 8 : 7;
    grid = new DenseVoxelGrid(20, ny, 8);
    // Lower body slab (y = 1..3) with recessed underside clearance
    grid.fillBox(1, 1, 0, 18, 3, 7, mPaint);
    // Bumpers front/rear
    grid.fillBox(19, 1, 0, 19, 1, 7, mBumper);
    grid.fillBox(0, 1, 0, 0, 1, 7, mBumper);
    // Hood slightly chamfered at front nose
    grid.fillBox(15, 3, 0, 18, 3, 7, mPaint);
    grid.fillBox(19, 2, 0, 19, 2, 7, mPaint);
    // Front grille + license plate + glowing headlights
    grid.fillBox(19, 2, 2, 19, 2, 5, mGrille);
    grid.set(19, 1, 3, mPlate);
    grid.set(19, 1, 4, mPlate);
    grid.set(19, 2, 0, mHead);
    grid.set(19, 2, 1, mHead);
    grid.set(19, 2, 6, mHead);
    grid.set(19, 2, 7, mHead);
    // Rear trunk + glowing red taillights
    grid.fillBox(0, 2, 0, 0, 3, 7, mPaint);
    grid.set(0, 2, 0, mTail);
    grid.set(0, 2, 1, mTail);
    grid.set(0, 2, 6, mTail);
    grid.set(0, 2, 7, mTail);
    grid.set(0, 1, 3, mPlate);
    grid.set(0, 1, 4, mPlate);
    // Stepped cabin greenhouse (x = 4..13, y = 4..6)
    grid.fillBox(5, 4, 0, 13, 5, 7, mGlass);
    // Solid body pillars (A/B/C pillars) framing side windows
    grid.fillBox(5, 4, 0, 5, 5, 0, mPaint);
    grid.fillBox(5, 4, 7, 5, 5, 7, mPaint);
    grid.fillBox(9, 4, 0, 9, 5, 0, mPaint);
    grid.fillBox(9, 4, 7, 9, 5, 7, mPaint);
    grid.fillBox(13, 4, 0, 13, 5, 0, mPaint);
    grid.fillBox(13, 4, 7, 13, 5, 7, mPaint);
    // Stepped windshield sill + rear deck
    grid.fillBox(14, 4, 1, 14, 4, 6, mGlass);
    grid.fillBox(4, 4, 1, 4, 4, 6, mGlass);
    // Crisp roof panel
    grid.fillBox(6, 6, 1, 12, 6, 6, mPaint);
    // Recessed wheel arches & tires
    carveWheelArches(grid, [4, 15], 7, mTire, mRim, mVoid);

    if (type === 'taxi') {
      // Iconic glowing warm Kyoto taxi roof lantern (行灯)
      grid.fillBox(9, 7, 3, 10, 7, 4, mLantern);
    }
  } else if (type === 'kei') {
    // Boxy compact Japanese kei car (tall cube silhouette, short hood, cute rear tailgate)
    grid = new DenseVoxelGrid(16, 8, 7);
    grid.fillBox(1, 1, 0, 14, 3, 6, mPaint);
    // Flat front & rear bumpers
    grid.fillBox(15, 1, 0, 15, 2, 6, mPaint);
    grid.fillBox(15, 1, 0, 15, 1, 6, mBumper);
    grid.fillBox(0, 1, 0, 0, 2, 6, mPaint);
    grid.fillBox(0, 1, 0, 0, 1, 6, mBumper);
    // Cute short nose headlights & grille
    grid.fillBox(15, 2, 2, 15, 2, 4, mGrille);
    grid.set(15, 2, 0, mHead);
    grid.set(15, 2, 1, mHead);
    grid.set(15, 2, 5, mHead);
    grid.set(15, 2, 6, mHead);
    // Rear taillights & plate
    grid.set(0, 2, 0, mTail);
    grid.set(0, 2, 6, mTail);
    grid.set(0, 1, 3, mPlate);
    // Tall boxy passenger cabin extending almost to rear tailgate
    grid.fillBox(1, 4, 0, 12, 6, 6, mGlass);
    // Thick cute corner pillars
    for (const px of [1, 6, 12]) {
      grid.fillBox(px, 4, 0, px, 6, 0, mPaint);
      grid.fillBox(px, 4, 6, px, 6, 6, mPaint);
    }
    // Tall flat roof + tiny roof drip rail edge
    grid.fillBox(1, 7, 0, 12, 7, 6, mPaint);
    grid.fillBox(2, 7, 1, 11, 7, 5, mPaint);
    carveWheelArches(grid, [3, 12], 6, mTire, mRim, mVoid);
  } else if (type === 'van') {
    // Kei delivery van: flat cab-over front + boxy white cargo cube!
    grid = new DenseVoxelGrid(16, 9, 7);
    // Dark lower chassis rail
    grid.fillBox(1, 1, 0, 15, 1, 6, mBumper);
    // Flat cab-over front (x = 12..15)
    grid.fillBox(12, 2, 0, 15, 4, 6, mVanWhite);
    grid.fillBox(15, 2, 2, 15, 2, 4, mGrille);
    grid.set(15, 2, 0, mHead);
    grid.set(15, 2, 1, mHead);
    grid.set(15, 2, 5, mHead);
    grid.set(15, 2, 6, mHead);
    // Cab greenhouse (windshield + side windows)
    grid.fillBox(12, 5, 0, 14, 7, 6, mGlass);
    grid.fillBox(12, 5, 0, 12, 7, 0, mVanWhite);
    grid.fillBox(12, 5, 6, 12, 7, 6, mVanWhite);
    grid.fillBox(14, 5, 0, 14, 5, 6, mVanWhite);
    grid.fillBox(12, 8, 1, 14, 8, 5, mVanWhite);
    // Boxy white cargo cube (x = 0..11, y = 2..8) with subtle paint accent stripe
    grid.fillBox(0, 2, 0, 11, 8, 6, mVanWhite);
    grid.fillBox(1, 4, 0, 10, 4, 0, mPaint);
    grid.fillBox(1, 4, 6, 10, 4, 6, mPaint);
    // Rear cargo door center seam hint + glowing red taillights
    grid.fillBox(0, 2, 3, 0, 7, 3, mRoofGray);
    grid.set(0, 2, 0, mTail);
    grid.set(0, 2, 1, mTail);
    grid.set(0, 2, 5, mTail);
    grid.set(0, 2, 6, mTail);
    grid.set(0, 1, 3, mPlate);
    carveWheelArches(grid, [3, 13], 6, mTire, mRim, mVoid);
  } else {
    // Kyoto City Bus (市バス): light green / dark green / cream stripes, warm passenger windows, AC pods!
    grid = new DenseVoxelGrid(44, 14, 11);
    // Lower dark-green skirt band (y = 1..2)
    grid.fillBox(1, 1, 0, 42, 2, 10, mBusDark);
    // Iconic light-green belt stripe (y = 3..4)
    grid.fillBox(1, 3, 0, 42, 4, 10, mBusLight);
    // Cream lower window sill & upper body band (y = 5..6, 10..11)
    grid.fillBox(1, 5, 0, 42, 6, 10, mBusCream);
    // Solid body frame around windows (y = 7..9)
    grid.fillBox(1, 7, 0, 42, 9, 10, mBusCream);
    // Glowing warm passenger windows along both flanks
    for (let wx = 4; wx <= 36; wx += 4) {
      grid.fillBox(wx, 6, 0, wx + 2, 9, 0, mWinWarm);
      grid.fillBox(wx, 6, 10, wx + 2, 9, 10, mWinWarm);
    }
    // Front/rear boarding door dark tint on left side (z = 0 in +X forward local space)
    grid.fillBox(38, 2, 0, 40, 9, 0, mGlass);
    grid.fillBox(18, 2, 0, 20, 9, 0, mGlass);
    // Dark green accent stripe above windows + cream roof edge
    grid.fillBox(1, 10, 0, 42, 10, 10, mBusLight);
    grid.fillBox(1, 11, 0, 42, 11, 10, mBusCream);
    grid.fillBox(2, 12, 1, 41, 12, 9, mRoofGray);
    // Front face (+X): flat bus nose, big dark windshield, amber destination sign, headlights
    grid.fillBox(43, 1, 0, 43, 1, 10, mBumper);
    grid.fillBox(43, 2, 0, 43, 4, 10, mBusDark);
    grid.fillBox(43, 5, 1, 43, 9, 9, mGlass);
    grid.fillBox(43, 10, 2, 43, 10, 8, mLantern); // glowing route sign
    grid.fillBox(43, 11, 0, 43, 11, 10, mBusCream);
    grid.set(43, 2, 1, mHead);
    grid.set(43, 2, 2, mHead);
    grid.set(43, 2, 8, mHead);
    grid.set(43, 2, 9, mHead);
    // Rear face (-X): taillights, engine grille, rear window
    grid.fillBox(0, 1, 0, 0, 1, 10, mBumper);
    grid.fillBox(0, 2, 0, 0, 4, 10, mBusDark);
    grid.fillBox(0, 5, 0, 0, 6, 10, mBusLight);
    grid.fillBox(0, 7, 2, 0, 9, 8, mGlass);
    grid.fillBox(0, 10, 0, 0, 11, 10, mBusCream);
    grid.set(0, 3, 1, mTail);
    grid.set(0, 3, 2, mTail);
    grid.set(0, 3, 8, mTail);
    grid.set(0, 3, 9, mTail);
    // Rooftop AC pods!
    grid.fillBox(10, 13, 2, 16, 13, 8, mAcPod);
    grid.fillBox(26, 13, 2, 33, 13, 8, mAcPod);
    // Recessed front & rear axles
    carveWheelArches(grid, [10, 34], 10, mTire, mRim, mVoid);
  }

  const raw = meshVoxelGrid(grid, palette, {
    voxelSize: vs,
    origin: [-grid.nx * 0.5 * vs, 0, -grid.nz * 0.5 * vs],
    emitBottomAtZero: false,
    greedy: true,
  });
  vehicleRawCache.set(type, raw);
  return raw;
}

export function buildVoxelVehicleGeometry(type: VoxelVehicleType): {
  raw: RawVoxelMesh;
  geometry: THREE.BufferGeometry;
} {
  const raw = buildVoxelVehicleRaw(type);
  return { raw, geometry: vehicleRawToGeometry(raw) };
}

/** Colors for paintable vehicle instances (linear RGB). */
const SEDAN_COLORS: readonly LinearRGB[] = [
  VOXEL_PALETTE.carWhite,
  VOXEL_PALETTE.carWhite,
  VOXEL_PALETTE.carWhite,
  VOXEL_PALETTE.carSilver,
  VOXEL_PALETTE.carSilver,
  VOXEL_PALETTE.carBlack,
  VOXEL_PALETTE.carBlue,
  VOXEL_PALETTE.carRed,
  [0.24, 0.25, 0.27],
];

const TAXI_COLORS: readonly LinearRGB[] = [
  VOXEL_PALETTE.carBlack, // MK Taxi
  VOXEL_PALETTE.carTaxiYellow,
  VOXEL_PALETTE.carTaxiGreen, // Yasaka / Kyoto green taxi
];

const VAN_COLORS: readonly LinearRGB[] = [
  VOXEL_PALETTE.carWhite,
  VOXEL_PALETTE.carWhite,
  VOXEL_PALETTE.carSilver,
];

const BUS_TINT: LinearRGB = [1, 1, 1];

interface CarPath {
  pts: Float32Array;
  cum: Float32Array;
  rank: number;
  motorway: boolean;
}

const CAR_DENSITY = [0, 0, 1 / 240, 1 / 70, 1 / 45];
const CAR_SPEED = [0, 0, [6, 9], [9, 12.5], [11, 15]] as const;
const CAR_LANES = [[], [], [0.25], [0.12, 0.33], [0.1, 0.24, 0.38]];

/** Compact 24 B/car vertex shader (iPos vec3 + iDir vec2 + iColor u8x4 norm) with exact 2D yaw basis. */
export const VOXEL_VEHICLE_VS = /* glsl */ `
  attribute vec3 aColor;
  attribute vec4 aVoxel;
  attribute float aPaint;
  attribute vec3 iPos;
  attribute vec2 iDir;
  attribute vec4 iColor;
  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vColor;
  varying vec4 vVoxel;

  void main() {
    vec3 baseCol = mix(aColor, iColor.rgb, aPaint);
    // Exact right-handed yaw basis matching cars.ts: +X -> (dx, 0, dz), +Y -> (0, 1, 0), +Z -> (-dz, 0, dx)
    vec2 f = iDir;
    vec2 side = vec2(-f.y, f.x);
    vec3 localPos = iPos + vec3(
      f.x * position.x + side.x * position.z,
      position.y,
      f.y * position.x + side.y * position.z
    );
    vec3 localNrm = vec3(
      f.x * normal.x + side.x * normal.z,
      normal.y,
      f.y * normal.x + side.y * normal.z
    );
    vec4 worldPos = modelMatrix * vec4(localPos, 1.);
    vWorld = worldPos.xyz;
    vNormalL = normal;
    vNormalW = normalize(mat3(modelMatrix) * localNrm);
    vColor = baseCol;
    vVoxel = aVoxel;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

function createVoxelVehicleMaterial(
  env: Env,
  voxelLights: VoxelLightRig,
  fadeStartUniform: { value: number } | null,
): THREE.ShaderMaterial {
  const hasFade = fadeStartUniform !== null;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      ...(hasFade ? { uFadeStart: fadeStartUniform } : {}),
      uVoxelToneAmp: { value: 0.03 },
      uVoxelHueAmp: { value: 0.01 },
      uVoxelSeamStrength: { value: 0.85 },
      uVoxelSnowEnable: { value: 0 },
    },
    vertexShader: VOXEL_VEHICLE_VS,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      ${hasFade ? 'uniform float uFadeStart;' : ''}
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;
      ${hasFade ? `
      float bayer4(vec2 p) {
        vec2 q = mod(floor(p), 4.0);
        int idx = int(q.y) * 4 + int(q.x);
        float m = 0.0;
        if (idx == 1) m = 8.0; else if (idx == 2) m = 2.0; else if (idx == 3) m = 10.0;
        else if (idx == 4) m = 12.0; else if (idx == 5) m = 4.0; else if (idx == 6) m = 14.0; else if (idx == 7) m = 6.0;
        else if (idx == 8) m = 3.0; else if (idx == 9) m = 11.0; else if (idx == 10) m = 1.0; else if (idx == 11) m = 9.0;
        else if (idx == 12) m = 15.0; else if (idx == 13) m = 7.0; else if (idx == 14) m = 13.0; else if (idx == 15) m = 5.0;
        return (m + 0.5) / 16.0;
      }
      ` : ''}
      void main() {
        // Derivatives and sunShadow MUST run in uniform control flow before any discard/branch.
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        vec3 n = normalize(vNormalW);
        float sh = sunShadow(vWorld, n);
        ${hasFade ? `
        if (uFadeStart >= 0.) {
          float fade = clamp((uTime - uFadeStart) / .45, 0., 1.);
          if (fade < .999 && bayer4(gl_FragCoord.xy) > fade) discard;
        }
        ` : ''}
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
        gl_FragColor = vec4(col, 1.);
      }
    `,
  });
  mat.customProgramCacheKey = () => (hasFade ? 'voxel-vehicles-body-fade' : 'voxel-vehicles-body-steady');
  return mat;
}

/** Voxel-styled traffic signal heads (inlined to avoid extensionless imports in traffic-signal-heads.ts). */
function buildVoxelSignalHeads(
  approaches: readonly Approach[],
  width: readonly number[],
  height: (x: number, z: number) => number,
  uniforms: Env & { uScale: { value: number }; uDpr: { value: number } },
) {
  const group = new THREE.Group();
  group.name = 'voxel-traffic-signals';
  if (!approaches.length) return group;

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 vWorld, vNormal, vColor;
      void main(){
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(instanceMatrix) * normal);
        vColor = instanceColor;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorld, vNormal, vColor;
      void main(){
        gl_FragColor = vec4(applyValleyMist(applyHaze(shade(vColor, normalize(vNormal), vWorld, 1.), vec3(0.), vWorld), vWorld), 1.);
      }
    `,
  });
  material.customProgramCacheKey = () => 'voxel-signal-structures';

  const boxGeo = new THREE.BoxGeometry();
  const structures = new THREE.InstancedMesh(boxGeo, material, approaches.length * 4);
  const fixture = new THREE.Object3D();
  const colour = new THREE.Color();
  let count = 0;
  function putBox(x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw: number, tint: number) {
    fixture.position.set(x, y, z);
    fixture.scale.set(sx, sy, sz);
    fixture.rotation.y = yaw;
    fixture.updateMatrix();
    structures.setMatrixAt(count, fixture.matrix);
    structures.setColorAt(count++, colour.setHex(tint));
  }

  const positions: number[] = [];
  const directions: number[] = [];
  const phaseAspect: number[] = [];
  for (const arm of approaches) {
    const { x, z, dx, dz } = arm;
    const lx = -dz;
    const lz = dx;
    const yaw = Math.atan2(-lz, lx);
    const half = width[arm.rank] / 2;
    const curb = half + 0.7;
    const overLane = half * 0.62;
    const headX = x - dx * 3 + lx * overLane;
    const headZ = z - dz * 3 + lz * overLane;
    const poleX = x - dx * 3 + lx * curb;
    const poleZ = z - dz * 3 + lz * curb;
    const groundY = height(poleX, poleZ);
    const level = groundY + 4.8;
    putBox(poleX, groundY + 2.45, poleZ, 0.22, 4.9, 0.22, yaw, 0x656b68);
    putBox((poleX + headX) / 2, level, (poleZ + headZ) / 2, curb - overLane, 0.18, 0.18, yaw, 0x727878);
    putBox(headX, level, headZ, 1.24, 0.50, 0.34, yaw, 0x253530);
    const lineX = x + dx * arm.line + lx * half * 0.51;
    const lineZ = z + dz * arm.line + lz * half * 0.51;
    putBox(lineX, height(lineX, lineZ) + 0.19, lineZ, half * 0.92, 0.06, 0.54, yaw, 0xe0ddd1);
    for (let aspect = 0; aspect < 3; aspect++) {
      positions.push(headX + dx * 0.19 + lx * (1 - aspect) * 0.36, level, headZ + dz * 0.19 + lz * (1 - aspect) * 0.36);
      directions.push(dx, dz);
      phaseAspect.push(arm.phase, aspect);
    }
  }
  structures.count = count;
  structures.name = 'traffic-signal-posts-and-stop-lines';
  structures.computeBoundingSphere();
  releaseAttributeOnUpload(structures.instanceMatrix);
  releaseAttributeOnUpload(structures.instanceColor);

  const inst = (values: number[], size: number) => new THREE.InstancedBufferAttribute(new Float32Array(values), size);
  const geo = lightSpriteGeometry(inst(positions, 3));
  geo.setAttribute('aFacing', inst(directions, 2));
  geo.setAttribute('aPhaseAspect', inst(phaseAspect, 2));
  releaseGeometryOnUpload(geo, { skipBounds: true });
  const lensMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      ${LIGHT_SPRITE_VERTEX}
      attribute vec2 aFacing, aPhaseAspect;
      varying vec3 vColor;
      void main(){
        float t = mod(uTime + aPhaseAspect.x, ${(2 * HALF_CYCLE).toFixed(1)});
        float aspect = t < ${GREEN_SECONDS.toFixed(1)} ? 0. : (t < ${(GREEN_SECONDS + AMBER_SECONDS).toFixed(1)} ? 1. : 2.);
        vec3 wp = (modelMatrix * vec4(aLightPosition, 1.)).xyz;
        vec4 mv = viewMatrix * vec4(wp, 1.);
        float size = .37 * uScale / (uDpr * max(-mv.z, .01));
        float pixels = clamp(size * 2., 2., 24.);
        float facing = smoothstep(.03, .45, dot(vec3(aFacing.x, 0., aFacing.y), normalize(cameraPosition - wp)));
        vec3 lamp = aspect < .5 ? vec3(.025, 1., .48) : (aspect < 1.5 ? vec3(1., .53, .008) : vec3(1., .027, .009));
        float lit = abs(aspect - aPhaseAspect.y) < .5 ? 1. : 0.;
        vColor = lamp * (2.6 + 2.2 * uCity) * facing * lit * clamp(size * size, .006, 1.) * hazeTransmittance(wp);
        gl_Position = lightSprite(mv, pixels);
      }
    `,
    fragmentShader: LIGHT_SPRITE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  lensMat.customProgramCacheKey = () => 'voxel-signal-lenses';
  const lights = new THREE.Mesh(geo, lensMat);
  lights.frustumCulled = false;
  lights.name = 'traffic-signal-lenses';
  group.add(structures, lights);
  return group;
}

/**
 * Drop-in voxel generator replacement for `buildCarsSteps(env, hf, lines, quality, roadHeight?)`.
 * Renders 5 distinct Greedy-Meshed Japanese voxel vehicle archetypes via `InstancedMesh`
 * plus night light sprites and traffic signal heads.
 */
export function* buildVoxelCarsSteps(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  lines: LineFeature[],
  quality: number,
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
) {
  const r = rng(131);
  const paths: CarPath[] = [];
  const weight: number[] = [];
  let scanned = 0;
  for (const f of lines) {
    if (++scanned % 128 === 0) yield;
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 2) continue;
    for (const p of trafficSegments(f.pts)) {
      const n = p.length / 2;
      const cum = new Float32Array(n);
      for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
      if (cum[n - 1] < 80) continue;
      paths.push({ pts: p, cum, rank, motorway: (f.attr >> 4) === 3 });
      weight.push(cum[n - 1] * CAR_DENSITY[rank] * 2);
    }
  }
  const total = weight.reduce((a, b) => a + b, 0);
  yield;
  const junctions = trafficJunctions(paths);
  yield;
  const approaches = signalApproaches(
    paths,
    junctions,
    ROAD_WIDTH,
    (x, z, dx, dz) => !!roadHeight && roadHeight(x, z, dx, dz) > hf.height(x, z) + 1,
    quality >= 0.95 ? 520 : quality > 0.75 ? 420 : 260,
  );
  const controlled = new Int32Array(paths.length * 2).fill(-1);
  const queues = approaches.map((arm, index) => {
    controlled[arm.path * 2 + arm.end] = index;
    return CAR_LANES[arm.rank].map(() => [] as number[]);
  });
  const countCap = quality >= 0.95 ? 12000 : quality > 0.75 ? 7800 : 4000;
  const count = Math.round(Math.min(total, countCap) * Math.min(1, quality * 1.1));
  const cumW = new Float64Array(weight.length);
  weight.reduce((acc, w, i) => (cumW[i] = acc + w), 0);
  const pickPath = () => {
    const x = r() * total;
    let lo = 0;
    let hi = cumW.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumW[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const pathOf = new Int32Array(count);
  const segOf = new Int32Array(count);
  const dist = new Float32Array(count);
  const dir = new Int8Array(count);
  const speed = new Float32Array(count);
  const velocity = new Float32Array(count);
  const advance = new Float32Array(count);
  const remaining = new Float32Array(count);
  const laneNumber = new Uint8Array(count);
  const lane = new Float32Array(count);
  const typeOf = new Uint8Array(count); // index into VOXEL_VEHICLE_TYPES
  // Flat zero-GC SoA quadratic Bezier intersection turn state (active when turnLen[i] > 0)
  const turnP0x = new Float32Array(count);
  const turnP0z = new Float32Array(count);
  const turnP1x = new Float32Array(count);
  const turnP1z = new Float32Array(count);
  const turnP2x = new Float32Array(count);
  const turnP2z = new Float32Array(count);
  const turnDist = new Float32Array(count);
  const turnLen = new Float32Array(count);
  const turnEvalScratch = { x: 0, z: 0, ux: 0, uz: -1 };
  const turnBezScratch = { p0x: 0, p0z: 0, p1x: 0, p1z: 0, p2x: 0, p2z: 0, lengthM: 1, turnSign: 0 as -1 | 0 | 1 };
  // Pre-packed normalized RGBA8 colors (4 B/car) copied as a single Uint32 per active car
  const colorU8 = new Uint8Array(count * 4);
  const colorU32 = new Uint32Array(colorU8.buffer);
  const typeCap = new Int32Array(VOXEL_VEHICLE_TYPES.length);

  const place = (i: number, anywhere: boolean) => {
    const k = pickPath();
    const path = paths[k];
    const len = path.cum[path.cum.length - 1];
    pathOf[i] = k;
    dir[i] = r() < 0.5 ? 1 : -1;
    dist[i] = anywhere ? r() * len : dir[i] > 0 ? 0 : len;
    segOf[i] = 0;
    while (segOf[i] < path.cum.length - 2 && path.cum[segOf[i] + 1] < dist[i]) segOf[i]++;
    const [lo, hi] = CAR_SPEED[path.rank] as readonly [number, number];
    speed[i] = lo + r() * (hi - lo);
    velocity[i] = speed[i];
    const lanes = CAR_LANES[path.rank];
    laneNumber[i] = Math.floor(r() * lanes.length);
    lane[i] = lanes[laneNumber[i]] * ROAD_WIDTH[path.rank];
    turnLen[i] = 0;
    turnDist[i] = 0;
  };

  for (let i = 0; i < count; i++) {
    if (i && i % 256 === 0) yield;
    place(i, true);
    const u = r();
    const rank = paths[pathOf[i]].rank;
    // Assign vehicle archetype: buses prefer wider roads
    let ti = 0; // sedan
    if (u < 0.46) ti = 0;
    else if (u < 0.68) ti = 1; // kei
    else if (u < 0.80) ti = 2; // taxi
    else if (u < 0.86 && rank >= 3) ti = 3; // bus
    else ti = 4; // van
    typeOf[i] = ti;
    typeCap[ti]++;
    let rgb: LinearRGB;
    if (ti === 2) rgb = TAXI_COLORS[Math.floor(r() * TAXI_COLORS.length)];
    else if (ti === 3) rgb = BUS_TINT;
    else if (ti === 4) rgb = VAN_COLORS[Math.floor(r() * VAN_COLORS.length)];
    else rgb = SEDAN_COLORS[Math.floor(r() * SEDAN_COLORS.length)];
    const c4 = i * 4;
    colorU8[c4] = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255);
    colorU8[c4 + 1] = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255);
    colorU8[c4 + 2] = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255);
    colorU8[c4 + 3] = 255;
  }

  /* ---- Build 5 Greedy-Meshed InstancedMeshes with compact 24 B/car dynamic attributes ---- */
  yield;
  const fadeStartUniform = { value: -10 };
  const steadyBodyMat = createVoxelVehicleMaterial(env, voxelLights, null);
  const fadeBodyMat = createVoxelVehicleMaterial(env, voxelLights, fadeStartUniform);
  let usingSteadyMat = true;

  type VehicleBatch = {
    geo: THREE.InstancedBufferGeometry;
    mesh: THREE.InstancedMesh;
    iPos: THREE.InstancedBufferAttribute;
    iDir: THREE.InstancedBufferAttribute;
    iColor: THREE.InstancedBufferAttribute;
    posArr: Float32Array;
    dirArr: Float32Array;
    colU32: Uint32Array;
  };
  const batches: VehicleBatch[] = [];
  const typeMeshes: THREE.InstancedMesh[] = [];
  const halfLampOffset = [2.25, 1.80, 2.25, 4.90, 1.80];

  for (let ti = 0; ti < VOXEL_VEHICLE_TYPES.length; ti++) {
    const baseGeo = buildVoxelVehicleGeometry(VOXEL_VEHICLE_TYPES[ti]).geometry;
    yield;
    const instGeo = new THREE.InstancedBufferGeometry();
    instGeo.setIndex(baseGeo.getIndex());
    for (const name of ['position', 'normal', 'aColor', 'aVoxel', 'aPaint']) {
      const attr = baseGeo.getAttribute(name);
      if (attr) instGeo.setAttribute(name, attr);
    }
    instGeo.boundingBox = baseGeo.boundingBox;
    instGeo.boundingSphere = baseGeo.boundingSphere;

    const cap = Math.max(1, typeCap[ti]);
    const posArr = new Float32Array(cap * 3);
    const dirArr = new Float32Array(cap * 2);
    const colArr = new Uint8Array(cap * 4);
    const iPos = new THREE.InstancedBufferAttribute(posArr, 3).setUsage(THREE.DynamicDrawUsage);
    const iDir = new THREE.InstancedBufferAttribute(dirArr, 2).setUsage(THREE.DynamicDrawUsage);
    const iColor = new THREE.InstancedBufferAttribute(colArr, 4, true).setUsage(THREE.DynamicDrawUsage);
    instGeo.setAttribute('iPos', iPos);
    instGeo.setAttribute('iDir', iDir);
    instGeo.setAttribute('iColor', iColor);
    instGeo.instanceCount = 0;
    // Static vehicle mesh attributes release on upload; DynamicDrawUsage instance attributes stay intact.
    releaseGeometryOnUpload(instGeo);

    // Tiny 1-slot InstancedMesh (instanceMatrix unused in VS & never uploaded after init; zero instanceColor)
    const mesh = new THREE.InstancedMesh(instGeo, steadyBodyMat, 1);
    mesh.name = `voxel-cars-${VOXEL_VEHICLE_TYPES[ti]}`;
    mesh.frustumCulled = false;
    mesh.count = 0;
    typeMeshes.push(mesh);
    batches.push({
      geo: instGeo,
      mesh,
      iPos,
      iDir,
      iColor,
      posArr,
      dirArr,
      colU32: new Uint32Array(colArr.buffer),
    });
  }
  yield;

  /* ---- Night light sprites (stays visible as moving ribbons from hills) ---- */
  const lpos = new THREE.InstancedBufferAttribute(new Float32Array(count * 2 * 3), 3);
  const ldir = new THREE.InstancedBufferAttribute(new Float32Array(count * 2 * 2), 2);
  const lgeo = lightSpriteGeometry(lpos);
  lpos.setUsage(THREE.DynamicDrawUsage);
  ldir.setUsage(THREE.DynamicDrawUsage);
  const head = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) head[i * 2] = 1;
  lgeo.setAttribute('aDir', ldir);
  lgeo.setAttribute('aHead', new THREE.InstancedBufferAttribute(head, 1));
  // Releases static aHead on upload while preserving DynamicDrawUsage lpos/ldir.
  releaseGeometryOnUpload(lgeo, { skipBounds: true });
  const lightMat = new THREE.ShaderMaterial({
    uniforms: { ...env, uScale: { value: 1 }, uDpr: { value: 1 }, uFadeStart: fadeStartUniform },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      ${LIGHT_SPRITE_VERTEX}
      uniform float uFadeStart;
      attribute vec2 aDir;
      attribute float aHead;
      varying vec3 vColor;
      void main(){
        vec3 wp = (modelMatrix * vec4(aLightPosition, 1.)).xyz;
        vec3 toCam = normalize(cameraPosition - wp);
        float facing = dot(vec3(aDir.x, 0., aDir.y), toCam);
        float seen = aHead > .5 ? smoothstep(-.1, .3, facing) : 1. - smoothstep(-.3, .1, facing);
        vec3 c = aHead > .5 ? vec3(1., .9, .72) * 2.4 : vec3(1., .07, .03) * 1.7;
        vec4 mv = viewMatrix * vec4(wp, 1.);
        float dist = max(-mv.z, .01);
        float s = uScale / uDpr * 1.5 / dist;
        float core = clamp(s, 1., 3.5);
        float px = max(4., core * 2.);
        float near = 1. - smoothstep(2., 3.5, s) * .6;
        float fade = clamp(s, .05, 1.);
        float far = min(1., pow(fade, 1.5) * 7.);
        float enterFade = uFadeStart < 0. ? 1. : clamp((uTime - uFadeStart) / .45, 0., 1.);
        vColor = c * seen * uCity * near * far * enterFade * mix(hazeTransmittance(wp), 1., .4) * (core * core / (px * px));
        gl_Position = lightSprite(mv, px);
      }
    `,
    fragmentShader: LIGHT_SPRITE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  lightMat.customProgramCacheKey = () => 'voxel-car-light-sprites';
  const points = new THREE.Mesh(lgeo, lightMat);
  points.frustumCulled = false;

  /* ---- Driving simulation & instanced upload ---- */
  const lp = lpos.array as Float32Array;
  const ld = ldir.array as Float32Array;
  const deckPath = new Int32Array(count).fill(-1);
  const deckDistance = new Float32Array(count);
  const deckHeight = new Float32Array(count).fill(-Infinity);
  const groundPath = new Int32Array(count).fill(-1);
  const groundDistance = new Float32Array(count);
  const groundHeight = new Float32Array(count);
  const drawnByType = new Int32Array(VOXEL_VEHICLE_TYPES.length);
  const carBounds = new THREE.Sphere(new THREE.Vector3(), 5.5);

  let activeCount = count;
  let initialized = false;
  let lastLampsLit = false;
  let lastHadFrustum = false;
  let lastHadPlanes = false;
  let lastHorizontal: ((x: number, z: number, margin: number) => boolean) | undefined = undefined;
  const lastPlanes = new Float64Array(24);

  function planMovement(dt: number) {
    for (let i = 0; i < activeCount; i++) {
      advance[i] = Math.min(speed[i], velocity[i] + 2.6 * dt) * dt;
      if (turnLen[i] > 0) continue;
      const end = dir[i] > 0 ? 1 : 0;
      const signal = controlled[pathOf[i] * 2 + end];
      if (signal < 0) continue;
      const cum = paths[pathOf[i]].cum;
      remaining[i] = end ? cum[cum.length - 1] - dist[i] : dist[i];
      queues[signal][laneNumber[i]].push(i);
    }
    for (let j = 0; j < approaches.length; j++) {
      const arm = approaches[j];
      const aspect = signalAspect(env.uTime.value, arm.phase);
      const stop = arm.line + 2.4;
      for (const queue of queues[j]) {
        if (!queue.length) continue;
        queue.sort((a, b) => remaining[a] - remaining[b]);
        let leader = -Infinity;
        for (const i of queue) {
          const before = remaining[i];
          const move =
            aspect !== 0 && before >= stop - 0.03
              ? Math.min(advance[i], Math.sqrt(7 * Math.max(0, before - stop)) * dt)
              : advance[i];
          leader = remainingAfterSignal(before, move, stop, aspect, leader);
          advance[i] = before - leader;
        }
        queue.length = 0;
      }
    }
  }

  function planesMatch(frustum: THREE.Frustum) {
    const planes = (frustum as { planes?: THREE.Plane[] }).planes;
    if (!planes || planes.length !== 6) return false;
    for (let p = 0; p < 6; p++) {
      const pl = planes[p];
      const o = p * 4;
      if (
        pl.normal.x !== lastPlanes[o] ||
        pl.normal.y !== lastPlanes[o + 1] ||
        pl.normal.z !== lastPlanes[o + 2] ||
        pl.constant !== lastPlanes[o + 3]
      ) {
        return false;
      }
    }
    return true;
  }

  function recordCulling(frustum?: THREE.Frustum, inHorizontalView?: (x: number, z: number, margin: number) => boolean) {
    lastHadFrustum = !!frustum;
    lastHorizontal = inHorizontalView;
    const planes = (frustum as { planes?: THREE.Plane[] } | undefined)?.planes;
    if (planes && planes.length === 6) {
      lastHadPlanes = true;
      for (let p = 0; p < 6; p++) {
        const pl = planes[p];
        const o = p * 4;
        lastPlanes[o] = pl.normal.x;
        lastPlanes[o + 1] = pl.normal.y;
        lastPlanes[o + 2] = pl.normal.z;
        lastPlanes[o + 3] = pl.constant;
      }
    } else {
      lastHadPlanes = false;
    }
  }

  function cullingUnchanged(frustum?: THREE.Frustum, inHorizontalView?: (x: number, z: number, margin: number) => boolean) {
    if (!frustum && !inHorizontalView) return !lastHadFrustum && !lastHorizontal;
    const planes = (frustum as { planes?: THREE.Plane[] } | undefined)?.planes;
    if (planes && planes.length === 6) {
      return lastHadPlanes && inHorizontalView === lastHorizontal && planesMatch(frustum!);
    }
    return false;
  }

  function uploadAttr(attribute: THREE.BufferAttribute | THREE.InstancedBufferAttribute, instances: number) {
    attribute.clearUpdateRanges();
    if (instances) {
      attribute.addUpdateRange(0, instances * attribute.itemSize);
      attribute.needsUpdate = true;
    }
  }

  function update(
    dt: number,
    frustum?: THREE.Frustum,
    inHorizontalView?: (x: number, z: number, margin: number) => boolean,
    audioAnchor?: { x: number; y: number; z: number } | null,
    audioProbe?: TrafficAudioProbe | null,
  ) {
    // Once the 0.45 s spawn fade finishes, switch all 5 vehicle batches to pure Early-Z steadyBodyMat (ZERO discard).
    if (!usingSteadyMat && (fadeStartUniform.value < 0 || env.uTime.value - fadeStartUniform.value >= 0.46)) {
      usingSteadyMat = true;
      for (let ti = 0; ti < typeMeshes.length; ti++) typeMeshes[ti].material = steadyBodyMat;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const probeActive =
      !!audioAnchor &&
      !!audioProbe &&
      Number.isFinite(audioAnchor.x) &&
      Number.isFinite(audioAnchor.y) &&
      Number.isFinite(audioAnchor.z);
    const anchorX = probeActive ? audioAnchor.x : 0;
    const anchorY = probeActive ? audioAnchor.y : 0;
    const anchorZ = probeActive ? audioAnchor.z : 0;
    let flowSum = 0;
    let bestD2 =
      probeActive && audioProbe.hasNearest && Number.isFinite(audioProbe.nearestDistSq)
        ? audioProbe.nearestDistSq
        : Infinity;
    let foundCloser = false;
    let bestX = 0;
    let bestY = 0;
    let bestZ = 0;
    let bestVx = 0;
    let bestVz = 0;
    let bestSpeed = 0;
    let bestIsBus = false;

    const lampsLit = env.uCity.value > 0;
    const sameCulling = initialized && safeDt === 0 && cullingUnchanged(frustum, inHorizontalView);
    if (sameCulling) {
      if (lampsLit === lastLampsLit && !probeActive) return;
      if (!lampsLit) {
        lgeo.instanceCount = 0;
        points.visible = false;
        lastLampsLit = false;
        if (!probeActive) return;
      }
    }
    const lightsOnly = sameCulling && lampsLit && !lastLampsLit;
    const audioOnly = sameCulling && !lightsOnly;
    if (!sameCulling) {
      planMovement(safeDt);
      drawnByType.fill(0);
    }

    let drawnLamps = 0;
    for (let i = 0; i < activeCount; i++) {
      let path = paths[pathOf[i]];
      let n = path.cum.length;
      if (!sameCulling) {
        if (turnLen[i] > 0) {
          // Smooth cornering speed without compounding velocity attenuation (fixes C1 exponential stall)
          const cornerSpeed = Math.max(3.5, speed[i] * 0.68);
          const nextVel =
            velocity[i] > cornerSpeed
              ? Math.max(cornerSpeed, velocity[i] - 5.5 * safeDt)
              : Math.min(cornerSpeed, velocity[i] + 2.6 * safeDt);
          const turnStep = nextVel * safeDt;
          turnDist[i] += turnStep;
          velocity[i] = nextVel;
          if (turnDist[i] >= turnLen[i]) {
            const overflow = turnDist[i] - turnLen[i];
            turnLen[i] = 0;
            turnDist[i] = 0;
            dist[i] = Math.max(0, Math.min(path.cum[n - 1], dist[i] + dir[i] * overflow));
          }
        } else {
          const pathTotal = path.cum[n - 1];
          const end = dir[i] > 0 ? 1 : 0;
          const prevRem = end ? pathTotal - dist[i] : dist[i];
          dist[i] += dir[i] * advance[i];
          if (safeDt > 0) velocity[i] = advance[i] / safeDt;
          const curRem = end ? pathTotal - dist[i] : dist[i];
          const inLead = Math.min(pathTotal * 0.34, Math.max(lane[i] + 3.5, 11.5));

          // Enter turning Bezier BEFORE the junction center when crossing `inLead` so Japanese left-hand
          // left turns have strictly positive tangent rays (s > 0, u > 0) and stay inside the curb (C2).
          let startedTurn = false;
          if (prevRem > inLead && curRem <= inLead && curRem >= 0 && junctions[pathOf[i]][end].length > 0) {
            let sCur = segOf[i];
            const clampedD = Math.max(0, Math.min(pathTotal, dist[i]));
            while (sCur < n - 2 && path.cum[sCur + 1] < clampedD) sCur++;
            while (sCur > 0 && path.cum[sCur] > clampedD) sCur--;
            const p = path.pts;
            const ax = p[sCur * 2], az = p[sCur * 2 + 1];
            const bx = p[sCur * 2 + 2], bz = p[sCur * 2 + 3];
            const segLen = path.cum[sCur + 1] - path.cum[sCur] || 1;
            const t = (clampedD - path.cum[sCur]) / segLen;
            const inDx = ((bx - ax) / segLen) * dir[i];
            const inDz = ((bz - az) / segLen) * dir[i];
            const inCx = ax + (bx - ax) * t;
            const inCz = az + (bz - az) * t;
            const inFrac = trafficLaneFraction(inCx, inCz, inDz * lane[i], -inDx * lane[i]);
            const inX = inCx + inDz * lane[i] * inFrac;
            const inZ = inCz - inDx * lane[i] * inFrac;

            const next = chooseConnection(junctions[pathOf[i]][end], inDx, inDz, r());
            if (next) {
              const nextPath = paths[next.path];
              const nextN = nextPath.cum.length;
              const nextDir = next.end ? -1 : 1;
              const lanes = CAR_LANES[nextPath.rank];
              const width = ROAD_WIDTH[nextPath.rank];
              let best = 0;
              for (let l = 1; l < lanes.length; l++) {
                if (Math.abs(lanes[l] * width - lane[i]) < Math.abs(lanes[best] * width - lane[i])) best = l;
              }
              const nextLane = lanes[best] * width;
              const nextLen = nextPath.cum[nextN - 1];
              const outLead = Math.min(nextLen * 0.34, Math.max(nextLane + 3.5, 11.5));
              const outDist = next.end ? Math.max(0, nextLen - outLead) : Math.min(nextLen, outLead);
              let outSeg = next.end ? nextN - 2 : 0;
              while (outSeg < nextN - 2 && nextPath.cum[outSeg + 1] < outDist) outSeg++;
              while (outSeg > 0 && nextPath.cum[outSeg] > outDist) outSeg--;
              const op = nextPath.pts;
              const oAx = op[outSeg * 2], oAz = op[outSeg * 2 + 1];
              const oBx = op[outSeg * 2 + 2], oBz = op[outSeg * 2 + 3];
              const oSegLen = nextPath.cum[outSeg + 1] - nextPath.cum[outSeg] || 1;
              const oT = (outDist - nextPath.cum[outSeg]) / oSegLen;
              const outDx = ((oBx - oAx) / oSegLen) * nextDir;
              const outDz = ((oBz - oAz) / oSegLen) * nextDir;
              const outCx = oAx + (oBx - oAx) * oT;
              const outCz = oAz + (oBz - oAz) * oT;
              const outFrac = trafficLaneFraction(outCx, outCz, outDz * nextLane, -outDx * nextLane);
              const outX = outCx + outDz * nextLane * outFrac;
              const outZ = outCz - outDx * nextLane * outFrac;

              const turnDot = inDx * outDx + inDz * outDz;
              if (turnDot < 0.94 && outLead >= 2.5) {
                const bez = computeJunctionTurnBezier(inX, inZ, inDx, inDz, outX, outZ, outDx, outDz, turnBezScratch);
                pathOf[i] = next.path;
                path = nextPath;
                n = nextN;
                dir[i] = nextDir;
                laneNumber[i] = best;
                lane[i] = nextLane;
                turnP0x[i] = bez.p0x;
                turnP0z[i] = bez.p0z;
                turnP1x[i] = bez.p1x;
                turnP1z[i] = bez.p1z;
                turnP2x[i] = bez.p2x;
                turnP2z[i] = bez.p2z;
                turnLen[i] = bez.lengthM;
                turnDist[i] = Math.min(bez.lengthM * 0.25, Math.max(0.05, inLead - curRem));
                dist[i] = outDist;
                segOf[i] = outSeg;
                startedTurn = true;
              }
            }
          }

          if (!startedTurn && (dist[i] < 0 || dist[i] > path.cum[n - 1])) {
            const pts = path.pts;
            const a = end ? pts.length - 4 : 2;
            const b = end ? pts.length - 2 : 0;
            const dx = pts[b] - pts[a];
            const dz = pts[b + 1] - pts[a + 1];
            const len = Math.hypot(dx, dz) || 1;
            const inDx = dx / len;
            const inDz = dz / len;
            const next = chooseConnection(junctions[pathOf[i]][end], inDx, inDz, r());
            if (next) {
              const overflow = end ? dist[i] - path.cum[n - 1] : -dist[i];
              pathOf[i] = next.path;
              path = paths[next.path];
              n = path.cum.length;
              dir[i] = next.end ? -1 : 1;
              const lanes = CAR_LANES[path.rank];
              const width = ROAD_WIDTH[path.rank];
              let best = 0;
              for (let l = 1; l < lanes.length; l++) {
                if (Math.abs(lanes[l] * width - lane[i]) < Math.abs(lanes[best] * width - lane[i])) best = l;
              }
              laneNumber[i] = best;
              lane[i] = lanes[best] * width;
              const nextLen = path.cum[n - 1];
              dist[i] = next.end ? Math.max(0, nextLen - overflow) : Math.min(nextLen, overflow);
              segOf[i] = next.end ? n - 2 : 0;
            } else {
              place(i, false);
            }
            path = paths[pathOf[i]];
            n = path.cum.length;
          }
        }
        let s = segOf[i];
        while (s < n - 2 && path.cum[s + 1] < dist[i]) s++;
        while (s > 0 && path.cum[s] > dist[i]) s--;
        segOf[i] = s;
      }

      let ux: number;
      let uz: number;
      let cx: number;
      let cz: number;
      const inTurn = turnLen[i] > 0;
      if (inTurn) {
        evalQuadraticBezier(
          turnP0x[i],
          turnP0z[i],
          turnP1x[i],
          turnP1z[i],
          turnP2x[i],
          turnP2z[i],
          turnDist[i] / turnLen[i],
          turnEvalScratch,
        );
        cx = turnEvalScratch.x;
        cz = turnEvalScratch.z;
        ux = turnEvalScratch.ux;
        uz = turnEvalScratch.uz;
      } else {
        const s = segOf[i];
        const p = path.pts;
        const ax = p[s * 2];
        const az = p[s * 2 + 1];
        const bx = p[s * 2 + 2];
        const bz = p[s * 2 + 3];
        const len = path.cum[s + 1] - path.cum[s] || 1;
        const t = (dist[i] - path.cum[s]) / len;
        ux = ((bx - ax) / len) * dir[i];
        uz = ((bz - az) / len) * dir[i];
        cx = ax + (bx - ax) * t;
        cz = az + (bz - az) * t;
      }

      let posComputed = false;
      let x = 0;
      let y = 0;
      let z = 0;

      // Sample moving cars near the audio anchor BEFORE view-frustum culling so off-screen cars remain audible.
      if (
        probeActive &&
        Math.abs(cx - anchorX) < TRAFFIC_PROBE_RADIUS &&
        Math.abs(cz - anchorZ) < TRAFFIC_PROBE_RADIUS
      ) {
        const vel = velocity[i];
        if (vel > TRAFFIC_PROBE_MIN_SPEED) {
          if (inTurn) {
            x = cx;
            z = cz;
          } else {
            const fraction = trafficLaneFraction(cx, cz, uz * lane[i], -ux * lane[i]);
            x = cx + uz * lane[i] * fraction;
            z = cz - ux * lane[i] * fraction;
          }
          const sampleKey = inTurn ? -(pathOf[i] + 1) : pathOf[i];
          const sampleDist = inTurn ? turnDist[i] : dist[i];
          if (groundPath[i] !== sampleKey || Math.abs(groundDistance[i] - sampleDist) > 3) {
            groundHeight[i] = hf.height(x, z);
            groundDistance[i] = sampleDist;
            groundPath[i] = sampleKey;
          }
          const gY = groundHeight[i];
          if (roadHeight && (deckHeight[i] > gY || deckPath[i] !== sampleKey || Math.abs(deckDistance[i] - sampleDist) > 2)) {
            const elevation = roadHeight(x, z, ux, uz);
            deckHeight[i] = Number.isFinite(elevation) && elevation > gY ? elevation : -Infinity;
            deckDistance[i] = sampleDist;
            deckPath[i] = sampleKey;
          }
          y = Math.max(gY, deckHeight[i]) + 0.05;
          posComputed = true;

          const ddx = x - anchorX;
          const ddy = y - anchorY;
          const ddz = z - anchorZ;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 < TRAFFIC_PROBE_RADIUS_SQ && Number.isFinite(d2)) {
            flowSum += Math.min(1, vel / 12) * (1 - d2 * TRAFFIC_PROBE_INV_RADIUS_SQ);
            if (d2 < bestD2 && Number.isFinite(ux) && Number.isFinite(uz)) {
              bestD2 = d2;
              foundCloser = true;
              bestX = x;
              bestY = y;
              bestZ = z;
              bestVx = ux * vel;
              bestVz = uz * vel;
              bestSpeed = vel;
              bestIsBus = typeOf[i] === 3;
            }
          }
        }
      }

      if (audioOnly) continue;
      if (inHorizontalView && !inHorizontalView(cx, cz, Math.abs(lane[i]) + carBounds.radius)) continue;
      if (!posComputed) {
        if (inTurn) {
          x = cx;
          z = cz;
        } else {
          const fraction = trafficLaneFraction(cx, cz, uz * lane[i], -ux * lane[i]);
          x = cx + uz * lane[i] * fraction;
          z = cz - ux * lane[i] * fraction;
        }
        const sampleKey = inTurn ? -(pathOf[i] + 1) : pathOf[i];
        const sampleDist = inTurn ? turnDist[i] : dist[i];
        if (groundPath[i] !== sampleKey || Math.abs(groundDistance[i] - sampleDist) > 3) {
          groundHeight[i] = hf.height(x, z);
          groundDistance[i] = sampleDist;
          groundPath[i] = sampleKey;
        }
        const gY = groundHeight[i];
        if (roadHeight && (deckHeight[i] > gY || deckPath[i] !== sampleKey || Math.abs(deckDistance[i] - sampleDist) > 2)) {
          const elevation = roadHeight(x, z, ux, uz);
          deckHeight[i] = Number.isFinite(elevation) && elevation > gY ? elevation : -Infinity;
          deckDistance[i] = sampleDist;
          deckPath[i] = sampleKey;
        }
        y = Math.max(gY, deckHeight[i]) + 0.05;
      }
      carBounds.center.set(x, y + 1.1, z);
      if (frustum && !frustum.intersectsSphere(carBounds)) continue;

      const ti = typeOf[i];
      if (!lightsOnly) {
        const dst = drawnByType[ti]++;
        const batch = batches[ti];
        const p3 = dst * 3;
        batch.posArr[p3] = x;
        batch.posArr[p3 + 1] = y;
        batch.posArr[p3 + 2] = z;
        const d2 = dst * 2;
        batch.dirArr[d2] = ux;
        batch.dirArr[d2 + 1] = uz;
        batch.colU32[dst] = colorU32[i];
      }

      if (!lampsLit) continue;
      const off = halfLampOffset[ti];
      const o = drawnLamps * 6;
      lp[o] = x + ux * off;
      lp[o + 1] = y + (ti === 3 ? 0.85 : 0.72);
      lp[o + 2] = z + uz * off;
      lp[o + 3] = x - ux * off;
      lp[o + 4] = y + (ti === 3 ? 0.95 : 0.78);
      lp[o + 5] = z - uz * off;
      ld[drawnLamps * 4] = ux;
      ld[drawnLamps * 4 + 1] = uz;
      ld[drawnLamps * 4 + 2] = ux;
      ld[drawnLamps * 4 + 3] = uz;
      drawnLamps++;
    }

    if (probeActive && audioProbe) {
      const prevFlow = Number.isFinite(audioProbe.flowDensity) ? audioProbe.flowDensity : 0;
      audioProbe.flowDensity = Math.min(1, Math.max(0, prevFlow + flowSum * TRAFFIC_PROBE_FLOW_SCALE));
      if (foundCloser) {
        audioProbe.hasNearest = true;
        audioProbe.nearestDistSq = bestD2;
        audioProbe.carX = bestX;
        audioProbe.carY = bestY;
        audioProbe.carZ = bestZ;
        audioProbe.carVx = bestVx;
        audioProbe.carVz = bestVz;
        audioProbe.carSpeed = bestSpeed;
        audioProbe.carIsBus = bestIsBus;
      }
    }

    if (audioOnly) return;

    initialized = true;
    lastLampsLit = lampsLit;
    recordCulling(frustum, inHorizontalView);
    lgeo.instanceCount = lampsLit ? drawnLamps * 2 : 0;
    points.visible = lgeo.instanceCount > 0;

    if (!lightsOnly) {
      for (let ti = 0; ti < batches.length; ti++) {
        const batch = batches[ti];
        const cnt = drawnByType[ti];
        batch.mesh.count = cnt;
        batch.geo.instanceCount = cnt;
        batch.mesh.visible = cnt > 0;
        uploadAttr(batch.iPos, cnt);
        uploadAttr(batch.iDir, cnt);
        uploadAttr(batch.iColor, cnt);
      }
    }
    uploadAttr(lpos, lgeo.instanceCount);
    uploadAttr(ldir, lgeo.instanceCount);
  }
  update(0);
  yield;

  const group = new THREE.Group();
  group.name = 'voxel-traffic';
  for (const mesh of typeMeshes) group.add(mesh);
  group.add(points);
  // Hidden warmup proxies ensure prepare(group) precompiles BOTH steadyBodyMat & fadeBodyMat before live frames
  // without changing group.children InstancedMesh count or rendering extra draw calls.
  const warmupHolder = new THREE.Group();
  warmupHolder.name = 'voxel-cars-shader-warmup';
  warmupHolder.visible = false;
  const warmupSteady = new THREE.InstancedMesh(batches[0].geo, steadyBodyMat, 1);
  warmupSteady.count = 0;
  const warmupFade = new THREE.InstancedMesh(batches[0].geo, fadeBodyMat, 1);
  warmupFade.count = 0;
  warmupHolder.add(warmupSteady, warmupFade);
  group.add(warmupHolder);

  const signalHeads = buildVoxelSignalHeads(
    approaches,
    ROAD_WIDTH,
    (x, z) => hf.height(x, z),
    lightMat.uniforms as Env & { uScale: { value: number }; uDpr: { value: number } },
  );
  group.add(signalHeads);

  const setActiveFraction = (fraction: number) => {
    const clamped = Math.max(0.15, Math.min(1, Number.isFinite(fraction) ? fraction : 1));
    activeCount = count > 0 ? Math.max(Math.min(count, 200), Math.round(count * clamped)) : 0;
  };
  const setFadeStart = (t: number) => {
    fadeStartUniform.value = t;
    const shouldFade = t >= 0 && env.uTime.value - t < 0.46;
    if (shouldFade && usingSteadyMat) {
      usingSteadyMat = false;
      for (let ti = 0; ti < typeMeshes.length; ti++) typeMeshes[ti].material = fadeBodyMat;
    } else if (!shouldFade && !usingSteadyMat) {
      usingSteadyMat = true;
      for (let ti = 0; ti < typeMeshes.length; ti++) typeMeshes[ti].material = steadyBodyMat;
    }
  };
  const dispose = () => {
    for (const batch of batches) {
      batch.mesh.dispose();
      batch.geo.dispose();
    }
    warmupSteady.dispose();
    warmupFade.dispose();
    steadyBodyMat.dispose();
    fadeBodyMat.dispose();
    lgeo.dispose();
    lightMat.dispose();
    signalHeads.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        const m = obj.material;
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else m.dispose();
      }
    });
  };

  return {
    group,
    update,
    setActiveFraction,
    setFadeStart,
    dispose,
    uniforms: lightMat.uniforms as typeof lightMat.uniforms & {
      uScale: { value: number };
      uDpr: { value: number };
    },
    count,
  };
}

export function buildVoxelCars(...args: Parameters<typeof buildVoxelCarsSteps>) {
  return finishSteps(buildVoxelCarsSteps(...args));
}

/* ========================================================================
 * Voxel Railways, Viaducts, Stations & Multi-Livery Kyoto Trains
 * ====================================================================== */

function resolveTrainLivery(routeId: string): VoxelTrainLivery {
  if (routeId === 'jr-shinkansen') return 'shinkansen';
  if (routeId.startsWith('jr-')) return 'jr';
  if (routeId.startsWith('randen')) return 'randen';
  if (routeId.includes('keihan')) return 'keihan';
  return 'hankyu';
}

/**
 * Sculpt a detailed Greedy-Meshed voxel train car (`0.25 m` cubes, AO baked).
 * Local coordinate convention matching `railways.ts`:
 * `+Z` forward along track, `+Y` up (bogies resting on `y = 0`), `+X` across width.
 */
export function buildVoxelTrainCarRaw(
  livery: VoxelTrainLivery,
  role: VoxelTrainCarRole = 'middle',
): RawVoxelMesh {
  const cacheKey = `${livery}:${role}`;
  const cached = trainCarRawCache.get(cacheKey);
  if (cached) return cached;

  const vs = TRAIN_VOXEL_SIZE;
  const palette = new VoxelPalette();
  const mBogie = palette.add({ rgb: [0.025, 0.026, 0.028] });
  const mRoof = palette.add({ rgb: VOXEL_PALETTE.concreteMid });
  const mRoofDark = palette.add({ rgb: VOXEL_PALETTE.concreteDark });
  const mAcPod = palette.add({ rgb: VOXEL_PALETTE.concreteLight });
  const mWinWarm = palette.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.15 });
  const mGlassDark = palette.add({ rgb: VOXEL_PALETTE.carGlass });
  const mHead = palette.add({ rgb: VOXEL_PALETTE.headlight, emit: 3.5 });
  const mTail = palette.add({ rgb: VOXEL_PALETTE.taillight, emit: 1.8 });
  const mIvory = palette.add({ rgb: VOXEL_PALETTE.plasterAged });
  const mWhite = palette.add({ rgb: VOXEL_PALETTE.shinkansenWhite });

  // Livery body & belt stripe materials
  const mHankyu = palette.add({ rgb: VOXEL_PALETTE.hankyuMaroon });
  const mKeihan = palette.add({ rgb: VOXEL_PALETTE.keihanGreen });
  const mKeihanLime = palette.add({ rgb: VOXEL_PALETTE.keihanLime });
  const mJrSilver = palette.add({ rgb: VOXEL_PALETTE.jrSilver });
  const mJrBlue = palette.add({ rgb: VOXEL_PALETTE.jrBlue });
  const mShinkBlue = palette.add({ rgb: VOXEL_PALETTE.shinkansenBlue });
  const mRanden = palette.add({ rgb: VOXEL_PALETTE.randenPurple });
  const mGold = palette.add({ rgb: VOXEL_PALETTE.goldLeaf });

  const isRanden = livery === 'randen';
  const isShink = livery === 'shinkansen';

  // Grid dimensions in 0.25 m cubes
  // Standard car: 2.75 m wide (11) × 3.75 m tall (15) × 18 m long (72)
  // Shinkansen:   3.25 m wide (13) × 3.75 m tall (15) × 24 m long (96)
  // Randen tram:  2.50 m wide (10) × 3.50 m tall (14) × 14 m long (56)
  const nx = isShink ? 13 : isRanden ? 10 : 11;
  const ny = isRanden ? 14 : 15;
  const nz = isShink ? 96 : isRanden ? 56 : 72;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const primary =
    livery === 'hankyu' ? mHankyu :
    livery === 'keihan' ? mKeihan :
    livery === 'jr' ? mJrSilver :
    livery === 'shinkansen' ? mWhite :
    mRanden;

  const upperBody =
    livery === 'hankyu' ? mHankyu :
    livery === 'keihan' ? mWhite :
    livery === 'jr' ? mJrSilver :
    livery === 'shinkansen' ? mWhite :
    mIvory;

  const stripe =
    livery === 'hankyu' ? mIvory :
    livery === 'keihan' ? mKeihanLime :
    livery === 'jr' ? mJrBlue :
    livery === 'shinkansen' ? mShinkBlue :
    mGold;

  // For Shinkansen front/rear cars, taper the nose along +Z (front) or -Z (rear)
  const noseLen = isShink && role !== 'middle' ? 20 : 0;
  const bodyZ0 = role === 'rear' ? noseLen : 1;
  const bodyZ1 = role === 'front' ? nz - 1 - noseLen : nz - 2;

  // 1. Undercarriage bogies & wheelsets (y = 0..1)
  grid.fillBox(1, 0, bodyZ0 + 4, nx - 2, 1, bodyZ0 + 13, mBogie);
  grid.fillBox(1, 0, bodyZ1 - 13, nx - 2, 1, bodyZ1 - 4, mBogie);
  // Central equipment boxes under floor
  grid.fillBox(2, 1, Math.floor(nz * 0.35), nx - 3, 1, Math.floor(nz * 0.65), mRoofDark);

  // 2. Main carbody shell (y = 2..11)
  grid.fillBox(0, 2, bodyZ0, nx - 1, 5, bodyZ1, primary);
  grid.fillBox(0, 6, bodyZ0, nx - 1, 10, bodyZ1, upperBody);
  // Belt stripe & roofline trim
  if (livery === 'hankyu') {
    grid.fillBox(0, 11, bodyZ0, nx - 1, 11, bodyZ1, mIvory); // Iconic Hankyu ivory roof band!
    grid.fillBox(0, 12, bodyZ0, nx - 1, 12, bodyZ1, mRoof);
  } else if (livery === 'keihan') {
    grid.fillBox(0, 5, bodyZ0, nx - 1, 5, bodyZ1, mKeihanLime); // Signature Keihan lime stripe!
    grid.fillBox(0, 11, bodyZ0, nx - 1, 11, bodyZ1, mKeihan);
    grid.fillBox(0, 12, bodyZ0, nx - 1, 12, bodyZ1, mRoof);
  } else if (livery === 'jr') {
    grid.fillBox(0, 5, bodyZ0, nx - 1, 6, bodyZ1, mJrBlue); // JR West blue waist band
    grid.fillBox(0, 11, bodyZ0, nx - 1, 11, bodyZ1, mJrBlue); // Upper thin blue stripe
    grid.fillBox(1, 12, bodyZ0, nx - 2, 12, bodyZ1, mRoof);
  } else if (livery === 'shinkansen') {
    grid.fillBox(0, 4, bodyZ0, nx - 1, 4, bodyZ1, mShinkBlue); // Lower thin stripe
    grid.fillBox(0, 6, bodyZ0, nx - 1, 6, bodyZ1, mShinkBlue); // Main N700 blue stripe
    grid.fillBox(1, 11, bodyZ0, nx - 2, 12, bodyZ1, mWhite);
    grid.fillBox(2, 13, bodyZ0, nx - 3, 13, bodyZ1, mRoof);
  } else {
    // Randen purple tram with cream upper band & gold pinstripe
    grid.fillBox(0, 5, bodyZ0, nx - 1, 5, bodyZ1, mGold);
    grid.fillBox(0, 10, bodyZ0, nx - 1, 10, bodyZ1, mRanden);
    grid.fillBox(1, 11, bodyZ0, nx - 2, 11, bodyZ1, mRoofDark);
  }

  // 3. Glowing warm passenger windows along both sides (y = 7..9)
  const winStep = isShink ? 5 : 6;
  const winW = isShink ? 2 : 3;
  for (let wz = bodyZ0 + 3; wz + winW <= bodyZ1 - 2; wz += winStep) {
    grid.fillBox(0, 7, wz, 0, 9, wz + winW - 1, mWinWarm);
    grid.fillBox(nx - 1, 7, wz, nx - 1, 9, wz + winW - 1, mWinWarm);
  }

  // 4. Rooftop AC pods & pantograph hints
  const roofY = isShink ? 14 : isRanden ? 12 : 13;
  if (!isShink) {
    grid.fillBox(2, roofY, Math.floor(nz * 0.22), nx - 3, roofY, Math.floor(nz * 0.42), mAcPod);
    grid.fillBox(2, roofY, Math.floor(nz * 0.58), nx - 3, roofY, Math.floor(nz * 0.78), mAcPod);
  } else {
    grid.fillBox(3, 14, bodyZ0 + 8, nx - 4, 14, bodyZ1 - 8, mAcPod);
  }
  if (isRanden || role === 'middle') {
    const pz = Math.floor(nz * 0.5);
    grid.fillBox(2, roofY, pz - 1, nx - 3, roofY + 1, pz + 1, mRoofDark);
  }

  // 5. Stepped aerodynamic voxel nose for N700 Shinkansen!
  if (isShink && role !== 'middle') {
    const dir = role === 'front' ? 1 : -1;
    const baseZ = role === 'front' ? bodyZ1 + 1 : bodyZ0 - 1;
    for (let k = 0; k < noseLen; k++) {
      const t = k / Math.max(1, noseLen - 1); // 0 = cab base, 1 = tip
      const z = baseZ + dir * k;
      // Smooth stepped duck-bill taper in width & height
      const insetX = Math.floor(t * t * 3.8);
      const topY = Math.max(4, Math.round(11 - t * 6.5 - t * t * 1.5));
      const botY = Math.min(3, Math.round(2 + t * 1.5));
      grid.fillBox(insetX, botY, z, nx - 1 - insetX, topY, z, mWhite);
      // Sweeping blue livery stripe extending along the nose flanks
      const stripeY = Math.max(botY, Math.min(topY, Math.round(6 - t * 2)));
      if (k < noseLen - 3) {
        grid.set(insetX, stripeY, z, mShinkBlue);
        grid.set(nx - 1 - insetX, stripeY, z, mShinkBlue);
      }
      // Stepped cockpit windshield
      if (k >= 2 && k <= 6) {
        grid.fillBox(insetX + 1, topY - 1, z, nx - 2 - insetX, topY, z, mGlassDark);
      }
      // Bright headlights / red taillights embedded near nose tip
      if (k === noseLen - 2 || k === noseLen - 3) {
        const lamp = role === 'front' ? mHead : mTail;
        grid.set(insetX, Math.min(topY, botY + 1), z, lamp);
        grid.set(nx - 1 - insetX, Math.min(topY, botY + 1), z, lamp);
      }
    }
  } else {
    // Standard cab faces: front (+Z) and rear (-Z) windshields + headlights/taillights
    if (role === 'front' || isRanden) {
      grid.fillBox(1, 7, bodyZ1, nx - 2, 9, bodyZ1, mGlassDark);
      grid.set(1, 3, bodyZ1, mHead);
      grid.set(nx - 2, 3, bodyZ1, mHead);
      if (isRanden) grid.set(Math.floor(nx / 2), 10, bodyZ1, mHead); // cute single tram center lamp!
    }
    if (role === 'rear' || isRanden) {
      grid.fillBox(1, 7, bodyZ0, nx - 2, 9, bodyZ0, mGlassDark);
      grid.set(1, 3, bodyZ0, mTail);
      grid.set(nx - 2, 3, bodyZ0, mTail);
    }
    if (stripe) {
      // keep variable referenced cleanly across all branches
    }
  }

  const raw = meshVoxelGrid(grid, palette, {
    voxelSize: vs,
    origin: [-nx * 0.5 * vs, 0, -nz * 0.5 * vs],
    emitBottomAtZero: false,
    greedy: true,
  });
  trainCarRawCache.set(cacheKey, raw);
  return raw;
}

export function buildVoxelTrainCarGeometry(
  livery: VoxelTrainLivery,
  role: VoxelTrainCarRole = 'middle',
): { raw: RawVoxelMesh; geometry: THREE.BufferGeometry; baseLength: number } {
  const raw = buildVoxelTrainCarRaw(livery, role);
  const baseLength = (livery === 'shinkansen' ? 96 : livery === 'randen' ? 56 : 72) * TRAIN_VOXEL_SIZE;
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return { raw, geometry, baseLength };
}

interface RailStructAcc {
  positions: number[];
  normals: number[];
  colors: number[];
  voxels: number[];
  indices: number[];
}

function pushRailOrientedBox(
  acc: RailStructAcc,
  cx: number,
  cy: number,
  cz: number,
  ux: number,
  uz: number,
  length: number,
  height: number,
  width: number,
  color: LinearRGB,
  voxelSize = 0.5,
  emit = 0,
): void {
  const hx = length * 0.5;
  const hy = height * 0.5;
  const hz = width * 0.5;
  const tx = (lx: number, lz: number) => cx + lx * ux - lz * uz;
  const tz = (lx: number, lz: number) => cz + lx * uz + lz * ux;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const inv = 1 / voxelSize;
  const uL = length * inv;
  const vL = height * inv;
  const wL = width * inv;

  const quad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
    uvW: number,
    uvH: number,
    aoTop: number,
    aoBot: number,
  ) => {
    const base = acc.positions.length / 3;
    const pts = [p0, p1, p2, p3];
    const uvs: [number, number][] = [[0, 0], [0, uvH], [uvW, uvH], [uvW, 0]];
    const aos = [aoBot, aoTop, aoTop, aoBot];
    for (let i = 0; i < 4; i++) {
      acc.positions.push(pts[i][0], pts[i][1], pts[i][2]);
      acc.normals.push(n[0], n[1], n[2]);
      acc.colors.push(color[0], color[1], color[2]);
      acc.voxels.push(uvs[i][0], uvs[i][1], aos[i], emit);
    }
    acc.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  const b00: [number, number, number] = [tx(-hx, -hz), y0, tz(-hx, -hz)];
  const b10: [number, number, number] = [tx(hx, -hz), y0, tz(hx, -hz)];
  const b11: [number, number, number] = [tx(hx, hz), y0, tz(hx, hz)];
  const b01: [number, number, number] = [tx(-hx, hz), y0, tz(-hx, hz)];
  const t00: [number, number, number] = [tx(-hx, -hz), y1, tz(-hx, -hz)];
  const t10: [number, number, number] = [tx(hx, -hz), y1, tz(hx, -hz)];
  const t11: [number, number, number] = [tx(hx, hz), y1, tz(hx, hz)];
  const t01: [number, number, number] = [tx(-hx, hz), y1, tz(-hx, hz)];

  quad(t00, t01, t11, t10, [0, 1, 0], uL, wL, 1.0, 1.0);
  quad(b00, b10, b11, b01, [0, -1, 0], uL, wL, 0.56, 0.56);
  quad(b10, t10, t11, b11, [ux, 0, uz], wL, vL, 0.92, 0.68);
  quad(b01, t01, t00, b00, [-ux, 0, -uz], wL, vL, 0.92, 0.68);
  quad(b11, t11, t01, b01, [-uz, 0, ux], uL, vL, 0.92, 0.68);
  quad(b00, t00, t10, b10, [uz, 0, -ux], uL, vL, 0.92, 0.68);
}

type RailwayBuildYield = 'check' | 'livery';
export type VoxelRailwaysResult = {
  group: THREE.Group;
  update: (dt: number) => void;
  fleet: LiveTrainFleet;
};

function* buildVoxelRailwaysSteps(
  env: Env,
  voxelLights: VoxelLightRig,
  ground: (x: number, z: number) => number,
  routes: RailwayRoute[],
  katsuraModeled = false,
  network: LineFeature[] = [],
  trackBox?: Box,
): Generator<RailwayBuildYield, VoxelRailwaysResult> {
  const group = new THREE.Group();
  group.name = 'kyoto-railways';

  const positions: number[] = [];
  const sides: number[] = [];
  const along: number[] = [];
  const trackCounts: number[] = [];
  const gauges: number[] = [];
  const structAcc: RailStructAcc = { positions: [], normals: [], colors: [], voxels: [], indices: [] };
  const stationLights: VoxelPointLight[] = [];
  const grades = createRailGradeIndex();

  const concrete = VOXEL_PALETTE.concreteMid;
  const concreteLight = VOXEL_PALETTE.concreteLight;
  const concreteDark = VOXEL_PALETTE.concreteDark;
  const roofCol = VOXEL_PALETTE.tileBase;
  const safetyYellow: LinearRGB = [0.76, 0.56, 0.08];
  const lampCol = VOXEL_PALETTE.lampLed;

  type End = { x: number; y: number; z: number; dx: number; dz: number };
  function track(a: End, b: End, start: number, end: number, width: number, count: number, gauge: number) {
    for (const [p, side, distance] of [[a, -1, start], [a, 1, start], [b, 1, end], [a, -1, start], [b, 1, end], [b, -1, end]] as const) {
      positions.push(p.x - p.dz * side * width * 0.5, p.y, p.z + p.dx * side * width * 0.5);
      sides.push(side * width * 0.5);
      along.push(distance);
      trackCounts.push(count);
      gauges.push(gauge);
    }
  }

  const paths: ReturnType<typeof railwayPath>[] = [];
  for (let r = 0; r < routes.length; r++) {
    const route = routes[r];
    const path = railwayPath(route, ground);
    paths.push(path);
    yield 'check';

    for (let i = 0; i < route.points.length - 1; i++) {
      if (i > 0 && (i & 63) === 0) yield 'check';
      const a = path.at(path.distances[i] + 0.001);
      const b = path.at(path.distances[i + 1] - 0.001);
      if (!a.visible) continue;
      const width = a.tracks === 2 ? 5.8 : 3.3;
      const gauge = route.id.startsWith('jr-') && route.id !== 'jr-shinkansen' ? 1.067 : 1.435;
      const mx = (a.x + b.x) * 0.5;
      const mz = (a.z + b.z) * 0.5;
      const surveyed = a.state === 0 && trackBox && mx >= trackBox[0] && mz >= trackBox[1] && mx < trackBox[2] && mz < trackBox[3];
      const randenSanjoShared =
        a.state === 0 &&
        route.id === 'randen-main' &&
        mx >= -3710 &&
        mx <= -2528 &&
        mz >= -544 &&
        mz <= -506;
      if (surveyed) grades.add(a, b);
      else if (!randenSanjoShared) track(a, b, path.distances[i], path.distances[i + 1], width, a.tracks, gauge);

      if (a.state === 1) {
        const span = route.viaduct;
        const framed = span && i >= span.start && i < span.end;
        const segLen = Math.hypot(b.x - a.x, b.z - a.z);
        if (segLen < 0.05) continue;
        const deckW = framed ? span.width : width;
        const depth = framed ? 1.4 : 1.0;
        const my = Math.round(((a.y + b.y) * 0.5) * 4) / 4; // crisp stepped horizontal viaduct deck
        pushRailOrientedBox(structAcc, mx, my - 0.1 - depth * 0.5, mz, a.dx, a.dz, segLen + 0.12, depth, deckW, concrete, 0.5);
        if (framed) {
          for (const side of [-1, 1]) {
            const offset = side * (deckW * 0.5 - 0.22);
            pushRailOrientedBox(
              structAcc,
              mx - a.dz * offset,
              my + 0.28,
              mz + a.dx * offset,
              a.dx,
              a.dz,
              segLen + 0.12,
              0.78,
              0.44,
              concreteLight,
              0.5,
            );
          }
        } else if (Math.floor(path.distances[i] / 60) !== Math.floor(path.distances[i + 1] / 60)) {
          const gy = ground(a.x, a.z);
          if (a.y - gy > 1.0) {
            const ph = a.y - 0.6 - gy;
            pushRailOrientedBox(structAcc, a.x, gy + ph * 0.5, a.z, a.dx, a.dz, 1.5, ph, 1.5, concrete, 0.5);
            pushRailOrientedBox(structAcc, a.x, gy + 0.35, a.z, a.dx, a.dz, 2.2, 0.7, 2.2, concreteDark, 0.5);
          }
        }
      }
    }

    const viaduct = route.viaduct;
    if (viaduct) {
      let pierCount = 0;
      for (const [distance, first, second] of viaduct.piers) {
        if (++pierCount % 64 === 0) yield 'check';
        const p = path.at(distance);
        const top = p.y - 1.42;
        pushRailOrientedBox(structAcc, p.x, top - 0.4, p.z, p.dx, p.dz, 1.5, 0.8, viaduct.width * 0.94, concreteLight, 0.5);
        for (const offset of [first, second]) {
          if (offset === undefined) continue;
          const x = p.x - p.dz * offset;
          const z = p.z + p.dx * offset;
          const foot = ground(x, z) - 0.3;
          const ph = top - foot;
          if (ph > 0.5) {
            pushRailOrientedBox(structAcc, x, foot + ph * 0.5, z, p.dx, p.dz, 1.25, ph, 1.25, concrete, 0.5);
            pushRailOrientedBox(structAcc, x, foot + 0.35, z, p.dx, p.dz, 1.85, 0.7, 1.85, concreteDark, 0.5);
          }
        }
      }
    }

    // Voxel station platforms with yellow safety edges & glowing warm canopy lights
    for (const station of route.stations) {
      if (katsuraModeled && station.code === '40208000759') continue;
      const p = path.at(station.distance);
      if (!p.visible) continue;
      const short = route.id.startsWith('randen');
      const len = short ? 18 : 82;
      const platW = short ? 1.8 : 3.0;
      const roofW = short ? 2.2 : 3.75;
      for (const side of [-1, 1]) {
        const off = side * (p.tracks === 2 ? 4.4 : 2.7);
        const px = p.x - p.dz * off;
        const pz = p.z + p.dx * off;
        // Concrete platform slab
        pushRailOrientedBox(structAcc, px, p.y + 0.4, pz, p.dx, p.dz, len, 0.8, platW, concrete, 0.5);
        // Yellow tactile safety edge strip along track side
        const edgeOff = off - side * (platW * 0.5 - 0.18);
        pushRailOrientedBox(structAcc, p.x - p.dz * edgeOff, p.y + 0.83, p.z + p.dx * edgeOff, p.dx, p.dz, len, 0.08, 0.36, safetyYellow, 0.35);
        // Canopy roof
        pushRailOrientedBox(structAcc, px, p.y + 3.55, pz, p.dx, p.dz, len * 0.82, 0.32, roofW, roofCol, 0.5);
        // Support pillars + glowing warm canopy light fixtures
        const posts = [-len * 0.34, 0, len * 0.34];
        for (const d of posts) {
          const sx = px + p.dx * d;
          const sz = pz + p.dz * d;
          pushRailOrientedBox(structAcc, sx, p.y + 2.1, sz, p.dx, p.dz, 0.28, 2.7, 0.28, concreteDark, 0.35);
          pushRailOrientedBox(structAcc, sx, p.y + 3.28, sz, p.dx, p.dz, 1.2, 0.22, 0.45, lampCol, 0.35, 2.6);
        }
        // Register station light near center for warm nocturnal pseudo-GI bounce
        if (side === -1 && stationLights.length < 48) {
          stationLights.push({
            x: px,
            y: p.y + 3.1,
            z: pz,
            radius: 18,
            color: [2.2, 1.05, 0.42],
            r0: 1.2,
          });
        }
      }
    }
    yield 'check';
  }

  voxelLights.setSource('rail-stations', stationLights);
  yield 'check';

  // Individual running tracks & sidings
  let netFeatures = 0;
  let netSegs = 0;
  for (const { kind, attr, pts } of network) {
    if (++netFeatures % 64 === 0) yield 'check';
    if (kind !== LINE.rail || !(attr & (RAIL.siding | RAIL.individual)) || (attr & RAIL.elevated)) continue;
    let distance = 0;
    for (let i = 2; i < pts.length; i += 2) {
      if (++netSegs % 128 === 0) yield 'check';
      const ax = pts[i - 2];
      const az = pts[i - 1];
      const vx = pts[i] - ax;
      const vz = pts[i + 1] - az;
      const length = Math.hypot(vx, vz);
      if (!length) continue;
      const dx = vx / length;
      const dz = vz / length;
      const steps = Math.ceil(length / 12);
      const railHeight = (x: number, z: number) => {
        const surface = ground(x, z) + 0.24;
        return attr & RAIL.individual ? grades.at(x, z, dx, dz, surface) : surface;
      };
      let a = { x: ax, z: az, y: railHeight(ax, az), dx, dz };
      for (let j = 1; j <= steps; j++) {
        const x = ax + (vx * j) / steps;
        const z = az + (vz * j) / steps;
        const b = { x, z, y: railHeight(x, z), dx, dz };
        const smx = (a.x + b.x) * 0.5;
        const smz = (a.z + b.z) * 0.5;
        if (!(smx >= -3710 && smx <= -2528 && smz >= -544 && smz <= -506)) {
          track(a, b, distance + (length * (j - 1)) / steps, distance + (length * j) / steps, 3.3, 1, attr & RAIL.standardGauge ? 1.435 : 1.067);
        }
        a = b;
      }
      distance += length;
    }
  }
  yield 'check';

  // Track ballast / voxel ties / steel rails mesh
  const trackGeo = new THREE.BufferGeometry();
  trackGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  trackGeo.setAttribute('aSide', new THREE.Float32BufferAttribute(sides, 1));
  trackGeo.setAttribute('aAlong', new THREE.Float32BufferAttribute(along, 1));
  trackGeo.setAttribute('aTracks', new THREE.Float32BufferAttribute(trackCounts, 1));
  trackGeo.setAttribute('aGauge', new THREE.Float32BufferAttribute(gauges, 1));
  trackGeo.computeBoundingSphere();
  releaseGeometryOnUpload(trackGeo);

  const trackMat = new THREE.ShaderMaterial({
    uniforms: env,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    vertexShader: /* glsl */ `
      attribute float aSide;
      attribute float aAlong;
      attribute float aTracks;
      attribute float aGauge;
      varying float vSide;
      varying float vAlong;
      flat varying float vTracks;
      flat varying float vGauge;
      varying vec3 vWorld;
      void main(){
        vSide = aSide;
        vAlong = aAlong;
        vTracks = aTracks;
        vGauge = aGauge;
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      varying float vSide;
      varying float vAlong;
      flat varying float vTracks;
      flat varying float vGauge;
      varying vec3 vWorld;
      float stripe(float offset, float halfWidth, float pixel){
        return max(0., min(offset + pixel * .5, halfWidth) - max(offset - pixel * .5, -halfWidth)) / pixel;
      }
      void main(){
        vec3 nUp = vec3(0., 1., 0.);
        float sh = sunShadow(vWorld, nUp);
        float centre = vTracks > 1.5 ? abs(vSide) - 1.45 : vSide;
        float pixel = max(fwidth(vSide), .015);
        float g = vGauge * .5;
        float steel = stripe(centre - g, .07, pixel) + stripe(centre + g, .07, pixel);
        float phase = vAlong / .75;
        float footprint = max(fwidth(phase), .01);
        float sleepers = mix(stripe(fract(phase) - .5, .20, footprint), .36, smoothstep(.25, 1., footprint));
        float sleeperSpan = 1. - smoothstep(1.05, 1.32, abs(centre));
        // Subtle voxel ballast checker grain
        vec2 bCell = floor(vec2(vSide, vAlong) * 2.0);
        float grain = 0.90 + 0.18 * hash13(vec3(bCell, 1.7));
        vec3 ballast = vec3(${RAIL_BALLAST.join(',')}) * mix(1.08, .88, sleeperSpan) * grain;
        vec3 alb = mix(ballast, vec3(.14, .10, .065), sleepers * sleeperSpan);
        alb = mix(alb, vec3(.42, .43, .44), steel);
        gl_FragColor = vec4(applyValleyMist(applyHaze(shade(alb, nUp, vWorld, sh), vec3(0.), vWorld), vWorld), 1.);
      }
    `,
  });
  trackMat.customProgramCacheKey = () => 'voxel-rail-track';
  const trackMesh = new THREE.Mesh(trackGeo, trackMat);
  group.add(trackMesh);
  yield 'check';

  // Viaduct & station voxel structure mesh
  const structGeo = new THREE.BufferGeometry();
  structGeo.setAttribute('position', new THREE.Float32BufferAttribute(structAcc.positions, 3));
  structGeo.setAttribute('normal', new THREE.BufferAttribute(packVoxelNormals(structAcc.normals), 3, true));
  const packedStructColors = packVoxelColors(structAcc.colors);
  structGeo.setAttribute(
    'aColor',
    new THREE.BufferAttribute(packedStructColors, 3, packedStructColors instanceof Uint8Array),
  );
  structGeo.setAttribute('aVoxel', new THREE.Float32BufferAttribute(structAcc.voxels, 4));
  const structVCount = structAcc.positions.length / 3;
  structGeo.setIndex(
    structVCount <= 65535
      ? new THREE.BufferAttribute(new Uint16Array(structAcc.indices), 1)
      : new THREE.BufferAttribute(new Uint32Array(structAcc.indices), 1),
  );
  structGeo.computeBoundingBox();
  structGeo.computeBoundingSphere();
  releaseGeometryOnUpload(structGeo);

  const structMat = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.9,
    snow: true,
    cacheKey: 'voxel-rail-structures',
  });
  const structMesh = new THREE.Mesh(structGeo, structMat);
  group.add(structMesh);
  yield 'check';

  /* ---- Multi-Car Greedy-Meshed Voxel Trains ---- */
  const trainMat = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.025,
    hueAmp: 0.01,
    seamStrength: 0.85,
    snow: false,
    instanced: true,
    cacheKey: 'voxel-trains',
  });

  const services = routes.map((route, r) => trainSections(paths[r].length, route.cars * (route.carLength + 1)));
  // Precompute flat route polyline arrays and pre-allocated service progress buffers for zero-GC 30 Hz updates.
  type FlatRouteData = {
    length: number;
    distances: Float64Array;
    heights: Float64Array;
    ptsX: Float64Array;
    ptsZ: Float64Array;
    segDx: Float64Array;
    segDz: Float64Array;
    segInvSpan: Float64Array;
    states: Uint8Array;
    tracks: Uint8Array;
    cars: number;
    carStep: number;
    halfCarPad: number;
    bounds: THREE.Box3;
  };
  const flatRoutes: FlatRouteData[] = [];
  for (let r = 0; r < routes.length; r++) {
    const route = routes[r];
    const path = paths[r];
    const nPts = route.points.length;
    const nSeg = Math.max(0, nPts - 1);
    const distances = Float64Array.from(path.distances);
    const heights = Float64Array.from(path.heights);
    const ptsX = new Float64Array(nPts);
    const ptsZ = new Float64Array(nPts);
    const segDx = new Float64Array(nSeg);
    const segDz = new Float64Array(nSeg);
    const segInvSpan = new Float64Array(nSeg);
    const states = new Uint8Array(nSeg);
    const tracks = new Uint8Array(nSeg);
    const bounds = new THREE.Box3();
    const padXZ = route.carLength * 0.6 + 4;
    for (let i = 0; i < nPts; i++) {
      const px = route.points[i][0];
      const pz = route.points[i][1];
      const py = heights[i];
      ptsX[i] = px;
      ptsZ[i] = pz;
      bounds.min.set(
        Math.min(bounds.min.x, px - padXZ),
        Math.min(bounds.min.y, py - 2),
        Math.min(bounds.min.z, pz - padXZ),
      );
      bounds.max.set(
        Math.max(bounds.max.x, px + padXZ),
        Math.max(bounds.max.y, py + 8),
        Math.max(bounds.max.z, pz + padXZ),
      );
    }
    for (let i = 0; i < nSeg; i++) {
      const span = distances[i + 1] - distances[i] || 1;
      segInvSpan[i] = 1 / span;
      segDx[i] = (ptsX[i + 1] - ptsX[i]) / span;
      segDz[i] = (ptsZ[i + 1] - ptsZ[i]) / span;
      states[i] = route.states[i] ?? 0;
      tracks[i] = route.tracks[i] ?? 1;
    }
    flatRoutes.push({
      length: path.length,
      distances,
      heights,
      ptsX,
      ptsZ,
      segDx,
      segDz,
      segInvSpan,
      states,
      tracks,
      cars: route.cars,
      carStep: route.carLength + 1,
      halfCarPad: route.carLength * 0.5 + 3,
      bounds,
    });
    yield 'check';
  }

  const routeServiceOffset = new Int32Array(routes.length);
  let totalServices = 0;
  for (let r = 0; r < routes.length; r++) {
    routeServiceOffset[r] = totalServices;
    totalServices += services[r];
  }
  const svcLow = new Float64Array(totalServices);
  const svcHigh = new Float64Array(totalServices);
  const svcRange = new Float64Array(totalServices);
  const svcMargin = new Float64Array(totalServices);
  const svcSpeed = new Float64Array(totalServices);
  const svcTimeOff = new Float64Array(totalServices);
  const svcPhaseOff = new Float64Array(totalServices);
  const svcDir = new Int8Array(totalServices);
  // Reusable per-frame service progress arrays (zero heap allocations inside update())
  const progDist = new Float64Array(totalServices);
  const progVis = new Uint8Array(totalServices);

  // Pre-allocated LiveTrainFleet typed arrays (zero per-frame heap allocations)
  const fleetRouteIds: readonly string[] = routes.map((route) => route.id);
  const fleetRouteLiveries: readonly VoxelTrainLivery[] = routes.map((route) => resolveTrainLivery(route.id));
  const fleetRouteServiceCount = new Int32Array(routes.length);
  const fleetRouteLengths = new Float64Array(routes.length);
  for (let r = 0; r < routes.length; r++) {
    fleetRouteServiceCount[r] = services[r];
    fleetRouteLengths[r] = flatRoutes[r].length;
  }
  const fleetSvcRoute = new Int16Array(totalServices);
  const fleetSvcX = new Float32Array(totalServices);
  const fleetSvcY = new Float32Array(totalServices);
  const fleetSvcZ = new Float32Array(totalServices);
  const fleetSvcDx = new Float32Array(totalServices);
  const fleetSvcDz = new Float32Array(totalServices);
  const fleetSvcDist = new Float64Array(totalServices);
  const fleetSvcHalfSpan = new Float32Array(totalServices);
  const fleetSvcSpeed = new Float32Array(totalServices);
  const fleetSvcVisible = new Uint8Array(totalServices);
  const fleetSvcState = new Uint8Array(totalServices);

  for (let r = 0; r < routes.length; r++) {
    const route = routes[r];
    const pathLen = paths[r].length;
    const span = route.cars * (route.carLength + 1);
    const secCount = services[r];
    const bothWays = route.tracks.every((t) => t === 2);
    const spd = route.id.startsWith('randen') ? 7 : route.id === 'jr-shinkansen' ? 38 : 20;
    const low = span * 0.5 + 2;
    const high = Math.max(low, pathLen - span * 0.5 - 2);
    const range = high - low;
    const margin = span * 0.5 + 15;
    const base = routeServiceOffset[r];
    for (let service = 0; service < secCount; service++) {
      const idx = base + service;
      const backwards = bothWays && service % 2 === 1;
      const directionSign: 1 | -1 = backwards ? -1 : 1;
      const perDirection = bothWays ? (backwards ? Math.floor(secCount / 2) : Math.ceil(secCount / 2)) : secCount;
      const order = bothWays ? Math.floor(service / 2) : service;
      svcLow[idx] = low;
      svcHigh[idx] = high;
      svcRange[idx] = range;
      svcMargin[idx] = margin;
      svcSpeed[idx] = spd;
      svcTimeOff[idx] = r * 97;
      svcPhaseOff[idx] = perDirection > 0 ? (order * range) / perDirection : 0;
      svcDir[idx] = directionSign;
      fleetSvcRoute[idx] = r;
      fleetSvcHalfSpan[idx] = span * 0.5;
      fleetSvcSpeed[idx] = spd;
    }
  }

  const fleet: LiveTrainFleet = {
    routeCount: routes.length,
    serviceCount: totalServices,
    routeIds: fleetRouteIds,
    routeLiveries: fleetRouteLiveries,
    routeServiceStart: routeServiceOffset,
    routeServiceCount: fleetRouteServiceCount,
    routeLengths: fleetRouteLengths,
    svcRoute: fleetSvcRoute,
    svcX: fleetSvcX,
    svcY: fleetSvcY,
    svcZ: fleetSvcZ,
    svcDx: fleetSvcDx,
    svcDz: fleetSvcDz,
    svcDist: fleetSvcDist,
    svcHalfSpan: fleetSvcHalfSpan,
    svcSpeed: fleetSvcSpeed,
    svcDir,
    svcVisible: fleetSvcVisible,
    svcState: fleetSvcState,
  };

  type TrainSlot = {
    routeIndex: number;
    svcIndex: number;
    carOffset: number;
    scaleZ: number;
  };
  const slotsByKey = new Map<string, TrainSlot[]>();
  const meshMeta = new Map<string, { livery: VoxelTrainLivery; role: VoxelTrainCarRole; baseLength: number; geometry: THREE.BufferGeometry }>();

  const yieldedLiveries = new Set<VoxelTrainLivery>();
  for (let r = 0; r < routes.length; r++) {
    const route = routes[r];
    const livery = resolveTrainLivery(route.id);
    const base = routeServiceOffset[r];
    const step = route.carLength + 1;
    let builtAnyForRoute = false;
    for (let service = 0; service < services[r]; service++) {
      const svcIndex = base + service;
      for (let car = 0; car < route.cars; car++) {
        builtAnyForRoute = true;
        const role: VoxelTrainCarRole =
          livery === 'randen' || route.cars === 1 ? 'front' :
          car === 0 ? 'rear' :
          car === route.cars - 1 ? 'front' :
          'middle';
        const key = `${livery}:${role}`;
        let meta = meshMeta.get(key);
        if (!meta) {
          yield 'check';
          const built = buildVoxelTrainCarGeometry(livery, role);
          meta = { livery, role, baseLength: built.baseLength, geometry: built.geometry };
          meshMeta.set(key, meta);
          yield 'check';
        }
        let arr = slotsByKey.get(key);
        if (!arr) {
          arr = [];
          slotsByKey.set(key, arr);
        }
        arr.push({
          routeIndex: r,
          svcIndex,
          carOffset: (car - (route.cars - 1) * 0.5) * step,
          scaleZ: route.carLength / meta.baseLength,
        });
      }
    }
    if (builtAnyForRoute && !yieldedLiveries.has(livery)) {
      yieldedLiveries.add(livery);
      yield 'livery';
    } else {
      yield 'check';
    }
  }

  type TrainBatch = {
    slots: TrainSlot[];
    mesh: THREE.InstancedMesh;
    routeBounds: THREE.Box3;
    routeSphere: THREE.Sphere;
    liveBox: THREE.Box3;
    liveSphere: THREE.Sphere;
  };
  const trainBatches: TrainBatch[] = [];
  for (const [key, slots] of slotsByKey.entries()) {
    const meta = meshMeta.get(key)!;
    const mesh = new THREE.InstancedMesh(meta.geometry, trainMat, slots.length);
    mesh.name = `voxel-train-${key}`;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const routeBounds = new THREE.Box3();
    for (let i = 0; i < slots.length; i++) {
      routeBounds.union(flatRoutes[slots[i].routeIndex].bounds);
    }
    const routeSphere = routeBounds.isEmpty()
      ? new THREE.Sphere(new THREE.Vector3(), 1)
      : routeBounds.getBoundingSphere(new THREE.Sphere());
    const liveBox = routeBounds.clone();
    const liveSphere = routeSphere.clone();
    mesh.boundingBox = liveBox;
    mesh.boundingSphere = liveSphere;
    mesh.frustumCulled = true;

    group.add(mesh);
    trainBatches.push({ slots, mesh, routeBounds, routeSphere, liveBox, liveSphere });
    yield 'check';
  }

  let clock = 0;
  function update(dt: number) {
    if (Number.isFinite(dt)) clock += dt;
    // Zero-GC train progress evaluation across all (route, service) pairs
    for (let s = 0; s < totalServices; s++) {
      const range = svcRange[s];
      if (range <= 0) {
        progDist[s] = svcLow[s];
        progVis[s] = 0;
        continue;
      }
      const rawPhase = ((clock + svcTimeOff[s]) * svcSpeed[s] + svcPhaseOff[s]) % range;
      const phase = rawPhase < 0 ? rawPhase + range : rawPhase;
      const margin = svcMargin[s];
      progDist[s] = svcDir[s] === 1 ? svcLow[s] + phase : svcHigh[s] - phase;
      progVis[s] = phase > margin && phase < range - margin ? 1 : 0;
    }

    // Zero-GC live fleet center pose evaluation for audio & grade-crossing consumers
    for (let s = 0; s < totalServices; s++) {
      const r = fleetSvcRoute[s];
      const fr = flatRoutes[r];
      if (fr.segInvSpan.length === 0) {
        fleetSvcX[s] = fr.ptsX.length > 0 && Number.isFinite(fr.ptsX[0]) ? fr.ptsX[0] : 0;
        fleetSvcY[s] = fr.heights.length > 0 && Number.isFinite(fr.heights[0]) ? fr.heights[0] + 0.08 : 0;
        fleetSvcZ[s] = fr.ptsZ.length > 0 && Number.isFinite(fr.ptsZ[0]) ? fr.ptsZ[0] : 0;
        fleetSvcDx[s] = 1;
        fleetSvcDz[s] = 0;
        fleetSvcDist[s] = 0;
        fleetSvcVisible[s] = 0;
        fleetSvcState[s] = 0;
        continue;
      }
      const rawD = progDist[s];
      const d = Number.isFinite(rawD) ? (rawD < 0 ? 0 : rawD > fr.length ? fr.length : rawD) : 0;
      const dists = fr.distances;
      let lo = 0;
      let hi = dists.length - 2;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (dists[m] <= d) lo = m;
        else hi = m - 1;
      }
      const t = (d - dists[lo]) * fr.segInvSpan[lo];
      const px = fr.ptsX[lo] + (fr.ptsX[lo + 1] - fr.ptsX[lo]) * t;
      const pz = fr.ptsZ[lo] + (fr.ptsZ[lo + 1] - fr.ptsZ[lo]) * t;
      const py = fr.heights[lo] + (fr.heights[lo + 1] - fr.heights[lo]) * t;
      const pdx = fr.segDx[lo];
      const pdz = fr.segDz[lo];
      const dirSign = svcDir[s];
      const side = fr.tracks[lo] === 2 ? 1.45 * dirSign : 0;
      const wx = px - pdz * side;
      const wy = py + 0.08;
      const wz = pz + pdx * side;
      const dx = pdx * dirSign;
      const dz = pdz * dirSign;
      const validPos = Number.isFinite(wx) && Number.isFinite(wy) && Number.isFinite(wz);
      const validDir = Number.isFinite(dx) && Number.isFinite(dz);
      fleetSvcX[s] = validPos ? wx : 0;
      fleetSvcY[s] = validPos ? wy : 0;
      fleetSvcZ[s] = validPos ? wz : 0;
      fleetSvcDx[s] = validDir ? dx : 1;
      fleetSvcDz[s] = validDir ? dz : 0;
      fleetSvcDist[s] = d;
      fleetSvcVisible[s] = validPos ? progVis[s] : 0;
      fleetSvcState[s] = fr.states[lo];
    }

    for (let b = 0; b < trainBatches.length; b++) {
      const batch = trainBatches[b];
      const slots = batch.slots;
      const mArr = batch.mesh.instanceMatrix.array as Float32Array;
      let drawn = 0;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const svcIdx = slot.svcIndex;
        if (progVis[svcIdx] === 0) continue;
        const fr = flatRoutes[slot.routeIndex];
        if (fr.segInvSpan.length === 0) continue;
        const dirSign = svcDir[svcIdx];
        const rawD = progDist[svcIdx] + slot.carOffset * dirSign;
        const d = rawD < 0 ? 0 : rawD > fr.length ? fr.length : rawD;
        const dists = fr.distances;
        let lo = 0;
        let hi = dists.length - 2;
        while (lo < hi) {
          const m = (lo + hi + 1) >> 1;
          if (dists[m] <= d) lo = m;
          else hi = m - 1;
        }
        if (fr.states[lo] >= 2) continue;

        const t = (d - dists[lo]) * fr.segInvSpan[lo];
        const px = fr.ptsX[lo] + (fr.ptsX[lo + 1] - fr.ptsX[lo]) * t;
        const pz = fr.ptsZ[lo] + (fr.ptsZ[lo + 1] - fr.ptsZ[lo]) * t;
        const py = fr.heights[lo] + (fr.heights[lo + 1] - fr.heights[lo]) * t;
        const pdx = fr.segDx[lo];
        const pdz = fr.segDz[lo];
        const side = fr.tracks[lo] === 2 ? 1.45 * dirSign : 0;
        const dx = pdx * dirSign;
        const dz = pdz * dirSign;
        const sz = slot.scaleZ;
        const wx = px - pdz * side;
        const wy = py + 0.08; // bogies sit cleanly atop rail bed
        const wz = pz + pdx * side;
        const o = drawn * 16;
        // Exact right-handed basis matching railways.ts:
        // local +X -> (dz, 0, -dx), local +Y -> (0, 1, 0), local +Z -> (dx, 0, dz) * scaleZ
        mArr[o] = dz;      mArr[o + 1] = 0;  mArr[o + 2] = -dx;    mArr[o + 3] = 0;
        mArr[o + 4] = 0;   mArr[o + 5] = 1;  mArr[o + 6] = 0;      mArr[o + 7] = 0;
        mArr[o + 8] = dx * sz; mArr[o + 9] = 0; mArr[o + 10] = dz * sz; mArr[o + 11] = 0;
        mArr[o + 12] = wx;
        mArr[o + 13] = wy;
        mArr[o + 14] = wz;
        mArr[o + 15] = 1;
        drawn++;

        const pad = fr.halfCarPad;
        if (wx - pad < minX) minX = wx - pad;
        if (wx + pad > maxX) maxX = wx + pad;
        if (wy - 1 < minY) minY = wy - 1;
        if (wy + 5 > maxY) maxY = wy + 5;
        if (wz - pad < minZ) minZ = wz - pad;
        if (wz + pad > maxZ) maxZ = wz + pad;
      }

      batch.mesh.count = drawn;
      batch.mesh.visible = drawn > 0;
      batch.mesh.instanceMatrix.clearUpdateRanges();
      if (drawn > 0) {
        batch.mesh.instanceMatrix.addUpdateRange(0, drawn * 16);
        batch.mesh.instanceMatrix.needsUpdate = true;
        // Maintain tight in-place bounding sphere/box for frustum culling (zero allocations)
        batch.liveBox.min.set(minX, minY, minZ);
        batch.liveBox.max.set(maxX, maxY, maxZ);
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const hx = (maxX - minX) * 0.5;
        const hy = (maxY - minY) * 0.5;
        const hz = (maxZ - minZ) * 0.5;
        batch.liveSphere.center.set(cx, cy, cz);
        batch.liveSphere.radius = Math.hypot(hx, hy, hz);
      } else {
        batch.liveBox.copy(batch.routeBounds);
        batch.liveSphere.copy(batch.routeSphere);
      }
    }
  }

  update(0);
  return { group, update, fleet };
}

/**
 * Drop-in voxel replacement for `buildRailways(env, ground, routes, katsuraModeled?, network?, trackBox?)`.
 * Features voxelized ballast/ties/rails, chunky orthogonal viaducts & piers,
 * voxel station platforms with glowing warm canopy lights, and 5 iconic Kyoto voxel train liveries.
 */
export function buildVoxelRailways(
  env: Env,
  voxelLights: VoxelLightRig,
  ground: (x: number, z: number) => number,
  routes: RailwayRoute[],
  katsuraModeled = false,
  network: LineFeature[] = [],
  trackBox?: Box,
): VoxelRailwaysResult {
  const steps = buildVoxelRailwaysSteps(
    env,
    voxelLights,
    ground,
    routes,
    katsuraModeled,
    network,
    trackBox,
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

const DEFAULT_RAILWAY_YIELD = (): Promise<void> => yieldFrameWork(3);

/**
 * Cooperative async variant of `buildVoxelRailways(...)` that yields between each Kyoto train livery
 * and whenever a build slice reaches 3 ms, eliminating 500–600 ms Long Tasks on mobile CPUs.
 */
export async function buildVoxelRailwaysAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  ground: (x: number, z: number) => number,
  routes: RailwayRoute[],
  katsuraModeled = false,
  network: LineFeature[] = [],
  trackBox?: Box,
  options?: { yieldSlice?: () => Promise<void> },
): Promise<VoxelRailwaysResult> {
  const yieldSlice = options?.yieldSlice ?? DEFAULT_RAILWAY_YIELD;
  const steps = buildVoxelRailwaysSteps(
    env,
    voxelLights,
    ground,
    routes,
    katsuraModeled,
    network,
    trackBox,
  );
  let sliceStart = performance.now();
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      if (step.value === 'livery' || performance.now() - sliceStart >= 3) {
        await yieldSlice();
        sliceStart = performance.now();
      }
    }
  } finally {
    steps.return(undefined as unknown as VoxelRailwaysResult);
  }
}
