import { BUILDINGS_BOX, type Box } from './geo.ts';
import type { ViewDef } from './views';

export type LoadTier = 'opening' | 'afterOpen' | 'onInteract';

export type DemSlot = 'far' | 'near' | 'arashiyama' | 'outer' | 'kameokaCampus' | 'sonobe' | 'nara';

export type PostOpenStage =
  | 'opening-foreground'
  | 'outer-basin'
  | 'regional-scenery'
  | 'distant-overviews';

export interface OpeningStartupPlan {
  /** DEM grids required before the first frame can be drawn cleanly for this viewpoint. */
  openingDems: DemSlot[];
  /** Optional DEM grids streamed in priority order after hero:ready. */
  deferredDems: DemSlot[];
  /** Whether the compact 20x18 km pre-baked near woodland/biome grids cover the opening view. */
  useNearForestGrids: boolean;
  /** Whether outer Kansai aerial imagery is visible at opening and must be fetched before ready. */
  loadOuterPhotoAtOpen: boolean;
  /** Ordered post-open streaming stages (lower index = higher priority). */
  postOpenStages: readonly PostOpenStage[];
}

export interface OpeningPriorities {
  south: LoadTier;
  yamashina: LoadTier;
  yamashinaBasin: LoadTier;
  otokuni: LoadTier;
  otokuniTennozan: LoadTier;
  eastBackdrop: LoadTier;
  biwa: LoadTier;
}

const RAD = Math.PI / 180;
// 50° half-angle covers 16:9 (~33°), ultrawide 21:9 (~43°), and subtle opening drift.
const CONE_HALF_DEG = 50;
// Beyond 6 km the lightweight overview LODs hold the horizon until resident surveys stream in after open.
const NEAR_CUTOFF_M = 6000;

/** Bounds of the pre-baked near-basin woodland density & biome grids (public/kyoto/*-near.bin). */
export const NEAR_FOREST_BOX: Box = [-11000, -8000, 9000, 10000];
/** Bounds of terrain-far.bin (30 m Kyoto basin DEM). */
export const FAR_DEM_BOX: Box = [-21000, -13000, 9000, 14000];

export const DEM_BOXES = {
  arashiyama: [-10500, -3200, -6500, 800] as Box,
  kameokaCampus: [-19500, 300, -18100, 1900] as Box,
} as const;

export const POST_OPEN_STAGES: readonly PostOpenStage[] = [
  'opening-foreground',
  'outer-basin',
  'regional-scenery',
  'distant-overviews',
] as const;

const OPTIONAL_DEM_ORDER: readonly DemSlot[] = ['outer', 'arashiyama', 'kameokaCampus', 'sonobe', 'nara'];

/** Bounds of `lines-basin-transport.bin` extending core Kyoto streets across southern suburbs. */
export const BASIN_TRANSPORT_BOX: Box = [-9000, 2650, 4600, 13300];

export const SURROUNDING_BOXES = {
  south: [-9000, 6200, 4600, 19000] as Box,
  yamashina: [4600, -2500, 12500, 8500] as Box,
  yamashinaBasin: [3100, -2600, 9500, 8600] as Box,
  otokuni: [-9500, 4200, -2500, 10500] as Box,
  otokuniTennozan: [-9500, 8500, -2500, 16500] as Box,
  // Inside x <= 4400 the city aerial sheet covers the ground; only x > 4400 exposes aerial-yamashina.
  eastBackdrop: [4400, -2500, 12500, 10000] as Box,
  biwa: [6500, -20000, 35000, 15000] as Box,
} as const;

export type StreamSurveyKey =
  | keyof typeof SURROUNDING_BOXES
  | 'basinTransport';

export interface ViewStreamEntry {
  key: StreamSurveyKey;
  tier: LoadTier;
  inCone: boolean;
  minDist: number;
  /** Unified `postOpenUpgrades` queue priority (lower runs earlier). */
  priority: number;
}

