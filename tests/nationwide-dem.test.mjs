import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  NATIONWIDE_BUDGETS,
  effectiveHorizonFar,
  nationwideBudgetForTier,
} from '../src/scripts/hero/adaptive-quality.ts';
import { M_PER_DEG_LAT, ORIGIN, toLocal } from '../src/scripts/hero/geo.ts';
import {
  WATER_MASK_LAKE,
  WATER_MASK_LAND,
  WATER_MASK_SEA,
  approxSxForLat,
  buildDemTileMeshData,
  decodeAndClassifyDemTile,
  decodeGsiDemRgb,
  isTileInJapan,
  latLonToTile,
  latToTileY,
  sampleTileHeight,
  selectQuadtreeTiles,
  tileToLatLonBounds,
  tileToLocalBounds,
  tileYToLat,
} from '../src/scripts/hero/nationwide-dem-math.ts';
import { ENV_GLSL, computeSnowLatitudeParams, createEnv } from '../src/scripts/hero/env.ts';
import { buildSnow } from '../src/scripts/hero/season-effects.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import { AIRPORTS_CATALOG, isKansaiAirport } from '../src/scripts/hero/airports-data.ts';
import {
  createNationwideGround,
  isInNationwideAirportExclusion,
} from '../src/scripts/hero/nationwide-ground.ts';

/** Encode an elevation in metres (or NaN for NODATA) into GSI DEM PNG RGB bytes. */
function encodeGsiDemRgb(meters) {
  if (Number.isNaN(meters)) return [128, 0, 0];
  let v = Math.round(meters * 100);
  if (v < 0) v += 16777216;
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function setPixel(rgba, size, x, y, meters) {
  const [r, g, b] = encodeGsiDemRgb(meters);
  const off = (y * size + x) * 4;
  rgba[off] = r;
  rgba[off + 1] = g;
  rgba[off + 2] = b;
  rgba[off + 3] = 255;
}

test('decodeGsiDemRgb decodes positive, negative, zero, and NODATA sentinel accurately', () => {
  // Zero metres
  assert.equal(decodeGsiDemRgb(0, 0, 0), 0);
  // Positive elevation: Mt. Fuji summit 3776.12 m -> 377612 = 0x05C30C
  assert.ok(Math.abs(decodeGsiDemRgb(0x05, 0xc3, 0x0c) - 3776.12) < 1e-6);
  // Positive elevation: 100.00 m -> 10000 = 0x002710
  assert.ok(Math.abs(decodeGsiDemRgb(0x00, 0x27, 0x10) - 100.0) < 1e-6);
  // Negative elevation: -1.00 m -> 16777216 - 100 = 16777116 = 0xFFFF9C
  assert.ok(Math.abs(decodeGsiDemRgb(0xff, 0xff, 0x9c) - (-1.0)) < 1e-6);
  // Negative elevation: -0.01 m -> 0xFFFFFF
  assert.ok(Math.abs(decodeGsiDemRgb(0xff, 0xff, 0xff) - (-0.01)) < 1e-6);
  // NODATA sentinel: (128, 0, 0) = 2^23 = 8388608
  assert.ok(Number.isNaN(decodeGsiDemRgb(128, 0, 0)));
});

test('decodeAndClassifyDemTile distinguishes ocean coastline, caldera lake (Kawaguchi 830m), and tiny slope speckles', () => {
  const size = 32;
  const rgba = new Uint8ClampedArray(size * size * 4);

  // Fill entire tile with gentle coastal slope rising eastward from 0.5 m to 60 m.
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const h = x < 10 ? 0.8 : 0.8 + (x - 10) * 2.5;
      setPixel(rgba, size, x, y, h);
    }
  }

  // 1. Ocean bay on the west edge (x in [0..7], y in [0..31]): border height is 0.8 m (<= 1.8 m) -> SEA (255, h = 0).
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < 8; x++) {
      setPixel(rgba, size, x, y, Number.NaN);
    }
  }

  // 2. Synthetic caldera lake (Lake Kawaguchi at ~830 m) on a high plateau in [18..29, 10..21]:
  //    Rim at 830 m (with a few higher 845 m bluff pixels so median = 830..845 > 1.8 m, p10 = 830 m).
  for (let y = 9; y <= 22; y++) {
    for (let x = 17; x <= 30; x++) {
      const bluff = x === 30 ? 845 : 830;
      setPixel(rgba, size, x, y, bluff);
    }
  }
  for (let y = 11; y <= 20; y++) {
    for (let x = 19; x <= 28; x++) {
      setPixel(rgba, size, x, y, Number.NaN);
    }
  }

  // 3. Tiny 2-px NODATA slope speckle at (13, 4) and (14, 4) surrounded by valid slope heights.
  const expectedLeft = 0.8 + (12 - 10) * 2.5; // 5.8
  const expectedMid1 = 0.8 + (13 - 10) * 2.5; // 8.3
  const expectedMid2 = 0.8 + (14 - 10) * 2.5; // 10.8
  const expectedRight = 0.8 + (15 - 10) * 2.5; // 13.3
  setPixel(rgba, size, 13, 4, Number.NaN);
  setPixel(rgba, size, 14, 4, Number.NaN);

  const decoded = decodeAndClassifyDemTile(rgba, size);
  assert.equal(decoded.hasLand, true);
  assert.equal(decoded.hasWater, true);
  assert.equal(decoded.waterMask128.length, 128 * 128);

  // Verify zero NaNs remain in output heights.
  for (let i = 0; i < decoded.heights.length; i++) {
    assert.ok(Number.isFinite(decoded.heights[i]), `pixel ${i} height must be finite`);
  }

  // Verify ocean pixels -> waterMask 255 and elevation 0 m.
  const seaIdx = 15 * size + 3;
  assert.equal(decoded.waterMask[seaIdx], WATER_MASK_SEA);
  assert.equal(decoded.heights[seaIdx], 0);

  // Verify caldera lake pixels -> waterMask 128 and elevation ~830 m (NEVER dropped to 0 m!).
  const lakeIdx = 15 * size + 23;
  assert.equal(decoded.waterMask[lakeIdx], WATER_MASK_LAKE);
  assert.ok(
    Math.abs(decoded.heights[lakeIdx] - 830) <= 1.0,
    `expected caldera lake at ~830 m, got ${decoded.heights[lakeIdx]}`,
  );

  // Verify 2-px slope speckle -> waterMask 0 (land) and smoothly interpolated height between neighbors.
  const sp1 = 4 * size + 13;
  const sp2 = 4 * size + 14;
  assert.equal(decoded.waterMask[sp1], WATER_MASK_LAND);
  assert.equal(decoded.waterMask[sp2], WATER_MASK_LAND);
  assert.ok(
    decoded.heights[sp1] >= expectedLeft && decoded.heights[sp1] <= expectedMid2,
    `speckle 1 (${decoded.heights[sp1]}) should interpolate smoothly near ${expectedMid1}`,
  );
  assert.ok(
    decoded.heights[sp2] >= expectedMid1 && decoded.heights[sp2] <= expectedRight,
    `speckle 2 (${decoded.heights[sp2]}) should interpolate smoothly near ${expectedMid2}`,
  );

  // Verify downsampled 128x128 waterMask preserves sea, lake, and land zones.
  const sea128 = decoded.waterMask128[60 * 128 + 12];
  const lake128 = decoded.waterMask128[60 * 128 + 92];
  const land128 = decoded.waterMask128[16 * 128 + 52];
  assert.equal(sea128, WATER_MASK_SEA);
  assert.equal(lake128, WATER_MASK_LAKE);
  assert.equal(land128, WATER_MASK_LAND);
});

