export type WeatherCategory = 'clear' | 'partly-cloudy' | 'cloudy' | 'rain' | 'snow' | 'storm';

export interface LiveKyotoWeather {
  source: 'jma' | 'open-meteo';
  fetchedAt: string;
  observedAt: string | null;
  forecastIssuedAt: string | null;
  weatherCode: string | null;
  category: WeatherCategory;
  cloudFraction: number;
  snowIntensity: number;
  tempC: number | null;
  humidityPct: number | null;
  pressureHpa?: number | null;
  windMs: number | null;
  windFromDeg: number | null;
  precip1hMm: number | null;
  snowCm: number | null;
  summaryJa: string;
  summaryEn: string;
}

export interface JmaForecastSummary {
  areaName: string;
  reportDatetime: string;
  weatherCode: string;
  weatherTextJa: string;
}

export interface JmaAmedasObservation {
  observedAt: string;
  tempC: number | null;
  humidityPct: number | null;
  pressureHpa?: number | null;
  windMs: number | null;
  windFromDeg: number | null;
  precip1hMm: number | null;
  snowCm: number | null;
}

export const JMA_KYOTO_FORECAST_URL = 'https://www.jma.go.jp/bosai/forecast/data/forecast/260000.json';
export const JMA_AMEDAS_LATEST_URL = 'https://www.jma.go.jp/bosai/amedas/data/latest_time.txt';
export const JMA_KYOTO_AREA_CODE = '260010';
export const JMA_KYOTO_STATION_ID = '61286';

const JMA_STORM_CODES = new Set(['108', '119', '140', '208', '219', '240', '306', '308', '350']);
const JMA_SNOW_CODES = new Set([
  '104', '105', '106', '107', '115', '116', '117', '160', '170', '181',
  '204', '205', '206', '207', '215', '216', '217', '260', '270', '281',
  '303', '304', '309', '314', '315', '317', '322', '326', '327', '340', '361', '371',
]);
const JMA_CLEAR_CODES = new Set(['100', '123', '124', '130', '131']);
const JMA_PARTLY_CLOUDY_CODES = new Set(['101', '110', '111', '120', '121', '132']);
const JMA_MOSTLY_CLOUDY_CODES = new Set(['201', '210', '211', '223']);
const JMA_OVERCAST_CODES = new Set(['200', '209', '231']);

const MAX_JMA_BYTES = 512 * 1024;
const JMA_TIMEOUT_MS = 6000;
const AMEDAS_URL_RE = /^https:\/\/www\.jma\.go\.jp\/bosai\/amedas\/data\/point\/61286\/\d{8}_(00|03|06|09|12|15|18|21)\.json$/;

export function classifyJmaWeatherCode(code: string | null | undefined): {
  category: WeatherCategory;
  cloudFraction: number;
  summaryJa: string;
  summaryEn: string;
  snowHint: number;
} {
  const c = String(code ?? '').trim();
  if (!/^\d{3}$/.test(c)) {
    return { category: 'partly-cloudy', cloudFraction: 0.42, summaryJa: 'おおむね晴れ', summaryEn: 'Mostly fair', snowHint: 0 };
  }
  if (JMA_STORM_CODES.has(c)) {
    return { category: 'storm', cloudFraction: 0.92, summaryJa: '雷雨', summaryEn: 'Thunderstorms', snowHint: 0 };
  }
  if (c.startsWith('4')) {
    return {
      category: 'snow',
      cloudFraction: c === '400' ? 0.9 : 0.8,
      summaryJa: c === '400' ? '雪' : '雪・晴れ間',
      summaryEn: c === '400' ? 'Snow' : 'Snow showers',
      snowHint: 0.9,
    };
  }
  if (JMA_SNOW_CODES.has(c)) {
    const first = c[0];
    return {
      category: 'snow',
      cloudFraction: 0.82,
      summaryJa: first === '3' ? 'みぞれ・雪' : first === '2' ? 'くもり時々雪' : '晴時々雪',
      summaryEn: first === '3' ? 'Rain or snow' : first === '2' ? 'Cloudy with snow' : 'Sunny intervals with snow',
      snowHint: first === '3' ? 0.65 : first === '2' ? 0.48 : 0.35,
    };
  }
  if (JMA_CLEAR_CODES.has(c)) {
    return { category: 'clear', cloudFraction: 0.16, summaryJa: '晴れ', summaryEn: 'Clear', snowHint: 0 };
  }
  if (JMA_PARTLY_CLOUDY_CODES.has(c)) {
    return { category: 'partly-cloudy', cloudFraction: 0.42, summaryJa: '晴れ時々くもり', summaryEn: 'Partly cloudy', snowHint: 0 };
  }
  if (JMA_MOSTLY_CLOUDY_CODES.has(c)) {
    return { category: 'cloudy', cloudFraction: 0.62, summaryJa: 'くもり時々晴', summaryEn: 'Mostly cloudy', snowHint: 0 };
  }
  if (JMA_OVERCAST_CODES.has(c)) {
    return { category: 'cloudy', cloudFraction: 0.78, summaryJa: 'くもり', summaryEn: 'Overcast', snowHint: 0 };
  }
  if (c.startsWith('1')) {
    return { category: 'rain', cloudFraction: 0.68, summaryJa: '晴時々雨', summaryEn: 'Sunny with brief rain', snowHint: 0 };
  }
  if (c.startsWith('2')) {
    return { category: 'rain', cloudFraction: 0.82, summaryJa: 'くもり時々雨', summaryEn: 'Cloudy with rain', snowHint: 0 };
  }
  if (c.startsWith('3')) {
    return { category: 'rain', cloudFraction: 0.88, summaryJa: '雨', summaryEn: 'Rain', snowHint: 0 };
  }
  return { category: 'partly-cloudy', cloudFraction: 0.42, summaryJa: 'おおむね晴れ', summaryEn: 'Mostly fair', snowHint: 0 };
}

