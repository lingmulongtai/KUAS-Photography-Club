import * as THREE from 'three';
import type { Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { CLASS, USAGE, type BoxBuilding, type PolyBuilding } from '../buildings-data.ts';
import { LINE, RAIL, type LineFeature } from '../lines-data.ts';
import { toLocal } from '../geo.ts';
import { hash1 } from '../util.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from '../geometry-memory.ts';
import { hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { DenseVoxelGrid, VoxelPalette, meshVoxelGrid, voxelMeshToGeometry } from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { createVoxelMaterial, type VoxelLightRig, type VoxelPointLight } from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel-types.ts';
import { decompressGzipBrowser } from './vxm-codec.ts';

/** Supported Kyoto street-life MagicaVoxel prop archetypes. */
export const STREET_PROP_KINDS = ['lantern', 'vending', 'stall', 'bench', 'bicycle', 'streetlamp'] as const;
export type StreetPropKind = (typeof STREET_PROP_KINDS)[number];

/** Road widths in metres matching roads.ts (GSI width rank 0..4). */
const ROAD_WIDTH = [3, 4.5, 9, 16, 24] as const;

/** Spatial tile size for instanced prop batching and distance culling (metres). */
export const STREET_PROP_TILE_SIZE = 1000;
/** Distance beyond which prop tiles hide to keep draw cost ultra-low (metres). */
export const STREET_PROP_CULL_DISTANCE = 420;
/** Minimum camera movement (metres) before re-evaluating tile culling. */
const STREET_PROP_UPDATE_THRESHOLD = 16;
/** Upper bound on placed street props across the entire basin for crisp frame times. */
const MAX_TOTAL_PROPS = 14000;

export interface StreetPropBudget {
  /** Horizontal distance (m) beyond which 1000 m prop tiles are hidden. */
  cullRadius: number;
  /** Maximum active instanced street props across all tiles. */
  maxProps: number;
}

/** Map adaptive quality tier (0..4+) to street-prop cull radius (m) and active prop cap. */
export function streetPropBudgetForTier(tier: number): StreetPropBudget {
  const t = Number.isFinite(tier) ? Math.floor(tier) : 4;
  if (t <= 0) return { cullRadius: 160, maxProps: 3000 };
  if (t === 1) return { cullRadius: 220, maxProps: 6000 };
  if (t === 2) return { cullRadius: 280, maxProps: 10000 };
  if (t === 3) return { cullRadius: 350, maxProps: 14000 };
  return { cullRadius: STREET_PROP_CULL_DISTANCE, maxProps: MAX_TOTAL_PROPS };
}

export interface VoxelStreetPropsOptions {
  /** Optional initial quality tier (`0..4+`) setting initial cullRadius and maxProps. */
  tier?: number;
  /** Optional explicit initial cull radius override (metres). */
  cullRadius?: number;
  /** Optional explicit initial active prop cap override. */
  maxProps?: number;
}

export interface StreetPropTemplate {
  kind: StreetPropKind;
  voxelSize: number;
  raw: RawVoxelMesh;
  geometry: THREE.BufferGeometry;
  /** Local-space emitter position `[x, y, z]` relative to prop ground origin, when luminous. */
  lightOffset?: readonly [number, number, number];
  /** Nocturnal pseudo-GI light descriptor (radius, linear RGB intensity, core r0). */
  lightSpec?: {
    radius: number;
    color: LinearRGB;
    r0: number;
  };
}

export interface VoxelStreetPropsResult {
  group: THREE.Group;
  lights: VoxelPointLight[];
  update(camPos: THREE.Vector3): void;
  /** Dynamically adjust cull radius & active prop cap from an adaptive quality tier (0..4+). */
  setQualityTier(tier: number): void;
  /** Dynamically override cull radius (m) and/or maximum active street props. */
  setBudget(budget: Partial<StreetPropBudget>): void;
  /** Active horizontal cull radius in metres. */
  readonly cullRadius: number;
  /** Active maximum street prop count across all tiles. */
  readonly maxProps: number;
  dispose(): void;
}

export interface PlacedProp {
  kind: StreetPropKind;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

export interface VspHeightCheck {
  x: number;
  z: number;
  y: number;
}

export interface VoxelStreetPropsVsp {
  heightCheck: VspHeightCheck[];
  props: PlacedProp[];
}

export interface VoxelStreetPropsBakeOptions extends VoxelStreetPropsOptions {
  loadBinary?: (file: string, priority?: RequestPriority) => Promise<Uint8Array>;
  yieldSlice?: () => Promise<void>;
}

const VSP_MAGIC0 = 0x56; // 'V'
const VSP_MAGIC1 = 0x53; // 'S'
const VSP_MAGIC2 = 0x50; // 'P'
const VSP_MAGIC3 = 0x31; // '1'
const VSP_VERSION = 1;
const VSP_HEADER_BYTES = 16;
const VSP_HEIGHT_CHECK_TOLERANCE = 0.35;
const ASYNC_SLICE_MS = 3;

const PROP_KIND_TO_INDEX: Record<StreetPropKind, number> = {
  lantern: 0,
  vending: 1,
  stall: 2,
  bench: 3,
  bicycle: 4,
  streetlamp: 5,
};

function align4(n: number): number {
  return (n + 3) & ~3;
}

function wrapYawRad(rad: number): number {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  else if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function shouldYieldSlice(sliceStart: number): boolean {
  const elapsed = performance.now() - sliceStart;
  return elapsed >= ASYNC_SLICE_MS || !hasFrameBudget(elapsed);
}

/**
 * Encode pre-baked Kyoto street-life prop placements and DEM height checkpoints into
 * compact uncompressed `'VSP1'` SoA binary bytes (compresses cleanly with gzip level 9).
 */
export function encodeVoxelStreetPropsVsp(payload: VoxelStreetPropsVsp): Uint8Array {
  const props = payload.props;
  const heightCheck = payload.heightCheck;
  const propCount = props.length;
  const hcCount = heightCheck.length;

  const hcOffset = VSP_HEADER_BYTES;
  const hcBytes = hcCount * 12;
  const kindsOffset = hcOffset + hcBytes;
  const xsOffset = align4(kindsOffset + propCount);
  const ysOffset = xsOffset + propCount * 4;
  const zsOffset = ysOffset + propCount * 4;
  const yawOffset = zsOffset + propCount * 4;
  const scaleOffset = yawOffset + propCount * 2;
  const totalBytes = scaleOffset + propCount * 2;

  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  u8[0] = VSP_MAGIC0;
  u8[1] = VSP_MAGIC1;
  u8[2] = VSP_MAGIC2;
  u8[3] = VSP_MAGIC3;
  dv.setUint32(4, VSP_VERSION, true);
  dv.setUint32(8, propCount, true);
  dv.setUint32(12, hcCount, true);

  let off = hcOffset;
  for (let i = 0; i < hcCount; i++) {
    const c = heightCheck[i];
    dv.setFloat32(off, c.x, true);
    dv.setFloat32(off + 4, c.z, true);
    dv.setFloat32(off + 8, c.y, true);
    off += 12;
  }

  const kinds = new Uint8Array(buf, kindsOffset, propCount);
  const xs = new Float32Array(buf, xsOffset, propCount);
  const ys = new Float32Array(buf, ysOffset, propCount);
  const zs = new Float32Array(buf, zsOffset, propCount);
  const yawI16 = new Int16Array(buf, yawOffset, propCount);
  const scaleU16 = new Uint16Array(buf, scaleOffset, propCount);

  const yawScale = 32767 / Math.PI;
  for (let i = 0; i < propCount; i++) {
    const p = props[i];
    const kindIdx = PROP_KIND_TO_INDEX[p.kind];
    if (kindIdx === undefined) {
      throw new Error(`Unsupported street prop kind: ${String(p.kind)}`);
    }
    kinds[i] = kindIdx;
    xs[i] = p.x;
    ys[i] = p.y;
    zs[i] = p.z;
    const qYaw = Math.round(wrapYawRad(p.yaw) * yawScale);
    yawI16[i] = qYaw < -32767 ? -32767 : qYaw > 32767 ? 32767 : qYaw;
    const qScale = Math.round(p.scale * 10000);
    scaleU16[i] = qScale < 0 ? 0 : qScale > 65535 ? 65535 : qScale;
  }

  return u8;
}

/** Decode uncompressed `'VSP1'` bytes synchronously. */
export function decodeVoxelStreetPropsVspRaw(rawBytes: Uint8Array): VoxelStreetPropsVsp {
  if (rawBytes.byteLength < VSP_HEADER_BYTES) {
    throw new Error(`Invalid VSP1 payload: too short (${rawBytes.byteLength} bytes)`);
  }
  if (
    rawBytes[0] !== VSP_MAGIC0 ||
    rawBytes[1] !== VSP_MAGIC1 ||
    rawBytes[2] !== VSP_MAGIC2 ||
    rawBytes[3] !== VSP_MAGIC3
  ) {
    throw new Error('Invalid VSP1 payload: bad magic header');
  }

  let view = rawBytes;
  if ((rawBytes.byteOffset & 3) !== 0) {
    const aligned = new Uint8Array(rawBytes.byteLength);
    aligned.set(rawBytes);
    view = aligned;
  }

  const buf = view.buffer;
  const baseOff = view.byteOffset;
  const dv = new DataView(buf, baseOff, view.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== VSP_VERSION) {
    throw new Error(`Unsupported VSP version: ${version}`);
  }
  const propCount = dv.getUint32(8, true);
  const hcCount = dv.getUint32(12, true);

  const hcOffset = VSP_HEADER_BYTES;
  const hcBytes = hcCount * 12;
  const kindsOffset = hcOffset + hcBytes;
  const xsOffset = align4(kindsOffset + propCount);
  const ysOffset = xsOffset + propCount * 4;
  const zsOffset = ysOffset + propCount * 4;
  const yawOffset = zsOffset + propCount * 4;
  const scaleOffset = yawOffset + propCount * 2;
  const expectedBytes = scaleOffset + propCount * 2;

  if (view.byteLength < expectedBytes) {
    throw new Error(`Invalid VSP1 payload: truncated body (${view.byteLength} < ${expectedBytes})`);
  }

  const heightCheck: VspHeightCheck[] = new Array(hcCount);
  let off = hcOffset;
  for (let i = 0; i < hcCount; i++) {
    heightCheck[i] = {
      x: dv.getFloat32(off, true),
      z: dv.getFloat32(off + 4, true),
      y: dv.getFloat32(off + 8, true),
    };
    off += 12;
  }

  const kinds = new Uint8Array(buf, baseOff + kindsOffset, propCount);
  const xs = new Float32Array(buf, baseOff + xsOffset, propCount);
  const ys = new Float32Array(buf, baseOff + ysOffset, propCount);
  const zs = new Float32Array(buf, baseOff + zsOffset, propCount);
  const yawI16 = new Int16Array(buf, baseOff + yawOffset, propCount);
  const scaleU16 = new Uint16Array(buf, baseOff + scaleOffset, propCount);

  const invYaw = Math.PI / 32767;
  const props: PlacedProp[] = new Array(propCount);
  for (let i = 0; i < propCount; i++) {
    const kind = STREET_PROP_KINDS[kinds[i]];
    if (!kind) {
      throw new Error(`Invalid VSP1 payload: unknown prop kind index ${kinds[i]}`);
    }
    props[i] = {
      kind,
      x: xs[i],
      y: ys[i],
      z: zs[i],
      yaw: yawI16[i] * invYaw,
      scale: scaleU16[i] * 0.0001,
    };
  }

  return { heightCheck, props };
}

/**
 * Decode `'VSP1'` bytes (either raw or gzip-compressed `.vsp.gz`) using the browser-safe
 * `decompressGzipBrowser` helper with zero Node-only imports.
 */
export async function decodeVoxelStreetPropsVsp(bytes: Uint8Array): Promise<VoxelStreetPropsVsp> {
  const raw = await decompressGzipBrowser(bytes);
  return decodeVoxelStreetPropsVspRaw(raw);
}

function verifyStreetPropsHeightCheck(
  heightCheck: readonly VspHeightCheck[],
  hf: Pick<Heightfield, 'height'>,
): void {
  if (!heightCheck || heightCheck.length === 0) {
    throw new Error('Pre-baked street props bundle missing heightCheck entries');
  }
  for (let i = 0; i < heightCheck.length; i++) {
    const c = heightCheck[i];
    const actual = hf.height(c.x, c.z);
    if (!Number.isFinite(actual) || Math.abs(actual - c.y) >= VSP_HEIGHT_CHECK_TOLERANCE) {
      throw new Error(
        `Heightfield mismatch at (${c.x.toFixed(1)}, ${c.z.toFixed(1)}): expected ${c.y.toFixed(2)} m, got ${actual.toFixed(2)} m`,
      );
    }
  }
}

/* ---------- 6 MagicaVoxel Kyoto street-life prop sculptors ---------- */

function buildLanternTemplate(): StreetPropTemplate {
  const voxelSize = 0.08;
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: VOXEL_PALETTE.riverStoneDark });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const tile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const ridge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const core = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 3.0 });
  const edge = pal.add({ rgb: VOXEL_PALETTE.lanternEdge, emit: 1.2 });

  // 12 x 32 x 12 grid (0.96m x 2.56m x 0.96m), facing +Z
  const grid = new DenseVoxelGrid(12, 32, 12);
  // Stone plinth base
  grid.fillBox(4, 0, 3, 7, 1, 6, stone);
  grid.fillBox(5, 2, 4, 6, 2, 5, stone);
  // Dark wooden post
  grid.fillBox(5, 3, 4, 6, 27, 5, woodDark);
  // Decorative cedar cross-brace & cantilevered lantern arm (+Z)
  grid.fillBox(5, 24, 6, 6, 25, 9, woodCedar);
  grid.fillBox(5, 22, 6, 6, 23, 7, woodDark);
  // Miniature stepped kawara rain hood over top of stand + arm
  grid.fillBox(3, 28, 2, 8, 28, 10, tile);
  grid.fillBox(4, 29, 3, 7, 29, 9, tile);
  grid.fillBox(5, 30, 3, 6, 30, 9, ridge);

  // Hanging rope & oval Japanese chochin paper lantern suspended at z = 8..9, y = 17..23
  grid.set(5, 23, 8, woodDark);
  grid.set(6, 23, 8, woodDark);
  // Top & bottom lacquer caps
  grid.fillBox(5, 22, 7, 6, 22, 9, ridge);
  grid.fillBox(5, 16, 7, 6, 16, 9, ridge);
  // Glowing paper barrel (amber core center + orange-red edge ribs)
  grid.fillBox(4, 17, 7, 7, 21, 10, edge);
  grid.fillBox(4, 18, 7, 7, 20, 10, core);
  // Corner bevel cuts so the lantern has a charming octagonal MagicaVoxel barrel profile
  for (let y = 17; y <= 21; y++) {
    grid.clear(4, y, 7);
    grid.clear(7, y, 7);
    grid.clear(4, y, 10);
    grid.clear(7, y, 10);
  }
  // Center bright band
  grid.fillBox(5, 18, 7, 6, 20, 10, core);
  grid.fillBox(4, 19, 8, 7, 19, 9, core);

  const origin: [number, number, number] = [-6 * voxelSize, 0, -5 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'lantern',
    voxelSize,
    raw,
    geometry,
    lightOffset: [0, 19.5 * voxelSize, 3.5 * voxelSize],
    lightSpec: { radius: 6.0, color: [1.82, 0.50, 0.10], r0: 0.55 },
  };
}

