import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  AIRPORT_RUNWAYS,
  AIRPORTS_CATALOG,
  ATC_TOWERS,
  getAirportByCode,
  metricScaleAtLat,
  resolveAirportLedgerElevation,
} from '../src/scripts/hero/airports-data.ts';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import {
  EAGLE_PERCH_HEIGHT,
  createInitialBirdState,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';
import {
  sampleSafeElevation,
  shouldHoldLowAltitudeDescent,
} from '../src/scripts/hero/navigation-plan.ts';
import { JAPAN_BOUNDS } from '../src/scripts/hero/render-origin.ts';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const Module = require('node:module');

function loadAirportsBundle() {
  const result = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export {
          HANEDA_COLLIDER_SOURCE_ID,
          buildAirportColliderPrimitives,
          createNationwideAirports,
        } from './src/scripts/hero/airports.ts';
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

test('resolveAirportLedgerElevation and getAirportByCode resolve all 11 Japanese airports accurately and return null far away', () => {
  // Code lookups across IATA, ICAO, and AirportId (case-insensitive)
  assert.equal(getAirportByCode('HIJ')?.id, 'hiroshima');
  assert.equal(getAirportByCode('hij')?.elevationM, 331);
  assert.equal(getAirportByCode('RJOA')?.id, 'hiroshima');
  assert.equal(getAirportByCode('HND')?.id, 'haneda');
  assert.equal(getAirportByCode('RJTT')?.elevationM, 6);
  assert.equal(getAirportByCode('KIX')?.elevationM, 5);
  assert.equal(getAirportByCode('ITM')?.elevationM, 12);
  assert.equal(getAirportByCode('UNKNOWN'), null);

  // Every cataloged airport resolves its exact surveyed AIP field elevation at center
  for (const meta of AIRPORTS_CATALOG) {
    const p = toLocal(meta.lat, meta.lon);
    assert.equal(
      resolveAirportLedgerElevation(p.x, p.z),
      meta.elevationM,
      `expected ledger elevation ${meta.elevationM} m at ${meta.iata} center`,
    );
  }

  // Hiroshima (331 m) resolves at both thresholds of runway HIJ-10 and rejects > 6 km away
  const hij = getAirportByCode('HIJ');
  const hijRwy = AIRPORT_RUNWAYS.find((r) => r.id === 'hij-10');
  const hijStart = toLocal(hijRwy.start[0], hijRwy.start[1]);
  const hijEnd = toLocal(hijRwy.end[0], hijRwy.end[1]);
  assert.equal(resolveAirportLedgerElevation(hijStart.x, hijStart.z), 331);
  assert.equal(resolveAirportLedgerElevation(hijEnd.x, hijEnd.z), 331);

  const hijCenter = toLocal(hij.lat, hij.lon);
  const { sx: hijSx } = metricScaleAtLat(hij.lat);
  assert.equal(resolveAirportLedgerElevation(hijCenter.x + 5900 / hijSx, hijCenter.z, 6000), 331);
  assert.equal(resolveAirportLedgerElevation(hijCenter.x + 6100 / hijSx, hijCenter.z, 6000), null);

  // All 4 Haneda runways (including offshore D-runway HND-05) resolve to 6 m within default 6 km radius
  for (const rwy of AIRPORT_RUNWAYS.filter((r) => r.airportId === 'haneda')) {
    const mid = toLocal((rwy.start[0] + rwy.end[0]) * 0.5, (rwy.start[1] + rwy.end[1]) * 0.5);
    assert.equal(resolveAirportLedgerElevation(mid.x, mid.z), 6, `expected 6 m on ${rwy.id}`);
  }

  // Non-airport landmarks return null
  const nonAirports = [
    [35.360626, 138.727363], // Mt. Fuji
    [35.710063, 139.810700], // Tokyo Skytree (~18 km north of Haneda)
    [34.295972, 132.319822], // Miyajima (~57 km west of Hiroshima Airport)
    [35.0036, 135.7595],     // Kyoto center
  ];
  for (const [lat, lon] of nonAirports) {
    const p = toLocal(lat, lon);
    assert.equal(resolveAirportLedgerElevation(p.x, p.z), null, `expected null at (${lat}, ${lon})`);
  }

  // Invalid inputs guard
  assert.equal(resolveAirportLedgerElevation(NaN, 0), null);
  assert.equal(resolveAirportLedgerElevation(hijCenter.x, hijCenter.z, 0), null);
  assert.equal(resolveAirportLedgerElevation(hijCenter.x, hijCenter.z, -500), null);

  // Combined safety check: unloaded Hiroshima Airport anchors at 331 m; unloaded Mt. Fuji holds descent
  const hijSample = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: null,
    airportElevationM: resolveAirportLedgerElevation(hijCenter.x, hijCenter.z),
  });
  assert.deepEqual(hijSample, { y: 331, loaded: true, source: 'airport-ledger' });
  assert.equal(shouldHoldLowAltitudeDescent(hijSample, 50), false);

  const fuji = toLocal(35.360626, 138.727363);
  const fujiSample = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: null,
    airportElevationM: resolveAirportLedgerElevation(fuji.x, fuji.z),
  });
  assert.deepEqual(fujiSample, { y: 0, loaded: false, source: 'unloaded' });
  assert.equal(shouldHoldLowAltitudeDescent(fujiSample, 180), true);
});

