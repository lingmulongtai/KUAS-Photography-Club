import { rng } from './util.ts';
import type { Climate } from './seasons.ts';
import type { CloudWeather } from './cloud-weather.ts';
import type { LiveKyotoWeather, WeatherCategory } from '../../lib/jma-weather.ts';

/** Matches `WEATHER_SCALE` in `env.ts` (weather-map units per metre) without importing Three.js/WebGL. */
export const WEATHER_SCALE = 0.00011;

const MIN_PRESSURE_HPA = 985;
const MAX_PRESSURE_HPA = 1038;
const MIN_HUMIDITY_PCT = 20;
const MAX_HUMIDITY_PCT = 98;
const MIN_WIND_MS = 0;
const MAX_WIND_MS = 30;

const TWO_PI = Math.PI * 2;
const ROSSBY_W1 = TWO_PI / (36 * 3600);
const ROSSBY_W2 = TWO_PI / (16 * 3600);

const COMPASS_JA = [
  '北', '北北東', '北東', '東北東',
  '東', '東南東', '南東', '南南東',
  '南', '南南西', '南西', '西南西',
  '西', '西北西', '北西', '北北西',
] as const;

const COMPASS_EN = [
  'N', 'NNE', 'NE', 'ENE',
  'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW',
  'W', 'WNW', 'NW', 'NNW',
] as const;

const CLIMATE_BASE: Record<Climate, { pressure: number; humidity: number; windMs: number; windFromDeg: number }> = {
  spring: { pressure: 1015.5, humidity: 60, windMs: 2.8, windFromDeg: 268 },
  summer: { pressure: 1009.5, humidity: 73, windMs: 2.1, windFromDeg: 225 },
  autumn: { pressure: 1017.5, humidity: 62, windMs: 2.6, windFromDeg: 282 },
  winter: { pressure: 1020.5, humidity: 64, windMs: 3.9, windFromDeg: 298 },
};

const CATEGORY_BASE: Record<WeatherCategory, { pressure: number; humidity: number; windMs: number }> = {
  clear: { pressure: 1021.0, humidity: 48, windMs: 2.2 },
  'partly-cloudy': { pressure: 1016.0, humidity: 58, windMs: 2.6 },
  cloudy: { pressure: 1011.5, humidity: 71, windMs: 3.1 },
  rain: { pressure: 1004.5, humidity: 87, windMs: 4.4 },
  snow: { pressure: 1009.0, humidity: 84, windMs: 4.6 },
  storm: { pressure: 996.5, humidity: 92, windMs: 7.4 },
};

export interface AtmosphereOverride {
  pressureHpa?: number | null;
  humidityPct?: number | null;
  windMs?: number | null;
  windFromDeg?: number | null;
}

export interface AtmosphereStepInput {
  cloudSeconds: number;
  jstMinutes: number;
  climate: Climate;
  category: WeatherCategory | null;
  baseWeather: CloudWeather;
  liveWeather: LiveKyotoWeather | null;
  reducedMotion?: boolean;
}

export interface AtmosphereSlabDelta {
  baseOffsetM: number;
  depthScale: number;
  coverDelta: number;
  clearDelta: number;
  cirrusDelta: number;
  altoDelta: number;
}

export interface AtmosphereSnapshot {
  pressureHpa: number;
  pressureTrendHpaPerHr: number;
  humidityPct: number;
  windMs: number;
  windFromDeg: number;
  windVec: readonly [number, number];
  windDir: readonly [number, number];
  windOffset: readonly [number, number];
  convectPhase: number;
  thermo: readonly [number, number, number, number];
  slab: AtmosphereSlabDelta;
  isManual: boolean;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return value < lo ? lo : value > hi ? hi : value;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function wrapDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const m = ((deg % 360) + 360) % 360;
  return m === 360 ? 0 : m;
}

