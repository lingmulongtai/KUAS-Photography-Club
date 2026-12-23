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
  QUALITY_PRESETS,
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

test('effectBudgetForTier scales smoothly and strictly across Tier 0 (Lowest) through Tier 4 (Ultra)', () => {
  const tiers = [0, 1, 2, 3, 4].map((t) => effectBudgetForTier(t));

  // Tier 0 disables expensive post/reflection passes and trims traffic & cache budgets.
  assert.equal(tiers[0].starburst, false);
  assert.equal(tiers[0].sunRays, false);
  assert.equal(tiers[0].sunRaysScale, 0);
  assert.equal(tiers[0].waterReflection, false);
  assert.equal(tiers[0].waterReflectionScale, 0);
  assert.equal(tiers[0].waterReflectionMaxWidth, 0);
  assert.equal(tiers[0].msaaSamples, 0);
  assert.equal(tiers[0].shadowSize, 1024);
  assert.equal(tiers[0].bloomMaxWidth, 512);
  assert.equal(tiers[0].bloomMips, 3);
  assert.equal(tiers[0].volAtmoScale, 0.30);
  assert.equal(tiers[0].volAtmoMaxPixels, 135_000);
  assert.equal(tiers[0].volAtmoMistSteps, 10);
  assert.equal(tiers[0].volAtmoAuroraSteps, 14);
  assert.equal(tiers[0].volAtmoBlurPasses, 1);
  assert.equal(tiers[0].carsFraction, 0.25);
  assert.equal(tiers[0].carsHz, 15);
  assert.equal(tiers[0].maxRenderPixels, 2_400_000);
  assert.equal(regionalBudgetForTier(0).photoRadius, 1);

  // Strict monotonic scaling across every tier 0 -> 4 (no T2 === T3 plateau).
  for (let i = 1; i < tiers.length; i++) {
    assert.equal(tiers[i].starburst, true, `tier ${i} enables starburst`);
    assert.equal(tiers[i].sunRays, true, `tier ${i} enables sunRays`);
    assert.equal(tiers[i].waterReflection, true, `tier ${i} enables waterReflection`);
    assert.ok(tiers[i].sunRaysScale > tiers[i - 1].sunRaysScale, `tier ${i} sunRaysScale strictly increases`);
    assert.ok(tiers[i].cloudSteps > tiers[i - 1].cloudSteps, `tier ${i} cloudSteps strictly increases`);
    assert.ok(tiers[i].cloudScale > tiers[i - 1].cloudScale, `tier ${i} cloudScale strictly increases`);
    assert.ok(tiers[i].cloudMaxPixels > tiers[i - 1].cloudMaxPixels, `tier ${i} cloudMaxPixels strictly increases`);
    assert.ok(
      tiers[i].cloudHistoryMaxPixels > tiers[i - 1].cloudHistoryMaxPixels,
      `tier ${i} cloudHistoryMaxPixels strictly increases`,
    );
    assert.ok(
      tiers[i].waterReflectionScale > tiers[i - 1].waterReflectionScale,
      `tier ${i} waterReflectionScale strictly increases`,
    );
    assert.ok(
      tiers[i].waterReflectionMaxWidth > tiers[i - 1].waterReflectionMaxWidth,
      `tier ${i} waterReflectionMaxWidth strictly increases`,
    );
    assert.ok(tiers[i].shadowSize > tiers[i - 1].shadowSize, `tier ${i} shadowSize strictly increases`);
    assert.ok(tiers[i].msaaSamples >= tiers[i - 1].msaaSamples, `tier ${i} msaaSamples non-decreasing`);
    assert.ok(tiers[i].bloomMaxWidth > tiers[i - 1].bloomMaxWidth, `tier ${i} bloomMaxWidth strictly increases`);
    assert.ok(tiers[i].bloomMips >= tiers[i - 1].bloomMips, `tier ${i} bloomMips non-decreasing`);
    assert.ok(tiers[i].volAtmoScale > tiers[i - 1].volAtmoScale, `tier ${i} volAtmoScale strictly increases`);
    assert.ok(tiers[i].volAtmoMaxPixels > tiers[i - 1].volAtmoMaxPixels, `tier ${i} volAtmoMaxPixels strictly increases`);
    assert.ok(tiers[i].volAtmoMistSteps > tiers[i - 1].volAtmoMistSteps, `tier ${i} volAtmoMistSteps strictly increases`);
    assert.ok(tiers[i].volAtmoAuroraSteps > tiers[i - 1].volAtmoAuroraSteps, `tier ${i} volAtmoAuroraSteps strictly increases`);
    assert.ok(tiers[i].volAtmoBlurPasses >= tiers[i - 1].volAtmoBlurPasses, `tier ${i} volAtmoBlurPasses non-decreasing`);
    assert.ok(tiers[i].carsHz >= tiers[i - 1].carsHz, `tier ${i} carsHz non-decreasing`);
    assert.ok(tiers[i].carsFraction >= tiers[i - 1].carsFraction, `tier ${i} carsFraction non-decreasing`);
    assert.ok(tiers[i].forestCacheBytes > tiers[i - 1].forestCacheBytes, `tier ${i} forestCacheBytes strictly increases`);
    assert.ok(tiers[i].terrainCacheLimit >= tiers[i - 1].terrainCacheLimit, `tier ${i} terrainCacheLimit non-decreasing`);
    assert.ok(tiers[i].maxRenderPixels > tiers[i - 1].maxRenderPixels, `tier ${i} maxRenderPixels strictly increases`);
  }

  // Tier 3 (High) is strictly richer than Tier 2 (Medium) across all major render budgets.
  assert.ok(tiers[3].carsFraction > tiers[2].carsFraction);
  assert.ok(tiers[3].terrainCacheLimit > tiers[2].terrainCacheLimit);

  // Tier 4 Ultra runs full-res clouds, larger shadows, MSAA 8x ceiling, and expanded pixel cap.
  assert.equal(tiers[4].cloudScale, 1.0);
  assert.equal(tiers[4].cloudSteps, 56);
  assert.equal(tiers[4].shadowSize, 6144);
  assert.equal(tiers[4].msaaSamples, 8);
  assert.equal(tiers[4].bloomMaxWidth, 1600);
  assert.equal(tiers[4].bloomMips, 5);
  assert.equal(tiers[4].volAtmoScale, 0.48);
  assert.equal(tiers[4].volAtmoMaxPixels, 520_000);
  assert.equal(tiers[4].volAtmoMistSteps, 24);
  assert.equal(tiers[4].volAtmoAuroraSteps, 24);
  assert.equal(tiers[4].volAtmoBlurPasses, 2);
  assert.equal(tiers[4].maxRenderPixels, 9_600_000);

  assert.deepEqual(tiers.map((t) => t.bloomMips), [3, 3, 3, 4, 5]);
  assert.deepEqual(tiers.map((t) => t.volAtmoScale), [0.30, 0.35, 0.40, 0.42, 0.48]);
  assert.deepEqual(tiers.map((t) => t.volAtmoMaxPixels), [135_000, 200_000, 280_000, 360_000, 520_000]);
  assert.deepEqual(tiers.map((t) => t.volAtmoMistSteps), [10, 12, 16, 20, 24]);
  assert.deepEqual(tiers.map((t) => t.volAtmoAuroraSteps), [14, 16, 18, 22, 24]);
  assert.deepEqual(tiers.map((t) => t.volAtmoBlurPasses), [1, 2, 2, 2, 2]);

  // Cloud v2 shader iteration budget accommodates Tier 4 uMarchSteps = 56 on grazing rays.
  const v2Src = readFileSync(new URL('../src/scripts/hero/clouds-v2-shader.ts', import.meta.url), 'utf8');
  assert.match(v2Src, /const int MAX_ITERS = 280;/);
  assert.match(v2Src, /const int MAX_ITERS = 200;/);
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

test('manual quality presets map cleanly across all 6 levels, keep legacy aliases, and protect against FPS collapse', () => {
  assert.deepEqual(QUALITY_PRESETS, ['auto', 'lowest', 'low', 'medium', 'high', 'ultra']);
  assert.equal(parseQualityPreset(undefined), 'auto');
  assert.equal(parseQualityPreset(null), 'auto');
  assert.equal(parseQualityPreset('bogus'), 'auto');
  assert.equal(parseQualityPreset('  AUTO '), 'auto');
  assert.equal(parseQualityPreset('lowest'), 'lowest');
  assert.equal(parseQualityPreset('  LOW '), 'low');
  assert.equal(parseQualityPreset('Medium'), 'medium');
  assert.equal(parseQualityPreset('HIGH'), 'high');
  assert.equal(parseQualityPreset('ultra'), 'ultra');
  // Legacy backward-compatibility aliases.
  assert.equal(parseQualityPreset('light'), 'lowest');
  assert.equal(parseQualityPreset(' Light '), 'lowest');
  assert.equal(parseQualityPreset('standard'), 'medium');
  assert.equal(parseQualityPreset('STANDARD'), 'medium');

  const desktopBase = { initial: 2, max: 3 };
  assert.deepEqual(resolvePresetRange(desktopBase, 'auto', 'AMD Radeon 890M'), {
    initial: 2,
    max: 3,
    dprCap: null,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'lowest', 'AMD Radeon 890M'), {
    initial: 0,
    max: 0,
    dprCap: 1.0,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'low', 'AMD Radeon 890M'), {
    initial: 1,
    max: 1,
    dprCap: 1.25,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'medium', 'AMD Radeon 890M'), {
    initial: 2,
    max: 2,
    dprCap: 1.5,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'high', 'AMD Radeon 890M'), {
    initial: 3,
    max: 3,
    dprCap: 2.0,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange(desktopBase, 'ultra', 'AMD Radeon 890M'), {
    initial: 4,
    max: 4,
    dprCap: null,
    preferUltra: true,
  });

  // Software renderers keep safe tier/DPR fallbacks across every manual preset.
  assert.deepEqual(resolvePresetRange({ initial: 0, max: 1 }, 'lowest', 'SwiftShader'), {
    initial: 0,
    max: 0,
    dprCap: 1.0,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange({ initial: 0, max: 1 }, 'low', 'SwiftShader'), {
    initial: 0,
    max: 1,
    dprCap: 1.0,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange({ initial: 0, max: 1 }, 'medium', 'SwiftShader'), {
    initial: 0,
    max: 1,
    dprCap: 1.25,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange({ initial: 0, max: 1 }, 'high', 'SwiftShader'), {
    initial: 0,
    max: 1,
    dprCap: 1.25,
    preferUltra: false,
  });
  assert.deepEqual(resolvePresetRange({ initial: 0, max: 1 }, 'ultra', 'SwiftShader'), {
    initial: 0,
    max: 1,
    dprCap: 1.25,
    preferUltra: false,
  });

  // Lowest preset locks tier 0 and DPR <= 1.0 even at 120 fps.
  const lowestAq = createAdaptiveQuality(
    { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'RTX 5060' },
    2.25,
    'lowest',
  );
  assert.equal(lowestAq.tier, 0);
  assert.equal(lowestAq.pixelRatio, 1.0);
  let now = 0;
  for (let i = 0; i < 900; i++) {
    now += 1 / 120;
    lowestAq.step(1 / 120, now, false, 4.0);
  }
  assert.equal(lowestAq.tier, 0, 'lowest preset stays locked to tier 0');
  assert.ok(lowestAq.pixelRatio <= 1.0);

  // High preset starts at tier 3 with DPR <= 2.0 and never promotes to Ultra.
  const highAq = createAdaptiveQuality(
    { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'RTX 5060' },
    2.25,
    'high',
  );
  assert.equal(highAq.tier, 3);
  assert.equal(highAq.pixelRatio, 2.0);
  now = 0;
  for (let i = 0; i < 600; i++) {
    now += 1 / 60;
    highAq.step(1 / 60, now, false, 4.0);
  }
  assert.equal(highAq.tier, 3, 'high preset stays capped at tier 3');

  // Explicit Ultra starts at tier 4, honors its relaxed 28/34 ms / 2.4 s gate, yet drops cleanly on FPS collapse.
  const ultraAq = createAdaptiveQuality(
    { cores: 8, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'AMD Radeon 890M' },
    2.25,
    'ultra',
  );
  assert.equal(ultraAq.tier, 4);
  assert.equal(ultraAq.pixelRatio, 2.25);
  now = 0;
  // Pass initial 3.5 s settle window.
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    ultraAq.step(1 / 60, now, false, 12.0);
  }
  assert.equal(ultraAq.tier, 4);

  // Moderate load (GPU 24 ms <= 28 ms, ~31 fps = 32 ms <= 34 ms) would demote Auto, but explicit Ultra holds tier 4.
  for (let i = 0; i < 200; i++) {
    now += 0.032;
    ultraAq.step(0.032, now, false, 24.0);
  }
  assert.equal(ultraAq.tier, 4, 'explicit ultra tolerates moderate load under relaxed 28/34 ms gate');

  // Heavy GPU overload (> 28 ms) for 1.8 s (< 2.4 s) still holds tier 4, then demotes once >= 2.4 s elapses.
  for (let i = 0; i < 90; i++) {
    now += 0.02;
    ultraAq.step(0.02, now, false, 30.0);
  }
  assert.equal(ultraAq.tier, 4, 'explicit ultra requires 2.4 s sustained overload before stepping down');
  let demotedTo3 = false;
  for (let i = 0; i < 60; i++) {
    now += 0.02;
    const st = ultraAq.step(0.02, now, false, 30.0);
    if (st.tierChanged && st.tier === 3) {
      demotedTo3 = true;
      break;
    }
  }
  assert.ok(demotedTo3, 'explicit ultra steps down to tier 3 after >= 2.4 s sustained overload');

  // Simulate FPS collapse (15 fps = 66 ms/frame, GPU 35 ms): must drop all the way down automatically.
  for (let i = 0; i < 500; i++) {
    now += 0.066;
    ultraAq.step(0.066, now, false, 35.0);
  }
  assert.equal(ultraAq.tier, 0, 'ultra preset falls back to tier 0 when FPS collapses');
  assert.ok(ultraAq.pixelRatio < 2.25, 'ultra preset also lowers DPR when FPS collapses');
  assert.equal(ultraAq.sustainedTier0, true);

  // Runtime setPreset immediately jumps tier & resets pixelRatio across all 5 manual presets, and clears sustainedTier0.
  const toLow = ultraAq.setPreset('low');
  assert.equal(toLow.preset, 'low');
  assert.equal(toLow.tier, 1);
  assert.equal(toLow.tierChanged, true);
  assert.equal(toLow.pixelRatio, 1.25);
  assert.equal(toLow.sustainedTier0, false);
  assert.equal(toLow.sustainedTier0Changed, true);

  const toMed = ultraAq.setPreset('medium');
  assert.equal(toMed.tier, 2);
  assert.equal(toMed.pixelRatio, 1.5);

  const toHigh = ultraAq.setPreset('high');
  assert.equal(toHigh.tier, 3);
  assert.equal(toHigh.pixelRatio, 2.0);

  const toUltra = ultraAq.setPreset('ultra');
  assert.equal(toUltra.tier, 4);
  assert.equal(toUltra.pixelRatio, 2.25);

  const toLowest = ultraAq.setPreset('lowest');
  assert.equal(toLowest.tier, 0);
  assert.equal(toLowest.pixelRatio, 1.0);

  // Switching from Lowest back to Auto restores tier cleanly to auto's base initial tier and DPR.
  const toAuto = ultraAq.setPreset('auto');
  assert.equal(toAuto.preset, 'auto');
  assert.equal(toAuto.tier, 2);
  assert.equal(toAuto.pixelRatio, 2.25);

  // Switching from Ultra (tier 4) to Auto on a mid-GPU (max 3) clamps cleanly to tier 3.
  ultraAq.setPreset('ultra');
  assert.equal(ultraAq.tier, 4);
  const clampedAuto = ultraAq.setPreset('auto');
  assert.equal(clampedAuto.tier, 3);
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
  const selectMatch = skyPanel.match(/<select\b([^>]*\bdata-quality-select\b[^>]*)>([\s\S]*?)<\/select>/);
  assert.ok(selectMatch, 'sky panel includes <select ... data-quality-select>');
  const [, selectAttrs, selectBody] = selectMatch;
  assert.match(selectAttrs, /\bid="hero-quality"/);
  assert.match(selectAttrs, /\bclass="[^"]*\bquality-select\b[^"]*"/);
  for (const preset of QUALITY_PRESETS) {
    const optMatch = selectBody.match(new RegExp(`<option\\b([^>]*\\bvalue="${preset}"[^>]*)>`));
    assert.ok(optMatch, `quality select includes <option value="${preset}">`);
    assert.match(optMatch[1], /\bdata-desc=/, `option "${preset}" includes data-desc`);
  }
});
