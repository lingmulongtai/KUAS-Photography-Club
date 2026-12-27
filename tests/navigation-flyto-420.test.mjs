import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UNLOADED_MIN_SAFE_AGL_M,
  NATIONWIDE_PRELOAD_DIST_M,
  NATIONWIDE_TELEPORT_DIST_M,
  createFlyToCoordinator,
  createNavigationGate,
  planNationwideFlyTo,
  runGuardedNavigation,
  sampleSafeElevation,
  shouldHoldLowAltitudeDescent,
} from '../src/scripts/hero/navigation-plan.ts';
import { NATIONWIDE_LANDMARKS, VIEWS, isNationwideView } from '../src/scripts/hero/views.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('exact preload (25 km) and teleport (60 km) boundary thresholds behave deterministically without recursion', () => {
  assert.equal(NATIONWIDE_PRELOAD_DIST_M, 25_000);
  assert.equal(NATIONWIDE_TELEPORT_DIST_M, 60_000);

  const cases = [
    { dist: 24_999, hasNw: true, preloaded: false, needsPreload: false, transition: 'fly' },
    { dist: 25_000, hasNw: true, preloaded: false, needsPreload: false, transition: 'fly' },
    { dist: 25_001, hasNw: true, preloaded: false, needsPreload: true, transition: 'fly' },
    { dist: 25_001, hasNw: true, preloaded: true, needsPreload: false, transition: 'fly' },
    { dist: 59_999, hasNw: true, preloaded: false, needsPreload: true, transition: 'fly' },
    { dist: 59_999, hasNw: true, preloaded: true, needsPreload: false, transition: 'fly' },
    { dist: 60_000, hasNw: true, preloaded: false, needsPreload: true, transition: 'fly' },
    { dist: 60_000, hasNw: true, preloaded: true, needsPreload: false, transition: 'fly' },
    { dist: 60_001, hasNw: true, preloaded: false, needsPreload: true, transition: 'teleport' },
    { dist: 60_001, hasNw: true, preloaded: true, needsPreload: false, transition: 'teleport' },
    // Cold nationwide boot (< 25 km) still preloads once, then never re-enters preload.
    { dist: 10_000, hasNw: false, preloaded: false, needsPreload: true, transition: 'fly' },
    { dist: 10_000, hasNw: false, preloaded: true, needsPreload: false, transition: 'fly' },
  ];

  for (const c of cases) {
    const plan = planNationwideFlyTo({
      fromX: 0,
      fromZ: 0,
      destX: c.dist,
      destZ: 0,
      hasNationwide: c.hasNw,
      isNationwideTarget: true,
      alreadyPreloaded: c.preloaded,
    });
    assert.equal(Math.round(plan.distM), c.dist);
    assert.equal(
      plan.needsPreload,
      c.needsPreload,
      `dist=${c.dist} hasNw=${c.hasNw} preloaded=${c.preloaded} expected needsPreload=${c.needsPreload}`,
    );
    assert.equal(
      plan.transition,
      c.transition,
      `dist=${c.dist} expected transition=${c.transition}`,
    );
  }

  // Non-nationwide targets never trigger nationwide preload or nationwide teleport.
  const localPlan = planNationwideFlyTo({
    fromX: 0,
    fromZ: 0,
    destX: 90_000,
    destZ: 0,
    hasNationwide: false,
    isNationwideTarget: false,
  });
  assert.equal(localPlan.needsPreload, false);
  assert.equal(localPlan.transition, 'fly');
});

