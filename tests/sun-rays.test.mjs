import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { createSunRays } from '../src/scripts/hero/sun-rays.ts';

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
