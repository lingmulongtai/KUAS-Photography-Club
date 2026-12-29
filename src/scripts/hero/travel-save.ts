export const TRAVEL_SAVE_STORAGE_KEY = 'kuas-travel-save-v1';
export const TRAVEL_SAVE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export type TravelSaveMode = 'free' | 'eagle' | 'airliner' | 'cat' | 'car';

export interface SavedTravelState {
  readonly v: 1;
  readonly lat: number;
  readonly lon: number;
  readonly altM: number;
  readonly headingDeg: number;
  readonly pitchDeg: number;
  readonly mode: TravelSaveMode;
  readonly placeName: string;
  readonly savedAtMs: number;
}

const VALID_MODES = new Set<TravelSaveMode>(['free', 'eagle', 'airliner', 'cat', 'car']);

function isFiniteInRange(v: unknown, lo: number, hi: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

export function validateSavedTravelState(raw: unknown, nowMs = Date.now()): SavedTravelState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (!isFiniteInRange(obj.lat, 20.0, 46.5)) return null;
  if (!isFiniteInRange(obj.lon, 122.0, 154.5)) return null;
  if (!isFiniteInRange(obj.altM, -50, 22000)) return null;
  if (!isFiniteInRange(obj.headingDeg, -360, 720)) return null;
  if (!isFiniteInRange(obj.pitchDeg, -89, 89)) return null;
  if (typeof obj.mode !== 'string' || !VALID_MODES.has(obj.mode as TravelSaveMode)) return null;
  if (!isFiniteInRange(obj.savedAtMs, 0, nowMs + 60_000)) return null;
  if (nowMs - obj.savedAtMs > TRAVEL_SAVE_TTL_MS) return null;
  const placeName = typeof obj.placeName === 'string' ? obj.placeName.trim().slice(0, 48) : '';
  return {
    v: 1,
    lat: Math.round(obj.lat * 1e5) / 1e5,
    lon: Math.round(obj.lon * 1e5) / 1e5,
    altM: Math.round(obj.altM * 10) / 10,
    headingDeg: ((Math.round(obj.headingDeg) % 360) + 360) % 360,
    pitchDeg: Math.round(obj.pitchDeg * 10) / 10,
    mode: obj.mode as TravelSaveMode,
    placeName,
    savedAtMs: Math.round(obj.savedAtMs),
  };
}

export function loadTravelSave(storage?: Pick<Storage, 'getItem'> | null, nowMs = Date.now()): SavedTravelState | null {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return null;
  try {
    const raw = store.getItem(TRAVEL_SAVE_STORAGE_KEY);
    if (!raw) return null;
    return validateSavedTravelState(JSON.parse(raw), nowMs);
  } catch {
    return null;
  }
}

export function writeTravelSave(
  state: Omit<SavedTravelState, 'v' | 'savedAtMs'> & { savedAtMs?: number },
  storage?: Pick<Storage, 'setItem'> | null,
  nowMs = Date.now(),
): SavedTravelState | null {
  const valid = validateSavedTravelState(
    {
      v: 1,
      ...state,
      savedAtMs: state.savedAtMs ?? nowMs,
    },
    nowMs,
  );
  if (!valid) return null;
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return valid;
  try {
    store.setItem(TRAVEL_SAVE_STORAGE_KEY, JSON.stringify(valid));
  } catch {
    // Storage quota or private mode; ignore silently.
  }
  return valid;
}

export function clearTravelSave(storage?: Pick<Storage, 'removeItem'> | null): void {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return;
  try {
    store.removeItem(TRAVEL_SAVE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function formatSavedTripLabel(saved: SavedTravelState, en: boolean): string {
  const modeMap: Record<TravelSaveMode, [string, string]> = {
    free: ['Explore', '散策'],
    eagle: ['Eagle', 'ワシ'],
    airliner: ['Flight', '旅客機'],
    cat: ['Cat', 'ネコ'],
    car: ['Drive', 'ドライブ'],
  };
  const modeLabel = en ? modeMap[saved.mode][0] : modeMap[saved.mode][1];
  if (saved.placeName) {
    return en ? `Resume · ${saved.placeName}` : `前回の続きから · ${saved.placeName}`;
  }
  return en ? `Resume ${modeLabel}` : `前回の続きから（${modeLabel}）`;
}

export interface TravelAutoSaver {
  record(
    sample: Omit<SavedTravelState, 'v' | 'savedAtMs'>,
    nowMs?: number,
  ): boolean;
  flush(nowMs?: number): boolean;
}

/**
 * Throttled travel auto-saver: writes at most once every `minIntervalMs` (~3 s) when moved
 * meaningfully (or when mode changes), and flushes the latest position immediately on pagehide.
 */
export function createTravelAutoSaver(
  options: {
    minIntervalMs?: number;
    storage?: Pick<Storage, 'setItem'> | null;
  } = {},
): TravelAutoSaver {
  const minIntervalMs = options.minIntervalMs ?? 3000;
  let lastSavedAt = -Infinity;
  let lastSavedLat = Number.NaN;
  let lastSavedLon = Number.NaN;
  let lastSavedMode: TravelSaveMode | null = null;
  let pending: Omit<SavedTravelState, 'v' | 'savedAtMs'> | null = null;

  const commit = (sample: Omit<SavedTravelState, 'v' | 'savedAtMs'>, nowMs: number): boolean => {
    const saved = writeTravelSave(sample, options.storage, nowMs);
    if (!saved) return false;
    lastSavedAt = nowMs;
    lastSavedLat = saved.lat;
    lastSavedLon = saved.lon;
    lastSavedMode = saved.mode;
    pending = null;
    return true;
  };

  return {
    record(sample, nowMs = Date.now()) {
      pending = sample;
      const movedDeg = Number.isFinite(lastSavedLat)
        ? Math.hypot(sample.lat - lastSavedLat, sample.lon - lastSavedLon)
        : Infinity;
      const modeChanged = lastSavedMode !== null && sample.mode !== lastSavedMode;
      // ~0.00018 deg ≈ 20 m movement
      if (modeChanged || (nowMs - lastSavedAt >= minIntervalMs && movedDeg >= 0.00018)) {
        return commit(sample, nowMs);
      }
      return false;
    },
    flush(nowMs = Date.now()) {
      if (!pending) return false;
      return commit(pending, nowMs);
    },
  };
}