test('buildDemTileMeshData builds edge skirts, finite unit normals, zero NaNs, and accurate bilinear sampleTileHeight', () => {
  const { x: tx, y: ty } = latLonToTile(35.3606, 138.7274, 12); // Mt. Fuji area
  const bounds = tileToLocalBounds(12, tx, ty);
  const demSize = 64;
  const heights = new Float32Array(demSize * demSize);

  // Analytic bilinear ramp + gentle hill: h(u, v) = 200 + 800 * u + 400 * v
  for (let iy = 0; iy < demSize; iy++) {
    const v = iy / (demSize - 1);
    for (let ix = 0; ix < demSize; ix++) {
      const u = ix / (demSize - 1);
      heights[iy * demSize + ix] = 200 + 800 * u + 400 * v;
    }
  }

  const segs = 16;
  const sxApprox = approxSxForLat(35.3606);
  const mesh = buildDemTileMeshData(heights, demSize, bounds, segs, sxApprox);
  const cols = segs + 1;
  const surfaceVerts = cols * cols;
  const expectedTotalVerts = surfaceVerts + 4 * cols;

  assert.equal(mesh.positions.length, expectedTotalVerts * 3, 'includes surface + 4 edge skirts');
  assert.equal(mesh.normals.length, expectedTotalVerts * 3);
  assert.equal(mesh.uvs.length, expectedTotalVerts * 2);
  assert.equal(mesh.indices.length, 6 * (segs * segs + 4 * segs));
  assert.equal(mesh.cpuHeights.length, surfaceVerts);
  assert.ok(mesh.skirtDepth >= 12 && mesh.skirtDepth <= 300);

  // Every position and UV must be finite (zero NaNs).
  for (let i = 0; i < mesh.positions.length; i++) {
    assert.ok(Number.isFinite(mesh.positions[i]), `position[${i}] finite`);
  }
  for (let i = 0; i < mesh.uvs.length; i++) {
    assert.ok(Number.isFinite(mesh.uvs[i]), `uv[${i}] finite`);
  }

  // Every normal must be a finite upward unit vector.
  for (let v = 0; v < expectedTotalVerts; v++) {
    const nx = mesh.normals[v * 3];
    const ny = mesh.normals[v * 3 + 1];
    const nz = mesh.normals[v * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-4, `vertex ${v} normal length = ${len}`);
    assert.ok(ny > 0, `vertex ${v} normal points upward (ny=${ny})`);
  }

  // Check slope direction: height rises toward +X (east) and +Z (south), so normal tilts toward -X and -Z.
  const centerVert = 8 * cols + 8;
  assert.ok(mesh.normals[centerVert * 3] < -0.01, 'eastward-rising slope faces west (-X)');
  assert.ok(mesh.normals[centerVert * 3 + 2] < -0.01, 'southward-rising slope faces north (-Z)');

  // Verify skirt vertices drop exactly by skirtDepth below their matching border surface vertices.
  const northSkirt0 = surfaceVerts;
  assert.ok(Math.abs((mesh.positions[1] - mesh.positions[northSkirt0 * 3 + 1]) - mesh.skirtDepth) < 1e-3);
  const eastSkirtLast = surfaceVerts + 4 * cols - 1;
  const seSurface = segs * cols + segs;
  assert.ok(Math.abs((mesh.positions[seSurface * 3 + 1] - mesh.positions[eastSkirtLast * 3 + 1]) - mesh.skirtDepth) < 1e-3);

  // Verify O(1) bilinear sampleTileHeight accuracy at fractional coordinates inside the tile.
  for (const [u, v] of [[0, 0], [1, 1], [0.5, 0.5], [0.27, 0.73], [0.81, 0.19]]) {
    const wx = bounds.minX + u * bounds.widthM;
    const wz = bounds.minZ + v * bounds.depthM;
    const expected = 200 + 800 * u + 400 * v;
    const sampled = sampleTileHeight(mesh.cpuHeights, segs, bounds, wx, wz);
    assert.ok(
      Math.abs(sampled - expected) < 0.05,
      `sampleTileHeight(${u},${v}) = ${sampled}, expected ${expected}`,
    );
  }
});

test('selectQuadtreeTiles clips outside Japan and prioritizes near & forward tiles within maxTiles', () => {
  // 1. Tiles far outside Japan (e.g. London or mid-Pacific) are clipped cleanly to [].
  const london = toLocal(51.5074, -0.1278);
  assert.deepEqual(selectQuadtreeTiles(london.x, london.z, 500, 0, -1, 120000, 110), []);
  const pacific = toLocal(15.0, 165.0);
  assert.deepEqual(selectQuadtreeTiles(pacific.x, pacific.z, 500, 0, -1, 120000, 110), []);

  // Verify Japan bounds helper on Sapporo, Tokyo, Kyoto, Naha vs outside points.
  for (const [lat, lon] of [
    [43.0618, 141.3545], // Sapporo
    [35.6812, 139.7671], // Tokyo
    [35.0036, 135.7595], // Kyoto
    [26.2124, 127.6792], // Naha
  ]) {
    const t = latLonToTile(lat, lon, 10);
    assert.equal(isTileInJapan(10, t.x, t.y), true);
    const b = tileToLatLonBounds(10, t.x, t.y);
    assert.ok(lat <= b.north && lat >= b.south && lon >= b.west && lon <= b.east);
  }
  const seoul = latLonToTile(37.5665, 126.978, 12);
  assert.equal(isTileInJapan(12, seoul.x, seoul.y), true); // inside 122.5..146.2 lon box
  const taipeiFarSouth = latLonToTile(22.0, 121.0, 10);
  assert.equal(isTileInJapan(10, taipeiFarSouth.x, taipeiFarSouth.y), false);

  // 2. Camera over Tokyo looking north (fwdX=0, fwdZ=-1): stays within maxTiles, includes z8/z10/z12/z14,
  //    clips to Japan, and prioritizes forward & near tiles over rear tiles.
  const tokyo = toLocal(35.6812, 139.7671);
  const maxTiles = 48;
  const selected = selectQuadtreeTiles(tokyo.x, tokyo.z, 400, 0, -1, 110000, maxTiles);
  assert.ok(selected.length > 0 && selected.length <= maxTiles, `count ${selected.length} within maxTiles=${maxTiles}`);

  const zooms = new Set(selected.map((t) => t.z));
  assert.ok(zooms.has(8), 'includes z8 horizon tiles');
  assert.ok(zooms.has(10), 'includes z10 mid-far tiles');
  assert.ok(zooms.has(12), 'includes z12 mid-near tiles');
  assert.ok(zooms.has(14), 'includes z14 close tiles');

  for (const tile of selected) {
    assert.equal(isTileInJapan(tile.z, tile.tx, tile.ty), true, `tile ${tile.key} inside Japan`);
  }

  // Top tiles must be right under the camera (distM === 0).
  assert.equal(selected[0].distM, 0, 'highest-priority tile covers camera position');

  // Forward tiles (north of Tokyo, cz < tokyo.z) must outnumber rear tiles (south of Tokyo, cz > tokyo.z) under tight cap.
  const forwardOffCenter = selected.filter((t) => t.distM > 0 && t.bounds.cz < tokyo.z).length;
  const rearOffCenter = selected.filter((t) => t.distM > 0 && t.bounds.cz > tokyo.z).length;
  assert.ok(
    forwardOffCenter > rearOffCenter,
    `forward tiles (${forwardOffCenter}) should outnumber rear tiles (${rearOffCenter}) under cap`,
  );
});

