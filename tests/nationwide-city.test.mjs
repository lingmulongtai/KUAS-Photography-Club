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
import { createNationwideCity, sampleUrbanDensity } from '../src/scripts/hero/nationwide-city.ts';
import {
  HARBOR_LANES,
  NATIONWIDE_PARK_ZONES,
  SHINKANSEN_CORRIDORS,
  createNationwideLiving,
} from '../src/scripts/hero/nationwide-living.ts';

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
    const dormantStats = city.getStats();
    assert.equal(dormantStats.skylineTowers, 0);
    assert.equal(dormantStats.residentCityTiles, 0);
    assert.equal(dormantStats.pendingCityTiles, 0);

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
  const finalStats = city.getStats();
  assert.equal(finalStats.skylineTowers, 0);
  assert.equal(finalStats.residentCityTiles, 0);
  assert.equal(finalStats.pendingCityTiles, 0);
  assert.equal(finalStats.activeColliderSources, 0);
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

test('skyline-cores.json and buildSkylineBatchMesh emit iconic arch silhouettes (twin, spire, sail, crown) with Uint16 indices', () => {
  const { towers } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const byId = new Map(towers.map((t) => [t.id, t]));

  assert.equal(byId.get('tokyo-metro-gov-1')?.arch, 'twin');
  assert.equal(byId.get('ntt-docomo-yoyogi')?.arch, 'spire');
  assert.equal(byId.get('yokohama-grand-intercon')?.arch, 'sail');
  assert.equal(byId.get('roppongi-hills-mori')?.arch, 'crown');

  const tmGov = byId.get('tokyo-metro-gov-1');
  const docomo = byId.get('ntt-docomo-yoyogi');
  const intercon = byId.get('yokohama-grand-intercon');
  const roppongi = byId.get('roppongi-hills-mori');
  const boxTower = { ...roppongi, id: 'plain-box', arch: 'box' };

  const lpTwin = toLocal(tmGov.lat, tmGov.lon);
  const twinBatch = buildSkylineBatchMesh([tmGov], lpTwin.x, lpTwin.z, () => 20);
  // Twin towers emit 2 separate beacons (one on each twin peak) and more geometry than a plain box
  assert.equal(twinBatch.beaconPositions.length, 6, 'Twin tower must emit 2 rooftop aviation beacons');
  assert.ok(twinBatch.mesh.indices instanceof Uint16Array, 'Small skyline batch should pack Uint16Array directly');

  const lpSpire = toLocal(docomo.lat, docomo.lon);
  const spireBatch = buildSkylineBatchMesh([docomo], lpSpire.x, lpSpire.z, () => 20);
  let spireMaxY = -Infinity;
  for (let i = 1; i < spireBatch.mesh.positions.length; i += 3) {
    if (spireBatch.mesh.positions[i] > spireMaxY) spireMaxY = spireBatch.mesh.positions[i];
  }
  assert.ok(
    spireMaxY > 20 + docomo.h + 10,
    `Spire tower should extend antenna mast above nominal h (${20 + docomo.h}), got maxY=${spireMaxY}`,
  );

  const lpSail = toLocal(intercon.lat, intercon.lon);
  const sailBatch = buildSkylineBatchMesh([intercon], lpSail.x, lpSail.z, () => 5);
  assert.ok(sailBatch.mesh.triangleCount >= 40, 'Sail tower must emit multi-slice curved voxel geometry');

  const lpCrown = toLocal(roppongi.lat, roppongi.lon);
  const crownBatch = buildSkylineBatchMesh([roppongi], lpCrown.x, lpCrown.z, () => 15);
  const boxBatch = buildSkylineBatchMesh([boxTower], lpCrown.x, lpCrown.z, () => 15);
  assert.ok(
    crownBatch.mesh.triangleCount > boxBatch.mesh.triangleCount,
    'Crown silhouette should have richer waist+crown geometry than plain box',
  );
});

