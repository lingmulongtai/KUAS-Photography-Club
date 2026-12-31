import {rng} from './util.ts';
import type {Climate} from './seasons.ts';
import type {LiveKyotoWeather, WeatherCategory} from '../../lib/jma-weather.ts';

/**
 * Cloud characters for the low layer:
 * 0 fair-weather cumulus, 1 a few small puffs, 2 a broken stratocumulus deck,
 * 3 towering cumulus (congestus), 4 cumulonimbus (summer thunderheads with anvils),
 * 5 a winter snow-cloud deck, low and grey.
 */
export const CLOUD_STYLES=['cumulus','fair','stratocumulus','congestus','cumulonimbus','snow'] as const;
export const LOWEST_CLOUD_BASE=850;

/** How often each character turns up in each season (weights in CLOUD_STYLES order). */
const SEASON_STYLES:Record<Climate,number[]>={
  spring:[3,4,2,1,0,0],
  // Towering thunderheads (nyudogumo) dominate the midsummer sky over Kyoto's mountains
  summer:[1,0,0,4,7,0],
  // autumn is mostly clear, with mackerel skies (see `alto`)
  autumn:[2,5,2,0,0,0],
  winter:[0,3,3,0,0,4],
};

/**
 * Low-cloud cover inside a group of clouds, base and depth for each character. `clear` is the
 * share of the sky left as open gaps between groups, so the sky stays scattered, not crowded.
 */
const SHAPES=[
  {cover:[.38,.48],clear:[.52,.78],base:[1350,1600],depth:[740,1080]},
  {cover:[.28,.36],clear:[.5,.8],base:[1450,1750],depth:[520,840]},
  {cover:[.46,.56],clear:[.3,.55],base:[1250,1500],depth:[580,900]},
  {cover:[.38,.48],clear:[.50,.64],base:[1250,1500],depth:[2400,3600]},
  {cover:[.44,.54],clear:[.52,.66],base:[1180,1420],depth:[5600,6800]},
  {cover:[.56,.64],clear:[.1,.25],base:[LOWEST_CLOUD_BASE,1050],depth:[550,850]},
];

const pick=(random:()=>number,weights:number[])=>{
  let r=random()*weights.reduce((a,b)=>a+b,0);
  for(let i=0;i<weights.length;i++){r-=weights[i];if(r<0)return i;}
  return weights.length-1;
};

/**
 * Where the clouds drift, in field units per second along scene x (east) and z (south).
 * Over Japan the westerlies carry the weather from west to east; the heading wanders a little
 * either side of due east, and the winter jet stream drives the clouds faster than summer's.
 */
const WIND_SPEED:Record<Climate,[number,number]>={spring:[.00024,.00044],summer:[.00016,.00032],autumn:[.00024,.00042],winter:[.00036,.00058]};
function westerly(random:()=>number,climate:Climate) {
  const [lo,hi]=WIND_SPEED[climate],speed=lo+random()*(hi-lo);
  const heading=(random()-.5)*50*Math.PI/180;
  return [speed*Math.cos(heading),speed*Math.sin(heading)] as const;
}

/**
 * One weather character per visit and season; deterministic seeds make it reproducible in QA.
 * The seed also places the clouds, so the same character never lays out the same sky twice.
 */
export function cloudWeather(seed:number,climate:Climate='spring') {
  const random=rng(seed),style=pick(random,SEASON_STYLES[climate]);
  const shape=SHAPES[style],span=(r:number[])=>r[0]+random()*(r[1]-r[0]);
  const cover=span(shape.cover),clear=span(shape.clear),base=span(shape.base),top=base+span(shape.depth);
  // high layers: cirrus streaks ~8 km up and an altocumulus (mackerel) field ~4.5 km up
  const cirrus=style===5?0:style===1&&random()<.6?.5+random()*.5:style>=3&&random()<.62?.25+random()*.45:random()<.4?random()*.8:0;
  const alto=style>=3?0:climate==='autumn'&&random()<.65?.5+random()*.5:random()<.25?.3+random()*.5:0;
  return {style,cover,clear,base,top,cirrus,alto,
    offset:[random()*256,random()*256] as const,
    wind:westerly(random,climate)};
}

export type CloudWeather=ReturnType<typeof cloudWeather>;

export type WeatherChoice = 'auto' | 'live' | WeatherCategory;

export const WEATHER_CHOICES: readonly WeatherChoice[] = [
  'auto',
  'live',
  'clear',
  'partly-cloudy',
  'cloudy',
  'rain',
  'snow',
  'storm',
] as const;

