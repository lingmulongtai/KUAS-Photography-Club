import {
  decodeMinimapData,
  findRegionAt,
  mergeMinimapData,
  resolvePlaceName,
  type MinimapData,
  type MinimapLang,
  type MinimapLodGeometry,
  type MinimapRawData,
} from './place-name.ts';
import { fromLocal, toLocal } from './geo.ts';
import { AIRPORTS_CATALOG, type AirportId } from './airports-data.ts';
import { FUJI_SUMMIT, NATIONWIDE_VIEW_MARKERS, VIEWS, type HeroView } from './views.ts';

export interface MinimapPose {
  x: number;
  z: number;
  headingDeg: number;
}

export type MinimapZoomMode = 'local' | 'region' | 'japan';
export type MinimapLodLevel = 'fine' | 'coarse';

export const MINIMAP_ZOOM_MODES: readonly MinimapZoomMode[] = ['local', 'region', 'japan'];

/** Cycle through the 3-tier minimap zoom modes: local -> region -> japan -> local. */
export function nextMinimapZoomMode(mode: MinimapZoomMode): MinimapZoomMode {
  if (mode === 'local') return 'region';
  if (mode === 'region') return 'japan';
  return 'local';
}

export interface MinimapViewport {
  centerX: number;
  centerZ: number;
  spanM: number;
  width: number;
  height: number;
}

export type MinimapMarkerKind = 'viewpoint' | 'airport';

export type MinimapMarkerCategory = 'fuji' | 'kansai' | 'landmark' | 'airport';
type CategoryFilter = MinimapMarkerCategory | 'all';

export interface MinimapMarker {
  category?: MinimapMarkerCategory;
  priority?: 1 | 2 | 3;
  /** Abbreviated map text. Hover and selection retain the full place name. */
  caption?: Record<MinimapLang, string>;
  id: string;
  kind: MinimapMarkerKind;
  x: number;
  z: number;
  lat: number;
  lon: number;
  ja: string;
  en: string;
  /** Corresponding HeroView key when directly flyable as a curated viewpoint. */
  viewKey?: HeroView;
  regionKey?: string;
  regionJa?: string;
  regionEn?: string;
  /** Airport metadata (populated when kind === 'airport'). */
  airportId?: AirportId;
  iata?: string;
  icao?: string;
  runwayId?: string;
}

export interface MinimapFlightPlan {
  fromX: number;
  fromZ: number;
  toX: number;
  toZ: number;
  destCode: string;
}

export interface MinimapFlightPlanArc {
  fromPx: number;
  fromPy: number;
  ctrlPx: number;
  ctrlPy: number;
  toPx: number;
  toPy: number;
  distPx: number;
  destCode: string;
}

/** Comfortable desktop & touch marker hit radii in CSS pixels. */
export const MINIMAP_HIT_RADIUS_DESKTOP_PX = 12;
export const MINIMAP_HIT_RADIUS_TOUCH_PX = 16;

export interface MinimapHitOptions {
  /** Override marker hit radius in CSS pixels (defaults to 12 px desktop, 16 px when touch=true). */
  hitRadiusPx?: number;
  /** Use the wider 16 px touch hit radius when `hitRadiusPx` is omitted. */
  touch?: boolean;
  /** Display language for resolved labels (defaults to 'ja'). */
  lang?: MinimapLang;
}

export interface MinimapMarkerHit {
  kind: 'marker';
  marker: MinimapMarker;
  distPx: number;
  wx: number;
  wz: number;
  px: number;
  py: number;
  label: string;
  secondary: string;
}

export interface MinimapLocationHit {
  kind: 'location';
  wx: number;
  wz: number;
  px: number;
  py: number;
  prefecture: { code: string; ja: string; en: string } | null;
  municipality: { code: string; pref: string; ja: string; en: string } | null;
  label: string;
  secondary: string;
  onLand: boolean;
}

export type MinimapHitResult = MinimapMarkerHit | MinimapLocationHit;

export type MinimapClickMode = 'cycle' | 'smart' | 'select';

export interface MountMinimapOptions {
  lang?: MinimapLang;
  dataUrl?: string;
  japanDataUrl?: string;
  reducedMotion?: () => boolean;
  /** Initial zoom mode (defaults to 'local'). */
  initialMode?: MinimapZoomMode;
  /** Mount already expanded as a Japan Atlas panel (triggers lazy nationwide fetch when visible). */
  expanded?: boolean;
  /** Custom marker list overriding both the compact map and the expanded atlas. */
  markers?: readonly MinimapMarker[];
  /** Optional active Airliner flight plan to draw as a dashed arc to the destination airport. */
  flightPlan?: MinimapFlightPlan | null;
  /**
   * Click behavior on the minimap canvas:
   * - `'cycle'`: cycle zoom modes (default when `onSelect` is omitted).
   * - `'smart'`: clicking a marker or anything while expanded calls `onSelect`; empty corner clicks cycle zoom (default when `onSelect` is provided).
   * - `'select'`: every click resolves via `hitTestMinimap` and invokes `onSelect`.
   */
  clickMode?: MinimapClickMode;
  onHover?: (hit: MinimapHitResult | null, event?: PointerEvent) => void;
  onSelect?: (hit: MinimapHitResult, event?: MouseEvent) => void;
}

export interface MinimapController {
  update(pose: MinimapPose): void;
  setVisible(visible: boolean): void;
  setLanguage(lang: MinimapLang): void;
  toggleMode(): void;
  setMode(mode: MinimapZoomMode): void;
  getMode(): MinimapZoomMode;
  setExpanded(expanded: boolean, opts?: { mode?: MinimapZoomMode; preserveFrame?: boolean }): void;
  isExpanded(): boolean;
  /** Multiplies the visible span, so 0.5 zooms in twofold. */
  zoomBy(factor: number, anchorPx?: number, anchorPy?: number): void;
  resetAtlasView(): void;
  focusPreset(presetId: AtlasRegionPresetId): void;
  focusOnPose(): void;
  setCategoryFilter(category: CategoryFilter): void;
  getCategoryFilter(): CategoryFilter;
  getAtlasZoomLevel(): number;
  setFlightPlan(plan: MinimapFlightPlan | null): void;
  setMarkers(markers: readonly MinimapMarker[]): void;
  getViewport(): MinimapViewport;
  getData(): MinimapData | null;
  prefetchData(x?: number, z?: number): void;
  hitTest(px: number, py: number, opts?: MinimapHitOptions): MinimapHitResult;
  resize(): void;
  destroy(): void;
}

/** Width/height represented across the minimap in zoomed local mode (~25 km around the user). */
export const LOCAL_SPAN_M = 25000;

/** Width/height represented across the minimap in region mode outside Kansai (~260 km around the user). */
export const REGION_SPAN_M = 260000;

/** Representative span (metres) for the full Japanese archipelago view (~2,400 km). */
export const JAPAN_SPAN_M = 2400000;

/** Viewport span threshold (metres) below which the fine geometry LOD is used. */
export const FINE_LOD_MAX_SPAN_M = 40000;

/** Fallback Kansai 5-prefecture extent used before minimap.json finishes loading. */
export const KANSAI_MINIMAP_BOUNDS: readonly [number, number, number, number] = [-137600, -86200, 63600, 127000];
const DEFAULT_REGION_BOUNDS = KANSAI_MINIMAP_BOUNDS;

/** Fallback full Japanese archipelago extent matching public/japan/minimap-japan.json. */
export const DEFAULT_JAPAN_BOUNDS: readonly [number, number, number, number] = [
  -1170200,
  -1170600,
  1198600,
  1215400,
];

export const ATLAS_MIN_SPAN_M = 6_000;
export const ATLAS_MAX_SPAN_M = 2_800_000;
type AtlasBounds = readonly [number, number, number, number];
type AtlasFrame = Pick<MinimapViewport, 'centerX' | 'centerZ' | 'spanM'>;

function regionPreset(ja: string, en: string, lat: number, lon: number, spanM: number) {
  const { x: centerX, z: centerZ } = toLocal(lat, lon);
  return { centerX, centerZ, spanM, ja, en };
}

const japanFit = fitBoundsViewport(DEFAULT_JAPAN_BOUNDS, 1, 1, 1.04);
export const ATLAS_REGION_PRESETS = {
  japan: { centerX: japanFit.centerX, centerZ: japanFit.centerZ, spanM: japanFit.spanM, ja: '全国', en: 'Japan' },
  fuji: regionPreset('富士山', 'Mt. Fuji', 35.34, 138.793, 68_000),
  kanto: regionPreset('関東', 'Kanto', 35.65, 139.94, 130_000),
  kansai: regionPreset('関西', 'Kansai', 34.98, 135.77, 155_000),
  hokkaido: regionPreset('北海道', 'Hokkaido', 43.15, 142.75, 596_000),
  tohoku: regionPreset('東北', 'Tohoku', 38.65, 140.85, 420_000),
  chugoku: regionPreset('中国・四国', 'Chugoku & Shikoku', 34.22, 133.10, 360_000),
  kyushu: regionPreset('九州', 'Kyushu', 32.55, 130.82, 470_000),
} as const;
export type AtlasRegionPresetId = keyof typeof ATLAS_REGION_PRESETS;

function clampSpan(span: number) {
  return Math.max(ATLAS_MIN_SPAN_M, Math.min(ATLAS_MAX_SPAN_M, span));
}

/** Constrain the centre, leaving room to inspect islands along the edges. */
export function clampAtlasViewport(vp: MinimapViewport, bounds: AtlasBounds = DEFAULT_JAPAN_BOUNDS): MinimapViewport {
  return {
    ...vp,
    centerX: Math.max(bounds[0], Math.min(bounds[2], vp.centerX)),
    centerZ: Math.max(bounds[1], Math.min(bounds[3], vp.centerZ)),
    spanM: clampSpan(vp.spanM),
  };
}

export function zoomAtlasViewportAt(
  vp: MinimapViewport, px: number, py: number, zoomFactor: number, bounds: AtlasBounds = DEFAULT_JAPAN_BOUNDS,
): MinimapViewport {
  if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return clampAtlasViewport(vp, bounds);
  const anchor = minimapToWorld(px, py, vp);
  const spanM = clampSpan(vp.spanM * zoomFactor);
  const ratio = spanM / vp.spanM;
  return clampAtlasViewport({
    ...vp, spanM,
    centerX: anchor.x + (vp.centerX - anchor.x) * ratio,
    centerZ: anchor.z + (vp.centerZ - anchor.z) * ratio,
  }, bounds);
}

export function panAtlasViewportBy(
  vp: MinimapViewport, deltaPx: number, deltaPy: number, bounds: AtlasBounds = DEFAULT_JAPAN_BOUNDS,
): MinimapViewport {
  const mPerPx = vp.spanM / Math.max(1, Math.min(vp.width, vp.height));
  return clampAtlasViewport({
    ...vp, centerX: vp.centerX - deltaPx * mPerPx, centerZ: vp.centerZ - deltaPy * mPerPx,
  }, bounds);
}

const AIRPORT_VIEW_KEY: Record<AirportId, HeroView> = {
  kix: 'kix',
  itami: 'itami',
  kobeAirport: 'kobeAirport',
  haneda: 'haneda',
  narita: 'narita',
  newChitose: 'newChitose',
  sendai: 'sendaiAirport',
  centrair: 'centrair',
  hiroshima: 'hiroshimaAirport',
  fukuoka: 'fukuokaAirport',
  naha: 'nahaAirport',
};