function cleanZero(v: number): number {
  return v === 0 ? 0 : v;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 16-point meteorological compass label from wind FROM bearing (0° = North, 90° = East, 180° = South, 270° = West). */
export function compassLabel(deg: number, en: boolean): string {
  const norm = wrapDeg(deg);
  const idx = Math.floor((norm + 11.25) / 22.5) % 16;
  return en ? COMPASS_EN[idx] : COMPASS_JA[idx];
}

/** Concise one-line atmospheric telemetry summary in Japanese or English. */
export function formatAtmosphereSummary(snap: AtmosphereSnapshot, en: boolean): string {
  const pressure = Number.isFinite(snap.pressureHpa) ? Math.round(snap.pressureHpa) : 1013;
  const humidity = Number.isFinite(snap.humidityPct) ? Math.round(snap.humidityPct) : 60;
  const wind = Number.isFinite(snap.windMs) ? Math.max(0, snap.windMs).toFixed(1) : '0.0';
  const dir = compassLabel(snap.windFromDeg, en);
  return en
    ? `${pressure} hPa · ${humidity}% · ${dir} ${wind}m/s`
    : `${pressure} hPa · 湿度 ${humidity}% · ${dir} ${wind}m/s`;
}

interface InternalOverride {
  pressureHpa: number | null;
  humidityPct: number | null;
  windMs: number | null;
  windFromDeg: number | null;
}

export function createAtmosphereSim(seed: number) {
  const random = rng(Number.isFinite(seed) ? Math.trunc(seed) : 1);
  const pPhase1 = random() * TWO_PI;
  const pPhase2 = random() * TWO_PI;
  const wPhase1 = random() * TWO_PI;
  const wPhase2 = random() * TWO_PI;
  const wPhase3 = random() * TWO_PI;
  const dPhase1 = random() * TWO_PI;
  const dPhase2 = random() * TWO_PI;
  const mPhase1 = random() * TWO_PI;

  let initialized = false;
  let prevCloudSeconds = 0;
  let windOffsetX = 0;
  let windOffsetZ = 0;
  let convectPhase = 0;
  let prevWindVecX = 0;
  let prevWindVecZ = 0;
  let prevConvectRate = 1;
  let overrideChanged = false;

  const override: InternalOverride = {
    pressureHpa: null,
    humidityPct: null,
    windMs: null,
    windFromDeg: null,
  };

  function setOverride(next: AtmosphereOverride | null): void {
    overrideChanged = true;
    if (next === null) {
      override.pressureHpa = null;
      override.humidityPct = null;
      override.windMs = null;
      override.windFromDeg = null;
      return;
    }
    if (next.pressureHpa !== undefined) {
      const v = finiteNumber(next.pressureHpa);
      override.pressureHpa = v === null ? null : clamp(v, MIN_PRESSURE_HPA, MAX_PRESSURE_HPA);
    }
    if (next.humidityPct !== undefined) {
      const v = finiteNumber(next.humidityPct);
      override.humidityPct = v === null ? null : clamp(v, MIN_HUMIDITY_PCT, MAX_HUMIDITY_PCT);
    }
    if (next.windMs !== undefined) {
      const v = finiteNumber(next.windMs);
      override.windMs = v === null ? null : clamp(v, MIN_WIND_MS, MAX_WIND_MS);
    }
    if (next.windFromDeg !== undefined) {
      const v = finiteNumber(next.windFromDeg);
      override.windFromDeg = v === null ? null : wrapDeg(v);
    }
  }

  function getOverride(): Readonly<AtmosphereOverride> {
    return {
      pressureHpa: override.pressureHpa,
      humidityPct: override.humidityPct,
      windMs: override.windMs,
      windFromDeg: override.windFromDeg,
    };
  }

  function resetDisplacement(): void {
    initialized = false;
    windOffsetX = 0;
    windOffsetZ = 0;
    convectPhase = 0;
    prevWindVecX = 0;
    prevWindVecZ = 0;
    prevConvectRate = 1;
    overrideChanged = false;
  }

  function step(input: AtmosphereStepInput): AtmosphereSnapshot {
    const safeCloudSeconds = Number.isFinite(input.cloudSeconds) ? input.cloudSeconds : prevCloudSeconds;
    const safeJstMinutes = Number.isFinite(input.jstMinutes) ? input.jstMinutes : 720;
    const jstHour = ((((safeJstMinutes % 1440) + 1440) % 1440) / 60);
    const reducedMotion = Boolean(input.reducedMotion);

    const clim = CLIMATE_BASE[input.climate] ?? CLIMATE_BASE.spring;
    const activeCategory = input.category ?? input.liveWeather?.category ?? null;
    const cat = activeCategory ? CATEGORY_BASE[activeCategory] ?? null : null;
    const live = input.liveWeather;

    // 1. Synoptic Rossby pressure wave (±6.0 hPa) + semi-diurnal barometric tide (±0.9 hPa peaking 10:00/22:00 JST)
    const livePressure = finiteNumber(live?.pressureHpa);
    let pressureAnchor = cat ? cat.pressure * 0.78 + clim.pressure * 0.22 : clim.pressure;
    if (!cat && input.baseWeather) {
      // Subtle character cue in auto seasonal mode (cumulonimbus slightly lower, fair slightly higher)
      if (input.baseWeather.style === 4) pressureAnchor -= 3.2;
      else if (input.baseWeather.style === 3) pressureAnchor -= 1.6;
      else if (input.baseWeather.style === 1) pressureAnchor += 2.2;
    }

    let pressureHpa: number;
    let pressureTrendHpaPerHr: number;
    if (override.pressureHpa !== null) {
      pressureHpa = override.pressureHpa;
      pressureTrendHpaPerHr = 0;
    } else {
      const hasLivePressure = livePressure !== null;
      const baseP = hasLivePressure ? livePressure : pressureAnchor;
      const rossbyScale = hasLivePressure ? 0.25 : 1.0;
      const tideScale = hasLivePressure ? 0.40 : 1.0;
      const ph1 = hasLivePressure ? 0 : pPhase1;
      const ph2 = hasLivePressure ? 0 : pPhase2;

      const rossbyWave =
        rossbyScale * (4.2 * Math.sin(ROSSBY_W1 * safeCloudSeconds + ph1) + 1.8 * Math.sin(ROSSBY_W2 * safeCloudSeconds + ph2));
      const tideAngle = (TWO_PI * (jstHour - 10)) / 12;
      const tideWave = 0.9 * tideScale * Math.cos(tideAngle);

      const rawPressure = baseP + rossbyWave + tideWave;
      pressureHpa = clamp(rawPressure, MIN_PRESSURE_HPA, MAX_PRESSURE_HPA);

      const dRossbyDt =
        rossbyScale *
        (4.2 * ROSSBY_W1 * Math.cos(ROSSBY_W1 * safeCloudSeconds + ph1) +
          1.8 * ROSSBY_W2 * Math.cos(ROSSBY_W2 * safeCloudSeconds + ph2));
      const dTideDt = -0.9 * tideScale * (TWO_PI / (12 * 3600)) * Math.sin(tideAngle);
      let rawTrend = (dRossbyDt + dTideDt) * 3600;
      if ((rawPressure <= MIN_PRESSURE_HPA && rawTrend < 0) || (rawPressure >= MAX_PRESSURE_HPA && rawTrend > 0)) {
        rawTrend = 0;
      }
      pressureTrendHpaPerHr = Number.isFinite(rawTrend) ? rawTrend : 0;
    }

    // 2. Relative humidity ([20, 98]%) with diurnal dawn/afternoon swing & inverse synoptic pressure coupling
    const dawnBell = Math.exp(-Math.pow(Math.sin(((jstHour - 5.5) * Math.PI) / 24) / 0.36, 2));
    const aftBell = Math.exp(-Math.pow(Math.sin(((jstHour - 14.5) * Math.PI) / 24) / 0.40, 2));
    const diurnalHumidity = 9.0 * dawnBell - 8.0 * aftBell;

    let humidityPct: number;
    if (override.humidityPct !== null) {
      humidityPct = override.humidityPct;
    } else {
      const liveHumidity = finiteNumber(live?.humidityPct);
      const humAnchor = liveHumidity !== null
        ? liveHumidity
        : cat
          ? cat.humidity * 0.8 + clim.humidity * 0.2
          : clim.humidity;
      const pressureRef = liveHumidity !== null && livePressure !== null ? livePressure : 1014;
      const diurnalScale = liveHumidity !== null ? 0.35 : 1.0;
      const slowMoisture = liveHumidity !== null ? 0 : 2.4 * Math.sin(safeCloudSeconds * (TWO_PI / 18000) + mPhase1);
      const pressureCoupling = -(pressureHpa - pressureRef) * 0.72;
      humidityPct = clamp(
        humAnchor + diurnalHumidity * diurnalScale + pressureCoupling + slowMoisture,
        MIN_HUMIDITY_PCT,
        MAX_HUMIDITY_PCT,
      );
    }

    // 3. Dynamic wind speed (m/s) & meteorological FROM bearing (0..360 deg)
    const rawBwX = input.baseWeather?.wind?.[0];
    const rawBwZ = input.baseWeather?.wind?.[1];
    const bwValid =
      typeof rawBwX === 'number' &&
      typeof rawBwZ === 'number' &&
      Number.isFinite(rawBwX) &&
      Number.isFinite(rawBwZ) &&
      Math.hypot(rawBwX, rawBwZ) > 1e-7;
    const bwSpeedMs = bwValid ? Math.hypot(rawBwX, rawBwZ) / WEATHER_SCALE : clim.windMs;
    const bwFromDeg = bwValid ? wrapDeg((Math.atan2(rawBwX, -rawBwZ) * 180) / Math.PI + 180) : clim.windFromDeg;

    const liveWindMs = finiteNumber(live?.windMs);
    const liveWindFromDeg = finiteNumber(live?.windFromDeg);
    const baseSpeedMs = liveWindMs !== null ? clamp(liveWindMs, 0, 25) : bwSpeedMs;
    const baseFromDeg = liveWindFromDeg !== null ? wrapDeg(liveWindFromDeg) : bwFromDeg;

    const sunLift = Math.cos(((jstHour - 13.25) / 24) * TWO_PI);
    const diurnalThermal = smoothstep(-0.08, 0.82, sunLift);

    let windMs: number;
    if (override.windMs !== null) {
      windMs = override.windMs;
    } else {
      const pressureDeficit = 1014 - pressureHpa;
      const pressureWindBoost = pressureDeficit > 0 ? pressureDeficit * 0.16 : pressureDeficit * 0.055;
      const gradientBoost = Math.min(1.6, Math.abs(pressureTrendHpaPerHr) * 0.45);
      const diurnalMix = (diurnalThermal - 0.35) * 0.55;
      const breezeRaw = reducedMotion
        ? 0
        : 0.22 * Math.sin(safeCloudSeconds * (TWO_PI / 85) + wPhase1) +
          0.18 * Math.sin(safeCloudSeconds * (TWO_PI / 210) + wPhase2) +
          0.14 * Math.sin(safeCloudSeconds * (TWO_PI / 540) + wPhase3);
      const breezeScale = 0.45 + 0.55 * clamp(baseSpeedMs / 4.0, 0, 1.5);
      windMs = clamp(
        baseSpeedMs + pressureWindBoost + gradientBoost + diurnalMix + breezeRaw * breezeScale,
        0.25,
        25,
      );
    }

    let windFromDeg: number;
    if (override.windFromDeg !== null) {
      windFromDeg = override.windFromDeg;
    } else {
      // Backing SW ahead of lows (pressure < 1014 or falling), veering WNW under highs
      const synopticVeerDeg = clamp(
        (pressureHpa - 1014) * 1.4 + clamp(pressureTrendHpaPerHr * 4.5, -12, 12),
        -32,
        28,
      );
      // Kyoto basin diurnal mountain-valley shift (katabatic drainage dawn vs valley breeze afternoon)
      const valleyShiftDeg = 10.0 * Math.cos(((jstHour - 3.5) / 24) * TWO_PI);
      const dirMeanderDeg = reducedMotion
        ? 0
        : 5.5 * Math.sin(safeCloudSeconds * (TWO_PI / 420) + dPhase1) +
          3.5 * Math.sin(safeCloudSeconds * (TWO_PI / 980) + dPhase2);
      const liveDirScale = liveWindFromDeg !== null ? 0.35 : 1.0;
      windFromDeg = wrapDeg(baseFromDeg + (synopticVeerDeg + valleyShiftDeg + dirMeanderDeg) * liveDirScale);
    }

    const towardRad = (wrapDeg(windFromDeg + 180) * Math.PI) / 180;
    const rawDirX = Math.sin(towardRad);
    const rawDirZ = -Math.cos(towardRad);
    const dirValid = Number.isFinite(rawDirX) && Number.isFinite(rawDirZ) && Math.hypot(rawDirX, rawDirZ) > 1e-6;
    const windDirX = cleanZero(dirValid ? rawDirX : 1);
    const windDirZ = cleanZero(dirValid ? rawDirZ : 0);
    const windSpeedMap = windMs * WEATHER_SCALE;
    const windVecX = cleanZero(windDirX * windSpeedMap);
    const windVecZ = cleanZero(windDirZ * windSpeedMap);

    // 4. Thermodynamics & slab geometry deltas
    const pressureNorm = clamp((pressureHpa - 1013.25) / 18, -1, 1);
    const humNorm = clamp((humidityPct - 25) / 70, 0, 1);

    const formationBias = clamp(
      (humNorm - 0.50) * 1.35 - pressureNorm * 0.75 + (diurnalThermal - 0.35) * 0.25,
      -1,
      1,
    );
    const verticalGrowth = clamp(
      0.84 - pressureNorm * 0.42 + (humNorm - 0.45) * 0.38 + (diurnalThermal - 0.30) * 0.18,
      0.26,
      1.28,
    );
    const evapRate = clamp((1 - humNorm) * 0.72 + Math.max(0, pressureNorm) * 0.42, 0, 1);
    const windSpeedNorm = clamp(windMs / 10, 0, 1);

    const slab: AtmosphereSlabDelta = {
      baseOffsetM: clamp(-(humNorm - 0.50) * 420 + pressureNorm * 190, -340, 360),
      depthScale: clamp(1.0 - pressureNorm * 0.36 + (humNorm - 0.45) * 0.32 + (diurnalThermal - 0.35) * 0.14, 0.58, 1.55),
      coverDelta: clamp(formationBias * 0.16, -0.22, 0.18),
      clearDelta: clamp(-formationBias * 0.24, -0.28, 0.28),
      cirrusDelta: clamp(-pressureNorm * 0.22 + (humNorm - 0.45) * 0.14, -0.20, 0.32),
      altoDelta: clamp(-pressureNorm * 0.18 + (humNorm - 0.50) * 0.18, -0.18, 0.26),
    };

    // 5. Independent convective evolution clock (0.45..2.35 rate driven by instability, independent of horizontal wind)
    const instability =
      Math.max(0, -pressureNorm) * 0.65 +
      humNorm * 0.55 +
      diurnalThermal * 0.55 +
      Math.max(0, formationBias) * 0.35;
    const convectRate = clamp(0.45 + instability * 0.95, 0.45, 2.35);

    // 6. Incremental wind displacement & convective phase integration (zero jump on init or wind change, exact scrub reversal)
    if (!initialized) {
      initialized = true;
      prevCloudSeconds = safeCloudSeconds;
      windOffsetX = 0;
      windOffsetZ = 0;
      convectPhase = 0;
      prevWindVecX = windVecX;
      prevWindVecZ = windVecZ;
      prevConvectRate = convectRate;
      overrideChanged = false;
    } else {
      const rawDelta = safeCloudSeconds - prevCloudSeconds;
      const dSec = Number.isFinite(rawDelta) ? rawDelta : 0;
      prevCloudSeconds = safeCloudSeconds;
      if (dSec !== 0) {
        const effVx = overrideChanged ? windVecX : 0.5 * (prevWindVecX + windVecX);
        const effVz = overrideChanged ? windVecZ : 0.5 * (prevWindVecZ + windVecZ);
        const effConv = overrideChanged ? convectRate : 0.5 * (prevConvectRate + convectRate);
        windOffsetX = cleanZero(windOffsetX + effVx * dSec);
        windOffsetZ = cleanZero(windOffsetZ + effVz * dSec);
        convectPhase = cleanZero(convectPhase + dSec * effConv);
      }
      prevWindVecX = windVecX;
      prevWindVecZ = windVecZ;
      prevConvectRate = convectRate;
      overrideChanged = false;
    }

    const isManual =
      override.pressureHpa !== null ||
      override.humidityPct !== null ||
      override.windMs !== null ||
      override.windFromDeg !== null;

    return {
      pressureHpa,
      pressureTrendHpaPerHr: cleanZero(pressureTrendHpaPerHr),
      humidityPct,
      windMs,
      windFromDeg,
      windVec: [windVecX, windVecZ] as const,
      windDir: [windDirX, windDirZ] as const,
      windOffset: [windOffsetX, windOffsetZ] as const,
      convectPhase,
      thermo: [formationBias, verticalGrowth, evapRate, windSpeedNorm] as const,
      slab,
      isManual,
    };
  }

  return {
    setOverride,
    getOverride,
    resetDisplacement,
    step,
  };
}