test('createNationwideAirports anchors Hiroshima at 331 m when DEM is unloaded and reconciles smoothly with real DEM', () => {
  const { createNationwideAirports, createEnv } = loadAirportsBundle();
  const env = createEnv();

  const hij = getAirportByCode('HIJ');
  const hijLocal = toLocal(hij.lat, hij.lon);
  const { sx, sy } = metricScaleAtLat(hij.lat);
  const hijOrigin = { ox: hijLocal.x, oz: hijLocal.z, sx, sy, inKansai: false };

  let demLoaded = false;
  let demElev = 332.8;
  const sampleGround = () =>
    demLoaded
      ? { y: demElev, loaded: true, source: 'nationwide' }
      : { y: 0, loaded: false, source: 'unloaded' };
  const groundAt = () => (demLoaded ? demElev : 0);

  const ctrl = createNationwideAirports(env, { sampleGround });

  const getSolidMinMaxY = () => {
    const rwyNode = ctrl.runwayGroup.getObjectByName('nationwide-airport-runways-hiroshima');
    assert.ok(rwyNode, 'expected hiroshima runwayNode mounted');
    const solid = rwyNode.getObjectByName('nationwide-airport-runways-hiroshima-solid');
    assert.ok(solid && solid.geometry);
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

  // 1. Mount before DEM arrives: must anchor immediately to Hiroshima's 331 m ledger elevation (never 0 m!)
  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 1.0);
  assert.ok(ctrl.getMountedIds().includes('hiroshima'));

  const initial = getSolidMinMaxY();
  assert.ok(
    initial.minY >= 329 && initial.minY <= 333 && initial.maxY >= 331.4,
    `expected unloaded Hiroshima anchored near 331 m, got [${initial.minY.toFixed(2)}, ${initial.maxY.toFixed(2)}]`,
  );
  const hijTower = ctrl.towerGroup.getObjectByName('nationwide-airport-tower-hiroshima');
  assert.ok(hijTower && Math.abs(hijTower.position.y - 331) < 1e-3, `expected tower at 331 m, got ${hijTower?.position.y}`);

  // 2. Real DEM streams in at 332.8 m: reconciles smoothly by +1.8 m without jumping from 0 m
  demLoaded = true;
  ctrl.update(hijLocal.x, hijLocal.z, hijOrigin, groundAt, 2.0);
  const reconciled = getSolidMinMaxY();
  assert.notEqual(reconciled.rwyNode, initial.rwyNode, 'expected smooth re-drape on >0.75 m DEM delta');
  assert.ok(
    reconciled.minY >= 331 && reconciled.minY <= 335 && reconciled.maxY >= 333.2,
    `expected reconciled Hiroshima near 332.8 m, got [${reconciled.minY.toFixed(2)}, ${reconciled.maxY.toFixed(2)}]`,
  );
  const hijTowerAfter = ctrl.towerGroup.getObjectByName('nationwide-airport-tower-hiroshima');
  assert.ok(hijTowerAfter && Math.abs(hijTowerAfter.position.y - 332.8) < 1e-3);

  ctrl.dispose();

  // 3. Also verify NaN groundAt sentinel (without sampleGround) anchors cleanly to 331 m
  const ctrl2 = createNationwideAirports(env);
  ctrl2.ensureAirport('hiroshima', hijOrigin, () => NaN);
  const hijTower2 = ctrl2.towerGroup.getObjectByName('nationwide-airport-tower-hiroshima');
  assert.ok(hijTower2 && Math.abs(hijTower2.position.y - 331) < 1e-3);
  ctrl2.dispose();
});

