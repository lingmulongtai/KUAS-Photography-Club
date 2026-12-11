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
  {cover:[.36,.46],clear:[.55,.8],base:[1350,1600],depth:[900,1500]},
  {cover:[.28,.36],clear:[.5,.8],base:[1450,1750],depth:[450,800]},
  {cover:[.46,.56],clear:[.3,.55],base:[1250,1500],depth:[450,700]},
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
const WIND_SPEED:Record<Climate,[number,number]>={spring:[.0006,.001],summer:[.0004,.0007],autumn:[.0006,.001],winter:[.0008,.0012]};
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
  const cirrus=style===5?0:style===1&&random()<.6?.5+random()*.5:style>=3&&random()<.35?.25+random()*.45:random()<.4?random()*.8:0;
  const alto=style>=3?0:climate==='autumn'&&random()<.65?.5+random()*.5:random()<.25?.3+random()*.5:0;
  return {style,cover,clear,base,top,cirrus,alto,
    offset:[random()*256,random()*256] as const,
    wind:westerly(random,climate)};
}

export type CloudWeather=ReturnType<typeof cloudWeather>;

const LIVE_PRESETS: Record<WeatherCategory, {
  style: number;
  cover: readonly [number, number];
  clear: readonly [number, number];
  base: readonly [number, number];
  depth: readonly [number, number];
  cirrus: number;
  alto: number;
}> = {
  clear: { style: 1, cover: [0.16, 0.24], clear: [0.74, 0.86], base: [1550, 1750], depth: [450, 680], cirrus: 0.35, alto: 0 },
  'partly-cloudy': { style: 0, cover: [0.34, 0.44], clear: [0.52, 0.68], base: [1350, 1580], depth: [900, 1350], cirrus: 0.35, alto: 0.2 },
  cloudy: { style: 2, cover: [0.48, 0.58], clear: [0.22, 0.36], base: [1200, 1420], depth: [520, 760], cirrus: 0, alto: 0.45 },
  rain: { style: 5, cover: [0.56, 0.64], clear: [0.09, 0.18], base: [920, 1100], depth: [600, 880], cirrus: 0, alto: 0 },
  snow: { style: 5, cover: [0.58, 0.64], clear: [0.08, 0.16], base: [LOWEST_CLOUD_BASE, 1020], depth: [550, 850], cirrus: 0, alto: 0 },
  storm: { style: 4, cover: [0.48, 0.56], clear: [0.32, 0.46], base: [1120, 1320], depth: [5400, 6500], cirrus: 0.25, alto: 0 },
};

/** Map opt-in live JMA forecast + AMeDAS Kyoto wind/precip into volumetric cloud parameters. */
export function liveCloudWeather(live: LiveKyotoWeather, seed: number, climate: Climate = 'spring'): CloudWeather {
  const random = rng(seed);
  const preset = LIVE_PRESETS[live.category] ?? LIVE_PRESETS['partly-cloudy'];
  const span = (r: readonly [number, number]) => r[0] + random() * (r[1] - r[0]);
  const cover = Math.max(0.14, Math.min(0.64, span(preset.cover) * 0.7 + live.cloudFraction * 0.64 * 0.3));
  const clear = Math.max(0.08, Math.min(0.88, span(preset.clear)));
  const base = Math.max(LOWEST_CLOUD_BASE, Math.min(1800, span(preset.base)));
  const top = Math.min(8500, base + span(preset.depth));
  let wind = westerly(random, climate);
  if (live.windFromDeg !== null && Number.isFinite(live.windFromDeg)) {
    const speed = Math.max(
      0.00035,
      Math.min(0.0016, 0.00035 + Math.max(0, live.windMs ?? 2.5) * 0.00009),
    );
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
