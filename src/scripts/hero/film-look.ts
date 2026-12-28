export type FilmLookId = 'natural' | 'mono' | 'film' | 'cinema';

export interface FilmLookMeta {
  readonly id: FilmLookId;
  readonly index: number;
  readonly ja: string;
  readonly en: string;
  readonly badge: string;
}

export const FILM_LOOKS: readonly FilmLookMeta[] = Object.freeze([
  { id: 'natural', index: 0, ja: '標準', en: 'Natural', badge: 'STD' },
  { id: 'mono', index: 1, ja: '白黒', en: 'Mono', badge: 'MONO 400' },
  { id: 'film', index: 2, ja: 'フィルム', en: 'Film', badge: 'FILM 35' },
  { id: 'cinema', index: 3, ja: 'シネマ', en: 'Cinema', badge: 'CINEMA' },
]);

export const FILM_LOOK_INDEX: Readonly<Record<FilmLookId, number>> = Object.freeze({
  natural: 0,
  mono: 1,
  film: 2,
  cinema: 3,
});

export const FOCAL_LENGTHS_MM = [24, 35, 50, 85, 135, 200] as const;
export type FocalLengthMm = (typeof FOCAL_LENGTHS_MM)[number];

export const APERTURE_STOPS = [2.8, 5.6, 8, 11, 16] as const;
export type ApertureStop = (typeof APERTURE_STOPS)[number];

export const EV_COMP_MIN = -2;
export const EV_COMP_MAX = 2;
export const EV_COMP_STEP = 0.5;

/** Full-frame 35 mm sensor height (24 mm) vertical FOV optical mapping: vFOV = 2 * atan(24 / (2 * f)). */
const SENSOR_HEIGHT_MM = 24;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export function parseFilmLook(raw: string | null | undefined): FilmLookId {
  if (raw === 'mono' || raw === 'film' || raw === 'cinema') return raw;
  return 'natural';
}

export function getFilmLookMeta(id: FilmLookId): FilmLookMeta {
  return FILM_LOOKS[FILM_LOOK_INDEX[id]] ?? FILM_LOOKS[0];
}

export function parseFocalLengthMm(raw: number | string | null | undefined): FocalLengthMm | null {
  const n = typeof raw === 'number' ? raw : Number(raw);
  for (let i = 0; i < FOCAL_LENGTHS_MM.length; i++) {
    if (FOCAL_LENGTHS_MM[i] === n) return FOCAL_LENGTHS_MM[i];
  }
  return null;
}

export function parseApertureStop(raw: number | string | null | undefined): ApertureStop {
  const n = typeof raw === 'number' ? raw : Number(raw);
  for (let i = 0; i < APERTURE_STOPS.length; i++) {
    if (APERTURE_STOPS[i] === n) return APERTURE_STOPS[i];
  }
  return 8;
}

export function formatApertureStop(fStop: ApertureStop): string {
  return Number.isInteger(fStop) ? `f/${fStop}` : `f/${fStop.toFixed(1)}`;
}

/**
 * Optical starburst (光芒) intensity multiplier linked to lens aperture f-stop.
 * Wide-open f/2.8 suppresses diffraction spikes (0.55x); f/8 matches scene default (1.0x);
 * stopped-down f/11-f/16 accentuates razor-sharp multi-blade sunstars & city light spikes.
 */
export function apertureToStarburstScale(fStop: ApertureStop): number {
  switch (fStop) {
    case 2.8:
      return 0.55;
    case 5.6:
      return 0.82;
    case 8:
      return 1.0;
    case 11:
      return 1.38;
    case 16:
      return 1.85;
    default:
      return 1.0;
  }
}