/** Build the 3-hour JST AMeDAS point archive URL for station 61286 from `latest_time.txt`. */
export function amedasPointUrlFromLatest(latestText: string): string | null {
  const ms = Date.parse(latestText.trim());
  if (!Number.isFinite(ms)) return null;
  const jst = new Date(ms + 9 * 3600_000);
  const yyyy = String(jst.getUTCFullYear()).padStart(4, '0');
  const mm = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(jst.getUTCDate()).padStart(2, '0');
  const hh = String(Math.floor(jst.getUTCHours() / 3) * 3).padStart(2, '0');
  const url = `https://www.jma.go.jp/bosai/amedas/data/point/${JMA_KYOTO_STATION_ID}/${yyyy}${mm}${dd}_${hh}.json`;
  return AMEDAS_URL_RE.test(url) ? url : null;
}

export function parseJmaForecast(raw: unknown): JmaForecastSummary | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const report = raw[0] as {
    reportDatetime?: unknown;
    timeSeries?: { areas?: { area?: { code?: unknown; name?: unknown }; weatherCodes?: unknown[]; weathers?: unknown[] }[] }[];
  } | null;
  if (!report || !Array.isArray(report.timeSeries)) return null;
  for (const ts of report.timeSeries) {
    if (!Array.isArray(ts?.areas)) continue;
    const withCodes = ts.areas.filter((a) => Array.isArray(a?.weatherCodes) && a.weatherCodes.length > 0);
    if (withCodes.length === 0) continue;
    const area = withCodes.find((a) => String(a.area?.code ?? '') === JMA_KYOTO_AREA_CODE) ?? withCodes[0];
    const code = String(area.weatherCodes?.[0] ?? '').trim();
    if (!/^\d{3}$/.test(code)) continue;
    const textRaw = typeof area.weathers?.[0] === 'string' ? area.weathers[0] : '';
    return {
      areaName: typeof area.area?.name === 'string' ? area.area.name : '京都府南部',
      reportDatetime: typeof report.reportDatetime === 'string' ? report.reportDatetime : '',
      weatherCode: code,
      weatherTextJa: textRaw.replace(/\s+/g, ' ').trim(),
    };
  }
  return null;
}

function readQualityZero(entry: unknown): number | null {
  if (!Array.isArray(entry) || entry.length < 2) return null;
  const val = entry[0], qc = entry[1];
  if (qc !== 0 || typeof val !== 'number' || !Number.isFinite(val)) return null;
  return val;
}