function buildVendingTemplate(): StreetPropTemplate {
  const voxelSize = 0.09;
  const pal = new VoxelPalette();
  const foot = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const blue = pal.add({ rgb: VOXEL_PALETTE.vendingBlue });
  const white = pal.add({ rgb: VOXEL_PALETTE.vendingWhite });
  const glow = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.4 });
  const drinkRed = pal.add({ rgb: VOXEL_PALETTE.norenRed, emit: 0.35 });
  const drinkGreen = pal.add({ rgb: VOXEL_PALETTE.busLightGreen, emit: 0.35 });
  const drinkGold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf, emit: 0.4 });
  const drinkPink = pal.add({ rgb: VOXEL_PALETTE.sakura[2], emit: 0.35 });
  const drinkBlue = pal.add({ rgb: VOXEL_PALETTE.vendingBlue, emit: 0.3 });

  // 12 x 22 x 8 grid (~1.08m wide x 1.98m tall x 0.72m deep), front faces +Z (z = 7)
  const grid = new DenseVoxelGrid(12, 22, 8);
  // Rubber feet
  grid.fillBox(1, 0, 1, 2, 0, 2, foot);
  grid.fillBox(9, 0, 1, 10, 0, 2, foot);
  grid.fillBox(1, 0, 5, 2, 0, 6, foot);
  grid.fillBox(9, 0, 5, 10, 0, 6, foot);

  // Main blue/white chassis
  grid.fillBox(0, 1, 0, 11, 21, 7, white);
  grid.fillBox(0, 1, 0, 11, 8, 7, blue);
  // Side blue accent band
  grid.fillBox(0, 9, 0, 0, 20, 6, blue);
  grid.fillBox(11, 9, 0, 11, 20, 6, blue);
  // Top blue header cap
  grid.fillBox(0, 20, 0, 11, 21, 7, blue);
  grid.fillBox(2, 20, 7, 9, 20, 7, glow);

  // Recessed glowing display showcase (1 voxel deep at z = 6 so baked AO frames the glass!)
  grid.fillBox(1, 10, 7, 10, 18, 7, 0);
  grid.fillBox(1, 10, 6, 10, 18, 6, glow);

  // 3 rows of colorful miniature voxel drinks inside showcase (z = 7 sparse dots for depth & color)
  const rowColors = [drinkRed, drinkGold, drinkGreen, drinkBlue, drinkPink];
  for (let r = 0; r < 3; r++) {
    const ry = 11 + r * 3;
    for (let x = 2; x <= 9; x += 2) {
      const c = rowColors[(x + r * 2) % rowColors.length];
      grid.set(x, ry, 6, c);
      grid.set(x, ry + 1, 6, c);
    }
  }

  // Illuminated selection button strip & coin slot
  grid.fillBox(1, 8, 7, 7, 8, 7, glow);
  grid.fillBox(8, 7, 7, 10, 8, 7, foot);
  // Recessed dark pickup chute
  grid.fillBox(1, 2, 7, 8, 4, 7, 0);
  grid.fillBox(1, 2, 6, 8, 4, 6, foot);

  const origin: [number, number, number] = [-6 * voxelSize, 0, -4 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'vending',
    voxelSize,
    raw,
    geometry,
    lightOffset: [0, 14 * voxelSize, 5.2 * voxelSize],
    lightSpec: { radius: 3.8, color: [0.82, 0.94, 1.15], r0: 0.45 },
  };
}

