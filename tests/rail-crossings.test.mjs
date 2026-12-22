import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { loadLines, LINE } from '../src/scripts/hero/lines-data.ts';
import {
  buildGradeCrossings,
  buildGradeCrossingsAsync,
  createCrossingEvalResult,
  evaluateNearestActiveCrossing,
} from '../src/scripts/hero/rail-crossings.ts';

/** Helper to construct a straight horizontal rail route along z = 0 from x = 0..totalLen. */
function makeRoute(id, xs, states, stations = []) {
  const points = xs.map((x) => [x, 0]);
  const segCount = Math.max(0, points.length - 1);
  return {
    id,
    points,
    states: states ?? new Array(segCount).fill(0),
    tracks: new Array(segCount).fill(2),
    stations,
    color: '#557799',
    cars: id.startsWith('randen') ? 1 : 4,
    carLength: id.startsWith('randen') ? 14.5 : 20,
  };
}

/** Helper to create a LineFeature road segment. */
function makeRoad(ax, az, bx, bz, rank = 2, category = 1, kind = LINE.road) {
  return {
    kind,
    attr: (category << 4) | (rank & 15),
    pts: new Float32Array([ax, az, bx, bz]),
  };
}

/** Helper to construct a compact TrainFleetLike struct for unit tests. */
function makeFleet(routesSpec) {
  const routeIds = routesSpec.map((r) => r.id);
  const routeCount = routeIds.length;
  const routeServiceStart = new Int32Array(routeCount);
  const routeServiceCount = new Int32Array(routeCount);
  const allServices = [];
  for (let r = 0; r < routeCount; r++) {
    routeServiceStart[r] = allServices.length;
    const svcs = routesSpec[r].services;
    routeServiceCount[r] = svcs.length;
    for (const s of svcs) allServices.push({ route: r, ...s });
  }
  const n = allServices.length;
  const svcRoute = new Int16Array(n);
  const svcX = new Float32Array(n);
  const svcY = new Float32Array(n);
  const svcZ = new Float32Array(n);
  const svcDist = new Float32Array(n);
  const svcHalfSpan = new Float32Array(n);
  const svcSpeed = new Float32Array(n);
  const svcDir = new Int8Array(n);
  const svcVisible = new Uint8Array(n);
  const svcState = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const s = allServices[i];
    svcRoute[i] = s.route;
    svcX[i] = s.x ?? s.dist;
    svcY[i] = s.y ?? 40;
    svcZ[i] = s.z ?? 0;
    svcDist[i] = s.dist;
    svcHalfSpan[i] = s.halfSpan ?? 40;
    svcSpeed[i] = s.speed ?? 20;
    svcDir[i] = s.dir ?? 1;
    svcVisible[i] = s.visible ?? 1;
    svcState[i] = s.state ?? 0;
  }

  return {
    routeCount,
    serviceCount: n,
    routeIds,
    routeServiceStart,
    routeServiceCount,
    svcRoute,
    svcX,
    svcY,
    svcZ,
    svcDist,
    svcHalfSpan,
    svcSpeed,
    svcDir,
    svcVisible,
    svcState,
  };
}

