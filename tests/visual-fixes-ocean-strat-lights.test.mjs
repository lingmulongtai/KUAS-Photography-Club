import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  STRATOSPHERIC_EARTH_FRAGMENT_SHADER,
  computeStratosphericTileWindow,
  latToTileY,
  lonToTileX,
  mercYToLat,
} from '../src/scripts/hero/stratospheric-earth.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';
import {
  WATER_MASK_LAKE,
  WATER_MASK_LAND,
  WATER_MASK_SEA,
  classifyDemHeights,
} from '../src/scripts/hero/nationwide-dem-math.ts';
import { CLOUD_COLUMN_GLSL, CLOUD_COLUMN_LOOKUP_V2 } from '../src/scripts/hero/cloud-columns.ts';
import { buildSouthOverview, buildTiledOverview } from '../src/scripts/hero/south-overview.ts';
import { createEnv } from '../src/scripts/hero/env.ts';

test('classifyDemHeights keeps coastal port seawalls (5 m LiDAR dem5a) as WATER_MASK_SEA while preserving elevated lakes', () => {
  const size = 64;
  // Simulate Odaiba / Shibaura Pier 5 m LiDAR tile: open ocean NODATA bordered by 3.5 m seawalls + a few 0.0 m slipways
  const portGrid = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (x < 32) {
        portGrid[y * size + x] = Number.NaN;
      } else if (x === 32 && y < 6) {
        portGrid[y * size + x] = 0.0; // low slipway/tide pixels (p10 = 0.0 m)
      } else {
        portGrid[y * size + x] = 3.8; // concrete seawall (median = 3.8 m > 1.8 m!)
      }
    }
  }
  const portRes = classifyDemHeights(portGrid, size);
  assert.equal(portRes.waterMask[16 * size + 8], WATER_MASK_SEA, 'Coastal port bay must be WATER_MASK_SEA (255), never LAKE (128)');
  assert.equal(portRes.heights[16 * size + 8], 0, 'Coastal port bay water height must be 0.0 m');
  assert.equal(portRes.waterMask[16 * size + 48], WATER_MASK_LAND, 'Concrete pier stays WATER_MASK_LAND');

  // Elevated inland caldera lake (e.g. Lake Ashi 724.5 m) bordered by 725..750 m shoreline remains WATER_MASK_LAKE
  const lakeGrid = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - 32, y - 32);
      lakeGrid[y * size + x] = r <= 12 ? Number.NaN : 724.5 + (r - 12) * 1.5;
    }
  }
  const lakeRes = classifyDemHeights(lakeGrid, size);
  assert.equal(lakeRes.waterMask[32 * size + 32], WATER_MASK_LAKE, 'Elevated inland lake remains WATER_MASK_LAKE');
  assert.ok(lakeRes.heights[32 * size + 32] > 720, 'Elevated inland lake preserves high water elevation');
});

