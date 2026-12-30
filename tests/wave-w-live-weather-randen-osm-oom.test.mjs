import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import {
  buildOpenMeteoUrl,
  classifyWmoWeatherCode,
  clearLiveWeatherCache,
  fetchLiveLocalWeather,
  isInsideKyotoWeatherArea,
  parseOpenMeteoResponse,
} from '../src/scripts/hero/live-weather.ts';
import {
  clearMobileOomRecovery,
  detectMobileOomRecovery,
  isInAppBrowser,
  MOBILE_OOM_ALIVE_KEY,
  MOBILE_OOM_COUNT_KEY,
} from '../src/scripts/hero/mobile-oom-guard.ts';
import {
  getDefaultKyotoStreetMeta,
  loadOptionalOsmStreetMeta,
  OSM_STREET_META_VERSION,
  OSM_TURN_BIT,
  parseOsmStreetMeta,
  resolveOsmTurnStencilCell,
  turnMaskToStencilCell,
} from '../src/scripts/hero/osm-street-meta.ts';
import { resolveQuickModeKey } from '../src/scripts/hero/quick-mode-switch.ts';
import {
  buildJapaneseStreetKitAsync,
  buildRandenTramTrackGeometry,
  japaneseStreetBudgetForTier,
  RANDEN_SANJO_SHARED_TRACK,
} from '../src/scripts/hero/japanese-street-kit.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('Wave W Open-Meteo live weather: WMO classification, JMA fallback in Kyoto, nationwide direct fetch & spatial cache', async () => {
  assert.equal(classifyWmoWeatherCode(0, 5).category, 'clear');
  assert.equal(classifyWmoWeatherCode(2, 45).category, 'partly-cloudy');
  assert.equal(classifyWmoWeatherCode(3, 92).category, 'cloudy');
  assert.equal(classifyWmoWeatherCode(63, 90).category, 'rain');
  const snow = classifyWmoWeatherCode(75, 95);
  assert.equal(snow.category, 'snow');
  assert.ok(snow.snowIntensity >= 0.9);
  assert.equal(classifyWmoWeatherCode(95, 98).category, 'storm');

  const url = buildOpenMeteoUrl(35.6812, 139.7671);
  assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?/);
  assert.match(url, /latitude=35\.6812/);
  assert.match(url, /longitude=139\.7671/);
  assert.equal(isInsideKyotoWeatherArea(35.0116, 135.7681), true);
  assert.equal(isInsideKyotoWeatherArea(43.0621, 141.3544), false);

  const parsed = parseOpenMeteoResponse({
    current: {
      time: '2026-12-30T14:00',
      temperature_2m: 4.5,
      relative_humidity_2m: 68,
      precipitation: 0.4,
      rain: 0.0,
      snowfall: 1.2,
      weather_code: 73,
      cloud_cover: 88,
      wind_speed_10m: 4.2,
      wind_direction_10m: 315,
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.source, 'open-meteo');
  assert.equal(parsed.category, 'snow');
  assert.equal(parsed.tempC, 4.5);
  assert.equal(parsed.windMs, 4.2);

  // Kyoto falls back from failed /api/kyoto-weather.json to Open-Meteo CORS
  clearLiveWeatherCache();
  const seenUrls = [];
  const mockFetch = async (reqUrl) => {
    const s = String(reqUrl);
    seenUrls.push(s);
    if (s.includes('/api/kyoto-weather.json')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        current: {
          time: '2026-12-30T15:00',
          temperature_2m: 11.2,
          relative_humidity_2m: 54,
          precipitation: 0,
          snowfall: 0,
          weather_code: 1,
          cloud_cover: 20,
          wind_speed_10m: 2.3,
          wind_direction_10m: 180,
        },
      }),
    };
  };

  const kyoto = await fetchLiveLocalWeather(35.01, 135.76, { fetchImpl: mockFetch, nowMs: 100_000 });
  assert.equal(kyoto.source, 'open-meteo');
  assert.equal(kyoto.category, 'clear');
  assert.equal(seenUrls.length, 2, 'Kyoto should try JMA first then fall back to Open-Meteo');

  // Cached hit inside same ~5 km bucket skips network
  const kyotoCached = await fetchLiveLocalWeather(35.012, 135.762, { fetchImpl: mockFetch, nowMs: 160_000 });
  assert.equal(kyotoCached.tempC, 11.2);
  assert.equal(seenUrls.length, 2, 'cached spatial bucket should not re-fetch');

  // Sapporo skips JMA and queries Open-Meteo directly
  const sapporo = await fetchLiveLocalWeather(43.06, 141.35, { fetchImpl: mockFetch, nowMs: 160_000 });
  assert.equal(sapporo.source, 'open-meteo');
  assert.equal(seenUrls.length, 3);
  assert.match(seenUrls[2], /api\.open-meteo\.com/);
});

