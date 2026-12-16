import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { getTransformedRoutes } from '@vercel/routing-utils';
import {
  CACHE_PREFIX,
  cacheNameForVersion,
  isCacheableMapPath,
  putInMapCache,
  shouldCacheMapRequest,
  staleCacheNames,
  versionedAssetUrl,
} from '../src/scripts/hero/asset-cache.ts';
import {
  NEAR_FOREST_BOX,
  POST_OPEN_STAGES,
  openingStartupPlan,
} from '../src/scripts/hero/opening-priority.ts';
import { VIEWS } from '../src/scripts/hero/views.ts';
import { decodeWoodlandDensity } from '../src/scripts/hero/woodland-texture.ts';
import { decodeForestBiome, sampleForestBiome } from '../src/scripts/hero/forest-biome.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';

function resolveVercelHeaders(routes, rawUrl) {
  const parsed = new URL(rawUrl, 'https://kuas-photography-club.vercel.app');
  const out = {};
  for (const r of routes) {
    if (!r.src || !r.headers) continue;
    const re = new RegExp(r.src);
    if (!re.test(parsed.pathname)) continue;
    if (r.has?.some((cond) => cond.type === 'query' && !parsed.searchParams.has(cond.key))) continue;
    if (r.missing?.some((cond) => cond.type === 'query' && parsed.searchParams.has(cond.key))) continue;
    Object.assign(out, r.headers);
  }
  return out;
}

test('cache versioning names active cache, identifies stale caches, and preserves unrelated caches', () => {
  assert.equal(cacheNameForVersion('a1b2c3d4e5'), `${CACHE_PREFIX}a1b2c3d4e5`);
  assert.equal(cacheNameForVersion(''), `${CACHE_PREFIX}v1`);

  const stale = staleCacheNames(
    ['kuas-map-data-old1', 'kuas-map-data-new2', 'kuas-map-data-old3', 'other-app-cache'],
    'new2',
  );
  assert.deepEqual(stale, ['kuas-map-data-old1', 'kuas-map-data-old3']);
});

test('versionedAssetUrl and shouldCacheMapRequest restrict caching to static map data and never cache HTML', () => {
  assert.equal(versionedAssetUrl('/kyoto/buildings.bin', 'abc12345'), '/kyoto/buildings.bin?v=abc12345');
  assert.equal(versionedAssetUrl('/kansai/basin-mobile.webp', 'abc12345'), '/kansai/basin-mobile.webp?v=abc12345');
  assert.equal(versionedAssetUrl('/kyoto/buildings.bin?v=existing', 'abc12345'), '/kyoto/buildings.bin?v=existing');
  assert.equal(versionedAssetUrl('/kyoto/buildings.bin?foo=1', 'abc12345'), '/kyoto/buildings.bin?foo=1&v=abc12345');
  assert.equal(versionedAssetUrl('/kyoto/buildings.bin', ''), '/kyoto/buildings.bin');

  // HTML, redirects, API, admin, and SW script must never be versioned or cached as map data.
  for (const nonData of ['/', '/en/', '/index.html', '/kansai/', '/kansai/index.html', '/api/schedule.json', '/admin/', '/sw.js']) {
    assert.equal(isCacheableMapPath(nonData), false, `${nonData} must not be cacheable map data`);
    assert.equal(versionedAssetUrl(nonData, 'abc12345'), nonData);
    assert.equal(shouldCacheMapRequest(nonData, { method: 'GET', origin: 'https://kuas-photography-club.vercel.app' }), false);
  }

  const origin = 'https://kuas-photography-club.vercel.app';
  assert.equal(shouldCacheMapRequest('/kyoto/buildings.bin?v=abc', { method: 'GET', mode: 'cors', origin }), true);
  assert.equal(shouldCacheMapRequest('/kansai/sacred/3587-1621.json.gz?v=abc', { method: 'GET', mode: 'cors', origin }), true);
  assert.equal(shouldCacheMapRequest('/kyoto/buildings.bin?v=abc', { method: 'POST', origin }), false);
  assert.equal(shouldCacheMapRequest('/kyoto/buildings.bin?v=abc', { method: 'GET', mode: 'navigate', origin }), false);
  assert.equal(shouldCacheMapRequest('/kyoto/buildings.bin?v=abc', { method: 'GET', hasRange: true, origin }), false);
  assert.equal(shouldCacheMapRequest('https://evil.example/kyoto/buildings.bin?v=abc', { method: 'GET', origin }), false);
});

