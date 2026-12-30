import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { toLocal } from './geo.ts';
import type { Heightfield } from './heightfield.ts';
import { LINE, type LineFeature } from './lines-data.ts';
import { getDefaultKyotoStreetMeta, resolveOsmTurnStencilCell, type OsmStreetMeta } from './osm-street-meta.ts';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from './geometry-memory.ts';
import { hasFrameBudget, yieldFrameWork } from './task-yield.ts';
import { hash1 } from './util.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import {
  VOXEL_ROAD_WIDTH,
  detectRoadIntersectionsAsync,
  isHistoricCobbleZone,
  type HeightfieldRoadLike,
  type RoadHeightFn,
  type RoadIntersection,
} from './voxel/voxel-roads.ts';

/**
 * Wave Q — Authentic Japanese Street Realism Kit (`#プロジェクト阪奈` × `#kageyu` inspired):
 * 1. Concrete utility poles (`電柱`) with black-yellow hazard wraps, cross-arms & transformers
 *    (strictly excluding Kyoto's undergrounded central/historic corridors)
 * 2. Overhead catenary power & telecom lines (`架空電線`) with realistic parabolic sag
 * 3. Orange convex road mirrors (`カーブミラー`) at residential/minor corners
 * 4. White W-beam guardrails (`ガードレール`) & Kyoto bronze pedestrian guard-pipes (`ガードパイプ`)
 * 5. Overhead blue directional gantry signs (`青看板`) + `止まれ` / `40` regulatory signs
 * 6. Crisp painted road-surface stencils (`止まれ` / `40` / `前方信号` / curved lane arrows)
 * 7. Skyline steel lattice transmission towers (`送電鉄塔`) + high-voltage corridor conductors
 *
 * Lazy-imported (0 startup bytes), cooperatively sliced (<= 3 ms), GPU vertex-culled,
 * high-altitude hidden (> 260 m AGL for street items), and adaptive Quality Tier scaled.
 */

export interface JapaneseStreetBudget {
  readonly cullRadius: number;
  readonly maxPoles: number;
  readonly maxMirrors: number;
  readonly maxGuardrails: number;
  readonly maxSigns: number;
  readonly maxStencils: number;
  readonly maxBikeArrows: number;
  readonly maxPylons: number;
}

/** Map adaptive quality tier (0..4+) to street-kit caps and active GPU cull radius (m). */
export function japaneseStreetBudgetForTier(tier: number): JapaneseStreetBudget {
  const t = Number.isFinite(tier) ? Math.floor(tier) : 4;
  if (t <= 0) {
    return { cullRadius: 0, maxPoles: 0, maxMirrors: 0, maxGuardrails: 0, maxSigns: 0, maxStencils: 0, maxBikeArrows: 0, maxPylons: 0 };
  }
  if (t === 1) {
    return { cullRadius: 210, maxPoles: 650, maxMirrors: 180, maxGuardrails: 700, maxSigns: 160, maxStencils: 320, maxBikeArrows: 240, maxPylons: 28 };
  }
  if (t === 2) {
    return { cullRadius: 270, maxPoles: 1400, maxMirrors: 360, maxGuardrails: 1500, maxSigns: 320, maxStencils: 640, maxBikeArrows: 550, maxPylons: 48 };
  }
  if (t === 3) {
    return { cullRadius: 340, maxPoles: 2400, maxMirrors: 600, maxGuardrails: 2600, maxSigns: 520, maxStencils: 1000, maxBikeArrows: 900, maxPylons: 68 };
  }
  return { cullRadius: 420, maxPoles: 3400, maxMirrors: 850, maxGuardrails: 3800, maxSigns: 720, maxStencils: 1400, maxBikeArrows: 1400, maxPylons: 84 };
}

export interface UtilityPolePlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly hasTransformer: boolean;
}

export interface PowerWireSpan {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly sag: number;
  /** Index of the second endpoint pole/pylon so lower quality tiers trim wires cleanly with zero floating spans. */
  readonly endIndex: number;
  /** Optional pylon height (m) for exact insulator-tip conductor offsets. */
  readonly towerHeight?: number;
}

export interface MirrorPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

export interface GuardrailPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly length: number;
  /** 0 = classic Japanese white W-beam guardrail, 1 = Kyoto bronze pedestrian guard-pipe */
  readonly style: 0 | 1;
}

export interface SignPlacement {
  readonly kind: 'gantry' | 'stop' | 'speed40';
  readonly cellIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  /** Gantry arm overhang (m) when kind === 'gantry', else 0. */
  readonly armLen: number;
}

export interface RoadStencilPlacement {
  readonly cellIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly width: number;
  readonly length: number;
}

export interface BikeNavArrowPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

export interface SkylinePylonPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly height: number;
  readonly aviationPaint: boolean;
  readonly corridorIndex: number;
}

export interface JapaneseStreetPlan {
  readonly poles: readonly UtilityPolePlacement[];
  readonly wireSpans: readonly PowerWireSpan[];
  readonly mirrors: readonly MirrorPlacement[];
  readonly guardrails: readonly GuardrailPlacement[];
  readonly signs: readonly SignPlacement[];
  readonly stencils: readonly RoadStencilPlacement[];
  readonly bikeArrows: readonly BikeNavArrowPlacement[];
  readonly pylons: readonly SkylinePylonPlacement[];
  readonly pylonWireSpans: readonly PowerWireSpan[];
}

/**
 * Exact Kyoto Randen Arashiyama Line street-running shared-road alignment (`嵐電 併用軌道・三条通`)
 * from Nishioji-Sanjo past Yamanouchi & Uzumasa Tenjingawa (next to KUAS, ending where tracks leave
 * Sanjo-dori onto dedicated right-of-way), extracted directly from `public/kyoto/lines.bin` (+x east, +z south).
 */
export const RANDEN_SANJO_SHARED_TRACK: readonly (readonly [number, number])[] = [
  [-2532.0, -525.5],
  [-2553.5, -532.5],
  [-2567.0, -533.0],
  [-2764.0, -527.5],
  [-2790.5, -525.5],
  [-2855.5, -517.0],
  [-3061.0, -523.0],
  [-3140.5, -524.5],
  [-3211.5, -525.5],
  [-3280.5, -523.5],
  [-3356.5, -523.0],
  [-3706.5, -518.0],
] as const;

export interface StreetSignAtlasCell {
  readonly id: string;
  readonly col: number;
  readonly row: number;
  readonly kind: 'blueGantry' | 'stop' | 'speed40';
  readonly topLabel: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly routeNum?: string;
}

export const STREET_SIGN_ATLAS_COLS = 4;
export const STREET_SIGN_ATLAS_ROWS = 2;

export const STREET_SIGN_ATLAS_CELLS: readonly StreetSignAtlasCell[] = [
  { id: 'kyoto-station', col: 0, row: 0, kind: 'blueGantry', topLabel: '京都駅・五条', leftLabel: '四条河原町', rightLabel: '西大路', routeNum: '1' },
  { id: 'arashiyama-uzumasa', col: 1, row: 0, kind: 'blueGantry', topLabel: '嵐山・太秦', leftLabel: '桂・亀岡', rightLabel: '二条城', routeNum: '9' },
  { id: 'gion-kiyomizu', col: 2, row: 0, kind: 'blueGantry', topLabel: '祇園・清水寺', leftLabel: '三条京阪', rightLabel: '五条坂', routeNum: '143' },
  { id: 'gosho-karasuma', col: 3, row: 0, kind: 'blueGantry', topLabel: '京都御所・北大路', leftLabel: '今出川', rightLabel: '烏丸御池', routeNum: '367' },
  { id: 'fushimi-osaka', col: 0, row: 1, kind: 'blueGantry', topLabel: '伏見・大阪方面', leftLabel: '宇治・奈良', rightLabel: '桂川', routeNum: '24' },
  { id: 'yamashina-otsu', col: 1, row: 1, kind: 'blueGantry', topLabel: '山科・大津', leftLabel: '蹴上', rightLabel: '醍醐', routeNum: '1' },
  { id: 'reg-stop', col: 2, row: 1, kind: 'stop', topLabel: '止まれ', leftLabel: 'STOP', rightLabel: '' },
  { id: 'reg-speed40', col: 3, row: 1, kind: 'speed40', topLabel: '40', leftLabel: '', rightLabel: '' },
] as const;

export const ROAD_STENCIL_ATLAS_COLS = 4;
export const ROAD_STENCIL_ATLAS_ROWS = 2;

export const ROAD_STENCIL_CELLS = [
  { id: 'tomare', col: 0, row: 0 },
  { id: 'speed40', col: 1, row: 0 },
  { id: 'arrow-straight', col: 2, row: 0 },
  { id: 'arrow-right', col: 3, row: 0 },
  { id: 'arrow-left', col: 0, row: 1 },
  { id: 'arrow-straight-left', col: 1, row: 1 },
  { id: 'signal-ahead', col: 2, row: 1 },
  { id: 'slow', col: 3, row: 1 },
] as const;

export interface SkylinePylonCorridor {
  readonly id: string;
  readonly waypoints: readonly (readonly [number, number])[]; // [lat, lon]
  readonly spacingM: number;
  readonly heightM: number;
  readonly aviationPaint: boolean;
}

/**
 * Perimeter high-voltage transmission corridors along Kyoto basin foothills & river valleys
 * (strictly outside central Kyoto historic sightlines so downtown remains clean).
 */
export const SKYLINE_PYLON_CORRIDORS: readonly SkylinePylonCorridor[] = [
  {
    id: 'nishiyama-tennozan',
    waypoints: [
      [34.978, 135.662],
      [34.956, 135.669],
      [34.934, 135.676],
      [34.912, 135.680],
      [34.892, 135.686],
    ],
    spacingM: 460,
    heightM: 44,
    aviationPaint: true,
  },
  {
    id: 'kameoka-foothill',
    waypoints: [
      [35.018, 135.632],
      [35.004, 135.612],
      [34.996, 135.588],
      [34.991, 135.562],
    ],
    spacingM: 520,
    heightM: 42,
    aviationPaint: false,
  },
  {
    id: 'fushimi-uji-south',
    waypoints: [
      [34.928, 135.730],
      [34.922, 135.762],
      [34.916, 135.792],
      [34.910, 135.822],
    ],
    spacingM: 490,
    heightM: 43,
    aviationPaint: true,
  },
  {
    id: 'yamashina-east-ridge',
    waypoints: [
      [35.008, 135.826],
      [34.992, 135.834],
      [34.974, 135.836],
      [34.956, 135.830],
    ],
    spacingM: 470,
    heightM: 40,
    aviationPaint: false,
  },
] as const;

export interface JapaneseStreetKitOptions {
  readonly tier?: number;
  readonly intersections?: readonly RoadIntersection[];
  readonly yieldSlice?: () => Promise<void>;
  /** Optional bounding box `[minX, minZ, maxX, maxZ]` for regional/local street-kit builds. */
  readonly bounds?: readonly [number, number, number, number];
  /** Include Kyoto perimeter skyline pylons (default true in Kyoto basin). */
  readonly includeSkylinePylons?: boolean;
  /** Optional OSM `street-meta.json.gz` payload for real turn-lane markings & pylon heights/voltages. */
  readonly streetMeta?: OsmStreetMeta | null;
  /** Include Kyoto Randen Sanjo-dori shared-road street-tram track inlay near KUAS (default true in Kyoto basin). */
  readonly includeRandenTracks?: boolean;
  /** Optional exact building-footprint predicate so poles, guardrails, signs & bike arrows never clip facades. */
  readonly isBuilding?: (x: number, z: number) => boolean;
}

export interface JapaneseStreetKitResult {
  readonly group: THREE.Group;
  readonly counts: {
    readonly poles: number;
    readonly wireSpans: number;
    readonly mirrors: number;
    readonly guardrails: number;
    readonly signs: number;
    readonly stencils: number;
    readonly bikeArrows: number;
    readonly randenTrackSegments: number;
    readonly pylons: number;
  };
  update(camPos: THREE.Vector3): void;
  setQualityTier(tier: number): void;
  setUserVisible(visible: boolean): void;
  dispose(): void;
}

const BASIN_LIMIT_M = 12_200;
const HIGH_ALT_HIDE_M = 260;
const HIGH_ALT_SHOW_M = 230;
const PYLON_CULL_DIST_M = 6_500;
const CAM_MOVE_THRESH_SQ = 12 * 12;
const ASYNC_SLICE_MS = 3;
const DECK_TOP_OFFSET = 0.135;

/**
 * Check whether `(x, z)` in Kyoto local metres belongs to an undergrounded utility corridor
 * (`無電柱化区間`) where concrete utility poles & overhead cables are intentionally omitted.
 */
export function isUndergroundedKyotoZone(x: number, z: number): boolean {
  if (isHistoricCobbleZone(x, z)) return true;
  // Shijo-dori (Karasuma <-> Gion/Omiya)
  if (Math.abs(z) < 58 && x >= -1150 && x <= 1750) return true;
  // Karasuma-dori (Kyoto Station <-> Imadegawa)
  if (Math.abs(x) < 58 && z >= -2200 && z <= 2150) return true;
  // Oike-dori (Nijo <-> Kamo River)
  if (Math.abs(z + 810) < 60 && x >= -1250 && x <= 1550) return true;
  // Kawaramachi-dori (Shichijo <-> Marutamachi)
  if (Math.abs(x - 965) < 58 && z >= -1650 && z <= 1400) return true;
  // Kyoto Station northern plaza & Shiokoji promenade
  if (x >= -360 && x <= 380 && z >= 1650 && z <= 2150) return true;
  return false;
}

function isKyotoHistoricCentralZone(x: number, z: number): boolean {
  if (isUndergroundedKyotoZone(x, z)) return true;
  return x * x + z * z < 2300 * 2300;
}

function shouldYieldSlice(sliceStart: number): boolean {
  const elapsed = performance.now() - sliceStart;
  return elapsed >= ASYNC_SLICE_MS || !hasFrameBudget(elapsed);
}

function safeGroundY(
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  x: number,
  z: number,
  ux: number,
  uz: number,
): { y: number; elevated: boolean } {
  const g = hf.height(x, z);
  const base = Number.isFinite(g) ? g : 0;
  if (!roadHeight) return { y: base, elevated: false };
  const rh = roadHeight(x, z, ux, uz);
  if (Number.isFinite(rh) && rh > base + 0.05) {
    return { y: rh, elevated: rh > base + 1.15 };
  }
  return { y: base, elevated: false };
}

