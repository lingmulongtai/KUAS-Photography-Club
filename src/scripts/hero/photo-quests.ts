/**
 * KUAS Photography Club Photo Quests ("撮影ミッション").
 *
 * 7 authentic Kyoto & nationwide photo challenges auto-stamped when snapping
 * a photo in the Pro Viewfinder. Persisted in localStorage under
 * `kuas-photo-quests-v1` with strict schema validation.
 */

export type QuestTimeWindow = 'any' | 'morning' | 'magic' | 'night';

export interface PhotoQuestJump {
  /** Named HeroView if available, else lat/lon world point jump. */
  view?: string;
  lat: number;
  lon: number;
  altM?: number;
  /** Suggested hour (0..24) if the player taps "Jump" on a time-specific mission. */
  suggestedHour?: number;
}

export interface PhotoQuestDef {
  id: string;
  titleJa: string;
  titleEn: string;
  hintJa: string;
  hintEn: string;
  targetLat: number;
  targetLon: number;
  radiusM: number;
  timeWindow: QuestTimeWindow;
  /** Optional vehicle bonus: snapping while in this vehicle also satisfies location/mode. */
  matchVehicle?: 'airliner' | 'eagle' | 'car' | 'cat';
  jump: PhotoQuestJump;
}

export interface PhotoQuestContext {
  lat: number;
  lon: number;
  /** Local solar clock hour in [0, 24). */
  hour: number;
  /** Current active vehicle when flying/driving, or null in explore/view mode. */
  vehicle: 'eagle' | 'airliner' | 'car' | 'cat' | null;
  /** Active named view id if any. */
  viewId?: string;
}

export interface PhotoQuestProgress {
  /** Map of quest ID -> completion timestamp (epoch ms). */
  completed: Record<string, number>;
}

export const PHOTO_QUESTS_STORAGE_KEY = 'kuas-photo-quests-v1';

export const PHOTO_QUESTS: readonly PhotoQuestDef[] = Object.freeze([
  {
    id: 'kameoka-mist',
    titleJa: '亀岡の朝霧',
    titleEn: 'Kameoka Morning Mist',
    hintJa: '亀岡キャンパス周辺を朝 (4:30〜9:30) に撮影',
    hintEn: 'Snap around Kameoka Campus in the morning (4:30–9:30)',
    targetLat: 34.9942,
    targetLon: 135.5518,
    radiusM: 5_500,
    timeWindow: 'morning',
    jump: { view: 'kameokaTerrace', lat: 34.9942, lon: 135.5518, suggestedHour: 6.7 },
  },
  {
    id: 'kyoto-magic-hour',
    titleJa: '京都タワーと夕焼け',
    titleEn: 'Kyoto Tower Magic Hour',
    hintJa: '京都駅・京都タワー周辺を夕方 (15:30〜19:15) に撮影',
    hintEn: 'Snap Kyoto Station & Kyoto Tower around sunset (15:30–19:15)',
    targetLat: 34.9875,
    targetLon: 135.7592,
    radiusM: 4_500,
    timeWindow: 'magic',
    jump: { view: 'tower', lat: 34.9875, lon: 135.7592, suggestedHour: 17.2 },
  },
  {
    id: 'arashiyama-snap',
    titleJa: '嵐山・渡月橋スナップ',
    titleEn: 'Arashiyama & Togetsukyo',
    hintJa: '嵐山・渡月橋エリアで1枚撮影',
    hintEn: 'Capture a frame around Arashiyama & Togetsukyo Bridge',
    targetLat: 35.0130,
    targetLon: 135.6777,
    radiusM: 3_800,
    timeWindow: 'any',
    jump: { view: 'togetsukyo', lat: 35.0130, lon: 135.6777 },
  },
  {
    id: 'shijo-night-street',
    titleJa: '四条河原町の夜景',
    titleEn: 'Shijo-Kawaramachi Night',
    hintJa: '四条河原町・祇園の夜 (18:30〜5:00) を撮影',
    hintEn: 'Capture Shijo-Kawaramachi / Gion at night (18:30–5:00)',
    targetLat: 35.0038,
    targetLon: 135.7695,
    radiusM: 3_800,
    timeWindow: 'night',
    jump: { lat: 35.0038, lon: 135.7695, altM: 120, suggestedHour: 20.5 },
  },
  {
    id: 'itami-b787',
    titleJa: '伊丹空港 B787 流し撮り',
    titleEn: 'Itami Airport B787',
    hintJa: 'B787 旅客機モード中、または伊丹空港周辺で撮影',
    hintEn: 'Snap while flying the B787 airliner or near Itami Airport',
    targetLat: 34.7855,
    targetLon: 135.4382,
    radiusM: 9_000,
    timeWindow: 'any',
    matchVehicle: 'airliner',
    jump: { lat: 34.7855, lon: 135.4382, altM: 220 },
  },
  {
    id: 'fuji-vista',
    titleJa: '富士山の絶景',
    titleEn: 'Mt. Fuji Horizon',
    hintJa: '富士山・河口湖エリアの風景を撮影',
    hintEn: 'Capture Mt. Fuji from the Fuji Five Lakes / foothills',
    targetLat: 35.3606,
    targetLon: 138.7274,
    radiusM: 42_000,
    timeWindow: 'any',
    jump: { view: 'fujiUnkai', lat: 35.498, lon: 138.758, suggestedHour: 6.4 },
  },
  {
    id: 'tokyo-bay-skyline',
    titleJa: '東京湾スカイライン',
    titleEn: 'Tokyo Bay Skyline',
    hintJa: 'お台場・東京湾・東京タワー周辺を撮影',
    hintEn: 'Capture Odaiba, Tokyo Bay & Tokyo skyline',
    targetLat: 35.6400,
    targetLon: 139.7650,
    radiusM: 24_000,
    timeWindow: 'any',
    jump: { lat: 35.6295, lon: 139.7745, altM: 220, suggestedHour: 17.6 },
  },
]);

