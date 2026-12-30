import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WEATHER_CHOICES,
  atmosphereForWeather,
  estimateCloudDensityAt,
  lerpCloudWeather,
  lerpWeatherAtmosphere,
  manualCloudWeather,
  parseWeatherChoice,
} from '../src/scripts/hero/cloud-weather.ts';
import {
  createStormFlashState,
  precipitationCountsForTier,
  stepStormFlash,
} from '../src/scripts/hero/precipitation.ts';

test('parseWeatherChoice accepts all 8 choices and defaults invalid input to auto', () => {
  for (const choice of WEATHER_CHOICES) {
    assert.equal(parseWeatherChoice(choice), choice);
  }
  assert.equal(parseWeatherChoice('invalid'), 'auto');
  assert.equal(parseWeatherChoice(null), 'auto');
  assert.equal(parseWeatherChoice(42), 'auto');
});

test('manualCloudWeather produces deterministic presets mapped onto LIVE_PRESETS', () => {
  const categories = ['clear', 'partly-cloudy', 'cloudy', 'rain', 'snow', 'storm'];
  for (const cat of categories) {
    const a = manualCloudWeather(cat, 777, 'spring');
    const b = manualCloudWeather(cat, 777, 'spring');
    assert.deepEqual(a, b, `${cat} must be deterministic for a fixed seed`);
    assert.ok(a.base >= 850 && a.top <= 8500 && a.top > a.base);
    assert.ok(a.cover >= 0.14 && a.cover <= 0.65);
    assert.ok(a.clear >= 0.08 && a.clear <= 0.9);
  }
  const clear = manualCloudWeather('clear', 777, 'spring');
  const rain = manualCloudWeather('rain', 777, 'spring');
  const storm = manualCloudWeather('storm', 777, 'spring');
  assert.ok(rain.cover > clear.cover, 'rain should have higher cloud cover than clear');
  assert.ok(rain.clear < clear.clear, 'rain should have fewer clear gaps than clear');
  assert.ok(storm.top - storm.base > rain.top - rain.base, 'storm thunderheads should tower higher than rain deck');
});

test('lerpCloudWeather interpolates endpoints smoothly and dips cover at style switch midpoint', () => {
  const clear = manualCloudWeather('clear', 777, 'spring');
  const storm = manualCloudWeather('storm', 777, 'spring');
  assert.notEqual(clear.style, storm.style);

  const at0 = lerpCloudWeather(clear, storm, 0);
  const at1 = lerpCloudWeather(clear, storm, 1);
  assert.deepEqual(at0, clear);
  assert.deepEqual(at1, storm);

  const beforeMid = lerpCloudWeather(clear, storm, 0.45);
  const atMid = lerpCloudWeather(clear, storm, 0.5);
  const afterMid = lerpCloudWeather(clear, storm, 0.55);

  assert.equal(beforeMid.style, clear.style, 'holds source style before midpoint');
  assert.equal(atMid.style, storm.style, 'flips to target style at midpoint');
  assert.equal(afterMid.style, storm.style, 'keeps target style after midpoint');
  assert.ok(
    atMid.cover < Math.min(clear.cover, storm.cover),
    `expected cover dip at midpoint when style switches, got ${atMid.cover} vs clear=${clear.cover} storm=${storm.cover}`,
  );
  assert.ok(atMid.clear > Math.max(clear.clear, storm.clear) * 0.9, 'clear gap widens at style switch midpoint');
  assert.ok(atMid.base > Math.min(clear.base, storm.base) && atMid.base < Math.max(clear.base, storm.base));

  // Same-style lerp must not dip cover.
  const rain = manualCloudWeather('rain', 777, 'winter');
  const snow = manualCloudWeather('snow', 777, 'winter');
  assert.equal(rain.style, snow.style);
  const sameMid = lerpCloudWeather(rain, snow, 0.5);
  assert.ok(
    sameMid.cover >= Math.min(rain.cover, snow.cover) - 1e-6,
    `same-style lerp should not dip cover: ${sameMid.cover}`,
  );
});

test('atmosphereForWeather dims sun and sky for rain/snow/storm and lerps cleanly', () => {
  const autoAtmo = atmosphereForWeather(null);
  const rainAtmo = atmosphereForWeather('rain');
  const snowAtmo = atmosphereForWeather('snow');
  const stormAtmo = atmosphereForWeather('storm');

  assert.equal(autoAtmo.rainIntensity, 0);
  assert.equal(autoAtmo.snowIntensity, 0);
  assert.ok(rainAtmo.sunDim < 0.4 && rainAtmo.skyDim < 0.7 && rainAtmo.rainIntensity > 0.6);
  assert.ok(snowAtmo.sunDim < 0.5 && snowAtmo.skyDim < 0.8 && snowAtmo.snowIntensity > 0.8);
  assert.ok(stormAtmo.sunDim < rainAtmo.sunDim && stormAtmo.skyDim < rainAtmo.skyDim && stormAtmo.stormIntensity === 1);

  const mid = lerpWeatherAtmosphere(autoAtmo, stormAtmo, 0.5);
  assert.ok(Math.abs(mid.sunDim - (autoAtmo.sunDim + stormAtmo.sunDim) * 0.5) < 1e-6);
  assert.ok(Math.abs(mid.rainIntensity - 0.5) < 1e-6);
});

