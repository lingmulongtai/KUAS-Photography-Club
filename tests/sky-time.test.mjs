import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkyTime, wrapDay } from '../src/scripts/hero/sky-time.ts';
import { compassPoint, jstDateFromYMD, jstParts, sunPosition } from '../src/scripts/hero/astro.ts';

test('the sky follows the current Kyoto time until a time is chosen', () => {
  const sky = createSkyTime();
  assert.equal(sky.live, true);
  assert.equal(sky.shown(420, 0), 420);
  assert.equal(sky.shown(421, 10), 421);
});

test('scrubbing changes the sky and cloud position together, including across midnight', () => {
  const sky = createSkyTime();
  sky.scrub(1439, 1380, 0);
  assert.equal(sky.shown(1380, 0), 1439);
  assert.equal(sky.clouds(0), 59);
  sky.scrub(0, 1380, 1);
  assert.equal(sky.shown(1380, 1), 0);
  assert.equal(sky.clouds(1), -1380);
  assert.equal(sky.live, false);
});

test('presets take the short way and live mode resumes after the transition', () => {
  const sky = createSkyTime();
  sky.scrub(1430, 1400, 0);
  sky.select(10, false, 1400, 100, false);
  assert.equal(wrapDay(sky.shown(1400, 2200)), 0);
  assert.equal(sky.clouds(2200), 40);
  sky.select(30, true, 30, 4300, true);
  assert.equal(sky.live, true);
  assert.equal(sky.shown(31, 4300), 31);
});

test('interrupting a preset preserves the cloud position and stops the animation', () => {
  const sky = createSkyTime();
  sky.select(720, false, 600, 0, false);
  assert.equal(sky.shown(600, 2100), 660);
  sky.scrub(690, 600, 2100);
  assert.equal(sky.shown(600, 2100), 690);
  assert.equal(sky.clouds(2100), 90);
  assert.equal(sky.transitioning, false);
});

test('returning to live time starts gently, accelerates, and settles',()=>{
  const sky=createSkyTime();sky.scrub(0,0,0);sky.select(600,true,600,0,false);
  const points=[0,420,1050,2100,3150,3780,4200].map(t=>sky.shown(600,t));
  assert.ok(points[1]<10,'the first tenth starts slowly');
  assert.ok(points[3]-points[2]>points[2]-points[1],'the middle speeds up');
  assert.ok(600-points[5]<10,'the last tenth settles gently');
  assert.equal(points[6],600);assert.equal(sky.transitioning,false);
});

test('timelapse advances time and clouds continuously across midnight and stops cleanly on scrub or select', () => {
  const sky = createSkyTime();
  sky.scrub(1410, 600, 0);
  sky.play(120, 600, 1000); // 120 min/sec -> 2 min/sec? No, 120 min/s = 2 hours/s
  assert.equal(sky.playing, true);
  assert.equal(sky.live, false);
  // After 0.5 s -> +60 min -> 1470 (wraps to 30)
  assert.equal(wrapDay(sky.shown(600, 1500)), 30);
  const cloudsMid = sky.clouds(1500);
  // Speed change mid-playback preserves exact current minute & cloud offset without jump
  sky.setSpeed(60, 600, 1500);
  assert.equal(wrapDay(sky.shown(600, 1500)), 30);
  assert.equal(sky.clouds(1500), cloudsMid);
  assert.equal(wrapDay(sky.shown(600, 2500)), 90);
  assert.equal(sky.clouds(2500), cloudsMid + 60);

  sky.stopPlay(600, 2500);
  assert.equal(sky.playing, false);
  assert.equal(wrapDay(sky.shown(600, 3500)), 90);

  // Returning to live resets playing flag cleanly
  sky.play(180, 600, 4000);
  sky.select(600, true, 600, 4500, true);
  assert.equal(sky.playing, false);
  assert.equal(sky.live, true);
});

test('jstDateFromYMD resolves JST dates independent of local timezone and compassPoint maps bearings', () => {
  const summerSolstice = jstDateFromYMD(2026, 6, 21, 720);
  assert.deepEqual(jstParts(summerSolstice), { year: 2026, month: 6, day: 21 });
  const winterSolstice = jstDateFromYMD(2026, 12, 22, 720);
  assert.ok(sunPosition(summerSolstice).altitude > sunPosition(winterSolstice).altitude + 0.7);
  assert.equal(compassPoint(0), 'N');
  assert.equal(compassPoint(Math.PI / 2), 'E');
  assert.equal(compassPoint(Math.PI), 'S');
  assert.equal(compassPoint((Math.PI * 3) / 4), 'SE');
});
