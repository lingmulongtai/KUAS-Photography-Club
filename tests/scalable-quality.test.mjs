import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import {
  createAdaptiveQuality,
  effectBudgetForTier,
  NATIONWIDE_BUDGETS,
  nationwideBudgetForTier,
  parseQualityPreset,
  QUALITY_PRESETS,
  readSustainedTier0,
  regionalBudgetForTier,
  resolvePresetRange,
  SUSTAINED_TIER0_TTL_MS,
  writeSustainedTier0,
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
  assert.equal(tiers[0].maxRenderPixels, 950_000);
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

  // Tier 4 Ultra runs full-res clouds, 4096px shadows, MSAA 4x VRAM-safe ceiling, and 4K-class pixel cap.
  assert.equal(tiers[4].cloudScale, 1.0);
  assert.equal(tiers[4].cloudSteps, 56);
  assert.equal(tiers[4].shadowSize, 4096);
  assert.equal(tiers[4].msaaSamples, 4);
  assert.equal(tiers[4].bloomMaxWidth, 1600);
  assert.equal(tiers[4].bloomMips, 5);
  assert.equal(tiers[4].volAtmoScale, 0.48);
  assert.equal(tiers[4].volAtmoMaxPixels, 520_000);
  assert.equal(tiers[4].volAtmoMistSteps, 24);
  assert.equal(tiers[4].volAtmoAuroraSteps, 24);
  assert.equal(tiers[4].volAtmoBlurPasses, 2);
  assert.equal(tiers[4].maxRenderPixels, 6_220_800);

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

test('Track E: all 6 presets, legacy aliases, invalid fallbacks, and 7-day sustainedTier0 persistence', () => {
  assert.deepEqual(QUALITY_PRESETS, ['auto', 'lowest', 'low', 'medium', 'high', 'ultra']);
  assert.equal(SUSTAINED_TIER0_TTL_MS, 7 * 24 * 60 * 60 * 1000);

  // Legacy aliases and invalid inputs normalize deterministically.
  assert.equal(parseQualityPreset('light'), 'lowest');
  assert.equal(parseQualityPreset('  LIGHT  '), 'lowest');
  assert.equal(parseQualityPreset('standard'), 'medium');
  assert.equal(parseQualityPreset('Standard'), 'medium');
  for (const invalid of ['', '   ', 'extreme', 'potato', 0, 42, {}, [], null, undefined]) {
    assert.equal(parseQualityPreset(invalid), 'auto', `invalid preset ${JSON.stringify(invalid)} falls back to auto`);
  }

  // 7-day sustainedTier0 storage persistence, expiry, clock-skew guard, clear, and error safety.
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const t0 = 1_760_000_000_000;
  writeSustainedTier0(storage, true, t0);
  assert.equal(readSustainedTier0(storage, t0), true);
  assert.equal(readSustainedTier0(storage, t0 + SUSTAINED_TIER0_TTL_MS), true, 'valid right at 7-day boundary');
  assert.equal(readSustainedTier0(storage, t0 + SUSTAINED_TIER0_TTL_MS + 1), false, 'expired 1 ms past 7-day TTL');
  assert.equal(readSustainedTier0(storage, t0 - 1000), false, 'future timestamp rejected');
  writeSustainedTier0(storage, false, t0);
  assert.equal(readSustainedTier0(storage, t0 + 1000), false);
  assert.equal(readSustainedTier0(null, t0), false);
  assert.doesNotThrow(() => writeSustainedTier0(null, true, t0));
  const throwingStorage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
    removeItem: () => { throw new Error('blocked'); },
  };
  assert.equal(readSustainedTier0(throwingStorage, t0), false);
  assert.doesNotThrow(() => writeSustainedTier0(throwingStorage, true, t0));
});