test('filtering rules: Shinkansen, rail states/portals, road kinds/ranks/expressways', () => {
  const shinkansen = makeRoute('jr-shinkansen', [0, 100, 200, 300], [0, 0, 0]);
  const heavy = makeRoute(
    'jr-sagano',
    [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],
    // seg 0: surface (next=0 -> ok)
    // seg 1: surface (prev=0,next=0 -> ok)
    // seg 2: surface adjacent to viaduct portal (next=1 -> reject!)
    // seg 3: viaduct (1 -> reject)
    // seg 4: surface adjacent to viaduct & tunnel (prev=1,next=2 -> reject)
    // seg 5: tunnel (2 -> reject)
    // seg 6: underground (3 -> reject)
    // seg 7: surface adjacent to underground (prev=3 -> reject)
    // seg 8: surface (prev=0,next=0 -> ok)
    // seg 9: surface (prev=0 -> ok)
    [0, 0, 0, 1, 0, 2, 3, 0, 0, 0],
  );
  const tram = makeRoute('randen-main', [0, 100, 200, 300], [0, 0, 0]);

  const lines = [
    // Valid perpendicular road at x = 150 (rank 2, normal road) -> hits heavy seg 1 & tram seg 1, NOT shinkansen
    makeRoad(150, -40, 150, 40, 2, 1),
    // Portal-adjacent surface segment at x = 250 -> must be rejected on heavy (accepted on tram)
    makeRoad(250, -40, 250, 40, 2, 1),
    // Viaduct at x = 350, sandwiched portal at 450, tunnel at 550, underground at 650, portal at 750 -> all rejected on heavy
    makeRoad(350, -40, 350, 40, 3, 1),
    makeRoad(450, -40, 450, 40, 3, 1),
    makeRoad(550, -40, 550, 40, 3, 1),
    makeRoad(650, -40, 650, 40, 3, 1),
    makeRoad(750, -40, 750, 40, 3, 1),
    // Alley (rank 0) at x = 830 -> rejected
    makeRoad(830, -40, 830, 40, 0, 1),
    // Expressway (category 3) at x = 870 -> rejected
    makeRoad(870, -40, 870, 40, 4, 3),
    // Non-road features (rail & water) at x = 920 -> rejected
    makeRoad(920, -40, 920, 40, 2, 1, LINE.rail),
    makeRoad(920, -40, 920, 40, 2, 1, LINE.water),
    // Valid narrow street (rank 1, category 0) at x = 960 -> accepted on heavy seg 9
    makeRoad(960, -40, 960, 40, 1, 0),
  ];

  const table = buildGradeCrossings([shinkansen, heavy, tram], lines, (x, z) => 30 + x * 0.01 + z * 0);

  assert.equal(table.routeCount, 3);
  assert.deepEqual(table.routeIds, ['jr-shinkansen', 'jr-sagano', 'randen-main']);
  assert.equal(table.routeCountByRoute[0], 0, 'Shinkansen must have 0 grade crossings');
  assert.equal(table.routeCountByRoute[1], 2, 'jr-sagano should keep only x=150 and x=960');
  assert.equal(table.routeCountByRoute[2], 2, 'randen-main should keep x=150 and x=250');
  assert.equal(table.count, 4);

  // Verify heavy rail hits
  const h0 = table.routeStart[1];
  assert.ok(Math.abs(table.x[h0] - 150) < 1e-3);
  assert.ok(Math.abs(table.alongDist[h0] - 150) < 1e-3);
  assert.ok(Math.abs(table.y[h0] - 31.5) < 1e-3);
  assert.equal(table.roadRank[h0], 2);
  assert.equal(table.isTram[h0], 0);

  const h1 = h0 + 1;
  assert.ok(Math.abs(table.x[h1] - 960) < 1e-3);
  assert.equal(table.roadRank[h1], 1);
  assert.equal(table.isTram[h1], 0);

  // Verify tram flag
  const t0 = table.routeStart[2];
  assert.equal(table.isTram[t0], 1);
  assert.equal(table.isTram[t0 + 1], 1);
});

test('filtering rules: parallel/street-running angle threshold (|cos| <= 0.82)', () => {
  const route = makeRoute('randen-main', [0, 200, 400, 600, 800], [0, 0, 0, 0]);
  const makeAngledRoad = (cx, deg) => {
    const rad = (deg * Math.PI) / 180;
    const dx = Math.cos(rad) * 30;
    const dz = Math.sin(rad) * 30;
    return makeRoad(cx - dx, -dz, cx + dx, dz, 2, 1);
  };

  const lines = [
    makeAngledRoad(100, 10), // |cos 10°| = 0.985 > 0.82 -> reject (street-running overlap)
    makeAngledRoad(250, 30), // |cos 30°| = 0.866 > 0.82 -> reject
    makeAngledRoad(450, 38), // |cos 38°| = 0.788 <= 0.82 -> accept
    makeAngledRoad(650, 90), // |cos 90°| = 0.000 <= 0.82 -> accept
  ];

  const table = buildGradeCrossings([route], lines, () => 40);
  assert.equal(table.count, 2);
  assert.ok(Math.abs(table.x[0] - 450) < 1e-2);
  assert.ok(Math.abs(table.x[1] - 650) < 1e-2);
});

