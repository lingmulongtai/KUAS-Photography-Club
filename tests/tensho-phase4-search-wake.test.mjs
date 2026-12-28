import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  clearPlaceSearchCache,
  isInJapanSearchBounds,
  parseCoordinateQuery,
  parseGsiAddressResults,
  searchCuratedSpots,
  searchJapanPlaces,
} from '../src/scripts/hero/place-search.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';

test('parseCoordinateQuery parses plain coords, full-width separators, and Google Maps URLs within Japan bounds', () => {
  // Plain Tokyo Station coordinates
  const c1 = parseCoordinateQuery('35.6812, 139.7671');
  assert.ok(c1);
  assert.equal(c1.source, 'coord');
  assert.ok(Math.abs(c1.lat - 35.6812) < 1e-4);
  assert.ok(Math.abs(c1.lon - 139.7671) < 1e-4);
  assert.ok(Number.isFinite(c1.wx) && Number.isFinite(c1.wz));

  // Full-width Japanese comma & N/E labels + trailing N/E without degree symbol
  const c2 = parseCoordinateQuery('N35.0116、E135.7681');
  const expectedKyoto = toLocal(35.0116, 135.7681);
  assert.ok(c2);
  assert.ok(Math.abs(c2.wx - expectedKyoto.x) < 1e-3 && Math.abs(c2.wz - expectedKyoto.z) < 1e-3, 'Kyoto coords should match toLocal');
  const c2b = parseCoordinateQuery('35.6812N 139.7671E');
  assert.ok(c2b);
  assert.ok(Math.abs(c2b.lat - 35.6812) < 1e-4 && Math.abs(c2b.lon - 139.7671) < 1e-4);

  // Google Maps @lat,lon URL
  const c3 = parseCoordinateQuery('https://www.google.com/maps/@35.6586,139.7454,16z');
  assert.ok(c3);
  assert.ok(Math.abs(c3.lat - 35.6586) < 1e-4);
  assert.ok(Math.abs(c3.lon - 139.7454) < 1e-4);

  // Google Maps !3dlat!4dlon pin URL (preferred over viewport @)
  const c4 = parseCoordinateQuery('https://www.google.com/maps/place/Tokyo/@35.60,139.70,12z/data=!3m1!4b1!4m6!3m5!1s0x0!8m2!3d43.0686!4d141.3508');
  assert.ok(c4);
  assert.ok(Math.abs(c4.lat - 43.0686) < 1e-4);
  assert.ok(Math.abs(c4.lon - 141.3508) < 1e-4);

  // Query param ?q=lat,lon
  const c5 = parseCoordinateQuery('https://maps.google.com/?q=26.2170,127.7195');
  assert.ok(c5);
  assert.ok(Math.abs(c5.lat - 26.2170) < 1e-4);

  // Outside Japan (Paris) rejected cleanly
  assert.equal(parseCoordinateQuery('48.8566, 2.3522'), null);
  assert.equal(isInJapanSearchBounds(48.8566, 2.3522), false);
  assert.equal(parseCoordinateQuery('渋谷駅'), null);
});

test('parseGsiAddressResults filters invalid/out-of-Japan entries and deduplicates near-overlapping hits', () => {
  const sample = [
    { geometry: { coordinates: [139.7016, 35.6580] }, properties: { title: '東京都渋谷区道玄坂一丁目' } },
    // Same stem within 120 m -> should be deduplicated
    { geometry: { coordinates: [139.7017, 35.6581] }, properties: { title: '東京都渋谷区道玄坂付近' } },
    // Distinct nearby POI within 120 m -> must be preserved!
    { geometry: { coordinates: [139.70165, 35.65805] }, properties: { title: '渋谷スクランブル交差点' } },
    // Exact duplicate title -> skipped
    { geometry: { coordinates: [139.7500, 35.6900] }, properties: { title: '東京都渋谷区道玄坂一丁目' } },
    // Out of Japan -> rejected
    { geometry: { coordinates: [2.3522, 48.8566] }, properties: { title: 'Paris' } },
    // Distinct valid hit (KUAS Uzumasa)
    { geometry: { coordinates: [135.7155, 35.0124] }, properties: { title: '京都府京都市右京区山ノ内五反田町' } },
  ];
  const parsed = parseGsiAddressResults(sample, 8);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].label, '東京都渋谷区道玄坂一丁目');
  assert.equal(parsed[1].label, '渋谷スクランブル交差点');
  assert.equal(parsed[2].label, '京都府京都市右京区山ノ内五反田町');
});

