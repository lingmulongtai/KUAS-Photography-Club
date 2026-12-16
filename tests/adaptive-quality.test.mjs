import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdaptiveQuality,
  detectHeroQuality,
  detectQualityRange,
  effectiveCarsHz,
  regionalBudgetForTier,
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
  // Modern phones (quality >= 0.8, >= 4GB or Safari undefined memory) start at tier 1 (photoMaxZoom 17) up to tier 2.
  const modernPhone = detectQualityRange({ cores: 4, memoryGb: undefined, coarse: true, width: 390, quality: 0.85 });
  assert.deepEqual(modernPhone, { initial: 1, max: 2 });
  assert.equal(regionalBudgetForTier(modernPhone.initial).photoMaxZoom, 17);
  assert.deepEqual(
    detectQualityRange({ cores: 8, memoryGb: 4, coarse: true, width: 390, quality: 0.85 }),
    { initial: 1, max: 2 },
  );
});

test('detectHeroQuality separates constrained hardware, modern mobile, and desktop tiers', () => {
  assert.equal(detectHeroQuality({ coarse: true, cores: 2, memoryGb: 4, width: 390 }), 0.58);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 2, width: 1440 }), 0.58);
  assert.equal(detectHeroQuality({ coarse: true, cores: 6, memoryGb: undefined, width: 390 }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 800 }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 4, memoryGb: 8, width: 1440 }), 0.85);
  assert.equal(detectHeroQuality({ coarse: false, cores: 8, memoryGb: 8, width: 1440 }), 1.0);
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
    { cores: 6, memoryGb: undefined, coarse: true, width: 390, quality: 0.85, renderer: 'Apple GPU' },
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
