import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

function loadCinemaModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { VIEWS } from './src/scripts/hero/views.ts';
        export { jstDateFromYMD, sunPosition } from './src/scripts/hero/astro.ts';
        export {
          CINEMA_CUTS,
          FADE_IN_SEC,
          FADE_OUT_SEC,
          MAX_LOAD_WAIT_SEC,
          MIN_HOLD_BLACK_SEC,
          cinemaTimeScale,
          createCinemaController,
          resolveCutStartMinutes,
        } from './src/scripts/hero/cinema-mode.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)((id) => (id === 'three' ? THREE : require(id)), mod, mod.exports);
  return mod.exports;
}

const {
  VIEWS,
  jstDateFromYMD,
  sunPosition,
  CINEMA_CUTS,
  FADE_IN_SEC,
  FADE_OUT_SEC,
  MAX_LOAD_WAIT_SEC,
  MIN_HOLD_BLACK_SEC,
  cinemaTimeScale,
  createCinemaController,
  resolveCutStartMinutes,
} = loadCinemaModules();

const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const RAD_TO_DEG = 180 / Math.PI;

test('CINEMA_CUTS references 10 valid destinations with bilingual captions free of English CJK leaks', () => {
  assert.equal(CINEMA_CUTS.length, 10);
  const ids = new Set();
  for (const cut of CINEMA_CUTS) {
    assert.ok(!ids.has(cut.id), `duplicate cut id: ${cut.id}`);
    ids.add(cut.id);
    assert.ok(cut.target === 'campus' || cut.target in VIEWS, `invalid view target: ${cut.target}`);
    assert.ok(cut.ja.trim().length > 0);
    assert.ok(cut.en.trim().length > 0);
    assert.ok(cut.subtitleJa.trim().length > 0);
    assert.ok(cut.subtitleEn.trim().length > 0);
    assert.equal(CJK_RE.test(cut.en), false, `CJK leak in cut.en: ${cut.en}`);
    assert.equal(CJK_RE.test(cut.subtitleEn), false, `CJK leak in cut.subtitleEn: ${cut.subtitleEn}`);
    assert.ok(cut.durationSec >= 15);
    assert.ok(cut.startMinutes >= 0 && cut.startMinutes < 1440);
  }
});

test('cinemaTimeScale dilates magic hour smoothly without slowing midday or deep night', () => {
  assert.ok(Math.abs(cinemaTimeScale(1.5) - 0.22) < 1e-6);
  assert.ok(cinemaTimeScale(35) > 0.99);
  assert.ok(cinemaTimeScale(-25) > 0.99);
  assert.ok(cinemaTimeScale(-4) < cinemaTimeScale(35));
  assert.equal(cinemaTimeScale(Number.NaN), 1);
});

test('resolveCutStartMinutes hits target solar altitudes in both winter and summer', () => {
  const seasons = [
    { year: 2026, month: 12, day: 7 },
    { year: 2026, month: 6, day: 21 },
  ];
  const checkedIds = ['shogunzuka-dawn', 'byodoin-golden', 'tower-sunset', 'daimonji-bluehour', 'yogo-twilight', 'campus-night'];
  for (const ymd of seasons) {
    for (const id of checkedIds) {
      const cut = CINEMA_CUTS.find((c) => c.id === id);
      assert.ok(cut?.targetSunAlt, `cut ${id} should define targetSunAlt`);
      const min = resolveCutStartMinutes(cut, ymd);
      const alt = sunPosition(jstDateFromYMD(ymd.year, ymd.month, ymd.day, min)).altitude * RAD_TO_DEG;
      assert.ok(
        Math.abs(alt - cut.targetSunAlt.altDeg) <= 0.5,
        `${id} on ${ymd.year}-${ymd.month}-${ymd.day}: got ${alt.toFixed(2)}° at ${min.toFixed(1)}m vs target ${cut.targetSunAlt.altDeg}°`,
      );
      if (cut.targetSunAlt.half === 'am') assert.ok(min < 720);
      else assert.ok(min > 700);
    }
  }
});

