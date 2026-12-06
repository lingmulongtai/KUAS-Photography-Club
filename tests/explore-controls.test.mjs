import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const sceneSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/scene.ts'), 'utf8');
const heroSrc = readFileSync(path.resolve(process.cwd(), 'src/components/KyotoHero.astro'), 'utf8');
const homeSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/home.ts'), 'utf8');

test('scene.ts exports HeroTelemetry and wires MapLibre free-explore pan/zoom, twist, presets, and telemetry', () => {
  assert.match(sceneSrc, /export interface HeroTelemetry\s*\{/);
  assert.match(sceneSrc, /onTelemetry\?:\s*\(t:\s*HeroTelemetry\)\s*=>\s*void/);
  assert.match(sceneSrc, /panExplorerOnGround\(/);
  assert.match(sceneSrc, /stepExplorerInertia\(/);
  assert.match(sceneSrc, /zoomExplorerTowardRay\(/);
  assert.match(sceneSrc, /applyAltitudePreset\(/);
  assert.match(sceneSrc, /function getTelemetry\(\):\s*HeroTelemetry/);
  assert.match(sceneSrc, /function setAnglePreset\(/);
  assert.match(sceneSrc, /function setAltitudePreset\(/);
  assert.match(sceneSrc, /get autoOrbit\s*\(\)/);
  assert.match(sceneSrc, /rotation\.state\.yaw\s*-=\s*deltaDeg;/);
});

test('KyotoHero.astro and home.ts integrate Minimal HUD, presets, vertical telemetry rails, and custom selects', () => {
  assert.match(heroSrc, /data-minimal-toggle/);
  assert.match(heroSrc, /data-minimal-dock/);
  assert.match(heroSrc, /data-preset-bar/);
  assert.match(heroSrc, /data-angle-preset="top"/);
  assert.match(heroSrc, /data-alt-preset="aerial"/);
  assert.match(heroSrc, /data-telemetry-left/);
  assert.match(heroSrc, /data-telemetry-right/);
  assert.ok(
    heroSrc.includes('.no-3d .time-control, .no-3d .season-picker, .no-3d .season-pills { display: none; }'),
    'must preserve existing .no-3d rule intact',
  );
  assert.ok(heroSrc.includes('.no-3d .minimal-toggle { display: none; }'));
  assert.ok(heroSrc.includes('.hero.is-minimal.is-dock-sky .hero-inner { display: contents; }'));
  assert.match(heroSrc, /\.hero\.is-minimal\.is-exploring\s+\.minimal-dock\s*\{/);

  assert.match(homeSrc, /enhanceSelect\(/);
  assert.match(homeSrc, /spotCustom\.trigger\.focus\(/);
  assert.doesNotMatch(homeSrc, /spotSelect\.focus\(/);
  assert.doesNotMatch(homeSrc, /syncAutoOrbitLoop/);
  assert.match(homeSrc, /const prevSheet = dockSheet;/);
  assert.match(homeSrc, /minimalActive \? dockExploreBtn : exploreToggle/);
  assert.match(homeSrc, /onClose:\s*\(\)\s*=>/);
  assert.match(homeSrc, /autoBtn\.disabled\s*=\s*motion\.matches;/);
  assert.match(homeSrc, /demo\.setAnglePreset\(/);
  assert.match(homeSrc, /demo\.setAltitudePreset\(/);
  assert.match(homeSrc, /onTelemetry:\s*\(t\)\s*=>\s*renderTelemetry\(t\)/);
  assert.match(homeSrc, /spotCustom\.sync\(\)/);
  assert.match(homeSrc, /seasonCustom\.sync\(\)/);
});