test('filtering rules: roadHeight bridge deck, transportSpans proximity, heavy-rail station exclusion, 32m clustering', () => {
  const heavy = makeRoute(
    'hankyu-kyoto',
    [0, 100, 200, 300, 400, 500, 600, 700, 800, 900],
    undefined,
    [{ code: 'STA1', distance: 500 }],
  );
  const tram = makeRoute(
    'randen-kitano',
    [0, 100, 200, 300, 400, 500, 600],
    undefined,
    [{ code: 'TRAM1', distance: 500 }],
  );

  const lines = [
    // x = 100: elevated road deck via roadHeight (+3.5 m above ground) -> rejected
    makeRoad(100, -40, 100, 40, 3, 1),
    // x = 200: inside transportSpan width=12 -> margin = 6 + 10 = 16 m (span runs at x = 212) -> rejected
    makeRoad(200, -40, 200, 40, 3, 1),
    // x = 260: outside transportSpan margin (48 m away from x = 212) -> accepted
    makeRoad(260, -40, 260, 40, 2, 1),
    // x = 515: within 35 m of station at d=500 -> rejected for heavy rail, ACCEPTED for tram!
    makeRoad(515, -40, 515, 40, 2, 1),
    // x = 560: 60 m from station (> 35 m) -> accepted for both
    makeRoad(560, -40, 560, 40, 1, 1),
    // Dual carriageway at x = 700 (rank 2) and x = 720 (rank 4) -> 20 m <= 32 m -> merges into 1 crossing (rank 4, x ~ 710)
    makeRoad(700, -40, 700, 40, 2, 1),
    makeRoad(720, -40, 720, 40, 4, 1),
    // Distinct road at x = 770 -> 70 m from cluster start -> stays separate
    makeRoad(770, -40, 770, 40, 1, 1),
  ];

  const transportSpans = [
    { kind: 'road', width: 12, level: 1, points: [[212, -50], [212, 50]] },
  ];

  const table = buildGradeCrossings([heavy, tram], lines, () => 40, {
    roadHeight: (x) => (Math.abs(x - 100) < 5 ? 43.5 : 40.2),
    transportSpans,
  });

  // Heavy rail should have: x=260, x=560, merged x=710 (rank 4), x=770
  assert.equal(table.routeCountByRoute[0], 4);
  const hs = table.routeStart[0];
  assert.ok(Math.abs(table.x[hs + 0] - 260) < 1e-2);
  assert.ok(Math.abs(table.x[hs + 1] - 560) < 1e-2);
  assert.ok(Math.abs(table.x[hs + 2] - 710) < 1e-2);
  assert.equal(table.roadRank[hs + 2], 4, 'clustered crossing keeps highest roadRank');
  assert.ok(Math.abs(table.x[hs + 3] - 770) < 1e-2);

  // Tram (ends at x=600) should have: x=260, x=515 (tram stop allowed!), x=560
  assert.equal(table.routeCountByRoute[1], 3);
  const ts = table.routeStart[1];
  assert.ok(Math.abs(table.x[ts + 0] - 260) < 1e-2);
  assert.ok(Math.abs(table.x[ts + 1] - 515) < 1e-2);
  assert.ok(Math.abs(table.x[ts + 2] - 560) < 1e-2);
});

