import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { createSunRays, sunRayAngularEnvelope, sunRayCloudPresence } from '../src/scripts/hero/sun-rays.ts';
import fs from 'node:fs';

function countSamplers(glsl) {
  let count = 0;
  const re = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?sampler\w+\s+([^;]+);/g;
  for (const m of glsl.matchAll(re)) {
    const vars = m[1].split(',').map(v => v.trim()).filter(Boolean);
    count += vars.length;
  }
  return count;
}

function setup(quality = 1) {
  const env = createEnv();
  env.uCloudShadowOn.value = 1;
  env.uCloudShadowCover.value = 0.45;
  env.uCloudShadowReady.value = 1;
  env.uSunDir.value.set(0.4, 0.35, 0.85).normalize();
  env.uCloudShadowSun.value.copy(env.uSunDir.value);
  env.uSunLight.value.setRGB(2.4, 2.1, 1.8);
  env.uCloudLight.value.setRGB(1, 1, 1);

  const depth = new THREE.DepthTexture(1, 1);
  depth.compareFunction = THREE.LessEqualCompare;
  env.uShadowMap.value = depth;

  const sceneDepth = new THREE.DepthTexture(128, 96);
  const camera = new THREE.PerspectiveCamera(45, 4 / 3, 20, 100000);
  camera.position.set(0, 260, 0);
  camera.lookAt(0, 200, -1000);

  let target = null;
  let clearAlpha = 0.6;
  let cleared = 0;
  let fboChecks = 0;
  let framebufferComplete = true;
  const renders = [];
  const color = new THREE.Color(0.15, 0.25, 0.35);
  const gl = {
    FRAMEBUFFER: 1,
    FRAMEBUFFER_COMPLETE: 2,
    checkFramebufferStatus: () => {
      fboChecks++;
      return framebufferComplete ? 2 : 0;
    },
  };
  const renderer = {
    autoClear: true,
    debug: { checkShaderErrors: false, onShaderError: null },
    getContext: () => gl,
    getRenderTarget: () => target,
    setRenderTarget: (t) => { target = t; },
    getClearColor: (c) => c.copy(color),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c, a) => { color.set(c); clearAlpha = a; },
    clear: () => { cleared++; },
    render: (scene) => {
      const obj = scene.children[0];
      renders.push({ target, material: obj?.material });
    },
  };

  const rays = createSunRays(env, camera, quality);
  rays.setDepthTexture(sceneDepth);
  const readBuffer = new THREE.WebGLRenderTarget(1280, 720, { type: THREE.HalfFloatType });
  const writeBuffer = new THREE.WebGLRenderTarget(1280, 720, { type: THREE.HalfFloatType });

  return {
    env,
    rays,
    renderer,
    readBuffer,
    writeBuffer,
    renders,
    stats: () => ({ target, cleared, fboChecks, clearAlpha }),
    failFramebuffer: () => { framebufferComplete = false; },
    restoreFramebuffer: () => { framebufferComplete = true; },
  };
}