function formatAmedasTimestamp(key: string): string {
  const y = key.slice(0, 4), m = key.slice(4, 6), d = key.slice(6, 8);
  const hh = key.slice(8, 10), mm = key.slice(10, 12), ss = key.slice(12, 14);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+09:00`;
}

export function parseJmaAmedasPoint(raw: unknown): JmaAmedasObservation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([k, v]) => /^\d{14}$/.test(k) && v && typeof v === 'object' && !Array.isArray(v))
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const [tsKey, row] = entries[i] as [string, Record<string, unknown>];
    const tempC = readQualityZero(row.temp);
    const humidityPct = readQualityZero(row.humidity);
    const pressureHpa = readQualityZero(row.normalPressure) ?? readQualityZero(row.pressure);
    const windMs = readQualityZero(row.wind);
    const dirCode = readQualityZero(row.windDirection);
    const precip1hMm = readQualityZero(row.precipitation1h);
    const snowCm = readQualityZero(row.snow);
    if (
      tempC === null &&
      humidityPct === null &&
      pressureHpa === null &&
      windMs === null &&
      precip1hMm === null &&
      snowCm === null
    ) {
      continue;
    }
    const windFromDeg = dirCode !== null && dirCode >= 1 && dirCode <= 16 ? (dirCode % 16) * 22.5 : null;
    return {
      observedAt: formatAmedasTimestamp(tsKey),
      tempC,
      humidityPct,
      pressureHpa,
      windMs,
      windFromDeg,
      precip1hMm,
      snowCm,
    };
  }
  return null;
}

export function buildLiveKyotoWeather(
  forecast: JmaForecastSummary | null,
  amedas: JmaAmedasObservation | null,
  now = new Date(),
): LiveKyotoWeather {
  if (!forecast && !amedas) throw new Error('No JMA weather data available');
  const cls = classifyJmaWeatherCode(forecast?.weatherCode);
  let category: WeatherCategory = cls.category;
  let cloudFraction = cls.cloudFraction;
  let snowIntensity = cls.snowHint;
  let summaryJa = cls.summaryJa;
  let summaryEn = cls.summaryEn;

  if (!forecast && amedas) {
    if (amedas.snowCm !== null && amedas.snowCm > 0) {
      category = 'snow'; cloudFraction = 0.85; summaryJa = '雪'; summaryEn = 'Snow';
    } else if (amedas.precip1hMm !== null && amedas.precip1hMm >= 1) {
      category = 'rain'; cloudFraction = 0.86; summaryJa = '雨'; summaryEn = 'Rain';
    } else {
      category = 'partly-cloudy'; cloudFraction = 0.42; summaryJa = '京都観測値'; summaryEn = 'Observed in Kyoto';
    }
  }

  if (amedas?.snowCm !== null && amedas?.snowCm !== undefined && amedas.snowCm > 0) {
    category = 'snow';
    snowIntensity = Math.max(snowIntensity, Math.min(1, 0.4 + amedas.snowCm / 15));
    cloudFraction = Math.max(cloudFraction, 0.78);
    if (!summaryEn.includes('Snow') && !summaryEn.includes('snow')) {
      summaryJa = `${summaryJa}・積雪`;
      summaryEn = `${summaryEn} (Snow cover)`;
    }
  } else {
    if (amedas?.snowCm === 0 && category === 'snow') {
      snowIntensity = snowIntensity >= 0.7 ? 0.18 : 0;
    }
    if (amedas?.precip1hMm !== null && amedas?.precip1hMm !== undefined && amedas.precip1hMm >= 1) {
      if (category === 'clear' || category === 'partly-cloudy' || category === 'cloudy') {
        category = 'rain';
        cloudFraction = Math.max(cloudFraction, 0.84);
        summaryJa = '雨';
        summaryEn = 'Rain';
      }
    }
  }

  return {
    source: 'jma',
    fetchedAt: now.toISOString(),
    observedAt: amedas?.observedAt ?? null,
    forecastIssuedAt: forecast?.reportDatetime || null,
    weatherCode: forecast?.weatherCode ?? null,
    category,
    cloudFraction,
    snowIntensity,
    tempC: amedas?.tempC ?? null,
    humidityPct: amedas?.humidityPct ?? null,
    pressureHpa: amedas?.pressureHpa ?? null,
    windMs: amedas?.windMs ?? null,
    windFromDeg: amedas?.windFromDeg ?? null,
    precip1hMm: amedas?.precip1hMm ?? null,
    snowCm: amedas?.snowCm ?? null,
    summaryJa,
    summaryEn,
  };
}

async function readBoundedText(url: string, request: typeof fetch, signal: AbortSignal): Promise<string> {
  const res = await request(url, { signal, redirect: 'error' });
  if (!res.ok) throw new Error(`JMA HTTP ${res.status}`);
  if (!res.body) return (await res.text()).slice(0, MAX_JMA_BYTES);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JMA_BYTES) throw new Error('JMA response exceeds limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/** Fixed official JMA endpoints only; degrades gracefully when one feed is delayed. */
export async function fetchLiveKyotoWeather(
  request: typeof fetch = fetch,
  now = new Date(),
): Promise<LiveKyotoWeather> {
  const deadline = AbortSignal.timeout(JMA_TIMEOUT_MS);
  const [forecastRes, amedasRes] = await Promise.allSettled([
    readBoundedText(JMA_KYOTO_FORECAST_URL, request, deadline).then((t) => parseJmaForecast(JSON.parse(t))),
    readBoundedText(JMA_AMEDAS_LATEST_URL, request, deadline).then(async (latest) => {
      const pointUrl = amedasPointUrlFromLatest(latest);
      if (!pointUrl) return null;
      const pointText = await readBoundedText(pointUrl, request, deadline);
      return parseJmaAmedasPoint(JSON.parse(pointText));
    }),
  ]);
  const forecast = forecastRes.status === 'fulfilled' ? forecastRes.value : null;
  const amedas = amedasRes.status === 'fulfilled' ? amedasRes.value : null;
  return buildLiveKyotoWeather(forecast, amedas, now);
}
