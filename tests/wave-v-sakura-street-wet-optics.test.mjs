import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import * as THREE from 'three';

import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import { VALLEY_MIST_GLSL } from '../src/scripts/hero/valley-mist-glsl.ts';
import { WET_ROAD_GLSL } from '../src/scripts/hero/wet-road-glsl.ts';
import { VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS } from '../src/scripts/hero/voxel/voxel-buildings.ts';
import {
  buildKyotoSakuraGionDetails,
  GION_ANDON_SPOTS,
  GION_PROPS_FS,
  GION_PROPS_VS,
  SAKURA_CANOPY_FS,
  SAKURA_CANOPY_VS,
  sakuraGionBudgetForTier,
  SHIRAKAWA_CANAL_CHERRIES,
  TEAHOUSE_WAGASA_SPOTS,
  VERMILION_BRIDGE_RAILS,
} from '../src/scripts/hero/kyoto-sakura-gion-details.ts';

function extractDeclaredUniforms(glsl) {
  const names = new Set();
  for (const m of glsl.matchAll(/\buniform\s+(?:highp|mediump|lowp\s+)?\w+\s+(\w+)\s*(?:\[\s*\d+\s*\])?\s*;/g)) {
    names.add(m[1]);
  }
  return names;
}

function assertApplyHaze3Args(glsl, label) {
  const body = glsl.slice(glsl.indexOf('void main()'));
  let idx = 0;
  let found = 0;
  while ((idx = body.indexOf('applyHaze(', idx)) !== -1) {
    found++;
    let i = idx + 'applyHaze('.length;
    let depth = 1;
    let commas = 0;
    const start = i;
    while (i < body.length && depth > 0) {
      const ch = body[i++];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 1) commas++;
    }
    assert.equal(commas, 2, `${label}: applyHaze(${body.slice(start, i - 1)}) must take 3 arguments`);
    idx = i;
  }
  assert.ok(found >= 1, `${label}: main() must call applyHaze`);
}

test('Wave V wet-road vertical canyon & storefront reflections stay 2048m-periodic, Early-Z/dFdx-free, and dry-early-out', () => {
  assert.match(WET_ROAD_GLSL, /if \(wet <= 0\.004\) return litCol;/);
  assert.match(WET_ROAD_GLSL, /float canyonGraz =/);
  assert.match(WET_ROAD_GLSL, /vec3 storeColor =/);
  assert.match(WET_ROAD_GLSL, /float localNight =/);
  assert.doesNotMatch(WET_ROAD_GLSL, /\bdiscard\s*;|\bdFdx\b|\bdFdy\b|\bfwidth\b/);
  // Zero inverted numeric smoothstep(a, b, x)
  for (const m of WET_ROAD_GLSL.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
    assert.ok(Number(m[1]) < Number(m[2]), `inverted smoothstep(${m[1]}, ${m[2]}) in WET_ROAD_GLSL`);
  }
  // 2048.0 m floating-origin wrap divisibility: bayCoord.x (+256) and bayCoord.y (+-64) must divide period cleanly
  assert.match(WET_ROAD_GLSL, /wetPeriodicNoise\(bayCoord \+ rip \* 4\.0,\s*64\.0\)/);
  assert.equal((2048 * 0.125) % 64, 0);
  assert.equal((2048 * 0.03125) % 64, 0);
});

test('Wave V buildings: curtain-wall per-pane normal wobble and Nyquist-safe commercial terrace cove keep Early-Z pure and linear HDR intact', () => {
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/);
  for (const fsSrc of [VOXEL_BUILDING_STEADY_FS, VOXEL_BUILDING_FS]) {
    assert.match(fsSrc, /float paneWobbleSeed = 0\.;/);
    assert.match(fsSrc, /vec3 nRefl = n;/);
    assert.match(fsSrc, /float coveFade = \(1\. - smoothstep\(\.04, \.12, fwB\.y\)\) \* \(1\. - winMask\);/);
    assert.match(fsSrc, /float terraceCove =/);
    assert.match(fsSrc, /1\.06 \* roomLum \* roomBright/);
  }
});

