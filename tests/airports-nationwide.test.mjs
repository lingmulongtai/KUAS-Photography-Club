import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  AIRPORT_RUNWAYS,
  AIRPORTS_CATALOG,
  ATC_TOWERS,
  inAirportBuildingMask,
  inAirportClearing,
  metricScaleAtLat,
} from '../src/scripts/hero/airports-data.ts';
import {
  AIRLINER_CEILING,
  AIRLINER_HIGH_ALT_MAX_SPEED,
  AIRLINER_MAX_SPEED,
  AIRLINER_WARP_MAX_SPEED,
  NATIONWIDE_AIRLINER_BOUNDS,
  createAirlinerCruiseState,
  createItamiApproachState,
  createRunwayApproachState,
  evaluateRunwayGuidance,
  findBestRunwayGuidance,
  getRunwayFrame,
  stepAirlinerFlight,
} from '../src/scripts/hero/airliner-flight.ts';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const Module = require('node:module');

function geodesicLengthM(start, end) {
  const midLat = (start[0] + end[0]) * 0.5;
  const dx = (end[1] - start[1]) * Math.cos((midLat * Math.PI) / 180) * 111320;
  const dy = (end[0] - start[0]) * 110940;
  return Math.hypot(dx, dy);
}

function loadAirportsBundle() {
  const result = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createNationwideAirports, buildKansaiAirports } from './src/scripts/hero/airports.ts';
        export { createEnv } from './src/scripts/hero/env.ts';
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

test('all 11 major Japanese airports, 20 runways, AIP lengths, and 11 ATC towers are accurately surveyed', () => {
  assert.equal(AIRPORTS_CATALOG.length, 11);
  assert.equal(AIRPORT_RUNWAYS.length, 20);
  assert.equal(ATC_TOWERS.length, 11);

  const expectedIds = [
    'kix', 'itami', 'kobeAirport',
    'haneda', 'narita', 'newChitose', 'sendai',
    'centrair', 'hiroshima', 'fukuoka', 'naha',
  ];
  assert.deepEqual(AIRPORTS_CATALOG.map((a) => a.id), expectedIds);

  // Verify existing 5 Kansai runways remain byte-identical
  assert.deepEqual(AIRPORT_RUNWAYS.slice(0, 5), [
    { id: 'kix-06R', airportId: 'kix', start: [34.417345, 135.229217], end: [34.437214, 135.258831], width: 60, deckOffset: 0.45 },
    { id: 'kix-06L', airportId: 'kix', start: [34.428534, 135.206151], end: [34.451260, 135.240003], width: 60, deckOffset: 0.45 },
    { id: 'itm-32L', airportId: 'itami', start: [34.771524, 135.452689], end: [34.791984, 135.427905], width: 60, deckOffset: 0.45 },
    { id: 'itm-32R', airportId: 'itami', start: [34.782468, 135.444188], end: [34.796630, 135.427021], width: 45, deckOffset: 0.45 },
    { id: 'ukb-09', airportId: 'kobeAirport', start: [34.631588, 135.209675], end: [34.633804, 135.238090], width: 60, deckOffset: 0.45 },
  ]);

  // Real AIP published lengths (m). Note: legacy OSM-surveyed itm-32L/itm-32R include paved stopway overruns.
  const aipLengths = {
    'kix-06R': 3500,
    'kix-06L': 4000,
    'ukb-09': 2500,
    'hnd-34L': 3000,
    'hnd-34R': 3000,
    'hnd-05': 2500,
    'hnd-22': 2500,
    'nrt-34L': 4000,
    'nrt-34R': 2500,
    'cts-01L': 3000,
    'cts-01R': 3000,
    'sdj-27': 3000,
    'sdj-12': 1200,
    'ngo-36': 3500,
    'hij-10': 3000,
    'fuk-16': 2800,
    'oka-36R': 3000,
    'oka-36L': 2700,
  };

  for (const rwy of AIRPORT_RUNWAYS) {
    const len = geodesicLengthM(rwy.start, rwy.end);
    if (rwy.id in aipLengths) {
      const target = aipLengths[rwy.id];
      const relErr = Math.abs(len - target) / target;
      assert.ok(relErr <= 0.05, `${rwy.id} geodesic length ${len.toFixed(1)} m deviates >5% from AIP ${target} m`);
    } else if (rwy.id === 'itm-32L') {
      assert.ok(len > 2950 && len < 3300, `legacy itm-32L length ${len.toFixed(1)} m out of range`);
    } else if (rwy.id === 'itm-32R') {
      assert.ok(len > 1800 && len < 2350, `legacy itm-32R length ${len.toFixed(1)} m out of range`);
    }
  }

  // Every airport's defaultApproachRunwayId exists and its ATC tower is within 2.5 km of airport center
  for (const meta of AIRPORTS_CATALOG) {
    assert.ok(
      AIRPORT_RUNWAYS.some((r) => r.id === meta.defaultApproachRunwayId && r.airportId === meta.id),
      `missing defaultApproachRunwayId ${meta.defaultApproachRunwayId} for ${meta.id}`,
    );
    const tower = ATC_TOWERS.find((t) => t.id === meta.id);
    assert.ok(tower, `missing ATC tower for ${meta.id}`);
    const distM = geodesicLengthM([meta.lat, meta.lon], [tower.lat, tower.lon]);
    assert.ok(distM < 2500, `${meta.id} ATC tower is ${distM.toFixed(1)} m from airport center (>= 2.5 km)`);
  }
});

