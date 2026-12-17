import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {toLocal} from '../src/scripts/hero/geo.ts';
import {computeRiverTidalWeights, tidalWeight} from '../src/scripts/hero/osaka-tidal.ts';

test('Osaka river reaches turn to sea at their mouths and stay rivers inland', () => {
  const at = (lat, lon) => { const p = toLocal(lat, lon); return tidalWeight(p.x, p.z); };
  assert.equal(at(34.683, 135.418), 1, 'Yodo River mouth');
  assert.equal(at(34.597, 135.452), 1, 'Yamato River mouth');
  const juso = at(34.716, 135.482);
  assert.ok(juso > 0 && juso < 1, `the Yodo blends a few kilometres upstream (got ${juso})`);
  assert.equal(at(34.810, 135.650), 0, 'Hirakata keeps the river surface that joins the Uji-Yodo waterway');
  assert.equal(at(35.0036, 135.7595), 0, 'Kyoto rivers are untouched');
});

test('Seaward port channels and every Osaka Bay river mouth evaluate to 1.0', () => {
  const at = (lat, lon) => { const p = toLocal(lat, lon); return tidalWeight(p.x, p.z); };

  // Outer Osaka Port & Kobe reclaimed island channels (seaward side of inner shoreline)
  for (const [name, lat, lon] of [
    ['Yumeshima', 34.652, 135.382],
    ['Maishima', 34.663, 135.398],
    ['Sakishima / Cosmo Square', 34.636, 135.412],
    ['Port Island', 34.665, 135.215],
    ['Rokko Island', 34.688, 135.270],
  ]) {
    assert.equal(at(lat, lon), 1, `${name} seaward channel must be 1.0`);
  }

  // Coastal river mouths from Suma/Kobe to Izumisano/Sano
  for (const [name, lat, lon] of [
    ['Suma', 34.640, 135.115],
    ['Kobe Port / Meriken', 34.680, 135.190],
    ['Ashiya / Nishinomiya', 34.720, 135.324],
    ['Amagasaki / Mukogawa', 34.702, 135.363],
    ['Tempouzan / Ajigawa', 34.654, 135.432],
    ['Sakai Old Port', 34.581, 135.462],
    ['Ishizugawa', 34.560, 135.442],
    ['Takaishi / Hamadera', 34.530, 135.425],
    ['Izumiotsu / Otsugawa', 34.502, 135.396],
    ['Kishiwada / Harukigawa', 34.473, 135.376],
    ['Kaizuka / Tsudagawa', 34.445, 135.348],
    ['Izumisano / Sano', 34.415, 135.318],
  ]) {
    assert.equal(at(lat, lon), 1, `${name} mouth must be 1.0`);
  }
});

