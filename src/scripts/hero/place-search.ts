import { fromLocal, PLACES, toLocal } from './geo.ts';
import { HERO_SPOT_GROUPS, VIEWS, spotDestination, type HeroDestination, type ViewDef } from './views.ts';
import { SPOTS, type SpotId } from '../../data/spots.ts';

/**
 * Nationwide Japan free place / address / station / coordinate / Google Maps URL search.
 *
 * - Instant zero-network parsing for raw coordinates (`35.6812, 139.7671`), full-width
 *   separators, and Google Maps URLs (`@lat,lon,16z`, `?q=lat,lon`, `!3dlat!4dlon`).
 * - Instant local matching against curated KUAS Japan viewpoints/stations/airports so famous
 *   queries like "渋谷駅" or "東京駅" jump straight to their hand-crafted composition.
 * - Official free CORS-enabled GSI `AddressSearch` API
 *   (`https://msearch.gsi.go.jp/address-search/AddressSearch?q=...`) with strict Japan bounds
 *   filtering, metro/relevance ranking (never burying Tokyo behind prefecture-code order 07<13),
 *   title-aware proximity deduplication, in-memory LRU cache, and graceful offline fallback.
 */

export const GSI_ADDRESS_SEARCH_URL = 'https://msearch.gsi.go.jp/address-search/AddressSearch';

/** Bounding box covering Yonaguni / Okinawa through Hokkaido / northern islands. */
export const JAPAN_SEARCH_BOUNDS = {
  minLat: 24.0,
  maxLat: 46.0,
  minLon: 122.0,
  maxLon: 154.0,
} as const;

export type PlaceSearchSource = 'spot' | 'coord' | 'gsi';

export interface PlaceSearchResult {
  readonly label: string;
  readonly detail: string;
  readonly lat: number;
  readonly lon: number;
  readonly wx: number;
  readonly wz: number;
  readonly source: PlaceSearchSource;
  readonly viewKey?: HeroDestination;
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

const MAJOR_METRO_SCORE: readonly [string, number][] = [
  ['東京都', 28],
  ['大阪府', 22],
  ['京都府', 22],
  ['神奈川県', 22],
  ['愛知県', 22],
  ['北海道札幌市', 18],
  ['福岡県福岡市', 18],
  ['兵庫県神戸市', 18],
  ['宮城県仙台市', 18],
  ['広島県広島市', 18],
  ['沖縄県那覇市', 18],
];

function scoreGsiTitle(title: string, query?: string): number {
  let score = 0;
  for (let i = 0; i < MAJOR_METRO_SCORE.length; i++) {
    if (title.startsWith(MAJOR_METRO_SCORE[i][0])) {
      score += MAJOR_METRO_SCORE[i][1];
      break;
    }
  }
  if (title.includes('区')) score += 10;
  else if (title.includes('市')) score += 5;

  const q = query?.trim();
  if (q) {
    if (title === q) score += 60;
    else if (title.includes(q)) score += 26;
    const stem = q.replace(/駅$/, '');
    if (stem.length >= 2) {
      if (title.endsWith(stem) || title.endsWith(`${stem}区`) || title.endsWith(`${stem}市`)) score += 24;
      else if (title.includes(`${stem}区`) || title.includes(`${stem}市`)) score += 18;
    }
  }
  score += Math.max(0, 14 - title.length);
  return score;
}

const SPOT_ID_SET = new Set<string>(SPOTS.map((s) => s.id));

/**
 * Search KUAS Photography Club's curated Kansai & Nationwide viewpoints/stations/airports locally (zero network).
 */
export function searchCuratedSpots(query: string, limit = 4): PlaceSearchResult[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2 || limit <= 0) return [];
  const qNoStation = q.endsWith('駅') && q.length >= 3 ? q.slice(0, -1) : '';
  const scored: { score: number; res: PlaceSearchResult }[] = [];
  const seenViews = new Set<string>();

  for (const group of HERO_SPOT_GROUPS) {
    for (const opt of group.options) {
      const viewKey: HeroDestination | null = Object.prototype.hasOwnProperty.call(VIEWS, opt.value)
        ? (opt.value as HeroDestination)
        : SPOT_ID_SET.has(opt.value)
          ? spotDestination(opt.value as SpotId)
          : null;
      if (!viewKey || seenViews.has(viewKey)) continue;

      const jaLow = opt.ja.toLowerCase();
      const enLow = opt.en.toLowerCase();
      const hayLow = opt.search.toLowerCase();
      let score = 0;
      if (jaLow === q || enLow === q) score = 120;
      else if (jaLow.startsWith(q) || enLow.startsWith(q)) score = 90;
      else if (jaLow.includes(q) || enLow.includes(q)) score = 75;
      else if (hayLow.includes(q)) score = 60;
      else if (qNoStation && (jaLow.startsWith(qNoStation) || jaLow.includes(qNoStation))) score = 50;
      else if (qNoStation && hayLow.includes(qNoStation)) score = 35;

      if (score <= 0) continue;
      const pt = viewKey === 'campus'
        ? PLACES.kuas
        : ((VIEWS[viewKey] as ViewDef).orbit?.center ?? (VIEWS[viewKey] as ViewDef).ref);
      const geo = fromLocal(pt.x, pt.z);
      seenViews.add(viewKey);
      scored.push({
        score,
        res: {
          label: opt.ja,
          detail: `${group.ja} · ${opt.en}`,
          lat: geo.lat,
          lon: geo.lon,
          wx: pt.x,
          wz: pt.z,
          source: 'spot',
          viewKey,
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.res);
}

/**
 * Parse, relevance-rank, and deduplicate official GSI `AddressSearch` GeoJSON features into hero results.
 */
export function parseGsiAddressResults(payload: unknown, limit = 8, query?: string): PlaceSearchResult[] {
  if (!Array.isArray(payload) || limit <= 0) return [];
  const candidates: { title: string; lat: number; lon: number; score: number; idx: number }[] = [];

  for (let i = 0; i < payload.length; i++) {
    const feat = payload[i] as GsiFeatureLike | null;
    const coords = feat?.geometry?.coordinates;
    const titleRaw = feat?.properties?.title;
    if (!Array.isArray(coords) || coords.length < 2 || typeof titleRaw !== 'string') continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    const title = titleRaw.trim();
    if (!title || !isInJapanSearchBounds(lat, lon)) continue;
    candidates.push({ title, lat, lon, score: scoreGsiTitle(title, query), idx: i });
  }

  if (query && candidates.length > 1) {
    candidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  }

  const out: PlaceSearchResult[] = [];
  const seenTitles = new Set<string>();

  for (let i = 0; i < candidates.length && out.length < limit; i++) {
    const { title, lat, lon } = candidates[i];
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

  const curated = searchCuratedSpots(trimmed, Math.min(3, limit));
  const fetchFn = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return curated;

  const timeoutMs = Math.max(500, opts.timeoutMs ?? 5000);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) return curated;
    opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(trimmed)}`;
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) return curated;
    const json: unknown = await res.json();
    const gsi = parseGsiAddressResults(json, limit, trimmed);
    const merged: PlaceSearchResult[] = [...curated];
    for (const g of gsi) {
      if (merged.length >= limit) break;
      if (merged.some((m) => m.label === g.label)) continue;
      merged.push(g);
    }
    cacheSet(cacheKey, merged);
    return merged;
  } catch {
    return curated;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
  }
}
