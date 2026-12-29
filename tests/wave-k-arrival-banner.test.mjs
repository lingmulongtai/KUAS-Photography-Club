import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AREA_CAPTIONS,
  ARRIVAL_BANNER_STORAGE_KEY,
  createArrivalTracker,
  loadArrivalBannerEnabled,
  sampleAreaWithCoastalFallback,
  saveArrivalBannerEnabled,
} from '../src/scripts/hero/arrival-banner.ts';
import { decodeMinimapData } from '../src/scripts/hero/place-name.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';

function rectRing(x0, z0, x1, z1) {
  return new Float32Array([x0, z0, x1, z0, x1, z1, x0, z1]);
}

function makeSyntheticData() {
  const prefKyoto = {
    code: '26',
    ja: '京都府',
    en: 'Kyoto',
    bbox: [-2000, -2000, 2000, 2000],
    rings: [rectRing(-2000, -2000, 2000, 2000)],
  };
  const prefTokyo = {
    code: '13',
    ja: '東京都',
    en: 'Tokyo',
    bbox: [400000, -2000, 420000, 2000],
    rings: [rectRing(400000, -2000, 420000, 2000)],
  };
  const ukyo = {
    code: '26108',
    pref: '26',
    ja: '右京区',
    en: 'Ukyo Ward',
    bbox: [-1000, -500, -10, 500],
    rings: [rectRing(-1000, -500, -10, 500)],
  };
  // Leave a 20 m river gap between x = -10 and x = +10 to test coastal seam fallback
  const nakagyo = {
    code: '26104',
    pref: '26',
    ja: '中京区',
    en: 'Nakagyo Ward',
    bbox: [10, -500, 1000, 500],
    rings: [rectRing(10, -500, 1000, 500)],
  };
  const prefectures = [prefKyoto, prefTokyo];
  const municipalities = [ukyo, nakagyo];
  return {
    bounds: [-2000, -2000, 420000, 2000],
    prefectures,
    municipalities,
    lakes: [],
    rivers: [],
    prefByCode: new Map(prefectures.map((p) => [p.code, p])),
    fine: null,
  };
}

test('Wave K: all 11 Kyoto City wards have authentic JP & EN captions', () => {
  for (let i = 1; i <= 11; i++) {
    const code = `261${String(i).padStart(2, '0')}`;
    const cap = AREA_CAPTIONS[code];
    assert.ok(cap, `Missing caption for Kyoto ward ${code}`);
    assert.ok(cap.ja.length > 4 && cap.en.length > 4, `Empty caption for ${code}`);
  }
});

test('Wave K: sampleAreaWithCoastalFallback bridges narrow river seams and falls back to named spot prefecture over water', () => {
  const data = makeSyntheticData();
  const inUkyo = sampleAreaWithCoastalFallback(-200, 0, data);
  assert.equal(inUkyo?.code, '26108');
  assert.equal(inUkyo?.secondaryJa, '京都市');
  assert.equal(inUkyo?.secondaryEn, 'Kyoto City');

  // Inside 20 m gap between Ukyo (-10) and Nakagyo (+10) -> 16 m coastal ring hits a ward
  const seam = sampleAreaWithCoastalFallback(0, 0, data);
  assert.ok(seam && (seam.code === '26108' || seam.code === '26104'));

  // Over Tokyo Bay near a named spot carrying pref='13'
  const baySpot = sampleAreaWithCoastalFallback(425000, 0, data, {
    places: [{ id: 'rainbow', ja: 'レインボーブリッジ', en: 'Rainbow Bridge', x: 425100, z: 0, rank: 1, pref: '13' }],
  });
  assert.equal(baySpot?.code, '13');
  assert.equal(baySpot?.primaryJa, '東京都');

  // Null data waits cleanly without synthetic flicker
  assert.equal(sampleAreaWithCoastalFallback(-200, 0, null), null);
});

test('Wave K: arrival tracker silently seeds, obeys moving vs slow dwell hysteresis, and suppresses border oscillation', () => {
  const data = makeSyntheticData();
  const tracker = createArrivalTracker();

  // Initial seed is always silent
  assert.equal(tracker.sample({ x: -200, z: 0, nowMs: 1000, data }), null);
  assert.equal(tracker.getCurrent()?.code, '26108');

  // Move briskly (> 4 m/s) across into Nakagyo
  assert.equal(tracker.sample({ x: 50, z: 0, nowMs: 1200, data }), null);
  assert.equal(tracker.sample({ x: 70, z: 0, nowMs: 1400, data }), null); // dwell 200 ms < 450 ms
  const arrivedNakagyo = tracker.sample({ x: 95, z: 0, nowMs: 1700, data }); // dwell 500 ms >= 450 ms
  assert.equal(arrivedNakagyo?.code, '26104');
  assert.equal(arrivedNakagyo?.primaryJa, '中京区');

  // Inch slowly (< 4 m/s) back into Ukyo -> slow dwell (2100 ms) required AND short excursion (< 85 m from exit x=95? wait exit was x=95!)
  // First verify moving back within 14 s cooldown is suppressed even after full excursion
  assert.equal(tracker.sample({ x: 250, z: 0, nowMs: 2500, data }), null); // excursion 155 m into Nakagyo
  assert.equal(tracker.sample({ x: -50, z: 0, nowMs: 4000, data }), null);
  assert.equal(tracker.sample({ x: -70, z: 0, nowMs: 4600, data }), null); // within 14 s cooldown -> suppressed, current commits to Ukyo
  assert.equal(tracker.getCurrent()?.code, '26108');

  // Now stay right near the border (< 85 m from exit x=-70) for 20 s, then step back to Nakagyo -> suppressed by min excursion distance
  assert.equal(tracker.sample({ x: -90, z: 0, nowMs: 25000, data }), null);
  assert.equal(tracker.sample({ x: 20, z: 0, nowMs: 26000, data }), null);
  assert.equal(tracker.sample({ x: 22, z: 0, nowMs: 28500, data }), null); // slow dwell elapsed, but max excursion into Ukyo was only ~20 m < 85 m!
  assert.equal(tracker.getCurrent()?.code, '26104');

  // Travel > 150 m into Nakagyo, wait > 14 s, then cross back into Ukyo briskly -> welcomes back!
  assert.equal(tracker.sample({ x: 400, z: 0, nowMs: 32000, data }), null);
  assert.equal(tracker.sample({ x: -40, z: 0, nowMs: 45000, data }), null);
  const welcomeBackUkyo = tracker.sample({ x: -65, z: 0, nowMs: 45600, data });
  assert.equal(welcomeBackUkyo?.code, '26108');
  assert.equal(welcomeBackUkyo?.primaryJa, '右京区');
});

