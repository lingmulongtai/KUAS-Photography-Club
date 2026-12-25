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
import { toLocal } from './geo.ts';
import { AIRPORTS_CATALOG, type AirportId } from './airports-data.ts';
import { NATIONWIDE_VIEW_MARKERS, type HeroView } from './views.ts';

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

export interface MinimapMarker {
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
  /** Custom marker list (defaults to `DEFAULT_MINIMAP_MARKERS`). */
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
  setExpanded(expanded: boolean, opts?: { mode?: MinimapZoomMode }): void;
  isExpanded(): boolean;
  setFlightPlan(plan: MinimapFlightPlan | null): void;
  setMarkers(markers: readonly MinimapMarker[]): void;
  getViewport(): MinimapViewport;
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

/** All 21 curated nationwide viewpoints as minimap markers. */
export const MINIMAP_VIEWPOINT_MARKERS: readonly MinimapMarker[] = NATIONWIDE_VIEW_MARKERS.map((m) => ({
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

const AIRPORT_VIEW_KEY_SET = new Set<HeroView>(Object.values(AIRPORT_VIEW_KEY));

/**
 * Default non-overlapping interactive Atlas markers:
 * 13 scenic nationwide viewpoints (warm amber dots) + 11 major airports (cyan/teal diamonds,
 * including the 8 nationwide airports with their `viewKey` intact) = 24 unique locations.
 */
export const DEFAULT_MINIMAP_MARKERS: readonly MinimapMarker[] = [
  ...MINIMAP_VIEWPOINT_MARKERS.filter((m) => !m.viewKey || !AIRPORT_VIEW_KEY_SET.has(m.viewKey)),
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
  ctx.fillStyle = palette.viewpointFill;
  ctx.fill();
  ctx.strokeStyle = palette.viewpointStroke;
  ctx.lineWidth = hovered ? 1.3 : 0.95;
  ctx.stroke();

  if (radius >= 3.4) {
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
  let mode: MinimapZoomMode = opts.initialMode ?? 'local';
  let expanded = Boolean(opts.expanded);
  let markers: readonly MinimapMarker[] = opts.markers ?? DEFAULT_MINIMAP_MARKERS;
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
    toggleBtn.setAttribute('aria-pressed', String(mode !== 'local'));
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

  const targetViewport = (): MinimapViewport => {
    const regionBounds = kansaiData?.bounds ?? DEFAULT_REGION_BOUNDS;
    const japanBounds = japanData?.bounds ?? DEFAULT_JAPAN_BOUNDS;
    const fallbackDim = expanded ? 420 : 160;
    const w = cssWidth || fallbackDim;
    const h = cssHeight || w;
    const ux = pose?.x ?? 0;
    const uz = pose?.z ?? 0;
    return computeMinimapViewport(mode, ux, uz, regionBounds, w, h, japanBounds);
  };

  const activeViewport = (): MinimapViewport => {
    if (!smoothInitialized) return targetViewport();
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
        const hoveredPref = visiblePrefectures.find((p) => p.code === hoveredPrefCode);
        if (hoveredPref) {
          ctx.beginPath();
          traceRings(ctx, hoveredPref.rings, vp);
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

    // 4b. Interactive markers: nationwide viewpoints (warm amber) & major airports (cyan/teal diamonds).
    if (markers.length > 0) {
      const vpRadius = expanded ? 4.2 : w < 130 ? 2.3 : 2.8;
      const apRadius = expanded ? 5.0 : w < 130 ? 2.8 : 3.4;
      const margin = 10;
      const placedLabels: [number, number, number, number][] = [];
      const showAtlasIata = expanded && w >= 240;

      // Viewpoint dots first, airports second, hovered marker last on top.
      let hoveredEntry: { marker: MinimapMarker; mx: number; my: number } | null = null;
      const visibleAirports: { marker: MinimapMarker; mx: number; my: number }[] = [];

      for (let i = 0; i < markers.length; i++) {
        const marker = markers[i];
        const { px: mx, py: my } = worldToMinimap(marker.x, marker.z, vp);
        if (mx < -margin || mx > w + margin || my < -margin || my > h + margin) continue;
        if (marker.id === hoveredMarkerId) {
          hoveredEntry = { marker, mx, my };
          continue;
        }
        if (marker.kind === 'airport') {
          visibleAirports.push({ marker, mx, my });
        } else {
          drawViewpointMarker(ctx, mx, my, vpRadius, false, palette);
        }
      }

      for (let i = 0; i < visibleAirports.length; i++) {
        const { marker, mx, my } = visibleAirports[i];
        drawAirportMarker(ctx, mx, my, apRadius, false, palette);
        if (showAtlasIata && marker.iata) {
          const code = marker.iata;
          const bw = code.length * 6.2 + 4;
          const bh = 11;
          const lx = mx + apRadius + 3;
          const ly = my;
          const box: [number, number, number, number] = [lx, ly - bh * 0.5, lx + bw, ly + bh * 0.5];
          const collides =
            box[2] > w - 16 ||
            box[1] < 8 ||
            box[3] > h - 8 ||
            placedLabels.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
          if (!collides) {
            placedLabels.push(box);
            ctx.save();
            ctx.font = `700 8.5px ${palette.bodyFont}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.strokeStyle = palette.labelHalo;
            ctx.lineWidth = 2.6;
            ctx.lineJoin = 'round';
            ctx.strokeText?.(code, lx, ly);
            ctx.fillStyle = palette.labelInk;
            ctx.fillText(code, lx, ly);
            ctx.restore();
          }
        }
      }

      if (hoveredEntry) {
        const { marker, mx, my } = hoveredEntry;
        if (marker.kind === 'airport') {
          drawAirportMarker(ctx, mx, my, apRadius + 1.1, true, palette);
        } else {
          drawViewpointMarker(ctx, mx, my, vpRadius + 1.0, true, palette);
        }
      }
    }

    // 4c. Optional active Airliner flight-plan route arc & destination target ring.
    if (flightPlan) {
      drawFlightPlanOverlay(ctx, flightPlan, vp, expanded, palette);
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
    if (!smoothInitialized || isReducedMotion()) {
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

  const ensureData = () => {
    if (fetchStarted || destroyed) return;
    fetchStarted = true;
    fetchAbort = new AbortController();
    void fetch(dataUrl, { signal: fetchAbort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MinimapRawData>;
      })
      .then((raw) => {
        if (destroyed) return;
        kansaiData = decodeMinimapData(raw);
        rebuildMergedData();
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        fetchStarted = false;
      });
  };

  /** Lazy-fetch nationwide 47-prefecture data only on Japan mode, Atlas expand, or leaving Kansai. */
  const ensureJapanData = () => {
    if (japanFetchStarted || destroyed) return;
    japanFetchStarted = true;
    japanFetchAbort = new AbortController();
    void fetch(japanDataUrl, { signal: japanFetchAbort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MinimapRawData>;
      })
      .then((raw) => {
        if (destroyed) return;
        japanData = decodeMinimapData(raw);
        rebuildMergedData();
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        japanFetchStarted = false;
      });
  };

  const maybeEnsureJapanData = () => {
    if (mode === 'japan' || expanded || (pose && !isInsideKansaiBounds(pose.x, pose.z))) {
      ensureJapanData();
    }
  };

  const applyMode = (nextMode: MinimapZoomMode, forceDirty: boolean) => {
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

  const runHitTest = (px: number, py: number, hitOpts?: MinimapHitOptions): MinimapHitResult =>
    hitTestMinimap(px, py, activeViewport(), markers, data, { lang, ...hitOpts });

  const onCanvasPointerMove = (e: PointerEvent) => {
    if (!visible || destroyed) return;
    const pt = eventToCanvasPx(e);
    if (!pt) return;
    const hit = runHitTest(pt.px, pt.py, { touch: e.pointerType === 'touch' });
    const nextMarkerId = hit.kind === 'marker' ? hit.marker.id : null;
    const nextPrefCode = hit.kind === 'location' ? (hit.prefecture?.code ?? null) : null;
    if (nextMarkerId !== hoveredMarkerId || nextPrefCode !== hoveredPrefCode) {
      hoveredMarkerId = nextMarkerId;
      hoveredPrefCode = nextPrefCode;
      scheduleDraw(true);
    }
    opts.onHover?.(hit, e);
  };

  const onCanvasPointerLeave = (e: PointerEvent) => {
    if (hoveredMarkerId !== null || hoveredPrefCode !== null) {
      hoveredMarkerId = null;
      hoveredPrefCode = null;
      scheduleDraw(true);
    }
    opts.onHover?.(null, e);
  };

  const onToggleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (opts.onSelect && clickMode !== 'cycle') {
      const pt = eventToCanvasPx(e);
      if (pt) {
        const hit = runHitTest(pt.px, pt.py);
        if (clickMode === 'select' || expanded || hit.kind === 'marker') {
          opts.onSelect(hit, e);
          return;
        }
      }
    }
    cycleMode(true);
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
    canvas.addEventListener('pointerleave', onCanvasPointerLeave);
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
        stopAnim();
      }
    },

    setLanguage(nextLang: MinimapLang) {
      if (destroyed || nextLang === lang) return;
      lang = nextLang;
      syncAria();
      updateLabels();
      if (visible && expanded) scheduleDraw(true);
    },

    toggleMode() {
      if (destroyed) return;
      cycleMode(false);
    },

    setMode(nextMode: MinimapZoomMode) {
      if (destroyed || nextMode === mode) return;
      applyMode(nextMode, true);
    },

    getMode() {
      return mode;
    },

    setExpanded(nextExpanded: boolean, expOpts?: { mode?: MinimapZoomMode }) {
      if (destroyed) return;
      const modeChanged = expOpts?.mode !== undefined && expOpts.mode !== mode;
      if (nextExpanded === expanded && !modeChanged) return;
      expanded = nextExpanded;
      container.classList.toggle('is-expanded', expanded);
      container.dataset.expanded = expanded ? 'true' : 'false';
      if (expOpts?.mode !== undefined) {
        mode = expOpts.mode;
        container.dataset.zoom = mode;
        syncAria();
      }
      if (!expanded) {
        hoveredMarkerId = null;
        hoveredPrefCode = null;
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
      markers = nextMarkers;
      if (hoveredMarkerId && !markers.some((m) => m.id === hoveredMarkerId)) {
        hoveredMarkerId = null;
      }
      if (visible) scheduleDraw(true);
    },

    getViewport() {
      return activeViewport();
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
        canvas.removeEventListener('pointerleave', onCanvasPointerLeave);
        canvas.removeEventListener('contextrestored', onCanvasContextRestored);
      }
    },
  };
}