test('putInMapCache recovers from Safari QuotaExceededError and fails gracefully when storage is unavailable', async () => {
  const stored = new Map([
    ['https://example.test/kyoto/old-1.bin?v=v2', 'old1'],
    ['https://example.test/kyoto/old-2.bin?v=v2', 'old2'],
    ['https://example.test/kyoto/old-3.bin?v=v2', 'old3'],
    ['https://example.test/kyoto/old-4.bin?v=v2', 'old4'],
  ]);
  let putCalls = 0;
  const mockCache = {
    async keys() {
      return [...stored.keys()];
    },
    async delete(key) {
      return stored.delete(key);
    },
    async put(url, res) {
      putCalls++;
      if (putCalls === 1) {
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      stored.set(url, res);
    },
  };
  const mockStorage = {
    async open(name) {
      assert.equal(name, `${CACHE_PREFIX}v2`);
      return mockCache;
    },
  };

  const ok = await putInMapCache(
    'https://example.test/kyoto/buildings.bin?v=v2',
    new Response('data', { status: 200 }),
    'v2',
    mockStorage,
  );
  assert.equal(ok, true);
  assert.equal(putCalls, 2);
  assert.equal(stored.has('https://example.test/kyoto/old-1.bin?v=v2'), false, 'oldest entry evicted on quota error');
  assert.equal(stored.has('https://example.test/kyoto/buildings.bin?v=v2'), true);

  // Never cache 206 partial or 404 responses.
  assert.equal(await putInMapCache('https://example.test/kyoto/a.bin?v=v2', new Response('part', { status: 206 }), 'v2', mockStorage), false);
  assert.equal(await putInMapCache('https://example.test/kyoto/a.bin?v=v2', new Response('nope', { status: 404 }), 'v2', mockStorage), false);

  // Storage throwing unconditionally (Safari Private Browsing / evicted bucket) must never throw.
  const brokenStorage = { async open() { throw new Error('SecurityError'); } };
  assert.equal(
    await putInMapCache('https://example.test/kyoto/buildings.bin?v=v2', new Response('data', { status: 200 }), 'v2', brokenStorage),
    false,
  );
});

test('public/sw.js enforces versioned cache cleanup, HTML navigation bypass, Range bypass, and Safari quota recovery', () => {
  const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /self\.skipWaiting\(\)/);
  assert.match(sw, /self\.clients\.claim\(\)/);
  assert.match(sw, /req\.mode === 'navigate'/);
  assert.match(sw, /req\.headers\.has\('range'\)/);
  assert.match(sw, /QuotaExceededError/);
  assert.match(sw, /caches\.delete/);
  assert.match(sw, /url\.searchParams\.has\('v'\)/);
});