test('compileMvtVoxelTile parses waterarea / WA urban rivers into upward CCW Uint16 meshes and mounts river-only tiles', async () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const lpSkytree = toLocal(35.710063, 139.8107);
  const { x: tx, y: ty } = worldToTileXY(lpSkytree.x, lpSkytree.z, 16);

  // Synthetic Sumida River tile with `waterarea` polygon (including an island hole + tile-straddling edge)
  const riverPbf = encodeSyntheticMvt([
    {
      name: 'waterarea',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { ftCode: 5001 },
          geometry: [
            // Outer polygon extending slightly outside [0, 4096] to test Sutherland-Hodgman tile clip
            [[-100, 1200], [4200, 1200], [4200, 2900], [-100, 2900]],
            // Counter-wound island hole inside the river
            [[1800, 1800], [1800, 2200], [2300, 2200], [2300, 1800]],
          ],
        },
      ],
    },
  ]);

  const elevGrid = makeSlopedElevations(8, 4, 2, 3);
  const compiled = compileMvtVoxelTile(riverPbf, tx, ty, 16, elevGrid, cbds);
  assert.equal(compiled.buildingCount, 0);
  assert.ok(compiled.water.triangleCount >= 4, `Expected triangulated urban river mesh, got ${compiled.water.triangleCount} tris`);
  assert.ok(compiled.water.indices instanceof Uint16Array, 'Urban river indices should pack into Uint16Array');

  // Verify every river triangle has strictly +Y upward CCW winding and hugs local terrain
  const { positions, indices, triangleCount } = compiled.water;
  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const e1x = positions[i1] - positions[i0];
    const e1z = positions[i1 + 2] - positions[i0 + 2];
    const e2x = positions[i2] - positions[i0];
    const e2z = positions[i2 + 2] - positions[i0 + 2];
    const crossY = e1z * e2x - e1x * e2z;
    assert.ok(crossY > 0, `River triangle ${t} must face +Y upward, got crossY=${crossY}`);
    assert.ok(positions[i0 + 1] >= 4 && positions[i0 + 1] <= 10, `River elevation out of range: ${positions[i0 + 1]}`);
  }

  // Also test optimal_bvmap `WA` layer alias
  const waPbf = encodeSyntheticMvt([
    {
      name: 'WA',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { vt_code: 5001 },
          geometry: [[[600, 600], [3400, 600], [3400, 1800], [600, 1800]]],
        },
      ],
    },
  ]);
  const compiledWa = compileMvtVoxelTile(waPbf, tx, ty, 16, elevGrid, cbds);
  assert.ok(compiledWa.water.triangleCount >= 2, 'WA optimal_bvmap layer must produce river triangles');

  // Verify river-only tile mounts cleanly in createNationwideCity (not dropped as empty!)
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('skyline-cores.json')) return new Response(skylineRaw, { status: 200 });
    if (s.endsWith(`/16/${tx}/${ty}.pbf`)) return new Response(riverPbf, { status: 200 });
    return new Response(null, { status: 404 });
  };
  const city = createNationwideCity(createEnv());
  try {
    await city.preloadArea(lpSkytree.x, lpSkytree.z, 1500, () => 5);
    assert.equal(city.getStats().residentCityTiles, 1, 'River-only tile must mount instead of being treated as empty');
    const waterObj = city.group.getObjectByName('nationwide-tile-water');
    assert.ok(waterObj, 'Mounted river tile must contain nationwide-tile-water mesh');
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
  }
});

