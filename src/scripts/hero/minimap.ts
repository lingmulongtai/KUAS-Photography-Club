import {
  decodeMinimapData,
  mergeMinimapData,
  resolvePlaceName,
  type MinimapData,
  type MinimapLang,
  type MinimapLodGeometry,
  type MinimapRawData,
} from './place-name.ts';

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

export interface MountMinimapOptions {
  lang?: MinimapLang;
  dataUrl?: string;
  japanDataUrl?: string;
  reducedMotion?: () => boolean;
}

export interface MinimapController {
  update(pose: MinimapPose): void;
  setVisible(visible: boolean): void;
  setLanguage(lang: MinimapLang): void;
  toggleMode(): void;
  getMode(): MinimapZoomMode;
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
  waterFill: string;
  waterEdge: string;
  prefStroke: string;
  muniStrokeZoomed: string;
  muniStrokeRegion: string;
  northColor: string;
  bodyFont: string;
  arrowFill: string;
  arrowStroke: string;
  arrowShadow: string;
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

  return {
    outsideBg: toRgbCss(outsideRgb),
    hatchStroke: toRgba(inkRgb, isDark ? 0.085 : 0.08),
    landFill: landRaw,
    waterFill: toRgbCss(waterFillRgb),
    waterEdge: toRgba(waterEdgeRgb, isDark ? 0.56 : 0.62),
    prefStroke: strokeRaw,
    muniStrokeZoomed: toRgba(inkRgb, 0.25),
    muniStrokeRegion: toRgba(inkRgb, 0.16),
    northColor: toRgba(mutedRgb, 0.85),
    bodyFont,
    arrowFill: accentRaw,
    arrowStroke: inkRaw,
    arrowShadow: isDark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(18, 42, 48, 0.28)',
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

/**
 * Mount the minimal explore-mode minimap & current place label inside `container`.
 * Expects optional `[data-minimap-primary]`, `[data-minimap-secondary]`, `[data-minimap-toggle]`
 * and `canvas` descendants, or creates them if absent.
 */
export function mountMinimap(container: HTMLElement, opts: MountMinimapOptions = {}): MinimapController {
  let lang: MinimapLang = opts.lang ?? 'ja';
  const dataUrl = opts.dataUrl ?? '/kansai/minimap.json';
  const japanDataUrl = opts.japanDataUrl ?? '/japan/minimap-japan.json';
  const isReducedMotion = opts.reducedMotion ?? (() => false);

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
  let mode: MinimapZoomMode = 'local';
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
    const w = Math.round(rect.width) || 160;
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
    const w = cssWidth || 160;
    const h = cssHeight || w;
    const ux = pose?.x ?? 0;
    const uz = pose?.z ?? 0;
    return computeMinimapViewport(mode, ux, uz, regionBounds, w, h, japanBounds);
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

    // 0. Outside-region backdrop: slightly darker paper with faint diagonal hatch.
    ctx.fillStyle = palette.outsideBg;
    ctx.fillRect(0, 0, w, h);
    if (hatchPattern) {
      ctx.fillStyle = hatchPattern;
      ctx.fillRect(0, 0, w, h);
    }

    if (data) {
      const geom = getMinimapGeometry(data, vp.spanM);
      const intersects = viewportIntersection(vp);
      const visiblePrefectures = geom.prefectures.filter(pref => intersects(pref.bbox));
      const isZoomedIn = vp.spanM <= FINE_LOD_MAX_SPAN_M;
      const isJapanOverview = vp.spanM > 600_000;

      // 1. Landmass fill: hand-drawn sketch paper tone for visible prefectures.
      ctx.beginPath();
      for (const pref of visiblePrefectures) {
        traceRings(ctx, pref.rings, vp);
      }
      ctx.fillStyle = palette.landFill;
      ctx.fill();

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
      ctx.lineWidth = isJapanOverview ? 0.85 : 1.2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    }

    // 5. Minimal north indicator in the top-right corner using the site's body font.
    ctx.fillStyle = palette.northColor;
    ctx.font = `700 9px ${palette.bodyFont}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText('N', w - 6, 5);

    // 6. User position: sketch-accent arrowhead with ink outline and subtle soft shadow.
    if (pose) {
      const { px, py } = worldToMinimap(pose.x, pose.z, vp);
      const clampedX = Math.max(7, Math.min(w - 7, px));
      const clampedY = Math.max(7, Math.min(h - 7, py));
      const rad = (pose.headingDeg * Math.PI) / 180;
      const s = w < 130 ? 0.84 : 1;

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

  /** Lazy-fetch nationwide 47-prefecture data only when viewing Japan mode or travelling outside Kansai. */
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
    if (mode === 'japan' || (pose && !isInsideKansaiBounds(pose.x, pose.z))) {
      ensureJapanData();
    }
  };

  const cycleMode = (forceDirty: boolean) => {
    mode = nextMinimapZoomMode(mode);
    container.dataset.zoom = mode;
    syncAria();
    maybeEnsureJapanData();
    scheduleDraw(forceDirty);
  };

  const onToggleClick = (e: MouseEvent) => {
    e.stopPropagation();
    cycleMode(true);
  };

  const stopProp = (e: Event) => e.stopPropagation();
  toggleBtn.addEventListener('click', onToggleClick);
  toggleBtn.addEventListener('pointerdown', stopProp);
  toggleBtn.addEventListener('wheel', stopProp, { passive: true });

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
    },

    toggleMode() {
      if (destroyed) return;
      cycleMode(false);
    },

    getMode() {
      return mode;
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
    },
  };
}
