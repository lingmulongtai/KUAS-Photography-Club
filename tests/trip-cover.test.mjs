import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  chooseCoverCutoff,
  coverFitTransform,
  GLYPH_OCCLUSION_MAX,
  OCCLUSION_MAX,
  OCCLUSION_MIN,
  parseFocusPosition,
  rgbaToNearness,
  SHORT_GLYPH_OCCLUSION_MAX,
  SHORT_OCCLUSION_MAX,
} from '../src/lib/trip-cover.ts';
import { appendPhotos } from '../src/lib/admin/content.ts';

function makeDepth(width, height, fillFn) {
  const nearness = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      nearness[y * width + x] = fillFn((x + 0.5) / width, (y + 0.5) / height);
    }
  }
  return { width, height, nearness };
}

function makeRowGlyphs(count, startX, top, glyphW, glyphH, gap = 4) {
  return Array.from({ length: count }, (_, i) => ({
    left: startX + i * (glyphW + gap),
    top,
    width: glyphW,
    height: glyphH,
  }));
}

test('parseFocusPosition parses percentage pairs, keywords, and falls back to center', () => {
  assert.deepEqual(parseFocusPosition(undefined), [0.5, 0.5]);
  assert.deepEqual(parseFocusPosition('50% 35%'), [0.5, 0.35]);
  assert.deepEqual(parseFocusPosition('12.5% 80%'), [0.125, 0.8]);
  assert.deepEqual(parseFocusPosition('left bottom'), [0, 1]);
  assert.deepEqual(parseFocusPosition('bad'), [0.5, 0.5]);
});

test('coverFitTransform matches CSS object-fit: cover and object-position', () => {
  const wide = coverFitTransform([1050, 450], [1400, 933], [0.5, 0.5]);
  assert.equal(wide.scale[0], 1);
  assert.equal(wide.offset[0], 0);
  assert.ok(Math.abs(wide.scale[1] - 450 / (933 * (1050 / 1400))) < 1e-6);
  assert.ok(Math.abs(wide.offset[1] - (1 - wide.scale[1]) / 2) < 1e-6);

  const topFocus = coverFitTransform([1050, 450], [1400, 933], [0.5, 0]);
  assert.equal(topFocus.offset[1], 0);
  const botFocus = coverFitTransform([1050, 450], [1400, 933], [0.5, 1]);
  assert.ok(Math.abs(botFocus.offset[1] - (1 - botFocus.scale[1])) < 1e-6);

  const phone = coverFitTransform([360, 450], [1400, 933], [0.5, 0.5]);
  assert.equal(phone.scale[1], 1);
  assert.equal(phone.offset[1], 0);
  assert.ok(phone.scale[0] < 0.6);
});

test('rgbaToNearness reads red channel as 0..1 nearness (bright = near)', () => {
  const rgba = new Uint8Array([0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
  const n = rgbaToNearness(rgba, 3, 1);
  assert.equal(n[0], 0);
  assert.ok(Math.abs(n[1] - 128 / 255) < 1e-6);
  assert.equal(n[2], 1);
});

test('chooseCoverCutoff accepts one or two solid subjects rising from below', () => {
  // 10 glyphs across x: 100..896, y: 160..240 (v: 0.40..0.60) on a 1000x400 frame.
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4);

  // Single solid subject rising from below into the bottom ~35% of 3 glyphs (total ~10.5%).
  const single = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.62 && v >= 0.53 ? 0.85 : 0.15));
  const res1 = chooseCoverCutoff({ depth: single, box: [1000, 400], image: [1000, 400], glyphs });
  assert.notEqual(res1.cutoff, null);
  assert.ok(res1.cutoff > 0.25 && res1.cutoff < 0.75, `expected cutoff in depth gap, got ${res1.cutoff}`);
  assert.ok(res1.totalOcclusion >= OCCLUSION_MIN && res1.totalOcclusion <= OCCLUSION_MAX);
  assert.ok(res1.maxTotalOcclusion <= OCCLUSION_MAX);
  assert.ok(res1.maxGlyphOcclusion <= GLYPH_OCCLUSION_MAX);

  // Two distinct solid subjects (e.g. two pigeons) rising from below: also accepted.
  const pair = makeDepth(200, 80, (u, v) =>
    (((u >= 0.22 && u <= 0.34) || (u >= 0.62 && u <= 0.74)) && v >= 0.53 ? 0.85 : 0.15),
  );
  const res2 = chooseCoverCutoff({ depth: pair, box: [1000, 400], image: [1000, 400], glyphs });
  assert.notEqual(res2.cutoff, null);
  assert.ok(res2.maxGlyphOcclusion <= GLYPH_OCCLUSION_MAX);
});