test('Wave K: slow hover dwell requires 2100 ms and teleports/areaLoading re-seed silently', () => {
  const data = makeSyntheticData();
  const tracker = createArrivalTracker();
  assert.equal(tracker.sample({ x: -200, z: 0, nowMs: 1000, data }), null);

  // Cross slowly (speed < 4 m/s: 0.5 m per 200 ms = 2.5 m/s)
  assert.equal(tracker.sample({ x: 11, z: 0, nowMs: 100000, data }), null);
  assert.equal(tracker.sample({ x: 11.5, z: 0, nowMs: 101000, data }), null); // 1000 ms < 2100 ms
  const slowArrival = tracker.sample({ x: 12, z: 0, nowMs: 102200, data }); // 2200 ms >= 2100 ms
  assert.equal(slowArrival?.code, '26104');

  // Instant teleport (> 3500 m) to Tokyo re-seeds silently without firing banner
  assert.equal(tracker.sample({ x: 410000, z: 0, nowMs: 103000, data }), null);
  assert.equal(tracker.getCurrent()?.code, '13');

  // areaLoading resets pending and re-seeds silently afterward
  assert.equal(tracker.sample({ x: -200, z: 0, nowMs: 104000, data, areaLoading: true }), null);
  assert.equal(tracker.sample({ x: -200, z: 0, nowMs: 105000, data, areaLoading: false }), null);
  assert.equal(tracker.getCurrent()?.code, '26108');

  // Teleporting to open water / unloaded Japan region (hit === null) then landing must STILL re-seed silently
  assert.equal(tracker.sample({ x: 390000, z: 0, nowMs: 106000, data }), null); // over water -> null
  assert.equal(tracker.sample({ x: 405000, z: 0, nowMs: 106500, data }), null); // Tokyo land -> silent re-seed
  assert.equal(tracker.getCurrent()?.code, '13');

  // Long pause (> 4 s) clears partial pending crossing so tab-resume never fires prematurely
  assert.equal(tracker.sample({ x: -200, z: 0, nowMs: 107000, data }), null); // teleport re-seed Ukyo
  assert.equal(tracker.sample({ x: 50, z: 0, nowMs: 107300, data }), null); // starts pending Nakagyo
  assert.equal(tracker.sample({ x: 55, z: 0, nowMs: 120000, data }), null); // 12.7s pause clears pending & restarts
});

test('Wave K: real Kansai minimap.json resolves Uzumasa (Ukyo) -> Nijo Castle (Nakagyo) boundary crossing', () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve('public/kansai/minimap.json'), 'utf8'));
  const data = decodeMinimapData(raw);
  const uzumasa = toLocal(35.0046, 135.7127);
  const nijo = toLocal(35.0142, 135.7482);

  const tracker = createArrivalTracker();
  assert.equal(tracker.sample({ x: uzumasa.x, z: uzumasa.z, nowMs: 1000, data }), null);
  assert.equal(tracker.getCurrent()?.code, '26108');

  // Move briskly into Nakagyo (Nijo Castle)
  assert.equal(tracker.sample({ x: nijo.x - 150, z: nijo.z, nowMs: 2000, data }), null);
  const arrived = tracker.sample({ x: nijo.x, z: nijo.z, nowMs: 2600, data });
  assert.equal(arrived?.code, '26104');
  assert.equal(arrived?.primaryJa, '中京区');
  assert.equal(arrived?.secondaryJa, '京都市');
  assert.ok(arrived?.captionJa.includes('二条城'));
});

test('Wave K: preference persistence helper & KyotoHero/home wiring contracts', () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  assert.equal(loadArrivalBannerEnabled(), true);
  saveArrivalBannerEnabled(false);
  assert.equal(store.get(ARRIVAL_BANNER_STORAGE_KEY), '0');
  assert.equal(loadArrivalBannerEnabled(), false);
  saveArrivalBannerEnabled(true);
  assert.equal(store.has(ARRIVAL_BANNER_STORAGE_KEY), false);
  assert.equal(loadArrivalBannerEnabled(), true);
  delete globalThis.localStorage;

  const astro = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');
  assert.match(astro, /data-arrival-banner/);
  assert.match(astro, /data-arrival-toggle="on"/);
  assert.match(astro, /\.hero\.is-camera \.arrival-banner/);
  assert.match(astro, /\.hero\.is-cinema \.arrival-banner/);
  assert.match(astro, /\.hero\.is-atlas-open \.arrival-banner/);
  assert.match(astro, /prefers-reduced-motion:\s*reduce/);
});