const VALID_QUEST_IDS = new Set(PHOTO_QUESTS.map((q) => q.id));

/** Haversine great-circle distance in metres between two WGS-84 coordinates. */
export function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  if (!Number.isFinite(lat1) || !Number.isFinite(lon1) || !Number.isFinite(lat2) || !Number.isFinite(lon2)) {
    return Infinity;
  }
  const R = 6_371_000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/** Check whether a 24-hour solar clock fits the quest's time window. */
export function matchesQuestTimeWindow(hour: number, window: QuestTimeWindow): boolean {
  if (window === 'any') return true;
  if (!Number.isFinite(hour)) return false;
  const h = ((hour % 24) + 24) % 24;
  if (window === 'morning') return h >= 4.5 && h <= 9.5;
  if (window === 'magic') return h >= 15.5 && h <= 19.25;
  if (window === 'night') return h >= 18.5 || h <= 5.0;
  return true;
}

/** Check whether a single quest matches the capture context. */
export function matchesPhotoQuest(quest: PhotoQuestDef, ctx: PhotoQuestContext): boolean {
  if (!matchesQuestTimeWindow(ctx.hour, quest.timeWindow)) return false;
  if (quest.matchVehicle && ctx.vehicle === quest.matchVehicle) return true;
  if (quest.jump.view && ctx.viewId && ctx.viewId === quest.jump.view) return true;
  const distM = haversineDistanceM(ctx.lat, ctx.lon, quest.targetLat, quest.targetLon);
  return distM <= quest.radiusM;
}

/** Evaluate all quests against a shutter snapshot and return newly completed quest defs. */
export function evaluatePhotoQuests(
  ctx: PhotoQuestContext,
  progress: PhotoQuestProgress,
  nowMs: number = Date.now(),
): { newlyCompleted: PhotoQuestDef[]; progress: PhotoQuestProgress } {
  const nextCompleted: Record<string, number> = { ...progress.completed };
  const newlyCompleted: PhotoQuestDef[] = [];
  const stamp = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();

  for (const q of PHOTO_QUESTS) {
    if (nextCompleted[q.id]) continue;
    if (matchesPhotoQuest(q, ctx)) {
      nextCompleted[q.id] = stamp;
      newlyCompleted.push(q);
    }
  }
  return { newlyCompleted, progress: { completed: nextCompleted } };
}

export function loadPhotoQuestProgress(
  storage?: Pick<Storage, 'getItem'> | null,
): PhotoQuestProgress {
  const store = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage;
  if (!store) return { completed: {} };
  try {
    const raw = store.getItem(PHOTO_QUESTS_STORAGE_KEY);
    if (!raw) return { completed: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.completed || typeof parsed.completed !== 'object') {
      return { completed: {} };
    }
    const completed: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.completed as Record<string, unknown>)) {
      if (VALID_QUEST_IDS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        completed[k] = v;
      }
    }
    return { completed };
  } catch {
    return { completed: {} };
  }
}

export function savePhotoQuestProgress(
  progress: PhotoQuestProgress,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const store = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage;
  if (!store) return;
  try {
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(progress.completed)) {
      if (VALID_QUEST_IDS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        clean[k] = v;
      }
    }
    store.setItem(PHOTO_QUESTS_STORAGE_KEY, JSON.stringify({ completed: clean }));
  } catch {
    // Ignore quota/storage errors.
  }
}

export function resetPhotoQuestProgress(
  storage?: Pick<Storage, 'removeItem'> | null,
): PhotoQuestProgress {
  const store = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage;
  try {
    store?.removeItem(PHOTO_QUESTS_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
  return { completed: {} };
}
