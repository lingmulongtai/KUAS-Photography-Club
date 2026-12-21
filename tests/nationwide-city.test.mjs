import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Pbf from 'pbf';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import {
  DEFAULT_KANSAI_BOX,
  SUBTERRANEAN_SKIRT_M,
  buildSkylineBatchMesh,
  collectCompiledTileTransferables,
  compileMvtVoxelTile,
  createExclusionMatcher,
  inferBuildingHeight,
  pointInBox,
  sampleElevationGrid,
  tileBoundsInfo,
  worldToTileXY,
} from '../src/scripts/hero/nationwide-city-math.ts';
import { NATIONWIDE_LANDMARK_SPECS } from '../src/scripts/hero/nationwide-landmarks.ts';
import { createNationwideCity } from '../src/scripts/hero/nationwide-city.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SKYLINE_JSON_PATH = path.join(REPO_ROOT, 'public/japan/skyline-cores.json');

/** Minimal Mapbox Vector Tile v2 PBF encoder for testing real `@mapbox/vector-tile` decoding. */
function encodeSyntheticMvt(layers) {
  const zigzag = (n) => (n << 1) ^ (n >> 31);
  const encodeGeom = (type, rings) => {
    const out = [];
    let cx = 0;
    let cy = 0;
    for (const pts of rings) {
      if (pts.length < 2) continue;
      // MoveTo(1)
      out.push((1 & 0x7) | (1 << 3));
      out.push(zigzag(pts[0][0] - cx));
      out.push(zigzag(pts[0][1] - cy));
      cx = pts[0][0];
      cy = pts[0][1];
      // LineTo(pts.length - 1)
      const count = pts.length - 1;
      out.push((2 & 0x7) | (count << 3));
      for (let i = 1; i < pts.length; i++) {
        out.push(zigzag(pts[i][0] - cx));
        out.push(zigzag(pts[i][1] - cy));
        cx = pts[i][0];
        cy = pts[i][1];
      }
      if (type === 3) {
        // ClosePath(1)
        out.push((7 & 0x7) | (1 << 3));
      }
    }
    return out;
  };

  const tilePbf = new Pbf();
  for (const layer of layers) {
    const keys = [];
    const values = [];
    const keyIdx = (k) => {
      let idx = keys.indexOf(k);
      if (idx < 0) { idx = keys.length; keys.push(k); }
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
      const geom = encodeGeom(f.type, f.geometry);
      return { id: idx + 1, tags, type: f.type, geom };
    });

    tilePbf.writeMessage(3, (_obj, pbf) => {
      pbf.writeVarintField(15, 2);
      pbf.writeStringField(1, layer.name);
      for (const f of encodedFeatures) {
        pbf.writeMessage(2, (_f, fpbf) => {
          fpbf.writeVarintField(1, f.id);
          if (f.tags.length) fpbf.writePackedVarint(2, f.tags);
          fpbf.writeVarintField(3, f.type);
          fpbf.writePackedVarint(4, f.geom);
        }, f);
      }
      for (const k of keys) pbf.writeStringField(3, k);
      for (const v of values) {
        pbf.writeMessage(4, (_v, vpbf) => {
          if (typeof v === 'number') {
            if (Number.isInteger(v)) vpbf.writeVarintField(4, v);
            else vpbf.writeDoubleField(3, v);
          } else {
            vpbf.writeStringField(1, String(v));
          }
        }, v);
      }
      pbf.writeVarintField(5, layer.extent ?? 4096);
    }, layer);
  }
  return tilePbf.finish();
}

function makeSlopedElevations(n = 8, baseElev = 25, slopeX = 12, slopeY = 18) {
  const stride = n + 1;
  const samples = new Float32Array(stride * stride);
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      samples[j * stride + i] = baseElev + (i / n) * slopeX + (j / n) * slopeY;
    }
  }
  return { n, samples };
}