test('Track E: EFFECT_BUDGETS, BUDGETS, and NATIONWIDE_BUDGETS scale strictly across tiers 0..4 and shed heavy background passes before foreground', () => {
  const eff = [0, 1, 2, 3, 4].map((t) => effectBudgetForTier(t));
  const reg = [0, 1, 2, 3, 4].map((t) => regionalBudgetForTier(t));
  const nw = [0, 1, 2, 3, 4].map((t) => nationwideBudgetForTier(t));
  assert.equal(NATIONWIDE_BUDGETS.length, 5);

  // Strict monotonic GPU/memory/distance separation across every tier 0 -> 4.
  for (let t = 1; t <= 4; t++) {
    assert.ok(eff[t].waterReflectionScale > eff[t - 1].waterReflectionScale, `T${t} waterReflectionScale > T${t - 1}`);
    assert.ok(eff[t].waterReflectionMaxWidth > eff[t - 1].waterReflectionMaxWidth, `T${t} waterReflectionMaxWidth > T${t - 1}`);
    assert.ok(eff[t].cloudSteps > eff[t - 1].cloudSteps, `T${t} cloudSteps > T${t - 1}`);
    assert.ok(eff[t].cloudScale > eff[t - 1].cloudScale, `T${t} cloudScale > T${t - 1}`);
    assert.ok(eff[t].cloudMaxPixels > eff[t - 1].cloudMaxPixels, `T${t} cloudMaxPixels > T${t - 1}`);
    assert.ok(eff[t].shadowSize > eff[t - 1].shadowSize, `T${t} shadowSize > T${t - 1}`);
    assert.ok(eff[t].bloomMaxWidth > eff[t - 1].bloomMaxWidth, `T${t} bloomMaxWidth > T${t - 1}`);
    assert.ok(eff[t].forestCacheBytes > eff[t - 1].forestCacheBytes, `T${t} forestCacheBytes > T${t - 1}`);
    assert.ok(eff[t].maxRenderPixels > eff[t - 1].maxRenderPixels, `T${t} maxRenderPixels > T${t - 1}`);

    assert.ok(reg[t].detailRadius > reg[t - 1].detailRadius, `T${t} detailRadius > T${t - 1}`);
    assert.ok(reg[t].skylineRadius > reg[t - 1].skylineRadius, `T${t} skylineRadius > T${t - 1}`);
    assert.ok(reg[t].neighborhoodRadius > reg[t - 1].neighborhoodRadius, `T${t} neighborhoodRadius > T${t - 1}`);
    assert.ok(reg[t].neighborhoodFalloff < reg[t - 1].neighborhoodFalloff, `T${t} neighborhoodFalloff < T${t - 1}`);
    assert.ok(reg[t].groundFar > reg[t - 1].groundFar, `T${t} groundFar > T${t - 1}`);
    assert.ok(reg[t].groundLoad > reg[t].groundFar, `T${t} groundLoad > groundFar`);
    assert.ok(reg[t].groundUnload > reg[t].groundLoad, `T${t} groundUnload > groundLoad`);

    assert.ok(nw[t].maxTerrainTiles > nw[t - 1].maxTerrainTiles, `T${t} maxTerrainTiles > T${t - 1}`);
    assert.ok(nw[t].maxCityTiles > nw[t - 1].maxCityTiles, `T${t} maxCityTiles > T${t - 1}`);
    assert.ok(nw[t].groundFarLow > nw[t - 1].groundFarLow, `T${t} groundFarLow > T${t - 1}`);
    assert.ok(nw[t].groundFarCruise > nw[t - 1].groundFarCruise, `T${t} groundFarCruise > T${t - 1}`);
    assert.ok(nw[t].workerCacheLimit > nw[t - 1].workerCacheLimit, `T${t} workerCacheLimit > T${t - 1}`);
  }

  // Shed-order check: stepping down sheds planar reflections & volumetric cloud work more aggressively
  // than distant detail/ground horizon/bloom, while protecting near-field foreground detail.
  const reflArea4 = eff[4].waterReflectionMaxWidth ** 2;
  const cloudWork4 = eff[4].cloudMaxPixels * eff[4].cloudSteps;
  for (const t of [3, 2, 1]) {
    const reflFrac = (eff[t].waterReflectionMaxWidth ** 2) / reflArea4;
    const cloudFrac = (eff[t].cloudMaxPixels * eff[t].cloudSteps) / cloudWork4;
    const detailFrac = reg[t].detailRadius / reg[4].detailRadius;
    const skylineFrac = reg[t].skylineRadius / reg[4].skylineRadius;
    const bloomFrac = eff[t].bloomMaxWidth / eff[4].bloomMaxWidth;
    assert.ok(reflFrac < detailFrac, `T${t} sheds planar reflection area (${reflFrac.toFixed(2)}) before detailRadius (${detailFrac.toFixed(2)})`);
    assert.ok(reflFrac < skylineFrac, `T${t} sheds planar reflection area (${reflFrac.toFixed(2)}) before skylineRadius (${skylineFrac.toFixed(2)})`);
    assert.ok(cloudFrac < detailFrac, `T${t} sheds cloud work (${cloudFrac.toFixed(2)}) before detailRadius (${detailFrac.toFixed(2)})`);
    assert.ok(cloudFrac < bloomFrac, `T${t} sheds cloud work (${cloudFrac.toFixed(2)}) before bloom width (${bloomFrac.toFixed(2)})`);
    assert.equal(reg[t].photoMaxZoom, 17, `T${t} keeps close-up z17 aerial photos sharp`);
    assert.ok(nw[t].closeGridSegments >= 32, `T${t} keeps close-range terrain mesh crisp`);
  }

  // Tier 0 sheds heavy background/post effects cleanly while keeping foreground visibility & shadows/bloom intact.
  assert.equal(eff[0].waterReflection, false);
  assert.equal(eff[0].sunRays, false);
  assert.equal(eff[0].starburst, false);
  assert.equal(eff[0].msaaSamples, 0);
  assert.ok(reg[0].photoRadius >= 1, 'T0 preserves immediate 3x3 foreground aerial photos');
  assert.ok(reg[0].detailRadius >= 2.6, 'T0 preserves immediate foreground 3D buildings');
  assert.ok(nw[0].closeGridSegments >= 32, 'T0 preserves near-field terrain mesh resolution');
  assert.ok(eff[0].shadowSize >= 1024, 'T0 keeps shadows active');
  assert.ok(eff[0].bloomMaxWidth >= 512 && eff[0].bloomMips >= 3, 'T0 keeps bloom active');

  // Runtime shed order: tier steps down to 0 BEFORE DPR drops, and DPR restores BEFORE tier promotes.
  const aq = createAdaptiveQuality(
    { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' },
    2.0,
    'high',
  );
  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  let firstDprDropTier = null;
  for (let i = 0; i < 500; i++) {
    now += 0.045;
    const st = aq.step(0.045, now);
    if (st.dprChanged && firstDprDropTier === null) {
      firstDprDropTier = st.tier;
    }
  }
  assert.equal(firstDprDropTier, 0, 'DPR never drops until tier has already reached 0');
  let firstTierPromoteDpr = null;
  for (let i = 0; i < 4500; i++) {
    now += 0.014;
    const st = aq.step(0.014, now);
    if (st.tierChanged && firstTierPromoteDpr === null) {
      firstTierPromoteDpr = st.pixelRatio;
    }
  }
  assert.equal(firstTierPromoteDpr, 2.0, 'DPR restores fully to maxDpr before draw-distance tier promotes');
});

test('Track E: zero-oscillation stress test under 120 s steady borderline loads, noisy thermal waves, and coupled bounce suppression', () => {
  const highDesktop = { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' };
  const midDesktop = { cores: 8, memoryGb: 8, coarse: false, width: 1440, quality: 1, renderer: 'Intel Iris Xe' };

  function run120s(spec, preset, maxDpr, dtMsFn, prePromoteUltra = false) {
    const aq = createAdaptiveQuality(spec, maxDpr, preset);
    let now = 0;
    const warmupFrames = prePromoteUltra ? 600 : 240;
    for (let i = 0; i < warmupFrames; i++) {
      now += 1 / 60;
      aq.step(1 / 60, now, false, prePromoteUltra ? 10.0 : null);
    }
    const start = now;
    let tierChanges = 0;
    let dprChanges = 0;
    let oscCycles = 0;
    let lastDir = 0;
    let stepIdx = 0;
    while (now - start < 120) {
      const dtMs = dtMsFn(now - start, stepIdx++, aq.tier, aq.pixelRatio);
      const dt = dtMs / 1000;
      now += dt;
      const prevTier = aq.tier;
      const st = aq.step(dt, now);
      if (st.tierChanged) {
        tierChanges++;
        const dir = st.tier > prevTier ? 1 : -1;
        if (lastDir !== 0 && dir !== lastDir) oscCycles++;
        lastDir = dir;
      }
      if (st.dprChanged) dprChanges++;
    }
    return { tier: aq.tier, pixelRatio: aq.pixelRatio, tierChanges, dprChanges, oscCycles };
  }

  // Deterministic PRNG for noisy thermal 28±4 ms jitter.
  let seed = 20261223;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const borderlineCases = [
    ['steady 25 ms (high auto)', highDesktop, 'auto', 2.0, () => 25.0, false],
    ['steady 28 ms (high auto)', highDesktop, 'auto', 2.0, () => 28.0, false],
    ['steady 29.5 ms (high auto)', highDesktop, 'auto', 2.0, () => 29.5, false],
    ['steady 29.5 ms (mid auto)', midDesktop, 'auto', 1.5, () => 29.5, false],
    ['steady 31 ms (high auto)', highDesktop, 'auto', 2.0, () => 31.0, false],
    ['steady 31 ms (mid auto)', midDesktop, 'auto', 1.5, () => 31.0, false],
    ['steady 31 ms (from Auto Ultra T4)', highDesktop, 'auto', 2.0, () => 31.0, true],
    ['noisy thermal 28±4 ms (slow 0.08 Hz wave)', highDesktop, 'auto', 2.0, (t) => 28 + 4 * Math.sin(t * 2 * Math.PI * 0.08), false],
    ['noisy thermal 28±4 ms (0.25 Hz wave)', highDesktop, 'auto', 2.0, (t) => 28 + 4 * Math.sin(t * 2 * Math.PI * 0.25), false],
    ['noisy thermal 28±4 ms (PRNG jitter)', highDesktop, 'auto', 2.0, () => 28 + (nextRand() * 2 - 1) * 4, false],
    ['noisy thermal 29±3 ms (slow 0.08 Hz wave)', highDesktop, 'high', 2.0, (t) => 29 + 3 * Math.sin(t * 2 * Math.PI * 0.08), false],
    ['noisy thermal 20±3 ms (mid auto)', midDesktop, 'auto', 1.5, (t) => 20 + 3 * Math.sin(t * 2 * Math.PI * 0.08), false],
  ];

  for (const [label, spec, preset, maxDpr, fn, preUltra] of borderlineCases) {
    const res = run120s(spec, preset, maxDpr, fn, preUltra);
    assert.ok(
      res.tierChanges <= 2,
      `${label}: expected total tier changes <= 2 over 120 s, got ${res.tierChanges}`,
    );
    assert.equal(
      res.oscCycles,
      0,
      `${label}: expected ZERO back-and-forth tier oscillations over 120 s, got ${res.oscCycles}`,
    );
    assert.equal(res.dprChanges, 0, `${label}: expected ZERO DPR churn, got ${res.dprChanges}`);
  }

  // Steady 35 ms (< 30 fps) steps down monotonically with ZERO back-and-forth oscillation.
  const steady35 = run120s(highDesktop, 'auto', 2.0, () => 35.0, false);
  assert.equal(steady35.oscCycles, 0, 'steady 35 ms steps down monotonically with zero oscillation');
  assert.equal(steady35.tier, 0);

  // Coupled borderline load where stepping down relieves into the deadband (T3=33 ms -> T2=22 ms):
  // exactly 1 downgrade and ZERO oscillations over 120 s.
  const coupledDeadband = run120s(highDesktop, 'auto', 2.0, (_t, _i, tier) => (tier >= 3 ? 33.0 : 22.0), false);
  assert.equal(coupledDeadband.tier, 2);
  assert.equal(coupledDeadband.tierChanges, 1);
  assert.equal(coupledDeadband.oscCycles, 0);

  // Extreme coupled load (T3=33 ms, T2=17 ms): bounce backoff suppresses rapid looping
  // (previously oscillated 13+ times in 120 s; now settles on T2 after escalated backoff).
  const coupledExtreme = run120s(highDesktop, 'auto', 2.0, (_t, _i, tier) => (tier >= 3 ? 33.0 : 17.0), false);
  assert.equal(coupledExtreme.tier, 2, 'coupled overload settles at sustainable tier 2');
  assert.ok(coupledExtreme.tierChanges <= 5, `bounce backoff caps 120 s retries (got ${coupledExtreme.tierChanges} changes)`);
});

test('Track E: thermal throttling (20 s @ 45 ms) -> cool-down (60 s @ 14 ms) recovers step-by-step and clears degradedFromPreset', () => {
  const highDesktop = { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' };
  const midDesktop = { cores: 8, memoryGb: 8, coarse: false, width: 1440, quality: 1, renderer: 'Intel Iris Xe' };

  const scenarios = [
    { label: 'high fixed (20s throttle)', spec: highDesktop, preset: 'high', maxDpr: 2.0, targetTier: 3, throttleSec: 20 },
    { label: 'ultra fixed (20s throttle)', spec: highDesktop, preset: 'ultra', maxDpr: 2.0, targetTier: 4, throttleSec: 20 },
    { label: 'ultra fixed (25s throttle w/ DPR drop)', spec: highDesktop, preset: 'ultra', maxDpr: 2.0, targetTier: 4, throttleSec: 25 },
    { label: 'medium fixed (20s throttle)', spec: midDesktop, preset: 'medium', maxDpr: 1.5, targetTier: 2, throttleSec: 20 },
    { label: 'low fixed (20s throttle)', spec: midDesktop, preset: 'low', maxDpr: 1.25, targetTier: 1, throttleSec: 20 },
  ];

  for (const sc of scenarios) {
    const aq = createAdaptiveQuality(sc.spec, sc.maxDpr, sc.preset);
    assert.equal(aq.tier, sc.targetTier);
    assert.equal(aq.degradedFromPreset, false);

    let now = 0;
    // Pass initial 3.5 s startup settle at 60 fps.
    for (let i = 0; i < 240; i++) {
      now += 1 / 60;
      aq.step(1 / 60, now);
    }

    // Phase 1: heavy 45 ms thermal throttling.
    const throttleStart = now;
    let sawDegraded = false;
    while (now - throttleStart < sc.throttleSec) {
      const prevTier = aq.tier;
      now += 0.045;
      const st = aq.step(0.045, now);
      if (st.tierChanged) {
        assert.equal(st.tier, prevTier - 1, `${sc.label}: steps down one tier at a time`);
      }
      if (st.degradedFromPreset) sawDegraded = true;
    }
    assert.ok(aq.tier < sc.targetTier, `${sc.label}: throttles below target tier (tier=${aq.tier})`);
    assert.equal(sawDegraded, true, `${sc.label}: flags degradedFromPreset while throttled`);
    assert.equal(aq.degradedFromPreset, true, `${sc.label}: degradedFromPreset stays true at end of throttle`);

    // Phase 2: 60 s of cool 14 ms headroom -> gradual one-rung-at-a-time recovery.
    const coolStart = now;
    const recoveryTiers = [];
    while (now - coolStart < 60) {
      const prevTier = aq.tier;
      now += 0.014;
      const st = aq.step(0.014, now);
      if (st.tierChanged) {
        assert.equal(st.tier, prevTier + 1, `${sc.label}: recovers one tier rung at a time`);
        recoveryTiers.push(st.tier);
      }
    }
    assert.ok(recoveryTiers.length >= 1, `${sc.label}: stepped back up during 60 s cool-down`);
    assert.equal(aq.tier, sc.targetTier, `${sc.label}: fully recovered to target tier ${sc.targetTier}`);
    assert.equal(aq.pixelRatio, sc.maxDpr, `${sc.label}: fully recovered pixelRatio to ${sc.maxDpr}`);
    assert.equal(aq.degradedFromPreset, false, `${sc.label}: degradedFromPreset cleared cleanly on full recovery`);
  }
});

test('Track E: single 250 ms and 1500 ms shader/GC spikes during steady 16.6 ms flight never drop tier or DPR', () => {
  const highDesktop = { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' };
  const flagshipPhone = { cores: 8, memoryGb: 8, coarse: true, width: 390, quality: 0.85, renderer: 'Adreno (TM) 830' };

  const spikeCases = [
    { label: 'high auto T3 + 250 ms spike', spec: highDesktop, preset: 'auto', maxDpr: 2.0, spikeMs: 250, preUltra: false, gpuSpike: null },
    { label: 'high auto T4 Ultra + 250 ms CPU+GPU spike', spec: highDesktop, preset: 'auto', maxDpr: 2.0, spikeMs: 250, preUltra: true, gpuSpike: 250 },
    { label: 'high auto T4 Ultra + 1500 ms stall', spec: highDesktop, preset: 'auto', maxDpr: 2.0, spikeMs: 1500, preUltra: true, gpuSpike: 1500 },
    { label: 'explicit ultra T4 + 250 ms spike', spec: highDesktop, preset: 'ultra', maxDpr: 2.0, spikeMs: 250, preUltra: false, gpuSpike: 250 },
    { label: 'flagship phone auto T1 + 250 ms spike', spec: flagshipPhone, preset: 'auto', maxDpr: 2.0, spikeMs: 250, preUltra: false, gpuSpike: null },
    { label: 'flagship phone fixed low T1 + 250 ms spike', spec: flagshipPhone, preset: 'low', maxDpr: 2.0, spikeMs: 250, preUltra: false, gpuSpike: null },
  ];

  for (const sc of spikeCases) {
    const aq = createAdaptiveQuality(sc.spec, sc.maxDpr, sc.preset);
    let now = 0;
    const warmup = sc.preUltra ? 600 : 300;
    for (let i = 0; i < warmup; i++) {
      now += 1 / 60;
      aq.step(1 / 60, now, false, sc.preUltra ? 10.0 : null);
    }
    const tierBefore = aq.tier;
    const dprBefore = aq.pixelRatio;
    if (sc.preUltra) assert.equal(tierBefore, 4, `${sc.label}: promoted to Ultra before spike`);

    // Inject a single isolated shader/GC spike frame.
    const spikeDt = sc.spikeMs / 1000;
    now += spikeDt;
    const spikeState = aq.step(spikeDt, now, false, sc.gpuSpike);
    assert.equal(spikeState.tierChanged, false, `${sc.label}: spike frame itself does not drop tier`);
    assert.equal(spikeState.dprChanged, false, `${sc.label}: spike frame itself does not drop DPR`);

    // Continue steady 16.6 ms flight for 10 s after the spike -> still zero drops.
    for (let i = 0; i < 600; i++) {
      now += 1 / 60;
      const st = aq.step(1 / 60, now, false, sc.preUltra ? 10.0 : null);
      assert.ok(st.tier >= tierBefore, `${sc.label}: tier never drops below ${tierBefore} after spike (got ${st.tier})`);
      assert.ok(st.pixelRatio >= dprBefore, `${sc.label}: DPR never drops below ${dprBefore} after spike (got ${st.pixelRatio})`);
    }
  }

  // Sustained multi-frame 150 ms slideshow (NOT a single spike) still downgrades safely.
  const sustainedCollapse = createAdaptiveQuality(highDesktop, 2.0, 'auto');
  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    sustainedCollapse.step(1 / 60, now);
  }
  for (let i = 0; i < 60; i++) {
    now += 0.15;
    sustainedCollapse.step(0.15, now);
  }
  assert.ok(sustainedCollapse.tier < 3, 'genuine sustained 150 ms slideshow still triggers downgrade');
});
