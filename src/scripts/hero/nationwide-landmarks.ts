import * as THREE from 'three';
import type { BuildingColliderWorld, ColliderPrimitive } from './building-collider.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, toLocal } from './geo.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import { tileMetresPerDegree } from './render-origin.ts';
import { voxelMeshToGeometry } from './voxel/voxel-mesher.ts';
import { VOXEL_SHADE_GLSL, VoxelLightRig, type VoxelPointLight } from './voxel/voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh } from './voxel/voxel-types.ts';
import {
  buildNationwideLandmarkPayload,
  buildNationwideLandmarkRaw,
  type NationwideLandmarkId,
  type NationwideLandmarkPayload,
  type NationwideLandmarkWorkerRequest,
  type NationwideLandmarkWorkerResponse,
} from './nationwide-landmarks.worker.ts';

export type { NationwideLandmarkId };
export type SceneEnv = Env;

export interface NationwideExclusionPoint {
  readonly lat: number;
  readonly lon: number;
  readonly radiusM: number;
  readonly roadRadiusM?: number;
}

export interface NationwideLandmarkSpec {
  id: NationwideLandmarkId;
  region: string;
  ja: string;
  en: string;
  lat: number;
  lon: number;
  wx: number;
  wz: number;
  heightM: number;
  exclusionRadiusM: number;
  /** Optional tighter MVT road/traffic exclusion radius (metres); defaults to `exclusionRadiusM`. */
  roadExclusionRadiusM?: number;
  /** Optional secondary exclusion circles covering elongated spans (e.g. Rainbow Bridge 798 m, Fuji TV, Itsukushima Shrine). */
  exclusionPoints?: readonly NationwideExclusionPoint[];
  waterLevel?: boolean;
}

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideLandmarksOptions {
  collider?: BuildingColliderWorld | null;
  /** Force synchronous pure-function meshing fallback instead of spawning a Web Worker. */
  disableWorker?: boolean;
}

export interface NationwideLandmarksController {
  group: THREE.Group;
  update(
    camWx: number,
    camWz: number,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
    camY?: number,
  ): void;
  setCollider(collider: BuildingColliderWorld | null): void;
  getWarmupGroup(): THREE.Group;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void>;
  getMountedIds(): NationwideLandmarkId[];
  getPendingCount(): number;
  getLightRig(): VoxelLightRig;
  dispose(): void;
}

/** Sun-shadow caster layer matching `SHADOW_LAYER` in `shadow.ts`. */
const SHADOW_LAYER = 1;
/** Horizontal mount radius in metres (lazy mount when approaching within 48 km). */
const MOUNT_RADIUS_M = 48_000;
/** Horizontal dispose radius in metres (16 km hysteresis prevents thrashing). */
const UNMOUNT_RADIUS_M = 64_000;
/** Minimum ground elevation delta (metres) before re-seating a mounted landmark on higher-res DEM arrival. */
const GROUND_RESEAT_EPS_M = 0.5;
/** Mount at most 1 heavy landmark per frame to eliminate teleport frame stalls. */
const MAX_MOUNTS_PER_FRAME = 1;
/** Maximum camera distance (metres) for selecting nearest landmark floodlights into `VoxelLightRig`. */
const LANDMARK_LIGHT_RANGE_M = 24_000;
/** Collider source ID prefix in `BuildingColliderWorld`. */
const COLLIDER_ID_PREFIX = 'nationwide-landmark-';

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

// Local -Z looks at the summit, hence the front (+Z) points back at the
// photographer. Convert Kyoto-plane deltas to the render scale at the site.
function fujiBackdropYaw(lat: number, lon: number): number {
  const summit = toLocal(35.360626, 138.727363);
  const site = toLocal(lat, lon);
  const [mx, mz] = tileMetresPerDegree(lat);
  return Math.atan2((site.x - summit.x) * mx / M_PER_DEG_LON, (site.z - summit.z) * mz / M_PER_DEG_LAT);
}

const HONCHO_YAW = fujiBackdropYaw(35.1615, 138.6762);

/** Geographic yaw orientation (radians, right-handed Y-up) applied at mesh mount so geometry keeps strict cardinal normals. */
const LANDMARK_YAW_RAD: Partial<Record<NationwideLandmarkId, number>> = {
  // Shibaura (NW) -> Daiba (SE) crossing across Tokyo Bay (~26.5 deg SE)
  'rainbow-bridge': -0.46,
  // Faces Miyajima strait / Seto Inland Sea approach (~35 deg NW-SE)
  'itsukushima-torii': 0.61,
  // Seiden palace terrace faces WSW over Naha (~15 deg)
  'shuri-castle': -0.26,
  // Cosmo Clock 21 wheel plane faces Minato Mirai / Yokohama Bay
  'cosmo-clock-21': 0.55,
  // Fuji TV Odaiba HQ faces Rainbow Bridge & Tokyo Bay
  'fuji-tv-odaiba': -0.52,
  // Itsukushima Shrine main sanctuary & Hirabutai face NW directly toward the Floating Torii
  'itsukushima-shrine': 0.61,
  // Chureito Pagoda angled naturally on Arakurayama ridge overlooking Mt. Fuji
  'chureito-pagoda': 0.42,
  'kawaguchiko-lawson': fujiBackdropYaw(35.4988, 138.7689), // NNE facade, SSW view
  'hakone-heiwa-torii': fujiBackdropYaw(35.2028, 139.0222),
  'fuji-honcho-street': HONCHO_YAW,
  // Yokohama waterfront buildings aligned along Shinko Pier & Minato Mirai promenade
  'yokohama-akarenga': -0.55,
  'yokohama-intercontinental': 0.58,
  // Asakusa Senso-ji N-S approach axis (Kaminarimon +Z -> Hondo -Z, Pagoda -X, Skytree ENE)
  'asakusa-sensoji': 0.05,
  // Sendai Aoba Castle overlook: Date Masamune (+X) faces ENE directly across Hirose River toward Trust Tower
  'aoba-castle-masamune': 0.18,
  // Hiroshima Atomic Bomb Dome angled along Motoyasu River bend
  'hiroshima-genbaku-dome': -0.35,
  // Miyajima Five-Story Pagoda & Senjokaku aligned with Itsukushima Shrine terrace
  'miyajima-pagoda': 0.61,
  // Matsuyama Dogo Onsen Honkan front porch facing SW plaza
  'matsuyama-dogo': -0.22,
  // Wave 3 iconic Japan spots
  // Tokyo Station Marunouchi facade angled -14 deg matching true Gyoko-dori axis (local -X -> WNW 284 deg)
  'tokyo-station': -0.24,
  // Otaru Canal runs SE->NW (+Z at Asakusabashi Bridge 148 deg looking NNW 328 deg)
  'otaru-canal': 0.56,
  // Ginzan Onsen canyon stream aligned along true valley floor (+Z downstream WNW 288 deg -> -Z upstream ESE 108 deg)
  'ginzan-onsen': -1.885,
  // Ise Jingu Uji Bridge spans WSW (248 deg, +Z outer plaza) -> ENE (68 deg, -Z Naiku sanctuary)
  'ise-jingu-ujibashi': -1.19,
  // Kurashiki Bikan canal runs SSE (+Z 166 deg) -> NNW (-Z 346 deg)
  'kurashiki-bikan': 0.25,
  // Kumamoto Castle subtle natural bastion skew
  'kumamoto-castle': 0.12,
  // Tsunoshima Bridge spans ESE (+X mainland headland) -> WNW (-X Tsunoshima Island, 299 deg)
  'tsunoshima-bridge': -0.51,
  // Wave 4 iconic photography destinations (aligned with true coastlines, peaks, valleys & spans)
  'matsushima-godaido': 0.873,
  'hirosaki-castle': 0.25,
  'biei-blue-pond': -2.409,
  'enoshima-sea-candle': -0.35,
  'kamikochi-kappa-bridge': -0.21,
  'takayama-sanmachi': -0.14,
  'nachi-falls-pagoda': -0.436,
  'seto-ohashi': -1.22,
  'takachiho-gorge': -0.611,
  'cape-manzamo': 1.309,
  'tokyo-metropolitan-gov': -0.05,
};

/** Generate geographic `exclusionPoints` along a rotated local metric offset list `([localX, localZ, radiusM, roadRadiusM?])`. */
function makeLocalExclusionPoints(
  lat: number,
  lon: number,
  yawRad: number,
  offsets: readonly (readonly [number, number, number] | readonly [number, number, number, number])[],
): readonly NationwideExclusionPoint[] {
  const [mLon, mLat] = tileMetresPerDegree(lat);
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return Object.freeze(
    offsets.map(([lx, lz, radiusM, roadRadiusM]) => {
      // Matches Three.js rotation.y = yawRad: dxM = lx*cos + lz*sin, dzM = -lx*sin + lz*cos (+Z is south)
      const dxM = lx * c + lz * s;
      const dzM = -lx * s + lz * c;
      const pt: NationwideExclusionPoint =
        typeof roadRadiusM === 'number'
          ? { lat: lat - dzM / mLat, lon: lon + dxM / mLon, radiusM, roadRadiusM }
          : { lat: lat - dzM / mLat, lon: lon + dxM / mLon, radiusM };
      return Object.freeze(pt);
    }),
  );
}

function makeSpec(
  id: NationwideLandmarkId,
  region: string,
  ja: string,
  en: string,
  lat: number,
  lon: number,
  heightM: number,
  exclusionRadiusM: number,
  opts?: {
    waterLevel?: boolean;
    roadExclusionRadiusM?: number;
    exclusionPoints?: readonly NationwideExclusionPoint[];
  },
): NationwideLandmarkSpec {
  const local = toLocal(lat, lon);
  const spec: NationwideLandmarkSpec = {
    id,
    region,
    ja,
    en,
    lat,
    lon,
    wx: local.x,
    wz: local.z,
    heightM,
    exclusionRadiusM,
  };
  if (typeof opts?.roadExclusionRadiusM === 'number' && Number.isFinite(opts.roadExclusionRadiusM)) {
    spec.roadExclusionRadiusM = opts.roadExclusionRadiusM;
  }
  if (opts?.exclusionPoints && opts.exclusionPoints.length > 0) {
    spec.exclusionPoints = opts.exclusionPoints;
  }
  if (opts?.waterLevel) {
    spec.waterLevel = true;
  }
  return Object.freeze(spec);
}

const RAINBOW_BRIDGE_EXCLUSION_POINTS = makeLocalExclusionPoints(
  35.636564,
  139.763144,
  LANDMARK_YAW_RAD['rainbow-bridge'] ?? 0,
  [
    [-740, 0, 50, 58],
    [-650, 0, 50, 58],
    [-560, 0, 50, 58],
    [-470, 0, 58, 58],
    [-380, 0, 85, 58],
    [-285, 0, 85, 58],
    [-190, 0, 65, 58],
    [-95, 0, 65, 58],
    [0, 0, 90, 58],
    [95, 0, 65, 58],
    [190, 0, 65, 58],
    [285, 0, 85, 58],
    [380, 0, 85, 58],
    [470, 0, 58, 58],
    [560, 0, 50, 58],
    [650, 0, 50, 58],
    [740, 0, 50, 58],
    [805, 0, 48, 58],
  ],
);

const FUJI_TV_EXCLUSION_POINTS = makeLocalExclusionPoints(
  35.627,
  139.7745,
  LANDMARK_YAW_RAD['fuji-tv-odaiba'] ?? 0,
  [
    [-75, 0, 62],
    [0, 0, 75],
    [75, 0, 62],
  ],
);

const ITSUKUSHIMA_SHRINE_EXCLUSION_POINTS = makeLocalExclusionPoints(
  34.296,
  132.3198,
  LANDMARK_YAW_RAD['itsukushima-shrine'] ?? 0,
  [
    [-32, -4, 30],
    [0, -8, 36],
    [32, -4, 30],
  ],
);

