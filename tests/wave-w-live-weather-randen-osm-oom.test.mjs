import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import * as THREE from 'three';

import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import { liveCloudWeather } from '../src/scripts/hero/cloud-weather.ts';
import {
  buildOpenMeteoUrl,
  classifyWmoWeatherCode,
  clearLiveWeatherCache,
  fetchLiveLocalWeather,
  isInsideKyotoWeatherArea,
  liveWeatherBucketKey,
  parseOpenMeteoResponse,
} from '../src/scripts/hero/live-weather.ts';
import {
  armMobileOomSafeLiteRetry,
  clearMobileOomRecovery,
  detectMobileOomRecovery,
  isInAppBrowser,
  MOBILE_OOM_ALIVE_KEY,
  MOBILE_OOM_COUNT_KEY,
  startMobileOomHeartbeat,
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
  planJapaneseStreetKitAsync,
  RANDEN_SANJO_SHARED_TRACK,
} from '../src/scripts/hero/japanese-street-kit.ts';
import { LINE, loadLines } from '../src/scripts/hero/lines-data.ts';
import { loadBuildings } from '../src/scripts/hero/buildings-data.ts';
import { createBuildingMask, createExactBuildingFootprintFromCsr } from '../src/scripts/hero/vegetation-mask.ts';
import {
  buildVoxelRoads,
  resolveClampedSideClearance,
  smoothPolylineClearances,
} from '../src/scripts/hero/voxel/voxel-roads.ts';
import { VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS } from '../src/scripts/hero/voxel/voxel-buildings.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function assertNoInvertedNumericSmoothstep(glsl, label) {
  for (const m of glsl.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
    assert.ok(Number(m[1]) < Number(m[2]), `${label}: inverted smoothstep(${m[1]}, ${m[2]})`);
  }
}

test('Wave W Open-Meteo live weather: WMO classification, snow promotion, empty reject, abort, TTL expiry & liveCloudWeather', async () => {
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
  assert.equal(liveWeatherBucketKey(35.0116, 135.7681), liveWeatherBucketKey(35.012, 135.762));
  assert.notEqual(liveWeatherBucketKey(35.0116, 135.7681), liveWeatherBucketKey(35.6812, 139.7671));

  // Empty `{ current: {} }` must return null instead of synthetic partly-cloudy
  assert.equal(parseOpenMeteoResponse({ current: {} }), null);

  // Active snowfall with cloudy/rain WMO code promotes category to 'snow' and updates bilingual summary
  const mixedSleet = parseOpenMeteoResponse({
    current: { time: '2026-12-30T14:00', weather_code: 3, cloud_cover: 85, snowfall: 0.6 },
  });
  assert.ok(mixedSleet);
  assert.equal(mixedSleet.category, 'snow');
  assert.equal(mixedSleet.summaryJa, 'みぞれ・雪');
  assert.equal(mixedSleet.summaryEn, 'Snow / Sleet');
  assert.ok(mixedSleet.snowIntensity > 0.5);

  // Compatible with liveCloudWeather() when source === 'open-meteo'
  const cw = liveCloudWeather(mixedSleet, 12, 'winter');
  assert.ok(cw && Number.isFinite(cw.cover) && cw.cover > 0.3);

  // Kyoto falls back from failed /api/kyoto-weather.json to Open-Meteo CORS, caches inside TTL, expires after 5 min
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

  // After 5-minute TTL expires, re-fetches cleanly
  await fetchLiveLocalWeather(35.012, 135.762, { fetchImpl: mockFetch, nowMs: 420_000 });
  assert.equal(seenUrls.length, 4, 'expired cache bucket must re-fetch');

  // AbortSignal during Kyoto JMA probe must abort immediately without falling back to Open-Meteo
  clearLiveWeatherCache();
  const abortCtrl = new AbortController();
  let abortCalls = 0;
  await assert.rejects(
    fetchLiveLocalWeather(35.01, 135.76, {
      signal: abortCtrl.signal,
      fetchImpl: async () => {
        abortCalls++;
        abortCtrl.abort();
        throw new Error('aborted');
      },
    }),
  );
  assert.equal(abortCalls, 1, 'aborted JMA probe must not issue follow-up Open-Meteo request');

  // Sapporo skips JMA and queries Open-Meteo directly
  const sapporoUrls = [];
  const sapporo = await fetchLiveLocalWeather(43.06, 141.35, {
    fetchImpl: async (u) => {
      sapporoUrls.push(String(u));
      return mockFetch(u);
    },
    nowMs: 160_000,
  });
  assert.equal(sapporo.source, 'open-meteo');
  assert.equal(sapporoUrls.length, 1);
  assert.match(sapporoUrls[0], /api\.open-meteo\.com/);
});

