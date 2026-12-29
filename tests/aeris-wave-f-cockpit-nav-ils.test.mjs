import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computeFlightDirectorCmd,
  drawCockpitAtlas,
  extractCockpitDisplaySnapshot,
  projectNdTarget,
  selectNdRangeKm,
} from '../src/scripts/hero/cockpit-displays.ts';

function createMockCtx() {
  const calls = [];
  const texts = [];
  const textDraws = [];
  let saveDepth = 0;
  let minDepth = 0;
  const grad = { addColorStop() {} };
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() { saveDepth += 1; },
    restore() { saveDepth -= 1; minDepth = Math.min(minDepth, saveDepth); },
    beginPath() {},
    closePath() {},
    clip() {},
    rect() {},
    roundRect() {},
    fillRect() { calls.push('fillRect'); },
    strokeRect() { calls.push('strokeRect'); },
    translate() {},
    rotate() {},
    moveTo() {},
    lineTo() { calls.push('lineTo'); },
    arc() { calls.push('arc'); },
    fill() { calls.push('fill'); },
    stroke() { calls.push('stroke'); },
    setLineDash() {},
    createLinearGradient() { return grad; },
    fillText(t, x, y) {
      const s = String(t);
      texts.push(s);
      textDraws.push({ text: s, x, y });
    },
  };
  return { ctx, calls, texts, textDraws, getSaveDepth: () => saveDepth, getMinDepth: () => minDepth };
}

const BASE_STATE = {
  x: 0, y: 450, z: 0, vx: 0, vy: -3.5, vz: -75,
  speed: 75, yawDeg: 320, pitchDeg: 0, bankDeg: 0,
  throttle: 0.55, engineN1: 0.55, flaps: 30, flapsDeploy: 1,
  gearDown: true, gearDeploy: 1, gearSquat: 0, spoilers: 0, reverser: 0,
  aileron: 0, elevator: 0, rudder: 0, fanPhase: 0, wheelAgl: 420,
  stallWarning: false, gearWarning: false, assistEnabled: true,
  phase: 'flying', cameraMode: 'cockpit', runwayRemainingM: 3000,
  justTouchedDown: false, justNoseTouchedDown: false, touchdown: null,
};

test('Wave F: selectNdRangeKm and projectNdTarget scale & clamp bearings cleanly', () => {
  assert.equal(selectNdRangeKm(null), 20);
  assert.equal(selectNdRangeKm(6.5), 10);
  assert.equal(selectNdRangeKm(18), 20);
  assert.equal(selectNdRangeKm(140), 160);
  assert.equal(selectNdRangeKm(420), 640);

  const ahead = projectNdTarget(100, 200, 100, 0, 10, 20);
  assert.equal(ahead.clamped, false);
  assert.ok(Math.abs(ahead.x - 100) < 1e-6);
  assert.ok(Math.abs(ahead.y - 150) < 1e-6);

  const rightFar = projectNdTarget(100, 200, 100, 90, 80, 20);
  assert.equal(rightFar.clamped, true);
  assert.ok(Math.abs(rightFar.x - 196) < 1e-6);
  assert.ok(Math.abs(rightFar.y - 200) < 1e-6);

  const wrapped = projectNdTarget(100, 200, 100, -350, 10, 20);
  assert.ok(wrapped.x > 100 && wrapped.y < 200);
});

test('Wave F: computeFlightDirectorCmd follows fly-to ILS/LNAV signs, prioritizes takeoff climb & disables on rollout', () => {
  // Right of LOC (+1.2) & above GS (+1.0) -> bank LEFT (-) and pitch DOWN (-)
  const ilsHighRight = extractCockpitDisplaySnapshot(BASE_STATE, {
    runwayLabel: 'ITM 32L', distKm: 8.2, locDots: 1.2, gsDots: 1.0, runwayHeadingDeg: 320, glideSlopeAngleDeg: 3.4,
  });
  const fdHR = computeFlightDirectorCmd(ilsHighRight);
  assert.equal(fdHR.active, true);
  assert.ok(fdHR.rollCmdDeg < -5);
  assert.ok(fdHR.pitchCmdDeg < -1);

  // Left of LOC (-1.2) & below GS (-1.0) -> bank RIGHT (+) and pitch UP (+)
  const ilsLowLeft = extractCockpitDisplaySnapshot(BASE_STATE, {
    runwayLabel: 'ITM 32L', distKm: 8.2, locDots: -1.2, gsDots: -1.0, runwayHeadingDeg: 320, glideSlopeAngleDeg: 2.6,
  });
  const fdLL = computeFlightDirectorCmd(ilsLowLeft);
  assert.equal(fdLL.active, true);
  assert.ok(fdLL.rollCmdDeg > 5);
  assert.ok(fdLL.pitchCmdDeg > 2);

  // Takeoff roll MUST command pitch-up (+12 deg) even if stale gsDots=+2.5 were ever passed (P0 regression guard)
  const takeoffSnap = extractCockpitDisplaySnapshot({ ...BASE_STATE, phase: 'takeoff', pitchDeg: 0 }, {
    runwayLabel: 'ITM 32L', distKm: 0, locDots: 0, gsDots: 2.5, runwayHeadingDeg: 320,
  });
  const fdTo = computeFlightDirectorCmd(takeoffSnap);
  assert.equal(fdTo.active, true);
  assert.ok(fdTo.pitchCmdDeg >= 10, `takeoff FD must pitch up (got ${fdTo.pitchCmdDeg})`);

  // LNAV active turn command left vs right
  const lnavRight = extractCockpitDisplaySnapshot(BASE_STATE, { navDestCode: 'FUK', navRelBearingDeg: 20, navDistKm: 200 });
  const lnavLeft = extractCockpitDisplaySnapshot(BASE_STATE, { navDestCode: 'FUK', navRelBearingDeg: -20, navDistKm: 200 });
  assert.ok(computeFlightDirectorCmd(lnavRight).rollCmdDeg > 5);
  assert.ok(computeFlightDirectorCmd(lnavLeft).rollCmdDeg < -5);

  // Ground rollout disables Flight Director
  const rolloutSnap = extractCockpitDisplaySnapshot({ ...BASE_STATE, phase: 'rollout' });
  assert.equal(computeFlightDirectorCmd(rolloutSnap).active, false);
});

