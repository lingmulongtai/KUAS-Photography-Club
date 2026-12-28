import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AIRLINER_CAMERA_SPECS,
  deriveExposureMeter,
  deriveFlightPhaseChip,
  findAirlinerCameraSpec,
  formatTouchdownCard,
  getAirlinerCameraHint,
} from '../src/scripts/hero/flight-hud-viewfinder.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeSnap(overrides = {}) {
  return {
    airlinerPhase: 'flying',
    speedMps: 110,
    speedKt: 214,
    altitudeAglM: 450,
    verticalSpeedFpm: 0,
    throttle: 0.65,
    gearDown: false,
    reverser: 0,
    approach: null,
    touchdown: null,
    ...overrides,
  };
}

test('AIRLINER_CAMERA_SPECS defines all 5 unique angles with keys 1-5 and JP/EN hints', () => {
  assert.equal(AIRLINER_CAMERA_SPECS.length, 5);
  assert.deepEqual(
    AIRLINER_CAMERA_SPECS.map((s) => s.id),
    ['chase', 'cockpit', 'wing', 'flyby', 'spotter'],
  );
  assert.deepEqual(
    AIRLINER_CAMERA_SPECS.map((s) => s.key),
    ['1', '2', '3', '4', '5'],
  );
  for (const spec of AIRLINER_CAMERA_SPECS) {
    assert.ok(spec.labelJa.length > 0 && spec.labelEn.length > 0);
    assert.ok(spec.descJa.length > 0 && spec.descEn.length > 0);
    assert.ok(spec.hintJa.length > 0 && spec.hintEn.length > 0);
    assert.equal(findAirlinerCameraSpec(spec.id).id, spec.id);
    assert.equal(getAirlinerCameraHint(spec.id, false), spec.hintJa);
    assert.equal(getAirlinerCameraHint(spec.id, true), spec.hintEn);
  }
  assert.equal(findAirlinerCameraSpec('unknown').id, 'chase');
});

test('deriveFlightPhaseChip resolves contextual phases cleanly in JP and EN', () => {
  assert.equal(deriveFlightPhaseChip(makeSnap(), false).key, 'cruise');
  assert.equal(deriveFlightPhaseChip(makeSnap({ verticalSpeedFpm: 600 }), true).label, 'CLIMB');
  assert.equal(deriveFlightPhaseChip(makeSnap({ verticalSpeedFpm: -650 }), false).label, '降下中');

  const app = deriveFlightPhaseChip(
    makeSnap({
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 0.1, inApproachCone: true, overRunway: false },
    }),
    false,
  );
  assert.equal(app.key, 'approach');
  assert.equal(app.tone, 'accent');
  assert.match(app.label, /ITM 32L/);

  const flare = deriveFlightPhaseChip(
    makeSnap({
      gearDown: true,
      altitudeAglM: 18,
      verticalSpeedFpm: -260,
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 0, inApproachCone: true, overRunway: true },
    }),
    true,
  );
  assert.equal(flare.key, 'flare');
  assert.equal(flare.tone, 'amber');

  // Climb-out right after liftoff over runway & high-altitude runway overflight must NOT show false FLARE/APP
  const liftoffClimb = deriveFlightPhaseChip(
    makeSnap({
      altitudeAglM: 24,
      verticalSpeedFpm: 920,
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 2.5, inApproachCone: true, overRunway: true },
    }),
    true,
  );
  assert.equal(liftoffClimb.key, 'climb');
  const highOverflight = deriveFlightPhaseChip(
    makeSnap({
      altitudeAglM: 2200,
      verticalSpeedFpm: 0,
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 2.5, inApproachCone: true, overRunway: true },
    }),
    true,
  );
  assert.equal(highOverflight.key, 'cruise');

  assert.equal(deriveFlightPhaseChip(makeSnap({ airlinerPhase: 'rollout' }), false).key, 'rollout');
  assert.equal(deriveFlightPhaseChip(makeSnap({ airlinerPhase: 'stopped' }), true).label, 'STOPPED');
  assert.equal(deriveFlightPhaseChip(makeSnap({ airlinerPhase: 'takeoff' }), true).label, 'TAKEOFF');
});

test('deriveExposureMeter and formatTouchdownCard sanitize NaN, Infinity, and negative inputs', () => {
  const nanGs = deriveExposureMeter(
    makeSnap({
      altitudeAglM: 320,
      verticalSpeedFpm: -650,
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: Number.NaN, inApproachCone: true, overRunway: false },
    }),
    true,
  );
  assert.ok(Number.isFinite(nanGs.norm));
  assert.doesNotMatch(nanGs.readText, /NaN|Infinity/);

  const overRev = deriveExposureMeter(
    makeSnap({ airlinerPhase: 'rollout', throttle: Number.NaN, reverser: 1.5 }),
    true,
  );
  assert.equal(overRev.readText, '100%');
  assert.equal(overRev.norm, -1);

  const infVs = deriveExposureMeter(makeSnap({ verticalSpeedFpm: Number.POSITIVE_INFINITY }), true);
  assert.ok(Number.isFinite(infVs.norm));
  assert.doesNotMatch(infVs.readText, /Infinity|NaN/);

  const messyTd = formatTouchdownCard(
    makeSnap({
      airlinerPhase: 'rollout',
      speedMps: Number.NaN,
      speedKt: -12,
      touchdown: {
        runwayLabel: 'ITM 32L',
        sinkMps: -1.25,
        sinkFpm: -246,
        centerlineErrM: -1.8,
        alongM: 320,
        grade: 'unknown',
        gearWasDown: true,
      },
    }),
    true,
  );
  assert.ok(messyTd);
  assert.equal(messyTd.gradeTone, 'good');
  assert.equal(messyTd.sinkMain, '-1.3 m/s');
  assert.equal(messyTd.clText, '±1.8 m');
  assert.equal(messyTd.showActions, true);
  assert.doesNotMatch(messyTd.summaryMeta, /--|±-|NaN/);
});

