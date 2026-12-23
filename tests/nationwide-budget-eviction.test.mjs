import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Pbf from 'pbf';
import { nationwideBudgetForTier } from '../src/scripts/hero/adaptive-quality.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { seasonWeights } from '../src/scripts/hero/seasons.ts';
import {
  WATER_MASK_LAND,
  WATER_MASK_SEA,
  buildDemTileMeshData,
  latLonToTile,
  tileToLocalBounds,
} from '../src/scripts/hero/nationwide-dem-math.ts';
import {
  DEFAULT_MAY_ALPINE_SNOWLINE_M,
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
  createNationwideGround,
  resolveAlpineSnowLineMeters,
} from '../src/scripts/hero/nationwide-ground.ts';
import {
  compileMvtVoxelTile,
  tileBoundsInfo,
  worldToTileXY,
} from '../src/scripts/hero/nationwide-city-math.ts';
import {
  LOW_TIER_NEAR_PROTECTED_RADIUS_TILES,
  createNationwideCity,
  simplifyLowTierDistantCityTile,
} from '../src/scripts/hero/nationwide-city.ts';
import {
  TILE_EMPTY_TTL_MS,
  TILE_TIMEOUT_BACKOFF_MS,
  TILE_TRANSIENT_BACKOFF_MS,
  classifyTileError,
  computeTileBudgetLimits,
  createRegionRequestEpoch,
  createTileFailureTracker,
} from '../src/scripts/hero/nationwide-tile-budget.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SKYLINE_JSON_PATH = path.join(REPO_ROOT, 'public/japan/skyline-cores.json');

/** Minimal Mapbox Vector Tile v2 PBF encoder for synthetic city tests. */
function encodeSyntheticMvt(layers) {
  const zigzag = (n) => (n << 1) ^ (n >> 31);
  const encodeGeom = (type, rings) => {
    const out = [];
    let cx = 0;
    let cy = 0;
    for (const pts of rings) {
      if (pts.length < 2) continue;
      out.push((1 & 0x7) | (1 << 3));
      out.push(zigzag(pts[0][0] - cx));
      out.push(zigzag(pts[0][1] - cy));
      cx = pts[0][0];
      cy = pts[0][1];
      const count = pts.length - 1;
      out.push((2 & 0x7) | (count << 3));
      for (let i = 1; i < pts.length; i++) {
        out.push(zigzag(pts[i][0] - cx));
        out.push(zigzag(pts[i][1] - cy));
        cx = pts[i][0];
        cy = pts[i][1];
      }
      if (type === 3) out.push((7 & 0x7) | (1 << 3));
    }
    return out;
  };

  const tilePbf = new Pbf();
  for (const layer of layers) {
    const keys = [];
    const values = [];
    const keyIdx = (k) => {
      let idx = keys.indexOf(k);
      if (idx < 0) {
        idx = keys.length;
        keys.push(k);
      }
      return idx;
    };
    const valIdx = (v) => {
      const idx = values.length;
      values.push(v);
      return idx;
    };
    const encodedFeatures = layer.features.map((f, idx) => {
      const tags = [];
      for (const [k, v] of Object.entries(f.properties ?? {})) {
        tags.push(keyIdx(k), valIdx(v));
      }
      return { id: idx + 1, tags, type: f.type, geom: encodeGeom(f.type, f.geometry) };
    });

    tilePbf.writeMessage(
      3,
      (_obj, pbf) => {
        pbf.writeVarintField(15, 2);
        pbf.writeStringField(1, layer.name);
        for (const f of encodedFeatures) {
          pbf.writeMessage(
            2,
            (_f, fpbf) => {
              fpbf.writeVarintField(1, f.id);
              if (f.tags.length) fpbf.writePackedVarint(2, f.tags);
              fpbf.writeVarintField(3, f.type);
              fpbf.writePackedVarint(4, f.geom);
            },
            f,
          );
        }
        for (const k of keys) pbf.writeStringField(3, k);
        for (const v of values) {
          pbf.writeMessage(
            4,
            (_v, vpbf) => {
              if (typeof v === 'number') {
                if (Number.isInteger(v)) vpbf.writeVarintField(4, v);
                else vpbf.writeDoubleField(3, v);
              } else {
                vpbf.writeStringField(1, String(v));
              }
            },
            v,
          );
        }
        pbf.writeVarintField(5, layer.extent ?? 4096);
      },
      layer,
    );
  }
  return tilePbf.finish();
}

function makeFlatElevGrid(n = 8, elev = 20) {
  const stride = n + 1;
  return { n, samples: new Float32Array(stride * stride).fill(elev) };
}

/* ---------- 1. Pure Unified Budget, Backoff & Epoch Tests ---------- */

test('computeTileBudgetLimits separates visible target vs hard ceiling and enforces strict per-tier caps', () => {
  let prevHard = 0;
  let prevTarget = 0;
  let prevGpu = 0;
  for (let tier = 0; tier <= 4; tier++) {
    const b = nationwideBudgetForTier(tier);
    const unified = computeTileBudgetLimits(tier, b.maxTerrainTiles, b.maxCityTiles);
    assert.ok(unified.targetMaxTiles > 0 && unified.targetMaxTiles < unified.hardMaxTiles,
      `T${tier}: targetMaxTiles (${unified.targetMaxTiles}) must sit strictly below hardMaxTiles (${unified.hardMaxTiles})`);
    assert.equal(unified.hardMaxTiles, b.maxTerrainTiles + b.maxCityTiles);
    assert.ok(unified.maxPreloadConcurrent > 0 && unified.maxPreloadConcurrent <= unified.maxConcurrentTotal);
    assert.ok(unified.hardMaxTiles > prevHard);
    assert.ok(unified.targetMaxTiles > prevTarget);
    assert.ok(unified.maxEstimatedGpuMB > prevGpu);
    prevHard = unified.hardMaxTiles;
    prevTarget = unified.targetMaxTiles;
    prevGpu = unified.maxEstimatedGpuMB;

    // Oversized requests clamp strictly to tier absolute ceiling
    const clamped = computeTileBudgetLimits(tier, 9999, 9999);
    assert.equal(clamped.hardMaxTiles, unified.hardMaxTiles, `T${tier} clamps oversized requests to strict hard cap`);
  }

  // Terrain-only and city-only budgets
  const t0Terrain = computeTileBudgetLimits(0, 48, 0);
  assert.equal(t0Terrain.hardMaxTiles, 48);
  assert.ok(t0Terrain.targetMaxTiles < 48);
  const t0City = computeTileBudgetLimits(0, 0, 12);
  assert.equal(t0City.hardMaxTiles, 12);
  assert.ok(t0City.targetMaxTiles < 12);

  // Kansai drain (0, 0) zeroes all ceilings and concurrency
  assert.deepEqual(computeTileBudgetLimits(3, 0, 0), {
    targetMaxTiles: 0,
    hardMaxTiles: 0,
    maxConcurrentTotal: 0,
    maxPreloadConcurrent: 0,
    maxEstimatedGpuMB: 0,
  });
});