test('public/japan/skyline-cores.json parses cleanly with valid Japanese CBDs and skyscrapers', () => {
  const raw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const bytes = Buffer.byteLength(raw, 'utf8');
  assert.ok(bytes >= 15_000 && bytes <= 65_000, `Expected compact JSON (~25-55 KB), got ${bytes} bytes`);

  const data = JSON.parse(raw);
  assert.equal(data.version, 1);
  assert.ok(Array.isArray(data.cbds) && data.cbds.length >= 35, `Expected >= 35 CBDs, got ${data.cbds?.length}`);
  assert.ok(Array.isArray(data.towers) && data.towers.length >= 100, `Expected >= 100 skyscrapers, got ${data.towers?.length}`);

  const cbdIds = new Set();
  for (const cbd of data.cbds) {
    assert.ok(typeof cbd.id === 'string' && cbd.id.length > 0);
    assert.ok(!cbdIds.has(cbd.id), `Duplicate CBD id ${cbd.id}`);
    cbdIds.add(cbd.id);
    assert.ok(cbd.lat >= 24 && cbd.lat <= 46, `CBD lat out of Japan bounds: ${cbd.id}`);
    assert.ok(cbd.lon >= 122 && cbd.lon <= 154, `CBD lon out of Japan bounds: ${cbd.id}`);
    assert.ok(Number.isFinite(cbd.radiusM) && cbd.radiusM > 0);
    assert.ok(Number.isFinite(cbd.coreH) && cbd.coreH >= 50);
    assert.ok(Number.isFinite(cbd.midH) && cbd.midH >= 15);
  }

  // All 10 bespoke landmarks rendered separately must NOT double-render in generic skyline towers
  const bespokeLandmarks = [
    { name: 'Tokyo Skytree', lat: 35.710063, lon: 139.8107, r: 120 },
    { name: 'Tokyo Tower', lat: 35.658581, lon: 139.745433, r: 75 },
    { name: 'Rainbow Bridge', lat: 35.636564, lon: 139.763144, r: 90 },
    { name: 'Yokohama Landmark', lat: 35.454954, lon: 139.631386, r: 70 },
    { name: 'Nagoya Castle', lat: 35.185588, lon: 136.899064, r: 65 },
    { name: 'Sapporo TV Tower', lat: 43.061096, lon: 141.356432, r: 40 },
    { name: 'Sendai Trust Tower', lat: 38.256556, lon: 140.876417, r: 55 },
    { name: 'Itsukushima Torii', lat: 34.297789, lon: 132.318075, r: 35 },
    { name: 'Fukuoka Tower', lat: 33.593282, lon: 130.35151, r: 50 },
    { name: 'Shuri Castle', lat: 26.217014, lon: 127.719517, r: 60 },
  ];

  const towerIds = new Set();
  for (const t of data.towers) {
    assert.ok(typeof t.id === 'string' && t.id.length > 0);
    assert.ok(!towerIds.has(t.id), `Duplicate tower id ${t.id}`);
    towerIds.add(t.id);
    assert.ok(t.lat >= 24 && t.lat <= 46, `Tower lat out of Japan bounds: ${t.id}`);
    assert.ok(t.lon >= 122 && t.lon <= 154, `Tower lon out of Japan bounds: ${t.id}`);
    assert.ok(Number.isFinite(t.w) && t.w > 0, `Invalid w for ${t.id}`);
    assert.ok(Number.isFinite(t.d) && t.d > 0, `Invalid d for ${t.id}`);
    assert.ok(Number.isFinite(t.h) && t.h > 0, `Invalid h for ${t.id}`);
    assert.ok(Number.isFinite(t.yaw), `Invalid yaw for ${t.id}`);
    assert.ok(['glass', 'stone', 'dark', 'residential'].includes(t.style), `Invalid style for ${t.id}`);

    // Verify zero towers inside Kansai core where PLATEAU/GSI renders statically
    const lp = toLocal(t.lat, t.lon);
    assert.ok(!pointInBox(lp.x, lp.z, DEFAULT_KANSAI_BOX), `Tower ${t.id} should not lie inside Kansai box`);

    // Verify no overlap with bespoke landmarks
    for (const bm of bespokeLandmarks) {
      const cos = Math.cos(((t.lat + bm.lat) * 0.5 * Math.PI) / 180);
      const dist = Math.hypot((t.lon - bm.lon) * 111319.5 * cos, (t.lat - bm.lat) * 110946);
      assert.ok(dist >= bm.r, `Tower ${t.id} overlaps bespoke landmark ${bm.name} (${dist.toFixed(1)} m)`);
    }
  }

  // Spot-check iconic surveyed towers exist
  const azabudai = data.towers.find((t) => t.id === 'azabudai-mori-jp');
  assert.ok(azabudai && azabudai.h === 325);
  const midland = data.towers.find((t) => t.id === 'nagoya-midland-square');
  assert.ok(midland && midland.h === 247);
  const sapporoJr = data.towers.find((t) => t.id === 'sapporo-jr-tower');
  assert.ok(sapporoJr && sapporoJr.h === 173);
});

test('inferBuildingHeight differentiates Tokyo Shinjuku CBD vs rural Hokkaido and building classes deterministically', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));

  // Shinjuku core vs rural Hokkaido (near Kushiro/Nemuro plains)
  const shinjukuLat = 35.6896;
  const shinjukuLon = 139.6917;
  const ruralLat = 43.35;
  const ruralLon = 144.85;

  // Deterministic repeatability
  const h1 = inferBuildingHeight(3103, 900, shinjukuLat, shinjukuLon, cbds, 0.72);
  const h2 = inferBuildingHeight(3103, 900, shinjukuLat, shinjukuLon, cbds, 0.72);
  assert.equal(h1, h2, 'inferBuildingHeight must be strictly deterministic');

  // High-rise (3103 & 3113): Shinjuku >> rural Hokkaido, clamped 32..210
  const shinjukuHigh = inferBuildingHeight(3103, 900, shinjukuLat, shinjukuLon, cbds, 0.65);
  const ruralHigh = inferBuildingHeight(3103, 900, ruralLat, ruralLon, cbds, 0.65);
  assert.ok(shinjukuHigh >= 130 && shinjukuHigh <= 210, `Shinjuku high-rise expected 130..210 m, got ${shinjukuHigh}`);
  assert.ok(ruralHigh >= 32 && ruralHigh <= 55, `Rural Hokkaido high-rise expected 32..55 m, got ${ruralHigh}`);
  assert.ok(shinjukuHigh > ruralHigh * 2.5, 'Shinjuku CBD high-rise should be dramatically taller than rural');

  // High-rise non-walled (3113) behaves consistently
  const shinjukuHighAlt = inferBuildingHeight(3113, 900, shinjukuLat, shinjukuLon, cbds, 0.65);
  assert.equal(shinjukuHighAlt, shinjukuHigh);

  // Mid-rise solid (3102): Shinjuku > rural Hokkaido, clamped 11..48
  const shinjukuMid = inferBuildingHeight(3102, 400, shinjukuLat, shinjukuLon, cbds, 0.6);
  const ruralMid = inferBuildingHeight(3102, 400, ruralLat, ruralLon, cbds, 0.6);
  assert.ok(shinjukuMid >= 25 && shinjukuMid <= 48, `Shinjuku mid-rise expected 25..48 m, got ${shinjukuMid}`);
  assert.ok(ruralMid >= 11 && ruralMid <= 22, `Rural mid-rise expected 11..22 m, got ${ruralMid}`);
  assert.ok(shinjukuMid > ruralMid * 1.5, 'Shinjuku mid-rise should exceed rural mid-rise');

  // Ordinary house (3101): strictly within 5.8..9.6 m
  for (const h01 of [0, 0.25, 0.5, 0.99]) {
    const houseShinjuku = inferBuildingHeight(3101, 95, shinjukuLat, shinjukuLon, cbds, h01);
    const houseRural = inferBuildingHeight(3101, 95, ruralLat, ruralLon, cbds, h01);
    assert.ok(houseShinjuku >= 5.8 && houseShinjuku <= 9.6, `House height out of 5.8..9.6: ${houseShinjuku}`);
    assert.ok(houseRural >= 5.8 && houseRural <= 9.6, `Rural house height out of 5.8..9.6: ${houseRural}`);
  }

  // Light / shed (3111): strictly within 3.5..4.8 m
  for (const h01 of [0, 0.5, 1.0]) {
    const shed = inferBuildingHeight(3111, 30, shinjukuLat, shinjukuLon, cbds, h01);
    assert.ok(shed >= 3.5 && shed <= 4.8, `Shed height out of 3.5..4.8: ${shed}`);
  }
});