test('strict train-sync: far/hidden/tunnel trains stay silent; approach/occupy/clear lifecycle for +1 and -1', () => {
  const route = makeRoute('jr-kyoto', [0, 500, 1000, 1500, 2000], [0, 0, 0, 0]);
  const table = buildGradeCrossings([route], [makeRoad(1000, -40, 1000, 40, 3, 1)], () => 40);
  assert.equal(table.count, 1);

  const out = createCrossingEvalResult();

  // 1. Null fleet & no rider -> strictly silent
  evaluateNearestActiveCrossing(table, null, 1000, 42, 20, 1, 0, 0, out);
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);
  assert.equal(out.crossingId, -1);

  // 2. Speed 20 m/s -> approachDist = 200 m, halfSpan = 40 m, clearMargin = 14 m.
  // Forward (dir = +1):
  //   noseD = dist + 40 -> distAhead = 1000 - (dist + 40) = 960 - dist
  //   tailD = dist - 40 -> tailPast  = (dist - 40) - 1000 = dist - 1040
  const evalFwd = (dist, extra = {}) => {
    const fleet = makeFleet([{ id: 'jr-kyoto', services: [{ dist, halfSpan: 40, speed: 20, dir: 1, ...extra }] }]);
    return evaluateNearestActiveCrossing(table, fleet, 1000, 42, 20, 1, 0, 0, out);
  };

  // Far train: dist = 750 -> distAhead = 210 > 200 -> silent
  evalFwd(750);
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);

  // Hidden train right on crossing -> silent
  evalFwd(1000, { visible: 0 });
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);

  // Elevated/tunnel/underground train right on crossing -> silent
  for (const state of [1, 2, 3]) {
    evalFwd(1000, { state });
    assert.equal(out.active, false, `state=${state} must not ring`);
    assert.equal(out.intensity, 0);
  }

  // Approaching inside approachDist: dist = 770 -> distAhead = 190 <= 200 -> active
  const ret = evalFwd(770);
  assert.equal(ret, out, 'must mutate and return out in-place');
  assert.equal(out.active, true);
  assert.ok(out.intensity > 0.99);
  assert.equal(out.crossingId, 0);
  assert.equal(out.isTram, false);

  // Occupying crossing: dist = 1000 -> active
  evalFwd(1000);
  assert.equal(out.active, true);

  // Tail just past by 10 m (<= 14 m margin): dist = 1050 -> active
  evalFwd(1050);
  assert.equal(out.active, true);

  // Tail cleared past 14 m: dist = 1055 -> tailPast = 15 > 14 -> silent!
  // Also verifies stale `out` fields are completely reset.
  evalFwd(1055);
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);
  assert.equal(out.distM, Infinity);
  assert.equal(out.pan, 0);
  assert.equal(out.crossingId, -1);

  // Reverse direction (dir = -1):
  //   noseD = dist - 40 -> distAhead = (1000 - (dist - 40)) * -1 = dist - 1040
  //   tailD = dist + 40 -> tailPast  = ((dist + 40) - 1000) * -1 = 960 - dist
  const evalRev = (dist) => {
    const fleet = makeFleet([{ id: 'jr-kyoto', services: [{ dist, halfSpan: 40, speed: 20, dir: -1 }] }]);
    return evaluateNearestActiveCrossing(table, fleet, 1000, 42, 20, 1, 0, 0, out);
  };

  evalRev(1250); // distAhead = 210 > 200 -> silent
  assert.equal(out.active, false);

  evalRev(1230); // distAhead = 190 <= 200 -> active
  assert.equal(out.active, true);

  evalRev(1000); // occupying -> active
  assert.equal(out.active, true);

  evalRev(950); // tailPast = 10 <= 14 -> active
  assert.equal(out.active, true);

  evalRev(945); // tailPast = 15 > 14 -> silent
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);
});

test('strict train-sync: speed-clamped approach distance (Randen 7 m/s -> 140 m, fast -> 220 m)', () => {
  const tram = makeRoute('randen-main', [0, 500, 1000, 1500], [0, 0, 0]);
  const table = buildGradeCrossings([tram], [makeRoad(1000, -40, 1000, 40, 2, 1)], () => 40);
  const out = createCrossingEvalResult();

  // Randen: speed = 7 m/s -> clamp(70, 140, 220) = 140 m, halfSpan = 8 m
  // noseD = dist + 8 -> distAhead = 992 - dist
  const evalTram = (dist, speed) => {
    const fleet = makeFleet([{ id: 'randen-main', services: [{ dist, halfSpan: 8, speed, dir: 1 }] }]);
    return evaluateNearestActiveCrossing(table, fleet, 1000, 42, 10, 1, 0, 0, out);
  };

  evalTram(847, 7); // distAhead = 145 > 140 -> silent
  assert.equal(out.active, false);

  evalTram(857, 7); // distAhead = 135 <= 140 -> active & isTram = true
  assert.equal(out.active, true);
  assert.equal(out.isTram, true);

  // Fast train: speed = 35 m/s -> clamp(350, 140, 220) = 220 m
  evalTram(767, 35); // distAhead = 225 > 220 -> silent
  assert.equal(out.active, false);

  evalTram(777, 35); // distAhead = 215 <= 220 -> active
  assert.equal(out.active, true);
});