test('createTileFailureTracker classifies empty/timeout/transient backoff schedules and resets cleanly on reconnect', () => {
  assert.equal(classifyTileError(404), 'empty');
  assert.equal(classifyTileError(204), 'empty');
  assert.equal(classifyTileError('GSI tile fetch 404: dem'), 'empty');
  assert.equal(classifyTileError(408), 'timeout');
  assert.equal(classifyTileError(504), 'timeout');
  assert.equal(classifyTileError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), 'timeout');
  assert.equal(classifyTileError(500), 'transient');
  assert.equal(classifyTileError(503), 'transient');
  assert.equal(classifyTileError(new TypeError('Failed to fetch')), 'transient');

  const tracker = createTileFailureTracker();
  const t0 = 10_000;

  // 1. Empty (404): long TTL skip, zero retry hammering
  const emptyUntil = tracker.record('14/100/200', 'empty', t0);
  assert.equal(emptyUntil, t0 + TILE_EMPTY_TTL_MS);
  assert.equal(tracker.canAttempt('14/100/200', t0 + 60_000), false);
  assert.equal(tracker.canAttempt('14/100/200', t0 + TILE_EMPTY_TTL_MS), true);

  // 2. Timeout: 4s -> 12s -> 30s -> 30s (capped)
  const expectedTimeouts = [...TILE_TIMEOUT_BACKOFF_MS, TILE_TIMEOUT_BACKOFF_MS[TILE_TIMEOUT_BACKOFF_MS.length - 1]];
  let now = t0;
  for (const delay of expectedTimeouts) {
    const until = tracker.record('14/101/200', 'timeout', now);
    assert.equal(until - now, delay, `timeout delay should be ${delay} ms`);
    assert.equal(tracker.canAttempt('14/101/200', now + delay - 1), false);
    assert.equal(tracker.canAttempt('14/101/200', now + delay), true);
    now += delay;
  }

  // 3. Transient: 2s -> 6s -> 18s -> 45s -> 45s (capped)
  const expectedTransient = [
    ...TILE_TRANSIENT_BACKOFF_MS,
    TILE_TRANSIENT_BACKOFF_MS[TILE_TRANSIENT_BACKOFF_MS.length - 1],
  ];
  now = t0;
  for (const delay of expectedTransient) {
    const until = tracker.record('14/102/200', 'transient', now);
    assert.equal(until - now, delay, `transient delay should be ${delay} ms`);
    assert.equal(tracker.canAttempt('14/102/200', now + delay - 1), false);
    now += delay;
  }

  // 4. resetOnReconnect clears timeout & transient backoffs immediately while preserving confirmed empty 404 skips!
  tracker.record('14/103/200', 'empty', now);
  tracker.record('14/104/200', 'timeout', now);
  tracker.record('14/105/200', 'transient', now);
  assert.equal(tracker.canAttempt('14/103/200', now + 1), false);
  assert.equal(tracker.canAttempt('14/104/200', now + 1), false);
  assert.equal(tracker.canAttempt('14/105/200', now + 1), false);

  tracker.resetOnReconnect();
  assert.equal(tracker.canAttempt('14/103/200', now + 1), false, 'confirmed empty 404 remains skipped after reconnect');
  assert.equal(tracker.canAttempt('14/104/200', now + 1), true, 'timeout backoff clears on reconnect');
  assert.equal(tracker.canAttempt('14/105/200', now + 1), true, 'transient backoff clears on reconnect');

  const stats = tracker.getStats();
  assert.equal(stats.empty, 2);
  assert.equal(stats.timeout, 5);
  assert.equal(stats.transient, 6);
});

test('createRegionRequestEpoch aborts superseded generation controllers and supports external AbortSignals', () => {
  const epoch = createRegionRequestEpoch();
  assert.equal(epoch.current, 1);
  assert.equal(epoch.abortedEpochs, 0);

  const job1 = epoch.createJobController();
  assert.equal(job1.epoch, 1);
  assert.equal(epoch.isCurrent(job1.epoch), true);
  assert.equal(job1.controller.signal.aborted, false);

  // External signal aborts a single job without bumping the whole epoch
  const extCtrl = new AbortController();
  const jobExt = epoch.createJobController(extCtrl.signal);
  extCtrl.abort('user-cancel');
  assert.equal(jobExt.controller.signal.aborted, true);
  assert.equal(job1.controller.signal.aborted, false);
  jobExt.cleanup();

  // Rapid jump bumps epoch -> immediately aborts previous generation signal & linked jobs
  const e2 = epoch.bump('jump-sapporo');
  assert.equal(e2, 2);
  assert.equal(epoch.abortedEpochs, 1);
  assert.equal(epoch.isCurrent(1), false);
  assert.equal(epoch.isCurrent(2), true);
  assert.equal(job1.controller.signal.aborted, true);
  job1.cleanup();
});

/* ---------- 2. Nationwide Ground: May Snowline, Early-Z, Concurrency, Abort, Drain & Sea-Level ---------- */