test('all 3080 directed pairs across all 56 nationwide views terminate in 1 transition with ZERO preload loops', async () => {
  assert.equal(NATIONWIDE_LANDMARKS.length, 56, 'expected 56 nationwide landmarks (21 baseline + 6 Mt. Fuji scenic + 8 Wave 2 + 10 Wave 3 + 10 Wave 4 + Tocho)');

  const ids = NATIONWIDE_LANDMARKS.map((m) => m.id);
  for (const id of ids) {
    assert.equal(isNationwideView(id), true, `expected ${id} to be classified as nationwide view`);
  }

  const midBandEyePairs = [];
  let totalPairs = 0;

  for (const fromId of ids) {
    const fromView = VIEWS[fromId];
    for (const toId of ids) {
      if (fromId === toId) continue;
      totalPairs += 1;

      // Exact scene.ts runtime camera distance: camWorldPos starts at fromView.eye -> destPt
      let camPos = { x: fromView.eye.x, z: fromView.eye.z };
      const loadingStates = [];
      let preloadCalls = 0;
      let flyCalls = 0;
      let teleportCalls = 0;

      const coord = createFlyToCoordinator({
        onAreaLoading: (v) => loadingStates.push(v),
        resolveTarget: (target) => {
          const v = VIEWS[target];
          const pt = v.orbit?.center ?? v.ref;
          return {
            isNationwideTarget: isNationwideView(target),
            destX: pt.x,
            destZ: pt.z,
          };
        },
        getFromPosition: () => camPos,
        hasNationwide: () => true,
        ensureNationwide: async () => ({ id: 'nw-bundle' }),
        preloadNationwideArea: async () => {
          preloadCalls += 1;
          assert.ok(preloadCalls <= 1, `INFINITE PRELOAD LOOP detected on ${fromId} -> ${toId}`);
        },
        teleport: (target) => {
          teleportCalls += 1;
          const v = VIEWS[target];
          camPos = { x: v.eye.x, z: v.eye.z };
        },
        fly: (target) => {
          flyCalls += 1;
          const v = VIEWS[target];
          camPos = { x: v.eye.x, z: v.eye.z };
        },
      });

      const outcome = await coord.flyTo(toId);
      assert.equal(outcome.status, 'completed', `${fromId} -> ${toId} did not complete`);
      assert.equal(coord.gate.waiting, false, `${fromId} -> ${toId} left waitingForGround stuck`);
      assert.equal(flyCalls + teleportCalls, 1, `${fromId} -> ${toId} must commit exactly 1 transition`);
      assert.ok(preloadCalls <= 1, `${fromId} -> ${toId} preloaded ${preloadCalls} times`);
      assert.equal(outcome.preloadCount, preloadCalls);

      if (outcome.plan.distM > NATIONWIDE_PRELOAD_DIST_M && outcome.plan.distM <= NATIONWIDE_TELEPORT_DIST_M) {
        midBandEyePairs.push(`${fromId}->${toId}`);
        assert.equal(preloadCalls, 1, `25-60 km pair ${fromId} -> ${toId} must preload exactly once`);
        assert.equal(flyCalls, 1, `25-60 km pair ${fromId} -> ${toId} must transition via fly`);
        assert.equal(teleportCalls, 0, `25-60 km pair ${fromId} -> ${toId} must not teleport`);
        assert.equal(outcome.transition, 'fly');
        assert.deepEqual(loadingStates, [true, false]);
      } else if (outcome.plan.distM > NATIONWIDE_TELEPORT_DIST_M) {
        assert.equal(preloadCalls, 1, `>60 km pair ${fromId} -> ${toId} must preload once`);
        assert.equal(teleportCalls, 1, `>60 km pair ${fromId} -> ${toId} must transition via teleport`);
        assert.equal(flyCalls, 0);
        assert.equal(outcome.transition, 'teleport');
        assert.deepEqual(loadingStates, [true, false]);
      } else {
        assert.equal(preloadCalls, 0, `<=25 km warm pair ${fromId} -> ${toId} skips preload`);
        assert.equal(flyCalls, 1, `<=25 km pair ${fromId} -> ${toId} transitions via fly`);
        assert.equal(teleportCalls, 0);
        assert.equal(outcome.transition, 'fly');
        assert.deepEqual(loadingStates, []);
      }
    }
  }

  assert.equal(totalPairs, 3080, '56 × 55 directed pairs must equal 3080');
  assert.ok(midBandEyePairs.length >= 11, `expected >= 11 pairs in 25-60 km band, got ${midBandEyePairs.length}: ${midBandEyePairs.join(', ')}`);

  const expectedMidBand = [
    'nagoyaCastle->centrair',
    'centrair->nagoyaCastle',
    'sapporo->newChitose',
    'newChitose->sapporo',
    'tokyoSkytree->yokohama',
    'yokohama->tokyoSkytree',
    'tokyoSkytree->narita',
    'narita->tokyoSkytree',
    'rainbowBridge->narita',
    'miyajima->hiroshimaAirport',
    'hiroshimaAirport->miyajima',
  ];
  for (const pair of expectedMidBand) {
    assert.ok(midBandEyePairs.includes(pair), `expected baseline 25-60 km pair ${pair} in midBandEyePairs`);
  }

  // Also verify center-to-center across all 420 pairs never re-enters preload
  for (const fromId of ids) {
    const f = VIEWS[fromId].orbit?.center ?? VIEWS[fromId].ref;
    for (const toId of ids) {
      if (fromId === toId) continue;
      const t = VIEWS[toId].orbit?.center ?? VIEWS[toId].ref;
      const first = planNationwideFlyTo({
        fromX: f.x,
        fromZ: f.z,
        destX: t.x,
        destZ: t.z,
        hasNationwide: true,
        isNationwideTarget: true,
        alreadyPreloaded: false,
      });
      const second = planNationwideFlyTo({
        fromX: f.x,
        fromZ: f.z,
        destX: t.x,
        destZ: t.z,
        hasNationwide: true,
        isNationwideTarget: true,
        alreadyPreloaded: true,
      });
      assert.equal(second.needsPreload, false, `center pair ${fromId}->${toId} must never re-enter preload`);
      assert.equal(second.transition, first.transition);
    }
  }
});

