import type { LiveKyotoWeather, WeatherCategory } from '../../lib/jma-weather.ts';

export const OPEN_METEO_FORECAST_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const KYOTO_LAT = 35.0116;
const KYOTO_LON = 135.7681;
const CACHE_TTL_MS = 5 * 60 * 1000;

export interface WmoClassification {
  readonly category: WeatherCategory;
  readonly cloudFraction: number;
  readonly snowIntensity: number;
  readonly summaryJa: string;
  readonly summaryEn: string;
}

/**
 * Map WMO Weather Interpretation Codes (Open-Meteo `current.weather_code`) to the hero sky's
 * 6 canonical weather categories, cloud fraction, snow intensity, and bilingual summaries.
 */
export function classifyWmoWeatherCode(code: number | null | undefined, cloudCoverPct?: number | null): WmoClassification {
  const c = typeof code === 'number' && Number.isFinite(code) ? Math.round(code) : -1;
  const coverFrac =
    typeof cloudCoverPct === 'number' && Number.isFinite(cloudCoverPct)
      ? Math.max(0, Math.min(1, cloudCoverPct / 100))
      : null;

  if (c === 0) {
    return {
      category: 'clear',
      cloudFraction: coverFrac !== null ? Math.min(0.22, coverFrac) : 0.12,
      snowIntensity: 0,
      summaryJa: '快晴',
      summaryEn: 'Clear sky',
    };
  }
  if (c === 1) {
    return {
      category: 'clear',
      cloudFraction: coverFrac !== null ? Math.max(0.12, Math.min(0.32, coverFrac)) : 0.22,
      snowIntensity: 0,
      summaryJa: '晴れ',
      summaryEn: 'Mainly clear',
    };
  }
  if (c === 2) {
    return {
      category: 'partly-cloudy',
      cloudFraction: coverFrac !== null ? Math.max(0.28, Math.min(0.62, coverFrac)) : 0.45,
      snowIntensity: 0,
      summaryJa: '晴れ時々くもり',
      summaryEn: 'Partly cloudy',
    };
  }
  if (c === 3) {
    return {
      category: 'cloudy',
      cloudFraction: coverFrac !== null ? Math.max(0.68, coverFrac) : 0.84,
      snowIntensity: 0,
      summaryJa: 'くもり',
      summaryEn: 'Overcast',
    };
  }
  if (c === 45 || c === 48) {
    return {
      category: 'cloudy',
      cloudFraction: Math.max(0.76, coverFrac ?? 0.82),
      snowIntensity: 0,
      summaryJa: c === 48 ? '着氷霧' : '霧',
      summaryEn: c === 48 ? 'Rime fog' : 'Fog',
    };
  }
  if (c >= 95 && c <= 99) {
    return {
      category: 'storm',
      cloudFraction: Math.max(0.88, coverFrac ?? 0.94),
      snowIntensity: 0,
      summaryJa: c >= 96 ? '雷雨・ひょう' : '雷雨',
      summaryEn: c >= 96 ? 'Thunderstorm with hail' : 'Thunderstorm',
    };
  }
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) {
    const heavy = c === 75 || c === 86;
    const moderate = c === 73 || c === 85;
    return {
      category: 'snow',
      cloudFraction: Math.max(0.78, coverFrac ?? 0.88),
      snowIntensity: heavy ? 0.95 : moderate ? 0.72 : 0.46,
      summaryJa: heavy ? '大雪' : moderate ? '雪' : '小雪',
      summaryEn: heavy ? 'Heavy snow' : moderate ? 'Snow' : 'Light snow',
    };
  }
  if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) {
    const heavy = c === 65 || c === 82;
    const drizzle = c >= 51 && c <= 57;
    return {
      category: 'rain',
      cloudFraction: Math.max(drizzle ? 0.74 : 0.82, coverFrac ?? 0.88),
      snowIntensity: 0,
      summaryJa: heavy ? '強い雨' : drizzle ? '霧雨' : '雨',
      summaryEn: heavy ? 'Heavy rain' : drizzle ? 'Drizzle' : 'Rain',
    };
  }
  return {
    category: 'partly-cloudy',
    cloudFraction: coverFrac ?? 0.42,
    snowIntensity: 0,
    summaryJa: 'おおむね晴れ',
    summaryEn: 'Mostly fair',
  };
}