test('Wave W Mobile OOM crash-loop guard: in-app UA, empty ?again=, clean safe-lite retry, escalation & 6h TTL expiry', () => {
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

  // Query overrides (?again=0/1/2) & empty `?again=` must NOT coerce to 0
  assert.equal(detectMobileOomRecovery({ coarse: false, search: '?again=1' }).mode, 'safe-lite');
  assert.equal(detectMobileOomRecovery({ coarse: false, search: '?again=2' }).mode, 'manual-gate');
  assert.equal(detectMobileOomRecovery({ coarse: true, search: '?again=0' }).mode, 'normal');

  const mobStorage = createMemoryStorage();
  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(200_000));
  assert.equal(
    detectMobileOomRecovery({ coarse: true, search: '?again=', storage: mobStorage, nowMs: 210_000 }).mode,
    'safe-lite',
    'empty ?again= must ignore query override and still detect OOM crash',
  );

  // Second abrupt kill escalates 1 -> 2 (manual-gate)
  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(220_000));
  const d2 = detectMobileOomRecovery({ coarse: true, userAgent: 'Instagram', storage: mobStorage, nowMs: 228_000 });
  assert.equal(d2.mode, 'manual-gate');
  assert.equal(d2.crashCount, 2);

  // Clicking manual-gate retry arms one-shot safe-lite without sticky ?again=1 URL
  armMobileOomSafeLiteRetry(mobStorage, 240_000);
  const retryBoot = detectMobileOomRecovery({ coarse: true, storage: mobStorage, nowMs: 245_000 });
  assert.equal(retryBoot.mode, 'safe-lite');
  assert.equal(retryBoot.forcedByQuery, false);

  // If safe-lite itself OOM-crashes again, it MUST re-escalate 1 -> 2 (manual-gate) cleanly
  mobStorage.setItem(MOBILE_OOM_ALIVE_KEY, String(250_000));
  const reEscalated = detectMobileOomRecovery({ coarse: true, storage: mobStorage, nowMs: 258_000 });
  assert.equal(reEscalated.mode, 'manual-gate');
  assert.equal(reEscalated.crashCount, 2);

  // Returning > 6 hours later automatically expires stale manual-gate so user isn't permanently locked out
  const afterExpiry = detectMobileOomRecovery({
    coarse: true,
    storage: mobStorage,
    nowMs: 258_000 + 7 * 60 * 60 * 1000,
  });
  assert.equal(afterExpiry.mode, 'normal');
  assert.equal(mobStorage.getItem(MOBILE_OOM_COUNT_KEY), null);

  clearMobileOomRecovery(mobStorage);
  assert.equal(typeof startMobileOomHeartbeat({ coarse: true, storage: mobStorage }), 'function');
});