test('null or rejected ensureNationwide clears waitingForGround, preserves current view, and allows clean retry', async () => {
  const loadingEvents = [];
  let activeView = 'shogunzuka';
  let ensureMode = 'null';
  let hasNw = false;
  let flyCount = 0;
  let teleportCount = 0;
  const errors = [];

  const coord = createFlyToCoordinator({
    onAreaLoading: (v) => loadingEvents.push(v),
    resolveTarget: (target) => {
      const v = VIEWS[target];
      const pt = v.orbit?.center ?? v.ref;
      return { isNationwideTarget: isNationwideView(target), destX: pt.x, destZ: pt.z };
    },
    getFromPosition: () => {
      const v = VIEWS[activeView];
      return { x: v.eye.x, z: v.eye.z };
    },
    hasNationwide: () => hasNw,
    ensureNationwide: async () => {
      if (ensureMode === 'null') return null;
      if (ensureMode === 'reject') throw new Error('offline nationwide chunk');
      hasNw = true;
      return { ok: true };
    },
    preloadNationwideArea: async () => {},
    teleport: (target) => {
      teleportCount += 1;
      activeView = target;
    },
    fly: (target) => {
      flyCount += 1;
      activeView = target;
    },
    onError: (err) => errors.push(err),
  });

  // 1. ensureNationwide() returns null -> waiting clears, spinner hides, view stays at shogunzuka
  const nullRes = await coord.flyTo('haneda');
  assert.equal(nullRes.status, 'failed');
  assert.equal(nullRes.reason, 'nationwide-unavailable');
  assert.equal(coord.gate.waiting, false);
  assert.equal(activeView, 'shogunzuka');
  assert.equal(flyCount, 0);
  assert.equal(teleportCount, 0);
  assert.deepEqual(loadingEvents, [true, false]);

  // 2. ensureNationwide() rejects -> waiting clears, spinner hides, view stays at shogunzuka
  ensureMode = 'reject';
  const errRes = await coord.flyTo('haneda');
  assert.equal(errRes.status, 'failed');
  assert.equal(errRes.reason, 'error');
  assert.equal(errors.length, 1);
  assert.equal(coord.gate.waiting, false);
  assert.equal(activeView, 'shogunzuka');
  assert.equal(flyCount, 0);
  assert.equal(teleportCount, 0);
  assert.deepEqual(loadingEvents, [true, false, true, false]);

  // 3. Subsequent retry succeeds cleanly
  ensureMode = 'ok';
  const okRes = await coord.flyTo('haneda');
  assert.equal(okRes.status, 'completed');
  assert.equal(okRes.transition, 'teleport');
  assert.equal(coord.gate.waiting, false);
  assert.equal(activeView, 'haneda');
  assert.equal(teleportCount, 1);
  assert.deepEqual(loadingEvents, [true, false, true, false, true, false]);
});