test('nationwide-ground fixes May (seasonSum === 0) snowline to 2600 m (never 0 m) and supports setAlpineSnowLine', () => {
  // Confirm auto May has all 4 weights === 0
  const mayWeights = seasonWeights('auto', 5);
  assert.deepEqual(mayWeights, { spring: 0, summer: 0, autumn: 0, snow: 0 });
  assert.equal(resolveAlpineSnowLineMeters(mayWeights), DEFAULT_MAY_ALPINE_SNOWLINE_M);
  assert.equal(resolveAlpineSnowLineMeters(mayWeights), 2600);
  assert.ok(resolveAlpineSnowLineMeters(mayWeights) > 2000, 'May alpine snowline must NEVER collapse to 0 m');

  // Explicit override takes precedence
  assert.equal(resolveAlpineSnowLineMeters(mayWeights, 2450), 2450);
  assert.equal(resolveAlpineSnowLineMeters({ snow: 1, spring: 0, autumn: 0, summer: 0 }), 1800);
  assert.equal(resolveAlpineSnowLineMeters({ snow: 0, spring: 0, autumn: 0, summer: 1 }), 3200);

  // Verify BOTH shader variants wire uAlpineSnowLine and the < 0.01 -> 2600.0 fallback cleanly
  for (const fsSrc of [NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER]) {
    assert.match(fsSrc, /uniform float uAlpineSnowLine;/);
    assert.match(fsSrc, /rawSeasonSum < 0\.01/);
    assert.match(fsSrc, /2600\.0/);
    assert.doesNotMatch(fsSrc, /max\(uSnow \+ uSpring \+ uAutumn \+ uSummer,\s*0\.001\)/);
  }

  // Verify live controller uniform updates via setAlpineSnowLine
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;
  const workers = [];
  class SnowFakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      workers.push(this);
    }
    postMessage(req) {
      if (req.type === 'tile') this.requests.push(req);
    }
    deliver(req) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(2600);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean: false,
          hasLand: true,
          hasWater: false,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128: new Uint8Array(128 * 128).fill(WATER_MASK_LAND),
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }
  globalThis.Worker = /** @type {any} */ (SnowFakeWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class {});
  try {
    const ground = createNationwideGround(createEnv());
    const fuji = toLocal(35.3606, 138.7274);
    const budget = { ...nationwideBudgetForTier(0), maxUploadsPerFrame: 8 };
    ground.update(fuji.x, 2000, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);
    workers[0].deliver(workers[0].requests[0]);
    ground.update(fuji.x, 2000, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);
    const mesh = /** @type {any} */ (ground.group.children[0]);
    assert.ok(mesh);
    assert.equal(mesh.material.uniforms.uAlpineSnowLine.value, -1.0);
    ground.setAlpineSnowLine(2450);
    assert.equal(mesh.material.uniforms.uAlpineSnowLine.value, 2450);
    ground.setAlpineSnowLine(null);
    assert.equal(mesh.material.uniforms.uAlpineSnowLine.value, -1.0);
    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('nationwide-ground Early-Z zero-discard shader variant switches cleanly on childMask, Kansai mask, and reflectPass', () => {
  // 1. Static shader guarantees: Early-Z has ZERO discard tokens; Masked preserves all 3 discard sites
  assert.doesNotMatch(
    NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
    /\bdiscard\b/,
    'Early-Z opaque terrain fragment shader must contain STRICTLY ZERO discard tokens',
  );
  assert.doesNotMatch(
    NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
    /uBoundaryTex/,
    'Early-Z shader omits unused Kansai boundary texture fetch',
  );
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /if \(uChildMask > 0\.5\)/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /if \(uKansaiMaskActive > 0\.5\)/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /if \(uReflectPass > 0\.5 && waterAlpha > 0\.5\) discard;/);

  // 2. Runtime material assignment & switching
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;
  const workers = [];
  class EarlyZFakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      workers.push(this);
    }
    postMessage(req) {
      if (req.type === 'tile') this.requests.push(req);
    }
    deliver(req, elev = 200) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean: false,
          hasLand: true,
          hasWater: false,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128: new Uint8Array(128 * 128).fill(WATER_MASK_LAND),
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }
  globalThis.Worker = /** @type {any} */ (EarlyZFakeWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class {});

  try {
    const kansaiBox = /** @type {[number, number, number, number]} */ ([-137600, -86200, 63600, 127000]);
    const env = createEnv();
    const ground = createNationwideGround(env, { kansaiBox });
    const tokyo = toLocal(35.6812, 139.7671);
    const budget = { ...nationwideBudgetForTier(4), maxConcurrentIdle: 64, maxUploadsPerFrame: 64 };
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);

    const allReqs = workers.flatMap((w) => w.requests.map((req) => ({ w, req })));
    const z12Coord = latLonToTile(35.6812, 139.7671, 12);
    const z12Req = allReqs.find(({ req }) => req.z === 12 && req.tx === z12Coord.x && req.ty === z12Coord.y);
    const z14ChildReq = allReqs.find(
      ({ req }) => req.z === 14 && (req.tx >> 2) === z12Coord.x && (req.ty >> 2) === z12Coord.y,
    );
    assert.ok(z12Req && z14ChildReq);

    // Deliver z12 alone (leaf, outside Kansai, !reflectPass) -> Early-Z zero-discard!
    z12Req.w.deliver(z12Req.req, 35);
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);
    const z12Mesh = /** @type {any} */ (
      ground.group.children.find((m) => m.name === `nationwide-tile-12/${z12Coord.x}/${z12Coord.y}`)
    );
    assert.ok(z12Mesh);
    assert.equal(z12Mesh.material.customProgramCacheKey(), 'nationwide-ground-earlyz-v3');
    assert.doesNotMatch(z12Mesh.material.fragmentShader, /\bdiscard\b/);
    let stats = ground.getStats();
    assert.equal(stats.earlyZTiles, 1);
    assert.equal(stats.maskedTiles, 0);

    // Deliver 1 z14 child -> z12 becomes partial parent (masked), z14 child is Early-Z!
    z14ChildReq.w.deliver(z14ChildReq.req, 35);
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);
    const z14Mesh = /** @type {any} */ (
      ground.group.children.find((m) => m.name === `nationwide-tile-14/${z14ChildReq.req.tx}/${z14ChildReq.req.ty}`)
    );
    assert.ok(z14Mesh);
    assert.equal(z12Mesh.material.customProgramCacheKey(), 'nationwide-ground-masked-v3');
    assert.equal(z14Mesh.material.customProgramCacheKey(), 'nationwide-ground-earlyz-v3');
    stats = ground.getStats();
    assert.equal(stats.earlyZTiles, 1);
    assert.equal(stats.maskedTiles, 1);
    assert.equal(stats.visibleTiles, 2);

    // Planar reflection pass switches ALL visible tiles to masked variant, even when scene.ts writes
    // the shared `env.uReflectPass.value` BEFORE calling `setReflectPass(true)`!
    env.uReflectPass.value = 1;
    ground.setReflectPass(true);
    assert.equal(z14Mesh.material.customProgramCacheKey(), 'nationwide-ground-masked-v3');
    assert.equal(ground.getStats().earlyZTiles, 0);
    assert.equal(ground.getStats().maskedTiles, 2);

    env.uReflectPass.value = 0;
    ground.setReflectPass(false);
    assert.equal(z14Mesh.material.customProgramCacheKey(), 'nationwide-ground-earlyz-v3');
    assert.equal(ground.getStats().earlyZTiles, 1);
    assert.equal(ground.getStats().maskedTiles, 1);

    // Expanding Kansai boundary mask to overlap Tokyo z14 switches it to masked; disabling mask restores Early-Z
    ground.setKansaiMask(true, null, [tokyo.x - 10_000, tokyo.z - 10_000, tokyo.x + 10_000, tokyo.z + 10_000]);
    // Also test with boundaryTex-enabled overlap via dummy DataTexture
    const fakeTex = /** @type {any} */ ({ isTexture: true });
    ground.setKansaiMask(true, fakeTex, [tokyo.x - 10_000, tokyo.z - 10_000, tokyo.x + 10_000, tokyo.z + 10_000]);
    assert.equal(z14Mesh.material.customProgramCacheKey(), 'nationwide-ground-masked-v3');
    ground.setKansaiMask(false);
    assert.equal(z14Mesh.material.customProgramCacheKey(), 'nationwide-ground-earlyz-v3');

    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('nationwide-ground enforces preloadArea concurrency cap, aborts superseded jumps, closes late ImageBitmaps, drains cleanly on 5-lap Kansai round-trips, and distinguishes sea-level 0 vs unloaded null', async () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;

  const workers = [];
  const createdBitmaps = [];
  const makeBitmap = (w = 256, h = 256) => {
    const bm = { width: w, height: h, closed: false, close() { this.closed = true; } };
    createdBitmaps.push(bm);
    return bm;
  };

  class ManagedGroundWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      this.canceled = [];
      this.trims = 0;
      this.active = 0;
      this.peakActive = 0;
      workers.push(this);
    }
    postMessage(req) {
      if (req.type === 'cancel') {
        this.canceled.push(req.id);
        this.active = Math.max(0, this.active - 1);
        return;
      }
      if (req.type === 'trim') {
        this.trims++;
        return;
      }
      if (req.type === 'tile') {
        this.requests.push(req);
        this.active++;
        if (this.active > this.peakActive) this.peakActive = this.active;
      }
    }
    deliver(req, { elev = 50, isOcean = false, withBitmap = true, error = null } = {}) {
      this.active = Math.max(0, this.active - 1);
      if (error) {
        this.onmessage?.({ data: { id: req.id, error } });
        return;
      }
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(isOcean ? 0 : elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, isOcean ? 2 : req.gridSegments, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128).fill(isOcean ? WATER_MASK_SEA : WATER_MASK_LAND);
      const bm = withBitmap && !isOcean ? makeBitmap(req.maxTexturePx, req.maxTexturePx) : null;
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean,
          hasLand: !isOcean,
          hasWater: isOcean,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128,
          photoBitmap: bm,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (ManagedGroundWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class {});

  try {
    const ground = createNationwideGround(createEnv());
    const t0Budget = nationwideBudgetForTier(0); // maxTerrainTiles=48, maxConcurrentIdle=3, maxPreloadConcurrent=2
    const drainBudget = { ...t0Budget, maxTerrainTiles: 0, maxConcurrentIdle: 0, maxConcurrentFlight: 0, maxUploadsPerFrame: 0 };

    const tokyo = toLocal(35.6812, 139.7671);
    const sapporo = toLocal(43.0618, 141.3545);
    const naha = toLocal(26.2124, 127.6792);
    const fukuoka = toLocal(33.5902, 130.4017);

    // 0. Unloaded location: hasLoadedGroundAt === false, groundAt === null
    assert.equal(ground.hasLoadedGroundAt(tokyo.x, tokyo.z), false);
    assert.equal(ground.groundAt(tokyo.x, tokyo.z), null);

    // 1. preloadArea on Tier 0 caps simultaneous in-flight requests <= 2 (NEVER 24 unbounded!)
    const pTokyo = ground.preloadArea(tokyo.x, tokyo.z, 14000, 3000, t0Budget, 0, -1);
    assert.equal(workers.length, 1);
    const w0 = workers[0];
    assert.ok(w0.requests.length <= 2, `Tier 0 preload must dispatch <= 2 concurrently, got ${w0.requests.length}`);
    const staleTokyoReqs = w0.requests.slice();

    // 2. Rapid jump Tokyo -> Sapporo supersedes Tokyo preload immediately!
    const pSapporo = ground.preloadArea(sapporo.x, sapporo.z, 14000, 3000, t0Budget, 0, -1);
    await pTokyo; // Superseded Tokyo preload resolves immediately!
    assert.ok(w0.canceled.length >= staleTokyoReqs.length, 'Superseded Tokyo preload requests must be cancelled');
    assert.ok(ground.getStats().abortedRequests >= staleTokyoReqs.length);

    // Deliver late stale Tokyo result WITH an ImageBitmap -> MUST close bitmap, discard, and NOT mount!
    const lateBitmapCountBefore = createdBitmaps.length;
    w0.deliver(staleTokyoReqs[0], { elev: 99, withBitmap: true });
    assert.equal(createdBitmaps.length, lateBitmapCountBefore + 1);
    assert.equal(createdBitmaps[createdBitmaps.length - 1].closed, true, 'late superseded ImageBitmap MUST be closed');
    assert.ok(ground.getStats().discardedLateResults >= 1);
    assert.equal(ground.hasLoadedGroundAt(tokyo.x, tokyo.z), false, 'stale Tokyo tile must NEVER mount after jump');

    // 3. External AbortSignal cancels Sapporo preload cleanly
    const abortCtrl = new AbortController();
    const pNaha = ground.preloadArea(naha.x, naha.z, 14000, 3000, t0Budget, 0, -1, abortCtrl.signal);
    await pSapporo;
    abortCtrl.abort('cancelled-by-caller');
    await pNaha;
    assert.equal(ground.getStats().preloadRequests, 0);

    // 4. Sea-level ocean tile (0 m) vs unloaded (null)
    const pOcean = ground.preloadArea(naha.x, naha.z, 14000, 3000, t0Budget, 0, -1);
    const delivered = new Set();
    for (let guard = 0; guard < 24; guard++) {
      const batch = w0.requests.filter((r) => !delivered.has(r.id) && !w0.canceled.includes(r.id));
      if (batch.length === 0) break;
      for (const req of batch) {
        delivered.add(req.id);
        w0.deliver(req, { isOcean: true });
      }
    }
    await pOcean;
    assert.equal(ground.hasLoadedGroundAt(naha.x, naha.z), true, 'loaded ocean tile reports hasLoadedGroundAt === true');
    assert.strictEqual(ground.groundAt(naha.x, naha.z), 0, 'loaded ocean tile reports exact 0 m (not null)');
    assert.equal(ground.hasLoadedGroundAt(fukuoka.x, fukuoka.z), false);
    assert.strictEqual(ground.groundAt(fukuoka.x, fukuoka.z), null);

    // 5. Failure classification + onNetworkOnline() recovery
    const prevErrCount = ground.getStats().failureCounts.transient;
    ground.update(fukuoka.x, 400, fukuoka.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t0Budget, false);
    const fukReq = w0.requests[w0.requests.length - 1];
    assert.ok(fukReq);
    w0.deliver(fukReq, { error: 'GSI tile fetch 503: transient' });
    assert.equal(ground.getStats().failureCounts.transient, prevErrCount + 1);
    const countBeforeRetryBlocked = w0.requests.length;
    // Immediate retry for that failed key is suppressed by backoff
    ground.update(fukuoka.x, 400, fukuoka.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, { ...t0Budget, maxConcurrentIdle: 1 }, false);
    const retriedWhileBlocked = w0.requests
      .slice(countBeforeRetryBlocked)
      .some((r) => r.z === fukReq.z && r.tx === fukReq.tx && r.ty === fukReq.ty);
    assert.equal(retriedWhileBlocked, false, 'backed-off tile must not hammer immediately');

    // Reconnect clears transient backoff cleanly
    ground.onNetworkOnline();
    ground.update(fukuoka.x, 400, fukuoka.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, { ...t0Budget, maxConcurrentIdle: 3 }, false);
    const retriedAfterOnline = w0.requests
      .slice(countBeforeRetryBlocked)
      .some((r) => r.z === fukReq.z && r.tx === fukReq.tx && r.ty === fukReq.ty);
    assert.equal(retriedAfterOnline, true, 'onNetworkOnline() resumes failed tile cleanly');

    // 6. 5-lap Tokyo/Sapporo/Naha/Fukuoka <-> Kansai round-trips: 0 leaked tiles, 0 unclosed bitmaps, trims worker caches
    const destinations = [tokyo, sapporo, naha, fukuoka, tokyo];
    const lapResidentCounts = [];
    for (let lap = 0; lap < destinations.length; lap++) {
      const pt = destinations[lap];
      ground.update(pt.x, 400, pt.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t0Budget, false);
      const pendingBatch = w0.requests.filter((r) => !delivered.has(r.id) && !w0.canceled.includes(r.id));
      for (const req of pendingBatch) {
        delivered.add(req.id);
        w0.deliver(req, { elev: 40 + lap * 10, withBitmap: true });
      }
      ground.update(pt.x, 400, pt.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, { ...t0Budget, maxUploadsPerFrame: 8 }, false);
      const visitStats = ground.getStats();
      assert.ok(visitStats.residentTiles <= visitStats.hardMaxTiles);
      assert.ok(visitStats.estimatedGeometryBytes > 0);
      assert.ok(visitStats.estimatedTextureBytes > 0);
      lapResidentCounts.push(visitStats.residentTiles);

      // Return to Kansai: drains ALL tiles, pending requests, uploads, and trims worker caches
      ground.update(0, 300, 0, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, drainBudget, false);
      const drainedStats = ground.getStats();
      assert.equal(drainedStats.residentTiles, 0, `Lap ${lap + 1}: Kansai drain must leave 0 resident tiles`);
      assert.equal(drainedStats.pendingRequests, 0, `Lap ${lap + 1}: Kansai drain must leave 0 pending requests`);
      assert.equal(drainedStats.preloadRequests, 0);
      assert.equal(drainedStats.queuedUploads, 0);
      assert.equal(drainedStats.estimatedGeometryBytes, 0);
      assert.equal(drainedStats.estimatedTextureBytes, 0);
    }

    assert.ok(w0.trims >= 5, `Worker cache trimmed on every Kansai return (${w0.trims} >= 5)`);
    assert.ok(
      lapResidentCounts[4] <= lapResidentCounts[0] * 1.1 + 1,
      `5-lap resident growth < 10%: lap1=${lapResidentCounts[0]}, lap5=${lapResidentCounts[4]}`,
    );
    assert.ok(
      createdBitmaps.every((bm) => bm.closed),
      'Every ImageBitmap allocated across all 5 laps & aborts must be closed cleanly',
    );
    assert.ok(w0.peakActive <= t0Budget.maxConcurrentIdle, `Peak concurrent active requests (${w0.peakActive}) <= ${t0Budget.maxConcurrentIdle}`);

    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('nationwide-ground eviction priority evicts stale preloads and behind-camera z14 before coarse parents and underfoot ground', async () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;
  const workers = [];

  class EvictOrderWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      workers.push(this);
    }
    postMessage(req) {
      if (req.type === 'tile') this.requests.push(req);
    }
    deliver(req, elev = 40) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean: false,
          hasLand: true,
          hasWater: false,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128: new Uint8Array(128 * 128).fill(WATER_MASK_LAND),
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (EvictOrderWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class {});

  try {
    const ground = createNationwideGround(createEnv());
    const tokyo = toLocal(35.6812, 139.7671);
    const wideBudget = { ...nationwideBudgetForTier(4), maxConcurrentIdle: 128, maxUploadsPerFrame: 128 };

    // 1. Preload Tokyo, then update at Tokyo facing north (fwdZ = -1) with enough tiles resident
    const p = ground.preloadArea(tokyo.x, tokyo.z, 12000, 2000, nationwideBudgetForTier(4), 0, -1);
    const delivered = new Set();
    for (let g = 0; g < 16; g++) {
      const batch = workers.flatMap((w) => w.requests.filter((r) => !delivered.has(r.id)).map((req) => ({ w, req })));
      if (batch.length === 0) break;
      for (const { w, req } of batch) {
        delivered.add(req.id);
        w.deliver(req, 45);
      }
    }
    await p;

    // Fetch full Tokyo hierarchy including z8/z10 parents and behind-camera south z14 tiles
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, wideBudget, false);
    for (const { w, req } of workers.flatMap((w) => w.requests.filter((r) => !delivered.has(r.id)).map((req) => ({ w, req })))) {
      delivered.add(req.id);
      w.deliver(req, 45);
    }
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, wideBudget, false);

    const beforeTight = ground.getStats().residentTiles;
    assert.ok(beforeTight > 12, `expected > 12 resident tiles before tight cap, got ${beforeTight}`);

    // 2. Clamp hard cap tightly to 6 tiles while facing north (fwdZ = -1):
    //    underfoot tile AND coarse parent skeleton MUST survive while behind-camera z14 tiles evict first!
    const tightBudget = { ...nationwideBudgetForTier(0), maxTerrainTiles: 6, maxConcurrentIdle: 0, maxUploadsPerFrame: 0 };
    ground.update(tokyo.x, 400, tokyo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, tightBudget, false);
    const afterStats = ground.getStats();
    assert.ok(afterStats.residentTiles <= 6, `residentTiles (${afterStats.residentTiles}) <= 6`);
    assert.ok(afterStats.evictedTiles > 0);
    assert.equal(ground.hasLoadedGroundAt(tokyo.x, tokyo.z), true, 'underfoot ground MUST survive tight eviction');

    const survivingNames = ground.group.children.map((c) => c.name);
    const hasCoarseParent = survivingNames.some((n) => n.startsWith('nationwide-tile-8/') || n.startsWith('nationwide-tile-10/'));
    assert.equal(hasCoarseParent, true, `coarse z8/z10 parent must survive eviction (got ${survivingNames.join(', ')})`);

    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

/* ---------- 3. Nationwide City: Concurrency Cap, Abort/Discard, Collider Cleanup & Low-Tier Simplification ---------- */

test('simplifyLowTierDistantCityTile culls tiny <6m sheds on distant low-tier tiles while preserving near landing roofs and tall buildings', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const { x: tx, y: ty } = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);

  // Synthetic tile containing:
  // - 2 tiny sheds (ftCode 3111, ~5m x 5m = 25 m², height 3.5..4.8 m)
  // - 1 normal house (ftCode 3101, ~11m x 10m = 110 m², height 6.5..9.6 m)
  // - 1 mid-rise (ftCode 3102, height 25..48 m)
  // - 1 high-rise tower (ftCode 3103, height 130..210 m)
  const pbfBytes = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        { type: 3, properties: { ftCode: 3111 }, geometry: [[[400, 400], [445, 400], [445, 445], [400, 445]]] },
        { type: 3, properties: { ftCode: 3111 }, geometry: [[[700, 400], [748, 400], [748, 448], [700, 448]]] },
        { type: 3, properties: { ftCode: 3101 }, geometry: [[[1100, 1100], [1220, 1100], [1220, 1210], [1100, 1210]]] },
        { type: 3, properties: { ftCode: 3102 }, geometry: [[[1800, 1800], [2120, 1800], [2120, 2100], [1800, 2100]]] },
        { type: 3, properties: { ftCode: 3103 }, geometry: [[[2600, 2400], [3120, 2400], [3120, 2900], [2600, 2900]]] },
      ],
    },
  ]);

  const compiled = compileMvtVoxelTile(pbfBytes, tx, ty, 16, makeFlatElevGrid(8, 25), cbds);
  assert.equal(compiled.buildingCount, 5);

  // 1. Near / underfoot tile at Tier 0: NEVER culled (preserves every landing surface!)
  const nearRes = simplifyLowTierDistantCityTile(compiled, 0, 0.5);
  assert.equal(nearRes.simplified, false);
  assert.equal(nearRes.culledCount, 0);
  assert.equal(nearRes.tile.buildingCount, 5);

  // 2. High tier (Tier 2) even on distant tile: NEVER culled
  const highTierRes = simplifyLowTierDistantCityTile(compiled, 2, 2.5);
  assert.equal(highTierRes.simplified, false);
  assert.equal(highTierRes.culledCount, 0);
  assert.equal(highTierRes.tile.buildingCount, 5);

  // 3. Distant outer tile at Tier 0 & Tier 1: skips both tiny <6m sheds, keeps house + mid-rise + high-rise!
  for (const tier of [0, 1]) {
    const outerRes = simplifyLowTierDistantCityTile(compiled, tier, LOW_TIER_NEAR_PROTECTED_RADIUS_TILES + 0.8);
    assert.equal(outerRes.simplified, true, `T${tier} outer tile must simplify`);
    assert.equal(outerRes.culledCount, 2, `T${tier} outer tile must cull the 2 tiny <6m sheds`);
    assert.equal(outerRes.tile.buildingCount, 3, 'Normal house, mid-rise, and high-rise must ALL survive');
    assert.equal(outerRes.tile.colliders.length, 3 * 6);
    assert.ok(
      outerRes.tile.buildings.triangleCount < compiled.buildings.triangleCount,
      `Triangle count must shrink (${outerRes.tile.buildings.triangleCount} < ${compiled.buildings.triangleCount})`,
    );
    assert.ok(
      outerRes.tile.buildings.vertexCount < compiled.buildings.vertexCount,
      `Vertex count must shrink (${outerRes.tile.buildings.vertexCount} < ${compiled.buildings.vertexCount})`,
    );
    // Verify tallest tower roof elevation (> 120 m) is untouched
    let maxColliderTopY = 0;
    for (let i = 0; i < 3; i++) {
      maxColliderTopY = Math.max(maxColliderTopY, outerRes.tile.colliders[i * 6 + 5]);
    }
    assert.ok(maxColliderTopY > 120, `High-rise tower collider roof must remain intact (got ${maxColliderTopY})`);
  }
});