test('openingStartupPlan prioritizes only opening-view DEMs and near forest grids for central Kyoto viewpoints', () => {
  const shogunzuka = openingStartupPlan(VIEWS.shogunzuka);
  assert.deepEqual(shogunzuka.openingDems, ['far', 'near']);
  assert.equal(shogunzuka.deferredDems[0], 'outer');
  assert.ok(shogunzuka.deferredDems.includes('arashiyama'));
  assert.ok(shogunzuka.deferredDems.includes('kameokaCampus'));
  assert.ok(shogunzuka.deferredDems.includes('sonobe'));
  assert.ok(shogunzuka.deferredDems.includes('nara'));
  assert.equal(shogunzuka.useNearForestGrids, true);
  assert.equal(shogunzuka.loadOuterPhotoAtOpen, false);
  assert.deepEqual(shogunzuka.postOpenStages, POST_OPEN_STAGES);

  const daimonji = openingStartupPlan(VIEWS.daimonji);
  assert.deepEqual(daimonji.openingDems, ['far', 'near']);
  assert.equal(daimonji.useNearForestGrids, true);
  assert.equal(daimonji.loadOuterPhotoAtOpen, false);

  const arashiyama = openingStartupPlan(VIEWS.arashiyama);
  assert.ok(arashiyama.openingDems.includes('arashiyama'));
  assert.equal(arashiyama.loadOuterPhotoAtOpen, false);
  assert.equal(arashiyama.useNearForestGrids, true);

  const atago = openingStartupPlan(VIEWS.atago);
  assert.ok(atago.openingDems.includes('arashiyama'));

  const kameoka = openingStartupPlan(VIEWS.kameokaTerrace);
  assert.ok(kameoka.openingDems.includes('kameokaCampus'));
  assert.ok(kameoka.openingDems.includes('outer'));
  assert.equal(kameoka.loadOuterPhotoAtOpen, true);
  assert.equal(kameoka.useNearForestGrids, false);

  const tennozan = openingStartupPlan(VIEWS.tennozan);
  assert.ok(tennozan.openingDems.includes('outer'));
  assert.equal(tennozan.loadOuterPhotoAtOpen, true);
  assert.equal(tennozan.useNearForestGrids, false);
});

test('decodeWoodlandDensity round-trips KWD1 binaries and validates shipped near & full pre-baked grids', () => {
  const buf = new ArrayBuffer(24 + 4);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x4b574431, false); // 'KWD1'
  dv.setInt32(4, -100, true);
  dv.setInt32(8, -200, true);
  dv.setUint32(12, 100, true);
  dv.setUint32(16, 2, true);
  dv.setUint32(20, 2, true);
  new Uint8Array(buf, 24).set([0, 128, 255, 64]);

  const parsed = decodeWoodlandDensity(new Uint8Array(buf));
  assert.deepEqual(parsed.box, [-100, -200, 100, 0]);
  assert.equal(parsed.step, 100);
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 2);
  assert.deepEqual([...parsed.cells], [0, 128, 255, 64]);

  assert.throws(() => decodeWoodlandDensity(new Uint8Array(10)), /Invalid woodland density header/);
  const badMagic = new Uint8Array(buf.slice(0));
  badMagic[0] = 0x58;
  assert.throws(() => decodeWoodlandDensity(badMagic), /Invalid woodland density magic/);

  // Validate shipped pre-baked binary grids under public/kyoto/.
  const nearWoodPath = new URL('../public/kyoto/woodland-density-near.bin', import.meta.url);
  const fullWoodPath = new URL('../public/kyoto/woodland-density.bin', import.meta.url);
  const nearBiomePath = new URL('../public/kyoto/forest-biome-near.bin', import.meta.url);
  assert.ok(statSync(nearWoodPath).size < 130_000, 'near woodland grid stays compact (<130 KB)');
  assert.ok(statSync(nearBiomePath).size < 130_000, 'near forest biome grid stays compact (<130 KB)');

  const nearWood = decodeWoodlandDensity(gunzipSync(readFileSync(nearWoodPath)));
  const fullWood = decodeWoodlandDensity(gunzipSync(readFileSync(fullWoodPath)));
  const nearBiome = decodeForestBiome(gunzipSync(readFileSync(nearBiomePath)));
  assert.deepEqual(nearWood.box, NEAR_FOREST_BOX);
  assert.deepEqual(nearBiome.box, NEAR_FOREST_BOX);
  assert.ok(fullWood.box[0] <= NEAR_FOREST_BOX[0] && fullWood.box[2] >= NEAR_FOREST_BOX[2]);

  const sampleWood = (grid, x, z) => {
    const u = (x - grid.box[0]) / (grid.box[2] - grid.box[0]);
    const v = (z - grid.box[1]) / (grid.box[3] - grid.box[1]);
    const ix = Math.max(0, Math.min(grid.width - 1, Math.floor(u * grid.width)));
    const iz = Math.max(0, Math.min(grid.height - 1, Math.floor(v * grid.height)));
    return grid.cells[iz * grid.width + ix] / 255;
  };
  const hiei = toLocal(35.0616, 135.8414);
  const shijo = toLocal(35.0037, 135.7597);
  assert.ok(sampleWood(nearWood, hiei.x, hiei.z) > 0.6, 'Mt. Hiei slope is densely wooded in near grid');
  assert.ok(sampleWood(nearWood, shijo.x, shijo.z) < 0.1, 'Downtown Shijo-Karasuma is unwooded in near grid');
  assert.notEqual(sampleForestBiome(nearBiome, hiei.x, hiei.z), null, 'Mt. Hiei has biome classification in near grid');
});

