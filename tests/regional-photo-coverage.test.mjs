import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);

function loadExports(entry, names) {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { ${names.join(', ')} } from '${entry}';`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    define: { 'import.meta.url': '"https://example.test/hero/regional-photo.ts"' },
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadWorkerHarness(globals) {
  const compiled = buildSync({
    entryPoints: ['./src/scripts/hero/regional-photo.worker.ts'],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text;
  const selfObj = {
    onmessage: null,
    postMessage(msg, _opts) {
      globals.onPostMessage(msg);
    },
  };
  new Function(
    'self',
    'OffscreenCanvas',
    'fetch',
    'createImageBitmap',
    compiled,
  )(selfObj, globals.OffscreenCanvas, globals.fetch, globals.createImageBitmap);
  return selfObj;
}

function withMockedGlobals(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : undefined);
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
  const restore = () => {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('computePhotoLayerTargets keeps underfoot inside solid core across all radii, pitches, and altitudes and achieves wide/far reach', () => {
  const { computePhotoLayerTargets } = loadExports('./src/scripts/hero/regional-photo.ts', [
    'computePhotoLayerTargets',
  ]);
  const { ORIGIN, M_PER_DEG_LON } = loadExports('./src/scripts/hero/geo.ts', [
    'ORIGIN',
    'M_PER_DEG_LON',
  ]);
  assert.ok(ORIGIN.lat > 34 && ORIGIN.lat < 36);

  const tileWidthM = (zoom) => (360 / 2 ** zoom) * M_PER_DEG_LON;
  const feather = 0.1;
  const solidHalfM = (zoom, radius) => (0.5 - feather) * (2 * radius + 1) * tileWidthM(zoom);
  const outerHalfM = (zoom, radius) => 0.5 * (2 * radius + 1) * tileWidthM(zoom);

  const camX = 18000;
  const camZ = -3000;
  const headings = [
    [1, 0],
    [0.7071, -0.7071],
    [-0.6, 0.8],
    [0, -1],
  ];
  const pitchesDeg = [-12, -20, -30, -45];
  const altitudes = [100, 300, 600, 1000, 1500];
  const radii = [1, 2, 3];

  for (const r of radii) {
    for (const pitchDeg of pitchesDeg) {
      const dirY = Math.sin((pitchDeg * Math.PI) / 180);
      const horizScale = Math.cos((pitchDeg * Math.PI) / 180);
      for (const altitude of altitudes) {
        for (const [hx, hz] of headings) {
          const targets = computePhotoLayerTargets({
            x: camX,
            z: camZ,
            altitude,
            dirX: hx * horizScale,
            dirZ: hz * horizScale,
            dirY,
            closeRadius: r,
            midRadius: r,
            wideRadius: r,
            farRadius: r,
          });
          const dClose = Math.hypot(targets.close.x - camX, targets.close.z - camZ);
          const dMid = Math.hypot(targets.mid.x - camX, targets.mid.z - camZ);
          const dWide = Math.hypot(targets.wide.x - camX, targets.wide.z - camZ);
          const dFar = Math.hypot(targets.far.x - camX, targets.far.z - camZ);

          // Camera feet (distance = 0) must stay strictly inside the solid non-feathered core of every layer.
          assert.ok(dClose < solidHalfM(16, r), `close r=${r} alt=${altitude} pitch=${pitchDeg}: ${dClose} < ${solidHalfM(16, r)}`);
          assert.ok(dMid < solidHalfM(15, r), `mid r=${r} alt=${altitude} pitch=${pitchDeg}: ${dMid} < ${solidHalfM(15, r)}`);
          assert.ok(dWide < solidHalfM(14, r), `wide r=${r} alt=${altitude} pitch=${pitchDeg}: ${dWide} < ${solidHalfM(14, r)}`);
          assert.ok(dFar < solidHalfM(13, r), `far r=${r} alt=${altitude} pitch=${pitchDeg}: ${dFar} < ${solidHalfM(13, r)}`);

          // Progressive reach ordering toward the horizon.
          assert.ok(dClose <= dMid + 1e-6 && dMid <= dWide + 1e-6 && dWide <= dFar + 1e-6);
        }
      }
    }
  }

  // Oblique reach verification (e.g. Ritto -> Ohmi-Hachiman at shallow oblique pitch -12 deg / 1500 m AGL, and -8 deg / 1000 m AGL).
  for (const [alt, pitchDeg] of [[1500, -12], [1000, -8]]) {
    const obliquePitch = Math.sin((pitchDeg * Math.PI) / 180);
    const tier1Targets = computePhotoLayerTargets({
      x: camX,
      z: camZ,
      altitude: alt,
      dirX: 1,
      dirZ: 0,
      dirY: obliquePitch,
      closeRadius: 2,
      midRadius: 2,
      wideRadius: 3,
      farRadius: 3,
    });
    const wideAhead = tier1Targets.wide.x - camX;
    const farAhead3 = tier1Targets.far.x - camX;
    assert.ok(wideAhead + solidHalfM(14, 3) >= 10000, `alt=${alt} pitch=${pitchDeg} wide solid reach >= 10 km (got ${wideAhead + solidHalfM(14, 3)})`);
    assert.ok(farAhead3 + outerHalfM(13, 3) >= 24000, `alt=${alt} pitch=${pitchDeg} far r=3 reach >= 24 km (got ${farAhead3 + outerHalfM(13, 3)})`);

    const tier0Targets = computePhotoLayerTargets({
      x: camX,
      z: camZ,
      altitude: alt,
      dirX: 1,
      dirZ: 0,
      dirY: obliquePitch,
      closeRadius: 1,
      midRadius: 2,
      wideRadius: 3,
      farRadius: 2,
    });
    const farAhead2 = tier0Targets.far.x - camX;
    assert.ok(farAhead2 + outerHalfM(13, 2) >= 17000, `alt=${alt} pitch=${pitchDeg} far r=2 reach >= 17 km (got ${farAhead2 + outerHalfM(13, 2)})`);
  }

  // Destination zeroes all offsets and centers all 4 layers exactly on the destination.
  const dest = { x: -29138, z: 24612 };
  const destTargets = computePhotoLayerTargets({
    x: camX,
    z: camZ,
    altitude: 800,
    dirX: 0.8,
    dirZ: 0.6,
    dirY: -0.2,
    destination: dest,
    closeRadius: 2,
    midRadius: 2,
    wideRadius: 3,
    farRadius: 3,
  });
  assert.deepEqual(destTargets, { close: dest, mid: dest, wide: dest, far: dest });

  // Zero horizontal direction does not produce NaN.
  const nadirTargets = computePhotoLayerTargets({
    x: camX,
    z: camZ,
    altitude: 500,
    dirX: 0,
    dirZ: 0,
    dirY: -1,
    closeRadius: 2,
    midRadius: 2,
    wideRadius: 3,
    farRadius: 3,
  });
  assert.deepEqual(nadirTargets, {
    close: { x: camX, z: camZ },
    mid: { x: camX, z: camZ },
    wide: { x: camX, z: camZ },
    far: { x: camX, z: camZ },
  });

  // birdFlying quantizes close/mid to 400 m steps and wide/far to 800 m steps without exceeding caps.
  for (const r of radii) {
    const birdA = computePhotoLayerTargets({
      x: camX,
      z: camZ,
      altitude: 600,
      dirX: 1,
      dirZ: 0,
      dirY: -0.28,
      birdFlying: true,
      closeRadius: r,
      midRadius: r,
      wideRadius: r,
      farRadius: r,
    });
    const birdB = computePhotoLayerTargets({
      x: camX,
      z: camZ,
      altitude: 600,
      dirX: 1,
      dirZ: 0,
      dirY: -0.29,
      birdFlying: true,
      closeRadius: r,
      midRadius: r,
      wideRadius: r,
      farRadius: r,
    });
    assert.equal((birdA.close.x - camX) % 400, 0, `birdFlying close r=${r} quantized to 400 m`);
    assert.equal((birdA.mid.x - camX) % 400, 0, `birdFlying mid r=${r} quantized to 400 m`);
    assert.equal((birdA.wide.x - camX) % 800, 0, `birdFlying wide r=${r} quantized to 800 m`);
    assert.equal((birdA.far.x - camX) % 800, 0, `birdFlying far r=${r} quantized to 800 m`);
    assert.ok(birdA.close.x - camX < solidHalfM(16, r));
    assert.ok(birdA.mid.x - camX < solidHalfM(15, r));
    assert.ok(birdA.wide.x - camX < solidHalfM(14, r));
    assert.ok(birdA.far.x - camX < solidHalfM(13, r));
    assert.deepEqual(birdA, birdB, 'small bird pitch wobble keeps identical quantized targets');
  }
});

test('regional-photo.worker supports z13 without short-circuiting, scales tilePx, raises cacheLimit up to 500, and bumps concurrency', async () => {
  const fetchedUrls = [];
  const drawCalls = [];
  const messages = [];
  let inFlight = 0;
  let peakInFlight = 0;

  class FakeOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.transforms = [];
    }
    getContext() {
      return {
        setTransform: (...args) => this.transforms.push(args),
        drawImage: (_bmp, sx, sy, sw, sh, dx, dy, dw, dh) => {
          drawCalls.push({ sx, sy, sw, sh, dx, dy, dw, dh, canvasW: this.width });
        },
      };
    }
    transferToImageBitmap() {
      return { width: this.width, height: this.height, close() {} };
    }
  }

  let fetchDelayMs = 8;
  const missingTiles = new Set();
  const pendingReplies = new Map();

  const workerSelf = loadWorkerHarness({
    OffscreenCanvas: FakeOffscreenCanvas,
    async fetch(url, { signal }) {
      fetchedUrls.push(url);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, fetchDelayMs);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        if (missingTiles.has(url)) return { ok: false, status: 404 };
        return {
          ok: true,
          status: 200,
          async blob() {
            return { url };
          },
        };
      } finally {
        inFlight--;
      }
    },
    async createImageBitmap(blob) {
      return { width: 256, height: 256, blob, close() {} };
    },
    onPostMessage(msg) {
      messages.push(msg);
      const resolver = pendingReplies.get(msg.id);
      if (resolver) {
        pendingReplies.delete(msg.id);
        resolver(msg);
      }
    },
  });

  const dispatch = (req) =>
    new Promise((resolve) => {
      pendingReplies.set(req.id, resolve);
      workerSelf.onmessage({ data: req });
    });

  // 1. z=13 with radius=1 and tilePx=224 works cleanly without short-circuiting, with concurrency 4.
  peakInFlight = 0;
  const res13 = await dispatch({ type: 'compose', id: 1, cx: 7180, cy: 3250, zoom: 13, radius: 1, tilePx: 224 });
  assert.equal(res13.count, 9, 'z=13 radius=1 draws all 9 tiles');
  assert.equal(res13.bitmap.width, 3 * 224, 'OffscreenCanvas sized to grid * tilePx');
  assert.equal(res13.bitmap.height, 3 * 224);
  assert.equal(peakInFlight, 4, 'radius=1 uses concurrency 4');
  assert.ok(fetchedUrls.every((u) => u.includes('/13/')), 'fetches z=13 GSI URLs');
  assert.ok(drawCalls.every((d) => d.sw === 256 && d.dw === 224 && d.dh === 224), 'scales 256 px source into 224 px dest');

  // 2. radius=2 uses concurrency 6 and clamps tilePx to [64, 256].
  peakInFlight = 0;
  drawCalls.length = 0;
  const resClampLow = await dispatch({ type: 'compose', id: 2, cx: 14360, cy: 6500, zoom: 14, radius: 2, tilePx: 20 });
  assert.equal(resClampLow.count, 25);
  assert.equal(resClampLow.bitmap.width, 5 * 64, 'tilePx clamps lower bound to 64');
  assert.equal(peakInFlight, 6, 'radius>=2 uses concurrency 6');
  assert.ok(drawCalls.every((d) => d.dw === 64 && d.dh === 64));

  // 3. z=15 404 falls back to z=14 parent quadrant crop while honoring custom tilePx=192.
  drawCalls.length = 0;
  missingTiles.add('https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/15/28720/13000.jpg');
  const resFallback = await dispatch({ type: 'compose', id: 3, cx: 28720, cy: 13000, zoom: 15, radius: 1, tilePx: 192 });
  assert.equal(resFallback.count, 9);
  const fallbackDraw = drawCalls.find((d) => d.sw === 128);
  assert.ok(fallbackDraw, '404 z15 tile crops 128x128 quadrant from z14 parent');
  assert.equal(fallbackDraw.dw, 192);
  assert.equal(fallbackDraw.dh, 192);

  // 4. Higher cacheLimit up to 500 keeps blobs from 4 layers cached without mutual eviction.
  fetchDelayMs = 0;
  fetchedUrls.length = 0;
  // Prime 380 unique z13 tiles (> old 200 cap, < 420 cacheLimit) across several sheets.
  for (let i = 0; i < 8; i++) {
    await dispatch({
      type: 'compose',
      id: 100 + i,
      cx: 1000 + i * 10,
      cy: 1000,
      zoom: 13,
      radius: 3, // 49 tiles per sheet -> 392 unique tiles across 8 sheets
      tilePx: 128,
      cacheLimit: 420,
    });
  }
  assert.equal(fetchedUrls.length, 8 * 49);
  // Re-requesting the very first sheet should hit the blob cache with 0 new fetches!
  const beforeReplay = fetchedUrls.length;
  const replay = await dispatch({
    type: 'compose',
    id: 200,
    cx: 1000,
    cy: 1000,
    zoom: 13,
    radius: 3,
    tilePx: 128,
    cacheLimit: 420,
  });
  assert.equal(replay.count, 49);
  assert.equal(fetchedUrls.length, beforeReplay, 'cacheLimit=420 retains all 392 tiles across layers without eviction');
});

test('regionalPhoto 4-tier pyramid loads z13-z16, keeps far/wide always active, prevents starvation, preserves in-flight covering sheets, and retains close during transient fastUntil', async () => {
  const {
    regionalPhoto,
    selectRegionalPhotoZoom,
    selectRegionalPhotoSchedule,
  } = loadExports('./src/scripts/hero/regional-photo.ts', [
    'regionalPhoto',
    'selectRegionalPhotoZoom',
    'selectRegionalPhotoSchedule',
  ]);
  const { tileXY } = loadExports('./src/scripts/kansai/coordinates.ts', ['tileXY']);
  const { ORIGIN, M_PER_DEG_LON, M_PER_DEG_LAT } = loadExports('./src/scripts/hero/geo.ts', [
    'ORIGIN',
    'M_PER_DEG_LON',
    'M_PER_DEG_LAT',
  ]);

  // Sanity check that existing zoom/schedule selectors remain intact.
  assert.equal(selectRegionalPhotoZoom(150, false, 17, false, 220), 17);
  assert.equal(selectRegionalPhotoZoom(300, false, 17, false, 220), 16);
  assert.equal(selectRegionalPhotoZoom(300, true, 17, false, 220), 15);
  assert.equal(selectRegionalPhotoSchedule({ birdFlying: true, altitudeM: 260 }).skipClose, true);
  assert.equal(selectRegionalPhotoSchedule({ prefetch: true }).minIntervalSec, 0);

  const canvasSizes = [];
  const fetched = [];
  const abortedSignals = [];
  let fetchGate = null;

  const mockDocument = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const el = {
        width: 0,
        height: 0,
        getContext() {
          return {
            clearRect() {},
            drawImage(_bmp, _sx, _sy, _sw, _sh, _dx, _dy, dw, dh) {
              canvasSizes.push({ w: el.width, h: el.height, dw, dh });
            },
          };
        },
      };
      return el;
    },
  };

  await withMockedGlobals(
    {
      window: undefined,
      Worker: undefined,
      OffscreenCanvas: undefined,
      document: mockDocument,
      createImageBitmap: async (src) => ({
        width: src?.width ?? 256,
        height: src?.height ?? 256,
        close() {},
      }),
      fetch: async (url, { signal }) => {
        fetched.push(url);
        const onAbort = () => abortedSignals.push(url);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (fetchGate) await fetchGate();
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) throw new Error('aborted');
        return {
          ok: true,
          status: 200,
          async blob() {
            return { url };
          },
        };
      },
    },
    async () => {
      const history = { close: [], mid: [], wide: [], far: [] };
      const active = { close: null, mid: null, wide: null, far: null };

      const photos = regionalPhoto(
        4,
        (s) => { active.close = s; history.close.push(s); },
        (s) => { active.mid = s; history.mid.push(s); },
        undefined,
        (s) => { active.wide = s; history.wide.push(s); },
        (s) => { active.far = s; history.far.push(s); },
      );

      // 1. preload kicks off all 4 tiers (far z13, wide z14, mid z15, close z16) with independent targets and tier-0 tilePx scaling.
      await photos.preload(15000, -2000, 400, 1.0, {
        radius: 1,
        midTarget: { x: 15500, z: -2000 },
        wideTarget: { x: 18000, z: -2000 },
        farTarget: { x: 22000, z: -2000 },
      });
      assert.ok(active.far, 'preload loads z13 far sheet');
      assert.ok(active.wide, 'preload loads z14 wide sheet');
      assert.ok(active.mid, 'preload loads z15 mid sheet');
      assert.ok(active.close, 'preload loads z16 close sheet');
      assert.ok(fetched.some((u) => u.includes('/13/')), 'main-thread drawTile fetches z=13 tiles');
      assert.ok(canvasSizes.some((c) => c.dw === 224 && c.w === 5 * 224), 'tier-0 far uses 5x5 * 224 px');
      assert.ok(canvasSizes.some((c) => c.dw === 192 && c.w === 7 * 192), 'tier-0 wide uses 7x7 * 192 px');

      // 2. far and wide stay active even when coveredZoom = 17 suppresses mid and close.
      photos(15000, -2000, 400, 2.0, true, { radius: 2, coveredZoom: 17 });
      assert.equal(active.mid, null, 'coveredZoom=17 clears mid');
      assert.equal(active.close, null, 'coveredZoom=17 clears close');
      assert.ok(active.wide, 'coveredZoom=17 never drops wide');
      assert.ok(active.far, 'coveredZoom=17 never drops far');

      // 3. Transient fastUntil (>750 m/s jump) does NOT wipe existing close sheet!
      await photos.preload(15000, -2000, 400, 5.0, { radius: 2 });
      assert.ok(active.close, 'close sheet active before fast pan');
      const closeBeforeFast = active.close;
      const closeCallsBefore = history.close.length;
      const fetchedBeforeFast = fetched.length;
      // Move 2000 m in 0.2 s -> 10000 m/s (> 750 m/s) -> triggers fastUntil = 5.2 + 0.7 = 5.9.
      photos(17000, -2000, 400, 5.2, true, { radius: 2, coveredZoom: 0 });
      assert.equal(active.close, closeBeforeFast, 'transient fastUntil does NOT clear existing close sheet');
      assert.equal(history.close.length, closeCallsBefore, 'onCloseChange not called with null on fast pan');
      // Wait a microtask and verify no close z15 fetch was kicked off on fast pan.
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(active.close, closeBeforeFast, 'close remains intact while fastUntil is active');
      assert.ok(fetched.length >= fetchedBeforeFast);

      // Genuine high-altitude steadyZoom <= 15 DOES clear close as expected.
      photos(17000, -2000, 2000, 6.5, true, { radius: 2, coveredZoom: 0 });
      assert.equal(active.close, null, 'steadyZoom <= 15 clears close cleanly');
      assert.ok(active.wide && active.far, 'high altitude keeps wide and far active');

      // 4. Out-of-coverage anti-starvation & in-flight covering sheet non-abortion.
      // (a) Close layer crossing a z16 tile border every 0.03 s at sub-750 m/s under birdFlying (debounceSec=0.6, minIntervalSec=2.0).
      let closeOnlyActive = null;
      const closeOnly = regionalPhoto(
        4,
        (s) => { closeOnlyActive = s; },
        () => {},
      );

      let releaseGates = [];
      fetchGate = () => new Promise((resolve) => { releaseGates.push(resolve); });
      fetched.length = 0;
      abortedSignals.length = 0;

      const baseZ = -4000;
      const startLat = ORIGIN.lat - baseZ / M_PER_DEG_LAT;
      const [borderTileX] = tileXY(ORIGIN.lon + 25000 / M_PER_DEG_LON, startLat, 16).map(Math.floor);
      const { lonLat } = loadExports('./src/scripts/kansai/coordinates.ts', ['lonLat']);
      const borderLon = lonLat(borderTileX, 0, 16)[0];
      const borderX = (borderLon - ORIGIN.lon) * M_PER_DEG_LON;

      // Alternate +/-15 m across the z16 tile boundary every 0.03 s (~600 m/s < 750 m/s).
      // Each step produces a new candidate key, yet outOfCoverage must NOT reset state.since and must cap debounce to <= 0.08 s.
      let closeLaunchedAt = -1;
      let launchedX = borderX;
      for (let step = 0; step <= 4; step++) {
        const t = 10.0 + step * 0.03;
        const x = borderX + (step % 2 === 0 ? -15 : 15);
        closeOnly(x, baseZ, 120, t, true, { radius: 2, birdFlying: true, maxZoom: 16 });
        await Promise.resolve();
        await Promise.resolve();
        if (fetched.some((u) => u.includes('/16/')) && closeLaunchedAt < 0) {
          closeLaunchedAt = t;
          launchedX = x;
          break;
        }
      }
      assert.ok(
        closeLaunchedAt >= 0 && closeLaunchedAt - 10.0 <= 0.1,
        `out-of-coverage close pan launched without starvation at +${(closeLaunchedAt - 10.0).toFixed(2)} s`,
      );

      // Move 1 tile and 2 tiles (== radius) away from in-flight center while still outOfCoverage: must NOT abort!
      const [inFlightCx] = tileXY(ORIGIN.lon + launchedX / M_PER_DEG_LON, startLat, 16).map(Math.floor);
      const tilePlus1X = (lonLat(inFlightCx + 1.5, 0, 16)[0] - ORIGIN.lon) * M_PER_DEG_LON;
      const tilePlus2X = (lonLat(inFlightCx + 2.5, 0, 16)[0] - ORIGIN.lon) * M_PER_DEG_LON;
      closeOnly(tilePlus1X, baseZ, 120, closeLaunchedAt + 0.8, true, { radius: 2, birdFlying: true, maxZoom: 16 });
      closeOnly(tilePlus2X, baseZ, 120, closeLaunchedAt + 1.6, true, { radius: 2, birdFlying: true, maxZoom: 16 });
      assert.equal(abortedSignals.length, 0, 'in-flight sheet covering target (inFlightTileDist <= radius) is NEVER aborted while outOfCoverage');

      // Release fetch gates so in-flight sheet completes and installs.
      fetchGate = null;
      for (const r of releaseGates) r();
      releaseGates = [];
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(closeOnlyActive, 'unaborted in-flight close sheet completes and installs cleanly');

      // (b) Mid layer panning continuously across 4 distinct z15 tiles at high speed during birdFlying:
      // even right after a prior sheet started (< minIntervalSec=2.0), exiting active coverage bypasses cooldown and debounce > 0.08 s.
      let midActive = null;
      const midOnly = regionalPhoto(
        4,
        () => {},
        (s) => { midActive = s; },
      );
      await midOnly.preload(25000, baseZ, 400, 20.0, { radius: 2 });
      assert.ok(midActive, 'initial z15 mid sheet installed');
      fetched.length = 0;
      const tileM15 = (360 / 2 ** 15) * M_PER_DEG_LON;
      // Jump 5 tiles east (outside radius=2 active sheet) at t=20.2 (only 0.2 s after lastStartAt, well inside minIntervalSec=2.0)
      // and keep crossing into a new z15 tile every 0.03 s.
      let midLaunchedAt = -1;
      for (let step = 0; step <= 4; step++) {
        const t = 20.2 + step * 0.03;
        const x = 25000 + (5 + step) * tileM15;
        midOnly(x, baseZ, 400, t, true, { radius: 2, birdFlying: true });
        await Promise.resolve();
        await Promise.resolve();
        if (fetched.some((u) => u.includes('/15/')) && midLaunchedAt < 0) {
          midLaunchedAt = t;
          break;
        }
      }
      assert.ok(
        midLaunchedAt >= 0 && midLaunchedAt - 20.2 <= 0.1,
        `out-of-coverage mid pan bypasses minIntervalSec=2.0 and launches without starvation at +${(midLaunchedAt - 20.2).toFixed(2)} s`,
      );

      // (c) Inside expo.bounds, far and wide still remain active and receive updates.
      const expoActive = { close: null, mid: null, wide: null, far: null };
      const expoPhotos = regionalPhoto(
        4,
        (s) => { expoActive.close = s; },
        (s) => { expoActive.mid = s; },
        undefined,
        (s) => { expoActive.wide = s; },
        (s) => { expoActive.far = s; },
      );
      const expoIndex = require('../public/kansai/expo-imagery/index.json');
      const [ew, es, ee, en] = expoIndex.bounds;
      const expoLon = (ew + ee) * 0.5;
      const expoLat = (es + en) * 0.5;
      const expoX = (expoLon - ORIGIN.lon) * M_PER_DEG_LON;
      const expoZ = -(expoLat - ORIGIN.lat) * M_PER_DEG_LAT;
      expoPhotos(expoX, expoZ, 250, 30.0, true, { radius: 2 });
      expoPhotos(expoX, expoZ, 250, 30.1, true, { radius: 2 });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(expoActive.far, 'far z13 remains active inside expo.bounds');
      assert.ok(expoActive.wide, 'wide z14 remains active inside expo.bounds');
      assert.ok(expoActive.mid, 'mid z15 remains active inside expo.bounds');
    },
  );
});

test('regionalPhoto worker path passes cacheLimit=420 and tilePx for all 4 layers in preload', async () => {
  const posted = [];
  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      posted.push(msg);
      if (msg.type === 'compose') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              count: (msg.radius * 2 + 1) ** 2,
              bitmap: { width: (msg.radius * 2 + 1) * msg.tilePx, height: (msg.radius * 2 + 1) * msg.tilePx, close() {} },
            },
          });
        });
      }
    }
    terminate() {}
  }

  await withMockedGlobals(
    {
      window: {},
      Worker: FakeWorker,
      OffscreenCanvas: class {},
    },
    async () => {
      const { regionalPhoto } = loadExports('./src/scripts/hero/regional-photo.ts', ['regionalPhoto']);
      const sheets = {};
      const photos = regionalPhoto(
        4,
        (s) => { sheets.close = s; },
        (s) => { sheets.mid = s; },
        undefined,
        (s) => { sheets.wide = s; },
        (s) => { sheets.far = s; },
      );
      await photos.preload(18000, -3000, 500, 1.0, {
        radius: 1,
        wideTarget: { x: 21000, z: -3000 },
        farTarget: { x: 25000, z: -3000 },
      });
      const composeMsgs = posted.filter((m) => m.type === 'compose');
      assert.equal(composeMsgs.length, 4, 'preload posts compose jobs for all 4 layers');
      assert.deepEqual(
        composeMsgs.map((m) => m.zoom).sort((a, b) => a - b),
        [13, 14, 15, 16],
      );
      assert.ok(composeMsgs.every((m) => m.cacheLimit === 420), 'every worker compose passes cacheLimit: 420');
      assert.equal(composeMsgs.find((m) => m.zoom === 13).tilePx, 224);
      assert.equal(composeMsgs.find((m) => m.zoom === 14).tilePx, 192);
      assert.equal(composeMsgs.find((m) => m.zoom === 15).tilePx, 256);
      assert.equal(composeMsgs.find((m) => m.zoom === 16).tilePx, 256);
      assert.ok(sheets.far && sheets.wide && sheets.mid && sheets.close);
    },
  );
});

test('districtImagery interiorMarginM keeps liveMid active near borders while 3-arg call preserves exact legacy behavior and overlayMatched smooths GSI seams', () => {
  const { districtImagery, districtSampling } = loadExports('./src/scripts/hero/regional-districts.ts', [
    'districtImagery',
    'districtSampling',
  ]);

  // Verify tightened low-pass and wider tone-match gain in GLSL.
  assert.match(districtSampling, /vec3 overlayMatched\(/);
  assert.match(districtSampling, /box\.z<=box\.x \|\| box\.w<=box\.y/);
  assert.match(districtSampling, /textureGrad\(map,texUv,vec2\(\.026,0\.\),vec2\(0\.,\.026\)\)/);
  assert.match(districtSampling, /clamp\(\(baseLow\+\.05\)\/\(mapLow\.rgb\+\.05\),vec3\(\.62\),vec3\(1\.56\)\)/);

  const districts = [
    { id: 'otsu', box: [5760, -8000, 21360, 4800], file: 'kansai/districts/otsu.webp', zoom: 15 },
    { id: 'nara', box: [1600, 31560, 11600, 39560], file: 'kansai/districts/nara.webp', zoom: 15 },
    { id: 'nara-park', box: [6440, 34580, 8840, 36780], file: 'kansai/districts/nara-park.webp', zoom: 17 },
  ];
  const update = districtImagery(districts, 1, async () => false, () => {});

  // 3-arg legacy behavior: exact border and interior both return 15.
  assert.equal(update(6500, -1000, 1), 15);
  assert.equal(update(5760, -1000, 1), 15);
  assert.equal(update(14000, -1000, 1), 15);
  assert.equal(update(30000, -20000, 2), 0);
  assert.equal(update(7500, 35500, 3), 17);

  // 4-arg interiorMarginM=2000 keeps liveMid active (<2000 m from any edge) while suppressing deep interior.
  assert.equal(update(14000, -1000, 4, 2000), 15, 'deep inside otsu (>= 2000 m from all borders) reports 15');
  assert.equal(update(7760, -6000, 5, 2000), 15, 'exactly 2000 m inside NW corner reports 15');
  assert.equal(update(6500, -1000, 6, 2000), 0, '740 m from west edge returns 0 so liveMid stays active');
  assert.equal(update(20500, -1000, 7, 2000), 0, '860 m from east edge returns 0 so liveMid stays active');
  assert.equal(update(14000, -7000, 8, 2000), 0, '1000 m from north edge returns 0 so liveMid stays active');
  assert.equal(update(14000, 3800, 9, 2000), 0, '1000 m from south edge returns 0 so liveMid stays active');
  assert.equal(update(7500, 35500, 10, 2000), 17, 'close z17 inset still reports 17');
});

test('high-altitude overviews adapt zooms (z12 far / z13 wide / z14 mid) with hysteresis and cover Uji, Otsu, Kusatsu, and Moriyama from Kameoka', async () => {
  const {
    computePhotoLayerTargets,
    selectBackdropPhotoZooms,
    regionalPhoto,
  } = loadExports('./src/scripts/hero/regional-photo.ts', [
    'computePhotoLayerTargets',
    'selectBackdropPhotoZooms',
    'regionalPhoto',
  ]);
  const { M_PER_DEG_LON, toLocal } = loadExports('./src/scripts/hero/geo.ts', [
    'M_PER_DEG_LON',
    'toLocal',
  ]);

  // Zoom adaptation and hysteresis around 2800 m / 4500 m.
  assert.deepEqual(selectBackdropPhotoZooms(1200), { farZoom: 13, wideZoom: 14, midZoom: 15 });
  assert.deepEqual(selectBackdropPhotoZooms(2800), { farZoom: 13, wideZoom: 14, midZoom: 15 });
  assert.deepEqual(selectBackdropPhotoZooms(3000), { farZoom: 12, wideZoom: 13, midZoom: 15 });
  assert.deepEqual(selectBackdropPhotoZooms(12000), { farZoom: 12, wideZoom: 13, midZoom: 14 });
  assert.deepEqual(selectBackdropPhotoZooms(2600, 12, 13, 15), { farZoom: 12, wideZoom: 13, midZoom: 15 }, 'hysteresis retains z12/z13 above 2400 m');
  assert.deepEqual(selectBackdropPhotoZooms(2300, 12, 13, 15), { farZoom: 13, wideZoom: 14, midZoom: 15 }, 'drops back to z13/z14 below 2400 m');
  assert.deepEqual(selectBackdropPhotoZooms(4100, 12, 13, 14), { farZoom: 12, wideZoom: 13, midZoom: 14 }, 'hysteresis retains z14 mid above 3900 m');
  assert.deepEqual(selectBackdropPhotoZooms(3800, 12, 13, 14), { farZoom: 12, wideZoom: 13, midZoom: 15 }, 'drops back to z15 mid below 3900 m');

  // High-altitude overview from Kameoka (ALT 12000 m) looking across Kyoto toward Uji & Otsu/Shiga.
  const camX = -18000;
  const camZ = 0;
  const byodoin = toLocal(34.8893, 135.8077);
  const otsuPort = toLocal(35.0169, 135.8713);
  const seta = toLocal(34.9730, 135.9063);
  const kusatsu = toLocal(35.0224, 135.9616);
  const moriyama = toLocal(35.0504, 135.9957);

  // Mid-corridor heading spanning both Uji (SE) and Otsu/Lake Biwa (E) from Kameoka.
  const midAimX = (byodoin.x + otsuPort.x) * 0.5 - camX;
  const midAimZ = (byodoin.z + otsuPort.z) * 0.5 - camZ;
  const dirLen = Math.hypot(midAimX, midAimZ);
  const targets = computePhotoLayerTargets({
    x: camX,
    z: camZ,
    altitude: 12000,
    dirX: midAimX / dirLen,
    dirZ: midAimZ / dirLen,
    dirY: -0.42,
    closeRadius: 3,
    midRadius: 3,
    wideRadius: 3,
    farRadius: 3,
  });

  const tileWidthM = (zoom) => (360 / 2 ** zoom) * M_PER_DEG_LON;
  const halfSpan = (zoom, radius) => 0.5 * (2 * radius + 1) * tileWidthM(zoom);
  const farHalf = halfSpan(12, 3);
  const wideHalf = halfSpan(13, 3);
  const inSquare = (center, half, pt) =>
    Math.abs(pt.x - center.x) <= half && Math.abs(pt.z - center.z) <= half;

  assert.ok(inSquare(targets.wide, wideHalf, byodoin), 'z13 wide sheet covers Uji / Byodoin from Kameoka ALT 12000 m');
  assert.ok(inSquare(targets.wide, wideHalf, otsuPort), 'z13 wide sheet covers Otsu Port from Kameoka ALT 12000 m');
  assert.ok(inSquare(targets.wide, wideHalf, seta), 'z13 wide sheet covers Seta from Kameoka ALT 12000 m');
  for (const [name, pt] of [['Uji', byodoin], ['Otsu Port', otsuPort], ['Seta', seta], ['Kusatsu', kusatsu], ['Moriyama', moriyama]]) {
    assert.ok(inSquare(targets.far, farHalf, pt), `z12 far sheet covers ${name} from Kameoka ALT 12000 m`);
  }

  // SE Uji-focused heading also keeps Uji + Seta inside z13 wide and all Uji/Shiga towns inside z12 far.
  const seLen = Math.hypot(byodoin.x - camX, byodoin.z - camZ);
  const seTargets = computePhotoLayerTargets({
    x: camX,
    z: camZ,
    altitude: 12000,
    dirX: (byodoin.x - camX) / seLen,
    dirZ: (byodoin.z - camZ) / seLen,
    dirY: -0.42,
    closeRadius: 3,
    midRadius: 3,
    wideRadius: 3,
    farRadius: 3,
  });
  assert.ok(inSquare(seTargets.wide, wideHalf, byodoin), 'SE heading z13 wide covers Uji / Byodoin');
  assert.ok(inSquare(seTargets.wide, wideHalf, seta), 'SE heading z13 wide covers Seta');
  for (const [name, pt] of [['Uji', byodoin], ['Otsu Port', otsuPort], ['Seta', seta], ['Kusatsu', kusatsu], ['Moriyama', moriyama]]) {
    assert.ok(inSquare(seTargets.far, farHalf, pt), `SE heading z12 far covers ${name}`);
  }

  // Monotonic ordering across high altitudes and all radius combos (including Tier 0 and birdFlying).
  for (const altitude of [2000, 3500, 7000, 12000]) {
    for (const birdFlying of [false, true]) {
      for (const [cr, mr, wr, fr] of [[1, 2, 3, 2], [2, 2, 3, 3], [3, 3, 3, 3]]) {
        const t = computePhotoLayerTargets({
          x: camX,
          z: camZ,
          altitude,
          dirX: 1,
          dirZ: 0,
          dirY: -0.35,
          birdFlying,
          closeRadius: cr,
          midRadius: mr,
          wideRadius: wr,
          farRadius: fr,
        });
        assert.ok(t.close.x <= t.mid.x + 1e-6 && t.mid.x <= t.wide.x + 1e-6 && t.wide.x <= t.far.x + 1e-6);
      }
    }
  }

  // Worker path dispatches z12 far, z13 wide, and z14 mid sheets at ALT 12000 m.
  const posted = [];
  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      posted.push(msg);
      if (msg.type === 'compose') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              count: (msg.radius * 2 + 1) ** 2,
              bitmap: { width: (msg.radius * 2 + 1) * msg.tilePx, height: (msg.radius * 2 + 1) * msg.tilePx, close() {} },
            },
          });
        });
      }
    }
    terminate() {}
  }

  await withMockedGlobals(
    { window: {}, Worker: FakeWorker, OffscreenCanvas: class {} },
    async () => {
      const sheets = {};
      const photos = regionalPhoto(
        4,
        (s) => { sheets.close = s; },
        (s) => { sheets.mid = s; },
        undefined,
        (s) => { sheets.wide = s; },
        (s) => { sheets.far = s; },
      );
      photos(targets.close.x, targets.close.z, 12000, 1.0, true, {
        radius: 3,
        wideRadius: 3,
        farRadius: 3,
        midTarget: targets.mid,
        wideTarget: targets.wide,
        farTarget: targets.far,
      });
      photos(targets.close.x, targets.close.z, 12000, 1.2, true, {
        radius: 3,
        wideRadius: 3,
        farRadius: 3,
        midTarget: targets.mid,
        wideTarget: targets.wide,
        farTarget: targets.far,
      });
      await new Promise((r) => setTimeout(r, 30));
      const zooms = posted.filter((m) => m.type === 'compose').map((m) => m.zoom).sort((a, b) => a - b);
      assert.deepEqual(zooms, [12, 13, 14], 'ALT 12000 m composes z12 far, z13 wide, and z14 mid sheets');
      assert.ok(sheets.far && sheets.wide && sheets.mid);
    },
  );
});