test('rapid spam clicks A -> B -> C mid-preload commit ONLY C and never let stale requests hide C spinner', async () => {
  const loadingEvents = [];
  const committed = [];
  const gates = {
    haneda: deferred(),
    sapporo: deferred(),
    fukuoka: deferred(),
  };

  let activeView = 'shogunzuka';
  const coord = createFlyToCoordinator({
    onAreaLoading: (v) => loadingEvents.push(v),
    resolveTarget: (target) => {
      const v = VIEWS[target];
      const pt = v.orbit?.center ?? v.ref;
      return { isNationwideTarget: isNationwideView(target), destX: pt.x, destZ: pt.z };
    },
    getFromPosition: () => {
      const v = VIEWS[activeView];
      return { x: v.eye.x, z: v.eye.z };
    },
    hasNationwide: () => true,
    ensureNationwide: async () => ({ ok: true }),
    preloadNationwideArea: async (_nw, target) => {
      await gates[target].promise;
    },
    teleport: (target) => {
      committed.push({ kind: 'teleport', target });
      activeView = target;
    },
    fly: (target) => {
      committed.push({ kind: 'fly', target });
      activeView = target;
    },
  });

  // Fire A -> let A enter preload -> fire B -> let B enter preload -> fire C while A & B are mid-preload
  const pA = coord.flyTo('haneda');
  await Promise.resolve();
  const pB = coord.flyTo('sapporo');
  await Promise.resolve();
  const pC = coord.flyTo('fukuoka');
  await Promise.resolve();

  assert.equal(coord.gate.waiting, true);
  assert.deepEqual(loadingEvents, [true]);

  // A resolves first, B rejects second: NEITHER may hide C's spinner or commit!
  gates.haneda.resolve();
  gates.sapporo.reject(new Error('stale abort'));
  const [resA, resB] = await Promise.all([pA, pB]);

  assert.equal(resA.status, 'cancelled');
  assert.equal(resA.reason, 'stale');
  assert.equal(resB.status, 'cancelled');
  assert.equal(resB.reason, 'stale');
  assert.equal(coord.gate.waiting, true, 'stale A/B must NEVER clear waiting for active C');
  assert.deepEqual(loadingEvents, [true], 'stale A/B must NEVER emit onAreaLoading(false)');
  assert.deepEqual(committed, []);

  // Now C completes: spinner clears once and ONLY C commits
  gates.fukuoka.resolve();
  const resC = await pC;
  assert.equal(resC.status, 'completed');
  assert.equal(coord.gate.waiting, false);
  assert.deepEqual(loadingEvents, [true, false]);
  assert.deepEqual(committed, [{ kind: 'teleport', target: 'fukuoka' }]);
  assert.equal(activeView, 'fukuoka');

  // Also test synchronous back-to-back spam clicks before ensureNationwide even resolves
  const syncLoading = [];
  const syncCommitted = [];
  const syncPreloads = [];
  const syncCoord = createFlyToCoordinator({
    onAreaLoading: (v) => syncLoading.push(v),
    resolveTarget: (target) => {
      const v = VIEWS[target];
      const pt = v.orbit?.center ?? v.ref;
      return { isNationwideTarget: isNationwideView(target), destX: pt.x, destZ: pt.z };
    },
    getFromPosition: () => ({ x: VIEWS.shogunzuka.eye.x, z: VIEWS.shogunzuka.eye.z }),
    hasNationwide: () => true,
    ensureNationwide: async () => ({ ok: true }),
    preloadNationwideArea: async (_nw, target) => {
      syncPreloads.push(target);
    },
    teleport: (t) => syncCommitted.push(t),
    fly: (t) => syncCommitted.push(t),
  });
  const [s1, s2, s3] = await Promise.all([
    syncCoord.flyTo('haneda'),
    syncCoord.flyTo('sapporo'),
    syncCoord.flyTo('fukuoka'),
  ]);
  assert.equal(s1.status, 'cancelled');
  assert.equal(s2.status, 'cancelled');
  assert.equal(s3.status, 'completed');
  assert.deepEqual(syncPreloads, ['fukuoka'], 'stale synchronous clicks skip wasted preload');
  assert.deepEqual(syncCommitted, ['fukuoka']);
  assert.deepEqual(syncLoading, [true, false]);
  assert.equal(syncCoord.gate.waiting, false);

  // Verify clicking a fast non-preloading view while another nationwide preload is waiting clears the spinner cleanly
  const slowGate = deferred();
  const loadingEvents2 = [];
  const committed2 = [];
  const coord2 = createFlyToCoordinator({
    onAreaLoading: (v) => loadingEvents2.push(v),
    resolveTarget: (target) => {
      const v = VIEWS[target];
      const pt = v.orbit?.center ?? v.ref;
      return { isNationwideTarget: isNationwideView(target), destX: pt.x, destZ: pt.z };
    },
    getFromPosition: () => ({ x: VIEWS.tokyoSkytree.eye.x, z: VIEWS.tokyoSkytree.eye.z }),
    hasNationwide: () => true,
    ensureNationwide: async () => ({ ok: true }),
    preloadNationwideArea: async () => {
      await slowGate.promise;
    },
    teleport: (t) => committed2.push(['teleport', t]),
    fly: (t) => committed2.push(['fly', t]),
  });

  const slowPromise = coord2.flyTo('sapporo'); // >60 km, enters wait
  assert.equal(coord2.gate.waiting, true);
  const fastResult = await coord2.flyTo('tokyoTower'); // ~8 km <= 25 km, immediate fly
  assert.equal(fastResult.status, 'completed');
  assert.equal(fastResult.preloadCount, 0);
  assert.equal(coord2.gate.waiting, false, 'fast non-waiting click must clear superseded spinner');
  assert.deepEqual(loadingEvents2, [true, false]);

  slowGate.resolve();
  const slowResult = await slowPromise;
  assert.equal(slowResult.status, 'cancelled');
  assert.deepEqual(committed2, [['fly', 'tokyoTower']]);
});

