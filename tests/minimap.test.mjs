import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  DEFAULT_SPOT_RADIUS_M,
  decodeMinimapData,
  resolvePlaceName,
} from '../src/scripts/hero/place-name.ts';
import {
  FINE_LOD_MAX_SPAN_M,
  LOCAL_SPAN_M,
  computeMinimapViewport,
  getMinimapGeometry,
  minimapFrameIntervalMs,
  mountMinimap,
  selectMinimapLod,
  shouldRedrawMinimap,
  worldToMinimap,
} from '../src/scripts/hero/minimap.ts';

const MINIMAP_JSON = path.resolve('public/kansai/minimap.json');
const rawBytes = fs.readFileSync(MINIMAP_JSON);
const rawData = JSON.parse(rawBytes.toString('utf8'));
const minimapData = decodeMinimapData(rawData);

test('generated public/kansai/minimap.json exists, is <= 260 KB, and contains coarse & fine LODs for the 5 Kansai prefectures', () => {
  assert.ok(fs.existsSync(MINIMAP_JSON), 'minimap.json must exist');
  assert.ok(
    rawBytes.byteLength <= 260 * 1024,
    `minimap.json should be <= 260 KB (got ${rawBytes.byteLength} bytes)`,
  );
  assert.equal(rawData.version, 2);

  const codes = minimapData.prefectures.map((p) => p.code).sort();
  assert.deepEqual(codes, ['25', '26', '27', '28', '29']);
  for (const pref of minimapData.prefectures) {
    assert.ok(pref.ja.length > 0 && pref.en.length > 0);
    assert.ok(pref.rings.length > 0, `prefecture ${pref.code} must have rings`);
  }

  // Kyoto City's 11 wards and real water outlines must be present.
  const muniCodes = new Set(minimapData.municipalities.map((m) => m.code));
  for (let i = 26101; i <= 26111; i++) {
    assert.ok(muniCodes.has(String(i)), `Kyoto ward ${i} must be present`);
  }
  assert.ok(minimapData.lakes.length >= 1, 'Lake Biwa ring must be present');
  assert.ok(minimapData.rivers.length >= 1, 'Major river rings must be present');

  // Fine LOD geometry must be decoded and strictly higher-vertex than coarse.
  assert.ok(minimapData.fine, 'fine LOD geometry must be present');
  assert.deepEqual(minimapData.fine.prefectures.map((p) => p.code).sort(), ['25', '26', '27', '28', '29']);
  const countVerts = (regions) => regions.reduce((sum, r) => sum + r.rings.reduce((s, ring) => s + ring.length / 2, 0), 0);
  assert.ok(
    countVerts(minimapData.fine.prefectures) > countVerts(minimapData.prefectures),
    'fine prefecture outlines must carry higher detail than coarse',
  );
  assert.ok(
    countVerts(minimapData.fine.municipalities) > countVerts(minimapData.municipalities),
    'fine municipal outlines must carry higher detail than coarse',
  );
  assert.ok(minimapData.fine.lakes.length >= 1, 'fine lakes must be present');
  assert.ok(minimapData.fine.rivers.length >= 1, 'fine rivers must be present');
});

test('selectMinimapLod and getMinimapGeometry switch to fine LOD at <= 40 km span and stay v1-compatible', () => {
  assert.equal(FINE_LOD_MAX_SPAN_M, 40000);
  assert.equal(selectMinimapLod(LOCAL_SPAN_M, true), 'fine');
  assert.equal(selectMinimapLod(40000, true), 'fine');
  assert.equal(selectMinimapLod(40001, true), 'coarse');
  assert.equal(selectMinimapLod(LOCAL_SPAN_M, false), 'coarse');

  const localGeom = getMinimapGeometry(minimapData, LOCAL_SPAN_M);
  assert.equal(localGeom.level, 'fine');
  assert.equal(localGeom.prefectures, minimapData.fine.prefectures);
  assert.equal(localGeom.rivers, minimapData.fine.rivers);

  const regionGeom = getMinimapGeometry(minimapData, 200000);
  assert.equal(regionGeom.level, 'coarse');
  assert.equal(regionGeom.prefectures, minimapData.prefectures);
  assert.equal(regionGeom.rivers, minimapData.rivers);

  // Backward compatibility: v1 payload without `fine` decodes cleanly and uses coarse LOD.
  const v1Raw = { ...rawData, version: 1 };
  delete v1Raw.fine;
  const v1Data = decodeMinimapData(v1Raw);
  assert.equal(v1Data.fine, null);
  assert.equal(getMinimapGeometry(v1Data, LOCAL_SPAN_M).level, 'coarse');
});

