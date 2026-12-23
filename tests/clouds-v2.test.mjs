import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

/**
 * Exact SHA-256 digests of the legacy (v1) cloud fragment shader (served with ?clouds2=0).
 * Any accidental byte change on the legacy (v2 = false) path will fail these assertions.
 */
const LEGACY_FRAGMENT_HASH_DETAIL_2 = '871e828f78b344d8b1eb58ca0de5da937e9af0585311afafa502ae1dea89b7a1';
const LEGACY_FRAGMENT_HASH_DETAIL_1 = '487075fa79acc1e0ec1ba39d0312a3dce1fc9f1f784400bbfc0a0bff91525cba';

function loadCloudModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { buildClouds } from './src/scripts/hero/clouds.ts';
        export { cloudNoiseTexture } from './src/scripts/hero/cloud-noise.ts';
        export {
          SHAPE_SIZE,
          DETAIL_SIZE,
          selectCloudNoisePath,
          createCloudNoiseV2,
        } from './src/scripts/hero/cloud-noise-v2.ts';
      `,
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
  return mod.exports;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

function makeMockRenderer({ fboComplete = true, triggerShaderError = false, hasLayerFn = true } = {}) {
  const originalTarget = { id: 'default' };
  let activeTarget = originalTarget;
  let activeLayer = 0;
  let drawCalls = 0;
  const gl = {
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    checkFramebufferStatus: () => (fboComplete ? 0x8cd5 : 0),
    ...(hasLayerFn ? { framebufferTextureLayer() {} } : {}),
  };
  const renderer = {
    debug: { onShaderError: null, checkShaderErrors: true },
    getContext: () => gl,
    getRenderTarget: () => activeTarget,
    getActiveCubeFace: () => activeLayer,
    getActiveMipmapLevel: () => 0,
    setRenderTarget(target, layer = 0) {
      activeTarget = target;
      activeLayer = layer;
    },
    render() {
      drawCalls++;
      if (triggerShaderError) {
        renderer.debug.onShaderError?.(gl, {}, {}, {});
      }
    },
  };
  return { renderer, originalTarget, draws: () => drawCalls };
}

test('legacy path (v2 = false) keeps fragment shader and textures byte-identical', () => {
  const { createEnv, buildClouds, cloudNoiseTexture } = loadCloudModules();

  const hi = buildClouds(createEnv(), 777, 1, 'spring');
  const hiMat = hi.mesh.material;
  assert.equal(hi.isV2, false);
  assert.deepEqual(hiMat.defines, { DETAIL: 2 });
  assert.equal(sha256(hiMat.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_2);
  assert.equal(hi.uniforms.uCloudNoise.value, cloudNoiseTexture());
  assert.equal('uCloudShape' in hi.uniforms, false);
  assert.equal('uCloudDetail' in hi.uniforms, false);

  const lo = buildClouds(createEnv(), 777, 0.5, 'spring', false);
  const loMat = lo.mesh.material;
  assert.equal(lo.isV2, false);
  assert.deepEqual(loMat.defines, { DETAIL: 1 });
  assert.equal(sha256(loMat.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_1);
  assert.equal(lo.uniforms.uCloudNoise.value, cloudNoiseTexture());
});

test('v2 flag enables CLOUDS_V2 define, v2 uniforms, HZD/Nubis shader, and blue-noise dither', () => {
  const { createEnv, buildClouds } = loadCloudModules();

  const clouds = buildClouds(createEnv(), 777, 1, 'spring', true);
  const mat = clouds.mesh.material;

  assert.equal(clouds.isV2, true);
  assert.deepEqual(mat.defines, { DETAIL: 2, CLOUDS_V2: 1 });
  assert.notEqual(sha256(mat.fragmentShader), LEGACY_FRAGMENT_HASH_DETAIL_2);
  assert.ok('uCloudShape' in clouds.uniforms);
  assert.ok('uCloudDetail' in clouds.uniforms);
  assert.ok('uUseV2Noise' in clouds.uniforms);
  assert.ok('uV2SunSteps' in clouds.uniforms);

  // Verify key v2 shader features: HZD remap, Hillaire integration, Beer-Powder, blue-noise hash (no IGN).
  assert.match(mat.fragmentShader, /heightGradientV2/);
  assert.match(mat.fragmentShader, /densityV2/);
  assert.match(mat.fragmentShader, /blueNoiseHash/);
  assert.doesNotMatch(mat.fragmentShader, /float ign\(/);
  assert.match(mat.fragmentShader, /2\.\s*\*\s*beer\s*\*\s*powder/);
  assert.match(mat.fragmentShader, /\(S\s*-\s*S\s*\*\s*stepT\)\s*\/\s*max\(sigma/);

  // Tier sun-sample count switching: 5 at tier >= 3, 4 at tier <= 2.
  clouds.setQualityTier(3);
  assert.equal(clouds.uniforms.uV2SunSteps.value, 5);
  clouds.setQualityTier(2);
  assert.equal(clouds.uniforms.uV2SunSteps.value, 4);
  clouds.setQualityTier(4);
  assert.equal(clouds.uniforms.uV2SunSteps.value, 5);
});

test('selectCloudNoisePath pure decision picks fallback on bake failure, legacy on initial tiers 0-1, and avoids double-generation', () => {
  const { selectCloudNoisePath } = loadCloudModules();

  assert.equal(selectCloudNoisePath({ tier: 0, bakeFailed: false, bakeReady: false }), 'legacy-48-tier');
  assert.equal(selectCloudNoisePath({ tier: 1, bakeFailed: false, bakeReady: false }), 'legacy-48-tier');
  assert.equal(selectCloudNoisePath({ tier: 2, bakeFailed: true, bakeReady: false }), 'legacy-48-fallback');
  assert.equal(selectCloudNoisePath({ tier: 4, bakeFailed: true, bakeReady: true }), 'legacy-48-fallback');
  assert.equal(selectCloudNoisePath({ tier: 2, bakeFailed: false, bakeReady: false }), 'legacy-48-pending');
  assert.equal(selectCloudNoisePath({ tier: 2, bakeFailed: false, bakeReady: true }), 'v2-gpu');
  assert.equal(selectCloudNoisePath({ tier: 3, bakeFailed: false, bakeReady: true }), 'v2-gpu');
  // Once GPU volumes are already baked, a later tier drop keeps v2-gpu instead of building CPU 48^3 too.
  assert.equal(selectCloudNoisePath({ tier: 1, bakeFailed: false, bakeReady: true }), 'v2-gpu');
});

test('GPU 3D noise baker falls back to 48^3 CPU noise with one warning on failure and bakes across frames on success', () => {
  const { createEnv, buildClouds, cloudNoiseTexture, createCloudNoiseV2, SHAPE_SIZE, DETAIL_SIZE } = loadCloudModules();

  const origWarn = console.warn;
  const origInfo = console.info;
  let warnings = 0;
  console.warn = () => { warnings++; };
  console.info = () => {};
  try {
    // 1. Framebuffer failure -> falls back cleanly, logs exactly one warning, restores render target.
    const failedMock = makeMockRenderer({ fboComplete: false });
    const cloudsFail = buildClouds(createEnv(), 777, 1, 'spring', true);
    cloudsFail.setQualityTier(3);
    cloudsFail.prepareField(failedMock.renderer, new THREE.Vector3());
    assert.equal(cloudsFail.uniforms.uUseV2Noise.value, false);
    assert.equal(cloudsFail.uniforms.uCloudNoise.value, cloudNoiseTexture());
    assert.equal(cloudsFail.noiseStats.path, 'legacy-48-fallback');
    assert.equal(failedMock.renderer.getRenderTarget(), failedMock.originalTarget);
    assert.equal(warnings, 1);

    // Subsequent frames stay on fallback without spamming warnings.
    cloudsFail.prepareField(failedMock.renderer, new THREE.Vector3());
    assert.equal(warnings, 1);

    // 2. Shader error during bake -> also triggers fallback cleanly.
    const shaderErrMock = makeMockRenderer({ triggerShaderError: true });
    const bakerErr = createCloudNoiseV2();
    const errRes = bakerErr.step(shaderErrMock.renderer, 3);
    assert.equal(errRes.path, 'legacy-48-fallback');
    assert.equal(bakerErr.failed, true);
    assert.equal(shaderErrMock.renderer.getRenderTarget(), shaderErrMock.originalTarget);

    // 3. Successful multi-frame bake -> finishes 128 + 32 slices across frames, then activates v2-gpu.
    const okMock = makeMockRenderer({ fboComplete: true });
    const cloudsOk = buildClouds(createEnv(), 777, 1, 'spring', true);
    cloudsOk.setQualityTier(3);
    const revBefore = cloudsOk.noiseRevision;
    let steps = 0;
    while (!cloudsOk.uniforms.uUseV2Noise.value && steps < 40) {
      cloudsOk.prepareField(okMock.renderer, new THREE.Vector3());
      steps++;
    }
    assert.equal(cloudsOk.uniforms.uUseV2Noise.value, true);
    assert.ok(steps > 1 && steps <= 25, `bake should spread across multiple frames (took ${steps})`);
    assert.equal(cloudsOk.noiseStats.path, 'v2-gpu');
    assert.equal(cloudsOk.uniforms.uCloudShape.value.image.width, SHAPE_SIZE);
    assert.equal(cloudsOk.uniforms.uCloudShape.value.image.depth, SHAPE_SIZE);
    assert.equal(cloudsOk.uniforms.uCloudDetail.value.image.width, DETAIL_SIZE);
    assert.equal(cloudsOk.uniforms.uCloudDetail.value.image.depth, DETAIL_SIZE);
    assert.ok(cloudsOk.noiseRevision > revBefore);

    // Mid-session tier drop keeps already-baked v2-gpu textures (no double GPU+CPU generation).
    cloudsOk.setQualityTier(1);
    assert.equal(cloudsOk.uniforms.uUseV2Noise.value, true);
    assert.equal(cloudsOk.noiseStats.path, 'v2-gpu');

    // Starting at tier 1 skips GPU baking completely and logs legacy-48-tier once.
    const tier1Mock = makeMockRenderer({ fboComplete: true });
    let tier1InfoCount = 0;
    console.info = (msg) => {
      if (String(msg).includes('legacy-48-tier')) tier1InfoCount++;
    };
    const cloudsTier1 = buildClouds(createEnv(), 777, 1, 'spring', true);
    cloudsTier1.setQualityTier(1);
    cloudsTier1.prepareField(tier1Mock.renderer, new THREE.Vector3());
    assert.equal(cloudsTier1.uniforms.uUseV2Noise.value, false);
    assert.equal(cloudsTier1.uniforms.uCloudNoise.value, cloudNoiseTexture());
    assert.equal(cloudsTier1.noiseStats.path, 'legacy-48-tier');
    assert.equal(tier1Mock.draws(), 2); // column bake only; zero 3D noise slice draws
    assert.equal(tier1InfoCount, 1);
  } finally {
    console.warn = origWarn;
    console.info = origInfo;
  }
});