export const WEATHER_STORAGE_KEY = 'kuas-hero-weather-v1';

export function parseWeatherChoice(value: unknown): WeatherChoice {
  return typeof value === 'string' && (WEATHER_CHOICES as readonly string[]).includes(value)
    ? (value as WeatherChoice)
    : 'auto';
}

const MANUAL_CLOUD_FRACTION: Record<WeatherCategory, number> = {
  clear: 0.14,
  'partly-cloudy': 0.58,
  cloudy: 0.76,
  rain: 0.90,
  snow: 0.90,
  storm: 0.96,
};

export interface WeatherAtmosphere {
  /** Direct sun intensity multiplier (0..1). */
  sunDim: number;
  /** Sky zenith/mid/horizon brightness multiplier (0..1). */
  skyDim: number;
  /** Sky desaturation toward cool overcast grey (0..1). */
  skyDesat: number;
  /** Volumetric cloud light multiplier (0..1). */
  cloudDim: number;
  /** Basin haze density (1/m). */
  fogDensity: number;
  /** Rain streak intensity (0..1). */
  rainIntensity: number;
  /** Falling snow flake intensity (0..1). */
  snowIntensity: number;
  /** Ground snow dusting hint for explicit snow weather when season is auto (0..1). */
  groundSnowHint: number;
  /** Storm cloud-flash activity (0..1). */
  stormIntensity: number;
}

const DEFAULT_ATMOSPHERE: WeatherAtmosphere = {
  sunDim: 1,
  skyDim: 1,
  skyDesat: 0,
  cloudDim: 1,
  fogDensity: 4.5e-5,
  rainIntensity: 0,
  snowIntensity: 0,
  groundSnowHint: 0,
  stormIntensity: 0,
};

const CATEGORY_ATMOSPHERE: Record<WeatherCategory, WeatherAtmosphere> = {
  clear: {
    sunDim: 1.0,
    skyDim: 1.02,
    skyDesat: 0.0,
    cloudDim: 1.0,
    fogDensity: 3.6e-5,
    rainIntensity: 0,
    snowIntensity: 0,
    groundSnowHint: 0,
    stormIntensity: 0,
  },
  'partly-cloudy': {
    sunDim: 0.98,
    skyDim: 1.0,
    skyDesat: 0.03,
    cloudDim: 1.04,
    fogDensity: 3.9e-5,
    rainIntensity: 0,
    snowIntensity: 0,
    groundSnowHint: 0,
    stormIntensity: 0,
  },
  cloudy: {
    sunDim: 0.72,
    skyDim: 0.88,
    skyDesat: 0.22,
    cloudDim: 0.98,
    fogDensity: 4.8e-5,
    rainIntensity: 0,
    snowIntensity: 0,
    groundSnowHint: 0,
    stormIntensity: 0,
  },
  rain: {
    sunDim: 0.26,
    skyDim: 0.60,
    skyDesat: 0.62,
    cloudDim: 0.62,
    fogDensity: 7.4e-5,
    rainIntensity: 0.78,
    snowIntensity: 0,
    groundSnowHint: 0,
    stormIntensity: 0,
  },
  snow: {
    sunDim: 0.36,
    skyDim: 0.72,
    skyDesat: 0.56,
    cloudDim: 0.76,
    fogDensity: 7.2e-5,
    rainIntensity: 0,
    snowIntensity: 0.95,
    groundSnowHint: 0.55,
    stormIntensity: 0,
  },
  storm: {
    sunDim: 0.06,
    skyDim: 0.24,
    skyDesat: 0.86,
    cloudDim: 0.22,
    fogDensity: 9.0e-5,
    rainIntensity: 1.0,
    snowIntensity: 0,
    groundSnowHint: 0,
    stormIntensity: 1.0,
  },
};

export function atmosphereForWeather(
  category: WeatherCategory | null,
  liveSnowIntensity?: number,
): WeatherAtmosphere {
  if (!category) return { ...DEFAULT_ATMOSPHERE };
  const base = CATEGORY_ATMOSPHERE[category] ?? DEFAULT_ATMOSPHERE;
  if (category === 'snow' && typeof liveSnowIntensity === 'number' && Number.isFinite(liveSnowIntensity)) {
    return {
      ...base,
      snowIntensity: Math.max(0.35, Math.min(1, liveSnowIntensity > 0 ? liveSnowIntensity : 0.75)),
      groundSnowHint: Math.max(0, Math.min(1, liveSnowIntensity)),
    };
  }
  return { ...base };
}