test('deriveExposureMeter switches smoothly between G/S, V/S and THR/REV modes', () => {
  const gsOn = deriveExposureMeter(
    makeSnap({
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 0.12, inApproachCone: true, overRunway: false },
    }),
    true,
  );
  assert.equal(gsOn.mode, 'gs');
  assert.equal(gsOn.captured, true);
  assert.equal(gsOn.caution, false);
  assert.equal(gsOn.readText, 'ON G/S');

  const gsHigh = deriveExposureMeter(
    makeSnap({
      approach: { runwayLabel: 'ITM 32L', glideSlopeDots: 2.1, inApproachCone: true, overRunway: false },
    }),
    false,
  );
  assert.equal(gsHigh.mode, 'gs');
  assert.equal(gsHigh.captured, false);
  assert.equal(gsHigh.caution, true);
  assert.ok(gsHigh.norm > 0.8 && gsHigh.norm <= 1);

  const vsLevel = deriveExposureMeter(makeSnap({ verticalSpeedFpm: 40 }), false);
  assert.equal(vsLevel.mode, 'vs');
  assert.equal(vsLevel.captured, true);
  assert.equal(vsLevel.readText, '水平');

  const vsSteep = deriveExposureMeter(makeSnap({ verticalSpeedFpm: -2100 }), true);
  assert.equal(vsSteep.mode, 'vs');
  assert.equal(vsSteep.caution, true);
  assert.equal(vsSteep.norm, -1);

  const rev = deriveExposureMeter(
    makeSnap({ airlinerPhase: 'rollout', throttle: 0, reverser: 0.85 }),
    true,
  );
  assert.equal(rev.mode, 'thr');
  assert.equal(rev.label, 'REV');
  assert.equal(rev.caution, true);
  assert.ok(rev.norm < -0.7 && rev.norm >= -1);
});

test('formatTouchdownCard produces structured contact-sheet fields and prompt replay actions', () => {
  const td = {
    runwayLabel: 'ITM 32L',
    sinkMps: 0.82,
    sinkFpm: 161,
    centerlineErrM: 1.4,
    alongM: 372,
    grade: 'butter',
    gearWasDown: true,
  };
  const fastRollout = formatTouchdownCard(
    makeSnap({ airlinerPhase: 'rollout', speedMps: 60, speedKt: 117, touchdown: td }),
    false,
  );
  assert.ok(fastRollout);
  assert.equal(fastRollout.gradeTone, 'butter');
  assert.equal(fastRollout.runwayTag, 'ITM 32L');
  assert.equal(fastRollout.sinkMain, '-0.8 m/s');
  assert.equal(fastRollout.sinkSub, '-161 fpm');
  assert.equal(fastRollout.clText, '±1.4 m');
  assert.equal(fastRollout.tdzText, '372 m');
  assert.equal(fastRollout.showActions, false);
  assert.match(fastRollout.summaryMeta, /ITM 32L.*372m/);

  const slowRollout = formatTouchdownCard(
    makeSnap({ airlinerPhase: 'rollout', speedMps: 38, speedKt: 74, touchdown: td }),
    true,
  );
  assert.ok(slowRollout);
  assert.equal(slowRollout.showActions, true);
  assert.equal(slowRollout.gradeTitle, 'Butter Landing!');
});

test('Phase 2 keeps flight-hud-viewfinder lightweight and preserves KyotoHero HUD contracts', () => {
  const helperSrc = fs.readFileSync(
    path.join(ROOT, 'src/scripts/hero/flight-hud-viewfinder.ts'),
    'utf8',
  );
  assert.doesNotMatch(helperSrc, /from\s+['"]three['"]/, 'helper must not import three');
  assert.doesNotMatch(
    helperSrc,
    /^\s*import\s+(?!type\b).*['"]\.\/airliner-flight['"]/m,
    'helper must not runtime-import airliner-flight',
  );

  const astroSrc = fs.readFileSync(path.join(ROOT, 'src/components/KyotoHero.astro'), 'utf8');
  for (const attr of [
    'data-flight-phase-chip',
    'data-flight-cam-tag',
    'data-flight-ev-meter',
    'data-flight-cam-menu-btn',
    'data-flight-cam-popover',
    'data-flight-cam-pick',
    'data-flight-shoot',
    'data-flight-cam-hint',
    'data-td-rwy',
    'data-td-sink',
    'data-td-cl',
    'data-td-tdz',
    'data-td-meta',
    'data-airliner-cam',
    '--flight-approach-top',
  ]) {
    assert.ok(astroSrc.includes(attr), `KyotoHero.astro missing ${attr}`);
  }
});
