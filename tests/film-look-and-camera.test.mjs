import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FILM_LOOKS,
  FILM_LOOK_INDEX,
  FOCAL_LENGTHS_MM,
  buildCaptureFilename,
  focalLengthToVerticalFovDeg,
  getFilmLookMeta,
  parseFilmLook,
  verticalFovDegToFocalLengthMm,
} from '../src/scripts/hero/film-look.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('focal length <-> vertical FOV optical mapping matches 35 mm full-frame geometry', () => {
  assert.deepEqual([...FOCAL_LENGTHS_MM], [24, 35, 50, 85]);
  // 24 mm sensor height: 24mm -> 53.13 deg, 35mm -> 37.85 deg, 50mm -> 26.99 deg, 85mm -> 16.07 deg
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(24) - 53.13) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(35) - 37.85) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(50) - 26.99) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(85) - 16.07) < 0.05);

  for (const mm of FOCAL_LENGTHS_MM) {
    assert.equal(verticalFovDegToFocalLengthMm(focalLengthToVerticalFovDeg(mm)), mm);
  }
  // Safe clamping on invalid/extreme inputs
  assert.equal(focalLengthToVerticalFovDeg(NaN), focalLengthToVerticalFovDeg(35));
  assert.ok(focalLengthToVerticalFovDeg(1) <= 75);
  assert.ok(focalLengthToVerticalFovDeg(9999) >= 10);
});

test('film look registry, parser, and capture filenames stay consistent and sanitized', () => {
  assert.equal(FILM_LOOKS.length, 4);
  assert.equal(FILM_LOOK_INDEX.natural, 0);
  assert.equal(FILM_LOOK_INDEX.mono, 1);
  assert.equal(FILM_LOOK_INDEX.film, 2);
  assert.equal(FILM_LOOK_INDEX.cinema, 3);
  assert.equal(parseFilmLook('mono'), 'mono');
  assert.equal(parseFilmLook('film'), 'film');
  assert.equal(parseFilmLook('cinema'), 'cinema');
  assert.equal(parseFilmLook('unknown'), 'natural');
  assert.equal(getFilmLookMeta('mono').badge, 'MONO 400');

  const d = new Date(2026, 11, 26, 9, 5);
  assert.equal(buildCaptureFilename('miyajima', 35, 'mono', d), 'kuas-photo-miyajima-35mm-mono-20261226-0905.png');
  assert.equal(buildCaptureFilename('mtFuji', 85, 'natural', d), 'kuas-photo-mtfuji-85mm-20261226-0905.png');
  assert.equal(buildCaptureFilename('  ../evil/path ', 50, 'film', d), 'kuas-photo-evil-path-50mm-film-20261226-0905.png');
});

test('post.ts FinishShader wires uFilmLook with +0 extra passes and KyotoHero/home expose viewfinder controls', () => {
  const postSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/post.ts'), 'utf8');
  const astroSrc = fs.readFileSync(path.join(ROOT, 'src/components/KyotoHero.astro'), 'utf8');
  const homeSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/home.ts'), 'utf8');

  assert.match(postSrc, /uFilmLook:\s*\{\s*value:\s*0\s*\}/, 'FinishShader defines uFilmLook uniform');
  assert.match(postSrc, /if \(uFilmLook > 0\.5\)/, 'FinishShader gates film look grading behind single uFilmLook branch');
  assert.match(postSrc, /filmLook:\s*fusedFinalPass\.uniforms\.uFilmLook/, 'post controller exports filmLook uniform');
  assert.match(astroSrc, /data-camera-viewfinder/, 'KyotoHero renders optical viewfinder overlay');
  assert.match(astroSrc, /data-camera-shutter/, 'KyotoHero renders tactile shutter button');
  assert.match(homeSrc, /demo\.capturePhoto\(\)/, 'home.ts triggers clean canvas PNG capture');
});