test('compileMvtVoxelTile builds strictly orthogonal Option-B meshes, skirts, ribbons, and accurate colliders', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));

  // Pick a Tokyo Shinjuku z16 tile
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const { x: tx, y: ty } = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);
  const info = tileBoundsInfo(tx, ty, 16);

  // Build synthetic GSI experimental_bvmap z16 tile with:
  //  - 3101 house (stepped kawara roof)
  //  - 3102 mid-rise solid
  //  - 3103 high-rise tower
  //  - 3111 shed
  //  - Large L-shaped 3102 school/complex
  //  - Road polyline + hidden tunnel road (must be skipped)
  //  - Railway polyline + underground rail (must be skipped)
  const pbfBytes = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { ftCode: 3101 },
          geometry: [[[600, 600], [820, 600], [820, 780], [600, 780]]],
        },
        {
          type: 3,
          properties: { ftCode: 3102 },
          geometry: [[[1400, 1200], [1800, 1200], [1800, 1520], [1400, 1520]]],
        },
        {
          type: 3,
          properties: { ftCode: 3103 },
          geometry: [[[2200, 2000], [2760, 2000], [2760, 2500], [2200, 2500]]],
        },
        {
          type: 3,
          properties: { ftCode: 3111 },
          geometry: [[[3100, 900], [3260, 900], [3260, 1040], [3100, 1040]]],
        },
        {
          // L-shaped building complex (fillRatio < 0.68)
          type: 3,
          properties: { ftCode: 3102 },
          geometry: [[[800, 2600], [1700, 2600], [1700, 2900], [1150, 2900], [1150, 3500], [800, 3500]]],
        },
      ],
    },
    {
      name: 'road',
      extent: 4096,
      features: [
        {
          type: 2,
          properties: { ftCode: 2701, rnkWidth: 3 },
          geometry: [[[200, 2048], [3900, 2048]]],
        },
        {
          // Tunnel road: should be skipped
          type: 2,
          properties: { ftCode: 2704, rnkWidth: 3 },
          geometry: [[[200, 3000], [3900, 3000]]],
        },
      ],
    },
    {
      name: 'railway',
      extent: 4096,
      features: [
        {
          type: 2,
          properties: { ftCode: 2801, railState: 0, snglDbl: 2 },
          geometry: [[[2048, 200], [2048, 3900]]],
        },
        {
          // Underground subway: should be skipped
          type: 2,
          properties: { ftCode: 2801, railState: 2, snglDbl: 2 },
          geometry: [[[1000, 200], [1000, 3900]]],
        },
      ],
    },
  ]);

  const elevGrid = makeSlopedElevations(8, 30, 15, 22);
  const compiled = compileMvtVoxelTile(pbfBytes, tx, ty, 16, elevGrid, cbds);

  assert.equal(compiled.buildingCount, 5, `Expected 5 compiled buildings, got ${compiled.buildingCount}`);
  assert.equal(compiled.colliders.length, 5 * 6, 'Expected 6 floats per building collider');
  assert.ok(compiled.buildings.vertexCount > 0 && compiled.buildings.triangleCount > 0);
  assert.ok(compiled.ribbons.vertexCount > 0 && compiled.ribbons.triangleCount > 0);

  // 1. Validate zero NaNs and strictly orthogonal unit normals (|nx|+|ny|+|nz| === 1)
  const { positions, normals, colors, meta, indices } = compiled.buildings;
  assert.equal(positions.length, compiled.buildings.vertexCount * 3);
  assert.equal(normals.length, compiled.buildings.vertexCount * 3);
  assert.equal(colors.length, compiled.buildings.vertexCount * 3);
  assert.equal(meta.length, compiled.buildings.vertexCount * 4);

  let minMeshY = Infinity;
  let maxMeshY = -Infinity;
  let hasKawaraRoof = false;
  let hasWallMeta = false;

  for (let i = 0; i < compiled.buildings.vertexCount; i++) {
    const px = positions[i * 3];
    const py = positions[i * 3 + 1];
    const pz = positions[i * 3 + 2];
    assert.ok(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz), `Non-finite position at v${i}`);
    if (py < minMeshY) minMeshY = py;
    if (py > maxMeshY) maxMeshY = py;

    const nx = normals[i * 3];
    const ny = normals[i * 3 + 1];
    const nz = normals[i * 3 + 2];
    const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    const l2 = Math.hypot(nx, ny, nz);
    assert.ok(
      Math.abs(l1 - 1) < 1e-6 && Math.abs(l2 - 1) < 1e-6,
      `Expected strictly orthogonal unit normal (|nx|+|ny|+|nz|===1), got (${nx}, ${ny}, ${nz})`,
    );

    const wMeta = meta[i * 4 + 3];
    if (wMeta > -1.5 && wMeta < -0.5) hasKawaraRoof = true;
    if (wMeta >= 0) hasWallMeta = true;
  }

  for (let i = 0; i < indices.length; i++) {
    assert.ok(indices[i] < compiled.buildings.vertexCount, 'Index out of vertex bounds');
  }

  assert.ok(hasKawaraRoof, 'Ordinary 3101 house should emit stepped kawara roof faces');
  assert.ok(hasWallMeta, 'Buildings should emit facade wall metadata for night windows');

  // 2. Validate subterranean skirts sit at least SUBTERRANEAN_SKIRT_M (3 m) below local terrain
  // Lowest elevation in grid is 30 m; verify mesh and colliders include subterranean skirt < local ground
  let foundSkirtBelowGround = false;
  for (let b = 0; b < compiled.buildingCount; b++) {
    const wx = compiled.colliders[b * 6];
    const wz = compiled.colliders[b * 6 + 1];
    const hw = compiled.colliders[b * 6 + 2];
    const hd = compiled.colliders[b * 6 + 3];
    const baseY = compiled.colliders[b * 6 + 4];
    const topY = compiled.colliders[b * 6 + 5];

    assert.ok(Number.isFinite(wx) && Number.isFinite(wz));
    assert.ok(hw > 0.5 && hd > 0.5, `Collider half-extents must be positive: ${hw}, ${hd}`);
    assert.ok(topY > baseY + 5, `Collider topY (${topY}) must exceed baseY (${baseY})`);

    // Collider should lie within tile's world metric span
    assert.ok(Math.abs(wx - info.centerWx) < 400, `Collider wx too far from tile center`);
    assert.ok(Math.abs(wz - info.centerWz) < 400, `Collider wz too far from tile center`);

    // Check subterranean skirt vs local terrain
    const lon = info.centerLon + (wx - info.centerWx) / 91284.17129262601;
    const lat = info.centerLat - (wz - info.centerWz) / 110940.6404266756;
    const u = (lon - info.west) / (info.east - info.west);
    const v = (lat - info.south) / (info.north - info.south);
    const groundHere = sampleElevationGrid(elevGrid, u, v);
    assert.ok(
      baseY <= groundHere - SUBTERRANEAN_SKIRT_M + 0.05,
      `Building ${b} baseY (${baseY}) must have >= ${SUBTERRANEAN_SKIRT_M} m subterranean skirt below ground (${groundHere})`,
    );
    foundSkirtBelowGround = true;
  }
  assert.ok(foundSkirtBelowGround);
  assert.ok(minMeshY <= 52, `minMeshY should sit on sloped terrain + skirt, got ${minMeshY}`);
  assert.ok(maxMeshY > 120, `Shinjuku 3103 high-rise should exceed 120 m ASL, got ${maxMeshY}`);

  // 3. Validate optimal_bvmap layer naming compatibility (`BldA` + `vt_code`, `RdCL` + `vt_rnkwidth`)
  const optimalPbf = encodeSyntheticMvt([
    {
      name: 'BldA',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { vt_code: 3101 },
          geometry: [[[1200, 1200], [1500, 1200], [1500, 1500], [1200, 1500]]],
        },
      ],
    },
    {
      name: 'RdCL',
      extent: 4096,
      features: [
        {
          type: 2,
          properties: { vt_code: 2701, vt_rnkwidth: '13m-19.5m未満' },
          geometry: [[[500, 2000], [3500, 2000]]],
        },
      ],
    },
  ]);
  const compiledOpt = compileMvtVoxelTile(optimalPbf, tx, ty, 16, elevGrid, cbds);
  assert.equal(compiledOpt.buildingCount, 1);
  assert.ok(compiledOpt.ribbons.triangleCount > 0);

  // 4. Transferables are deduplicated ArrayBuffers
  const transferables = collectCompiledTileTransferables(compiled);
  assert.ok(transferables.length >= 6);
  assert.equal(new Set(transferables).size, transferables.length);
});

