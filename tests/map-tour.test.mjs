import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAP_TOUR_STORAGE_KEY,
  computeStep1Placement,
  computeStep2Placement,
} from '../src/scripts/hero/map-tour.ts';
import { nav } from '../src/data/club.ts';

const heroAstro = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
const tourCss = readFileSync(new URL('../src/styles/site-tour.css', import.meta.url), 'utf8');
const homeTs = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');

function intersects(a, b) {
  return (
    a.left < b.left + b.width &&
    a.left + a.width > b.left &&
    a.top < b.top + b.height &&
    a.top + a.height > b.top
  );
}

test('Step 1 placement avoids header, spot picker and sky controls across desktop, phone and 320px viewports', () => {
  const cases = [
    {
      name: '1440x900',
      vp: { width: 1440, height: 900, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
      bubble: { width: 390, height: 225 },
      avoid: [
        { left: 0, top: 0, width: 1440, height: 72 },
        { left: 130, top: 86, width: 380, height: 38 },
        { left: 130, top: 136, width: 700, height: 38 },
        { left: 1030, top: 580, width: 280, height: 260 },
      ],
      opts: { topBandBottom: 174, skyTop: 580, skyBottom: 840 },
    },
    {
      name: '390x844',
      vp: { width: 390, height: 844, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
      bubble: { width: 350, height: 215 },
      avoid: [
        { left: 0, top: 0, width: 390, height: 72 },
        { left: 16, top: 78, width: 358, height: 34 },
        { left: 16, top: 118, width: 358, height: 78 },
        { left: 230, top: 538, width: 144, height: 34 },
      ],
      opts: { topBandBottom: 196, skyTop: 538, skyBottom: 572 },
    },
    {
      name: '320x568',
      vp: { width: 320, height: 568, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
      bubble: { width: 300, height: 180 },
      avoid: [
        { left: 0, top: 0, width: 320, height: 72 },
        { left: 16, top: 78, width: 288, height: 34 },
        { left: 16, top: 118, width: 288, height: 96 },
        { left: 166, top: 334, width: 138, height: 34 },
      ],
      opts: { topBandBottom: 214, skyTop: 334, skyBottom: 368 },
    },
    {
      name: '844x390 landscape',
      vp: { width: 844, height: 390, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
      bubble: { width: 350, height: 168 },
      avoid: [
        { left: 0, top: 0, width: 844, height: 72 },
        { left: 16, top: 78, width: 360, height: 34 },
        { left: 16, top: 118, width: 540, height: 36 },
        { left: 680, top: 202, width: 144, height: 34 },
      ],
      opts: { topBandBottom: 154, skyTop: 202, skyBottom: 236 },
    },
  ];

  for (const c of cases) {
    const placed = computeStep1Placement(c.vp, c.bubble, c.avoid, c.opts);
    assert.ok(placed.left >= 10 && placed.left + c.bubble.width <= c.vp.width - 10, `${c.name}: inside horizontal viewport`);
    assert.ok(placed.top >= 10 && placed.top + c.bubble.height <= c.vp.height - 10, `${c.name}: inside vertical viewport`);
    const rect = { left: placed.left, top: placed.top, width: c.bubble.width, height: c.bubble.height };
    for (const blocker of c.avoid) {
      assert.equal(intersects(rect, blocker), false, `${c.name}: bubble must not cover blocker ${JSON.stringify(blocker)}`);
    }
  }
});

test('Step 2 speech bubble stays inside viewport and aims tail at header nav or narrow MENU button', () => {
  // Desktop header nav
  const desktop = computeStep2Placement(
    { width: 1440, height: 900, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
    { width: 360, height: 185 },
    { left: 680, top: 16, width: 620, height: 40 },
  );
  assert.ok(desktop.left >= 10 && desktop.left + 360 <= 1430);
  assert.equal(desktop.top, 70);
  assert.ok(Math.abs(desktop.left + desktop.tailX - 990) < 1);

  // 320px narrow screen with MENU button at far right
  const narrow = computeStep2Placement(
    { width: 320, height: 568, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
    { width: 300, height: 175 },
    { left: 266, top: 16, width: 42, height: 42 },
  );
  assert.ok(narrow.left >= 10 && narrow.left + 300 <= 310);
  assert.ok(narrow.tailX > 220 && narrow.tailX <= 272, `tail aims right toward MENU button (tailX=${narrow.tailX})`);
});

test('KyotoHero replaces swipe-hint with hand-drawn map-tour using real club nav labels and --hand font', () => {
  assert.doesNotMatch(heroAstro, /swipe-hint/);
  assert.doesNotMatch(homeTs, /kuas-swipe-hint|swipe-hint/);
  assert.match(heroAstro, /id="map-tour"/);
  assert.match(tourCss, /var\(--hand\)/);
  assert.match(heroAstro, /nav\.map\(item => item\[lang\]\)/);
  assert.ok(nav.length >= 6);
  assert.equal(MAP_TOUR_STORAGE_KEY, 'kuas-map-tour-v1');
  assert.doesNotMatch(homeTs, /tourDragWatch/);
});