const AIRPORT_REGION_LABELS: Record<string, { key: string; ja: string; en: string }> = {
  Kansai: { key: 'kansai', ja: '関西', en: 'Kansai' },
  Kanto: { key: 'kanto', ja: '関東', en: 'Kanto' },
  Chubu: { key: 'chubu', ja: '中部', en: 'Chubu' },
  Hokkaido: { key: 'hokkaido', ja: '北海道', en: 'Hokkaido' },
  Tohoku: { key: 'tohoku', ja: '東北', en: 'Tohoku' },
  Chugoku: { key: 'chugoku', ja: '中国', en: 'Chugoku' },
  Kyushu: { key: 'kyushu', ja: '九州', en: 'Kyushu' },
  Okinawa: { key: 'kyushu', ja: '沖縄', en: 'Okinawa' },
};

/** All 11 major Japanese airports as interactive minimap markers (3 Kansai + 8 nationwide). */
export const MINIMAP_AIRPORT_MARKERS: readonly MinimapMarker[] = AIRPORTS_CATALOG.map((ap) => {
  const loc = toLocal(ap.lat, ap.lon);
  const reg = AIRPORT_REGION_LABELS[ap.region] ?? { key: ap.region.toLowerCase(), ja: ap.region, en: ap.region };
  return {
    id: `airport:${ap.id}`,
    kind: 'airport',
    category: 'airport',
    priority: 2,
    x: loc.x,
    z: loc.z,
    lat: ap.lat,
    lon: ap.lon,
    ja: ap.ja,
    en: ap.en,
    viewKey: AIRPORT_VIEW_KEY[ap.id],
    regionKey: reg.key,
    regionJa: reg.ja,
    regionEn: reg.en,
    airportId: ap.id,
    iata: ap.iata,
    icao: ap.icao,
    runwayId: ap.defaultApproachRunwayId,
  };
});

const FUJI_CAPTIONS = {
  mtFuji: { ja: '忠霊塔', en: 'Chureito Pagoda' },
  kawaguchikoLawson: { ja: '河口湖ローソン', en: 'Kawaguchiko Lawson' },
  fujiHoncho: { ja: '富士本町通り', en: 'Fuji Honcho' },
  hakoneTorii: { ja: '平和の鳥居', en: 'Heiwa-no-Torii' },
  fujiBenifuji: { ja: '本栖湖・紅富士', en: 'Lake Motosu' },
  fujiShinkansen: { ja: '富士山×新幹線', en: 'Shinkansen' },
  fujiUnkai: { ja: '富士山・雲海', en: 'Sea of Clouds' },
} satisfies Partial<Record<HeroView, Record<MinimapLang, string>>>;

const OVERVIEW_KEYS = new Set<HeroView>([
  'mtFuji', 'tokyoSkytree', 'nagoyaCastle', 'kanazawa', 'sapporo', 'sendai', 'miyajima', 'matsuyama', 'fukuoka', 'sakurajima', 'naha',
  'shogunzuka', 'abenoHarukas',
]);

const nationwideMarkers = NATIONWIDE_VIEW_MARKERS.map((m): MinimapMarker & { viewKey: HeroView } => ({
  category: m.key in FUJI_CAPTIONS ? 'fuji' : 'landmark',
  priority: OVERVIEW_KEYS.has(m.key) ? 1 : 2,
  id: `view:${m.key}`,
  kind: 'viewpoint',
  x: m.x,
  z: m.z,
  lat: m.lat,
  lon: m.lon,
  ja: m.nameJa,
  en: m.nameEn,
  viewKey: m.key,
  regionKey: m.regionKey,
  regionJa: m.regionJa,
  regionEn: m.regionEn,
}));

const COMPACT_NATIONWIDE_KEYS = new Set<HeroView>([
  'tokyoSkytree', 'tokyoTower', 'shibuya', 'rainbowBridge', 'haneda', 'narita', 'yokohama',
  'mtFuji', 'nagoyaCastle', 'centrair', 'sapporo', 'newChitose', 'hakodate',
  'sendai', 'sendaiAirport', 'miyajima', 'hiroshimaAirport',
  'fukuoka', 'fukuokaAirport', 'naha', 'nahaAirport',
]);

/** Compact map keeps its uncluttered 21 baseline nationwide selection at all three zoom tiers. */
export const MINIMAP_VIEWPOINT_MARKERS: readonly MinimapMarker[] = nationwideMarkers.filter(
  (m) => COMPACT_NATIONWIDE_KEYS.has(m.viewKey),
);

const AIRPORT_VIEW_KEY_SET = new Set<HeroView>(Object.values(AIRPORT_VIEW_KEY));

/**
 * Default non-overlapping compact minimap markers:
 * 13 scenic nationwide viewpoints (warm amber dots) + 11 major airports (cyan/teal diamonds,
 * including the 8 nationwide airports with their `viewKey` intact) = 24 unique locations.
 */
export const DEFAULT_MINIMAP_MARKERS: readonly MinimapMarker[] = [
  ...MINIMAP_VIEWPOINT_MARKERS.filter((m) => !m.viewKey || !AIRPORT_VIEW_KEY_SET.has(m.viewKey)),
  ...MINIMAP_AIRPORT_MARKERS,
];

const KANSAI_ATLAS_KEYS = [
  'shogunzuka', 'kiyomizu', 'kinkaku', 'tower', 'arashiyama', 'inari', 'atago', 'kameokaTerrace',
  'byodoin', 'hikone', 'yogo', 'todaiji', 'heijoPalace', 'osakaStation', 'abenoHarukas', 'umedaSky', 'tsutenkaku', 'usj',
  'region-osaka-castle', 'region-meriken', 'region-expo-2025',
] as const satisfies readonly HeroView[];

const shortCaptions: Partial<Record<HeroView, Record<MinimapLang, string>>> = {
  ...FUJI_CAPTIONS,
  kiyomizu: { ja: '清水寺', en: 'Kiyomizu-dera' },
  arashiyama: { ja: '嵐山', en: 'Arashiyama' },
  kameokaTerrace: { ja: '霧のテラス', en: 'Kiri Terrace' },
  byodoin: { ja: '平等院', en: 'Byodoin' },
  inari: { ja: '伏見稲荷', en: 'Fushimi Inari' },
  osakaStation: { ja: '大阪駅', en: 'Osaka Station' },
  umedaSky: { ja: '梅田スカイ', en: 'Umeda Sky' },
  tsutenkaku: { ja: '通天閣', en: 'Tsutenkaku' },
  usj: { ja: 'USJ', en: 'USJ' },
  'region-osaka-castle': { ja: '大阪城', en: 'Osaka Castle' },
  'region-meriken': { ja: '神戸ポートタワー', en: 'Kobe Port' },
  'region-expo-2025': { ja: '万博・大屋根リング', en: 'Expo Ring' },
  shibuya: { ja: '渋谷', en: 'Shibuya' },
  tokyoStation: { ja: '東京駅', en: 'Tokyo Station' },
  shinjukuTocho: { ja: '東京都庁', en: 'Tokyo Metro Gov' },
  asakusa: { ja: '浅草寺', en: 'Asakusa' },
  rainbowBridge: { ja: 'レインボーブリッジ', en: 'Rainbow Bridge' },
  yokohama: { ja: '横浜', en: 'Yokohama' },
  kamakuraDaibutsu: { ja: '鎌倉大仏', en: 'Kamakura' },
  enoshima: { ja: '江の島', en: 'Enoshima' },
  nikkoToshogu: { ja: '日光東照宮', en: 'Nikko' },
  shirakawago: { ja: '白川郷', en: 'Shirakawa-go' },
  kamikochi: { ja: '上高地', en: 'Kamikochi' },
  takayama: { ja: '飛騨高山', en: 'Takayama' },
  matsumotoCastle: { ja: '松本城', en: 'Matsumoto' },
  kanazawa: { ja: '金沢・兼六園', en: 'Kanazawa' },
  iseJingu: { ja: '伊勢神宮', en: 'Ise Jingu' },
  nachiFalls: { ja: '那智の滝', en: 'Nachi Falls' },
  sapporo: { ja: '札幌', en: 'Sapporo' },
  otaruCanal: { ja: '小樽運河', en: 'Otaru Canal' },
  bieiBluePond: { ja: '美瑛・青い池', en: 'Blue Pond' },
  goryokaku: { ja: '五稜郭', en: 'Goryokaku' },
  sendai: { ja: '仙台・青葉城', en: 'Sendai' },
  matsushima: { ja: '松島・五大堂', en: 'Matsushima' },
  hirosakiCastle: { ja: '弘前城', en: 'Hirosaki' },
  ginzanOnsen: { ja: '銀山温泉', en: 'Ginzan Onsen' },
  miyajima: { ja: '宮島', en: 'Miyajima' },
  hiroshimaDome: { ja: '原爆ドーム', en: 'Hiroshima Dome' },
  kurashiki: { ja: '倉敷美観地区', en: 'Kurashiki' },
  setoOhashi: { ja: '瀬戸大橋', en: 'Seto Ohashi' },
  izumoTaisha: { ja: '出雲大社', en: 'Izumo Taisha' },
  tsunoshima: { ja: '角島大橋', en: 'Tsunoshima' },
  matsuyama: { ja: '道後温泉', en: 'Dogo Onsen' },
  fukuoka: { ja: '福岡', en: 'Fukuoka' },
  kumamotoCastle: { ja: '熊本城', en: 'Kumamoto' },
  takachihoGorge: { ja: '高千穂峡', en: 'Takachiho' },
  sakurajima: { ja: '桜島', en: 'Sakurajima' },
  naha: { ja: '那覇・首里城', en: 'Shuri Castle' },
  capeManzamo: { ja: '万座毛', en: 'Manzamo' },
};

export const ATLAS_SPOT_MARKERS: readonly MinimapMarker[] = [
  ...nationwideMarkers.filter((m) => !AIRPORT_VIEW_KEY_SET.has(m.viewKey)).map((m) => {
    const key = m.viewKey;
    const eye = VIEWS[key].eye;
    return { ...m, caption: shortCaptions[key], ...(key === 'mtFuji' ? { ...eye, ...fromLocal(eye.x, eye.z) } : {}) };
  }),
  ...KANSAI_ATLAS_KEYS.map((key): MinimapMarker => {
    const { ref, ja, en } = VIEWS[key];
    return {
      id: `view:${key}`, kind: 'viewpoint', category: 'kansai', priority: OVERVIEW_KEYS.has(key) ? 1 : 3,
      ...ref, ...fromLocal(ref.x, ref.z), ja, en, caption: shortCaptions[key], viewKey: key,
      regionKey: 'kansai', regionJa: '関西', regionEn: 'Kansai',
    };
  }),
  ...MINIMAP_AIRPORT_MARKERS,
];

/** Return true when `(x, z)` lies within the Kansai 5-prefecture minimap bounds. */
export function isInsideKansaiBounds(x: number, z: number): boolean {
  return (
    x >= KANSAI_MINIMAP_BOUNDS[0] &&
    x <= KANSAI_MINIMAP_BOUNDS[2] &&
    z >= KANSAI_MINIMAP_BOUNDS[1] &&
    z <= KANSAI_MINIMAP_BOUNDS[3]
  );
}

/** Choose fine or coarse geometry LOD for the current viewport span. */
export function selectMinimapLod(spanM: number, hasFine: boolean): MinimapLodLevel {
  return hasFine && spanM <= FINE_LOD_MAX_SPAN_M ? 'fine' : 'coarse';
}

/** Target redraw interval (ms) for minimap updates: 30 Hz during zoom transitions, 20 Hz during smooth follow. */
export function minimapFrameIntervalMs(zoomTransition: boolean): number {
  return zoomTransition ? 33 : 50;
}