test('Wave W winter snowy-road tire ruts, cumulus cell lifecycle (uWind / K) & crepuscular rays keep GLSL safe', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  assert.match(terrainSrc, /float snowRoadAmt = smoothstep\(\.22, \.75, uSnow \* uSnowLatScale\)/);
  assert.match(terrainSrc, /float snowTireRut =/);
  assert.match(terrainSrc, /vec3 reflR = reflect\(-vDirR, n\);/);
  assert.match(terrainSrc, /min\(skyColor\(normalize\(vec3\(reflR\.x, max\(reflR\.y, \.05\), reflR\.z\)\)\), vec3\(1\.1\)\)/);

  const voxelShadeSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-shader.ts'), 'utf8');
  assert.match(voxelShadeSrc, /roadSnowWetRut/);
  assert.match(voxelShadeSrc, /min\(skyColor\(normalize\(vec3\(reflRut\.x, max\(reflRut\.y, \.05\), reflRut\.z\)\)\), vec3\(1\.1\)\)/);
  assert.match(voxelShadeSrc, /surfLuma < \.085 && voxelUv\.x > 420\. && voxelUv\.x < 580\./, 'intersection pads use dedicated radial snow-clearing branch');
  assert.doesNotMatch(voxelShadeSrc, /pow\([^,]+,\s*2\.?\s*\)/, 'avoid pow(signed, 2.) NaN UB on ANGLE/D3D11');
  assertNoInvertedNumericSmoothstep(voxelShadeSrc, 'voxel-shader.ts');
  assertNoInvertedNumericSmoothstep(terrainSrc, 'voxel-terrain.ts');

  const cloudsV2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  const lifeBlock = cloudsV2Fs.slice(cloudsV2Fs.indexOf('cumulusCellLife'), cloudsV2Fs.indexOf('float densityV2'));
  assert.match(lifeBlock, /mod\(uConvectPhase \* \.0055, 4000\.0\)/, 'cumulusCellLife must run off independent uConvectPhase');
  assert.doesNotMatch(lifeBlock, /\buTime\b/, 'cumulusCellLife must use uConvectPhase so reducedMotion/World Freeze pause cleanly');
  assert.match(cloudsV2Fs, /float effGrowth = clamp\(cellGrowth \+ formBias \* \.28 \* smoothstep\(\.02, \.38, cellGrowth \+ \.24\), 0\., 1\.\);/);
  assert.match(cloudsV2Fs, /float widthLife = smoothstep\(\.04, \.46, effGrowth\);/);
  assert.match(cloudsV2Fs, /float topLife = clamp\(smoothstep\(\.16, \.92, effGrowth\) \* vertGrowth, 0\., 1\.\);/);
  assert.match(cloudsV2Fs, /effCol\.r = min\(col\.r, col\.r \* mix\(1\., mix\(\.20, 1\., topLife\), lifeW\)\);/);
  assertNoInvertedNumericSmoothstep(cloudsV2Fs, 'clouds-v2-shader.ts');

  const sunRaysSrc = fs.readFileSync(path.resolve('src/scripts/hero/sun-rays.ts'), 'utf8');
  assert.match(sunRaysSrc, /float framedGap = smoothstep\(\.055, \.34, nearOcc\) \* lit;/);
  assert.match(sunRaysSrc, /float stripes = mb > 1e-4 \? pow\(mb, 1\.65\) : 0\.;/);
});