test('inAirportClearing and inAirportBuildingMask cover all nationwide runways and ATC towers accurately', () => {
  const checkedRunways = ['hnd-34L', 'cts-01L', 'fuk-16', 'oka-36R', 'itm-32L', 'nrt-34L', 'sdj-27', 'ngo-36', 'hij-10'];
  for (const id of checkedRunways) {
    const rwy = AIRPORT_RUNWAYS.find((r) => r.id === id);
    assert.ok(rwy, `missing runway ${id}`);
    const midLat = (rwy.start[0] + rwy.end[0]) * 0.5;
    const midLon = (rwy.start[1] + rwy.end[1]) * 0.5;
    const pMid = toLocal(midLat, midLon);
    assert.equal(inAirportClearing(pMid.x, pMid.z), true, `expected inAirportClearing=true on ${id}`);

    // 5 km east of the runway must be outside the clearing
    const { sx } = metricScaleAtLat(midLat);
    assert.equal(inAirportClearing(pMid.x + 5000 / sx, pMid.z), false, `expected inAirportClearing=false 5 km from ${id}`);
  }

  for (const tower of ATC_TOWERS) {
    const p = toLocal(tower.lat, tower.lon);
    assert.equal(inAirportBuildingMask(p.x, p.z), true, `expected inAirportBuildingMask=true at ${tower.id} ATC tower`);
    const { sx } = metricScaleAtLat(tower.lat);
    assert.equal(inAirportBuildingMask(p.x + 120 / sx, p.z), false, `expected inAirportBuildingMask=false 120 m from ${tower.id} tower`);
  }
});