function buildStallTemplate(): StreetPropTemplate {
  const voxelSize = 0.12;
  const pal = new VoxelPalette();
  const woodChar = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodPale = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const tileBlue = pal.add({ rgb: VOXEL_PALETTE.tileBlue });
  const tileBase = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const tileRidge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const norenRed = pal.add({ rgb: VOXEL_PALETTE.norenRed });
  const norenIndigo = pal.add({ rgb: VOXEL_PALETTE.norenIndigo });
  const bowlWhite = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const counterGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.25 });
  const lanternCore = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 3.0 });
  const lanternEdge = pal.add({ rgb: VOXEL_PALETTE.lanternEdge, emit: 1.2 });

  // 22 x 23 x 14 grid (~2.64m wide x 2.76m tall x 1.68m deep), front counter faces +Z
  const grid = new DenseVoxelGrid(22, 23, 14);

  // Dark timber base counter & back wall
  grid.fillBox(2, 0, 2, 19, 7, 11, woodAged);
  // Hollow out interior workspace above waist height while keeping solid back wall & side walls
  grid.fillBox(3, 8, 3, 18, 17, 10, 0);
  grid.fillBox(2, 0, 2, 19, 17, 2, woodChar);
  grid.fillBox(2, 0, 2, 2, 17, 10, woodAged);
  grid.fillBox(19, 0, 2, 19, 17, 10, woodAged);

  // Warm glowing shopfront interior backdrop inside the stall
  grid.fillBox(4, 9, 3, 17, 15, 3, counterGlow);

  // Pale cedar serving counter ledge jutting slightly forward (+Z)
  grid.fillBox(1, 7, 10, 20, 7, 12, woodPale);
  // Front vertical wood slats along lower counter
  for (let x = 2; x <= 19; x += 2) {
    grid.fillBox(x, 1, 11, x, 6, 11, woodCedar);
  }
  // Tiny ramen bowls / sake cups on the counter
  grid.fillBox(6, 8, 11, 7, 8, 11, bowlWhite);
  grid.fillBox(14, 8, 11, 15, 8, 11, bowlWhite);

  // Corner timber posts supporting the roof
  grid.fillBox(2, 0, 10, 2, 17, 11, woodChar);
  grid.fillBox(19, 0, 10, 19, 17, 11, woodChar);

  // Iconic hanging Japanese noren (暖簾) curtains across front eave (alternating red & indigo with crisp gaps)
  for (let p = 0; p < 5; p++) {
    const x0 = 3 + p * 3;
    const mat = p % 2 === 0 ? norenRed : norenIndigo;
    grid.fillBox(x0, 14, 11, x0 + 1, 17, 11, mat);
  }

  // Stepped 3-course orthogonal blue-slate kawara tile roof (overhanging front & sides)
  grid.fillBox(0, 18, 0, 21, 18, 13, tileBlue);
  grid.fillBox(0, 19, 2, 21, 19, 11, tileBase);
  grid.fillBox(0, 20, 4, 21, 20, 9, tileBlue);
  grid.fillBox(0, 21, 6, 21, 21, 7, tileRidge);

  // Two glowing hanging chochin lanterns at left & right front corners of the eaves
  for (const lx of [1, 19]) {
    grid.fillBox(lx, 17, 12, lx + 1, 17, 12, tileRidge);
    grid.fillBox(lx, 14, 12, lx + 1, 16, 13, lanternEdge);
    grid.fillBox(lx, 15, 12, lx + 1, 15, 13, lanternCore);
    grid.fillBox(lx, 13, 12, lx + 1, 13, 12, tileRidge);
  }

  const origin: [number, number, number] = [-11 * voxelSize, 0, -7 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'stall',
    voxelSize,
    raw,
    geometry,
    lightOffset: [0, 13.5 * voxelSize, 6.2 * voxelSize],
    lightSpec: { radius: 5.5, color: [1.62, 0.66, 0.18], r0: 0.65 },
  };
}

function buildBenchTemplate(): StreetPropTemplate {
  const voxelSize = 0.08;
  const pal = new VoxelPalette();
  const iron = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const cedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const pale = pal.add({ rgb: VOXEL_PALETTE.woodPale });

  // 20 x 11 x 8 grid (~1.60m wide x 0.88m tall x 0.64m deep), front faces +Z
  const grid = new DenseVoxelGrid(20, 11, 8);
  // Wrought-iron side legs & armrests
  for (const lx of [2, 17]) {
    grid.fillBox(lx, 0, 1, lx, 5, 1, iron);
    grid.fillBox(lx, 0, 6, lx, 5, 6, iron);
    grid.fillBox(lx, 4, 1, lx, 4, 6, iron);
    // Armrest
    grid.fillBox(lx, 6, 2, lx, 6, 6, iron);
    // Backrest support upright
    grid.fillBox(lx, 5, 1, lx, 10, 1, iron);
  }
  // Slatted cedar seat planks (gap at z = 4 for crisp MagicaVoxel AO)
  grid.fillBox(0, 5, 2, 19, 5, 3, cedar);
  grid.fillBox(0, 5, 5, 19, 5, 6, pale);
  // Slatted cedar backrest planks
  grid.fillBox(0, 7, 2, 19, 7, 2, cedar);
  grid.fillBox(0, 9, 2, 19, 10, 2, pale);

  const origin: [number, number, number] = [-10 * voxelSize, 0, -4 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'bench',
    voxelSize,
    raw,
    geometry,
  };
}

function buildBicycleTemplate(): StreetPropTemplate {
  const voxelSize = 0.08;
  const pal = new VoxelPalette();
  const tire = pal.add({ rgb: VOXEL_PALETTE.tireBlack });
  const silver = pal.add({ rgb: VOXEL_PALETTE.carSilver });
  const frame = pal.add({ rgb: VOXEL_PALETTE.bikeRed });
  const basket = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const saddle = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const lamp = pal.add({ rgb: VOXEL_PALETTE.headlight, emit: 0.7 });

  // 22 x 14 x 7 grid (~1.76m long along X x 1.12m tall x 0.56m wide)
  const grid = new DenseVoxelGrid(22, 14, 7);
  const drawWheel = (cx: number) => {
    const cy = 3;
    const z = 3;
    // Octagonal ring of dark tire voxels (radius 3)
    const ring: readonly [number, number][] = [
      [-3, -1], [-3, 0], [-3, 1],
      [3, -1], [3, 0], [3, 1],
      [-1, -3], [0, -3], [1, -3],
      [-1, 3], [0, 3], [1, 3],
      [-2, -2], [2, -2], [-2, 2], [2, 2],
    ];
    for (const [dx, dy] of ring) grid.set(cx + dx, cy + dy, z, tire);
    // Silver hub + spokes cross
    grid.set(cx, cy, z, silver);
    grid.set(cx - 1, cy, z, silver);
    grid.set(cx + 1, cy, z, silver);
    grid.set(cx, cy - 1, z, silver);
    grid.set(cx, cy + 1, z, silver);
  };

  drawWheel(4);  // Rear wheel
  drawWheel(17); // Front wheel

  // Step-through Japanese mamachari frame in crisp bikeRed
  grid.fillLine(4, 3, 3, 10, 3, 3, 0, frame);   // chainstay
  grid.fillLine(4, 3, 3, 8, 8, 3, 0, frame);    // seatstay
  grid.fillLine(10, 3, 3, 8, 8, 3, 0, frame);   // seat tube
  grid.fillLine(10, 3, 3, 15, 9, 3, 0, frame);  // down tube
  grid.fillLine(17, 3, 3, 15, 11, 3, 0, frame); // front fork & steerer

  // Rear cargo rack & kickstand
  grid.fillBox(1, 7, 2, 6, 7, 4, silver);
  grid.fillLine(5, 0, 2, 5, 3, 3, 0, silver);

  // Saddle
  grid.fillBox(7, 9, 2, 9, 9, 4, saddle);

  // Silver handlebars
  grid.fillBox(14, 11, 1, 15, 11, 5, silver);
  grid.set(14, 11, 0, tire);
  grid.set(14, 11, 6, tire);

  // Front woven handlebar basket + tiny dynamo lamp
  grid.fillBox(16, 8, 2, 19, 10, 4, basket);
  grid.fillBox(17, 9, 3, 18, 10, 3, 0); // hollowed basket top for crisp AO!
  grid.set(19, 7, 3, lamp);

  const origin: [number, number, number] = [-11 * voxelSize, 0, -3.5 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'bicycle',
    voxelSize,
    raw,
    geometry,
  };
}

