import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { createRenderOrigin, updateRenderOrigin } from '../src/scripts/hero/render-origin.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  AIRPORTS_CATALOG,
  AIRPORT_OFFSHORE_BRIDGES,
  AIRPORT_RUNWAYS,
  ATC_TOWERS,
  getNationwideClearingObbs,
  inAirportClearing,
  isKansaiAirport,
  metricScaleAtLat,
} from '../src/scripts/hero/airports-data.ts';
import {
  SUBTERRANEAN_SKIRT_M,
  compileMvtVoxelTile,
  createExclusionMatcher,
} from '../src/scripts/hero/nationwide-city-math.ts';
import { selectQuadtreeTiles } from '../src/scripts/hero/nationwide-dem-math.ts';
import {
  EAGLE_PERCH_HEIGHT,
  createInitialBirdState,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const Pbf = require('pbf').default ?? require('pbf');
const Module = require('node:module');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function encodeTestMvtTile(layers) {
  const zigzag = (n) => (n << 1) ^ (n >> 31);
  const encodeGeom = (type, rings) => {
    const out = [];
    let cx = 0;
    let cy = 0;
    for (const ring of rings) {
      const pts = type === 3 && ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
        ? ring.slice(0, -1)
        : ring;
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
      for (const [k, v] of Object.entries(f.properties ?? {})) tags.push(keyIdx(k), valIdx(v));
      return { id: idx + 1, tags, type: f.type, geom: encodeGeom(f.type, f.geometry) };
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

function makeElevGrid(n, baseElev, slopeX, slopeY) {
  const stride = n + 1;
  const samples = new Float32Array(stride * stride);
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      samples[j * stride + i] = baseElev + (i / n) * slopeX + (j / n) * slopeY;
    }
  }
  return { n, samples };
}

function loadPillar3Bundle() {
  const result = buildSync({
    stdin: {
      resolveDir: REPO_ROOT,
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export {
          HANEDA_COLLIDER_SOURCE_ID,
          airportColliderSourceId,
          buildAirportColliderPrimitives,
          createNationwideAirports,
        } from './src/scripts/hero/airports.ts';
        export { atcTowerColliders } from './src/scripts/hero/mesh-collider-extract.ts';
        export {
          NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
          NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
          computeTileReveal,
        } from './src/scripts/hero/nationwide-ground.ts';
        export {
          NATIONWIDE_PARK_ZONES,
          createNationwideLiving,
        } from './src/scripts/hero/nationwide-living.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const mod = new Module(import.meta.url);
  mod.filename = import.meta.filename;
  mod.paths = require.resolve.paths('three') ?? [];
  mod._compile(result.outputFiles[0].text, import.meta.filename);
  return mod.exports;
}

const {
  createEnv,
  HANEDA_COLLIDER_SOURCE_ID,
  airportColliderSourceId,
  buildAirportColliderPrimitives,
  createNationwideAirports,
  atcTowerColliders,
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
  computeTileReveal,
  NATIONWIDE_PARK_ZONES,
  createNationwideLiving,
} = loadPillar3Bundle();

const NATIONWIDE_AIRPORTS = AIRPORTS_CATALOG.filter((a) => !isKansaiAirport(a.id));

test('Pillar 3 unified nationwide airport colliders cover all 8 airports with zero runway obstruction across all 20 runways', () => {
  assert.equal(NATIONWIDE_AIRPORTS.length, 8);
  assert.equal(HANEDA_COLLIDER_SOURCE_ID, airportColliderSourceId('HND'));

  const collider = createBuildingColliderWorld();
  const flatGround = () => 10;

  // Kansai-only ATC towers register strictly the 3 Kansai airports (KIX, ITM, UKB).
  const kansaiTowers = atcTowerColliders(flatGround, { kansaiOnly: true });
  assert.equal(kansaiTowers.length, 3);
  collider.registerPrimitiveSource('airport-atc-towers', kansaiTowers);

  // Register all 8 nationwide airport collider suites at their AIP ledger elevations.
  for (const ap of NATIONWIDE_AIRPORTS) {
    const prims = buildAirportColliderPrimitives(ap, ap.elevationM);
    assert.ok(prims.length >= 20, `${ap.iata} must emit tower + terminal + jetbridge + hangar primitives`);
    collider.registerPrimitiveSource(airportColliderSourceId(ap.iata), prims);
  }

  // Every single point along ALL 20 runways (centerline + both shoulders) must have zero collider obstruction!
  for (const rwy of AIRPORT_RUNWAYS) {
    const a = toLocal(rwy.start[0], rwy.start[1]);
    const b = toLocal(rwy.end[0], rwy.end[1]);
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const midLat = (rwy.start[0] + rwy.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    // True-metre right perpendicular converted back to Kyoto-local units
    const uxM = (dx * sx) / Math.hypot(dx * sx, dz * sy);
    const uzM = (dz * sy) / Math.hypot(dx * sx, dz * sy);
    const rxLocal = -uzM / sx;
    const rzLocal = uxM / sy;
    const halfW = rwy.width * 0.5;
    for (let i = 0; i <= 20; i++) {
      const t = i / 20;
      const cx = a.x + dx * t;
      const cz = a.z + dz * t;
      for (const frac of [-0.95, 0, 0.95]) {
        const px = cx + rxLocal * (halfW * frac);
        const pz = cz + rzLocal * (halfW * frac);
        const hit = collider.roofHeightAt(px, pz, 1.5);
        assert.equal(
          hit,
          null,
          `Runway ${rwy.id} obstructed at t=${t.toFixed(2)}, acrossFrac=${frac} (roofY=${hit})`,
        );
      }
    }
  }

  // Verify airport clearing AND serializable MVT worker exclusion OBBs cover all 8 airports' runways, terminals, hangars & ATC towers.
  const workerObbs = getNationwideClearingObbs().map((obb) => {
    const extX = (Math.abs(obb.ux) * obb.halfAlong + Math.abs(obb.rx) * obb.halfAcross) / obb.sx;
    const extZ = (Math.abs(obb.uz) * obb.halfAlong + Math.abs(obb.rz) * obb.halfAcross) / obb.sy;
    return {
      cx: obb.cx,
      cz: obb.cz,
      ux: obb.ux,
      uz: obb.uz,
      rx: obb.rx,
      rz: obb.rz,
      halfLen: obb.halfAlong,
      halfWidth: obb.halfAcross,
      aabbR: Math.max(extX, extZ) + 1,
      sx: obb.sx,
      sy: obb.sy,
    };
  });
  assert.ok(workerObbs.length >= 28, `Expected runways + terminals + ATC towers in worker exclusion OBBs (got ${workerObbs.length})`);
  const workerMatcher = createExclusionMatcher([], workerObbs);
  for (const ap of NATIONWIDE_AIRPORTS) {
    const tower = ATC_TOWERS.find((t) => t.id === ap.id);
    assert.ok(tower, `ATC tower must exist for ${ap.iata}`);
    const tl = toLocal(tower.lat, tower.lon);
    assert.equal(inAirportClearing(tl.x, tl.z), true, `${ap.iata} ATC tower must be inside airport clearing`);
    assert.equal(workerMatcher(tl.x, tl.z), true, `${ap.iata} ATC tower must be excluded in MVT worker`);
  }

  // Verify Centrair Ohashi deck vs 72%-width lower steel truss split (no phantom side skirt under outer deck wing)
  const centrair = NATIONWIDE_AIRPORTS.find((a) => a.id === 'centrair');
  const ohashi = AIRPORT_OFFSHORE_BRIDGES.find((b) => b.id === 'centrair-ohashi');
  assert.ok(centrair && ohashi);
  const centrairCollider = createBuildingColliderWorld();
  centrairCollider.registerPrimitiveSource('test-ngo', buildAirportColliderPrimitives(centrair, centrair.elevationM));
  const pA = toLocal(ohashi.start[0], ohashi.start[1]);
  const pB = toLocal(ohashi.end[0], ohashi.end[1]);
  const pM = ohashi.mid ? toLocal(ohashi.mid[0], ohashi.mid[1]) : { x: (pA.x + pB.x) * 0.5, z: (pA.z + pB.z) * 0.5 };
  // Quadratic Bezier at t=0.5: 0.25*A + 0.5*M + 0.25*B
  const midP = { x: 0.25 * pA.x + 0.5 * pM.x + 0.25 * pB.x, z: 0.25 * pA.z + 0.5 * pM.z + 0.25 * pB.z };
  const midLat = 0.25 * ohashi.start[0] + 0.5 * (ohashi.mid ? ohashi.mid[0] : (ohashi.start[0] + ohashi.end[0]) * 0.5) + 0.25 * ohashi.end[0];
  const { sx: bSx, sy: bSy } = metricScaleAtLat(midLat);
  const dMx = (pB.x - pA.x) * bSx;
  const dMz = (pB.z - pA.z) * bSy;
  const bLen = Math.hypot(dMx, dMz);
  const rxL = -(dMz / bLen) / bSx;
  const rzL = (dMx / bLen) / bSy;
  // Center has road deck + lower steel truss; 12 m lateral offset (outside 72% truss = 10.08 m, inside 14 m deck)
  // must have deck overhead and clear airspace underneath at (deckMidY - 4.5 m), while center at (deckMidY - 4.5 m) hits truss!
  const wingX = midP.x + rxL * 12.0;
  const wingZ = midP.z + rzL * 12.0;
  const deckMidY = centrairCollider.roofHeightAt(midP.x, midP.z, 0.5);
  assert.ok(deckMidY !== null && deckMidY > 20, `Centrair Ohashi center must have elevated deck roof (got ${deckMidY})`);
  assert.ok(
    centrairCollider.roofHeightAt(wingX, wingZ, 0.5) !== null,
    'Centrair Ohashi outer road deck wing must still have deck roof surface',
  );
  const centerTruss = centrairCollider.resolveSphere({ x: midP.x, y: deckMidY - 4.5, z: midP.z }, 0.8);
  assert.equal(centerTruss.hit, true, 'Centrair Ohashi center lower truss must collide at deckMidY - 4.5 m');
  const underWing = centrairCollider.resolveSphere({ x: wingX, y: deckMidY - 4.5, z: wingZ }, 0.8);
  assert.equal(
    underWing.hit,
    false,
    'Centrair Ohashi outer deck wing underside (outside 72% truss) must have zero phantom collision skirt',
  );
});

test('Pillar 3 createNationwideAirports registers, re-binds via setCollider, and cleanly unmounts colliders for all 8 airports', () => {
  const env = createEnv();
  const colliderA = createBuildingColliderWorld();
  const colliderB = createBuildingColliderWorld();
  const ctrl = createNationwideAirports(env, { collider: colliderA });
  const origin = createRenderOrigin();

  for (const ap of NATIONWIDE_AIRPORTS) {
    const p = toLocal(ap.lat, ap.lon);
    updateRenderOrigin(origin, p.x, p.z);
    ctrl.ensureAirport(ap.id, origin, () => ap.elevationM, 0);
    assert.ok(
      ctrl.getMountedIds().includes(ap.id),
      `${ap.iata} must mount via ensureAirport`,
    );
    const tower = ATC_TOWERS.find((t) => t.id === ap.id);
    assert.ok(tower);
    const tl = toLocal(tower.lat, tower.lon);
    const roof = colliderA.roofHeightAt(tl.x, tl.z, 0.75);
    assert.ok(
      roof !== null && roof > ap.elevationM + tower.height - 5,
      `${ap.iata} ATC tower collider must be active at true elevation (got ${roof})`,
    );
  }

  // Swapping colliders must unregister all 8 sources from colliderA and re-register all 8 onto colliderB.
  ctrl.setCollider(colliderB);
  assert.equal(colliderA.sourceCount, 0, 'old collider must have zero lingering sources after setCollider');
  assert.equal(colliderB.sourceCount, 8, 'new collider must hold all 8 mounted nationwide airports');

  // Verify eagle landing works on non-Haneda nationwide airports (Sendai, New Chitose, Naha).
  for (const id of ['sendai', 'newChitose', 'naha']) {
    const ap = NATIONWIDE_AIRPORTS.find((a) => a.id === id);
    const tower = ATC_TOWERS.find((t) => t.id === id);
    assert.ok(ap && tower);
    const tl = toLocal(tower.lat, tower.lon);
    const roof = colliderB.roofHeightAt(tl.x, tl.z, 0.75);
    assert.ok(roof !== null && roof > ap.elevationM + 35, `${ap.iata} tower roof must support eagle perching`);
    const bounds = [tl.x - 10000, tl.z - 10000, tl.x + 10000, tl.z + 10000];
    const groundFn = () => ap.elevationM;
    const state = createInitialBirdState(
      { x: tl.x, y: roof + 1.4, z: tl.z },
      0,
      -5,
      groundFn,
      bounds,
      1,
      groundFn,
      colliderB,
    );
    state.x = tl.x;
    state.z = tl.z;
    state.y = roof + 5.5;
    state.speed = 6;
    state.pitchDeg = -4;
    for (let s = 0; s < 420 && state.phase !== 'landed'; s++) {
      if (state.phase !== 'landed') {
        state.x = tl.x;
        state.z = tl.z;
      }
      stepBirdFlight(
        state,
        { steerX: 0, steerY: -0.2, boost: false, brake: true, takeoff: false, rollTrigger: 0, speedMult: 0.6 },
        1 / 60,
        groundFn,
        bounds,
        groundFn,
        colliderB,
      );
    }
    assert.equal(state.phase, 'landed', `Eagle must land cleanly on ${ap.iata} ATC tower roof`);
    assert.ok(
      Math.abs(state.y - (roof + EAGLE_PERCH_HEIGHT)) < 0.25,
      `Eagle perch height on ${ap.iata} must match tower roof + EAGLE_PERCH_HEIGHT`,
    );
  }

  // Dispose must unregister 100% of nationwide airport colliders cleanly.
  ctrl.dispose();
  assert.equal(colliderB.sourceCount, 0, 'dispose must unregister all nationwide airport colliders');
});

test('Pillar 3 nationwide building slope-adaptive skirts, rooftop HVAC, Early-Z shader & smooth rise-in contracts hold', () => {
  const pbfBytes = encodeTestMvtTile([
    {
      name: 'building',
      features: [
        {
          // Mid/high-rise flat-roof building inside tile center (ftCode 3102 -> 18–35 m)
          type: 3,
          properties: { ftCode: 3102 },
          geometry: [[[1800, 1800], [2300, 1800], [2300, 2300], [1800, 2300], [1800, 1800]]],
        },
        {
          // Tall high-rise tower (ftCode 3103 -> >= 50 m with rooftop helipad/HVAC)
          type: 3,
          properties: { ftCode: 3103 },
          geometry: [[[2500, 1700], [3100, 1700], [3100, 2300], [2500, 2300], [2500, 1700]]],
        },
      ],
    },
    {
      name: 'road',
      features: [
        {
          type: 2,
          properties: { ftCode: 2701, rnkWidth: 3 },
          geometry: [[[400, 2048], [3700, 2048]]],
        },
      ],
    },
  ]);

  const tx = 58210;
  const ty = 25806;
  const flatGrid = makeElevGrid(8, 50, 0, 0);
  const steepGrid = makeElevGrid(8, 50, 60, 48);

  const flatCompiled = compileMvtVoxelTile(pbfBytes, tx, ty, 16, flatGrid, []);
  const steepCompiled = compileMvtVoxelTile(pbfBytes, tx, ty, 16, steepGrid, []);

  assert.equal(flatCompiled.buildingCount, 2);
  assert.equal(steepCompiled.buildingCount, 2);

  // Strict cardinal normals invariant preserved across all building & HVAC vertices
  for (const compiled of [flatCompiled.buildings, steepCompiled.buildings]) {
    const nrm = compiled.normals;
    for (let i = 0; i < nrm.length; i += 3) {
      const l1 = Math.abs(nrm[i]) + Math.abs(nrm[i + 1]) + Math.abs(nrm[i + 2]);
      assert.ok(Math.abs(l1 - 1) < 1e-4, `Building normals must stay strictly axis-aligned (got L1=${l1})`);
    }
  }

  // Steep-slope buildings extend deeper subterranean skirts below local ground than flat ground
  let flatMinY = Infinity;
  for (let i = 1; i < flatCompiled.buildings.positions.length; i += 3) {
    flatMinY = Math.min(flatMinY, flatCompiled.buildings.positions[i]);
  }
  const flatSkirtDepth = 50 - flatMinY;
  assert.ok(
    flatSkirtDepth >= SUBTERRANEAN_SKIRT_M - 0.05 && flatSkirtDepth <= SUBTERRANEAN_SKIRT_M + 0.2,
    `Flat building skirt must match SUBTERRANEAN_SKIRT_M (got ${flatSkirtDepth.toFixed(2)} m)`,
  );

  // Compare skirt depth below building center ground on steep slope vs flat
  const steepCenterGround = 50 + (2050 / 4096) * 60 + (2050 / 4096) * 48;
  let steepMinY = Infinity;
  for (let i = 1; i < steepCompiled.buildings.positions.length; i += 3) {
    steepMinY = Math.min(steepMinY, steepCompiled.buildings.positions[i]);
  }
  assert.ok(
    steepCenterGround - steepMinY > SUBTERRANEAN_SKIRT_M + 2.0,
    `Steep hillside building skirt must extend deeper than default 3 m (depth=${(steepCenterGround - steepMinY).toFixed(2)} m)`,
  );

  // Rooftop mechanical/HVAC boxes (aMeta.w <= -2.5) emitted on flat-roof buildings
  let hasMechanical = false;
  for (let i = 3; i < flatCompiled.buildings.meta.length; i += 4) {
    if (flatCompiled.buildings.meta[i] <= -2.5) {
      hasMechanical = true;
      break;
    }
  }
  assert.equal(hasMechanical, true, 'Mid/high flat-roof buildings must emit rooftop HVAC/mechanical boxes');

  // Metric road ribbon UVs (vec3: across, along, halfW) emitted cleanly
  assert.ok(flatCompiled.ribbons.uvs.length === flatCompiled.ribbons.vertexCount * 3 && flatCompiled.ribbons.uvs.length > 0);

  // Opaque building & ribbon shaders remain zero-discard Early-Z with close-up details and uTileReveal rise-in
  const citySrc = fs.readFileSync(new URL('../src/scripts/hero/nationwide-city.ts', import.meta.url), 'utf8');
  const beaconIdx = citySrc.indexOf('function createSkylineBeaconMaterial');
  assert.ok(beaconIdx > 0, 'Expected createSkylineBeaconMaterial marker');
  const opaqueCityShaders = citySrc.slice(0, beaconIdx);
  assert.match(opaqueCityShaders, /uniform float uTileReveal;/);
  assert.doesNotMatch(opaqueCityShaders, /\bdiscard\s*;/);
});

test('Pillar 3 nationwide ground micro-detail, Early-Z purity, reveal ease-out, and flight lookahead hold', () => {
  // Early-Z shader has micro-detail + micro-normal perturbation AND strictly ZERO discard tokens
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /closeMicro/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /uTileReveal/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /closeMicro/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /uTileReveal/);

  // Smooth cubic ease-out tile reveal stays bounded [0, 1]
  assert.equal(computeTileReveal(0, 0), 0);
  assert.ok(computeTileReveal(0.16, 0) > 0.7 && computeTileReveal(0.16, 0) < 0.99);
  assert.equal(computeTileReveal(0.5, 0), 1);

  // Flight lookahead shifts z14 selection forward while preserving underfoot tile
  const tokyo = toLocal(35.6812, 139.7671);
  const stillTiles = selectQuadtreeTiles(tokyo.x, tokyo.z, 400, 0, -1, 95000, 150);
  const fastTiles = selectQuadtreeTiles(tokyo.x, tokyo.z, 400, 0, -1, 95000, 150, {
    focusWx: tokyo.x,
    focusWz: tokyo.z - 2200,
    speedMps: 140,
  });
  const stillNorthmost = Math.min(...stillTiles.filter((t) => t.z === 14).map((t) => t.ty));
  const fastNorthmost = Math.min(...fastTiles.filter((t) => t.z === 14).map((t) => t.ty));
  assert.ok(fastNorthmost < stillNorthmost, `Lookahead must shift z14 coverage ahead (still=${stillNorthmost}, fast=${fastNorthmost})`);
  const underfoot = stillTiles.find((t) => t.z === 14);
  assert.ok(underfoot, 'Expected underfoot z14 tile');
  assert.ok(
    fastTiles.some((t) => t.z === 14 && t.tx === underfoot.tx && t.ty === underfoot.ty),
    'Underfoot z14 tile must remain resident during high-speed lookahead',
  );

  // scene.ts wires lookahead into nationwide.ground.update and kansaiOnly ATC tower colliders
  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /atcTowerColliders\(groundFn,\s*\{\s*kansaiOnly:\s*true\s*\}\)/);
  assert.match(sceneSrc, /nationwide\.ground\.update\([^;]*detailWorldX,\s*detailWorldZ,\s*nwFlightSpeedMps/s);

  // Parent ground tiles with childMask > 0 attach a uChildMask-discarding depthMaterial in the shadow pass
  const groundSrc = fs.readFileSync(new URL('../src/scripts/hero/nationwide-ground.ts', import.meta.url), 'utf8');
  assert.match(groundSrc, /nationwide-ground-depth-masked-v1/);
  assert.match(groundSrc, /tile\.mesh\.userData\.depthMaterial = tile\.depthMat/);
});

test('Pillar 3 nationwide living expands parks, street avenues & foothill trees within strict <= 4 draw calls', () => {
  assert.ok(NATIONWIDE_PARK_ZONES.length >= 34, `Expected >= 34 nationwide park zones, got ${NATIONWIDE_PARK_ZONES.length}`);

  const env = createEnv();
  // Place viewer in a non-park Honshu foothill town with wide MVT boulevard segments
  const spot = toLocal(36.15, 138.95);
  const roadTiles = [
    {
      key: '16/58000/25700',
      centerWx: spot.x,
      centerWz: spot.z,
      yOffset: 0,
      points: new Float32Array([
        -400, 85, 0,
        0, 85, 0,
        400, 85, 0,
      ]),
      spans: new Float32Array([0, 3, 14, 0]),
      pathCount: 1,
    },
  ];
  let waterVal = 0;
  let elevVal = 85;
  const living = createNationwideLiving(env, () => elevVal, () => roadTiles, () => waterVal);
  const origin = createRenderOrigin();
  updateRenderOrigin(origin, spot.x, spot.z);

  living.update(0.016, spot.x, spot.z, 3, false, origin);
  const statsT3 = living.getStats();
  assert.ok(statsT3.activeDrawCalls >= 1 && statsT3.activeDrawCalls <= 4, `activeDrawCalls must stay <= 4 (got ${statsT3.activeDrawCalls})`);
  assert.ok(statsT3.trees > 25, `Expected procedural street/foothill trees outside named parks (got ${statsT3.trees})`);

  // DEM re-seating: hiding on lake water then returning to dry land must restore non-zero tree scale!
  const treeMesh = living.group.getObjectByName('nationwide-living-trees');
  assert.ok(treeMesh);
  const scaleAttr = treeMesh.geometry.getAttribute('iScale');
  const origR0 = scaleAttr.getX(0);
  const origH0 = scaleAttr.getY(0);
  assert.ok(origR0 > 0 && origH0 > 0);
  const sweepFrames = Math.ceil(statsT3.trees / 64) + 2;
  waterVal = 1.0;
  for (let i = 0; i < sweepFrames; i++) living.update(0.016, spot.x, spot.z, 3, false, origin);
  assert.equal(scaleAttr.getX(0), 0, 'Tree over inland lake water must collapse to 0 scale');
  waterVal = 0;
  for (let i = 0; i < sweepFrames; i++) living.update(0.016, spot.x, spot.z, 3, false, origin);
  assert.ok(Math.abs(scaleAttr.getX(0) - origR0) < 1e-4 && Math.abs(scaleAttr.getY(0) - origH0) < 1e-4, 'Restored dry-land tree must recover original radius & height');

  // Inland lake at positive elevation (85 m) must emit ZERO trees on rebuild
  waterVal = 1.0;
  living.update(0.016, spot.x, spot.z, 2, false, origin);
  assert.equal(living.getStats().trees, 0, 'Inland lake surface (sampleWater=1) must suppress all trees even at +85 m elevation');
  waterVal = 0;

  // Tier 0 must stay strictly lighter than Tier 3
  living.update(0.016, spot.x, spot.z, 3, false, origin);
  const restoredT3 = living.getStats().trees;
  living.update(0.016, spot.x, spot.z, 0, false, origin);
  const statsT0 = living.getStats();
  assert.ok(statsT0.trees < restoredT3, `Tier 0 (${statsT0.trees}) must emit fewer trees than Tier 3 (${restoredT3})`);

  // Reduced-motion (dt=0): late-arriving street tile must stamp already-born birthTime (< simTime) so it is visible!
  const lateTiles = [];
  const rmLiving = createNationwideLiving(env, () => 85, () => lateTiles, () => 0);
  rmLiving.update(0, spot.x, spot.z, 3, false, origin, true);
  lateTiles.push(roadTiles[0]);
  rmLiving.update(0, spot.x, spot.z, 3, false, origin, true);
  const rmMesh = rmLiving.group.getObjectByName('nationwide-living-trees');
  const rmScale = rmMesh.geometry.getAttribute('iScale');
  const rmCount = rmLiving.getStats().trees;
  assert.ok(rmCount > 0);
  for (let i = 0; i < rmCount; i++) {
    assert.ok(rmScale.getW(i) < -1.0, `Reduced-motion tree #${i} must stamp mature birthTime (got ${rmScale.getW(i)})`);
  }
  rmLiving.dispose();

  // Tree shader keeps pure Early-Z (zero discard), distance fade uniforms, and instanced shadow depthMaterial
  const livingSrc = fs.readFileSync(new URL('../src/scripts/hero/nationwide-living.ts', import.meta.url), 'utf8');
  assert.match(livingSrc, /uTreeFadeInner/);
  assert.match(livingSrc, /uTreeFadeOuter/);
  assert.match(livingSrc, /nationwide-living-trees-depth-v1/);
  assert.ok(treeMesh.userData.depthMaterial, 'treeMesh must attach custom instanced depthMaterial for sun shadows');
  living.dispose();
});