test('regional latitude roof palettes differentiate Okinawa (white concrete + terracotta), Hokkaido (colorful steep metal), and Honshu (dark kawara)', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));

  // Create a 4x4 grid of 16 ordinary 3101 houses so stochastic shares (e.g. Okinawa ~22% terracotta) always appear
  const houseFeatures = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const u0 = 400 + c * 850;
      const v0 = 400 + r * 850;
      houseFeatures.push({
        type: 3,
        properties: { ftCode: 3101 },
        geometry: [[[u0, v0], [u0 + 260, v0], [u0 + 260, v0 + 220], [u0, v0 + 220]]],
      });
    }
  }
  const pbf = encodeSyntheticMvt([{ name: 'building', extent: 4096, features: houseFeatures }]);
  const elev = makeSlopedElevations(4, 15, 0, 0);

  const compileAt = (lat, lon) => {
    const lp = toLocal(lat, lon);
    const { x, y } = worldToTileXY(lp.x, lp.z, 16);
    return compileMvtVoxelTile(pbf, x, y, 16, elev, cbds);
  };

  const inspectRoofs = (tile) => {
    const { colors, meta, vertexCount } = tile.buildings;
    let flatBrightCount = 0;
    let terracottaCount = 0;
    let colorfulChromaCount = 0;
    let darkRoofCount = 0;
    let totalRoofVerts = 0;
    for (let i = 0; i < vertexCount; i++) {
      const mw = meta[i * 4 + 3];
      if (mw >= -0.5) continue; // skip walls
      totalRoofVerts++;
      const r = colors[i * 3];
      const g = colors[i * 3 + 1];
      const b = colors[i * 3 + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (mw < -1.5 && mw > -2.5 && luma > 0.45) flatBrightCount++;
      if (mw > -1.5 && r > 0.30 && r > g * 2.0) terracottaCount++;
      if (mw > -1.5 && chroma > 0.08) colorfulChromaCount++;
      if (mw > -1.5 && luma < 0.12) darkRoofCount++;
    }
    return { flatBrightCount, terracottaCount, colorfulChromaCount, darkRoofCount, totalRoofVerts };
  };

  const okinawa = inspectRoofs(compileAt(26.22, 127.69));
  const hokkaido = inspectRoofs(compileAt(43.06, 141.35));
  const honshu = inspectRoofs(compileAt(35.69, 139.69));

  assert.ok(okinawa.flatBrightCount > 0, 'Okinawa 3101 houses must feature bright white concrete flat roofs');
  assert.ok(okinawa.terracottaCount > 0, 'Okinawa 3101 houses should include occasional terracotta red Ryukyu tiles');
  assert.ok(
    hokkaido.colorfulChromaCount > hokkaido.totalRoofVerts * 0.4,
    `Hokkaido 3101 houses must feature colorful steep metal roofs (${hokkaido.colorfulChromaCount}/${hokkaido.totalRoofVerts})`,
  );
  assert.ok(
    honshu.darkRoofCount > honshu.totalRoofVerts * 0.85,
    `Honshu 3101 houses must retain authentic dark kawara/slate roofs (${honshu.darkRoofCount}/${honshu.totalRoofVerts})`,
  );
});

