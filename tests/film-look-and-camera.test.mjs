import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APERTURE_STOPS,
  EV_COMP_MAX,
  EV_COMP_MIN,
  FILM_LOOKS,
  FILM_LOOK_INDEX,
  FOCAL_LENGTHS_MM,
  apertureToStarburstScale,
  buildCaptureFilename,
  clampEvComp,
  computeGalleryPrintLayout,
  evCompToExposureScale,
  focalLengthToVerticalFovDeg,
  formatApertureStop,
  formatEvComp,
  formatJstTimestamp,
  getFilmLookMeta,
  parseApertureStop,
  parseFilmLook,
  parseFocalLengthMm,
  verticalFovDegToFocalLengthMm,
} from '../src/scripts/hero/film-look.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('focal length <-> vertical FOV optical mapping matches 35 mm full-frame geometry including 135mm & 200mm telephoto', () => {
  assert.deepEqual([...FOCAL_LENGTHS_MM], [24, 35, 50, 85, 135, 200]);
  // 24 mm sensor height: 24mm -> 53.13 deg, 35mm -> 37.85 deg, 50mm -> 26.99 deg, 85mm -> 16.07 deg, 135mm -> 10.16 deg, 200mm -> 6.87 deg
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(24) - 53.13) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(35) - 37.85) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(50) - 26.99) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(85) - 16.07) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(135) - 10.16) < 0.05);
  assert.ok(Math.abs(focalLengthToVerticalFovDeg(200) - 6.87) < 0.05);

  for (const mm of FOCAL_LENGTHS_MM) {
    assert.equal(parseFocalLengthMm(mm), mm);
    assert.equal(verticalFovDegToFocalLengthMm(focalLengthToVerticalFovDeg(mm)), mm);
  }
  assert.equal(parseFocalLengthMm(42), null);

  // Safe clamping on invalid/extreme inputs
  assert.equal(focalLengthToVerticalFovDeg(NaN), focalLengthToVerticalFovDeg(35));
  assert.ok(focalLengthToVerticalFovDeg(1) <= 75);
  assert.ok(focalLengthToVerticalFovDeg(9999) >= 6);
});

test('aperture starburst scale, EV compensation, and JST EXIF formatting stay monotonic and deterministic', () => {
  assert.deepEqual([...APERTURE_STOPS], [2.8, 5.6, 8, 11, 16]);
  assert.equal(parseApertureStop(2.8), 2.8);
  assert.equal(parseApertureStop('16'), 16);
  assert.equal(parseApertureStop('invalid'), 8);
  assert.equal(formatApertureStop(2.8), 'f/2.8');
  assert.equal(formatApertureStop(16), 'f/16');

  // Starburst diffraction scales monotonically from wide-open f/2.8 -> f/8 baseline (1.0) -> f/16 spikes
  assert.equal(apertureToStarburstScale(8), 1.0);
  for (let i = 1; i < APERTURE_STOPS.length; i++) {
    assert.ok(
      apertureToStarburstScale(APERTURE_STOPS[i]) > apertureToStarburstScale(APERTURE_STOPS[i - 1]),
      `expected starburst scale at f/${APERTURE_STOPS[i]} > f/${APERTURE_STOPS[i - 1]}`,
    );
  }

  // EV compensation snaps to 0.5 EV steps within [-2.0, +2.0] and maps to exact optical 2^EV exposure scale
  assert.equal(clampEvComp(0), 0);
  assert.equal(clampEvComp(-0), 0);
  assert.equal(clampEvComp(0.49), 0.5);
  assert.equal(clampEvComp(-5), EV_COMP_MIN);
  assert.equal(clampEvComp(5), EV_COMP_MAX);
  assert.equal(clampEvComp(NaN), 0);
  assert.equal(evCompToExposureScale(0), 1);
  assert.equal(evCompToExposureScale(1), 2);
  assert.equal(evCompToExposureScale(-1), 0.5);
  assert.equal(formatEvComp(0), '±0.0 EV');
  assert.equal(formatEvComp(0.5), '+0.5 EV');
  assert.equal(formatEvComp(-1.5), '-1.5 EV');

  // UTC -> JST (+9h) formatting is independent of host machine timezone
  const utc = new Date(Date.UTC(2026, 11, 28, 15, 30)); // 2026-12-29 00:30 JST
  assert.equal(formatJstTimestamp(utc), '2026.12.29 00:30 JST');

  // Gallery print border layout keeps >=10% center gutter on landscape and stacks cleanly on portrait mobile
  const land = computeGalleryPrintLayout(1280, 720);
  assert.equal(land.stacked, false);
  assert.ok(land.leftMaxW + land.rightMaxW <= 1280 * 0.92, 'landscape left/right EXIF columns must never overlap');
  const port = computeGalleryPrintLayout(780, 1688);
  assert.equal(port.stacked, true);
  assert.ok(port.titleSize <= 28, `portrait mobile title size must stay balanced (<=28px), got ${port.titleSize}`);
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
  assert.equal(buildCaptureFilename('mtFuji', 200, 'natural', d), 'kuas-photo-mtfuji-200mm-20261226-0905.png');
  assert.equal(buildCaptureFilename('  ../evil/path ', 135, 'film', d), 'kuas-photo-evil-path-135mm-film-20261226-0905.png');
});