test('buildSkylineBatchMesh emits valid Tokyo towers, beacons, and OBB colliders', () => {
  const { towers } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const tokyoCenter = toLocal(35.6762, 139.73);
  const tokyoTowers = towers.filter((t) => {
    const lp = toLocal(t.lat, t.lon);
    return Math.hypot(lp.x - tokyoCenter.x, lp.z - tokyoCenter.z) <= 65_000;
  });
  assert.ok(tokyoTowers.length >= 60, `Expected >= 60 Greater Tokyo towers, got ${tokyoTowers.length}`);

  const batch = buildSkylineBatchMesh(tokyoTowers, tokyoCenter.x, tokyoCenter.z, () => 18);
  assert.equal(batch.towerCount, tokyoTowers.length);
  assert.ok(batch.mesh.triangleCount > tokyoTowers.length * 10);
  assert.ok(batch.beaconPositions.length >= 3 * 50, 'Tall Tokyo towers should have red aviation beacons');
  assert.equal(batch.colliders.length, tokyoTowers.length);

  for (let i = 0; i < batch.mesh.positions.length; i++) {
    assert.ok(Number.isFinite(batch.mesh.positions[i]));
  }
});

test('createNationwideCity skips Kansai, streams mocked MVT outside Kansai, registers colliders, pauses in fast flight, and cleans up', async () => {
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const shinjukuTile = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);

  const syntheticPbf = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { ftCode: 3102 },
          geometry: [[[1800, 1800], [2250, 1800], [2250, 2250], [1800, 2250]]],
        },
      ],
    },
  ]);

  const fetchedUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (s.endsWith(`/16/${shinjukuTile.x}/${shinjukuTile.y}.pbf`)) {
      return new Response(syntheticPbf, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const collider = createBuildingColliderWorld();
  const env = createEnv();
  const city = createNationwideCity(env, { collider });

  try {
    const originKyoto = { ox: 0, oz: 0, sx: 1, sy: 1 };
    // 1. Inside Kansai: stays completely dormant, zero fetches
    city.update(0, 120, 0, 0, -1, originKyoto, { maxCityTiles: 24 }, () => 45, false);
    assert.equal(fetchedUrls.length, 0, 'Must not fetch anything while camera stays inside Kansai');
    assert.deepEqual(city.getStats(), { skylineTowers: 0, residentCityTiles: 0, pendingCityTiles: 0 });

    // 2. Outside Kansai (Tokyo Shinjuku): preloadArea loads skyline + streams center tile + registers colliders
    const originTokyo = { ox: lpShinjuku.x, oz: lpShinjuku.z, sx: 1, sy: 1 };
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, () => 38, false);
    await city.preloadArea(lpShinjuku.x, lpShinjuku.z, 2000);
    // Run one update after preload to sync skyline & origin
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, () => 38, false);

    const stats = city.getStats();
    assert.ok(stats.skylineTowers >= 60, `Expected Greater Tokyo skyline towers, got ${stats.skylineTowers}`);
    assert.equal(stats.residentCityTiles, 1, `Expected 1 non-empty Shinjuku tile mounted, got ${stats.residentCityTiles}`);
    assert.ok(collider.sourceCount >= 2, `Expected skyline + tile collider sources registered, got ${collider.sourceCount}`);

    // Verify collider actually detects the mounted Shinjuku building roof!
    const tileInfo = tileBoundsInfo(shinjukuTile.x, shinjukuTile.y, 16);
    const roofY = collider.roofHeightAt(tileInfo.centerWx, tileInfo.centerWz, 30);
    assert.ok(roofY !== null && roofY > 45, `Expected collider roof hit in Shinjuku tile, got ${roofY}`);

    // 3. High-altitude fast-flight pause (aglM > 750 && fastFlight === true): does not dispatch new tiles
    const lpSapporo = toLocal(43.0686, 141.3508);
    const fetchesBeforeCruise = fetchedUrls.length;
    city.update(
      lpSapporo.x,
      1800,
      lpSapporo.z,
      0,
      -1,
      { ox: lpSapporo.x, oz: lpSapporo.z, sx: 1, sy: 1 },
      { maxCityTiles: 24 },
      () => 20,
      true,
    );
    assert.equal(fetchedUrls.length, fetchesBeforeCruise, 'High-altitude fast flight must pause new z16 fetches');
    assert.equal(city.getStats().residentCityTiles, 0, 'Far Tokyo tile should have been evicted on jump to Sapporo');
    // Only skyline source should remain after Tokyo MVT tile eviction
    assert.equal(collider.sourceCount, 1, 'Evicted tile collider source must be unregistered cleanly');
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
  }

  assert.equal(collider.sourceCount, 0, 'dispose() must unregister all collider sources');
  assert.deepEqual(city.getStats(), { skylineTowers: 0, residentCityTiles: 0, pendingCityTiles: 0 });
});