test('resolvePlaceName picks nearest spot within 1.5 km with municipality secondary in ja and en', () => {
  assert.equal(DEFAULT_SPOT_RADIUS_M, 1500);

  // Near Kyoto Tower (Shimogyo Ward)
  const tower = toLocal(34.9875572, 135.7593223);
  const jaTower = resolvePlaceName(tower.x + 120, tower.z - 80, minimapData, 'ja');
  assert.equal(jaTower.kind, 'spot');
  assert.equal(jaTower.primary, '京都タワー');
  assert.equal(jaTower.secondary, '下京区');

  const enTower = resolvePlaceName(tower.x + 120, tower.z - 80, minimapData, 'en');
  assert.equal(enTower.kind, 'spot');
  assert.equal(enTower.primary, 'Kyoto Tower');
  assert.equal(enTower.secondary, 'Shimogyo Ward');

  // Near Nijo Castle (Nakagyo Ward)
  const nijo = toLocal(35.0140076, 135.7485369);
  const enNijo = resolvePlaceName(nijo.x, nijo.z, minimapData, 'en');
  assert.equal(enNijo.kind, 'spot');
  assert.equal(enNijo.primary, 'Nijo Castle');
  assert.equal(enNijo.secondary, 'Nakagyo Ward');

  // Near Osaka Castle (Chuo Ward, Osaka)
  const osaka = toLocal(34.687373, 135.525856);
  const jaOsaka = resolvePlaceName(osaka.x, osaka.z, minimapData, 'ja');
  assert.equal(jaOsaka.kind, 'spot');
  assert.equal(jaOsaka.primary, '大阪城');
  assert.equal(jaOsaka.secondary, '大阪市中央区');
});

test('resolvePlaceName falls back to municipality beyond 1.5 km, then prefecture when no municipality matches', () => {
  // Maizuru City in northern Kyoto (well beyond 1.5 km from any hero pin)
  const maizuru = toLocal(35.4748, 135.3859);
  const jaMuni = resolvePlaceName(maizuru.x, maizuru.z, minimapData, 'ja');
  assert.equal(jaMuni.kind, 'municipality');
  assert.equal(jaMuni.primary, '舞鶴市');
  assert.equal(jaMuni.secondary, '京都府');

  const enMuni = resolvePlaceName(maizuru.x, maizuru.z, minimapData, 'en');
  assert.equal(enMuni.kind, 'municipality');
  assert.equal(enMuni.primary, 'Maizuru');
  assert.equal(enMuni.secondary, 'Kyoto');

  // Prefecture fallback when municipal layer is absent
  const prefOnlyData = { ...minimapData, municipalities: [] };
  const jaPref = resolvePlaceName(maizuru.x, maizuru.z, prefOnlyData, 'ja');
  assert.equal(jaPref.kind, 'prefecture');
  assert.equal(jaPref.primary, '京都府');
  assert.equal(jaPref.secondary, '');

  const enPref = resolvePlaceName(maizuru.x, maizuru.z, prefOnlyData, 'en');
  assert.equal(enPref.kind, 'prefecture');
  assert.equal(enPref.primary, 'Kyoto');
  assert.equal(enPref.secondary, '');

  // Far outside Kansai
  const outside = resolvePlaceName(500000, 500000, minimapData, 'ja');
  assert.equal(outside.kind, 'none');
  assert.equal(outside.primary, '');
});