/** Return true if viewport center, span, or heading moved enough to change at least a fraction of a pixel on screen. */
export function shouldRedrawMinimap(
  prev: { x: number; z: number; spanM: number; headingDeg: number } | null,
  next: { x: number; z: number; spanM: number; headingDeg: number },
  minDimPx: number,
): boolean {
  if (!prev) return true;
  const scale = Math.max(1, minDimPx) / Math.max(1, next.spanM);
  const dxPx = Math.abs(next.x - prev.x) * scale;
  const dzPx = Math.abs(next.z - prev.z) * scale;
  if (dxPx >= 0.25 || dzPx >= 0.25) return true;
  if (Math.abs(next.spanM - prev.spanM) / Math.max(1, next.spanM) >= 0.002) return true;
  const dHeading = Math.abs((((next.headingDeg - prev.headingDeg) % 360) + 540) % 360 - 180);
  return dHeading >= 0.5;
}

/** Return the active geometry layer for `spanM` along with the selected LOD level. */
export function getMinimapGeometry(
  data: MinimapData,
  spanM: number,
): { level: MinimapLodLevel } & MinimapLodGeometry {
  const level = selectMinimapLod(spanM, Boolean(data.fine));
  if (level === 'fine' && data.fine) {
    return { level, ...data.fine };
  }
  return {
    level: 'coarse',
    prefectures: data.prefectures,
    municipalities: data.municipalities,
    lakes: data.lakes,
    rivers: data.rivers,
  };
}

type Rgb = readonly [number, number, number];

interface MinimapPalette {
  outsideBg: string;
  hatchStroke: string;
  landFill: string;
  prefHoverFill: string;
  waterFill: string;
  seaFill: string;
  waterEdge: string;
  prefStroke: string;
  muniStrokeZoomed: string;
  muniStrokeRegion: string;
  northColor: string;
  bodyFont: string;
  arrowFill: string;
  arrowStroke: string;
  arrowShadow: string;
  viewpointFill: string;
  fujiFill: string;
  landmarkFill: string;
  viewpointCore: string;
  viewpointStroke: string;
  airportFill: string;
  airportCore: string;
  airportStroke: string;
  hoverRing: string;
  hoverGlow: string;
  routeStroke: string;
  routeHalo: string;
  routeTargetRing: string;
  routeTargetGlow: string;
  labelInk: string;
  labelHalo: string;
}

function parseRgb(color: string, fallback: Rgb): Rgb {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
    }
  }
  const m = trimmed.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    ];
  }
  return fallback;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function toRgba(rgb: Rgb, alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
}

function toRgbCss(rgb: Rgb): string {
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

function resolveMinimapPalette(container: HTMLElement): MinimapPalette {
  const theme =
    typeof document !== 'undefined' ? document.documentElement?.dataset?.theme ?? 'light' : 'light';
  const isDark = theme === 'dark' || theme === 'black';
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(container) : null;
  const readVar = (name: string, fallback: string) => {
    const v = cs?.getPropertyValue(name)?.trim();
    return v || fallback;
  };

  const landRaw = readVar('--sketch-fill', isDark ? '#152538' : '#fdfaf2');
  const hoverRaw = readVar('--sketch-fill-hover', isDark ? '#1d324b' : '#f5eedd');
  const inkRaw = readVar('--sketch-ink', isDark ? '#edf6f8' : '#122a30');
  const mutedRaw = readVar('--sketch-muted', isDark ? '#c2d8e0' : '#2d4c55');
  const strokeRaw = readVar('--sketch-stroke', isDark ? 'rgba(168, 228, 234, 0.78)' : '#1b363d');
  const accentRaw = readVar('--sketch-accent', isDark ? '#8be0e8' : '#14636c');
  const brandPaleRaw = readVar('--brand-pale', isDark ? '#193b48' : '#e4f5f6');
  const brandRaw = readVar('--brand', '#64bec6');
  const bodyFont = readVar('--body', 'system-ui, -apple-system, sans-serif');

  const landRgb = parseRgb(landRaw, isDark ? [21, 37, 56] : [253, 250, 242]);
  const hoverRgb = parseRgb(hoverRaw, isDark ? [29, 50, 75] : [245, 238, 221]);
  const inkRgb = parseRgb(inkRaw, isDark ? [237, 246, 248] : [18, 42, 48]);
  const mutedRgb = parseRgb(mutedRaw, isDark ? [194, 216, 224] : [45, 76, 85]);
  const accentRgb = parseRgb(accentRaw, isDark ? [139, 224, 232] : [20, 99, 108]);
  const brandPaleRgb = parseRgb(brandPaleRaw, isDark ? [25, 59, 72] : [228, 245, 246]);
  const brandRgb = parseRgb(brandRaw, [100, 190, 198]);

  const outsideRgb = isDark
    ? mixRgb(landRgb, [5, 10, 18], 0.42)
    : mixRgb(hoverRgb, inkRgb, 0.045);
  const waterFillRgb = isDark
    ? mixRgb(brandPaleRgb, brandRgb, 0.18)
    : mixRgb(brandPaleRgb, brandRgb, 0.34);
  const waterEdgeRgb = isDark
    ? mixRgb(brandRgb, accentRgb, 0.35)
    : mixRgb(brandRgb, accentRgb, 0.48);
  const prefHoverRgb = isDark
    ? mixRgb(landRgb, accentRgb, 0.24)
    : mixRgb(landRgb, [227, 154, 45], 0.16);
  const amberRgb: Rgb = isDark ? [246, 194, 96] : [217, 134, 24];
  const tealRgb: Rgb = isDark ? [66, 216, 206] : [15, 138, 138];

  return {
    outsideBg: toRgbCss(outsideRgb),
    hatchStroke: toRgba(inkRgb, isDark ? 0.085 : 0.08),
    landFill: landRaw,
    prefHoverFill: toRgbCss(prefHoverRgb),
    waterFill: toRgbCss(waterFillRgb),
    seaFill: toRgbCss(isDark ? mixRgb([9, 21, 39], waterFillRgb, 0.22) : mixRgb(waterFillRgb, [221, 238, 255], 0.52)),
    waterEdge: toRgba(waterEdgeRgb, isDark ? 0.56 : 0.62),
    prefStroke: strokeRaw,
    muniStrokeZoomed: toRgba(inkRgb, 0.25),
    muniStrokeRegion: toRgba(inkRgb, 0.16),
    northColor: toRgba(mutedRgb, 0.85),
    bodyFont,
    arrowFill: accentRaw,
    arrowStroke: inkRaw,
    arrowShadow: isDark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(18, 42, 48, 0.28)',
    viewpointFill: toRgbCss(amberRgb),
    fujiFill: isDark ? '#ff7b74' : '#cd4043',
    landmarkFill: isDark ? '#e8a252' : '#a85b15',
    viewpointCore: isDark ? '#fff7e0' : '#fdfaf2',
    viewpointStroke: isDark ? 'rgba(11, 20, 32, 0.88)' : 'rgba(27, 54, 61, 0.82)',
    airportFill: toRgbCss(tealRgb),
    airportCore: isDark ? '#0b1826' : '#fdfaf2',
    airportStroke: isDark ? 'rgba(235, 250, 252, 0.86)' : 'rgba(18, 42, 48, 0.86)',
    hoverRing: accentRaw,
    hoverGlow: toRgba(accentRgb, isDark ? 0.34 : 0.25),
    routeStroke: isDark ? toRgbCss(tealRgb) : accentRaw,
    routeHalo: isDark ? 'rgba(9, 17, 28, 0.72)' : 'rgba(253, 250, 242, 0.84)',
    routeTargetRing: toRgbCss(amberRgb),
    routeTargetGlow: toRgba(amberRgb, isDark ? 0.30 : 0.24),
    labelInk: inkRaw,
    labelHalo: isDark ? 'rgba(12, 24, 38, 0.86)' : 'rgba(253, 250, 242, 0.92)',
  };
}

function createHatchPattern(
  ctx: CanvasRenderingContext2D,
  strokeColor: string,
): CanvasPattern | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const tile = document.createElement('canvas');
  const size = 8;
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext?.('2d');
  if (!tctx) return null;
  tctx.strokeStyle = strokeColor;
  tctx.lineWidth = 0.85;
  tctx.beginPath();
  tctx.moveTo(-2, size + 2);
  tctx.lineTo(size + 2, -2);
  tctx.moveTo(-2, 2);
  tctx.lineTo(2, -2);
  tctx.moveTo(size - 2, size + 2);
  tctx.lineTo(size + 2, size - 2);
  tctx.stroke();
  return typeof ctx.createPattern === 'function' ? ctx.createPattern(tile, 'repeat') : null;
}

function fitBoundsViewport(
  bounds: readonly [number, number, number, number],
  width: number,
  height: number,
  padding: number,
): MinimapViewport {
  const [minX, minZ, maxX, maxZ] = bounds;
  const spanX = Math.max(1000, maxX - minX);
  const spanZ = Math.max(1000, maxZ - minZ);
  const minDim = Math.max(1, Math.min(width, height));
  const fitX = spanX * (minDim / Math.max(1, width));
  const fitZ = spanZ * (minDim / Math.max(1, height));
  return {
    centerX: (minX + maxX) * 0.5,
    centerZ: (minZ + maxZ) * 0.5,
    spanM: Math.max(fitX, fitZ) * padding,
    width,
    height,
  };
}

/**
 * Compute the north-up viewport for zoomed local mode (25 km), regional mode
 * (whole Kansai when inside Kansai; 260 km centred on user anywhere else in Japan),
 * or full nationwide Japan archipelago mode (~2,400 km).
 */
export function computeMinimapViewport(
  mode: MinimapZoomMode,
  centerX: number,
  centerZ: number,
  regionBounds: readonly [number, number, number, number],
  width: number,
  height: number,
  japanBounds: readonly [number, number, number, number] = DEFAULT_JAPAN_BOUNDS,
): MinimapViewport {
  if (mode === 'local') {
    return { centerX, centerZ, spanM: LOCAL_SPAN_M, width, height };
  }
  if (mode === 'japan') {
    const regionSpan = Math.max(regionBounds[2] - regionBounds[0], regionBounds[3] - regionBounds[1]);
    const archipelagoBounds = regionSpan > 800_000 ? regionBounds : japanBounds;
    return fitBoundsViewport(archipelagoBounds, width, height, 1.04);
  }
  if (isInsideKansaiBounds(centerX, centerZ)) {
    const regionSpan = Math.max(regionBounds[2] - regionBounds[0], regionBounds[3] - regionBounds[1]);
    const kansaiFitBounds = regionSpan > 0 && regionSpan <= 450_000 ? regionBounds : DEFAULT_REGION_BOUNDS;
    return fitBoundsViewport(kansaiFitBounds, width, height, 1.12);
  }
  return { centerX, centerZ, spanM: REGION_SPAN_M, width, height };
}

/** Project hero local metres `(worldX, worldZ)` (+x east, +z south) into north-up canvas pixels. */
export function worldToMinimap(
  worldX: number,
  worldZ: number,
  vp: MinimapViewport,
): { px: number; py: number } {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  return {
    px: vp.width * 0.5 + (worldX - vp.centerX) * scale,
    py: vp.height * 0.5 + (worldZ - vp.centerZ) * scale,
  };
}

/**
 * Exact inverse of `worldToMinimap`: map north-up canvas CSS pixels `(px, py)`
 * back into hero local metres `(x, z)` (+x east, +z south).
 */
export function minimapToWorld(
  px: number,
  py: number,
  vp: MinimapViewport,
): { x: number; z: number } {
  const minDim = Math.min(vp.width, vp.height);
  const invScale = minDim > 0 ? Math.max(1, vp.spanM) / minDim : 0;
  return {
    x: vp.centerX + (px - vp.width * 0.5) * invScale,
    z: vp.centerZ + (py - vp.height * 0.5) * invScale,
  };
}

