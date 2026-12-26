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

export const FOCAL_LENGTHS_MM = [24, 35, 50, 85] as const;
export type FocalLengthMm = (typeof FOCAL_LENGTHS_MM)[number];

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

export function focalLengthToVerticalFovDeg(mm: number): number {
  const safeMm = Number.isFinite(mm) && mm > 0 ? Math.max(14, Math.min(200, mm)) : 35;
  const vfov = 2 * Math.atan(SENSOR_HEIGHT_MM / (2 * safeMm)) * RAD_TO_DEG;
  return Math.max(10, Math.min(75, vfov));
}

export function verticalFovDegToFocalLengthMm(fovDeg: number): number {
  const safeFov = Number.isFinite(fovDeg) ? Math.max(10, Math.min(75, fovDeg)) : 37.85;
  const mm = SENSOR_HEIGHT_MM / (2 * Math.tan((safeFov * DEG_TO_RAD) / 2));
  return Math.round(mm);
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