test('createNationwideCity caps preloadArea concurrency, discards late results, unregisters ALL colliders on drainForKansai/maxCityTiles=0, and simplifies outer low-tier tiles', async () => {
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const { cbds } = JSON.parse(skylineRaw);
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const lpSapporo = toLocal(43.0686, 141.3508);
  const shinjukuTile = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);

  const mixedPbf = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        { type: 3, properties: { ftCode: 3111 }, geometry: [[[420, 420], [465, 420], [465, 465], [420, 465]]] },
        { type: 3, properties: { ftCode: 3102 }, geometry: [[[1800, 1800], [2200, 1800], [2200, 2200], [1800, 2200]]] },
      ],
    },
    {
      name: 'road',
      extent: 4096,
      features: [{ type: 2, properties: { ftCode: 2701, rnkWidth: 3 }, geometry: [[[300, 2000], [3700, 2000]]] }],
    },
  ]);

  const origFetch = globalThis.fetch;
  const origWorker = globalThis.Worker;

  // Test 1: Concurrency cap on preloadArea (NEVER 9 unbounded simultaneous MVT fetches!)
  let activeFetches = 0;
  let peakFetches = 0;
  let transientAttempts = 0;
  let failTileKey = '';

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    activeFetches++;
    if (activeFetches > peakFetches) peakFetches = activeFetches;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 6);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
      });
      if (failTileKey && s.endsWith(`/${failTileKey}.pbf`)) {
        transientAttempts++;
        return new Response(null, { status: 503 });
      }
      return new Response(mixedPbf, { status: 200 });
    } finally {
      activeFetches--;
    }
  };

  // Run without Worker so fetch concurrency is directly observable on main thread
  globalThis.Worker = /** @type {any} */ (undefined);

  const collider = createBuildingColliderWorld();
  const city = createNationwideCity(createEnv(), { collider });
  try {
    const t0Budget = { tier: 0, maxCityTiles: 12, maxConcurrentIdle: 3, maxUploadsPerFrame: 1 };
    await city.preloadArea(lpShinjuku.x, lpShinjuku.z, 3000, () => 35, t0Budget);

    // Tier 0 maxPreloadConcurrent === 2 (NEVER 9 simultaneous MVT fetches!)
    assert.ok(peakFetches <= 2, `Tier 0 city preloadArea must cap concurrency <= 2, observed peak=${peakFetches}`);
    const afterPreload = city.getStats();
    assert.equal(afterPreload.residentCityTiles, 9);
    assert.equal(afterPreload.residentTiles, 9);
    assert.equal(afterPreload.visibleTiles, 9);
    assert.ok(afterPreload.residentTiles <= afterPreload.hardMaxTiles);
    assert.ok(afterPreload.estimatedGeometryBytes > 0);
    assert.equal(afterPreload.activeColliderSources, collider.sourceCount);
    assert.ok(afterPreload.activeColliderSources >= 10, 'skyline + 9 tile collider sources registered');
    assert.ok(city.getLoadedRoadPaths().length === 9);

    // drainForKansai() MUST unregister EVERY collider source, dispose all tiles + skyline, and drop road paths!
    city.drainForKansai();
    const drained = city.getStats();
    assert.equal(drained.residentCityTiles, 0);
    assert.equal(drained.residentTiles, 0);
    assert.equal(drained.skylineTowers, 0);
    assert.equal(drained.activeColliderSources, 0);
    assert.equal(collider.sourceCount, 0, 'ZERO leaked collider sources after drainForKansai()');
    assert.equal(city.getLoadedRoadPaths().length, 0);
    assert.equal(drained.estimatedGeometryBytes, 0);

    // Transient 503 failure classification + onNetworkOnline() recovery
    failTileKey = `16/${shinjukuTile.x}/${shinjukuTile.y}`;
    const originTokyo = { ox: lpShinjuku.x, oz: lpShinjuku.z, sx: 1, sy: 1 };
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, t0Budget, () => 35, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(city.getStats().failureCounts.transient >= 1);
    const attemptsBefore = transientAttempts;
    // Immediate next update must NOT hammer the backed-off 503 tile
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, t0Budget, () => 35, false);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(transientAttempts, attemptsBefore, 'transient 503 tile stays backed off');

    // Network recovers -> onNetworkOnline() clears transient backoff and loads tile cleanly!
    failTileKey = '';
    city.onNetworkOnline();
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, { ...t0Budget, maxUploadsPerFrame: 2 }, () => 35, false);
    await new Promise((r) => setTimeout(r, 40));
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, { ...t0Budget, maxUploadsPerFrame: 2 }, () => 35, false);
    assert.ok(city.getStats().residentCityTiles >= 1);

    // maxCityTiles <= 0 via update() also drains cleanly with ZERO leaked colliders!
    city.update(0, 120, 0, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, { tier: 0, maxCityTiles: 0 }, () => 45, false);
    assert.equal(city.getStats().residentCityTiles, 0);
    assert.equal(city.getStats().activeColliderSources, 0);
    assert.equal(collider.sourceCount, 0, 'ZERO leaked collider sources after maxCityTiles <= 0 drain');
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  }

  // Test 2: Worker path — late result discard on rapid jump + outer low-tier simplification!
  const workerJobs = [];
  const canceledIds = [];
  const trimMsgs = [];
  let workerInst = null;

  globalThis.fetch = async (url) => {
    if (String(url).includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 404 });
  };

  globalThis.Worker = class ControlledCityWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      workerInst = this;
    }
    postMessage(msg) {
      if (msg.type === 'cancel') canceledIds.push(msg.id);
      else if (msg.type === 'trim') trimMsgs.push(msg);
      else if (msg.type === 'compile') workerJobs.push(msg);
    }
    deliver(msg) {
      const compiled = compileMvtVoxelTile(
        mixedPbf,
        msg.x,
        msg.y,
        msg.zoom,
        { n: msg.gridN, samples: msg.elevations },
        cbds,
      );
      this.onmessage?.({
        data: { type: 'result', id: msg.id, x: msg.x, y: msg.y, zoom: msg.zoom, empty: false, tile: compiled },
      });
    }
    terminate() {}
  };

  const collider2 = createBuildingColliderWorld();
  const city2 = createNationwideCity(createEnv(), { collider: collider2 });
  try {
    const t1Budget = { tier: 1, maxCityTiles: 24, maxConcurrentIdle: 4, maxUploadsPerFrame: 1 };
    const originTokyo = { ox: lpShinjuku.x, oz: lpShinjuku.z, sx: 1, sy: 1 };

    // Start Tokyo streaming, then jump immediately to Sapporo before Tokyo worker finishes
    city2.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, t1Budget, () => 35, false);
    assert.ok(workerJobs.length > 0);
    const staleTokyoJob = workerJobs[0];

    const originSapporo = { ox: lpSapporo.x, oz: lpSapporo.z, sx: 1, sy: 1 };
    city2.update(lpSapporo.x, 150, lpSapporo.z, 0, -1, originSapporo, t1Budget, () => 20, false);
    assert.ok(canceledIds.includes(staleTokyoJob.id), 'Jump to Sapporo cancels stale Tokyo worker job');
    assert.ok(city2.getStats().abortedRequests >= 1);

    // Late worker reply for already-cancelled Tokyo job MUST be discarded cleanly!
    const discardedBefore = city2.getStats().discardedLateResults;
    workerInst.deliver(staleTokyoJob);
    assert.equal(city2.getStats().discardedLateResults, discardedBefore + 1);
    assert.equal(city2.group.getObjectByName(`nationwide-tile-16/${staleTokyoJob.x}/${staleTokyoJob.y}`), undefined);

    // Deliver all Sapporo tiles (including outer ring > 1.45 tiles away!) at Tier 1 to verify Bonus #2 simplification
    const deliveredIds = new Set(canceledIds);
    for (let f = 0; f < 30; f++) {
      city2.update(lpSapporo.x, 150, lpSapporo.z, 0, -1, originSapporo, t1Budget, () => 20, false);
      const batch = workerJobs.filter((j) => !deliveredIds.has(j.id));
      for (const j of batch) {
        deliveredIds.add(j.id);
        workerInst.deliver(j);
      }
    }
    const sapStats = city2.getStats();
    assert.ok(sapStats.residentCityTiles > 9 && sapStats.residentCityTiles <= sapStats.hardMaxTiles);
    assert.ok(
      sapStats.culledSmallBuildings > 0,
      `Tier 1 outer tiles must cull tiny <6m sheds (got culledSmallBuildings=${sapStats.culledSmallBuildings})`,
    );

    // Underfoot Sapporo tile MUST still preserve its mid-rise roof collider!
    const sapCenter = worldToTileXY(lpSapporo.x, lpSapporo.z, 16);
    const sapInfo = tileBoundsInfo(sapCenter.x, sapCenter.y, 16);
    const roofY = collider2.roofHeightAt(sapInfo.centerWx, sapInfo.centerWz, 30);
    assert.ok(roofY !== null && roofY > 28, `Underfoot landing roof preserved (got ${roofY})`);

    // Final drainForKansai trims worker caches and leaves 0 colliders
    city2.drainForKansai();
    assert.equal(collider2.sourceCount, 0);
    assert.equal(city2.getStats().activeColliderSources, 0);
    assert.ok(trimMsgs.length >= 1, 'drainForKansai posts trim to worker');
  } finally {
    city2.dispose();
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  }
});