function maxStencilGroundY(
  hf: HeightfieldRoadLike,
  roadHeight: RoadHeightFn | undefined,
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  hw: number,
  hl: number,
): number {
  const rx = uz;
  const rz = -ux;
  const s0 = safeGroundY(hf, roadHeight, cx, cz, ux, uz).y;
  const s1 = safeGroundY(hf, roadHeight, cx - rx * hw - ux * hl, cz - rz * hw - uz * hl, ux, uz).y;
  const s2 = safeGroundY(hf, roadHeight, cx - rx * hw + ux * hl, cz - rz * hw + uz * hl, ux, uz).y;
  const s3 = safeGroundY(hf, roadHeight, cx + rx * hw + ux * hl, cz + rz * hw + uz * hl, ux, uz).y;
  const s4 = safeGroundY(hf, roadHeight, cx + rx * hw - ux * hl, cz + rz * hw - uz * hl, ux, uz).y;
  return Math.max(s0, s1, s2, s3, s4);
}

function pickBlueSignCell(x: number, z: number, approachUx: number, approachUz: number): number {
  // Region-aware destination board selection in Kyoto local coordinates (origin Shijo-Karasuma; +X East, +Z South)
  if (x < -2200) return 1; // Uzumasa / Arashiyama / Route 9
  if (x > 2600) return 5; // Yamashina / Otsu
  if (z > 2400) return 4; // Fushimi / Uji / Osaka
  if (x > 950 && z > -400 && z < 1300) return 2; // Gion / Kiyomizu
  if (z < -600) return 3; // Gosho / Karasuma / Kitaoji
  // Direction-based tie-breaker in central Kyoto
  if (Math.abs(approachUz) > Math.abs(approachUx)) {
    return approachUz < 0 ? 0 : 3;
  }
  return approachUx < 0 ? 2 : 1;
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Golden-ratio coprime stride visiting every element [0..n-1] exactly once with uniform spatial distribution. */
function uniformStride(n: number): number {
  if (n <= 2) return 1;
  let step = Math.max(1, Math.round(n * 0.61803398875));
  while (gcd(step, n) !== 1) step = (step + 1) % n || 1;
  return step;
}

function cellHashKey(gx: number, gz: number): number {
  return (gx + 524288) * 1048576 + (gz + 524288);
}

/**
 * Pure deterministic placement planner for all 7 Japanese street realism layers.
 * Headless-safe & cooperatively sliced so unit tests can inspect exact placements without WebGL.
 */
export async function planJapaneseStreetKitAsync(
  hf: HeightfieldRoadLike,
  lines: readonly LineFeature[],
  roadHeight?: RoadHeightFn,
  options?: JapaneseStreetKitOptions,
): Promise<JapaneseStreetPlan> {
  const tier = options?.tier ?? 4;
  const budget = japaneseStreetBudgetForTier(tier);
  const yieldSlice = options?.yieldSlice ?? (() => yieldFrameWork(3));
  const bounds = options?.bounds;
  const includeSkylinePylons = options?.includeSkylinePylons ?? !bounds;
  const isBuilding = options?.isBuilding;

  if (budget.cullRadius <= 0) {
    return {
      poles: [],
      wireSpans: [],
      mirrors: [],
      guardrails: [],
      signs: [],
      stencils: [],
      bikeArrows: [],
      pylons: [],
      pylonWireSpans: [],
    };
  }

  let sliceStart = performance.now();
  const inBounds = (x: number, z: number): boolean => {
    if (bounds) {
      return x >= bounds[0] && x <= bounds[2] && z >= bounds[1] && z <= bounds[3];
    }
    return Math.abs(x) <= BASIN_LIMIT_M && Math.abs(z) <= BASIN_LIMIT_M;
  };

  // Reuse detected intersections when available, otherwise detect cooperatively (<= 3 ms slices)
  const intersections: readonly RoadIntersection[] =
    options?.intersections ?? (await detectRoadIntersectionsAsync(lines, hf, roadHeight, yieldSlice)).intersections;

  // Spatial lookup grid for intersection clearance
  const jCell = 32;
  const jGrid = new Map<number, RoadIntersection[]>();
  for (let i = 0; i < intersections.length; i++) {
    const j = intersections[i];
    if (!inBounds(j.x, j.z)) continue;
    const r = j.clearRadius + 6;
    const x0 = Math.floor((j.x - r) / jCell);
    const x1 = Math.floor((j.x + r) / jCell);
    const z0 = Math.floor((j.z - r) / jCell);
    const z1 = Math.floor((j.z + r) / jCell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const k = cellHashKey(cx, cz);
        let list = jGrid.get(k);
        if (!list) {
          list = [];
          jGrid.set(k, list);
        }
        list.push(j);
      }
    }
    if ((i & 127) === 127 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }

  const nearIntersection = (x: number, z: number, extra = 0): boolean => {
    const list = jGrid.get(cellHashKey(Math.floor(x / jCell), Math.floor(z / jCell)));
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const j = list[i];
      const rad = j.clearRadius + extra;
      if ((x - j.x) ** 2 + (z - j.z) ** 2 <= rad * rad) return true;
    }
    return false;
  };

  const poles: UtilityPolePlacement[] = [];
  const wireSpans: PowerWireSpan[] = [];
  const mirrors: MirrorPlacement[] = [];
  const guardrails: GuardrailPlacement[] = [];
  const signs: SignPlacement[] = [];
  const stencils: RoadStencilPlacement[] = [];
  const bikeArrows: BikeNavArrowPlacement[] = [];
  const pylons: SkylinePylonPlacement[] = [];
  const pylonWireSpans: PowerWireSpan[] = [];
  const activeStreetMeta = options?.streetMeta !== undefined ? options.streetMeta : (!options?.bounds ? getDefaultKyotoStreetMeta() : null);

  // Deduplication grids so poles/mirrors/signs/stencils never overlap at shared vertices
  const poleCells = new Set<number>();
  const mirrorCells = new Set<number>();
  const signCells = new Set<number>();
  const stencilCells = new Set<number>();
  const bikeArrowCells = new Set<number>();
  const railCells = new Set<number>();

  // 1. Intersection-driven placements: Blue Gantry Signs (`青看板`), Stop/40 Signs, Road Stencils (`止まれ/40/Arrows`), & Corner Mirrors
  // Use golden-ratio coprime stride so signs, stencils, and mirrors distribute evenly across all Kyoto districts & quality tiers
  const jLen = intersections.length;
  const jStride = uniformStride(jLen);
  for (let stepIdx = 0; stepIdx < jLen; stepIdx++) {
    const i = (stepIdx * jStride) % jLen;
    const j = intersections[i];
    if (!inBounds(j.x, j.z)) continue;
    for (let a = 0; a < j.arms.length; a++) {
      const arm = j.arms[a];
      const rx = arm.uz;
      const rz = -arm.ux;
      // Japanese left-hand side of approaching vehicles traveling in (-arm.ux, -arm.uz)
      const lx = -rx;
      const lz = -rz;
      // Facing approaching drivers (forward = -arm.u) -> Three.js +Z face normal looks along +arm.u
      const faceApproachYaw = Math.atan2(arm.ux, arm.uz);

      // (a) Overhead Blue Gantry Sign (`青看板`) on rank >= 3 major avenues
      if (arm.rank >= 3 && signs.length < budget.maxSigns) {
        const curbOff = arm.width * 0.5 + 0.85;
        const alongGantry = arm.setback + 11.5;
        const gx = j.x + arm.ux * alongGantry + lx * curbOff;
        const gz = j.z + arm.uz * alongGantry + lz * curbOff;
        const sk = cellHashKey(Math.floor(gx / 18), Math.floor(gz / 18));
        if (!signCells.has(sk) && !nearIntersection(gx, gz, -1.5)) {
          const surf = safeGroundY(hf, roadHeight, gx, gz, arm.ux, arm.uz);
          if (!surf.elevated) {
            signCells.add(sk);
            signs.push({
              kind: 'gantry',
              cellIndex: pickBlueSignCell(gx, gz, arm.ux, arm.uz),
              x: gx,
              y: surf.y,
              z: gz,
              yaw: faceApproachYaw,
              armLen: Math.min(4.6, arm.width * 0.28),
            });
          }
        }
      } else if (arm.rank === 2 && signs.length < budget.maxSigns) {
        // Regulatory `止まれ` or `40` sign on collector road approaches
        const curbOff = arm.width * 0.5 + 0.65;
        const alongReg = arm.setback + 4.8;
        const sx = j.x + arm.ux * alongReg + lx * curbOff;
        const sz = j.z + arm.uz * alongReg + lz * curbOff;
        const sk = cellHashKey(Math.floor(sx / 12), Math.floor(sz / 12));
        if (!signCells.has(sk)) {
          const surf = safeGroundY(hf, roadHeight, sx, sz, arm.ux, arm.uz);
          if (!surf.elevated) {
            signCells.add(sk);
            const isStop = hash1(((Math.round(sx) * 73856093) ^ (Math.round(sz) * 19349663)) | 0) < 0.55;
            signs.push({
              kind: isStop ? 'stop' : 'speed40',
              cellIndex: isStop ? 6 : 7,
              x: sx,
              y: surf.y,
              z: sz,
              yaw: faceApproachYaw,
              armLen: 0,
            });
          }
        }
      }

      // (b) Crisp painted road-surface stencils (`止まれ` / `40` / curved lane arrows `↑ ↱ ↰`)
      if (stencils.length < budget.maxStencils) {
        const stopAhead = arm.setback + 6.8;
        if (arm.rank >= 3) {
          // Multi-lane avenue: inner right-turn arrow `↱` + outer straight arrow `↑`
          const laneSpecs: readonly [number, number][] =
            arm.width >= 20
              ? [
                  [arm.width * 0.14, 3], // inner right-turn arrow
                  [arm.width * 0.30, 2], // middle straight arrow
                  [arm.width * 0.42, 5], // outer straight+left arrow
                ]
              : [
                  [arm.width * 0.16, 3], // inner right-turn arrow
                  [arm.width * 0.35, 2], // outer straight arrow
                ];
          for (let li = 0; li < laneSpecs.length && stencils.length < budget.maxStencils; li++) {
            const [latOff, fallbackCellIdx] = laneSpecs[li];
            const px = j.x + arm.ux * stopAhead + lx * latOff;
            const pz = j.z + arm.uz * stopAhead + lz * latOff;
            const stk = cellHashKey(Math.floor(px / 3), Math.floor(pz / 3));
            if (stencilCells.has(stk) || nearIntersection(px, pz, -2.5) || isHistoricCobbleZone(px, pz)) continue;
            const surf = safeGroundY(hf, roadHeight, px, pz, arm.ux, arm.uz);
            if (surf.elevated) continue;
            stencilCells.add(stk);
            // Outer-to-inner lane index (0 = curbside lane, increasing toward center) for OSM turn:lanes lookup
            const osmLaneIdx = laneSpecs.length - 1 - li;
            const osmCellIdx = resolveOsmTurnStencilCell(
              activeStreetMeta,
              px,
              pz,
              -arm.ux,
              -arm.uz,
              osmLaneIdx,
              28,
              laneSpecs.length,
            );
            const gMax = maxStencilGroundY(hf, roadHeight, px, pz, arm.ux, arm.uz, 0.85, 2.2);
            stencils.push({
              cellIndex: osmCellIdx ?? fallbackCellIdx,
              x: px,
              y: gMax + DECK_TOP_OFFSET + 0.06,
              z: pz,
              yaw: faceApproachYaw,
              width: 1.55,
              length: 4.1,
            });
          }
        } else if (arm.rank === 2) {
          // 2-lane collector: `止まれ` right before stop bar + `40` upstream
          const latOff = arm.width * 0.24;
          const tomareX = j.x + arm.ux * (arm.setback + 5.2) + lx * latOff;
          const tomareZ = j.z + arm.uz * (arm.setback + 5.2) + lz * latOff;
          const tk = cellHashKey(Math.floor(tomareX / 4), Math.floor(tomareZ / 4));
          if (!stencilCells.has(tk) && !isHistoricCobbleZone(tomareX, tomareZ)) {
            const surf = safeGroundY(hf, roadHeight, tomareX, tomareZ, arm.ux, arm.uz);
            if (!surf.elevated) {
              stencilCells.add(tk);
              const gMaxT = maxStencilGroundY(hf, roadHeight, tomareX, tomareZ, arm.ux, arm.uz, 0.95, 1.7);
              stencils.push({
                cellIndex: 0, // `止まれ`
                x: tomareX,
                y: gMaxT + DECK_TOP_OFFSET + 0.06,
                z: tomareZ,
                yaw: faceApproachYaw,
                width: 1.75,
                length: 3.1,
              });
            }
          }
          if (stencils.length < budget.maxStencils) {
            const s40X = j.x + arm.ux * (arm.setback + 12.2) + lx * latOff;
            const s40Z = j.z + arm.uz * (arm.setback + 12.2) + lz * latOff;
            const sk40 = cellHashKey(Math.floor(s40X / 5), Math.floor(s40Z / 5));
            if (!stencilCells.has(sk40) && !nearIntersection(s40X, s40Z, 1.0) && !isHistoricCobbleZone(s40X, s40Z)) {
              const surf40 = safeGroundY(hf, roadHeight, s40X, s40Z, arm.ux, arm.uz);
              if (!surf40.elevated) {
                stencilCells.add(sk40);
                const gMax40 = maxStencilGroundY(hf, roadHeight, s40X, s40Z, arm.ux, arm.uz, 0.9, 1.8);
                stencils.push({
                  cellIndex: 1, // `40`
                  x: s40X,
                  y: gMax40 + DECK_TOP_OFFSET + 0.06,
                  z: s40Z,
                  yaw: faceApproachYaw,
                  width: 1.65,
                  length: 3.4,
                });
              }
            }
          }
        }
      }

      // (c) Orange Convex Mirror (`カーブミラー`) at rank === 2 corners
      if (arm.rank === 2 && mirrors.length < budget.maxMirrors && (a & 1) === 0) {
        const mx = j.x + arm.ux * (arm.setback - 1.2) + rx * (arm.width * 0.5 + 0.75);
        const mz = j.z + arm.uz * (arm.setback - 1.2) + rz * (arm.width * 0.5 + 0.75);
        const mk = cellHashKey(Math.floor(mx / 16), Math.floor(mz / 16));
        if (!mirrorCells.has(mk)) {
          const surf = safeGroundY(hf, roadHeight, mx, mz, arm.ux, arm.uz);
          if (!surf.elevated) {
            mirrorCells.add(mk);
            mirrors.push({
              x: mx,
              y: surf.y,
              z: mz,
              yaw: Math.atan2(-arm.ux - rx, -arm.uz - rz),
            });
          }
        }
      }
    }

    if ((stepIdx & 63) === 63 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }

  // 2. Road-corridor placements: Utility Poles (`電柱`) + Catenary Wires (`架空電線`), Corner Mirrors, & Guardrails (`ガードレール`)
  const POLE_SPACING_M = 35;
  const GUARDRAIL_PANEL_M = 4.0;
  const lLen = lines.length;
  const lStride = uniformStride(lLen);

  for (let stepIdx = 0; stepIdx < lLen; stepIdx++) {
    const fIdx = (stepIdx * lStride) % lLen;
    const f = lines[fIdx];
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    const motorway = (f.attr >> 4) === 3;
    if (motorway || rank === 0 || rank >= VOXEL_ROAD_WIDTH.length) continue;

    const width = VOXEL_ROAD_WIDTH[rank];
    const halfW = width * 0.5;
    const pts = f.pts;
    if (pts.length < 4) continue;

    // Consistent side choice per street polyline for utility pole line
    const poleSide = hash1(fIdx * 131 + 17) < 0.5 ? 1 : -1;
    let poleAccum = 14 + hash1(fIdx * 53 + 3) * 14;
    let prevPole: UtilityPolePlacement | null = null;

    // Minor-road endpoint mirrors (residential T-junctions!)
    if (rank === 1 && mirrors.length < budget.maxMirrors) {
      const ex = pts[0];
      const ez = pts[1];
      const nx = pts[2];
      const nz = pts[3];
      const dLen = Math.hypot(nx - ex, nz - ez);
      if (dLen > 3 && inBounds(ex, ez)) {
        const ux = (nx - ex) / dLen;
        const uz = (nz - ez) / dLen;
        const mx = ex + ux * 2.5 - uz * (halfW + 0.65);
        const mz = ez + uz * 2.5 + ux * (halfW + 0.65);
        const mk = cellHashKey(Math.floor(mx / 22), Math.floor(mz / 22));
        if (!mirrorCells.has(mk) && hash1(fIdx * 71 + 9) < 0.38 && !isBuilding?.(mx, mz)) {
          const surf = safeGroundY(hf, roadHeight, mx, mz, ux, uz);
          if (!surf.elevated) {
            mirrorCells.add(mk);
            mirrors.push({
              x: mx,
              y: surf.y,
              z: mz,
              yaw: Math.atan2(ux + uz, uz - ux),
            });
          }
        }
      }
    }

    for (let i = 0; i < pts.length - 2; i += 2) {
      const ax = pts[i];
      const az = pts[i + 1];
      const bx = pts[i + 2];
      const bz = pts[i + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const segLen = Math.hypot(dx, dz);
      if (segLen < 2.0) continue;

      const ux = dx / segLen;
      const uz = dz / segLen;
      const rx = uz;
      const rz = -ux;
      const midX = 0.5 * (ax + bx);
      const midZ = 0.5 * (az + bz);
      if (!inBounds(midX, midZ)) {
        prevPole = null;
        continue;
      }

      // Measure clear road half-width lazily per side ONLY when a street element actually uses this segment
      let clearPosVal = NaN;
      let clearNegVal = NaN;
      const clearSideHalf = (sideSign: -1 | 1): number => {
        if (!isBuilding) return halfW;
        const cached = sideSign > 0 ? clearPosVal : clearNegVal;
        if (!Number.isNaN(cached)) return cached;
        const probeMax = halfW + 1.8;
        let hit = probeMax;
        for (const frac of [0.18, 0.5, 0.82]) {
          const sx = ax + dx * frac;
          const sz = az + dz * frac;
          for (let d = 2.0; d < hit; d += 1.0) {
            if (isBuilding(sx + rx * (sideSign * d), sz + rz * (sideSign * d))) {
              // Refine backward by 0.5 m for sub-metre accuracy at half the probe cost
              hit = d > 2.0 && isBuilding(sx + rx * (sideSign * (d - 0.5)), sz + rz * (sideSign * (d - 0.5))) ? d - 0.5 : d;
              break;
            }
          }
        }
        const res = Math.max(2.6, Math.min(halfW, hit - 0.55));
        if (sideSign > 0) clearPosVal = res;
        else clearNegVal = res;
        return res;
      };

      // (a) Concrete Utility Poles (`電柱`) + Catenary Power Lines (`架空電線`)
      const allowPoles =
        poles.length < budget.maxPoles &&
        (rank === 1 || rank === 2 || (rank === 3 && midX * midX + midZ * midZ > 3200 * 3200));

      if (allowPoles) {
        const poleHalf = clearSideHalf(poleSide > 0 ? 1 : -1);
        let s = poleAccum;
        while (s <= segLen && poles.length < budget.maxPoles) {
          const latPole = poleHalf + (rank >= 2 ? 1.15 : 0.65);
          const px = ax + ux * s + rx * (poleSide * latPole);
          const pz = az + uz * s + rz * (poleSide * latPole);

          if (!isUndergroundedKyotoZone(px, pz) && !nearIntersection(px, pz, 4.5) && !isBuilding?.(px, pz)) {
            const pk = cellHashKey(Math.floor(px / 18), Math.floor(pz / 18));
            if (!poleCells.has(pk)) {
              const surf = safeGroundY(hf, roadHeight, px, pz, ux, uz);
              if (!surf.elevated) {
                poleCells.add(pk);
                const poleYaw = Math.atan2(ux, uz);
                const hasTransformer = hash1(((Math.round(px) * 19349663) ^ (Math.round(pz) * 83492791)) | 0) < 0.28;
                const placed: UtilityPolePlacement = {
                  x: px,
                  y: surf.y,
                  z: pz,
                  yaw: poleYaw,
                  hasTransformer,
                };
                poles.push(placed);

                if (prevPole) {
                  const spanD = Math.hypot(placed.x - prevPole.x, placed.z - prevPole.z);
                  if (spanD >= 16 && spanD <= 48) {
                    const sag = Math.min(0.55, 0.14 + spanD * 0.0085);
                    wireSpans.push({
                      ax: prevPole.x,
                      ay: prevPole.y,
                      az: prevPole.z,
                      bx: placed.x,
                      by: placed.y,
                      bz: placed.z,
                      sag,
                      endIndex: poles.length - 1,
                    });
                  }
                }
                prevPole = placed;
              } else {
                prevPole = null;
              }
            }
          } else {
            prevPole = null;
          }
          s += POLE_SPACING_M;
        }
        poleAccum = s - segLen;
      }

      // (b) White W-Beam Guardrails (`ガードレール`) & Kyoto Bronze Guard-Pipes (`ガードパイプ`)
      if (rank >= 2 && segLen >= 16 && guardrails.length < budget.maxGuardrails) {
        const panelYaw = Math.atan2(ux, uz);
        const startOff = 6.0;
        const endOff = segLen - 6.0;
        for (const side of [-1, 1] as const) {
          // Leave clean pedestrian openings (~55% coverage on avenues, ~40% on rank-2 roads)
          const runSeed = hash1(((fIdx * 97 + i * 13 + (side > 0 ? 7 : 3)) | 0));
          if (runSeed > (rank >= 3 ? 0.58 : 0.42)) continue;
          const sideHalf = clearSideHalf(side);
          const latOff = side * (sideHalf + 0.42);
          for (let gAlong = startOff; gAlong + GUARDRAIL_PANEL_M <= endOff && guardrails.length < budget.maxGuardrails; gAlong += GUARDRAIL_PANEL_M) {
            const gx = ax + ux * (gAlong + GUARDRAIL_PANEL_M * 0.5) + rx * latOff;
            const gz = az + uz * (gAlong + GUARDRAIL_PANEL_M * 0.5) + rz * latOff;
            if (nearIntersection(gx, gz, 5.0) || isBuilding?.(gx, gz)) continue;
            const rk = cellHashKey(Math.floor(gx / 3.5), Math.floor(gz / 3.5));
            if (railCells.has(rk)) continue;
            const surf = safeGroundY(hf, roadHeight, gx, gz, ux, uz);
            if (surf.elevated) continue;
            railCells.add(rk);
            guardrails.push({
              x: gx,
              y: surf.y + DECK_TOP_OFFSET,
              z: gz,
              yaw: panelYaw,
              length: GUARDRAIL_PANEL_M,
              style: isKyotoHistoricCentralZone(gx, gz) ? 1 : 0,
            });
          }
        }
      }

      // (c) Japanese Blue Bicycle Navigation Arrows (`自転車ナビマーク`) on wide Kyoto avenue left curb lanes
      if (rank >= 3 && segLen >= 22 && bikeArrows.length < budget.maxBikeArrows) {
        for (const dirSign of [1, -1] as const) {
          // In right-handed Y-up Kyoto coords (+X east, +Z south), (rx, rz) = (uz, -ux) is ALREADY 90 deg CCW
          // (LEFT) of +(ux, uz). Thus left-hand traffic traveling along +dirSign*(ux, uz) hugs +dirSign*(rx, rz).
          const laneHalf = clearSideHalf(dirSign);
          if (laneHalf < 3.4) continue;
          const curbInset = Math.max(2.2, laneHalf - 1.15);
          const bxOff = dirSign * rx * curbInset;
          const bzOff = dirSign * rz * curbInset;
          const arrowYaw = Math.atan2(-dirSign * ux, -dirSign * uz);
          for (let bAlong = 14; bAlong <= segLen - 14 && bikeArrows.length < budget.maxBikeArrows; bAlong += 46) {
            const bx2 = ax + ux * bAlong + bxOff;
            const bz2 = az + uz * bAlong + bzOff;
            if (nearIntersection(bx2, bz2, 6.0) || isHistoricCobbleZone(bx2, bz2) || isBuilding?.(bx2, bz2)) continue;
            const bk = cellHashKey(Math.floor(bx2 / 14), Math.floor(bz2 / 14));
            if (bikeArrowCells.has(bk)) continue;
            const surf = safeGroundY(hf, roadHeight, bx2, bz2, ux, uz);
            if (surf.elevated) continue;
            bikeArrowCells.add(bk);
            const gMaxB = maxStencilGroundY(hf, roadHeight, bx2, bz2, ux, uz, Math.min(6.5, laneHalf), 4.5);
            bikeArrows.push({
              x: bx2,
              y: gMaxB + DECK_TOP_OFFSET + 0.085,
              z: bz2,
              yaw: arrowYaw,
            });
          }
        }
      }
    }

    if ((stepIdx & 127) === 127 && shouldYieldSlice(sliceStart)) {
      await yieldSlice();
      sliceStart = performance.now();
    }
  }

  // 3. Skyline Steel Lattice Transmission Towers (`送電鉄塔`) along Kyoto basin perimeter corridors
  if (includeSkylinePylons && budget.maxPylons > 0) {
    for (let cIdx = 0; cIdx < SKYLINE_PYLON_CORRIDORS.length && pylons.length < budget.maxPylons; cIdx++) {
      const corridor = SKYLINE_PYLON_CORRIDORS[cIdx];
      const localPts = corridor.waypoints.map(([lat, lon]) => toLocal(lat, lon));
      let prevPylon: SkylinePylonPlacement | null = null;

      for (let w = 0; w < localPts.length - 1 && pylons.length < budget.maxPylons; w++) {
        const a = localPts[w];
        const b = localPts[w + 1];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 100) continue;
        const steps = Math.max(1, Math.round(len / corridor.spacingM));
        const yaw = Math.atan2(dx, dz);
        for (let k = w === 0 ? 0 : 1; k <= steps && pylons.length < budget.maxPylons; k++) {
          const t = k / steps;
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          // Sample 4 base footprint corners (+/- 5.2 m) so downhill legs stay rooted on steep Nishiyama/Yamashina ridges
          const g0 = hf.height(px, pz);
          if (!Number.isFinite(g0)) continue;
          const footR = corridor.heightM * 0.12;
          const corners = [
            hf.height(px - footR, pz - footR),
            hf.height(px + footR, pz - footR),
            hf.height(px + footR, pz + footR),
            hf.height(px - footR, pz + footR),
          ];
          let minCornerY = g0;
          for (let ci = 0; ci < 4; ci++) {
            if (Number.isFinite(corners[ci]) && corners[ci] < minCornerY) minCornerY = corners[ci];
          }
          const baseY = Math.min(g0, minCornerY + 0.6);
          // Enrich height & aviation striping from OSM street-meta pylons when a surveyed tower matches within 45 m
          let pylonH = corridor.heightM;
          let aviation = corridor.aviationPaint && (k & 1) === 0;
          if (activeStreetMeta && activeStreetMeta.pylons.length > 0) {
            for (let pi = 0; pi < activeStreetMeta.pylons.length; pi++) {
              const op = activeStreetMeta.pylons[pi];
              const pd2 = (op.x - px) * (op.x - px) + (op.z - pz) * (op.z - pz);
              if (pd2 <= 45 * 45) {
                pylonH = op.h;
                aviation = op.kv >= 154;
                break;
              }
            }
          }
          const placed: SkylinePylonPlacement = {
            x: px,
            y: baseY,
            z: pz,
            yaw,
            height: pylonH,
            aviationPaint: aviation,
            corridorIndex: cIdx,
          };
          pylons.push(placed);
          if (prevPylon) {
            const spanD = Math.hypot(placed.x - prevPylon.x, placed.z - prevPylon.z);
            if (spanD >= 150 && spanD <= 900) {
              pylonWireSpans.push({
                ax: prevPylon.x,
                ay: prevPylon.y,
                az: prevPylon.z,
                bx: placed.x,
                by: placed.y,
                bz: placed.z,
                sag: Math.min(11, spanD * 0.017),
                endIndex: pylons.length - 1,
                towerHeight: pylonH,
              });
            }
          }
          prevPylon = placed;
        }
      }
    }
  }

  return {
    poles,
    wireSpans,
    mirrors,
    guardrails,
    signs,
    stencils,
    bikeArrows,
    pylons,
    pylonWireSpans,
  };
}

/* ---------- Procedural Multi-Part Vertex-Colored Geometries ---------- */

function paintGeo(
  geo: THREE.BufferGeometry,
  rgb: readonly [number, number, number],
  tx = 0,
  ty = 0,
  tz = 0,
  rx = 0,
  ry = 0,
  rz = 0,
  meta = 0,
): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (rx || ry || rz) {
    g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz)));
  }
  if (tx || ty || tz) g.translate(tx, ty, tz);
  const count = g.getAttribute('position').count;
  const cols = new Float32Array(count * 3);
  const metas = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    cols[i * 3] = rgb[0];
    cols[i * 3 + 1] = rgb[1];
    cols[i * 3 + 2] = rgb[2];
    metas[i] = meta;
  }
  g.setAttribute('aColor', new THREE.BufferAttribute(cols, 3));
  g.setAttribute('aMeta', new THREE.BufferAttribute(metas, 1));
  // Strip uv so mergeGeometries never fails if cylinder/box attributes diverge
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  return g;
}

function createUtilityPoleGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const concrete: [number, number, number] = [0.46, 0.47, 0.46];
  const darkWrap: [number, number, number] = [0.05, 0.055, 0.06];
  const yellowReflect: [number, number, number] = [0.78, 0.62, 0.05];
  const steel: [number, number, number] = [0.34, 0.37, 0.40];
  const ceramic: [number, number, number] = [0.76, 0.78, 0.80];

  // Tapered concrete pole shaft (9.6 m tall, radius 0.165 m base -> 0.105 m top; r(y) = 0.165 - 0.00625 * y)
  parts.push(paintGeo(new THREE.CylinderGeometry(0.105, 0.165, 9.6, 5, 1, false), concrete, 0, 4.8, 0));

  // Iconic Japanese black-and-yellow reflector hazard wrap (`電柱注意帯`) strictly outside r(y) by +0.014 m (openEnded sleeves)
  const poleR = (y: number) => 0.165 - 0.00625 * y + 0.014;
  const wrapBands: readonly [number, number, boolean][] = [
    [0.88, 1.12, true],
    [1.12, 1.36, false],
    [1.36, 1.60, true],
    [1.60, 1.84, false],
    [1.84, 2.06, true],
  ];
  for (let i = 0; i < wrapBands.length; i++) {
    const [y0, y1, isYellow] = wrapBands[i];
    parts.push(
      paintGeo(
        new THREE.CylinderGeometry(poleR(y1), poleR(y0), y1 - y0, 5, 1, true),
        isYellow ? yellowReflect : darkWrap,
        0,
        (y0 + y1) * 0.5,
        0,
        0,
        0,
        0,
        isYellow ? 0.35 : 0,
      ),
    );
  }

  // Two galvanized steel horizontal cross-arms (`腕金`) + white ceramic insulators
  for (const armY of [8.25, 9.05]) {
    parts.push(paintGeo(new THREE.BoxGeometry(1.68, 0.085, 0.09), steel, 0, armY, 0));
    parts.push(paintGeo(new THREE.BoxGeometry(0.055, 0.58, 0.055), steel, -0.40, armY - 0.25, 0, 0, 0, -0.78));
    parts.push(paintGeo(new THREE.BoxGeometry(0.055, 0.58, 0.055), steel, 0.40, armY - 0.25, 0, 0, 0, 0.78));
    for (const ix of [-0.72, 0.72]) {
      parts.push(paintGeo(new THREE.BoxGeometry(0.09, 0.14, 0.09), ceramic, ix, armY + 0.10, 0));
    }
  }
  // Lower telecom bracket at 6.5 m
  parts.push(paintGeo(new THREE.BoxGeometry(0.95, 0.065, 0.065), steel, 0, 6.55, 0));

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i].dispose();
  return merged!;
}