test('Haneda (HND) control tower and terminal rooftop colliders match rendered roofs, support eagle landing & re-takeoff, and unregister cleanly', () => {
  const { HANEDA_COLLIDER_SOURCE_ID, buildAirportColliderPrimitives, createNationwideAirports, createEnv } =
    loadAirportsBundle();
  assert.equal(HANEDA_COLLIDER_SOURCE_ID, 'nationwide-airport-HND');

  const hnd = getAirportByCode('HND');
  const hndLocal = toLocal(hnd.lat, hnd.lon);
  const { sx, sy } = metricScaleAtLat(hnd.lat);
  const hndTower = ATC_TOWERS.find((t) => t.id === 'haneda');
  const towerPos = toLocal(hndTower.lat, hndTower.lon);
  const { sx: tSx, sy: tSy } = metricScaleAtLat(hndTower.lat);

  // 1. Direct verification of buildAirportColliderPrimitives('haneda', 6)
  const baseY = 6;
  const primitives = buildAirportColliderPrimitives('haneda', baseY);
  assert.ok(primitives.length >= 20, `expected tower + curved terminal + skylight + hangar primitives, got ${primitives.length}`);
  assert.equal(buildAirportColliderPrimitives('HND', baseY).length, primitives.length);
  assert.equal(buildAirportColliderPrimitives(hnd, baseY).length, primitives.length);

  const directCollider = createBuildingColliderWorld();
  directCollider.registerPrimitiveSource(HANEDA_COLLIDER_SOURCE_ID, primitives);

  // Control tower rooftop heights:
  // - Radome center top: baseY + (116 - 11.5) + 14.4 = 6 + 118.9 = 124.9 m
  // - Sun-visor terrace (24 × 24 m, sampled 8 m off-center): baseY + 104.5 + 9.6 = 120.1 m
  // - Base operations podium (34 × 28 m, sampled 15 m off-center): baseY + 14.0 = 20.0 m
  const radomeRoofY = directCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7);
  const visorRoofY = directCollider.roofHeightAt(towerPos.x + 8 / tSx, towerPos.z, 0.7);
  const podiumRoofY = directCollider.roofHeightAt(towerPos.x + 15 / tSx, towerPos.z, 0.7);
  const clearAirY = directCollider.roofHeightAt(towerPos.x + 30 / tSx, towerPos.z, 0.7);

  assert.ok(radomeRoofY !== null && Math.abs(radomeRoofY - 124.9) < 0.05, `radomeRoofY=${radomeRoofY}`);
  assert.ok(visorRoofY !== null && Math.abs(visorRoofY - 120.1) < 0.05, `visorRoofY=${visorRoofY}`);
  assert.ok(podiumRoofY !== null && Math.abs(podiumRoofY - 20.0) < 0.05, `podiumRoofY=${podiumRoofY}`);
  assert.equal(clearAirY, null, 'expected clear airspace outside tower podium');

  // Terminal concourse & skylight rooftop heights (pick skylight OBB with highest terminal yTop)
  const terminalObbs = primitives.filter((p) => p.kind === 'obb');
  assert.ok(terminalObbs.length >= 15, 'expected curved terminal segments + roof slabs + skylight + hangars');
  const skylight = terminalObbs.reduce((best, p) => (p.yTop > best.yTop ? p : best), terminalObbs[0]);
  // Expected skylight top = baseY (6) + deckOffset (0.45) + H (22) + 2.4 + 4.2 = 35.05 m
  assert.ok(Math.abs(skylight.yTop - 35.05) < 0.05, `skylight yTop=${skylight.yTop}`);
  const skylightRoofY = directCollider.roofHeightAt(skylight.x, skylight.z, 0.7);
  assert.ok(skylightRoofY !== null && Math.abs(skylightRoofY - 35.05) < 0.05, `skylightRoofY=${skylightRoofY}`);

  // All 4 Haneda runways must stay 100% clear of rooftop colliders so airliners never clip
  for (const rwy of AIRPORT_RUNWAYS.filter((r) => r.airportId === 'haneda')) {
    const a = toLocal(rwy.start[0], rwy.start[1]);
    const b = toLocal(rwy.end[0], rwy.end[1]);
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const wx = a.x + (b.x - a.x) * frac;
      const wz = a.z + (b.z - a.z) * frac;
      assert.equal(
        directCollider.roofHeightAt(wx, wz, 2.0),
        null,
        `runway ${rwy.id} at t=${frac} must have zero collider obstruction`,
      );
    }
  }

  // 2. Real Golden Eagle rooftop landing & re-takeoff clearance on Haneda control tower visor deck
  //    AND Haneda terminal skylight roof using stepBirdFlight!
  const flatGround = () => baseY;
  const landingTargets = [
    { name: 'Haneda ATC tower visor roof', x: towerPos.x + 8 / tSx, z: towerPos.z, expectedRoofY: 120.1 },
    { name: 'Haneda terminal skylight roof', x: skylight.x, z: skylight.z, expectedRoofY: 35.05 },
  ];

  for (const target of landingTargets) {
    const eagle = createInitialBirdState(
      { x: target.x, y: target.expectedRoofY + 6, z: target.z },
      0,
      -5,
      flatGround,
      JAPAN_BOUNDS,
      0.6,
      flatGround,
      directCollider,
    );
    // Position eagle directly over the target rooftop in slow approach flare
    eagle.x = target.x;
    eagle.z = target.z;
    eagle.y = target.expectedRoofY + 5.5;
    eagle.speed = 6;
    eagle.pitchDeg = -4;

    let landed = false;
    for (let i = 0; i < 420; i++) {
      // Keep eagle centered gently over the rooftop during flare descent
      if (eagle.phase !== 'landed') {
        eagle.x = target.x;
        eagle.z = target.z;
      }
      stepBirdFlight(
        eagle,
        { steerX: 0, steerY: -0.2, boost: false, speedMult: 0.6, brake: true },
        1 / 60,
        flatGround,
        JAPAN_BOUNDS,
        flatGround,
        directCollider,
      );
      if (eagle.phase === 'landed') {
        landed = true;
        break;
      }
    }
    assert.equal(landed, true, `eagle failed to land on ${target.name} (phase=${eagle.phase}, y=${eagle.y.toFixed(2)})`);
    assert.ok(
      Math.abs(eagle.y - (target.expectedRoofY + EAGLE_PERCH_HEIGHT)) < 0.08,
      `${target.name}: expected eagle perch at ${(target.expectedRoofY + EAGLE_PERCH_HEIGHT).toFixed(2)} m, got ${eagle.y.toFixed(2)} m`,
    );

    // Re-takeoff clearance: trigger takeoff + boost and verify eagle launches cleanly into flying phase
    let sawTakeoff = false;
    let airborneAgain = false;
    for (let i = 0; i < 240; i++) {
      stepBirdFlight(
        eagle,
        { steerX: 0, steerY: 0.6, boost: true, speedMult: 1.0, takeoff: i === 0 },
        1 / 60,
        flatGround,
        JAPAN_BOUNDS,
        flatGround,
        directCollider,
      );
      if (eagle.phase === 'takeoff') sawTakeoff = true;
      if (sawTakeoff && eagle.phase === 'flying') {
        airborneAgain = true;
        break;
      }
    }
    assert.equal(sawTakeoff, true, `${target.name}: expected takeoff phase on relaunch`);
    assert.equal(airborneAgain, true, `${target.name}: expected clean transition back to flying phase`);
    assert.ok(
      eagle.y > target.expectedRoofY + 12,
      `${target.name}: expected eagle climbing clear above roof (${eagle.y.toFixed(2)} vs ${target.expectedRoofY})`,
    );
  }

  // 3. Full controller lifecycle: register on mount, match rendered geometry, update on redrape,
  //    unregister on departure (>66 km) AND on dispose()!
  const env = createEnv();
  const worldCollider = createBuildingColliderWorld();
  const ctrl = createNationwideAirports(env, { collider: worldCollider });

  assert.equal(worldCollider.sourceCount, 0);
  assert.equal(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7), null);

  let groundElev = 6;
  const dynGround = () => groundElev;
  const hndOrigin = { ox: hndLocal.x, oz: hndLocal.z, sx, sy, inKansai: false };

  // Approach Haneda -> mounts & registers 'nationwide-airport-HND'
  ctrl.update(hndLocal.x, hndLocal.z, hndOrigin, dynGround, 1.0);
  assert.ok(ctrl.getMountedIds().includes('haneda'));
  assert.equal(worldCollider.sourceCount, 1, 'expected Haneda collider source registered on mount');
  assert.ok(Math.abs(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7) - 124.9) < 0.05);
  assert.ok(Math.abs(worldCollider.roofHeightAt(skylight.x, skylight.z, 0.7) - 35.05) < 0.05);

  // Compare collider skylight top directly against rendered Haneda solid runway/terminal mesh vertices
  const hndSolid = ctrl.runwayGroup.getObjectByName('nationwide-airport-runways-haneda-solid');
  assert.ok(hndSolid && hndSolid.geometry);
  const posAttr = hndSolid.geometry.getAttribute('position');
  let maxRenderedTerminalY = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const y = posAttr.getY(i);
    if (y > maxRenderedTerminalY) maxRenderedTerminalY = y;
  }
  assert.ok(
    Math.abs(maxRenderedTerminalY - 35.05) < 0.1,
    `rendered terminal maxY (${maxRenderedTerminalY.toFixed(2)}) should match collider skylight roof (35.05)`,
  );

  // Late DEM shift (6 m -> 9 m) re-drapes Haneda and updates collider roof heights without leaking sources
  groundElev = 9;
  ctrl.update(hndLocal.x, hndLocal.z, hndOrigin, dynGround, 2.0);
  assert.equal(worldCollider.sourceCount, 1);
  assert.ok(Math.abs(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7) - 127.9) < 0.05);
  assert.ok(Math.abs(worldCollider.roofHeightAt(skylight.x, skylight.z, 0.7) - 38.05) < 0.05);

  // Leave Haneda (>66 km away, back in Kyoto) -> strictly unregisters 'nationwide-airport-HND'
  const kyotoOrigin = { ox: 0, oz: 0, sx: 1, sy: 1, inKansai: true };
  ctrl.update(0, 0, kyotoOrigin, dynGround, 3.0);
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(worldCollider.sourceCount, 0, 'leaving Haneda must unregister collider source with zero leaks');
  assert.equal(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7), null);
  assert.equal(worldCollider.roofHeightAt(skylight.x, skylight.z, 0.7), null);

  // Mount via ensureAirport then call dispose() -> strictly unregisters 'nationwide-airport-HND'
  ctrl.ensureAirport('haneda', hndOrigin, dynGround);
  assert.equal(worldCollider.sourceCount, 1);
  assert.ok(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7) !== null);

  ctrl.dispose();
  assert.equal(worldCollider.sourceCount, 0, 'dispose() must unregister Haneda collider source');
  assert.equal(worldCollider.roofHeightAt(towerPos.x, towerPos.z, 0.7), null);
});