export function clampEvComp(ev: number): number {
  if (!Number.isFinite(ev)) return 0;
  const snapped = Math.round(ev / EV_COMP_STEP) * EV_COMP_STEP;
  const clamped = Math.max(EV_COMP_MIN, Math.min(EV_COMP_MAX, snapped));
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function evCompToExposureScale(ev: number): number {
  return Math.pow(2, clampEvComp(ev));
}

export function formatEvComp(ev: number): string {
  const c = clampEvComp(ev);
  if (c === 0) return '±0.0 EV';
  return `${c > 0 ? '+' : ''}${c.toFixed(1)} EV`;
}

export function focalLengthToVerticalFovDeg(mm: number): number {
  const safeMm = Number.isFinite(mm) && mm > 0 ? Math.max(14, Math.min(200, mm)) : 35;
  const vfov = 2 * Math.atan(SENSOR_HEIGHT_MM / (2 * safeMm)) * RAD_TO_DEG;
  return Math.max(6, Math.min(75, vfov));
}

export function verticalFovDegToFocalLengthMm(fovDeg: number): number {
  const safeFov = Number.isFinite(fovDeg) ? Math.max(6, Math.min(75, fovDeg)) : 37.85;
  const mm = SENSOR_HEIGHT_MM / (2 * Math.tan((safeFov * DEG_TO_RAD) / 2));
  return Math.round(mm);
}

export function formatJstTimestamp(date: Date): string {
  const jst = new Date(date.getTime() + 9 * 3600_000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mi = String(jst.getUTCMinutes()).padStart(2, '0');
  return `${y}.${m}.${d} ${hh}:${mi} JST`;
}

export function buildCaptureFilename(
  spotId: string | null | undefined,
  focalMm: number,
  look: FilmLookId,
  now: Date = new Date(),
): string {
  const slug = (spotId || 'kyoto')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'kyoto';
  const mm = Math.max(14, Math.min(200, Math.round(Number.isFinite(focalMm) ? focalMm : 35)));
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const lookPart = look === 'natural' ? '' : `-${look}`;
  return `kuas-photo-${slug}-${mm}mm${lookPart}-${y}${m}${d}-${hh}${mi}.png`;
}

export interface GalleryPrintMeta {
  spotLabel: string;
  focalMm: number;
  aperture: ApertureStop;
  evComp: number;
  look: FilmLookId;
  capturedAt?: Date;
}

export interface GalleryPrintLayout {
  outW: number;
  outH: number;
  padX: number;
  padTop: number;
  padBottom: number;
  stacked: boolean;
  titleSize: number;
  subSize: number;
  leftMaxW: number;
  rightMaxW: number;
}

/**
 * Pure geometry solver for the museum-mat EXIF gallery print border.
 * Guarantees non-overlapping columns on landscape (`leftMaxW + rightMaxW <= 0.90 * imgW`)
 * and switches to a clean 2-row stacked footer on portrait captures (`imgH > imgW`).
 */
export function computeGalleryPrintLayout(imgW: number, imgH: number): GalleryPrintLayout {
  const safeW = Math.max(64, Math.round(imgW));
  const safeH = Math.max(64, Math.round(imgH));
  const stacked = safeH > safeW;
  const padX = Math.max(22, Math.round(safeW * 0.042));
  const padTop = padX;
  const padBottom = stacked
    ? Math.max(96, Math.round(Math.min(safeH * 0.125, safeW * 0.20)))
    : Math.max(74, Math.round(Math.max(safeH * 0.115, safeW * 0.072)));
  const titleSize = stacked
    ? Math.max(13, Math.min(Math.round(padBottom * 0.19), Math.round(safeW * 0.036)))
    : Math.max(13, Math.min(Math.round(padBottom * 0.24), Math.round(safeW * 0.022)));
  const subSize = Math.max(10, Math.round(titleSize * 0.62));
  return {
    outW: safeW + padX * 2,
    outH: safeH + padTop + padBottom,
    padX,
    padTop,
    padBottom,
    stacked,
    titleSize,
    subSize,
    leftMaxW: stacked ? safeW : Math.round(safeW * 0.45),
    rightMaxW: stacked ? safeW : Math.round(safeW * 0.45),
  };
}

/**
 * Wrap a captured PNG photograph inside a crisp museum-white EXIF gallery print border
 * (spot name, focal length, aperture, EV compensation, film look badge, JST time & club mark).
 */
export async function composeGalleryPrintBlob(rawBlob: Blob, meta: GalleryPrintMeta): Promise<Blob> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return rawBlob;
  }
  let bmp: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    bmp = await createImageBitmap(rawBlob);
    const imgW = bmp.width;
    const imgH = bmp.height;
    if (imgW < 64 || imgH < 64) return rawBlob;

    const layout = computeGalleryPrintLayout(imgW, imgH);
    const { outW, outH, padX, padTop, padBottom, stacked, titleSize, subSize, leftMaxW, rightMaxW } = layout;

    canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return rawBlob;

    // Warm archival museum-mat background
    ctx.fillStyle = '#f6f5f0';
    ctx.fillRect(0, 0, outW, outH);

    // Draw photograph with clean 1px archival hairline bevel
    ctx.drawImage(bmp, padX, padTop, imgW, imgH);
    ctx.strokeStyle = 'rgba(17, 24, 39, 0.16)';
    ctx.lineWidth = Math.max(1, Math.round(outW / 1400));
    ctx.strokeRect(padX + 0.5, padTop + 0.5, imgW - 1, imgH - 1);

    const footerTop = padTop + imgH;
    const cleanSpot = (meta.spotLabel || 'Kyoto').trim().slice(0, 48);
    const lookBadge = getFilmLookMeta(meta.look).badge;
    const exifLine = `${Math.round(meta.focalMm)}mm · ${formatApertureStop(meta.aperture)} · ${formatEvComp(meta.evComp)} · ${lookBadge}`;
    const timeLine = formatJstTimestamp(meta.capturedAt ?? new Date());

    ctx.textBaseline = 'middle';
    if (stacked) {
      // Portrait 2-row stacked footer: prevents horizontal squishing & column collision on mobile
      const row1Y = footerTop + padBottom * 0.30;
      const row2Y = footerTop + padBottom * 0.62;
      const row3Y = footerTop + padBottom * 0.84;

      ctx.textAlign = 'left';
      ctx.fillStyle = '#181a1f';
      ctx.font = `600 ${titleSize}px "Noto Sans JP", "Hiragino Sans", system-ui, -apple-system, sans-serif`;
      ctx.fillText(cleanSpot, padX, row1Y, imgW);

      ctx.fillStyle = '#1f2937';
      ctx.font = `600 ${Math.round(titleSize * 0.80)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(exifLine, padX, row2Y, imgW);

      ctx.fillStyle = '#64748b';
      ctx.font = `500 ${subSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(`KUAS PHOTOGRAPHY CLUB  ·  ${timeLine}`, padX, row3Y, imgW);
    } else {
      const footerMid = footerTop + padBottom * 0.5;
      const gap = Math.max(4, Math.round(padBottom * 0.09));

      // Left block: spot title + KUAS PHOTOGRAPHY CLUB mark (strict <= 45% width)
      ctx.textAlign = 'left';
      ctx.fillStyle = '#181a1f';
      ctx.font = `600 ${titleSize}px "Noto Sans JP", "Hiragino Sans", system-ui, -apple-system, sans-serif`;
      ctx.fillText(cleanSpot, padX, footerMid - gap * 0.9, leftMaxW);

      ctx.fillStyle = '#64748b';
      ctx.font = `600 ${subSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText('KUAS PHOTOGRAPHY CLUB', padX, footerMid + titleSize * 0.62, leftMaxW);

      // Right block: lens / aperture / EV / film look + JST time (strict <= 45% width -> >=10% center gutter)
      ctx.textAlign = 'right';
      ctx.fillStyle = '#1f2937';
      ctx.font = `600 ${Math.round(titleSize * 0.84)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(exifLine, padX + imgW, footerMid - gap * 0.85, rightMaxW);

      ctx.fillStyle = '#64748b';
      ctx.font = `500 ${subSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(timeLine, padX + imgW, footerMid + titleSize * 0.62, rightMaxW);
    }

    const outBlob = await new Promise<Blob | null>((resolve) => canvas!.toBlob(resolve, 'image/png'));
    return outBlob ?? rawBlob;
  } catch {
    return rawBlob;
  } finally {
    bmp?.close();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
