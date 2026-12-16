const CACHE_PREFIX = 'kuas-map-data-';
const MAX_ENTRIES = 160;
const MAP_DATA_EXT_RE = /\.(?:bin|json|gz|webp|avif|png|jpg|jpeg|glb|pbf|ktx2)$/i;

const version = new URL(self.location.href).searchParams.get('v') || 'v1';
const CACHE_NAME = CACHE_PREFIX + version;

function isMapDataUrl(url) {
  if (url.origin !== self.location.origin) return false;
  const p = url.pathname;
  if (!p.startsWith('/kyoto/') && !p.startsWith('/kansai/')) return false;
  if (p.endsWith('/') || p.endsWith('.html')) return false;
  return MAP_DATA_EXT_RE.test(p);
}

async function safePut(cache, request, response) {
  if (!response || !response.ok || response.status !== 200) return;
  try {
    await cache.put(request, response.clone());
  } catch (err) {
    if (err && err.name === 'QuotaExceededError') {
      try {
        const keys = await cache.keys();
        const drop = Math.max(1, Math.ceil(keys.length * 0.25));
        for (let i = 0; i < drop && i < keys.length; i++) {
          await cache.delete(keys[i]);
        }
        await cache.put(request, response.clone());
      } catch {
        // Storage full or unavailable (e.g. Safari private mode) — serve network cleanly.
      }
    }
    return;
  }
  try {
    const keys = await cache.keys();
    if (keys.length > MAX_ENTRIES) {
      for (let i = 0; i < keys.length - MAX_ENTRIES; i++) {
        await cache.delete(keys[i]);
      }
    }
  } catch {
    // Ignore eviction errors.
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const names = await caches.keys();
        await Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            .map((name) => caches.delete(name)),
        );
      } catch {
        // Ignore storage errors during Safari eviction/private mode.
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.mode === 'navigate' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (!isMapDataUrl(url)) return;

  if (url.searchParams.has('v')) {
    // Immutable versioned map asset: cache-first, network fallback, safe storage persistence.
    event.respondWith(
      (async () => {
        let cache = null;
        try {
          cache = await caches.open(CACHE_NAME);
          const hit = await cache.match(req);
          if (hit) return hit;
        } catch {
          cache = null;
        }
        const net = await fetch(req);
        if (cache && net.ok && net.status === 200) {
          event.waitUntil(safePut(cache, req, net.clone()));
        }
        return net;
      })(),
    );
    return;
  }

  // Unversioned map asset: stale-while-revalidate so updates propagate without blocking repeat visits.
  event.respondWith(
    (async () => {
      let cache = null;
      let hit;
      try {
        cache = await caches.open(CACHE_NAME);
        hit = await cache.match(req);
      } catch {
        cache = null;
      }
      const refresh = fetch(req).then((net) => {
        if (cache && net.ok && net.status === 200) {
          void safePut(cache, req, net.clone());
        }
        return net;
      });
      if (hit) {
        event.waitUntil(refresh.catch(() => {}));
        return hit;
      }
      return refresh;
    })(),
  );
});