test('Wave W OSM street-meta (>128KB gzip no-deadlock & lane-count mapping), left-hand bike arrows & road-aligned Randen tracks', async (t) => {
  const seed = getDefaultKyotoStreetMeta();
  assert.equal(seed.v, OSM_STREET_META_VERSION);
  assert.ok(seed.roads.length >= 6);

  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.left | OSM_TURN_BIT.through), 5);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.right), 3);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.left), 4);
  assert.equal(turnMaskToStencilCell(OSM_TURN_BIT.through), 2);
  // Forward + backward (tb) lookup + mismatched laneCount mapping (3 rendered lanes vs 2 OSM masks -> middle is through)
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, 1, 0, 28, 3), 5);
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, 1, 1, 28, 3), 2);
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, 1, 2, 28, 3), 3);
  assert.equal(resolveOsmTurnStencilCell(seed, 0, 120, 0, -1, 2, 28, 3), 3);
  assert.equal(resolveOsmTurnStencilCell(seed, -500, 0, -1, 0, 1, 28, 3), 2, '3 lanes vs 2-mask OSM keeps middle lane through');
  assert.equal(resolveOsmTurnStencilCell(seed, -500, 0, -1, 0, 2, 28, 3), 3, '3 lanes vs 2-mask OSM maps inner lane to masks[last]');
  assert.equal(resolveOsmTurnStencilCell(seed, 0, -816, 1, 0, 1, 28, 2), 3, '2 lanes vs 3-mask OSM maps inner lane to right turn');

  // Large >128 KB uncompressed gzip payload must decompress cleanly without DecompressionStream backpressure deadlock!
  const manyPylons = Array.from({ length: 4200 }, (_, i) => ({
    id: i + 1,
    x: -5000 + i * 2,
    z: 1000 + (i % 7) * 5,
    kv: 275,
    h: 48,
  }));
  const largePayloadJson = JSON.stringify({
    v: 1,
    roads: [{ id: 1, hw: 'primary', lanes: 4, tf: [OSM_TURN_BIT.right], pts: [0, 0, 0, 100] }],
    pylons: manyPylons,
    gantries: [],
  });
  assert.ok(largePayloadJson.length > 150_000, 'test payload must exceed 64 KB stream buffer to catch backpressure deadlocks');
  const gz = zlib.gzipSync(Buffer.from(largePayloadJson, 'utf8'));
  const loadedGz = await loadOptionalOsmStreetMeta('/kyoto/street-meta.json.gz', {
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) }),
  });
  assert.equal(loadedGz.pylons.length, 4200);
  assert.equal(loadedGz.pylons[0].h, 48);
  assert.equal(parseOsmStreetMeta({ v: 999 }), null);

  const fallbackMeta = await loadOptionalOsmStreetMeta('/kyoto/missing.json.gz', {
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(fallbackMeta.roads.length, seed.roads.length);

  // Geometric left-hand traffic verification for blue bicycle nav arrows (`jp-bike-nav-arrows`)
  const hf = { height: () => 42 };
  const ewRoadZ = -525;
  const plan = await planJapaneseStreetKitAsync(
    hf,
    [{ kind: LINE.road, attr: 4, pts: new Float32Array([-3200, ewRoadZ, -2600, ewRoadZ]) }],
    undefined,
    { tier: 2, yieldSlice: async () => {}, includeSkylinePylons: false },
  );
  assert.ok(plan.bikeArrows.length >= 4, 'expected bike arrows along both directions of E-W avenue');
  let sawEast = false;
  let sawWest = false;
  for (const a of plan.bikeArrows) {
    // Chevron local tip is -Z; after Y rotation by yaw, world forward = (-sin(yaw), -cos(yaw))
    const fwdX = -Math.sin(a.yaw);
    const fwdZ = -Math.cos(a.yaw);
    // In right-handed Y-up (+X east, +Z south), left of forward (fwdX, fwdZ) is (+fwdZ, -fwdX)
    const leftX = fwdZ;
    const leftZ = -fwdX;
    const latOffsetDotLeft = (a.x - a.x) * leftX + (a.z - ewRoadZ) * leftZ;
    assert.ok(
      latOffsetDotLeft > 1.5,
      `bike arrow must be on LEFT curb of travel direction (got dot=${latOffsetDotLeft.toFixed(2)}, yaw=${a.yaw.toFixed(2)})`,
    );
    if (fwdX > 0.8) sawEast = true;
    if (fwdX < -0.8) sawWest = true;
  }
  assert.ok(sawEast && sawWest, 'expected left-hand bike arrows in both eastbound and westbound directions');

  // Verify RANDEN_SANJO_SHARED_TRACK stays strictly aligned with real Sanjo-dori in public/kyoto/lines.bin (no off-road ROW!)
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const rel = String(u).replace(/^\/+/, '');
    const p = path.resolve('public', rel);
    let b = fs.readFileSync(p);
    if (p.endsWith('.bin') && b[0] === 0x1f && b[1] === 0x8b) b = zlib.gunzipSync(b);
    return new Response(b);
  };
  t.after(() => { globalThis.fetch = origFetch; });
  const kyotoLines = await loadLines();
  const majorRoads = kyotoLines.filter((f) => f.kind === LINE.road && (f.attr & 15) >= 2 && (f.attr >> 4) !== 3);
  for (const [rx, rz] of RANDEN_SANJO_SHARED_TRACK) {
    let minD = Infinity;
    for (const r of majorRoads) {
      for (let i = 0; i < r.pts.length - 2; i += 2) {
        const ax = r.pts[i], az = r.pts[i + 1], bx = r.pts[i + 2], bz = r.pts[i + 3];
        const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
        if (l2 < 1e-4) continue;
        const u = Math.max(0, Math.min(1, ((rx - ax) * dx + (rz - az) * dz) / l2));
        const d = Math.hypot(rx - (ax + dx * u), rz - (az + dz * u));
        if (d < minD) minD = d;
      }
    }
    assert.ok(minD <= 10.5, `Randen track point (${rx}, ${rz}) must stay on Sanjo-dori roadway (nearest major road ${minD.toFixed(1)} m)`);
  }

  // Full street kit build + shader contracts + upward CCW (+Y) winding verification on Randen tram tracks
  const builtRanden = buildRandenTramTrackGeometry(hf);
  assert.ok(RANDEN_SANJO_SHARED_TRACK.length >= 12);
  assert.ok(builtRanden.segmentCount >= 70);
  {
    const rPos = builtRanden.geometry.getAttribute('position');
    const rIdx = builtRanden.geometry.getIndex();
    assert.ok(rIdx && rIdx.count >= 6);
    for (let t = 0; t < Math.min(rIdx.count, 120); t += 3) {
      const i0 = rIdx.getX(t), i1 = rIdx.getX(t + 1), i2 = rIdx.getX(t + 2);
      const e1x = rPos.getX(i1) - rPos.getX(i0), e1z = rPos.getZ(i1) - rPos.getZ(i0);
      const e2x = rPos.getX(i2) - rPos.getX(i0), e2z = rPos.getZ(i2) - rPos.getZ(i0);
      const ny = e1z * e2x - e1x * e2z;
      assert.ok(ny > 0, `Randen track triangle ${t / 3} must be CCW upward (+Y), got ny=${ny}`);
    }
  }
  builtRanden.geometry.dispose();

  const env = createEnv();
  const kit = await buildJapaneseStreetKitAsync(
    env,
    hf,
    [
      { kind: LINE.road, attr: 4, pts: new Float32Array([-3200, -525, -2600, -525]) },
      { kind: LINE.road, attr: 3, pts: new Float32Array([-2900, -900, -2900, -150]) },
    ],
    undefined,
    { tier: 2, streetMeta: seed, includeRandenTracks: true, yieldSlice: async () => {} },
  );
  assert.equal(japaneseStreetBudgetForTier(0).maxBikeArrows, 0);
  assert.ok(kit.counts.bikeArrows > 0);
  assert.ok(kit.counts.randenTrackSegments >= 70);
  const streetGroup = kit.group.getObjectByName('japanese-street-kit-street');
  const bikeMesh = streetGroup.getObjectByName('jp-bike-nav-arrows');
  const randenMesh = streetGroup.getObjectByName('jp-randen-tram-tracks');
  for (const mesh of [bikeMesh, randenMesh]) {
    assert.match(mesh.material.fragmentShader, /applyHaze\([^)]*,[^)]*,[^)]*\)/);
    assert.doesNotMatch(mesh.material.fragmentShader, /\buSkyCol\b|\buGroundCol\b/);
  }
  assert.ok(ENV_GLSL.includes('skyLight'));
  kit.setUserVisible(false);
  assert.equal(kit.group.visible, true);
  assert.equal(streetGroup.visible, false);
  kit.dispose();
});

