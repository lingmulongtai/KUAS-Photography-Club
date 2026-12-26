import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const sceneSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/scene.ts'), 'utf8');
const heroSrc = readFileSync(path.resolve(process.cwd(), 'src/components/KyotoHero.astro'), 'utf8');
const homeSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/home.ts'), 'utf8');

test('scene.ts exports HeroTelemetry and wires Google Maps-style grab pan, centre-pivot orbit, two-finger touch, presets, and telemetry', () => {
  assert.match(sceneSrc, /export interface HeroTelemetry\s*\{/);
  assert.match(sceneSrc, /onTelemetry\?:\s*\(t:\s*HeroTelemetry\)\s*=>\s*void/);
  assert.match(sceneSrc, /startGrabPan\(/);
  assert.match(sceneSrc, /stepGrabPan\(/);
  assert.match(sceneSrc, /startOrbitPivot\(/);
  assert.match(sceneSrc, /dragOrbitPivot\(/);
  assert.match(sceneSrc, /stepOrbitInertia\(/);
  assert.match(sceneSrc, /stepExplorerInertia\(/);
  assert.match(sceneSrc, /zoomExplorerTowardRay\(/);
  assert.match(sceneSrc, /applyAltitudePreset\(/);
  assert.match(sceneSrc, /function getTelemetry\(\):\s*HeroTelemetry/);
  assert.match(sceneSrc, /function setAnglePreset\(/);
  assert.match(sceneSrc, /function setAltitudePreset\(/);
  assert.match(sceneSrc, /get autoOrbit\s*\(\)/);
  assert.match(sceneSrc, /rotation\.state\.yaw\s*-=\s*deltaDeg;/);
});

test('KyotoHero.astro and home.ts integrate Minimal HUD, streamlined explore/flight UI, vertical telemetry rails, and custom selects', () => {
  assert.match(heroSrc, /data-minimal-toggle/);
  assert.match(heroSrc, /data-minimal-dock/);
  assert.doesNotMatch(heroSrc, /data-preset-bar/);
  assert.doesNotMatch(heroSrc, /data-angle-preset=/);
  assert.doesNotMatch(heroSrc, /data-alt-preset=/);
  assert.doesNotMatch(heroSrc, /class="explore-touch"/);
  assert.doesNotMatch(heroSrc, /class="explore-time"/);
  assert.match(heroSrc, /data-telemetry-left/);
  assert.match(heroSrc, /data-telemetry-right/);
  assert.match(heroSrc, /--flight-hud-bottom/);
  assert.match(heroSrc, /\.hero\.is-exploring:not\(\.is-minimal\):not\(\.is-sky-open\)\s+\.sky-toggle/);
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
  assert.doesNotMatch(homeSrc, /createExploreButtons/);
  assert.match(homeSrc, /eagleThermalLift/);
  assert.match(homeSrc, /is-thermal/);
  assert.match(homeSrc, /上昇気流|Thermal \+/);
  assert.match(homeSrc, /--flight-hud-bottom/);
  assert.match(homeSrc, /const prevSheet = dockSheet;/);
  assert.match(homeSrc, /minimalActive \? dockExploreBtn : exploreToggle/);
  assert.match(homeSrc, /onClose:\s*\(\)\s*=>/);
  assert.match(homeSrc, /onTelemetry:\s*\(t\)\s*=>\s*renderTelemetry\(t\)/);
  assert.match(homeSrc, /spotCustom\.sync\(\)/);
  assert.match(homeSrc, /seasonCustom\.sync\(\)/);

  // Unified Japan Atlas UI: #hero-spot lives inside data-minimap-atlas-toolbar, not duplicated in top .spot-nav.
  const spotNavMatch = heroSrc.match(/<div class="spot-nav">[\s\S]*?<\/div>/);
  assert.ok(spotNavMatch, 'expected .spot-nav block');
  assert.doesNotMatch(spotNavMatch[0], /id="hero-spot"/, 'top .spot-nav must not duplicate #hero-spot');
  assert.match(spotNavMatch[0], /data-atlas-open/, 'top .spot-nav must host unified Japan Atlas button');
  const atlasToolbarMatch = heroSrc.match(/data-minimap-atlas-toolbar[\s\S]*?<div class="minimap-place"/);
  assert.ok(atlasToolbarMatch, 'expected atlas toolbar block');
  assert.match(atlasToolbarMatch[0], /id="hero-spot"/, '#hero-spot search picker must live inside Japan Atlas toolbar');
  // No duplicate sky/time eyebrow line above hero h1 (bottom-right sky-toggle already shows time).
  assert.doesNotMatch(heroSrc, /class="edge eyebrow"/);
  assert.doesNotMatch(heroSrc, /data-status/);
});

test('views bar hosts the fullscreen minimal-toggle icon and removes the legacy camera-motion pause button', () => {
  const navMatch = heroSrc.match(/<nav class="views"[\s\S]*?<\/nav>/);
  assert.ok(navMatch, 'expected <nav class="views"> block');
  const navBlock = navMatch[0];

  assert.doesNotMatch(heroSrc, /class="camera-motion"/);
  assert.doesNotMatch(heroSrc, /\.camera-motion\b/);
  assert.doesNotMatch(heroSrc, /pause-symbol|play-symbol/);
  assert.match(navBlock, /class="minimal-toggle"[\s\S]*data-minimal-toggle/);
  assert.match(navBlock, /class="fs-enter"/);
  assert.match(navBlock, /class="fs-exit"/);
  assert.ok(
    navBlock.lastIndexOf('data-minimal-toggle') > navBlock.lastIndexOf('</select>'),
    'minimal-toggle must be placed at the end of <nav class="views">',
  );

  assert.match(homeSrc, /localStorage\.removeItem\('kuas-camera-paused'\)/);
  assert.doesNotMatch(homeSrc, /localStorage\.setItem\(.*kuas-camera-paused/);
  assert.match(homeSrc, /cameraPaused:\s*false/);
  assert.match(homeSrc, /createMinimalFullscreenSync\(/);
});
