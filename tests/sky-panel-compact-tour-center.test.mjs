import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeStep1Placement } from '../src/scripts/hero/map-tour.ts';

test('Sky panel keeps only the time slider bar without button clutter or sky-clock canvas', () => {
  const astro = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');
  const start = astro.indexOf('<aside id="hero-sky-chip"');
  const end = astro.indexOf('</aside>', start);
  assert.ok(start > 0 && end > start, 'expected hero-sky-chip panel');
  const panel = astro.slice(start, end);

  assert.match(panel, /id="sky-time"/, 'keeps the time slider input');
  assert.match(panel, /class="time-marks"/, 'keeps the 00-24 time marks');
  assert.match(panel, /class="moon-row"/, 'packs moon metadata tightly on a shared row');

  assert.doesNotMatch(panel, /data-sky-clock-canvas/, 'no decorative sky-clock canvas image');
  assert.doesNotMatch(panel, /data-sky-magic/, 'no magic-hour jump button row');
  assert.doesNotMatch(panel, /data-timelapse-rate/, 'no timelapse rate pill row');
  assert.doesNotMatch(panel, /data-time-play/, 'no timelapse play button');
  assert.doesNotMatch(panel, /data-time-speed/, 'no timelapse speed button');
  assert.doesNotMatch(panel, /data-time="now"/, 'no now button clutter in time heading');
  assert.doesNotMatch(panel, /data-sky-date/, 'no date input clutter in sky panel');
});

test('Step 1 tutorial places at exact viewport center on 1280x720 desktop without dropping to bottom edge', () => {
  const vp = { width: 1280, height: 720, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 };
  const bubble = { width: 400, height: 240 };
  const avoid = [
    { left: 0, top: 0, width: 1280, height: 72 },
    { left: 48, top: 86, width: 760, height: 38 },
    { left: 48, top: 132, width: 620, height: 38 },
    { left: 1080, top: 610, width: 150, height: 38 },
  ];
  const pos = computeStep1Placement(vp, bubble, avoid, { topBandBottom: 170, skyTop: 610, skyBottom: 648 });
  assert.equal(pos.left, 440, 'centered horizontally');
  assert.equal(pos.top, 240, 'centered vertically in viewport');
});