test('sun-ray raymarch and composite shaders stay well within WebGL2 sampler budget and preserve alpha blending', () => {
  const h = setup(1);
  const raySamplers = countSamplers(h.rays.rayMesh.material.fragmentShader);
  const compositeSamplers = countSamplers(h.rays.compositeMesh.material.fragmentShader);
  assert.ok(raySamplers <= 4, `raymarch uses ${raySamplers} samplers`);
  assert.ok(compositeSamplers <= 4, `composite uses ${compositeSamplers} samplers`);

  const compMat = h.rays.compositeMesh.material;
  assert.equal(compMat.blending, THREE.CustomBlending);
  assert.equal(compMat.blendSrc, THREE.OneFactor);
  assert.equal(compMat.blendDst, THREE.OneFactor);
  assert.equal(compMat.blendSrcAlpha, THREE.ZeroFactor);
  assert.equal(compMat.blendDstAlpha, THREE.OneFactor);
  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray pass skips offscreen work completely at night, under cloudless skies, or without depth', () => {
  const h = setup(1);
  h.rays.pass.setSize(1440, 900);

  h.env.uCloudShadowOn.value = 0;
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);

  h.env.uCloudShadowOn.value = 1;
  h.env.uSunDir.value.set(0.5, 0.005, 0.86).normalize();
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);

  h.env.uSunDir.value.set(0.4, 0.35, 0.85).normalize();
  h.env.uCloudShadowCover.value = 0.02;
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);

  h.env.uCloudShadowCover.value = 0.45;
  h.rays.setDepthTexture(null);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);

  assert.equal(h.renders.length, 0);
  assert.equal(h.stats().fboChecks, 0);
  assert.equal(h.stats().cleared, 0);
  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray pass bounds offscreen resolution, composites additively onto readBuffer, and avoids redundant FBO sync checks', () => {
  const h = setup(1);
  h.rays.pass.setSize(2880, 1800);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);

  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[0].material, h.rays.rayMesh.material);
  assert.equal(h.renders[1].material, h.rays.compositeMesh.material);
  assert.equal(h.renders[1].target, h.readBuffer);
  assert.equal(h.stats().target, null);
  assert.equal(h.stats().clearAlpha, 0.6);
  assert.equal(h.renderer.autoClear, true);

  const uRayRes = h.rays.compositeMesh.material.uniforms.uRayRes.value;
  assert.ok(uRayRes.x * uRayRes.y <= 651_000, `ray target too large: ${uRayRes.x}x${uRayRes.y}`);
  assert.equal(h.stats().fboChecks, 1);

  // Adaptive DPR shrink and restoration inside already-verified bounds skips checkFramebufferStatus.
  h.rays.pass.setSize(1920, 1200);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  h.rays.pass.setSize(2880, 1800);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.stats().fboChecks, 1);

  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray pass fails gracefully on FBO or shader error and recovers on restored()', () => {
  const h = setup(0.6);
  h.rays.pass.setSize(1280, 720);
  h.failFramebuffer();
  const oldWarn = console.warn;
  console.warn = () => {};
  try {
    h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
    assert.equal(h.renders.length, 0);
    // Remembers failed state across subsequent frames until restored().
    h.restoreFramebuffer();
    h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
    assert.equal(h.renders.length, 0);
  } finally {
    console.warn = oldWarn;
  }

  h.rays.restored();
  let prevErrors = 0;
  const oldErr = () => { prevErrors++; };
  h.renderer.debug.onShaderError = oldErr;
  h.renderer.render = (scene) => {
    const mat = scene.children[0]?.material;
    h.renders.push({ mat });
    if (mat === h.rays.rayMesh.material) h.renderer.debug.onShaderError({}, null, null, null);
  };
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(prevErrors, 1);
  assert.equal(h.renderer.debug.onShaderError, oldErr);
  // Composite did not run after raymarch shader error, and subsequent frame is skipped until restored.
  assert.equal(h.renders.length, 1);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.renders.length, 1);

  h.rays.restored();
  h.renderer.render = (scene) => { h.renders.push({ mat: scene.children[0]?.material }); };
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.renders.length, 3);

  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray shader binds env.uSummer and tempers summer basin fog and high-sun scatter within uniform sampler limits', () => {
  const h = setup(1);
  h.env.uSummer.value = 1;
  const mat = h.rays.rayMesh.material;
  assert.equal(mat.uniforms.uSummer, h.env.uSummer);
  assert.equal(mat.uniforms.uSummer.value, 1);
  assert.ok(countSamplers(mat.fragmentShader) <= 4);
  assert.match(mat.fragmentShader, /uniform\s+float\s+uSummer\s*;/);
  assert.match(mat.fragmentShader, /highSunTaper/);
  assert.match(mat.fragmentShader, /sideFloor/);
  assert.match(mat.fragmentShader, /isnan\(rgb\)/);
  assert.match(mat.fragmentShader, /max\(abs\(vp\.w\),\s*1e-6\)/);
  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray pass scales RAY_STEPS by quality tier, hoists phase/sunCol, uses uniform-only early return, and avoids X3595 loop divergence', () => {
  for (const [quality, expectedSteps, expectedRes] of [
    [1, 24, [720, 450]],
    [0.85, 20, [720, 450]],
    [0.58, 14, [576, 360]],
  ]) {
    const h = setup(quality);
    const mat = h.rays.rayMesh.material;
    assert.equal(mat.defines.RAY_STEPS, expectedSteps);
    h.rays.pass.setSize(1440, 900);
    h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
    assert.deepEqual(h.rays.compositeMesh.material.uniforms.uRayRes.value.toArray(), expectedRes);

    const frag = mat.fragmentShader;
    const mainStart = frag.indexOf('void main(){');
    const rawDepthStart = frag.indexOf('float rawDepth =', mainStart);
    const loopStart = frag.indexOf('for (int i = 0; i < RAY_STEPS; i++)', mainStart);
    assert.ok(mainStart > 0 && rawDepthStart > mainStart && loopStart > rawDepthStart);
    const uniformPrefix = frag.slice(mainStart, rawDepthStart);
    assert.match(uniformPrefix, /camVis\s*<=\s*\.001/);
    assert.match(uniformPrefix, /altFade\s*<=\s*1e-6/);
    assert.match(uniformPrefix, /cloudPresent\s*<=\s*1e-6/);
    assert.match(uniformPrefix, /gl_FragColor\s*=\s*vec4\(0\.\);\s*return;/);
    const varyingPrefix = frag.slice(rawDepthStart, loopStart);
    assert.doesNotMatch(varyingPrefix, /\breturn\b/, 'no pixel-varying return may precede uShadowMap loop (prevents X3595)');
    const beforeLoop = frag.slice(mainStart, loopStart);
    assert.match(beforeLoop, /\bphase\b/);
    assert.match(beforeLoop, /\bsunCol\b/);
    const loopEnd = frag.indexOf('float beam =', loopStart);
    assert.ok(loopEnd > loopStart);
    const loopBody = frag.slice(loopStart, loopEnd);
    assert.doesNotMatch(loopBody, /\bbreak\b/);
    assert.doesNotMatch(loopBody, /\btexture2D\b|\bdFdx\b|\bdFdy\b/);

    h.rays.dispose();
    h.readBuffer.dispose();
    h.writeBuffer.dispose();
  }
});