test('createRunwayApproachState aligns heading, ~3 deg glideslope, PAPI, and <5 m localizer across Japan', () => {
  const groundElevs = {
    'hnd-34L': 6,
    'cts-01L': 25,
    'fuk-16': 9,
    'oka-36R': 4,
    'itm-32L': 12,
  };

  for (const [runwayId, elev] of Object.entries(groundElevs)) {
    const flatGround = () => elev;
    const plane = createRunwayApproachState(flatGround, runwayId, 3400, true);
    const frame = getRunwayFrame(runwayId);
    const g = evaluateRunwayGuidance(plane, frame, flatGround);

    assert.equal(plane.activeRunwayId, runwayId);
    assert.ok(Math.abs(g.headingErrDeg) < 0.05, `${runwayId} headingErr=${g.headingErrDeg}`);
    assert.ok(Math.abs(g.acrossM) < 5, `${runwayId} localizer error=${g.acrossM.toFixed(2)} m`);
    assert.ok(
      Math.abs(g.glideSlopeAngleDeg - 3.0) < 0.15,
      `${runwayId} glideslope=${g.glideSlopeAngleDeg.toFixed(3)} deg`,
    );
    assert.deepEqual(g.papiWhiteLeftToRight, [true, true, false, false], `${runwayId} expected 2W 2R PAPI`);
    assert.equal(g.inApproachCone, true);

    // findBestRunwayGuidance must discover the exact runway via 40 km pre-filter
    const best = findBestRunwayGuidance(plane, flatGround, null);
    assert.equal(best?.runway.runwayId, runwayId, `findBestRunwayGuidance mismatch for ${runwayId}`);

    // Verify 10 seconds of straight assisted flight stays tightly aligned even at Hokkaido (42.8N) & Okinawa (26.2N)
    for (let i = 0; i < 600; i++) {
      stepAirlinerFlight(
        plane,
        { steerX: 0, steerY: 0, assist: true },
        1 / 60,
        flatGround,
        flatGround,
        NATIONWIDE_AIRLINER_BOUNDS,
      );
    }
    const gLater = evaluateRunwayGuidance(plane, frame, flatGround);
    assert.ok(Math.abs(gLater.acrossM) < 5, `${runwayId} drifted laterally after 10 s: ${gLater.acrossM.toFixed(2)} m`);
  }

  // Verify full assisted touchdown & rollout at extreme latitudes: Sapporo (42.8N) & Naha (26.2N)
  for (const [runwayId, elev] of [['cts-01L', 25], ['oka-36R', 4]]) {
    const flatGround = () => elev;
    const plane = createRunwayApproachState(flatGround, runwayId, 1600, true);
    let touched = false;
    for (let i = 0; i < 4200; i++) {
      stepAirlinerFlight(
        plane,
        { steerX: 0, steerY: 0, brake: plane.phase === 'rollout', assist: true },
        1 / 60,
        flatGround,
        flatGround,
        NATIONWIDE_AIRLINER_BOUNDS,
      );
      if (plane.justTouchedDown) touched = true;
      if (plane.phase === 'stopped') break;
    }
    assert.ok(touched, `expected clean touchdown on ${runwayId}`);
    assert.equal(plane.phase, 'stopped', `expected full rollout stop on ${runwayId}, got ${plane.phase}`);
    assert.ok(plane.touchdown && plane.touchdown.centerlineErrM < 10, `${runwayId} centerlineErr=${plane.touchdown?.centerlineErrM}`);
  }
});

test('createItamiApproachState stays backward compatible, AIRLINER_CEILING is 11500, and high-alt / cruiseWarp speed scales smoothly', () => {
  assert.equal(AIRLINER_CEILING, 11500);

  const flat = () => 12;
  const itmLegacy = createItamiApproachState(flat);
  const itmNew = createRunwayApproachState(flat, 'itm-32L', 3500);
  assert.equal(itmLegacy.activeRunwayId, 'itm-32L');
  assert.equal(itmLegacy.x, itmNew.x);
  assert.equal(itmLegacy.y, itmNew.y);
  assert.equal(itmLegacy.z, itmNew.z);
  assert.equal(itmLegacy.yawDeg, itmNew.yawDeg);

  // High-altitude cruise (>1200 m AGL) reaches ~250 m/s without warp
  const highAlt = createAirlinerCruiseState({ x: 0, y: 9200, z: 0 }, 90, 0, flat, NATIONWIDE_AIRLINER_BOUNDS, false);
  highAlt.throttle = 1.0;
  highAlt.engineN1 = 1.0;
  for (let i = 0; i < 1200; i++) {
    stepAirlinerFlight(
      highAlt,
      { steerX: 0, steerY: 0, throttleSet: 1.0, cruiseWarp: false },
      1 / 60,
      flat,
      flat,
      NATIONWIDE_AIRLINER_BOUNDS,
    );
  }
  assert.ok(
    highAlt.speed > AIRLINER_MAX_SPEED + 40 && highAlt.speed <= AIRLINER_HIGH_ALT_MAX_SPEED + 0.1,
    `expected FL300 cruise speed near ${AIRLINER_HIGH_ALT_MAX_SPEED} m/s, got ${highAlt.speed.toFixed(1)}`,
  );

  // cruiseWarp above 1500 m AGL accelerates smoothly up to 650 m/s
  for (let i = 0; i < 1800; i++) {
    stepAirlinerFlight(
      highAlt,
      { steerX: 0, steerY: 0, throttleSet: 1.0, cruiseWarp: true },
      1 / 60,
      flat,
      flat,
      NATIONWIDE_AIRLINER_BOUNDS,
    );
  }
  assert.ok(
    highAlt.speed > 550 && highAlt.speed <= AIRLINER_WARP_MAX_SPEED + 0.1,
    `expected cruiseWarp speed near ${AIRLINER_WARP_MAX_SPEED} m/s, got ${highAlt.speed.toFixed(1)}`,
  );
});