export function lerpWeatherAtmosphere(
  from: WeatherAtmosphere,
  to: WeatherAtmosphere,
  t: number,
): WeatherAtmosphere {
  const u = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 1));
  const s = u * u * (3 - 2 * u);
  const mix = (a: number, b: number) => a + (b - a) * s;
  return {
    sunDim: mix(from.sunDim, to.sunDim),
    skyDim: mix(from.skyDim, to.skyDim),
    skyDesat: mix(from.skyDesat, to.skyDesat),
    cloudDim: mix(from.cloudDim, to.cloudDim),
    fogDensity: mix(from.fogDensity, to.fogDensity),
    rainIntensity: mix(from.rainIntensity, to.rainIntensity),
    snowIntensity: mix(from.snowIntensity, to.snowIntensity),
    groundSnowHint: mix(from.groundSnowHint, to.groundSnowHint),
    stormIntensity: mix(from.stormIntensity, to.stormIntensity),
  };
}

const LIVE_PRESETS: Record<WeatherCategory, {
  style: number;
  cover: readonly [number, number];
  clear: readonly [number, number];
  base: readonly [number, number];
  depth: readonly [number, number];
  cirrus: number;
  alto: number;
}> = {
  clear: { style: 1, cover: [0.16, 0.24], clear: [0.74, 0.86], base: [1550, 1750], depth: [520, 820], cirrus: 0.35, alto: 0 },
  'partly-cloudy': { style: 0, cover: [0.38, 0.48], clear: [0.46, 0.62], base: [1350, 1580], depth: [720, 1020], cirrus: 0.42, alto: 0.28 },
  cloudy: { style: 2, cover: [0.48, 0.58], clear: [0.22, 0.36], base: [1200, 1420], depth: [620, 920], cirrus: 0.22, alto: 0.48 },
  rain: { style: 5, cover: [0.56, 0.64], clear: [0.09, 0.18], base: [940, 1120], depth: [920, 1280], cirrus: 0, alto: 0 },
  snow: { style: 5, cover: [0.58, 0.64], clear: [0.08, 0.16], base: [LOWEST_CLOUD_BASE, 1020], depth: [760, 1080], cirrus: 0, alto: 0 },
  storm: { style: 4, cover: [0.58, 0.64], clear: [0.04, 0.10], base: [920, 1080], depth: [4400, 5600], cirrus: 0.45, alto: 0.30 },
};

/**
 * Map a manual weather picker choice onto the same LIVE_PRESETS / liveCloudWeather model
 * using a deterministic seed so each choice is reproducible without duplicating presets.
 */
export function manualCloudWeather(
  category: WeatherCategory,
  seed: number,
  climate: Climate = 'spring',
): CloudWeather {
  const catOffset = WEATHER_CHOICES.indexOf(category) * 1013904223;
  const detSeed = ((seed >>> 0) ^ (catOffset >>> 0)) >>> 0 || 1;
  const synthetic: LiveKyotoWeather = {
    source: 'jma',
    fetchedAt: '',
    observedAt: null,
    forecastIssuedAt: null,
    weatherCode: null,
    category,
    cloudFraction: MANUAL_CLOUD_FRACTION[category] ?? 0.42,
    snowIntensity: category === 'snow' ? 0.85 : 0,
    tempC: null,
    humidityPct: null,
    pressureHpa: null,
    windMs: null,
    windFromDeg: null,
    precip1hMm: null,
    snowCm: null,
    summaryJa: '',
    summaryEn: '',
  };
  return liveCloudWeather(synthetic, detSeed, climate);
}

/**
 * Smoothly interpolate between two CloudWeather states over t in [0, 1].
 * When the cloud style changes, gently thins cover around t = 0.5 and flips style/offset
 * at the midpoint while cover is lowest so there is no abrupt pop or shader recompile.
 */