test('sun-ray pass locks to sky uSunDir and uCloudWind without shadow-lag delay and supports motion softening/dimming', () => {
  const h = setup(1);
  const uniforms = h.rays.rayMesh.material.uniforms;
  assert.equal(uniforms.uSunDir, h.env.uSunDir);
  assert.equal(uniforms.uCloudWind, h.env.uCloudWind);
  assert.equal(uniforms.uSunRayBlur, h.env.uSunRayBlur);
  assert.equal(uniforms.uSunRayMotion, h.env.uSunRayMotion);
  assert.equal('uCloudShadowSun' in uniforms, false);
  assert.equal('uCloudShadowWind' in uniforms, false);
  assert.equal('uCloudShadowBlur' in uniforms, false);

  const frag = h.rays.rayMesh.material.fragmentShader;
  assert.match(frag, /\buCloudWind\b/);
  assert.match(frag, /\buSunRayBlur\b/);
  assert.match(frag, /\buSunRayMotion\b/);
  assert.match(frag, /\bmotionFade\b/);
  assert.match(frag, /\bsoftBlur\b/);
  assert.doesNotMatch(frag, /\buCloudShadowSun\b|\buCloudShadowWind\b|\buCloudShadowBlur\b/);

  // Ground cloud shadow sun lagging below the horizon must not suppress or delay sky sun rays.
  h.env.uCloudShadowSun.value.set(0, -1, 0);
  h.rays.pass.setSize(1280, 720);
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.renders.length, 2);

  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});