test('computeRiverTidalWeights blends bay proximity and guarantees 1.0 at every river-bay touch in osaka-water.bin', async () => {
  // Synthetic proximity check far inland from the shoreline: bay vertex boosts nearby river vertices
  const baySynth = new Float32Array([0, 0.35, 0]);
  const riverSynth = new Float32Array([
    0, 0.4, 0,
    1490, 0.4, 0,
    3000, 0.4, 0,
    4700, 0.4, 0,
  ]);
  const wSynth = computeRiverTidalWeights(riverSynth, baySynth);
  assert.equal(wSynth[0], 1, 'touching bay vertex returns 1.0');
  assert.equal(wSynth[1], 1, 'within 1500 m of bay vertex returns 1.0');
  assert.ok(wSynth[2] > 0 && wSynth[2] < 1, 'between 1500..4600 m fades smoothly');
  assert.equal(wSynth[3], 0, 'beyond 4600 m returns 0');

  // Verify against actual surveyed public/kyoto/kansai/osaka-water.bin Part 0 + Part 1
  const raw = await readFile(new URL('../public/kyoto/kansai/osaka-water.bin', import.meta.url));
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bayVerts = view.getUint32(0, true);
  const riverVerts = view.getUint32(4, true);

  let off = 8;
  const bayPositions = new Float32Array(bayVerts * 3);
  for (let i = 0; i < bayVerts; i++) {
    bayPositions[i * 3] = view.getFloat32(off, true);
    bayPositions[i * 3 + 1] = 0.35;
    bayPositions[i * 3 + 2] = view.getFloat32(off + 4, true);
    off += 8;
  }
  const riverPositions = new Float32Array(riverVerts * 3);
  for (let i = 0; i < riverVerts; i++) {
    riverPositions[i * 3] = view.getFloat32(off, true);
    riverPositions[i * 3 + 1] = 0.4;
    riverPositions[i * 3 + 2] = view.getFloat32(off + 4, true);
    off += 8;
  }

  const weights = computeRiverTidalWeights(riverPositions, bayPositions);
  assert.equal(weights.length, riverVerts);

  // Spatial grid of Part 0 bay triangles to find every Part 1 river vertex touching any bay polygon
  const cell = 1000;
  const triGrid = new Map();
  for (let t = 0; t + 2 < bayVerts; t += 3) {
    const x0 = bayPositions[t * 3], z0 = bayPositions[t * 3 + 2];
    const x1 = bayPositions[(t + 1) * 3], z1 = bayPositions[(t + 1) * 3 + 2];
    const x2 = bayPositions[(t + 2) * 3], z2 = bayPositions[(t + 2) * 3 + 2];
    const minGx = Math.floor(Math.min(x0, x1, x2) / cell);
    const maxGx = Math.floor(Math.max(x0, x1, x2) / cell);
    const minGz = Math.floor(Math.min(z0, z1, z2) / cell);
    const maxGz = Math.floor(Math.max(z0, z1, z2) / cell);
    for (let gx = minGx; gx <= maxGx; gx++) {
      for (let gz = minGz; gz <= maxGz; gz++) {
        const k = `${gx},${gz}`;
        let list = triGrid.get(k);
        if (!list) { list = []; triGrid.set(k, list); }
        list.push(t);
      }
    }
  }
  const ptSegDistSq = (px, pz, ax, az, bx, bz) => {
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
    const u = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
    return (px - ax - dx * u) ** 2 + (pz - az - dz * u) ** 2;
  };
  const ptInTri = (px, pz, ax, az, bx, bz, cx, cz) => {
    const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
    const d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
    const d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  };

  let touched = 0;
  let belowOne = 0;
  for (let i = 0; i < riverVerts; i++) {
    const x = riverPositions[i * 3], z = riverPositions[i * 3 + 2];
    const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
    let hitsBay = false;
    for (let dx = -1; dx <= 1 && !hitsBay; dx++) {
      for (let dz = -1; dz <= 1 && !hitsBay; dz++) {
        const tris = triGrid.get(`${gx + dx},${gz + dz}`);
        if (!tris) continue;
        for (const t of tris) {
          const x0 = bayPositions[t * 3], z0 = bayPositions[t * 3 + 2];
          const x1 = bayPositions[(t + 1) * 3], z1 = bayPositions[(t + 1) * 3 + 2];
          const x2 = bayPositions[(t + 2) * 3], z2 = bayPositions[(t + 2) * 3 + 2];
          if (
            ptInTri(x, z, x0, z0, x1, z1, x2, z2) ||
            ptSegDistSq(x, z, x0, z0, x1, z1) <= 25 * 25 ||
            ptSegDistSq(x, z, x1, z1, x2, z2) <= 25 * 25 ||
            ptSegDistSq(x, z, x2, z2, x0, z0) <= 25 * 25
          ) {
            hitsBay = true;
            break;
          }
        }
      }
    }
    if (hitsBay) {
      touched++;
      if (weights[i] !== 1) belowOne++;
    }
  }
  assert.ok(touched > 200, `expected hundreds of river-bay contact vertices, found ${touched}`);
  assert.equal(belowOne, 0, `${belowOne} / ${touched} river-bay contact vertices had aTidal !== 1.0`);
});