export function lerpCloudWeather(from: CloudWeather, to: CloudWeather, t: number): CloudWeather {
  const raw = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 1));
  if (raw <= 0) return { ...from, offset: [from.offset[0], from.offset[1]] as const, wind: [from.wind[0], from.wind[1]] as const };
  if (raw >= 1) return { ...to, offset: [to.offset[0], to.offset[1]] as const, wind: [to.wind[0], to.wind[1]] as const };
  const u = raw * raw * (3 - 2 * raw);
  const mix = (a: number, b: number) => a + (b - a) * u;
  const styleChanges = from.style !== to.style;
  let cover = mix(from.cover, to.cover);
  let clear = mix(from.clear, to.clear);
  if (styleChanges) {
    const dip = Math.sin(Math.PI * u);
    const dipSq = dip * dip;
    // Dip cover toward a soft minimum at u = 0.5 so switching cloud character is seamless.
    cover = cover * (1 - 0.82 * dipSq);
    clear = Math.min(0.95, clear + (0.92 - clear) * 0.85 * dipSq);
  }
  const useTargetStyle = !styleChanges || u >= 0.5;
  const base = mix(from.base, to.base);
  const top = Math.max(base + 300, mix(from.top, to.top));
  return {
    style: useTargetStyle ? to.style : from.style,
    cover: Math.max(0.02, Math.min(0.65, cover)),
    clear: Math.max(0.05, Math.min(0.95, clear)),
    base,
    top,
    cirrus: Math.max(0, Math.min(1, mix(from.cirrus, to.cirrus))),
    alto: Math.max(0, Math.min(1, mix(from.alto, to.alto))),
    offset: useTargetStyle
      ? ([to.offset[0], to.offset[1]] as const)
      : ([from.offset[0], from.offset[1]] as const),
    wind: [mix(from.wind[0], to.wind[0]), mix(from.wind[1], to.wind[1])] as const,
  };
}

/**
 * Lightweight CPU approximation of local volumetric cloud density at a world position (0..1).
 * Used for bird cloud fly-through veil and tailwind rush without GPU readbacks.
 */
export function estimateCloudDensityAt(
  pos: { x: number; y: number; z: number },
  weather: CloudWeather,
  windOffset: readonly [number, number] = [0, 0],
): number {
  const depth = Math.max(100, weather.top - weather.base);
  const h = (pos.y - weather.base) / depth;
  if (h <= 0 || h >= 1 || weather.cover <= 0.03) return 0;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const ss = (a: number, b: number, x: number) => {
    const u = clamp01((x - a) / Math.max(1e-6, b - a));
    return u * u * (3 - 2 * u);
  };
  const vertical = ss(0, 0.14, h) * (1 - ss(0.68, 1.0, h));
  if (vertical <= 0.001) return 0;
  // Weather-map space coordinates matching WEATHER_SCALE (0.00011).
  const px = pos.x * 0.00011 - windOffset[0] + weather.offset[0];
  const pz = pos.z * 0.00011 - windOffset[1] + weather.offset[1];
  const wave =
    0.5 +
    0.28 * Math.sin(px * 9.5 + pz * 4.3) * Math.cos(pz * 8.1 - px * 3.7) +
    0.22 * Math.sin(px * 21.3 - pz * 16.7 + 1.4);
  const deck = weather.style === 2 || weather.style === 5;
  const threshold = deck
    ? 0.22 + weather.clear * 0.35 - weather.cover * 0.35
    : 0.42 + weather.clear * 0.36 - weather.cover * 0.48;
  const horiz = ss(threshold - 0.16, threshold + 0.24, wave);
  return clamp01(vertical * horiz * Math.min(1, weather.cover * 1.85));
}

/** Map opt-in live JMA forecast + AMeDAS Kyoto wind/precip into volumetric cloud parameters. */
export function liveCloudWeather(live: LiveKyotoWeather, seed: number, climate: Climate = 'spring'): CloudWeather {
  const random = rng(seed);
  const preset = LIVE_PRESETS[live.category] ?? LIVE_PRESETS['partly-cloudy'];
  const span = (r: readonly [number, number]) => r[0] + random() * (r[1] - r[0]);
  let cover = span(preset.cover) * 0.7 + live.cloudFraction * 0.64 * 0.3;
  const clear = Math.max(0.08, Math.min(0.88, span(preset.clear)));
  let base = span(preset.base);
  let depth = span(preset.depth);

  // Gently bias LCL base, vertical thickness, and cover from real humidity / sea-level pressure when available
  const hasHumidity = typeof live.humidityPct === 'number' && Number.isFinite(live.humidityPct);
  const hasPressure = typeof live.pressureHpa === 'number' && Number.isFinite(live.pressureHpa);
  if (hasHumidity || hasPressure) {
    const humBias = hasHumidity ? Math.max(-1, Math.min(1, (live.humidityPct! - 58) / 38)) : 0;
    const presBias = hasPressure ? Math.max(-1, Math.min(1, (live.pressureHpa! - 1013.25) / 18)) : 0;
    base += -humBias * 140 + presBias * 120;
    depth *= Math.max(0.75, Math.min(1.28, 1 + humBias * 0.10 - presBias * 0.14));
    cover += humBias * 0.045 - presBias * 0.05;
  }

  cover = Math.max(0.14, Math.min(0.64, cover));
  base = Math.max(LOWEST_CLOUD_BASE, Math.min(1800, base));
  const top = Math.min(8500, Math.max(base + 450, base + depth));

  let wind = westerly(random, climate);
  if (live.windFromDeg !== null && Number.isFinite(live.windFromDeg)) {
    const speed = Math.max(0.00012, Math.min(0.00155, Math.max(0, live.windMs ?? 2.4) * 0.00011));
    const towardRad = (((live.windFromDeg + 180) % 360) * Math.PI) / 180;
    wind = [Math.sin(towardRad) * speed, -Math.cos(towardRad) * speed] as const;
  }
  return {
    style: preset.style,
    cover,
    clear,
    base,
    top,
    cirrus: preset.cirrus,
    alto: climate === 'autumn' && preset.style <= 2 ? Math.max(preset.alto, 0.45) : preset.alto,
    offset: [random() * 256, random() * 256] as const,
    wind,
  };
}