test('Road-building clearance clamping: real Kyoto buildings.bin + lines.bin has zero road intrusions on Sanjo-dori & Karasuma-Shijo', async (t) => {
  // Unit checks for monotonic envelope smoothing & side clearance split
  const spans = [{ ux: 1, uz: 0 }, { ux: 1, uz: 0 }, { ux: 1, uz: 0 }, { ux: 1, uz: 0 }, { ux: 1, uz: 0 }];
  const raw = [8.0, 15.0, 8.5, 15.0, 8.0];
  const env = smoothPolylineClearances(spans, raw, 2);
  for (let i = 0; i < raw.length; i++) assert.ok(env[i] <= raw[i], 'smoothed envelope must never exceed raw clearance');
  assert.equal(env[1], 8.0, 'narrow alley gap between buildings must not bulge road outward');

  const sanjoSide = resolveClampedSideClearance(7.5, 4, 12, 0.44, 2.2);
  assert.ok(sanjoSide.half + (sanjoSide.curb ? 0.44 : 0) + sanjoSide.walk <= 7.5, 'carriageway + curb + walk must fit strictly inside facade clearance');
  assert.ok(sanjoSide.half >= 5.0 && sanjoSide.walk >= 1.0, 'narrowed Sanjo-dori preserves 2-lane carriageway + sidewalk');

  // Verify against REAL public/kyoto/buildings.bin & public/kyoto/lines.bin
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const rel = String(u).replace(/^\/+/, '');
    const p = path.resolve('public', rel);
    let b = fs.readFileSync(p);
    if (p.endsWith('.bin') && b[0] === 0x1f && b[1] === 0x8b) b = zlib.gunzipSync(b);
    return new Response(b);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const [{ boxes, polys }, lines] = await Promise.all([loadBuildings(), loadLines()]);
  const csr = createBuildingMask(boxes, polys).toCsr();
  const exactFootprint = createExactBuildingFootprintFromCsr(csr, 0.25);
  const strictInside = createExactBuildingFootprintFromCsr(csr, 0.0);

  const mockEnv = createEnv();
  const rig = {
    uniforms: {
      uVLPos: { value: [] },
      uVLCol: { value: [] },
      uVLN: { value: 0 },
      uVLBounds: { value: new THREE.Vector4() },
    },
  };
  const hf = { height: () => 40 };
  const clamped = buildVoxelRoads(mockEnv, rig, hf, lines, undefined, {
    tier: 4,
    maxBuildsPerFrame: Infinity,
    isBuilding: exactFootprint,
  });

  for (const [label, cx, cz] of [
    ['Sanjo-Uzumasa', -3250, -524],
    ['Karasuma-Shijo', 14, 0],
  ]) {
    clamped.update(new THREE.Vector3(cx, 56, cz));
    let hitQuads = 0;
    clamped.group.traverse((o) => {
      if (!(o instanceof THREE.Mesh) || !o.visible || o.name.includes('warmup')) return;
      const pos = o.geometry.getAttribute('position');
      const nrm = o.geometry.getAttribute('normal');
      for (let v = 0; v < pos.count; v += 4) {
        if (nrm.getY(v) < 0.5) continue;
        const qx = (pos.getX(v) + pos.getX(v + 1) + pos.getX(v + 2) + pos.getX(v + 3)) * 0.25;
        const qz = (pos.getZ(v) + pos.getZ(v + 1) + pos.getZ(v + 2) + pos.getZ(v + 3)) * 0.25;
        if (Math.hypot(qx - cx, qz - cz) > 220) continue;
        let hit = strictInside(qx, qz);
        for (let k = 0; k < 4 && !hit; k++) {
          const px = pos.getX(v + k) * 0.96 + qx * 0.04;
          const pz = pos.getZ(v + k) * 0.96 + qz * 0.04;
          if (strictInside(px, pz)) hit = true;
        }
        if (hit) hitQuads++;
      }
    });
    assert.equal(hitQuads, 0, `${label}: expected ZERO 3D road quads intruding into real PLATEAU buildings`);
  }
  clamped.dispose();
});

test('Building architectural realism overhaul preserves Early-Z purity, facade micro-normals, balconies, framed windows & safe GLSL', () => {
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/, 'steady building FS must stay 100% Early-Z discard-free');
  for (const [label, fsSrc] of [
    ['VOXEL_BUILDING_STEADY_FS', VOXEL_BUILDING_STEADY_FS],
    ['VOXEL_BUILDING_FS', VOXEL_BUILDING_FS],
  ]) {
    assert.match(fsSrc, /float reliefY = 0\.;/);
    assert.match(fsSrc, /bool hasUrbanBalcony =/);
    assert.match(fsSrc, /float sashFrame =/);
    assert.match(fsSrc, /float sillLedge =/);
    assert.match(fsSrc, /float memSeam =/);
    assert.match(fsSrc, /shadeNormalW = normalize\(shadeNormalW \+ vec3\(0\., clamp\(reliefY/);
    assertNoInvertedNumericSmoothstep(fsSrc, label);
  }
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