export function buildOpenMeteoUrl(lat: number, lon: number): string {
  const safeLat = Number.isFinite(lat) ? Math.max(-85, Math.min(85, lat)) : KYOTO_LAT;
  const safeLon = Number.isFinite(lon) ? Math.max(-180, Math.min(180, lon)) : KYOTO_LON;
  const params = new URLSearchParams({
    latitude: safeLat.toFixed(4),
    longitude: safeLon.toFixed(4),
    current: 'temperature_2m,relative_humidity_2m,pressure_msl,precipitation,rain,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m',
    wind_speed_unit: 'ms',
    timezone: 'Asia/Tokyo',
  });
  return `${OPEN_METEO_FORECAST_ENDPOINT}?${params.toString()}`;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function parseOpenMeteoResponse(raw: unknown, now = new Date()): LiveKyotoWeather | null {
  if (!raw || typeof raw !== 'object') return null;
  const cur = (raw as { current?: Record<string, unknown> }).current;
  if (!cur || typeof cur !== 'object') return null;

  const wmoCode = finiteOrNull(cur.weather_code);
  const cloudCover = finiteOrNull(cur.cloud_cover);
  const precip = finiteOrNull(cur.precipitation);
  const snowfallCm = finiteOrNull(cur.snowfall);
  const tempC = finiteOrNull(cur.temperature_2m);
  const humidityPct = finiteOrNull(cur.relative_humidity_2m);
  const pressureHpa = finiteOrNull(cur.pressure_msl);
  const windMs = finiteOrNull(cur.wind_speed_10m);
  const windFromDeg = finiteOrNull(cur.wind_direction_10m);

  // Reject empty `{ current: {} }` responses that carry zero meteorological measurements
  if (
    wmoCode === null &&
    cloudCover === null &&
    precip === null &&
    snowfallCm === null &&
    tempC === null &&
    humidityPct === null &&
    pressureHpa === null &&
    windMs === null
  ) {
    return null;
  }

  const cls = classifyWmoWeatherCode(wmoCode, cloudCover);

  // Override snow intensity smoothly if active snowfall is reported alongside mixed precipitation or cloud cover
  const snowIntensity =
    snowfallCm !== null && snowfallCm > 0
      ? Math.max(cls.snowIntensity, Math.min(1, 0.35 + snowfallCm * 0.45))
      : cls.snowIntensity;
  const promotedToSnow = snowfallCm !== null && snowfallCm > 0 && cls.category !== 'snow' && cls.category !== 'storm';

  return {
    source: 'open-meteo',
    fetchedAt: now.toISOString(),
    observedAt: typeof cur.time === 'string' ? cur.time : null,
    forecastIssuedAt: null,
    weatherCode: wmoCode !== null ? String(Math.round(wmoCode)) : null,
    category: promotedToSnow ? 'snow' : cls.category,
    cloudFraction: cls.cloudFraction,
    snowIntensity,
    tempC,
    humidityPct,
    pressureHpa,
    windMs,
    windFromDeg,
    precip1hMm: precip,
    snowCm: snowfallCm,
    summaryJa: promotedToSnow ? 'みぞれ・雪' : cls.summaryJa,
    summaryEn: promotedToSnow ? 'Snow / Sleet' : cls.summaryEn,
  };
}

interface CacheEntry {
  data: LiveKyotoWeather;
  expiresAt: number;
}

const liveWeatherCache = new Map<string, CacheEntry>();

export function liveWeatherBucketKey(lat: number, lon: number): string {
  const safeLat = Number.isFinite(lat) ? lat : KYOTO_LAT;
  const safeLon = Number.isFinite(lon) ? lon : KYOTO_LON;
  const bLat = Math.round(safeLat * 20) / 20;
  const bLon = Math.round(safeLon * 20) / 20;
  return `${bLat.toFixed(2)},${bLon.toFixed(2)}`;
}

function cacheBucketKey(lat: number, lon: number): string {
  return liveWeatherBucketKey(lat, lon);
}

export function clearLiveWeatherCache(): void {
  liveWeatherCache.clear();
}

export function isInsideKyotoWeatherArea(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat - KYOTO_LAT) <= 0.25 && Math.abs(lon - KYOTO_LON) <= 0.25;
}

export interface FetchLiveWeatherOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  bypassCache?: boolean;
}

/**
 * Fetch real-time live weather for any coordinate in Japan:
 * - Uses 5-minute spatial-bucketed cache (~5 km buckets) to avoid redundant network hits.
 * - Inside Kyoto basin, tries the JMA `/api/kyoto-weather.json` endpoint first and automatically
 *   falls back to zero-API-key Open-Meteo CORS if unavailable.
 * - Outside Kyoto (Tokyo, Osaka, Sapporo, Okinawa, Mt. Fuji, etc.), fetches Open-Meteo directly
 *   at the active camera's `(lat, lon)`.
 */
export async function fetchLiveLocalWeather(
  lat: number,
  lon: number,
  opts?: FetchLiveWeatherOptions,
): Promise<LiveKyotoWeather> {
  const safeLat = Number.isFinite(lat) ? lat : KYOTO_LAT;
  const safeLon = Number.isFinite(lon) ? lon : KYOTO_LON;
  const nowMs = opts?.nowMs ?? Date.now();
  const key = cacheBucketKey(safeLat, safeLon);

  if (!opts?.bypassCache) {
    const cached = liveWeatherCache.get(key);
    if (cached && cached.expiresAt > nowMs) {
      return cached.data;
    }
  }

  const doFetch = opts?.fetchImpl ?? fetch;

  // 1. Inside Kyoto basin: prefer official JMA endpoint when deployed, fall back seamlessly to Open-Meteo
  if (isInsideKyotoWeatherArea(safeLat, safeLon)) {
    try {
      const res = await doFetch('/api/kyoto-weather.json', { signal: opts?.signal });
      if (res.ok) {
        const jma = (await res.json()) as LiveKyotoWeather;
        if (jma && (jma.source === 'jma' || jma.source === 'open-meteo') && jma.category) {
          liveWeatherCache.set(key, { data: jma, expiresAt: nowMs + CACHE_TTL_MS });
          return jma;
        }
      }
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
    }
  }

  // 2. Open-Meteo free CORS real-time local forecast (zero API key, works everywhere in Japan)
  const url = buildOpenMeteoUrl(safeLat, safeLon);
  const res = await doFetch(url, { signal: opts?.signal });
  if (!res.ok) {
    throw new Error(`Open-Meteo HTTP ${res.status}`);
  }
  const parsed = parseOpenMeteoResponse(await res.json(), new Date(nowMs));
  if (!parsed) {
    throw new Error('Invalid Open-Meteo payload');
  }
  liveWeatherCache.set(key, { data: parsed, expiresAt: nowMs + CACHE_TTL_MS });
  return parsed;
}
