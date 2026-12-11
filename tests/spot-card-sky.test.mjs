import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const heroAstro = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
const homeTs = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');

function extractBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker}`);
  const next = source.indexOf('<div class="', start + marker.length);
  const sectionEnd = source.indexOf('<aside\n    id="map-tour"', start + marker.length);
  const candidates = [next, sectionEnd].filter((i) => i > start);
  const end = candidates.length ? Math.min(...candidates) : source.length;
  return source.slice(start, end);
}

test('both spot-card and campus-card include synchronized info/sky switcher tabs, slider and season pills', () => {
  for (const marker of ['<div class="campus-card"', '<div class="spot-card"']) {
    const start = heroAstro.indexOf(marker);
    assert.ok(start >= 0, `missing ${marker}`);
    const endMarker = marker.includes('campus') ? '<div class="spot-card"' : '<aside\n    id="map-tour"';
    const block = heroAstro.slice(start, heroAstro.indexOf(endMarker, start));
    assert.match(block, /data-card-tab="info"/, `${marker} missing info tab`);
    assert.match(block, /data-card-tab="sky"/, `${marker} missing sky tab`);
    assert.match(block, /data-card-pane="info"/, `${marker} missing info pane`);
    assert.match(block, /data-card-pane="sky"/, `${marker} missing sky pane`);
    assert.match(block, /data-card-sky-time/, `${marker} missing time slider`);
    assert.match(block, /data-card-time="now"/, `${marker} missing Now button`);
    for (const season of ['auto', 'spring', 'summer', 'autumn', 'winter']) {
      assert.ok(block.includes(`data-season-pill="${season}"`), `${marker} missing ${season} pill`);
    }
  }
});

test('home.ts populates the Kyoto clock immediately before waiting for 3D readiness and binds card sky tabs', () => {
  assert.match(homeTs, /showTimeStatus\(shown\(\)\)/);
  assert.match(homeTs, /hero\.querySelectorAll<HTMLButtonElement>\('button\[data-card-tab\]'\)/);
  assert.match(homeTs, /hero\.querySelectorAll<HTMLInputElement>\('input\[data-card-sky-time\]'\)/);
  assert.match(homeTs, /hero\.querySelectorAll<HTMLButtonElement>\('button\[data-card-time="now"\]'\)/);
});

test('KyotoHero hides dead time/season sliders on no-3d fallback while showing the finishing pill after early intro exit', () => {
  assert.match(heroAstro, /\.no-3d \.time-control,\s*\.no-3d \.season-picker,\s*\.no-3d \.season-pills\s*\{\s*display:\s*none;\s*\}/);
  assert.match(heroAstro, /\.scene-finishing/);
  assert.ok(extractBlock(heroAstro, '<p class="scene-finishing"').length > 0);
});
