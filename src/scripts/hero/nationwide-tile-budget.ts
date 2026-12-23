/**
 * Pure, zero-Three.js unified tile budget, concurrency, epoch cancellation,
 * and error-classification / backoff manager for Nationwide Japan streaming
 * (Issue #140 Track C).
 *
 * Runs identically in browser main thread, Web Workers, and Node unit tests.
 */

export interface TileBudgetLimits {
  /** Steady-state visible streaming target (strictly below `hardMaxTiles` when > 1). */
  targetMaxTiles: number;
  /** Absolute resident ceiling including preload + hysteresis overlap. */
  hardMaxTiles: number;
  /** Maximum simultaneous in-flight fetches across regular streaming + preloads. */
  maxConcurrentTotal: number;
  /** Maximum simultaneous in-flight fetches owned by `preloadArea`. */
  maxPreloadConcurrent: number;
  /** Approximate GPU memory ceiling (MB) for geometry + textures at this tier. */
  maxEstimatedGpuMB: number;
}

interface TierCeilingSpec {
  readonly hardTerrain: number;
  readonly hardCity: number;
  readonly maxConcurrentTotal: number;
  readonly maxPreloadConcurrent: number;
  readonly maxEstimatedGpuMB: number;
}

const TIER_CEILINGS: readonly TierCeilingSpec[] = [
  // Tier 0: budget mobile / lowest
  {
    hardTerrain: 48,
    hardCity: 12,
    maxConcurrentTotal: 3,
    maxPreloadConcurrent: 2,
    maxEstimatedGpuMB: 96,
  },
  // Tier 1: low mobile
  {
    hardTerrain: 72,
    hardCity: 24,
    maxConcurrentTotal: 4,
    maxPreloadConcurrent: 3,
    maxEstimatedGpuMB: 144,
  },
  // Tier 2: medium laptop / tablet
  {
    hardTerrain: 110,
    hardCity: 40,
    maxConcurrentTotal: 6,
    maxPreloadConcurrent: 4,
    maxEstimatedGpuMB: 224,
  },
  // Tier 3: high desktop
  {
    hardTerrain: 150,
    hardCity: 64,
    maxConcurrentTotal: 8,
    maxPreloadConcurrent: 6,
    maxEstimatedGpuMB: 340,
  },
  // Tier 4: ultra desktop
  {
    hardTerrain: 200,
    hardCity: 96,
    maxConcurrentTotal: 10,
    maxPreloadConcurrent: 8,
    maxEstimatedGpuMB: 480,
  },
];

const clampInt = (v: number, lo: number, hi: number): number => {
  if (!Number.isFinite(v)) return lo;
  const n = Math.floor(v);
  return n < lo ? lo : n > hi ? hi : n;
};

/**
 * Compute separate visible target vs hard resident ceiling and concurrency caps
 * for a given quality tier (`0..4`) and requested terrain/city tile counts.
 *
 * - Passing `(tier, maxTerrainTiles, 0)` computes terrain-only limits.
 * - Passing `(tier, 0, maxCityTiles)` computes city-only limits.
 * - Passing `(tier, maxTerrainTiles, maxCityTiles)` computes unified nationwide limits.
 * - Passing `0` for both returns an all-zero Kansai drain budget.
 */
export function computeTileBudgetLimits(
  tier: number,
  maxTerrainTiles: number,
  maxCityTiles: number,
): TileBudgetLimits {
  const safeTier = clampInt(tier, 0, TIER_CEILINGS.length - 1);
  const spec = TIER_CEILINGS[safeTier];

  const safeTerrain = Number.isFinite(maxTerrainTiles) ? Math.max(0, Math.floor(maxTerrainTiles)) : 0;
  const safeCity = Number.isFinite(maxCityTiles) ? Math.max(0, Math.floor(maxCityTiles)) : 0;
  const cappedTerrain = Math.min(safeTerrain, spec.hardTerrain);
  const cappedCity = Math.min(safeCity, spec.hardCity);
  const hardMaxTiles = cappedTerrain + cappedCity;

  if (hardMaxTiles <= 0) {
    return {
      targetMaxTiles: 0,
      hardMaxTiles: 0,
      maxConcurrentTotal: 0,
      maxPreloadConcurrent: 0,
      maxEstimatedGpuMB: 0,
    };
  }

  // Reserve ~15% headroom below hardMaxTiles so 1.25x hysteresis + in-flight preloads
  // NEVER push resident tile count above the absolute ceiling.
  const targetMaxTiles =
    hardMaxTiles <= 1
      ? hardMaxTiles
      : Math.max(1, Math.min(hardMaxTiles - 1, Math.floor(hardMaxTiles * 0.85)));

  return {
    targetMaxTiles,
    hardMaxTiles,
    maxConcurrentTotal: spec.maxConcurrentTotal,
    maxPreloadConcurrent: spec.maxPreloadConcurrent,
    maxEstimatedGpuMB: spec.maxEstimatedGpuMB,
  };
}

/* ---------- Error Classification & Per-Tile Exponential Backoff ---------- */

