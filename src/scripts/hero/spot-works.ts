import { ALL_PIN_PLACES } from '../../data/pin-spots.ts';
import { SPOTS } from '../../data/spots.ts';
import { MAP_PLACES } from '../../data/kansai-outings.ts';
import { toLocal } from './geo.ts';
import { EXTRA_LANDMARKS } from './views.ts';
import { decodeViewHash, encodeViewHash, isViewShareHash } from './view-share.ts';

export interface SpotWorkTripInput {
  readonly spot: string;
  readonly title: string;
  readonly href: string;
  readonly src?: string;
  readonly alt?: string;
  readonly credit?: string;
  readonly sample?: boolean;
  readonly photoCount?: number;
  readonly photos?: readonly { readonly src: string; readonly alt: string; readonly credit: string }[];
}

export interface NearbySpotWorksMatch {
  readonly spotId: string;
  readonly ja: string;
  readonly en: string;
  readonly distM: number;
  readonly totalPhotos: number;
  readonly primaryHref: string;
  readonly trips: readonly SpotWorkTripInput[];
}

interface VerifiedSpotPlace {
  readonly id: string;
  readonly ja: string;
  readonly en: string;
  readonly x: number;
  readonly z: number;
}

const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/;
const SENTINEL_ORIGIN = 'https://kuas.invalid';

/** World-space lookup for every verified pin spot defined in `ALL_PIN_PLACES`. */
const VERIFIED_SPOT_PLACES: ReadonlyMap<string, VerifiedSpotPlace> = (() => {
  const coords = new Map<string, { x: number; z: number }>();
  for (const source of [...SPOTS, ...MAP_PLACES, ...EXTRA_LANDMARKS]) {
    if (!coords.has(source.id)) {
      coords.set(source.id, toLocal(source.lat, source.lon));
    }
  }
  const map = new Map<string, VerifiedSpotPlace>();
  for (const place of ALL_PIN_PLACES) {
    const pos = coords.get(place.id);
    if (!pos) continue;
    map.set(place.id, {
      id: place.id,
      ja: place.ja,
      en: place.en,
      x: pos.x,
      z: pos.z,
    });
  }
  return map;
})();

function parseSafeTripsUrl(href: string): URL | null {
  if (typeof href !== 'string' || !href.startsWith('/trips') || href.startsWith('//')) return null;
  if (CONTROL_OR_BACKSLASH_RE.test(href)) return null;
  try {
    const url = new URL(href, SENTINEL_ORIGIN);
    if (url.origin !== SENTINEL_ORIGIN) return null;
    if (url.pathname !== '/trips' && !url.pathname.startsWith('/trips/')) return null;
    return url;
  } catch {
    return null;
  }
}

function verifiedPhotoCount(trip: SpotWorkTripInput): number {
  const raw = trip.photoCount ?? trip.photos?.length ?? 0;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function isVerifiedPublishedTrip(trip: SpotWorkTripInput | null | undefined): trip is SpotWorkTripInput {
  if (!trip || trip.sample) return false;
  if (typeof trip.spot !== 'string' || !VERIFIED_SPOT_PLACES.has(trip.spot)) return false;
  if (typeof trip.href !== 'string' || !parseSafeTripsUrl(trip.href)) return false;
  return verifiedPhotoCount(trip) > 0;
}

/**
 * Find the nearest verified pin spot that has real published club works within `maxRadiusM`.
 * Strictly excludes `sample: true` entries, empty-photo entries, unmapped spots, and non-finite coordinates.
 */
export function findNearestVerifiedSpotWorks(
  wx: number,
  wz: number,
  trips: readonly SpotWorkTripInput[],
  maxRadiusM = 650,
): NearbySpotWorksMatch | null {
  if (!Number.isFinite(wx) || !Number.isFinite(wz) || !Number.isFinite(maxRadiusM) || maxRadiusM < 0) {
    return null;
  }
  if (!Array.isArray(trips) || trips.length === 0) return null;

  const grouped = new Map<string, { trips: SpotWorkTripInput[]; totalPhotos: number }>();
  for (const trip of trips) {
    if (!isVerifiedPublishedTrip(trip)) continue;
    const count = verifiedPhotoCount(trip);
    let bucket = grouped.get(trip.spot);
    if (!bucket) {
      bucket = { trips: [], totalPhotos: 0 };
      grouped.set(trip.spot, bucket);
    }
    bucket.trips.push(trip);
    bucket.totalPhotos += count;
  }

  let best: NearbySpotWorksMatch | null = null;
  for (const [spotId, bucket] of grouped) {
    const place = VERIFIED_SPOT_PLACES.get(spotId);
    if (!place) continue;
    const rawDist = Math.hypot(wx - place.x, wz - place.z);
    const distM = rawDist === 0 ? 0 : rawDist;
    if (distM > maxRadiusM) continue;
    if (
      best &&
      (distM > best.distM + 1e-6 || (Math.abs(distM - best.distM) <= 1e-6 && bucket.totalPhotos <= best.totalPhotos))
    ) {
      continue;
    }
    const primaryHref =
      bucket.trips.length === 1
        ? bucket.trips[0].href
        : `/trips/spots/${encodeURIComponent(place.id)}/`;
    best = {
      spotId: place.id,
      ja: place.ja,
      en: place.en,
      distM,
      totalPhotos: bucket.totalPhotos,
      primaryHref,
      trips: bucket.trips,
    };
  }

  return best;
}

/**
 * Append a validated `?from=<encodedHash>` (and optional `lang=en`) to a same-origin `/trips/...` link
 * so returning from the club works page restores the visitor's 3D view state.
 */
export function buildSpotWorksHref(
  baseHref: string,
  returnViewHash: string | null | undefined,
  lang: 'ja' | 'en' = 'ja',
): string {
  const parsed = parseSafeTripsUrl(baseHref);
  if (!parsed) return baseHref;
  if (typeof returnViewHash !== 'string' || !isViewShareHash(returnViewHash)) return baseHref;
  const decoded = decodeViewHash(returnViewHash);
  if (!decoded) return baseHref;
  const safeHash = encodeViewHash(decoded);
  if (!isViewShareHash(safeHash)) return baseHref;

  parsed.searchParams.set('from', safeHash);
  if (lang === 'en') {
    parsed.searchParams.set('lang', 'en');
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function resolveReturnBasePath(langParam: string | null, defaultHref: string): '/' | '/en/' {
  if (langParam === 'en') return '/en/';
  if (langParam === 'ja') return '/';
  return defaultHref === '/en/' || defaultHref === '/en' ? '/en/' : '/';
}

/**
 * Resolve a safe hero return href (`/#v=...` or `/en/#v=...`) from `location.search`.
 * Validates and re-encodes `?from=` via `decodeViewHash` + `encodeViewHash`, falling back to `defaultHref`
 * whenever the parameter is missing, invalid, or unsafe.
 */
export function resolveHeroReturnHref(search: string, defaultHref = '/'): string {
  if (typeof search !== 'string' || !search) return defaultHref;
  const params = new URLSearchParams(search);
  const rawFrom = params.get('from');
  if (!rawFrom || !isViewShareHash(rawFrom)) return defaultHref;
  const decoded = decodeViewHash(rawFrom);
  if (!decoded) return defaultHref;
  const safeHash = encodeViewHash(decoded);
  if (!isViewShareHash(safeHash)) return defaultHref;
  const basePath = resolveReturnBasePath(params.get('lang'), defaultHref);
  return `${basePath}${safeHash}`;
}