test('createNationwideAirports lazily mounts Haneda near Tokyo, positions floating origin, and disposes cleanly in Kyoto', () => {
  const { createNationwideAirports, buildKansaiAirports, createEnv } = loadAirportsBundle();
  const env = createEnv();
  const flatGround = () => 6;

  // Backward compatibility: Kansai airports still build cleanly with Kansai-only towers
  const kansai = buildKansaiAirports(env, flatGround);
  assert.ok(kansai.children.length >= 2);

  const ctrl = createNationwideAirports(env);
  assert.deepEqual(ctrl.getMountedIds(), []);

  // Move 55 km south of Haneda starting cold -> outside 48 km mount threshold, stays unmounted
  const hnd = AIRPORTS_CATALOG.find((a) => a.id === 'haneda');
  const hndLocal = toLocal(hnd.lat, hnd.lon);
  const { sx, sy } = metricScaleAtLat(hnd.lat);
  const coldOrigin = { ox: hndLocal.x, oz: hndLocal.z + 55_000 / sy, sx, sy };
  ctrl.update(coldOrigin.ox, coldOrigin.oz, coldOrigin, flatGround, 1.0);
  assert.deepEqual(ctrl.getMountedIds(), [], 'expected no mount beyond 48 km starting cold');

  // Move near Tokyo Haneda -> should lazily mount Haneda (within 48 km)
  const tokyoOrigin = { ox: hndLocal.x - 1000, oz: hndLocal.z + 500, sx, sy };

  ctrl.update(hndLocal.x - 1000, hndLocal.z + 500, tokyoOrigin, flatGround, 2.5);
  assert.ok(ctrl.getMountedIds().includes('haneda'), `expected haneda mounted near Tokyo, got ${ctrl.getMountedIds()}`);
  assert.equal(ctrl.runwayGroup.children.length, ctrl.getMountedIds().length);
  assert.equal(ctrl.towerGroup.children.length, ctrl.getMountedIds().length);

  // Hysteresis check: moving to 55 km while already mounted keeps Haneda mounted (< 66 km)
  ctrl.update(coldOrigin.ox, coldOrigin.oz, coldOrigin, flatGround, 3.0);
  assert.ok(ctrl.getMountedIds().includes('haneda'), 'expected haneda to remain mounted inside 48..66 km hysteresis band');

  // Re-sync back to tokyoOrigin for exact floating-origin position verification
  ctrl.update(hndLocal.x - 1000, hndLocal.z + 500, tokyoOrigin, flatGround, 3.5);

  // Verify floating-origin positioning for runwayGroup & true-metre positioning for towerGroup
  const hndRunways = ctrl.runwayGroup.getObjectByName('nationwide-airport-runways-haneda');
  const hndTower = ctrl.towerGroup.getObjectByName('nationwide-airport-tower-haneda');
  assert.ok(hndRunways && hndTower);
  assert.ok(Math.abs(hndRunways.position.x - 1000) < 1e-3);
  assert.ok(Math.abs(hndRunways.position.z - (-500)) < 1e-3);

  const hndTowerSpec = ATC_TOWERS.find((t) => t.id === 'haneda');
  const hndTowerLocal = toLocal(hndTowerSpec.lat, hndTowerSpec.lon);
  assert.ok(Math.abs(hndTower.position.x - (hndTowerLocal.x - tokyoOrigin.ox) * sx) < 1e-3);
  assert.ok(Math.abs(hndTower.position.y - 6) < 1e-3);
  assert.ok(Math.abs(hndTower.position.z - (hndTowerLocal.z - tokyoOrigin.oz) * sy) < 1e-3);

  // Spy on geometry & material disposal when moving far away to Kyoto (>66 km)
  let disposedGeos = 0;
  let disposedMats = 0;
  const wrapDispose = (obj) => {
    obj.traverse((child) => {
      if (child.geometry && !child.geometry.__spied) {
        child.geometry.__spied = true;
        const orig = child.geometry.dispose.bind(child.geometry);
        child.geometry.dispose = () => { disposedGeos++; orig(); };
      }
      const mats = Array.isArray(child.material) ? child.material : child.material ? [child.material] : [];
      for (const m of mats) {
        if (!m.__spied) {
          m.__spied = true;
          const orig = m.dispose.bind(m);
          m.dispose = () => { disposedMats++; orig(); };
        }
      }
    });
  };
  wrapDispose(hndRunways);
  wrapDispose(hndTower);

  const kyotoOrigin = { ox: 0, oz: 0, sx: 1, sy: 1 };
  ctrl.update(0, 0, kyotoOrigin, flatGround, 4.0);
  assert.deepEqual(ctrl.getMountedIds(), [], 'expected Haneda unmounted after moving to Kyoto');
  assert.equal(ctrl.runwayGroup.children.length, 0);
  assert.equal(ctrl.towerGroup.children.length, 0);
  assert.ok(disposedGeos >= 4, `expected geometries disposed cleanly, got ${disposedGeos}`);
  assert.ok(disposedMats >= 4, `expected materials disposed cleanly, got ${disposedMats}`);

  // Synchronous ensureAirport builds Sapporo immediately even before update()
  const cts = AIRPORTS_CATALOG.find((a) => a.id === 'newChitose');
  const ctsLocal = toLocal(cts.lat, cts.lon);
  const ctsScale = metricScaleAtLat(cts.lat);
  ctrl.ensureAirport('newChitose', { ox: ctsLocal.x, oz: ctsLocal.z, sx: ctsScale.sx, sy: ctsScale.sy }, () => 25);
  assert.deepEqual(ctrl.getMountedIds(), ['newChitose']);

  ctrl.dispose();
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.runwayGroup.children.length, 0);
  assert.equal(ctrl.towerGroup.children.length, 0);
});