test('ribbons separate road vs rail kinds, emit elevated viaduct fascia + piers, and extract major roadPaths', () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const lp = toLocal(35.6896, 139.6917);
  const { x: tx, y: ty } = worldToTileXY(lp.x, lp.z, 16);

  const pbf = encodeSyntheticMvt([
    {
      name: 'road',
      extent: 4096,
      features: [
        // Elevated expressway viaduct (motorway=1, ftCode=2703 bridge, width=22 m)
        { type: 2, properties: { ftCode: 2703, rnkWidth: 4, motorway: 1, lvOrder: 1 }, geometry: [[[200, 1200], [3800, 1200]]] },
        // Ground arterial road (width=15 m)
        { type: 2, properties: { ftCode: 2701, rnkWidth: 3 }, geometry: [[[200, 2200], [3800, 2200]]] },
        // Narrow alley (width=2.8 m -> must NOT enter roadPaths)
        { type: 2, properties: { ftCode: 2701, rnkWidth: 0 }, geometry: [[[200, 3200], [3800, 3200]]] },
      ],
    },
    {
      name: 'railway',
      extent: 4096,
      features: [
        // Elevated Shinkansen viaduct (railState=1)
        { type: 2, properties: { ftCode: 2801, railState: 1, snglDbl: 2 }, geometry: [[[1600, 200], [1600, 3800]]] },
      ],
    },
  ]);

  const elev = makeSlopedElevations(8, 20, 0, 0);
  const compiled = compileMvtVoxelTile(pbf, tx, ty, 16, elev, cbds);

  assert.ok(compiled.ribbons.indices instanceof Uint16Array, 'Ribbon indices should pack directly into Uint16Array');
  assert.equal(compiled.ribbons.kinds.length, compiled.ribbons.vertexCount);

  let roadVerts = 0;
  let railVerts = 0;
  let viaductVerts = 0;
  let sideNormals = 0;
  let minY = Infinity;
  for (let i = 0; i < compiled.ribbons.vertexCount; i++) {
    const k = compiled.ribbons.kinds[i];
    if (k === 0) roadVerts++;
    else if (k === 1) railVerts++;
    else if (k === 2) viaductVerts++;
    if (Math.abs(compiled.ribbons.normals[i * 3 + 1]) < 0.1) sideNormals++;
    const y = compiled.ribbons.positions[i * 3 + 1];
    if (y < minY) minY = y;
  }

  assert.ok(roadVerts > 0, 'Must emit kind=0 road deck vertices');
  assert.ok(railVerts > 0, 'Must emit kind=1 railway vertices (no road streetlights)');
  assert.ok(viaductVerts > 0 && sideNormals > 0, 'Elevated viaducts must emit kind=2 side fascia & support piers');
  assert.ok(minY < 19.0, `Viaduct piers must anchor below terrain (20 m), got minY=${minY}`);

  // Major road polylines extracted for nationwide-living.ts (motorway + arterial only, excluding narrow alley)
  assert.equal(compiled.roadPaths.pathCount, 2, `Expected 2 major road paths, got ${compiled.roadPaths.pathCount}`);
  assert.ok(compiled.roadPaths.points.length >= 12);
  assert.equal(compiled.roadPaths.spans.length, compiled.roadPaths.pathCount * 4);
});

