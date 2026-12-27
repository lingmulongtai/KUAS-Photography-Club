import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { SPOTS } from '../src/data/spots.ts';
import {
  EXTRA_LANDMARKS,
  HERO_SPOT_GROUPS,
  KANSAI_BOUNDS,
  NATIONWIDE_LANDMARKS,
  NATIONWIDE_REGIONS,
  NATIONWIDE_VIEW_GROUPS,
  NATIONWIDE_VIEW_MARKERS,
  REGIONAL_PLACES,
  VIEWS,
  isNationwideView,
} from '../src/scripts/hero/views.ts';
import {
  decodeMinimapData,
  findRegionAt,
  mergeMinimapData,
  resolvePlaceName,
} from '../src/scripts/hero/place-name.ts';
import {
  DEFAULT_JAPAN_BOUNDS,
  DEFAULT_MINIMAP_MARKERS,
  LOCAL_SPAN_M,
  MINIMAP_AIRPORT_MARKERS,
  MINIMAP_VIEWPOINT_MARKERS,
  MINIMAP_ZOOM_MODES,
  REGION_SPAN_M,
  computeMinimapViewport,
  hitTestMinimap,
  isInsideKansaiBounds,
  minimapToWorld,
  mountMinimap,
  nextMinimapZoomMode,
  worldToMinimap,
} from '../src/scripts/hero/minimap.ts';
import {
  createRenderOrigin,
  renderToWorldX,
  renderToWorldZ,
  updateRenderOrigin,
  worldToRenderX,
  worldToRenderZ,
} from '../src/scripts/hero/render-origin.ts';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const Module = require('node:module');

const KANSAI_JSON = path.resolve('public/kansai/minimap.json');
const JAPAN_JSON = path.resolve('public/japan/minimap-japan.json');

const kansaiRaw = JSON.parse(fs.readFileSync(KANSAI_JSON, 'utf8'));
const japanBytes = fs.readFileSync(JAPAN_JSON);
const japanRaw = JSON.parse(japanBytes.toString('utf8'));

const kansaiData = decodeMinimapData(kansaiRaw);
const japanData = decodeMinimapData(japanRaw);
const mergedData = mergeMinimapData(kansaiData, japanData);

const EXPECTED_NATIONWIDE_IDS = [
  'tokyoSkytree',
  'tokyoTower',
  'tokyoStation',
  'shinjukuTocho',
  'shibuya',
  'asakusa',
  'rainbowBridge',
  'haneda',
  'narita',
  'yokohama',
  'kamakuraDaibutsu',
  'enoshima',
  'nikkoToshogu',
  'mtFuji',
  'kawaguchikoLawson',
  'fujiHoncho',
  'hakoneTorii',
  'fujiBenifuji',
  'fujiShinkansen',
  'fujiUnkai',
  'shirakawago',
  'kamikochi',
  'takayama',
  'matsumotoCastle',
  'kanazawa',
  'nagoyaCastle',
  'iseJingu',
  'nachiFalls',
  'centrair',
  'sapporo',
  'otaruCanal',
  'bieiBluePond',
  'newChitose',
  'hakodate',
  'goryokaku',
  'sendai',
  'matsushima',
  'hirosakiCastle',
  'ginzanOnsen',
  'sendaiAirport',
  'miyajima',
  'hiroshimaDome',
  'kurashiki',
  'setoOhashi',
  'izumoTaisha',
  'tsunoshima',
  'matsuyama',
  'hiroshimaAirport',
  'fukuoka',
  'fukuokaAirport',
  'kumamotoCastle',
  'takachihoGorge',
  'sakurajima',
  'naha',
  'capeManzamo',
  'nahaAirport',
];