test('precipitationCountsForTier disables precipitation at tier 0 and scales monotonically up to tier 4', () => {
  const t0 = precipitationCountsForTier(0);
  const t1 = precipitationCountsForTier(1);
  const t2 = precipitationCountsForTier(2);
  const t3 = precipitationCountsForTier(3);
  const t4 = precipitationCountsForTier(4);

  assert.deepEqual(t0, { rain: 0, snow: 0 });
  assert.ok(t1.rain > 0 && t1.rain < t2.rain && t2.rain < t3.rain && t3.rain < t4.rain);
  assert.ok(t1.snow > 0 && t1.snow < t2.snow && t2.snow < t3.snow && t3.snow < t4.snow);
  assert.deepEqual(precipitationCountsForTier(-1), t0);
  assert.deepEqual(precipitationCountsForTier(99), t4);
});

test('stepStormFlash enforces >= 6s spacing between flashes and disables flashes under reduced motion', () => {
  const state = createStormFlashState();
  const flashStarts = [];
  let active = false;
  let peak = 0;

  for (let i = 0; i < 60 * 30; i++) {
    const t = i / 60;
    const v = stepStormFlash(state, 1 / 60, 1.0, false, () => 0.25);
    if (v > 0.05 && !active) {
      active = true;
      flashStarts.push(t);
    } else if (v <= 0.001 && active) {
      active = false;
    }
    if (v > peak) peak = v;
  }

  assert.ok(flashStarts.length >= 2, `expected at least 2 flashes in 30 s, got ${flashStarts.length}`);
  assert.ok(peak > 0.5 && peak <= 1.0, `expected soft bounded flash peak, got ${peak}`);
  for (let i = 1; i < flashStarts.length; i++) {
    const gap = flashStarts[i] - flashStarts[i - 1];
    assert.ok(gap >= 6.0, `flashes must be spaced >= 6 s apart (no strobe), got ${gap.toFixed(2)} s`);
  }

  // Reduced motion strictly suppresses flashes.
  const rmState = createStormFlashState();
  let rmMax = 0;
  for (let i = 0; i < 60 * 15; i++) {
    rmMax = Math.max(rmMax, stepStormFlash(rmState, 1 / 60, 1.0, true, () => 0.1));
  }
  assert.equal(rmMax, 0, 'reduced motion must disable storm flashes');
});

test('estimateCloudDensityAt returns zero outside slab and positive inside overcast deck', () => {
  const rain = manualCloudWeather('rain', 777, 'spring');
  assert.equal(estimateCloudDensityAt({ x: 0, y: 200, z: 0 }, rain), 0);
  assert.equal(estimateCloudDensityAt({ x: 0, y: rain.top + 100, z: 0 }, rain), 0);

  let maxInside = 0;
  const midY = (rain.base + rain.top) * 0.45;
  for (let i = 0; i < 20; i++) {
    maxInside = Math.max(maxInside, estimateCloudDensityAt({ x: i * 500, y: midY, z: i * 300 }, rain));
  }
  assert.ok(maxInside > 0.3, `expected positive cloud density inside rain slab, got ${maxInside}`);
});

test('KyotoHero.astro folds all 8 weather pills into the sky panel and persists via sessionStorage only', () => {
  const hero = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  const skyStart = hero.indexOf('<aside id="hero-sky-chip"');
  const skyEnd = hero.indexOf('</aside>', skyStart);
  const skyPanel = hero.slice(skyStart, skyEnd);
  for (const choice of WEATHER_CHOICES) {
    assert.match(skyPanel, new RegExp(`data-weather-preset="${choice}"`), `missing weather pill ${choice}`);
  }
  assert.match(skyPanel, /'Live' : 'ライブ'/);
  assert.match(skyPanel, /Live: real-time local weather \(JMA \/ Open-Meteo\)/);
  assert.match(skyPanel, /ライブ：現在地のリアル気象（気象庁 \/ Open-Meteo）/);
  assert.match(hero, /\.no-3d \.sky-weather/);

  const home = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  assert.match(home, /sessionStorage\.getItem\(WEATHER_STORAGE_KEY\)/);
  assert.match(home, /sessionStorage\.setItem\(WEATHER_STORAGE_KEY/);
  assert.doesNotMatch(home, /localStorage\.\w+\(WEATHER_STORAGE_KEY/);
});

test('precipitation GLSL shaders have no inverted numeric smoothstep bounds (edge0 >= edge1)', () => {
  const src = readFileSync(new URL('../src/scripts/hero/precipitation.ts', import.meta.url), 'utf8');
  const re = /smoothstep\(\s*(-?(?:\d+\.\d*|\.\d+|\d+))\s*,\s*(-?(?:\d+\.\d*|\.\d+|\d+))\s*,/g;
  let count = 0;
  for (const m of src.matchAll(re)) {
    count++;
    const e0 = Number(m[1]);
    const e1 = Number(m[2]);
    assert.ok(e0 < e1, `inverted GLSL smoothstep(${m[1]}, ${m[2]}, ...) is undefined on ANGLE/D3D11`);
  }
  assert.ok(count >= 10, `expected numeric smoothstep calls in precipitation.ts, found ${count}`);
  assert.doesNotMatch(src, /\b(?:float|int|bool|vec[234])\s+(?:active|input|output|filter|half|fixed|superp|common|partition)\b/, 'GLSL reserved keyword used as identifier');
});