test('createNationwideCity enforces frame-capped upload queue, Tier 0-1 worker cap, detailEye centering, sampleUrbanDensity, trimCaches, and prepareShaders', async () => {
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  const lpSkytree = toLocal(35.710063, 139.8107);
  const skyTile = worldToTileXY(lpSkytree.x, lpSkytree.z, 16);

  const syntheticPbf = encodeSyntheticMvt([
    {
      name: 'building',
      extent: 4096,
      features: [
        { type: 3, properties: { ftCode: 3102 }, geometry: [[[1600, 1600], [2300, 1600], [2300, 2300], [1600, 2300]]] },
      ],
    },
    {
      name: 'road',
      extent: 4096,
      features: [
        { type: 2, properties: { ftCode: 2701, rnkWidth: 3 }, geometry: [[[300, 2000], [3700, 2000]]] },
      ],
    },
  ]);

  const { cbds } = JSON.parse(skylineRaw);
  const workerInstances = [];
  const postedTrimMsgs = [];
  const postedInitMsgs = [];
  const origFetch = globalThis.fetch;
  const origWorker = globalThis.Worker;

  globalThis.fetch = async (url) => {
    if (String(url).includes('skyline-cores.json')) return new Response(skylineRaw, { status: 200 });
    return new Response(null, { status: 404 });
  };

  // Mock worker that compiles syntheticPbf synchronously via queueMicrotask
  globalThis.Worker = class MockCityWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      workerInstances.push(this);
    }
    postMessage(msg) {
      if (msg?.type === 'init') postedInitMsgs.push(msg);
      if (msg?.type === 'trim') postedTrimMsgs.push(msg);
      if (msg?.type === 'compile') {
        const compiled = compileMvtVoxelTile(
          syntheticPbf,
          msg.x,
          msg.y,
          msg.zoom,
          { n: msg.gridN, samples: msg.elevations },
          cbds,
        );
        queueMicrotask(() => {
          this.onmessage?.({
            data: { type: 'result', id: msg.id, x: msg.x, y: msg.y, zoom: msg.zoom, empty: false, tile: compiled },
          });
        });
      }
    }
    terminate() {}
  };

  const city = createNationwideCity(createEnv());
  try {
    // 1. Tier 0 mobile scenario: camera is 1,500 m south of Skytree (outside Tier 0's ~980 m radius!),
    //    while detailEye points directly at Tokyo Skytree!
    const camWx = lpSkytree.x;
    const camWz = lpSkytree.z + 1500;
    const origin = { ox: camWx, oz: camWz, sx: 1, sy: 1 };
    const tier0Budget = { tier: 0, maxCityTiles: 12, maxConcurrentIdle: 3, maxUploadsPerFrame: 1 };

    // Frame 1: dispatches up to 3 concurrent tiles centered on detailEye (Skytree!)
    city.update(camWx, 180, camWz, 0, -1, origin, tier0Budget, () => 6, false, lpSkytree.x, lpSkytree.z);
    // Let microtasks deliver all 3 compiled tiles simultaneously
    await new Promise((r) => setTimeout(r, 20));

    // Verify Tier 0 capped worker pool to 1 worker and configured compact blob cache limit (<= 64)
    assert.equal(workerInstances.length, 1, `Tier 0 must cap worker pool to 1 worker, got ${workerInstances.length}`);
    assert.ok(
      postedInitMsgs.some((m) => typeof m.maxBlobCacheEntries === 'number' && m.maxBlobCacheEntries <= 64),
      'Tier 0 must configure compact worker blob cache limit <= 64',
    );
    assert.ok(
      postedInitMsgs.some((m) => Array.isArray(m.exclusionCircles) && m.exclusionCircles.length > NATIONWIDE_LANDMARK_SPECS.length),
      'Worker init must propagate secondary landmark exclusionPoints circles (Rainbow Bridge / Fuji TV / Itsukushima Shrine)',
    );

    // Frame 2: Skyline rebuild happens after skyline-cores.json resolves OR first upload mounts;
    // verify resident tiles grow by AT MOST 1 per frame (frame-capped upload queue)!
    let prevResident = city.getStats().residentCityTiles;
    for (let f = 0; f < 5; f++) {
      city.update(camWx, 180, camWz, 0, -1, origin, tier0Budget, () => 6, false, lpSkytree.x, lpSkytree.z);
      await new Promise((r) => setTimeout(r, 5));
      const nowResident = city.getStats().residentCityTiles;
      assert.ok(
        nowResident - prevResident <= 1,
        `Tier 0 upload queue must commit <= 1 tile/frame (jumped ${prevResident} -> ${nowResident})`,
      );
      prevResident = nowResident;
    }

    assert.ok(prevResident >= 2, `Expected tiles mounted around Skytree detailEye, got ${prevResident}`);
    // Verify Skytree's exact z16 tile was loaded even though camera was 1.5 km away!
    const loadedSkytreeTile = city.group.getObjectByName(`nationwide-tile-16/${skyTile.x}/${skyTile.y}`);
    assert.ok(loadedSkytreeTile, 'Tier 0 mobile detailEye must load Skytree tile even when camera is 1.5 km away');

    // Verify getLoadedRoadPaths() returns extracted arterial polylines
    const roadPaths = city.getLoadedRoadPaths();
    assert.ok(roadPaths.length >= 1 && roadPaths[0].pathCount >= 1, 'getLoadedRoadPaths must expose mounted MVT road polylines');

    // Verify sampleUrbanDensity(wx, wz) returns high density in Shinjuku CBD and ~0 in remote ocean
    const lpShinjuku = toLocal(35.6896, 139.6917);
    const lpPacific = toLocal(31.0, 145.0);
    const dShinjuku = city.sampleUrbanDensity(lpShinjuku.x, lpShinjuku.z);
    const dModule = sampleUrbanDensity(lpShinjuku.x, lpShinjuku.z);
    const dOcean = city.sampleUrbanDensity(lpPacific.x, lpPacific.z);
    assert.ok(dShinjuku > 0.7 && dShinjuku <= 1.0, `Expected high Shinjuku CBD density (>0.7), got ${dShinjuku}`);
    assert.equal(dShinjuku, dModule, 'Named sampleUrbanDensity export should match active controller');
    assert.equal(dOcean, 0, `Expected 0 density in open ocean, got ${dOcean}`);

    // Verify prepareShaders calls renderer.compile cleanly
    let compiledCalls = 0;
    const mockRenderer = { compile: () => { compiledCalls++; } };
    city.prepareShaders(mockRenderer, {});
    assert.equal(compiledCalls, 1, 'prepareShaders must invoke renderer.compile');

    // Verify trimCaches sends { type: 'trim' } to worker
    city.trimCaches();
    assert.ok(postedTrimMsgs.length >= 1 && postedTrimMsgs[0].type === 'trim', 'trimCaches must post { type: "trim" } to worker');
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  }
});

