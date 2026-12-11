import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  chooseCoverCutoff,
  coverFitTransform,
  evaluateCutoff,
  GLYPH_OCCLUSION_MAX,
  OCCLUSION_MAX,
  OCCLUSION_MIN,
  parseFocusPosition,
  rgbaToNearness,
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

test('parseFocusPosition parses percentage pairs and falls back to center', () => {
  assert.deepEqual(parseFocusPosition(undefined), [0.5, 0.5]);
  assert.deepEqual(parseFocusPosition('50% 35%'), [0.5, 0.35]);
  assert.deepEqual(parseFocusPosition('12.5% 80%'), [0.125, 0.8]);
  assert.deepEqual(parseFocusPosition('bad'), [0.5, 0.5]);
});

test('coverFitTransform matches CSS object-fit: cover and object-position', () => {
  // 1400x933 landscape photo in 1050x450 (21:9) box: width fits, height crops vertically.
  const wide = coverFitTransform([1050, 450], [1400, 933], [0.5, 0.5]);
  assert.equal(wide.scale[0], 1);
  assert.equal(wide.offset[0], 0);
  assert.ok(Math.abs(wide.scale[1] - 450 / (933 * (1050 / 1400))) < 1e-6);
  assert.ok(Math.abs(wide.offset[1] - (1 - wide.scale[1]) / 2) < 1e-6);

  // Top-aligned focus (50% 0%) anchors offset[1] to 0; bottom-aligned (50% 100%) to 1 - scale[1].
  const topFocus = coverFitTransform([1050, 450], [1400, 933], [0.5, 0]);
  assert.equal(topFocus.offset[1], 0);
  const botFocus = coverFitTransform([1050, 450], [1400, 933], [0.5, 1]);
  assert.ok(Math.abs(botFocus.offset[1] - (1 - botFocus.scale[1])) < 1e-6);

  // Same landscape photo in 360x450 (4:5) phone box: height fits, width crops horizontally.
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

test('chooseCoverCutoff finds a clean cutoff in the depth gap for partial subject occlusion', () => {
  // 1000x400 cover with 1000x400 image (1:1 mapping).
  // Foreground pillar (nearness = 0.85) covers the bottom half of the middle 3 glyphs out of 10.
  // Total occlusion ~ 3 * 0.5 / 10 = 15%, max single glyph ~ 50% (well within 6-30% and <= 55%).
  const depth = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.65 && v >= 0.52 ? 0.85 : 0.15));
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4); // x: 100..896, y: 160..240 (v: 0.40..0.60)
  const res = chooseCoverCutoff({
    depth,
    box: [1000, 400],
    image: [1000, 400],
    glyphs,
  });

  assert.notEqual(res.cutoff, null);
  assert.ok(res.cutoff > 0.25 && res.cutoff < 0.75, `expected cutoff in depth gap, got ${res.cutoff}`);
  assert.ok(res.totalOcclusion >= OCCLUSION_MIN && res.totalOcclusion <= OCCLUSION_MAX);
  assert.ok(res.maxTotalOcclusion <= OCCLUSION_MAX);
  assert.ok(res.maxGlyphOcclusion <= GLYPH_OCCLUSION_MAX);
});

test('chooseCoverCutoff rejects inverted depth, uniform surfaces, and insufficient occlusion', () => {
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4);

  // 1. Inverted depth (sky is bright 0.85 covering 85% of glyphs, subject is dark 0.15): rejected.
  const inverted = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.65 && v >= 0.52 ? 0.15 : 0.85));
  assert.equal(chooseCoverCutoff({ depth: inverted, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 2. Flat uniform surface at 0.80: must NOT pass via a semi-transparent smoothstep veil.
  const flat = makeDepth(100, 40, () => 0.8);
  assert.equal(chooseCoverCutoff({ depth: flat, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 3. Almost no occlusion (< 6%): stays fully in front.
  const tiny = makeDepth(200, 80, (u, v) => (u >= 0.49 && u <= 0.51 && v >= 0.56 ? 0.9 : 0.1));
  assert.equal(chooseCoverCutoff({ depth: tiny, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);
});

test('chooseCoverCutoff rejects cutoffs where one glyph is buried or parallax travel pushes it over limit', () => {
  const glyphs = makeRowGlyphs(10, 100, 160, 76, 80, 4); // each glyph is 76x80, v = 0.40..0.60

  // 1. Narrow pillar fully covering 2 glyphs (20% total, but 100% on those 2 glyphs): rejected.
  const buriedGlyph = makeDepth(200, 80, (u, v) => (u >= 0.42 && u <= 0.58 && v >= 0.35 ? 0.9 : 0.1));
  assert.equal(chooseCoverCutoff({ depth: buriedGlyph, box: [1000, 400], image: [1000, 400], glyphs }).cutoff, null);

  // 2. Parallax travel test: at rest a glyph is 52% covered vertically, which is <= 55% at rest,
  // but with strength = 0.08 the foreground shifts further over the glyph during travel (> 55%).
  const borderline = makeDepth(200, 80, (u, v) => (u >= 0.35 && u <= 0.65 && v >= 0.495 ? 0.9 : 0.1));
  const atZeroMotion = evaluateCutoff(
    { depth: borderline, box: [1000, 400], image: [1000, 400], glyphs, strength: 0 },
    0.5,
  );
  const withMotion = evaluateCutoff(
    { depth: borderline, box: [1000, 400], image: [1000, 400], glyphs, strength: 0.08 },
    0.5,
  );
  assert.ok(atZeroMotion.maxGlyphOcclusion <= GLYPH_OCCLUSION_MAX, 'should pass at rest');
  assert.ok(withMotion.maxGlyphOcclusion > GLYPH_OCCLUSION_MAX, 'parallax travel should exceed glyph limit at cutoff 0.5');
  const chosen = chooseCoverCutoff({ depth: borderline, box: [1000, 400], image: [1000, 400], glyphs, strength: 0.08 });
  if (chosen.cutoff !== null) {
    assert.ok(chosen.maxGlyphOcclusion <= GLYPH_OCCLUSION_MAX, 'any chosen cutoff must stay within glyph limit under motion');
  }
  assert.equal(
    chooseCoverCutoff({ depth: borderline, box: [1000, 400], image: [1000, 400], glyphs, strength: 0.16 }).cutoff,
    null,
    'larger parallax travel leaves no safe cutoff',
  );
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
  }
});
