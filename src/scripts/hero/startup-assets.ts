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

/** A one-shot handoff, not a cache: the scene owns each body as soon as it requests it. */
export function createHeroAssetHandoff(request: typeof fetchWithRetry = fetchWithRetry) {
  const pending = new Map<string, { response: Promise<Response | undefined>; abort: AbortController }>();
  let started = false;
  return {
    prime() {
      if (started) return;
      started = true;
      for (const url of openingAssets) {
        // Begin the request during the module import, but leave reading and decoding to the scene.
        // A failed speculative request must not become a cached failure.
        const abort = new AbortController();
        const response = request(url, { signal: abort.signal }, 1)
          .then(res => res.ok ? res : undefined, () => undefined);
        pending.set(url, { response, abort });
      }
    },
    async take(url: string, init?: RequestInit): Promise<Response> {
      const startedRequest = pending.get(url);
      if (!startedRequest) return request(url, init);
      pending.delete(url);
      return (await startedRequest.response) ?? request(url, init);
    },
    clear() {
      for (const { abort } of pending.values()) abort.abort();
      pending.clear();
    },
  };
}

const handoff = createHeroAssetHandoff();
export const primeHeroAssets = handoff.prime;
export const takeHeroAsset = handoff.take;
export const clearHeroAssets = handoff.clear;