/** Continuous drift plus cumulative user-requested time travel, never the live clock. */
export function createCloudClock() {
  let previous=0,seconds=0;
  return {
    step(travelMinutes:number,dt:number,reducedMotion=false) {
      const delta=travelMinutes-previous;previous=travelMinutes;
      seconds+=delta*60+(reducedMotion?0:Math.max(0,Math.min(.2,dt)));
      return seconds;
    },
  };
}

/** Follow time changes smoothly and expose a bounded shutter span in weather-map units. */
export function createCloudMotion() {
  let position = 0, initialized = false;
  return {
    step(target: number, dt: number, wind: readonly [number, number], reducedMotion = false) {
      if (!Number.isFinite(target)) target = position;
      if (!initialized || reducedMotion) {
        initialized = true;
        position = target;
        return { seconds: position, blur: [0, 0] as const };
      }
      const elapsed = Number.isFinite(dt) ? Math.max(0, Math.min(.1, dt)) : 0;
      const distance = (target - position) * (1 - Math.exp(-5 * elapsed));
      position += distance;
      const x = distance * wind[0], y = distance * wind[1];
      const length = Math.hypot(x, y);
      // Ambient drift is intentionally sharp. Never allow a large time jump to smear the sky.
      const amount = Math.min(.03, Math.max(0, length - .0003));
      const scale = length > 0 && Number.isFinite(length) ? amount / length : 0;
      return { seconds: position, blur: amount > 0 ? [x * scale, y * scale] as const : [0, 0] as const };
    },
  };
}

/**
 * Frame-rate-independent time-motion tracker for volumetric sun rays.
 * Returns 0 at 1x live time and slow cinema tour rates (<= 4 min/s), rises smoothly toward 1
 * during active time scrubbing, preset transitions, or timelapse playback, and recovers quickly
 * once time settles. Snaps to 0 under reduced motion.
 */
export function createSunRayMotion() {
  let initialized = false;
  let prevCloudSeconds = 0;
  let prevSunX = 0;
  let prevSunY = 1;
  let prevSunZ = 0;
  let level = 0;

  const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  const normalizeSun = (sunDir: { x: number; y: number; z: number }): readonly [number, number, number] => {
    const { x, y, z } = sunDir;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return [prevSunX, prevSunY, prevSunZ];
    }
    const len = Math.hypot(x, y, z);
    if (len <= 1e-12) return [prevSunX, prevSunY, prevSunZ];
    return [x / len, y / len, z / len];
  };

  return {
    step(cloudSeconds: number, sunDir: { x: number; y: number; z: number }, dt: number, reducedMotion = false) {
      const safeSeconds = Number.isFinite(cloudSeconds) ? cloudSeconds : prevCloudSeconds;
      const [sx, sy, sz] = normalizeSun(sunDir);
      if (!initialized || reducedMotion) {
        initialized = true;
        prevCloudSeconds = safeSeconds;
        prevSunX = sx;
        prevSunY = sy;
        prevSunZ = sz;
        level = 0;
        return 0;
      }
      const h = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
      if (h <= 1e-6) {
        prevCloudSeconds = safeSeconds;
        prevSunX = sx;
        prevSunY = sy;
        prevSunZ = sz;
        return level;
      }
      const sunRate = Math.hypot(sx - prevSunX, sy - prevSunY, sz - prevSunZ) / h;
      const cloudRate = Math.abs(safeSeconds - prevCloudSeconds) / h;
      prevCloudSeconds = safeSeconds;
      prevSunX = sx;
      prevSunY = sy;
      prevSunZ = sz;
      const sunSignal = smoothstep(0.035, 0.25, sunRate);
      const cloudSignal = smoothstep(480, 3000, cloudRate);
      const target = Math.max(sunSignal, cloudSignal);
      const rate = target > level ? 16 : 7;
      level += (target - level) * (1 - Math.exp(-rate * h));
      if (target === 0 && level < 0.002) level = 0;
      return level;
    },
  };
}