test('nationwideBudgetForTier scales monotonically across Tiers 0..4 and effectiveHorizonFar interpolates cleanly', () => {
  assert.equal(NATIONWIDE_BUDGETS.length, 5);
  const tiers = [0, 1, 2, 3, 4].map((t) => nationwideBudgetForTier(t));

  // Verify exact Tier 0 & Tier 4 endpoints.
  assert.equal(tiers[0].maxTerrainTiles, 48);
  assert.equal(tiers[0].gridSegments, 16);
  assert.equal(tiers[0].closeGridSegments, 32);
  assert.equal(tiers[0].maxTexturePx, 256);
  assert.equal(tiers[0].groundFarLow, 62000);
  assert.equal(tiers[0].groundFarCruise, 115000);
  assert.equal(tiers[0].maxCityTiles, 12);
  assert.equal(tiers[0].workerCacheLimit, 120);
  assert.equal(tiers[0].maxConcurrentIdle, 3);
  assert.equal(tiers[0].maxConcurrentFlight, 2);
  assert.equal(tiers[0].maxUploadsPerFrame, 1);

  assert.equal(tiers[4].maxTerrainTiles, 200);
  assert.equal(tiers[4].gridSegments, 32);
  assert.equal(tiers[4].closeGridSegments, 48);
  assert.equal(tiers[4].maxTexturePx, 512);
  assert.equal(tiers[4].groundFarLow, 135000);
  assert.equal(tiers[4].groundFarCruise, 240000);
  assert.equal(tiers[4].maxCityTiles, 96);
  assert.equal(tiers[4].workerCacheLimit, 600);
  assert.equal(tiers[4].maxConcurrentIdle, 10);
  assert.equal(tiers[4].maxConcurrentFlight, 4);
  assert.equal(tiers[4].maxUploadsPerFrame, 3);

  for (let i = 1; i < tiers.length; i++) {
    assert.ok(tiers[i].maxTerrainTiles > tiers[i - 1].maxTerrainTiles, `T${i} maxTerrainTiles grows`);
    assert.ok(tiers[i].gridSegments >= tiers[i - 1].gridSegments, `T${i} gridSegments non-decreasing`);
    assert.ok(tiers[i].closeGridSegments >= tiers[i - 1].closeGridSegments, `T${i} closeGridSegments non-decreasing`);
    assert.ok(tiers[i].maxTexturePx >= tiers[i - 1].maxTexturePx, `T${i} maxTexturePx non-decreasing`);
    assert.ok(tiers[i].groundFarLow > tiers[i - 1].groundFarLow, `T${i} groundFarLow grows`);
    assert.ok(tiers[i].groundFarCruise > tiers[i - 1].groundFarCruise, `T${i} groundFarCruise grows`);
    assert.ok(tiers[i].maxCityTiles > tiers[i - 1].maxCityTiles, `T${i} maxCityTiles grows`);
    assert.ok(tiers[i].workerCacheLimit > tiers[i - 1].workerCacheLimit, `T${i} workerCacheLimit grows`);
    assert.ok(tiers[i].maxConcurrentIdle > tiers[i - 1].maxConcurrentIdle, `T${i} maxConcurrentIdle grows`);
    assert.ok(tiers[i].maxConcurrentFlight >= tiers[i - 1].maxConcurrentFlight, `T${i} maxConcurrentFlight non-decreasing`);
    assert.ok(tiers[i].maxUploadsPerFrame >= tiers[i - 1].maxUploadsPerFrame, `T${i} maxUploadsPerFrame non-decreasing`);
  }

  // Verify effectiveHorizonFar clamping and smooth monotonic interpolation across AGL 0 -> 10000 m.
  for (const tier of [0, 1, 2, 3, 4]) {
    const b = nationwideBudgetForTier(tier);
    assert.equal(effectiveHorizonFar(tier, -100), b.groundFarLow);
    assert.equal(effectiveHorizonFar(tier, 500), b.groundFarLow);
    assert.equal(effectiveHorizonFar(tier, 6000), b.groundFarCruise);
    assert.equal(effectiveHorizonFar(tier, 12000), b.groundFarCruise);

    const mid = effectiveHorizonFar(tier, 3250);
    assert.ok(Math.abs(mid - 0.5 * (b.groundFarLow + b.groundFarCruise)) < 1e-3);

    let prev = effectiveHorizonFar(tier, 0);
    for (let agl = 500; agl <= 6500; agl += 250) {
      const cur = effectiveHorizonFar(tier, agl);
      assert.ok(cur >= prev - 1e-6, `effectiveHorizonFar monotonic at T${tier} agl=${agl}`);
      assert.ok(cur >= 55000 && cur <= 240000, `effectiveHorizonFar clamped [55000, 240000]`);
      prev = cur;
    }
  }
});

test('createNationwideGround initializes cleanly without Worker in Node and regional-photo worker falls back to z10', async () => {
  const env = createEnv();
  const ground = createNationwideGround(env, { kansaiBox: [-80000, -70000, 70000, 80000] });
  assert.equal(ground.group.name, 'nationwide-ground');
  const initStats = ground.getStats();
  assert.equal(initStats.residentTiles, 0);
  assert.equal(initStats.pendingTiles, 0);
  assert.equal(ground.groundAt(0, 0), null);
  assert.equal(ground.sampleWater(0, 0), 0);

  ground.update(0, 500, 0, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, nationwideBudgetForTier(2), false);
  await ground.preloadArea(0, 0, 8000, 300);
  ground.setKansaiMask(false);
  ground.dispose();

  const photoWorkerSrc = readFileSync(
    new URL('../src/scripts/hero/regional-photo.worker.ts', import.meta.url),
    'utf8',
  );
  assert.match(photoWorkerSrc, /const minZoom = Math\.min\(10,\s*zoom\);/);
});

