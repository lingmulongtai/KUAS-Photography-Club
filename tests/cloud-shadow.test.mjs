import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

function loadHeroModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv, EMPTY_CLOUD_COLUMNS, ENV_GLSL, SHADOW_GLSL, CLOUD_SHADOW_GLSL } from './src/scripts/hero/env.ts';
        export { buildTerrain } from './src/scripts/hero/terrain.ts';
        export { buildClouds } from './src/scripts/hero/clouds.ts';
        export { waterMaterial } from './src/scripts/hero/water.ts';
        export { BUILDING_FS } from './src/scripts/hero/buildings.ts';
        export { HOME_BOUNDARY } from './src/scripts/hero/regional-boundary.ts';
        export { districtSampling } from './src/scripts/hero/regional-districts.ts';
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
  new Function('require', 'module', 'exports', compiled)(id => (id === 'three' ? THREE : require(id)), mod, mod.exports);
  return mod.exports;
}

function countSamplers(glsl) {
  let count = 0;
  const re = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?sampler\w+\s+([^;]+);/g;
  for (const m of glsl.matchAll(re)) {
    const vars = m[1].split(',').map(v => v.trim()).filter(Boolean);
    count += vars.length;
  }
  return count;
}

test('fragment shaders stay within WebGL2 16-sampler minimum with cloud shadows included', () => {
  const { createEnv, buildTerrain, waterMaterial, BUILDING_FS, ENV_GLSL, SHADOW_GLSL, HOME_BOUNDARY, districtSampling } = loadHeroModules();
  const env = createEnv();
  const dummy = new THREE.DataTexture(new Uint8Array([128, 255, 128, 255]), 1, 1);
  dummy.needsUpdate = true;
  const box = [-1000, -1000, 1000, 1000];
  const terrain = buildTerrain(env, { bounds: box, height: () => 40 }, { x: 0, z: 0 }, {
    aerialWide: dummy,
    aerialWideBox: box,
    aerialCity: dummy,
    aerialCityBox: box,
    normalFar: dummy,
    normalFarBox: box,
    normalNear: dummy,
    normalNearBox: box,
    regional: { normal: dummy, box },
    outer: { normal: dummy, photo: dummy, box },
    photos: [box, box, box],
  }, 8);
  const terrainFs = terrain.mesh.children[0].material.fragmentShader;
  assert.ok(terrainFs.includes('uLocalNormals'));
  assert.ok(terrainFs.includes('uCloudShadowColumns'));
  const terrainSamplers = countSamplers(terrainFs);
  assert.ok(terrainSamplers <= 16, `terrain uses ${terrainSamplers} samplers (limit 16)`);

  const waterMat = waterMaterial(env, {
    uRoads: { value: dummy },
    uRoadBox: { value: new THREE.Vector4() },
    uRoadsOn: { value: 0 },
    uRegionRoads: { value: dummy },
    uRegionRoadBox: { value: new THREE.Vector4() },
    uRegionRoadsOn: { value: 0 },
  }, 30);
  assert.ok(waterMat.fragmentShader.includes('uCloudShadowColumns'));
  assert.ok(waterMat.fragmentShader.includes('cloudShadow('));
  const waterSamplers = countSamplers(waterMat.fragmentShader);
  assert.ok(waterSamplers <= 16, `water uses ${waterSamplers} samplers (limit 16)`);

  assert.ok(BUILDING_FS.includes('uCloudShadowColumns'));
  const buildingSamplers = countSamplers(BUILDING_FS);
  assert.ok(buildingSamplers <= 16, `buildings uses ${buildingSamplers} samplers (limit 16)`);

  const regionalSrc = readFileSync(new URL('../src/scripts/hero/regional-ground.ts', import.meta.url), 'utf8');
  const regionalFsMatch = regionalSrc.match(/const fragmentShader\s*=\s*`([\s\S]*?)`;/);
  assert.ok(regionalFsMatch, 'regional-ground fragmentShader found');
  const expandedRegionalFs = regionalFsMatch[1]
    .replace('${ENV_GLSL}', ENV_GLSL)
    .replace('${SHADOW_GLSL}', SHADOW_GLSL)
    .replace('${HOME_BOUNDARY}', HOME_BOUNDARY)
    .replace('${districtSampling}', districtSampling);
  const regionalSamplers = countSamplers(expandedRegionalFs);
  assert.ok(regionalSamplers <= 16, `regional-ground uses ${regionalSamplers} samplers (limit 16)`);
  waterMat.dispose();
});

test('buildClouds syncs shared cloud-shadow uniforms across field preparation, wind, season and context restore', () => {
  const { createEnv, EMPTY_CLOUD_COLUMNS, buildClouds } = loadHeroModules();
  const env = createEnv();
  const clouds = buildClouds(env, 7919, 1, 'spring');
  assert.equal(env.uCloudShadowColumns.value, EMPTY_CLOUD_COLUMNS);
  assert.equal(env.uCloudShadowStyle.value, clouds.weather.style);
  assert.equal(env.uCloudShadowBase.value, clouds.weather.base);
  assert.equal(env.uCloudShadowTop.value, clouds.weather.top);
  assert.equal(env.uCloudShadowAlto.value, clouds.weather.alto);
  assert.deepEqual(env.uCloudShadowOffset.value.toArray(), [...clouds.weather.offset]);

  // Offset stays shared while shadow wind, sun projection and directional blur are driven independently.
  assert.equal(typeof env.uSunbreak.value, 'number');
  assert.ok(env.uCloudShadowSun.value.isVector3);
  assert.ok(env.uCloudShadowBlur.value.isVector2);
  clouds.uniforms.uOffset.value.set(1.5, 2.5);
  assert.equal(env.uCloudShadowOffset.value.x, 1.5);
  assert.equal(env.uCloudShadowOffset.value.y, 2.5);
  clouds.uniforms.uWind.value.set(0.12, -0.04);
  assert.equal(clouds.uniforms.uWind.value, env.uCloudWind.value);
  assert.notEqual(clouds.uniforms.uWind.value, env.uCloudShadowWind.value);

  const original = {};
  let active = original;
  const renderer = {
    debug: { checkShaderErrors: false, onShaderError: undefined },
    getContext: () => ({ FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 2, checkFramebufferStatus: () => 2 }),
    getRenderTarget: () => active,
    setRenderTarget(t) { active = t; },
    render() {},
  };
  clouds.prepareField(renderer, new THREE.Vector3(100, 200, -300));
  assert.equal(env.uCloudShadowReady.value, 1);
  assert.notEqual(env.uCloudShadowColumns.value, EMPTY_CLOUD_COLUMNS);
  assert.ok(env.uCloudShadowColumns.value.isTexture);

  clouds.setClimate('summer');
  assert.equal(env.uCloudShadowStyle.value, clouds.weather.style);
  assert.equal(env.uCloudShadowBase.value, clouds.weather.base);
  assert.equal(env.uCloudShadowTop.value, clouds.weather.top);
  assert.deepEqual(env.uCloudShadowOffset.value.toArray(), [...clouds.weather.offset]);

  clouds.restored();
  assert.equal(env.uCloudShadowReady.value, 0);
  assert.equal(env.uCloudShadowColumns.value, EMPTY_CLOUD_COLUMNS);
  clouds.mesh.geometry.dispose();
  clouds.mesh.material.dispose();
});
