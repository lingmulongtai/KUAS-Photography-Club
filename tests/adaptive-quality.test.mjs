import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdaptiveQuality,
  detectHeroQuality,
  detectQualityRange,
  effectiveCarsHz,
  isWeakMobileGpu,
  readSustainedTier0,
  regionalBudgetForTier,
  SUSTAINED_TIER0_TTL_MS,
  writeSustainedTier0,
} from '../src/scripts/hero/adaptive-quality.ts';

test('detectQualityRange classifies software, mobile, desktop and high-spec GPUs sensibly', () => {
  assert.deepEqual(
    detectQualityRange({ cores: 8, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))' }),
    { initial: 0, max: 1 },
  );
  assert.deepEqual(
    detectQualityRange({ cores: 4, memoryGb: 4, coarse: true, width: 390, quality: 0.55 }),
    { initial: 0, max: 1 },
  );
  assert.deepEqual(
    detectQualityRange({ cores: 8, memoryGb: 8, coarse: false, width: 1440, quality: 1, renderer: 'Intel Iris Xe' }),
    { initial: 2, max: 3 },
  );
  assert.deepEqual(
    detectQualityRange({ cores: 12, memoryGb: 16, coarse: false, width: 1920, quality: 1, renderer: 'ANGLE (NVIDIA GeForce RTX 4070 Direct3D11)' }),
    { initial: 3, max: 4 },
  );
  // Lower-end phones (RAM <= 4 GB, cores <= 6, or weak GPU) start at tier 0 (max 1).
  assert.deepEqual(
    detectQualityRange({ cores: 4, memoryGb: undefined, coarse: true, width: 390, quality: 0.68 }),
    { initial: 0, max: 1 },
  );
  assert.deepEqual(
    detectQualityRange({ cores: 8, memoryGb: 4, coarse: true, width: 390, quality: 0.68 }),
    { initial: 0, max: 1 },
  );
  assert.deepEqual(
    detectQualityRange({ cores: 8, memoryGb: 8, coarse: true, width: 390, quality: 0.68, renderer: 'Adreno (TM) 610' }),
    { initial: 0, max: 1 },
  );
  // High-end phones (8 GB, 8 cores, flagship GPU) boot safely on tier 0 (max 1, mobile atlas 0.72).
  const flagshipPhone = detectQualityRange({ cores: 8, memoryGb: 8, coarse: true, width: 390, quality: 0.72, renderer: 'Adreno (TM) 830' });
  assert.deepEqual(flagshipPhone, { initial: 0, max: 1 });
  assert.equal(regionalBudgetForTier(flagshipPhone.initial).photoMaxZoom, 16);
});