test('road and railway ribbon triangles have strictly +Y upward CCW geometric normals across all orientations', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const { x: tx, y: ty } = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);

  const pbfBytes = encodeSyntheticMvt([
    {
      name: 'road',
      extent: 4096,
      features: [
        // Eastbound, westbound, southbound, northbound, and diagonal roads
        { type: 2, properties: { ftCode: 2701, rnkWidth: 3 }, geometry: [[[300, 1000], [3700, 1000]]] },
        { type: 2, properties: { ftCode: 2701, rnkWidth: 2 }, geometry: [[[3700, 1500], [300, 1500]]] },
        { type: 2, properties: { ftCode: 2701, rnkWidth: 2 }, geometry: [[[1000, 300], [1000, 3700]]] },
        { type: 2, properties: { ftCode: 2701, rnkWidth: 1 }, geometry: [[[1500, 3700], [1500, 300]]] },
        { type: 2, properties: { ftCode: 2701, rnkWidth: 4 }, geometry: [[[400, 400], [3600, 3600]]] },
      ],
    },
    {
      name: 'railway',
      extent: 4096,
      features: [
        { type: 2, properties: { ftCode: 2801, railState: 0, snglDbl: 2 }, geometry: [[[3600, 500], [500, 3600]]] },
      ],
    },
  ]);

  const elevGrid = makeSlopedElevations(8, 25, 14, 19);
  const compiled = compileMvtVoxelTile(pbfBytes, tx, ty, 16, elevGrid, cbds);
  const { positions, indices, triangleCount } = compiled.ribbons;
  assert.ok(triangleCount >= 20, `Expected >= 20 ribbon triangles, got ${triangleCount}`);

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const e1x = positions[i1] - positions[i0];
    const e1z = positions[i1 + 2] - positions[i0 + 2];
    const e2x = positions[i2] - positions[i0];
    const e2z = positions[i2 + 2] - positions[i0 + 2];
    // Right-handed Y-up cross product ((v1 - v0) x (v2 - v0)).y = e1z * e2x - e1x * e2z
    const crossY = e1z * e2x - e1x * e2z;
    assert.ok(
      crossY > 0,
      `Ribbon triangle ${t} has inverted winding (cross.y = ${crossY}); must be strictly > 0 for FrontSide visibility from above`,
    );
  }
});