test('worldToMinimap maps user position to canvas centre in zoomed mode and stays north-up', () => {
  const userX = -3755;
  const userZ = -700;
  const vp = computeMinimapViewport('local', userX, userZ, minimapData.bounds, 160, 160);
  assert.equal(vp.spanM, LOCAL_SPAN_M);

  const center = worldToMinimap(userX, userZ, vp);
  assert.equal(center.px, 80);
  assert.equal(center.py, 80);

  // North is -z (smaller py), East is +x (larger px)
  const north = worldToMinimap(userX, userZ - 5000, vp);
  const east = worldToMinimap(userX + 5000, userZ, vp);
  assert.equal(north.px, 80);
  assert.ok(north.py < 80, 'north (-z) must project above centre');
  assert.ok(east.px > 80, 'east (+x) must project right of centre');
  assert.equal(east.py, 80);

  // Whole-region viewport fits the entire 5-prefecture bounding box within the canvas
  const regionVp = computeMinimapViewport('region', userX, userZ, minimapData.bounds, 160, 160);
  const [minX, minZ, maxX, maxZ] = minimapData.bounds;
  const nw = worldToMinimap(minX, minZ, regionVp);
  const se = worldToMinimap(maxX, maxZ, regionVp);
  assert.ok(nw.px >= 0 && nw.py >= 0, 'NW bound must stay inside canvas');
  assert.ok(se.px <= 160 && se.py <= 160, 'SE bound must stay inside canvas');
});