test('detectHeroQuality routes phones safely to mobile-atlas auto (0.68/0.72) and honors explicit presets', () => {
  // Constrained hardware anywhere -> 0.58 lite.
  assert.equal(detectHeroQuality({ coarse: true, cores: 2, memoryGb: 4, width: 390 }), 0.58);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 2, width: 1440 }), 0.58);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 16, width: 1440, renderer: 'SwiftShader' }), 0.58);

  // Lower-end / ordinary phones (RAM <= 4 GB, cores <= 6, weak mobile GPU, or prior sustained tier-0) -> 0.68 lite (< 0.75).
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 4, width: 390 }), 0.68);
  assert.equal(detectHeroQuality({ coarse: true, cores: 6, memoryGb: undefined, width: 390 }), 0.68);
  assert.equal(detectHeroQuality({ coarse: true, cores: 6, memoryGb: 8, width: 390 }), 0.68);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, renderer: 'Adreno (TM) 610' }), 0.68);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, renderer: 'Mali-G57 MC2' }), 0.68);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, sustainedTier0: true }), 0.68);

  // High-end phones (8 GB, 8 cores, flagship GPU) stay on lite mobile-atlas auto (0.72) to cap GPU <= 250 MB.
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, renderer: 'Adreno (TM) 830' }), 0.72);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, renderer: 'Mali-G720-Immortalis MC12' }), 0.72);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390 }), 0.72);

  // Desktop tiers stay unchanged.
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 800 }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 4, memoryGb: 8, width: 1440 }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 1440 }), 1.0);

  // Explicit user presets (plus legacy aliases) override automatic classification cleanly.
  assert.equal(detectHeroQuality({ coarse: false, cores: 16, memoryGb: 16, width: 1440, preset: 'lowest' }), 0.58);
  assert.equal(detectHeroQuality({ coarse: false, cores: 16, memoryGb: 16, width: 1440, preset: 'low' }), 0.68);
  assert.equal(detectHeroQuality({ coarse: false, cores: 2, memoryGb: 8, width: 1440, preset: 'low' }), 0.58);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 2, width: 390, preset: 'low' }), 0.58);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 4, width: 390, preset: 'medium' }), 0.85);
  assert.equal(detectHeroQuality({ coarse: true, cores: 2, memoryGb: 4, width: 390, preset: 'medium' }), 0.58);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 4, width: 390, preset: 'high' }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 800, preset: 'high' }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 1440, preset: 'high' }), 1.0);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, sustainedTier0: true, preset: 'high' }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 1440, preset: 'ultra' }), 1.0);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: 8, width: 390, preset: 'ultra' }), 1.0);
  assert.equal(detectHeroQuality({ coarse: true, cores: 8, memoryGb: undefined, width: 390, preset: 'ultra' }), 1.0);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 4, width: 390, preset: 'ultra' }), 0.85);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 4, width: 1024, preset: 'ultra' }), 1.0);
  assert.equal(detectHeroQuality({ coarse: false, cores: 16, memoryGb: 16, width: 1440, renderer: 'SwiftShader', preset: 'ultra' }), 0.58);
  // Legacy aliases map cleanly via parseQualityPreset.
  assert.equal(detectHeroQuality({ coarse: false, cores: 16, memoryGb: 16, width: 1440, preset: 'light' }), 0.58);
  assert.equal(detectHeroQuality({ coarse: true, cores: 4, memoryGb: 4, width: 390, preset: 'standard' }), 0.85);

  // Weak mobile GPU classifier covers entry GPUs without penalizing flagships.
  assert.equal(isWeakMobileGpu('Adreno (TM) 619'), true);
  assert.equal(isWeakMobileGpu('Mali-G52'), true);
  assert.equal(isWeakMobileGpu('PowerVR Rogue GE8320'), true);
  assert.equal(isWeakMobileGpu('Adreno (TM) 830'), false);
  assert.equal(isWeakMobileGpu('Adreno (TM) 740'), false);
  assert.equal(isWeakMobileGpu('Mali-G715'), false);
});

test('regionalBudgetForTier strictly grows draw distances and keeps groundLoad well beyond groundFar', () => {
  const tiers = [0, 1, 2, 3, 4].map((t) => regionalBudgetForTier(t));
  for (let i = 0; i < tiers.length; i++) {
    assert.ok(tiers[i].groundLoad >= tiers[i].groundFar + 12000, `tier ${i} loads ground beyond radial fade`);
    assert.ok(tiers[i].groundUnload >= tiers[i].groundLoad + 8000, `tier ${i} has unload hysteresis`);
    if (i > 0) {
      assert.ok(tiers[i].detailRadius > tiers[i - 1].detailRadius);
      assert.ok(tiers[i].skylineRadius > tiers[i - 1].skylineRadius);
      assert.ok(tiers[i].neighborhoodRadius > tiers[i - 1].neighborhoodRadius);
      assert.ok(tiers[i].neighborhoodFalloff < tiers[i - 1].neighborhoodFalloff);
      assert.ok(tiers[i].groundFar > tiers[i - 1].groundFar);
    }
  }
  assert.ok(tiers[4].photoZ17MaxAlt > tiers[3].photoZ17MaxAlt, 'ultra keeps z17 aerial photos sharp at higher altitude');
});