test('createExclusionMatcher excludes buildings inside landmark circles and runway OBBs while preserving neighbors in the same 500 m tile', async () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');

  // Use Tokyo Tower's z16 tile (~500 m across) so a real landmark sits right inside the tile
  const tokyoTower = NATIONWIDE_LANDMARK_SPECS.find((s) => s.id === 'tokyo-tower');
  assert.ok(tokyoTower, 'tokyo-tower spec must exist');
  const ttTile = worldToTileXY(tokyoTower.wx, tokyoTower.wz, 16);
  const info = tileBoundsInfo(ttTile.x, ttTile.y, 16);

  // Convert Tokyo Tower's exact world position to tile MVT coordinates (0..4096)
  const lonSpan = info.east - info.west;
  const latSpan = info.north - info.south;
  const toMvt = (lat, lon) => [
    Math.round(((lon - info.west) / lonSpan) * 4096),
    Math.round(((info.north - lat) / latSpan) * 4096),
  ];

  const [lmU, lmV] = toMvt(tokyoTower.lat, tokyoTower.lon);
  // Place a synthetic runway OBB in the SE quadrant of the same tile, well away from Tokyo Tower
  const rwyWx = info.centerWx + 150;
  const rwyWz = info.centerWz + 150;
  const rwyLon = info.centerLon + 150 / 91284.17129262601;
  const rwyLat = info.centerLat - 150 / 110940.6404266756;
  const [rwyU, rwyV] = toMvt(rwyLat, rwyLon);

  // Place a valid neighboring building in the NW corner of the same tile (outside both exclusions)
  const nbrU = Math.max(200, Math.min(800, lmU > 2048 ? 500 : 3500));
  const nbrV = Math.max(200, Math.min(800, lmV > 2048 ? 500 : 3500));

  const rectAt = (cu, cv, half = 90) => [
    [
      [cu - half, cv - half],
      [cu + half, cv - half],
      [cu + half, cv + half],
      [cu - half, cv + half],
    ],
  ];

  const pbfBytes = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        // 1. Overlaps Tokyo Tower circle -> MUST be excluded
        { type: 3, properties: { ftCode: 3102 }, geometry: rectAt(lmU, lmV) },
        // 2. Overlaps rotated runway OBB -> MUST be excluded
        { type: 3, properties: { ftCode: 3102 }, geometry: rectAt(rwyU, rwyV) },
        // 3. Neighboring building in the same 500 m tile -> MUST be preserved
        { type: 3, properties: { ftCode: 3102 }, geometry: rectAt(nbrU, nbrV) },
      ],
    },
  ]);

  // Construct serializable circle + 30-deg rotated OBB
  const angle = Math.PI / 6;
  const ux = Math.cos(angle);
  const uz = Math.sin(angle);
  const circles = [
    {
      wx: tokyoTower.wx,
      wz: tokyoTower.wz,
      rSq: tokyoTower.exclusionRadiusM * tokyoTower.exclusionRadiusM,
    },
  ];
  const obbs = [
    {
      cx: rwyWx,
      cz: rwyWz,
      ux,
      uz,
      rx: -uz,
      rz: ux,
      halfLen: 40,
      halfWidth: 20,
      aabbR: Math.hypot(40, 20),
    },
  ];
  const matcher = createExclusionMatcher(circles, obbs);

  // Direct matcher assertions
  assert.equal(matcher(tokyoTower.wx, tokyoTower.wz), true, 'Landmark center must be excluded');
  assert.equal(matcher(rwyWx + ux * 30, rwyWz + uz * 30), true, 'Point along runway OBB must be excluded');
  assert.equal(matcher(rwyWx - uz * 35, rwyWz + ux * 35), false, 'Point outside runway width must not be excluded');

  // Compile tile with matcher: 2 excluded, 1 neighbor preserved
  const elevGrid = makeSlopedElevations(8, 20, 0, 0);
  const compiled = compileMvtVoxelTile(pbfBytes, ttTile.x, ttTile.y, 16, elevGrid, cbds, {
    isExcluded: matcher,
  });
  assert.equal(compiled.buildingCount, 1, `Expected exactly 1 surviving neighbor building, got ${compiled.buildingCount}`);

  // Also verify createNationwideCity does NOT skip an entire 500 m tile even if tile center is excluded
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (s.endsWith(`/16/${ttTile.x}/${ttTile.y}.pbf`)) {
      return new Response(pbfBytes, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const collider = createBuildingColliderWorld();
  const env = createEnv();
  // Pass an isExcluded that excludes the tile center itself (simulating a landmark sitting on tile center)
  const centerCircleOnly = (wx, wz) => Math.hypot(wx - info.centerWx, wz - info.centerWz) <= 50;
  const city = createNationwideCity(env, { collider, isExcluded: centerCircleOnly });
  try {
    const origin = { ox: tokyoTower.wx, oz: tokyoTower.wz, sx: 1, sy: 1 };
    await city.preloadArea(tokyoTower.wx, tokyoTower.wz, 2000, () => 20);
    city.update(tokyoTower.wx, 120, tokyoTower.wz, 0, -1, origin, { maxCityTiles: 12 }, () => 20, false);

    assert.equal(
      city.getStats().residentCityTiles,
      1,
      '500 m tile must still mount when tile center touches a small exclusion zone',
    );
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
  }
});