test('preserveShare, shareCancelled, reducedMotion, and runGuardedNavigation behave accurately', async () => {
  // 1. preserveShare + shareCancelled mid-preload aborts cleanly and clears spinner
  const loadingEvents = [];
  const preloadGate = deferred();
  let shareCancelled = false;
  let reducedMotion = false;
  const commits = [];

  const coord = createFlyToCoordinator({
    onAreaLoading: (v) => loadingEvents.push(v),
    resolveTarget: (target) => {
      const v = VIEWS[target];
      const pt = v.orbit?.center ?? v.ref;
      return { isNationwideTarget: isNationwideView(target), destX: pt.x, destZ: pt.z };
    },
    getFromPosition: () => ({ x: VIEWS.nagoyaCastle.eye.x, z: VIEWS.nagoyaCastle.eye.z }),
    hasNationwide: () => true,
    ensureNationwide: async () => ({ ok: true }),
    preloadNationwideArea: async () => {
      await preloadGate.promise;
    },
    isShareCancelled: () => shareCancelled,
    isReducedMotion: () => reducedMotion,
    teleport: (target, ctx) => commits.push({ kind: 'teleport', target, ctx }),
    fly: (target, ctx) => commits.push({ kind: 'fly', target, ctx }),
  });

  const shareReq = coord.flyTo('centrair', { preserveShare: true });
  assert.equal(coord.gate.waiting, true);
  shareCancelled = true;
  preloadGate.resolve();
  const shareOutcome = await shareReq;
  assert.equal(shareOutcome.status, 'cancelled');
  assert.equal(shareOutcome.reason, 'share-cancelled');
  assert.equal(coord.gate.waiting, false, 'share cancellation must clear waitingForGround');
  assert.deepEqual(loadingEvents, [true, false]);
  assert.equal(commits.length, 0);

  // 2. Normal user click (preserveShare: false) is NOT blocked even when shareCancelled is true,
  //    and reducedMotion: true sets instant: true for 25-60 km fly transition
  reducedMotion = true;
  const userOutcome = await coord.flyTo('centrair', { preserveShare: false });
  assert.equal(userOutcome.status, 'completed');
  assert.equal(userOutcome.transition, 'fly');
  assert.equal(userOutcome.instant, true);
  assert.equal(userOutcome.preloadCount, 1);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].kind, 'fly');
  assert.equal(commits[0].ctx.reducedMotion, true);
  assert.equal(commits[0].ctx.instant, true);

  // 3. runGuardedNavigation cleans up in finally on both return and throw
  const gateEvents = [];
  const gate = createNavigationGate({ onAreaLoading: (v) => gateEvents.push(v) });
  const okRun = await runGuardedNavigation(
    gate,
    async (ctx) => {
      assert.equal(ctx.isCurrent(), true);
      assert.equal(gate.waiting, true);
      return 42;
    },
    { wait: true },
  );
  assert.equal(okRun.value, 42);
  assert.equal(okRun.stale, false);
  assert.equal(gate.waiting, false);

  const errRun = await runGuardedNavigation(
    gate,
    async () => {
      throw new Error('boom');
    },
    { wait: true },
  );
  assert.ok(errRun.error instanceof Error);
  assert.equal(gate.waiting, false);
  assert.deepEqual(gateEvents, [true, false, true, false]);
});