test('Wave W Mobile OOM crash-loop guard: in-app UA detection, again=0/1/2 overrides & abrupt-kill escalation', () => {
  assert.equal(isInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Instagram 340.0'), true);
  assert.equal(isInAppBrowser('Mozilla/5.0 (iPhone) Line/14.12.0'), true);
  assert.equal(isInAppBrowser('Mozilla/5.0 (Linux; Android 14) TwitterAndroid'), true);
  assert.equal(isInAppBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0'), false);

  // Desktop stays normal regardless of storage
  const deskStorage = createMemoryStorage();
  deskStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(100_000));
  assert.equal(
    detectMobileOomRecovery({ coarse: false, userAgent: 'Chrome/131', storage: deskStorage, nowMs: 105_000 }).mode,
    'normal',
  );

  // Query overrides (?again=0/1/2)
  assert.equal(detectMobileOomRecovery({ coarse: false, search: '?again=1' }).mode, 'safe-lite');
  assert.equal(detectMobileOomRecovery({ coarse: false, search: '?again=2' }).mode, 'manual-gate');
  assert.equal(detectMobileOomRecovery({ coarse: true, search: '?again=0' }).mode, 'normal');

  // Mobile abrupt OOM kill escalation: 1st kill -> safe-lite, 2nd kill -> manual-gate
  const mobStorage = createMemoryStorage();
  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(200_000));
  const d1 = detectMobileOomRecovery({ coarse: true, userAgent: 'Instagram', storage: mobStorage, nowMs: 212_000 });
  assert.equal(d1.mode, 'safe-lite');
  assert.equal(d1.crashCount, 1);

  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(220_000));
  const d2 = detectMobileOomRecovery({ coarse: true, userAgent: 'Instagram', storage: mobStorage, nowMs: 228_000 });
  assert.equal(d2.mode, 'manual-gate');
  assert.equal(d2.crashCount, 2);

  clearMobileOomRecovery(mobStorage);
  assert.equal(mobStorage.getItem(MOBILE_OOM_ALIVE_KEY), null);
  assert.equal(mobStorage.getItem(MOBILE_OOM_COUNT_KEY), null);
  assert.equal(detectMobileOomRecovery({ coarse: true, storage: mobStorage, nowMs: 240_000 }).mode, 'normal');

  // Stale heartbeat (> 45 s) does not falsely trigger recovery
  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(100_000));
  assert.equal(detectMobileOomRecovery({ coarse: true, storage: mobStorage, nowMs: 200_000 }).mode, 'normal');
});

test('Wave W winter snowy-road tire ruts, cumulus cell lifecycle & cloud-break crepuscular rays keep GLSL safe and Early-Z pure', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  assert.match(terrainSrc, /float snowRoadAmt = smoothstep\(\.22, \.75, uSnow \* uSnowLatScale\)/);
  assert.match(terrainSrc, /float snowTireRut =/);
  assert.match(terrainSrc, /if \(snowWetRut > \.01\)/);

  const cloudsV2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(cloudsV2Fs, /float cumulusCellLife\(vec2 windPosXZ\)/);
  assert.match(cloudsV2Fs, /float lifeClock = mod\(length\(uWind\) \* \.00032, 6283\.1853\);/);
  assert.match(cloudsV2Fs, /effCol\.r = col\.r \* mix\(1\., mix\(\.76, 1\., cellLife\), lifeW\);/);
  assert.doesNotMatch(cloudsV2Fs.slice(cloudsV2Fs.indexOf('cumulusCellLife'), cloudsV2Fs.indexOf('float densityV2')), /\buTime\b/);

  const sunRaysSrc = fs.readFileSync(path.resolve('src/scripts/hero/sun-rays.ts'), 'utf8');
  assert.match(sunRaysSrc, /float framedGap = smoothstep\(\.055, \.34, nearOcc\) \* lit;/);
  assert.match(sunRaysSrc, /float stripes = mb > 1e-4 \? pow\(mb, 1\.65\) : 0\.;/);
});