/**
 * Compute quadratic Bézier screen coordinates for an active Airliner flight-plan route arc,
 * curving gracefully toward the northern/upper perpendicular for clean legibility across Japan.
 */
export function computeFlightPlanArc(
  plan: MinimapFlightPlan,
  vp: MinimapViewport,
): MinimapFlightPlanArc {
  const from = worldToMinimap(plan.fromX, plan.fromZ, vp);
  const to = worldToMinimap(plan.toX, plan.toZ, vp);
  const dx = to.px - from.px;
  const dy = to.py - from.py;
  const distPx = Math.hypot(dx, dy);
  const midX = (from.px + to.px) * 0.5;
  const midY = (from.py + to.py) * 0.5;
  if (distPx < 2) {
    return {
      fromPx: from.px,
      fromPy: from.py,
      ctrlPx: midX,
      ctrlPy: midY,
      toPx: to.px,
      toPy: to.py,
      distPx,
      destCode: plan.destCode,
    };
  }
  const tx = dx / distPx;
  const ty = dy / distPx;
  // Choose the perpendicular that arches northward/upward (-y) when horizontal, or smoothly westward when vertical.
  let nx = -ty;
  let ny = tx;
  if (ny > 0 || (ny === 0 && nx > 0)) {
    nx = -nx;
    ny = -ny;
  }
  const archPx = Math.min(36, Math.max(6, distPx * 0.16));
  return {
    fromPx: from.px,
    fromPy: from.py,
    ctrlPx: midX + nx * archPx,
    ctrlPy: midY + ny * archPx,
    toPx: to.px,
    toPy: to.py,
    distPx,
    destCode: plan.destCode,
  };
}

/**
 * Hit-test canvas CSS coordinates `(px, py)` against interactive markers first (within `12 px`
 * desktop / `16 px` touch radius), falling back to the exact world coordinate `(wx, wz)` and
 * matched municipality / prefecture polygon from decoded minimap data.
 */
export function hitTestMinimap(
  px: number,
  py: number,
  vp: MinimapViewport,
  markers: readonly MinimapMarker[] = DEFAULT_MINIMAP_MARKERS,
  data: MinimapData | null = null,
  opts: MinimapHitOptions = {},
): MinimapHitResult {
  const lang: MinimapLang = opts.lang ?? 'ja';
  const radius =
    opts.hitRadiusPx ?? (opts.touch ? MINIMAP_HIT_RADIUS_TOUCH_PX : MINIMAP_HIT_RADIUS_DESKTOP_PX);

  let bestMarker: MinimapMarker | null = null;
  let bestDist = radius;
  let bestMx = 0;
  let bestMy = 0;

  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    const { px: mx, py: my } = worldToMinimap(marker.x, marker.z, vp);
    if (mx < -radius || mx > vp.width + radius || my < -radius || my > vp.height + radius) continue;
    const dist = Math.hypot(px - mx, py - my);
    if (dist <= bestDist) {
      const tieAirport =
        bestMarker &&
        Math.abs(dist - bestDist) <= 1e-6 &&
        marker.kind === 'airport' &&
        bestMarker.kind !== 'airport';
      if (!bestMarker || dist < bestDist - 1e-6 || tieAirport) {
        bestMarker = marker;
        bestDist = dist;
        bestMx = mx;
        bestMy = my;
      }
    }
  }

  if (bestMarker) {
    const regionLabel = lang === 'en' ? (bestMarker.regionEn ?? '') : (bestMarker.regionJa ?? '');
    const secondary =
      bestMarker.kind === 'airport' && bestMarker.iata
        ? regionLabel
          ? `${bestMarker.iata} · ${regionLabel}`
          : bestMarker.iata
        : regionLabel;
    return {
      kind: 'marker',
      marker: bestMarker,
      distPx: bestDist,
      wx: bestMarker.x,
      wz: bestMarker.z,
      px: bestMx,
      py: bestMy,
      label: bestMarker[lang],
      secondary,
    };
  }

  const { x: wx, z: wz } = minimapToWorld(px, py, vp);
  const muniList = data ? (data.municipalities.length > 0 ? (data.fine?.municipalities ?? data.municipalities) : []) : [];
  const prefList = data ? (data.prefectures.length > 0 ? (data.fine?.prefectures ?? data.prefectures) : []) : [];
  const muni = muniList.length > 0 ? findRegionAt(wx, wz, muniList) : null;
  const pref = data
    ? muni
      ? data.prefByCode.get(muni.pref) ?? null
      : findRegionAt(wx, wz, prefList)
    : null;

  let label = '';
  let secondary = '';
  if (muni) {
    label = muni[lang];
    secondary = muni.code.startsWith('261')
      ? lang === 'en'
        ? 'Kyoto'
        : '京都市'
      : pref
        ? pref[lang]
        : '';
  } else if (pref) {
    label = pref[lang];
  }

  return {
    kind: 'location',
    wx,
    wz,
    px,
    py,
    prefecture: pref ? { code: pref.code, ja: pref.ja, en: pref.en } : null,
    municipality: muni ? { code: muni.code, pref: muni.pref, ja: muni.ja, en: muni.en } : null,
    label,
    secondary,
    onLand: Boolean(pref || muni),
  };
}

function traceRings(ctx: CanvasRenderingContext2D, rings: readonly Float32Array[], vp: MinimapViewport) {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  const halfW = vp.width * 0.5;
  const halfH = vp.height * 0.5;
  const cx = vp.centerX;
  const cz = vp.centerZ;
  for (const ring of rings) {
    if (ring.length < 6) continue;
    ctx.moveTo(halfW + (ring[0] - cx) * scale, halfH + (ring[1] - cz) * scale);
    for (let i = 2; i < ring.length; i += 2) {
      ctx.lineTo(halfW + (ring[i] - cx) * scale, halfH + (ring[i + 1] - cz) * scale);
    }
    ctx.closePath();
  }
}

function viewportIntersection(vp: MinimapViewport) {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  const halfWorldW = (vp.width * 0.5) / scale;
  const halfWorldH = (vp.height * 0.5) / scale;
  const left = vp.centerX - halfWorldW, right = vp.centerX + halfWorldW;
  const top = vp.centerZ - halfWorldH, bottom = vp.centerZ + halfWorldH;
  return (bbox: readonly [number, number, number, number]) =>
    bbox[2] >= left && bbox[0] <= right && bbox[3] >= top && bbox[1] <= bottom;
}