test('strict train-sync: opposing double-track trains stay active until BOTH clear', () => {
  const route = makeRoute('hankyu-kyoto', [0, 500, 1000, 1500, 2000], [0, 0, 0, 0]);
  const table = buildGradeCrossings([route], [makeRoad(1000, -40, 1000, 40, 2, 1)], () => 40);
  const out = createCrossingEvalResult();

  const evalPair = (distA, distB) => {
    const fleet = makeFleet([
      {
        id: 'hankyu-kyoto',
        services: [
          { dist: distA, halfSpan: 40, speed: 20, dir: 1 },
          { dist: distB, halfSpan: 40, speed: 20, dir: -1 },
        ],
      },
    ]);
    return evaluateNearestActiveCrossing(table, fleet, 1000, 42, 20, 1, 0, 0, out);
  };

  // Both approaching -> active
  evalPair(850, 1180);
  assert.equal(out.active, true);

  // Train A cleared (1060 -> tailPast = 20 > 14), Train B still occupying (1000) -> STILL active!
  evalPair(1060, 1000);
  assert.equal(out.active, true);

  // Train A cleared (1100), Train B just past by 10 m (950) -> STILL active!
  evalPair(1100, 950);
  assert.equal(out.active, true);

  // Both cleared (A at 1120, B at 940 -> tailPast = 20 > 14) -> silent!
  evalPair(1120, 940);
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);
});

test('rider hint, stereo pan sign, distance attenuation, and nearest active crossing selection', () => {
  const route = makeRoute('jr-sagano', [0, 500, 1000, 1500], [0, 0, 0]);
  // Two crossings: id=0 at x=600, id=1 at x=900
  const table = buildGradeCrossings(
    [route],
    [makeRoad(600, -40, 600, 40, 2, 1), makeRoad(900, -40, 900, 40, 2, 1)],
    () => 40,
  );
  assert.equal(table.count, 2);

  const out = createCrossingEvalResult();

  // Rider approaching x=600 (fleet = null) triggers crossing
  evaluateNearestActiveCrossing(table, null, 600, 42, 10, 1, 0, 0, out, {
    routeId: 'jr-sagano',
    alongDist: 500,
    speedMps: 20,
    inTunnel: false,
    halfSpanM: 28,
  });
  assert.equal(out.active, true);
  assert.equal(out.crossingId, 0);

  // Rider inTunnel = true must NOT trigger crossing
  evaluateNearestActiveCrossing(table, null, 600, 42, 10, 1, 0, 0, out, {
    routeId: 'jr-sagano',
    alongDist: 580,
    speedMps: 20,
    inTunnel: true,
  });
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);

  // Rider on a different route must NOT trigger crossing
  evaluateNearestActiveCrossing(table, null, 600, 42, 10, 1, 0, 0, out, {
    routeId: 'hankyu-kyoto',
    alongDist: 580,
    speedMps: 20,
    inTunnel: false,
  });
  assert.equal(out.active, false);

  // Stereo pan sign with camera right vector (+1, 0, 0):
  // Crossing at x=600, camera at x=540 -> crossing is +60 m to the RIGHT -> pan > 0
  const activeAt0 = makeFleet([{ id: 'jr-sagano', services: [{ dist: 600, halfSpan: 30, speed: 20, dir: 1 }] }]);
  evaluateNearestActiveCrossing(table, activeAt0, 540, 40, 0, 1, 0, 0, out);
  assert.equal(out.active, true);
  assert.ok(out.pan > 0.5 && out.pan <= 0.88, `expected positive right pan, got ${out.pan}`);

  // Camera at x=660 -> crossing is -60 m to the LEFT -> pan < 0
  evaluateNearestActiveCrossing(table, activeAt0, 660, 40, 0, 1, 0, 0, out);
  assert.equal(out.active, true);
  assert.ok(out.pan < -0.5 && out.pan >= -0.88, `expected negative left pan, got ${out.pan}`);

  // Camera facing along +X (right vector = (0, 0, 1)) directly on axis -> pan == 0
  evaluateNearestActiveCrossing(table, activeAt0, 540, 40, 0, 0, 0, 1, out);
  assert.equal(out.active, true);
  assert.ok(Math.abs(out.pan) < 1e-6);

  // Distance attenuation midpoint: dist3d = (22 + 340) / 2 = 181 m -> intensity = 0.5
  evaluateNearestActiveCrossing(table, activeAt0, 600, 40, 181, 1, 0, 0, out);
  assert.equal(out.active, true);
  assert.ok(Math.abs(out.intensity - 0.5) < 1e-4, `expected 0.5 at midpoint, got ${out.intensity}`);

  // Beyond 340 m fade end -> silent
  evaluateNearestActiveCrossing(table, activeAt0, 600, 40, 350, 1, 0, 0, out);
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);

  // Nearest active crossing selection: camera is closer to x=600 (inactive) than x=900 (active)
  const activeAt1 = makeFleet([{ id: 'jr-sagano', services: [{ dist: 900, halfSpan: 30, speed: 20, dir: 1 }] }]);
  evaluateNearestActiveCrossing(table, activeAt1, 700, 40, 0, 1, 0, 0, out);
  assert.equal(out.active, true);
  assert.equal(out.crossingId, 1, 'ignores closer inactive crossing and selects active crossing at x=900');

  // When BOTH are active, picks the closer one (x=600 at 100 m vs x=900 at 200 m)
  const bothActive = makeFleet([
    {
      id: 'jr-sagano',
      services: [
        { dist: 600, halfSpan: 30, speed: 20, dir: 1 },
        { dist: 900, halfSpan: 30, speed: 20, dir: 1 },
      ],
    },
  ]);
  evaluateNearestActiveCrossing(table, bothActive, 700, 40, 0, 1, 0, 0, out);
  assert.equal(out.active, true);
  assert.equal(out.crossingId, 0);
  assert.ok(Math.abs(out.distM - 100) < 1e-3);
});