/**
 * Critically-damped shadow tracker for time travel: glides ~1.8-2.2 s behind sun & wind shifts
 * and outputs a projected ground-space shutter streak (in weather-map units) for soft motion blur.
 */
export function createCloudShadowMotion() {
  const OMEGA = 1.75;
  const K_H = 1500 * 0.00011; // reference cloud height (1500 m) * WEATHER_SCALE
  const DEADBAND = 0.002;
  const MAX_BLUR = 0.2;
  let initialized = false;
  let windX = 0, windY = 0, velX = 0, velY = 0;
  let sunX = 0, sunY = 1, sunZ = 0, sunVx = 0, sunVy = 0, sunVz = 0;

  const normalize = (x: number, y: number, z: number): readonly [number, number, number] => {
    const len = Math.hypot(x, y, z) || 1;
    return [x / len, y / len, z / len];
  };
  const proj = (x: number, y: number, z: number): readonly [number, number] => {
    const s = Math.max(y, 0.08);
    return [x / s, z / s];
  };
  const springStep = (cur: number, target: number, vel: number, h: number): readonly [number, number] => {
    const decay = Math.exp(-OMEGA * h);
    const diff = cur - target;
    const temp = (vel + OMEGA * diff) * h;
    return [target + (diff + temp) * decay, (vel - OMEGA * temp) * decay];
  };

  return {
    step(
      targetSeconds: number,
      dt: number,
      wind: readonly [number, number],
      sunDir: { x: number; y: number; z: number },
      reducedMotion = false,
    ) {
      const tx = Number.isFinite(targetSeconds) ? targetSeconds * wind[0] : windX;
      const ty = Number.isFinite(targetSeconds) ? targetSeconds * wind[1] : windY;
      const [sx, sy, sz] = normalize(sunDir.x, sunDir.y, sunDir.z);
      if (!initialized || reducedMotion) {
        initialized = true;
        windX = tx; windY = ty; velX = velY = 0;
        sunX = sx; sunY = sy; sunZ = sz; sunVx = sunVy = sunVz = 0;
        return {
          wind: [windX, windY] as const,
          sunDir: [sunX, sunY, sunZ] as const,
          blur: [0, 0] as const,
        };
      }
      const h = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
      const [prevPx, prevPz] = proj(sunX, sunY, sunZ);
      if (h > 0) {
        [windX, velX] = springStep(windX, tx, velX, h);
        [windY, velY] = springStep(windY, ty, velY, h);
        [sunX, sunVx] = springStep(sunX, sx, sunVx, h);
        [sunY, sunVy] = springStep(sunY, sy, sunVy, h);
        [sunZ, sunVz] = springStep(sunZ, sz, sunVz, h);
        [sunX, sunY, sunZ] = normalize(sunX, sunY, sunZ);
      }
      const [curPx, curPz] = proj(sunX, sunY, sunZ);
      const [targetPx, targetPz] = proj(sx, sy, sz);
      const dPxDt = h > 0 ? (curPx - prevPx) / h : 0;
      const dPzDt = h > 0 ? (curPz - prevPz) / h : 0;
      const remX = tx - windX - (targetPx - curPx) * K_H;
      const remY = ty - windY - (targetPz - curPz) * K_H;
      const rawX = velX - dPxDt * K_H + 0.32 * remX;
      const rawY = velY - dPzDt * K_H + 0.32 * remY;
      const mag = Math.hypot(rawX, rawY);
      const amt = Math.min(MAX_BLUR, Math.max(0, (mag - DEADBAND) * 1.25));
      const scale = mag > 0 && amt > 0 ? amt / mag : 0;
      return {
        wind: [windX, windY] as const,
        sunDir: [sunX, sunY, sunZ] as const,
        blur: [rawX * scale, rawY * scale] as const,
      };
    },
  };
}