/** True when the viewpoint sits inside or right beside the Kyoto core `BUILDINGS_BOX` (within 900 m). */
export function isViewInCore(eye: { x: number; z: number }): boolean {
  const m = 900;
  return (
    eye.x >= BUILDINGS_BOX[0] - m &&
    eye.x <= BUILDINGS_BOX[2] + m &&
    eye.z >= BUILDINGS_BOX[1] - m &&
    eye.z <= BUILDINGS_BOX[3] + m
  );
}

function boxVisibility(eye: { x: number; z: number }, bearingDeg: number, box: Box) {
  const [w, n, e, s] = box;
  if (eye.x >= w && eye.x <= e && eye.z >= n && eye.z <= s) {
    return { inCone: true, minDist: 0 };
  }
  const fx = Math.sin(bearingDeg * RAD);
  const fz = -Math.cos(bearingDeg * RAD);
  let minAngle = 180;
  let minDist = Infinity;
  for (let i = 0; i <= 4; i++) {
    const px = w + (e - w) * (i / 4);
    for (let j = 0; j <= 4; j++) {
      const pz = n + (s - n) * (j / 4);
      const dx = px - eye.x;
      const dz = pz - eye.z;
      const d = Math.hypot(dx, dz);
      if (d < 1) return { inCone: true, minDist: 0 };
      const cos = Math.max(-1, Math.min(1, (dx * fx + dz * fz) / d));
      const ang = Math.acos(cos) / RAD;
      if (ang < minAngle) minAngle = ang;
      if (ang <= CONE_HALF_DEG && d < minDist) minDist = d;
    }
  }
  return { inCone: minAngle <= CONE_HALF_DEG, minDist };
}

function tierFor(eye: { x: number; z: number }, bearing: number, box: Box, requireAllInCone = false): LoadTier {
  const { inCone, minDist } = boxVisibility(eye, bearing, box);
  if (!inCone) return 'onInteract';
  if (requireAllInCone || minDist < NEAR_CUTOFF_M) return 'opening';
  return 'afterOpen';
}

/**
 * Classify surrounding basin surveys and imagery by whether they fall in the opening camera's
 * forward field and near enough to matter on frame 1.
 */
export function openingPriorities(view: Pick<ViewDef, 'eye' | 'bearing'>): OpeningPriorities {
  const { eye, bearing } = view;
  return {
    south: tierFor(eye, bearing, SURROUNDING_BOXES.south),
    yamashina: tierFor(eye, bearing, SURROUNDING_BOXES.yamashina),
    yamashinaBasin: tierFor(eye, bearing, SURROUNDING_BOXES.yamashinaBasin),
    otokuni: tierFor(eye, bearing, SURROUNDING_BOXES.otokuni),
    otokuniTennozan: tierFor(eye, bearing, SURROUNDING_BOXES.otokuniTennozan),
    eastBackdrop: tierFor(eye, bearing, SURROUNDING_BOXES.eastBackdrop),
    // Lake Biwa has no overview LOD fallback, so load before open whenever it lies in the forward cone.
    biwa: tierFor(eye, bearing, SURROUNDING_BOXES.biwa, true),
  };
}

function insideWithMargin(p: { x: number; z: number }, box: Box, margin: number): boolean {
  return p.x >= box[0] + margin && p.x <= box[2] - margin && p.z >= box[1] + margin && p.z <= box[3] - margin;
}

/**
 * Decide which DEM grids and forest masks are required before first frame vs streamed after hero:ready.
 * Shogunzuka and central Kyoto views open cleanly with far+near DEMs and the 20x18 km pre-baked near
 * woodland/biome grids, then stream outer Kansai terrain/imagery and distant DEMs right after ready.
 */