test('post.ts FinishShader wires uFilmLook, analog halation, & uSunIntensity (+0 passes) and UI exposes Pro Viewfinder', () => {
  const postSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/post.ts'), 'utf8');
  const starburstSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/starburst.ts'), 'utf8');
  const astroSrc = fs.readFileSync(path.join(ROOT, 'src/components/KyotoHero.astro'), 'utf8');
  const homeSrc = fs.readFileSync(path.join(ROOT, 'src/scripts/hero/home.ts'), 'utf8');

  assert.match(postSrc, /uFilmLook:\s*\{\s*value:\s*0\s*\}/, 'FinishShader defines uFilmLook uniform');
  assert.match(postSrc, /uSunIntensity:\s*\{\s*value:\s*1\.0\s*\}/, 'FinishShader defines uSunIntensity uniform');
  assert.match(postSrc, /if \(uFilmLook > 1\.5\)/, 'FinishShader applies zero-tap red-orange halation in Film/Cinema looks');
  assert.match(postSrc, /if \(uFilmLook > 0\.5\)/, 'FinishShader gates film look grading behind single uFilmLook branch');
  assert.match(postSrc, /filmLook:\s*fusedFinalPass\.uniforms\.uFilmLook/, 'post controller exports filmLook uniform');
  assert.match(starburstSrc, /setApertureScale\(scale:\s*number\)/, 'starburst exposes aperture-linked intensity scale');

  assert.match(astroSrc, /data-camera-viewfinder/, 'KyotoHero renders optical viewfinder overlay');
  assert.match(astroSrc, /data-camera-focal="135"/, 'KyotoHero exposes 135mm telephoto');
  assert.match(astroSrc, /data-camera-focal="200"/, 'KyotoHero exposes 200mm telephoto');
  assert.match(astroSrc, /data-camera-aperture/, 'KyotoHero exposes aperture f-stop control');
  assert.match(astroSrc, /data-camera-ev-down/, 'KyotoHero exposes EV exposure compensation stepper');
  assert.match(astroSrc, /data-camera-frame/, 'KyotoHero exposes EXIF gallery print border toggle');
  assert.match(astroSrc, /data-camera-shutter/, 'KyotoHero renders tactile shutter button');
  assert.match(homeSrc, /demo\.capturePhoto\(\)/, 'home.ts triggers clean canvas PNG capture');
  assert.match(homeSrc, /composeGalleryPrintBlob\(/, 'home.ts composites optional EXIF gallery print mat');
});