test('createAdaptiveQuality steps down under sustained low FPS and recovers DPR and tier when FPS improves', () => {
  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: false, width: 1440, quality: 1, renderer: 'Intel Iris Xe' },
    1.5,
  );
  assert.equal(aq.tier, 2);
  assert.equal(aq.pixelRatio, 1.5);

  let now = 0;
  // Pass initial 3.5 s settle window at normal 60 FPS.
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  assert.equal(aq.tier, 2);

  // Sustained slow frames (~25 FPS = 40 ms) should step down tier first.
  for (let i = 0; i < 80; i++) {
    now += 0.04;
    aq.step(0.04, now);
  }
  assert.equal(aq.tier, 1, 'tier steps down from 2 to 1 under sustained 25 FPS');
  assert.equal(aq.pixelRatio, 1.5, 'pixel ratio stays crisp while tier drops first');

  // Continuing slow frames should drop to tier 0 and then reduce DPR.
  for (let i = 0; i < 400; i++) {
    now += 0.045;
    aq.step(0.045, now);
  }
  assert.equal(aq.tier, 0);
  assert.ok(aq.pixelRatio < 1.5, `pixel ratio lowered under sustained heavy load: ${aq.pixelRatio}`);

  // Once frame times recover to 60 FPS, DPR recovers first, then tier promotes back up.
  for (let i = 0; i < 3600; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  assert.equal(aq.pixelRatio, 1.5, 'pixel ratio fully recovers to maxDpr');
  assert.ok(aq.tier >= 1, `tier promotes back up when FPS is steady: ${aq.tier}`);
});

test('brief loading stutter never permanently lowers quality', () => {
  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 16, coarse: false, width: 1440, quality: 1 },
    2.0,
  );
  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  // 10 frames of 80 ms loading stutter (< 1 s total) followed by 60 FPS.
  for (let i = 0; i < 10; i++) {
    now += 0.08;
    aq.step(0.08, now);
  }
  for (let i = 0; i < 120; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  assert.equal(aq.tier, 2);
  assert.equal(aq.pixelRatio, 2.0);
});

test('Retina devices use coarse 0.25 DPR steps with hysteresis, never drop below 1.25x, and avoid resize churn', () => {
  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: false, width: 800, quality: 0.85, renderer: 'Intel Iris Xe' },
    2.0,
  );
  assert.equal(aq.tier, 1);
  assert.equal(aq.pixelRatio, 2.0);

  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }

  // Sustained slow frames (~22 FPS) drop tier 1 -> 0, then step DPR in coarse 0.25 increments down to 1.25.
  // Over 10 s of slow frames at tier 0, DPR should resize at most once (rare, never per-frame).
  let dprChanges = 0;
  const seenRatios = [aq.pixelRatio];
  for (let i = 0; i < 1500; i++) {
    now += 0.045;
    const state = aq.step(0.045, now);
    if (state.dprChanged) {
      dprChanges++;
      seenRatios.push(state.pixelRatio);
    }
  }
  assert.equal(aq.tier, 0);
  assert.equal(aq.pixelRatio, 1.25);
  assert.deepEqual(seenRatios, [2.0, 1.75, 1.5, 1.25], 'DPR steps cleanly in 0.25 rungs');
  assert.equal(dprChanges, 3);

  // Brief 3 s burst of fast frames must NOT immediately bounce DPR back up (hysteresis).
  let bounced = false;
  for (let i = 0; i < 180; i++) {
    now += 1 / 60;
    if (aq.step(1 / 60, now).dprChanged) bounced = true;
  }
  assert.equal(bounced, false, 'brief fast burst does not trigger immediate DPR oscillation');

  // Sustained 60 FPS recovers sharpness in 0.25 increments once hysteresis cooldown elapses.
  let promoted = false;
  for (let i = 0; i < 2400; i++) {
    now += 1 / 60;
    const state = aq.step(1 / 60, now);
    if (state.dprChanged) {
      assert.equal(aq.pixelRatio, 1.5);
      promoted = true;
      break;
    }
  }
  assert.ok(promoted, 'pixel ratio promotes by 0.25 once sustained headroom returns');

  // Switching to a 1x non-Retina monitor should still allow setMaxDpr(1.0) without forcing 1.25x supersampling.
  assert.equal(aq.setMaxDpr(1.0), 1.0);
  assert.equal(aq.pixelRatio, 1.0);
});