test('Wave V Kyoto spring terrain dappled light, fallen petals, and water Hanaikada stay 0-draw-call, valid GLSL, and bloom-safe', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-terrain.ts'), 'utf8');
  const waterSrc = fs.readFileSync(path.resolve('src/scripts/hero/water.ts'), 'utf8');

  const sakStart = terrainSrc.indexOf('if (uSpring > .05 && dist < 260.');
  assert.ok(sakStart > 0, 'sakura dappled light block must exist in voxel-terrain.ts');
  const sakBlock = terrainSrc.slice(sakStart, sakStart + 3400);
  assert.doesNotMatch(sakBlock, /\bp\.z\b/, 'vec2 p in voxel-terrain.ts must use p.y, never p.z');
  assert.doesNotMatch(sakBlock, /\bdiscard\s*;/, 'sakura dappled light block must keep Early-Z pure');
  assert.match(sakBlock, /float narrowEdge =/);
  assert.match(sakBlock, /float pLuma =/);

  const hanaStart = waterSrc.indexOf('if (uSpring > .14 && !lake && distToCam < 380.)');
  assert.ok(hanaStart > 0, 'Hanaikada block must exist in water.ts');
  const hanaBlock = waterSrc.slice(hanaStart, hanaStart + 1400);
  assert.doesNotMatch(hanaBlock, /\bdiscard\s*;/);
  assert.match(hanaBlock, /float hanaNyquist =/);
  assert.match(hanaBlock, /\(1\. - vTidal\)/);
  assert.match(hanaBlock, /vec2 geoAlong = river \? vec2\(dot\(vGeo, axis\)/);
  assert.match(hanaBlock, /float hLuma =/);
});

test('Wave V Sakura canopy & Gion props: real createEnv() GLSL contracts, per-prop aAnchor culling, spring/snow/tier gating, and reflection safety', () => {
  const env = createEnv();
  const envKeys = new Set(Object.keys(env));
  const envAndMistDeclared = new Set([
    ...extractDeclaredUniforms(ENV_GLSL),
    ...extractDeclaredUniforms(VALLEY_MIST_GLSL),
  ]);

  assert.match(SAKURA_CANOPY_VS, /modelMatrix\s*\*\s*vec4\(aTreePose\.xyz,\s*1\.0\)/);
  assert.match(SAKURA_CANOPY_VS, /mod\(uTime,\s*6283\.1853\)/);
  assert.match(GION_PROPS_VS, /attribute vec3 aAnchor;/);
  assert.match(GION_PROPS_VS, /vec3 anchorW = \(modelMatrix \* vec4\(aAnchor,\s*1\.0\)\)\.xyz;/);
  assert.match(GION_PROPS_VS, /float d = length\(anchorW - cameraPosition\);/);
  assertApplyHaze3Args(SAKURA_CANOPY_FS, 'SAKURA_CANOPY_FS');
  assertApplyHaze3Args(GION_PROPS_FS, 'GION_PROPS_FS');

  for (const [label, glsl, extra] of [
    ['SAKURA_CANOPY_VS', SAKURA_CANOPY_VS, ['uCanopyMaxDist']],
    ['SAKURA_CANOPY_FS', SAKURA_CANOPY_FS, []],
    ['GION_PROPS_VS', GION_PROPS_VS, ['uPropsMaxDist']],
    ['GION_PROPS_FS', GION_PROPS_FS, []],
  ]) {
    assert.doesNotMatch(glsl, /\buSkyCol\b|\buGroundCol\b/);
    for (const name of extractDeclaredUniforms(glsl)) {
      if (extra.includes(name)) continue;
      assert.ok(envKeys.has(name) || envAndMistDeclared.has(name), `${label} undeclared uniform ${name}`);
    }
  }

  const b0 = sakuraGionBudgetForTier(0);
  const b2 = sakuraGionBudgetForTier(2);
  assert.equal(b0.canopyClusters, 0);
  assert.equal(b0.propsEnabled, false);
  assert.ok(b2.canopyClusters > 0 && b2.propsEnabled);

  env.uSpring.value = 0.0;
  const hf = { height: () => 45 };
  const sampleCherries = Array.from({ length: 30 }, (_, i) => ({ x: 1040, y: 45, z: -300 - i * 14 }));
  const sg = buildKyotoSakuraGionDetails(env, hf, { tier: 2, cherryTrees: sampleCherries });
  assert.ok(sg.canopyCount >= 30);
  assert.ok(sg.propCount >= 25);

  const canopy = sg.group.getObjectByName('kyoto-sakura-canopy-mesh');
  const props = sg.group.getObjectByName('kyoto-gion-props-mesh');
  assert.ok(props.geometry.getAttribute('aAnchor'), 'props geometry must provide per-prop aAnchor attribute');
  assert.equal(
    props.geometry.getAttribute('aAnchor').count,
    props.geometry.getAttribute('position').count,
    'aAnchor count must match position count',
  );
  assert.equal(canopy.visible, false, 'non-spring hides close-range sakura canopies (0 draw calls)');
  assert.equal(props.visible, true, 'Gion wooden Andon / teahouse props visible year-round');

  // Peak spring reveals close-range blossom clusters; heavy snow hides them
  env.uSpring.value = 0.9;
  sg.update(new THREE.Vector3(1040, 48, -320));
  assert.equal(canopy.visible, true);

  env.uSnow.value = 0.85;
  sg.update(new THREE.Vector3(1040, 48, -320));
  assert.equal(canopy.visible, false, 'heavy snow hides close-range sakura canopies');
  env.uSnow.value = 0.0;

  // Reflection-safe user toggle
  sg.setUserVisible(false);
  assert.equal(sg.group.visible, true, 'root group.visible stays owned by reflection pass');
  assert.equal(canopy.visible, false);
  assert.equal(props.visible, false);

  sg.setUserVisible(true);
  sg.setQualityTier(0);
  assert.equal(canopy.visible, false);
  assert.equal(props.visible, false);
  sg.dispose();

  // Edge cases: isBlocked blocks all props including railings; empty cherryTrees & NaN heights do not throw
  const blocked = buildKyotoSakuraGionDetails(env, { height: () => Number.NaN }, {
    tier: 2,
    cherryTrees: [],
    isBlocked: () => true,
  });
  assert.equal(blocked.canopyCount, 0);
  assert.equal(blocked.propCount, 0);
  assert.equal(blocked.group.getObjectByName('kyoto-sakura-canopy-mesh').visible, false);
  assert.equal(blocked.group.getObjectByName('kyoto-gion-props-mesh').visible, false);
  blocked.dispose();
});