test('Wave F: drawCockpitAtlas separates approach vs flight-plan distances, clamps rear ND labels & keeps save/restore balanced', () => {
  const cruiseState = {
    ...BASE_STATE,
    y: 8500, vy: 0, speed: 215, yawDeg: 259, pitchDeg: 1.5,
    throttle: 0.85, engineN1: 0.85, flaps: 0, flapsDeploy: 0, gearDown: false, gearDeploy: 0, wheelAgl: 8400,
  };

  // 1. High-altitude cruise with nearby non-approach distKm=2.1 AND far flight plan navDistKm=195 (P1 separation check)
  const navSnap = extractCockpitDisplaySnapshot(cruiseState, {
    runwayLabel: 'KIX 24R',
    distKm: 2.1, // nearby runway, NOT in approach cone (locDots=null)
    navDestCode: 'FUK',
    navBearingDeg: 265,
    navRelBearingDeg: 6,
    navDistKm: 195,
    navEtaSec: 920,
    navTodKm: 150,
    navTodActive: false,
    windDirDeg: 280,
    windKt: 24,
  });
  const m1 = createMockCtx();
  drawCockpitAtlas(m1.ctx, navSnap);
  assert.equal(m1.getSaveDepth(), 0, 'save/restore must stay balanced');
  assert.equal(m1.getMinDepth(), 0, 'restore must never underflow');
  assert.ok(m1.texts.includes('LNAV · VNAV'));
  assert.ok(m1.texts.includes('T/D'));
  assert.ok(m1.texts.includes('FUK'));
  assert.ok(m1.texts.includes('195.0 KM'), 'ND must show flight-plan distance, not nearby non-approach 2.1 km');
  assert.ok(m1.texts.includes('DEST FUK'), 'EFB banner shows active flight-plan destination');
  assert.ok(m1.texts.some((t) => t.includes('195.0 KM · 15M')), 'EFB pairs navDistKm with navEtaSec cleanly');
  assert.ok(m1.texts.some((t) => t.includes('TOD 45K')), 'EFB TOD shows remaining distance to T/D (195 - 150 = 45K)');

  // 2. Active descent (navTodActive=true) + rear-bearing destination (175 deg) must keep ND labels inside ND bounds
  const rearSnap = extractCockpitDisplaySnapshot(cruiseState, {
    navDestCode: 'HND',
    navBearingDeg: 74,
    navRelBearingDeg: 175,
    navDistKm: 120,
    navEtaSec: 600,
    navTodKm: 140,
    navTodActive: true,
  });
  const mRear = createMockCtx();
  drawCockpitAtlas(mRear.ctx, rearSnap);
  assert.equal(mRear.getSaveDepth(), 0);
  assert.ok(mRear.texts.some((t) => t.includes('DESC NOW')), 'EFB shows DESC NOW when past T/D');
  const hndLabel = mRear.textDraws.find((d) => d.text === 'HND' && d.x < 760);
  assert.ok(hndLabel && hndLabel.y <= 246, 'rear-bearing ND waypoint label stays inside ND vertical bounds');

  // 3. Final ILS approach inside capture tolerance
  const appSnap = extractCockpitDisplaySnapshot({ ...BASE_STATE, y: 320, wheelAgl: 290, speed: 74 }, {
    runwayLabel: 'ITM 32L',
    distKm: 5.4,
    locDots: 0.2,
    gsDots: -0.1,
    runwayHeadingDeg: 322,
    glideSlopeAngleDeg: 3.0,
  });
  const m2 = createMockCtx();
  drawCockpitAtlas(m2.ctx, appSnap);
  assert.equal(m2.getSaveDepth(), 0);
  assert.ok(m2.texts.includes('LOC* · G/S*'));
  assert.ok(m2.texts.includes('ILS LOC / GS'));

  // 4. Static contract: scene.ts gates ILS cockpit guidance on flying phase + before aiming point + caches evaluateFlightPlan
  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /const ilsActive =[\s\S]{0,220}state\.phase === 'flying'[\s\S]{0,220}aimingAlong - 20/);
  assert.match(sceneSrc, /cockpitPlanMs/);
});