test('searchJapanPlaces uses GSI fetch, caches repeated queries, and fails gracefully offline', async () => {
  clearPlaceSearchCache();
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      json: async () => [
        { geometry: { coordinates: [139.7016, 35.6580] }, properties: { title: '東京都渋谷区道玄坂' } },
      ],
    };
  };

  // Coord search must make zero network calls
  const coordRes = await searchJapanPlaces('35.6812, 139.7671', { fetchImpl: mockFetch });
  assert.equal(coordRes.length, 1);
  assert.equal(calls, 0);

  // First text query calls GSI once; second identical query hits cache; curated Shibuya spot ranks #1
  const r1 = await searchJapanPlaces('渋谷駅', { fetchImpl: mockFetch });
  const r2 = await searchJapanPlaces('渋谷駅', { fetchImpl: mockFetch });
  assert.ok(r1.length >= 2);
  assert.equal(r1[0].source, 'spot');
  assert.equal(r1[0].viewKey, 'shibuya');
  assert.equal(r2.length, r1.length);
  assert.equal(calls, 1);

  // Metro/relevance ranking places 東京都渋谷区 ahead of 福島県猪苗代町渋谷 even when GSI lists Fukushima first
  const ranked = parseGsiAddressResults(
    [
      { geometry: { coordinates: [140.1261, 37.5951] }, properties: { title: '福島県猪苗代町渋谷' } },
      { geometry: { coordinates: [139.6977, 35.6637] }, properties: { title: '東京都渋谷区' } },
      { geometry: { coordinates: [139.7043, 35.6618] }, properties: { title: '東京都渋谷区渋谷' } },
    ],
    5,
    '渋谷駅',
  );
  assert.equal(ranked[0].label, '東京都渋谷区');
  assert.equal(ranked[1].label, '東京都渋谷区渋谷');
  assert.ok(searchCuratedSpots('東京駅', 3).some((s) => s.viewKey === 'tokyoStation'));

  // Offline / failing fetch returns [] cleanly for non-curated rural queries without throwing
  const offlineRes = await searchJapanPlaces('網走市能取岬', {
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.deepEqual(offlineRes, []);
  clearPlaceSearchCache();
});

test('Atlas UI wires free place search and bird-model upgrades wingtip aerodynamic air-wake core', () => {
  const astroSrc = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');
  const homeSrc = fs.readFileSync(path.resolve('src/scripts/hero/home.ts'), 'utf8');
  const birdSrc = fs.readFileSync(path.resolve('src/scripts/hero/bird-model.ts'), 'utf8');

  assert.match(astroSrc, /data-atlas-place-input/);
  assert.match(astroSrc, /data-atlas-place-results/);
  assert.doesNotMatch(astroSrc, /--sketch-border/, 'must use defined --sketch-stroke token, never undefined --sketch-border');
  assert.match(homeSrc, /import\('\.\/place-search'\)/);
  assert.match(homeSrc, /demo\.flyToWorldPoint\(res\.wx, res\.wz/);
  assert.match(homeSrc, /if \(e\.isComposing \|\| e\.key === 'Process'/, 'must guard Japanese IME Enter composition');
  assert.match(birdSrc, /float acrossD = \(vAcross - 0\.5\) \* 4\.4;\s*float core = exp\(-\(acrossD \* acrossD\)\);/);
  assert.doesNotMatch(birdSrc, /pow\(\(vAcross - 0\.5\)/, 'must not pass negative base to GLSL pow()');
});