function buildStreetlampTemplate(): StreetPropTemplate {
  const voxelSize = 0.10;
  const pal = new VoxelPalette();
  const plinth = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const pole = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const wood = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const tile = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const led = pal.add({ rgb: VOXEL_PALETTE.lampLed, emit: 3.0 });

  // 9 x 44 x 9 grid (0.90m x 4.40m x 0.90m)
  const grid = new DenseVoxelGrid(9, 44, 9);
  // Stepped stone/iron base plinth
  grid.fillBox(3, 0, 3, 5, 2, 5, plinth);
  grid.fillBox(4, 3, 4, 4, 3, 4, plinth);
  // Slim Kyoto heritage pole with collar rings
  grid.fillBox(4, 4, 4, 4, 35, 4, pole);
  grid.fillBox(3, 10, 3, 5, 10, 5, wood);
  grid.fillBox(3, 34, 3, 5, 34, 5, pole);
  // Lantern head base platform
  grid.fillBox(2, 35, 2, 6, 35, 6, pole);
  // Glowing warm LED voxel core (3x4x3)
  grid.fillBox(3, 36, 3, 5, 39, 5, led);
  // Corner iron lattice posts framing the glowing glass
  for (const [cx, cz] of [[2, 2], [6, 2], [2, 6], [6, 6]] as const) {
    grid.fillBox(cx, 36, cz, cx, 39, cz, pole);
  }
  // Stepped overhanging miniature kawara cap roof + finial
  grid.fillBox(1, 40, 1, 7, 40, 7, tile);
  grid.fillBox(2, 41, 2, 6, 41, 6, tile);
  grid.fillBox(3, 42, 3, 5, 42, 5, pole);
  grid.set(4, 43, 4, pole);

  const origin: [number, number, number] = [-4.5 * voxelSize, 0, -4.5 * voxelSize];
  const raw = meshVoxelGrid(grid, pal, { voxelSize, origin, emitBottomAtZero: false, greedy: true });
  const geometry = voxelMeshToGeometry(raw);
  releaseGeometryOnUpload(geometry);
  return {
    kind: 'streetlamp',
    voxelSize,
    raw,
    geometry,
    lightOffset: [0, 38 * voxelSize, 0],
    lightSpec: { radius: 12.0, color: [1.92, 1.12, 0.42], r0: 1.20 },
  };
}

/** Build all 6 Greedy-Meshed street-life voxel prop templates with baked 4-neighbor AO. */
export function buildVoxelStreetPropTemplates(): Record<StreetPropKind, StreetPropTemplate> {
  return {
    lantern: buildLanternTemplate(),
    vending: buildVendingTemplate(),
    stall: buildStallTemplate(),
    bench: buildBenchTemplate(),
    bicycle: buildBicycleTemplate(),
    streetlamp: buildStreetlampTemplate(),
  };
}

/* ---------- Kyoto district priority weights & spatial collision guards ---------- */

interface DistrictZone {
  name: string;
  x: number;
  z: number;
  radius: number;
  /** Style profile biases authentic prop mixes per Kyoto neighborhood. */
  style: 'historic' | 'downtown' | 'riverside' | 'station';
}

const KYOTO_DISTRICTS: readonly DistrictZone[] = [
  { name: 'kawaramachi', ...toLocal(35.0038, 135.7688), radius: 520, style: 'downtown' },
  { name: 'shijo', ...toLocal(35.0036, 135.7595), radius: 560, style: 'downtown' },
  { name: 'gion', ...toLocal(35.0036, 135.7752), radius: 480, style: 'historic' },
  { name: 'pontocho', ...toLocal(35.0062, 135.7710), radius: 340, style: 'historic' },
  { name: 'sanjo', ...toLocal(35.0090, 135.7705), radius: 440, style: 'downtown' },
  { name: 'kyoto-station', ...toLocal(34.9858, 135.7588), radius: 580, style: 'station' },
  { name: 'kiyomizu-zaka', ...toLocal(34.9968, 135.7812), radius: 460, style: 'historic' },
  { name: 'kamo-south', ...toLocal(34.9990, 135.7702), radius: 450, style: 'riverside' },
  { name: 'kamo-north', ...toLocal(35.0160, 135.7715), radius: 520, style: 'riverside' },
];

function districtAt(x: number, z: number): { weight: number; style: DistrictZone['style'] | 'general' } {
  let bestWeight = 0;
  let bestStyle: DistrictZone['style'] | 'general' = 'general';
  for (let i = 0; i < KYOTO_DISTRICTS.length; i++) {
    const d = KYOTO_DISTRICTS[i];
    const dist = Math.hypot(x - d.x, z - d.z);
    if (dist >= d.radius) continue;
    const w = 1 - dist / d.radius;
    if (w > bestWeight) {
      bestWeight = w;
      bestStyle = d.style;
    }
  }
  return { weight: bestWeight, style: bestStyle };
}

interface SegItem {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  half: number;
}

interface WaterPoly {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  pts: Float32Array;
  isHole: boolean;
}

interface BoxFootprint {
  x: number;
  z: number;
  hw: number;
  hd: number;
  c: number;
  s: number;
}

function pointSegDistSq(px: number, pz: number, s: SegItem): number {
  const dx = s.bx - s.ax;
  const dz = s.bz - s.az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) return (px - s.ax) * (px - s.ax) + (pz - s.az) * (pz - s.az);
  const t = Math.max(0, Math.min(1, ((px - s.ax) * dx + (pz - s.az) * dz) / lenSq));
  const qx = s.ax + t * dx;
  const qz = s.az + t * dz;
  return (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
}