test('sun-ray pass smoothly fades out/in across budget tier changes and skips immediately when immediate=true', (t) => {
  const origPerf = globalThis.performance;
  let nowMs = 1000;
  globalThis.performance = { now: () => nowMs };
  t.after(() => { globalThis.performance = origPerf; });

  // Initial tier-0 / light startup with immediate=true snaps uBudgetFade to 0 and skips all offscreen passes.
  const cold = setup(1);
  cold.rays.pass.setSize(1440, 900);
  cold.rays.setBudget(false, 0, true);
  assert.equal(cold.rays.rayMesh.material.uniforms.uBudgetFade.value, 0);
  cold.rays.pass.render(cold.renderer, cold.writeBuffer, cold.readBuffer);
  assert.equal(cold.renders.length, 0);
  assert.equal(cold.stats().fboChecks, 0);

  // Promoting from tier 0 -> tier 1 smoothly fades rays back in (~1.1 s) instead of popping in 1 frame.
  cold.rays.setBudget(true, 0.36);
  nowMs += 50;
  cold.rays.pass.render(cold.renderer, cold.writeBuffer, cold.readBuffer);
  const firstInFade = cold.rays.rayMesh.material.uniforms.uBudgetFade.value;
  assert.ok(firstInFade > 0 && firstInFade < 0.1, `expected gradual fade-in on frame 1, got ${firstInFade}`);
  assert.equal(cold.renders.length, 2);
  assert.deepEqual(cold.rays.compositeMesh.material.uniforms.uRayRes.value.toArray(), [518, 324]);

  let prevFade = firstInFade;
  for (let i = 0; i < 24; i++) {
    nowMs += 50;
    cold.rays.pass.render(cold.renderer, cold.writeBuffer, cold.readBuffer);
    const cur = cold.rays.rayMesh.material.uniforms.uBudgetFade.value;
    assert.ok(cur >= prevFade, `fade-in should be monotonic (${cur} < ${prevFade})`);
    prevFade = cur;
  }
  assert.equal(cold.rays.rayMesh.material.uniforms.uBudgetFade.value, 1);

  cold.rays.dispose();
  cold.readBuffer.dispose();
  cold.writeBuffer.dispose();

  // Live tier 1 -> tier 0 fades out smoothly while preserving positive scale, then stops rendering completely.
  const live = setup(1);
  const frag = live.rays.rayMesh.material.fragmentShader;
  assert.match(frag, /uniform\s+float\s+uBudgetFade\s*;/);
  assert.match(frag, /uBudgetFade\s*<=\s*1e-4/);
  assert.match(frag, /\*\s*motionFade\s*\*\s*uBudgetFade\s*;/);

  live.rays.pass.setSize(1440, 900);
  live.rays.setBudget(true, 0.45);
  nowMs = 5000;
  live.rays.pass.render(live.renderer, live.writeBuffer, live.readBuffer);
  assert.equal(live.renders.length, 2);
  assert.equal(live.rays.rayMesh.material.uniforms.uBudgetFade.value, 1);
  const prevRes = live.rays.compositeMesh.material.uniforms.uRayRes.value.toArray();

  // After a stale >0.25 s pause, first fade step clamps to a single 16 ms frame (0.016 * 0.9 = 0.0144).
  live.rays.setBudget(false, 0);
  nowMs += 2000;
  live.rays.pass.render(live.renderer, live.writeBuffer, live.readBuffer);
  const afterStaleStep = live.rays.rayMesh.material.uniforms.uBudgetFade.value;
  assert.ok(Math.abs(afterStaleStep - (1 - 0.016 * 0.9)) < 1e-6, `expected stale step ~0.9856, got ${afterStaleStep}`);
  assert.equal(live.renders.length, 4, 'still renders while fading down');
  assert.deepEqual(live.rays.compositeMesh.material.uniforms.uRayRes.value.toArray(), prevRes, 'retains prior positive scale during fade-out');

  let prevOut = afterStaleStep;
  for (let i = 0; i < 25; i++) {
    nowMs += 50;
    live.rays.pass.render(live.renderer, live.writeBuffer, live.readBuffer);
    const cur = live.rays.rayMesh.material.uniforms.uBudgetFade.value;
    assert.ok(cur <= prevOut, `fade-out should be monotonic (${cur} > ${prevOut})`);
    prevOut = cur;
  }
  assert.equal(live.rays.rayMesh.material.uniforms.uBudgetFade.value, 0);
  const rendersAtZero = live.renders.length;

  // Sustained tier 0 performs zero offscreen ray passes.
  for (let i = 0; i < 5; i++) {
    nowMs += 50;
    live.rays.pass.render(live.renderer, live.writeBuffer, live.readBuffer);
  }
  assert.equal(live.renders.length, rendersAtZero);

  // restored() resets lastRenderMs so a resumed fade uses the clean 0.016 s first step.
  live.rays.restored();
  live.rays.setBudget(true, 0.36);
  nowMs += 100;
  live.rays.pass.render(live.renderer, live.writeBuffer, live.readBuffer);
  assert.ok(Math.abs(live.rays.rayMesh.material.uniforms.uBudgetFade.value - 0.016 * 0.9) < 1e-6);

  live.rays.dispose();
  live.readBuffer.dispose();
  live.writeBuffer.dispose();
});