test('createNationwideGround handles quadtree parent hiding, hierarchical groundAt/sampleWater, origin rebase, and LRU eviction', () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;

  /** @type {Array<{ postMessage: (req: any) => void, onmessage: ((ev: any) => void) | null, terminate: () => void, canceled: number[], requests: any[] }>} */
  const spawned = [];

  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.canceled = [];
      this.requests = [];
      spawned.push(this);
    }
    postMessage(req) {
      if (req.type === 'cancel') {
        this.canceled.push(req.id);
        return;
      }
      this.requests.push(req);
    }
    deliver(req, { elev = 100, maskVal = WATER_MASK_LAND, isOcean = false } = {}) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128).fill(maskVal);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean,
          hasLand: !isOcean,
          hasWater: maskVal !== WATER_MASK_LAND,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128,
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (FakeWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class FakeOffscreenCanvas {});

  try {
    const env = createEnv();
    const ground = createNationwideGround(env);
    const fuji = toLocal(35.3606, 138.7274);
    const t0Budget = { ...nationwideBudgetForTier(0), maxConcurrentIdle: 64, maxUploadsPerFrame: 64 };

    // 1. Trigger initial tile requests around Mt. Fuji.
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t0Budget, false);
    assert.equal(spawned.length, 1);
    const worker = spawned[0];
    assert.ok(worker.requests.length > 0);

    // Find the z12 tile covering Mt. Fuji and deliver z8/z10/z12 with distinct elevations to verify hierarchy.
    const fujiZ12 = latLonToTile(35.3606, 138.7274, 12);
    const fujiZ12Key = `12/${fujiZ12.x}/${fujiZ12.y}`;
    for (const req of worker.requests) {
      if (req.z === 8) worker.deliver(req, { elev: 100 });
      else if (req.z === 10) worker.deliver(req, { elev: 200 });
      else if (req.z === 12) worker.deliver(req, { elev: 830, maskVal: WATER_MASK_LAKE });
    }
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t0Budget, false);

    // Parent z12 must remain visible while its z14 children are still pending, and groundAt/sampleWater read z12.
    const z12Mesh = ground.group.children.find((m) => m.name === `nationwide-tile-${fujiZ12Key}`);
    assert.ok(z12Mesh, 'z12 parent tile mesh mounted');
    assert.equal(z12Mesh.visible, true, 'parent stays visible before z14 children finish');
    assert.ok(Math.abs((ground.groundAt(fuji.x, fuji.z) ?? 0) - 830) < 0.1);
    assert.equal(ground.sampleWater(fuji.x, fuji.z), 0.5, 'elevated lake mask reports 0.5');

    // Deliver all 16 z14 children of fujiZ12 (fetching any missing ones via a wider budget across the 2-worker pool).
    const t4Budget = { ...nationwideBudgetForTier(4), maxConcurrentIdle: 200, maxUploadsPerFrame: 200 };
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t4Budget, false);
    const childReqs = spawned.flatMap((w) =>
      w.requests
        .filter((r) => r.type === 'tile' && r.z === 14 && (r.tx >> 2) === fujiZ12.x && (r.ty >> 2) === fujiZ12.y)
        .map((req) => ({ w, req })),
    );
    assert.equal(childReqs.length, 16, 'all 16 z14 children of under-camera z12 tile requested');

    // Deliver 15 of 16 children -> parent MUST still be visible!
    for (let i = 0; i < 15; i++) childReqs[i].w.deliver(childReqs[i].req, { elev: 3776, maskVal: WATER_MASK_LAND });
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t4Budget, false);
    assert.equal(z12Mesh.visible, true, 'parent stays visible with 15/16 children ready');

    // Deliver the 16th child -> parent hides cleanly!
    childReqs[15].w.deliver(childReqs[15].req, { elev: 3776, maskVal: WATER_MASK_LAND });
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t4Budget, false);
    assert.equal(z12Mesh.visible, false, 'parent hides once all 16 children are ready');
    assert.ok(Math.abs((ground.groundAt(fuji.x, fuji.z) ?? 0) - 3776) < 0.1, 'groundAt prefers z14 over z12');
    assert.equal(ground.sampleWater(fuji.x, fuji.z), 0, 'z14 land overrides z12 lake');

    // 2. Origin rebase updates every resident tile mesh position to (cx - ox, 0, cz - oz).
    const ox = 250000;
    const oz = -40000;
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox, oz, sx: 0.99, sy: 1 }, t4Budget, false);
    const z12Bounds = tileToLocalBounds(12, fujiZ12.x, fujiZ12.y);
    assert.ok(Math.abs(z12Mesh.position.x - (z12Bounds.cx - ox)) < 1e-3);
    assert.ok(Math.abs(z12Mesh.position.z - (z12Bounds.cz - oz)) < 1e-3);

    // 3. Strict tier-cap eviction shrinks resident tiles to <= tightCap and disposes evicted resources.
    const tightCap = 8;
    const tightBudget = { ...nationwideBudgetForTier(0), maxTerrainTiles: tightCap, maxConcurrentIdle: 0 };
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox, oz, sx: 0.99, sy: 1 }, tightBudget, false);
    assert.ok(
      ground.getStats().residentTiles <= tightCap,
      `evicted to ${ground.getStats().residentTiles} <= ${tightCap}`,
    );

    ground.dispose();
    const disposedStats = ground.getStats();
    assert.equal(disposedStats.residentTiles, 0);
    assert.equal(disposedStats.pendingTiles, 0);
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('createNationwideGround computes exact 16-bit uChildMask for partial and full z+2 child coverage', () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;

  /** @type {Array<{ onmessage: ((ev: any) => void) | null, requests: any[], deliver: (req: any, opts?: any) => void }>} */
  const spawned = [];

  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      spawned.push(this);
    }
    postMessage(req) {
      if (req.type === 'tile') this.requests.push(req);
    }
    deliver(req, { elev = 500 } = {}) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128).fill(WATER_MASK_LAND);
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
          waterMask128,
          photoBitmap: null,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (FakeWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class FakeOffscreenCanvas {});

  try {
    const env = createEnv();
    const ground = createNationwideGround(env);
    const fuji = toLocal(35.3606, 138.7274);
    const budget = { ...nationwideBudgetForTier(4), maxConcurrentIdle: 200, maxUploadsPerFrame: 200 };

    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);
    const allReqs = spawned.flatMap((w) => w.requests.map((req) => ({ w, req })));
    const fujiZ12 = latLonToTile(35.3606, 138.7274, 12);
    const fujiZ10 = { x: fujiZ12.x >> 2, y: fujiZ12.y >> 2 };

    // Deliver z10 and z12 parent tiles covering Mt. Fuji first (no z14 children yet).
    const z10Entry = allReqs.find(({ req }) => req.z === 10 && req.tx === fujiZ10.x && req.ty === fujiZ10.y);
    const z12Entry = allReqs.find(({ req }) => req.z === 12 && req.tx === fujiZ12.x && req.ty === fujiZ12.y);
    assert.ok(z10Entry && z12Entry, 'z10 and z12 tiles under Mt. Fuji requested');
    z10Entry.w.deliver(z10Entry.req, { elev: 400 });
    z12Entry.w.deliver(z12Entry.req, { elev: 800 });
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);

    const z10Mesh = /** @type {any} */ (
      ground.group.children.find((m) => m.name === `nationwide-tile-10/${fujiZ10.x}/${fujiZ10.y}`)
    );
    const z12Mesh = /** @type {any} */ (
      ground.group.children.find((m) => m.name === `nationwide-tile-12/${fujiZ12.x}/${fujiZ12.y}`)
    );
    assert.ok(z10Mesh && z12Mesh);

    // z12 has 0 children -> uChildMask === 0; z10 has the single z12 child at (dx12, dy12) -> exact 1 bit set.
    const dx12 = fujiZ12.x - fujiZ10.x * 4;
    const dy12 = fujiZ12.y - fujiZ10.y * 4;
    const expectedZ10Bit = 1 << (dy12 * 4 + dx12);
    assert.equal(z12Mesh.visible, true);
    assert.equal(z12Mesh.material.uniforms.uChildMask.value, 0);
    assert.equal(z10Mesh.visible, true);
    assert.equal(z10Mesh.material.uniforms.uChildMask.value, expectedZ10Bit);

    // Deliver a sparse subset of 4 z14 children: (dx=0,dy=0), (dx=3,dy=1), (dx=1,dy=2), (dx=2,dy=3).
    const childReqs = allReqs.filter(
      ({ req }) => req.z === 14 && (req.tx >> 2) === fujiZ12.x && (req.ty >> 2) === fujiZ12.y,
    );
    assert.equal(childReqs.length, 16);
    const subsetCoords = [
      [0, 0],
      [3, 1],
      [1, 2],
      [2, 3],
    ];
    let expectedSubsetMask = 0;
    const deliveredIds = new Set();
    for (const [dx, dy] of subsetCoords) {
      const entry = childReqs.find(({ req }) => req.tx === fujiZ12.x * 4 + dx && req.ty === fujiZ12.y * 4 + dy);
      assert.ok(entry, `found z14 child (${dx},${dy})`);
      entry.w.deliver(entry.req, { elev: 3776 });
      deliveredIds.add(entry.req.id);
      expectedSubsetMask |= 1 << (dy * 4 + dx);
    }
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);

    assert.equal(z12Mesh.visible, true, 'parent stays visible with 4/16 children');
    assert.equal(
      z12Mesh.material.uniforms.uChildMask.value,
      expectedSubsetMask,
      'uChildMask sets exact bits for the 4 resident z14 quadrants',
    );
    // z14 leaves always have uChildMask === 0 and visible === true.
    for (const [dx, dy] of subsetCoords) {
      const cx = fujiZ12.x * 4 + dx;
      const cy = fujiZ12.y * 4 + dy;
      const leafMesh = /** @type {any} */ (
        ground.group.children.find((m) => m.name === `nationwide-tile-14/${cx}/${cy}`)
      );
      assert.ok(leafMesh);
      assert.equal(leafMesh.visible, true);
      assert.equal(leafMesh.material.uniforms.uChildMask.value, 0);
    }

    // Deliver 11 more children (15/16 total) -> only 1 bit remains clear, parent still visible.
    const remaining = childReqs.filter(({ req }) => !deliveredIds.has(req.id));
    assert.equal(remaining.length, 12);
    for (let i = 0; i < 11; i++) {
      remaining[i].w.deliver(remaining[i].req, { elev: 3776 });
    }
    const lastChild = remaining[11];
    const lastDx = lastChild.req.tx - fujiZ12.x * 4;
    const lastDy = lastChild.req.ty - fujiZ12.y * 4;
    const expected15Mask = 0xffff ^ (1 << (lastDy * 4 + lastDx));
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);

    assert.equal(z12Mesh.visible, true, 'parent stays visible with 15/16 children');
    assert.equal(z12Mesh.material.uniforms.uChildMask.value, expected15Mask);

    // Deliver the 16th child -> parent hides cleanly (fast path) and z10 retains its bit for the covered z12 quadrant.
    lastChild.w.deliver(lastChild.req, { elev: 3776 });
    ground.update(fuji.x, 400, fuji.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, budget, false);

    assert.equal(z12Mesh.visible, false, 'parent hides once all 16 in-Japan children are resident');
    assert.equal(z12Mesh.material.uniforms.uChildMask.value, 0xffff);
    assert.equal(
      z10Mesh.material.uniforms.uChildMask.value,
      expectedZ10Bit,
      'grandparent z10 keeps quadrant bit set even when z12 child is hidden by z14 grandchildren',
    );

    // Verify fragment shader wires uChildMask discard cleanly.
    const groundSrc = readFileSync(
      new URL('../src/scripts/hero/nationwide-ground.ts', import.meta.url),
      'utf8',
    );
    assert.match(groundSrc, /uniform float uChildMask;/);
    assert.match(groundSrc, /if \(uChildMask > 0\.5\)/);

    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('buildDemTileMeshData and sampleTileHeight use exact Web Mercator latitude spacing on z8 Hokkaido tile (44N)', () => {
  // Verify tileYToLat / latToTileY exact inverse across Japan latitudes.
  for (const lat of [26.2124, 35.0036, 44.0, 45.4]) {
    for (const z of [8, 10, 12, 14]) {
      const yFrac = latToTileY(lat, z);
      const back = tileYToLat(yFrac, z);
      assert.ok(Math.abs(back - lat) < 1e-10, `round-trip lat=${lat} z=${z}: got ${back}`);
    }
  }

  // Pick a z8 Hokkaido tile around 44N where linear vs Web Mercator midpoint differs by ~240 m.
  const { x: tx, y: ty } = latLonToTile(44.0, 143.0, 8);
  const bounds = tileToLocalBounds(8, tx, ty);
  assert.equal(bounds.z, 8);
  assert.equal(bounds.tx, tx);
  assert.equal(bounds.ty, ty);

  const expectedMidWz = (ORIGIN.lat - tileYToLat(ty + 0.5, 8)) * M_PER_DEG_LAT;
  const linearMidWz = bounds.minZ + 0.5 * bounds.depthM;
  const mercatorShiftM = Math.abs(expectedMidWz - linearMidWz);
  assert.ok(
    mercatorShiftM > 200,
    `expected >200 m Hokkaido z8 Mercator curvature shift, got ${mercatorShiftM.toFixed(2)} m`,
  );

  // Build height field varying nonlinearly along Mercator v so any z-shift causes an obvious height error.
  const demSize = 65;
  const heights = new Float32Array(demSize * demSize);
  for (let iy = 0; iy < demSize; iy++) {
    const v = iy / (demSize - 1);
    for (let ix = 0; ix < demSize; ix++) {
      const u = ix / (demSize - 1);
      heights[iy * demSize + ix] = 100 + 600 * u + 1200 * v;
    }
  }

  const segs = 16;
  const cols = segs + 1;
  const mesh = buildDemTileMeshData(heights, demSize, bounds, segs, approxSxForLat(44.0));

  // Verify interior row v = 0.5 (iz = 8) matches exact Web Mercator latitude to < 0.01 m (NOT linear midpoint).
  const midVert = 8 * cols + 8;
  const midVertWz = mesh.positions[midVert * 3 + 2] + bounds.cz;
  assert.ok(
    Math.abs(midVertWz - expectedMidWz) < 0.01,
    `v=0.5 vertex wz=${midVertWz}, expected exact Mercator ${expectedMidWz} (err=${Math.abs(midVertWz - expectedMidWz)})`,
  );
  assert.ok(
    Math.abs(midVertWz - linearMidWz) > 200,
    'v=0.5 vertex must NOT sit at the ~240 m shifted linear midpoint',
  );

  // Verify every grid row iz=0..segs lands at exact Web Mercator latitude (< 0.01 m) and aligns with z10 child border.
  for (let iz = 0; iz < cols; iz++) {
    const v = iz / segs;
    const rowExpectedWz = (ORIGIN.lat - tileYToLat(ty + v, 8)) * M_PER_DEG_LAT;
    const rowActualWz = mesh.positions[iz * cols * 3 + 2] + bounds.cz;
    assert.ok(
      Math.abs(rowActualWz - rowExpectedWz) < 0.01,
      `row iz=${iz} err=${Math.abs(rowActualWz - rowExpectedWz)} m`,
    );
  }
  const southChildBounds = tileToLocalBounds(10, tx * 4, ty * 4 + 2);
  assert.ok(
    Math.abs(midVertWz - southChildBounds.minZ) < 0.01,
    'z8 interior row v=0.5 aligns seamlessly (< 0.01 m) with z10 child north border',
  );

  // Verify sampleTileHeight round-trips exact row & fractional Mercator heights to < 0.01 m.
  for (const [u, v] of [
    [0, 0],
    [1, 1],
    [0.5, 0.5],
    [0.25, 0.25],
    [0.75, 0.75],
    [0.31, 0.63],
    [0.84, 0.17],
  ]) {
    const wx = bounds.minX + u * bounds.widthM;
    const wz = (ORIGIN.lat - tileYToLat(ty + v, 8)) * M_PER_DEG_LAT;
    const expectedH = 100 + 600 * u + 1200 * v;
    const sampled = sampleTileHeight(mesh.cpuHeights, segs, bounds, wx, wz);
    assert.ok(
      Math.abs(sampled - expectedH) < 0.01,
      `sampleTileHeight(${u},${v}) = ${sampled}, expected ${expectedH}`,
    );
  }

  // Verify fallback for a synthetic plain TileLocalBounds without z/ty preserves linear spacing.
  const plainBounds = {
    minX: -1000,
    minZ: -1000,
    maxX: 1000,
    maxZ: 1000,
    cx: 0,
    cz: 0,
    widthM: 2000,
    depthM: 2000,
  };
  const plainMesh = buildDemTileMeshData(heights, demSize, plainBounds, 8, 1);
  const plainMidWz = plainMesh.positions[(4 * 9 + 4) * 3 + 2] + plainBounds.cz;
  assert.ok(Math.abs(plainMidWz - 0) < 1e-4, 'plain bounds fallback uses linear midpoint');
  const plainSample = sampleTileHeight(plainMesh.cpuHeights, 8, plainBounds, 0, 0);
  assert.ok(Math.abs(plainSample - (100 + 300 + 600)) < 0.01);
});