function pointInRing(x: number, z: number, pts: Float32Array): boolean {
  const m = pts.length >> 1;
  let inside = false;
  for (let i = 0, j = m - 1; i < m; j = i++) {
    const xi = pts[i * 2], zi = pts[i * 2 + 1];
    const xj = pts[j * 2], zj = pts[j * 2 + 1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

const cellKey = (gx: number, gz: number): number => ((gx + 32768) << 16) ^ (gz + 32768);

class SpatialGuard {
  private readonly segCell = 28;
  private readonly bldCell = 32;
  private readonly propCell = 8;
  private readonly segGrid = new Map<number, SegItem[]>();
  private readonly bldGrid = new Map<number, BoxFootprint[]>();
  private readonly waterPolys: WaterPoly[] = [];
  private readonly placedGrid = new Map<number, number[]>();

  constructor(lines: readonly LineFeature[], boxes: readonly BoxBuilding[], skipInit = false) {
    if (skipInit) return;
    for (let i = 0; i < lines.length; i++) this.indexLine(lines[i]);
    for (let i = 0; i < boxes.length; i++) this.indexBox(boxes[i]);
  }

  static async createAsync(
    lines: readonly LineFeature[],
    boxes: readonly BoxBuilding[],
    yieldSlice: () => Promise<void>,
  ): Promise<{ guard: SpatialGuard; yielded: boolean }> {
    const guard = new SpatialGuard(lines, boxes, true);
    let sliceStart = performance.now();
    let yielded = false;

    for (let i = 0; i < lines.length; i++) {
      guard.indexLine(lines[i]);
      if ((i & 63) === 63 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }

    for (let i = 0; i < boxes.length; i++) {
      guard.indexBox(boxes[i]);
      if ((i & 255) === 255 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }

    return { guard, yielded };
  }

  private indexLine(f: LineFeature): void {
    const p = f.pts;
    if (f.kind === LINE.road || f.kind === LINE.rail) {
      let half: number;
      if (f.kind === LINE.road) {
        const rank = f.attr & 15;
        if (rank >= ROAD_WIDTH.length) return;
        half = rank === 0 ? 1.15 : ROAD_WIDTH[rank] * 0.5;
      } else {
        if (f.attr & RAIL.elevated) return;
        half = f.attr & (RAIL.siding | RAIL.individual) ? 1.8 : f.attr & RAIL.multiple ? 5.2 : 3.0;
      }
      for (let k = 0; k < p.length - 2; k += 2) {
        const ax = p[k], az = p[k + 1], bx = p[k + 2], bz = p[k + 3];
        if (ax === bx && az === bz) continue;
        const item: SegItem = { ax, az, bx, bz, half };
        const pad = half + 2;
        const x0 = Math.floor((Math.min(ax, bx) - pad) / this.segCell);
        const x1 = Math.floor((Math.max(ax, bx) + pad) / this.segCell);
        const z0 = Math.floor((Math.min(az, bz) - pad) / this.segCell);
        const z1 = Math.floor((Math.max(az, bz) + pad) / this.segCell);
        for (let gz = z0; gz <= z1; gz++) {
          for (let gx = x0; gx <= x1; gx++) {
            const key = cellKey(gx, gz);
            let arr = this.segGrid.get(key);
            if (!arr) this.segGrid.set(key, (arr = []));
            arr.push(item);
          }
        }
      }
    } else if (f.kind === LINE.water || f.kind === LINE.waterHole) {
      if (p.length < 6) return;
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let k = 0; k < p.length; k += 2) {
        const x = p[k], z = p[k + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      this.waterPolys.push({ minX, minZ, maxX, maxZ, pts: p, isHole: f.kind === LINE.waterHole });
    }
  }

  private indexBox(b: BoxBuilding): void {
    const hw = b.w * 0.5, hd = b.d * 0.5;
    const r = Math.hypot(hw, hd) + 1;
    const fp: BoxFootprint = { x: b.x, z: b.z, hw, hd, c: Math.cos(b.angle), s: Math.sin(b.angle) };
    const x0 = Math.floor((b.x - r) / this.bldCell);
    const x1 = Math.floor((b.x + r) / this.bldCell);
    const z0 = Math.floor((b.z - r) / this.bldCell);
    const z1 = Math.floor((b.z + r) / this.bldCell);
    for (let gz = z0; gz <= z1; gz++) {
      for (let gx = x0; gx <= x1; gx++) {
        const key = cellKey(gx, gz);
        let arr = this.bldGrid.get(key);
        if (!arr) this.bldGrid.set(key, (arr = []));
        arr.push(fp);
      }
    }
  }

  isOnRoadOrRail(x: number, z: number, margin: number): boolean {
    const gx = Math.floor(x / this.segCell);
    const gz = Math.floor(z / this.segCell);
    const list = this.segGrid.get(cellKey(gx, gz));
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const thresh = s.half + margin;
      if (pointSegDistSq(x, z, s) < thresh * thresh) return true;
    }
    return false;
  }

  isInWater(x: number, z: number): boolean {
    let inChannel = false;
    for (let i = 0; i < this.waterPolys.length; i++) {
      const w = this.waterPolys[i];
      if (w.isHole) continue;
      if (x < w.minX || x > w.maxX || z < w.minZ || z > w.maxZ) continue;
      if (pointInRing(x, z, w.pts)) {
        inChannel = true;
        break;
      }
    }
    if (!inChannel) return false;
    // Exclude islands (waterHole)
    for (let i = 0; i < this.waterPolys.length; i++) {
      const w = this.waterPolys[i];
      if (!w.isHole) continue;
      if (x < w.minX || x > w.maxX || z < w.minZ || z > w.maxZ) continue;
      if (pointInRing(x, z, w.pts)) return false;
    }
    return true;
  }

  isInsideBuilding(x: number, z: number, margin: number): boolean {
    const gx = Math.floor(x / this.bldCell);
    const gz = Math.floor(z / this.bldCell);
    const list = this.bldGrid.get(cellKey(gx, gz));
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const dx = x - b.x;
      const dz = z - b.z;
      const lx = dx * b.c + dz * b.s;
      const lz = -dx * b.s + dz * b.c;
      if (Math.abs(lx) < b.hw + margin && Math.abs(lz) < b.hd + margin) return true;
    }
    return false;
  }

  hasPropNearby(x: number, z: number, minDist: number): boolean {
    const minD2 = minDist * minDist;
    const gx = Math.floor(x / this.propCell);
    const gz = Math.floor(z / this.propCell);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = this.placedGrid.get(cellKey(gx + dx, gz + dz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 2) {
          const rx = arr[i] - x;
          const rz = arr[i + 1] - z;
          if (rx * rx + rz * rz < minD2) return true;
        }
      }
    }
    return false;
  }

  recordProp(x: number, z: number): void {
    const gx = Math.floor(x / this.propCell);
    const gz = Math.floor(z / this.propCell);
    const key = cellKey(gx, gz);
    let arr = this.placedGrid.get(key);
    if (!arr) this.placedGrid.set(key, (arr = []));
    arr.push(x, z);
  }
}

const PROP_CLEARANCE: Record<StreetPropKind, { roadMargin: number; bldMargin: number; peerDist: number }> = {
  lantern: { roadMargin: 0.12, bldMargin: 0.10, peerDist: 3.0 },
  vending: { roadMargin: 0.18, bldMargin: 0.10, peerDist: 4.0 },
  stall: { roadMargin: 0.35, bldMargin: 0.15, peerDist: 5.5 },
  bench: { roadMargin: 0.15, bldMargin: 0.12, peerDist: 4.0 },
  bicycle: { roadMargin: 0.12, bldMargin: 0.08, peerDist: 2.5 },
  streetlamp: { roadMargin: 0.12, bldMargin: 0.12, peerDist: 6.5 },
};

function createTryPlace(
  guard: SpatialGuard,
  placed: PlacedProp[],
  hf: Pick<Heightfield, 'height'>,
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
) {
  const sampleGround = (x: number, z: number, dx = 1, dz = 0): number => {
    if (roadHeight) {
      const h = roadHeight(x, z, dx, dz);
      if (Number.isFinite(h)) return h;
    }
    const h = hf.height(x, z);
    return Number.isFinite(h) ? h : 0;
  };

  return (
    kind: StreetPropKind,
    x: number,
    z: number,
    yaw: number,
    scale: number,
    dx = 1,
    dz = 0,
  ): boolean => {
    if (placed.length >= MAX_TOTAL_PROPS) return false;
    const c = PROP_CLEARANCE[kind];
    if (guard.isOnRoadOrRail(x, z, c.roadMargin)) return false;
    if (guard.isInWater(x, z)) return false;
    if (guard.isInsideBuilding(x, z, c.bldMargin)) return false;
    if (guard.hasPropNearby(x, z, c.peerDist)) return false;
    const y = sampleGround(x, z, dx, dz);
    guard.recordProp(x, z);
    placed.push({ kind, x, y, z, yaw, scale });
    return true;
  };
}

function placeRoadFeature(
  f: LineFeature,
  i: number,
  priorityOnly: boolean,
  startCount: number,
  passBudget: number,
  placed: PlacedProp[],
  tryPlace: ReturnType<typeof createTryPlace>,
): void {
  if (f.kind !== LINE.road) return;
  const rank = f.attr & 15;
  if (rank >= ROAD_WIDTH.length) return;
  const halfW = rank === 0 ? 1.15 : ROAD_WIDTH[rank] * 0.5;
  const pts = f.pts;

  for (let k = 0; k < pts.length - 2 && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; k += 2) {
    const ax = pts[k], az = pts[k + 1], bx = pts[k + 2], bz = pts[k + 3];
    const segLen = Math.hypot(bx - ax, bz - az);
    if (segLen < 6) continue;
    const midX = (ax + bx) * 0.5;
    const midZ = (az + bz) * 0.5;
    const distInfo = districtAt(midX, midZ);
    const isPriority = distInfo.weight > 0.05;
    if (priorityOnly !== isPriority) continue;

    // Outside priority zones, only dress wider streets/avenues (rank >= 2) to keep density crisp
    if (!isPriority && rank < 2) continue;

    const tx = (bx - ax) / segLen;
    const tz = (bz - az) / segLen;
    const nx = -tz;
    const nz = tx;

    const lampSpacing = isPriority ? (rank >= 2 ? 26 : 22) : (rank >= 3 ? 42 : 58);
    const steps = Math.max(1, Math.floor(segLen / lampSpacing));

    for (let s = 0; s < steps && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; s++) {
      const frac = (s + 0.5) / steps;
      const cx = ax + tx * segLen * frac;
      const cz = az + tz * segLen * frac;
      const h = hash1(i * 193 + k * 37 + s * 17 + 11);
      const side = (s + i) % 2 === 0 ? 1 : -1;
      const curbOffset = halfW + (rank >= 3 ? 0.72 : 0.58);
      const px = cx + side * nx * curbOffset;
      const pz = cz + side * nz * curbOffset;
      // Face inward toward the road center
      const faceRoadYaw = Math.atan2(-side * nx, -side * nz);
      const alongRoadYaw = Math.atan2(tx, tz);

      if (rank >= 2 || isPriority) {
        if (distInfo.style === 'historic' && rank <= 1) {
          tryPlace('lantern', px, pz, faceRoadYaw, 1.0, tx, tz);
        } else {
          tryPlace('streetlamp', px, pz, faceRoadYaw, 1.0, tx, tz);
        }
      }

      // Secondary sidewalk furniture opposite the lamp
      if (isPriority || (rank >= 3 && h < 0.45)) {
        const altSide = -side;
        const bxPos = cx + altSide * nx * (halfW + 0.72);
        const bzPos = cz + altSide * nz * (halfW + 0.72);
        const altYaw = Math.atan2(-altSide * nx, -altSide * nz);
        if (distInfo.style === 'riverside' || (rank >= 3 && h < 0.28)) {
          tryPlace('bench', bxPos, bzPos, altYaw, 1.0, tx, tz);
        } else if (distInfo.style === 'historic' && h < 0.35) {
          tryPlace('lantern', bxPos, bzPos, altYaw, 1.0, tx, tz);
        } else if ((distInfo.style === 'historic' || distInfo.style === 'downtown') && h < 0.54) {
          tryPlace('stall', cx + altSide * nx * (halfW + 1.05), cz + altSide * nz * (halfW + 1.05), altYaw, 1.0, tx, tz);
        } else if (h < 0.72) {
          tryPlace('bicycle', bxPos, bzPos, alongRoadYaw, 1.0, tx, tz);
        } else if (distInfo.style === 'downtown' || distInfo.style === 'station') {
          tryPlace('vending', bxPos, bzPos, altYaw, 1.0, tx, tz);
        }
      }
    }
  }
}

function placeBuildingFeature(
  b: BoxBuilding,
  i: number,
  priorityOnly: boolean,
  tryPlace: ReturnType<typeof createTryPlace>,
): void {
  if (b.w < 3 || b.d < 3) return;
  const distInfo = districtAt(b.x, b.z);
  const isPriority = distInfo.weight > 0.05;
  if (priorityOnly !== isPriority) return;

  const h0 = hash1(i * 97 + 13);
  const keepRate = isPriority ? 0.48 : 0.055;
  if (h0 > keepRate) return;

  const h1 = hash1(i * 149 + 29);
  const h2 = hash1(i * 251 + 47);
  const wooden = (b.kind & 3) === CLASS.wooden;
  const use = b.kind >> 2;
  const isCommercial = use === USAGE.shop || use === USAGE.hotel || distInfo.style === 'downtown';

  let kind: StreetPropKind;
  if (distInfo.style === 'historic') {
    kind = h1 < 0.42 ? 'lantern' : h1 < 0.72 ? 'stall' : h1 < 0.88 ? 'bicycle' : 'bench';
  } else if (distInfo.style === 'riverside') {
    kind = h1 < 0.40 ? 'bench' : h1 < 0.66 ? 'lantern' : h1 < 0.84 ? 'bicycle' : 'stall';
  } else if (isCommercial || distInfo.style === 'station') {
    kind = h1 < 0.30 ? 'vending' : h1 < 0.54 ? 'lantern' : h1 < 0.76 ? 'stall' : h1 < 0.90 ? 'bicycle' : 'bench';
  } else if (wooden) {
    kind = h1 < 0.40 ? 'lantern' : h1 < 0.70 ? 'bicycle' : h1 < 0.86 ? 'vending' : 'stall';
  } else {
    kind = h1 < 0.40 ? 'vending' : h1 < 0.68 ? 'bicycle' : h1 < 0.84 ? 'bench' : h1 < 0.94 ? 'lantern' : 'stall';
  }

  const cos = Math.cos(b.angle);
  const sin = Math.sin(b.angle);
  const pad = kind === 'stall' ? 1.35 : kind === 'vending' ? 0.72 : 0.85;
  const sideStart = Math.floor(h2 * 4);
  for (let s = 0; s < 4; s++) {
    const faceIdx = (sideStart + s) & 3;
    let lx = 0, lz = 0, outLx = 0, outLz = 0;
    if (faceIdx === 0) { lz = b.d * 0.5 + pad; outLz = 1; }
    else if (faceIdx === 1) { lz = -(b.d * 0.5 + pad); outLz = -1; }
    else if (faceIdx === 2) { lx = b.w * 0.5 + pad; outLx = 1; }
    else { lx = -(b.w * 0.5 + pad); outLx = -1; }

    const px = b.x + cos * lx - sin * lz;
    const pz = b.z + sin * lx + cos * lz;
    const outX = cos * outLx - sin * outLz;
    const outZ = sin * outLx + cos * outLz;
    const yaw = kind === 'bicycle'
      ? Math.atan2(-outZ, outX)
      : Math.atan2(outX, outZ);
    if (tryPlace(kind, px, pz, yaw, 1.0, cos, sin)) break;
  }
}

/**
 * Deterministic Kyoto street-life prop placement shared identically by the runtime builder,
 * cooperative async fallback, and offline `tools/bake-voxel-street-props.mjs` baker.
 */
export function computeVoxelStreetPropPlacements(
  hf: Pick<Heightfield, 'height'>,
  lines: LineFeature[],
  buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
): PlacedProp[] {
  const guard = new SpatialGuard(lines, buildings.boxes);
  const placed: PlacedProp[] = [];
  const tryPlace = createTryPlace(guard, placed, hf, roadHeight);

  const placeAlongRoads = (priorityOnly: boolean, passBudget: number) => {
    const startCount = placed.length;
    for (let i = 0; i < lines.length && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; i++) {
      placeRoadFeature(lines[i], i, priorityOnly, startCount, passBudget, placed, tryPlace);
    }
  };

  const placeAlongBuildings = (priorityOnly: boolean, passBudget: number) => {
    const startCount = placed.length;
    for (let i = 0; i < buildings.boxes.length && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; i++) {
      placeBuildingFeature(buildings.boxes[i], i, priorityOnly, tryPlace);
    }
  };

  // Balanced 4-stage placement: central Kyoto districts first (both sidewalks & building fronts), then outer basin
  placeAlongRoads(true, 3500);
  placeAlongBuildings(true, 3500);
  placeAlongRoads(false, 2800);
  placeAlongBuildings(false, 2200);
  return placed;
}

async function computeVoxelStreetPropPlacementsAsync(
  hf: Pick<Heightfield, 'height'>,
  lines: LineFeature[],
  buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
  roadHeight: ((x: number, z: number, dx: number, dz: number) => number) | undefined,
  yieldSlice: () => Promise<void>,
): Promise<{ placed: PlacedProp[]; yielded: boolean }> {
  const { guard, yielded: guardYielded } = await SpatialGuard.createAsync(lines, buildings.boxes, yieldSlice);
  let yielded = guardYielded;
  if (!yielded && (lines.length > 0 || buildings.boxes.length > 0)) {
    await yieldSlice();
    yielded = true;
  }

  const placed: PlacedProp[] = [];
  const tryPlace = createTryPlace(guard, placed, hf, roadHeight);
  let sliceStart = performance.now();

  const placeAlongRoadsAsync = async (priorityOnly: boolean, passBudget: number) => {
    const startCount = placed.length;
    for (let i = 0; i < lines.length && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; i++) {
      placeRoadFeature(lines[i], i, priorityOnly, startCount, passBudget, placed, tryPlace);
      if ((i & 31) === 31 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }
  };

  const placeAlongBuildingsAsync = async (priorityOnly: boolean, passBudget: number) => {
    const startCount = placed.length;
    for (let i = 0; i < buildings.boxes.length && placed.length - startCount < passBudget && placed.length < MAX_TOTAL_PROPS; i++) {
      placeBuildingFeature(buildings.boxes[i], i, priorityOnly, tryPlace);
      if ((i & 127) === 127 && shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }
  };

  await placeAlongRoadsAsync(true, 3500);
  await placeAlongBuildingsAsync(true, 3500);
  await placeAlongRoadsAsync(false, 2800);
  await placeAlongBuildingsAsync(false, 2200);
  return { placed, yielded };
}

interface StreetPropTileBucket {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  byKind: Map<StreetPropKind, PlacedProp[]>;
  lightsByKind: Map<StreetPropKind, VoxelPointLight[]>;
}

interface StreetPropMeshEntry {
  mesh: THREE.InstancedMesh;
  fullCount: number;
  lights: VoxelPointLight[] | null;
}

interface StreetPropCulledTile {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  group: THREE.Group;
  meshes: StreetPropMeshEntry[];
}

function resolveInitialStreetPropBudget(options?: VoxelStreetPropsOptions): StreetPropBudget {
  const base =
    options?.tier !== undefined
      ? streetPropBudgetForTier(options.tier)
      : { cullRadius: STREET_PROP_CULL_DISTANCE, maxProps: MAX_TOTAL_PROPS };
  const cullRadius =
    options?.cullRadius !== undefined && Number.isFinite(options.cullRadius)
      ? Math.max(0, options.cullRadius)
      : base.cullRadius;
  const maxProps =
    options?.maxProps !== undefined && Number.isFinite(options.maxProps)
      ? Math.max(0, Math.floor(options.maxProps))
      : base.maxProps;
  return { cullRadius, maxProps };
}

function addPropToBucketAndLights(
  p: PlacedProp,
  templates: Record<StreetPropKind, StreetPropTemplate>,
  tileMap: Map<number, StreetPropTileBucket>,
  lights: VoxelPointLight[],
): void {
  const tx = Math.floor(p.x / STREET_PROP_TILE_SIZE);
  const tz = Math.floor(p.z / STREET_PROP_TILE_SIZE);
  const key = (tx + 32768) * 65536 + (tz + 32768);
  let tile = tileMap.get(key);
  if (!tile) {
    tile = {
      minX: p.x - 2,
      minZ: p.z - 2,
      maxX: p.x + 2,
      maxZ: p.z + 2,
      byKind: new Map(),
      lightsByKind: new Map(),
    };
    tileMap.set(key, tile);
  } else {
    if (p.x - 2 < tile.minX) tile.minX = p.x - 2;
    if (p.z - 2 < tile.minZ) tile.minZ = p.z - 2;
    if (p.x + 2 > tile.maxX) tile.maxX = p.x + 2;
    if (p.z + 2 > tile.maxZ) tile.maxZ = p.z + 2;
  }
  let arr = tile.byKind.get(p.kind);
  if (!arr) {
    arr = [];
    tile.byKind.set(p.kind, arr);
  }
  arr.push(p);

  const tpl = templates[p.kind];
  if (tpl.lightOffset && tpl.lightSpec) {
    const [ox, oy, oz] = tpl.lightOffset;
    const sy = Math.sin(p.yaw);
    const cy = Math.cos(p.yaw);
    // Matches Three.js makeRotationY(yaw): x' = cx + ox*cy + oz*sy, z' = cz - ox*sy + oz*cy
    const light: VoxelPointLight = {
      x: p.x + (ox * cy + oz * sy) * p.scale,
      y: p.y + oy * p.scale,
      z: p.z + (-ox * sy + oz * cy) * p.scale,
      radius: tpl.lightSpec.radius,
      color: tpl.lightSpec.color,
      r0: tpl.lightSpec.r0,
    };
    lights.push(light);
    let kindLights = tile.lightsByKind.get(p.kind);
    if (!kindLights) {
      kindLights = [];
      tile.lightsByKind.set(p.kind, kindLights);
    }
    kindLights.push(light);
  }
}

function finalizeStreetPropsResult(
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  templateGeometries: THREE.BufferGeometry[],
  material: THREE.ShaderMaterial,
  group: THREE.Group,
  tiles: StreetPropCulledTile[],
  lights: VoxelPointLight[],
  initialBudget: StreetPropBudget,
): VoxelStreetPropsResult {
  const allEntries: StreetPropMeshEntry[] = [];
  let totalBuiltProps = 0;
  for (let i = 0; i < tiles.length; i++) {
    const ms = tiles[i].meshes;
    for (let j = 0; j < ms.length; j++) {
      allEntries.push(ms[j]);
      totalBuiltProps += ms[j].fullCount;
    }
  }

  let currentCullRadius = Math.max(0, initialBudget.cullRadius);
  let maxCullDistSq = currentCullRadius * currentCullRadius;
  let currentMaxProps = Math.max(0, Math.floor(initialBudget.maxProps));
  let appliedMaxProps = totalBuiltProps;
  const moveThreshSq = STREET_PROP_UPDATE_THRESHOLD * STREET_PROP_UPDATE_THRESHOLD;
  let lastCamX = NaN;
  let lastCamY = NaN;
  let lastCamZ = NaN;
  let highAltitudeHidden = false;
  let disposed = false;

  const applyPropCap = () => {
    if (disposed) return;
    if (currentMaxProps >= totalBuiltProps && appliedMaxProps >= totalBuiltProps) {
      return;
    }
    appliedMaxProps = currentMaxProps;
    if (currentMaxProps <= 0 || totalBuiltProps === 0) {
      for (let i = 0; i < allEntries.length; i++) {
        allEntries[i].mesh.count = 0;
        allEntries[i].mesh.visible = false;
      }
      lights.length = 0;
      voxelLights.setSource('street-props', lights);
      return;
    }

    if (currentMaxProps >= totalBuiltProps) {
      lights.length = 0;
      for (let i = 0; i < allEntries.length; i++) {
        const entry = allEntries[i];
        entry.mesh.count = entry.fullCount;
        entry.mesh.visible = entry.fullCount > 0;
        if (entry.lights) {
          for (let k = 0; k < entry.lights.length; k++) lights.push(entry.lights[k]);
        }
      }
      voxelLights.setSource('street-props', lights);
      return;
    }

    // Scale every InstancedMesh proportionally so total active props stay <= currentMaxProps
    // while keeping every Kyoto neighborhood uniformly dressed and zero GPU re-uploads.
    const ratio = currentMaxProps / totalBuiltProps;
    let assigned = 0;
    const counts = new Int32Array(allEntries.length);
    for (let i = 0; i < allEntries.length; i++) {
      const c = Math.floor(allEntries[i].fullCount * ratio);
      counts[i] = c;
      assigned += c;
    }
    let rem = currentMaxProps - assigned;
    for (let i = 0; i < allEntries.length && rem > 0; i++) {
      if (counts[i] < allEntries[i].fullCount) {
        counts[i]++;
        rem--;
      }
    }

    lights.length = 0;
    for (let i = 0; i < allEntries.length; i++) {
      const entry = allEntries[i];
      const cnt = counts[i];
      entry.mesh.count = cnt;
      entry.mesh.visible = cnt > 0;
      if (entry.lights && cnt > 0) {
        const lim = Math.min(cnt, entry.lights.length);
        for (let k = 0; k < lim; k++) lights.push(entry.lights[k]);
      }
    }
    voxelLights.setSource('street-props', lights);
  };

  const applyTileVisibility = (cx: number, cz: number) => {
    if (currentCullRadius <= 0 || currentMaxProps <= 0) {
      for (let i = 0; i < tiles.length; i++) tiles[i].group.visible = false;
      return;
    }
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      const dx = cx < t.minX ? t.minX - cx : cx > t.maxX ? cx - t.maxX : 0;
      const dz = cz < t.minZ ? t.minZ - cz : cz > t.maxZ ? cz - t.maxZ : 0;
      t.group.visible = dx * dx + dz * dz <= maxCullDistSq;
    }
  };

  if (currentMaxProps < totalBuiltProps) {
    applyPropCap();
  } else {
    voxelLights.setSource('street-props', lights);
  }

  const setBudget = (budget: Partial<StreetPropBudget>) => {
    if (disposed) return;
    let cullChanged = false;
    let capChanged = false;
    if (budget.cullRadius !== undefined && Number.isFinite(budget.cullRadius)) {
      const nextR = Math.max(0, budget.cullRadius);
      if (nextR !== currentCullRadius) {
        currentCullRadius = nextR;
        maxCullDistSq = nextR * nextR;
        cullChanged = true;
      }
    }
    if (budget.maxProps !== undefined && Number.isFinite(budget.maxProps)) {
      const nextMax = Math.max(0, Math.floor(budget.maxProps));
      if (nextMax !== currentMaxProps) {
        currentMaxProps = nextMax;
        capChanged = true;
      }
    }
    if (capChanged) applyPropCap();
    if ((cullChanged || capChanged) && Number.isFinite(lastCamX) && Number.isFinite(lastCamZ) && !highAltitudeHidden) {
      applyTileVisibility(lastCamX, lastCamZ);
    }
  };

  const setQualityTier = (tier: number) => {
    setBudget(streetPropBudgetForTier(tier));
  };

  return {
    group,
    lights,
    get cullRadius() {
      return currentCullRadius;
    },
    get maxProps() {
      return currentMaxProps;
    },
    setBudget,
    setQualityTier,
    update(camPos: THREE.Vector3) {
      if (disposed) return;
      const cx = camPos.x;
      const cy = camPos.y;
      const cz = camPos.z;
      const dxMove = cx - lastCamX;
      const dyMove = cy - lastCamY;
      const dzMove = cz - lastCamZ;
      if (dxMove * dxMove + dzMove * dzMove <= moveThreshSq && dyMove * dyMove <= moveThreshSq) return;
      lastCamX = cx;
      lastCamY = cy;
      lastCamZ = cz;

      const groundY = hf.height(cx, cz);
      const agl = cy - (Number.isFinite(groundY) ? groundY : 0);
      const nextHigh = highAltitudeHidden ? agl > 270 : agl > 300;
      if (nextHigh) {
        if (!highAltitudeHidden) {
          highAltitudeHidden = true;
          for (let i = 0; i < tiles.length; i++) tiles[i].group.visible = false;
        }
        return;
      }
      highAltitudeHidden = false;

      applyTileVisibility(cx, cz);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      voxelLights.removeSource('street-props');
      for (let i = 0; i < tiles.length; i++) {
        tiles[i].group.traverse(obj => {
          if (obj instanceof THREE.InstancedMesh) obj.dispose();
        });
        tiles[i].meshes.length = 0;
      }
      for (let i = 0; i < templateGeometries.length; i++) {
        templateGeometries[i].dispose();
      }
      templateGeometries.length = 0;
      allEntries.length = 0;
      lights.length = 0;
      material.dispose();
    },
  };
}

/**
 * Build deterministic instanced Kyoto street-life voxel props grouped into 1000 m culled tiles
 * and register their warm/cool nocturnal pseudo-GI lights on `voxelLights`.
 */
export function buildVoxelStreetProps(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  lines: LineFeature[],
  buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
  options?: VoxelStreetPropsOptions,
): VoxelStreetPropsResult {
  const templates = buildVoxelStreetPropTemplates();
  const material = createVoxelMaterial(env, voxelLights, {
    instanced: true,
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.85,
    snow: true,
    cacheKey: 'voxel-street-props-inst',
  });

  const placed = computeVoxelStreetPropPlacements(hf, lines, buildings, roadHeight);

  const tileMap = new Map<number, StreetPropTileBucket>();
  const lights: VoxelPointLight[] = [];
  for (let i = 0; i < placed.length; i++) {
    addPropToBucketAndLights(placed[i], templates, tileMap, lights);
  }

  const group = new THREE.Group();
  group.name = 'voxel-street-props';
  const tiles: StreetPropCulledTile[] = [];
  const dummy = new THREE.Object3D();

  for (const tile of tileMap.values()) {
    const tileGroup = new THREE.Group();
    const meshes: StreetPropMeshEntry[] = [];
    for (const [kind, list] of tile.byKind.entries()) {
      const tpl = templates[kind];
      const inst = new THREE.InstancedMesh(tpl.geometry, material, list.length);
      inst.name = `voxel-prop-${kind}`;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        dummy.position.set(p.x, p.y, p.z);
        dummy.rotation.set(0, p.yaw, 0);
        dummy.scale.setScalar(p.scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      releaseAttributeOnUpload(inst.instanceMatrix);
      // Sub-texel street props (< 1m poles/lanterns/vending/stalls) do not cast sun shadows at 3.4-13.7 m/texel.
      tileGroup.add(inst);
      meshes.push({
        mesh: inst,
        fullCount: list.length,
        lights: tile.lightsByKind.get(kind) ?? null,
      });
    }
    group.add(tileGroup);
    tiles.push({
      minX: tile.minX,
      minZ: tile.minZ,
      maxX: tile.maxX,
      maxZ: tile.maxZ,
      group: tileGroup,
      meshes,
    });
  }

  const templateGeometries = STREET_PROP_KINDS.map((kind) => templates[kind].geometry);
  return finalizeStreetPropsResult(
    voxelLights,
    hf,
    templateGeometries,
    material,
    group,
    tiles,
    lights,
    resolveInitialStreetPropBudget(options),
  );
}

async function buildVoxelStreetPropTemplatesAsync(
  yieldSlice: () => Promise<void>,
): Promise<Record<StreetPropKind, StreetPropTemplate>> {
  const builders: readonly [StreetPropKind, () => StreetPropTemplate][] = [
    ['lantern', buildLanternTemplate],
    ['vending', buildVendingTemplate],
    ['stall', buildStallTemplate],
    ['bench', buildBenchTemplate],
    ['bicycle', buildBicycleTemplate],
    ['streetlamp', buildStreetlampTemplate],
  ];
  const out = {} as Record<StreetPropKind, StreetPropTemplate>;
  let sliceStart = performance.now();
  for (let i = 0; i < builders.length; i++) {
    const [kind, fn] = builders[i];
    out[kind] = fn();
    if (shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }
  return out;
}

/**
 * Cooperative async builder for Kyoto street-life voxel props:
 * 1. Tries pre-baked `'voxel-street-props.vsp.gz'` via `options.loadBinary` and verifies DEM `heightCheck`.
 * 2. On hit, yields and builds the 6 templates + 1000 m instanced tiles in `<= 3 ms` slices.
 * 3. On missing asset or DEM mismatch, runs the exact procedural `SpatialGuard` + 4-stage placement
 *    and instanced tile construction cooperatively in `<= 3 ms` slices.
 */
export async function buildVoxelStreetPropsAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  lines: LineFeature[],
  buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
  options?: VoxelStreetPropsBakeOptions,
): Promise<VoxelStreetPropsResult> {
  const yieldSlice = options?.yieldSlice ?? (() => yieldFrameWork(3));
  let placed: PlacedProp[] | null = null;
  let yielded = false;

  if (options?.loadBinary) {
    try {
      const payload = await options.loadBinary('voxel-street-props.vsp.gz', 'low');
      const decoded = await decodeVoxelStreetPropsVsp(payload);
      verifyStreetPropsHeightCheck(decoded.heightCheck, hf);
      placed = decoded.props;
      await yieldSlice();
      yielded = true;
    } catch (error) {
      console.warn(
        '[voxel-street-props] Pre-baked voxel-street-props.vsp.gz unavailable or mismatched; falling back to procedural placement',
        error,
      );
    }
  }

  if (placed === null) {
    const procedural = await computeVoxelStreetPropPlacementsAsync(hf, lines, buildings, roadHeight, yieldSlice);
    placed = procedural.placed;
    yielded = yielded || procedural.yielded;
  }

  const templates = await buildVoxelStreetPropTemplatesAsync(yieldSlice);
  const material = createVoxelMaterial(env, voxelLights, {
    instanced: true,
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.85,
    snow: true,
    cacheKey: 'voxel-street-props-inst',
  });

  const tileMap = new Map<number, StreetPropTileBucket>();
  const lights: VoxelPointLight[] = [];
  let sliceStart = performance.now();

  for (let i = 0; i < placed.length; i++) {
    addPropToBucketAndLights(placed[i], templates, tileMap, lights);
    if ((i & 127) === 127 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const group = new THREE.Group();
  group.name = 'voxel-street-props';
  const tiles: StreetPropCulledTile[] = [];
  const dummy = new THREE.Object3D();

  for (const tile of tileMap.values()) {
    const tileGroup = new THREE.Group();
    const meshes: StreetPropMeshEntry[] = [];
    for (const [kind, list] of tile.byKind.entries()) {
      const tpl = templates[kind];
      const inst = new THREE.InstancedMesh(tpl.geometry, material, list.length);
      inst.name = `voxel-prop-${kind}`;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        dummy.position.set(p.x, p.y, p.z);
        dummy.rotation.set(0, p.yaw, 0);
        dummy.scale.setScalar(p.scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        if ((i & 127) === 127 && shouldYieldSlice(sliceStart)) {
          await yieldSlice();
          yielded = true;
          sliceStart = performance.now();
        }
      }
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      releaseAttributeOnUpload(inst.instanceMatrix);
      tileGroup.add(inst);
      meshes.push({
        mesh: inst,
        fullCount: list.length,
        lights: tile.lightsByKind.get(kind) ?? null,
      });
      if (shouldYieldSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }
    group.add(tileGroup);
    tiles.push({
      minX: tile.minX,
      minZ: tile.minZ,
      maxX: tile.maxX,
      maxZ: tile.maxZ,
      group: tileGroup,
      meshes,
    });
  }

  if (!yielded && placed.length > 0) {
    await yieldSlice();
  }

  const templateGeometries = STREET_PROP_KINDS.map((kind) => templates[kind].geometry);
  return finalizeStreetPropsResult(
    voxelLights,
    hf,
    templateGeometries,
    material,
    group,
    tiles,
    lights,
    resolveInitialStreetPropBudget(options),
  );
}