function createTransformerGeometry(): THREE.BufferGeometry {
  const drum = paintGeo(new THREE.CylinderGeometry(0.24, 0.24, 0.78, 8, 1), [0.42, 0.45, 0.48], 0.34, 7.15, 0);
  const bracket = paintGeo(new THREE.BoxGeometry(0.32, 0.08, 0.14), [0.28, 0.30, 0.32], 0.18, 7.25, 0);
  const merged = mergeGeometries([drum, bracket], false);
  drum.dispose();
  bracket.dispose();
  return merged!;
}

function createConvexMirrorGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const postCol: [number, number, number] = [0.64, 0.67, 0.70];
  const orangeHood: [number, number, number] = [0.88, 0.24, 0.03];
  const mirrorSilver: [number, number, number] = [0.76, 0.80, 0.84];
  const whiteBand: [number, number, number] = [0.90, 0.90, 0.88];

  // Slim galvanized pole (3.15 m) with orange/white reflector collar
  parts.push(paintGeo(new THREE.CylinderGeometry(0.045, 0.052, 3.15, 6, 1), postCol, 0, 1.575, 0));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.056, 0.056, 0.22, 6, 1), orangeHood, 0, 1.35, 0, 0, 0, 0, 0.3));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.056, 0.056, 0.22, 6, 1), whiteBand, 0, 1.57, 0, 0, 0, 0, 0.3));
  // Circular bright-orange safety hood & reflective convex dish facing +Z (meta = 1.0 -> mirror Fresnel sheen!)
  parts.push(paintGeo(new THREE.CylinderGeometry(0.42, 0.44, 0.12, 12, 1), orangeHood, 0, 2.92, 0.06, Math.PI * 0.5, 0, 0));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.36, 0.36, 0.05, 12, 1), mirrorSilver, 0, 2.92, 0.11, Math.PI * 0.5, 0, 0, 1.0));
  // Little top visor shield over mirror hood
  parts.push(paintGeo(new THREE.BoxGeometry(0.68, 0.05, 0.20), orangeHood, 0, 3.30, 0.13));

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i].dispose();
  return merged!;
}

function createGuardrailGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const beamWhite: [number, number, number] = [0.76, 0.77, 0.78];
  const postGrey: [number, number, number] = [0.54, 0.56, 0.59];
  const reflectorAmber: [number, number, number] = [0.84, 0.48, 0.05];

  // Unit 4.0 m guardrail segment centered at origin along +Z (-2..+2), height 0.78 m
  // Posts extend -0.32 m below local y=0 so they always remain grounded on sloped road shoulders
  parts.push(paintGeo(new THREE.BoxGeometry(0.09, 0.15, 3.96), beamWhite, 0, 0.66, 0, 0, 0, 0, 0.5));
  parts.push(paintGeo(new THREE.BoxGeometry(0.07, 0.12, 3.96), beamWhite, 0, 0.48, 0, 0, 0, 0, 0.5));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.048, 0.052, 1.10, 5, 1, true), postGrey, 0, 0.23, -1.35, 0, 0, 0, 0.5));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.048, 0.052, 1.10, 5, 1, true), postGrey, 0, 0.23, 1.35, 0, 0, 0, 0.5));
  parts.push(paintGeo(new THREE.BoxGeometry(0.07, 0.07, 0.07), reflectorAmber, 0, 0.81, 0, 0, 0, 0, 0.35));

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i].dispose();
  return merged!;
}

function createGantryPoleGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const galv: [number, number, number] = [0.54, 0.57, 0.60];
  // Vertical pole (height 1.0 unit, scaled per instance) + horizontal cantilever stub
  parts.push(paintGeo(new THREE.CylinderGeometry(0.10, 0.13, 1.0, 7, 1), galv, 0, 0.5, 0));
  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i].dispose();
  return merged!;
}

/** Build a crisp 4-leg tapered steel lattice transmission tower (`送電鉄塔`) normalized to height = 1.0 (scaled to ~42 m). */
function createSkylinePylonGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const galvSteel: [number, number, number] = [0.46, 0.49, 0.52];
  const darkSteel: [number, number, number] = [0.34, 0.37, 0.40];
  const insulator: [number, number, number] = [0.76, 0.79, 0.82];

  const addStrut = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    thickness: number,
    rgb: readonly [number, number, number],
    meta = 0,
  ) => {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    const g = new THREE.BoxGeometry(thickness, len, thickness).toNonIndexed();
    const dir = new THREE.Vector3(dx / len, dy / len, dz / len);
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const mat = new THREE.Matrix4().compose(
      new THREE.Vector3((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5),
      quat,
      new THREE.Vector3(1, 1, 1),
    );
    g.applyMatrix4(mat);
    parts.push(paintGeo(g, rgb, 0, 0, 0, 0, 0, 0, meta));
    g.dispose();
  };

  // Normalized tower height = 1.0 (scaled by ~42 m -> base width ~10 m, top width ~1.8 m)
  // Legs extend down to -0.10 (-4.2 m) so downhill corners stay rooted cleanly on steep ridge slopes
  const tiers: readonly [number, number][] = [
    [-0.10, 0.135],
    [0.0, 0.12],
    [0.28, 0.078],
    [0.56, 0.048],
    [0.82, 0.029],
    [1.0, 0.008],
  ];

  // 4 corner legs + horizontal rings + single alternating lattice diagonal per face (crisp & lean)
  for (let t = 0; t < tiers.length - 1; t++) {
    const [y0, r0] = tiers[t];
    const [y1, r1] = tiers[t + 1];
    const bandMeta = t % 2 === 1 ? 0.8 : 0.2; // enables alternating red/white aviation paint per tier!
    const c0: readonly [number, number][] = [[-r0, -r0], [r0, -r0], [r0, r0], [-r0, r0]];
    const c1: readonly [number, number][] = [[-r1, -r1], [r1, -r1], [r1, r1], [-r1, r1]];
    for (let k = 0; k < 4; k++) {
      const kn = (k + 1) & 3;
      addStrut(c0[k][0], y0, c0[k][1], c1[k][0], y1, c1[k][1], 0.013, galvSteel, bandMeta);
      if (t >= 1) {
        addStrut(c1[k][0], y1, c1[k][1], c1[kn][0], y1, c1[kn][1], 0.008, darkSteel, bandMeta);
        if (((t + k) & 1) === 0) {
          addStrut(c0[k][0], y0, c0[k][1], c1[kn][0], y1, c1[kn][1], 0.008, darkSteel, bandMeta);
        } else {
          addStrut(c0[kn][0], y0, c0[kn][1], c1[k][0], y1, c1[k][1], 0.008, darkSteel, bandMeta);
        }
      }
    }
  }

  // 3 tiers of wide horizontal insulator cross-arms (left & right along +/-X)
  const arms: readonly [number, number, number][] = [
    [0.64, 0.22, 0.044],
    [0.77, 0.25, 0.034],
    [0.89, 0.19, 0.026],
  ];
  for (let a = 0; a < arms.length; a++) {
    const [ay, span, bodyR] = arms[a];
    const armMeta = a % 2 === 0 ? 0.8 : 0.2;
    for (const side of [-1, 1] as const) {
      const tipX = side * span;
      addStrut(side * bodyR, ay, -bodyR, tipX, ay + 0.01, 0, 0.009, galvSteel, armMeta);
      addStrut(side * bodyR, ay, bodyR, tipX, ay + 0.01, 0, 0.009, galvSteel, armMeta);
      addStrut(side * bodyR, ay + 0.045, 0, tipX, ay + 0.01, 0, 0.008, darkSteel, armMeta);
      // Hanging ceramic insulator string at arm tip
      addStrut(tipX, ay + 0.01, 0, tipX, ay - 0.045, 0, 0.011, insulator, 0);
    }
  }

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i].dispose();
  return merged!;
}

/** Build thin double-sided ribbon catenary wire geometry + endpoint prefix index table for tier draw-range trimming. */
function buildCatenaryWireGeometry(
  spans: readonly PowerWireSpan[],
  strands: readonly { readonly dy: number; readonly lat: number; readonly halfWidth: number; readonly scaleWithTower?: boolean }[],
  endpointCount: number,
  segmentsPerSpan = 6,
): { geometry: THREE.BufferGeometry; indexPrefixByEndpoint: Uint32Array } {
  const quadCount = spans.length * strands.length * segmentsPerSpan;
  const positions = new Float32Array(quadCount * 4 * 3);
  const indices = new Uint32Array(quadCount * 6);
  const indexPrefixByEndpoint = new Uint32Array(endpointCount + 1);
  let vOff = 0;
  let iOff = 0;
  let vBase = 0;
  let lastEp = 0;

  for (let s = 0; s < spans.length; s++) {
    const sp = spans[s];
    const ep = Math.max(lastEp, Math.min(endpointCount - 1, sp.endIndex));
    while (lastEp <= ep) {
      indexPrefixByEndpoint[lastEp] = iOff;
      lastEp++;
    }
    const dx = sp.bx - sp.ax;
    const dz = sp.bz - sp.az;
    const hLen = Math.hypot(dx, dz);
    if (hLen < 1e-3) {
      indexPrefixByEndpoint[ep + 1] = iOff;
      continue;
    }
    const rx = dz / hLen;
    const rz = -dx / hLen;
    const hScale = sp.towerHeight ?? 1.0;

    for (let st = 0; st < strands.length; st++) {
      const strand = strands[st];
      const dy = strand.scaleWithTower ? strand.dy * hScale : strand.dy;
      const lat = strand.scaleWithTower ? strand.lat * hScale : strand.lat;
      const halfWidth = strand.halfWidth;
      const ox = rx * lat;
      const oz = rz * lat;
      for (let k = 0; k < segmentsPerSpan; k++) {
        const t0 = k / segmentsPerSpan;
        const t1 = (k + 1) / segmentsPerSpan;
        const sag0 = 4 * sp.sag * t0 * (1 - t0);
        const sag1 = 4 * sp.sag * t1 * (1 - t1);

        const p0x = sp.ax + dx * t0 + ox;
        const p0y = sp.ay + (sp.by - sp.ay) * t0 + dy - sag0;
        const p0z = sp.az + dz * t0 + oz;

        const p1x = sp.ax + dx * t1 + ox;
        const p1y = sp.ay + (sp.by - sp.ay) * t1 + dy - sag1;
        const p1z = sp.az + dz * t1 + oz;

        positions[vOff++] = p0x; positions[vOff++] = p0y - halfWidth; positions[vOff++] = p0z;
        positions[vOff++] = p1x; positions[vOff++] = p1y - halfWidth; positions[vOff++] = p1z;
        positions[vOff++] = p1x; positions[vOff++] = p1y + halfWidth; positions[vOff++] = p1z;
        positions[vOff++] = p0x; positions[vOff++] = p0y + halfWidth; positions[vOff++] = p0z;

        indices[iOff++] = vBase;
        indices[iOff++] = vBase + 1;
        indices[iOff++] = vBase + 2;
        indices[iOff++] = vBase;
        indices[iOff++] = vBase + 2;
        indices[iOff++] = vBase + 3;
        vBase += 4;
      }
    }
    indexPrefixByEndpoint[ep + 1] = iOff;
  }
  while (lastEp <= endpointCount) {
    indexPrefixByEndpoint[lastEp++] = iOff;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions.subarray(0, vOff), 3));
  geometry.setIndex(new THREE.BufferAttribute(indices.subarray(0, iOff), 1));
  geometry.computeBoundingSphere();
  return { geometry, indexPrefixByEndpoint };
}