test('effectiveCarsHz stays in 15..30 Hz and drops to 15 Hz during bird flight', () => {
  assert.equal(effectiveCarsHz(30, { birdFlying: true, altitudeM: 120 }), 15);
  assert.equal(effectiveCarsHz(60, { birdFlying: false, altitudeM: 40, exploring: true }), 30);
  assert.equal(effectiveCarsHz(30, { birdFlying: false, altitudeM: 400 }), 20);
  assert.equal(effectiveCarsHz(15, { birdFlying: false, altitudeM: 40 }), 15);
});

test('sustained tier-0 runtime fallback flags high-end phones after >= 10 s under load and persists with TTL', () => {
  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: true, width: 390, quality: 0.72, renderer: 'Adreno (TM) 830' },
    1.5,
  );
  assert.equal(aq.tier, 0);
  assert.equal(aq.sustainedTier0, false);

  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  let flaggedAt = -1;
  for (let i = 0; i < 600; i++) {
    now += 0.045;
    const state = aq.step(0.045, now);
    if (state.sustainedTier0Changed && state.sustainedTier0) {
      flaggedAt = now;
      break;
    }
  }
  assert.equal(aq.tier, 0);
  assert.equal(aq.sustainedTier0, true, 'sustained slow frames at tier 0 trigger sustainedTier0');
  assert.ok(flaggedAt >= 13.5, `expected sustained window before flagging (flaggedAt=${flaggedAt})`);

  // Persistence helpers honor TTL and clear cleanly.
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const t0 = 1_700_000_000_000;
  assert.equal(readSustainedTier0(storage, t0), false);
  writeSustainedTier0(storage, true, t0);
  assert.equal(readSustainedTier0(storage, t0 + 1000), true);
  assert.equal(readSustainedTier0(storage, t0 + SUSTAINED_TIER0_TTL_MS + 1), false, 'expired hint is ignored');
  writeSustainedTier0(storage, false, t0);
  assert.equal(readSustainedTier0(storage, t0 + 1000), false);
});