test('createNationwideLiving renders traffic, Shinkansen, ships, and park trees within 4 draw calls, re-seats on DEM, scales by tier, and shuts down in Kansai', () => {
  assert.ok(SHINKANSEN_CORRIDORS.length >= 7, 'Should include Tokaido, Sanyo, Kyushu, and Tohoku Shinkansen corridors');
  assert.ok(HARBOR_LANES.length >= 10, 'Should include Tokyo Bay, Yokohama, Miyajima, Hakata, and Hakodate lanes');
  assert.ok(NATIONWIDE_PARK_ZONES.length >= 12, 'Should include major nationwide parks & foothills');

  const env = createEnv();
  let demElevation = 12;
  const dynamicGround = () => demElevation;
  const mockRoadTiles = [];

  const living = createNationwideLiving(env, dynamicGround, () => mockRoadTiles);
  try {
    // 1. Inside Kansai: completely inactive (0 draw calls, invisible)
    living.update(0.016, 0, 0, 3, true);
    assert.equal(living.group.visible, false);
    assert.deepEqual(living.getStats(), {
      trafficLights: 0,
      shinkansenCars: 0,
      ships: 0,
      trees: 0,
      activeDrawCalls: 0,
    });

    // 2. Tokyo Bay / Rainbow Bridge: all 4 living systems active within <= 4 draw calls!
    const lpRainbow = toLocal(35.6366, 139.7631);
    const originTokyo = { ox: lpRainbow.x, oz: lpRainbow.z, sx: 1, sy: 1 };
    living.update(0.016, lpRainbow.x, lpRainbow.z, 3, false, originTokyo);
    const tokyoTier3 = living.getStats();
    assert.equal(living.group.visible, true);
    assert.ok(tokyoTier3.activeDrawCalls >= 3 && tokyoTier3.activeDrawCalls <= 4, `Expected 3-4 draw calls in Tokyo Bay, got ${tokyoTier3.activeDrawCalls}`);
    assert.ok(tokyoTier3.trafficLights > 0, 'Guaranteed Rainbow Bridge deck traffic must run even before MVT arrives');
    assert.ok(tokyoTier3.shinkansenCars > 0, 'Tokyo/Tohoku Shinkansen corridors must activate within 35 km');
    assert.ok(tokyoTier3.ships > 0, 'Tokyo Bay ferries & ships must activate within 35 km');
    assert.ok(tokyoTier3.trees > 0, 'Tokyo parks must populate nearby 3D trees');

    // Tier 0 scaling reduces density cleanly
    living.update(0.016, lpRainbow.x, lpRainbow.z, 0, false, originTokyo);
    const tokyoTier0 = living.getStats();
    assert.ok(tokyoTier0.trees < tokyoTier3.trees, `Tier 0 tree count (${tokyoTier0.trees}) must be lower than Tier 3 (${tokyoTier3.trees})`);
    assert.ok(tokyoTier0.ships <= tokyoTier3.ships, 'Tier 0 ship count must not exceed Tier 3');

    // Live MVT road path ingestion lifts traffic count cleanly
    mockRoadTiles.push({
      key: '16/58214/25812',
      centerWx: lpRainbow.x,
      centerWz: lpRainbow.z,
      yOffset: 0,
      points: new Float32Array([-200, 14, 0, 0, 14, 0, 200, 14, 0]),
      spans: new Float32Array([0, 3, 18, 1]),
      pathCount: 1,
    });
    living.update(0.5, lpRainbow.x, lpRainbow.z, 3, false, originTokyo);
    assert.ok(living.getStats().trafficLights >= tokyoTier3.trafficLights);

    // 3. Dynamic DEM re-seating of park trees (12 m -> 57 m)
    const treeMesh = living.group.getObjectByName('nationwide-living-trees');
    assert.ok(treeMesh, 'Must expose nationwide-living-trees mesh');
    const posAttr = treeMesh.geometry.getAttribute('iPos');
    const treeYBefore = posAttr.getY(0);
    demElevation = 57;
    living.update(0.016, lpRainbow.x, lpRainbow.z, 3, false, originTokyo);
    const treeYAfter = posAttr.getY(0);
    assert.ok(
      Math.abs((treeYAfter - treeYBefore) - 45) < 0.2,
      `Park trees must re-seat +45 m when DEM sharpens (before=${treeYBefore}, after=${treeYAfter})`,
    );

    // 4. Miyajima Ferry Channel: ferries + Hiroshima Sanyo Shinkansen + Mt. Misen park trees!
    const lpMiyajima = toLocal(34.303, 132.318);
    living.update(0.016, lpMiyajima.x, lpMiyajima.z, 2, false, { ox: lpMiyajima.x, oz: lpMiyajima.z, sx: 1, sy: 1 });
    const miyaStats = living.getStats();
    assert.ok(miyaStats.ships > 0, 'Miyajima Ferry Channel must mount ferries');
    assert.ok(miyaStats.shinkansenCars > 0, 'Hiroshima Sanyo Shinkansen must activate near Miyajima');
    assert.ok(miyaStats.trees > 0, 'Mt. Misen / Momijidani park trees must activate at Miyajima');

    // 5. Okinawa Shuri hills: Okinawa palm trees active, zero Shinkansen!
    const lpShuri = toLocal(26.217, 127.719);
    living.update(0.016, lpShuri.x, lpShuri.z, 2, false, { ox: lpShuri.x, oz: lpShuri.z, sx: 1, sy: 1 });
    const okiStats = living.getStats();
    assert.equal(okiStats.shinkansenCars, 0, 'Okinawa has no Shinkansen corridors');
    assert.ok(okiStats.trees > 0, 'Shuri Castle hills must mount Okinawa palm trees');

    // 6. Sapporo: Hokkaido conifer trees & nearby Otaru Harbor cruise (32 km NW) active, zero Shinkansen!
    const lpSapporo = toLocal(43.061, 141.354);
    living.update(0.016, lpSapporo.x, lpSapporo.z, 2, false, { ox: lpSapporo.x, oz: lpSapporo.z, sx: 1, sy: 1 });
    const sapStats = living.getStats();
    assert.equal(sapStats.shinkansenCars, 0, 'Sapporo is outside Tohoku/Tokaido 35 km radius');
    assert.ok(sapStats.ships > 0, 'Sapporo activates nearby Otaru Harbor cruise within 35 km');
    assert.ok(sapStats.trees > 0, 'Odori & Maruyama Hokkaido conifer trees must activate in Sapporo');

    // 6b. Inland Matsumoto: zero coastal ships & zero Tokaido/Tohoku Shinkansen within 35 km
    const lpMatsumoto = toLocal(36.2387, 137.9689);
    living.update(0.016, lpMatsumoto.x, lpMatsumoto.z, 2, false, { ox: lpMatsumoto.x, oz: lpMatsumoto.z, sx: 1, sy: 1 });
    const matsuStats = living.getStats();
    assert.equal(matsuStats.shinkansenCars, 0, 'Matsumoto is outside Shinkansen 35 km radius');
    assert.equal(matsuStats.ships, 0, 'Landlocked Matsumoto is outside all coastal harbor 35 km radii');
    assert.ok(matsuStats.trees > 0, 'Matsumoto Alps foothills grove must activate');

    // 7. Return to Kansai: cleanly disables all draw calls
    living.update(0.016, 0, 0, 2, true);
    assert.equal(living.group.visible, false);
    assert.equal(living.getStats().activeDrawCalls, 0);

    // 8. prepareShaders compiles all 4 living materials cleanly
    let compileCount = 0;
    living.prepareShaders({ compile: () => { compileCount++; } }, {});
    assert.equal(compileCount, 1);
  } finally {
    living.dispose();
  }
});