export const NATIONWIDE_LANDMARK_SPECS: readonly NationwideLandmarkSpec[] = Object.freeze([
  // Original 10 surveyed nationwide landmarks (100% backwards-compatible IDs & ordering)
  makeSpec('tokyo-skytree', 'Kanto', '東京スカイツリー', 'Tokyo Skytree', 35.710063, 139.8107, 634, 130, { roadExclusionRadiusM: 38 }),
  makeSpec('tokyo-tower', 'Kanto', '東京タワー', 'Tokyo Tower', 35.658581, 139.745433, 333, 75, { roadExclusionRadiusM: 32 }),
  makeSpec('rainbow-bridge', 'Kanto', 'レインボーブリッジ', 'Rainbow Bridge', 35.636564, 139.763144, 126, 90, {
    waterLevel: true,
    roadExclusionRadiusM: 42,
    exclusionPoints: RAINBOW_BRIDGE_EXCLUSION_POINTS,
  }),
  makeSpec('yokohama-landmark', 'Kanto', '横浜ランドマークタワー', 'Yokohama Landmark Tower', 35.454954, 139.631386, 296, 70, { roadExclusionRadiusM: 42 }),
  makeSpec('nagoya-castle', 'Chubu', '名古屋城', 'Nagoya Castle', 35.185588, 136.899064, 48, 82),
  makeSpec('sapporo-tv-tower', 'Hokkaido', 'さっぽろテレビ塔', 'Sapporo TV Tower', 43.061096, 141.356432, 147, 40, { roadExclusionRadiusM: 22 }),
  makeSpec('sendai-trust-tower', 'Tohoku', '仙台トラストタワー', 'Sendai Trust Tower', 38.256556, 140.876417, 180, 55, { roadExclusionRadiusM: 34 }),
  makeSpec('itsukushima-torii', 'Chugoku', '厳島神社 大鳥居', 'Itsukushima Floating Torii', 34.297789, 132.318075, 16.6, 35, {
    waterLevel: true,
  }),
  makeSpec('fukuoka-tower', 'Kyushu', '福岡タワー', 'Fukuoka Tower', 33.593282, 130.35151, 234, 50, { roadExclusionRadiusM: 24 }),
  makeSpec('shuri-castle', 'Okinawa', '首里城 正殿', 'Shuri Castle Seiden', 26.217014, 127.719517, 16, 75),
  // 6 new iconic Option-B orthogonal voxel landmarks
  makeSpec('shibuya-scramble', 'Kanto', '渋谷スクランブル交差点', 'Shibuya Scramble Crossing', 35.6595, 139.7004, 48, 82, { roadExclusionRadiusM: 46 }),
  makeSpec('cosmo-clock-21', 'Kanto', 'コスモクロック21', 'Cosmo Clock 21 Ferris Wheel', 35.4553, 139.6368, 112.5, 65, { roadExclusionRadiusM: 34 }),
  makeSpec('fuji-tv-odaiba', 'Kanto', 'フジテレビ本社ビル', 'Fuji TV Odaiba HQ', 35.627, 139.7745, 123, 90, {
    roadExclusionRadiusM: 58,
    exclusionPoints: FUJI_TV_EXCLUSION_POINTS,
  }),
  makeSpec('goryokaku-tower', 'Hokkaido', '五稜郭タワー', 'Goryokaku Tower', 41.7946, 140.7539, 107, 45, { roadExclusionRadiusM: 24 }),
  makeSpec('itsukushima-shrine', 'Chugoku', '厳島神社 本社・回廊', 'Itsukushima Shrine Pavilion & Corridors', 34.296, 132.3198, 11, 55, {
    waterLevel: true,
    exclusionPoints: ITSUKUSHIMA_SHRINE_EXCLUSION_POINTS,
  }),
  makeSpec('chureito-pagoda', 'Chubu', '忠霊塔（新倉山浅間公園）', 'Chureito Pagoda', 35.5013, 138.8014, 19.5, 35),
  makeSpec('kawaguchiko-lawson', 'Chubu', '河口湖駅前ローソン', 'Kawaguchiko Station Lawson', 35.4988, 138.7689, 4.8, 38, {
    exclusionPoints: makeLocalExclusionPoints(35.4988, 138.7689, fujiBackdropYaw(35.4988, 138.7689), [
      [0, -42, 34], [0, 28, 28],
    ]),
  }),
  makeSpec('hakone-heiwa-torii', 'Kanto', '箱根神社 平和の鳥居', 'Hakone Shrine Heiwa-no-Torii', 35.2028, 139.0222, 12.2, 34, {
    exclusionPoints: makeLocalExclusionPoints(35.2028, 139.0222, fujiBackdropYaw(35.2028, 139.0222), [
      [48, -10, 42], [90, -20, 48],
    ]),
  }),
  makeSpec('fuji-honcho-street', 'Chubu', '富士本町通り', 'Fuji Honcho Street', 35.1615, 138.6762, 28, 68, {
    exclusionPoints: makeLocalExclusionPoints(35.1615, 138.6762, HONCHO_YAW, [
      [0, -82, 34], [0, -55, 28], [0, -27, 26], [0, 0, 26], [0, 27, 26], [0, 55, 28],
    ]),
  }),
  makeSpec('fuji-shinkansen-viaduct', 'Chubu', '富士山と東海道新幹線', 'Fuji Shinkansen Viaduct', 35.1456, 138.7274, 8.5, 65, {
    exclusionPoints: makeLocalExclusionPoints(35.1456, 138.7274, 0, [
      [-70, 0, 32], [-35, 0, 32], [0, 0, 36], [35, 0, 32], [70, 0, 32],
      [-55, 55, 58], [0, 62, 68], [55, 55, 58], [0, 105, 55],
      [-90, -70, 58], [0, -70, 68], [90, -70, 58],
      [-60, -145, 68], [0, -145, 78], [60, -145, 68],
      [0, -210, 75],
    ]),
  }),
  // 14 new nationwide flagship landmarks across East, North, Central, West & South Japan
  makeSpec('yokohama-akarenga', 'Kanto', '横浜赤レンガ倉庫', 'Yokohama Red Brick Warehouse', 35.4526, 139.6429, 16, 68),
  makeSpec('yokohama-intercontinental', 'Kanto', 'ヨコハマ グランド インターコンチネンタル', 'Yokohama Grand InterContinental', 35.4573, 139.6378, 140, 58, { roadExclusionRadiusM: 36 }),
  makeSpec('asakusa-sensoji', 'Kanto', '浅草寺・雷門・五重塔', 'Asakusa Senso-ji & Kaminarimon', 35.713, 139.7966, 53, 66, {
    exclusionPoints: makeLocalExclusionPoints(35.713, 139.7966, 0.05, [
      [0, -34, 42], [0, 0, 42], [0, 38, 38],
    ]),
  }),
  makeSpec('aoba-castle-masamune', 'Tohoku', '仙台城跡・伊達政宗騎馬像', 'Aoba Castle & Date Masamune Statue', 38.2528, 140.8562, 20, 44),
  makeSpec('sapporo-odori-ensemble', 'Hokkaido', '北海道庁旧本庁舎（赤れんが庁舎）', 'Former Hokkaido Red Brick Office', 43.064, 141.3479, 33, 58),
  makeSpec('goryokaku-star-fort', 'Hokkaido', '五稜郭・函館奉行所', 'Goryokaku Star Fort & Bugyosho', 41.7968, 140.7568, 16, 125),
  makeSpec('hakodate-summit', 'Hokkaido', '函館山山頂展望台', 'Mt. Hakodate Summit Observatory', 41.7592, 140.7037, 18, 34),
  makeSpec('shirakawago-village', 'Chubu', '白川郷・合掌造り集落', 'Shirakawa-go Gassho Village', 36.2578, 136.9062, 14, 72),
  makeSpec('matsumoto-castle', 'Chubu', '松本城', 'Matsumoto Castle', 36.2387, 137.9689, 30, 66),
  makeSpec('kanazawa-kenrokuen', 'Chubu', '金沢・兼六園・石川門', 'Kanazawa Kenrokuen & Ishikawa-mon', 36.5621, 136.6626, 16, 60),
  makeSpec('hiroshima-genbaku-dome', 'Chugoku', '広島・原爆ドーム', 'Hiroshima Atomic Bomb Dome', 34.3955, 132.4536, 25, 56),
  makeSpec('miyajima-pagoda', 'Chugoku', '宮島・五重塔・千畳閣', 'Miyajima Five-Story Pagoda & Senjokaku', 34.2966, 132.3219, 28, 40),
  makeSpec('matsuyama-dogo', 'Chugoku', '道後温泉本館・松山', 'Dogo Onsen Honkan · Matsuyama', 33.852, 132.7864, 24, 54),
  makeSpec('fukuoka-momochi', 'Kyushu', 'みずほPayPayドーム福岡', 'Mizuho PayPay Dome Fukuoka', 33.5954, 130.3621, 68, 118, { roadExclusionRadiusM: 88 }),
  // Wave 3: 10 signature Japanese photography destinations (East, North, Central, West & South Japan)
  makeSpec('tokyo-station', 'Kanto', '東京駅 丸の内駅舎', 'Tokyo Station Marunouchi', 35.681236, 139.767125, 46, 68, {
    roadExclusionRadiusM: 48,
    exclusionPoints: makeLocalExclusionPoints(35.681236, 139.767125, -0.24, [
      [0, -40, 42], [0, 0, 46], [0, 40, 42], [-42, 0, 36],
    ]),
  }),
  makeSpec('kamakura-daibutsu', 'Kanto', '鎌倉大仏・高徳院', 'Great Buddha of Kamakura', 35.3167, 139.53573, 13.4, 34),
  makeSpec('nikko-toshogu', 'Kanto', '日光東照宮・陽明門', 'Nikko Toshogu Yomeimon Gate', 36.75806, 139.59889, 36, 52),
  makeSpec('otaru-canal', 'Hokkaido', '小樽運河', 'Otaru Canal', 43.1994, 141.0017, 14, 62, {
    exclusionPoints: makeLocalExclusionPoints(43.1994, 141.0017, 0.56, [
      [0, -34, 46], [0, 0, 48], [0, 34, 46],
    ]),
  }),
  makeSpec('ginzan-onsen', 'Tohoku', '銀山温泉', 'Ginzan Onsen', 38.5701, 140.5305, 18, 52, {
    exclusionPoints: makeLocalExclusionPoints(38.5701, 140.5305, -1.885, [
      [0, -28, 34], [0, 0, 36], [0, 28, 34],
    ]),
  }),
  makeSpec('ise-jingu-ujibashi', 'Chubu', '伊勢神宮・宇治橋大鳥居', 'Ise Jingu Uji Bridge & Torii', 34.455, 136.7258, 16, 64, {
    exclusionPoints: makeLocalExclusionPoints(34.455, 136.7258, -1.19, [
      [0, -40, 36], [0, 0, 38], [0, 40, 36],
    ]),
  }),
  makeSpec('kurashiki-bikan', 'Chugoku', '倉敷美観地区', 'Kurashiki Bikan Historical Quarter', 34.5963, 133.7717, 14, 54, {
    exclusionPoints: makeLocalExclusionPoints(34.5963, 133.7717, 0.25, [
      [0, -30, 34], [0, 0, 36], [0, 30, 34],
    ]),
  }),
  makeSpec('izumo-taisha', 'Chugoku', '出雲大社・神楽殿', 'Izumo Taisha Kaguraden', 35.4019, 132.6855, 24, 48),
  makeSpec('kumamoto-castle', 'Kyushu', '熊本城 天守閣', 'Kumamoto Castle', 32.80619, 130.70583, 46, 58),
  makeSpec('tsunoshima-bridge', 'Chugoku', '角島大橋', 'Tsunoshima Bridge', 34.3547, 130.8925, 28, 80, {
    waterLevel: true,
    roadExclusionRadiusM: 60,
    exclusionPoints: makeLocalExclusionPoints(34.3547, 130.8925, -0.51, [
      [-300, -10, 68, 60], [-200, -10, 68, 60], [-100, -10, 68, 60], [0, -10, 80, 60], [100, -10, 68, 60], [200, -10, 68, 60], [300, -10, 68, 60],
    ]),
  }),
  // Wave 4: 10 signature Japanese photography landmarks completing Nihon Sankei (Matsushima) & all regions
  makeSpec('matsushima-godaido', 'Tohoku', '松島・五大堂', 'Matsushima Godaido', 38.3688, 141.0641, 14, 42, {
    waterLevel: true,
  }),
  makeSpec('hirosaki-castle', 'Tohoku', '弘前城・桜の堀', 'Hirosaki Castle & Sakura Moat', 40.6075, 140.4640, 22, 54),
  makeSpec('biei-blue-pond', 'Hokkaido', '美瑛・白金青い池', 'Shirogane Blue Pond · Biei', 43.4934, 142.6140, 15, 62),
  makeSpec('enoshima-sea-candle', 'Kanto', '江の島シーキャンドル', 'Enoshima Sea Candle', 35.2997, 139.4785, 60, 48, {
    roadExclusionRadiusM: 30,
  }),
  makeSpec('kamikochi-kappa-bridge', 'Chubu', '上高地・河童橋', 'Kamikochi Kappa Bridge', 36.2485, 137.6378, 18, 56),
  makeSpec('takayama-sanmachi', 'Chubu', '飛騨高山・中橋と古い町並み', 'Hida Takayama Sanmachi & Nakabashi', 36.1422, 137.2597, 14, 52, {
    exclusionPoints: makeLocalExclusionPoints(36.1422, 137.2597, -0.14, [
      [0, -28, 34], [0, 0, 36], [0, 28, 34],
    ]),
  }),
  makeSpec('nachi-falls-pagoda', 'Chubu', '那智の滝・青岸渡寺三重塔', 'Nachi Falls & Seiganto-ji Pagoda', 33.6753, 135.8876, 133, 72),
  makeSpec('seto-ohashi', 'Chugoku', '瀬戸大橋', 'Seto Ohashi Great Bridge', 34.3910, 133.8165, 194, 92, {
    waterLevel: true,
    roadExclusionRadiusM: 58,
    exclusionPoints: makeLocalExclusionPoints(34.3910, 133.8165, -1.22, [
      [-370, 0, 82, 58], [-280, 0, 76, 58], [-190, 0, 76, 58], [-95, 0, 68, 58],
      [0, 0, 92, 58], [95, 0, 68, 58], [190, 0, 76, 58], [280, 0, 76, 58], [370, 0, 82, 58],
    ]),
  }),
  makeSpec('takachiho-gorge', 'Kyushu', '高千穂峡・真名井の滝', 'Takachiho Gorge & Manai Falls', 32.7011, 131.3005, 34, 54, {
    roadExclusionRadiusM: 40,
    exclusionPoints: makeLocalExclusionPoints(32.7011, 131.3005, -0.611, [
      [0, -52, 46, 40], [0, -92, 54, 44],
    ]),
  }),
  makeSpec('cape-manzamo', 'Okinawa', '沖縄・万座毛', 'Cape Manzamo · Okinawa', 26.5050, 127.8490, 22, 50, {
    waterLevel: true,
  }),
  makeSpec('tokyo-metropolitan-gov', 'Kanto', '東京都庁第一本庁舎', 'Tokyo Metropolitan Government Building', 35.6895, 139.6917, 243, 72, {
    roadExclusionRadiusM: 62,
    exclusionPoints: makeLocalExclusionPoints(35.6895, 139.6917, -0.05, [
      [18, -32, 42, 38],
      [18, 32, 42, 38],
    ]),
  }),
]);

const SPEC_BY_ID = new Map<NationwideLandmarkId, NationwideLandmarkSpec>(
  NATIONWIDE_LANDMARK_SPECS.map((s) => [s.id, s]),
);

