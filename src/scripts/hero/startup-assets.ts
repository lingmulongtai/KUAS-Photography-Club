import { putInMapCache, shouldWarmCacheFromPage, versionedAssetUrl } from './asset-cache.ts';

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [160, 400];

/** Retry transient network and edge HTTP failures during startup asset loads. */
export async function fetchWithRetry(
  url: string,
  init?: RequestInit,
  attempts = 3,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const maxAttempts = Math.max(1, attempts);
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(url, init);
      if (res.ok || !TRANSIENT_STATUSES.has(res.status) || attempt === maxAttempts - 1) return res;
      lastError = new Error(`${url}: ${res.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts - 1) throw error;
    }
    await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
  }
  throw lastError;
}


const openingAssets = [
  '/kyoto/terrain.json',
  '/kyoto/buildings.json',
  '/kyoto/buildings.bin',
] as const;

type PrimedEntry = { response: Promise<Response | undefined>; abort: AbortController };

function earlyPrimedStore(): Map<string, PrimedEntry> | undefined {
  const host = globalThis as typeof globalThis & { __heroPrimed?: Map<string, PrimedEntry> };
  return host.__heroPrimed instanceof Map ? host.__heroPrimed : undefined;
}

function stripVersionQuery(url: string): string {
  const q = url.indexOf('?');
  return q >= 0 ? url.slice(0, q) : url;
}

/** A one-shot handoff, not a cache: the scene owns each body as soon as it requests it. */
export function createHeroAssetHandoff(request: typeof fetchWithRetry = fetchWithRetry) {
  const pending = new Map<string, PrimedEntry>();
  let started = false;
  const warmResponse = (url: string, res: Response): Response => {
    if (shouldWarmCacheFromPage() && res.ok && res.status === 200) {
      try {
        void putInMapCache(res.url || url, res.clone());
      } catch {
        // Never interfere with returning the live response.
      }
    }
    return res;
  };
  return {
    prime() {
      if (started) return;
      started = true;
      const host = globalThis as typeof globalThis & {
        __heroPrimedOwned?: boolean;
        __heroStartWave2?: () => void;
      };
      if (typeof host.__heroStartWave2 === 'function') {
        host.__heroStartWave2();
      }
      if (host.__heroPrimedOwned) return;
      const early = earlyPrimedStore();
      for (const url of openingAssets) {
        const versioned = versionedAssetUrl(url);
        if (early?.has(url) || early?.has(versioned)) continue;
        // Begin the request during the module import, but leave reading and decoding to the scene.
        // A failed speculative request must not become a cached failure.
        const abort = new AbortController();
        const response = request(versioned, { signal: abort.signal }, 1)
          .then(res => res.ok ? res : undefined, () => undefined);
        pending.set(url, { response, abort });
      }
    },
    async take(url: string, init?: RequestInit): Promise<Response> {
      const base = stripVersionQuery(url);
      const versioned = versionedAssetUrl(url);
      const early = earlyPrimedStore();
      const earlyRequest = early?.get(versioned) ?? early?.get(url) ?? early?.get(base);
      if (earlyRequest) {
        early!.delete(versioned);
        early!.delete(url);
        early!.delete(base);
        const res = (await earlyRequest.response) ?? await request(versioned, init);
        return warmResponse(versioned, res);
      }
      const startedRequest = pending.get(versioned) ?? pending.get(url) ?? pending.get(base);
      if (!startedRequest) return warmResponse(versioned, await request(versioned, init));
      pending.delete(versioned);
      pending.delete(url);
      pending.delete(base);
      const res = (await startedRequest.response) ?? await request(versioned, init);
      return warmResponse(versioned, res);
    },
    clear() {
      for (const { abort } of pending.values()) abort.abort();
      pending.clear();
      const early = earlyPrimedStore();
      if (early) {
        for (const { abort } of early.values()) abort.abort();
        early.clear();
      }
    },
  };
}

const handoff = createHeroAssetHandoff();
export const primeHeroAssets = handoff.prime;
export const takeHeroAsset = handoff.take;
export const clearHeroAssets = handoff.clear;