test('coastal MVT waterarea clamps flat at sea level across steep island hills and stays pinned during hillside tile reseating', async () => {
  const { cbds } = JSON.parse(fs.readFileSync(SKYLINE_JSON_PATH, 'utf8'));
  const lpMiyajima = toLocal(34.2978, 132.3181);
  const { x: tx, y: ty } = worldToTileXY(lpMiyajima.x, lpMiyajima.z, 16);

  // Synthetic coastal waterarea whose FIRST corner starts uphill on the steep shoreline (u=3600, +24 m)
  // while extending out into sea (u=0, 0 m), ensuring min-vertex sampling never floats sea meshes onto hills.
  const waterPbf = encodeSyntheticMvt([
    {
      name: 'waterarea',
      extent: 4096,
      features: [
        {
          type: 3,
          properties: { ftCode: 5000 },
          geometry: [[[3600, 400], [3600, 3600], [0, 3600], [0, 400], [3600, 400]]],
        },
      ],
    },
  ]);

  const steepCoastElev = makeSlopedElevations(8, 0, 24, 0);
  const compiled = compileMvtVoxelTile(waterPbf, tx, ty, 16, steepCoastElev, cbds);
  assert.ok(compiled.water.triangleCount >= 2, 'Coastal waterarea must compile triangles');
  const pos = compiled.water.positions;
  for (let i = 1; i < pos.length; i += 3) {
    assert.ok(
      Math.abs(pos[i] - 0.16) < 0.02,
      `Coastal sea-level waterarea vertex must clamp flat at 0.16 m instead of climbing hills (got ${pos[i]})`,
    );
  }

  // Verify reseatResidentTile keeps sea-level waterMesh pinned at ~0.16 m even when:
  // (a) vertex 0 of the polygon is uphill (+24 m) and (b) tile compiles pre-DEM (0 m) before hillside sharpens
  const skylineRaw = fs.readFileSync(SKYLINE_JSON_PATH, 'utf8');
  let hillCenterY = 0;
  const info = tileBoundsInfo(tx, ty, 16);
  const mockGroundAt = (wx, _wz) => (wx > info.centerWx - 40 ? hillCenterY : 0);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('skyline-cores.json')) {
      return new Response(skylineRaw, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (s.endsWith(`/16/${tx}/${ty}.pbf`)) {
      return new Response(waterPbf, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const city = createNationwideCity(createEnv(), {});
  try {
    const origin = { ox: info.centerWx, oz: info.centerWz, sx: 1, sy: 1 };
    await city.preloadArea(info.centerWx, info.centerWz, 1200, mockGroundAt);
    city.update(info.centerWx, 80, info.centerWz, 0, -1, origin, { maxCityTiles: 12 }, mockGroundAt, false);

    // Steep island hillside (including vertex 0 at u=3600) jumps +24 m while bay stays at 0 m
    hillCenterY = 24;
    city.update(info.centerWx, 80, info.centerWz, 0, -1, origin, { maxCityTiles: 12 }, mockGroundAt, false);

    let foundWater = null;
    city.group.traverse((obj) => {
      if (obj.name === 'nationwide-tile-water') foundWater = obj;
    });
    assert.ok(foundWater, 'Must mount nationwide-tile-water mesh');
    const tileGroupY = foundWater.parent.position.y;
    const waterWorldOffsetY = tileGroupY + foundWater.position.y;
    assert.ok(
      Math.abs(tileGroupY - 24) < 0.05,
      `Tile group itself should reseat to hillside center +24 m (got ${tileGroupY})`,
    );
    assert.ok(
      Math.abs(waterWorldOffsetY) < 0.05,
      `Sea-level waterMesh world Y offset must stay pinned at 0 m despite uphill vertex 0 + hillside jump (got ${waterWorldOffsetY})`,
    );
  } finally {
    city.dispose();
    globalThis.fetch = origFetch;
  }
});