test('chooseCoverCutoff rejects slopes, twigs, hanging branches, and scattered fragments', () => {
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4); // v: 0.40..0.60

  // 1. Sloping water/ground plane (smooth vertical depth gradient): rejected by slope stability.
  const slope = makeDepth(200, 80, (_u, v) => Math.max(0, Math.min(1, v)));
  assert.equal(chooseCoverCutoff({ depth: slope, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 2. Horizontal twig crossing the middle of glyphs with background below: rejected by support-from-below.
  const twig = makeDepth(200, 80, (u, v) => (u >= 0.2 && u <= 0.8 && v >= 0.47 && v <= 0.53 ? 0.88 : 0.12));
  assert.equal(chooseCoverCutoff({ depth: twig, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 3. Branch hanging down from the top of the frame: not supported from below and not grounded below title.
  const hanging = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.62 && v <= 0.48 ? 0.88 : 0.12));
  assert.equal(chooseCoverCutoff({ depth: hanging, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 4. Scattered fragments (4 separate rising spikes across the title): rejected by compactness (> 2 blobs).
  const scattered = makeDepth(200, 80, (u, v) => {
    const spike =
      (u >= 0.12 && u <= 0.18) ||
      (u >= 0.32 && u <= 0.38) ||
      (u >= 0.56 && u <= 0.62) ||
      (u >= 0.78 && u <= 0.84);
    return spike && v >= 0.53 ? 0.88 : 0.12;
  });
  assert.equal(chooseCoverCutoff({ depth: scattered, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);
});

test('chooseCoverCutoff enforces readability caps, majority limits, short-title rules, and basics', () => {
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4); // v: 0.40..0.60

  // 1. Single glyph > 45% covered (rising pillar covers 55% of 2 glyphs): rejected.
  const buriedGlyph = makeDepth(200, 80, (u, v) => (u >= 0.42 && u <= 0.58 && v >= 0.49 ? 0.88 : 0.12));
  assert.equal(chooseCoverCutoff({ depth: buriedGlyph, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 2. Majority of glyphs (> 35% of chars) over 25% hidden (wide wall rising 32% into 6 of 10 glyphs): rejected.
  const wideWall = makeDepth(200, 80, (u, v) => (u >= 0.2 && u <= 0.8 && v >= 0.535 ? 0.88 : 0.12));
  assert.equal(chooseCoverCutoff({ depth: wideWall, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 3. Short title (<= 3 chars): stricter glyph and count limits.
  const shortGlyphs = makeRowGlyphs(3, 350, 160, 96, 80, 4); // x: 350..646, v: 0.40..0.60
  // Covering 1 glyph by ~25% (total ~8%) passes short-title limits.
  const gentleShort = makeDepth(200, 80, (u, v) => (u >= 0.45 && u <= 0.55 && v >= 0.555 ? 0.88 : 0.12));
  const shortPass = chooseCoverCutoff({ depth: gentleShort, box: [1000, 400], image: [1000, 400], glyphs: shortGlyphs });
  assert.notEqual(shortPass.cutoff, null);
  assert.ok(shortPass.maxTotalOcclusion <= SHORT_OCCLUSION_MAX);
  assert.ok(shortPass.maxGlyphOcclusion <= SHORT_GLYPH_OCCLUSION_MAX);
  // Covering 1 glyph by ~42% would pass on a long title, but is rejected on a 3-char title (> 35%).
  const heavyShort = makeDepth(200, 80, (u, v) => (u >= 0.45 && u <= 0.55 && v >= 0.515 ? 0.88 : 0.12));
  assert.equal(chooseCoverCutoff({ depth: heavyShort, box: [1000, 400], image: [1000, 400], glyphs: shortGlyphs }).cutoff, null);

  // 4. Inverted depth, uniform flat surface, and tiny occlusion (< 6%): all rejected.
  const inverted = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.65 && v >= 0.52 ? 0.15 : 0.85));
  assert.equal(chooseCoverCutoff({ depth: inverted, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);
  const flat = makeDepth(100, 40, () => 0.8);
  assert.equal(chooseCoverCutoff({ depth: flat, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);
  const tiny = makeDepth(200, 80, (u, v) => (u >= 0.49 && u <= 0.51 && v >= 0.56 ? 0.9 : 0.1));
  assert.equal(chooseCoverCutoff({ depth: tiny, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);
});

test('appendPhotos preserves front-matter cover configuration intact', () => {
  const md = [
    '---',
    'title: テスト撮影会',
    'date: 2026-10-01',
    'place: 京都',
    'summary: テスト記録です。',
    'cover:',
    '  src: /photos/test-roll/02.jpg',
    '  title: top',
    '  focus: 50% 30%',
    '  focusPhone: 40% 50%',
    'photos:',
    '  - src: /photos/test-roll/01.jpg',
    '    alt: 1枚目',
    '    by: 部員A',
    '  - src: /photos/test-roll/02.jpg',
    '    alt: 2枚目',
    '    by: 部員B',
    '---',
    '',
    '本文です。',
    '',
  ].join('\n');

  const updated = appendPhotos(md, 'test-roll', [{ name: '03.jpg', alt: '3枚目', by: '部員C' }]);
  const front = parse(updated.split('---')[1]);
  assert.deepEqual(front.cover, {
    src: '/photos/test-roll/02.jpg',
    title: 'top',
    focus: '50% 30%',
    focusPhone: '40% 50%',
  });
  assert.equal(front.photos.length, 3);
});

test('every trip front-matter cover references an existing photo in the same trip', () => {
  const dir = join(process.cwd(), 'src', 'content', 'trips');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const front = parse(readFileSync(join(dir, file), 'utf8').split('---')[1]);
    if (!front.cover) continue;
    assert.ok(
      Array.isArray(front.photos) && front.photos.some((p) => p.src === front.cover.src),
      `${file}: cover.src "${front.cover.src}" not found in photos`,
    );
    if (front.cover.title !== undefined) {
      assert.ok(['top', 'middle', 'bottom'].includes(front.cover.title), `${file}: invalid cover.title`);
    }
    if (front.cover.focus !== undefined) {
      assert.match(front.cover.focus, /^\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/, `${file}: invalid cover.focus`);
    }
    if (front.cover.focusPhone !== undefined) {
      assert.match(front.cover.focusPhone, /^\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/, `${file}: invalid cover.focusPhone`);
    }
  }
});