test('minimap draws once on each changed pose or DPR and sleeps on identical telemetry', (t) => {
  let paints = 0, layoutReads = 0, dpr = 1;
  const pending = new Map();
  let id = 0;
  const ctx = new Proxy({clearRect() { paints++; }}, { get(target, key) { return target[key] ?? (() => {}); } });
  const canvas = {width: 0, height: 0, getContext: () => ctx, getBoundingClientRect: () => {
    layoutReads++; return {width: 114, height: 114};
  }};
  const el = {setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => canvas};
  const container = {classList: {toggle() {}}, dataset: {}, setAttribute() {}, querySelector: () => el};
  const original = Object.fromEntries(['window', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'].map(k => [k, globalThis[k]]));
  t.after(() => { for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  } });
  globalThis.window = {get devicePixelRatio() { return dpr; }};
  globalThis.requestAnimationFrame = fn => { pending.set(++id, fn); return id; };
  globalThis.cancelAnimationFrame = k => pending.delete(k);
  globalThis.fetch = async () => new Response(null, {status: 404});
  const flush = () => {
    const frame = [...pending.values()];
    pending.clear();
    for (const fn of frame) fn(16);
  };
  const map = mountMinimap(container);
  t.after(() => map.destroy());
  map.update({x: 0, z: 0, headingDeg: 0});
  map.setVisible(true);
  flush();
  assert.equal(paints, 1);
  const idleLayout = layoutReads;
  for (let i = 0; i < 100; i++) { map.update({x: 0, z: 0, headingDeg: 0}); flush(); }
  assert.equal(paints, 1);
  assert.equal(layoutReads, idleLayout);
  map.update({x: 0, z: 0, headingDeg: 90});
  flush();
  assert.equal(paints, 2);
  dpr = 2;
  map.update({x: 0, z: 0, headingDeg: 90});
  flush();
  assert.equal(paints, 3);
  assert.equal(canvas.width, 228);
});

test('minimap paces continuous motion to ~20 Hz, skips sub-pixel deltas, and avoids per-frame layout reads', (t) => {
  assert.equal(minimapFrameIntervalMs(false), 50);
  assert.equal(minimapFrameIntervalMs(true), 33);
  assert.equal(
    shouldRedrawMinimap({ x: 0, z: 0, spanM: 25000, headingDeg: 10 }, { x: 10, z: 5, spanM: 25000, headingDeg: 10.1 }, 160),
    false,
    '10 m move across 25 km (0.06 px) skips redundant Canvas2D redraw',
  );
  assert.equal(
    shouldRedrawMinimap({ x: 0, z: 0, spanM: 25000, headingDeg: 10 }, { x: 60, z: 0, spanM: 25000, headingDeg: 10 }, 160),
    true,
    'visible shift (>0.25 px) triggers redraw',
  );
  assert.equal(
    shouldRedrawMinimap({ x: 0, z: 0, spanM: 25000, headingDeg: 359.8 }, { x: 0, z: 0, spanM: 25000, headingDeg: 0.1 }, 160),
    false,
    'angle wrap within 0.5 deg skips redraw',
  );

  let paints = 0, layoutReads = 0;
  const pending = new Map();
  let id = 0;
  const ctx = new Proxy({ clearRect() { paints++; } }, { get(target, key) { return target[key] ?? (() => {}); } });
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    getBoundingClientRect: () => {
      layoutReads++;
      return { width: 160, height: 160 };
    },
  };
  const el = { setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => canvas };
  const container = { classList: { toggle() {} }, dataset: {}, setAttribute() {}, querySelector: () => el };
  const original = Object.fromEntries(['window', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'].map(k => [k, globalThis[k]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.requestAnimationFrame = fn => { pending.set(++id, fn); return id; };
  globalThis.cancelAnimationFrame = k => pending.delete(k);
  globalThis.fetch = async () => new Response(null, { status: 404 });

  const map = mountMinimap(container);
  map.update({ x: 0, z: 0, headingDeg: 0 });
  map.setVisible(true);
  const runAt = (ms) => {
    const frame = [...pending.values()];
    pending.clear();
    for (const fn of frame) fn(ms);
  };
  runAt(0);
  const initialLayoutReads = layoutReads;
  assert.equal(paints, 1);

  // Simulate 1 second of 60 Hz bird flight moving 500 m/s (with target jumps every 100 ms).
  for (let frame = 1; frame <= 60; frame++) {
    const tMs = frame * 16.67;
    if (frame % 6 === 0) map.update({ x: (tMs / 1000) * 500, z: 0, headingDeg: 0 });
    runAt(tMs);
  }
  assert.equal(layoutReads, initialLayoutReads, 'zero getBoundingClientRect calls during animation frames');
  assert.ok(paints <= 22, `paced continuous follow should paint <= 22 times/sec (got ${paints})`);
  map.destroy();
});

test('minimap hides .minimap-place pill initially and over open water where no place resolves', async (t) => {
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
  const toggleBtn = {
    setAttribute() {},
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
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.fetch = async () => new Response(JSON.stringify(rawData), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  map = mountMinimap(container);

  // Empty on mount -> pill stays hidden so no floating blank white box appears.
  assert.equal(placeEl.hidden, true);
  assert.equal(placeEl.style.display, 'none');

  // Reveal and wait for minimap.json to decode.
  const tower = toLocal(34.9875572, 135.7593223);
  map.update({ x: tower.x, z: tower.z, headingDeg: 0 });
  map.setVisible(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(primaryEl.textContent, '京都タワー');
  assert.equal(placeEl.hidden, false);
  assert.equal(placeEl.style.display, '');

  // Over open water in Osaka Bay where no spot/municipality/prefecture matches -> pill hides cleanly.
  const openBay = toLocal(34.55, 135.25);
  assert.equal(resolvePlaceName(openBay.x, openBay.z, minimapData, 'ja').kind, 'none');
  map.update({ x: openBay.x, z: openBay.z, headingDeg: 90 });
  assert.equal(primaryEl.textContent, '');
  assert.equal(secondaryEl.textContent, '');
  assert.equal(placeEl.hidden, true);
  assert.equal(placeEl.style.display, 'none');

  // Returning to land restores the pill immediately.
  map.update({ x: tower.x, z: tower.z, headingDeg: 180 });
  assert.equal(primaryEl.textContent, '京都タワー');
  assert.equal(placeEl.hidden, false);
  assert.equal(placeEl.style.display, '');
});