test('Wave W OSM street-meta loader, Kyoto Randen tram track inlay & blue bicycle nav arrows build cleanly', async () => {
  const seed = getDefaultKyotoStreetMeta();
  assert.equal(seed.v, OSM_STREET_META_VERSION);
  assert.ok(seed.roads.length >= 6);

  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.left | OSM_TURN_BIT.through), 5);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.right), 3);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.left), 4);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.through), 2);
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, 1, 0), 5);
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, 1, 1), 3);

  // Gzipped optional sidecar loading + graceful fallback on HTTP 404
  const payload = {
    v: 1,
    roads: [{ id: 1, hw: 'primary', lanes: 4, tf: [OSM_TURN_BIT.right], pts: [0, 0, 0, 100] }],
    pylons: [{ id: 10, x: -5000, z: 1000, kv: 275, h: 48 }],
    gantries: [],
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const loadedGz = await loadOptionalOsmStreetMeta('/kyoto/street-meta.json.gz', {
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) }),
  });
  assert.equal(loadedGz.pylons.length, 1);
  assert.equal(loadedGz.pylons[0].h, 48);
  assert.equal(parseOsmStreetMeta({ v: 999 }), null);

  const fallbackMeta = await loadOptionalOsmStreetMeta('/kyoto/missing.json.gz', {
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(fallbackMeta.roads.length, seed.roads.length);

  // Randen Sanjo-dori shared tram track geometry
  const hf = { height: () => 42 };
  const builtRanden = buildRandenTramTrackGeometry(hf);
  assert.ok(RANDEN_SANJO_SHARED_TRACK.length >= 12);
  assert.ok(builtRanden.segmentCount >= 80);
  const posAttr = builtRanden.geometry.getAttribute('position');
  const anchorAttr = builtRanden.geometry.getAttribute('aAnchor');
  assert.ok(anchorAttr, 'Randen tram tracks must provide per-segment aAnchor culling attribute');
  assert.equal(anchorAttr.count, posAttr.count);
  for (let i = 0; i < posAttr.count; i++) {
    assert.ok(Number.isFinite(posAttr.getY(i)));
  }
  builtRanden.geometry.dispose();

  // Full street kit build with real createEnv() + wide Kyoto avenue for blue bicycle arrows & Randen tracks
  const env = createEnv();
  const lines = [
    { kind: LINE.road, attr: 4, pts: new Float32Array([-3200, -525, -2600, -525]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([-2900, -900, -2900, -150]) },
  ];
  assert.equal(japaneseStreetBudgetForTier(0).maxBikeArrows, 0);
  assert.ok(japaneseStreetBudgetForTier(2).maxBikeArrows > 0);

  const kit = await buildJapaneseStreetKitAsync(env, hf, lines, undefined, {
    tier: 2,
    streetMeta: seed,
    includeRandenTracks: true,
    yieldSlice: async () => {},
  });
  assert.ok(kit.counts.bikeArrows > 0, 'wide Kyoto avenue should place blue bicycle nav arrows');
  assert.ok(kit.counts.randenTrackSegments >= 80, 'Kyoto kit should include Randen Sanjo-dori tram track inlay');

  const streetGroup = kit.group.getObjectByName('japanese-street-kit-street');
  const bikeMesh = streetGroup.getObjectByName('jp-bike-nav-arrows');
  const randenMesh = streetGroup.getObjectByName('jp-randen-tram-tracks');
  assert.ok(bikeMesh, 'jp-bike-nav-arrows mesh should mount inside streetGroup');
  assert.ok(randenMesh, 'jp-randen-tram-tracks mesh should mount inside streetGroup');

  // Verify shader contracts against real ENV_GLSL
  for (const mesh of [bikeMesh, randenMesh]) {
    const mat = mesh.material;
    assert.match(mat.fragmentShader, /applyHaze\([^)]*,[^)]*,[^)]*\)/);
    assert.doesNotMatch(mat.fragmentShader, /\buSkyCol\b|\buGroundCol\b/);
  }
  assert.ok(ENV_GLSL.includes('skyLight'));

  // Reflection-safe user visibility toggle
  kit.setUserVisible(false);
  assert.equal(kit.group.visible, true);
  assert.equal(streetGroup.visible, false);
  kit.dispose();
});

test('Wave W unified 1-key mode switch maps 1-5 cleanly and preserves airliner camera digits', () => {
  assert.equal(resolveQuickModeKey('Digit1', { shiftKey: false, inAirliner: false }), 'walk');
  assert.equal(resolveQuickModeKey('Digit2', { shiftKey: false, inAirliner: false }), 'eagle');
  assert.equal(resolveQuickModeKey('Digit3', { shiftKey: false, inAirliner: false }), 'car');
  assert.equal(resolveQuickModeKey('Digit4', { shiftKey: false, inAirliner: false }), 'cat');
  assert.equal(resolveQuickModeKey('Digit5', { shiftKey: false, inAirliner: false }), 'airliner');
  // Inside airliner, plain 1..5 stay reserved for cockpit/chase/wing camera views
  assert.equal(resolveQuickModeKey('Digit1', { shiftKey: false, inAirliner: true }), null);
  assert.equal(resolveQuickModeKey('Digit3', { shiftKey: false, inAirliner: true }), null);
  // Shift+1..5 switches mode even from inside airliner
  assert.equal(resolveQuickModeKey('Digit1', { shiftKey: true, inAirliner: true }), 'walk');
  assert.equal(resolveQuickModeKey('Digit3', { shiftKey: true, inAirliner: true }), 'car');
  assert.equal(resolveQuickModeKey('KeyW', { shiftKey: false, inAirliner: false }), null);
});