export type TileFailureKind = 'empty' | 'timeout' | 'transient';

export interface TileFailureCounts {
  empty: number;
  timeout: number;
  transient: number;
}

/** 10-minute TTL skip for HTTP 404 / 204 / confirmed-empty tiles (zero retry hammering). */
export const TILE_EMPTY_TTL_MS = 10 * 60 * 1000;
/** Moderate escalating backoff for timed-out tile requests: 4s -> 12s -> 30s. */
export const TILE_TIMEOUT_BACKOFF_MS: readonly number[] = [4_000, 12_000, 30_000];
/** Capped exponential backoff for 5xx / offline / transient failures: 2s -> 6s -> 18s -> 45s. */
export const TILE_TRANSIENT_BACKOFF_MS: readonly number[] = [2_000, 6_000, 18_000, 45_000];

const EMPTY_ERR_RE = /\b(404|204|empty|not\s*found)\b/i;
const TIMEOUT_ERR_RE = /\b(timeout|timed?\s*out|408|504|timeouterror)\b/i;

/** Classify an HTTP status code, Error, or worker error string into `'empty' | 'timeout' | 'transient'`. */
export function classifyTileError(errorOrStatus: unknown): TileFailureKind {
  if (typeof errorOrStatus === 'number' && Number.isFinite(errorOrStatus)) {
    const code = Math.trunc(errorOrStatus);
    if (code === 404 || code === 204) return 'empty';
    if (code === 408 || code === 504) return 'timeout';
    return 'transient';
  }
  if (errorOrStatus && typeof errorOrStatus === 'object') {
    const rec = errorOrStatus as { status?: unknown; name?: unknown; message?: unknown };
    if (typeof rec.status === 'number' && Number.isFinite(rec.status)) {
      return classifyTileError(rec.status);
    }
    const nameStr = typeof rec.name === 'string' ? rec.name : '';
    const msgStr = typeof rec.message === 'string' ? rec.message : '';
    const combined = `${nameStr} ${msgStr}`.trim();
    if (EMPTY_ERR_RE.test(combined)) return 'empty';
    if (nameStr === 'TimeoutError' || TIMEOUT_ERR_RE.test(combined)) return 'timeout';
    return 'transient';
  }
  if (typeof errorOrStatus === 'string') {
    if (EMPTY_ERR_RE.test(errorOrStatus)) return 'empty';
    if (TIMEOUT_ERR_RE.test(errorOrStatus)) return 'timeout';
    return 'transient';
  }
  return 'transient';
}

export interface TileFailureTrackerOptions {
  /** Maximum tracked keys (LRU-bounded to prevent unbounded growth). Default `1024`. */
  maxEntries?: number;
  /** Skip TTL for `'empty'` (404/empty) tiles in ms. Default `TILE_EMPTY_TTL_MS` (10 min). */
  emptyTtlMs?: number;
}

export interface TileFailureTracker {
  /** Record a failure for `key` and return the timestamp (ms) until which retries are suppressed. */
  record(key: string, kind: TileFailureKind, nowMs?: number): number;
  /** Return `true` iff `key` may be fetched at `nowMs`. */
  canAttempt(key: string, nowMs?: number): boolean;
  /** Clear failure history for a tile that loaded cleanly. */
  clearKey(key: string): void;
  /**
   * Clear transient & timeout backoffs when network connectivity recovers so the active
   * view resumes cleanly, while preserving confirmed `'empty'` (404) skips.
   */
  resetOnReconnect(): void;
  /** Clear all tracked backoff/empty entries (preserving cumulative stats counters). */
  clear(): void;
  /** Return a snapshot of cumulative recorded failures by kind. */
  getStats(): TileFailureCounts;
}

interface FailureRecord {
  kind: TileFailureKind;
  attempts: number;
  retryAfterMs: number;
}

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function createTileFailureTracker(opts: TileFailureTrackerOptions = {}): TileFailureTracker {
  const maxEntries = clampInt(opts.maxEntries ?? 1024, 32, 16384);
  const emptyTtlMs = Math.max(1000, Number.isFinite(opts.emptyTtlMs ?? TILE_EMPTY_TTL_MS) ? (opts.emptyTtlMs ?? TILE_EMPTY_TTL_MS) : TILE_EMPTY_TTL_MS);

  const records = new Map<string, FailureRecord>();
  const counts: TileFailureCounts = { empty: 0, timeout: 0, transient: 0 };

  function touch(key: string, rec: FailureRecord): void {
    records.delete(key);
    records.set(key, rec);
    while (records.size > maxEntries) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  }

  function record(key: string, kind: TileFailureKind, nowMs = defaultNowMs()): number {
    const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
    counts[kind]++;

    const prev = records.get(key);
    let attempts = 1;
    if (prev && prev.kind === kind) {
      attempts = prev.attempts + 1;
    }

    let delayMs: number;
    if (kind === 'empty') {
      attempts = 1;
      delayMs = emptyTtlMs;
    } else if (kind === 'timeout') {
      const idx = Math.min(attempts - 1, TILE_TIMEOUT_BACKOFF_MS.length - 1);
      delayMs = TILE_TIMEOUT_BACKOFF_MS[idx];
    } else {
      const idx = Math.min(attempts - 1, TILE_TRANSIENT_BACKOFF_MS.length - 1);
      delayMs = TILE_TRANSIENT_BACKOFF_MS[idx];
    }

    const retryAfterMs = safeNow + delayMs;
    touch(key, { kind, attempts, retryAfterMs });
    return retryAfterMs;
  }

  function canAttempt(key: string, nowMs = defaultNowMs()): boolean {
    const rec = records.get(key);
    if (!rec) return true;
    const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
    if (safeNow >= rec.retryAfterMs) {
      if (rec.kind === 'empty') {
        records.delete(key);
      }
      return true;
    }
    return false;
  }

  function clearKey(key: string): void {
    records.delete(key);
  }

  function resetOnReconnect(): void {
    for (const [key, rec] of Array.from(records.entries())) {
      if (rec.kind !== 'empty') {
        records.delete(key);
      }
    }
  }

  function clear(): void {
    records.clear();
  }

  function getStats(): TileFailureCounts {
    return {
      empty: counts.empty,
      timeout: counts.timeout,
      transient: counts.transient,
    };
  }

  return {
    record,
    canAttempt,
    clearKey,
    resetOnReconnect,
    clear,
    getStats,
  };
}