test('createNationwideAirports re-drapes Hiroshima runways from 0 m to 331 m when late-arriving DEM streams in', () => {
  const { createNationwideAirports, createEnv } = loadAirportsBundle();
  const env = createEnv();
  const ctrl = createNationwideAirports(env);

  const hij = AIRPORTS_CATALOG.find((a) => a.id === 'hiroshima');
  assert.ok(hij, 'expected hiroshima in AIRPORTS_CATALOG');
  const hijLocal = toLocal(hij.lat, hij.lon);
  const { sx, sy } = metricScaleAtLat(hij.lat);
  const hijOrigin = { ox: hijLocal.x, oz: hijLocal.z, sx, sy };

  const getSolidYRange = () => {
    const rwyNode = ctrl.runwayGroup.getObjectByName('nationwide-airport-runways-hiroshima');
    assert.ok(rwyNode, 'expected hiroshima runwayNode mounted');
    const solid = rwyNode.getObjectByName('nationwide-airport-runways-hiroshima-solid');
    assert.ok(solid && solid.geometry, 'expected hiroshima solid runway mesh');
    const pos = solid.geometry.getAttribute('position');
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return { minY, maxY, rwyNode };
  };

  // 1. Mount Hiroshima while DEM has not arrived yet (groundAt returns 0 m)
  let groundElev = 0;
  const groundAt = () => groundElev;
  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 1.0);
  assert.ok(ctrl.getMountedIds().includes('hiroshima'));

  const initial = getSolidYRange();
  assert.ok(
    initial.minY >= -2 && initial.minY <= 2 && initial.maxY < 40,
    `expected initial runway geometry near 0 m, got [${initial.minY.toFixed(2)}, ${initial.maxY.toFixed(2)}]`,
  );

  // Spy on disposal of the initial runway mesh to confirm remount cleans up GPU buffers
  let disposedGeos = 0;
  let disposedMats = 0;
  initial.rwyNode.traverse((child) => {
    if (child.geometry && !child.geometry.__spiedRedrape) {
      child.geometry.__spiedRedrape = true;
      const orig = child.geometry.dispose.bind(child.geometry);
      child.geometry.dispose = () => { disposedGeos++; orig(); };
    }
    const mats = Array.isArray(child.material) ? child.material : child.material ? [child.material] : [];
    for (const m of mats) {
      if (!m.__spiedRedrape) {
        m.__spiedRedrape = true;
        const orig = m.dispose.bind(m);
        m.dispose = () => { disposedMats++; orig(); };
      }
    }
  });

  // 2. Late-arriving DEM raises Hiroshima hilltop plateau to 331 m ASL -> re-drapes immediately
  groundElev = 331;
  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 1.1);
  assert.ok(disposedGeos >= 1 && disposedMats >= 1, 'expected stale 0 m geometries/materials disposed on re-drape');

  const draped = getSolidYRange();
  assert.notEqual(draped.rwyNode, initial.rwyNode, 'expected fresh runwayNode after re-drape');
  assert.ok(
    draped.minY >= 329 && draped.minY <= 333 && draped.maxY >= 331.4,
    `expected re-draped Hiroshima runway geometry near 331 m, got [${draped.minY.toFixed(2)}, ${draped.maxY.toFixed(2)}]`,
  );
  const hijTower = ctrl.towerGroup.getObjectByName('nationwide-airport-tower-hiroshima');
  assert.ok(hijTower && Math.abs(hijTower.position.y - 331) < 1e-3, 'expected ATC tower seated at 331 m');

  // 3. Rate-limit guard: rapid DEM jitter 0.1 s later does not thrash, then settles after >= 0.5 s
  groundElev = 336;
  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 1.2);
  assert.equal(getSolidYRange().rwyNode, draped.rwyNode, 'expected rate-limit to prevent remount within 0.5 s');

  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 1.7);
  const settled = getSolidYRange();
  assert.notEqual(settled.rwyNode, draped.rwyNode, 'expected re-drape after 0.5 s cooldown');
  assert.ok(
    settled.minY >= 334 && settled.minY <= 338 && settled.maxY >= 336.4,
    `expected settled runway geometry near 336 m, got [${settled.minY.toFixed(2)}, ${settled.maxY.toFixed(2)}]`,
  );

  // 4. ensureAirport also synchronously re-drapes an already-mounted airport when ground changes > 0.75 m
  groundElev = 342;
  ctrl.ensureAirport('hiroshima', hijOrigin, groundAt);
  const ensured = getSolidYRange();
  assert.ok(
    ensured.minY >= 340 && ensured.minY <= 344 && ensured.maxY >= 342.4,
    `expected ensureAirport re-drape near 342 m, got [${ensured.minY.toFixed(2)}, ${ensured.maxY.toFixed(2)}]`,
  );

  ctrl.dispose();
});