/** Precomputed flat lookup for zero-allocation exclusion queries covering both primary centers & span `exclusionPoints`. */
const EXCLUSION_TABLE: readonly { wx: number; wz: number; r: number; r2: number }[] = (() => {
  const out: { wx: number; wz: number; r: number; r2: number }[] = [];
  for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
    const s = NATIONWIDE_LANDMARK_SPECS[i];
    out.push({ wx: s.wx, wz: s.wz, r: s.exclusionRadiusM, r2: s.exclusionRadiusM * s.exclusionRadiusM });
    if (s.exclusionPoints) {
      for (let j = 0; j < s.exclusionPoints.length; j++) {
        const pt = s.exclusionPoints[j];
        const lp = toLocal(pt.lat, pt.lon);
        out.push({ wx: lp.x, wz: lp.z, r: pt.radiusM, r2: pt.radiusM * pt.radiusM });
      }
    }
  }
  return out;
})();

/**
 * Fast spatial exclusion test so MVT buildings never clip through sculpted nationwide landmarks
 * (including Rainbow Bridge's full 798 m span, Fuji TV's twin wings, and Itsukushima sea corridors).
 */
export function isNearNationwideLandmark(wx: number, wz: number): boolean {
  for (let i = 0; i < EXCLUSION_TABLE.length; i++) {
    const e = EXCLUSION_TABLE[i];
    const dx = wx - e.wx;
    if (dx > e.r || dx < -e.r) continue;
    const dz = wz - e.wz;
    if (dz > e.r || dz < -e.r) continue;
    if (dx * dx + dz * dz <= e.r2) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Accurate Collision Primitive Envelopes (Kyoto-local world space)
// ---------------------------------------------------------------------------

/**
 * Build accurate OBB/cylinder collision envelopes for a mounted nationwide landmark in Kyoto-local
 * world space so Golden Eagles and Boeing 787 airliners collide solidly with towers, castles,
 * Ferris wheels, and bridge pylons/decks while keeping open archways & shipping channels flyable.
 */
export function buildNationwideLandmarkColliders(
  id: NationwideLandmarkId,
  baseY: number,
): ColliderPrimitive[] {
  const spec = getNationwideLandmarkSpec(id);
  const yaw = LANDMARK_YAW_RAD[id] ?? 0;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const [mLon, mLat] = tileMetresPerDegree(spec.lat);
  const invSx = M_PER_DEG_LON / mLon;
  const invSy = M_PER_DEG_LAT / mLat;
  const scaleXZ = (invSx + invSy) * 0.5;

  const toWorld = (lx: number, lz: number): [number, number] => {
    const dxM = lx * c + lz * s;
    const dzM = -lx * s + lz * c;
    return [spec.wx + dxM * invSx, spec.wz + dzM * invSy];
  };

  const obb = (
    lx: number,
    lz: number,
    hx: number,
    hz: number,
    y0: number,
    y1: number,
    elevated = false,
  ): ColliderPrimitive => {
    const [x, z] = toWorld(lx, lz);
    return {
      kind: 'obb',
      x,
      z,
      hx: hx * scaleXZ,
      hz: hz * scaleXZ,
      // building-collider.ts uses u = (cos(a), sin(a)), opposite sign to Three.js rotation.y
      angle: -yaw,
      yBase: baseY + y0,
      yTop: baseY + y1,
      ...(elevated ? { elevated: true } : {}),
    };
  };

  const cyl = (
    lx: number,
    lz: number,
    r: number,
    y0: number,
    y1: number,
    elevated = false,
  ): ColliderPrimitive => {
    const [x, z] = toWorld(lx, lz);
    return {
      kind: 'cylinder',
      x,
      z,
      r: r * scaleXZ,
      yBase: baseY + y0,
      yTop: baseY + y1,
      ...(elevated ? { elevated: true } : {}),
    };
  };

  switch (id) {
    case 'tokyo-skytree':
      return [
        cyl(0, 0, 35, 0, 20),
        cyl(0, 0, 24, 20, 180),
        cyl(0, 0, 15, 180, 336),
        cyl(0, 0, 21, 336, 364),
        cyl(0, 0, 12, 364, 441),
        cyl(0, 0, 14.5, 441, 460),
        cyl(0, 0, 6.5, 460, 570),
        cyl(0, 0, 2.5, 570, 634),
      ];
    case 'tokyo-tower':
      return [
        obb(0, 0, 21, 21, 0, 22),
        obb(0, 0, 30, 30, 22, 75),
        obb(0, 0, 20, 20, 75, 144),
        obb(0, 0, 15, 15, 144, 160),
        obb(0, 0, 8.5, 8.5, 160, 246),
        obb(0, 0, 7.5, 7.5, 246, 259),
        obb(0, 0, 3.5, 3.5, 259, 333),
      ];
    case 'rainbow-bridge':
      return [
        // Twin concrete anchorages at +-390 m
        obb(-390, 0, 12, 18, 0, 57),
        obb(390, 0, 12, 18, 0, 57),
        // West H-pylon legs + crossbeams (+-285 m, open arch above deck)
        obb(-285, -15, 5, 5, 0, 126),
        obb(-285, 15, 5, 5, 0, 126),
        obb(-285, 0, 5, 16, 82, 90, true),
        obb(-285, 0, 5, 16, 114, 124, true),
        // East H-pylon legs + crossbeams
        obb(285, -15, 5, 5, 0, 126),
        obb(285, 15, 5, 5, 0, 126),
        obb(285, 0, 5, 16, 82, 90, true),
        obb(285, 0, 5, 16, 114, 124, true),
        // Elevated 798 m double-deck roadway (shipping channel underneath remains open!)
        obb(0, 0, 399, 13, 49, 60, true),
        // Shibaura (-X) & Odaiba (+X) approach viaduct decks
        obb(-580, 0, 180, 12, 16, 52, true),
        obb(604, 0, 204, 12, 14, 52, true),
      ];
    case 'yokohama-landmark':
      return [
        obb(0, 0, 33, 33, 0, 100),
        obb(0, 0, 27, 27, 100, 200),
        obb(0, 0, 21, 21, 200, 296),
      ];
    case 'nagoya-castle':
      return [
        obb(0, 0, 20, 18, 0, 12),
        obb(0, 0, 16, 14, 12, 30),
        obb(0, 0, 11, 9.5, 30, 48),
      ];
    case 'sapporo-tv-tower':
      return [
        obb(0, 0, 16, 16, 0, 17),
        obb(0, 0, 11, 11, 17, 87),
        obb(0, 0, 10, 10, 87, 100),
        obb(0, 0, 5, 5, 100, 147),
      ];
    case 'sendai-trust-tower':
      return [
        obb(0, 0, 25, 20, 0, 22),
        obb(0, 0, 21, 16, 22, 148),
        obb(0, 0, 16, 12, 148, 180),
      ];
    case 'itsukushima-torii':
      return [
        // Twin main + chigo-bashira pillar clusters (central sea archway remains passable!)
        obb(-5.4, 0, 1.6, 4.2, 0, 13.5),
        obb(5.4, 0, 1.6, 4.2, 0, 13.5),
        // Overhead nuki + kasagi roof beam
        obb(0, 0, 12.0, 2.2, 9.8, 16.6, true),
      ];
    case 'fukuoka-tower':
      return [
        cyl(0, 0, 19, 0, 80),
        cyl(0, 0, 12, 80, 158),
        cyl(0, 0, 3.2, 158, 234),
      ];
    case 'shuri-castle':
      return [
        obb(0, 0, 18.5, 13.5, 0, 4),
        obb(0, 0, 15.5, 10.5, 4, 16),
      ];
    case 'shibuya-scramble':
      return [
        // SHIBUYA 109 cylindrical tower (NW)
        cyl(-25.5, -24.0, 12.5, 0, 48),
        // QFRONT giant LED vision tower (NE)
        obb(29.0, -28.0, 13.5, 12.5, 0, 46),
        // Framing Center-Gai (SW) & Hachiko Square (SE) commercial towers
        obb(-28.0, 28.0, 13.5, 12.0, 0, 37),
        obb(28.5, 29.0, 12.5, 11.5, 0, 40),
      ];
    case 'cosmo-clock-21':
      return [
        obb(0, 0, 33, 12, 0, 14),
        obb(0, 0, 51, 7.5, 12, 112.5),
      ];
    case 'fuji-tv-odaiba':
      return [
        obb(0, 0, 98, 28, 0, 22),
        obb(-55, 0, 33, 22, 22, 124),
        obb(55, 0, 33, 22, 22, 124),
        // Suspended Hachitama titanium sphere + sky corridors
        cyl(0, 14, 16.5, 64, 96, true),
        obb(0, -10, 22, 6, 48, 54, true),
        obb(0, -10, 22, 6, 76, 82, true),
        obb(0, -10, 22, 6, 104, 110, true),
      ];
    case 'goryokaku-tower':
      return [
        cyl(0, 0, 14.5, 0, 15),
        cyl(0, 0, 6.4, 15, 82),
        cyl(0, 0, 16.5, 82, 97),
        cyl(0, 0, 3.0, 97, 107),
      ];
    case 'itsukushima-shrine':
      return [
        obb(0, 5.5, 12.5, 8.0, 0, 11),
        obb(0, -11.5, 9.0, 9.5, 0, 2.8),
        obb(-24.0, 3.0, 12.5, 3.5, 0, 6.5),
        obb(24.0, 3.0, 12.5, 3.5, 0, 6.5),
        obb(-34.0, -4.5, 3.0, 9.5, 0, 6.5),
        obb(34.0, -4.5, 3.0, 9.5, 0, 6.5),
      ];
    case 'chureito-pagoda':
      return [
        obb(0, 0, 7.0, 7.0, 0, 2.2),
        obb(0, 0, 4.4, 4.4, 2.2, 15.8),
        cyl(0, 0, 1.0, 15.8, 19.6),
      ];
    case 'kawaguchiko-lawson':
      return [
        obb(0, 8.125, 14.625, 14.5, -4, 0.25),
        obb(0, -0.375, 11.125, 5.75, 0.25, 3.25),
        obb(0, 0, 11.375, 6.375, 3.25, 4.75, true),
      ];
    case 'hakone-heiwa-torii': {
      const gate = [
        obb(0, 0, 7.375, 0.375, 7.75, 8.5, true),
        obb(0, 0, 0.875, 0.625, 8.5, 10.25, true),
        obb(0, 0, 8.875, 0.875, 10.25, 12.25, true),
      ];
      for (const x of [-4.75, 4.75]) {
        gate.push(obb(x, 0, 0.625, 0.625, -6, 10.75));
        for (const z of [-2.5, 2.5]) gate.push(obb(x, z, 0.5, 0.5, -6, 6));
        for (const y of [2, 4]) gate.push(obb(x, 0, 0.375, 3.375, y, y + 0.5, true));
      }
      return gate;
    }
    case 'fuji-honcho-street': {
      const street = [obb(0, 0, 18.25, 54.75, -5, 0.5), obb(-4.825, 13.825, 2.925, 0.1, 6, 8.25, true)];
      for (const side of [-1, 1]) {
        for (let i = 0; i < 9; i++) {
          const apt = side > 0 && (i === 4 || i === 5);
          const z = -48.5 + i * 12;
          street.push(obb(side * 13, z, 5.25, 5.75, 0.5, apt ? 26 : 8 + (i % 2) * 3));
          if (apt) street.push(obb(14.5, z - 1.5, 1.75, 1.75, 26, 28));
        }
        for (let z = -49.5; z < 51; z += 20) street.push(cyl(side * 7, z, 0.32, 0.5, 12.5));
      }
      street.push(obb(5, 19.5, 1.25, 3.25, 0.5, 3.5));
      return street;
    }
    case 'fuji-shinkansen-viaduct': {
      const bridge = [
        obb(0, 0, 80.25, 5.75, -5, 3.5),
        obb(0, 8.5, 80.25, 0.75, -5, 2.5),
        obb(0, 30, 75.25, 21.0, -5, 1.0),
      ];
      for (let x = -60; x <= 60; x += 24) {
        bridge.push(obb(x, 0, 0.25, 5.25, 8.0, 8.5, true));
        for (const z of [-5, 5]) bridge.push(cyl(x, z, 0.3, 3.0, 8.5, true));
      }
      return bridge;
    }
    case 'yokohama-akarenga':
      return [
        obb(-20, 0, 12, 34, 0, 16.2),
        obb(20, 0, 12, 34, 0, 16.2),
      ];
    case 'yokohama-intercontinental':
      return [
        obb(0, 0, 32, 24, 0, 18),
        obb(0, 0, 26, 14, 18, 105),
        obb(0, 0, 18, 9, 105, 140),
      ];
    case 'asakusa-sensoji':
      return [
        // Hondo main hall (north)
        obb(6, -28, 22, 18, 0, 30),
        // Five-Story Pagoda (west)
        obb(-20, -12, 8, 8, 0, 46),
        cyl(-20, -12, 2.5, 46, 53.2),
        // Kaminarimon gate (south)
        obb(6, 40, 11, 5.5, 0, 15),
      ];
    case 'aoba-castle-masamune':
      return [
        obb(0, 0, 20, 16, 0, 8.6),
        obb(4, 0, 4.5, 3.5, 8.6, 20),
        obb(-12, -8, 6.5, 6.5, 8.6, 18.5),
      ];
    case 'sapporo-odori-ensemble':
      return [
        obb(0, -8, 30, 14, 0, 18),
        cyl(0, -8, 6.5, 18, 33.2),
      ];
    case 'goryokaku-star-fort':
      return [
        obb(0, 0, 90, 90, 0, 5),
        obb(0, 0, 16, 12, 5, 16),
      ];
    case 'hakodate-summit':
      return [
        obb(0, 0, 18, 14, 0, 14),
        cyl(0, 0, 2.0, 14, 18),
      ];
    case 'shirakawago-village':
      return [
        obb(0, 0, 12, 16, 0, 14),
        obb(-22, 12, 9, 12, 0, 11),
        obb(22, -10, 9, 12, 0, 11),
      ];
    case 'matsumoto-castle':
      return [
        obb(0, 0, 18, 16, 0, 8),
        obb(0, 0, 12, 11, 8, 30),
        obb(0, -14, 7, 6, 6, 20),
      ];
    case 'kanazawa-kenrokuen':
      return [
        obb(0, -24, 18, 8, 0, 16),
        obb(-14, 4, 8, 7, 0, 6.5),
      ];
    case 'hiroshima-genbaku-dome':
      return [
        obb(0, 0, 21, 14, 0, 14),
        cyl(0, 0, 8.5, 14, 25),
      ];
    case 'miyajima-pagoda':
      return [
        obb(-10, 0, 6.5, 6.5, 0, 23),
        cyl(-10, 0, 1.5, 23, 28),
        obb(12, 0, 12, 10, 0, 15.5),
      ];
    case 'matsuyama-dogo':
      return [
        obb(0, 0, 22, 15, 0, 15),
        obb(0, 0, 6, 6, 15, 24.2),
      ];
    case 'fukuoka-momochi':
      return [
        cyl(0, 0, 106, 0, 26),
        cyl(0, 0, 86, 26, 56),
        cyl(0, 0, 44, 56, 68),
      ];
    case 'tokyo-station':
      return [
        obb(4, 0, 16, 54, 0, 22),
        cyl(4, -37, 12, 22, 46),
        cyl(4, 37, 12, 22, 46),
      ];
    case 'kamakura-daibutsu':
      return [
        obb(0, -2, 7.5, 6.5, 0, 3.6),
        obb(0, -2, 5.2, 4.5, 3.6, 13.6),
      ];
    case 'nikko-toshogu':
      return [
        obb(0, 0, 24, 12, 0, 15),
        obb(-18, -16, 7, 7, 0, 30),
        cyl(-18, -16, 2.2, 30, 36),
      ];
    case 'otaru-canal':
      return [
        obb(-18, 0, 10, 48, 0, 14.2),
        obb(20, 0, 8, 44, 0, 11),
      ];
    case 'ginzan-onsen':
      return [
        obb(-13, 0, 9, 38, 0, 18.2),
        obb(13, 0, 9, 38, 0, 15.5),
      ];
    case 'ise-jingu-ujibashi':
      return [
        obb(0, 0, 5, 52, 0, 5.5),
        obb(0, 42, 6, 2, 0, 8.2),
        obb(0, -42, 6, 2, 0, 8.2),
      ];
    case 'kurashiki-bikan':
      return [
        obb(-16, 0, 10, 42, 0, 14),
        obb(16, 0, 10, 42, 0, 14),
      ];
    case 'izumo-taisha':
      return [
        obb(0, -6, 17, 15, 0, 11),
        obb(0, -6, 19, 16, 11, 24.1),
      ];
    case 'kumamoto-castle':
      return [
        obb(0, 0, 32, 28, 0, 15),
        obb(6, 0, 14, 13, 15, 46),
        obb(-14, 2, 10, 9, 15, 34),
      ];
    case 'tsunoshima-bridge':
      return [
        obb(0, -10, 340, 6, 8, 22, true),
        obb(124, 18, 26, 14, 0, 16),
      ];
    case 'matsushima-godaido':
      return [
        obb(0, 14, 10, 10, 0, 14.0),
        obb(0, -8, 4, 14, 0, 4.5),
      ];
    case 'hirosaki-castle':
      return [
        obb(10, -8, 12, 12, 0, 22.0),
        obb(2.8, 13.3, 3.0, 7.5, 0, 5.2),
      ];
    case 'biei-blue-pond':
      return [
        obb(-20, 0, 6, 26, 0, 15.0),
        obb(20, 0, 6, 26, 0, 15.0),
      ];
    case 'enoshima-sea-candle':
      return [
        cyl(0, 0, 10, 0, 12),
        cyl(0, 0, 8, 12, 47),
        cyl(0, 0, 4, 47, 60),
      ];
    case 'kamikochi-kappa-bridge':
      return [
        obb(0, 0, 5, 19, 0, 8.5),
        obb(-16.3, -23.1, 6.0, 4.0, 0, 12),
        obb(15.3, 23.1, 6.0, 4.0, 0, 12),
      ];
    case 'takayama-sanmachi':
      return [
        obb(-16, 0, 9, 26, 0, 14.0),
        obb(16, 0, 9, 26, 0, 14.0),
      ];
    case 'nachi-falls-pagoda':
      return [
        obb(0, -35, 60, 14, 0, 133.0),
        obb(-33.6, 22.4, 18, 17, 0, 49.0),
        obb(-33.6, 22.4, 11, 11, 49.0, 79.0),
      ];
    case 'seto-ohashi':
      return [
        obb(-209, 0, 11, 20, 0, 194.0),
        obb(209, 0, 11, 20, 0, 194.0),
        obb(0, 0, 380, 13, 56, 74, true),
        obb(-376, 0, 14, 20, 0, 64),
        obb(376, 0, 14, 20, 0, 64),
      ];
    case 'takachiho-gorge':
      return [
        obb(-15, 0, 8, 30, 0, 34.3),
        obb(15, 0, 8, 30, 0, 34.3),
      ];
    case 'cape-manzamo':
      return [
        obb(-18.2, 0, 24.6, 18.7, 0, 22.1),
        obb(12.3, 0, 6.2, 5.5, 15.3, 20.5, true),
        obb(21.7, 0, 3.5, 4.5, 0, 20.0),
      ];
    case 'tokyo-metropolitan-gov':
      return [
        // Podium, Eastern Citizens' Plaza colonnade & unified shaft (0..150 m)
        obb(-2, 0, 22, 52, 0, 32),
        obb(32, 0, 12, 44, 0, 12),
        obb(-2, 0, 18, 48, 32, 150),
        // Twin North & South Gothic towers centered at lz = -27 / +27 (150..244 m, open sky canyon between)
        obb(-2, -27, 16, 17, 150, 244),
        obb(-2, 27, 16, 17, 150, 244),
      ];
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown nationwide landmark id: ${String(exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Dramatic Per-Landmark Night Illumination (`VoxelLightRig` Floodlights & Uplights)
// ---------------------------------------------------------------------------

interface LocalLightDef {
  lx: number;
  ly: number;
  lz: number;
  radius: number;
  r0: number;
  color: LinearRGB;
}

/** Smooth [0..1] blend between Tokyo Skytree Iki (0 = pale cyan) and Miyabi (1 = Edo purple). */
function computeSkytreeMiyabiMix(env: SceneEnv): number {
  const clock = env.uClock.value;
  const time = env.uTime.value;
  const seasonBias = env.uAutumn.value * 1.4 + env.uSpring.value * 0.6;
  return 0.5 + 0.5 * Math.sin(clock * 0.52 + time * 0.06 + seasonBias);
}

/** Seasonal RGB pair [primary, secondary] for Fukuoka Tower facade LEDs & floodlights. */
function computeFukuokaSeasonalColors(env: SceneEnv): readonly [LinearRGB, LinearRGB] {
  const sp = clamp01(env.uSpring.value);
  const su = clamp01(env.uSummer.value);
  const au = clamp01(env.uAutumn.value);
  const wi = Math.max(clamp01(env.uSnow.value), clamp01(1 - sp - su - au));
  const sum = Math.max(1e-4, sp + su + au + wi);
  const wSp = sp / sum;
  const wSu = su / sum;
  const wAu = au / sum;
  const wWi = wi / sum;

  // Spring cherry pink / Summer Milky Way cyan-gold / Autumn harvest gold-crimson / Winter Christmas emerald-gold
  const pR = wSp * 1.0 + wSu * 0.14 + wAu * 1.0 + wWi * 0.12;
  const pG = wSp * 0.34 + wSu * 0.78 + wAu * 0.62 + wWi * 0.90;
  const pB = wSp * 0.58 + wSu * 1.0 + wAu * 0.14 + wWi * 0.36;

  const sR = wSp * 1.0 + wSu * 1.0 + wAu * 0.96 + wWi * 1.0;
  const sG = wSp * 0.74 + wSu * 0.80 + wAu * 0.22 + wWi * 0.74;
  const sB = wSp * 0.84 + wSu * 0.24 + wAu * 0.10 + wWi * 0.18;

  return [
    [pR, pG, pB],
    [sR, sG, sB],
  ] as const;
}

function getLocalLandmarkLights(id: NationwideLandmarkId, env: SceneEnv): LocalLightDef[] {
  switch (id) {
    case 'tokyo-skytree': {
      const m = computeSkytreeMiyabiMix(env);
      const cMain: LinearRGB = [
        0.12 + (0.62 - 0.12) * m,
        0.68 + (0.18 - 0.68) * m,
        0.84,
      ];
      const cCrown: LinearRGB = [0.54, 0.64, 0.78];
      return [
        { lx: 0, ly: 68, lz: -42, radius: 140, r0: 36, color: cMain },
        { lx: 36, ly: 68, lz: 24, radius: 140, r0: 36, color: cMain },
        { lx: -36, ly: 68, lz: 24, radius: 140, r0: 36, color: cMain },
        { lx: 24, ly: 220, lz: 24, radius: 150, r0: 40, color: cMain },
        { lx: -24, ly: 350, lz: -24, radius: 135, r0: 36, color: cMain },
        { lx: 0, ly: 472, lz: 22, radius: 120, r0: 32, color: cCrown },
      ];
    }
    case 'tokyo-tower': {
      const landmarkAmber: LinearRGB = [1.02, 0.40, 0.08];
      const deckGold: LinearRGB = [0.92, 0.48, 0.15];
      return [
        { lx: 38, ly: 48, lz: 38, radius: 125, r0: 34, color: landmarkAmber },
        { lx: -38, ly: 48, lz: 38, radius: 125, r0: 34, color: landmarkAmber },
        { lx: 38, ly: 48, lz: -38, radius: 125, r0: 34, color: landmarkAmber },
        { lx: -38, ly: 48, lz: -38, radius: 125, r0: 34, color: landmarkAmber },
        { lx: 0, ly: 150, lz: 28, radius: 115, r0: 32, color: deckGold },
        { lx: 0, ly: 248, lz: -24, radius: 110, r0: 30, color: landmarkAmber },
      ];
    }
    case 'rainbow-bridge': {
      const crispWhite: LinearRGB = [0.64, 0.66, 0.70];
      const deckWarm: LinearRGB = [0.56, 0.44, 0.28];
      return [
        { lx: -285, ly: 78, lz: 32, radius: 135, r0: 32, color: crispWhite },
        { lx: -285, ly: 78, lz: -32, radius: 135, r0: 32, color: crispWhite },
        { lx: 285, ly: 78, lz: 32, radius: 135, r0: 32, color: crispWhite },
        { lx: 285, ly: 78, lz: -32, radius: 135, r0: 32, color: crispWhite },
        { lx: -115, ly: 68, lz: 22, radius: 150, r0: 34, color: deckWarm },
        { lx: 115, ly: 68, lz: -22, radius: 150, r0: 34, color: deckWarm },
      ];
    }
    case 'yokohama-landmark': {
      const ivoryFlood: LinearRGB = [0.58, 0.54, 0.46];
      const crownCool: LinearRGB = [0.54, 0.62, 0.76];
      return [
        { lx: 42, ly: 65, lz: 42, radius: 125, r0: 34, color: ivoryFlood },
        { lx: -42, ly: 65, lz: -42, radius: 125, r0: 34, color: ivoryFlood },
        { lx: 30, ly: 268, lz: 30, radius: 100, r0: 28, color: crownCool },
        { lx: -30, ly: 268, lz: -30, radius: 100, r0: 28, color: crownCool },
      ];
    }
    case 'nagoya-castle': {
      const castleWarm: LinearRGB = [1.08, 0.68, 0.28];
      const shachihokoSpot: LinearRGB = [1.15, 0.82, 0.30];
      return [
        { lx: 24, ly: 16, lz: 22, radius: 56, r0: 12, color: castleWarm },
        { lx: -24, ly: 16, lz: 22, radius: 56, r0: 12, color: castleWarm },
        { lx: 24, ly: 16, lz: -22, radius: 56, r0: 12, color: castleWarm },
        { lx: -24, ly: 16, lz: -22, radius: 56, r0: 12, color: castleWarm },
        { lx: 0, ly: 46, lz: 18, radius: 44, r0: 11, color: shachihokoSpot },
      ];
    }
    case 'sapporo-tv-tower': {
      const redLatticeWarm: LinearRGB = [0.84, 0.40, 0.16];
      const clockGreenTint: LinearRGB = [0.25, 0.66, 0.34];
      return [
        { lx: 18, ly: 40, lz: 18, radius: 62, r0: 19, color: redLatticeWarm },
        { lx: -18, ly: 40, lz: -18, radius: 62, r0: 19, color: redLatticeWarm },
        { lx: 15, ly: 78, lz: -15, radius: 54, r0: 17, color: clockGreenTint },
        { lx: -15, ly: 78, lz: 15, radius: 54, r0: 17, color: clockGreenTint },
      ];
    }
    case 'sendai-trust-tower': {
      const sandstoneFlood: LinearRGB = [0.66, 0.52, 0.36];
      const crownCool: LinearRGB = [0.58, 0.62, 0.72];
      return [
        { lx: 28, ly: 48, lz: 24, radius: 86, r0: 25, color: sandstoneFlood },
        { lx: -28, ly: 48, lz: -24, radius: 86, r0: 25, color: sandstoneFlood },
        { lx: 20, ly: 168, lz: 18, radius: 72, r0: 22, color: crownCool },
        { lx: -20, ly: 168, lz: -18, radius: 72, r0: 22, color: crownCool },
      ];
    }
    case 'itsukushima-torii': {
      const toriiWarm: LinearRGB = [0.96, 0.48, 0.18];
      return [
        { lx: -6.5, ly: 4.5, lz: -9.5, radius: 32, r0: 10, color: toriiWarm },
        { lx: 6.5, ly: 4.5, lz: -9.5, radius: 32, r0: 10, color: toriiWarm },
        { lx: -6.5, ly: 4.5, lz: 9.5, radius: 32, r0: 10, color: toriiWarm },
        { lx: 6.5, ly: 4.5, lz: 9.5, radius: 32, r0: 10, color: toriiWarm },
      ];
    }
    case 'fukuoka-tower': {
      const [p, s] = computeFukuokaSeasonalColors(env);
      const c1: LinearRGB = [p[0] * 0.86, p[1] * 0.86, p[2] * 0.86];
      const c2: LinearRGB = [s[0] * 0.76, s[1] * 0.76, s[2] * 0.76];
      return [
        { lx: 0, ly: 66, lz: -30, radius: 110, r0: 30, color: c1 },
        { lx: 26, ly: 66, lz: 18, radius: 110, r0: 30, color: c2 },
        { lx: -26, ly: 66, lz: 18, radius: 110, r0: 30, color: c1 },
        { lx: 0, ly: 138, lz: 20, radius: 92, r0: 26, color: c1 },
      ];
    }
    case 'shuri-castle': {
      const seidenWarm: LinearRGB = [0.90, 0.46, 0.18];
      const wallWarm: LinearRGB = [0.70, 0.44, 0.20];
      return [
        { lx: -11, ly: 7, lz: 18, radius: 40, r0: 11, color: seidenWarm },
        { lx: 11, ly: 7, lz: 18, radius: 40, r0: 11, color: seidenWarm },
        { lx: -22, ly: 6, lz: -7, radius: 36, r0: 10, color: wallWarm },
        { lx: 22, ly: 6, lz: -7, radius: 36, r0: 10, color: wallWarm },
      ];
    }
    case 'shibuya-scramble': {
      const qfrontCyan: LinearRGB = [0.16, 0.52, 0.70];
      const shibuyaMagenta: LinearRGB = [0.70, 0.14, 0.44];
      const crossingGold: LinearRGB = [0.66, 0.42, 0.16];
      return [
        { lx: 0, ly: 14, lz: 0, radius: 56, r0: 17, color: crossingGold },
        { lx: -18, ly: 28, lz: -16, radius: 54, r0: 16, color: shibuyaMagenta },
        { lx: 18, ly: 26, lz: -16, radius: 54, r0: 16, color: qfrontCyan },
        { lx: -16, ly: 18, lz: 18, radius: 46, r0: 14, color: qfrontCyan },
        { lx: 16, ly: 18, lz: 18, radius: 46, r0: 14, color: shibuyaMagenta },
      ];
    }
    case 'cosmo-clock-21': {
      const t = env.uTime.value * 0.45;
      const rimA: LinearRGB = [
        0.40 + 0.34 * Math.sin(t),
        0.46 + 0.32 * Math.sin(t + 2.094),
        0.52 + 0.32 * Math.sin(t + 4.188),
      ];
      const rimB: LinearRGB = [
        0.40 + 0.34 * Math.sin(t + 3.14),
        0.46 + 0.32 * Math.sin(t + 5.23),
        0.52 + 0.32 * Math.sin(t + 1.04),
      ];
      const hubGreen: LinearRGB = [0.18, 0.68, 0.32];
      return [
        { lx: 0, ly: 62, lz: 18, radius: 80, r0: 23, color: hubGreen },
        { lx: 0, ly: 62, lz: -18, radius: 80, r0: 23, color: hubGreen },
        { lx: 38, ly: 76, lz: 14, radius: 68, r0: 20, color: rimA },
        { lx: -38, ly: 76, lz: -14, radius: 68, r0: 20, color: rimB },
      ];
    }
    case 'fuji-tv-odaiba': {
      const sphereCyan: LinearRGB = [0.22, 0.62, 0.80];
      const titaniumFlood: LinearRGB = [0.56, 0.60, 0.68];
      const atriumWarm: LinearRGB = [0.68, 0.46, 0.24];
      return [
        { lx: 0, ly: 82, lz: 34, radius: 86, r0: 25, color: sphereCyan },
        { lx: -56, ly: 68, lz: 32, radius: 98, r0: 28, color: titaniumFlood },
        { lx: 56, ly: 68, lz: 32, radius: 98, r0: 28, color: titaniumFlood },
        { lx: 0, ly: 32, lz: 34, radius: 78, r0: 23, color: atriumWarm },
        { lx: 0, ly: 76, lz: -30, radius: 94, r0: 27, color: titaniumFlood },
      ];
    }
    case 'goryokaku-tower': {
      const whiteShaft: LinearRGB = [0.62, 0.65, 0.70];
      const starWarm: LinearRGB = [0.74, 0.54, 0.28];
      return [
        { lx: 16, ly: 36, lz: 16, radius: 66, r0: 19, color: whiteShaft },
        { lx: -16, ly: 36, lz: -16, radius: 66, r0: 19, color: whiteShaft },
        { lx: 18, ly: 90, lz: -14, radius: 56, r0: 17, color: starWarm },
        { lx: -18, ly: 90, lz: 14, radius: 56, r0: 17, color: starWarm },
      ];
    }
    case 'itsukushima-shrine': {
      const shrineAmber: LinearRGB = [0.84, 0.45, 0.18];
      return [
        { lx: 0, ly: 7, lz: -14, radius: 34, r0: 11, color: shrineAmber },
        { lx: 0, ly: 8, lz: 18, radius: 38, r0: 11, color: shrineAmber },
        { lx: -28, ly: 6, lz: -4, radius: 32, r0: 10, color: shrineAmber },
        { lx: 28, ly: 6, lz: -4, radius: 32, r0: 10, color: shrineAmber },
        { lx: 0, ly: 5, lz: -28, radius: 30, r0: 10, color: shrineAmber },
      ];
    }
    case 'chureito-pagoda': {
      const pagodaLantern: LinearRGB = [0.86, 0.46, 0.18];
      const sakuraBlush: LinearRGB = [0.72, 0.42, 0.39];
      return [
        { lx: 8, ly: 6, lz: 8, radius: 30, r0: 10, color: pagodaLantern },
        { lx: -8, ly: 6, lz: 8, radius: 30, r0: 10, color: pagodaLantern },
        { lx: 8, ly: 10, lz: -8, radius: 30, r0: 10, color: pagodaLantern },
        { lx: -8, ly: 8, lz: -8, radius: 28, r0: 10, color: sakuraBlush },
      ];
    }
    case 'kawaguchiko-lawson':
      return [
        { lx: -5, ly: 2.5, lz: 6, radius: 11, r0: 4, color: [0.94, 0.63, 0.35] },
        { lx: 5, ly: 2.5, lz: 6, radius: 11, r0: 4, color: [0.94, 0.63, 0.35] },
        { lx: 0, ly: 4, lz: 7, radius: 10, r0: 3, color: [0.37, 0.59, 0.98] },
      ];
    case 'hakone-heiwa-torii':
      return [-4.75, 4.75].map(lx => ({ lx, ly: 5.25, lz: 2.75, radius: 9, r0: 3, color: [0.68, 0.31, 0.09] }));
    case 'fuji-honcho-street':
      return [
        { lx: 5, ly: 1.25, lz: 23.5, radius: 9, r0: 3, color: [1, 0.89, 0.65] },
        { lx: -8, ly: 2.5, lz: 18, radius: 14, r0: 5, color: [0.91, 0.45, 0.19] },
        { lx: 8, ly: 3, lz: -14, radius: 14, r0: 5, color: [0.8, 0.37, 0.15] },
        ...[-29.5, -9.5, 10.5, 30.5, 50.5].map((lz, i): LocalLightDef => ({
          lx: i % 2 ? 5 : -5, ly: 6, lz, radius: 17, r0: 6, color: [0.84, 0.64, 0.4],
        })),
      ];
    case 'fuji-shinkansen-viaduct':
      return [-60, -36, -12, 12, 36, 60].map(lx => ({
        lx, ly: 10.25, lz: 5.5, radius: 17, r0: 5, color: [0.46, 0.63, 0.82],
      }));
    case 'yokohama-akarenga':
      return [
        { lx: -20, ly: 10, lz: 18, radius: 42, r0: 12, color: [0.88, 0.48, 0.22] },
        { lx: 20, ly: 10, lz: 18, radius: 42, r0: 12, color: [0.88, 0.48, 0.22] },
        { lx: 0, ly: 8, lz: 0, radius: 38, r0: 11, color: [0.92, 0.62, 0.30] },
      ];
    case 'yokohama-intercontinental':
      return [
        { lx: 0, ly: 76, lz: 28, radius: 92, r0: 26, color: [0.64, 0.74, 0.90] },
        { lx: 0, ly: 128, lz: 16, radius: 66, r0: 19, color: [0.36, 0.78, 0.96] },
        { lx: 0, ly: 22, lz: 30, radius: 68, r0: 20, color: [0.84, 0.62, 0.34] },
      ];
    case 'asakusa-sensoji':
      return [
        { lx: 6, ly: 10, lz: 44, radius: 34, r0: 11, color: [0.92, 0.32, 0.16] },
        { lx: -20, ly: 28, lz: -12, radius: 48, r0: 15, color: [0.88, 0.48, 0.20] },
        { lx: 6, ly: 18, lz: -20, radius: 48, r0: 14, color: [0.86, 0.52, 0.24] },
      ];
    case 'aoba-castle-masamune':
      return [
        { lx: 8, ly: 14, lz: 4, radius: 32, r0: 10, color: [0.88, 0.64, 0.30] },
        { lx: -12, ly: 14, lz: -6, radius: 30, r0: 10, color: [0.78, 0.68, 0.48] },
      ];
    case 'sapporo-odori-ensemble':
      return [
        { lx: 0, ly: 16, lz: 12, radius: 46, r0: 14, color: [0.88, 0.52, 0.24] },
        { lx: 0, ly: 26, lz: -8, radius: 40, r0: 12, color: [0.44, 0.78, 0.92] },
      ];
    case 'goryokaku-star-fort':
      return [
        { lx: 0, ly: 14, lz: 0, radius: 72, r0: 22, color: [0.86, 0.58, 0.32] },
        { lx: 46, ly: 8, lz: 32, radius: 52, r0: 16, color: [0.84, 0.48, 0.54] },
        { lx: -46, ly: 8, lz: -32, radius: 52, r0: 16, color: [0.84, 0.48, 0.54] },
      ];
    case 'hakodate-summit':
      return [
        { lx: 0, ly: 10, lz: 14, radius: 36, r0: 11, color: [0.86, 0.68, 0.42] },
      ];
    case 'shirakawago-village':
      return [
        { lx: 0, ly: 8, lz: 10, radius: 30, r0: 9, color: [0.68, 0.44, 0.16] },
        { lx: -18, ly: 7, lz: 12, radius: 24, r0: 8, color: [0.64, 0.40, 0.14] },
        { lx: 18, ly: 7, lz: -10, radius: 24, r0: 8, color: [0.64, 0.40, 0.14] },
      ];
    case 'matsumoto-castle':
      return [
        { lx: 0, ly: 18, lz: 16, radius: 48, r0: 14, color: [0.86, 0.72, 0.46] },
        { lx: 0, ly: 16, lz: -16, radius: 44, r0: 13, color: [0.82, 0.68, 0.44] },
      ];
    case 'kanazawa-kenrokuen':
      return [
        { lx: 0, ly: 7, lz: 12, radius: 34, r0: 10, color: [0.92, 0.64, 0.28] },
        { lx: 0, ly: 12, lz: -20, radius: 38, r0: 12, color: [0.80, 0.74, 0.60] },
      ];
    case 'hiroshima-genbaku-dome':
      return [
        { lx: 0, ly: 14, lz: 16, radius: 42, r0: 13, color: [0.82, 0.66, 0.42] },
        { lx: 0, ly: 20, lz: -14, radius: 40, r0: 12, color: [0.78, 0.62, 0.40] },
      ];
    case 'miyajima-pagoda':
      return [
        { lx: -10, ly: 16, lz: 10, radius: 38, r0: 12, color: [0.88, 0.44, 0.18] },
        { lx: 12, ly: 10, lz: 10, radius: 34, r0: 10, color: [0.84, 0.48, 0.20] },
      ];
    case 'matsuyama-dogo':
      return [
        { lx: 0, ly: 10, lz: 18, radius: 38, r0: 12, color: [0.94, 0.56, 0.22] },
        { lx: 0, ly: 21, lz: 0, radius: 30, r0: 9, color: [0.92, 0.22, 0.18] },
      ];
    case 'fukuoka-momochi':
      return [
        { lx: 0, ly: 48, lz: 88, radius: 112, r0: 32, color: [0.34, 0.72, 0.94] },
        { lx: 0, ly: 48, lz: -88, radius: 112, r0: 32, color: [0.76, 0.72, 0.58] },
      ];
    case 'tokyo-station':
      return [
        { lx: -22, ly: 18, lz: 0, radius: 56, r0: 16, color: [0.94, 0.62, 0.28] },
        { lx: -18, ly: 32, lz: -38, radius: 48, r0: 14, color: [0.92, 0.64, 0.30] },
        { lx: -18, ly: 32, lz: 38, radius: 48, r0: 14, color: [0.92, 0.64, 0.30] },
      ];
    case 'kamakura-daibutsu':
      return [
        { lx: 0, ly: 8, lz: 12, radius: 32, r0: 10, color: [0.88, 0.68, 0.36] },
        { lx: 0, ly: 10, lz: -10, radius: 28, r0: 9, color: [0.70, 0.62, 0.42] },
      ];
    case 'nikko-toshogu':
      return [
        { lx: 0, ly: 10, lz: 14, radius: 42, r0: 13, color: [0.94, 0.76, 0.38] },
        { lx: -18, ly: 20, lz: -16, radius: 44, r0: 13, color: [0.90, 0.46, 0.18] },
      ];
    case 'otaru-canal':
      return [
        { lx: 8, ly: 7, lz: 26, radius: 44, r0: 13, color: [0.96, 0.62, 0.22] },
        { lx: 8, ly: 7, lz: -22, radius: 44, r0: 13, color: [0.96, 0.62, 0.22] },
        { lx: -14, ly: 8, lz: 0, radius: 40, r0: 12, color: [0.90, 0.56, 0.24] },
      ];
    case 'ginzan-onsen':
      return [
        { lx: 0, ly: 9, lz: 22, radius: 40, r0: 12, color: [0.96, 0.58, 0.20] },
        { lx: 0, ly: 10, lz: -18, radius: 40, r0: 12, color: [0.96, 0.58, 0.20] },
        { lx: -10, ly: 15, lz: -8, radius: 34, r0: 10, color: [0.92, 0.34, 0.16] },
      ];
    case 'ise-jingu-ujibashi':
      return [
        { lx: 0, ly: 8, lz: 40, radius: 38, r0: 11, color: [0.92, 0.68, 0.34] },
        { lx: 0, ly: 8, lz: -40, radius: 38, r0: 11, color: [0.88, 0.64, 0.32] },
      ];
    case 'kurashiki-bikan':
      return [
        { lx: 0, ly: 7, lz: 24, radius: 40, r0: 12, color: [0.94, 0.64, 0.28] },
        { lx: 0, ly: 7, lz: -22, radius: 40, r0: 12, color: [0.94, 0.64, 0.28] },
      ];
    case 'izumo-taisha':
      return [
        { lx: 0, ly: 10, lz: 16, radius: 44, r0: 13, color: [0.94, 0.68, 0.32] },
        { lx: 0, ly: 16, lz: -10, radius: 42, r0: 12, color: [0.82, 0.62, 0.34] },
      ];
    case 'kumamoto-castle':
      return [
        { lx: 6, ly: 28, lz: 22, radius: 64, r0: 18, color: [0.90, 0.76, 0.52] },
        { lx: -16, ly: 22, lz: 20, radius: 54, r0: 16, color: [0.88, 0.72, 0.46] },
        { lx: 0, ly: 14, lz: -24, radius: 52, r0: 15, color: [0.80, 0.66, 0.44] },
      ];
    case 'tsunoshima-bridge':
      return [
        { lx: -160, ly: 18, lz: 0, radius: 96, r0: 26, color: [0.76, 0.84, 0.92] },
        { lx: 0, ly: 24, lz: 0, radius: 110, r0: 30, color: [0.82, 0.88, 0.94] },
        { lx: 160, ly: 18, lz: 0, radius: 96, r0: 26, color: [0.76, 0.84, 0.92] },
      ];
    case 'matsushima-godaido':
      return [
        { lx: 0, ly: 9, lz: 12, radius: 34, r0: 10, color: [0.90, 0.58, 0.24] },
        { lx: 0, ly: 5, lz: -8, radius: 28, r0: 9, color: [0.86, 0.44, 0.18] },
      ];
    case 'hirosaki-castle':
      return [
        { lx: 8, ly: 14, lz: -4, radius: 46, r0: 14, color: [0.92, 0.72, 0.44] },
        { lx: 0, ly: 7, lz: 16, radius: 42, r0: 12, color: [0.92, 0.52, 0.56] },
      ];
    case 'biei-blue-pond':
      return [
        { lx: 0, ly: 6, lz: 12, radius: 48, r0: 14, color: [0.18, 0.62, 0.96] },
        { lx: 0, ly: 8, lz: -14, radius: 44, r0: 13, color: [0.22, 0.72, 0.98] },
      ];
    case 'enoshima-sea-candle':
      return [
        { lx: 0, ly: 28, lz: 14, radius: 56, r0: 16, color: [0.24, 0.68, 0.98] },
        { lx: 0, ly: 48, lz: 0, radius: 64, r0: 18, color: [0.78, 0.62, 0.98] },
        { lx: 0, ly: 6, lz: 16, radius: 36, r0: 11, color: [0.90, 0.62, 0.28] },
      ];
    case 'kamikochi-kappa-bridge':
      return [
        { lx: 0, ly: 7, lz: 8, radius: 36, r0: 11, color: [0.88, 0.64, 0.30] },
        { lx: -16, ly: 8, lz: 12, radius: 30, r0: 9, color: [0.84, 0.58, 0.26] },
      ];
    case 'takayama-sanmachi':
      return [
        { lx: 0, ly: 6, lz: 8, radius: 36, r0: 11, color: [0.94, 0.54, 0.20] },
        { lx: 0, ly: 7, lz: -18, radius: 36, r0: 11, color: [0.92, 0.60, 0.24] },
      ];
    case 'nachi-falls-pagoda':
      return [
        { lx: -20, ly: 60, lz: 22, radius: 54, r0: 16, color: [0.92, 0.50, 0.22] },
        { lx: 8, ly: 44, lz: -6, radius: 74, r0: 22, color: [0.64, 0.80, 0.94] },
      ];
    case 'seto-ohashi':
      return [
        { lx: -209, ly: 110, lz: 0, radius: 130, r0: 36, color: [0.46, 0.72, 0.96] },
        { lx: 209, ly: 110, lz: 0, radius: 130, r0: 36, color: [0.46, 0.72, 0.96] },
        { lx: 0, ly: 70, lz: 0, radius: 145, r0: 40, color: [0.86, 0.78, 0.58] },
      ];
    case 'takachiho-gorge':
      return [
        { lx: -6, ly: 12, lz: 2, radius: 36, r0: 11, color: [0.42, 0.82, 0.76] },
        { lx: 0, ly: 18, lz: -20, radius: 34, r0: 10, color: [0.86, 0.64, 0.34] },
      ];
    case 'cape-manzamo':
      return [
        { lx: 4, ly: 14, lz: 12, radius: 40, r0: 12, color: [0.92, 0.68, 0.36] },
      ];
    case 'tokyo-metropolitan-gov':
      return [
        { lx: 22, ly: 24, lz: 0, radius: 88, r0: 26, color: [0.88, 0.72, 0.44] },
        { lx: -24, ly: 110, lz: 0, radius: 120, r0: 34, color: [0.64, 0.74, 0.88] },
        { lx: 18, ly: 220, lz: -26, radius: 96, r0: 28, color: [0.94, 0.78, 0.48] },
        { lx: 18, ly: 220, lz: 26, radius: 96, r0: 28, color: [0.94, 0.78, 0.48] },
      ];
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown nationwide landmark id: ${String(exhaustive)}`);
    }
  }
}

function isDynamicLightLandmark(id: NationwideLandmarkId): boolean {
  return id === 'tokyo-skytree' || id === 'fukuoka-tower' || id === 'cosmo-clock-21';
}

function landmarkFxMode(id: NationwideLandmarkId): number {
  switch (id) {
    case 'tokyo-skytree':
      return 1;
    case 'fukuoka-tower':
      return 2;
    case 'cosmo-clock-21':
      return 3;
    case 'shibuya-scramble':
      return 4;
    case 'chureito-pagoda':
    case 'yokohama-akarenga':
    case 'asakusa-sensoji':
    case 'aoba-castle-masamune':
    case 'sapporo-odori-ensemble':
    case 'goryokaku-star-fort':
    case 'hakodate-summit':
    case 'shirakawago-village':
    case 'matsumoto-castle':
    case 'kanazawa-kenrokuen':
    case 'hiroshima-genbaku-dome':
    case 'miyajima-pagoda':
    case 'tokyo-station':
    case 'kamakura-daibutsu':
    case 'nikko-toshogu':
    case 'ginzan-onsen':
    case 'ise-jingu-ujibashi':
    case 'kurashiki-bikan':
    case 'izumo-taisha':
    case 'kumamoto-castle':
    case 'hirosaki-castle':
    case 'biei-blue-pond':
    case 'kamikochi-kappa-bridge':
    case 'takayama-sanmachi':
      return 5;
    case 'fuji-honcho-street':
      return 6;
    case 'nachi-falls-pagoda':
    case 'takachiho-gorge':
      return 7;
    case 'enoshima-sea-candle':
      return 8;
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// Unified Nationwide Landmark Shader (1 Shared WebGLProgram for All Landmarks)
// ---------------------------------------------------------------------------

const NATIONWIDE_LANDMARK_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform vec4 uLandmarkFx;
  attribute vec3 aColor;
  attribute vec4 aVoxel;
  varying vec3 vWorld;
  varying vec3 vLocal;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vColor;
  varying vec4 vVoxel;

  void main() {
    vLocal = position;
    vNormalL = normal;
    // Inner lane cars occupy the otherwise empty space above the road surface
    // (y=.5) and below the traffic signals. Both use the reduced-motion clock.
    if (uLandmarkFx.x == 6. && abs(position.x) < 3.5 && position.y > .51 && position.y < 2.6) {
      float lane = sign(position.x);
      float phase = uTime * 7.5 + (lane > 0. ? 46. : 89.);
      vLocal.z += lane * (mod(phase, 105.) - 52.5);
    }
    vVoxel = aVoxel;
    vColor = aColor;
    vec4 worldPos = modelMatrix * vec4(vLocal, 1.);
    vNormalW = normalize(mat3(modelMatrix) * vNormalL);
    vWorld = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const NATIONWIDE_LANDMARK_FRAGMENT_SHADER = /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${VOXEL_SHADE_GLSL}

  // x = fxMode (0: standard, 1: Skytree Iki/Miyabi + searchlight, 2: Fukuoka seasonal LEDs,
  //             3: Cosmo Clock 21 neon rim sweep, 4: Shibuya giant LED screens, 5: seasonal trees + winter frost (+ Hirosaki hana-ikada when y>0.5),
  //             6: Honcho cars, 7: live cascading waterfall + seasonal trees, 8: Enoshima Sea Candle lighthouse + Shonan jewel illumination)
  // y = live phase parameter (Skytree Iki->Miyabi blend in [0..1]; Hirosaki spring petal-moat enable when fxMode==5)
  uniform vec4 uLandmarkFx;

  varying vec3 vWorld;
  varying vec3 vLocal;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vColor;
  varying vec4 vVoxel;

  void main() {
    // Uniform control flow: derivatives and sunShadow always run before any branch.
    vec2 fwv = fwidth(vVoxel.xy);
    float fw = max(fwv.x, fwv.y);
    vec3 n = normalize(vNormalW);
    float sh = sunShadow(vWorld, n);

    vec3 effColor = vColor;
    float effEmit = vVoxel.w;
    float fxMode = uLandmarkFx.x;
    float nightBlend = smoothstep(.05, .35, uCity);

    if (fxMode == 5. || fxMode == 7. || fxMode == 8.) {
      // Only deciduous leaf paints are green-dominant; evergreen pines/cedars stay untouched.
      if (vColor.g > max(vColor.r, vColor.b) * 1.6) {
        float crown = smoothstep(.13, .42, vColor.g);
        effColor = mix(effColor, mix(vec3(.59,.17,.26), vec3(1.,.74,.8), crown), uSpring);
        effColor = mix(effColor, mix(vec3(.42,.035,.008), vec3(.98,.37,.045), crown), uAutumn);
        // Bare frost-rimmed winter deciduous canopies so winter snow views never show bright summer green.
        effColor = mix(effColor, mix(vec3(.11,.095,.085), vec3(.58,.62,.68), crown), uSnow * .88);
      } else if (fxMode == 5. && uLandmarkFx.y > .5 && uSpring > .05 && n.y > .7 && effEmit < .01
          && vColor.b > vColor.r * 2.05 && vColor.r < .055 && vColor.b < .25) {
        // Hirosaki Castle spring hana-ikada: drifting cherry-blossom petal rafts on the dark horizontal moat.
        float drift = sin(vLocal.x * .42 + uTime * .35 + sin(vLocal.z * .31) * 1.8)
                    * cos(vLocal.z * .38 - uTime * .28 + vLocal.x * .19);
        float raft = smoothstep(.18, .66, drift) * uSpring;
        effColor = mix(effColor, vec3(.88, .54, .64), raft * .78);
      } else if (fxMode == 7. && vColor.b > .56 && vColor.b >= vColor.r * 1.06 && vColor.g >= vColor.r * 1.02) {
        // 7. Live cascading waterfall ribbons (Nachi 133 m Falls & Takachiho Manai Falls), gated on original vColor
        // so frosted winter tree crowns never cross-trigger waterfall shading.
        float fallFlow = sin(vLocal.y * .92 + uTime * 9.5 + sin(vLocal.x * 1.35 + vLocal.z * 1.35) * 1.7) * .5 + .5;
        float veil = sin(vLocal.y * .34 + uTime * 4.8 - vLocal.x * .7) * .5 + .5;
        float ribbon = smoothstep(.15, .84, mix(fallFlow, veil, .42));
        float splash = step(.70, n.y);
        effColor = mix(vec3(.68, .88, .98), vec3(.98, .99, 1.0), mix(ribbon, .62 + .38 * fallFlow, splash));
        // Negative (always-lit) emissive calibrated directly for daylight/night cascade spray luminosity.
        effEmit = -mix(.16 + .20 * ribbon, .08 + .08 * ribbon, nightBlend);
      } else if (fxMode == 8. && nightBlend > .01) {
        // 8. Enoshima Sea Candle: Shonan-no-Hoseki cascading jewel light curtain (rotating lighthouse crown runs post-calibration).
        if (effEmit > 1.55 && effEmit < 2.15 && vColor.b > .60) {
          float azCurtain = length(vLocal.xz) > 1e-4 ? atan(vLocal.z, vLocal.x) : 0.;
          float curtain = sin(vLocal.y * .22 + uTime * 2.1 + azCurtain * 2.0) * .5 + .5;
          vec3 jewelA = vec3(.14, .76, 1.0);
          vec3 jewelB = vec3(.62, .34, 1.0);
          vec3 jewelC = vec3(1.0, .78, .32);
          effColor = mix(mix(jewelA, jewelB, curtain), jewelC, smoothstep(.78, .98, sin(vLocal.y * .55 - uTime * 3.0) * .5 + .5));
          effEmit *= .88 + .16 * curtain;
        }
      }
    } else if (fxMode > .5 && fxMode < 4.5 && uCity > .01) {
      if (fxMode < 1.5) {
        // 1. Tokyo Skytree: richly saturated Iki (pale cyan) <-> Miyabi (Edo purple) alternation
        float miyabiMix = clamp(uLandmarkFx.y, 0., 1.);
        if (effEmit > .5 && effEmit < 1.85 && effColor.b > effColor.r * .85) {
          vec3 ikiCol = vec3(.08, .74, 1.0);
          vec3 miyabiCol = vec3(.58, .16, 1.0);
          float pulse = .92 + .08 * sin(vLocal.y * .045 - uTime * 1.15);
          effColor = mix(ikiCol, miyabiCol, miyabiMix);
          effEmit *= pulse;
        }
      } else if (fxMode < 2.5) {
        // 2. Fukuoka Tower: seasonal facade LEDs (Spring cherry / Summer Milky Way / Autumn harvest / Winter Christmas)
        if (effEmit > .5 && effEmit < 1.65) {
          float sp = clamp(uSpring, 0., 1.);
          float su = clamp(uSummer, 0., 1.);
          float au = clamp(uAutumn, 0., 1.);
          float wi = max(clamp(uSnow, 0., 1.), clamp(1. - sp - su - au, 0., 1.));
          float invSum = 1. / max(sp + su + au + wi, 1e-4);
          sp *= invSum; su *= invSum; au *= invSum; wi *= invSum;

          bool isPrimary = effColor.b > effColor.r;
          vec3 cSpring = isPrimary ? vec3(1.0, .34, .58) : vec3(1.0, .74, .84);
          vec3 cSummer = isPrimary ? vec3(.14, .78, 1.0) : vec3(1.0, .82, .26);
          vec3 cAutumn = isPrimary ? vec3(1.0, .62, .14) : vec3(.95, .20, .10);
          float xmasRed = step(.62, fract(vLocal.y * .045 + .25));
          vec3 cWinter = isPrimary
            ? mix(vec3(.10, .92, .36), vec3(1.0, .18, .14), xmasRed * .55)
            : vec3(1.0, .78, .18);
          float wave = .88 + .14 * sin(vLocal.y * .11 - uTime * 1.6);
          effColor = cSpring * sp + cSummer * su + cAutumn * au + cWinter * wi;
          effEmit *= wave;
        }
      } else if (fxMode < 3.5) {
        // 3. Yokohama Cosmo Clock 21: continuous animated neon rim sweep around 100 m Ferris wheel
        if (effEmit > .5 && effEmit < 2.15 && effColor.b > .45) {
          float wheelAng = atan(vLocal.y - uLandmarkFx.z, vLocal.x);
          float sweep = wheelAng * 2.0 - uTime * 1.35;
          vec3 rainbow = .55 + .45 * cos(sweep + vec3(0., 2.094, 4.188));
          float sparkle = .86 + .16 * sin(wheelAng * 12.0 + uTime * 2.4);
          effColor = mix(effColor, rainbow, .82);
          effEmit *= sparkle;
        }
      } else {
        // 4. Shibuya Scramble: animated QFRONT giant video billboards (emit ~2.2 only; excludes 109/lamps/headlights <= 2.0 and beacons >= 3.4)
        if (effEmit > 2.16 && effEmit < 2.6) {
          float slide = vLocal.x * .16 - uTime * 1.45;
          float band = sin(vLocal.y * .42 + uTime * 1.1) * .5 + .5;
          float wave = sin(slide + band * 2.2);
          vec3 mediaA = vec3(.10, .82, 1.0);
          vec3 mediaB = vec3(1.0, .20, .58);
          vec3 mediaC = vec3(1.0, .78, .18);
          vec3 mediaCol = mix(mix(mediaA, mediaB, smoothstep(-.6, .6, wave)), mediaC, smoothstep(.55, .95, sin(slide * .6 - vLocal.y * .18)));
          float scan = .90 + .10 * sin(vLocal.y * 2.4 - uTime * 4.5);
          effColor = mix(effColor, mediaCol, .68);
          effEmit *= scan;
        } else if (effEmit > 1.75 && effEmit < 2.05) {
          float tilePhase = floor(vLocal.x * .25) * 1.3 + floor(vLocal.y * .25) * 1.9 + uTime * .9;
          float pulse = .88 + .12 * sin(tilePhase);
          effEmit *= pulse;
        }
      }
    }

    // Calibrate linear HDR emissive gain at night (~72% reduction) so large-area landmark
    // illuminations stay richly saturated in ~0.45-0.90 linear HDR (accounting for VoxelLightRig
    // bounce added inside shadeVoxelSurface) without clipping to white bloom/starburst fog.
    if (effEmit > .001) {
      float colLuma = dot(effColor, vec3(.2126, .7152, .0722));
      float neutralDamp = mix(1.0, .84, smoothstep(.62, .94, colLuma));
      effEmit *= mix(1.0, .28 * neutralDamp, nightBlend);
      if (nightBlend > .5) {
        effEmit = min(effEmit, .64);
      }
    } else if (effEmit < -.001) {
      if (effEmit <= -2.8) {
        // Tasteful ruby-red aviation beacons (no giant white/red starburst wash over spires)
        effEmit = -mix(1.85, 1.20, nightBlend);
      } else if (fxMode != 7.) {
        // Always-lit giant digital clock faces (Sapporo TV Tower, Cosmo Clock 21); skip fxMode 7 already-calibrated waterfall emit
        effEmit *= mix(.55, .28, nightBlend);
      }
    }

    // Tokyo Skytree: narrow, tasteful rotating searchlight highlight around upper crown (455..530 m)
    if (fxMode > .5 && fxMode < 1.5 && nightBlend > .01 && vLocal.y > 455. && vLocal.y < 535. && effEmit >= 0.) {
      float az = length(vLocal.xz) > 1e-4 ? atan(vLocal.z, vLocal.x) : 0.;
      float beamA = pow(max(0., cos(az - uTime * .85)), 22.);
      float beamB = pow(max(0., cos(az - uTime * .85 + 3.14159)), 22.);
      float beam = max(beamA, beamB) * smoothstep(455., 472., vLocal.y) * (1. - smoothstep(510., 535., vLocal.y));
      if (beam > .05) {
        effColor = mix(effColor, vec3(.82, .92, 1.0), beam * .72);
        effEmit = max(effEmit, beam * .52 * nightBlend);
      }
    }

    // Enoshima Sea Candle: post-calibration 360 deg rotating Fresnel lighthouse sweep (46..59.5 m)
    if (fxMode == 8. && nightBlend > .01 && vLocal.y > 46. && vLocal.y < 59.5 && effEmit >= 0.) {
      float az = length(vLocal.xz) > 1e-4 ? atan(vLocal.z, vLocal.x) : 0.;
      float sweep = pow(max(0., cos(az - uTime * 1.25)), 18.);
      if (effEmit > .25) {
        effEmit = mix(effEmit * .45, max(effEmit, .92), sweep);
      } else if (sweep > .04) {
        effColor = mix(effColor, vec3(1.0, .94, .74), sweep * .85);
        effEmit = max(effEmit, sweep * .72 * nightBlend);
      }
    }

    vec3 col = shadeVoxelSurface(
      effColor,
      vWorld,
      n,
      vNormalL,
      vVoxel.xy,
      vVoxel.z,
      effEmit,
      sh,
      fw,
      fwv
    );
    gl_FragColor = vec4(col, 1.);
  }
`;

function createNationwideLandmarkMaterial(
  env: Env,
  voxelLights: VoxelLightRig,
  fxUniform: { value: THREE.Vector4 },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      uVoxelToneAmp: { value: 0.04 },
      uVoxelHueAmp: { value: 0.015 },
      uVoxelSeamStrength: { value: 0.9 },
      uVoxelSnowEnable: { value: 1 },
      uLandmarkFx: fxUniform,
    },
    vertexShader: NATIONWIDE_LANDMARK_VERTEX_SHADER,
    fragmentShader: NATIONWIDE_LANDMARK_FRAGMENT_SHADER,
    side: THREE.FrontSide,
    transparent: false,
  });
  // Every landmark shares the exact same WebGLProgram so `prepareShaders` warms all landmarks at once.
  mat.customProgramCacheKey = () => 'nationwide-voxel-landmarks-v2';
  return mat;
}

// ---------------------------------------------------------------------------
// Public Pure Geometry Builder (Node-testable without WebGL)
// ---------------------------------------------------------------------------

function rawToLandmarkGeometry(raw: RawVoxelMesh): THREE.BufferGeometry {
  const geo = voxelMeshToGeometry(raw);
  const aColor = geo.getAttribute('aColor');
  if (aColor) {
    // Expose standard `color` alias sharing the exact same Float32Array buffer (zero extra memory).
    geo.setAttribute('color', aColor);
  }
  return geo;
}

/**
 * Build a pure Three.js `BufferGeometry` for any nationwide Japan voxel landmark.
 * Uses strictly orthogonal faces from `voxel-mesher.ts` with per-vertex AO (`aVoxel`) and
 * linear RGB colors aliased on both `aColor` (for `createVoxelMaterial`) and `color`.
 */
export function buildNationwideLandmarkGeometry(id: NationwideLandmarkId): THREE.BufferGeometry {
  return rawToLandmarkGeometry(buildNationwideLandmarkRaw(id));
}

// ---------------------------------------------------------------------------
// Lazy Regional Mount / Worker Queue / Collider / Night Light Controller
// ---------------------------------------------------------------------------

interface MountedLandmark {
  spec: NationwideLandmarkSpec;
  mesh: THREE.Mesh;
  rotorMesh: THREE.Mesh | null;
  rotorMaterial: THREE.ShaderMaterial | null;
  mountedGroundY: number;
  material: THREE.ShaderMaterial;
  ownsMaterial: boolean;
  fxUniform: { value: THREE.Vector4 } | null;
  lightsVersion: number;
}

/**
 * Creates a lazy-mounting controller for all nationwide procedural voxel landmarks.
 * - Meshes voxel landmarks off-thread in `nationwide-landmarks.worker.ts` (with clean pure-function
 *   fallback when `Worker` is unavailable).
 * - Mounts at most 1 landmark per frame from the completed-worker queue (nearest first) and calls
 *   `releaseGeometryOnUpload(geometry)` to free CPU vertex buffers after GPU upload.
 * - Registers accurate OBB/cylinder collision primitives in `BuildingColliderWorld` and cleanly
 *   unregisters on unmount/re-seat/dispose.
 * - Populates `VoxelLightRig` with per-landmark floodlights & uplights synced to floating origin,
 *   `env.uCity`, `env.uLit`, time, and season.
 */
export function createNationwideLandmarks(
  env: SceneEnv,
  options: NationwideLandmarksOptions = {},
): NationwideLandmarksController {
  const group = new THREE.Group();
  group.name = 'nationwide-voxel-landmarks';

  const voxelLights = new VoxelLightRig();
  const baseFxUniform = { value: new THREE.Vector4(0, 0, 0, 0) };
  const baseMaterial = createNationwideLandmarkMaterial(env, voxelLights, baseFxUniform);

  let collider: BuildingColliderWorld | null = options.collider ?? null;
  const mounted = new Map<NationwideLandmarkId, MountedLandmark>();
  const pendingReqById = new Map<NationwideLandmarkId, number>();
  const readyQueue = new Map<NationwideLandmarkId, NationwideLandmarkPayload>();
  let disposed = false;

  // Lazy Web Worker state (never spawned until a nationwide landmark enters mount range)
  let worker: Worker | null = null;
  let workerUnavailable = Boolean(options.disableWorker) || typeof Worker !== 'function';
  let nextReqId = 1;

  // Floating-origin & dynamic light sync cache
  let lastOriginOx = NaN;
  let lastOriginOz = NaN;
  let lastOriginSx = NaN;
  let lastOriginSy = NaN;
  let lastDynamicColorBucket = -1;
  let wasNightActive = false;

  const resolveGroundY = (
    spec: NationwideLandmarkSpec,
    groundAt: (x: number, z: number) => number,
    fallback: number,
  ): number => {
    if (spec.waterLevel) return 0;
    // Lake Ashi GSI DEM water surface is 724.5 m; pin the lakeside torii cleanly at water level.
    if (spec.id === 'hakone-heiwa-torii') return 724.5;
    // Takachiho Gorge sits in a steep V-valley where coarse DEM triangles cut across the gorge walls;
    // lift slightly above center DEM while deep -4.2 m cliff skirts anchor cleanly into the gorge banks.
    if (spec.id === 'takachiho-gorge') {
      const h = groundAt(spec.wx, spec.wz);
      return Number.isFinite(h) ? h + 4.5 : fallback;
    }
    const raw = groundAt(spec.wx, spec.wz);
    return Number.isFinite(raw) ? Math.max(0, raw) : fallback;
  };

  function ensureWorker(): Worker | null {
    if (workerUnavailable || disposed) return null;
    if (worker) return worker;
    try {
      const w = new Worker(new URL('./nationwide-landmarks.worker.ts', import.meta.url), {
        type: 'module',
      });
      w.onmessage = ({ data }: MessageEvent<NationwideLandmarkWorkerResponse>) => {
        if (disposed || !data) return;
        const expectedReq = pendingReqById.get(data.id);
        if (expectedReq !== data.reqId) return;
        pendingReqById.delete(data.id);
        if (data.type === 'result' && data.mesh) {
          if (!mounted.has(data.id)) {
            readyQueue.set(data.id, {
              mesh: data.mesh,
              ...(data.rotorMesh ? { rotorMesh: data.rotorMesh, rotorPivotY: data.rotorPivotY } : {}),
            });
          }
        }
      };
      w.onerror = () => {
        workerUnavailable = true;
        pendingReqById.clear();
        if (worker === w) {
          try {
            w.terminate();
          } catch {
            // Ignore worker termination errors
          }
          worker = null;
        }
      };
      worker = w;
      return w;
    } catch {
      workerUnavailable = true;
      return null;
    }
  }

  function registerLandmarkCollider(spec: NationwideLandmarkSpec, baseY: number): void {
    if (!collider) return;
    collider.registerPrimitiveSource(
      COLLIDER_ID_PREFIX + spec.id,
      buildNationwideLandmarkColliders(spec.id, baseY),
    );
  }

  function unregisterLandmarkCollider(id: NationwideLandmarkId): void {
    collider?.unregisterSource(COLLIDER_ID_PREFIX + id);
  }

  function syncLandmarkLights(entry: MountedLandmark, origin: RenderOriginLike): void {
    const { spec, mountedGroundY } = entry;
    const sx = origin.sx || 1;
    const sy = origin.sy || 1;
    const anchorX = (spec.wx - origin.ox) * sx;
    const anchorZ = (spec.wz - origin.oz) * sy;
    const yaw = LANDMARK_YAW_RAD[spec.id] ?? 0;
    const cy = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const localLights = getLocalLandmarkLights(spec.id, env);
    const worldLights: VoxelPointLight[] = new Array(localLights.length);
    for (let i = 0; i < localLights.length; i++) {
      const l = localLights[i];
      worldLights[i] = {
        x: anchorX + l.lx * cy + l.lz * sn,
        y: mountedGroundY + l.ly,
        z: anchorZ - l.lx * sn + l.lz * cy,
        radius: l.radius,
        color: l.color,
        r0: l.r0,
      };
    }
    voxelLights.setSource(spec.id, worldLights);
  }

  function unmountLandmark(id: NationwideLandmarkId): void {
    const existing = mounted.get(id);
    if (!existing) return;
    group.remove(existing.mesh);
    existing.mesh.geometry.dispose();
    if (existing.ownsMaterial) {
      existing.material.dispose();
    }
    if (existing.rotorMesh) {
      existing.rotorMesh.geometry.dispose();
    }
    if (existing.rotorMaterial) {
      existing.rotorMaterial.dispose();
    }
    mounted.delete(id);
    unregisterLandmarkCollider(id);
    voxelLights.removeSource(id);
  }

  function mountLandmarkFromRaw(
    spec: NationwideLandmarkSpec,
    payload: NationwideLandmarkPayload,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
  ): void {
    const sx = origin.sx || 1;
    const sy = origin.sy || 1;
    const geo = rawToLandmarkGeometry(payload.mesh);
    releaseGeometryOnUpload(geo);

    const fxMode = landmarkFxMode(spec.id);
    const hasSplitRotor = Boolean(payload.rotorMesh);
    let mat = baseMaterial;
    let ownsMaterial = false;
    let fxUniform: { value: THREE.Vector4 } | null = null;
    // When Cosmo Clock 21 mounts with a separate rotating wheel child mesh, the static pier/A-frame/hub
    // shares `baseMaterial` and only the rotating wheel receives fxMode=3 neon sweep (centered at local y=0).
    if (fxMode > 0 && !hasSplitRotor) {
      const fxPhase =
        fxMode === 1
          ? computeSkytreeMiyabiMix(env)
          : spec.id === 'hirosaki-castle'
            ? 1
            : 0;
      fxUniform = {
        value: new THREE.Vector4(fxMode, fxPhase, fxMode === 3 ? 63.0 : 0, 0),
      };
      mat = createNationwideLandmarkMaterial(env, voxelLights, fxUniform);
      ownsMaterial = true;
    }

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `nationwide-landmark-${spec.id}`;
    mesh.scale.set(1, 1, 1);
    const baseY = resolveGroundY(spec, groundAt, 0);
    mesh.position.set(
      (spec.wx - origin.ox) * sx,
      baseY,
      (spec.wz - origin.oz) * sy,
    );
    const yaw = LANDMARK_YAW_RAD[spec.id];
    if (yaw !== undefined) mesh.rotation.y = yaw;
    mesh.layers.enable(SHADOW_LAYER);
    mesh.frustumCulled = true;

    let rotorMesh: THREE.Mesh | null = null;
    let rotorMaterial: THREE.ShaderMaterial | null = null;
    if (payload.rotorMesh) {
      const rotorGeo = rawToLandmarkGeometry(payload.rotorMesh);
      releaseGeometryOnUpload(rotorGeo);
      const rotorFxUniform = { value: new THREE.Vector4(fxMode, 0, 0, 0) };
      rotorMaterial = createNationwideLandmarkMaterial(env, voxelLights, rotorFxUniform);
      rotorMaterial.uniforms.uVoxelSnowEnable.value = 0;
      rotorMesh = new THREE.Mesh(rotorGeo, rotorMaterial);
      rotorMesh.name = `nationwide-landmark-${spec.id}-rotor`;
      rotorMesh.position.set(0, payload.rotorPivotY ?? 63.0, 0);
      rotorMesh.rotation.z = -env.uTime.value * 0.085;
      rotorMesh.layers.enable(SHADOW_LAYER);
      rotorMesh.frustumCulled = true;
      mesh.add(rotorMesh);
    }

    group.add(mesh);

    const entry: MountedLandmark = {
      spec,
      mesh,
      rotorMesh,
      rotorMaterial,
      mountedGroundY: baseY,
      material: mat,
      ownsMaterial,
      fxUniform,
      lightsVersion: 0,
    };
    mounted.set(spec.id, entry);
    registerLandmarkCollider(spec, baseY);
    syncLandmarkLights(entry, origin);
  }

  function setCollider(nextCollider: BuildingColliderWorld | null): void {
    if (disposed || collider === nextCollider) return;
    if (collider) {
      for (const id of mounted.keys()) {
        collider.unregisterSource(COLLIDER_ID_PREFIX + id);
      }
    }
    collider = nextCollider;
    if (collider) {
      for (const entry of mounted.values()) {
        registerLandmarkCollider(entry.spec, entry.mountedGroundY);
      }
    }
  }

  async function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void> {
    if (disposed || !renderer || renderer.getContext?.()?.isContextLost?.()) return;
    const scratch = new THREE.Scene();
    scratch.add(...getWarmupGroup().children);
    if (!targetScene) scratch.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
    try {
      if (renderer.compileAsync) {
        await renderer.compileAsync(scratch, camera, targetScene ?? scratch);
      } else {
        renderer.compile(scratch, camera, targetScene ?? scratch);
      }
    } finally {
      for (const proxy of scratch.children) {
        if (proxy instanceof THREE.Mesh || proxy instanceof THREE.Points) proxy.geometry.dispose();
      }
    }
  }

  function getWarmupGroup(): THREE.Group {
    const dummyGeo = new THREE.BufferGeometry();
    dummyGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    dummyGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    dummyGeo.setAttribute('aColor', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
    dummyGeo.setAttribute('aVoxel', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0], 4));
    dummyGeo.setAttribute('color', dummyGeo.getAttribute('aColor'));
    const dummyMesh = new THREE.Mesh(dummyGeo, baseMaterial);
    dummyMesh.frustumCulled = false;
    dummyMesh.layers.enable(SHADOW_LAYER);
    return new THREE.Group().add(dummyMesh);
  }

  function update(
    camWx: number,
    camWz: number,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
    camY?: number,
  ): void {
    if (disposed) return;
    const sx = origin.sx || 1;
    const sy = origin.sy || 1;
    const originChanged =
      origin.ox !== lastOriginOx ||
      origin.oz !== lastOriginOz ||
      sx !== lastOriginSx ||
      sy !== lastOriginSy;
    if (originChanged) {
      lastOriginOx = origin.ox;
      lastOriginOz = origin.oz;
      lastOriginSx = sx;
      lastOriginSy = sy;
    }

    const isNight = env.uCity.value > 0.01;
    const nightTransition = isNight && !wasNightActive;
    wasNightActive = isNight;
    const skytreeMiyabi = computeSkytreeMiyabiMix(env);
    // Bucket dynamic floodlight updates at ~4 Hz so animated Skytree/Cosmo/Fukuoka bounce lights stay fluid without GC churn
    const dynamicBucket = Math.floor(env.uTime.value * 4) + Math.floor(env.uClock.value * 12) * 1024 +
      Math.round((env.uSpring.value * 8 + env.uSummer.value * 16 + env.uAutumn.value * 32 + env.uSnow.value * 64) * 100);
    const dynamicLightsDirty = nightTransition || dynamicBucket !== lastDynamicColorBucket;
    if (dynamicLightsDirty) {
      lastDynamicColorBucket = dynamicBucket;
    }

    const needed: { spec: NationwideLandmarkSpec; dist: number }[] = [];

    for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
      const spec = NATIONWIDE_LANDMARK_SPECS[i];
      const dx = (spec.wx - camWx) * sx;
      const dz = (spec.wz - camWz) * sy;
      const dist = Math.hypot(dx, dz);
      const existing = mounted.get(spec.id);

      if (existing) {
        if (dist > UNMOUNT_RADIUS_M) {
          unmountLandmark(spec.id);
          continue;
        }
        // Track floating render-origin rebases cleanly in true-metric coordinates
        existing.mesh.position.x = (spec.wx - origin.ox) * sx;
        existing.mesh.position.z = (spec.wz - origin.oz) * sy;

        let reseated = false;
        if (!spec.waterLevel) {
          const nextGroundY = resolveGroundY(spec, groundAt, existing.mountedGroundY);
          // The live train samples this same DEM centre every frame.
          const epsilon = spec.id === 'fuji-shinkansen-viaduct' ? 0 : GROUND_RESEAT_EPS_M;
          if (Math.abs(nextGroundY - existing.mountedGroundY) > epsilon) {
            existing.mountedGroundY = nextGroundY;
            existing.mesh.position.y = nextGroundY;
            registerLandmarkCollider(spec, nextGroundY);
            reseated = true;
          }
        }

        if (existing.fxUniform && spec.id === 'tokyo-skytree') {
          existing.fxUniform.value.y = skytreeMiyabi;
        }
        if (existing.rotorMesh) {
          existing.rotorMesh.rotation.z = -env.uTime.value * 0.085;
        }

        if (originChanged || reseated || (dynamicLightsDirty && isNight && isDynamicLightLandmark(spec.id))) {
          syncLandmarkLights(existing, origin);
        }
      } else {
        if (dist > UNMOUNT_RADIUS_M) {
          pendingReqById.delete(spec.id);
          readyQueue.delete(spec.id);
        } else if (dist <= MOUNT_RADIUS_M) {
          needed.push({ spec, dist });
        }
      }
    }

    // Sort needed unmounted landmarks nearest-first so teleport targets always build & mount first.
    if (needed.length > 1) {
      needed.sort((a, b) => a.dist - b.dist);
    }

    // Dispatch unqueued needed landmarks to the off-thread worker (or build 1 synchronously on fallback).
    if (needed.length > 0) {
      const activeWorker = ensureWorker();
      if (activeWorker) {
        for (let i = 0; i < needed.length; i++) {
          const { spec } = needed[i];
          if (pendingReqById.has(spec.id) || readyQueue.has(spec.id)) continue;
          const reqId = nextReqId++;
          pendingReqById.set(spec.id, reqId);
          const msg: NationwideLandmarkWorkerRequest = { type: 'build', reqId, id: spec.id };
          activeWorker.postMessage(msg);
        }
      } else if (readyQueue.size === 0) {
        // Pure-function synchronous fallback (Node tests / CSP): build at most 1 nearest landmark per frame!
        const nearest = needed[0].spec;
        readyQueue.set(nearest.id, buildNationwideLandmarkPayload(nearest.id));
      }
    }

    // Mount at most MAX_MOUNTS_PER_FRAME (1) completed landmark per frame, prioritizing nearest to camera.
    let mountedThisFrame = 0;
    while (mountedThisFrame < MAX_MOUNTS_PER_FRAME && readyQueue.size > 0) {
      let bestId: NationwideLandmarkId | null = null;
      let bestDist = Infinity;
      for (const id of readyQueue.keys()) {
        const spec = SPEC_BY_ID.get(id);
        if (!spec) {
          readyQueue.delete(id);
          continue;
        }
        const dist = Math.hypot((spec.wx - camWx) * sx, (spec.wz - camWz) * sy);
        if (dist > UNMOUNT_RADIUS_M) {
          readyQueue.delete(id);
          continue;
        }
        if (dist < bestDist) {
          bestDist = dist;
          bestId = id;
        }
      }
      if (!bestId) break;
      const raw = readyQueue.get(bestId)!;
      readyQueue.delete(bestId);
      const spec = SPEC_BY_ID.get(bestId)!;
      if (!mounted.has(bestId)) {
        mountLandmarkFromRaw(spec, raw, origin, groundAt);
        mountedThisFrame++;
      }
    }

    // Update shared VoxelLightRig in render space cleanly with `env.uCity`, `env.uLit`, and floating origin.
    const camRx = (camWx - origin.ox) * sx;
    const camRz = (camWz - origin.oz) * sy;
    const camGround = groundAt(camWx, camWz);
    const camRy = camY !== undefined && Number.isFinite(camY)
      ? camY
      : (Number.isFinite(camGround) ? Math.max(0, camGround) : 0) + 120;
    voxelLights.updateForCamera(camRx, camRy, camRz, LANDMARK_LIGHT_RANGE_M, env.uCity.value);
    const activeLightCount = voxelLights.uniforms.uVLN.value;
    if (activeLightCount > 0) {
      const litGain = 0.70 + 0.30 * clamp01(env.uLit.value);
      const colArr = voxelLights.uniforms.uVLCol.value;
      for (let i = 0; i < activeLightCount; i++) {
        colArr[i].x *= litGain;
        colArr[i].y *= litGain;
        colArr[i].z *= litGain;
      }
    }
  }

  function getMountedIds(): NationwideLandmarkId[] {
    return Array.from(mounted.keys());
  }

  function getPendingCount(): number {
    return pendingReqById.size + readyQueue.size;
  }

  function getLightRig(): VoxelLightRig {
    return voxelLights;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    pendingReqById.clear();
    readyQueue.clear();
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination errors
      }
      worker = null;
    }
    for (const id of Array.from(mounted.keys())) {
      unmountLandmark(id);
    }
    mounted.clear();
    voxelLights.setCityActive(false);
    baseMaterial.dispose();
  }

  return {
    group,
    update,
    setCollider,
    getWarmupGroup,
    prepareShaders,
    getMountedIds,
    getPendingCount,
    getLightRig,
    dispose,
  };
}

export function getNationwideLandmarkSpec(id: NationwideLandmarkId): NationwideLandmarkSpec {
  const spec = SPEC_BY_ID.get(id);
  if (!spec) throw new Error(`Unknown nationwide landmark id: ${String(id)}`);
  return spec;
}