test('interleaved departure-camera update() and Kyoto zero-budget drain never abort an active preloadArea(dest)', async () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;
  const workers = [];

  class InterleavedWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      this.canceled = [];
      workers.push(this);
    }
    postMessage(req) {
      if (req.type === 'cancel') {
        this.canceled.push(req.id);
        return;
      }
      if (req.type === 'tile') this.requests.push(req);
    }
    deliver(req, elev = 3776) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean: false,
          hasLand: true,
          hasWater: false,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128: new Uint8Array(128 * 128).fill(WATER_MASK_LAND),
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (InterleavedWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class {});

  try {
    const ground = createNationwideGround(createEnv());
    const t2Budget = nationwideBudgetForTier(2);
    const kyotoDrainBudget = { ...t2Budget, maxTerrainTiles: 0, maxConcurrentIdle: 0, maxConcurrentFlight: 0, maxUploadsPerFrame: 0 };
    const kyoto = { x: 0, z: 0 };
    const tokyo = toLocal(35.6812, 139.7671);
    const fuji = toLocal(35.3606, 138.7274);

    // Scenario A: Kyoto -> Mt. Fuji preload interleaved with zero-budget Kyoto update() frames
    const pFuji = ground.preloadArea(fuji.x, fuji.z, 12000, 3000, t2Budget, 0, -1);
    const w0 = workers[0];
    assert.ok(w0.requests.length >= 1, 'Fuji preload dispatched requests');
    const firstReq = w0.requests[0];
    w0.deliver(firstReq, 3776);
    // Departure camera at Kyoto runs a zero-budget drain frame while Fuji preload is still in flight
    ground.update(kyoto.x, 300, kyoto.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, kyotoDrainBudget, false);
    assert.equal(w0.canceled.length, 0, 'Kyoto drain frame during active preload must NOT cancel preload');
    assert.ok(ground.getStats().residentTiles >= 1, 'Preloaded Fuji tile must survive Kyoto frame');

    // Deliver remaining Fuji preload requests while departure camera at Tokyo (>90 km away!) ticks update()
    const delivered = new Set([firstReq.id]);
    for (let guard = 0; guard < 32; guard++) {
      ground.update(tokyo.x, 300, tokyo.z, 0, -1, { ox: tokyo.x, oz: tokyo.z, sx: 1, sy: 1 }, t2Budget, false);
      const batch = w0.requests.filter((r) => !delivered.has(r.id) && !w0.canceled.includes(r.id));
      if (batch.length === 0) break;
      for (const req of batch) {
        delivered.add(req.id);
        w0.deliver(req, 3776);
      }
    }
    await pFuji;
    assert.equal(ground.getStats().abortedRequests, 0, 'Departure update() (>30 km away) must NOT abort active preload');
    assert.equal(ground.hasLoadedGroundAt(fuji.x, fuji.z), true, 'Preloaded Mt. Fuji DEM must remain resident on arrival');
    assert.ok((ground.groundAt(fuji.x, fuji.z) ?? 0) > 3000, 'Mt. Fuji preloaded elevation preserved');
    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});