/* ---------- Procedural High-DPI Japanese Sign & Road Stencil Canvas Atlases ---------- */

export function createStreetSignAtlasTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([18, 92, 168, 255, 220, 40, 32, 255, 240, 240, 240, 255, 18, 92, 168, 255]), 2, 2, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([18, 92, 168, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const cw = 256;
  const ch = 256;
  const fontStack = '"Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif';

  for (let i = 0; i < STREET_SIGN_ATLAS_CELLS.length; i++) {
    const cell = STREET_SIGN_ATLAS_CELLS[i];
    const x0 = cell.col * cw;
    const y0 = cell.row * ch;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, cw, ch);
    ctx.clip();

    if (cell.kind === 'blueGantry') {
      // Classic Japanese MLIT highway directional blue sign (`青看板`)
      ctx.fillStyle = '#0c56a6';
      ctx.fillRect(x0, y0, cw, ch);
      ctx.strokeStyle = '#f6f8fa';
      ctx.lineWidth = 7;
      ctx.strokeRect(x0 + 12, y0 + 14, cw - 24, ch - 28);

      // Straight-ahead destination label + upward arrow
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 26px ${fontStack}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(cell.topLabel, x0 + cw * 0.5, y0 + 48);

      // Route shield (Japanese "onigiri" national route badge)
      if (cell.routeNum) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(x0 + cw * 0.5, y0 + 96, 20, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0c56a6';
        ctx.beginPath();
        ctx.arc(x0 + cw * 0.5, y0 + 96, 16, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 18px sans-serif';
        ctx.fillText(cell.routeNum, x0 + cw * 0.5, y0 + 97);
      }

      // Crisp T-junction white directional route arrow diagram
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x0 + cw * 0.5, y0 + 220);
      ctx.lineTo(x0 + cw * 0.5, y0 + 126);
      ctx.moveTo(x0 + 52, y0 + 168);
      ctx.lineTo(x0 + cw - 52, y0 + 168);
      ctx.stroke();

      // Arrowheads (top, left, right)
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(x0 + cw * 0.5, y0 + 114);
      ctx.lineTo(x0 + cw * 0.5 - 12, y0 + 132);
      ctx.lineTo(x0 + cw * 0.5 + 12, y0 + 132);
      ctx.closePath();
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(x0 + 36, y0 + 168);
      ctx.lineTo(x0 + 56, y0 + 156);
      ctx.lineTo(x0 + 56, y0 + 180);
      ctx.closePath();
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(x0 + cw - 36, y0 + 168);
      ctx.lineTo(x0 + cw - 56, y0 + 156);
      ctx.lineTo(x0 + cw - 56, y0 + 180);
      ctx.closePath();
      ctx.fill();

      // Left & Right cross-street destination names
      ctx.font = `700 20px ${fontStack}`;
      ctx.textAlign = 'left';
      ctx.fillText(cell.leftLabel, x0 + 24, y0 + 206);
      ctx.textAlign = 'right';
      ctx.fillText(cell.rightLabel, x0 + cw - 24, y0 + 206);
    } else if (cell.kind === 'stop') {
      // Iconic Japanese inverted red triangle `止まれ` sign
      ctx.clearRect(x0, y0, cw, ch);
      ctx.fillStyle = '#d32323';
      ctx.beginPath();
      ctx.moveTo(x0 + 18, y0 + 26);
      ctx.lineTo(x0 + cw - 18, y0 + 26);
      ctx.lineTo(x0 + cw * 0.5, y0 + ch - 20);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 10;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = `800 54px ${fontStack}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('止まれ', x0 + cw * 0.5, y0 + 88);
      ctx.font = '800 26px sans-serif';
      ctx.fillText('STOP', x0 + cw * 0.5, y0 + 146);
    } else {
      // Classic Japanese circular `40` speed limit sign (red outer ring, white face, dark blue numerals)
      ctx.clearRect(x0, y0, cw, ch);
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x0 + cw * 0.5, y0 + ch * 0.5, 108, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#d52525';
      ctx.lineWidth = 24;
      ctx.beginPath();
      ctx.arc(x0 + cw * 0.5, y0 + ch * 0.5, 94, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#0f3668';
      ctx.font = '800 92px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('40', x0 + cw * 0.5, y0 + ch * 0.5 + 4);
    }

    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export function createRoadStencilAtlasTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([240, 240, 236, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([240, 240, 236, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  ctx.clearRect(0, 0, 512, 256);
  const cw = 128;
  const ch = 128;
  const paint = 'rgba(238, 240, 235, 0.92)';
  const fontStack = '"Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif';

  const drawCell = (col: number, row: number, fn: (cx: number, cy: number, x0: number, y0: number) => void) => {
    const x0 = col * cw;
    const y0 = row * ch;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, cw, ch);
    ctx.clip();
    ctx.fillStyle = paint;
    ctx.strokeStyle = paint;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    fn(x0 + cw * 0.5, y0 + ch * 0.5, x0, y0);
    ctx.restore();
  };

  // Cell 0: `止まれ` painted road stencil (vertical elongated Japanese asphalt typography)
  drawCell(0, 0, (cx, _cy, _x0, y0) => {
    ctx.save();
    ctx.translate(cx, y0 + 64);
    ctx.scale(0.88, 1.18);
    ctx.font = `900 32px ${fontStack}`;
    ctx.fillText('止', 0, -28);
    ctx.fillText('ま', 0, 2);
    ctx.fillText('れ', 0, 32);
    ctx.restore();
  });

  // Cell 1: `40` speed limit road stencil
  drawCell(1, 0, (cx, cy) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(0.82, 1.38);
    ctx.font = '900 62px sans-serif';
    ctx.fillText('40', 0, 2);
    ctx.restore();
  });

  // Cell 2: Straight lane arrow `↑`
  drawCell(2, 0, (cx, _cy, _x0, y0) => {
    ctx.fillRect(cx - 8, y0 + 44, 16, 70);
    ctx.beginPath();
    ctx.moveTo(cx, y0 + 12);
    ctx.lineTo(cx - 26, y0 + 50);
    ctx.lineTo(cx + 26, y0 + 50);
    ctx.closePath();
    ctx.fill();
  });

  // Cell 3: Right-turn arrow `↱`
  drawCell(3, 0, (cx, _cy, _x0, y0) => {
    ctx.lineWidth = 14;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(cx - 14, y0 + 114);
    ctx.lineTo(cx - 14, y0 + 58);
    ctx.quadraticCurveTo(cx - 14, y0 + 36, cx + 12, y0 + 36);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx + 40, y0 + 36);
    ctx.lineTo(cx + 8, y0 + 16);
    ctx.lineTo(cx + 8, y0 + 56);
    ctx.closePath();
    ctx.fill();
  });

  // Cell 4: Left-turn arrow `↰`
  drawCell(0, 1, (cx, _cy, _x0, y0) => {
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.moveTo(cx + 14, y0 + 114);
    ctx.lineTo(cx + 14, y0 + 58);
    ctx.quadraticCurveTo(cx + 14, y0 + 36, cx - 12, y0 + 36);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 40, y0 + 36);
    ctx.lineTo(cx - 8, y0 + 16);
    ctx.lineTo(cx - 8, y0 + 56);
    ctx.closePath();
    ctx.fill();
  });

  // Cell 5: Straight + Left combo arrow
  drawCell(1, 1, (cx, _cy, _x0, y0) => {
    ctx.fillRect(cx + 4, y0 + 42, 14, 72);
    ctx.beginPath();
    ctx.moveTo(cx + 11, y0 + 12);
    ctx.lineTo(cx - 11, y0 + 48);
    ctx.lineTo(cx + 33, y0 + 48);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(cx + 10, y0 + 82);
    ctx.quadraticCurveTo(cx + 10, y0 + 60, cx - 16, y0 + 60);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 42, y0 + 60);
    ctx.lineTo(cx - 14, y0 + 44);
    ctx.lineTo(cx - 14, y0 + 76);
    ctx.closePath();
    ctx.fill();
  });

  // Cell 6: `前方信号`
  drawCell(2, 1, (cx, _cy, _x0, y0) => {
    ctx.font = `900 26px ${fontStack}`;
    ctx.fillText('前', cx, y0 + 22);
    ctx.fillText('方', cx, y0 + 49);
    ctx.fillText('信', cx, y0 + 76);
    ctx.fillText('号', cx, y0 + 104);
  });

  // Cell 7: `徐行`
  drawCell(3, 1, (cx, _cy, _x0, y0) => {
    ctx.font = `900 42px ${fontStack}`;
    ctx.fillText('徐', cx, y0 + 40);
    ctx.fillText('行', cx, y0 + 90);
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural official Japanese MLIT blue bicycle navigation arrow (`自転車ナビマーク`):
 * cobalt blue (#1472c8) directional chevron + bicycle pictogram with crisp white outer border.
 */
export function createBikeNavArrowTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([20, 114, 200, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([20, 114, 200, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  ctx.clearRect(0, 0, 128, 256);
  const cx = 64;

  // Forward chevron arrow (`^`) at top half
  const drawChevron = (color: string, pad: number) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx, 16 - pad);
    ctx.lineTo(108 + pad, 82 + pad * 0.5);
    ctx.lineTo(86 + pad * 0.3, 82 + pad * 0.5);
    ctx.lineTo(86 + pad * 0.3, 108 + pad);
    ctx.lineTo(42 - pad * 0.3, 108 + pad);
    ctx.lineTo(42 - pad * 0.3, 82 + pad * 0.5);
    ctx.lineTo(20 - pad, 82 + pad * 0.5);
    ctx.closePath();
    ctx.fill();
  };
  drawChevron('rgba(244, 247, 250, 0.94)', 5);
  drawChevron('rgba(20, 114, 200, 0.96)', 0);

  // Stylized white-bordered MLIT blue bicycle icon at bottom half
  const drawBike = (strokeColor: string, lw: number) => {
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // Rear & front wheels
    ctx.beginPath();
    ctx.arc(36, 204, 19, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(92, 204, 19, 0, Math.PI * 2);
    ctx.stroke();
    // Diamond frame + handlebars + saddle
    ctx.beginPath();
    ctx.moveTo(36, 204);
    ctx.lineTo(58, 174);
    ctx.lineTo(82, 174);
    ctx.lineTo(64, 204);
    ctx.closePath();
    ctx.moveTo(92, 204);
    ctx.lineTo(78, 158);
    ctx.lineTo(92, 154);
    ctx.moveTo(52, 166);
    ctx.lineTo(64, 166);
    ctx.stroke();
  };
  drawBike('rgba(244, 247, 250, 0.92)', 13);
  drawBike('rgba(20, 114, 200, 0.96)', 7);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Build inlaid twin grooved steel street-tram tracks + dark paving stone tramway bed + Japanese
 * yellow safety borders along Kyoto's real Sanjo-dori Randen Arashiyama Line shared-road section
 * (`嵐電 併用軌道`), with per-segment `aAnchor` for atomic GPU distance culling (zero stretched shards).
 */
export function buildRandenTramTrackGeometry(
  hf: HeightfieldRoadLike,
  roadHeight?: RoadHeightFn,
  polyline: readonly (readonly [number, number])[] = RANDEN_SANJO_SHARED_TRACK,
): { geometry: THREE.BufferGeometry; segmentCount: number } {
  const positions: number[] = [];
  const anchors: number[] = [];
  const colors: number[] = [];
  const metas: number[] = [];
  const indices: number[] = [];
  let vOff = 0;
  let segmentCount = 0;

  // Dual standard-gauge (1.435 m) tracks centered at +/-1.55 m inside Sanjo-dori (clears +0.135 m asphalt deck cleanly)
  const strips: readonly { offset: number; halfW: number; yLift: number; rgb: readonly [number, number, number]; meta: number }[] = [
    // Recessed dark granite paving stone shared-tramway bed
    { offset: 0.0, halfW: 2.52, yLift: 0.082, rgb: [0.16, 0.165, 0.175], meta: 0.0 },
    // 4 brushed grooved steel street-tram rails (meta = 0.9 -> metallic sky specular sheen!)
    { offset: -2.27, halfW: 0.082, yLift: 0.114, rgb: [0.60, 0.64, 0.68], meta: 0.9 },
    { offset: -0.83, halfW: 0.082, yLift: 0.114, rgb: [0.60, 0.64, 0.68], meta: 0.9 },
    { offset: 0.83, halfW: 0.082, yLift: 0.114, rgb: [0.60, 0.64, 0.68], meta: 0.9 },
    { offset: 2.27, halfW: 0.082, yLift: 0.114, rgb: [0.60, 0.64, 0.68], meta: 0.9 },
    // Amber-yellow tramway lane border stripes flanking the shared corridor
    { offset: -2.70, halfW: 0.10, yLift: 0.098, rgb: [0.80, 0.56, 0.09], meta: 0.25 },
    { offset: 2.70, halfW: 0.10, yLift: 0.098, rgb: [0.80, 0.56, 0.09], meta: 0.25 },
  ];

  const sampleY = (x: number, z: number, ux: number, uz: number) =>
    maxStencilGroundY(hf, roadHeight, x, z, ux, uz, 6.0, 6.5) + DECK_TOP_OFFSET;

  for (let i = 0; i < polyline.length - 1; i++) {
    const [ax0, az0] = polyline[i];
    const [bx0, bz0] = polyline[i + 1];
    const dx = bx0 - ax0;
    const dz = bz0 - az0;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 1.0) continue;
    const ux = dx / segLen;
    const uz = dz / segLen;
    const rx = uz;
    const rz = -ux;
    const subSteps = Math.max(1, Math.ceil(segLen / 12));

    for (let s = 0; s < subSteps; s++) {
      const t0 = s / subSteps;
      const t1 = (s + 1) / subSteps;
      const ax = ax0 + dx * t0;
      const az = az0 + dz * t0;
      const bx = ax0 + dx * t1;
      const bz = az0 + dz * t1;
      const ya = sampleY(ax, az, ux, uz);
      const yb = sampleY(bx, bz, ux, uz);
      const anchorX = (ax + bx) * 0.5;
      const anchorY = (ya + yb) * 0.5;
      const anchorZ = (az + bz) * 0.5;
      segmentCount++;

      for (let k = 0; k < strips.length; k++) {
        const st = strips[k];
        const l0 = st.offset - st.halfW;
        const l1 = st.offset + st.halfW;
        const p0x = ax + rx * l0; const p0z = az + rz * l0;
        const p1x = ax + rx * l1; const p1z = az + rz * l1;
        const p2x = bx + rx * l1; const p2z = bz + rz * l1;
        const p3x = bx + rx * l0; const p3z = bz + rz * l0;
        const y0 = ya + st.yLift;
        const y1 = yb + st.yLift;

        positions.push(p0x, y0, p0z, p1x, y0, p1z, p2x, y1, p2z, p3x, y1, p3z);
        for (let v = 0; v < 4; v++) {
          anchors.push(anchorX, anchorY, anchorZ);
          colors.push(st.rgb[0], st.rgb[1], st.rgb[2]);
          metas.push(st.meta);
        }
        // Strictly CCW upward (+Y) winding: (p2 - p0) x (p1 - p0) = (+u) x (+rx) = (0, +1, 0)
        indices.push(vOff, vOff + 2, vOff + 1, vOff, vOff + 3, vOff + 2);
        vOff += 4;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aAnchor', new THREE.Float32BufferAttribute(anchors, 3));
  geometry.setAttribute('aColor', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('aMeta', new THREE.Float32BufferAttribute(metas, 1));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return { geometry, segmentCount };
}

/* ---------- GPU Vertex-Culled Shaders ---------- */

function createInstancedPropMaterial(env: Env, cullUniform: { value: number }, mode: 'solid' | 'pylon' = 'solid'): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uCullDist: cullUniform },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aMeta;
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vMeta;
      varying vec3 vInstTint;
      void main() {
        vec3 instPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        vec2 dCamXZ = instPos.xz - cameraPosition.xz;
        float camDist2 = dot(dCamXZ, dCamXZ);
        float cullR = max(uCullDist, 1.0);
        if (camDist2 > cullR * cullR) {
          vWorldPos = instPos;
          vNormal = vec3(0.0, 1.0, 0.0);
          vColor = aColor;
          vMeta = aMeta;
          vInstTint = vec3(1.0);
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float dist = sqrt(camDist2);
        float fadeScale = 1.0 - smoothstep(cullR * 0.80, cullR, dist);
        vec3 scaledPos = position * fadeScale;
        vec4 wp = modelMatrix * instanceMatrix * vec4(scaledPos, 1.0);
        vWorldPos = wp.xyz;
        vec3 colScale = vec3(
          length(instanceMatrix[0].xyz),
          length(instanceMatrix[1].xyz),
          length(instanceMatrix[2].xyz)
        );
        vec3 localN = normal / max(colScale * colScale, vec3(1e-8));
        vNormal = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * localN));
        vColor = aColor;
        vMeta = aMeta;
        #ifdef USE_INSTANCING_COLOR
          vInstTint = instanceColor;
        #else
          vInstTint = vec3(1.0);
        #endif
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vMeta;
      varying vec3 vInstTint;
      void main() {
        vec3 n = normalize(vNormal);
        vec3 alb = vColor;
        ${
          mode === 'pylon'
            ? `
        // Alternating aviation red/white warning bands on tall ridge pylons when instanceColor.r > 0.7
        if (vInstTint.r > 0.7 && vMeta > 0.1) {
          alb = vMeta > 0.5 ? vec3(0.78, 0.11, 0.08) : vec3(0.86, 0.87, 0.88);
        }`
            : `
        // Guardrails switch between white W-beam and Kyoto bronze guard-pipe via instance tint
        if (vMeta > 0.45 && vMeta < 0.65) {
          alb *= vInstTint;
        }`
        }
        float upN = max(0.0, n.y);
        float snowCov = clamp(uSnow * uSnowLatScale * upN * 0.55, 0.0, 0.75);
        alb = mix(alb, vec3(0.85, 0.88, 0.92), snowCov);

        float sh = sunShadow(vWorldPos, n);
        vec3 lit = shade(alb, n, vWorldPos, sh);
        lit = applySurfaceRainWeather(lit, alb, n, vWorldPos, sh, snowCov);

        // Convex road mirror silver dish Fresnel sky reflection (vMeta > 0.9), capped below daytime bloom
        if (vMeta > 0.9) {
          vec3 toCam = cameraPosition - vWorldPos;
          vec3 vDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
          vec3 reflDir = reflect(-vDir, n);
          vec3 skyEnv = min(skyColor(vec3(reflDir.x, max(reflDir.y, 0.04), reflDir.z)), vec3(0.95));
          lit = mix(lit, skyEnv, 0.65);
        }

        // AgX-safe diffuse highlight compression (knee 0.90 -> asymptote 1.02, strictly below 1.05 bloom threshold)
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > 0.90) {
          float compressed = 0.90 + 0.12 * (1.0 - exp(-(litPeak - 0.90) * 2.4));
          lit *= compressed / litPeak;
        }

        // Subtle retro-reflective night sheen on hazard wraps & delineators (zero daytime bloom)
        vec3 emit = vec3(0.0);
        if (vMeta > 0.25 && vMeta < 0.42) {
          emit = alb * (0.28 * smoothstep(0.18, 0.70, uCity));
        }
        vec3 col = applyHaze(lit, emit, vWorldPos);
        col = applyValleyMistEmit(col, emit, vWorldPos);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function createSignFaceMaterial(env: Env, atlas: THREE.Texture, cullUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uAtlas: { value: atlas }, uCullDist: cullUniform },
    transparent: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec4 aAtlasRect;
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec4 vAtlasRect;
      varying float vDist;
      void main() {
        vec3 instPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        vec2 dCamXZ = instPos.xz - cameraPosition.xz;
        float camDist2 = dot(dCamXZ, dCamXZ);
        float cullR = max(uCullDist, 1.0);
        if (camDist2 > cullR * cullR) {
          vWorldPos = instPos;
          vNormal = vec3(0.0, 1.0, 0.0);
          vUv = uv;
          vAtlasRect = aAtlasRect;
          vDist = cullR;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float dist = sqrt(camDist2);
        float fadeScale = 1.0 - smoothstep(cullR * 0.80, cullR, dist);
        vec4 wp = modelMatrix * instanceMatrix * vec4(position * fadeScale, 1.0);
        vWorldPos = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * normal));
        vUv = uv;
        vAtlasRect = aAtlasRect;
        vDist = dist;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform sampler2D uAtlas;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec4 vAtlasRect;
      varying float vDist;
      void main() {
        // Compute normal and sunShadow() in uniform control flow strictly BEFORE alpha cutout discard
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        float sh = sunShadow(vWorldPos, n);
        float inset = mix(0.015, 0.045, smoothstep(50.0, 260.0, vDist));
        vec2 uvIn = clamp(vUv, vec2(inset), vec2(1.0 - inset));
        vec2 atlasUv = vAtlasRect.xy + uvIn * vAtlasRect.zw;
        vec4 samp = texture2D(uAtlas, atlasUv);
        if (samp.a < 0.35) discard;
        // Back of Japanese road signs is brushed aluminum-grey with identical cutout silhouette
        vec3 alb = gl_FrontFacing ? samp.rgb * 0.86 : vec3(0.46, 0.49, 0.52);
        vec3 lit = shade(alb, n, vWorldPos, sh);
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > 0.90) {
          float compressed = 0.90 + 0.12 * (1.0 - exp(-(litPeak - 0.90) * 2.4));
          lit *= compressed / litPeak;
        }
        // Retro-reflective road sign legibility at night (zero daytime bloom)
        vec3 emit = gl_FrontFacing ? alb * (0.42 * smoothstep(0.15, 0.68, uCity)) : vec3(0.0);
        vec3 col = applyHaze(lit, emit, vWorldPos);
        col = applyValleyMistEmit(col, emit, vWorldPos);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function createRoadStencilMaterial(env: Env, atlas: THREE.Texture, cullUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uAtlas: { value: atlas }, uCullDist: cullUniform },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      attribute vec4 aAtlasRect;
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying vec4 vAtlasRect;
      varying float vFade;
      varying float vDist;
      void main() {
        vec3 instPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        vec2 dCamXZ = instPos.xz - cameraPosition.xz;
        float camDist2 = dot(dCamXZ, dCamXZ);
        float cullR = max(uCullDist, 1.0);
        if (camDist2 > cullR * cullR) {
          vWorldPos = instPos;
          vUv = uv;
          vAtlasRect = aAtlasRect;
          vFade = 0.0;
          vDist = cullR;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float dist = sqrt(camDist2);
        vFade = 1.0 - smoothstep(cullR * 0.65, cullR, dist);
        vDist = dist;
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vUv = uv;
        vAtlasRect = aAtlasRect;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform sampler2D uAtlas;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying vec4 vAtlasRect;
      varying float vFade;
      varying float vDist;
      void main() {
        // Compute sunShadow() in uniform control flow strictly BEFORE alpha discard
        vec3 n = vec3(0.0, 1.0, 0.0);
        float sh = sunShadow(vWorldPos, n);
        float inset = mix(0.018, 0.055, smoothstep(40.0, 240.0, vDist));
        vec2 uvIn = clamp(vUv, vec2(inset), vec2(1.0 - inset));
        vec2 atlasUv = vAtlasRect.xy + uvIn * vAtlasRect.zw;
        float maskA = texture2D(uAtlas, atlasUv).a;
        // Subtle weathered asphalt paint grain breakup
        float wear = 0.80 + 0.20 * vnoise(vWorldPos.xz * 2.2);
        float alpha = maskA * vFade * wear * (1.0 - smoothstep(0.28, 0.68, uSnow * uSnowLatScale));
        if (alpha < 0.04) discard;
        // Constant weathered traffic-white RGB modulated by alpha avoids dark premultiplication fringes
        vec3 paintRgb = vec3(0.64, 0.65, 0.62);
        vec3 lit = shade(paintRgb, n, vWorldPos, sh);
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > 0.90) {
          float compressed = 0.90 + 0.12 * (1.0 - exp(-(litPeak - 0.90) * 2.4));
          lit *= compressed / litPeak;
        }
        vec3 emit = paintRgb * (0.06 * smoothstep(0.2, 0.7, uCity));
        vec3 col = applyHaze(lit, emit, vWorldPos);
        col = applyValleyMistEmit(col, emit, vWorldPos);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

function createBikeNavMaterial(env: Env, atlas: THREE.Texture, cullUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uAtlas: { value: atlas }, uCullDist: cullUniform },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying float vFade;
      void main() {
        vec3 instPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        vec2 dCamXZ = instPos.xz - cameraPosition.xz;
        float camDist2 = dot(dCamXZ, dCamXZ);
        float cullR = max(uCullDist, 1.0);
        if (camDist2 > cullR * cullR) {
          vWorldPos = instPos;
          vUv = uv;
          vFade = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float dist = sqrt(camDist2);
        vFade = 1.0 - smoothstep(cullR * 0.65, cullR, dist);
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vUv = uv;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform sampler2D uAtlas;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying float vFade;
      void main() {
        vec3 n = vec3(0.0, 1.0, 0.0);
        float sh = sunShadow(vWorldPos, n);
        vec4 smp = texture2D(uAtlas, clamp(vUv, vec2(0.015), vec2(0.985)));
        float wear = 0.84 + 0.16 * vnoise(vWorldPos.xz * 2.4);
        float alpha = smp.a * vFade * wear * (1.0 - smoothstep(0.26, 0.66, uSnow * uSnowLatScale));
        if (alpha < 0.04) discard;
        vec3 paintRgb = smp.rgb * 0.78;
        vec3 lit = shade(paintRgb, n, vWorldPos, sh);
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > 0.90) {
          float compressed = 0.90 + 0.12 * (1.0 - exp(-(litPeak - 0.90) * 2.4));
          lit *= compressed / litPeak;
        }
        vec3 emit = paintRgb * (0.05 * smoothstep(0.2, 0.7, uCity));
        vec3 col = applyHaze(lit, emit, vWorldPos);
        col = applyValleyMistEmit(col, emit, vWorldPos);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

function createRandenTrackMaterial(env: Env, cullUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uCullDist: cullUniform },
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    vertexShader: /* glsl */ `
      attribute vec3 aAnchor;
      attribute vec3 aColor;
      attribute float aMeta;
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying vec3 vColor;
      varying float vMeta;
      void main() {
        // Per-segment atomic anchor culling prevents stretched triangles across uCullDist
        vec3 anchorW = (modelMatrix * vec4(aAnchor, 1.0)).xyz;
        vec2 dCamXZ = anchorW.xz - cameraPosition.xz;
        float cullR = max(uCullDist * 1.15, 1.0);
        if (dot(dCamXZ, dCamXZ) > cullR * cullR) {
          vWorldPos = anchorW;
          vColor = aColor;
          vMeta = aMeta;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vColor = aColor;
        vMeta = aMeta;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vColor;
      varying float vMeta;
      void main() {
        vec3 n = vec3(0.0, 1.0, 0.0);
        float sh = sunShadow(vWorldPos, n);
        vec3 lit = shade(vColor, n, vWorldPos, sh);
        if (vMeta > 0.6) {
          // Brushed steel grooved rail grazing highlight
          vec3 toCam = cameraPosition - vWorldPos;
          vec3 viewDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
          float omv = 1.0 - clamp(viewDir.y, 0.0, 1.0);
          float fres = 0.08 + 0.62 * (omv * omv * omv);
          vec3 skyRefl = min(skyColor(normalize(vec3(-viewDir.x, max(viewDir.y, 0.06), -viewDir.z))), vec3(1.1));
          lit = mix(lit, skyRefl * 0.92, clamp(fres * 0.52, 0.0, 0.50));
        }
        float litPeak = max(max(lit.r, lit.g), lit.b);
        if (litPeak > 0.92) {
          float compressed = 0.92 + 0.10 * (1.0 - exp(-(litPeak - 0.92) * 2.4));
          lit *= compressed / litPeak;
        }
        vec3 emit = vMeta > 0.2 && vMeta < 0.5 ? vColor * (0.05 * smoothstep(0.2, 0.7, uCity)) : vec3(0.0);
        vec3 col = applyHaze(lit, emit, vWorldPos);
        col = applyValleyMistEmit(col, emit, vWorldPos);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function createWireMaterial(env: Env, cullUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, uCullDist: cullUniform },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform float uCullDist;
      varying vec3 vWorldPos;
      varying float vVis;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        float dist = length(wp.xz - cameraPosition.xz);
        float cullR = max(uCullDist, 1.0);
        if (dist > cullR * 1.08) {
          vVis = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        vVis = 1.0 - smoothstep(cullR * 0.78, cullR, dist);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorldPos;
      varying float vVis;
      void main() {
        if (vVis < 0.05) discard;
        vec3 col = applyHaze(shade(vec3(0.045, 0.050, 0.058), vec3(0.0, 1.0, 0.0), vWorldPos, 1.0), vec3(0.0), vWorldPos);
        col = applyValleyMistEmit(col, vec3(0.0), vWorldPos);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Build the complete GPU-culled Wave Q Japanese Street Realism Kit (`電柱・電線・カーブミラー・ガードレール・青看板・路面文字・送電鉄塔`).
 */
export async function buildJapaneseStreetKitAsync(
  env: Env,
  hf: Heightfield,
  lines: readonly LineFeature[],
  roadHeight?: RoadHeightFn,
  options?: JapaneseStreetKitOptions,
): Promise<JapaneseStreetKitResult> {
  const initialTier = options?.tier ?? 4;
  const yieldSlice = options?.yieldSlice ?? (() => yieldFrameWork(3));

  const group = new THREE.Group();
  group.name = 'japanese-street-kit';

  const streetGroup = new THREE.Group();
  streetGroup.name = 'japanese-street-kit-street';
  const pylonGroup = new THREE.Group();
  pylonGroup.name = 'japanese-street-kit-pylons';
  group.add(streetGroup, pylonGroup);

  if (initialTier <= 0) {
    streetGroup.visible = false;
    pylonGroup.visible = false;
    return {
      group,
      counts: { poles: 0, wireSpans: 0, mirrors: 0, guardrails: 0, signs: 0, stencils: 0, bikeArrows: 0, randenTrackSegments: 0, pylons: 0 },
      update() {},
      setQualityTier() {},
      setUserVisible() {},
      dispose() {
        group.removeFromParent();
      },
    };
  }

  const plan = await planJapaneseStreetKitAsync(hf, lines, roadHeight, { ...options, tier: Math.max(initialTier, 4) });
  await yieldSlice();

  const initialBudget = japaneseStreetBudgetForTier(initialTier);
  const streetCullU = { value: initialBudget.cullRadius };
  const pylonCullU = { value: PYLON_CULL_DIST_M };

  const disposables: { dispose(): void }[] = [];
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();

  const solidMat = createInstancedPropMaterial(env, streetCullU, 'solid');
  const guardrailMat = createInstancedPropMaterial(env, streetCullU, 'solid');
  const pylonMat = createInstancedPropMaterial(env, pylonCullU, 'pylon');
  const wireMat = createWireMaterial(env, streetCullU);
  const pylonWireMat = createWireMaterial(env, pylonCullU);
  const signAtlas = createStreetSignAtlasTexture();
  const signFaceMat = createSignFaceMaterial(env, signAtlas, streetCullU);
  const stencilAtlas = createRoadStencilAtlasTexture();
  const stencilMat = createRoadStencilMaterial(env, stencilAtlas, streetCullU);
  const bikeNavTex = createBikeNavArrowTexture();
  const bikeNavMat = createBikeNavMaterial(env, bikeNavTex, streetCullU);
  const randenTrackMat = createRandenTrackMaterial(env, streetCullU);
  disposables.push(
    solidMat,
    guardrailMat,
    pylonMat,
    wireMat,
    pylonWireMat,
    signAtlas,
    signFaceMat,
    stencilAtlas,
    stencilMat,
    bikeNavTex,
    bikeNavMat,
    randenTrackMat,
  );
  await yieldSlice();

  let poleMesh: THREE.InstancedMesh | null = null;
  let transMesh: THREE.InstancedMesh | null = null;
  const transPrefix = new Int32Array(plan.poles.length + 1);
  let streetWireGeo: THREE.BufferGeometry | null = null;
  let streetWirePrefix: Uint32Array | null = null;
  let mirrorMesh: THREE.InstancedMesh | null = null;
  let guardrailMesh: THREE.InstancedMesh | null = null;
  let signPostMesh: THREE.InstancedMesh | null = null;
  const signPostPrefix = new Int32Array(plan.signs.length + 1);
  let signFaceMesh: THREE.InstancedMesh | null = null;
  let stencilMesh: THREE.InstancedMesh | null = null;
  let bikeArrowMesh: THREE.InstancedMesh | null = null;
  let randenTrackSegments = 0;
  let pylonMesh: THREE.InstancedMesh | null = null;
  let pylonWireGeo: THREE.BufferGeometry | null = null;
  let pylonWirePrefix: Uint32Array | null = null;

  // 1. Concrete Utility Poles (`電柱`) + Pole Transformers
  if (plan.poles.length > 0) {
    const poleGeo = createUtilityPoleGeometry();
    releaseGeometryOnUpload(poleGeo);
    disposables.push(poleGeo);
    poleMesh = new THREE.InstancedMesh(poleGeo, solidMat, plan.poles.length);
    poleMesh.name = 'jp-utility-poles';
    poleMesh.frustumCulled = false;
    disposables.push(poleMesh);
    const transformers: UtilityPolePlacement[] = [];
    for (let i = 0; i < plan.poles.length; i++) {
      const p = plan.poles[i];
      dummy.position.set(p.x, p.y - 0.15, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poleMesh.setMatrixAt(i, dummy.matrix);
      if (p.hasTransformer) transformers.push(p);
      transPrefix[i + 1] = transformers.length;
    }
    poleMesh.instanceMatrix.needsUpdate = true;
    releaseAttributeOnUpload(poleMesh.instanceMatrix);
    streetGroup.add(poleMesh);

    if (transformers.length > 0) {
      const transGeo = createTransformerGeometry();
      releaseGeometryOnUpload(transGeo);
      disposables.push(transGeo);
      transMesh = new THREE.InstancedMesh(transGeo, solidMat, transformers.length);
      transMesh.name = 'jp-pole-transformers';
      transMesh.frustumCulled = false;
      disposables.push(transMesh);
      for (let i = 0; i < transformers.length; i++) {
        const p = transformers[i];
        dummy.position.set(p.x, p.y - 0.15, p.z);
        dummy.rotation.set(0, p.yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        transMesh.setMatrixAt(i, dummy.matrix);
      }
      transMesh.instanceMatrix.needsUpdate = true;
      releaseAttributeOnUpload(transMesh.instanceMatrix);
      streetGroup.add(transMesh);
    }
  }
  await yieldSlice();

  // 2. Overhead Catenary Power Lines (`架空電線`) with per-pole draw-range trimming
  if (plan.wireSpans.length > 0) {
    const builtWires = buildCatenaryWireGeometry(
      plan.wireSpans,
      [
        { dy: 9.0, lat: -0.70, halfWidth: 0.028 },
        { dy: 9.0, lat: 0.70, halfWidth: 0.028 },
        { dy: 8.2, lat: 0.0, halfWidth: 0.026 },
        { dy: 6.4, lat: 0.0, halfWidth: 0.032 },
      ],
      plan.poles.length,
      5,
    );
    streetWireGeo = builtWires.geometry;
    streetWirePrefix = builtWires.indexPrefixByEndpoint;
    releaseGeometryOnUpload(streetWireGeo);
    disposables.push(streetWireGeo);
    const wireMesh = new THREE.Mesh(streetWireGeo, wireMat);
    wireMesh.name = 'jp-overhead-wires';
    wireMesh.frustumCulled = false;
    streetGroup.add(wireMesh);
  }
  await yieldSlice();

  // 3. Orange Convex Mirrors (`カーブミラー`)
  if (plan.mirrors.length > 0) {
    const mirrorGeo = createConvexMirrorGeometry();
    releaseGeometryOnUpload(mirrorGeo);
    disposables.push(mirrorGeo);
    mirrorMesh = new THREE.InstancedMesh(mirrorGeo, solidMat, plan.mirrors.length);
    mirrorMesh.name = 'jp-convex-mirrors';
    mirrorMesh.frustumCulled = false;
    disposables.push(mirrorMesh);
    for (let i = 0; i < plan.mirrors.length; i++) {
      const m = plan.mirrors[i];
      dummy.position.set(m.x, m.y - 0.1, m.z);
      dummy.rotation.set(0, m.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mirrorMesh.setMatrixAt(i, dummy.matrix);
    }
    mirrorMesh.instanceMatrix.needsUpdate = true;
    releaseAttributeOnUpload(mirrorMesh.instanceMatrix);
    streetGroup.add(mirrorMesh);
  }

  // 4. White W-Beam Guardrails & Kyoto Bronze Guard-Pipes
  if (plan.guardrails.length > 0) {
    const railGeo = createGuardrailGeometry();
    releaseGeometryOnUpload(railGeo);
    disposables.push(railGeo);
    guardrailMesh = new THREE.InstancedMesh(railGeo, guardrailMat, plan.guardrails.length);
    guardrailMesh.name = 'jp-guardrails';
    guardrailMesh.frustumCulled = false;
    disposables.push(guardrailMesh);
    for (let i = 0; i < plan.guardrails.length; i++) {
      const g = plan.guardrails[i];
      dummy.position.set(g.x, g.y - 0.04, g.z);
      dummy.rotation.set(0, g.yaw, 0);
      dummy.scale.set(1, 1, g.length / 4.0);
      dummy.updateMatrix();
      guardrailMesh.setMatrixAt(i, dummy.matrix);
      if (g.style === 1) tint.setRGB(0.28, 0.22, 0.18);
      else tint.setRGB(1.0, 1.0, 1.0);
      guardrailMesh.setColorAt(i, tint);
    }
    guardrailMesh.instanceMatrix.needsUpdate = true;
    if (guardrailMesh.instanceColor) {
      guardrailMesh.instanceColor.needsUpdate = true;
      releaseAttributeOnUpload(guardrailMesh.instanceColor);
    }
    releaseAttributeOnUpload(guardrailMesh.instanceMatrix);
    streetGroup.add(guardrailMesh);
  }
  await yieldSlice();

  // 5. Blue Overhead Gantry Signs (`青看板`) & Regulatory `止まれ` / `40` Signs (single PlaneGeometry with true alpha silhouette)
  if (plan.signs.length > 0) {
    const postGeo = createGantryPoleGeometry();
    releaseGeometryOnUpload(postGeo);
    disposables.push(postGeo);
    let postTotal = 0;
    for (let i = 0; i < plan.signs.length; i++) postTotal += plan.signs[i].kind === 'gantry' ? 2 : 1;
    signPostMesh = new THREE.InstancedMesh(postGeo, solidMat, postTotal);
    signPostMesh.name = 'jp-sign-posts';
    signPostMesh.frustumCulled = false;
    disposables.push(signPostMesh);

    const faceGeo = new THREE.PlaneGeometry(1.0, 1.0);
    const rects = new Float32Array(plan.signs.length * 4);
    const cellU = 1 / STREET_SIGN_ATLAS_COLS;
    const cellV = 1 / STREET_SIGN_ATLAS_ROWS;
    const rectAttr = new THREE.InstancedBufferAttribute(rects, 4);
    faceGeo.setAttribute('aAtlasRect', rectAttr);
    releaseGeometryOnUpload(faceGeo);
    disposables.push(faceGeo);

    signFaceMesh = new THREE.InstancedMesh(faceGeo, signFaceMat, plan.signs.length);
    signFaceMesh.name = 'jp-sign-faces';
    signFaceMesh.frustumCulled = false;
    disposables.push(signFaceMesh);

    let pIdx = 0;
    for (let i = 0; i < plan.signs.length; i++) {
      const s = plan.signs[i];
      const cell = STREET_SIGN_ATLAS_CELLS[s.cellIndex % STREET_SIGN_ATLAS_CELLS.length];
      rects[i * 4] = cell.col * cellU;
      rects[i * 4 + 1] = 1 - (cell.row + 1) * cellV;
      rects[i * 4 + 2] = cellU;
      rects[i * 4 + 3] = cellV;

      if (s.kind === 'gantry') {
        const postH = 6.2;
        dummy.position.set(s.x, s.y - 0.1, s.z);
        dummy.rotation.set(0, s.yaw, 0);
        dummy.scale.set(1.15, postH, 1.15);
        dummy.updateMatrix();
        signPostMesh.setMatrixAt(pIdx++, dummy.matrix);

        // Horizontal cantilever arm starting cleanly at vertical pole and reaching over approaching lane
        const rightX = Math.cos(s.yaw);
        const rightZ = -Math.sin(s.yaw);
        dummy.position.set(s.x, s.y + 5.75, s.z);
        dummy.rotation.set(0, s.yaw, -Math.PI * 0.5);
        dummy.scale.set(0.75, s.armLen, 0.75);
        dummy.updateMatrix();
        signPostMesh.setMatrixAt(pIdx++, dummy.matrix);

        // Large blue directional board suspended on cantilever over lane
        dummy.position.set(s.x + rightX * (s.armLen * 0.76), s.y + 5.72, s.z + rightZ * (s.armLen * 0.76));
        dummy.rotation.set(0, s.yaw, 0);
        dummy.scale.set(2.35, 1.85, 1.0);
        dummy.updateMatrix();
        signFaceMesh.setMatrixAt(i, dummy.matrix);
      } else {
        // Slim regulatory post (`止まれ` / `40`)
        dummy.position.set(s.x, s.y - 0.1, s.z);
        dummy.rotation.set(0, s.yaw, 0);
        dummy.scale.set(0.45, 2.75, 0.45);
        dummy.updateMatrix();
        signPostMesh.setMatrixAt(pIdx++, dummy.matrix);

        dummy.position.set(s.x, s.y + 2.48, s.z);
        dummy.rotation.set(0, s.yaw, 0);
        dummy.scale.set(0.76, 0.76, 1.0);
        dummy.updateMatrix();
        signFaceMesh.setMatrixAt(i, dummy.matrix);
      }
      signPostPrefix[i + 1] = pIdx;
    }
    signPostMesh.instanceMatrix.needsUpdate = true;
    signFaceMesh.instanceMatrix.needsUpdate = true;
    rectAttr.needsUpdate = true;
    releaseAttributeOnUpload(signPostMesh.instanceMatrix);
    releaseAttributeOnUpload(signFaceMesh.instanceMatrix);
    releaseAttributeOnUpload(rectAttr);
    streetGroup.add(signPostMesh, signFaceMesh);
  }

  // 6. Painted Road-Surface Stencils (`止まれ` / `40` / Curved Lane Arrows)
  if (plan.stencils.length > 0) {
    const planeGeo = new THREE.PlaneGeometry(1, 1);
    planeGeo.rotateX(-Math.PI * 0.5);
    const sRects = new Float32Array(plan.stencils.length * 4);
    const cellU = 1 / ROAD_STENCIL_ATLAS_COLS;
    const cellV = 1 / ROAD_STENCIL_ATLAS_ROWS;
    const sRectAttr = new THREE.InstancedBufferAttribute(sRects, 4);
    planeGeo.setAttribute('aAtlasRect', sRectAttr);
    releaseGeometryOnUpload(planeGeo);
    disposables.push(planeGeo);

    stencilMesh = new THREE.InstancedMesh(planeGeo, stencilMat, plan.stencils.length);
    stencilMesh.name = 'jp-road-stencils';
    stencilMesh.frustumCulled = false;
    stencilMesh.renderOrder = 2;
    disposables.push(stencilMesh);

    for (let i = 0; i < plan.stencils.length; i++) {
      const st = plan.stencils[i];
      const cell = ROAD_STENCIL_CELLS[st.cellIndex % ROAD_STENCIL_CELLS.length];
      sRects[i * 4] = cell.col * cellU;
      sRects[i * 4 + 1] = 1 - (cell.row + 1) * cellV;
      sRects[i * 4 + 2] = cellU;
      sRects[i * 4 + 3] = cellV;

      dummy.position.set(st.x, st.y, st.z);
      dummy.rotation.set(0, st.yaw, 0);
      dummy.scale.set(st.width, 1, st.length);
      dummy.updateMatrix();
      stencilMesh.setMatrixAt(i, dummy.matrix);
    }
    stencilMesh.instanceMatrix.needsUpdate = true;
    sRectAttr.needsUpdate = true;
    releaseAttributeOnUpload(stencilMesh.instanceMatrix);
    releaseAttributeOnUpload(sRectAttr);
    streetGroup.add(stencilMesh);
  }

  // 6b. Japanese Blue Bicycle Navigation Arrows (`自転車ナビマーク`)
  if (plan.bikeArrows.length > 0) {
    const bikeGeo = new THREE.PlaneGeometry(0.92, 2.05);
    bikeGeo.rotateX(-Math.PI * 0.5);
    releaseGeometryOnUpload(bikeGeo);
    disposables.push(bikeGeo);

    bikeArrowMesh = new THREE.InstancedMesh(bikeGeo, bikeNavMat, plan.bikeArrows.length);
    bikeArrowMesh.name = 'jp-bike-nav-arrows';
    bikeArrowMesh.frustumCulled = false;
    bikeArrowMesh.renderOrder = 2;
    disposables.push(bikeArrowMesh);

    for (let i = 0; i < plan.bikeArrows.length; i++) {
      const ba = plan.bikeArrows[i];
      dummy.position.set(ba.x, ba.y, ba.z);
      dummy.rotation.set(0, ba.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      bikeArrowMesh.setMatrixAt(i, dummy.matrix);
    }
    bikeArrowMesh.instanceMatrix.needsUpdate = true;
    releaseAttributeOnUpload(bikeArrowMesh.instanceMatrix);
    streetGroup.add(bikeArrowMesh);
  }

  // 6c. Kyoto Randen Sanjo-dori Shared-Road Street-Tram Track Inlay (`嵐電 併用軌道`)
  const includeRanden = options?.includeRandenTracks ?? !options?.bounds;
  if (includeRanden) {
    const builtRanden = buildRandenTramTrackGeometry(hf, roadHeight);
    if (builtRanden.segmentCount > 0) {
      randenTrackSegments = builtRanden.segmentCount;
      releaseGeometryOnUpload(builtRanden.geometry);
      disposables.push(builtRanden.geometry);
      const randenMesh = new THREE.Mesh(builtRanden.geometry, randenTrackMat);
      randenMesh.name = 'jp-randen-tram-tracks';
      randenMesh.frustumCulled = false;
      randenMesh.renderOrder = 2;
      streetGroup.add(randenMesh);
    } else {
      builtRanden.geometry.dispose();
    }
  }
  await yieldSlice();

  // 7. Skyline Steel Lattice Transmission Towers (`送電鉄塔`) + Insulator-Tip Aligned Conductors
  if (plan.pylons.length > 0) {
    const pylonGeo = createSkylinePylonGeometry();
    releaseGeometryOnUpload(pylonGeo);
    disposables.push(pylonGeo);
    pylonMesh = new THREE.InstancedMesh(pylonGeo, pylonMat, plan.pylons.length);
    pylonMesh.name = 'jp-skyline-pylons';
    pylonMesh.frustumCulled = false;
    disposables.push(pylonMesh);
    for (let i = 0; i < plan.pylons.length; i++) {
      const py = plan.pylons[i];
      dummy.position.set(py.x, py.y, py.z);
      dummy.rotation.set(0, py.yaw, 0);
      dummy.scale.set(py.height, py.height, py.height);
      dummy.updateMatrix();
      pylonMesh.setMatrixAt(i, dummy.matrix);
      if (py.aviationPaint) tint.setRGB(1.0, 0.2, 0.2);
      else tint.setRGB(0.2, 0.2, 0.2);
      pylonMesh.setColorAt(i, tint);
    }
    pylonMesh.instanceMatrix.needsUpdate = true;
    if (pylonMesh.instanceColor) {
      pylonMesh.instanceColor.needsUpdate = true;
      releaseAttributeOnUpload(pylonMesh.instanceColor);
    }
    releaseAttributeOnUpload(pylonMesh.instanceMatrix);
    pylonGroup.add(pylonMesh);

    if (plan.pylonWireSpans.length > 0) {
      // Exact insulator-tip heights & lateral spans matching createSkylinePylonGeometry():
      // lower arm 0.64 - 0.045 = 0.595 at +/-0.22; mid arm 0.77 - 0.045 = 0.725 at +/-0.25; top arm 0.89 - 0.045 = 0.845 at +/-0.19
      const builtPylonWires = buildCatenaryWireGeometry(
        plan.pylonWireSpans,
        [
          { dy: 0.845, lat: -0.19, halfWidth: 0.085, scaleWithTower: true },
          { dy: 0.845, lat: 0.19, halfWidth: 0.085, scaleWithTower: true },
          { dy: 0.725, lat: -0.25, halfWidth: 0.085, scaleWithTower: true },
          { dy: 0.725, lat: 0.25, halfWidth: 0.085, scaleWithTower: true },
          { dy: 0.595, lat: -0.22, halfWidth: 0.085, scaleWithTower: true },
          { dy: 0.595, lat: 0.22, halfWidth: 0.085, scaleWithTower: true },
        ],
        plan.pylons.length,
        7,
      );
      pylonWireGeo = builtPylonWires.geometry;
      pylonWirePrefix = builtPylonWires.indexPrefixByEndpoint;
      releaseGeometryOnUpload(pylonWireGeo);
      disposables.push(pylonWireGeo);
      const pWireMesh = new THREE.Mesh(pylonWireGeo, pylonWireMat);
      pWireMesh.name = 'jp-pylon-conductors';
      pWireMesh.frustumCulled = false;
      pylonGroup.add(pWireMesh);
    }
  }

  const bounds = options?.bounds;
  const includePylons = options?.includeSkylinePylons ?? !bounds;
  let activeTier = initialTier;
  let highAltHidden = false;
  let outOfBasinStreetHidden = false;
  let outOfBasinPylonHidden = !includePylons;
  let userHidden = false;
  let lastCamX = NaN;
  let lastCamY = NaN;
  let lastCamZ = NaN;
  let disposed = false;

  const syncChildVisibility = () => {
    const b = japaneseStreetBudgetForTier(activeTier);
    streetGroup.visible = !disposed && !userHidden && b.cullRadius > 0 && !highAltHidden && !outOfBasinStreetHidden;
    pylonGroup.visible = !disposed && !userHidden && includePylons && b.maxPylons > 0 && !outOfBasinPylonHidden;
  };

  const applyTier = (tier: number) => {
    activeTier = tier;
    const b = japaneseStreetBudgetForTier(tier);
    streetCullU.value = b.cullRadius;
    pylonCullU.value = b.maxPylons > 0 ? PYLON_CULL_DIST_M : 0;
    if (poleMesh) {
      const poleCap = Math.min(plan.poles.length, b.maxPoles);
      poleMesh.count = poleCap;
      if (transMesh) transMesh.count = transPrefix[poleCap];
      if (streetWireGeo && streetWirePrefix) {
        streetWireGeo.setDrawRange(0, streetWirePrefix[poleCap]);
      }
    }
    if (mirrorMesh) mirrorMesh.count = Math.min(plan.mirrors.length, b.maxMirrors);
    if (guardrailMesh) guardrailMesh.count = Math.min(plan.guardrails.length, b.maxGuardrails);
    if (signFaceMesh) {
      const signCap = Math.min(plan.signs.length, b.maxSigns);
      signFaceMesh.count = signCap;
      if (signPostMesh) signPostMesh.count = signPostPrefix[signCap];
    }
    if (stencilMesh) stencilMesh.count = Math.min(plan.stencils.length, b.maxStencils);
    if (bikeArrowMesh) bikeArrowMesh.count = Math.min(plan.bikeArrows.length, b.maxBikeArrows);
    if (pylonMesh) {
      const pylonCap = Math.min(plan.pylons.length, b.maxPylons);
      pylonMesh.count = pylonCap;
      if (pylonWireGeo && pylonWirePrefix) {
        pylonWireGeo.setDrawRange(0, pylonWirePrefix[pylonCap]);
      }
    }
    // Never mutate `group.visible` here so `scene.ts` reflection pass hide/restore stays intact
    syncChildVisibility();
  };
  applyTier(initialTier);

  return {
    group,
    counts: {
      poles: plan.poles.length,
      wireSpans: plan.wireSpans.length,
      mirrors: plan.mirrors.length,
      guardrails: plan.guardrails.length,
      signs: plan.signs.length,
      stencils: plan.stencils.length,
      bikeArrows: plan.bikeArrows.length,
      randenTrackSegments,
      pylons: plan.pylons.length,
    },
    update(camPos: THREE.Vector3) {
      if (disposed || activeTier <= 0) return;
      const dx = camPos.x - lastCamX;
      const dy = camPos.y - lastCamY;
      const dz = camPos.z - lastCamZ;
      if (Number.isFinite(lastCamX) && dx * dx + dz * dz < CAM_MOVE_THRESH_SQ && Math.abs(dy) < 4) {
        return;
      }
      lastCamX = camPos.x;
      lastCamY = camPos.y;
      lastCamZ = camPos.z;

      if (bounds) {
        const pad = japaneseStreetBudgetForTier(activeTier).cullRadius + 200;
        outOfBasinStreetHidden =
          camPos.x < bounds[0] - pad ||
          camPos.x > bounds[2] + pad ||
          camPos.z < bounds[1] - pad ||
          camPos.z > bounds[3] + pad;
        outOfBasinPylonHidden = !includePylons || outOfBasinStreetHidden;
      } else {
        // Hide Kyoto street kit when camera flies far into Osaka/Kobe/Nara/Biwa while still inKansai
        const basinR2 = camPos.x * camPos.x + camPos.z * camPos.z;
        outOfBasinStreetHidden = basinR2 > 14_500 * 14_500;
        outOfBasinPylonHidden = !includePylons || basinR2 > 22_000 * 22_000;
      }

      if (!outOfBasinStreetHidden) {
        const gY = hf.height(camPos.x, camPos.z);
        const agl = camPos.y - (Number.isFinite(gY) ? gY : 0);
        if (!highAltHidden && agl > HIGH_ALT_HIDE_M) highAltHidden = true;
        else if (highAltHidden && agl < HIGH_ALT_SHOW_M) highAltHidden = false;
      }
      syncChildVisibility();
    },
    setQualityTier(tier: number) {
      if (disposed) return;
      applyTier(tier);
    },
    setUserVisible(visible: boolean) {
      if (disposed) return;
      userHidden = !visible;
      syncChildVisibility();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.visible = false;
      streetGroup.visible = false;
      pylonGroup.visible = false;
      group.removeFromParent();
      const signImg = signAtlas.image as HTMLCanvasElement | undefined;
      if (signImg && typeof signImg.width === 'number') {
        signImg.width = 0;
        signImg.height = 0;
      }
      const stencilImg = stencilAtlas.image as HTMLCanvasElement | undefined;
      if (stencilImg && typeof stencilImg.width === 'number') {
        stencilImg.width = 0;
        stencilImg.height = 0;
      }
      const bikeImg = bikeNavTex.image as HTMLCanvasElement | undefined;
      if (bikeImg && typeof bikeImg.width === 'number') {
        bikeImg.width = 0;
        bikeImg.height = 0;
      }
      for (let i = 0; i < disposables.length; i++) {
        disposables[i].dispose();
      }
      disposables.length = 0;
    },
  };
}
