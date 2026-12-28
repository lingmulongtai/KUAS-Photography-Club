import { toLocal } from './geo.ts';

/**
 * Nationwide Japan free place / address / station / coordinate / Google Maps URL search.
 *
 * - Instant zero-network parsing for raw coordinates (`35.6812, 139.7671`), full-width
 *   separators, and Google Maps URLs (`@lat,lon,16z`, `?q=lat,lon`, `!3dlat!4dlon`).
 * - Official free CORS-enabled GSI `AddressSearch` API
 *   (`https://msearch.gsi.go.jp/address-search/AddressSearch?q=...`) with strict Japan bounds
 *   filtering, proximity deduplication, in-memory LRU cache, and graceful offline fallback.
 */

export const GSI_ADDRESS_SEARCH_URL = 'https://msearch.gsi.go.jp/address-search/AddressSearch';

/** Bounding box covering Yonaguni / Okinawa through Hokkaido / northern islands. */
export const JAPAN_SEARCH_BOUNDS = {
  minLat: 24.0,
  maxLat: 46.0,
  minLon: 122.0,
  maxLon: 154.0,
} as const;

export type PlaceSearchSource = 'coord' | 'gsi';

export interface PlaceSearchResult {
  readonly label: string;
  readonly detail: string;
  readonly lat: number;
  readonly lon: number;
  readonly wx: number;
  readonly wz: number;
  readonly source: PlaceSearchSource;
}

export function isInJapanSearchBounds(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= JAPAN_SEARCH_BOUNDS.minLat &&
    lat <= JAPAN_SEARCH_BOUNDS.maxLat &&
    lon >= JAPAN_SEARCH_BOUNDS.minLon &&
    lon <= JAPAN_SEARCH_BOUNDS.maxLon
  );
}

function formatCoordLabel(lat: number, lon: number): string {
  return `${lat.toFixed(4)}°N, ${lon.toFixed(4)}°E`;
}

/**
 * Parse raw lat/lon coordinates or Google Maps URLs into a verified Japan local coordinate.
 * Returns `null` if the string does not contain coordinates or falls outside Japan.
 */