test('computeStratosphericTileWindow spans Japanese corridors crisply at z8/z7 with accurate Mercator math', () => {
  // Kyoto -> Tokyo Bay gets crisp z8 corridor (<= 36 tiles)
  const k2t = computeStratosphericTileWindow(35.0116, 135.7681, 35.6365, 139.7631);
  assert.equal(k2t.z, 8);
  assert.ok(k2t.cols * k2t.rows <= 36 && k2t.cols * k2t.rows >= 8, `expected crisp z8 corridor, got ${k2t.cols}x${k2t.rows}`);
  assert.ok(lonToTileX(135.7681, k2t.z) >= k2t.tx0 && lonToTileX(139.7631, k2t.z) <= k2t.tx1);
  assert.ok(latToTileY(35.6365, k2t.z) >= k2t.ty0 && latToTileY(35.0116, k2t.z) <= k2t.ty1);

  // Kyoto -> Sapporo (~900 km) & Kyoto -> Naha (~1200 km) drop cleanly to z7/z6/z5 while keeping <= 24 tiles
  const k2s = computeStratosphericTileWindow(35.0116, 135.7681, 43.0611, 141.3563);
  assert.ok(k2s.cols * k2s.rows <= 24, `Kyoto->Sapporo tiles ${k2s.cols}x${k2s.rows}`);
  const k2n = computeStratosphericTileWindow(35.0116, 135.7681, 26.2170, 127.7195);
  assert.ok(k2n.cols * k2n.rows <= 24, `Kyoto->Naha tiles ${k2n.cols}x${k2n.rows}`);

  // Mercator Y -> latitude round-trip accuracy
  const z = 8;
  const n = 1 << z;
  const ty = latToTileY(35.0036, z);
  const latN = mercYToLat(ty / n);
  const latS = mercYToLat((ty + 1) / n);
  assert.ok(latN >= 35.0036 && latS <= 35.0036, `tile latitude brackets Kyoto (${latS}..${latN})`);

  // Stratospheric Earth shader defines its own stratFadeHorizon, applies haze, cools rural night terrain, no discard
  assert.doesNotMatch(STRATOSPHERIC_EARTH_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.match(STRATOSPHERIC_EARTH_FRAGMENT_SHADER, /vec3 stratFadeHorizon\(/);
  assert.match(STRATOSPHERIC_EARTH_FRAGMENT_SHADER, /\bapplyHaze\(/);
  assert.match(STRATOSPHERIC_EARTH_FRAGMENT_SHADER, /vec3 landNight =/);
  assert.match(STRATOSPHERIC_EARTH_FRAGMENT_SHADER, /stratMetroWeight\(/);
});

test('ocean shader implements subpixel wave-slope variance, removes fake cloud blobs, and softens cirrus in planar reflection', () => {
  for (const fsSrc of [NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER]) {
    assert.match(fsSrc, /float slopeVar =/);
    assert.match(fsSrc, /vec2 effSlope = slope \+ hv \* \(slopeVar \/ \(viewElev \+ 1\.2 \* sig\)\);/);
    assert.match(fsSrc, /R1T5_A = mat2\(8\.0, -6\.0, 3\.0, 4\.0\)/);
    assert.match(fsSrc, /R2T13_A = mat2\(10\.0, -24\.0, 12\.0, 5\.0\)/);
    assert.doesNotMatch(fsSrc, /cMask \* 0\.4/);
  }
  const skySrc = fs.readFileSync(path.resolve('src/scripts/hero/sky.ts'), 'utf8');
  assert.match(skySrc, /mix\(skyWithCirrus, c, uReflectPass \* 0\.96\)/);
  const regSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  assert.doesNotMatch(regSrc, /cMask\*\.4/);
  assert.match(regSrc, /vec2 effSlope=slope\+hv\*\(slopeVar\/\(viewElev\+1\.2\*sig\)\);/);
  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');
  assert.doesNotMatch(nwCitySrc, /cMask \* 0\.40/);
  assert.match(nwCitySrc, /nationwide-water-v2/);
});

test('high-altitude clouds eliminate parallel roll stripes and extend seamlessly to 135 km horizon at cruise altitude', () => {
  assert.doesNotMatch(CLOUD_COLUMN_GLSL, /vec2\(2\.6,\s*7\.\)/);
  assert.match(CLOUD_COLUMN_GLSL, /vec2\(2\.7,\s*3\.5\)/);
  assert.match(CLOUD_COLUMN_LOOKUP_V2, /float bakedW = 0\.;/);
  const v2Src = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(v2Src, /float effFar = mix\(/);
  assert.match(v2Src, /135000\./);
  assert.match(v2Src, /float softMargin =/);
  const highSrc = fs.readFileSync(path.resolve('src/scripts/hero/high-clouds.ts'), 'utf8');
  assert.match(highSrc, /155000\./);
});

test('south-overview grounds positive-offset buildings with subterranean skirts while preserving exact roof elevation', async () => {
  const env = createEnv();
  const groundY = 42.0;
  // Positive offset = +7.5 m (real Tennozan slope value from buildings-south-lod.json.gz)
  const sample = [[-5081, 11737, 24, 14, 9.5, 0.4, 7.5]];
  const single = await buildSouthOverview(env, sample, () => groundY);
  const m = single.mesh.instanceMatrix.array;
  const centerY = m[13];
  const scaleY = m[5];
  const roofY = centerY + scaleY * 0.5;
  const baseY = centerY - scaleY * 0.5;
  assert.ok(Math.abs(roofY - (groundY + 7.5 + 9.5)) < 1e-3, `roofY preserved (${roofY})`);
  assert.ok(baseY <= groundY - 6.0 + 1e-3, `baseY grounded >= 6 m below terrain (${baseY} vs ${groundY})`);

  const tiled = await buildTiledOverview(env, sample, () => groundY);
  const tm = tiled.mesh.children[0].instanceMatrix.array;
  const tRoofY = tm[13] + tm[5] * 0.5;
  const tBaseY = tm[13] - tm[5] * 0.5;
  assert.ok(Math.abs(tRoofY - (groundY + 7.5 + 9.5)) < 1e-3, `tiled roofY preserved (${tRoofY})`);
  assert.ok(tBaseY <= groundY - 6.0 + 1e-3, `tiled baseY grounded >= 6 m below terrain (${tBaseY} vs ${groundY})`);
});

test('all streetlamps and regional/terrain night lights glow naturally from sunset with zero Cartesian dot grids or sheet seams', () => {
  const lightsSrc = fs.readFileSync(path.resolve('src/scripts/hero/lights.ts'), 'utf8');
  assert.match(lightsSrc, /float lampNight = smoothstep\(\.18, \.66, uCity\);/);
  const regCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-city.ts'), 'utf8');
  assert.match(regCitySrc, /float roadNight=smoothstep\(\.16,\.62,uCity\);/);
  assert.doesNotMatch(regCitySrc, /cell=p\/26\./);
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/terrain.ts'), 'utf8');
  assert.match(terrainSrc, /float nightRoadGate = smoothstep\(\.16, \.62, uCity\);/);
  assert.match(terrainSrc, /float nightGroundGate = smoothstep\(\.18, \.66, uCity\);/);
  const voxelTerrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  assert.match(voxelTerrainSrc, /STREET_LAMPS_GLSL/);
  assert.match(voxelTerrainSrc, /float nightRoadGate = smoothstep\(\.16, \.62, uCity\);/);
  assert.match(voxelTerrainSrc, /float nightGroundGate = smoothstep\(\.18, \.66, uCity\);/);
  assert.doesNotMatch(voxelTerrainSrc, /lampCell = p \/ 18\./);
  assert.doesNotMatch(voxelTerrainSrc, /oCell = p \/ 20\./);
  assert.doesNotMatch(voxelTerrainSrc, /p \/ 64\./);
  assert.doesNotMatch(voxelTerrainSrc, /p \/ 58\./);
  // Must NOT gate overview night lights on aerial orthophoto blue-cast (caused sharp sheet-edge seams)
  assert.doesNotMatch(voxelTerrainSrc, /float nonWater = 1\. - smoothstep\(\.014/);
  // Anisotropic grazing-aware footprint + energy-conserving dual-scale night tapestry prevent dark mid-bands
  assert.match(voxelTerrainSrc, /float fpAniso = mix\(min\(length\(dx\), length\(dy\)\), fwWorld, \.28\);/);
  assert.match(voxelTerrainSrc, /float roadRetain = mix\(max\(resolved, \.62\), resolved, hasOverview\);/);
  assert.match(voxelTerrainSrc, /float baseFill = mix\(\.15, \.055,/);
  assert.match(terrainSrc, /float fpAniso = mix\(min\(length\(dx\), length\(dy\)\), fp, \.28\);/);
  assert.match(terrainSrc, /float roadRetain = mix\(max\(resolved, \.62\), resolved, hasOverview\);/);
  assert.match(terrainSrc, /float baseFill = mix\(\.15, \.055,/);
  const homeSrc = fs.readFileSync(path.resolve('src/scripts/hero/home.ts'), 'utf8');
  assert.match(homeSrc, /is-strat-travel/);
  assert.match(homeSrc, /!stratActive/);
  // Nationwide trees harmonize with valley mist and alpine winter frost
  const livingSrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-living.ts'), 'utf8');
  assert.match(livingSrc, /VALLEY_MIST_GLSL/);
  assert.match(livingSrc, /applyValleyMist\(applyHaze\(lit, vec3\(0\.0\), vWorld\), vWorld\)/);
  assert.match(livingSrc, /float winterFrost =/);
});

test('scene.ts mounts tall South Kyoto skyline overview immediately without sparse low cottage crumbs', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  const loadOverviewIdx = sceneSrc.indexOf("async function loadOverview(area:'south'|'osaka'|'north'|'tamba')");
  assert.ok(loadOverviewIdx > 0);
  const southBlock = sceneSrc.slice(loadOverviewIdx, loadOverviewIdx + 1600);
  assert.doesNotMatch(southBlock, /await\s+ensureResidentSouth\s*\(/);
  assert.doesNotMatch(southBlock, /await\s+ensureResidentWest\s*\(/);
  assert.match(southBlock, /isTallOverviewSkyline/);
  assert.match(sceneSrc, /priorities\.otokuniTennozan === 'opening'[\s\S]{0,360}loadOverview\('south'\)/);
  assert.match(sceneSrc, /import\('\.\/stratospheric-earth'\)/);
});

test('unified view-driven streaming, 2-stage regional mount, middle-band 3D lamps, and crisp regional road SDF are wired', () => {
  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  const lightsSrc = fs.readFileSync(path.resolve('src/scripts/hero/lights.ts'), 'utf8');
  const roadsSrc = fs.readFileSync(path.resolve('src/scripts/hero/roads.ts'), 'utf8');
  const voxelTerrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/terrain.ts'), 'utf8');

  // View-driven unified queue & view-switch promotion (no unmanaged parallel warmDeferredSurveys loop)
  assert.match(sceneSrc, /planViewStreaming\(/);
  assert.match(sceneSrc, /promoteViewStreaming\?\.\(destination, destCenter\)/);
  assert.match(sceneSrc, /reprioritizePostOpenUpgrade\(/);
  assert.match(sceneSrc, /desktopMinRoad = coarse \|\| lite \|\| adaptiveQuality\.tier === 0 \? 0 : \(adaptiveQuality\.tier >= 2 \? 4096 : 2048\)/);
  assert.match(sceneSrc, /if \(basinLampsMesh\) basinLampsMesh\.visible = kyotoLampsVis;/);
  // Middle-band 3D streetlamps built from lines-basin-transport.bin outside BUILDINGS_BOX with active-region clipping
  assert.match(sceneSrc, /filterRoadLinesOutsideBox\(nextTransport, BUILDINGS_BOX\)/);
  assert.match(sceneSrc, /basinLamps\.setExcludeBox\(region\?\.box \?\? null\)/);
  assert.match(lightsSrc, /export function filterRoadLinesOutsideBox\(/);
  assert.match(lightsSrc, /uniform vec4 uExcludeBox;/);
  assert.match(lightsSrc, /uniform float uExcludeOn;/);
  // Regional road SDF uses uniform-flow textureGrad and terrain detailed mask follows uRoadBox
  assert.match(roadsSrc, /vec4 rf=textureGrad\(uRegionRoads,vec2\(ru\.x,1\.-ru\.y\),rdx,rdy\);/);
  assert.match(voxelTerrainSrc, /vec4 rf = textureGrad\(uRegionRoads, vec2\(ru\.x, 1\. - ru\.y\), rdx, rdy\);/);
  assert.match(voxelTerrainSrc, /float roadInset = boxInset\(uRoadBox, p\);/);
  assert.match(terrainSrc, /float roadInset = boxInset\(uRoadBox,p\);/);
});