test('sampleSafeElevation and shouldHoldLowAltitudeDescent protect unloaded mountains while preserving 0 m sea and 331 m Hiroshima airport', () => {
  assert.equal(DEFAULT_UNLOADED_MIN_SAFE_AGL_M, 350);

  // 1. Kansai terrain loaded
  const kansai = sampleSafeElevation({
    inKansai: true,
    kansaiY: 142.5,
    nationwideY: null,
    airportElevationM: null,
  });
  assert.deepEqual(kansai, { y: 142.5, loaded: true, source: 'kansai' });
  assert.equal(shouldHoldLowAltitudeDescent(kansai, 20), false);

  // 2. Real sea level (0 m) with loaded nationwide DEM must remain loaded: true
  const sea = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: 0,
    airportElevationM: null,
  });
  assert.deepEqual(sea, { y: 0, loaded: true, source: 'nationwide' });
  assert.equal(shouldHoldLowAltitudeDescent(sea, 15), false);

  // 3. Hiroshima Airport (331 m) with unloaded DEM anchors via airport-ledger
  const hiroshima = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: null,
    airportElevationM: 331,
  });
  assert.deepEqual(hiroshima, { y: 331, loaded: true, source: 'airport-ledger' });
  assert.equal(shouldHoldLowAltitudeDescent(hiroshima, 40), false);

  // 4. Unloaded mountain terrain (DEM not yet loaded, no airport nearby) -> loaded: false & holds low descent
  const unloadedMountain = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: null,
    airportElevationM: null,
  });
  assert.deepEqual(unloadedMountain, { y: 0, loaded: false, source: 'unloaded' });
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, 120), true);
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, 349.9), true);
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, 350), false);
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, 800), false);
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, 450, 500), true);
  assert.equal(shouldHoldLowAltitudeDescent(unloadedMountain, NaN), true);

  // 5. Real nationwide DEM overrides airport ledger once DEM arrives
  const hiroshimaLoaded = sampleSafeElevation({
    inKansai: false,
    kansaiY: null,
    nationwideY: 332.4,
    airportElevationM: 331,
  });
  assert.deepEqual(hiroshimaLoaded, { y: 332.4, loaded: true, source: 'nationwide' });
});