test('createCinemaController handles fade lifecycle, cut preloading, skipFailed, wraparound, and stop reset', () => {
  const ctrl = createCinemaController();
  ctrl.start(0);

  let s = ctrl.step(FADE_IN_SEC * 0.5, 25);
  assert.equal(s.active, true);
  assert.equal(s.phase, 'fading-in');
  assert.equal(s.index, 0);
  assert.ok(s.fadeOpacity > 0.45 && s.fadeOpacity < 0.55);
  assert.equal(s.switchCut, null);
  assert.equal(s.timedOut, false);

  s = ctrl.step(FADE_IN_SEC * 0.6, 25);
  assert.equal(s.phase, 'playing');
  assert.equal(s.fadeOpacity, 0);

  // Advance past durationSec into fading-out and across fade-out completion into loading-cut.
  s = ctrl.step(CINEMA_CUTS[0].durationSec + 0.05, 25);
  assert.equal(s.phase, 'fading-out');

  s = ctrl.step(FADE_OUT_SEC + 0.05, 25);
  assert.equal(s.phase, 'loading-cut');
  assert.equal(s.fadeOpacity, 1);
  assert.equal(s.index, 1);
  assert.equal(s.switchCut?.id, CINEMA_CUTS[1].id);
  assert.equal(s.timedOut, false);

  // Subsequent ticks in loading-cut do NOT re-emit switchCut and wait for both ready & MIN_HOLD_BLACK_SEC.
  s = ctrl.step(0.1, 25);
  assert.equal(s.switchCut, null);
  assert.equal(s.phase, 'loading-cut');
  ctrl.notifyReady();
  s = ctrl.step(0.05, 25);
  assert.equal(s.phase, 'loading-cut');
  s = ctrl.step(MIN_HOLD_BLACK_SEC, 25);
  assert.equal(s.phase, 'fading-in');

  // Timeout signals timedOut=true and skipFailed keeps curtain opaque and emits next cut once.
  ctrl.next();
  s = ctrl.step(FADE_OUT_SEC + 0.05, 25);
  assert.equal(s.phase, 'loading-cut');
  assert.equal(s.index, 2);
  s = ctrl.step(MAX_LOAD_WAIT_SEC + 0.05, 25);
  assert.equal(s.timedOut, true);
  ctrl.skipFailed();
  s = ctrl.step(0.02, 25);
  assert.equal(s.phase, 'loading-cut');
  assert.equal(s.fadeOpacity, 1);
  assert.equal(s.index, 3);
  assert.equal(s.switchCut?.id, CINEMA_CUTS[3].id);

  // Wraparound backwards from index 0 -> last cut.
  ctrl.start(0);
  ctrl.prev();
  s = ctrl.step(FADE_OUT_SEC + 0.05, 25);
  assert.equal(s.phase, 'loading-cut');
  assert.equal(s.index, CINEMA_CUTS.length - 1);
  assert.equal(s.switchCut?.id, CINEMA_CUTS[CINEMA_CUTS.length - 1].id);

  // Stop resets opacity and active flag.
  ctrl.stop();
  s = ctrl.step(0.1, 25);
  assert.equal(s.active, false);
  assert.equal(s.phase, 'idle');
  assert.equal(s.fadeOpacity, 0);
  assert.equal(s.timedOut, false);
});

test('KyotoHero.astro, home.ts, scene.ts, and idle-camera.ts integrate cinema UI cleanly', () => {
  const heroSrc = readFileSync(path.resolve(process.cwd(), 'src/components/KyotoHero.astro'), 'utf8');
  const homeSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/home.ts'), 'utf8');
  const sceneSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/scene.ts'), 'utf8');
  const idleSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/idle-camera.ts'), 'utf8');

  assert.match(heroSrc, /data-cinema-toggle/);
  assert.match(heroSrc, /data-cinema-curtain/);
  assert.match(heroSrc, /data-cinema-hud/);
  assert.match(heroSrc, /data-cinema-title/);
  assert.match(heroSrc, /data-cinema-sub/);
  assert.match(heroSrc, /data-cinema-prev/);
  assert.match(heroSrc, /data-cinema-next/);
  assert.match(heroSrc, /data-cinema-exit/);
  assert.ok(
    heroSrc.includes('.no-3d .time-control, .no-3d .season-picker, .no-3d .season-pills { display: none; }'),
    'must keep existing .no-3d rule intact for spot-card-sky invariant',
  );
  assert.ok(heroSrc.includes('.no-3d .cinema-toggle { display: none; }'));

  assert.match(homeSrc, /navigator\.wakeLock(?:\?\.|\.)request\('screen'\)/);
  assert.match(homeSrc, /wakeLockPending/);
  assert.match(homeSrc, /demo\.cutTo\(/);
  assert.match(homeSrc, /demo\?\.cancelPendingCut\(\)/);
  assert.match(homeSrc, /syncCinemaLabels\(\)/);
  assert.match(homeSrc, /cinemaExit\.textContent/);
  assert.match(homeSrc, /cinemaBadge\.textContent/);
  assert.match(homeSrc, /\{\s*capture:\s*true\s*\}/);
  assert.match(homeSrc, /stopImmediatePropagation\(\)/);
  assert.match(homeSrc, /if\s*\(\s*cinemaActive\s*\)\s*return;/);
  assert.match(homeSrc, /cinema\.notifyReady\(\)/);
  assert.match(homeSrc, /cinema\.skipFailed\(\)/);

  assert.match(sceneSrc, /async function cutTo\(/);
  assert.match(sceneSrc, /function cancelPendingCut\(/);
  assert.match(sceneSrc, /setCinemaActive\s*\(\s*active:\s*boolean\s*\)/);
  assert.match(idleSrc, /immediate\s*=\s*false/);
});