test('nationwide-dem.worker closes ImageBitmap on DEM error, abort, and blobCache hit without leaking', async () => {
  const prevSelf = globalThis.self;
  const prevFetch = globalThis.fetch;
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevOffscreen = globalThis.OffscreenCanvas;

  /** @type {Array<{ id: number, closed: boolean }>} */
  const createdBitmaps = [];
  /** @type {Array<{ data: any, transfer?: any[] }>} */
  const posted = [];
  /** @type {Array<() => void>} */
  const replyWaiters = [];

  const fakeSelf = {
    onmessage: null,
    postMessage(data, opts) {
      posted.push({ data, transfer: opts?.transfer });
      const w = replyWaiters.shift();
      if (w) w();
    },
  };
  const nextReply = () =>
    new Promise((resolve) => {
      if (posted.length > 0) resolve(undefined);
      else replyWaiters.push(() => resolve(undefined));
    });

  let demMode = 'ok';
  let demDelayMs = 0;
  let photoAbortCount = 0;

  class FakeOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return {
        clearRect() {},
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(256 * 256 * 4) }),
      };
    }
  }

  globalThis.self = /** @type {any} */ (fakeSelf);
  globalThis.OffscreenCanvas = /** @type {any} */ (FakeOffscreenCanvas);
  globalThis.createImageBitmap = /** @type {any} */ (async () => {
    const bm = {
      id: createdBitmaps.length + 1,
      closed: false,
      close() {
        this.closed = true;
      },
    };
    createdBitmaps.push(bm);
    return bm;
  });
  globalThis.fetch = /** @type {any} */ (async (url, init) => {
    const u = String(url);
    if (u.includes('/seamlessphoto/')) {
      init?.signal?.addEventListener('abort', () => {
        photoAbortCount++;
      });
      return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array([1, 2, 3])]) };
    }
    if (demDelayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, demDelayMs);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          },
          { once: true },
        );
      });
    }
    if (demMode === 'error') {
      return { ok: false, status: 500, blob: async () => new Blob() };
    }
    if (demMode === 'ocean404') {
      return { ok: false, status: 404, blob: async () => new Blob() };
    }
    return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array([4, 5, 6])]) };
  });

  try {
    await import('../src/scripts/hero/nationwide-dem.worker.ts');
    assert.equal(typeof fakeSelf.onmessage, 'function');

    // 1. Successful land tile warms photo blobCache and transfers the ImageBitmap (must NOT be closed by worker).
    posted.length = 0;
    createdBitmaps.length = 0;
    demMode = 'ok';
    demDelayMs = 0;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 1, z: 10, tx: 901, ty: 401, gridSegments: 8, maxTexturePx: 256, sxApprox: 1 },
    });
    await nextReply();
    assert.equal(posted[0].data.id, 1);
    assert.ok(posted[0].data.photoBitmap, 'land tile transferred photoBitmap');
    assert.equal(posted[0].data.photoBitmap.closed, false, 'transferred bitmap must remain open');

    // 2. DEM HTTP 500 after photo resolves MUST abort photoCtrl and close the resolved ImageBitmap.
    posted.length = 0;
    createdBitmaps.length = 0;
    demMode = 'error';
    demDelayMs = 10;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 2, z: 10, tx: 902, ty: 402, gridSegments: 8, maxTexturePx: 256, sxApprox: 1 },
    });
    await nextReply();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(posted[0].data.error, 'DEM 500 returns error reply');
    assert.ok(createdBitmaps.length >= 1, 'photo bitmap was actually created before DEM failed');
    for (const bm of createdBitmaps) {
      assert.equal(bm.closed, true, `bitmap #${bm.id} must be closed on DEM error`);
    }

    // 3. Re-request 10/902/402 where photo:10/902/402 IS ALREADY in blobCache (instant cache hit!) while DEM still 500s.
    posted.length = 0;
    createdBitmaps.length = 0;
    demMode = 'error';
    demDelayMs = 10;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 3, z: 10, tx: 902, ty: 402, gridSegments: 8, maxTexturePx: 256, sxApprox: 1 },
    });
    await nextReply();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(posted[0].data.error, 'cached-photo DEM 500 returns error reply');
    assert.ok(createdBitmaps.length >= 1, 'instant blobCache hit created an ImageBitmap');
    for (const bm of createdBitmaps) {
      assert.equal(bm.closed, true, `cached photo bitmap #${bm.id} must be closed on DEM error`);
    }

    // 4. Cancel mid-flight after cached photo already created ImageBitmap -> MUST close bitmap without leaking.
    posted.length = 0;
    createdBitmaps.length = 0;
    demMode = 'ok';
    demDelayMs = 40;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 4, z: 10, tx: 902, ty: 402, gridSegments: 8, maxTexturePx: 256, sxApprox: 1 },
    });
    await new Promise((r) => setTimeout(r, 10));
    fakeSelf.onmessage({ data: { type: 'cancel', id: 4 } });
    await nextReply();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted[0].data.aborted, true, 'cancelled request replies aborted');
    assert.ok(createdBitmaps.length >= 1, 'photo bitmap created before cancel');
    for (const bm of createdBitmaps) {
      assert.equal(bm.closed, true, `bitmap #${bm.id} must be closed on cancel`);
    }

    // 5. Open-ocean DEM 404 after photo resolves MUST close the orphan ImageBitmap.
    posted.length = 0;
    createdBitmaps.length = 0;
    demMode = 'ocean404';
    demDelayMs = 10;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 5, z: 10, tx: 903, ty: 403, gridSegments: 8, maxTexturePx: 256, sxApprox: 1 },
    });
    await nextReply();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted[0].data.isOcean, true);
    assert.equal(posted[0].data.photoBitmap, null);
    assert.ok(createdBitmaps.length >= 1, 'orphan photo bitmap was created before DEM 404');
    for (const bm of createdBitmaps) {
      assert.equal(bm.closed, true, `orphan photo bitmap #${bm.id} must be closed on ocean 404`);
    }
    assert.ok(photoAbortCount >= 1, 'photoCtrl.abort() fired on error/ocean paths');
  } finally {
    globalThis.self = prevSelf;
    globalThis.fetch = prevFetch;
    globalThis.createImageBitmap = prevCreateImageBitmap;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('env.ts snow latitude uniforms & computeSnowLatitudeParams preserve Kyoto and scale Okinawa -> Hokkaido', () => {
  const env = createEnv();
  assert.equal(env.uSnowLatScale.value, 1.0);
  assert.equal(env.uSnowAltFloor.value, 90.0);

  // Okinawa <= 28.5N -> zero snow
  assert.deepEqual(computeSnowLatitudeParams(26.2124), { latScale: 0, altFloor: 90 });
  assert.deepEqual(computeSnowLatitudeParams(28.5), { latScale: 0, altFloor: 90 });
  // Kansai / Kyoto (35N) -> exact 1.0 & 90 m
  assert.deepEqual(computeSnowLatitudeParams(35.0), { latScale: 1, altFloor: 90 });
  assert.deepEqual(computeSnowLatitudeParams(34.69), { latScale: 1, altFloor: 90 });
  assert.deepEqual(computeSnowLatitudeParams(Number.NaN), { latScale: 1, altFloor: 90 });
  // Hokkaido >= 42N (Sapporo 43.06N) -> 1.35 & -80 m
  assert.deepEqual(computeSnowLatitudeParams(42.0), { latScale: 1.35, altFloor: -80 });
  assert.deepEqual(computeSnowLatitudeParams(43.0618), { latScale: 1.35, altFloor: -80 });

  // Monotonic transition between Okinawa -> Kyoto -> Hokkaido
  let prevScale = -1;
  let prevFloor = Infinity;
  for (let lat = 26; lat <= 45; lat += 0.5) {
    const p = computeSnowLatitudeParams(lat);
    assert.ok(p.latScale >= prevScale - 1e-9, `latScale monotonic at ${lat}`);
    assert.ok(p.altFloor <= prevFloor + 1e-9, `altFloor non-increasing at ${lat}`);
    prevScale = p.latScale;
    prevFloor = p.altFloor;
  }

  assert.match(ENV_GLSL, /uniform float uSnowLatScale;/);
  assert.match(ENV_GLSL, /uniform float uSnowAltFloor;/);
  assert.match(ENV_GLSL, /smoothstep\(uSnowAltFloor,\s*uSnowAltFloor\s*\+\s*430\.,\s*wp\.y\)/);
});

test('season-effects.ts buildSnow uses AGL altitude fade (uGroundY) and respects uSnowLatScale', () => {
  const env = createEnv();
  const snow = buildSnow(env, 1);
  assert.equal(snow.uniforms.uGroundY.value, 0);
  snow.setGroundY(830);
  assert.equal(snow.uniforms.uGroundY.value, 830);
  snow.setGroundY(-50);
  assert.equal(snow.uniforms.uGroundY.value, 0);
  snow.setGroundY(Number.NaN);
  assert.equal(snow.uniforms.uGroundY.value, 0);

  const vs = snow.points.material.vertexShader;
  assert.match(vs, /uniform float uGroundY;/);
  assert.match(vs, /uniform float uSnowLatScale;/);
  assert.match(vs, /vWorld\.y\s*-\s*max\(uGroundY,\s*0\.\)/);
  assert.match(vs, /smoothstep\(1150\.,\s*820\.,\s*agl\)/);
  snow.points.geometry.dispose();
  snow.points.material.dispose();
});

test('nationwide-dem.worker reuses persistent OffscreenCanvases and serves non-blocking 10m + async 5m upgrades + trim', async () => {
  const prevSelf = globalThis.self;
  const prevFetch = globalThis.fetch;
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevOffscreen = globalThis.OffscreenCanvas;

  /** @type {Array<{ w: number, h: number }>} */
  const allocatedCanvases = [];
  /** @type {Array<{ data: any, transfer?: any[] }>} */
  const posted = [];
  /** @type {Array<() => void>} */
  const replyWaiters = [];

  const fakeSelf = {
    onmessage: null,
    postMessage(data, opts) {
      posted.push({ data, transfer: opts?.transfer });
      const w = replyWaiters.shift();
      if (w) w();
    },
  };
  const nextReply = () =>
    new Promise((resolve) => {
      if (posted.length > 0) resolve(undefined);
      else replyWaiters.push(() => resolve(undefined));
    });

  let dem5aAvailable = false;
  let dem5aFetchCount = 0;

  // Encode 100 m for 10m DEM and 142 m for 5m DEM to distinguish upgraded heights cleanly.
  const rgba10m = new Uint8ClampedArray(256 * 256 * 4);
  const rgba5m = new Uint8ClampedArray(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i++) {
    const [r10, g10, b10] = encodeGsiDemRgb(100);
    rgba10m[i * 4] = r10;
    rgba10m[i * 4 + 1] = g10;
    rgba10m[i * 4 + 2] = b10;
    rgba10m[i * 4 + 3] = 255;
    const [r5, g5, b5] = encodeGsiDemRgb(142);
    rgba5m[i * 4] = r5;
    rgba5m[i * 4 + 1] = g5;
    rgba5m[i * 4 + 2] = b5;
    rgba5m[i * 4 + 3] = 255;
  }

  class TrackingOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.lastTag = '10m';
      allocatedCanvases.push({ w, h });
    }
    getContext() {
      return {
        clearRect() {},
        drawImage: (bm) => {
          if (bm?.tag) this.lastTag = bm.tag;
        },
        getImageData: () => ({ data: this.lastTag === '5m' ? rgba5m : rgba10m }),
      };
    }
    transferToImageBitmap() {
      return { closed: false, close() { this.closed = true; } };
    }
  }

  globalThis.self = /** @type {any} */ (fakeSelf);
  globalThis.OffscreenCanvas = /** @type {any} */ (TrackingOffscreenCanvas);
  globalThis.createImageBitmap = /** @type {any} */ (async (blob) => {
    const txt = await blob.text();
    return { tag: txt, closed: false, close() { this.closed = true; } };
  });
  globalThis.fetch = /** @type {any} */ (async (url) => {
    const u = String(url);
    if (u.includes('/dem5a_png/') || u.includes('/dem5b_png/')) {
      dem5aFetchCount++;
      if (!dem5aAvailable) return { ok: false, status: 404, blob: async () => new Blob() };
      return { ok: true, status: 200, blob: async () => new Blob(['5m']) };
    }
    if (u.includes('/dem_png/')) {
      return { ok: true, status: 200, blob: async () => new Blob(['10m']) };
    }
    if (u.includes('/seamlessphoto/')) {
      return { ok: true, status: 200, blob: async () => new Blob(['photo']) };
    }
    return { ok: false, status: 404, blob: async () => new Blob() };
  });

  try {
    // Worker module is cached in Node ESM registry; import a cache-busted query to bind fresh fakeSelf.
    await import('../src/scripts/hero/nationwide-dem.worker.ts?w1test=1');
    assert.equal(typeof fakeSelf.onmessage, 'function');

    // 1. Primary z14 tile request with upgrade5m:true + maxTexturePx:512 MUST NOT touch dem5a/dem5b!
    posted.length = 0;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 101, z: 14, tx: 14500, ty: 6450, gridSegments: 8, maxTexturePx: 512, sxApprox: 1, upgrade5m: true },
    });
    await nextReply();
    assert.equal(posted[0].data.id, 101);
    assert.equal(dem5aFetchCount, 0, 'primary tile reply must NOT block on 5 m DEM probes');
    assert.ok(Math.abs(posted[0].data.cpuHeights[0] - 100) < 0.05);

    // 2. Second 512px composite reuses the exact same persistent 512x512 OffscreenCanvas (no extra 512 canvas allocated).
    posted.length = 0;
    fakeSelf.onmessage({
      data: { type: 'tile', id: 102, z: 14, tx: 14501, ty: 6450, gridSegments: 8, maxTexturePx: 512, sxApprox: 1 },
    });
    await nextReply();
    const canvases512 = allocatedCanvases.filter((c) => c.w === 512 && c.h === 512);
    assert.equal(canvases512.length, 1, 'persistent 512x512 OffscreenCanvas reused across composite jobs');

    // 3. Follow-up upgrade5m when 5m DEM 404s -> replies upgraded:false without mesh payload.
    posted.length = 0;
    dem5aAvailable = false;
    fakeSelf.onmessage({
      data: { type: 'upgrade5m', id: 103, z: 14, tx: 14500, ty: 6450, gridSegments: 8, sxApprox: 1 },
    });
    await nextReply();
    assert.equal(posted[0].data.isUpgrade, true);
    assert.equal(posted[0].data.upgraded, false);
    assert.equal(posted[0].data.positions, undefined);

    // 4. Follow-up upgrade5m when 5m DEM succeeds -> replies upgraded:true with 142 m heights!
    posted.length = 0;
    dem5aAvailable = true;
    fakeSelf.onmessage({
      data: { type: 'upgrade5m', id: 104, z: 14, tx: 14501, ty: 6450, gridSegments: 8, sxApprox: 1 },
    });
    await nextReply();
    assert.equal(posted[0].data.isUpgrade, true);
    assert.equal(posted[0].data.upgraded, true);
    assert.ok(Math.abs(posted[0].data.cpuHeights[0] - 142) < 0.05, 'upgraded heightfield reflects 5 m DEM');

    // 5. Trim clears cache cleanly.
    fakeSelf.onmessage({ data: { type: 'trim', maxEntries: 0 } });
  } finally {
    globalThis.self = prevSelf;
    globalThis.fetch = prevFetch;
    globalThis.createImageBitmap = prevCreateImageBitmap;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('createNationwideGround: 2-worker pool, zero-tile drain, trimCaches, preloadArea budget+direction, teleport snap, SHADOW_LAYER, reflectPass, prepareShaders, async 5m upgrade', async () => {
  const prevWorker = globalThis.Worker;
  const prevOffscreen = globalThis.OffscreenCanvas;

  /** @type {Array<{ onmessage: ((ev: any) => void) | null, requests: any[], upgrades: any[], canceled: number[], trims: number, deliver: (req: any, opts?: any) => void, deliverUpgrade: (req: any, elev?: number) => void }>} */
  const spawned = [];

  class PoolFakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.requests = [];
      this.upgrades = [];
      this.canceled = [];
      this.trims = 0;
      spawned.push(this);
    }
    postMessage(req) {
      if (req.type === 'cancel') {
        this.canceled.push(req.id);
        return;
      }
      if (req.type === 'trim') {
        this.trims++;
        return;
      }
      if (req.type === 'upgrade5m') {
        this.upgrades.push(req);
        return;
      }
      this.requests.push(req);
    }
    deliver(req, { elev = 500, maskVal = WATER_MASK_LAND } = {}) {
      const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128).fill(maskVal);
      this.onmessage?.({
        data: {
          id: req.id,
          isOcean: false,
          hasLand: true,
          hasWater: maskVal !== WATER_MASK_LAND,
          gridSegments: mesh.gridSegments,
          minY: mesh.minY,
          maxY: mesh.maxY,
          positions: mesh.positions,
          normals: mesh.normals,
          uvs: mesh.uvs,
          indices: mesh.indices,
          cpuHeights: mesh.cpuHeights,
          waterMask128,
          photoBitmap: null,
        },
      });
    }
    deliverUpgrade(req, elev = 555) {
      const bounds = tileToLocalBounds(14, req.tx, req.ty);
      const heights = new Float32Array(16).fill(elev);
      const mesh = buildDemTileMeshData(heights, 4, bounds, req.gridSegments, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128).fill(WATER_MASK_LAND);
      this.onmessage?.({
        data: {
          id: req.id,
          isUpgrade: true,
          upgraded: true,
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
          waterMask128,
        },
      });
    }
    terminate() {}
  }

  globalThis.Worker = /** @type {any} */ (PoolFakeWorker);
  globalThis.OffscreenCanvas = /** @type {any} */ (class FakeOffscreenCanvas {});

  try {
    const env = createEnv();
    const ground = createNationwideGround(env);
    const kawaguchi = toLocal(35.518, 138.758); // Lake Kawaguchi north shore looking south toward Mt. Fuji
    const t4Budget = nationwideBudgetForTier(4);

    // 1. preloadArea accepts explicit budget (Tier 4: 512px) AND south look direction (fwdX=0, fwdZ=1 -> Mt. Fuji!),
    //    while capping simultaneous in-flight preload requests cleanly under shared concurrency budget.
    const preloadPromise = ground.preloadArea(kawaguchi.x, kawaguchi.z, 18000, 2000, t4Budget, 0, 1);
    const totalWorkers = spawned.length;
    const expectedPool = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency <= 4) ? 1 : 2;
    assert.equal(totalWorkers, expectedPool, `Tier 4 spawns ${expectedPool} worker(s)`);
    const firstWave = spawned.flatMap((w) => w.requests.map((req) => ({ w, req })));
    assert.ok(firstWave.length > 0 && firstWave.length <= t4Budget.maxConcurrentIdle, `first preload wave (${firstWave.length}) respects concurrency cap <= ${t4Budget.maxConcurrentIdle}`);

    // Drain concurrency-capped preload waves and verify frame-paced commit completes with live groundAt & SHADOW_LAYER enabled.
    const deliveredIds = new Set();
    let safety = 0;
    while (safety++ < 16) {
      const batch = spawned.flatMap((w) => w.requests.filter((r) => !deliveredIds.has(r.id)).map((req) => ({ w, req })));
      if (batch.length === 0) break;
      for (const { w, req } of batch) {
        deliveredIds.add(req.id);
        w.deliver(req, { elev: 830 });
      }
    }
    const preloadReqs = spawned.flatMap((w) => w.requests.map((req) => ({ w, req })));
    assert.ok(preloadReqs.length > 0);
    assert.ok(preloadReqs.every(({ req }) => req.maxTexturePx === 512), 'preloadArea honors passed Tier 4 budget');

    // South-facing preload prioritizes tiles south of Lake Kawaguchi (cz > kawaguchi.z, toward Mt. Fuji).
    const southCount = preloadReqs.filter(({ req }) => tileToLocalBounds(req.z, req.tx, req.ty).cz > kawaguchi.z).length;
    const northCount = preloadReqs.filter(({ req }) => tileToLocalBounds(req.z, req.tx, req.ty).cz < kawaguchi.z).length;
    assert.ok(southCount > northCount, `south-facing preload (${southCount}) beats north (${northCount})`);

    await preloadPromise;
    assert.ok(ground.getStats().residentTiles > 0);
    assert.ok(Math.abs((ground.groundAt(kawaguchi.x, kawaguchi.z) ?? 0) - 830) < 0.1);
    const firstMesh = /** @type {any} */ (ground.group.children[0]);
    assert.equal(firstMesh.layers.isEnabled(SHADOW_LAYER), true, 'nationwide terrain mesh enables SHADOW_LAYER');

    // 2. setReflectPass toggles shared uReflectPass uniform.
    assert.equal(firstMesh.material.uniforms.uReflectPass.value, 0);
    ground.setReflectPass(true);
    assert.equal(firstMesh.material.uniforms.uReflectPass.value, 1);
    ground.setReflectPass(false);
    assert.equal(firstMesh.material.uniforms.uReflectPass.value, 0);

    // 3. Large teleport (>30 km) snaps uNationwideFar immediately without sluggish lerp.
    const sapporo = toLocal(43.0618, 141.3545);
    ground.update(kawaguchi.x, 1200, kawaguchi.z, 0, 1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t4Budget, false);
    const farLow = firstMesh.material.uniforms.uNationwideFar.value;
    ground.update(sapporo.x, 7000, sapporo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, t4Budget, false);
    const expectedCruiseFar = effectiveHorizonFar(4, 7000);
    assert.ok(
      Math.abs(firstMesh.material.uniforms.uNationwideFar.value - expectedCruiseFar) < 1,
      `teleport snapped uNationwideFar from ${farLow} straight to ${expectedCruiseFar}`,
    );

    // 4. Async follow-up 5m DEM upgrade updates resident z14 heightfield in place.
    const z14Tile = latLonToTile(43.0618, 141.3545, 14);
    const z14Entry = spawned
      .flatMap((w) => w.requests.map((req) => ({ w, req })))
      .find(({ req }) => req.z === 14 && req.tx === z14Tile.x && req.ty === z14Tile.y);
    if (z14Entry) {
      z14Entry.w.deliver(z14Entry.req, { elev: 26 });
      ground.update(sapporo.x, 300, sapporo.z, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, { ...t4Budget, maxUploadsPerFrame: 16 }, false);
      const upJob = z14Entry.w.upgrades.find((u) => u.tx === z14Tile.x && u.ty === z14Tile.y);
      assert.ok(upJob, 'follow-up upgrade5m dispatched for committed z14 land tile');
      z14Entry.w.deliverUpgrade(upJob, 31.5);
      assert.ok(Math.abs((ground.groundAt(sapporo.x, sapporo.z) ?? 0) - 31.5) < 0.1, '5m upgrade updated height in place');
    }

    // 5. prepareShaders compiles cleanly via fallback compile() mock renderer.
    let compiledCount = 0;
    const mockRenderer = /** @type {any} */ ({
      compile() { compiledCount++; },
    });
    ground.prepareShaders(mockRenderer, /** @type {any} */ ({}));
    ground.prepareShaders(mockRenderer, /** @type {any} */ ({})); // second call is idempotent no-op
    assert.equal(compiledCount, 1);

    // 6. Zero-tile drain (maxTerrainTiles: 0) evicts ALL resident tiles (zero stray tile leak!) and trimCaches sends 'trim'.
    const drainBudget = { ...t4Budget, maxTerrainTiles: 0, maxConcurrentIdle: 0, maxConcurrentFlight: 0, maxUploadsPerFrame: 0 };
    ground.update(0, 300, 0, 0, -1, { ox: 0, oz: 0, sx: 1, sy: 1 }, drainBudget, false);
    assert.equal(ground.getStats().residentTiles, 0, 'maxTerrainTiles: 0 drains to exact 0 resident tiles');
    assert.equal(ground.getStats().pendingTiles, 0, 'maxTerrainTiles: 0 drains all pending & queued tiles');

    ground.trimCaches();
    assert.ok(spawned.every((w) => w.trims >= 1), 'trimCaches sends trim message to every DEM worker');

    ground.dispose();
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.OffscreenCanvas = prevOffscreen;
  }
});

