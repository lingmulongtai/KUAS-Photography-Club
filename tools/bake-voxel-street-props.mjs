#!/usr/bin/env node
/**
 * Offline Pre-baker for Kyoto Street-Life Voxel Props (`tools/bake-voxel-street-props.mjs`).
 *
 * Loads Kyoto's static DEM (`terrain.json`, `terrain-far.bin`, `terrain-near.bin`),
 * tunnel-cut road/water lines (`lines.bin` + Kamo/Arashiyama water patches + `tunnels.json.gz`),
 * surveyed building footprints (`buildings.json` + `buildings.bin`), and Kamo bridge decks
 * (`createKamoChannel` + `buildVoxelBridges`), then runs the exact deterministic placement helper
 * (`computeVoxelStreetPropPlacements`) and writes gzipped `'VSP1'` binary output to:
 *   - `public/kyoto/voxel-street-props.vsp.gz`
 *
 * Usage:
 *   node tools/bake-voxel-street-props.mjs
 */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { loadBuildings } from '../src/scripts/hero/buildings-data.ts';
import { decodeElevationGrid } from '../src/scripts/hero/data.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { Grid, Heightfield } from '../src/scripts/hero/heightfield.ts';
import { createKamoChannel } from '../src/scripts/hero/kamo-channel.ts';
import { loadLines } from '../src/scripts/hero/lines-data.ts';
import { withoutTunnels } from '../src/scripts/hero/tunnels.ts';
import { buildVoxelBridges } from '../src/scripts/hero/voxel/voxel-bridges.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  STREET_PROP_KINDS,
  computeVoxelStreetPropPlacements,
  decodeVoxelStreetPropsVsp,
  encodeVoxelStreetPropsVsp,
} from '../src/scripts/hero/voxel/voxel-street-props.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const KYOTO_DIR = resolve(REPO_ROOT, 'public/kyoto');
const OUTPUT_PATH = resolve(KYOTO_DIR, 'voxel-street-props.vsp.gz');

const CENTRAL_KYOTO_HEIGHT_CHECKS = [
  { name: 'shijo-karasuma', ...toLocal(35.0036, 135.7595) },
  { name: 'kyoto-station', ...toLocal(34.9858, 135.7588) },
  { name: 'gion', ...toLocal(35.0036, 135.7752) },
  { name: 'kamo-north', ...toLocal(35.0160, 135.7715) },
];

async function loadKyotoGrid(gridMeta) {
  let bytes = new Uint8Array(await readFile(resolve(KYOTO_DIR, gridMeta.file)));
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = new Uint8Array(gunzipSync(bytes));
  }
  const h = await decodeElevationGrid(bytes, gridMeta.nx, gridMeta.nz);
  return new Grid(gridMeta, h);
}

async function loadKyotoHeightfield(terrainMeta) {
  const [far, near] = await Promise.all([
    loadKyotoGrid(terrainMeta.far),
    loadKyotoGrid(terrainMeta.near),
  ]);
  return new Heightfield(far, near);
}

function installLocalKyotoFetch() {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const clean = rawUrl.split('?')[0];
    const rel = clean.replace(/^\/?kyoto\//, '').replace(/^\//, '');
    const filePath = resolve(KYOTO_DIR, rel);
    const data = await readFile(filePath);
    return new Response(data, { status: 200 });
  };
  return () => {
    globalThis.fetch = origFetch;
  };
}