/* ---------- Generation / Epoch Request Cancellation ---------- */

export interface EpochJobController {
  readonly epoch: number;
  readonly controller: AbortController;
  /** Remove upstream abort listeners once the job settles. */
  cleanup(): void;
}

export interface RegionRequestEpoch {
  /** Monotonically increasing active region generation number (starts at `1`). */
  readonly current: number;
  /** AbortSignal for the currently active generation. */
  readonly signal: AbortSignal;
  /** Number of times the epoch has been bumped (aborting the previous generation). */
  readonly abortedEpochs: number;
  /** Advance the generation and immediately abort all listeners on the superseded generation. */
  bump(reason?: string): number;
  /** Return `true` iff `epoch` matches the currently active generation. */
  isCurrent(epoch: number): boolean;
  /** Create a per-job AbortController bound to the current epoch and an optional external signal. */
  createJobController(externalSignal?: AbortSignal): EpochJobController;
}

export function createRegionRequestEpoch(): RegionRequestEpoch {
  let currentEpoch = 1;
  let abortedEpochCount = 0;
  let activeController = new AbortController();

  function bump(reason = 'epoch-superseded'): number {
    const prev = activeController;
    currentEpoch++;
    abortedEpochCount++;
    activeController = new AbortController();
    try {
      prev.abort(reason);
    } catch {
      prev.abort();
    }
    return currentEpoch;
  }

  function isCurrent(epoch: number): boolean {
    return epoch === currentEpoch;
  }

  function createJobController(externalSignal?: AbortSignal): EpochJobController {
    const jobEpoch = currentEpoch;
    const epochSignal = activeController.signal;
    const controller = new AbortController();

    const forwardEpochAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(epochSignal.reason ?? 'epoch-superseded');
      }
    };
    const forwardExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason ?? 'external-abort');
      }
    };

    if (epochSignal.aborted) {
      forwardEpochAbort();
    } else {
      epochSignal.addEventListener('abort', forwardEpochAbort, { once: true });
    }

    if (externalSignal) {
      if (externalSignal.aborted) {
        forwardExternalAbort();
      } else {
        externalSignal.addEventListener('abort', forwardExternalAbort, { once: true });
      }
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      epochSignal.removeEventListener('abort', forwardEpochAbort);
      externalSignal?.removeEventListener('abort', forwardExternalAbort);
    };

    return {
      epoch: jobEpoch,
      controller,
      cleanup,
    };
  }

  return {
    get current() {
      return currentEpoch;
    },
    get signal() {
      return activeController.signal;
    },
    get abortedEpochs() {
      return abortedEpochCount;
    },
    bump,
    isCurrent,
    createJobController,
  };
}

/* ---------- GPU Memory Telemetry Estimators ---------- */

/** Estimate GPU vertex+index buffer bytes for a tile mesh before CPU arrays are released. */
export function estimateGeometryByteSize(
  arrays: readonly (ArrayBufferView | null | undefined)[],
): number {
  let bytes = 0;
  for (let i = 0; i < arrays.length; i++) {
    const a = arrays[i];
    if (a && typeof a.byteLength === 'number' && Number.isFinite(a.byteLength)) {
      bytes += a.byteLength;
    }
  }
  return bytes;
}

/** Estimate GPU texture memory in bytes (including ~33.3% mipmap chain overhead when enabled). */
export function estimateTextureByteSize(
  width: number,
  height: number,
  bytesPerPixel = 4,
  mipmapped = false,
): number {
  if (!(width > 0 && height > 0 && bytesPerPixel > 0)) return 0;
  const base = width * height * bytesPerPixel;
  return mipmapped ? Math.round(base * (4 / 3)) : Math.round(base);
}