test('Wave V curated Gion / Shirakawa / Philosopher Path props stay clear of real Kyoto buildings, water & driving lanes', () => {
  const bldgBinPath = path.resolve('public/kyoto/buildings.bin');
  const bldgJsonPath = path.resolve('public/kyoto/buildings.json');
  const linesBinPath = path.resolve('public/kyoto/lines.bin');
  if (!fs.existsSync(bldgBinPath) || !fs.existsSync(linesBinPath)) return;

  const readBin = (p) => {
    const b = fs.readFileSync(p);
    return b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b) : b;
  };
  const BUILDINGS_BOX = [-9000, -7000, 4600, 6200];
  const ROAD_WIDTH = [3, 4.5, 9, 16, 24];

  const meta = JSON.parse(fs.readFileSync(bldgJsonPath, 'utf8'));
  const bbytes = readBin(bldgBinPath);
  const bdv = new DataView(bbytes.buffer, bbytes.byteOffset, bbytes.byteLength);
  const nb = bdv.getUint32(0, true), np = bdv.getUint32(4, true), npts = bdv.getUint32(8, true);
  let bo = 12;
  const u16 = (n) => {
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = bbytes[bo + i] | (bbytes[bo + n + i] << 8);
    bo += 2 * n;
    return out;
  };
  const u8 = (n) => {
    const out = bbytes.subarray(bo, bo + n);
    bo += n;
    return out;
  };
  const skipI8 = (n) => { bo += n; };
  const dx = u16(nb), dz = u16(nb), bw = u8(nb), bd = u8(nb), ang = u8(nb);
  u8(nb); skipI8(nb); u8(nb);
  const pn = u8(np);
  u8(np); u8(np); skipI8(np);
  const pdx = u16(npts), pdz = u16(npts);
  const [bminX, bminZ] = meta.box;
  const inRoi = (x, z) => (x > 1180 && x < 1480 && z > -290 && z < 240) || (x > 3160 && x < 3380 && z > -1720 && z < -1340);

  const boxes = [];
  let bx = 0, bz = 0;
  for (let i = 0; i < nb; i++) {
    bx = (bx + dx[i]) & 0xffff;
    bz = (bz + dz[i]) & 0xffff;
    const x = bminX + bx * meta.q, z = bminZ + bz * meta.q;
    if (inRoi(x, z)) boxes.push({ x, z, w: bw[i] * meta.q, d: bd[i] * meta.q, ang: (ang[i] / 256) * Math.PI });
  }
  const polys = [];
  bx = 0; bz = 0;
  for (let i = 0, k = 0; i < np; i++) {
    const ring = new Float32Array(pn[i] * 2);
    let keep = false;
    for (let j = 0; j < pn[i]; j++, k++) {
      bx = (bx + pdx[k]) & 0xffff;
      bz = (bz + pdz[k]) & 0xffff;
      const x = bminX + bx * meta.q, z = bminZ + bz * meta.q;
      ring[j * 2] = x; ring[j * 2 + 1] = z;
      if (inRoi(x, z)) keep = true;
    }
    if (keep) polys.push(ring);
  }

  const lbytes = readBin(linesBinPath);
  const ldv = new DataView(lbytes.buffer, lbytes.byteOffset, lbytes.byteLength);
  const lcount = ldv.getUint32(0, true);
  let lo = 4;
  const kinds = lbytes.subarray(lo, lo + lcount); lo += lcount;
  const attrs = lbytes.subarray(lo, lo + lcount); lo += lcount;
  const ns = new Uint16Array(lcount);
  for (let i = 0; i < lcount; i++) ns[i] = ldv.getUint16(lo + i * 2, true);
  lo += lcount * 2;
  let total = 0;
  for (let i = 0; i < lcount; i++) total += ns[i];
  const readL = (off, i) => ((lbytes[off + i] | (lbytes[off + total + i] << 8)) << 16) >> 16;
  const ox = lo, oz = lo + total * 2;
  const roads = [], waters = [];
  for (let i = 0, lx = 0, lz = 0, k = 0; i < lcount; i++) {
    const pts = new Float32Array(ns[i] * 2);
    let keep = false;
    for (let j = 0; j < ns[i]; j++, k++) {
      lx += readL(ox, k); lz += readL(oz, k);
      const x = BUILDINGS_BOX[0] + lx * 0.5, z = BUILDINGS_BOX[1] + lz * 0.5;
      pts[j * 2] = x; pts[j * 2 + 1] = z;
      if (inRoi(x, z)) keep = true;
    }
    if (!keep) continue;
    if (kinds[i] === 0) roads.push({ attr: attrs[i], pts });
    else if (kinds[i] === 2) waters.push(pts);
  }

  const pip = (x, z, ring) => {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const xi = ring[i], zi = ring[i + 1], xj = ring[j], zj = ring[j + 1];
      if (((zi > z) !== (zj > z)) && (x < (xj - xi) * (z - zi) / ((zj - zi) || 1e-9) + xi)) inside = !inside;
    }
    return inside;
  };
  const inBuilding = (x, z, pad = 0.25) => {
    for (const b of boxes) {
      const ddx = x - b.x, ddz = z - b.z;
      const c = Math.cos(-b.ang), s = Math.sin(-b.ang);
      const lx = ddx * c - ddz * s, lz = ddx * s + ddz * c;
      if (Math.abs(lx) <= b.w * 0.5 + pad && Math.abs(lz) <= b.d * 0.5 + pad) return true;
    }
    for (const r of polys) if (pip(x, z, r)) return true;
    return false;
  };
  const inWater = (x, z) => waters.some((r) => pip(x, z, r));
  const roadMargin = (x, z) => {
    let best = 1e9;
    for (const r of roads) {
      const hw = ROAD_WIDTH[r.attr & 15] * 0.5;
      for (let i = 0; i + 2 < r.pts.length; i += 2) {
        const ax = r.pts[i], az = r.pts[i + 1], bx2 = r.pts[i + 2], bz2 = r.pts[i + 3];
        const abx = bx2 - ax, abz = bz2 - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * abx + (z - az) * abz) / ((abx * abx + abz * abz) || 1)));
        best = Math.min(best, Math.hypot(x - (ax + abx * t), z - (az + abz * t)) - hw);
      }
    }
    return best;
  };

  for (const [x, z] of GION_ANDON_SPOTS) {
    assert.equal(inBuilding(x, z, 0.3), false, `Andon (${x},${z}) intersects building`);
    assert.equal(inWater(x, z), false, `Andon (${x},${z}) is inside water`);
    assert.ok(roadMargin(x, z) >= 0.15, `Andon (${x},${z}) encroaches road (margin=${roadMargin(x, z).toFixed(2)})`);
  }
  for (const [x, z] of TEAHOUSE_WAGASA_SPOTS) {
    assert.equal(inBuilding(x, z, 1.2), false, `Wagasa (${x},${z}) intersects building`);
    assert.equal(inWater(x, z), false, `Wagasa (${x},${z}) is inside water`);
    assert.ok(roadMargin(x, z) >= 1.2, `Wagasa (${x},${z}) encroaches road (margin=${roadMargin(x, z).toFixed(2)})`);
  }
  for (const [ax, az, bx2, bz2] of VERMILION_BRIDGE_RAILS) {
    for (let i = 0; i <= 4; i++) {
      const u = i / 4;
      const x = ax + (bx2 - ax) * u, z = az + (bz2 - az) * u;
      assert.equal(inBuilding(x, z, 0.25), false, `Rail (${x},${z}) intersects building`);
      assert.equal(inWater(x, z), false, `Rail (${x},${z}) is inside water`);
      assert.ok(roadMargin(x, z) >= 1.5, `Rail (${x},${z}) encroaches road (margin=${roadMargin(x, z).toFixed(2)})`);
    }
  }
  for (const [x, z] of SHIRAKAWA_CANAL_CHERRIES) {
    assert.equal(inBuilding(x, z, 0.3), false, `Shirakawa cherry (${x},${z}) intersects building`);
    assert.equal(inWater(x, z), false, `Shirakawa cherry (${x},${z}) is inside water`);
    assert.ok(roadMargin(x, z) >= 0.15, `Shirakawa cherry (${x},${z}) encroaches road`);
  }
});