test('createNationwideCity re-seats skyline batch and resident z16 tile Y + colliders when DEM arrives (0 m -> 42 m)', async () => {
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const { towers } = JSON.parse(skylineRaw);
  const lpShinjuku = toLocal(35.6896, 139.6917);
  const shinjukuTile = worldToTileXY(lpShinjuku.x, lpShinjuku.z, 16);
  const tileInfo = tileBoundsInfo(shinjukuTile.x, shinjukuTile.y, 16);

  // Pick a real surveyed skyline tower near Shinjuku to probe its collider roof elevation
  const nearTower = towers.find((t) => {
    const lp = toLocal(t.lat, t.lon);
    return Math.hypot(lp.x - lpShinjuku.x, lp.z - lpShinjuku.z) < 5_000;
  });
  assert.ok(nearTower, 'Expected at least one surveyed skyline tower within 5 km of Shinjuku');
  const nearTowerLp = toLocal(nearTower.lat, nearTower.lon);

  const syntheticPbf = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { ftCode: 3102 },
          geometry: [[[1800, 1800], [2250, 1800], [2250, 2250], [1800, 2250]]],
        },
      ],
    },
  ]);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (s.endsWith(`/16/${shinjukuTile.x}/${shinjukuTile.y}.pbf`)) {
      return new Response(syntheticPbf, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  let demElevation = 0;
  const dynamicGroundAt = () => demElevation;

  const collider = createBuildingColliderWorld();
  const env = createEnv();
  const city = createNationwideCity(env, { collider });

  try {
    const originTokyo = { ox: lpShinjuku.x, oz: lpShinjuku.z, sx: 1, sy: 1 };

    // Phase 1: DEM has NOT arrived yet (groundAt returns 0)
    await city.preloadArea(lpShinjuku.x, lpShinjuku.z, 2000, dynamicGroundAt);
    city.update(lpShinjuku.x, 150, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, dynamicGroundAt, false);

    assert.equal(city.getStats().residentCityTiles, 1);
    assert.ok(city.getStats().skylineTowers >= 60);

    const skylineGroup = city.group.getObjectByName('nationwide-skyline');
    const tilesGroup = city.group.getObjectByName('nationwide-mvt-tiles');
    assert.ok(skylineGroup && tilesGroup);
    assert.equal(tilesGroup.children.length, 1);
    const tileObj = tilesGroup.children[0];
    assert.equal(tileObj.position.y, 0);

    const skylineMeshBefore = skylineGroup.getObjectByName('nationwide-skyline-towers');
    assert.ok(skylineMeshBefore && skylineMeshBefore.geometry?.boundingBox);
    const skylineMinYBefore = skylineMeshBefore.geometry.boundingBox.min.y;
    const skylineMaxYBefore = skylineMeshBefore.geometry.boundingBox.max.y;

    const tileRoofBefore = collider.roofHeightAt(tileInfo.centerWx, tileInfo.centerWz, 30);
    const towerRoofBefore = collider.roofHeightAt(nearTowerLp.x, nearTowerLp.z, 20);
    assert.ok(tileRoofBefore !== null && tileRoofBefore > 10, `Expected tile roof at 0 m DEM, got ${tileRoofBefore}`);
    assert.ok(towerRoofBefore !== null && towerRoofBefore > 50, `Expected skyline tower roof at 0 m DEM, got ${towerRoofBefore}`);

    // Phase 2: Real DEM arrives -> elevation jumps from 0 m to 42 m!
    demElevation = 42;
    for (let f = 0; f < 16; f++) {
      // Also nudge floating origin slightly on frame 5 to confirm syncOriginPositions preserves yOffset
      const ox = f >= 5 ? lpShinjuku.x + 120 : lpShinjuku.x;
      city.update(lpShinjuku.x, 192, lpShinjuku.z, 0, -1, { ox, oz: lpShinjuku.z, sx: 1, sy: 1 }, { maxCityTiles: 12 }, dynamicGroundAt, false);
    }

    // Resident z16 tile group Y and collider must both be re-seated by +42 m
    assert.ok(
      Math.abs(tileObj.position.y - 42) < 0.05,
      `Expected resident tile group position.y === 42 after DEM arrival, got ${tileObj.position.y}`,
    );
    const tileRoofAfter = collider.roofHeightAt(tileInfo.centerWx, tileInfo.centerWz, 30);
    assert.ok(
      tileRoofAfter !== null && Math.abs((tileRoofAfter - tileRoofBefore) - 42) < 0.1,
      `Expected resident tile collider roof to shift by +42 m (before=${tileRoofBefore}, after=${tileRoofAfter})`,
    );

    // Skyline mesh geometry and OBB collider must both be rebuilt at +42 m
    const skylineMeshAfter = skylineGroup.getObjectByName('nationwide-skyline-towers');
    assert.ok(skylineMeshAfter && skylineMeshAfter.geometry?.boundingBox);
    assert.ok(
      Math.abs((skylineMeshAfter.geometry.boundingBox.min.y - skylineMinYBefore) - 42) < 0.1,
      `Expected skyline minY to rise by +42 m (before=${skylineMinYBefore}, after=${skylineMeshAfter.geometry.boundingBox.min.y})`,
    );
    assert.ok(
      Math.abs((skylineMeshAfter.geometry.boundingBox.max.y - skylineMaxYBefore) - 42) < 0.1,
      `Expected skyline maxY to rise by +42 m (before=${skylineMaxYBefore}, after=${skylineMeshAfter.geometry.boundingBox.max.y})`,
    );
    const towerRoofAfter = collider.roofHeightAt(nearTowerLp.x, nearTowerLp.z, 20);
    assert.ok(
      towerRoofAfter !== null && Math.abs((towerRoofAfter - towerRoofBefore) - 42) < 0.1,
      `Expected skyline tower collider roof to rise by +42 m (before=${towerRoofBefore}, after=${towerRoofAfter})`,
    );

    // Phase 3: Verify 15-frame throttled skyline re-seat works even with ZERO resident tiles
    demElevation = 68;
    const skylineMinYMid = skylineMeshAfter.geometry.boundingBox.min.y;
    for (let f = 0; f < 16; f++) {
      city.update(lpShinjuku.x, 220, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, dynamicGroundAt, false);
    }
    const skylineMeshFinal = skylineGroup.getObjectByName('nationwide-skyline-towers');
    assert.ok(skylineMeshFinal && skylineMeshFinal.geometry?.boundingBox);
    assert.ok(
      Math.abs((skylineMeshFinal.geometry.boundingBox.min.y - skylineMinYMid) - 26) < 0.1,
      `Expected skyline to re-seat on second DEM refinement (+26 m), got delta ${skylineMeshFinal.geometry.boundingBox.min.y - skylineMinYMid}`,
    );
    assert.ok(
      Math.abs(tileObj.position.y - 68) < 0.05,
      `Expected resident tile position.y === 68 after second DEM refinement, got ${tileObj.position.y}`,
    );
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
  }

  // Phase 4: Verify 15-frame throttled skyline re-seat when ZERO resident tiles exist (404 MVT)
  // AND verify worker init message carries serializable exclusionCircles & exclusionObbs.
  const postedInitMsgs = [];
  const origWorker = globalThis.Worker;
  globalThis.fetch = async (url) => {
    if (String(url).includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 404 });
  };
  globalThis.Worker = class MockWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      if (msg?.type === 'init') postedInitMsgs.push(msg);
      if (msg?.type === 'compile') {
        queueMicrotask(() => {
          this.onmessage?.({ data: { type: 'result', id: msg.id, x: msg.x, y: msg.y, zoom: msg.zoom, empty: true, tile: null } });
        });
      }
    }
    terminate() {}
  };

  let soloDem = 0;
  const soloGroundAt = () => soloDem;
  const soloCollider = createBuildingColliderWorld();
  const soloCity = createNationwideCity(env, { collider: soloCollider });
  try {
    const originTokyo = { ox: lpShinjuku.x, oz: lpShinjuku.z, sx: 1, sy: 1 };
    await soloCity.preloadArea(lpShinjuku.x, lpShinjuku.z, 1000, soloGroundAt);
    soloCity.update(lpShinjuku.x, 200, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, soloGroundAt, false);
    assert.equal(soloCity.getStats().residentCityTiles, 0);
    assert.ok(soloCity.getStats().skylineTowers >= 60);

    // Worker init message must include serializable landmark circles and airport runway OBBs
    assert.ok(postedInitMsgs.length > 0, 'Worker must receive init message');
    const lastInit = postedInitMsgs[postedInitMsgs.length - 1];
    assert.ok(Array.isArray(lastInit.exclusionCircles) && lastInit.exclusionCircles.length >= 10);
    assert.ok(Array.isArray(lastInit.exclusionObbs) && lastInit.exclusionObbs.length >= 10);

    const skylineGroup = soloCity.group.getObjectByName('nationwide-skyline');
    const mesh0 = skylineGroup.getObjectByName('nationwide-skyline-towers');
    const minY0 = mesh0.geometry.boundingBox.min.y;

    soloDem = 42;
    for (let f = 0; f < 16; f++) {
      soloCity.update(lpShinjuku.x, 242, lpShinjuku.z, 0, -1, originTokyo, { maxCityTiles: 12 }, soloGroundAt, false);
    }
    const mesh1 = skylineGroup.getObjectByName('nationwide-skyline-towers');
    assert.ok(
      Math.abs((mesh1.geometry.boundingBox.min.y - minY0) - 42) < 0.1,
      `Expected skyline-only re-seat of +42 m within 15 frames, got delta ${mesh1.geometry.boundingBox.min.y - minY0}`,
    );
  } finally {
    soloCity.dispose();
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  }
});