async function loadLabelsModule() {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { ALL_PINS, NATIONWIDE_PINS, NATIONWIDE_PIN_MAX_DIST_M, isPinInDisplayRange, createLabels } from './src/scripts/hero/labels.ts';`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const mod = new Module(import.meta.url);
  mod.filename = import.meta.filename;
  mod.paths = require.resolve.paths('three') ?? [];
  mod._compile(result.outputFiles[0].text, import.meta.filename);
  return mod.exports;
}

test('public/japan/minimap-japan.json decodes all 47 prefectures, 14 major lakes, and stays compact', () => {
  assert.ok(fs.existsSync(JAPAN_JSON), 'minimap-japan.json must exist');
  assert.ok(
    japanBytes.byteLength < 180 * 1024,
    `minimap-japan.json raw size must be < 180 KB (got ${japanBytes.byteLength} bytes)`,
  );
  const gzBytes = zlib.gzipSync(japanBytes, { level: 9 }).byteLength;
  assert.ok(
    gzBytes < 35 * 1024,
    `minimap-japan.json gzip size must be < 35 KB (got ${gzBytes} bytes)`,
  );
  assert.equal(japanRaw.scale, 200);
  assert.equal(japanData.prefectures.length, 47);

  const expectedCodes = Array.from({ length: 47 }, (_, i) => String(i + 1).padStart(2, '0'));
  assert.deepEqual(
    japanData.prefectures.map((p) => p.code),
    expectedCodes,
    'all 47 JIS prefecture codes 01..47 must be present in order',
  );

  for (const pref of japanData.prefectures) {
    assert.ok(pref.ja.length > 0 && pref.en.length > 0, `prefecture ${pref.code} must have JA & EN names`);
    assert.ok(pref.rings.length > 0, `prefecture ${pref.code} must have at least one ring`);
    const [minX, minZ, maxX, maxZ] = pref.bbox;
    assert.ok(
      Number.isFinite(minX) && Number.isFinite(minZ) && Number.isFinite(maxX) && Number.isFinite(maxZ),
      `prefecture ${pref.code} bbox must be finite`,
    );
    assert.ok(maxX > minX && maxZ > minZ, `prefecture ${pref.code} bbox must have positive area`);
  }

  // Top 14 Japanese lakes from MLIT W09 must be present.
  assert.ok(japanData.lakes.length >= 14, `expected >= 14 lake rings (got ${japanData.lakes.length})`);

  // Key islands across the archipelago must be preserved.
  const islandChecks = [
    ['Sado', 38.018, 138.368, '15'],
    ['Awaji', 34.344, 134.897, '28'],
    ['Yakushima', 30.34, 130.52, '46'],
    ['Amami', 28.37, 129.49, '46'],
    ['Tsushima', 34.2, 129.28, '42'],
    ['Goto', 32.69, 128.84, '42'],
    ['Oki', 36.21, 133.32, '32'],
    ['Rishiri', 45.18, 141.24, '01'],
    ['Rebun', 45.36, 141.03, '01'],
    ['Ishigaki', 24.4, 124.18, '47'],
    ['Miyako', 24.8, 125.28, '47'],
  ];
  for (const [name, lat, lon, code] of islandChecks) {
    const loc = toLocal(lat, lon);
    const hit = findRegionAt(loc.x, loc.z, japanData.prefectures);
    assert.equal(hit?.code, code, `key island ${name} must resolve to prefecture ${code}`);
  }
});

test('mergeMinimapData combines 47 prefectures with Kansai fine LOD without duplicating Lake Biwa', () => {
  assert.equal(mergeMinimapData(null, null), null);
  assert.equal(mergeMinimapData(kansaiData, null), kansaiData);
  assert.equal(mergeMinimapData(null, japanData), japanData);

  assert.ok(mergedData);
  assert.equal(mergedData.prefectures.length, 47);
  assert.equal(mergedData.municipalities.length, kansaiData.municipalities.length);
  assert.equal(mergedData.prefByCode.size, 47);
  assert.ok(mergedData.fine, 'merged data retains fine LOD');
  assert.equal(mergedData.fine.prefectures.length, 47, 'fine LOD keeps all 47 prefectures for local mode nationwide');
  assert.equal(mergedData.fine.municipalities.length, kansaiData.fine.municipalities.length);

  // Deduplicating Lake Biwa avoids evenodd XOR cancellation while retaining all 13 non-Kansai lakes.
  assert.ok(
    mergedData.lakes.length < kansaiData.lakes.length + japanData.lakes.length,
    'overlapping Lake Biwa ring from nationwide data must be deduplicated',
  );
  assert.ok(
    mergedData.lakes.length >= kansaiData.lakes.length + 13,
    'all non-Kansai major Japanese lakes must be preserved',
  );
});

test('resolvePlaceName resolves nationwide landmarks, all 47 prefectures, and preserves Kansai municipalities', () => {
  // Tokyo Skytree
  const skytree = toLocal(35.710063, 139.8107);
  assert.deepEqual(resolvePlaceName(skytree.x, skytree.z, mergedData, 'ja'), {
    primary: '東京スカイツリー',
    secondary: '東京都',
    kind: 'spot',
  });
  assert.deepEqual(resolvePlaceName(skytree.x, skytree.z, mergedData, 'en'), {
    primary: 'Tokyo Skytree',
    secondary: 'Tokyo',
    kind: 'spot',
  });

  // Rainbow Bridge (over Tokyo Bay water -> prefecture fallback preserves Tokyo)
  const rainbow = toLocal(35.636564, 139.76315);
  assert.deepEqual(resolvePlaceName(rainbow.x, rainbow.z, mergedData, 'ja'), {
    primary: 'お台場・レインボーブリッジ',
    secondary: '東京都',
    kind: 'spot',
  });

  // Mt. Fuji summit + Chureito Pagoda framing point
  const fujiSummit = toLocal(35.360626, 138.727363);
  const fujiJa = resolvePlaceName(fujiSummit.x, fujiSummit.z, mergedData, 'ja');
  assert.equal(fujiJa.kind, 'spot');
  assert.equal(fujiJa.primary, '富士山・忠霊塔（新倉山）');
  assert.ok(fujiJa.secondary === '静岡県' || fujiJa.secondary === '山梨県');

  const kawaguchiko = VIEWS.mtFuji.eye;
  const yamanashi = resolvePlaceName(kawaguchiko.x, kawaguchiko.z, mergedData, 'ja');
  assert.deepEqual(yamanashi, { primary: '山梨県', secondary: '', kind: 'prefecture' });

  // Sapporo
  const sapporo = toLocal(43.061108, 141.35638);
  assert.deepEqual(resolvePlaceName(sapporo.x, sapporo.z, mergedData, 'ja'), {
    primary: '札幌・大通公園',
    secondary: '北海道',
    kind: 'spot',
  });
  assert.deepEqual(resolvePlaceName(sapporo.x, sapporo.z, mergedData, 'en'), {
    primary: 'Sapporo · Odori Park',
    secondary: 'Hokkaido',
    kind: 'spot',
  });

  // Fukuoka
  const fukuoka = toLocal(33.593282, 130.351513);
  assert.deepEqual(resolvePlaceName(fukuoka.x, fukuoka.z, mergedData, 'ja'), {
    primary: '福岡タワー・博多湾',
    secondary: '福岡県',
    kind: 'spot',
  });
  assert.deepEqual(resolvePlaceName(fukuoka.x, fukuoka.z, mergedData, 'en'), {
    primary: 'Fukuoka Tower · Hakata Bay',
    secondary: 'Fukuoka',
    kind: 'spot',
  });

  // Naha (aligned with Shuri Castle Seiden)
  const naha = toLocal(26.217014, 127.719517);
  assert.deepEqual(resolvePlaceName(naha.x, naha.z, mergedData, 'ja'), {
    primary: '那覇・首里城',
    secondary: '沖縄県',
    kind: 'spot',
  });
  assert.deepEqual(resolvePlaceName(naha.x, naha.z, mergedData, 'en'), {
    primary: 'Naha · Shuri Castle',
    secondary: 'Okinawa',
    kind: 'spot',
  });

  // Open non-spot prefecture lookup outside Kansai (Aichi / Kanagawa / Hiroshima)
  const aichiInland = toLocal(35.08, 137.16);
  assert.deepEqual(resolvePlaceName(aichiInland.x, aichiInland.z, mergedData, 'ja'), {
    primary: '愛知県',
    secondary: '',
    kind: 'prefecture',
  });
  assert.deepEqual(resolvePlaceName(aichiInland.x, aichiInland.z, mergedData, 'en'), {
    primary: 'Aichi',
    secondary: '',
    kind: 'prefecture',
  });

  // Kyoto municipality resolution is 100% preserved in merged data
  const tower = toLocal(34.9875572, 135.7593223);
  assert.deepEqual(resolvePlaceName(tower.x + 120, tower.z - 80, mergedData, 'ja'), {
    primary: '京都タワー',
    secondary: '下京区',
    kind: 'spot',
  });
  const maizuru = toLocal(35.4748, 135.3859);
  assert.deepEqual(resolvePlaceName(maizuru.x, maizuru.z, mergedData, 'ja'), {
    primary: '舞鶴市',
    secondary: '京都府',
    kind: 'municipality',
  });
  assert.deepEqual(resolvePlaceName(maizuru.x, maizuru.z, mergedData, 'en'), {
    primary: 'Maizuru',
    secondary: 'Kyoto',
    kind: 'municipality',
  });
});

test('MinimapZoomMode cycles local -> region -> japan -> local, frames Japan cleanly, and lazy-fetches japanDataUrl', async (t) => {
  assert.deepEqual(MINIMAP_ZOOM_MODES, ['local', 'region', 'japan']);
  assert.equal(nextMinimapZoomMode('local'), 'region');
  assert.equal(nextMinimapZoomMode('region'), 'japan');
  assert.equal(nextMinimapZoomMode('japan'), 'local');

  // Outside Kansai in 'region' mode centers on the user with 260 km span.
  const skytree = toLocal(35.710063, 139.8107);
  assert.equal(isInsideKansaiBounds(0, 0), true);
  assert.equal(isInsideKansaiBounds(skytree.x, skytree.z), false);

  const tokyoLocalVp = computeMinimapViewport('local', skytree.x, skytree.z, kansaiData.bounds, 160, 160, japanData.bounds);
  assert.equal(tokyoLocalVp.spanM, LOCAL_SPAN_M);
  assert.equal(tokyoLocalVp.centerX, skytree.x);
  assert.equal(tokyoLocalVp.centerZ, skytree.z);

  const tokyoRegionVp = computeMinimapViewport('region', skytree.x, skytree.z, kansaiData.bounds, 160, 160, japanData.bounds);
  assert.equal(tokyoRegionVp.spanM, REGION_SPAN_M);
  assert.equal(tokyoRegionVp.centerX, skytree.x);
  assert.equal(tokyoRegionVp.centerZ, skytree.z);

  // 'japan' mode frames the full Japanese archipelago (~2,400 km span) with Hokkaido and Okinawa inside canvas.
  const japanVp = computeMinimapViewport('japan', 0, 0, kansaiData.bounds, 160, 160, japanData.bounds);
  assert.ok(japanVp.spanM >= 2_200_000 && japanVp.spanM <= 2_700_000, `expected ~2,400 km span (got ${japanVp.spanM})`);
  const sapporoPt = worldToMinimap(toLocal(43.061108, 141.35638).x, toLocal(43.061108, 141.35638).z, japanVp);
  const nahaPt = worldToMinimap(toLocal(26.217014, 127.719517).x, toLocal(26.217014, 127.719517).z, japanVp);
  assert.ok(sapporoPt.px >= 0 && sapporoPt.px <= 160 && sapporoPt.py >= 0 && sapporoPt.py <= 160, 'Sapporo inside japan viewport');
  assert.ok(nahaPt.px >= 0 && nahaPt.px <= 160 && nahaPt.py >= 0 && nahaPt.py <= 160, 'Naha inside japan viewport');
  assert.ok(sapporoPt.py < nahaPt.py && sapporoPt.px > nahaPt.px, 'Hokkaido is NE of Okinawa');
  assert.deepEqual(DEFAULT_JAPAN_BOUNDS, japanData.bounds);

  // Mount minimap and verify zero Kyoto startup bloat + lazy nationwide fetch + mode cycling + aria labels.
  const fetchedUrls = [];
  const ctx = new Proxy({}, { get: () => () => {} });
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ width: 160, height: 160 }),
  };
  const placeEl = { hidden: false, style: { display: '' } };
  const primaryEl = { textContent: '' };
  const secondaryEl = { textContent: '', hidden: true };
  const toggleAttrs = new Map();
  const toggleBtn = {
    title: '',
    setAttribute(k, v) { toggleAttrs.set(k, String(v)); },
    getAttribute(k) { return toggleAttrs.get(k) ?? null; },
    addEventListener() {},
    removeEventListener() {},
    querySelector: (sel) => (sel === 'canvas' ? canvas : null),
  };
  const container = {
    classList: { toggle() {} },
    dataset: {},
    setAttribute() {},
    querySelector(sel) {
      if (sel === '.minimap-place') return placeEl;
      if (sel === '[data-minimap-primary]') return primaryEl;
      if (sel === '[data-minimap-secondary]') return secondaryEl;
      if (sel === '[data-minimap-toggle]') return toggleBtn;
      return null;
    },
  };

  const original = Object.fromEntries(['window', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'].map((k) => [k, globalThis[k]]));
  let map = null;
  t.after(() => {
    map?.destroy();
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    const body = String(url).includes('minimap-japan') ? japanRaw : kansaiRaw;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  map = mountMinimap(container, { lang: 'ja' });
  assert.equal(map.getMode(), 'local');
  assert.match(toggleBtn.title, /周辺/);

  map.update({ x: 0, z: 0, headingDeg: 0 });
  map.setVisible(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fetchedUrls, ['/kansai/minimap.json'], 'Kyoto local view must NOT fetch minimap-japan.json');

  // Cycle local -> region: still inside Kansai, still no japan fetch!
  map.toggleMode();
  assert.equal(map.getMode(), 'region');
  assert.equal(container.dataset.zoom, 'region');
  assert.match(toggleBtn.getAttribute('aria-label'), /広域/);
  assert.deepEqual(fetchedUrls, ['/kansai/minimap.json'], 'Kansai region view must NOT fetch minimap-japan.json');

  // Cycle region -> japan: triggers lazy fetch of minimap-japan.json!
  map.toggleMode();
  assert.equal(map.getMode(), 'japan');
  assert.equal(container.dataset.zoom, 'japan');
  assert.match(toggleBtn.getAttribute('aria-label'), /日本全国/);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fetchedUrls, ['/kansai/minimap.json', '/japan/minimap-japan.json']);

  // Cycle japan -> local and switch language to EN.
  map.toggleMode();
  assert.equal(map.getMode(), 'local');
  map.setLanguage('en');
  assert.match(toggleBtn.getAttribute('aria-label'), /Local/);
  assert.match(toggleBtn.title, /Local \/ Region \/ Japan/);

  // Moving to Tokyo resolves Tokyo Skytree + Tokyo cleanly.
  map.update({ x: skytree.x, z: skytree.z, headingDeg: 45 });
  assert.equal(primaryEl.textContent, 'Tokyo Skytree');
  assert.equal(secondaryEl.textContent, 'Tokyo');
});

test('VIEWS, NATIONWIDE_LANDMARKS, NATIONWIDE_VIEW_GROUPS, and isNationwideView are complete and duplicate-free', () => {
  // All 21 nationwide views exist with valid finite coordinates and bilingual labels.
  for (const id of EXPECTED_NATIONWIDE_IDS) {
    assert.ok(id in VIEWS, `missing nationwide view: ${id}`);
    const v = VIEWS[id];
    assert.ok(v.ja.length > 0 && v.en.length > 0, `bilingual labels required for ${id}`);
    assert.ok(Number.isFinite(v.eye.x) && Number.isFinite(v.eye.z), `finite eye for ${id}`);
    assert.ok(Number.isFinite(v.ref.x) && Number.isFinite(v.ref.z), `finite ref for ${id}`);
    assert.ok(Number.isFinite(v.above) && v.above > 0, `positive above for ${id}`);
    assert.ok(Number.isFinite(v.bearing) && Number.isFinite(v.pitch), `finite bearing/pitch for ${id}`);
    assert.equal(isNationwideView(id), true, `isNationwideView('${id}') must be true`);
  }

  // Mt. Fuji (Chureito Pagoda) frames the pagoda terrace and Mt. Fuji summit to the SSW.
  assert.ok(VIEWS.mtFuji.pitch > -10 && VIEWS.mtFuji.pitch < 10, 'mtFuji frames Chureito Pagoda and the 3,776 m peak cleanly');
  assert.ok(VIEWS.mtFuji.bearing > 170 && VIEWS.mtFuji.bearing < 220, 'mtFuji looks SSW toward Mt. Fuji');

  // Existing Kansai views remain non-nationwide.
  for (const kansaiId of ['shogunzuka', 'tower', 'kinkaku', 'kix', 'abenoHarukas', 'region-osaka-castle', 'nonexistent']) {
    assert.equal(isNationwideView(kansaiId), false, `isNationwideView('${kansaiId}') must be false`);
  }

  // Zero duplicate IDs across landmarks and groups.
  const nationwideIds = NATIONWIDE_LANDMARKS.map((m) => m.id);
  assert.deepEqual(new Set(nationwideIds), new Set(EXPECTED_NATIONWIDE_IDS));
  assert.equal(new Set(nationwideIds).size, nationwideIds.length, 'zero duplicate NATIONWIDE_LANDMARKS IDs');

  const groupIds = NATIONWIDE_VIEW_GROUPS.flatMap((g) => g.views);
  assert.equal(new Set(groupIds).size, groupIds.length, 'zero duplicate IDs across NATIONWIDE_VIEW_GROUPS');
  assert.deepEqual(new Set(groupIds), new Set(EXPECTED_NATIONWIDE_IDS), 'groups cover every nationwide view');
  for (const g of NATIONWIDE_VIEW_GROUPS) {
    assert.ok(g.id.length > 0 && g.ja.length > 0 && g.en.length > 0, `bilingual group header for ${g.id}`);
  }

  // No overlap between Kansai landmarks and nationwide landmarks.
  const kansaiIds = new Set([
    ...SPOTS.map((s) => s.id),
    ...REGIONAL_PLACES.map((p) => `region-${p.id}`),
    ...EXTRA_LANDMARKS.map((m) => m.id),
  ]);
  for (const id of nationwideIds) {
    assert.equal(kansaiIds.has(id), false, `nationwide ID ${id} must not collide with Kansai IDs`);
  }

  assert.deepEqual(KANSAI_BOUNDS, [-137600, -86200, 63600, 127000]);

  // Naha view & landmark pin align directly with Shuri Castle Seiden (26.217014, 127.719517).
  const nahaLandmark = NATIONWIDE_LANDMARKS.find((m) => m.id === 'naha');
  assert.ok(nahaLandmark);
  assert.equal(nahaLandmark.lat, 26.217014);
  assert.equal(nahaLandmark.lon, 127.719517);
  assert.deepEqual(VIEWS.naha.orbit.center, toLocal(26.217014, 127.719517));
});

test('labels distance-cull nationwide pins beyond 95 km and support floating-origin worldToRender', async () => {
  const { NATIONWIDE_PINS, NATIONWIDE_PIN_MAX_DIST_M, isPinInDisplayRange, createLabels } = await loadLabelsModule();
  assert.equal(NATIONWIDE_PIN_MAX_DIST_M, 95_000);
  assert.equal(NATIONWIDE_PINS.length, EXPECTED_NATIONWIDE_IDS.length);

  assert.equal(isPinInDisplayRange(15_000, 1, true), true);
  assert.equal(isPinInDisplayRange(95_000, 1, true), true);
  assert.equal(isPinInDisplayRange(95_001, 1, true), false);
  assert.equal(isPinInDisplayRange(370_000, 1, true), false);

  // Every nationwide pin is strictly > 95 km from Kyoto center so Kyoto's skyline stays completely clean.
  for (const pin of NATIONWIDE_PINS) {
    const loc = toLocal(pin.lat, pin.lon);
    const distFromKyoto = Math.hypot(loc.x, loc.z);
    assert.ok(
      distFromKyoto > NATIONWIDE_PIN_MAX_DIST_M,
      `nationwide pin ${pin.id} must be > 95 km from Kyoto (got ${(distFromKyoto / 1000).toFixed(1)} km)`,
    );
    assert.ok(pin.above >= 10 && pin.above <= 320, `sane pin elevation for ${pin.id}`);
  }

  // Verify createLabels projects Tokyo pins cleanly when worldToRender rebases the origin to Tokyo.
  const makeEl = () => {
    const classes = new Set();
    const el = {
      className: '',
      dataset: {},
      style: { setProperty() {} },
      children: [],
      hidden: false,
      inert: false,
      tabIndex: 0,
      offsetWidth: 96,
      offsetHeight: 22,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, f) { const on = f === undefined ? !classes.has(c) : Boolean(f); if (on) classes.add(c); else classes.delete(c); return on; },
        contains(c) { return classes.has(c); },
      },
      setAttribute() {},
      addEventListener() {},
      appendChild(child) { el.children.push(child); return child; },
      append(...nodes) { el.children.push(...nodes); },
      querySelector() { return makeEl(); },
      querySelectorAll() { return []; },
      contains() { return false; },
      closest() { return null; },
      dispatchEvent() {},
    };
    return el;
  };
  const orig = Object.fromEntries(['window', 'document', 'matchMedia', 'ResizeObserver'].map((k) => [k, globalThis[k]]));
  try {
    globalThis.window = { innerWidth: 1280, addEventListener() {} };
    globalThis.document = {
      activeElement: null,
      createElement: () => makeEl(),
      createTextNode: (data) => ({ data }),
    };
    globalThis.matchMedia = () => ({ matches: false });
    globalThis.ResizeObserver = undefined;

    const stage = makeEl();
    const skytree = toLocal(35.710063, 139.8107);
    const hf = { bounds: [-1_500_000, -1_500_000, 1_500_000, 1_500_000], height: () => 10 };
    const labels = createLabels(stage, hf, () => {}, undefined, [], 'ja', {
      worldToRender: (wx, wz) => ({ x: wx - skytree.x, z: wz - skytree.z }),
    });

    // Place camera 1.2 km south of Tokyo Skytree in rebased render space looking north at Skytree (0, 330, 0).
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 10, 120_000);
    camera.position.set(0, 260, 1200);
    camera.lookAt(0, 220, 0);
    camera.updateMatrixWorld();

    labels.update(camera, 1280, 720);
    const shownSpots = labels.layer.children
      .filter((n) => n.classList.contains('is-shown'))
      .map((n) => n.dataset.spot);
    assert.ok(shownSpots.includes('tokyoSkytree'), `Tokyo Skytree pin must appear in Kanto (shown: ${shownSpots.join(', ')})`);
    assert.equal(shownSpots.includes('tower'), false, 'Kyoto Tower pin must be culled in Kanto');
    assert.equal(shownSpots.includes('sapporo'), false, 'Sapporo pin must be culled in Kanto');
    assert.equal(shownSpots.includes('naha'), false, 'Naha pin must be culled in Kanto');
  } finally {
    for (const [k, v] of Object.entries(orig)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('labels invert sx/sz for Sapporo & Naha occlusion, track blend-band scale, and lazily elevate Mt. Fuji on DEM arrival', async () => {
  const { NATIONWIDE_PINS, createLabels } = await loadLabelsModule();

  const makeEl = () => {
    const classes = new Set();
    const el = {
      className: '',
      dataset: {},
      style: { transform: '', setProperty() {} },
      children: [],
      hidden: false,
      inert: false,
      tabIndex: 0,
      offsetWidth: 96,
      offsetHeight: 22,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, f) { const on = f === undefined ? !classes.has(c) : Boolean(f); if (on) classes.add(c); else classes.delete(c); return on; },
        contains(c) { return classes.has(c); },
      },
      setAttribute() {},
      addEventListener() {},
      appendChild(child) { el.children.push(child); return child; },
      append(...nodes) { el.children.push(...nodes); },
      querySelector() { return makeEl(); },
      querySelectorAll() { return []; },
      contains() { return false; },
      closest() { return null; },
      dispatchEvent() {},
    };
    return el;
  };
  const parseTransform = (transform) => {
    const m = /translate3d\((-?\d+)px,\s*(-?\d+)px,\s*0\)/.exec(transform);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  };

  const orig = Object.fromEntries(['window', 'document', 'matchMedia', 'ResizeObserver'].map((k) => [k, globalThis[k]]));
  try {
    globalThis.window = { innerWidth: 1280, addEventListener() {} };
    globalThis.document = {
      activeElement: null,
      createElement: () => makeEl(),
      createTextNode: (data) => ({ data }),
    };
    globalThis.matchMedia = () => ({ matches: false });
    globalThis.ResizeObserver = undefined;

    // 1. Verify Sapporo (sx ~ 0.892) and Naha (sx ~ 1.094) sightline queries sample exact canonical world coordinates
    //    both when renderToWorld is explicitly supplied AND when only worldToRender is supplied (affine inference).
    const sites = [
      { id: 'sapporo', lat: 43.061108, lon: 141.356380 },
      { id: 'naha', lat: 26.217014, lon: 127.719517 },
    ];
    for (const site of sites) {
      const pinWorld = toLocal(site.lat, site.lon);
      const origin = createRenderOrigin();
      updateRenderOrigin(origin, pinWorld.x, pinWorld.z);
      assert.ok(Math.abs(origin.sx - 1) > 0.08, `expected strong latitude scale at ${site.id} (sx=${origin.sx})`);

      const w2r = (wx, wz) => ({ x: worldToRenderX(origin, wx), z: worldToRenderZ(origin, wz) });
      const r2w = (rx, rz) => ({ x: renderToWorldX(origin, rx), z: renderToWorldZ(origin, rz) });
      const pinRender = w2r(pinWorld.x, pinWorld.z);
      const camRender = { x: pinRender.x, y: 180, z: pinRender.z + 2000 };
      const camWorld = r2w(camRender.x, camRender.z);
      const midWorld = { x: (camWorld.x + pinWorld.x) * 0.5, z: (camWorld.z + pinWorld.z) * 0.5 };

      for (const passRenderToWorld of [true, false]) {
        const samples = [];
        let ridgeAtMidpoint = false;
        const hf = {
          bounds: [-1_500_000, -1_500_000, 1_500_000, 1_500_000],
          height: (wx, wz) => {
            samples.push({ wx, wz });
            if (ridgeAtMidpoint && Math.hypot(wx - midWorld.x, wz - midWorld.z) < 250) return 600;
            return 20;
          },
        };
        const stage = makeEl();
        const labels = createLabels(
          stage,
          hf,
          () => {},
          undefined,
          [],
          'ja',
          passRenderToWorld ? { worldToRender: w2r, renderToWorld: r2w } : { worldToRender: w2r },
        );
        samples.length = 0;

        const camera = new THREE.PerspectiveCamera(45, 16 / 9, 10, 120_000);
        camera.position.set(camRender.x, camRender.y, camRender.z);
        camera.lookAt(pinRender.x, 80, pinRender.z);
        camera.updateMatrixWorld();

        // Clear sightline: pin is visible and every raymarch sample is on the canonical segment (not shifted 56–70 km!)
        labels.update(camera, 1280, 720);
        const pinNode = labels.layer.children.find((n) => n.dataset.spot === site.id);
        assert.ok(pinNode?.classList.contains('is-shown'), `${site.id} pin must show (renderToWorld=${passRenderToWorld})`);
        // Filter samples along this site's canonical N-S corridor (excludes other Okinawa pins like Cape Manzamo also in frustum)
        const segSamples = samples.filter(
          (s) => Math.hypot(s.wx - midWorld.x, s.wz - midWorld.z) < 2500 && Math.abs(s.wx - pinWorld.x) < 120,
        );
        assert.ok(segSamples.length >= 10, `expected canonical raymarch samples near ${site.id}, got ${segSamples.length}`);
        for (const s of segSamples) {
          assert.ok(
            Math.abs(s.wx - pinWorld.x) < 1.5,
            `${site.id} raymarch X drifted from canonical world (${Math.abs(s.wx - pinWorld.x).toFixed(1)} m, renderToWorld=${passRenderToWorld})`,
          );
        }

        // Place a 600 m ridge right at the canonical midpoint and verify sightline occlusion detects it accurately
        ridgeAtMidpoint = true;
        labels.setWorldToRender(w2r, passRenderToWorld ? r2w : undefined);
        labels.update(camera, 1280, 720);
        assert.equal(
          pinNode.classList.contains('is-shown'),
          false,
          `${site.id} pin must occlude behind canonical midpoint ridge (renderToWorld=${passRenderToWorld})`,
        );
      }
    }

    // 2. Verify shiftChanged tracks scale (sx/sz) inside KANSAI_BLEND_BAND_M even while ox === 0 && oz === 0.
    {
      let blendSx = 1.0;
      const tokyoPin = NATIONWIDE_PINS.find((p) => p.id === 'nagoyaCastle');
      const pinW = toLocal(tokyoPin.lat, tokyoPin.lon);
      const stage = makeEl();
      const hf = { bounds: [-1_500_000, -1_500_000, 1_500_000, 1_500_000], height: () => 20 };
      const labels = createLabels(stage, hf, () => {}, undefined, [], 'ja', {
        worldToRender: (wx, wz) => ({ x: wx * blendSx, z: wz }),
      });
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 10, 120_000);
      camera.position.set(pinW.x - 4000, 400, pinW.z + 6000);
      camera.lookAt(pinW.x, 80, pinW.z);
      camera.updateMatrixWorld();

      labels.update(camera, 1280, 720);
      const node = labels.layer.children.find((n) => n.dataset.spot === 'nagoyaCastle');
      assert.ok(node?.classList.contains('is-shown'));
      const posBefore = parseTransform(node.style.transform);
      assert.ok(posBefore);

      // Change sx while p0 = worldToRender(0, 0) remains { x: 0, z: 0 } and camera stays stationary
      blendSx = 0.992;
      labels.update(camera, 1280, 720);
      const posAfter = parseTransform(node.style.transform);
      assert.ok(posAfter && Math.abs(posAfter.x - posBefore.x) >= 5, `expected pin to move on sx blend change (${posBefore.x} -> ${posAfter?.x})`);
    }

    // 3. Verify Mt. Fuji nationwide pin lazily re-samples anchor.y from 0 + above to 3776 + above once DEM arrives.
    {
      const fujiPin = NATIONWIDE_PINS.find((p) => p.id === 'mtFuji');
      assert.ok(fujiPin);
      const fujiW = toLocal(fujiPin.lat, fujiPin.lon);
      const eyeW = VIEWS.mtFuji.eye;
      const origin = createRenderOrigin();
      updateRenderOrigin(origin, eyeW.x, eyeW.z);
      const w2r = (wx, wz) => ({ x: worldToRenderX(origin, wx), z: worldToRenderZ(origin, wz) });
      const r2w = (rx, rz) => ({ x: renderToWorldX(origin, rx), z: renderToWorldZ(origin, rz) });

      let fujiDemReady = false;
      const hf = {
        bounds: [-1_500_000, -1_500_000, 1_500_000, 1_500_000],
        height: (wx, wz) => (fujiDemReady && Math.hypot(wx - fujiW.x, wz - fujiW.z) < 50 ? 3776 : 0),
      };
      const stage = makeEl();
      const labels = createLabels(stage, hf, () => {}, undefined, [], 'ja', {
        worldToRender: w2r,
        renderToWorld: r2w,
      });

      const eyeR = w2r(eyeW.x, eyeW.z);
      const fujiR = w2r(fujiW.x, fujiW.z);
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 10, 120_000);
      camera.position.set(eyeR.x, 1200, eyeR.z);
      camera.lookAt(fujiR.x, 2000, fujiR.z);
      camera.updateMatrixWorld();

      // Before DEM arrives: Mt. Fuji pin sits at ground 0 + above (120 m)
      labels.update(camera, 1280, 720);
      const fujiNode = labels.layer.children.find((n) => n.dataset.spot === 'mtFuji');
      assert.ok(fujiNode?.classList.contains('is-shown'), 'Mt. Fuji pin must show before DEM arrival');
      const posCold = parseTransform(fujiNode.style.transform);
      const ndcCold = new THREE.Vector3(fujiR.x, 0 + fujiPin.above, fujiR.z).project(camera);
      const expectedColdY = Math.round(((1 - ndcCold.y) / 2) * 720);
      assert.ok(posCold && Math.abs(posCold.y - expectedColdY) <= 1, `cold Mt. Fuji Y=${posCold?.y} vs ${expectedColdY}`);

      // DEM arrives (3,776 m) while camera is stationary -> pin rises immediately to 3776 + above!
      fujiDemReady = true;
      labels.update(camera, 1280, 720);
      assert.ok(fujiNode.classList.contains('is-shown'), 'Mt. Fuji pin must stay shown at 3,776 m');
      const posElevated = parseTransform(fujiNode.style.transform);
      const ndcElevated = new THREE.Vector3(fujiR.x, 3776 + fujiPin.above, fujiR.z).project(camera);
      const expectedElevatedY = Math.round(((1 - ndcElevated.y) / 2) * 720);
      assert.ok(
        posElevated && Math.abs(posElevated.y - expectedElevatedY) <= 1,
        `elevated Mt. Fuji Y=${posElevated?.y} must match 3776+above projection (${expectedElevatedY})`,
      );
      assert.ok(
        posCold.y - posElevated.y > 100,
        `Mt. Fuji pin must visibly rise on screen once DEM arrives (${posCold.y}px -> ${posElevated.y}px)`,
      );
    }
  } finally {
    for (const [k, v] of Object.entries(orig)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('NATIONWIDE_VIEW_MARKERS, NATIONWIDE_VIEW_GROUPS, HERO_SPOT_GROUPS, and DEFAULT_MINIMAP_MARKERS are complete and consistent', () => {
  assert.equal(NATIONWIDE_VIEW_MARKERS.length, EXPECTED_NATIONWIDE_IDS.length);
  for (const m of NATIONWIDE_VIEW_MARKERS) {
    assert.ok(m.key in VIEWS);
    assert.equal(m.nameJa, VIEWS[m.key].ja);
    assert.equal(m.nameEn, VIEWS[m.key].en);
    assert.ok(m.regionKey in NATIONWIDE_REGIONS);
    assert.equal(m.regionJa, NATIONWIDE_REGIONS[m.regionKey].ja);
    assert.equal(m.regionEn, NATIONWIDE_REGIONS[m.regionKey].en);
    assert.ok(Number.isFinite(m.lat) && Number.isFinite(m.lon) && Number.isFinite(m.x) && Number.isFinite(m.z));
  }

  for (const g of NATIONWIDE_VIEW_GROUPS) {
    assert.equal(g.regionKey, g.id);
    assert.equal(g.markers.length, g.views.length);
    assert.deepEqual(g.markers.map((m) => m.key), [...g.views]);
  }

  // HERO_SPOT_GROUPS covers every Kyoto, Kansai, and Nationwide spot without duplicates.
  const allGroupOptions = HERO_SPOT_GROUPS.flatMap((g) => g.options);
  const expectedSpotValues = [
    ...SPOTS.map((s) => s.id),
    ...REGIONAL_PLACES.map((p) => `region-${p.id}`),
    ...EXTRA_LANDMARKS.map((m) => m.id),
    ...EXPECTED_NATIONWIDE_IDS,
  ];
  assert.equal(new Set(allGroupOptions.map((o) => o.value)).size, allGroupOptions.length, 'zero duplicate values in HERO_SPOT_GROUPS');
  assert.deepEqual(new Set(allGroupOptions.map((o) => o.value)), new Set(expectedSpotValues));
  for (const g of HERO_SPOT_GROUPS) {
    assert.ok(g.ja.length > 0 && g.en.length > 0 && g.options.length > 0);
    for (const o of g.options) {
      assert.ok(o.ja.length > 0 && o.en.length > 0 && o.search.length > 0);
    }
  }

  // Compact minimap keeps 21 baseline viewpoints + 11 airports = 24 unique markers; expanded Atlas exposes all 27 nationwide + Kyoto spots.
  assert.equal(MINIMAP_VIEWPOINT_MARKERS.length, 21);
  assert.equal(MINIMAP_AIRPORT_MARKERS.length, 11);
  assert.equal(DEFAULT_MINIMAP_MARKERS.length, 24);
  const coveredViewKeys = new Set(DEFAULT_MINIMAP_MARKERS.map((m) => m.viewKey));
  for (const m of MINIMAP_VIEWPOINT_MARKERS) {
    assert.ok(coveredViewKeys.has(m.viewKey), `DEFAULT_MINIMAP_MARKERS must expose baseline viewKey ${m.viewKey}`);
  }
});

test('hitTestMinimap works across the full 47-prefecture Japan Atlas for markers and prefecture fallbacks', () => {
  const atlasVp = computeMinimapViewport('japan', 0, 0, kansaiData.bounds, 420, 420, japanData.bounds);

  // Round-trip projection across archipelago extremes in 420x420 Atlas
  for (const [lat, lon] of [[43.061108, 141.35638], [35.710063, 139.8107], [26.217014, 127.719517]]) {
    const loc = toLocal(lat, lon);
    const p = worldToMinimap(loc.x, loc.z, atlasVp);
    const inv = minimapToWorld(p.px, p.py, atlasVp);
    assert.ok(Math.hypot(inv.x - loc.x, inv.z - loc.z) < 1e-3);
  }

  // Direct hit on Naha Airport marker
  const nahaAp = MINIMAP_AIRPORT_MARKERS.find((m) => m.airportId === 'naha');
  assert.ok(nahaAp);
  const nahaApPx = worldToMinimap(nahaAp.x, nahaAp.z, atlasVp);
  const nahaHit = hitTestMinimap(nahaApPx.px, nahaApPx.py, atlasVp, DEFAULT_MINIMAP_MARKERS, mergedData, { lang: 'en' });
  assert.equal(nahaHit.kind, 'marker');
  assert.equal(nahaHit.marker.iata, 'OKA');
  assert.equal(nahaHit.marker.viewKey, 'nahaAirport');

  // Direct hit on Sapporo viewpoint marker
  const sapporoMarker = DEFAULT_MINIMAP_MARKERS.find((m) => m.viewKey === 'sapporo');
  assert.ok(sapporoMarker);
  const sapporoPx = worldToMinimap(sapporoMarker.x, sapporoMarker.z, atlasVp);
  const sapporoHit = hitTestMinimap(sapporoPx.px, sapporoPx.py, atlasVp, DEFAULT_MINIMAP_MARKERS, mergedData, { lang: 'ja' });
  assert.equal(sapporoHit.kind, 'marker');
  assert.equal(sapporoHit.marker.viewKey, 'sapporo');
  assert.equal(sapporoHit.label, '札幌・大通公園');

  // Non-marker prefecture fallback in Nagano (code 20) and Hokkaido interior (code 01)
  const nagano = toLocal(36.35, 138.05);
  const naganoPx = worldToMinimap(nagano.x, nagano.z, atlasVp);
  const naganoHit = hitTestMinimap(naganoPx.px, naganoPx.py, atlasVp, DEFAULT_MINIMAP_MARKERS, mergedData, { lang: 'ja' });
  assert.equal(naganoHit.kind, 'location');
  assert.equal(naganoHit.onLand, true);
  assert.equal(naganoHit.prefecture?.code, '20');
  assert.equal(naganoHit.label, '長野県');

  const hokkaidoEast = toLocal(43.5, 143.8);
  const hokPx = worldToMinimap(hokkaidoEast.x, hokkaidoEast.z, atlasVp);
  const hokHit = hitTestMinimap(hokPx.px, hokPx.py, atlasVp, DEFAULT_MINIMAP_MARKERS, mergedData, { lang: 'en' });
  assert.equal(hokHit.kind, 'location');
  assert.equal(hokHit.prefecture?.code, '01');
  assert.equal(hokHit.label, 'Hokkaido');
});

test('camera framing for shibuya, yokohama, rainbowBridge, hakodate, miyajima, and mtFuji keeps the 6 new landmarks prominently in view', () => {
  const bearingDeg = (from, to) => ((Math.atan2(to.x - from.x, from.z - to.z) * 180) / Math.PI + 360) % 360;
  const angleOffset = (a, b) => ((((a - b) % 360) + 540) % 360) - 180;

  const framingChecks = [
    // [viewKey, landmarkName, lat, lon, maxHorizontalOffsetDeg]
    ['shibuya', 'SHIBUYA 109', 35.65948, 139.6987, 10],
    ['yokohama', 'Cosmo Clock 21', 35.45528, 139.63675, 14],
    ['rainbowBridge', 'Fuji TV Sphere', 35.6271, 139.7745, 12],
    ['hakodate', 'Goryokaku Tower', 41.7947, 140.754, 8],
    ['miyajima', 'Itsukushima Grand Torii', 34.297789, 132.318075, 5],
    ['miyajima', 'Itsukushima Shrine Corridors', 34.295972, 132.319822, 5],
    ['mtFuji', 'Chureito Pagoda', 35.50126, 138.80141, 10],
    ['mtFuji', 'Mt. Fuji Summit', 35.360626, 138.727363, 10],
  ];

  for (const [viewKey, name, lat, lon, maxDeg] of framingChecks) {
    const view = VIEWS[viewKey];
    const target = toLocal(lat, lon);
    const toTarget = bearingDeg(view.eye, target);
    const off = Math.abs(angleOffset(toTarget, view.bearing));
    assert.ok(
      off <= maxDeg,
      `${viewKey} must frame ${name} within ±${maxDeg}° of bearing ${view.bearing}° (actual bearing ${toTarget.toFixed(1)}°, offset ${off.toFixed(1)}°)`,
    );
  }
});
