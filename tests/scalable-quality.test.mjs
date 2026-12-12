import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import {
  createAdaptiveQuality,
  effectBudgetForTier,
  parseQualityPreset,
  regionalBudgetForTier,
  resolvePresetRange,
} from '../src/scripts/hero/adaptive-quality.ts';
import {
  hasReleasedStaticBuffers,
  releaseGeometryOnUpload,
} from '../src/scripts/hero/geometry-memory.ts';

function loadSelectRegionalPhotoZoom() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export { selectRegionalPhotoZoom } from './src/scripts/hero/regional-photo.ts';`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports.selectRegionalPhotoZoom;
}

test('effectBudgetForTier scales smoothly from Tier 0 (mobile/low-end) through Tier 4 (Ultra)', () => {
  const tiers = [0, 1, 2, 3, 4].map((t) => effectBudgetForTier(t));

  // Tier 0 disables expensive post/reflection passes and trims traffic & cache budgets.
  assert.equal(tiers[0].sunRays, false);
  assert.equal(tiers[0].waterReflection, false);
  assert.equal(tiers[0].msaaSamples, 0);
  assert.equal(tiers[0].shadowSize, 1024);
  assert.ok(tiers[0].carsFraction < 0.4);
  assert.ok(tiers[0].carsHz <= 20);
  assert.equal(regionalBudgetForTier(0).photoRadius, 1);

  // Monotonic scaling across tiers 0 -> 4.
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(tiers[i].cloudSteps > tiers[i - 1].cloudSteps, `tier ${i} cloudSteps increases`);
    assert.ok(tiers[i].shadowSize > tiers[i - 1].shadowSize, `tier ${i} shadowSize increases`);
    assert.ok(tiers[i].cloudScale >= tiers[i - 1].cloudScale, `tier ${i} cloudScale non-decreasing`);
    assert.ok(tiers[i].forestCacheBytes > tiers[i - 1].forestCacheBytes, `tier ${i} forestCacheBytes increases`);
    assert.ok(tiers[i].terrainCacheLimit >= tiers[i - 1].terrainCacheLimit, `tier ${i} terrainCacheLimit non-decreasing`);
  }

  // Tier 4 Ultra runs full-res clouds, larger shadows, MSAA ceiling, and expanded pixel cap.
  assert.equal(tiers[4].cloudScale, 1.0);
  assert.ok(tiers[4].cloudSteps >= 56);
  assert.ok(tiers[4].shadowSize >= 6144);
  assert.ok(tiers[4].msaaSamples >= 4);
  assert.ok(tiers[4].maxRenderPixels > tiers[3].maxRenderPixels);
});

test('Ultra (tier 4) promotes only on sustained GPU timer headroom and steps down fast on overload', () => {
  const aq = createAdaptiveQuality(
    { cores: 16, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'ANGLE (NVIDIA GeForce RTX 5060 Laptop GPU Direct3D11)' },
    2.0,
    'auto',
  );
  assert.equal(aq.tier, 3);
  assert.equal(aq.maxTier, 4);

  let now = 0;
  // Pass initial 3.5 s settle window.
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now, false, 8.0);
  }
  assert.equal(aq.tier, 3, 'does not jump to Ultra during initial settle window');

  // If GPU time is high (15 ms > 13.8 ms) even at 60 fps rAF, Ultra must NOT engage.
  for (let i = 0; i < 600; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now, false, 15.0);
  }
  assert.equal(aq.tier, 3, 'vsync 60 fps without GPU headroom stays at tier 3');

  // Sustained low GPU time (10.5 ms < 13.8 ms) promotes cleanly into Ultra (tier 4).
  let promotedAt = -1;
  for (let i = 0; i < 600; i++) {
    now += 1 / 60;
    const state = aq.step(1 / 60, now, false, 10.5);
    if (state.tierChanged && state.tier === 4) {
      promotedAt = now;
      break;
    }
  }
  assert.equal(aq.tier, 4, 'promotes to Ultra on sustained GPU headroom');
  assert.ok(promotedAt > 0);

  // Brief GPU spike (< 1 s) must not immediately bounce out of Ultra.
  for (let i = 0; i < 25; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now, false, 20.0);
  }
  assert.equal(aq.tier, 4, 'brief GPU spike is filtered by hysteresis');

  // Sustained GPU overload (19 ms > 17.5 ms for > 1.2 s) steps down fast from Ultra to tier 3.
  let demoted = false;
  for (let i = 0; i < 120; i++) {
    now += 1 / 60;
    const state = aq.step(1 / 60, now, false, 19.0);
    if (state.tierChanged && state.tier === 3) {
      demoted = true;
      break;
    }
  }
  assert.ok(demoted, 'steps down fast from Ultra when GPU time exceeds budget');
  assert.equal(aq.tier, 3);
});

test('manual quality presets map cleanly and High still falls back automatically if FPS collapses', () => {
  assert.equal(parseQualityPreset(undefined), 'auto');
  assert.equal(parseQualityPreset('bogus'), 'auto');
  assert.equal(parseQualityPreset('light'), 'light');
  assert.equal(parseQualityPreset('standard'), 'standard');
  assert.equal(parseQualityPreset('high'), 'high');

  const desktopBase = { initial: 2, max: 3 };
  assert.deepEqual(resolvePresetRange(desktopBase, 'light', 'AMD Radeon 890M'), {
    initial: 0,
    max: 0,
    dprCap: 1.25,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'standard', 'AMD Radeon 890M'), {
    initial: 2,
    max: 2,
    dprCap: 1.5,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'high', 'AMD Radeon 890M'), {
    initial: 3,
    max: 4,
    dprCap: null,
    preferUltra: true,
  });
  // Software renderers never unlock Ultra even when High is selected.
  assert.equal(resolvePresetRange({ initial: 0, max: 1 }, 'high', 'SwiftShader').max, 1);

  // Light preset locks tier 0 and DPR <= 1.25 even at 120 fps.
  const lightAq = createAdaptiveQuality(
    { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'RTX 5060' },
    2.0,
    'light',
  );
  assert.equal(lightAq.tier, 0);
  assert.equal(lightAq.pixelRatio, 1.25);
  let now = 0;
  for (let i = 0; i < 900; i++) {
    now += 1 / 120;
    lightAq.step(1 / 120, now, false, 4.0);
  }
  assert.equal(lightAq.tier, 0, 'light preset stays locked to tier 0');
  assert.ok(lightAq.pixelRatio <= 1.25);

  // High preset can reach Ultra on strong headroom, yet automatically steps down if FPS collapses.
  const highAq = createAdaptiveQuality(
    { cores: 8, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'AMD Radeon 890M' },
    2.0,
    'high',
  );
  assert.equal(highAq.tier, 3);
  now = 0;
  for (let i = 0; i < 600; i++) {
    now += 1 / 60;
    highAq.step(1 / 60, now, false, 8.0);
  }
  assert.equal(highAq.tier, 4, 'high preset allows Ultra when GPU has headroom');

  // Simulate FPS collapse (15 fps = 66 ms/frame, GPU 35 ms): must drop all the way down automatically.
  for (let i = 0; i < 500; i++) {
    now += 0.066;
    highAq.step(0.066, now, false, 35.0);
  }
  assert.equal(highAq.tier, 0, 'high preset falls back to tier 0 when FPS collapses');
  assert.ok(highAq.pixelRatio < 2.0, 'high preset also lowers DPR when FPS collapses');

  // Runtime setPreset switches immediately between presets.
  const switched = highAq.setPreset('standard');
  assert.equal(switched.preset, 'standard');
  assert.ok(highAq.maxTier <= 2);
  assert.ok(highAq.pixelRatio <= 1.5);
});

test('releaseGeometryOnUpload frees large CPU typed arrays after upload while protecting small shared and kept attributes', () => {
  const geo = new THREE.BufferGeometry();
  const pos = new THREE.Float32BufferAttribute(new Float32Array(1200), 3);
  const nrm = new THREE.Float32BufferAttribute(new Float32Array(1200), 3);
  const tiny = new THREE.Float32BufferAttribute(new Float32Array(72), 3);
  const idx = new THREE.Uint16BufferAttribute(new Uint16Array(2400), 1);
  geo.setAttribute('position', pos);
  geo.setAttribute('normal', nrm);
  geo.setAttribute('aTiny', tiny);
  geo.setIndex(idx);

  releaseGeometryOnUpload(geo, { keep: ['position'] });

  // Simulate WebGL upload callbacks.
  pos.onUploadCallback();
  nrm.onUploadCallback();
  tiny.onUploadCallback();
  idx.onUploadCallback();

  assert.equal(pos.array.byteLength, 1200 * 4, 'kept attribute retains CPU buffer');
  assert.equal(tiny.array.byteLength, 72 * 4, 'small (<4 KB) shared unit attribute stays intact');
  assert.equal(nrm.array.byteLength, 0, 'released normal attribute frees CPU buffer');
  assert.equal(nrm.count, 400, 'released attribute keeps original vertex count');
  assert.ok(nrm.array instanceof Float32Array, 'released attribute keeps typed array class');
  assert.equal(idx.array.byteLength, 0, 'released index frees CPU buffer');
  assert.equal(idx.count, 2400, 'released index keeps original index count');
  assert.equal(hasReleasedStaticBuffers(), true);
  geo.dispose();
});

test('selectRegionalPhotoZoom extends z17 coverage altitude on Ultra tier', () => {
  const selectRegionalPhotoZoom = loadSelectRegionalPhotoZoom();
  assert.equal(selectRegionalPhotoZoom(320, false, 17, false, 220), 16);
  assert.equal(selectRegionalPhotoZoom(320, false, 17, false, 420), 17);
  assert.equal(selectRegionalPhotoZoom(320, false, 16, false, 420), 16);
  assert.equal(selectRegionalPhotoZoom(320, true, 17, false, 420), 15);
});

test('KyotoHero.astro places the manual quality preset inside the existing sky panel without adding a top-level button', () => {
  const astro = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  const skyStart = astro.indexOf('<aside id="hero-sky-chip"');
  const skyEnd = astro.indexOf('</aside>', skyStart);
  assert.ok(skyStart > 0 && skyEnd > skyStart);
  const skyPanel = astro.slice(skyStart, skyEnd);
  assert.match(skyPanel, /data-quality-control/);
  assert.match(skyPanel, /data-quality-preset="auto"/);
  assert.match(skyPanel, /data-quality-preset="light"/);
  assert.match(skyPanel, /data-quality-preset="standard"/);
  assert.match(skyPanel, /data-quality-preset="high"/);
});
