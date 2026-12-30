import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  amedasPointUrlFromLatest,
  buildLiveKyotoWeather,
  classifyJmaWeatherCode,
  fetchLiveKyotoWeather,
  JMA_AMEDAS_LATEST_URL,
  JMA_KYOTO_FORECAST_URL,
  parseJmaAmedasPoint,
  parseJmaForecast,
} from '../src/lib/jma-weather.ts';
import { liveCloudWeather } from '../src/scripts/hero/cloud-weather.ts';

const CJK = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

test('classifyJmaWeatherCode classifies JMA weather telops without CJK leaks in English labels', () => {
  const codes = ['100', '101', '104', '114', '119', '200', '201', '205', '214', '300', '302', '308', '400', '406', '999', ''];
  for (const code of codes) {
    const res = classifyJmaWeatherCode(code);
    assert.ok(res.cloudFraction > 0 && res.cloudFraction <= 1);
    assert.equal(CJK.test(res.summaryEn), false, `EN summary for ${code} must be ASCII/English: ${res.summaryEn}`);
    assert.ok(res.summaryJa.length > 0);
  }
  assert.equal(classifyJmaWeatherCode('100').category, 'clear');
  assert.equal(classifyJmaWeatherCode('101').category, 'partly-cloudy');
  assert.equal(classifyJmaWeatherCode('200').category, 'cloudy');
  assert.equal(classifyJmaWeatherCode('300').category, 'rain');
  assert.equal(classifyJmaWeatherCode('302').category, 'rain');
  assert.equal(classifyJmaWeatherCode('106').category, 'snow');
  assert.equal(classifyJmaWeatherCode('206').category, 'snow');
  assert.equal(classifyJmaWeatherCode('400').category, 'snow');
  assert.equal(classifyJmaWeatherCode('119').category, 'storm');
});

test('amedasPointUrlFromLatest converts timestamps across UTC/JST midnight into 3-hour JST blocks', () => {
  // 2026-12-06T16:40:00Z == 2026-12-07T01:40:00+09:00 -> 20261207_00.json
  assert.equal(
    amedasPointUrlFromLatest('2026-12-06T16:40:00Z'),
    'https://www.jma.go.jp/bosai/amedas/data/point/61286/20261207_00.json',
  );
  // 2026-12-06T17:50:00+09:00 -> 20261206_15.json
  assert.equal(
    amedasPointUrlFromLatest('2026-12-06T17:50:00+09:00'),
    'https://www.jma.go.jp/bosai/amedas/data/point/61286/20261206_15.json',
  );
  assert.equal(amedasPointUrlFromLatest('not-a-date'), null);
});

test('parseJmaForecast & parseJmaAmedasPoint extract Kyoto 260010 forecast and quality-0 observations', () => {
  const rawForecast = [
    {
      reportDatetime: '2026-12-06T17:00:00+09:00',
      timeSeries: [
        {
          areas: [
            { area: { code: '260020', name: '京都府北部' }, weatherCodes: ['200'], weathers: ['くもり'] },
            { area: { code: '260010', name: '京都府南部' }, weatherCodes: ['101'], weathers: ['晴れ　時々　くもり'] },
          ],
        },
      ],
    },
  ];
  const fc = parseJmaForecast(rawForecast);
  assert.ok(fc);
  assert.equal(fc.weatherCode, '101');
  assert.equal(fc.areaName, '京都府南部');

  const rawAmedas = {
    '20261206175000': {
      temp: [9.4, 0],
      humidity: [62, 0],
      wind: [3.2, 0],
      windDirection: [12, 0], // W = 270 deg
      precipitation1h: [0.0, 0],
      snow: [null, 2],
    },
    '20261206180000': {
      temp: [8.8, 0],
      humidity: [65, 0],
      wind: [4.0, 0],
      windDirection: [16, 0], // North = 0 deg
      precipitation1h: [0.0, 0],
      snow: [0, 0],
    },
  };
  const obs = parseJmaAmedasPoint(rawAmedas);
  assert.ok(obs);
  assert.equal(obs.observedAt, '2026-12-06T18:00:00+09:00');
  assert.equal(obs.tempC, 8.8);
  assert.equal(obs.humidityPct, 65);
  assert.equal(obs.windMs, 4.0);
  assert.equal(obs.windFromDeg, 0);
});