export function parseCoordinateQuery(raw: string): PlaceSearchResult | null {
  const s = raw.trim();
  if (!s) return null;

  let lat = NaN;
  let lon = NaN;

  // 1. Google Maps `!3d<lat>!4d<lon>` pin payload (highest accuracy when present in place URLs)
  const bang = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(s);
  if (bang) {
    lat = Number(bang[1]);
    lon = Number(bang[2]);
  }

  // 2. Google Maps `@<lat>,<lon>,<zoom>` viewport URL
  if (!Number.isFinite(lat)) {
    const at = /@(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(s);
    if (at) {
      lat = Number(at[1]);
      lon = Number(at[2]);
    }
  }

  // 3. Query param `?q=<lat>,<lon>` or `&ll=<lat>,<lon>`
  if (!Number.isFinite(lat)) {
    const qp = /[?&](?:q|ll|center)=(-?\d+(?:\.\d+)?)(?:%2C|,|\s)+(-?\d+(?:\.\d+)?)/i.exec(s);
    if (qp) {
      lat = Number(qp[1]);
      lon = Number(qp[2]);
    }
  }

  // 4. Plain `lat, lon` / `lat lon` / `N35.6812 E139.7671` / `35.6812N 139.7671E` (also accepts full-width comma/space)
  if (!Number.isFinite(lat)) {
    const normalized = s.replace(/[、，]/g, ',').replace(/\u3000/g, ' ');
    const plain = /^(?:N\s*)?(-?\d+(?:\.\d+)?)\s*(?:°\s*N?|N)?\s*[,\s]\s*(?:E\s*)?(-?\d+(?:\.\d+)?)\s*(?:°\s*E?|E)?$/i.exec(
      normalized,
    );
    if (plain) {
      lat = Number(plain[1]);
      lon = Number(plain[2]);
    }
  }

  if (!isInJapanSearchBounds(lat, lon)) return null;
  const local = toLocal(lat, lon);
  const coordText = formatCoordLabel(lat, lon);
  return {
    label: coordText,
    detail: '指定座標 · Coordinates',
    lat,
    lon,
    wx: local.x,
    wz: local.z,
    source: 'coord',
  };
}

interface GsiFeatureLike {
  geometry?: { coordinates?: unknown };
  properties?: { title?: unknown; addressCode?: unknown };
}

/**
 * Parse and deduplicate official GSI `AddressSearch` GeoJSON feature arrays into hero results.
 */
export function parseGsiAddressResults(payload: unknown, limit = 8): PlaceSearchResult[] {
  if (!Array.isArray(payload) || limit <= 0) return [];
  const out: PlaceSearchResult[] = [];
  const seenTitles = new Set<string>();

  for (let i = 0; i < payload.length && out.length < limit; i++) {
    const feat = payload[i] as GsiFeatureLike | null;
    const coords = feat?.geometry?.coordinates;
    const titleRaw = feat?.properties?.title;
    if (!Array.isArray(coords) || coords.length < 2 || typeof titleRaw !== 'string') continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    const title = titleRaw.trim();
    if (!title || !isInJapanSearchBounds(lat, lon)) continue;
    if (seenTitles.has(title)) continue;

    const local = toLocal(lat, lon);
    // Deduplicate near-identical overlapping hits within 120 m ONLY when titles share a common stem
    // so distinct nearby POIs/stations are preserved.
    const stem = title.replace(/\s+/g, '').slice(0, 4);
    let duplicate = false;
    for (let j = 0; j < out.length; j++) {
      if (Math.hypot(out[j].wx - local.x, out[j].wz - local.z) < 120) {
        const otherStem = out[j].label.replace(/\s+/g, '').slice(0, 4);
        if (stem && otherStem && (stem === otherStem || title.startsWith(out[j].label) || out[j].label.startsWith(title))) {
          duplicate = true;
          break;
        }
      }
    }
    if (duplicate) continue;

    seenTitles.add(title);
    out.push({
      label: title,
      detail: formatCoordLabel(lat, lon),
      lat,
      lon,
      wx: local.x,
      wz: local.z,
      source: 'gsi',
    });
  }
  return out;
}

const MAX_SEARCH_CACHE = 48;
const searchCache = new Map<string, PlaceSearchResult[]>();

function cacheGet(key: string): PlaceSearchResult[] | undefined {
  const hit = searchCache.get(key);
  if (!hit) return undefined;
  searchCache.delete(key);
  searchCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, val: PlaceSearchResult[]): void {
  if (searchCache.has(key)) searchCache.delete(key);
  searchCache.set(key, val);
  while (searchCache.size > MAX_SEARCH_CACHE) {
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined) searchCache.delete(oldest);
    else break;
  }
}

export function clearPlaceSearchCache(): void {
  searchCache.clear();
}

export interface SearchJapanPlacesOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  limit?: number;
  timeoutMs?: number;
}

/**
 * Search any Japanese place, city, station, address, coordinate pair, or Google Maps link.
 * Returns `[]` gracefully on network failure or abort without ever throwing unhandled rejections.
 */
export async function searchJapanPlaces(
  query: string,
  opts: SearchJapanPlacesOptions = {},
): Promise<PlaceSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const coordHit = parseCoordinateQuery(trimmed);
  if (coordHit) return [coordHit];

  // Avoid noisy 1-character remote lookups unless CJK kanji (e.g., 嵐/京/富 still >= 2 chars preferred)
  if (trimmed.length < 2) return [];

  const limit = Math.max(1, Math.min(12, Math.floor(opts.limit ?? 7)));
  const cacheKey = `${limit}:${trimmed.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const fetchFn = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return [];

  const timeoutMs = Math.max(500, opts.timeoutMs ?? 5000);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) return [];
    opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(trimmed)}`;
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) return [];
    const json: unknown = await res.json();
    const results = parseGsiAddressResults(json, limit);
    cacheSet(cacheKey, results);
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
  }
}