async function main() {
  const tStart = performance.now();
  const terrainMeta = JSON.parse(await readFile(resolve(KYOTO_DIR, 'terrain.json'), 'utf8'));
  const restoreFetch = installLocalKyotoFetch();

  let hf;
  let lines;
  let buildings;
  try {
    const waterFiles = [
      ...(terrainMeta.arashiyama ? [terrainMeta.arashiyama.water.file] : []),
      'water-kamo.json.gz',
    ];
    [hf, lines, buildings] = await Promise.all([
      loadKyotoHeightfield(terrainMeta),
      withoutTunnels(loadLines(waterFiles)),
      loadBuildings(),
    ]);
  } finally {
    restoreFetch();
  }

  const env = createEnv();
  const rig = new VoxelLightRig();
  const channel = createKamoChannel(lines, (x, z) => hf.height(x, z));
  const bridges = buildVoxelBridges(env, rig, hf, lines, channel);
  const roadHeight = (x, z, dx, dz) => bridges.deckAt(x, z, dx, dz);

  const tPlace0 = performance.now();
  const props = computeVoxelStreetPropPlacements(hf, lines, buildings, roadHeight);
  const placeMs = performance.now() - tPlace0;

  bridges.mesh.geometry.dispose();
  if (Array.isArray(bridges.mesh.material)) {
    for (const m of bridges.mesh.material) m.dispose();
  } else {
    bridges.mesh.material.dispose();
  }

  const heightCheck = CENTRAL_KYOTO_HEIGHT_CHECKS.map(({ x, z }) => ({
    x,
    z,
    y: hf.height(x, z),
  }));

  const rawBytes = encodeVoxelStreetPropsVsp({ heightCheck, props });
  assert.equal(String.fromCharCode(...rawBytes.subarray(0, 4)), 'VSP1', 'Expected VSP1 header magic');

  const gzBytes = new Uint8Array(gzipSync(rawBytes, { level: 9 }));
  await writeFile(OUTPUT_PATH, gzBytes);

  // Round-trip verification via the browser-safe decoder path.
  const tDec0 = performance.now();
  const decoded = await decodeVoxelStreetPropsVsp(gzBytes);
  const decodeMs = performance.now() - tDec0;

  assert.equal(decoded.heightCheck.length, heightCheck.length, 'heightCheck count mismatch');
  for (let i = 0; i < heightCheck.length; i++) {
    assert.ok(Math.abs(decoded.heightCheck[i].x - heightCheck[i].x) < 1e-3, `heightCheck[${i}].x`);
    assert.ok(Math.abs(decoded.heightCheck[i].z - heightCheck[i].z) < 1e-3, `heightCheck[${i}].z`);
    assert.ok(Math.abs(decoded.heightCheck[i].y - heightCheck[i].y) < 1e-3, `heightCheck[${i}].y`);
  }

  assert.equal(decoded.props.length, props.length, 'prop count mismatch');
  assert.ok(decoded.props.length > 5000, `Expected > 5,000 props, got ${decoded.props.length}`);

  const kindCounts = Object.fromEntries(STREET_PROP_KINDS.map((k) => [k, 0]));
  for (let i = 0; i < props.length; i++) {
    const src = props[i];
    const dst = decoded.props[i];
    assert.equal(dst.kind, src.kind, `prop[${i}].kind`);
    assert.ok(Math.abs(dst.x - src.x) < 1e-3, `prop[${i}].x`);
    assert.ok(Math.abs(dst.y - src.y) < 1e-3, `prop[${i}].y`);
    assert.ok(Math.abs(dst.z - src.z) < 1e-3, `prop[${i}].z`);
    let dYaw = Math.abs(dst.yaw - src.yaw);
    if (dYaw > Math.PI) dYaw = Math.abs(dYaw - Math.PI * 2);
    assert.ok(dYaw < 2e-4, `prop[${i}].yaw diff=${dYaw}`);
    assert.ok(Math.abs(dst.scale - src.scale) < 1e-4, `prop[${i}].scale`);
    kindCounts[dst.kind]++;
  }

  const totalSec = ((performance.now() - tStart) / 1000).toFixed(2);
  const breakdown = STREET_PROP_KINDS.map((k) => `${k}=${kindCounts[k]}`).join(' ');
  console.log(
    `[bake-voxel-street-props] ${(gzBytes.byteLength / 1024).toFixed(1)} KB gz (${(rawBytes.byteLength / 1024).toFixed(1)} KB raw) | ` +
      `${decoded.props.length.toLocaleString()} props (${breakdown}) | ` +
      `place ${placeMs.toFixed(0)} ms | round-trip decode ${decodeMs.toFixed(1)} ms | total ${totalSec} s`,
  );
}

await main();