test('fetchLiveKyotoWeather gracefully degrades, shares AbortSignal, and calibrates ground snow', async () => {
  const seenSignals = [];
  const mockFetch = async (url, init) => {
    if (init?.signal) seenSignals.push(init.signal);
    if (url === JMA_KYOTO_FORECAST_URL) {
      return new Response(
        JSON.stringify([
          {
            reportDatetime: '2026-12-06T17:00:00+09:00',
            timeSeries: [{ areas: [{ area: { code: '260010', name: '京都府南部' }, weatherCodes: ['400'], weathers: ['雪'] }] }],
          },
        ]),
        { status: 200 },
      );
    }
    if (url === JMA_AMEDAS_LATEST_URL) {
      return new Response('2026-12-06T18:10:00+09:00', { status: 200 });
    }
    if (url.endsWith('/61286/20261206_18.json')) {
      return new Response(
        JSON.stringify({
          '20261206181000': {
            temp: [1.2, 0],
            humidity: [88, 0],
            wind: [6.0, 0],
            windDirection: [12, 0], // 12 * 22.5 = 270° (West wind -> blows East [+v, 0])
            precipitation1h: [2.5, 0],
            snow: [4, 0],
          },
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const live = await fetchLiveKyotoWeather(mockFetch, new Date('2026-12-06T09:15:00Z'));
  assert.equal(live.category, 'snow');
  assert.ok(live.snowIntensity > 0.5);
  assert.equal(seenSignals.length, 3);
  assert.ok(seenSignals.every((s) => s === seenSignals[0]), 'forecast and 2-step AMeDAS share one deadline signal');
  assert.equal(CJK.test(live.summaryEn), false);

  const noGroundSnow = buildLiveKyotoWeather(
    { areaName: '京都府南部', reportDatetime: '2026-12-06T17:00:00+09:00', weatherCode: '104', weatherTextJa: '晴時々雪' },
    { observedAt: '2026-12-06T18:00:00+09:00', tempC: 3.5, humidityPct: 60, windMs: 2, windFromDeg: 0, precip1hMm: 0, snowCm: 0 },
  );
  assert.equal(noGroundSnow.snowIntensity, 0, 'flurry telop with 0 cm ground snow avoids coating the basin');

  const cloud = liveCloudWeather(live, 42, 'winter');
  assert.ok(cloud.base >= 850 && cloud.top <= 8500);
  assert.ok(cloud.cover >= 0.14 && cloud.cover <= 0.64);
  // West wind (from 270 deg) drifts East (+x, near-zero z)
  assert.ok(cloud.wind[0] > 0.0005 && Math.abs(cloud.wind[1]) < 1e-6);

  // North wind (from 0 deg) drifts South (near-zero x, +z)
  const northWind = liveCloudWeather({ ...live, windFromDeg: 0, windMs: 5 }, 42, 'winter');
  assert.ok(Math.abs(northWind.wind[0]) < 1e-6 && northWind.wind[1] > 0.0005);

  // Forecast-only fallback when AMeDAS fails
  const forecastOnly = buildLiveKyotoWeather(
    { areaName: '京都府南部', reportDatetime: '2026-12-06T17:00:00+09:00', weatherCode: '100', weatherTextJa: '晴れ' },
    null,
  );
  assert.equal(forecastOnly.category, 'clear');
  assert.equal(forecastOnly.tempC, null);

  await assert.rejects(() => fetchLiveKyotoWeather(async () => new Response('err', { status: 503 })), /No JMA/);
});

test('KyotoHero.astro, home.ts, and MapSources.astro wire opt-in JMA live weather safely', () => {
  const hero = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  assert.match(hero, /data-live-weather-toggle/);
  assert.match(hero, /data-live-weather-meta/);
  assert.match(hero, /\.no-3d \.live-weather-meta/);

  const home = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  assert.match(home, /fetchLiveLocalWeather\(/);
  const liveWeatherMod = readFileSync(new URL('../src/scripts/hero/live-weather.ts', import.meta.url), 'utf8');
  assert.match(liveWeatherMod, /\/api\/kyoto-weather\.json/);

  const sources = readFileSync(new URL('../src/components/MapSources.astro', import.meta.url), 'utf8');
  assert.match(sources, /https:\/\/www\.jma\.go\.jp\//);

  const footer = readFileSync(new URL('../src/components/SiteFooter.astro', import.meta.url), 'utf8');
  assert.match(footer, /https:\/\/www\.jma\.go\.jp\//);
  assert.match(hero, /JMA/);
});