test('vercel.json prevents double compression on pre-gzipped .bin files and sets immutable caching only for versioned map data', () => {
  const cfg = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const { routes, error } = getTransformedRoutes({ headers: cfg.headers });
  assert.equal(error, null);

  // Pre-gzipped .bin files get Content-Type: application/gzip so Vercel does not wrap them in Brotli.
  const bldgVersioned = resolveVercelHeaders(routes, '/kyoto/buildings.bin?v=deadbeef01');
  assert.equal(bldgVersioned['Content-Type'], 'application/gzip');
  assert.equal(bldgVersioned['Cache-Control'], 'public, max-age=31536000, immutable');

  const occVersioned = resolveVercelHeaders(routes, '/kyoto/occlusion/buildings-2048.bin?v=deadbeef01');
  assert.equal(occVersioned['Content-Type'], 'application/gzip');
  assert.equal(occVersioned['Cache-Control'], 'public, max-age=31536000, immutable');

  // Raw binary stars.bin must NOT be labeled application/gzip.
  const stars = resolveVercelHeaders(routes, '/kyoto/stars.bin?v=deadbeef01');
  assert.equal(stars['Content-Type'], undefined);
  assert.equal(stars['Cache-Control'], 'public, max-age=31536000, immutable');

  // Unversioned map data gets short SWR cache rather than immutable.
  const bldgPlain = resolveVercelHeaders(routes, '/kyoto/buildings.bin');
  assert.equal(bldgPlain['Content-Type'], 'application/gzip');
  assert.equal(bldgPlain['Cache-Control'], 'public, max-age=3600, stale-while-revalidate=86400');

  const kansaiVersioned = resolveVercelHeaders(routes, '/kansai/basin-mobile.webp?v=deadbeef01');
  assert.equal(kansaiVersioned['Cache-Control'], 'public, max-age=31536000, immutable');

  // Service worker must always revalidate so deploys update immediately.
  const swHeaders = resolveVercelHeaders(routes, '/sw.js');
  assert.equal(swHeaders['Cache-Control'], 'public, max-age=0, must-revalidate');

  // HTML documents and redirect pages must NEVER receive immutable caching.
  for (const htmlPath of ['/', '/en/', '/kansai/', '/kansai/index.html', '/trips/']) {
    const h = resolveVercelHeaders(routes, htmlPath);
    assert.equal(h['Cache-Control'], undefined, `${htmlPath} must keep default HTML revalidation headers`);
  }

  // Regression guard: every .bin under public/kyoto/ except stars.bin must actually be gzipped.
  const kyotoDir = join(process.cwd(), 'public', 'kyoto');
  const walk = (dir, acc = []) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, acc);
      else if (entry.name.endsWith('.bin')) acc.push(full);
    }
    return acc;
  };
  const nonGzip = [];
  for (const file of walk(kyotoDir)) {
    const bytes = readFileSync(file);
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      nonGzip.push(relative(kyotoDir, file).replaceAll('\\', '/'));
    }
  }
  assert.deepEqual(nonGzip, ['stars.bin']);
});
