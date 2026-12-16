declare const __MAP_DATA_VERSION__: string | undefined;

/** Deterministic content hash injected at build time by astro.config.mjs (empty in raw Node tests). */
export const MAP_DATA_VERSION: string =
  typeof __MAP_DATA_VERSION__ === 'string' && __MAP_DATA_VERSION__.length > 0
    ? __MAP_DATA_VERSION__
    : '';

export const CACHE_PREFIX = 'kuas-map-data-';
export const MAX_CACHE_ENTRIES = 160;

const MAP_DATA_EXT_RE = /\.(?:bin|json|gz|webp|avif|png|jpg|jpeg|glb|pbf|ktx2)$/i;

export function cacheNameForVersion(version: string): string {
  const clean = version.trim();
  return `${CACHE_PREFIX}${clean || 'v1'}`;
}

/** Return old versioned map caches that should be deleted when activating `activeVersion`. */
export function staleCacheNames(existingKeys: readonly string[], activeVersion: string): string[] {
  const active = cacheNameForVersion(activeVersion);
  return existingKeys.filter(key => key.startsWith(CACHE_PREFIX) && key !== active);
}

/** True only for static map data files under /kyoto/ or /kansai/ (never HTML, /api/, or /admin/). */
export function isCacheableMapPath(pathname: string): boolean {
  if (!pathname.startsWith('/kyoto/') && !pathname.startsWith('/kansai/')) return false;
  if (pathname.endsWith('/') || pathname.endsWith('.html')) return false;
  return MAP_DATA_EXT_RE.test(pathname);
}

export function shouldCacheMapRequest(
  url: string,
  opts: { method?: string; mode?: string; origin?: string; hasRange?: boolean } = {},
): boolean {
  if (opts.method && opts.method.toUpperCase() !== 'GET') return false;
  if (opts.mode === 'navigate') return false;
  if (opts.hasRange) return false;
  let parsed: URL;
  try {
    parsed = new URL(url, opts.origin ?? 'https://kuas-photography-club.vercel.app');
  } catch {
    return false;
  }
  if (opts.origin && parsed.origin !== opts.origin) return false;
  return isCacheableMapPath(parsed.pathname);
}

/** Append `?v=<version>` to static /kyoto/ and /kansai/ data URLs for immutable caching. */
export function versionedAssetUrl(path: string, version: string = MAP_DATA_VERSION): string {
  if (!version) return path;
  const hashIdx = path.indexOf('#');
  const withoutHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : '';
  const qIdx = withoutHash.indexOf('?');
  const pathname = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  if (!isCacheableMapPath(pathname)) return path;
  if (qIdx >= 0) {
    const query = withoutHash.slice(qIdx + 1);
    if (/(?:^|&)v=/.test(query)) return path;
    return `${withoutHash}&v=${encodeURIComponent(version)}${hash}`;
  }
  return `${pathname}?v=${encodeURIComponent(version)}${hash}`;
}

export async function pruneCacheToLimit(cache: Cache, maxEntries = MAX_CACHE_ENTRIES): Promise<void> {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const removeCount = keys.length - maxEntries;
    for (let i = 0; i < removeCount; i++) {
      await cache.delete(keys[i]);
    }
  } catch {
    // Ignore storage eviction / private-mode errors gracefully.
  }
}

/**
 * Safely persist a 200 OK map asset into Cache Storage.
 * Handles Safari storage eviction, private browsing restrictions, and QuotaExceededError without throwing.
 */
export async function putInMapCache(
  url: string,
  response: Response,
  version: string = MAP_DATA_VERSION,
  storage: CacheStorage | undefined = typeof caches !== 'undefined' ? caches : undefined,
): Promise<boolean> {
  if (!storage || !version) return false;
  if (!response.ok || response.status !== 200) return false;
  const origin = typeof location !== 'undefined' ? location.origin : undefined;
  if (!shouldCacheMapRequest(url, { method: 'GET', origin })) return false;
  try {
    const cache = await storage.open(cacheNameForVersion(version));
    try {
      await cache.put(url, response.clone());
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'QuotaExceededError') {
        const keys = await cache.keys().catch(() => []);
        const evictCount = Math.max(1, Math.ceil(keys.length * 0.25));
        for (let i = 0; i < evictCount && i < keys.length; i++) {
          await cache.delete(keys[i]).catch(() => {});
        }
        await cache.put(url, response.clone());
      } else {
        return false;
      }
    }
    void pruneCacheToLimit(cache);
    return true;
  } catch {
    return false;
  }
}

/** True when a Service Worker is not yet controlling this document (first cold visit). */
export function shouldWarmCacheFromPage(): boolean {
  if (!MAP_DATA_VERSION) return false;
  if (typeof caches === 'undefined' || typeof navigator === 'undefined') return false;
  return !navigator.serviceWorker?.controller;
}

/** Register the versioned map data Service Worker after hero:ready so it never competes with first view. */
export async function registerMapServiceWorker(version: string = MAP_DATA_VERSION): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('screenshot-preview')) return null;
  try {
    const swUrl = version ? `/sw.js?v=${encodeURIComponent(version)}` : '/sw.js';
    return await navigator.serviceWorker.register(swUrl, { scope: '/', updateViaCache: 'none' });
  } catch {
    return null;
  }
}