test('lowest -> ultra preset switch + setMaxDpr raises pixelRatio to the new tier budget', () => {
  const aq = createAdaptiveQuality(
    { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' },
    2.0,
    'lowest',
  );
  // Simulate tier-0 maxRenderPixels clamping baseMaxDpr to 1.05
  aq.setMaxDpr(1.05);
  assert.equal(aq.tier, 0);
  assert.equal(aq.pixelRatio, 1.0);

  // Switch to ultra, then lift baseMaxDpr to tier-4's 2.0 cap (same order as scene.ts setQualityPreset)
  aq.setPreset('ultra');
  assert.equal(aq.tier, 4);
  const upgraded = aq.setMaxDpr(2.0);
  assert.equal(upgraded, 2.0);
  assert.equal(aq.pixelRatio, 2.0, 'pixelRatio must reach 2.0 after setPreset(ultra) + setMaxDpr(2.0)');
});

test('holdSettle pauses tier/DPR downgrades during post-teleport streaming bursts without blocking later real overload', () => {
  const aq = createAdaptiveQuality(
    { cores: 8, memoryGb: 8, coarse: false, width: 1440, quality: 1, renderer: 'Intel Iris Xe' },
    1.5,
  );
  assert.equal(aq.tier, 2);
  assert.equal(aq.settleHolding, false);

  let now = 0;
  // Pass initial 3.5 s startup settle at 60 FPS
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  assert.equal(aq.tier, 2);

  // Trigger a 3.0 s post-teleport settle hold and feed heavy 60 ms tile-streaming bursts
  aq.holdSettle(3.0);
  assert.equal(aq.settleHolding, true);
  for (let i = 0; i < 50; i++) {
    now += 0.06; // 3.0 s total of 60 ms streaming frames!
    const s = aq.step(0.06, now);
    assert.equal(s.tierChanged, false, 'must not downgrade tier during holdSettle streaming burst');
    assert.equal(s.dprChanged, false, 'must not downgrade DPR during holdSettle streaming burst');
  }
  assert.equal(aq.tier, 2, 'tier must remain 2 after 3 s post-teleport streaming burst');
  assert.equal(aq.pixelRatio, 1.5, 'pixelRatio must remain 1.5 after 3 s post-teleport streaming burst');
  assert.equal(aq.settleHolding, false, 'settleHolding clears once 3.0 s elapses');

  // Once streaming settles back to 60 FPS, lingering burst EMA must NOT trigger a false downgrade
  for (let i = 0; i < 180; i++) {
    now += 1 / 60;
    aq.step(1 / 60, now);
  }
  assert.equal(aq.tier, 2, 'no false downgrade after streaming settles');

  // If genuine heavy 45 ms load persists AFTER settle expires, adaptive quality still downgrades cleanly
  for (let i = 0; i < 120; i++) {
    now += 0.045;
    aq.step(0.045, now);
  }
  assert.equal(aq.tier, 1, 'real sustained load after settle hold still steps tier down');
});

test('degradedFromPreset flags safety downgrades on explicit presets and stays false in auto mode', () => {
  const spec = { cores: 12, memoryGb: 16, coarse: false, width: 1440, quality: 1, renderer: 'NVIDIA GeForce RTX 4070' };

  // 1. Auto preset never sets degradedFromPreset even after downgrading
  const autoAq = createAdaptiveQuality(spec, 2.0, 'auto');
  let now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    autoAq.step(1 / 60, now);
  }
  for (let i = 0; i < 120; i++) {
    now += 0.045;
    const s = autoAq.step(0.045, now);
    assert.equal(s.degradedFromPreset, false);
  }
  assert.ok(autoAq.tier < 3);
  assert.equal(autoAq.degradedFromPreset, false);

  // 2. Explicit 'ultra' preset flags degradedFromPreset=true when safety lowers tier 4 -> 3
  const ultraAq = createAdaptiveQuality(spec, 2.0, 'ultra');
  assert.equal(ultraAq.tier, 4);
  assert.equal(ultraAq.degradedFromPreset, false);
  now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    ultraAq.step(1 / 60, now);
  }
  let state = ultraAq.step(0.05, (now += 0.05), false, 35);
  for (let i = 0; i < 80 && ultraAq.tier === 4; i++) {
    now += 0.05;
    state = ultraAq.step(0.05, now, false, 35);
  }
  assert.equal(ultraAq.tier, 3, 'safety should step explicit Ultra down to tier 3 under 35 ms GPU overload');
  assert.equal(ultraAq.degradedFromPreset, true);
  assert.equal(state.degradedFromPreset, true);

  // 3. Explicit 'high' preset flags degradedFromPreset on tier 3 -> 2 and clears when recovering back to tier 3
  const highAq = createAdaptiveQuality(spec, 2.0, 'high');
  assert.equal(highAq.tier, 3);
  assert.equal(highAq.degradedFromPreset, false);
  now = 0;
  for (let i = 0; i < 240; i++) {
    now += 1 / 60;
    highAq.step(1 / 60, now);
  }
  for (let i = 0; i < 120; i++) {
    now += 0.045;
    highAq.step(0.045, now);
  }
  assert.ok(highAq.tier < 3);
  assert.equal(highAq.degradedFromPreset, true);
  for (let i = 0; i < 1800; i++) {
    now += 1 / 60;
    highAq.step(1 / 60, now);
  }
  assert.equal(highAq.tier, 3);
  assert.equal(highAq.degradedFromPreset, false, 'degradedFromPreset clears once tier recovers to preset target');
});