test('sun-ray pass suppresses clear daytime skies, permits sunset rays, peaks obliquely, and composites after bloom', () => {
  // 1. Clear daytime sky (LIVE_PRESETS.clear: cover 0.16..0.24, clear 0.74..0.86, style 1, midday sunY ~ 0.44) -> 0 rays & 0 GPU passes.
  assert.equal(sunRayCloudPresence(0.18, 0.80, 0.44, 1), 0);
  assert.equal(sunRayCloudPresence(0.24, 0.74, 0.44, 1), 0);
  assert.equal(sunRayCloudPresence(0.30, 0.75, 0.44, 1), 0);

  const h = setup(1);
  h.rays.pass.setSize(1440, 900);
  h.env.uSunDir.value.set(0.3, 0.44, 0.84).normalize();
  h.env.uCloudShadowStyle.value = 1;
  h.env.uCloudShadowCover.value = 0.22;
  h.env.uCloudShadowClear.value = 0.78;
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.renders.length, 0, 'clear daytime sky must skip all sun-ray passes');

  // 2. Broken / cloudy daytime decks produce active shafts, and golden-hour low sun allows light-cloud rays.
  assert.ok(sunRayCloudPresence(0.42, 0.56, 0.44, 0) > 0.65, 'partly-cloudy cumulus daytime should produce shafts');
  assert.ok(sunRayCloudPresence(0.52, 0.30, 0.44, 2) > 0.95, 'cloudy stratocumulus daytime should produce full shafts');
  assert.ok(sunRayCloudPresence(0.28, 0.65, 0.08, 1) > 0.55, 'golden hour low sun permits lighter cloud shafts');

  h.env.uCloudShadowStyle.value = 0;
  h.env.uCloudShadowCover.value = 0.42;
  h.env.uCloudShadowClear.value = 0.56;
  h.rays.pass.render(h.renderer, h.writeBuffer, h.readBuffer);
  assert.equal(h.renders.length, 2, 'broken daytime clouds render sun-ray pass');

  // 3. Angular envelope peaks strongly at oblique viewing angles (~45-60 deg) and calms direct sun-facing glare.
  const dayHeadOn = sunRayAngularEnvelope(0.90, 0.99, 0.44, 0);
  const dayOblique45 = sunRayAngularEnvelope(0.71, 0.71, 0.44, 0);
  const dayOblique60 = sunRayAngularEnvelope(0.50, 0.50, 0.44, 0);
  const sunsetHeadOn = sunRayAngularEnvelope(0.96, 0.99, 0.07, 0);
  assert.ok(dayOblique45.phase > dayHeadOn.phase * 2.5, `oblique 45 deg (${dayOblique45.phase}) should beat head-on (${dayHeadOn.phase})`);
  assert.ok(dayOblique60.phase > dayHeadOn.phase * 2.5, `oblique 60 deg (${dayOblique60.phase}) should beat head-on (${dayHeadOn.phase})`);
  assert.ok(dayHeadOn.maxEnergy <= 0.20, `daytime head-on energy ceiling should stay legible, got ${dayHeadOn.maxEnergy}`);
  assert.ok(sunsetHeadOn.maxEnergy > dayHeadOn.maxEnergy * 1.8, 'sunset permits warmer head-on glow than harsh midday');

  // 4. post.ts adds sunRaysPass after UnrealBloomPass and before FusedFinalPass (prevents bloom white-wall blowup).
  const postSrc = fs.readFileSync(new URL('../src/scripts/hero/post.ts', import.meta.url), 'utf8');
  const bloomIdx = postSrc.indexOf('composer.addPass(bloom);');
  const raysIdx = postSrc.indexOf('if (sunRaysPass) composer.addPass(sunRaysPass);');
  const finalIdx = postSrc.indexOf('composer.addPass(fusedFinalPass);');
  assert.ok(bloomIdx > 0 && raysIdx > bloomIdx && finalIdx > raysIdx, 'sunRaysPass must sit between bloom and FusedFinalPass');

  // 5. Fused composite mode runs ONLY the sub-res raymarch pass and exposes live ray output for FusedFinalPass.
  const fused = setup(1);
  fused.rays.pass.setSize(1440, 900);
  fused.rays.setFusedComposite(true);
  fused.rays.pass.render(fused.renderer, fused.writeBuffer, fused.readBuffer);
  assert.equal(fused.renders.length, 1, 'fused mode renders only sub-res rayTarget and skips full-res composite draw');
  assert.equal(fused.renders[0].material, fused.rays.rayMesh.material);
  const out = fused.rays.getFusedOutput();
  assert.equal(out, fused.rays.pass.getFusedOutput(), 'pass.getFusedOutput matches controller getFusedOutput');
  assert.equal(out.active, true);
  assert.ok(out.rayTex instanceof THREE.Texture);
  assert.deepEqual(out.rayRes.toArray(), [720, 450]);
  assert.equal(out.near, 20);
  assert.equal(out.far, 100000);

  // When sky conditions skip drawing, fused output marks active = false immediately.
  fused.env.uCloudShadowOn.value = 0;
  fused.rays.pass.render(fused.renderer, fused.writeBuffer, fused.readBuffer);
  assert.equal(fused.renders.length, 1);
  assert.equal(fused.rays.getFusedOutput().active, false);

  fused.rays.dispose();
  fused.readBuffer.dispose();
  fused.writeBuffer.dispose();

  h.rays.dispose();
  h.readBuffer.dispose();
  h.writeBuffer.dispose();
});