function drawViewpointMarker(
  ctx: CanvasRenderingContext2D,
  mx: number,
  my: number,
  radius: number,
  hovered: boolean,
  palette: MinimapPalette,
  category?: MinimapMarkerCategory,
) {
  if (hovered) {
    ctx.beginPath();
    ctx.arc(mx, my, radius + 4.2, 0, Math.PI * 2);
    ctx.fillStyle = palette.hoverGlow;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(mx, my, radius + 2.4, 0, Math.PI * 2);
    ctx.strokeStyle = palette.hoverRing;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(mx, my, radius, 0, Math.PI * 2);
  ctx.fillStyle = category === 'fuji' ? palette.fujiFill
    : category === 'landmark' ? palette.landmarkFill : palette.viewpointFill;
  ctx.fill();
  ctx.strokeStyle = category ? palette.landFill : palette.viewpointStroke;
  ctx.lineWidth = category ? 1.6 : hovered ? 1.3 : 0.95;
  ctx.stroke();

  if (category === 'fuji') {
    ctx.beginPath();
    ctx.moveTo(mx - radius * 0.62, my + radius * 0.35);
    ctx.lineTo(mx - radius * 0.1, my - radius * 0.45);
    ctx.lineTo(mx + radius * 0.1, my - radius * 0.45);
    ctx.lineTo(mx + radius * 0.62, my + radius * 0.35);
    ctx.closePath();
    ctx.fillStyle = palette.viewpointCore;
    ctx.fill();
  } else if (radius >= 3.4) {
    ctx.beginPath();
    ctx.arc(mx, my, radius * 0.34, 0, Math.PI * 2);
    ctx.fillStyle = palette.viewpointCore;
    ctx.fill();
  }
}

function drawAirportMarker(
  ctx: CanvasRenderingContext2D,
  mx: number,
  my: number,
  radius: number,
  hovered: boolean,
  palette: MinimapPalette,
) {
  if (hovered) {
    ctx.beginPath();
    ctx.arc(mx, my, radius + 4.6, 0, Math.PI * 2);
    ctx.fillStyle = palette.hoverGlow;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(mx, my, radius + 2.6, 0, Math.PI * 2);
    ctx.strokeStyle = palette.hoverRing;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }

  // Crisp cyan/teal rotated diamond with subtle inner runway glyph.
  ctx.beginPath();
  ctx.moveTo(mx, my - radius);
  ctx.lineTo(mx + radius, my);
  ctx.lineTo(mx, my + radius);
  ctx.lineTo(mx - radius, my);
  ctx.closePath();
  ctx.fillStyle = palette.airportFill;
  ctx.fill();
  ctx.strokeStyle = palette.airportStroke;
  ctx.lineWidth = hovered ? 1.3 : 0.95;
  ctx.lineJoin = 'round';
  ctx.stroke();

  if (radius >= 4.0) {
    const bar = radius * 0.44;
    ctx.beginPath();
    ctx.moveTo(mx - bar * 0.65, my + bar * 0.65);
    ctx.lineTo(mx + bar * 0.65, my - bar * 0.65);
    ctx.strokeStyle = palette.airportCore;
    ctx.lineWidth = 1.15;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

const ATLAS_OVERVIEW_SPAN_M = 600_000;
const ATLAS_DETAIL_SPAN_M = 160_000;

function atlasMarkersAt(markers: readonly MinimapMarker[], spanM: number, filter: CategoryFilter) {
  return markers.filter((m) => {
    if (filter !== 'all') return (m.category ?? (m.kind === 'airport' ? 'airport' : 'landmark')) === filter;
    if (m.kind === 'airport' || !m.priority || m.priority === 1) return true;
    return spanM <= (m.priority === 2 ? ATLAS_OVERVIEW_SPAN_M : ATLAS_DETAIL_SPAN_M);
  });
}

type LabelBox = [left: number, top: number, right: number, bottom: number];
type AtlasLabel = { marker: MinimapMarker; box: LabelBox; text: string };

function placeAtlasLabel(x: number, y: number, width: number, vp: MinimapViewport, occupied: LabelBox[]) {
  // Try nearby sides first, then progressively more distant rows for dense city centres.
  for (const dy of [0, -19, 19, -38, 38, -57, 57, -76, 76]) {
    const top = y + dy - 9;
    if (top < 4 || top + 18 > vp.height - 4) continue;
    for (const candidate of [x + 10, x - width - 10, x - width / 2]) {
      const left = Math.max(4, Math.min(vp.width - 4 - width, candidate));
      const right = left + width;
      if (left < 4 || right > vp.width - 4) continue;
      if (occupied.some(([l, t, r, b]) => left < r && right > l && top < b && top + 18 > t)) continue;
      const box: LabelBox = [left, top, right, top + 18];
      occupied.push(box);
      return box;
    }
  }
  return null;
}

function drawAtlasSpots(
  ctx: CanvasRenderingContext2D, vp: MinimapViewport, markers: readonly MinimapMarker[],
  hoveredId: string | null, lang: MinimapLang, filter: CategoryFilter,
  palette: MinimapPalette, pose: MinimapPose | null, plan: MinimapFlightPlan | null, labelHover: boolean,
) {
  const overview = vp.spanM > ATLAS_OVERVIEW_SPAN_M && filter === 'all';
  // Hovering a label must not move it out from under the pointer.
  const rank = (m: MinimapMarker) => !labelHover && m.id === hoveredId ? 0 : m.priority === 1 ? 1
    : m.category === 'fuji' || m.kind === 'airport' ? 2 : m.priority === 2 ? 3 : 4;
  const pins = markers.map((m) => ({ m, ...worldToMinimap(m.x, m.z, vp) }))
    .filter(({ px, py }) => px >= -8 && px <= vp.width + 8 && py >= -8 && py <= vp.height + 8)
    .sort((a, b) => rank(a.m) - rank(b.m));
  const occupied: LabelBox[] = [[vp.width - 25, 0, vp.width, 24]];
  for (const { px, py } of pins) occupied.push([px - 8, py - 8, px + 8, py + 8]);
  if (pose) {
    const { px, py } = worldToMinimap(pose.x, pose.z, vp);
    occupied.push([px - 10, py - 10, px + 10, py + 10]);
  }
  if (plan) {
    const { px, py } = worldToMinimap(plan.toX, plan.toZ, vp);
    occupied.push([px - 40, py - 11, px + 40, py + 11]);
  }

  ctx.save();
  ctx.lineJoin = 'round';
  if (vp.spanM <= ATLAS_DETAIL_SPAN_M) {
    const { px, py } = worldToMinimap(FUJI_SUMMIT.x, FUJI_SUMMIT.z, vp);
    occupied.push([px - 12, py - 9, px + 12, py + 9]);
    ctx.beginPath();
    ctx.moveTo(px - 9, py + 5);
    ctx.lineTo(px - 2, py - 6);
    ctx.lineTo(px + 2, py - 6);
    ctx.lineTo(px + 9, py + 5);
    ctx.closePath();
    ctx.moveTo(px - 5, py - 1);
    ctx.lineTo(px, py + 1);
    ctx.lineTo(px + 5, py - 1);
    ctx.strokeStyle = palette.labelHalo;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = palette.fujiFill;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  const fontSize = overview || vp.width < 340 ? 11 : 12;
  ctx.font = `700 ${fontSize}px ${palette.bodyFont}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const labels: AtlasLabel[] = [];
  for (const { m, px, py } of pins) {
    if (overview && m.priority !== 1 && m.id !== hoveredId) continue;
    if (m.iata && m.iata === plan?.destCode) continue;
    const text = overview && m.viewKey === 'mtFuji' ? (lang === 'ja' ? '富士山' : 'Mt. Fuji')
      : m.iata ?? m.caption?.[lang] ?? m[lang];
    const width = Math.ceil(ctx.measureText(text)?.width ?? text.length * fontSize) + 8;
    const box = placeAtlasLabel(px, py, width, vp, occupied);
    if (!box) continue;
    const [left, top, right] = box;
    const cy = top + 9;
    if (Math.abs(cy - py) > 10) {
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(Math.min(right, Math.max(left, px)), cy);
      ctx.lineWidth = 0.8;
      ctx.strokeStyle = palette.northColor;
      ctx.stroke();
    }
    labels.push({ text, box, marker: m });
  }
  for (const { text, box, marker } of labels) {
    const x = box[0] + 4;
    const y = box[1] + 9;
    const hovered = marker.id === hoveredId;
    ctx.lineWidth = 4;
    ctx.strokeStyle = palette.labelHalo;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = hovered ? palette.hoverRing : palette.labelInk;
    ctx.fillText(text, x, y);
  }

  // Paint in reverse priority so the hovered badge is always on top.
  for (let i = pins.length - 1; i >= 0; i--) {
    const { m, px, py } = pins[i];
    const hovered = m.id === hoveredId;
    if (m.kind === 'airport') {
      drawAirportMarker(ctx, px, py, hovered ? 7 : overview ? 3 : 5.8, hovered, palette);
    } else {
      const r = m.category === 'fuji' ? 7.5 : 5.4;
      drawViewpointMarker(ctx, px, py, hovered ? r + 1 : overview ? r * 0.8 : r, hovered, palette, m.category);
    }
  }
  ctx.restore();
  return labels;
}

function drawFlightPlanOverlay(
  ctx: CanvasRenderingContext2D,
  plan: MinimapFlightPlan,
  vp: MinimapViewport,
  expanded: boolean,
  palette: MinimapPalette,
) {
  const arc = computeFlightPlanArc(plan, vp);
  const dash = expanded ? [6, 4] : [4.5, 3.5];

  if (arc.distPx >= 2) {
    ctx.save();
    // Subtle paper halo for readability across coastlines and prefecture strokes.
    ctx.beginPath();
    ctx.moveTo(arc.fromPx, arc.fromPy);
    ctx.quadraticCurveTo(arc.ctrlPx, arc.ctrlPy, arc.toPx, arc.toPy);
    ctx.strokeStyle = palette.routeHalo;
    ctx.lineWidth = expanded ? 3.8 : 2.8;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(arc.fromPx, arc.fromPy);
    ctx.quadraticCurveTo(arc.ctrlPx, arc.ctrlPy, arc.toPx, arc.toPy);
    ctx.strokeStyle = palette.routeStroke;
    ctx.lineWidth = expanded ? 2.0 : 1.5;
    ctx.lineCap = 'round';
    ctx.setLineDash?.(dash);
    ctx.stroke();
    ctx.setLineDash?.([]);
    ctx.restore();
  }

  // Destination target ring + optional IATA code badge.
  const tx = arc.toPx;
  const ty = arc.toPy;
  const inBounds = tx >= -14 && tx <= vp.width + 14 && ty >= -14 && ty <= vp.height + 14;
  if (!inBounds) return;

  ctx.save();
  ctx.beginPath();
  ctx.arc(tx, ty, expanded ? 9.5 : 6.8, 0, Math.PI * 2);
  ctx.fillStyle = palette.routeTargetGlow;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(tx, ty, expanded ? 6.4 : 4.5, 0, Math.PI * 2);
  ctx.strokeStyle = palette.routeTargetRing;
  ctx.lineWidth = expanded ? 1.8 : 1.35;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(tx, ty, expanded ? 2.1 : 1.5, 0, Math.PI * 2);
  ctx.fillStyle = palette.routeTargetRing;
  ctx.fill();

  if (arc.destCode) {
    const code = arc.destCode.trim().toUpperCase();
    if (code) {
      const fontSize = expanded ? 10 : 8.5;
      ctx.font = `700 ${fontSize}px ${palette.bodyFont}`;
      const placeLeft = tx > vp.width - 42;
      ctx.textAlign = placeLeft ? 'right' : 'left';
      ctx.textBaseline = 'middle';
      const lx = placeLeft ? tx - (expanded ? 9 : 7) : tx + (expanded ? 9 : 7);
      const ly = Math.max(10, Math.min(vp.height - 10, ty));
      ctx.strokeStyle = palette.labelHalo;
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.strokeText?.(code, lx, ly);
      ctx.fillStyle = palette.labelInk;
      ctx.fillText(code, lx, ly);
    }
  }
  ctx.restore();
}

/**
 * Mount the minimal explore-mode minimap & interactive Japan Atlas inside `container`.
 * Expects optional `[data-minimap-primary]`, `[data-minimap-secondary]`, `[data-minimap-toggle]`
 * and `canvas` descendants, or creates them if absent.
 */
export function mountMinimap(container: HTMLElement, opts: MountMinimapOptions = {}): MinimapController {
  let lang: MinimapLang = opts.lang ?? 'ja';
  const dataUrl = opts.dataUrl ?? '/kansai/minimap.json';
  const japanDataUrl = opts.japanDataUrl ?? '/japan/minimap-japan.json';
  const isReducedMotion = opts.reducedMotion ?? (() => false);
  const clickMode: MinimapClickMode = opts.clickMode ?? (opts.onSelect ? 'smart' : 'cycle');

  const placeEl = container.querySelector<HTMLElement>('.minimap-place');
  const primaryEl =
    container.querySelector<HTMLElement>('[data-minimap-primary]') ??
    (() => {
      const el = document.createElement('p');
      el.className = 'minimap-primary';
      el.dataset.minimapPrimary = '';
      container.appendChild(el);
      return el;
    })();
  const secondaryEl =
    container.querySelector<HTMLElement>('[data-minimap-secondary]') ??
    (() => {
      const el = document.createElement('p');
      el.className = 'minimap-secondary';
      el.dataset.minimapSecondary = '';
      container.appendChild(el);
      return el;
    })();
  const toggleBtn =
    container.querySelector<HTMLButtonElement>('[data-minimap-toggle]') ??
    (() => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'minimap-pad';
      btn.dataset.minimapToggle = '';
      container.appendChild(btn);
      return btn;
    })();
  const canvas =
    toggleBtn.querySelector<HTMLCanvasElement>('canvas') ??
    (() => {
      const c = document.createElement('canvas');
      toggleBtn.appendChild(c);
      return c;
    })();

  const ctx = canvas.getContext('2d');

  let kansaiData: MinimapData | null = null;
  let japanData: MinimapData | null = null;
  let data: MinimapData | null = null;
  let fetchAbort: AbortController | null = null;
  let fetchStarted = false;
  let japanFetchAbort: AbortController | null = null;
  let japanFetchStarted = false;

  let visible = false;
  let expanded = Boolean(opts.expanded);
  let mode: MinimapZoomMode = opts.initialMode ?? (expanded ? 'japan' : 'local');
  let atlasFrame: AtlasFrame | null = null;
  let savedAtlasFrame: AtlasFrame | null = null;
  let atlasLabels: AtlasLabel[] = [];
  let labelHover = false;
  let categoryFilter: CategoryFilter = 'all';
  let customMarkers = opts.markers;
  const activeMarkers = (vp: MinimapViewport) => expanded
    ? atlasMarkersAt(customMarkers ?? ATLAS_SPOT_MARKERS, vp.spanM, categoryFilter)
    : customMarkers ?? DEFAULT_MINIMAP_MARKERS;
  let flightPlan: MinimapFlightPlan | null = opts.flightPlan ?? null;
  let hoveredMarkerId: string | null = null;
  let hoveredPrefCode: string | null = null;
  let destroyed = false;

  let pose: MinimapPose | null = null;
  let smoothX = 0;
  let smoothZ = 0;
  let smoothSpan = LOCAL_SPAN_M;
  let smoothInitialized = false;
  let rafId = 0;
  let lastFrameMs = 0;
  let lastDrawMs = -Infinity;
  let lastDrawn: { x: number; z: number; spanM: number; headingDeg: number } | null = null;
  let dirty = true;
  let sizeDirty = true;
  let lastPrimary = '';
  let lastSecondary = '';
  let cssWidth = 0;
  let cssHeight = 0;
  let lastDpr = 0;
  let palette: MinimapPalette = resolveMinimapPalette(container);
  let hatchPattern: CanvasPattern | null = ctx ? createHatchPattern(ctx, palette.hatchStroke) : null;

  const refreshTheme = () => {
    palette = resolveMinimapPalette(container);
    hatchPattern = ctx ? createHatchPattern(ctx, palette.hatchStroke) : null;
  };

  const syncAria = () => {
    const role = typeof toggleBtn.getAttribute === 'function' ? toggleBtn.getAttribute('role') : null;
    const isButton = toggleBtn.tagName === 'BUTTON' || role === 'button' || (!toggleBtn.tagName && !role);
    if (expanded) {
      const hint = lang === 'en'
        ? 'Japan map. Drag to pan, scroll or pinch to zoom, select a pin to visit.'
        : '全国マップ。ドラッグで移動、スクロールやピンチで拡大縮小、ピンを選んで移動。';
      toggleBtn.setAttribute('aria-label', hint);
      if (isButton) toggleBtn.setAttribute('aria-pressed', 'true');
      else toggleBtn.removeAttribute?.('aria-pressed');
      toggleBtn.title = '';
      return;
    }
    const label =
      mode === 'local'
        ? lang === 'en'
          ? 'Minimap (Local 25 km view). Click to switch to Region view.'
          : 'ミニマップ（周辺25 km表示）。クリックで広域表示に切り替え。'
        : mode === 'region'
          ? lang === 'en'
            ? 'Minimap (Region view). Click to switch to Japan view.'
            : 'ミニマップ（広域表示）。クリックで日本全国表示に切り替え。'
          : lang === 'en'
            ? 'Minimap (Japan nationwide view). Click to switch to Local view.'
            : 'ミニマップ（日本全国表示）。クリックで周辺表示に切り替え。';
    toggleBtn.setAttribute('aria-label', label);
    if (isButton) toggleBtn.setAttribute('aria-pressed', String(mode !== 'local'));
    else toggleBtn.removeAttribute?.('aria-pressed');
    toggleBtn.title =
      mode === 'local'
        ? lang === 'en'
          ? 'Local / Region / Japan — Show Region'
          : '周辺 / 広域 / 日本全国 — 広域を表示'
        : mode === 'region'
          ? lang === 'en'
            ? 'Local / Region / Japan — Show Japan'
            : '周辺 / 広域 / 日本全国 — 日本全国を表示'
          : lang === 'en'
            ? 'Local / Region / Japan — Show Local'
            : '周辺 / 広域 / 日本全国 — 周辺を表示';
  };

  const currentDpr = () => Math.min(window.devicePixelRatio || 1, 3);
  const syncCanvasSize = (force = false): boolean => {
    const dpr = currentDpr();
    if (!force && !sizeDirty && dpr === lastDpr && cssWidth > 0 && cssHeight > 0) return false;
    sizeDirty = false;
    const rect = canvas.getBoundingClientRect();
    const fallbackDim = expanded ? 420 : 160;
    const w = Math.round(rect.width) || fallbackDim;
    const h = Math.round(rect.height) || w;
    if (w === cssWidth && h === cssHeight && dpr === lastDpr) return false;
    cssWidth = w;
    cssHeight = h;
    lastDpr = dpr;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    dirty = true;
    return true;
  };

  const syncPlaceVisibility = (empty: boolean) => {
    if (!placeEl) return;
    placeEl.hidden = empty;
    if (placeEl.style) placeEl.style.display = empty ? 'none' : '';
  };
  syncPlaceVisibility(!primaryEl.textContent?.trim() && !secondaryEl.textContent?.trim());

  const updateLabels = () => {
    if (!pose) return;
    const resolved = resolvePlaceName(pose.x, pose.z, data, lang);
    if (resolved.primary !== lastPrimary) {
      lastPrimary = resolved.primary;
      primaryEl.textContent = resolved.primary;
    }
    if (resolved.secondary !== lastSecondary) {
      lastSecondary = resolved.secondary;
      secondaryEl.textContent = resolved.secondary;
      secondaryEl.hidden = !resolved.secondary;
    }
    syncPlaceVisibility(!resolved.primary && !resolved.secondary);
  };

  // Ignore a regional fallback payload if nationwide data is temporarily unavailable.
  const atlasBounds = () => japanData && japanData.bounds[2] - japanData.bounds[0] > 800_000
    ? japanData.bounds : DEFAULT_JAPAN_BOUNDS;

  const targetViewport = (): MinimapViewport => {
    const regionBounds = kansaiData?.bounds ?? DEFAULT_REGION_BOUNDS;
    const japanBounds = atlasBounds();
    const fallbackDim = expanded ? 420 : 160;
    const w = cssWidth || fallbackDim;
    const h = cssHeight || w;
    if (expanded && atlasFrame) return { ...atlasFrame, width: w, height: h };
    const ux = pose?.x ?? 0;
    const uz = pose?.z ?? 0;
    return computeMinimapViewport(mode, ux, uz, regionBounds, w, h, japanBounds);
  };

  const activeViewport = (): MinimapViewport => {
    if (expanded || !smoothInitialized) return targetViewport();
    const fallbackDim = expanded ? 420 : 160;
    return {
      centerX: smoothX,
      centerZ: smoothZ,
      spanM: smoothSpan,
      width: cssWidth || fallbackDim,
      height: cssHeight || cssWidth || fallbackDim,
    };
  };

  const draw = () => {
    if (!ctx || !visible || destroyed) return;
    const w = cssWidth;
    const h = cssHeight;
    if (w <= 0 || h <= 0) return;

    const dpr = lastDpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const vp: MinimapViewport = {
      centerX: smoothX,
      centerZ: smoothZ,
      spanM: smoothSpan,
      width: w,
      height: h,
    };

    // Before nationwide coverage arrives, blank areas may still be land.
    ctx.fillStyle = japanData ? palette.seaFill : palette.outsideBg;
    ctx.fillRect(0, 0, w, h);
    if (!japanData && hatchPattern) {
      ctx.fillStyle = hatchPattern;
      ctx.fillRect(0, 0, w, h);
    }

    if (data) {
      const geom = getMinimapGeometry(data, vp.spanM);
      const intersects = viewportIntersection(vp);
      const visiblePrefectures = geom.prefectures.filter((pref) => intersects(pref.bbox));
      const isZoomedIn = vp.spanM <= FINE_LOD_MAX_SPAN_M;
      const isJapanOverview = vp.spanM > 600_000;

      // 1. Landmass fill: hand-drawn sketch paper tone for visible prefectures.
      ctx.beginPath();
      for (const pref of visiblePrefectures) {
        traceRings(ctx, pref.rings, vp);
      }
      // Fill over the inner half of the stroke so only the sea-facing rim survives.
      if (japanData) {
        ctx.strokeStyle = palette.waterEdge;
        ctx.lineWidth = isJapanOverview ? 2.1 : 3;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
      ctx.fillStyle = palette.landFill;
      ctx.fill();

      // 1b. Subtle warm hover tint on the hovered prefecture in interactive / Atlas mode.
      if (hoveredPrefCode) {
        let traced = false;
        ctx.beginPath();
        for (const pref of visiblePrefectures) {
          if (pref.code !== hoveredPrefCode) continue;
          traceRings(ctx, pref.rings, vp);
          traced = true;
        }
        if (traced) {
          ctx.fillStyle = palette.prefHoverFill;
          ctx.fill();
        }
      }

      // 2. Municipal / ward boundaries: subtle ink lines, skipped in nationwide overview to stay crisp.
      if (!isJapanOverview && geom.municipalities.length > 0) {
        ctx.beginPath();
        for (const muni of geom.municipalities) {
          if (!intersects(muni.bbox)) continue;
          traceRings(ctx, muni.rings, vp);
        }
        ctx.strokeStyle = isZoomedIn ? palette.muniStrokeZoomed : palette.muniStrokeRegion;
        ctx.lineWidth = isZoomedIn ? 0.6 : 0.5;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.setLineDash?.(isZoomedIn ? [2.5, 2] : []);
        ctx.stroke();
        ctx.setLineDash?.([]);
      }

      // 3. Major lakes & regional rivers: soft pale teal with a slightly darker outer shoreline.
      // Stroke shorelines first and fill on top so lake-to-river junctions stay seamless while islands stay dry.
      if (geom.lakes.length > 0) {
        ctx.beginPath();
        traceRings(ctx, geom.lakes, vp);
        ctx.strokeStyle = palette.waterEdge;
        ctx.lineWidth = isJapanOverview ? 0.7 : isZoomedIn ? 1.5 : 1.1;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      if (!isJapanOverview && geom.rivers.length > 0) {
        ctx.beginPath();
        traceRings(ctx, geom.rivers, vp);
        ctx.strokeStyle = palette.waterEdge;
        ctx.lineWidth = isZoomedIn ? 1.5 : 1.0;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      if (geom.lakes.length > 0) {
        ctx.beginPath();
        traceRings(ctx, geom.lakes, vp);
        ctx.fillStyle = palette.waterFill;
        ctx.fill('evenodd');
      }

      if (!isJapanOverview && geom.rivers.length > 0) {
        ctx.beginPath();
        traceRings(ctx, geom.rivers, vp);
        ctx.fillStyle = palette.waterFill;
        ctx.fill('evenodd');
      }

      // 4. Prefecture outlines in crisp sketch ink on top.
      ctx.beginPath();
      for (const pref of visiblePrefectures) {
        traceRings(ctx, pref.rings, vp);
      }
      ctx.strokeStyle = palette.prefStroke;
      ctx.lineWidth = isJapanOverview ? (expanded ? 1.05 : 0.85) : 1.2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    }

    const markers = activeMarkers(vp);
    if (expanded) {
      if (flightPlan) drawFlightPlanOverlay(ctx, flightPlan, vp, true, palette);
      atlasLabels = drawAtlasSpots(ctx, vp, markers, hoveredMarkerId, lang, categoryFilter, palette, pose, flightPlan, labelHover);
    } else {
      for (const marker of markers) {
        const { px, py } = worldToMinimap(marker.x, marker.z, vp);
        if (px < -10 || px > w + 10 || py < -10 || py > h + 10) continue;
        const hovered = marker.id === hoveredMarkerId;
        if (marker.kind === 'airport') {
          drawAirportMarker(ctx, px, py, (w < 130 ? 2.8 : 3.4) + Number(hovered), hovered, palette);
        } else {
          drawViewpointMarker(ctx, px, py, (w < 130 ? 2.3 : 2.8) + Number(hovered), hovered, palette);
        }
      }
      if (flightPlan) drawFlightPlanOverlay(ctx, flightPlan, vp, false, palette);
    }

    // 5. Minimal north indicator in the top-right corner using the site's body font.
    ctx.fillStyle = palette.northColor;
    ctx.font = `700 ${expanded ? 11 : 9}px ${palette.bodyFont}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText('N', w - (expanded ? 9 : 6), expanded ? 7 : 5);

    // 6. User position: sketch-accent arrowhead with ink outline and subtle soft shadow.
    if (pose) {
      const { px, py } = worldToMinimap(pose.x, pose.z, vp);
      const clampedX = Math.max(7, Math.min(w - 7, px));
      const clampedY = Math.max(7, Math.min(h - 7, py));
      const rad = (pose.headingDeg * Math.PI) / 180;
      const s = w < 130 ? 0.84 : w >= 300 ? 1.15 : 1;

      ctx.save();
      ctx.translate(clampedX, clampedY);
      ctx.rotate(rad);
      ctx.beginPath();
      ctx.moveTo(0, -6.5 * s);
      ctx.lineTo(4.6 * s, 5.2 * s);
      ctx.lineTo(0, 2.5 * s);
      ctx.lineTo(-4.6 * s, 5.2 * s);
      ctx.closePath();
      ctx.shadowColor = palette.arrowShadow;
      ctx.shadowBlur = 3.5;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1.2;
      ctx.fillStyle = palette.arrowFill;
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.strokeStyle = palette.arrowStroke;
      ctx.lineWidth = 1.25;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.restore();
    }
  };

  const stopAnim = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastFrameMs = 0;
  };

  const stepAnim = (now: number) => {
    rafId = 0;
    if (!visible || destroyed || (typeof document !== 'undefined' && document.hidden)) return;
    const sizeChanged = syncCanvasSize();
    const target = targetViewport();
    if (expanded || !smoothInitialized || isReducedMotion()) {
      smoothX = target.centerX;
      smoothZ = target.centerZ;
      smoothSpan = target.spanM;
      smoothInitialized = true;
      lastDrawn = { x: smoothX, z: smoothZ, spanM: smoothSpan, headingDeg: pose?.headingDeg ?? 0 };
      dirty = false;
      lastDrawMs = now;
      draw();
      return;
    }
    const dt = lastFrameMs ? Math.min(0.1, Math.max(0.001, (now - lastFrameMs) / 1000)) : 1 / 60;
    lastFrameMs = now;
    const alpha = 1 - Math.exp(-10 * dt);
    smoothX += (target.centerX - smoothX) * alpha;
    smoothZ += (target.centerZ - smoothZ) * alpha;
    smoothSpan += (target.spanM - smoothSpan) * alpha;

    const posErr = Math.hypot(target.centerX - smoothX, target.centerZ - smoothZ);
    const spanErr = Math.abs(target.spanM - smoothSpan);
    const stillMoving = posErr > 12 || spanErr > 40;
    if (stillMoving) {
      rafId = requestAnimationFrame(stepAnim);
    } else {
      smoothX = target.centerX;
      smoothZ = target.centerZ;
      smoothSpan = target.spanM;
      lastFrameMs = 0;
    }

    const nextView = { x: smoothX, z: smoothZ, spanM: smoothSpan, headingDeg: pose?.headingDeg ?? 0 };
    const intervalMs = minimapFrameIntervalMs(spanErr > 40);
    const pacedOut =
      !dirty &&
      !sizeChanged &&
      Number.isFinite(lastDrawMs) &&
      now > lastDrawMs &&
      now - lastDrawMs < intervalMs;
    if (pacedOut) return;
    if (!dirty && !sizeChanged && !shouldRedrawMinimap(lastDrawn, nextView, Math.min(cssWidth, cssHeight))) {
      return;
    }
    lastDrawn = nextView;
    dirty = false;
    lastDrawMs = now;
    draw();
  };

  const scheduleDraw = (forceDirty = false) => {
    if (forceDirty) dirty = true;
    if (!visible || destroyed || (typeof document !== 'undefined' && document.hidden)) return;
    if (!rafId) rafId = requestAnimationFrame(stepAnim);
  };

  const rebuildMergedData = () => {
    data = mergeMinimapData(kansaiData, japanData);
    updateLabels();
    scheduleDraw(true);
  };

  const FETCH_RETRY_COOLDOWN_MS = 20_000;
  let kansaiRetryAfterMs = 0;
  let japanRetryAfterMs = 0;

  const ensureData = (bypassBackoff = false) => {
    if (fetchStarted || destroyed) return;
    if (!bypassBackoff && Date.now() < kansaiRetryAfterMs) return;
    fetchStarted = true;
    fetchAbort = new AbortController();
    void fetch(dataUrl, { signal: fetchAbort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MinimapRawData>;
      })
      .then((raw) => {
        if (destroyed) return;
        kansaiRetryAfterMs = 0;
        kansaiData = decodeMinimapData(raw);
        rebuildMergedData();
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        fetchStarted = false;
        kansaiRetryAfterMs = Date.now() + FETCH_RETRY_COOLDOWN_MS;
      });
  };

  /** Lazy-fetch nationwide 47-prefecture data only on Japan mode, Atlas expand, or leaving Kansai 5-prefecture polygons. */
  const ensureJapanData = (bypassBackoff = false) => {
    if (japanFetchStarted || destroyed) return;
    if (!bypassBackoff && Date.now() < japanRetryAfterMs) return;
    japanFetchStarted = true;
    japanFetchAbort = new AbortController();
    void fetch(japanDataUrl, { signal: japanFetchAbort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MinimapRawData>;
      })
      .then((raw) => {
        if (destroyed) return;
        japanRetryAfterMs = 0;
        japanData = decodeMinimapData(raw);
        rebuildMergedData();
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        japanFetchStarted = false;
        japanRetryAfterMs = Date.now() + FETCH_RETRY_COOLDOWN_MS;
      });
  };

  const needsJapanDataAt = (x: number, z: number): boolean =>
    !isInsideKansaiBounds(x, z) ||
    (kansaiData !== null && !findRegionAt(x, z, kansaiData.prefectures));

  const maybeEnsureJapanData = (bypassBackoff = false) => {
    if (mode === 'japan' || expanded || (pose && needsJapanDataAt(pose.x, pose.z))) {
      ensureJapanData(bypassBackoff);
    }
  };

  const applyMode = (nextMode: MinimapZoomMode, forceDirty: boolean) => {
    atlasFrame = null;
    if (expanded) clearInteraction();
    mode = nextMode;
    container.dataset.zoom = mode;
    syncAria();
    maybeEnsureJapanData();
    scheduleDraw(forceDirty);
  };

  const cycleMode = (forceDirty: boolean) => {
    applyMode(nextMinimapZoomMode(mode), forceDirty);
  };

  const eventToCanvasPx = (e: { clientX?: number; clientY?: number }): { px: number; py: number } | null => {
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return null;
    if (typeof canvas.getBoundingClientRect !== 'function') return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect || typeof rect.left !== 'number' || typeof rect.top !== 'number') return null;
    return { px: e.clientX - rect.left, py: e.clientY - rect.top };
  };

  // In dense clusters the text is a second, much larger click target for the same pin.
  const labelAt = (px: number, py: number) => atlasLabels.find(
    ({ box: [l, t, r, b] }) => px >= l && px <= r && py >= t && py <= b,
  );

  const resolvePrefCodeAt = (wx: number, wz: number): string | null => {
    if (!data) return null;
    const muniList = data.municipalities.length > 0 ? (data.fine?.municipalities ?? data.municipalities) : [];
    const muni = muniList.length > 0 ? findRegionAt(wx, wz, muniList) : null;
    if (muni) return muni.pref;
    const prefList = data.prefectures.length > 0 ? (data.fine?.prefectures ?? data.prefectures) : [];
    return prefList.length > 0 ? (findRegionAt(wx, wz, prefList)?.code ?? null) : null;
  };

  const runHitTest = (px: number, py: number, hitOpts?: MinimapHitOptions): MinimapHitResult => {
    const vp = activeViewport();
    const label = expanded && hitOpts?.hitRadiusPx === undefined ? labelAt(px, py) : null;
    if (label) return hitTestMinimap(px, py, vp, [label.marker], data, { lang, hitRadiusPx: Infinity, ...hitOpts });
    return hitTestMinimap(px, py, vp, activeMarkers(vp), data, { lang, ...hitOpts });
  };

  type Point = { px: number; py: number };
  const pointers = new Map<number, Point>();
  let lastHoverPointer: { px: number; py: number; touch: boolean } | null = null;
  const initialCursor = canvas.style?.cursor ?? '';
  const initialTouchAction = canvas.style?.touchAction ?? '';
  let dragging = false;
  let suppressClick = false;
  let touch = false;
  let pendingClick: ReturnType<typeof setTimeout> | null = null;

  const cancelPendingClick = () => {
    if (pendingClick !== null) clearTimeout(pendingClick);
    pendingClick = null;
  };

  const syncGestureStyle = () => {
    if (!canvas.style) return;
    canvas.style.touchAction = expanded ? 'none' : initialTouchAction;
    canvas.style.cursor = !expanded ? initialCursor : dragging ? 'grabbing' : hoveredMarkerId ? 'pointer' : 'grab';
  };

  const updateHoverAt = (px: number, py: number, isTouch: boolean, e?: PointerEvent, notifyAlways = true) => {
    labelHover = expanded && !!labelAt(px, py);
    const hit = runHitTest(px, py, { touch: isTouch });
    const nextMarkerId = hit.kind === 'marker' ? hit.marker.id : null;
    // Keep the underlying prefecture smoothly highlighted even if a pin/label passes under the cursor while zooming.
    const nextPrefCode =
      hit.kind === 'location'
        ? (hit.prefecture?.code ?? null)
        : (() => {
            const { x: wx, z: wz } = minimapToWorld(px, py, activeViewport());
            return resolvePrefCodeAt(wx, wz);
          })();
    const changed = nextMarkerId !== hoveredMarkerId || nextPrefCode !== hoveredPrefCode;
    if (changed) {
      hoveredMarkerId = nextMarkerId;
      hoveredPrefCode = nextPrefCode;
      syncGestureStyle();
      scheduleDraw(true);
    }
    if (notifyAlways || changed) opts.onHover?.(hit, e);
  };

  const clearHover = (e?: PointerEvent) => {
    const changed = hoveredMarkerId !== null || hoveredPrefCode !== null;
    lastHoverPointer = null;
    labelHover = false;
    hoveredMarkerId = null;
    hoveredPrefCode = null;
    syncGestureStyle();
    if (changed) scheduleDraw(true);
    if (changed || e) opts.onHover?.(null, e);
  };

  const clearInteraction = () => {
    atlasLabels = [];
    cancelPendingClick();
    for (const id of pointers.keys()) {
      if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    }
    pointers.clear();
    dragging = suppressClick = touch = false;
    clearHover();
  };

  const setAtlasFrame = (
    frame: AtlasFrame,
    frameOpts?: { preserveHoverAt?: { px: number; py: number; touch: boolean } | null },
  ) => {
    if (!expanded || destroyed) return;
    const { centerX, centerZ, spanM } = clampAtlasViewport({ ...activeViewport(), ...frame }, atlasBounds());
    atlasFrame = { centerX, centerZ, spanM };
    atlasLabels = [];
    cancelPendingClick();
    const hoverPt = frameOpts?.preserveHoverAt;
    if (hoverPt && !hoverPt.touch && !dragging) {
      updateHoverAt(hoverPt.px, hoverPt.py, false, undefined, false);
    } else {
      clearHover();
    }
    scheduleDraw(true);
  };

  const zoomBy = (factor: number, anchorPx?: number, anchorPy?: number) => {
    const vp = activeViewport();
    const hoverPt =
      anchorPx !== undefined && anchorPy !== undefined
        ? { px: anchorPx, py: anchorPy, touch: false }
        : lastHoverPointer && !lastHoverPointer.touch
          ? lastHoverPointer
          : null;
    setAtlasFrame(
      zoomAtlasViewportAt(vp, anchorPx ?? vp.width / 2, anchorPy ?? vp.height / 2, factor, atlasBounds()),
      { preserveHoverAt: hoverPt },
    );
  };

  const focusPreset = (id: AtlasRegionPresetId) => {
    if (!expanded || destroyed) return;
    if (id === 'japan') applyMode('japan', true);
    else setAtlasFrame(ATLAS_REGION_PRESETS[id]);
  };

  const onCanvasPointerDown = (e: PointerEvent) => {
    if (!visible || destroyed || !expanded || e.button > 0 || pointers.size >= 2) return;
    const pt = eventToCanvasPx(e);
    if (!pt) return;
    if (!pointers.size) {
      suppressClick = false;
      touch = e.pointerType === 'touch';
    }
    pointers.set(e.pointerId, pt);
    canvas.setPointerCapture?.(e.pointerId);
    if (pointers.size === 2) {
      dragging = suppressClick = true;
      cancelPendingClick();
      clearHover(e);
    }
  };

  const onCanvasPointerMove = (e: PointerEvent) => {
    if (!visible || destroyed) return;
    const pt = eventToCanvasPx(e);
    if (!pt) return;
    if (expanded && pointers.size) {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const dx = pt.px - prev.px;
      const dy = pt.py - prev.py;
      if (!dragging && Math.hypot(dx, dy) <= 5) return;
      dragging = suppressClick = true;
      let vp = activeViewport();
      const bounds = atlasBounds();
      if (pointers.size === 2) {
        // The untouched finger is stationary for this event. Zoom at the old midpoint,
        // then move that midpoint by half the moving finger's displacement.
        const other = [...pointers.values()].find((p) => p !== prev)!;
        const before = Math.max(1, Math.hypot(prev.px - other.px, prev.py - other.py));
        const after = Math.max(1, Math.hypot(pt.px - other.px, pt.py - other.py));
        vp = zoomAtlasViewportAt(vp, (prev.px + other.px) / 2, (prev.py + other.py) / 2, before / after, bounds);
      }
      pointers.set(e.pointerId, pt);
      setAtlasFrame(panAtlasViewportBy(vp, dx / pointers.size, dy / pointers.size, bounds));
      return;
    }
    lastHoverPointer = { px: pt.px, py: pt.py, touch: e.pointerType === 'touch' };
    updateHoverAt(pt.px, pt.py, e.pointerType === 'touch', e, true);
  };

  const onCanvasPointerEnd = (e: PointerEvent) => {
    if (!pointers.delete(e.pointerId)) return;
    if (e.type !== 'pointerup') suppressClick = true;
    if (!pointers.size) dragging = false;
    syncGestureStyle();
  };

  const onCanvasWheel = (e: WheelEvent) => {
    if (!visible || destroyed || !expanded) return;
    e.preventDefault();
    const pt = eventToCanvasPx(e);
    if (!pt) return;
    lastHoverPointer = { px: pt.px, py: pt.py, touch: false };
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cssHeight : 1);
    zoomBy(Math.exp(Math.max(-0.7, Math.min(0.7, delta * 0.0018))), pt.px, pt.py);
  };

  const onCanvasDoubleClick = (e: MouseEvent) => {
    if (!visible || destroyed || !expanded || suppressClick) return;
    cancelPendingClick();
    const pt = eventToCanvasPx(e);
    if (!pt || runHitTest(pt.px, pt.py, { touch }).kind === 'marker') return;
    e.preventDefault();
    zoomBy(0.5, pt.px, pt.py);
  };

  const onToggleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (expanded && (dragging || (suppressClick && e.detail !== 0))) {
      suppressClick = false;
      e.preventDefault?.();
      return;
    }
    suppressClick = false;
    const pt = eventToCanvasPx(e);
    const hit = pt && runHitTest(pt.px, pt.py, { touch: expanded && touch });
    const select = () => {
      if (hit && opts.onSelect && clickMode !== 'cycle' && (clickMode === 'select' || expanded || hit.kind === 'marker')) {
        opts.onSelect(hit, e);
      } else {
        cycleMode(true);
      }
    };
    cancelPendingClick();
    // Only bare-map taps must wait for a possible double-click. Pins fly immediately.
    if (expanded && hit?.kind === 'location' && e.detail !== 0) {
      if (e.detail >= 2) return;
      pendingClick = setTimeout(() => {
        pendingClick = null;
        if (visible && expanded && !destroyed) select();
      }, 330);
    } else {
      select();
    }
  };

  const onCanvasContextRestored = () => {
    if (destroyed) return;
    refreshTheme();
    sizeDirty = true;
    lastDrawn = null;
    if (visible) scheduleDraw(true);
  };

  const stopProp = (e: Event) => e.stopPropagation();
  toggleBtn.addEventListener('click', onToggleClick);
  toggleBtn.addEventListener('pointerdown', stopProp);
  toggleBtn.addEventListener('wheel', stopProp, { passive: true });
  if (typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('pointermove', onCanvasPointerMove);
    canvas.addEventListener('pointerleave', clearHover);
    canvas.addEventListener('pointerdown', onCanvasPointerDown);
    canvas.addEventListener('pointerup', onCanvasPointerEnd);
    canvas.addEventListener('pointercancel', onCanvasPointerEnd);
    canvas.addEventListener('lostpointercapture', onCanvasPointerEnd);
    canvas.addEventListener('wheel', onCanvasWheel, { passive: false });
    canvas.addEventListener('dblclick', onCanvasDoubleClick);
    canvas.addEventListener('contextrestored', onCanvasContextRestored);
  }

  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          sizeDirty = true;
          if (visible && !destroyed) scheduleDraw(true);
        })
      : null;
  resizeObserver?.observe(canvas);

  const themeObserver =
    typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement
      ? new MutationObserver(() => {
          if (destroyed) return;
          refreshTheme();
          if (visible) scheduleDraw(true);
        })
      : null;
  if (themeObserver && typeof document !== 'undefined' && document.documentElement) {
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }

  container.dataset.zoom = mode;
  container.dataset.expanded = expanded ? 'true' : 'false';
  container.classList.toggle('is-expanded', expanded);
  container.setAttribute('aria-hidden', 'true');
  container.inert = true;
  syncGestureStyle();
  syncAria();

  return {
    update(nextPose: MinimapPose) {
      if (destroyed) return;
      if (pose?.x === nextPose.x && pose.z === nextPose.z) {
        if (pose.headingDeg === nextPose.headingDeg && lastDpr === currentDpr()) return;
        const dprChanged = lastDpr !== currentDpr();
        const headingJump = Math.abs((((nextPose.headingDeg - pose.headingDeg) % 360) + 540) % 360 - 180) >= 0.5;
        pose = nextPose;
        if (visible && (dprChanged || headingJump)) scheduleDraw(dprChanged);
        return;
      }
      pose = nextPose;
      if (!isInsideKansaiBounds(nextPose.x, nextPose.z)) {
        ensureJapanData();
      }
      if (visible && !smoothInitialized) {
        const target = targetViewport();
        smoothX = target.centerX;
        smoothZ = target.centerZ;
        smoothSpan = target.spanM;
        smoothInitialized = true;
      }
      updateLabels();
      if (visible) scheduleDraw();
    },

    setVisible(nextVisible: boolean) {
      if (destroyed || nextVisible === visible) return;
      visible = nextVisible;
      container.classList.toggle('is-visible', visible);
      container.setAttribute('aria-hidden', String(!visible));
      container.inert = !visible;
      if (visible) {
        ensureData();
        maybeEnsureJapanData();
        // Snap on the next animation frame once layout settles so revealing never forces a synchronous reflow.
        sizeDirty = true;
        smoothInitialized = false;
        if (pose) updateLabels();
        scheduleDraw(true);
      } else {
        clearInteraction();
        stopAnim();
      }
    },

    setLanguage(nextLang: MinimapLang) {
      if (destroyed || nextLang === lang) return;
      lang = nextLang;
      atlasLabels = [];
      syncAria();
      updateLabels();
      if (visible && expanded) scheduleDraw(true);
    },

    toggleMode() {
      if (destroyed) return;
      cycleMode(false);
    },

    setMode(nextMode: MinimapZoomMode) {
      if (destroyed || (nextMode === mode && !atlasFrame)) return;
      applyMode(nextMode, true);
    },

    getMode() {
      return mode;
    },

    setExpanded(nextExpanded: boolean, expOpts?: { mode?: MinimapZoomMode; preserveFrame?: boolean }) {
      if (destroyed) return;
      const modeChanged = expOpts?.mode !== undefined && expOpts.mode !== mode;
      if (nextExpanded === expanded && !modeChanged) return;
      if (!nextExpanded && expanded) {
        savedAtlasFrame = atlasFrame ? { ...atlasFrame } : null;
      }
      expanded = nextExpanded;
      container.classList.toggle('is-expanded', expanded);
      container.dataset.expanded = expanded ? 'true' : 'false';
      clearInteraction();
      mode = expOpts?.mode ?? (expanded ? 'japan' : mode);
      container.dataset.zoom = mode;
      syncAria();
      if (expanded && expOpts?.preserveFrame && savedAtlasFrame) {
        atlasFrame = clampAtlasViewport({ ...savedAtlasFrame, width: cssWidth || 400, height: cssHeight || 300 }, atlasBounds());
      } else {
        atlasFrame = null;
        if (expanded && categoryFilter === 'fuji') focusPreset('fuji');
      }
      if (expanded) {
        ensureData();
        ensureJapanData();
      }
      sizeDirty = true;
      smoothInitialized = false;
      if (visible) scheduleDraw(true);
    },

    isExpanded() {
      return expanded;
    },

    zoomBy,
    focusPreset,
    resetAtlasView() {
      if (destroyed || !expanded) return;
      categoryFilter = 'all';
      focusPreset('japan');
    },
    focusOnPose() {
      if (pose) setAtlasFrame({ centerX: pose.x, centerZ: pose.z, spanM: LOCAL_SPAN_M });
    },
    setCategoryFilter(category) {
      if (destroyed) return;
      categoryFilter = category;
      clearInteraction();
      if (category === 'fuji') focusPreset('fuji');
      if (expanded) scheduleDraw(true);
    },
    getCategoryFilter: () => categoryFilter,
    getAtlasZoomLevel() {
      const vp = activeViewport();
      return fitBoundsViewport(atlasBounds(), vp.width, vp.height, 1.04).spanM / vp.spanM;
    },

    setFlightPlan(nextPlan: MinimapFlightPlan | null) {
      if (destroyed) return;
      const prev = flightPlan;
      if (!prev && !nextPlan) return;
      flightPlan = nextPlan ? { ...nextPlan } : null;
      if (!visible) return;
      if (!prev || !nextPlan || prev.destCode !== nextPlan.destCode || prev.toX !== nextPlan.toX || prev.toZ !== nextPlan.toZ) {
        scheduleDraw(true);
        return;
      }
      const vp = activeViewport();
      const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
      if (Math.hypot(nextPlan.fromX - prev.fromX, nextPlan.fromZ - prev.fromZ) * scale >= 0.35) {
        scheduleDraw(false);
      }
    },

    setMarkers(nextMarkers: readonly MinimapMarker[]) {
      if (destroyed) return;
      atlasLabels = [];
      customMarkers = nextMarkers;
      if (hoveredMarkerId && !customMarkers.some((m) => m.id === hoveredMarkerId)) {
        hoveredMarkerId = null;
      }
      if (visible) scheduleDraw(true);
    },

    getViewport() {
      return activeViewport();
    },

    getData() {
      return data;
    },

    prefetchData(x?: number, z?: number) {
      if (destroyed) return;
      ensureData(false);
      if (typeof x === 'number' && typeof z === 'number' && needsJapanDataAt(x, z)) {
        ensureJapanData(false);
      }
    },

    hitTest(px: number, py: number, hitOpts?: MinimapHitOptions) {
      return runHitTest(px, py, hitOpts);
    },

    resize() {
      if (destroyed) return;
      sizeDirty = true;
      if (visible) scheduleDraw(true);
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      visible = false;
      expanded = false;
      clearInteraction();
      stopAnim();
      fetchAbort?.abort();
      fetchAbort = null;
      japanFetchAbort?.abort();
      japanFetchAbort = null;
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      toggleBtn.removeEventListener('click', onToggleClick);
      toggleBtn.removeEventListener('pointerdown', stopProp);
      toggleBtn.removeEventListener('wheel', stopProp);
      if (typeof canvas.removeEventListener === 'function') {
        canvas.removeEventListener('pointermove', onCanvasPointerMove);
        canvas.removeEventListener('pointerleave', clearHover);
        canvas.removeEventListener('pointerdown', onCanvasPointerDown);
        canvas.removeEventListener('pointerup', onCanvasPointerEnd);
        canvas.removeEventListener('pointercancel', onCanvasPointerEnd);
        canvas.removeEventListener('lostpointercapture', onCanvasPointerEnd);
        canvas.removeEventListener('wheel', onCanvasWheel);
        canvas.removeEventListener('dblclick', onCanvasDoubleClick);
        canvas.removeEventListener('contextrestored', onCanvasContextRestored);
      }
    },
  };
}