test('nationwide-ground shader enforces 8-airport night exclusion, organic night lights (no waffle grid), continuous snowline, and water upgrades', () => {
  // All 8 non-Kansai airports must be excluded at their surveyed centers.
  const nwAirports = AIRPORTS_CATALOG.filter((a) => !isKansaiAirport(a.id));
  assert.equal(nwAirports.length, 8);
  for (const a of nwAirports) {
    const p = toLocal(a.lat, a.lon);
    assert.equal(
      isInNationwideAirportExclusion(p.x, p.z),
      true,
      `airport ${a.iata} (${a.id}) center must be excluded from fake orange streetlights`,
    );
  }
  // Major downtown centers nearby must NOT be excluded.
  for (const [name, lat, lon] of [
    ['Tokyo Station', 35.6812, 139.7671],
    ['Hakata Station', 33.5902, 130.4207],
    ['Sapporo Odori', 43.0618, 141.3545],
    ['Naha Shuri', 26.2170, 127.7195],
  ]) {
    const p = toLocal(lat, lon);
    assert.equal(isInNationwideAirportExclusion(p.x, p.z), false, `${name} must retain night lights`);
  }

  const groundSrc = readFileSync(
    new URL('../src/scripts/hero/nationwide-ground.ts', import.meta.url),
    'utf8',
  );
  // Planar reflection water discard
  assert.match(groundSrc, /if \(uReflectPass > 0\.5 && waterAlpha > 0\.5\) discard;/);
  // Rebase-invariant periodic wave coords + 4th fine wave octave + coastline foam + tropical palette
  assert.match(groundSrc, /vec2 q = mod\(vGridXZ, 2048\.0\);/);
  assert.match(groundSrc, /if \(fine > 0\.001\)/);
  assert.match(groundSrc, /float shoreBand = smoothstep\(0\.08,\s*0\.26,\s*waterAlpha\)/);
  assert.match(groundSrc, /smoothstep\(26\.0,\s*32\.0,\s*lat\)/);
  // No discontinuous hard 2400 m branch; spring sakura & autumn evgF active
  assert.doesNotMatch(groundSrc, /if \(vElev > 2400\.0\)/);
  assert.match(groundSrc, /if \(uSpring > 0\.001\)/);
  assert.match(groundSrc, /float evgF = clamp\(/);
  // Organic night lights: NO orthogonal arterialX/arterialZ checkerboard waffle grid, 16m periodic streetlamps + Voronoi boulevards
  assert.doesNotMatch(groundSrc, /arterialX|arterialZ|240\.0|\/ 18\.0/);
  assert.match(groundSrc, /voronoiEdgeP\(/);
  assert.match(groundSrc, /nationwideAirportExclusion\(/);
});