test('real Kyoto data smoke test: accuracy, zero Shinkansen crossings, async parity, and fast build', async (t) => {
  const root = new URL('../public/kyoto/', import.meta.url);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const file = String(url).split('/').pop();
    return new Response(await readFile(new URL(file, root)));
  });

  const [railwaysPack, spansPack, lines] = await Promise.all([
    readFile(new URL('railways.json.gz', root)).then((buf) => JSON.parse(gunzipSync(buf))),
    readFile(new URL('transport-spans.json.gz', root)).then((buf) => JSON.parse(gunzipSync(buf))),
    loadLines(),
  ]);

  const ground = () => 42;
  const opts = { transportSpans: spansPack.paths };

  // Warm once, then time synchronous build.
  const tCold0 = performance.now();
  const table = buildGradeCrossings(railwaysPack.routes, lines, ground, opts);
  const coldMs = performance.now() - tCold0;

  const tWarm0 = performance.now();
  const tableWarm = buildGradeCrossings(railwaysPack.routes, lines, ground, opts);
  const warmMs = performance.now() - tWarm0;

  // Shared CI runners can experience parallel CPU jitter; keep generous upper bounds
  // while still catching accidental O(N^2) regressions.
  assert.ok(coldMs < 600, `cold Kyoto crossing build should stay fast (got ${coldMs.toFixed(1)} ms)`);
  assert.ok(warmMs < 250, `warm Kyoto crossing build should stay fast (got ${warmMs.toFixed(1)} ms)`);

  // Verify async builder matches sync builder bit-for-bit.
  let yieldCalls = 0;
  const tableAsync = await buildGradeCrossingsAsync(railwaysPack.routes, lines, ground, {
    transportSpans: spansPack.paths,
    yieldSlice: async () => {
      yieldCalls++;
    },
  });

  assert.equal(tableAsync.count, table.count);
  assert.equal(tableWarm.count, table.count);
  assert.deepEqual(tableAsync.routeIds, table.routeIds);
  assert.deepEqual(Array.from(tableAsync.routeStart), Array.from(table.routeStart));
  assert.deepEqual(Array.from(tableAsync.routeCountByRoute), Array.from(table.routeCountByRoute));
  assert.deepEqual(Array.from(tableAsync.routeIndex), Array.from(table.routeIndex));
  assert.deepEqual(Array.from(tableAsync.alongDist), Array.from(table.alongDist));
  assert.deepEqual(Array.from(tableAsync.x), Array.from(table.x));
  assert.deepEqual(Array.from(tableAsync.y), Array.from(table.y));
  assert.deepEqual(Array.from(tableAsync.z), Array.from(table.z));
  assert.deepEqual(Array.from(tableAsync.roadRank), Array.from(table.roadRank));
  assert.deepEqual(Array.from(tableAsync.isTram), Array.from(table.isTram));
  assert.ok(yieldCalls >= 0);

  // Domain invariants on real Kyoto railway network.
  assert.ok(
    table.count >= 60 && table.count <= 200,
    `expected 60..200 real Kyoto crossings, got ${table.count}`,
  );

  const shinkansenIdx = table.routeIds.indexOf('jr-shinkansen');
  assert.ok(shinkansenIdx >= 0, 'jr-shinkansen route exists in dataset');
  assert.equal(table.routeCountByRoute[shinkansenIdx], 0, 'jr-shinkansen must have 0 grade crossings');

  const randenMainIdx = table.routeIds.indexOf('randen-main');
  assert.ok(randenMainIdx >= 0, 'randen-main route exists in dataset');
  assert.ok(
    table.routeCountByRoute[randenMainIdx] > 20,
    `randen-main must have > 20 crossings, got ${table.routeCountByRoute[randenMainIdx]}`,
  );

  // Structural integrity of SoA partitions.
  let totalCheck = 0;
  for (let r = 0; r < table.routeCount; r++) {
    const start = table.routeStart[r];
    const cnt = table.routeCountByRoute[r];
    assert.equal(start, totalCheck);
    totalCheck += cnt;
    const expectTram = table.routeIds[r].startsWith('randen') ? 1 : 0;
    for (let i = 0; i < cnt; i++) {
      const idx = start + i;
      assert.equal(table.routeIndex[idx], r);
      assert.equal(table.isTram[idx], expectTram);
      assert.ok(Number.isFinite(table.x[idx]) && Number.isFinite(table.y[idx]) && Number.isFinite(table.z[idx]));
      assert.ok(table.roadRank[idx] >= 1 && table.roadRank[idx] <= 4);
      if (i > 0) assert.ok(table.alongDist[idx] >= table.alongDist[idx - 1]);
    }
  }
  assert.equal(totalCheck, table.count);

  // End-to-end live evaluation against the first real Randen crossing.
  const firstRanden = table.routeStart[randenMainIdx];
  const out = createCrossingEvalResult();
  const camX = table.x[firstRanden] + 25;
  const camY = table.y[firstRanden] + 4;
  const camZ = table.z[firstRanden];

  // No train near crossing -> strictly silent
  evaluateNearestActiveCrossing(
    table,
    makeFleet([{ id: 'randen-main', services: [{ dist: table.alongDist[firstRanden] + 500, halfSpan: 8, speed: 7, dir: 1 }] }]),
    camX, camY, camZ,
    1, 0, 0,
    out,
  );
  assert.equal(out.active, false);
  assert.equal(out.intensity, 0);

  // Train approaching inside 140 m -> activates with isTram = true
  evaluateNearestActiveCrossing(
    table,
    makeFleet([{ id: 'randen-main', services: [{ dist: table.alongDist[firstRanden] - 80, halfSpan: 8, speed: 7, dir: 1 }] }]),
    camX, camY, camZ,
    1, 0, 0,
    out,
  );
  assert.equal(out.active, true);
  assert.equal(out.crossingId, firstRanden);
  assert.equal(out.isTram, true);
  assert.ok(out.intensity > 0.9);
  assert.ok(out.pan < 0, 'crossing is west (-X) of camera with right=(+1,0,0) so pan < 0');

  // Verify cooperative async slicing yields when work crosses the 3 ms slice budget.
  let forcedYields = 0;
  const slowGround = () => {
    const start = performance.now();
    while (performance.now() - start < 0.15) { /* simulate slower mobile ground lookup */ }
    return 42;
  };
  const tableSlowAsync = await buildGradeCrossingsAsync(railwaysPack.routes, lines, slowGround, {
    transportSpans: spansPack.paths,
    yieldSlice: async () => {
      forcedYields++;
    },
  });
  assert.equal(tableSlowAsync.count, table.count);
  assert.ok(forcedYields >= 2, `expected cooperative async builder to yield multiple times, got ${forcedYields}`);

  // Stationary trains & paused rail riders (speed === 0) must NEVER ring grade crossings.
  evaluateNearestActiveCrossing(
    table,
    makeFleet([{ id: 'randen-main', services: [{ dist: table.alongDist[firstRanden] - 40, halfSpan: 8, speed: 0, dir: 1 }] }]),
    camX, camY, camZ,
    1, 0, 0,
    out,
    { routeId: 'randen-main', alongDist: table.alongDist[firstRanden] - 40, speedMps: 0, inTunnel: false },
  );
  assert.equal(out.active, false, 'stationary train and paused rider must keep crossing strictly silent');
  assert.equal(out.intensity, 0);
});