export function openingStartupPlan(view: Pick<ViewDef, 'eye' | 'bearing'>): OpeningStartupPlan {
  const { eye, bearing } = view;
  const openingDems: DemSlot[] = ['far', 'near'];
  const arashiyamaVis = boxVisibility(eye, bearing, DEM_BOXES.arashiyama);
  if (arashiyamaVis.inCone && arashiyamaVis.minDist < NEAR_CUTOFF_M) openingDems.push('arashiyama');
  const kameokaVis = boxVisibility(eye, bearing, DEM_BOXES.kameokaCampus);
  if (kameokaVis.inCone && kameokaVis.minDist < NEAR_CUTOFF_M) openingDems.push('kameokaCampus');
  const ahead10km = {
    x: eye.x + Math.sin(bearing * RAD) * 10000,
    z: eye.z - Math.cos(bearing * RAD) * 10000,
  };
  const needOuter = !insideWithMargin(eye, FAR_DEM_BOX, 3000) || !insideWithMargin(ahead10km, FAR_DEM_BOX, 0);
  if (needOuter) openingDems.push('outer');
  const openingSet = new Set<DemSlot>(openingDems);
  const deferredDems = OPTIONAL_DEM_ORDER.filter(slot => !openingSet.has(slot));
  const useNearForestGrids = insideWithMargin(eye, NEAR_FOREST_BOX, 1500);
  return {
    openingDems,
    deferredDems,
    useNearForestGrids,
    loadOuterPhotoAtOpen: needOuter,
    postOpenStages: POST_OPEN_STAGES,
  };
}

/**
 * Rank surrounding Kyoto basin surveys and the `lines-basin-transport.bin` mid-band road/lamp
 * network strictly by camera forward frustum and distance. Used at boot and on every viewpoint
 * switch so foreground & midground 3D cities always load ahead of distant/off-axis districts.
 */
export function planViewStreaming(
  view: Pick<ViewDef, 'eye' | 'bearing'>,
  activeRegionId: string | null = null,
): ViewStreamEntry[] {
  const { eye, bearing } = view;
  const keys: { key: StreamSurveyKey; box: Box; requireAllInCone?: boolean }[] = [
    { key: 'basinTransport', box: BASIN_TRANSPORT_BOX },
    { key: 'south', box: SURROUNDING_BOXES.south },
    { key: 'otokuni', box: SURROUNDING_BOXES.otokuni },
    { key: 'otokuniTennozan', box: SURROUNDING_BOXES.otokuniTennozan },
    { key: 'yamashina', box: SURROUNDING_BOXES.yamashina },
    { key: 'yamashinaBasin', box: SURROUNDING_BOXES.yamashinaBasin },
    { key: 'eastBackdrop', box: SURROUNDING_BOXES.eastBackdrop },
    { key: 'biwa', box: SURROUNDING_BOXES.biwa, requireAllInCone: true },
  ];
  const entries: ViewStreamEntry[] = keys.map(({ key, box, requireAllInCone }) => {
    const { inCone, minDist } = boxVisibility(eye, bearing, box);
    const tier: LoadTier = !inCone
      ? 'onInteract'
      : requireAllInCone || minDist < NEAR_CUTOFF_M
        ? 'opening'
        : 'afterOpen';
    let priority: number;
    if (key === 'basinTransport') {
      // Compact 238 KB real road + 3D streetlamp backbone for z=6200..13300: promote right behind
      // the active foreground region (-3) whenever it lies in the forward cone within 8 km.
      priority = inCone && minDist < 8000 ? -2 : inCone ? 0 : 2;
    } else if (key === 'otokuniTennozan' && activeRegionId === 'tennozan') {
      // `region-tennozan` already mounts these exact footprints and hides `otokuni-tennozan`;
      // defer it so it never wastes 3 s ahead of visible Muko/Katsura (`otokuni`) and `south`.
      priority = 4;
    } else if (key === 'yamashina' && activeRegionId === 'yamashina') {
      priority = 4;
    } else if (key === 'south' && activeRegionId === 'south') {
      priority = 4;
    } else if (tier === 'opening') {
      priority = -1;
    } else if (tier === 'afterOpen') {
      priority = 3;
    } else {
      priority = 5;
    }
    return { key, tier, inCone, minDist, priority };
  });
  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.inCone !== b.inCone) return a.inCone ? -1 : 1;
    return a.minDist - b.minDist;
  });
  return entries;
}
